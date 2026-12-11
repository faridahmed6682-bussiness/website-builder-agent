// Handoff between the app (Nexus-ai6) and this site, via Firestore.
//
// The app and the site share the SAME conversation shapes (see
// docs/CHAT_AGENT_SITE.md — verbatim app shapes):
//   conversation { id, title, createdAtMs, updatedAtMs, isScheduled }
//   message      { id, text, role, toolLabel?, createdAtMs }
//   role is USER | ASSISTANT | TOOL
// Merge rules: upsert by id; updatedAtMs wins for conversations; messages
// are immutable.
//
// This module consumes W2's durableMemory.ts through the exact signatures
// in the design doc. The durable-memory module may not exist yet (W2 works
// in parallel), so it is loaded with a dynamic import behind a variable
// specifier: when the module is absent (or a function is missing) the
// matching operation falls back to local-only behaviour and never throws.
// Once W2's module lands, the same import resolves it with no change here.
//
// Local side: the site's existing chat JSON format (server/agent/memory.ts):
// data/chats/<session>.json, read through listChats()/loadChat(). memory.ts
// exports no writer for an arbitrary message list (saveChatTurn only
// appends one user+assistant pair), so continueInSite writes the file
// directly in the exact StoredChat shape — same directory, same filename
// rule, same JSON — and the result opens through the existing
// GET /api/chats/:id route. Nothing about the local format is invented.
//
// Role mapping (local ChatMessage only has 'user' | 'model'):
//   cloud USER -> local 'user'; cloud ASSISTANT -> local 'model';
//   cloud TOOL -> local 'model' with "[<toolLabel>] " prefixed to the text
//   (the label is dropped when absent). Local 'user' -> cloud USER and
//   local 'model' -> cloud ASSISTANT on the way back up.
import fs from 'fs/promises';
import path from 'path';
import { chatFileStem, chatWriteLockKey, listChats, loadChat, withMemoryWriteLock } from './memory.ts';
import { claimSession, getSessionOwner, ownerMatches } from './sessionOwnership.ts';
import { isOwnerPairing } from './pairingRegistry.ts';
import type { ChatMessage, StoredChat } from './memory.ts';

// ---------------------------------------------------------------------------
// Cloud shapes (verbatim app shapes)
// ---------------------------------------------------------------------------
export type CloudRole = 'USER' | 'ASSISTANT' | 'TOOL';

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

export type ConversationSource = 'cloud' | 'local' | 'both';

export interface MergedConversation extends CloudConversation {
  /** Where this row is known: cloud only, local only, or both. */
  source: ConversationSource;
  /**
   * Local message count when the conversation exists locally, else 0 —
   * the cloud conversation list carries no per-conversation count, so a
   * cloud-only row reports 0 until it is continued into a local session.
   */
  messageCount: number;
}

export interface ContinueResult {
  sessionId: string;
  title: string;
  messageCount: number;
  /** Local-only turns kept by the union merge when the cloud was newer
   * (M82): turns that were never synced up and would have been
   * discarded by the old wholesale overwrite. */
  localMessagesPreserved: number;
  /** Local-only turns dropped by the 500-message cap during the merge
   * (oldest first). 0 in the normal case. */
  localMessagesDropped: number;
}

export interface SyncResult {
  synced: boolean;
  conversationUpserted: boolean;
  messagesUpserted: number;
  messagesSkipped: number;
  error?: string;
}

export interface HandoffStatus {
  mode: 'local' | 'cloud';
  configured: boolean;
  uidLinked: boolean;
  uid: string | null;
  counts: {
    facts: number;
    conversations: number;
    localConversations: number;
    cloudConversations: number;
  };
  lastSyncAtMs: number | null;
}

/** Error with an HTTP status for the routes layer (never a secret). */
export class HandoffError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HandoffError';
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// W2 durableMemory access — dynamic import + per-function fallback
// ---------------------------------------------------------------------------
interface DurableStatus {
  mode: 'local' | 'cloud';
  configured: boolean;
  uidLinked: boolean;
  uid: string | null;
  counts: { facts: number; conversations: number };
  lastSyncAtMs: number | null;
}

