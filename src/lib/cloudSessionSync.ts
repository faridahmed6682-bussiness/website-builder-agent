import { getFreshGoogleIdToken } from './useGoogleAuth';
import type { ChatSession, PersistedProjectFiles } from './db';

export interface CloudSessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  mode?: string;
  previewUrl?: string;
  hasHtml: boolean;
  hasProjectFiles: boolean;
  isReactProject: boolean;
}

const syncTimers = new Map<string, ReturnType<typeof setTimeout>>();
// R2-P2-S27-M2: per-session ordering. syncSeq is bumped by every new
// sync schedule and by delete; only the latest sequence may PUT.
// syncChains serialises PUTs per session so an older in-flight PUT
// can never land after (and overwrite) a newer one, and delete waits
// for the chain so its DELETE lands last. deletedSessions is the
// tombstone a pending/in-flight sync checks before sending — without
// it, deleting inside the 1200 ms debounce (or during a slow PUT)
// resurrected the session in Firestore.
const syncSeq = new Map<string, number>();
const syncChains = new Map<string, Promise<void>>();
const deletedSessions = new Set<string>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** R2-P2-S27-L8: narrow the server session list — malformed rows are
 * dropped, flags coerced, junk fields stripped (callers dereference
 * id/updatedAt/hasProjectFiles unconditionally). */
export function parseCloudSessionSummaries(value: unknown): CloudSessionSummary[] {
  if (!Array.isArray(value)) return [];
  const out: CloudSessionSummary[] = [];
  for (const row of value) {
    if (!isRecord(row)) continue;
    if (typeof row.id !== 'string' || !row.id) continue;
    if (typeof row.title !== 'string') continue;
    if (!isFiniteNumber(row.createdAt) || !isFiniteNumber(row.updatedAt)) continue;
    out.push({
      id: row.id,
      title: row.title,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ...(typeof row.mode === 'string' ? { mode: row.mode } : {}),
      ...(typeof row.previewUrl === 'string' ? { previewUrl: row.previewUrl } : {}),
      hasHtml: row.hasHtml === true,
      hasProjectFiles: row.hasProjectFiles === true,
      isReactProject: row.isReactProject === true,
    });
  }
  return out;
}

/** R2-P2-S27-L8: narrow a full cloud session — anything that is not
 * shaped like one (string, partial object) is null, never cast;
 * optional fields survive only with the right type. */
export function parseCloudSession(value: unknown): ChatSession | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || !value.id) return null;
  if (typeof value.title !== 'string') return null;
  if (!isFiniteNumber(value.createdAt) || !isFiniteNumber(value.updatedAt)) return null;
  if (!Array.isArray(value.messages)) return null;
  const session: ChatSession = {
    id: value.id,
    title: value.title,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    messages: value.messages.filter(isRecord) as ChatSession['messages'],
  };
  if (typeof value.mode === 'string') session.mode = value.mode;
  if (typeof value.generatedHtml === 'string') session.generatedHtml = value.generatedHtml;
  if (typeof value.previewUrl === 'string') session.previewUrl = value.previewUrl;
  if (typeof value.ownerUid === 'string') session.ownerUid = value.ownerUid;
  if (Array.isArray(value.modifiedFiles)) {
    session.modifiedFiles = value.modifiedFiles.filter((f): f is string => typeof f === 'string');
  }
  if (Array.isArray(value.actionSteps)) {
    session.actionSteps = value.actionSteps.filter(isRecord) as unknown as ChatSession['actionSteps'];
  }
  if (isRecord(value.projectFiles) && isRecord(value.projectFiles.files)) {
    session.projectFiles = value.projectFiles as unknown as PersistedProjectFiles;
  }
  return session;
}

/**
 * Sync a session (including projectFiles and code snapshots) to Firebase Firestore.
 * Automatically checks for signed-in Firebase Google Auth token.
 * Gracefully debounced to avoid flooding on rapid turns.
 */
