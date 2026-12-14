// ROUND 5 — frontend fixes (N1, N2, N3).
//
// Run: npx tsx server/agent/__tests__/test-r5-frontend-fixes.ts
// Exit 0 on pass, non-zero on failure. No server, no browser, no network:
// the test reads the source files and the live-proof script and asserts
// the classes / selectors that implement the fixes. The live geometry
// twin is scripts/frontend-360-proof.mts (real headless Chromium).
//
//   N1 — the live 360px proof's M69+H30 section is rewritten against the
//        current UI: ZIP lives in the Export menu (Download All (ZIP)),
//        the artifacts top bar is h-11 (44px), Edit is title="Edit file",
//        Copy is aria-label="Copy file contents". Proof-only; no app code
//        changes for N1.
//   N2 — SandpackPreview Console toggle is py-1 (24.5px): py-0.5 over the
//        footer bar's inherited text-[11px] was 20.5px, under the 24px
//        floor. The className-only sweep missed it because the button
//        carries no text-size class of its own.
//   N3 — nine more title-only icon buttons gain an aria-label (same
//        defect class as R3 N5, different sites): LogsModal Refresh /
//        Clear, VoiceInput mute / mic, CoderView Sandpack Code toggle /
//        Annotate, ArtifactsExplorer Edit, GoogleCookieImport section
//        header toggle / refresh status.
//
// Each fix carries a NEGATIVE CONTROL: the same predicate run against
// the pre-fix numbers / selectors must FAIL — proving the assertion can
// actually detect the defect instead of passing unconditionally.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const proofSrc = readFileSync(path.join(WORKTREE, 'scripts', 'frontend-360-proof.mts'), 'utf8');
const sandpackSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'SandpackPreview.tsx'), 'utf8');
const logsSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'LogsModal.tsx'), 'utf8');
const voiceSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'VoiceInput.tsx'), 'utf8');
const coderSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'GoogleAIStudioCoderView.tsx'), 'utf8');
const artifactsSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'ArtifactsExplorer.tsx'), 'utf8');
const cookieSrc = readFileSync(path.join(WORKTREE, 'src', 'components', 'GoogleCookieImport.tsx'), 'utf8');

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

// --- N1: stale M69+H30 selectors are gone from the live proof -------------
check('N1: no stale M69+H30 selector remains in the live proof', () => {
  // The old waitFor could never resolve: this string occurs nowhere in
  // src/ since the M69 fix moved ZIP into the Export menu, so the proof
  // died after 30s looking like an app failure.
  mustNotContain(proofSrc, '[aria-label="Download Entire Project (ZIP)"]', 'stale ZIP aria-label');
  // The old header assert: the artifacts top bar is h-11 (44px), and the
  // only div.h-12 in the CoderView is the preview toolbar — a
  // mutually-exclusive render branch, so no h-12 ancestor exists on the
  // Artifacts tab at all.
  mustNotContain(proofSrc, "closest('div.h-12')", 'stale h-12 header lookup');
  mustNotContain(proofSrc, 'header must stay 48px tall', 'stale 48px header assert');
  // The old Edit title (now "Edit file") and the old Copy finder (the
  // header Copy button is icon-only, no text node — it never matched).
  mustNotContain(proofSrc, '[title="Edit this file"]', 'stale Edit title');
  mustNotContain(proofSrc, "b.textContent.trim() === 'Copy'", 'stale text-based Copy finder');
  // Negative control — the old waitFor expression itself must be gone:
  // re-adding it would resurrect the 30s timeout.
  mustNotContain(proofSrc, "waitFor(`document.querySelector('[aria-label=\"Download Entire Project (ZIP)\"]'", 'stale ZIP waitFor form');
});
check('N1: proof opens the Export menu and waits for the ZIP item', () => {
  // Bengali-first label রপ্তানি replaced Export (annotated pin).
  mustContain(proofSrc, "find(b => b.textContent.trim() === 'রপ্তানি').click()", 'proof clicks the রপ্তানি (Export) button');
  mustContain(proofSrc, "find(s => s.textContent.trim() === 'Download All (ZIP)')", 'proof finds the Download All (ZIP) menu item');
  mustContain(proofSrc, 'Export menu (Download All (ZIP))', 'proof waits for the ZIP item to render');
  // The ZIP item only renders while the menu is open, so the wait must
  // come after the Export click, not before it.
  const clickIdx = proofSrc.indexOf("find(b => b.textContent.trim() === 'রপ্তানি').click()");
  const waitIdx = proofSrc.indexOf("await waitFor(`[...document.querySelectorAll('span')]");
  assert.ok(clickIdx > 0 && waitIdx > clickIdx, 'Export click must precede the ZIP wait');
});
check('N1: proof pins the real h-11 (44px) header and the on-screen ZIP / Edit / Copy', () => {
  mustContain(proofSrc, "zip.closest('div.h-11')", 'header lookup uses the real h-11 top bar');
  mustContain(proofSrc, 'headerRect.height === 44', 'header assert pins 44px');
  mustContain(proofSrc, 'M69: Download All (ZIP) menu item must be on-screen', 'ZIP on-screen assert');
  mustContain(proofSrc, '[aria-label="Edit file"]', 'Edit found by aria-label (title is Bengali, B29)');
  mustContain(proofSrc, '[aria-label="Copy file contents"]', 'Copy found by aria-label');
  // The Edit button carries title="Edit file" only once its file has
  // loaded; before that the same button reads "Waiting for file to
  // load…". The proof never sends a message, so no file ever loads —
  // the fallback keeps H30 measurable instead of timing out.
  mustContain(proofSrc, '[aria-label="Waiting for file to load…"]', 'Edit waiting-state aria-label fallback');
});
check('N1: proof closes the Export menu afterwards, and the Send / VoiceCall pins still hold', () => {
  // The menu's fixed inset-0 backdrop would swallow the next section's
  // clicks (it closes the menu instead of switching mode).
  mustContain(proofSrc, '[aria-label="Close export menu"]', 'proof closes the Export menu after measuring');
  const shotIdx = proofSrc.indexOf("shot('artifacts-360.png')");
  const closeIdx = proofSrc.indexOf('[aria-label="Close export menu"]');
  assert.ok(shotIdx > 0 && closeIdx > shotIdx, 'menu must close after the artifacts screenshot, before the next section');
  // Collateral guard (standing L79 adjudication, Pass3-merge R5
  // annotated pin): Send is 40x40 by deliberate R2 design (w-10 h-10,
  // C26-L2) and VoiceCall 40x36 below sm — the N1 rewrite must not
  // disturb them.
  mustContain(proofSrc, 'sendRect.width === 40 && sendRect.height === 40', 'proof L79 assert still pins 40x40');
  mustContain(proofSrc, 'liveCallBtn.width === 40 && liveCallBtn.height === 36', 'proof H29 residual assert still pins 40x36');
  mustNotContain(proofSrc, 'sendRect.width === 32', 'no stale 32x32 Send pin may remain in the proof');
});

