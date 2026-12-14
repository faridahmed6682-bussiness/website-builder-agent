// Per-chat memory — second memory layer (docs/PER_CHAT_MEMORY.md, verbatim
// contract). Shared memory (identity/facts/goals, one pool across all chats)
// is UNTOUCHED here. Each conversation keeps its own summary, decisions,
// work done and open items at:
//   nexus_users/{uid}/conversations/{conversationId}/chatMemory/memory
// with a local fallback at data/chats/<safeConversationId>.memory.json.
//
// Discipline mirrors durableMemory.ts: cloud is env-gated (same two env
// vars), every function is best-effort and NEVER throws, last-writer-wins
// by updatedAtMs, and no key/token value is ever logged. Recall loads ONLY
// the current chat's record — there is no list-all / cross-chat read in
// the recall path.
//
// L96 — TWO SUMMARIES, ONE CANONICAL: this module's PerChatMemory.summary
// and historyWindow's StoredChat.summary both summarise the same chat.
// StoredChat.summary is canonical (it is the summary turn the model
// sees); this module's summary reuses it whenever it already covers the
// same turns (refreshSummary) instead of rewriting the same turns into
// a second text that can drift and contradict it.
import fs from 'fs/promises';
import path from 'path';
import crypto from 'node:crypto';
import { readChatFileRaw } from './memory.ts';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import {
  getFirestoreDb,
  getCloudUid,
  isCloudEnabled,
  listCloudConversations,
} from './durableMemory.ts';
import { ensureSessionAccess, isOwnerKey, ownerMatches } from './sessionOwnership.ts';
import { chatOnce, cheapChain } from './llmClient.ts';
import { atomicWriteFile } from './atomicFile.ts';
import { scrubKeyMaterial } from './keyScrub.ts';

// ---------------------------------------------------------------------------
// Shape (verbatim contract, schemaVersion 1)
// ---------------------------------------------------------------------------
export interface PerChatMemory {
  conversationId: string;
  summary: string;
  decisions: Array<{ text: string; createdAtMs: number }>;
  workDone: Array<{
    text: string;
    filesChanged?: string[];
    outcome?: string;
    createdAtMs: number;
  }>;
  openItems: string[];
  summarizedUpToMs: number;
  summarizedTurnCount: number;
  updatedAtMs: number;
  schemaVersion: 1;
  /** Pairing that owns this record (M80): 'legacy' for the owner's
   * records, or the pairing id that recorded it. Records written
   * before this stamp existed carry no pairing and are treated as
   * legacy-owned (same stored-data rule as sessionOwnership). A record
   * whose stamp does not match the caller is never returned by load
   * and never overwritten by save. */
  pairing?: string;
}

export interface ChatTurn {
  userText: string;
  assistantText: string;
  toolsUsed?: string[];
  filesChanged?: string[];
  decisions?: string[];
  openItems?: string[];
}

export interface RecordChatTurnOptions {
  totalTurns?: number;
  summarizer?: Summarizer;
  googleSub?: string | null;
  /** Owner key of the caller ('legacy' when omitted). The turn is
   * recorded only when the caller may use this conversation (M80). */
  ownerKey?: string;
}

export interface PerChatMemoryStatus {
  mode: 'local' | 'cloud';
  configured: boolean;
  uidLinked: boolean;
  counts: { chatsWithMemory: number };
}

/** Injectable summariser (tests pass a stub; production uses the cheap model). */
export type Summarizer = (prompt: string, identity?: { ownerKey?: string; googleSub?: string | null }) => Promise<string>;

const SUMMARY_LAG_TURNS = 5;
const MAX_DECISIONS = 50;
const MAX_WORK_DONE = 50;
const MAX_OPEN_ITEMS = 20;
/** Max summary length on read (L4): mirrors memory.ts
 * CHAT_MAX_SUMMARY_CHARS — an oversized cloud/app-written summary
 * must not flow uncapped into the model prompt. */
const MAX_SUMMARY_CHARS = 8 * 1024;
/** Max length of one caller-supplied decision / open-item string
 * (L8): mirrors the 500-char cap `outcome` already has. */
const MAX_DECISION_CHARS = 500;
/** R2-P2-S16-L3: array-count cap for filesChanged/toolsUsed — the
 * per-string cap alone let a huge list bloat the record past the
 * Firestore 1 MB doc limit (write then fails silently). */
const MAX_FILES_CHANGED = 50;

// ---------------------------------------------------------------------------
// Local fallback
// ---------------------------------------------------------------------------
const DATA_DIR = path.resolve(process.cwd(), 'data');
const CHATS_DIR = path.join(DATA_DIR, 'chats');

