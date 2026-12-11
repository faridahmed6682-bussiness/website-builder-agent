/**
 * Runtime accessibility scan powered by local `axe-core` injected into a
 * live Playwright worker session via chunked `evaluate` calls.
 *
 * Design & constraints:
 *  - Uses ONLY the local `axe-core` package (`axe-core/axe.min.js`) — NEVER
 *    imports `@axe-core/playwright` and NEVER bundles axe into user websites.
 *  - Gzips + base64-encodes `axe.min.js` on the server (~243 KB -> ~72 chunks)
 *    so EVERY `evaluate` expression stays safely below the browser worker's
 *    4,000-character limit.
 *  - Decompresses in-browser using Web Streams (`DecompressionStream('gzip')`).
 *  - Reports ONLY `critical` and `serious` violations for repair decisions.
 *  - Always attaches `WCAG_AUTOMATED_CAVEAT` (~57% WCAG criteria coverage).
 *  - Degrades cleanly when browser worker is unavailable/unconfigured.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import {
  closeLiveSession,
  getWorkerConfig,
  liveAction,
  pingWorker,
  startLiveSession,
} from './browserWorker.ts';
import { ownerKeyForPairing } from './sessionOwnership.ts';

export const WCAG_AUTOMATED_CAVEAT =
  'Automated accessibility checks (axe-core) cover ~57% of WCAG criteria; manual keyboard and screen-reader testing is still required.';

export const AXE_CHUNK_CHAR_SIZE = 3400;
export const AXE_MAX_EVAL_EXPR_CHARS = 3800;

export interface AxeViolationNode {
  target: string[];
  failureSummary: string;
}

export interface AxeViolationItem {
  id: string;
  impact: 'critical' | 'serious';
  help: string;
  helpUrl?: string;
  nodesCount: number;
  nodes: AxeViolationNode[];
}

export interface AxeScanResult {
  ran: boolean;
  skippedReason?: string;
  violations: AxeViolationItem[];
  /** Count of critical/serious violations (before the 10-item slice),
   * NOT the all-impacts axe count — R2-P1-S20-L2. */
  totalViolations: number;
  caveat: string;
}

export interface AxeScanOptions {
  evaluateFn?: (expression: string) => Promise<unknown>;
  sessionStarter?: (url: string, ownerKey?: string) => Promise<{ id: string }>;
  sessionAction?: (sessionId: string, action: string, payload: Record<string, unknown>) => Promise<unknown>;
  sessionCloser?: (sessionId: string) => Promise<unknown>;
  pingFn?: () => Promise<boolean>;
  chunkSize?: number;
}

let cachedGzipBase64: string | null = null;

export function getAxeSourcePath(): string {
  const req = createRequire(import.meta.url);
  return req.resolve('axe-core/axe.min.js');
}

export function getAxeGzipBase64(): string {
  if (cachedGzipBase64) return cachedGzipBase64;
  const sourcePath = getAxeSourcePath();
  const raw = fs.readFileSync(sourcePath, 'utf-8');
  const compressed = zlib.gzipSync(Buffer.from(raw, 'utf-8'), { level: 9 });
  cachedGzipBase64 = compressed.toString('base64');
  return cachedGzipBase64;
}

const AXE_INIT_EXPR =
  '(() => { window.__nxAxeChunks = []; return true; })()';

