// Vision — build from image. The chat accepts an image upload (screenshot /
// design). A vision-capable FREE model describes the design, and the agent
// builds a site matching it.
//
// The model is Gemini (multimodal on the free tier): Hydrogen for the
// description (Tier 2 — description quality decides the build), via the
// planning chain, when the image feeds a BUILD turn. A casual turn that
// only asks about the image uses the cheap browser vision chain instead
// (see describeImage) — casual/chat never uses Hydrogen.
// design brief (~300 words): layout, sections, colours, typography, text
// content, components — which the agent then builds from like any other brief.
// The uploaded image is shown in the conversation (client) and stored with
// the chat turn (server memory), never sent anywhere except the model call.
import { chatOnce, planningChain, cheapChain } from './llmClient.ts';
import { verifyLive, getPreferredModelForTask } from './modelChain.ts';

const VISION_SYSTEM = `You are a UI designer describing a screenshot/design image so a website builder can recreate it as a working site. Describe ONLY what you can see. Be concrete and structured:

1. Overall layout (header, hero, sections in order, footer; sidebar or single column)
2. Colour palette (dominant colours, background, accents — hex when you can tell)
3. Typography (headings style, body text style, sizes/weights if visible)
4. Sections in order, each with: what it contains, key text (quote visible headings/buttons exactly), images/icons
5. Components (buttons, cards, forms, nav links, prices, badges)
6. Style notes (rounded/sharp, shadows, spacing, mobile feel)

Keep it under ~300 words. Do not invent text or features that are not visible. If text is unreadable, say so.`;

export interface ImageBrief {
  brief: string;
  model: string;
  /** Provider-reported usage when the provider returns it (undefined when
   * it does not — callers estimate then, and label it as an estimate). */
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens?: number };
}

const CASUAL_IMAGE_SYSTEM = `You are answering a question about an image the user uploaded. Describe ONLY what you can see, briefly and concretely, so the answer can be given in plain words: the main subject, any readable text (quote it exactly), colours, and anything notable. Keep it under ~150 words. Do not invent text or features that are not visible. If text is unreadable, say so. Do not describe it as a website to build.`;

/** Describe an uploaded image as a build brief. Throws when no model answers.
 * A20 M16: `forBuild: false` is the casual image Q&A path — the turn asks
 * about the image itself ("what's in this image?") and the brief does NOT
 * feed a build, so it runs on browserVisionChain() (3.8-flash first, no
 * Hydrogen), exactly like browse_vision / describeLiveView. The planning
 * (Hydrogen-first) chain runs only when the brief feeds a build turn
 * (forBuild, the default — existing callers are unchanged). */
export async function describeImage(
  imageBase64: string,
  mime = 'image/jpeg',
  opts: { forBuild?: boolean } = {},
): Promise<ImageBrief> {
  // L1 (slice 11): an empty image used to be sent text-only (chatOnce
  // attaches the image only when imageBase64 is truthy) and the model
  // could then hallucinate a brief from the "describe this image"
  // prompt alone. Fail fast instead — the contract is "throws when no
  // model answers", and no image means no answer is possible.
  if (!imageBase64 || !imageBase64.trim()) throw new Error('No image provided to describe.');
  const forBuild = opts.forBuild !== false;
  const visionPref = getPreferredModelForTask('vision');
  const baseChain = forBuild ? planningChain() : browserVisionChain();
  const chain = visionPref ? [visionPref, ...baseChain.filter((m) => m !== visionPref)] : baseChain;
  const { text, model, usage } = await chatOnce({
    system: forBuild ? VISION_SYSTEM : CASUAL_IMAGE_SYSTEM,
    user: forBuild
      ? 'Describe this design image as a website build brief.'
      : 'Describe what is in this image, briefly and concretely.',
    imageBase64,
    imageMime: mime,
    chain,
    maxTokens: forBuild ? 1200 : 600,
    timeoutMs: 90000,
  });
  const brief = (text || '').trim();
  if (!brief) throw new Error('Vision model returned an empty description.');
  // R2-P2-S11-M5: a refusal is TEXT, not an error — returning it as the
  // brief fed "I can't describe this image…" to the builder as the
  // design brief. Mirror describeLiveView: retry once on the
  // Gemma-only chain, then throw so the caller's honest text-only
  // fallback engages.
  if (isVisionRefusal(brief)) {
    const retry = await chatOnce({
      system: forBuild ? VISION_SYSTEM : CASUAL_IMAGE_SYSTEM,
      user: forBuild
        ? 'Describe this design image as a website build brief.'
        : 'Describe what is in this image, briefly and concretely.',
      imageBase64,
      imageMime: mime,
      chain: gemmaVisionChain(),
      maxTokens: forBuild ? 1200 : 600,
      timeoutMs: 90000,
    });
    const second = (retry.text || '').trim();
    if (!second || isVisionRefusal(second)) {
      throw new Error('Vision model refused to describe this image.');
    }
    return { brief: second, model: retry.model, usage: retry.usage };
  }
  return { brief, model, usage };
}

