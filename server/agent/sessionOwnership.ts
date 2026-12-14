// Session ownership — multi-user isolation (S18 wave, bug-hunt round 2).
//
// Only the GitHub token path was pairing-scoped. Every other subsystem
// keyed its data by a client-supplied session id (session_<Date.now()>,
// enumerable, and listed by GET /api/chats) under one shared server
// token — so any paired browser could read/continue/overwrite another
// pairing's chat, project, memory, deploy, keys, live tab, or job.
//
// This module is the single ownership rule every route/tool consults:
//
//   owner key = the pairing id, or 'legacy' for browsers paired before
//   Feature B (the owner's phone) and Bearer-only clients (the app).
//
//   A session is owned by the pairing that FIRST used it (recorded in
//   data/session-owners.json). Sessions with stored data but no record
//   predate this file — they belong to 'legacy' (the owner), never to the
//   first stranger who guesses the id. A session with no record and no
//   stored data is unclaimed: first use claims it.
//
// Live browser sessions are ephemeral — their owners live in the
// durable live-session map in server/agent/browserWorker.ts
// (Firestore + data/live-session-owners.json, R4 S03-M5), NOT here:
// the parallel map that used to live in this file
// (recordLiveSessionOwner / checkLiveSessionAccess / …) had zero
// callers and was removed in R2 (S03 L1) so a future fix cannot be
// wired to the wrong registry. This module owns chat/project session
// ownership only.
//
// R4 S03-H2: this registry itself is durable now too — one Firestore
// document (nexus_users/{uid}/serverState/session-owners, see
// durableRegistries.ts) is the home and data/session-owners.json is
// the offline fallback / local mirror (cloud-first merge; a stale
// file never overrides a Firestore record). Boot hydrates it before
// listen(); saves write through to both. When Firestore is
// unconfigured the file behaviour is exactly as before.

import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { isOwnerPairing } from './pairingRegistry.ts';
import { CoalescingMirrorSaver, type CloudMirror, type MirrorFlushStatus } from './cloudMirror.ts';
import { atomicWriteFileSync, preserveCorruptFile, readFileSyncCapped } from './atomicFile.ts';

/** Owner key for browsers with no pairing cookie (pre-Feature-B pairings,
 * Bearer-only app clients). This is the owner's slot. */
export const LEGACY_OWNER = 'legacy';

/** Canonical owner key for a pairing id (null = legacy/default). */
export function ownerKeyForPairing(pairingId: string | null | undefined): string {
  return pairingId || LEGACY_OWNER;
}

/** R3 S01 C-1/M-6 — true when `ownerKey` is the owner's slot: the
 * legacy key itself, or a pairing recorded as an owner pairing. An
 * owner pairing claims the legacy slot's data (see ownerMatches): the
 * owner's pre-Feature-B sessions are legacy-owned, and a browser that
 * re-pairs through the pair flow must keep reaching them. */
export function isOwnerKey(ownerKey: string): boolean {
  return ownerKey === LEGACY_OWNER || isOwnerPairing(ownerKey);
}

/** True when a caller holding `callerKey` may use a resource owned by
 * `owner` (a recorded session owner, or 'legacy' for stored data with
 * no record). Same key always matches; a legacy-owned resource also
 * matches any owner pairing — but never a non-owner pairing, and
 * never a caller with no pairing at all beyond the legacy key itself
 * (ownerKeyForPairing(null) === 'legacy', so a cookie-less caller
 * matches legacy-owned resources exactly as before — the owner gates,
 * not data reads, are what R3 closes for cookie-less callers). */
export function ownerMatches(owner: string | null, callerKey: string): boolean {
  if (owner === null) return false;
  if (owner === callerKey) return true;
  // R2-P3-S16-M1: the owner pool is symmetric — a resource recorded to
  // an owner pairing (e.g. claimed before claims were normalised to
  // 'legacy') matches the legacy caller and any other owner pairing,
  // exactly as a legacy-owned resource matches an owner pairing. A
  // non-owner pairing matches neither side of the pool.
  return isOwnerKey(owner) && isOwnerKey(callerKey);
}

/** R2-P3-S16-M1: the owner key a claim is recorded under — any owner
 * key (legacy or an owner pairing) claims into the shared 'legacy'
 * pool, so a chat first used from a re-paired owner browser is never
 * locked away from the legacy browser (and vice versa). */
function normalisedClaimOwner(ownerKey: string): string {
  return isOwnerKey(ownerKey) ? LEGACY_OWNER : ownerKey;
}

/** R3 S01 M-4 (audit M-2): session ids must be unguessable. The old
 * `session_<Date.now()>` shape was enumerable — a second pairing
 * could spray near-future ids and first-claim-wins would hand it the
 * owner's next chat before the owner opened it. 128-bit random, same
 * shape as pairing ids. */
export function newSessionId(): string {
  return `session_${crypto.randomUUID().replace(/-/g, '')}`;
}

