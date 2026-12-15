import fs from 'node:fs/promises';
import { atomicWriteFile } from './atomicFile.ts';
import path from 'node:path';
import crypto from 'node:crypto';
import { scrubKeyMaterial, scrubDeep } from './keyScrub.ts';
import { ownerMatches } from './sessionOwnership.ts';
import { isSessionTombstoned } from './sessionTombstones.ts';

export type TurnStatus = 'running' | 'done' | 'exhausted' | 'error' | 'cancelled';

export interface FailedApiAttempt {
  keyId?: string;
  keyName: string;
  provider: string;
  model: string;
  reason: string;
  statusCode?: number;
  timestamp: number;
}

export interface TurnActionStep {
  id: string;
  kind: string;
  label: string;
  detail?: string;
  details?: string;
  output?: string;
  status: 'running' | 'done' | 'error';
  toolName?: string;
  filePath?: string;
  durationSec?: number;
  isError?: boolean;
  timestamp: number;
}

export interface TurnTeamStatus {
  agent: string;
  status: string;
  detail?: string;
}

export interface TurnQuestionItem {
  question: string;
  options: string[];
  is_multi_select?: boolean;
}

export interface TurnPendingQuestion {
  questionId: string;
  questions: TurnQuestionItem[];
}

export interface PersistedOpenAIMessageSummary {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  /** R2-P2-S01-M4: assistant tool calls, persisted so a restored tail
   * keeps each tool result attached to its call. */
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
}

/** R2-P3-S01-M2: cap persisted tool-call arguments WITHOUT slicing
 * inside the JSON string. The old 2000-char slice persisted truncated,
 * unparseable arguments for any large write, and strict providers
 * rejected the boot-resumed tail with a 400 on every key. Arguments up
 * to the cap persist whole (the record byte budget still bounds the
 * tail); larger ones become a valid-JSON placeholder — the tool
 * result that follows still records what the call did. */
export const PERSISTED_TOOL_CALL_ARGUMENTS_MAX_CHARS = 8000;
export function capPersistedToolCallArguments(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : '';
  if (text.length <= PERSISTED_TOOL_CALL_ARGUMENTS_MAX_CHARS) return text;
  return JSON.stringify({
    _truncated: true,
    _note: `Tool arguments omitted from the checkpoint (${String(text.length)} chars); the following tool result records the outcome.`,
  });
}

export interface TurnCheckpointSnapshot {
  roundsCompleted: number;
  mutatedFiles: string[];
  didMutateFiles: boolean;
  calledAnyTool: boolean;
  planCompleted: boolean;
  skillsRead: string[];
  repairRounds: number;
  /** R2-P2-S01-M5: granted +2 round extensions / final-round
   * extensions used, so a resumed turn keeps its granted budget. */
  roundExtensions?: number;
  finalRoundExtensions?: number;
  repairOutputTokens: number;
  turnStartedAtMs: number;
  verificationDone: boolean;
  continuationNudges: number;
  reviewed: boolean;
  geminiLastToolResults?: string;
  geminiHasProgress?: boolean;
  openAiTailMessages?: PersistedOpenAIMessageSummary[];
  /** D-slice (2026-12-10): the latest deterministic server-side
   * compile verdict this turn (run after the parallel coders and in
   * the post-loop final check — never via the model). Persisted so a
   * re-attach/resume reads the verdict instead of re-running the
   * check. `brief` is the human-readable verdict (≤1000 chars);
   * `timedOut` means the check did not complete, never a pass. */
  compileVerdict?: TurnCompileVerdict;
  /** Pass1 A04-M2/A19-H2/M3: loop-local failure/escalation/repair state,
   * persisted so a key rotation or boot resume does not reset the
   * analyze-phase death guard, stuck-loop counts, reviewer large-diff
   * chars, consecutive verify-failure escalation, or repair metering. */
  verifyFailures?: number;
  verificationFailedThisTurn?: boolean;
  repairBriefOutstanding?: boolean;
  repairMeteringActive?: boolean;
  verifyEscalationParked?: string;
  failedToolCalls?: number;
  consecutiveToolFailures?: number;
  lastToolFailedName?: string;
  lastToolFailedError?: string;
  toolCallCounts?: Record<string, number>;
  mutatedChars?: number;
  escalatedToOpenRouter?: boolean;
  repeatedCompileFailures?: number;
  /** A19-L3: last verify's build/test skip reason (cache gate input). */
  buildTestSkipped?: string;
  repairMeteringRounds?: number;
  visualQaSkippedNoted?: boolean;
  buildTestSkippedNoted?: boolean;
  gatesSkippedNoted?: boolean;
  visualQaSkipped?: string;
  gatesSkipped?: string;
}

/** D-slice (2026-12-10): one deterministic compile verdict. Shared
 * shape for the checkpoint snapshot (above), the agent loops'
 * TurnCheckpoint, and ToolExecutionContext.lastCompileVerdict. */
export interface TurnCompileVerdict {
  ok: boolean;
  brief: string;
  atMs: number;
  timedOut?: boolean;
}

export interface PersistedTurnRecord {
  turnId: string;
  sessionId: string;
  ownerKey: string;
  /** Fix 4 / F5a (2026-12-06): the verified Firebase `uid` the turn
   * start resolved, stamped onto the record at turn start so a
   * restart mid-turn resumes under this verified uid instead of the
   * frozen pairing slot. Survives the disk round-trip:
   * sanitizeRecordForDisk spreads the record, and the checkpoint
   * loaders cast parsed JSON. Null when the turn resolved no uid
   * (signed out); absent on pre-fix checkpoints. A uid is an account
   * identifier, not key material — it is never logged. The stamped
   * uid is REVALIDATED at resume (resolveCheckpointedUid in
   * apiOrchestrator.ts — same 30-day TTL + live Admin SDK getUser
   * check as stored identities), never trusted as-is. */
  googleSub?: string | null;
  jobId?: string;
  mode: string;
  prompt: string;
  selectedModel?: string;
  preferredProvider?: string;
  developerPersona?: string;
  customSystemInstruction?: string;
  outputFormat?: 'auto' | 'markdown' | 'json';
  multiAgent?: boolean;
  coderEngine?: string;
  origin?: string;
  preferOnlyCustomKeys?: boolean;
  stickyKeyId?: string | null;
  /** C04-M1: free-lane eligibility stamped at turn start so a
   * restart-resumed turn ranks as free in the semaphore, not ahead
   * of genuinely free turns. No slot id is persisted (slots die
   * with the process; resume re-admits). */
  freeTier?: boolean;
  useFreeLanes?: boolean;
  preferredFreeLane?: string | null;
  /** C04-M3: this record was written at detached-enqueue time
   * (before execution) so a queued/refused turn is durable. */
  queuedCheckpoint?: boolean;
  status: TurnStatus;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  actionSteps: TurnActionStep[];
  activityLogs: string[];
  actionLog: string | null;
  modifiedFiles: string[];
  committedText: string;
  latestImageUrl?: string;
  imageUrls?: string[];
  previewUrl?: string;
  keyInfo?: Record<string, unknown>;
  teamStatuses: TurnTeamStatus[];
  pendingQuestion: TurnPendingQuestion | null;
  usage?: unknown;
  failedApis: FailedApiAttempt[];
  doneFiles: string[];
  pendingFiles: string[];
  failedFiles: string[];
  finalError?: string;
  isAuthError?: boolean;
  isExhausted?: boolean;
  terminalEvent?: Record<string, unknown>;
  checkpoint?: TurnCheckpointSnapshot;
}

export interface SseResponseLike {
  setHeader(name: string, value: string): unknown;
  on(event: string, listener: () => void): unknown;
  once(event: string, listener: () => void): unknown;
  write(chunk: string): unknown;
  end(): unknown;
  /** Node ServerResponse: bytes buffered in the socket not yet flushed.
   * Optional — headless sinks and test doubles may not provide it. */
  writableLength?: number;
}

/** RAM S09: one queued SSE chunk for a backpressured subscriber.
 * `terminal` (done/error) is never dropped; `protected`
 * (turn_started/ask_question) is dropped only when nothing else can
 * go; `text` chunks are cumulative snapshots, so a queued one is
 * coalesced into the newest instead of accumulating. */
interface QueuedSseChunk {
  chunk: string;
  bytes: number;
  kind: 'text' | 'terminal' | 'protected' | 'other';
}

interface TurnSubscriber {
  id: string;
  res: SseResponseLike;
  heartbeat: ReturnType<typeof setInterval> | null;
  /** Dead/cleaned up: queue dropped, no further writes. */
  closed: boolean;
  /** False once the turn finalizes (or a snapshot finishes): queued
   * chunks still flush, but no new event is accepted. */
  accepting: boolean;
  queue: QueuedSseChunk[];
  queuedBytes: number;
  /** write() returned false (or the socket buffer is over the cap):
   * chunks queue in memory — bounded — until 'drain'. */
  blocked: boolean;
  drainArmed: boolean;
  /** Chunks dropped/coalesced since the last delivered chunk; reported
   * to the client as one aggregated `stream_gap` marker on flush. */
  pendingGap: number;
  endWhenDrained: boolean;
  ended: boolean;
  endDeadline: ReturnType<typeof setTimeout> | null;
  cleanedUp: boolean;
  onDead: (() => void) | null;
}

export interface ActiveTurn {
  record: PersistedTurnRecord;
  subscribers: Set<TurnSubscriber>;
  checkpointDirty: boolean;
  saveTimer: ReturnType<typeof setTimeout> | null;
  /** R2-P2-S01-L6: at most one checkpoint save in flight per turn plus
   * one queued latest-snapshot follow-up — immediate saves used to
   * enqueue an unbounded snapshot per important event. */
  saveInFlight?: Promise<void> | null;
  saveQueued?: boolean;
}

const MAX_RECENT_TURNS = 50;
const MAX_ACTIVITY_LOGS = 200;
const MAX_ACTION_STEPS = 250;

// S4 (2026-12-10, memory-fix round, research R2 §1 #1 / §3.1): the
// retained finalized record is the largest in-memory store — 50
// sessions x ~1.4 MB worst case per sanitized record ~= 70 MB. These
// budgets bound every finalized record kept in
// recentFinalizedBySession, and the live record mirrors them during
// the turn so the peak never grows uncapped either.
export const MAX_FINALIZED_RECORD_BYTES = 256 * 1024;
const MAX_FINALIZED_ACTION_STEPS = 50;
const MIN_FINALIZED_ACTION_STEPS = 10;
const MAX_CHECKPOINT_LIST_ENTRIES = 200;
const MAX_LIVE_FILES = 200;
const MAX_LIVE_FAILED_APIS = 50;
const MAX_TERMINAL_FULL_TEXT_CHARS = 40000;

// RAM S09 (R09 §2.2/§4): caps for the fields sanitizeRecordForDisk used
// to spread through verbatim. Persona/instruction are capped like the
// prompt (8,000) — the live turn reads them from the request, the
// record copy only feeds a post-restart resume. URLs/paths get plain
// length caps (no key scrub: a signed URL must not be mangled).
const MAX_PERSONA_CHARS = 8000;
const MAX_URL_CHARS = 2000;
const MAX_FILE_ENTRY_CHARS = 512;
const MAX_TEAM_STATUSES = 32;

// RAM S09 (R09 §4.1): SSE fan-out bounds. A stalled subscriber used to
// accumulate every chunk in Node's socket buffer (write()'s boolean
// was ignored) and subscribers per turn were unlimited. Now each
// subscriber queues at most MAX_SSE_QUEUED_BYTES in memory (plus one
// never-dropped terminal chunk), and a turn accepts at most
// MAX_TURN_SUBSCRIBERS subscribers — beyond that the NEW attach is
// refused (marker + end) so an established subscriber, including the
// headless job/resume sink that attaches first, is never evicted.
export const MAX_TURN_SUBSCRIBERS = 8;
export const MAX_SSE_QUEUED_BYTES = 256 * 1024;
const MAX_SSE_QUEUED_CHUNKS = 128;
// A finalized/snapshot sink whose queue never drains is force-ended
// after this long so its bounded queue + socket cannot linger forever;
// the client re-attaches and replays the terminal event from the
// retained record.
const SSE_END_DRAIN_DEADLINE_MS = 30000;

const activeTurnsById = new Map<string, ActiveTurn>();
const latestTurnBySession = new Map<string, ActiveTurn>();
const recentFinalizedBySession = new Map<string, PersistedTurnRecord>();
const writeQueues = new Map<string, Promise<void>>();

// ---------------------------------------------------------------------------
// Durable turn-checkpoint store (Slice B — background execution,
// diagnosis §8.2).
//
// The disk file under data/turn-checkpoints/ is the LOCAL CACHE: it is
// gitignored and Render's disk is ephemeral, so a redeploy wipes it and
// a re-attaching client finds nothing. The durable store — one
// Firestore document per session, installed by durableTurnStore.ts via
// setDurableTurnStore() at boot — is the AUTHORITY a re-attaching
// client reads after a restart/redeploy. Same record, same updatedAt
// stamp, same debounced/immediate cadence as the disk write (the
// 400 ms scheduleTurnSave debounce; no write on SSE pings — pings
// never call emitTurnEvent), so the cloud sees exactly the writes the
// disk already saw, and no new write volume.
//
// The store is injected, not imported: turnState must stay free of the
// Firestore/Admin-SDK import graph (durableRegistries.ts pulls in
// browserWorker), exactly like the registry mirrors (CloudMirror<T> in
// cloudMirror.ts — transport-agnostic so tests inject an in-memory
// fake). With no store installed (local dev, no service-account JSON /
// uid) every function below behaves exactly as before: disk-only.
// A store that throws is treated as absent for that call — a Firestore
// outage degrades to the disk cache instead of failing the turn.
//
// Merge rule (same as cloudMirror.ts): the cloud record wins when it
// is at least as new as the disk record (updatedAtMs >= disk); the
// disk wins ONLY when strictly newer — i.e. it holds a save the cloud
// never saw (a failed cloud write) — and is then pushed UP to the
// cloud at once. A stale record never silently overrides a newer one.
// ---------------------------------------------------------------------------
export interface DurableTurnStore {
  /** The cloud record for a session, or null when none exists / the
   * cloud is unavailable / the stored shape fails validation. Never
   * throws. */
  load(sessionId: string): Promise<{ updatedAtMs: number; data: PersistedTurnRecord } | null>;
  /** Persist a session's record with its write time. Never throws. */
  save(sessionId: string, data: PersistedTurnRecord, updatedAtMs: number): Promise<void>;
  /** Delete a session's cloud record. Never throws. */
  delete(sessionId: string): Promise<void | boolean>;
  deleteByDocId?(docId: string): Promise<boolean>;
  /** Every stored turn record (used by boot resume to find
   * interrupted turns after a redeploy wiped the disk). Never throws;
   * an empty list on failure. */
  list(): Promise<Array<{ sessionId: string; docId?: string; updatedAtMs: number; data: PersistedTurnRecord }>>;
}

let durableTurnStore: DurableTurnStore | null = null;

