// Final audit Round 2, cluster G5 (client UI + 360px + phone UX).
//
// Run: npx tsx server/agent/__tests__/test-r2-client-ui.ts
// Exit 0 on pass, non-zero on failure.
//
// Static audit: reads the client sources and asserts the R2 fixes are
// present. No live browser needed (the 360px headless check is separate
// — see the fix report for screenshots).
//
// S05 M-A — the 9 icon-only buttons R1 M4 missed now carry aria-labels.
// S05 M-B — portaled header modals + settings dialogs handle Escape,
// move focus into the dialog on open, and return focus on close.
// S05 M-C — Settings / Firebase / GitHub-sync modals scroll on short
// viewports (R1 M3, second half). S05 L-A — browser toolbar scroll cue.
// S05 L-B — bottom banners/toasts clear the tab bar / input row.
// S05 L-C — install-guide modal closes on backdrop click.
// S03 L4 — a stale download shows an honest error, never a JSON blob.
// S02 M-R2-4 — Deploy poll resumes when the modal reopens mid-deploy.
// R2 merge — live-panel fetch storm: fetchHistory reads onTabsChange
// through a ref (stable fetchers) and bails out when history is unchanged.

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../../../src');

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}

const CODER = read('components/GoogleAIStudioCoderView.tsx');
const APP = read('App.tsx');
const PANEL = read('components/LiveBrowserPanel.tsx');
const DEPLOY = read('components/DeployButton.tsx');
const GITHUB = read('components/GitHubConnectButton.tsx');
const FIREBASE_BTN = read('components/FirebaseConnectButton.tsx');
const PWA = read('components/PWAInstallButton.tsx');
const SETTINGS = read('components/SettingsModal.tsx');
const FIREBASE_MODAL = read('components/FirebaseModal.tsx');
const GITHUB_SYNC = read('components/GitHubSyncModal.tsx');
const OFFLINE = read('components/OfflineIndicator.tsx');
const HOOK = read('lib/useModalKeyboard.ts');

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

function assertAbsent(haystack: string, needle: string, where: string): void {
  assert.ok(!haystack.includes(needle), `${where} still contains ${JSON.stringify(needle)}`);
}

// --- S05 M-A: the 9 icon-only buttons R1 M4 missed ---
check('S05 M-A: browser toolbar buttons carry aria-labels', () => {
  assertPresent(PANEL, "aria-label={tabs.length >= MAX_LIVE_TABS ? POOL_FULL_MSG : 'Open a new live tab'}", 'new-tab button');
  assertPresent(PANEL, "aria-label={adblockById[activeTab.id] ? 'Ads blocked — tap to allow ads again' : 'Block ads and trackers'}", 'ad-block button');
  assertPresent(PANEL, "aria-label={viewportMobileById[activeTab.id] ? 'Mobile width (360px) — tap for desktop width' : 'Desktop width (1366px) — tap for mobile width (360px)'}", 'viewport button');
  assertPresent(PANEL, "aria-label={activeTab ? 'Go' : 'Start browsing'}", 'Go button');
  assertPresent(PANEL, "aria-label={fitWidth ? 'Fit screen — show the whole page' : 'Fit width — fill the screen width'}", 'fit-width buttons');
  assertPresent(PANEL, "aria-label={isFullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen — fill the whole screen (Esc to exit)'}", 'fullscreen button');
  const count = (PANEL.match(/aria-label/g) ?? []).length;
  assert.ok(count >= 57, `LiveBrowserPanel.tsx has ${String(count)} aria-labels, expected >= 57 (was 50 before R2)`);
});
check('S05 M-A: fallback input-row buttons carry aria-labels', () => {
  assertPresent(APP, "aria-label={liveCallMode ? 'Live call mode — tap to switch back to push-to-talk' : 'Live voice call — tap to switch to live mode'}", 'live-call toggle');
  assertPresent(APP, 'aria-label={liveCallActive ? "End live call" : isWorkRunning ? "Stop" : "Send"}', 'Send/Stop button');
  const count = (APP.match(/aria-label/g) ?? []).length;
  assert.ok(count >= 25, `App.tsx has ${String(count)} aria-labels, expected >= 25 (was 23 before R2)`);
});

