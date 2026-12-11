import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { scrubKeyMaterial } from './keyScrub.ts';
import { ownerMatches } from './sessionOwnership.ts';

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
}

interface TurnSubscriber {
  id: string;
  res: SseResponseLike;
  heartbeat: ReturnType<typeof setInterval>;
  closed: boolean;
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
const MAX_FINALIZED_RECORD_BYTES = 256 * 1024;
const MAX_FINALIZED_ACTION_STEPS = 50;
const MIN_FINALIZED_ACTION_STEPS = 10;
const MAX_CHECKPOINT_LIST_ENTRIES = 200;
const MAX_LIVE_FILES = 200;
const MAX_LIVE_FAILED_APIS = 50;
const MAX_TERMINAL_FULL_TEXT_CHARS = 40000;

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
  delete(sessionId: string): Promise<void>;
  /** Every stored turn record (used by boot resume to find
   * interrupted turns after a redeploy wiped the disk). Never throws;
   * an empty list on failure. */
  list(): Promise<Array<{ sessionId: string; updatedAtMs: number; data: PersistedTurnRecord }>>;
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

/** R2-P2-S01-L2: normalise a disk-loaded record the way the cloud
 * path's validatePersistedTurnRecord does — the disk loader used to
 * validate only turnId/sessionId and cast the rest, so wrong-typed
 * fields (teamStatuses: [null], actionSteps: "x", modifiedFiles:
 * "abc") threw on replay/sanitise or replayed per character. Strict
 * on identity + status; tolerant defaults elsewhere. Unknown extra
 * fields are preserved (forward compatibility), known fields always
 * win with their normalised form. Exported for tests. */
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
  const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const checkpoint = isRecord(value.checkpoint)
    ? {
        ...value.checkpoint,
        roundsCompleted: num(value.checkpoint.roundsCompleted),
        mutatedFiles: strArray(value.checkpoint.mutatedFiles),
        didMutateFiles: value.checkpoint.didMutateFiles === true,
        calledAnyTool: value.checkpoint.calledAnyTool === true,
        planCompleted: value.checkpoint.planCompleted === true,
        skillsRead: strArray(value.checkpoint.skillsRead),
        repairRounds: num(value.checkpoint.repairRounds),
        roundExtensions: typeof value.checkpoint.roundExtensions === 'number' ? value.checkpoint.roundExtensions : undefined,
        finalRoundExtensions: typeof value.checkpoint.finalRoundExtensions === 'number' ? value.checkpoint.finalRoundExtensions : undefined,
        repairOutputTokens: num(value.checkpoint.repairOutputTokens),
        turnStartedAtMs: num(value.checkpoint.turnStartedAtMs),
        verificationDone: value.checkpoint.verificationDone === true,
        continuationNudges: num(value.checkpoint.continuationNudges),
        reviewed: value.checkpoint.reviewed === true,
        geminiLastToolResults: optStr(value.checkpoint.geminiLastToolResults),
        geminiHasProgress: typeof value.checkpoint.geminiHasProgress === 'boolean' ? value.checkpoint.geminiHasProgress : undefined,
        openAiTailMessages: Array.isArray(value.checkpoint.openAiTailMessages)
          ? value.checkpoint.openAiTailMessages.filter(isRecord).map((m) => ({
              role: (['system', 'user', 'assistant', 'tool'].includes(m.role as string) ? m.role : 'assistant') as PersistedOpenAIMessageSummary['role'],
              content: m.content === null ? null : str(m.content),
              ...(typeof m.tool_call_id === 'string' ? { tool_call_id: m.tool_call_id } : {}),
              ...(Array.isArray(m.tool_calls)
                ? {
                    tool_calls: m.tool_calls.filter(isRecord).flatMap((tc) =>
                      typeof tc.id === 'string' && isRecord(tc.function) && typeof tc.function.name === 'string'
                        ? [{ id: tc.id, type: 'function' as const, function: { name: tc.function.name, arguments: capPersistedToolCallArguments(str(tc.function.arguments)) } }]
                        : []),
                  }
                : {}),
            }))
          : undefined,
      }
    : undefined;
  return {
    ...value,
    turnId: value.turnId,
    sessionId: value.sessionId,
    ownerKey: str(value.ownerKey, 'legacy'),
    mode: str(value.mode, 'general'),
    prompt: str(value.prompt),
    status: value.status as TurnStatus,
    startedAt: num(value.startedAt),
    updatedAt: num(value.updatedAt),
    actionSteps: Array.isArray(value.actionSteps)
      ? value.actionSteps.filter(isRecord).map((s) => ({
          id: str(s.id),
          kind: str(s.kind, 'command'),
          label: str(s.label, 'Step'),
          detail: optStr(s.detail),
          details: optStr(s.details),
          output: optStr(s.output),
          status: (s.status === 'running' || s.status === 'error' ? s.status : 'done') as TurnActionStep['status'],
          toolName: optStr(s.toolName),
          filePath: optStr(s.filePath),
          durationSec: typeof s.durationSec === 'number' ? s.durationSec : undefined,
          isError: typeof s.isError === 'boolean' ? s.isError : undefined,
          timestamp: num(s.timestamp),
        }))
      : [],
    activityLogs: strArray(value.activityLogs),
    actionLog: typeof value.actionLog === 'string' ? value.actionLog : null,
    modifiedFiles: strArray(value.modifiedFiles),
    committedText: str(value.committedText),
    teamStatuses: Array.isArray(value.teamStatuses)
      ? value.teamStatuses.filter(isRecord).map((t) => ({
          agent: str(t.agent),
          status: str(t.status),
          detail: optStr(t.detail),
        }))
      : [],
    pendingQuestion:
      isRecord(value.pendingQuestion) &&
      typeof value.pendingQuestion.questionId === 'string' &&
      Array.isArray(value.pendingQuestion.questions)
        ? (value.pendingQuestion as unknown as TurnPendingQuestion)
        : null,
    failedApis: Array.isArray(value.failedApis)
      ? value.failedApis.filter(isRecord).map((f) => ({
          keyName: str(f.keyName),
          provider: str(f.provider),
          model: str(f.model),
          reason: str(f.reason),
          ...(typeof f.keyId === 'string' ? { keyId: f.keyId } : {}),
          ...(typeof f.statusCode === 'number' ? { statusCode: f.statusCode } : {}),
          timestamp: num(f.timestamp),
        }))
      : [],
    doneFiles: strArray(value.doneFiles),
    pendingFiles: strArray(value.pendingFiles),
    failedFiles: strArray(value.failedFiles),
    finalError: optStr(value.finalError),
    terminalEvent: isRecord(value.terminalEvent) ? value.terminalEvent : undefined,
    // Optional typed fields: wrong types read as absent, never cast.
    googleSub: typeof value.googleSub === 'string' || value.googleSub === null ? value.googleSub : undefined,
    jobId: optStr(value.jobId),
    selectedModel: optStr(value.selectedModel),
    preferredProvider: optStr(value.preferredProvider),
    developerPersona: optStr(value.developerPersona),
    customSystemInstruction: optStr(value.customSystemInstruction),
    outputFormat: value.outputFormat === 'auto' || value.outputFormat === 'markdown' || value.outputFormat === 'json' ? value.outputFormat : undefined,
    multiAgent: typeof value.multiAgent === 'boolean' ? value.multiAgent : undefined,
    coderEngine: optStr(value.coderEngine),
    origin: optStr(value.origin),
    preferOnlyCustomKeys: typeof value.preferOnlyCustomKeys === 'boolean' ? value.preferOnlyCustomKeys : undefined,
    stickyKeyId: typeof value.stickyKeyId === 'string' || value.stickyKeyId === null ? value.stickyKeyId : undefined,
    finishedAt: typeof value.finishedAt === 'number' && Number.isFinite(value.finishedAt) ? value.finishedAt : undefined,
    latestImageUrl: optStr(value.latestImageUrl),
    previewUrl: optStr(value.previewUrl),
    keyInfo: isRecord(value.keyInfo) ? value.keyInfo : undefined,
    isAuthError: typeof value.isAuthError === 'boolean' ? value.isAuthError : undefined,
    isExhausted: typeof value.isExhausted === 'boolean' ? value.isExhausted : undefined,
    checkpoint,
  } as PersistedTurnRecord;
}

