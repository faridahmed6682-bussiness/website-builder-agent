// Parallel multi-agent BUILD stage (2026-11-29).
//
// Architecture (confirmed by the user): exactly ONE main agent — the
// Planner/Orchestrator running in the chat loop — is the only agent the user
// talks to. It understands the question, splits the work into parts, assigns
// each part to a background worker, collects and merges their results, and
// gives the final answer. Worker agents are background-only: they never talk
// to the user, never appear as separate chat agents, and only surface as
// background action steps (the same way the Architect / Executor steps do
// today). The main agent stays in charge of the whole turn.
//
// How it works: after omo_coordinate plans a build, the plan's PARTS section
// (or, failing that, its file list) is split into independent parts — each a
// DISJOINT set of files, so no two workers ever write the same file. Up to
// PARALLEL_CODERS_MAX worker coders then run AT THE SAME TIME (Promise.
// allSettled), each on its OWN API key (sticky per-agent for the run — see
// assignDistinctKeys), so parallel workers never share one key and never
// block each other on per-key rate limits (Gemini ~15 RPM per key). A 429
// still rotates that worker to its next key through the router's existing
// failover (the pin only sets the FIRST key tried). A deterministic merge
// then writes each part's files in part order, and the main loop's verify /
// reviewer machinery checks the merged result exactly as it checks files the
// main agent wrote itself (the hook attaches `modifiedFiles` to the
// omo_coordinate tool result, which both loops absorb into mutatedFiles).
//
// Fail-soft everywhere: unparseable plan / <2 parts / <2 keys / every coder
// failing -> the serial path runs unchanged (the main agent builds the files
// itself in its normal rounds). A worker that fails only fails its own
// files; the main agent finishes those. Small tasks (single file / trivial)
// never reach this code at all — splitPlanIntoParts returns null and the
// turn stays serial, with zero extra calls.
//
// Free APIs only, and the user's 2026-12-02 decision: TOOL CALLING runs
// on the cheap model, CODE WRITING runs on Hydrogen. The parallel coders
// WRITE code, so they run on the CODING chain (codingChain() — Hydrogen
// first, with its fallbacks); the tool loop stays on the cheap chain.
// The cheap chain is only the retry fallback for a failed coder, so a
// coding-chain outage never fails the build outright. Models are never
// hardcoded — the router's live chain decides. No key or token value is
// ever logged (only key ids / provider names).
import fs from 'fs/promises';
import path from 'path';
import { chatOnce, cheapChain, codingChain } from './llmClient.ts';
import { antigravityCoderFn } from './antigravityCoder.ts';
import { KARPATHY_GUIDELINES } from './karpathyGuidelines.ts';
import { planSliceForPart, SITE_ASSET_EXTENSIONS, normalizePlanFile, parsePlanFileList, extractPlanFiles } from './planFile.ts';
/** Re-exported for existing importers — the set itself lives in planFile.ts (R1 L13). */
export { SITE_ASSET_EXTENSIONS };
import { listRouterKeys, type RouterKey, type RouterProvider } from '../router/keys.ts';
import { isKeyPoolReadFailed } from './userKeyPools.ts';
import { keyFingerprint, leaseKey, releaseKey } from './keyState.ts';
import { executeServerTool, type ToolExecutionContext } from './geminiService.ts';
import { ownerKeyForPairing, projectDirStem } from './sessionOwnership.ts';
import { deployHtmlFile } from './websiteDeployer.ts';
import { addLlmStep, costTierOfModel, estimateTokens, type TurnUsage } from './usage.ts';
import { heapLimitSummary, logMemoryUsage, oldSpaceCeilingMB } from './memoryInstrumentation.ts';
import { isTurnTimeLimitEnforced } from './verifyEscalation.ts';
import { isSecretPath } from './secretDenyList.ts';
import { KEY_LEASE_TTL_MS } from './keyState.ts';
import {
  AIDER_EDIT_FORMAT_INSTRUCTIONS,
  applyAiderEdits,
  parseAiderEdits,
  stripViewFileLineNumbers,
  type AiderEdit,
} from './aiderEditFormat.ts';

/** Parallel coder cap — default 4, tunable via PARALLEL_CODERS_MAX (1..8). */
export const PARALLEL_CODERS_MAX: number = (() => {
  const n = Number.parseInt(process.env.PARALLEL_CODERS_MAX || '4', 10);
  if (!Number.isFinite(n)) return 4;
  return Math.min(8, Math.max(1, n));
})();

/**
 * Memory-aware coder cap (2026-12-10 memory-fix round, S1 — the PRIMARY
 * fix for the 2026-12-10 14:51 Render exit 134 OOM).
 *
 * The incident turn spawned 4 coders at heapUsed ~88 MB; heap climbed to
 * 162–178 MB and the process died at the 256 MB heap limit. Until now
 * the coder count was decided by plan shape + key availability only, with
 * no memory input anywhere on the path.
 *
 * How many coders may run CONCURRENTLY right now, given current heap:
 *
 *   ceiling  = old-space size (oldSpaceCeilingMB — the `--max-old-space-
 *              size` value, 256 MB on Render). CRITICALLY NOT
 *              `heap_size_limit`: R4 measured heap_size_limit ≈ 448 MB
 *              under `--max-old-space-size=256` while the process dies
 *              at ~256 MB — using it would read ~190 MB of headroom
 *              that does not exist.
 *   target   = 70% of the ceiling — planned coder memory must never push
 *              heap past this line.
 *   reserve  = per concurrent coder: Antigravity 64 MB (whole snapshot
 *              tarball buffered in heap + full file contents + joined
 *              mega-string — R1 §2.3), chat 32 MB (whole non-streaming
 *              response buffered several times over — R1 §2.2).
 *   affordable = floor(max(0, target - heapUsed) / reserve)
 *
 * Returns 0 when heapUsed is already at/above 70% of the ceiling, or
 * when the headroom below the 70% line is smaller than one coder's
 * reserve, or when other in-flight runs have reserved every slot
 * (R2-P2-S02-M2) — the caller must NOT launch coders at all then
 * (tryRunParallelBuild returns null so the serial main-agent path
 * builds the files). Otherwise the result is clamped to
 * 1..PARALLEL_CODERS_MAX. Only runParallelCoders' direct-caller path
 * falls back to waves of 1 on a heap-driven 0 cap, knowingly spending
 * the safety margin below the ceiling rather than waiting for
 * headroom; a tryRunParallelBuild-originated run defers instead
 * (R2-P2-S02-M1).
 *
 * Worked example at the incident's numbers (ceiling 256 MB, heapUsed
 * 88 MB, Antigravity): floor((179 - 88) / 64) = 1 — the turn runs its
 * parts in waves of 1 instead of 4 concurrent snapshot downloads.
 * R2-P1-S02-L1: at heapUsed 150 MB the same math gives
 * floor((179 - 150) / 64) = 0 — nothing fits below the line, so this
 * returns 0 (the old Math.max(1, …) clamp launched a coder the reserve
 * math says does not fit, spending the safety margin by design).
 */
export function memoryAwareCoderCap(coderEngine?: CoderEngine): number {
  // R2-P2-S02-M2 + R2-P3-S02-M1: subtract the MB other in-flight runs
  // have reserved — the cap is a process-wide budget on the single
  // Render instance, not a per-run allowance every concurrent run may
  // spend in full. Accounting is in MB, not slots: an Antigravity
  // coder reserves 64 MB and a chat coder 32 MB, so subtracting a
  // plain slot count under-subtracted Antigravity reservations from a
  // chat run's cap (and over-subtracted the reverse).
  return memoryCoderCapFromHeadroom(heapHeadroomMB(), reservedCoderMB, coderEngine, reservedCoderSlots);
}

/** Per-coder heap reserve for an engine (see the cap docstring). */
function coderReserveMB(coderEngine?: CoderEngine): number {
  return coderEngine === 'antigravity' ? 64 : 32;
}

/** MB between current heapUsed and the 70%-of-ceiling planning line. */
function heapHeadroomMB(): number {
  const ceilingMB = oldSpaceCeilingMB();
  const heapUsedMB = process.memoryUsage().heapUsed / 1048576;
  return ceilingMB * 0.70 - heapUsedMB;
}

/**
 * Pure cap math (R2-P3-S02-M1): how many coders of `coderEngine` fit
 * in `headroomMB` once `reservedMB` already promised to other runs is
 * subtracted. The PARALLEL_CODERS_MAX concurrency clamp is also
 * process-wide: `reservedSlots` coders already running in other runs
 * count against it, so two runs cannot each launch a full cap when
 * heap headroom is plentiful (the slot-count subtraction this
 * replaced provided that bound implicitly). Exported so the
 * mixed-engine accounting is testable without filling the heap.
 */
export function memoryCoderCapFromHeadroom(headroomMB: number, reservedMB: number, coderEngine?: CoderEngine, reservedSlots = 0): number {
  const affordable = Math.floor(Math.max(0, headroomMB - Math.max(0, reservedMB)) / coderReserveMB(coderEngine));
  return Math.min(Math.max(0, PARALLEL_CODERS_MAX - Math.max(0, reservedSlots)), affordable);
}

/** Heap-only cap, before other runs' reservations (M2). */
function rawMemoryCoderCap(coderEngine?: CoderEngine): number {
  return memoryCoderCapFromHeadroom(heapHeadroomMB(), 0, coderEngine);
}

/**
 * R2-P2-S02-M2 + R2-P3-S02-M1: process-wide reserved coder memory. A
 * run reserves its wave's MB synchronously before launching (no await
 * between the cap read and the reservation, so two runs cannot both
 * claim the same headroom) and releases them when the wave settles.
 * memoryAwareCoderCap subtracts this counter, so concurrent runs —
 * including mixed-engine runs — share the one heap budget instead of
 * each launching a full cap. The slot count is kept alongside for
 * observability/tests; the MB figure is the one the cap math uses.
 */
let reservedCoderMB = 0;
let reservedCoderSlots = 0;
/** Test-only: slots currently reserved by in-flight waves. */
export function reservedParallelCoderSlots(): number {
  return reservedCoderSlots;
}
/** Test-only: MB currently reserved by in-flight waves. */
export function reservedParallelCoderMB(): number {
  return reservedCoderMB;
}

/**
 * R2-P3-S02-M2: FIFO queue of runs waiting for reservation headroom.
 * Without it the slot holder re-acquired synchronously between waves
 * (release in the wave finally, next acquire before any await), so a
 * waiting run's poll timer could never fire in the gap and it starved
 * for the holder's entire wave sequence while holding its leases and
 * claim. Now a run that cannot claim headroom queues, later acquirers
 * (including the holder's next wave) queue behind it, and a release
 * wakes the head of the queue. The wait is also bounded
 * (reservationWaitMs) and stops on cancellation / turn deadline, so a
 * waiter defers to the serial main agent instead of holding its
 * leases indefinitely.
 */
interface SlotWaiter { wake: () => void }
const slotWaitQueue: SlotWaiter[] = [];
function wakeSlotQueueHead(): void {
  slotWaitQueue[0]?.wake();
}

/** Per-worker output cap — matches the per-round loop cap (STEP 10). */
export const PARALLEL_CODER_MAX_TOKENS = 8000;
/** Hard ceiling for the scaled per-part cap (H13) — a part never asks for
 * more than this in one call, however many files it carries. */
export const PARALLEL_CODER_MAX_TOKENS_CAP = 32000;
/** Per-part output cap (H13): the flat 8000-token cap truncated any part
 * with more than ~2 files deterministically, and the retry repeated the
 * same cap. Scale with part size — one 8000-token budget per 2 files —
 * capped at the ceiling above. */
export function parallelCoderMaxTokensForPart(fileCount: number): number {
  const n = Math.max(1, Math.floor(fileCount) || 1);
  return Math.min(PARALLEL_CODER_MAX_TOKENS * Math.ceil(n / 2), PARALLEL_CODER_MAX_TOKENS_CAP);
}
/** Per-worker call timeout — inside chatOnce's 5s..120s clamp. */
export const PARALLEL_CODER_TIMEOUT_MS = 90000;
/** H1: view_file caps a read with no range args at 160 lines, so the
 * merge-path Aider read passes an explicit EndLine past any real file —
 * an EndLine arg disables the cap entirely (geminiService.ts), and the
 * stripper tolerates the trailer if a capped read ever slips through. */
const AIDER_MERGE_VIEW_END_LINE = 1000000;

/** Architecture for one build (M31): the plan's ARCHITECTURE: section —
 * design tokens, file specs, verification criteria — not a blind
 * 3000-char prefix of the plan (which was usually the introduction, cut
 * off before the design). Falls back to the plan prefix when the plan
 * carries no ARCHITECTURE: section. */
export function extractArchitecture(planText: string): string {
  const text = planText || '';
  const start = text.search(/^ARCHITECTURE:\s*/im);
  if (start >= 0) {
    const after = text.slice(start).replace(/^ARCHITECTURE:\s*/i, '');
    const end = after.search(/^(?:FILE OPERATIONS|PARTS):/im);
    const section = (end >= 0 ? after.slice(0, end) : after).trim();
    if (section.length >= 40) return section.slice(0, 3000);
  }
  return text.slice(0, 3000);
}

/** One-line per-file contracts from the plan's FILE OPERATIONS: section
 * (M31): a line that names a file usually states what that file must do
 * (`index.html — hero + product grid, links shop.js`). Returned keyed by
 * the plan-normalised file path; the caller appends the lines for the
 * files actually planned. */
export function extractFileContracts(planText: string): Map<string, string> {
  const out = new Map<string, string>();
  const text = planText || '';
  const start = text.search(/^FILE OPERATIONS:/im);
  if (start < 0) return out;
  const after = text.slice(start).replace(/^FILE OPERATIONS:\s*/i, '');
  const end = after.search(/^PARTS:/im);
  const section = end >= 0 ? after.slice(0, end) : after;
  // A FILE OPERATIONS line may name several files ("create a, b, c.") or
  // one file per contract ("a — hero + grid. b — cards."). Split each
  // line at every file token: the contract for a file is the prose up to
  // the NEXT file token, so a bare file list yields no contracts at all
  // (the old code took only the first token and swallowed the other
  // filenames on the line as that file's "contract" — leaking other
  // parts' files into a coder's prompt, cp-plan-file-proof §5).
  // Trailing sentence punctuation is stripped, so the contract reads as
  // a phrase ("dark nav, Bengali links"), which the Show-details
  // per-file lines pin exactly.
  const fileRe = /([\w./\\-]+\.(?:tsx|ts|jsx|js|css|html|json|svg|xml|webmanifest|md))\b/gi;
  for (const line of section.split('\n')) {
    const toks = [...line.matchAll(fileRe)];
    for (let i = 0; i < toks.length; i++) {
      const tok = toks[i]!;
      const f = normalizePlanFile(tok[1]!);
      if (!f || out.has(f)) continue;
      const segStart = (tok.index ?? 0) + tok[0].length;
      const segEnd = i + 1 < toks.length ? (toks[i + 1]!.index ?? line.length) : line.length;
      const contract = line.slice(segStart, segEnd).replace(/^[\s\-–—:•,;]+/, '').replace(/[\s.,;]+$/, '').trim().slice(0, 160);
      if (contract) out.set(f, contract);
    }
  }
  return out;
}

export interface BuildPart {
  title: string;
  files: string[];
}

export interface ParallelCoderPartResult {
  title: string;
  files: string[];
  keyId: string;
  /** Optional Gmail/account group label (name only, never key/fingerprint). */
  groupName?: string;
  provider: string;
  model: string;
  status: 'done' | 'failed' | 'skipped';
  durationMs: number;
  startedAt: number;
  endedAt: number;
  /** Tokens this coder spent (0 when the call failed before reporting —
   * never invented). `estimated` is true only when the provider gave no
   * usage and the numbers are a character-count estimate. */
  promptTokens: number;
  completionTokens: number;
  estimated: boolean;
  /** True when this part needed its one retry (first attempt wrote
   * nothing). The retry runs on the cheap chain with a different key. */
  retried?: boolean;
  /** Why the part ultimately wrote nothing (diagnosis hint or call
   * error) — surfaced in the enforced-fallback error so the next
   * failure is diagnosable from the chat UI. When both attempts ran,
   * the first attempt's reason is preserved alongside the retry's
   * (M28), never overwritten. */
  failureReason?: string;
  /** Per-file reason (M28): the distinct failure per file, so a part
   * that failed on a write denial does not hide behind one file's
   * parser diagnosis. */
  perFileReasons?: Record<string, string>;
  /** First ~500 chars of the coder's last raw output (empty when the
   * call itself failed) — attached to the enforced-fallback error. */
  rawPreview?: string;
}

export interface ParallelBuildResult {
  ran: boolean;
  cancelled: boolean;
  parts: ParallelCoderPartResult[];
  writtenFiles: string[];
  failedFiles: string[];
  skippedFiles: string[];
  /** BVF §1 step 5: scaffold files the raw plan named but no parsed part
   * owned (planned-but-unassigned) — surfaced in the post-build note so
   * the main agent writes them itself instead of never hearing of them. */
  unassignedPlanFiles?: string[];
  previewUrl?: string;
  deployedHtml?: string;
  startedAt: number;
  endedAt: number;
}

// ---------------------------------------------------------------------------
// Per-turn guard: the parallel build runs at most once per turn. The exec
// context is rebuilt on key rotation, so a module-level session set (cleared
// at turn start in handleOrchestratedChat) is the durable guard; the
// execCtx flag is the fast path inside one loop invocation.
// ---------------------------------------------------------------------------
const parallelBuildRanSessions = new Set<string>();
/** R3 MEMORY L8: the set had no cap — one string per session that ever
 * ran a parallel build, cleared only when that session's next turn
 * starts, so a session whose turn crashes before clearing leaves its
 * entry forever. 500 entries is far past any live session count on a
 * single Render instance; oldest first, so the guard stays correct
 * for every session that is actually still alive. */
export const PARALLEL_BUILD_MAX_SESSIONS = 500;

/** Test-only: how many sessions the guard currently tracks. */
export function parallelBuildRanSessionCount(): number {
  return parallelBuildRanSessions.size;
}

export function hasParallelBuildRun(sessionId?: string): boolean {
  return !!sessionId && parallelBuildRanSessions.has(sessionId);
}
export function markParallelBuildDone(sessionId?: string): void {
  if (sessionId) parallelBuildRanSessions.add(sessionId);
  // R3 MEMORY L8: bound the set — evict the oldest session when over
  // the cap (Set iteration order is insertion order).
  while (parallelBuildRanSessions.size > PARALLEL_BUILD_MAX_SESSIONS) {
    const oldest = parallelBuildRanSessions.values().next().value;
    if (oldest === undefined) break;
    parallelBuildRanSessions.delete(oldest);
  }
}
export function clearParallelBuildForSession(sessionId?: string): void {
  if (sessionId) parallelBuildRanSessions.delete(sessionId);
}

/**
 * R2-P2-S02-L1: sessions with a parallel build IN FLIGHT right now.
 * The once-per-turn guard used to be checked at entry but only marked
 * after the whole run, so two concurrent invocations for one session
 * (or two session-less calls sharing the standalone holder) both ran.
 * tryRunParallelBuild claims its session synchronously at entry and
 * releases the claim on every serial-return/throw path; a completed
 * run converts the claim into the done-mark above.
 */
const parallelBuildInFlight = new Set<string>();
/** Test-only: whether a session's parallel build is in flight. */
export function hasParallelBuildInFlight(sessionId?: string): boolean {
  return parallelBuildInFlight.has(sessionId || '__standalone__');
}

// ---------------------------------------------------------------------------
// Plan splitting
// ---------------------------------------------------------------------------
// R1 L13: SITE_ASSET_EXTENSIONS is the single shared set in planFile.ts
// — this module imports it instead of keeping its own copy. The protected
// check is the SESSION-AWARE isProtectedWorkspaceFile (same file): a plan
// naming projects/<session>/package.json is allowed here exactly as
// planFile's sanity check allows it there, while a bare or repo-root
// package.json stays refused. The old unconditional PROTECTED_FILES
// rejection dropped every session package.json before the prefix check
// and silently left fresh React builds without one.

/** Session-target key for dedupe (M34): two spellings of one file
 * (`src/index.css` vs `projects/<session>/src/index.css`, bare
 * `products.html` vs `projects/products.html`) map to the same disk
 * target — dedupe on the target, never on the plan string. */
function sessionTargetKey(f: string, sessionId?: string): string {
  // R2-P2-S02-L6: case variants of one target are the same file for
  // dedupe/merge purposes — key on the lowercased session target.
  return sessionFileTarget(f, sessionId).toLowerCase();
}

// R2-P2-S17-M2: normalizePlanFile lives in planFile.ts (imported
// above) — the duplicate copy here diverged from planFile's
// extractor/parser, so tasks.md and the coders disagreed on files.

// R2-P2-S17-M2: one PARTS file-list parser, in planFile.ts.
const parsePartFileList = parsePlanFileList;

/** Scaffold files the planner prompt requires for a fresh React build
 * (plan §1: package.json, vite.config.ts, tsconfig.json, index.html,
 * src/main.tsx, src/index.css). */
export const PLAN_SCAFFOLD_FILES = ['package.json', 'vite.config.ts', 'tsconfig.json', 'index.html', 'src/main.tsx', 'src/index.css'] as const;

/** BVF-1 / Pass3 F3b: a part that owns the React scaffold core
 * (>= 4 of PLAN_SCAFFOLD_FILES, session-target or bare spelling) is
 * ONE coder's job — its files are interdependent (package.json /
 * vite.config / tsconfig / index.html / main / css, plus the core
 * types/data the planner grouped with them). The F3b rebalance dealt
 * the live 8-file scaffold part down to 5-6 files, moving
 * src/main.tsx / src/types / src/data to a shop-components coder:
 * the scaffold coder no longer owned the entry chain it must keep
 * consistent, exactly the Swapnopur shape BVF-1 pins. Rebalancing
 * therefore preserves a scaffold part intact (title + every file)
 * and deals only the remaining files among the other parts. */