function safeSessionId(sessionId: string): string {
  return (sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

/** R2-P3-S16-L8: the chat-filename stem shape for a session id
 * (memory.ts chatFileStem): sanitised id + hash of the RAW id when
 * the sanitiser rewrites/truncates it, so colliding ids' chat files
 * stay distinct and sessionHasStoredData can recognise exactly this
 * id's chat file. (Registry keys and project dirs use the
 * idempotent, length-capped projectDirStem below — R2-P3-S19-L5 —
 * which agrees with this stem except for ids over 67 chars.) */
export function sessionRegistryKey(sessionId: string): string {
  const raw = sessionId || 'default';
  const safe = safeSessionId(raw);
  if (raw === safe) return safe;
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${safe}-${hash}`;
}

/** R2-P2-S16/S19: per-pairing file stem (memory-<stem>.md,
 * persona-<stem>.json, lessons-<stem>.md). A pairing id that is
 * already filename-safe and fits keeps its exact legacy stem, so
 * existing files are untouched (real pairing ids are 32-hex). An id
 * the sanitiser would rewrite or truncate gains a hash of the RAW
 * id, so two such ids that sanitise identically (a/b vs a:b, or a
 * shared 64-char prefix) no longer share one file. The old shared
 * file for a colliding id is deliberately NOT read as a fallback —
 * it may belong to the other colliding id. */
export function pairingFileStem(ownerKey: string): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(ownerKey)) return ownerKey;
  const safe = ownerKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'other';
  const hash = crypto.createHash('sha256').update(ownerKey).digest('hex').slice(0, 12);
  return `${safe}-${hash}`;
}

/** R2-P3-S19-L5: the projects/<stem>/ directory name for a session id.
 * Sanitising alone conflated distinct ids (`a/b` vs `a:b`, or a shared
 * 80-char prefix) into one shared project dir that the two chats
 * overwrote. An id that is already filename-safe and fits keeps its
 * exact legacy dir (real session ids are `session_<32hex>`, so
 * existing dirs and preview URLs are untouched); an id the sanitiser
 * would rewrite or truncate gains a hash of the RAW id. Idempotent:
 * stem(stem(id)) === stem(id), so dir-segment lookups resolve to the
 * same registry key as the raw id. */
export function projectDirStem(sessionId: string): string {
  const raw = sessionId || 'default';
  if (/^[A-Za-z0-9_-]{1,80}$/.test(raw)) return raw;
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 67) || 'default';
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${safe}-${hash}`;
}

// ---------------------------------------------------------------------------
// Session-owner registry (data/session-owners.json)
// ---------------------------------------------------------------------------

interface OwnerRecord {
  owner: string;
  createdAt: number;
  /** Verified Firebase uid bound to this session (2026-12-14 live
   * bug: pairing-cookie-only ownership orphaned the signed-in
   * owner's chats whenever the pairing changed — cookie lost,
   * re-sign-in mint, visitor mint). Set only from a server-verified
   * identity (bindSessionUid / adoptSessionForUid); the same uid on
   * a new pairing may then recover the session. Absent on records
   * that predate the binding. */
  uid?: string;
}

/** The registry payload as stored in Firestore / the file. */
export type SessionOwnersSnapshot = Record<string, OwnerRecord>;

let ownersFileOverride: string | null = null;
/** Test-only override for the registry file (same pattern as
 * setDeployServicesCloudHandleForTests). Production never sets it. */
export function setSessionOwnersFileForTests(filePath: string | null): void {
  pruneVerdictCache.clear();
  lastPruneNoEvict = null;
  ownersFileOverride = filePath;
  ownersCache = null;
  ownersHydrated = false;
  ownersHydratePromise = null;
  ownersLastHydrateAttemptMs = 0;
  ownersHydrateCooldownUntilMs = 0;
  ownersWriteSeq = 0;
  clearOwnersPreHydrateIntents();
}

function ownersFilePath(): string {
  return ownersFileOverride || path.join(path.resolve(process.cwd(), 'data'), 'session-owners.json');
}

let ownersCache: Record<string, OwnerRecord> | null = null;

// --- Durable home (R4 S03-H2): Firestore mirror + hydrate. ---------
// Same tri-state as the cookie claims (see browserWorker.ts):
// undefined = no mirror installed yet, null = explicit no-cloud.
let ownersMirror: CloudMirror<SessionOwnersSnapshot> | null | undefined = undefined;
let ownersHydrated = false;
let ownersHydratePromise: Promise<{ settled: boolean; fromCloud: boolean }> | null = null;
let ownersLastHydrateAttemptMs = 0;
/** S07-H1: counts local registry writes (claim/prune). A hydrate that
 * started before a write landed must never clobber that write with a
 * stale whole-document cloud snapshot — see
 * hydrateSessionOwnersFromCloud. */
let ownersWriteSeq = 0;
/** R2-P2-S07-H2: session ids pruned while the registry was not yet
 * hydrated — the write-during-hydrate merge must not adopt them back
 * from the cloud snapshot. Cleared once a hydrate settles. */
const ownersDeletedBeforeHydrate = new Set<string>();
/** R2-P3-S07-H2: session ids claimed locally while unhydrated. The
 * claim assumed the session was unowned; if the cloud record shows
 * a recorded owner, that owner wins the merge (first claim is the
 * recorded one) instead of the in-window claim transferring the
 * session and the post-merge push cementing the transfer. */
const ownersWrittenBeforeHydrate = new Set<string>();

function clearOwnersPreHydrateIntents(): void {
  ownersDeletedBeforeHydrate.clear();
  ownersWrittenBeforeHydrate.clear();
}

function ownersPreHydrate(): boolean {
  return !ownersHydrated && !!ownersMirror;
}
/** R2-P2-S07-M1: file-only cooldown after a hydrate-await timeout, so
 * a hung Firestore is not re-awaited for a full timeout per request. */
let ownersHydrateCooldownUntilMs = 0;
/** S07-H1: an unsettled hydrate attempt (neither side had a record)
 * retries after this, not after a minute — the old 60 s throttle let
 * ensure*Ready return "ready" for a full minute without having
 * ensured anything. */
const OWNERS_HYDRATE_RETRY_MS = 5_000;
/** R2-P1-S07-M2: bound on awaiting the in-flight hydrate in
 * ensureSessionOwnersReady — same 10 s shape as the flush race, so
 * a hung Firestore load stalls a first-touch request for at most
 * this long instead of indefinitely. */
const OWNERS_HYDRATE_TIMEOUT_MS = 10_000;
/** R2-P2-S07-M1: file-only cooldown after a hydrate-await timeout. */
const OWNERS_HYDRATE_COOLDOWN_MS = 60_000;

/** Install the cloud mirror (production: initDurableRegistries at
 * boot; tests: an in-memory fake). Pass null for explicit no-cloud. */
export function setSessionOwnersMirror(mirror: CloudMirror<SessionOwnersSnapshot> | null): void {
  ownersMirror = mirror;
  ownersHydrated = false;
  ownersHydratePromise = null;
  ownersLastHydrateAttemptMs = 0;
  ownersHydrateCooldownUntilMs = 0;
  ownersWriteSeq = 0;
  clearOwnersPreHydrateIntents();
}
/** Test-only alias with the ForTests naming used by the other setters. */
export function setSessionOwnersMirrorForTests(mirror: CloudMirror<SessionOwnersSnapshot> | null): void {
  setSessionOwnersMirror(mirror);
}

/** Parse the registry file (no cache): the snapshot plus its mtime,
 * or null when there is no file / it is unreadable. */
function readOwnersFileSnapshot(): { owners: SessionOwnersSnapshot; mtimeMs: number } | null {
  const file = ownersFilePath();
  try {
    const raw = readFileSyncCapped(file);
    const parsed: unknown = JSON.parse(raw);
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      /* keep 0 */
    }
    const out: SessionOwnersSnapshot = {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (v && typeof v === 'object' && typeof (v as Record<string, unknown>).owner === 'string') {
          const uidRaw = (v as Record<string, unknown>).uid;
          out[k] = {
            // R2-P3-S16-M1: migrate owner-pairing records into the
            // shared legacy pool on load.
            owner: normalisedClaimOwner((v as Record<string, unknown>).owner as string),
            createdAt: typeof (v as Record<string, unknown>).createdAt === 'number'
              ? (v as Record<string, unknown>).createdAt as number
              : 0,
            ...(typeof uidRaw === 'string' && uidRaw !== '' && uidRaw.length <= 256
              ? { uid: uidRaw }
              : {}),
          };
        }
      }
    }
    return { owners: out, mtimeMs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') { preserveCorruptFile(file); console.error('[registry] corrupt registry file preserved:', err); }
    return null;
  }
}

/** File write only (atomic tmp-file + rename). */
function writeOwnersFile(snapshot: SessionOwnersSnapshot): void {
  const file = ownersFilePath();
  atomicWriteFileSync(file, JSON.stringify(snapshot, null, 2));
}

/** Hydrate the registry from the cloud mirror (merge rule: the cloud
 * record wins when it is at least as new as the file; a strictly
 * newer file is pushed UP to the cloud at once). Returns true when
 * the merge decision is final; false when neither side had a record
 * (retry later). Never throws. Returns whether the merge settled and
 * whether a cloud record supplied the registry.
 *
 * S07-H1: concurrent hydrates share one in-flight attempt, and a
 * hydrate that finds local writes landed while the cloud read was in
 * flight MERGES instead of overwriting: the live cache (which holds
 * the in-boot claims) wins for ids present locally, cloud-only ids
 * are adopted (pruned-in-window ids excepted), and the post-merge
 * state is re-pushed once (R2-P2-S07-H2 — the in-window writes' own
 * saves were dropped by the save gate). A slow boot hydrate can
 * therefore no longer
 * clobber a session claim written in the window. */
export function hydrateSessionOwnersFromCloud(): Promise<{ settled: boolean; fromCloud: boolean }> {
  if (ownersHydratePromise) return ownersHydratePromise;
  const attempt = runSessionOwnersHydrate()
    .catch(() => ({ settled: false, fromCloud: false }));
  ownersHydratePromise = attempt;
  void attempt.then((result) => {
    if (ownersHydratePromise === attempt) ownersHydratePromise = null;
    // A settled attempt — including one boot started directly, not via
    // ensureSessionOwnersReady — marks the registry ready, so the
    // first request does not re-read the cloud for nothing.
    if (result.settled) {
      ownersHydrated = true;
      clearOwnersPreHydrateIntents();
    }
    // An unsettled attempt (neither side had a record) may retry
    // after OWNERS_HYDRATE_RETRY_MS — including one boot started,
    // so a down Firestore is not re-read on every request.
    if (!result.settled) ownersLastHydrateAttemptMs = Date.now();
  });
  return attempt;
}

async function runSessionOwnersHydrate(): Promise<{ settled: boolean; fromCloud: boolean }> {
  const mirror = ownersMirror;
  if (!mirror) {
    loadOwners();
    return { settled: true, fromCloud: false };
  }
  const writeSeqAtStart = ownersWriteSeq;
  const file = readOwnersFileSnapshot();
  let cloud: { updatedAtMs: number; data: SessionOwnersSnapshot } | null = null;
  let loadFailed = false;
  let loadOutcome: string | null = null;
  try {
    if (mirror.loadWithOutcome) { const r = await mirror.loadWithOutcome(); cloud = r.record; loadOutcome = r.outcome; }
    else { cloud = await mirror.load(); loadOutcome = mirror.lastLoadOutcome?.() ?? null; }
  } catch {
    loadFailed = true; // R2-P3-S07-H2: failed load != empty registry
  }
  if (loadFailed || loadOutcome === 'unknown') return { settled: false, fromCloud: false }; // A20-H1 unknown != empty
  const hasIntents = ownersWrittenBeforeHydrate.size > 0 || ownersDeletedBeforeHydrate.size > 0;
  if (ownersWriteSeq !== writeSeqAtStart || hasIntents) {
    // R2-P3-S07-H2 per-id merge: deleted/pruned in the window stays
    // deleted; a session the cloud record already owns keeps its
    // recorded owner (an in-window claim assumed absence); untouched
    // ids take the cloud record; cloud-only ids are adopted;
    // local-only claims stand. The post-merge push then carries the
    // reconciled state (the load succeeded, so nothing unseen can
    // be wiped).
    const live = loadOwners();
    for (const [id, rec] of Object.entries(cloud?.data ?? {})) {
      if (ownersDeletedBeforeHydrate.has(id)) continue;
      // R2-P3-S16-M1: migrate owner-pairing records into the shared
      // legacy pool as they are adopted from the cloud.
      live[id] = { ...rec, owner: normalisedClaimOwner(rec.owner) };
    }
    try {
      writeOwnersFile(live);
    } catch {
      /* S07-L1: a failed file write must not break the hydrate */
    }
    queueOwnersCloudSave(live, Date.now());
    return { settled: true, fromCloud: cloud !== null };
  }
  if (cloud && (!file || cloud.updatedAtMs >= file.mtimeMs)) {
    // R2-P3-S16-M1: migrate owner-pairing records to the legacy pool.
    for (const rec of Object.values(cloud.data)) rec.owner = normalisedClaimOwner(rec.owner);
    ownersCache = cloud.data;
    try {
      writeOwnersFile(cloud.data);
    } catch {
      /* S07-L1 */
    }
    return { settled: true, fromCloud: true };
  }
  if (file) {
    ownersCache = file.owners;
    queueOwnersCloudSave(file.owners, file.mtimeMs);
    return { settled: true, fromCloud: false };
  }
  ownersCache = {};
  return { settled: true, fromCloud: false };
}

/** Make sure the registry has been hydrated from the cloud (once per
 * process once the merge settles; an unsettled attempt retries after
 * OWNERS_HYDRATE_RETRY_MS). Awaited at boot before listen() and
 * lazily on first touch by the /api middleware (S07-H1: the sync
 * accessors below serve from the cache, so without this a slow boot
 * hydrate transiently serves an empty registry). No-op when there
 * is no mirror.
 * R2-P1-S07-M2: the await is bounded by OWNERS_HYDRATE_TIMEOUT_MS
 * (same 10 s shape as flushSessionOwnersToCloud) — a hung Firestore
 * load used to stall every first-touch /api request until the load
 * resolved, because the 15 s boot bound does not apply at first
 * touch. On timeout the request proceeds file-only; the hydrate keeps
 * running in the background. R2-P2-S07-M1: a timeout arms a cooldown
 * — later calls serve file-only until it expires instead of
 * re-awaiting the same hung hydrate per request. */
export async function ensureSessionOwnersReady(): Promise<void> {
  if (ownersHydrated || !ownersMirror) return;
  if (Date.now() < ownersHydrateCooldownUntilMs) return;
  if (!ownersHydratePromise) {
    if (Date.now() - ownersLastHydrateAttemptMs < OWNERS_HYDRATE_RETRY_MS) return;
    ownersLastHydrateAttemptMs = Date.now();
    ownersHydratePromise = hydrateSessionOwnersFromCloud();
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ settled: false; timedOut: true }>((resolve) => {
    timeout = setTimeout(() => resolve({ settled: false, timedOut: true }), OWNERS_HYDRATE_TIMEOUT_MS);
    timeout.unref?.();
  });
  const result = await Promise.race([
    ownersHydratePromise.then((r) => ({ settled: r.settled, timedOut: false as const })),
    timeoutPromise,
  ]).finally(() => {
    if (timeout !== undefined) clearTimeout(timeout);
  });
  if (result.timedOut) {
    ownersHydrateCooldownUntilMs = Date.now() + OWNERS_HYDRATE_COOLDOWN_MS;
    return;
  }
  if (result.settled) ownersHydrated = true;
}

/** R2-P3-S07-H3: background-work twin of
 * waitForPairingRegistryHydrated — wait for the hydrate to settle
 * (ignoring the request cooldown), false when it has not within the
 * bound so the caller fails closed. */
export async function waitForSessionOwnersHydrated(timeoutMs = 120_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (ownersHydrated || !ownersMirror) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return ownersHydrated;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      hydrateSessionOwnersFromCloud(),
      new Promise<null>((resolve) => {
        // No unref: background work is actively awaiting this
        // bound — unref'd, the process could exit with the wait
        // unsettled when it is the only pending handle.
        timer = setTimeout(() => resolve(null), remaining);
      }),
    ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
    if (result === null) return ownersHydrated;
    if (result.settled) return true;
    const sleepMs = Math.min(OWNERS_HYDRATE_RETRY_MS, Math.max(0, deadline - Date.now()));
    if (sleepMs <= 0) return ownersHydrated;
    await new Promise((resolve) => { setTimeout(resolve, sleepMs); });
  }
}