function safeConversationId(id: string): string {
  return (id || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

// MEM-L2: same hash-suffixed filename as memory.ts chatFileStem — two
// raw ids that sanitise identically no longer share one memory file.
// The stored conversationId is unchanged; only the filename gains the
// hash. Reads fall back to the pre-hash filename.
export function memoryFileStem(rawId: string): string {
  const safe = safeConversationId(rawId);
  const hash = crypto.createHash('sha256').update(rawId || 'default').digest('hex').slice(0, 12);
  return `${safe}-${hash}`;
}

function memoryFilePath(conversationId: string): string {
  return path.join(CHATS_DIR, `${memoryFileStem(conversationId)}.memory.json`);
}

function legacyMemoryFilePath(conversationId: string): string {
  return path.join(CHATS_DIR, `${safeConversationId(conversationId)}.memory.json`);
}

export function emptyMemory(conversationId: string): PerChatMemory {
  const now = Date.now();
  return {
    conversationId,
    summary: '',
    decisions: [],
    workDone: [],
    openItems: [],
    summarizedUpToMs: 0,
    summarizedTurnCount: 0,
    updatedAtMs: now,
    schemaVersion: 1,
  };
}

function toPerChatMemory(
  conversationId: string,
  data: unknown,
  // Status counting passes the filename stem and needs the stored id;
  // every other caller forces the requested/doc id (R2-P2-S16-L2).
  trustStoredId = false,
): PerChatMemory | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const strArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  // L92: caps are enforced on READ as well as on write. A tampered
  // local file or an oversized cloud record (e.g. written by the app)
  // used to flow uncapped into the model prompt until the next
  // recordChatTurn re-capped it. Stored order is newest-first (the
  // write path prepends), so slice(0, MAX) keeps the newest entries.
  return {
    // R2-P2-S16-L2: never trust the stored conversationId over the
    // requested one — a mismatched record used to be written to (and
    // could overwrite) another conversation's local memory file.
    conversationId: trustStoredId && typeof d.conversationId === 'string' && d.conversationId
      ? d.conversationId
      : conversationId,
    // L4: the summary was the one uncapped field here (the L92
    // comment claimed caps were enforced on read, but summary came
    // back verbatim).
    summary: scrubKeyMaterial(str(d.summary)).slice(0, MAX_SUMMARY_CHARS),
    decisions: Array.isArray(d.decisions)
      ? (d.decisions as Array<Record<string, unknown>>)
          .filter((x) => Boolean(x) && typeof x === 'object' && typeof x.text === 'string')
          // R2-P1-S16-L3: cap each decision string too (like the
          // record path already does) — a foreign/tampered record
          // used to flow multi-MB strings into the model prompt.
          .map((x) => ({ text: scrubKeyMaterial(String(x.text)).slice(0, MAX_DECISION_CHARS), createdAtMs: num(x.createdAtMs) }))
          .slice(0, MAX_DECISIONS)
      : [],
    workDone: Array.isArray(d.workDone)
      ? (d.workDone as Array<Record<string, unknown>>)
          .filter((x) => Boolean(x) && typeof x === 'object' && typeof x.text === 'string')
          .map((x) => ({
            text: scrubKeyMaterial(String(x.text)).slice(0, MAX_DECISION_CHARS),
            filesChanged: Array.isArray(x.filesChanged)
              ? (x.filesChanged as unknown[])
                  .filter((f): f is string => typeof f === 'string')
                  .slice(0, MAX_FILES_CHANGED)
                  .map((f) => scrubKeyMaterial(f).slice(0, MAX_DECISION_CHARS))
              : undefined,
            outcome: typeof x.outcome === 'string' ? scrubKeyMaterial(x.outcome).slice(0, MAX_DECISION_CHARS) : undefined,
            createdAtMs: num(x.createdAtMs),
          }))
          .slice(0, MAX_WORK_DONE)
      : [],
    openItems: strArr(d.openItems)
      .map((s) => scrubKeyMaterial(s).slice(0, MAX_DECISION_CHARS))
      .slice(0, MAX_OPEN_ITEMS),
    summarizedUpToMs: num(d.summarizedUpToMs),
    summarizedTurnCount: num(d.summarizedTurnCount),
    updatedAtMs: Math.min(num(d.updatedAtMs), Date.now() + 300_000),
    schemaVersion: 1,
    pairing: typeof d.pairing === 'string' ? d.pairing : undefined,
  };
}

/** R2-P3-S16-L4: capped parse of a stored record for cloneProject's
 * per-chat memory copy — the clone must not write a record verbatim
 * past the read caps. */
export function capPerChatMemoryRecord(conversationId: string, data: unknown): PerChatMemory | null {
  return toPerChatMemory(conversationId, data);
}


/**
 * M80 — the ownership gate every load/record/save runs through. The
 * caller key defaults to 'legacy' (pre-Feature-B owner / Bearer app
 * clients); a session owned by another pairing is refused, failing
 * closed (false). Unclaimed sessions are first-use-claimed for the
 * caller, exactly like the routes do — so an internal caller that
 * forgets the route check still cannot read or overwrite another
 * pairing's memory. Never throws.
 */
function assertPerChatAccess(conversationId: string, ownerKey?: string): boolean {
  try {
    return ensureSessionAccess(conversationId, ownerKey || 'legacy');
  } catch {
    return false;
  }
}

/** True when the caller may see a stored record: its pairing stamp (or
 * 'legacy' when unstamped — pre-stamp records are the owner's) must
 * match the caller under the session-ownership rule (M80).
 *
 * F3: owner pairings are all the same human owner — a record stamped
 * with any owner pairing is visible to the legacy owner and to any
 * other owner pairing, not just to the pairing that wrote it. The old
 * one-way rule (legacy matches an owner pairing, never the reverse)
 * made a phone-recorded turn invisible to the legacy browser, whose
 * next turn then overwrote and destroyed it. A non-owner pairing's
 * record stays private, and a non-owner caller never gains an owner
 * record. */
function pairingAllows(record: PerChatMemory, ownerKey?: string): boolean {
  const caller = ownerKey || 'legacy';
  if (ownerMatches(record.pairing || 'legacy', caller)) return true;
  const stamp = record.pairing || 'legacy';
  return isOwnerKey(stamp) && isOwnerKey(caller);
}

// ---------------------------------------------------------------------------
// M81 — per-conversation serialisation. Two concurrent recordChatTurn
// calls for one chat used to load the same base record, append different
// entries, and the second save silently overwrote the first's entries
// (the updatedAtMs guard only rejects strictly-stale saves, and both
// saves were newer than the base). Turns for one conversation now run
// load → modify → save one at a time, chained per conversation id. The
// chain tail never rejects, so a failed turn cannot poison later ones.
// ---------------------------------------------------------------------------
const perChatQueues = new Map<string, Promise<unknown>>();

function withPerChatLock<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
  const prev = perChatQueues.get(conversationId) ?? Promise.resolve();
  const task = prev.then(() => fn());
  const tail = task.then(
    () => undefined,
    () => undefined,
  );
  perChatQueues.set(conversationId, tail);
  const cleanup = (): void => {
    if (perChatQueues.get(conversationId) === tail) perChatQueues.delete(conversationId);
  };
  task.then(cleanup, cleanup);
  return task;
}