function scaffoldPartIndex(parts: BuildPart[]): number {
  const core = new Set<string>(PLAN_SCAFFOLD_FILES);
  return parts.findIndex((p) => {
    let hits = 0;
    for (const f of p.files) {
      const rel = f.replace(/^projects\/[^/]+\//, '');
      if (core.has(rel)) hits++;
    }
    return hits >= 4;
  });
}

/** Split a plan's files into at most `count` parts, keeping every file
 * covered without ballooning one part (H13): files are dealt contiguously
 * (mention/cohesion order preserved) instead of folding extras into the
 * last part. A scaffold part (above) is preserved intact and only the
 * remaining files are dealt. */
function balanceParts(parts: BuildPart[], count: number, forceRebalance = false): BuildPart[] {
  if (!forceRebalance && parts.length <= count) return parts;
  const allFiles = parts.flatMap((p) => p.files);
  const targetCount = Math.min(count, allFiles.length);
  if (targetCount <= 0) return parts;
  const scaffoldIdx = targetCount >= 2 ? scaffoldPartIndex(parts) : -1;
  const scaffold = scaffoldIdx >= 0 ? parts[scaffoldIdx] : null;
  const restFiles = scaffold
    ? parts.flatMap((p, i) => (i === scaffoldIdx ? [] : p.files))
    : allFiles;
  // With a scaffold part kept whole, the other parts share the rest;
  // never deal an empty part when the rest cannot fill the slots.
  const restCount = scaffold
    ? Math.min(targetCount - 1, restFiles.length)
    : targetCount;
  if (scaffold && restCount <= 0) return [scaffold];
  // Deal the files so ALL parts stay non-empty (a ceil-sized chunk
  // would collapse 6 files into 3 parts of 2, breaking the cap the
  // proofs assert): first `rem` parts take base + 1, the rest base.
  const base = Math.floor(restFiles.length / restCount);
  const rem = restFiles.length % restCount;
  const dealt: BuildPart[] = [];
  let at = 0;
  for (let i = 0; i < restCount; i++) {
    const size = base + (i < rem ? 1 : 0);
    const files = restFiles.slice(at, at + size);
    at += size;
    if (files.length) dealt.push({ title: '', files });
  }
  // Scaffold keeps its original position/title; dealt parts fill the
  // other slots in order. R1 L8: dealt titles are regenerated from
  // the dealt files — the old code kept positional titles, so a part
  // titled "Part 1: index.html, products.html" could end up owning
  // different files after the re-deal.
  const kept: BuildPart[] = [];
  let dealtAt = 0;
  const total = dealt.length + (scaffold ? 1 : 0);
  for (let i = 0; i < total; i++) {
    if (scaffold && i === Math.min(scaffoldIdx, total - 1)) {
      kept.push({ title: scaffold.title, files: [...scaffold.files] });
    } else {
      const part = dealt[dealtAt++];
      kept.push({ title: `Part ${String(i + 1)}: ${part.files.join(', ')}`, files: part.files });
    }
  }
  // Identity deal (e.g. scaffold preserved + the rest already one
  // part): keep the planner's part titles — renaming "Shop
  // Components" to a file list loses the part's identity for no gain.
  if (
    kept.length === parts.length
    && kept.every((k, i) => k.files.length === parts[i].files.length
      && k.files.every((f, j) => f === parts[i].files[j]))
  ) return parts;
  return kept;
}

/** Mine every file the plan text names (M30 rules: projects//src/-prefixed
 * paths plus bare site-asset names), normalised + deduped on the session
 * target. R2-P2-S17-M2: delegates to planFile.extractPlanFiles — the ONE
 * miner — so the parallel build and tasks.md list exactly the same files
 * (the two copies had diverged on extensions/bare names/case). */
function minePlanFiles(planText: string, sessionId?: string): string[] {
  return extractPlanFiles(planText, sessionId);
}

/**
 * BVF §1 step 5: scaffold files the raw plan text names but no parsed
 * part owns — the silent path where the normaliser drops a bare scaffold
 * name (package.json) before any coder ever sees it. Compares the RAW
 * plan text against the parsed parts on the session target, and mines the
 * raw text WITHOUT normalizePlanFile: that function's protected-file
 * rejection is exactly what drops the names, so routing the comparison
 * through it would reproduce the silence this exists to catch. Returns
 * session-target paths (projects/<session>/package.json, …) so the
 * caller can tell the main agent exactly where to write them.
 */
export function findUnassignedScaffoldFiles(planText: string, parts: BuildPart[], sessionId?: string): string[] {
  const assigned = new Set<string>();
  for (const p of parts) {
    for (const f of p.files) assigned.add(sessionTargetKey(f, sessionId));
  }
  const found: string[] = [];
  const seen = new Set<string>();
  for (const name of PLAN_SCAFFOLD_FILES) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Optional projects/<session>/ prefix; the name must not be the tail
    // of a longer path (src/vite.config.ts is not the root scaffold) or
    // of a longer word (my-package.json is not package.json).
    const re = new RegExp(`(?:^|[^A-Za-z0-9_./-])((?:projects\\/[A-Za-z0-9_-]+\\/)?${escaped})(?![A-Za-z0-9_.-])`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(planText))) {
      // C18-L8: a foreign session's projects/<other>/… mention is not
      // this session's unassigned file; preserve the plan's casing in
      // the returned target (dedupe stays on the lowercased key).
      const prefixed = /^projects\/([^/]+)\//.exec(m[1]);
      if (prefixed && (!sessionId || prefixed[1] !== projectDirStem(sessionId))) continue;
      const target = sessionTargetKey(m[1], sessionId);
      if (assigned.has(target) || seen.has(target)) continue;
      seen.add(target);
      found.push(sessionFileTarget(m[1], sessionId));
    }
  }
  return found;
}

/**
 * Split a planner's plan text into independent build parts (disjoint file
 * sets). Prefers the structured PARTS: section the planner prompt asks for;
 * falls back to grouping the FILE OPERATIONS file list (contiguous chunks).
 * Returns null when the build cannot be split (>=2 independent parts with
 * >=1 file each) — the caller then keeps the existing serial path.
 */
export function splitPlanIntoParts(planText: string, maxParts: number = PARALLEL_CODERS_MAX, sessionId?: string): BuildPart[] | null {
  if (!planText || !planText.trim()) return null;
  const parts: BuildPart[] = [];

  // 1) Structured PARTS: section.
  const partsIdx = planText.search(/^PARTS:\s*$/im);
  if (partsIdx >= 0) {
    const section = planText.slice(partsIdx);
    const lines = section.split('\n').slice(1);
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      // A new top-level section header ends the PARTS block.
      if (/^[A-Z][A-Z _-]{2,}:\s*$/.test(line)) break;
      if (/^\s*none\s*$/i.test(line)) return null; // planner: cannot be split
      // M29: accept the variants planners actually emit — `:` instead of
      // the dash, an optional `files:` label, bullet markers, and the file
      // list on the NEXT line.
      const m = line.match(/^\s*(?:\d+[.)]|[-*•])\s*(.+?)\s*[—–\-:]\s*(?:files?\s*:)?\s*(.+)$/i);
      if (m) {
        const files = parsePartFileList(m[2], sessionId);
        if (files.length) parts.push({ title: m[1].trim().slice(0, 80), files });
        continue;
      }
      const titleOnly = line.match(/^\s*(?:\d+[.)]|[-*•])\s*(.+?)\s*[—–\-:]?\s*(?:files?\s*:)?\s*$/i);
      if (titleOnly && li + 1 < lines.length && /[.](?:html|css|js|ts|tsx|jsx|json|svg|xml|webmanifest|md)\b/i.test(lines[li + 1])) {
        const files = parsePartFileList(lines[li + 1], sessionId);
        if (files.length) {
          parts.push({ title: titleOnly[1].trim().slice(0, 80), files });
          li++;
        }
      }
    }
    if (parts.length < 2) {
      console.warn(`[parallel-build] PARTS section yielded ${String(parts.length)} part(s) — falling back to file-list chunking`);
    }
  }

  // 2) Fallback: group the plan's file list into contiguous chunks.
  if (parts.length < 2) {
    const found = minePlanFiles(planText, sessionId);
    if (found.length < 2) return null;
    // M30: group by cohesion — same-directory files stay together, and
    // shared root-level assets (shop.js, shop.css, posts.json) ride with
    // the part holding index.html, else the first part.
    const dirOf = (f: string): string => {
      const i = f.lastIndexOf('/');
      return i < 0 ? '' : f.slice(0, i);
    };
    const isSharedAsset = (f: string): boolean => !f.includes('/') && /\.(?:js|css|json)$/i.test(f);
    const shared = found.filter(isSharedAsset);
    const rest = found.filter((f) => !isSharedAsset(f));
    rest.sort((a, b) => {
      const d = dirOf(a).localeCompare(dirOf(b));
      return d !== 0 ? d : a.localeCompare(b);
    });
    // B18-L5: shared-only / one-rest plans still split evenly instead
    // of degenerating to serial or piling every asset on one part;
    // chunk sizes differ by at most one (dealt, not ceil-chunked).
    if (rest.length <= 1) {
      const all = [...rest, ...shared];
      const target = Math.min(maxParts, all.length);
      if (target < 2) return null;
      const dealt: BuildPart[] = Array.from({ length: target }, (_, i) => ({ title: `Part ${String(i + 1)}`, files: [] as string[] }));
      all.forEach((f, i) => dealt[i % target].files.push(f));
      for (const part of dealt) part.title = `Part ${String(dealt.indexOf(part) + 1)}: ${part.files.join(', ')}`;
      return dealt.filter((part) => part.files.length > 0);
    }
    const target = Math.min(maxParts, rest.length);
    const base = Math.floor(rest.length / target);
    const rem = rest.length % target;
    const chunked: BuildPart[] = [];
    let at = 0;
    for (let i = 0; i < target; i++) {
      const size = base + (i < rem ? 1 : 0);
      const files = rest.slice(at, at + size);
      at += size;
      chunked.push({ title: `Part ${String(i + 1)}: ${files.join(', ')}`, files });
    }
    if (shared.length && chunked.length > 0) {
      const homeIdx = Math.max(0, chunked.findIndex((p) => p.files.some((f) => /(^|\/)index\.html$/i.test(f))));
      // C18-L1: shared assets ride with index.html only up to the fair
      // part size — 2 rest files + 20 shared assets used to make one
      // 21-file part. Overflow deals round-robin to the other parts.
      const fairSize = Math.ceil((rest.length + shared.length) / chunked.length);
      // M30: home always has room for the shared js+css pair.
      const homeCap = Math.max(fairSize, chunked[homeIdx].files.length + 2);
      const capFor = (idx: number): number => idx === homeIdx ? homeCap : fairSize;
      let dealIdx = homeIdx;
      // M30 cohesion first: shared .js/.css ride with index.html
      // before other shared assets fill the fair size.
      const orderedShared = [...shared].sort((a, b) =>
        Number(/\.(?:js|css)$/i.test(b)) - Number(/\.(?:js|css)$/i.test(a)));
      for (const f of orderedShared) {
        let guard = 0;
        while (chunked[dealIdx].files.length >= capFor(dealIdx) && guard++ < chunked.length) {
          dealIdx = (dealIdx + 1) % chunked.length;
        }
        chunked[dealIdx].files.push(f);
        if (chunked[dealIdx].files.length >= capFor(dealIdx)) dealIdx = (dealIdx + 1) % chunked.length;
      }
      for (const part of chunked) part.title = `Part ${String(chunked.indexOf(part) + 1)}: ${part.files.join(', ')}`;
    }
    return chunked;
  }

  // Dedupe files across parts (first part wins, on the session target —
  // M34); drop emptied parts.
  const seenFiles = new Set<string>();
  const deduped: BuildPart[] = [];
  for (const p of parts) {
    const files = p.files.filter((f) => {
      const key = sessionTargetKey(f, sessionId);
      if (seenFiles.has(key)) return false;
      seenFiles.add(key);
      return true;
    });
    if (files.length) deduped.push({ title: p.title, files });
  }
  if (deduped.length < 2) return null;
  // Union (2026-12-06): files the plan names anywhere (FILE OPERATIONS,
  // ARCHITECTURE) but no PARTS entry covers must still reach a coder —
  // otherwise they are silently never written (the live e-commerce build
  // lost package.json / index.html / src/main.tsx / src/index.css this
  // way: PARTS parsed cleanly with 17 files, so the fallback above never
  // ran). Append them as one extra part; the maxParts cap below deals
  // them evenly when over the cap.
  const missing: string[] = [];
  for (const f of minePlanFiles(planText, sessionId)) {
    const key = sessionTargetKey(f, sessionId);
    if (seenFiles.has(key)) continue;
    seenFiles.add(key);
    missing.push(f);
  }
  if (missing.length > 0) {
    deduped.push({ title: `Scaffold & remaining files: ${missing.join(', ')}`, files: missing });
  }
  // H13: cap parts by dealing files evenly across them, not by folding
  // extras into the last part (which made one coder carry the whole shop).
  if (deduped.length > maxParts) return balanceParts(deduped, maxParts);
  // B18-M7: rebalance a lopsided plan even at the cap (10/1/1/1, or a
  // huge missing-file union part) — waves reuse keys.
  const sizes = deduped.map((p) => p.files.length);
  const skew = Math.max(...sizes) - Math.min(...sizes);
  if ((deduped.length >= 3 && Math.max(...sizes) >= 6 && skew >= 3) || (deduped.length === 2 && Math.max(...sizes) >= 8 && skew >= 3)) return balanceParts(deduped, deduped.length, true); // C18-L1: 2-part 10/1 rebalances; a scaffold part keeps identity inside balanceParts (BVF-1, incl. the 8-file live scaffold)
  return deduped;
}

// ---------------------------------------------------------------------------
// Distinct-key assignment
// ---------------------------------------------------------------------------
/**
 * Assign one DISTINCT Gemini key per part (Gemini-first, standing rule
 * 2026-12-02: Groq/OpenRouter are used ONLY when zero Gemini keys are
 * available, so parallel workers never take a non-Gemini key while a
 * Gemini key is free). listRouterKeys sorts ready keys (no cooldown)
 * before cooling-down ones, so each pick prefers a healthy key. Returns
 * fewer keys than parts when the pool is short — the caller caps the parts
 * to the keys (minimum 2, else serial).
 *
 * Phase 5: for Gemini, prefer DISTINCT project units — two keys in one
 * Google Cloud project share one 500/day budget, so giving two workers
 * keys from the same project burns the same budget twice. A Gemini key
 * whose project unit is already assigned is skipped when another key in
 * that provider's list still has a fresh unit; when no fresh unit is
 * left, the same-unit key is taken as a fallback (parallel on a shared
 * project still beats going serial). Groq (org-wide) and OpenRouter
 * (account-wide) quotas are shared across all keys, so the rule is
 * Gemini-only. An unlabeled key is its own unit
 * (`key:<fingerprint>`), so unlabeled keys never block each other.
 */
export async function assignDistinctKeys(partCount: number, holder: string = parallelBuildLeaseHolder(), ownerKey?: string, googleSub?: string | null, opts?: { geminiOnly?: boolean }): Promise<RouterKey[]> {
  const googleSubOpt = googleSub ?? undefined;
  // F11: a pool READ failure on ONE provider must not kill the run when
  // another provider has healthy keys. Remember the FIRST pool-read
  // failure, keep going to the next provider, and throw the remembered
  // coded KEY_POOL_READ_FAILED only if no provider yielded keys at all.
  // Any other list failure still reads as an empty list, as before.
  let firstPoolReadFailure: unknown = null;
  const listOrEmpty = async (provider: RouterProvider): Promise<RouterKey[]> => {
    try {
      return await listRouterKeys(provider, { leaseHolder: holder, ownerKey, googleSub: googleSubOpt });
    } catch (err: unknown) {
      if (isKeyPoolReadFailed(err) && firstPoolReadFailure === null) firstPoolReadFailure = err;
      return [] as RouterKey[];
    }
  };
  const geminiList = await listOrEmpty('gemini');
  const assigned: RouterKey[] = [];
  const seen = new Set<string>();
  // C18-L4: dedupe by key VALUE fingerprint, not id — the same key as
  // env + pool entries (different ids) must never go to two coders.
  const seenFingerprints = new Set<string>();
  const usedGroups = new Set<string>();
  const usedUnits = new Set<string>();

  while (assigned.length < partCount) {
    const chosen = await pickLeasableKey(geminiList, 'gemini', seen, usedUnits, holder, usedGroups, seenFingerprints);
    if (chosen) {
      seen.add(chosen.id);
      seenFingerprints.add(keyFingerprint(chosen.key));
      usedGroups.add(routerKeyGroup(chosen));
      usedUnits.add(routerKeyUnit(chosen));
      assigned.push(chosen);
    } else {
      break;
    }
  }

  // C18-L2: exactly one Gemini key + other providers supplements to the
  // parallel minimum (2) instead of silently staying serial. With >=2
  // Gemini keys, waves reuse them — non-Gemini keys are never taken
  // while Gemini keys can carry the run (standing Gemini-first rule).
  if (assigned.length >= 2 || assigned.length >= partCount) {
    return assigned;
  }
  // B18-M9: Antigravity leases Gemini only — never assign Groq/
  // OpenRouter keys for it (caller stays serial / explicit chat).
  if (opts?.geminiOnly) {
    if (firstPoolReadFailure !== null) throw firstPoolReadFailure;
    return assigned;
  }

  // Fallback ONLY when zero Gemini keys are available: Groq first, then OpenRouter.
  let fallbackProviderUsed: string | null = null;
  const fallbackProviders: RouterProvider[] = ['groq', 'openrouter'];
  const fallbackTarget = assigned.length === 1 ? Math.min(partCount, 2) : partCount;
  for (const provider of fallbackProviders) {
    if (assigned.length >= fallbackTarget) break;
    const list = await listOrEmpty(provider);
    while (assigned.length < fallbackTarget) {
      const chosen = await pickLeasableKey(list, provider, seen, usedUnits, holder, usedGroups, seenFingerprints);
      if (chosen) {
        // PAR-L1: the fallback provider is recorded ONLY when a key is
        // actually leased. A non-empty list whose keys are all unleasable
        // (leased elsewhere / same unit) is not a fallback — recording it
        // here would name a provider that leased nothing, e.g. groq when
        // the key that actually leased came from openrouter.
        if (!fallbackProviderUsed) fallbackProviderUsed = provider;
        seen.add(chosen.id);
        seenFingerprints.add(keyFingerprint(chosen.key));
        usedGroups.add(routerKeyGroup(chosen));
        assigned.push(chosen);
      } else {
        break;
      }
    }
  }

  if (fallbackProviderUsed && assigned.length > 0) {
    console.warn(`All Gemini keys failed — fell back to ${fallbackProviderUsed}/${assigned[0]?.id || 'key'}`);
  }

  if (assigned.length > 0) {
    // A provider supplied keys despite a remembered pool-read failure
    // elsewhere — log the failure once (no key material) and use them.
    if (firstPoolReadFailure !== null) {
      console.error('[parallel-build] A key pool read failed (KEY_POOL_READ_FAILED) but another provider supplied keys — proceeding on those keys.');
    }
    return assigned;
  }
  // No provider yielded keys: the remembered pool-read failure is the
  // honest outcome — never a silent empty key list. With no remembered
  // failure the pool is genuinely empty, so the empty list stands and
  // the caller falls back to the serial build, as before.
  if (firstPoolReadFailure !== null) throw firstPoolReadFailure;
  return assigned;
}

/** First leasable key in a provider's list, preferring keys from a fresh
 * Gmail group AND a fresh project unit before reusing either. A key leased
 * to another holder is skipped, never taken. */
async function pickLeasableKey(
  list: RouterKey[],
  provider: RouterProvider,
  seen: Set<string>,
  usedUnits: Set<string>,
  holder: string,
  usedGroups: Set<string> = new Set(),
  seenFingerprints: Set<string> = new Set(),
): Promise<RouterKey | undefined> {
  const freshGroupAndUnit: RouterKey[] = [];
  const freshGroupOnly: RouterKey[] = [];
  const sameGroupFreshUnit: RouterKey[] = [];
  const fallbackSameBoth: RouterKey[] = [];
  for (const k of list) {
    if (seen.has(k.id) || seenFingerprints.has(keyFingerprint(k.key))) continue; // C18-L4
    const freshGroup = !usedGroups.has(routerKeyGroup(k));
    const freshUnit = provider !== 'gemini' || !usedUnits.has(routerKeyUnit(k));
    if (freshGroup && freshUnit) freshGroupAndUnit.push(k);
    else if (freshGroup) freshGroupOnly.push(k);
    else if (freshUnit) sameGroupFreshUnit.push(k);
    else fallbackSameBoth.push(k);
  }
  const bucketed = [...freshGroupAndUnit, ...freshGroupOnly, ...sameGroupFreshUnit, ...fallbackSameBoth];
  const ordered = [...bucketed.filter((k) => k.cooldownUntil <= Date.now()), ...bucketed.filter((k) => k.cooldownUntil > Date.now())];
  for (const k of ordered) {
    const leased = await leaseKey(k.provider, k.key, holder, undefined, k.googleSub ?? undefined).catch(() => false);
    if (leased) return k;
  }
  return undefined;
}

/** Gmail/account group identity of a router key: `group:<group>` when
 * grouped, or `key:<fingerprint>` for an ungrouped/env key so every
 * ungrouped key is treated as its own independent group. */
export function routerKeyGroup(k: RouterKey): string {
  return k.group ? `group:${k.group}` : `key:${keyFingerprint(k.key)}`;
}

/** Phase 5 project unit of a router key: `project:<id>` for a labelled
 * key, `key:<fingerprint>` for an unlabeled key (its own unit). */
function routerKeyUnit(k: RouterKey): string {
  return k.projectId ? `project:${k.projectId}` : `key:${keyFingerprint(k.key)}`;
}