interface DurableMemoryClient {
  isCloudEnabled: () => boolean;
  getStatus: () => Promise<DurableStatus>;
  listCloudConversations: () => Promise<CloudConversation[]>;
  getCloudMessages: (conversationId: string) => Promise<CloudMessage[]>;
  upsertCloudConversation: (conv: CloudConversation) => Promise<void>;
  upsertCloudMessage: (conversationId: string, msg: CloudMessage) => Promise<void>;
}

/** Literal specifier (R3 precompile): durableMemory.ts now exists, so the
 * import is a string literal — esbuild bundles it into the plain-Node
 * server bundle instead of leaving a runtime import that plain node
 * cannot resolve ('./durableMemory.ts' has no .js counterpart on disk). */
let cachedClient: DurableMemoryClient | null = null;

function isFn(v: unknown): v is (...args: never[]) => unknown {
  return typeof v === 'function';
}

/**
 * Load W2's durableMemory module when present. Every function is checked
 * individually, so a partially-landed module still works: missing pieces
 * fall back to local-only behaviour (empty lists, no-op writes, cloud
 * reported as disabled). Never throws.
 */
async function loadDurableMemory(): Promise<DurableMemoryClient | null> {
  if (cachedClient) return cachedClient;
  let mod: Record<string, unknown>;
  try {
    mod = await import('./durableMemory.ts');
  } catch (err: unknown) {
    // R3 M5: durableMemory.ts exists now (literal precompile import) —
    // a failure here is a real breakage, not "not landed yet". Log it
    // loudly instead of silently falling back to local-only mode.
    console.error('[handoff] durableMemory import failed — handoff runs local-only:', err instanceof Error ? err.message : String(err));
    return null;
  }
  const client: DurableMemoryClient = {
    isCloudEnabled: () =>
      isFn(mod.isCloudEnabled) ? Boolean(mod.isCloudEnabled()) : false,
    getStatus: async () => {
      if (!isFn(mod.getStatus)) {
        return {
          mode: 'local' as const,
          configured: false,
          uidLinked: false,
          uid: null,
          counts: { facts: 0, conversations: 0 },
          lastSyncAtMs: null,
        };
      }
      return (mod.getStatus as () => Promise<DurableStatus>)();
    },
    listCloudConversations: async () =>
      isFn(mod.listCloudConversations)
        ? ((await (mod.listCloudConversations as () => Promise<unknown>)()) as CloudConversation[])
        : [],
    getCloudMessages: async (conversationId: string) =>
      isFn(mod.getCloudMessages)
        ? ((await (mod.getCloudMessages as (id: string) => Promise<unknown>)(conversationId)) as CloudMessage[])
        : [],
    upsertCloudConversation: async (conv: CloudConversation) => {
      if (isFn(mod.upsertCloudConversation)) {
        await (mod.upsertCloudConversation as (c: CloudConversation) => Promise<void>)(conv);
      }
    },
    upsertCloudMessage: async (conversationId: string, msg: CloudMessage) => {
      if (isFn(mod.upsertCloudMessage)) {
        await (mod.upsertCloudMessage as (id: string, m: CloudMessage) => Promise<void>)(conversationId, msg);
      }
    },
  };
  cachedClient = client;
  return client;
}