/** Drop undefined values — Firestore rejects undefined field values. */
function clean<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

async function readLocalMemory(conversationId: string): Promise<PerChatMemory | null> {
  // R2-P2-S16-L1: legacy fallback only when the sanitiser does not
  // rewrite the id — otherwise the legacy filename is shared with a
  // colliding raw id (a/b vs a:b) and may be another chat's memory.
  const files = [memoryFilePath(conversationId)];
  if (conversationId === safeConversationId(conversationId)) files.push(legacyMemoryFilePath(conversationId));
  for (const file of files) {
    try {
      const raw = await fs.readFile(file, 'utf-8');
      return toPerChatMemory(conversationId, JSON.parse(raw));
    } catch {
      // try the legacy filename next
    }
  }
  return null;
}

async function writeLocalMemory(memory: PerChatMemory): Promise<void> {
  try {
    await fs.mkdir(CHATS_DIR, { recursive: true });
    await atomicWriteFile(memoryFilePath(memory.conversationId), JSON.stringify(memory, null, 2));
    // MEM-L2 follow-up: the first hash-file write retires the pre-hash
    // legacy .memory.json (see memory.ts saveChatTurn) — best-effort.
    // L1: gated like the read fallback — never unlink a legacy file
    // that may belong to a colliding raw id.
    if (memory.conversationId === safeConversationId(memory.conversationId)) {
      await fs.unlink(legacyMemoryFilePath(memory.conversationId)).catch(() => {});
    }
  } catch {
    // best-effort — never throws
  }
}

