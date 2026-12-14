// Antigravity coder adapter (wiring slice, 2026-12-03).
//
// Adapts the Antigravity remote agent (server/agent/antigravity.ts) to the
// parallel-build CoderFn shape, so a build part can run on the Antigravity
// agent instead of a plain chat coder. One interaction per part, each on
// its own leased Gemini key, Hydrogen pinned inside the client (this
// adapter NEVER names another model), token-budget guarded by
// DEFAULT_BUDGET_TOKENS.
//
// How it works: lease one Gemini key (the part's pinned key first —
// pinKeyFingerprint / pinKeyId carried by runParallelCoders — else the
// first leasable key in the pool), start one Antigravity task with the
// part's system+user prompt, then read the extracted snapshot files and
// synthesize "--- FILE: <path> ---" blocks from them, which the existing
// parseCoderOutput / mergePart machinery consumes unchanged. The merge,
// the wrote-nothing retry (cheap chat chain) and verify are untouched.
//
// Honest failure, never silent success:
//  - "incomplete" (budget exhausted) throws an Error NAMING the budget,
//    so the part records failureReason and the cheap-chain retry can run.
//  - a client throw is rethrown with context.
//  - a completed task whose snapshot holds no usable files returns empty
//    text, which the merge treats as wrote-nothing (retry path), not as
//    a success.
//
// The API key is caller-supplied from the pool and is NEVER logged,
// persisted, or included in the returned text. The snapshot dir is
// removed in `finally` (caller-owned cleanup, per antigravity.ts).
//
// Timeout: the parallel-coder call cap (90s) is far below a remote
// agent's minutes-long run, so the adapter floors the TOTAL budget at
// DEFAULT_TIMEOUT_MS (10 min) and only honours a longer caller cap.
// R2-P2-S02-H1: that floor is one budget for the WHOLE part — every key
// attempt draws from the same deadline (the old code gave each key its
// own 10 minutes), and the caller's abort signal (Stop / turn deadline)
// is checked before every attempt and forwarded into the task, so a
// Stop ends the part promptly instead of after the remote run.
import { lstat, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ANTIGRAVITY_MODEL,
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_TIMEOUT_MS,
  startAntigravityTask,
} from "./antigravity.ts";
import { KARPATHY_GUIDELINES } from "./karpathyGuidelines.ts";
import { isSecretBasename, isSecretDirName, isSecretPath } from "./secretDenyList.ts";
import { isPermanentInvalidKeyError, keyFingerprint, leaseKey, releaseKey } from "./keyState.ts";
import { listRouterKeys, recordRouterKeyFailure, type RouterKey } from "../router/keys.ts";
import type { CoderFn } from "./parallelBuild.ts";

/** Snapshot dirs the agent's workspace can never contribute as files.
 * Secret-store dirs (.ssh/.aws/.gnupg/.docker/.kube/.azure) are
 * skipped via isSecretDirName and COUNTED as omissions
 * (R2-P3-S20-M3) — these two are build artefacts, skipped silently. */
const SKIP_DIR_NAMES = new Set(["node_modules", ".git", "dist", "build", ".next", "vendor", "coverage", ".cache", "out", "target"]);
/** A snapshot file bigger than this is skipped (never a website source). */
const MAX_SNAPSHOT_FILE_BYTES = 1_000_000;
/** Total cap on snapshot content collected per coder (memory-fix S2).
 * A website build's snapshot is source text — even a large React
 * scaffold (index.html, App.tsx, components, CSS) is typically well
 * under 1 MB, so 8 MB leaves ~8x headroom while bounding per-coder
 * string accumulation to 8 MB of content (plus the single joined copy,
 * released promptly) instead of ~100 MB for a 100 x 1 MB snapshot.
 * Across 4 concurrent coders that is <=32 MB of content vs ~400 MB
 * unbounded. JS strings are UTF-16, so heap cost can approach ~2x the
 * byte cap per copy — the cap is set low enough that even doubled, 4
 * coders stay well inside the ~250 MB V8 heap. Exported for the
 * memory-fix S2 test. Do NOT raise without re-measuring live heap. */
export const MAX_SNAPSHOT_TOTAL_BYTES = 8 * 1024 * 1024;
/** Monotonic sequence for per-part fallback lease holders (M4) when a
 * part carries no pin to derive one from. */
let antigravityAttemptSeq = 0;

