// Pairing-stamped registry for browser-worker jobs (R2 M-2 / L-2).
//
// `browse_resume` used to check job ownership against the agent
// background-job registry (jobs.ts `getJob`) — but browser-worker jobs
// are never recorded there, so the check could never fire and ANY
// pairing could resume ANY worker job id, handing its own harvested
// cookies to a job another pairing authorised. This registry records
// every job `browse_job` creates — jobId → creating pairing +
// the worker it runs on — and `browse_resume` enforces ownership
// against it (fail closed when the id is unknown).
//
// The record is also the home of L-2: `resumeBrowseJob` takes the
// worker URL the job actually runs on, and the creating call is the
// only place that knows it — so the registry carries `workerUrl` from
// creation to resume (a job created on the secondary is resumed on
// the secondary, where its id exists).
//
// Persistence: the map is file-persisted (data/browse-jobs.json,
// atomic tmp+rename like jobs.ts) so a server restart does not turn
// every in-flight paused job into an "unknown job" refusal — that is
// what makes fail-closed safe. Records live 24 h (a paused job waits
// on the user solving a challenge, which can take hours) and are
// pruned on load/access; the file is capped at 200 records (oldest
// dropped). A save failure is logged, never fatal to the tool call —
// the job already runs on the worker; only a later resume would
// fail closed on the missing record.

import fs from 'fs';
import { atomicWriteFile } from './atomicFile.ts';
import path from 'path';
import { CoalescingMirrorSaver, type CloudMirror, type MirrorFlushStatus } from './cloudMirror.ts';

export interface BrowseJobRecord {
  jobId: string;
  /** Pairing that created the job (null = legacy / no pairing cookie). */
  pairingId: string | null;
  /** Worker the job runs on — the resume must go here, not the primary. */
  workerUrl: string;
  createdAtMs: number;
  /** Pass3 C07-L9: lifecycle for prune order — paused jobs (waiting
   * on the user) are pruned last, terminal first. */
  status?: 'running' | 'paused' | 'terminal';
}

/** Paused jobs wait on the user — keep records a full day. */
export const BROWSE_JOB_RECORD_TTL_MS = 24 * 60 * 60 * 1000;
const BROWSE_JOBS_MAX_RECORDS = 200;

let browseJobsFileOverride: string | null = null;
/** Test-only override for the registry file. Production never sets it. */
export function setBrowseJobsFileForTests(filePath: string | null): void {
  browseJobsFileOverride = filePath;
  browseJobsLoaded = false;
  browseJobsLoadPromise = null;
}

function browseJobsFilePath(): string {
  return browseJobsFileOverride
    || path.join(path.resolve(process.cwd(), 'data'), 'browse-jobs.json');
}