/** Owner keys referenced by recorded sessions (R2-P3-S07-L2: the
 * pairing cap prune must not evict a pairing that owns sessions). */
export function listSessionOwnerKeys(): string[] {
  return [...new Set(Object.values(loadOwners()).map((r) => r.owner))];
}

/** A28-H1: recorded-session count for one owner (quota checks). */
export function countSessionsForOwner(ownerKey: string): number {
  return Object.values(loadOwners()).filter((r) => ownerMatches(r.owner, ownerKey)).length;
}

/** Pass2 B01-M2/B22-H3: registry keys (project-dir stems) recorded
 * to one owner — the per-owner disk-quota total walks these dirs. */
export function listSessionIdsForOwner(ownerKey: string): string[] {
  return Object.entries(loadOwners())
    .filter(([, r]) => ownerMatches(r.owner, ownerKey))
    .map(([id]) => id);
}

/** Pass2 B22-M9: per-project-directory mutex. Restore/clone/snapshot
 * swaps rename whole directories; two concurrent operations on the
 * same project interleaved renames and lost files. Keyed by stem;
 * different projects never block each other. */
const projectDirLocks = new Map<string, Promise<unknown>>();
const projectDirLockWaiters = new Map<string, number>();
/** Pass3 C22-L3: the lock queue was unbounded — a flood of writes to
 * one project queued promises (and held request bodies) forever. */
