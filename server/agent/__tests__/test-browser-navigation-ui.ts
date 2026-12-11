// Browser-parity Phase 2 — navigation UI audit (static).
//
// Run: npx tsx server/agent/__tests__/test-browser-navigation-ui.ts
// Exit 0 on pass, non-zero on failure.
//
// Reads LiveBrowserPanel.tsx and asserts the Phase 2 navigation UI is
// present and icon-only (the user's "আর কোনো লেখা থাকবে না অপ্রয়োজনীয়"
// rule): back / forward / reload buttons in all three surfaces (full
// toolbar, mini header, view-mode cluster), disabled at the history
// bounds, no label text; session restore (same URL, fresh session) in
// both error blocks and both stalled overlays; history refresh +
// background-tab keep-alive reporting; 360px toolbar shape (flex-wrap
// row, shrinking URL bar). No live browser needed.

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PANEL = fs.readFileSync(
  path.join(HERE, '../../../src/components/LiveBrowserPanel.tsx'),
  'utf8',
);

// Visible text only: drop line/block comments and title attributes
// (tooltips show on hover/long-press, never as screen text).
function visibleText(src: string): string {
  return src
    .replace(/\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/title="[^"]*"/g, '')
    .replace(/title=\{[^}]*\}/g, '');
}

const panelVisible = visibleText(PANEL);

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

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function assertPresent(haystack: string, needle: string, where: string): void {
  assert.ok(haystack.includes(needle), `${where} is missing ${JSON.stringify(needle)}`);
}

function assertAbsent(haystack: string, needle: string, where: string): void {
  assert.ok(!haystack.includes(needle), `${where} still has ${JSON.stringify(needle)}`);
}

// --- Nav buttons in all three surfaces (full toolbar, mini header,
// view-mode cluster): icon-only, via title tooltips, no label text. ---
for (const label of ['Back', 'Forward', 'Reload']) {
  check(`nav button "${label}" exists in all three surfaces`, () => {
    assert.strictEqual(count(PANEL, `title="${label}"`), 3, `title="${label}" must appear 3 times (full + mini + view mode), got ${String(count(PANEL, `title="${label}"`))}`);
  });
}

check('nav buttons carry no label text (icon-only)', () => {
  for (const label of ['Back', 'Forward', 'Reload']) {
    assertAbsent(panelVisible, `>${label}<`, 'LiveBrowserPanel');
  }
});

check('nav buttons use the ArrowLeft / ArrowRight / RotateCw icons', () => {
  // The import line grows as later phases add icons — assert the three
  // nav icons are imported, not the exact tail of the line.
  const importMatch = PANEL.match(/import \{([^}]+)\} from 'lucide-react'/);
  assert.ok(importMatch, 'lucide-react import not found in LiveBrowserPanel.tsx');
  for (const icon of ['ArrowLeft', 'ArrowRight', 'RotateCw']) {
    assert.ok(importMatch[1].includes(icon), `lucide-react import must include ${icon}`);
  }
  assertPresent(PANEL, '<ArrowLeft className="w-4 h-4" />', 'full toolbar back icon');
  assertPresent(PANEL, '<ArrowRight className="w-4 h-4" />', 'full toolbar forward icon');
  assertPresent(PANEL, '<RotateCw className="w-4 h-4" />', 'full toolbar reload icon');
  assertPresent(PANEL, '<ArrowLeft className="w-3.5 h-3.5" />', 'mini header back icon');
  assertPresent(PANEL, '<RotateCw className="w-3.5 h-3.5" />', 'mini header reload icon');
});

// --- Disabled at the history bounds ---
check('back/forward disabled at the history bounds in every surface', () => {
  // R4 L-3: the literal predates the userInputLocked clause — the
  // buttons ARE disabled at the bounds, with userInputLocked as well.
  assert.strictEqual(count(PANEL, 'disabled={navBusy || userInputLocked || !activeTab.canGoBack}'), 2, 'full + mini back must disable on !canGoBack');
  assert.strictEqual(count(PANEL, 'disabled={navBusy || userInputLocked || !activeTab.canGoForward}'), 2, 'full + mini forward must disable on !canGoForward');
  assertPresent(PANEL, 'disabled={navBusy || userInputLocked || !activeTab?.canGoBack}', 'view-mode back must disable on !canGoBack');
  assertPresent(PANEL, 'disabled={navBusy || userInputLocked || !activeTab?.canGoForward}', 'view-mode forward must disable on !canGoForward');
  assert.strictEqual(count(PANEL, 'disabled={navBusy || userInputLocked}'), 3, 'full + mini + view-mode reload must disable while a nav round-trip is in flight');
});

