// Agent-loop discipline, adapted from the patterns in Qwen Code's
// agent loop (QwenLM/qwen-code, Apache-2.0 — studied by reading, never
// copied: packages/core/src/core/agent-loop.ts, prompts.ts, tools/edit.ts).
//
// Qwen runs every turn as an explicit loop — model round, tool batch,
// results back — with a named stop reason for every exit, duplicate
// tool calls answered instead of re-executed, and a first-class
// loop-detected stop. The site's two loops in apiOrchestrator.ts
// (OpenAI-compatible + Gemini) previously had none of that: a model
// repeating the same calls burned all 16 rounds, and the same call
// twice in one round executed twice. This module is the small,
// dependency-free core of those patterns; the orchestrator wires it in.
//
// Deliberately NOT adopted from Qwen (see the slice report):
// - Tool-result persistence to disk for oversized outputs (Qwen's
//   finalizeToolResponses / persistedOutputFiles): the site truncates
//   tool results to ~3000 chars instead. Persisting would add a new
//   disk surface for a marginal gain.
// - Hard prior-read enforcement on edits (Qwen's checkPriorRead):
//   the tool executor is stateless per call, and a hard block would
//   break repair rounds that edit files named only in the verify
//   brief. The read-before-edit rule lives in the system prompt
//   instead (websiteDeployer.ts, loop-discipline section).
// - The event-bus loop variant (runAgentLoopOnBus): the site's loops
//   are procedural and stay that way.

/** Why an agent loop stopped — Qwen's AgentLoopStopReason, trimmed to the exits this site can produce. */
export type AgentLoopStopReason =
  | 'completed'
  | 'max_rounds'
  | 'loop_detected'
  | 'cancelled'
  | 'stopped';

/** One-line description of a stop reason, for logs and user-facing notes. */
export function describeLoopStopReason(reason: AgentLoopStopReason): string {
  switch (reason) {
    case 'completed':
      return 'the model stopped calling tools';
    case 'max_rounds':
      return 'the round budget ran out';
    case 'loop_detected':
      return 'the model repeated the same tool calls';
    case 'cancelled':
      return 'the turn was cancelled';
    case 'stopped':
      return 'the user took over';
  }
}

/** How many identical tool-call batches in a row count as a stuck loop (Qwen: LoopDetected). */
export const LOOP_DETECTION_REPEATS = 3;

/** Minimal shape of a tool call for fingerprinting — name plus arguments. */
export interface ToolCallIdentity {
  name: string;
  args: unknown;
}

/**
 * Deterministic JSON for arbitrary values: object keys sorted, so
 * `{a:1,b:2}` and `{b:2,a:1}` stringify identically. Circular values
 * cannot occur in parsed tool arguments, but are guarded anyway.
 */
export function stableStringify(value: unknown): string {
  const seen = new Set<object>();
  const walk = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v)) return '[circular]';
    seen.add(v);
    let out: unknown;
    if (Array.isArray(v)) {
      out = v.map(walk);
    } else {
      const record = v as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(record).sort()) {
        sorted[k] = walk(record[k]);
      }
      out = sorted;
    }
    // Path-scoped cycle detection (slice-01 L1): `seen` tracks only
    // the objects on the current walk path. A shared (non-circular)
    // reference must stringify fully at every occurrence — without
    // the delete, the second occurrence rendered as '[circular]' and
    // two different arg objects could fingerprint identically.
    seen.delete(v);
    return out;
  };
  const walked = walk(value);
  return walked === undefined ? 'undefined' : JSON.stringify(walked);
}

/**
 * F3 (tool-arg normalisation): the table used to cover the PATH slot only
 * (R3 N4 / R4 N4). The model sends the other slots in variant spellings
 * too — lowercase keys (`targetfile`), camelCase (`filePath`, `oldText`),
 * legacy names (`content` for CodeContent, `newText` for
 * ReplacementContent) and `"true"` strings for the booleans — and the
 * executor read them case-sensitively, so a well-formed call failed with
 * "Missing required arguments". The table now covers EVERY slot of the
 * file tools, key matching is case-insensitive, and bool slots coerce
 * `"true"`/`"false"` strings to real booleans. The executor applies this
 * at the top of executeServerTool (geminiService.ts) so the canonical
 * spelling is the only spelling any case reads — the per-case alias
 * chains are gone, and the fingerprint still means "the call the
 * executor will actually run": view_file({AbsolutePath: X}) and
 * view_file({filePath: X}) dedupe instead of both executing.
 * Only the executor-read spellings plus the variants above are listed:
 * keys no slot matches are left alone, so an erroring call never
 * fingerprints equal to a succeeding one.
 * R4 N4: a tool may have several slots — `move` has two
 * (SourcePath/sourcePath, DestinationPath/destinationPath), so each tool
 * maps to a LIST of slots, canonicalised in order.
 */