export const PROJECT_LOCK_MAX_WAITERS = 8;
export const PROJECT_LOCK_TIMEOUT_MS = 180_000;
export class ProjectLockBusyError extends Error {
  constructor() { super('This project is busy with another operation — please retry in a moment.'); }
}
const heldProjectLocks = new AsyncLocalStorage<Set<string>>();
export async function withProjectDirLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const key = projectDirStem(sessionId);
  // Pass3 C01-M6: re-entrant per async context — file writes now
  // take the lock and their snapshot/deploy helpers take it too;
  // without this the nested call self-deadlocks until timeout.
  const held = heldProjectLocks.getStore();
  if (held?.has(key)) return fn();
  const waiters = projectDirLockWaiters.get(key) ?? 0;
  if (projectDirLocks.has(key) && waiters >= PROJECT_LOCK_MAX_WAITERS) {
    throw new ProjectLockBusyError();
  }
  projectDirLockWaiters.set(key, waiters + 1);
  const prior = projectDirLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chained = prior.then(() => gate);
  projectDirLocks.set(key, chained);
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      prior.catch(() => undefined).then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), PROJECT_LOCK_TIMEOUT_MS); timer.unref?.(); }),
    ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
    if (timedOut) throw new ProjectLockBusyError();
    const nextHeld = new Set(held ?? []);
    nextHeld.add(key);
    return await heldProjectLocks.run(nextHeld, fn);
  } finally {
    release();
    const remaining = (projectDirLockWaiters.get(key) ?? 1) - 1;
    if (remaining <= 0) projectDirLockWaiters.delete(key);
    else projectDirLockWaiters.set(key, remaining);
    if (projectDirLocks.get(key) === chained) projectDirLocks.delete(key);
  }
}

/** Await the latest cloud write kicked off by a claim/prune (the file
 * already holds it synchronously). Races a 10 s timer so a hung
 * Firestore can never stall a request. */
export async function flushSessionOwnersToCloud(): Promise<MirrorFlushStatus> {
  // R2-P2-S07-H2: as flushPairingRegistryToCloud — wait (inside the
  // same 10 s bound) for an in-flight hydrate first, because the
  // durable copy of a write made in that window is the post-merge
  // re-push queued when the hydrate settles.
  const deadline = Date.now() + 10000;
  const bounded = async (p: Promise<unknown>): Promise<void> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      p.catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); }),
    ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  };
  if (ownersHydratePromise) await bounded(ownersHydratePromise);
  return ownersSaver.flush(Math.max(0, deadline - Date.now()));
}

/** R3 MEMORY L4: the registry had no cap, no TTL, and the whole file
 * was re-serialised on every claim — one record per session ever
 * claimed, ~100 B each, forever. 5000 records ≈ 500 KB of JSON, which
 * parses in milliseconds at boot; past that the oldest records for
 * sessions with no stored data left are evicted on claim (a session
 * whose chat/project was deleted needs no record). S07-M2: records
 * for sessions WITH stored data are NEVER evicted — evicting one
 * flips the session to legacy ownership irreversibly (claimSession
 * refuses sessions with stored data), so when every record has data
 * the cap is a soft bound and the registry stays over it until a
 * session's data is deleted. A pruned no-data record is re-derivable:
 * the session is unclaimed on next use and first-use claims it
 * again. */
export const SESSION_OWNERS_MAX_RECORDS = 5000;

// Test-only override for the cap (a test cannot claim 5000 sessions
// and wait out 5000 whole-file rewrites). Production never calls this.
let maxRecordsOverride: number | null = null;
/** Test-only: fix the registry cap, or null to restore the default. */
export function setSessionOwnersMaxRecordsForTests(n: number | null): void {
  maxRecordsOverride = n;
}

/** Test-only: how many records the registry currently holds. */
export function sessionOwnerRecordCount(): number {
  return Object.keys(loadOwners()).length;
}

/** Evict records down to `maxRecords` (default SESSION_OWNERS_MAX_
 * RECORDS), oldest first, among records whose session has no stored
 * data left. `exemptId` (the session a claim just inserted) is never
 * evicted by its own claim's prune. Returns how many were evicted.
 * Called on every claim; the file is rewritten only when something
 * was evicted. S07-M2: the old Pass 2 evicted oldest overall
 * INCLUDING sessions with stored data — and its comment claimed the
 * record "is re-created by first-use claim", which is false for
 * exactly those sessions (claimSession refuses sessions with stored
 * data), so each eviction permanently transferred the session to the
 * legacy owner; and at the cap with every record holding data, Pass 1
 * evicted the just-claimed record itself, silently voiding the claim.
 * Both are gone: only no-data records are evicted, and the cap is
 * soft when every record holds data. */
// Pass2 B01-M3: prune ran on EVERY claim past the cap — ~5,000
// has-data probes (statSync + chats read) synchronously per claim,
// evicting nothing when every record held data. Verdicts are cached
// (has-data 10 min, no-data 60 s) and a prune that evicted nothing
// is not repeated for 30 s unless the registry grew materially.
const pruneVerdictCache = new Map<string, { hasData: boolean; at: number }>();
let lastPruneNoEvict: { at: number; size: number; maxRecords: number } | null = null;

