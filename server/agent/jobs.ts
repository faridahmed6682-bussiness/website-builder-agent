// Background / scheduled jobs — "build this by morning".
//
// The user queues a build (Jobs panel, or the agent's queue_job tool when the
// user says "build this by morning"). The job runs in the background, one at
// a time, and the UI shows live status (queued / working / done / failed) and
// the finished preview link. Completion is shown in the Jobs panel (polled
// while open) and as a browser Notification on terminal transitions when
// permission was granted (Dashboard).
//
// HONEST LIMIT — Render free sleeps after 15 min idle, so a long background
// job on Render can be paused mid-run when the service sleeps (it resumes
// when the service wakes; a job interrupted by a restart is re-queued).
// Termux on the phone keeps running while the phone is awake
// (termux-wake-lock). For reliable overnight builds, Termux is the better
// host; Render is fine for short jobs while the service is awake.
import crypto from 'crypto';
import { atomicWriteFile } from './atomicFile.ts';
import { scrubKeyMaterial } from './keyScrub.ts';
import fs from 'fs/promises';
import path from 'path';
import { newSessionId, ownerMatches } from './sessionOwnership.ts';
import { isPairingRevoked, isOwnerPairing } from './pairingRegistry.ts';
import { TURN_ALREADY_RUNNING_ERROR_PREFIX } from './turnState.ts';
import { CoalescingMirrorSaver, type CloudMirror, type MirrorFlushStatus } from './cloudMirror.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');

export type JobStatus = 'queued' | 'working' | 'done' | 'failed';

/** Tokens one finished job turn spent, with the per-agent in/out split
 * (Feature 1 ledger). Cost is never stored: free tiers only, cost is
 * always $0.00 — "cost" here means tokens/quota, never dollars. */
export interface JobTokenUsage {
  promptTokens: number;
  completionTokens: number;
  byAgent?: Record<string, { promptTokens: number; completionTokens: number }>;
}

export interface Job {
  id: string;
  prompt: string;
  sessionId: string;
  /** Pairing that queued the job (S18-H9): the nexus_pair_id cookie of
   * the browser that created it, or null for the legacy/default slot.
   * Jobs queued before this field existed have no pairing — they belong
   * to the owner ('legacy'). A pairing can only see/cancel its own jobs,
   * and a job's turn runs with its owner's pairing (token + memory). */
  pairingId?: string | null;
  /** Firebase `uid` of the account that queued the job (slice B/C,
   * 2026-12-06): server-written from a VERIFIED Firebase ID token at
   * queue time (POST /api/jobs verifies the Bearer token best-effort),
   * never client-supplied — same trust level as pairingId. A headless
   * job turn has no live token and no request cookie, so without this
   * a job queued under pairing X / legacy re-reads the old slot at run
   * time even after the user signs in minting a NEW pairing. Null when
   * no verified token was presented at queue time. */
  googleSub?: string | null;
  status: JobStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  summary?: string;
  previewUrl?: string;
  error?: string;
  note?: string;
  /** Files the turn wrote (from the turn checkpoint) — set on success.
   * Jobs finished before this feature, and turns that never reached the
   * turn end, have no file list. */
  filesChanged?: string[];
  /** Tokens the turn spent (Feature 1 ledger) — set on success. */
  tokenUsage?: JobTokenUsage;
  // Stop support (2026-11-29): the user must be able to stop a RUNNING
  // job, not just a queued one. cancelJob() sets this flag on a 'working'
  // job; the job's turn loop also gets the session cancel flag (see the
  // /api/jobs/:id/cancel route), so the loop stops at its next round
  // boundary, and pump() marks the job 'failed' instead of 'done' below.
  cancelRequested?: boolean;
}

export type JobRunner = (job: Job) => Promise<{ summary: string; previewUrl?: string; filesChanged?: string[]; tokenUsage?: JobTokenUsage }>;

/** R2-P3-S07-H3: thrown by the runner when background work must fail
 * closed (the pairing registry hydrate has not settled, so a
 * revocation check would read an unread registry). The pump puts
 * the job back to 'queued' and retries later instead of marking it
 * failed or — worse — running it. */
export class JobDeferredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobDeferredError';
  }
}

/** Pairing ids referenced by queued/working jobs (R2-P3-S07-L2:
 * the pairing cap prune must not evict a pairing with live jobs).
 * Sync peek at the in-memory list; empty before the first load. */
export function referencedJobPairingIds(): string[] {
  return [...new Set(jobs
    .filter((j) => (j.status === 'queued' || j.status === 'working') && j.pairingId)
    .map((j) => j.pairingId as string))];
}

let jobs: Job[] = [];
let jobsLoaded = false;
let workerRunning = false;
let runner: JobRunner | null = null;
// Stop fix (2026-11-29): loadJobs used to set jobsLoaded = true BEFORE the
// async file read finished, so a concurrent caller (e.g. startJobWorker's
// pump racing a createJob at server startup) proceeded with a stale array
// and the late `jobs = []` reassignment silently discarded the just-created
// job — the job vanished from the list (and could never be stopped or
// tracked). All callers now await one shared load promise.
let jobsLoadPromise: Promise<void> | null = null;

// A09-M5: Firestore mirror (durableRegistries installs it at boot) so
// queued work survives a Render redeploy; data/jobs.json stays the
// offline fallback. Null = file-only (local dev / tests).
let jobsMirror: CloudMirror<Job[]> | null = null;
export function setJobsMirror(mirror: CloudMirror<Job[]> | null): void {
  jobsMirror = mirror;
}
// B09-H1: cloud saves coalesce/serialise — rapid create→working→done
// transitions can no longer race whole-document transactions.
const jobsSaver = new CoalescingMirrorSaver<Job[]>();
/** C09-M3: byte-budget the cloud snapshot (durableRegistries refuses
 * >900 KB, after which durability silently ends). Oldest finished
 * rows shed filesChanged/text first, then drop entirely; live rows
 * are never trimmed. Exported for tests. */