type ToolArgSlotKind = 'string' | 'bool' | 'number' | 'stringArray' | 'chunks';

interface ToolArgSlot {
  primary: string;
  aliases: readonly string[];
  kind: ToolArgSlotKind;
}

/** The file slot every file tool shares (write/replace/multi/delete/diff/debug). */
const TARGET_FILE_SLOT: ToolArgSlot = {
  primary: 'TargetFile',
  aliases: ['filePath', 'path', 'file', 'target_file', 'AbsolutePath'],
  kind: 'string',
};
/** The read slot (view_file / fileRead keep their own primary). */
const ABSOLUTE_PATH_SLOT: ToolArgSlot = {
  primary: 'AbsolutePath',
  aliases: ['filePath', 'path', 'file'],
  kind: 'string',
};
const DIRECTORY_PATH_SLOT: ToolArgSlot = {
  primary: 'DirectoryPath',
  aliases: ['dirPath'],
  kind: 'string',
};
const CODE_CONTENT_SLOT: ToolArgSlot = {
  primary: 'CodeContent',
  aliases: ['content', 'codeContent'],
  kind: 'string',
};
const TARGET_CONTENT_SLOT: ToolArgSlot = {
  primary: 'TargetContent',
  aliases: ['oldText', 'targetContent', 'content', 'search'],
  kind: 'string',
};
const REPLACEMENT_CONTENT_SLOT: ToolArgSlot = {
  primary: 'ReplacementContent',
  aliases: ['newText', 'replacementContent', 'newContent'],
  kind: 'string',
};
const DESCRIPTION_SLOT: ToolArgSlot = { primary: 'Description', aliases: [], kind: 'string' };
const INSTRUCTION_SLOT: ToolArgSlot = { primary: 'Instruction', aliases: [], kind: 'string' };
const START_LINE_SLOT: ToolArgSlot = { primary: 'StartLine', aliases: [], kind: 'number' };
const END_LINE_SLOT: ToolArgSlot = { primary: 'EndLine', aliases: [], kind: 'number' };
/** Bool slots coerce "true"/"false" strings (see slotValue). AllowMultiple
 * is bool for the same reason as Overwrite/Append: a "false" string is
 * truthy, so without coercion it would silently replace ALL matches. */
const OVERWRITE_SLOT: ToolArgSlot = { primary: 'Overwrite', aliases: [], kind: 'bool' };
const APPEND_SLOT: ToolArgSlot = { primary: 'Append', aliases: [], kind: 'bool' };
const ALLOW_MULTIPLE_SLOT: ToolArgSlot = { primary: 'AllowMultiple', aliases: [], kind: 'bool' };
const FORCE_SLOT: ToolArgSlot = { primary: 'Force', aliases: [], kind: 'bool' };
const REPLACEMENT_CHUNKS_SLOT: ToolArgSlot = {
  primary: 'ReplacementChunks',
  aliases: [],
  kind: 'chunks',
};
const FILE_PATHS_SLOT: ToolArgSlot = { primary: 'FilePaths', aliases: [], kind: 'stringArray' };
const PROPOSED_CONTENT_SLOT: ToolArgSlot = {
  primary: 'ProposedContent',
  aliases: [],
  kind: 'string',
};
const ERROR_MESSAGE_SLOT: ToolArgSlot = { primary: 'ErrorMessage', aliases: [], kind: 'string' };
/** Search slots (R2-P1-S01-M2): `find_by_name` / `ast_grep_*` read Pattern /
 * SearchDirectory / SearchPath / Language / Rewrite case-sensitively via
 * strField, so lowercase spellings failed with "Pattern is required".
 * Key matching is case-insensitive, so no extra aliases are needed. */
