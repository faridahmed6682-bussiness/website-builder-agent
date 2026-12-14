import { ActionStep } from '../types/secrets';

/** One part of a stored chat message — the only field db.ts reads is `text`. */
export interface StoredMessagePart {
  text?: string;
}

/** One stored chat message — db.ts only reads `role` and `parts`.
 * Callers pass their richer ChatMessage shapes; those are assignable here. */
export interface StoredChatMessage {
  role?: string;
  parts?: StoredMessagePart[];
}

export interface PersistedProjectFiles {
  exists: boolean;
  isReactProject: boolean;
  template?: string;
  entry?: string;
  dependencies: Record<string, string>;
  files: Record<string, string>;
  filePaths: string[];
  truncated?: boolean;
  /** C20-M7: files the capture skipped (binary/symlink/oversize). */
  skippedFiles?: string[];
  updatedAt?: number;
}

export interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: StoredChatMessage[];
  mode?: string;
  generatedHtml?: string;
  previewUrl?: string;
  modifiedFiles?: string[];
  actionSteps?: ActionStep[];
  projectFiles?: PersistedProjectFiles;
  ownerUid?: string;
  /** C20-M7: cloud copy was truncated by server caps. */
  truncatedMessages?: boolean;
  truncatedActionSteps?: boolean;
  /** C20-M1: cloud doc version for CAS saves. */
  version?: number;
}

export interface Checkpoint {
  /** Keyed by session id — one checkpoint per session (latest wins). */
  id: string;
  savedAt: number;
  messages: StoredChatMessage[];
  currentSessionHtml: string | null;
  modifiedFiles: string[];
  actionSteps: ActionStep[];
  /** R4 M4: snapshot of the checkpointed sub-pages' contents, keyed
   * by project-relative name (e.g. 'booking.html', 'business.js') —
   * index.html is already carried by currentSessionHtml, so it is
   * never stored here. Without this, restore was entry-page-only
   * and silently mixed the old index with newer sub-pages. Text
   * files only; old checkpoints simply have no `files` field. */
  files?: Record<string, string>;
}

/** One saved entry in a session's checkpoint history (Phase 6, H2): the
 * same snapshot shape as Checkpoint, plus the session it belongs to and a
 * short human label (the last user message, truncated). The history keeps
 * the newest entries per session; the latest-wins Checkpoint above is
 * untouched — it stays the single restore target of the Restore button. */
export interface CheckpointHistoryEntry {
  /** `${sessionId}::${savedAt}` — unique per save. */
  key: string;
  sessionId: string;
  savedAt: number;
  label: string;
  messages: StoredChatMessage[];
  currentSessionHtml: string | null;
  modifiedFiles: string[];
  actionSteps: ActionStep[];
  /** R4 M4: same sub-page snapshot as Checkpoint.files (see above). */
  files?: Record<string, string>;
}

/** R4 M4: what a checkpoint restore did on disk — the caller toasts
 * from this, so a partial restore can never claim full success. */
export interface CheckpointRestoreResult {
  written: boolean;
  reason?: string;
  /** Sub-pages written back from the checkpoint snapshot. */
  restoredFiles?: string[];
  /** Non-index modified files NOT restored (no snapshot for them, or
   * their write failed) — they stay as they are on disk. */
  skippedFiles?: string[];
  /** R5 L5: files added AFTER the checkpoint (in the live file list
   * but in neither the snapshot nor the checkpoint's modifiedFiles)
   * — left on disk by the restore and kept tracked, never deleted. */
  extraFiles?: string[];
}

const ACTION_STEP_KINDS = new Set([
  'command', 'thought', 'tool', 'file', 'read', 'edit', 'build', 'qc', 'restart', 'respond', 'agent',
]);

/** R2-P3-S27-L4: narrow untrusted action steps field by field —
 * rows without a string id/kind/label are dropped, optional fields
 * survive only with the right type, unknown fields are stripped.
 * Callers render label/toolName/filePath/details directly, so a
 * corrupt record must not reach React as an object child. Shared by
 * the cloud-session and turn-status parsers. */
export function parseActionSteps(value: unknown): ActionStep[] {
  if (!Array.isArray(value)) return [];
  const out: ActionStep[] = [];
  for (const row of value) {
    if (typeof row !== 'object' || row === null) continue;
    const r = row as Record<string, unknown>;
    if (typeof r.id !== 'string' || !r.id) continue;
    if (typeof r.kind !== 'string' || !ACTION_STEP_KINDS.has(r.kind)) continue;
    if (typeof r.label !== 'string') continue;
    const step: ActionStep = { id: r.id, kind: r.kind as ActionStep['kind'], label: r.label };
    if (r.status === 'running' || r.status === 'done' || r.status === 'error') step.status = r.status;
    if (typeof r.toolName === 'string') step.toolName = r.toolName;
    if (typeof r.filePath === 'string') step.filePath = r.filePath;
    if (typeof r.durationSec === 'number' && Number.isFinite(r.durationSec)) step.durationSec = r.durationSec;
    if (typeof r.timestamp === 'number' && Number.isFinite(r.timestamp)) step.timestamp = r.timestamp;
    if (typeof r.details === 'string') step.details = r.details;
    if (typeof r.output === 'string') step.output = r.output;
    if (typeof r.isError === 'boolean') step.isError = r.isError;
    out.push(step);
  }
  return out;
}