async function listLocalMemoryFiles(): Promise<string[]> {
  try {
    const files = await fs.readdir(CHATS_DIR);
    return files.filter((f) => f.endsWith('.memory.json'));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Firestore (never writes the nexus_users/{uid} doc itself)
// ---------------------------------------------------------------------------
function memoryRef(db: Firestore, uid: string, conversationId: string) {
  return db
    .collection('nexus_users')
    .doc(uid)
    .collection('conversations')
    .doc(conversationId)
    .collection('chatMemory')
    .doc('memory');
}

/** B20-H5: delete per-chat memory (local files + cloud doc). */
export async function deletePerChatMemory(conversationId: string): Promise<boolean> {
  let ok = true;
  // C20-M5: legacy path only when the id sanitises to itself (else it
  // may be a colliding chat's shared legacy file).
  const files = [memoryFilePath(conversationId)];
  if (conversationId === safeConversationId(conversationId)) files.push(legacyMemoryFilePath(conversationId));
  for (const file of files) {
    await fs.rm(file, { force: true }).catch(() => { ok = false; });
  }
  try {
    const db = getFirestoreDb();
    const uid = getCloudUid();
    if (db && uid && /^[A-Za-z0-9_-]{1,256}$/.test(conversationId)) {
      await memoryRef(db, uid, conversationId).delete();
    }
  } catch { ok = false; }
  return ok;
}

async function readCloudMemory(conversationId: string): Promise<PerChatMemory | null> {
  try {
    const db = getFirestoreDb();
    const uid = getCloudUid();
    if (!db || !uid || !/^[A-Za-z0-9_-]{1,256}$/.test(conversationId)) return null;
    const snap = await memoryRef(db, uid, conversationId).get();
    if (!snap.exists) return null;
    return toPerChatMemory(conversationId, snap.data() ?? {});
  } catch {
    return null;
  }
}

async function writeCloudMemory(memory: PerChatMemory): Promise<void> {
  try {
    const db = getFirestoreDb();
    const uid = getCloudUid();
    if (!db || !uid) return;
    const ref = memoryRef(db, uid, memory.conversationId);
    // L92: cap before set, like the read path — an oversized record
    // must never land in the cloud uncapped either.
    const data: Record<string, unknown> = {
      conversationId: memory.conversationId,
      summary: scrubKeyMaterial(memory.summary).slice(0, MAX_SUMMARY_CHARS),
      // R2-P1-S16-L3: cap each string too, like the read path — an
      // oversized record must never land in the cloud uncapped either.
      decisions: memory.decisions.slice(0, MAX_DECISIONS).map((d) => ({ ...d, text: scrubKeyMaterial(d.text).slice(0, MAX_DECISION_CHARS) })),
      workDone: memory.workDone.slice(0, MAX_WORK_DONE).map((w) =>
        clean({
          ...w,
          text: scrubKeyMaterial(w.text).slice(0, MAX_DECISION_CHARS),
          outcome: typeof w.outcome === 'string' ? scrubKeyMaterial(w.outcome).slice(0, MAX_DECISION_CHARS) : undefined,
          filesChanged: Array.isArray(w.filesChanged)
            ? w.filesChanged.slice(0, MAX_FILES_CHANGED).map((f) => scrubKeyMaterial(f).slice(0, MAX_DECISION_CHARS))
            : undefined,
        }),
      ),
      openItems: memory.openItems.slice(0, MAX_OPEN_ITEMS).map((s) => scrubKeyMaterial(s).slice(0, MAX_DECISION_CHARS)),
      summarizedUpToMs: memory.summarizedUpToMs,
      summarizedTurnCount: memory.summarizedTurnCount,
      updatedAtMs: memory.updatedAtMs,
      schemaVersion: 1,
      pairing: memory.pairing,
    };
    const cleanData = clean(data);
    // L6: the last-writer-wins guard must be atomic with the write —
    // the old read-then-write let two concurrent writers both pass
    // the guard and the older set win. Handles without runTransaction
    // (the in-memory test fakes) keep the old path.
    if (typeof db.runTransaction === 'function') {
      await db.runTransaction(async (tx: Transaction) => {
        const snap = await tx.get(ref);
        const current = snap.exists
          ? toPerChatMemory(memory.conversationId, snap.data() ?? {})
          : null;
        // Last-writer-wins: never blind-overwrite from a stale read.
        if (current && current.updatedAtMs >= memory.updatedAtMs) return;
        tx.set(ref, cleanData, { merge: false });
      });
      return;
    }
    const current = await readCloudMemory(memory.conversationId);
    // Last-writer-wins: never blind-overwrite from a stale read.
    if (current && current.updatedAtMs >= memory.updatedAtMs) return;
    await ref.set(cleanData, { merge: false });
  } catch {
    // best-effort — never throws
  }
}

/**
 * Save a memory record to both stores, each guarded by the updatedAtMs
 * rule (a store is written only when the incoming record is strictly
 * newer than what that store already holds). M80: the caller must own
 * the conversation — a foreign id is refused (no write anywhere) and
 * the record is stamped with the caller's pairing before it is stored.
 * Never throws.
 */
export async function savePerChatMemory(memory: PerChatMemory, ownerKey?: string): Promise<void> {
  try {
    const owner = ownerKey || 'legacy';
    if (!assertPerChatAccess(memory.conversationId, owner)) return;
    // F3: an owner pairing's record is stamped 'legacy' (the shared
    // owner pool — the same re-homing durableMemory applies to facts),
    // never with the writer's own pairing id. The old stamp made the
    // record invisible to the legacy browser, whose next turn then
    // overwrote it. A non-owner pairing keeps its own stamp (its
    // records stay private to it).
    const stamped: PerChatMemory = { ...memory, pairing: isOwnerKey(owner) ? 'legacy' : owner };
    const local = await readLocalMemory(stamped.conversationId);
    if (!local || stamped.updatedAtMs > local.updatedAtMs) {
      await writeLocalMemory(stamped);
    }
    await writeCloudMemory(stamped);
  } catch {
    // best-effort — never throws
  }
}

// ---------------------------------------------------------------------------
// Recall (read path — current chat only, never throws)
// ---------------------------------------------------------------------------
/**
 * Cloud first when enabled, else local. When cloud is enabled and the
 * local copy is strictly newer, the local copy wins (and is pushed up
 * best-effort). Returns null when there is no record anywhere.
 *
 * M80: the caller must own the conversation (failing closed — a foreign
 * id returns null), and a stored record whose pairing stamp does not
 * match the caller is ignored in both stores. L97: on an exact
 * updatedAtMs tie the LOCAL record wins — the same tie rule as
 * durableMemory.mergeByUpdatedAtMs ("strictly newer replaces, tie
 * keeps local"), so a tie can never flip a record depending on which
 * module merged it.
 */
export async function loadPerChatMemory(
  conversationId: string,
  ownerKey?: string,
): Promise<PerChatMemory | null> {
  try {
    if (!conversationId) return null;
    const owner = ownerKey || 'legacy';
    if (!assertPerChatAccess(conversationId, owner)) return null;
    const [cloudRaw, localRaw] = await Promise.all([
      readCloudMemory(conversationId),
      readLocalMemory(conversationId),
    ]);
    // A record stamped for another pairing is not the caller's record.
    const cloud = cloudRaw && pairingAllows(cloudRaw, owner) ? cloudRaw : null;
    const local = localRaw && pairingAllows(localRaw, owner) ? localRaw : null;
    if (cloud && local) {
      if (local.updatedAtMs > cloud.updatedAtMs) {
        // Local is newer — push it up (best-effort) and return it.
        await writeCloudMemory(local).catch(() => {});
        return local;
      }
      if (cloud.updatedAtMs > local.updatedAtMs) {
        await writeLocalMemory(cloud).catch(() => {});
        return cloud;
      }
      // Tie — local wins (L97); nothing is overwritten either way.
      return local;
    }
    if (cloud) {
      await writeLocalMemory(cloud).catch(() => {});
      return cloud;
    }
    return local;
  } catch {
    return null;
  }
}

/** Context block, verbatim contract format; empty string when no memory. */
export function buildPerChatMemoryBlock(memory: PerChatMemory | null): string {
  if (!memory) return '';
  const hasAny =
    memory.summary.trim() ||
    memory.decisions.length > 0 ||
    memory.workDone.length > 0 ||
    memory.openItems.length > 0;
  if (!hasAny) return '';
  const lines = (items: string[]): string =>
    items.length > 0 ? items.map((t) => `• ${t}`).join('\n') : 'None yet.';
  return [
    'In this chat so far:',
    `Summary: ${memory.summary.trim() || 'Nothing recorded yet.'}`,
    `Decisions: ${lines(memory.decisions.map((d) => d.text))}`,
    `Work done: ${lines(memory.workDone.map((w) => w.text))}`,
    `Open items: ${lines(memory.openItems)}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Summary refresh (cheap model only, async, never blocks the reply)
// ---------------------------------------------------------------------------
/** Turns covered by the summary lag the conversation by >= 5, or the
 * summary is empty while the conversation already has >= 2 turns. */
export function shouldRefreshSummary(memory: PerChatMemory | null, totalTurns: number): boolean {
  if (!memory) return totalTurns >= 2;
  if (!memory.summary.trim() && totalTurns >= 2) return true;
  return totalTurns - memory.summarizedTurnCount >= SUMMARY_LAG_TURNS;
}

/** Prompt for the cheap-model rewrite: old summary + new turns only —
 * the full history is never re-read. */
export function buildSummaryPrompt(oldSummary: string, newTurnsText: string): string {
  return [
    'Rewrite the rolling summary of this chat in 2-4 short sentences, keeping decisions, work done and open items.',
    `Previous summary: ${oldSummary.trim() || '(none yet)'}`,
    `New turns since the last summary:\n${newTurnsText.trim() || '(none)'}`,
    'Reply with only the new summary, no preamble.',
  ].join('\n\n');
}

interface LocalChatMessage {
  role: string;
  text: string;
  at: number;
}

function parseLocalChatMessages(raw: string): LocalChatMessage[] | null {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') return null;
  const msgs = (parsed as { messages?: unknown }).messages;
  if (!Array.isArray(msgs)) return null;
  return msgs.filter((m): m is LocalChatMessage => Boolean(m) && typeof m === 'object');
}

/** L96: the StoredChat rolling summary (historyWindow.ts) for one
 * conversation — its text, how many stored messages it covers
 * (summaryUpTo), and the stored messages themselves. Null when the
 * chat file is absent or unparsable. */
async function readStoredChatSummary(
  conversationId: string,
): Promise<{ summary: string; summaryUpTo: number; messages: LocalChatMessage[] } | null> {
  try {
    // MEM-L2: read through memory.ts so the hash-suffixed filename
    // (and the legacy fallback) applies here too.
    const raw = await readChatFileRaw(conversationId);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as { summary?: unknown; summaryUpTo?: unknown };
    const msgs = parseLocalChatMessages(raw);
    if (!msgs) return null;
    return {
      summary: typeof obj.summary === 'string' ? obj.summary : '',
      summaryUpTo: typeof obj.summaryUpTo === 'number' ? obj.summaryUpTo : 0,
      messages: msgs,
    };
  } catch {
    return null;
  }
}

/** Turns in the local chat file (data/chats/<id>.json), counted as
 * user+assistant message pairs. 0 when the file is absent. */
export async function countLocalChatTurns(conversationId: string): Promise<number> {
  try {
    const raw = await readChatFileRaw(conversationId);
    if (raw === null) return 0;
    const msgs = parseLocalChatMessages(raw);
    if (!msgs) return 0;
    return Math.ceil(msgs.length / 2);
  } catch {
    return 0;
  }
}

/** R2-P2-S16-L4: the turns actually fed to the summariser, captured
 * BEFORE the model call. Feeds the FIRST 20 fresh messages (oldest
 * first) so the stamp can advance exactly to the last fed message
 * and the remainder pages into the next refresh — feeding the last
 * 20 and stamping their max marked the older unfed turns summarised
 * forever, and re-reading the file after the model call also marked
 * turns saved during the call. coveredTurnCount counts user turns
 * at or before the stamp in the same snapshot. Null when the file
 * holds no fresh turns. */
async function fedTurns(
  conversationId: string,
  summarizedUpToMs: number,
): Promise<{ text: string; stampMs: number; coveredTurnCount: number } | null> {
  try {
    const raw = await readChatFileRaw(conversationId);
    if (raw === null) return null;
    const msgs = parseLocalChatMessages(raw);
    if (!msgs) return null;
    const fresh = msgs.filter((m) => (m.at || 0) > summarizedUpToMs);
    if (fresh.length === 0) return null;
    // R2-P3-S16-L6: feed in TIMESTAMP order, not file order — a
    // backdated unfed turn beyond the first-20 file slice used to
    // fall at/under the stamp and be excluded from every future
    // refresh while coveredTurnCount claimed it. Oldest-first by
    // `at` (stable for ties) means every unfed turn is at or after
    // the stamp.
    const ordered = [...fresh].sort((a, b) => (a.at || 0) - (b.at || 0));
    const fed = ordered.slice(0, 20);
    let stampMs = Math.max(...fed.map((m) => m.at || 0));
    // Same-millisecond turns beyond the fed slice share the stamp;
    // step back 1 ms so they stay fresh for the next refresh (the
    // fed same-ms turns are simply re-fed, which is harmless).
    if (ordered.length > fed.length && (ordered[fed.length].at || 0) <= stampMs) {
      stampMs = (ordered[fed.length].at || 0) - 1;
    }
    return {
      text: fed
        .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${(m.text || '').slice(0, 2000)}`)
        .join('\n'),
      stampMs,
      coveredTurnCount: msgs.filter((m) => m.role === 'user' && (m.at || 0) <= stampMs).length,
    };
  } catch {
    return null;
  }
}

