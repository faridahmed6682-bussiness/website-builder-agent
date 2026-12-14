// Durable registries — Round 4 final audit, slice 03 (S03 H1/H2).
//
// The three registries that decide who owns what — the cookie-store
// claims, the session-owners registry and the pairing registry — plus
// the live-session owner map (S03 M5) all lived in ephemeral data/
// (gitignored, no persistent disk in render.yaml), so every Render
// redeploy wiped them together: the owner's own cookie import then
// 403'd, the owner pairing itself was unrecorded, and every live tab
// was orphaned. This module moves all four to Firestore (durable)
// with the data/ file kept as the offline fallback / local mirror:
//
//   nexus_users/{uid}/serverState/{cookie-store-owners,
//     session-owners, pairings, live-session-owners}
//
// One document per registry: { updatedAtMs, schemaVersion: 1, data }.
// The doc path follows the existing convention (deployService.ts uses
// nexus_users/{uid}/deployServices/{key}; perChatMemory.ts uses
// nexus_users/{uid}/conversations/{id}/chatMemory/memory) and the
// nexus_users/{uid} doc itself is never written. getFirestoreDb() /
// getCloudUid() (durableMemory.ts) gate everything: when Firestore is
// unconfigured (local dev, no service-account JSON / uid) the factory
// returns null and every registry keeps exactly its file behaviour
// from before — no cloud, no error, no behaviour change.
//
// Wiring: initDurableRegistries() is awaited once at server boot,
// before listen() — it installs the Firestore mirror on each registry
// and hydrates each one (cloud-first merge, see cloudMirror.ts). It
// never throws and never blocks boot for long (15 s overall race):
// a hung/unreachable Firestore degrades to file-only for this boot,
// and the cookie routes re-try the hydrate lazily on first touch.
// Live-session re-adoption (S03 M5) runs separately after listen()
// — see readoptLiveSessions() in browserWorker.ts.
import { createHash } from 'node:crypto';
import { getCloudUid, getFirestoreDb } from './durableMemory.ts';
import type { CloudMirror } from './cloudMirror.ts';
import {
  hydrateCookieStoreClaimsFromCloud,
  hydrateLiveSessionOwnersFromCloud,
  sanitizeCookieStoreClaims,
  sanitizeLiveOwnersSnapshot,
  setCookieStoreOwnersMirror,
  setLiveSessionOwnersMirror,
  type CookieStoreClaims,
  type LiveSessionOwnersSnapshot,
} from './browserWorker.ts';
import {
  hydrateSessionOwnersFromCloud,
  setSessionOwnersMirror,
  type SessionOwnersSnapshot,
} from './sessionOwnership.ts';
import {
  hydratePairingRegistryFromCloud,
  setPairingRegistryMirror,
  type PairingRegistrySnapshot,
} from './pairingRegistry.ts';
import { hydrateJobsFromCloud, setJobsMirror, type Job } from './jobs.ts';
import {
  hydrateBrowseJobsFromCloud,
  setBrowseJobsMirror,
  type BrowseJobRecord,
} from './browseJobRegistry.ts';

export const SERVER_STATE_COLLECTION = 'serverState';
export const COOKIE_STORE_OWNERS_DOC = 'cookie-store-owners';
export const SESSION_OWNERS_DOC = 'session-owners';
export const PAIRING_REGISTRY_DOC = 'pairings';
export const LIVE_SESSION_OWNERS_DOC = 'live-session-owners';
export const BACKGROUND_JOBS_DOC = 'background-jobs';
export const BROWSE_JOBS_DOC = 'browse-jobs';

/** A09-M5: validate a stored background-jobs payload (array of job
 * rows with the identity fields); per-row repair happens in jobs.ts. */
export function validateBackgroundJobs(value: unknown): Job[] | null {
  if (!Array.isArray(value)) return null;
  const out: Job[] = [];
  if (value.length > 200) console.error(`[durable-registries] background-jobs payload has ${String(value.length)} rows — only the first 200 load; the rest are NOT silently cemented (prune jobs).`);
  for (const row of value.slice(0, 200)) {
    if (!isRecord(row) || typeof row.id !== 'string' || typeof row.prompt !== 'string'
      || typeof row.sessionId !== 'string' || typeof row.status !== 'string') continue;
    out.push(row as unknown as Job);
  }
  return out;
}