export function pruneSessionOwners(
  maxRecords: number = maxRecordsOverride ?? SESSION_OWNERS_MAX_RECORDS,
  exemptId?: string,
): number {
  const owners = loadOwners();
  const ids = Object.keys(owners);
  if (ids.length <= maxRecords) return 0;
  const nowMs = Date.now();
  if (
    lastPruneNoEvict
    && lastPruneNoEvict.maxRecords === maxRecords
    && nowMs - lastPruneNoEvict.at < 30_000
    && ids.length <= lastPruneNoEvict.size + 16
  ) return 0; // Pass3 C01-M9: exemptId only protects the new record
  // from eviction; it must not disable the no-evict short-circuit on
  // the claim path (the only path that calls prune).
  // R2-P2-S16-M4: one directory read for the whole prune, not one
  // per record (at the 5000 cap the old shape did ~5000 readdirSync
  // calls synchronously on every claim).
  const chatStems = readChatStemSet();
  const withAge = ids
    .map((id) => {
      const cached = pruneVerdictCache.get(id);
      const ttl = cached?.hasData ? 10 * 60_000 : 60_000;
      let hasData: boolean;
      if (cached && nowMs - cached.at < ttl) {
        hasData = cached.hasData;
      } else {
        hasData = sessionHasStoredData(id, chatStems);
        pruneVerdictCache.set(id, { hasData, at: nowMs });
      }
      return { id, createdAt: owners[id].createdAt, hasData };
    })
    .sort((a, b) => a.createdAt - b.createdAt);
  if (pruneVerdictCache.size > SESSION_OWNERS_MAX_RECORDS * 2) pruneVerdictCache.clear();
  // Collect the doomed ids first, then rebuild the registry without
  // them — `delete owners[key]` is banned by lint (no-dynamic-delete),
  // and rebuilding keeps the save a single whole-file write.
  const doomed = new Set<string>();
  let evicted = 0;
  const excess = ids.length - maxRecords;
  // Only records for sessions with no stored data left, oldest first
  // — never the just-claimed id, never a has-data record (see header).
  for (const rec of withAge) {
    if (evicted >= excess) break;
    if (rec.id === exemptId) continue;
    if (!rec.hasData) {
      // Pass3 C01-M9: never evict on a cached no-data verdict alone —
      // the session may have gained data since the probe. Re-probe
      // the selected candidates live (only the excess count).
      const liveHasData = sessionHasStoredData(rec.id, chatStems);
      pruneVerdictCache.set(rec.id, { hasData: liveHasData, at: nowMs });
      if (liveHasData) continue;
      doomed.add(rec.id);
      evicted++;
    }
  }
  // Pass2 B01-M3: the cap was purely soft — a registry where every
  // record holds data grew without bound. Only at >2x the cap, and
  // only records claimed over a year ago, has-data records become
  // evictable (oldest first); the session then reads as legacy-owned
  // (owner pool keeps access, a non-owner pairing loses it — the
  // same trade the pairing registry makes at 180 days).
  if (evicted < excess && ids.length > maxRecords * 2) {
    const yearAgo = nowMs - 365 * 24 * 60 * 60 * 1000;
    for (const rec of withAge) {
      if (evicted >= excess) break;
      if (rec.id === exemptId || doomed.has(rec.id)) continue;
      if (rec.createdAt < yearAgo) {
        doomed.add(rec.id);
        evicted++;
      }
    }
  }
  if (evicted === 0) {
    lastPruneNoEvict = { at: nowMs, size: ids.length, maxRecords };
  } else {
    lastPruneNoEvict = null;
    for (const id of doomed) pruneVerdictCache.delete(id);
  }
  if (evicted > 0) {
    const kept: Record<string, OwnerRecord> = {};
    for (const id of Object.keys(owners)) {
      if (!doomed.has(id)) kept[id] = owners[id];
    }
    ownersCache = kept;
    if (ownersPreHydrate()) {
      for (const id of doomed) ownersDeletedBeforeHydrate.add(id);
    }
    saveOwners();
  }
  return evicted;
}

/** Synchronous registry load: the file is one small JSON object, and
 * the ownership check runs in synchronous route handlers (cancel,
 * handoff, status) that cannot await. Load once per process (plus
 * after a test override), then serve from the cache. */
function loadOwners(): Record<string, OwnerRecord> {
  if (ownersCache) return ownersCache;
  const snapshot = readOwnersFileSnapshot();
  ownersCache = snapshot ? snapshot.owners : {};
  return ownersCache;
}

// Serialised registry writes: two concurrent claims must never
// interleave their read-modify-writes. Claims run on the same thread
// (sync), so a plain write is atomic enough — tmp file + rename, the
// same crash-safe shape as the async version. The write also goes
// through to the durable home (fire-and-forget — the file already
// holds it; callers that must be sure await
// flushSessionOwnersToCloud()).
function saveOwners(writtenIds?: string | string[]): void {
  const snapshot = ownersCache || {};
  ownersWriteSeq += 1;
  if (ownersPreHydrate() && writtenIds !== undefined) {
    for (const id of Array.isArray(writtenIds) ? writtenIds : [writtenIds]) {
      ownersWrittenBeforeHydrate.add(id);
    }
  }
  try { writeOwnersFile(snapshot); } catch (err) { console.error('[session-owners] file write failed; cloud save still queued:', err); }
  // S07-M1: saves are CHAINED through pendingOwnersCloudSave, so a
  // slow earlier save can never complete after a newer one and
  // overwrite it in Firestore (whole-document replace is
  // last-write-wins by completion order) — a claim followed by a
  // newer claim used to be able to lose the newer one after a
  // redeploy.
  queueOwnersCloudSave(snapshot, Date.now());
}

/** S07-M1: append one cloud save to the serial chain. The snapshot is
 * deep-copied at queue time (with its timestamp), so each save writes
 * exactly the state of its own call, in call order. */
const ownersSaver = new CoalescingMirrorSaver<SessionOwnersSnapshot>();
function queueOwnersCloudSave(snapshot: SessionOwnersSnapshot, updatedAtMs: number): void {
  const mirror = ownersMirror; if (!mirror) return;
  ownersSaver.enqueue(mirror, snapshot, updatedAtMs);
}

/** Reset the in-memory registry (tests only — the file is untouched).
 * Also resets the cloud hydrate state, so the next ensure re-runs the
 * cloud-first merge exactly as a fresh process would. */
export function resetSessionOwnershipForTests(): void {
  pruneVerdictCache.clear();
  lastPruneNoEvict = null;
  ownersCache = null;
  ownersHydrated = false;
  ownersHydratePromise = null;
  ownersLastHydrateAttemptMs = 0;
  ownersHydrateCooldownUntilMs = 0;
  ownersWriteSeq = 0;
  clearOwnersPreHydrateIntents();
}

/** R2-P2-S16-M4: the set of session stems that have a chat file,
 * from ONE directory read. Both the full stem (legacy filename,
 * including a legacy id that itself ends in -<12hex>) and the
 * hash-stripped stem (MEM-L2 filename) are added; a false positive
 * only ever makes a session legacy-owned (fail closed). */
function readChatStemSet(): Set<string> {
  const stems = new Set<string>();
  try {
    const names = fs.readdirSync(path.join(process.cwd(), 'data', 'chats'));
    for (const name of names) {
      const m = /^(.+?)(\.memory)?\.json$/.exec(name);
      if (!m) continue;
      stems.add(m[1]);
      const stripped = m[1].replace(/-[0-9a-f]{12}$/, '');
      if (stripped !== m[1]) stems.add(stripped);
    }
  } catch {
    /* no chats dir — no chat data */
  }
  return stems;
}

function sessionHasStoredData(sessionId: string, chatStems?: Set<string>): boolean {
  const raw = sessionId || 'default';
  const safe = safeSessionId(raw);
  const cwd = process.cwd();
  const stems = chatStems ?? readChatStemSet();
  // R2-P1-S16-H1: since MEM-L2 every chat file is hash-suffixed
  // (<safe>-<12hex>.json / .memory.json) — the stem set covers the
  // hash names and the pre-hash legacy names in one read (M4).
  // R2-P3-S16-L8: for an id the sanitiser rewrites, only its exact
  // hash stem counts — the stripped stem is shared with colliding
  // ids, whose chat file must not make this id legacy-owned. (A
  // registry key from pruneSessionOwners is already that exact stem.)
  if (raw !== safe) {
    if (stems.has(sessionRegistryKey(raw))) return true;
  } else if (stems.has(safe)) {
    return true;
  }
  // R2-P3-S19-L5: the project dir is the hash-suffixed stem now; the
  // pre-fix sanitised dir still counts as stored data (legacy-owned,
  // fail closed) so a colliding id cannot claim over it.
  for (const dir of new Set([projectDirStem(sessionId), safe])) {
    try {
      fs.statSync(path.join(cwd, 'projects', dir));
      return true;
    } catch { /* no such dir */ }
    // A01-L5: version snapshots and turn checkpoints are stored
    // data too — a deleted project/chat with versions left must
    // not read as unclaimed and be squatted by a known id.
    for (const rel of [
      path.join('data', 'versions', dir),
      path.join('data', 'turn-checkpoints', `${dir}.json`),
    ]) {
      try {
        fs.statSync(path.join(cwd, rel));
        return true;
      } catch { /* absent */ }
    }
  }
  return false;
}