/** Install the durable store (called once at boot by
 * initDurableTurnStore(); tests inject an in-memory fake). */
export function setDurableTurnStore(store: DurableTurnStore | null): void {
  durableTurnStore = store;
}

export function getDurableTurnStore(): DurableTurnStore | null {
  return durableTurnStore;
}

// Per-session ordered queue for cloud writes, mirroring
// enqueueDiskWrite: a later save for a session can never land
// underneath an earlier one, and a delete queued after pending saves
// cannot be undone by a save that was already in flight.
const cloudWriteQueues = new Map<string, Promise<void>>();

function enqueueCloudSave(safeId: string, fn: () => Promise<void>): Promise<void> {
  const prev = cloudWriteQueues.get(safeId) ?? Promise.resolve();
  const next = prev.then(fn, fn).finally(() => {
    if (cloudWriteQueues.get(safeId) === next) {
      cloudWriteQueues.delete(safeId);
    }
  });
  cloudWriteQueues.set(safeId, next);
  return next;
}

/** R2-P3-S01-L2: wait for every queued cloud checkpoint write to land.
 * Finalize no longer awaits the cloud half (disk-first is the
 * durability story), so tests and shutdown paths that need the cloud
 * copy current flush explicitly instead. Never throws. */
export async function flushTurnCheckpointCloudWrites(): Promise<void> {
  await Promise.allSettled([...cloudWriteQueues.values()]);
}

/** B20-H6: flush BOTH checkpoint queues (disk first, then cloud) —
 * shutdown previously awaited only the cloud half. */
export async function flushTurnCheckpointWrites(): Promise<void> {
  // C20-H4: force-flush checkpoints dirty inside their 400 ms debounce
  // (never queued, previously lost on shutdown).
  for (const turn of activeTurnsById.values()) {
    if (turn.checkpointDirty || turn.saveTimer) scheduleTurnSave(turn, true);
  }
  await Promise.allSettled([...activeTurnsById.values()].map((t) => t.saveInFlight).filter(Boolean));
  await Promise.allSettled([...writeQueues.values()]);
  await flushTurnCheckpointCloudWrites();
}

/** B20-H5: delete a session's turn checkpoint (disk + cloud),
 * ordered after any queued save so it cannot resurrect. */
export async function deleteTurnCheckpoint(sessionId: string): Promise<boolean> {
  // C20-M5: propagate real success/failure instead of always-true.
  const safeSession = sanitizeCheckpointSessionId(sessionId);
  let ok = true;
  await enqueueDiskWrite(safeSession, async () => {
    await fs.rm(resolveCheckpointPathForKey(safeSession), { force: true });
    const legacyKey = legacySanitizeCheckpointSessionId(sessionId);
    if (legacyKey !== safeSession && sessionId === safeSession) {
      await fs.rm(resolveCheckpointPathForKey(legacyKey), { force: true });
    }
  }).catch(() => { ok = false; });
  const store = durableTurnStore;
  if (store) {
    await enqueueCloudSave(safeSession, async () => {
      const r = await store.delete(sessionId);
      if (r === false) ok = false;
    }).catch(() => { ok = false; });
  }
  return ok;
}

/** Age source for a record: updatedAt, falling back to startedAt for
 * records written before updatedAt existed. Non-finite when both are
 * missing — callers treat that as infinitely old (fail closed). */
function recordLastAliveMs(record: Pick<PersistedTurnRecord, 'updatedAt' | 'startedAt'>): number {
  const updatedAt = typeof record.updatedAt === 'number' ? record.updatedAt : NaN;
  const startedAt = typeof record.startedAt === 'number' ? record.startedAt : NaN;
  if (Number.isFinite(updatedAt)) return updatedAt;
  if (Number.isFinite(startedAt)) return startedAt;
  return Number.NEGATIVE_INFINITY;
}

// 2026-12-06 (plan §5 step 3): sessions whose interrupted turn is
// currently being resumed by resumeInterruptedChatTurns() at boot. A
// checkpoint for one of these must NOT be marked interrupted on serve —
// the turn is about to be live again. The set only covers the window
// between launching the resume and the active turn registering (once
// registered, getActiveTurnForSession dominates the check).
const resumingSessions = new Set<string>();

export function markSessionResumeStarted(sessionId: string): void {
  resumingSessions.add(sanitizeCheckpointSessionId(sessionId));
}

export function markSessionResumeFinished(sessionId: string): void {
  resumingSessions.delete(sanitizeCheckpointSessionId(sessionId));
}

export function isSessionResumePending(sessionId: string): boolean {
  return resumingSessions.has(sanitizeCheckpointSessionId(sessionId));
}

/** Final error written onto a checkpoint whose turn died with the server. */
export const INTERRUPTED_TURN_ERROR = 'Server restarted while the turn was running';

export function getCheckpointsDir(): string {
  return process.env.NEXUS_TURN_CHECKPOINTS_DIR
    ? path.resolve(process.env.NEXUS_TURN_CHECKPOINTS_DIR)
    : path.resolve(process.cwd(), 'data', 'turn-checkpoints');
}

/** Pre-M7 key derivation, kept only for dual-reading checkpoints
 * written before the injective key existed. */
export function legacySanitizeCheckpointSessionId(sessionId: string): string {
  const clean = (sessionId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return clean || 'default';
}

/** R2-P2-S01-M7: injective checkpoint/registry key. The old lossy
 * sanitise mapped distinct session ids ('a.b' vs 'a_b', or long ids
 * sharing a 128-char prefix) onto one registry slot and checkpoint
 * file, so a second pairing could block a victim's turn and overwrite
 * its checkpoint. Safe ids pass through unchanged (existing
 * checkpoints keep their names); any id the sanitise would change —
 * or that already looks like a hashed key, so it cannot impersonate
 * one — gains a hash suffix of the RAW id. */
export function sanitizeCheckpointSessionId(sessionId: string): string {
  const raw = sessionId || 'default';
  if (/^[A-Za-z0-9_-]{1,128}$/.test(raw) && !/-[0-9a-f]{16}$/.test(raw)) return raw;
  const base = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 111) || 'default';
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return `${base}-${hash}`;
}

function resolveCheckpointPathForKey(key: string): string {
  const baseDir = getCheckpointsDir();
  const target = path.resolve(baseDir, `${key}.json`);
  const baseWithSep = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (!target.startsWith(baseWithSep)) {
    throw new Error('Invalid checkpoint path');
  }
  return target;
}

function resolveCheckpointPath(sessionId: string): string {
  return resolveCheckpointPathForKey(sanitizeCheckpointSessionId(sessionId));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function scrubText(v: unknown, maxLen = 4000): string {
  if (typeof v !== 'string') return '';
  return scrubKeyMaterial(v).slice(0, maxLen);
}

function scrubOptionalText(v: unknown, maxLen = 4000): string | undefined {
  if (typeof v !== 'string') return undefined;
  const cleaned = scrubKeyMaterial(v);
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

/** Plain length cap (no key scrub) for ids/URLs/paths, where scrubbing
 * could mangle a legitimate value. */
// Pass2 B23-L4: ids/URLs/paths are scrubbed too — a signed URL with
// ?key=/?token= must not persist or replay verbatim.
function capPlain(v: unknown, maxLen: number): string {
  return typeof v === 'string' ? scrubKeyMaterial(v).slice(0, maxLen) : '';
}

function capPlainOptional(v: unknown, maxLen: number): string | undefined {
  return typeof v === 'string' ? scrubKeyMaterial(v).slice(0, maxLen) : undefined;
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** RAM S09: bound an arbitrary JSON-ish value (keyInfo, usage, and the
 * unknown "extras" every spread used to carry verbatim) by node count,
 * depth, entry count and string length, scrubbing strings on the way.
 * Returns undefined when the value itself cannot be kept. Scalars and
 * the small nested shapes keyInfo/usage actually use survive intact. */
function boundedUnknown(
  value: unknown,
  budget: { nodes: number },
  maxStringChars: number,
  depth = 0,
): unknown {
  if (budget.nodes-- <= 0 || depth > 4) return undefined;
  if (typeof value === 'string') return scrubText(value, maxStringChars);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value.slice(0, 32)) {
      const bounded = boundedUnknown(item, budget, maxStringChars, depth + 1);
      if (bounded !== undefined) out.push(bounded);
    }
    return out;
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(0, 32)) {
      const bounded = boundedUnknown(item, budget, maxStringChars, depth + 1);
      if (bounded !== undefined) out[scrubKeyMaterial(key).slice(0, 128)] = bounded;
    }
    return out;
  }
  return undefined;
}

/** Unknown fields of a record/checkpoint/step/terminal event, bounded.
 * Forward-compatible extras survive while small; a huge extra (the
 * R09 §2.2 hole) is shrunk to the node/string budget instead of being
 * retained whole. Known fields always win — callers spread this first. */
function boundedExtras(
  source: Record<string, unknown>,
  knownKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  const budget = { nodes: 128 };
  for (const [key, value] of Object.entries(source)) {
    if (knownKeys.has(key) || value === undefined) continue;
    const bounded = boundedUnknown(value, budget, 1024);
    if (bounded !== undefined) extras[scrubKeyMaterial(key).slice(0, 128)] = bounded;
  }
  return extras;
}

const RECORD_KEYS: ReadonlySet<string> = new Set([
  'turnId', 'sessionId', 'ownerKey', 'googleSub', 'jobId', 'mode', 'prompt',
  'selectedModel', 'preferredProvider', 'developerPersona',
  'customSystemInstruction', 'outputFormat', 'multiAgent', 'coderEngine',
  'origin', 'preferOnlyCustomKeys', 'stickyKeyId', 'freeTier', 'useFreeLanes', 'preferredFreeLane',
  'queuedCheckpoint', 'status', 'startedAt',
  'updatedAt', 'finishedAt', 'actionSteps', 'activityLogs', 'actionLog',
  'modifiedFiles', 'committedText', 'latestImageUrl', 'imageUrls', 'previewUrl',
  'keyInfo', 'teamStatuses', 'pendingQuestion', 'usage', 'failedApis',
  'doneFiles', 'pendingFiles', 'failedFiles', 'finalError', 'isAuthError',
  'isExhausted', 'terminalEvent', 'checkpoint',
]);
const CHECKPOINT_KEYS: ReadonlySet<string> = new Set([
  'roundsCompleted', 'mutatedFiles', 'didMutateFiles', 'calledAnyTool',
  'planCompleted', 'skillsRead', 'repairRounds', 'roundExtensions',
  'finalRoundExtensions', 'repairOutputTokens', 'turnStartedAtMs',
  'verificationDone', 'continuationNudges', 'reviewed',
  'geminiLastToolResults', 'geminiHasProgress', 'openAiTailMessages',
  'compileVerdict', 'verifyFailures', 'verificationFailedThisTurn',
  'repairBriefOutstanding', 'repairMeteringActive', 'verifyEscalationParked', 'failedToolCalls',
  'consecutiveToolFailures', 'lastToolFailedName', 'lastToolFailedError',
  'toolCallCounts', 'mutatedChars', 'escalatedToOpenRouter',
  'repeatedCompileFailures', 'buildTestSkipped', 'repairMeteringRounds',
  'visualQaSkippedNoted', 'buildTestSkippedNoted', 'gatesSkippedNoted',
  'visualQaSkipped', 'gatesSkipped',
]);
const STEP_KEYS: ReadonlySet<string> = new Set([
  'id', 'kind', 'label', 'detail', 'details', 'output', 'status',
  'toolName', 'filePath', 'durationSec', 'isError', 'timestamp',
]);
const FAILED_API_KEYS: ReadonlySet<string> = new Set([
  'keyId', 'keyName', 'provider', 'model', 'reason', 'statusCode', 'timestamp',
]);

/** File-list cap: entry count AND entry length (R09 §2.2 — count was
 * capped, length was not). `keep: 'first'` mirrors the historical
 * slice(0, 200) on the top-level lists; checkpoint lists keep newest. */
function capStringList(
  value: unknown,
  maxEntries: number,
  keep: 'first' | 'last',
  maxEntryChars = MAX_FILE_ENTRY_CHARS,
): string[] {
  if (!Array.isArray(value)) return [];
  const strings = value.filter((f): f is string => typeof f === 'string');
  const kept = keep === 'first' ? strings.slice(0, maxEntries) : strings.slice(-maxEntries);
  return kept.map((f) => f.slice(0, maxEntryChars));
}

function sanitizeStep(input: unknown): TurnActionStep {
  const s = (isRecord(input) ? input : {}) as Record<string, unknown>;
  return {
    ...boundedExtras(s, STEP_KEYS),
    id: capPlain(s.id, 200),
    kind: capPlain(s.kind, 64) || 'command',
    label: scrubText(s.label, 300) || 'Step',
    detail: scrubOptionalText(s.detail, 1000),
    details: scrubOptionalText(s.details, 1000),
    output: scrubOptionalText(s.output, 2000),
    status: s.status === 'running' || s.status === 'error' ? s.status : 'done',
    toolName: capPlainOptional(s.toolName, 128),
    filePath: capPlainOptional(s.filePath, MAX_FILE_ENTRY_CHARS),
    durationSec: finiteNumber(s.durationSec),
    isError: typeof s.isError === 'boolean' ? s.isError : undefined,
    timestamp: finiteNumber(s.timestamp) ?? 0,
  } as TurnActionStep;
}

function sanitizeFailedApi(input: unknown): FailedApiAttempt {
  const f = (isRecord(input) ? input : {}) as Record<string, unknown>;
  return {
    ...boundedExtras(f, FAILED_API_KEYS),
    keyId: capPlainOptional(f.keyId, 200),
    keyName: scrubText(f.keyName, 120),
    provider: capPlain(f.provider, 64),
    model: capPlain(f.model, 200),
    reason: scrubText(f.reason, 400),
    statusCode: finiteNumber(f.statusCode),
    timestamp: finiteNumber(f.timestamp) ?? 0,
  } as FailedApiAttempt;
}

function sanitizeTeamStatuses(value: unknown): TurnTeamStatus[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .slice(-MAX_TEAM_STATUSES)
    .map((t) => ({
      agent: capPlain(t.agent, 128),
      status: capPlain(t.status, 64),
      detail: scrubOptionalText(t.detail, 300),
    }));
}

function sanitizePendingQuestion(value: unknown): TurnPendingQuestion | null {
  if (!isRecord(value) || typeof value.questionId !== 'string' || !Array.isArray(value.questions)) {
    return null;
  }
  return {
    questionId: value.questionId.slice(0, 200),
    questions: value.questions.filter(isRecord).slice(0, 16).map((q) => ({
      question: scrubText(q.question, 2000),
      options: (Array.isArray(q.options) ? q.options : [])
        .filter((o): o is string => typeof o === 'string')
        .slice(0, 16)
        .map((o) => scrubText(o, 500)),
      ...(typeof q.is_multi_select === 'boolean' ? { is_multi_select: q.is_multi_select } : {}),
    })),
  };
}

