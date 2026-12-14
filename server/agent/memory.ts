// Memory system — the model itself is stateless, so memory comes from the
// system (like Muse's MEMORY.md), NOT from the model. AI Studio has no
// memory; this agent does.
//
// 1. PROJECTS persist: built sites stay in projects/<session>/ and are listed
//    (GET /api/projects) — reopen, continue, edit, redeploy. Never lost when
//    the chat closes.
// 2. CHAT HISTORY persists per session as JSON (data/chats/<session>.json):
//    reopening a past chat restores the full conversation (GET /api/chats,
//    GET /api/chats/:id); the agent continues where it stopped.
// 3. USER MEMORY FILE: data/memory.md — plain text the user can inspect.
//    Facts, preferences, decisions. Read at the start of every session and
//    updated (via the save_memory tool) when the user states a durable fact.
//    Seeded once from the user's own stated facts; the user can edit it.
//
// HONEST LIMIT: memory lives on the SERVER. On Render it persists across
// devices; on Termux it lives on the phone only. Render free has ephemeral
// disk — a redeploy wipes data/ unless it is backed up. Export any time with
// GET /api/backup (zip of memory.md + chats + projects).
import fs from 'fs/promises';
import path from 'path';
import crypto from 'node:crypto';
import { claimSession, filterOwnedSessionIds, getSessionOwner, isOwnerKey, ownerKeyForPairing, ownerMatches, pairingFileStem, releaseSessionClaim, sessionOwnersForIds, projectDirStem, withProjectDirLock } from './sessionOwnership.ts';
import { isArchiveExcludedPath } from './secretDenyList.ts';
import { SkippedList, StreamingZipWriter, ZIP_ENTRY_MAX_BYTES, ZIP_MAX_ENTRIES } from './streamZip.ts';
import { atomicWriteFile } from './atomicFile.ts';
import { scrubKeyMaterial } from './keyScrub.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
export const MEMORY_FILE = path.join(DATA_DIR, 'memory.md');
const CHATS_DIR = path.join(DATA_DIR, 'chats');
const VERSIONS_DIR = path.join(DATA_DIR, 'versions');
// Mirror of versions.ts META_FILENAME — the per-version meta file.
const VERSION_META_FILENAME = '.nexus-version.json';
const CHAT_IMAGES_DIR = path.join(DATA_DIR, 'chat-images');
const PROJECTS_DIR = path.resolve(process.cwd(), 'projects');

/** R2 MEMORY F4: stored chat history is bounded three ways. The old
 * code kept 500 messages with unbounded text and base64 images inline,
 * then re-parsed + pretty-printed the whole file on every turn.
 *   CHAT_MAX_MESSAGE_CHARS — per-message stored text (the model feed
 *     is already windowed to 12 turns; the file is only for re-display).
 *   CHAT_MAX_FILE_BYTES — whole-file budget; oldest messages are
 *     dropped until the file fits (at least the last 2 stay).
 *   Images are never stored inline — they go to data/chat-images/
 *     and the message keeps the relative path instead. */
export const CHAT_MAX_MESSAGE_CHARS = 8 * 1024;
export const CHAT_MAX_FILE_BYTES = 512 * 1024;
const CHAT_MAX_SUMMARY_CHARS = 8 * 1024;

function truncateStoredText(text: string): string {
  if ((text || '').length <= CHAT_MAX_MESSAGE_CHARS) return text || '';
  return `${text.slice(0, CHAT_MAX_MESSAGE_CHARS)}\n…[stored history truncated to ${String(CHAT_MAX_MESSAGE_CHARS / 1024)} KB]`;
}

/** R3 MEMORY L3: the image directory had a 10 MB per-file cap but no
 * count/total cap, and trimming a chat left its image files behind
 * forever (disk growth only — nothing reads these into memory — but
 * unbounded all the same). 200 files / 200 MB is generous for a chat
 * attachment directory (a 10 MB image is the max single file, typical
 * screenshots are far smaller); oldest first, so a busy session keeps
 * its newest attachments. */
export const CHAT_IMAGES_MAX_FILES = 200;
export const CHAT_IMAGES_MAX_BYTES = 200 * 1024 * 1024;

// Test-only override for the per-owner file cap (a test cannot store
// 200 images). Production never calls this.
let chatImagesMaxFilesOverride: number | null = null;
export function setChatImagesCapsForTests(maxFiles: number | null): void {
  chatImagesMaxFilesOverride = maxFiles;
}

/** Delete one stored chat image by the relative ref kept in a message
 * (`chat-images/<name>`). Refuses anything that is not a plain file
 * name inside the image directory. Best-effort — a missing file is not
 * an error. */
export async function deleteChatImage(ref: string | undefined): Promise<void> {
  if (!ref || !ref.startsWith('chat-images/')) return;
  const name = ref.slice('chat-images/'.length);
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) return;
  await fs.unlink(path.join(CHAT_IMAGES_DIR, name)).catch(() => {});
}

/** Enforce the L3 directory budget (oldest first). Runs after every
 * store, so the directory can only exceed the budget by one file
 * between stores. Best-effort — a prune failure never fails the turn. */
async function pruneChatImages(uploaderSessionId: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(CHAT_IMAGES_DIR);
  } catch {
    return;
  }
  // R2-P3-S16-L1: the budget is PER OWNER — one pairing's uploads
  // used to evict every other pairing's images oldest-first. Only
  // images belonging to the uploader's owner pool are candidates;
  // each pool is pruned on its own stores. The session stem is the
  // filename prefix before `-<timestamp>-<random>.<ext>`; an image
  // whose session has no owner record is legacy-pool (pre-ownership
  // images are the owner's, like stored chats).
  const poolOf = (owner: string | null): string => (owner === null || isOwnerKey(owner) ? 'legacy' : owner);
  const uploaderPool = poolOf(getSessionOwner(uploaderSessionId));
  const stemOf = (name: string): string => {
    const m = /^(.+)-\d+-[a-z0-9]+\.[a-z0-9]+$/i.exec(name);
    return m ? m[1] : name;
  };
  const owners = sessionOwnersForIds([...new Set(names.map(stemOf))]);
  const maxFiles = chatImagesMaxFilesOverride ?? CHAT_IMAGES_MAX_FILES;
  const sized: Array<{ name: string; size: number; mtimeMs: number }> = [];
  let total = 0;
  for (const name of names) {
    if (poolOf(owners.get(stemOf(name)) ?? null) !== uploaderPool) continue;
    try {
      const st = await fs.stat(path.join(CHAT_IMAGES_DIR, name));
      if (!st.isFile()) continue;
      sized.push({ name, size: st.size, mtimeMs: st.mtimeMs });
      total += st.size;
    } catch { /* vanished mid-prune — ignore */ }
  }
  if (sized.length <= maxFiles && total <= CHAT_IMAGES_MAX_BYTES) return;
  sized.sort((a, b) => a.mtimeMs - b.mtimeMs); // oldest first
  let remaining = sized.length;
  for (const entry of sized) {
    if (remaining <= maxFiles && total <= CHAT_IMAGES_MAX_BYTES) break;
    // L5: a failed delete used to count as deleted (total/remaining
    // decremented anyway), so pruning could stop early with the
    // directory still over budget. Decrement only on success — a
    // failed delete leaves the accounting untouched and the next
    // (newer) file is tried instead.
    const deleted = await fs.unlink(path.join(CHAT_IMAGES_DIR, entry.name)).then(
      () => true,
      () => false,
    );
    if (deleted) {
      total -= entry.size;
      remaining--;
    }
  }
}

/** Store an attached image out-of-band and return the relative path
 * to keep in the message (never the base64 inline). Returns null
 * when the image is not decodable base64 — the turn is still saved,
 * just without the image. */
