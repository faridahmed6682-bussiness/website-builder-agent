// Durable memory — site <-> app shared memory via Firestore (Admin SDK).
//
// The site and the app (Nexus-ai6) share the SAME identity and the SAME
// memory through Firestore project nexus-ai-9df20 (see
// docs/CHAT_AGENT_SITE.md for the verbatim shapes and merge rules):
//   nexus_users/{uid}/identity/shared
//   nexus_users/{uid}/conversations/{id} (+ messages/{id} subcollection)
//   nexus_users/{uid}/facts/{id}
//   nexus_users/{uid}/goals/{id}
//
// The nexus_users/{uid} doc itself is NEVER written — only identity/shared
// and the subcollections above.
//
// Env-gated: cloud is enabled only when BOTH env vars are set:
//   FIREBASE_SERVICE_ACCOUNT_JSON — full service-account JSON (set by the
//   user in the Render dashboard, never in chat, never in code)
//   AGENT_FIRESTORE_UID — the user's Firebase uid (copied once from the app)
// When either is absent (or the JSON is invalid) the site is local-only:
// every cloud function below resolves with a safe empty value and NEVER
// throws. All functions are best-effort with try/catch. The service-account
// JSON and any key/token value are NEVER logged.
//
// Local mirror is always kept: data/memory.md (facts) and
// data/chats/*.json (conversations) remain the fallback and the local
// source of truth when cloud is absent. syncDown/syncUp move rows between
// the local mirror and Firestore using the merge rules in the design doc:
// conversations/facts/goals carry updatedAtMs — a row is applied only when
// it is strictly newer; messages are immutable, upserted by id.
import {
  cert,
  getApp,
  getApps,
  initializeApp,
  type App,
} from 'firebase-admin';
import { getFirestore, type Firestore, type QueryDocumentSnapshot, type QuerySnapshot, type Transaction } from 'firebase-admin/firestore';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'node:crypto';
import { claimSession, filterOwnedSessionIds, getSessionOwner, isOwnerKey, ownerMatches, pairingFileStem } from './sessionOwnership.ts';
import { chatWriteLockKey, parseStoredChat, serialiseChatWithinBudget, trimUserMemoryToBudget, withMemoryWriteLock } from './memory.ts';
import { getOwnerPairingIds } from './pairingRegistry.ts';
import { atomicWriteFile } from './atomicFile.ts';

// ---------------------------------------------------------------------------
// Shapes (verbatim app shapes — docs/CHAT_AGENT_SITE.md)
// ---------------------------------------------------------------------------
export interface IdentityDoc {
  assistantName: string;
  personality: string;
  identityText: string;
  characterText: string;
  memoryText: string;
  userFacts: Array<{ id: string; text: string; createdAtMs: number; updatedAtMs: number }>;
  summaries: Array<{
    conversationId: string;
    summary: string;
    summarizedUpToMs: number;
    summarizedTurnCount: number;
    updatedAtMs: number;
  }>;
  updatedAtMs: number;
  schemaVersion: number;
  ownerUid: string;
}

export interface Fact {
  deleted?: boolean;
  id: string;
  text: string;
  createdAtMs: number;
  updatedAtMs: number;
  /** Pairing that owns this fact (S18-H3): 'legacy' for the owner's
   * facts (including every fact written before pairing stamps existed),
   * or the pairing id that saved it. A pairing only ever reads its own
   * facts — poisoned facts from another pairing are never read into
   * this pairing's turns. */
  pairing?: string;
}

export interface CloudConversation {
  id: string;
  title: string;
  createdAtMs: number;
  updatedAtMs: number;
  isScheduled: boolean;
}

export interface CloudMessage {
  id: string;
  text: string;
  role: string;
  toolLabel?: string;
  createdAtMs: number;
}

export interface MemoryStatus {
  mode: 'local' | 'cloud';
  configured: boolean;
  uidLinked: boolean;
  uid: string | null;
  counts: { facts: number; conversations: number };
  lastSyncAtMs: number | null;
}

export interface SyncDownResult {
  conversations: number;
  messages: number;
  facts: number;
  skipped: number;
  /** Local-only messages kept by the union merge (H37): turns that were
   * never synced up and would have been discarded by the old wholesale
   * replace. */
  messagesPreserved: number;
  /** Local-only messages dropped by the 500-message cap during the merge
   * (oldest first). 0 in the normal case — the merge keeps everything
   * until the cap bites. */
  messagesDropped: number;
}

export interface SyncUpResult {
  conversations: number;
  messages: number;
  facts: number;
}

// ---------------------------------------------------------------------------
// Pure merge helpers (unit-testable without cloud — W5 tests cover these)
// ---------------------------------------------------------------------------
/**
 * Merge rows keyed by id using updatedAtMs: a cloud row is applied only
 * when cloud.updatedAtMs > local.updatedAtMs; equal keeps the local row;
 * rows present on only one side are kept. Local order first, then
 * cloud-only rows in cloud order.
 *
 * TIE RULE (shared with perChatMemory.loadPerChatMemory, L97): on an
 * exact updatedAtMs tie the LOCAL row wins. Both LWW implementations
 * use "strictly newer replaces, tie keeps local" so a tie can never
 * flip a row depending on which module merged it.
 */
export function mergeByUpdatedAtMs<T extends { id: string; updatedAtMs: number }>(
  local: T[],
  cloud: T[],
): T[] {
  const out = [...local];
  const index = new Map(out.map((r, i) => [r.id, i]));
  for (const c of cloud) {
    const i = index.get(c.id);
    if (i === undefined) {
      index.set(c.id, out.length);
      out.push(c);
    } else if (c.updatedAtMs > out[i].updatedAtMs) {
      out[i] = c;
    }
  }
  return out;
}

/**
 * Upsert messages by id, unconditionally: an incoming message replaces
 * the same-id existing one in place (messages are immutable, so a
 * same-id row is the same message); otherwise it is appended. Existing
 * order is preserved.
 */
