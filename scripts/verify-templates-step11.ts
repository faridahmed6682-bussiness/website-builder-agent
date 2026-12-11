/**
 * Step 11 verification — runs with NO API key.
 *
 *  1. Static checks (no server needed): every template in
 *     src/lib/templates.ts is a complete HTML document with no external
 *     script/stylesheet/CDN and no provider/model reference of any kind.
 *     Single-file templates are standalone (inline CSS/JS only).
 *     Multi-file templates (shop/blog/business/gallery) may reference
 *     their own sibling files (./shop.css, ./blog.js, ./page.html) —
 *     and only files they actually ship; every shipped file is scanned,
 *     not just the index page.
 *     One named exception (R2-P2-S28-M1 policy decision): the gallery
 *     template's photos load from images.unsplash.com (<img>/srcset
 *     only, credited in the template). That is the ONLY external asset
 *     load any template may make; it needs internet, so the gallery is
 *     not offline-self-contained like the rest — templates.ts says so.
 *     Do not widen this allowlist silently.
 *  2. Live flow (needs the dev server on --base, e.g. http://localhost:3456):
 *     for every template, POST its files in order (index.html last,
 *     mirroring App.tsx) to POST /api/tools/file-write, then GET the
 *     returned previewUrl and the session manifest.webmanifest + sw.js
 *     written by the deployHtmlFile PWA path. The server is started with
 *     no keys, so a passing run is also proof the flow needs zero
 *     provider calls.
 *
 * This script is part of the suite gate: run-all-tests.mts runs it
 * explicitly (it is not a *-proof.mts). Its checking logic is pinned by
 * scripts/templates-checker-proof.mts.
 *
 * Usage:
 *   npx tsx scripts/verify-templates-step11.ts [--base http://localhost:3456]
 * Exit 0 = all templates pass, non-zero = failure (lists the failures).
 */
import { pathToFileURL } from 'node:url';
import { STATIC_TEMPLATES, isCompleteHtml, type StaticTemplate } from '../src/lib/templates.ts';

export type TemplateLike = Pick<StaticTemplate, 'id' | 'html' | 'files'>;
export interface TemplateCheck {
  label: string;
  ok: boolean;
}

/** The one external-asset exception, named so it cannot grow silently. */
export const GALLERY_IMAGE_ALLOWLIST = {
  templateId: 'gallery',
  host: 'images.unsplash.com',
  vectors: '<img> src/srcset only',
} as const;

/**
 * External hosts that may appear as literals without being an asset
 * load: user-click contact/share links, plus one documentation example
 * in a blog.js comment. Any other http(s) host literal in any shipped
 * file fails, which also catches JS-constructed loads that markup
 * patterns cannot see. The gallery host is added for that template only.
 */
const ALLOWED_EXTERNAL_HOSTS = new Set(['wa.me', 'www.facebook.com', 'twitter.com', 'example.com']);

// Provider/CDN hosts and XMLHttpRequest, matched case-insensitively
// across every shipped file (R2-P2-S28-L1: the old needles were
// case-sensitive and index-only). '<script src=' is gone from this
// list: script sources are classified local-vs-external below instead
// of being banned by spelling.
const BANNED_NEEDLES = [
  'generativelanguage.googleapis.com',
  'openrouter.ai',
  'api.groq.com',
  'api.openai.com',
  'cdn.tailwindcss.com',
  'XMLHttpRequest',
];