/** R4 M4: project-relative name of a modifiedFiles entry — entries
 * arrive as `/projects/<session>/booking.html`, `projects/<session>/booking.html`
 * or a bare `booking.html`. Returns '' for unsafe names (path escape). */
export function checkpointFileName(entry: string): string {
  // Strip a leading `projects/` prefix, then — if what follows still
  // has a `/` — the session-id segment after it. The session-less
  // legacy entry `projects/index.html` has no session segment, so
  // stripping `projects/` alone must leave `index.html` (the old
  // `^projects\/[^/]+\/` strip required a trailing `/` after the
  // segment and returned the whole `projects/index.html` instead).
  const stripped = (entry || '').replace(/^\/+/, '');
  let rel = stripped;
  if (stripped.startsWith('projects/')) {
    const rest = stripped.slice('projects/'.length);
    const slash = rest.indexOf('/');
    rel = slash >= 0 ? rest.slice(slash + 1) : rest;
  }
  if (!rel || rel.includes('..')) return '';
  return rel;
}

/** R4 M4: the non-index sub-pages a checkpoint claims to cover, as
 * project-relative names, de-duplicated, in first-seen order. */
export function checkpointSubPages(modifiedFiles: string[]): string[] {
  const out: string[] = [];
  for (const entry of modifiedFiles) {
    const name = checkpointFileName(entry);
    if (name && name !== 'index.html' && !out.includes(name)) out.push(name);
  }
  return out;
}

/** R5 L5: files added after the checkpoint — present in the live
 * file list but in neither the checkpoint's snapshot nor its
 * modifiedFiles. The restore writes back only snapshotted pages,
 * so these stay on disk; the caller must keep them tracked (never
 * drop them from modifiedFiles) and report them, never delete
 * them silently — they may be the user's new work. */
export function checkpointExtraFiles(
  liveModifiedFiles: string[],
  cp: { files?: Record<string, string>; modifiedFiles: string[] },
): string[] {
  const snapshotNames = Object.keys(cp.files || {});
  const cpNames = checkpointSubPages(cp.modifiedFiles);
  return checkpointSubPages(liveModifiedFiles).filter(
    (n) => !snapshotNames.includes(n) && !cpNames.includes(n),
  );
}

/** Max history entries kept per session — older saves are pruned on write. */
export const CHECKPOINT_HISTORY_CAP = 10;

const DB_NAME = 'nexus_ai_studio_db';
const DB_VERSION = 4;
const TOMBSTONE_STORE = 'sessionTombstones';
const STORE_NAME = 'sessions';
const CHECKPOINT_STORE = 'checkpoints';
const CHECKPOINT_HISTORY_STORE = 'checkpointHistory';

/** Connections opened by openDB and not yet closed — tracked so a
 * version upgrade in another tab can close them instead of blocking
 * forever (slice-24 L1). Every helper below closes its connection
 * once its transaction settles; this set only ever holds connections
 * whose transaction is still in flight. */
const openDatabases = new Set<IDBDatabase>();

/** Close one tracked connection (no-op when already closed). */
function closeDB(db: IDBDatabase): void {
  openDatabases.delete(db);
  try { db.close(); } catch { /* already closed */ }
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // R2-P2-S27-L2: onblocked rejects, but the open request is not
    // cancelled — when the other tab closes, onsuccess still fires.
    // Track settlement so that late connection is closed at once
    // instead of leaking (an untracked connection blocks the next
    // version upgrade from another tab indefinitely).
    let settled = false;
    if (typeof window === 'undefined') {
      reject(new Error('IndexedDB not supported in this environment'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event: IDBVersionChangeEvent) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      // v2: checkpoints — one saved snapshot per session (C-MED-9).
      if (!db.objectStoreNames.contains(CHECKPOINT_STORE)) {
        db.createObjectStore(CHECKPOINT_STORE, { keyPath: 'id' });
      }
      // v4 (C20-H2): delete tombstones — a stale tab's autosave must
      // not resurrect a deleted session in IndexedDB.
      if (!db.objectStoreNames.contains(TOMBSTONE_STORE)) {
        db.createObjectStore(TOMBSTONE_STORE, { keyPath: 'id' });
      }
      // v3: checkpoint history — every save kept, newest first (Phase 6, H2).
      if (!db.objectStoreNames.contains(CHECKPOINT_HISTORY_STORE)) {
        const historyStore = db.createObjectStore(CHECKPOINT_HISTORY_STORE, { keyPath: 'key' });
        historyStore.createIndex('sessionId', 'sessionId', { unique: false });
      }
    };

    // A version upgrade in another tab blocks while this tab holds an
    // open connection — reject instead of hanging forever, so callers
    // fall back (localStorage / toast) instead of sitting on an empty
    // chat with no error and no timeout.
    request.onblocked = () => {
      settled = true;
      reject(new Error('IndexedDB upgrade blocked by an open connection in another tab'));
    };

    request.onsuccess = () => {
      const db = request.result;
      if (settled) {
        try { db.close(); } catch { /* already closed */ }
        return;
      }
      settled = true;
      openDatabases.add(db);
      // If a newer version opens elsewhere, close promptly so its
      // upgrade transaction is not blocked on this connection.
      db.onversionchange = () => { closeDB(db); };
      resolve(db);
    };
    request.onerror = () => {
      if (settled) return;
      settled = true;
      reject(request.error ?? new Error('IndexedDB request failed'));
    };
  });
}

