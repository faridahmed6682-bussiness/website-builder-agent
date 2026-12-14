// Intent gate — tools / code ONLY when the user's message actually needs it.
// Cheap local check first (keywords/patterns, English + Bengali); only when
// the message is genuinely ambiguous, ONE fast-model call decides. Never a
// full agent run just to decide — that would burn the free-tier quota the
// gate exists to save.
//
// Order in the turn (handleOrchestratedChat):
//   1. Direct-command match (server/directTools.ts) — zero model calls.
//   2. Intent gate here: casual -> one direct fast-model answer, no tools,
//      no code, no agent loop. Task -> full agent loop.
//   3. Unclear -> one fast-model classification call, then (1) or (2).
// A short confirmation ("yes" / "হ্যাঁ" / "go ahead") counts as TASK when the
// session already has tool activity or the agent asked a question — the user
// is continuing the build, not chatting.
import { chatOnce, chatChain } from './llmClient.ts';
import { decideWithGemini, topChoice } from './decisionApi.ts';
import { buildBasePrompt, defaultSnapshot, loadPersona } from './persona.ts';
import { loadPerChatMemory, buildPerChatMemoryBlock } from './perChatMemory.ts';
import { isKeyPoolReadFailed } from './userKeyPools.ts';
import { isGoogleIdentityReadError } from './googleSignIn.ts';

export type Intent = 'casual' | 'task' | 'unclear';

// H31 (round-2): the plan-first guard (apiOrchestrator isActionOrBuildPrompt)
// shares this list now, so the gate and the guard cannot drift apart.
// H34 (round-2): English verbs/nouns are word-bounded — before this,
// "already" matched via "read", "mistake" via "make", "listen" via
// "list", and plain explanations were routed to the full agent loop.
// Bengali stays substring: JS \b is ASCII-only and never matches around
// Bengali letters.
export const TASK_VERBS =
  /(\b(build|make|create|fix|repair|debug|deploy|publish|search|find|look\s*up|write|edit|change|update|add|remove|delete|open|show|list|read|run|test|check|convert|clone|import|export|push|install|upload|download|generate|design|improve|refactor|move|rename|copy|count|compare|analyse|analyze|plan|review|website|web\s*site|web\s*app|app|page|landing|shop|store|dashboard|portfolio|game|code|coding|html|css|javascript|typescript|react|component|function|api|database|firebase|button|form|layout|repo|github|preview|responsive|pwa)\b|বানাও|বানান|তৈরি\s*করো|তৈরি\s*কর|ঠিক\s*করো|ঠিক\s*কর|খুঁজে|খোঁজো|দেখাও|দেখান|তালিকা|খোলো|খুলো|চালাও|চালু|ডিপ্লয়|আপলোড|ডাউনলোড|যোগ\s*করো|মুছে|সরাও|পরিবর্তন|লিখো|এডিট|সাইট|অ্যাপ|কোড|ওয়েবসাইট|দোকান|গেম|ড্যাশবোর্ড)/i;

// A20-M22: the prose-write exemption, shared with the plan-first guard
// (apiOrchestrator isActionOrBuildPrompt imports isProseWritePrompt
// from here, so the gate and the guard cannot drift apart again).
// Pure prose turns are not implementation turns — "write a poem /
// story / email / letter / essay" needs no plan, no team and no
// frontend-design gate, even though TASK_VERBS contains "write". The
// exemption only applies when the turn names no workspace/code
// artifact (file/site/code/page/app/...) — "write a blog post and
// publish it on my site" is still a build turn.
const PROSE_WRITE_RE =
  /\bwrite\b[^.?!]{0,80}?\b(a\s+|an\s+|the\s+)?(poem|poetry|story|email|letter|essay|note|message|blog\s+post|article|speech|song|lyrics)\b/i;
const WORKSPACE_ARTIFACT_RE =
  /\b(file|files|site|website|web\s*site|web\s*app|app|page|code|component|repo|project|shop|store|dashboard|landing|game|database|api|endpoint|button|form|layout|html|css|javascript|typescript|react|firebase|github|preview|pwa|script|function|folder|branch|package)\b|বানাও|বানান|তৈরি\s*করো|তৈরি\s*কর|ঠিক\s*করো|ঠিক\s*কর|পরিবর্তন|লিখো|এডিট|সাইট|অ্যাপ|কোড|ওয়েবসাইট|দোকান|গেম|ড্যাশবোর্ড/i;

/** Shared prose-write exemption (A20-M22): true when the prompt asks
 * to write prose (poem/story/email/...) without naming a workspace
 * artifact. Used by isActionOrBuildPrompt and classifyIntentLocal. */
