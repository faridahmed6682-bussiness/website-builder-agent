/**
 * Step 11 verification — runs with NO API key.
 *
 *  1. Static checks (no server needed): every template in
 *     src/lib/templates.ts is a complete standalone HTML document with
 *     inline CSS only (no external script/stylesheet/image, no CDN) and
 *     contains no provider/model reference of any kind.
 *  2. Live flow (needs the dev server on --base, e.g. http://localhost:3456):
 *     for every template, POST its HTML to the existing
 *     POST /api/tools/file-write, then GET the returned previewUrl and the
 *     session manifest.webmanifest + sw.js written by the deployHtmlFile
 *     PWA path. The server is started with no keys, so a passing run is
 *     also proof the flow needs zero provider calls.
 *
 * Usage:
 *   npx tsx scripts/verify-templates-step11.ts [--base http://localhost:3456]
 * Exit 0 = all templates pass, non-zero = failure (lists the failures).
 */
import { STATIC_TEMPLATES, isCompleteHtml } from '../src/lib/templates.ts';

const BANNED = [
  'generativelanguage.googleapis.com',
  'openrouter.ai',
  'api.groq.com',
  'api.openai.com',
  'cdn.tailwindcss.com',
  '<script src=',
  'XMLHttpRequest',
];
// L16: the old '<img src="http' / 'fetch(' needles missed trivial
// spelling variants (single quotes, unquoted src, whitespace/newlines,
// `fetch (`). Match the constructs with patterns instead.
const BANNED_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  // Any external <img> src: any quote style (or none), any whitespace
  // around `=`, http(s) or protocol-relative.
  { pattern: /<img[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//i, label: 'external <img> src' },
  // Any external URL inside a srcset (on <img> or <picture><source>):
  // the URL may be any entry in the comma-separated list, not just the
  // first, so allow other entries before it inside the quoted value.
  { pattern: /<[^>]*\bsrcset\s*=\s*(?:"[^"]*(?:https?:)?\/\/[^"]*"|'[^']*(?:https?:)?\/\/[^']*'|[^\s>]*?(?:https?:)?\/\/[^\s>]*)/i, label: 'external srcset URL' },
  // Any external <video> poster image.
  { pattern: /<[^>]*\bposter\s*=\s*["']?\s*(?:https?:)?\/\//i, label: 'external <video> poster' },
  // Any stylesheet <link>: any quote style (or none), any whitespace
  // around `=`. (Was a double-quoted literal needle, so a single-quoted
  // <link rel='stylesheet'> slipped through.)
  { pattern: /<link[^>]*\brel\s*=\s*["']?stylesheet/i, label: 'external stylesheet <link>' },
  // fetch with any whitespace — or a /* */ comment — before the paren.
  { pattern: /\bfetch(?:\s|\/\*[\s\S]*?\*\/)*\(/, label: 'fetch(' },
];
const MODEL_ID_HINT = /gemini|gpt|claude|llama/i;

const failures: string[] = [];
let checks = 0;
function check(ok: boolean, label: string) {
  checks++;
  if (!ok) failures.push(label);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
}

console.log(`Templates: ${String(STATIC_TEMPLATES.length)}`);
check(STATIC_TEMPLATES.length >= 8, `at least 8 templates (have ${String(STATIC_TEMPLATES.length)})`);
const ids = new Set<string>();
for (const t of STATIC_TEMPLATES) {
  check(!ids.has(t.id), `${t.id}: id is unique`);
  ids.add(t.id);
  check(isCompleteHtml(t.html), `${t.id}: complete standalone HTML document`);
  check(t.html.length > 2000, `${t.id}: substantial content (${String(t.html.length)} chars)`);
  for (const needle of BANNED) {
    check(!t.html.includes(needle), `${t.id}: no banned content ${JSON.stringify(needle)}`);
  }
  for (const { pattern, label } of BANNED_PATTERNS) {
    check(!pattern.test(t.html), `${t.id}: no banned content ${label}`);
  }
  check(!MODEL_ID_HINT.test(t.html), `${t.id}: no hardcoded model id`);
  check(!t.html.includes('${') && !t.html.includes('`'), `${t.id}: no template-literal hazards`);
}

const baseArg = process.argv.indexOf('--base');
let base = '';
if (baseArg !== -1) {
  // M3: --base with no value used to silently skip the live flow and
  // exit 0 — a mistyped/forgotten URL passed checks it never ran. A
  // missing value is an error now.
  const value = process.argv[baseArg + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error('ERROR: --base needs a URL value, e.g. --base http://localhost:3456');
    process.exit(1);
  }
  base = value;
}

if (base) {
  const clean = base.replace(/\/+$/, '');
  for (const t of STATIC_TEMPLATES) {
    // M4: one dead request used to abort the whole run with an unhandled
    // rejection (remaining templates unchecked, failures never printed).
    // A network error is one FAIL for this template; the loop continues.
    try {
      const sessionId = `step11_verify_${t.id}`;
      const res = await fetch(`${clean}/api/tools/file-write`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath: `projects/${sessionId}/index.html`,
          content: t.html,
          sessionId,
        }),
      });
      check(res.ok, `${t.id}: file-write HTTP ${String(res.status)}`);
      const data = await res.json().catch(() => ({}));
      check(data?.success === true, `${t.id}: file-write success:true`);
      check(typeof data?.previewUrl === 'string' && data.previewUrl.includes(sessionId), `${t.id}: PWA deploy returned session previewUrl`);
      check(typeof data?.deployedHtml === 'string' && data.deployedHtml.includes('serviceWorker.register'), `${t.id}: deployed HTML has PWA service-worker injection`);
      if (typeof data?.previewUrl === 'string') {
        const url = data.previewUrl.startsWith('http') ? data.previewUrl : `${clean}${String(data.previewUrl)}`;
        const page = await fetch(url);
        const text = await page.text();
        check(page.status === 200, `${t.id}: preview GET 200`);
        const title = t.html.match(/<title>([^<]+)<\/title>/i)?.[1] || '';
        check(title !== '' && text.includes(title), `${t.id}: preview serves the template title`);
        const manifest = await fetch(`${clean}/projects/${sessionId}/manifest.webmanifest`);
        check(manifest.ok, `${t.id}: session manifest.webmanifest 200`);
        const sw = await fetch(`${clean}/projects/${sessionId}/sw.js`);
        check(sw.ok && (await sw.text()).includes('CACHE_NAME'), `${t.id}: session sw.js 200`);
      }
    } catch (err) {
      check(false, `${t.id}: live flow failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
} else {
  console.log('Live flow skipped (no --base given).');
}

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed.`);
if (failures.length) {
  console.log('Failures:');
  for (const f of failures) console.log(` - ${f}`);
  process.exit(1);
}
console.log('All template checks passed — zero provider calls needed (no key configured).');