// External-load vectors, matched across every shipped file. Each
// pattern requires an external (http(s):// or protocol-relative) URL,
// so local sibling references and user-click anchor hrefs pass here and
// are classified separately below.
const EXTERNAL_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  // Any external <script> src, any attribute order/spacing/quote/case
  // (the old literal '<script src=' needle missed all of those).
  { pattern: /<script[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//i, label: 'external <script> src' },
  // Any external <link> href: stylesheet, preconnect, icon, alternate…
  { pattern: /<link[^>]*\bhref\s*=\s*["']?\s*(?:https?:)?\/\//i, label: 'external <link> href' },
  // Any external <video> poster image.
  { pattern: /<[^>]*\bposter\s*=\s*["']?\s*(?:https?:)?\/\//i, label: 'external <video> poster' },
  // Embedded frames/objects and media elements.
  { pattern: /<(?:iframe|embed)[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//i, label: 'external iframe/embed src' },
  { pattern: /<object[^>]*\bdata\s*=\s*["']?\s*(?:https?:)?\/\//i, label: 'external <object> data' },
  { pattern: /<(?:video|audio|source|track)[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//i, label: 'external media src' },
  // CSS loads, inline <style> or sibling .css (also covers
  // style="background:url(https://…)").
  { pattern: /url\(\s*["']?\s*(?:https?:)?\/\//i, label: 'external CSS url()' },
  { pattern: /@import\s+(?:url\(\s*)?["']?\s*(?:https?:)?\/\//i, label: 'external CSS @import' },
  // Social-card images load on share/preview, so they count as assets.
  { pattern: /<meta[^>]*(?:property|name)\s*=\s*["'](?:og:image|twitter:image)["'][^>]*\bcontent\s*=\s*["']?\s*(?:https?:)?\/\//i, label: 'external og:image' },
  { pattern: /<meta[^>]*\bcontent\s*=\s*["']?\s*(?:https?:)?\/\/[^>]*?(?:property|name)\s*=\s*["'](?:og:image|twitter:image)["']/i, label: 'external og:image' },
  // JS-constructed loads.
  { pattern: /\bimport\s*\(\s*["'`](?:https?:)?\/\//i, label: 'external dynamic import' },
  { pattern: /\.\s*src\s*=\s*["'`](?:https?:)?\/\//i, label: 'external src assignment' },
  { pattern: /setAttribute\(\s*["']src["']\s*,\s*["'`](?:https?:)?\/\//i, label: 'external src assignment' },
  // fetch with any whitespace — or a /* */ comment — before the paren,
  // any case. Templates need no fetch at all (data ships in the files).
  { pattern: /\bfetch(?:\s|\/\*[\s\S]*?\*\/)*\(/i, label: 'fetch(' },
];
const MODEL_ID_HINT = /gemini|gpt|claude|llama/i;
const EXTERNAL_URL = /^(?:https?:)?\/\//i;

function attrValues(html: string, tag: string, attr: string): string[] {
  const values: string[] = [];
  const tagRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
  const attrRe = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  for (const tagMatch of html.matchAll(tagRe)) {
    const m = tagMatch[0].match(attrRe);
    if (m) values.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  return values;
}

/** Every srcset candidate URL in the markup (img/source/picture…). */
function srcsetUrls(html: string): string[] {
  const urls: string[] = [];
  for (const m of html.matchAll(/\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const value = m[1] ?? m[2] ?? m[3] ?? '';
    for (const entry of value.split(',')) {
      const url = entry.trim().split(/\s+/)[0];
      if (url) urls.push(url);
    }
  }
  return urls;
}

function isAllowlistedGalleryImage(templateId: string, url: string): boolean {
  return (
    templateId === GALLERY_IMAGE_ALLOWLIST.templateId &&
    url.toLowerCase().startsWith(`https://${GALLERY_IMAGE_ALLOWLIST.host}/`)
  );
}

/** A reference is a shipped sibling iff it is relative and in the file set. */
function isSiblingRef(ref: string, siblingPaths: Set<string>): boolean {
  if (EXTERNAL_URL.test(ref) || ref.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(ref)) return false;
  const clean = ref.replace(/^\.\//, '').split(/[?#]/)[0] ?? '';
  return siblingPaths.has(clean);
}

export function auditTemplate(t: TemplateLike): TemplateCheck[] {
  const checks: TemplateCheck[] = [];
  const add = (ok: boolean, label: string) => checks.push({ ok, label: `${t.id}: ${label}` });

  const multi = Boolean(t.files && t.files.length > 0);
  const files = multi && t.files ? t.files : [{ path: 'index.html', html: t.html }];
  const siblingPaths = new Set(files.map((f) => f.path));
  const allContent = files.map((f) => f.html).join('\n');

  // Structure and substance are separate checks, counted once each:
  // the length floor no longer hides inside isCompleteHtml here, and
  // for multi-file templates substance is measured over all shipped
  // files (the shop index alone is legitimately short).
  add(isCompleteHtml(t.html, 0), 'complete HTML document structure');
  const totalChars = files.reduce((sum, f) => sum + f.html.length, 0);
  add(
    multi ? totalChars > 2000 : t.html.length > 2000,
    `substantial content (${String(multi ? totalChars : t.html.length)} chars${multi ? ' across shipped files' : ''})`,
  );
  if (multi) {
    const last = files[files.length - 1];
    add(
      last?.path === 'index.html' && last.html === t.html,
      'index.html shipped last and matches template html',
    );
    const htmlFiles = files.filter((f) => f.path.endsWith('.html'));
    add(
      htmlFiles.every((f) => isCompleteHtml(f.html, 0)),
      `every shipped page is a complete HTML document (${String(htmlFiles.length)} pages)`,
    );
  }

  for (const needle of BANNED_NEEDLES) {
    add(
      !allContent.toLowerCase().includes(needle.toLowerCase()),
      `no banned content ${JSON.stringify(needle)}`,
    );
  }
  for (const { pattern, label } of EXTERNAL_PATTERNS) {
    add(!pattern.test(allContent), `no banned content ${label}`);
  }

  // <img> src / srcset are classified per URL so the gallery allowlist
  // covers exactly its own photos and nothing beside them.
  const imgSrcs = files.flatMap((f) => attrValues(f.html, 'img', 'src'));
  add(
    imgSrcs.every((u) => !EXTERNAL_URL.test(u) || isAllowlistedGalleryImage(t.id, u)),
    'no banned content external <img> src',
  );
  const srcset = files.flatMap((f) => srcsetUrls(f.html));
  add(
    srcset.every((u) => !EXTERNAL_URL.test(u) || isAllowlistedGalleryImage(t.id, u)),
    'no banned content external srcset URL',
  );

  // Script/stylesheet references: standalone templates inline both, so
  // any reference fails; multi-file templates may reference only files
  // they ship.
  const scriptSrcs = files.flatMap((f) => attrValues(f.html, 'script', 'src'));
  add(
    multi
      ? scriptSrcs.every((u) => isSiblingRef(u, siblingPaths))
      : scriptSrcs.length === 0,
    'script srcs are shipped sibling files only',
  );
  const linkHrefs = files.flatMap((f) => attrValues(f.html, 'link', 'href'));
  add(
    multi
      ? linkHrefs.every((u) => isSiblingRef(u, siblingPaths))
      : linkHrefs.length === 0,
    'link hrefs are shipped sibling files only',
  );
  if (multi) {
    const pageLinks = files
      .flatMap((f) => attrValues(f.html, 'a', 'href'))
      .filter((u) => /^\.\/[^?#]+\.html(?:[?#].*)?$/i.test(u));
    add(
      pageLinks.every((u) => isSiblingRef(u, siblingPaths)),
      'page links point at shipped sibling files only',
    );
  }

  // No non-allowlisted external host literal anywhere in the shipped
  // files (catches JS data URLs the markup patterns cannot see).
  const allowedHosts = new Set(ALLOWED_EXTERNAL_HOSTS);
  if (t.id === GALLERY_IMAGE_ALLOWLIST.templateId) allowedHosts.add(GALLERY_IMAGE_ALLOWLIST.host);
  const hosts = [...allContent.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map((m) =>
    (m[1] ?? '').toLowerCase(),
  );
  const strayHosts = [...new Set(hosts.filter((h) => !allowedHosts.has(h)))];
  add(
    strayHosts.length === 0,
    `no non-allowlisted external host literal${strayHosts.length ? ` (found: ${strayHosts.join(', ')})` : ''}`,
  );

  add(!MODEL_ID_HINT.test(allContent), 'no hardcoded model id');
  add(
    !allContent.includes('${') && !allContent.includes('`'),
    'no template-literal hazards',
  );
  return checks;
}

async function main(): Promise<void> {
  const failures: string[] = [];
  let checks = 0;
  const check = (ok: boolean, label: string) => {
    checks++;
    if (!ok) failures.push(label);
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  };

  console.log(`Templates: ${String(STATIC_TEMPLATES.length)}`);
  check(STATIC_TEMPLATES.length >= 8, `at least 8 templates (have ${String(STATIC_TEMPLATES.length)})`);
  const ids = new Set<string>();
  for (const t of STATIC_TEMPLATES) {
    check(!ids.has(t.id), `${t.id}: id is unique`);
    ids.add(t.id);
    for (const c of auditTemplate(t)) check(c.ok, c.label);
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
        // Write every shipped file in order, index.html last (mirroring
        // App.tsx), so sibling CSS/JS/pages exist before the preview is
        // fetched — the old flow previewed multi-file templates unstyled.
        const templateFiles =
          t.files && t.files.length > 0 ? t.files : [{ path: 'index.html', html: t.html }];
        let indexData: Record<string, unknown> = {};
        let indexStatus = 0;
        for (const f of templateFiles) {
          const res = await fetch(`${clean}/api/tools/file-write`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              filePath: `projects/${sessionId}/${f.path}`,
              content: f.html,
              sessionId,
            }),
          });
          const data: unknown = await res.json().catch(() => ({}));
          const body = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
          if (f.path === 'index.html') {
            indexStatus = res.status;
            indexData = body;
          } else {
            check(res.ok && body.success === true, `${t.id}: sibling file-write ${f.path} HTTP ${String(res.status)}`);
          }
        }
        check(indexStatus >= 200 && indexStatus < 300, `${t.id}: file-write HTTP ${String(indexStatus)}`);
        check(indexData.success === true, `${t.id}: file-write success:true`);
        check(typeof indexData.previewUrl === 'string' && indexData.previewUrl.includes(sessionId), `${t.id}: PWA deploy returned session previewUrl`);
        check(typeof indexData.deployedHtml === 'string' && indexData.deployedHtml.includes('serviceWorker.register'), `${t.id}: deployed HTML has PWA service-worker injection`);
        if (typeof indexData.previewUrl === 'string') {
          const url = indexData.previewUrl.startsWith('http') ? indexData.previewUrl : `${clean}${indexData.previewUrl}`;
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
}

// Run only when invoked directly; templates-checker-proof.mts imports
// auditTemplate without triggering the verification run.
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await main();
}