function sanitizeTerminalEvent(
  value: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const extras = boundedExtras(value, new Set(['type', 'error', 'fullText']));
  return {
    ...extras,
    type: capPlain(value.type, 64) || 'done',
    ...(typeof value.error === 'string' ? { error: scrubText(value.error, 2000) } : {}),
    ...(typeof value.fullText === 'string'
      ? { fullText: scrubText(value.fullText, MAX_TERMINAL_FULL_TEXT_CHARS) }
      : {}),
  };
}

function sanitizeCheckpoint(
  value: TurnCheckpointSnapshot | undefined,
): TurnCheckpointSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const cp = value as unknown as Record<string, unknown>;
  const verdict = isRecord(cp.compileVerdict)
    ? {
        ok: cp.compileVerdict.ok === true,
        brief: scrubText(cp.compileVerdict.brief, 1000),
        atMs: finiteNumber(cp.compileVerdict.atMs) ?? 0,
        ...(typeof cp.compileVerdict.timedOut === 'boolean'
          ? { timedOut: cp.compileVerdict.timedOut }
          : {}),
      }
    : undefined;
  return {
    ...boundedExtras(cp, CHECKPOINT_KEYS),
    roundsCompleted: finiteNumber(cp.roundsCompleted) ?? 0,
    mutatedFiles: capStringList(cp.mutatedFiles, MAX_CHECKPOINT_LIST_ENTRIES, 'last'),
    didMutateFiles: cp.didMutateFiles === true,
    calledAnyTool: cp.calledAnyTool === true,
    planCompleted: cp.planCompleted === true,
    skillsRead: capStringList(cp.skillsRead, MAX_CHECKPOINT_LIST_ENTRIES, 'last'),
    repairRounds: finiteNumber(cp.repairRounds) ?? 0,
    roundExtensions: finiteNumber(cp.roundExtensions),
    finalRoundExtensions: finiteNumber(cp.finalRoundExtensions),
    repairOutputTokens: finiteNumber(cp.repairOutputTokens) ?? 0,
    turnStartedAtMs: finiteNumber(cp.turnStartedAtMs) ?? 0,
    verificationDone: cp.verificationDone === true,
    continuationNudges: finiteNumber(cp.continuationNudges) ?? 0,
    reviewed: cp.reviewed === true,
    geminiLastToolResults: scrubOptionalText(cp.geminiLastToolResults, 1200),
    geminiHasProgress: typeof cp.geminiHasProgress === 'boolean' ? cp.geminiHasProgress : undefined,
    openAiTailMessages: Array.isArray(cp.openAiTailMessages)
      ? cp.openAiTailMessages.filter(isRecord).slice(-16).map((m) => ({
          role: (['system', 'user', 'assistant', 'tool'].includes(m.role as string)
            ? m.role
            : 'assistant') as PersistedOpenAIMessageSummary['role'],
          content: m.content === null ? null : scrubText(m.content, 2000),
          ...(typeof m.tool_call_id === 'string'
            ? { tool_call_id: m.tool_call_id.slice(0, 200) }
            : {}),
          // R2-P2-S01-M4: keep tool_calls through the disk round-trip.
          // RAM S09: count capped too (was unbounded per message).
          ...(Array.isArray(m.tool_calls)
            ? {
                tool_calls: m.tool_calls.filter(isRecord).slice(0, 16).flatMap((tc) =>
                  typeof tc.id === 'string' && isRecord(tc.function)
                    ? [{
                        id: tc.id.slice(0, 200),
                        type: 'function' as const,
                        function: {
                          name: scrubText(tc.function.name, 200),
                          arguments: capPersistedToolCallArguments(
                            typeof tc.function.arguments === 'string'
                              ? scrubKeyMaterial(tc.function.arguments)
                              : '',
                          ),
                        },
                      }]
                    : []),
              }
            : {}),
        }))
      : undefined,
    compileVerdict: verdict,
    verifyFailures: finiteNumber(cp.verifyFailures),
    verificationFailedThisTurn: typeof cp.verificationFailedThisTurn === 'boolean' ? cp.verificationFailedThisTurn : undefined,
    repairBriefOutstanding: typeof cp.repairBriefOutstanding === 'boolean' ? cp.repairBriefOutstanding : undefined,
    repairMeteringActive: typeof cp.repairMeteringActive === 'boolean' ? cp.repairMeteringActive : undefined,
    verifyEscalationParked: scrubOptionalText(cp.verifyEscalationParked, 500),
    failedToolCalls: finiteNumber(cp.failedToolCalls),
    consecutiveToolFailures: finiteNumber(cp.consecutiveToolFailures),
    lastToolFailedName: capPlainOptional(cp.lastToolFailedName, 128),
    lastToolFailedError: scrubOptionalText(cp.lastToolFailedError, 500),
    toolCallCounts: isRecord(cp.toolCallCounts)
      ? Object.fromEntries(Object.entries(cp.toolCallCounts).slice(0, 100)
          .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
          .map(([k, v]) => [k.slice(0, 500), v as number]))
      : undefined,
    mutatedChars: finiteNumber(cp.mutatedChars),
    escalatedToOpenRouter: typeof cp.escalatedToOpenRouter === 'boolean' ? cp.escalatedToOpenRouter : undefined,
    repeatedCompileFailures: finiteNumber(cp.repeatedCompileFailures),
    buildTestSkipped: scrubOptionalText(cp.buildTestSkipped, 500),
    repairMeteringRounds: finiteNumber(cp.repairMeteringRounds),
    visualQaSkippedNoted: typeof cp.visualQaSkippedNoted === 'boolean' ? cp.visualQaSkippedNoted : undefined,
    buildTestSkippedNoted: typeof cp.buildTestSkippedNoted === 'boolean' ? cp.buildTestSkippedNoted : undefined,
    gatesSkippedNoted: typeof cp.gatesSkippedNoted === 'boolean' ? cp.gatesSkippedNoted : undefined,
    visualQaSkipped: scrubOptionalText(cp.visualQaSkipped, 500),
    gatesSkipped: scrubOptionalText(cp.gatesSkipped, 500),
  } as TurnCheckpointSnapshot;
}

/** R2-P2-S01-L2: normalise a disk-loaded record the way the cloud
 * path's validatePersistedTurnRecord does — the disk loader used to
 * validate only turnId/sessionId and cast the rest, so wrong-typed
 * fields (teamStatuses: [null], actionSteps: "x", modifiedFiles:
 * "abc") threw on replay/sanitise or replayed per character. Strict
 * on identity + status; tolerant defaults elsewhere. Unknown extra
 * fields are preserved while small (forward compatibility), known
 * fields always win with their normalised form. Exported for tests.
 *
 * AUDIT3 H5: the load path must keep the same 256 KB finalized-record
 * guarantee as the write path. The old body spread `...value` whole —
 * unknown extras and the id/model string fields (turnId, sessionId,
 * ownerKey, googleSub, jobId, selectedModel, preferredProvider,
 * coderEngine, origin, stickyKeyId) re-entered RAM uncapped, so a
 * legacy/hand-grown/corrupt checkpoint or an older-build cloud doc
 * defeated the budget. Now extras go through boundedExtras, every
 * string field gets the same cap sanitizeRecordForDisk applies, and
 * a TERMINAL record is budget-enforced before it is returned (a
 * running record keeps the wider live caps so a resume loses
 * nothing, exactly like saveTurnCheckpoint). */
export function normalizePersistedTurnRecord(value: unknown): PersistedTurnRecord | null {
  if (!isRecord(value)) return null;
  if (typeof value.turnId !== 'string' || !value.turnId) return null;
  if (typeof value.sessionId !== 'string' || !value.sessionId) return null;
  const statuses: TurnStatus[] = ['running', 'done', 'exhausted', 'error', 'cancelled'];
  if (typeof value.status !== 'string' || !statuses.includes(value.status as TurnStatus)) return null;
  const strArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
  // H5: id/model fields get the same plain caps as sanitizeRecordForDisk.
  const optStr = (v: unknown, maxLen: number): string | undefined => capPlainOptional(v, maxLen);
  // RAM S09: the checkpoint goes through the same capped sanitizer as
  // the write path (list entry lengths, tail/tool-call counts, bounded
  // extras) so a legacy/hand-grown checkpoint cannot re-enter RAM whole.
  const checkpoint = isRecord(value.checkpoint)
    ? sanitizeCheckpoint(value.checkpoint as unknown as TurnCheckpointSnapshot)
    : undefined;
  const normalized = {
    ...boundedExtras(value, RECORD_KEYS),
    turnId: capPlain(value.turnId, 200),
    sessionId: capPlain(value.sessionId, 512),
    ownerKey: capPlain(value.ownerKey, 512) || 'legacy',
    mode: capPlain(value.mode, 64) || 'general',
    prompt: str(value.prompt).slice(0, 8000),
    status: value.status as TurnStatus,
    startedAt: num(value.startedAt),
    updatedAt: num(value.updatedAt),
    actionSteps: Array.isArray(value.actionSteps)
      ? value.actionSteps.filter(isRecord).slice(-MAX_ACTION_STEPS).map(sanitizeStep)
      : [],
    activityLogs: strArray(value.activityLogs).slice(-MAX_ACTIVITY_LOGS).map((l) => l.slice(0, 1000)),
    actionLog: typeof value.actionLog === 'string' ? value.actionLog.slice(0, 1000) : null,
    modifiedFiles: capStringList(value.modifiedFiles, 200, 'first'),
    committedText: str(value.committedText).slice(0, 40000),
    teamStatuses: sanitizeTeamStatuses(value.teamStatuses),
    pendingQuestion: sanitizePendingQuestion(value.pendingQuestion),
    failedApis: Array.isArray(value.failedApis)
      ? value.failedApis.filter(isRecord).slice(-50).map(sanitizeFailedApi)
      : [],
    doneFiles: capStringList(value.doneFiles, 200, 'first'),
    pendingFiles: capStringList(value.pendingFiles, 200, 'first'),
    failedFiles: capStringList(value.failedFiles, 200, 'first'),
    finalError: scrubOptionalText(value.finalError, 2000),
    terminalEvent: sanitizeTerminalEvent(isRecord(value.terminalEvent) ? value.terminalEvent : undefined),
    // Optional typed fields: wrong types read as absent, never cast.
    googleSub:
      typeof value.googleSub === 'string'
        ? value.googleSub.slice(0, 200)
        : value.googleSub === null
          ? null
          : undefined,
    jobId: optStr(value.jobId, 200),
    selectedModel: optStr(value.selectedModel, 200),
    preferredProvider: optStr(value.preferredProvider, 64),
    developerPersona: scrubOptionalText(value.developerPersona, MAX_PERSONA_CHARS),
    customSystemInstruction: scrubOptionalText(value.customSystemInstruction, MAX_PERSONA_CHARS),
    outputFormat: value.outputFormat === 'auto' || value.outputFormat === 'markdown' || value.outputFormat === 'json' ? value.outputFormat : undefined,
    multiAgent: typeof value.multiAgent === 'boolean' ? value.multiAgent : undefined,
    coderEngine: optStr(value.coderEngine, 64),
    origin: optStr(value.origin, 64),
    preferOnlyCustomKeys: typeof value.preferOnlyCustomKeys === 'boolean' ? value.preferOnlyCustomKeys : undefined,
    freeTier: typeof value.freeTier === 'boolean' ? value.freeTier : undefined,
    useFreeLanes: typeof value.useFreeLanes === 'boolean' ? value.useFreeLanes : undefined,
    preferredFreeLane: typeof value.preferredFreeLane === 'string' ? value.preferredFreeLane.slice(0, 32) : undefined,
    queuedCheckpoint: typeof value.queuedCheckpoint === 'boolean' ? value.queuedCheckpoint : undefined,
    stickyKeyId:
      typeof value.stickyKeyId === 'string'
        ? value.stickyKeyId.slice(0, 200)
        : value.stickyKeyId === null
          ? null
          : undefined,
    finishedAt: typeof value.finishedAt === 'number' && Number.isFinite(value.finishedAt) ? value.finishedAt : undefined,
    latestImageUrl: capPlainOptional(value.latestImageUrl, MAX_URL_CHARS),
    imageUrls: capStringList(value.imageUrls, 12, 'last', MAX_URL_CHARS).map((u) => scrubKeyMaterial(u)),
    previewUrl: capPlainOptional(value.previewUrl, MAX_URL_CHARS),
    keyInfo: isRecord(value.keyInfo)
      ? (boundedUnknown(value.keyInfo, { nodes: 256 }, 256) as Record<string, unknown>)
      : undefined,
    usage: value.usage === undefined ? undefined : boundedUnknown(value.usage, { nodes: 256 }, 256),
    isAuthError: typeof value.isAuthError === 'boolean' ? value.isAuthError : undefined,
    isExhausted: typeof value.isExhausted === 'boolean' ? value.isExhausted : undefined,
    checkpoint,
  } as PersistedTurnRecord;
  // H5: a loaded TERMINAL record obeys the 256 KB budget before it is
  // retained/replayed; running records keep the live caps (resume).
  return normalized.status === 'running'
    ? normalized
    : enforceFinalizedRecordBudget(normalized);
}

