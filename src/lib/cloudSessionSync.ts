import {
  getCurrentGoogleUid,
  getFreshGoogleIdToken,
  getFreshGoogleIdTokenWithUid,
  hasSignedOutIntent,
  onSignedOutIntent,
} from './useGoogleAuth';
import { parseActionSteps } from './db';
import { allowedChatImageUrl } from './frontendCore';
import type { ChatSession, PersistedProjectFiles, StoredChatMessage } from './db';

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
/** B20-M10: snapshots awaiting their debounce, flushed with
 * keepalive on pagehide so closing the tab inside the 1200 ms
 * window no longer loses the last turn's cloud copy. */
const pendingSnapshots = new Map<string, { snapshot: ChatSession; ownerUid: string | null }>();
// Pass3 C27-H1: the cached token is UID-BOUND and dropped on
// signed-out intent. The old bare lastIdToken lived forever:
// pagehide after sign-out still wrote to that account's cloud, and
// after an A->B switch B's snapshot was PUT under A's token.
let lastTokenWithUid: { uid: string; token: string } | null = null;
let pagehideHooked = false;

/** Pass3 C27-H1: may a pending snapshot pagehide-flush? Only when
 * its owner is exactly the cached token's uid and no sign-out
 * intent is marked. Exported for tests. */
export function shouldFlushCloudSnapshot(args: {
  ownerUid: string | null;
  cachedUid: string | null;
  signedOutIntent: boolean;
  deleted: boolean;
}): boolean {
  if (args.deleted || args.signedOutIntent) return false;
  return Boolean(args.ownerUid) && args.ownerUid === args.cachedUid;
}

/** Pass3 C27-H1: sign-out drops the cached token AND every pending
 * snapshot — nothing may flush after intent is marked. */
export function clearCloudSyncIdentityState(): void {
  lastTokenWithUid = null;
  pendingSnapshots.clear();
  for (const timer of syncTimers.values()) clearTimeout(timer);
  syncTimers.clear();
}
onSignedOutIntent(clearCloudSyncIdentityState);

function hookPagehideFlush(): void {
  if (pagehideHooked || typeof window === 'undefined') return;
  pagehideHooked = true;
  window.addEventListener('pagehide', () => {
    const cached = lastTokenWithUid;
    for (const [id, pending] of pendingSnapshots) {
      if (!cached || !shouldFlushCloudSnapshot({
        ownerUid: pending.ownerUid,
        cachedUid: cached.uid,
        signedOutIntent: hasSignedOutIntent(),
        deleted: deletedSessions.has(id),
      })) continue;
      try {
        // C20-M6: keepalive bodies cap ~64KB — trim to a beacon-sized
        // delta (recent messages, no project files/html) instead of
        // sending a body the browser silently drops.
        let body = JSON.stringify(pending.snapshot);
        if (body.length > 60_000) {
          const trimmed: ChatSession = {
            ...pending.snapshot,
            messages: pending.snapshot.messages.slice(-20),
            generatedHtml: undefined,
            projectFiles: pending.snapshot.projectFiles
              ? { ...pending.snapshot.projectFiles, files: {}, filePaths: pending.snapshot.projectFiles.filePaths, truncated: true }
              : undefined,
          };
          body = JSON.stringify(trimmed);
          if (body.length > 60_000) {
            trimmed.messages = pending.snapshot.messages.slice(-5);
            body = JSON.stringify(trimmed);
          }
          if (body.length > 60_000) continue; // cannot fit; local copy remains
        }
        void fetch(`/api/cloud/sessions/${encodeURIComponent(id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cached.token}` },
          body,
          keepalive: true,
        }).catch(() => undefined);
      } catch { /* unload */ }
    }
    pendingSnapshots.clear();
  });
}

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

/** R2-P3-S27-L4: narrow one stored message field by field. Known
 * optional fields the UI dereferences (imageUrl, keyInfo,
 * actionSteps, modifiedFiles, runDuration, flags) survive only with
 * the right type; unknown fields are stripped instead of cast. */