// ---------------------------------------------------------------------------
// Worker coder
// ---------------------------------------------------------------------------
export type CoderFn = (opts: {
  system: string;
  user: string;
  chain: string[];
  pinKeyId?: string;
  /**
   * Key-pin follow-up (2026-12-01): the assigned key's SHA-256
   * fingerprint — the stable cross-pool identity. The pool id is
   * positional for env keys (`gemini-env-1` router vs `env-gemini-1`
   * orchestrator for the same value), so the id pin alone cannot prove
   * the leased key is the key actually used; the fingerprint pin can.
   * The router tries the fingerprinted key first, then the rest.
   */
  pinKeyFingerprint?: string;
  /** Phase 6: the lease holder this run's keys are leased under — the
   * coder's router calls carry it so its own leased key stays
   * selectable. Custom coderFns may ignore it. */
  leaseHolder?: string;
  /** R2-P3-S02-M4: fingerprints of every key assigned to this run
   * (part keys + supplied spares), leased under leaseHolder. The
   * Antigravity adapter must never fall back onto a sibling part's
   * assigned key (distinct-key isolation) and must not release the
   * pinned key's lease — the run owns it and releases it in its
   * finally. Absent for direct adapter callers, who own their leases
   * through the adapter as before. Chat coders ignore it. */
  assignedKeyFingerprints?: string[];
  /** R1 M2: the calling pairing's owner key — the coder's router calls
   * draw only the caller's own keys (+ shared env keys). Custom
   * coderFns may ignore it; defaultCoderFn forwards it to chatOnce. */
  ownerKey?: string;
  /** 2026-12-06: the acting account's Firebase uid — the coder's
   * router calls draw the caller's own Firestore pool keys only when
   * it is threaded through (listRouterKeys reads the pool only when
   * googleSub is set). Null = signed out (fail-closed). Custom
   * coderFns may ignore it; defaultCoderFn forwards it to chatOnce. */
  googleSub?: string | null;
  maxTokens: number;
  /** Per-part call budget. Chat coders honour it as-is; the
   * Antigravity adapter floors the TOTAL part budget at its 10-minute
   * default (a remote agent cannot finish inside 90s) but draws every
   * key attempt from that one budget (R2-P2-S02-H1). */
  timeoutMs: number;
  /** Stop / turn-deadline cancellation — every engine must honour it
   * promptly, including Antigravity (R2-P2-S02-H1). */
  signal?: AbortSignal;
  perAttemptTimeoutMs?: number;
  /** A18-M4: files assigned to this part (snapshot collectors collect these first). */
  assignedFiles?: string[];
}) => Promise<{ text: string; model: string; files?: Array<{ rel: string; content: string }>; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens?: number };
  /**
   * Pool id / provider of the key the coder ACTUALLY used — the
   * Antigravity adapter reports these so the usage ledger and part
   * results stay truthful when it leases a different key than the
   * part's assigned one. Chat coders omit them (the assigned key
   * applies, and runParallelCoders falls back to it).
   */
  keyId?: string;
  provider?: string;
  /** C18-L8: group of the key actually used (name only). */
  groupName?: string;
}>;

/** Coder engine for a parallel build: plain chat coders on the coding
 * chain (default) or the Antigravity remote agent (optional per-turn
 * opt-in from the UI). Antigravity runs one interaction per part, each
 * on its own leased Gemini key, Hydrogen pinned, token-budget guarded;
 * a part it fails falls back to the cheap-chain chat retry exactly
 * like any other failed coder. */
export type CoderEngine = 'chat' | 'antigravity';

/** B18-M4/L12: normalise usage from either CoderFn shape
 * (prompt_tokens) or Antigravity shape (total_input_tokens), clamping
 * malformed numbers. Undefined when nothing usable was reported. */
export function normalizeCoderUsage(raw: unknown): { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens?: number } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const num = (...vals: unknown[]): number => {
    for (const v of vals) if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v);
    return 0;
  };
  let prompt = num(r.prompt_tokens, r.total_input_tokens, r.input_tokens);
  const completion = num(r.completion_tokens, r.total_output_tokens, r.output_tokens);
  const cached = num(r.cached_tokens, r.total_cached_tokens);
  let total = num(r.total_tokens);
  if (prompt + completion === 0 && total > 0) prompt = total;
  if (prompt + completion === 0) return undefined;
  if (total < prompt + completion) total = prompt + completion;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total, ...(cached > 0 ? { cached_tokens: cached } : {}) };
}
export function usageFromError(err: unknown): ReturnType<typeof normalizeCoderUsage> {
  if (!err || typeof err !== 'object') return undefined;
  return normalizeCoderUsage((err as { usage?: unknown }).usage);
}

const defaultCoderFn: CoderFn = (opts) =>
  chatOnce({
    // B03-H3: server-internal sub-call (turn identity still wins).
    internal: true,
    system: opts.system,
    user: opts.user,
    chain: opts.chain,
    pinKeyId: opts.pinKeyId,
    pinKeyFingerprint: opts.pinKeyFingerprint,
    leaseHolder: opts.leaseHolder,
    excludeKeyFingerprints: (opts.assignedKeyFingerprints ?? []).filter((f) => f !== opts.pinKeyFingerprint),
    ownerKey: opts.ownerKey,
    googleSub: opts.googleSub,
    maxTokens: opts.maxTokens,
    timeoutMs: opts.timeoutMs,
    overallTimeoutMs: opts.timeoutMs,
    signal: opts.signal,
    perAttemptTimeoutMs: opts.perAttemptTimeoutMs ?? Math.min(45_000, Math.max(15_000, Math.floor(opts.timeoutMs / 2))),
  });

export const CODER_SYSTEM = [
  'You are a background Coder worker in a parallel multi-agent build. You NEVER talk to the user — the main agent does that.',
  'Write ONLY the files assigned to you below. Output each file exactly in this format, nothing else:',
  '--- FILE: <path> ---',
  '<complete file content>',
  '--- END FILE ---',
  'Rules: output ONLY the file blocks (no explanation, no markdown fences, no code in chat). Write complete, working files — never truncate or summarise. Follow the shared design in the architecture spec so your files match the other parts. Do not write any file outside your assigned list.',
  'Token discipline (nonhuman): minimal correct diff, no narration, no filler, no unrequested comments/blank-line padding, and no re-printing unchanged code. Never cut validation, auth, or escaping to save tokens.',
  'Minimum-code ladder (ponytail): take the first rung that fully works — (1) does it need to exist, (2) already in this codebase, (3) stdlib/platform feature, (4) installed dependency, (5) one line, (6) otherwise the minimum code that works. No unrequested abstraction, wrapper, option, or "for later" code; deletion beats addition.',
  'If you cannot use that format, put each file in its own markdown code fence with the file path as the fence info string (```src/components/Navbar.tsx) — never mix formats in one reply.',
  '',
  // Aider SEARCH/REPLACE (diff-fenced — Aider's Gemini-family format):
  // small edits to EXISTING files as exact SEARCH/REPLACE blocks instead
  // of whole-file rewrites. The merge loop applies them (see below).
  AIDER_EDIT_FORMAT_INSTRUCTIONS,
  // Karpathy coding guidelines (karpathyGuidelines.ts) — shared with the
  // Antigravity coder so both engines follow the same four principles.
  KARPATHY_GUIDELINES,
].join('\n');

/**
 * VTJ.PRO coder-prompt pattern (vtj.pro `_docs/prompts/coder_v3.md` —
 * studied by reading, adapted here for React): the output format is
 * repeated as the LAST thing the worker reads, so it survives a long
 * architecture spec above it. Rules: SEARCH text verbatim (indentation
 * included) and exactly-once; never rewrite a whole file for a small
 * change — that is the token saving the diff format exists for.
 */
export const CODER_FORMAT_SUFFIX = [
  'Output-format reminder (read last):',
  '- NEW files: --- FILE: <path> --- whole-file blocks.',
  '- SMALL change to an EXISTING file: an Aider SEARCH/REPLACE block instead of rewriting the whole file — never rewrite a whole file for a small change.',
  '- SEARCH text must be copied verbatim from the file, indentation included, and must match exactly ONE place — include enough surrounding lines to make it unique.',
].join('\n');

/** Shared prompt prefix for every parallel coder of one build (slice 8a,
 * cache-stable ordering): task + shared architecture — byte-identical
 * across parts, so the provider's implicit cache can reuse it. The
 * per-part section is the volatile tail: coderUserPrompt appends it
 * AFTER this prefix, never before it. Exported for the prefix-stability
 * proof. */
export function coderPromptSharedPrefix(task: string, architecture: string): string {
  return [
    `Task: ${task}`,
    '',
    'Architecture (shared design — follow it):',
    architecture || '(no architecture spec — use sensible defaults matching the task)',
  ].join('\n');
}

export interface ExistingFileSeed { file: string; content: string; truncated?: boolean; omitted?: boolean }
export function coderUserPrompt(task: string, architecture: string, partIndex: number, partCount: number, part: BuildPart, existing: ExistingFileSeed[] = []): string {
  return [
    coderPromptSharedPrefix(task, architecture),
    '',
    `YOUR PART (${String(partIndex + 1)} of ${String(partCount)}): ${part.title}`,
    'Files you must write (and nothing else):',
    ...part.files.map((f) => `- ${f}`),
    ...(existing.length ? ['', 'Current contents of your assigned files that already exist. For a COMPLETE seed, whole-file output replaces it and Aider SEARCH must copy verbatim. For a TRUNCATED or OMITTED seed, NEVER whole-file replace that file (the unseen tail would be lost) — use Aider SEARCH/REPLACE edits only, or leave that file unchanged:', ...existing.flatMap((e) => e.omitted
      ? [`--- CURRENT FILE: ${e.file} (existing file omitted — Aider edits only, do not whole-file replace) ---`, '--- END CURRENT FILE ---']
      : [`--- CURRENT FILE: ${e.file}${e.truncated ? ' (truncated — Aider edits only, do not whole-file replace)' : ''} ---`, e.content, '--- END CURRENT FILE ---'])] : []),
    '',
    'Write the complete content of each file now.',
    '',
    CODER_FORMAT_SUFFIX,
  ].join('\n');
}

/** Retry prompt: the first attempt produced no usable files, so the
 * retry restates the strict format and names the failure (empty /
 * unparseable / truncated) — the retry is the last coder chance before
 * the main agent writes the files itself. Aligned with the system prompt
 * (M26): fences are allowed as the fallback format there, so the retry
 * must not ban them. */
function coderRetryPrompt(task: string, architecture: string, partIndex: number, partCount: number, part: BuildPart, hint: string, existing: ExistingFileSeed[] = []): string {
  return [
    coderUserPrompt(task, architecture, partIndex, partCount, part, existing),
    '',
    `Your previous attempt produced no usable files (${hint}). Output ONLY the file blocks in this exact format — no prose, no explanation:`,
    '--- FILE: <path> ---',
    '<complete file content>',
    '--- END FILE ---',
    'If you cannot use that format, put each file in its own markdown code fence with the file path as the fence info string, as the system prompt allows — never mix formats in one reply.',
    'Write the complete content of each file now.',
    '',
    CODER_FORMAT_SUFFIX,
  ].join('\n');
}

/**
 * Spare keys for the one-retry pass: keys this run has NOT used, leased
 * under the same holder so the retry's pin is a genuinely different key
 * from the failed attempt's. Best-effort — an empty list means the retry
 * runs unpinned on the cheap chain instead of not running at all. F11: a
 * pool READ failure on one provider does not fail the spare lookup when
 * another provider has spares; only when no spares were gathered at all
 * does the remembered coded KEY_POOL_READ_FAILED throw.
 */
export async function assignSpareKeys(
  excludeIds: Set<string>,
  count: number,
  holder: string,
  ownerKey?: string,
  excludeGroups: Set<string> = new Set(),
  // 2026-12-06: the caller's Firebase uid — without it listRouterKeys
  // never reads the Firestore pool and spares are always empty.
  googleSub?: string | null,
  // C18-L4: fingerprints of assigned/supplied keys — a spare must never
  // be the same key VALUE as an assigned key under a different id.
  excludeFingerprints: Set<string> = new Set(),
): Promise<RouterKey[]> {
  const spares: RouterKey[] = [];
  const pickedIds = new Set<string>(excludeIds);
  const pickedFingerprints = new Set<string>(excludeFingerprints);
  const pickedGroups = new Set<string>();
  const providers: RouterProvider[] = ['gemini', 'groq', 'openrouter'];
  // F11: same per-provider isolation as assignDistinctKeys — a pool READ
  // failure on one provider is remembered and the next provider is
  // tried; the remembered coded KEY_POOL_READ_FAILED is thrown only if
  // no spares were gathered at all.
  let firstPoolReadFailure: unknown = null;
  const listOrEmpty = async (provider: RouterProvider): Promise<RouterKey[]> => {
    try {
      return await listRouterKeys(provider, { leaseHolder: holder, ownerKey, googleSub: googleSub ?? undefined });
    } catch (err: unknown) {
      if (isKeyPoolReadFailed(err) && firstPoolReadFailure === null) firstPoolReadFailure = err;
      return [] as RouterKey[];
    }
  };

  for (const provider of providers) {
    if (spares.length >= count) break;
    const list = await listOrEmpty(provider);
    while (spares.length < count) {
      const freshBoth: RouterKey[] = [];
      const freshFromFailed: RouterKey[] = [];
      const freshAmongSpares: RouterKey[] = [];
      const lastResort: RouterKey[] = [];
      for (const k of list) {
        if (pickedIds.has(k.id) || pickedFingerprints.has(keyFingerprint(k.key))) continue; // C18-L4
        const g = routerKeyGroup(k);
        const notFailedGroup = !excludeGroups.has(g);
        const notPickedGroup = !pickedGroups.has(g);
        if (notFailedGroup && notPickedGroup) freshBoth.push(k);
        else if (notFailedGroup) freshFromFailed.push(k);
        else if (notPickedGroup) freshAmongSpares.push(k);
        else lastResort.push(k);
      }
      let chosen: RouterKey | undefined;
      for (const k of [...freshBoth, ...freshFromFailed, ...freshAmongSpares, ...lastResort]) {
        const leased = await leaseKey(k.provider, k.key, holder, undefined, k.googleSub ?? undefined).catch(() => false);
        if (leased) {
          chosen = k;
          break;
        }
      }
      if (!chosen) break;
      pickedIds.add(chosen.id);
      pickedFingerprints.add(keyFingerprint(chosen.key));
      pickedGroups.add(routerKeyGroup(chosen));
      spares.push(chosen);
    }
  }
  if (spares.length > 0) {
    // Spares were found despite a remembered pool-read failure
    // elsewhere — log the failure once (no key material) and use them.
    if (firstPoolReadFailure !== null) {
      console.error('[parallel-build] A key pool read failed (KEY_POOL_READ_FAILED) while gathering spare keys — proceeding with the spares found.');
    }
    return spares;
  }
  // No spares at all: the remembered pool-read failure is the honest
  // outcome. With no remembered failure the pool is genuinely empty of
  // spares, so the empty list stands and the retry runs unpinned.
  if (firstPoolReadFailure !== null) throw firstPoolReadFailure;
  return spares;
}

/** Normalise a coder-supplied file path: strip quotes, a leading ./,
 * leading slashes and backslashes; reject any path that escapes the
 * project (..). Returns null for an unusable path. */
export function normalizeCoderPath(raw: string): string | null {
  let f = (raw || '').trim().replace(/^['"`]+|['"`]+$/g, '');
  f = f.replace(/^\.\/+/, '').replace(/^[/\\]+/, '').replace(/\\/g, '/').trim();
  if (!f || f.split('/').includes('..')) return null;
  // R2-P2-S02-L7: a trailing slash names a DIRECTORY, not a file —
  // `projects/` / `src/` used to pass through and become a part "file"
  // whose write targeted a directory. Reject it at parse time.
  if (f.endsWith('/')) return null;
  return f;
}

/** Resolve a coder-supplied path against the part's allowed files,
 * case-insensitively (models write `Src/Components/navbar.tsx` as
 * often as the exact case), with a unique-basename fallback
 * (`index.css` for `src/index.css`). Returns the exact allowed path,
 * or null — a file never lands in a part that does not own it. */
function resolveAllowedPath(raw: string, allowedFiles: string[]): string | null {
  const f = normalizeCoderPath(raw);
  if (!f) return null;
  const lower = f.toLowerCase();
  for (const a of allowedFiles) if (a.toLowerCase() === lower) return a;
  // C18-H1: prompt files are session-prefixed, merge parses against bare
  // part files — resolve by path suffix (either direction) before the
  // basename fallback, or duplicate basenames both resolve to null and
  // the retry fails identically. Longest suffix wins; tie = ambiguous.
  const suffixHits = allowedFiles.filter((a) => {
    const al = a.toLowerCase();
    return lower.endsWith(`/${al}`) || al.endsWith(`/${lower}`);
  });
  if (suffixHits.length > 0) {
    suffixHits.sort((x, y) => y.length - x.length);
    if (suffixHits.length === 1 || suffixHits[0].length > suffixHits[1].length) return suffixHits[0];
    return null;
  }
  const base = lower.split('/').pop() || lower;
  const hits = allowedFiles.filter((a) => (a.toLowerCase().split('/').pop() || a.toLowerCase()) === base);
  return hits.length === 1 ? hits[0] : null;
}

/** Strip markdown fence lines from the top and bottom of a captured
 * file body (models wrap strict blocks in ```tsx fences; the fence
 * lines are not part of the file). Loops (L35): a body wrapped in two
 * fence layers loses both, not just the outer one. */
function stripFenceLines(content: string, file?: string): string {
  // B18-L11: a markdown file may legitimately start/end with a fence.
  if (file && /\.(?:md|markdown)$/i.test(file)) return content.replace(/^\n+|\n+$/g, '');
  const ls = content.split('\n');
  while (ls.length && ls[0].trim() === '') ls.shift();
  while (ls.length && ls[ls.length - 1].trim() === '') ls.pop();
  while (ls.length && /^```/.test(ls[0])) ls.shift();
  while (ls.length && ls[ls.length - 1].trim() === '```') ls.pop();
  return ls.join('\n');
}

/** A `--- FILE: <path> ---` header line, tolerant of bold markers
 * (**--- FILE: ... ---**), extra dashes, spacing and case. */
const FILE_HEADER_RE = /^\s*\*{0,2}\s*-{3,}\s*FILE\s*:\s*(.+?)\s*-{3,}\s*\*{0,2}\s*$/im;
/** The matching `--- END FILE ---` line, same tolerance (incl. `---END FILE---`). */
const END_FILE_RE = /^\s*\*{0,2}\s*-{3,}\s*END\s+FILE\s*-{3,}\s*\*{0,2}\s*$/im;
/** Aider SEARCH/REPLACE blocks are diffs, never whole files — the merge
 * loop applies those separately, so the fenced fallback skips them. */
const AIDER_MARK_RE = /<{5,}\s*SEARCH|>{5,}\s*REPLACE/;
/** A filename token inside a prose line (`the index.css file`). */
const FILENAME_TOKEN_RE = /([\w./\\-]+\.(?:tsx|ts|jsx|js|css|html|json))\b/i;

function basenameNoExt(p: string): string {
  const base = p.split('/').pop() || p;
  return base.replace(/\.[^.]+$/, '');
}

/** Content signal: a React component names itself — `export default
 * function Menu` belongs in Menu.tsx. Only when the name matches
 * exactly one still-missing file's basename. Later patterns are tried
 * when an earlier one names an already-written file (L33). */
function resolveByExportedName(body: string, missingFiles: string[]): string | null {
  const patterns = [
    /export\s+default\s+(?:function|class)\s+([A-Za-z_$][\w$]*)/,
    /export\s+default\s+([A-Za-z_$][\w$]*)/,
    /export\s+(?:function|const|class)\s+([A-Za-z_$][\w$]*)/,
    /const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\([^)]*\)\s*=>|function)/,
    /const\s+([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*\s*=>/,
    /function\s+([A-Za-z_$][\w$]*)\s*\(/,
    /class\s+([A-Za-z_$][\w$]*)\s+extends/,
  ];
  for (const re of patterns) {
    const m = re.exec(body);
    if (!m) continue;
    const hits = missingFiles.filter((f) => basenameNoExt(f).toLowerCase() === m[1].toLowerCase());
    if (hits.length === 1) return hits[0];
  }
  return null;
}

/** Basenames too generic to trust a bare prose mention for (M27):
 * "Here is the index of all pages:" must never assign a fence to
 * index.html / index.css. */
const GENERIC_PROSE_BASENAMES = new Set(['index', 'app', 'main', 'style', 'utils', 'home', 'page']);

/** Does this prose line look like a file attribution — `File: x`, a
 * heading, a path, or the basename next to "component/file/page" (M27)? */
function looksLikeFileAttribution(line: string): boolean {
  const l = line.trim();
  return /^#{1,6}\s/.test(l) || /^file\s*:/i.test(l) || /\b(file|component|page)\b/i.test(l) || /[/\\]/.test(l);
}

/** Prose signal: the line above a fence names the file's basename
 * ("Here is the Navbar component:") and no other missing file's
 * basename appears in it. For a generic basename the line must look
 * like a file attribution (M27) — a bare mention is not enough. */
function resolveByProseBasename(line: string, missingFiles: string[]): string | null {
  const words = line.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const hits = missingFiles.filter((f) => words.includes(basenameNoExt(f).toLowerCase()));
  if (hits.length !== 1) return null;
  if (GENERIC_PROSE_BASENAMES.has(basenameNoExt(hits[0]).toLowerCase()) && !looksLikeFileAttribution(line)) return null;
  return hits[0];
}

/**
 * Parse a worker's output into { file -> content } for its assigned files
 * only. The strict `--- FILE: ---` format is the primary path; the
 * tolerant fallbacks below accept the shapes cheap models actually
 * produce — markdown-fenced blocks (path in the fence info string, a
 * path/prose line above the fence, or the component name in the code),
 * prose around blocks, tolerant paths (./ prefix, leading /, quotes,
 * case, basename). A block without its closing marker (truncated output)
 * is discarded, never merged into the next file. A block for a path
 * outside the part is skipped, never mis-assigned. An empty block is
 * not a written file.
 */
export function parseCoderOutput(text: string, allowedFiles: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const t = text || '';
  // `explicit` (pass 1 only): a `--- FILE: ---` header that parsed IS an
  // explicit empty-file signal (L31) — an intentionally empty placeholder
  // counts as written. A fenced block with an empty body is not explicit
  // (L31 negative control stays). A later block replaces an earlier one
  // when it is longer (L38) — a stub must not beat the full version.
  const set = (file: string, content: string, explicit = false): boolean => {
    const body = stripFenceLines(content, file);
    if (!body.trim()) {
      if (!explicit || out.has(file)) return false;
      out.set(file, '');
      return true;
    }
    if (out.has(file)) {
      // B18-L11: an explicit later FILE block is a correction and wins
      // even when shorter; fenced fallbacks keep the longer body.
      if (explicit || body.length > (out.get(file)?.length ?? 0)) out.set(file, body);
      return true;
    }
    out.set(file, body);
    return true;
  };
  const missing = (): string[] => allowedFiles.filter((f) => !out.has(f));

  // Pass 1 — strict `--- FILE: ---` blocks, scanned line by line so an
  // UNCLOSED block can never swallow the next block (the old regex did:
  // a missing END marker merged the next file's header and content into
  // the first file). An unclosed block is discarded; scanning continues
  // at the next header.
  const lines = t.split('\n');
  const lineOffsets: number[] = [];
  let off = 0;
  for (const l of lines) { lineOffsets.push(off); off += l.length + 1; }
  const strictRanges: Array<[number, number]> = [];
  let i = 0;
  while (i < lines.length) {
    const hm = FILE_HEADER_RE.exec(lines[i]);
    if (!hm) { i++; continue; }
    const file = resolveAllowedPath(hm[1], allowedFiles);
    const headerOff = lineOffsets[i];
    i++;
    const body: string[] = [];
    let closed = false;
    while (i < lines.length) {
      if (END_FILE_RE.test(lines[i])) { closed = true; i++; break; }
      if (FILE_HEADER_RE.test(lines[i])) break; // unclosed — truncated, discard
      body.push(lines[i]);
      i++;
    }
    if (closed) {
      strictRanges.push([headerOff, i < lines.length ? lineOffsets[i] : t.length]);
      if (file) set(file, body.join('\n'), true);
    }
  }
  if (out.size === allowedFiles.length) return out;

  // Pass 2 — markdown-fenced blocks. A fence inside a strict block
  // belongs to that block's file, so it is skipped here.
  const fenceRe = /```([^\n`]*)\n([\s\S]*?)```/g;
  interface Fence { info: string; body: string; start: number; }
  const fences: Fence[] = [];
  let fm: RegExpExecArray | null;
  while ((fm = fenceRe.exec(t))) {
    fences.push({ info: (fm[1] || '').trim(), body: fm[2] || '', start: fm.index });
  }
  // L34: an unclosed FINAL fence (truncated output) is a candidate too —
  // the file is 95% present and must not vanish as "absent". Only when
  // the fence count is odd (the last ``` opens a block that never closes).
  if (((t.match(/```/g) || []).length % 2) === 1) {
    const lastFence = t.lastIndexOf('```');
    const tail = t.slice(lastFence);
    const unclosed = /^```([^\n`]*)\n([\s\S]*)$/.exec(tail);
    if (unclosed && !fences.some((f) => f.start === lastFence)) {
      fences.push({ info: (unclosed[1] || '').trim(), body: unclosed[2] || '', start: lastFence });
    }
  }
  const usedFenceIdx = new Set<number>();
  for (let fi = 0; fi < fences.length; fi++) {
    const fence = fences[fi];
    if (strictRanges.some(([a, b]) => fence.start >= a && fence.start < b)) continue;
    if (AIDER_MARK_RE.test(fence.body)) continue;
    let file: string | null = resolveAllowedPath(fence.info, allowedFiles);
    // L32: scan back up to ~3 non-empty lines for the attribution — a
    // `File: x` line two lines above the fence (blank line + prose in
    // between) used to be missed by the single-line lookup.
    // C18-L6: binary-search the precomputed line offsets instead of
    // copying/splitting the whole prefix per fence (O(n^2) on large
    // coder output inside the merge).
    let lo = 0;
    let hi = lineOffsets.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (lineOffsets[mid] <= fence.start) lo = mid; else hi = mid - 1;
    }
    const beforeLines = lines.slice(0, lo + 1).filter((l) => l.trim()).slice(-3).reverse();
    if (!file) {
      for (const before of beforeLines) {
        const cleaned = before.trim().replace(/^#{1,6}\s*/, '').replace(/^\*{1,2}|\*{1,2}$/g, '').replace(/^File\s*:\s*/i, '').trim();
        file = resolveAllowedPath(cleaned, allowedFiles);
        if (file) break;
        const tok = FILENAME_TOKEN_RE.exec(before);
        if (tok) {
          file = resolveAllowedPath(tok[1], allowedFiles);
          if (file) break;
        }
      }
    }
    if (!file) file = resolveByExportedName(fence.body, missing());
    if (!file) {
      for (const before of beforeLines) {
        file = resolveByProseBasename(before, missing());
        if (file) break;
      }
    }
    if (file && set(file, fence.body)) usedFenceIdx.add(fi);
  }
  if (out.size === allowedFiles.length) return out;

  // Pass 3 — last resort: exactly one code fence in the whole output and
  // exactly one file still missing. Nothing else it could be. A fence
  // already assigned in pass 2 is spent and cannot fill the last file.
  const rest = missing();
  const usable = fences.filter((f, idx) => !usedFenceIdx.has(idx) && !strictRanges.some(([a, b]) => f.start >= a && f.start < b) && !AIDER_MARK_RE.test(f.body) && f.body.trim());
  if (rest.length === 1 && usable.length === 1) set(rest[0], usable[0].body);
  return out;
}

/** Why a coder's output produced no usable files — for the retry hint
 * and the enforced-fallback error the user sees. */
export interface CoderOutputDiagnosis { kind: 'empty' | 'unparseable' | 'truncated' | 'parsed'; hint: string; }
export function diagnoseCoderOutput(text: string, allowedFiles: string[]): CoderOutputDiagnosis {
  const t = text || '';
  if (!t.trim()) return { kind: 'empty', hint: 'empty response' };
  const parsed = parseCoderOutput(t, allowedFiles);
  if (parsed.size > 0) return { kind: 'parsed', hint: `${String(parsed.size)} file(s) parsed` };
  const hasHeader = FILE_HEADER_RE.test(t);
  const hasEnd = END_FILE_RE.test(t);
  if (hasHeader && !hasEnd) return { kind: 'truncated', hint: 'truncated output — a file block was never closed' };
  if (hasHeader) return { kind: 'unparseable', hint: 'unparseable output — file blocks present but none matched the assigned files' };
  if (/```/.test(t)) {
    // L34: an odd fence count means the final fenced block never closed.
    if (((t.match(/```/g) || []).length % 2) === 1) return { kind: 'truncated', hint: 'truncated output — a fenced block was never closed' };
    return { kind: 'unparseable', hint: 'unparseable output — code wrapped in markdown fences with no file markers' };
  }
  return { kind: 'unparseable', hint: 'unparseable output — no file blocks found' };
}

