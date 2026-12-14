// Pairing registry — server-side record of paired browsers (S18-M4,
// R1). Before this, a pairing id was minted on demand, kept forever,
// with no record anywhere: "unpair" deleted nothing server-side, an
// unpaired browser's id still selected its GitHub slot / memory file /
// session ownership, and the owner had no way to list or revoke a
// pairing.
//
// Registry file: data/pairings.json — { [pairingId]: { createdAt,
// lastSeenAt, revokedAt?, isOwner? } }. The pairing id is a slot
// selector, not a credential (every route still needs the server
// token), so the registry itself holds no secrets. Sync fs, same shape
// as sessionOwnership.ts: the checks run in synchronous route handlers.
//
// R4 S03-H2: this registry is durable now too — one Firestore
// document (nexus_users/{uid}/serverState/pairings, see
// durableRegistries.ts) is the home and data/pairings.json is the
// offline fallback / local mirror (cloud-first merge; a stale file
// never overrides a Firestore record). Boot hydrates it before
// listen(); saves write through to both. When Firestore is
// unconfigured the file behaviour is exactly as before. Without this
// move the cookie claim could not be trusted across redeploys on its
// own: a claim keyed by pairing id is only as durable as the pairing
// registry that defines which id is the owner.
//
// OWNER (R3 S01 C-1/M-6): "legacy owner" used to mean "no pairing
// cookie" — any paired caller became the owner by dropping the cookie,
// bypassing every owner-only gate and revocation itself. Owner powers
// are now bound to a server-side record instead: the `isOwner` flag on
// a pairing record. The FIRST pairing ever registered becomes the
// owner (first-pair-wins — the owner is the one who holds the server
// token and pairs first); the owner can adopt further pairings
// (their own second browser/phone) via adoptOwnerPairing, and
// revoking an owner pairing clears its owner flag. A request with no
// pairing cookie is never the owner. A genuinely legacy (pre-Feature-B)
// browser re-pairs once through POST /api/auth/pair and its fresh id
// is registered — if no owner exists yet it becomes the owner.
//
// Enforcement lives in server.ts: the /api middleware after
// the /api revocation middleware 403s a revoked pairing id (except /api/auth/*, so
// a revoked browser can still re-pair and get a fresh id). The WS
// upgrades (voice live, screencast) also check revocation and refuse
// revoked pairings (R2 L-4); revoking closes the pairing's open voice
// and screencast sessions (server.ts revoke handler).

import fs from 'fs';
import path from 'path';
import { CoalescingMirrorSaver, type CloudMirror, type MirrorFlushStatus } from './cloudMirror.ts';
import { atomicWriteFileSync, preserveCorruptFile, readFileSyncCapped } from './atomicFile.ts';

export interface PairingRecord {
  createdAt: number;
  lastSeenAt: number;
  revokedAt?: number;
  /** R3 S01 C-1: this pairing holds owner powers (see the header note).
   * First-pair-wins at registration; the owner may adopt more. */
  isOwner?: boolean;
  /** R2-P2-S06-L1: this pairing held owner powers and relinquished
   * them on Google disconnect / non-admin account switch. The
   * marker grants nothing by itself — it only lets a later VERIFIED
   * ADMIN sign-in on this same pairing reclaim ownership even when
   * another owner pairing exists (the adopted-second-browser case). */
  ownerRelinquished?: boolean;
}

/** The registry payload as stored in Firestore / the file. */
export type PairingRegistrySnapshot = Record<string, PairingRecord>;

let registryFileOverride: string | null = null;
/** Test-only override for the registry file. Production never sets it. */
export function setPairingRegistryFileForTests(filePath: string | null): void {
  registryFileOverride = filePath;
  registryCache = null;
  registryHydrated = false;
  registryHydratePromise = null;
  registryLastHydrateAttemptMs = 0;
  registryHydrateCooldownUntilMs = 0;
  registryWriteSeq = 0;
  clearPreHydrateIntents();
}

function registryFilePath(): string {
  return registryFileOverride || path.join(path.resolve(process.cwd(), 'data'), 'pairings.json');
}

let registryCache: Record<string, PairingRecord> | null = null;

// --- Durable home (R4 S03-H2): Firestore mirror + hydrate. ---------
// Same tri-state as the cookie claims (see browserWorker.ts).
let registryMirror: CloudMirror<PairingRegistrySnapshot> | null | undefined = undefined;
let registryHydrated = false;
let registryHydratePromise: Promise<{ settled: boolean; fromCloud: boolean }> | null = null;
let registryLastHydrateAttemptMs = 0;
/** S07-H1: counts local registry writes (register/revoke/remove).
 * A hydrate that started before a write landed must never clobber
 * that write with a stale whole-document cloud snapshot — see
 * hydratePairingRegistryFromCloud. */
let registryWriteSeq = 0;
/** R2-P2-S07-H2: ids deleted (removePairing / cap prune) while the
 * registry was not yet hydrated. The write-during-hydrate merge adopts
 * cloud-only ids, which would resurrect a record deleted in that
 * window; the merge skips tombstoned ids and the post-merge push then
 * makes the deletion durable in the cloud too. Cleared once a hydrate
 * settles (after that, deletions save through the open gate). */
const registryDeletedBeforeHydrate = new Set<string>();
/** R2-P3-S07-H2: ids written locally while the registry was not yet
 * hydrated. Such a write was made without knowledge of the cloud
 * record for the same id, so at merge time it is RECONCILED with
 * that record (revocation wins, owner flags union minus the intents
 * below) instead of overwriting it — the old merge let any
 * absence-dependent write (a revoked browser re-registering, a
 * non-admin sign-in over the owner record) erase the cloud truth
 * and then pushed the erasure. Ids NOT written in the window take
 * the cloud record outright (cloud-first). Cleared once a hydrate
 * settles. */