export const JOBS_CLOUD_SNAPSHOT_BUDGET_BYTES = 850_000;
export function jobsSnapshotForCloud(list: Job[], budgetBytes = JOBS_CLOUD_SNAPSHOT_BUDGET_BYTES): Job[] {
  const snapshot = list.map((j) => ({ ...j }));
  const bytes = (): number => Buffer.byteLength(JSON.stringify(snapshot), 'utf-8');
  if (bytes() <= budgetBytes) return snapshot;
  const finishedOldestFirst = snapshot
    .filter((j) => j.status === 'done' || j.status === 'failed')
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const j of finishedOldestFirst) {
    if (bytes() <= budgetBytes) break;
    if (j.filesChanged?.length) { j.filesChanged = undefined; }
  }
  for (const j of finishedOldestFirst) {
    if (bytes() <= budgetBytes) break;
    j.summary = j.summary?.slice(0, 500);
    j.note = undefined;
    j.error = j.error?.slice(0, 500);
    j.tokenUsage = j.tokenUsage
      ? { promptTokens: j.tokenUsage.promptTokens, completionTokens: j.tokenUsage.completionTokens }
      : undefined;
  }
  while (bytes() > budgetBytes) {
    const idx = snapshot.findIndex((j) => j.status === 'done' || j.status === 'failed');
    if (idx === -1) break;
    snapshot.splice(idx, 1);
  }
  if (snapshot.length !== list.length) {
    console.error(`[jobs] Cloud snapshot byte budget: dropped ${String(list.length - snapshot.length)} oldest finished job row(s) to stay under ${String(budgetBytes)} bytes.`);
  }
  return snapshot;
}
function mirrorJobsToCloud(): void {
  if (jobsMirror) jobsSaver.enqueue(jobsMirror, jobsSnapshotForCloud(jobs), Date.now());
}
/** B09-M5: shutdown flush for the jobs cloud mirror. */
export async function flushJobsToCloud(timeoutMs = 5000): Promise<MirrorFlushStatus> {
  await saveQueue.catch(() => {});
  return jobsSaver.flush(timeoutMs);
}

/** B09-M1: cloud rows go through the same sanitisation/caps as disk
 * rows (prompt/session/id bounds, owner-field repair, text caps,
 * files/token bounds, dedupe) before merging. */
export function sanitizeCloudJobs(rows: unknown[]): Job[] {
  const out: Job[] = [];
  const seen = new Set<string>();
  const nonNeg = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, 1e12) : 0);
  for (const row of rows.slice(0, 200)) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue;
    const r = row as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    const prompt = typeof r.prompt === 'string' ? r.prompt.trim() : '';
    const sessionId = typeof r.sessionId === 'string' ? r.sessionId.trim() : '';
    if (!id || id.length > 200 || seen.has(id)) continue;
    if (!prompt || prompt.length > MAX_JOB_PROMPT_CHARS) continue;
    if (!sessionId || sessionId.length > 200) continue;
    if (!['queued', 'working', 'done', 'failed'].includes(r.status as string)) continue;
    seen.add(id);
    const owner = (v: unknown): string | null =>
      typeof v === 'string' && v.trim() && v.trim().length <= 200 ? v.trim() : null;
    const text = (v: unknown): string | undefined =>
      typeof v === 'string' ? v.slice(0, 8000) : undefined;
    const ts = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= Date.now() + 300_000 ? v : undefined;
    let tokenUsage: JobTokenUsage | undefined;
    if (typeof r.tokenUsage === 'object' && r.tokenUsage !== null && !Array.isArray(r.tokenUsage)) {
      const tu = r.tokenUsage as Record<string, unknown>;
      const byAgent: Record<string, { promptTokens: number; completionTokens: number }> = {};
      if (typeof tu.byAgent === 'object' && tu.byAgent !== null && !Array.isArray(tu.byAgent)) {
        for (const [agent, entry] of Object.entries(tu.byAgent as Record<string, unknown>).slice(0, 32)) {
          if (typeof entry !== 'object' || entry === null) continue;
          const e = entry as Record<string, unknown>;
          byAgent[agent.slice(0, 64)] = { promptTokens: nonNeg(e.promptTokens), completionTokens: nonNeg(e.completionTokens) };
        }
      }
      tokenUsage = {
        promptTokens: nonNeg(tu.promptTokens),
        completionTokens: nonNeg(tu.completionTokens),
        ...(Object.keys(byAgent).length ? { byAgent } : {}),
      };
    }
    out.push({
      id, prompt, sessionId,
      pairingId: owner(r.pairingId),
      googleSub: owner(r.googleSub),
      status: r.status as JobStatus,
      createdAt: ts(r.createdAt) ?? 0,
      ...(ts(r.startedAt) !== undefined ? { startedAt: ts(r.startedAt) } : {}),
      ...(ts(r.finishedAt) !== undefined ? { finishedAt: ts(r.finishedAt) } : {}),
      ...(text(r.summary) !== undefined ? { summary: text(r.summary) } : {}),
      ...(text(r.previewUrl) !== undefined ? { previewUrl: text(r.previewUrl) } : {}),
      ...(text(r.error) !== undefined ? { error: text(r.error) } : {}),
      ...(text(r.note) !== undefined ? { note: text(r.note) } : {}),
      ...(Array.isArray(r.filesChanged)
        ? { filesChanged: r.filesChanged.filter((f): f is string => typeof f === 'string' && f.length <= 512).slice(0, 500) }
        : {}),
      ...(tokenUsage ? { tokenUsage } : {}),
      ...(typeof r.cancelRequested === 'boolean' ? { cancelRequested: r.cancelRequested } : {}),
    });
  }
  return out;
}

/** B09-M1: merged list obeys MAX_JOBS + per-pairing/uid live quotas.
 * Excess QUEUED rows fail honestly (never silently dropped, never
 * resurrecting trimmed finished rows past the cap). */
