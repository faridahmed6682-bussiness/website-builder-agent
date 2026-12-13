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
//   nexus_users/{uid}/server-state/{cookie-store-owners,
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
import { getCloudUid, getFirestoreDb } from './durableMemory.ts';
import type { CloudMirror } from './cloudMirror.ts';
import {
  hydrateCookieStoreClaimsFromCloud,
  hydrateLiveSessionOwnersFromCloud,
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
  for (const [id, rec] of Object.entries(value).slice(0, 200)) {
    if (!isRecord(rec) || typeof rec.workerUrl !== 'string' || typeof rec.createdAtMs !== 'number') continue;
    out[id] = rec as unknown as BrowseJobRecord;
  }
  return out;
}

const SCHEMA_VERSION = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strict shape check for one claim record ({ owner: string,
 * claimedAt: number }) — anything else is not a record. */
function toClaimRecord(value: unknown): { owner: string; claimedAt: number } | null {
  if (!isRecord(value) || typeof value.owner !== 'string' || !value.owner) return null;
  return {
    owner: value.owner,
    claimedAt: typeof value.claimedAt === 'number' && Number.isFinite(value.claimedAt) ? value.claimedAt : 0,
  };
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
  return { google, site };
}

/** Validate a stored session-owners payload ({ [sessionId]: { owner,
 * createdAt } }), or null on a wrong shape. */
export function validateSessionOwners(value: unknown): SessionOwnersSnapshot | null {
  if (!isRecord(value)) return null;
  const out: SessionOwnersSnapshot = {};
  for (const [id, rec] of Object.entries(value)) {
    if (!isRecord(rec) || typeof rec.owner !== 'string' || !rec.owner) return null;
    out[id] = {
      owner: rec.owner,
      createdAt: typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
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
  if (!isRecord(value)) return null;
  const out: PairingRegistrySnapshot = {};
  for (const [id, rec] of Object.entries(value)) {
    if (!isRecord(rec) || typeof rec.createdAt !== 'number') return null;
    const entry: PairingRegistrySnapshot[string] = {
      createdAt: rec.createdAt,
      lastSeenAt: typeof rec.lastSeenAt === 'number' ? rec.lastSeenAt : rec.createdAt,
    };
    if (typeof rec.revokedAt === 'number') entry.revokedAt = rec.revokedAt;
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
  const out: LiveSessionOwnersSnapshot = {};
  for (const [id, rec] of Object.entries(value)) {
    if (!isRecord(rec) || typeof rec.owner !== 'string' || !rec.owner) return null;
    out[id] = {
      owner: rec.owner,
      createdAtMs: typeof rec.createdAtMs === 'number' && Number.isFinite(rec.createdAtMs) ? rec.createdAtMs : 0,
      // R2-P3-S07-M4: keep workerUrl — dropping it routed a
      // secondary-worker live session at the primary after redeploy.
      ...(typeof rec.workerUrl === 'string' && rec.workerUrl ? { workerUrl: rec.workerUrl } : {}),
    };
  }
  return out;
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
  // R2-P3-S06-M1: remember WHY load() returned null (see cloudMirror.ts).
  let loadOutcome: 'record' | 'empty' | 'unknown' | null = null;
  return {
    lastLoadOutcome: () => loadOutcome,
    async load(): Promise<{ updatedAtMs: number; data: T } | null> {
      try {
        const snap = await ref.get();
        if (!snap.exists) { loadOutcome = 'empty'; return null; }
        const raw = snap.data() ?? {};
        if (!isRecord(raw)) { loadOutcome = 'unknown'; return null; }
        const updatedAtMs = typeof raw.updatedAtMs === 'number' && Number.isFinite(raw.updatedAtMs)
          ? raw.updatedAtMs
          : 0;
        const data = validate(raw.data);
        if (data === null) { loadOutcome = 'unknown'; return null; }
        loadOutcome = 'record';
        return { updatedAtMs, data };
      } catch (err: unknown) {
        // R2-P3-S07-H2/H3 + S06-M1: record the unknown outcome AND
        // throw — the hydrate stays unsettled (no settle-on-guess,
        // no push over an unread record) and outcome-probing
        // callers see 'unknown', never a provably-empty registry.
        loadOutcome = 'unknown';
        console.error(`[durable-registries] Cloud load failed for ${docId} (registry stays unsettled, file fallback serves):`, err instanceof Error ? err.message : 'unknown error');
        throw err;
      }
    },
    async save(data: T, updatedAtMs: number): Promise<void> {
      try {
        await ref.set({ updatedAtMs, schemaVersion: SCHEMA_VERSION, data }, { merge: false });
      } catch (err: unknown) {
        // Best-effort: the file still holds the snapshot.
        // R2-P2-S07-L3: log it (value-free) — a silently failing save
        // (e.g. the document outgrowing Firestore's 1 MiB limit) meant
        // revocations stopped being durable with no signal anywhere.
        console.error(`[durable-registries] Cloud save failed for ${docId} (file copy kept):`, err instanceof Error ? err.message : 'unknown error');
      }
    },
    async delete(): Promise<void> {
      try {
        await ref.delete();
      } catch {
        // Best-effort: the file still holds the snapshot, and the
        // next prune retries the delete.
      }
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
    // R2-P3-S06-M1: pass the outcome probe through the gate wrapper.
    lastLoadOutcome: () => mirror.lastLoadOutcome?.() ?? null,
    async load(): Promise<{ updatedAtMs: number; data: T } | null> {
      const result = await mirror.load();
      loadSettled = true;
      return result;
    },
    async save(data: T, updatedAtMs: number): Promise<void> {
      if (!loadSettled) return;
      await mirror.save(data, updatedAtMs);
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
  const results = await Promise.race([
    Promise.allSettled(steps),
    new Promise<[]>((resolve) => setTimeout(() => { resolve([]); }, 15000)),
  ]);
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value.fromCloud) hydratedFromCloud++;
  }
  if (mirrors.cookieClaims || mirrors.sessionOwners || mirrors.pairings || mirrors.liveSessions || mirrors.jobs || mirrors.browseJobs) {
    console.log(`[startup] Durable registries: ${String(hydratedFromCloud)}/6 hydrated from Firestore (0 = file-only / no cloud record yet).`);
  }
  return { hydratedFromCloud };
}