export async function syncSessionToCloud(session: ChatSession, immediate = false): Promise<void> {
  if (!session?.id) return;
  const sessionId = session.id;
  // An explicit new sync for this id supersedes an earlier delete
  // tombstone (the session exists again); stale syncs scheduled
  // before the delete carry an older sequence and stay blocked.
  deletedSessions.delete(sessionId);
  const seq = (syncSeq.get(sessionId) ?? 0) + 1;
  syncSeq.set(sessionId, seq);

  const existingTimer = syncTimers.get(sessionId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    syncTimers.delete(sessionId);
  }

  const performSync = async () => {
    // Serialise per session: wait for any earlier PUT to settle, then
    // send only if this is still the latest schedule and the session
    // was not deleted meanwhile (R2-P2-S27-M2).
    const previous = syncChains.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
      try {
        if (deletedSessions.has(sessionId) || syncSeq.get(sessionId) !== seq) return;
        const idToken = await getFreshGoogleIdToken();
        if (!idToken) return; // User is not signed in; purely local persistence in IndexedDB
        if (deletedSessions.has(sessionId) || syncSeq.get(sessionId) !== seq) return;

        await fetch(`/api/cloud/sessions/${encodeURIComponent(sessionId)}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify(session),
        });
      } catch (err) {
        console.warn('[cloudSessionSync] Background sync note:', err);
      }
    });
    syncChains.set(sessionId, run);
    try {
      await run;
    } finally {
      if (syncChains.get(sessionId) === run) syncChains.delete(sessionId);
    }
  };

  if (immediate) {
    void performSync();
  } else {
    const timer = setTimeout(() => {
      syncTimers.delete(sessionId);
      void performSync();
    }, 1200);
    syncTimers.set(sessionId, timer);
  }
}

/**
 * Fetch all cloud sessions metadata for the signed-in user.
 */
export async function fetchCloudSessions(): Promise<CloudSessionSummary[]> {
  try {
    const idToken = await getFreshGoogleIdToken();
    if (!idToken) return [];

    const res = await fetch('/api/cloud/sessions', {
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    if (!res.ok) return [];

    const data: unknown = await res.json().catch(() => null);
    if (isRecord(data)) return parseCloudSessionSummaries(data.sessions);
    return [];
  } catch {
    return [];
  }
}

/**
 * Fetch a single full cloud session (including full projectFiles & messages) from Firestore.
 */
export async function fetchCloudSession(sessionId: string): Promise<ChatSession | null> {
  try {
    const idToken = await getFreshGoogleIdToken();
    if (!idToken) return null;

    const res = await fetch(`/api/cloud/sessions/${encodeURIComponent(sessionId)}`, {
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    if (!res.ok) return null;

    const data: unknown = await res.json().catch(() => null);
    if (isRecord(data)) return parseCloudSession(data.session);
    return null;
  } catch {
    return null;
  }
}

/**
 * Delete a cloud session from Firestore.
 */
export async function deleteCloudSession(sessionId: string): Promise<boolean> {
  // R2-P2-S27-M2: cancel any pending debounced sync and tombstone the
  // id BEFORE anything async, then wait out an in-flight PUT so the
  // DELETE is the last write — otherwise the PUT re-creates the
  // deleted session in Firestore.
  const pendingTimer = syncTimers.get(sessionId);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    syncTimers.delete(sessionId);
  }
  deletedSessions.add(sessionId);
  syncSeq.set(sessionId, (syncSeq.get(sessionId) ?? 0) + 1);
  const inFlight = syncChains.get(sessionId);
  if (inFlight) await inFlight.catch(() => undefined);
  try {
    const idToken = await getFreshGoogleIdToken();
    if (!idToken) return false;

    const res = await fetch(`/api/cloud/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Restore project files to the server's projects/<sessionId>/ disk directory.
 * Useful on ephemeral Render container restart or when opening a cloud session.
 */
export async function restoreSessionFilesToDisk(
  sessionId: string,
  options: {
    files?: Record<string, string>;
    generatedHtml?: string;
  },
): Promise<{ success: boolean; restoredCount?: number }> {
  try {
    const idToken = await getFreshGoogleIdToken();
    const res = await fetch(`/api/projects/${encodeURIComponent(sessionId)}/restore-files`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
      },
      body: JSON.stringify(options),
    });
    if (!res.ok) return { success: false };
    const data: unknown = await res.json().catch(() => ({}));
    // A 200 with a JSON `null` body is a successful restore with no
    // count — reading `.restoredCount` off null would throw and
    // misreport it as failure, so guard the shape first.
    const restoredCount =
      data !== null && typeof data === 'object'
        ? (data as { restoredCount?: number }).restoredCount
        : undefined;
    return { success: true, restoredCount };
  } catch {
    return { success: false };
  }
}
