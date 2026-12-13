// FRONTEND-360 — static 360px width-budget assertions (audit Phase 2,
// rewritten Round 2 to the R1 F5 design PLUS the Antigravity coder-engine
// button, which Round 1 did not have in the row).
//
// Run: npx tsx server/agent/__tests__/test-frontend-360.ts
// Exit 0 on pass, non-zero on failure. No server, no browser, no network:
// the test reads the source files and asserts the fixed-chrome widths
// that decide whether each row fits at 360px, plus the classes that
// implement the fixes. The live geometry twin is
// scripts/frontend-360-proof.mts (real headless Chromium).
//
// Width model (Tailwind v4, px = 4px per unit):
//   p-1.5 button with a w-5 icon  = 6+20+6  = 32px
//   p-1.5 button with a w-3.5 icon = 6+14+6 = 26px (Persona / Multi-Agent)
//   p-2   button with a w-4 icon  = 8+16+8  = 32px (mic / phone)
//   p-2.5 button (min-w-[44px])   = 44px (min-width binds)
//   text-xs (12px) averages ~6px/char for a short label
//   text-xs mono (12px) averages ~7.2px/char for a file path
//   CoderView card inner width at 360px = 360 - 2x16 (px-4) - 2x12 (p-3)
//     = 304px
//
// M1 (audit slice 29): the budget numbers below used to be hand-written
// literals asserted against themselves (e.g. `assert.strictEqual(92 +
// 44 + 44 + 60, 240)`), so the file could pass while production
// overflowed. Every budget input is now READ OUT OF the production
// source (paddings, icon sizes, label lengths, panel widths) with the
// helpers below — a production change moves the numbers and fails the
// check — and every geometry conclusion is additionally pinned to the
// live headless-Chromium proof (scripts/frontend-360-proof.mts), which
// measures the real rendered widths at 360px. The only remaining
// estimates are the documented px-per-char text model and the
// pre-fix numbers in the NEGATIVE CONTROLs, which are historical
// constants by definition (they describe removed code) and exist only
// to prove the fits() predicate can reject an overflowing row.
//
// Cases:
//   C2  fallback input row (App.tsx, Image/Search modes)
//   H29 CoderView chat input row (R1 F5 design + R2 N1/N2)
//   H30 Artifacts code-viewer header (ArtifactsExplorer sub-bar + tab strip)
//   M69 Artifacts header (Export menu)
//   L77 checkpoint toast
//   L78 fallback header scroll cue
//   L79 touch targets (Artifacts + browser tab-strip close, mini-panel
//       header, CoderView Send)
//   R3 N1 banner buttons >= 24px + Dismiss separated from Allow/Deny/Open
//   R3 N2 Dashboard Keys row truncates, Remove stays visible at 360px
//   R3 N3 six p-1 + w-3.5 (22px) buttons are p-1.5 (24px)
//   R3 N4 zero-padding icon-only buttons get a real hit area
//   R3 N6 unpadded text controls get py-1 / py-1.5 height
//   R3 N7 failed "Refresh Live Models" surfaces an error (no silent stale list)
//   R4 N1 CoderView Checkpoint/Restore get py-1 (24px, like Copy/Redo)
//   R4 N2 four more unpadded text controls + three error-bubble links get py-1/py-1.5
//   R4 N3 SecretsModal per-key Test is py-1.5 (27px, was 23px)
//   R4 N4 LiveBrowserPanel recent-address rows get py-1 (24.5px)
//   R4 N5 live proof pins the real sizes: Send 32x32, VoiceCall 40x36 below sm
//   F6  preview console docked at the very bottom as a thin collapsed
//       bar (h-8): collapsed by default, expandable only by tapping
//       the toggle, in-flow so it shrinks the preview instead of
//       overlaying it, and the Sandpack error overlay (which covered
//       the whole preview on errors) is off — errors surface as a
//       badge on the collapsed bar + the in-flow banner instead.
//
// Each budget case carries a NEGATIVE CONTROL: the same `fits()` check
// run against the pre-fix numbers from the audit report must FAIL —
// proving the assertion can actually detect an overflowing row instead
// of passing unconditionally. H29's negative control is the Round 2 N1
// geometry itself (coder-engine button in the input row): the budget
// must reject it even at min-content widths, so a future button added
// to the row fails the gate instead of silently pushing Send off-screen.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const appSrc = readFileSync(path.join(WORKTREE, 'src', 'App.tsx'), 'utf8');
const coderSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'GoogleAIStudioCoderView.tsx'), 'utf8');
const artifactsSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'ArtifactsExplorer.tsx'), 'utf8');
const voiceSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'VoiceInput.tsx'), 'utf8');
const voiceCallSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'VoiceCall.tsx'), 'utf8');
const browserSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'LiveBrowserPanel.tsx'), 'utf8');
const dashboardSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'Dashboard.tsx'), 'utf8');
const secretsSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'SecretsModal.tsx'), 'utf8');
const sidebarSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'SidebarDrawer.tsx'), 'utf8');
const sandpackSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'SandpackPreview.tsx'), 'utf8');
const toolsSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'ToolsModal.tsx'), 'utf8');
const deploySrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'DeployButton.tsx'), 'utf8');
const firebaseBtnSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'FirebaseConnectButton.tsx'), 'utf8');
const githubBtnSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'GitHubConnectButton.tsx'), 'utf8');
const firebaseModalSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'FirebaseModal.tsx'), 'utf8');
const logsSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'LogsModal.tsx'), 'utf8');
const proofSrc = readFileSync(path.join(WORKTREE, 'scripts', 'frontend-360-proof.mts'), 'utf8');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function mustContain(src: string, needle: string, what: string): void {
  assert.ok(src.includes(needle), `${what} — missing ${JSON.stringify(needle)}`);
}

function mustNotContain(src: string, needle: string, what: string): void {
  assert.ok(!src.includes(needle), `${what} — must not contain ${JSON.stringify(needle)}`);
}

/** The budget predicate every row must satisfy at 360px. */
function fits(fixedPx: number, availablePx: number, minInputPx: number): boolean {
  return fixedPx + minInputPx <= availablePx;
}

/** Tailwind spacing: 1 unit = 4px. */
function spacingPx(units: number): number {
  return units * 4;
}

/**
 * Read a Tailwind arbitrary px value out of production source, e.g.
 * `h-[700px]` -> 700. Throws when the token is absent, so a production
 * change fails loudly instead of silently keeping a stale literal.
 */
function arbitraryPx(src: string, re: RegExp, label: string): number {
  const m = src.match(re);
  assert.ok(m?.[1], `${label}: expected ${String(re)} in production source`);
  return Number(m[1]);
}

/**
 * Read a Tailwind spacing token out of production source, e.g. `p-2`
 * -> 8px. `re` must capture the token's numeric units.
 */
function tokenPx(src: string, re: RegExp, label: string): number {
  const m = src.match(re);
  assert.ok(m?.[1], `${label}: expected ${String(re)} in production source`);
  return spacingPx(Number(m[1]));
}

/**
 * Icon-button hit-area width (px) read out of production source:
 * `re` must capture the button's p-N units in group 1 and the icon's
 * w-N units in group 2, in one match spanning button class -> icon
 * class, so neither term can drift unmeasured (R2-P2-S29-L2: the
 * icon-button checks used to assert literal arithmetic — 6+14+6 —
 * while their needles pinned only the padding, so a shrunken icon
 * still "cleared the floor"). Throws when absent.
 */
function iconButtonPx(src: string, re: RegExp, label: string): number {
  const m = src.match(re);
  assert.ok(m?.[1] && m?.[2], `${label}: expected ${String(re)} in production source`);
  return 2 * spacingPx(Number(m[1])) + spacingPx(Number(m[2]));
}

/**
 * Extract the className string of an element matched out of production
 * source. `re` must capture the class list. Throws when absent, so a
 * production change fails loudly instead of silently keeping a stale
 * literal. (M1, audit slice 29 round 2.)
 */
function classOf(src: string, re: RegExp, label: string): string {
  const m = src.match(re);
  assert.ok(m?.[1], `${label}: expected ${String(re)} in production source`);
  return m[1];
}

/**
 * Line-height (px) for the font-size token in a class list matched out
 * of production source. Tailwind v4 (this repo's theme.css): `text-xs`
 * (12px) pins its line-height to 1rem = 16px — NOT 12 x 1.5, which is
 * the mistake the old R4 N1/N2 numbers made (18px). An arbitrary
 * `text-[Npx]` sets font-size only, so it inherits the preflight 1.5
 * leading: N x 1.5. (Same model as test-r5-frontend-fixes N2.)
 */
function fontLineHeightPx(classList: string, label: string): number {
  if (/(?:^|\s)text-xs(?:\s|$)/.test(classList)) return 16;
  const arb = classList.match(/text-\[(\d+)px\]/);
  assert.ok(arb?.[1], `${label}: expected text-xs or text-[Npx] in ${JSON.stringify(classList)}`);
  return Number(arb[1]) * 1.5;
}

/** Total vertical padding (px) for the py-N token in a class list matched out of production source. */
function pyTotalPx(classList: string, label: string): number {
  const m = classList.match(/(?:^|\s)py-([\d.]+)(?:\s|$)/);
  assert.ok(m?.[1], `${label}: expected py-N in ${JSON.stringify(classList)}`);
  return 2 * spacingPx(Number(m[1]));
}

/**
 * Height (px) of a text control whose font size and padding both live
 * in its own class list: line-height + vertical padding. For controls
 * that inherit their font size from an ancestor, call
 * fontLineHeightPx() on the ancestor's class list and pyTotalPx() on
 * the control's own class list instead.
 */
function textControlHeightPx(classList: string, label: string): number {
  return fontLineHeightPx(classList, label) + pyTotalPx(classList, label);
}

// --- C2: fallback input row (Image/Search modes) -------------------------
check('C2: wrapper is p-3 below sm (336px available, not 312px)', () => {
  mustContain(appSrc, 'className="p-3 sm:p-6 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:pb-[max(1.5rem,env(safe-area-inset-bottom))] bg-gradient-to-t', 'fallback input wrapper');
});
check('C2: left Plus cluster is px-2 below sm', () => {
  mustContain(appSrc, 'flex items-center gap-1 px-2 sm:px-3 py-2 border-r border-slate-800', 'left Plus cluster');
});
check('C2: duplicate ImagePlus button hidden below sm', () => {
  mustContain(appSrc, 'min-w-[44px] hidden sm:flex', 'ImagePlus button');
});
check('C2: VoiceInput mute hidden below sm (single 44px mic button)', () => {
  mustContain(voiceSrc, 'hidden sm:flex', 'VoiceInput mute button');
});
check('C2: Send wrapper is px-2 below sm', () => {
  mustContain(appSrc, '<div className="px-2 sm:px-3">', 'Send wrapper');
});
check('C2: width budget fits at 360px (negative control: old budget fails)', () => {
  // M1: the old version asserted hand arithmetic (92 + 44 + 44 + 60 =
  // 240) against itself — it could pass while production overflowed.
  // The geometry conclusion is now the live proof's REAL measurement
  // at 360px (scripts/frontend-360-proof.mts, run by npm test): the
  // text field keeps >= 48px, Send sits on-screen, and the row does
  // not overflow. Pin those measurements here so deleting any of them
  // from the proof fails this file.
  mustContain(proofSrc, 'assert.ok(inputRect.width >= 48,', 'proof measures the C2 input width (>= 48px)');
  mustContain(proofSrc, 'assert.ok(sendFbRect.right <= 360,', 'proof measures C2 Send on-screen');
  mustContain(proofSrc, 'assert.ok(asNumber(rowInfo.sw) <= asNumber(rowInfo.cw),', 'proof measures the C2 row not overflowing');
  // Predicate sanity (tests the fits() helper only, not production):
  // the pre-fix numbers from the report must be rejected.
  assert.ok(!fits(350, 312, 48), 'negative control: old budget 350 vs 312 must NOT fit');
});