function sanitizeRecordForDisk(record: PersistedTurnRecord): PersistedTurnRecord {
  // Slice-01 L3: every array field defaults to [] — loadTurnCheckpoint
  // validates only turnId/sessionId and casts the rest, so a checkpoint
  // whose JSON lacks an array (hand-written, corrupt, or pre-dating a
  // field) used to make this throw synchronously, before
  // saveTurnCheckpoint's .catch, breaking markTurnCheckpointInterrupted
  // / interruptStaleRunningCheckpoint (500 on the stream route) and
  // leaving the record 'running' on disk at every boot.
  //
  // RAM S09 (R09 §2.2): the old body spread `...record` and capped only
  // named fields, so developerPersona/customSystemInstruction (verbatim
  // from the 2 MB request body), latestImageUrl/previewUrl, teamStatuses,
  // keyInfo/usage, file-entry lengths, step id fields and every unknown
  // extra rode through whole — the 256 KB finalized budget was
  // best-effort. Now every known field is capped explicitly and unknown
  // extras are node/string-bounded (boundedExtras); known fields win.
  const source = (isRecord(record) ? record : {}) as unknown as Record<string, unknown>;
  return {
    ...boundedExtras(source, RECORD_KEYS),
    turnId: capPlain(record.turnId, 200),
    sessionId: capPlain(record.sessionId, 512),
    ownerKey: capPlain(record.ownerKey, 512) || 'legacy',
    googleSub:
      typeof record.googleSub === 'string'
        ? record.googleSub.slice(0, 200)
        : record.googleSub === null
          ? null
          : undefined,
    jobId: capPlainOptional(record.jobId, 200),
    mode: capPlain(record.mode, 64) || 'general',
    prompt: scrubText(record.prompt, 8000),
    selectedModel: capPlainOptional(record.selectedModel, 200),
    preferredProvider: capPlainOptional(record.preferredProvider, 64),
    developerPersona: scrubOptionalText(record.developerPersona, MAX_PERSONA_CHARS),
    customSystemInstruction: scrubOptionalText(record.customSystemInstruction, MAX_PERSONA_CHARS),
    outputFormat:
      record.outputFormat === 'auto' || record.outputFormat === 'markdown' || record.outputFormat === 'json'
        ? record.outputFormat
        : undefined,
    multiAgent: typeof record.multiAgent === 'boolean' ? record.multiAgent : undefined,
    coderEngine: capPlainOptional(record.coderEngine, 64),
    origin: capPlainOptional(record.origin, 64),
    preferOnlyCustomKeys:
      typeof record.preferOnlyCustomKeys === 'boolean' ? record.preferOnlyCustomKeys : undefined,
    freeTier: typeof record.freeTier === 'boolean' ? record.freeTier : undefined,
    useFreeLanes: typeof record.useFreeLanes === 'boolean' ? record.useFreeLanes : undefined,
    preferredFreeLane: capPlainOptional(record.preferredFreeLane ?? undefined, 32),
    queuedCheckpoint: typeof record.queuedCheckpoint === 'boolean' ? record.queuedCheckpoint : undefined,
    stickyKeyId:
      typeof record.stickyKeyId === 'string'
        ? record.stickyKeyId.slice(0, 200)
        : record.stickyKeyId === null
          ? null
          : undefined,
    status: record.status,
    startedAt: finiteNumber(record.startedAt) ?? 0,
    updatedAt: finiteNumber(record.updatedAt) ?? 0,
    finishedAt: finiteNumber(record.finishedAt),
    actionSteps: (Array.isArray(record.actionSteps) ? record.actionSteps : [])
      .filter(isRecord)
      .slice(-MAX_ACTION_STEPS)
      .map(sanitizeStep),
    activityLogs: (Array.isArray(record.activityLogs) ? record.activityLogs : [])
      .slice(-MAX_ACTIVITY_LOGS)
      .map((l) => scrubText(l, 1000)),
    actionLog: record.actionLog ? scrubText(record.actionLog, 1000) : null,
    modifiedFiles: capStringList(record.modifiedFiles, 200, 'first'),
    committedText: scrubText(record.committedText, 40000),
    latestImageUrl: capPlainOptional(record.latestImageUrl, MAX_URL_CHARS),
    imageUrls: capStringList(record.imageUrls, 12, 'last', MAX_URL_CHARS).map((u) => scrubKeyMaterial(u)),
    previewUrl: capPlainOptional(record.previewUrl, MAX_URL_CHARS),
    keyInfo: isRecord(record.keyInfo)
      ? (boundedUnknown(record.keyInfo, { nodes: 256 }, 256) as Record<string, unknown>)
      : undefined,
    teamStatuses: sanitizeTeamStatuses(record.teamStatuses),
    pendingQuestion: sanitizePendingQuestion(record.pendingQuestion),
    usage: record.usage === undefined ? undefined : boundedUnknown(record.usage, { nodes: 256 }, 256),
    failedApis: (Array.isArray(record.failedApis) ? record.failedApis : [])
      .filter(isRecord)
      .slice(-50)
      .map(sanitizeFailedApi),
    doneFiles: capStringList(record.doneFiles, 200, 'first'),
    pendingFiles: capStringList(record.pendingFiles, 200, 'first'),
    failedFiles: capStringList(record.failedFiles, 200, 'first'),
    finalError: scrubOptionalText(record.finalError, 2000),
    isAuthError: typeof record.isAuthError === 'boolean' ? record.isAuthError : undefined,
    isExhausted: typeof record.isExhausted === 'boolean' ? record.isExhausted : undefined,
    terminalEvent: sanitizeTerminalEvent(record.terminalEvent),
    checkpoint: sanitizeCheckpoint(record.checkpoint),
  } as PersistedTurnRecord;
}

function recordByteSize(record: PersistedTurnRecord): number {
  return Buffer.byteLength(JSON.stringify(record), 'utf8');
}

/**
 * S4 (2026-12-10, memory-fix round, research R2 §3.1) + RAM S09
 * (R09 §2.2): enforce the per-record byte budget on a sanitized
 * TERMINAL record before it is retained in recentFinalizedBySession
 * (and written to disk/cloud). S09 makes the 256 KB cap a GUARANTEE,
 * not best-effort: sanitizeRecordForDisk now caps every field, and the
 * stages below can shrink everything except identity + the terminal
 * event type. Trim order — display/metadata first, resume-critical
 * fields (prompt, checkpoint, terminal event, newest steps) last:
 *   0. only the last MAX_FINALIZED_ACTION_STEPS steps are kept;
 *   1. developerPersona, then customSystemInstruction, then
 *      latestImageUrl/previewUrl are truncated;
 *   2. teamStatuses lose detail/count, keyInfo and usage are dropped,
 *      file-list entry lengths shrink;
 *   3. oldest steps drop to MIN_FINALIZED_ACTION_STEPS, activity logs
 *      drop, committedText/terminal fullText halve, oldest OpenAI tail
 *      messages drop (newest tail = latest tool results, kept longest);
 *   4. unknown extras, checkpoint tail/tool-results, failedApis,
 *      pendingQuestion go; compileVerdict keeps ok/atMs (brief shrinks);
 *      prompt/persona/URLs shrink further; step detail/details shrink —
 *      but step `output` is still untouched;
 *   5. oldest steps drop below the floor, newest survives WITH its
 *      output (bg-resume compile-output lesson: a re-attach/resume
 *      reads the compile step's output — TS2322 text / "Build
 *      succeeded" — to report a real verdict);
 *   6. FINAL step: per-step `output` is dropped;
 *   7. ultimate strip to identity + terminal + newest step skeleton,
 *      so the return value is always <= MAX_FINALIZED_RECORD_BYTES.
 * The terminal event itself is never dropped. Mutates and returns the
 * passed (already sanitized, freshly built) record; idempotent on an
 * already-budgeted record.
 */
function enforceFinalizedRecordBudget(record: PersistedTurnRecord): PersistedTurnRecord {
  const over = (): boolean => recordByteSize(record) > MAX_FINALIZED_RECORD_BYTES;
  const capOptional = (
    field: 'developerPersona' | 'customSystemInstruction' | 'latestImageUrl' | 'previewUrl',
    maxChars: number,
  ): void => {
    const value = record[field];
    if (typeof value === 'string' && value.length > maxChars) {
      record[field] = value.slice(0, maxChars);
    }
  };

  if (record.actionSteps.length > MAX_FINALIZED_ACTION_STEPS) {
    record.actionSteps = record.actionSteps.slice(-MAX_FINALIZED_ACTION_STEPS);
  }
  if (!over()) return record;

  // Stage 1+2: metadata/display fields, in order, before anything a
  // resume or re-attach needs.
  capOptional('developerPersona', 1000);
  if (!over()) return record;
  capOptional('customSystemInstruction', 1000);
  if (!over()) return record;
  capOptional('latestImageUrl', 512);
  capOptional('previewUrl', 512);
  if (!over()) return record;
  record.teamStatuses = record.teamStatuses
    .slice(-8)
    .map((t) => ({ agent: t.agent, status: t.status }));
  if (!over()) return record;
  delete record.keyInfo;
  if (!over()) return record;
  delete record.usage;
  if (!over()) return record;
  record.modifiedFiles = capStringList(record.modifiedFiles, 200, 'first', 256);
  record.doneFiles = capStringList(record.doneFiles, 200, 'first', 256);
  record.pendingFiles = capStringList(record.pendingFiles, 200, 'first', 256);
  record.failedFiles = capStringList(record.failedFiles, 200, 'first', 256);
  if (!over()) return record;

  // Stage 3: oldest-first history trims (the original S4 order).
  while (record.actionSteps.length > MIN_FINALIZED_ACTION_STEPS && over()) {
    record.actionSteps.splice(0, Math.min(10, record.actionSteps.length - MIN_FINALIZED_ACTION_STEPS));
  }
  if (!over()) return record;
  while (record.activityLogs.length > 0 && over()) {
    record.activityLogs.splice(0, Math.min(20, record.activityLogs.length));
  }
  if (!over()) return record;
  for (let i = 0; i < 24 && over(); i++) {
    if (record.committedText.length > 1024) {
      record.committedText = record.committedText.slice(0, Math.ceil(record.committedText.length / 2));
      continue;
    }
    const te = record.terminalEvent;
    if (te && typeof te.fullText === 'string' && te.fullText.length > 1024) {
      te.fullText = te.fullText.slice(0, Math.ceil(te.fullText.length / 2));
      continue;
    }
    if (record.checkpoint?.openAiTailMessages?.length) {
      // Drop the OLDEST tail messages; the newest carry the latest
      // tool results a resume continues from.
      record.checkpoint.openAiTailMessages = record.checkpoint.openAiTailMessages.slice(4);
      continue;
    }
    break;
  }
  if (!over()) return record;

  // Stage 4: deeper trims — still not step output, still not the
  // resume-critical checkpoint scalars/verdict.
  const stripExtras = (obj: Record<string, unknown>, known: ReadonlySet<string>): void => {
    for (const key of Object.keys(obj)) {
      if (!known.has(key)) delete obj[key];
    }
  };
  stripExtras(record as unknown as Record<string, unknown>, RECORD_KEYS);
  if (record.checkpoint) {
    stripExtras(record.checkpoint as unknown as Record<string, unknown>, CHECKPOINT_KEYS);
    delete record.checkpoint.openAiTailMessages;
    delete record.checkpoint.geminiLastToolResults;
    if (record.checkpoint.compileVerdict) {
      record.checkpoint.compileVerdict = {
        ...record.checkpoint.compileVerdict,
        brief: record.checkpoint.compileVerdict.brief.slice(0, 256),
      };
    }
    record.checkpoint.mutatedFiles = capStringList(record.checkpoint.mutatedFiles, 100, 'last', 256);
    record.checkpoint.skillsRead = capStringList(record.checkpoint.skillsRead, 100, 'last', 256);
  }
  if (record.terminalEvent) {
    stripExtras(record.terminalEvent, new Set(['type', 'error', 'fullText']));
  }
  for (const s of record.actionSteps) {
    stripExtras(s as unknown as Record<string, unknown>, STEP_KEYS);
  }
  record.failedApis = [];
  record.pendingQuestion = null;
  record.actionLog = null;
  record.activityLogs = [];
  record.teamStatuses = [];
  delete record.developerPersona;
  delete record.customSystemInstruction;
  delete record.latestImageUrl;
  delete record.previewUrl;
  if (record.committedText.length > 1024) record.committedText = record.committedText.slice(0, 1024);
  const te4 = record.terminalEvent;
  if (te4 && typeof te4.fullText === 'string' && te4.fullText.length > 1024) {
    te4.fullText = te4.fullText.slice(0, 1024);
  }
  if (record.prompt.length > 2000) record.prompt = record.prompt.slice(0, 2000);
  record.modifiedFiles = capStringList(record.modifiedFiles, 50, 'first', 128);
  record.doneFiles = capStringList(record.doneFiles, 50, 'first', 128);
  record.pendingFiles = capStringList(record.pendingFiles, 50, 'first', 128);
  record.failedFiles = capStringList(record.failedFiles, 50, 'first', 128);
  for (const s of record.actionSteps) {
    if (s.detail && s.detail.length > 256) s.detail = s.detail.slice(0, 256);
    if (s.details && s.details.length > 256) s.details = s.details.slice(0, 256);
    if (s.label.length > 128) s.label = s.label.slice(0, 128);
  }
  if (!over()) return record;

  // Stage 5: steps below the floor go before any surviving step loses
  // its output — the newest (compile) step keeps its output longest.
  while (record.actionSteps.length > 1 && over()) {
    record.actionSteps.splice(0, 1);
  }
  if (!over()) return record;

  // Stage 6 (final trim): step output goes only now.
  for (const s of record.actionSteps) {
    delete s.output;
    delete s.detail;
    delete s.details;
  }
  if (!over()) return record;

  // Stage 7: ultimate strip. Identity, status, terminal event and the
  // newest step skeleton survive; the result is a few KB, so the
  // budget holds unconditionally.
  delete record.checkpoint;
  record.committedText = record.committedText.slice(0, 1024);
  record.prompt = record.prompt.slice(0, 1000);
  if (record.finalError) record.finalError = record.finalError.slice(0, 500);
  if (record.terminalEvent) {
    const te = record.terminalEvent;
    record.terminalEvent = {
      type: typeof te.type === 'string' ? te.type.slice(0, 64) : 'done',
      ...(typeof te.error === 'string' ? { error: te.error.slice(0, 500) } : {}),
      ...(typeof te.fullText === 'string' ? { fullText: te.fullText.slice(0, 1024) } : {}),
    };
  }
  record.actionSteps = record.actionSteps.slice(-1).map((s) => ({
    id: s.id.slice(0, 200),
    kind: s.kind.slice(0, 64),
    label: s.label.slice(0, 128),
    status: s.status,
    timestamp: s.timestamp,
  }));
  record.modifiedFiles = capStringList(record.modifiedFiles, 20, 'first', 128);
  record.doneFiles = capStringList(record.doneFiles, 20, 'first', 128);
  record.pendingFiles = [];
  record.failedFiles = capStringList(record.failedFiles, 20, 'first', 128);
  stripExtras(record as unknown as Record<string, unknown>, RECORD_KEYS);
  return record;
}

function enqueueDiskWrite(safeId: string, fn: () => Promise<void>): Promise<void> {
  const prev = writeQueues.get(safeId) ?? Promise.resolve();
  const next = prev.then(fn, fn).finally(() => {
    if (writeQueues.get(safeId) === next) {
      writeQueues.delete(safeId);
    }
  });
  writeQueues.set(safeId, next);
  return next;
}

/** Atomic disk write of one already-sanitized record (tmp + rename).
 * The disk half of saveTurnCheckpoint, and the cache refresh when a
 * load finds the cloud record newer. Never triggers a cloud write. */
async function writeTurnCheckpointToDisk(
  safeSession: string,
  sanitized: PersistedTurnRecord,
): Promise<void> {
  const target = resolveCheckpointPathForKey(safeSession);
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true });
  await atomicWriteFile(target, JSON.stringify(sanitized)); // C20-M12
}