function sanitizeRecordForDisk(record: PersistedTurnRecord): PersistedTurnRecord {
  // Slice-01 L3: every array field defaults to [] — loadTurnCheckpoint
  // validates only turnId/sessionId and casts the rest, so a checkpoint
  // whose JSON lacks an array (hand-written, corrupt, or pre-dating a
  // field) used to make this throw synchronously, before
  // saveTurnCheckpoint's .catch, breaking markTurnCheckpointInterrupted
  // / interruptStaleRunningCheckpoint (500 on the stream route) and
  // leaving the record 'running' on disk at every boot.
  return {
    ...record,
    prompt: scrubText(record.prompt, 8000),
    actionLog: record.actionLog ? scrubText(record.actionLog, 1000) : null,
    activityLogs: (Array.isArray(record.activityLogs) ? record.activityLogs : []).slice(-MAX_ACTIVITY_LOGS).map((l) => scrubText(l, 1000)),
    actionSteps: (Array.isArray(record.actionSteps) ? record.actionSteps : []).filter(isRecord).slice(-MAX_ACTION_STEPS).map((s) => ({
      ...s,
      label: scrubText(s.label, 300),
      detail: scrubOptionalText(s.detail, 1000),
      details: scrubOptionalText(s.details, 1000),
      output: scrubOptionalText(s.output, 2000),
    })),
    modifiedFiles: (Array.isArray(record.modifiedFiles) ? record.modifiedFiles : []).filter((f) => typeof f === 'string').slice(0, 200),
    committedText: scrubText(record.committedText, 40000),
    failedApis: (Array.isArray(record.failedApis) ? record.failedApis : []).filter(isRecord).slice(-50).map((f) => ({
      ...f,
      keyName: scrubText(f.keyName, 120),
      reason: scrubText(f.reason, 400),
    })),
    doneFiles: (Array.isArray(record.doneFiles) ? record.doneFiles : []).filter((f) => typeof f === 'string').slice(0, 200),
    pendingFiles: (Array.isArray(record.pendingFiles) ? record.pendingFiles : []).filter((f) => typeof f === 'string').slice(0, 200),
    failedFiles: (Array.isArray(record.failedFiles) ? record.failedFiles : []).filter((f) => typeof f === 'string').slice(0, 200),
    finalError: scrubOptionalText(record.finalError, 2000),
    terminalEvent: record.terminalEvent
      ? {
          ...record.terminalEvent,
          ...(typeof record.terminalEvent.error === 'string'
            ? { error: scrubText(record.terminalEvent.error, 2000) }
            : {}),
          ...(typeof record.terminalEvent.fullText === 'string'
            ? { fullText: scrubText(record.terminalEvent.fullText, 40000) }
            : {}),
        }
      : undefined,
    checkpoint: record.checkpoint
      ? {
          ...record.checkpoint,
          // S4: mutatedFiles / skillsRead used to ride through the
          // spread above uncapped. Bound like the other file lists
          // (newest 200 survive).
          mutatedFiles: (Array.isArray(record.checkpoint.mutatedFiles) ? record.checkpoint.mutatedFiles : []).slice(-MAX_CHECKPOINT_LIST_ENTRIES),
          skillsRead: (Array.isArray(record.checkpoint.skillsRead) ? record.checkpoint.skillsRead : []).slice(-MAX_CHECKPOINT_LIST_ENTRIES),
          geminiLastToolResults: scrubOptionalText(record.checkpoint.geminiLastToolResults, 1200),
          openAiTailMessages: Array.isArray(record.checkpoint.openAiTailMessages)
            ? record.checkpoint.openAiTailMessages.filter(isRecord).slice(-16).map((m) => ({
                role: m.role,
                content: m.content === null ? null : scrubText(m.content, 2000),
                ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
                // R2-P2-S01-M4: keep tool_calls through the disk round-trip.
                ...(Array.isArray(m.tool_calls)
                  ? {
                      tool_calls: m.tool_calls.filter(isRecord).flatMap((tc) =>
                        typeof tc.id === 'string' && isRecord(tc.function)
                          ? [{ id: tc.id, type: 'function' as const, function: { name: scrubText(tc.function.name, 200), arguments: capPersistedToolCallArguments(typeof tc.function.arguments === 'string' ? scrubKeyMaterial(tc.function.arguments) : '') } }]
                          : []),
                    }
                  : {}),
              }))
            : undefined,
        }
      : undefined,
  };
}

