// One-click deploy: build-check the current project → push to GitHub
// (Git Data API, no local git) → deploy on Render → poll the Render API
// for live status when RENDER_API_KEY is set.
// Used by POST /api/deploy (Deploy button) and the deploy_site agent tool.
// Env: GITHUB_TOKEN (or the one-click connected token), RENDER_API_KEY
// (fully-auto path: creates/reuses one Render static site per repo via
// the Render API, then triggers + polls the deploy),
// RENDER_DEPLOY_HOOK_URL (legacy single-repo path, used only when no API
// key is set), RENDER_SERVICE_URL (optional fallback live URL),
// RENDER_SERVICE_ID (optional).
// Nothing here pretends: when Render is not wired up the job ends in
// `setup-needed` with the exact one-time steps instead of a fake success.
import fs from 'fs/promises';
import { readCappedBodyText } from './cappedBody.ts';
import { scrubKeyMaterial } from './keyScrub.ts';
import { fetchAllowlisted } from './ssrfFetch.ts';
import fsSync from 'fs';
import path from 'path';
import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { pushFilesToGitHub, collectProjectDir } from './githubPush.ts';
import { getGitHubConnection } from './githubAuth.ts';
import { isOwnerPairing } from './pairingRegistry.ts';
import { projectDirStem } from './sessionOwnership.ts';
import { getCloudUid, getFirestoreDb } from './durableMemory.ts';
import { createStaticSite, triggerServiceDeploy, checkRenderService, findRenderServiceByName, getLatestRenderDeploy, normalizeRepoRef, TERMINAL_RENDER_DEPLOY_STATUSES } from './renderApi.ts';

export type DeployStage =
  | 'building'
  | 'pushing'
  | 'deploying'
  | 'live'
  | 'triggered'
  | 'setup-needed'
  | 'error';

export interface DeployJob {
  id: string;
  stage: DeployStage;
  message: string;
  /** Pairing that started the deploy (S18-H6): the deploy job is only
   * visible to its owner (GET /api/deploy/:jobId checks it). */
  pairingId?: string | null;
  /** In-flight guard key (pairing, repo, branch) this job holds, if
   * any (R2-P1-S10-L2): persisted with the job so a boot restore can
   * re-hydrate the guard for a deploy that was still running when the
   * server went down. */
  guardKey?: string;
  /** R2-P2-S10-L3: for a `triggered` job, when its guard hold ends
   * (ISO). Poll-timeout holds run the full TTL; untracked-by-design
   * outcomes (legacy hook / no deploy id) hold only briefly; a
   * live-but-unprobeable job holds not at all. Absent on pre-fix
   * jobs — those fall back to the TTL from updatedAt. */
  guardHoldUntil?: string;
  /** R2-P3-S10-L8: true once a Render deploy for this job may have
   * started (service created, in-flight deploy adopted, trigger or
   * legacy hook fired). Persisted so a boot restore can tell a job
   * that was merely queued/building (never started anything —
   * restore as retryable `error`) from one whose Render deploy may
   * still be running (restore as `triggered` with a guard hold). */
  renderTriggered?: boolean;
  /** A09-L5: user cancelled this deploy (checked after slot
   * acquisition and between stages, before push/trigger). */
  cancelRequested?: boolean;
  /** Branch this deploy targets (exact case — git branches are
   * case-sensitive, R2-P2-S10-L2). */
  branch?: string;
  repo?: string;
  repoUrl?: string;
  commitUrl?: string;
  liveUrl?: string;
  dashboardUrl?: string;
  setupNeeded?: string[];
  error?: string;
  createdAt: string;
  updatedAt: string;
}

const jobs = new Map<string, DeployJob>();

/** Test-only: how many deploy jobs are currently tracked. */
export function deployJobsCountForTests(): number {
  return jobs.size;
}

/** Test-only: the job id a guard key currently points at, if any
 * (R4 F-09: an evicted job must leave no stale guard entry). */
export function deployInFlightGuardForTests(guardKey: string): string | undefined {
  return inFlightDeploys.get(guardKey);
}

export function getDeployJob(id: string): DeployJob | undefined {
  return jobs.get(id);
}

/** Test-only: drop all in-memory jobs + guards (simulates a server
 * restart — R2-P1-S10-L2: restoreDeployJobs must bring the persisted
 * jobs back). */
export function clearDeployJobsForTests(): void {
  jobs.clear();
  inFlightDeploys.clear();
}

/** R2-P1-S10-L3: serialise all deploy file-store mutations through a
 * single in-process promise chain. The file fallbacks below are
 * read-modify-write (read the whole JSON file, change one key, write
 * it back); two concurrent deploys in file-fallback mode used to race
 * — both read the same content, each added its own key, and the last
 * writer silently dropped the first deploy's record. Every file
 * mutation (service records and job records alike) goes through this
 * lock; reads stay unlocked (the tmp-file + rename write is atomic,
 * so a concurrent read sees the old or the new file, never a torn
 * one). Never throws on its own — a rejected step still advances the
 * chain so one failed mutation cannot wedge the store. */
let deployFileStoreQueue: Promise<void> = Promise.resolve();
function withDeployFileStoreLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = deployFileStoreQueue.then(fn, fn);
  deployFileStoreQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// ---------------------------------------------------------------------------
// Durable deploy jobs (R2-P1-S10-L2).
//
// Deploy jobs used to live only in the in-memory `jobs` map: a server
// restart/redeploy inside the 5-minute poll window lost the job record
// AND its in-flight guard, so the UI got a 404 and a retry started a
// second deploy. Jobs are now persisted on every stage change —
// Firestore when cloud storage is configured (same db/uid handle as the
// deploy-service records), else the local data/deploy-jobs.json file
// (same convention as githubAuth.ts) — and restored at boot by
// restoreDeployJobs (called from server.ts).
// ---------------------------------------------------------------------------

const DEPLOY_JOBS_COLLECTION = 'deployJobs';
const DEPLOY_JOBS_FILE = path.join(path.resolve(process.cwd(), 'data'), 'deploy-jobs.json');
/** The durable job file keeps the newest N jobs (same bound as the
 * in-memory map cap), exempting in-flight jobs (R2-P2-S10-L6).
 * Firestore terminal docs older than 7 days are pruned at restore
 * and the restore read is bounded (R2-P2-S10-L5). */
export const DEPLOY_JOBS_MAX_RECORDS = 50;

/** R2-P3-S10-L6: an optional field, when present, must have the type
 * the rest of the deploy path dereferences. A corrupt record (repo:
 * 123, guardKey: 456) used to pass validation, be restored, and then
 * throw inside deployTargetsSameRepo on EVERY startDeploy until its
 * guard hold expired — one malformed durable record denied all
 * deploys. Reject such records at the store boundary instead. */
function optionalStringField(value: Record<string, unknown>, key: string): boolean {
  return value[key] === undefined || typeof value[key] === 'string';
}

function isDeployJobRecord(value: unknown): value is DeployJob {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value.id) && value.message !== undefined && typeof value.message === 'string' && value.message.length <= 4000 &&
    typeof value.stage === 'string' &&
    ['building', 'pushing', 'deploying', 'live', 'triggered', 'setup-needed', 'error'].includes(value.stage) &&
    typeof value.message === 'string' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    // R2-P2-S10-L6: unparseable timestamps made every cap/restore
    // sort arbitrary (NaN comparisons) — reject the record instead.
    !Number.isNaN(Date.parse(value.createdAt)) &&
    !Number.isNaN(Date.parse(value.updatedAt)) &&
    // R2-P3-S10-L6: type-check every optional field the guard scan,
    // restore conversion and UI dereference.
    (value.pairingId === undefined || value.pairingId === null || typeof value.pairingId === 'string') &&
    optionalStringField(value, 'guardKey') &&
    optionalStringField(value, 'branch') &&
    optionalStringField(value, 'repo') &&
    optionalStringField(value, 'repoUrl') &&
    optionalStringField(value, 'commitUrl') &&
    optionalStringField(value, 'liveUrl') &&
    optionalStringField(value, 'dashboardUrl') &&
    optionalStringField(value, 'error') &&
    (value.guardHoldUntil === undefined ||
      (typeof value.guardHoldUntil === 'string' && !Number.isNaN(Date.parse(value.guardHoldUntil)))) &&
    (value.renderTriggered === undefined || typeof value.renderTriggered === 'boolean') &&
    (value.setupNeeded === undefined ||
      (Array.isArray(value.setupNeeded) && value.setupNeeded.every((s) => typeof s === 'string')))
  );
}