const PATTERN_SLOT: ToolArgSlot = { primary: 'Pattern', aliases: [], kind: 'string' };
const SEARCH_DIRECTORY_SLOT: ToolArgSlot = { primary: 'SearchDirectory', aliases: [], kind: 'string' };
const SEARCH_PATH_SLOT: ToolArgSlot = { primary: 'SearchPath', aliases: [], kind: 'string' };
const LANGUAGE_SLOT: ToolArgSlot = { primary: 'Language', aliases: [], kind: 'string' };
const REWRITE_SLOT: ToolArgSlot = { primary: 'Rewrite', aliases: [], kind: 'string' };

/** The slots inside one multi_replace chunk (no TargetFile — the chunk inherits the call's). */
const REPLACE_CHUNK_SLOTS: readonly ToolArgSlot[] = [
  TARGET_CONTENT_SLOT,
  REPLACEMENT_CONTENT_SLOT,
  START_LINE_SLOT,
  END_LINE_SLOT,
];

/** Shared by `move` (plain move) and `move_file` (type-aware move):
 * the two tools take the same SourcePath/DestinationPath slots, so a
 * lowercase spelling must canonicalise for both (slice-01 M1). */
const MOVE_SLOTS: readonly ToolArgSlot[] = [
  { primary: 'SourcePath', aliases: ['sourcePath'], kind: 'string' },
  { primary: 'DestinationPath', aliases: ['destinationPath'], kind: 'string' },
];
/** `rename_symbol` reads File/Symbol/NewName case-sensitively
 * (geminiService.ts) — the File slot also accepts the filePath/path
 * spellings; Symbol/NewName need no extra alias (key matching is
 * already case-insensitive, so `symbol`/`newName` match). */
const RENAME_SYMBOL_SLOTS: readonly ToolArgSlot[] = [
  { primary: 'File', aliases: ['filePath', 'path'], kind: 'string' },
  { primary: 'Symbol', aliases: [], kind: 'string' },
  { primary: 'NewName', aliases: [], kind: 'string' },
];

const TOOL_ARG_SLOTS: Record<string, readonly ToolArgSlot[] | undefined> = {
  // R2-P2-S01-M3: StartLine/EndLine are read exact-case by the
  // executor, so lowercase spellings must canonicalise like the path.
  view_file: [ABSOLUTE_PATH_SLOT, START_LINE_SLOT, END_LINE_SLOT],
  fileRead: [ABSOLUTE_PATH_SLOT, START_LINE_SLOT, END_LINE_SLOT],
  write_to_file: [TARGET_FILE_SLOT, CODE_CONTENT_SLOT, DESCRIPTION_SLOT, OVERWRITE_SLOT, APPEND_SLOT],
  fileWrite: [TARGET_FILE_SLOT, CODE_CONTENT_SLOT, DESCRIPTION_SLOT, OVERWRITE_SLOT, APPEND_SLOT],
  replace_file_content: [
    TARGET_FILE_SLOT,
    TARGET_CONTENT_SLOT,
    REPLACEMENT_CONTENT_SLOT,
    INSTRUCTION_SLOT,
    DESCRIPTION_SLOT,
    START_LINE_SLOT,
    END_LINE_SLOT,
    ALLOW_MULTIPLE_SLOT,
  ],
  // R5 N4: fileEdit is the alias tool name for replace_file_content —
  // the executor reads TargetFile before filePath for BOTH spellings,
  // so the same edit under its two spellings fingerprinted differently
  // and executed twice. (fileRead / fileWrite were already in the
  // table; fileEdit was the one missed alias of the set.)
  fileEdit: [
    TARGET_FILE_SLOT,
    TARGET_CONTENT_SLOT,
    REPLACEMENT_CONTENT_SLOT,
    INSTRUCTION_SLOT,
    DESCRIPTION_SLOT,
    START_LINE_SLOT,
    END_LINE_SLOT,
    ALLOW_MULTIPLE_SLOT,
  ],
  multi_replace_file_content: [TARGET_FILE_SLOT, REPLACEMENT_CHUNKS_SLOT],
  delete_file: [TARGET_FILE_SLOT],
  delete_dir: [DIRECTORY_PATH_SLOT, FORCE_SLOT],
  list_dir: [DIRECTORY_PATH_SLOT],
  listDir: [DIRECTORY_PATH_SLOT],
  move: MOVE_SLOTS,
  move_file: MOVE_SLOTS,
  rename_symbol: RENAME_SYMBOL_SLOTS,
  read_multiple_files: [FILE_PATHS_SLOT],
  compute_file_diff: [TARGET_FILE_SLOT, PROPOSED_CONTENT_SLOT],
  debug_error_analysis: [TARGET_FILE_SLOT, ERROR_MESSAGE_SLOT],
  find_by_name: [PATTERN_SLOT, SEARCH_DIRECTORY_SLOT],
  ast_grep_search: [PATTERN_SLOT, SEARCH_PATH_SLOT, LANGUAGE_SLOT],
  ast_grep_rewrite: [PATTERN_SLOT, REWRITE_SLOT, SEARCH_PATH_SLOT, LANGUAGE_SLOT],
};