export function upsertMessagesById<T extends { id: string }>(existing: T[], incoming: T[]): T[] {
  const out = [...existing];
  const index = new Map(out.map((m, i) => [m.id, i]));
  for (const m of incoming) {
    const i = index.get(m.id);
    if (i === undefined) {
      index.set(m.id, out.length);
      out.push(m);
    } else {
      out[i] = m;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Admin SDK init (env-gated, lazy, never throws)
// ---------------------------------------------------------------------------
let initAttempted = false;
let adminApp: App | null = null;
let cloudAvailable = false;
let cachedUid: string | null = null;
let lastSyncAtMs: number | null = null;

function uidFromEnv(): string | null {
  const uid = (process.env.AGENT_FIRESTORE_UID || '').trim();
  return uid || null;
}

interface DurableCloudHandle {
  db: Firestore;
  uid: string;
}

/**
 * Test-only cloud override (same pattern as githubAuth.setCloudHandleForTests):
 * when set, the Firestore read/writes below use this handle instead of the
 * env-gated Admin SDK, so sync tests run against an in-memory fake with no
 * credentials and no network. Production never sets it.
 */
let cloudOverride: DurableCloudHandle | null = null;
export function setDurableMemoryCloudHandleForTests(handle: DurableCloudHandle | null): void {
  cloudOverride = handle;
}

/** Attempt Admin SDK init once. Returns true only when cloud is usable. */
function ensureInit(): boolean {
  if (initAttempted) return cloudAvailable;
  initAttempted = true;
  const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '';
  const uid = uidFromEnv();
  cachedUid = uid;
  if (!json || !uid) return false;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }
    const sa = parsed as Record<string, unknown>;
    if (
      typeof sa.project_id !== 'string' ||
      !sa.project_id ||
      typeof sa.private_key !== 'string' ||
      !sa.private_key ||
      typeof sa.client_email !== 'string' ||
      !sa.client_email
    ) {
      return false;
    }
    adminApp =
      getApps().length > 0
        ? getApp()
        : initializeApp({
            credential: cert(sa),
            projectId: sa.project_id,
          });
    cloudAvailable = true;
  } catch {
    // Invalid JSON / bad credential — stay local-only, never throw, and
    // never log the JSON or any part of the credential.
    cloudAvailable = false;
    adminApp = null;
  }
  return cloudAvailable;
}

export function isCloudEnabled(): boolean {
  try {
    if (cloudOverride) return true;
    return ensureInit();
  } catch {
    return false;
  }
}

function getDb(): Firestore | null {
  if (cloudOverride) return cloudOverride.db;
  try {
    if (!ensureInit() || !adminApp) return null;
    return getFirestore(adminApp);
  } catch {
    return null;
  }
}

/** Shared Firestore handle for sibling memory modules (per-chat memory).
 * Same env-gating as getDb: null when cloud is disabled/unreachable. */
export function getFirestoreDb(): Firestore | null {
  return getDb();
}

function getUid(): string | null {
  if (cloudOverride) return cloudOverride.uid;
  if (!ensureInit()) return null;
  return cachedUid;
}

/** Linked uid for sibling memory modules; null when cloud is disabled. */
export function getCloudUid(): string | null {
  return getUid();
}

/** Drop undefined values — Firestore rejects undefined field values. */
function clean<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

// ---------------------------------------------------------------------------
// Local mirror helpers (data/memory.md + data/chats/*.json — read directly
// here so this module never imports memory.ts; memory.ts hooks into this
// module instead, so there is no import cycle)
// ---------------------------------------------------------------------------
const DATA_DIR = path.resolve(process.cwd(), 'data');
const MEMORY_FILE = path.join(DATA_DIR, 'memory.md');
const CHATS_DIR = path.join(DATA_DIR, 'chats');

interface LocalChatMessage {
  role: 'user' | 'model';
  text: string;
  at: number;
}

interface LocalChat {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: LocalChatMessage[];
}

function safeSessionId(sessionId: string): string {
  return (sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

/** FNV-1a 32-bit hash, hex — stable deterministic id from a string. */
function hashText(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Stable cloud fact id for a local memory.md line (local lines carry no id).
 * MEM-L3: the old 32-bit FNV-1a hash (8 hex chars) could collide between
 * two different fact texts — the later fact would overwrite the earlier
 * one in the cloud. A 16-hex-char SHA-256 prefix (64 bits) makes a
 * collision negligible at this scale. Old `md-<8hex>` cloud docs linger
 * but are harmless: syncDown dedupes facts by text, so they never
 * duplicate locally. */
export function factIdForText(text: string): string {
  return `md-${crypto.createHash('sha256').update(text.trim()).digest('hex').slice(0, 16)}`;
}

/** Fact lines ("- ...") from memory.md text, in file order, deduped. */
export function parseMemoryFacts(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of (text || '').split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('- ')) continue;
    const fact = line.slice(2).trim();
    if (!fact || seen.has(fact)) continue;
    seen.add(fact);
    out.push(fact);
  }
  return out;
}

/** Per-pairing memory file (mirrors memory.ts memoryFileFor): the
 * owner's data/memory.md, anyone else's data/memory-<pairing>.md. */
function memoryFileForOwner(owner: string): string {
  // R2-P2-S16-L8: owner pairings share the legacy pool file.
  if (!owner || isOwnerKey(owner)) return MEMORY_FILE;
  return path.join(DATA_DIR, `memory-${pairingFileStem(owner)}.md`);
}

async function readMemoryFactsFile(file: string): Promise<{ facts: string[]; mtimeMs: number }> {
  try {
    const raw = await fs.readFile(file, 'utf-8');
    let mtimeMs = 0;
    try { mtimeMs = (await fs.stat(file)).mtimeMs; } catch { mtimeMs = 0; }
    return { facts: parseMemoryFacts(raw), mtimeMs };
  } catch {
    return { facts: [], mtimeMs: 0 };
  }
}

/** Facts in the caller's own local memory file (S18-H3): the owner's
 * data/memory.md for legacy, data/memory-<pairing>.md otherwise. The
 * file format is the same `- fact` lines in both. */
async function readOwnerMemoryFacts(owner: string): Promise<string[]> {
  return (await readOwnerMemoryFactsWithMtime(owner)).facts;
}

/** Owner-pool facts: data/memory.md plus, for an owner pairing, any
 * facts still in its pre-L8 memory-<pairing>.md (union, deduped) so
 * sync/status never orphan them. */
async function readOwnerMemoryFactsWithMtime(owner: string): Promise<{ facts: string[]; mtimeMs: number }> {
  const main = await readMemoryFactsFile(memoryFileForOwner(owner));
  if (owner === 'legacy' || !isOwnerKey(owner)) return main;
  const orphan = await readMemoryFactsFile(
    path.join(DATA_DIR, `memory-${pairingFileStem(owner)}.md`),
  );
  const seen = new Set(main.facts);
  return {
    facts: [...main.facts, ...orphan.facts.filter((f) => !seen.has(f))],
    mtimeMs: Math.max(main.mtimeMs, orphan.mtimeMs),
  };
}

/** Local copy of the memory-file byte budget (memory.ts
 * USER_MEMORY_MAX_BYTES / USER_MEMORY_MAX_LINE_CHARS — this module
 * must not import memory.ts, so the values are duplicated here; keep
 * them in step). */
const LOCAL_MEMORY_MAX_BYTES = 512 * 1024;
const LOCAL_MEMORY_MAX_LINE_CHARS = 8 * 1024;

/** Trim memory text to the byte budget, oldest fact lines first —
 * the same rule (and linear implementation, R2-P3-S16-M3) as
 * memory.ts trimUserMemoryToBudget. */
function trimMemoryTextToBudget(content: string): string {
  return trimUserMemoryToBudget(content, LOCAL_MEMORY_MAX_BYTES);
}

// R2-P2-S16-M2 / R2-P3-S16-M2: whole-file read-modify-write — the
// caller (syncDown) holds the memory:<owner-file> lock across its
// cloud read and this append, the same lock appendUserMemory /
// setUserMemory take, or a sync racing a delete resurrects a fact.
async function appendLocalMemoryFactsLocked(texts: string[], owner: string): Promise<number> {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const file = memoryFileForOwner(owner);
    const current = await readMemoryFactsFile(file);
    const have = new Set(current.facts);
    // F7: a single fact is capped (a runaway cloud fact cannot jump
    // the budget in one append), and the write goes through the byte
    // budget — the old raw appendFile grew data/memory.md without
    // bound on the sync path, defeating the 512 KB bound that
    // trimUserMemoryToBudget enforces on the local paths.
    const seenFresh = new Set<string>();
    const fresh = texts
      .map((t) => t.replace(/[\r\n]+/g, ' ').trim().slice(0, LOCAL_MEMORY_MAX_LINE_CHARS))
      .filter((t) => { if (!t || have.has(t) || seenFresh.has(t)) return false; seenFresh.add(t); return true; });
    if (fresh.length === 0) return 0;
    let raw = '';
    try {
      raw = await fs.readFile(file, 'utf-8');
    } catch { /* no file yet — start empty */ }
    if (raw && !raw.endsWith('\n')) raw += '\n';
    const next = trimMemoryTextToBudget(`${raw}${fresh.map((t) => `- ${t}\n`).join('')}`);
    await atomicWriteFile(file, next);
    return fresh.length;
  } catch {
    return 0;
  }
}

// MEM-L2: same hash-suffixed filename as memory.ts chatFileStem
// (the stored LocalChat.id is unchanged — only the filename gains
// the hash, so two raw ids that sanitise identically no longer share
// one file). Reads fall back to the pre-hash filename.
export function localChatFileStem(rawId: string): string {
  const safe = safeSessionId(rawId);
  const hash = crypto.createHash('sha256').update(rawId || 'default').digest('hex').slice(0, 12);
  return `${safe}-${hash}`;
}

async function readLocalChat(id: string): Promise<LocalChat | null> {
  // R2-P2-S16-L1: legacy fallback only when the sanitiser does not
  // rewrite the id — otherwise the legacy filename is shared with a
  // colliding raw id and may be a different chat (memory.ts gate).
  const files = [path.join(CHATS_DIR, `${localChatFileStem(id)}.json`)];
  if (id === safeSessionId(id)) files.push(path.join(CHATS_DIR, `${safeSessionId(id)}.json`));
  for (const file of files) {
    try {
      const raw = await fs.readFile(file, 'utf-8');
      const chat: unknown = JSON.parse(raw);
      // L2: a hash file that parses but has the wrong shape (e.g. a
      // truncated write) must NOT hide the legacy file — the old
      // `return null` here skipped the fallback the catch below
      // exists for. Fall through and try the legacy file next.
      // R2-P3-S16-L7: the stored id must also match the requested
      // id (or its sanitised form) — a mismatched file is another
      // conversation's, never this one's merge base.
      const parsed = parseStoredChat(chat, id);
      if (!parsed) continue;
      return parsed;
    } catch {
      // try the legacy filename next
    }
  }
  return null;
}

async function listLocalChats(): Promise<LocalChat[]> {
  const out: LocalChat[] = [];
  let files: string[] = [];
  try {
    files = await fs.readdir(CHATS_DIR);
  } catch {
    return out;
  }
  // MEM-L2 follow-up: a legacy file can still sit beside its
  // hash-suffixed twin — dedupe by stored chat.id, preferring the hash
  // file, so syncUp never processes one chat twice. Preference is by
  // hash-suffixed filename (the stem cannot be recomputed from the
  // stored id — see listChats), then by newer updatedAt.
  const byId = new Map<string, { file: string; rank: number; chat: LocalChat }>();
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      if ((await fs.stat(path.join(CHATS_DIR, f))).size > 2 * 1024 * 1024) continue;
      const chat: unknown = JSON.parse(await fs.readFile(path.join(CHATS_DIR, f), 'utf-8'));
      if (
        chat &&
        typeof chat === 'object' &&
        Array.isArray((chat as { messages?: unknown }).messages) &&
        typeof (chat as { id?: unknown }).id === 'string' &&
        (chat as { id: string }).id
      ) {
        const typed = chat as LocalChat;
        const prev = byId.get(typed.id);
        const rank = f === `${localChatFileStem(typed.id)}.json` ? 2 : /-[0-9a-f]{12}\.json$/.test(f) ? 1 : 0;
        if (
          !prev ||
          rank > prev.rank ||
          (rank === prev.rank && typed.updatedAt > prev.chat.updatedAt)
        ) {
          byId.set(typed.id, { file: f, rank, chat: typed });
        }
      }
    } catch { /* skip corrupt files */ }
  }
  for (const { chat } of byId.values()) out.push(chat);
  return out;
}