/**
 * RAM Wave2 S11: the 500-char rawPreview kept in partResults (which
 * outlives the run) must be a COPY, not a slice — V8 sliced strings
 * retain their whole parent, so `text.slice(0, 500)` could keep an
 * entire Antigravity-size coder output alive via its preview.
 * split('')/join('') rebuilds a fresh flat string (code-unit exact,
 * lone surrogates at the cut preserved) at trivial cost for 500 chars.
 */
export function rawPreviewOf(text: string): string {
  return (text || '').slice(0, 500).split('').join('');
}

/**
 * Lease holder id for one parallel-build run — ONE holder per run (not
 * per coder): every coder key is leased under the run's holder and
 * released in runParallelCoders' finally with the same holder. Stable
 * per session on purpose: a crashed run's lease can be re-taken (same
 * holder refreshes it) instead of blocking the next run until the TTL.
 */
export function parallelBuildLeaseHolder(sessionId?: string): string {
  return `parallel-build:${(sessionId || 'standalone').replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

/**
 * Run the workers for all parts AT THE SAME TIME and merge their files
 * deterministically (part order; each file written exactly once, by its
 * owning part only). Returns the merge result; `ran` is false only when the
 * run was cancelled before launch.
 */
export async function runParallelCoders(opts: {
  task: string;
  architecture: string;
  parts: BuildPart[];
  keys: RouterKey[];
  sessionId?: string;
  execCtx: ToolExecutionContext;
  sendEvent?: (data: Record<string, unknown>) => void;
  isCancelled?: () => boolean;
  coderFn?: CoderFn;
  /** Coder engine for the first attempt ('chat' default). The
   * wrote-nothing retry always runs on the cheap CHAT chain, whatever
   * the engine — an Antigravity failure never triggers a second remote
   * interaction. */
  coderEngine?: CoderEngine;
  /**
   * Slice 8c (PLAN-AS-A-FILE): the full planner text. When present, each
   * coder receives only its slice (planSliceForPart: shared architecture
   * + its own part entry and files — never the full plan, never another
   * part's files, never history). When absent (standalone use / tests),
   * `architecture` is used as-is, exactly as before.
   */
  planText?: string;
  /** Lease holder for this run's coder keys — the holder the leases are
   * taken under at key-assignment time. Threaded from the assignment site
   * (tryRunParallelBuild); defaults to parallelBuildLeaseHolder(sessionId).
   * runParallelCoders releases every lease it holds under this holder in
   * a finally, so a throw or a stop can never leave a key leased — and
   * releases the handed keys on its pre-launch early returns (n < 2 /
   * cancelled), where the lease loop never runs (R2-P1-S02-M1). */
  leaseHolder?: string;
  /** 2026-12-06: the acting account's Firebase uid — threaded from
   * tryRunParallelBuild (or execCtx.googleSub). Every key selection and
   * coder call below draws the caller's own Firestore pool keys only
   * when it is set; null = signed out (fail-closed). */
  googleSub?: string | null;
  /** Spare keys for the one-retry pass (a different key per failed
   * coder). When absent, runParallelCoders assigns them lazily with
   * assignSpareKeys only when a retry is actually needed. Tests pass
   * explicit spares so the retry's pin is observable. */
  spareKeys?: RouterKey[];
  /** Per-turn usage ledger — each coder's tokens are recorded on it as
   * kind 'llm', agent 'parallel-coder', with the part index/title in the
   * note. When absent (standalone use), usage is only on the part results. */
  usageLedger?: TurnUsage;
  /** R2-P2-S02-M1: when true (tryRunParallelBuild-originated runs), a
   * fresh memory cap of 0 mid-run DEFERS the remaining parts/retries
   * (reported skipped+failed for the serial main agent) instead of
   * clamping to waves of 1 past the heap target. Direct callers keep
   * the explicit waves-of-1 opt-in by leaving this unset. */
  deferOnMemoryCapZero?: boolean;
  /** Injectable memory cap (defaults to memoryAwareCoderCap) so tests
   * can drive cap transitions without filling the heap. */
  memoryCapFn?: (coderEngine?: CoderEngine) => number;
  /** R2-P3-S02-M2: bound on waiting for other runs' reservations to
   * free headroom. Past the bound the remaining parts/retries defer
   * (reported skipped/failed for the serial main agent) instead of
   * holding this run's leases and claim for the holder's whole wave
   * sequence. Defaults to 30s; injectable so tests can observe the
   * bound without waiting it out. */
  reservationWaitMs?: number;
  /** Heartbeat step interval (defaults to 15s). Injectable so tests
   * can observe heartbeat behaviour without waiting a full tick. */
  heartbeatIntervalMs?: number;
}): Promise<ParallelBuildResult> {
  const startedAt = Date.now();
  const empty: ParallelBuildResult = {
    ran: false, cancelled: false, parts: [], writtenFiles: [], failedFiles: [], skippedFiles: [],
    startedAt, endedAt: startedAt,
  };
  // R2-P2-S02-M3: parts are NOT truncated to the key count — keys are
  // reused across waves (distinct within a wave, since wave size never
  // exceeds the key count), so a memory/key limit bounds concurrency
  // only and never re-deals files into bigger parts.
  const parts = opts.parts;
  const n = parts.length;
  const keys = opts.keys.slice(0, Math.max(0, n));
  // R2-P2-S02-L3: keys handed in beyond the part count are excess —
  // released below instead of leaking to the lease TTL.
  const excessKeys = opts.keys.slice(keys.length);
  // C18-L4: caller-supplied spares deduped by fingerprint against the
  // assigned keys and each other — a duplicate value is not a spare.
  const suppliedSpares = (opts.spareKeys ?? []).filter((k, idx, arr) =>
    !keys.some((a) => keyFingerprint(a.key) === keyFingerprint(k.key)) &&
    arr.findIndex((x) => keyFingerprint(x.key) === keyFingerprint(k.key)) === idx);
  // B18-M8: a throwing cancellation callback must never crash a timer
  // or fail the turn — treat a throw as not-cancelled consistently.
  const safeIsCancelled = (): boolean => {
    try { return opts.isCancelled?.() ?? false; } catch { return false; }
  };
  const leaseHolder = opts.leaseHolder ?? parallelBuildLeaseHolder(opts.sessionId);
  // C18-L9: a throwing sendEvent must degrade, never fail the turn
  // (mirrors emitCoderStep's never-throw contract).
  const safeSendEvent = (data: Record<string, unknown>): void => {
    try { opts.sendEvent?.(data); } catch { /* UI callback fault */ }
  };
  /** The key a part runs on: rotation over the handed keys, so parts
   * beyond the key count reuse keys in later waves (M3). */
  const keyForPart = (i: number): RouterKey => keys[i % keys.length];
  // R2-P3-S02-M4: every key this run owns a lease on (part keys +
  // supplied spares) — threaded to coder calls so the Antigravity
  // adapter never falls back onto a sibling's assigned key and never
  // releases the run's lease on its pinned key.
  const assignedKeyFingerprints = [...keys, ...suppliedSpares].map((k) => keyFingerprint(k.key));
  // R2-P1-S02-M1: the caller leased these keys under this holder before
  // calling; a run that never starts must release them HERE — the
  // finally below only releases keys this function leased itself, and
  // the lease loop runs after these guards. releaseKey is a no-op for a
  // key this holder never leased, so this is safe for direct callers
  // whose keys were never leased under this holder. R2-P2-S02-L3:
  // excess keys and supplied spares are handed keys too.
  const releaseHandedKeys = async (): Promise<void> => {
    const all = [...opts.keys, ...suppliedSpares];
    await Promise.allSettled(all.map((k) => releaseKey(k.provider, k.key, leaseHolder, k.googleSub ?? undefined)));
  };
  if (n < 2 || keys.length < 2) {
    await releaseHandedKeys();
    return empty;
  }
  // B18-M9: Antigravity needs >=2 Gemini keys; otherwise serial.
  if (opts.coderEngine === 'antigravity' && keys.filter((k) => k.provider === 'gemini').length < 2) {
    await releaseHandedKeys();
    return empty;
  }
  if (safeIsCancelled()) {
    await releaseHandedKeys();
    return { ...empty, cancelled: true, skippedFiles: parts.flatMap((p) => p.files) };
  }
  // R2-P2-S02-L3: excess keys play no part in this run — release now.
  if (excessKeys.length > 0) {
    await Promise.allSettled(excessKeys.map((k) => releaseKey(k.provider, k.key, leaseHolder, k.googleSub ?? undefined)));
  }
  // R2-P1-S02-M1: announce the launch only once the run is known to
  // start — announcing it in tryRunParallelBuild proclaimed a 1-coder
  // "parallel" run that never launched, and a run cancelled between key
  // assignment and entry. R2-P2-S02-L8: a throwing event callback must
  // not leak the handed leases.
  safeSendEvent({
    type: 'action',
    action: `⚡ Launching ${String(n)} parallel coders across ${String(parts.reduce((sum, p) => sum + p.files.length, 0))} files...`,
  });

  // Phase 6: lease each coder's key for this run under one holder, so no
  // other parallel run shares a key while these coders are live.
  // Best-effort and fail-soft — a lease held by another holder never
  // blocks the build (the pin still sets the first key tried); only keys
  // this run actually leased are released below. The leases are taken
  // AFTER the pre-launch stop check above, so a cancelled-before-launch
  // run holds nothing of its own — the handed keys were released above.
  // R1 M2: the run's owner — every key selection and coder call below
  // draws only this pairing's keys (+ shared env keys).
  const runOwnerKey = ownerKeyForPairing(opts.execCtx.pairingId ?? null);
  // 2026-12-06: the run's Firebase uid — every key selection and coder
  // call below draws the caller's own Firestore pool keys only when it
  // is set (listRouterKeys reads the pool only when googleSub is set).
  const runGoogleSub = opts.googleSub ?? opts.execCtx.googleSub ?? null;
  const leasedKeys: RouterKey[] = [];
  // Set in the outer finally before leases are released, so an
  // in-flight timer refresh cannot re-lease a key after release.
  let leaseRefreshStopped = false;
  /**
   * R2-P2-S02-M6: (re-)lease this run's keys under the run holder.
   * Same-holder re-lease is a refresh (keyState), so calling this at
   * the top of every wave — plus on a 5-minute timer for a single long
   * wave — keeps leases alive past the 10-minute TTL that sequential
   * waves / one Antigravity attempt can exceed. Keys another holder
   * owns simply fail to lease, as at run start.
   */
  let lastLeaseRefreshAt = 0;
  const refreshLeases = async (list?: RouterKey[], force = false): Promise<void> => {
    // B18-L10: skip sequential disk I/O while leases are far from TTL.
    if (!force && Date.now() - lastLeaseRefreshAt < KEY_LEASE_TTL_MS / 2) return; // C18-L3: explicit wave lists honour the TTL/2 skip too
    lastLeaseRefreshAt = Date.now();
    const targets = list ?? [...keys, ...leasedKeys, ...suppliedSpares];
    const seen = new Set<string>();
    const unique = targets.filter((key) => {
      const id = `${key.provider}:${key.key}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    await Promise.allSettled(unique.map(async (key) => {
      if (leaseRefreshStopped) return;
      const leased = await leaseKey(key.provider, key.key, leaseHolder, undefined, key.googleSub ?? undefined).catch(() => false);
      if (leaseRefreshStopped) {
        if (leased) await releaseKey(key.provider, key.key, leaseHolder, key.googleSub ?? undefined).catch(() => undefined);
        return;
      }
      if (leased && !leasedKeys.some((k) => k.provider === key.provider && k.key === key.key)) {
        leasedKeys.push(key);
      }
    }));
  };
  await refreshLeases(keys, true);
  const leaseRefreshTimer = setInterval(() => { void refreshLeases(); }, 5 * 60 * 1000);
  leaseRefreshTimer.unref?.();

  try {
    const coderFn = opts.coderFn ??
      // R2 N3: thread the run's owner key into the Antigravity coder —
      // without it the coder leased from the unfiltered pool when the
      // pinned key failed (R1 M2 residual). The per-part call below
      // also passes ownerKey in opts; the construction-time value is
      // the one the adapter's key list uses.
      (opts.coderEngine === 'antigravity' ? antigravityCoderFn({ ownerKey: runOwnerKey, googleSub: runGoogleSub }) : defaultCoderFn);
    // The retry below always runs on the cheap CHAT chain
    // (retryCoderFn), never a second Antigravity interaction — even
    // when the first attempt ran on Antigravity, the fallback is the
    // existing cheap-chain chat retry.
    const retryCoderFn = opts.coderFn ?? defaultCoderFn;
    const onAgentStep = opts.execCtx.onAgentStep;

    // MEDIUM bug: every onAgentStep call generated a FRESH id
    // (`parallel_coder_${i}_${Date.now()}`), so the same coder's launch /
    // progress / completion steps could never be correlated by the UI — each
    // update looked like a new step. One stable id per coder per run.
    const stepIds = parts.map((_, i) => `parallel_coder_${String(i)}_${String(startedAt)}`);

    // Failed files as a set: a retry that later writes a file removes it
    // again, so the result never reports a file as both written and failed.
    // Declared here (not with the merge state below) because the
    // per-file Show-details renderers below read them.
    // R2-P2-S02-L6: both sets key on the SESSION TARGET (lowercased),
    // never the plan spelling — alias spellings (`index.html` vs
    // `projects/<s>/index.html`, case variants) are one file, so the
    // second writer is deduped instead of overwriting the first.
    // failedSet maps target -> first plan spelling, so the result's
    // failedFiles keeps the spelling the plan used.
    const sessionTargetFile = (f: string): string => sessionFileTarget(f, opts.sessionId);
    const targetKeyOf = (f: string): string => sessionTargetFile(f).toLowerCase();
    const writtenSet = new Set<string>();
    const failedSet = new Map<string, string>();
    const isWritten = (f: string): boolean => writtenSet.has(targetKeyOf(f));
    const markWritten = (f: string): void => { writtenSet.add(targetKeyOf(f)); failedSet.delete(targetKeyOf(f)); };
    const markFailed = (f: string): void => {
      const k = targetKeyOf(f);
      if (!failedSet.has(k)) failedSet.set(k, f);
    };

    // Slice 8c: per-part architecture — the slice, not the full plan.
    // Computed once here so the first attempt and the retry use the same
    // slice for a part. PAR-H1: a caller-supplied architecture wins as
    // the base (the old code silently REPLACED it with the bare slice
    // whenever planText was set, dropping the caller's spec). Either way,
    // THIS part's per-file contracts are APPENDED to the base — never
    // another part's (a shared architecture carrying every part's
    // contracts leaks cross-part files into each coder's prompt).
    // Without them the coder never saw e.g. "index.html: dark hero,
    // Bengali copy" and built a generic page. R1 M7: the slice is the
    // shared architecture only (byte-identical across parts); the
    // per-part title is added by coderUserPrompt's YOUR PART tail, not
    // by the slice.
    const sliceContracts = opts.planText ? extractFileContracts(opts.planText) : null;
    // C18-L8: contract keys may be session-prefixed while part files are
    // bare (or vice versa / case variants) — resolve by target, not by
    // exact plan spelling only.
    const contractFor = (f: string): string | undefined => {
      if (!sliceContracts) return undefined;
      const direct = sliceContracts.get(f) ?? sliceContracts.get(sessionTargetFile(f));
      if (direct) return direct;
      const stripped = f.replace(/^projects\/[^/]+\//, '');
      const target = sessionTargetFile(f).toLowerCase();
      for (const [k, v] of sliceContracts) {
        if (k.replace(/^projects\/[^/]+\//, '').toLowerCase() === stripped.toLowerCase()) return v;
        if (sessionTargetFile(k).toLowerCase() === target) return v;
      }
      return undefined;
    };
    const partArchitectures = parts.map((part) => {
      const base = opts.architecture?.trim()
        ? opts.architecture
        : opts.planText
          ? planSliceForPart(opts.planText).architecture
          : opts.architecture;
      if (!sliceContracts || !base) return base;
      const contractLines = part.files.map((f) => {
        const c = contractFor(f);
        return c ? `- ${f}: ${c}` : null;
      }).filter((x): x is string => !!x);
      return contractLines.length
        ? `${base}\n\nPer-file contracts from the plan:\n${contractLines.join('\n')}`
        : base;
    });

    // Per-file contracts from the plan (FILE OPERATIONS: section) — the
    // Show-details per-file list below annotates each file with what it
    // is for. (sliceContracts is declared once above, in the PAR-H1/M1
    // part-architectures block — same expression, same value.)

    // ------------------------------------------------------------------
    // Show details: per-file progress for each parallel coder.
    //
    // The UI renders a step's `detail` as its details box and `output`
    // as its output box (src/lib/gemini.ts maps the SSE step's `detail`
    // onto the client's `details`; ActionHistoryAccordion shows both
    // only when Show details is on). Every update below goes out on the
    // SAME stable step id (`parallel_coder_<i>_<startedAt>`) — the
    // client upserts by id, so the per-file list accumulates on the one
    // step instead of spawning a step per file. Labels never carry file
    // names or statuses (labels-only rule when Show details is off).
    //
    // Status transitions are honest: a file is `done` only after its
    // write actually landed on disk (line count from the written
    // content); a file whose write/apply threw is `failed` with the
    // error; a file the coder never produced stays `pending` and is
    // named missing at completion. The state lives OUTSIDE mergePart so
    // the retry pass (same step id, same map) resumes it instead of
    // resetting it.
    //
    // Restored 2026-12-06 (slice f29-showdetails): bb8b9dc (Gmail-grouped
    // key management) rewrote parallelBuild.ts and dropped this whole
    // implementation while the two show-details tests survived, so the
    // per-file detail was missing at runtime. Restored verbatim from
    // a696bf4, adapted only to the current file: the launch/completion
    // outputs keep the key-group line (`Group: …`) appended when the
    // coder's key belongs to a group, and the per-part architecture
    // slice stays the shared slice (R1 M7) — no prompt change.
    // ------------------------------------------------------------------
    type PerFileStatus = 'pending' | 'writing' | 'done' | 'failed';
    interface PerFileState {
      status: PerFileStatus;
      /** Line count of the content actually written (done only). */
      lines?: number;
      /** Write/apply error (failed only). */
      error?: string;
      /** e.g. 'written by another coder' — done without this part writing it. */
      note?: string;
    }
    const perFileStateByPart: Array<Map<string, PerFileState>> = parts.map((part) =>
      new Map(part.files.map((f) => [f, { status: 'pending' as PerFileStatus }])),
    );

    /** L1: the retry runs on the cheap CHAT chain with a spare key — the
     * key each retried part's retry actually used, so the completion
     * line attributes attempt-2 writes to the retry (chat + spare key),
     * not to the first attempt's engine/key. Populated in the retry
     * pass below; empty until a retry settles. */
    const retryKeyByPart = new Map<number, { provider: string; id: string }>();

    /** Per-file list for the step's details box: one line per file with
     * its status, line count when done, error when failed, and what the
     * file is FOR (the per-file contract from the plan, when the plan
     * states one). */
    const renderFileDetail = (i: number): string => {
      const part = parts[i];
      const states = perFileStateByPart[i];
      return part.files.map((f) => {
        const st = states.get(f);
        const contract = contractFor(f);
        const what = contract ? ` — ${contract}` : '';
        if (st?.status === 'done') {
          const lines = st.lines !== undefined ? ` (${String(st.lines)} lines)` : '';
          const note = st.note ? ` — ${st.note}` : '';
          return `${f} — done${lines}${note}${what}`;
        }
        if (st?.status === 'failed') return `${f} — failed: ${st.error ?? 'write failed'}${what}`;
        if (st?.status === 'writing') return `${f} — writing…${what}`;
        return `${f} — pending${what}`;
      }).join('\n');
    };

    /** Running summary for the step's output box, e.g.
     * `2/3 files done — writing src/components/Navbar.tsx…`. */
    const renderFileSummary = (i: number, currentFile?: string): string => {
      const part = parts[i];
      const states = perFileStateByPart[i];
      const done = part.files.filter((f) => states.get(f)?.status === 'done').length;
      const failed = part.files.filter((f) => states.get(f)?.status === 'failed').length;
      const total = part.files.length;
      const head = currentFile
        ? `${String(done)}/${String(total)} files done — writing ${currentFile}…`
        : `${String(done)}/${String(total)} files done`;
      return failed > 0 ? `${head} · ${String(failed)} failed` : head;
    };

    /** Completion output: keeps the existing `wrote X/Y file(s)` line
     * (cumulative across attempts, so a retry that finishes the part
     * reports the part total, not just the retry's writes) and the
     * engine/key line, and names every failed and every missing file.
     * NOTE: no `Engine: … · Assigned key: …` line existed in the code
     * before this change (the spec's "keep the engine/key line" refers
     * to the step's assigned engine + key, which were previously only
     * in the part result / usage ledger) — this ADDS it to the step
     * output, in the spec's exact format, so Show details shows which
     * engine and key ran this coder. */
    const renderCompletionOutput = (i: number, attempt: number): string => {
      const part = parts[i];
      const states = perFileStateByPart[i];
      const writtenTotal = part.files.filter((f) => isWritten(f)).length;
      const failed = part.files.filter((f) => states.get(f)?.status === 'failed');
      const missing = part.files.filter((f) => !isWritten(f) && states.get(f)?.status !== 'failed');
      // L1: attempt 2 ran on the cheap CHAT chain with a spare key — name
      // THAT engine/key, not the first attempt's (an Antigravity first
      // attempt whose retry wrote the files must not be credited to
      // antigravity + the first key). Attempt 1 keeps the assigned
      // engine/key as before. Only provider/id are ever emitted — never
      // key values.
      // R-L1: the retry ALWAYS runs the chat chain, so attempt 2 is
      // 'chat' unconditionally — the old `retryKey ? 'chat' : ...`
      // fell back to the first attempt's engine whenever no retry key
      // was recorded. And when no retry key IS recorded (no spare
      // existed, and the production chat retry returns no keyId), the
      // retry ran unpinned — say so, never assert the first attempt's
      // key for a retry that ran under different pinning.
      const retryKey = attempt > 1 ? retryKeyByPart.get(i) : undefined;
      const engine = attempt > 1 ? 'chat' : (opts.coderEngine ?? 'chat');
      const keyLabel = attempt > 1
        ? (retryKey ? `${retryKey.provider}/${retryKey.id}` : 'unpinned')
        : `${keyForPart(i).provider}/${keyForPart(i).id}`;
      const lines = [
        `wrote ${String(writtenTotal)}/${String(part.files.length)} file(s)${attempt > 1 ? ' after retry' : ''}`,
        `Engine: ${engine} · Assigned key: ${keyLabel}`,
      ];
      if (failed.length > 0) {
        lines.push(`Failed: ${failed.map((f) => `${f} (${states.get(f)?.error ?? 'write failed'})`).join('; ')}`);
      }
      if (missing.length > 0) {
        lines.push(`Missing (not produced by the coder): ${missing.join(', ')}`);
      }
      return lines.join('\n');
    };

    /** Emit a parallel-coder update on its stable step id, carrying the
     * current per-file list (details) and summary (output).
     * R2-P3-S02-M3: NEVER throws — a UI-callback fault must not fail a
     * part, abort the retry merge loop, or lose the partial result
     * (the heartbeat already assumed this). Callers that wrapped emits
     * in try/catch keep working; the wrap here is the root fix. */
    const emitCoderStep = (i: number, label: string, status: 'running' | 'done' | 'error', output: string, durationSec?: number): void => {
      try {
        onAgentStep?.({
          id: stepIds[i],
          kind: 'agent',
          label,
          detail: renderFileDetail(i),
          output,
          status,
          ...(durationSec !== undefined ? { durationSec } : {}),
        });
      } catch { /* UI callback fault — the build result must survive it */ }
    };

    /** Key-group line, appended to a step's output when the coder's key
     * belongs to a group (bb8b9dc) — kept as a suffix so the per-file
     * summary/completion lines above stay the step's leading output. */
    const withGroup = (output: string, groupName?: string): string =>
      groupName ? `${output}\nGroup: ${groupName}` : output;

    const coderLaunchLabel = (i: number): string =>
      `Parallel coder ${String(i + 1)}/${String(n)} — ${parts[i].title}`;

    // Background status only — workers never talk to the user.
    // R2-P2-S02-L4: the `running` step is emitted in launchPart, when
    // the part actually starts — emitting it for every part up front
    // showed queued later-wave parts as running from the start. Launch
    // detail is the per-file list (all pending, with contracts), not
    // the bare comma-joined file list.

    // BVF plan §5 step 5 (2026-12-06): memory instrumentation — log
    // RSS/heap before spawning so the next heavy turn's peak is visible.
    /**
     * R2-P2-S02-M1/M2/M6: acquire one wave's coder slots.
     * - The cap is re-measured per wave and already subtracts other
     *   runs' reservations (M2); reserving here is synchronous with
     *   the cap read, so concurrent runs cannot claim the same slots.
     * - Cap 0 from heap pressure: a tryRun-originated run DEFERS
     *   (returns 0 — remaining parts/retries are reported skipped for
     *   the serial main agent, M1); a direct caller keeps waves of 1.
     * - Cap 0 only because other runs hold every slot: wait in a
     *   process-wide FIFO queue (R2-P3-S02-M2 — the holder's next wave
     *   queues behind an existing waiter instead of re-claiming
     *   synchronously and starving it), bounded by reservationWaitMs
     *   and stopped by cancellation / the turn deadline; past the
     *   bound the run defers like the heap-driven 0 case.
     * - Stop/deadline is checked before claiming and again after the
     *   lease refresh (R2-P3-S02-L2): a stopped turn launches nothing.
     * - Leases are refreshed before the wave launches (M6).
     * Returns the wave size (0 = defer/stop); the caller MUST call
     * releaseWaveSlots(size) when the wave settles.
     */
    const capFn = opts.memoryCapFn ?? memoryAwareCoderCap;
    // R2-P3-S02-M2/L2: a wave must never launch for a stopped turn —
    // Stop pressed, or the turn deadline reached (through the same
    // isTurnTimeLimitEnforced gate as the run-abort watch below).
    const turnDeadlineReached = (): boolean =>
      isTurnTimeLimitEnforced(opts.execCtx) && !!opts.execCtx.turnDeadlineMs && Date.now() >= opts.execCtx.turnDeadlineMs;
    const runStopped = (): boolean => safeIsCancelled() || turnDeadlineReached();
    const reservationWaitMs = opts.reservationWaitMs ?? 30_000;
    const reserveWave = (size: number): void => {
      reservedCoderSlots += size;
      reservedCoderMB += size * coderReserveMB(opts.coderEngine);
    };
    const releaseWaveSlots = (size: number): void => {
      reservedCoderSlots = Math.max(0, reservedCoderSlots - size);
      reservedCoderMB = Math.max(0, reservedCoderMB - size * coderReserveMB(opts.coderEngine));
      // R2-P3-S02-M2: freed headroom goes to the FIFO head first.
      wakeSlotQueueHead();
    };
    const acquireWaveSlots = async (maxWanted: number): Promise<number> => {
      const waitStartedAt = Date.now();
      let ticket: SlotWaiter | null = null;
      const dequeue = (): void => {
        if (!ticket) return;
        const idx = slotWaitQueue.indexOf(ticket);
        if (idx >= 0) slotWaitQueue.splice(idx, 1);
        ticket = null;
        wakeSlotQueueHead();
      };
      let leasesRefreshedForWave = false;
      try {
        for (;;) {
          // L2: check before claiming — Stop between waves (or during
          // the previous wave's merge) launches nothing further; the
          // caller's deferral reporting runs instead.
          if (runStopped()) return 0;
          const myTurn = slotWaitQueue.length === 0 || (ticket !== null && slotWaitQueue[0] === ticket);
          if (myTurn) {
            // B18-L10: refresh before reserving (once per wave attempt).
            if (!leasesRefreshedForWave) {
              leasesRefreshedForWave = true;
              await refreshLeases(keys);
              if (runStopped()) return 0;
            }
            const cap = capFn(opts.coderEngine);
            if (cap > 0) {
              const size = Math.min(cap, maxWanted, keys.length);
              reserveWave(size);
              dequeue();
              return size;
            }
            // Cap 0: heap-driven (raw cap also 0) vs reservation-driven.
            // With an injected capFn the raw heap cap is unknowable, so a
            // 0 is treated as heap-driven (the test seam drives deferral).
            const heapDriven = opts.memoryCapFn ? true : rawMemoryCoderCap(opts.coderEngine) === 0;
            if (heapDriven) {
              if (opts.deferOnMemoryCapZero) return 0;
              // Direct-caller opt-in: waves of 1, still reserved so other
              // runs see the slot as taken.
              reserveWave(1);
              dequeue();
              return 1;
            }
            // Reservation-driven 0: fall through to the FIFO wait.
          }
          if (!ticket) {
            ticket = { wake: () => undefined };
            slotWaitQueue.push(ticket);
          }
          // M2: bounded wait — past the bound, defer to the serial
          // main agent rather than holding leases/claim for the
          // holder's whole wave sequence. Cancellation and the turn
          // deadline are re-checked at the top of every loop pass.
          if (Date.now() - waitStartedAt >= reservationWaitMs) return 0;
          const myTicket = ticket;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 100);
            myTicket.wake = () => { clearTimeout(timer); resolve(); };
          });
        }
      } finally {
        dequeue();
      }
    };
    logMemoryUsage(`parallel-build session=${opts.sessionId} spawning ${String(n)} coders in memory-capped waves, ${parts.map((p) => p.title).join(' | ')} ${heapLimitSummary()}`);

    // Prepare merge helpers BEFORE Pass 1 so disjoint coders can merge
    // and update UI immediately as each finishes. RAM Wave2 S11: the
    // previous index.html is NOT read here — it is only needed at
    // preview-restore time when no part owned/wrote index.html, so it
    // is read lazily there instead of being held for the whole run
    // (and not read at all in the common index-owning build).
    const writtenFiles: string[] = [];
    const partResults: ParallelCoderPartResult[] = new Array(n);
    let previewUrl: string | undefined;
    let deployedHtml: string | undefined;
    let indexContent: string | undefined;

    const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
    const safeSession = opts.sessionId ? projectDirStem(opts.sessionId) : '';
    const sessionIndexTarget = safeSession ? `projects/${safeSession}/index.html` : 'projects/index.html';

    // Run-scoped cancellation/deadline signal + periodic elapsed-time progress
    // ticks on still-running steps so long builds never look frozen.
    const runAbort = new AbortController();
    // R2-P2-S02-L4: only parts actually launched (coder + merge) are
    // active — queued wave parts are not running and must not
    // heartbeat. launchPart/retryOnePart add; merge completion removes.
    const activeCoders = new Set<number>();
    const partStartedAt = new Map<number, number>();
    const checkRunAborted = (): void => {
      if (runAbort.signal.aborted) return;
      if (safeIsCancelled()) {
        runAbort.abort(new DOMException('Cancelled by user', 'AbortError'));
        return;
      }
      // D-slice (2026-12-10, diagnosis §1.4): the deadline abort must
      // go through the SAME gate as every other enforcement site
      // (isTurnTimeLimitEnforced) — the old check read DISABLE_TURN_TIMEOUT
      // + turnDeadlineMs inline, so any future caller that set a deadline
      // would re-arm the coder abort even while the limit is supposed
      // to be off (in live the limit is disabled and the deadline is
      // deleted, so this is inert there — but it must stay inert).
      if (turnDeadlineReached()) {
        runAbort.abort(new DOMException('Turn deadline reached', 'AbortError'));
      }
    };
    checkRunAborted();
    const cancelWatchTimer = setInterval(checkRunAborted, 500);
    cancelWatchTimer.unref?.();
    const heartbeatTimer = setInterval(() => {
      if (activeCoders.size === 0 || safeIsCancelled()) return;
      for (const idx of activeCoders) {
        // L4: elapsed is per-part (from its own launch), not run start.
        const elapsedSec = Math.max(1, Math.round((Date.now() - (partStartedAt.get(idx) ?? startedAt)) / 1000));
        try {
          emitCoderStep(
            idx,
            coderLaunchLabel(idx),
            'running',
            withGroup(`${renderFileSummary(idx)} (${String(elapsedSec)}s elapsed)`, keyForPart(idx)?.group),
          );
        } catch { /* a UI callback fault must not kill the timer/process */ }
      }
    }, opts.heartbeatIntervalMs ?? 15_000);
    heartbeatTimer.unref?.();

    const mergePart = async (i: number, text: string, attempt: number, durationMs: number, filesOverride?: string[], groupNameOverride?: string, structuredFiles?: Array<{ rel: string; content: string }>): Promise<{ wroteAny: boolean; allWrittenElsewhere: boolean; cancelledMidMerge: boolean; writeError?: string; retryableError?: string; perFileErrors: Record<string, string>; deterministicErrorFiles: string[] }> => {
      const part = parts[i];
      const files = filesOverride ?? part.files;
      // R2-P2-S02-M4: a malformed coder result (non-string text) is a
      // wrote-nothing part, never a merge throw.
      const safeText = typeof text === 'string' ? text : '';
      // B18-M2: parse against the retry subset (files), not full part.
      // B18-L4: structured duplicates keep longer; empty structured
      // files do not block Aider; no structured hits -> try text.
      const parsed = new Map<string, string>();
      if (structuredFiles?.length) {
        for (const sf of structuredFiles) {
          // C18-M4: an explicit empty structured file is a written
          // empty placeholder (mirrors the explicit-empty FILE block).
          if (typeof sf.content !== 'string') continue;
          const r = resolveAllowedPath(sf.rel, files);
          if (!r) continue;
          const prev = parsed.get(r);
          if (prev === undefined || sf.content.length > prev.length) parsed.set(r, sf.content);
        }
      }
      // C18-M4: partial structured hits must not block the text parse
      // for the files they do not cover.
      const uncovered = files.filter((f) => !parsed.has(f));
      if (uncovered.length > 0) {
        for (const [k, v] of parseCoderOutput(safeText, uncovered)) {
          if (!parsed.has(k)) parsed.set(k, v);
        }
      }
      const aiderByFile = new Map<string, AiderEdit[]>();
      for (const e of parseAiderEdits(safeText, files)) {
        const list = aiderByFile.get(e.file) ?? [];
        list.push(e);
        aiderByFile.set(e.file, list);
      }
      let wroteAny = false;
      let wroteCount = 0; // files THIS merge newly wrote (label credit)
      // L3: a part whose files were ALL already written by an overlapping
      // coder wrote nothing itself, but its files exist on disk — it is
      // done, not failed. Tracked so the caller reports `done` instead
      // of `failed` with a nonsense diagnose hint.
      let allWrittenElsewhere = files.length > 0;
      let writeError: string | undefined;
      let retryableError: string | undefined;
      const perFileErrors: Record<string, string> = {};
      const deterministicErrorFiles: string[] = [];
      const recordError = (f: string, msg: string, retryable = false): void => {
        perFileErrors[f] = msg;
        if (retryable) {
          if (!retryableError) retryableError = msg;
        } else {
          if (!writeError) writeError = msg;
          if (!deterministicErrorFiles.includes(f)) deterministicErrorFiles.push(f);
        }
      };
      let cancelledMidMerge = false;
      for (const f of files) {
        // R2-P2-S02-M5: re-check cancellation BETWEEN files — Stop
        // during a merge must not write the remaining files.
        if ((runStopped() || runAbort.signal.aborted) && !isWritten(f)) {
          cancelledMidMerge = true;
          allWrittenElsewhere = false;
          break;
        }
        const fileState = perFileStateByPart[i].get(f);
        if (isWritten(f)) {
          if (fileState && fileState.status !== 'done') {
            fileState.status = 'done';
            fileState.note = 'written by another coder';
            delete fileState.error;
            try {
              const onDisk = await fs.readFile(path.join(process.cwd(), sessionTargetFile(f)), 'utf-8');
              fileState.lines = onDisk.split('\n').length;
            } catch {
              const own = parsed.get(f);
              if (own !== undefined) fileState.lines = own.split('\n').length;
            }
          }
          continue;
        }
        allWrittenElsewhere = false;
        let content = parsed.get(f);
        if (content === undefined) {
          const edits = aiderByFile.get(f) ?? aiderByFile.get(f.replace(/^[/\\]+/, ''));
          if (edits?.length) {
            const hasCreateEdit = edits.some((e) => e.search === '' || e.search === '\n'); // blank-line create shape too (L1)
            let baseContent: string | null = null;
            let readFailed = false;
            try {
              const viewed = await executeServerTool(
                'view_file',
                { AbsolutePath: sessionTargetFile(f), EndLine: AIDER_MERGE_VIEW_END_LINE },
                (a) => safeSendEvent({ type: 'action', action: a }),
                opts.execCtx,
              );
              if (typeof viewed === 'string' && /\[\.\.\. \d+ more lines/.test(viewed)) {
                // A18-L7: never reconstruct/write back a truncated base.
                content = undefined;
                recordError(f, `Aider merge refused for ${f}: existing file exceeds the ${String(AIDER_MERGE_VIEW_END_LINE)}-line merge view; tail would be lost`, true);
                markFailed(f);
                continue;
              }
              baseContent = typeof viewed === 'string' ? stripViewFileLineNumbers(viewed) : null;
              if (baseContent === null) readFailed = true;
            } catch {
              readFailed = true;
            }
            if (readFailed && hasCreateEdit) {
              // R2-P2-S13-M3: a create-edit (empty SEARCH) may only
              // proceed when absence/emptiness is PROVEN — "cannot
              // read" (unreadable, a directory, an error object) used
              // to be treated as "empty" and the merge overwrote the
              // existing file the coder believed it was creating.
              // lstat: ENOENT proves absence (a broken symlink lstats
              // fine, so it is NOT proven absent); a zero-size regular
              // file proves emptiness. Anything else stays a
              // retryable read failure.
              try {
                const st = await fs.lstat(path.join(process.cwd(), sessionTargetFile(f)));
                if (st.isFile() && st.size === 0) {
                  baseContent = '';
                  readFailed = false;
                }
              } catch (err: unknown) {
                if ((err as { code?: unknown } | null)?.code === 'ENOENT') {
                  baseContent = '';
                  readFailed = false;
                }
              }
            }
            if (readFailed) {
              content = undefined;
              recordError(f, `cannot read ${f} for Aider edits`, true);
            } else {
              try {
                content = applyAiderEdits(baseContent ?? '', edits);
              } catch (e) {
                content = undefined;
                recordError(f, `Aider edit failed for ${f}: ${e instanceof Error ? e.message : 'SEARCH text not found'}`, true);
              }
            }
          }
        }
        if (content === undefined) {
          markFailed(f);
          const attemptError = perFileErrors[f];
          if (fileState && attemptError !== undefined) {
            fileState.status = 'failed';
            fileState.error = attemptError;
            emitCoderStep(i, coderLaunchLabel(i), 'running', renderFileSummary(i));
          }
          continue;
        }
        if (fileState) fileState.status = 'writing';
        emitCoderStep(i, coderLaunchLabel(i), 'running', renderFileSummary(i, f));
        try {
          const res = await executeServerTool(
            'write_to_file',
            { TargetFile: sessionTargetFile(f), CodeContent: content, Overwrite: true },
            (a) => safeSendEvent({ type: 'action', action: a }),
            opts.execCtx,
          );
          const resObj = isRecord(res) ? res : null;
          if (resObj && (resObj.error || resObj.success === false)) {
            markFailed(f);
            const msg = typeof resObj.error === 'string' && resObj.error ? resObj.error : 'write failed';
            recordError(f, /access denied/i.test(msg) ? `write denied: ${msg}` : `write failed: ${msg}`);
            if (fileState) {
              fileState.status = 'failed';
              fileState.error = perFileErrors[f];
            }
            emitCoderStep(i, coderLaunchLabel(i), 'running', renderFileSummary(i));
          } else {
            wroteAny = true;
            wroteCount++;
            markWritten(f);
            const cleanPath = resObj && typeof resObj.cleanPath === 'string' && resObj.cleanPath ? resObj.cleanPath : f;
            writtenFiles.push(cleanPath);
            if (sessionTargetFile(f) === sessionIndexTarget) indexContent = content;
            if (resObj && typeof resObj.previewUrl === 'string' && resObj.previewUrl && !previewUrl) {
              previewUrl = resObj.previewUrl;
              deployedHtml = typeof resObj.deployedHtml === 'string' ? resObj.deployedHtml : undefined;
            }
            if (fileState) {
              fileState.status = 'done';
              fileState.lines = content.split('\n').length;
              delete fileState.error;
            }
            emitCoderStep(i, coderLaunchLabel(i), 'running', renderFileSummary(i));
          }
        } catch (e) {
          markFailed(f);
          recordError(f, `write failed: ${e instanceof Error ? e.message : 'write failed'}`);
          if (fileState) {
            fileState.status = 'failed';
            fileState.error = perFileErrors[f];
          }
          emitCoderStep(i, coderLaunchLabel(i), 'running', renderFileSummary(i));
        }
      }
      // C18-L5 follow-up: disjoint parts merge concurrently, so the old
      // global writtenSet delta credited sibling writes to this coder
      // (wrote 2/2 for a part with one failed file). wroteCount above
      // counts only files this merge itself newly wrote — a file
      // written by another coder is done, never re-credited (L2/G).
      const activeGroupName = groupNameOverride === '' ? undefined : (groupNameOverride ?? keyForPart(i)?.group);
      emitCoderStep(
        i,
        wroteAny
          ? `Parallel coder ${String(i + 1)}/${String(n)} wrote ${String(wroteCount)}/${String(part.files.length)} file(s)${attempt > 1 ? ' after retry' : ''}`
          : `Parallel coder ${String(i + 1)}/${String(n)} wrote nothing${attempt > 1 ? ' after retry' : ''} — ${part.title}`,
        wroteAny ? 'done' : 'error',
        withGroup(renderCompletionOutput(i, attempt), activeGroupName),
        Math.max(0.1, durationMs / 1000),
      );
      return { wroteAny, allWrittenElsewhere, cancelledMidMerge, perFileErrors, deterministicErrorFiles, ...(writeError ? { writeError } : {}), ...(retryableError ? { retryableError } : {}) };
    };

    interface WorkerCallOutput {
      text: string;
      model: string;
      usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens?: number };
      keyId?: string;
      provider?: string;
      groupName?: string;
      files?: Array<{ rel: string; content: string }>;
      userPrompt: string;
      startedAt: number;
      endedAt: number;
    }

    const settled: Array<PromiseSettledResult<WorkerCallOutput>> = new Array(n);
    // R2-P2-S02-M1: parts deferred by a 0 memory cap — never retried
    // either; the serial main agent writes their files.
    const deferredParts = new Set<number>();
    const wroteAnyByPart: boolean[] = new Array(n).fill(false);
    const retryableErrorByPart: Array<string | undefined> = new Array(n);
    const perFileErrorsByPart: Array<Record<string, string>> = Array.from({ length: n }, () => ({}));
    const deterministicErrorFilesByPart: Array<string[]> = Array.from({ length: n }, () => []);
    // RAM Wave2 S11 (drop-at-merge): after a part merges, its full
    // coder text is replaced by just the diagnosis + copied 500-char
    // preview below — the retry pass reads only those, so a finished
    // coder's whole output (up to 8 MiB for Antigravity) no longer
    // sits in heap across later waves / the retry pass, and the next
    // wave's cap re-measure is not inflated by it. Token accounting
    // is likewise captured at merge time (ledgerByPart) so the usage
    // ledger never needs the text or user prompt again.
    interface RetainedCoderOutput {
      diagnosis: CoderOutputDiagnosis | null;
      rawPreview: string;
    }
    const retainedByPart: Array<RetainedCoderOutput | null> = new Array(n).fill(null);
    interface CoderLedgerEntry {
      model: string;
      promptTokens: number;
      completionTokens: number;
      cachedTokens?: number;
      estimated: boolean;
      keyName: string;
      groupName?: string;
    }
    const ledgerByPart: Array<CoderLedgerEntry | null> = new Array(n).fill(null);
    const recordLedger = (i: number, v: WorkerCallOutput): void => {
      if (ledgerByPart[i]) return;
      ledgerByPart[i] = {
        model: v.model,
        promptTokens: v.usage?.prompt_tokens ?? estimateTokens(v.userPrompt),
        completionTokens: v.usage?.completion_tokens ?? estimateTokens(v.text),
        cachedTokens: v.usage?.cached_tokens,
        estimated: !v.usage,
        keyName: v.keyId ?? keyForPart(i).id,
        // C18-L8: group of the key ACTUALLY used; when a fallback key
        // ran without reporting its group, omit rather than mislabel.
        ...((v.groupName ?? (!v.keyId || v.keyId === keyForPart(i).id ? keyForPart(i).group : undefined))
          ? { groupName: v.groupName ?? keyForPart(i).group } : {}),
      };
    };
    const dropFullText = (i: number): void => {
      const item = settled[i];
      if (item?.status === 'fulfilled') {
        item.value.text = '';
        item.value.userPrompt = '';
        item.value.files = undefined;
      }
    };

    // Gate overlapping parts on earlier overlapping parts so part-0 ownership
    // stays deterministic (Scenario G), while disjoint parts merge immediately!
    const partTargetSets = parts.map((p) => new Set(p.files.map((f) => targetKeyOf(f))));
    const overlapDeps: number[][] = parts.map((_, i) => {
      const deps: number[] = [];
      for (let j = 0; j < i; j++) {
        for (const t of partTargetSets[i]) {
          if (partTargetSets[j].has(t)) {
            deps.push(j);
            break;
          }
        }
      }
      return deps;
    });
    const mergeDoneResolvers: Array<() => void> = [];
    const mergeDonePromises = parts.map(
      (_, i) =>
        new Promise<void>((resolve) => {
          mergeDoneResolvers[i] = resolve;
        }),
    );
    // C18-L5: no global merge lock — overlap deps already order the
    // parts that share a target; disjoint parts merge concurrently.
    // A finished coder also releases its wave slot before merging
    // (releaseWaveSlotFor below), so merge waits never hold memory
    // reservations hostage.
    let waveSlotsRemaining = 0;
    const waveSlotReleasedFor = new Set<number>();
    const releaseWaveSlotFor = (i: number): void => {
      if (waveSlotReleasedFor.has(i) || waveSlotsRemaining <= 0) return;
      waveSlotReleasedFor.add(i);
      waveSlotsRemaining -= 1;
      releaseWaveSlots(1);
    };

    const readExistingSeeds = (files: string[]): Promise<ExistingFileSeed[]> =>
      readExistingSeedsForFiles(files, opts.sessionId);
    try {
      // Memory-fix round S1 (2026-12-10): wave batching — parts launch
      // in waves (acquireWaveSlots: memoryAwareCoderCap, re-measured per
      // wave, R2-P1-S02-M2) and each wave's Promise.allSettled is awaited
      // before the next wave launches, so at most the current wave's
      // size coders are ever in flight at once. This bounds simultaneous
      // in-flight coders for ANY caller of runParallelCoders, not only
      // tryRunParallelBuild. Merge/overlap semantics are unchanged: a
      // part still merges as soon as it finishes (after any earlier
      // overlapping part's merge), and the merge lock still serialises
      // merges.
      const launchPart = async (part: BuildPart, i: number): Promise<void> => {
        const s = Date.now();
        // R2-P2-S02-M4: EVERYTHING in a part (prompt build, coder call,
        // merge, callbacks) is isolated — a throw fails only this part
        // and the wave (Promise.allSettled below) never abandons
        // sibling coders to write detached after leases release.
        try {
        logMemoryUsage(`parallel-build session=${opts.sessionId} coder ${String(i + 1)}/${String(n)} spawn part=${part.title}`);
        // R2-P2-S02-L4: running only from actual launch, active until
        // the merge completes (not just the coder call).
        activeCoders.add(i);
        partStartedAt.set(i, s);
        emitCoderStep(i, coderLaunchLabel(i), 'running', withGroup(renderFileSummary(i), keyForPart(i)?.group));
        const userPrompt = coderUserPrompt(opts.task, partArchitectures[i], i, n, { ...part, files: part.files.map(sessionTargetFile) }, await readExistingSeeds(part.files));
        try {
          const callRes = await coderFn({
            system: CODER_SYSTEM,
            user: userPrompt,
            chain: codingChain(),
            pinKeyId: keyForPart(i).id,
            pinKeyFingerprint: keyFingerprint(keyForPart(i).key),
            leaseHolder,
            assignedKeyFingerprints,
            ownerKey: runOwnerKey,
            googleSub: runGoogleSub,
            maxTokens: parallelCoderMaxTokensForPart(part.files.length),
            timeoutMs: PARALLEL_CODER_TIMEOUT_MS,
            assignedFiles: part.files.map(sessionTargetFile),
            signal: runAbort.signal,
          });
          const value: WorkerCallOutput = {
            ...callRes,
            usage: normalizeCoderUsage(callRes?.usage),
            // M4: coerce a malformed result so ledger/merge/preview
            // string handling can never throw on it.
            text: typeof callRes?.text === 'string' ? callRes.text : '',
            model: typeof callRes?.model === 'string' ? callRes.model : 'unknown',
            userPrompt, startedAt: s, endedAt: Date.now(),
          };
          settled[i] = { status: 'fulfilled', value };
        } catch (reason: unknown) {
          settled[i] = { status: 'rejected', reason };
        }

        { // merge section (throws land in the M4 catch below)
          if (overlapDeps[i].length > 0) {
            await Promise.all(overlapDeps[i].map((j) => mergeDonePromises[j]));
          }
          releaseWaveSlotFor(i); // C18-L5: slot freed before merge
          await (async () => {
            const key = keyForPart(i);
            const item = settled[i];
            const fulfilled = item.status === 'fulfilled' ? item.value : null;
            const durationMs = fulfilled ? fulfilled.endedAt - fulfilled.startedAt : Date.now() - s;
            const base: ParallelCoderPartResult = {
              title: part.title,
              files: part.files,
              keyId: fulfilled?.keyId ?? key.id,
              provider: fulfilled?.provider ?? key.provider,
              ...((fulfilled?.groupName ?? (!fulfilled?.keyId || fulfilled.keyId === key.id ? key.group : undefined))
                ? { groupName: fulfilled?.groupName ?? key.group } : {}),
              model: fulfilled ? fulfilled.model : 'unknown',
              status: 'failed',
              durationMs,
              startedAt: fulfilled ? fulfilled.startedAt : s,
              endedAt: fulfilled ? fulfilled.endedAt : Date.now(),
              promptTokens: fulfilled ? (fulfilled.usage?.prompt_tokens ?? estimateTokens(fulfilled.userPrompt)) : (usageFromError(item.status === 'rejected' ? item.reason : undefined)?.prompt_tokens ?? 0),
              completionTokens: fulfilled ? (fulfilled.usage?.completion_tokens ?? estimateTokens(fulfilled.text || '')) : (usageFromError(item.status === 'rejected' ? item.reason : undefined)?.completion_tokens ?? 0),
              estimated: fulfilled ? !fulfilled.usage : false,
            };
            // S11: capture token accounting now, while the text and
            // prompt still exist; both are dropped at merge below.
            if (fulfilled) recordLedger(i, fulfilled);
            else if (item.status === 'rejected') {
              const u = usageFromError(item.reason);
              if (u && !ledgerByPart[i]) {
                ledgerByPart[i] = {
                  model: 'unknown', promptTokens: u.prompt_tokens,
                  completionTokens: u.completion_tokens, cachedTokens: u.cached_tokens,
                  estimated: false, keyName: key.id,
                  ...(key.group ? { groupName: key.group } : {}),
                };
              }
            }
            if (runStopped() || runAbort.signal.aborted) {
              dropFullText(i);
              partResults[i] = { ...base, status: 'skipped' };
              emitCoderStep(
                i,
                `Parallel coder ${String(i + 1)}/${String(n)} cancelled — ${part.title}`,
                'error',
                withGroup(`Cancelled before merge — coder output discarded.\n${renderCompletionOutput(i, 1)}`, key.group),
                Math.max(0.1, (Date.now() - startedAt) / 1000),
              );
              return;
            }
            if (item.status === 'rejected') {
              const reason: unknown = item.reason;
              const reasonMsg = reason instanceof Error
                ? reason.message
                : typeof reason === 'string'
                  ? reason
                  : 'coder call failed';
              for (const f of part.files) if (!isWritten(f)) markFailed(f); // B18-L1
              retainedByPart[i] = null;
              wroteAnyByPart[i] = false;
              retryableErrorByPart[i] = undefined;
              perFileErrorsByPart[i] = {};
              deterministicErrorFilesByPart[i] = [];
              partResults[i] = { ...base, failureReason: `coder call failed: ${reasonMsg.slice(0, 200)}`, rawPreview: '' };
              emitCoderStep(
                i,
                `Parallel coder ${String(i + 1)}/${String(n)} failed — ${part.title}`,
                'error',
                withGroup(`Coder call failed: ${reasonMsg.slice(0, 200)}\n${renderCompletionOutput(i, 1)}`, key.group),
                Math.max(0.1, durationMs / 1000),
              );
              safeSendEvent({
                type: 'action',
                action: `⚠️ Parallel coder ${String(i + 1)}/${String(n)} failed (${part.title})`,
              });
              return;
            }
            const text = item.value.text;
            const merged = await mergePart(i, text, 1, durationMs, undefined, fulfilled?.groupName ?? (fulfilled?.keyId && fulfilled.keyId !== key.id ? '' : undefined), fulfilled?.files);
            const wroteAny = merged.wroteAny;
            // L3: every file already written by an overlapping coder —
            // the part is done (its files are on disk), not failed.
            const doneElsewhere = !wroteAny && merged.allWrittenElsewhere;
            const done = wroteAny || doneElsewhere;
            wroteAnyByPart[i] = wroteAny;
            retryableErrorByPart[i] = merged.retryableError;
            perFileErrorsByPart[i] = merged.perFileErrors;
            deterministicErrorFilesByPart[i] = merged.deterministicErrorFiles;
            // S11: diagnose ONCE at merge (the retry reads the stored
            // diagnosis, never the full text again) and keep only the
            // copied 500-char preview.
            const diagnosis = done ? null : diagnoseCoderOutput(text, part.files);
            const preview = done ? '' : rawPreviewOf(text);
            if (!done) {
              console.warn(`[parallel-build] coder ${String(i + 1)}/${String(n)} (${key.id}, ${fulfilled?.model ?? 'unknown'}) wrote nothing — ${merged.writeError ?? diagnosis?.hint ?? 'coder wrote nothing'}`);
            }
            const firstReasons = [...new Set(Object.values(merged.perFileErrors))];
            const missingAfterMerge = part.files.filter((f) => !isWritten(f));
            partResults[i] = {
              ...base,
              // M5: cancelled mid-merge with nothing written is skipped
              // (like cancelled-before-merge), not failed.
              status: done ? 'done' : merged.cancelledMidMerge && !wroteAny ? 'skipped' : 'failed',
              // C18-L8: a partial part (1 of 10 written) reports its
              // missing files in failureReason, not a clean 'done'.
              ...(done && missingAfterMerge.length > 0 ? {
                failureReason: `partial: wrote ${String(part.files.length - missingAfterMerge.length)}/${String(part.files.length)} file(s); missing: ${missingAfterMerge.join(', ')}`,
              } : done ? {} : {
                failureReason: firstReasons.length > 0
                  ? firstReasons.join('; ')
                  : (merged.writeError ?? diagnosis?.hint ?? 'coder wrote nothing'),
                ...(Object.keys(merged.perFileErrors).length > 0 ? { perFileReasons: merged.perFileErrors } : {}),
                rawPreview: preview,
              }),
            };
            // S11 drop-at-merge: a done part retains nothing; a failed
            // part retains only diagnosis + preview for its retry.
            retainedByPart[i] = done ? null : { diagnosis, rawPreview: preview };
            dropFullText(i);
            const partDoneCount = part.files.filter((f) => isWritten(f)).length;
            safeSendEvent({
              type: 'action',
              action: done
                ? `✅ Parallel coder ${String(i + 1)}/${String(n)} finished (${String(partDoneCount)}/${String(part.files.length)} files)${doneElsewhere ? ' — files written by another coder' : ''}`
                : `⚠️ Parallel coder ${String(i + 1)}/${String(n)} wrote 0/${String(part.files.length)} files — checking retry`,
            });
          })();
        }
        } catch (err: unknown) {
          // M4: convert any merge/callback/prompt throw into this
          // part's result. A result already recorded (throw came from
          // a post-merge callback) stands.
          const msg = err instanceof Error ? err.message : String(err);
          const wroteSomething = part.files.some((f) => isWritten(f));
          wroteAnyByPart[i] = wroteSomething;
          // S11: a merge/callback throw must not lose the ledger entry
          // or the retry diagnosis, and must not leave the full text
          // retained either — capture both, then drop the text.
          {
            const item = settled[i];
            if (item?.status === 'fulfilled') {
              recordLedger(i, item.value);
              if (!wroteSomething && !retainedByPart[i] && partResults[i]?.status !== 'skipped') {
                retainedByPart[i] = {
                  diagnosis: diagnoseCoderOutput(item.value.text, part.files),
                  rawPreview: rawPreviewOf(item.value.text),
                };
              }
              dropFullText(i);
            }
          }
          if (!partResults[i]) {
            for (const f of part.files) if (!isWritten(f)) markFailed(f);
            partResults[i] = {
              title: part.title, files: part.files,
              keyId: keyForPart(i).id, provider: keyForPart(i).provider,
              ...(keyForPart(i).group ? { groupName: keyForPart(i).group } : {}),
              model: 'unknown', status: wroteSomething ? 'done' : 'failed',
              durationMs: Date.now() - s, startedAt: s, endedAt: Date.now(),
              promptTokens: 0, completionTokens: 0, estimated: false,
              ...(wroteSomething ? {} : { failureReason: `merge failed: ${msg.slice(0, 200)}`, rawPreview: '' }),
            };
          }
          try {
            emitCoderStep(
              i,
              `Parallel coder ${String(i + 1)}/${String(n)} ${wroteSomething ? 'finished' : 'failed'} — ${part.title}`,
              wroteSomething ? 'done' : 'error',
              withGroup(`Merge/callback error: ${msg.slice(0, 200)}\n${renderCompletionOutput(i, 1)}`, keyForPart(i).group),
              Math.max(0.1, (Date.now() - s) / 1000),
            );
          } catch { /* the callback that threw may throw again — swallow */ }
        } finally {
          activeCoders.delete(i);
          mergeDoneResolvers[i]();
        }
      };
      // R2-P1-S02-M2 + R2-P2-S02-M1/M2: wave size re-measured and
      // slots reserved per wave (acquireWaveSlots above) — heap grown
      // by earlier waves shrinks later ones, a 0 cap defers the rest
      // of a tryRun-originated run, and concurrent runs share slots.
      // M4: allSettled — the run never proceeds (or releases leases)
      // while a launched coder is still writing.
      for (let w = 0; w < parts.length;) {
        const waveSize = await acquireWaveSlots(parts.length - w);
        if (waveSize === 0) {
          // M2/L2: 0 can mean heap deferral, reservation-wait bound,
          // Stop, or turn deadline — name the stopped cases honestly.
          const cancelledNow = runStopped();
          for (let i = w; i < parts.length; i++) {
            deferredParts.add(i);
            wroteAnyByPart[i] = false;
            for (const f of parts[i].files) if (!isWritten(f)) markFailed(f);
            partResults[i] = {
              title: parts[i].title, files: parts[i].files,
              keyId: keyForPart(i).id, provider: keyForPart(i).provider,
              ...(keyForPart(i).group ? { groupName: keyForPart(i).group } : {}),
              model: 'unknown', status: 'skipped',
              durationMs: 0, startedAt, endedAt: Date.now(),
              promptTokens: 0, completionTokens: 0, estimated: false,
              failureReason: cancelledNow
                ? 'cancelled before launch'
                : 'deferred: memory cap reached — serial main agent writes these files',
            };
            try {
              emitCoderStep(
                i,
                `Parallel coder ${String(i + 1)}/${String(n)} ${cancelledNow ? 'cancelled' : 'deferred (memory cap)'} — ${parts[i].title}`,
                'error',
                withGroup(renderCompletionOutput(i, 1), keyForPart(i).group),
              );
            } catch { /* UI callback fault must not abort deferral */ }
            mergeDoneResolvers[i]();
          }
          break;
        }
        waveSlotsRemaining = waveSize;
        try {
          const wave = parts.slice(w, w + waveSize);
          await Promise.allSettled(wave.map((part, k) => launchPart(part, w + k)));
        } finally {
          // Parts that merged already released their own slot (C18-L5).
          if (waveSlotsRemaining > 0) releaseWaveSlots(waveSlotsRemaining);
          waveSlotsRemaining = 0;
        }
        w += waveSize;
      }

      const ledger = opts.usageLedger;
      if (ledger) {
        // S11: entries were captured at merge time (recordLedger) —
        // the full texts/prompts are already dropped by now.
        ledgerByPart.forEach((entry, i) => {
          if (!entry) return;
          addLlmStep(ledger, {
            kind: 'llm', agent: 'parallel-coder', model: entry.model, tier: costTierOfModel(entry.model),
            promptTokens: entry.promptTokens,
            completionTokens: entry.completionTokens,
            cachedTokens: entry.cachedTokens,
            estimated: entry.estimated, note: `parallel coder ${String(i + 1)}/${String(n)} — ${parts[i].title}`,
            keyName: entry.keyName,
            ...(entry.groupName ? { groupName: entry.groupName } : {}),
          });
        });
      }

      // S11: full texts were already dropped at merge time (above);
      // failed parts retain only diagnosis + preview for the retry.

      if (runStopped() || runAbort.signal.aborted) {
        // L2: coders already ran (and may have written files) by this
        // point, so `ran` is true — false is only for cancellation
        // before launch (see the docstring above).
        return {
          ...empty,
          ran: true,
          cancelled: true,
          writtenFiles,
          skippedFiles: parts.flatMap((p, i) => (partResults[i]?.status === 'done' ? [] : p.files)),
          endedAt: Date.now(),
          parts: parts.map((part, i) => {
            const item = settled[i];
            const prev = partResults[i];
            if (prev) return prev;
            return {
              title: part.title, files: part.files, keyId: keyForPart(i).id, provider: keyForPart(i).provider,
              ...(keyForPart(i).group ? { groupName: keyForPart(i).group } : {}),
              model: item?.status === 'fulfilled' ? item.value.model : 'unknown',
              status: 'skipped' as const, durationMs: 0, startedAt, endedAt: Date.now(),
              promptTokens: 0, completionTokens: 0, estimated: false,
            };
          }),
        };
      }

    // Retry (2026-12-02 live failure): a coder that wrote NOTHING gets
    // exactly ONE more attempt — on the CHEAP chain (the coding chain is
    // the first attempt; if it is unavailable/exhausted the cheap chain
    // is the fallback, never a silent failure) with a different key and
    // a prompt that names the failure. A part that wrote even one file
    // is not retried — the main agent finishes its missing files.
    // M26: a part whose merge returned a DETERMINISTIC writeError
    // (S18 ownership, protected path) is NOT retried for THOSE files:
    // the same writes would be denied again on the cheap chain. PAR-M2:
    // the exclusion is PER FILE, not per part — a part with one denied
    // file and one retryable file IS retried, for the retryable file
    // only. A part is skipped only when every file is deterministically
    // denied or already written. R1 M3: a part whose only failure is a
    // RETRYABLE content error (Aider SEARCH miss, read failure —
    // retryableError, no writeError) IS retried, and the retry hint
    // names that failure so the retry can fix it.
    const failedIdx = wroteAnyByPart.map((w, i) => {
      if (w) return -1;
      // M1: deferred parts are the serial main agent's, never retried.
      // M5: a part skipped by mid-merge cancellation is not retried.
      if (deferredParts.has(i) || partResults[i]?.status === 'skipped') return -1;
      const denied = new Set(deterministicErrorFilesByPart[i] ?? []);
      const hasRetryableFile = parts[i].files.some((f) => !denied.has(f) && !isWritten(f));
      return hasRetryableFile ? i : -1;
    }).filter((i) => i >= 0);
    // S11: a failed part that will NOT be retried needs its retained
    // diagnosis no more (partResults carries reason + preview).
    // Retried parts keep theirs: the retry reads the stored diagnosis
    // (and, on retry failure, the stored rawPreview).
    {
      const retrySet = new Set(failedIdx);
      retainedByPart.forEach((retained, i) => {
        if (retained && !retrySet.has(i)) retainedByPart[i] = null;
      });
    }
    if (failedIdx.length && !runStopped() && !runAbort.signal.aborted) {
      // Element type carries `| undefined`: the spare list may be
      // shorter than failedIdx (pool short, or a test passing fewer
      // spares), so spareKeys[p] is genuinely nullable and the retry
      // below must handle an unpinned spare.
      // M1: a key-pool READ failure while gathering spares must not
      // discard the partial first-pass result — the retry is best-effort
      // (its docstring: an empty list means the retry runs unpinned on
      // the cheap chain instead of not running at all). Only a
      // non-pool-read error still propagates. The throw-before-the-run
      // behaviour in assignDistinctKeys is unaffected.
      let spareKeys: Array<RouterKey | undefined>;
      try {
        spareKeys = opts.spareKeys ?? await assignSpareKeys(
          new Set(keys.map((k) => k.id)),
          failedIdx.length,
          leaseHolder,
          runOwnerKey,
          new Set(keys.map((k) => routerKeyGroup(k))),
          runGoogleSub,
          new Set([...keys, ...suppliedSpares].map((k) => keyFingerprint(k.key))),
        );
      } catch (err) {
        if (!isKeyPoolReadFailed(err)) throw err;
        console.error('[parallel-build] Spare-key pool read failed (KEY_POOL_READ_FAILED) — retry runs unpinned; partial first-pass result is kept.');
        spareKeys = [];
      }
      for (const sk of spareKeys) if (sk && !leasedKeys.some((k) => k.provider === sk.provider && k.key === sk.key)) leasedKeys.push(sk);
      // R2-P2-S02-L4: the `retrying` running step is emitted in
      // retryOnePart at actual launch, not for every queued retry here.
      // H13: on a TRUNCATED first attempt the retry asks for the MISSING
      // files only (or one file) — re-asking for the whole part at the
      // same cap truncates deterministically again. The retry part is
      // the missing subset; its token cap scales to that subset.
      const retryFilesByPart = new Map<number, string[]>();
      // L36: retry start times — a rejected retry carries no timing, so
      // the real duration needs its own record (not a hardcoded 0.1s).
      const retryStartedAt: number[] = [];
      // Memory-fix round S1 (2026-12-10): the retry pass is wave-batched,
      // so a burst of simultaneous retries cannot re-create the peak the
      // cap just avoided. R2-P1-S02-M2: the wave size is re-measured per
      // wave (acquireWaveSlots), NOT the launch-time size. S11: failed
      // parts retain only diagnosis + preview here, and each retry wave
      // merges (dropping its texts) before the next wave launches. The
      // retry always runs on the cheap CHAT chain, so the first-attempt
      // wave size (Antigravity reserve when the first attempt was
      // Antigravity) is conservative for it.
      let unpinnedRetryChain: Promise<unknown> = Promise.resolve();
      const retryOnePartInner = async (i: number, p: number): Promise<{ text: string; model: string; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens?: number }; keyId?: string; provider?: string; files?: Array<{ rel: string; content: string }>; userPrompt: string; startedAt: number; endedAt: number }> => {
        const s = Date.now();
        retryStartedAt[p] = s;
        const spare = spareKeys[p];
        activeCoders.add(i);
        partStartedAt.set(i, s);
        emitCoderStep(
          i,
          `Parallel coder ${String(i + 1)}/${String(n)} retrying — ${parts[i].title}`,
          'running',
          withGroup(`${renderFileSummary(i)} · retrying missing files`, spare?.group ?? keyForPart(i)?.group),
        );
        // S11: diagnosis was computed at first-attempt merge time;
        // the full first-attempt text is long dropped.
        const diagnosis = retainedByPart[i]?.diagnosis ?? null;
        // PAR-M2: retry only files that are neither written nor
        // deterministically denied — a denied file is never re-asked
        // (it would be denied again), and a written file is never
        // re-written.
        const denied = new Set(deterministicErrorFilesByPart[i] ?? []);
        const missing = parts[i].files.filter((f) => !isWritten(f) && !denied.has(f));
        // Truncation is deterministic at the same cap for the whole
        // part, so the retry asks for ONE missing file only — 8000
        // tokens is ample for a single file, and the rest fall to the
        // main agent exactly like a partial success.
        const retryFiles = diagnosis?.kind === 'truncated' && missing.length > 0
          ? missing.slice(0, 1)
          : missing;
        retryFilesByPart.set(i, retryFiles);
        // B18-L2: sibling retry already wrote everything — no coder call.
        if (retryFiles.length === 0) {
          return { text: '', model: 'none', userPrompt: '', startedAt: s, endedAt: Date.now() };
        }
        const retryPart: BuildPart = {
          title: retryFiles.length === parts[i].files.length ? parts[i].title : `${parts[i].title} (missing: ${retryFiles.join(', ')})`,
          files: retryFiles,
        };
        // R1 M3: the retry hint names the CONTENT failure when there
        // is one (an Aider SEARCH miss tells the retry exactly which
        // SEARCH text to fix); otherwise the parser diagnosis.
        const hint = retryableErrorByPart[i] ?? (diagnosis ? diagnosis.hint : 'coder call failed');
        const userPrompt = coderRetryPrompt(opts.task, partArchitectures[i], i, n, { ...retryPart, files: retryPart.files.map(sessionTargetFile) }, hint, await readExistingSeeds(retryFiles));
        // Cheap-chain CHAT retry (retryCoderFn) — never a second
        // Antigravity interaction, even when the first attempt ran on
        // Antigravity.
        const callRetry = () => retryCoderFn({
          system: CODER_SYSTEM,
          user: userPrompt,
          chain: cheapChain(),
          pinKeyId: spare?.id,
          pinKeyFingerprint: spare ? keyFingerprint(spare.key) : undefined,
          leaseHolder,
          // M4: include lazily assigned spares too — a sibling retry's
          // spare is as assigned as a first-pass part key.
          assignedKeyFingerprints: [
            ...assignedKeyFingerprints,
            ...spareKeys.flatMap((sk) => (sk ? [keyFingerprint(sk.key)] : [])),
          ],
          ownerKey: runOwnerKey,
          googleSub: runGoogleSub,
          maxTokens: parallelCoderMaxTokensForPart(retryFiles.length),
          timeoutMs: PARALLEL_CODER_TIMEOUT_MS,
          assignedFiles: retryFiles.map(sessionTargetFile),
          signal: runAbort.signal,
        });
        // B18-L7: unpinned retries run one at a time so two siblings
        // cannot land on the same router key concurrently.
        let retryCallResult: Awaited<ReturnType<typeof callRetry>>;
        if (spare) {
          retryCallResult = await callRetry();
        } else {
          const run = unpinnedRetryChain.then(callRetry, callRetry);
          unpinnedRetryChain = run.then(() => undefined, () => undefined);
          retryCallResult = await run;
        }
        const { text, model, usage, keyId, provider, files: retryFilesStructured } = retryCallResult;
        return {
          // M4: coerce malformed retry results like the first pass.
          text: typeof text === 'string' ? text : '',
          model: typeof model === 'string' ? model : 'unknown',
          usage: normalizeCoderUsage(usage), keyId, provider, files: retryFilesStructured, userPrompt, startedAt: s, endedAt: Date.now(),
        };
      };
      // R2-P3-S02-L1: a retry that throws leaves activeCoders at once
      // (the heartbeat must not keep it 'running'); a fulfilled retry
      // stays active until its merge completes in the loop below,
      // which deletes it per part.
      const retryOnePart = async (i: number, p: number): ReturnType<typeof retryOnePartInner> => {
        try {
          return await retryOnePartInner(i, p);
        } catch (err) {
          activeCoders.delete(i);
          throw err;
        }
      };
      // RAM Wave2 S11: each retry wave is MERGED (and its full texts
      // dropped) before the next wave launches — retry outputs no
      // longer accumulate across all waves alongside the first
      // attempts. Merge order stays failedIdx order (waves are
      // sequential, parts merge in wave order), slots are released
      // before merging so other runs are not blocked by disk writes,
      // and the next wave's cap re-measure sees the freed heap.
      // R2-P2-S02-M1: retries deferred by a 0 memory cap (never ran).
      // M2/L2: also deferred by the reservation-wait bound or a
      // stopped turn — the reason names which.
      let deferredRetryReason = 'retry deferred: memory cap reached';
      type RetrySettled = PromiseSettledResult<Awaited<ReturnType<typeof retryOnePart>>>;
      const mergeRetryPart = async (p: number, rs: RetrySettled, deferred: boolean): Promise<void> => {
        const i = failedIdx[p];
        const prev = partResults[i];
        const spareGroup = spareKeys[p]?.group;
        const dropRetryText = (): void => {
          if (rs.status === 'fulfilled') {
            rs.value.text = '';
            rs.value.userPrompt = '';
            rs.value.files = undefined;
          }
          retainedByPart[i] = null;
        };
        if (deferred) {
          // M1: the retry never launched — not retried, files stay
          // failed for the serial main agent.
          partResults[i] = {
            ...prev, status: 'failed',
            failureReason: prev.failureReason
              ? `${prev.failureReason}; ${deferredRetryReason}`
              : deferredRetryReason,
          };
          try {
            emitCoderStep(
              i,
              `Parallel coder ${String(i + 1)}/${String(n)} retry deferred (memory cap) — ${parts[i].title}`,
              'error',
              withGroup(renderCompletionOutput(i, 1), spareGroup),
            );
          } catch { /* UI callback fault must not abort the loop */ }
          activeCoders.delete(i); // L1: never launched / merge settled
          dropRetryText();
          return;
        }
        // R2-P2-S02-M5: cancellation is re-checked at EVERY iteration —
        // Stop during the retry merge loop discards the remaining
        // retries instead of writing them (the old code sampled once
        // before the loop). A retry that finished after Stop has its
        // output discarded, never merged.
        if (runStopped() || runAbort.signal.aborted) {
          // M16: the retrying step above was emitted `running` — close
          // it as cancelled so it never spins forever after Stop.
          // R2-P2-S02-L5: the retry DID run — count its duration and,
          // when fulfilled, its tokens even though output is discarded.
          const retryMs = rs.status === 'fulfilled'
            ? rs.value.endedAt - rs.value.startedAt
            : Date.now() - (retryStartedAt[p] ?? Date.now());
          partResults[i] = {
            ...prev, retried: true, status: 'failed',
            durationMs: prev.durationMs + Math.max(0, retryMs),
            endedAt: Date.now(),
            ...(rs.status === 'fulfilled' ? {
              promptTokens: prev.promptTokens + (rs.value.usage?.prompt_tokens ?? estimateTokens(rs.value.userPrompt)),
              completionTokens: prev.completionTokens + (rs.value.usage?.completion_tokens ?? estimateTokens(rs.value.text)),
              estimated: prev.estimated || !rs.value.usage,
            } : {}),
          };
          emitCoderStep(
            i,
            `Parallel coder ${String(i + 1)}/${String(n)} cancelled — ${parts[i].title}`,
            'error',
            // L4: the retry was cancelled before merging, so its output
            // wrote nothing — render the completion as attempt 1 (the
            // files on disk are the first attempt's), never claiming
            // "after retry".
            withGroup(`Cancelled before retry merge — retry output discarded.\n${renderCompletionOutput(i, 1)}`, spareGroup),
            Math.max(0.1, (Date.now() - (retryStartedAt[p] ?? startedAt)) / 1000),
          );
          activeCoders.delete(i); // L1: cancelled retry is not running
          dropRetryText();
          return;
        }
        if (rs.status === 'rejected') {
          const reason: unknown = rs.reason;
          const reasonMsg = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : 'coder retry failed';
          const ru = usageFromError(reason);
          partResults[i] = {
            ...prev,
            retried: true,
            status: 'failed',
            ...(ru ? {
              promptTokens: prev.promptTokens + ru.prompt_tokens,
              completionTokens: prev.completionTokens + ru.completion_tokens,
            } : {}),
            // R2-P2-S02-L5: a rejected retry still spent its elapsed time.
            durationMs: prev.durationMs + Math.max(0, Date.now() - (retryStartedAt[p] ?? Date.now())),
            endedAt: Date.now(),
            ...(spareGroup ? { groupName: spareGroup } : {}),
            // M28: keep the first attempt's reason alongside the retry's.
            failureReason: prev.failureReason ? `first attempt: ${prev.failureReason}; retry failed: ${reasonMsg.slice(0, 200)}` : `retry failed: ${reasonMsg.slice(0, 200)}`,
            // S11: first attempt's copied preview, retained at merge.
            rawPreview: retainedByPart[i]?.rawPreview ?? '',
          };
          // The retry produced nothing, so the files stay as attempt 1
          // left them (pending, never shown done) and are named missing.
          emitCoderStep(
            i,
            `Parallel coder ${String(i + 1)}/${String(n)} retry failed — ${parts[i].title}`,
            'error',
            withGroup(`Coder retry failed: ${reasonMsg.slice(0, 200)}\n${renderCompletionOutput(i, 2)}`, spareGroup),
            // L36: real elapsed time, not a hardcoded 0.1s.
            Math.max(0.1, (Date.now() - (retryStartedAt[p] ?? Date.now())) / 1000),
          );
          activeCoders.delete(i); // L1: rejected retry is not running
          dropRetryText();
          return;
        }
        const v = rs.value;
        // B18-L2: zero retry files = everything already written.
        if ((retryFilesByPart.get(i)?.length ?? 1) === 0) {
          const allDone = parts[i].files.every((f) => isWritten(f));
          partResults[i] = {
            ...prev, retried: true, status: allDone ? 'done' : 'failed',
            failureReason: allDone ? undefined : prev.failureReason,
            rawPreview: allDone ? undefined : prev.rawPreview,
            endedAt: Date.now(),
          };
          activeCoders.delete(i);
          dropRetryText();
          return;
        }
        const retryDurationMs = v.endedAt - v.startedAt;
        const text = v.text;
        // R2-P2-S02-M4: a retry merge/callback throw fails only this
        // part (with its accounting), never the whole run.
        let merged: Awaited<ReturnType<typeof mergePart>>;
        try {
          merged = await mergePart(i, text, 2, retryDurationMs, retryFilesByPart.get(i), spareGroup, v.files);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const wroteSomething = parts[i].files.some((f) => isWritten(f));
          partResults[i] = {
            ...prev, retried: true, model: v.model,
            durationMs: prev.durationMs + retryDurationMs, endedAt: v.endedAt,
            promptTokens: prev.promptTokens + (v.usage?.prompt_tokens ?? estimateTokens(v.userPrompt)),
            completionTokens: prev.completionTokens + (v.usage?.completion_tokens ?? estimateTokens(text)),
            estimated: prev.estimated || !v.usage,
            status: wroteSomething ? 'done' : 'failed',
            ...(wroteSomething ? {} : {
              failureReason: prev.failureReason ? `first attempt: ${prev.failureReason}; retry merge failed: ${msg.slice(0, 200)}` : `retry merge failed: ${msg.slice(0, 200)}`,
              rawPreview: rawPreviewOf(text),
            }),
          };
          try {
            emitCoderStep(i, `Parallel coder ${String(i + 1)}/${String(n)} retry ${wroteSomething ? 'finished' : 'failed'} — ${parts[i].title}`,
              wroteSomething ? 'done' : 'error',
              withGroup(`Retry merge/callback error: ${msg.slice(0, 200)}\n${renderCompletionOutput(i, 2)}`, spareGroup),
              Math.max(0.1, retryDurationMs / 1000));
          } catch { /* swallow repeat callback fault */ }
          activeCoders.delete(i); // L1: merge settled (threw) — not running
          dropRetryText();
          return;
        }
        if (spareGroup) {
          partResults[i] = { ...partResults[i], groupName: spareGroup };
        }
        const wroteAny = merged.wroteAny;
        // L3 (retry): a retry file already written by another coder's
        // retry is done, not failed.
        const doneElsewhere = !wroteAny && merged.allWrittenElsewhere;
        const done = wroteAny || doneElsewhere;
        // S11: diagnose the retry output once, then drop its full text.
        const diagnosis = done ? null : diagnoseCoderOutput(text, retryFilesByPart.get(i) ?? parts[i].files); // C18-M4
        if (!done) {
          console.warn(`[parallel-build] coder ${String(i + 1)}/${String(n)} retry (${keyForPart(i).id}, ${v.model}) wrote nothing — ${merged.writeError ?? diagnosis?.hint ?? 'coder wrote nothing'}`);
        }
        // M28: preserve the first attempt's reason alongside the retry's;
        // rawPreview is the copied preview of the RETRY's text; estimated
        // is true if EITHER attempt was estimated.
        const retryReasons = [...new Set(Object.values(merged.perFileErrors))];
        const retryReason = retryReasons.length > 0
          ? retryReasons.join('; ')
          : (merged.writeError ?? diagnosis?.hint ?? 'coder wrote nothing');
        const mergedReasons = { ...(prev.perFileReasons ?? {}), ...merged.perFileErrors };
        partResults[i] = {
          ...prev,
          retried: true,
          model: v.model,
          durationMs: prev.durationMs + retryDurationMs,
          endedAt: v.endedAt,
          promptTokens: prev.promptTokens + (v.usage?.prompt_tokens ?? estimateTokens(v.userPrompt)),
          completionTokens: prev.completionTokens + (v.usage?.completion_tokens ?? estimateTokens(text)),
          estimated: prev.estimated || !v.usage,
          status: done ? 'done' : 'failed',
          // C18-L8: partial-after-retry names the still-missing files.
          failureReason: done
            ? (parts[i].files.some((f) => !isWritten(f))
              ? `partial: wrote ${String(parts[i].files.filter((f) => isWritten(f)).length)}/${String(parts[i].files.length)} file(s); missing: ${parts[i].files.filter((f) => !isWritten(f)).join(', ')}`
              : undefined)
            : (prev.failureReason ? `first attempt: ${prev.failureReason}; retry: ${retryReason}` : retryReason),
          ...(Object.keys(mergedReasons).length > 0 ? { perFileReasons: mergedReasons } : {}),
          rawPreview: done ? undefined : rawPreviewOf(text),
        };
        // S11 drop-at-merge: neither attempt's full text is retained
        // past this merge, whatever the outcome.
        dropRetryText();
        // L1: merge complete — the heartbeat must not flip this part
        // back to 'running' during later merges / preview deploy.
        activeCoders.delete(i);
      };
      // R2-P1-S02-M2 + R2-P2-S02-M1/M2: same per-wave slot acquisition
      // as the first pass; S11 merges each wave before the next launch.
      for (let w = 0; w < failedIdx.length;) {
        const waveSize = await acquireWaveSlots(failedIdx.length - w);
        if (waveSize === 0) {
          if (runStopped()) deferredRetryReason = 'retry deferred: cancelled before launch';
          for (let p = w; p < failedIdx.length; p++) {
            const spare = spareKeys[p];
            if (spare) retryKeyByPart.set(failedIdx[p], { provider: spare.provider, id: spare.id });
            await mergeRetryPart(p, { status: 'rejected', reason: new Error(deferredRetryReason) }, true);
          }
          break;
        }
        let waveResults: RetrySettled[];
        try {
          const wave = failedIdx.slice(w, w + waveSize);
          waveResults = await Promise.allSettled(wave.map((i, k) => retryOnePart(i, w + k)));
        } finally {
          releaseWaveSlots(waveSize);
        }
        // Ledger + retry-key recording for this wave, before its
        // merges drop the texts. L1: the retryCoderFn's reported key
        // wins; else the pinned spare (the retry was pinned to it, so
        // it is the key the attempt ran under even when the call
        // itself failed). renderCompletionOutput reads this for
        // attempt 2, so the completion line names chat + the spare
        // key, not the first attempt's engine/key.
        waveResults.forEach((rs, k) => {
          const p = w + k;
          const i = failedIdx[p];
          const spare = spareKeys[p];
          if (spare) retryKeyByPart.set(i, { provider: spare.provider, id: spare.id });
          if (rs.status !== 'fulfilled') {
            const ru = usageFromError(rs.reason);
            if (ledger && ru) {
              addLlmStep(ledger, {
                kind: 'llm', agent: 'parallel-coder', model: 'unknown', tier: costTierOfModel('unknown'),
                promptTokens: ru.prompt_tokens, completionTokens: ru.completion_tokens,
                cachedTokens: ru.cached_tokens, estimated: false,
                note: `parallel coder ${String(i + 1)}/${String(n)} — ${parts[i].title} (retry, failed)`,
                keyName: spare?.id ?? 'unpinned',
                ...(spare?.group ? { groupName: spare.group } : {}),
              });
            }
            return;
          }
          if ((retryFilesByPart.get(i)?.length ?? 1) === 0) return;
          const v = rs.value;
          if (v.keyId) {
            retryKeyByPart.set(i, { provider: v.provider ?? spare?.provider ?? keyForPart(i).provider, id: v.keyId });
          }
          if (ledger) {
            const u = v.usage;
            addLlmStep(ledger, {
              kind: 'llm', agent: 'parallel-coder', model: v.model, tier: costTierOfModel(v.model),
              promptTokens: u?.prompt_tokens ?? estimateTokens(v.userPrompt),
              completionTokens: u?.completion_tokens ?? estimateTokens(v.text),
              // Slice 1: provider-reported cached input tokens, when reported.
              cachedTokens: u?.cached_tokens,
              estimated: !u, note: `parallel coder ${String(i + 1)}/${String(n)} — ${parts[i].title} (retry)`,
              keyName: v.keyId ?? spare?.id ?? 'unpinned',
              ...(spare?.group ? { groupName: spare.group } : {}),
            });
          }
        });
        for (let k = 0; k < waveResults.length; k++) {
          await mergeRetryPart(w + k, waveResults[k], false);
        }
        w += waveSize;
      }
    }

    // Preview fix: re-deploy the real index page's own content (kept from
    // the merge, not re-read from disk) so the live preview shows the
    // site's entry point. When no part wrote index.html at all, re-deploy
    // the PREVIOUS session index.html (lazily read above) for the same
    // reason. L36: only when NO part owned index.html at all — when the
    // owning part FAILED, the preview must not silently show the old
    // site while the result reports failed files.
    const indexOwned = parts.some((p) => p.files.some((f) => sessionTargetFile(f) === sessionIndexTarget));
    // S11 lazy read: the previous index is read only now, and only
    // when it will actually be re-deployed (no part owned/wrote
    // index.html, so no coder touched it during the run).
    let restoreContent = indexContent;
    if (restoreContent === undefined && !indexOwned && !runStopped() && !runAbort.signal.aborted) {
      // C18-M5: same guards as the seed reader — lstat (no symlink),
      // realpath containment inside the session dir, size ceiling —
      // a planted symlink or multi-MB index must never be re-deployed.
      try {
        const sessionDirAbs = opts.sessionId
          ? path.join(process.cwd(), 'projects', projectDirStem(opts.sessionId))
          : path.join(process.cwd(), 'projects');
        const prevPath = path.join(sessionDirAbs, 'index.html');
        const st = await fs.lstat(prevPath);
        if (st.isFile() && !st.isSymbolicLink() && st.size <= 2 * 1024 * 1024) {
          const [realFile, realDir] = await Promise.all([
            fs.realpath(prevPath).catch(() => null),
            fs.realpath(sessionDirAbs).catch(() => sessionDirAbs),
          ]);
          if (realFile && (realFile === realDir || realFile.startsWith(`${realDir}${path.sep}`))) {
            const handle = await fs.open(prevPath, 'r');
            try {
              const buf = Buffer.alloc(st.size);
              const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
              restoreContent = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, bytesRead));
            } finally { await handle.close().catch(() => undefined); }
          }
        }
      } catch { /* no previous index — nothing to restore */ }
    }
    if (restoreContent !== undefined && !runStopped() && !runAbort.signal.aborted) {
      // B18-L12: final index preview replaces any earlier page; a
      // failed re-deploy must not leave a stale preview standing.
      previewUrl = undefined;
      deployedHtml = undefined;
      try {
        const redeployed = await deployHtmlFile(restoreContent, opts.sessionId);
        if (redeployed.success && redeployed.url) {
          previewUrl = redeployed.url;
          deployedHtml = redeployed.html;
        }
      } catch { /* ignore — preview only */ }
    }

      return {
        ran: true,
        cancelled: runStopped() || runAbort.signal.aborted,
        parts: partResults,
        writtenFiles,
        failedFiles: [...failedSet.values()],
        // M1/M5: deferred and cancelled-skipped parts' unwritten files.
        skippedFiles: parts.flatMap((part, i) =>
          partResults[i]?.status === 'skipped' ? part.files.filter((f) => !isWritten(f)) : []),
        previewUrl,
        deployedHtml,
        startedAt,
        endedAt: Date.now(),
      };
    } finally {
      clearInterval(cancelWatchTimer);
      clearInterval(heartbeatTimer);
    }
  } finally {
    leaseRefreshStopped = true;
    clearInterval(leaseRefreshTimer);
    // Phase 6: every lease this run holds is released here — even when a
    // coder throws, the run is cancelled mid-merge, or the merge itself
    // throws. A lease is never left to the 10-min TTL. releaseKey is a
    // no-op for a key this holder never leased, so releasing the whole
    // leased set is always safe. R2-P2-S02-L3: supplied spares (used or
    // not) and excess keys are released too — ownership transferred to
    // this run when they were handed in. R2-P3-S02-M4: the part keys
    // are included explicitly — the Antigravity adapter no longer
    // releases its pinned key's run lease mid-wave, and a pinned key
    // the adapter leased after the last refresh may not be in
    // leasedKeys yet; holder-only release makes this safe either way.
    const toRelease = [...keys, ...leasedKeys, ...suppliedSpares, ...excessKeys];
    const seenRelease = new Set<string>();
    const dedupedRelease = toRelease.filter((k) => {
      const id = `${k.provider}:${k.key}`;
      if (seenRelease.has(id)) return false;
      seenRelease.add(id);
      return true;
    });
    await Promise.allSettled(dedupedRelease.map((k) => releaseKey(k.provider, k.key, leaseHolder, k.googleSub ?? undefined)));
  }
}