// ---- localStorage fallback (R2-P2-S27-M3) -------------------------------
// Saves/deletes land in `nexus_sessions_fallback` only while IndexedDB
// throws; deletes also record a tombstone. The fallback used to never
// be invalidated: once IDB recovered, outage changes vanished, and a
// later IDB failure resurrected the stale snapshot wholesale. Now the
// first successful IDB read reconciles it (merge, newest updatedAt
// wins, tombstones delete) and clears both keys, so a fallback
// snapshot never outlives a successful IDB read/write.
const FALLBACK_KEY = 'nexus_sessions_fallback';
const FALLBACK_DELETED_KEY = 'nexus_sessions_fallback_deleted';

/** B20-M8: cross-tab invalidation — other tabs reload the session
 * list instead of holding (and re-saving) a stale copy. */
let sessionChannel: BroadcastChannel | null = null;
function notifySessionsChanged(id: string): void {
  try {
    sessionChannel ??= typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('nexus-sessions') : null;
    sessionChannel?.postMessage({ id, at: Date.now() });
  } catch { /* unsupported */ }
}
export function onSessionsChangedElsewhere(cb: (id: string) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  const ch = new BroadcastChannel('nexus-sessions');
  ch.onmessage = (ev: MessageEvent) => {
    const id = (ev.data as { id?: unknown } | null)?.id;
    if (typeof id === 'string') cb(id);
  };
  return () => ch.close();
}

/** Parse the fallback snapshot — untrusted localStorage JSON, so a
 * non-array / malformed rows yield [] / are dropped instead of being
 * cast to ChatSession[] (R2-P2-S27-L8). */
/** C20-L2: hash-keyed bounded corrupt preservation; the source key
 * is removed in finally even when preserving throws (quota), so a
 * corrupt blob is not re-preserved on every read forever. */
function preserveCorruptFallback(raw: string): void {
  try {
    let h = 2166136261;
    for (let i = 0; i < raw.length; i += 1) { h ^= raw.charCodeAt(i); h = Math.imul(h, 16777619); }
    const key = `${FALLBACK_KEY}_corrupt_${(h >>> 0).toString(16)}`;
    if (localStorage.getItem(key) === null) localStorage.setItem(key, raw);
    // Bound: keep at most 3 preserved blobs.
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(`${FALLBACK_KEY}_corrupt`)) keys.push(k);
    }
    for (const k of keys.slice(0, Math.max(0, keys.length - 3))) localStorage.removeItem(k);
  } catch { /* quota — source still cleared below */ } finally {
    try { localStorage.removeItem(FALLBACK_KEY); } catch { /* blocked */ }
  }
}

export function parseFallbackSessions(raw: string | null): ChatSession[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    // C20-L2: non-array / malformed rows are preserved, not dropped.
    if (!Array.isArray(parsed)) { preserveCorruptFallback(raw); return []; }
    const valid = parsed.filter((row): row is ChatSession =>
      typeof row === 'object' && row !== null &&
      typeof (row as ChatSession).id === 'string' && (row as ChatSession).id !== '' &&
      typeof (row as ChatSession).title === 'string' &&
      typeof (row as ChatSession).createdAt === 'number' &&
      typeof (row as ChatSession).updatedAt === 'number' &&
      Array.isArray((row as ChatSession).messages));
    if (valid.length !== parsed.length) preserveCorruptFallback(raw);
    return valid;
  } catch {
    preserveCorruptFallback(raw);
    console.warn('[db] corrupt localStorage fallback preserved once under the _corrupt key and cleared');
    return [];
  }
}

function parseFallbackDeleted(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string' && id !== '');
  } catch {
    return [];
  }
}

/** Does the outage-fallback copy beat the IDB copy? Newer updatedAt
 * wins; on an exact tie a DIFFERING fallback copy also wins
 * (R2-P3-S27-M2: an outage edit in the same millisecond as the IDB
 * copy was discarded by the strict-> rule and then cleared). An
 * identical tie keeps the IDB copy. */