async function writeLocalChat(chat: LocalChat): Promise<void> {
  // R2-P1-S16-M4: serialised on the same per-chat lock as saveChatTurn
  // (see memory.ts) — a sync landing while a turn's save is in flight
  // used to lose one side's whole-file write.
  return withMemoryWriteLock(chatWriteLockKey(chat.id), () => writeLocalChatLocked(chat));
}

/** writeLocalChat for callers already holding chatWriteLockKey
 * (R2-P2-S16-M2: syncDown holds the lock across re-load→merge→write;
 * the lock is not re-entrant). R2-P2-S16-M7: serialised through the
 * shared capped writer, never pretty-printed verbatim. */
async function writeLocalChatLocked(chat: LocalChat): Promise<void> {
  await fs.mkdir(CHATS_DIR, { recursive: true });
  await atomicWriteFile(
    path.join(CHATS_DIR, `${localChatFileStem(chat.id)}.json`),
    serialiseChatWithinBudget(chat).serialised,
  );
  // MEM-L2 follow-up: the first hash-file write retires the pre-hash
  // legacy file (see memory.ts saveChatTurn) — best-effort, never throws.
  if (chat.id === safeSessionId(chat.id)) await fs.unlink(path.join(CHATS_DIR, `${safeSessionId(chat.id)}.json`)).catch(() => {});
}

/** Same derived cloud message id as handoff.ts localToCloudMessage, so a
 * message synced up by either module upserts the same cloud document. */
function localMessageToCloudId(m: LocalChatMessage): string {
  return `site-${String(m.at)}-${hashText(`${m.role}\n${m.text}`)}`;
}

function localToCloudMessage(m: LocalChatMessage): CloudMessage {
  return {
    id: localMessageToCloudId(m),
    text: m.text,
    role: m.role === 'user' ? 'USER' : 'ASSISTANT',
    createdAtMs: m.at,
  };
}

function cloudToLocalMessage(m: CloudMessage): LocalChatMessage {
  if (m.role === 'USER') return { role: 'user', text: m.text || '', at: m.createdAtMs };
  if (m.role === 'TOOL') {
    const label = (m.toolLabel || '').trim();
    return { role: 'model', text: label ? `[${label}] ${m.text || ''}` : m.text || '', at: m.createdAtMs };
  }
  return { role: 'model', text: m.text || '', at: m.createdAtMs };
}

// ---------------------------------------------------------------------------
// Firestore refs (the nexus_users/{uid} doc itself is never written)
// ---------------------------------------------------------------------------
function identityRef(db: Firestore, uid: string) {
  return db.collection('nexus_users').doc(uid).collection('identity').doc('shared');
}

function factsRef(db: Firestore, uid: string) {
  return db.collection('nexus_users').doc(uid).collection('facts');
}