let browseJobs = new Map<string, BrowseJobRecord>();
// A09-M5: Firestore mirror so paused-job records survive redeploys.
let browseJobsMirror: CloudMirror<Record<string, BrowseJobRecord>> | null = null;
export function setBrowseJobsMirror(mirror: CloudMirror<Record<string, BrowseJobRecord>> | null): void {
  browseJobsMirror = mirror;
}
// B09-H1: coalescing serial cloud saver (no racing whole-doc saves).
const browseJobsSaver = new CoalescingMirrorSaver<Record<string, BrowseJobRecord>>();
/** B09-M5: shutdown flush. */
export async function flushBrowseJobsToCloud(timeoutMs = 5000): Promise<MirrorFlushStatus> {
  await saveBrowseJobsChain.catch(() => undefined);
  return browseJobsSaver.flush(timeoutMs);
}
// C09-L4: an unsettled boot hydrate retries lazily on first access
// (cooldown-bounded, deduped) instead of leaving cloud durability
// gated off for the whole boot.
let browseHydrateSettled = false;
let browseHydrateInFlight: Promise<void> | null = null;
let browseHydrateLastAttemptMs = 0;
export async function hydrateBrowseJobsFromCloud(): Promise<{ settled: boolean; fromCloud: boolean }> {
  if (!browseJobsMirror) { browseHydrateSettled = true; return { settled: true, fromCloud: false }; }
  let cloud: { updatedAtMs: number; data: Record<string, BrowseJobRecord> } | null;
  try { cloud = await browseJobsMirror.load(); } catch { return { settled: false, fromCloud: false }; }
  browseHydrateSettled = true;
  await loadBrowseJobs();
  if (!cloud) return { settled: true, fromCloud: false };
  let hydrated = 0;
  for (const [id, rec] of Object.entries(cloud.data)) {
    if (++hydrated > 1000) break; // Pass3 C07-L9: bounded hydration
    const clean = sanitizeBrowseJobRecord(id, rec);
    if (clean && !browseJobs.has(id)) browseJobs.set(id, clean);
  }
  pruneBrowseJobs();
  await saveBrowseJobs();
  return { settled: true, fromCloud: true };
}
async function ensureBrowseJobsHydrated(): Promise<void> {
  if (browseHydrateSettled || !browseJobsMirror) return;
  if (browseHydrateInFlight) return browseHydrateInFlight;
  if (Date.now() - browseHydrateLastAttemptMs < 30_000) return;
  browseHydrateLastAttemptMs = Date.now();
  browseHydrateInFlight = hydrateBrowseJobsFromCloud()
    .then(() => undefined, () => undefined)
    .finally(() => { browseHydrateInFlight = null; });
  return browseHydrateInFlight;
}
/** A09-L1: cap/validate one stored record (disk or cloud). */
/** Pass2 B07-L3: ONE id/pairing validator at record, disk load,
 * and cloud hydration — the registry accepted ids it later refused
 * to reload, silently losing paused jobs across restart. */
export function isValidBrowseJobId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

function sanitizeBrowseJobRecord(id: string, rec: unknown): BrowseJobRecord | null {
  if (!isValidBrowseJobId(id) || !rec || typeof rec !== 'object') return null;
  const r = rec as Record<string, unknown>;
  if (typeof r.workerUrl !== 'string' || !r.workerUrl || r.workerUrl.length > 512) return null;
  if (typeof r.createdAtMs !== 'number' || !Number.isFinite(r.createdAtMs)
    || r.createdAtMs <= 0 || r.createdAtMs > Date.now() + 60_000) return null;
  if (r.pairingId !== null && r.pairingId !== undefined && !isValidBrowseJobId(r.pairingId)) return null;
  if (!validWorkerUrl(r.workerUrl)) return null;
  return {
    jobId: id,
    pairingId: typeof r.pairingId === 'string' ? r.pairingId : null,
    workerUrl: r.workerUrl,
    createdAtMs: r.createdAtMs,
    ...(r.status === 'running' || r.status === 'paused' || r.status === 'terminal' ? { status: r.status } : {}),
  };
}
let browseJobsLoaded = false;
let browseJobsLoadPromise: Promise<void> | null = null;

function pruneBrowseJobs(nowMs = Date.now()): void {
  for (const [id, rec] of browseJobs) {
    if (!Number.isFinite(rec.createdAtMs) || rec.createdAtMs > nowMs + 300_000 || nowMs - rec.createdAtMs > BROWSE_JOB_RECORD_TTL_MS) browseJobs.delete(id);
  }
  while (browseJobs.size > BROWSE_JOBS_MAX_RECORDS) {
    // Pass3 C07-L9: terminal first, then running, paused last.
    const rank = (r: BrowseJobRecord): number => (r.status === 'terminal' ? 0 : r.status === 'paused' ? 2 : 1);
    const oldest = [...browseJobs.entries()].sort((a, b) => rank(a[1]) - rank(b[1]) || a[1].createdAtMs - b[1].createdAtMs)[0];
    if (!oldest) break; browseJobs.delete(oldest[0]);
  }
}
function validWorkerUrl(u: string): boolean {
  // B09-M2: aligned with configured-worker validation
  // (validateWorkerBaseUrl): path allowed, IPv6 loopback allowed,
  // no credentials/query/fragment. Pinning to configured workers
  // still happens at resume.
  if (u.length > 512) return false;
  let parsed: URL;
  try { parsed = new URL(u); } catch { return false; }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  const host = parsed.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  const deployed = process.env.RENDER === 'true' || Boolean(process.env.RENDER_EXTERNAL_URL);
  const testHost = !deployed && (host.endsWith('.test') || host.endsWith('.example'));
  return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && (loopback || testHost));
}