export async function saveTurnCheckpoint(
  record: PersistedTurnRecord,
  options?: { awaitCloudSave?: boolean },
): Promise<void> {
  // C20-H2: a deleted chat's in-flight turn must not rewrite its
  // checkpoint (resurrection).
  if (isSessionTombstoned(record.sessionId)) return;
  const safeSession = sanitizeCheckpointSessionId(record.sessionId);
  const clean = sanitizeRecordForDisk({
    ...record,
    updatedAt: Date.now(),
  });
  // RAM S09: a TERMINAL record is budget-enforced on every save path
  // (finalize, mark-interrupted, boot prune), not only at finalize —
  // otherwise the interrupted copy on disk/cloud could exceed 256 KB
  // while the retained copy obeyed it. Running records keep the wider
  // live caps so a mid-turn resume loses nothing.
  const sanitized =
    clean.status === 'running' ? clean : enforceFinalizedRecordBudget(clean);
  await enqueueDiskWrite(safeSession, async () => {
    await writeTurnCheckpointToDisk(safeSession, sanitized);
  }).catch((err) => {
    console.warn(`[turnState] Failed to persist checkpoint for ${safeSession}:`, err);
  });
  // Durable mirror: the same sanitized record, same updatedAt stamp,
  // written to the Firestore store when one is installed. Best-effort
  // and per-session ordered — a failed cloud write leaves the disk
  // cache as the fallback, and the next load adopts the newer disk
  // record back up to the cloud.
  const store = durableTurnStore;
  if (store) {
    const cloudSave = enqueueCloudSave(safeSession, () => store.save(record.sessionId, sanitized, sanitized.updatedAt)).catch(() => {
      // Swallowed: the disk cache still holds the snapshot.
    });
    // R2-P3-S01-L2: finalize passes awaitCloudSave:false — the disk
    // write above is already durable, and a slow/hung Firestore write
    // must not delay turn settlement (detached-job status, flag
    // clearing). The per-session queue still orders the cloud write
    // against every other save for the session.
    if (options?.awaitCloudSave !== false) await cloudSave;
  }
}

/** AUDIT3 H5: hard cap on a checkpoint file read. A finalized record
 * is <=256 KB; a running record keeps the wider live caps (250 steps,
 * 16-message OpenAI tail, file lists) and legitimately reaches a few
 * MB, so the cap sits well above that — its job is only to stop a
 * legacy/hand-grown/corrupt file from being read and parsed whole
 * into RAM. Over-cap reads as absent (the cloud copy / a fresh turn
 * stands), never as a truncated parse. */
export const MAX_CHECKPOINT_FILE_BYTES = 8 * 1024 * 1024;

/** Read a checkpoint file with the size cap enforced BEFORE and
 * DURING the read (stat first, then a bounded read of cap+1 bytes so
 * growth between stat and read cannot allocate past the cap).
 * Returns null when missing, over-cap, or unreadable. */
async function readCheckpointRaw(target: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(target, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_CHECKPOINT_FILE_BYTES) return null;
    // +1 byte so growth past the stat size is detected, not truncated
    // silently (checkpoint writes are atomic renames, so a size change
    // mid-read means a foreign writer — fail closed on parse).
    const buf = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > MAX_CHECKPOINT_FILE_BYTES) return null;
    return buf.toString('utf-8', 0, total);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readCheckpointFile(target: string, sessionId: string): Promise<PersistedTurnRecord | null> {
  try {
    const raw = await readCheckpointRaw(target);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    // R2-P2-S01-L2: full normalisation, not a cast. R2-P2-S01-M7: the
    // record must belong to THIS session — a pre-fix colliding file
    // (another session's record under this name) reads as absent.
    const record = normalizePersistedTurnRecord(parsed);
    return record && record.sessionId === sessionId ? record : null;
  } catch {
    return null;
  }
}

async function loadTurnCheckpointFromDisk(sessionId: string): Promise<PersistedTurnRecord | null> {
  if (!sessionId) return null;
  const primary = await readCheckpointFile(resolveCheckpointPath(sessionId), sessionId);
  if (primary) return primary;
  // R2-P2-S01-M7 dual-read: checkpoints written under the legacy lossy
  // key stay readable (only when the record is this session's own).
  const legacyKey = legacySanitizeCheckpointSessionId(sessionId);
  if (legacyKey !== sanitizeCheckpointSessionId(sessionId)) {
    return readCheckpointFile(resolveCheckpointPathForKey(legacyKey), sessionId);
  }
  return null;
}

/**
 * Load a turn record: the durable store is the authority when one is
 * installed, the disk file the local cache. Cloud wins on a tie (a
 * normal save writes disk and cloud with one stamp, so a tie is the
 * in-sync case); a strictly newer disk record is adopted UP to the
 * cloud. With no store installed this is exactly the old disk-only
 * load. Never throws.
 */
export async function loadTurnCheckpoint(sessionId: string): Promise<PersistedTurnRecord | null> {
  if (!sessionId) return null;
  const disk = await loadTurnCheckpointFromDisk(sessionId);
  const store = durableTurnStore;
  if (!store) return disk;
  let cloud: { updatedAtMs: number; data: PersistedTurnRecord } | null = null;
  try {
    cloud = await store.load(sessionId);
    if (cloud && cloud.data.sessionId !== sessionId) cloud = null;
    if (!cloud) {
      // R2-P2-S01-M7 dual-read of the legacy cloud doc name.
      const legacyKey = legacySanitizeCheckpointSessionId(sessionId);
      if (legacyKey !== sanitizeCheckpointSessionId(sessionId)) {
        const legacy = await store.load(legacyKey);
        if (legacy && legacy.data.sessionId === sessionId) cloud = legacy;
      }
    }
  } catch {
    cloud = null;
  }
  // AUDIT3 H5: a cloud doc is untrusted size-wise (older build,
  // hand-grown) — run it through the same normalise/sanitise/budget
  // path as a disk record instead of returning cloud.data whole.
  // A doc that fails normalisation reads as absent; disk stands.
  if (cloud) {
    const normalized = normalizePersistedTurnRecord(cloud.data);
    cloud =
      normalized && normalized.sessionId === sessionId
        ? { updatedAtMs: cloud.updatedAtMs, data: normalized }
        : null;
  }
  if (!cloud) return disk;
  const diskMs = disk ? recordLastAliveMs(disk) : Number.NEGATIVE_INFINITY;
  if (disk === null || cloud.updatedAtMs >= diskMs) {
    // Refresh the disk cache so a later cloud outage still serves
    // this record — a plain disk write, never a cloud write.
    if (disk === null || cloud.updatedAtMs > diskMs) {
      const safeSession = sanitizeCheckpointSessionId(sessionId);
      await enqueueDiskWrite(safeSession, () =>
        writeTurnCheckpointToDisk(safeSession, sanitizeRecordForDisk(cloud.data)),
      ).catch(() => {});
    }
    return cloud.data;
  }
  // Disk strictly newer: a cloud write failed earlier. Adopt it up.
  const safeSession = sanitizeCheckpointSessionId(sessionId);
  const diskRecord = disk;
  void enqueueCloudSave(
    safeSession,
    () => store.save(sessionId, sanitizeRecordForDisk(diskRecord), diskRecord.updatedAt),
  ).catch(() => {});
  return disk;
}

/**
 * Boot-resume staleness bound (2026-12-06): `resumeInterruptedChatTurns`
 * re-drives persisted `'running'` checkpoints headlessly at boot.
 * Without a bound, a restart re-runs arbitrarily old interrupted turns —
 * unrequested autonomous work spending the user's keys (most likely
 * mechanism behind the 2026-12-06 ~04:17 resume of the old Shaadi
 * Mubarak checkpoint, session_72167ec6b6594a53b0847fa2069c5a69).
 * Only checkpoints updated within this window are auto-resumed; older
 * ones are marked interrupted (status `'error'`, see
 * `markStaleInterruptedCheckpoint`) and left on disk for explicit
 * user resume. Overridable via NEXUS_RESUME_STALENESS_MS (milliseconds).
 *
 * A turn interrupted overnight — server restart / Render redeploy while
 * the user sleeps — must still resume in the morning, so the bound is a
 * full day, not an hour. The identity TTL (30 days,
 * GOOGLE_IDENTITY_TTL_MS) is a different, much looser bound — this one
 * is about the TURN being fresh enough to resume unattended.
 */
export const RESUME_STALENESS_MS: number = (() => {
  const fromEnv = Number(process.env.NEXUS_RESUME_STALENESS_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 24 * 60 * 60 * 1000;
})();


/** Age of a checkpoint in ms, measured from its last update (`updatedAt`, falling back to `startedAt`). */
export function checkpointAgeMs(
  record: Pick<PersistedTurnRecord, 'updatedAt' | 'startedAt'>,
  now = Date.now(),
): number {
  const last = typeof record.updatedAt === 'number' && record.updatedAt > 0
    ? record.updatedAt
    : record.startedAt;
  return now - last;
}

/** Human-readable age, e.g. `25.0h` or `3.2d`, for boot logs and the stale note. */
export function formatCheckpointAgeMs(ageMs: number): string {
  // Slice-01 L3 companion: a non-finite age (both timestamps missing)
  // used to render as "NaNh" in the stale note.
  if (!Number.isFinite(ageMs)) return 'unknown';
  if (ageMs >= 2 * 24 * 60 * 60 * 1000) return `${(ageMs / (24 * 60 * 60 * 1000)).toFixed(1)}d`;
  return `${(ageMs / (60 * 60 * 1000)).toFixed(1)}h`;
}

/** True when a checkpoint is older than the boot-resume bound and must NOT be auto-resumed.
 * A non-finite age (both timestamps missing/non-numeric) reads as stale — fail closed,
 * matching the lister's own fail-closed handling below (re-audit follow-up B2). */
export function isCheckpointStaleForResume(
  record: Pick<PersistedTurnRecord, 'updatedAt' | 'startedAt'>,
  now = Date.now(),
): boolean {
  const age = checkpointAgeMs(record, now);
  return !Number.isFinite(age) || age > RESUME_STALENESS_MS;
}

/**
 * Mark a stale interrupted checkpoint as interrupted-with-error so no
 * later boot re-drives it headlessly. The record stays on disk with its
 * prompt, files and snapshot intact, and status `'error'` is still
 * accepted by the explicit-resume path (`handleOrchestratedChat` treats
 * `'error'` checkpoints as resumable), so the user can still resume it
 * explicitly with "Continue".
 */
export async function markStaleInterruptedCheckpoint(
  record: PersistedTurnRecord,
  now = Date.now(),
): Promise<void> {
  const ageMs = checkpointAgeMs(record, now);
  const ageText = formatCheckpointAgeMs(ageMs);
  const boundText = formatCheckpointAgeMs(RESUME_STALENESS_MS);
  const note =
    `Skipped as stale at boot: this interrupted turn was last updated ${ageText} ago, ` +
    `older than the ${boundText} boot-resume bound, so it was not auto-resumed. ` +
    `Resume it explicitly (e.g. "Continue") to pick it up again.`;
  await markInterruptedCheckpoint(record, note, now);
}

/**
 * Mark an interrupted checkpoint as interrupted-with-error so no later
 * boot re-drives it headlessly (R2-P2-S17-H1: also used when the
 * checkpoint's background job is already cancelled/finished — the
 * explicit stop must win over boot resume). The record stays on disk
 * with prompt/files/snapshot intact for explicit user resume.
 */
export async function markInterruptedCheckpoint(
  record: PersistedTurnRecord,
  note: string,
  now = Date.now(),
): Promise<void> {
  await saveTurnCheckpoint({
    ...record,
    updatedAt: now,
    status: 'error',
    finalError: note,
    finishedAt: now,
    activityLogs: [...(record.activityLogs ?? []), note],
  });
}

async function listInterruptedTurnCheckpointsFromDisk(maxAgeMs: number): Promise<PersistedTurnRecord[]> {
  const dir = getCheckpointsDir();
  try {
    const files = await fs.readdir(dir);
    const results: PersistedTurnRecord[] = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const target = path.resolve(dir, file);
      const baseWithSep = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
      if (!target.startsWith(baseWithSep)) continue;
      try {
        // H5: same capped read as the single-session loader — the
        // boot lister must not slurp a hand-grown file whole either.
        const raw = await readCheckpointRaw(target);
        if (raw === null) continue;
        const parsed: unknown = JSON.parse(raw);
        // R2-P2-S01-L2: normalise before any field is trusted.
        const normalized = normalizePersistedTurnRecord(parsed);
        if (normalized && normalized.status === 'running' && isRecord(parsed)) {
          // Staleness bound (Fix 4): a 'running' checkpoint older
          // than maxAgeMs is never returned for automatic resume.
          // Age is measured from updatedAt — refreshed on every
          // checkpoint save, so it is when the turn was last alive —
          // falling back to startedAt for checkpoints written before
          // updatedAt existed. A missing or non-finite timestamp
          // reads as infinitely old (fail closed: excluded, never
          // re-driven headlessly).
          const updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : NaN;
          const startedAt = typeof parsed.startedAt === 'number' ? parsed.startedAt : NaN;
          const lastAliveMs = Number.isFinite(updatedAt) ? updatedAt : startedAt;
          if (!Number.isFinite(lastAliveMs) || Date.now() - lastAliveMs > maxAgeMs) continue;
          results.push(normalized);
        }
      } catch {
        // Ignore corrupted individual files
      }
    }
    return results.sort((a, b) => a.startedAt - b.startedAt);
  } catch {
    return [];
  }
}

/**
 * Interrupted (`running`) checkpoints for boot resume — disk AND the
 * durable store merged by session, newer record winning (cloud on a
 * tie). Without the cloud half a redeploy wipes the only resume
 * record, so boot resume could never fire after a deploy; with it, a
 * turn interrupted by a restart/redeploy is visible to
 * resumeInterruptedChatTurns exactly as if the disk had survived.
 * The staleness bound applies to both halves identically.
 */
export async function listInterruptedTurnCheckpoints(maxAgeMs: number = RESUME_STALENESS_MS): Promise<PersistedTurnRecord[]> {
  const disk = await listInterruptedTurnCheckpointsFromDisk(maxAgeMs);
  const store = durableTurnStore;
  if (!store) return disk;
  let cloud: Array<{ sessionId: string; updatedAtMs: number; data: PersistedTurnRecord }> = [];
  try {
    cloud = await store.list();
  } catch {
    cloud = [];
  }
  if (cloud.length === 0) return disk;
  const bySession = new Map<string, PersistedTurnRecord>();
  for (const rec of disk) {
    bySession.set(sanitizeCheckpointSessionId(rec.sessionId), rec);
  }
  for (const entry of cloud) {
    // H5: cloud entries get the same normalise/caps as disk records
    // before they are retained for boot resume.
    const data = entry.data ? normalizePersistedTurnRecord(entry.data) : null;
    if (!data || data.status !== 'running') continue;
    const lastAliveMs = recordLastAliveMs(data);
    if (!Number.isFinite(lastAliveMs) || Date.now() - lastAliveMs > maxAgeMs) continue;
    const key = sanitizeCheckpointSessionId(data.sessionId);
    const prev = bySession.get(key);
    if (!prev || entry.updatedAtMs >= recordLastAliveMs(prev)) {
      bySession.set(key, data);
    }
  }
  return [...bySession.values()].sort((a, b) => a.startedAt - b.startedAt);
}

/**
 * Mark a `running` checkpoint with no live turn as interrupted (plan §5
 * step 3). The turn's process died (restart / OOM / SIGKILL) without
 * finalizing, so the checkpoint would otherwise replay forever as
 * "running" with no terminal event. The record keeps its files, steps
 * and logs — only the status changes — so a later resume (job worker or
 * a follow-up prompt loading the checkpoint, which accepts 'error'
 * checkpoints) still sees the prior work.
 */