// --- S05 M-B: modal keyboard handling (shared hook) ---
check('S05 M-B: shared useModalKeyboard hook handles Escape + focus', () => {
  assertPresent(HOOK, "if (e.key === 'Escape')", 'Escape close');
  assertPresent(HOOK, 'document.addEventListener(\'keydown\', onKeyDown)', 'document keydown listener');
  assertPresent(HOOK, '[data-modal-autofocus]', 'focus-into-dialog target');
  assertPresent(HOOK, 'triggerAtOpenRef', 'trigger capture for focus return');
  assertPresent(HOOK, 'getClientRects().length > 0', 'hidden-trigger check before focus return');
  assertPresent(HOOK, 'fallbackFocusSelector', 'More-button fallback for focus return');
});
for (const [name, src] of [
  ['DeployButton', DEPLOY],
  ['GitHubConnectButton', GITHUB],
  ['FirebaseConnectButton', FIREBASE_BTN],
  ['PWAInstallButton', PWA],
  ['SettingsModal', SETTINGS],
  ['FirebaseModal', FIREBASE_MODAL],
  ['GitHubSyncModal', GITHUB_SYNC],
] as const) {
  check(`S05 M-B: ${name} uses the modal-keyboard hook`, () => {
    assertPresent(src, "import { useModalKeyboard } from '../lib/useModalKeyboard';", `${name} hook import`);
    assertPresent(src, 'useModalKeyboard(', `${name} hook call`);
    assertPresent(src, 'data-modal-autofocus', `${name} autofocus target`);
    assertPresent(src, 'role="dialog"', `${name} dialog role`);
    assertPresent(src, 'aria-modal="true"', `${name} aria-modal`);
  });
}
check('S05 M-B: header modals return focus via the More-button fallback', () => {
  for (const src of [DEPLOY, GITHUB, FIREBASE_BTN, PWA]) {
    assertPresent(src, "fallbackFocusSelector: '[aria-label=\"More actions\"]'", 'More-button fallback selector');
    assertPresent(src, 'ref={triggerRef}', 'trigger ref');
  }
});

// --- S05 M-C: settings dialogs scroll on short viewports ---
for (const [name, src] of [
  ['SettingsModal', SETTINGS],
  ['FirebaseModal', FIREBASE_MODAL],
  ['GitHubSyncModal', GITHUB_SYNC],
] as const) {
  check(`S05 M-C: ${name} dialog scrolls on short viewports`, () => {
    assertPresent(src, 'overflow-y-auto', `${name} scrollable`);
    assertPresent(src, 'max-h-[90vh]', `${name} viewport cap`);
    assertPresent(src, 'my-auto', `${name} safe vertical centring`);
  });
}
check('S05 M-C: settings dialogs no longer use the unguarded pattern', () => {
  for (const src of [SETTINGS, FIREBASE_MODAL, GITHUB_SYNC]) {
    assertAbsent(src, 'rounded-2xl shadow-2xl overflow-hidden flex flex-col', 'overflow-hidden card must be gone');
  }
});

// --- S05 L-A: browser toolbar scroll cue ---
check('S05 L-A: toolbar has a right-edge scroll cue', () => {
  assertPresent(PANEL, 'toolbarCanScrollRight', 'scroll-right state');
  assertPresent(PANEL, 'updateToolbarScrollCue', 'scroll-cue updater');
  assertPresent(PANEL, 'bg-gradient-to-l from-[#0b0e14]', 'fade edge');
  assertPresent(PANEL, '<ChevronRight className="w-4 h-4 text-slate-300" />', 'chevron in the fade');
  assertPresent(PANEL, 'pointer-events-none absolute right-0 top-0 bottom-0', 'fade overlay positioning');
});

// --- S05 L-B: bottom banners/toasts clear the tab bar / input row ---
check('S05 L-B: PWA update banner sits above the bottom chrome', () => {
  assertPresent(APP, 'fixed bottom-[4.5rem] left-1/2', 'CoderView banner above the tab bar');
  assertPresent(APP, 'fixed bottom-24 left-1/2', 'fallback banner above the input row');
  assertAbsent(APP, 'fixed bottom-4 left-1/2', 'bottom-4 banner must be gone');
});
check('S05 L-B: offline indicator + GitHub toast sit above the bottom chrome', () => {
  assertPresent(OFFLINE, 'fixed bottom-24 left-4', 'offline indicator above the bottom chrome');
  assertAbsent(OFFLINE, 'fixed bottom-4 left-4', 'bottom-4 offline indicator must be gone');
  assert.ok(!GITHUB.includes('fixed bottom-4 right-4'), 'bottom-4 GitHub toast must be gone');
  assertPresent(GITHUB, 'fixed bottom-24 right-4', 'GitHub toast above the bottom chrome');
});

// --- S05 L-C: install-guide modal closes on backdrop click ---
check('S05 L-C: install-guide modal closes on backdrop click', () => {
  assertPresent(PWA, '<div className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm overflow-y-auto" onClick={() => { setShowGuideModal(false); }}>', 'guide backdrop click');
});