async function defaultSummarizer(prompt: string, identity?: { ownerKey?: string; googleSub?: string | null }): Promise<string> {
  const { text } = await chatOnce({
    // C03-H4: never internal/unfiltered — scoped to the chat owner;
    // identity-less/legacy fails closed (summary kept as-is).
    ownerKey: identity?.ownerKey,
    googleSub: identity?.googleSub ?? undefined,
    system: 'You summarise a chat concisely. Reply with only the summary.',
    user: prompt,
    chain: cheapChain(),
    maxTokens: 400,
    timeoutMs: 30000,
  });
  return (text || '').trim();
}

/**
 * Rewrite the summary with the cheapest model when it lags. Returns the
 * (possibly updated) memory; on any model failure the old summary is kept.
 * Never throws.
 *
 * L96 — one summary, not two: the rolling summary in the StoredChat
 * file (historyWindow.ts) is the canonical prompt-visible summary (fed
 * to the model as the summary turn). This per-chat summary mirrors it
 * whenever it already covers the same turns, instead of spending a
 * second model call to rewrite the same turns into a second, drifting
 * text. Only when the StoredChat summary does not cover the turns does
 * the cheap model rewrite run.
 */
export async function refreshSummary(
  memory: PerChatMemory,
  totalTurns: number,
  opts?: { summarizer?: Summarizer; newTurnsText?: string; ownerKey?: string; googleSub?: string | null },
): Promise<PerChatMemory> {
  try {
    if (!shouldRefreshSummary(memory, totalTurns)) return memory;
    // L96: reuse the StoredChat rolling summary when it already covers
    // these turns — no second model call, no drift between the two.
    const stored = await readStoredChatSummary(memory.conversationId);
    if (stored && stored.summary.trim()) {
      const covered = stored.messages.slice(0, Math.min(stored.summaryUpTo, stored.messages.length));
      const coveredTurns = covered.filter((m) => m.role === 'user').length;
      if (coveredTurns >= totalTurns && covered.length > 0) {
        const now = Date.now();
        return {
          ...memory,
          summary: stored.summary.trim(),
          summarizedUpToMs: Math.max(covered[covered.length - 1].at || 0, memory.summarizedUpToMs),
          summarizedTurnCount: coveredTurns,
          updatedAtMs: Math.max(now, memory.updatedAtMs + 1),
        };
      }
    }
    // R2-P2-S16-L4: capture the fed turns + stamp before the model
    // call; opts.newTurnsText is only the fallback for when the chat
    // file does not hold the turn yet (route call before
    // saveChatTurn), where wall-clock now / totalTurns is honest.
    const fed = await fedTurns(memory.conversationId, memory.summarizedUpToMs);
    const turns = fed?.text ?? opts?.newTurnsText ?? '';
    const summarizer = opts?.summarizer ?? defaultSummarizer;
    const next = (await summarizer(buildSummaryPrompt(memory.summary, turns), { ownerKey: opts?.ownerKey, googleSub: opts?.googleSub })).trim();
    if (!next) return memory;
    const now = Date.now();
    return {
      ...memory,
      summary: next,
      summarizedUpToMs: fed ? fed.stampMs : now,
      summarizedTurnCount: fed ? fed.coveredTurnCount : totalTurns,
      updatedAtMs: Math.max(now, memory.updatedAtMs + 1),
    };
  } catch {
    return memory;
  }
}