export function fallbackSessionWins(
  fallback: ChatSession,
  idb: ChatSession | undefined,
): boolean {
  if (!idb) return true;
  const fbAt = fallback.updatedAt || 0;
  const idbAt = idb.updatedAt || 0;
  if (fbAt !== idbAt) return fbAt > idbAt;
  // C20-M8: equal timestamp + differing content must NOT overwrite —
  // neither copy is provably newer; keep the stored (IDB) one.
  return false;
}

/** Merge IDB sessions with the outage fallback: tombstoned ids are
 * gone, otherwise the newest updatedAt copy wins. Sorted newest
 * first, like getAllSessions. */
export function mergeFallbackSessions(
  idbSessions: ChatSession[],
  fallbackSessions: ChatSession[],
  deletedIds: string[],
): ChatSession[] {
  const deleted = new Set(deletedIds);
  const byId = new Map<string, ChatSession>();
  for (const session of idbSessions) {
    if (!deleted.has(session.id)) byId.set(session.id, session);
  }
  for (const session of fallbackSessions) {
    if (deleted.has(session.id)) continue;
    if (fallbackSessionWins(session, byId.get(session.id))) {
      byId.set(session.id, session);
    }
  }
  return [...byId.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/** R2-P3-S27-M2: the fallback sessions a reconcile must actually put,
 * judged against the FRESH rows read inside the reconcile's own
 * readwrite transaction — a save/delete that committed after the
 * caller's snapshot is reflected in `freshRows` (and its fallback
 * entry already pruned), so it can no longer be rolled back or
 * resurrected by a stale winner. */
export function selectFallbackWinners(
  freshRows: ChatSession[],
  fallbackSessions: ChatSession[],
  deletedIds: string[],
): ChatSession[] {
  const deleted = new Set(deletedIds);
  const freshById = new Map(freshRows.map((session) => [session.id, session]));
  return fallbackSessions.filter(
    (session) => !deleted.has(session.id) && fallbackSessionWins(session, freshById.get(session.id)),
  );
}

/** R2-P3-S27-M2: what remains of the fallback after a reconcile
 * applied `snapshot`. Only entries that were actually applied are
 * removed: if the fallback changed during the reconcile (a new
 * outage write landed), its new sessions stay, and tombstones are
 * kept for the next reconcile rather than cleared unseen. */
export function pruneAppliedFallback(
  current: { sessions: ChatSession[]; deletedIds: string[] },
  snapshot: { sessions: ChatSession[]; deletedIds: string[] },
  appliedSessions: ChatSession[],
): { sessions: ChatSession[]; deletedIds: string[] } {
  const unchanged =
    JSON.stringify(current.sessions) === JSON.stringify(snapshot.sessions) &&
    JSON.stringify(current.deletedIds) === JSON.stringify(snapshot.deletedIds);
  if (unchanged) return { sessions: [], deletedIds: [] };
  const appliedAt = new Map(appliedSessions.map((s) => [s.id, s.updatedAt]));
  return {
    sessions: current.sessions.filter(
      (s) => !(appliedAt.has(s.id) && appliedAt.get(s.id) === s.updatedAt),
    ),
    deletedIds: current.deletedIds,
  };
}

interface FallbackState {
  sessions: ChatSession[];
  deletedIds: string[];
  present: boolean;
}

function readFallback(): FallbackState {
  try {
    const rawSessions = localStorage.getItem(FALLBACK_KEY);
    const rawDeleted = localStorage.getItem(FALLBACK_DELETED_KEY);
    return {
      sessions: parseFallbackSessions(rawSessions),
      deletedIds: parseFallbackDeleted(rawDeleted),
      present: rawSessions !== null || rawDeleted !== null,
    };
  } catch {
    return { sessions: [], deletedIds: [], present: false };
  }
}

function clearFallback(): void {
  try { localStorage.removeItem('nexus_sessions_fallback'); } catch { /* blocked storage */ }
  try { localStorage.removeItem(FALLBACK_DELETED_KEY); } catch { /* blocked storage */ }
}

/** Persist a remaining fallback state (empty = clear both keys). */
function writeFallbackState(state: { sessions: ChatSession[]; deletedIds: string[] }): void {
  if (state.sessions.length === 0 && state.deletedIds.length === 0) {
    clearFallback();
    return;
  }
  try {
    localStorage.setItem(FALLBACK_KEY, JSON.stringify(state.sessions));
    localStorage.setItem(FALLBACK_DELETED_KEY, JSON.stringify(state.deletedIds));
  } catch { /* blocked storage — next reconcile retries */ }
}

/** After a successful IDB save/delete of one session, drop its stale
 * fallback copy (and any tombstone) so a later reconcile cannot undo
 * the write. Other sessions' outage changes stay for reconciliation. */
function pruneFallbackEntry(id: string): void {
  const fallback = readFallback();
  if (!fallback.present) return;
  const sessions = fallback.sessions.filter((session) => session.id !== id);
  const deletedIds = fallback.deletedIds.filter((deletedId) => deletedId !== id);
  try {
    if (sessions.length === 0 && deletedIds.length === 0) {
      clearFallback();
      return;
    }
    localStorage.setItem(FALLBACK_KEY, JSON.stringify(sessions));
    localStorage.setItem(FALLBACK_DELETED_KEY, JSON.stringify(deletedIds));
  } catch { /* blocked storage — reconcile still merges newest-wins */ }
}

/** Delete a session + its checkpoint + checkpoint history in one
 * transaction (R2-P2-S27-L3: delete used to leave the full chat/HTML
 * in the checkpoint stores forever). */
function deleteSessionStores(db: IDBDatabase, id: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(
      [STORE_NAME, CHECKPOINT_STORE, CHECKPOINT_HISTORY_STORE, TOMBSTONE_STORE],
      'readwrite',
    );
    transaction.objectStore(STORE_NAME).delete(id);
    // C20-H2: tombstone in the same transaction.
    transaction.objectStore(TOMBSTONE_STORE).put({ id, deletedAt: Date.now() });
    transaction.objectStore(CHECKPOINT_STORE).delete(id);
    const historyRequest = transaction
      .objectStore(CHECKPOINT_HISTORY_STORE)
      .index('sessionId')
      .getAll(id) as IDBRequest<CheckpointHistoryEntry[]>;
    historyRequest.onsuccess = () => {
      const historyStore = transaction.objectStore(CHECKPOINT_HISTORY_STORE);
      for (const entry of historyRequest.result) historyStore.delete(entry.key);
    };
    transaction.oncomplete = () => { resolve(); };
    transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
    transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
  });
}