// --- S03 L4: stale download shows an honest error, never a JSON blob ---
check('S03 L4: download tap re-checks the live list first', () => {
  assertPresent(PANEL, 'handleDownloadClick', 'download check handler');
  assertPresent(PANEL, 'onClick={(e) => { void handleDownloadClick(e, d); }}', 'download anchor wiring');
  assertPresent(PANEL, 'is no longer available — the download expired.', 'stale-download error');
  assertPresent(PANEL, 'setDownloads((prev) => prev.filter((x) => x.id !== d.id))', 'stale row dropped');
  assertPresent(PANEL, 'Could not check this download', 'failed-check error');
});

// --- S02 M-R2-4: Deploy poll resumes when the modal reopens mid-deploy ---
check('S02 M-R2-4: reopening the modal resumes a running deploy poll', () => {
  assertPresent(DEPLOY, 'resumeJobPoll', 'poll-resume helper');
  assertPresent(DEPLOY, 'jobRef', 'latest-job ref for the open effect');
  assertPresent(DEPLOY, 'if (running !== null && !TERMINAL.has(running.stage)', 'resume condition');
  assertPresent(DEPLOY, 'jobsBySessionRef.current.get(sessionKeyRef.current)?.id === running.id', 'resume only own-session job');
  assertPresent(DEPLOY, 'void resumeJobPoll(running.id);', 'resume call on reopen');
  assertPresent(DEPLOY, 'r.status === 404', 'lost-job handling');
  assertPresent(DEPLOY, 'setJob(null);', 'stale job cleared when the server lost it');
});

// --- R2 merge: live-panel fetch storm (G5 new finding) ---
// The CoderView wraps onTabsChange in an inline arrow, so its identity
// changed on every parent render; fetchHistory depended on it, so the
// polling effect re-subscribed (and re-fetched immediately) on every
// render, while the updater always returned a new array, re-rendering
// the parent — ~10 fetches/second. Fixed: the callback is read through
// a ref (stable fetchers) and the updater bails out when nothing changed.
check('R2 merge: fetchHistory reads onTabsChange through a ref, not a dep', () => {
  assertPresent(PANEL, 'onTabsChangeRef', 'onTabsChange ref');
  assertPresent(PANEL, 'onTabsChangeRef.current = onTabsChange;', 'ref kept current');
  assertPresent(PANEL, 'onTabsChangeRef.current((prev) => {', 'fetchHistory uses the ref');
});
check('R2 merge: fetchHistory updater bails out when history is unchanged', () => {
  assertPresent(PANEL, 'if (!tab) return prev;', 'missing tab bails out');
  assertPresent(PANEL, 'if (tab.canGoBack === canGoBack && tab.canGoForward === canGoForward', 'unchanged-values bail-out');
});
check('R2 merge: fetchHistory has stable (empty) deps', () => {
  // The fetchHistory useCallback must close over refs only — an
  // [onTabsChange] dep would re-create it on every parent render.
  const idx = PANEL.indexOf('const fetchHistory = useCallback(');
  assert.ok(idx >= 0, 'fetchHistory definition found');
  const tail = PANEL.slice(idx, idx + 2200);
  assert.ok(tail.includes('}, []);'), 'fetchHistory deps must be []');
  assert.ok(!tail.includes('[onTabsChange]'), 'fetchHistory must not depend on onTabsChange');
});

// --- R4 N4: recent-address rows are py-1 (24.5px, were 17px) ---
// A 17px row 4px from its neighbour meant a missed tap landed on the
// WRONG address and navigated; py-1 (16.5 + 8 = 24.5px) clears the floor.
check('R4 N4: recent-address rows are py-1 (24.5px targets)', () => {
  assertPresent(PANEL, 'className="block w-full text-left truncate text-[11px] text-indigo-300 hover:text-indigo-200 py-1"', 'recent-address row');
  assertAbsent(PANEL, 'className="block w-full text-left truncate text-[11px] text-indigo-300 hover:text-indigo-200"', 'unpadded recent-address row must be gone');
});

// --- No regressions: R1 portaled modals + tab-bar fix intact ---
check('No regression: header modals still portaled', () => {
  for (const src of [DEPLOY, GITHUB, FIREBASE_BTN, PWA]) {
    assertPresent(src, 'createPortal(', 'portal');
    assertPresent(src, 'document.body,', 'portal target');
  }
});
check('No regression: toolbar still a single scrollable row', () => {
  assertPresent(PANEL, 'flex-nowrap overflow-x-auto', 'toolbar single row');
});
check('No regression: CoderView tab bar still 360px-safe', () => {
  assertPresent(CODER, 'hidden sm:inline">Browser</span>', 'Browser label hides below sm');
});
check('S05 360px: fallback header badge hides below sm so the scroll row has width', () => {
  assertPresent(APP, 'hidden sm:flex items-center gap-1.5 mt-0.5', 'IndexedDB badge hidden below sm');
  assertAbsent(APP, '<div className="flex items-center gap-1.5 mt-0.5">', 'unconditional badge row gone');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