export function validateBrowseJobs(value: unknown): Record<string, BrowseJobRecord> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, BrowseJobRecord> = {};
  const entries = Object.entries(value);
  if (entries.length > 200) console.error(`[durable-registries] browse-jobs payload has ${String(entries.length)} rows — only the first 200 load (prune browse jobs).`);
  for (const [id, rec] of entries.slice(0, 200)) {
    if (!isRecord(rec) || typeof rec.workerUrl !== 'string' || typeof rec.createdAtMs !== 'number') continue;
    out[id] = rec as unknown as BrowseJobRecord;
  }
  return out;
}

const SCHEMA_VERSION = 1;

/** C20-H1: list serverState doc ids with a prefix (bounded, ids only)
 * so per-pairing file mirrors can be discovered from the CLOUD after a
 * redeploy wiped local data/ — scanning the wiped disk found nothing
 * and orphaned every lessons-/persona-/memory- cloud doc. Returns []
 * when cloud is unconfigured/unreachable (disk scan still applies). */
export async function listServerStateDocIds(prefix: string, max: number): Promise<string[]> {
  const db = getFirestoreDb(); const uid = getCloudUid();
  if (!db || !uid || !/^[A-Za-z0-9_-]+$/.test(prefix)) return [];
  try {
    const coll = db.collection('nexus_users').doc(uid).collection(SERVER_STATE_COLLECTION);
    const snap = await Promise.race([
      coll.orderBy('__name__').startAt(prefix).endAt(`${prefix}\uf8ff`).limit(max + 1).select().get(),
      new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('list timeout')), 10_000)),
    ]);
    const ids = snap.docs.map((d) => d.id).filter((id) => id.startsWith(prefix));
    if (ids.length > max) console.error(`[durable-registries] serverState prefix ${prefix} has more than ${String(max)} docs — listing capped, oldest beyond the cap are not restored this boot.`);
    return ids.slice(0, max);
  } catch (err) {
    console.error('[durable-registries] serverState listing failed (disk scan only):', err instanceof Error ? err.message : 'unknown');
    return [];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strict shape check for one claim record ({ owner: string,
 * claimedAt: number }) — anything else is not a record. */
const MAX_REGISTRY_RECORDS = 5000;
function saneTs(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Date.now() + 300_000 ? v : 0;
}
function validId(id: string): boolean { return id.length > 0 && id.length <= 256 && !id.includes('/'); }
function toClaimRecord(value: unknown): { owner: string; claimedAt: number } | null {
  if (!isRecord(value) || typeof value.owner !== 'string' || !value.owner || value.owner.length > 256) return null;
  return { owner: value.owner, claimedAt: saneTs(value.claimedAt) };
}

/** Validate a stored cookie-store claims payload, or null when the
 * shape is wrong (a corrupt cloud doc reads as "no record" — the
 * file fallback stands, and the next save overwrites the bad doc). */
export function validateCookieStoreClaims(value: unknown): CookieStoreClaims | null {
  if (!isRecord(value)) return null;
  const google = 'google' in value ? toClaimRecord(value.google) : null;
  const site = 'site' in value ? toClaimRecord(value.site) : null;
  // A present-but-malformed store entry invalidates the doc: silently
  // dropping it would un-claim a store the file still thinks is owned.
  if ('google' in value && value.google !== null && google === null) return null;
  if ('site' in value && value.site !== null && site === null) return null;
  return sanitizeCookieStoreClaims({ google, site });
}

/** Validate a stored session-owners payload ({ [sessionId]: { owner,
 * createdAt } }), or null on a wrong shape. */
export function validateSessionOwners(value: unknown): SessionOwnersSnapshot | null {
  if (!isRecord(value) || Object.keys(value).length > MAX_REGISTRY_RECORDS) return null;
  const out: SessionOwnersSnapshot = {};
  for (const [id, rec] of Object.entries(value)) {
    if (!validId(id) || !isRecord(rec) || typeof rec.owner !== 'string' || !rec.owner || rec.owner.length > 256) return null;
    out[id] = {
      owner: rec.owner,
      createdAt: saneTs(rec.createdAt),
      // Uid binding (2026-12-14 chat-ownership recovery): dropping it
      // here would lose the binding on every redeploy hydrate.
      ...(typeof rec.uid === 'string' && rec.uid !== '' && rec.uid.length <= 256
        ? { uid: rec.uid }
        : {}),
    };
  }
  return out;
}

/** Validate a stored pairing-registry payload, or null on a wrong
 * shape. */
export function validatePairingRegistry(value: unknown): PairingRegistrySnapshot | null {
  if (!isRecord(value) || Object.keys(value).length > MAX_REGISTRY_RECORDS) return null;
  const out: PairingRegistrySnapshot = {};
  for (const [id, rec] of Object.entries(value)) {
    if (!validId(id) || !isRecord(rec) || saneTs(rec.createdAt) === 0) return null;
    const entry: PairingRegistrySnapshot[string] = {
      createdAt: saneTs(rec.createdAt),
      lastSeenAt: saneTs(rec.lastSeenAt) || saneTs(rec.createdAt),
    };
    if (saneTs(rec.revokedAt)) entry.revokedAt = saneTs(rec.revokedAt);
    if (rec.isOwner === true) entry.isOwner = true;
    // R2-P3-S07-M4: the file reader keeps ownerRelinquished; the
    // cloud validator dropped it, so the reclaim marker died on
    // every redeploy hydrate (and the next save cemented the loss).
    if (rec.ownerRelinquished === true) entry.ownerRelinquished = true;
    out[id] = entry;
  }
  return out;
}

/** Validate a stored live-session-owners payload ({ [sessionId]:
 * { owner, createdAtMs } }), or null on a wrong shape. */
export function validateLiveSessionOwners(value: unknown): LiveSessionOwnersSnapshot | null {
  if (!isRecord(value)) return null;
  // Pass1 A07-M11/M7: bounded/sanitised (entry cap, charsets, clamped
  // timestamps, workerUrl shape) — malformed entries drop instead of
  // loading a poisoned map wholesale. workerUrl pinning at use time
  // (pinnedWorkerBase) is the second half. A non-empty doc that
  // sanitises to nothing is malformed — read as no record so the
  // file fallback stands (never silently un-own every live tab).
  const sanitized = sanitizeLiveOwnersSnapshot(value);
  if (Object.keys(value).length > 0 && Object.keys(sanitized).length === 0) return null;
  return sanitized;
}

/**
 * A Firestore-backed mirror for one registry document, or null when
 * the cloud is unavailable (no service-account JSON / uid, or the
 * Admin SDK failed to init) — the caller then stays file-only.
 * Save never throws. Load returns null ONLY for "no usable cloud
 * record" (missing doc / invalid shape) and THROWS on a transport
 * failure (R2-P3-S07-H2/H3): folding an outage into null made the
 * registries settle on an empty/file guess and push it over a cloud
 * record they had never read. Hydrates catch the throw and stay
 * unsettled for retry; requests keep the bounded/cooldown path.
 */
export function firestoreMirror<T>(
  docId: string,
  validate: (value: unknown) => T | null,
): CloudMirror<T> | null {
  const db = getFirestoreDb();
  const uid = getCloudUid();
  if (!db || !uid) return null;
  const ref = db.collection('nexus_users').doc(uid).collection(SERVER_STATE_COLLECTION).doc(docId);
  let loadOutcome: 'record' | 'empty' | 'unknown' | null = null;
  let expectedVersion: number | null = null;
  const withTimeout = async <U>(fn: () => Promise<U>, label: string): Promise<U> => Promise.race([
    fn(),
    new Promise<never>((_r, reject) => setTimeout(() => reject(new Error(`${label} timeout for ${docId}`)), 10_000)),
  ]);
  const loadWithOutcomeInner = async (): Promise<{ outcome: 'record' | 'empty' | 'unknown'; record: { updatedAtMs: number; data: T } | null }> => {
    try {
      const snap = await withTimeout(() => ref.get(), 'cloud load');
      if (!snap.exists) { loadOutcome = 'empty'; expectedVersion = 0; return { outcome: 'empty', record: null }; }
      const raw = snap.data() ?? {};
      if (!isRecord(raw)) { loadOutcome = 'unknown'; return { outcome: 'unknown', record: null }; }
      // A20-M11: future/unknown schema is parked, never read as v1.
      if (raw.schemaVersion !== undefined && raw.schemaVersion !== SCHEMA_VERSION) {
        loadOutcome = 'unknown';
        console.error(`[durable-registries] Cloud doc ${docId} has unsupported schemaVersion — parked, not overwritten.`);
        return { outcome: 'unknown', record: null };
      }
      const updatedAtMs = typeof raw.updatedAtMs === 'number' && Number.isFinite(raw.updatedAtMs)
        && raw.updatedAtMs >= 0 && raw.updatedAtMs <= Date.now() + 300_000 ? raw.updatedAtMs : null;
      if (updatedAtMs === null) { loadOutcome = 'unknown'; return { outcome: 'unknown', record: null }; }
      const data = validate(raw.data);
      if (data === null) { loadOutcome = 'unknown'; return { outcome: 'unknown', record: null }; }
      expectedVersion = typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : 0;
      loadOutcome = 'record';
      return { outcome: 'record', record: { updatedAtMs, data } };
    } catch (err: unknown) {
      loadOutcome = 'unknown';
      console.error(`[durable-registries] Cloud load failed for ${docId} (registry stays unsettled, file fallback serves):`, err instanceof Error ? err.message : 'unknown error');
      throw err;
    }
  };
  // B09-H1: saves serialise through one chain per document — two
  // rapid whole-document saves can no longer race their transactions.
  // C09-L1: delete and external loads join the same chain, and a
  // timed-out transaction is an UNKNOWN outcome — the next save
  // reloads first instead of trusting a stale expectedVersion.
  let saveChain: Promise<boolean> = Promise.resolve(true);
  let needsReloadBeforeSave = false;
  const loadWithOutcome = async (): Promise<{ outcome: 'record' | 'empty' | 'unknown'; record: { updatedAtMs: number; data: T } | null }> => {
    let result: { outcome: 'record' | 'empty' | 'unknown'; record: { updatedAtMs: number; data: T } | null } = { outcome: 'unknown', record: null };
    let failure: unknown = null;
    const run = saveChain.then(async () => {
      try { result = await loadWithOutcomeInner(); } catch (err) { failure = err; }
      return failure === null;
    });
    saveChain = run.catch(() => false);
    await run;
    if (failure !== null) throw failure;
    return result;
  };
  const saveOnce = async (data: T, updatedAtMs: number): Promise<boolean> => {
      if (needsReloadBeforeSave) {
        needsReloadBeforeSave = false;
        try { await loadWithOutcomeInner(); } catch { /* attempt below surfaces it */ }
      }
      const json = JSON.stringify(data);
      // A20-H3 + B20-M2: hard budget below Firestore 1 MiB, measured
      // in UTF-8 BYTES (json.length is UTF-16 units — Bengali-heavy
      // payloads passed the check then failed Firestore's limit).
      const jsonBytes = Buffer.byteLength(json, 'utf-8');
      if (jsonBytes > 900_000) {
        console.error(`[durable-registries] Cloud save REFUSED for ${docId}: SIZE ${String(jsonBytes)} bytes exceeds 900000 budget (file copy kept, prune records).`);
        return false;
      }
      const contentHash = createHash('sha256').update(json).digest('hex');
      // B20-H3: expectedVersion is assigned ONLY after runTransaction
      // resolves, from the version the callback committed. Assigning
      // inside the callback poisoned every later save when the commit
      // then failed/timed out (callback may also run more than once).
      const attempt = async (): Promise<boolean> => {
        let committedVersion: number | null = null;
        await withTimeout(() => db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          const current = snap.exists && isRecord(snap.data()) && typeof (snap.data() as Record<string, unknown>).version === 'number'
            ? (snap.data() as Record<string, number>).version : 0;
          if (expectedVersion !== null && expectedVersion > 0 && !snap.exists) {
            // C20-M10: the doc was deleted after our load — a queued
            // save must not resurrect it.
            throw new Error('version conflict (doc deleted since load)');
          }
          if (expectedVersion !== null && snap.exists && current !== expectedVersion) {
            throw new Error(`version conflict (expected ${String(expectedVersion)}, found ${String(current)})`);
          }
          tx.set(ref, { updatedAtMs, schemaVersion: SCHEMA_VERSION, version: current + 1, contentHash, data }, { merge: false });
          committedVersion = current + 1;
        }), 'cloud save');
        if (committedVersion !== null) expectedVersion = committedVersion;
        return true;
      };
      try {
        return await attempt();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'unknown error';
        if (msg.includes('version conflict')) {
          // B20-H3 recovery: reload once so expectedVersion matches
          // reality again (one failure must not poison the process),
          // then retry ONCE only when our snapshot is at least as new
          // as the cloud record (LWW) — otherwise the newer cloud
          // record stands and the next local save carries forward.
          try {
            const reloaded = await loadWithOutcomeInner();
            if (reloaded.outcome !== 'unknown' && !reloaded.record && msg.includes('doc deleted')) {
              console.error(`[durable-registries] Cloud save for ${docId} dropped — the record was deleted; not resurrecting it.`);
              return false;
            }
            if (reloaded.outcome !== 'unknown' && (!reloaded.record || updatedAtMs >= reloaded.record.updatedAtMs)) {
              return await attempt();
            }
            console.error(`[durable-registries] Cloud save for ${docId} lost LWW to a newer cloud record — not overwriting.`);
            return false;
          } catch { /* reload failed; fall through to the log below */ }
        }
        if (msg.includes('timeout')) needsReloadBeforeSave = true;
        console.error(`[durable-registries] Cloud save failed for ${docId} (file copy kept):`, msg);
        return false;
      }
  };
  // C20-M10: coalesce queued saves — while one save is in flight only
  // the LATEST queued snapshot is kept (older queued snapshots are
  // superseded whole-document writes); their callers resolve with the
  // coalesced result. Delete joins the same chain so a queued save can
  // never land after a delete and resurrect the doc.
  let pendingSave: { data: T; updatedAtMs: number; resolvers: Array<(v: boolean) => void> } | null = null;
  let saveDraining = false;
  const drainSaves = async (): Promise<void> => {
    if (saveDraining) return;
    saveDraining = true;
    try {
      while (pendingSave) {
        const job = pendingSave; pendingSave = null;
        const run = saveChain.then(() => saveOnce(job.data, job.updatedAtMs));
        saveChain = run.catch(() => false);
        const ok = await run.catch(() => false);
        for (const r of job.resolvers) r(ok);
      }
    } finally { saveDraining = false; }
  };
  return {
    lastLoadOutcome: () => loadOutcome,
    loadWithOutcome,
    async load(): Promise<{ updatedAtMs: number; data: T } | null> {
      return (await loadWithOutcome()).record;
    },
    save(data: T, updatedAtMs: number): Promise<boolean> {
      return new Promise<boolean>((resolve) => {
        if (pendingSave) { pendingSave.data = data; pendingSave.updatedAtMs = updatedAtMs; pendingSave.resolvers.push(resolve); }
        else pendingSave = { data, updatedAtMs, resolvers: [resolve] };
        void drainSaves();
      });
    },
    async delete(): Promise<boolean> {
      // C09-L1: through the save chain — a delete can no longer
      // interleave with an in-flight save and be overwritten by it.
      // Drop any not-yet-started queued save first (its callers learn
      // it did not persist), then delete behind the in-flight save.
      if (pendingSave) { const p = pendingSave; pendingSave = null; for (const r of p.resolvers) r(false); }
      const run = saveChain.then(async () => {
        try { await withTimeout(() => ref.delete(), 'cloud delete'); expectedVersion = 0; return true; }
        catch (err) {
          if (err instanceof Error && err.message.includes('timeout')) needsReloadBeforeSave = true;
          console.error(`[durable-registries] Cloud delete failed for ${docId}:`, err instanceof Error ? err.message : 'unknown');
          return false;
        }
      });
      saveChain = run.catch(() => false);
      return run;
    },
  };
}

