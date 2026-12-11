// Per-build token breakdown (coding-power slice 1: MEASURE FIRST).
//
// The harness study (report Part 2) proves the preamble is usually the
// biggest line of a build's token bill — but this site must confirm its
// OWN split rather than assume it. This module turns a finished turn's
// usage ledger (usage.ts) into that split: per agent (planner / coder /
// parallel-coder / reviewer / tester) input vs output vs cached tokens,
// plus the deterministic verify step, which spends zero model tokens by
// construction.
//
// Cached tokens are provider-REPORTED only (Gemini
// usageMetadata.cachedContentTokenCount, OpenAI
// prompt_tokens_details.cached_tokens) — never estimated. A step with no
// cached number contributes 0. The breakdown is observable two ways:
//   (a) a one-line `[build-tokens]` log per finished turn (recordTurnUsage
//       calls logBuildTokenBreakdown), and
//   (b) the stored per-turn record (data/agent-usage.json carries the
//       per-step cachedTokens, so the Dashboard can aggregate them).
// No new accounting system: every number here is summed from the existing
// UsageStep list / byAgent aggregates in usage.ts.

import { finiteNum, knownAgent, type AgentName, type UsageTotals } from './usage.ts';

/** Agent rows in the breakdown, in build-pipeline order. */
export const BREAKDOWN_AGENTS: AgentName[] = [
  'planner',
  'coder',
  'parallel-coder',
  'reviewer',
  'tester',
  'main',
  'vision',
];

export interface AgentTokenBreakdown {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  /** Input tokens the provider served from its implicit prompt cache. */
  cachedTokens: number;
  totalTokens: number;
}

export interface BuildTokenBreakdown {
  byAgent: Record<AgentName, AgentTokenBreakdown>;
  /** The deterministic verify step (verifyBuiltSite: tsc/lint/preview
   * checks) — pure code, zero model calls, zero tokens. Visual QA's
   * vision calls are NOT part of this step: they are metered under
   * `vision` in byAgent, so a turn with visual QA still shows tokens
   * there while `verify` stays zero. */
  verify: AgentTokenBreakdown & { note: string };
  totals: {
    requests: number;
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    totalTokens: number;
  };
  /** True when any step's numbers are estimates, not provider-reported. */
  estimated: boolean;
}

function zeroAgent(): AgentTokenBreakdown {
  return { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0 };
}

/**
 * Build the per-agent breakdown from a finished turn's totals. Reads
 * byAgentPc / byAgentCached when present (computed from the full step
 * list at totals time — retained steps are trimmed, so the split cannot
 * be recomputed from `steps` later); falls back to summing whatever
 * steps survive, exactly like byAgentPromptCompletion does.
 */
