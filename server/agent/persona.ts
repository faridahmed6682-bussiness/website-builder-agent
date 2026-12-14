// Persona — the assistant's identity, voice, and durable memory, shared
// between the site and the app (Nexus-ai6).
//
// The site and the app are ONE assistant: same name, same warm / measured /
// elegant Bengali voice, same facts. The persona lives locally in
// data/persona.json and, when cloud is enabled, mirrors the Firestore
// identity doc `nexus_users/{uid}/identity/shared` (see docs/CHAT_AGENT_SITE.md).
//
// This module never throws on cloud problems: without env vars (local-only
// mode) or when Firestore is unreachable, it falls back to the local file
// and the local memory file, so the site behaves exactly as before.
//
// W2 owns server/agent/durableMemory.ts (the Firestore reader/writer). It
// may not exist yet when this module is first loaded, so the import below
// is dynamic behind a plain `string` specifier (a literal specifier would
// make `tsc` fail while the file is absent) plus try/catch — local mode
// keeps working until W2's module lands, and the same code picks it up
// automatically once it does. Code is against the W2 contract in
// docs/CHAT_AGENT_SITE.md: isCloudEnabled(), readIdentityDoc(),
// writeIdentityDoc(patch).
import fs from 'fs/promises';
import path from 'path';
import { isOwnerKey, pairingFileStem } from './sessionOwnership.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const PERSONA_FILE = path.join(DATA_DIR, 'persona.json');
// Local durable-facts file (same path as server/agent/memory.ts MEMORY_FILE;
// read directly here so this module stays independent of W2's hooks).
const MEMORY_FILE = path.join(DATA_DIR, 'memory.md');

/** S18-M1 (R1): persona was one shared file + one shared cloud doc, so
 * any pairing could read and overwrite the assistant's identity for
 * everyone. Persona is now per pairing, like memory (S18-H3): the
 * owner (legacy slot or an owner pairing, R2-P2-S19-L5/S16-L8) keeps
 * data/persona.json (+ the cloud mirror); every other pairing gets
 * its own file and never touches the cloud doc. The filename stem is
 * collision-proof for ids the sanitiser would rewrite (pairingFileStem
 * hashes the RAW owner key — sanitise+truncate alone collided distinct
 * keys like `a/b` vs `a_b` into one shared file across pairings). */
function ownerFileStem(ownerKey: string): string {
  return pairingFileStem(ownerKey);
}

/** Pre-hash filename (sanitised only) — read as a fallback so a persona
 * written before the hash suffix stays reachable. */
function legacyPersonaFileFor(ownerKey: string): string {
  const safe = ownerKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'other';
  return path.join(DATA_DIR, `persona-${safe}.json`);
}

/** Pre-unification persona file for an owner pairing — read fallback only. */
function ownerPairingLegacyPersonaFile(ownerKey: string): string {
  return path.join(DATA_DIR, `persona-${pairingFileStem(ownerKey)}.json`);
}

export function personaFileFor(ownerKey: string): string {
  if (!ownerKey || isOwnerKey(ownerKey)) return PERSONA_FILE;
  return path.join(DATA_DIR, `persona-${ownerFileStem(ownerKey)}.json`);
}

/** Per-pairing durable-facts file, mirroring memoryFileFor
 * (server/agent/memory.ts): the owner's data/memory.md, anyone else's
 * hashed data/memory-<pairing>.md (L5 — same collision fix). */
function memoryFileForOwner(ownerKey: string): string {
  if (!ownerKey || isOwnerKey(ownerKey)) return MEMORY_FILE;
  return path.join(DATA_DIR, `memory-${ownerFileStem(ownerKey)}.md`);
}

function legacyMemoryFileForOwner(ownerKey: string): string {
  const safe = ownerKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'other';
  return path.join(DATA_DIR, `memory-${safe}.md`);
}

/** R2-P2-S19-M5: atomic tmp+rename write — plain writeFile truncates
 * first, so a crash mid-write corrupted persona.json and the next
 * load silently reset the persona to defaults. */