async function storeChatImage(sessionId: string, image: string): Promise<string | null> {
  try {
    const m = /^data:([a-zA-Z0-9/+.-]+);base64,([\s\S]+)$/.exec(image.trim());
    const b64 = m ? m[2] : image.trim();
    const mime = m ? m[1] : 'image/jpeg';
    if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) return null;
    const buf = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
    if (!buf.length || buf.length > 10 * 1024 * 1024) return null;
    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : mime === 'image/gif' ? 'gif' : 'jpg';
    await fs.mkdir(CHAT_IMAGES_DIR, { recursive: true });
    const name = `${projectDirStem(sessionId)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    await fs.writeFile(path.join(CHAT_IMAGES_DIR, name), buf);
    // R3 MEMORY L3: enforce the directory budget after every store.
    await pruneChatImages(sessionId).catch(() => {});
    return `chat-images/${name}`;
  } catch {
    return null;
  }
}

/** Per-pairing memory file (S18-H3): the owner keeps data/memory.md;
 * every other pairing gets its own data/memory-<pairing>.md, so one
 * pairing can never read, overwrite, or poison another's durable
 * memory. The owner's personal seed below is NEVER copied into a
 * second pairing's file. */
export function memoryFileFor(ownerKey: string): string {
  // R2-P2-S16-L8: an owner pairing is the same human as the legacy
  // owner — it shares data/memory.md (the shared owner pool, like
  // facts/sessions/per-chat records), never a split memory file.
  if (!ownerKey || isOwnerKey(ownerKey)) return MEMORY_FILE;
  return path.join(DATA_DIR, `memory-${pairingFileStem(ownerKey)}.md`);
}

/** Pre-L8 per-pairing file for an owner pairing (memory-<pairing>.md).
 * Read as a merge fallback so facts saved there before the owner pool
 * was unified are not orphaned; the next append migrates them into
 * data/memory.md through readUserMemory's merged view. */
function ownerPairingLegacyMemoryFile(ownerKey: string): string {
  return path.join(DATA_DIR, `memory-${pairingFileStem(ownerKey)}.md`);
}

const DEFAULT_MEMORY_OTHER = `# User memory — durable facts about this user (plain text, editable).
# The agent reads this at the start of every session. Update it when the user
# states a durable fact (via the save_memory tool or by editing this file).
`;

const DEFAULT_MEMORY = `# User memory — durable facts about the user (plain text, editable).
# The agent reads this at the start of every session. Update it when the user
# states a durable fact (via the save_memory tool or by editing this file).

- Name: Mehedi Hasan, 22, from Rangpur City, Bangladesh.
- Language: Bengali first (Bangla). He said he does not understand spoken English — reply in Bengali unless he writes in English.
- Business: small businessman / entrepreneur (Munsi Store, crochet export, razors).
- Money rule: free-only, no payment card. No paid API anywhere — Gemini / Groq / OpenRouter free tiers only.
- Phone: Samsung Galaxy A07, 4 GB RAM. Runs the agent in Termux or Render free.
- API keys: 10 Google AI Studio keys (separate accounts/projects), 11 Groq keys, 8 OpenRouter keys. Key values are NEVER asked for in chat and NEVER stored anywhere except env vars / the FreeLLMAPI dashboard, entered by the user himself.
- Routing: tools/code ONLY when the message actually needs it. Casual chat is answered directly, no tools, no code.
- BACKEND RULE (user, 2026-11-27 06:30): default builds are FRONTEND-ONLY (HTML/CSS/JS/React). NEVER do backend/Firebase work unless the user explicitly asks for backend or Firebase work. Firebase is the DEFAULT backend whenever backend work IS asked for (Firebase-direct: browser → Auth + Firestore + Storage + Hosting, no Express). If a request implies backend needs (login, saving user data, orders) but the user did not say backend/Firebase, ASK ONCE whether to add Firebase, then proceed only on yes. EXPRESS RULE (user, 2026-11-27 06:31): NEVER add an Express server to a built app unless the user explicitly says the word "Express" (or asks for a custom Node/Express server). If server logic is needed and the user did not ask for Express, prefer Firebase Cloud Functions first, and ASK before adding any server.
- Hydrogen-saving: the tool loop runs on the cheap model (Flash-Lite / auto:fast); Hydrogen is for planning, coding, debugging and review. The cheap model hands Hydrogen only a short brief, never full tool output.
- Quality: plan first, verify-then-fix (never present a broken build as done), reviewer pass, memory + lessons.
`;

async function ensureDataDir(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

// ---------------------------------------------------------------------------
// Serialised whole-file writes (F5)
// ---------------------------------------------------------------------------
// saveChatTurn / appendUserMemory / setUserMemory are read-modify-write
// of a whole file with no lock: two concurrent calls load the same
// base, each appends its own turn/fact, and the second write silently
// overwrites the first's. Same shape perChatMemory already fixed with
// its per-conversation queue (M81) — this is the same chain, keyed by
// chat id for chat history and by owner for the memory file (a set and
// an append to the SAME file must serialise against each other too,
// or a set's cloud-fact delete (F2) races an append's cloud upsert).
// The chain tail never rejects, so a failed write cannot poison later
// ones. Lock keys are in-memory only; nothing here is re-entrant.
const memoryWriteQueues = new Map<string, Promise<unknown>>();
/** B20-H6: shutdown flush. */
export async function flushMemoryWrites(): Promise<void> {
  await Promise.allSettled([...memoryWriteQueues.values()]);
}

export function withMemoryWriteLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = memoryWriteQueues.get(key) ?? Promise.resolve();
  const task = prev.then(() => fn());
  const tail = task.then(
    () => undefined,
    () => undefined,
  );
  memoryWriteQueues.set(key, tail);
  const cleanup = (): void => {
    if (memoryWriteQueues.get(key) === tail) memoryWriteQueues.delete(key);
  };
  task.then(cleanup, cleanup);
  return task;
}

// ---------------------------------------------------------------------------
// User memory file
// ---------------------------------------------------------------------------
/** R4 MEMORY F-02: memory.md is bounded like lessons.md (64 KB) and the
 * chat-history file (512 KB) already are — the old code appended
 * forever, read the whole file on every turn, merged it with the whole
 * cloud-facts collection, and buffered it whole into every backup ZIP.
 * 512 KB of `- fact` lines is far past any realistic durable memory;
 * the trim drops the OLDEST fact lines first, so the newest facts —
 * the ones the user still cares about — survive. */
export const USER_MEMORY_MAX_BYTES = 512 * 1024;
/** One appended fact line is at most this long — a runaway agent loop
 * appending one huge fact per turn cannot jump the budget in one call. */
export const USER_MEMORY_MAX_LINE_CHARS = 8 * 1024;
/** R2-P1-S16-M2: the cloud-fact merge into every turn's prompt is
 * capped — the 512 KB local budget does not apply to merged text, so
 * a large cloud fact pool was re-fetched and injected whole on every
 * turn. Newest 200 facts / 64 KB of merged text. */
export const READ_USER_MEMORY_MAX_CLOUD_FACTS = 200;
export const READ_USER_MEMORY_MAX_CLOUD_FACT_BYTES = 64 * 1024;

/** Trim memory text to the byte budget, oldest fact lines first.
 * Header/comment lines are kept while any `- ` fact line can still be
 * dropped; a single pathological line is cut to the budget tail. */
export function trimUserMemoryToBudget(content: string, maxBytes: number = USER_MEMORY_MAX_BYTES): string {
  if (Buffer.byteLength(content, 'utf-8') <= maxBytes) return content;
  const lines = content.split('\n');
  // R2-P3-S16-M3: linear — per-line byte sizes computed once, the
  // drop set decided in one pass. The old loop re-joined the whole
  // text per dropped line (O(n^2) on a large fact merge). Drop order
  // is unchanged: oldest `- ` fact lines first, then leading lines,
  // always keeping at least one line.
  const sizes = lines.map((l) => Buffer.byteLength(l, 'utf-8'));
  let total = sizes.reduce((a, b) => a + b, 0) + Math.max(0, lines.length - 1);
  const dropped = new Set<number>();
  const dropOrder = [
    ...lines.map((l, i) => (l.startsWith('- ') ? i : -1)).filter((i) => i >= 0),
    ...lines.map((l, i) => (l.startsWith('- ') ? -1 : i)).filter((i) => i >= 0),
  ];
  for (const idx of dropOrder) {
    if (total <= maxBytes || lines.length - dropped.size <= 1) break;
    dropped.add(idx);
    total -= sizes[idx] + 1; // the line plus one separator
  }
  let out = lines.filter((_, i) => !dropped.has(i)).join('\n');
  if (Buffer.byteLength(out, 'utf-8') > maxBytes) {
    const bytes = Buffer.from(out, 'utf-8');
    out = bytes.subarray(bytes.length - maxBytes).toString('utf-8');
  }
  return out;
}

export async function readUserMemory(ownerKey?: string): Promise<string> {
  const owner = ownerKeyForPairing(ownerKey ?? null);
  const file = memoryFileFor(owner);
  const seed = isOwnerKey(owner) ? DEFAULT_MEMORY : DEFAULT_MEMORY_OTHER;
  let base: string;
  try {
    base = await fs.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      await ensureDataDir();
      await atomicWriteFile(file, seed).catch(() => {});
    } else {
      console.error('[memory] memory file unreadable (not overwritten):', err);
    }
    base = seed;
  }
  // R2-P2-S16-L8 fallback: merge fact lines from an owner pairing's
  // pre-unification memory-<pairing>.md (see above) so they stay
  // visible and migrate on the next append.
  if (owner !== 'legacy' && isOwnerKey(owner)) {
    try {
      const orphan = await fs.readFile(ownerPairingLegacyMemoryFile(owner), 'utf-8');
      const have = factLineSet(base);
      const extra = [...factLineSet(orphan)].filter((t) => !have.has(t));
      if (extra.length > 0) {
        if (!base.endsWith('\n')) base += '\n';
        base = trimUserMemoryToBudget(base + extra.map((t) => `- ${t}\n`).join(''));
      }
    } catch { /* no pre-unification file — nothing to merge */ }
  }
  // Durable-memory read-through (chat-agent SITE phase): when cloud is
  // enabled, facts stored in Firestore are merged into the returned text
  // (cloud lines not already present are appended). Best-effort — a cloud
  // failure never breaks the local read. Facts are scoped by pairing
  // (S18-H3): a pairing only ever reads its own cloud facts.
  try {
    const dm = await import('./durableMemory.ts');
    if (dm.isCloudEnabled()) {
      // R2-P2-S16-M6: bounded newest-first fetch — the merge keeps at
      // most READ_USER_MEMORY_MAX_CLOUD_FACTS, so downloading the
      // whole fact pool on every turn was pure amplification.
      const facts = await dm.listFactsRecent(owner, READ_USER_MEMORY_MAX_CLOUD_FACTS);
      // L94: dedupe against the parsed EXACT fact lines, not a substring
      // test — a cloud fact that merely contains (or is contained in)
      // existing text must still be merged, not silently dropped.
      const have = factLineSet(base);
      const extra = facts
        // R2-P3-S16-M6: cap each fact before the byte-budget loop —
        // one oversized cloud fact used to be pushed whole (the loop
        // exempted the first fact), defeating the prompt budget.
        .map((f) => (f.text || '').trim().slice(0, USER_MEMORY_MAX_LINE_CHARS))
        .filter((t) => t && !have.has(t));
      // R2-P1-S16-M2: cap the merge — newest facts first, within the
      // byte budget (listFactsRecent is newest-first).
      const newest = extra.slice(0, READ_USER_MEMORY_MAX_CLOUD_FACTS);
      let bytes = 0;
      const capped: string[] = [];
      for (const fact of newest) {
        const lineBytes = Buffer.byteLength(`- ${fact}\n`, 'utf-8');
        if (bytes + lineBytes > READ_USER_MEMORY_MAX_CLOUD_FACT_BYTES) break;
        bytes += lineBytes;
        capped.push(fact);
      }
      capped.reverse(); // oldest-first in the merged text, as before
      if (capped.length > 0) {
        if (!base.endsWith('\n')) base += '\n';
        base += capped.map((t) => `- ${t}\n`).join('');
      }
    }
  } catch { /* cloud unavailable — local text stands */ }
  return base;
}

/** L94: the exact `- fact` lines of memory text, as a set. Dedupe must
 * compare whole fact lines — the old `String.includes` substring test
 * silently dropped a new fact that happened to be a substring of (or
 * contain) existing memory text. */
export function factLineSet(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of (text || '').split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('- ')) continue;
    const fact = line.slice(2).trim();
    if (fact) out.add(fact);
  }
  return out;
}

export async function appendUserMemory(line: string, ownerKey?: string): Promise<void> {
  const clean = (line || '').replace(/[\r\n]+/g, ' ').trim().slice(0, USER_MEMORY_MAX_LINE_CHARS);
  if (!clean) return;
  const owner = ownerKeyForPairing(ownerKey ?? null);
  const file = memoryFileFor(owner);
  // F5: serialised per owner file (see withMemoryWriteLock) — a
  // concurrent turn's append must not overwrite this fact, or vice
  // versa. R2-P2-S16-L8: owner pairings share the legacy file, so
  // they must share its lock key too.
  const lockOwner = isOwnerKey(owner) ? 'legacy' : owner;
  return withMemoryWriteLock(`memory:${lockOwner}`, async () => {
    const current = await readUserMemory(owner);
    // L94: exact-line dedupe (see factLineSet) — a fact that is a
    // substring of an existing line is still a new fact.
    if (factLineSet(current).has(clean)) return; // already recorded
    // R4 F-02: rewrite (not appendFile) through the byte budget, so the
    // file can never exceed USER_MEMORY_MAX_BYTES — oldest facts trim out.
    const next = trimUserMemoryToBudget(`${current.endsWith('\n') ? current : `${current}\n`}- ${clean}\n`);
    await ensureDataDir();
    await atomicWriteFile(file, next);
    // Durable-memory write-through (chat-agent SITE phase): the same fact is
    // also upserted to Firestore when cloud is enabled. Best-effort — a
    // cloud failure never breaks the local save. The fact is stamped with
    // the caller's pairing (S18-H3) so it is never read into another
    // pairing's turns.
    try {
      const dm = await import('./durableMemory.ts');
      if (dm.isCloudEnabled()) {
        const now = Date.now();
        await dm.upsertFact({
          id: dm.factIdForText(clean),
          text: clean,
          createdAtMs: now,
          updatedAtMs: now,
          // L8: stamp the shared owner pool, not the pairing id.
          pairing: lockOwner,
        });
      }
    } catch { /* cloud unavailable — local save stands */ }
  });
}

export async function setUserMemory(content: string, ownerKey?: string): Promise<void> {
  const owner = ownerKeyForPairing(ownerKey ?? null);
  // F5: same per-owner-file lock as appendUserMemory — a set racing
  // an append to the same file would otherwise lose one of the
  // writes (L8: owner pairings share the legacy lock key).
  const lockOwner = isOwnerKey(owner) ? 'legacy' : owner;
  return withMemoryWriteLock(`memory:${lockOwner}`, async () => {
    await ensureDataDir();
    // R4 F-02: a whole-file set is trimmed to the budget (newest kept) —
    // the POST /api/memory route additionally rejects payloads over the
    // budget with 413 instead of silently trimming a user's paste.
    const trimmed = trimUserMemoryToBudget(content);
    // R2-P1-S16-M3: the cloud delete below must be verified against a
    // successful read FIRST — on a degraded read the local file is NOT
    // rewritten at all (and the call throws), instead of saving
    // locally, reporting success, and letting the next read resurrect
    // the "deleted" fact from the cloud.
    let cloudDegraded = false;
    let cloudDeleteFailed = false;
    try {
      const dm = await import('./durableMemory.ts');
      if (dm.isCloudEnabled()) {
        const { facts: cloudFacts, degraded } = await dm.listFactsPaged(owner);
        if (degraded) {
          cloudDegraded = true;
        } else {
          // F2: a fact deleted from the local file must also be deleted
          // from Firestore — otherwise readUserMemory re-merges it from
          // the cloud on the next read (and the next appendUserMemory
          // persists it back into the local file), so the user's edit
          // is silently undone. The submitted content is the merged
          // view the UI showed, so any cloud fact absent from it was
          // deliberately removed. The local file is written only after
          // the cloud read succeeded, so a failed read cannot strand a
          // local delete the cloud never saw.
          const keep = factLineSet(trimmed);
          await atomicWriteFile(memoryFileFor(owner), trimmed);
          const cloudTexts = new Set(cloudFacts.map((f) => (f.text || '').trim()));
          for (const text of keep) {
            if (!cloudTexts.has(text)) {
              const now = Date.now();
              if (!(await dm.upsertFact({ id: dm.factIdForText(text), text, createdAtMs: now, updatedAtMs: now, pairing: lockOwner }))) cloudDeleteFailed = true;
            }
          }
          for (const fact of cloudFacts) {
            const text = (fact.text || '').trim();
            // R2-P2-S16-M5: a failed cloud delete must not report
            // success — the fact would resurrect on the next read.
            // Attempt every delete, then fail the edit so the user
            // can retry (the retry re-reads and re-deletes).
            if (text && !keep.has(text) && !(await dm.deleteFact(fact.id))) {
              cloudDeleteFailed = true;
            }
          }
          if (!cloudDeleteFailed) return;
        }
      }
    } catch (err) { console.error('[memory] cloud memory check failed:', err); cloudDegraded = true; }
    if (cloudDegraded) {
      throw new Error('Cloud memory is unavailable — the edit was not saved, so a deleted fact cannot be silently restored from the cloud on the next read.');
    }
    if (cloudDeleteFailed) {
      throw new Error('A deleted fact could not be removed from cloud memory — please save the edit again so it is not silently restored on the next read.');
    }
    await atomicWriteFile(memoryFileFor(owner), trimmed);
  });
}

// ---------------------------------------------------------------------------
// Chat history (per session JSON)
// ---------------------------------------------------------------------------
export interface ChatMessage {
  role: 'user' | 'model';
  text: string;
  at: number;
  /** R2 MEMORY F4: relative path of an attached image under
   * data/chat-images/ — never inline base64 (old chats may still
   * hold inline data URLs; they are dropped by the file byte budget
   * as the chat grows). */
  image?: string;
}

export interface StoredChat {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  /** Rolling summary of the turns that fell out of the model history window
   * (Step 3): ~200-300 tokens of condensed context, written by the cheap
   * model. The full message list is kept — only what the model sees is capped. */
  summary?: string;
  /** Number of stored messages (from the start) covered by `summary`. */
  summaryUpTo?: number;
}

function safeSessionId(sessionId: string): string {
  return (sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

/** R2-P1-S16-M4: the per-chat serialisation key, shared by every
 * whole-file chat writer — saveChatTurn / updateChatSummary here and
 * the syncDown / handoff writers in durableMemory.ts / handoff.ts.
 * Keyed by the SANITISED id (the stored chat.id): a raw id and its
 * sanitised form are the same chat file, so they must share one lock. */
export function chatWriteLockKey(sessionId: string): string {
  return `chat:${safeSessionId(sessionId)}`;
}

/** MEM-L2: the chat FILE name carries a hash of the RAW id. Sanitising
 * alone collides: `a/b`, `a:b` and `a b` all become `a_b`, and two ids
 * sharing an 80-char prefix truncate identically — the second chat
 * used to silently overwrite the first. The hash suffix (12 hex chars
 * of SHA-256) makes the filename unique per raw id. The STORED chat.id
 * is deliberately unchanged (listings, project dirs and the ownership
 * registry key off it) — only the filename gains the hash. */
export function chatFileStem(rawId: string): string {
  const safe = safeSessionId(rawId);
  const hash = crypto.createHash('sha256').update(rawId || 'default').digest('hex').slice(0, 12);
  return `${safe}-${hash}`;
}

function chatPath(sessionId: string): string {
  return path.join(CHATS_DIR, `${chatFileStem(sessionId)}.json`);
}

/** Pre-MEM-L2 filename (sanitised id only) — read as a fallback so
 * chats written before the hash suffix stay reachable. */
function legacyChatPath(sessionId: string): string {
  return path.join(CHATS_DIR, `${safeSessionId(sessionId)}.json`);
}

/** Raw chat-file text with the same new-then-legacy fallback (shared
 * by perChatMemory's summary/turn-count readers). */
/** B20-H5: delete the local chat file(s) for a session. Legacy file
 * only when the sanitiser does not rewrite the id (collision guard). */
export async function deleteLocalChatFiles(sessionId: string): Promise<boolean> {
  let ok = true;
  await fs.rm(chatPath(sessionId), { force: true }).catch(() => { ok = false; });
  if (sessionId === safeSessionId(sessionId)) {
    await fs.rm(legacyChatPath(sessionId), { force: true }).catch(() => { ok = false; });
  }
  // C20-M5: also the chat's images and .corrupt-*/tmp backups.
  try {
    const stem = projectDirStem(sessionId);
    for (const name of await fs.readdir(CHAT_IMAGES_DIR).catch(() => [] as string[])) {
      if (name.startsWith(`${stem}-`)) await fs.rm(path.join(CHAT_IMAGES_DIR, name), { force: true }).catch(() => { ok = false; });
    }
    const base = path.basename(chatPath(sessionId));
    for (const name of await fs.readdir(CHATS_DIR).catch(() => [] as string[])) {
      if (name.startsWith(`${base}.corrupt-`) || name.startsWith(`${base}.tmp-`)) {
        await fs.rm(path.join(CHATS_DIR, name), { force: true }).catch(() => { ok = false; });
      }
    }
  } catch { ok = false; }
  return ok;
}

export async function readChatFileRaw(sessionId: string): Promise<string | null> {
  try {
    return await fs.readFile(chatPath(sessionId), 'utf-8');
  } catch {
    // Legacy fallback only for the sanitised form: a raw id the
    // sanitiser rewrites (a:b) shares its legacy filename with a
    // colliding raw id (a/b), so the legacy file may be a DIFFERENT
    // chat (same reasoning as the loadChat scan gate below).
    if (sessionId !== safeSessionId(sessionId)) return null;
    try {
      return await fs.readFile(legacyChatPath(sessionId), 'utf-8');
    } catch {
      return null;
    }
  }
}

/** R2-P3-S16-L7: validate a parsed chat file before trusting it —
 * the stored id must be the requested id or its sanitised form (the
 * stored-id convention), and messages must be well-shaped. A
 * mismatched/tampered/colliding file is treated as absent instead
 * of merging one conversation's turns into another's. */
export function parseStoredChat(data: unknown, sessionId: string): StoredChat | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (typeof d.id !== 'string' || (d.id !== sessionId && d.id !== safeSessionId(sessionId))) return null;
  if (!Array.isArray(d.messages)) return null;
  const messages: ChatMessage[] = [];
  for (const m of d.messages as unknown[]) {
    if (!m || typeof m !== 'object') continue;
    const msg = m as Record<string, unknown>;
    if (msg.role !== 'user' && msg.role !== 'model') continue;
    if (typeof msg.text !== 'string') continue;
    messages.push({
      role: msg.role,
      text: msg.text,
      at: typeof msg.at === 'number' && Number.isFinite(msg.at) ? msg.at : 0,
      ...(typeof msg.image === 'string' ? { image: msg.image } : {}),
    });
  }
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    id: d.id,
    title: typeof d.title === 'string' && d.title ? d.title : 'Untitled chat',
    createdAt: num(d.createdAt),
    updatedAt: num(d.updatedAt),
    messages,
    ...(typeof d.summary === 'string' ? { summary: d.summary } : {}),
    ...(typeof d.summaryUpTo === 'number' ? { summaryUpTo: d.summaryUpTo } : {}),
  };
}

export async function loadChat(sessionId: string): Promise<StoredChat | null> {
  try {
    const raw = await readChatFileRaw(sessionId);
    if (raw !== null) {
      const chat = parseStoredChat(JSON.parse(raw) as unknown, sessionId);
      if (chat) return chat;
      // Mismatched/corrupt file at the definitive filename: absent
      // for a raw id; a sanitised-form caller may still find the
      // real chat by stored-id scan below.
      if (sessionId !== safeSessionId(sessionId)) return null;
    }
  } catch {
    if (sessionId !== safeSessionId(sessionId)) return null;
  }
  // R2-P1-S16-L6: the filename lookups hash the id they are given, but
  // the file was filed under the hash of the RAW id — callers that pass
  // the sanitised form (cloneProject, listProjects, handoff) miss it
  // for ids with characters the sanitiser rewrites. Fall back to a scan
  // by stored chat.id (only on a filename miss, so the hot path is
  // untouched).
  //
  // The scan is only for the sanitised form, though: the stored id IS
  // the sanitised form, so it cannot tell colliding raw ids apart —
  // `a/b` and `a:b` both store id `a_b`. When the caller passes a raw
  // id the sanitiser would rewrite, the hash filename above is already
  // the definitive lookup for that exact id, and a scan hit would be a
  // DIFFERENT chat that merely sanitises the same (saving `a:b` used to
  // load `a/b`'s history and merge the two). A miss for a raw id means
  // that chat does not exist yet.
  if (sessionId !== safeSessionId(sessionId)) return null;
  return loadChatByStoredId(sessionId);
}

/** Scan data/chats for the file whose stored chat.id matches the
 * (sanitised) session id — the L6 fallback for loadChat. Prefers a
 * hash-suffixed file, like listChats. Never throws. */
async function loadChatByStoredId(sessionId: string): Promise<StoredChat | null> {
  const map = await readChatsByStoredId();
  return map.get(safeSessionId(sessionId)) ?? null;
}

/** R2-P3-S16-M4: one directory pass building stored-id -> chat
 * (hash file preferred over its legacy twin, as listChats ranks
 * them). listProjects used to call loadChat per project, and every
 * project without a chat file triggered a full scan of every chat —
 * O(projects x chats) reads per listing. */
async function readChatsByStoredId(): Promise<Map<string, StoredChat>> {
  const byId = new Map<string, { rank: number; chat: StoredChat }>();
  let files: string[];
  try {
    files = await fs.readdir(CHATS_DIR);
  } catch {
    return new Map();
  }
  for (const f of files) {
    if (!f.endsWith('.json') || f.endsWith('.memory.json')) continue;
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(path.join(CHATS_DIR, f), 'utf-8'));
      const storedId = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).id : null;
      if (typeof storedId !== 'string' || !storedId) continue;
      const chat = parseStoredChat(parsed, storedId);
      if (!chat) continue;
      const rank = f === `${chatFileStem(chat.id)}.json` ? 2 : /-[0-9a-f]{12}\.json$/.test(f) ? 1 : 0;
      const prev = byId.get(chat.id);
      if (!prev || rank > prev.rank || (rank === prev.rank && chat.updatedAt > prev.chat.updatedAt)) {
        byId.set(chat.id, { rank, chat });
      }
    } catch {
      /* skip corrupt / non-chat files */
    }
  }
  return new Map([...byId.entries()].map(([id, v]) => [id, v.chat]));
}

function titleFrom(text: string): string {
  const t = (text || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  return t || 'Untitled chat';
}

/** Append one turn (user + assistant) to the session's stored history.
 * R2 MEMORY F4: stored text is truncated per message, inline images
 * are stored out-of-band, the file is capped at CHAT_MAX_FILE_BYTES
 * (oldest messages dropped), and the write is compact JSON (the old
 * pretty-print roughly doubled the per-turn stringify cost). */
export async function saveChatTurn(sessionId: string, userText: string, assistantText: string, image?: string): Promise<void> {
  if (!sessionId) return;
  // F5: serialised per session (see withMemoryWriteLock) — two
  // concurrent turns for one session used to load the same base file
  // and the second write overwrote the first's turn.
  return withMemoryWriteLock(chatWriteLockKey(sessionId), async () => {
    await fs.mkdir(CHATS_DIR, { recursive: true });
    const droppedImages: ChatMessage[] = [];
    const now = Date.now();
    const existing = await loadChat(sessionId);
    const chat: StoredChat = existing || {
      id: safeSessionId(sessionId),
      title: titleFrom(userText),
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    // R2 MEMORY F4: an attached image is stored as a file, never inline
    // base64 — a few pasted screenshots used to bloat the history file
    // by megabytes and get re-parsed on every turn.
    let imageRef: string | undefined;
    if (image) imageRef = (await storeChatImage(sessionId, image)) ?? undefined;
    const push = (m: ChatMessage) => {
      const prev = chat.messages.at(-1);
      // MEM-L1: dedupe ONLY a same-message retry — an identical message
      // arriving within a few seconds of the previous one (a double-submit
      // or a retried save). The old stored-text equality dropped a genuine
      // repeat the user sent minutes or hours later. A missing timestamp
      // never dedupes (NaN < window is false).
      if (prev && prev.role === m.role && prev.text === m.text && now - prev.at < 5000) return; // dedupe retries
      chat.messages.push(m);
    };
    push({ role: 'user', text: truncateStoredText(userText), at: now, ...(imageRef ? { image: imageRef } : {}) });
    push({ role: 'model', text: truncateStoredText(scrubKeyMaterial(assistantText)), at: now }); // B23-M4: assistant text scrubbed at write (user text verbatim)
    // Cap history at 500 messages (oldest dropped) so the file stays small.
    // R3 MEMORY L3: a dropped message's image file goes with it — the old
    // code left orphaned files in data/chat-images/ forever.
    if (chat.messages.length > 500) {
      const dropped = chat.messages.slice(0, chat.messages.length - 500);
      chat.messages = chat.messages.slice(-500);
      // R2-P2-S17-M1: summaryUpTo counts stored messages from the
      // start, so dropping the oldest N shifts it down by N (floor 0)
      // exactly as trimChatToBudget does for its own drops. Without
      // this, once a chat hit the cap dropped.length stayed constant
      // and never exceeded the inflated summaryUpTo, so newly-dropped
      // turns were never folded into the rolling summary again.
      if (chat.summaryUpTo !== undefined) {
        chat.summaryUpTo = Math.max(0, chat.summaryUpTo - dropped.length);
      }
      droppedImages.push(...dropped);
    }
    chat.updatedAt = now;
    // Whole-file byte budget: drop oldest messages until the serialised
    // file fits (always keep at least the last 2) — and delete their
    // image files too (R3 MEMORY L3).
    const { serialised, dropped } = trimChatToBudget(chat);
    droppedImages.push(...dropped);
    // MEM-L2 follow-up: the first hash-file write retires the pre-hash
    // legacy file — otherwise one chat lives in two files and listChats
    // returns it twice. Best-effort: a leftover legacy file is stale
    // data, never a reason to fail the turn.
    // F1: the unlink is gated on the hash-file write having succeeded —
    // the legacy file is the only copy of a pre-hash chat, and unlinking
    // it after a failed write would delete that only copy.
    await atomicWriteFile(chatPath(sessionId), serialised); // throws on failure (A20-H7)
    for (const m of droppedImages) await deleteChatImage(m.image);
    if (sessionId === safeSessionId(sessionId)) await fs.unlink(legacyChatPath(sessionId)).catch(() => {});
    });
}

/** Serialise a chat within the whole-file byte budget, dropping oldest
 * messages until it fits (always keeping at least the last 2), and
 * report the dropped messages so the caller can delete their image
 * files (R3 MEMORY L3). `summaryUpTo` counts stored messages from the
 * start, so dropping N oldest messages shifts it down by N (floor 0) —
 * historyWindow.ts tolerates a shift of a turn or two, and this keeps
 * it exact instead of drifting. Shared by saveChatTurn and
 * updateChatSummary (R3 MEMORY L6: the summary writer used to bypass
 * the budget entirely, growing a capped file by ≤ 8 KB). */
function trimChatToBudget(chat: StoredChat): { serialised: string; dropped: ChatMessage[] } {
  // R2-P3-S17-L7: never persist a corrupt summary index (string/object/
  // NaN from a hand-edited chat file) — it freezes the rolling summary.
  if (chat.summaryUpTo !== undefined
    && (typeof chat.summaryUpTo !== 'number' || !Number.isFinite(chat.summaryUpTo) || chat.summaryUpTo < 0)) {
    delete chat.summaryUpTo;
  }
  // R2-P3-S16-M3: linear — per-message serialised sizes computed
  // once and the drop prefix decided in one pass, then a single
  // final stringify. The old loop re-stringified the whole chat per
  // dropped message (~440 x ~2 MB for one max-size import).
  let serialised = JSON.stringify(chat);
  let total = Buffer.byteLength(serialised, 'utf-8');
  if (total <= CHAT_MAX_FILE_BYTES || chat.messages.length <= 2) {
    return { serialised, dropped: [] };
  }
  const sizes = chat.messages.map((m) => Buffer.byteLength(JSON.stringify(m), 'utf-8'));
  let drop = 0;
  while (total > CHAT_MAX_FILE_BYTES && chat.messages.length - drop > 2) {
    total -= sizes[drop] + 1; // the message plus one array separator
    drop += 1;
  }
  const dropped = chat.messages.slice(0, drop);
  chat.messages = chat.messages.slice(drop);
  if (chat.summaryUpTo !== undefined) {
    // summaryUpTo only shrinks, so this cannot grow the serialised
    // form past the computed total.
    chat.summaryUpTo = Math.max(0, chat.summaryUpTo - dropped.length);
  }
  serialised = JSON.stringify(chat);
  return { serialised, dropped };
}

export const CHAT_MAX_TITLE_CHARS = 200;

/** R2-P2-S16-M7: the one capped chat serialiser every writer uses —
 * saveChatTurn already truncated per-message text and trimmed to the
 * file budget, but the cloud-import writers (durableMemory.syncDown,
 * handoff.continueInSite) pretty-printed cloud rows verbatim, so one
 * foreign conversation with multi-MB message text/title created a
 * multi-MB local file re-parsed on every load/list/backup. Caps:
 * title, per-message text, 500 messages, summary, whole-file bytes.
 * Mutates `chat` to the capped shape and returns the serialised text
 * plus any messages dropped by the byte budget. */
export function serialiseChatWithinBudget(chat: StoredChat): { serialised: string; dropped: ChatMessage[] } {
  chat.title = (typeof chat.title === 'string' && chat.title ? chat.title : 'Untitled chat').slice(0, CHAT_MAX_TITLE_CHARS);
  // R2-P3-S17-L7 (writer side): a corrupt/imported summary of the wrong
  // type must not be persisted — ensureRollingSummary would hand it to
  // summaryTurn and crash the turn. Same for a non-numeric summaryUpTo.
  if (typeof chat.summary === 'string') chat.summary = chat.summary.slice(0, CHAT_MAX_SUMMARY_CHARS);
  else delete chat.summary;
  if (typeof chat.summaryUpTo !== 'number' || !Number.isFinite(chat.summaryUpTo) || chat.summaryUpTo < 0) {
    delete chat.summaryUpTo;
  }
  const allMessages = Array.isArray(chat.messages) ? chat.messages : [];
  // R2-P3-S17-L2: the 500-slice drops the oldest messages, so
  // summaryUpTo (counted against the pre-slice array) shifts down by
  // the drop count, exactly as saveChatTurn does (R2-P2-S17-M1).
  // Without this an imported/merged >500-message chat persisted an
  // inflated index and the rolling summary froze.
  const slicedOff = Math.max(0, allMessages.length - 500);
  if (slicedOff > 0 && chat.summaryUpTo !== undefined) {
    chat.summaryUpTo = Math.max(0, chat.summaryUpTo - slicedOff);
  }
  chat.messages = allMessages
    .slice(-500)
    .map((m) => ({ ...m, text: truncateStoredText(typeof m.text === 'string' ? m.text : '') }));
  return trimChatToBudget(chat);
}

/** Persist a refreshed rolling summary (Step 3). `upTo` counts the stored
 * messages, from the start, that the summary covers. saveChatTurn spreads
 * the existing chat object, so the summary survives later turns.
 * R3 MEMORY L6: this writer used to bypass the whole-file byte budget —
 * a file already at 512 KB grew to ~520 KB. It now runs the same trim
 * as saveChatTurn before writing. */
export async function updateChatSummary(sessionId: string, summary: string, upTo: number): Promise<void> {
  if (!sessionId) return;
  // F5: same per-session lock as saveChatTurn — this is a
  // read-modify-write of the same file, and a summary racing a turn
  // used to lose one of the two writes.
  return withMemoryWriteLock(chatWriteLockKey(sessionId), async () => {
    const chat = await loadChat(sessionId);
    if (!chat) return;
    chat.summary = scrubKeyMaterial(summary).slice(0, CHAT_MAX_SUMMARY_CHARS);
    chat.summaryUpTo = upTo;
    chat.updatedAt = Date.now();
    const { serialised, dropped } = trimChatToBudget(chat);
    for (const m of dropped) await deleteChatImage(m.image);
    // MEM-L2 follow-up: retire the legacy file on first hash-file write (see saveChatTurn).
    // F1: gated on the hash-file write succeeding — see saveChatTurn.
    await atomicWriteFile(chatPath(sessionId), serialised);
    if (sessionId === safeSessionId(sessionId)) await fs.unlink(legacyChatPath(sessionId)).catch(() => {});
  });
}

/** List stored chats, newest first. When ownerKey is given, only that
 * pairing's chats are listed (S18-H1) — a pairing never learns another
 * pairing's session ids. Without it, all chats are listed (legacy
 * behaviour for internal callers that already own the session). */
export async function listChats(ownerKey?: string): Promise<Array<{ id: string; title: string; createdAt: number; updatedAt: number; messageCount: number; hasProject: boolean }>> {
  try {
    const files = await fs.readdir(CHATS_DIR);
    // MEM-L2 follow-up: a pre-hash legacy file can still sit beside its
    // hash-suffixed twin (written before the first post-fix turn retired
    // it) — dedupe by stored chat.id, preferring the hash file, so GET
    // /api/chats never lists one chat twice. The preference cannot
    // recompute the stem from the stored id (the filename hashes the
    // RAW id, the stored id is the sanitised form), so a hash-suffixed
    // filename wins, and on a tie the newer updatedAt wins.
    const byId = new Map<string, { file: string; rank: number; chat: StoredChat }>();
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      // F1 (Critical): per-chat memory files (<stem>.memory.json) live
      // in this directory — they parse as JSON but have no id / title /
      // messages, so the output loop below dereferenced
      // chat.messages.length, threw, and the outer catch returned []
      // for EVERY chat after any turn with work. Skip them, and skip
      // any file whose shape is not a chat (a non-chat JSON file must
      // never make the whole listing fail).
      if (f.endsWith('.memory.json')) continue;
      try {
        const st = await fs.stat(path.join(CHATS_DIR, f));
        if (st.size > 2 * 1024 * 1024) { console.warn(`[memory] skipping oversized chat file ${f}`); continue; }
        const rawChat: unknown = JSON.parse(await fs.readFile(path.join(CHATS_DIR, f), 'utf-8'));
        const storedId = rawChat && typeof rawChat === 'object' ? (rawChat as Record<string, unknown>).id : null;
        if (typeof storedId !== 'string' || !storedId) continue;
        const chat = parseStoredChat(rawChat, storedId);
        if (!chat) continue;
        const prev = byId.get(chat.id);
        // R2-P2-S16-L10: prefer the exact hash stem for the stored
        // id, then any hash-shaped name, then the legacy name — a
        // legacy id ending in -<12hex> must not outrank the real
        // hash file merely by its shape.
        const rank = f === `${chatFileStem(chat.id)}.json` ? 2 : /-[0-9a-f]{12}\.json$/.test(f) ? 1 : 0;
        if (
          !prev ||
          rank > prev.rank ||
          (rank === prev.rank && chat.updatedAt > prev.chat.updatedAt)
        ) {
          byId.set(chat.id, { file: f, rank, chat });
        }
      } catch { /* skip corrupt files */ }
    }
    const out: Array<{ id: string; title: string; createdAt: number; updatedAt: number; messageCount: number; hasProject: boolean }> = [];
    for (const { chat } of byId.values()) {
      let hasProject = false;
      try {
        await fs.stat(path.join(PROJECTS_DIR, chat.id, 'index.html'));
        hasProject = true;
      } catch { /* no project for this session */ }
      // R2-P2-S19-L6: carry the real createdAt (handoff reported
      // createdAtMs = updatedAt for local rows).
      out.push({ id: chat.id, title: chat.title, createdAt: typeof chat.createdAt === 'number' ? chat.createdAt : chat.updatedAt, updatedAt: chat.updatedAt, messageCount: chat.messages.length, hasProject });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    if (ownerKey === undefined) return out;
    const owned = new Set(filterOwnedSessionIds(out.map((c) => c.id), ownerKey === 'legacy' ? null : ownerKey));
    return out.filter((c) => owned.has(c.id));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------
/** List built projects, newest first. When ownerKey is given, only
 * that pairing's projects are listed (S18-H5). Without it, all projects
 * are listed (legacy behaviour for internal callers). */
export async function listProjects(ownerKey?: string): Promise<Array<{ sessionId: string; title: string; updatedAt: number; files: number; sizeBytes: number; url: string; truncated?: boolean }>> {
  const out: Array<{ sessionId: string; title: string; updatedAt: number; files: number; sizeBytes: number; url: string; truncated?: boolean }> = [];
  let entries: string[] = [];
  try {
    entries = await fs.readdir(PROJECTS_DIR);
  } catch {
    return out;
  }
  // R2-P3-S16-M4: one stored-id map for the whole listing.
  const chatsById = await readChatsByStoredId();
  // Pass2 B22-M3: project dirs are stems — a chat stored under its
  // raw id must still title its stem dir.
  const chatsByStem = new Map<string, StoredChat>();
  for (const [id, chat] of chatsById) chatsByStem.set(projectDirStem(id), chat);
  // Pass3 C22-M4: filter by owner BEFORE walking — the listing used
  // to walk every tenant's project tree, then discard the rest.
  const visible = ownerKey === undefined
    ? null
    : new Set(filterOwnedSessionIds(
      entries.filter((n) => !n.startsWith('.')),
      ownerKey === 'legacy' ? null : ownerKey,
    ));
  for (const name of entries) {
    // Pass2 B22-M3: staging dirs (.restore-tmp-*, .restore-keep-*)
    // are not projects.
    if (name.startsWith('.')) continue;
    if (visible && !visible.has(name)) continue;
    const dir = path.join(PROJECTS_DIR, name);
    try {
      // Pass3 C22-M4: lstat — a symlinked project dir must not be
      // followed into another tenant's (or the host's) tree.
      const st = await fs.lstat(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      await fs.stat(path.join(dir, 'index.html'));
      // L9: count files + bytes RECURSIVELY — a project with nested
      // assets/ subdirectories used to report only its top-level files.
      const { files, sizeBytes, truncated } = await walkProjectDirCached(dir, st.mtimeMs);
      const chat = chatsById.get(name) ?? chatsByStem.get(name);
      out.push({
        sessionId: name,
        title: chat?.title || name,
        updatedAt: Math.max(st.mtimeMs, chat?.updatedAt || 0),
        files,
        sizeBytes,
        ...(truncated ? { truncated: true } : {}),
        url: `/projects/${encodeURIComponent(name)}/index.html`,
      });
    } catch { /* not a project dir (no index.html) */ }
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

/** L9: recursive file count + byte total for one project directory
 * (same walk shape as copyDirRecursive below; skips oversized files).
 * Pass2 B22-M3: bounded (5,000 entries / depth 32, truncation
 * reported) and cached by dir mtime for 30 s — the listing walked
 * every project tree in full on every call. */
const projectWalkCache = new Map<string, { mtimeMs: number; at: number; files: number; sizeBytes: number; truncated: boolean }>();
async function walkProjectDirCached(dir: string, mtimeMs: number): Promise<{ files: number; sizeBytes: number; truncated: boolean }> {
  const hit = projectWalkCache.get(dir);
  if (hit && hit.mtimeMs === mtimeMs && Date.now() - hit.at < 30_000) return hit;
  const budget = { entries: 0, truncated: false };
  const { files, sizeBytes } = await walkProjectDir(dir, 0, budget);
  const entry = { mtimeMs, at: Date.now(), files, sizeBytes, truncated: budget.truncated };
  if (projectWalkCache.size > 1000) projectWalkCache.clear();
  projectWalkCache.set(dir, entry);
  return entry;
}
async function walkProjectDir(dir: string, depth: number, budget: { entries: number; truncated: boolean }): Promise<{ files: number; sizeBytes: number }> {
  let files = 0;
  let sizeBytes = 0;
  if (depth > 32) { budget.truncated = true; return { files, sizeBytes }; }
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return { files, sizeBytes };
  }
  for (const e of entries) {
    budget.entries += 1;
    if (budget.entries > 5000) { budget.truncated = true; break; }
    const fp = path.join(dir, e.name);
    try {
      if (e.isDirectory()) {
        const sub = await walkProjectDir(fp, depth + 1, budget);
        files += sub.files;
        sizeBytes += sub.sizeBytes;
      } else if (e.isFile()) {
        const st = await fs.stat(fp);
        if (st.size > 10 * 1024 * 1024) continue;
        files++;
        sizeBytes += st.size;
      }
    } catch { /* ignore */ }
  }
  return { files, sizeBytes };
}

// ---------------------------------------------------------------------------
// Clone / remix a project (Step 14)
// ---------------------------------------------------------------------------
interface CopyBudget { entries: number; files: number; bytes: number }
async function copyDirRecursive(
  src: string,
  dest: string,
  opts?: { allowVersionMeta?: boolean; budget?: CopyBudget; base?: string; depth?: number },
): Promise<number> {
  const budget = opts?.budget ?? { entries: 0, files: 0, bytes: 0 };
  const base = opts?.base ?? src;
  const depth = opts?.depth ?? 0;
  if (depth > 32) throw new Error('Clone exceeds the 32-level directory depth limit.');
  await fs.mkdir(dest, { recursive: true });
  let count = 0;
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    const s = path.join(src, e.name);
    const rel = path.relative(base, s);
    // A20-M85 + Pass2 B22-H1: a clone must never resurrect a secret —
    // path-aware exclusion (.aws/config, .docker/config.json,
    // dotfiles), not basename-only. Version meta rides along only
    // for a version-tree clone.
    // Pass3 C22-M4: charge the entry budget BEFORE the exclusion
    // check — excluded entries (node_modules, dotfiles) were free,
    // so a tree of 1M excluded entries scanned unbounded.
    budget.entries += 1;
    if (budget.entries > 20_000) throw new Error('Clone exceeds the 20,000-entry copy limit.');
    const isVersionMeta = opts?.allowVersionMeta === true && e.name === VERSION_META_FILENAME;
    if (!isVersionMeta && isArchiveExcludedPath(rel)) continue;
    const d = path.join(dest, e.name);
    if (e.isDirectory()) {
      count += await copyDirRecursive(s, d, { ...opts, budget, base, depth: depth + 1 });
    } else if (e.isFile()) {
      const st = await fs.stat(s);
      if (st.size > 10 * 1024 * 1024) continue; // skip oversized files
      budget.files += 1;
      budget.bytes += st.size;
      if (budget.files > 10_000 || budget.bytes > 256 * 1024 * 1024) {
        throw new Error('Clone exceeds the copy size limit (10,000 files / 256 MB).');
      }
      await fs.copyFile(s, d);
      count++;
    }
  }
  return count;
}

/** Clone / remix a project: copies projects/<sourceId>/ to a new project
 * dir and duplicates the stored chat (new id, title "Copy of …"). Works
 * for chat-only sessions too (no project dir → chat copy only). Returns
 * null when the source session does not exist at all. When ownerKey is
 * given, the clone is claimed for that pairing (S18-H5). */
export async function cloneProject(sourceId: string, ownerKey?: string): Promise<{ sessionId: string; title: string; url: string | null; files: number } | null> {
  // Pass2 B22-M9: serialise against restore/snapshot of the source.
  return withProjectDirLock(sourceId, () => cloneProjectUnlocked(sourceId, ownerKey));
}

async function cloneProjectUnlocked(sourceId: string, ownerKey?: string): Promise<{ sessionId: string; title: string; url: string | null; files: number } | null> {
  const safe = safeSessionId(sourceId);
  // Pass2 B01-H1/B22-C1: source dir is the stem, like everywhere.
  const stem = projectDirStem(sourceId);
  const srcDir = path.join(PROJECTS_DIR, stem);
  // R2-P3-S16-L4: a raw id the sanitiser rewrites must load by its
  // own hash filename — loading the sanitised form scans by stored
  // id and can return a colliding id's chat.
  const srcChat = await loadChat(sourceId === safe ? safe : sourceId);
  let hasDir = false;
  try { hasDir = (await fs.stat(srcDir)).isDirectory(); } catch { /* no project dir */ }
  if (!hasDir && !srcChat) return null;
  // F4: the uniqueness suffix (timestamp + random) must never be
  // truncated — the old `${safe}-copy-${Date.now()}`.slice(0, 80)
  // truncated the timestamp for safe.length >= 62, and for
  // safe.length >= 74 no timestamp digit survived, so every clone of
  // that source got the identical id and overwrote the previous clone;
  // at safe.length === 80 the "clone" id equalled the source id and
  // the clone overwrote its own source. Slice the PREFIX, keep the
  // suffix whole (the random part also makes two clones in the same
  // millisecond distinct, which the timestamp alone did not).
  const suffix = `-copy-${String(Date.now())}-${Math.random().toString(36).slice(2, 10)}`;
  const newId = `${stem.slice(0, Math.max(0, 80 - suffix.length))}${suffix}`;
  // Claim the clone BEFORE any file exists for it: claimSession refuses
  // sessions that already have stored data (they belong to legacy), so
  // claiming after the copy would leave the clone legacy-owned.
  if (ownerKey !== undefined) {
    if (!claimSession(newId, ownerKey)) return null; // A20-M6 honour refused claim
  }
  let files = 0;
  // Pass2 B22-H3 + Pass3 C22-M3: ONE shared copy budget across the
  // project tree AND the versions tree (the versions copy used to
  // mint a second 256 MB budget), and ANY failure after the claim
  // rolls back everything — project, versions, chat, per-chat
  // memory, copied chat images and the claim.
  const cloneBudget: CopyBudget = { entries: 0, files: 0, bytes: 0 };
  const copiedChatImages: string[] = [];
  try {
    if (hasDir) {
      files = await copyDirRecursive(srcDir, path.join(PROJECTS_DIR, newId), { budget: cloneBudget });
    }
    return await finishClone();
  } catch (err) {
    await fs.rm(path.join(PROJECTS_DIR, newId), { recursive: true, force: true }).catch(() => {});
    await fs.rm(path.join(VERSIONS_DIR, newId), { recursive: true, force: true }).catch(() => {});
    await fs.rm(chatPath(newId), { force: true }).catch(() => {});
    await fs.rm(path.join(CHATS_DIR, `${chatFileStem(newId)}.memory.json`), { force: true }).catch(() => {});
    for (const img of copiedChatImages) {
      await fs.rm(path.join(CHAT_IMAGES_DIR, img), { force: true }).catch(() => {});
    }
    if (ownerKey !== undefined) releaseSessionClaim(newId, ownerKey);
    throw err;
  }

  async function finishClone(): Promise<{ sessionId: string; title: string; url: string | null; files: number }> {
  const now = Date.now();
  const title = srcChat ? `Copy of ${srcChat.title || stem}` : `Copy of ${stem}`;
  if (srcChat) {
    // R2-P2-S16-L9: cloned messages get their OWN copies of attached
    // chat images — sharing the source's refs meant pruning/deleting
    // the source images broke the clone.
    const messages: ChatMessage[] = [];
    for (const m of srcChat.messages) {
      let image = m.image;
      if (image && image.startsWith('chat-images/')) {
        const name = image.slice('chat-images/'.length);
        if (name && !name.includes('/') && !name.includes('\\') && !name.includes('..')) {
          const ext = path.extname(name).slice(0, 10);
          const copyName = `${projectDirStem(newId)}-${String(now)}-${Math.random().toString(36).slice(2, 8)}${ext}`;
          try {
            await fs.mkdir(CHAT_IMAGES_DIR, { recursive: true });
            await fs.copyFile(path.join(CHAT_IMAGES_DIR, name), path.join(CHAT_IMAGES_DIR, copyName));
            copiedChatImages.push(copyName);
            image = `chat-images/${copyName}`;
          } catch { /* source image gone — keep the original ref */ }
        }
      }
      messages.push(image === m.image ? m : { ...m, image });
    }
    const clone: StoredChat = {
      ...srcChat,
      id: newId,
      title,
      createdAt: now,
      updatedAt: now,
      messages,
    };
    await fs.mkdir(CHATS_DIR, { recursive: true });
    await atomicWriteFile(chatPath(newId), serialiseChatWithinBudget(clone).serialised);
    // R2-P2-S16-L9: copy the per-chat memory too, re-stamped to the
    // clone id (and the clone's owner pool) — the clone used to open
    // with no summary/decisions/work memory at all.
    try {
      // R2-P3-S16-L4: candidates derive from the RAW source id (the
      // record for a sanitised id lives under the raw id's hash
      // stem), the legacy filename is only a candidate when the
      // sanitiser does not rewrite the id (else it is the shared
      // colliding filename), the stored conversationId must match
      // the source, and the record is re-capped through the per-chat
      // parser before writing.
      const stems = [...new Set([chatFileStem(sourceId), chatFileStem(safe)])];
      const candidates = [
        ...stems.map((stem) => path.join(CHATS_DIR, `${stem}.memory.json`)),
        ...(sourceId === safe ? [path.join(CHATS_DIR, `${safe}.memory.json`)] : []),
      ];
      const { capPerChatMemoryRecord } = await import('./perChatMemory.ts');
      for (const candidate of candidates) {
        try {
          const rawRec: unknown = JSON.parse(await fs.readFile(candidate, 'utf-8'));
          const storedId = rawRec && typeof rawRec === 'object'
            ? (rawRec as Record<string, unknown>).conversationId
            : null;
          if (storedId !== sourceId && storedId !== safe) continue;
          const capped = capPerChatMemoryRecord(newId, rawRec);
          if (!capped) continue;
          const stamp = typeof capped.pairing === 'string' && capped.pairing ? capped.pairing : 'legacy';
          const caller = ownerKey === undefined ? 'legacy' : ownerKey;
          if (!ownerMatches(stamp, caller) && !(isOwnerKey(stamp) && isOwnerKey(caller))) continue;
          capped.pairing = ownerKey === undefined || isOwnerKey(ownerKey) ? 'legacy' : ownerKey;
          capped.updatedAtMs = now;
          await atomicWriteFile(
            path.join(CHATS_DIR, `${chatFileStem(newId)}.memory.json`),
            JSON.stringify(capped, null, 2),
          );
          break;
        } catch { /* try the next candidate */ }
      }
    } catch { /* per-chat memory copy is best-effort */ }
  }
  // R2-P2-S16-L9: version checkpoints clone with the project.
  // Pass3 C22-M3: shared budget, and a copy failure SURFACES (the
  // old catch swallowed it, silently dropping the clone's history);
  // only a missing versions dir is fine.
  const srcVersions = path.join(VERSIONS_DIR, stem);
  const hasVersions = await fs.stat(srcVersions).then((st) => st.isDirectory()).catch(() => false);
  if (hasVersions) {
    await copyDirRecursive(srcVersions, path.join(VERSIONS_DIR, newId), { allowVersionMeta: true, budget: cloneBudget });
  }
  return { sessionId: newId, title, url: hasDir ? `/projects/${encodeURIComponent(newId)}/index.html` : null, files };
  }
}

// ---------------------------------------------------------------------------
// Backup / export (zip: memory.md + chats + projects + key material)
// ---------------------------------------------------------------------------
// RAM S13 (R11 F3): once the archive entry cap AND the skipped-list
// cap are both hit, stop descending — the rest of the tree can only
// add unlisted skipped paths. The list note then reports its count
// as a lower bound (SkippedList.markWalkStopped).
function zipWalkExhausted(zip: StreamingZipWriter, skipped: SkippedList): boolean {
  if (zip.isEntryCapReached && skipped.isCapped) {
    skipped.markWalkStopped();
    return true;
  }
  return false;
}

/** L9: add a whole project directory to the zip RECURSIVELY, preserving
 * nested paths — subdirectories used to be silently dropped from backups.
 * R3 MEMORY M1: streams into the writer instead of buffering — one file
 * at a time, each ≤ ZIP_ENTRY_MAX_BYTES. Files over the cap are skipped
 * and reported (the old code read them all into AdmZip with no total
 * cap). Returns the skipped paths so the caller can list them in the
 * archive. */
async function addProjectDirToZip(
  zip: StreamingZipWriter,
  dir: string,
  zipPrefix: string,
  skipped: SkippedList,
  walk: { visited: number; depth: number } = { visited: 0, depth: 0 },
): Promise<void> {
  if (zipWalkExhausted(zip, skipped)) return;
  // Pass3 C22-M4: excluded entries were free and depth unbounded.
  if (walk.depth > 32 || walk.visited > 100_000) { skipped.markWalkStopped(); return; }
  // R2-P2-S13-L11: directory entry so empty dirs survive a restore.
  // R2-P3-S13-L5: a refused directory entry is listed like a refused
  // file — an empty dir must not vanish silently at an archive cap.
  if ((await zip.addDirectory(zipPrefix)) !== 'added') skipped.push(zipPrefix);
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (zipWalkExhausted(zip, skipped)) return;
    const fp = path.join(dir, e.name);
    const zp = `${zipPrefix}/${e.name}`;
    walk.visited += 1;
    if (walk.visited > 100_000) { skipped.markWalkStopped(); return; }
    // A20-H40: the backup used to copy EVERY file with only a size cap —
    // secret stores, .pem/.key, dotfiles and firebase.js (plaintext
    // Firebase apiKey) all landed in the ZIP. Same shared deny-list as
    // the download endpoints, plus dotfiles.
    // Pass2 B22-H1: judge the project-relative path, not the basename.
    const relInProject = zp.split('/').slice(2).join('/');
    if (isArchiveExcludedPath(relInProject)) {
      skipped.push(zp);
      continue;
    }
    if (e.isDirectory()) {
      walk.depth += 1;
      await addProjectDirToZip(zip, fp, zp, skipped, walk);
      walk.depth -= 1;
    } else if (e.isFile()) {
      const res = await zip.addFile(zp, fp);
      // L11: every skip is listed, including skipped-missing (which
      // covers the deliberate symlink skip in addFile).
      if (res !== 'added') skipped.push(zp);
    } else {
      // L11: symlinks/fifos/sockets are listed by name only — never
      // followed, never silently dropped.
      skipped.push(`${zp} (symlink or special file — not included)`);
    }
  }
}

/** MEM-M2: version checkpoints (`data/versions/<session>/<version>/`)
 * were NOT in the backup — a backup/restore lost every checkpoint.
 * Same deny-list discipline as the project walker (secret basenames
 * never land in the zip), but the version META file
 * (`.nexus-version.json`) is allowed through: it holds only the
 * version id, label, counts and fingerprint — no key material — and
 * without it a backed-up version cannot be listed or restored. */
async function addVersionsDirToZip(
  zip: StreamingZipWriter,
  sessionId: string,
  skipped: SkippedList,
): Promise<void> {
  if (zipWalkExhausted(zip, skipped)) return;
  const dir = path.join(VERSIONS_DIR, sessionId);
  let versionIds: import('fs').Dirent[];
  try {
    versionIds = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return; // no checkpoints for this session
  }
  for (const v of versionIds) {
    if (zipWalkExhausted(zip, skipped)) return;
    if (!v.isDirectory()) {
      skipped.push(`versions/${sessionId}/${v.name} (symlink or special file — not included)`);
      continue;
    }
    if ((await zip.addDirectory(`versions/${sessionId}/${v.name}`)) !== 'added') {
      skipped.push(`versions/${sessionId}/${v.name}`);
    }
    const versionDir = path.join(dir, v.name);
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(versionDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (zipWalkExhausted(zip, skipped)) return;
      const zp = `versions/${sessionId}/${v.name}/${e.name}`;
      if (e.name !== VERSION_META_FILENAME && isArchiveExcludedPath(e.name)) {
        skipped.push(zp);
        continue;
      }
      if (e.isDirectory()) {
        await addVersionFilesToZip(zip, path.join(versionDir, e.name), zp, skipped);
      } else if (e.isFile()) {
        const res = await zip.addFile(zp, path.join(versionDir, e.name));
        if (res !== 'added') skipped.push(zp);
      } else {
        skipped.push(`${zp} (symlink or special file — not included)`);
      }
    }
  }
}

async function addVersionFilesToZip(
  zip: StreamingZipWriter,
  dir: string,
  zipPrefix: string,
  skipped: SkippedList,
): Promise<void> {
  if (zipWalkExhausted(zip, skipped)) return;
  if ((await zip.addDirectory(zipPrefix)) !== 'added') skipped.push(zipPrefix);
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (zipWalkExhausted(zip, skipped)) return;
    const fp = path.join(dir, e.name);
    const zp = `${zipPrefix}/${e.name}`;
    const relInVersion = zp.split('/').slice(3).join('/');
    if (isArchiveExcludedPath(relInVersion)) {
      skipped.push(zp);
      continue;
    }
    if (e.isDirectory()) {
      await addVersionFilesToZip(zip, fp, zp, skipped);
    } else if (e.isFile()) {
      const res = await zip.addFile(zp, fp);
      if (res !== 'added') skipped.push(zp);
    } else {
      skipped.push(`${zp} (symlink or special file — not included)`);
    }
  }
}

/** Backup / export (zip: the caller's memory + chats + projects),
 * STREAMED to `out` (an Express `res` or any Writable) instead of
 * built in memory. The old `exportBackup` returned a Buffer holding
 * the whole archive — transient ≈ 2× the archived bytes, no total cap
 * (100 × 5 MB project files = 500 MB). The stream holds one file at a
 * time (≤ 5 MB); the archive size itself is unbounded, but it never
 * lands in RAM. Files over the per-file cap are listed in a
 * `_skipped-large-files.txt` entry instead of being silently dropped.
 * When ownerKey is given, only that pairing's chats/projects are
 * included (S18-H5). Key material is NEVER in the zip: the old code
 * bundled router-keys.json / .secrets.json / nexus-store.json /
 * jobs.json, so one backup download handed over every API key — and
 * the restore/import endpoint that justified it was never built. */
export async function streamBackup(out: NodeJS.WritableStream, ownerKey?: string): Promise<void> {
  const zip = new StreamingZipWriter(out);
  const skipped = new SkippedList();
  const memory = await readUserMemory(ownerKey);
  // L1: the merged memory text is the 512 KB-trimmed local file PLUS
  // unbounded cloud facts (see F7), so it can exceed the 5 MB
  // per-entry cap — the old unguarded addBuffer threw, the response
  // was destroyed mid-stream (headers already sent) and the user got
  // a corrupt zip instead of a backup. Degrade like oversized files:
  // leave memory.md out and list it in _skipped-large-files.txt.
  try {
    await zip.addBuffer('memory.md', Buffer.from(memory, 'utf-8'));
  } catch {
    skipped.push('memory.md (over the 5 MB per-file limit — left out of this backup)');
  }
  // R2-P2-S16-L9: collect the owned session ids + referenced chat
  // images while zipping chats, so versions/project dirs/images for
  // chat-only sessions (no index.html project) ride along too — the
  // old backup only added versions inside the listProjects loop and
  // never added data/chat-images/ at all.
  const backupSessionIds = new Set<string>();
  const backupImageNames = new Set<string>();
  try {
    const chats = await fs.readdir(CHATS_DIR);
    // MEM-L2: the owned set is built from the STORED chat.id inside each
    // file, not the filename stem — filenames now carry a hash suffix
    // (chatFileStem), so a stem is no longer the session id and the
    // ownership lookup would miss every chat.
    interface ChatFileInfo { id: string; rank: number; images: string[] }
    const infos = new Map<string, ChatFileInfo>();
    for (const f of chats) {
      if (!f.endsWith('.json')) continue;
      try {
        const chat = JSON.parse(await fs.readFile(path.join(CHATS_DIR, f), 'utf-8')) as StoredChat & { conversationId?: unknown };
        // R2-P1-S16-L1: a .memory.json record carries conversationId,
        // not id — reading id alone left every per-chat memory file
        // out of a non-legacy owner pairing's backup.
        const id =
          typeof chat.id === 'string' && chat.id
            ? chat.id
            : typeof chat.conversationId === 'string'
              ? chat.conversationId
              : '';
        const images: string[] = [];
        if (Array.isArray(chat.messages)) {
          for (const m of chat.messages) {
            if (m && typeof m.image === 'string' && m.image.startsWith('chat-images/')) {
              const name = m.image.slice('chat-images/'.length);
              if (name && !name.includes('/') && !name.includes('\\') && !name.includes('..')) images.push(name);
            }
          }
        }
        // R2-P2-S16-L10: exact hash stem > hash-shaped > legacy.
        const exact = id && (f === `${chatFileStem(id)}.json` || f === `${chatFileStem(id)}.memory.json`);
        const rank = exact ? 2 : /-[0-9a-f]{12}(\.memory)?\.json$/.test(f) ? 1 : 0;
        infos.set(f, { id, rank, images });
      } catch { /* corrupt file — leave it out of an owner-filtered backup */ }
    }
    const ownedFiles: Set<string> | null = ownerKey === undefined ? null : new Set<string>();
    if (ownedFiles) {
      // R2-P3-S16-M4: ONE batched owner filter for every chat file —
      // the per-file call re-read the chats directory synchronously
      // once per chat.
      const ownedIds = new Set(filterOwnedSessionIds(
        [...new Set([...infos.values()].map((i) => i.id).filter(Boolean))],
        ownerKey === 'legacy' ? null : ownerKey,
      ));
      for (const [f, info] of infos) {
        if (info.id && ownedIds.has(info.id)) ownedFiles.add(f);
      }
    }
    // MEM-L2 follow-up: a legacy file can still sit beside its
    // hash-suffixed twin — zip only the preferred copy per stored id,
    // so a backup never carries the same chat twice. A file whose
    // stored id cannot be read keeps its own key.
    const preferredFiles = new Set<string>();
    {
      // R2-P3-S16-L5: dedupe keyed on filename stem + stored id —
      // two distinct raw ids that sanitise to the same stored id
      // live in distinct hash files and BOTH ride along; only the
      // pre-hash legacy twin of a hash file is dropped.
      const hashKeys = new Set<string>();
      for (const f of chats) {
        if (!f.endsWith('.json')) continue;
        const info = infos.get(f);
        if (info?.id && (info.rank ?? 0) > 0) {
          hashKeys.add(`${f.endsWith('.memory.json') ? 'mem' : 'chat'}:${info.id}`);
        }
      }
      for (const f of chats) {
        if (!f.endsWith('.json')) continue;
        const info = infos.get(f);
        if (!info?.id) { preferredFiles.add(f); continue; }
        const kind = f.endsWith('.memory.json') ? 'mem' : 'chat';
        if ((info.rank ?? 0) === 0 && hashKeys.has(`${kind}:${info.id}`)) continue;
        preferredFiles.add(f);
      }
    }
    for (const f of chats) {
      if (!f.endsWith('.json')) continue;
      if (!preferredFiles.has(f)) continue;
      if (ownedFiles && !ownedFiles.has(f)) continue;
      const res = await zip.addFile(`chats/${f}`, path.join(CHATS_DIR, f));
      if (res !== 'added') skipped.push(`chats/${f}`);
      const info = infos.get(f);
      if (info?.id) backupSessionIds.add(info.id);
      for (const name of info?.images ?? []) backupImageNames.add(name);
    }
  } catch { /* no chats yet */ }
  // Chat images referenced by the backed-up chats (L9).
  for (const name of backupImageNames) {
    const res = await zip.addFile(`chat-images/${name}`, path.join(CHAT_IMAGES_DIR, name));
    // R2-P3-S13-L5: list EVERY non-added result (skipped-missing and
    // skipped-name-too-long included), like project/version files.
    if (res !== 'added') skipped.push(`chat-images/${name}`);
  }
  const projects = await listProjects(ownerKey);
  const projectIds = new Set(projects.map((p) => p.sessionId));
  for (const p of projects) {
    backupSessionIds.add(p.sessionId);
    await addProjectDirToZip(zip, path.join(PROJECTS_DIR, p.sessionId), `projects/${p.sessionId}`, skipped);
  }
  // R2-P3-S16-L5: also seed session ids from the projects/ and
  // data/versions/ directory names (owner-filtered) — a project dir
  // without index.html and without a chat file, or a versions-only
  // session, used to be omitted entirely.
  {
    const seeded = new Set<string>();
    for (const dir of [PROJECTS_DIR, VERSIONS_DIR]) {
      try {
        for (const name of await fs.readdir(dir)) seeded.add(name);
      } catch { /* no such directory yet */ }
    }
    const allowed = ownerKey === undefined
      ? [...seeded]
      : filterOwnedSessionIds([...seeded], ownerKey === 'legacy' ? null : ownerKey);
    for (const id of allowed) backupSessionIds.add(id);
  }
  // L9: project dirs for known sessions that listProjects skipped
  // (no index.html yet), plus version checkpoints for EVERY backed-up
  // session — including chat-only sessions with no project at all.
  for (const sessionId of backupSessionIds) {
    if (!projectIds.has(sessionId)) {
      const dir = path.join(PROJECTS_DIR, projectDirStem(sessionId));
      try {
        if ((await fs.stat(dir)).isDirectory()) {
          await addProjectDirToZip(zip, dir, `projects/${projectDirStem(sessionId)}`, skipped);
        }
      } catch { /* no project dir for this session */ }
    }
    await addVersionsDirToZip(zip, projectDirStem(sessionId), skipped);
  }
  if (skipped.length > 0) {
    // L1: the skipped-list entry itself is an addBuffer — guard it
    // too, so a failure there can never destroy the backup either
    // (its body is bounded by skippedListText, so this is defence in
    // depth only).
    try {
      await zip.addBuffer(
        '_skipped-large-files.txt',
        Buffer.from(
          StreamingZipWriter.skippedListText(
            `These files were over the ${String(ZIP_ENTRY_MAX_BYTES / 1024 / 1024)} MB per-file limit, past the ${String(ZIP_MAX_ENTRIES)}-entry archive cap, left out because the archive hit the 4 GiB ZIP32 limit, or are symlinks/special files that are never followed, and were left out of this backup:`,
            skipped,
          ),
          'utf-8',
        ),
      );
    } catch { /* the archive without the list is still a valid backup */ }
  }
  await zip.finish();
}