const registryWrittenBeforeHydrate = new Set<string>();
/** R2-P3-S07-H2: ids that claimed isOwner in the window purely
 * because no live owner was LOCALLY known (first-pair-wins on an
 * unhydrated registry). If the cloud record shows a live owner
 * elsewhere, the claim yields at merge. A reclaim via the
 * ownerRelinquished marker is informed, not absence-based, and is
 * not recorded here. */
const registryOwnerClaimBeforeHydrate = new Set<string>();
/** R2-P3-S07-H2: ids whose owner powers were relinquished in the
 * window (Google disconnect / non-admin sign-in), including ids
 * known only to the cloud record. Applied at merge so the union of
 * owner flags cannot resurrect relinquished powers. */
const registryRelinquishBeforeHydrate = new Set<string>();

function clearPreHydrateIntents(): void {
  registryDeletedBeforeHydrate.clear();
  registryWrittenBeforeHydrate.clear();
  registryOwnerClaimBeforeHydrate.clear();
  registryRelinquishBeforeHydrate.clear();
}

/** True while local writes are still uninformed by the cloud record. */
function registryPreHydrate(): boolean {
  return !registryHydrated && !!registryMirror;
}
/** R2-P2-S07-M1: after an ensure*Ready await times out, later calls
 * serve file-only until this instant instead of re-awaiting the same
 * hung hydrate for another full timeout on every request. The hydrate
 * keeps running; when it settles, registryHydrated flips and the
 * cooldown no longer matters. */
let registryHydrateCooldownUntilMs = 0;
/** R2-P3-S07-H3: fired once when a hydrate first settles. */
const registryHydratedListeners: Array<() => void> = [];
/** Register a callback for the first settled hydrate (server.ts
 * cancels in-window work of pairings the cloud record revokes). */
export function onPairingRegistryHydrated(cb: () => void): void {
  registryHydratedListeners.push(cb);
}
/** R2-P3-S07-L2: pairing ids still referenced by session-owner / job
 * / cookie-claim / live-session state. Wired by server.ts (those
 * registries import this one, so the provider is injected, not
 * imported). The cap prune never evicts a referenced id. */
let pairingReferenceProvider: (() => Set<string>) | null = null;
export function setPairingReferenceProvider(provider: (() => Set<string>) | null): void {
  pairingReferenceProvider = provider;
}
/** S07-H1: an unsettled hydrate attempt (neither side had a record)
 * retries after this, not after a minute — the old 60 s throttle let
 * ensure*Ready return "ready" for a full minute without having
 * ensured anything. */
const REGISTRY_HYDRATE_RETRY_MS = 5_000;
/** R2-P1-S07-M2: bound on awaiting the in-flight hydrate in
 * ensurePairingRegistryReady — same 10 s shape as the flush race, so
 * a hung Firestore load stalls a first-touch request for at most
 * this long instead of indefinitely. */
const REGISTRY_HYDRATE_TIMEOUT_MS = 10_000;
/** R2-P2-S07-M1: file-only cooldown after a hydrate-await timeout. */
const REGISTRY_HYDRATE_COOLDOWN_MS = 60_000;
/** R2-P2-S07-L3: a re-registration that changes nothing but lastSeenAt
 * inside this window updates the in-memory record only — no whole-file
 * rewrite and no whole-document cloud save on every sign-in. */
const REGISTRY_LAST_SEEN_SAVE_MS = 60 * 60 * 1000;
/** R2-P2-S07-L3: soft cap on registry records (same shape as the
 * session-owners cap). Past it, the oldest long-dead non-owner,
 * non-revoked records are pruned on registration; owner and revoked
 * records are never pruned (revocation must stay recorded), so the cap
 * is soft when only those remain. Without a bound the whole-document
 * cloud save eventually hits Firestore's 1 MiB document limit and
 * revocations silently stop being durable. */
export const PAIRING_REGISTRY_MAX_RECORDS = 5000;
let maxRecordsOverride: number | null = null;
/** Test-only: fix the registry cap, or null to restore the default. */
export function setPairingRegistryMaxRecordsForTests(n: number | null): void {
  maxRecordsOverride = n;
}

/** Install the cloud mirror (production: initDurableRegistries at
 * boot; tests: an in-memory fake). Pass null for explicit no-cloud. */
export function setPairingRegistryMirror(mirror: CloudMirror<PairingRegistrySnapshot> | null): void {
  registryMirror = mirror;
  registryHydrated = false;
  registryHydratePromise = null;
  registryLastHydrateAttemptMs = 0;
  registryHydrateCooldownUntilMs = 0;
  registryWriteSeq = 0;
  clearPreHydrateIntents();
}
/** Test-only alias with the ForTests naming used by the other setters. */
export function setPairingRegistryMirrorForTests(mirror: CloudMirror<PairingRegistrySnapshot> | null): void {
  setPairingRegistryMirror(mirror);
}

/** Parse the registry file (no cache): the snapshot plus its mtime,
 * or null when there is no file / it is unreadable. */
function readRegistryFileSnapshot(): { registry: PairingRegistrySnapshot; mtimeMs: number } | null {
  const file = registryFilePath();
  try {
    const parsed: unknown = JSON.parse(readFileSyncCapped(file));
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      /* keep 0 */
    }
    const out: PairingRegistrySnapshot = {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (v && typeof v === 'object' && typeof (v as Record<string, unknown>).createdAt === 'number') {
          const rec: PairingRecord = {
            createdAt: (v as Record<string, unknown>).createdAt as number,
            lastSeenAt: typeof (v as Record<string, unknown>).lastSeenAt === 'number'
              ? (v as Record<string, unknown>).lastSeenAt as number
              : (v as Record<string, unknown>).createdAt as number,
          };
          if (typeof (v as Record<string, unknown>).revokedAt === 'number') {
            rec.revokedAt = (v as Record<string, unknown>).revokedAt as number;
          }
          if ((v as Record<string, unknown>).isOwner === true) {
            rec.isOwner = true;
          }
          if ((v as Record<string, unknown>).ownerRelinquished === true) {
            rec.ownerRelinquished = true;
          }
          out[k] = rec;
        }
      }
    }
    return { registry: out, mtimeMs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') { preserveCorruptFile(file); console.error('[registry] corrupt registry file preserved:', err); }
    return null;
  }
}