// --- Vision-in-the-loop: the driving model SEES the live browser ---------
// browse_vision answers one question about a page; describeLiveView is the
// automatic counterpart for browser-work turns — after each browser action
// the agent gets a short description of what is visible NOW, so it can
// decide its next click/type from the page itself (Muse-like driving)
// instead of acting blind. The prompt is UI-driving, not a design brief:
// exact visible labels matter, because the agent clicks them by text
// (browser_click with selector "text=<label>").
const LIVE_VIEW_SYSTEM = `You are the eyes of a browser-driving agent. Look at this screenshot of a live web page and describe ONLY what is visible, briefly and concretely, so the driver can decide its next click or keystroke:
1. Page title / main heading (quote it).
2. The main visible content in one line.
3. Interactive elements with their EXACT visible labels: buttons, links, text inputs (with placeholder text), dropdowns. Quote labels exactly.
4. Any sign-in, CAPTCHA, OTP, payment wall, or error message — quote it.
5. Whether the page looks fully loaded or still loading.
Keep it under ~150 words. Do not invent elements, labels, or text that are not visible. If text is unreadable, say so.`;

/** Browser vision seed (2026-12-02, user decision): browsing runs on
 * cheap models + OpenRouter free only — NO Hydrogen (saved for
 * planning/coding). 3.8-flash first: it is a cheap flash model and
 * vision accuracy decides whether the driver clicks the right labels;
 * Flash-Lite vision is weaker and Gemma 4 free is capped at 50/day per
 * account, so they sit behind it. */
export const BROWSER_VISION_SEED = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'google/gemma-4-31b-it:free'];

/** Browser vision chain for describeLiveView, browse_vision and
 * visualQACheck: the seed verified live (a dead ID is dropped) with
 * auto:fast as the floor (R2-P3-S03-M1: auto:smart resolved to
 * Hydrogen). describeImage (build from an uploaded
 * image) uses planningChain() only when the brief feeds a build turn;
 * casual image Q&A uses this chain instead (see describeImage). */
export function browserVisionChain(): string[] {
  // R2-P3-S03-M1: the floor is auto:fast, never auto:smart — auto:smart
  // resolves through the coding chain and appended Hydrogen (the exact
  // quota this chain exists to save) once the vision seeds failed.
  const base = [...verifyLive(BROWSER_VISION_SEED), 'auto:fast'];
  const visionPref = getPreferredModelForTask('vision');
  return visionPref ? [visionPref, ...base.filter((m) => m !== visionPref)] : base;
}

/** Browser-accuracy (Item 3) — a vision model refusing to describe a
 * page. Gemini refuses sign-in / login screenshots ("for security
 * reasons", "I can't describe this image", ...) as TEXT, not an error,
 * so the refusal used to be returned as a successful answer. These
 * patterns catch the refusal wordings (modelled on the tolerant
 * parseVisualQAVerdict parser below). Exported for tests + callers. */