/** True when the durable-memory module is present AND reports cloud on. */
async function cloudAvailable(): Promise<boolean> {
  try {
    const client = await loadDurableMemory();
    return client ? client.isCloudEnabled() : false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Local chat file helpers (mirror of server/agent/memory.ts — it exports
// no writer for an arbitrary message list, so the writer is reproduced
// here; the StoredChat JSON shape is unchanged). The filename MUST use
// the shared hash-suffixed stem (MEM-L2): the legacy sanitised-only
// name would collide for ids that sanitise identically, and a file
// written here must be findable by memory.ts loadChat.
// ---------------------------------------------------------------------------
const CHATS_DIR = path.resolve(process.cwd(), 'data', 'chats');

function safeSessionId(sessionId: string): string {
  return (sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

function chatPath(sessionId: string): string {
  return path.join(CHATS_DIR, `${chatFileStem(sessionId)}.json`);
}

async function writeLocalChat(chat: StoredChat): Promise<void> {
  // R2-P1-S16-M4: serialised on the same per-chat lock as saveChatTurn
  // (see memory.ts) — an import landing while a turn's save is in
  // flight used to lose one side's whole-file write.
  return withMemoryWriteLock(chatWriteLockKey(chat.id), async () => {
    await fs.mkdir(CHATS_DIR, { recursive: true });
    await fs.writeFile(chatPath(chat.id), JSON.stringify(chat, null, 2), 'utf-8');
    // MEM-L2 follow-up: the first hash-file write retires the pre-hash
    // legacy file (see memory.ts saveChatTurn) — best-effort, never throws.
    if (chat.id === safeSessionId(chat.id)) await fs.unlink(path.join(CHATS_DIR, `${safeSessionId(chat.id)}.json`)).catch(() => {});
  });
}

// ---------------------------------------------------------------------------
// Shape mapping
// ---------------------------------------------------------------------------
function cloudToLocalMessage(m: CloudMessage): ChatMessage {
  if (m.role === 'USER') return { role: 'user', text: m.text || '', at: m.createdAtMs };
  if (m.role === 'TOOL') {
    const label = (m.toolLabel || '').trim();
    return { role: 'model', text: label ? `[${label}] ${m.text || ''}` : m.text || '', at: m.createdAtMs };
  }
  return { role: 'model', text: m.text || '', at: m.createdAtMs };
}

/** FNV-1a 32-bit hash, hex — stable id for a local message (local
 * messages carry no id). Deterministic per (role, text, timestamp), so a
 * re-sync upserts the same cloud document id instead of duplicating. */
function hashText(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function localToCloudMessage(m: ChatMessage): CloudMessage {
  return {
    id: `site-${String(m.at)}-${hashText(`${m.role}\n${m.text}`)}`,
    text: m.text,
    role: m.role === 'user' ? 'USER' : 'ASSISTANT',
    createdAtMs: m.at,
  };
}

// ---------------------------------------------------------------------------
// Exported pure mappers (unit-testable without cloud)
// ---------------------------------------------------------------------------
/** Site StoredChat → cloud conversation document (exact field names). */
export function siteChatToCloudConversation(chat: StoredChat): CloudConversation {
  return {
    id: chat.id,
    title: chat.title,
    createdAtMs: chat.createdAt,
    updatedAtMs: chat.updatedAt,
    isScheduled: false,
  };
}

/** Site ChatMessage → cloud message document with an explicit id. No
 * toolLabel key is present (site messages carry none). */
export function siteMessageToCloudMessage(m: ChatMessage, id: string): CloudMessage {
  return {
    id,
    text: m.text,
    role: m.role === 'user' ? 'USER' : 'ASSISTANT',
    createdAtMs: m.at,
  };
}

/** Cloud conversation + messages → site StoredChat (round-trips
 * siteChatToCloudConversation / siteMessageToCloudMessage). */
export function cloudConversationToSiteChat(conv: CloudConversation, messages: CloudMessage[]): StoredChat {
  return {
    id: conv.id,
    title: conv.title,
    createdAt: conv.createdAtMs,
    updatedAt: conv.updatedAtMs,
    messages: messages.map(cloudToLocalMessage),
  };
}

// ---------------------------------------------------------------------------
// 1. Merged conversation list
// ---------------------------------------------------------------------------
/**
 * Cloud conversations merged with the local listChats() rows, deduped by
 * id, newest first. Cloud fields win for a row known in both places (the
 * cloud is the shared source of truth; updatedAtMs decides). Never throws:
 * on a cloud failure the local list is returned on its own.
 *
 * S18-H4: the local part is filtered to the caller's own chats, and the
 * cloud part (the owner's phone conversations) is only ever merged for
 * the legacy owner — a second pairing sees only its own local chats.
 */
/** R3 S01 C-1/M-6: the owner's cloud conversations (their phone
 * conversations) are readable by the legacy caller AND by an owner
 * pairing — never by a non-owner pairing. `ownerKey` is the caller's
 * owner key ('legacy' when no pairing was presented). */
function isOwnerCloudKey(ownerKey?: string): boolean {
  const key = ownerKey || 'legacy';
  return key === 'legacy' || isOwnerPairing(key);
}

export async function listCloudConversations(ownerKey?: string): Promise<MergedConversation[]> {
  const local = await listChats(ownerKey).catch(() => []);
  const localById = new Map(local.map((c) => [c.id, c]));

  let cloud: CloudConversation[] = [];
  try {
    if (isOwnerCloudKey(ownerKey) && (await cloudAvailable())) {
      const client = await loadDurableMemory();
      cloud = (await client?.listCloudConversations()) ?? [];
    }
  } catch {
    cloud = [];
  }

  const out: MergedConversation[] = [];
  const seen = new Set<string>();
  for (const c of cloud) {
    seen.add(c.id);
    const l = localById.get(c.id);
    out.push({
      id: c.id,
      title: c.title || 'Untitled chat',
      createdAtMs: c.createdAtMs,
      updatedAtMs: c.updatedAtMs,
      isScheduled: c.isScheduled,
      source: l ? 'both' : 'cloud',
      messageCount: l ? l.messageCount : 0,
    });
  }
  for (const l of local) {
    if (seen.has(l.id)) continue;
    out.push({
      id: l.id,
      title: l.title || 'Untitled chat',
      createdAtMs: l.updatedAt,
      updatedAtMs: l.updatedAt,
      isScheduled: false,
      source: 'local',
      messageCount: l.messageCount,
    });
  }
  out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return out;
}

// ---------------------------------------------------------------------------
// 2. Continue a cloud conversation in a local site session
// ---------------------------------------------------------------------------
/** M82 — merge cloud messages into a local chat by derived id (same
 * union rule as durableMemory.syncDown): a local message is keyed by
 * its derived cloud id, a cloud message by its cloud id; the two match
 * exactly for a message synced up from this site, so a re-import never
 * duplicates it. Returns the merged list (sorted, 500 newest) plus how
 * many local-only turns were kept vs dropped by the cap. */
export function mergeCloudMessagesIntoLocal(
  local: ChatMessage[],
  cloud: CloudMessage[],
): { messages: ChatMessage[]; preserved: number; dropped: number } {
  const cloudIds = new Set(cloud.map((m) => m.id));
  const localOnly = local.filter((m) => !cloudIds.has(localToCloudMessage(m).id));
  const cloudLocal = cloud.map(cloudToLocalMessage);
  const merged = new Map<string, ChatMessage>();
  cloud.forEach((cm, i) => {
    merged.set(cm.id, cloudLocal[i]);
  });
  for (const lm of localOnly) merged.set(localToCloudMessage(lm).id, lm);
  const sorted = [...merged.values()].sort((a, b) => a.at - b.at);
  const kept = sorted.slice(-500);
  const preserved = localOnly.filter((m) => kept.includes(m)).length;
  return { messages: kept, preserved, dropped: localOnly.length - preserved };
}

/**
 * Fetch a cloud conversation + its messages and write them into a local
 * site session (data/chats/<session>.json, StoredChat shape) so the site's
 * chat pipeline continues it. Returns the session to open.
 *
 * - targetSessionId (from the POST body) names the local session; when
 *   omitted the cloud conversation id is used.
 * - When the conversation already exists locally and local is
 *   newer-or-equal by updatedAtMs, the existing session is returned
 *   without overwriting it.
 * - When a different local chat already uses a requested target session
 *   id, this fails (409) rather than overwriting someone else's chat.
 * - When the cloud is newer (same id), local and cloud messages are
 *   MERGED by id (M82) — local-only turns are preserved, not discarded
 *   by a wholesale overwrite; the result reports how many were kept.
 * - Throws HandoffError (404 cloud conversation not found, 503 cloud not
 *   configured, 409 target session taken). Callers (routes) map it to HTTP.
 */
export async function continueInSite(
  cloudId: string,
  targetSessionId?: string,
  ownerKey?: string,
): Promise<ContinueResult> {
  const cleanCloudId = (cloudId || '').trim();
  if (!cleanCloudId) throw new HandoffError(400, 'Conversation id is required.');
  // S18-H4: continuing a cloud conversation imports the owner's phone
  // conversation — only the owner may do it (legacy caller or an owner
  // pairing, R3 S01 C-1). A second pairing gets a 403, never the
  // owner's cloud history.
  if (!isOwnerCloudKey(ownerKey)) {
    throw new HandoffError(403, 'Cloud conversations belong to the owner.');
  }
  if (!(await cloudAvailable())) {
    throw new HandoffError(503, 'Cloud memory is not configured.');
  }
  const client = await loadDurableMemory();
  if (!client) throw new HandoffError(503, 'Cloud memory is not configured.');

  const cloudList = await client.listCloudConversations();
  const cloud = cloudList.find((c) => c.id === cleanCloudId);
  if (!cloud) throw new HandoffError(404, 'Cloud conversation not found.');

  const target = safeSessionId(targetSessionId && targetSessionId.trim() ? targetSessionId : cleanCloudId);
  const sameId = target === safeSessionId(cleanCloudId);

  const existing = await loadChat(target);
  if (existing) {
    // S18-H4: the target session may already belong to another pairing —
    // importing the owner's cloud conversation over it would overwrite
    // their chat (and hand the session id back to the caller). A
    // legacy-owned target belongs to the owner, so an owner pairing
    // may import over it (R3 S01 C-1).
    const targetOwner = getSessionOwner(target);
    if (targetOwner !== null && !ownerMatches(targetOwner, ownerKey || 'legacy')) {
      throw new HandoffError(409, 'A local chat already uses that session id.');
    }
    if (sameId && existing.updatedAt >= cloud.updatedAtMs) {
      // Local copy is newer-or-equal: keep it, do not overwrite.
      return {
        sessionId: existing.id,
        title: existing.title,
        messageCount: existing.messages.length,
        localMessagesPreserved: existing.messages.length,
        localMessagesDropped: 0,
      };
    }
    if (!sameId) {
      throw new HandoffError(409, 'A local chat already uses that session id.');
    }
    // Same id and cloud is newer: merge (M82) instead of overwriting
    // with cloud messages only — local-only turns survive.
    const cloudMessages = await client.getCloudMessages(cleanCloudId);
    const merged = mergeCloudMessagesIntoLocal(existing.messages, cloudMessages);
    const mergedChat: StoredChat = {
      id: target,
      title: cloud.title || 'Untitled chat',
      createdAt: cloud.createdAtMs,
      updatedAt: cloud.updatedAtMs,
      messages: merged.messages,
    };
    await writeLocalChat(mergedChat);
    return {
      sessionId: mergedChat.id,
      title: mergedChat.title,
      messageCount: mergedChat.messages.length,
      localMessagesPreserved: merged.preserved,
      localMessagesDropped: merged.dropped,
    };
  }

  const cloudMessages = await client.getCloudMessages(cleanCloudId);
  const sorted = [...cloudMessages].sort((a, b) => a.createdAtMs - b.createdAtMs);
  // Local history is capped at 500 messages (same invariant as
  // saveChatTurn in memory.ts): keep the newest 500 on import.
  const kept = sorted.slice(-500);
  const chat: StoredChat = {
    id: target,
    title: cloud.title || 'Untitled chat',
    createdAt: cloud.createdAtMs,
    updatedAt: cloud.updatedAtMs,
    messages: kept.map(cloudToLocalMessage),
  };
  // Claim the imported session for the caller before writing, so it is
  // owned instead of landing as unclaimed/legacy data (same rule as
  // syncDown's import claim, L97).
  claimSession(target, ownerKey || 'legacy');
  await writeLocalChat(chat);
  return {
    sessionId: chat.id,
    title: chat.title,
    messageCount: chat.messages.length,
    localMessagesPreserved: 0,
    localMessagesDropped: 0,
  };
}

// ---------------------------------------------------------------------------
// 3. Sync one local site session up to the cloud
// ---------------------------------------------------------------------------
/**
 * Write a local session's conversation + any messages not yet in the cloud,
 * in the app's exact shapes, via W2's upsert functions. Best-effort: never
 * throws — cloud disabled, session missing, or any failure resolves to a
 * result with synced: false and a plain error message (no secrets).
 *
 * Merge rules applied: a conversation upsert is skipped when the cloud row
 * is newer than the local one; a message is upserted only when its derived
 * id is absent from the cloud (messages are immutable, upsert by id).
 */
export async function syncSiteTurnToCloud(sessionId: string): Promise<SyncResult> {
  const empty: SyncResult = {
    synced: false,
    conversationUpserted: false,
    messagesUpserted: 0,
    messagesSkipped: 0,
  };
  try {
    // Pass the raw id: loadChat hashes it (the same stem saveChatTurn
    // wrote) and falls back to the pre-hash name. Sanitising first
    // would hash the sanitised id and miss the file for ids with
    // characters the sanitiser rewrites.
    const chat = await loadChat(sessionId || '');
    if (!chat) return { ...empty, error: 'Local chat not found.' };
    if (!(await cloudAvailable())) {
      return { ...empty, error: 'Cloud memory is not configured.' };
    }
    const client = await loadDurableMemory();
    if (!client) return { ...empty, error: 'Cloud memory is not configured.' };

    // Conversation: skip when the cloud row is newer (updatedAtMs wins).
    let isScheduled = false;
    let conversationUpserted = false;
    const cloudList = await client.listCloudConversations();
    const cloudExisting = cloudList.find((c) => c.id === chat.id);
    if (cloudExisting) {
      isScheduled = cloudExisting.isScheduled;
      if (cloudExisting.updatedAtMs > chat.updatedAt) {
        // Cloud is newer — do not clobber it, but messages below may
        // still be new on the cloud side, so continue to the message pass.
      } else {
        await client.upsertCloudConversation({
          id: chat.id,
          title: chat.title || 'Untitled chat',
          createdAtMs: chat.createdAt,
          updatedAtMs: chat.updatedAt,
          isScheduled,
        });
        conversationUpserted = true;
      }
    } else {
      await client.upsertCloudConversation({
        id: chat.id,
        title: chat.title || 'Untitled chat',
        createdAtMs: chat.createdAt,
        updatedAtMs: chat.updatedAt,
        isScheduled: false,
      });
      conversationUpserted = true;
    }

    // Messages: upsert only ids the cloud does not have yet.
    const cloudMessages = await client.getCloudMessages(chat.id);
    const cloudIds = new Set(cloudMessages.map((m) => m.id));
    let messagesUpserted = 0;
    let messagesSkipped = 0;
    for (let i = 0; i < chat.messages.length; i++) {
      const msg = localToCloudMessage(chat.messages[i]);
      if (cloudIds.has(msg.id)) {
        messagesSkipped++;
        continue;
      }
      await client.upsertCloudMessage(chat.id, msg);
      messagesUpserted++;
    }
    return { synced: true, conversationUpserted, messagesUpserted, messagesSkipped };
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Sync failed.';
    return { ...empty, error: message };
  }
}

// ---------------------------------------------------------------------------
// Status for GET /api/handoff/status
// ---------------------------------------------------------------------------
/** Cloud enabled?, uid linked?, counts. Never throws. S18-H4: the local
 * count is the caller's own chats; cloud counts are only reported to
 * the legacy owner (a second pairing's status shows local mode). */
export async function getHandoffStatus(ownerKey?: string): Promise<HandoffStatus> {
  const local = await listChats(ownerKey).catch(() => []);
  const fallback: HandoffStatus = {
    mode: 'local',
    configured: false,
    uidLinked: false,
    uid: null,
    counts: { facts: 0, conversations: 0, localConversations: local.length, cloudConversations: 0 },
    lastSyncAtMs: null,
  };
  try {
    const client = await loadDurableMemory();
    if (!client || !client.isCloudEnabled()) return fallback;
    // S18-H4: cloud counts belong to the owner — a second pairing gets
    // the local-only fallback (its own chat count, no cloud numbers).
    if (!isOwnerCloudKey(ownerKey)) return fallback;
    const s = await client.getStatus();
    return {
      mode: s.mode,
      configured: s.configured,
      uidLinked: s.uidLinked,
      uid: s.uid,
      counts: {
        facts: s.counts.facts,
        conversations: s.counts.conversations,
        localConversations: local.length,
        cloudConversations: s.counts.conversations,
      },
      lastSyncAtMs: s.lastSyncAtMs,
    };
  } catch {
    return fallback;
  }
}