async function readDeployJobsFile(): Promise<Record<string, DeployJob>> {
  try {
    if ((await fs.stat(DEPLOY_JOBS_FILE)).size > 2 * 1024 * 1024) return {};
    const raw = await fs.readFile(DEPLOY_JOBS_FILE, 'utf-8');
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch {
      const backup = `${DEPLOY_JOBS_FILE}.corrupt-${String(Date.now())}`;
      await fs.rename(DEPLOY_JOBS_FILE, backup).catch(() => undefined);
      console.error(`[deploy] deploy-jobs.json corrupt — preserved as ${backup}`);
      return {};
    }
    if (!isRecord(parsed)) return {};
    const out: Record<string, DeployJob> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (isDeployJobRecord(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function capDeployJobs(records: Record<string, DeployJob>): Record<string, DeployJob> {
  const entries = Object.entries(records);
  if (entries.length <= DEPLOY_JOBS_MAX_RECORDS) return records;
  // R2-P2-S10-L6: non-evictable jobs (running, or `triggered` inside
  // its guard hold) are exempt — the old newest-50 cap dropped a
  // job in its silent 5-minute poll when 50 newer jobs landed, and a
  // restart then lost exactly the running job durability exists for.
  // Evictable jobs fill the remaining slots newest-first.
  const kept = entries.filter(([, j]) => !isEvictableDeployJob(j));
  const evictable = entries
    .filter(([, j]) => isEvictableDeployJob(j))
    .sort((a, b) => Date.parse(a[1].updatedAt) - Date.parse(b[1].updatedAt));
  const slots = Math.max(0, DEPLOY_JOBS_MAX_RECORDS - kept.length);
  return Object.fromEntries([...kept, ...(slots > 0 ? evictable.slice(-slots) : [])]);
}

async function writeDeployJobsFile(records: Record<string, DeployJob>): Promise<void> {
  await fs.mkdir(path.dirname(DEPLOY_JOBS_FILE), { recursive: true });
  const capped = capDeployJobs(records);
  const tmp = `${DEPLOY_JOBS_FILE}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.writeFile(tmp, JSON.stringify(capped, null, 2), 'utf-8');
  await fs.rename(tmp, DEPLOY_JOBS_FILE);
}

/** R2-P2-S10-M3: strip undefined-valued keys before a Firestore
 * set(). Job/record snapshots carry explicit undefined in reachable
 * states (guardKey on a guard-less job, liveUrl, setupNeeded,
 * serviceUrl) and the Admin SDK throws on undefined field values
 * (no ignoreUndefinedProperties is configured), so those writes
 * silently fell back to the ephemeral local file — wiped on exactly
 * the redeploy durability exists to survive. */
export function cleanForFirestore<T extends Record<string, unknown>>(value: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** R2-P2-S10-L1: persists are chained per job id so snapshots land in
 * call order. Fire-and-forget Firestore set() calls used to complete
 * in network order — a slow `deploying` write could land after the
 * `live` write and regress the stored stage, so a restart restored a
 * finished job as still-running with a fresh guard hold. */
const persistChains = new Map<string, Promise<void>>();
// C09-L2: latest snapshot per job, so a timed-out persist can
// re-persist the newest stage after the abandoned write settles.
const latestDeploySnapshots = new Map<string, DeployJob>();

/** Best-effort persist of one job snapshot — never throws. Called on
 * every stage change (update()) and at creation, so a restart at any
 * point finds the latest known stage. Firestore first; on failure (or
 * when unconfigured) the local file, serialised through the L3 mutex
 * so concurrent deploys cannot lose each other's record. */
export function persistDeployJob(job: DeployJob): Promise<void> {
  const snapshot: DeployJob = { ...job };
  latestDeploySnapshots.set(job.id, snapshot);
  const prev = persistChains.get(job.id) ?? Promise.resolve();
  const run = prev.then(
    () => persistDeployJobNow(snapshot),
    () => persistDeployJobNow(snapshot),
  );
  persistChains.set(job.id, run);
  void run.then(() => {
    if (persistChains.get(job.id) === run) {
      persistChains.delete(job.id);
      latestDeploySnapshots.delete(job.id);
    }
  });
  return run;
}

/** B09-M5: shutdown flush — wait (bounded) for per-job persist chains. */
export async function flushDeployJobPersists(timeoutMs = 5000): Promise<void> {
  const chains = [...persistChains.values()];
  if (!chains.length) return;
  await Promise.race([
    Promise.allSettled(chains),
    new Promise((r) => setTimeout(r, timeoutMs)),
  ]);
}

async function persistDeployJobNow(snapshot: DeployJob): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(snapshot.id)) { console.error('[deploy] refusing invalid deploy job id'); return; }
  snapshot = { ...snapshot, message: String(snapshot.message ?? '').slice(0, 4000),
    liveUrl: snapshot.liveUrl?.slice(0, 2048), dashboardUrl: snapshot.dashboardUrl?.slice(0, 2048),
    setupNeeded: snapshot.setupNeeded?.slice(0, 50).map((x) => x.slice(0, 500)) };
  const handle = getDeployServicesCloudHandle();
  if (handle) {
    const writeOnce = async (snap: DeployJob): Promise<'ok' | 'timeout' | 'error'> => {
      const write = handle.db.collection('nexus_users').doc(handle.uid).collection(DEPLOY_JOBS_COLLECTION).doc(snap.id).set(cleanForFirestore({ ...snap }));
      try {
        await Promise.race([
          write,
          new Promise((_, reject) => setTimeout(() => reject(new Error('deploy persist timeout')), 10_000)),
        ]);
        return 'ok';
      } catch (err) {
        if (err instanceof Error && err.message === 'deploy persist timeout') {
          // C09-L2: the abandoned write may still land and regress the
          // stored stage. Wait (bounded) for it to settle INSIDE the
          // per-job chain, then the caller re-persists the latest.
          await Promise.race([
            Promise.resolve(write).catch(() => undefined),
            new Promise((r) => setTimeout(r, 10_000)),
          ]);
          return 'timeout';
        }
        console.error('[deploy] Failed to persist deploy job to Firestore (file copy still written):', err);
        return 'error';
      }
    };
    const first = await writeOnce(snapshot);
    if (first === 'timeout') {
      const latest = latestDeploySnapshots.get(snapshot.id) ?? snapshot;
      console.error('[deploy] Deploy persist timed out — re-persisting latest snapshot to restore stage order.');
      await writeOnce(latest);
      snapshot = { ...latest };
    }
  }
  try {
    await withDeployFileStoreLock(async () => {
      const records = await readDeployJobsFile();
      records[snapshot.id] = snapshot;
      await writeDeployJobsFile(records);
    });
  } catch (err) {
    console.error('[deploy] Failed to persist deploy job to local file:', err);
  }
}

/** Restore persisted deploy jobs into the in-memory map at boot
 * (R2-P1-S10-L2). Jobs that were still running when the server went
 * down are NOT resumed — no poll is running anymore — so they come
 * back as `triggered` ("still running on Render, check the
 * dashboard"). Already-terminal jobs come back as-is so a polling UI
 * still finds them. Never throws; a failed restore only means
 * post-restart polls 404 like before.
 *
 * R2-P2-S10-M2 fixes: the guard holder per key is the NEWEST blocking
 * job (first-wins let an expired older `triggered` job claim the key
 * while a fresher one was still running); the mid-run conversion is
 * PERSISTED and its guard hold is derived from the ORIGINAL
 * updatedAt, so repeated restarts cannot grant a fresh 30-minute
 * hold forever. server.ts awaits this before listen().
 *
 * R2-P2-S10-L5/L6: the Firestore read is bounded (newest 200 by
 * updatedAt when the query API is available), terminal docs older
 * than 7 days are pruned, and the restore cap exempts non-evictable
 * jobs exactly like the file cap. */
/** Structural view of the Firestore query surface used below — the
 * real Admin SDK query and the test fakes both satisfy it, and the
 * typeof guards keep a handle without query support on the plain
 * collection read. */
interface FirestoreDocLike {
  data: () => unknown;
  ref?: { delete: () => Promise<unknown> };
}
interface FirestoreQueryLike {
  get: () => Promise<{ docs: FirestoreDocLike[] }>;
  where: (field: string, op: string, value: unknown) => FirestoreQueryLike;
  orderBy: (field: string, dir: string) => FirestoreQueryLike;
  limit: (n: number) => FirestoreQueryLike;
  startAfter: (doc: FirestoreDocLike) => FirestoreQueryLike;
}

/** R2-P3-S10-L3: page through a query instead of reading one bounded
 * window. The old newest-200 read defeated the prune (stale docs
 * past the window were never seen, so the collection grew without
 * bound under a sustained deploy rate), could drop an in-flight job
 * with 200 newer jobs after it, and hid older service records from
 * deployStatus. Pages are 500 docs; the page cap (40 = 20k docs per
 * boot/lookup) bounds one call while still making progress every
 * boot — pruned docs are gone, so the next boot reaches further. */
async function getAllQueryPages(query: FirestoreQueryLike): Promise<FirestoreDocLike[]> {
  const PAGE_SIZE = 500;
  const MAX_PAGES = 40;
  const out: FirestoreDocLike[] = [];
  let pageQuery = query.limit(PAGE_SIZE);
  for (let page = 0; page < MAX_PAGES; page++) {
    const snap = await pageQuery.get();
    out.push(...snap.docs);
    if (snap.docs.length < PAGE_SIZE) break;
    pageQuery = query.limit(PAGE_SIZE).startAfter(snap.docs[snap.docs.length - 1]);
  }
  return out;
}

export async function restoreDeployJobs(): Promise<void> {
  const merged = new Map<string, DeployJob>();
  const take = (job: DeployJob): void => {
    const prev = merged.get(job.id);
    if (!prev || Date.parse(job.updatedAt) > Date.parse(prev.updatedAt)) merged.set(job.id, { ...job });
  };
  const handle = getDeployServicesCloudHandle();
  if (handle) {
    try {
      const collection = handle.db
        .collection('nexus_users')
        .doc(handle.uid)
        .collection(DEPLOY_JOBS_COLLECTION) as unknown as FirestoreQueryLike;
      const pruneDeletes: Array<Promise<unknown>> = [];
      const pruneBeforeMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const pruneBeforeIso = new Date(pruneBeforeMs).toISOString();
      const consider = (doc: FirestoreDocLike): void => {
        const data: unknown = doc.data();
        if (!isDeployJobRecord(data)) return;
        if (
          Date.parse(data.updatedAt) < pruneBeforeMs &&
          (TERMINAL_DEPLOY_STAGES.has(data.stage) ||
            (data.stage === 'triggered' && isTriggeredGuardExpired(data))) &&
          typeof doc.ref?.delete === 'function'
        ) {
          // Prune stale terminal/expired docs — best-effort, never
          // blocks the restore.
          pruneDeletes.push(doc.ref.delete().catch((e: unknown) => { console.error('[deploy] prune delete failed:', e); }));
          return;
        }
        take(data);
      };
      if (typeof collection.where === 'function' && typeof collection.orderBy === 'function') {
        // L3: three targeted reads, none defeated by a newest-200
        // window — (1) prune EVERY stale doc via an updatedAt range
        // query, (2) restore every non-terminal/triggered job via a
        // stage query exempt from the cap, (3) the newest 200 for
        // the polling UI's terminal history.
        const staleDocs = await getAllQueryPages(
          collection.where('updatedAt', '<', pruneBeforeIso).orderBy('updatedAt', 'asc'),
        );
        for (const doc of staleDocs) consider(doc);
        const activeDocs = await getAllQueryPages(
          collection.where('stage', 'in', ['building', 'pushing', 'deploying', 'triggered']),
        );
        for (const doc of activeDocs) consider(doc);
        const recent = await collection.orderBy('updatedAt', 'desc').limit(200).get();
        for (const doc of recent.docs) consider(doc);
        for (let i = 0; i < pruneDeletes.length; i += 20) await Promise.allSettled(pruneDeletes.slice(i, i + 20));
      } else {
        const snap = await collection.get();
        for (const doc of snap.docs) consider(doc);
      }
    } catch (err) {
      console.error('[deploy] Failed to list persisted deploy jobs from Firestore; falling back to local file:', err);
    }
  }
  try {
    const records = await readDeployJobsFile();
    for (const job of Object.values(records)) take(job);
  } catch {
    // A failed file read just means no file copy to restore from.
  }
  const all = [...merged.values()].sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
  // L6: keep every non-evictable job; evictable ones fill to the cap.
  const nonEvictable = all.filter((j) => !isEvictableDeployJob(j));
  const evictable = all.filter((j) => isEvictableDeployJob(j));
  const slots = Math.max(0, DEPLOY_JOBS_MAX_RECORDS - nonEvictable.length);
  const restored = [...nonEvictable, ...(slots > 0 ? evictable.slice(-slots) : [])]
    .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
  let revived = 0;
  for (const job of restored) {
    if (jobs.has(job.id)) continue;
    if (!TERMINAL_DEPLOY_STAGES.has(job.stage) && job.stage !== 'triggered') {
      // Legacy inference for pre-flag records: a `deploying` job
      // with a dashboard URL had already passed the trigger point
      // (the URL is set right after triggering / before polling).
      if (job.renderTriggered || (job.stage === 'deploying' && job.dashboardUrl)) {
        // Was still running when the server went down AND a Render
        // deploy may have started: no poll is running anymore, so
        // report it as `triggered` (still running on Render,
        // untracked). M2: the hold runs from the ORIGINAL updatedAt
        // (not a refreshed one) and the conversion is persisted
        // below, so the next restart reads `triggered` with the same
        // expiry instead of re-converting with a fresh hold.
        job.guardHoldUntil = new Date(Date.parse(job.updatedAt) + TRIGGERED_DEPLOY_GUARD_TTL_MS).toISOString();
        job.stage = 'triggered';
        job.message = 'The server restarted while this deploy was running — the Render deploy may still be in progress; check the Render dashboard.';
      } else {
        // R2-P3-S10-L8: queued/building/pushing jobs that never
        // triggered anything on Render used to come back as
        // `triggered` "may still be running" with a 30-minute retry
        // block — for a deploy that never started. They are simply
        // interrupted: error, immediately retryable, no hold.
        job.stage = 'error';
        job.message = 'The server restarted before this deploy reached Render — nothing was deployed. Deploy again.';
        job.error = 'Interrupted by a server restart before the Render deploy started.';
        job.guardHoldUntil = undefined;
      }
      void persistDeployJob(job);
    }
    jobs.set(job.id, job);
    if (job.guardKey && deployJobBlocksRetry(job)) {
      // M2: newest blocking job wins the guard — an older expired
      // holder must not shadow a fresher running deploy.
      const holderId = inFlightDeploys.get(job.guardKey);
      const holder = holderId ? jobs.get(holderId) : undefined;
      if (
        !holder ||
        !deployJobBlocksRetry(holder) ||
        Date.parse(job.updatedAt) >= Date.parse(holder.updatedAt)
      ) {
        inFlightDeploys.set(job.guardKey, job.id);
      }
    }
    revived += 1;
  }
  if (revived > 0) console.log(`[deploy] Restored ${String(revived)} deploy job(s) from durable storage.`);
}

/**
 * Deploy readiness. githubConnected reflects the SAME live-verified
 * connection the deploy itself pushes with (getGitHubConnection:
 * the one-click stored OAuth/PAT token first, GITHUB_TOKEN env as
 * fallback — R2-P2-S06-L9: a revoked/scope-less stored token used
 * to read deploy-ready here while /api/github/connection said
 * reconnect). Not the env var alone. The
 * status used to read only process.env.GITHUB_TOKEN, so the Deploy dialog
 * said "GitHub NOT connected" right after a successful Connect GitHub
 * (OAuth) while the actual push would have worked.
 *
 * Repo-aware (Feature A): deployHookConfigured is true when a per-repo
 * Render service record exists for the requested repo (any branch) OR
 * the legacy env hook is set. Without a repo it reflects the env hook
 * only. `pairingId` (Feature B) selects whose GitHub token the
 * `githubConnected` check reads — C1b: null/malformed/revoked reads
 * as not connected (the legacy/env credential is owner-pairing-only).
 */
export async function deployStatus(opts?: {
  repo?: string;
  pairingId?: string | null;
}): Promise<{
  githubConnected: boolean;
  deployHookConfigured: boolean;
  renderApiConfigured: boolean;
  serviceUrlConfigured: boolean;
}> {
  const connection = await getGitHubConnection(opts?.pairingId ?? null);
  // R2-P3-S10-L9: the legacy env hook belongs to the owner (C1b) —
  // counting it for every pairing showed the green "Render hook
  // set" badge to pairings whose deploy ends in `setup-needed`, and
  // masked the truthful per-repo record check below.
  let hookConfigured = Boolean(process.env.RENDER_DEPLOY_HOOK_URL) && isOwnerPairing(opts?.pairingId ?? null);
  const repo = (opts?.repo || '').trim();
  if (!hookConfigured && repo) {
    // S18-H6: only this pairing's own service record counts — another
    // pairing's record must never make the dialog claim a hook exists.
    const record = await findDeployServiceRecordForRepo(repo, opts?.pairingId ?? null);
    hookConfigured = record !== null;
  }
  return {
    githubConnected: connection.connected,
    deployHookConfigured: hookConfigured,
    renderApiConfigured: Boolean(process.env.RENDER_API_KEY),
    serviceUrlConfigured: Boolean(process.env.RENDER_SERVICE_URL),
  };
}

const RENDER_YAML = (name: string) => `services:
  - type: web
    name: ${name}
    env: static
    buildCommand: echo 'static site - nothing to build'
    staticPublishPath: .
`;

const VERCEL_JSON = JSON.stringify({ $schema: 'https://openapi.vercel.sh/vercel.json', cleanUrls: true }, null, 2) + '\n';

function parseServiceIdFromHook(hookUrl: string): string | null {
  const m = hookUrl.match(/srv-[A-Za-z0-9]+/);
  return m ? m[0] : null;
}

/** Narrow an `unknown` JSON value to a string-keyed record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Read a string field off an `unknown` JSON value; `undefined` otherwise. */
function stringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const v = value[key];
  return typeof v === 'string' ? v : undefined;
}

async function triggerRenderHook(hookUrl: string): Promise<{ deployId?: string }> {
  // B17-M5/L3: hook URL is env-configured and may carry a key in
  // the query — never follow a redirect with it.
  const res = await fetch(hookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', redirect: 'manual', signal: AbortSignal.timeout(30_000) });
  const { text } = await readCappedBodyText(res, 64 * 1024);
  if (!res.ok) throw new Error(`Render deploy hook failed (HTTP ${String(res.status)}): ${scrubKeyMaterial(text).slice(0, 200)}`);
  let body: unknown = {};
  try { body = JSON.parse(text); } catch { /* ignore */ }
  const deploy = isRecord(body) ? body.deploy : undefined;
  return { deployId: stringField(deploy, 'id') || stringField(body, 'id') || undefined };
}

/** R2-P3-S10-L10: the dashboard link interpolates a stored/env
 * serviceId — encode it like every API path already does, so a
 * poisoned/corrupt value (`srv/../evil?x=1`) cannot point the link
 * at a different dashboard path. */
export function renderDashboardUrl(serviceId: string): string {
  return `https://dashboard.render.com/web/${encodeURIComponent(serviceId)}`;
}

/** Test-only: shorten the 10 s production poll interval. */
let deployPollIntervalMsForTests: number | null = null;
export function setDeployPollIntervalForTests(ms: number | null): void {
  deployPollIntervalMsForTests = ms;
}

export interface PollRenderDeployResult {
  outcome: 'live' | 'failed' | 'timeout' | 'canceled' | 'cancel-requested';
  /** Why the poll ended in `failed` (persistent HTTP errors). */
  detail?: string;
}

/** Poll a Render deploy to a terminal status (5-minute deadline).
 * L-R2-13: a deploy that no longer exists (deleted / cancelled on the
 * dashboard, or a wrong deploy id) used to poll the full 5 minutes on a
 * persistent non-OK response and then report "may still go live" — which
 * is false, it will never go live. Consecutive non-OK responses now end
 * the poll early as `failed` (3 in a row for 404, 6 for anything else,
 * counting network errors too), with a detail saying so. `pollIntervalMs`
 * is the delay between polls (10 s in production; tests pass a small
 * value so the failure paths run in milliseconds). */
export async function pollRenderDeploy(
  serviceId: string,
  deployId: string,
  apiKey: string,
  pollIntervalMs = 10_000,
  isCancelRequested?: () => boolean,
): Promise<PollRenderDeployResult> {
  const deadline = Date.now() + 5 * 60 * 1000;
  let consecutiveFailures = 0;
  while (Date.now() < deadline) {
    // C09-L3: poll in slices, checking cancel between slices — a
    // cancel during the 5-minute poll is observed promptly, and a
    // deploy that already reached live still reports live (below).
    const sliceEnd = Math.min(deadline, Date.now() + pollIntervalMs);
    while (Date.now() < sliceEnd) {
      if (isCancelRequested?.()) return { outcome: 'cancel-requested' };
      await new Promise((r) => setTimeout(r, Math.min(1000, sliceEnd - Date.now())));
    }
    if (isCancelRequested?.()) return { outcome: 'cancel-requested' };
    try {
      const res = await fetch(`https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/deploys/${encodeURIComponent(deployId)}`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        redirect: 'error', // Pass3 C17-L4
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        consecutiveFailures += 1;
        const limit = res.status === 404 ? 3 : 6;
        if (consecutiveFailures >= limit) {
          return {
            outcome: 'failed',
            detail: res.status === 404
              ? `Render deploy ${deployId} no longer exists on Render (HTTP 404 on ${String(consecutiveFailures)} consecutive polls) — it was deleted or canceled on the dashboard; check the dashboard.`
              : `Render kept returning HTTP ${String(res.status)} while polling deploy ${deployId} (${String(consecutiveFailures)} consecutive failures) — the deploy status could not be read; check the dashboard.`,
          };
        }
        continue;
      }
      consecutiveFailures = 0;
      const body: unknown = await res.json();
      const deploy = isRecord(body) ? body.deploy : undefined;
      const status = stringField(deploy, 'status') || stringField(body, 'status') || '';
      if (status === 'live') return { outcome: 'live' };
      // R1 S02 L2: 'canceled' is a distinct outcome (a user canceled
      // the deploy — not a build failure), and 'pre_deploy_failed'
      // used to poll for the full 5 minutes before timing out.
      if (status === 'canceled') return { outcome: 'canceled' };
      if (['build_failed', 'update_failed', 'deactivated', 'pre_deploy_failed'].includes(status)) {
        return { outcome: 'failed', detail: `Render reported the deploy status ${status}.` };
      }
    } catch {
      // A failed fetch counts toward the consecutive-failure limit too —
      // an unreachable Render API is not a deploy that is still running.
      consecutiveFailures += 1;
      if (consecutiveFailures >= 6) {
        return {
          outcome: 'failed',
          detail: `Could not reach the Render API while polling deploy ${deployId} (${String(consecutiveFailures)} consecutive failures) — the deploy status could not be read; check the dashboard.`,
        };
      }
    }
  }
  return { outcome: 'timeout' };
}

export async function fetchRenderServiceUrl(serviceId: string, apiKey: string): Promise<string | null> {
  try {
    const res = await fetch(`https://api.render.com/v1/services/${encodeURIComponent(serviceId)}`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      redirect: 'error', // Pass3 C17-L4
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const service = isRecord(body) ? body.service : undefined;
    const details = isRecord(service) ? service.serviceDetails : undefined;
    return stringField(details, 'url') || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Per-repo Render service records (Feature A).
//
// One Render static site per repo+branch, keyed by
// sanitize(owner) + "__" + sanitize(repo) + "__" + sanitize(branch).
// The record stores the Render serviceId — never a hook URL (the Render
// API cannot return one) and never the API key. Firestore when cloud
// storage is configured (survives Render redeploys), else the local
// data/deploy-services.json file (same convention as githubAuth.ts).
// ---------------------------------------------------------------------------

export interface DeployServiceRecord {
  serviceId: string;
  /** "owner/repo" as pushed to GitHub. */
  repo: string;
  branch: string;
  /** Pairing that owns this Render service record (S18-H6): null for
   * the legacy/default owner. Records written before this field existed
   * have no pairing — they belong to the owner. A second pairing can
   * never reuse (deploy over) another pairing's stored service. */
  pairingId?: string | null;
  serviceUrl?: string;
  createdAtMs: number;
  updatedAtMs: number;
  schemaVersion: 1;
}

const DEPLOY_SERVICES_COLLECTION = 'deployServices';
const DEPLOY_SERVICES_FILE = path.join(path.resolve(process.cwd(), 'data'), 'deploy-services.json');

/** Firestore doc-key segment: anything outside [A-Za-z0-9_-] becomes '_'. */
export function sanitizeDeployServiceKeyPart(value: string): string {
  return (value || '').replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** Render service name for a deploy (R2 S02 M-R2-3): owner-qualified
 * (`<owner>-<repo>`, branch suffix as before), because Render service
 * names must be unique per workspace and the old repo-only name made
 * `alice/shop` and `bob/shop` collide — the second deploy 409d after
 * the push, with "rename the repo" as the only recovery.
 * `legacyName` is the old repo-only name: re-attach tries the qualified
 * name first and the legacy name second, so services created before
 * this change still re-attach. Already-stored serviceIds are unaffected
 * — records are keyed by (pairing, repo, branch), never by the service
 * name, so renaming what a NEW service is called cannot break a stored
 * record's lookup. */
/** R4-F10: sanitisation must not collapse two different repos onto
 * one Render name (`my_shop`, `my-shop` and `my.shop` all cleaned to
 * `my-shop`, so the second deploy 409d with "rename the repo" as the
 * only recovery — renaming does not help when the collision comes from
 * sanitisation). When sanitisation (other than lowercasing, R3-L2)
 * changes any part, the name gains a short hash of the raw
 * `owner/repo/branch` so the two repos stay distinct — while a repo
 * that is already clean keeps its exact old name, so existing services
 * re-attach unchanged. `candidates` is the re-attach order: the new
 * name first, then the old unsuffixed qualified name (services created
 * before this change), then the legacy repo-only name. Names are also
 * capped at 64 chars (hash preserved) instead of being passed to
 * Render unchecked. */
export function deriveRenderServiceNames(owner: string, repoName: string, branch: string): { name: string; legacyName: string; candidates: string[] } {
  // R3-L2: service names are lowercased — repo identity is
  // case-insensitive, so `Alice/My-Shop` and `alice/my-shop` must derive
  // the same Render service name or a re-attach misses on case alone.
  const cleanPart = (v: string): { cleaned: string; altered: boolean } => {
    const lower = v.toLowerCase();
    const cleaned = lower.replace(/[^a-z0-9-]/g, '-');
    return { cleaned, altered: cleaned !== lower };
  };
  const repoPart = cleanPart(repoName);
  const branchPart = cleanPart(branch);
  const branchSuffix = branch === 'main' ? '' : `-${branchPart.cleaned}`;
  const legacyName = `${repoPart.cleaned}${branchSuffix}`;
  const ownerPart = cleanPart(owner);
  const qualified = ownerPart.cleaned ? `${ownerPart.cleaned}-${legacyName}` : legacyName;
  const altered = repoPart.altered || ownerPart.altered || (branch !== 'main' && branchPart.altered);
  // The hash is over the lowercased raw triple, so case variants of one
  // repo still hash alike (R3-L2) while repos that differ only by
  // sanitised-away characters hash apart.
  const digest = crypto.createHash('sha256').update(`${owner}/${repoName}/${branch}`.toLowerCase()).digest('hex').slice(0, 6);
  let name = altered ? `${qualified}-${digest}` : qualified;
  if (name.length > 64) name = `${name.slice(0, 57)}-${digest}`;
  const candidates = [name];
  if (qualified !== name) candidates.push(qualified);
  if (legacyName !== name && legacyName !== qualified) candidates.push(legacyName);
  return { name, legacyName, candidates };
}

/** L-R2-7: owner/repo parts use the same validation as the legacy
 * /api/github/sync route (server.ts): letters, digits, `_`, `.`, `-`
 * only. Branch names may contain `/` (feature/x) but never whitespace,
 * `..`, a leading/trailing slash, `//`, or git-ref-forbidden characters
 * (`~ ^ : ? * [ \`). */
export function isValidRepoPart(value: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(value);
}

export function isValidBranchName(value: string): boolean {
  if (!value || /[\s]/.test(value)) return false;
  if (value.includes('..') || value.includes('//')) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock')) return false;
  if (/[~^:?*[\\]/.test(value)) return false;
  return true;
}

/** Doc key for a (pairing, repo, branch) record (S18-H6): the pairing
 * segment comes first, so two pairings deploying the same repo get
 * different records — one can never trigger the other's stored Render
 * service. Records written before pairing segments existed use the old
 * key (no pairing segment) and belong to the legacy owner. */export function deployServiceDocKey(repo: string, branch: string, pairingId?: string | null): string {
  // R1 S02 M2: "owner/repo/extra" must be rejected, not silently
  // truncated to "owner/repo" (the old split('/', 2) did exactly that).
  if (repo.split('/').length > 2) throw new Error(`Invalid repository name: "${repo}" — use owner/repo.`);
  const [ownerPart, repoPart] = repo.includes('/') ? repo.split('/', 2) : ['', repo];
  const pairingPart = pairingId
    ? sanitizeDeployServiceKeyPart(pairingId)
    : 'legacy';
  // R2-P2-S10-L7: sanitised segments alone collide — branch
  // `feature/x` vs `feature_x`, repo `my.shop` vs `my_shop`, and
  // owner/repo boundary shifts all mapped to one key, so alternating
  // deploys thrashed (or reused) each other's record. A short hash
  // of the RAW identity (pairing exact, repo case-insensitive,
  // branch exact-case) makes the key injective while the readable
  // segments stay for debugging. Pre-fix records live under the old
  // key and are still read as a fallback (oldDeployServiceDocKey).
  const digest = crypto
    .createHash('sha256')
    .update(`${pairingId ?? ''}\n${repo.trim().toLowerCase()}\n${branch || 'main'}`)
    .digest('hex')
    .slice(0, 12);
  return [
    pairingPart,
    sanitizeDeployServiceKeyPart(ownerPart),
    sanitizeDeployServiceKeyPart(repoPart || ownerPart),
    sanitizeDeployServiceKeyPart(branch || 'main'),
    `h${digest}`,
  ].join('__');
}

/** The pre-L7 doc key (sanitised segments only, collision-prone) —
 * read/cleaned as a fallback so records written before the injective
 * key still resolve and are removed on store/delete. */
function oldDeployServiceDocKey(repo: string, branch: string, pairingId?: string | null): string {
  if (repo.split('/').length > 2) throw new Error(`Invalid repository name: "${repo}" — use owner/repo.`);
  const [ownerPart, repoPart] = repo.includes('/') ? repo.split('/', 2) : ['', repo];
  const pairingPart = pairingId ? sanitizeDeployServiceKeyPart(pairingId) : 'legacy';
  return [
    pairingPart,
    sanitizeDeployServiceKeyPart(ownerPart),
    sanitizeDeployServiceKeyPart(repoPart || ownerPart),
    sanitizeDeployServiceKeyPart(branch || 'main'),
  ].join('__');
}

/** R2-P2-S10-L7: a fetched record's identity must match the request
 * before it is returned — under the old colliding key (or a poisoned
 * store) the record under a key could belong to a different
 * repo/branch, and it was reused (or deleted, thrashing the other
 * target's record) without ever being checked. Repo identity is
 * case-insensitive; branch is exact. A bare requested repo matches a
 * qualified stored repo by name segment (dialog shorthand). */
function recordMatchesRequest(record: DeployServiceRecord, repo: string, branch: string): boolean {
  if (record.branch !== (branch || 'main')) return false;
  const wanted = repo.trim().toLowerCase();
  const stored = record.repo.trim().toLowerCase();
  if (stored === wanted) return true;
  // Bare shorthand on either side matches by repo-name segment.
  return (
    stored.split('/').pop() === wanted.split('/').pop() &&
    (!wanted.includes('/') || !stored.includes('/'))
  );
}

/** The pre-pairing doc key (no pairing segment) — legacy records only. */
export function legacyDeployServiceDocKey(repo: string, branch: string): string {
  if (repo.split('/').length > 2) throw new Error(`Invalid repository name: "${repo}" — use owner/repo.`);
  const [ownerPart, repoPart] = repo.includes('/') ? repo.split('/', 2) : ['', repo];
  return [
    sanitizeDeployServiceKeyPart(ownerPart),
    sanitizeDeployServiceKeyPart(repoPart || ownerPart),
    sanitizeDeployServiceKeyPart(branch || 'main'),
  ].join('__');
}

interface CloudHandle {
  db: Firestore;
  uid: string;
}

/**
 * Test-only cloud override (same pattern as githubAuth.ts
 * setCloudHandleForTests). When set, the Firestore read/write below use
 * this handle instead of the env-gated Admin SDK. Production never sets it.
 */
let deployServicesCloudOverride: CloudHandle | null = null;
export function setDeployServicesCloudHandleForTests(handle: CloudHandle | null): void {
  deployServicesCloudOverride = handle;
}

function getDeployServicesCloudHandle(): CloudHandle | null {
  if (deployServicesCloudOverride) return deployServicesCloudOverride;
  const db = getFirestoreDb();
  const uid = getCloudUid();
  if (!db || !uid) return null;
  return { db, uid };
}

function deployServiceDocRef(db: Firestore, uid: string, key: string) {
  return db.collection('nexus_users').doc(uid).collection(DEPLOY_SERVICES_COLLECTION).doc(key);
}

function isDeployServiceRecord(value: unknown): value is DeployServiceRecord {
  if (!isRecord(value)) return false;
  return (
    typeof value.serviceId === 'string' &&
    typeof value.repo === 'string' &&
    typeof value.branch === 'string' &&
    typeof value.createdAtMs === 'number' && Number.isFinite(value.createdAtMs) &&
    typeof value.updatedAtMs === 'number' && Number.isFinite(value.updatedAtMs) &&
    value.schemaVersion === 1 &&
    // R2-P3-S10-L6: a numeric pairingId reached
    // sanitizeDeployServiceKeyPart via the restore path and threw
    // on .replace (swallowed, so the record could never
    // reconverge); a non-string serviceUrl was handed to the UI as
    // the live URL. Reject both at the boundary.
    (value.pairingId === undefined || value.pairingId === null || typeof value.pairingId === 'string') &&
    optionalStringField(value, 'serviceUrl')
  );
}

async function readDeployServicesFile(): Promise<Record<string, DeployServiceRecord>> {
  try {
    const raw = await fs.readFile(DEPLOY_SERVICES_FILE, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const out: Record<string, DeployServiceRecord> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (isDeployServiceRecord(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

async function writeDeployServicesFile(records: Record<string, DeployServiceRecord>): Promise<void> {
  await fs.mkdir(path.dirname(DEPLOY_SERVICES_FILE), { recursive: true });
  // R4 MEMORY F-06: the file is capped — one record per distinct
  // (pairing, repo, branch) ever deployed, ~200 B each, whole-file
  // re-serialised on every save, with no eviction before this. Keep
  // the 200 most recently updated; the Firestore path is the primary
  // store and the file is only the outage fallback.
  const capped = capDeployServiceRecords(records);
  const tmp = `${DEPLOY_SERVICES_FILE}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.writeFile(tmp, JSON.stringify(capped, null, 2), 'utf-8');
  await fs.rename(tmp, DEPLOY_SERVICES_FILE);
}

/** R4 F-06: keep the newest DEPLOY_SERVICES_MAX_RECORDS records by
 * updatedAt (oldest evicted first). Pure — the input is not mutated. */
export const DEPLOY_SERVICES_MAX_RECORDS = 200;
export function capDeployServiceRecords(records: Record<string, DeployServiceRecord>): Record<string, DeployServiceRecord> {
  const entries = Object.entries(records);
  if (entries.length <= DEPLOY_SERVICES_MAX_RECORDS) return records;
  const kept = entries
    .sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs)
    .slice(-DEPLOY_SERVICES_MAX_RECORDS);
  return Object.fromEntries(kept);
}

/** R3-L1: drop keys from the local file, best-effort (never throws). A
 * record lands in data/deploy-services.json exactly when a Firestore
 * write fails (the store fallback) — from then on the file copy must be
 * cleaned whenever Firestore holds the truth again, or the M-R2-2
 * fallback re-stores it on the next read and undoes a delete. */
async function removeDeployServiceKeysFromFile(keys: string[], onlyIf?: (record: DeployServiceRecord) => boolean): Promise<void> {
  try {
    // R2-P1-S10-L3: the read-modify-write runs under the file-store
    // lock — an unlocked concurrent store could otherwise overwrite
    // this delete (or vice versa) and resurrect/lose a record.
    await withDeployFileStoreLock(async () => {
      const records = await readDeployServicesFile();
      const unwanted = new Set(keys);
      const next: Record<string, DeployServiceRecord> = {};
      for (const [k, v] of Object.entries(records)) {
        // L7: under a pre-L7 colliding key the file record may belong
        // to a DIFFERENT target — only drop it when it is this one.
        if (!unwanted.has(k) || (onlyIf && !onlyIf(v))) next[k] = v;
      }
      if (Object.keys(next).length !== Object.keys(records).length) await writeDeployServicesFile(next);
    });
  } catch {
    // Best-effort only: a file failure must never break the Firestore path.
  }
}

/** The stored record for (pairing, repo, branch) — or null. A record
 * without a pairingId belongs to the legacy owner and is returned to a
 * legacy caller AND to any owner pairing (a re-paired second browser
 * — R2 M2, same ownerMatches rule as facts/usage). The legacy fallbacks
 * below cover both key formats a legacy record can live under: the
 * legacy-segment key (`legacy__owner__repo__branch`, written by the
 * legacy browser today) and the pre-pairing key (`owner__repo__branch`,
 * written before pairing segments existed). */
export async function getDeployServiceRecord(repo: string, branch: string, pairingId?: string | null): Promise<DeployServiceRecord | null> {
  const handle = getDeployServicesCloudHandle();
  // Candidate keys, best first: the injective key (L7), the pre-L7
  // sanitised key, and — for the legacy caller / owner pairings only
  // (R2 M2) — the legacy-segment keys (new + old) and the pre-pairing
  // key. Every candidate must ALSO pass the identity check
  // (recordMatchesRequest): a record under a colliding/poisoned key
  // that belongs to another repo/branch is treated as absent, never
  // returned and never deleted out from under its real owner.
  const candidateKeys = [...new Set([
    deployServiceDocKey(repo, branch, pairingId),
    oldDeployServiceDocKey(repo, branch, pairingId),
    ...((pairingId ?? null) === null || isOwnerPairing(pairingId ?? null)
      ? [
          deployServiceDocKey(repo, branch, null),
          oldDeployServiceDocKey(repo, branch, null),
          legacyDeployServiceDocKey(repo, branch),
        ]
      : []),
  ])];
  const acceptable = (data: unknown): data is DeployServiceRecord =>
    isDeployServiceRecord(data) && recordVisibleTo(data, pairingId) && recordMatchesRequest(data, repo, branch);
  // R2-P3-S10-L4: collect acceptable candidates from BOTH stores and
  // return the NEWEST by updatedAtMs. The old Firestore-first return
  // let a stale old-key doc outrank a newer file record (written
  // during a Firestore outage when the service was replaced) — the
  // stale service was reused and the good file record never seen.
  // Ties keep candidate-key priority (injective key first, Firestore
  // before file at the same key).
  const candidates: Array<{ record: DeployServiceRecord; priority: number; fromFile: boolean }> = [];
  if (handle) {
    try {
      for (let i = 0; i < candidateKeys.length; i++) {
        const snap = await deployServiceDocRef(handle.db, handle.uid, candidateKeys[i]).get();
        if (snap.exists) {
          const data: unknown = snap.data();
          if (acceptable(data)) candidates.push({ record: data, priority: i * 2, fromFile: false });
        }
      }
      // R2 S02 M-R2-2: a successful Firestore read that finds NO doc
      // must NOT return null yet — the record may live only in the
      // local file (written there during a Firestore outage by the
      // store fallback, exactly the R1 M1 scenario). The file read
      // below always runs for the same reason (L4 precedence).
    } catch (err) {
      // R1 S02 M1: reads must fall back to the local file exactly like
      // writes do — a transient Firestore failure used to return null
      // (no record) while data/deploy-services.json still held it.
      console.error('[deploy] Failed to read deploy service record from Firestore; falling back to local file:', err);
    }
  }
  const records = await readDeployServicesFile();
  for (let i = 0; i < candidateKeys.length; i++) {
    const record = records[candidateKeys[i]];
    if (record && acceptable(record)) candidates.push({ record, priority: i * 2 + 1, fromFile: true });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.record.updatedAtMs - a.record.updatedAtMs || a.priority - b.priority);
  const winner = candidates[0];
  if (winner.fromFile) await restoreFileRecordToFirestore(handle, winner.record);
  return winner.record;
}

/** R2-P3-S10-L4: delete pre-L7 / legacy-format Firestore docs for a
 * record that now lives under the injective key. Store used to clean
 * only the FILE copies, so the old-key Firestore doc was a permanent
 * migration leftover that read precedence could resurrect.
 * Identity-checked like deleteDeployServiceRecord: a valid record
 * under a colliding old key that belongs to a DIFFERENT repo/branch
 * is left alone. Best-effort per key — the primary write has already
 * landed, and the next store retries any leftover. */
async function deleteOldFormatFirestoreKeys(handle: CloudHandle, record: DeployServiceRecord): Promise<void> {
  const pairingId = record.pairingId ?? null;
  const primaryKey = deployServiceDocKey(record.repo, record.branch, pairingId);
  const keys = [...new Set([
    oldDeployServiceDocKey(record.repo, record.branch, pairingId),
    ...(pairingId === null || isOwnerPairing(pairingId)
      ? [
          deployServiceDocKey(record.repo, record.branch, null),
          oldDeployServiceDocKey(record.repo, record.branch, null),
          legacyDeployServiceDocKey(record.repo, record.branch),
        ]
      : []),
  ])].filter((k) => k !== primaryKey);
  for (const key of keys) {
    try {
      const ref = deployServiceDocRef(handle.db, handle.uid, key);
      const snap = await ref.get();
      if (!snap.exists) continue;
      const data: unknown = snap.data();
      if (isDeployServiceRecord(data) && !recordMatchesRequest(data, record.repo, record.branch)) continue;
      await ref.delete();
    } catch (err) {
      console.error('[deploy] Failed to delete an old-format deploy service record from Firestore; it will be retried on the next store:', err);
    }
  }
}

/** Best-effort reconvergence (R2 S02 M-R2-2): a record found only in
 * the local file is written back to Firestore so the two stores agree
 * again and the next read finds it there. A failed write is swallowed
 * — the file record is the answer either way, and a read must never
 * fail because the reconvergence write did. */
async function restoreFileRecordToFirestore(handle: CloudHandle | null, record: DeployServiceRecord): Promise<void> {
  if (!handle) return;
  try {
    const ref = deployServiceDocRef(handle.db, handle.uid, deployServiceDocKey(record.repo, record.branch, record.pairingId ?? null));
    // R2-P2-S10-L11: only restore when Firestore has no NEWER record.
    // The file read above is unlocked, so a concurrent deploy may
    // have stored a fresher record (and cleaned the file keys) while
    // this stale copy was in hand — the old unconditional set() then
    // resurrected the stale serviceId as Firestore truth.
    // R2-P3-S10-L4: the read-then-set is a transaction when the
    // handle supports one, so a concurrent newer store between the
    // get() and set() is no longer overwritten either.
    const db = handle.db as unknown as {
      runTransaction?: (fn: (tx: {
        get: (r: unknown) => Promise<{ exists: boolean; data: () => unknown }>;
        set: (r: unknown, data: Record<string, unknown>) => void;
      }) => Promise<void>) => Promise<void>;
    };
    let restored = false;
    if (typeof db.runTransaction === 'function') {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists) {
          const data: unknown = snap.data();
          if (isDeployServiceRecord(data) && data.updatedAtMs >= record.updatedAtMs) return;
        }
        tx.set(ref, cleanForFirestore({ ...record }));
        restored = true;
      });
    } else {
      const snap = await ref.get();
      if (snap.exists) {
        const data: unknown = snap.data();
        if (isDeployServiceRecord(data) && data.updatedAtMs >= record.updatedAtMs) return;
      }
      await ref.set(cleanForFirestore({ ...record }));
      restored = true;
    }
    if (restored) await deleteOldFormatFirestoreKeys(handle, record);
  } catch {
    // The file stays the source of truth; the next read retries.
  }
}

/** True when a stored record may be shown to this caller: the record's
 * pairing matches, or the record predates pairing stamps (no pairingId)
 * and the caller is the legacy owner or any owner pairing (R2 M2 — a
 * re-paired second browser must see the owner's pre-pairing record,
 * exactly like ownerMatches elsewhere; a foreign pairing never does). */
function recordVisibleTo(record: DeployServiceRecord, pairingId?: string | null): boolean {
  const owner = record.pairingId ?? null;
  if (owner === (pairingId ?? null)) return true;
  return owner === null && isOwnerPairing(pairingId ?? null);
}

export async function storeDeployServiceRecord(record: DeployServiceRecord): Promise<void> {
  const key = deployServiceDocKey(record.repo, record.branch, record.pairingId ?? null);
  const legacyKey = (record.pairingId ?? null) === null ? legacyDeployServiceDocKey(record.repo, record.branch) : null;
  // L7: stale copies may also sit under the pre-L7 colliding key.
  const oldKey = oldDeployServiceDocKey(record.repo, record.branch, record.pairingId ?? null);
  const handle = getDeployServicesCloudHandle();
  if (handle) {
    try {
      await deployServiceDocRef(handle.db, handle.uid, key).set(cleanForFirestore({ ...record }));
      // R2-P3-S10-L4: drop the pre-L7/legacy Firestore docs too —
      // cleaning only the file left the old-key doc as a permanent
      // leftover that could outrank a newer file record on read.
      await deleteOldFormatFirestoreKeys(handle, record);
      // R3-L1: one source of truth — drop any stale local copy of this
      // record (written there during a Firestore outage) so the M-R2-2
      // fallback can never resurrect an outdated copy.
      await removeDeployServiceKeysFromFile(legacyKey ? [key, oldKey, legacyKey] : [key, oldKey], (r) => recordMatchesRequest(r, record.repo, record.branch));
      return;
    } catch (err) {
      console.error('[deploy] Failed to persist deploy service record to Firestore; falling back to local file:', err);
    }
  }
  // R2-P1-S10-L3: the file fallback is a read-modify-write — run it
  // under the file-store lock so a concurrent deploy cannot overwrite
  // this record with a stale read (last writer wins, first record lost).
  await withDeployFileStoreLock(async () => {
    const records = await readDeployServicesFile();
    records[key] = record;
    await writeDeployServicesFile(records);
  });
}

/** R2-H10: drop a stored record whose Render service is gone (GET 404)
 * so the next deploy re-creates (or re-attaches by name) instead of
 * re-triggering a dead service forever. When the caller is the legacy
 * owner or an owner pairing, the pre-pairing key is dropped too — the
 * record may have been read through that fallback (R2 M2: a re-paired
 * owner must be able to clean up an orphaned legacy record). The
 * legacy-segment key goes too: a null-pairing record written today
 * lives under it, not the pre-pairing key, so deleting only the
 * pre-pairing key would leave the record behind.
 *
 * R4-F3: returns true when the record is gone from every store, false
 * when the Firestore delete failed. On failure the local file copy is
 * KEPT and no success is claimed — the old code fell through to a
 * file-only delete, so the Firestore doc survived and the next
 * Firestore-first read resurrected the "deleted" record. Callers that
 * delete as a cleanup step (a dead/mismatched service about to be
 * re-created) ignore the return and let the later store overwrite the
 * key; callers that delete on a user's behalf must surface `false`. */
export async function deleteDeployServiceRecord(repo: string, branch: string, pairingId?: string | null): Promise<boolean> {
  const key = deployServiceDocKey(repo, branch, pairingId);
  // R2 M2: the caller's own key plus, for the legacy caller or an owner
  // pairing, both legacy key formats (the legacy-segment key a
  // null-pairing record lives under today, and the pre-pairing key from
  // before pairing segments existed). For the legacy caller the primary
  // key already IS the legacy-segment key, so the set dedupes it.
  const allKeys = [...new Set(
    (pairingId ?? null) === null || isOwnerPairing(pairingId ?? null)
      ? [
          key,
          oldDeployServiceDocKey(repo, branch, pairingId),
          deployServiceDocKey(repo, branch, null),
          oldDeployServiceDocKey(repo, branch, null),
          legacyDeployServiceDocKey(repo, branch),
        ]
      : [key, oldDeployServiceDocKey(repo, branch, pairingId)],
  )];
  const handle = getDeployServicesCloudHandle();
  const oldFormatKeys = new Set([
    oldDeployServiceDocKey(repo, branch, pairingId),
    oldDeployServiceDocKey(repo, branch, null),
    legacyDeployServiceDocKey(repo, branch),
  ]);
  if (handle) {
    try {
      for (const k of allKeys) {
        // L7: a pre-L7 colliding key may hold ANOTHER target's
        // record — delete it only when its identity matches.
        if (oldFormatKeys.has(k)) {
          const snap = await deployServiceDocRef(handle.db, handle.uid, k).get();
          if (snap.exists) {
            const data: unknown = snap.data();
            if (isDeployServiceRecord(data) && !recordMatchesRequest(data, repo, branch)) continue;
          }
        }
        await deployServiceDocRef(handle.db, handle.uid, k).delete();
      }
      // R3-L1: the local file copy must go too — otherwise the M-R2-2
      // fallback re-stores it on the next read and the delete does not
      // stick (a poisoned file record could then never be deleted).
      await removeDeployServiceKeysFromFile(allKeys, (r) => recordMatchesRequest(r, repo, branch));
      return true;
    } catch (err) {
      // R4-F3: a failed Firestore delete is NOT a delete — keep the
      // file copy and report it, so a retry can finish the job instead
      // of the record silently coming back on the next read.
      console.error('[deploy] Failed to delete deploy service record from Firestore; record kept, delete did not complete:', err);
      return false;
    }
  }
  // R2-P1-S10-L3: same locked read-modify-write as the store path —
  // an unlocked concurrent store could otherwise overwrite this delete
  // and resurrect the record.
  await withDeployFileStoreLock(async () => {
    const records = await readDeployServicesFile();
    const next: Record<string, DeployServiceRecord> = {};
    let changed = false;
    for (const [k, v] of Object.entries(records)) {
      if (allKeys.includes(k) && recordMatchesRequest(v, repo, branch)) { changed = true; continue; }
      next[k] = v;
    }
    if (changed) await writeDeployServicesFile(next);
  });
  return true;
}

/** L-R2-8: a stored record's `repo` is always the full `owner/repo`
 * from the push, but the Deploy dialog also accepts a bare repo name
 * (`my-shop` — the input placeholder says so) and `deployStatus` passes
 * it verbatim. Match the bare name as a suffix too, case-insensitively,
 * so the status lookup finds the record either way. */
export function deployRecordMatchesRepo(recordRepo: string, wanted: string): boolean {
  const w = wanted.trim().toLowerCase();
  if (!w) return false;
  const r = recordRepo.trim().toLowerCase();
  return r === w || r.endsWith(`/${w}`);
}

/** Find any stored record for a repo, regardless of branch (used by
 * deployStatus, which has no branch). Only records this pairing may see
 * are returned (S18-H6) — a second pairing never learns another
 * pairing's service exists, let alone its id.
 *
 * R4-F8: a bare wanted name (`my-shop`) suffix-matches both
 * `alice/my-shop` and `bob/my-shop`. An exact owner-qualified match
 * wins over a suffix match in both stores, so a dialog that passes the
 * full `owner/repo` once known always gets that owner's record.
 * R1 L7: a bare query with two qualified matches is ambiguous and
 * returns null (never first-match) — only the caller can
 * disambiguate it by passing the full name. */
export async function findDeployServiceRecordForRepo(repo: string, pairingId?: string | null): Promise<DeployServiceRecord | null> {
  const wanted = repo.trim();
  const handle = getDeployServicesCloudHandle();
  // R4-F8: an exact match in EITHER store beats a suffix match in the
  // other — a Firestore suffix hit must not shadow a file-only exact
  // record. Firestore-first ordering is otherwise preserved.
  // R2 S02 M-R2-2: a Firestore scan that finds no match must NOT
  // return null yet — the record may live only in the local file, so
  // both stores are consulted before deciding.
  // R1 L7: ambiguity is judged across BOTH stores — a bare name
  // matching more than one qualified repo returns null instead of
  // first-match, so the dialog can never show another owner's service
  // as "hook configured". Only the caller can disambiguate it by
  // passing the full owner/repo.
  const all: DeployServiceRecord[] = [];
  if (handle) {
    try {
      // R2-P3-S10-L3: page through the whole collection (500/page)
      // instead of the newest-200 window — with >200 stored services
      // an older repo's record was invisible and the dialog claimed
      // no record existed. Ambiguity for a bare name is judged over
      // every record, so the scan must not stop at a window.
      const collection = handle.db
        .collection('nexus_users')
        .doc(handle.uid)
        .collection(DEPLOY_SERVICES_COLLECTION) as unknown as FirestoreQueryLike;
      const docs = typeof collection.orderBy === 'function'
        ? await getAllQueryPages(collection.orderBy('updatedAtMs', 'desc'))
        : (await collection.get()).docs;
      for (const doc of docs) {
        const data: unknown = doc.data();
        if (isDeployServiceRecord(data) && recordVisibleTo(data, pairingId)) all.push(data);
      }
    } catch (err) {
      // R1 S02 M1: same file fallback as getDeployServiceRecord above.
      console.error('[deploy] Failed to list deploy service records from Firestore; falling back to local file:', err);
    }
  }
  const records = await readDeployServicesFile();
  const fileRecords = Object.values(records).filter((record) => recordVisibleTo(record, pairingId));
  all.push(...fileRecords);
  // R2-P3-S10-L4: newest copy wins when the same record exists in
  // both stores at different ages (outage-window file store).
  all.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const match = pickRepoRecord(all, wanted);
  if (match && fileRecords.includes(match)) {
    await restoreFileRecordToFirestore(handle, match);
  }
  return match;
}

/** True when the record's repo is exactly the wanted repo (owner-qualified,
 * case-insensitive) — as opposed to a bare-name suffix match. */
function isExactRepoMatch(record: DeployServiceRecord, wanted: string): boolean {
  return record.repo.trim().toLowerCase() === wanted.trim().toLowerCase();
}

/** R4-F8: prefer an exact (owner-qualified, case-insensitive) repo
 * match; only then fall back to the bare-name suffix match.
 * R1 L7: a bare query matching MORE THAN ONE distinct qualified repo
 * is ambiguous — return null instead of first-match. Suffix matches
 * are deduped by repo first, so the same record mirrored in both
 * stores still counts as one match, not an ambiguity. */
function pickRepoRecord(records: DeployServiceRecord[], wanted: string): DeployServiceRecord | null {
  const w = wanted.trim().toLowerCase();
  if (!w) return null;
  const exact = records.find((r) => isExactRepoMatch(r, wanted));
  if (exact) return exact;
  const byRepo = new Map<string, DeployServiceRecord>();
  for (const r of records) {
    if (!deployRecordMatchesRepo(r.repo, wanted)) continue;
    const key = r.repo.trim().toLowerCase();
    if (!byRepo.has(key)) byRepo.set(key, r);
  }
  return byRepo.size === 1 ? (byRepo.values().next().value as DeployServiceRecord) : null;
}

/** Directory-confinement check (same semantics as geminiService.ts):
 * a path is inside only when it IS the dir or starts with dir + separator
 * — a plain prefix check would let a sibling like /projects-evil pass. */
function isPathInside(dir: string, target: string): boolean {
  const d = path.resolve(dir);
  const t = path.resolve(target);
  return t === d || t.startsWith(d + path.sep);
}

export function resolveProjectDir(sessionId?: string): string {
  const projectsDir = path.resolve(process.cwd(), 'projects');
  if (sessionId) {
    // H1: sessionId is model-controlled (execDeploySite passes it straight
    // through) — projectDirStem sanitises so '..' / '/' can never escape
    // projects/ (and hash-suffixes ids the sanitiser would rewrite, so
    // colliding ids no longer share one dir — R2-P3-S19-L5), then assert
    // containment before any stat/write/collect on the result.
    const safe = projectDirStem(sessionId);
    const resolved = path.join(projectsDir, safe);
    if (!isPathInside(projectsDir, resolved)) {
      throw new Error('Invalid session id — resolved project dir escapes projects/.');
    }
    return resolved;
  }
  return projectsDir;
}

/** R2-H9: terminal deploy stages — a job in any other stage is still
 * running, so a second Deploy click for the same repo must return it
 * instead of starting a parallel deploy.
 *
 * R2-P1-S10-L5: `triggered` is NOT in this set. `triggered` means
 * "still running on Render, we stopped watching" (5-minute poll
 * timeout, no deploy id, or the legacy hook path) — not "finished".
 * Treating it as terminal released the guard, so the natural retry
 * after a slow deploy pushed again and started a second Render deploy
 * while the first was still running. A `triggered` job holds its guard
 * for TRIGGERED_DEPLOY_GUARD_TTL_MS after it ends (see
 * deployJobBlocksRetry); only an expired one stops blocking retries. */
const TERMINAL_DEPLOY_STAGES = new Set<DeployStage>(['live', 'setup-needed', 'error']);

/** R2-P1-S10-L5: how long a `triggered` job keeps blocking a retry for
 * the same (pairing, repo, branch). 30 minutes is far past any Render
 * static-site deploy that is still going to finish, and short enough
 * that a genuinely stuck deploy does not block the repo forever. The
 * clock runs from the job's updatedAt (when it ended), so a job
 * restored after a restart (L2) gets a fresh hold from the restore. */
export const TRIGGERED_DEPLOY_GUARD_TTL_MS = 30 * 60 * 1000;

/** R2-P2-S10-L3: untracked-by-design `triggered` outcomes (legacy
 * hook, no deploy id) finish in about a minute — holding the repo
 * for the full 30 minutes silently swallowed the natural "fix a
 * typo, deploy again" retry. They hold briefly instead; the job
 * message says until when. */
export const UNTRACKED_DEPLOY_GUARD_TTL_MS = 2 * 60 * 1000;

function isTriggeredGuardExpired(job: DeployJob): boolean {
  // L3: an explicit hold expiry wins (poll-timeout 30 min, untracked
  // 2 min, live-but-unprobeable none). Pre-fix jobs have none and
  // fall back to the TTL from updatedAt.
  if (job.guardHoldUntil !== undefined) {
    const untilMs = Date.parse(job.guardHoldUntil);
    return Number.isNaN(untilMs) || Date.now() >= untilMs;
  }
  const updatedMs = Date.parse(job.updatedAt);
  return Number.isNaN(updatedMs) || Date.now() - updatedMs > TRIGGERED_DEPLOY_GUARD_TTL_MS;
}

function guardHoldUntilFromNow(ttlMs: number): string {
  return new Date(Date.now() + ttlMs).toISOString();
}

/** True when a second Deploy for the same (pairing, repo, branch) must
 * return this job instead of starting a parallel deploy (R2-H9 + L5). */
function deployJobBlocksRetry(job: DeployJob): boolean {
  if (job.stage === 'triggered') return !isTriggeredGuardExpired(job);
  return !TERMINAL_DEPLOY_STAGES.has(job.stage);
}

/** True when the 50-job cap may evict this job (R2-P1-S10-L1): a
 * terminal job, or a `triggered` job whose guard hold has expired. A
 * running job — or a fresh `triggered` one — is never evicted: the old
 * hard cap deleted the oldest entry whatever its stage, so a long
 * deploy's record vanished mid-poll, its guard with it, and a re-click
 * double-deployed. */
function isEvictableDeployJob(job: DeployJob): boolean {
  if (job.stage === 'triggered') return isTriggeredGuardExpired(job);
  return TERMINAL_DEPLOY_STAGES.has(job.stage);
}

/** In-flight deploys by (pairing, repo, branch) — R2-H9 concurrency guard. */
const inFlightDeploys = new Map<string, string>();

function deployGuardKey(pairingId: string | null, repo: string, branch: string): string {
  // R2-P2-S10-L2: repo identity is case-insensitive (lowercase it),
  // but git branches are case-SENSITIVE — `Main` and `main` are
  // different branches and must not share a guard key.
  return `${pairingId ?? 'legacy'}__${repo.trim().toLowerCase()}__${(branch || 'main').trim()}`;
}

/** R2-P2-S10-L2: does a blocking job target the same repo+branch as
 * a new request? Bare (`shop`) and qualified (`alice/shop`) names
 * for the same repo used to produce different guard keys, so two
 * concurrent deploys of one repo both passed. The scan compares the
 * repo-name segment and, when both sides are qualified, the owner —
 * a bare name conservatively matches any owner with that repo name
 * (it resolves to the connected account at push time, unknown here;
 * a brief false block beats a double deploy). Branch is exact-case. */
function deployTargetsSameRepo(job: DeployJob, pairingId: string | null, repo: string, branch: string): boolean {
  if ((job.pairingId ?? null) !== pairingId) return false;
  // R2-P3-S10-L6 belt-and-braces: validators reject corrupt records
  // at restore, but this scan runs synchronously at the top of every
  // startDeploy — a non-string field must never throw here.
  const jobBranch = typeof job.branch === 'string'
    ? job.branch
    : typeof job.guardKey === 'string'
      ? (job.guardKey.split('__').pop() ?? 'main')
      : 'main';
  if (jobBranch !== branch) return false;
  const wanted = repo.trim().toLowerCase();
  const existing = (typeof job.repo === 'string' ? job.repo : '').trim().toLowerCase();
  if (!existing) return false;
  if (existing === wanted) return true;
  const wantedName = wanted.split('/').pop();
  const existingName = existing.split('/').pop();
  if (wantedName !== existingName) return false;
  return !wanted.includes('/') || !existing.includes('/');
}

/** R2-P2-S10-L4: global deploy concurrency. Distinct-repo deploys
 * had no cap at all — N repos meant N concurrent collect+push+poll
 * pipelines on a 512 MB box. At most this many bodies run at once;
 * further deploys queue (guard held, stage `building`), and beyond
 * the total active cap a deploy is refused with an error job
 * instead of growing the map/queue without bound. */
export const MAX_CONCURRENT_DEPLOYS = 5;
export const MAX_ACTIVE_DEPLOYS = 60;
let runningDeploys = 0;
/** A09-L5: queued deploys time out instead of waiting forever. */
export const DEPLOY_SLOT_QUEUE_TIMEOUT_MS = 10 * 60_000;
interface DeployWaiter { jobId: string; priority: boolean; grant: () => void; fail: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
const deployWaiters: DeployWaiter[] = [];
function acquireDeploySlot(jobId: string, priority: boolean = false): Promise<void> {
  if (runningDeploys < MAX_CONCURRENT_DEPLOYS) {
    runningDeploys += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter: DeployWaiter = {
      jobId,
      priority,
      grant: () => { clearTimeout(waiter.timer); runningDeploys += 1; resolve(); },
      fail: (err) => { clearTimeout(waiter.timer); reject(err); },
      timer: setTimeout(() => {
        const idx = deployWaiters.indexOf(waiter);
        if (idx !== -1) deployWaiters.splice(idx, 1);
        reject(new Error('Deploy queue timed out waiting for a free deploy slot — try again.'));
      }, DEPLOY_SLOT_QUEUE_TIMEOUT_MS),
    };
    waiter.timer.unref?.();
    // Pass2 B28-M5: owner deploys queue ahead of visitor deploys.
    if (priority) {
      const i = deployWaiters.findIndex((w) => !w.priority);
      if (i >= 0) deployWaiters.splice(i, 0, waiter);
      else deployWaiters.push(waiter);
    } else {
      deployWaiters.push(waiter);
    }
  });
}
function releaseDeploySlot(): void {
  runningDeploys = Math.max(0, runningDeploys - 1);
  const next = deployWaiters.shift();
  if (next) next.grant();
}

/** A09-L5: cancel a queued/running deploy. Queued: removed from the
 * slot queue at once and its guard released. Running: the flag is
 * checked between stages (before push and before Render trigger). */
export function cancelDeployJob(id: string): boolean {
  const job = jobs.get(id);
  // B09-M3: 'triggered' already fired on Render — honestly not cancellable.
  if (!job || job.stage === 'live' || job.stage === 'error' || job.stage === 'setup-needed' || job.stage === 'triggered') return false;
  job.cancelRequested = true;
  job.updatedAt = new Date().toISOString();
  const idx = deployWaiters.findIndex((w) => w.jobId === id);
  if (idx !== -1) {
    const [waiter] = deployWaiters.splice(idx, 1);
    job.stage = 'error';
    job.message = 'Deploy cancelled.';
    job.error = 'Cancelled by the user.';
    if (job.guardKey && inFlightDeploys.get(job.guardKey) === job.id) inFlightDeploys.delete(job.guardKey);
    void persistDeployJob(job);
    waiter.fail(new Error('Deploy cancelled by the user.'));
  } else {
    void persistDeployJob(job);
  }
  return true;
}

/** R2-P3-S10-L7: pure/sync validation of a deploy request — repo
 * shape, branch, session presence and a built index.html. This used
 * to run only AFTER acquiring a concurrency slot, so an instantly-
 * rejectable deploy queued for minutes behind running deploys,
 * held its guard, and counted toward MAX_ACTIVE_DEPLOYS (60 invalid
 * requests could refuse legitimate deploys). It now runs before the
 * job is created: invalid requests get an immediate error job that
 * holds no slot, no guard, and no cap space. */
function validateDeployRequest(opts: { sessionId?: string; repo: string; branch?: string }):
  | { error: string }
  | { repoInput: string; ownerPart: string; repoName: string; branch: string; projectDir: string } {
  const repoInput = (opts.repo || '').trim();
  if (!repoInput) return { error: 'A GitHub repo is required (owner/repo or just a name).' };
  // R1 S02 M2: reject "owner/repo/extra" — the old split('/', 2)
  // silently deployed it as "owner/repo".
  if ((repoInput.match(/\//g) || []).length > 1) return { error: `Invalid repository name: "${repoInput}" — use owner/repo.` };
  const [ownerPart, repoPart] = repoInput.includes('/') ? repoInput.split('/', 2) : ['', repoInput];
  const repoName = (repoPart || ownerPart).trim();
  if (!repoName || /[\s]/.test(repoName)) return { error: `Invalid repo name: "${repoInput}". Use owner/repo or a plain repo name.` };
  const branch = opts.branch || 'main';
  // L-R2-7: validate owner/repo/branch like the legacy sync route.
  if (ownerPart && !isValidRepoPart(ownerPart)) return { error: `Invalid repository owner: "${ownerPart}" — use letters, digits, "-", "_" or "." only.` };
  if (!isValidRepoPart(repoName)) return { error: `Invalid repo name: "${repoInput}". Use owner/repo or a plain repo name.` };
  if (!isValidBranchName(branch)) return { error: `Invalid branch name: "${branch}" — use letters, digits, "-", "_" or "." or "/" only, with no spaces or "..".` };
  // S18-H6: a deploy always deploys the caller's own session project.
  if (!opts.sessionId) {
    return { error: 'No built project found yet — ask the agent to build the site first, then deploy.' };
  }
  let projectDir: string;
  try {
    projectDir = resolveProjectDir(opts.sessionId);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  let hasIndex = false;
  try {
    hasIndex = fsSync.statSync(path.join(projectDir, 'index.html')).isFile();
  } catch { /* no build */ }
  if (!hasIndex) {
    return { error: 'No built project found yet — ask the agent to build the site first, then deploy.' };
  }
  return { repoInput, ownerPart, repoName, branch, projectDir };
}

// C09-M4: shutdown gate — no new deploy bodies after producers stop.
let deployProducersStopped = false;
export function stopDeployProducers(): void { deployProducersStopped = true; }

export function startDeploy(opts: {
  sessionId?: string;
  repo: string;
  branch?: string;
  isPrivate?: boolean;
  commitMessage?: string;
  /** Whose GitHub token the push uses (Feature B, null = legacy/default).
   * The token is resolved once, up front, and the whole deploy — push
   * and Render trigger — runs under that pairing; no other pairing's
   * token is ever consulted. */
  pairingId?: string | null;
  /** B10-M1: per-user GitHub allowlist identity for the push. */
  googleSub?: string | null;
}): Promise<DeployJob> {
  // R2-H9: a deploy for the same (pairing, repo, branch) that is still
  // running is returned instead of started again — the Deploy button
  // used to re-enable the moment the POST returned, so a double click
  // (or two tabs) ran two pushes + two Render triggers for one repo.
  // An empty/invalid repo skips the guard; the async body below reports
  // it as an error job exactly as before.
  const repoKeyInput = (opts.repo || '').trim();
  const guardKey = repoKeyInput && !/[\s]/.test(repoKeyInput)
    ? deployGuardKey(opts.pairingId ?? null, repoKeyInput, opts.branch || 'main')
    : null;
  if (guardKey) {
    // R2-P1-S10-L5: a fresh `triggered` job blocks a retry too — the
    // deploy is still running on Render, so the retry returns this job
    // instead of pushing + triggering a second deploy. An expired
    // `triggered` job falls through and a new deploy starts.
    // R2-P2-S10-L2: scan blocking jobs by target identity, not only
    // the exact guard key — bare vs qualified repo names for the same
    // repo must collide here even though their keys differ.
    for (const existing of jobs.values()) {
      if (
        deployJobBlocksRetry(existing) &&
        deployTargetsSameRepo(existing, opts.pairingId ?? null, repoKeyInput, opts.branch || 'main')
      ) {
        return Promise.resolve(existing);
      }
    }
    const existingId = inFlightDeploys.get(guardKey);
    if (existingId && !jobs.has(existingId)) inFlightDeploys.delete(guardKey);
  }
  // R2-P3-S10-L7: validate BEFORE queueing/cap accounting — an
  // invalid request fails immediately and never holds a slot, a
  // guard, or active-cap space.
  const validation = deployProducersStopped
    ? { error: 'Server is shutting down — deploy not started. Please try again in a moment.' }
    : validateDeployRequest(opts);
  const validationError = 'error' in validation ? validation.error : null;
  // R2-P2-S10-L4: refuse beyond the total active cap (running +
  // queued + guard-held triggered) instead of growing without bound.
  const activeCount = [...jobs.values()].filter((j) => deployJobBlocksRetry(j)).length;
  // Pass2 B28-M5: per-pairing active cap — one visitor could fill
  // all 60 active slots. Owner/legacy exempt.
  const pairingActive = [...jobs.values()]
    .filter((j) => deployJobBlocksRetry(j) && (j.pairingId ?? null) === (opts.pairingId ?? null)).length;
  const overPairingCap = !validationError
    && opts.pairingId != null && !isOwnerPairing(opts.pairingId) && pairingActive >= 5;
  // Pass3 C28-M6: owner reserve — non-owner deploys cap 5 below
  // the global active cap.
  const activeCap = (opts.pairingId == null || isOwnerPairing(opts.pairingId))
    ? MAX_ACTIVE_DEPLOYS
    : MAX_ACTIVE_DEPLOYS - 5;
  const overActiveCap = !validationError && (activeCount >= activeCap || overPairingCap);
  const rejected = validationError !== null || overActiveCap;
  const job: DeployJob = {
    id: `deploy_${crypto.randomUUID().replace(/-/g, '')}`, // B09-L3
    stage: rejected ? 'error' : 'building',
    message: validationError
      ? 'Deploy failed.'
      : overActiveCap
        ? `Too many deploys are already running or queued (${String(MAX_ACTIVE_DEPLOYS)}) — wait for one to finish, then deploy again.`
        : 'Starting deploy…',
    pairingId: opts.pairingId ?? null,
    guardKey: rejected ? undefined : (guardKey ?? undefined),
    // L2: record the requested target up front so the bare-vs-
    // qualified scan above can match this job before the push
    // resolves the canonical owner/repo (which overwrites `repo`).
    repo: repoKeyInput || undefined,
    branch: opts.branch || 'main',
    ...(validationError
      ? { error: validationError }
      : overActiveCap
        ? { error: 'Deploy queue is full — too many concurrent deploys.' }
        : {}),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  jobs.set(job.id, job);
  if (guardKey && !rejected) inFlightDeploys.set(guardKey, job.id);
  // R2-P1-S10-L2: persist at creation so a restart at any point finds
  // the latest known stage.
  void persistDeployJob(job);
  // R4 MEMORY F-09: any eviction of a job must also drop its in-flight
  // guard entry — the old code left the guard pointing at the deleted
  // id until a later deploy for the same project cleaned it lazily.
  const dropGuardsForJob = (evictedId: string): void => {
    for (const [guard, guardJobId] of [...inFlightDeploys]) {
      if (guardJobId === evictedId) inFlightDeploys.delete(guard);
    }
  };
  // R2-P1-S10-L1: the 50-job cap evicts EVICTABLE jobs only (terminal,
  // or `triggered` past its guard hold) — never a running job. The old
  // hard cap below this loop deleted the oldest entry whatever its
  // stage, so a long deploy's record vanished mid-poll, its guard with
  // it, and a re-click double-deployed; that loop is gone. When every
  // job is in-flight nothing is evicted and the map grows by one per
  // deploy — bounded in practice because every in-flight job ends
  // within the 5-minute poll (or errors), after which the next
  // deploy's pass evicts it; a job record is ~500 B, so even a burst
  // of concurrent deploys costs kilobytes, not the unbounded growth
  // the R2 MEMORY F10 hard cap was guarding against.
  if (jobs.size > 50) {
    for (const [id, j] of jobs) {
      if (jobs.size <= 50) break;
      if (isEvictableDeployJob(j)) {
        dropGuardsForJob(id);
        jobs.delete(id);
      }
    }
  }

  const update = (patch: Partial<DeployJob>) => {
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    // R2-P1-S10-L2: persist every stage change so a restart at any
    // point finds the latest known stage (best-effort, never throws).
    void persistDeployJob(job);
  };

  if (rejected) return Promise.resolve(job);
  void (async () => {
    // L4: queue behind MAX_CONCURRENT_DEPLOYS running bodies. The
    // job stays `building` with its guard held while it waits.
    if (runningDeploys >= MAX_CONCURRENT_DEPLOYS) {
      update({ message: 'Queued — waiting for a free deploy slot…' });
    }
    let slotAcquired = false;
    const throwIfDeployCancelled = (): void => {
      if (job.cancelRequested) throw new Error('Deploy cancelled by the user.');
    };
    try {
      await acquireDeploySlot(job.id, opts.pairingId == null || isOwnerPairing(opts.pairingId));
      slotAcquired = true;
      if (job.cancelRequested) throw new Error('Deploy cancelled by the user.');
      // ---- 1. Build check -------------------------------------------------
      // R2-P3-S10-L7: already validated before queueing (invalid
      // requests never reach here); re-validate after the queue wait
      // in case the built project vanished while waiting.
      const revalidation = validateDeployRequest(opts);
      if ('error' in revalidation) throw new Error(revalidation.error);
      const { ownerPart, repoName, branch, projectDir } = revalidation;
      update({ stage: 'building', message: `Build check passed (${path.basename(projectDir)}). Writing deploy configs…` });

      // One-click deploy configs (only if the project doesn't define its own).
      try { await fs.access(path.join(projectDir, 'render.yaml')); } catch {
        await fs.writeFile(path.join(projectDir, 'render.yaml'), RENDER_YAML(repoName.replace(/[^a-zA-Z0-9-]/g, '-')), 'utf-8');
      }
      try { await fs.access(path.join(projectDir, 'vercel.json')); } catch {
        await fs.writeFile(path.join(projectDir, 'vercel.json'), VERCEL_JSON, 'utf-8');
      }

      // ---- 2. Push to GitHub ----------------------------------------------
      if (job.cancelRequested) throw new Error('Deploy cancelled by the user.');
      update({ stage: 'pushing', message: `Pushing to GitHub (${ownerPart || 'your account'}/${repoName}@${branch})…` });
      const { files, skipped } = await collectProjectDir(projectDir);
      if (!files.length) throw new Error('Project folder is empty — nothing to deploy.');
      const push = await pushFilesToGitHub({
        pairingId: opts.pairingId ?? null,
        owner: ownerPart || undefined,
        repo: repoName,
        branch,
        message: opts.commitMessage || `Deploy site from Nexus AI Studio (${new Date().toISOString().slice(0, 10)})`,
        files,
        isPrivate: opts.isPrivate,
        googleSub: opts.googleSub ?? null,
      });
      // M-s09: the push guard can withhold files collectProjectDir
      // collected (e.g. a `secret` path segment) — count those too,
      // or the deploy would again report success while the pushed
      // tree silently lacks a file.
      const skippedTotal = skipped.length + push.skipped.length;
      update({
        repo: push.repoUrl.split('github.com/')[1] || repoName,
        repoUrl: push.repoUrl,
        commitUrl: push.commitUrl,
        message: `Pushed ${String(push.filesPushed)} file(s) to GitHub.${skippedTotal ? ` Skipped ${String(skippedTotal)} file(s).` : ''}`,
      });

      // ---- 3. Render deploy ------------------------------------------------
      // Feature A (fully-auto, RENDER_API_KEY set): one Render static
      // site per repo+branch, stored by serviceId. First deploy for a
      // repo creates the service via the API (which starts its first
      // deploy automatically); later deploys trigger the stored service
      // with the pushed commit SHA, then poll to live.
      // No API key: the legacy hook path below (unchanged behaviour).
      if (job.cancelRequested) throw new Error('Deploy cancelled by the user.');
      const apiKey = process.env.RENDER_API_KEY || '';
      const repoFull = (push.repoUrl.split('github.com/')[1] || repoName).replace(/\/$/, '');
      if (apiKey) {
        // S18-H6: the record is this pairing's own — another pairing's
        // stored service is never reused or triggered.
        const record = await getDeployServiceRecord(repoFull, branch, opts.pairingId ?? null);
        let serviceId: string | null = record ? record.serviceId : null;
        let deployId: string | undefined;
        // R2-P3-S10-M1: true when deployId belongs to ANOTHER deploy
        // (adopted in-flight). Its terminal state proves nothing
        // about this job's commit — after it finishes, this job
        // triggers and polls its OWN deploy before reporting live.
        let adoptedDeploy = false;
        let serviceUrl: string | undefined = record?.serviceUrl;
        // R2 S02 M-R2-3: the service name is owner-qualified
        // (`<owner>-<repo>`) so two owners deploying a same-named repo
        // never collide on Render. Owner AND repo name come from the
        // PUSHED repo URL (the connected account for a bare repo name),
        // never the raw dialog input — R3-L2: the dialog input's case
        // (`Alice/My-Shop`) used to leak into the derived name while
        // the owner came from the canonical URL.
        const [serviceOwner, canonicalRepoName] = repoFull.split('/');
        const { name: serviceName, candidates: serviceNameCandidates } = deriveRenderServiceNames(serviceOwner || '', canonicalRepoName || repoName, branch);
        if (serviceId) {
          // R2-H10: verify the stored service still exists before
          // reusing it — a service deleted on the dashboard used to be
          // re-triggered forever with no recovery.
          let check = await checkRenderService(apiKey, serviceId);
          // R2-P3-S10-L2: a parseable 200 that omits repo/branch
          // confirms nothing — retry once, and if it still cannot
          // confirm, do NOT trigger the stored service blind (a
          // stale/poisoned record pointing at another repo's service
          // was reused exactly here). Fall through to re-attach by
          // name, which requires repo+branch confirmation, or create.
          let existsUnconfirmed = false;
          if (check.state === 'exists' && (check.repo === undefined || check.branch === undefined)) {
            existsUnconfirmed = true;
            check = await checkRenderService(apiKey, serviceId);
            if (check.state === 'exists' && check.repo !== undefined && check.branch !== undefined) {
              existsUnconfirmed = false;
            }
          }
          if (check.state === 'missing') {
            throwIfDeployCancelled();
            await deleteDeployServiceRecord(repoFull, branch, opts.pairingId ?? null);
            serviceId = null;
            serviceUrl = undefined;
          } else if (check.state === 'exists') {
            // L-R2-2: re-validate the stored record against the
            // service's actual repo/branch — a poisoned record (wrong
            // serviceId) was trusted on existence alone and re-triggered
            // the wrong service on every deploy. A mismatch is treated
            // like `missing`: drop the record and re-attach / re-create
            // below, never silently deploy the wrong service.
            const repoMismatch = check.repo !== undefined && normalizeRepoRef(check.repo) !== normalizeRepoRef(repoFull);
            const branchMismatch = check.branch !== undefined && check.branch !== branch;
            const unconfirmed = check.repo === undefined || check.branch === undefined;
            if (repoMismatch || branchMismatch) {
              throwIfDeployCancelled();
              await deleteDeployServiceRecord(repoFull, branch, opts.pairingId ?? null);
              serviceId = null;
              serviceUrl = undefined;
            } else if (unconfirmed) {
              // L2: keep the record (the service may be fine; the API
              // answer was not), but this deploy re-attaches by name
              // with confirmation instead of triggering unverified.
              serviceId = null;
              serviceUrl = undefined;
            } else {
              serviceUrl = check.service?.url || serviceUrl;
            }
          } else if (existsUnconfirmed) {
            // L2: first answer proved the service exists but not
            // whose it is; the retry could not confirm either.
            serviceId = null;
            serviceUrl = undefined;
          }
          // 'unknown' (API error / timeout) with no prior exists:
          // reuse as-is — the trigger call below fails loudly if the
          // service is really gone.
        }
        if (!serviceId) {
          // R2-H11: re-attach by name before creating — an earlier deploy
          // may have created the service and then lost its record (the
          // create ran before the record was stored, or data/ was wiped
          // by a redeploy). Creating again would leave a duplicate.
          // R1 S02 H1: pass the pushed repo URL + branch — re-attach
          // matches by name + repo + branch, never by name alone.
          // R2 S02 M-R2-3: try the qualified name first, then the
          // legacy repo-only name, so services created before
          // owner-qualification still re-attach.
          const reattached = await findRenderServiceByName(apiKey, serviceNameCandidates, { repoUrl: push.repoUrl, branch });
          if (reattached) {
            serviceId = reattached.id;
            serviceUrl = reattached.url || serviceUrl;
            // R2-P2-S10-L8: another pairing may have JUST created
            // this service — its first deploy is still running.
            // Adopt (poll) that deploy instead of triggering a second
            // one over it.
            const latest = await getLatestRenderDeploy(apiKey, serviceId);
            if (latest && !TERMINAL_RENDER_DEPLOY_STATUSES.has(latest.status)) {
              deployId = latest.id;
              adoptedDeploy = true;
              update({ renderTriggered: true });
            }
            const now = Date.now();
            // S10-L2: the record store must not decide this deploy's
            // fate — the service exists and is about to be triggered, so
            // a store failure used to skip the trigger entirely. Log
            // and keep going; the next deploy re-attaches by name and
            // re-stores the record.
            try {
              throwIfDeployCancelled();
              await storeDeployServiceRecord({
                serviceId,
                repo: repoFull,
                branch,
                pairingId: opts.pairingId ?? null,
                serviceUrl,
                createdAtMs: now,
                updatedAtMs: now,
                schemaVersion: 1,
              });
            } catch (storeErr) {
              // C09-L2: cancellation is not a store failure — rethrow
              // distinctly (no deploy triggered yet on this path).
              if (job.cancelRequested) throw storeErr;
              console.error('[deploy] Failed to store deploy service record after re-attaching to the Render service; continuing with the deploy:', storeErr);
            }
            if (latest === null) {
              // R2-P3-S10-L1: the latest deploy could not be read —
              // the just-created service's first deploy may still be
              // running, and triggering now could supersede it. The
              // 409 path already refused this; mirror it here: end
              // `triggered` with a short hold, deploy again shortly
              // to publish this exact commit (the record is stored,
              // so the retry triggers the confirmed service).
              update({
                stage: 'triggered',
                renderTriggered: true,
                message: 'Re-attached to the existing Render service, but its latest deploy could not be read, so no second deploy was triggered. Wait a couple of minutes, then deploy again to publish this exact commit.',
                liveUrl: serviceUrl || process.env.RENDER_SERVICE_URL || undefined,
                guardHoldUntil: guardHoldUntilFromNow(UNTRACKED_DEPLOY_GUARD_TTL_MS),
                dashboardUrl: renderDashboardUrl(serviceId),
              });
              return;
            }
          } else {
            // L8: creating the service starts its first deploy (and a
            // 409 means another deploy just did) — from here a Render
            // deploy may be running for this job.
            throwIfDeployCancelled();
            update({ stage: 'deploying', renderTriggered: true, message: `Creating the Render static site for ${repoFull}…` });
            const created = await createStaticSite(apiKey, { name: serviceName, repoUrl: push.repoUrl, branch });
            serviceId = created.service.id;
            serviceUrl = created.service.url;
            deployId = created.deployId;
            // M1: a 409-adopted deploy is the winner's, not this
            // job's — publish this commit after it finishes.
            if (created.reattached && deployId) adoptedDeploy = true;
            if (created.reattached && !deployId) {
              // L8: 409 re-attach with no readable in-flight deploy —
              // a deploy for this service was just started by the
              // winning deploy; do NOT trigger a second one over it.
              // End `triggered` with a short hold and say to re-deploy
              // shortly to publish this exact commit.
              const now2 = Date.now();
              try {
                throwIfDeployCancelled();
              await storeDeployServiceRecord({
                  serviceId,
                  repo: repoFull,
                  branch,
                  pairingId: opts.pairingId ?? null,
                  serviceUrl,
                  createdAtMs: now2,
                  updatedAtMs: now2,
                  schemaVersion: 1,
                });
              } catch (storeErr) {
                // C09-L2: a deploy is already running (409 winner) —
                // report the cancel as too-late in the triggered
                // message below instead of swallowing it as a store error.
                if (!job.cancelRequested) console.error('[deploy] Failed to store deploy service record after 409 re-attach; continuing:', storeErr);
              }
              update({
                stage: 'triggered',
                message: job.cancelRequested
                  ? 'Deploy cancel requested, but another deploy for this Render service was already running and may still go live — check the Render dashboard.'
                  : 'Another deploy for this Render service was already running, so no second deploy was triggered. Wait a couple of minutes, then deploy again to publish this exact commit.',
                liveUrl: serviceUrl || process.env.RENDER_SERVICE_URL || undefined,
                guardHoldUntil: guardHoldUntilFromNow(UNTRACKED_DEPLOY_GUARD_TTL_MS),
                dashboardUrl: renderDashboardUrl(serviceId),
              });
              return;
            }
            const now = Date.now();
            // S10-L2: the record store must not decide this deploy's
            // fate — the service exists and its first deploy is already
            // running, so a store failure used to end the job in error
            // and lose the deployId. Log and keep polling; the next
            // deploy re-attaches by name and re-stores the record.
            try {
              throwIfDeployCancelled();
              await storeDeployServiceRecord({
                serviceId,
                repo: repoFull,
                branch,
                pairingId: opts.pairingId ?? null,
                serviceUrl,
                createdAtMs: now,
                updatedAtMs: now,
                schemaVersion: 1,
              });
            } catch (storeErr) {
              // C09-L2: service creation already started a deploy —
              // cancel is observed by the poll slices / live check and
              // reported there, not swallowed as a store failure.
              if (!job.cancelRequested) console.error('[deploy] Failed to store deploy service record after creating the Render service; continuing to poll the running deploy:', storeErr);
            }
          }
        }
        if (!deployId) {
          throwIfDeployCancelled();
          update({ stage: 'deploying', renderTriggered: true, message: 'Triggering Render deploy…' });
          const triggered = await triggerServiceDeploy(apiKey, serviceId, push.commitSha || undefined);
          deployId = triggered.deployId;
        }
        update({ dashboardUrl: renderDashboardUrl(serviceId) });
        // R2-H8: the per-service URL (stored or just fetched) comes
        // FIRST — RENDER_SERVICE_URL is a global env fallback for the
        // owner's single service and must never outrank this repo's own
        // service URL. It stays last as the fallback.
        const envLiveUrl = process.env.RENDER_SERVICE_URL || '';
        if (!deployId) {
          update({
            stage: 'triggered',
            // L3: untracked by design — short hold, and the message
            // says a retry is held and for how long.
            message: `Render deploy started — no deploy id was returned to track; check the Render dashboard for progress. A retry is held for ${String(UNTRACKED_DEPLOY_GUARD_TTL_MS / 60000)} minutes so it cannot double-deploy.`,
            liveUrl: serviceUrl || envLiveUrl || undefined,
            guardHoldUntil: guardHoldUntilFromNow(UNTRACKED_DEPLOY_GUARD_TTL_MS),
          });
          return;
        }
        let { outcome, detail } = await pollRenderDeploy(
          serviceId, deployId, apiKey, deployPollIntervalMsForTests ?? undefined,
          () => job.cancelRequested === true,
        );
        if (adoptedDeploy && outcome !== 'timeout' && outcome !== 'cancel-requested') {
          // R2-P3-S10-M1: the adopted deploy belonged to another
          // job — its going live (or failing) says nothing about
          // THIS job's commit, which may never have been published.
          // Now that nothing is in flight, trigger this job's own
          // commit and poll that before reporting any outcome.
          throwIfDeployCancelled();
          update({ stage: 'deploying', renderTriggered: true, message: 'The deploy already running on Render finished — now publishing this exact commit…' });
          const ownTrigger = await triggerServiceDeploy(apiKey, serviceId, push.commitSha || undefined);
          if (!ownTrigger.deployId) {
            update({
              stage: 'triggered',
              message: `Render deploy started — no deploy id was returned to track; check the Render dashboard for progress. A retry is held for ${String(UNTRACKED_DEPLOY_GUARD_TTL_MS / 60000)} minutes so it cannot double-deploy.`,
              liveUrl: serviceUrl || envLiveUrl || undefined,
              guardHoldUntil: guardHoldUntilFromNow(UNTRACKED_DEPLOY_GUARD_TTL_MS),
            });
            return;
          }
          deployId = ownTrigger.deployId;
          adoptedDeploy = false;
          ({ outcome, detail } = await pollRenderDeploy(
            serviceId, deployId, apiKey, deployPollIntervalMsForTests ?? undefined,
            () => job.cancelRequested === true,
          ));
        }
        // C09-L3: cancel observed during poll — but if the deploy
        // already reached live, report live (cancel arrived too late)
        // instead of flipping a live site to cancelled/failed.
        if (outcome === 'cancel-requested') {
          update({
            stage: 'triggered',
            message: 'Deploy cancel requested while Render was deploying — the deploy may still go live; check the Render dashboard.',
            liveUrl: serviceUrl || envLiveUrl || undefined,
            guardHoldUntil: guardHoldUntilFromNow(TRIGGERED_DEPLOY_GUARD_TTL_MS),
            dashboardUrl: renderDashboardUrl(serviceId),
          });
          return;
        }
        if (job.cancelRequested && outcome !== 'live') throwIfDeployCancelled();
        if (outcome === 'live') {
          const url = serviceUrl || (await fetchRenderServiceUrl(serviceId, apiKey)) || envLiveUrl || undefined;
          // VER-M3: Render saying "live" is not proof the site serves —
          // probe the URL once. A missing index.html at the publish root
          // (the classic failure) answers 404 while Render still says
          // live, and the old code reported success. No URL to probe
          // means the deploy cannot be confirmed live either.
          if (!url) {
            // L3: already live — no guard hold at all.
            update({ stage: 'triggered', message: 'Render reports the deploy as live, but no service URL is known to probe — check the Render dashboard.', liveUrl: undefined, guardHoldUntil: guardHoldUntilFromNow(0) });
          } else {
            let probeStatus: number | null = null;
            try {
              const probe = await fetchAllowlisted(url, { signal: AbortSignal.timeout(10000), allowedPorts: [80, 443] }); // Pass3 C17-L5
              probeStatus = probe.status;
              void probe.body?.cancel().catch(() => undefined); // B17-L3
            } catch {
              probeStatus = null;
            }
            if (probeStatus === 200) {
              update({ stage: 'live', message: job.cancelRequested ? 'Deployed — the site is live (cancel arrived too late to stop it).' : 'Deployed — the site is live.', liveUrl: url });
            } else {
              update({ stage: 'error', message: `Render reports the deploy as live, but the site did not answer HTTP 200 at ${url} (got ${probeStatus === null ? 'no response' : `HTTP ${String(probeStatus)}`}) — check that index.html is at the publish root.`, error: `Live probe of ${url} failed (HTTP ${probeStatus === null ? 'no response' : String(probeStatus)}).` });
            }
          }
        } else if (outcome === 'canceled') {
          update({ stage: 'error', message: 'Render deploy was canceled — see the Render dashboard.', error: 'Render reported the deploy as canceled.' });
        } else if (outcome === 'failed') {
          // L-R2-13: `failed` now also covers a deploy that disappeared
          // from Render mid-poll (repeated 404s) — the detail says which.
          update({ stage: 'error', message: 'Render deploy failed — see the Render dashboard logs.', error: detail || 'Render reported build_failed / update_failed / pre_deploy_failed. Open the dashboard link for the build log.' });
        } else {
          update({
            stage: 'triggered',
            message: `Deploy is still running after 5 minutes of polling — it may still go live; check the Render dashboard. A retry is held for up to ${String(TRIGGERED_DEPLOY_GUARD_TTL_MS / 60000)} minutes so it cannot double-deploy.`,
            liveUrl: serviceUrl || envLiveUrl || undefined,
            guardHoldUntil: guardHoldUntilFromNow(TRIGGERED_DEPLOY_GUARD_TTL_MS),
          });
        }
        return;
      }
      // Legacy hook path (no RENDER_API_KEY): the single global env hook
      // belongs to the owner's service. A second pairing must never fire
      // it — their deploy ends in 'setup-needed' (set RENDER_API_KEY and
      // deploy through the per-pairing API path above instead).
      const hookUrl = process.env.RENDER_DEPLOY_HOOK_URL || '';
      // C1b: the hook belongs to the owner — an owner PAIRING fires
      // it, a cookie-less caller never does (null used to read as
      // "legacy owner" here, the same bypass as the token gate).
      const callerIsOwner = isOwnerPairing(opts.pairingId ?? null);
      if (!hookUrl || !callerIsOwner) {
        update({
          stage: 'setup-needed',
          message: hookUrl
            ? 'Pushed to GitHub. The Render deploy hook belongs to the owner — set RENDER_API_KEY so this deploy runs through the per-pairing API path instead.'
            : 'Pushed to GitHub. Render deploy is not wired up yet — one-time setup needed (see steps).',
          setupNeeded: hookUrl ? undefined : [
            '1. Open Render → New → Static Site (or Web Service) → pick the repo you just pushed to.',
            '2. Render deploys it once from the repo (render.yaml is already in the project).',
            '3. In the Render dashboard open the service → Settings → Deploy Hook → copy the hook URL.',
            '4. Set RENDER_DEPLOY_HOOK_URL to that URL in the service env vars (Render dashboard → this service → Environment) and redeploy this service once.',
            'After that single setup, the Deploy button deploys in one click. (Optional: also set RENDER_API_KEY to see live deploy status + the live URL here.)',
          ],
        });
        return;
      }
      const serviceId = process.env.RENDER_SERVICE_ID || (hookUrl ? parseServiceIdFromHook(hookUrl) : null);
      const dashboardUrl = serviceId ? renderDashboardUrl(serviceId) : 'https://dashboard.render.com/';
      update({ dashboardUrl });
      if (job.cancelRequested) throw new Error('Deploy cancelled by the user.');
      update({ stage: 'deploying', renderTriggered: true, message: 'Triggering Render deploy…' });
      await triggerRenderHook(hookUrl);
      // R2-H8 (same rule as the API path): a fetched service URL outranks
      // the global env fallback — the env var stays last.
      const envLiveUrl = process.env.RENDER_SERVICE_URL || '';
      // R1 S02 L4: the old `if (!apiKey || !serviceId || !deployId)`
      // guard was always true here (this legacy path runs only when no
      // API key is set), so the poll block after it was dead code. The
      // legacy path ends in 'triggered' by design — live tracking needs
      // RENDER_API_KEY, which routes through the API path above.
      update({
        stage: 'triggered',
        // L3: legacy-hook deploys land in ~a minute untracked — short
        // hold (was 30 minutes, silently swallowing typo-fix retries),
        // and the message says so.
        message: `Render deploy triggered. Live status tracking needs RENDER_API_KEY — check the Render dashboard for progress. A retry is held for ${String(UNTRACKED_DEPLOY_GUARD_TTL_MS / 60000)} minutes so it cannot double-deploy.`,
        liveUrl: envLiveUrl || undefined,
        guardHoldUntil: guardHoldUntilFromNow(UNTRACKED_DEPLOY_GUARD_TTL_MS),
      });
    } catch (err) {
      const msg = stringField(err, 'message') || String(err);
      if (/GitHub is not connected/.test(msg)) {
        // R4-F4 + C1b: the GITHUB_TOKEN env var is owner-only
        // (L-R2-10) — a second pairing cannot set a server env var at
        // all, and even the owner setting it would not connect that
        // pairing. Offer the env-var alternative only to the owner
        // pairing; everyone else gets the Connect GitHub button only.
        const callerIsLegacy = isOwnerPairing(opts.pairingId ?? null);
        update({
          stage: 'setup-needed',
          message: 'GitHub is not connected yet.',
          setupNeeded: callerIsLegacy ? [
            'Connect GitHub once with the "Connect GitHub" button (OAuth App or a one-time PAT), or set the GITHUB_TOKEN env var on this service.',
            'Then press Deploy again — the push + Render deploy run in one click.',
          ] : [
            'Connect GitHub once with the "Connect GitHub" button (OAuth App or a one-time PAT).',
            'Then press Deploy again — the push + Render deploy run in one click.',
          ],
          error: scrubKeyMaterial(msg).slice(0, 500),
        });
      } else {
        update({ stage: 'error', message: 'Deploy failed.', error: scrubKeyMaterial(msg).slice(0, 500) });
      }
    } finally {
      // R2-H9: release the concurrency guard — a later deploy for the
      // same repo may start once this job is terminal.
      // R2-P1-S10-L5: EXCEPT a job that ends in `triggered` — the
      // deploy is still running on Render, so the guard stays held
      // (with the TTL enforced by deployJobBlocksRetry) until it
      // expires; releasing it here would let the natural retry start
      // a second deploy while the first is still in flight.
      if (guardKey && job.stage !== 'triggered' && inFlightDeploys.get(guardKey) === job.id) inFlightDeploys.delete(guardKey);
      if (slotAcquired) releaseDeploySlot();
    }
  })();

  return Promise.resolve(job);
}