function enforceMergedJobCaps(list: Job[]): Job[] {
  const sorted = [...list].sort((a, b) => a.createdAt - b.createdAt);
  const liveByKey = new Map<string, number>();
  for (const j of sorted) {
    if (j.status !== 'queued' && j.status !== 'working') continue;
    const keys = [`p:${j.pairingId ?? 'legacy'}`, ...(j.googleSub ? [`u:${j.googleSub}`] : [])];
    const over = keys.some((k) => (liveByKey.get(k) ?? 0) >= MAX_LIVE_JOBS_PER_PAIRING);
    if (over && j.status === 'queued') {
      j.status = 'failed';
      j.error = 'Not restored: live-job quota for this browser/account was already full after cloud merge.';
      j.finishedAt = Date.now();
      continue;
    }
    for (const k of keys) liveByKey.set(k, (liveByKey.get(k) ?? 0) + 1);
  }
  let live = sorted.filter((j) => j.status === 'queued' || j.status === 'working');
  if (live.length > MAX_JOBS) {
    let excess = live.length - MAX_JOBS;
    for (const j of sorted) {
      if (excess <= 0) break;
      if (j.status === 'queued') {
        j.status = 'failed';
        j.error = 'Not restored: job queue was over capacity after cloud merge.';
        j.finishedAt = Date.now();
        excess--;
      }
    }
    live = sorted.filter((j) => j.status === 'queued' || j.status === 'working');
  }
  const finished = sorted.filter((j) => j.status === 'done' || j.status === 'failed')
    .sort((a, b) => b.createdAt - a.createdAt);
  const keep = new Set<Job>([...live, ...finished.slice(0, Math.max(0, MAX_JOBS - live.length))]);
  return sorted.filter((j) => keep.has(j));
}

/** Merge the cloud job list into the file list (union by id; the row
 * with the later activity timestamp wins), re-apply restart
 * transitions, and persist. Returns true when a cloud record existed. */
// C09-L4: unsettled boot hydrate retries lazily on first job access.
let jobsHydrateSettled = false;
let jobsHydrateInFlight: Promise<void> | null = null;
let jobsHydrateLastAttemptMs = 0;
async function ensureJobsHydrated(): Promise<void> {
  if (jobsHydrateSettled || !jobsMirror) return;
  if (jobsHydrateInFlight) return jobsHydrateInFlight;
  if (Date.now() - jobsHydrateLastAttemptMs < 30_000) return;
  jobsHydrateLastAttemptMs = Date.now();
  jobsHydrateInFlight = hydrateJobsFromCloud()
    .then(() => undefined, () => undefined)
    .finally(() => { jobsHydrateInFlight = null; });
  return jobsHydrateInFlight;
}
export async function hydrateJobsFromCloud(): Promise<{ settled: boolean; fromCloud: boolean }> {
  if (!jobsMirror) { jobsHydrateSettled = true; return { settled: true, fromCloud: false }; }
  let cloud: { updatedAtMs: number; data: Job[] } | null;
  try {
    cloud = await jobsMirror.load();
  } catch {
    return { settled: false, fromCloud: false };
  }
  jobsHydrateSettled = true;
  await loadJobs();
  if (!cloud) {
    // No cloud record yet: push the file list up so the next redeploy
    // has it.
    if (jobs.length > 0) mirrorJobsToCloud();
    return { settled: true, fromCloud: false };
  }
  const activity = (j: Job): number => Math.max(j.finishedAt ?? 0, j.startedAt ?? 0, j.createdAt ?? 0);
  const byId = new Map(jobs.map((j) => [j.id, j]));
  for (const cj of sanitizeCloudJobs(cloud.data)) {
    const local = byId.get(cj.id);
    if (!local) { byId.set(cj.id, { ...cj }); continue; }
    // C09-L4: never orphan the object the pump is running — a working
    // local row keeps its identity and state (only a cloud-recorded
    // cancel is adopted); other rows merge INTO the existing object.
    if (local.status === 'working') {
      if (cj.cancelRequested) local.cancelRequested = true;
      continue;
    }
    if (activity(cj) >= activity(local)) Object.assign(local, { ...cj });
  }
  jobs = enforceMergedJobCaps([...byId.values()]);
  for (const j of jobs) {
    if (j.status === 'working') {
      if (j.cancelRequested) { j.status = 'failed'; j.error = 'Cancelled by the user.'; j.finishedAt = Date.now(); }
      else if (j.pairingId && isPairingRevoked(j.pairingId)) {
        j.status = 'failed';
        j.error = 'Cancelled: the browser pairing that queued this job was revoked by the owner.';
        j.finishedAt = Date.now();
      } else { j.status = 'queued'; j.note = 'Interrupted by a server restart — re-queued.'; }
    } else if (j.status === 'queued' && j.cancelRequested) {
      j.status = 'failed'; j.error = 'Cancelled by the user.'; j.finishedAt = Date.now();
    }
  }
  await saveJobs().catch((e: unknown) => { console.error('[jobs] Failed to persist cloud-hydrated jobs:', e); });
  void pump();
  return { settled: true, fromCloud: true };
}

async function loadJobs(): Promise<void> {
  if (jobsLoaded) return;
  if (!jobsLoadPromise) jobsLoadPromise = doLoadJobs();
  await jobsLoadPromise;
}

