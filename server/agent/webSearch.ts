// Shared web search — ONE implementation for the whole site, so a search
// question is answered from live web results with sources, like Muse AI /
// Gemini search — never from stale model knowledge, and never from the
// DuckDuckGo instant-answer API alone (it returns an empty abstract and
// zero RelatedTopics for prices, news and "latest" queries — live-proven
// 2026-12-02 for "gold price today", "Bangladesh news today" and "latest
// Android version"; only encyclopaedic queries answer at all).
//
// Legs, in order — first non-empty RELEVANT answer wins, each leg
// time-boxed so a dead leg cannot hang the turn. Relevance: a result must
// mention the query (see SEARCH_STOPWORDS) — a leg whose results are all
// irrelevant falls through to the next leg instead of serving junk.
//   1. Worker chain (searchWorkerSites -> worker POST /api/search, the
//      11-leg free chain Tavily -> ... -> Wikipedia; Tavily + Firecrawl
//      keys live on the worker). Raced at WORKER_RACE_MS so a sleeping
//      Render worker falls through fast instead of burning the 30 s
//      workerFetch timeout; returns [] when unconfigured.
//   2. SearXNG JSON (public instance, no key) — real web results even
//      when the worker is down/asleep.
//   3. DuckDuckGo instant answers (abstract + related topics).
//   4. Wikipedia OpenSearch (last resort).
// No keys are used here at all (the worker key stays server-side inside
// browserWorker.ts); no provider URL or key is ever logged or returned.
// Brave is NOT a leg (user dropped it 2026-11-24, card-gated); Exa and
// Google CSE are worker-side legs only (Exa is Turnstile-blocked, CSE is
// example.com-only) — the worker skips them when unconfigured.
//
// Used by: nexusTools execWebSearch (agent `web_search` tool),
// geminiService `search_web`/`webSearch` case, server.ts
// /api/tools/web-search and GET /api/search. browserWorker.ts is a leaf
// module (no imports), so this static import cannot create a cycle.
import { searchWorkerSitesDetailed } from './browserWorker.ts';
import { readCappedBodyText } from './cappedBody.ts';
import { fetchAllowlisted, isPrivateOrReservedIp } from './ssrfFetch.ts';
import net from 'node:net';
import { wrapUntrustedWebContent } from './untrustedContent.ts';

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  /** Pass1 A17-M6: provider-supplied publish date when present. */
  publishedDate?: string;
}

export type WebSearchProvider = 'worker' | 'searxng' | 'duckduckgo' | 'wikipedia' | 'none';

export interface WebSearchOutcome {
  provider: WebSearchProvider;
  results: WebSearchResult[];
  /**
   * A20 H23: true when the winning leg is a stale fallback
   * (duckduckgo/wikipedia) for a time-sensitive query — the live legs
   * were unreachable (usually a cold Render backend) and the answer
   * may be stale. Surfaced in formatSearchResults as a note.
   */
  staleFallback?: boolean;
  /** Pass1 A17-M1/M6: true when served from the identical-query cache. */
  cached?: boolean;
  /** Pass1 A17-M6: the worker chain's real provider (tavily, …)
   * when the worker leg won — `provider` stays 'worker'. */
  providerDetail?: string;
}

export interface SearchWebOptions {
  /** Cap on the worker leg (default 12000 ms). Test override only. */
  workerRaceMs?: number;
  /** Overall search budget in ms (default SEARCH_BUDGET_MS). Test override only. */
  budgetMs?: number;
  /** Free-tier turns: skip the worker leg entirely (never wake the
   * worker or burn its search keys) — SearXNG/DDG/Wikipedia only. */
  noWorker?: boolean;
}

const WORKER_RACE_MS = 12000;
const SEARXNG_TIMEOUT_MS = 10000;
const DDG_TIMEOUT_MS = 5000;
const WIKIPEDIA_TIMEOUT_MS = 5000;
const MAX_RESULTS = 8;
const SNIPPET_MAX = 300;
/** Overall time budget for one searchWeb call (A20 M50): the legs run
 * sequentially, so per-leg timeouts alone could burn ~37 s while the
 * user stares at a spinner. Every leg gets at most the time left in
 * this budget, and the Wikipedia retry is skipped once it is nearly
 * spent. */
export const SEARCH_BUDGET_MS = 20000;
/** Minimum time left in the budget to start a leg (A20 M50): a leg
 * started with ~1 ms remaining cannot usefully complete — it would
 * either race-timeout or (against a stub/instant responder) return
 * results after the budget was already spent. Legs are skipped once
 * the budget is nearly spent, not merely once it hits zero. */
const MIN_LEG_REMAINING_MS = 100;
/** Identical-query cache TTL (A20 M53): a repeated question inside a
 * minute reuses the last outcome instead of re-running all legs. */
const SEARCH_CACHE_TTL_MS = 60000;
/** Max query length (A20 L53): longer queries make provider URLs
 * overlong (414) on every leg. */
export const MAX_SEARCH_QUERY_CHARS = 500;
/** Max provider response body parsed as JSON (A20 L56). */
const MAX_RESPONSE_BYTES = 2_000_000;
/** Tool-result text budget for formatSearchResults (A20 M54): the
 * orchestrator caps tool results at ~3000 chars, and the Sources
 * footer must survive it. */