export async function getAllSessions(): Promise<ChatSession[]> {
  try {
    const db = await openDB();
    try {
      const results = await new Promise<ChatSession[]>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.getAll() as IDBRequest<ChatSession[]>;
        let rows: ChatSession[] = [];
        request.onsuccess = () => {
          rows = (request.result as unknown[]).filter((r): r is ChatSession => typeof r === 'object' && r !== null && typeof (r as ChatSession).id === 'string' && Array.isArray((r as ChatSession).messages));
          // Sort descending by updatedAt
          rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        };
        request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
        // Request success is not a commit — resolve only when the
        // transaction completes (slice-24 L2).
        transaction.oncomplete = () => { resolve(rows); };
        transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
        transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
      });
      // R2-P2-S27-M3: IDB is back — reconcile any outage fallback
      // into IDB once, then clear what was applied.
      const fallback = readFallback();
      if (!fallback.present) {
        // C20-H2: hide tombstoned rows even if a stale save landed.
        try {
          const tombs = await new Promise<string[]>((resolve, reject) => {
            const tx = db.transaction(TOMBSTONE_STORE, 'readonly');
            const req = tx.objectStore(TOMBSTONE_STORE).getAll() as IDBRequest<Array<{ id: string }>>;
            let ids: string[] = [];
            req.onsuccess = () => { ids = req.result.map((r) => r.id); };
            req.onerror = () => { reject(req.error ?? new Error('idb')); };
            tx.oncomplete = () => { resolve(ids); };
            tx.onerror = () => { reject(tx.error ?? new Error('idb')); };
          });
          if (tombs.length) { const dead = new Set(tombs); return results.filter((r) => !dead.has(r.id)); }
        } catch { /* tombstone read best-effort */ }
        return results;
      }
      try {
        // R2-P3-S27-M2: reconcile inside ONE readwrite transaction
        // that re-reads the current rows AND the fallback before
        // putting anything. The old snapshot-then-write shape raced
        // concurrent saves/deletes: a save landing during the await
        // was rolled back by the stale winner put, a delete was
        // resurrected by it, and clearFallback() then discarded
        // entries never applied. Inside the transaction, other
        // readwrite transactions serialise either before it (their
        // rows are the fresh rows, their fallback entries already
        // pruned) or after it (they overwrite the reconcile).
        return await new Promise<ChatSession[]>((resolve, reject) => {
          const transaction = db.transaction(
            [STORE_NAME, CHECKPOINT_STORE, CHECKPOINT_HISTORY_STORE],
            'readwrite',
          );
          const store = transaction.objectStore(STORE_NAME);
          const request = store.getAll() as IDBRequest<ChatSession[]>;
          let merged: ChatSession[] = results;
          let snapshot: FallbackState | null = null;
          let appliedSessions: ChatSession[] = [];
          request.onsuccess = () => {
            const freshRows = request.result;
            snapshot = readFallback();
            if (!snapshot.present) {
              merged = [...freshRows].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
              return;
            }
            merged = mergeFallbackSessions(freshRows, snapshot.sessions, snapshot.deletedIds);
            appliedSessions = selectFallbackWinners(freshRows, snapshot.sessions, snapshot.deletedIds);
            for (const session of appliedSessions) store.put(session);
            for (const deletedId of snapshot.deletedIds) {
              store.delete(deletedId);
              transaction.objectStore(CHECKPOINT_STORE).delete(deletedId);
              const historyRequest = transaction
                .objectStore(CHECKPOINT_HISTORY_STORE)
                .index('sessionId')
                .getAll(deletedId) as IDBRequest<CheckpointHistoryEntry[]>;
              historyRequest.onsuccess = () => {
                const historyStore = transaction.objectStore(CHECKPOINT_HISTORY_STORE);
                for (const entry of historyRequest.result) historyStore.delete(entry.key);
              };
            }
          };
          request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
          transaction.oncomplete = () => {
            // Clear only what was actually applied; anything that
            // landed in the fallback during the reconcile stays.
            if (snapshot?.present) {
              writeFallbackState(pruneAppliedFallback(readFallback(), snapshot, appliedSessions));
            }
            resolve(merged);
          };
          transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
          transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
        });
      } catch (err) {
        // Reconcile write failed — keep the fallback for the next
        // successful read, but still return the merged view.
        console.warn('IndexedDB fallback reconcile failed, keeping fallback:', err);
        return mergeFallbackSessions(results, fallback.sessions, fallback.deletedIds);
      }
    } finally { closeDB(db); }
  } catch (err) {
    console.warn('IndexedDB getAllSessions failed, falling back to localStorage:', err);
    const fallback = readFallback();
    return mergeFallbackSessions([], fallback.sessions, fallback.deletedIds);
  }
}