async function doLoadJobs(): Promise<void> {
  try {
    const raw = await fs.readFile(JOBS_FILE, 'utf-8');
    let parsed: Job[];
    try {
      parsed = JSON.parse(raw) as Job[];
    } catch (parseErr) {
      // MEDIUM bug: a corrupt jobs.json used to be silently discarded
      // (`jobs = []`) — the whole job list vanished with no trace. Preserve
      // the corrupt file for inspection and start from an empty list.
      const backup = `${JOBS_FILE}.corrupt-${String(Date.now())}`;
      await fs.rename(JOBS_FILE, backup).catch((e: unknown) => { console.error('[jobs] Could not preserve corrupt jobs.json as ' + backup + ':', e); });
      console.error(`[jobs] jobs.json is corrupt JSON — preserved as ${backup}, starting with an empty job list:`, parseErr);
      jobs = [];
      jobsLoaded = true;
      return;
    }
    if (!Array.isArray(parsed)) {
      const backup = `${JOBS_FILE}.corrupt-${String(Date.now())}`;
      await fs.rename(JOBS_FILE, backup).catch((e: unknown) => { console.error('[jobs] Could not preserve corrupt jobs.json as ' + backup + ':', e); });
      console.error(`[jobs] jobs.json is not an array — preserved as ${backup}, starting with an empty job list.`);
      jobs = [];
      jobsLoaded = true;
      return;
    }
    // R2-P1-S17-L4: validate every row — a parseable array containing
    // a null / non-object element used to be assigned unchecked, and a
    // single bad row then threw TypeError on property access in pump
    // (j.status), listJobs (createdAt sort) and getJob/cancelJob (j.id),
    // killing the whole job pump and the jobs list until someone
    // hand-edited data/jobs.json. Rows that are not objects, or lack a
    // string id / a known status, are dropped; the dropped rows are
    // preserved to a *.corrupt-<ts> backup like the corrupt-JSON branch
    // above. A non-numeric createdAt is repaired to 0 (sort-safe).
    const validJobs: Job[] = [];
    const droppedRows: unknown[] = [];
    const seenIds = new Set<string>();
    const nonNeg = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    for (const row of parsed) {
      if (
        typeof row !== 'object' || row === null || Array.isArray(row)
        || typeof (row as Job).id !== 'string' || !(row as Job).id.trim()
        || typeof (row as Job).status !== 'string'
        || !['queued', 'working', 'done', 'failed'].includes((row as Job).status)
        // R2-P2-S17-L3: a row without a string prompt/sessionId used
        // to load unchecked — the pump ran the runner with undefined
        // prompt/session and the Dashboard rendered an object prompt
        // as a React child. Such rows are dropped (preserved below).
        // R2-P3-S17-L4: whitespace-only prompt/sessionId passed the
        // truthiness check and queued/ran as-is, and an oversized disk
        // prompt bypassed createJob's cap (returned verbatim by
        // GET /api/jobs). Trim-and-require, and drop (never silently
        // truncate — R2-P2-S17-L7) a prompt over the create cap.
        || typeof (row as Job).prompt !== 'string' || !(row as Job).prompt.trim()
        || (row as Job).prompt.trim().length > MAX_JOB_PROMPT_CHARS
        || typeof (row as Job).sessionId !== 'string' || !(row as Job).sessionId.trim()
        || (row as Job).sessionId.trim().length > 200
        || (row as Job).id.trim().length > 200
        // Duplicate ids: getJob/cancelJob can only ever reach the
        // first, so later duplicates are dropped, not shadowed.
        || seenIds.has((row as Job).id.trim())
      ) {
        droppedRows.push(row);
        continue;
      }
      const job = row as Job;
      job.id = job.id.trim();
      job.prompt = job.prompt.trim();
      job.sessionId = job.sessionId.trim();
      seenIds.add(job.id);
      if (typeof job.createdAt !== 'number' || !Number.isFinite(job.createdAt)) job.createdAt = 0;
      // R2-P2-S17-L3: repair the remaining fields to renderable /
      // runnable types instead of trusting disk JSON.
      // R2-P3-S17-L4: an empty/whitespace pairingId/googleSub survived
      // the typeof repair — ownerMatches('', caller) never matches, so
      // the job was invisible and uncancellable while the pump still
      // ran it. Map blank (or absurdly long) owner fields to null
      // (legacy/owner), the same as a missing field.
      job.pairingId = typeof job.pairingId === 'string' && job.pairingId.trim() && job.pairingId.trim().length <= 200
        ? job.pairingId.trim()
        : null;
      job.googleSub = typeof job.googleSub === 'string' && job.googleSub.trim() && job.googleSub.trim().length <= 200
        ? job.googleSub.trim()
        : null;
      for (const k of ['startedAt', 'finishedAt'] as const) {
        if (typeof job[k] !== 'number' || !Number.isFinite(job[k])) delete job[k];
      }
      for (const k of ['summary', 'previewUrl', 'error', 'note'] as const) {
        if (typeof job[k] !== 'string') delete job[k];
        // R2-P3-S17-L4: bound disk text fields — GET /api/jobs returns
        // them verbatim, so a multi-MB summary ballooned every poll.
        else if ((job[k] as string).length > 8000) job[k] = (job[k] as string).slice(0, 8000);
      }
      if (typeof job.cancelRequested !== 'boolean') delete job.cancelRequested;
      if (job.filesChanged !== undefined) {
        // R2-P3-S17-L4: cap count + entry length (same payload reason).
        job.filesChanged = Array.isArray(job.filesChanged)
          ? job.filesChanged
            .filter((f): f is string => typeof f === 'string' && f.length <= 512)
            .slice(0, 500)
          : undefined;
      }
      if (job.tokenUsage !== undefined) {
        const tu: unknown = job.tokenUsage;
        if (typeof tu !== 'object' || tu === null || Array.isArray(tu)) {
          job.tokenUsage = undefined;
        } else {
          const rec = tu as Record<string, unknown>;
          const byAgent: Record<string, { promptTokens: number; completionTokens: number }> = {};
          if (typeof rec.byAgent === 'object' && rec.byAgent !== null && !Array.isArray(rec.byAgent)) {
            // C09-M3: cap disk byAgent like the cloud path (32 x 64).
            for (const [agent, entry] of Object.entries(rec.byAgent as Record<string, unknown>).slice(0, 32)) {
              if (typeof entry !== 'object' || entry === null) continue;
              const e = entry as Record<string, unknown>;
              byAgent[agent.slice(0, 64)] = { promptTokens: nonNeg(e.promptTokens), completionTokens: nonNeg(e.completionTokens) };
            }
          }
          job.tokenUsage = {
            promptTokens: nonNeg(rec.promptTokens),
            completionTokens: nonNeg(rec.completionTokens),
            ...(Object.keys(byAgent).length ? { byAgent } : {}),
          };
        }
      }
      validJobs.push(job);
    }
    // R2-P2-S17-L3: cap the loaded array at MAX_JOBS (createJob trims
    // only one finished row per create, so a hand-grown file stayed
    // oversized forever). Live jobs keep priority in file order, then
    // the newest finished rows fill the rest; the excess is preserved
    // with the other dropped rows.
    // R2-P3-S17-L3: NEVER drop a live row at load — with more than
    // MAX_JOBS live rows (hand-grown/legacy file) the old
    // [...live, ...finished].slice(0, MAX_JOBS) silently evicted the
    // excess queued work, contradicting the queue's refuse-never-
    // evict rule. Only finished rows are capped (to whatever room the
    // live set leaves); an oversized live set drains through the pump
    // while createJob refuses new work until it is back under the cap.
    if (validJobs.length > MAX_JOBS) {
      const live = validJobs.filter((j) => j.status === 'queued' || j.status === 'working');
      const finished = validJobs
        .filter((j) => j.status === 'done' || j.status === 'failed')
        .sort((a, b) => b.createdAt - a.createdAt);
      const finishedRoom = Math.max(0, MAX_JOBS - live.length);
      const keep = new Set<Job>([...live, ...finished.slice(0, finishedRoom)]);
      for (const j of validJobs) if (!keep.has(j)) droppedRows.push(j);
      const keptInOrder = validJobs.filter((j) => keep.has(j));
      validJobs.length = 0;
      validJobs.push(...keptInOrder);
    }
    if (droppedRows.length > 0) {
      const backup = `${JOBS_FILE}.corrupt-${String(Date.now())}`;
      await fs.writeFile(backup, JSON.stringify(droppedRows, null, 2), 'utf-8').catch((e: unknown) => { console.error('[jobs] Could not preserve dropped job rows as ' + backup + ':', e); });
      console.error(`[jobs] jobs.json contained ${String(droppedRows.length)} invalid row(s) — dropped, preserved as ${backup}.`);
    }
    jobs = validJobs;
    // Jobs stuck in 'working' were interrupted by a restart — re-queue them,
    // unless the user had asked to stop them: a cancelled job stays
    // cancelled instead of silently restarting.
    // R2-P1-S07-H1: a job whose pairing was revoked while it ran is
    // NOT re-queued either — a restart must not re-drive a revoked
    // pairing's work. It fails instead, like a cancelled job.
    let changed = false;
    for (const j of jobs) {
      // R2-P3-S17-L3: a loaded QUEUED row with cancelRequested (hand-
      // edited, or a cancel that persisted the flag without the status
      // flip) was neither failed here nor checked in pump(), so it ran
      // despite the recorded cancel. Fail it like a working one.
      if (j.status === 'queued' && j.cancelRequested) {
        j.status = 'failed';
        j.error = 'Cancelled by the user.';
        j.finishedAt = Date.now();
        changed = true;
      } else if (j.status === 'working') {
        if (j.cancelRequested) {
          j.status = 'failed';
          j.error = 'Cancelled by the user.';
          j.finishedAt = Date.now();
        } else if (j.pairingId && isPairingRevoked(j.pairingId)) {
          j.status = 'failed';
          j.error = 'Cancelled: the browser pairing that queued this job was revoked by the owner.';
          j.finishedAt = Date.now();
        } else {
          j.status = 'queued';
          j.note = 'Interrupted by a server restart — re-queued.';
        }
        changed = true;
      }
    }
    // The re-queue save is NOT inside the read try/catch: a save failure
    // must never fall into `jobs = []` and wipe the in-memory list.
    if (changed) await saveJobs().catch((e: unknown) => { console.error('[jobs] Failed to persist re-queued jobs:', e); });
  } catch (err: unknown) {
    // Slice 17 L3: only ENOENT means "no jobs file yet" (first boot).
    // Any other read error (EACCES, EMFILE, EISDIR, ...) used to start
    // empty with no backup, and the next createJob save then overwrote
    // the existing jobs.json with the empty-then-appended list — up to
    // 50 jobs destroyed by one transient read failure. Preserve the
    // unreadable file first (same pattern as the corrupt-JSON branch
    // above) and log loudly, so the job list survives.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      const backup = `${JOBS_FILE}.unreadable-${String(Date.now())}`;
      await fs.rename(JOBS_FILE, backup).catch((e: unknown) => { console.error('[jobs] Could not preserve unreadable jobs.json as ' + backup + ':', e); });
      console.error(`[jobs] jobs.json could not be read — preserved as ${backup}, starting with an empty job list:`, err);
    }
    jobs = [];
  }
  jobsLoaded = true;
}

