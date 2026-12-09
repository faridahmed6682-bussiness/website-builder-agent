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
const DB_VERSION = 3;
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
      reject(new Error('IndexedDB upgrade blocked by an open connection in another tab'));
    };

    request.onsuccess = () => {
      const db = request.result;
      openDatabases.add(db);
      // If a newer version opens elsewhere, close promptly so its
      // upgrade transaction is not blocked on this connection.
      db.onversionchange = () => { closeDB(db); };
      resolve(db);
    };
    request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
  });
}

export async function getAllSessions(): Promise<ChatSession[]> {
  try {
    const db = await openDB();
    try {
      return await new Promise<ChatSession[]>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.getAll() as IDBRequest<ChatSession[]>;
        let results: ChatSession[] = [];
        request.onsuccess = () => {
          results = request.result;
          // Sort descending by updatedAt
          results.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        };
        request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
        // Request success is not a commit — resolve only when the
        // transaction completes (slice-24 L2).
        transaction.oncomplete = () => { resolve(results); };
        transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
        transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
      });
    } finally { closeDB(db); }
  } catch (err) {
    console.warn('IndexedDB getAllSessions failed, falling back to localStorage:', err);
    try {
      const raw = localStorage.getItem('nexus_sessions_fallback');
      return raw ? (JSON.parse(raw) as ChatSession[]) : [];
    } catch {
      return [];
    }
  }
}

export async function getSession(id: string): Promise<ChatSession | null> {
  try {
    const db = await openDB();
    try {
      return await new Promise<ChatSession | null>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readonly');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.get(id) as IDBRequest<ChatSession | undefined>;
        let result: ChatSession | null = null;
        request.onsuccess = () => { result = request.result ?? null; };
        request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
        transaction.oncomplete = () => { resolve(result); };
        transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
        transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
      });
    } finally { closeDB(db); }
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

export async function saveSession(session: ChatSession): Promise<void> {
  try {
    const db = await openDB();
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.put(session);
        // Do NOT resolve on request success — the put is only queued
        // until the transaction commits (slice-24 L2).
        request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
        transaction.oncomplete = () => { resolve(); };
        transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
        transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
      });
    } finally { closeDB(db); }
    return;
  } catch (err) {
    console.warn('IndexedDB saveSession failed, saving to fallback:', err);
    try {
      const all = await getAllSessions();
      const idx = all.findIndex(s => s.id === session.id);
      if (idx >= 0) {
        all[idx] = session;
      } else {
        all.unshift(session);
      }
      localStorage.setItem('nexus_sessions_fallback', JSON.stringify(all));
    } catch {
      // Fallback write failed (e.g. storage full or unavailable);
      // the session change is dropped silently.
    }
  }
}

export async function deleteSession(id: string): Promise<void> {
  try {
    const db = await openDB();
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, 'readwrite');
        const store = transaction.objectStore(STORE_NAME);
        const request = store.delete(id);
        request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
        transaction.oncomplete = () => { resolve(); };
        transaction.onerror = () => { reject(transaction.error ?? new Error('IndexedDB request failed')); };
        transaction.onabort = () => { reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
      });
    } finally { closeDB(db); }
    return;
  } catch (err) {
    console.warn('IndexedDB deleteSession failed:', err);
    try {
      const all = await getAllSessions();
      const filtered = all.filter(s => s.id !== id);
      localStorage.setItem('nexus_sessions_fallback', JSON.stringify(filtered));
    } catch {
      // Fallback write failed (e.g. storage full or unavailable);
      // the stale fallback entry is left in place.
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
      const request = transaction.objectStore(CHECKPOINT_STORE).put(cp);
      request.onerror = () => { reject(request.error ?? new Error('IndexedDB request failed')); };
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
  lastCheckpointKeyMs.set(sessionId, ms);
  return `${sessionId}::${String(ms)}`;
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