const FORMAT_BUDGET_CHARS = 2700; // Pass1 A17-M5: headroom for the untrusted-content frame

// Words too generic to prove a result is about the query ("news", "today",
// "latest", "price" ...). A result must contain at least one remaining
// query token (length >= 4) in its title, snippet or URL — otherwise the
// leg's answer is junk for this query and the next leg runs instead.
// Live proof 2026-12-02: the SearXNG instance answered "Bangladesh news
// today" with NBA basketball pages and colouring pages — none of them
// mentions Bangladesh, so they must not be served as the answer.
const SEARCH_STOPWORDS = new Set([
  'what', 'when', 'where', 'how', 'why', 'who', 'is', 'are', 'was', 'were',
  'the', 'a', 'an', 'of', 'for', 'to', 'in', 'on', 'at', 'and', 'or',
  'today', 'news', 'latest', 'price', 'prices', 'current', 'breaking',
  'weather', 'tonight', 'week', 'month', 'this', 'that', 'with', 'about',
  'from',
  // A20 H21: Bengali generic words — a result must not have to prove
  // itself with "দাম" or "খবর" alone; the content word carries it.
  'কি', 'কী', 'কত', 'আজ', 'এখন', 'দাম', 'খবর', 'আবহাওয়া', 'আজকের',
  'এখনকার', 'সর্বশেষ', 'বর্তমান', 'এই', 'সেই', 'কোন', 'কোনো', 'আর', 'ও',
  'এবং', 'হয়', 'হচ্ছে', 'করে', 'করা', 'যায়', 'নতুন', 'সব', 'জন্য',
  'টা', 'টি', 'গুলো',
]);

/**
 * A20 H21: Bengali → English keyword map for common nouns, so a
 * Bengali-script query can match English results. The relevance filter
 * tests each token in BOTH scripts (see tokenForms) — "সোনার দাম আজ"
 * matches a result mentioning "gold", and "বাংলাদেশের খবর" matches
 * one mentioning "bangladesh". Inflected forms are listed explicitly
 * (বাংলাদেশের, সোনার) because the filter needs the exact stem.
 */
const BENGALI_TO_ENGLISH: Record<string, string> = {
  'সোনা': 'gold', 'সোনার': 'gold',
  'রুপা': 'silver', 'রুপার': 'silver',
  'দাম': 'price', 'দামের': 'price',
  'খবর': 'news', 'খবরের': 'news',
  'আবহাওয়া': 'weather', 'আবহাওয়ার': 'weather',
  'বাংলাদেশ': 'bangladesh', 'বাংলাদেশের': 'bangladesh',
  'ঢাকা': 'dhaka', 'ঢাকার': 'dhaka',
  'চট্টগ্রাম': 'chittagong',
  'চাল': 'rice', 'চালের': 'rice',
  'তেল': 'oil', 'গ্যাস': 'gas', 'চা': 'tea',
  'ক্রিকেট': 'cricket', 'ফুটবল': 'football',
  'সিনেমা': 'movie', 'গান': 'song',
  'ডলার': 'dollar', 'টাকা': 'taka',
  'শেয়ার': 'stock', 'বাজার': 'market',
  'নির্বাচন': 'election', 'খেলা': 'match',
  'আজ': 'today', 'আজকের': 'today', 'এখন': 'now',
  'আগামীকাল': 'tomorrow', 'গতকাল': 'yesterday',
  'লাইভ': 'live', 'আপডেট': 'update', 'ফলাফল': 'result', 'স্কোর': 'score',
  // R1 L8: common nouns, so unmapped Bengali queries stop serving
  // unfiltered Latin-script results. Inflected -র/-এর forms are
  // listed explicitly, like the entries above — the filter needs the
  // exact stem.
  'বই': 'book', 'বইয়ের': 'book',
  'বিশ্ববিদ্যালয়': 'university', 'বিশ্ববিদ্যালয়ের': 'university',
  'স্কুল': 'school', 'স্কুলের': 'school',
  'চাকরি': 'job', 'চাকরির': 'job',
  'ভ্রমণ': 'travel', 'ভ্রমণের': 'travel',
  'খাবার': 'food', 'খাবারের': 'food',
  'মোবাইল': 'mobile', 'মোবাইলের': 'mobile',
  'কম্পিউটার': 'computer', 'ইন্টারনেট': 'internet',
  'স্বাস্থ্য': 'health', 'শিক্ষা': 'education',
  'রাজনীতি': 'politics', 'সরকার': 'government',
  'ব্যাংক': 'bank', 'ব্যাংকের': 'bank',
  'ইতিহাস': 'history', 'বিজ্ঞান': 'science',
  'অর্থনীতি': 'economy', 'আইন': 'law',
  'ভাষা': 'language', 'সংস্কৃতি': 'culture',
  'বাড়ি': 'house', 'বাড়ির': 'house',
  'গাড়ি': 'car', 'গাড়ির': 'car',
  'ট্রেন': 'train', 'বিমান': 'flight',
  'নদী': 'river', 'সাগর': 'sea',
  'ফল': 'fruit', 'সবজি': 'vegetable',
  'মাছ': 'fish', 'মাংস': 'meat',
  'দুধ': 'milk', 'পানি': 'water',
  'বিদ্যুৎ': 'electricity', 'কৃষি': 'agriculture',
  'শিল্প': 'industry', 'দোকান': 'shop',
  'ব্যবসা': 'business', 'বেতন': 'salary',
  'মানুষ': 'people', 'শহর': 'city',
  'গ্রাম': 'village', 'দেশ': 'country',
  'পৃথিবী': 'world', 'পরিবেশ': 'environment',
  'ধর্ম': 'religion', 'জলবায়ু': 'climate',
  'ভারত': 'india', 'ভারতের': 'india',
  'পাকিস্তান': 'pakistan', 'আমেরিকা': 'america',
  'চীন': 'china', 'বাংলা': 'bengali',
};