/** Atomic save (MEDIUM bug): the old write went straight to jobs.json and
 * swallowed errors (`.catch(() => {})`) — a crash mid-write corrupted the
 * file and the next load discarded the whole list. Now the write goes to a
 * temp file + rename (atomic on the same filesystem), and a failure THROWS
 * so callers (createJob/cancelJob) report it instead of pretending the job
 * was saved. The pump's own saves catch + log instead (a save failure must
 * not kill a running job).
 * Slice 17 M1: saves are serialised through ONE promise chain (the
 * usage.ts / lessons.ts saveQueue pattern) — the unique tmp name stopped
 * the ENOENT clobber but NOT a lost update: two concurrent saves could
 * interleave so the earlier snapshot won the rename and the later job
 * vanished from disk (in-memory state stayed correct, so the loss only
 * showed after a restart). The chain makes write+rename atomic with
 * respect to other saves; the returned task still rejects to its caller
 * while the chain itself never breaks. */
let saveQueue: Promise<void> = Promise.resolve();

async function saveJobs(): Promise<void> {
  const task = saveQueue.then(() => saveJobsNow());
  saveQueue = task.catch(() => {});
  return task;
}

async function saveJobsNow(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await atomicWriteFile(JOBS_FILE, JSON.stringify(jobs, null, 2)); // C20-M12
  // A09-M5: mirror every save to Firestore (best-effort, never throws).
  mirrorJobsToCloud();
}

/** Queue capacity. R2P1-S22-L1: the queue refuses new work when full
 * instead of silently evicting the oldest jobs — the old
 * `push` + `slice(-50)` dropped the OLDEST entries, which under FIFO
 * are the still-queued ones, with no error to the caller. One
 * pairing flooding the Jobs panel could drop every other pairing's
 * queued work. */
export const MAX_JOBS = 50;

/** Thrown by createJob when the queue holds MAX_JOBS live
 * (queued/working) jobs. The HTTP route maps this to 429; the
 * agent's queue_job tool path surfaces the message as its error. */
export const JOB_QUEUE_FULL_MESSAGE = 'Job queue is full — wait for a queued job to finish, then try again.';

/** R2-P2-S17-L6: per-pairing live-job quota, enforced inside
 * createJob so BOTH entry paths share it — the HTTP route's 10/min
 * throttle never covered the agent's queue_job tool, so one looping
 * pairing could occupy all 50 global live slots and starve every
 * other pairing. */
export const MAX_LIVE_JOBS_PER_PAIRING = 10;
export const JOB_PAIRING_QUOTA_MESSAGE = `Too many live jobs for this browser (limit ${String(MAX_LIVE_JOBS_PER_PAIRING)} queued/working) — wait for one to finish, then try again.`;

/** R2-P2-S17-L7: prompt length cap, announced and enforced by
 * rejection — never silent truncation. The old 2000-char slice cut
 * detailed build specs mid-sentence on both creation paths while
 * reporting success. 8000 covers a detailed spec; jobs.json stays
 * bounded (50 x 8 KB). */