function recordByteSize(record: PersistedTurnRecord): number {
  return Buffer.byteLength(JSON.stringify(record), 'utf8');
}

/**
 * S4 (2026-12-10, memory-fix round, research R2 §3.1): enforce the
 * per-record byte budget on a sanitized TERMINAL record before it is
 * retained in recentFinalizedBySession (and written to disk/cloud).
 * Trims oldest-first so the record stays useful — newest steps, the
 * terminal event and the file lists survive:
 *   1. only the last MAX_FINALIZED_ACTION_STEPS steps are kept;
 *   2. oldest steps are dropped down to MIN_FINALIZED_ACTION_STEPS;
 *   3. oldest activity logs are dropped;
 *   4. halve the big free-text fields, then drop tail messages;
 *   5. ONLY if still over budget: per-step tool `output` is dropped
 *      (up to 2 KB per step). Outputs are NOT dropped unconditionally:
 *      a resumed turn's checkpoint record is exactly what a re-attach
 *      reads, and it needs the compile step's output (e.g. the TS2322
 *      error text / "Build succeeded") to report a real verdict;
 *   6. absolute last resort: oldest steps are dropped below
 *      MIN_FINALIZED_ACTION_STEPS, newest survives. The terminal
 *      event itself is never dropped.
 * Mutates and returns the passed (already sanitized, freshly built)
 * record; idempotent on an already-budgeted record.
 */
