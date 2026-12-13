// Per-turn web tool budget (Pass1 A17-M7, leaf module).
//
// The HTTP search/fetch routes are throttled 20/min, but the
// in-process model tools had no count bound — a loop could call
// web_search/search_web (distinct queries defeat the cache),
// webFetch and read_page until the turn deadline, burning shared
// search legs and cooldowns. The orchestrator builds one execCtx
// per turn, so counters on it are per-turn by construction.

export interface WebToolBudget {
  search: number;
  fetch: number;
}

export const WEB_TOOL_TURN_CAPS = { search: 10, fetch: 10 } as const;

/** Spend one unit of the turn's web budget. Returns a refusal
 * string when the budget for that kind is spent, else null.
 * Absent execCtx (direct/internal callers) is not budgeted. */
export function spendWebToolBudget(
  execCtx: { webToolBudget?: WebToolBudget } | undefined,
  kind: 'search' | 'fetch',
): string | null {
  if (!execCtx) return null;
  execCtx.webToolBudget ??= { search: 0, fetch: 0 };
  if (execCtx.webToolBudget[kind] >= WEB_TOOL_TURN_CAPS[kind]) {
    return `Web ${kind} budget for this turn is spent (${String(WEB_TOOL_TURN_CAPS[kind])} calls). Answer from the results already gathered, or ask the user to continue in a new message.`;
  }
  execCtx.webToolBudget[kind] += 1;
  return null;
}