// ---------------------------------------------------------------------------
// Hook entry point (called from executeToolWithLiveEvents after a successful
// omo_coordinate). Returns null when the build stays serial. A total
// key-pool read failure throws the coded KEY_POOL_READ_FAILED instead of
// returning null — null is only for single-part / unparseable plans, <2
// keys, or an already-started run.
// ---------------------------------------------------------------------------
/**
 * Session-target mapping (2026-12-02 live failure, dashboard build):
 * coder files are website files for THIS session, so they belong under
 * projects/<sessionId>/ — the only place the preview/verify read, and the
 * only place a paired turn may write (S18 modelRepoSourceWriteDenied
 * refuses bare src/... writes for non-legacy pairings, and bare src/...
 * otherwise pollutes the repo root). Files already under projects/ are
 * left as-is. Session id sanitized like the L1 snapshot above.
 * The main agent's fallback nudges use this same rule so the model is
 * told the prefixed path, never the bare name.
 */
export function sessionFileTarget(f: string, sessionId?: string | null): string {
  const safe = sessionId ? projectDirStem(sessionId) : '';
  const base = safe ? `projects/${safe}` : 'projects';
  // A20-H2: normalize first (backslashes, leading /, . and ..) and clamp
  // anything escaping back inside the session dir (basename) — a part
  // file of `../x` (or an absolute path, or `projects/../../x`) used to
  // escape the session dir.
  const cleaned = path.posix.normalize((f || '').replace(/\\/g, '/').replace(/^\/+/, ''));
  // R2-P2-S02-L7: a directory input (`projects/`, `src/`, `a/`) must
  // never resolve to a directory path — clamp it to a literal file
  // inside that directory (the session dir for a bare `projects/`).
  // normalizePlanFile/normalizeCoderPath reject these earlier; this
  // covers direct-caller parts.
  if (cleaned.endsWith('/')) {
    const dir = cleaned.replace(/\/+$/, '');
    if (!dir || dir === 'projects') return `${base}/file`;
    return sessionFileTarget(`${dir}/file`, sessionId);
  }
  // L4: for exactly `.` / `..` the basename IS the escape
  // (`basename('..')` is `'..'`), so appending it verbatim clamps
  // nothing — `projects/<s>/..` escapes the session dir and
  // `projects/<s>/.` is a directory, not a file. Fall back to a literal
  // file name inside the session dir instead.
  if (cleaned === '.' || cleaned === '..') {
    return `${base}/file`;
  }
  if (cleaned.startsWith('../') || path.posix.isAbsolute(cleaned)) {
    // R2-P1-S02-L2: basename('../..') IS '..' (same for '../../..' and
    // 'a/../..'), so appending it verbatim returns the escape itself —
    // `projects/<s>/..` resolves outside the session dir. Clamp to a
    // literal file name when the basename is still an escape.
    const b = path.posix.basename(cleaned);
    return (b === '.' || b === '..') ? `${base}/file` : `${base}/${b}`;
  }
  // C1: a bare `projects/<file>` (exactly two segments — the session-less
  // path the old planner rule manufactured) is re-rooted into THIS
  // session, never left in the global projects/ dir. A path that already
  // names a session dir (`projects/<session>/…`, 3+ segments) is left
  // as-is — its second segment is a session id, not a filename. The
  // executor's ownership guard is the enforcement for foreign paths
  // (it refuses the write with a clear error); silently re-rooting a
  // foreign path into this session would redirect the write onto this
  // session's same-named file instead of refusing it. (Merge R1: the
  // coders branch's R1 L5 foreign clamp did the redirect — removed;
  // test-main-agent-session-paths pins the leave-as-is contract, and
  // the executor's own H3 mirror in geminiService.ts agrees.)
  if (safe) {
    const bare = /^projects\/([^/]+)$/.exec(cleaned);
    if (bare) return `projects/${safe}/${bare[1]}`;
  }
  if (cleaned.startsWith('projects/')) {
    // Already session-scoped by the caller — keep it, unless the
    // normalization above let it escape projects/ (handled above).
    return cleaned;
  }
  const resolved = path.posix.normalize(path.posix.join(base, cleaned));
  if (resolved !== base && !resolved.startsWith(`${base}/`)) {
    return `${base}/${path.posix.basename(cleaned)}`;
  }
  return resolved;
}