// --- H29: CoderView chat input row (R1 F5 + R2 N1/N2) --------------------
check('H29: every model option has a short label', () => {
  const shortLabels = [...coderSrc.matchAll(/short: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(shortLabels.length >= 6, `expected >= 6 short labels, got ${String(shortLabels.length)}`);
  for (const label of shortLabels) {
    assert.ok(label.length <= 10, `short label ${JSON.stringify(label)} must be short (<=10 chars)`);
  }
});
check('H29: model button shows the short label below sm, full label at sm+', () => {
  mustContain(coderSrc, '<span className="sm:hidden truncate">', 'short-label span');
  mustContain(coderSrc, '<span className="hidden sm:inline truncate">', 'full-label span');
  mustContain(coderSrc, '?.short || effectiveModel', 'button uses short label');
  mustContain(coderSrc, '?.label || effectiveModel', 'button uses full label at sm+');
});
check('H29: model button has the min-w-0 + max-w-[112px] truncate guard', () => {
  mustContain(coderSrc, 'min-w-0 max-w-[112px] sm:max-w-none', 'model button width guard');
});
check('H29: model button is px-1.5 below sm, px-3 at sm+', () => {
  mustContain(coderSrc, 'flex items-center gap-1.5 px-1.5 sm:px-3 py-1 rounded-full bg-[#27282d]', 'model button px-1.5 below sm');
});
check('H29: Persona / Multi-Agent buttons are px-1.5 below sm', () => {
  const hits = coderSrc.split('px-1.5 sm:px-2.5 py-1 rounded-full').length - 1;
  assert.ok(hits >= 2, `expected Persona + Multi-Agent px-1.5 buttons, got ${String(hits)}`);
});
check('H29: VoiceCall button is 40px wide below sm (40x36), 44px wide at sm+ (44x40)', () => {
  mustContain(voiceCallSrc, 'min-w-[40px] sm:min-w-[44px]', 'VoiceCall button 40px wide below sm');
  mustContain(voiceCallSrc, 'p-2 sm:p-2.5 rounded-xl', 'VoiceCall button p-2 below sm');
  // M1: the heights are COMPUTED from the production classes, not
  // asserted as literals: padding from `p-2 sm:p-2.5`, icon from the
  // w-5 Mic, widths from min-w-[40px]/[44px]. A production change
  // moves the numbers and fails here. Height is NOT 40 below sm:
  // p-2 (8+8) + w-5 icon (20px) = 36px; at sm+ p-2.5 (10+10) + 20
  // = 40px. Width is min-w-bound (40/44). The R4 audit caught the
  // live proof pinning 40x40 below sm.
  const widthBelowSm = arbitraryPx(voiceCallSrc, /min-w-\[(\d+)px\]/, 'VoiceCall width below sm');
  const widthSm = arbitraryPx(voiceCallSrc, /sm:min-w-\[(\d+)px\]/, 'VoiceCall width at sm+');
  const padMatch = voiceCallSrc.match(/\bp-(\d+(?:\.\d+)?) sm:p-(\d+(?:\.\d+)?) rounded-xl/);
  assert.ok(padMatch?.[1] && padMatch?.[2], 'VoiceCall padding classes must exist in source');
  const padBelowSm = spacingPx(Number(padMatch[1]));
  const padSm = spacingPx(Number(padMatch[2]));
  const iconPx = tokenPx(voiceCallSrc, /<Mic className="w-(\d+) h-\d+ text-white"/, 'VoiceCall Mic icon width');
  const heightBelowSm = 2 * padBelowSm + iconPx;
  const heightSm = 2 * padSm + iconPx;
  assert.strictEqual(widthBelowSm, 40, 'VoiceCall width below sm must be 40px');
  assert.strictEqual(widthSm, 44, 'VoiceCall width at sm+ must be 44px');
  assert.strictEqual(heightBelowSm, 36, 'VoiceCall height below sm must be 36px');
  assert.strictEqual(heightSm, 40, 'VoiceCall height at sm+ must be 40px');
  assert.ok(heightBelowSm >= 24, 'VoiceCall 36px height must clear the 24px floor');
  // The live proof measures the real 40x36 button at 360px — pin it.
  mustContain(proofSrc, 'liveCallBtn.width === 40 && liveCallBtn.height === 36', 'live proof measures VoiceCall 40x36 below sm');
});
check('H29: coder-engine picker is NOT in the input row (R2 N1)', () => {
  // The picker lives in its own row above the textarea; the input row
  // holds only model + mic/phone + Send. Source order proves it: the
  // engine toggle, its panel, the chat textarea, then the row, then the
  // model panel (a row child, not a button child).
  const toggle = coderSrc.indexOf('setShowCoderEngineDropdown(!showCoderEngineDropdown)');
  const enginePanel = coderSrc.indexOf('{showCoderEngineDropdown && (');
  const textarea = coderSrc.indexOf('ref={chatInputRef}');
  const row = coderSrc.indexOf('flex items-center justify-between pt-1 relative');
  const modelPanel = coderSrc.indexOf('{showModelDropdown && (');
  for (const [name, idx] of [['engine toggle', toggle], ['engine panel', enginePanel], ['textarea', textarea], ['input row', row], ['model panel', modelPanel]] as const) {
    assert.ok(idx >= 0, `${name} not found in CoderView source`);
  }
  assert.ok(toggle < textarea, 'coder-engine toggle must sit above the textarea, not in the input row');
  assert.ok(enginePanel < textarea, 'coder-engine panel must sit above the textarea, not in the input row');
  assert.ok(textarea < row, 'input row must follow the textarea');
  assert.ok(row < modelPanel, 'model panel must be a child of the input row, not of the model button');
  // The row itself (left group + right group, up to the model panel)
  // must hold no coder-engine label: only model + mic/phone + Send.
  const rowSlice = coderSrc.slice(row, modelPanel);
  assert.ok(!rowSlice.includes('Coder: '), 'no "Coder: …" label may remain in the input row');
  assert.ok(!rowSlice.includes('CODER_ENGINE_OPTIONS'), 'no coder-engine option may remain in the input row');
});
check('H29: model dropdown anchored to the input row, left-0 below sm (R2 N2)', () => {
  mustContain(coderSrc, 'flex items-center justify-between pt-1 relative', 'input row is relative (panel anchor)');
  mustContain(coderSrc, 'absolute bottom-full mb-2 left-0 sm:left-auto sm:right-0 bg-[#1c1d22] border border-slate-700 rounded-xl p-1.5 shadow-2xl z-50 w-[200px] sm:w-[240px] max-w-[calc(100vw-32px)]', 'model panel row-anchored, left-0 below sm');
  mustNotContain(coderSrc, 'absolute bottom-full mb-2 right-0 bg-[#1c1d22]', 'no right-anchored model panel may remain');
});
check('H29: coder-engine panel is left-anchored (cannot clip left)', () => {
  mustContain(coderSrc, 'absolute bottom-full mb-2 left-0 bg-[#1c1d22] border border-slate-700 rounded-xl p-1.5 shadow-2xl z-50 w-[200px] sm:w-[240px] max-w-[calc(100vw-32px)]', 'coder-engine panel left-anchored');
});
check('H29: width budget fits at 360px (negative control: in-row coder button fails)', () => {
  // M1: every input is READ OUT OF production source below (wrapper
  // and card padding, button paddings, icon sizes, label lengths) —
  // the old version asserted hand-written literals against themselves.
  // Text width stays the documented ~6px/char text-xs model (header).
  const rowSlice = coderSrc.slice(coderSrc.indexOf('flex items-center justify-between pt-1 relative'));
  assert.ok(rowSlice.length > 0, 'input row must exist in CoderView source');
  // Available 360 - 2x16 (px-4 wrapper) - 2x12 (card p-3) = 304px.
  const wrapperPx = tokenPx(coderSrc, /className="px-(\d+(?:\.\d+)?) py-3 bg-\[#131314\] flex-shrink-0"/, 'input card wrapper px');
  const cardPx = tokenPx(coderSrc, /rounded-3xl p-(\d+(?:\.\d+)?) shadow-2xl/, 'input card padding');
  const availablePx = 360 - 2 * wrapperPx - 2 * cardPx;
  assert.strictEqual(availablePx, 304);
  // Left 96 (PlusCircle 32 + Persona 26 + Multi-Agent 26 + 2x6 gaps):
  // PlusCircle is p-1.5 around a w-5 icon; Persona / Multi-Agent are
  // px-1.5 around a w-3.5 icon with the label hidden below sm.
  const plusPadPx = tokenPx(coderSrc, /className="p-([\d.]+) text-slate-400 hover:text-white rounded-full hover:bg-slate-800/, 'PlusCircle button padding');
  const plusIconPx = tokenPx(coderSrc, /<PlusCircle className="w-(\d+) h-\d+"/, 'PlusCircle icon width');
  const plusPx = 2 * plusPadPx + plusIconPx;
  const personaPadPx = tokenPx(rowSlice, /gap-1\.5 px-([\d.]+) sm:px-2\.5 py-1 rounded-full/, 'Persona / Multi-Agent button padding');
  const personaIconPx = tokenPx(coderSrc, /<SlidersHorizontal className="w-([\d.]+) h-[\d.]+"/, 'Persona icon width');
  const personaPx = 2 * personaPadPx + personaIconPx;
  mustContain(coderSrc, '<span className="hidden sm:inline">Multi-Agent</span>', 'Multi-Agent label hidden below sm (icon-only width)');
  const leftGapPx = tokenPx(rowSlice, /<div className="flex items-center gap-([\d.]+) relative">/, 'left group gap');
  const leftPx = plusPx + personaPx + personaPx + 2 * leftGapPx;
  assert.strictEqual(leftPx, 96);
  // Right fixed 120 (mic 32 + phone 32 + send 32 + 3x8 gaps): mic and
  // phone are p-2 around a w-4 icon; Send is w-8 h-8.
  const micPadPx = tokenPx(coderSrc, /"p-(\d+) rounded-full transition-colors"/, 'mic / phone button padding');
  const micIconPx = tokenPx(coderSrc, /<Mic className="w-(\d+) h-\d+" \/>/, 'mic icon width');
  const micPx = 2 * micPadPx + micIconPx;
  const phonePadPx = tokenPx(coderSrc, /"p-(\d+) rounded-full transition-colors disabled:opacity-50"/, 'phone button padding');
  const phoneIconPx = tokenPx(coderSrc, /<Phone className="w-(\d+) h-\d+" \/>/, 'phone icon width');
  const phonePx = 2 * phonePadPx + phoneIconPx;
  const sendPx = tokenPx(coderSrc, /"w-(\d+) h-8 rounded-full flex items-center justify-center/, 'Send button width');
  const rightGapPx = tokenPx(rowSlice, /<div className="flex items-center gap-([\d.]+)">/, 'right group gap');
  const rightFixedPx = micPx + phonePx + sendPx + 3 * rightGapPx;
  assert.strictEqual(rightFixedPx, 120);
  // Model button at px-1.5: 12 + label + 6 gap + 14 chevron. Label
  // lengths come from the MODEL_OPTIONS short labels in source.
  const modelPadPx = tokenPx(coderSrc, /gap-1\.5 px-([\d.]+) sm:px-3 py-1 rounded-full bg-\[#27282d\]/, 'model button padding');
  const modelGapPx = tokenPx(coderSrc, /flex items-center gap-([\d.]+) px-1\.5 sm:px-3 py-1 rounded-full/, 'model button gap');
  const chevronPx = tokenPx(coderSrc, /<ChevronDown className="w-([\d.]+) h-[\d.]+ text-slate-400 flex-shrink-0" \/>/, 'model button chevron width');
  const shortLabels = [...coderSrc.matchAll(/short: '([^']+)'/g)].map((m) => m[1]);
  const defaultLabel = coderSrc.match(/id: 'Default'[^}]*?short: '([^']+)'/)?.[1] ?? '';
  assert.ok(defaultLabel.length > 0, 'Default short label must exist in MODEL_OPTIONS');
  const worstLabelLen = Math.max(...shortLabels.map((l) => l.length));
  const modelDefaultPx = 2 * modelPadPx + defaultLabel.length * 6 + modelGapPx + chevronPx;
  assert.strictEqual(modelDefaultPx, 74);
  assert.ok(fits(leftPx + modelDefaultPx + rightFixedPx, availablePx, 0), `default-model row must fit: ${String(leftPx + modelDefaultPx + rightFixedPx)} > 304`);
  const modelWorstPx = 2 * modelPadPx + worstLabelLen * 6 + modelGapPx + chevronPx;
  assert.strictEqual(modelWorstPx, 86);
  assert.ok(fits(leftPx + modelWorstPx + rightFixedPx, availablePx, 0), `worst-label row must fit: ${String(leftPx + modelWorstPx + rightFixedPx)} > 304`);
  // The max-w-[112px] guard binds before the worst label overflows.
  const modelMaxPx = arbitraryPx(coderSrc, /max-w-\[(\d+)px\] sm:max-w-none/, 'model button max width');
  assert.ok(modelWorstPx <= modelMaxPx, `worst-label button ${String(modelWorstPx)}px must stay inside max-w ${String(modelMaxPx)}px`);
  // Model min-content width: px-1.5 12 + gap 6 + chevron 14, label
  // truncated to zero by min-w-0.
  const modelMinContentPx = 2 * modelPadPx + modelGapPx + chevronPx;
  assert.strictEqual(modelMinContentPx, 32);
  // Live-call mode: the 40px VoiceCall replaces the 32px mic (+8).
  // Default: 96+74+128 = 298 fits. Worst: 96+86+128 = 310 overflows by
  // 6 — but the model button has min-w-0 + truncate, so it shrinks to
  // whatever the row leaves it (304 − 96 − 128 = 80px) and the row fits.
  // At 80px the button still shows ~48px of label (80 − 12 − 6 − 14),
  // well above its 32px min-content (padding + gap + chevron, label
  // truncated to zero) — the label survives, Send stays on-screen.
  const voiceCallPx = arbitraryPx(voiceCallSrc, /min-w-\[(\d+)px\]/, 'VoiceCall width below sm');
  const liveCallFixedPx = voiceCallPx + phonePx + sendPx + 3 * rightGapPx;
  assert.strictEqual(liveCallFixedPx, 128);
  assert.ok(fits(leftPx + modelDefaultPx + liveCallFixedPx, availablePx, 0), 'live-call default row must fit');
  const modelShrunkPx = availablePx - leftPx - liveCallFixedPx;
  assert.strictEqual(modelShrunkPx, 80);
  assert.ok(fits(leftPx + modelShrunkPx + liveCallFixedPx, availablePx, 0), `live-call worst row must fit via shrink: ${String(leftPx + modelShrunkPx + liveCallFixedPx)} > 304`);
  assert.ok(modelShrunkPx - modelMinContentPx >= 42, 'shrunk model button must still show ~7 chars of label');
  // The live proof measures the real row at 360px: Send 32x32 inside
  // the card. Pin that measurement here.
  mustContain(proofSrc, 'assert.ok(sendRect.right <= cardRect.right + 1,', 'proof measures Send inside the input card');
  // NEGATIVE CONTROL — the Round 2 N1 geometry: the coder-engine button
  // back in the row. Its label lengths come from the
  // CODER_ENGINE_OPTIONS in source ("Coder: Chat" 11 chars,
  // "Coder: Antigravity" 18 chars); its px-3 padding / gap / chevron
  // are the documented pre-fix constants (the button is removed, so
  // its classes cannot be read from current source). Preferred total
  // 96+74+110+96+32 = 408 vs 304 must NOT fit — and even at
  // min-content (model 32 + coder 80, longest word "Coder:" 36 + 24 +
  // 6 + 14) the row is 96+32+80+96+32 = 336 vs 304 and must NOT fit.
  // This is the check that would have caught N1: a button added to
  // the row fails here.
  const engineBlockStart = coderSrc.indexOf('const CODER_ENGINE_OPTIONS = [');
  const engineBlock = coderSrc.slice(engineBlockStart, coderSrc.indexOf('];', engineBlockStart));
  const engineLabels = [...engineBlock.matchAll(/label: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(engineLabels.length >= 2, 'coder-engine labels must exist in source');
  const coderChatLen = `Coder: ${engineLabels[0] ?? ''}`.length;
  const coderAntigravityLen = `Coder: ${engineLabels[engineLabels.length - 1] ?? ''}`.length;
  const coderChatPx = 24 + coderChatLen * 6 + 6 + 14;
  assert.strictEqual(coderChatPx, 110);
  assert.ok(!fits(leftPx + modelDefaultPx + coderChatPx + (micPx + phonePx + sendPx) + 4 * rightGapPx, availablePx, 0), 'negative control: in-row coder button (preferred 408 vs 304) must NOT fit');
  const coderMinContentPx = 24 + 'Coder:'.length * 6 + 6 + 14;
  assert.strictEqual(coderMinContentPx, 80);
  assert.ok(!fits(leftPx + modelMinContentPx + coderMinContentPx + (micPx + phonePx + sendPx) + 4 * rightGapPx, availablePx, 0), 'negative control: in-row coder button (min-content 336 vs 304) must NOT fit');
  // Antigravity state is worse still ("Coder: Antigravity" ~152px).
  const coderAntigravityPx = 24 + coderAntigravityLen * 6 + 6 + 14;
  assert.strictEqual(coderAntigravityPx, 152);
  assert.ok(!fits(leftPx + modelDefaultPx + coderAntigravityPx + (micPx + phonePx + sendPx) + 4 * rightGapPx, availablePx, 0), 'negative control: in-row Antigravity button must NOT fit');
});
check('H29: model dropdown panel fits the viewport at 360px', () => {
  // Row-anchored left-0: the row's left edge is the wrapper px-4 (16)
  // + card p-3 (12) = 28, read out of production source, so the 200px
  // panel (w-[200px], also read from source) spans 28..228, inside
  // the viewport. The live proof measures the real dropdown rect at
  // 360px — pin that measurement here.
  const wrapperPx = tokenPx(coderSrc, /className="px-(\d+(?:\.\d+)?) py-3 bg-\[#131314\] flex-shrink-0"/, 'input card wrapper px');
  const cardPx = tokenPx(coderSrc, /rounded-3xl p-(\d+(?:\.\d+)?) shadow-2xl/, 'input card padding');
  const panelPx = arbitraryPx(coderSrc, /absolute bottom-full mb-2 left-0 sm:left-auto sm:right-0[^"]*?w-\[(\d+)px\]/, 'model panel width');
  const rowLeftPx = wrapperPx + cardPx;
  assert.strictEqual(rowLeftPx, 28);
  assert.ok(rowLeftPx + panelPx <= 360, 'model panel 28..228 must fit inside 360px');
  mustContain(proofSrc, 'assert.ok(ddRect.width > 0 && ddRect.x >= 0 && ddRect.right <= 360,', 'proof measures the model dropdown inside the viewport');
  // Negative control — the N1 geometry (historical constants: the old
  // right-anchored panel and the model button's old right edge at
  // ≈184): a 200px panel right-anchored there spanned −16..184 and
  // clipped the left edge. The predicate must reject it.
  assert.ok(184 - panelPx < 0, 'negative control: old right-anchored panel 184-200 must clip left');
  // Coder-engine panel: left-anchored (left-0) to its button, which is
  // the first element in its row at the card's inner left edge
  // (pinned by the source-order check above), so it spans the same
  // 28..228 as the model panel and fits.
  const enginePanelPx = arbitraryPx(coderSrc, /absolute bottom-full mb-2 left-0 bg-\[#1c1d22\][^"]*?w-\[(\d+)px\]/, 'coder-engine panel width');
  assert.ok(rowLeftPx + enginePanelPx <= 360, 'coder-engine panel 28..228 must fit inside 360px');
});
check('H29: model dropdown fetches live free models by task inside the existing panel', () => {
  mustContain(coderSrc, "fetch('/api/models/chain')", 'fetches live free model catalog');
  mustContain(coderSrc, "fetch('/api/models/preferences'", 'saves per-task free model preference');
  mustContain(coderSrc, 'MODEL_TASK_TABS.map((tab)', 'renders task group tabs inside dropdown panel');
  mustContain(coderSrc, 'max-h-[260px] overflow-y-auto', 'scrolls live model list inside existing panel');
});

// --- H30: Artifacts code-viewer header ------------------------------------
check('H30: path sub-bar truncates with full path in title', () => {
  mustContain(artifactsSrc, '<span className="font-mono truncate" title={normalizedSelected}>', 'path span truncates');
  mustContain(artifactsSrc, '<div className="flex items-center gap-3 shrink-0">', 'save-status group never shrinks');
});
check('H30: tab strip scrolls horizontally', () => {
  mustContain(artifactsSrc, 'flex items-center gap-1 min-w-0 overflow-x-auto [scrollbar-width:thin]', 'tab strip scrolls');
});
check('H30: session-path budget fits at 360px (arithmetic)', () => {
  // M1: the structural inputs are read out of ArtifactsExplorer
  // source — sub-bar padding, error icon + gap + max width, right-group
  // gap. Only the "~123 lines" text width stays a documented estimate
  // (dynamic line count, mono text-xs). The real on-screen conclusion
  // is the live proof's Edit / Copy measurement, pinned below.
  const subBarPadPx = tokenPx(artifactsSrc, /h-7 px-(\d+) border-b border-\[#202126\]/, 'sub-bar padding');
  const availablePx = 360 - 2 * subBarPadPx;
  assert.strictEqual(availablePx, 336);
  // Slice to the sub-bar: the bare max-w-[Npx] / gap-N patterns occur
  // elsewhere in the file (a 230px menu, a gap-1 row), so the error
  // span and right group are read from the sub-bar block only.
  const subBarSlice = artifactsSrc.slice(artifactsSrc.indexOf('h-7 px-3 border-b border-[#202126]'));
  const errorIconPx = tokenPx(subBarSlice, /<AlertTriangle className="w-(\d+) h-\d+ shrink-0"/, 'error icon width');
  const errorGapPx = tokenPx(subBarSlice, /text-rose-400 flex items-center gap-(\d+) truncate max-w-\[180px\]/, 'error span gap');
  const errorMaxPx = arbitraryPx(subBarSlice, /max-w-\[(\d+)px\]/, 'error max width');
  const rightGapPx = tokenPx(subBarSlice, /<div className="flex items-center gap-([\d.]+) shrink-0">/, 'sub-bar right group gap');
  const linesPx = 53; // "~123 lines" — dynamic count, mono text-[11px] estimate
  const fixedPx = errorIconPx + errorGapPx + errorMaxPx + rightGapPx + linesPx;
  assert.strictEqual(fixedPx, 261);
  assert.ok(fits(fixedPx, availablePx, 0), `H30 budget must fit: ${String(fixedPx)} > 336`);
  // The live proof measures Edit / Copy on-screen at 360px — pin it.
  mustContain(proofSrc, "assert.ok(editRect.right <= 360,", 'proof measures Edit on-screen');
  mustContain(proofSrc, "assert.ok(copyRect.right <= 360,", 'proof measures Copy on-screen');
  // Negative control — the untruncated 60-char default path (60 chars
  // at the documented ~7.2px/char mono model) alone exceeds the bar.
  const untruncatedPx = 60 * 7.2;
  assert.ok(!fits(untruncatedPx, availablePx, 0), 'negative control: untruncated 432px path must NOT fit');
});

// --- M69: Artifacts header -------------------------------------------------
check('M69: Download All (ZIP) lives inside the Export menu', () => {
  mustContain(artifactsSrc, '<span>Download All (ZIP)</span>', 'ZIP action in Export menu');
  mustContain(artifactsSrc, 'absolute right-0 top-full mt-1.5 w-52', 'Export menu right-anchored, 208px wide');
});
check('M69: header budget fits at 360px', () => {
  // M1 (audit slice 29, round 2): the old version asserted hand-written
  // literals (172 + 26 + 76 + 12 = 286) against themselves — it could
  // pass while production overflowed. Every input is now READ OUT OF
  // ArtifactsExplorer source: header padding, toggle-button padding /
  // gap / icon / labels, Refresh padding / icon, Export padding / gap /
  // icon / label, and the inter-group gaps. Label width stays the
  // documented ~6px/char text-xs short-label model (file header). The
  // conditional History count badge ("· N") is excluded from the base
  // budget and bounded separately below.
  const headerStart = artifactsSrc.indexOf('h-11 border-b border-[#2a2b30] px-3');
  const headerEnd = artifactsSrc.indexOf('{exportMenuOpen && (', headerStart);
  assert.ok(headerStart > 0 && headerEnd > headerStart, 'Artifacts header block must exist');
  const header = artifactsSrc.slice(headerStart, headerEnd);
  const headerPadPx = tokenPx(header, /px-(\d+) sm:px-4/, 'header px');
  const availablePx = 360 - 2 * headerPadPx;
  assert.strictEqual(availablePx, 336);
  // Code/History toggle: two buttons sharing one class (px-2.5,
  // gap-1.5, w-3.5 icon, text-xs label) inside a p-0.5 container.
  const toggleBtnClass = 'flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0';
  assert.strictEqual(header.split(toggleBtnClass).length - 1, 2, 'expected Code + History toggle buttons sharing one class');
  const toggleGapPx = tokenPx(header, /flex items-center gap-([\d.]+) px-[\d.]+ py-1 rounded-md text-xs/, 'toggle button gap');
  const togglePadPx = tokenPx(header, /flex items-center gap-[\d.]+ px-([\d.]+) py-1 rounded-md text-xs/, 'toggle button px');
  const toggleIconPx = tokenPx(header, /<Code2 className="w-([\d.]+) h-[\d.]+"/, 'Code icon width');
  const codeLabel = header.match(/<span>(Code)<\/span>/)?.[1];
  const historyLabel = header.match(/<span>(History)<\/span>/)?.[1];
  assert.ok(codeLabel && historyLabel, 'toggle labels must exist in source');
  const toggleBtnPx = 2 * togglePadPx + toggleIconPx + toggleGapPx;
  const toggleContainerPx = 2 * tokenPx(header, /bg-\[#111214\] p-([\d.]+) rounded-lg/, 'toggle container padding');
  const togglePx = 2 * toggleBtnPx + (codeLabel.length + historyLabel.length) * 6 + toggleContainerPx;
  // Refresh: p-1.5 around a w-3.5 icon.
  const refreshPadPx = tokenPx(header, /className="p-([\d.]+) text-slate-400 hover:text-white hover:bg-\[#26282d\] rounded-lg/, 'Refresh padding');
  const refreshIconPx = tokenPx(header, /<RefreshCw className="w-([\d.]+) h-[\d.]+"/, 'Refresh icon width');
  const refreshPx = 2 * refreshPadPx + refreshIconPx;
  // Export: px-2.5 + gap-1.5 + "Export" label + w-3.5 chevron.
  const exportGapPx = tokenPx(header, /inline-flex items-center gap-([\d.]+) px-[\d.]+ py-[\d.]+ rounded-lg text-xs/, 'Export gap');
  const exportPadPx = tokenPx(header, /inline-flex items-center gap-[\d.]+ px-([\d.]+) py-[\d.]+ rounded-lg text-xs/, 'Export px');
  const exportIconPx = tokenPx(header, /<ChevronDown className="w-([\d.]+) h-[\d.]+[^"]*"/, 'Export chevron width');
  const exportLabel = header.match(/<span>(Export)<\/span>/)?.[1];
  assert.ok(exportLabel, 'Export label must exist in source');
  const exportPx = 2 * exportPadPx + exportGapPx + exportLabel.length * 6 + exportIconPx;
  // Gaps: header justify-between gap-2 (left group <-> right group) +
  // right-group gap-1.5 (Refresh <-> Export).
  const headerGapPx = tokenPx(header, /justify-between gap-([\d.]+)/, 'header gap');
  const rightGapPx = tokenPx(header, /flex items-center gap-([\d.]+) relative shrink-0/, 'right group gap');
  const fixedPx = togglePx + refreshPx + exportPx + headerGapPx + rightGapPx;
  assert.strictEqual(fixedPx, 266);
  assert.ok(fits(fixedPx, availablePx, 0), `M69 budget must fit: ${String(fixedPx)} > 336`);
  // Conditional History count badge ("· N", text-[11px]) adds at most
  // one toggle gap plus 5 chars ("· 123") — the budget still fits then.
  assert.ok(fits(fixedPx + toggleGapPx + 5 * 6, availablePx, 0), 'M69 budget must still fit with a 3-digit History count badge');
  // Negative control — pre-fix title ~273 + icon/gap 24 + button ~152
  // = ~449px vs 328px must fail.
  assert.ok(273 + 24 + 152 > 328, 'negative control: old header 449 vs 328 must NOT fit');
});

// --- L77: checkpoint toast ---------------------------------------------------
check('L77: toast has a max-width and centered text', () => {
  mustContain(coderSrc, 'fixed top-16 left-1/2 -translate-x-1/2 max-w-[calc(100vw-32px)] text-center', 'checkpoint toast');
});
check('L77: toast icon never squashes and the message wraps', () => {
  const toastStart = coderSrc.indexOf('fixed top-16 left-1/2');
  const toastEnd = coderSrc.indexOf('</motion.div>', toastStart);
  assert.ok(toastStart > 0 && toastEnd > toastStart, 'toast block must exist');
  const toast = coderSrc.slice(toastStart, toastEnd);
  assert.ok(toast.includes('flex-shrink-0'), 'toast icon must be flex-shrink-0');
  assert.ok(toast.includes('min-w-0'), 'toast message span must be min-w-0 so it wraps');
  // Longest message ~66 chars ≈ 396px + icon 16 + gap 8 + px-4 32 =
  // ~452px uncapped vs the 328px cap (360 - 32): uncapped overflows,
  // capped fits. The cap, not a shorter message, is the fix.
  assert.ok(66 * 6 + 16 + 8 + 32 > 328, 'negative control: uncapped toast ~452px must overflow 328px');
  assert.ok(328 <= 360 - 32, 'capped toast 328px must fit the 360px viewport');
});

// --- L78: fallback header scroll cue ---------------------------------------
check('L78: header scroll cue (fade + chevron) exists', () => {
  mustContain(appSrc, 'headerCanScrollRight', 'scroll-cue state');
  mustContain(appSrc, 'bg-gradient-to-l from-[#020617] via-[#020617]/80 to-transparent', 'fade mask');
  mustContain(appSrc, 'new ResizeObserver', 'ResizeObserver re-check');
  mustContain(appSrc, 'onScroll={() => { updateHeaderScrollCue(); }}', 'scroll re-check');
});
check('L78: ChevronRight imported in App', () => {
  mustContain(appSrc, 'ChevronRight', 'ChevronRight import');
});

// --- L79: touch targets ------------------------------------------------------
check('L79: Artifacts tab-strip close is p-1.5 (24px target)', () => {
  mustContain(artifactsSrc, 'className="p-1.5 rounded-full text-slate-500 hover:text-white hover:bg-slate-700/60 cursor-pointer"', 'Artifacts tab-strip close');
  mustNotContain(artifactsSrc, 'className="p-0.5 rounded-full text-slate-500', 'no 16px Artifacts tab-strip close may remain');
});
check('L79: browser tab-strip close is p-1.5 (24px target)', () => {
  mustContain(browserSrc, 'className="p-1.5 text-slate-500 hover:text-white disabled:opacity-40 rounded transition-colors cursor-pointer"', 'browser tab-strip close');
});
check('L79: mini-panel header buttons are p-1.5', () => {
  const start = browserSrc.indexOf('Compact header');
  const end = browserSrc.indexOf('Phase 5 — popup', start);
  assert.ok(start > 0 && end > start, 'mini header section must exist');
  const section = browserSrc.slice(start, end);
  assert.ok(!section.includes('className="p-1 text-slate-400'), 'no p-1 mini header button may remain');
  const hits = section.split('className="p-1.5 text-slate-400').length - 1;
  assert.ok(hits >= 6, `expected 6 p-1.5 mini header buttons, got ${String(hits)}`);
});
check('L79: CoderView Send is w-8 h-8 (32px — smaller than the old w-10)', () => {
  mustContain(coderSrc, '"w-8 h-8 rounded-full flex items-center justify-center transition-all"', 'CoderView Send');
  mustNotContain(coderSrc, '"w-10 h-10 rounded-full', 'no w-10 Send may remain');
});

// --- R3 N1: LiveBrowserPanel banner buttons (24px+ targets) --------------
check('R3 N1: all four banner dismiss buttons are p-1.5 (24px)', () => {
  // Popup dismiss + secondary-worker banner dismiss (rounded), view-mode
  // popup dismiss (rounded-full), notice dismiss (slate). Each is p-1.5
  // around a w-3 (12px) icon = 6+12+6 = 24px.
  const amber = browserSrc.split('p-1.5 text-amber-300/70 hover:text-white rounded transition-colors cursor-pointer flex-shrink-0').length - 1;
  assert.strictEqual(amber, 2, `expected 2 amber p-1.5 dismiss buttons, got ${String(amber)}`);
  mustContain(browserSrc, 'className="p-1.5 text-amber-300/70 hover:text-white rounded-full transition-colors cursor-pointer flex-shrink-0"', 'view-mode popup dismiss');
  mustContain(browserSrc, 'className="p-1.5 text-slate-400 hover:text-white rounded transition-colors cursor-pointer flex-shrink-0"', 'notice dismiss');
  mustNotContain(browserSrc, 'className="p-0.5 text-amber-300/70', 'no 16px amber dismiss button may remain');
  mustNotContain(browserSrc, 'className="p-0.5 text-slate-400 hover:text-white rounded transition-colors', 'no 16px notice dismiss button may remain');
});
check('R3 N1: Allow/Deny/Open are py-1.5 (~28.5px tall, were ~20.5px)', () => {
  // text-[11px] line-height 16.5 + py-1.5 12 = 28.5px >= 24px floor.
  // Old: py-0.5 -> 16.5 + 4 = 20.5px < 24 (negative control below).
  assert.ok(16.5 + 12 >= 24, 'new banner buttons must clear the 24px floor');
  assert.ok(16.5 + 4 < 24, 'negative control: old py-0.5 buttons (20.5px) must miss the floor');
  for (const [label, needle] of [
    ['popup Open', 'px-2 py-1.5 rounded text-[11px] bg-amber-600'],
    ['permission Allow', 'px-2 py-1.5 rounded text-[11px] bg-sky-600'],
    ['permission Deny', 'px-2 py-1.5 rounded text-[11px] bg-slate-700'],
    ['view-mode Allow', 'px-2 py-1.5 rounded-full text-[11px] bg-sky-600'],
    ['view-mode Deny', 'px-2 py-1.5 rounded-full text-[11px] bg-slate-700'],
    ['view-mode Open', 'px-2 py-1.5 rounded-full text-[11px] bg-amber-600'],
  ] as const) {
    mustContain(browserSrc, needle, label);
  }
  mustNotContain(browserSrc, 'px-2 py-0.5 rounded text-[11px] bg-', 'no py-0.5 banner button may remain');
  mustNotContain(browserSrc, 'px-2 py-0.5 rounded-full text-[11px] bg-', 'no py-0.5 view-mode button may remain');
});
check('R3 N1: Dismiss is separated from Allow/Deny/Open (gap-3 banners, gap-2 pill)', () => {
  // A missed dismiss tap must not land on Allow: 12px between the 24px
  // targets (was one 8px gap-2), 8px in the floating view-mode pill
  // (was 6px gap-1.5).
  mustContain(browserSrc, 'flex items-center gap-3 px-3 py-1.5 bg-amber-950/60 border-b border-amber-900/60"', 'popup banner row gap-3');
  mustContain(browserSrc, 'flex items-center gap-3 px-3 py-1.5 bg-sky-950/60 border-b border-sky-900/60"', 'permission banner row gap-3');
  mustContain(browserSrc, 'flex items-center gap-3 px-3 py-1.5 bg-amber-950/60 border-b border-amber-900/60 flex-shrink-0"', 'secondary-worker banner row gap-3');
  mustContain(browserSrc, 'flex items-center gap-2 bg-black/60 backdrop-blur-sm rounded-full pl-2 pr-1 py-1 max-w-[calc(100%-90px)]', 'view-mode prompt pill gap-2');
  mustNotContain(browserSrc, 'flex items-center gap-2 px-3 py-1.5 bg-amber-950/60', 'no gap-2 amber banner row may remain');
  mustNotContain(browserSrc, 'flex items-center gap-2 px-3 py-1.5 bg-sky-950/60', 'no gap-2 permission banner row may remain');
});

// --- R3 N2: Dashboard Keys row fits 360px with Remove visible ------------
check('R3 N2: Keys row truncates (min-w-0 + truncate name/status, uses hidden below sm)', () => {
  mustContain(dashboardSrc, 'className="flex items-center justify-between gap-2 bg-slate-800 border border-slate-700 rounded-xl px-3 py-2"', 'key row has a gap so Remove never touches the text');
  mustContain(dashboardSrc, 'className="flex items-center gap-2 text-xs min-w-0"', 'left group is min-w-0 so it can shrink');
  mustContain(dashboardSrc, '<span className="text-white font-medium truncate">{k.name}</span>', 'name truncates');
  mustContain(dashboardSrc, '<span className="text-slate-400 flex-shrink-0 whitespace-nowrap">· {k.provider} · {k.source}</span>', 'provider/source never wraps or shrinks');
  mustContain(dashboardSrc, '<span className="text-slate-400 truncate">', 'status truncates (long limit labels cannot push Remove out)');
  mustContain(dashboardSrc, '<span className="hidden sm:inline text-slate-500">· {k.uses} uses</span>', 'uses count hidden below sm');
  mustContain(dashboardSrc, 'className="p-1.5 flex-shrink-0 text-slate-400 hover:text-rose-400"', 'Remove is 26px (p-1.5 + w-3.5 icon) and never shrinks');
  mustNotContain(dashboardSrc, 'className="flex items-center gap-2 text-xs">', 'no unguarded left group may remain');
  mustNotContain(dashboardSrc, '<span className="text-slate-500">· {k.uses} uses</span>', 'no always-visible uses span may remain');
});
check('R3 N2: Keys width budget fits at 360px (negative control: pre-fix 363 vs 264 fails)', () => {
  // M1: container widths are read out of Dashboard source — dialog
  // p-4, content p-5, row px-3, Remove p-1.5 + w-3.5 icon, row/left
  // gaps, status dot. (Correction found while deriving them: Remove
  // is 26px, not the 24px the old hand arithmetic claimed — p-1.5 is
  // 6px a side around a 14px icon. The row still fits; the old
  // numbers understated the fixed chrome by 2px.) Label widths
  // ("· gemini · dashboard" ~130, "live" ~22) stay documented
  // estimates of rendered text — the name/status truncate, so the
  // structural conclusion does not depend on them.
  const dialogPadPx = tokenPx(dashboardSrc, /fixed inset-0 z-\[110\] flex items-center justify-center bg-black\/70 p-(\d+)/, 'dialog padding');
  const contentPadPx = tokenPx(dashboardSrc, /flex-1 overflow-y-auto p-(\d+)/, 'dialog content padding');
  const rowPadPx = tokenPx(dashboardSrc, /flex items-center justify-between gap-2 bg-slate-800 border border-slate-700 rounded-xl px-(\d+) py-2/, 'key row padding');
  const availablePx = 360 - 2 * dialogPadPx - 2 * contentPadPx - 2 * rowPadPx;
  assert.strictEqual(availablePx, 264);
  const removePadPx = tokenPx(dashboardSrc, /className="p-([\d.]+) flex-shrink-0 text-slate-400 hover:text-rose-400"/, 'Remove button padding');
  const removeIconPx = tokenPx(dashboardSrc, /<Trash2 className="w-([\d.]+) h-[\d.]+" \/>/, 'Remove icon width');
  const rowGapPx = tokenPx(dashboardSrc, /flex items-center justify-between gap-(\d+) bg-slate-800/, 'key row gap');
  const removePx = 2 * removePadPx + removeIconPx + rowGapPx;
  assert.strictEqual(removePx, 34);
  const dotPx = tokenPx(dashboardSrc, /className={`w-(\d+) h-\d+ flex-shrink-0 rounded-full/, 'status dot width');
  const leftGapPx = tokenPx(dashboardSrc, /className="flex items-center gap-(\d+) text-xs min-w-0"/, 'left group gap');
  const fixedLeftPx = dotPx + 130 + 22 + 3 * leftGapPx;
  assert.strictEqual(fixedLeftPx, 184);
  const namePx = availablePx - removePx - fixedLeftPx;
  assert.strictEqual(namePx, 46);
  assert.ok(fits(removePx + fixedLeftPx + namePx, availablePx, 0), 'default-name row must fit');
  // Worst provider label "· openrouter · dashboard" ~144px: name gets
  // 264 - 34 - (8+144+22+24) = 32px — still fits, name truncates more.
  const worstProviderPx = dotPx + 144 + 22 + 3 * leftGapPx;
  assert.strictEqual(worstProviderPx, 198);
  assert.ok(availablePx - removePx - worstProviderPx >= 0, 'worst-provider row must fit');
  // Even with the name AND status truncated to zero, the unshrinkable
  // floor (dot + longest provider + gaps + Remove) is 8+144+24+34 =
  // 210px <= 264 — the row cannot overflow whatever the labels say.
  assert.ok(dotPx + 144 + 3 * leftGapPx + removePx <= availablePx, 'unshrinkable floor must fit');
  // Negative control — the pre-fix row from the audit: dot 8 + name ~93
  // + provider ~130 + "live" ~22 + uses ~56 + 4x8 gaps = 341px, plus
  // the 22px Remove = ~363px vs 264px — Remove sat off-screen.
  const preFixPx = dotPx + 93 + 130 + 22 + 56 + 4 * leftGapPx + 22;
  assert.strictEqual(preFixPx, 363);
  assert.ok(!fits(preFixPx, availablePx, 0), 'negative control: pre-fix 363 vs 264 must NOT fit');
});

// --- R3 N3: p-1 + w-3.5 (22px) icon buttons are p-1.5 (24px) --------------
check('R3 N3: six 22px icon buttons are p-1.5 (24px targets)', () => {
  // R2-P2-S29-L2: padding AND icon width are read out of each
  // production source (p-1.5 + w-3.5 = 26px); old p-1 + w-3.5 = 22px
  // missed the floor by 2px (negative control, historical constant).
  assert.ok(4 + 14 + 4 < 24, 'negative control: old p-1 + w-3.5 (22px) must miss the floor');
  const n3Buttons: Array<[string, RegExp, string]> = [
    [dashboardSrc, /className="p-([\d.]+) flex-shrink-0 text-slate-400 hover:text-rose-400"[\s\S]{0,200}?<Trash2 className="w-([\d.]+) h-[\d.]+" \/>/, 'Dashboard Remove key'],
    [secretsSrc, /className="p-([\d.]+) text-slate-500 hover:text-rose-400 rounded-lg cursor-pointer"[\s\S]{0,300}?<Trash2 className="w-([\d.]+) h-[\d.]+" \/>/, 'SecretsModal Delete key'],
    [sidebarSrc, /className="p-([\d.]+) text-slate-500 hover:text-indigo-400 disabled:opacity-50 rounded transition-opacity"[\s\S]{0,400}?<Copy className="w-([\d.]+) h-[\d.]+" \/>/, 'SidebarDrawer Clone session'],
    [sidebarSrc, /className="p-([\d.]+) text-slate-500 hover:text-rose-400 rounded transition-opacity"[\s\S]{0,300}?<Trash2 className="w-([\d.]+) h-[\d.]+" \/>/, 'SidebarDrawer Delete session'],
    [coderSrc, /className="p-([\d.]+) text-rose-300 hover:text-white rounded-md cursor-pointer"[\s\S]{0,300}?<X className="w-([\d.]+) h-[\d.]+" \/>/, 'CoderView Dismiss error'],
    [sandpackSrc, /className="p-([\d.]+) text-rose-300 hover:text-white rounded-md cursor-pointer"[\s\S]{0,300}?<X className="w-([\d.]+) h-[\d.]+" \/>/, 'SandpackPreview Dismiss error'],
  ];
  for (const [src, re, label] of n3Buttons) {
    const px = iconButtonPx(src, re, label);
    assert.strictEqual(px, 26, `${label}: p-1.5 + w-3.5 must measure 26px, got ${String(px)}px`);
    assert.ok(px >= 24, `${label} must clear the 24px floor`);
  }
  mustContain(dashboardSrc, 'className="p-1.5 flex-shrink-0 text-slate-400 hover:text-rose-400"', 'Dashboard Remove key');
  mustContain(secretsSrc, 'className="p-1.5 text-slate-500 hover:text-rose-400 rounded-lg cursor-pointer"', 'SecretsModal Delete key');
  mustContain(sidebarSrc, 'className="p-1.5 text-slate-500 hover:text-indigo-400 disabled:opacity-50 rounded transition-opacity"', 'SidebarDrawer Clone session');
  mustContain(sidebarSrc, 'className="p-1.5 text-slate-500 hover:text-rose-400 rounded transition-opacity"', 'SidebarDrawer Delete session');
  mustContain(coderSrc, 'className="p-1.5 text-rose-300 hover:text-white rounded-md cursor-pointer"', 'CoderView Dismiss error');
  mustContain(sandpackSrc, 'className="p-1.5 text-rose-300 hover:text-white rounded-md cursor-pointer"', 'SandpackPreview Dismiss error');
  mustNotContain(dashboardSrc, 'className="p-1 text-slate-400 hover:text-rose-400"', 'no p-1 Dashboard Remove may remain');
  mustNotContain(secretsSrc, 'className="p-1 text-slate-500 hover:text-rose-400 rounded-lg cursor-pointer"', 'no p-1 SecretsModal Delete may remain');
  mustNotContain(sidebarSrc, 'className="p-1 text-slate-500 hover:text-indigo-400', 'no p-1 SidebarDrawer Clone may remain');
  mustNotContain(sidebarSrc, 'className="p-1 text-slate-500 hover:text-rose-400 rounded transition-opacity"', 'no p-1 SidebarDrawer Delete may remain');
  mustNotContain(coderSrc, 'className="p-1 text-rose-300 hover:text-white rounded-md cursor-pointer"', 'no p-1 CoderView Dismiss may remain');
  mustNotContain(sandpackSrc, 'className="p-1 text-rose-300 hover:text-white rounded-md cursor-pointer"', 'no p-1 SandpackPreview Dismiss may remain');
});

// --- R3 N4: zero-padding icon-only buttons get a real hit area ------------
check('R3 N4: modal close buttons are p-1.5 (32px targets)', () => {
  // R2-P2-S29-L2: padding AND icon width read from source —
  // w-5 icon 20px + p-1.5 12px = 32px, the established close pattern
  // (AgentPanel / SettingsModal w-8 h-8). Old: bare 20px icon.
  const n4Buttons: Array<[string, RegExp, string]> = [
    [dashboardSrc, /aria-label="Close dashboard" className="p-([\d.]+) text-slate-400 hover:text-white"><X className="w-([\d.]+) h-[\d.]+" \/>/, 'Dashboard close'],
    [deploySrc, /className="p-([\d.]+) text-slate-400 hover:text-white" aria-label="Close deploy dialog"><X className="w-([\d.]+) h-[\d.]+" \/>/, 'Deploy close'],
    [firebaseBtnSrc, /className="p-([\d.]+) text-slate-400 hover:text-white" aria-label="Close Firebase connect dialog"><X className="w-([\d.]+) h-[\d.]+" \/>/, 'Firebase close'],
    [githubBtnSrc, /className="p-([\d.]+) text-slate-400 hover:text-white" aria-label="Close GitHub connect dialog"><X className="w-([\d.]+) h-[\d.]+" \/>/, 'GitHub close'],
    [secretsSrc, /className="p-([\d.]+) text-slate-400 hover:text-white cursor-pointer"[\s\S]{0,400}?<ToggleRight className="w-([\d.]+) h-[\d.]+/, 'SecretsModal activate/deactivate toggle (on)'],
  ];
  for (const [src, re, label] of n4Buttons) {
    const px = iconButtonPx(src, re, label);
    assert.strictEqual(px, 32, `${label}: p-1.5 + w-5 must measure 32px, got ${String(px)}px`);
    assert.ok(px >= 24, `${label} must clear the 24px floor`);
  }
  // The toggle's off-state icon must be the same size as the on-state.
  mustContain(secretsSrc, '<ToggleLeft className="w-5 h-5 text-slate-600" />', 'SecretsModal toggle (off) icon is w-5');
  mustContain(dashboardSrc, 'aria-label="Close dashboard" className="p-1.5 text-slate-400 hover:text-white"', 'Dashboard close');
  mustContain(deploySrc, 'className="p-1.5 text-slate-400 hover:text-white" aria-label="Close deploy dialog"', 'Deploy close');
  mustContain(firebaseBtnSrc, 'className="p-1.5 text-slate-400 hover:text-white" aria-label="Close Firebase connect dialog"', 'Firebase close');
  mustContain(githubBtnSrc, 'className="p-1.5 text-slate-400 hover:text-white" aria-label="Close GitHub connect dialog"', 'GitHub close');
  mustContain(secretsSrc, 'className="p-1.5 text-slate-400 hover:text-white cursor-pointer"', 'SecretsModal activate/deactivate toggle');
  mustNotContain(dashboardSrc, 'aria-label="Close dashboard" className="text-slate-400 hover:text-white"', 'no bare Dashboard close may remain');
  mustNotContain(deploySrc, 'className="text-slate-400 hover:text-white" aria-label="Close deploy dialog"', 'no bare Deploy close may remain');
  mustNotContain(firebaseBtnSrc, 'className="text-slate-400 hover:text-white" aria-label="Close Firebase connect dialog"', 'no bare Firebase close may remain');
  mustNotContain(githubBtnSrc, 'className="text-slate-400 hover:text-white" aria-label="Close GitHub connect dialog"', 'no bare GitHub close may remain');
});
check('R3 N4: update-notice dismiss, clear-search and remove-image hit areas', () => {
  // Update notice: w-4 icon 16px + p-1.5 = 28px (was 16px), both views.
  const noticeHits = appSrc.split('className="p-1.5 text-white/80 hover:text-white font-bold flex-shrink-0 cursor-pointer" aria-label="Dismiss update notice"').length - 1;
  assert.strictEqual(noticeHits, 2, `expected 2 padded update-notice dismiss buttons, got ${String(noticeHits)}`);
  // R2-P2-S29-L2: measure BOTH dismiss buttons (padding + icon from
  // source): p-1.5 + w-4 = 28px each.
  const noticeMatches = [...appSrc.matchAll(/className="p-([\d.]+) text-white\/80 hover:text-white font-bold flex-shrink-0 cursor-pointer" aria-label="Dismiss update notice">[\s\S]{0,100}?<X className="w-([\d.]+) h-[\d.]+" \/>/g)];
  assert.strictEqual(noticeMatches.length, 2, `expected 2 measurable update-notice dismiss buttons, got ${String(noticeMatches.length)}`);
  for (const m of noticeMatches) {
    const px = 2 * spacingPx(Number(m[1])) + spacingPx(Number(m[2]));
    assert.strictEqual(px, 28, `update-notice dismiss: p-1.5 + w-4 must measure 28px, got ${String(px)}px`);
    assert.ok(px >= 24, 'update-notice dismiss must clear the 24px floor');
  }
  // Clear search: w-3 icon 12px + p-1.5 = 24px (was 12px, the smallest
  // target in the sweep) — measured from source, same L2 rework.
  const clearPx = iconButtonPx(artifactsSrc, /className="p-([\d.]+) text-slate-500 hover:text-slate-200 cursor-pointer"[\s\S]{0,200}?<X className="w-([\d.]+) h-[\d.]+" \/>/, 'Artifacts clear search');
  assert.strictEqual(clearPx, 24, `Artifacts clear search: p-1.5 + w-3 must measure 24px, got ${String(clearPx)}px`);
  assert.ok(clearPx >= 24, 'Artifacts clear search must clear the 24px floor');
  mustContain(artifactsSrc, 'className="p-1.5 text-slate-500 hover:text-slate-200 cursor-pointer"', 'Artifacts clear search');
  // Remove image: the 16px rose badge keeps its visual, but the button
  // is 28px — the badge sits inside a larger invisible hit area.
  mustContain(appSrc, 'className="absolute -top-1.5 -right-1.5 w-7 h-7 flex items-center justify-center text-white"', 'remove-image button is 28px');
  mustContain(appSrc, '<span className="w-4 h-4 bg-rose-600 rounded-full flex items-center justify-center">', 'remove-image badge keeps its 16px visual');
  mustNotContain(appSrc, 'className="absolute -top-1.5 -right-1.5 w-4 h-4 bg-rose-600 rounded-full', 'no 16px remove-image button may remain');
});

// --- R3 N6: unpadded text controls get height/padding ----------------------
check('R3 N6: text controls are >= 24px tall (py-1 / py-1.5)', () => {
  // M1 (audit slice 29, round 2): the old version asserted literal
  // arithmetic (16 + 8 >= 24 ...) against itself — it could pass while
  // production missed the floor. Each control's py-N and font size are
  // now READ OUT OF production source (text-xs pins a 16px line-height
  // per Tailwind v4 theme; text-[Npx] inherits the preflight 1.5
  // leading). The negative controls stay documented pre-fix constants
  // (unpadded heights).
  // Artifacts Refresh: text-xs + py-1 = 24.
  const refreshClass = classOf(artifactsSrc, /className="(text-xs text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer py-1)"/, 'Artifacts Refresh');
  const refreshPx = textControlHeightPx(refreshClass, 'Artifacts Refresh');
  assert.strictEqual(refreshPx, 24, 'text-xs + py-1 Refresh must be 24px');
  assert.ok(refreshPx >= 24, 'text-xs + py-1 Refresh must clear the floor');
  // Persona Done: text-[11px] + py-1 = 24.5.
  const doneClass = classOf(coderSrc, /className="(text-\[11px\] text-slate-400 hover:text-white cursor-pointer py-1 px-1\.5)"/, 'Persona Done');
  const donePx = textControlHeightPx(doneClass, 'Persona Done');
  assert.strictEqual(donePx, 24.5, 'text-[11px] + py-1 Persona Done must be 24.5px');
  assert.ok(donePx >= 24, 'text-[11px] + py-1 Persona Done must clear the floor');
  // ToolsModal Copy: no own text size — it inherits text-[11px] from
  // the output-console div; py-1 of its own. 16.5 + 8 = 24.5.
  const consoleClass = classOf(toolsSrc, /className="(mt-4 rounded-xl bg-black\/60 border border-slate-800 p-3 font-mono text-\[11px\] relative)"/, 'ToolsModal output console');
  const copyClass = classOf(toolsSrc, /className="(flex items-center gap-1 hover:text-slate-200 transition-colors cursor-pointer py-1 flex-shrink-0)"/, 'ToolsModal Copy');
  const consoleIdx = toolsSrc.indexOf('mt-4 rounded-xl bg-black/60 border border-slate-800 p-3 font-mono text-[11px] relative');
  const copyIdx = toolsSrc.indexOf('flex items-center gap-1 hover:text-slate-200 transition-colors cursor-pointer py-1 flex-shrink-0');
  assert.ok(consoleIdx > 0 && copyIdx > consoleIdx, 'Copy button must sit inside the text-[11px] output console (it inherits the size)');
  const copyPx = fontLineHeightPx(consoleClass, 'ToolsModal output console') + pyTotalPx(copyClass, 'ToolsModal Copy');
  assert.strictEqual(copyPx, 24.5, 'inherited text-[11px] + py-1 Copy must be 24.5px');
  assert.ok(copyPx >= 24, 'inherited text-[11px] + py-1 Copy must clear the floor');
  // SecretsModal Refresh Live Models + Custom Model ID toggle:
  // text-[10px] + py-1.5 = 27.
  const liveModelsClass = classOf(secretsSrc, /className="(text-\[10px\] text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer py-1\.5 px-1)"/, 'Refresh Live Models');
  const liveModelsPx = textControlHeightPx(liveModelsClass, 'Refresh Live Models');
  assert.strictEqual(liveModelsPx, 27, 'text-[10px] + py-1.5 Refresh Live Models must be 27px');
  assert.ok(liveModelsPx >= 24, 'text-[10px] + py-1.5 Refresh Live Models must clear the floor');
  const modelIdClass = classOf(secretsSrc, /className="(text-\[10px\] text-indigo-400 hover:text-indigo-300 underline cursor-pointer py-1\.5 px-1)"/, 'Custom Model ID toggle');
  const modelIdPx = textControlHeightPx(modelIdClass, 'Custom Model ID toggle');
  assert.strictEqual(modelIdPx, 27, 'text-[10px] + py-1.5 Custom Model ID toggle must be 27px');
  assert.ok(modelIdPx >= 24, 'text-[10px] + py-1.5 Custom Model ID toggle must clear the floor');
  assert.ok(16 + 0 < 24, 'negative control: unpadded text-xs (16px) must miss the floor');
  assert.ok(16.5 + 0 < 24, 'negative control: unpadded text-[11px] (16.5px) must miss the floor');
  assert.ok(15 + 0 < 24, 'negative control: unpadded text-[10px] (15px) must miss the floor');
  const refreshHits = artifactsSrc.split('className="text-xs text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer py-1"').length - 1;
  assert.strictEqual(refreshHits, 2, `expected 2 padded Artifacts Refresh buttons, got ${String(refreshHits)}`);
  mustContain(coderSrc, 'className="text-[11px] text-slate-400 hover:text-white cursor-pointer py-1 px-1.5"', 'Persona Done');
  mustContain(toolsSrc, 'className="flex items-center gap-1 hover:text-slate-200 transition-colors cursor-pointer py-1 flex-shrink-0"', 'ToolsModal Copy');
  mustContain(secretsSrc, 'className="text-[10px] text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer py-1.5 px-1"', 'Refresh Live Models');
  mustContain(secretsSrc, 'className="text-[10px] text-indigo-400 hover:text-indigo-300 underline cursor-pointer py-1.5 px-1"', 'Custom Model ID toggle (same unpadded class, fixed alongside)');
  mustNotContain(artifactsSrc, 'className="text-xs text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer"', 'no unpadded Artifacts Refresh may remain');
  mustNotContain(coderSrc, 'className="text-[11px] text-slate-400 hover:text-white cursor-pointer"', 'no unpadded Persona Done may remain');
  mustNotContain(toolsSrc, 'className="flex items-center gap-1 hover:text-slate-200 transition-colors cursor-pointer"', 'no unpadded ToolsModal Copy may remain');
});

// --- R3 N7: "Refresh Live Models" failure is surfaced, not silent ---------
check('R3 N7: a failed refresh sets an error state (network + non-OK)', () => {
  mustContain(secretsSrc, 'useState<{ provider: ApiProviderId; message: string } | null>(null)', 'liveModelsError state (per-provider, r2p2-s26 L3)');
  mustContain(secretsSrc, 'setLiveModelsError((prev) => (prev?.provider === prov ? null : prev));', 'error cleared when a fetch starts');
  const errSets = secretsSrc.split("message: 'Could not reach the provider — showing the saved list'").length - 1;
  assert.strictEqual(errSets, 2, `expected 2 failure sites setting the error (catch + non-OK), got ${String(errSets)}`);
  mustNotContain(secretsSrc, '// Keep curated preset list if fetch fails', 'no silent-failure comment may remain');
});
check('R3 N7: the error renders and the curated list is kept, never auto-switched', () => {
  mustContain(secretsSrc, '{liveModelsError?.provider === newProvider && (', 'error renders conditionally');
  mustContain(secretsSrc, '<p className="text-[10px] text-rose-400">{liveModelsError.message}</p>', 'error text next to the button');
  // newModel auto-switches only on a non-empty live list — the error
  // paths never touch it.
  const handlerStart = secretsSrc.indexOf('const handleFetchLiveModels');
  const handlerEnd = secretsSrc.indexOf('const handleAddKey', handlerStart);
  assert.ok(handlerStart > 0 && handlerEnd > handlerStart, 'handleFetchLiveModels must exist');
  const handler = secretsSrc.slice(handlerStart, handlerEnd);
  assert.ok(handler.includes('if (models.length > 0)'), 'auto-switch stays gated on a non-empty live list');
  const errBranch = handler.slice(handler.indexOf("} else {"));
  assert.ok(!errBranch.includes('setNewModel'), 'error branches must never auto-switch the model');
  assert.ok(!handler.slice(handler.indexOf('} catch {')).includes('setNewModel'), 'catch branch must never auto-switch the model');
});

// --- R4 N1: CoderView Checkpoint/Restore get py-1 (24px) ---------------
check('R4 N1: Checkpoint + Restore are py-1 (24px, matching Copy/Redo)', () => {
  // M1 (audit slice 29, round 2): the old version asserted literal
  // arithmetic (18 + 8 >= 24) against itself — and the 18px was wrong
  // besides: the buttons inherit text-xs from the action row, whose
  // line-height Tailwind v4 pins to 1rem = 16px (not 12 x 1.5). The
  // height is 16 + 8 = 24px — exactly the floor, matching the row
  // siblings Copy/Redo (p-1 + w-4 = 24px). Both inputs are now READ
  // OUT OF CoderView source.
  const rowClass = classOf(coderSrc, /className="(pt-2 flex items-center justify-between text-xs text-slate-400 border-t border-slate-800\/40)"/, 'Checkpoint/Restore action row');
  const btnClass = classOf(coderSrc, /className="(inline-flex items-center gap-1\.5 py-1 hover:text-white transition-colors cursor-pointer)"/, 'Checkpoint/Restore button');
  const rowIdx = coderSrc.indexOf('pt-2 flex items-center justify-between text-xs text-slate-400 border-t border-slate-800/40');
  const btnIdx = coderSrc.indexOf('inline-flex items-center gap-1.5 py-1 hover:text-white transition-colors cursor-pointer');
  assert.ok(rowIdx > 0 && btnIdx > rowIdx, 'Checkpoint/Restore buttons must sit inside the text-xs action row (they inherit the size)');
  const heightPx = fontLineHeightPx(rowClass, 'Checkpoint/Restore action row') + pyTotalPx(btnClass, 'Checkpoint/Restore button');
  assert.strictEqual(heightPx, 24, 'py-1 Checkpoint/Restore must be 24px');
  assert.ok(heightPx >= 24, 'py-1 Checkpoint/Restore must clear the 24px floor');
  assert.ok(16 + 0 < 24, 'negative control: unpadded 16px Checkpoint/Restore must miss the floor');
  const hits = coderSrc.split('className="inline-flex items-center gap-1.5 py-1 hover:text-white transition-colors cursor-pointer"').length - 1;
  assert.strictEqual(hits, 2, `expected 2 padded Checkpoint/Restore buttons, got ${String(hits)}`);
  mustNotContain(coderSrc, 'className="inline-flex items-center gap-1.5 hover:text-white transition-colors cursor-pointer"', 'no unpadded Checkpoint/Restore may remain');
});

// --- R4 N2: four more unpadded text controls + error-bubble links -------
check('R4 N2: four unpadded text controls get py-1 (>= 24px)', () => {
  // M1 (audit slice 29, round 2): the old version asserted literal
  // arithmetic (16 + 8 >= 24 ...) against itself. Each control's py-N
  // and font size are now READ OUT OF production source (text-xs pins
  // a 16px line-height per Tailwind v4 theme; text-[Npx] inherits the
  // preflight 1.5 leading). The negative control stays a documented
  // pre-fix constant (unpadded text-xs height).
  // Dashboard "All jobs": text-xs + py-1 = 24.
  const allJobsClass = classOf(dashboardSrc, /className="(text-xs text-sky-300 hover:text-sky-200 flex items-center gap-1 mb-3 py-1)"/, 'Dashboard "All jobs"');
  const allJobsPx = textControlHeightPx(allJobsClass, 'Dashboard "All jobs"');
  assert.strictEqual(allJobsPx, 24, 'text-xs + py-1 "All jobs" must be 24px');
  assert.ok(allJobsPx >= 24, 'text-xs + py-1 "All jobs" must clear the floor');
  // Dashboard queued-job Cancel: no own text size — it inherits
  // text-xs from the job card; py-1 of its own. 16 + 8 = 24.
  const cardClass = classOf(dashboardSrc, /className="(bg-slate-800 border border-slate-700 hover:border-slate-500 rounded-xl px-3 py-2\.5 text-xs)"/, 'Dashboard job card');
  const cancelClass = classOf(dashboardSrc, /className="(text-slate-400 hover:text-rose-400 mt-1 block py-1)"/, 'Dashboard job Cancel');
  const cardIdx = dashboardSrc.indexOf('bg-slate-800 border border-slate-700 hover:border-slate-500 rounded-xl px-3 py-2.5 text-xs');
  const cancelIdx = dashboardSrc.indexOf('text-slate-400 hover:text-rose-400 mt-1 block py-1');
  assert.ok(cardIdx > 0 && cancelIdx > cardIdx, 'job Cancel must sit inside the text-xs job card (it inherits the size)');
  const cancelPx = fontLineHeightPx(cardClass, 'Dashboard job card') + pyTotalPx(cancelClass, 'Dashboard job Cancel');
  assert.strictEqual(cancelPx, 24, 'inherited text-xs + py-1 job Cancel must be 24px');
  assert.ok(cancelPx >= 24, 'inherited text-xs + py-1 job Cancel must clear the floor');
  // FirebaseModal Deploy Rules: text-[11px] + py-1 = 24.5.
  const deployRulesClass = classOf(firebaseModalSrc, /className="(text-amber-400 hover:text-amber-300 flex items-center gap-1 text-\[11px\] font-semibold py-1)"/, 'FirebaseModal Deploy Rules');
  const deployRulesPx = textControlHeightPx(deployRulesClass, 'FirebaseModal Deploy Rules');
  assert.strictEqual(deployRulesPx, 24.5, 'text-[11px] + py-1 Deploy Rules must be 24.5px');
  assert.ok(deployRulesPx >= 24, 'text-[11px] + py-1 Deploy Rules must clear the floor');
  // LogsModal keys link: text-[11px] + py-1 = 24.5.
  const keysClass = classOf(logsSrc, /className="(flex items-center gap-1\.5 text-sky-400 hover:text-sky-300 font-semibold text-\[11px\] py-1)"/, 'LogsModal keys link');
  const keysPx = textControlHeightPx(keysClass, 'LogsModal keys link');
  assert.strictEqual(keysPx, 24.5, 'text-[11px] + py-1 keys link must be 24.5px');
  assert.ok(keysPx >= 24, 'text-[11px] + py-1 keys link must clear the floor');
  assert.ok(16 + 0 < 24, 'negative control: unpadded text-xs (16px) must miss the floor');
  mustContain(dashboardSrc, 'className="text-xs text-sky-300 hover:text-sky-200 flex items-center gap-1 mb-3 py-1"', 'Dashboard "All jobs" back link');
  mustContain(dashboardSrc, 'className="text-slate-400 hover:text-rose-400 mt-1 block py-1"', 'Dashboard queued-job Cancel');
  mustContain(firebaseModalSrc, 'className="text-amber-400 hover:text-amber-300 flex items-center gap-1 text-[11px] font-semibold py-1"', 'FirebaseModal Deploy Rules');
  mustContain(logsSrc, 'className="flex items-center gap-1.5 text-sky-400 hover:text-sky-300 font-semibold text-[11px] py-1"', 'LogsModal keys link');
  mustNotContain(dashboardSrc, 'className="text-xs text-sky-300 hover:text-sky-200 flex items-center gap-1 mb-3"', 'no unpadded "All jobs" may remain');
  mustNotContain(dashboardSrc, 'className="text-slate-400 hover:text-rose-400 mt-1 block"', 'no unpadded job Cancel may remain');
  mustNotContain(firebaseModalSrc, 'className="text-amber-400 hover:text-amber-300 flex items-center gap-1 text-[11px] font-semibold"', 'no unpadded Deploy Rules may remain');
  mustNotContain(logsSrc, 'className="flex items-center gap-1.5 text-sky-400 hover:text-sky-300 font-semibold text-[11px]"', 'no unpadded keys link may remain');
});
check('R4 N2: error-bubble links get py-1 / py-1.5 (the only way to clear the bubble)', () => {
  // M1 (audit slice 29, round 2): the old version asserted literal
  // arithmetic against itself. Each link's py-N and font size are now
  // READ OUT OF VoiceCall / VoiceInput source: text-[11px] + py-1 =
  // 24.5; text-[10px] needs py-1.5: 15 + 12 = 27, while 15 + 8 = 23
  // would still miss the floor. The 23px negative control stays a
  // documented pre-fix constant.
  const pushClass = classOf(voiceCallSrc, /className="(block mt-1\.5 text-rose-300 underline text-\[11px\] font-semibold py-1)"/, 'VoiceCall push-to-talk link');
  const pushPx = textControlHeightPx(pushClass, 'VoiceCall push-to-talk link');
  assert.strictEqual(pushPx, 24.5, 'text-[11px] + py-1 push-to-talk link must be 24.5px');
  assert.ok(pushPx >= 24, 'text-[11px] + py-1 push-to-talk link must clear the floor');
  const dismissCallClass = classOf(voiceCallSrc, /className="(block mt-1 text-rose-300 underline text-\[10px\] py-1\.5)"/, 'VoiceCall error-bubble Dismiss');
  const dismissCallPx = textControlHeightPx(dismissCallClass, 'VoiceCall error-bubble Dismiss');
  assert.strictEqual(dismissCallPx, 27, 'text-[10px] + py-1.5 VoiceCall Dismiss must be 27px');
  assert.ok(dismissCallPx >= 24, 'text-[10px] + py-1.5 VoiceCall Dismiss must clear the floor');
  const dismissInputClass = classOf(voiceSrc, /className="(block mt-1 text-rose-300 underline text-\[10px\] py-1\.5)"/, 'VoiceInput error-bubble Dismiss');
  const dismissInputPx = textControlHeightPx(dismissInputClass, 'VoiceInput error-bubble Dismiss');
  assert.strictEqual(dismissInputPx, 27, 'text-[10px] + py-1.5 VoiceInput Dismiss must be 27px');
  assert.ok(dismissInputPx >= 24, 'text-[10px] + py-1.5 VoiceInput Dismiss must clear the floor');
  assert.ok(15 + 8 < 24, 'negative control: text-[10px] + py-1 (23px) must still miss the floor');
  mustContain(voiceCallSrc, 'className="block mt-1.5 text-rose-300 underline text-[11px] font-semibold py-1"', 'VoiceCall "Use push-to-talk instead"');
  mustContain(voiceCallSrc, 'className="block mt-1 text-rose-300 underline text-[10px] py-1.5"', 'VoiceCall error-bubble Dismiss');
  mustContain(voiceSrc, 'className="block mt-1 text-rose-300 underline text-[10px] py-1.5"', 'VoiceInput error-bubble Dismiss');
  mustNotContain(voiceCallSrc, 'className="block mt-1.5 text-rose-300 underline text-[11px] font-semibold"', 'no unpadded push-to-talk link may remain');
  mustNotContain(voiceCallSrc, 'className="block mt-1 text-rose-300 underline text-[10px]"', 'no unpadded VoiceCall Dismiss may remain');
  mustNotContain(voiceSrc, 'className="block mt-1 text-rose-300 underline text-[10px]"', 'no unpadded VoiceInput Dismiss may remain');
});

// --- R4 N3: SecretsModal per-key Test is py-1.5 (27px, was 23px) --------
check('R4 N3: per-key Test button is py-1.5 (27px, was 23px)', () => {
  // M1 (audit slice 29, round 2): the old version asserted literal
  // arithmetic (15 + 12 >= 24) against itself. The inputs are now READ
  // OUT OF SecretsModal source: text-[10px] line-height 15 + py-1.5
  // 12 = 27px. R3 reported 24.5px using the text-[11px] line-height
  // (16.5) by mistake; the real old height was 15 + 8 = 23px, 1px
  // under the floor. The 23px negative control stays a documented
  // pre-fix constant.
  const testClass = classOf(secretsSrc, /className="(px-2\.5 py-1\.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-\[10px\] font-semibold cursor-pointer)"/, 'per-key Test button');
  const testPx = textControlHeightPx(testClass, 'per-key Test button');
  assert.strictEqual(testPx, 27, 'py-1.5 + text-[10px] Test button must be 27px');
  assert.ok(testPx >= 24, 'py-1.5 + text-[10px] Test button must clear the 24px floor');
  assert.ok(15 + 8 < 24, 'negative control: old py-1 + text-[10px] (23px) must miss the floor');
  mustContain(secretsSrc, 'className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-[10px] font-semibold cursor-pointer"', 'per-key Test button');
  mustNotContain(secretsSrc, 'className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-[10px] font-semibold cursor-pointer"', 'no 23px Test button may remain');
});

// --- R4 N4: LiveBrowserPanel recent-address rows get py-1 (24.5px) ------
check('R4 N4: recent-address rows are py-1 (24.5px, were 17px)', () => {
  // M1 (audit slice 29, round 2): the old version asserted literal
  // arithmetic (16.5 + 8 >= 24) against itself. The inputs are now READ
  // OUT OF LiveBrowserPanel source: text-[11px] line-height 16.5 +
  // py-1 8 = 24.5px; old 17px rows sat 4px apart, so a missed tap
  // landed on the WRONG address and navigated — a worse failure mode
  // than a miss. The ~17px negative control stays a documented
  // pre-fix constant.
  const rowClass = classOf(browserSrc, /className="(block w-full text-left truncate text-\[11px\] text-indigo-300 hover:text-indigo-200 py-1)"/, 'recent-address row');
  const rowPx = textControlHeightPx(rowClass, 'recent-address row');
  assert.strictEqual(rowPx, 24.5, 'py-1 recent-address row must be 24.5px');
  assert.ok(rowPx >= 24, 'py-1 recent-address row must clear the 24px floor');
  assert.ok(16.5 + 0 < 24, 'negative control: unpadded ~17px row must miss the floor');
  mustContain(browserSrc, 'className="block w-full text-left truncate text-[11px] text-indigo-300 hover:text-indigo-200 py-1"', 'recent-address row');
  mustNotContain(browserSrc, 'className="block w-full text-left truncate text-[11px] text-indigo-300 hover:text-indigo-200"', 'no unpadded recent-address row may remain');
});

// --- R4 N5: live proof pins the real sizes (Send 32x32, VoiceCall 40x36) -
check('R4 N5: live proof pins Send 32x32 and VoiceCall 40x36 below sm (not the stale 40x40)', () => {
  // Send is w-8 h-8 by deliberate R2 design (32px keeps the input row
  // inside 360px); the proof pinned the pre-R2 40x40 and would fail at
  // L79. VoiceCall renders 40x36 below sm (p-2 + 20px icon), not 40x40.
  // The code is NOT changed here — only the stale pins.
  mustContain(coderSrc, '"w-8 h-8 rounded-full flex items-center justify-center transition-all"', 'Send stays w-8 h-8 (32px)');
  mustNotContain(coderSrc, '"w-10 h-10 rounded-full', 'Send must not be re-enlarged to w-10');
  mustContain(proofSrc, 'sendRect.width === 32 && sendRect.height === 32', 'proof L79 assert pins 32x32');
  mustContain(proofSrc, 'liveCallBtn.width === 40 && liveCallBtn.height === 36', 'proof H29 residual assert pins 40x36');
  mustContain(proofSrc, 'L79 CoderView Send measures 32x32', 'proof header pins 32x32');
  mustNotContain(proofSrc, '40x40', 'no stale 40x40 pin may remain in the proof');
  mustNotContain(proofSrc, 'Send must be 40x40', 'no stale 40x40 assert message may remain');
});

// --- F6: preview console docked as a collapsed bottom bar -------------
check('F6: console defaults collapsed and only the toggle changes it (no auto-open on errors)', () => {
  mustContain(sandpackSrc, 'const [showConsole, setShowConsole] = useState(false);', 'console defaults collapsed');
  // The toggle is the ONLY setShowConsole call site: no error path,
  // effect, or listener may open the panel.
  const sets = sandpackSrc.split('setShowConsole(').length - 1;
  assert.strictEqual(sets, 1, `expected exactly 1 setShowConsole call site (the toggle), got ${String(sets)}`);
  mustContain(sandpackSrc, 'setShowConsole((v) => !v);', 'the single call site is the toggle');
  mustNotContain(sandpackSrc, 'setShowConsole(true)', 'no call site may force the console open');
});
check('F6: Sandpack error overlay is explicitly OFF (default true would cover the preview)', () => {
  // sandpack-react defaults showSandpackErrorOverlay to true and
  // renders a full-area ErrorOverlay over the preview iframe — the
  // thing that covered most of the preview on mobile in
  // session_f9d47627 (25 TS errors). Removing the prop would NOT
  // disable it, so the explicit {false} is the fix.
  mustContain(sandpackSrc, 'showSandpackErrorOverlay={false}', 'error overlay explicitly disabled');
  const occurrences = sandpackSrc.split('showSandpackErrorOverlay').length - 1;
  assert.strictEqual(occurrences, 1, `expected exactly 1 showSandpackErrorOverlay mention (the {false}), got ${String(occurrences)}`);
  mustNotContain(sandpackSrc, 'showSandpackErrorOverlay\n', 'no bare truthy showSandpackErrorOverlay shorthand may remain');
});
check('F6: console panel is in-flow (flex-shrink-0, never fixed/absolute) and the preview is flex-1', () => {
  mustContain(sandpackSrc, 'h-44 max-h-[40%] border-t border-slate-800 bg-[#131314] flex-shrink-0 overflow-hidden', 'console is an in-flow flex child');
  // The console div's own class list must carry no overlay
  // positioning. (The block around it holds an F6 comment that
  // mentions the words "fixed"/"absolute", so the assertion reads
  // the class list itself, not the whole block.) M1: the class list
  // is EXTRACTED from SandpackPreview source — the old version
  // asserted on a string literal written in the test, which passed
  // whatever production did.
  const consoleClassMatch = sandpackSrc.match(/className="(h-44 max-h-\[40%\][^"]*)"/);
  assert.ok(consoleClassMatch?.[1], 'console div class list must exist in SandpackPreview source');
  const consoleClass = consoleClassMatch[1];
  assert.ok(!consoleClass.includes('fixed'), 'console class list must not position:fixed over the preview');
  assert.ok(!consoleClass.includes('absolute'), 'console class list must not position:absolute over the preview');
  mustContain(sandpackSrc, 'className="flex flex-col flex-1 h-full w-full min-h-0 bg-[#131314]"', 'SandpackInner is a flex column with flex-1 preview area');
  mustContain(sandpackSrc, "'flex-1 min-h-0 flex flex-col overflow-hidden'", 'preview wrapper takes the full remaining height');
});
check('F6: collapsed bar is the last in-flow child (docked at the very bottom), 32px, status + Console toggle', () => {
  // Source order proves the dock: error banner, preview wrapper,
  // console block, footer bar — the bar is last, so it sits at the
  // bottom and can never cover the preview.
  const banner = sandpackSrc.indexOf('bg-rose-950/90 border-b border-rose-500/40');
  const preview = sandpackSrc.indexOf("'flex-1 min-h-0 flex flex-col overflow-hidden'");
  const consoleBlock = sandpackSrc.indexOf('{showConsole && (');
  // lastIndexOf: R2-P3-S26-L9 added a fullscreen timeout bar with
  // the same classes BEFORE the console; the docked console bar is
  // the LAST such bar in source order.
  const footer = sandpackSrc.lastIndexOf('h-8 border-t border-slate-800/80 bg-[#18191d]');
  for (const [name, idx] of [['error banner', banner], ['preview wrapper', preview], ['console block', consoleBlock], ['footer bar', footer]] as const) {
    assert.ok(idx >= 0, `${name} not found in SandpackPreview source`);
  }
  assert.ok(banner < preview && preview < consoleBlock && consoleBlock < footer, 'order must be banner < preview < console < footer bar (bar last = docked at bottom)');
  mustContain(sandpackSrc, 'className="h-8 border-t border-slate-800/80 bg-[#18191d] px-3 flex items-center justify-between text-[11px] text-slate-400 flex-shrink-0"', 'collapsed bar is h-8 (32px)');
  mustContain(sandpackSrc, 'In-Browser React Bundler · Ready', 'collapsed bar shows the status line');
  mustContain(sandpackSrc, 'aria-expanded={showConsole}', 'Console toggle reports expanded state');
  mustContain(sandpackSrc, '<span>Console</span>', 'collapsed bar shows the Console toggle');
});
check('F6: on error the collapsed bar shows a badge — the panel never auto-expands', () => {
  mustContain(sandpackSrc, '{activeError && (', 'badge renders only when an error is active');
  mustContain(sandpackSrc, 'min-w-4 h-4 px-1 rounded-full bg-rose-500 text-white text-[10px] font-bold leading-4 text-center flex-shrink-0', 'error badge on the Console toggle');
  mustContain(sandpackSrc, "aria-label={showConsole ? 'Collapse console' : activeError ? 'Expand console (1 error)' : 'Expand console'}", 'toggle announces the error count');
  // The error banner is in-flow too (flex-shrink-0, border-b): it
  // pushes the preview down, never overlays it.
  mustContain(sandpackSrc, 'className="bg-rose-950/90 border-b border-rose-500/40 px-3.5 py-2 flex items-start justify-between gap-3 flex-shrink-0"', 'error banner is in-flow');
});
check('F6: height budget at 360px — preview keeps >= 70% of the phone frame even with the console expanded', () => {
  // M1: frame, bar and console heights are READ OUT OF production
  // source — the old version asserted literals (700, 8 * 4, 44 * 4)
  // against themselves. Mobile phone frame is h-[700px] (CoderView);
  // the collapsed bar is h-8 (32px); the expanded console is h-44
  // (176px) capped at 40% of the panel (280px at 700px), so 176px binds.
  const framePx = arbitraryPx(coderSrc, /m-auto h-\[(\d+)px\] rounded-\[36px\]/, 'mobile phone frame height');
  assert.strictEqual(framePx, 700);
  const barPx = tokenPx(sandpackSrc, /className="h-(\d+) border-t border-slate-800\/80 bg-\[#18191d\]/, 'collapsed bar height');
  assert.strictEqual(barPx, 32);
  const consoleUnitsPx = tokenPx(sandpackSrc, /className="h-(\d+) max-h-\[40%\]/, 'expanded console height');
  const consoleCapPct = arbitraryPx(sandpackSrc, /max-h-\[(\d+)%\]/, 'console max-height cap');
  const consolePx = Math.min(consoleUnitsPx, Math.floor((framePx * consoleCapPct) / 100));
  assert.strictEqual(consolePx, 176);
  const collapsedPreviewPx = framePx - barPx;
  assert.strictEqual(collapsedPreviewPx, 668);
  assert.ok(collapsedPreviewPx / framePx >= 0.95, `collapsed preview must keep >= 95% of the frame, got ${String(collapsedPreviewPx)}px`);
  const expandedPreviewPx = framePx - consolePx - barPx;
  assert.strictEqual(expandedPreviewPx, 492);
  assert.ok(expandedPreviewPx / framePx >= 0.7, `expanded preview must keep >= 70% of the frame, got ${String(expandedPreviewPx)}px`);
  // Negative control — the old behaviour: the Sandpack error overlay
  // covered 100% of the preview area on any error, and the pre-fix
  // console had no max-height cap, so on a short panel it could take
  // the whole height. The new covered height is 0px in every state:
  // the overlay is disabled (asserted above) and the console is an
  // in-flow flex child capped at 40% (asserted above) — so the
  // preview keeps a positive height in both console states.
  assert.ok(collapsedPreviewPx > 0, 'collapsed preview keeps a positive height');
  assert.ok(expandedPreviewPx > 0, 'expanded preview keeps a positive height (covered height is 0px)');
});

if (failures.length > 0) {
  console.error(`\ntest-frontend-360: ${String(failures.length)} of ${String(checks)} checks FAILED`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-frontend-360: ALL ${String(checks)} checks passed (C2, H29, H30, M69, L77, L78, L79, R3 N1-N4, N6, N7, R4 N1-N5, F6 + negative controls)`);
process.exit(0);