export const MAX_JOB_PROMPT_CHARS = 8000;
export function jobPromptTooLongMessage(length: number): string {
  return `Job prompt is too long (${String(length)} characters; limit ${String(MAX_JOB_PROMPT_CHARS)}) — shorten it and try again. Nothing was queued.`;
}

/** Queue a job. The creating pairing is stamped on the job (S18-H9):
 * list/cancel filter by it, and the runner executes the turn with it.
 * R1 L8: the id is 128-bit random (crypto.randomUUID), not
 * Date.now()+Math.random() (~26 bits + timestamp, sprayable within a
 * time window) — the owner check on GET/cancel is the only thing that
 * stood between enumerable ids and cross-pairing job reads. */
export async function createJob(prompt: string, sessionId: string, pairingId?: string | null, googleSub?: string | null): Promise<Job> {
  // C09-M4: producers stop at shutdown — no new job after the flush.
  if (jobWorkerStopped) throw new Error('Server is shutting down — job not queued. Please try again in a moment.');
  await ensureJobsHydrated();
  await loadJobs();
  const trimmedPrompt = (prompt || '').trim();
  if (!trimmedPrompt) throw new Error('Job prompt is empty — nothing was queued.'); // A09-L6
  if (trimmedPrompt.length > MAX_JOB_PROMPT_CHARS) {
    throw new Error(jobPromptTooLongMessage(trimmedPrompt.length));
  }
  // R2-P3-S17-L4: blank owner fields stamp as null (legacy), never ''
  // — an '' pairingId job is invisible/uncancellable yet still runs.
  const cleanOwner = (v: string | null | undefined): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null;
  const job: Job = {
    id: `job_${crypto.randomUUID().replace(/-/g, '')}`,
    prompt: trimmedPrompt,
    sessionId: (sessionId || '').trim() || newSessionId(),
    pairingId: cleanOwner(pairingId),
    googleSub: cleanOwner(googleSub),
    status: 'queued',
    createdAt: Date.now(),
  };
  // S13-H2 (2026-12-02): the queue is FIFO — the old `unshift` put every
  // new job at the FRONT, so pump() (which takes the first queued job)
  // always ran the NEWEST job first and an older queued job starved
  // behind every later arrival.
  // R2P1-S22-L1: refuse instead of silently evicting — when the queue
  // already holds MAX_JOBS live jobs, the new job is refused with an
  // honest error rather than pushing an older queued job out of the
  // list. Finished jobs are trimmed instead: with live < MAX_JOBS
  // there is always at least one finished entry to drop, so no queued
  // work is ever lost to the cap.
  const liveCount = jobs.filter((j) => j.status === 'queued' || j.status === 'working').length;
  // Pass3 C28-M6: owner reserve — non-owner jobs cap 5 below the
  // global live cap so the owner can always queue.
  const isOwnerJob = job.pairingId === null || isOwnerPairing(job.pairingId);
  if (liveCount >= (isOwnerJob ? MAX_JOBS : MAX_JOBS - 5)) {
    throw new Error(JOB_QUEUE_FULL_MESSAGE);
  }
  // R2-P2-S17-L6: per-pairing live quota (see constant above).
  const pairingKey = job.pairingId ?? 'legacy';
  const pairingLive = jobs.filter(
    (j) => (j.pairingId ?? 'legacy') === pairingKey && (j.status === 'queued' || j.status === 'working'),
  ).length;
  if (!isOwnerJob && pairingLive >= MAX_LIVE_JOBS_PER_PAIRING) {
    throw new Error(JOB_PAIRING_QUOTA_MESSAGE);
  }
  // A28-M6: uid dimension — rotating pairings under one signed-in
  // account share the same live-job quota.
  if (job.googleSub) {
    const uidLive = jobs.filter(
      (j) => j.googleSub === job.googleSub && (j.status === 'queued' || j.status === 'working'),
    ).length;
    if (!isOwnerJob && uidLive >= MAX_LIVE_JOBS_PER_PAIRING) throw new Error(JOB_PAIRING_QUOTA_MESSAGE);
  }
  let trimmedFinished: Job | null = null;
  let trimmedIdx = -1;
  if (jobs.length >= MAX_JOBS) {
    trimmedIdx = jobs.findIndex((j) => j.status === 'done' || j.status === 'failed');
    if (trimmedIdx === -1) throw new Error(JOB_QUEUE_FULL_MESSAGE);
    trimmedFinished = jobs[trimmedIdx] ?? null;
    jobs.splice(trimmedIdx, 1);
  }
  jobs.push(job);
  try {
    await saveJobs();
  } catch (err) {
    // R2-P2-S17-L2: roll back — the caller is told the job was NOT
    // queued, so it must not linger in memory, show in the list, be
    // persisted by the next save, or run on the next pump trigger.
    const idx = jobs.findIndex((j) => j.id === job.id);
    if (idx !== -1) jobs.splice(idx, 1);
    if (trimmedFinished && !jobs.some((j) => j.id === trimmedFinished?.id)) {
      jobs.splice(Math.min(trimmedIdx, jobs.length), 0, trimmedFinished);
    }
    throw err;
  }
  void pump();
  return { ...job }; // A09-L6: callers never hold the live registry object
}

/** List jobs visible to this pairing (S18-H9): the legacy/owner pairing
 * sees its own jobs plus jobs queued before pairing stamps existed;
 * any other pairing sees only the jobs it queued.
 * R2-P1-S07-M1: the filter is ownerMatches on the caller's owner key
 * (same rule as GET /api/jobs/:id and listActiveTurnsForOwner) — the
 * old strict pairing-id filter hid legacy jobs from owner pairings
 * even though the single-job route and the same response's
 * active-turns list showed them. Pass callerOwnerKey
 * (ownerKeyForPairing(pairingId)) from routes; without it the legacy
 * strict filter applies (boot-resume callers list everything). */
export async function listJobs(pairingId?: string | null, callerOwnerKey?: string): Promise<Job[]> {
  await ensureJobsHydrated();
  await loadJobs();
  const sorted = [...jobs].sort((a, b) => b.createdAt - a.createdAt).map((j) => ({ ...j })); // A09-L6 copies
  if (pairingId === undefined) return sorted;
  if (callerOwnerKey !== undefined) {
    return sorted.filter((j) => ownerMatches(j.pairingId ?? 'legacy', callerOwnerKey));
  }
  if (pairingId === null) return sorted.filter((j) => (j.pairingId ?? null) === null);
  return sorted.filter((j) => j.pairingId === pairingId);
}