/** File write only (atomic tmp-file + rename). */
function writeRegistryFile(snapshot: PairingRegistrySnapshot): void {
  const file = registryFilePath();
  atomicWriteFileSync(file, JSON.stringify(snapshot, null, 2));
}

/** Hydrate the registry from the cloud mirror (merge rule: the cloud
 * record wins when it is at least as new as the file; a strictly
 * newer file is pushed UP to the cloud at once). Returns true when
 * the merge decision is final; false when neither side had a record
 * (retry later). Never throws. Returns whether the merge settled and
 * whether a cloud record supplied the registry.
 *
 * S07-H1: concurrent hydrates share one in-flight attempt (boot and a
 * first request no longer race two whole-document overwrites), and a
 * hydrate that finds local writes landed while the cloud read was in
 * flight MERGES instead of overwriting: the live cache (which holds
 * the in-boot writes) wins for ids present locally, cloud-only ids
 * are adopted, and the merged state is pushed up. A slow boot hydrate
 * can therefore no longer hand owner powers to a stranger (a
 * first-pair-wins registration in the window stays recorded) nor
 * clobber a claim written in the window. */
export function hydratePairingRegistryFromCloud(): Promise<{ settled: boolean; fromCloud: boolean }> {
  if (registryHydratePromise) return registryHydratePromise;
  const attempt = runPairingRegistryHydrate()
    .catch(() => ({ settled: false, fromCloud: false }));
  registryHydratePromise = attempt;
  const mirrorAtStart = registryMirror;
  void attempt.then((result) => {
    if (registryHydratePromise === attempt) registryHydratePromise = null;
    // A mirror swapped mid-flight (tests / re-init) must not let the
    // stale attempt mark the NEW registry hydrated/known.
    if (registryMirror !== mirrorAtStart) return;
    // A settled attempt — including one boot started directly, not via
    // ensurePairingRegistryReady — marks the registry ready, so the
    // first request does not re-read the cloud for nothing.
    if (result.settled) {
      const wasHydrated = registryHydrated;
      registryHydrated = true;
      // R2-P2-S07-H2: the merge consumed the deletion tombstones (or
      // the cloud/file winner already reflects the deletions).
      // R2-P3-S07-H2: same for the written/claim/relinquish intents.
      clearPreHydrateIntents();
      // R2-P3-S07-H3: work started in the hydrate window under a
      // pairing the cloud record says is revoked must stop now that
      // the revocation is known (server.ts wires the canceller).
      if (!wasHydrated) {
        for (const cb of registryHydratedListeners) {
          try { cb(); } catch { /* a listener must not break the hydrate */ }
        }
      }
    }
    // An unsettled attempt (neither side had a record) may retry
    // after REGISTRY_HYDRATE_RETRY_MS — including one boot started,
    // so a down Firestore is not re-read on every request.
    if (!result.settled) registryLastHydrateAttemptMs = Date.now();
  });
  return attempt;
}