const VISION_REFUSAL_RES = [
  // R2-P2-S11-L4: "for security reasons" alone also matches quoted page
  // text ("Sign in for security reasons") — it counts only with a
  // first-person refusal verb in the same sentence, either order.
  /\bi (?:can't|cannot|won't|will not|am unable|am not able)\b[^.]{0,80}\bfor security reasons\b/i,
  /\bfor security reasons\b[^.]{0,80}\bi (?:can't|cannot|won't|will not|am unable|am not able)\b/i,
  // R2-P2-S11-L4: generic refusal shapes with no image object.
  /^\s*(?:sorry|i'?m sorry)\b[^.]{0,40}?\bi (?:can't|cannot|won't|will not|am unable|am not able)\b/i,
  /^\s*as an ai\b[^.]{0,80}?\b(?:can't|cannot|unable to|not able to)\b/i,
  /\b(?:i am|i'm) unable to (?:process|help with|assist with|complete) (?:this|that|your) (?:request|task|image|screenshot|page)\b/i,
  /(?:can't|cannot|unable to|not able to)\s+(?:view|see|read|process)\s+(?:images|screenshots|photos|pictures)\b/i,
  /\bi (?:don't|do not) have access to (?:this|the|that)?\s*(?:image|screenshot|page|photo|picture)\b/i,
  /unable to help with this image/i,
  /(?:can't|cannot|unable to|not able to)\s+describe\s+(?:this|the|that)?\s*(?:image|screenshot|page|content)\b/i,
  /i(?:'m| am) (?:unable|not able) to (?:describe|help|assist)(?:\s+\w+){0,4}?\s*(?:this|the)?\s*(?:image|screenshot|page|content)\b/i,
  /i (?:can't|cannot|won't|will not) (?:describe|help|assist)(?:\s+\w+){0,4}?\s*(?:this|the)?\s*(?:image|screenshot|page|content)\b/i,
  /refus(?:e|ing) to (?:describe|help|assist|answer|view|process)/i,
  /(?:can't|cannot|unable to|not able to)\s+(?:view|see|read|access|process)\s+(?:this|the|that)\s+(?:image|screenshot|page|content)/i,
  /(?:cannot|can't|unable to)\s+(?:provide|share|give)(?:\s+\w+){0,4}?\s*(?:description|details)\b/i,
  /i (?:don't|do not) have (?:the )?(?:ability|permission) to (?:describe|view|see|read)\s+(?:this|the)\s+(?:image|screenshot|page)/i,
  /describing (?:this|the) (?:image|screenshot|page) (?:is|would be) (?:against|not allowed|prohibited)/i,
];

export function isVisionRefusal(text: string): boolean {
  const t = (text || '').trim();
  if (!t) return false;
  return VISION_REFUSAL_RES.some((re) => re.test(t));
}

/** Browser-accuracy (Item 3) — is this URL / page text a sign-in page?
 * URL markers (/login, /signin, /auth, /account, /oauth) or visible-text
 * markers (sign in / log in / "continue with"). Used to route login
 * pages to the text-first path (describe from the live tab's DOM text)
 * instead of sending a screenshot to Gemini at all.
 * L3 (slice 11): `session` is NOT a login marker — it matched
 * non-login paths such as /sessions/keynote — and a bare `password`
 * mention is not one either (a blog post about password managers, a
 * help article): `password` counts only inside a real login marker
 * ("forgot your password", "sign in with your password"), which the
 * markers below already cover. Description only — no caller of this
 * ever reads, types, or submits credentials; login pages are
 * describe-only. */
const LOGIN_URL_RE = /\/(login|log-in|sign-?in|signin|auth|oauth|account|signup|sign-up|register|challenge|otp|verify|verification|reset-password|forgot-password)\b/i;
// R2-P2-S11-L3: a bare "sign in" / "log in" is a WEAK marker — most
// commercial homepages carry it as a header link, and classifying
// them as login pages disabled screenshot vision there. A weak
// marker counts only with a corroborating signal (password field /
// forgot / continue-with / create-account / verification); the
// strong markers below count on their own.
const LOGIN_WEAK_TEXT_RE = /\b(?:sign in|log ?in)\b/i;
const LOGIN_STRONG_TEXT_RES = [
  /continue with (google|facebook|apple|github|email)/i,
  /forgot (your )?password/i,
  // BRW-M6: sign-up / challenge / OTP pages are login pages too.
  /create (a|an|your) account/i,
  /two-step verification/i,
  /verification code/i,
];
const LOGIN_CORROBORATING_RES = [
  /\bpassword\b/i,
  ...LOGIN_STRONG_TEXT_RES,
];

export function isLoginPage(url: string, pageText?: string): boolean {
  if (url && LOGIN_URL_RE.test(url)) return true;
  const text = pageText || '';
  if (!text) return false;
  if (LOGIN_STRONG_TEXT_RES.some((re) => re.test(text))) return true;
  return LOGIN_WEAK_TEXT_RE.test(text) && LOGIN_CORROBORATING_RES.some((re) => re.test(text));
}

/** Gemma-only retry chain for a refused vision call: the free Gemma 4
 * model already in BROWSER_VISION_SEED, last — with auto:fast as the
 * floor. No new model, no Hydrogen. Kept separate from
 * browserVisionChain() (whose exact contents two chain-pinning tests
 * assert) — this is a fallback chain, not a seed change. */
export function gemmaVisionChain(): string[] {
  // R2-P3-S03-M1: auto:fast floor — auto:smart resolved to Hydrogen.
  return [...verifyLive(['google/gemma-4-31b-it:free']), 'auto:fast'];
}

/** Describe a live page from its DOM text (no screenshot). Used for
 * login pages: the text goes to a cheap text model (cheapChain — free
 * only, no Hydrogen) instead of sending the sign-in screenshot to a
 * vision model. Description only — the text is page content, never
 * credentials; nothing here types or submits anything. */
export async function describeLivePageText(pageText: string, task: string): Promise<{ text: string; model: string }> {
  const text = (pageText || '').trim();
  if (!text) throw new Error('No page text to describe.');
  const { text: out, model } = await chatOnce({
    system: 'You are describing a live web page from its visible text so a browser-driving agent can decide its next action. Describe ONLY what the text shows, briefly and concretely: the page title / main heading, the main content in one line, interactive elements with their EXACT visible labels (buttons, links, text inputs with placeholder text), and any sign-in, CAPTCHA, OTP, payment wall, or error message — quote it. Keep it under ~150 words. Do not invent elements, labels, or text that are not in the page text. Do NOT read, repeat, type, or submit any password or credential — describe the page only.',
    user: `The agent is doing this in the browser: "${task}". The page text is:\n${text.slice(0, 8000)}`,
    chain: cheapChain(),
    maxTokens: 800,
    timeoutMs: 60000,
  });
  const described = (out || '').trim();
  if (!described) throw new Error('Text model returned an empty page description.');
  if (isVisionRefusal(described)) throw new Error('Text model refused to describe this page.');
  return { text: described, model };
}

/** Describe the current live-browser frame for the driving model. Same
 * browser vision chain as browse_vision (3.8-flash first, Flash-Lite
 * second, OpenRouter free Gemma 4 last; no Hydrogen). Throws when no
 * model answers — callers treat that as "no view this round" and drive
 * on from the tool result alone.
 * Item 3: a Gemini refusal ("for security reasons", ...) is TEXT, not
 * an error, so the chain never reached Gemma — retry once on the
 * Gemma-only chain; if that also refuses (or empties), throw so the
 * caller falls back to page text instead of surfacing the refusal as
 * an answer. */
export async function describeLiveView(imageBase64: string, task: string): Promise<{ text: string; model: string; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens?: number } }> {
  // R2-P1-S11-L1: mirror the describeImage guard — an empty frame used
  // to be sent text-only (chatOnce attaches the image only when
  // imageBase64 is truthy) and the model could hallucinate a page
  // description from the prompt alone.
  if (!imageBase64 || !imageBase64.trim()) throw new Error('No image provided to describe.');
  const chain = browserVisionChain();
  const { text, model, usage } = await chatOnce({
    system: LIVE_VIEW_SYSTEM,
    user: `The agent is doing this in the browser: "${task}". Describe what is visible now so it can choose its next action.`,
    imageBase64,
    imageMime: 'image/jpeg',
    chain,
    maxTokens: 800,
    timeoutMs: 60000,
  });
  const first = (text || '').trim();
  if (first && !isVisionRefusal(first)) return { text: first, model, usage };
  // BRW-L1: an empty first reply must throw like a refusal (the
  // docstring's contract) so callers fall back to page text — returning
  // '' used to leave the agent with no page text at all.
  if (!first) throw new Error('Vision returned an empty description — falling back to page text.');
  // Refused by the Gemini leg: retry once, Gemma-only (free, no Hydrogen).
  const retry = await chatOnce({
    system: LIVE_VIEW_SYSTEM,
    user: `The agent is doing this in the browser: "${task}". Describe what is visible now so it can choose its next action.`,
    imageBase64,
    imageMime: 'image/jpeg',
    chain: gemmaVisionChain(),
    maxTokens: 800,
    timeoutMs: 60000,
  });
  const second = (retry.text || '').trim();
  if (!second || isVisionRefusal(second)) {
    throw new Error('Vision refused to describe this page (sign-in / login pages are describe-only from page text).');
  }
  return { text: second, model: retry.model, usage: retry.usage };
}

// --- S4 Visual QA: the verify loop SEES the built site -------------------
// After verify_live_preview passes its deterministic checks (HTTP, HTML
// structure, inline-JS syntax, assets), the orchestrator screenshots the
// live preview and asks the SAME browser vision chain as browse_vision
// (3.8-flash first, Flash-Lite second, OpenRouter free Gemma 4 last; no
// Hydrogen) to judge it as a QA reviewer: only
// concrete, visible defects count — layout breaks, text overflow/clipping,
// overlapping elements, unreadable or low-contrast text, misalignment,
// broken/missing images, horizontal scrolling, content cut off at the
// viewport edge. The reply MUST start with exactly `PASS` (no defects) or
// `ISSUES:` followed by short bullets (what is wrong + where on the page).
// Callers parse that prefix; a `PASS` never triggers a repair round.
const VISUAL_QA_SYSTEM = `You are a visual QA reviewer for a freshly built website. Look at this screenshot of the live site and judge ONLY what is visible. Report ONLY real, concrete defects:

- layout broken (sections overlapping, columns collapsed, elements out of place)
- text overflowing, clipped, cut off, or overlapping other text/elements
- text unreadable (too small, too low contrast against its background)
- elements misaligned (nav, buttons, cards, images not lined up)
- images broken, missing, or badly cropped
- horizontal scrolling / content wider than the viewport

Start your reply with exactly PASS if there are no defects. Otherwise start with exactly ISSUES: followed by one short bullet per defect (what is wrong + where on the page, e.g. "hero heading overlaps the nav button"). Keep it under ~200 words. Do NOT invent defects, do NOT comment on taste or style, and do NOT ask for features that are not visible. If the screenshot is blank, still loading, or unreadable, start with ISSUES: and say so in one line.`;

/** H19 (20-agent audit): tolerant parse of a visual-QA verdict. The model
 * is instructed to start with exactly `PASS` or `ISSUES:`, but real
 * replies vary — `PASSED`, `No defects found`, `Pass:` — and a `PASS`
 * prefix with a caveat (`PASS, but the footer text is clipped`) used to
 * pass outright with the caveat discarded. Accepts
 * /^(pass(ed)?|no (issues|defects|problems))\b/i as a pass; substantive
 * text after a PASS prefix is kept as findings and FAILS the verdict
 * when it names a defect (clipped / overlapping / broken / …).
 * Exported for tests. */
const VISUAL_QA_DEFECT_RE = /\b(clipped|clip|overlap(?:s|ping|ped)?|broken|cut off|cutoff|unreadable|misalign\w*|overflow\w*|defect\w*|issue\w*|problem\w*|blank|missing|cropped|scroll\w*|hidden|truncated|distorted|garbled|not visible|invisible)\b/i;

// M1 (slice 11): a defect word NEGATED by the verdict itself is not a
// defect — "PASS, no issues found" and "PASS — page scrolls smoothly"
// used to fail because VISUAL_QA_DEFECT_RE matched `issues` / `scrolls`
// in the caveat. Strip negated defect mentions ("no/without/zero/none/
// not + defect word", e.g. "no defects", "not clipped") and praised
// scrolling ("scrolls smoothly") before the defect test. A real defect
// named alongside a negation ("no issues, but the footer is clipped")
// still fails: only the negated span is removed.
// R2-P1-S11-M1: one negation can govern TWO defect words ("no issues or
// problems", "no scrolling issues", "no defects or clipping") — the old
// pattern stopped at the first defect word and left the second behind
// for VISUAL_QA_DEFECT_RE to fire on. The negated span now repeats:
// after the first defect word, further defect words may follow joined
// by "or"/"and", a plain space ("scrolling issues"), or up to two
// filler words ("broken images or missing text"). The repeat cannot
// cross a clause boundary (, . ;) — a real defect after one ("no
// issues, but the footer is clipped") still fails. "nothing" ("nothing
// is broken") and "free of" ("free of defects") are negation heads too.
// R2-P2-S11-M1: the repeat over-reached — a comma-less contrast clause
// naming a REAL defect ("no issues and footer clipped", "not clipped
// but broken", "not perfect but clipped") was stripped whole, so a
// flagged site PASSed. The negated span now stops at contrast words
// (but/however/except/although/yet) in the leading segment, and the
// repeat joins a further defect word only directly ("or/and" +
// defect, or bare adjacency) or after filler words closed by "or"
// ("broken images or missing text") — never "and" + a new subject.
// R2-P2-S11-L1: `invisible` joins the strip list (it was only in the
// defect test), `never` and `n't` ("isn't broken") are negation
// heads, and `<defect>-free` compounds ("defect-free") strip too.
const DEFECT_WORD_SRC = String.raw`(defect\w*|issue\w*|problem\w*|clipped|clip|overlap\w*|broken|overflow\w*|scroll\w*|missing|blank|hidden|invisible|truncated|distorted|garbled|unreadable|misalign\w*|cropped|cut\s*off|cutoff)`;
const NEGATED_DEFECT_RE = new RegExp(
  `\\b(?:no|nothing|without|zero|none|not|never|free\\s+of)\\b(?:(?!\\b(?:but|however|except|although|yet)\\b)[^,.;]){0,40}?\\b${DEFECT_WORD_SRC}\\b(?:\\s+(?:or|and)\\s+${DEFECT_WORD_SRC}\\b|\\s+${DEFECT_WORD_SRC}\\b|\\s+(?:\\w+\\s+){1,2}?or\\s+${DEFECT_WORD_SRC}\\b)*|\\b\\w+n't\\b(?:(?!\\b(?:but|however|except|although|yet)\\b)[^,.;]){0,40}?\\b${DEFECT_WORD_SRC}\\b`,
  'gi',
);
const DEFECT_FREE_RE = /\b(?:defect|issue|problem|clip|overflow|scroll|error|bug|glitch)s?-free\b/gi;
const PRAISED_SCROLL_RE = /\b(scroll\w*|overflow\w*)\s+(smoothly|fine|well|correctly|normally|as expected)\b/gi;

export function parseVisualQAVerdict(raw: string): { passed: boolean; findings: string } {
  const text = (raw || '').trim();
  if (!text) return { passed: false, findings: 'empty verdict' };
  const passMatch = text.match(/^(pass(?:ed)?|no (?:issues|defects|problems))\b[:\s,.-]*/i);
  if (passMatch) {
    const rest = text.slice(passMatch[0].length).trim();
    if (!rest) return { passed: true, findings: '' };
    // Substantive text after a PASS prefix: fail when it names a
    // defect ("PASS, but the footer text is clipped"), otherwise a
    // clean pass with a harmless caveat.
    const cleaned = rest.replace(NEGATED_DEFECT_RE, '').replace(DEFECT_FREE_RE, '').replace(PRAISED_SCROLL_RE, '');
    if (VISUAL_QA_DEFECT_RE.test(cleaned)) return { passed: false, findings: rest };
    return { passed: true, findings: '' };
  }
  const findings = text.replace(/^ISSUES:\s*/i, '').trim() || text;
  return { passed: false, findings };
}

/** Visual-QA verdict for a screenshot of the built site. Same browser
 * vision chain as browse_vision / describeLiveView. Throws when no model answers
 * (incl. an empty reply) — callers treat that as "no QA this round" and
 * the deterministic verification result stands on its own. */
export async function visualQACheck(imageBase64: string, task: string): Promise<{ passed: boolean; findings: string; model: string; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens?: number } }> {
  // R2-P1-S11-L2: same guard as describeImage/describeLiveView — an
  // empty screenshot used to be sent text-only and the model could
  // return a verdict about a screenshot it never saw (a hallucinated
  // PASS would certify a broken site).
  if (!imageBase64 || !imageBase64.trim()) throw new Error('No image provided to describe.');
  const chain = browserVisionChain();
  const { text, model, usage } = await chatOnce({
    system: VISUAL_QA_SYSTEM,
    user: `Visual QA for this built site (${task}). Start your reply with PASS or ISSUES: as instructed.`,
    imageBase64,
    imageMime: 'image/jpeg',
    chain,
    maxTokens: 800,
    timeoutMs: 60000,
  });
  const raw = (text || '').trim();
  if (!raw) throw new Error('Vision model returned an empty visual-QA verdict.');
  // R2-P2-S11-M5: a refusal is not a verdict — parsed as one it became
  // a repair-round "finding" the coder was asked to fix. Retry once
  // on the Gemma-only chain (describeLiveView precedent), then throw
  // so the caller skips QA with a reason.
  if (isVisionRefusal(raw)) {
    const retry = await chatOnce({
      system: VISUAL_QA_SYSTEM,
      user: `Visual QA for this built site (${task}). Start your reply with PASS or ISSUES: as instructed.`,
      imageBase64,
      imageMime: 'image/jpeg',
      chain: gemmaVisionChain(),
      maxTokens: 800,
      timeoutMs: 60000,
    });
    const second = (retry.text || '').trim();
    if (!second || isVisionRefusal(second)) {
      throw new Error('Vision model refused the visual-QA check.');
    }
    const verdict = parseVisualQAVerdict(second);
    return { passed: verdict.passed, findings: verdict.findings, model: retry.model, usage: retry.usage };
  }
  const verdict = parseVisualQAVerdict(raw);
  return { passed: verdict.passed, findings: verdict.findings, model, usage };
}

// STEP 17 (P2/F6): does this message ask about the uploaded image itself?
// Local-only check, no model call. An image noun (image / picture / photo /
// screenshot / design, ছবি / স্ক্রিনশট / ডিজাইন) PLUS a question mark or a
// describe/ask verb ("what", "describe", "tell", "show", "explain", "look",
// "কী", "বলো", "দেখো", ...) means the answer needs the image content —
// e.g. "what's in this image?", "describe this image", "এই ছবিটা কেমন?".
// R2-P1-S11-M2: a deictic pronoun + question shape ("what is this?",
// "describe this", "এইটা কী?") counts too — the pronoun refers to the
// attached image. A bare greeting or praise ("hi", "nice pic!") does
// not: the image is incidental there and no vision call is warranted.
const IMAGE_NOUN_RE = /\b(image|picture|photo|screenshot|pic|design)\b|ছবি|স্ক্রিনশট|ডিজাইন/i;
// R2-P2-S11-M2: imperative image verbs count as the question shape —
// "read this" / "translate this" / "এটা পড়ো" carry no "?" and no
// what/describe verb, so the casual turn answered blind.
const IMAGE_QUESTION_RE = /[?？]|\b(what|describe|tell|show|explain|look|see|how|why|read|translate|ocr)\b|কী|কি|ব্যাখ্যা|বুঝিয়ে|বুঝিয়ে|দেখো|বলো|পড়ো|পড়ুন|অনুবাদ/i;
// R2-P1-S11-M2: deictic reference to the attached image — "this" /
// "that", এইটা / এটা / ওইটা. The most natural questions about an
// uploaded image use a pronoun, not an image noun ("what is this?",
// "describe this", "এইটা কী?").
// R2-P2-S11-M2: more Bengali deictics (ওটা / এটি / ওটি / সেটা /
// এখানে — "ওটা কী?", "এখানে কী লেখা?").
// R2-P2-S11-L2: bare "it" is NOT a deictic here — "what time is it?",
// "how is it going?" over-triggered a vision call. "it" counts only
// as the object of a perception verb ("describe it", "read it").
const IMAGE_DEICTIC_RE = /\b(this|that)\b|এইটা|এটা|ওইটা|ওটা|এটি|ওটি|সেটা|এখানে/i;
const IMAGE_IT_OBJECT_RE = /\b(describe|explain|read|translate|show|look at|see)\s+(it|this|that)\b|\btell me about\s+(it|this|that)\b/i;
// R2-P2-S11-L2: the deictic branch uses a NARROWER question set than
// the image-noun branch — bare tell/show/how/why anywhere in the
// sentence over-triggered ("tell me a joke, this is boring").
const IMAGE_DEICTIC_QUESTION_RE = /[?？]|\b(what|describe|explain|look|see|read|translate|ocr)\b|কী|কি|ব্যাখ্যা|বুঝিয়ে|বুঝিয়ে|দেখো|বলো|পড়ো|পড়ুন|অনুবাদ/i;
// R2-P2-S11-M2: bare shapes that only make sense about the attached
// image — "কী লেখা আছে?" / "what is written?" / "what color?" / a
// bare "explain" / "read" / "translate".
const IMAGE_BARE_ASK_RE = /কী\s*লেখা|কি\s*লেখা|লেখা\s*আছে|\bwhat(?:'s| is)?\s+(?:\w+\s+){0,3}?written\b|^\s*what\s+colou?r\b[^.?!]{0,20}\??\s*$|^\s*(explain|describe|read|translate|ocr)\s*[?.!]*$/i;

export function asksAboutImage(prompt: string): boolean {
  const text = (prompt || '').trim();
  if (!text) return false;
  if (IMAGE_BARE_ASK_RE.test(text)) return true;
  if (IMAGE_IT_OBJECT_RE.test(text)) return true;
  if (IMAGE_NOUN_RE.test(text) && IMAGE_QUESTION_RE.test(text)) return true;
  // Deictic + question/describe shape: the pronoun IS the reference,
  // and this function is only consulted when an image is actually
  // attached, so it refers to the image. A bare-praise shape ("nice,
  // this!") has no question verb / "?" and still fails.
  return IMAGE_DEICTIC_RE.test(text) && IMAGE_DEICTIC_QUESTION_RE.test(text);
}