function conversationsRef(db: Firestore, uid: string) {
  return db.collection('nexus_users').doc(uid).collection('conversations');
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
/** Status for GET /api/memory/status. S18-H3: counts are the caller's
 * own — their local facts + chats, and their cloud facts only. The
 * owner's cloud conversation count is never reported to a foreign
 * pairing (those are the owner's phone conversations). */
export async function getStatus(ownerKey?: string): Promise<MemoryStatus> {
  const owner = ownerKey || 'legacy';
  const uid = uidFromEnv();
  const fallback: MemoryStatus = {
    mode: 'local',
    configured: Boolean((process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim() && uid),
    uidLinked: false,
    uid: null,
    counts: { facts: 0, conversations: 0 },
    lastSyncAtMs,
  };
  try {
    const localFacts = await readOwnerMemoryFacts(owner);
    // R2-P3-S16-M4: count local chats from filenames + the owner
    // registry — the old path read and JSON-parsed every chat file
    // (up to 512 KB each) just to count and owner-filter them. The
    // hash suffix is stripped to the stored (sanitised) id, legacy
    // twins dedupe into the same id, and one batched owner filter
    // applies the same rule as syncUp (R1 L2: legacy-owned chats
    // count for a re-paired owner pairing too).
    let localChatCount = 0;
    try {
      const ids = new Set<string>();
      for (const f of await fs.readdir(CHATS_DIR)) {
        if (!f.endsWith('.json') || f.endsWith('.memory.json')) continue;
        ids.add(f.slice(0, -'.json'.length).replace(/-[0-9a-f]{12}$/, ''));
      }
      localChatCount = filterOwnedSessionIds([...ids], owner === 'legacy' ? null : owner).length;
    } catch { /* no chats dir — zero local chats */ }
    fallback.counts = { facts: localFacts.length, conversations: localChatCount };
    if (!isCloudEnabled()) return fallback;
    const db = getDb();
    const cloudUid = getUid();
    if (!db || !cloudUid) return fallback;
    try {
      // R2-P2-S16-M6: aggregation count() instead of downloading
      // every conversation/fact document just to count them; the
      // list fallback only runs on handles without count().
      const convCount = await countCloudConversations();
      const cloudConvsLength = convCount ?? (await listCloudConversations()).length;
      // Cloud facts are filtered to the caller's pairing (listFacts);
      // cloud conversations belong to the owner and are counted for
      // the owner only — the legacy key or any owner pairing (R2 L2-R:
      // the old `owner === 'legacy'` gate reported 0 to a re-paired
      // owner pairing; isOwnerKey draws the same line as facts do).
      // A foreign pairing still gets 0 here, exactly as before.
      // F6: a degraded facts read reports the LOCAL fact count, not
      // 0 — the cloud being down must not look like an empty memory.
      let visibleFactsCount: number;
      let factsDegraded = false;
      try {
        const counted = await countVisibleFacts(owner);
        if (counted === null) {
          const paged = await listFactsPaged(owner);
          visibleFactsCount = paged.facts.length;
          factsDegraded = paged.degraded;
        } else {
          visibleFactsCount = counted;
        }
      } catch {
        visibleFactsCount = 0;
        factsDegraded = true;
      }
      // S18-L1 (R1): the owner's Firestore uid is an exact
      // cross-pairing identifier — it is returned only to the legacy
      // owner, like the handoff-status fix. A second pairing gets
      // uidLinked:false / uid:null (its own counts are already the only
      // counts it sees).
      return {
        mode: 'cloud',
        configured: true,
        uidLinked: owner === 'legacy',
        uid: owner === 'legacy' ? cloudUid : null,
        counts: { facts: factsDegraded ? localFacts.length : visibleFactsCount, conversations: isOwnerKey(owner) ? cloudConvsLength : 0 },
        lastSyncAtMs,
      };
    } catch {
      // Cloud enabled but unreachable — report local counts, stay usable.
      return { ...fallback, configured: true, uidLinked: owner === 'legacy', uid: owner === 'legacy' ? cloudUid : null };
    }
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Identity doc
// ---------------------------------------------------------------------------
function toIdentityDoc(data: Record<string, unknown>, uid: string): IdentityDoc {
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const facts = Array.isArray(data.userFacts)
    ? (data.userFacts as Array<Record<string, unknown>>)
        .filter((f) => Boolean(f) && typeof f === 'object' && typeof f.text === 'string')
        .map((f) => ({
          id: typeof f.id === 'string' ? f.id : factIdForText(String(f.text)),
          text: String(f.text),
          createdAtMs: num(f.createdAtMs),
          updatedAtMs: num(f.updatedAtMs),
        }))
    : [];
  const summaries = Array.isArray(data.summaries)
    ? (data.summaries as Array<Record<string, unknown>>)
        .filter((s) => Boolean(s) && typeof s === 'object' && typeof s.summary === 'string')
        .map((s) => ({
          conversationId: typeof s.conversationId === 'string' ? s.conversationId : '',
          summary: String(s.summary),
          summarizedUpToMs: num(s.summarizedUpToMs),
          summarizedTurnCount: num(s.summarizedTurnCount),
          updatedAtMs: num(s.updatedAtMs),
        }))
    : [];
  return {
    assistantName: str(data.assistantName),
    personality: str(data.personality),
    identityText: str(data.identityText),
    characterText: str(data.characterText),
    memoryText: str(data.memoryText),
    userFacts: facts,
    summaries,
    updatedAtMs: num(data.updatedAtMs),
    schemaVersion: typeof data.schemaVersion === 'number' ? data.schemaVersion : 1,
    ownerUid: typeof data.ownerUid === 'string' ? data.ownerUid : uid,
  };
}

export async function readIdentityDoc(): Promise<IdentityDoc | null> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return null;
    const snap = await identityRef(db, uid).get();
    if (!snap.exists) return null;
    return toIdentityDoc(snap.data() ?? {}, uid);
  } catch {
    return null;
  }
}

/**
 * Raw identity doc data, un-normalised (M79): callers that must tell an
 * ABSENT field from an explicitly BLANK one need the raw shape —
 * toIdentityDoc normalises a missing string field to '', which would
 * resurrect a deliberately cleared persona field from the stale local
 * value. Null when cloud is disabled / no doc / read fails. Never throws.
 */
export async function readIdentityDocRaw(): Promise<Record<string, unknown> | null> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return null;
    const snap = await identityRef(db, uid).get();
    if (!snap.exists) return null;
    const data: unknown = snap.data() ?? {};
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return data as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Merge-write the identity doc, only when patch.updatedAtMs is strictly
 * newer than the cloud doc's updatedAtMs (last-writer-wins per the design
 * doc). userFacts are capped to the newest 200 by updatedAtMs, summaries
 * to the newest 20. No-op when cloud is disabled or the patch is stale.
 *
 * L6: the guard + write run in a Firestore transaction, so two
 * concurrent writers cannot both read the same current doc, both pass
 * the guard, and let the older set win. Handles without
 * runTransaction (the in-memory test fakes) keep the old
 * read-then-write — single-threaded there, and the guard still holds.
 */
export async function writeIdentityDoc(patch: Partial<IdentityDoc> & { updatedAtMs: number }): Promise<void> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return;
    if (typeof patch.updatedAtMs !== 'number' || !Number.isFinite(patch.updatedAtMs)) return;
    patch = { ...patch, updatedAtMs: Math.min(patch.updatedAtMs, Date.now() + 300_000) };
    if (JSON.stringify(patch).length > 900_000) { console.error('[durableMemory] identity doc exceeds byte budget — refused'); return; }
    const ref = identityRef(db, uid);
    const data: Record<string, unknown> = { ...patch };
    if (Array.isArray(patch.userFacts)) {
      data.userFacts = [...patch.userFacts]
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
        .slice(0, 200);
    }
    if (Array.isArray(patch.summaries)) {
      data.summaries = [...patch.summaries]
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
        .slice(0, 20);
    }
    data.schemaVersion = 1;
    data.ownerUid = uid;
    const cleanData = clean(data);
    if (typeof db.runTransaction === 'function') {
      await db.runTransaction(async (tx: Transaction) => {
        const snap = await tx.get(ref);
        const current = snap.exists ? toIdentityDoc(snap.data() ?? {}, uid) : null;
        if (current && current.ownerUid && current.ownerUid !== uid) return;
        if (current && current.updatedAtMs >= patch.updatedAtMs) return; // stale — keep cloud
        tx.set(ref, cleanData, { merge: true });
      });
      return;
    }
    const current = await readIdentityDoc();
    if (current && current.updatedAtMs >= patch.updatedAtMs) return; // stale — keep cloud
    await ref.set(cleanData, { merge: true });
  } catch {
    // best-effort — never throws
  }
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------
function toFact(id: string, data: Record<string, unknown>): Fact {
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    id,
    text: typeof data.text === 'string' ? data.text : '',
    createdAtMs: num(data.createdAtMs),
    updatedAtMs: num(data.updatedAtMs),
    pairing: typeof data.pairing === 'string' ? data.pairing : undefined,
    deleted: data.deleted === true,
  };
}

/** All cloud facts visible to this pairing (S18-H3). Facts written
 * before pairing stamps existed have no pairing — they belong to the
 * owner ('legacy'). A non-legacy pairing sees only facts stamped with
 * its own pairing id.
 *
 * L93: the facts collection is paginated (500/page, ordered by
 * updatedAtMs) instead of silently truncating at the first 500 — the
 * old `.limit(500)` dropped every fact past 500 with no log or count.
 * listFactsPaged also reports the total so callers can surface it. */