async function runPairingRegistryHydrate(): Promise<{ settled: boolean; fromCloud: boolean }> {
  const mirror = registryMirror;
  if (!mirror) {
    loadRegistry();
    return { settled: true, fromCloud: false };
  }
  // S07-H1: snapshot the write counter before the (slow) cloud read.
  const writeSeqAtStart = registryWriteSeq;
  const file = readRegistryFileSnapshot();
  let cloud: { updatedAtMs: number; data: PairingRegistrySnapshot } | null = null;
  let loadFailed = false;
  let loadOutcome: string | null = null;
  try {
    if (mirror.loadWithOutcome) { const r = await mirror.loadWithOutcome(); cloud = r.record; loadOutcome = r.outcome; }
    else { cloud = await mirror.load(); loadOutcome = mirror.lastLoadOutcome?.() ?? null; }
  } catch {
    // R2-P3-S07-H2/H3 root: a FAILED load is not an empty registry.
    // The old shape folded both into `cloud = null`, then settled on
    // the file (pushing it over a cloud record never read) or on
    // empty — and background work proceeded against that guess.
    // Stay unsettled: the intents below survive for the retry, the
    // save gate stays closed, and ensure*Ready keeps its bounded /
    // cooldown behaviour for requests.
    loadFailed = true;
  }
  if (loadFailed || loadOutcome === 'unknown') return { settled: false, fromCloud: false }; // A20-H1 unknown != empty
  const hasPreHydrateIntents = registryWrittenBeforeHydrate.size > 0
    || registryDeletedBeforeHydrate.size > 0
    || registryRelinquishBeforeHydrate.size > 0;
  if (registryWriteSeq !== writeSeqAtStart || hasPreHydrateIntents) {
    // Local writes landed before/during the cloud read (the intents
    // cover writes made while no hydrate was even in flight — the
    // cooldown window). Never overwrite them with the snapshot, and
    // never let them overwrite it either (R2-P3-S07-H2): per id,
    //   - deleted in the window: stays deleted, except a cloud
    //     REVOKED record is kept (revocation must stay recorded);
    //   - written in the window: reconciled — revocation on either
    //     side wins, owner flags union, an absence-based owner claim
    //     yields to a live cloud owner, a relinquish intent strips;
    //   - untouched: the cloud record wins (cloud-first);
    //   - cloud-only: adopted (relinquish intent applied).
    const live = loadRegistry();
    const cloudData = cloud?.data ?? {};
    const cloudHasLiveOwner = Object.values(cloudData).some((r) => r.isOwner === true && !r.revokedAt);
    for (const [id, cloudRec] of Object.entries(cloudData)) {
      if (registryDeletedBeforeHydrate.has(id)) {
        if (cloudRec.revokedAt) live[id] = cloudRec;
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(live, id)) {
        const adopted = { ...cloudRec };
        if (registryRelinquishBeforeHydrate.has(id) && adopted.isOwner === true && !adopted.revokedAt) {
          delete adopted.isOwner;
          adopted.ownerRelinquished = true;
        }
        live[id] = adopted;
        continue;
      }
      if (!registryWrittenBeforeHydrate.has(id)) {
        live[id] = cloudRec;
        continue;
      }
      const local = live[id];
      const merged: PairingRecord = {
        createdAt: Math.min(local.createdAt, cloudRec.createdAt),
        lastSeenAt: Math.max(local.lastSeenAt, cloudRec.lastSeenAt),
      };
      const revokedAt = cloudRec.revokedAt !== undefined && local.revokedAt !== undefined
        ? Math.min(cloudRec.revokedAt, local.revokedAt)
        : cloudRec.revokedAt ?? local.revokedAt;
      if (revokedAt !== undefined) {
        merged.revokedAt = revokedAt;
      } else if (registryRelinquishBeforeHydrate.has(id)) {
        if (cloudRec.isOwner === true || local.isOwner === true || cloudRec.ownerRelinquished || local.ownerRelinquished) {
          merged.ownerRelinquished = true;
        }
      } else {
        let isOwner = cloudRec.isOwner === true || local.isOwner === true;
        if (isOwner && cloudRec.isOwner !== true
          && registryOwnerClaimBeforeHydrate.has(id) && cloudHasLiveOwner) {
          isOwner = false;
        }
        if (isOwner) merged.isOwner = true;
        else if (cloudRec.ownerRelinquished || local.ownerRelinquished) merged.ownerRelinquished = true;
      }
      live[id] = merged;
    }
    try {
      writeRegistryFile(live);
    } catch {
      /* S07-L1: a failed file write must not break the hydrate */
    }
    // R2-P2-S07-H2: re-queue ONE save of the post-merge state — the
    // in-window writes' own saves were dropped by the save gate.
    // The load succeeded (a failure returned above), so the merged
    // state is a superset of everything the cloud held, deletions
    // and revocations included; pushing it cannot wipe unseen
    // records. This also covers a genuinely empty cloud document.
    queueRegistryCloudSave(live, Date.now());
    return { settled: true, fromCloud: cloud !== null };
  }
  if (cloud && (!file || cloud.updatedAtMs >= file.mtimeMs)) {
    registryCache = cloud.data;
    try {
      writeRegistryFile(cloud.data);
    } catch {
      /* S07-L1: "Never throws" — a disk failure here used to escape */
    }
    return { settled: true, fromCloud: true };
  }
  if (file) {
    registryCache = file.registry;
    // S07-M1: push the newer file up through the serial save chain,
    // not a direct mirror.save — a direct write could complete after
    // a newer chained save and regress the cloud document. Safe
    // here: the load succeeded, so the cloud state is known older.
    queueRegistryCloudSave(file.registry, file.mtimeMs);
    return { settled: true, fromCloud: false };
  }
  // No cloud document and no file, and the load SUCCEEDED: the
  // registry is genuinely empty. Settling matters — background work
  // waiting on the hydrate (R2-P3-S07-H3) must not block forever on
  // a first boot. (A failed load returned unsettled above.)
  registryCache = {};
  // R2-P3-S06-M1 + S07-H3: neither side had a record. A transport
  // failure never reaches here (load() throws, handled above as
  // unsettled), so a resolved null is KNOWN-empty — fresh registry,
  // sign-in/owner claim and background work may proceed — UNLESS
  // the mirror reports the outcome 'unknown' (the cloud document
  // exists but its shape failed validation: an unseen record may
  // hold a revocation, so stay unsettled and retry).
  if (mirror.lastLoadOutcome?.() === 'unknown') {
    return { settled: false, fromCloud: false };
  }
  return { settled: true, fromCloud: false };
}

/** Make sure the registry has been hydrated from the cloud (once per
 * process once the merge settles; an unsettled attempt retries after
 * REGISTRY_HYDRATE_RETRY_MS). Awaited at boot before listen() and
 * lazily on first touch by the pairing routes and the /api middleware
 * (S07-H1: the sync accessors below serve from the cache, so without
 * this a slow boot hydrate transiently serves an empty registry).
 * No-op when there is no mirror.
 * R2-P1-S07-M2: the await is bounded by REGISTRY_HYDRATE_TIMEOUT_MS
 * (same 10 s shape as flushPairingRegistryToCloud) — a hung Firestore
 * load used to stall every first-touch /api request until the load
 * resolved, because the 15 s boot bound does not apply at first
 * touch. On timeout the request proceeds file-only; the hydrate keeps
 * running in the background. R2-P2-S07-M1: a timeout also arms a
 * cooldown — later calls serve file-only until it expires instead of
 * re-awaiting the same hung hydrate for another full timeout on every
 * request (the middleware awaits two registries, so a hung Firestore
 * cost ~20 s per /api request, indefinitely). When the hydrate does
 * settle, registryHydrated flips and the cooldown is moot.
 * R2-P3-S06-M1: returns whether the registry state is KNOWN — true
 * when hydrated (including a provably-empty cloud document) or
 * when there is no mirror (the file is the home); false on a
 * hydrate timeout, in the post-timeout cooldown, or when the load
 * finished unsettled-unknown (cloud unavailable). Callers that
 * would write identity/registration state (Google sign-in) must
 * defer or withhold the owner claim on false instead of writing a
 * live record over a revocation the hydrate has not seen yet.
 * Read-only callers may ignore the result. */
export async function ensurePairingRegistryReady(): Promise<boolean> {
  if (registryHydrated || !registryMirror) return true;
  if (Date.now() < registryHydrateCooldownUntilMs) return false;
  if (!registryHydratePromise) {
    if (Date.now() - registryLastHydrateAttemptMs < REGISTRY_HYDRATE_RETRY_MS) return false;
    registryLastHydrateAttemptMs = Date.now();
    registryHydratePromise = hydratePairingRegistryFromCloud();
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ settled: false; timedOut: true }>((resolve) => {
    timeout = setTimeout(() => resolve({ settled: false, timedOut: true }), REGISTRY_HYDRATE_TIMEOUT_MS);
    timeout.unref?.();
  });
  const result = await Promise.race([
    registryHydratePromise.then((r) => ({ settled: r.settled, timedOut: false as const })),
    timeoutPromise,
  ]).finally(() => {
    if (timeout !== undefined) clearTimeout(timeout);
  });
  if (result.timedOut) {
    registryHydrateCooldownUntilMs = Date.now() + REGISTRY_HYDRATE_COOLDOWN_MS;
    return false;
  }
  if (result.settled) registryHydrated = true;
  return result.settled;
}