/** The agent works in its own sandbox — its workspace files ARE the
 * deliverable, so it must not burn tokens pasting file contents into
 * its reply (the snapshot is collected automatically). */
const ANTIGRAVITY_WORKSPACE_NOTE =
  "Work in your sandbox workspace: create each assigned file there with its complete contents — the files in your workspace are the deliverable. Do not paste file contents into your reply; the workspace snapshot is collected automatically.";

/** PAR-M4: the Antigravity agent is a background worker with its own
 * sandbox workspace — it writes files there, it does NOT print them.
 * The chat coder's system prompt (CODER_SYSTEM: `--- FILE: ---` blocks
 * + Aider SEARCH/REPLACE) is wrong for it: pasted file contents burn
 * the token budget and the Aider format is meaningless to a workspace
 * agent. This prompt replaces opts.system wholesale; the snapshot
 * collection (not the reply) is the deliverable.
 *
 * Exported for the Karpathy proof test (test-karpathy-guidelines.ts):
 * the Antigravity prompt must carry the same shared Karpathy block as
 * the chat coder, verbatim. */
export const ANTIGRAVITY_SYSTEM_PROMPT = [
  'You are a background Coder worker in a parallel multi-agent build. You NEVER talk to the user — the main agent does that.',
  'Write ONLY the files assigned to you, in your sandbox workspace, with their complete contents — the files in your workspace are the deliverable.',
  'Follow the shared design in the architecture spec so your files match the other parts. Do not write any file outside your assigned list.',
  'Token discipline (nonhuman): minimal correct diff, no narration, no filler, no unrequested comments/blank-line padding, and no re-printing unchanged code. Never cut validation, auth, or escaping to save tokens.',
  // Karpathy coding guidelines (karpathyGuidelines.ts) — the same shared
  // block the chat coder carries, so both engines follow the same rules.
  KARPATHY_GUIDELINES,
].join('\n');

/** PAR-M4: the chat coder's output-format reminder (`--- FILE: ---` /
 * Aider blocks) is appended to every coder user prompt — cut it before
 * the prompt reaches the workspace agent. The marker is matched
 * literally here, never imported from parallelBuild.ts (that would
 * create an import cycle: parallelBuild imports this adapter). */
const FORMAT_SUFFIX_MARKER = 'Output-format reminder (read last):';
function stripCoderFormatSuffix(user: string): string {
  const idx = user.indexOf(FORMAT_SUFFIX_MARKER);
  return (idx >= 0 ? user.slice(0, idx) : user).trimEnd();
}

export interface AntigravityCoderDeps {
  /** Injectable for hermetic tests (defaults to the real client). */
  startTask?: typeof startAntigravityTask;
  /** Per-task token budget guard. Defaults to DEFAULT_BUDGET_TOKENS. */
  budgetTokens?: number;
  /** Injectable key list (defaults to the Gemini router pool). Receives
   * the caller's ownerKey as its second argument — the default passes
   * it to listRouterKeys so the pool is owner-scoped (R2 N3). */
  listGeminiKeys?: (holder: string, ownerKey?: string) => Promise<RouterKey[]>;
  /** The calling pairing's owner key (R1 M2 / R2 N3): the coder's key
   * leases draw only this pairing's keys (+ shared env keys). Without
   * it the lease falls through to the next leasable key in the
   * UNFILTERED pool — another pairing's key, held up to the 10-minute
   * Antigravity timeout. Threaded by runParallelCoders. */
  ownerKey?: string;
  /** 2026-12-06: the acting account's Firebase uid — the default
   * listGeminiKeys passes it to listRouterKeys so the pool is the
   * caller's own Firestore pool. Without it the pool is invisible and
   * the Antigravity coder leases nothing. Threaded by
   * runParallelCoders. Null = signed out (fail-closed). */
  googleSub?: string | null;
  /** Injectable lease (defaults to the real keyState lease). */
  leaseKeyFn?: (apiKey: string, holder: string) => Promise<boolean>;
  /** Injectable release (defaults to the real keyState release). */
  releaseKeyFn?: (apiKey: string, holder: string) => Promise<void>;
  /** Injectable failure recorder (defaults to recordRouterKeyFailure). */
  /** Total wall-clock budget for the part across ALL key attempts.
   * Defaults to max(caller timeoutMs, DEFAULT_TIMEOUT_MS). Injectable
   * so tests can observe the cap without waiting 10 minutes. */
  totalTimeoutMs?: number;
  recordFailureFn?: (
    keyId: string,
    status?: number,
    retryAfter?: string | null,
    message?: string | null,
    googleSub?: string | null,
    keyValue?: string,
  ) => Promise<void>;
}