// ---------------------------------------------------------------------------
// Write-back (write path — fire-and-forget, never blocks the reply)
// ---------------------------------------------------------------------------
/**
 * Record one turn. Appends workDone entries for completed tool actions
 * (toolsUsed / filesChanged) and caller-supplied decisions; openItems
 * change only when the caller supplies them. When no work was done (no
 * tools, no decisions) nothing is appended — only a due summary refresh
 * may run. Never throws; returns the resulting memory (or null when
 * nothing was recorded).
 *
 * M80: the caller's ownerKey (opts.ownerKey, 'legacy' when omitted)
 * must own the conversation — a foreign id records nothing (null).
 * M81: turns for one conversation are serialised per conversation id
 * (load → modify → save runs one at a time), so concurrent turns can
 * no longer silently drop each other's entries.
 */
export async function recordChatTurn(
  conversationId: string,
  turn: ChatTurn,
  opts?: RecordChatTurnOptions,
): Promise<PerChatMemory | null> {
  try {
    if (!conversationId) return null;
    const owner = opts?.ownerKey || 'legacy';
    if (!assertPerChatAccess(conversationId, owner)) return null;
    return await withPerChatLock(conversationId, () => recordChatTurnLocked(conversationId, turn, opts, owner));
  } catch {
    return null;
  }
}