/** R2-P3-S07-H3: background work (job pump, boot resume) has no
 * request to protect from latency, so it must not proceed on the
 * bounded ensure's timeout/cooldown guess — that is how a revoked
 * pairing's job re-drove after a restart whenever Firestore hung
 * past the bounds. Wait for the hydrate to actually settle,
 * ignoring the request cooldown and retrying failed loads, up to
 * `timeoutMs`; return false when it still has not settled so the
 * caller fails closed (job stays queued, checkpoint stays
 * interrupted) instead of running against an unread registry. */
export async function waitForPairingRegistryHydrated(timeoutMs = 120_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (registryHydrated || !registryMirror) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return registryHydrated;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      hydratePairingRegistryFromCloud(),
      new Promise<null>((resolve) => {
        // No unref: background work is actively awaiting this
        // bound — unref'd, the process could exit with the wait
        // unsettled when it is the only pending handle.
        timer = setTimeout(() => resolve(null), remaining);
      }),
    ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
    if (result === null) return registryHydrated;
    if (result.settled) return true;
    const sleepMs = Math.min(REGISTRY_HYDRATE_RETRY_MS, Math.max(0, deadline - Date.now()));
    if (sleepMs <= 0) return registryHydrated;
    await new Promise((resolve) => { setTimeout(resolve, sleepMs); });
  }
}

/** Await the latest cloud write kicked off by a registration change
 * (the file already holds it synchronously). Races a 10 s timer so a
 * hung Firestore can never stall a request. R2-P2-S07-H2: when a
 * hydrate is still in flight, the write's own save may have been
 * dropped by the save gate and the durable copy is the post-merge
 * re-push queued when the hydrate settles — so flush first waits
 * (inside the same 10 s bound) for that hydrate, then for the latest
 * chained save. Without this the revoke handler's flush returned as
 * if the revocation were durable while it was only in the file. */
export async function flushPairingRegistryToCloud(): Promise<MirrorFlushStatus> {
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
  if (registryHydratePromise) await bounded(registryHydratePromise);
  return registrySaver.flush(Math.max(0, deadline - Date.now()));
}

function loadRegistry(): Record<string, PairingRecord> {
  if (registryCache) return registryCache;
  const snapshot = readRegistryFileSnapshot();
  registryCache = snapshot ? snapshot.registry : {};
  return registryCache;
}

function saveRegistry(writtenIds?: string | string[]): void {
  const snapshot = registryCache || {};
  registryWriteSeq += 1;
  if (registryPreHydrate() && writtenIds !== undefined) {
    for (const id of Array.isArray(writtenIds) ? writtenIds : [writtenIds]) {
      registryWrittenBeforeHydrate.add(id);
    }
  }
  try { writeRegistryFile(snapshot); } catch (err) { console.error('[pairing] file write failed; cloud save still queued:', err); }
  // Write-through to the durable home (fire-and-forget — the file
  // already holds it). A failed cloud save resolves, never throws.
  // S07-M1: saves are CHAINED through pendingRegistryCloudSave, so a
  // slow earlier save can never complete after a newer one and
  // overwrite it in Firestore (whole-document replace is
  // last-write-wins by completion order) — a revoke followed by a
  // register used to be able to un-revoke after a redeploy.
  queueRegistryCloudSave(snapshot, Date.now());
}

/** S07-M1: append one cloud save to the serial chain. The snapshot is
 * deep-copied at queue time (with its timestamp), so each save writes
 * exactly the state of its own call, in call order. */
const registrySaver = new CoalescingMirrorSaver<PairingRegistrySnapshot>();
function queueRegistryCloudSave(snapshot: PairingRegistrySnapshot, updatedAtMs: number): void {
  const mirror = registryMirror; if (!mirror) return;
  registrySaver.enqueue(mirror, snapshot, updatedAtMs);
}

/** Reset the in-memory cache (tests only — the file is untouched).
 * Also resets the cloud hydrate state, so the next ensure re-runs the
 * cloud-first merge exactly as a fresh process would. */
export function resetPairingRegistryForTests(): void {
  referencedCache = null;
  lastPairingPruneNoEvict = null;
  registryCache = null;
  registryHydrated = false;
  registryHydratePromise = null;
  registryLastHydrateAttemptMs = 0;
  registryHydrateCooldownUntilMs = 0;
  registryWriteSeq = 0;
  clearPreHydrateIntents();
}

/** The pairing ids recorded as owners (usually one — the first
 * pairing — plus any the owner adopted). Empty when no pairing has
 * ever been registered (e.g. after a data/ wipe on redeploy): the
 * next registration becomes the owner (see registerPairing). */
export function getOwnerPairingIds(): string[] {
  return Object.entries(loadRegistry())
    .filter(([, rec]) => rec.isOwner === true && !rec.revokedAt)
    .map(([id]) => id);
}

/** True when this pairing id holds owner powers. A null/unknown id is
 * never the owner — in particular a request with no pairing cookie is
 * NOT the owner (R3 S01 C-1: cookie-absence was the old, bypassable
 * owner test). */
// Pass2 B28-M1: a presented pairing id is only a throttle identity
// when the server actually registered it — any 32-hex string used to
// mint a fresh per-pairing bucket (and multiply the IP budget).
export function isPairingRegistered(pairingId: string | null | undefined): boolean {
  if (typeof pairingId !== 'string' || pairingId.length === 0) return false;
  return Object.prototype.hasOwnProperty.call(loadRegistry(), pairingId);
}