async function writeFileAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${file}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.writeFile(tmp, text, 'utf-8');
  await fs.rename(tmp, file);
}

export type Personality = 'warm' | 'playful' | 'concise';

export const PERSONALITIES: readonly Personality[] = ['warm', 'playful', 'concise'];

/** The persona snapshot. `facts` is optional: durable facts about the user
 * (cloud `userFacts`, newest first, or the `data/memory.md` bullet lines in
 * local-only mode). */
export interface Snapshot {
  assistantName: string;
  personality: Personality;
  memoryText: string;
  characterText: string;
  identityText: string;
  updatedAtMs: number;
  facts?: string[];
}

export type PersonaSource = 'local' | 'cloud';

export const MAX_NAME_CHARS = 30;
export const MAX_TEXT_CHARS = 20000;
const MAX_FACTS = 20;
/** Per-fact cap on every path (R2-P2-S19-L5/S16-L8, cloud merge
 * included) — one huge fact used to inflate every prompt. Standing
 * rules run ~800 chars; 4000 is ample. */
const MAX_FACT_CHARS = 4000;

/** Structural copy of W2's IdentityDoc (durableMemory.ts) — the Firestore
 * `nexus_users/{uid}/identity/shared` doc. Kept local so this module
 * compiles and runs before durableMemory.ts exists. */
interface IdentityDocShape {
  assistantName?: string;
  personality?: string;
  identityText?: string;
  characterText?: string;
  memoryText?: string;
  userFacts?: Array<{ id: string; text: string; createdAtMs: number; updatedAtMs: number }>;
  summaries?: Array<{ conversationId: string; summary: string; summarizedUpToMs: number; summarizedTurnCount: number; updatedAtMs: number }>;
  updatedAtMs?: number;
  schemaVersion?: number;
  ownerUid?: string;
}

interface DurableMemoryModule {
  isCloudEnabled(): boolean;
  readIdentityDoc(): Promise<IdentityDocShape | null>;
  /** Raw doc (un-normalised) when the module offers it — M79: presence
   * of a field must be distinguishable from an explicitly blank value. */
  readIdentityDocRaw?(): Promise<Record<string, unknown> | null>;
  writeIdentityDoc(patch: Partial<IdentityDocShape> & { updatedAtMs: number }): Promise<void>;
}

/** Guarded dynamic import of W2's durableMemory module. Returns null when
 * the module is not there yet, cloud is not enabled, or anything fails —
 * the caller then stays in local mode. Never throws.
 * Literal specifier (R3 precompile): durableMemory.ts now exists, so the
 * import is a string literal — esbuild bundles it into the plain-Node
 * server bundle instead of leaving a runtime import plain node cannot
 * resolve ('./durableMemory.ts' has no .js counterpart on disk). */