/**
 * The canonical value for one slot, or `undefined` when the raw value is
 * not usable for it (a non-string for a string slot, an empty string, a
 * non-finite number, a non-array for an array slot). Bool slots accept a
 * real boolean or a "true"/"false" string (any case, surrounding space
 * ignored) — the model sends `"true"` strings, and without coercion
 * `Overwrite !== true` ignored them while a truthy `"false"` for
 * AllowMultiple/Force would have done the OPPOSITE of what was asked.
 * Anything else stays unusable, so it is left alone rather than guessed.
 */
function slotValue(slot: ToolArgSlot, value: unknown): unknown {
  switch (slot.kind) {
    case 'string':
      return typeof value === 'string' && value !== '' ? value : undefined;
    case 'bool': {
      if (typeof value === 'boolean') return value;
      if (typeof value === 'string') {
        const lowered = value.trim().toLowerCase();
        if (lowered === 'true') return true;
        if (lowered === 'false') return false;
      }
      return undefined;
    }
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    case 'stringArray':
      return Array.isArray(value) ? value : undefined;
    case 'chunks': {
      if (!Array.isArray(value)) return undefined;
      let changed = false;
      const out = value.map((chunk) => {
        if (typeof chunk !== 'object' || chunk === null || Array.isArray(chunk)) return chunk;
        const canon = canonicalizeRecord(chunk as Record<string, unknown>, REPLACE_CHUNK_SLOTS);
        if (canon !== chunk) changed = true;
        return canon;
      });
      return changed ? out : value;
    }
  }
}

/** The record key spelling a slot name, preferring the exact-case key. */
function findSlotKey(keys: readonly string[], name: string): string | undefined {
  const exact = keys.find((k) => k === name);
  if (exact !== undefined) return exact;
  const lowered = name.toLowerCase();
  return keys.find((k) => k.toLowerCase() === lowered);
}

/**
 * Canonicalise one record against a slot list: for each slot, promote the
 * first usable spelling (primary first, then aliases as listed) to the
 * primary key and drop the other spellings. A call that already uses the
 * primary key is unchanged; a call with both spellings keeps the primary
 * value (the executor's preference) and drops the ignored one. Returns
 * the original record when nothing changed.
 */
function canonicalizeRecord(
  record: Record<string, unknown>,
  specs: readonly ToolArgSlot[],
): Record<string, unknown> {
  let out = record;
  let changed = false;
  for (const spec of specs) {
    const keys = Object.keys(out);
    const candidates: string[] = [];
    for (const name of [spec.primary, ...spec.aliases]) {
      const hit = findSlotKey(keys, name);
      if (hit !== undefined && !candidates.includes(hit)) candidates.push(hit);
    }
    if (candidates.length === 0) continue;
    let winnerKey: string | undefined;
    let winnerValue: unknown;
    for (const k of candidates) {
      const v = slotValue(spec, out[k]);
      if (v !== undefined) {
        winnerKey = k;
        winnerValue = v;
        break;
      }
    }
    if (winnerKey === undefined) continue;
    const matchSet = new Set(candidates);
    if (winnerKey === spec.primary && candidates.length === 1 && out[spec.primary] === winnerValue) continue;
    const next: Record<string, unknown> = {};
    for (const k of Object.keys(out)) {
      if (!matchSet.has(k)) next[k] = out[k];
    }
    next[spec.primary] = winnerValue;
    out = next;
    changed = true;
  }
  return changed ? out : record;
}