function enforceFinalizedRecordBudget(record: PersistedTurnRecord): PersistedTurnRecord {
  if (record.actionSteps.length > MAX_FINALIZED_ACTION_STEPS) {
    record.actionSteps = record.actionSteps.slice(-MAX_FINALIZED_ACTION_STEPS);
  }
  if (recordByteSize(record) <= MAX_FINALIZED_RECORD_BYTES) return record;
  while (
    record.actionSteps.length > MIN_FINALIZED_ACTION_STEPS &&
    recordByteSize(record) > MAX_FINALIZED_RECORD_BYTES
  ) {
    record.actionSteps.splice(0, Math.min(10, record.actionSteps.length - MIN_FINALIZED_ACTION_STEPS));
  }
  if (recordByteSize(record) <= MAX_FINALIZED_RECORD_BYTES) return record;
  while (record.activityLogs.length > 0 && recordByteSize(record) > MAX_FINALIZED_RECORD_BYTES) {
    record.activityLogs.splice(0, Math.min(20, record.activityLogs.length));
  }
  if (recordByteSize(record) <= MAX_FINALIZED_RECORD_BYTES) return record;
  for (let i = 0; i < 12 && recordByteSize(record) > MAX_FINALIZED_RECORD_BYTES; i++) {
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
      record.checkpoint.openAiTailMessages = record.checkpoint.openAiTailMessages.slice(
        0,
        Math.max(0, record.checkpoint.openAiTailMessages.length - 4),
      );
      continue;
    }
    break;
  }
  if (recordByteSize(record) <= MAX_FINALIZED_RECORD_BYTES) return record;
  // Step 5 above: outputs go only now — the record is still over
  // budget after every other trim, so keeping them would break the
  // 256 KB cap on the retained/persisted record.
  for (const s of record.actionSteps) {
    if (s.output !== undefined) delete s.output;
  }
  if (recordByteSize(record) <= MAX_FINALIZED_RECORD_BYTES) return record;
  // Step 6: absolute last resort — drop oldest steps below the floor,
  // newest survives (a single step without output is far under budget).
  while (record.actionSteps.length > 1 && recordByteSize(record) > MAX_FINALIZED_RECORD_BYTES) {
    record.actionSteps.splice(0, 1);
  }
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
  const tmpPath = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  // S5 (memory fix): compact JSON — the old pretty-print
  // (JSON.stringify(..., null, 2)) roughly doubled the transient
  // string on every checkpoint save, same pattern the build cache
  // already fixed (buildCache.ts). Readers parse JSON, so compact
  // output is compatible.
  await fs.writeFile(tmpPath, JSON.stringify(sanitized), 'utf-8');
  await fs.rename(tmpPath, target);
}