/** Reverse map (English → Bengali) so an English query can also match a
 * Bengali-script result. Built from BENGALI_TO_ENGLISH, first form wins. */
const ENGLISH_TO_BENGALI: Record<string, string> = {};
for (const [bn, en] of Object.entries(BENGALI_TO_ENGLISH)) {
  if (!(en in ENGLISH_TO_BENGALI)) ENGLISH_TO_BENGALI[en] = bn;
}

/** All script forms a token can match in (itself, plus its translation). */
function tokenForms(token: string): string[] {
  const forms = [token];
  const translated = BENGALI_TO_ENGLISH[token] ?? ENGLISH_TO_BENGALI[token];
  if (translated && translated !== token) forms.push(translated);
  return forms;
}

function distinctiveTokens(query: string): string[] {
  // A20 M49: 3-letter Latin tokens count as distinctive ("oil", "tea",
  // "gas", "IPL" previously left the filter with zero tokens, so it
  // passed EVERYTHING). Floor is 3 for all scripts.
  // R2-P3-S20-L8: dedupe — `gold gold gold silver` used to need 3
  // matches and a result mentioning only `gold` matched 3 times,
  // satisfying the strict-majority rule by repetition.
  return [...new Set(
    query
      .toLowerCase()
      // R2-P2-S20-L11: split hyphenated/slashed compounds too —
      // `react-router` must match a "React Router" result, not require
      // the verbatim hyphenated token.
      .split(/[\s,;:.!?()"'’।\-/_+]+/)
      .filter((w) => w.length >= 3 && !SEARCH_STOPWORDS.has(w)),
  )];
}

/**
 * Keep only results that mention the query (see SEARCH_STOPWORDS).
 * A20 M49: ANY-match let one shared token pass a page about the wrong
 * thing ("Bangladesh cricket schedule" passed a generic "cricket
 * schedule" page) — a result must now match a STRICT MAJORITY of the
 * distinctive tokens (floor(n/2)+1), tested in both scripts (H21).
 * A20 H21 soften: when the query is non-Latin and NONE of its tokens
 * has an English mapping, relevance cannot be judged against
 * Latin-script results at all — serve the leg's results rather than a
 * false "no results".
 */
function relevantResults(results: WebSearchResult[], query: string): WebSearchResult[] {
  // Pass1 A17-L3: strip search operators (site:example.com) before
  // tokenising — the operator token never appears in results and
  // used to sink correct hits below the majority bar. Quoted phrases
  // match as phrases, not as loose split words.
  const phrases = [...query.matchAll(/"([^"]{3,})"/g)].map((m) => m[1].toLowerCase());
  const operatorFree = query.replace(/\bsite:\S+/gi, ' ').replace(/"[^"]*"/g, ' ');
  const tokens = distinctiveTokens(operatorFree);
  if (tokens.length === 0 && phrases.length === 0) return results;
  const units = tokens.length + phrases.length;
  const required = Math.floor(units / 2) + 1;
  const kept = results.filter((r) => {
    const hay = `${r.title} ${r.snippet} ${r.url}`.toLowerCase();
    let matched = 0;
    for (const phrase of phrases) {
      if (hay.includes(phrase)) matched += 1;
    }
    for (const t of tokens) {
      // R2-P2-S20-L11: Latin forms match on word boundaries only —
      // substring matching let `cat` match `category` and `oil`
      // match `boiler`, satisfying the majority rule with junk.
      // Non-Latin (Bengali) forms keep substring matching, since
      // Bengali inflection attaches suffixes to the stem.
      const hit = tokenForms(t).some((form) => {
        if (/^[\x00-\x7F]+$/.test(form)) {
          const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(hay);
        }
        return hay.includes(form);
      });
      if (hit) matched += 1;
    }
    return matched >= required;
  });
  if (kept.length > 0) return kept;
  // Pass1 A17-L3: unmapped non-Latin queries only serve unfiltered
  // when the results are Latin-script (genuinely unjudgeable). When
  // results carry the same script, relevance WAS judgeable and
  // failed — serving them anyway was junk-as-answer.
  if (/\P{ASCII}/u.test(query) && tokens.every((t) => tokenForms(t).length <= 1)
    && results.every((r) => !/\P{ASCII}/u.test(`${r.title} ${r.snippet}`))) return results;
  return [];
}

/** A20 L55: dedupe by normalised URL (no fragment, no tracking params,
 * no trailing slash) before returning. L3 (audit slice 20): only the
 * scheme and host are case-insensitive — the old `url.toLowerCase()`
 * also lowercased the path, which is case-sensitive on most servers
 * (Wikipedia/GitHub), so distinct pages collided and one was dropped.
 * `new URL()` normalises scheme/host case itself. */
function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (k.startsWith('utm_')) u.searchParams.delete(k);
    }
    return u.toString().replace(/\/$/, '');
  } catch {
    return url.replace(/\/$/, '');
  }
}

