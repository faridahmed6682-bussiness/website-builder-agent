// Zero-API-cost tool layer (Tier 0) — mirrors the on-device-tools-first
// design: deterministic commands run as code, never through the model.
//
// 1. RULE-BASED ROUTING: "show file X" -> view_file, "list files" ->
//    list_dir, "git status" -> git_status — a local pattern matcher picks the
//    tool with ZERO API calls. Only ambiguous requests go to the model.
// 2. DIRECT-TO-UI RESULTS: outputs the user just needs to SEE (file contents,
//    search results, file lists) go straight to the UI without being fed back
//    to the model. The model is called only when synthesis/reasoning or a
//    written answer is actually needed.
// 3. CACHE: the same file/search asked twice is served from cache (validated
//    by file mtime), no model call.
// 4. MODEL-FREE OPS: file reads, git status, list/grep, memory/projects
//    lists run as code and report to the UI directly. Writes, builds and
//    deploys stay in the agent loop (they need judgement + confirmation) —
//    EXCEPT two deterministic edits (Step 14): "change the title to X" and
//    "replace text A with B" are exact string operations on a known file,
//    so they run as code too (kind 'edit', never cached, no model call).
// 5. ZERO-COST TOOL ROUTING (Step 14): requests that map 1:1 onto a
//    zero-cost tool (local_rag, vector_store search, public_api_discovery,
//    free_tier_directory, desh_api) are matched deterministically and run
//    as code — no model call, result served (and cached) like any direct
//    command.
// 6. CACHE PERSISTENCE (Step 14): the tool-result cache is written to
//    data/direct-cache.json (debounced) and reloaded on startup, so a
//    restart does not lose cached results. Entries still expire by TTL and
//    file reads are still validated by mtime+size.
//
// Honest limit: API cost can be cut ~80-90% for tool work this way, but not
// to absolute zero — whenever the model must read a tool result to write an
// answer, that call costs tokens. The goal is: no model call unless a model
// is actually needed.
import fs from 'fs/promises';
import { projectDirStem } from './sessionOwnership.ts';
import fsSync from 'fs';
import path from 'path';
import { canonicalInside } from './pathSafety.ts';
import { searchWorkerSites, type WorkerSearchResult } from './browserWorker.ts';
import { atomicWriteFile } from './atomicFile.ts';

export type DirectKind = 'tool' | 'local' | 'edit' | 'browser';

/** Deterministic file edit (kind 'edit'). Never cached — a write. */
export interface DirectEdit {
  /** Exact string op: replace <title>…</title>, or replace one literal string. */
  op: 'set_title' | 'replace_text';
  /** File to edit, resolved inside the workspace (default: this session's index.html). */
  file: string;
  /** Old literal text (replace_text only). */
  oldText?: string;
  /** New title (set_title) or replacement text (replace_text). */
  newText: string;
  /** Session project dir the edit is confined to (M4, audit slice 20):
   * set by matchDirectCommand; applyDirectEdit refuses any file
   * outside it. Absent only for hand-built commands, which fall back
   * to the workspace-root check. */
  projectDir?: string;
}

export interface DirectCommand {
  kind: DirectKind;
  /** serverTools name (kind 'tool') or local handler id (kind 'local'). */
  tool: string;
  args: Record<string, unknown>;
  /** Short label shown in the UI (with the ⚡ zero-cost marker). */
  label: string;
  cacheable: boolean;
  /** Present only when kind === 'edit'. */
  edit?: DirectEdit;
}

// Local handlers (no serverTools call — pure code, served from memory.ts /
// usage.ts by the orchestrator).
export const LOCAL_HANDLERS = new Set([
  'list_projects',
  'list_chats',
  'show_memory',
  'show_usage',
  'list_skills',
]);

const FILE_PATH_RE = /([A-Za-z0-9_.\-/]+\.(?:html?|css|js|jsx|ts|tsx|json|md|txt|py|yml|yaml|xml|svg|png|jpg|jpeg|webp))/i;

function cleanPrompt(prompt: string): string {
  return (prompt || '').trim();
}

// --- Open in the live browser ----------------------------------------------
// Purely navigational requests, matched narrowly: every word (after
// removing an optional URL) must be a navigational word, at least one must
// be a navigation verb, and the request must name a browser/site/URL object
// (or be the idiomatic "খুলে দেখাও"). Anything else falls through to the
// normal pipeline — the allowlist below is the backstop for words this
// list did not think of.
const NAV_VERBS = new Set([
  'open', 'show', 'view', 'launch', 'load', 'go', 'browse',
  'খোলো', 'খুলো', 'দেখাও', 'দেখান', 'চালাও', 'খুলে',
]);
const NAV_WORDS = new Set([
  ...NAV_VERBS,
  'in', 'the', 'a', 'an', 'my', 'this', 'that', 'it', 'site', 'website', 'web',
  'page', 'link', 'url', 'browser', 'tab', 'please', 'me', 'to', 'preview',
  'ব্রাউজারে', 'ব্রাউজার', 'সাইট', 'সাইটটা', 'সাইটটি', 'ওয়েবসাইট', 'ওয়েবসাইটটা',
  'ওয়েবসাইটটি', 'পেজ', 'পেজটা', 'লিংক', 'লিঙ্ক', 'এটা', 'এটি', 'তো', 'প্লিজ',
  'দয়া', 'করে', 'প্রিভিউ',
]);
const NAV_OBJECTS = new Set([
  'browser', 'site', 'website', 'web', 'page', 'link', 'url', 'preview',
  'ব্রাউজারে', 'ব্রাউজার', 'সাইট', 'সাইটটা', 'সাইটটি', 'ওয়েবসাইট', 'ওয়েবসাইটটা',
  'ওয়েবসাইটটি', 'পেজ', 'পেজটা', 'লিংক', 'লিঙ্ক', 'প্রিভিউ',
]);
// A verb from this set means the request asks for work beyond navigation
// (build/change/search/…). English words use \b so "add" never matches
// inside "address"; Bengali has no \b (ASCII-only), so those stand alone.
const OPEN_REJECT_RE =
  /\b(?:build|make|create|fix|repair|debug|deploy|publish|write|edit|change|update|add|remove|delete|generate|design|improve|refactor|implement|search|find|look\s*up|count|compare|analyse|analyze|run|test|install|upload|download|convert|clone|import|export|push|move|rename|copy)\b|(?:বানাও|বানান|তৈরি\s*করো|তৈরি\s*কর|ঠিক\s*করো|ঠিক\s*কর|যোগ\s*করো|পরিবর্তন|লিখো|এডিট|মুছে|সরাও|খুঁজে|খোঁজো|ডিপ্লয়|আপলোড|ডাউনলোড|বলো|বলুন)/i;

const HTTP_URL_RE = /https?:\/\/[^\s"'<>]+/i;
const BARE_DOMAIN_RE = /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app|bd|co|me|ai|xyz|info|site|online|live|tech|blog|news|shop|store|gov|edu)(?:\/[^\s"'<>]*)?/i;

/** Extract a URL from the message (https://… or a bare domain). '' when none. */
function extractOpenUrl(text: string): string {
  const m = HTTP_URL_RE.exec(text);
  if (m) return m[0].replace(/[.,;:!?)\]।]+$/, '');
  const bare = BARE_DOMAIN_RE.exec(text);
  if (bare) return 'https://' + bare[0].replace(/[.,;:!?)\]।]+$/, '');
  return '';
}

/**
 * Resolve the URL a bare "open the site" request should open: the current
 * session's preview file when it exists, else the shared projects/index.html,
 * else the site home. Needs an absolute origin (the worker is a separate
 * server and cannot load a relative path). Origin comes from the chat
 * request (the page the user is on); Render's RENDER_EXTERNAL_URL is the
 * server-side fallback. Returns null when no origin is known — the caller
 * then falls through to the normal pipeline instead of opening a bad URL.
 */