/**
 * The recorded owner of a session, or 'legacy' when the session has
 * stored data but no record (it predates ownership tracking — it is the
 * owner's), or null when the session is genuinely new (no record, no
 * data). Never throws. Synchronous by design (see loadOwners): route
 * handlers, handoff and status call this inline, without awaiting.
 */
export function getSessionOwner(sessionId: string): string | null {
  return getSessionOwnerWithStems(sessionId, undefined);
}

function getSessionOwnerWithStems(sessionId: string, chatStems: Set<string> | undefined): string | null {
  // R2-P3-S19-L5: registry keys are the hash-suffixed project stem
  // (idempotent, so a dir-segment lookup resolves to the same key),
  // so colliding raw ids hold separate claims. A pre-fix record
  // keyed by the sanitised id is still honoured (fail closed: it
  // may belong to either colliding id, so neither gets a fresh
  // claim over it) — R2-P3-S16-L8's fallback, same shape.
  const key = projectDirStem(sessionId);
  try {
    const owners = loadOwners();
    if (Object.prototype.hasOwnProperty.call(owners, key)) return owners[key].owner;
    const safe = safeSessionId(sessionId);
    if (key !== safe && Object.prototype.hasOwnProperty.call(owners, safe)) return owners[safe].owner;
    if (sessionHasStoredData(sessionId, chatStems)) return LEGACY_OWNER;
    return null;
  } catch {
    return null;
  }
}

/** R2-P3-S16-L1: owners for many session ids from ONE chats-directory
 * read (the chat-image prune groups files by owner; a getSessionOwner
 * per file would re-scan the directory per image). */
export function sessionOwnersForIds(sessionIds: string[]): Map<string, string | null> {
  const chatStems = readChatStemSet();
  const out = new Map<string, string | null>();
  for (const id of sessionIds) out.set(id, getSessionOwnerWithStems(id, chatStems));
  return out;
}

/**
 * Record the owner of a session that has none. A no-op when the session
 * is already recorded (first claim wins — a later caller can never steal
 * a session by re-claiming it). Sessions with stored data but no record
 * are legacy-owned (see getSessionOwner) and are NOT claimed here.
 */
export function claimSession(sessionId: string, ownerKey: string): boolean {
  // R2-P3-S19-L5: key by the hash-suffixed stem (see
  // getSessionOwnerWithStems).
  const id = projectDirStem(sessionId);
  const owners = loadOwners();
  // R2-P3-S16-M1: owner keys claim into the shared legacy pool.
  const claimOwner = normalisedClaimOwner(ownerKey);
  // R2-P2-S16-M3: report whether the caller now holds the claim —
  // import paths used to ignore a refused claim and write into a
  // session recorded to another pairing.
  if (Object.prototype.hasOwnProperty.call(owners, id)) {
    return ownerMatches(owners[id].owner, claimOwner);
  }
  // R2-P3-S16-L8: a pre-fix record under the sanitised key. A caller
  // it matches migrates it to the raw-id key (freeing the sanitised
  // key for a colliding id); any other caller is refused, exactly as
  // the shared record refused it before (R2-P3-S19-L5 fail-closed).
  const safe = safeSessionId(sessionId);
  if (id !== safe && Object.prototype.hasOwnProperty.call(owners, safe)) {
    if (!ownerMatches(owners[safe].owner, claimOwner)) return false;
    const kept: Record<string, OwnerRecord> = {};
    for (const key of Object.keys(owners)) {
      if (key !== safe) kept[key] = owners[key];
    }
    kept[id] = {
      owner: claimOwner,
      createdAt: owners[safe].createdAt,
      ...(owners[safe].uid ? { uid: owners[safe].uid } : {}),
    };
    ownersCache = kept;
    ownersDeletedBeforeHydrate.delete(id);
    if (pruneSessionOwners(undefined, id) === 0) saveOwners();
    return true;
  }
  if (sessionHasStoredData(sessionId)) return false; // pre-existing data: legacy-owned
  owners[id] = { owner: claimOwner, createdAt: Date.now() };
  ownersDeletedBeforeHydrate.delete(id);
  // R3 MEMORY L4: keep the registry bounded. pruneSessionOwners saves
  // the file itself when it evicts anything, so the plain save below
  // runs only when nothing was pruned — one whole-file write per claim.
  // S07-M2: the just-claimed id is exempt from its own prune.
  if (pruneSessionOwners(undefined, id) === 0) saveOwners(id);
  else if (ownersPreHydrate()) ownersWrittenBeforeHydrate.add(id);
  return true;
}

/** R2-P2-S19-L3: release a claim this caller made (github_import
 * claimed its import id before cloning; a failed import left an
 * orphan claim pointing at a deleted checkout). Only the recorded
 * owner can release its own claim — never another pairing's. */
export function releaseSessionClaim(sessionId: string, ownerKey: string): void {
  const key = projectDirStem(sessionId);
  const safe = safeSessionId(sessionId);
  try {
    const owners = loadOwners();
    // R2-P3-S16-L8/M1: the record may sit under the raw-id key or the
    // pre-fix sanitised key, recorded to the legacy pool.
    const id = Object.prototype.hasOwnProperty.call(owners, key) ? key : safe;
    if (!Object.prototype.hasOwnProperty.call(owners, id)) return;
    if (!ownerMatches(owners[id].owner, normalisedClaimOwner(ownerKey))) return;
    // Rebuild instead of `delete` (no-dynamic-delete lint).
    const kept: Record<string, OwnerRecord> = {};
    for (const key of Object.keys(owners)) {
      if (key !== id) kept[key] = owners[key];
    }
    ownersCache = kept;
    // R2-P3-S07-H2: tombstone the release until hydrate settles, or
    // the merge adopts the released claim back from the cloud.
    if (ownersPreHydrate()) ownersDeletedBeforeHydrate.add(id);
    ownersWrittenBeforeHydrate.delete(id);
    saveOwners();
  } catch { /* registry failure: leave the claim for prune */ }
}

/**
 * True when the caller may use this session: the session is unclaimed
 * (it is claimed for the caller), or the caller is its owner — an
 * owner pairing may also use legacy-owned sessions (R3 S01 C-1: the
 * owner's pre-Feature-B chats stay reachable after re-pairing, and a
 * cookie-less caller that first-claims an unclaimed id as 'legacy'
 * cannot lock the owner out of it). False when another pairing owns
 * it — the caller must get a 403. Never throws (a registry failure
 * fails closed: false). Synchronous by design.
 */
export function ensureSessionAccess(
  sessionId: string,
  pairingId: string | null | undefined,
): boolean {
  const caller = ownerKeyForPairing(pairingId);
  try {
    const owner = getSessionOwner(sessionId);
    if (owner === null) {
      // Honour a refused claim (data/record appeared between the two
      // checks): access then depends on who actually holds it.
      if (claimSession(sessionId, caller)) return true;
      return ownerMatches(getSessionOwner(sessionId) ?? LEGACY_OWNER, caller);
    }
    return ownerMatches(owner, caller);
  } catch {
    return false;
  }
}

/** Pass1 A08-08: access check WITHOUT first-use claim — voice/speak
 * binding must not let a caller squat arbitrary conversation ids.
 * True only when a record exists and the caller matches it. */
