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
import { verifyLive, getPreferredModelForTask, isVisionCapableModel } from './modelChain.ts';

export interface VisionOwner { ownerKey?: string; googleSub?: string | null }
/** Pass1 A16-M5: only vision-capable models may receive an image.
 * auto:* profiles and text-only free models (nemotron/gpt-oss) are
 * dropped — a text model ignoring the image part invents a description. */
export function visionCapableChain(chain: string[]): string[] {
  // Pass2 B16-M7: capability by model metadata, not name regex —
  // text-only/embedding/TTS Gemini ids drop out, vision-capable
  // non-Gemini models (Qwen-VL class) stay. Fallback seeds are
  // verifyLive-filtered, never assumed alive/keyed.
  const kept = chain.filter((m) => isVisionCapableModel(m));
  return kept.length ? kept : verifyLive(['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
}

/** Preference through the same capability filter (stale/text-only
 * stored prefs must not head every vision chain). */
function withVisionPreference(base: string[]): string[] {
  const pref = getPreferredModelForTask('vision');
  if (!pref || !isVisionCapableModel(pref)) return base;
  return [pref, ...base.filter((m) => m !== pref)];
}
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
  opts: { forBuild?: boolean } & VisionOwner = {},
): Promise<ImageBrief> {
  // L1 (slice 11): an empty image used to be sent text-only (chatOnce
  // attaches the image only when imageBase64 is truthy) and the model
  // could then hallucinate a brief from the "describe this image"
  // prompt alone. Fail fast instead — the contract is "throws when no
  // model answers", and no image means no answer is possible.
  if (!imageBase64 || !imageBase64.trim()) throw new Error('No image provided to describe.');
  const forBuild = opts.forBuild !== false;
  const baseChain = visionCapableChain(forBuild ? planningChain() : browserVisionChain());
  const chain = withVisionPreference(baseChain);
  const { text, model, usage } = await chatOnce({
    // B03-H3: server-internal sub-call (turn identity still wins).
    internal: true,
    system: forBuild ? VISION_SYSTEM : CASUAL_IMAGE_SYSTEM,
    user: forBuild
      ? 'Describe this design image as a website build brief.'
      : 'Describe what is in this image, briefly and concretely.',
    imageBase64,
    imageMime: mime,
    chain,
    maxTokens: forBuild ? 1200 : 600,
    timeoutMs: 90000,
  ownerKey: opts.ownerKey,
  googleSub: opts.googleSub ?? undefined,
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
      // B03-H3: server-internal sub-call (turn identity still wins).
      internal: true,
      system: forBuild ? VISION_SYSTEM : CASUAL_IMAGE_SYSTEM,
      user: forBuild
        ? 'Describe this design image as a website build brief.'
        : 'Describe what is in this image, briefly and concretely.',
      imageBase64,
      imageMime: mime,
      chain: gemmaVisionChain(),
      maxTokens: forBuild ? 1200 : 600,
      timeoutMs: 90000,
    ownerKey: opts.ownerKey,
    googleSub: opts.googleSub ?? undefined,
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
// decide its next click/type from the page itself (live-browser driving)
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
  const base = visionCapableChain(verifyLive(BROWSER_VISION_SEED));
  return withVisionPreference(base);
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
  /^\s*as an ai\b[^.]{0,80}?\b(?:can't|cannot|unable to|not able to|do not have the ability|don't have the ability)\b/i,
  /\b(?:i am|i'm) unable to (?:process|help with|assist with|complete) (?:this|that|your) (?:request|task|image|screenshot|page)\b/i,
  /(?:can't|cannot|unable to|not able to)\s+(?:view|see|read|process)\s+(?:images|screenshots|photos|pictures)\b/i,
  /\bi (?:don't|do not) have access to (?:this|the|that)?\s*(?:image|screenshot|page|photo|picture)\b/i,
  /unable to help with this image/i,
  /(?:can't|cannot|unable to|not able to)\s+describe\s+(?:this|the|that)?\s*(?:image|screenshot|page|content)\b/i,
  /i(?:'m| am) (?:unable|not able) to (?:describe|help|assist)(?:\s+\w+){0,4}?\s*(?:this|the)?\s*(?:image|screenshot|page|content)\b/i,
  /i (?:can't|cannot|won't|will not) (?:describe|help|assist)(?:\s+\w+){0,4}?\s*(?:this|the)?\s*(?:image|screenshot|page|content)\b/i,
  /refus(?:e|ing) to (?:describe|help|assist|answer|view|process)/i,
  /(?:can't|cannot|unable to|not able to)\s+(?:view|see|read|access|process)\s+(?:this|the|that)\s+(?:image|screenshot|page|content)/i,
  // R2-P3-S11-L4: the provide/details shape is anchored to a
  // first-person sentence start — unanchored it fired on quoted page
  // text (a button labelled "I cannot provide details").
  /(?:^|[.!]\s*)(?:i'?m sorry[,.]?\s*|sorry[,.]?\s*)?i (?:cannot|can't|won't|will not|am unable to|am not able to)\s+(?:provide|share|give)(?:\s+\w+){0,4}?\s*(?:description|details)\b/i,
  // R2-P3-S11-L4: generic refusal shapes with no image object, anchored
  // to a sentence start so quoted page text does not fire them.
  /(?:^|[.!]\s*)(?:sorry[,.]?\s*)?i can't help with (?:that|this)\b/i,
  /(?:^|[.!]\s*)(?:this|the) (?:image|screenshot|page) cannot be described\b/i,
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
// them as login pages disabled screenshot vision there.
// R2-P3-S11-L3: the strong markers and the weak+corroborating pair
// matched ANYWHERE in the full page text, so a homepage with a
// header sign-in link and a footer forgot-password / create-account
// link still lost screenshot vision. Text detection now needs a
// form signal, not just link text:
// - challenge/OTP text (two-step verification, verification code)
//   counts on its own — it is not homepage furniture;
// - an email/username field label near a password label is a form;
// - "sign in with your password" (password right after the weak
//   marker, not "password managers" article text) is a form prompt;
// - continue-with / create-account count only next to a weak marker
//   or a form/continue signal, and a weak marker corroborated only
//   by footer-link text (forgot / create account) does not count on
//   a page that also carries commerce/nav furniture (home / cart /
//   products / subscribe / ...) with no field labels.
const LOGIN_WEAK_TEXT_RE = /\b(?:sign in|log ?in)\b/i;
const LOGIN_CHALLENGE_RES = [/two-step verification/i, /verification code/i];
const LOGIN_CONTINUE_WITH_RE = /continue with (google|facebook|apple|github|email)/i;
const LOGIN_FORGOT_RE = /forgot (your )?password/i;
const LOGIN_CREATE_ACCOUNT_RE = /create (a|an|your)? ?account/i;
const LOGIN_FIELD_LABEL_RE = /\b(email|e-mail|username|user name|mobile number|phone number)\b/i;
// A password LABEL, not article text about password managers/policies.
const LOGIN_PASSWORD_LABEL_RE = /\bpassword\b(?!\s+(?:managers?|policy|policies|tips|security|strength|generator|vault|apps?|software|article))/i;
const LOGIN_COMMERCE_RE = /\b(home|cart|checkout|products?|subscribe|shop|store|pricing|blog|article|wishlist|deals|sale|menu|search)\b/i;

function firstIndex(re: RegExp, text: string): number {
  const m = re.exec(text);
  return m ? m.index : -1;
}

export function isLoginPage(url: string, pageText?: string): boolean {
  if (url && LOGIN_URL_RE.test(url)) return true;
  const text = pageText || '';
  if (!text) return false;
  if (LOGIN_CHALLENGE_RES.some((re) => re.test(text))) return true;
  const weakAt = firstIndex(LOGIN_WEAK_TEXT_RE, text);
  const passwordAt = firstIndex(LOGIN_PASSWORD_LABEL_RE, text);
  const fieldAt = firstIndex(LOGIN_FIELD_LABEL_RE, text);
  const hasFormFields = passwordAt >= 0 && fieldAt >= 0 && Math.abs(passwordAt - fieldAt) <= 200;
  // A real form: field labels, with a weak marker, a create-account
  // heading, or a forgot-password link naming the same form.
  if (hasFormFields && (weakAt >= 0 || LOGIN_CREATE_ACCOUNT_RE.test(text) || LOGIN_FORGOT_RE.test(text))) return true;
  // "sign in with your password to continue" — only connective
  // words sit between the weak marker and the password prompt (a
  // footer "Forgot your password?" after nav links does not count).
  if (weakAt >= 0 && passwordAt > weakAt) {
    const between = text.slice(weakAt, passwordAt).replace(LOGIN_WEAK_TEXT_RE, '');
    if (/^\s*(?:with|using)?\s*(?:your|the)?\s*$/i.test(between)) return true;
  }
  const continueAt = firstIndex(LOGIN_CONTINUE_WITH_RE, text);
  if (continueAt >= 0 && weakAt >= 0 && Math.abs(continueAt - weakAt) <= 80) return true;
  // Create-account heading with a continue/form signal ("Create your
  // account to continue") — not marketing copy ("create an account
  // with us today for member prices").
  if (LOGIN_CREATE_ACCOUNT_RE.test(text) && /\bto continue\b/i.test(text)) return true;
  // Weak marker + footer-link corroboration counts only when the
  // page carries no commerce/nav furniture — otherwise it is a
  // homepage header link plus a footer link, not a login form.
  if (weakAt >= 0 && !LOGIN_COMMERCE_RE.test(text)) {
    if (LOGIN_FORGOT_RE.test(text) || LOGIN_CREATE_ACCOUNT_RE.test(text) || continueAt >= 0) return true;
    if (passwordAt >= 0) return true;
  }
  return false;
}

/** Gemma-only retry chain for a refused vision call: the free Gemma 4
 * model already in BROWSER_VISION_SEED, last — with auto:fast as the
 * floor. No new model, no Hydrogen. Kept separate from
 * browserVisionChain() (whose exact contents two chain-pinning tests
 * assert) — this is a fallback chain, not a seed change. */
export function gemmaVisionChain(): string[] {
  // R2-P3-S03-M1: auto:fast floor — auto:smart resolved to Hydrogen.
  return visionCapableChain(verifyLive(['google/gemma-4-31b-it:free']));
}

/** Describe a live page from its DOM text (no screenshot). Used for
 * login pages: the text goes to a cheap text model (cheapChain — free
 * only, no Hydrogen) instead of sending the sign-in screenshot to a
 * vision model. Description only — the text is page content, never
 * credentials; nothing here types or submits anything. */
export async function describeLivePageText(pageText: string, task: string, opts: VisionOwner = {}): Promise<{ text: string; model: string }> {
  const text = (pageText || '').trim();
  if (!text) throw new Error('No page text to describe.');
  const { text: out, model } = await chatOnce({
    // B03-H3: server-internal sub-call (turn identity still wins).
    internal: true,
    system: 'You are describing a live web page from its visible text so a browser-driving agent can decide its next action. Describe ONLY what the text shows, briefly and concretely: the page title / main heading, the main content in one line, interactive elements with their EXACT visible labels (buttons, links, text inputs with placeholder text), and any sign-in, CAPTCHA, OTP, payment wall, or error message — quote it. Keep it under ~150 words. Do not invent elements, labels, or text that are not in the page text. Do NOT read, repeat, type, or submit any password or credential — describe the page only.',
    user: `The agent is doing this in the browser: "${task}". The page text is:\n${text.slice(0, 8000)}`,
    chain: cheapChain(),
    maxTokens: 800,
    timeoutMs: 60000,
  ownerKey: opts.ownerKey,
  googleSub: opts.googleSub ?? undefined,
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
export async function describeLiveView(imageBase64: string, task: string, opts: VisionOwner = {}): Promise<{ text: string; model: string; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens?: number } }> {
  // R2-P1-S11-L1: mirror the describeImage guard — an empty frame used
  // to be sent text-only (chatOnce attaches the image only when
  // imageBase64 is truthy) and the model could hallucinate a page
  // description from the prompt alone.
  if (!imageBase64 || !imageBase64.trim()) throw new Error('No image provided to describe.');
  const chain = browserVisionChain();
  const { text, model, usage } = await chatOnce({
    // B03-H3: server-internal sub-call (turn identity still wins).
    internal: true,
    system: LIVE_VIEW_SYSTEM,
    user: `The agent is doing this in the browser: "${task}". Describe what is visible now so it can choose its next action.`,
    imageBase64,
    imageMime: 'image/jpeg',
    chain,
    maxTokens: 800,
    timeoutMs: 60000,
  ownerKey: opts.ownerKey,
  googleSub: opts.googleSub ?? undefined,
  });
  const first = (text || '').trim();
  if (first && !isVisionRefusal(first)) return { text: first, model, usage };
  // BRW-L1: an empty first reply must throw like a refusal (the
  // docstring's contract) so callers fall back to page text — returning
  // '' used to leave the agent with no page text at all.
  if (!first) throw new Error('Vision returned an empty description — falling back to page text.');
  // Refused by the Gemini leg: retry once, Gemma-only (free, no Hydrogen).
  const retry = await chatOnce({
    // B03-H3: server-internal sub-call (turn identity still wins).
    internal: true,
    system: LIVE_VIEW_SYSTEM,
    user: `The agent is doing this in the browser: "${task}". Describe what is visible now so it can choose its next action.`,
    imageBase64,
    imageMime: 'image/jpeg',
    chain: gemmaVisionChain(),
    maxTokens: 800,
    timeoutMs: 60000,
  ownerKey: opts.ownerKey,
  googleSub: opts.googleSub ?? undefined,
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
// R2-P3-S11-M2: the vocabulary covers the QA prompt's own defect
// list — clipping, blurry, low contrast, too small, cut-off,
// not loading, unclickable named in a PASS caveat used to certify
// the site because the parser did not know those words.
const VISUAL_QA_DEFECT_RE = /\b(clip\w*|overlap(?:s|ping|ped)?|broken|cut[-\s]?off|unreadable|misalign\w*|overflow\w*|defect\w*|issue\w*|problem\w*|blank|missing|cropped|scroll\w*|hidden|truncated|distorted|garbled|not visible|invisible|blurry|blurred|low[-\s]contrast|too small|not loading|failed to load|fails to load|unclickable|unresponsive)\b/i;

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
// R2-P3-S11-M1: the LEADING segment (negation head to first defect
// word) still crossed a comma-less "and" + new subject when no
// defect word preceded it ("not bad and the footer is clipped"
// stripped whole and PASSed). The leading segment now also stops at
// "and"/"or" unless a defect word follows it directly (the
// shared-negation shape), so a defect named for a new subject
// survives the strip and fails the verdict.
// R2-P3-S11-L1: the `n't` head gets the same repeat as the main
// heads ("isn't broken or clipped"), and `yet` immediately after
// the head ("not yet clipped") is part of the negation, while
// `yet` later in the span still stops it as a contrast word.
// R2-P3-S11-M2: DEFECT_WORD_SRC mirrors the widened defect
// vocabulary so negations of the new words still strip.
const DEFECT_WORD_SRC = String.raw`(defect\w*|issue\w*|problem\w*|clip\w*|overlap\w*|broken|overflow\w*|scroll\w*|missing|blank|hidden|invisible|truncated|distorted|garbled|unreadable|misalign\w*|cropped|cut[-\s]?off|blurry|blurred|low[-\s]contrast|too\s+small|unclickable|unresponsive)`;
const NEGATED_DEFECT_RE = new RegExp(
  `(?:\\b(?:no|nothing|without|zero|none|not|never|free\\s+of)\\b|\\b\\w+n't\\b)(?:\\s+yet(?=\\s))?(?:(?!\\b(?:but|however|except|although|yet)\\b)(?!\\b(?:and|or)\\b(?!\\s+${DEFECT_WORD_SRC}\\b))[^,.;]){0,40}?\\b${DEFECT_WORD_SRC}\\b(?:\\s+(?:or|and)\\s+${DEFECT_WORD_SRC}\\b|\\s+${DEFECT_WORD_SRC}\\b|\\s+(?:\\w+\\s+){1,2}?or\\s+${DEFECT_WORD_SRC}\\b)*`,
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
export async function visualQACheck(imageBase64: string, task: string, opts: VisionOwner = {}): Promise<{ passed: boolean; findings: string; model: string; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens?: number } }> {
  // R2-P1-S11-L2: same guard as describeImage/describeLiveView — an
  // empty screenshot used to be sent text-only and the model could
  // return a verdict about a screenshot it never saw (a hallucinated
  // PASS would certify a broken site).
  if (!imageBase64 || !imageBase64.trim()) throw new Error('No image provided to describe.');
  const chain = browserVisionChain();
  const { text, model, usage } = await chatOnce({
    // B03-H3: server-internal sub-call (turn identity still wins).
    internal: true,
    system: VISUAL_QA_SYSTEM,
    user: `Visual QA for this built site (${task}). Start your reply with PASS or ISSUES: as instructed.`,
    imageBase64,
    imageMime: 'image/jpeg',
    chain,
    maxTokens: 800,
    timeoutMs: 60000,
  ownerKey: opts.ownerKey,
  googleSub: opts.googleSub ?? undefined,
  });
  const raw = (text || '').trim();
  if (!raw) throw new Error('Vision model returned an empty visual-QA verdict.');
  // R2-P2-S11-M5: a refusal is not a verdict — parsed as one it became
  // a repair-round "finding" the coder was asked to fix. Retry once
  // on the Gemma-only chain (describeLiveView precedent), then throw
  // so the caller skips QA with a reason.
  if (isVisionRefusal(raw)) {
    const retry = await chatOnce({
      // B03-H3: server-internal sub-call (turn identity still wins).
      internal: true,
      system: VISUAL_QA_SYSTEM,
      user: `Visual QA for this built site (${task}). Start your reply with PASS or ISSUES: as instructed.`,
      imageBase64,
      imageMime: 'image/jpeg',
      chain: gemmaVisionChain(),
      maxTokens: 800,
      timeoutMs: 60000,
    ownerKey: opts.ownerKey,
    googleSub: opts.googleSub ?? undefined,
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
// R2-P3-S11-L2: bare "design" is not an image noun ("what is a
// design pattern?" over-triggered) — it counts only with a deictic
// ("this design").
const IMAGE_NOUN_RE = /\b(image|picture|photo|screenshot|pic)\b|\b(?:this|that)\s+design\b|ছবি|স্ক্রিনশট|ডিজাইন/i;
// R2-P2-S11-M2: imperative image verbs count as the question shape —
// "read this" / "translate this" / "এটা পড়ো" carry no "?" and no
// what/describe verb, so the casual turn answered blind.
// R2-P3-S11-M3: transcribe / summarize / analyse / check join them
// ("transcribe this" answered blind).
const IMAGE_QUESTION_RE = /[?？]|\b(what|describe|tell|show|explain|look|see|how|why|read|translate|ocr|transcribe|summarize|summarise|analyse|analyze|check)\b|কী|কি|ব্যাখ্যা|বুঝিয়ে|বুঝিয়ে|দেখো|বলো|পড়ো|পড়ুন|অনুবাদ/i;
// R2-P1-S11-M2: deictic reference to the attached image — "this" /
// "that", এইটা / এটা / ওইটা. The most natural questions about an
// uploaded image use a pronoun, not an image noun ("what is this?",
// "describe this", "এইটা কী?").
// R2-P2-S11-M2: more Bengali deictics (ওটা / এটি / ওটি / সেটা /
// এখানে — "ওটা কী?", "এখানে কী লেখা?").
// R2-P3-S11-M3: এতে / ওতে too ("এতে কী আছে?").
// R2-P2-S11-L2: bare "it" is NOT a deictic here — "what time is it?",
// "how is it going?" over-triggered a vision call. "it" counts only
// as the object of a perception verb ("describe it").
// R2-P3-S11-L2: explain/read/see + "it" over-triggered on prior-text
// references ("explain it to me", "I see it now") — only describe /
// show / look at / tell me about keep the "it" object; the deictic
// forms ("read this", "translate this") still count below.
const IMAGE_DEICTIC_RE = /\b(this|that)\b|এইটা|এটা|ওইটা|ওটা|এটি|ওটি|সেটা|এখানে|এতে|ওতে/i;
const IMAGE_IT_OBJECT_RE = /\b(describe|show|look at)\s+(it|this|that)\b|\btell me about\s+(it|this|that)\b/i;
// R2-P3-S11-L2: "what is that noise?" names a non-visual subject —
// the deictic there is not the attached image.
const IMAGE_NONVISUAL_SUBJECT_RE = /\b(?:this|that)\s+(noise|sound|smell|song|music|voice|taste)\b/i;
// R2-P2-S11-L2: the deictic branch uses a NARROWER question set than
// the image-noun branch — bare tell/show/how/why anywhere in the
// sentence over-triggered ("tell me a joke, this is boring").
// R2-P3-S11-M3: transcribe / summarize / analyse / check join the
// imperative set here too.
const IMAGE_DEICTIC_QUESTION_RE = /[?？]|\b(what|describe|explain|look|see|read|translate|ocr|transcribe|summarize|summarise|analyse|analyze|check)\b|কী|কি|ব্যাখ্যা|বুঝিয়ে|বুঝিয়ে|দেখো|বলো|পড়ো|পড়ুন|অনুবাদ/i;
// R2-P2-S11-M2: bare shapes that only make sense about the attached
// image — "কী লেখা আছে?" / "what is written?" / "what color?" / a
// bare "explain" / "read" / "translate".
// R2-P3-S11-M3: "what does it say?" — the canonical screenshot ask.
// R2-P3-S11-L2: the bare colour/written shapes take no explicit
// non-image subject ("what colour is the sky?", "what is written
// in the constitution?", "আমার খাতায় লেখা আছে" over-triggered);
// a deictic subject still counts via the deictic branch below.
const IMAGE_BARE_ASK_RE = /^\s*(?:কী|কি)\s*লেখা(?:\s*আছে)?\s*[?.!]*$|\bwhat(?:'s| is)?\s+(?:\w+\s+){0,3}?written(?:\s+(?:here|there|in it|on it|in this|on this))?\s*[?.!]*$|\bwhat does it (?:say|read)\b|^\s*what\s+colou?r(?:\s+is\s+(?:it|this|that))?\s*[?.!]*$|^\s*(explain|describe|read|translate|ocr|transcribe|summarize|summarise|analyse|analyze)\s*[?.!]*$/i;

export function asksAboutImage(prompt: string): boolean {
  const text = (prompt || '').trim();
  if (!text) return false;
  if (IMAGE_BARE_ASK_RE.test(text)) return true;
  if (IMAGE_NONVISUAL_SUBJECT_RE.test(text)) return false;
  if (IMAGE_IT_OBJECT_RE.test(text)) return true;
  if (IMAGE_NOUN_RE.test(text) && IMAGE_QUESTION_RE.test(text)) return true;
  // Deictic + question/describe shape: the pronoun IS the reference,
  // and this function is only consulted when an image is actually
  // attached, so it refers to the image. A bare-praise shape ("nice,
  // this!") has no question verb / "?" and still fails.
  return IMAGE_DEICTIC_RE.test(text) && IMAGE_DEICTIC_QUESTION_RE.test(text);
}