/**
 * F8: wrap a mirror so its `save` is a no-op until its `load` has
 * SUCCEEDED once (see initDurableRegistries). `load` passes through
 * untouched — the hydrate needs it. R2-P3-S07-H2: a throwing load
 * keeps the gate CLOSED — the old finally-open let the next local
 * write push a whole-document snapshot over a cloud record that was
 * never read, rolling revocations/claims back. The write stays in
 * the file + pre-hydrate intents and the post-merge push carries it
 * once a load succeeds. Null mirrors pass through as null.
 */
export function saveGatedMirror<T>(mirror: CloudMirror<T> | null): CloudMirror<T> | null {
  if (!mirror) return null;
  let loadSettled = false;
  return {
    lastLoadOutcome: () => mirror.lastLoadOutcome?.() ?? null,
    async loadWithOutcome() {
      if (mirror.loadWithOutcome) {
        const r = await mirror.loadWithOutcome();
        // A20-H1: unknown outcome keeps the gate CLOSED.
        if (r.outcome !== 'unknown') loadSettled = true;
        return r;
      }
      const record = await mirror.load();
      const outcome = mirror.lastLoadOutcome?.() ?? (record ? 'record' : 'empty');
      if (outcome !== 'unknown') loadSettled = true;
      return { outcome, record };
    },
    async load(): Promise<{ updatedAtMs: number; data: T } | null> {
      const r = await this.loadWithOutcome!();
      return r.record;
    },
    async save(data: T, updatedAtMs: number): Promise<boolean> {
      if (!loadSettled) return false;
      return (await mirror.save(data, updatedAtMs)) !== false;
    },
    async delete(): Promise<boolean> {
      if (!loadSettled) return false;
      return (await mirror.delete?.()) !== false;
    },
  };
}

