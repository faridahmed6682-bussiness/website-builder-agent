// Final audit Round 3, slice S05 (client UI + 360px + modal keyboard).
//
// Run: npx tsx server/agent/__tests__/test-r3-client-ui.ts
// Exit 0 on pass, non-zero on failure.
//
// Static audit: reads the client sources and asserts the R3 fixes are
// present. The Tab-wrap decision itself is also exercised behaviourally
// (resolveTrapTarget is a pure function — fake elements, no DOM needed).
// The 360px headless proof lives separately (proof-r3-client/check-360.mjs).
//
// S05 F1 — useModalKeyboard traps Tab/Shift+Tab inside the dialog.
// S05 F2 — AskQuestion / Logs / Secrets / Tools join the hook.
// S05 F3 — Settings-chained dialogs return focus to a visible element.
// S05 F4 — Settings / Firebase / GitHub-sync close on backdrop click.
// S05 F5 — toolbar scroll cue re-checked on resize/orientationchange.
// S05 F6 — one Escape closes only the topmost layer (trap + stack).

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTrapTarget } from '../../../src/lib/useModalKeyboard';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../../../src');

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

const HOOK = read('lib/useModalKeyboard.ts');
const SETTINGS = read('components/SettingsModal.tsx');
const FIREBASE_MODAL = read('components/FirebaseModal.tsx');
const GITHUB_SYNC = read('components/GitHubSyncModal.tsx');
const SECRETS = read('components/SecretsModal.tsx');
const LOGS = read('components/LogsModal.tsx');
const TOOLS = read('components/ToolsModal.tsx');
const ASK = read('components/AskQuestionModal.tsx');
const DEPLOY = read('components/DeployButton.tsx');
const GITHUB_BTN = read('components/GitHubConnectButton.tsx');
const FIREBASE_BTN = read('components/FirebaseConnectButton.tsx');
const PWA = read('components/PWAInstallButton.tsx');
const PANEL = read('components/LiveBrowserPanel.tsx');
const MEDIA_TEMPLATE = read('lib/mediaTemplate.ts');

const SETTINGS_SELECTOR = '[aria-label="Settings (সেটিংস: এপিআই সিক্রেটস ও গিটহাব)"]';
const MORE_SELECTOR = '[aria-label="More actions"]';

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

function assertPresent(haystack: string, needle: string, where: string): void {
  assert.ok(haystack.includes(needle), `${where} is missing ${JSON.stringify(needle)}`);
}

// Fake focusable elements for the pure trap decision: only identity
// matters, so plain objects cast to HTMLElement suffice.
function fakeEls(n: number): HTMLElement[] {
  return Array.from({ length: n }, () => ({}) as unknown as HTMLElement);
}

// --- S05 F1: focus trap in the hook ---
check('S05 F1: hook handles Tab and wraps focus inside the dialog', () => {
  assertPresent(HOOK, "if (e.key === 'Tab')", 'Tab branch');
  assertPresent(HOOK, 'collectFocusable', 'focusable collection');
  assertPresent(HOOK, 'resolveTrapTarget', 'wrap decision');
  assertPresent(HOOK, 'FOCUSABLE_SELECTOR', 'shared focusable selector');
  assertPresent(HOOK, 'button:not([disabled])', 'disabled controls excluded from the trap');
  assertPresent(HOOK, '[tabindex]:not([tabindex="-1"])', 'tabindex=-1 excluded from the trap');
  assertPresent(HOOK, 'getClientRects().length > 0', 'hidden controls excluded from the trap');
});
check('S05 F1 (behaviour): Tab on the last element wraps to the first', () => {
  const els = fakeEls(3);
  assert.strictEqual(resolveTrapTarget(els, els[2], false), els[0]);
});
check('S05 F1 (behaviour): Shift+Tab on the first element wraps to the last', () => {
  const els = fakeEls(3);
  assert.strictEqual(resolveTrapTarget(els, els[0], true), els[2]);
});
check('S05 F1 (behaviour): Tab mid-list proceeds normally (no wrap)', () => {
  const els = fakeEls(3);
  assert.strictEqual(resolveTrapTarget(els, els[0], false), null);
  assert.strictEqual(resolveTrapTarget(els, els[1], false), null);
  assert.strictEqual(resolveTrapTarget(els, els[1], true), null);
  assert.strictEqual(resolveTrapTarget(els, els[2], true), null);
});
check('S05 F1 (behaviour): focus outside the list wraps back inside', () => {
  const els = fakeEls(3);
  const outside = {} as unknown as HTMLElement;
  assert.strictEqual(resolveTrapTarget(els, outside, false), els[0]);
  assert.strictEqual(resolveTrapTarget(els, outside, true), els[2]);
  // Focus on the dialog container itself (tabIndex={-1}) is "outside".
  assert.strictEqual(resolveTrapTarget(els, null, false), els[0]);
  assert.strictEqual(resolveTrapTarget(els, null, true), els[2]);
});
check('S05 F1 (behaviour): empty dialog returns null so Tab is held, not escaped', () => {
  assert.strictEqual(resolveTrapTarget([], null, false), null);
  assert.strictEqual(resolveTrapTarget([], null, true), null);
});
check('S05 F1: all 11 dialogs use the modal-keyboard hook', () => {
  for (const [name, src] of [
    ['DeployButton', DEPLOY],
    ['GitHubConnectButton', GITHUB_BTN],
    ['FirebaseConnectButton', FIREBASE_BTN],
    ['PWAInstallButton', PWA],
    ['SettingsModal', SETTINGS],
    ['FirebaseModal', FIREBASE_MODAL],
    ['GitHubSyncModal', GITHUB_SYNC],
    ['SecretsModal', SECRETS],
    ['LogsModal', LOGS],
    ['ToolsModal', TOOLS],
    ['AskQuestionModal', ASK],
  ] as const) {
    assertPresent(src, "import { useModalKeyboard } from '../lib/useModalKeyboard';", `${name} hook import`);
    assertPresent(src, 'useModalKeyboard(', `${name} hook call`);
    assertPresent(src, 'role="dialog"', `${name} dialog role`);
    assertPresent(src, 'aria-modal="true"', `${name} aria-modal`);
    assertPresent(src, 'data-modal-autofocus', `${name} autofocus target`);
  }
});