export function buildTokenBreakdown(totals: UsageTotals): BuildTokenBreakdown {
  const byAgent = {} as Record<AgentName, AgentTokenBreakdown>;
  for (const a of BREAKDOWN_AGENTS) byAgent[a] = zeroAgent();
  let cachedTokens = 0;
  // R2-P2-S14-L6: require BOTH aggregates — a partial disk row (only
  // one present) would report the other dimension as 0 per-agent
  // while the summary disagrees; fall back to summing steps instead.
  if (totals.byAgentPc && totals.byAgentCached) {
    for (const a of BREAKDOWN_AGENTS) {
      const pc = totals.byAgentPc?.[a] as { promptTokens?: unknown; completionTokens?: unknown } | undefined;
      const cached = finiteNum(totals.byAgentCached?.[a]);
      // S14 F4: a persisted / hand-built totals object can carry a
      // partial byAgentPc without byAgent (or with a partial one) —
      // never dereference a missing agent bucket (usage.ts
      // byAgentPromptCompletion guards the same shape). Read through
      // possibly-undefined buckets so a missing agent reads as 0.
      const bucket = totals.byAgent?.[a] as { requests?: unknown } | undefined;
      byAgent[a].requests = finiteNum(bucket?.requests);
      byAgent[a].promptTokens = finiteNum(pc?.promptTokens);
      byAgent[a].completionTokens = finiteNum(pc?.completionTokens);
      byAgent[a].cachedTokens = cached;
      byAgent[a].totalTokens = byAgent[a].promptTokens + byAgent[a].completionTokens;
      cachedTokens += cached;
    }
  } else {
    // R2-P1-S14-L1: a totals object carrying neither aggregate may
    // also carry no `steps` array (hand-built totals, a disk row, a
    // future caller) — `totals.steps` raw threw TypeError. Iterate
    // `?? []` and skip null/non-object steps, mirroring the guarded
    // byAgentPc branch above.
    // R2-P2-S14-L6: a non-array steps value (corrupt row) must not throw.
    for (const s of Array.isArray(totals.steps) ? totals.steps : []) {
      if (typeof s !== 'object' || s === null) continue;
      // S14 F3: steps loaded from disk JSON may carry an agent name this
      // version does not know — fall back to 'main' instead of crashing.
      // The old `in` test consulted the prototype chain: '__proto__'
      // wrote .requests/.tokens onto Object.prototype for the life of
      // the process (usage.ts R3 L2 fixed the same class with
      // knownAgent). Allow-list here too, and coerce numerics with
      // finiteNum so string values from disk concatenate instead of
      // adding (usage.ts R4 M1).
      const a: AgentName = knownAgent(typeof s.agent === 'string' ? s.agent : '');
      byAgent[a].requests += finiteNum(s.requests);
      byAgent[a].promptTokens += finiteNum(s.promptTokens);
      byAgent[a].completionTokens += finiteNum(s.completionTokens);
      byAgent[a].cachedTokens += finiteNum(s.cachedTokens);
      byAgent[a].totalTokens += finiteNum(s.promptTokens) + finiteNum(s.completionTokens);
      cachedTokens += finiteNum(s.cachedTokens);
    }
  }
  // Totals carry the authoritative cached sum (usageTotals sums the full
  // step list); prefer it over the re-sum above when it exists.
  // R2-P2-S14-L6: coerce like the sibling summary fields — NaN /
  // Infinity / negative used to pass the typeof test into the log line.
  if (totals.cachedTokens !== undefined) cachedTokens = Math.max(0, finiteNum(totals.cachedTokens));
  return {
    byAgent,
    verify: {
      ...zeroAgent(),
      note: 'verifyBuiltSite deterministic checks (tsc/lint/preview) — zero model calls, zero tokens; visual QA vision calls are counted under `vision`, not here',
    },
    totals: {
      // R2-P1-S14-L2: coerce the summary block like the per-agent rows
      // above — a totals object loaded from disk JSON with string
      // numerics used to yield string fields here, so downstream
      // arithmetic on the summary concatenated instead of adding.
      requests: finiteNum(totals.requests),
      promptTokens: finiteNum(totals.promptTokens),
      completionTokens: finiteNum(totals.completionTokens),
      cachedTokens,
      totalTokens: finiteNum(totals.totalTokens),
    },
    estimated: totals.estimated,
  };
}

/** One-line rendering of one agent's row: `planner in=1200 out=300 cached=900 (2 req)`. */
export function formatAgentBreakdown(agent: AgentName, row: AgentTokenBreakdown): string {
  return `${agent} in=${String(row.promptTokens)} out=${String(row.completionTokens)} cached=${String(row.cachedTokens)} (${String(row.requests)} req)`;
}

/** One log line for a finished build/turn — the observable breakdown. */
export function formatBuildTokenBreakdown(sessionId: string, b: BuildTokenBreakdown): string {
  const parts = BREAKDOWN_AGENTS.filter((a) => b.byAgent[a].requests > 0 || b.byAgent[a].totalTokens > 0)
    .map((a) => formatAgentBreakdown(a, b.byAgent[a]));
  // Tester is always zero (no model calls by construction) — say so
  // explicitly instead of omitting it, so a missing row is never read as
  // a missing measurement.
  if (!parts.some((p) => p.startsWith('tester '))) parts.push('tester in=0 out=0 cached=0 (0 req)');
  parts.push('verify in=0 out=0 cached=0 (0 req, deterministic)');
  return `[build-tokens] session=${sessionId} ${parts.join(' | ')} || total in=${String(b.totals.promptTokens)} out=${String(b.totals.completionTokens)} cached=${String(b.totals.cachedTokens)} total=${String(b.totals.totalTokens)}${b.estimated ? ' (estimated)' : ''}`;
}

/** Log a finished turn's token breakdown (one line). Never throws — a
 * logging failure must never fail the turn it reports on. */
export function logBuildTokenBreakdown(sessionId: string, totals: UsageTotals): void {
  try {
    console.log(formatBuildTokenBreakdown(sessionId, buildTokenBreakdown(totals)));
  } catch { /* logging is best-effort */ }
}