export async function listFactsPaged(ownerKey?: string): Promise<{ facts: Fact[]; total: number; degraded: boolean; tombstones?: Fact[] }> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return { facts: [], total: 0, degraded: false };
    const owner = ownerKey || 'legacy';
    const all: Fact[] = [];
    // R2-P2-S16-L7: paginate by document id, not updatedAtMs —
    // Firestore orderBy(field) silently EXCLUDES docs missing the
    // field, so app/legacy facts without updatedAtMs never synced,
    // counted, merged or deleted. Sort client-side instead.
    let lastDoc: QueryDocumentSnapshot | null = null;
    for (;;) {
      const query = factsRef(db, uid).orderBy('__name__').limit(500);
      const page: QuerySnapshot = lastDoc
        ? await query.startAfter(lastDoc).get()
        : await query.get();
      const docs = page.docs;
      if (docs.length === 0) break;
      for (const d of docs) all.push(toFact(d.id, d.data()));
      if (docs.length < 500) break;
      lastDoc = docs[docs.length - 1];
    }
    all.sort((a, b) => a.updatedAtMs - b.updatedAtMs);
    // R1 H3: ownerMatches, exactly like sessions — a legacy-stamped
    // fact (pre-stamp facts, app-written facts, and every fact syncUp
    // wrote before pairing stamps existed) is visible to any owner
    // pairing, not just to 'legacy' itself. Strict equality split the
    // owner's fact pool across their own browsers.
    const visibleAll = all.filter((f) => ownerMatches(f.pairing || 'legacy', owner));
    const visible = visibleAll.filter((f) => !f.deleted);
    return { facts: visible, total: visible.length, degraded: false, tombstones: visibleAll.filter((f) => f.deleted) };
  } catch (err) {
    // ERR-L6: a Firestore failure used to return an empty list — the
    // caller could not tell "no facts" from "the cloud is down", and a
    // merge (syncDown) could then treat the cloud as empty. Flag it so
    // callers skip the merge instead of merging against nothing.
    console.error('[durableMemory] listFactsPaged failed:', err instanceof Error ? err.message : String(err));
    return { facts: [], total: 0, degraded: true };
  }
}

export async function listFacts(ownerKey?: string): Promise<Fact[]> {
  return (await listFactsPaged(ownerKey)).facts;
}

/** R2-P2-S16-M6: the newest `limit` facts visible to this pairing,
 * fetched bounded — orderBy(updatedAtMs desc) pages until `limit`
 * visible facts are collected or a scan cap is hit, instead of
 * downloading the whole pool for a merge that keeps only the newest
 * 200. Newest-first. Best-effort: [] when cloud is off/down (the
 * per-turn merge is best-effort by design). Facts missing
 * updatedAtMs are invisible to the ordered query (L7); when the
 * ordered scan exhausts below the limit, one bounded unordered scan
 * merges those legacy docs back in. */
export async function listFactsRecent(ownerKey: string, limit: number): Promise<Fact[]> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid || limit <= 0) return [];
    const owner = ownerKey || 'legacy';
    const visible: Fact[] = [];
    const seen = new Set<string>();
    let exhausted = false;
    let lastDoc: QueryDocumentSnapshot | null = null;
    // R2-P3-S16-L2: no scan cap — pages of 500 until `limit` visible
    // facts are collected or the ordered scan exhausts. The old
    // max(limit*5, 500) cap silently returned a short list when
    // other pairings' newer facts filled the scan window, with older
    // own facts never reached.
    while (visible.length < limit) {
      const query = factsRef(db, uid).orderBy('updatedAtMs', 'desc').limit(500);
      const page: QuerySnapshot = lastDoc ? await query.startAfter(lastDoc).get() : await query.get();
      const docs = page.docs;
      if (docs.length === 0) { exhausted = true; break; }
      for (const d of docs) {
        const fact = toFact(d.id, d.data());
        seen.add(fact.id);
        if (!fact.deleted && ownerMatches(fact.pairing || 'legacy', owner)) visible.push(fact);
        if (visible.length >= limit) break;
      }
      if (docs.length < 500) { exhausted = true; break; }
      lastDoc = docs[docs.length - 1];
    }
    if (exhausted && visible.length < limit) {
      // Facts missing updatedAtMs are invisible to the ordered query;
      // page the whole collection by document id (R2-P3-S16-L2: the
      // old single unordered .limit(500) scan hid legacy facts past
      // the first 500 docs) and merge those docs back in.
      let last: QueryDocumentSnapshot | null = null;
      for (;;) {
        const query = factsRef(db, uid).orderBy('__name__').limit(500);
        const page: QuerySnapshot = last ? await query.startAfter(last).get() : await query.get();
        if (page.docs.length === 0) break;
        for (const d of page.docs) {
          if (seen.has(d.id)) continue;
          const data = d.data();
          if (typeof data.updatedAtMs === 'number') continue; // ordered scan already covered it
          const fact = toFact(d.id, data);
          if (!fact.deleted && ownerMatches(fact.pairing || 'legacy', owner)) visible.push(fact);
        }
        if (page.docs.length < 500) break;
        last = page.docs[page.docs.length - 1];
      }
    }
    visible.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return visible.slice(0, limit);
  } catch {
    return [];
  }
}

/** R2-P2-S16-M6: aggregation count() for status — counting must not
 * download every document. Returns null when the handle has no
 * count() (test fakes) so the caller falls back to listing, and
 * throws on a real failure so the caller can flag degraded.
 * R2-P3-S16-L2: pre-stamp facts (no pairing field, legacy pool) are
 * counted via total-minus-stamped, so status no longer undercounts
 * exactly the legacy pool. */
async function countVisibleFacts(owner: string): Promise<number | null> {
  const db = getDb();
  const uid = getUid();
  if (!db || !uid) return null;
  const ref = factsRef(db, uid) as unknown as {
    where?: (field: string, op: string, value: unknown) => { count?: () => { get: () => Promise<{ data: () => { count: number } }> } };
    count?: () => { get: () => Promise<{ data: () => { count: number } }> };
  };
  if (typeof ref.where !== 'function' || typeof ref.count !== 'function') return null;
  const countOf = async (q: { count?: () => { get: () => Promise<{ data: () => { count: number } }> } }): Promise<number | null> => {
    if (typeof q.count !== 'function') return null;
    return (await q.count().get()).data().count;
  };
  // Stamped facts visible to the caller. The owner pool is every
  // owner pairing's stamp plus 'legacy' (R2-P3-S16-M1 symmetry);
  // when the pool is too large for one `in` query, fall back to
  // listing (null) rather than undercounting.
  let stampedVisible: number | null;
  if (isOwnerKey(owner)) {
    const pool = [...new Set(['legacy', ...getOwnerPairingIds()])];
    if (pool.length > 30) return null;
    stampedVisible = await countOf(ref.where('pairing', 'in', pool));
  } else {
    stampedVisible = await countOf(ref.where('pairing', '==', owner));
  }
  if (stampedVisible === null) return null;
  if (!isOwnerKey(owner)) return stampedVisible;
  // R2-P3-S16-L2: pre-stamp facts have no pairing field, so no
  // pairing query can count them — they are the legacy pool's.
  // Count them as total minus docs carrying a pairing value.
  const [total, withPairing] = await Promise.all([
    countOf(ref),
    countOf(ref.where('pairing', '!=', null)),
  ]);
  if (total === null || withPairing === null) return null;
  return stampedVisible + Math.max(0, total - withPairing);
}

async function countCloudConversations(): Promise<number | null> {
  const db = getDb();
  const uid = getUid();
  if (!db || !uid) return null;
  const ref = conversationsRef(db, uid) as unknown as {
    count?: () => { get: () => Promise<{ data: () => { count: number } }> };
  };
  if (typeof ref.count !== 'function') return null;
  const snap = await ref.count().get();
  return snap.data().count;
}

/**
 * R1 H3 one-off migration: re-stamp facts an owner pairing wrote
 * while on its own pairing id back to 'legacy', the shared owner
 * pool — so the owner's legacy browser (phone) sees them too. Only
 * facts stamped with the caller's own owner pairing id move; legacy
 * facts and other pairings' facts are untouched. Returns the number
 * re-stamped. A no-op for the legacy owner itself (its facts are
 * already legacy-stamped).
 */
export async function migrateOwnerPairingFactsToLegacy(ownerKey = 'legacy'): Promise<number> {
  const owner = ownerKey || 'legacy';
  if (owner === 'legacy') return 0;
  const visible = await listFacts(owner);
  let moved = 0;
  for (const fact of visible) {
    if (fact.pairing !== owner) continue;
    if (await upsertFact({ ...fact, pairing: 'legacy' })) moved++;
  }
  return moved;
}