/** B18-H1/M1: seed existing assigned files without ever sending
 * secret/symlink/outside-session contents to a provider, and without
 * buffering whole large files. Existing-but-unseeded files are marked
 * omitted so the prompt forbids whole-file replacement. */
export async function readExistingSeedsForFiles(
  files: string[],
  sessionId?: string,
  rootDir: string = process.cwd(),
): Promise<ExistingFileSeed[]> {
  const out: ExistingFileSeed[] = [];
  let total = 0;
  // C18-M1(a): root stem must match sessionFileTarget's projectDirStem
  // (truncation + hash), or long/special ids lose every seed.
  const safe = sessionId ? projectDirStem(sessionId) : '';
  const sessionRoot = path.resolve(rootDir, 'projects', ...(safe ? [safe] : []));
  const realSessionRoot = await fs.realpath(sessionRoot).catch(() => sessionRoot);
  for (const f of files) {
    const target = sessionFileTarget(f, sessionId);
    const full = path.resolve(rootDir, target);
    // C18-M1(b): with no session id, an explicit projects/<seg>/… target
    // names SOME session — never seed another session's file.
    const explicitSessionPath = /^projects\/[^/]+\//.test(f.replace(/\\/g, '/').replace(/^\/+/, ''));
    const inside = (!sessionId && explicitSessionPath)
      ? false
      : full === sessionRoot || full.startsWith(`${sessionRoot}${path.sep}`);
    let st;
    try { st = await fs.lstat(full); } catch { continue; /* new file */ }
    if (!inside || isSecretPath(target) || isSecretPath(f) || st.isSymbolicLink() || !st.isFile()) {
      out.push({ file: f, content: '', omitted: true });
      continue;
    }
    const real = await fs.realpath(full).catch(() => null);
    if (!real || !(real === realSessionRoot || real.startsWith(`${realSessionRoot}${path.sep}`))) {
      out.push({ file: f, content: '', omitted: true });
      continue;
    }
    if (st.size === 0) continue;
    const cap = Math.min(20000, 60000 - total);
    if (cap <= 0) {
      out.push({ file: f, content: '', omitted: true });
      continue;
    }
    try {
      const handle = await fs.open(full, 'r');
      try {
        const buf = Buffer.alloc(Math.min(st.size, cap));
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        const slice = buf.subarray(0, bytesRead);
        if (slice.includes(0)) {
          out.push({ file: f, content: '', omitted: true });
          continue;
        }
        // C18-M1(c): fatal UTF-8 decode — a non-UTF-8 file, or a cap
        // slice ending mid-sequence, must not be presented as a
        // complete seed (whole-file replace would write garble back).
        // A split trailing sequence trims to the valid prefix and is
        // marked truncated; invalid bytes anywhere else omit the seed.
        let raw: string | null = null;
        let splitTail = false;
        try {
          raw = new TextDecoder('utf-8', { fatal: true }).decode(slice);
        } catch {
          if (bytesRead < st.size) {
            for (let trim = 1; trim <= 3 && trim < slice.length; trim++) {
              try {
                raw = new TextDecoder('utf-8', { fatal: true }).decode(slice.subarray(0, slice.length - trim));
                splitTail = true;
                break;
              } catch { /* keep trimming */ }
            }
          }
        }
        if (raw === null) {
          out.push({ file: f, content: '', omitted: true });
          continue;
        }
        const content = raw.slice(0, cap);
        if (!content) continue;
        out.push({ file: f, content, truncated: splitTail || st.size > bytesRead || raw.length > cap });
        total += content.length;
      } finally { await handle.close().catch(() => undefined); }
    } catch {
      out.push({ file: f, content: '', omitted: true });
    }
  }
  return out;
}

