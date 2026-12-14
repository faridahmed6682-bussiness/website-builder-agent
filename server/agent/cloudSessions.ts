// Per-user cloud chat sessions and project file persistence (Firebase Firestore)
// Keyed by verified Firebase Auth `uid` under `nexus_users/{uid}/chatSessions/{sessionId}`.
// Enforces strict per-user ownership and chunked storage for large multi-file projects.

import { createHash } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { getFirestoreDb } from './durableMemory.ts';

export interface CloudProjectFiles {
  exists: boolean;
  isReactProject: boolean;
  template?: string;
  entry?: string;
  dependencies: Record<string, string>;
  files: Record<string, string>;
  filePaths: string[];
  truncated?: boolean;
  updatedAt?: number;
  isChunked?: boolean;
  /** S07-M3: how many chunk docs a chunked save wrote, so the read
   * path can validate contiguity instead of merging whatever chunks
   * happen to exist (stale chunks resurrecting deleted files). */
  chunkCount?: number;
}

export interface CloudChatMessagePart {
  text?: string;
}

export interface CloudChatMessage {
  role?: string;
  parts?: CloudChatMessagePart[];
  imageUrl?: string;
  isFinished?: boolean;
  isError?: boolean;
}

export interface CloudSessionDoc {
  id: string;
  ownerUid?: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: CloudChatMessage[];
  mode?: string;
  generatedHtml?: string;
  previewUrl?: string;
  modifiedFiles?: string[];
  actionSteps?: unknown[];
  projectFiles?: CloudProjectFiles;
  /** B20-H4: optimistic-concurrency version + the client's own
   * updatedAt, stored separately from the server-stamped updatedAt
   * so a stale tab/device PUT can be rejected instead of winning. */
  version?: number;
  clientUpdatedAt?: number;
}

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

interface CloudSessionsHandle {
  db: Firestore;
  uid?: string;
}

let cloudOverride: CloudSessionsHandle | null = null;
export function setCloudSessionsHandleForTests(handle: CloudSessionsHandle | null): void {
  cloudOverride = handle;
}

function getDb(): Firestore | null {
  if (cloudOverride) return cloudOverride.db;
  return getFirestoreDb();
}

const FIRESTORE_TIMEOUT_MS = 4_000;
const MAX_DOC_INLINE_BYTES = 450_000;
const CHUNK_TARGET_BYTES = 300_000;
/** Firestore's per-document limit is 1,048,576 bytes; keep headroom
 * for field names and encoding overhead (S07-M3: the old code never
 * checked the main doc's total size — an unbounded generatedHtml
 * could push it over the limit after the write had started). */
const FIRESTORE_DOC_LIMIT_BYTES = 1_000_000;
/** A Firestore WriteBatch holds at most 500 mutations (S07-M3). */
const FIRESTORE_BATCH_LIMIT = 500;

/** S07-M3: sizes are measured in UTF-8 BYTES, not UTF-16 code units —
 * the old `.length` checks undercounted multibyte content (Bengali
 * text, emoji) ~2x against Firestore's 1 MiB byte limit, so a save
 * could pass every check and still throw on set(). */