async function loadDurableMemory(): Promise<DurableMemoryModule | null> {
  try {
    const mod = (await import('./durableMemory.ts')) as Partial<DurableMemoryModule>;
    if (typeof mod.isCloudEnabled !== 'function' || !mod.isCloudEnabled()) return null;
    if (typeof mod.readIdentityDoc !== 'function') return null;
    return mod as DurableMemoryModule;
  } catch (err: unknown) {
    // R3 M5: durableMemory.ts exists now (literal precompile import) —
    // a failure here is a real breakage, not "not landed yet". Log it
    // loudly instead of silently staying in local mode.
    console.error('[persona] durableMemory import failed — persona stays local-only:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

export function defaultSnapshot(): Snapshot {
  return {
    assistantName: 'Nexus',
    personality: 'warm',
    memoryText: '',
    characterText: '',
    identityText: '',
    updatedAtMs: 0,
    facts: [],
  };
}

export function isPersonality(value: unknown): value is Personality {
  return value === 'warm' || value === 'playful' || value === 'concise';
}

/** Name rule (verbatim from the design doc / app P1): trimmed, 30-char
 * cap, blank → "Nexus". */
export function cleanName(name: unknown): string {
  // R2-P2-S19-L5: strip control characters (incl. newlines — the name
  // is interpolated into the identity line, so a newline was 30 chars
  // of prompt injection) and cap by code point so a surrogate pair is
  // never split.
  const cleaned = typeof name === 'string'
    // eslint-disable-next-line no-control-regex -- stripping control chars is the point
    ? name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  if (!cleaned) return 'Nexus';
  return Array.from(cleaned).slice(0, MAX_NAME_CHARS).join('');
}

/** Identity line — VERBATIM strings from docs/CHAT_AGENT_SITE.md (app P1
 * `AgentIdentity.buildIdentityLine`). Do not reword. */
export function buildIdentityLine(name: string, personality: Personality = 'warm'): string {
  const clean = cleanName(name);
  if (personality === 'playful') {
    return `You are ${clean}, a playful, light and friendly personal AI assistant — a little humour is welcome, but stay helpful and honest.`;
  }
  if (personality === 'concise') {
    return `You are ${clean}, a concise personal AI assistant — short answers, no extra words, straight to the point.`;
  }
  return `You are ${clean}, a warm, measured and helpful personal AI assistant — শুদ্ধ, মার্জিত, পরিমিত, শান্ত ও ইতিবাচক.`;
}

/** MemoryFiles context block — VERBATIM format from the design doc (app
 * `MemoryFilesStore.buildContextBlock`): non-blank entries only, joined
 * with blank lines, in About / Character / Identity order. All three
 * blank → "". */
export function buildMemoryFilesBlock(snapshot: Snapshot): string {
  const parts: string[] = [];
  if (snapshot.memoryText.trim()) parts.push(`About the user:\n${snapshot.memoryText.trim()}`);
  if (snapshot.characterText.trim()) parts.push(`Character:\n${snapshot.characterText.trim()}`);
  if (snapshot.identityText.trim()) parts.push(`Identity:\n${snapshot.identityText.trim()}`);
  return parts.join('\n\n');
}

/** Facts block: durable facts about the user (cloud userFacts, or the
 * data/memory.md bullets in local mode). Mirrors the app's
 * AgentIdentity.buildFactsBlock verbatim: empty → "No saved facts about
 * the user yet.", otherwise "Saved facts about the user:" + "• <fact>"
 * lines, uncapped (callers cap if they need to). */
export function buildFactsBlock(snapshot: Snapshot): string {
  const facts = (snapshot.facts || []).map((f) => f.trim()).filter(Boolean);
  if (facts.length === 0) return 'No saved facts about the user yet.';
  return `Saved facts about the user:\n${facts.map((f) => `• ${f}`).join('\n')}`;
}

/** Today's date in the user's timezone (Asia/Dhaka — the site is the
 * user's own agent; Render servers run UTC, which can be a day off). */
export function formatPersonaDate(now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Dhaka',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(now);
  } catch {
    return now.toDateString();
  }
}

/** Base prompt — identity line + language line + concise/honest rule +
 * never-invent rule + browser/tools instruction + clean-Bengali rule +
 * facts block + MemoryFiles block + date, mirroring the app composition.
 * Every prompt path on the site starts from this.
 * Cache-stable ordering (coding-power slice 8a, report Part 2 #2): the
 * volatile `Today is ...` date line is LAST, after all stable blocks —
 * a date at the top (or mid-prompt, before the facts) would mutate the
 * prefix every day and invalidate the provider's implicit cache. Same
 * content, stable-first order only. */
export function buildBasePrompt(snapshot: Snapshot, now: Date = new Date()): string {
  const parts: string[] = [
    buildIdentityLine(snapshot.assistantName, snapshot.personality),
    'Reply in the language the user wrote in — Bengali (বাংলা) first: if they write in Bengali script, answer in Bengali script; if they write Banglish (Bengali in Roman letters, e.g. "amar dokaner website banaw"), answer in Bengali script; if they write in English, answer in English.',
    'Keep answers concise and honest. If you do not know something, say so plainly — never guess, never pad.',
    'Never invent facts, prices, links, file contents, or things that happened. Only state what you know from the conversation, your memory, or a tool result.',
    'When the user asks for work on a website or a task that needs doing, use the live browser and the tools you have — do the work there instead of describing it. Never type passwords, OTPs, PINs, or any secret anywhere. If a site asks for sign-in, a CAPTCHA, an OTP, or a payment, stop and tell the user plainly to take over and sign in themselves.',
    'Write clean, correct Bengali (শুদ্ধ বাংলা) — natural and measured, not transliterated slang — when you answer in Bengali.',
  ];
  const factsBlock = buildFactsBlock(snapshot);
  if (factsBlock) parts.push(factsBlock);
  const memoryFilesBlock = buildMemoryFilesBlock(snapshot);
  if (memoryFilesBlock) parts.push(memoryFilesBlock);
  // Volatile last (slice 8a): the date changes daily, so it closes the
  // prompt instead of sitting mid-prompt before the stable blocks.
  parts.push(`Today is ${formatPersonaDate(now)} (Asia/Dhaka).`);
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

function sanitiseSnapshot(raw: unknown): Snapshot {
  const base = defaultSnapshot();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.assistantName === 'string' && obj.assistantName.trim()) {
    base.assistantName = cleanName(obj.assistantName);
  }
  if (isPersonality(obj.personality)) base.personality = obj.personality;
  if (typeof obj.memoryText === 'string') base.memoryText = obj.memoryText.slice(0, MAX_TEXT_CHARS);
  if (typeof obj.characterText === 'string') base.characterText = obj.characterText.slice(0, MAX_TEXT_CHARS);
  if (typeof obj.identityText === 'string') base.identityText = obj.identityText.slice(0, MAX_TEXT_CHARS);
  if (typeof obj.updatedAtMs === 'number' && Number.isFinite(obj.updatedAtMs)) {
    // M5: a future timestamp (clock skew) would win forever — clamp.
    base.updatedAtMs = Math.min(obj.updatedAtMs, Date.now());
  }
  if (Array.isArray(obj.facts)) {
    base.facts = obj.facts
      .filter((f): f is string => typeof f === 'string')
      .slice(0, MAX_FACTS)
      .map((f) => f.slice(0, MAX_FACT_CHARS));

  }
  return base;
}

async function readLocalPersona(ownerKey = 'legacy'): Promise<Snapshot> {
  try {
    const raw = await fs.readFile(personaFileFor(ownerKey), 'utf-8');
    return sanitiseSnapshot(JSON.parse(raw));
  } catch {
    // Fallbacks: an owner pairing whose persona only exists in its
    // pre-unification persona-<pairing>.json still sees it (the next
    // save migrates it to persona.json); likewise the pre-hash
    // sanitised filename (L5/L8 migration).
    if (ownerKey && ownerKey !== 'legacy') {
      const fallbacks = isOwnerKey(ownerKey)
        ? [ownerPairingLegacyPersonaFile(ownerKey), legacyPersonaFileFor(ownerKey)]
        : [legacyPersonaFileFor(ownerKey)];
      for (const file of fallbacks) {
        try {
          const raw = await fs.readFile(file, 'utf-8');
          return sanitiseSnapshot(JSON.parse(raw));
        } catch { /* try the next legacy name */ }
      }
    }
    return defaultSnapshot();
  }
}

/** Local facts fallback: the `- ...` bullet lines of data/memory.md
 * (comment `#` lines are file instructions, not facts). This is what the
 * casual path used to inject as the first 1500 chars of memory.md — the
 * persona facts block now carries the same facts, cleaned. */
async function readLocalFacts(ownerKey = 'legacy'): Promise<string[]> {
  try {
    let text: string;
    try {
      text = await fs.readFile(memoryFileForOwner(ownerKey), 'utf-8');
    } catch {
      if (!ownerKey || ownerKey === 'legacy' || isOwnerKey(ownerKey)) throw new Error('no memory file');
      text = await fs.readFile(legacyMemoryFileForOwner(ownerKey), 'utf-8');
    }
    const facts: string[] = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('- ')) continue;
      const fact = trimmed.slice(2).trim();
      // Per-fact cap MAX_FACT_CHARS (L5): standing rules run ~800
      // chars, so 4000 never cuts a real rule, but one huge bullet
      // can no longer inflate every prompt.
      if (fact) facts.push(fact.slice(0, MAX_FACT_CHARS));
      if (facts.length >= MAX_FACTS) break;
    }
    return facts;
  } catch {
    return [];
  }
}