export async function getJob(id: string): Promise<Job | null> {
  await ensureJobsHydrated();
  await loadJobs();
  const found = jobs.find((j) => j.id === id);
  return found ? { ...found } : null; // A09-L6 copy
}

/** C20-M5/H2: remove every job referencing a deleted session (prompt+
 * history in jobs.json + cloud mirror, re-runnable) and persist. */
export async function deleteJobsForSession(sessionId: string): Promise<boolean> {
  await loadJobs();
  const before = jobs.length;
  jobs = jobs.filter((j) => j.sessionId !== sessionId);
  if (jobs.length === before) return true;
  try { await saveJobs(); return true; } catch { return false; }
}

export async function cancelJob(id: string): Promise<boolean> {
  await loadJobs();
  const job = jobs.find((j) => j.id === id);
  if (!job || job.status === 'done' || job.status === 'failed') return false;
  if (job.status === 'queued') {
    job.status = 'failed';
    job.error = 'Cancelled by the user.';
    job.finishedAt = Date.now();
    // C09-L5: busy-wait bookkeeping must not leak per cancelled job.
    jobBusySince.delete(job.id);
    jobBusyAttempts.delete(job.id);
    // R2-P2-S17-L2: on save failure the in-memory cancel STAYS
    // applied (the stop must work) and the error still surfaces —
    // the route calls cancelJobTurn in a finally either way. Rolling
    // back would resurrect a job the user explicitly stopped.
    await saveJobs();
    return true;
  }
  // 'working' jobs used to be un-cancellable (only 'queued' could stop),
  // so a running build had no stop at all. Flag it instead: the cancel
  // route also sets the session cancel flag so the turn loop stops at its
  // next round boundary, and pump() below marks the job 'failed' rather
  // than 'done' once the runner settles.
  job.cancelRequested = true;
  await saveJobs();
  return true;
}

/** R2-P1-S07-H1: cancel every queued/working job of one pairing (the
 * revoke handler's server-side stop — it bypasses the request-scoped
 * ownership gates, which the revoked browser can no longer pass).
 * Queued jobs fail at once; working jobs get cancelRequested (the
 * pump marks them failed once the runner settles) and their ids are
 * returned so the caller can also cancelJobTurn them and stop the
 * turn loop promptly. */
export async function cancelJobsForPairing(pairingId: string): Promise<{ failed: string[]; working: string[] }> {
  await loadJobs();
  const failed: string[] = [];
  const working: string[] = [];
  let changed = false;
  for (const job of jobs) {
    if (job.pairingId !== pairingId) continue;
    if (job.status === 'queued') {
      job.status = 'failed';
      job.error = 'Cancelled: the browser pairing that queued this job was revoked by the owner.';
      job.finishedAt = Date.now();
      jobBusySince.delete(job.id);
      jobBusyAttempts.delete(job.id);
      failed.push(job.id);
      changed = true;
    } else if (job.status === 'working') {
      job.cancelRequested = true;
      working.push(job.id);
      changed = true;
    }
  }
  if (changed) {
    // R2-P2-S17-L2: a save failure must not swallow the working ids —
    // the revoke handler needs them to cancelJobTurn the live turns.
    // The in-memory cancel stays applied; log the persistence failure.
    await saveJobs().catch((e: unknown) => { console.error('[jobs] Failed to persist pairing job cancellation:', e); });
  }
  return { failed, working };
}

/** Register the turn runner (provided by the orchestrator) and start the pump. */
let jobWorkerStopped = false;
export function startJobWorker(runTurn: JobRunner): void {
  jobWorkerStopped = false;
  runner = runTurn;
  void pump();
}
/** A09-M6: shutdown stops new job admission/pump starts. */
export function stopJobWorker(): void { jobWorkerStopped = true; }

/** R2-P3-S01-M3: how long the pump waits before retrying a job whose
 * session was busy, when no other session's job can run meanwhile. */
export const JOB_SESSION_BUSY_RETRY_MS = 1000;
/** A09-L3: a job waiting on a busy session backs off and eventually
 * fails honestly instead of spinning the pump at 1s forever. */
export const JOB_SESSION_BUSY_MAX_WAIT_MS = 30 * 60_000;
const jobBusySince = new Map<string, number>();
const jobBusyAttempts = new Map<string, number>();
let deferredRetryTimer: ReturnType<typeof setTimeout> | null = null;