async function loadBrowseJobs(): Promise<void> {
  if (browseJobsLoaded) return;
  if (!browseJobsLoadPromise) browseJobsLoadPromise = doLoadBrowseJobs();
  await browseJobsLoadPromise;
}

async function doLoadBrowseJobs(): Promise<void> {
  try {
    const raw = await fs.promises.readFile(browseJobsFilePath(), 'utf-8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (parseErr) {
      // A corrupt file must never wipe the registry silently — preserve
      // it for inspection (same rule as jobs.ts) and start empty.
      const backup = `${browseJobsFilePath()}.corrupt-${String(Date.now())}`;
      await fs.promises.rename(browseJobsFilePath(), backup).catch((e: unknown) => {
        console.error(`[browse-jobs] Could not preserve corrupt browse-jobs.json as ${backup}:`, e);
      });
      console.error('[browse-jobs] browse-jobs.json is corrupt JSON — preserved as ' + backup + ', starting with an empty registry:', parseErr);
      browseJobs = new Map();
      browseJobsLoaded = true;
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      // A09-L1: non-object JSON is corruption, not first boot —
      // preserve it instead of letting the next save overwrite it.
      const backup = `${browseJobsFilePath()}.corrupt-${String(Date.now())}`;
      await fs.promises.rename(browseJobsFilePath(), backup).catch(() => {});
      console.error('[browse-jobs] browse-jobs.json is not an object — preserved as ' + backup + ', starting with an empty registry.');
      browseJobs = new Map();
      browseJobsLoaded = true;
      return;
    }
    const next = new Map<string, BrowseJobRecord>();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      // Pass1 A07-M11/M7: bounded load — id/pairing charsets, workerUrl
      // length (pinning to configured workers happens at resume),
      // finite clamped timestamps, entry cap.
      const nowMs = Date.now();
      for (const [id, rec] of Object.entries(parsed as Record<string, unknown>)) {
        if (next.size >= BROWSE_JOBS_MAX_RECORDS) break;
        const clean = sanitizeBrowseJobRecord(id, rec);
        if (clean) {
          next.set(id, { ...clean, createdAtMs: Math.min(clean.createdAtMs, nowMs) });
        }
      }
    }
    browseJobs = next;
    pruneBrowseJobs();
  } catch (err: unknown) {
    // A09-L1: only ENOENT is first boot; other read errors preserve
    // the file (jobs.ts pattern) instead of overwriting it on save.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      const backup = `${browseJobsFilePath()}.unreadable-${String(Date.now())}`;
      await fs.promises.rename(browseJobsFilePath(), backup).catch(() => {});
      console.error('[browse-jobs] browse-jobs.json could not be read — preserved as ' + backup + ', starting with an empty registry:', err);
    }
    browseJobs = new Map();
  }
  browseJobsLoaded = true;
}

/** S08 M-2: saves run through one promise chain — two concurrent
 * recordBrowseJob calls used to snapshot the map at different times
 * and the last rename won, silently losing the other job's record
 * from the file (the loss only bit after a restart, when
 * browse_resume failed closed on a paused, resumable job). The
 * snapshot is taken inside the chained save, so it always sees the
 * map as of its own turn. The chain itself never rejects, so one
 * failed save never blocks later ones; the caller still awaits (and
 * sees) its own save. */
let saveBrowseJobsChain: Promise<void> = Promise.resolve();

/** Atomic save (tmp file + rename, like jobs.ts). Best-effort: a save
 * failure is logged, never thrown — the job already runs on the
 * worker, and a failed tool call would not help the caller. */
async function saveBrowseJobs(): Promise<boolean> {
  const run = saveBrowseJobsChain.then(() => doSaveBrowseJobs());
  saveBrowseJobsChain = run.then(() => undefined, () => undefined);
  return run;
}