/** Install the Firestore mirrors on all four registries and hydrate
 * each one (cloud-first merge). Best-effort and bounded: a hung
 * Firestore read cannot block boot — the whole step races a 15 s
 * timer and any failure leaves that registry file-only for this boot
 * (the cookie routes retry lazily; live sessions retry on next touch).
 * Never throws. Returns how many registries hydrated from a cloud
 * record (0 when the cloud is unconfigured — the normal local-dev
 * case).
 *
 * F8: a mirror's `save` is gated until that registry's cloud `load`
 * has settled once. The mirrors used to be installed live before
 * hydration, so a claim landing while a hydrate was still waiting on
 * a hung Firestore pushed the stale file snapshot (which the
 * not-yet-finished hydrate would have replaced with newer cloud
 * data) straight to Firestore and rolled the cloud registry back.
 * While the gate is closed the file still holds the write.
 * R2-P2-S07-H2: a dropped save is re-pushed by the registry itself —
 * each hydrate's write-during-hydrate merge branch queues one save of
 * the post-merge state once the load has settled (and deletion
 * tombstones stop the merge resurrecting records deleted in the
 * window) — so a revoke/release in the window is durable instead of
 * resurrecting after the next redeploy. The gate
 * opens exactly when `load` settles because the hydrate's merge
 * (cache + file write) runs synchronously right after that await,
 * so no other code can interleave a stale save between the load
 * resolving and the merge landing; the hydrate's own file-wins
 * push-up (which calls `save` after its `load`) still goes through.
 * Residual narrow race: a claim landing between the hydrate's file
 * read and its load resolving is dropped from the cloud save and can
 * be overwritten in the file by a cloud-wins merge — the record is
 * re-derivable (first-use claim on next use), unlike a rolled-back
 * registry. (Writes after the mirror is installed but before the
 * hydrate starts take the file-wins push-up path instead.) */