async function recordChatTurnLocked(
  conversationId: string,
  turn: ChatTurn,
  opts: RecordChatTurnOptions | undefined,
  owner: string,
): Promise<PerChatMemory | null> {
  try {
    const now = Date.now();
    const current = (await loadPerChatMemory(conversationId, owner)) ?? emptyMemory(conversationId);
    const tools = (turn.toolsUsed || [])
      .slice(0, MAX_FILES_CHANGED)
      .map((t) => t.trim().slice(0, MAX_DECISION_CHARS))
      .filter(Boolean);
    const files = (turn.filesChanged || [])
      .slice(0, MAX_FILES_CHANGED)
      .map((f) => f.trim().slice(0, MAX_DECISION_CHARS))
      .filter(Boolean);
    // L8: caller-supplied decisions / open items are capped per string
    // (500 chars, like `outcome` below) — a multi-MB decision used to
    // be stored verbatim in the .memory.json, fed whole into the model
    // prompt, and pushed to Firestore, where a >1 MB write fails
    // silently while the local file keeps growing.
    const decisions = (turn.decisions || [])
      .slice(0, MAX_DECISIONS)
      .map((d) => d.trim().slice(0, MAX_DECISION_CHARS))
      .filter(Boolean);
    const openItems = (turn.openItems || [])
      .slice(0, MAX_OPEN_ITEMS)
      .map((t) => t.trim().slice(0, MAX_DECISION_CHARS))
      .filter(Boolean);
    const hasWork = tools.length > 0 || files.length > 0 || decisions.length > 0;

    // Total turns: explicit override (tests) > local chat file > prior count + 1.
    let totalTurns = opts?.totalTurns;
    if (typeof totalTurns !== 'number') {
      const fromFile = await countLocalChatTurns(conversationId);
      totalTurns = fromFile > 0 ? fromFile : current.summarizedTurnCount + 1;
    }

    let next: PerChatMemory = current;
    if (hasWork) {
      const workText =
        files.length > 0
          ? `Worked on: ${files.slice(0, 10).join(', ')}${tools.length ? ` (tools: ${tools.slice(0, 5).join(', ')})` : ''}`
          : `Used tools: ${tools.slice(0, 5).join(', ')}`;
      const workEntry = {
        text: workText,
        filesChanged: files.length ? files : undefined,
        outcome: (turn.assistantText || '').slice(0, 500) || undefined,
        createdAtMs: now,
      };
      next = {
        ...current,
        workDone: [workEntry, ...current.workDone].slice(0, MAX_WORK_DONE),
        decisions: [
          ...decisions.map((text) => ({ text, createdAtMs: now })),
          ...current.decisions,
        ].slice(0, MAX_DECISIONS),
        openItems:
          turn.openItems !== undefined
            ? [...openItems].slice(0, MAX_OPEN_ITEMS)
            : current.openItems,
        updatedAtMs: Math.max(now, current.updatedAtMs + 1),
      };
    }

    // Summary refresh (cheap model only, best-effort, never blocks reply).
    // New-turns text comes from the local chat file; when that file does
    // not hold the turn yet (route call before saveChatTurn), fall back to
    // this turn's own text so the summary is not written from nothing.
    const turnsText =
      `User: ${(turn.userText || '').slice(0, 2000)}\nAssistant: ${(turn.assistantText || '').slice(0, 2000)}`;
    const refreshed = await refreshSummary(next, totalTurns, {
      summarizer: opts?.summarizer,
      newTurnsText: turnsText,
      ownerKey: owner,
      googleSub: opts?.googleSub,
    });
    if (!hasWork && refreshed === next) return null; // nothing recorded
    await savePerChatMemory(refreshed, owner);
    return refreshed;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
/** R1 L1: counts are the CALLER's own — the unscoped version counted
 * every pairing's local files and cloud records, leaking the total
 * number of chats with memory across pairings. Local files are read
 * for their pairing stamp and cloud records for theirs (pairingAllows:
 * legacy records match any owner pairing, foreign stamps never
 * count), exactly like the per-chat read/record routes.
 * R2 L5-R: the count is the UNION of the local + cloud chat ids, not
 * max() — a chat recorded on the phone (cloud-only, not synced down
 * yet) and one recorded here (local-only, not synced up yet) are two
 * chats with memory, and a chat in both stores still counts once. */
export async function getPerChatMemoryStatus(ownerKey?: string): Promise<PerChatMemoryStatus> {
  const owner = ownerKey || 'legacy';
  const fallback: PerChatMemoryStatus = {
    mode: 'local',
    configured: Boolean(
      (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim() &&
        (process.env.AGENT_FIRESTORE_UID || '').trim(),
    ),
    uidLinked: false,
    counts: { chatsWithMemory: 0 },
  };
  try {
    const localFiles = await listLocalMemoryFiles();
    const chatIds = new Set<string>();
    for (const file of localFiles) {
      // MEM-L2: the filename stem is hash-suffixed now, so it is NOT
      // the conversation id — the stored record's conversationId is.
      // R2-P1-S16-L2: parse the record from the file already in hand
      // instead of re-deriving a path from the stem — the old
      // readLocalMemory(stem) truncated stems over 80 chars in its
      // legacy fallback and silently undercounted long-id chats. The
      // stem is kept only as the fallback id for a record that carries
      // no conversationId of its own.
      const stem = file.replace(/\.memory\.json$/, '');
      let record: PerChatMemory | null = null;
      try {
        record = toPerChatMemory(stem, JSON.parse(await fs.readFile(path.join(CHATS_DIR, file), 'utf-8')), true);
      } catch {
        /* unreadable file — skip it */
      }
      if (record && pairingAllows(record, owner)) chatIds.add(record.conversationId);
    }
    fallback.counts.chatsWithMemory = chatIds.size;
    if (!isCloudEnabled()) return fallback;
    const db = getFirestoreDb();
    const uid = getCloudUid();
    if (!db || !uid) return fallback;
    try {
      // R2-P3-S16-L3: read only this uid's subtree — the old
      // collection-group read scanned every nexus_users/* subtree,
      // so other uids' docs consumed the cap and were read into the
      // process before being discarded. Capped, parallel
      // per-conversation reads under nexus_users/{uid} instead; the
      // count saturates at the cap (status only).
      const STATUS_CLOUD_CAP = 1000;
      const convs = (await listCloudConversations()).slice(0, STATUS_CLOUD_CAP);
      for (let i = 0; i < convs.length; i += 20) {
        await Promise.all(convs.slice(i, i + 20).map(async (conv) => {
          try {
            const snap = await memoryRef(db, uid, conv.id).get();
            if (!snap.exists) return;
            const record = toPerChatMemory(conv.id, snap.data() ?? {});
            if (record && pairingAllows(record, owner)) chatIds.add(conv.id);
          } catch {
            // skip this conversation — best-effort
          }
        }));
      }
      return {
        mode: 'cloud',
        configured: true,
        uidLinked: true,
        counts: { chatsWithMemory: chatIds.size },
      };
    } catch {
      return { ...fallback, configured: true, uidLinked: true };
    }
  } catch {
    return fallback;
  }
}