/** NUL byte in the probe window = binary (image, font, archive, ...). */
function isBinary(buf: Buffer): boolean {
  if (buf.includes(0)) return true;
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return true; }
  return false;
}

export interface SnapshotCollection {
  /** Collected files, sorted by relative path. */
  files: Array<{ rel: string; content: string }>;
  /** True when a size limit cut collection short — some files omitted
   * (total cap, or a per-file oversize skip). */
  truncated: boolean;
  /** Files omitted by a size limit — total-cap omissions AND per-file
   * oversize skips both count (R2-P1-S20-L1: the per-file skip used to
   * be invisible — no count, no note — so a snapshot missing a >1 MB
   * file was recorded as a success missing a file). */
  skippedFiles: number;
  /** Bytes of the omitted files (from stat, before any read). */
  skippedBytes: number;
  /** Total content bytes collected. */
  totalBytes: number;
}

/**
 * Collect the snapshot's usable text files (posix paths relative to the
 * snapshot root, sorted). Skips node_modules / .git, binaries, oversized
 * files, and anything escaping the snapshot root.
 *
 * Memory-fix S2: enforces MAX_SNAPSHOT_TOTAL_BYTES while collecting —
 * once the running total would exceed the cap, remaining files are
 * skipped (counted, never read) and `truncated` is set, so a snapshot
 * with 100 x 1 MB files costs at most the cap, not ~100 MB of strings.
 * Traversal is name-sorted per directory, so which files survive a
 * truncated collection is deterministic (alphabetically first) and the
 * final order matches the old post-hoc sort for non-truncated
 * snapshots. The truncated result still builds (partial content beats
 * OOM); the caller surfaces the omission in the coder result text.
 * Exported for the memory-fix S2 test.
 */