function extractCloudFacts(doc: IdentityDocShape): string[] {
  if (!Array.isArray(doc.userFacts)) return [];
  // R2-P2-S19-L5: a null/malformed entry used to throw here and the
  // whole load fell back to defaults. Filter defensively + cap length.
  const rawFacts: unknown[] = doc.userFacts;
  return rawFacts
    .filter((f): f is { text: string; updatedAtMs?: number } =>
      typeof f === 'object' && f !== null && typeof (f as { text?: unknown }).text === 'string' && Boolean((f as { text: string }).text.trim()))
    .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
    .slice(0, MAX_FACTS)
    .map((f) => f.text.trim().slice(0, MAX_FACT_CHARS));
}

/** Merge one text field (M79): when the cloud wins, the cloud value is
 * used VERBATIM — an empty string is an intentional clear, not a missing
 * value. Only when the cloud field is absent (or not a string at all)
 * does the local value survive. The old pickField fell back on blank,
 * so clearing memoryText/characterText/identityText in the app was
 * silently resurrected by the stale local value on the next load (and
 * the resurrected text was then pushed back to the cloud). */
function pickText(winner: unknown, loser: string): string {
  // R2-P2-S16-L8: cloud text is capped like the local path — an
  // oversized cloud field must not flow uncapped into every prompt
  // and the local mirror.
  return typeof winner === 'string' ? winner.slice(0, MAX_TEXT_CHARS) : loser;
}