/**
 * F6: reports whether the write landed — syncUp gates its counts on
 * this instead of counting a swallowed failure as synced. Returns
 * false when cloud is disabled, the fact is invalid, or the write
 * failed. Never throws.
 */
export async function upsertFact(fact: Fact): Promise<boolean> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return false;
    if (!fact.id || typeof fact.text !== 'string') return false;
    await factsRef(db, uid)
      .doc(fact.id)
      .set(
        clean({
          text: fact.text,
          createdAtMs: fact.createdAtMs || Date.now(),
          updatedAtMs: fact.updatedAtMs || Date.now(),
          pairing: fact.pairing || 'legacy',
          deleted: false,
        }),
        { merge: true },
      );
    return true;
  } catch {
    // best-effort — never throws
    return false;
  }
}

/**
 * F2: delete one cloud fact by id — the missing half of
 * setUserMemory. Without this, a fact deleted from the local file
 * was re-merged from Firestore on the next read and the user's edit
 * was silently undone. setUserMemory calls this for every cloud fact
 * absent from the new content. No-op when cloud is disabled or the
 * doc is absent. Never throws.
 */
export async function deleteFact(factId: string): Promise<boolean> {
  try {
    const db = getDb();
    const uid = getUid();
    // R2-P2-S16-M5: report whether the delete landed (like
    // upsertFact) — setUserMemory must not claim success when the
    // cloud delete failed and the fact will resurrect on next read.
    if (!db || !uid || !factId) return false;
    await factsRef(db, uid).doc(factId).set({ deleted: true, deletedAtMs: Date.now(), updatedAtMs: Date.now() }, { merge: true });
    return true;
  } catch {
    // best-effort — never throws
    return false;
  }
}

// ---------------------------------------------------------------------------
// Conversations + messages
// ---------------------------------------------------------------------------
function toConversation(id: string, data: Record<string, unknown>): CloudConversation {
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    id,
    title: typeof data.title === 'string' ? data.title : 'Untitled chat',
    createdAtMs: num(data.createdAtMs),
    updatedAtMs: num(data.updatedAtMs),
    isScheduled: data.isScheduled === true,
  };
}

/**
 * L7: the conversation list used to be an unbounded .get() on the
 * whole collection — the app side may have written far more than the
 * site ever lists. Reads are paged (500/page, like listFactsPaged)
 * instead of silently truncating at the first 500 — R2-P1-S16-L5:
 * the old `.limit(500)` meant syncDown never pulled cloud
 * conversations past the newest 500 down, and getStatus reported the
 * capped length as the count. The `degraded` flag tells callers a
 * failure apart from an empty cloud, so a sync never treats "cloud is
 * down" as "nothing to sync" (F6). listCloudConversations keeps the
 * old shape for existing callers.
 */
export async function listCloudConversationsDetailed(): Promise<{
  conversations: CloudConversation[];
  degraded: boolean;
}> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return { conversations: [], degraded: false };
    const all: CloudConversation[] = [];
    let lastDoc: QueryDocumentSnapshot | null = null;
    for (;;) {
      // R2-P2-S16-L7: document-id pagination + client sort, so
      // conversations missing updatedAtMs are not silently excluded.
      const query = conversationsRef(db, uid).orderBy('__name__').limit(500);
      const page: QuerySnapshot = lastDoc ? await query.startAfter(lastDoc).get() : await query.get();
      const docs = page.docs;
      if (docs.length === 0) break;
      for (const d of docs) all.push(toConversation(d.id, d.data()));
      if (docs.length < 500) break;
      lastDoc = docs[docs.length - 1];
    }
    all.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return { conversations: all, degraded: false };
  } catch {
    return { conversations: [], degraded: true };
  }
}

/** B20-H5: delete one durable-memory conversation entirely —
 * messages subcollection, per-chat memory doc, and the conversation
 * doc — so a deleted chat cannot resurrect via memory sync. Returns
 * false only on a cloud failure (no cloud = nothing to delete). */
export async function deleteCloudConversation(conversationId: string): Promise<boolean> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid || !conversationId) return true;
    const ref = conversationsRef(db, uid).doc(conversationId);
    for (const sub of ['messages', 'chatMemory']) {
      for (;;) {
        const snap = await ref.collection(sub).limit(400).get();
        if (snap.docs.length === 0) break;
        const batch = db.batch();
        for (const d of snap.docs) batch.delete(d.ref);
        await batch.commit();
        if (snap.docs.length < 400) break;
      }
    }
    await ref.delete();
    return true;
  } catch {
    return false;
  }
}

export async function listCloudConversations(): Promise<CloudConversation[]> {
  return (await listCloudConversationsDetailed()).conversations;
}

/** L7 + F6: like listCloudConversationsDetailed, for one
 * conversation's messages — newest 500 (the merge caps at 500
 * anyway), with a degraded flag instead of a silent []. */
export async function getCloudMessagesDetailed(conversationId: string): Promise<{
  messages: CloudMessage[];
  degraded: boolean;
}> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid || !conversationId) return { messages: [], degraded: false };
    const snap = await conversationsRef(db, uid)
      .doc(conversationId)
      .collection('messages')
      .orderBy('createdAtMs', 'desc')
      .limit(500)
      .get();
    const out: CloudMessage[] = snap.docs.map((d) => {
      const data = d.data();
      const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      return clean({
        id: d.id,
        text: typeof data.text === 'string' ? data.text : '',
        role: typeof data.role === 'string' ? data.role : 'ASSISTANT',
        toolLabel: typeof data.toolLabel === 'string' ? data.toolLabel : undefined,
        createdAtMs: num(data.createdAtMs),
      });
    });
    // R2-P2-S16-L7: orderBy(createdAtMs) excludes messages missing
    // the field. When the ordered read was not full, one bounded
    // unordered scan merges those legacy messages back in.
    if (snap.docs.length < 500) {
      try {
        // R2-P3-S16-L2: page by document id until exhausted — the
        // old single .limit(500) scan hid legacy messages past the
        // first 500 docs.
        const seenIds = new Set(out.map((m) => m.id));
        let last: QueryDocumentSnapshot | null = null;
        for (;;) {
          const query = conversationsRef(db, uid).doc(conversationId).collection('messages')
            .orderBy('__name__').limit(500);
          const extra: QuerySnapshot = last ? await query.startAfter(last).get() : await query.get();
          if (extra.docs.length === 0) break;
          for (const d of extra.docs) {
            if (seenIds.has(d.id)) continue;
            const data = d.data();
            if (typeof data.createdAtMs === 'number') continue;
            out.push(clean({
              id: d.id,
              text: typeof data.text === 'string' ? data.text : '',
              role: typeof data.role === 'string' ? data.role : 'ASSISTANT',
              toolLabel: typeof data.toolLabel === 'string' ? data.toolLabel : undefined,
              createdAtMs: 0,
            }));
          }
          if (extra.docs.length < 500) break;
          last = extra.docs[extra.docs.length - 1];
        }
      } catch { /* supplementary scan is best-effort */ }
    }
    out.sort((a, b) => a.createdAtMs - b.createdAtMs);
    return { messages: out.slice(-500), degraded: false };
  } catch {
    return { messages: [], degraded: true };
  }
}

export async function getCloudMessages(conversationId: string): Promise<CloudMessage[]> {
  return (await getCloudMessagesDetailed(conversationId)).messages;
}

/** F6: reports whether the write landed (see upsertFact). */
export async function upsertCloudConversation(conv: CloudConversation): Promise<boolean> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return false;
    if (!conv.id) return false;
    await conversationsRef(db, uid)
      .doc(conv.id)
      .set(
        clean({
          title: conv.title || 'Untitled chat',
          createdAtMs: conv.createdAtMs || Date.now(),
          updatedAtMs: conv.updatedAtMs || Date.now(),
          isScheduled: conv.isScheduled,
        }),
        { merge: true },
      );
    return true;
  } catch {
    // best-effort — never throws
    return false;
  }
}