// --- S05 F2: the four newly wired dialogs ---
for (const [name, src, closeLabel] of [
  ['AskQuestionModal', ASK, 'aria-label="Skip with defaults"'],
  ['LogsModal', LOGS, 'aria-label="Close logs"'],
  ['SecretsModal', SECRETS, 'aria-label="Close API keys"'],
  ['ToolsModal', TOOLS, 'aria-label="Close tools"'],
] as const) {
  check(`S05 F2: ${name} is hooked with dialog semantics + labelled close`, () => {
    assertPresent(src, "import { useModalKeyboard } from '../lib/useModalKeyboard';", `${name} hook import`);
    assertPresent(src, 'useModalKeyboard(', `${name} hook call`);
    assertPresent(src, 'role="dialog"', `${name} dialog role`);
    assertPresent(src, 'aria-modal="true"', `${name} aria-modal`);
    assertPresent(src, 'tabIndex={-1}', `${name} focusable dialog container`);
    assertPresent(src, 'data-modal-autofocus', `${name} autofocus target`);
    assertPresent(src, closeLabel, `${name} close-button label`);
  });
}
check('S05 F2: AskQuestionModal opens the hook on pendingQuestion, closes via onSkip', () => {
  assertPresent(ASK, 'useModalKeyboard(pendingQuestion !== null, onSkip)', 'AskQuestionModal hook wiring');
});

// --- S05 F3: focus return for Settings-chained opens ---
check('S05 F3: FirebaseModal + GitHubSyncModal fall back to the Settings button', () => {
  for (const src of [FIREBASE_MODAL, GITHUB_SYNC]) {
    assertPresent(src, `fallbackFocusSelector: '${SETTINGS_SELECTOR}'`, 'Settings-button fallback');
  }
});
check('S05 F3: SecretsModal tries the Settings button, then the phone More button', () => {
  assertPresent(SECRETS, SETTINGS_SELECTOR, 'SecretsModal Settings fallback');
  assertPresent(SECRETS, MORE_SELECTOR, 'SecretsModal More-button fallback');
});
check('S05 F3: LogsModal falls back to the phone More button (CoderView trigger)', () => {
  assertPresent(LOGS, `fallbackFocusSelector: '${MORE_SELECTOR}'`, 'LogsModal More-button fallback');
});
check('S05 F3: hook accepts several fallback selectors, tried in order', () => {
  assertPresent(HOOK, 'fallbackFocusSelector?: string | string[]', 'multi-selector option type');
  assertPresent(HOOK, 'Array.isArray(raw) ? raw : [raw]', 'selector list normalisation');
  assertPresent(HOOK, 'for (const selector of selectors)', 'fallback loop');
});
check('S05 F3: a captured <body> trigger falls through to the fallback instead of "succeeding"', () => {
  assertPresent(HOOK, 'trigger !== document.body', 'body trigger guard');
  assertPresent(HOOK, 'trigger !== document.documentElement', 'documentElement trigger guard');
});