export function isOwnerPairing(pairingId: string | null | undefined): boolean {
  if (typeof pairingId !== 'string' || pairingId.length === 0) return false;
  const registry = loadRegistry();
  if (!Object.prototype.hasOwnProperty.call(registry, pairingId)) return false;
  const rec = registry[pairingId];
  return rec.isOwner === true && !rec.revokedAt;
}

/** The owner adopts another pairing (their own second browser/phone)
 * into the owner set, so it passes the owner-only gates too (R3 S01
 * M-6: a browser paired after Feature B used to get 403 on
 * Verify/Lint/Install from the owner's own second browser). Returns
 * false when the id is unknown or revoked — only a live pairing can
 * be adopted. */
export function adoptOwnerPairing(pairingId: string): boolean {
  if (pairingId.length === 0) return false;
  const registry = loadRegistry();
  if (!Object.prototype.hasOwnProperty.call(registry, pairingId)) {
    // R2-P3-S07-H1: unknown locally may still exist in the cloud
    // record a pending hydrate has not merged. Adopting is not
    // deleting: record NOTHING here. (The R2-P2-S07-H2 deletion
    // tombstone landed in this branch by mistake — a failed adopt
    // in the hydrate window erased the target's cloud record. The
    // tombstone belongs to removePairing/revokePairing below.)
    return false;
  }
  const existing = registry[pairingId];
  if (existing.revokedAt) return false;
  if (existing.isOwner === true) return true;
  existing.isOwner = true;
  delete existing.ownerRelinquished;
  registryRelinquishBeforeHydrate.delete(pairingId);
  saveRegistry(pairingId);
  return true;
}

/** Record a pairing id (first pair, or re-pair of the same browser).
 * A revoked entry stays revoked — re-pairing a revoked browser must
 * mint a fresh id (server.ts clears the cookie first), never revive
 * the revoked one. R3 S01 C-1: when no owner is recorded yet, this
 * registration claims ownership — the first pairing to register is
 * the owner's browser (it holds the server token and pairs first).
 * Merge fix (R2-P1 S07-L1 reconciliation): a caller whose identity
 * does not entitle it to owner powers (a non-admin Google sign-in)
 * passes claimOwnerIfNone: false — the pairing is still recorded
 * (visible, revocable, adoptable: the S07-L1 fix) but a first
 * registration on an ownerless registry does NOT claim isOwner, so
 * a non-admin first sign-in can never claim owner powers (the
 * pre-S07 guard's intent). claimOwnerIfNone: false never strips an
 * isOwner flag the record already holds. With the default (true),
 * an existing non-owner record is also promoted when no live owner
 * exists — e.g. a pairing first recorded by a non-admin sign-in
 * whose browser later signs in as admin claims ownership then. */
export function registerPairing(pairingId: string, options?: { claimOwnerIfNone?: boolean }): void {
  if (pairingId.length === 0) return;
  // R2-P3-S06-M1: never claim owner against an unknown registry —
  // a hydrate timeout/cooldown means an owner (or a revocation)
  // may exist in the cloud record not yet seen, and first-pair-wins
  // on the file-only view would hand owner powers to whoever
  // registers in that window. The record still lands (visible,
  // revocable); a later registration after hydrate settles claims.
  const registryKnown = registryHydrated || !registryMirror;
  const claimOwnerIfNone = options?.claimOwnerIfNone !== false && registryKnown;
  const registry = loadRegistry();
  const noLiveOwner = !Object.values(registry).some((r) => r.isOwner === true && !r.revokedAt);
  // Index-signature reads are typed always-defined (no
  // noUncheckedIndexedAccess), so presence is tested with
  // hasOwnProperty — the same shape as sessionOwnership.ts — never
  // with a truthiness check on the read value.
  if (Object.prototype.hasOwnProperty.call(registry, pairingId)) {
    const existing = registry[pairingId];
    if (existing.revokedAt) return;
    const now = Date.now();
    // R2-P2-S06-L1: claimOwnerIfNone is only passed for a verified
    // admin identity (or the genuinely-local bootstrap), so a
    // relinquished pairing may reclaim on that basis alone.
    const claimsOwner = claimOwnerIfNone && (noLiveOwner || existing.ownerRelinquished) && existing.isOwner !== true;
    // R2-P2-S07-L3: nothing but lastSeenAt changed and it moved only
    // recently — update memory, skip the whole-file rewrite and the
    // whole-document cloud save every sign-in used to pay. The fresh
    // lastSeenAt rides along with the next real save.
    if (!claimsOwner && now - existing.lastSeenAt < REGISTRY_LAST_SEEN_SAVE_MS) {
      existing.lastSeenAt = now;
      return;
    }
    existing.lastSeenAt = now;
    if (claimsOwner) {
      const markerReclaim = existing.ownerRelinquished === true;
      existing.isOwner = true;
      delete existing.ownerRelinquished;
      registryRelinquishBeforeHydrate.delete(pairingId);
      // R2-P3-S07-H2: a claim resting only on "no live owner known"
      // is absence-based and yields to a live cloud owner at merge;
      // a marker reclaim is informed and stands.
      if (registryPreHydrate() && noLiveOwner && !markerReclaim) {
        registryOwnerClaimBeforeHydrate.add(pairingId);
      }
    }
  } else {
    const now = Date.now();
    const rec: PairingRecord = { createdAt: now, lastSeenAt: now };
    if (claimOwnerIfNone && noLiveOwner) {
      rec.isOwner = true;
      if (registryPreHydrate()) registryOwnerClaimBeforeHydrate.add(pairingId);
    }
    if (claimOwnerIfNone) registryRelinquishBeforeHydrate.delete(pairingId);
    registry[pairingId] = rec;
    // A re-registration cancels any pre-hydrate deletion tombstone.
    registryDeletedBeforeHydrate.delete(pairingId);
    prunePairingRegistry(registry, pairingId);
  }
  saveRegistry(pairingId);
}