/** F6: reports whether the write landed (see upsertFact). */
export async function upsertCloudMessage(conversationId: string, msg: CloudMessage): Promise<boolean> {
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return false;
    if (!conversationId || !msg.id) return false;
    await conversationsRef(db, uid)
      .doc(conversationId)
      .collection('messages')
      .doc(msg.id)
      .set(
        clean({
          text: msg.text || '',
          role: msg.role || 'ASSISTANT',
          toolLabel: msg.toolLabel,
          createdAtMs: msg.createdAtMs || Date.now(),
        }),
      );
    return true;
  } catch {
    // best-effort — never throws
    return false;
  }
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------
/**
 * Merge a cloud conversation's messages into the local copy by derived
 * id (H37): the union of local + cloud messages, sorted by timestamp,
 * capped at the 500 newest. Local-only turns are PRESERVED, never
 * discarded by a wholesale replace — the old code replaced the local
 * message list with the cloud's whenever the cloud row was newer, so
 * site turns written since the last sync were permanently lost (the
 * route runs down-then-up). Returns how many local-only messages were
 * kept vs dropped by the cap, so a sync result can report the loss
 * instead of hiding it.
 */
function mergeLocalAndCloudMessages(
  local: LocalChatMessage[],
  cloud: CloudMessage[],
): { messages: LocalChatMessage[]; preserved: number; dropped: number; cloudKept: number } {
  // Union by id: a cloud message is keyed by its cloud id, a local one
  // by its derived id (localMessageToCloudId) — the two match exactly
  // for a message that was synced up from this site, so a re-download
  // never duplicates it. App-originated cloud messages keep their own
  // ids and can never collide with a local derived id.
  const cloudIds = new Set(cloud.map((m) => m.id));
  const localOnly = local.filter((m) => !cloudIds.has(localMessageToCloudId(m)));
  const cloudLocal = cloud.map(cloudToLocalMessage);
  const merged = new Map<string, LocalChatMessage>();
  cloud.forEach((cm, i) => {
    merged.set(cm.id, cloudLocal[i]);
  });
  // A turn the cloud holds under its own app id (not the derived id)
  // already exists locally as the down-synced copy — same role/text/at,
  // different key. Adding the local copy under its derived id would
  // duplicate the turn on every re-merge (the skip-branch merge in
  // syncDown re-merges already-merged files). The cloud copy already
  // represents it, so skip the local twin. Two genuinely distinct
  // turns with identical role/text/at already collide under the
  // derived-id scheme, so this loses nothing the id union kept.
  const cloudContent = new Set(cloudLocal.map((m) => `${m.role}\n${String(m.at)}\n${m.text}`));
  for (const lm of localOnly) {
    if (cloudContent.has(`${lm.role}\n${String(lm.at)}\n${lm.text}`)) continue;
    merged.set(localMessageToCloudId(lm), lm);
  }
  const sorted = [...merged.values()].sort((a, b) => a.at - b.at);
  const kept = sorted.slice(-500);
  // Local-only turns are the same object references in `kept` when they
  // survive the cap, so identity counts preserved exactly.
  const preserved = localOnly.filter((m) => kept.includes(m)).length;
  const cloudKept = cloudLocal.filter((m) => kept.includes(m)).length;
  return { messages: kept, preserved, dropped: localOnly.length - preserved, cloudKept };
}

/**
 * Pull cloud rows into the local mirror. A cloud conversation is written
 * locally only when it is missing locally or strictly newer than the
 * local copy (updatedAtMs wins; a tie keeps the local row — the shared
 * LWW tie rule, L97); otherwise it counts as skipped. Cloud facts
 * missing from the caller's memory file are appended. Messages are
 * immutable and merged by id (union, sorted, capped at 500 newest) —
 * local-only turns survive a newer cloud row (H37). A cloud
 * conversation imported as a new local file is claimed for the caller
 * first (L97), and a cloud row colliding with a second pairing's local
 * session is skipped, never overwritten. All-zero counts when cloud is
 * disabled. Never throws.
 */
export async function syncDown(ownerKey = 'legacy'): Promise<SyncDownResult> {
  const owner = ownerKey || 'legacy';
  const zero: SyncDownResult = { conversations: 0, messages: 0, facts: 0, skipped: 0, messagesPreserved: 0, messagesDropped: 0 };
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return zero;
    const out: SyncDownResult = { ...zero };

    // F6: a cloud outage must never read as "the cloud is empty".
    // Every cloud read below reports degraded; when any of them is
    // degraded the merge for that section is skipped, the counts stay
    // 0, and lastSyncAtMs does NOT advance — a failed sync is
    // distinguishable from a successful empty one, and the next sync
    // retries instead of believing the work is done.
    let degraded = false;

    // Facts first — cheap, independent of conversations.
    // R2-P3-S16-M2: hold the memory lock across the cloud-fact read
    // -> append. setUserMemory holds the same lock across its cloud
    // read -> local write -> cloud deletes; with only the append
    // locked, a delete landing between syncDown's cloud read and its
    // append was resurrected from the stale `fresh` list.
    const factLockOwner = isOwnerKey(owner) ? 'legacy' : owner;
    await withMemoryWriteLock(`memory:${factLockOwner}`, async () => {
      const { facts: cloudFacts, degraded: factsDegraded, tombstones } = await listFactsPaged(owner);
      if (factsDegraded) { degraded = true; return; }
      const localFacts = await readOwnerMemoryFacts(owner);
      const have = new Set(localFacts);
      const tombstoned = new Set((tombstones ?? []).map((f) => f.text.trim()));
      const fresh = cloudFacts.map((f) => f.text.trim()).filter((t) => t && !have.has(t) && !tombstoned.has(t));
      out.facts = await appendLocalMemoryFactsLocked(fresh, owner);
    });

    // Conversations + messages.
    const { conversations: cloudConvs, degraded: convsDegraded } = await listCloudConversationsDetailed();
    if (convsDegraded) degraded = true;
    for (const conv of cloudConvs) {
      // Never overwrite another pairing's local session, even when
      // the cloud row is newer (L97): a colliding id is skipped
      // before any fetch. (Re-checked inside the lock below — the
      // owner can change while the cloud fetch is in flight.)
      const preOwner = getSessionOwner(conv.id);
      if (preOwner !== null && !ownerMatches(preOwner, owner)) {
        out.skipped++;
        continue;
      }
      // Fetch BEFORE taking the chat lock (R2-P2-S16-M2): the lock is
      // held across re-load -> merge -> write, so a saveChatTurn
      // landing during the cloud fetch is included in the merge
      // instead of being overwritten by a stale snapshot — without
      // blocking turns for the whole network fetch.
      const { messages: cloudMessages, degraded: msgsDegraded } = await getCloudMessagesDetailed(conv.id);
      if (msgsDegraded) {
        // F6: without the cloud messages the merge would write the
        // local turns under the cloud's newer timestamp (or create a
        // phantom empty import) — skip and retry next sync.
        degraded = true;
        out.skipped++;
        continue;
      }
      await withMemoryWriteLock(chatWriteLockKey(conv.id), async () => {
        const local = await readLocalChat(conv.id);
        if (local) {
          const localOwner = getSessionOwner(conv.id);
          if (localOwner !== null && !ownerMatches(localOwner, owner)) {
            out.skipped++;
            return;
          }
          if (local.updatedAt >= conv.updatedAtMs) {
            // MEM-M1: the local row wins on updatedAt/title — but the
            // cloud may still hold messages this device never saw.
            // Merge cloud-only messages by id WITHOUT touching the
            // local updatedAt/title/createdAt.
            const localDerivedIds = new Set(local.messages.map((m) => localMessageToCloudId(m)));
            const newCloud = cloudMessages.filter((cm) => !localDerivedIds.has(cm.id));
            if (newCloud.length > 0) {
              const merged = mergeLocalAndCloudMessages(local.messages, cloudMessages);
              // MEM-M1 follow-up: gate on the derived-id set, not
              // length (the 500 cap can keep lengths equal).
              const mergedIds = new Set(merged.messages.map((m) => localMessageToCloudId(m)));
              const localIds = new Set(local.messages.map((m) => localMessageToCloudId(m)));
              const mergedChanged =
                mergedIds.size !== localIds.size || [...mergedIds].some((id) => !localIds.has(id));
              if (mergedChanged) {
                await writeLocalChatLocked({ ...local, id: conv.id, messages: merged.messages });
                out.messages += Math.max(0, merged.messages.length - local.messages.length);
                out.messagesPreserved += merged.preserved;
                out.messagesDropped += merged.dropped;
              }
            }
            out.skipped++;
            return;
          }
          const merged = mergeLocalAndCloudMessages(local.messages, cloudMessages);
          const chat: LocalChat = {
            id: conv.id,
            title: conv.title || 'Untitled chat',
            createdAt: conv.createdAtMs,
            updatedAt: conv.updatedAtMs,
            messages: merged.messages,
          };
          try {
            await writeLocalChatLocked(chat);
            out.conversations++;
            out.messages += merged.cloudKept;
            out.messagesPreserved += merged.preserved;
            out.messagesDropped += merged.dropped;
          } catch {
            out.skipped++;
          }
          return;
        }
        // New local file (R2-P2-S16-M3): claim AFTER the successful
        // fetch, inside the lock, and honour a refused claim — a
        // target already recorded to another pairing (claimed but
        // still empty) must never receive the owner's cloud
        // conversation. Owner imports claim the shared 'legacy' pool
        // so the legacy browser is not locked out of them.
        const claimKey = isOwnerKey(owner) ? 'legacy' : owner;
        claimSession(conv.id, claimKey);
        const targetOwner = getSessionOwner(conv.id);
        if (targetOwner === null || !ownerMatches(targetOwner, owner)) {
          out.skipped++;
          return;
        }
        const kept = cloudMessages.slice(-500);
        const chat: LocalChat = {
          id: conv.id,
          title: conv.title || 'Untitled chat',
          createdAt: conv.createdAtMs,
          updatedAt: conv.updatedAtMs,
          messages: kept.map(cloudToLocalMessage),
        };
        try {
          await writeLocalChatLocked(chat);
          out.conversations++;
          out.messages += kept.length;
        } catch {
          out.skipped++;
        }
      });
    }
    // F6: lastSyncAtMs advances only on a clean sync — a degraded run
    // leaves it where it was, so the status still shows the last time
    // a sync actually succeeded.
    if (!degraded) lastSyncAtMs = Date.now();
    return out;
  } catch {
    return zero;
  }
}