export async function markTurnCheckpointInterrupted(
  record: PersistedTurnRecord,
): Promise<PersistedTurnRecord> {
  const now = Date.now();
  const updated: PersistedTurnRecord = {
    ...record,
    status: 'error',
    finalError: INTERRUPTED_TURN_ERROR,
    terminalEvent: { type: 'error', error: INTERRUPTED_TURN_ERROR },
    finishedAt: now,
    updatedAt: now,
  };
  const safeSession = sanitizeCheckpointSessionId(record.sessionId);
  // S4 + RAM S09: the interrupted record is terminal too, so the same
  // byte budget applies to the retained, persisted AND returned copy
  // (the caller serves the return value as the snapshot).
  const budgeted = enforceFinalizedRecordBudget(sanitizeRecordForDisk(updated));
  recentFinalizedBySession.set(safeSession, budgeted);
  if (recentFinalizedBySession.size > MAX_RECENT_TURNS) {
    const oldest = recentFinalizedBySession.keys().next().value;
    if (oldest !== undefined) recentFinalizedBySession.delete(oldest);
  }
  await saveTurnCheckpoint(budgeted);
  return budgeted;
}

/**
 * Serve-time guard for the /turns and /turns/:id/stream routes: a
 * persisted `running` record with no active turn and no resume in flight
 * is a dead turn — mark it interrupted so the client gets a terminal
 * error event (rendered by its settled branch) instead of a bare stream
 * close with no done event. Returns the record unchanged when the turn
 * is live, already settled, or about to be resumed.
 */
export async function interruptStaleRunningCheckpoint(
  record: PersistedTurnRecord,
): Promise<PersistedTurnRecord> {
  if (record.status !== 'running') return record;
  if (getActiveTurnForSession(record.sessionId)) return record;
  if (isSessionResumePending(record.sessionId)) return record;
  return markTurnCheckpointInterrupted(record);
}

/** R2-P3-S01-M3: stable prefix of the one-live-turn-per-session
 * refusal, so the jobs pump can recognise a session-busy start (and
 * re-queue the job) without string-matching a copy of the message. */
export const TURN_ALREADY_RUNNING_ERROR_PREFIX = 'A turn is already running for this session';

export function createActiveTurn(params: {
  sessionId: string;
  ownerKey: string;
  jobId?: string;
  mode: string;
  prompt: string;
  selectedModel?: string;
  preferredProvider?: string;
  developerPersona?: string;
  customSystemInstruction?: string;
  outputFormat?: 'auto' | 'markdown' | 'json';
  multiAgent?: boolean;
  coderEngine?: string;
  origin?: string;
  preferOnlyCustomKeys?: boolean;
  stickyKeyId?: string | null;
  freeTier?: boolean;
  useFreeLanes?: boolean;
  preferredFreeLane?: string | null;
  turnId?: string;
  initialFailedApis?: FailedApiAttempt[];
  initialModifiedFiles?: string[];
  initialActionSteps?: TurnActionStep[];
  initialActivityLogs?: string[];
  initialCommittedText?: string;
}): ActiveTurn {
  const safeSession = sanitizeCheckpointSessionId(params.sessionId || 'default');
  const now = Date.now();
  const turnId = params.turnId || `turn_${crypto.randomUUID().replace(/-/g, '')}`;
  // Slice-01 M2: one live turn per session. A second createActiveTurn
  // for a session with a running turn used to displace it in
  // latestTurnBySession while the old turn kept its debounced save
  // timer and kept checkpointing to the same per-session file — so the
  // older turn's save could land after the newer turn's finalize and
  // leave a stale 'running' record on disk. Reject the second turn
  // instead: the live turn is untouched, and the caller reports the
  // error (chat route -> 500 JSON; voice runner -> error result).
  // A resume is unaffected: boot resume skips sessions with a live
  // turn, and an explicit resume reuses the interrupted turn's id only
  // once the old turn is gone.
  const existing = latestTurnBySession.get(safeSession);
  if (existing && existing.record.status === 'running') {
    throw new Error(
      `${TURN_ALREADY_RUNNING_ERROR_PREFIX} (turn ${existing.record.turnId}); ` +
        'wait for it to finish or stop it before starting another.',
    );
  }
  const record: PersistedTurnRecord = {
    turnId,
    sessionId: params.sessionId || 'default',
    ownerKey: params.ownerKey || 'legacy',
    jobId: capPlainOptional(params.jobId, 200),
    mode: capPlain(params.mode, 64) || 'general',
    prompt: scrubText(params.prompt, 8000),
    selectedModel: capPlainOptional(params.selectedModel, 200),
    preferredProvider: capPlainOptional(params.preferredProvider, 64),
    // RAM S09: cap at create so the LIVE record never holds the whole
    // request-body persona either (the turn itself reads the request
    // values; this copy only feeds a post-restart resume).
    developerPersona: scrubOptionalText(params.developerPersona, MAX_PERSONA_CHARS),
    customSystemInstruction: scrubOptionalText(params.customSystemInstruction, MAX_PERSONA_CHARS),
    outputFormat: params.outputFormat,
    multiAgent: params.multiAgent,
    coderEngine: capPlainOptional(params.coderEngine, 64),
    origin: capPlainOptional(params.origin, 64),
    preferOnlyCustomKeys: params.preferOnlyCustomKeys,
    stickyKeyId: typeof params.stickyKeyId === 'string' ? params.stickyKeyId.slice(0, 200) : params.stickyKeyId,
    freeTier: params.freeTier,
    useFreeLanes: params.useFreeLanes,
    preferredFreeLane: params.preferredFreeLane ?? undefined,
    status: 'running',
    startedAt: now,
    updatedAt: now,
    // RAM S09: initial (resume-seeded) fields are capped here too, so
    // the live-record invariant does not depend on the caller having
    // sanitized the checkpoint it seeded from.
    actionSteps: (params.initialActionSteps ?? [])
      .filter(isRecord)
      .slice(-MAX_ACTION_STEPS)
      .map(sanitizeStep),
    activityLogs: (params.initialActivityLogs ?? [])
      .slice(-MAX_ACTIVITY_LOGS)
      .map((l) => scrubText(l, 1000)),
    actionLog: params.initialActivityLogs?.at(-1)
      ? scrubText(params.initialActivityLogs.at(-1), 1000)
      : null,
    modifiedFiles: capStringList(params.initialModifiedFiles, 200, 'first'),
    committedText: scrubText(params.initialCommittedText, 40000),
    teamStatuses: [],
    pendingQuestion: null,
    failedApis: (params.initialFailedApis ?? []).filter(isRecord).slice(-50).map(sanitizeFailedApi),
    doneFiles: capStringList(params.initialModifiedFiles, 200, 'first'),
    pendingFiles: [],
    failedFiles: [],
  };
  const turn: ActiveTurn = {
    record,
    subscribers: new Set(),
    checkpointDirty: true,
    saveTimer: null,
  };
  activeTurnsById.set(turnId, turn);
  if (params.sessionId) {
    latestTurnBySession.set(safeSession, turn);
  }
  return turn;
}

export function getActiveTurnForSession(sessionId: string): ActiveTurn | null {
  if (!sessionId) return null;
  const safe = sanitizeCheckpointSessionId(sessionId);
  const turn = latestTurnBySession.get(safe);
  if (!turn || turn.record.status !== 'running') return null;
  return turn;
}

/** Memory-fix round (2026-12-10, R2 §3.7): ids of the turns currently
 * running, for the periodic memory sampler's HIGH line — so a heap
 * spike in the log can be attributed to the turn(s) live at the time.
 * Turn ids only, never content. */
export function listRunningTurnIds(): string[] {
  const ids: string[] = [];
  for (const turn of activeTurnsById.values()) {
    if (turn.record.status === 'running') ids.push(turn.record.turnId);
  }
  return ids;
}

export function listRunningTurnSessionIds(): string[] {
  const ids: string[] = [];
  for (const turn of activeTurnsById.values()) {
    if (turn.record.status === 'running') ids.push(turn.record.sessionId);
  }
  return ids;
}

export function getTurnById(turnId: string): ActiveTurn | null {
  return activeTurnsById.get(turnId) ?? null;
}

export async function getTurnRecordForSession(
  sessionId: string,
  callerOwnerKey?: string,
): Promise<PersistedTurnRecord | null> {
  if (!sessionId) return null;
  const safe = sanitizeCheckpointSessionId(sessionId);
  const active = latestTurnBySession.get(safe);
  if (active) {
    if (callerOwnerKey !== undefined && !ownerMatches(active.record.ownerKey, callerOwnerKey)) {
      return null;
    }
    return sanitizeRecordForDisk(active.record);
  }
  const recent = recentFinalizedBySession.get(safe);
  if (recent) {
    if (callerOwnerKey !== undefined && !ownerMatches(recent.ownerKey, callerOwnerKey)) {
      return null;
    }
    return recent;
  }
  const disk = await loadTurnCheckpoint(sessionId);
  if (!disk) return null;
  if (callerOwnerKey !== undefined && !ownerMatches(disk.ownerKey, callerOwnerKey)) {
    return null;
  }
  return disk;
}

function scheduleTurnSave(turn: ActiveTurn, immediate = false): void {
  // R2-P3-S01-M3: a superseded turn (force-finalised while hung, then
  // a newer turn took the session) must not checkpoint over the newer
  // turn's record when it wakes and emits/syncs.
  const latest = latestTurnBySession.get(sanitizeCheckpointSessionId(turn.record.sessionId));
  if (latest && latest !== turn) return;
  turn.checkpointDirty = true;
  // R2-P2-S01-L6: coalesce — one save in flight per turn, plus at most
  // one queued follow-up carrying the LATEST record. Important events
  // used to enqueue a full snapshot each, unbounded, behind slow cloud
  // writes (memory pressure + a long tail of stale writes).
  const startSave = (): void => {
    turn.checkpointDirty = false;
    turn.saveInFlight = saveTurnCheckpoint(turn.record).finally(() => {
      turn.saveInFlight = null;
      if (turn.saveQueued) {
        turn.saveQueued = false;
        startSave();
      }
    });
  };
  const requestSave = (): void => {
    if (turn.saveInFlight) {
      turn.saveQueued = true;
      return;
    }
    startSave();
  };
  if (immediate) {
    if (turn.saveTimer) {
      clearTimeout(turn.saveTimer);
      turn.saveTimer = null;
    }
    requestSave();
    return;
  }
  if (turn.saveTimer) return;
  turn.saveTimer = setTimeout(() => {
    turn.saveTimer = null;
    if (turn.checkpointDirty) requestSave();
  }, 400);
  turn.saveTimer.unref();
}

export function syncTurnCheckpointData(turn: ActiveTurn, data: TurnCheckpointSnapshot): void {
  // S4 + RAM S09: mirror the disk caps in memory — the live checkpoint
  // (lists, tail messages/tool-calls, compile verdict, extras) is
  // bounded here on every sync, not only at sanitize time, so a caller
  // cannot grow it past the sanitizer's shape.
  turn.record.checkpoint = sanitizeCheckpoint(data);
  for (const f of data.mutatedFiles) {
    const clean = f.replace(/^\/+/, '').trim().slice(0, MAX_FILE_ENTRY_CHARS);
    if (clean && !turn.record.doneFiles.includes(clean) && turn.record.doneFiles.length < MAX_LIVE_FILES) {
      turn.record.doneFiles.push(clean);
    }
  }
  scheduleTurnSave(turn, false);
}

export function recordTurnFailedApi(turn: ActiveTurn, attempt: FailedApiAttempt): void {
  // S4: mirror the sanitizer's slice(-50) in memory — drop the oldest
  // failover so a pathological turn cannot grow this list unbounded.
  if (turn.record.failedApis.length >= MAX_LIVE_FAILED_APIS) {
    turn.record.failedApis.shift();
  }
  turn.record.failedApis.push(sanitizeFailedApi(attempt as unknown as Record<string, unknown>));
  scheduleTurnSave(turn, false);
}

export function recordTurnFailedFile(turn: ActiveTurn, filePath: string): void {
  const clean = (filePath || '').replace(/^\/+/, '').trim().slice(0, MAX_FILE_ENTRY_CHARS);
  // S4: mirror the sanitizer's 200 cap in memory (keeps the first 200,
  // same as the disk slice(0, 200)).
  if (clean && !turn.record.failedFiles.includes(clean) && turn.record.failedFiles.length < MAX_LIVE_FILES) {
    turn.record.failedFiles.push(clean);
    scheduleTurnSave(turn, false);
  }
}

export function clearPendingQuestionFromTurn(sessionId: string | undefined, questionId?: string): void {
  if (!sessionId) return;
  const safe = sanitizeCheckpointSessionId(sessionId);
  const turn = latestTurnBySession.get(safe);
  if (!turn || !turn.record.pendingQuestion) return;
  if (!questionId || turn.record.pendingQuestion.questionId === questionId) {
    turn.record.pendingQuestion = null;
    scheduleTurnSave(turn, true);
  }
}

// ---------------------------------------------------------------------------
// RAM S09 (R09 §4.1): SSE backpressure. write()'s boolean used to be
// ignored, so a stalled subscriber accumulated every chunk in Node's
// socket buffer for the life of the turn. Now each subscriber (and each
// one-shot snapshot stream) is a bounded sink: when write() returns
// false — or the socket buffer is already over the cap — chunks queue
// in memory up to MAX_SSE_QUEUED_BYTES / MAX_SSE_QUEUED_CHUNKS and
// flush on 'drain'. Overflow drops/coalesces: `text` chunks are
// cumulative snapshots (the client replaces, never appends), so a
// queued text chunk is replaced by the newest; other non-terminal
// chunks drop oldest-first. Terminal (done/error) chunks are NEVER
// dropped — the queue may exceed the cap by that one chunk. Drops are
// reported as one aggregated `stream_gap` marker before the next
// delivered chunk; a client that needs the missed state re-attaches
// and replays from the record (the existing refresh path).
// ---------------------------------------------------------------------------

/** Live sink per response object, so replaySnapshotToResponse writes
 * through the subscriber queue when the response is attached. */
const sseSinkByResponse = new WeakMap<SseResponseLike, TurnSubscriber>();

function newSseSink(id: string, res: SseResponseLike): TurnSubscriber {
  return {
    id,
    res,
    heartbeat: null,
    closed: false,
    accepting: true,
    queue: [],
    queuedBytes: 0,
    blocked: false,
    drainArmed: false,
    pendingGap: 0,
    endWhenDrained: false,
    ended: false,
    endDeadline: null,
    cleanedUp: false,
    onDead: null,
  };
}

function sseChunkKind(data: Record<string, unknown>): QueuedSseChunk['kind'] {
  if (data.type === 'done' || data.type === 'error') return 'terminal';
  if (data.type === 'text') return 'text';
  if (data.type === 'turn_started' || data.type === 'ask_question') return 'protected';
  return 'other';
}

function killSseSink(sub: TurnSubscriber): void {
  sub.closed = true;
  sub.accepting = false;
  sub.queue = [];
  sub.queuedBytes = 0;
  sub.pendingGap = 0;
  if (sseSinkByResponse.get(sub.res) === sub) sseSinkByResponse.delete(sub.res);
  sub.onDead?.();
}