function parseStoredMessage(value: unknown): StoredChatMessage | null {
  if (!isRecord(value)) return null;
  if (value.role !== 'user' && value.role !== 'model') return null;
  if (!Array.isArray(value.parts)) return null;
  const parts: Array<{ text: string }> = [];
  for (const part of value.parts) {
    if (isRecord(part) && typeof part.text === 'string') parts.push({ text: part.text });
  }
  const message: Record<string, unknown> = { role: value.role, parts };
  if (typeof value.text === 'string') message.text = value.text;
  // Pass5 M5: cloud records are untrusted — image origins go through
  // the same allowlist as sanitizeChatMessage (Pass4 M5), not a bare
  // string copy, or a poisoned cloud copy renders a tracking beacon
  // on every device that pulls it. imageUrls (all generated images
  // of the turn) is preserved the same way, capped at 12.
  const imageUrl = allowedChatImageUrl(value.imageUrl);
  if (imageUrl) message.imageUrl = imageUrl;
  if (Array.isArray(value.imageUrls)) {
    const urls = value.imageUrls
      .map((u) => allowedChatImageUrl(u))
      .filter((u): u is string => Boolean(u))
      .slice(-12);
    if (urls.length) message.imageUrls = urls;
  }
  if (typeof value.isFinished === 'boolean') message.isFinished = value.isFinished;
  if (typeof value.isError === 'boolean') message.isError = value.isError;
  if (isRecord(value.keyInfo)) {
    const keyInfo: Record<string, unknown> = {};
    if (typeof value.keyInfo.keyName === 'string') keyInfo.keyName = value.keyInfo.keyName;
    if (typeof value.keyInfo.isCustomKey === 'boolean') keyInfo.isCustomKey = value.keyInfo.isCustomKey;
    if (typeof value.keyInfo.model === 'string') keyInfo.model = value.keyInfo.model;
    message.keyInfo = keyInfo;
  }
  if (Array.isArray(value.actionSteps)) message.actionSteps = parseActionSteps(value.actionSteps);
  if (Array.isArray(value.modifiedFiles)) {
    message.modifiedFiles = value.modifiedFiles.filter((f): f is string => typeof f === 'string');
  }
  if (isFiniteNumber(value.runDuration)) message.runDuration = value.runDuration;
  return message as StoredChatMessage;
}

function parseStringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') out[key] = entry;
  }
  return out;
}

/** R2-P3-S27-L4: narrow projectFiles — file contents and dependency
 * values must be strings, filePaths/dependencies default instead of
 * reaching callers undefined (they dereference both). */
/** Pass2 B12-M11: shared with App so LOCAL IndexedDB records get the
 * same narrowing cloud records always had. */
export function parseProjectFiles(value: unknown): PersistedProjectFiles | undefined {
  if (!isRecord(value) || !isRecord(value.files)) return undefined;
  const files = parseStringRecord(value.files);
  const filePaths = Array.isArray(value.filePaths)
    ? value.filePaths.filter((f): f is string => typeof f === 'string')
    : Object.keys(files);
  return {
    exists: value.exists === true,
    isReactProject: value.isReactProject === true,
    ...(typeof value.template === 'string' ? { template: value.template } : {}),
    ...(typeof value.entry === 'string' ? { entry: value.entry } : {}),
    dependencies: parseStringRecord(value.dependencies),
    files,
    filePaths,
    ...(typeof value.truncated === 'boolean' ? { truncated: value.truncated } : {}),
    ...(Array.isArray(value.skippedFiles)
      ? { skippedFiles: value.skippedFiles.filter((f): f is string => typeof f === 'string') } : {}),
    ...(isFiniteNumber(value.updatedAt) ? { updatedAt: value.updatedAt } : {}),
  };
}

/** R2-P2-S27-L8: narrow a full cloud session — anything that is not
 * shaped like one (string, partial object) is null, never cast;
 * optional fields survive only with the right type. Nested shapes
 * are narrowed too (R2-P3-S27-L4), and a path-unsafe id (R2-P3-S27-L8:
 * `../`, `?`, `#`, whitespace) is rejected outright. */
/** Path-safe session id (no separators/traversal/query). */
export function isSafeSessionId(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value)
    && !/[\/?#\\\s]/.test(value) && !value.includes('..');
}