export async function collectSnapshotFiles(dir: string, base: string, assignedFiles: string[] = []): Promise<SnapshotCollection> {
  const files: Array<{ rel: string; content: string }> = [];
  const collectedRels = new Set<string>();
  let totalBytes = 0;
  let truncated = false;
  let skippedFiles = 0;
  let skippedBytes = 0;
  const countSkipped = (bytes: number): void => {
    truncated = true;
    skippedFiles += 1;
    skippedBytes += bytes;
  };
  // R2-P3-S20-M3: count (never read) the files inside a secret-store
  // directory so the truncation note names the omission. Bounded —
  // names/sizes only, no content is touched.
  const countSecretDir = async (d: string, budget: { left: number }, depth = 0): Promise<void> => {
    if (depth > 32) { countSkipped(0); return; }
    if (budget.left <= 0) return;
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      countSkipped(0);
      return;
    }
    for (const entry of entries) {
      if (budget.left <= 0) return;
      budget.left -= 1;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        await countSecretDir(full, budget, depth + 1);
      } else {
        const size = await stat(full).then((s) => s.size).catch(() => 0);
        countSkipped(size);
      }
    }
  };
  const walk = async (d: string, depth = 0): Promise<void> => {
    if (depth > 32) { countSkipped(0); return; }
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      // R2-P3-S20-L3: one unreadable directory must not discard the
      // whole collection — count it and keep the rest.
      countSkipped(0);
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      // R2-P3-S20-L3: per-entry fault tolerance — a stat/readFile
      // throw (permission, vanishing file, dangling link) counts as
      // an omission instead of failing the entire collection.
      try {
        // C18-L7: skip names apply to directories only — a plain file
        // named dist/build/out/target is a real file.
        if (entry.isDirectory() && SKIP_DIR_NAMES.has(entry.name)) continue;
        const full = path.join(d, entry.name);
        const rel = path.relative(base, full).split(path.sep).join("/");
        if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) continue;
        if (collectedRels.has(rel)) continue;
        if (entry.isDirectory()) {
          // R2-P3-S20-M3: secret-store directories (.docker/config.json
          // registry auth, .kube/config, .aws/config, .gnupg/*) —
          // basename checks never catch the innocent names inside.
          if (isSecretDirName(entry.name)) {
            await countSecretDir(full, { left: 1000 });
            continue;
          }
          await walk(full, depth + 1);
          continue;
        }
        if (!entry.isFile()) {
          // Symlinks/special files are never collected; count them
          // (a dangling link's stat throws and lands in the catch).
          await stat(full);
          countSkipped(0);
          continue;
        }
        const info = await stat(full);
        // R2-P2-S20-M6 + R2-P3-S20-M3: never collect secret-shaped
        // files (.env*, *.env, secrets.*, auth.json, credentials,
        // *.pem/*.key, id_rsa*, .npmrc, …) — they were synthesised
        // into the coder result and merged into the project (and
        // model context). Counted like other omissions so the
        // truncation note makes the exclusion visible.
        if (
          isSecretBasename(entry.name) ||
          /credentials/i.test(entry.name) ||
          /^id_(rsa|ed25519|ecdsa|dsa)/i.test(entry.name) ||
          /\.(p12|pfx)$/i.test(entry.name)
        ) {
          countSkipped(info.size);
          continue;
        }
        // R2-P1-S20-L1: a per-file oversize skip is an omission too — count
        // it and set `truncated`, so the caller's SNAPSHOT TRUNCATED note
        // covers it. The old `continue` left it invisible: a snapshot
        // whose agent wrote one >1 MB file lost that file with no trace.
        if (info.size > MAX_SNAPSHOT_FILE_BYTES) {
          countSkipped(info.size);
          continue;
        }
        if (totalBytes + info.size > MAX_SNAPSHOT_TOTAL_BYTES) {
          countSkipped(info.size);
          continue;
        }
        const buf = await readFile(full);
        if (isBinary(buf)) { countSkipped(info.size); continue; }
        totalBytes += buf.byteLength;
        collectedRels.add(rel); files.push({ rel, content: buf.toString("utf-8") });
      } catch {
        countSkipped(0);
      }
    }
  };
  // A18-M4/B18-M3/L3: assigned files first, matching session-prefixed
  // or bare spellings by suffix, mirroring walk secret/skip/lstat rules.
  const listRels = async (): Promise<string[]> => {
    const rels: string[] = [];
    const stack: Array<{ dir: string; prefix: string; depth: number }> = [{ dir: base, prefix: '', depth: 0 }];
    while (stack.length && rels.length < 20000) {
      const cur = stack.pop() as { dir: string; prefix: string; depth: number };
      if (cur.depth > 32) continue;
      const entries = await readdir(cur.dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.isDirectory() && (SKIP_DIR_NAMES.has(entry.name) || isSecretDirName(entry.name))) continue; // C18-L7
        const rel = cur.prefix ? `${cur.prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) stack.push({ dir: path.join(cur.dir, entry.name), prefix: rel, depth: cur.depth + 1 });
        else if (entry.isFile()) rels.push(rel);
        if (rels.length >= 20000) break;
      }
    }
    return rels;
  };
  const snapshotRels = assignedFiles.length ? await listRels() : [];
  for (const relRaw of assignedFiles) {
    const wanted = relRaw.replace(/^\/+/, '').replace(/\\/g, '/');
    if (!wanted || wanted.split('/').includes('..')) continue;
    const stripped = wanted.replace(/^projects\/[^/]+\//, '');
    // C18-M3: rank exact > session-stripped exact > suffix match >
    // shorter-rel-is-a-suffix. A stray root App.tsx must never beat
    // the assigned src/App.tsx.
    const tiers: string[][] = [
      snapshotRels.filter((r) => r === wanted),
      snapshotRels.filter((r) => r === stripped),
      snapshotRels.filter((r) => r.endsWith(`/${wanted}`) || r.endsWith(`/${stripped}`)),
      snapshotRels.filter((r) => wanted.endsWith(`/${r}`) || stripped.endsWith(`/${r}`)),
    ];
    let rel = wanted;
    for (let t = 0; t < tiers.length; t++) {
      if (tiers[t].length === 0) continue;
      // Suffix tiers: closest (shortest) for tier 2, most specific
      // (longest) for the last-resort tier 3.
      tiers[t].sort((a, b) => t === 3 ? b.length - a.length : a.length - b.length);
      rel = tiers[t][0];
      break;
    }
    if (collectedRels.has(rel)) continue;
    const segments = rel.split('/');
    const full = path.join(base, rel);
    try {
      const info = await lstat(full);
      if (!info.isFile() || info.isSymbolicLink()) { countSkipped(0); collectedRels.add(rel); continue; }
      const name = path.basename(rel);
      if (
        segments.slice(0, -1).some((seg) => SKIP_DIR_NAMES.has(seg) || isSecretDirName(seg)) || // C18-L7 final segment may be a file named like a build dir
        isSecretPath(rel) || isSecretBasename(name) || /credentials/i.test(name) ||
        /^id_(rsa|ed25519|ecdsa|dsa)/i.test(name) || /\.(p12|pfx)$/i.test(name)
      ) { countSkipped(info.size); collectedRels.add(rel); continue; }
      if (info.size > MAX_SNAPSHOT_FILE_BYTES || totalBytes + info.size > MAX_SNAPSHOT_TOTAL_BYTES) { countSkipped(info.size); collectedRels.add(rel); continue; }
      const buf = await readFile(full);
      if (isBinary(buf)) { countSkipped(info.size); collectedRels.add(rel); continue; }
      totalBytes += buf.byteLength; collectedRels.add(rel); files.push({ rel, content: buf.toString('utf-8') });
    } catch { /* missing assigned file: walk/merge will report */ }
  }
  await walk(dir);
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, truncated, skippedFiles, skippedBytes, totalBytes };
}

function extractAntigravityErrorStatus(err: unknown, message: string): number | undefined {
  if (err && typeof err === "object") {
    const rec = err as { status?: unknown; statusCode?: unknown; code?: unknown };
    for (const candidate of [rec.status, rec.statusCode, rec.code]) {
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 100 && candidate <= 599) {
        return candidate;
      }
    }
  }
  // The fallback regex must only match a number presented AS a status
  // ("HTTP 429", "status: 500") — the old bare /\b(400|...)\b/ also
  // matched "500 tokens" or "error 404 in file" and mis-drove key
  // cooldown/disable decisions with a wrong status.
  const match = /(?:statusCode|status|HTTP|code)[\s:]*\b(400|401|403|404|429|500|502|503|504)\b/i.exec(message);
  if (match) return Number(match[1]);
  if (isPermanentInvalidKeyError(undefined, message)) return 401;
  return undefined;
}

/**
 * Order Gemini keys for this part: the part's pinned key first
 * (fingerprint, then pool id), then the remaining keys in pool order.
 */
function orderGeminiKeys(
  keys: RouterKey[],
  pinKeyId: string | undefined,
  pinKeyFingerprint: string | undefined,
): RouterKey[] {
  const pinned = keys.filter((k) =>
    (pinKeyFingerprint && keyFingerprint(k.key) === pinKeyFingerprint) ||
    (!pinKeyFingerprint && pinKeyId && k.id === pinKeyId));
  const rest = keys.filter((k) => !pinned.includes(k));
  // B18-L6: fallback prefers fresh Gmail group + fresh project unit.
  const usedGroups = new Set(pinned.map((k) => k.group ?? `key:${keyFingerprint(k.key)}`));
  const usedUnits = new Set(pinned.map((k) => k.projectId ?? `key:${keyFingerprint(k.key)}`));
  const ordered: RouterKey[] = [...pinned];
  const pool = [...rest];
  while (pool.length) {
    let bestIdx = 0;
    let bestScore = -1;
    pool.forEach((k, i) => {
      const score =
        (usedGroups.has(k.group ?? `key:${keyFingerprint(k.key)}`) ? 0 : 2) +
        (usedUnits.has(k.projectId ?? `key:${keyFingerprint(k.key)}`) ? 0 : 1);
      if (score > bestScore) { bestScore = score; bestIdx = i; }
    });
    const [chosen] = pool.splice(bestIdx, 1);
    ordered.push(chosen);
    usedGroups.add(chosen.group ?? `key:${keyFingerprint(chosen.key)}`);
    usedUnits.add(chosen.projectId ?? `key:${keyFingerprint(chosen.key)}`);
  }
  return ordered;
}

/**
 * Build a CoderFn that runs one part on the Antigravity remote agent.
 * Returns { text, model: "gemini-4-hydrogen", usage?, keyId, provider:
 * "gemini" } — keyId/provider name the key actually used, so the usage
 * ledger and part results stay truthful when the leased key differs
 * from the part's assigned key.
 */
export function antigravityCoderFn(deps: AntigravityCoderDeps = {}): CoderFn {
  const startTask = deps.startTask ?? startAntigravityTask;
  const budgetTokens = deps.budgetTokens ?? DEFAULT_BUDGET_TOKENS;
  const listGeminiKeys =
    deps.listGeminiKeys ??
    ((holder: string, ownerKey?: string) => listRouterKeys("gemini", { leaseHolder: holder, ownerKey, googleSub: deps.googleSub ?? undefined }));
  const leaseOwnerFor = (k: RouterKey): string | undefined =>
    k.source === "env" ? undefined : (k.googleSub ?? deps.googleSub ?? undefined);
  const leaseKeyWithOwner = (k: RouterKey, holder: string): Promise<boolean> =>
    deps.leaseKeyFn
      ? deps.leaseKeyFn(k.key, holder)
      : leaseKey("gemini", k.key, holder, undefined, leaseOwnerFor(k));
  const releaseKeyWithOwner = (k: RouterKey, holder: string): Promise<void> =>
    deps.releaseKeyFn
      ? deps.releaseKeyFn(k.key, holder)
      : releaseKey("gemini", k.key, holder, leaseOwnerFor(k));
  const recordFailureFn = deps.recordFailureFn ?? recordRouterKeyFailure;

  const normalizeUsage = (raw: unknown): { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens?: number } | undefined => {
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
  };

  return async (opts) => {
    // R2-P2-S02-H1: never start (or continue) work for a stopped turn.
    if (opts.signal?.aborted) {
      throw opts.signal.reason instanceof Error
        ? opts.signal.reason
        : new DOMException("Antigravity coder aborted", "AbortError");
    }
    const holder = opts.leaseHolder ?? "parallel-build:antigravity";
    // One deadline for the whole part, across every key attempt.
    const totalTimeoutMs = deps.totalTimeoutMs ?? Math.max(opts.timeoutMs, DEFAULT_TIMEOUT_MS);
    const deadlineAt = Date.now() + totalTimeoutMs;
    // R2 N3: the ownerKey comes from the deps (set by runParallelCoders
    // at construction) — the per-part opts carry it too, but the
    // adapter is built once per run, before the parts loop, so the
    // construction-time value is the one the lease must use.
    const keys = await listGeminiKeys(holder, deps.ownerKey ?? opts.ownerKey);
    // R2-P3-S02-M4: when the caller (runParallelCoders) names the keys
    // assigned to its run, sibling parts' assigned keys are NOT
    // fallback candidates — listRouterKeys includes them (leased to
    // the shared run holder) and same-holder re-lease would let this
    // part run concurrently on a sibling's key, defeating distinct-
    // key isolation. Only the pinned key and unassigned pool keys
    // remain. Direct callers (no assigned set) keep the old order.
    const assignedFingerprints = new Set(opts.assignedKeyFingerprints ?? []);
    const runOwnedLeases = assignedFingerprints.size > 0;
    // The fingerprint pin is authoritative when present (pool ids are
    // positional and can collide across pools); the id pin only
    // identifies the pinned key when no fingerprint was supplied.
    const isPinnedKey = (k: RouterKey): boolean =>
      opts.pinKeyFingerprint
        ? keyFingerprint(k.key) === opts.pinKeyFingerprint
        : !!opts.pinKeyId && k.id === opts.pinKeyId;
    const ordered = orderGeminiKeys(keys, opts.pinKeyId, opts.pinKeyFingerprint)
      .filter((k) => !assignedFingerprints.has(keyFingerprint(k.key)) || isPinnedKey(k));
    // Fallback keys are leased under a per-part holder, never the run
    // holder: two sibling parts falling back at once must not share
    // one fallback key via same-holder re-lease, and releasing a
    // fallback must not drop a lease another part still holds.
    const partHolder = `${holder}:part:${(opts.pinKeyFingerprint ?? opts.pinKeyId ?? `attempt-${String(++antigravityAttemptSeq)}`).slice(0, 16)}`;
    const prompt = [ANTIGRAVITY_SYSTEM_PROMPT, stripCoderFormatSuffix(opts.user), ANTIGRAVITY_WORKSPACE_NOTE].join("\n\n");

    let attemptedAny = false;
    let lastErrorMessage = "";
    // B18-M4: usage accumulates across every attempt, incl. failures.
    let accumulatedUsage: ReturnType<typeof normalizeUsage>;
    const addUsage = (raw: unknown): void => {
      const u = normalizeUsage(raw);
      if (!u) return;
      accumulatedUsage = accumulatedUsage
        ? {
            prompt_tokens: accumulatedUsage.prompt_tokens + u.prompt_tokens,
            completion_tokens: accumulatedUsage.completion_tokens + u.completion_tokens,
            total_tokens: accumulatedUsage.total_tokens + u.total_tokens,
            cached_tokens: (accumulatedUsage.cached_tokens ?? 0) + (u.cached_tokens ?? 0),
          }
        : u;
    };
    const withUsage = (err: Error): Error => {
      if (accumulatedUsage) (err as Error & { usage?: unknown }).usage = accumulatedUsage;
      return err;
    };

    for (const leased of ordered) {
      if (opts.signal?.aborted) {
        // C18-M2: accumulated usage rides the abort error.
        throw withUsage(opts.signal.reason instanceof Error
          ? opts.signal.reason
          : new DOMException("Antigravity coder aborted", "AbortError"));
      }
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) break;
      // M4: the pinned key's lease belongs to the run (leased under
      // the run holder at assignment, refreshed by the run, released
      // in the run's finally) — this adapter only refreshes it here
      // and must never release it mid-wave. A fallback key is leased
      // distinctively under the per-part holder and released below.
      // Direct callers (no assigned set) keep lease+release here.
      const callerOwnedKey = runOwnedLeases && isPinnedKey(leased);
      const attemptHolder = runOwnedLeases && !callerOwnedKey ? partHolder : holder;
      const didLease = await leaseKeyWithOwner(leased, attemptHolder).catch(() => false);
      if (!didLease) continue;
      attemptedAny = true;

      // The adapter owns this dir: startTask extracts the snapshot into it
      // and the adapter removes it in `finally` after reading the files.
      // R2-P3-S20-L3: mkdtemp sits INSIDE the try whose finally
      // releases the lease — it used to sit outside, so a mkdtemp
      // failure (disk full, tmp pressure) leaked the lease to its TTL.
      let snapshotDir: string | undefined;
      let extractedDir: string | undefined;
      try {
        snapshotDir = await mkdtemp(path.join(tmpdir(), "antigravity-coder-"));
        // PAR-M4: the workspace agent gets its own system prompt and a
        // user prompt WITHOUT the chat coder's `--- FILE: ---` / Aider
        // output-format reminder — it writes files in its sandbox, it
        // does not print them.
        let result: Awaited<ReturnType<typeof startTask>>;
        try {
          result = await startTask({
            apiKey: leased.key,
            prompt,
            budgetTokens,
            // The REMAINING slice of the part's one total budget (floored
            // at the 10-min default above): a retry on the next key can
            // never restart the clock.
            timeoutMs: Math.max(1, deadlineAt - Date.now()),
            snapshotDir,
            signal: opts.signal,
          });
        } catch (err: unknown) {
          // C18-M2: record usage BEFORE the abort check — an aborted
          // expensive interaction still spent its tokens.
          addUsage((err as { usage?: unknown } | null)?.usage);
          // R2-P2-S02-H1: cancellation is not a key failure — do not
          // record it against the key and do not try the next key.
          if (opts.signal?.aborted) {
            throw err instanceof Error ? withUsage(err) : err;
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          const status = extractAntigravityErrorStatus(err, errMsg);
          lastErrorMessage = errMsg;
          // R2-P2-S20-M3: only key-shaped failures (401/403/429, or a
          // permanent-invalid-key error — which can also arrive as a
          // 400 ACCOUNT_STATE_INVALID / API_KEY_INVALID, not only as
          // 401) justify trying the next key. A task-level failure
          // (agent failed, requires_action, timeout, snapshot error)
          // fails identically on every key — retrying burned the
          // whole pool (one >=10-min task + budget per key) and
          // recorded a failure against every healthy key. Rethrow
          // those immediately.
          // B18-L6: 403 project/model access repeats on every key —
          // only key-shaped 403s rotate.
          const keyShaped =
            status === 401 || status === 429 ||
            (status === 403 && /api key|invalid.*key|key.*invalid/i.test(errMsg)) ||
            isPermanentInvalidKeyError(status, errMsg);
          if (!keyShaped) {
            throw withUsage(new Error(`Antigravity coder failed: ${errMsg}`));
          }
          await recordFailureFn(
            leased.id,
            status,
            null,
            errMsg,
            deps.googleSub ?? null,
            leased.key,
          ).catch(() => undefined);
          continue;
        }
        extractedDir = result.snapshotDir;
        // C18-M2: usage recorded before collect — a collect throw must
        // not drop the completed task's tokens. (Removed the later
        // duplicate addUsage below.)
        addUsage(result.usage);
        let collected: SnapshotCollection | undefined;
        if (result.snapshotDir) {
          // R2-P3-S20-L3: the walk is per-entry fault-tolerant and
          // counts omissions; no all-or-nothing catch that silently
          // degraded a completed build to narration text.
          try {
            collected = await collectSnapshotFiles(result.snapshotDir, result.snapshotDir, opts.assignedFiles ?? []);
          } catch (collectErr: unknown) {
            throw collectErr instanceof Error ? withUsage(collectErr) : collectErr;
          }
        }
        const files = collected?.files ?? [];
        // M1 (audit slice 20): "incomplete" throws REGARDLESS of how many
        // files the snapshot holds — a budget-exhausted part is a failed
        // part, so the cheap-chain retry can run. Returning the partial
        // files as a success silently dropped whatever the agent never
        // got to write (the old `files.length === 0` guard did exactly
        // that). The partial files are gone with the snapshot dir, which
        // is the price of an honest failure record.
        if (result.status === "incomplete") {
          throw withUsage(new Error(
            `Antigravity task ${result.interactionId} incomplete: the ${String(budgetTokens)}-token budget (max_total_tokens) was exhausted before the part finished; the part is recorded as failed so the cheap-chain retry can run`,
          ));
        }
        const usage = accumulatedUsage;
        let text = typeof result.outputText === "string" ? result.outputText : "";
        if ((result as { snapshotError?: string }).snapshotError) {
          text += files.length
            ? `\n--- SNAPSHOT LISTING WARNING: ${(result as { snapshotError?: string }).snapshotError} (${String(files.length)} file(s) still collected) ---`
            : `\n--- SNAPSHOT UNAVAILABLE: ${(result as { snapshotError?: string }).snapshotError} ---`;
        }
        if (collected?.truncated) {
          // Memory-fix S2: the omission must be visible to the turn —
          // the note sits outside any `--- FILE: ---` block, so
          // parseCoderOutput ignores it while the turn can see files
          // were omitted (partial content beats OOM, silently dropping
          // files would not). R2-P1-S20-L1: the note names BOTH size
          // limits — a truncation can now be per-file oversize skips
          // alone, not only the total cap, so "exceeded the total cap"
          // would be false for those.
          text += `\n--- SNAPSHOT TRUNCATED: ${String(collected.skippedFiles)} file(s) (${String(collected.skippedBytes)} bytes) omitted — snapshot limits exceeded or secret-shaped files excluded (total cap ${String(MAX_SNAPSHOT_TOTAL_BYTES)} bytes; files over ${String(MAX_SNAPSHOT_FILE_BYTES)} bytes and secret files such as .env/credentials are skipped); the build continues with the ${String(files.length)} collected file(s) only ---`;
        }
        // Memory-fix S2: the per-file strings are now redundant — the
        // joined text is the only copy the caller keeps. Drop the
        // array's references before returning so the file contents
        // become GC-eligible here instead of living until the adapter
        // returns (the old shape held files + joined text at once).
        return {
          text,
          files,
          model: ANTIGRAVITY_MODEL,
          ...(usage ? { usage } : {}),
          keyId: leased.id,
          provider: "gemini",
          ...(leased.group ? { groupName: leased.group } : {}),
        };
      } finally {
        // Release the lease even when the task threw — a leaked lease
        // blocks the key for the whole 10-min TTL. M4 exception: a
        // caller-owned pinned key's run lease is NOT released here;
        // the run releases it in its finally, so a finished part
        // cannot free its key for another session mid-wave (and a
        // later wave reusing the key still holds its lease).
        if (!callerOwnedKey) {
          await releaseKeyWithOwner(leased, attemptHolder).catch(() => undefined);
        }
        if (snapshotDir) {
          await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
        }
        if (extractedDir && extractedDir !== snapshotDir) {
          await rm(extractedDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }

    if (!attemptedAny) {
      if (Date.now() >= deadlineAt) {
        throw withUsage(new Error(
          `Antigravity coder timed out: the ${String(totalTimeoutMs)}ms total budget for this part was exhausted before any key attempt could run`,
        ));
      }
      throw withUsage(new Error(
        "Antigravity coder: no Gemini key could be leased for this part — the Gemini pool is empty or every key is leased by another holder",
      ));
    }
    throw withUsage(new Error(`Antigravity coder failed: ${lastErrorMessage}`));
  };
}