export async function getSession(id: string): Promise<ChatSession | null> {
  try {
    const db = await openDB();
    let result: ChatSession | null;
    try {
      result = await new Promise<ChatSession | null>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.get(id) as IDBRequest<ChatSession | undefined>;
        let row: ChatSession | null = null;
        request.onsuccess = () => { row = request.result ?? null; };
        request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
        transaction.oncomplete = () => { resolve(row); };
        transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
        transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
      });
    } finally { closeDB(db); }
    // An outage save/delete may be newer than IDB until the next
    // getAllSessions reconcile (R2-P2-S27-M3).
    const fallback = readFallback();
    if (fallback.deletedIds.includes(id)) return null;
    const fallbackCopy = fallback.sessions.find((session) => session.id === id);
    if (fallbackCopy && fallbackSessionWins(fallbackCopy, result ?? undefined)) {
      return fallbackCopy;
    }
    return result;
  } catch (err) {
    console.warn('IndexedDB getSession failed, checking fallback:', err);
    try {
      const all = await getAllSessions();
      return all.find(s => s.id === id) || null;
    } catch {
      return null;
    }
  }
}

export async function saveSession(session: ChatSession): Promise<boolean> {
  // B20-M8: stale-check + put in ONE readwrite transaction (the old
  // getSession-then-put across transactions let two tabs both pass
  // the check and the older copy land last).
  try {
    const db = await openDB();
    let saved = false;
    try {
      saved = await new Promise<boolean>((resolve, reject) => {
        const transaction = db.transaction([STORE_NAME, TOMBSTONE_STORE], 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        let didSave = false;
        const tombRequest = transaction.objectStore(TOMBSTONE_STORE).get(session.id);
        tombRequest.onsuccess = () => {
          if (tombRequest.result) return; // C20-H2: deleted — never resurrect
          const getRequest = store.get(session.id) as IDBRequest<ChatSession | undefined>;
          getRequest.onsuccess = () => {
            const existing = getRequest.result;
            if (existing && (existing.updatedAt || 0) > (session.updatedAt || 0)) return;
            // C20-M8: equal timestamp, differing content → reject.
            if (existing && (existing.updatedAt || 0) === (session.updatedAt || 0)
              && JSON.stringify(existing) !== JSON.stringify(session)) return;
            didSave = true;
            const request = store.put(session);
            request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
          };
          getRequest.onerror = () => { reject(getRequest.error ?? new Error('IndexedDB request failed')); };
        };
        tombRequest.onerror = () => { reject(tombRequest.error ?? new Error('IndexedDB request failed')); };
        // Resolve only on transaction commit (slice-24 L2).
        transaction.oncomplete = () => { resolve(didSave); };
        transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
        transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
      });
    } finally { closeDB(db); }
    // C20-M8: a rejected stale save must not prune the fallback or
    // broadcast a success that never happened.
    if (!saved) return false;
    pruneFallbackEntry(session.id);
    notifySessionsChanged(session.id);
    return true;
  } catch (err) {
    console.warn('IndexedDB saveSession failed, saving to fallback:', err);
    try {
      const fallback = readFallback();
      // C20-M8/H2: fallback path honours tombstones + stale checks too.
      if (fallback.deletedIds.includes(session.id)) return false;
      const existingFb = fallback.sessions.find((s) => s.id === session.id);
      if (existingFb && (existingFb.updatedAt || 0) >= (session.updatedAt || 0)
        && JSON.stringify(existingFb) !== JSON.stringify(session)) return false;
      const sessions = fallback.sessions.filter((s) => s.id !== session.id);
      sessions.unshift(session);
      localStorage.setItem(FALLBACK_KEY, JSON.stringify(sessions));
      notifySessionsChanged(session.id);
      return true;
    } catch (fallbackErr) {
      console.error('[db] session save failed in IndexedDB AND localStorage fallback (quota?) — change not persisted:', fallbackErr);
      throw fallbackErr;
    }
  }
}

export async function deleteSession(id: string): Promise<void> {
  try {
    const db = await openDB();
    try {
      await deleteSessionStores(db, id);
    } finally { closeDB(db); }
    pruneFallbackEntry(id);
    notifySessionsChanged(id);
    return;
  } catch (err) {
    console.warn('IndexedDB deleteSession failed:', err);
    try {
      // Record a tombstone so the delete is applied to IDB (sessions
      // + checkpoints) at the next successful read, instead of the
      // session resurrecting when IDB recovers (R2-P2-S27-M3/L3).
      const fallback = readFallback();
      const sessions = fallback.sessions.filter((s) => s.id !== id);
      const deletedIds = fallback.deletedIds.includes(id)
        ? fallback.deletedIds
        : [...fallback.deletedIds, id];
      localStorage.setItem(FALLBACK_KEY, JSON.stringify(sessions));
      localStorage.setItem(FALLBACK_DELETED_KEY, JSON.stringify(deletedIds));
    } catch (fallbackErr) {
      // C20-M8: surface it — caller must not claim the delete landed.
      throw fallbackErr;
    }
  }
}

/** Duplicate a session under a new id ("remix this project", Step 14).
 * The server clone endpoint copies projects/<id>/ + the stored chat; this
 * copies the IndexedDB session so the remix opens as its own chat. */
export async function duplicateSession(source: ChatSession, newId: string, newTitle?: string): Promise<ChatSession> {
  const copy: ChatSession = {
    ...source,
    id: newId,
    title: newTitle || `Copy of ${source.title || 'Untitled Project'}`,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await saveSession(copy);
  return copy;
}

/** Save a checkpoint snapshot for a session (C-MED-9): the chat, the
 * current HTML, modified files and action steps — restorable later via
 * getCheckpoint. Overwrites the previous checkpoint for this session. */
export async function saveCheckpoint(cp: Checkpoint): Promise<void> {
  const db = await openDB();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(CHECKPOINT_STORE, 'readwrite');
      const store = transaction.objectStore(CHECKPOINT_STORE);
      // C20-L3: stale tab must not overwrite a newer checkpoint.
      const getRequest = store.get(cp.id) as IDBRequest<Checkpoint | undefined>;
      getRequest.onsuccess = () => {
        const existing = getRequest.result;
        if (existing && (existing.savedAt || 0) > (cp.savedAt || 0)) return;
        const request = store.put(cp);
        request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
      };
      getRequest.onerror = () => { reject(getRequest.error ?? new Error('IndexedDB request failed')); };
      transaction.oncomplete = () => { resolve(); };
      transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
      transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
    });
  } finally { closeDB(db); }
}