// R2-P2-S20-L12: ALWAYS inject our own axe under a namespaced global
// and run that — the old `if (!window.axe)` trusted a page-supplied
// `window.axe` (its own copy, or a stub returning no violations), so a
// built site could report a clean scan it never underwent. The chunk
// payload length is verified too, so a page tampering with
// `window.__nxAxeChunks` between evaluate calls fails loudly instead
// of silently scanning with something else. The page's own
// `window.axe` (if any) is restored afterwards.
function axeDecompressAndRunExpr(expectedB64Length: number): string {
  return [
  '(async () => {',
  '  try {',
  "    const b64 = (window.__nxAxeChunks || []).join('');",
  `    if (b64.length !== ${String(expectedB64Length)}) throw new Error('axe payload length mismatch');`,
  '    const bin = atob(b64);',
  '    const bytes = new Uint8Array(bin.length);',
  '    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);',
  "    const ds = new DecompressionStream('gzip');",
  '    const src = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).text();',
  '    const prevAxe = window.axe;',
  '    (0, eval)(src);',
  '    const nxAxe = window.axe;',
  '    window.__nxAxe = nxAxe;',
  '    if (prevAxe) window.axe = prevAxe; else delete window.axe;',
  '    delete window.__nxAxeChunks;',
  "    const res = await nxAxe.run(document, { resultTypes: ['violations'] });",
  '    const rawViolations = Array.isArray(res && res.violations) ? res.violations : [];',
  '    // R2-P1-S20-L2: totalViolations used to count ALL impacts (incl.',
  '    // minor/moderate) while `violations` lists only critical/serious',
  '    // — a page with 40 minor violations and 1 critical reported',
  '    // totalViolations: 41 next to a single violation, contradicting',
  '    // this file\'s own "ONLY critical and serious" contract. Filter',
  '    // first, count the filtered set (before the slice to 10), then',
  '    // map the slice.',
  '    const filteredViolations = rawViolations.filter((v) => v && (v.impact === \'critical\' || v.impact === \'serious\'));',
  '    const violations = filteredViolations',
  '      .slice(0, 10)',
  '      .map((v) => ({',
  '        id: String(v.id || ""),',
  '        impact: v.impact,',
  '        help: String(v.help || "").slice(0, 140),',
  '        helpUrl: typeof v.helpUrl === "string" ? v.helpUrl.slice(0, 200) : "",',
  '        nodesCount: Array.isArray(v.nodes) ? v.nodes.length : 0,',
  '        nodes: (Array.isArray(v.nodes) ? v.nodes : []).slice(0, 2).map((n) => ({',
  '          target: Array.isArray(n && n.target) ? n.target.slice(0, 2).map((t) => String(t).slice(0, 120)) : [],',
  '          failureSummary: typeof (n && n.failureSummary) === "string" ? n.failureSummary.slice(0, 140) : "",',
  '        })),',
  '      }));',
  '    // M2 (audit slice 20): NEVER slice the serialised JSON — slicing',
  '    // mid-string produced invalid JSON, so a violation-heavy page',
  '    // reported "scan skipped/error" instead of its violations. Truncate',
  '    // the fields above, then shrink by dropping whole violations (and',
  '    // re-stringifying) until the payload fits — the JSON stays valid.',
  '    const payload = { totalViolations: filteredViolations.length, violations };',
  '    let out = JSON.stringify(payload);',
  '    while (out.length > 3800 && payload.violations.length > 0) {',
  '      payload.violations.pop();',
  '      out = JSON.stringify(payload);',
  '    }',
  '    return out;',
  '  } catch (err) {',
  '    return JSON.stringify({ error: String(err && err.message ? err.message : err) });',
  '  }',
  '})()',
  ].join('\n');
}

/**
 * Builds the sequence of `evaluate` expressions to transfer `axe.min.js`
 * cleanly under the browser worker's 4,000-char limit and execute `axe.run`.
 */