async function pump(): Promise<void> {
  if (workerRunning || !runner || jobWorkerStopped) return;
  workerRunning = true;
  // Sessions whose turn start just refused as already-running: their
  // queued jobs wait (re-queued, not failed) while other sessions'
  // jobs run; when only busy-session jobs remain, wait and retry.
  const busySessions = new Set<string>();
  // A04-M6: deferred jobs are skipped for this pump run so other
  // sessions' jobs are not head-of-line blocked behind one deferral.
  const deferredJobIds = new Set<string>();
  try {
    await loadJobs();
    while (!jobWorkerStopped && jobs.some((j) => j.status === 'queued' && !deferredJobIds.has(j.id))) {
      // Pass2 B28-M5: owner lane — legacy/owner-pairing jobs run
      // ahead of queued visitor jobs (FIFO within each lane).
      const runnable = (j: Job): boolean => j.status === 'queued' && !busySessions.has(j.sessionId) && !deferredJobIds.has(j.id);
      const job = jobs.find((j) => runnable(j) && (!j.pairingId || isOwnerPairing(j.pairingId)))
        ?? jobs.find(runnable);
      if (!job) {
        // Only session-busy jobs are queued: wait (with backoff) for
        // the running turn(s) to settle, then retry them. A09-L3:
        // jobs busy past the max wait fail honestly.
        let maxAttempts = 0;
        for (const j of jobs) {
          if (j.status !== 'queued' || deferredJobIds.has(j.id)) continue;
          const since = jobBusySince.get(j.id);
          if (since !== undefined && Date.now() - since >= JOB_SESSION_BUSY_MAX_WAIT_MS) {
            j.status = 'failed';
            j.error = 'Session stayed busy with another turn for over 30 minutes — job not run. Queue it again when the session is free.';
            j.finishedAt = Date.now();
            jobBusySince.delete(j.id);
            jobBusyAttempts.delete(j.id);
            await saveJobs().catch((e: unknown) => { console.error('[jobs] Failed to persist job state:', e); });
          } else {
            maxAttempts = Math.max(maxAttempts, jobBusyAttempts.get(j.id) ?? 0);
          }
        }
        if (!jobs.some((j) => j.status === 'queued' && !deferredJobIds.has(j.id))) break;
        const backoffMs = Math.min(30_000, JOB_SESSION_BUSY_RETRY_MS * 2 ** Math.min(maxAttempts, 5));
        await new Promise((resolve) => { setTimeout(resolve, backoffMs); });
        busySessions.clear();
        continue;
      }
      // R2-P3-S17-L3 defence in depth: never start a queued job whose
      // cancel was recorded (load also fails these rows).
      if (job.cancelRequested) {
        job.status = 'failed';
        job.error = 'Cancelled by the user.';
        job.finishedAt = Date.now();
        await saveJobs().catch((e: unknown) => { console.error('[jobs] Failed to persist job state:', scrubKeyMaterial(e instanceof Error ? e.message : String(e))); });
        continue;
      }
      // R2-P1-S07-H1: never start a queued job whose pairing was
      // revoked after it was queued (revoke between queue and pump,
      // or a restart that re-queued before the revoke landed). The
      // job fails instead of burning quota and writing files.
      if (job.pairingId && isPairingRevoked(job.pairingId)) {
        job.status = 'failed';
        job.error = 'Cancelled: the browser pairing that queued this job was revoked by the owner.';
        job.finishedAt = Date.now();
        await saveJobs().catch((e: unknown) => { console.error('[jobs] Failed to persist job state:', scrubKeyMaterial(e instanceof Error ? e.message : String(e))); });
        continue;
      }
      job.status = 'working';
      job.startedAt = Date.now();
      job.note = undefined;
      // saveJobs throws on failure now; inside the pump a failed persist
      // must be logged, not fatal — the job itself still runs.
      await saveJobs().catch((e: unknown) => { console.error('[jobs] Failed to persist job state:', scrubKeyMaterial(e instanceof Error ? e.message : String(e))); });
      let requeuedSessionBusy = false;
      try {
        const result = await runner(job);
        if (job.cancelRequested) {
          // The user stopped this job while it ran: it is a cancellation,
          // not a successful finish — even if the runner's turn resolved.
          job.status = 'failed';
          job.error = 'Cancelled by the user.';
          job.summary = undefined;
          job.previewUrl = undefined;
          // Same as summary/preview: a cancelled job carries no result,
          // so its files/tokens are cleared too (the files themselves
          // stay on disk — only the job record drops them).
          job.filesChanged = undefined;
          job.tokenUsage = undefined;
        } else {
          job.status = 'done';
          // A09-L6: cap result fields at settle, like the loader does.
          job.summary = typeof result.summary === 'string' ? result.summary.slice(0, 8000) : result.summary;
          job.previewUrl = typeof result.previewUrl === 'string' ? result.previewUrl.slice(0, 8000) : result.previewUrl;
          job.filesChanged = Array.isArray(result.filesChanged)
            ? result.filesChanged.filter((f) => typeof f === 'string' && f.length <= 512).slice(0, 500)
            : result.filesChanged;
          job.tokenUsage = result.tokenUsage;
        }
      } catch (err: unknown) {
        if (err instanceof JobDeferredError && !job.cancelRequested) {
          // R2-P3-S07-H3: fail closed — leave the job queued for a
          // later pump instead of running it against an unread
          // registry or failing it outright.
          job.status = 'queued';
          job.note = 'Waiting for the pairing registry to finish loading — will retry.';
          await saveJobs().catch((e: unknown) => { console.error('[jobs] Failed to persist deferred job state:', e); });
          // A04-M6/A09-L3: skip this job for the rest of this pump
          // run (other sessions proceed) and arm ONE retry timer.
          deferredJobIds.add(job.id);
          if (!deferredRetryTimer) {
            deferredRetryTimer = setTimeout(() => { deferredRetryTimer = null; void pump(); }, 30_000);
            deferredRetryTimer.unref?.();
          }
          continue;
        }
        // Typed message: an Error's message (or its String() form when
        // the message is empty), a thrown string/number/boolean as-is,
        // 'Job failed' for anything else (a thrown object stringifies
        // to the useless '[object Object]', so it gets the fallback).
        const thrownMessage = (e: unknown): string => {
          if (e instanceof Error) return e.message || String(e);
          if (typeof e === 'string') return e;
          if (typeof e === 'number' || typeof e === 'boolean' || typeof e === 'bigint') return String(e);
          return 'Job failed';
        };
        const message = thrownMessage(err);
        // R2-P3-S01-M3: the turn never started because another turn
        // holds this session (e.g. a hung job turn past its safety
        // timeout, or a live chat turn). That is not this job's
        // failure — re-queue it and let other sessions' jobs run; it
        // retries once the session frees up. A cancelled job still
        // fails as cancelled.
        if (!job.cancelRequested && message.startsWith(TURN_ALREADY_RUNNING_ERROR_PREFIX)) {
          requeuedSessionBusy = true;
          busySessions.add(job.sessionId);
          if (!jobBusySince.has(job.id)) jobBusySince.set(job.id, Date.now());
          jobBusyAttempts.set(job.id, (jobBusyAttempts.get(job.id) ?? 0) + 1);
          job.status = 'queued';
          job.startedAt = undefined;
          job.finishedAt = undefined;
          job.error = undefined;
          job.note = 'Waiting for the current turn in this session to finish — re-queued.';
        } else {
          job.status = 'failed';
          job.error = job.cancelRequested
            ? 'Cancelled by the user.'
            : scrubKeyMaterial(message).slice(0, 500);
        }
      }
      if (!requeuedSessionBusy) {
        job.finishedAt = Date.now();
        jobBusySince.delete(job.id);
        jobBusyAttempts.delete(job.id);
      }
      await saveJobs().catch((e: unknown) => { console.error('[jobs] Failed to persist job state:', scrubKeyMaterial(e instanceof Error ? e.message : String(e))); });
    }
  } finally {
    workerRunning = false;
  }
}