/** R2-P2-S20-L10: the worker leg returns pre-shaped results that never
 * passed cleanResult — apply the same scheme/title/snippet caps. */
function sanitizeResults(results: WebSearchResult[]): WebSearchResult[] {
  const out: WebSearchResult[] = [];
  for (const r of results) {
    const hit = cleanResult(r?.title, r?.url, r?.snippet);
    if (hit) {
      if (typeof r?.publishedDate === 'string' && r.publishedDate) {
        hit.publishedDate = collapseWhitespace(r.publishedDate).slice(0, 40);
      }
      out.push(hit);
    }
  }
  return out;
}

function dedupeResults(results: WebSearchResult[]): WebSearchResult[] {
  const seen = new Set<string>();
  return results.filter((r) => {
    const key = normalizeUrl(r.url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Time-sensitive questions — a time word, or a current-affairs topic
// word (news / price / weather / score / stock …), in English or
// Bengali. Used for the H23 staleness note: a fallback-leg answer to
// one of these may be stale. Bengali words are matched as whole tokens
// (split on non-Bengali letters), never as substrings — "আজব" is not
// "আজ", "বাদাম" is not "দাম" (A20 L54, same rule as intentGate).
const TIME_SENSITIVE_EN_RE =
  /\b(today|now|latest|current|tonight|tomorrow|yesterday|live|update|updates|breaking|news|weather|price|prices|score|scores|result|results|stock|stocks|this week|this month)\b/i;
const TIME_SENSITIVE_BN = new Set([
  'আজ', 'আজকের', 'এখন', 'এখনকার', 'সর্বশেষ', 'বর্তমান', 'আগামীকাল', 'আগামীকালের',
  'গতকাল', 'গতকালের', 'লাইভ', 'আপডেট', 'খবর', 'দাম', 'আবহাওয়া', 'ফলাফল', 'স্কোর',
]);

/** True when the query asks about something time-sensitive. */
export function isTimeSensitiveQuery(query: string): boolean {
  if (TIME_SENSITIVE_EN_RE.test(query || '')) return true;
  const bnTokens = (query || '').split(/[^\u0980-\u09FF]+/).filter(Boolean);
  return bnTokens.some((t) => TIME_SENSITIVE_BN.has(t));
}

/** SearXNG instance: env override, else the user's own public instance. */
function searxngBaseUrl(): string {
  const env = (process.env.SEARXNG_URL || '').trim().replace(/\/+$/, '');
  return env || 'https://nexus-searxng-j6bd.onrender.com';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** R2-P3-S20-L8: collapse internal whitespace/newlines — a title or
 * snippet containing `\nSources:\n- <url>` forged a source footer
 * inside a result line. */
function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

const TITLE_MAX = 200;
const URL_MAX = 2048;

function cleanResult(title: unknown, url: unknown, snippet: unknown): WebSearchResult | null {
  // R2-P3-S20-L8: cap title as well as snippet (a provider could
  // return a ~2 MB title that was cached and returned whole), and
  // collapse newlines in both.
  const t = typeof title === 'string' ? collapseWhitespace(title).slice(0, TITLE_MAX) : '';
  const u = typeof url === 'string' ? url.trim() : '';
  const s = typeof snippet === 'string' ? collapseWhitespace(snippet).slice(0, SNIPPET_MAX) : '';
  if (!u || u.length > URL_MAX || (!t && !s)) return null;
  // R2-P2-S20-L10: only http(s) results — a provider-supplied
  // `javascript:`/`data:`/`file:` URL must never flow into results,
  // the Sources footer, or a downstream click handler.
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    // R2-P3-S20-L8: strip embedded credentials — a
    // `https://user:pass@host/…` result was printed verbatim in
    // the Sources footer.
    parsed.username = '';
    parsed.password = '';
    // B17-L4: never surface private/loopback or non-standard-port
    // result URLs to model/user.
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return null;
    if (net.isIP(host) && isPrivateOrReservedIp(host)) return null;
    const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    if (port !== 80 && port !== 443) return null;
    const cleanUrl = parsed.toString();
    return { title: t || cleanUrl, url: cleanUrl, snippet: s };
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** Per-provider cooldowns after 429/503 (A20 M53): host -> resume time. */
const providerCooldowns = new Map<string, number>();

/** BRW-L5: bound for the identical-query outcome cache — it used to
 * grow one entry per distinct query for the process lifetime (the 60 s
 * TTL was checked on read, entries were never deleted). */
const SEARCH_CACHE_MAX_ENTRIES = 500;

/** Identical-query outcome cache (A20 M53): query -> outcome + time. */
const searchCache = new Map<string, { outcome: WebSearchOutcome; at: number }>();

/** Test-only: clear the outcome cache and provider cooldowns. */
export function clearSearchCacheForTests(): void {
  searchCache.clear();
  providerCooldowns.clear();
}

function parseRetryAfterSeconds(value: string | null): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs, 120);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, Math.min(120, Math.floor((date - Date.now()) / 1000)));
  return null;
}

/** Provider-JSON fetch with the response cap enforced WHILE streaming
 * (R2-P1-S20-L5). Exported for the slice-20 test. */
export async function fetchJson(url: string, timeoutMs: number, deadlineMs?: number): Promise<unknown> {
  // R3 S01 M-3: provider URLs only, but follow redirects solely to
  // allowlisted targets (a provider 302 to loopback must not be
  // followed).
  const host = (() => {
    try {
      return new URL(url).hostname;
    } catch {
      return url;
    }
  })();
  // A20 M53: a provider that just 429/503'd is cooling down — do not
  // hammer it again this turn.
  if ((providerCooldowns.get(host) ?? 0) > Date.now()) {
    throw new Error(`provider ${host} cooling down after rate limit`);
  }
  // A20 M50: the leg gets the smaller of its own timeout and the time
  // left in the overall search budget.
  const remaining = deadlineMs === undefined ? timeoutMs : Math.max(0, deadlineMs - Date.now());
  const effectiveMs = Math.min(timeoutMs, remaining);
  if (effectiveMs <= 0) throw new Error('search time budget spent');
  const res = await fetchAllowlisted(url, {
    headers: { 'User-Agent': 'NexusAI/1.1' },
    signal: AbortSignal.timeout(effectiveMs),
  });
  if (!res.ok) {
    // Pass1 A17-L5: cancel the error body — an unconsumed body holds
    // the connection (and undici buffers) until GC.
    void res.body?.cancel().catch(() => undefined);
    // A20 M53: 429/503 are quota/overload, not "no results" — honour
    // Retry-After and cool the provider down briefly so the next leg
    // (or the next turn) does not hammer it.
    if (res.status === 429 || res.status === 503) {
      const retryAfter = parseRetryAfterSeconds(res.headers.get('retry-after'));
      const waitMs = (retryAfter ?? (res.status === 429 ? 30 : 15)) * 1000;
      providerCooldowns.set(host, Date.now() + waitMs);
    }
    throw new Error(`HTTP ${String(res.status)}`);
  }
  // A20 L56: never parse an unbounded provider body — Content-Length
  // first, then the read body itself.
  const contentLength = Number(res.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    void res.body?.cancel().catch(() => undefined);
    throw new Error(`provider response too large (${String(contentLength)} bytes)`);
  }
  // R2-P1-S20-L5: the Content-Length pre-check only fires when the
  // provider sends one — a chunked response (or one that lies about
  // its length) was fully buffered by `await res.text()` before the
  // length check ran, same shape as round-1 M3. Stream with a running
  // byte count instead (cappedBody helper cancels the reader the
  // moment the cap is crossed); over the cap the same error is thrown.
  const { text, truncated } = await readCappedBodyText(res, MAX_RESPONSE_BYTES);
  if (truncated) throw new Error('provider response too large');
  return JSON.parse(text) as unknown;
}

/** Leg 1 — worker multi-provider chain. [] when unconfigured or on error. */
async function searchWorker(
  query: string,
  raceMs: number,
): Promise<{ results: WebSearchResult[]; provider?: string }> {
  // A20 L51: the race used to leave the losing fetch running to its own
  // 30 s timeout. Abort it once the race settles, either way.
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, raceMs);
  try {
    const raced = await Promise.race([
      searchWorkerSitesDetailed(query, controller.signal)
        .catch(() => ({ results: [] as WebSearchResult[] })),
      sleep(raceMs).then(() => ({ results: [] as WebSearchResult[] })),
    ]);
    return raced;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Leg 2 — SearXNG JSON API (no key). */
async function searchSearxng(query: string, deadlineMs?: number): Promise<WebSearchResult[]> {
  const url = `${searxngBaseUrl()}/search?q=${encodeURIComponent(query)}&format=json`;
  const body = await fetchJson(url, SEARXNG_TIMEOUT_MS, deadlineMs);
  if (!isRecord(body) || !Array.isArray(body.results)) return [];
  const out: WebSearchResult[] = [];
  for (const r of body.results as unknown[]) {
    if (out.length >= MAX_RESULTS) break;
    if (!isRecord(r)) continue;
    const hit = cleanResult(r.title, r.url, r.content);
    if (hit) out.push(hit);
  }
  return out;
}

/** DDG FirstURL is a plain string in RelatedTopics entries but a nested
 * { URL } record inside grouped Topics entries — either shape yields the
 * URL string. R2-F06: the old code only handled the record shape, so a
 * string FirstURL in a group was dropped (and a record FirstURL passed
 * raw to cleanResult was dropped too). */
function firstUrlOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.URL === 'string') return value.URL;
  return undefined;
}

/** Leg 3 — DuckDuckGo instant answers (abstract + related topics). */
async function searchDuckDuckGo(query: string, deadlineMs?: number): Promise<WebSearchResult[]> {
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
  const body = await fetchJson(url, DDG_TIMEOUT_MS, deadlineMs);
  if (!isRecord(body)) return [];
  const out: WebSearchResult[] = [];
  const abstract = typeof body.AbstractText === 'string' ? body.AbstractText.trim() : '';
  const abstractUrl = typeof body.AbstractURL === 'string' ? body.AbstractURL.trim() : '';
  // R2-P3-S20-L8: never fall back to the QUERY as the result title —
  // relevance tests the title, so the result trivially matched every
  // token regardless of its abstract. No heading = title falls back
  // to the URL inside cleanResult.
  const heading = typeof body.Heading === 'string' && body.Heading ? body.Heading.trim() : '';
  if (abstract && abstractUrl) {
    const hit = cleanResult(heading, abstractUrl, abstract);
    if (hit) out.push(hit);
  }
  if (Array.isArray(body.RelatedTopics)) {
    for (const t of body.RelatedTopics as unknown[]) {
      if (out.length >= MAX_RESULTS) break;
      if (!isRecord(t)) continue;
      // RelatedTopics may nest a Topics array (category groups).
      if (Array.isArray(t.Topics)) {
        for (const st of t.Topics as unknown[]) {
          if (out.length >= MAX_RESULTS) break;
          if (!isRecord(st)) continue;
          const firstUrl = firstUrlOf(st.FirstURL);
          const hit = cleanResult(st.Text, firstUrl, st.Text);
          if (hit) out.push(hit);
        }
        continue;
      }
      const hit = cleanResult(t.Text, firstUrlOf(t.FirstURL), t.Text);
      if (hit) out.push(hit);
    }
  }
  return out;
}

/** Leg 4 — Wikipedia OpenSearch (last resort). Title search needs an
 * near-exact title, so "Bangladesh news today" matches no article; when
 * the full query returns nothing, retry with the most distinctive word
 * so the leg still returns background on the topic. A20 M50: the retry
 * is skipped once the overall budget is nearly spent. */
async function searchWikipedia(query: string, deadlineMs?: number): Promise<WebSearchResult[]> {
  const direct = await wikipediaOpenSearch(query, deadlineMs);
  if (direct.length > 0) return direct;
  if (deadlineMs !== undefined && deadlineMs - Date.now() < 3000) return [];
  const tokens = distinctiveTokens(query);
  if (tokens.length > 0 && tokens[0] !== query.trim().toLowerCase()) {
    return wikipediaOpenSearch(tokens[0], deadlineMs);
  }
  return [];
}

async function wikipediaOpenSearch(term: string, deadlineMs?: number): Promise<WebSearchResult[]> {
  const url = `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(term)}&limit=5&namespace=0&format=json`;
  const body = await fetchJson(url, WIKIPEDIA_TIMEOUT_MS, deadlineMs);
  if (!Array.isArray(body) || !Array.isArray(body[1])) return [];
  const titles: unknown[] = body[1] as unknown[];
  const descriptions: unknown[] = Array.isArray(body[2]) ? (body[2] as unknown[]) : [];
  const links: unknown[] = Array.isArray(body[3]) ? (body[3] as unknown[]) : [];
  const out: WebSearchResult[] = [];
  for (let i = 0; i < titles.length && out.length < 5; i += 1) {
    const descValue: unknown = descriptions[i];
    // A20 L52: no description means an empty snippet (title + URL
    // only) — never invent text and present it as a source snippet.
    const desc = typeof descValue === 'string' && descValue ? descValue : '';
    const hit = cleanResult(titles[i], links[i], desc);
    if (hit) out.push(hit);
  }
  return out;
}

/**
 * Search the live web. First non-empty leg wins; every leg is time-boxed
 * and a failed leg falls through to the next. Never throws for "no
 * results" — that is `{ provider: 'none', results: [] }` so the caller
 * can say so honestly instead of inventing an answer. It DOES throw for
 * an overlong query (A20 L53) — the executors/routes turn that into a
 * clear "query too long" error instead of a false "no results".
 * A20 M50: the whole call is bounded by SEARCH_BUDGET_MS (default
 * 20 s) from a shared deadline; A20 M53: identical queries reuse the
 * cached outcome for 60 s.
 */
/** Pass1 A17-M7: global in-flight cap — unbounded concurrent
 * searches multiplied provider burn and socket use. Excess calls
 * wait for a slot within their own budget, then run keyless legs
 * only via the normal deadline logic. */
let searchInFlight = 0;
const SEARCH_MAX_IN_FLIGHT = 4;
const searchWaiters: Array<() => void> = [];

export async function searchWeb(query: string, opts: SearchWebOptions = {}): Promise<WebSearchOutcome> {
  // Pass3 C17-L6: cache hits must not consume a semaphore slot.
  {
    const q0 = (query || '').trim();
    if (q0 && q0.length <= MAX_SEARCH_QUERY_CHARS) {
      const key0 = `${opts.noWorker ? 'noworker' : 'worker'}:${q0}`;
      const hit0 = searchCache.get(key0);
      if (hit0 && Date.now() - hit0.at < SEARCH_CACHE_TTL_MS) {
        return { ...hit0.outcome, cached: true, results: hit0.outcome.results.map((r) => ({ ...r })) };
      }
    }
  }
  // B17-M4: real semaphore — a waiter runs only when a slot is
  // actually handed to it (slot transfer, no increment race), the
  // queue is capped, and a timed-out waiter removes itself instead
  // of leaking and starving later waiters. Fail fast as 'none'
  // rather than exceeding the cap under sustained load.
  if (searchInFlight >= SEARCH_MAX_IN_FLIGHT) {
    if (searchWaiters.length >= 16) return { provider: 'none', results: [] };
    const granted = await new Promise<boolean>((resolve) => {
      const waiter = (): void => { clearTimeout(timer); resolve(true); };
      const timer = setTimeout(() => {
        const idx = searchWaiters.indexOf(waiter);
        if (idx >= 0) searchWaiters.splice(idx, 1);
        resolve(false);
      }, 5000);
      searchWaiters.push(waiter);
    });
    if (!granted) {
      // Pass3 C17-L6: re-check — a slot may have freed (or the
      // cache filled) while this waiter timed out.
      if (searchInFlight < SEARCH_MAX_IN_FLIGHT && searchWaiters.length === 0) {
        searchInFlight += 1;
      } else {
        return { provider: 'none', results: [] };
      }
    }
    // Slot was transferred by the releaser (searchInFlight unchanged).
  } else {
    searchInFlight += 1;
  }
  try {
    return await searchWebInner(query, opts);
  } finally {
    const next = searchWaiters.shift();
    if (next) next(); // transfer slot
    else searchInFlight -= 1;
  }
}

async function searchWebInner(query: string, opts: SearchWebOptions = {}): Promise<WebSearchOutcome> {
  const q = (query || '').trim();
  if (!q) return { provider: 'none', results: [] };
  if (q.length > MAX_SEARCH_QUERY_CHARS) {
    throw new Error(`Search query too long (max ${String(MAX_SEARCH_QUERY_CHARS)} characters, got ${String(q.length)})`);
  }
  // Pass1 A17-M1: the cache key includes the worker permission — a
  // noWorker (free/non-owner) caller must not receive a worker-leg
  // outcome cached by an owner search, and vice versa.
  const cacheKey = `${opts.noWorker ? 'noworker' : 'worker'}:${q}`;
  const cached = searchCache.get(cacheKey);
  // R2-P2-S20-L9: hand out a copy — the cached outcome/results array
  // used to be returned by reference, so a caller mutating `results`
  // corrupted the cache for the next caller.
  if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL_MS) {
    return { ...cached.outcome, cached: true, results: cached.outcome.results.map((r) => ({ ...r })) };
  }
  const raceMs = typeof opts.workerRaceMs === 'number' && opts.workerRaceMs > 0 ? opts.workerRaceMs : WORKER_RACE_MS;
  const budgetMs = typeof opts.budgetMs === 'number' && opts.budgetMs > 0 ? opts.budgetMs : SEARCH_BUDGET_MS;
  const deadlineMs = Date.now() + budgetMs;
  const remainingMs = (): number => deadlineMs - Date.now();
  // A20 H23: a fallback-leg win on a time-sensitive query is flagged
  // stale, so the answer can say so instead of presenting encyclopaedic
  // text as fresh. The flag (and the cached outcome) rides along.
  const finish = (outcome: WebSearchOutcome): WebSearchOutcome => {
    const flagged: WebSearchOutcome =
      (outcome.provider === 'duckduckgo' || outcome.provider === 'wikipedia') && isTimeSensitiveQuery(q)
        ? { ...outcome, staleFallback: true }
        : outcome;
    // BRW-L5: drop expired entries on write, then evict oldest-first
    // (Map insertion order) so the cache can never grow past the cap.
    const now = Date.now();
    for (const [key, entry] of searchCache) {
      if (now - entry.at >= SEARCH_CACHE_TTL_MS) searchCache.delete(key);
    }
    while (searchCache.size >= SEARCH_CACHE_MAX_ENTRIES) {
      const oldest = searchCache.keys().next().value;
      if (oldest === undefined) break;
      searchCache.delete(oldest);
    }
    // R2-P2-S20-L9: never cache a `none` outcome — a transient
    // all-legs-down moment (cold worker) made the identical retry
    // within a minute return the cached failure without re-trying.
    if (flagged.provider !== 'none') {
      searchCache.set(cacheKey, { outcome: flagged, at: now });
    }
    return { ...flagged, results: flagged.results.map((r) => ({ ...r })) };
  };

  if (!opts.noWorker && remainingMs() >= MIN_LEG_REMAINING_MS) {
    try {
      const workerOutcome = await searchWorker(q, Math.min(raceMs, remainingMs()));
      const kept = dedupeResults(relevantResults(sanitizeResults(workerOutcome.results), q));
      if (kept.length > 0) {
        return finish({
          provider: 'worker',
          ...(workerOutcome.provider ? { providerDetail: workerOutcome.provider } : {}),
          results: kept.slice(0, MAX_RESULTS),
        });
      }
    } catch { /* worker leg failed — fall through */ }
  }

  if (remainingMs() >= MIN_LEG_REMAINING_MS) {
    try {
      const searxngResults = await searchSearxng(q, deadlineMs);
      const kept = dedupeResults(relevantResults(sanitizeResults(searxngResults), q));
      if (kept.length > 0) return finish({ provider: 'searxng', results: kept });
    } catch { /* SearXNG failed — fall through */ }
  }

  if (remainingMs() >= MIN_LEG_REMAINING_MS) {
    try {
      const ddgResults = await searchDuckDuckGo(q, deadlineMs);
      const kept = dedupeResults(relevantResults(sanitizeResults(ddgResults), q));
      if (kept.length > 0) return finish({ provider: 'duckduckgo', results: kept });
    } catch { /* DDG failed — fall through */ }
  }

  if (remainingMs() >= MIN_LEG_REMAINING_MS) {
    try {
      const wikiResults = await searchWikipedia(q, deadlineMs);
      const kept = dedupeResults(relevantResults(sanitizeResults(wikiResults), q));
      if (kept.length > 0) return finish({ provider: 'wikipedia', results: kept });
    } catch { /* Wikipedia failed — no results */ }
  }

  return finish({ provider: 'none', results: [] });
}

/**
 * Tool-result text for a search outcome: one line per result with its
 * source URL, plus a Sources footer the model can cite. The answer must
 * come from these results — the footer is what makes "answer with
 * sources" possible.
 * A20 M54: the footer is built FIRST and never truncated — the
 * orchestrator caps tool text at ~3000 chars and a tail cut used to
 * remove exactly the footer. Result lines shrink (shorter snippets,
 * then fewer results) to fit the budget around it, so the text never
 * exceeds the budget and the footer always survives.
 * A20 H23: a stale-fallback win carries a staleness note in the
 * user-visible answer.
 */
export function formatSearchResults(outcome: WebSearchOutcome, query: string): string {
  if (outcome.results.length === 0) {
    return `No web results found for "${query}". Say so honestly — do not invent an answer.`;
  }
  const providerLabel = outcome.providerDetail
    ? `${outcome.provider}:${outcome.providerDetail}`
    : outcome.provider;
  const header = `Search: ${query} (via ${providerLabel}${outcome.cached ? ', cached' : ''}) — web search results, not Google grounding; check dates before treating anything as current.`;
  const staleNote = outcome.staleFallback
    ? 'Note: these came from a fallback source (DuckDuckGo/Wikipedia) because the live search services were unreachable — prices and news here may be stale; say so if you use them.'
    : '';
  // R2-P2-S20-L10: cap the displayed URL in BOTH the result line and
  // the footer — a single tracking URL approaching 3000 chars used to
  // blow the budget (the last-resort branch never truncated the
  // footer), and the orchestrator's tail cut then removed the footer.
  const displayUrl = (url: string): string => (url.length > 200 ? `${url.slice(0, 197)}…` : url);
  const build = (results: WebSearchResult[], snippetMax: number): string => {
    const lines: string[] = [header];
    if (staleNote) lines.push(staleNote);
    for (const r of results) {
      // R2-P3-S20-L8: collapse newlines at format time too (a
      // hand-built outcome must not forge a Sources footer either).
      const snippet = r.snippet ? collapseWhitespace(r.snippet).slice(0, snippetMax) : '';
      lines.push(`• ${collapseWhitespace(r.title)}${r.publishedDate ? ` [${collapseWhitespace(r.publishedDate)}]` : ''}${snippet ? ` — ${snippet}` : ''} (${displayUrl(r.url)})`);
    }
    lines.push('Sources:');
    for (const r of results) lines.push(`- ${displayUrl(r.url)}`);
    return lines.join('\n');
  };
  let snippetMax = SNIPPET_MAX;
  let included = outcome.results;
  let text = build(included, snippetMax);
  while (text.length > FORMAT_BUDGET_CHARS && snippetMax > 40) {
    snippetMax = Math.max(40, Math.floor(snippetMax / 2));
    text = build(included, snippetMax);
  }
  while (text.length > FORMAT_BUDGET_CHARS && included.length > 1) {
    included = included.slice(0, -1);
    text = build(included, snippetMax);
  }
  if (text.length > FORMAT_BUDGET_CHARS) {
    // Last resort: even one result's title + URL exceeds the budget —
    // truncate the result line, never the footer.
    const footer = ['Sources:', ...included.map((r) => `- ${displayUrl(r.url)}`)].join('\n');
    const first = included[0];
    const room = Math.max(0, FORMAT_BUDGET_CHARS - footer.length - header.length - (staleNote ? staleNote.length + 1 : 0) - 4);
    const line = included.length ? `• ${collapseWhitespace(first.title).slice(0, Math.max(0, room - displayUrl(first.url).length - 5))} (${displayUrl(first.url)})` : '';
    text = [header, ...(staleNote ? [staleNote] : []), line, footer].filter(Boolean).join('\n');
  }
  // Pass1 A17-M5: results are untrusted web content — frame them so
  // instructions inside a snippet are data, not commands. The
  // Sources footer stays inside the frame (it is part of the tool
  // result the model cites).
  return wrapUntrustedWebContent(text, `web search: ${query}`);
}
