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
// agent's minutes-long run, so the adapter floors the task timeout at
// DEFAULT_TIMEOUT_MS (10 min) and only honours a longer caller cap.
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ANTIGRAVITY_MODEL,
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_TIMEOUT_MS,
  startAntigravityTask,
} from "./antigravity.ts";
import { KARPATHY_GUIDELINES } from "./karpathyGuidelines.ts";
import { isPermanentInvalidKeyError, keyFingerprint, leaseKey, releaseKey } from "./keyState.ts";
import { listRouterKeys, recordRouterKeyFailure, type RouterKey } from "../router/keys.ts";
import type { CoderFn } from "./parallelBuild.ts";

/** Snapshot dirs the agent's workspace can never contribute as files. */
const SKIP_DIR_NAMES = new Set(["node_modules", ".git"]);
/** A snapshot file bigger than this is skipped (never a website source). */
const MAX_SNAPSHOT_FILE_BYTES = 1_000_000;
/** Bytes scanned for a NUL byte when deciding text vs binary. */
const BINARY_PROBE_BYTES = 8192;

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
  const n = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Collect the snapshot's usable text files (posix paths relative to the
 * snapshot root, sorted). Skips node_modules / .git, binaries, oversized
 * files, and anything escaping the snapshot root.
 */
async function collectSnapshotFiles(
  dir: string,
  base: string,
  out: Array<{ rel: string; content: string }>,
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).split(path.sep).join("/");
    if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) continue;
    if (entry.isDirectory()) {
      await collectSnapshotFiles(full, base, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const info = await stat(full);
    if (info.size > MAX_SNAPSHOT_FILE_BYTES) continue;
    const buf = await readFile(full);
    if (isBinary(buf)) continue;
    out.push({ rel, content: buf.toString("utf-8") });
  }
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** One "--- FILE: ---" block per snapshot file (parseCoderOutput input). */
function synthesizeFileBlocks(files: Array<{ rel: string; content: string }>): string {
  return files
    .map((f) => `--- FILE: ${f.rel} ---\n${f.content}\n--- END FILE ---`)
    .join("\n");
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
  const rank = (k: RouterKey): number => {
    if (pinKeyFingerprint && keyFingerprint(k.key) === pinKeyFingerprint) return 0;
    if (pinKeyId && k.id === pinKeyId) return 1;
    return 2;
  };
  // Array.sort is stable: pinned keys move first, pool order preserved.
  return [...keys].sort((a, b) => rank(a) - rank(b));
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

  return async (opts) => {
    const holder = opts.leaseHolder ?? "parallel-build:antigravity";
    // R2 N3: the ownerKey comes from the deps (set by runParallelCoders
    // at construction) — the per-part opts carry it too, but the
    // adapter is built once per run, before the parts loop, so the
    // construction-time value is the one the lease must use.
    const keys = await listGeminiKeys(holder, deps.ownerKey ?? opts.ownerKey);
    const ordered = orderGeminiKeys(keys, opts.pinKeyId, opts.pinKeyFingerprint);
    const prompt = [ANTIGRAVITY_SYSTEM_PROMPT, stripCoderFormatSuffix(opts.user), ANTIGRAVITY_WORKSPACE_NOTE].join("\n\n");

    let attemptedAny = false;
    let lastErrorMessage = "";

    for (const leased of ordered) {
      const didLease = await leaseKeyWithOwner(leased, holder).catch(() => false);
      if (!didLease) continue;
      attemptedAny = true;

      // The adapter owns this dir: startTask extracts the snapshot into it
      // and the adapter removes it in `finally` after reading the files.
      const snapshotDir = await mkdtemp(path.join(tmpdir(), "antigravity-coder-"));
      let extractedDir: string | undefined;
      try {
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
            // Floor at the 10-min default: the 90s parallel-coder cap would
            // cancel almost every remote-agent run before it finishes.
            timeoutMs: Math.max(opts.timeoutMs, DEFAULT_TIMEOUT_MS),
            snapshotDir,
          });
        } catch (err: unknown) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const status = extractAntigravityErrorStatus(err, errMsg);
          lastErrorMessage = errMsg;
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
        const files: Array<{ rel: string; content: string }> = [];
        if (result.snapshotDir) {
          await collectSnapshotFiles(result.snapshotDir, result.snapshotDir, files).catch(() => undefined);
        }
        // M1 (audit slice 20): "incomplete" throws REGARDLESS of how many
        // files the snapshot holds — a budget-exhausted part is a failed
        // part, so the cheap-chain retry can run. Returning the partial
        // files as a success silently dropped whatever the agent never
        // got to write (the old `files.length === 0` guard did exactly
        // that). The partial files are gone with the snapshot dir, which
        // is the price of an honest failure record.
        if (result.status === "incomplete") {
          throw new Error(
            `Antigravity task ${result.interactionId} incomplete: the ${String(budgetTokens)}-token budget (max_total_tokens) was exhausted before the part finished; the part is recorded as failed so the cheap-chain retry can run`,
          );
        }
        const usage =
          result.usage.total_tokens > 0
            ? {
                prompt_tokens: result.usage.total_input_tokens,
                completion_tokens: result.usage.total_output_tokens,
                total_tokens: result.usage.total_tokens,
                cached_tokens: result.usage.total_cached_tokens,
              }
            : undefined;
        const text = files.length > 0
          ? synthesizeFileBlocks(files)
          : (typeof result.outputText === "string" ? result.outputText : "");
        return {
          text,
          model: ANTIGRAVITY_MODEL,
          ...(usage ? { usage } : {}),
          keyId: leased.id,
          provider: "gemini",
        };
      } finally {
        // Release the lease even when the task threw — a leaked lease
        // blocks the key for the whole 10-min TTL.
        await releaseKeyWithOwner(leased, holder).catch(() => undefined);
        await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
        if (extractedDir && extractedDir !== snapshotDir) {
          await rm(extractedDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    }

    if (!attemptedAny) {
      throw new Error(
        "Antigravity coder: no Gemini key could be leased for this part — the Gemini pool is empty or every key is leased by another holder",
      );
    }
    throw new Error(`Antigravity coder failed: ${lastErrorMessage}`);
  };
}