export async function getCheckpoint(sessionId: string): Promise<Checkpoint | null> {
  try {
    const db = await openDB();
    try {
      return await new Promise<Checkpoint | null>((resolve, reject) => {
        const transaction = db.transaction(CHECKPOINT_STORE, 'readonly');
        const request = transaction.objectStore(CHECKPOINT_STORE).get(sessionId) as IDBRequest<Checkpoint | undefined>;
        let result: Checkpoint | null = null;
        request.onsuccess = () => { result = request.result ?? null; };
        request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
        transaction.oncomplete = () => { resolve(result); };
        transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
        transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
      });
    } finally { closeDB(db); }
  } catch {
    return null;
  }
}

/** Pure helpers for checkpoint history (Phase 6, H2) — no IndexedDB, so
 * they are unit-tested in node like the rest of the server test suite. */

/** Monotonic per-session clock for history keys (A20 L81): two
 * checkpoints saved in the same millisecond used to collide on the
 * same key and silently lose one history entry. The key's timestamp
 * is bumped past the last key minted for that session, so keys stay
 * unique even within one millisecond (and stay time-ordered). */
const lastCheckpointKeyMs = new Map<string, number>();

/** Key for one history save — unique per session + time. */
export function checkpointHistoryKey(sessionId: string, savedAt: number): string {
  const last = lastCheckpointKeyMs.get(sessionId) ?? 0;
  const ms = Math.max(savedAt, last + 1);
  lastCheckpointKeyMs.delete(sessionId);
  lastCheckpointKeyMs.set(sessionId, ms);
  while (lastCheckpointKeyMs.size > 100) {
    const oldest = lastCheckpointKeyMs.keys().next().value;
    if (oldest === undefined) break;
    lastCheckpointKeyMs.delete(oldest);
  }
  // B20-L2: random suffix — the monotonic map resets on reload and
  // another tab mints from its own map, so ms alone could collide.
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${sessionId}::${String(ms)}::${suffix}`;
}

/** Short label for a history entry: the last user message, truncated to
 * 40 chars. Falls back to a plain word when the chat has no user message
 * yet — never an empty label, never invented content. */
export function checkpointLabelFor(messages: StoredChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const text = (m.parts ?? []).map((p) => p.text ?? '').join(' ').trim();
    if (!text) continue;
    return text.length > 40 ? `${text.slice(0, 40)}…` : text;
  }
  return 'চেকপয়েন্ট';
}

/** Newest first, capped — the same rule the IndexedDB write path applies,
 * so the list the UI shows matches what is stored. */
export function pruneCheckpointHistory(
  entries: CheckpointHistoryEntry[],
  cap: number = CHECKPOINT_HISTORY_CAP,
): CheckpointHistoryEntry[] {
  return [...entries].sort((a, b) => b.savedAt - a.savedAt).slice(0, Math.max(0, cap));
}

/** Append one save to a session's checkpoint history (Phase 6, H2).
 * The save itself always lands; pruning older entries past the cap is
 * best-effort. Throws when IndexedDB itself is unavailable — callers
 * already treat a failed checkpoint save as a toast, not a crash. */
export async function saveCheckpointHistoryEntry(entry: CheckpointHistoryEntry): Promise<void> {
  const db = await openDB();
  try {
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(CHECKPOINT_HISTORY_STORE, 'readwrite');
    const store = transaction.objectStore(CHECKPOINT_HISTORY_STORE);
    const putRequest = store.put(entry);
    putRequest.onerror = () => { reject(putRequest.error ?? new Error('IndexedDB request failed')); };
    putRequest.onsuccess = () => {
      // Prune older saves for this session past the cap (best-effort).
      const allRequest = store.index('sessionId').getAll(entry.sessionId) as IDBRequest<CheckpointHistoryEntry[]>;
      allRequest.onsuccess = () => {
        const keep = new Set(pruneCheckpointHistory(allRequest.result).map((e) => e.key));
        for (const old of allRequest.result) {
          if (!keep.has(old.key)) store.delete(old.key);
        }
        // A20 L86: do NOT resolve here — the deletes above are only
        // queued, and a tab close / crash in this window could leave
        // more than 10 rows. Resolve on transaction.oncomplete, when
        // the deletes have actually committed.
      };
      // A failed prune read leaves the transaction to complete with
      // just the put — oncomplete below still resolves.
      allRequest.onerror = () => { /* prune skipped; the put still lands */ };
    };
    transaction.oncomplete = () => { resolve(); };
    transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
  });
  } finally { closeDB(db); }
}

/** Newest-first history for one session — [] when there is none (honest
 * empty state) or when IndexedDB is unavailable. Never throws. */
export async function listCheckpointHistory(sessionId: string): Promise<CheckpointHistoryEntry[]> {
  try {
    const db = await openDB();
    try {
      return await new Promise<CheckpointHistoryEntry[]>((resolve, reject) => {
        const transaction = db.transaction(CHECKPOINT_HISTORY_STORE, 'readonly');
        const request = transaction.objectStore(CHECKPOINT_HISTORY_STORE).index('sessionId').getAll(sessionId) as IDBRequest<CheckpointHistoryEntry[]>;
        let result: CheckpointHistoryEntry[] = [];
        request.onsuccess = () => { result = pruneCheckpointHistory(request.result); };
        request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
        transaction.oncomplete = () => { resolve(result); };
        transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
        transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
      });
    } finally { closeDB(db); }
  } catch {
    return [];
  }
}

/** Delete one history entry. No-op when it does not exist. */
export async function deleteCheckpointHistoryEntry(key: string): Promise<void> {
  try {
    const db = await openDB();
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(CHECKPOINT_HISTORY_STORE, 'readwrite');
        const request = transaction.objectStore(CHECKPOINT_HISTORY_STORE).delete(key);
        request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
        transaction.oncomplete = () => { resolve(); };
        transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
        transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
      });
    } finally { closeDB(db); }
  } catch {
    // Deleting a history entry is best-effort — a missing store or a
    // failed delete never blocks the UI.
  }
}

export function generateSessionTitle(prompt: string): string {
  const clean = (prompt || '').trim().replace(/^["']|["']$/g, '');
  if (!clean) return 'New Canvas';
  if (clean.length <= 32) return clean;
  return clean.slice(0, 32) + '...';
}

export function extractHtmlFromChatMessages(messages: StoredChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'model') {
      const text = m.parts?.[0]?.text || '';
      // Look for ```html ... ```
      const htmlBlockMatch = text.match(/```html\s*([\s\S]*?)```/i);
      if (htmlBlockMatch && htmlBlockMatch[1] && htmlBlockMatch[1].length > 40) {
        return htmlBlockMatch[1].trim();
      }
      // Look for full <!DOCTYPE html> ... </html>
      const docTypeMatch = text.match(/<!DOCTYPE\s+html[\s\S]*?<\/html>/i);
      if (docTypeMatch && docTypeMatch[0]) {
        return docTypeMatch[0].trim();
      }
      // Look for <html> ... </html>
      const htmlTagMatch = text.match(/<html[\s\S]*?<\/html>/i);
      if (htmlTagMatch && htmlTagMatch[0]) {
        return htmlTagMatch[0].trim();
      }
    }
  }
  return null;
}