export function hasSessionAccessNoClaim(
  sessionId: string,
  pairingId: string | null | undefined,
): boolean {
  const caller = ownerKeyForPairing(pairingId);
  try {
    const owner = getSessionOwner(sessionId);
    if (owner === null) return false;
    return ownerMatches(owner, caller);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Uid recovery (2026-12-14 live bug): ownership was pairing-cookie-only,
// so a changed/absent pairing orphaned the signed-in owner's own chats
// ("This chat belongs to another browser." on his own "Hi"). A session
// now also binds the verified Firebase uid of its owner; the same uid
// on a new pairing recovers it. Adoption is proof-gated — see
// canAdoptSessionForUid — so a genuinely foreign pairing stays denied.
// ---------------------------------------------------------------------------

/** The registry key + record for a session (raw-id key, or the pre-fix
 * sanitised key), or null when no record exists. */
function findOwnerRecord(sessionId: string): { key: string; record: OwnerRecord } | null {
  const owners = loadOwners();
  const key = projectDirStem(sessionId);
  if (Object.prototype.hasOwnProperty.call(owners, key)) return { key, record: owners[key] };
  const safe = safeSessionId(sessionId);
  if (key !== safe && Object.prototype.hasOwnProperty.call(owners, safe)) {
    return { key: safe, record: owners[safe] };
  }
  return null;
}

function validUid(uid: string | null | undefined): uid is string {
  return typeof uid === 'string' && uid !== '' && uid.length <= 256;
}

/** The verified uid bound to this session, or null (unbound / unknown). */
export function getSessionOwnerUid(sessionId: string): string | null {
  try {
    const found = findOwnerRecord(sessionId);
    return found && validUid(found.record.uid) ? found.record.uid : null;
  } catch {
    return null;
  }
}

/**
 * Bind a server-verified uid to a session the caller already owns by
 * pairing (called after ensureSessionAccess passes on a signed-in
 * turn). Never overwrites a different bound uid, never binds a
 * session the caller does not own. A legacy-owned session with stored
 * data but no record gains a legacy record carrying the uid (the
 * owner pool is unchanged). Returns whether the binding now holds.
 */
export function bindSessionUid(
  sessionId: string,
  ownerKey: string,
  uid: string,
  opts?: { isAdmin?: boolean; slotUid?: string | null },
): boolean {
  if (!validUid(uid)) return false;
  // Pass3 C01-M5: a presented Bearer whose uid differs from the
  // identity stored in the recorded owner's slot must not stamp its
  // uid onto the chat (later adoption by the wrong account, real
  // owner blocked). Callers pass the recorded owner's slot uid.
  if (opts?.slotUid && opts.slotUid !== uid) return false;
  try {
    const caller = ownerKeyForPairing(ownerKey);
    const found = findOwnerRecord(sessionId);
    // A legacy-pool chat binds only a verified admin uid: a non-admin
    // account that happens to use the owner's browser must not stamp
    // its uid over the owner's pool and later block admin recovery
    // (recordedUid mismatch denies adoption). Pairing-owned chats
    // bind their own user's uid, admin or not.
    const recordedOwner = found ? found.record.owner : getSessionOwner(sessionId);
    if (recordedOwner !== null && isOwnerKey(recordedOwner) && opts?.isAdmin !== true) {
      return false;
    }
    if (!found) {
      // No record: only a legacy-owned (stored-data) session may gain
      // one here, and only for a caller who already matches legacy.
      if (getSessionOwner(sessionId) !== LEGACY_OWNER) return false;
      if (!ownerMatches(LEGACY_OWNER, caller)) return false;
      const owners = loadOwners();
      const id = projectDirStem(sessionId);
      owners[id] = { owner: LEGACY_OWNER, createdAt: Date.now(), uid };
      ownersDeletedBeforeHydrate.delete(id);
      saveOwners(id);
      return true;
    }
    if (!ownerMatches(found.record.owner, caller)) return false;
    if (found.record.uid) return found.record.uid === uid;
    found.record.uid = uid;
    saveOwners(found.key);
    return true;
  } catch {
    return false;
  }
}

export interface SessionUidAdoptionProof {
  /** The caller's server-verified Firebase uid (never client-supplied). */
  callerUid: string | null;
  /** The caller verified as a site admin (roleForEmail on a verified
   * token / stored identity). */
  isAdmin: boolean;
  /** Uid stored in the recorded owner's identity slot (the old
   * pairing's slot, or the legacy slot for legacy-owned sessions),
   * read server-side; null when that slot is empty/unreadable. */
  ownerSlotUid: string | null;
}

/**
 * Pure adoption decision. True only with proof the session is the
 * caller's own:
 *  - the session is already bound to the caller's uid, or
 *  - the recorded owner's identity slot holds the caller's uid
 *    (pre-binding chats: the old pairing signed in as this account), or
 *  - the caller is a verified admin and the session sits in the
 *    legacy owner pool (the site owner's own pre-pairing chats).
 * A session bound to a DIFFERENT uid is never adopted, admin or not —
 * another user's chat stays theirs. No uid, no adoption.
 */
export function canAdoptSessionForUid(input: {
  recordedOwner: string | null;
  recordedUid: string | null;
} & SessionUidAdoptionProof): boolean {
  const { recordedOwner, recordedUid, callerUid, isAdmin, ownerSlotUid } = input;
  if (!validUid(callerUid) || recordedOwner === null) return false;
  if (recordedUid) return recordedUid === callerUid;
  if (ownerSlotUid && ownerSlotUid === callerUid) return true;
  return isAdmin && isOwnerKey(recordedOwner);
}

/**
 * Transfer a session to the caller's pairing under a verified-uid
 * proof (canAdoptSessionForUid is re-checked here against the live
 * record, so a route cannot adopt proof-less by forgetting the
 * decision call). The uid binding is stamped either way, so the next
 * pairing change recovers by rule 1 alone. Returns whether the
 * caller now owns the session.
 */
export function adoptSessionForUid(
  sessionId: string,
  callerOwnerKey: string,
  proof: SessionUidAdoptionProof,
): boolean {
  try {
    const recordedOwner = getSessionOwner(sessionId);
    if (!canAdoptSessionForUid({
      recordedOwner,
      recordedUid: getSessionOwnerUid(sessionId),
      ...proof,
    })) return false;
    const caller = normalisedClaimOwner(ownerKeyForPairing(callerOwnerKey));
    const owners = loadOwners();
    const id = projectDirStem(sessionId);
    const found = findOwnerRecord(sessionId);
    const createdAt = found ? found.record.createdAt : Date.now();
    if (found && found.key !== id) {
      // Migrate a pre-fix sanitised-key record to the raw-id key.
      const kept: Record<string, OwnerRecord> = {};
      for (const key of Object.keys(owners)) {
        if (key !== found.key) kept[key] = owners[key];
      }
      ownersCache = kept;
    }
    (ownersCache ?? owners)[id] = { owner: caller, createdAt, uid: proof.callerUid as string };
    ownersDeletedBeforeHydrate.delete(id);
    saveOwners(id);
    return ensureSessionAccess(sessionId, callerOwnerKey);
  } catch {
    return false;
  }
}

/**
 * Filter a list of session ids down to the ones the caller owns. Used by
 * list endpoints (GET /api/chats, /api/projects, handoff) so a pairing
 * never even learns another pairing's session ids. Synchronous by design.
 */
export function filterOwnedSessionIds(
  sessionIds: string[],
  pairingId: string | null | undefined,
): string[] {
  const caller = ownerKeyForPairing(pairingId);
  const out: string[] = [];
  // R2-P2-S16-M4: one chats-directory read for the whole list.
  const chatStems = readChatStemSet();
  for (const id of sessionIds) {
    const owner = getSessionOwnerWithStems(id, chatStems);
    if (owner === null) {
      // Unclaimed: listed for the legacy caller only (first use claims
      // it — see ensureSessionAccess). An owner pairing reaches an
      // unclaimed id through access, not listing.
      if (caller === LEGACY_OWNER) out.push(id);
    } else if (ownerMatches(owner, caller)) {
      out.push(id);
    }
  }
  return out;
}

/** R3 S01 M-1 (2026-12-02), tightened by similar-bugs M3: true when the
 * workspace-relative `rel` path lives under a session project the
 * `ownerKey` may see. Repo-source paths (src/, server/, …) are
 * OWNER-ONLY (legacy or a recorded owner pairing) — the old rule
 * returned true for every non-projects/ path, so a non-owner pairing
 * received the full diff/status of the site's own in-progress edits. A
 * non-owner pairing sees only its own projects/<session>/ paths. The
 * legacy owner sees everything. */
export function isGitPathVisibleToOwner(rel: string, ownerKey: string): boolean {
  if (isOwnerKey(ownerKey)) return true;
  const m = (rel || '').replace(/\\/g, '/').match(/^projects\/([^/]+)(?:\/|$)/);
  if (!m) return false;
  return (getSessionOwner(m[1]) ?? LEGACY_OWNER) === ownerKey;
}

/** R3 S01 M-1: filter `git status -s` output to the caller's own paths.
 * `git status` is repo-wide, so an unfiltered call enumerates every other
 * pairing's session ids (from `?? projects/<session>/…` lines) and their
 * changed files. Lines under a foreign session project are dropped;
 * repo-source lines are owner-only (similar-bugs M3) and the caller's own
 * session lines are kept. The owner (legacy or an owner pairing) sees
 * the full output. */
export function filterGitStatusForOwner(status: string, ownerKey: string): string {
  if (isOwnerKey(ownerKey)) return status;
  const kept: string[] = [];
  for (const line of (status || '').split('\n')) {
    if (!line.trim()) continue;
    // Porcelain format: `XY <path>` or `XY <orig> -> <new>` for renames.
    const body = line.length > 3 ? line.slice(3) : line;
    const arrow = body.indexOf(' -> ');
    const paths = arrow >= 0 ? [body.slice(0, arrow), body.slice(arrow + 4)] : [body];
    if (paths.some((p) => !isGitPathVisibleToOwner(p.trim().replace(/^"|"$/g, ''), ownerKey))) continue;
    // Fallback: the caller may have trimmed the whole output first, which
    // corrupts the first line's `XY ` prefix (slice(3) then eats a path
    // character) — so also drop any line that MENTIONS a foreign session
    // path anywhere (rename targets, quoted paths, trimmed first lines).
    const mention = /^(?:.*[\s"'])?projects\/([^/\s"']+)/.exec(line);
    if (mention && (getSessionOwner(mention[1]) ?? LEGACY_OWNER) !== ownerKey) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

/** R3 S01 M-1: filter `git diff` output to the caller's own paths. An
 * unfiltered diff returns the full content diff of every tracked file
 * changed repo-wide, including another pairing's committed project files.
 * The output is split into per-file sections on `diff --git` / `diff
 * --cc` headers and sections for foreign session projects are dropped;
 * repo-source sections are owner-only (similar-bugs M3). Sections whose
 * header cannot be parsed are dropped too (fail closed). The owner
 * (legacy or an owner pairing) sees the full output. */
export function filterGitDiffForOwner(diff: string, ownerKey: string): string {
  if (isOwnerKey(ownerKey)) return diff;
  const text = diff || '';
  const headerRe = /^diff --(?:git|cc) /;
  const lines = text.split('\n');
  const kept: string[] = [];
  let section: string[] = [];
  let sectionPaths: string[] | null = null;
  let sectionKnown = false;
  const flush = (): void => {
    if (section.length === 0) return;
    // S07-L2: a section is kept only when EVERY path it touches is
    // visible to the caller — for a rename that is both the old and
    // the new path, so a foreign file renamed into an owned path can
    // no longer leak its old content through the new path.
    if (sectionKnown && sectionPaths !== null && sectionPaths.every((p) => isGitPathVisibleToOwner(p, ownerKey))) {
      kept.push(...section);
    }
    section = [];
    sectionPaths = null;
    sectionKnown = false;
  };
  for (const line of lines) {
    if (headerRe.test(line)) {
      flush();
      sectionKnown = true;
      sectionPaths = gitDiffSectionPaths(line);
    }
    section.push(line);
  }
  flush();
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Workspace-relative paths of one `git diff` section header, or null
 * when the header does not parse (caller drops the section). Handles
 * `diff --git a/<path> b/<path>` (a/ or b/ may be /dev/null) and
 * `diff --cc <path>`, with git's C-style quoting of paths with spaces.
 * S07-L2: for a rename BOTH sides are returned — the old path and the
 * new path — so the caller can require both to be visible; the old
 * code returned the new path only, leaking a foreign file's content
 * across a rename into an owned path. */
function gitDiffSectionPaths(header: string): string[] | null {
  const unquote = (s: string): string => {
    const t = s.trim();
    if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
      try { return JSON.parse(t) as string; } catch { return t.slice(1, -1); }
    }
    return t;
  };
  const strip = (p: string): string | null => {
    const stripped = p.replace(/^[ab]\//, '');
    return stripped === 'dev/null' || stripped === '' ? null : stripped;
  };
  const git = header.match(/^diff --git\s+(\S+)\s+(\S+)\s*$/);
  if (git) {
    const a = strip(unquote(git[1]));
    const b = strip(unquote(git[2]));
    const paths = [a, b].filter((p): p is string => p !== null);
    return paths.length > 0 ? paths : null;
  }
  // Pass3 C05-L1: spaced paths — git quotes them C-style
  // (diff --git "a/my file" "b/my file") or, with core.quotePath
  // off, leaves them bare (diff --git a/my file b/my file).
  // Parse both; anything unparseable still fails closed (null).
  const quoted = header.match(/^diff --git\s+("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*")\s*$/);
  if (quoted) {
    const a = strip(unquote(quoted[1]));
    const b = strip(unquote(quoted[2]));
    const paths = [a, b].filter((p): p is string => p !== null);
    return paths.length > 0 ? paths : null;
  }
  const spaced = header.match(/^diff --git\s+a\/(.+)\s+b\/(.+)$/);
  if (spaced && spaced[1] === spaced[2]) {
    // Same path both sides (ordinary modify): unambiguous split.
    const p = strip(`a/${spaced[1]}`);
    return p === null ? null : [p];
  }
  const cc = header.match(/^diff --cc\s+(.+)$/);
  if (cc) {
    const p = unquote(cc[1]);
    return p === '' ? null : [p];
  }
  return null;
}

// ---------------------------------------------------------------------------
// (Live browser sessions: see the header note — browserWorker.ts owns
// the live map. Nothing below this line used to live here; the dead
// recordLiveSessionOwner / liveSessionOwner / checkLiveSessionAccess /
// liveSessionCountFor / liveSessionCapFor / releaseLiveSession functions
// and LIVE_SESSIONS_* caps were deleted in R2, S03 L1.)
// ---------------------------------------------------------------------------