// --- S05 F4: backdrop-click close on the three App-level modals ---
// GitHubSyncModal's backdrop goes through handleClose (R2-P2-S25-L10:
// closing must clear the pasted token), not bare onClose — pin that
// exact handler so a backdrop click can never bypass the token clear.
for (const [name, src, backdropHandler] of [
  ['SettingsModal', SETTINGS, 'onClick={onClose}>'],
  ['FirebaseModal', FIREBASE_MODAL, 'onClick={onClose}>'],
  ['GitHubSyncModal', GITHUB_SYNC, 'onClick={handleClose}>'],
] as const) {
  check(`S05 F4: ${name} closes on backdrop click`, () => {
    assertPresent(src, backdropHandler, `${name} backdrop click`);
    assertPresent(src, 'onClick={(e) => { e.stopPropagation(); }}', `${name} card stops propagation`);
  });
}
check('S05 F4: GitHubSyncModal handleClose clears the token before closing', () => {
  assertPresent(GITHUB_SYNC, "const handleClose = (): void => {\n    setToken('');", 'handleClose clears token');
  assertPresent(GITHUB_SYNC, 'onClose();\n  };', 'handleClose then closes');
});

// --- S05 F5: toolbar scroll cue re-checked on resize ---
check('S05 F5: toolbar scroll cue re-checks on resize / orientation change', () => {
  assertPresent(PANEL, "window.addEventListener('resize', updateToolbarScrollCue)", 'resize listener');
  assertPresent(PANEL, "window.addEventListener('orientationchange', updateToolbarScrollCue)", 'orientationchange listener');
  assertPresent(PANEL, "window.removeEventListener('resize', updateToolbarScrollCue)", 'resize cleanup');
  assertPresent(PANEL, "window.removeEventListener('orientationchange', updateToolbarScrollCue)", 'orientationchange cleanup');
  assertPresent(PANEL, 'updateToolbarScrollCue', 'cue updater still present');
  assertPresent(PANEL, 'toolbarCanScrollRight', 'cue state still present');
});

// --- S05 F6: one Escape closes only the topmost layer ---
check('S05 F6: hook keeps an open-modal stack and only the topmost closes on Escape', () => {
  assertPresent(HOOK, 'const openModals: OpenModalEntry[] = []', 'open-modal stack');
  assertPresent(HOOK, 'openModals.push(entry)', 'modal registers on open');
  assertPresent(HOOK, 'openModals.splice(idx, 1)', 'modal unregisters on close');
  assertPresent(HOOK, 'openModals[openModals.length - 1] !== entry', 'topmost-only Escape guard');
  assertPresent(HOOK, 'e.stopImmediatePropagation()', 'later document listeners blocked');
});
check('S05 F6 (no regression): find bar still closes on its own Escape when no modal is open', () => {
  // R4 S05 L1: the handler now also stops propagation so one Escape
  // cannot close both the find bar and a modal open over fullscreen.
  assertPresent(PANEL, "if (e.key === 'Escape') { e.stopPropagation(); void handleFindClose(); return; }", 'find input Escape handler');
});
check('S05 F6 (no regression): fullscreen Escape handler untouched', () => {
  assertPresent(PANEL, "if (e.key === 'Escape') setIsFullscreen(false)", 'fullscreen Escape');
});

// --- No regressions: R2 fixes the hook must not break ---
check('No regression: lightbox still traps Tab in the preview iframe document', () => {
  assertPresent(MEDIA_TEMPLATE, "if (e.key === 'Tab')", 'lightbox Tab branch');
  assertPresent(MEDIA_TEMPLATE, 'lightbox.querySelectorAll', 'lightbox focusable collection');
});
check('No regression: header modals still return focus via the More-button fallback', () => {
  for (const src of [DEPLOY, GITHUB_BTN, FIREBASE_BTN, PWA]) {
    assertPresent(src, `fallbackFocusSelector: '${MORE_SELECTOR}'`, 'More-button fallback selector');
    assertPresent(src, 'ref={triggerRef}', 'trigger ref');
  }
});
check('No regression: R2 scroll containment + backdrop close on the header modals intact', () => {
  for (const src of [DEPLOY, GITHUB_BTN, FIREBASE_BTN, PWA]) {
    assertPresent(src, 'createPortal(', 'portal');
    assertPresent(src, 'onClick={(e) => { e.stopPropagation(); }}', 'card stops propagation');
  }
  assertPresent(SETTINGS, 'max-h-[90vh]', 'Settings viewport cap');
  assertPresent(FIREBASE_MODAL, 'max-h-[90vh]', 'Firebase viewport cap');
  assertPresent(GITHUB_SYNC, 'max-h-[90vh]', 'GitHub-sync viewport cap');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