export async function initDurableRegistries(): Promise<{ hydratedFromCloud: number }> {
  const mirrors = {
    cookieClaims: saveGatedMirror(firestoreMirror(COOKIE_STORE_OWNERS_DOC, validateCookieStoreClaims)),
    sessionOwners: saveGatedMirror(firestoreMirror(SESSION_OWNERS_DOC, validateSessionOwners)),
    pairings: saveGatedMirror(firestoreMirror(PAIRING_REGISTRY_DOC, validatePairingRegistry)),
    liveSessions: saveGatedMirror(firestoreMirror(LIVE_SESSION_OWNERS_DOC, validateLiveSessionOwners)),
    jobs: saveGatedMirror(firestoreMirror(BACKGROUND_JOBS_DOC, validateBackgroundJobs)),
    browseJobs: saveGatedMirror(firestoreMirror(BROWSE_JOBS_DOC, validateBrowseJobs)),
  };
  setCookieStoreOwnersMirror(mirrors.cookieClaims);
  setSessionOwnersMirror(mirrors.sessionOwners);
  setPairingRegistryMirror(mirrors.pairings);
  setLiveSessionOwnersMirror(mirrors.liveSessions);
  setJobsMirror(mirrors.jobs);
  setBrowseJobsMirror(mirrors.browseJobs);

  let hydratedFromCloud = 0;
  const steps: Array<Promise<{ settled: boolean; fromCloud: boolean }>> = [
    hydrateCookieStoreClaimsFromCloud(),
    hydrateSessionOwnersFromCloud(),
    hydratePairingRegistryFromCloud(),
    hydrateLiveSessionOwnersFromCloud(),
    hydrateJobsFromCloud(),
    hydrateBrowseJobsFromCloud(),
  ];
  let timedOut = false;
  const results = await Promise.race([
    Promise.allSettled(steps),
    new Promise<[]>((resolve) => setTimeout(() => { timedOut = true; resolve([]); }, 15000)),
  ]);
  if (timedOut) console.error('[startup] Durable registries: hydration still running after 15s — registries stay unsettled/gated until each load lands; count below is partial.');
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value.fromCloud) hydratedFromCloud++;
  }
  if (mirrors.cookieClaims || mirrors.sessionOwners || mirrors.pairings || mirrors.liveSessions || mirrors.jobs || mirrors.browseJobs) {
    console.log(`[startup] Durable registries: ${String(hydratedFromCloud)}/6 hydrated from Firestore (0 = file-only / no cloud record yet).`);
  }
  return { hydratedFromCloud };
}