export function buildAxeEvaluateExpressions(chunkSize = AXE_CHUNK_CHAR_SIZE): string[] {
  // R2-P2-S20-L12: NaN chunkSize used to yield one empty chunk and a
  // guaranteed scan error — fall back to the default.
  const safeChunkSize = Number.isFinite(chunkSize)
    ? Math.max(512, Math.min(Math.floor(chunkSize), AXE_CHUNK_CHAR_SIZE))
    : AXE_CHUNK_CHAR_SIZE;
  const b64 = getAxeGzipBase64();
  const exprs: string[] = [AXE_INIT_EXPR];
  for (let i = 0; i < b64.length; i += safeChunkSize) {
    const slice = b64.slice(i, i + safeChunkSize);
    exprs.push(`(() => { window.__nxAxeChunks.push("${slice}"); return ${String(exprs.length)}; })()`);
  }
  exprs.push(axeDecompressAndRunExpr(b64.length));
  return exprs;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

export function parseAxeEvaluateResult(raw: unknown): {
  violations: AxeViolationItem[];
  totalViolations: number;
  error?: string;
} {
  const outer = asRecord(raw);
  const payloadRaw = outer && 'result' in outer ? outer.result : raw;

  let decoded: unknown = payloadRaw;
  if (typeof payloadRaw === 'string') {
    const trimmed = payloadRaw.trim();
    if (!trimmed) {
      return { violations: [], totalViolations: 0, error: 'empty evaluate response' };
    }
    try {
      decoded = JSON.parse(trimmed);
    } catch {
      return { violations: [], totalViolations: 0, error: `unparseable evaluate JSON: ${trimmed.slice(0, 120)}` };
    }
  }

  const obj = asRecord(decoded);
  if (!obj) {
    return { violations: [], totalViolations: 0, error: 'evaluate returned non-object payload' };
  }
  if (typeof obj.error === 'string' && obj.error) {
    return { violations: [], totalViolations: 0, error: obj.error };
  }

  const rawViolations = Array.isArray(obj.violations) ? obj.violations : [];
  const violations: AxeViolationItem[] = [];
  for (const item of rawViolations) {
    const rec = asRecord(item);
    if (!rec) continue;
    const impact = rec.impact;
    if (impact !== 'critical' && impact !== 'serious') continue;
    const id = typeof rec.id === 'string' ? rec.id : 'unknown';
    const help = typeof rec.help === 'string' ? rec.help : id;
    const helpUrl = typeof rec.helpUrl === 'string' && rec.helpUrl ? rec.helpUrl : undefined;
    // R2-P2-S20-L12: clamp out-of-range counts from the page payload.
    const nodesCount = typeof rec.nodesCount === 'number' && Number.isFinite(rec.nodesCount)
      ? Math.max(0, Math.floor(rec.nodesCount))
      : 0;
    const nodesRaw = Array.isArray(rec.nodes) ? rec.nodes : [];
    const nodes: AxeViolationNode[] = [];
    for (const n of nodesRaw) {
      const nRec = asRecord(n);
      if (!nRec) continue;
      const target = Array.isArray(nRec.target)
        ? nRec.target.filter((t): t is string => typeof t === 'string')
        : [];
      const failureSummary = typeof nRec.failureSummary === 'string' ? nRec.failureSummary : '';
      nodes.push({ target, failureSummary });
    }
    violations.push({
      id,
      impact,
      help,
      ...(helpUrl ? { helpUrl } : {}),
      nodesCount: nodesCount || nodes.length,
      nodes,
    });
  }

  const totalViolations = Math.max(
    violations.length,
    typeof obj.totalViolations === 'number' && Number.isFinite(obj.totalViolations)
      ? Math.max(0, Math.floor(obj.totalViolations))
      : violations.length,
  );

  return { violations, totalViolations };
}

export function formatAxeViolationFindings(violations: AxeViolationItem[]): string[] {
  return violations.map((v) => {
    const targets = v.nodes
      .flatMap((n) => n.target)
      .filter(Boolean)
      .slice(0, 3)
      .join(', ');
    const targetNote = targets ? ` [${targets}]` : '';
    const countNote = v.nodesCount > 0 ? ` (${String(v.nodesCount)} node${v.nodesCount === 1 ? '' : 's'})` : '';
    return `Accessibility (${v.impact}, ${v.id}): ${v.help}${targetNote}${countNote}`;
  });
}

/**
 * Runs an `axe-core` runtime accessibility scan on `targetUrl` using the live
 * Playwright browser worker (`startLiveSession` + chunked `evaluate`), or an
 * injectable `evaluateFn` in tests. Never throws; degrades gracefully on error.
 */
export async function runAxeAccessibilityScan(
  targetUrl: string,
  execCtx: { pairingId?: string | null },
  options?: AxeScanOptions,
): Promise<AxeScanResult> {
  if (!targetUrl) {
    return {
      ran: false,
      skippedReason: 'no target URL for accessibility scan',
      violations: [],
      totalViolations: 0,
      caveat: WCAG_AUTOMATED_CAVEAT,
    };
  }

  let exprs: string[];
  try {
    exprs = buildAxeEvaluateExpressions(options?.chunkSize);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ran: false,
      skippedReason: `axe-core bundle unavailable: ${msg}`,
      violations: [],
      totalViolations: 0,
      caveat: WCAG_AUTOMATED_CAVEAT,
    };
  }

  // Test/offline injected evaluator path
  if (options?.evaluateFn) {
    try {
      let lastRes: unknown = null;
      for (const expr of exprs) {
        lastRes = await options.evaluateFn(expr);
      }
      const parsed = parseAxeEvaluateResult(lastRes);
      if (parsed.error) {
        return {
          ran: false,
          skippedReason: `axe scan error: ${parsed.error}`,
          violations: [],
          totalViolations: 0,
          caveat: WCAG_AUTOMATED_CAVEAT,
        };
      }
      return {
        ran: true,
        violations: parsed.violations,
        totalViolations: parsed.totalViolations,
        caveat: WCAG_AUTOMATED_CAVEAT,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ran: false,
        skippedReason: `axe evaluation failed: ${msg}`,
        violations: [],
        totalViolations: 0,
        caveat: WCAG_AUTOMATED_CAVEAT,
      };
    }
  }

  const usingDefaultWorker = !options?.sessionStarter && !options?.sessionAction;
  if (usingDefaultWorker && !getWorkerConfig()) {
    return {
      ran: false,
      skippedReason: 'browser worker is not configured',
      violations: [],
      totalViolations: 0,
      caveat: WCAG_AUTOMATED_CAVEAT,
    };
  }

  const customPing = options?.pingFn;
  if (usingDefaultWorker || customPing) {
    const alive = await (customPing ? customPing() : pingWorker());
    if (!alive) {
      return {
        ran: false,
        skippedReason: 'browser worker live-session endpoint unavailable',
        violations: [],
        totalViolations: 0,
        caveat: WCAG_AUTOMATED_CAVEAT,
      };
    }
  }

  const starter = options?.sessionStarter ?? ((url: string, ownerKey?: string) => startLiveSession(url, ownerKey, { width: 1280, height: 800 }));
  const actor = options?.sessionAction ?? ((sid: string, action: string, payload: Record<string, unknown>) => liveAction(sid, action, payload));
  const closer = options?.sessionCloser ?? ((sid: string) => closeLiveSession(sid));

  let sessionId = '';
  try {
    const owner = ownerKeyForPairing(execCtx.pairingId ?? null);
    const session = await starter(targetUrl, owner);
    sessionId = session.id;
    let lastRes: unknown = null;
    for (const expr of exprs) {
      lastRes = await actor(sessionId, 'evaluate', { expression: expr });
    }
    const parsed = parseAxeEvaluateResult(lastRes);
    if (parsed.error) {
      return {
        ran: false,
        skippedReason: `axe runtime error: ${parsed.error}`,
        violations: [],
        totalViolations: 0,
        caveat: WCAG_AUTOMATED_CAVEAT,
      };
    }
    return {
      ran: true,
      violations: parsed.violations,
      totalViolations: parsed.totalViolations,
      caveat: WCAG_AUTOMATED_CAVEAT,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ran: false,
      skippedReason: `axe live-session scan skipped: ${msg}`,
      violations: [],
      totalViolations: 0,
      caveat: WCAG_AUTOMATED_CAVEAT,
    };
  } finally {
    if (sessionId) {
      await closer(sessionId).catch(() => {});
    }
  }
}