export function isProseWritePrompt(promptText: string): boolean {
  const text = promptText || '';
  return PROSE_WRITE_RE.test(text) && !WORKSPACE_ARTIFACT_RE.test(text);
}
// "how does X work" — used to hit TASK_VERBS ("explain") and go to the full
// 16-round tool loop on Hydrogen. They now get one direct cheap-model answer
// like the casual path. The boundary is sharp: a build/change verb, or a
// request about the user's own code/files, keeps the message a task.
// Nouns alone do NOT keep it a task — "explain what a database is" names a
// topic, not work to do.
const EXPLAIN_RE =
  /(^|\b)(explain(?:ed|ing|s)?|define|meaning of|what is|what are|what does|what do|what happens|how does|how do|how is|how are|tell me about|describe|what'?s the difference|difference between)\b/i;

// Bengali explain phrases: NO \b boundaries — JS \b is ASCII-only, so it
// never matches around Bengali letters and would silently miss these.
const EXPLAIN_BN_RE =
  /(ব্যাখ্যা|বুঝিয়ে|বুঝিয়ে|কীভাবে কাজ করে|কিভাবে কাজ করে|কী জিনিস|কি জিনিস)/;

// R1 F-01 (HIGH): the old BUILD_CHANGE_RE repeated the H34
// unbounded-verb bug — "explain what a list/test is" routed to the
// full 16-round agent loop (proven live), and "account"/"credit"/
// "research"/"already" lost the free local casual answer to a
// substring match. Two fixes, mirroring TASK_VERBS: (1) English verbs
// are \b word-bounded, Bengali stays substring (JS \b is ASCII-only);
// (2) the gate lists ONLY true build/change verbs — the agent's
// workspace actions. Pure-topic / general-knowledge verbs (search,
// find, look up, open, show, list, read, count, compare, run, test,
// design) are NOT in this list: in an explain question they are the
// TOPIC ("explain what a list/test/design is", "explain how to read a
// book"), not work to do, so they must not block the casual
// short-circuit. A bare "design a logo for me" (no explain) still
// reaches TASK_VERBS and stays a task; "explain how to test my code"
// still stays a task via OWN_CODE_RE.
// R2 F-03: the verb list itself is gone — a bare kept verb ("copy" /
// "move" / "update" / "add" / "build") is ALSO a topic noun, so the
// list cannot distinguish "explain what X is" from "do X". The
// English verb + work-object shape now lives in
// EXPLAIN_WORK_OBJECT_RE below and the Bengali imperatives in
// BUILD_CHANGE_BN_RE; the explain short-circuit consults those
// instead of a bare verb list.

// Asking about the user's own code/files ("explain this code", "explain my
// file") stays a task; asking what a thing is ("explain what a function
// is") does not — "a function" is a topic, not their code.
const OWN_CODE_RE = /\b(this|my|that|the)\s+(code|file|script|function|component|repo)\b/i;

// R2 F-03: in an explain question a BUILD_CHANGE verb is usually the
// TOPIC ("explain what a copy / move / update / add / build is"), not
// work — the R1 fix dropped the pure-topic verbs, but the kept verbs
// are ordinary nouns too, so any of them still burned the full
// 16-round loop (proven live). The explain short-circuit therefore no
// longer lets a bare BUILD_CHANGE match block casual: it blocks only
// when the verb acts on the user's own code (OWN_CODE_RE), on a
// concrete work object ("explain how to build a website", "explain
// how to copy a file" — the verb + article + object shape), or is a
// Bengali imperative (the Bengali verbs in BUILD_CHANGE_BN_RE are
// imperative forms, so a match there still means work). A bare topic
// noun ("what a copy is", "the difference between copy and move",
// "what does copy mean") returns casual.
// R3 M2: the work object need not sit next to the verb — "write a
// React component", "build a beautiful website", "write a simple
// function" all name a real work object behind 1–2 adjectives, so up
// to 2 modifier words may intervene between the article and the
// object. "homepage" joins the object list ("update the homepage").
// The object must still be a work object, so a bare topic noun
// ("explain what a copy is") stays casual.
const EXPLAIN_WORK_OBJECT_RE =
  /\b(build|make|create|fix|repair|debug|deploy|publish|write|edit|change|update|add|remove|delete|generate|improve|refactor|move|rename|copy|convert|clone|import|export|push|install|upload|download|implement|modify|upgrade|compile)\b\s+(a\s+|an\s+|the\s+|my\s+|this\s+|that\s+|these\s+|those\s+)?(?:\w+\s+){0,2}?(website|web\s*site|web\s*app|app|page|site|code|file|script|function|component|repo|project|feature|bug|shop|store|dashboard|landing|game|database|api|endpoint|button|form|layout|post|blog|image|folder|branch|package|library|server|domain|menu|section|header|footer|cart|checkout|theme|style|css|html|design|colour|color|text|content|homepage|it)s?\b/i;
// R3 F-03: the work object need not sit next to the verb — "change the
// colour of my site" names the object (colour) and the site only in a
// trailing "of my site" tail, and "build it" uses a pronoun object.
// This tail shape still requires a build/change verb AND a site/page
// object after a preposition, so a bare topic noun ("what a copy is",
// "the difference between copy and move") stays casual — copy/move
// are not in this verb list.
const EXPLAIN_WORK_OBJECT_TAIL_RE =
  /\b(build|make|create|fix|repair|change|update|edit|improve|modify|upgrade)\b[^.?!]{0,50}?\b(of|for|on)\s+(my\s+|the\s+|this\s+)?(site|page|app|website|web\s*site|design|colour|color)\b/i;
// A20-M22: Bengali work-object shape for "how to build/make a site",
// mirroring EXPLAIN_WORK_OBJECT_RE. Bengali word order varies — the
// object can sit before the verb ("কিভাবে সাইট বানাতে হয়") or after
// it ("কিভাবে বানাতে হয় সাইট") — so both orders match. Without this,
// the same question built a site in English but got a one-shot text
// answer in Bengali ("বানাতে" is not in BUILD_CHANGE_BN_RE).
const EXPLAIN_WORK_OBJECT_BN_RE =
  /(কিভাবে|কীভাবে|কেমন করে|কী করে|কি করে)[^.?!]{0,80}?(বানাতে|বানানো|তৈরি করতে|তৈরি করা|বানাবো|তৈরি করবো)[^.?!]{0,40}?(সাইট|ওয়েবসাইট|অ্যাপ|পেজ|ওয়েব অ্যাপ)|(কিভাবে|কীভাবে|কেমন করে|কী করে|কি করে)[^.?!]{0,80}?(সাইট|ওয়েবসাইট|অ্যাপ|পেজ|ওয়েব অ্যাপ)[^.?!]{0,40}?(বানাতে|বানানো|তৈরি করতে|তৈরি করা|বানাবো|তৈরি করবো)/;
// ambiguous (a request to build something, or a topic question) —
// route it to the fast-model classifier instead of the casual
// one-shot answer. Topic nouns ("explain what a build is") do not
// match: they have no "how to" + verb shape.
const EXPLAIN_BARE_BUILD_RE = /\bhow to\s+(build|make|create)\s*[?.!]*$/i;
const BUILD_CHANGE_BN_RE =
  /(বানাও|বানান|তৈরি\s*করো|তৈরি\s*কর|ঠিক\s*করো|ঠিক\s*কর|খুঁজে|খোঁজো|দেখাও|দেখান|তালিকা|খোলো|খুলো|চালাও|চালু|ডিপ্লয়|আপলোড|ডাউনলোড|যোগ\s*করো|মুছে|সরাও|পরিবর্তন|লিখো|এডিট)/;

const GREETING_RE =
  /^(hi+|hello+|hey+|helo+|yo+|hola|salam|assalamu\s*alaikum|nomoshkar|namaste|good\s*(morning|afternoon|evening|night)|thanks?|thank\s*you|thx|ok|okay|bye|goodbye|হাই|হ্যালো|হেলো|সালাম|আসসালামু\s*আলাইকুম|নমস্কার|কেমন\s*আছো|কেমন\s*আছেন|কি\s*খবর|কী\s*খবর|ভালো\s*আছো|ধন্যবাদ|শুভ\s*(সকাল|দুপুর|সন্ধ্যা|রাত্রি)|ঠিক\s*আছে|ওকে)$/i;

const CASUAL_QUESTION_RE =
  /^(who are you|what can you do|how are you|what is your name|what'?s up|তুমি কে|আপনি কে|কি করতে পারো|কী করতে পারো|তুমি কি পারো|পরিচয় দাও|তুমি কেমন আছো)/i;

const CONFIRM_RE = /^(yes|yeah|yep|sure|go ahead|continue|proceed|resume|retry|try again|finish it|do it|ok|okay|হ্যাঁ|হ্যা|হুম|ঠিক আছে|এগিয়ে যাও|করো|চালিয়ে যাও|আবার চেষ্টা করো|পরের ধাপ করো|বাকি কাজ করো|বাকিগুলো করো|হ্যাঁ করো)[!?.।\s]*$/i;

// M2 (slice 11): the old bare-slash alternative `[/\\][\w.-]+` matched
// any "/" followed by word characters — "and/or", "yes/no", "50/50",
// "12/25", "A/B testing" all routed to the full agent loop as file
// paths. A slash now counts only as a real path: two or more
// slash-separated segments ("src/components/Button", "/usr/local/bin",
// "C:\Users\me\doc.txt") or a bare domain with a path
// ("example.com/page"). Single-slash casual phrasing no longer matches;
// single-segment files ("src/index.ts") are already caught by the
// filename-extension alternative.
// R2-P1-S11-M3: two alternatives still matched purely numeric segments
// — "12/25/2026" via the path alternative, "3.14/2" via the dotted
// domain alternative. Both now require at least one letter in the
// slash run (lookahead): a real path/domain segment almost always
// contains a letter, while dates and decimal divisions are all
// digits/dots. Exported so the orchestrator's cheap pre-check
// (isCasualOrConversationalOnly) shares it instead of drifting.
// R2-P2-S11-M3: the bare path alternative matched any two slash-joined
// letter segments wherever they sat, so slash-separated word lists
// ("what does yes/no/maybe mean?", "what is TCP/IP/UDP?") routed to
// the agent loop. A slash run now looks like a path in context: a
// leading-slash absolute path not glued to a word ("/usr/local/bin"),
// a ./ ../ relative path, a drive-letter path, or a relative path
// whose first segment is a known top-level directory
// ("src/components/Button"). A generic bare "foo/bar/baz" is
// ambiguous and falls to the fast-model classifier instead; task
// verbs in the sentence still route real work to the loop.
// R2-P3-S11-M4: two alternatives still matched casual phrasing.
// (1) The dotted alternative could not tell "Node.js/React" (two
// product names) from "example.com/page" (domain + path), and the
// filename alternative matched "Node.js" itself. The dotted form
// now needs a TLD-like final label or a deeper path (2+ segments
// after the slash), and known "<Name>.js" product names are not
// filenames. (2) The known-dir alternative matched slash lists
// whose first word happens to be a listed dir ("home/about/contact",
// "pages/home/about", "build/dist/assets"). A known-dir match whose
// segments are ALL generic page/dir words is a word list, not path
// evidence — hasUrlOrCodeSignal() below is the decision function;
// URL_OR_CODE_RE stays exported as the raw pattern for compatibility,
// but callers must use the helper so the generic-list filter applies.
const URL_OR_CODE_STRONG_RE = /https?:\/\/|```|(?<![\w-])(?!(?:node|vue|next|nuxt|express|react|angular|ember|meteor|gatsby|svelte|deno|three|chart|moment|lodash|d3)\.js\b)[a-z0-9_-]+\.(tsx?|jsx?|html|css|json|py|md)\b|\b(?=[\w.-]*[A-Za-z])[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|io|dev|app|co|me|info|xyz|site|online|store|tech|ai|bd|in|uk|us|edu|gov|blog|shop|pro|live|world|today|page|website|host|cloud|digital|agency|company|business|solutions|services|network|systems|group|global|one|top|club|fun|life|work|design|studio|media|news|tv|fm|gg|sh|to|ly|gl|be|cc|ws|mobi|name|asia|eu|de|fr|jp|cn|au|ca|br|ru|it|nl|es|se|no|fi|dk|pl|kr|sg|hk|my|id|th|vn|ph|pk|np|lk|mm|kh)\b[/\\][\w./-]*|\b(?=[\w.-]*[A-Za-z])[\w-]+(?:\.[\w-]+)+[/\\][\w.-]+[/\\][\w./-]*|(?<![\w.-])(?:[/\\][\w.-]+){2,}|\b[A-Za-z]:(?:\\[\w.-]+){2,}|(?<![\w.-])\.{1,2}(?:[/\\][\w.-]+)+/i;
const KNOWN_DIR_PATH_RE = /\b(?:src|server|projects|public|scripts|docs|components|pages|app|lib|utils|home|usr|etc|var|tmp|Users|Documents|Desktop|workspace|node_modules|dist|build|assets|images|styles|tests|__tests__)(?:[/\\][\w.-]+){2,}/gi;
export const URL_OR_CODE_RE = new RegExp(`${URL_OR_CODE_STRONG_RE.source}|${KNOWN_DIR_PATH_RE.source}`, 'i');
// Generic page/dir words: a slash run made only of these
// ("home/about/contact") is a menu/word list, not a file path.
const GENERIC_PATH_SEGMENTS = new Set([
  'src', 'server', 'projects', 'project', 'public', 'scripts', 'script', 'docs', 'doc',
  'components', 'component', 'pages', 'page', 'app', 'lib', 'utils', 'util', 'home',
  'usr', 'etc', 'var', 'tmp', 'users', 'documents', 'desktop', 'workspace',
  'node_modules', 'dist', 'build', 'assets', 'asset', 'images', 'image', 'styles',
  'style', 'tests', 'test', '__tests__', 'about', 'contact', 'blog', 'shop', 'store',
  'products', 'product', 'services', 'service', 'gallery', 'team', 'faq', 'login',
  'signup', 'profile', 'settings', 'dashboard', 'admin', 'index', 'main', 'static',
  'header', 'footer', 'menu', 'section', 'client', 'data', 'files', 'file',
]);

/** True when the prompt carries a URL / code / file-path signal that
 * must route to the agent loop. Shared by classifyIntentLocal and
 * the orchestrator's casual pre-check so the slash rules cannot
 * drift apart. */
export function hasUrlOrCodeSignal(prompt: string): boolean {
  const text = prompt || '';
  if (URL_OR_CODE_STRONG_RE.test(text)) return true;
  for (const match of text.matchAll(KNOWN_DIR_PATH_RE)) {
    const segments = match[0].split(/[/\\]/).filter(Boolean);
    if (segments.some((s) => !GENERIC_PATH_SEGMENTS.has(s.toLowerCase()))) return true;
  }
  return false;
}

export type HistoryTurn = { role?: string; parts?: Array<{ text?: string } | string>; text?: string; content?: string };

function historyText(h: HistoryTurn[]): string {
  return h
    .map((m) => {
      if (typeof m.text === 'string') return m.text;
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.parts)) {
        return m.parts.map((p) => (typeof p === 'string' ? p : p.text || '')).join('\n');
      }
      return '';
    })
    .join('\n');
}

function historyHasToolActivity(h: HistoryTurn[]): boolean {
  const t = historyText(h);
  // Tool calls, file writes, or the agent asking a question / proposing a plan.
  return /tool_call|write_to_file|replace_file_content|\[TOOL EXECUTION RESULTS\]|ask_question|plan[:-]|tasks\.md|Remaining tasks|ধাপ|পরিকল্পনা/i.test(t);
}

/** Real turn state the text history cannot see (A20-M23): whether the
 * session's last turn called any tool, or a question asked via the
 * ask_question tool is still waiting for an answer. The orchestrator
 * passes it; tests pass it directly. */
export interface MidTaskState {
  calledAnyTool?: boolean;
  hasPendingQuestion?: boolean;
  hasIncompleteCheckpoint?: boolean;
}

/** H33 (round-2): a short confirmation ("ok" / "ঠিক আছে" / "yes") in a
 * session that is mid-task — tool activity in the history, or the agent's
 * last turn ending in a question — continues the build instead of being
 * answered as casual chat. Shared by classifyIntentLocal and the
 * orchestrator's casual pre-check (which has no history of its own).
 * A20-M23: real turn state (state.calledAnyTool / state.hasPendingQuestion)
 * counts too — history text never contains a tool-asked question. */
export function isMidTaskConfirmation(prompt: string, history: HistoryTurn[], state?: MidTaskState): boolean {
  return CONFIRM_RE.test((prompt || '').trim()) && (state?.calledAnyTool === true || state?.hasPendingQuestion === true || state?.hasIncompleteCheckpoint === true || historyHasToolActivity(history) || historyEndsWithQuestion(history));
}

function historyEndsWithQuestion(h: HistoryTurn[]): boolean {
  const turns = h.filter((m) => historyText([m]).trim());
  if (!turns.length) return false;
  const last = historyText([turns[turns.length - 1]]);
  return /\?\s*$|কি\?\s*$|কী\?\s*$|চান\?\s*$|করব\?\s*$/.test(last.trim()) || /ask_question/i.test(last);
}

// Time-sensitive questions — prices, news, weather, "latest", "today"
// (English + Bengali). A direct cheap-model answer would be stale
// knowledge with no sources, so these must reach the agent loop where
// the model can call web_search. Checked BEFORE the explain-questions
// rule (so "what is the gold price today?" is a task, not casual);
// greetings are excluded so "আজ কেমন আছো?" stays casual.
// A20 M51: the old CURRENT_RE fired on bare topic words (news/weather/
// price) with no time qualifier, so pure explanations ("what does
// price mean", "explain what news is", "what is weather") were sent to
// the full agent loop + a web search for a definition. The regex is
// now split: TIME words alone route to task; TOPIC words route to task
// only with a time word or a concrete subject present (see
// isCurrentQuestion). A20 M55 adds tomorrow|yesterday|live|score|
// update|results|stock and আগামীকাল|গতকাল|লাইভ|আপডেট|ফলাফল|স্কোর.
// A20 L54: Bengali words are matched as WHOLE TOKENS (split on
// non-Bengali letters), never as bare substrings — "আজব" is not "আজ",
// "বাদাম" is not "দাম", "এখনও" is not "এখন", "খবরদার" is not "খবর".
const CURRENT_TIME_EN_RE =
  /\b(today|now|latest|current|tonight|tomorrow|yesterday|update|updates|updated|this week|this month)\b/i;
// M3 (slice 11): bare `live` was a time word here, but it is also a
// verb — "where do you live?" / "I live in Dhaka" routed to the agent
// loop as time-sensitive. `live` is a recency signal only next to a
// live-content noun ("live score / update / news / stream", "going
// live", or the noun-then-live shape "is the match live?"). Bare
// `live` no longer fires; the collocation below replaces it.
const LIVE_RECENCY_RE =
  /\blive\s+(score|scores|update|updates|news|weather|price|prices|result|results|stock|stocks|stream|coverage|feed|broadcast|blog|match|game)\b|\bgoing\s+live\b|\b(score|scores|match|game|stream|news|weather|price|prices|result|results|stock|stocks|update|updates)\b[^.?!]{0,30}?\blive\b/i;
const CURRENT_TIME_BN = new Set([
  'আজ', 'আজকের', 'এখন', 'এখনকার', 'সর্বশেষ', 'বর্তমান', 'আগামীকাল', 'আগামীকালের', 'গতকাল', 'গতকালের', 'লাইভ', 'আপডেট',
]);
const CURRENT_TOPIC_EN_RE =
  /\b(breaking|news|weather|price|prices|score|scores|result|results|stock|stocks)\b/i;
// R3 M1: a pure-definition shape — "explain what an update is",
// "what is an update", "what does update mean". The time word in
// such a question is the TOPIC noun, not a recency signal, so a bare
// `update` must not fire isCurrentQuestion on it. The "what is"
// shape excludes a following latest/current/newest ("what is the
// latest update" is genuinely time-sensitive and still fires via the
// `latest` time word, checked before this carve-out).
const PURE_DEFINITION_RE =
  /\b(explain|define)\b[^.?!]{0,60}?\b(is|are|mean|means|meaning|definition)\b/i;
const WHAT_IS_DEFINITION_RE =
  /\bwhat\s+(is|are)\s+(?!the\s+(latest|current|newest)\b)(a|an|the)?\s*\w+/i;
const WHAT_DOES_MEAN_RE = /\bwhat\s+does\b[^.?!]{0,40}?\b(mean|means)\b/i;
function isPureDefinitionQuestion(prompt: string): boolean {
  return PURE_DEFINITION_RE.test(prompt) || WHAT_IS_DEFINITION_RE.test(prompt) || WHAT_DOES_MEAN_RE.test(prompt);
}
// R4 M2: the Bengali mirror of the English pure-definition carve-out
// (R3 M1) — "X মানে কি", "X কি / X কী", "X এর মানে কি", "X বলতে কি
// বোঝায়", "X কি জিনিস". The আপডেট token in such a question is the
// TOPIC noun, not a recency signal. No \b — JS \b is ASCII-only and
// never matches around Bengali letters (same reason EXPLAIN_BN_RE
// avoids it). Two shapes are deliberately narrow:
// - "মানে কি" / "অর্থ কি" match anywhere: asking what something
//   means is a definition question wherever it sits.
// - "আপডেট কি" is anchored at the END: কি is also the yes/no
//   question particle, so "আপডেট কি এসেছে" (has the update arrived —
//   কি followed by a verb) is a live question and stays a task,
//   while কি-final "আপডেট কি" asks what an update is. The same
//   end-anchor keeps "আমাকে আপডেট দেবে কি" (will you give me an
//   update — verb before কি) a task.
// - R5 L2: the end-anchor allows an optional trailing REQUEST tail
//   (বলতে পারো/বলো/বলুন/বলবেন/বোঝাও) — "আপডেট কি বলতে পারো" (can
//   you tell me what an update is) is a definition phrased as a
//   request, not a live question. A কি + verb tail (এসেছে, দেবে)
//   is NOT in the tail set, so those stay tasks.
const PURE_DEFINITION_BN_RE =
  /(মানে|অর্থ)\s*(কি|কী)(?:\s|$|[?।!])|(বলতে)\s*(কি|কী)\s*(বোঝা[য়য]|বুঝা[য়য])|আপডেট(ের)?\s*(কি|কী)(?:\s*(?:বলতে পারো|বলো|বলুন|বলবেন|বোঝাও))?\s*[?।!]*$|(কি|কী)\s*(জিনিস)(?:\s|$|[?।!])/;
export function isPureDefinitionQuestionBn(prompt: string): boolean {
  return PURE_DEFINITION_BN_RE.test(prompt);
}
// R4 L1: an explanation INTRODUCED by explain/define/what-is/what-does/
// tell-me-about/describe/difference/what-happens — NOT a bare "how do /
// how does" how-to. "how do I update my phone software" is rightly a
// task (a direct action request, and "update" there is the verb, not
// the topic), while "explain how to update a recipe" asks for an
// explanation whose topic happens to be "update". The work-object
// guards mirror the STEP 7 explain short-circuit in
// classifyIntentLocal, so "explain how to update the homepage" still
// routes to task.
const EXPLAIN_INTRO_RE =
  /(^|\b)(explain|define|what is|what are|what does|what do|what happens|tell me about|describe|what'?s the difference|difference between)\b/i;
function isExplainWithoutWorkObject(prompt: string): boolean {
  return (
    (EXPLAIN_INTRO_RE.test(prompt) || EXPLAIN_BN_RE.test(prompt)) &&
    !OWN_CODE_RE.test(prompt) &&
    !EXPLAIN_WORK_OBJECT_RE.test(prompt) &&
    !EXPLAIN_WORK_OBJECT_TAIL_RE.test(prompt) &&
    !EXPLAIN_WORK_OBJECT_BN_RE.test(prompt) &&
    !BUILD_CHANGE_BN_RE.test(prompt)
  );
}
const CURRENT_TOPIC_BN = new Set(['খবর', 'দাম', 'আবহাওয়া', 'ফলাফল', 'স্কোর']);
// Words that mark a topic question as a pure explanation, not a subject.
const CURRENT_EXPLAIN_WORDS = new Set([
  'mean', 'means', 'meaning', 'define', 'definition', 'explain', 'explains',
  'is', 'are', 'was', 'were', 'what', 'does', 'do', 'did', 'the', 'a', 'an', 'of', 'about',
]);

/** Bengali tokens of a prompt (split on non-Bengali letters). */
function bengaliTokens(text: string): string[] {
  return (text || '').split(/[^\u0980-\u09FF]+/).filter(Boolean);
}

// R2-P2-S11-L5: a pure definition OF a time word ("what does today
// mean?", "explain what latest means", "আজ মানে কি") names the time
// word as the TOPIC, not a recency signal — the update/আপডেট
// carve-outs below never covered the other time words. Narrow shapes
// only: the time word must sit in the definition slot, so "explain
// what is happening today" and "what is the latest update" stay
// time-sensitive. The Bengali shape is the strong মানে/অর্থ/বলতে…
// বোঝায়/কি জিনিস form — NOT the আপডেট-anchored branch, so
// "আজকের আপডেট কি" stays a task.
const TIME_WORD_DEFINITION_RE =
  /\bwhat does (?:today|now|latest|current|tonight|tomorrow|yesterday) mean\b|\b(?:explain|define)\b[^.?!]{0,40}?\b(?:today|now|latest|current|tonight|tomorrow|yesterday)\b[^.?!]{0,20}?\b(?:mean|means|meaning|definition)\b|\bwhat (?:is|are) (?:a |an |the )?(?:today|now|latest|current|tonight|tomorrow|yesterday|this week|this month)\s*[?.!]*$|\b(?:today|latest|current|tonight|tomorrow|yesterday)\s+(?:mean|means|meaning|definition)\b|^\s*(?:define|meaning of|definition of)\s+(?:today|now|latest|current|tonight|tomorrow|yesterday)\b/i;
const PURE_DEFINITION_BN_STRONG_RE =
  /(মানে|অর্থ)\s*(কি|কী)(?:\s|$|[?।!])|(বলতে)\s*(কি|কী)\s*(বোঝা[য়য]|বুঝা[য়য])|(কি|কী)\s*(জিনিস)(?:\s|$|[?।!])/;

/**
 * True when the prompt is a time-sensitive question that needs the
 * agent loop (and web_search). Time words alone suffice; a topic word
 * needs a time word or a concrete subject — "what is weather" and
 * "what does price mean" name no subject, so they stay explanations
 * for the STEP 7 cheap direct answer.
 */
export function isCurrentQuestion(prompt: string): boolean {
  const bn = bengaliTokens(prompt);
  // R2-P3-S11-L5: the definition carve-out was an unconditional
  // early return — a compound prompt with a genuine current part
  // ("what does today mean and what is the gold price today?",
  // "আজকের খবর বলো, দাম মানে কি") was classified not-current and
  // answered stale. The carve-out now covers only its own clause:
  // split on clause separators, skip definition clauses, and let
  // any remaining clause decide on its own signals.
  if (TIME_WORD_DEFINITION_RE.test(prompt) || PURE_DEFINITION_BN_STRONG_RE.test(prompt)) {
    const clauses = prompt.split(/\band\b|\bthen\b|[,;।]|\sআর\s/i).map((c) => c.trim()).filter(Boolean);
    if (clauses.length > 1) {
      return clauses.some(
        (c) => !TIME_WORD_DEFINITION_RE.test(c) && !PURE_DEFINITION_BN_STRONG_RE.test(c) && isCurrentQuestion(c),
      );
    }
    return false;
  }
  const hasOtherTimeWord = /\b(today|now|latest|current|tonight|tomorrow|yesterday|this week|this month)\b/i.test(prompt);
  if (hasOtherTimeWord) return true;
  // M3 (slice 11): `live` as a recency signal only in the collocation
  // above — "live score" stays time-sensitive, "where do you live?"
  // does not.
  if (LIVE_RECENCY_RE.test(prompt)) return true;
  // R4 M2: Bengali time tokens — but a bare আপডেট in a Bengali
  // pure-definition question ("আপডেট মানে কি", "আপডেট কি") is the
  // TOPIC, not a recency signal, mirroring the English R3 M1
  // carve-out below. Any OTHER Bengali time word (আজকের/সর্বশেষ/
  // এখন/…) still fires first, so "আজকের আপডেট কি" stays a task.
  const bnTimeTokens = bn.filter((t) => CURRENT_TIME_BN.has(t));
  if (bnTimeTokens.some((t) => t !== 'আপডেট')) return true;
  if (bnTimeTokens.length > 0 && !isPureDefinitionQuestionBn(prompt)) return true;
  if (CURRENT_TIME_EN_RE.test(prompt)) {
    // R3 M1: bare `update`/`updates`/`updated` is also a topic noun.
    // When it is the ONLY time word and the prompt is a pure-definition
    // question ("explain what an update is"), it must not route to the
    // agent loop — fall through to the topic-word check below, which
    // returns false (no topic word names a subject). Any other time
    // word (latest/today/…) fires first, so "what is the latest update"
    // stays a task, as does a non-definition update question.
    // R4 L1: the same fall-through applies to a non-definition
    // EXPLANATION whose only time word is bare `update` ("explain how
    // to update a recipe", "what happens when I update Windows") —
    // the update is the topic, not a recency signal. A bare how-to
    // ("how do I update my phone software") is NOT an explanation
    // intro, and a work object ("explain how to update the homepage")
    // still returns true via the guard inside
    // isExplainWithoutWorkObject.
    const onlyUpdate = /\b(update|updates|updated)\b/i.test(prompt);
    if (!onlyUpdate) return true;
    if (!isPureDefinitionQuestion(prompt) && !isExplainWithoutWorkObject(prompt)) return true;
  }
  // R5 M1: the Bengali pure-definition carve-out (R4 M2) was consulted
  // only in the time-token branch above — a definition question about
  // a TOPIC word ("দাম মানে কি", "খবর মানে কি") fell through to the
  // topic-word check, where মানে/অর্থ counted as a "concrete subject"
  // (CURRENT_EXPLAIN_WORDS is English-only) and fired as
  // time-sensitive. Consult it in the topic branch too: a Bengali
  // pure-definition question names no subject, whatever the topic word.
  if (isPureDefinitionQuestionBn(prompt)) return false;
  if (!CURRENT_TOPIC_EN_RE.test(prompt) && !bn.some((t) => CURRENT_TOPIC_BN.has(t))) return false;
  const topicWords = new Set([
    'breaking', 'news', 'weather', 'price', 'prices', 'score', 'scores',
    'result', 'results', 'stock', 'stocks', ...CURRENT_TOPIC_BN,
  ]);
  const words = (prompt || '').toLowerCase().split(/[\s,;:.!?()"'’।]+/).filter(Boolean);
  return words.some((w) => w.length >= 3 && !CURRENT_EXPLAIN_WORDS.has(w) && !topicWords.has(w));
}

/** Local-only classification. No model call, no network. */
export function classifyIntentLocal(prompt: string, history: HistoryTurn[] = [], state?: MidTaskState): Intent {
  const trimmed = (prompt || '').trim();
  if (!trimmed) return 'unclear';
  // Never casual: URLs, code fences, file paths, or a task verb anywhere.
  if (hasUrlOrCodeSignal(trimmed)) return 'task';
  // Time-sensitive questions go to the agent loop so web_search can run —
  // a casual direct answer would be stale knowledge with no sources.
  // Greetings that merely contain a time word ("আজ কেমন আছো?") are
  // excluded — GREETING_RE is whole-string anchored, so it cannot see
  // the greeting phrase inside a longer string.
  const cleanEarly = trimmed.toLowerCase().replace(/[!?.।,~`'"]+/g, '').trim();
  // A20 M52: the greeting exclusion was Bengali-only — English
  // greetings containing "today" ("how are you today?", "what's up
  // today?") routed to the full agent loop. The CASUAL_QUESTION_RE
  // phrases ("how are you", "what's up", …) now count as greetings too.
  const isGreetingPhrase = GREETING_RE.test(cleanEarly) || CASUAL_QUESTION_RE.test(cleanEarly) || /(কেমন\s*আছো|কেমন\s*আছেন|কি\s*খবর|কী\s*খবর)/.test(cleanEarly);
  if (isCurrentQuestion(trimmed) && !isGreetingPhrase) return 'task';
  // STEP 7 (P1/F4): pure explanation questions get one direct cheap-model
  // answer (casual path) — no tools, no agent loop. Checked BEFORE the
  // task-verb test, but only when the question is not about the user's
  // own code/files and no build/change verb acts on a work object, so
  // "explain how to build a website" / "explain and fix this code"
  // still stay tasks. R2 F-03: a bare BUILD_CHANGE verb no longer
  // blocks casual — it is the topic ("explain what a copy is"), not
  // work (see EXPLAIN_WORK_OBJECT_RE). R4 M2: a Bengali pure-definition
  // shape ("আপডেট মানে কি", "আপডেট কি") is an explanation too — the
  // same guards apply, so it reaches casual instead of 'unclear'.
  if ((EXPLAIN_RE.test(trimmed) || EXPLAIN_BN_RE.test(trimmed) || isPureDefinitionQuestionBn(trimmed)) && !OWN_CODE_RE.test(trimmed) && !EXPLAIN_WORK_OBJECT_RE.test(trimmed) && !EXPLAIN_WORK_OBJECT_TAIL_RE.test(trimmed) && !EXPLAIN_WORK_OBJECT_BN_RE.test(trimmed) && !BUILD_CHANGE_BN_RE.test(trimmed)) {
    // R3 F-03: bare "explain how to build" (no object) is ambiguous,
    // not casual — let the fast-model classifier decide.
    if (EXPLAIN_BARE_BUILD_RE.test(trimmed)) return 'unclear';
    return 'casual';
  }
  // A20-M22: pure prose writing is casual, not a 16-round agent loop —
  // the same exemption isActionOrBuildPrompt applies (shared, not copied).
  if (isProseWritePrompt(trimmed)) return 'casual';
  if (TASK_VERBS.test(trimmed)) return 'task';

  // H33 (round-2): "ok" / "ঠিক আছে" / "ওকে" mid-build was answered as
  // casual — GREETING_RE contains those words and was checked first, so
  // the confirmation never reached the CONFIRM_RE branch below. A
  // confirmation in a mid-task session continues the build.
  if (isMidTaskConfirmation(trimmed, history, state)) return 'task';

  const clean = trimmed.toLowerCase().replace(/[!?.।,~`'"]+/g, '').trim();
  if (GREETING_RE.test(clean)) return 'casual';
  // Combined greeting, e.g. "আসসালামু আলাইকুম, কেমন আছো?" — a greeting
  // followed by another greeting / casual question. Split on commas first
  // (before the punctuation strip above removes them).
  const segments = trimmed.split(/[,،;]+/).map((s) => s.toLowerCase().replace(/[!?.।~`'"]+/g, '').trim()).filter(Boolean);
  if (segments.length > 1 && segments.every((seg) => GREETING_RE.test(seg) || CASUAL_QUESTION_RE.test(seg))) return 'casual';
  const wordCount = clean.split(/\s+/).filter(Boolean).length;
  if (wordCount <= 8 && CASUAL_QUESTION_RE.test(clean)) return 'casual';

  // Short confirmations continue the build when the session is mid-task.
  if (CONFIRM_RE.test(trimmed) && (state?.calledAnyTool === true || state?.hasPendingQuestion === true || state?.hasIncompleteCheckpoint === true || historyHasToolActivity(history) || historyEndsWithQuestion(history))) {
    return 'task';
  }
  if (CONFIRM_RE.test(trimmed)) return 'unclear';

  // Short messages with no task verb and no greeting pattern are ambiguous.
  if (wordCount <= 3) return 'unclear';
  // Longer messages without any task verb are usually questions/explanations.
  if (wordCount > 3 && /^(what|why|how|when|where|is|are|can|could|should|do|does|কি|কী|কেন|কীভাবে|কখন|কোথায়|কোন)/i.test(clean)) {
    return 'casual';
  }
  return 'unclear';
}

/** Decision-1 fast path for the binary chat-vs-build classification.
 * Runs BEFORE the cheap-model classifier inside classifyWithFastModel.
 * One forward pass, zero output tokens, ~150-250 ms — cheaper than the
 * ~10-token chat completion it replaces when it answers confidently.
 *
 * TOTAL fallback: returns null on ANY failure — no key, HTTP error
 * (404/429/...), timeout, malformed answer, or a low-confidence answer
 * (below DECISION_MIN_CONFIDENCE: a wrong fast label is worse than one
 * cheap-model call). The caller then runs the existing classifier
 * unchanged, so behavior is exactly as before when Decision 1 is
 * unavailable. Kill-switch: GEMINI_DECISION_ENABLED=0 (or 'false').
 * Decision 1 is the ONLY decision routed through the Decisions API. */
export const DECISION_MIN_CONFIDENCE = 0.6;

export async function classifyWithDecision(prompt: string, ownerKey?: string, googleSub?: string | null): Promise<'casual' | 'task' | null> {
  if (process.env.GEMINI_DECISION_ENABLED === '0' || process.env.GEMINI_DECISION_ENABLED === 'false') return null;
  try {
    const { answers } = await decideWithGemini({
      input: prompt,
      questions: {
        intent: {
          type: 'choice',
          instructions: 'Is the user asking for work to be done (building, fixing, searching, files, code, deploy, or any tool use), or is this casual chat (a greeting, thanks, small talk, or a general question with no work requested)?',
          criteria: {
            casual: 'Greeting, thanks, small talk, or a general question with no work requested.',
            task: 'Needs building, fixing, searching, files, code, deploy, or a tool.',
          },
        },
      },
      timeoutMs: 10000,
      // R1 M2: the Decision call runs on the caller's own keys (+ shared
      // env keys) — the first pool key is no longer any pairing's key.
      ownerKey,
      googleSub,
    });
    const answer = answers.intent;
    if (answer.type !== 'choice') return null;
    if (typeof answer.confidence !== 'number' || answer.confidence < DECISION_MIN_CONFIDENCE) return null;
    const pick = topChoice(answer);
    if (pick === 'casual') return 'casual';
    if (pick === 'task') return 'task';
    return null;
  } catch (err) {
    // F12c: a coded pool/identity read failure is honest infrastructure
    // news, never a "no confident answer" — do not swallow it into null
    // (the caller would then run the chat classifier and swallow it
    // again as 'task').
    if (isKeyPoolReadFailed(err) || isGoogleIdentityReadError(err)) throw err;
    return null;
  }
}

/** One fast-model classification call (chat chain, ~10 tokens out). Only used
 * when the local check is unclear. Any failure -> 'task' (safe default: run
 * the loop rather than refuse a task) — EXCEPT a coded key-pool or Google
 * identity read failure (KEY_POOL_READ_FAILED / GOOGLE_IDENTITY_READ_FAILED,
 * F12c): that is honest infrastructure news, not a classification miss, so
 * it is rethrown and the turn surfaces it ("could not read your key pool")
 * instead of classifying as 'task' and failing later as "no API key". */
export async function classifyWithFastModel(prompt: string, ownerKey?: string, googleSub?: string | null): Promise<'casual' | 'task'> {
  // Decision-1 fast path first (see classifyWithDecision): on any failure
  // it returns null and the cheap-model classifier below runs exactly as
  // before — the Decision path can never change the outcome, only skip
  // the chat call when it answers confidently.
  const fast = await classifyWithDecision(prompt, ownerKey, googleSub);
  if (fast) return fast;
  try {
    const chain = chatChain();
    const { text } = await chatOnce({
      // B03-H3: server-internal sub-call (turn identity still wins).
      internal: true,
      system:
        'Classify the user message. Reply with exactly ONE word: CASUAL (greeting, thanks, small talk, a general question with no work requested) or TASK (anything that needs building, fixing, searching, files, code, deploy, or a tool). No other words.',
      user: prompt,
      chain,
      maxTokens: 10,
      timeoutMs: 15000,
      // R1 M2: same owner scoping as the Decision call above.
      ownerKey,
      // 2026-12-06: the router draws the caller's Firestore pool keys
      // only when the uid is threaded through; without it the pool is
      // invisible and the gate throws NO_PROVIDER_KEYS.
      googleSub: googleSub ?? undefined,
    });
    const first = (text || '').trim().toLowerCase();
    if (first.startsWith('casual')) return 'casual';
    if (first.startsWith('task')) return 'task';
    return 'task';
  } catch (err) {
    // F12c: a coded pool/identity read failure must NOT fall back to
    // 'task' — the turn would then fail later as "no API key" for a
    // pool that exists. Rethrow it; the turn's error path surfaces the
    // honest "could not read your key pool" message (apiOrchestrator's
    // outer catch sends the thrown message). Any other router error
    // still falls back to 'task' as before.
    if (isKeyPoolReadFailed(err) || isGoogleIdentityReadError(err)) throw err;
    return 'task';
  }
}

/** Full decision: local first, fast-model call only when unclear.
 * R2 N4: the ownerKey threads through to the Decision 1 call (and the
 * cheap-model fallback) — without it every unclear turn spent a
 * Decision call on the unfiltered pool's first key(s), which may
 * belong to another pairing (R1 M2 residual).
 * F12c: a coded key-pool / Google identity read failure thrown by the
 * fast-model classifier propagates out of here unchanged — callers
 * (the chat turn, the voice bridge) must let it reach the turn's
 * error path, never treat it as a classification. */
export async function decideIntent(prompt: string, history: HistoryTurn[] = [], state?: MidTaskState, ownerKey?: string, googleSub?: string | null): Promise<'casual' | 'task'> {
  const local = classifyIntentLocal(prompt, history, state);
  if (local !== 'unclear') return local;
  return classifyWithFastModel(prompt, ownerKey, googleSub);
}

/** Casual-turn rule appended after the persona base prompt: plain chat,
 * no tools, no code, no planning. The base prompt already carries the
 * identity line, language rule, and memory — this only adds the turn's
 * mode. Cheap model only (chatChain) — casual/chat never uses Hydrogen. */
const CASUAL_SUFFIX =
  'Answer the user directly and briefly in the language they wrote in (Bengali if they wrote in Bengali, otherwise English). Do not call tools, do not write code, do not plan — just answer the question or reply to the greeting.';

/** System prompt for the casual direct answer: one fast-model call, no tools.
 * Default snapshot (used when the persona cannot be loaded); prefer
 * getCasualSystem() for the live persona. */
export const CASUAL_SYSTEM = `${buildBasePrompt(defaultSnapshot())}\n\n${CASUAL_SUFFIX}`;

/** System prompt for the casual direct answer with the live persona
 * (data/persona.json, plus the Firestore identity doc when cloud is
 * enabled). The per-chat memory block for THIS conversation only is
 * appended to the per-request prompt — never to the static CASUAL_SYSTEM
 * const. Never throws — falls back to CASUAL_SYSTEM. */
export async function getCasualSystem(conversationId?: string, ownerKey = 'legacy'): Promise<string> {
  try {
    const snapshot = await loadPersona(ownerKey);
    const base = `${buildBasePrompt(snapshot)}\n\n${CASUAL_SUFFIX}`;
    if (!conversationId) return base;
    const block = buildPerChatMemoryBlock(await loadPerChatMemory(conversationId, ownerKey));
    return block ? `${base}\n\n${block}` : base;
  } catch {
    return CASUAL_SYSTEM;
  }
}

export type BuildStack = 'react' | 'html';

const EXPLICIT_HTML_ONLY_RE =
  /\b(vanilla\s+html|plain\s+html|single\s+html|static\s+html|no\s+react|without\s+react)\b|শুধু\s*(html|এইচটিএমএল)|এক\s*ফাইলে/i;

/**
 * Smart build-stack default (user order 2026-12-06: React + TypeScript +
 * Tailwind is the default for ALL site types):
 *  - Explicit plain/vanilla HTML requests -> 'html'.
 *  - Everything else (explicit React/TS/Tailwind requests, interactive apps,
 *    dashboards, shops, blogs, service-business and media sites, landing
 *    pages, portfolios) -> 'react' (Sandpack).
 * An existing session keeps its on-disk stack (diskStack wins in
 * apiOrchestrator) — this default only picks the stack for a new build.
 */
export function detectPreferredBuildStack(promptText: string): BuildStack {
  const text = (promptText || '').trim();
  if (!text) return 'html';
  if (EXPLICIT_HTML_ONLY_RE.test(text)) return 'html';
  return 'react';
}