check('LiveBrowserSession carries the history state', () => {
  assertPresent(PANEL, 'canGoBack?: boolean;', 'LiveBrowserSession');
  assertPresent(PANEL, 'canGoForward?: boolean;', 'LiveBrowserSession');
});

// --- History refresh (active tab + 30 s tick) ---
check('history refreshes on tab change and every 30 s', () => {
  assertPresent(PANEL, 'getLiveJson(`/api/browser/live/history?sessionId=', 'fetchHistory');
  assertPresent(PANEL, 'const HISTORY_REFRESH_MS = 30 * 1000;', 'history refresh interval');
  assertPresent(PANEL, 'void fetchHistory(activeTabId);', 'history refresh on tab change');
});

// --- Background-tab keep-alive reporting ---
check('panel reports all open tabs for keep-alive every 5 min', () => {
  assertPresent(PANEL, "fetch('/api/browser/live/keepalive'", 'keep-alive report');
  assertPresent(PANEL, 'const KEEPALIVE_REPORT_MS = 5 * 60 * 1000;', 'keep-alive report interval');
  assertPresent(PANEL, 'JSON.stringify({ sessionIds: ids })', 'keep-alive report body');
});

// --- Session restore (same URL, fresh session) ---
check('session restore reopens the same URL in a fresh session', () => {
  assertPresent(PANEL, 'const handleRestoreTab = useCallback', 'handleRestoreTab');
  assertPresent(PANEL, "postLive('start', { url: url || undefined })", 'restore starts a fresh session with the same URL');
  assertPresent(PANEL, 'canGoBack: false, canGoForward: false', 'restored tab starts with a fresh history');
  assertPresent(PANEL, 'const [sessionGone, setSessionGone] = useState(false);', 'sessionGone state');
});

check('Restore button in both error blocks and both stalled overlays', () => {
  assert.strictEqual(count(PANEL, 'title="Restore this tab'), 4, `Restore must appear 4 times (full error + full stalled + mini error + mini stalled), got ${String(count(PANEL, 'title="Restore this tab'))}`);
  assert.strictEqual(count(PANEL, 'onClick={() => void handleRestoreTab()}'), 4, 'all four Restore buttons must call handleRestoreTab');
});

check('session-gone stream error shows Restore, not wake-retry', () => {
  assertPresent(PANEL, 'if (data.sessionGone) {', 'onFrameData session-gone branch');
  assertPresent(PANEL, 'sessionGoneLocal = true;', 'wake-retry guard flag');
  assertPresent(PANEL, 'try { es?.close(); } catch', 'transports closed on session-gone (no EventSource reconnect loop)');
});

// --- 360px toolbar shape: ONE scrollable row, the URL bar shrinks ---
// R1 S05 M6: the old flex-wrap row grew to 3–4 rows at 360px and squeezed
// the screencast. The toolbar is now a single horizontally scrollable
// row (flex-nowrap + overflow-x-auto); every button stays reachable by
// scrolling, and the frame keeps its height.
check('toolbar is one scrollable row at 360px and the URL bar shrinks', () => {
  assertPresent(PANEL, 'flex-nowrap overflow-x-auto', 'toolbar row must be a single scrollable row (flex-nowrap + overflow-x-auto)');
  assert.ok(!PANEL.includes('flex items-center gap-2 px-3 py-2 border-b border-slate-800 flex-shrink-0 flex-wrap'), 'the old wrapping toolbar row must be gone');
  assertPresent(PANEL, 'flex-1 min-w-[120px] bg-[#131722]', 'URL bar must shrink (flex-1, min-w 120px)');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