/** R2-P2-S06-L1: drop this pairing's owner flag (Google disconnect
 * or a non-admin account signing in on the owner's browser — owner
 * powers used to survive both on the pairing cookie alone). The
 * record stays live and revocable; ownerRelinquished lets a later
 * verified-admin sign-in on this pairing reclaim (registerPairing).
 * Returns false when the pairing is unknown, revoked, or not an
 * owner (nothing to relinquish). */
export function relinquishOwnerPairing(pairingId: string): boolean {
  if (pairingId.length === 0) return false;
  const registry = loadRegistry();
  if (!Object.prototype.hasOwnProperty.call(registry, pairingId)) {
    // R2-P3-S07-H2: unknown locally but possibly the cloud owner
    // record (a non-admin sign-in on the owner's browser during the
    // hydrate window). Record the intent so the merge strips owner
    // powers and sets the reclaim marker instead of the in-window
    // registration silently overwriting the owner record.
    if (registryPreHydrate()) {
      registryRelinquishBeforeHydrate.add(pairingId);
      registryOwnerClaimBeforeHydrate.delete(pairingId);
      saveRegistry(pairingId);
      return true;
    }
    return false;
  }
  const existing = registry[pairingId];
  if (existing.revokedAt) return false;
  if (existing.isOwner !== true) {
    // Not an owner locally, but the cloud record may still hold the
    // flag (stale file): record the intent for the merge.
    if (registryPreHydrate()) {
      registryRelinquishBeforeHydrate.add(pairingId);
      saveRegistry(pairingId);
      return true;
    }
    return false;
  }
  delete existing.isOwner;
  existing.ownerRelinquished = true;
  if (registryPreHydrate()) registryRelinquishBeforeHydrate.add(pairingId);
  registryOwnerClaimBeforeHydrate.delete(pairingId);
  saveRegistry(pairingId);
  return true;
}

/** R2-P2-S07-L3: evict oldest-lastSeen non-owner, non-revoked records
 * down to the soft cap (see PAIRING_REGISTRY_MAX_RECORDS). Mutates
 * `registry` in place; the caller's saveRegistry persists the result.
 * `exemptId` (the record just registered) is never evicted by its own
 * registration. Evictions before hydrate are tombstoned so the merge
 * cannot adopt the pruned records back from the cloud snapshot. */
// Pass2 B01-M3: the referenced-set rebuild (session owners + jobs +
// cookie claims + live sessions) ran on every registration past the
// cap. Cache it for 60 s, and skip a prune that evicted nothing for
// 30 s unless the registry grew materially.
let referencedCache: { at: number; set: Set<string> } | null = null;
let lastPairingPruneNoEvict: { at: number; size: number } | null = null;

function prunePairingRegistry(registry: Record<string, PairingRecord>, exemptId: string): void {
  const maxRecords = maxRecordsOverride ?? PAIRING_REGISTRY_MAX_RECORDS;
  const ids = Object.keys(registry);
  if (ids.length <= maxRecords) return;
  const nowMs = Date.now();
  if (
    lastPairingPruneNoEvict
    && nowMs - lastPairingPruneNoEvict.at < 30_000
    && ids.length <= lastPairingPruneNoEvict.size + 16
  ) return;
  const excess = ids.length - maxRecords;
  // R2-P3-S07-L2: never evict a pairing still referenced by
  // session-owner / job / cookie-claim / live-session state — its
  // data stays usable by cookie while the record (the owner's only
  // revoke/adopt handle) vanished. Referenced records join owner /
  // revoked as soft-cap exemptions.
  let referenced = new Set<string>();
  if (referencedCache && nowMs - referencedCache.at < 60_000) {
    referenced = referencedCache.set;
  } else {
    try {
      referenced = pairingReferenceProvider?.() ?? referenced;
    } catch { /* a broken provider must not break registration */ }
    referencedCache = { at: nowMs, set: referenced };
  }
  // A01-L6: referenced records inactive >180 days are evictable
  // past the cap (their sessions read legacy-owned thereafter —
  // bounded growth wins over indefinite retention at that age).
  const staleBefore = Date.now() - 180 * 24 * 60 * 60 * 1000;
  const candidates = ids
    .filter((id) => id !== exemptId && registry[id].isOwner !== true && !registry[id].revokedAt
      && (!referenced.has(id) || registry[id].lastSeenAt < staleBefore))
    .sort((a, b) => registry[a].lastSeenAt - registry[b].lastSeenAt);
  const doomed = new Set(candidates.slice(0, excess));
  // Pass3 C01-L3: the 60 s referenced-set cache could predate a
  // pairing becoming referenced (new session/job) and evict it.
  // Rebuild once before evicting when the cache is >5 s old.
  if (doomed.size > 0 && referencedCache && nowMs - referencedCache.at > 5_000) {
    try {
      const fresh = pairingReferenceProvider?.() ?? referenced;
      referencedCache = { at: nowMs, set: fresh };
      for (const id of [...doomed]) {
        if (fresh.has(id) && registry[id].lastSeenAt >= staleBefore) doomed.delete(id);
      }
    } catch { /* keep cached verdict */ }
  }
  if (doomed.size === 0) {
    lastPairingPruneNoEvict = { at: nowMs, size: ids.length };
    return;
  }
  lastPairingPruneNoEvict = null;
  for (const id of doomed) {
    if (!registryHydrated && registryMirror) registryDeletedBeforeHydrate.add(id);
  }
  const kept: Record<string, PairingRecord> = {};
  for (const id of ids) {
    if (!doomed.has(id)) kept[id] = registry[id];
  }
  registryCache = kept;
}

/** Remove a pairing's record entirely (self unpair cleanup). A revoked
 * entry is NOT removed by this — revocation must stay recorded. */