export async function saveTurnCheckpoint(
  record: PersistedTurnRecord,
  options?: { awaitCloudSave?: boolean },
): Promise<void> {
  const safeSession = sanitizeCheckpointSessionId(record.sessionId);
  const sanitized = sanitizeRecordForDisk({
    ...record,
    updatedAt: Date.now(),
  });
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

async function readCheckpointFile(target: string, sessionId: string): Promise<PersistedTurnRecord | null> {
  try {
    const raw = await fs.readFile(target, 'utf-8');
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

/** Alias kept for the key-path Fix 4 callers/tests: the boot-resume
 * bound is RESUME_STALENESS_MS — one value, single source of truth. */
export const MAX_BOOT_RESUME_AGE_MS = RESUME_STALENESS_MS;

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
        const raw = await fs.readFile(target, 'utf-8');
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
export async function listInterruptedTurnCheckpoints(maxAgeMs: number = MAX_BOOT_RESUME_AGE_MS): Promise<PersistedTurnRecord[]> {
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
    const data = entry.data;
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
  // S4: the interrupted record is terminal too, so the same byte
  // budget applies to the retained copy (disk/cloud write below is
  // unchanged — saveTurnCheckpoint sanitizes as before).
  recentFinalizedBySession.set(safeSession, enforceFinalizedRecordBudget(sanitizeRecordForDisk(updated)));
  if (recentFinalizedBySession.size > MAX_RECENT_TURNS) {
    const oldest = recentFinalizedBySession.keys().next().value;
    if (oldest !== undefined) recentFinalizedBySession.delete(oldest);
  }
  await saveTurnCheckpoint(updated);
  return updated;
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
    jobId: params.jobId,
    mode: params.mode || 'general',
    prompt: scrubText(params.prompt, 8000),
    selectedModel: params.selectedModel,
    preferredProvider: params.preferredProvider,
    developerPersona: params.developerPersona,
    customSystemInstruction: params.customSystemInstruction,
    outputFormat: params.outputFormat,
    multiAgent: params.multiAgent,
    coderEngine: params.coderEngine,
    origin: params.origin,
    preferOnlyCustomKeys: params.preferOnlyCustomKeys,
    stickyKeyId: params.stickyKeyId,
    status: 'running',
    startedAt: now,
    updatedAt: now,
    actionSteps: params.initialActionSteps ? [...params.initialActionSteps] : [],
    activityLogs: params.initialActivityLogs ? [...params.initialActivityLogs] : [],
    actionLog: params.initialActivityLogs?.at(-1) ?? null,
    modifiedFiles: params.initialModifiedFiles ? [...params.initialModifiedFiles] : [],
    committedText: params.initialCommittedText || '',
    teamStatuses: [],
    pendingQuestion: null,
    failedApis: params.initialFailedApis ? [...params.initialFailedApis] : [],
    doneFiles: params.initialModifiedFiles ? [...params.initialModifiedFiles] : [],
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
  turn.record.checkpoint = {
    ...data,
    // S4: mirror the disk caps in memory — the live checkpoint lists
    // grow on every sync, so bound them here, not only at sanitize.
    mutatedFiles: [...data.mutatedFiles].slice(-MAX_CHECKPOINT_LIST_ENTRIES),
    skillsRead: [...data.skillsRead].slice(-MAX_CHECKPOINT_LIST_ENTRIES),
  };
  for (const f of data.mutatedFiles) {
    const clean = f.replace(/^\/+/, '').trim();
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
  turn.record.failedApis.push({
    ...attempt,
    keyName: scrubText(attempt.keyName, 120),
    reason: scrubText(attempt.reason, 400),
  });
  scheduleTurnSave(turn, false);
}

export function recordTurnFailedFile(turn: ActiveTurn, filePath: string): void {
  const clean = (filePath || '').replace(/^\/+/, '').trim();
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

function writeSseChunk(res: SseResponseLike, data: Record<string, unknown>): boolean {
  try {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

/** S4: bound the terminal event kept on the live record — `fullText`
 * is capped to the same 40,000 chars the sanitizer allows, at emit
 * time. Returns a shallow copy; the caller's `data` (and therefore
 * the SSE payload streamed to subscribers) is never modified. */
function capTerminalEventForStorage(data: Record<string, unknown>): Record<string, unknown> {
  if (typeof data.fullText !== 'string') return { ...data };
  return { ...data, fullText: scrubText(data.fullText, MAX_TERMINAL_FULL_TEXT_CHARS) };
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
        rec.latestImageUrl = data.imageUrl;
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
        const stepId = typeof s.id === 'string' ? s.id : `step_${String(Date.now())}`;
        const step: TurnActionStep = {
          id: stepId,
          kind: typeof s.kind === 'string' ? s.kind : 'command',
          label: scrubText(typeof s.label === 'string' ? s.label : 'Step', 300),
          detail: scrubOptionalText(s.detail, 1000),
          details: scrubOptionalText(s.details ?? s.detail, 1000),
          output: scrubOptionalText(s.output, 2000),
          status: s.status === 'running' || s.status === 'error' ? s.status : 'done',
          toolName: typeof s.toolName === 'string' ? s.toolName : undefined,
          filePath: typeof s.filePath === 'string' ? s.filePath : undefined,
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
          if (typeof s.kind === 'string') patch.kind = s.kind;
          if (typeof s.label === 'string') patch.label = scrubText(s.label, 300);
          if (typeof s.detail === 'string') patch.detail = scrubOptionalText(s.detail, 1000);
          if (typeof s.details === 'string' || typeof s.detail === 'string') {
            patch.details = scrubOptionalText(s.details ?? s.detail, 1000);
          }
          if (typeof s.output === 'string') patch.output = scrubOptionalText(s.output, 2000);
          if (typeof s.status === 'string') {
            patch.status = s.status === 'running' || s.status === 'error' ? s.status : 'done';
          }
          if (typeof s.toolName === 'string') patch.toolName = s.toolName;
          if (typeof s.filePath === 'string') patch.filePath = s.filePath;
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
        const clean = data.filePath.replace(/^\/+/, '').trim();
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
        rec.previewUrl = data.url;
        importantUpdate = true;
      }
      break;
    case 'key_info':
      if (isRecord(data.keyInfo)) {
        rec.keyInfo = { ...data.keyInfo };
      }
      break;
    case 'key_active':
      rec.keyInfo = {
        keyId: typeof data.keyId === 'string' ? data.keyId : undefined,
        keyName: typeof data.keyName === 'string' ? data.keyName : undefined,
        model: typeof data.model === 'string' ? data.model : undefined,
        provider: typeof data.provider === 'string' ? data.provider : undefined,
        isCustomKey: typeof data.isCustomKey === 'boolean' ? data.isCustomKey : undefined,
      };
      break;
    case 'agent_status':
      if (typeof data.agent === 'string' && data.agent) {
        const item: TurnTeamStatus = {
          agent: data.agent,
          status: typeof data.status === 'string' ? data.status : '',
          detail: typeof data.detail === 'string' ? scrubText(data.detail, 300) : undefined,
        };
        const idx = rec.teamStatuses.findIndex((t) => t.agent === item.agent);
        if (idx >= 0) rec.teamStatuses[idx] = item;
        else rec.teamStatuses.push(item);
      }
      break;
    case 'ask_question':
      if (typeof data.questionId === 'string' && Array.isArray(data.questions)) {
        rec.pendingQuestion = {
          questionId: data.questionId,
          questions: data.questions as TurnQuestionItem[],
        };
        importantUpdate = true;
      }
      break;
    case 'usage':
    case 'usage_summary':
      if (data.usage !== undefined) {
        rec.usage = data.usage;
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

  for (const sub of [...turn.subscribers]) {
    if (sub.closed) {
      turn.subscribers.delete(sub);
      continue;
    }
    const ok = writeSseChunk(sub.res, data);
    if (!ok) {
      sub.closed = true;
      clearInterval(sub.heartbeat);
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

  const subId = `sub_${crypto.randomBytes(6).toString('hex')}`;
  const heartbeat = setInterval(() => {
    if (sub.closed) return;
    try {
      res.write(': ping\n\n');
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

  const sub: TurnSubscriber = {
    id: subId,
    res,
    heartbeat,
    closed: false,
  };

  const cleanup = () => {
    if (sub.closed) return;
    sub.closed = true;
    clearInterval(sub.heartbeat);
    turn.subscribers.delete(sub);
  };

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

  writeSseChunk(res, {
    type: 'turn_started',
    turnId: turn.record.turnId,
    sessionId: turn.record.sessionId,
    status: turn.record.status,
  });

  if (options?.replayState) {
    replaySnapshotToResponse(turn.record, res);
    if (turn.record.status !== 'running') {
      cleanup();
      try {
        res.end();
      } catch {
        // ignore
      }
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
  if (rec.latestImageUrl) {
    writeSseChunk(res, { type: 'image', imageUrl: rec.latestImageUrl });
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
  writeSseChunk(res, {
    type: 'turn_started',
    turnId: rec.turnId,
    sessionId: rec.sessionId,
    status: rec.status,
  });
  replaySnapshotToResponse(rec, res);
  try {
    res.end();
  } catch {
    // ignore
  }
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

  if (outcome.doneFiles) rec.doneFiles = [...new Set(outcome.doneFiles)];
  if (outcome.pendingFiles) rec.pendingFiles = [...new Set(outcome.pendingFiles)];
  if (outcome.failedFiles) rec.failedFiles = [...new Set(outcome.failedFiles)];
  if (outcome.finalError !== undefined) rec.finalError = scrubText(outcome.finalError, 2000);
  if (outcome.isAuthError !== undefined) rec.isAuthError = outcome.isAuthError;
  if (outcome.isExhausted !== undefined) rec.isExhausted = outcome.isExhausted;

  // S4: enforce the per-record byte budget on the retained (and
  // persisted) terminal record — oldest steps/logs first, outputs
  // dropped ONLY if still over budget after the other trims, last
  // ~50 steps kept. The same trimmed record is written to disk/cloud,
  // so the map and the checkpoint stay identical.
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
    if (!sub.closed) {
      sub.closed = true;
      clearInterval(sub.heartbeat);
      try {
        sub.res.end();
      } catch {
        // ignore
      }
    }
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
): Promise<boolean> {
  const active = getActiveTurnForSession(sessionId);
  if (!active) return false;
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