/**
 * Push local rows to the cloud. A local conversation is upserted only
 * when it is missing in the cloud or strictly newer than the cloud row;
 * local messages whose derived id is absent from the cloud are upserted
 * (messages are immutable). Local memory.md lines missing from the cloud
 * are upserted as facts.
 *
 * H36 (defence in depth — the route already rejects non-owners, but
 * this function must never be the leak): only the CALLER's own chats
 * are uploaded — a local chat is synced only when its session owner
 * matches the caller's owner key (legacy-owned chats match the legacy
 * owner and any owner pairing, exactly like getStatus). A second
 * pairing's chats never reach the owner's Firestore, even if an
 * internal caller forgets the route gate. Facts come from the caller's
 * own memory file only (readOwnerMemoryFacts), never from another
 * pairing's file.
 *
 * L95: a fact whose text already exists in the cloud is skipped, not
 * re-upserted — the old code stamped every fact with the whole file's
 * mtime on every run, so any memory.md rewrite re-bumped every fact's
 * updatedAtMs and churned the cloud as if all facts had changed.
 * All-zero counts when cloud is disabled. Never throws.
 */
export async function syncUp(ownerKey = 'legacy'): Promise<SyncUpResult> {
  const owner = ownerKey || 'legacy';
  const zero: SyncUpResult = { conversations: 0, messages: 0, facts: 0 };
  try {
    const db = getDb();
    const uid = getUid();
    if (!db || !uid) return zero;
    const out: SyncUpResult = { ...zero };

    // Facts (caller's own file only).
    // R1 H3: re-home facts this owner pairing previously wrote under
    // its own pairing id into the shared legacy pool first, so the
    // owner's other browsers see them. This run's new facts keep
    // their pairing: owner stamp below until a later run re-homes
    // them; listFacts already shows both to any owner pairing.
    await migrateOwnerPairingFactsToLegacy(owner);
    // F6: same degraded discipline as syncDown — a failed cloud read
    // is not an empty cloud, a failed upsert is not a synced row, and
    // lastSyncAtMs advances only when nothing failed.
    let degraded = false;
    let failed = false;
    const localFacts = await readOwnerMemoryFactsWithMtime(owner);
    const { facts: cloudFacts, degraded: factsDegraded, tombstones } = await listFactsPaged(owner);
    if (factsDegraded) { degraded = true; } else {
      const tombstoneIds = new Set((tombstones ?? []).map((f) => f.id));
      const tombstoneTexts = new Set((tombstones ?? []).map((f) => f.text.trim()));
      const cloudById = new Map(cloudFacts.map((f) => [f.id, f]));
      const cloudByText = new Map(cloudFacts.map((f) => [f.text, f]));
      for (const text of localFacts.facts) {
        const id = factIdForText(text);
        if (tombstoneIds.has(id) || tombstoneTexts.has(text)) continue;
        const existing = cloudById.get(id) || cloudByText.get(text);
        // Same text already in the cloud — nothing changed, no bump (L95).
        if (existing) continue;
        if (
          await upsertFact({
            id,
            text,
            createdAtMs: localFacts.mtimeMs,
            updatedAtMs: localFacts.mtimeMs,
            // R1 H3: stamp the writer's pairing (mirrors
            // memory.ts appendUserMemory) instead of defaulting to
            // 'legacy' — the fact belongs to this owner pairing.
            pairing: owner,
          })
        ) {
          out.facts++;
        } else {
          failed = true;
        }
      }
    }

    // Conversations + messages (caller's own chats only — H36).
    const localChats = (await listLocalChats()).filter(
      (c) => ownerMatches(getSessionOwner(c.id) ?? 'legacy', owner),
    );
    const { conversations: cloudConvs, degraded: convsDegraded } = await listCloudConversationsDetailed();
    if (convsDegraded) {
      degraded = true;
    } else {
      const cloudByConvId = new Map(cloudConvs.map((c) => [c.id, c]));
      for (const chat of localChats) {
        const existing = cloudByConvId.get(chat.id);
        const isScheduled = existing?.isScheduled === true;
        if (!existing || chat.updatedAt > existing.updatedAtMs) {
          if (
            await upsertCloudConversation({
              id: chat.id,
              title: chat.title || 'Untitled chat',
              createdAtMs: chat.createdAt,
              updatedAtMs: chat.updatedAt,
              isScheduled,
            })
          ) {
            out.conversations++;
          } else {
            failed = true;
          }
        }
        const { messages: cloudMessages, degraded: msgsDegraded } = await getCloudMessagesDetailed(chat.id);
        if (msgsDegraded) {
          // Without the cloud message list, every local message looks
          // unsynced — attempting them all would count failures as
          // syncs (the upsert guard below would catch it, but the
          // write storm is pointless). Skip this chat's messages.
          degraded = true;
          continue;
        }
        const cloudIds = new Set(cloudMessages.map((m) => m.id));
        for (const m of chat.messages) {
          const cloudMsg = localToCloudMessage(m);
          if (cloudIds.has(cloudMsg.id)) continue;
          if (await upsertCloudMessage(chat.id, cloudMsg)) {
            out.messages++;
          } else {
            failed = true;
          }
        }
      }
    }
    // F6: lastSyncAtMs advances only on a clean sync.
    if (!degraded && !failed) lastSyncAtMs = Date.now();
    return out;
  } catch {
    return zero;
  }
}