// --- N2: SandpackPreview Console toggle is py-1 (24.5px) ------------------
check('N2: Console toggle is py-1 (24.5px), not py-0.5 (20.5px)', () => {
  // M1 (audit slice 29): the old version asserted literal arithmetic
  // (16.5 + 8 >= 24) against itself — it could pass while production
  // missed the floor. Every input is now READ OUT OF SandpackPreview
  // source: the toggle's py-1, the footer bar's text-[11px] (whose
  // line-height is 11px x the documented 1.5 leading factor = 16.5px)
  // and h-8. A production change to any of them moves the numbers and
  // fails here. The old py-0.5 (4px total) stays a documented pre-fix
  // constant for the negative control — the class is gone from source.
  const toggleMatch = sandpackSrc.match(/'inline-flex items-center gap-1 px-2 py-([\d.]+) rounded-md/);
  assert.ok(toggleMatch?.[1], 'Console toggle class (py-N) must exist in SandpackPreview source');
  const togglePadPx = Number(toggleMatch[1]) * 4 * 2; // py-1 = 4px top + 4px bottom
  const footerFontMatch = sandpackSrc.match(/className="h-8 border-t border-slate-800\/80 bg-\[#18191d\] px-3 flex items-center justify-between text-\[(\d+)px\]/);
  assert.ok(footerFontMatch?.[1], 'footer bar class (text-[Npx]) must exist in SandpackPreview source');
  const lineHeightPx = Number(footerFontMatch[1]) * 1.5;
  const footerMatch = sandpackSrc.match(/className="h-(\d+) border-t border-slate-800\/80 bg-\[#18191d\]/);
  assert.ok(footerMatch?.[1], 'footer bar class (h-N) must exist in SandpackPreview source');
  const footerPx = Number(footerMatch[1]) * 4;
  const togglePx = lineHeightPx + togglePadPx;
  assert.strictEqual(togglePx, 24.5, 'py-1 Console toggle must be 24.5px tall');
  assert.ok(togglePx >= 24, 'py-1 Console toggle must clear the 24px floor');
  assert.ok(togglePx <= footerPx, 'py-1 toggle must still fit the h-8 footer bar');
  assert.ok(lineHeightPx + 4 < 24, 'negative control: old py-0.5 toggle (20.5px) must miss the floor');
  mustContain(sandpackSrc, "'inline-flex items-center gap-1 px-2 py-1 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0'", 'Console toggle is py-1');
  mustNotContain(sandpackSrc, 'px-2 py-0.5 rounded-md', 'no py-0.5 Console toggle may remain');
});
check('N2: the inherited-size premise still holds (footer bar is text-[11px])', () => {
  // If the footer bar ever gains its own size class or the button gains
  // one, this arithmetic stops describing the button — flag it then.
  mustContain(sandpackSrc, "className=\"h-8 border-t border-slate-800/80 bg-[#18191d] px-3 flex items-center justify-between text-[11px] text-slate-400 flex-shrink-0\"", 'footer bar still sets text-[11px]');
  // The button itself must still carry no text-size class of its own —
  // that absence is exactly what made the old sweep blind to it. (Check
  // only the button's own className block, between its onClick and
  // aria-expanded — the footer bar's text-[11px] sits above it.)
  const btnStart = sandpackSrc.indexOf('onClick={() => { setShowConsole((v) => !v); }}');
  const btnEnd = sandpackSrc.indexOf('aria-expanded={showConsole}', btnStart);
  assert.ok(btnStart > 0 && btnEnd > btnStart, 'Console toggle must exist');
  const btnBlock = sandpackSrc.slice(btnStart, btnEnd);
  assert.ok(!btnBlock.includes('text-[11px]') && !btnBlock.includes('text-xs'), 'Console toggle must carry no own text-size class (inherits the footer 11px)');
});

// --- N3: nine title-only icon buttons gain an aria-label -------------------
check('N3: LogsModal Refresh + Clear carry matching aria-labels', () => {
  // The Close button in the same header row already had
  // aria-label="Close logs" — the pattern was applied selectively.
  mustContain(logsSrc, 'title="Refresh logs"\n              aria-label="Refresh logs"', 'Refresh logs aria-label');
  mustContain(logsSrc, 'title="Clear all logs"\n              aria-label="Clear all logs"', 'Clear all logs aria-label');
});
check('N3: VoiceInput mute + mic carry matching aria-labels', () => {
  mustContain(voiceSrc, "aria-label={voiceMuted ? 'Voice replies muted — tap to hear replies spoken' : 'Voice replies on — tap to mute spoken replies'}", 'mute aria-label mirrors its dynamic title');
  // The mic title is a three-way ternary; the label must repeat it, so
  // each branch string appears twice (title + aria-label).
  for (const branch of ['Speaking — tap to stop', 'Tap to stop recording', 'Voice input (Bengali) — tap and speak']) {
    const hits = voiceSrc.split(`'${branch}'`).length - 1;
    assert.strictEqual(hits, 2, `mic branch ${JSON.stringify(branch)} must appear twice (title + aria-label), got ${String(hits)}`);
  }
});
check('N3: CoderView Sandpack Code toggle + Annotate carry matching aria-labels', () => {
  mustContain(coderSrc, 'aria-label="Toggle Sandpack Code Editor"', 'Code toggle aria-label');
  // Annotate's title is a four-way Bengali ternary; the label must
  // repeat it, so the first branch appears twice (title + aria-label).
  // The Desktop/Mobile/Reload/Copy buttons in the same toolbar already
  // carry aria-label — Annotate was the outlier.
  const hits = coderSrc.split('"অ্যানোটেট শুধু HTML প্রিভিউতে চালু থাকে"').length - 1;
  assert.strictEqual(hits, 2, `Annotate branch must appear twice (title + aria-label), got ${String(hits)}`);
});
check('N3: ArtifactsExplorer Edit + GoogleCookieImport header toggle / refresh carry matching aria-labels', () => {
  mustContain(artifactsSrc, "aria-label={!artifactLoaded ? 'Waiting for file to load…' : 'Edit file'}", 'Edit aria-label mirrors its dynamic title');
  // The Copy button in the same group already had
  // aria-label="Copy file contents" — Edit was the outlier.
  mustContain(cookieSrc, 'title={title}\n        aria-label={title}', 'cookie section header toggle aria-label mirrors its title');
  mustContain(cookieSrc, 'title="অবস্থা আবার যাচাই করুন"\n              aria-label="অবস্থা আবার যাচাই করুন"', 'cookie refresh aria-label');
});

if (failures.length > 0) {
  console.error(`\ntest-r5-frontend-fixes: ${String(failures.length)} of ${String(checks)} checks FAILED`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-r5-frontend-fixes: ALL ${String(checks)} checks passed (N1 proof rewrite, N2 Console toggle 24.5px, N3 nine aria-labels + negative controls)`);
process.exit(0);