function armSseDrain(sub: TurnSubscriber): void {
  if (sub.drainArmed || sub.closed || sub.ended) return;
  if (typeof sub.res.once === 'function') {
    sub.drainArmed = true;
    try {
      sub.res.once('drain', () => {
        sub.drainArmed = false;
        flushSseQueue(sub);
      });
      return;
    } catch {
      sub.drainArmed = false;
    }
  }
  // No drain signal available (exotic sink): retry the flush shortly
  // instead of holding the queue forever.
  sub.drainArmed = true;
  const timer = setTimeout(() => {
    sub.drainArmed = false;
    flushSseQueue(sub);
  }, 100);
  timer.unref();
}

function finishSseSinkEnd(sub: TurnSubscriber): void {
  if (sub.ended) return;
  sub.ended = true;
  sub.accepting = false;
  if (sub.endDeadline) {
    clearTimeout(sub.endDeadline);
    sub.endDeadline = null;
  }
  try {
    sub.res.end();
  } catch {
    // ignore — the socket is already gone
  }
  killSseSink(sub);
}

/** Flush queued chunks until the socket applies backpressure again.
 * The aggregated stream_gap marker goes out before the next real
 * chunk so the client knows state was skipped. */
function flushSseQueue(sub: TurnSubscriber): void {
  if (sub.closed || sub.ended) return;
  sub.blocked = false;
  while (sub.queue.length > 0 || sub.pendingGap > 0) {
    let chunk: string;
    let queued: QueuedSseChunk | null = null;
    if (sub.pendingGap > 0) {
      const dropped = sub.pendingGap;
      sub.pendingGap = 0;
      chunk = `data: ${JSON.stringify({ type: 'stream_gap', dropped, reason: 'backpressure' })}\n\n`;
    } else {
      queued = sub.queue[0];
      chunk = queued.chunk;
    }
    let result: unknown;
    try {
      result = sub.res.write(chunk);
    } catch {
      killSseSink(sub);
      return;
    }
    // The chunk is in the socket buffer now, even when write()
    // returns false — that only means "stop until drain".
    if (queued) {
      sub.queue.shift();
      sub.queuedBytes -= queued.bytes;
    }
    if (result === false) {
      sub.blocked = true;
      armSseDrain(sub);
      return;
    }
  }
  if (sub.endWhenDrained) finishSseSinkEnd(sub);
}

/** Enforce the queue bound after an insert. Drop order: queued text
 * first (a newer snapshot supersedes it), then oldest other, then
 * oldest protected. Terminal chunks are never candidates, so a queue
 * of only terminal chunks may sit over the cap until drain. */
function enforceSseQueueBound(sub: TurnSubscriber): void {
  while (sub.queuedBytes > MAX_SSE_QUEUED_BYTES || sub.queue.length > MAX_SSE_QUEUED_CHUNKS) {
    let idx = sub.queue.findIndex((q) => q.kind === 'text');
    if (idx < 0) idx = sub.queue.findIndex((q) => q.kind === 'other');
    if (idx < 0) idx = sub.queue.findIndex((q) => q.kind === 'protected');
    if (idx < 0) return;
    const [dropped] = sub.queue.splice(idx, 1);
    sub.queuedBytes -= dropped.bytes;
    sub.pendingGap += 1;
  }
}

/** Queue or write one event for a sink. Returns false when the sink is
 * dead/closed (the caller detaches it); a dropped/coalesced chunk is
 * still "alive" — the marker reports it on flush. */
function enqueueSseEvent(sub: TurnSubscriber, data: Record<string, unknown>): boolean {
  if (sub.closed || sub.ended || !sub.accepting) return false;
  const chunk = `data: ${JSON.stringify(data)}\n\n`;
  const bytes = Buffer.byteLength(chunk, 'utf8');
  // Guard the read: a mock/proxy response whose writableLength getter
  // throws must not crash the emit path (5 proofs died here). Unknown
  // buffering counts as not backed up — write() below has its own
  // try/catch and its false return still arms the bounded queue.
  let socketBuffered = false;
  try {
    socketBuffered =
      typeof sub.res.writableLength === 'number' && sub.res.writableLength > MAX_SSE_QUEUED_BYTES;
  } catch {
    socketBuffered = false;
  }
  if (!sub.blocked && sub.queue.length === 0 && sub.pendingGap === 0 && !socketBuffered) {
    let result: unknown;
    try {
      result = sub.res.write(chunk);
    } catch {
      killSseSink(sub);
      return false;
    }
    if (result === false) {
      sub.blocked = true;
      armSseDrain(sub);
    }
    return true;
  }
  const kind = sseChunkKind(data);
  if (kind === 'text' || kind === 'terminal') {
    // Coalesce: the newest cumulative text snapshot replaces any
    // queued one (moved to the tail to keep event order honest).
    // Terminal chunks are never dropped by the bound below, so a
    // duplicate terminal (buggy/repeated emit) likewise replaces the
    // queued one — exactly one terminal is ever retained, keeping
    // the queue bounded while the latest terminal always delivers.
    const existing = sub.queue.findIndex((q) => q.kind === kind);
    if (existing >= 0) {
      sub.queuedBytes -= sub.queue[existing].bytes;
      sub.queue.splice(existing, 1);
      sub.pendingGap += 1;
    }
  }
  sub.queue.push({ chunk, bytes, kind });
  sub.queuedBytes += bytes;
  enforceSseQueueBound(sub);
  if (sub.blocked || socketBuffered) {
    sub.blocked = true;
    armSseDrain(sub);
  } else {
    flushSseQueue(sub);
  }
  return !sub.closed;
}

/** End a sink after its queue (terminal chunk included) has flushed.
 * A sink that never drains is force-ended at the deadline so the
 * bounded queue + socket cannot linger; replay covers the client. */
function endSseSinkWhenDrained(sub: TurnSubscriber): void {
  sub.accepting = false;
  sub.endWhenDrained = true;
  flushSseQueue(sub);
  if (!sub.ended && !sub.closed && !sub.endDeadline) {
    sub.endDeadline = setTimeout(() => {
      sub.endDeadline = null;
      sub.queue = [];
      sub.queuedBytes = 0;
      sub.pendingGap = 0;
      finishSseSinkEnd(sub);
    }, SSE_END_DRAIN_DEADLINE_MS);
    sub.endDeadline.unref();
  }
}