export async function tryRunParallelBuild(opts: {
  planText: string;
  task: string;
  architecture?: string;
  sessionId?: string;
  execCtx: ToolExecutionContext;
  sendEvent?: (data: Record<string, unknown>) => void;
  isCancelled?: () => boolean;
  coderFn?: CoderFn;
  /** Coder engine for the first attempt ('chat' default) — threaded
   * into runParallelCoders; the retry stays on the cheap chat chain. */
  coderEngine?: CoderEngine;
  /** 2026-12-06: the acting account's Firebase uid — threaded into
   * key assignment + runParallelCoders so the coders draw the caller's
   * own Firestore pool keys. Falls back to execCtx.googleSub when
   * absent; null = signed out (fail-closed). */
  googleSub?: string | null;
  usageLedger?: TurnUsage;
  /** Injectable memory cap (tests) — threaded into runParallelCoders. */
  memoryCapFn?: (coderEngine?: CoderEngine) => number;
}): Promise<ParallelBuildResult | null> {
  if (!opts.planText || hasParallelBuildRun(opts.sessionId) || opts.execCtx.parallelBuildRan) return null;
  // A18-M6: external FreeLLMAPI ignores pin/lease/owner isolation; stay serial there.
  if (!opts.coderFn && process.env.FREE_LLM_API_URL && process.env.FREE_LLM_API_KEY) return null;
  // R2-P2-S02-L1: claim the session SYNCHRONOUSLY, before the first
  // await — the old check-then-mark-at-end let two concurrent
  // invocations (or two session-less calls sharing the standalone
  // holder) both run, lease the same keys and race writes. The claim
  // is released in the finally on every serial-return/throw path; a
  // completed run converts it into the done-mark below.
  const claimKey = opts.sessionId || '__standalone__';
  if (parallelBuildInFlight.has(claimKey)) return null;
  parallelBuildInFlight.add(claimKey);
  // R2-P2-S02-L8: keys assigned here are released on any throw before
  // ownership transfers to runParallelCoders (which releases its own
  // leases in its finally).
  let assignedKeys: RouterKey[] = [];
  let ownershipTransferred = false;
  let statusWorking = false;
  const leaseHolder = parallelBuildLeaseHolder(opts.sessionId);
  const safeSendEvent = (data: Record<string, unknown>): void => {
    try { opts.sendEvent?.(data); } catch { /* C18-L9: degrade, never fail the turn */ }
  };
  const releaseAssignedKeys = async (): Promise<void> => {
    await Promise.allSettled(assignedKeys.map((k) => releaseKey(k.provider, k.key, leaseHolder, k.googleSub ?? undefined)));
  };
  try {
    const parts = splitPlanIntoParts(opts.planText, PARALLEL_CODERS_MAX, opts.sessionId);
    if (!parts || parts.length < 2) return null;
    const totalFiles = parts.reduce((sum, p) => sum + p.files.length, 0);
    const maxPartFiles = Math.max(...parts.map((p) => p.files.length));
    const minPartFiles = Math.min(...parts.map((p) => p.files.length));
    const needsRebalance = maxPartFiles >= 6 && maxPartFiles - minPartFiles >= 3;
    // C18-L1: a balanced 7/7 plan is NOT re-dealt into 3 parts; more
    // coders only for skew or genuinely huge parts (>10 files each).
    const desiredCoders = (needsRebalance || maxPartFiles > 10)
      ? Math.min(PARALLEL_CODERS_MAX, Math.max(parts.length, Math.ceil(totalFiles / 5)))
      : parts.length;
    // Phase 6: one holder for the whole run — assignDistinctKeys leases
    // under it, runParallelCoders releases under it in its finally.
    // R1 M2: assign only the queuing pairing's keys (+ shared env keys).
    // 2026-12-06: without the uid the pool is invisible to the coders.
    const runGoogleSub = opts.googleSub ?? opts.execCtx.googleSub ?? null;
    const keys = await assignDistinctKeys(desiredCoders, leaseHolder, ownerKeyForPairing(opts.execCtx.pairingId ?? null), runGoogleSub, { geminiOnly: opts.coderEngine === 'antigravity' });
    assignedKeys = keys;
    if (keys.length < 2) {
      // A run that never starts must not hold leases until the TTL.
      await releaseAssignedKeys();
      return null;
    }
    if (opts.coderEngine === 'antigravity' && keys.filter((k) => k.provider === 'gemini').length < 2) {
      await releaseAssignedKeys();
      return null;
    }
    // Memory-fix round S1 (2026-12-10): the memory-aware cap is the third
    // min-term beside the key gate. 0 means heap is already at/above 70%
    // of the old-space ceiling (or other runs reserved every slot,
    // R2-P2-S02-M2) — do not launch coders at all; return null so the
    // existing serial main-agent path builds the files (the fail-soft
    // fallback), releasing every lease promptly as above.
    const memoryCoders = (opts.memoryCapFn ?? memoryAwareCoderCap)(opts.coderEngine);
    if (memoryCoders === 0) {
      console.warn(`[parallel-build] session=${opts.sessionId} heap at/above 70% of old-space ceiling (${heapLimitSummary()}) — staying serial`);
      await releaseAssignedKeys();
      return null;
    }
    // R2-P2-S02-M3: activeCoders bounds CONCURRENCY only. Keys leased
    // beyond it are released promptly; the parts themselves are never
    // re-dealt bigger under memory/key pressure — waves reuse the
    // active keys across the original parts.
    const activeCoders = Math.min(keys.length, memoryCoders);
    const activeKeys = keys.slice(0, activeCoders);
    if (activeKeys.length < keys.length) {
      await Promise.allSettled(keys.slice(activeCoders).map((k) => releaseKey(k.provider, k.key, leaseHolder, k.googleSub ?? undefined)));
    }
    assignedKeys = activeKeys;
    // R2-P1-S02-M1: a 1-coder "parallel" run never starts — release
    // the one active key too and stay serial, before any event.
    if (activeCoders < 2) {
      await releaseAssignedKeys();
      return null;
    }
    // Rebalance only UP (a lopsided plan split into more, smaller
    // parts when the plan shape asks for it) — never down to the
    // concurrency cap (M3).
    const useParts = (needsRebalance || desiredCoders > parts.length)
      ? balanceParts(parts, Math.max(desiredCoders, parts.length), true)
      : parts;
    // M31: coders get the plan's design section (not a blind 3000-char
    // prefix). Per-file contracts are NOT appended here: runParallelCoders
    // appends THIS part's contracts to each coder's prompt (PAR-H1) — a
    // shared architecture carrying every part's contracts leaks cross-part
    // files into each coder's prompt.
    const architecture = opts.architecture || extractArchitecture(opts.planText);
    safeSendEvent({ type: 'agent_status', agent: 'planner', status: 'done' });
    statusWorking = true;
    safeSendEvent({
      type: 'agent_status',
      agent: 'parallel-coder',
      status: 'working',
      detail: `${String(useParts.length)} coders`,
    });
    // R2-P1-S02-M1: the "Launching N parallel coders" action event is
    // emitted inside runParallelCoders, after its n < 2 / cancelled
    // guards — emitting it here announced runs that never launched.
    ownershipTransferred = true;
    const result = await runParallelCoders({
      task: opts.task,
      architecture,
      planText: opts.planText,
      parts: useParts,
      keys: activeKeys,
      sessionId: opts.sessionId,
      execCtx: opts.execCtx,
      sendEvent: opts.sendEvent,
      isCancelled: opts.isCancelled,
      coderFn: opts.coderFn,
      coderEngine: opts.coderEngine,
      usageLedger: opts.usageLedger ?? opts.execCtx.usageLedger,
      leaseHolder,
      googleSub: runGoogleSub,
      // R2-P2-S02-M1: production runs defer on a mid-run 0 cap.
      deferOnMemoryCapZero: true,
      memoryCapFn: opts.memoryCapFn,
    });
    // R2-P2-S02-L2: the closing status is emitted for EVERY outcome —
    // ran:false / cancelled-before-launch used to leave the UI status
    // `working` forever.
    const pcStatus = !result.ran || result.cancelled || (result.writtenFiles.length === 0 && result.failedFiles.length > 0)
      ? 'failed'
      : 'done';
    try {
      safeSendEvent({
        type: 'agent_status',
        agent: 'parallel-coder',
        status: pcStatus,
        detail: `${String(result.writtenFiles.length)} files`,
      });
    } catch { /* a status-callback fault must not lose the result */ }
    if (result.ran && !result.cancelled) {
      markParallelBuildDone(opts.sessionId);
      opts.execCtx.parallelBuildRan = true;
      // BVF §1 step 5: surface scaffold files the plan named but no part
      // owned, even when the parse dropped them — the main agent is told
      // to write them itself (apiOrchestrator note below).
      result.unassignedPlanFiles = findUnassignedScaffoldFiles(opts.planText, result.parts, opts.sessionId);
    }
    return result;
  } catch (err) {
    // L2: close the working status on throw too. L8: release assigned
    // keys when the throw happened before ownership transferred
    // (balanceParts/extractArchitecture/status emits); after transfer
    // runParallelCoders' finally already released them.
    if (statusWorking) {
      try {
        safeSendEvent({ type: 'agent_status', agent: 'parallel-coder', status: 'failed', detail: '0 files' });
      } catch { /* swallow repeat callback fault */ }
    }
    if (!ownershipTransferred) await releaseAssignedKeys();
    throw err;
  } finally {
    parallelBuildInFlight.delete(claimKey);
  }
}