export function parseCloudSession(value: unknown): ChatSession | null {
  if (!isRecord(value)) return null;
  if (!isSafeSessionId(value.id)) return null;
  if (typeof value.title !== 'string') return null;
  if (!isFiniteNumber(value.createdAt) || !isFiniteNumber(value.updatedAt)) return null;
  if (!Array.isArray(value.messages)) return null;
  const messages: StoredChatMessage[] = [];
  for (const row of value.messages) {
    const message = parseStoredMessage(row);
    if (message) messages.push(message);
  }
  const session: ChatSession = {
    id: value.id,
    title: value.title,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    messages,
  };
  if (typeof value.mode === 'string') session.mode = value.mode;
  if (typeof value.generatedHtml === 'string') session.generatedHtml = value.generatedHtml;
  if (typeof value.previewUrl === 'string') session.previewUrl = value.previewUrl;
  if (typeof value.ownerUid === 'string') session.ownerUid = value.ownerUid;
  if (Array.isArray(value.modifiedFiles)) {
    session.modifiedFiles = value.modifiedFiles.filter((f): f is string => typeof f === 'string');
  }
  if (Array.isArray(value.actionSteps)) {
    session.actionSteps = parseActionSteps(value.actionSteps);
  }
  const projectFiles = parseProjectFiles(value.projectFiles);
  if (projectFiles) session.projectFiles = projectFiles;
  if (value.truncatedMessages === true) session.truncatedMessages = true;
  if (value.truncatedActionSteps === true) session.truncatedActionSteps = true;
  if (isFiniteNumber(value.version)) session.version = value.version;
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
  const snapshot = structuredClone(session); // snapshot before debounce
  hookPagehideFlush();
  // Pass3 C27-H1: bind the snapshot to its owner NOW (explicit
  // ownerUid, else the signed-in uid at schedule time). A snapshot
  // scheduled under B can then never flush under A's cached token.
  const ownerUid = snapshot.ownerUid ?? getCurrentGoogleUid();
  pendingSnapshots.set(sessionId, { snapshot, ownerUid });
  // C20-M6: capture a token at schedule time so pagehide inside the
  // first debounce window still has one (uid-bound, C27-H1).
  void getFreshGoogleIdTokenWithUid().then((t) => {
    if (t && (!ownerUid || t.uid === ownerUid)) lastTokenWithUid = t;
  }).catch(() => undefined);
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
        const tokenWithUid = await getFreshGoogleIdTokenWithUid();
        if (!tokenWithUid) {
          if (pendingSnapshots.get(sessionId)?.snapshot === snapshot) pendingSnapshots.delete(sessionId);
          return;
        } // not signed in; local only
        // Pass3 C27-H1: an owned snapshot syncs only to its owner.
        // (ownerUid null = created signed-out; adopting it into the
        // now signed-in account is the existing intended path.)
        if (ownerUid && tokenWithUid.uid !== ownerUid) {
          if (pendingSnapshots.get(sessionId)?.snapshot === snapshot) pendingSnapshots.delete(sessionId);
          return;
        }
        lastTokenWithUid = tokenWithUid;
        if (deletedSessions.has(sessionId) || syncSeq.get(sessionId) !== seq) return;

        let lastErr: unknown = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            // Pass3 C27-M5 note: re-read the token per attempt — a
            // retry must not re-present a token captured before a
            // sign-out/account switch.
            const attemptToken = attempt === 0
              ? tokenWithUid
              : await getFreshGoogleIdTokenWithUid();
            if (!attemptToken || (ownerUid && attemptToken.uid !== ownerUid)
              || attemptToken.uid !== tokenWithUid.uid || hasSignedOutIntent()) {
              lastErr = null;
              break;
            }
            lastTokenWithUid = attemptToken;
            const res = await fetch(`/api/cloud/sessions/${encodeURIComponent(sessionId)}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${attemptToken.token}` },
              body: JSON.stringify({
                ...snapshot,
                ...(typeof snapshot.version === 'number' ? { expectedVersion: snapshot.version } : {}),
              }),
              signal: AbortSignal.timeout(15_000),
            });
            if (res.ok) {
              lastErr = null;
              // B20-M5: surface server-side truncation instead of
              // silently believing the whole session is in cloud.
              const body: unknown = await res.json().catch(() => null);
              if (isRecord(body) && isFiniteNumber(body.version)) snapshot.version = body.version;
              if (isRecord(body) && (body.truncatedMessages === true || body.truncatedActionSteps === true
                || (isRecord(body.projectFiles) && Array.isArray(body.projectFiles.skippedFiles) && body.projectFiles.skippedFiles.length > 0))) {
                console.warn('[cloudSessionSync] Cloud copy truncated by server caps:', {
                  messages: body.truncatedMessages === true,
                  actionSteps: body.truncatedActionSteps === true,
                });
                try { window.dispatchEvent(new CustomEvent('nexus-cloud-truncated', { detail: { sessionId } })); } catch { /* no window */ }
              }
              break;
            }
            if (res.status === 409) {
              // C20-M6/M1: newer cloud copy (or tombstone) wins — pull
              // it and surface instead of silently keeping stale local.
              const body: unknown = await res.json().catch(() => null);
              const deleted = isRecord(body) && body.deleted === true;
              console.warn('[cloudSessionSync] Stale snapshot rejected by server (newer cloud copy kept).');
              if (deleted) deletedSessions.add(sessionId);
              try {
                window.dispatchEvent(new CustomEvent('nexus-cloud-conflict', { detail: { sessionId, deleted } }));
              } catch { /* no window */ }
              lastErr = null;
              break;
            }
            lastErr = new Error(`cloud sync PUT ${String(res.status)}`);
            if (res.status < 500) break;
          } catch (e) { lastErr = e; }
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        }
        // C20-M6: only clear OUR snapshot; a newer pending snapshot
        // stays. Failed sync keeps pending for pagehide retry.
        if (!lastErr && pendingSnapshots.get(sessionId)?.snapshot === snapshot) {
          pendingSnapshots.delete(sessionId);
        }
        if (lastErr) throw lastErr;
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
    await performSync();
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
/** Pass2 B12-L9: detailed variant so a failed cloud pull is
 * distinguishable from "no cloud sessions" in the UI. */