/**
 * Canonicalise one tool call's args: for each of the tool's slots,
 * promote the first usable spelling to the primary key and drop the
 * other spellings, matching keys case-insensitively. Applied by the
 * executor before execution (so it is also the fingerprint: a call
 * that already uses the primary keys is unchanged). Non-record args
 * and tools outside the table pass through untouched. Exported for
 * tests.
 */
export function canonicalizeToolArgs(name: string, args: unknown): unknown {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  const specs = TOOL_ARG_SLOTS[name];
  if (!specs) return args;
  return canonicalizeRecord(args as Record<string, unknown>, specs);
}

/** Fingerprint of one tool call: name + stable args (Qwen's tool-call fingerprint, same idea). */
export function toolCallFingerprint(call: ToolCallIdentity): string {
  return `${call.name}(${stableStringify(canonicalizeToolArgs(call.name, call.args))})`;
}

/** Fingerprint of a whole round's batch, in call order. */
export function batchFingerprint(calls: readonly ToolCallIdentity[]): string {
  return calls.map(toolCallFingerprint).join('\n');
}

/** The identity of an OpenAI-shape native call (`{function:{name,arguments}}`). */
export function nativeToolCallIdentity(call: {
  function: { name: string; arguments: string };
}): ToolCallIdentity {
  let args: unknown = call.function.arguments;
  if (typeof args === 'string' && args.trim() !== '') {
    try {
      args = JSON.parse(args) as unknown;
    } catch {
      // Unparseable arguments stay a raw string — still fingerprintable,
      // and the executor's own parse will report the real error.
    }
  }
  return { name: call.function.name, args };
}

/**
 * Split one round's calls into first occurrences + duplicates (same
 * name + same arguments). Qwen answers a duplicate provider call with
 * a canned response instead of re-executing it; the orchestrator does
 * the same with the first call's real result. `first` is the original
 * call object, so callers can match it by reference.
 */
export function dedupeToolCalls<T>(
  calls: readonly T[],
  fingerprint: (call: T) => string,
): { unique: T[]; duplicates: Array<{ call: T; first: T }> } {
  const seen = new Map<string, T>();
  const unique: T[] = [];
  const duplicates: Array<{ call: T; first: T }> = [];
  for (const call of calls) {
    const fp = fingerprint(call);
    const first = seen.get(fp);
    if (first !== undefined) {
      duplicates.push({ call, first });
    } else {
      seen.set(fp, call);
      unique.push(call);
    }
  }
  return { unique, duplicates };
}

/**
 * Tracks consecutive identical tool-call batches for one turn.
 * `noteBatch` returns true the moment the same non-empty batch has
 * appeared LOOP_DETECTION_REPEATS times in a row — the loop should
 * stop with reason 'loop_detected'. Any different batch, or a round
 * with no tool calls, resets the streak (Qwen's loop detection counts
 * repeated identical calls, not merely repeated tools).
 */
export interface LoopTracker {
  noteBatch(batch: string): boolean;
  /** Tool names of the last batch noted, for the stop note. */
  lastBatchToolNames(): string[];
}

export function createLoopTracker(repeats: number = LOOP_DETECTION_REPEATS): LoopTracker {
  let lastBatch = '';
  let streak = 0;
  let lastNames: string[] = [];
  return {
    noteBatch(batch: string): boolean {
      if (batch === '') {
        lastBatch = '';
        streak = 0;
        lastNames = [];
        return false;
      }
      // Tool names are the first token of each fingerprint line
      // (`name({...})`), for the human-readable stop note.
      lastNames = batch.split('\n').map((line) => line.split('(')[0]);
      if (batch === lastBatch) {
        streak += 1;
      } else {
        lastBatch = batch;
        streak = 1;
      }
      return streak >= repeats;
    },
    lastBatchToolNames(): string[] {
      return [...lastNames];
    },
  };
}

/** User-facing note appended to the turn when a loop is detected. */
export function loopDetectedNote(toolNames: readonly string[], repeats: number = LOOP_DETECTION_REPEATS): string {
  const names = toolNames.length > 0 ? toolNames.join(', ') : 'the same tool calls';
  return `⚠️ Stopped: the model repeated the same tool calls (${names}) ${String(repeats)} rounds in a row, so the loop stopped instead of burning more rounds. The work so far is kept — please rephrase the request or tell me the next step.`;
}