/** Load the effective snapshot + where it effectively came from.
 * Last-writer-wins by updatedAtMs (design doc): when the cloud doc is
 * newer its fields win VERBATIM (M79 — blank = intentionally cleared);
 * only fields the cloud doc does not carry at all fall back to local.
 * A cloud win is written back to the local file so the mirror stays
 * current. Never throws — on any failure returns the local snapshot
 * with source 'local'. */
export async function loadPersonaWithSource(ownerKey = 'legacy'): Promise<{ snapshot: Snapshot; source: PersonaSource }> {
  return loadPersonaWithSourceInternal(ownerKey, false);
}

/** `insideSaveQueue`: savePersona already holds the per-owner queue
 * when it loads the current snapshot — the cloud-win mirror must then
 * write directly instead of re-entering the queue (which would wait
 * on itself forever). Every other caller queues the mirror. */
async function loadPersonaWithSourceInternal(
  ownerKey: string,
  insideSaveQueue: boolean,
): Promise<{ snapshot: Snapshot; source: PersonaSource }> {
  const local = await readLocalPersona(ownerKey);
  // Facts are always re-read fresh from the caller's own memory file
  // (the local source of truth): persona.json is only a cache, and facts
  // appended later via save_memory must reach the persona without
  // deleting the file. (The previous only-when-empty refresh left
  // stale/truncated facts cached in persona.json forever once any save
  // had happened.)
  local.facts = await readLocalFacts(ownerKey);
  // S18-M1 + R2-P2-S19-L5: only the owner's persona (legacy slot or
  // an owner pairing) mirrors the cloud identity doc — a non-owner
  // pairing's persona is local-only and never reads or writes it.
  if (ownerKey && !isOwnerKey(ownerKey)) return { snapshot: local, source: 'local' };
  let durable: DurableMemoryModule | null = null;
  try {
    durable = await loadDurableMemory();
  } catch {
    durable = null;
  }
  if (!durable) return { snapshot: local, source: 'local' };
  let doc: IdentityDocShape | Record<string, unknown> | null = null;
  try {
    // Prefer the raw doc when offered: it preserves absent-vs-blank
    // (M79). The typed doc normalises a missing field to '', which
    // would look like an intentional clear.
    doc =
      typeof durable.readIdentityDocRaw === 'function'
        ? await durable.readIdentityDocRaw()
        : await durable.readIdentityDoc();
  } catch {
    doc = null;
  }
  if (!doc) return { snapshot: local, source: 'local' };

  // M5: clamp a future cloud timestamp (clock skew) to now, or it
  // wins forever and every local save is resurrected over.
  const cloudUpdatedAtMs = typeof doc.updatedAtMs === 'number' && Number.isFinite(doc.updatedAtMs)
    ? Math.min(doc.updatedAtMs, Date.now())
    : 0;
  const cloudWins = cloudUpdatedAtMs > local.updatedAtMs;
  if (!cloudWins) return { snapshot: local, source: 'local' };

  const cloudFacts = extractCloudFacts(doc);
  // Mirror the cloud win locally (best-effort; a failure here changes
  // nothing — the next load re-reads the cloud doc). R2-P3-S19-M3:
  // the re-read + merge + write run INSIDE the per-owner save queue —
  // outside it, a save landing between the timestamp re-read and the
  // rename was overwritten by the older cloud-merged snapshot. The
  // merge is recomputed from the fresh re-read inside the queue, so
  // fields the cloud doc does not carry fall back to the CURRENT
  // local values, not the snapshot from before the cloud read. A save
  // newer than the cloud doc wins outright and is returned as-is.
  const mirrorCloudWin = async (): Promise<{ snapshot: Snapshot; source: PersonaSource }> => {
    const reread = await readLocalPersona(ownerKey);
    if (reread.updatedAtMs > cloudUpdatedAtMs) {
      return { snapshot: { ...reread, facts: local.facts }, source: 'local' };
    }
    // userFacts: present (even empty) wins verbatim; absent falls back
    // to the local facts — same M79 rule as the text fields.
    const merged: Snapshot = {
      assistantName:
        typeof doc.assistantName === 'string' ? cleanName(doc.assistantName) : reread.assistantName,
      personality: isPersonality(doc.personality) ? doc.personality : reread.personality,
      // L5: cloud text fields get the same cap as local ones.
      memoryText: pickText(doc.memoryText, reread.memoryText).slice(0, MAX_TEXT_CHARS),
      characterText: pickText(doc.characterText, reread.characterText).slice(0, MAX_TEXT_CHARS),
      identityText: pickText(doc.identityText, reread.identityText).slice(0, MAX_TEXT_CHARS),
      updatedAtMs: cloudUpdatedAtMs,
      facts: Array.isArray((doc as IdentityDocShape).userFacts) ? cloudFacts : local.facts,
    };
    // ERR-L4: log the mirror failure — a silent loss here used to
    // leave the local copy stale with no trace (the cloud copy is fine).
    await writeFileAtomic(personaFileFor(ownerKey), JSON.stringify(merged, null, 2)).catch((e: unknown) => { console.error('[persona] Failed to mirror cloud persona locally:', e instanceof Error ? e.message : String(e)); });
    return { snapshot: merged, source: 'cloud' };
  };
  return insideSaveQueue ? mirrorCloudWin() : withPersonaSaveQueue(ownerKey, mirrorCloudWin);
}