export function resolveBrowserOpenUrl(sessionId: string | undefined, origin?: string): string | null {
  const base = (origin || process.env.RENDER_EXTERNAL_URL || process.env.SITE_URL || process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (!base) return null;
  const cwd = process.cwd();
  const candidates = sessionId
    ? [`projects/${projectDirStem(sessionId)}/index.html`, 'projects/index.html']
    : ['projects/index.html'];
  for (const c of candidates) {
    try {
      if (fsSync.existsSync(path.join(cwd, c))) return `${base}/${c}`;
    } catch { /* ignore */ }
  }
  return `${base}/`;
}

/** Match a purely navigational "open in browser" request. Null otherwise. */
function matchOpenInBrowser(p: string, sessionId: string | undefined, origin: string | undefined): DirectCommand | null {
  if (OPEN_REJECT_RE.test(p)) return null;
  if (FILE_PATH_RE.test(p)) return null;
  const url = extractOpenUrl(p);
  let rest = p.replace(new RegExp(HTTP_URL_RE.source, 'gi'), ' ');
  rest = rest.replace(new RegExp(BARE_DOMAIN_RE.source, 'gi'), ' ');
  const tokens = rest.toLowerCase().replace(/[।!?,.;:'"()[\]{}]+/g, ' ').split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  if (!tokens.some((t) => NAV_VERBS.has(t))) return null;
  if (!tokens.every((t) => NAV_WORDS.has(t))) return null;
  // Idiomatic "খুলে দেখাও" (open it up and show me) names no object but
  // means the current site — same as "open the site" with no URL.
  const openShowPhrase = tokens.length === 2 && tokens[0] === 'খুলে' && (tokens[1] === 'দেখাও' || tokens[1] === 'দেখান');
  const hasObject = !!url || openShowPhrase || tokens.some((t) => NAV_OBJECTS.has(t));
  if (!hasObject) return null;
  const target = url || resolveBrowserOpenUrl(sessionId, origin);
  if (!target) return null;
  return { kind: 'browser', tool: 'browser_goto', args: { url: target }, label: `⚡ Open in browser: ${target} (direct — no model call)`, cacheable: false };
}

// --- Browser work: "open the browser and use a site" ----------------------
// A request that explicitly asks to open the browser AND do something in a
// named site (e.g. "ব্রাউজার খুলে গুগল এআই স্টুডিওকে প্রম্পট দিয়ে
// ওয়েবসাইট বানাও") is BROWSER WORK: the work happens IN the browser with
// the browser_* tools, not in Nexus's own build pipeline. The pure-nav
// matcher above runs first (inside matchDirectCommand), so anything
// reaching here is not pure navigation; plain build requests (no browser
// phrase) never match either — they stay on the normal pipeline.
export interface BrowserWorkRequest {
  /** Human name of the site, e.g. 'Google AI Studio'. */
  site: string;
  /** URL to open first in the live browser. */
  url: string;
  /** The user's full request — the action to perform in the site. */
  action: string;
  /** How the site was resolved: explicit URL, known site, web search, a
   * search page (site name unknown to the search — the agent drives from
   * the results page), or a guessed <name>.com address. The 'guess'
   * variant is retained for the apiOrchestrator messaging only —
   * R2-P1-S20-L7 stopped producing it (a guessed squatter domain must
   * never be opened and driven as the real site); resolveBrowserWork
   * now returns 'search-page' when the search knows the name but
   * returns no homepage. */
  resolvedVia?: 'url' | 'known' | 'search' | 'guess' | 'search-page';
}

// The request must name opening the browser (Bengali "ব্রাউজার খুলে" is the
// idiomatic form; "ব্রাউজারে" covers "ব্রাউজারে গিয়ে ... করো").
const BROWSER_OPEN_PHRASE_RE =
  /(ব্রাউজার\s*খুলে|ব্রাউজারে|ব্রাউজার\s*খোলো|ব্রাউজার\s*দিয়ে|ব্রাউজার\s*চালু|open\s+(?:the\s+|a\s+)?browser|launch\s+(?:the\s+|a\s+)?browser|in\s+the\s+browser|go\s+to\s+\S+\s+in\s+the\s+browser)/i;

// Well-known sites the user may name without a URL. Order matters: Google
// AI Studio must be checked before Google (the name contains "গুগল").
const KNOWN_BROWSER_SITES: Array<{ site: string; url: string; re: RegExp }> = [
  { site: 'Google AI Studio', url: 'https://aistudio.google.com', re: /(গুগল\s*এআই\s*স্টুডিও|এআই\s*স্টুডিও|ai\s*studio|aistudio|google\s*ai\s*studio)/i },
  { site: 'Gemini', url: 'https://gemini.google.com', re: /(\bgemini\b|জেমিনি)/i },
  { site: 'ChatGPT', url: 'https://chatgpt.com', re: /(chatgpt|চ্যাটজিপিটি)/i },
  { site: 'YouTube', url: 'https://www.youtube.com', re: /(youtube|ইউটিউব)/i },
  { site: 'Gmail', url: 'https://mail.google.com', re: /(gmail|জিমেইল)/i },
  { site: 'Google', url: 'https://www.google.com', re: /(গুগল|google)/i },
  { site: 'GitHub', url: 'https://github.com', re: /(github|গিটহাব)/i },
  { site: 'Facebook', url: 'https://www.facebook.com', re: /(facebook|ফেসবুক)/i },
  { site: 'TradingView', url: 'https://www.tradingview.com', re: /(tradingview|ট্রেডিংভিউ)/i },
  { site: 'Daraz', url: 'https://www.daraz.com.bd', re: /(daraz|দারাজ)/i },
  { site: 'Lovable', url: 'https://lovable.dev', re: /(lovable|লাভেবল)/i },
  { site: 'Bolt', url: 'https://bolt.new', re: /(bolt\.new|\bbolt\b|বোল্ট)/i },
  { site: 'v0', url: 'https://v0.dev', re: /\bv0\b/i },
];

/** Display name for an explicit URL (its hostname), e.g. 'aistudio.google.com'. */
function hostnameOf(url: string): string {
  try { return new URL(url).hostname || 'the site'; } catch { return 'the site'; }
}

/**
 * Match a "open the browser and use site X to do Y" request. Returns the
 * site to open first plus the user's action, or null when the request is
 * not browser work (pure navigation, a plain build, or a workspace task).
 * A site must be resolvable — an explicit URL/domain in the message wins
 * over the known-site names; with no site at all there is nothing to open.
 */
export function matchBrowserWork(prompt: string): BrowserWorkRequest | null {
  const p = cleanPrompt(prompt);
  if (!p) return null;
  if (!BROWSER_OPEN_PHRASE_RE.test(p)) return null;
  // A workspace file path means workspace work, not browser work.
  if (FILE_PATH_RE.test(p)) return null;
  const url = extractOpenUrl(p);
  if (url) return { site: hostnameOf(url), url, action: p, resolvedVia: 'url' };
  for (const s of KNOWN_BROWSER_SITES) {
    if (s.re.test(p)) return { site: s.site, url: s.url, action: p, resolvedVia: 'known' };
  }
  return null;
}

// --- Any-site resolution: unknown site names --------------------------------
// matchBrowserWork only fires for known sites or explicit URLs. An unknown
// site name (e.g. "canva", "stack overflow") must NOT fall through to the
// build pipeline when the message clearly asks for browser work — the site
// is resolved with a web search instead, exactly like Muse would.

// Words that can never be (part of) a site name: task verbs, connectors,
// and nouns that name the workspace/preview instead of a website. The
// candidate is the run of non-stopword tokens right after the browser-open
// phrase ("ব্রাউজার খুলে <NAME> ..." / "open the browser and use <NAME> ...").
const SITE_NAME_STOPWORDS = new Set([
  'কে', 'তে', 'এ', 'র', 'এর', 'দিয়ে', 'থেকে', 'জন্য', 'গিয়ে', 'একটা', 'এক', 'টা', 'টি',
  'ওয়েবসাইট', 'সাইট', 'পেজ', 'প্রজেক্ট', 'প্রজেক্টটা', 'প্রজেক্টটি', 'প্রিভিউ',
  'বানাও', 'বানান', 'বানিয়ে', 'করো', 'কর', 'করুন', 'খোঁজো', 'খুঁজে', 'সার্চ', 'প্রম্পট',
  'লিখে', 'লিখো', 'দেখাও', 'দেখো', 'খোলো', 'খুলে', 'যাও', 'যান', 'আমাকে', 'আমার',
  'একটু', 'করে', 'নাও', 'নিন', 'দাও', 'দিন', 'এটা', 'এটি', 'ওই', 'ওইটা', 'সেটা',
  'to', 'and', 'for', 'in', 'on', 'with', 'use', 'using', 'give', 'make', 'build',
  'create', 'search', 'find', 'open', 'go', 'the', 'a', 'an', 'website', 'site',
  'page', 'prompt', 'me', 'my', 'please', 'then', 'there', 'that', 'this', 'it',
  'is', 'do', 'now', 'via', 'through', 'project', 'preview',
]);

/** The site-name candidate from a browser-work message: up to 3 tokens
 * right after the browser-open phrase. '' when there is no name (only task
 * words) — then there is nothing to resolve and the caller falls through. */
export function extractSiteNameCandidate(prompt: string): string {
  const p = cleanPrompt(prompt);
  if (!p) return '';
  const m = BROWSER_OPEN_PHRASE_RE.exec(p);
  if (!m) return '';
  const rest = p.slice(m.index + m[0].length);
  const tokens = rest.split(/\s+/).filter(Boolean);
  const name: string[] = [];
  for (const raw of tokens) {
    const t = raw.replace(/^[("'"'“‘]+|[)"'"'”’।!?,.;:]+$/g, '');
    if (!t) continue;
    const low = t.toLowerCase();
    if (SITE_NAME_STOPWORDS.has(low) || SITE_NAME_STOPWORDS.has(t)) {
      if (name.length > 0) break; // task word after the name: name is done
      continue; // leading connector: skip it, the name follows
    }
    if (name.length >= 3) break;
    name.push(t);
  }
  return name.join(' ').trim();
}

function normHost(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; }
}

function candidateTokens(candidate: string): string[] {
  return candidate.toLowerCase().split(/[\s._\-/]+/).filter((t) => t.length >= 2 && !/^(ai|app|the|official|website|site)$/.test(t));
}

/** Score a result hostname against the name tokens: 3 = exactly the main
 * site (token + one main TLD, e.g. stackoverflow.com), 2 = the token is
 * the registrable label under another TLD / with a subdomain
 * (stackoverflow.blog, docs.google.com) or a hyphen-boundary prefix of
 * it (canva-design.com). 0 = no relation — R2-P2-S20-M5: a token that
 * is merely a non-registrable label (google.com.evil.com, registrable
 * label "evil") or a bare prefix (canvas.com for "canva") scores 0,
 * never a weak match that could be auto-opened as the requested site.
 * R2-P3-S20-M2: for a MULTI-word name, a lone token is capped at 2 —
 * "google docs" must not promote docs.com (the generic second word,
 * exactly the squatter shape) to the trusted tier; only the joined
 * label (googledocs.com) or a single-token name earns score 3. */
function hostScore(host: string, toks: string[]): number {
  const segs = host.split('.').filter(Boolean);
  if (segs.length < 2) return 0;
  const MAIN_TLDS = ['com', 'org', 'net', 'io', 'dev', 'app', 'bd', 'ai', 'xyz', 'me', 'info', 'so', 'md', 'tv', 'cc', 'fm', 'ly', 'gg', 'sh', 'to', 'is', 'in'];
  // Registrable label: normally second-from-right; for two-part public
  // suffixes (co.uk, com.bd, …) it is third-from-right.
  const secondLevel = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu']);
  const registrable = segs.length >= 3 && secondLevel.has(segs[segs.length - 2])
    ? segs[segs.length - 3]
    : segs[segs.length - 2];
  let best = 0;
  // Multi-word names join into one label: "stack overflow" → stackoverflow.com.
  const joined = toks.join('');
  const candidates: Array<{ token: string; cap: number }> = toks.map((t) => ({
    token: t,
    cap: toks.length > 1 ? 2 : 3,
  }));
  if (toks.length > 1 && joined.length >= 4 && !toks.includes(joined)) {
    candidates.push({ token: joined, cap: 3 });
  }
  for (const { token: t, cap } of candidates) {
    if (MAIN_TLDS.some((d) => host === `${t}.${d}`)) best = Math.max(best, Math.min(3, cap));
    else if (registrable === t) best = Math.max(best, Math.min(2, cap));
    else if (t.length >= 4 && registrable.startsWith(`${t}-`)) best = Math.max(best, Math.min(2, cap));
  }
  return best;
}

/** R2-P3-S20-M2: only http(s) URLs may be scored/picked as a site —
 * a search result `file://canva.com/etc` has hostname canva.com and
 * used to score 3 and be returned as the URL to open. */
function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** How confident the hostname match is for a site name (0–3, see
 * hostScore): 3 means the result IS the site's main address. */
export function scoreSiteResult(url: string, candidate: string): number {
  if (!isHttpUrl(url || '')) return 0;
  const host = normHost(url || '');
  if (!host) return 0;
  const toks = candidateTokens(candidate).filter((t) => t.length >= 3);
  if (!toks.length) return 0;
  return hostScore(host, toks);
}

/** Pick the search result for a site name: the highest hostname-score
 * wins (the exact main site beats its blog/subdomains, which beat
 * aggregator pages). Null when no result scores — search legs also return
 * their own aggregator pages (e.g. Tavily knowledge URLs), which must
 * never be mistaken for the site; the caller then opens the
 * search-results page instead of guessing a URL. */
export function pickSiteResult(results: WorkerSearchResult[], candidate: string): WorkerSearchResult | null {
  if (!results.length) return null;
  const toks = candidateTokens(candidate).filter((t) => t.length >= 3);
  if (!toks.length) return null;
  let best: WorkerSearchResult | null = null;
  let bestScore = 0;
  for (const r of results) {
    if (!isHttpUrl(r.url || '')) continue;
    const host = normHost(r.url || '');
    if (!host) continue;
    const s = hostScore(host, toks);
    if (s > bestScore) {
      bestScore = s;
      best = r;
    }
  }
  return best;
}

/** DuckDuckGo HTML search page — the fallback when a site name cannot be
 * resolved to a URL: the live browser opens the results page and the agent
 * drives from there (clicks the right result) instead of guessing a URL. */
export function searchPageUrl(candidate: string): string {
  return `https://html.duckduckgo.com/html/?q=${encodeURIComponent(candidate)}`;
}

/**
 * Resolve a browser-work request for ANY site. Sync match first (explicit
 * URL / known site); for an unknown site name, resolve it with the worker's
 * web search ("<name> official website"); when the search finds nothing,
 * open the search-results page for the name and let the agent drive from
 * there. Returns null only when the message is not browser work at all
 * (no browser-open phrase, a workspace file path, or no site name) — a
 * clear browser-work request NEVER falls through to the build pipeline
 * just because the site is unknown.
 */
export async function resolveBrowserWork(prompt: string): Promise<BrowserWorkRequest | null> {
  const direct = matchBrowserWork(prompt);
  if (direct) return direct;
  const p = cleanPrompt(prompt);
  if (!p || !BROWSER_OPEN_PHRASE_RE.test(p) || FILE_PATH_RE.test(p)) return null;
  const candidate = extractSiteNameCandidate(p);
  if (!candidate || candidate.length < 2) return null;
  try {
    const results = await searchWorkerSites(`${candidate} official website`);
    const pick = pickSiteResult(results, candidate);
    // A score-3 result IS the site's main address — use it.
    if (pick && scoreSiteResult(pick.url, candidate) >= 3) {
      return { site: candidate, url: pick.url, action: p, resolvedVia: 'search' };
    }
    // R2-P2-S20-M5: anything weaker is NOT auto-opened. The old
    // fall-through opened a score-2 lookalike (canvas.com for
    // "canva", google.com.evil.com for "google") as the requested
    // site whenever the search snippets did not mention the name —
    // exactly the squatter case. Open the search-results page and
    // let the agent pick the right result from there.
    return { site: candidate, url: searchPageUrl(candidate), action: p, resolvedVia: 'search-page' };
  } catch { /* search unavailable — fall through to the search page */ }
  return { site: candidate, url: searchPageUrl(candidate), action: p, resolvedVia: 'search-page' };
}

/** R2-P2-S20-M4 + R2-P3-S20-M1: a trailing second instruction means
 * the request is compound. Tier-0 matchers used to execute only the
 * first clause and silently drop the rest, with no model call to
 * notice. Compound requests fall through to the model. Pass 2 only
 * caught `and|then` + a short verb list on read-shaped prompts;
 * comma/semicolon/sentence-joined clauses ("list my chats, delete
 * the first one"), git compounds ("git status and push it"),
 * purpose clauses ("show my projects to delete the old one") and
 * unlisted verbs (summarise/tell/explain/compare/push/commit) all
 * escaped. Any clause separator — or a purpose `to` — followed by
 * an action verb is compound now, on every Tier-0 shape. */
const ACTION_VERBS =
  'change|update|fix|remove|delete|add|rename|edit|write|create|make|move|build|deploy|publish|run|send|email|replace|set|summarise|summarize|tell|explain|compare|push|commit|merge|rebase|pull|checkout|generate|design|improve|refactor|implement|convert|clone|import|export|upload|download|install|count|analyse|analyze|review|check|copy|test';
const TRAILING_ACTION_RE = new RegExp(
  String.raw`(?:\b(?:and|then)\s+|[,;.]\s*|\bto\s+)(?:please\s+)?(?:${ACTION_VERBS})\b`
  + String.raw`|(?:তারপর|এবং|[,;।])\s*[^।]*?(?:করো|করুন|বদলাও|মুছে|যোগ|ঠিক\s*কর|সরাও|লিখো|বলো|বলুন)`,
  'i',
);
function hasTrailingAction(p: string): boolean {
  return TRAILING_ACTION_RE.test(p);
}

/** R2-P2-S20-L1: is a trailing `in <token>` really a path? A slash, a
 * file extension, or an existing file/dir in the project (or cwd)
 * counts; anything else ("in Style") is part of the pattern/text and
 * folds back — the titleM fix (Pass 1 L8) applied to grep/replace. */
function isPathLikeTail(tail: string, projectDir: string): boolean {
  if (tail.includes('/')) return true;
  if (/\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(tail)) return true;
  try {
    if (fsSync.existsSync(path.join(process.cwd(), projectDir, tail))) return true;
    if (fsSync.existsSync(path.join(process.cwd(), tail))) return true;
  } catch { /* treat as non-path */ }
  return false;
}

/** Match a deterministic command. Returns null when the request needs the model. */
export function matchDirectCommand(prompt: string, sessionId?: string, origin?: string): DirectCommand | null {
  const p = cleanPrompt(prompt);
  if (!p) return null;
  const projectDir = sessionId ? `projects/${projectDirStem(sessionId)}` : 'projects';
  // R2-P2-S20-M4 + R2-P3-S20-M1: compound requests fall through to
  // the model whole, whatever shape they start with (list, git,
  // search, …). Deterministic edits (change title / replace) are
  // exempt — "Fish, Chips and More" is a title, not a clause; their
  // own matchers anchor the full prompt.
  if (!/^(change|set|update|replace)\b/i.test(p) && hasTrailingAction(p)) {
    return null;
  }

  // --- Lists ---------------------------------------------------------------
  // R2-P3-S20-M1: the list branches below had NO exclusion verbs at
  // all (only the files branch did) — any action verb anywhere in
  // the prompt means it is not a plain list request.
  const listActionVerb = new RegExp(String.raw`\b(?:${ACTION_VERBS})\b`, 'i').test(p);
  // A specific file path (e.g. "show file README.md") is a read, not a list —
  // the list branch must not swallow it.
  if (!listActionVerb && /^(list|show|দেখাও|তালিকা|ls)\b.*\b(files?|ফাইল)\b/i.test(p) && !FILE_PATH_RE.test(p)) {
    return { kind: 'tool', tool: 'list_dir', args: { DirectoryPath: projectDir }, label: `⚡ Files in this project (direct — no model call)`, cacheable: true };
  }
  if (!listActionVerb && /^(list|show|what).*\b(skills?|স্কিল)\b/i.test(p)) {
    return { kind: 'local', tool: 'list_skills', args: {}, label: '⚡ Skills list (direct — no model call)', cacheable: false };
  }
  if (!listActionVerb && /^(list|show|my)\b.*\b(projects?|প্রজেক্ট)\b/i.test(p)) {
    return { kind: 'local', tool: 'list_projects', args: {}, label: '⚡ Projects (direct — no model call)', cacheable: false };
  }
  if (!listActionVerb && /^(list|show|my)\b.*\b(chats?|conversations?|history|চ্যাট)\b/i.test(p)) {
    return { kind: 'local', tool: 'list_chats', args: {}, label: '⚡ Past chats (direct — no model call)', cacheable: false };
  }
  if (!listActionVerb && /^(show|what).*\b(memory|মেমরি)\b/i.test(p)) {
    return { kind: 'local', tool: 'show_memory', args: {}, label: '⚡ Memory (direct — no model call)', cacheable: false };
  }
  if (!listActionVerb && /^(show|what|how much).*\b(usage|cost|খরচ|token)\b/i.test(p)) {
    return { kind: 'local', tool: 'show_usage', args: {}, label: '⚡ Usage (direct — no model call)', cacheable: false };
  }

  // --- Git -----------------------------------------------------------------
  // R2-P3-S20-M1: anchored to the whole prompt — "git status push it"
  // (no separator for the compound guard to catch) must not run
  // status alone and drop the push.
  if (/^git\s+status\s*(?:please)?\s*[?.!]*$/i.test(p)) {
    return { kind: 'tool', tool: 'git_status', args: {}, label: '⚡ Git status (direct — no model call)', cacheable: false };
  }
  if (/^git\s+diff\s*(?:please)?\s*[?.!]*$/i.test(p)) {
    return { kind: 'tool', tool: 'git_diff', args: {}, label: '⚡ Git diff (direct — no model call)', cacheable: false };
  }

  // --- Read a file ----------------------------------------------------------
  const showFile = /^(show|read|open|view|cat|দেখাও|খোলো|পড়ো|পড়ো)\b/i.test(p) && !/\b(write|edit|create|make|delete|change|update|fix|remove|add|rename|replace|build|deploy)\b/i.test(p);
  if (showFile) {
    const m = FILE_PATH_RE.exec(p);
    if (m) {
      return { kind: 'tool', tool: 'view_file', args: { AbsolutePath: m[1] }, label: `⚡ ${m[1]} (direct — no model call)`, cacheable: true };
    }
  }

  // --- Open in the live browser (Tier-0 direct action) ---------------------
  // A purely navigational request ("open X in the browser", "ব্রাউজারে
  // খোলো") must NOT run the multi-agent team: it starts a live browser
  // session and navigates — one tool call, no omo_coordinate, no file
  // edits, no rebuild. Narrow by construction (matchOpenInBrowser): the
  // whole message (minus an optional URL) must consist only of
  // navigational words, with an explicit browser/site/URL object. Anything
  // else — a build/change/search verb, an extra clause, a file path —
  // falls through to the normal pipeline.
  const browserCmd = matchOpenInBrowser(p, sessionId, origin);
  if (browserCmd) return browserCmd;

  // --- Zero-cost tool routing (Step 14) ------------------------------------
  // These tools cost no API calls (offline snapshots / local corpus /
  // deterministic helpers), so a request that maps 1:1 onto one runs as
  // code. Patterns are deliberately narrow — anything ambiguous falls
  // through to the model below.
  // vector_store search: "search my vector store for X"
  const vsM = /^search\b.*\b(vector\s+store|memory\s+store)\b.*\bfor\b\s+(.+?)\s*$/i.exec(p);
  if (vsM && vsM[2] && vsM[2].length >= 2) {
    return { kind: 'tool', tool: 'vector_store', args: { action: 'search', query: vsM[2] }, label: `⚡ Vector store: "${vsM[2]}" (direct — no model call)`, cacheable: false };
  }
  // local_rag: "search my notes/corpus for X", "what do my notes say about X"
  const ragM = /^(search|ask|find|what)\b.*\b(my|local|corpus|notes?|projects?)\b.*\b(about|for|say)\b\s+(.+?)\s*$/i.exec(p);
  if (ragM && ragM[4] && ragM[4].length >= 2) {
    return { kind: 'tool', tool: 'local_rag', args: { query: ragM[4] }, label: `⚡ Local notes: "${ragM[4]}" (direct — no model call)`, cacheable: false };
  }
  // public_api_discovery: "find a free api for weather", "free apis for maps"
  const apiM = /^(find|search|show|list|give)\b.*\b(free\s+)?(public\s+)?apis?\b.*\bfor\b\s+(.+?)\s*$/i.exec(p);
  if (apiM && apiM[4] && apiM[4].length >= 2) {
    return { kind: 'tool', tool: 'public_api_discovery', args: { query: apiM[4] }, label: `⚡ Free APIs for "${apiM[4]}" (direct — no model call)`, cacheable: true };
  }
  // free_tier_directory: "free hosting for a website", "what free tier database can I use"
  // R2-P2-S20-M4: anchored — "show me how to build a free hosting
  // website" used to match and return the directory instead of
  // building anything. A build/how-to verb, or trailing words the
  // pattern does not account for, fall through to the model.
  const ftM = /^(?:(?:find|show|search|what|which|list|give)\b[^.]*?)?\bfree\b[^.]*?\b(tier|hosting|database|host|storage|email)\b(?:\s+(?:options|services|tools|plans|sites|apps))?(?:\s+can\s+i\s+use)?(?:\s+for\s+(.+?))?\s*[?.!]?\s*$/i.exec(p);
  if (ftM && !/\b(how\s+to|build|create|make|design|develop|write|code)\b/i.test(p)) {
    const need = (ftM[3] || ftM[2] || '').trim();
    return { kind: 'tool', tool: 'free_tier_directory', args: { query: need }, label: `⚡ Free tier: "${need || ftM[2]}" (direct — no model call)`, cacheable: true };
  }
  // desh_api: deterministic Bangladesh helpers — subcommand is the whole prompt.
  const deshM = /^(divisions|districts?(\s+of)?\s+\S+|banks|gold|branches\s+\S+|unions\s+\S+|number\s+\S+|taka\s+\S+|tax\s+\S+|zakat\s+\S+|date\s+\S+|nid\s+\S+|plate\s+\S+|bijoy\s+\S+|unicode\s+\S+)\s*$/i.exec(p);
  if (deshM) {
    return { kind: 'tool', tool: 'desh_api', args: { command: p }, label: `⚡ ${p} (direct — no model call)`, cacheable: true };
  }

  // --- Search / grep --------------------------------------------------------
  // L2: the "find … file …" pattern is checked BEFORE the generic grep
  // branch — the grep regex also starts with "find", so "find file
  // index.html" used to reach grep_search (searching for the literal text
  // "file index.html") instead of find_by_name.
  const findM = /^(find|locate)\b.*\bfile\b\s+["']?([A-Za-z0-9_*?.\-/]+)["']?\s*$/i.exec(p);
  if (findM) {
    return { kind: 'tool', tool: 'find_by_name', args: { Pattern: findM[2] }, label: `⚡ Find file "${findM[2]}" (direct — no model call)`, cacheable: true };
  }
  // R2-P2-S20-L1: quoted pattern first (protected from the `in`
  // split), then the bare form with titleM-style fold-back —
  // "search for Login in Style" searched Pattern "Login" in path
  // "Style" instead of the phrase "Login in Style".
  const grepQuotedM = /^(search|grep|find|খুঁজে|খোঁজো)\b\s+(?:for\s+)?(["'])(.+?)\2\s*(?:in\s+([A-Za-z0-9_.\-/]+))?\s*$/i.exec(p);
  const grepM = grepQuotedM
    ? { pattern: grepQuotedM[3], tail: grepQuotedM[4] as string | undefined, quoted: true }
    : (() => {
        const m = /^(search|grep|find|খুঁজে|খোঁজো)\b\s+(?:for\s+)?["']?(.+?)["']?\s*(?:in\s+([A-Za-z0-9_.\-/]+))?\s*$/i.exec(p);
        return m ? { pattern: m[2], tail: m[3] as string | undefined, quoted: false } : null;
      })();
  if (grepM && grepM.pattern && grepM.pattern.length >= 2 && !/^(file|files?)$/i.test(grepM.pattern)) {
    let pattern = grepM.pattern;
    let searchPath: string | undefined = grepM.tail;
    if (searchPath && !isPathLikeTail(searchPath, projectDir)) {
      // A quoted pattern is exact: a non-path tail means this was not
      // a plain grep command — fall through rather than guess. A bare
      // pattern folds the tail back into the phrase.
      if (grepM.quoted) return null;
      pattern = `${pattern} in ${searchPath}`;
      searchPath = undefined;
    }
    return {
      kind: 'tool',
      tool: 'grep_search',
      args: { Pattern: pattern, ...(searchPath ? { SearchPath: searchPath } : {}) },
      label: `⚡ Search "${pattern}" (direct — no model call)`,
      cacheable: true,
    };
  }

  // --- Read a skill by name -------------------------------------------------
  const skillM = /^(?:show|read|load)\b.*\bskill\b\s+["']?([a-z0-9][a-z0-9-]*)["']?\s*[.!?]?\s*$/i.exec(p)
    || /স্কিল\s+(?:দেখাও|পড়ো|দেখি)\s+["']?([a-z0-9][a-z0-9-]*)["']?\s*[.!?।]?\s*$/i.exec(p);
  if (skillM) {
    return { kind: 'tool', tool: 'read_skill', args: { SkillName: skillM[2] }, label: `⚡ Skill "${skillM[2]}" (direct — no model call)`, cacheable: false };
  }

  // --- Deterministic edits (Step 14) ---------------------------------------
  // "change the title to X" / "set the title to X" [in <file>] — exact
  // <title> replacement in the session's index.html (or the named file).
  // No model call: the old title is read from the file, not guessed.
  const titleM = /^(change|set|update)\b.*\btitle\b.*\bto\b\s+["']?(.+?)["']?\s*(?:in\s+([A-Za-z0-9_.\-/]+))?\s*$/i.exec(p);
  if (titleM && titleM[2] && titleM[2].length >= 1 && !/^(file|files?)$/i.test(titleM[2])) {
    // R2-P1-S20-L8: the lazy title group + optional `in <path>` misparses
    // a title containing " in <Word>" — "change the title to Login in
    // Style" read title "Login", file "Style", and failed with "File not
    // found". Only a trailing token that looks like a path (a slash, or
    // a file extension) is a file; anything else is folded back into
    // the title.
    let newTitle = titleM[2];
    let fileArg: string | undefined = titleM[3];
    if (fileArg && !isPathLikeTail(fileArg, projectDir)) {
      newTitle = `${titleM[2]} in ${fileArg}`;
      fileArg = undefined;
    }
    const file = resolveEditFile(fileArg, projectDir);
    if (!file) return null;
    return {
      kind: 'edit', tool: 'direct_edit', args: {},
      label: `⚡ Title → "${newTitle}" (direct — no model call)`,
      cacheable: false,
      edit: { op: 'set_title', file, newText: newTitle, projectDir },
    };
  }
  // "replace text A with B" / "replace "A" with "B"" [in <file>] — literal
  // first-occurrence replacement. Quotes around A and B are required so the
  // match is exact, never a guess at word boundaries.
  const replaceM = /^replace\b(?:\s+text)?\s+["'](.+?)["']\s+with\s+["'](.*?)["']\s*(?:in\s+([A-Za-z0-9_.\-/]+))?\s*$/i.exec(p);
  if (replaceM && replaceM[1]) {
    // R2-P2-S20-L1: same fold-back as grep/title — `replace "a" with
    // "b" in Style` resolved file "Style" and errored; a non-path
    // tail belongs to the replacement text.
    let newText = replaceM[2];
    let fileArg: string | undefined = replaceM[3];
    if (fileArg && !isPathLikeTail(fileArg, projectDir)) {
      newText = `${newText} in ${fileArg}`;
      fileArg = undefined;
    }
    const file = resolveEditFile(fileArg, projectDir);
    if (!file) return null;
    return {
      kind: 'edit', tool: 'direct_edit', args: {},
      label: `⚡ Replace "${replaceM[1]}" → "${newText}" (direct — no model call)`,
      cacheable: false,
      edit: { op: 'replace_text', file, oldText: replaceM[1], newText, projectDir },
    };
  }

  return null;
}

/** Resolve an edit target: the named file inside the session project
 * dir, or the session's index.html. L4: the old workspace-root
 * fallback ("project dir first, then workspace root") let a routine
 * edit request silently mutate site source (e.g. the repo-root
 * README.md / server.ts / index.html) when the session project
 * lacked the file — it is gone. M4 (audit slice 20): the confinement
 * is to the PROJECT dir, not the workspace root — the old cwd-prefix
 * check still let `../` reach repo source (`replace … in
 * ../../server.ts` resolved to <cwd>/server.ts and passed). R2-P1-S20-M1:
 * the confinement is also CANONICAL, not just lexical — a symlinked
 * file (or parent dir) inside the project pointing outside is refused
 * by canonicalInside. When the named file exists nowhere, the
 * project-dir path is returned so the error names the file the user
 * meant. Returns null when the path would escape the project dir. */
export function resolveEditFile(named: string | undefined, projectDir: string): string | null {
  const cwd = process.cwd();
  const root = path.resolve(cwd, projectDir);
  const rel = named ? named : 'index.html';
  const inProject = path.resolve(root, rel);
  if (inProject !== root && !inProject.startsWith(root + path.sep)) return null;
  // R2-P1-S20-M1: the lexical check above cannot see symlinks — a
  // symlinked file inside the project (plantable via a git import,
  // which preserves symlinks) would pass it and readFile/writeFile
  // would follow the link into repo source. Canonicalise both sides
  // before trusting the path (same guard pathSafety.ts provides for
  // the rest of the codebase).
  if (!canonicalInside(root, inProject)) return null;
  return inProject;
}

/** R2-P3-S20-L11: direct edits read + rewrite the whole file — cap
 * the size so a huge project file cannot spike memory on the
 * 512 MB host. */
export const MAX_DIRECT_EDIT_BYTES = 2_000_000;

/** Blank out HTML comments, script/style bodies and inline SVG
 * (same length, so indices still line up with the original) — a
 * `<title>` inside a comment, a script string, or an SVG icon is
 * not the document title (R2-P3-S20-L11). */
function maskNonMarkup(content: string): string {
  return content.replace(
    /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi,
    (span) => span.replace(/[^\n]/g, ' '),
  );
}

/** Execute a deterministic edit (kind 'edit'). Reads the file, applies one
 * exact string operation, writes it back. No model call, no network. */
export async function applyDirectEdit(cmd: DirectCommand): Promise<string> {
  const edit = cmd.edit;
  if (!edit) throw new Error('Direct edit has no edit spec.');
  const abs = path.resolve(edit.file);
  // M4 (audit slice 20): confine to the session project dir the edit was
  // resolved against — a cwd-only prefix check let `../` escape into
  // repo source. Hand-built commands without a projectDir keep the old
  // workspace-root check as a fallback.
  const cwd = path.resolve(process.cwd());
  const root = edit.projectDir ? path.resolve(cwd, edit.projectDir) : cwd;
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('Edit target is outside the project directory.');
  // R2-P1-S20-M1: re-check canonically before any read/write — the
  // lexical check above cannot see a symlinked file (or symlinked
  // parent dir) inside the project pointing at repo source.
  if (!canonicalInside(root, abs)) throw new Error('Edit target is outside the project directory.');
  // R2-P3-S20-L11: refuse oversize files before reading them whole.
  let editStat: Awaited<ReturnType<typeof fs.stat>> | null = null;
  try {
    const st = await fs.stat(abs);
    editStat = st;
    if (st.size > MAX_DIRECT_EDIT_BYTES) {
      throw new Error(`File too large for a direct edit (${String(st.size)} bytes > ${String(MAX_DIRECT_EDIT_BYTES)} cap): ${path.relative(process.cwd(), abs)}`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('File too large')) throw err;
    throw new Error(`File not found: ${path.relative(process.cwd(), abs)} — build a project first, or name a file that exists.`);
  }
  let content: string;
  try {
    content = await fs.readFile(abs, 'utf-8');
  } catch {
    throw new Error(`File not found: ${path.relative(process.cwd(), abs)} — build a project first, or name a file that exists.`);
  }
  if (edit.op === 'set_title') {
    // R2-P2-S20-L2: escape the title for HTML (a title containing
    // `</title><script>…` or a bare &/< broke out of the element)
    // and use a replacer FUNCTION — a replacement string interprets
    // `$&`/`$'`/`$$` as substitution patterns, so "Price $&"
    // re-inserted the whole old match into the file.
    const escapedTitle = edit.newText
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    // R2-P3-S20-L11: anchor the title search to the <head> region
    // of the comment/script-masked document — the first <title>
    // anywhere could be inside an HTML comment or an inline SVG
    // (icon label), and replacing that reported success while the
    // document title never changed.
    const masked = maskNonMarkup(content);
    const headM = /<head\b[^>]*>/i.exec(masked);
    if (headM) {
      const headStart = headM.index + headM[0].length;
      const headClose = masked.toLowerCase().indexOf('</head', headStart);
      const headEnd = headClose >= 0 ? headClose : masked.length;
      const m = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(masked.slice(headStart, headEnd));
      if (m) {
        const at = headStart + m.index;
        const next = `${content.slice(0, at)}<title>${escapedTitle}</title>${content.slice(at + m[0].length)}`;
        await atomicWriteFile(abs, next, editStat ? { expectedMtimeMs: editStat.mtimeMs, expectedSize: editStat.size } : undefined);
        return `✅ Title changed to "${edit.newText}" in ${path.relative(process.cwd(), abs)} (was "${m[1]}"). No model call used.`;
      }
      const next = `${content.slice(0, headStart)}\n<title>${escapedTitle}</title>${content.slice(headStart)}`;
      await atomicWriteFile(abs, next, editStat ? { expectedMtimeMs: editStat.mtimeMs, expectedSize: editStat.size } : undefined);
      return `✅ Title set to "${edit.newText}" in ${path.relative(process.cwd(), abs)} (no <title> tag existed — one was added). No model call used.`;
    }
    // No <head>: a bare fragment whose only title is a real one
    // (comment/script/SVG titles are masked out above) still edits.
    const m = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(masked);
    if (m) {
      const next = `${content.slice(0, m.index)}<title>${escapedTitle}</title>${content.slice(m.index + m[0].length)}`;
      await atomicWriteFile(abs, next, editStat ? { expectedMtimeMs: editStat.mtimeMs, expectedSize: editStat.size } : undefined);
      return `✅ Title changed to "${edit.newText}" in ${path.relative(process.cwd(), abs)} (was "${m[1]}"). No model call used.`;
    }
    throw new Error(`No <title> tag and no <head> in ${path.relative(process.cwd(), abs)} — cannot set a title.`);
  }
  // replace_text
  const oldText = edit.oldText || '';
  if (!oldText) throw new Error('Replace needs the text to replace.');
  if (!content.includes(oldText)) {
    throw new Error(`"${oldText}" not found in ${path.relative(process.cwd(), abs)} — nothing changed.`);
  }
  // R2-P2-S20-L2: replacer function — `$&` etc. in the replacement
  // are literal text, not substitution patterns.
  await atomicWriteFile(abs, content.replace(oldText, () => edit.newText), editStat ? { expectedMtimeMs: editStat.mtimeMs, expectedSize: editStat.size } : undefined);
  return `✅ Replaced "${oldText}" with "${edit.newText}" in ${path.relative(process.cwd(), abs)} (first occurrence). No model call used.`;
}

// ---------------------------------------------------------------------------
// Tool-result cache: same file/search twice -> cached result, no model call.
// File reads are validated by mtime+size; everything else has a short TTL.
// ---------------------------------------------------------------------------
interface CacheEntry {
  result: unknown;
  at: number;
  ttlMs: number;
  mtimeMs?: number;
  size?: number;
  /** R2-P2-S20-L3: directory fingerprint for list/grep/find entries. */
  fingerprint?: string;
}

const CACHE = new Map<string, CacheEntry>();
const CACHE_MAX = 100;
/** R2 MEMORY F12: per-entry byte cap. The count cap (100) and 120 s
 * TTL were enforced, but a tool returning a large raw result was
 * stored whole — 100 such entries could reach tens of MB. Entries
 * over 64 KB serialised are refused (the caller still gets the fresh
 * result; it just is not cached). */
export const DIRECT_CACHE_MAX_ENTRY_BYTES = 64 * 1024;
const CACHE_STATS = { hits: 0, misses: 0 };

// --- Cache persistence (Step 14) -------------------------------------------
// In-memory cache is mirrored to data/direct-cache.json (debounced write)
// and reloaded on startup, so cached tool results survive a server restart.
// data/ is gitignored runtime state (same as chats/memory). Entries still
// expire by TTL on load, and file reads are still validated by mtime+size
// on hit, so a stale persisted entry can never serve a changed file.
const CACHE_FILE = path.join(process.cwd(), 'data', 'direct-cache.json');
const CACHE_FILE_MAX_BYTES = 1024 * 1024;
let cacheLoaded = false;
let cacheLoadPromise: Promise<void> | null = null;
let cacheSaveTimer: ReturnType<typeof setTimeout> | null = null;
let cacheSaveChain: Promise<void> = Promise.resolve();

interface PersistedCacheEntry extends CacheEntry {
  key: string;
}

async function loadPersistedCache(): Promise<void> {
  if (cacheLoaded) return;
  if (!cacheLoadPromise) {
    cacheLoadPromise = (async () => {
      try {
        // R2-P2-S20-L15: cap the load size too (the 1 MB cap was
        // write-side only) — a corrupt/huge cache file must not spike
        // memory on startup.
        const cacheStat = await fs.stat(CACHE_FILE).catch(() => null);
        if (!cacheStat || cacheStat.size > CACHE_FILE_MAX_BYTES) {
          cacheLoaded = true;
          return;
        }
        const raw = await fs.readFile(CACHE_FILE, 'utf-8');
        // Disk data is untrusted: a null row or a row missing fields must
        // be skipped, not asserted over — type the parse as unknown and
        // narrow each entry before trusting it.
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return;
        const now = Date.now();
        for (const e of parsed) {
          if (typeof e !== 'object' || e === null) continue;
          const entry = e as Partial<PersistedCacheEntry>;
          // L11 (audit slice 20): a cached result may legitimately be
          // falsy ('' / 0 / false) — only a MISSING result is invalid.
          // The old `!entry.result` dropped those on reload (in-memory
          // hits still worked until restart).
          if (typeof entry.key !== 'string' || !('result' in entry) || entry.result === undefined || typeof entry.at !== 'number' || typeof entry.ttlMs !== 'number') continue;
          if (!Number.isFinite(entry.at) || !Number.isFinite(entry.ttlMs)) continue;
          // R2-P2-S20-L15: a future `at` or huge `ttlMs` pinned stale
          // results effectively forever — clamp both to known bounds,
          // and re-check the per-entry byte cap on load.
          const at = Math.min(entry.at, now);
          const ttlMs = Math.min(Math.max(entry.ttlMs, 0), 120_000);
          if (now - at > ttlMs) continue; // expired while the server was down
          try {
            const serialised: unknown = JSON.stringify(entry.result);
            if (typeof serialised !== 'string' || Buffer.byteLength(serialised, 'utf-8') > DIRECT_CACHE_MAX_ENTRY_BYTES) continue;
          } catch { continue; }
          if (CACHE.size >= CACHE_MAX) break;
          CACHE.set(entry.key, {
            result: entry.result, at, ttlMs,
            ...(typeof entry.mtimeMs === 'number' && Number.isFinite(entry.mtimeMs) ? { mtimeMs: entry.mtimeMs } : {}),
            ...(typeof entry.size === 'number' && Number.isFinite(entry.size) ? { size: entry.size } : {}),
            ...(typeof entry.fingerprint === 'string' ? { fingerprint: entry.fingerprint } : {}),
          });
        }
      } catch { /* no cache file yet, or corrupt — start empty */ }
      cacheLoaded = true;
    })();
  }
  await cacheLoadPromise;
}

function schedulePersistCache(): void {
  if (cacheSaveTimer) return;
  cacheSaveTimer = setTimeout(() => {
    cacheSaveTimer = null;
    // LOW bug (silent write failure): the old `.catch(() => {})` dropped
    // the persisted tool-result cache without a trace.
    cacheSaveChain = cacheSaveChain.then(persistCacheNow).catch((e: unknown) => { console.error('[direct-cache] Failed to persist tool-result cache:', e); });
  }, 300);
}

async function persistCacheNow(): Promise<void> {
  try {
    let entries: PersistedCacheEntry[] = [];
    for (const [key, e] of CACHE) {
      try {
        JSON.stringify(e.result); // skip results that cannot be stored as JSON
        entries.push({ key, result: e.result, at: e.at, ttlMs: e.ttlMs, ...(e.mtimeMs !== undefined ? { mtimeMs: e.mtimeMs } : {}), ...(e.size !== undefined ? { size: e.size } : {}), ...(e.fingerprint !== undefined ? { fingerprint: e.fingerprint } : {}) });
      } catch { /* unserializable result — keep it in memory only */ }
    }
    // Keep the file small: newest entries first, cap at ~1 MB.
    entries = entries.slice(-CACHE_MAX);
    let json = JSON.stringify(entries);
    while (json.length > CACHE_FILE_MAX_BYTES && entries.length > 1) {
      entries = entries.slice(Math.floor(entries.length / 2));
      json = JSON.stringify(entries);
    }
    await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
    // L4: atomic save — tmp file + rename, so a crash mid-write can never
    // leave a half-written cache file behind.
    await atomicWriteFile(CACHE_FILE, json);
  } catch { /* persistence is best-effort — the in-memory cache still works */ }
}

/** Test/ops helper: flush any pending persisted-cache write now. */
export async function flushDirectCache(): Promise<void> {
  if (cacheSaveTimer) { clearTimeout(cacheSaveTimer); cacheSaveTimer = null; }
  cacheSaveChain = cacheSaveChain.then(persistCacheNow).catch((e: unknown) => { console.error('[direct-cache] Failed to persist tool-result cache:', e); });
  await cacheSaveChain;
}

// R2-P2-S20-L3: only entries that can be VALIDATED are cacheable —
// file reads by mtime+size, list/grep/find by directory fingerprint
// (below), and the static offline directories by TTL. Volatile
// locals (list_projects/list_chats/show_memory/list_skills),
// local_rag/vector_store and read_skill have no fingerprint, so a
// just-created chat/project/memory was invisible for the full TTL.
const CACHEABLE_TOOLS = new Set([
  'view_file', 'fileRead', 'list_dir', 'grep_search', 'find_by_name',
  'file_grep', 'public_api_discovery', 'free_tier_directory', 'desh_api',
]);
// LOW bug: git_status / git_diff are LIVE state — caching them (even for
// 30 s) serves stale answers right after a commit or a file change. They
// are deliberately NOT in CACHEABLE_TOOLS, and matchDirectCommand marks
// them cacheable: false too (belt and braces).

function cacheKey(tool: string, args: Record<string, unknown>, ownerKey?: string, sessionId?: string): string {
  // R2 S01 H-1: the cache key MUST include the owner — without it, a
  // cached view_file / grep_search / list_chats result computed for
  // pairing A was served to pairing B's identical call, bypassing the
  // ownership check in executeServerTool entirely (the cache is consulted
  // before the tool ever runs). Unstamped callers default to 'legacy'.
  // R2-P3-S20-L4: the key must include the SESSION too — bare-path
  // args (grep without SearchPath, find_by_name, view_file) are
  // identical across one owner's sessions, so cross-session serving
  // was prevented only by fingerprints happening to differ.
  return `${ownerKey ?? 'legacy'}:${sessionId ?? 'nosession'}:${tool}:${JSON.stringify(args)}`;
}

/** L5: fingerprint the file a cached read actually read. A bare
 * relative path (`index.html`) is re-rooted into the session project
 * by the read (resolveSafePath) — the old candidate list stat'ed the
 * repo-root file first, so cache validation compared the wrong
 * file's mtime/size and a stale result could be served after the
 * session file changed (or a fresh entry invalidated spuriously).
 * The session re-root below mirrors resolveSafePath: absolute paths
 * stay absolute, `projects/<session>/…` stays put, a bare
 * `projects/<file>` lands in the session, every other relative path
 * lands in the session; escaping paths keep cwd resolution. When a
 * re-root applies, only the re-rooted path is stat'ed — the read
 * never touches the repo root for that path, so a repo-root fallback
 * would fingerprint the wrong file again. */
async function fileFingerprint(args: Record<string, unknown>, sessionId?: string): Promise<{ mtimeMs: number; size: number } | null> {
  const p = (args.AbsolutePath || args.filePath || args.path || args.SearchPath) as string | undefined;
  if (!p || typeof p !== 'string') return null;
  const candidates: string[] = [];
  const safeSession = sessionId ? projectDirStem(sessionId) : '';
  if (safeSession && !path.isAbsolute(p)) {
    const normalized = path.posix.normalize(p.replace(/^[/\\]+/, '').replace(/\\/g, '/'));
    const escapes = normalized === '..' || normalized.startsWith('../');
    if (!escapes) {
      const bareProjects = /^projects\/([^/]+)$/.exec(normalized);
      let reRooted: string;
      if (bareProjects && bareProjects[1] !== safeSession) reRooted = `projects/${safeSession}/${bareProjects[1]}`;
      else if (!normalized.startsWith('projects/')) reRooted = `projects/${safeSession}/${normalized}`;
      else reRooted = normalized;
      candidates.push(path.join(process.cwd(), reRooted));
    }
  }
  if (candidates.length === 0) {
    candidates.push(p, path.join(process.cwd(), p), path.join(process.cwd(), 'projects', p));
  }
  for (const c of candidates) {
    try {
      const st = await fs.stat(c);
      if (st.isFile()) return { mtimeMs: st.mtimeMs, size: st.size };
    } catch { /* try next */ }
  }
  return null;
}

const DIR_CACHE_TOOLS = new Set(['list_dir', 'grep_search', 'find_by_name', 'file_grep']);
const FILE_CACHE_TOOLS = new Set(['view_file', 'fileRead']);

/** R2-P2-S20-L3: fingerprint the directory a list/grep/find reads —
 * entry names + mtimes + sizes (bounded walk, node_modules/.git
 * skipped). Any file edit/add/remove inside changes it, so a cached
 * result is never served stale after the user's own change.
 * R2-P3-S20-L4: null means UNCACHEABLE for a dir tool — the walk
 * bound (depth 6 / 500 entries) used to silently truncate, so an
 * edit deeper than 6 levels or past the 500th entry never changed
 * the fingerprint and the stale result was served for the TTL.
 * Over-bound, symlinked, or unreadable trees are not cached at all
 * (correctness over cache hits). */
async function dirFingerprint(tool: string, args: Record<string, unknown>, sessionId?: string): Promise<string | null> {
  if (!DIR_CACHE_TOOLS.has(tool)) return null;
  const named = (args.DirectoryPath || args.SearchPath) as string | undefined;
  const safeSession = sessionId ? projectDirStem(sessionId) : '';
  let root = named && typeof named === 'string'
    ? (path.isAbsolute(named) ? named : path.join(process.cwd(), named))
    : path.join(process.cwd(), 'projects', safeSession);
  // A relative SearchPath may be project-relative rather than
  // cwd-relative — fingerprint whichever actually exists.
  if (named && typeof named === 'string' && !path.isAbsolute(named) && safeSession) {
    const inProject = path.join(process.cwd(), 'projects', safeSession, named);
    const cwdExists = await fs.stat(root).then(() => true).catch(() => false);
    if (!cwdExists && await fs.stat(inProject).then(() => true).catch(() => false)) root = inProject;
  }
  const parts: string[] = [];
  let complete = true;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (!complete) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      complete = false;
      return;
    }
    const visible = entries.filter((e) => e.name !== 'node_modules' && e.name !== '.git');
    if (depth > 6) {
      // Anything below the bound is invisible to the fingerprint.
      if (visible.length > 0) complete = false;
      return;
    }
    visible.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of visible) {
      if (parts.length >= 500) { complete = false; return; }
      // A symlinked dir is not walked (cycle risk) and edits inside
      // its target do not move its own stat — uncacheable.
      if (e.isSymbolicLink()) { complete = false; return; }
      const full = path.join(dir, e.name);
      try {
        const st = await fs.stat(full);
        parts.push(`${path.relative(root, full)}:${String(Math.floor(st.mtimeMs))}:${String(st.size)}`);
      } catch {
        complete = false;
        return;
      }
      if (e.isDirectory()) await walk(full, depth + 1);
      if (!complete) return;
    }
  };
  try {
    const rootStat = await fs.stat(root);
    if (!rootStat.isDirectory()) return null;
  } catch {
    return null;
  }
  await walk(root, 0);
  return complete ? parts.join('|') : null;
}

/** R2-P3-S20-L4: capture the validation fingerprint BEFORE the tool
 * runs. setCachedToolResult used to fingerprint only after the run,
 * so a file changed between the read and the fingerprint was stored
 * as fresh against the old result. The caller captures this first
 * and passes it back; a mismatch at store time means the tree moved
 * during the run and the result is not cached. Returns null for
 * tools that need no fingerprint (static directories) and the
 * 'uncacheable' marker when no trustworthy fingerprint exists. */
export async function captureDirectToolFingerprint(
  tool: string,
  args: Record<string, unknown>,
  sessionId?: string,
): Promise<string | null> {
  if (!CACHEABLE_TOOLS.has(tool)) return null;
  if (DIR_CACHE_TOOLS.has(tool)) {
    const fp = await dirFingerprint(tool, args, sessionId);
    return fp === null ? 'uncacheable' : `dir:${fp}`;
  }
  if (FILE_CACHE_TOOLS.has(tool)) {
    const fp = await fileFingerprint(args, sessionId);
    return fp === null ? 'uncacheable' : `file:${String(fp.mtimeMs)}:${String(fp.size)}`;
  }
  return null;
}

export async function getCachedToolResult(tool: string, args: Record<string, unknown>, ownerKey?: string, sessionId?: string): Promise<{ hit: boolean; result?: unknown }> {
  if (!CACHEABLE_TOOLS.has(tool)) return { hit: false };
  await loadPersistedCache();
  const key = cacheKey(tool, args, ownerKey, sessionId);
  const entry = CACHE.get(key);
  if (!entry) { CACHE_STATS.misses++; return { hit: false }; }
  if (Date.now() - entry.at > entry.ttlMs) { CACHE.delete(key); CACHE_STATS.misses++; return { hit: false }; }
  // R2-P3-S20-L4: a dir/file entry WITHOUT its validation
  // fingerprint (persisted by an older build, or stored when the
  // fingerprint was unavailable) must never be served on TTL alone.
  if (DIR_CACHE_TOOLS.has(tool) && entry.fingerprint === undefined) {
    CACHE.delete(key);
    CACHE_STATS.misses++;
    return { hit: false };
  }
  if (FILE_CACHE_TOOLS.has(tool) && entry.mtimeMs === undefined) {
    CACHE.delete(key);
    CACHE_STATS.misses++;
    return { hit: false };
  }
  if (entry.mtimeMs !== undefined) {
    const fp = await fileFingerprint(args, sessionId);
    if (!fp || fp.mtimeMs !== entry.mtimeMs || fp.size !== entry.size) {
      CACHE.delete(key);
      CACHE_STATS.misses++;
      return { hit: false };
    }
  }
  if (entry.fingerprint !== undefined) {
    const fp = await dirFingerprint(tool, args, sessionId);
    if (fp === null || fp !== entry.fingerprint) {
      CACHE.delete(key);
      CACHE_STATS.misses++;
      return { hit: false };
    }
  }
  CACHE_STATS.hits++;
  return { hit: true, result: entry.result };
}

export async function setCachedToolResult(tool: string, args: Record<string, unknown>, result: unknown, ownerKey?: string, sessionId?: string, preRunFingerprint?: string | null): Promise<void> {
  if (!CACHEABLE_TOOLS.has(tool)) return;
  // R2 MEMORY F12: refuse oversized entries — never cache a raw
  // result whose serialised size exceeds the per-entry cap.
  let sizeBytes = 0;
  try {
    const serialised: unknown = JSON.stringify(result);
    if (typeof serialised !== 'string') return; // undefined / function / symbol — never cache it.
    sizeBytes = Buffer.byteLength(serialised, 'utf-8');
  } catch {
    return; // unserialisable result — never cache it.
  }
  if (sizeBytes > DIRECT_CACHE_MAX_ENTRY_BYTES) return;
  await loadPersistedCache();
  const fp = await fileFingerprint(args, sessionId);
  const dirFp = await dirFingerprint(tool, args, sessionId);
  // R2-P3-S20-L4: no trustworthy fingerprint = not cacheable (the
  // entry used to be stored fingerprint-less and served on TTL).
  if (DIR_CACHE_TOOLS.has(tool) && dirFp === null) return;
  if (FILE_CACHE_TOOLS.has(tool) && fp === null) return;
  // R2-P3-S20-L4: the tree moved between the pre-run capture and
  // now — the result may describe the old tree; do not cache it
  // against the new fingerprint.
  if (preRunFingerprint !== undefined && preRunFingerprint !== null) {
    const nowFp = await captureDirectToolFingerprint(tool, args, sessionId);
    if (nowFp !== preRunFingerprint) return;
  }
  const ttlMs = 120_000;
  if (CACHE.size >= CACHE_MAX) {
    const oldest = CACHE.keys().next().value;
    if (oldest) CACHE.delete(oldest);
  }
  CACHE.set(cacheKey(tool, args, ownerKey, sessionId), {
    result,
    at: Date.now(),
    ttlMs,
    ...(fp ? { mtimeMs: fp.mtimeMs, size: fp.size } : {}),
    ...(dirFp !== null ? { fingerprint: dirFp } : {}),
  });
  schedulePersistCache();
}

export function directCacheStats(): { hits: number; misses: number; entries: number } {
  return { hits: CACHE_STATS.hits, misses: CACHE_STATS.misses, entries: CACHE.size };
}