const utf8Encoder = new TextEncoder();
function utf8Bytes(s: string): number {
  return utf8Encoder.encode(s).length;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function withTimeout<T>(p: Promise<T>, timeoutMs = FIRESTORE_TIMEOUT_MS): Promise<T> {
  return Promise.race([
    p,
    sleep(timeoutMs).then(() => {
      throw new Error('Firestore timeout');
    }),
  ]);
}

function sessionDocRef(db: Firestore, uid: string, sessionId: string) {
  return db
    .collection('nexus_users')
    .doc(uid)
    .collection('chatSessions')
    .doc(sessionId);
}

function fileChunksCollRef(db: Firestore, uid: string, sessionId: string) {
  return sessionDocRef(db, uid, sessionId).collection('fileChunks');
}

export function cleanSessionId(id: string): string {
  const raw = id || '';
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (cleaned === raw && cleaned.length <= 128) return cleaned;
  // A20-M7: hash suffix prevents distinct ids colliding after cleaning.
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${cleaned.slice(0, 115)}_${hash}`;
}
export function validCloudUid(uid: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test((uid || '').trim());
}
function saneTs(v: unknown, now: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, now) : now;
}

/**
 * List all saved cloud sessions for this user, sorted newest first.
 */
export async function listCloudSessions(uid: string): Promise<CloudSessionSummary[]> {
  const cleanUid = (uid || '').trim();
  if (!validCloudUid(cleanUid)) return [];
  const db = getDb();
  if (!db) return [];

  try {
    const coll = db.collection('nexus_users').doc(cleanUid).collection('chatSessions');
    // B20-M6: newest-first order so the 500 cap keeps the NEWEST
    // sessions (unordered limit returned an arbitrary id subset).
    let snapshot;
    try {
      snapshot = await withTimeout(coll.orderBy('updatedAt', 'desc').limit(500).get());
    } catch {
      snapshot = await withTimeout(coll.limit(500).get());
    }
    const summaries: CloudSessionSummary[] = [];

    for (const doc of snapshot.docs) {
      const d = doc.data();
      if (!d || d.ownerUid !== cleanUid) continue;
      summaries.push({
        id: doc.id,
        title: typeof d.title === 'string' && d.title ? d.title : 'Untitled Project',
        createdAt: typeof d.createdAt === 'number' ? d.createdAt : 0,
        updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : 0,
        mode: typeof d.mode === 'string' ? d.mode : undefined,
        previewUrl: typeof d.previewUrl === 'string' ? d.previewUrl : undefined,
        hasHtml: Boolean(d.generatedHtml),
        hasProjectFiles: Boolean(d.projectFiles && d.projectFiles.exists),
        isReactProject: Boolean(d.projectFiles && d.projectFiles.isReactProject),
      });
    }

    return summaries.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 500);
  } catch (err) {
    console.warn('[cloudSessions] listCloudSessions failed:', err);
    return [];
  }
}

/**
 * Get full session by id, including re-assembling chunked project files if applicable.
 */
export async function getCloudSession(uid: string, sessionId: string): Promise<CloudSessionDoc | null> {
  const cleanUid = (uid || '').trim();
  const safeSessionId = cleanSessionId(sessionId);
  if (!validCloudUid(cleanUid) || !safeSessionId) return null;
  const db = getDb();
  if (!db) return null;

  try {
    const docRef = sessionDocRef(db, cleanUid, safeSessionId);
    const snap = await withTimeout(docRef.get());
    if (!snap.exists) return null;

    const data = snap.data();
    if (!data || data.ownerUid !== cleanUid) return null;

    const projectFiles: CloudProjectFiles | undefined = data.projectFiles
      ? {
          exists: Boolean(data.projectFiles.exists),
          isReactProject: Boolean(data.projectFiles.isReactProject),
          template: typeof data.projectFiles.template === 'string' ? data.projectFiles.template : undefined,
          entry: typeof data.projectFiles.entry === 'string' ? data.projectFiles.entry : undefined,
          dependencies:
            typeof data.projectFiles.dependencies === 'object' && data.projectFiles.dependencies
              ? data.projectFiles.dependencies
              : {},
          files:
            typeof data.projectFiles.files === 'object' && data.projectFiles.files
              ? data.projectFiles.files
              : {},
          filePaths: Array.isArray(data.projectFiles.filePaths) ? data.projectFiles.filePaths : [],
          truncated: Boolean(data.projectFiles.truncated),
          updatedAt: typeof data.projectFiles.updatedAt === 'number' ? data.projectFiles.updatedAt : undefined,
          isChunked: Boolean(data.projectFiles.isChunked),
          chunkCount: typeof data.projectFiles.chunkCount === 'number' ? data.projectFiles.chunkCount : undefined,
        }
      : undefined;

    // If chunked across fileChunks subcollection, read and assemble files
    if (projectFiles?.isChunked) {
      try {
        const chunksColl = fileChunksCollRef(db, cleanUid, safeSessionId);
        const chunkDocs = await withTimeout(chunksColl.orderBy('chunkIndex', 'asc').get());
        const byIndex = new Map<number, Record<string, string>>();
        for (const cDoc of chunkDocs.docs) {
          const cData = cDoc.data();
          if (cData && typeof cData.files === 'object' && cData.files) {
            const idx = typeof cData.chunkIndex === 'number' && Number.isInteger(cData.chunkIndex) ? cData.chunkIndex : -1;
            if (idx < 0 || idx > 500 || byIndex.has(idx)) { projectFiles.truncated = true; continue; }
            const files: Record<string, string> = {};
            for (const [k, v] of Object.entries(cData.files)) {
              if (typeof v === 'string') files[k] = v;
            }
            byIndex.set(idx, files);
          }
        }
        // S07-M3: validate against the declared chunk count. A failed
        // or partial save used to reassemble into a mixed project
        // (deleted files resurrecting from stale chunks, gaps silently
        // dropped). When the count is known, every index
        // 0..chunkCount-1 must be present and stale higher-index
        // chunks are ignored; a gap means the stored project is
        // corrupt, so report no files (truncated) rather than a wrong
        // mix. Legacy chunked docs without a count keep the old
        // merge-in-index-order behaviour.
        const expected = projectFiles.chunkCount;
        if (typeof expected === 'number' && Number.isInteger(expected) && expected >= 0 && expected <= 500) {
          let complete = true;
          for (let i = 0; i < expected; i++) {
            if (!byIndex.has(i)) {
              complete = false;
              break;
            }
          }
          if (complete) {
            const assembledFiles: Record<string, string> = {};
            for (let i = 0; i < expected; i++) {
              Object.assign(assembledFiles, byIndex.get(i));
            }
            projectFiles.files = assembledFiles;
          } else {
            console.warn(`[cloudSessions] chunked session ${safeSessionId} is incomplete (expected ${String(expected)} chunks) — returning no project files instead of a mixed set.`);
            projectFiles.files = {};
            projectFiles.truncated = true;
          }
        } else {
          const assembledFiles: Record<string, string> = {};
          for (const idx of [...byIndex.keys()].sort((a, b) => a - b)) {
            Object.assign(assembledFiles, byIndex.get(idx));
          }
          projectFiles.files = assembledFiles;
        }
      } catch (chunkErr) {
        console.warn('[cloudSessions] reading fileChunks failed:', chunkErr);
      }
    }

    const doc: CloudSessionDoc = {
      id: snap.id,
      ownerUid: cleanUid,
      title: typeof data.title === 'string' ? data.title : 'Untitled Project',
      createdAt: typeof data.createdAt === 'number' ? data.createdAt : 0,
      updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : 0,
      messages: Array.isArray(data.messages) ? data.messages : [],
      mode: typeof data.mode === 'string' ? data.mode : undefined,
      generatedHtml: typeof data.generatedHtml === 'string' ? data.generatedHtml : undefined,
      previewUrl: typeof data.previewUrl === 'string' ? data.previewUrl : undefined,
      modifiedFiles: Array.isArray(data.modifiedFiles) ? data.modifiedFiles : [],
      actionSteps: Array.isArray(data.actionSteps) ? data.actionSteps : [],
      projectFiles,
      ...(typeof data.version === 'number' ? { version: data.version } : {}),
      ...(typeof data.clientUpdatedAt === 'number' ? { clientUpdatedAt: data.clientUpdatedAt } : {}),
    };

    return doc;
  } catch (err) {
    console.warn('[cloudSessions] getCloudSession failed:', err);
    return null;
  }
}

/**
 * Save / Upsert cloud session. Safely chunks project files if serialized bytes exceed 450 KB.
 */
// Pass2 B28-M6: per-uid cloud quota — session count + total stored
// bytes (cached 60 s; the count cap binds even for legacy docs with
// no storedBytes field).
export const MAX_CLOUD_SESSIONS_PER_UID = 200;
export const MAX_CLOUD_BYTES_PER_UID = 256 * 1024 * 1024;
const cloudQuotaCache = new Map<string, { count: number; totalBytes: number; at: number }>();
// Pass3 C28-M3: saves serialise per uid — concurrent PUTs used to
// all pass the same stale 60 s quota cache and overshoot together.
const cloudSaveChains = new Map<string, Promise<unknown>>();

export async function saveCloudSession(
  uid: string,
  session: CloudSessionDoc,
): ReturnType<typeof saveCloudSessionInner> {
  const key = (uid || '').trim();
  const prior = cloudSaveChains.get(key) ?? Promise.resolve();
  const run = prior.catch(() => undefined).then(() => saveCloudSessionInner(uid, session));
  cloudSaveChains.set(key, run);
  try {
    return await run;
  } finally {
    if (cloudSaveChains.get(key) === run) cloudSaveChains.delete(key);
  }
}

async function saveCloudSessionInner(
  uid: string,
  session: CloudSessionDoc,
): Promise<{ success: boolean; id: string; updatedAt: number; version?: number; stale?: boolean; truncatedMessages?: boolean; truncatedActionSteps?: boolean }> {
  const cleanUid = (uid || '').trim();
  const safeSessionId = cleanSessionId(session.id);
  if (!validCloudUid(cleanUid) || !safeSessionId) throw new Error('Invalid uid or sessionId');

  const db = getDb();
  if (!db) throw new Error('Firestore database is not available');

  const now = Date.now();
  const docRef = sessionDocRef(db, cleanUid, safeSessionId);

  // Check project files size
  const pf = session.projectFiles;
  let isChunked = false;
  let inlineFiles: Record<string, string> = {};
  const chunksToWrite: Array<{ chunkIndex: number; files: Record<string, string> }> = [];

  if (pf && pf.files && typeof pf.files === 'object') {
    const rawFilesStr = JSON.stringify(pf.files);
    if (utf8Bytes(rawFilesStr) > MAX_DOC_INLINE_BYTES) {
      isChunked = true;
      let currentChunk: Record<string, string> = {};
      let currentBytes = 0;
      let chunkIdx = 0;

      for (const [k, v] of Object.entries(pf.files)) {
        if (typeof v !== 'string') continue;
        const entryBytes = utf8Bytes(k) + utf8Bytes(v);
        // S07-M3: the splitter only breaks BETWEEN files, so one file
        // larger than a chunk used to produce a single over-limit
        // chunk doc whose set() threw mid-save (after the main doc was
        // already committed) — total apparent loss of project files.
        // Reject before any write instead, with a plain-words reason.
        if (entryBytes > CHUNK_TARGET_BYTES) {
          throw new Error(
            `Project file "${k}" is too large to save to the cloud (${String(Math.round(entryBytes / 1024))} KB exceeds the ${String(Math.round(CHUNK_TARGET_BYTES / 1024))} KB per-file limit).`,
          );
        }
        if (currentBytes + entryBytes > CHUNK_TARGET_BYTES && Object.keys(currentChunk).length > 0) {
          chunksToWrite.push({ chunkIndex: chunkIdx++, files: currentChunk });
          currentChunk = {};
          currentBytes = 0;
        }
        currentChunk[k] = v;
        currentBytes += entryBytes;
      }
      if (Object.keys(currentChunk).length > 0) {
        chunksToWrite.push({ chunkIndex: chunkIdx++, files: currentChunk });
      }
    } else {
      inlineFiles = pf.files;
    }
  }

  const payload: Record<string, unknown> = {
    id: safeSessionId,
    ownerUid: cleanUid,
    title: session.title || 'Untitled Project',
    createdAt: saneTs(session.createdAt, now),
    updatedAt: now, // server time; client future ts cannot lock ordering
    // B20-H4: client's snapshot time (clamped) for LWW comparison.
    clientUpdatedAt: saneTs(session.updatedAt, now),
    messages: (session.messages || []).slice(-100),
    truncatedMessages: (session.messages || []).length > 100,
    mode: session.mode || 'general',
    generatedHtml: session.generatedHtml || null,
    previewUrl: session.previewUrl || null,
    modifiedFiles: session.modifiedFiles || [],
    actionSteps: (session.actionSteps || []).slice(-50),
    truncatedActionSteps: (session.actionSteps || []).length > 50,
    projectFiles: pf
      ? {
          exists: Boolean(pf.exists),
          isReactProject: Boolean(pf.isReactProject),
          template: pf.template || null,
          entry: pf.entry || null,
          dependencies: pf.dependencies || {},
          files: isChunked ? {} : inlineFiles,
          filePaths: pf.filePaths || [],
          truncated: Boolean(pf.truncated),
          updatedAt: pf.updatedAt || now,
          isChunked,
          ...(isChunked ? { chunkCount: chunksToWrite.length } : {}),
        }
      : null,
  };

  // Remove undefined fields
  const cleanPayload = Object.fromEntries(
    Object.entries(payload).filter(([, v]) => v !== undefined),
  );

  // S07-M3: the main doc's total size is checked BEFORE any write —
  // generatedHtml is never chunked or bounded, so an unbounded value
  // used to push the doc over Firestore's 1 MiB limit at set() time.
  if (utf8Bytes(JSON.stringify(cleanPayload)) > FIRESTORE_DOC_LIMIT_BYTES) {
    throw new Error('Session is too large to save to the cloud (exceeds the 1 MB document limit).');
  }

  // S07-M3: the write is one atomic batch — main doc + new chunks +
  // stale-chunk deletes commit together, so a mid-save failure can no
  // longer leave a main doc declaring isChunked with a mixed set of
  // chunks behind (the old order committed the main doc FIRST, then
  // wrote chunks one by one, and swallowed cleanup errors). The
  // stale-chunk list is read first; a failed read fails the save
  // before anything is written.
  const chunksColl = fileChunksCollRef(db, cleanUid, safeSessionId);
  const newChunkIds = new Set(chunksToWrite.map((c) => `chunk_${String(c.chunkIndex)}`));
  const existingChunks = await withTimeout(chunksColl.get());
  const staleChunkDocs = existingChunks.docs.filter((d) => !newChunkIds.has(d.id));
  if (1 + chunksToWrite.length + staleChunkDocs.length > FIRESTORE_BATCH_LIMIT) {
    throw new Error('Project is too large to save to the cloud in one write.');
  }
  // Pass2 union: F1 per-uid quota (count+bytes, storedBytes) checked
  // before the F5 transactional LWW/CAS write; quota cache is only
  // updated after a non-stale commit.
  const existingPre = await withTimeout(docRef.get());
  if (existingPre.exists && existingPre.data()?.ownerUid !== cleanUid) throw new Error('Session belongs to another account');
  const storedBytes = utf8Bytes(JSON.stringify(cleanPayload))
    + chunksToWrite.reduce((n, c) => n + utf8Bytes(JSON.stringify(c.files)), 0);
  cleanPayload.storedBytes = storedBytes;
  let quota = cloudQuotaCache.get(cleanUid);
  if (!quota || Date.now() - quota.at > 60_000) {
    const coll = db.collection('nexus_users').doc(cleanUid).collection('chatSessions');
    const snap = await withTimeout(coll.limit(500).get());
    quota = {
      count: snap.docs.length,
      totalBytes: snap.docs.reduce((n, d) => {
        const data = d.data() as Record<string, unknown>;
        const v = data.storedBytes;
        // Pass3 C28-M3: legacy docs without storedBytes counted 0 —
        // estimate from the doc itself (capped at the doc limit).
        return n + (typeof v === 'number' && v > 0
          ? v
          : Math.min(utf8Bytes(JSON.stringify(data)), FIRESTORE_DOC_LIMIT_BYTES));
      }, 0),
      at: Date.now(),
    };
    // Pass3 C28-M3: bound the cache (it never evicted).
    if (cloudQuotaCache.size >= 1000) {
      const oldest = cloudQuotaCache.keys().next().value;
      if (oldest !== undefined) cloudQuotaCache.delete(oldest);
    }
    cloudQuotaCache.set(cleanUid, quota);
  }
  const oldData = existingPre.data() as Record<string, unknown> | undefined;
  const oldBytes = typeof oldData?.storedBytes === 'number'
    ? oldData.storedBytes as number
    : (oldData ? Math.min(utf8Bytes(JSON.stringify(oldData)), FIRESTORE_DOC_LIMIT_BYTES) : 0);
  if (!existingPre.exists && quota.count >= MAX_CLOUD_SESSIONS_PER_UID) {
    throw new Error(`Cloud session limit reached (${String(MAX_CLOUD_SESSIONS_PER_UID)}) — delete an old session first.`);
  }
  if (quota.totalBytes - oldBytes + storedBytes > MAX_CLOUD_BYTES_PER_UID) {
    throw new Error('Cloud storage limit reached for this account — delete old sessions first.');
  }
  // B20-H4: LWW/CAS inside a transaction — a stale tab/device whose
  // snapshot predates the stored clientUpdatedAt is rejected as stale.
  const incomingClientUpdatedAt = cleanPayload.clientUpdatedAt as number;
  let outcome: { stale: boolean; version: number; updatedAt: number } = { stale: false, version: 0, updatedAt: now };
  await withTimeout(db.runTransaction(async (tx) => {
    const existing = await tx.get(docRef);
    if (existing.exists && existing.data()?.ownerUid !== cleanUid) throw new Error('Session belongs to another account');
    const storedClientUpdatedAt = typeof existing.data()?.clientUpdatedAt === 'number'
      ? existing.data()!.clientUpdatedAt as number : null;
    if (existing.exists && storedClientUpdatedAt !== null && incomingClientUpdatedAt < storedClientUpdatedAt) {
      outcome = {
        stale: true,
        version: typeof existing.data()?.version === 'number' ? existing.data()!.version as number : 0,
        updatedAt: typeof existing.data()?.updatedAt === 'number' ? existing.data()!.updatedAt as number : now,
      };
      return;
    }
    const version = (typeof existing.data()?.version === 'number' ? existing.data()!.version as number : 0) + 1;
    cleanPayload.version = version;
    outcome = { stale: false, version, updatedAt: now };
    tx.set(docRef, cleanPayload, { merge: false });
    for (const chunk of chunksToWrite) {
      tx.set(chunksColl.doc(`chunk_${String(chunk.chunkIndex)}`), chunk);
    }
    for (const stale of staleChunkDocs) {
      tx.delete(stale.ref);
    }
  }), 10_000);
  if (outcome.stale) {
    return { success: false, stale: true, id: safeSessionId, updatedAt: outcome.updatedAt, version: outcome.version };
  }
  quota.totalBytes = Math.max(0, quota.totalBytes - oldBytes + storedBytes);
  if (!existingPre.exists) quota.count += 1;
  quota.at = Date.now();
  return { success: true, id: safeSessionId, updatedAt: payload.updatedAt as number, version: outcome.version, truncatedMessages: payload.truncatedMessages as boolean, truncatedActionSteps: payload.truncatedActionSteps as boolean };
}

/**
 * Delete a session and its associated chunks from Firestore.
 */
export async function deleteCloudSession(uid: string, sessionId: string): Promise<boolean> {
  const cleanUid = (uid || '').trim();
  const safeSessionId = cleanSessionId(sessionId);
  if (!validCloudUid(cleanUid) || !safeSessionId) return false;
  const db = getDb();
  if (!db) return false;
  try {
    const docRef = sessionDocRef(db, cleanUid, safeSessionId);
    const snap = await withTimeout(docRef.get());
    // B20-L3: already-gone is success (idempotent delete); a doc
    // owned by someone else is not ours to delete and reads false.
    if (!snap.exists) return true;
    if (snap.data()?.ownerUid !== cleanUid) return false;
    const chunks = await withTimeout(fileChunksCollRef(db, cleanUid, safeSessionId).limit(499).get());
    const batch = db.batch();
    for (const c of chunks.docs) batch.delete(c.ref);
    batch.delete(docRef);
    await withTimeout(batch.commit(), 10_000);
    // Pass3 C28-M3: keep the quota cache honest after a delete.
    const cached = cloudQuotaCache.get(cleanUid);
    if (cached) {
      const data = snap.data() as Record<string, unknown>;
      const bytes = typeof data.storedBytes === 'number' ? data.storedBytes : 0;
      cached.count = Math.max(0, cached.count - 1);
      cached.totalBytes = Math.max(0, cached.totalBytes - bytes);
      cached.at = Date.now();
    }
    return true;
  } catch (err) {
    console.warn('[cloudSessions] deleteCloudSession failed:', err);
    return false;
  }
}