/** Load the effective persona snapshot. Never throws. */
export async function loadPersona(ownerKey = 'legacy'): Promise<Snapshot> {
  try {
    return (await loadPersonaWithSource(ownerKey)).snapshot;
  } catch {
    return defaultSnapshot();
  }
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

export interface PersonaPatch {
  assistantName?: string;
  personality?: Personality;
  memoryText?: string;
  characterText?: string;
  identityText?: string;
}

/** R2-P2-S19-M5: per-owner save queue — concurrent saves (and the
 * load-merge-write inside each) used to race and lose fields.
 * R2-P3-S19-M3 (also S16-M5): the queue key is NORMALISED — the
 * legacy key and an owner pairing write the same persona.json
 * (personaFileFor), so they must share one queue; keying by the raw
 * ownerKey let concurrent legacy + owner-pairing saves race and lose
 * fields. The cloud-win mirror write in loadPersonaWithSource runs
 * inside this same queue for the same reason. */
const personaSaveQueues = new Map<string, Promise<unknown>>();
/** B20-H6: shutdown flush. */
export async function flushPersonaWrites(): Promise<void> {
  await Promise.allSettled([...personaSaveQueues.values()]);
}
function withPersonaSaveQueue<T>(ownerKey: string, fn: () => Promise<T>): Promise<T> {
  const queueKey = !ownerKey || isOwnerKey(ownerKey) ? 'legacy' : ownerKey;
  const prev = personaSaveQueues.get(queueKey) ?? Promise.resolve();
  const task = prev.then(() => fn());
  const tail = task.then(() => undefined, () => undefined);
  personaSaveQueues.set(queueKey, tail);
  const cleanup = (): void => {
    if (personaSaveQueues.get(queueKey) === tail) personaSaveQueues.delete(queueKey);
  };
  task.then(cleanup, cleanup);
  return task;
}

/** Save a persona patch: merged over the current snapshot, written
 * atomically to the caller's persona file (data/persona.json for the
 * owner, a hashed per-pairing file otherwise) and — for the owner
 * only, when cloud is enabled — merge-written to the Firestore
 * identity doc. R2-P2-S19-M5: only fields PRESENT in the patch are
 * mirrored to the cloud, so a save during a Firestore outage (when
 * the load fell back to stale local state) can no longer re-stamp
 * stale fields as newest and clobber newer cloud edits; an empty
 * patch is a no-op (no rewrite, no timestamp bump, no mirror). A
 * cloud failure never fails the save. Throws only when the local
 * write itself fails. */
export function savePersona(patch: PersonaPatch, ownerKey = 'legacy'): Promise<Snapshot> {
  return withPersonaSaveQueue(ownerKey || 'legacy', async () => {
    // Already inside the queue: load via the internal path so a
    // cloud-win mirror writes directly instead of re-entering it.
    const current = (await loadPersonaWithSourceInternal(ownerKey, true).catch(() => null))?.snapshot
      ?? defaultSnapshot();
    const hasPatch = patch.assistantName !== undefined || patch.personality !== undefined ||
      patch.memoryText !== undefined || patch.characterText !== undefined || patch.identityText !== undefined;
    if (!hasPatch) return current;
    const merged: Snapshot = {
      assistantName: patch.assistantName !== undefined ? cleanName(patch.assistantName) : current.assistantName,
      personality: patch.personality !== undefined ? patch.personality : current.personality,
      memoryText: patch.memoryText !== undefined ? patch.memoryText.trim().slice(0, MAX_TEXT_CHARS) : current.memoryText,
      characterText: patch.characterText !== undefined ? patch.characterText.trim().slice(0, MAX_TEXT_CHARS) : current.characterText,
      identityText: patch.identityText !== undefined ? patch.identityText.trim().slice(0, MAX_TEXT_CHARS) : current.identityText,
      updatedAtMs: Date.now(),
      facts: current.facts || [],
    };
    await writeFileAtomic(personaFileFor(ownerKey), JSON.stringify(merged, null, 2));

    // Cloud mirror — owner only, best-effort, never throws. Only the
    // patched fields ride along (M5).
    if (ownerKey && !isOwnerKey(ownerKey)) return merged;
    try {
      const durable = await loadDurableMemory();
      if (durable && typeof durable.writeIdentityDoc === 'function') {
        const cloudPatch: Partial<IdentityDocShape> & { updatedAtMs: number } = {
          updatedAtMs: merged.updatedAtMs,
          schemaVersion: 1,
        };
        if (patch.assistantName !== undefined) cloudPatch.assistantName = merged.assistantName;
        if (patch.personality !== undefined) cloudPatch.personality = merged.personality;
        if (patch.identityText !== undefined) cloudPatch.identityText = merged.identityText;
        if (patch.characterText !== undefined) cloudPatch.characterText = merged.characterText;
        if (patch.memoryText !== undefined) cloudPatch.memoryText = merged.memoryText;
        await durable.writeIdentityDoc(cloudPatch);
      }
    } catch {
      // Local save already succeeded; the cloud mirror retries on next load.
    }
    return merged;
  });
}