function writeSseChunk(res: SseResponseLike, data: Record<string, unknown>): boolean {
  const sink = sseSinkByResponse.get(res);
  if (sink) return enqueueSseEvent(sink, data);
  try {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

/** S4 + RAM S09: bound the terminal event kept on the live record —
 * fullText/error capped and extras bounded at emit time, exactly as
 * the sanitizer will. The caller's `data` (and therefore the SSE
 * payload streamed to subscribers) is never modified. */
function capTerminalEventForStorage(data: Record<string, unknown>): Record<string, unknown> {
  return sanitizeTerminalEvent(data) ?? { type: capPlain(data.type, 64) || 'done' };
}

export function emitTurnEvent(turn: ActiveTurn, data: Record<string, unknown>): void {
  const rec = turn.record;
  rec.updatedAt = Date.now();
  let importantUpdate = false;

  switch (data.type) {
    case 'text':
      if (typeof data.text === 'string') {
        rec.committedText = scrubText(data.text, 40000);
      }
      break;
    case 'image':
      if (typeof data.imageUrl === 'string') {
        rec.latestImageUrl = scrubKeyMaterial(data.imageUrl).slice(0, MAX_URL_CHARS);
        // C16-L2: cap is 12 on BOTH sides; truncation is noted, not silent.
        if ((rec.imageUrls ?? []).length >= 12 && !rec.imageUrls?.includes(rec.latestImageUrl)) {
          rec.activityLogs.push('নোট: চ্যাটে সর্বশেষ ১২টি ছবি রাখা হয়েছে — আগের ছবিগুলো প্রজেক্টের generated/ ফোল্ডারে আছে। (Only the latest 12 images are kept in chat.)');
        }
        rec.imageUrls = [...(rec.imageUrls ?? []), rec.latestImageUrl].slice(-12);
      }
      break;
    case 'action':
      if (typeof data.action === 'string' && data.action) {
        const cleanedAction = scrubText(data.action, 1000);
        rec.actionLog = cleanedAction;
        rec.activityLogs.push(cleanedAction);
        if (rec.activityLogs.length > MAX_ACTIVITY_LOGS) {
          rec.activityLogs = rec.activityLogs.slice(-MAX_ACTIVITY_LOGS);
        }
      }
      break;
    case 'action_step':
      if (isRecord(data.step)) {
        const s = data.step;
        const stepId = typeof s.id === 'string' ? s.id.slice(0, 200) : `step_${String(Date.now())}`;
        const step: TurnActionStep = {
          id: stepId,
          kind: typeof s.kind === 'string' ? s.kind.slice(0, 64) : 'command',
          label: scrubText(typeof s.label === 'string' ? s.label : 'Step', 300),
          detail: scrubOptionalText(s.detail, 1000),
          details: scrubOptionalText(s.details ?? s.detail, 1000),
          output: scrubOptionalText(s.output, 2000),
          status: s.status === 'running' || s.status === 'error' ? s.status : 'done',
          toolName: capPlainOptional(s.toolName, 128),
          filePath: capPlainOptional(s.filePath, MAX_FILE_ENTRY_CHARS),
          durationSec: typeof s.durationSec === 'number' ? s.durationSec : undefined,
          isError: typeof s.isError === 'boolean' ? s.isError : undefined,
          timestamp: typeof s.timestamp === 'number' ? s.timestamp : Date.now(),
        };
        const idx = rec.actionSteps.findIndex((x) => x.id === stepId);
        if (idx >= 0) {
          // Slice-01 L2: merge ONLY the fields this update carries.
          // Spreading the fully-defaulted `step` above would overwrite
          // stored values with undefined (and reset label to 'Step')
          // on a partial update — the id-based update pattern is the
          // API's own design and emitActionStep's options are all
          // optional, so a partial update is easy to write. `details`
          // follows `detail` when only the latter is sent, mirroring
          // the create path below.
          const patch: Partial<TurnActionStep> = {};
          if (typeof s.kind === 'string') patch.kind = s.kind.slice(0, 64);
          if (typeof s.label === 'string') patch.label = scrubText(s.label, 300);
          if (typeof s.detail === 'string') patch.detail = scrubOptionalText(s.detail, 1000);
          if (typeof s.details === 'string' || typeof s.detail === 'string') {
            patch.details = scrubOptionalText(s.details ?? s.detail, 1000);
          }
          if (typeof s.output === 'string') patch.output = scrubOptionalText(s.output, 2000);
          if (typeof s.status === 'string') {
            patch.status = s.status === 'running' || s.status === 'error' ? s.status : 'done';
          }
          if (typeof s.toolName === 'string') patch.toolName = s.toolName.slice(0, 128);
          if (typeof s.filePath === 'string') patch.filePath = s.filePath.slice(0, MAX_FILE_ENTRY_CHARS);
          if (typeof s.durationSec === 'number') patch.durationSec = s.durationSec;
          if (typeof s.isError === 'boolean') patch.isError = s.isError;
          if (typeof s.timestamp === 'number') patch.timestamp = s.timestamp;
          rec.actionSteps[idx] = { ...rec.actionSteps[idx], ...patch };
        } else {
          rec.actionSteps.push(step);
          if (rec.actionSteps.length > MAX_ACTION_STEPS) {
            rec.actionSteps = rec.actionSteps.slice(-MAX_ACTION_STEPS);
          }
        }
        importantUpdate = true;
      }
      break;
    case 'file_modified':
      if (typeof data.filePath === 'string' && data.filePath) {
        const clean = data.filePath.replace(/^\/+/, '').trim().slice(0, MAX_FILE_ENTRY_CHARS);
        if (clean) {
          // S4: mirror the sanitizer's 200 cap in memory (keeps the
          // first 200, same as the disk slice(0, 200)).
          if (!rec.modifiedFiles.includes(clean) && rec.modifiedFiles.length < MAX_LIVE_FILES) rec.modifiedFiles.push(clean);
          if (!rec.doneFiles.includes(clean) && rec.doneFiles.length < MAX_LIVE_FILES) rec.doneFiles.push(clean);
          importantUpdate = true;
        }
      }
      break;
    case 'preview_ready':
      if (typeof data.url === 'string' && data.url) {
        rec.previewUrl = scrubKeyMaterial(data.url).slice(0, MAX_URL_CHARS);
        importantUpdate = true;
      }
      break;
    case 'key_info':
      if (isRecord(data.keyInfo)) {
        rec.keyInfo = boundedUnknown(data.keyInfo, { nodes: 256 }, 256) as Record<string, unknown>;
      }
      break;
    case 'key_active':
      rec.keyInfo = {
        keyId: capPlainOptional(data.keyId, 200),
        keyName: capPlainOptional(data.keyName, 200),
        model: capPlainOptional(data.model, 200),
        provider: capPlainOptional(data.provider, 64),
        isCustomKey: typeof data.isCustomKey === 'boolean' ? data.isCustomKey : undefined,
      };
      break;
    case 'agent_status':
      if (typeof data.agent === 'string' && data.agent) {
        const item: TurnTeamStatus = {
          agent: data.agent.slice(0, 128),
          status: typeof data.status === 'string' ? data.status.slice(0, 64) : '',
          detail: typeof data.detail === 'string' ? scrubText(data.detail, 300) : undefined,
        };
        const idx = rec.teamStatuses.findIndex((t) => t.agent === item.agent);
        if (idx >= 0) rec.teamStatuses[idx] = item;
        else {
          // RAM S09: distinct-agent count was unbounded.
          if (rec.teamStatuses.length >= MAX_TEAM_STATUSES) rec.teamStatuses.shift();
          rec.teamStatuses.push(item);
        }
      }
      break;
    case 'ask_question':
      if (typeof data.questionId === 'string' && Array.isArray(data.questions)) {
        rec.pendingQuestion = sanitizePendingQuestion(data);
        importantUpdate = true;
      }
      break;
    case 'usage':
    case 'usage_summary':
      if (data.usage !== undefined) {
        rec.usage = boundedUnknown(data.usage, { nodes: 256 }, 256);
      }
      break;
    case 'done':
      // S4: cap fullText on the RETAINED copy at emit time, not only
      // at sanitize — the raw terminal text otherwise sits uncapped
      // in the live record until finalize. The SSE payload sent to
      // subscribers is the caller's `data` object and is untouched.
      rec.terminalEvent = capTerminalEventForStorage(data);
      if (typeof data.fullText === 'string' && data.fullText) {
        rec.committedText = scrubText(data.fullText, 40000);
      }
      importantUpdate = true;
      break;
    case 'error':
      rec.terminalEvent = capTerminalEventForStorage(data);
      if (typeof data.error === 'string') {
        rec.finalError = scrubText(data.error, 2000);
      }
      rec.isAuthError = Boolean(data.isAuthError);
      rec.isExhausted = Boolean(data.isExhausted);
      importantUpdate = true;
      break;
  }

  // C23-M3: scrub ONCE per emit, not once per subscriber.
  const scrubbedData = scrubDeep(data);
  for (const sub of [...turn.subscribers]) {
    if (sub.closed) {
      turn.subscribers.delete(sub);
      continue;
    }
    // RAM S09: per-subscriber bounded queue — a backpressured
    // subscriber queues/coalesces instead of growing the socket
    // buffer; a dead one is detached by its cleanup (onDead).
    if (!enqueueSseEvent(sub, scrubbedData)) {
      turn.subscribers.delete(sub);
    }
  }

  scheduleTurnSave(turn, importantUpdate);
}

export function attachTurnSubscriber(
  turn: ActiveTurn,
  res: SseResponseLike,
  options?: { replayState?: boolean },
): () => void {
  try {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
  } catch {
    // ignore if headers already set
  }

  // RAM S09 (R09 §4.1): subscriber cap per turn. The NEW attach is
  // refused (marker + end; it can re-attach and replay later) rather
  // than evicting an established subscriber — the headless job/resume
  // sink attaches first and must never lose the terminal event.
  if (turn.subscribers.size >= MAX_TURN_SUBSCRIBERS) {
    console.warn(
      `[turnState] Refusing subscriber for turn ${turn.record.turnId}: cap of ${String(MAX_TURN_SUBSCRIBERS)} reached`,
    );
    try {
      res.write(
        `data: ${JSON.stringify({ type: 'stream_gap', dropped: 0, reason: 'subscriber_cap' })}\n\n`,
      );
      res.end();
    } catch {
      // ignore — the refused socket is already gone
    }
    return () => {};
  }

  const subId = `sub_${crypto.randomBytes(6).toString('hex')}`;
  const sub = newSseSink(subId, res);

  const cleanup = (): void => {
    if (sub.cleanedUp) return;
    sub.cleanedUp = true;
    sub.closed = true;
    sub.accepting = false;
    sub.queue = [];
    sub.queuedBytes = 0;
    sub.pendingGap = 0;
    if (sub.heartbeat) clearInterval(sub.heartbeat);
    if (sub.endDeadline) clearTimeout(sub.endDeadline);
    turn.subscribers.delete(sub);
    if (sseSinkByResponse.get(res) === sub) sseSinkByResponse.delete(res);
  };
  sub.onDead = cleanup;

  const heartbeat = setInterval(() => {
    if (sub.closed || sub.ended) return;
    // RAM S09: never pile pings onto a backpressured socket — the
    // queued chunks (or the drain) prove liveness enough.
    if (sub.blocked || sub.queue.length > 0) return;
    try {
      const result = res.write(': ping\n\n');
      if (result === false) {
        sub.blocked = true;
        armSseDrain(sub);
      }
    } catch {
      // Plan §5 step 4: same death as a socket close, seen from the
      // write side — log it so the next double-break is diagnosable
      // from server logs alone.
      if (turn.record.status === 'running') {
        console.warn(
          `[turnState] Subscriber ${subId} for turn ${turn.record.turnId} heartbeat write failed while turn still running (uptime ${process.uptime().toFixed(1)}s)`,
        );
      }
      cleanup();
    }
  }, 15000);
  heartbeat.unref();
  sub.heartbeat = heartbeat;

  // Plan §5 step 4: log unexpected subscriber deaths so the next
  // double-break is diagnosable from server logs alone. A normal turn
  // end calls res.end() (finish fires, and the record is already
  // settled), so only a close while the turn is still running and the
  // response was never finished counts as unexpected.
  let responseFinished = false;
  if (typeof res.on === 'function') {
    res.on('close', () => {
      if (!responseFinished && turn.record.status === 'running') {
        console.warn(
          `[turnState] Subscriber ${subId} for turn ${turn.record.turnId} closed while turn still running (uptime ${process.uptime().toFixed(1)}s)`,
        );
      }
      cleanup();
    });
    res.on('finish', () => {
      responseFinished = true;
      cleanup();
    });
  }

  turn.subscribers.add(sub);
  sseSinkByResponse.set(res, sub);

  enqueueSseEvent(sub, {
    type: 'turn_started',
    turnId: turn.record.turnId,
    sessionId: turn.record.sessionId,
    status: turn.record.status,
  });

  if (options?.replayState) {
    replaySnapshotToResponse(turn.record, res);
    if (turn.record.status !== 'running') {
      // Replay of a settled turn ends the stream — after the queued
      // replay (terminal chunk included) has flushed, not before.
      if (sub.heartbeat) clearInterval(sub.heartbeat);
      turn.subscribers.delete(sub);
      endSseSinkWhenDrained(sub);
      return cleanup;
    }
  }

  return cleanup;
}

export function replaySnapshotToResponse(rec: PersistedTurnRecord, res: SseResponseLike): void {
  // R2-P1-S01-L1: a disk-loaded checkpoint validates only turnId /
  // sessionId, so a corrupt/legacy JSON missing an array field used to
  // throw a TypeError here and the stream route 500'd instead of
  // replaying the turn. Default every array like sanitizeRecordForDisk
  // does on the write path.
  if (rec.keyInfo) {
    writeSseChunk(res, { type: 'key_info', keyInfo: rec.keyInfo });
  }
  for (const st of (Array.isArray(rec.teamStatuses) ? rec.teamStatuses : []).filter(isRecord)) {
    writeSseChunk(res, { type: 'agent_status', agent: st.agent, status: st.status, detail: st.detail });
  }
  for (const step of (Array.isArray(rec.actionSteps) ? rec.actionSteps : []).filter(isRecord)) {
    writeSseChunk(res, { type: 'action_step', step });
  }
  for (const filePath of (Array.isArray(rec.modifiedFiles) ? rec.modifiedFiles : []).filter((f) => typeof f === 'string')) {
    writeSseChunk(res, { type: 'file_modified', filePath, action: 'modified' });
  }
  for (const action of (Array.isArray(rec.activityLogs) ? rec.activityLogs : []).slice(-120)) {
    writeSseChunk(res, { type: 'action', action });
  }
  if (rec.committedText) {
    writeSseChunk(res, { type: 'text', text: rec.committedText });
  }
  for (const imageUrl of (rec.imageUrls?.length ? rec.imageUrls : rec.latestImageUrl ? [rec.latestImageUrl] : [])) {
    writeSseChunk(res, { type: 'image', imageUrl });
  }
  if (rec.previewUrl) {
    writeSseChunk(res, { type: 'preview_ready', url: rec.previewUrl, sessionId: rec.sessionId, timestamp: rec.updatedAt });
  }
  if (rec.status === 'running' && rec.pendingQuestion) {
    writeSseChunk(res, {
      type: 'ask_question',
      questionId: rec.pendingQuestion.questionId,
      questions: rec.pendingQuestion.questions,
    });
  }
  if (rec.status !== 'running') {
    if (rec.usage) {
      writeSseChunk(res, { type: 'usage_summary', usage: rec.usage });
    }
    if (rec.terminalEvent) {
      writeSseChunk(res, rec.terminalEvent);
    } else if (rec.status === 'done' || rec.status === 'cancelled') {
      writeSseChunk(res, { type: 'done', fullText: rec.committedText || (rec.status === 'cancelled' ? '⏹ Turn stopped.' : '') });
    } else {
      writeSseChunk(res, {
        type: 'error',
        error: rec.finalError || 'Turn did not complete.',
        isAuthError: Boolean(rec.isAuthError),
        isExhausted: Boolean(rec.isExhausted),
      });
    }
  }
}

export function streamPersistedTurnSnapshot(rec: PersistedTurnRecord, res: SseResponseLike): void {
  try {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
  } catch {
    // ignore
  }
  // RAM S09: a one-shot snapshot gets the same bounded sink as a live
  // subscriber — replay chunks queue under backpressure and the
  // response ends only after the terminal chunk has flushed (or the
  // drain deadline force-ends a stalled socket).
  const sink = newSseSink(`snapshot_${crypto.randomBytes(6).toString('hex')}`, res);
  sink.onDead = () => {
    if (sseSinkByResponse.get(res) === sink) sseSinkByResponse.delete(res);
  };
  sseSinkByResponse.set(res, sink);
  enqueueSseEvent(sink, {
    type: 'turn_started',
    turnId: rec.turnId,
    sessionId: rec.sessionId,
    status: rec.status,
  });
  replaySnapshotToResponse(rec, res);
  endSseSinkWhenDrained(sink);
}

export async function finalizeActiveTurn(
  turn: ActiveTurn,
  outcome: {
    status: Exclude<TurnStatus, 'running'>;
    doneFiles?: string[];
    pendingFiles?: string[];
    failedFiles?: string[];
    finalError?: string;
    isAuthError?: boolean;
    isExhausted?: boolean;
  },
): Promise<void> {
  if (turn.saveTimer) {
    clearTimeout(turn.saveTimer);
    turn.saveTimer = null;
  }
  const rec = turn.record;
  rec.status = outcome.status;
  rec.finishedAt = Date.now();
  rec.updatedAt = rec.finishedAt;
  rec.pendingQuestion = null;

  const isSuccess = outcome.status === 'done';
  // DIAGNOSIS §8.2.3 (integration fix, 2026-12-10): a step that never
  // completed must carry WHY on the step itself — a bare flip to
  // 'error' with no output and no reason is indistinguishable from a
  // real failure of that step, and is exactly what the client used to
  // render as the generic "Turn ended or timed out" filler. The reason
  // is the turn's finalError when one is known, else a status-based
  // fallback (never the generic client text). Steps that already carry
  // their own details keep them. On success the running steps are
  // taken as completed, so no reason is recorded.
  const unfinishedReason = isSuccess
    ? undefined
    : (outcome.finalError ?? rec.finalError ?? `Turn ended (${outcome.status}) before this step completed.`);
  // Ensure no phantom 'running' / 'working' indicators persist after turn ends
  rec.actionSteps = rec.actionSteps.map((s) =>
    s.status === 'running'
      ? {
          ...s,
          status: isSuccess ? 'done' : 'error',
          isError: !isSuccess,
          ...(!isSuccess && unfinishedReason !== undefined && !s.details
            ? { details: unfinishedReason }
            : {}),
        }
      : s,
  );
  rec.teamStatuses = rec.teamStatuses.map((t) =>
    t.status === 'working'
      ? { ...t, status: isSuccess ? 'done' : 'failed' }
      : t,
  );

  // RAM S09: outcome file lists are count/entry capped like every
  // other list (they used to replace the capped live lists whole).
  if (outcome.doneFiles) rec.doneFiles = capStringList([...new Set(outcome.doneFiles)], 200, 'first');
  if (outcome.pendingFiles) rec.pendingFiles = capStringList([...new Set(outcome.pendingFiles)], 200, 'first');
  if (outcome.failedFiles) rec.failedFiles = capStringList([...new Set(outcome.failedFiles)], 200, 'first');
  if (outcome.finalError !== undefined) rec.finalError = scrubText(outcome.finalError, 2000);
  if (outcome.isAuthError !== undefined) rec.isAuthError = outcome.isAuthError;
  if (outcome.isExhausted !== undefined) rec.isExhausted = outcome.isExhausted;

  // S4 + RAM S09: enforce the per-record byte budget on the retained
  // (and persisted) terminal record — metadata first, resume-critical
  // fields last, step outputs dropped only as the final trim, and the
  // 256 KB cap guaranteed. The same trimmed record is written to
  // disk/cloud, so the map and the checkpoint stay identical.
  const sanitized = enforceFinalizedRecordBudget(sanitizeRecordForDisk(rec));
  const safeSession = sanitizeCheckpointSessionId(rec.sessionId);
  // R2-P3-S01-M3: a force-finalised stuck turn that finally wakes and
  // settles AFTER a newer turn took the session must not overwrite the
  // newer turn's retained record or checkpoint file. Its own record
  // was already persisted by the force-finalize.
  const supersededByNewerTurn = (() => {
    const latest = latestTurnBySession.get(safeSession);
    return !!latest && latest !== turn;
  })();
  if (!supersededByNewerTurn) {
    recentFinalizedBySession.set(safeSession, sanitized);
    if (recentFinalizedBySession.size > MAX_RECENT_TURNS) {
      const oldest = recentFinalizedBySession.keys().next().value;
      if (oldest !== undefined) recentFinalizedBySession.delete(oldest);
    }
  }
  activeTurnsById.delete(rec.turnId);
  if (latestTurnBySession.get(safeSession) === turn) {
    latestTurnBySession.delete(safeSession);
  }
  // R2-P2-S01-L6: the final save below supersedes any coalesced queued
  // save, and subscribers end BEFORE awaiting it — a slow cloud write
  // must not delay SSE close.
  turn.saveQueued = false;
  for (const sub of [...turn.subscribers]) {
    if (sub.heartbeat) clearInterval(sub.heartbeat);
    // RAM S09: end only after the subscriber's bounded queue (the
    // terminal chunk included) has flushed; a stalled socket is
    // force-ended at the drain deadline and replays on re-attach.
    if (!sub.closed) endSseSinkWhenDrained(sub);
  }
  turn.subscribers.clear();

  if (supersededByNewerTurn) return;
  // R2-P3-S01-L2: await the DISK half only — the terminal record is
  // durable on disk when finalize resolves; the cloud mirror is
  // enqueued in per-session order but a slow/hung Firestore write no
  // longer delays turn settlement (detached status polls, cancel-flag
  // clearing) behind it.
  await saveTurnCheckpoint(sanitized, { awaitCloudSave: false });
}

/** R2-P3-S01-M3: force-finalise a turn stuck past the job safety
 * timeout so its session is usable again. The job cancel flag alone
 * only asks the turn to stop at its next boundary — a turn hung
 * inside a tool/verify/save never reaches one, so its ActiveTurn
 * bricked the session (every later turn threw "already running") and
 * the pump's next same-session job failed permanently. Only the
 * session's current running turn, and only when it belongs to the
 * timed-out job, is finalised. If the hung turn later wakes, its own
 * settle is superseded-guarded in finalizeActiveTurn /
 * scheduleTurnSave so it cannot clobber the newer turn. */
export async function forceFinalizeStuckTurn(
  sessionId: string,
  jobId: string | undefined,
  finalError: string,
  turnId?: string,
): Promise<boolean> {
  const active = getActiveTurnForSession(sessionId);
  if (!active) return false;
  // B04-H2: a watchdog for a queued/pre-registration turn must never
  // finalize whatever OTHER turn currently owns the session.
  if (turnId && active.record.turnId !== turnId) return false;
  if (jobId && active.record.jobId !== jobId) return false;
  await finalizeActiveTurn(active, { status: 'error', finalError });
  return true;
}

export function listActiveTurnsForOwner(callerOwnerKey: string): PersistedTurnRecord[] {
  const result: PersistedTurnRecord[] = [];
  for (const turn of activeTurnsById.values()) {
    if (turn.record.status === 'running' && ownerMatches(turn.record.ownerKey, callerOwnerKey)) {
      result.push(sanitizeRecordForDisk(turn.record));
    }
  }
  return result;
}