async function doSaveBrowseJobs(): Promise<boolean> {
  const file = browseJobsFilePath();
  const snapshot: Record<string, BrowseJobRecord> = {};
  for (const [id, rec] of browseJobs) snapshot[id] = rec;
  try {
    await atomicWriteFile(file, JSON.stringify(snapshot, null, 2)); // C20-M12
    if (browseJobsMirror) browseJobsSaver.enqueue(browseJobsMirror, snapshot, Date.now());
    return true;
  } catch (err: unknown) {
    console.error('[browse-jobs] Failed to persist browse-jobs.json (resumes may fail closed until the job is recreated):', err);
    return false;
  }
}

// C09-M4: shutdown gate — no new records after producers stop, so a
// record cannot land after the shutdown flush snapshot.
let browseJobsShuttingDown = false;
export function stopBrowseJobRecording(): void { browseJobsShuttingDown = true; }

/** Record a job at creation (browse_job). Overwrites a same-id record
 * (a worker re-issuing an id is the same job); oldest records drop
 * past the cap. */
export async function recordBrowseJob(jobId: string, pairingId: string | null, workerUrl: string): Promise<boolean> {
  if (browseJobsShuttingDown) return false;
  if (!isValidBrowseJobId(jobId) || (pairingId !== null && !isValidBrowseJobId(pairingId)) || !validWorkerUrl(workerUrl)) return false;
  await ensureBrowseJobsHydrated();
  await loadBrowseJobs();
  // Pass3 C07-L9: keep-first on owner mismatch — a re-issued id must
  // never transfer resume ownership to another pairing.
  const existing = browseJobs.get(jobId);
  if (existing && existing.pairingId !== (pairingId ?? null)) return false;
  browseJobs.set(jobId, {
    jobId,
    pairingId: pairingId ?? null,
    workerUrl,
    createdAtMs: existing?.createdAtMs ?? Date.now(),
    status: 'running',
  });
  pruneBrowseJobs();
  if (!browseJobs.has(jobId)) return false;
  // C09-M1: report the DURABLE outcome — file save result, and when a
  // cloud mirror is installed the mirror flush must actually save
  // (gated/failed/timed-out read as not recorded, so callers never
  // promise a resume that a redeploy would orphan).
  const fileSaved = await saveBrowseJobs();
  if (!fileSaved) return false;
  if (browseJobsMirror) {
    const status = await browseJobsSaver.flush(5000);
    if (status !== 'saved' && status !== 'idle') return false;
  }
  return browseJobs.has(jobId);
}

/** Pass3 C07-L9: lifecycle update for prune order (paused last). */
export async function markBrowseJobStatus(jobId: string, status: 'running' | 'paused' | 'terminal'): Promise<void> {
  await loadBrowseJobs();
  const rec = browseJobs.get(jobId);
  if (!rec || rec.status === status) return;
  rec.status = status;
  await saveBrowseJobs();
}

/** The record for a job id, or null when this server never created it
 * (or its record expired). Unknown = fail closed in browse_resume. */
export async function getBrowseJob(jobId: string): Promise<BrowseJobRecord | null> {
  if (!jobId) return null;
  await ensureBrowseJobsHydrated();
  await loadBrowseJobs();
  pruneBrowseJobs();
  return browseJobs.get(jobId) ?? null;
}

/** Test hooks: drop the in-memory map WITHOUT touching the persisted
 * file (the simulated-restart half — a reload must re-read the file),
 * and reset everything (map + file) for a clean test. */
export function dropBrowseJobsCacheForTests(): void {
  browseJobs = new Map();
  browseJobsLoaded = false;
  browseJobsLoadPromise = null;
}
export function resetBrowseJobsForTests(): void {
  browseJobs = new Map();
  browseJobsLoaded = false;
  browseJobsLoadPromise = null;
  try {
    fs.unlinkSync(browseJobsFilePath());
  } catch {
    /* no file yet — nothing to remove */
  }
}
