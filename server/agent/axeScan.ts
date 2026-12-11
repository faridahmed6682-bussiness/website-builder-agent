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

// R2-P3-S20-L9: defineProperty replaces any page-planted accessor
// for the chunks global (a plain assignment would invoke a hostile
// setter / be swallowed by it).
const AXE_INIT_EXPR =
  "(() => { Object.defineProperty(window, '__nxAxeChunks', { value: [], writable: true, configurable: true }); return true; })()";

// R2-P2-S20-L12 + R2-P3-S20-L9: ALWAYS inject our own axe and run
// that — the old `if (!window.axe)` trusted a page-supplied
// `window.axe` (its own copy, or a stub returning no violations), so a
// built site could report a clean scan it never underwent. The
// capture now goes through a module/exports shim (never the
// page-controlled `window.axe` accessor), the chunk payload length
// is verified, join/atob are not trusted, the loaded axe must carry
// a version + run function, and nothing is left on the page.
function axeDecompressAndRunExpr(expectedB64Length: number): string {
  return [
  '(async () => {',
  '  try {',
  // R2-P3-S20-L9: manual join + manual base64 decode — page
  // overrides of Array.prototype.join / atob must not be able to
  // substitute a same-length stub payload.
  "    let b64 = '';",
  '    const chunks = window.__nxAxeChunks || [];',
  '    for (let i = 0; i < chunks.length; i++) b64 += chunks[i];',
  `    if (b64.length !== ${String(expectedB64Length)}) throw new Error('axe payload length mismatch');`,
  "    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';",
  '    const bytes = new Uint8Array(Math.floor(b64.length * 3 / 4));',
  '    let bi = 0;',
  '    for (let i = 0; i < b64.length; i += 4) {',
  '      const a = B64.indexOf(b64[i]);',
  '      const b = B64.indexOf(b64[i + 1]);',
  "      const c = b64[i + 2] === '=' ? -1 : B64.indexOf(b64[i + 2]);",
  "      const d = b64[i + 3] === '=' ? -1 : B64.indexOf(b64[i + 3]);",
  '      if (a < 0 || b < 0 || c < -1 || d < -1) throw new Error(\'axe payload decode failed\');',
  '      bytes[bi++] = (a << 2) | (b >> 4);',
  '      if (c >= 0) bytes[bi++] = ((b & 15) << 4) | (c >> 2);',
  '      if (d >= 0) bytes[bi++] = ((c & 3) << 6) | d;',
  '    }',
  "    const ds = new DecompressionStream('gzip');",
  '    const src = await new Response(new Blob([bytes.subarray(0, bi)]).stream().pipeThrough(ds)).text();',
  // R2-P3-S20-L9: capture axe through a module/exports shim, never
  // through window.axe — a page pre-defining an accessor there
  // (get: () => stub, set: () => {}) used to make the scan run the
  // stub and report its fabricated clean result. The UMD bundle
  // takes the CommonJS branch when module/exports are in scope.
  // Nothing is left behind on the page (no __nxAxe global).
  '    const moduleShim = { exports: {} };',
  "    const loadAxe = new Function('module', 'exports', 'define', src);",
  '    loadAxe(moduleShim, moduleShim.exports, undefined);',
  '    const nxAxe = moduleShim.exports;',
  "    if (!nxAxe || typeof nxAxe.run !== 'function' || typeof nxAxe.version !== 'string') throw new Error('axe payload did not initialise');",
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
  '    try { delete window.__nxAxeChunks; } catch (e) {}',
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
    return { violations: [], totalViolations: 0, error: obj.error.slice(0, 500) };
  }

  // R2-P3-S20-L9: cap every array/string/count from the page
  // payload — it is page-controlled data, and unbounded violations/
  // nodes/strings flowed straight into findings and model context.
  const rawViolations = Array.isArray(obj.violations) ? obj.violations.slice(0, 50) : [];
  const violations: AxeViolationItem[] = [];
  for (const item of rawViolations) {
    const rec = asRecord(item);
    if (!rec) continue;
    const impact = rec.impact;
    if (impact !== 'critical' && impact !== 'serious') continue;
    const id = typeof rec.id === 'string' ? rec.id.slice(0, 200) : 'unknown';
    const help = typeof rec.help === 'string' ? rec.help.slice(0, 500) : id;
    const helpUrl = typeof rec.helpUrl === 'string' && rec.helpUrl ? rec.helpUrl.slice(0, 500) : undefined;
    // R2-P2-S20-L12: clamp out-of-range counts from the page payload.
    const nodesCount = typeof rec.nodesCount === 'number' && Number.isFinite(rec.nodesCount)
      ? Math.min(100000, Math.max(0, Math.floor(rec.nodesCount)))
      : 0;
    const nodesRaw = Array.isArray(rec.nodes) ? rec.nodes.slice(0, 10) : [];
    const nodes: AxeViolationNode[] = [];
    for (const n of nodesRaw) {
      const nRec = asRecord(n);
      if (!nRec) continue;
      const target = Array.isArray(nRec.target)
        ? nRec.target.filter((t): t is string => typeof t === 'string').slice(0, 10).map((t) => t.slice(0, 300))
        : [];
      const failureSummary = typeof nRec.failureSummary === 'string' ? nRec.failureSummary.slice(0, 500) : '';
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

  const totalViolations = Math.min(100000, Math.max(
    violations.length,
    typeof obj.totalViolations === 'number' && Number.isFinite(obj.totalViolations)
      ? Math.max(0, Math.floor(obj.totalViolations))
      : violations.length,
  ));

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
    // R2-P3-S20-L9: a throwing ping used to propagate out of the
    // documented never-throws contract — degrade like a dead worker.
    let alive = false;
    try {
      alive = await (customPing ? customPing() : pingWorker());
    } catch {
      alive = false;
    }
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