export async function fetchCloudSessionsDetailed(): Promise<{ sessions: CloudSessionSummary[]; failed: boolean }> {
  try {
    const idToken = await getFreshGoogleIdToken();
    if (!idToken) return { sessions: [], failed: true };

    const res = await fetch('/api/cloud/sessions', { signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    if (!res.ok) return { sessions: [], failed: true };

    const data: unknown = await res.json().catch(() => null);
    if (isRecord(data)) return { sessions: parseCloudSessionSummaries(data.sessions), failed: false };
    return { sessions: [], failed: true };
  } catch {
    return { sessions: [], failed: true };
  }
}

export async function fetchCloudSessions(): Promise<CloudSessionSummary[]> {
  return (await fetchCloudSessionsDetailed()).sessions;
}

/**
 * Fetch a single full cloud session (including full projectFiles & messages) from Firestore.
 */
export async function fetchCloudSession(sessionId: string): Promise<ChatSession | null> {
  try {
    const idToken = await getFreshGoogleIdToken();
    if (!idToken) return null;

    const res = await fetch(`/api/cloud/sessions/${encodeURIComponent(sessionId)}`, {
      signal: AbortSignal.timeout(20_000),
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
  while (deletedSessions.size > 500) { const o = deletedSessions.values().next().value; if (!o) break; deletedSessions.delete(o); }
  syncSeq.set(sessionId, (syncSeq.get(sessionId) ?? 0) + 1);
  const inFlight = syncChains.get(sessionId);
  if (inFlight) await inFlight.catch(() => undefined);
  try {
    const idToken = await getFreshGoogleIdToken();
    if (!idToken) return false;

    const res = await fetch(`/api/cloud/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    // B20-L3: trust the body, not just the status line.
    if (!res.ok) return false;
    const body: unknown = await res.json().catch(() => null);
    return isRecord(body) ? body.success !== false : true;
  } catch {
    return false;
  }
}

/**
 * B20-H5: delete every server-side copy of a chat (chat file,
 * per-chat memory, durable conversation, project dir, versions,
 * turn checkpoint) so it cannot resurrect after deletion.
 */
export async function deleteServerSessionData(sessionId: string): Promise<boolean> {
  pendingSnapshots.delete(sessionId);
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/server-data`, {
      method: 'DELETE', signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return false;
    const body: unknown = await res.json().catch(() => null);
    return isRecord(body) ? body.success === true : false;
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
    // Pass2 B12-M8: bounded — this fires on every load/select/apply
    // and a stalled body hung it forever. The signal also bounds the
    // res.json() body read below.
    const res = await fetch(`/api/projects/${encodeURIComponent(sessionId)}/restore-files`, {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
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