export function removePairing(pairingId: string): boolean {
  if (pairingId.length === 0) return false;
  const registry = loadRegistry();
  if (!Object.prototype.hasOwnProperty.call(registry, pairingId)) {
    // R2-P3-S07-H2: unknown locally but possibly present in the
    // cloud record a pending hydrate has not merged — tombstone it
    // (and count a write so the merge runs) or the merge adopts the
    // unpaired record back, owner flag intact. A cloud REVOKED
    // record is still kept by the merge.
    if (registryPreHydrate()) {
      registryDeletedBeforeHydrate.add(pairingId);
      registryOwnerClaimBeforeHydrate.delete(pairingId);
      registryRelinquishBeforeHydrate.delete(pairingId);
      saveRegistry();
      return true;
    }
    return false;
  }
  const existing = registry[pairingId];
  if (existing.revokedAt) return false;
  const rest: Record<string, PairingRecord> = {};
  for (const [k, v] of Object.entries(registry)) {
    if (k !== pairingId) rest[k] = v;
  }
  registryCache = rest;
  // R2-P2-S07-H2: remember the deletion until hydrate settles, so the
  // write-during-hydrate merge cannot adopt the record back.
  if (registryPreHydrate()) registryDeletedBeforeHydrate.add(pairingId);
  registryOwnerClaimBeforeHydrate.delete(pairingId);
  registryRelinquishBeforeHydrate.delete(pairingId);
  saveRegistry();
  return true;
}

/** Owner revokes a pairing: the id stays recorded with revokedAt so
 * the /api middleware keeps refusing it. Revoking also clears the
 * owner flag — a revoked pairing holds no owner powers even if it
 * was adopted (if it was the only owner, the owner set empties and
 * the next registration claims ownership). Returns false when the id
 * is unknown or already revoked. */
export function revokePairing(pairingId: string): boolean {
  if (pairingId.length === 0) return false;
  const registry = loadRegistry();
  if (!Object.prototype.hasOwnProperty.call(registry, pairingId)) {
    // R2-P3-S07-H2: unknown locally but possibly present in the
    // cloud record a pending hydrate has not merged. Record a
    // revoked marker now; the merge reconciles it with the cloud
    // record (revocation wins, owner flag cleared) and the
    // post-merge push makes it durable. Returning false recorded
    // nothing and the merge adopted the pairing back live.
    if (registryPreHydrate()) {
      const now = Date.now();
      registry[pairingId] = { createdAt: now, lastSeenAt: now, revokedAt: now };
      registryDeletedBeforeHydrate.delete(pairingId);
      registryOwnerClaimBeforeHydrate.delete(pairingId);
      registryRelinquishBeforeHydrate.delete(pairingId);
      saveRegistry(pairingId);
      return true;
    }
    return false;
  }
  const existing = registry[pairingId];
  if (existing.revokedAt) return false;
  existing.revokedAt = Date.now();
  delete existing.isOwner;
  delete existing.ownerRelinquished;
  registryOwnerClaimBeforeHydrate.delete(pairingId);
  registryRelinquishBeforeHydrate.delete(pairingId);
  saveRegistry(pairingId);
  return true;
}

/** Pairing ids recorded as revoked (R2-P3-S07-H3: the hydrate-settle
 * canceller in server.ts stops their in-window work). */
export function listRevokedPairingIds(): string[] {
  return Object.entries(loadRegistry())
    .filter(([, rec]) => rec.revokedAt !== undefined)
    .map(([id]) => id);
}

/** True when this pairing id has been revoked by the owner. Unknown
 * ids (never registered — e.g. minted before the registry existed)
 * are NOT revoked: revocation is an explicit owner act, and legacy
 * browsers carry no pairing id at all. */
export function isPairingRevoked(pairingId: string | null | undefined): boolean {
  if (typeof pairingId !== 'string' || pairingId.length === 0) return false;
  const registry = loadRegistry();
  if (!Object.prototype.hasOwnProperty.call(registry, pairingId)) return false;
  return registry[pairingId].revokedAt !== undefined;
}

/** R2-P1-S07-H1: the owner override for cancelling a revoked pairing's
 * work. A revoked pairing's turn/job is otherwise uncancellable: its
 * own browser is 403'd by the /api revocation middleware, and
 * ownerMatches fails for the owner pairing (the session/job owner is
 * the revoked id, not 'legacy'). True only when the caller IS a
 * recorded owner pairing and the resource belongs to a revoked
 * pairing — never for a live pairing's work, and never for a legacy
 * (unstamped) resource, which ownerMatches already lets an owner
 * pairing cancel. */
export function canOwnerCancelRevokedWork(callerPairingId: string | null | undefined, resourcePairingId: string | null | undefined): boolean {
  if (typeof callerPairingId !== 'string' || callerPairingId.length === 0) return false;
  if (!isOwnerPairing(callerPairingId)) return false;
  if (typeof resourcePairingId !== 'string' || resourcePairingId.length === 0) return false;
  return isPairingRevoked(resourcePairingId);
}

/** Non-revoked pairings for the owner's list (newest first). Each
 * entry carries isOwner so the UI can show which browsers hold owner
 * powers (and which can be adopted). */
export function listPairings(): Array<{ id: string; createdAt: number; lastSeenAt: number; isOwner: boolean }> {
  return Object.entries(loadRegistry())
    .filter(([, rec]) => !rec.revokedAt)
    .map(([id, rec]) => ({ id, createdAt: rec.createdAt, lastSeenAt: rec.lastSeenAt, isOwner: rec.isOwner === true }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** Pass3 C01-L3: ordinary authenticated use never refreshed
 * lastSeenAt (only re-registration did), so a daily-active pairing
 * looked 180-days-stale and could be pruned. Throttled in-memory
 * touch; persistence rides along with the next registry save (the
 * 1 h last-seen save rule in registerPairing), never a write per
 * request. Only registered, non-revoked pairings are touched. */
export function touchPairingLastSeen(pairingId: string | null | undefined): void {
  if (!pairingId) return;
  const registry = loadRegistry();
  const rec = registry[pairingId];
  if (!rec || rec.revokedAt) return;
  const now = Date.now();
  if (now - rec.lastSeenAt < 60_000) return;
  rec.lastSeenAt = now;
}
