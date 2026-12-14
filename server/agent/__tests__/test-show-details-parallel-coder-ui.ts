/**
 * Show details: per-file parallel-coder progress — UI leg (AI Studio
 * prompt "google-ai-studio-prompt-show-details-parallel-coder-files.md").
 *
 * Static audit (repo convention — see test-r1-client-ui.ts): no live
 * browser needed. Asserts the rendering chain for the per-file list the
 * server now emits on each parallel-coder step:
 *
 *   server emits `detail` (per-file list) + `output` (running summary)
 *   on the stable step id
 *     → SSE `action_step` carries them
 *     → src/lib/gemini.ts maps `detail` onto the client's `details`
 *     → App.tsx upserts by step id, so later updates replace the
 *       per-file list on the SAME step
 *     → ActionHistoryAccordion renders `step.details` / `step.output`
 *       only inside the Show-details-gated block; with Show details
 *       off (and the step not manually expanded) only the step label
 *       shows — a running step shows NO details either: running
 *       status alone must never expand a step (H1).
 *
 * The live behaviour (open Show details mid-build and watch the list
 * move) is covered by the server test's step sequence
 * (test-show-details-parallel-coder-files.ts) — a headless render check
 * is out of scope for this repo's static UI tests.
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-show-details-parallel-coder-ui.ts`,
 * node:assert. Run from the repo root.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../../../src');
const SERVER = path.join(HERE, '..');

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), 'utf8');
}
function readServer(rel: string): string {
  return fs.readFileSync(path.join(SERVER, rel), 'utf8');
}

const ACCORDION = read('components/ActionHistoryAccordion.tsx');
const GEMINI = read('lib/gemini.ts');
const APP = read('App.tsx');
const PARALLEL = readServer('parallelBuild.ts');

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

// The gated block: details/output render only when the step is expanded
// AND carries details content.
const gatedMarker = '{isExpanded && hasDetailsContent && (';
check('accordion: details/output render only inside the gated block', () => {
  assertPresent(ACCORDION, gatedMarker, 'ActionHistoryAccordion');
  const gateAt = ACCORDION.indexOf(gatedMarker);
  for (const render of ['{step.details}', '{step.output}']) {
    const at = ACCORDION.indexOf(render);
    assert.ok(at > gateAt, `${render} must render inside the gated block, not outside it`);
  }
});

// Expansion requires Show details (or a manual click on the step);
// the per-file list is never rendered unconditionally, and a running
// step does NOT auto-expand: with Show details off it shows its label
// only, like every other step (H1 — the old line expanded running
// steps, which contradicted the labels-only standing rule).
check('accordion: expansion is gated on showDetails', () => {
  assertPresent(
    ACCORDION,
    'const isExpanded = showDetails || isManuallyExpanded;',
    'ActionHistoryAccordion',
  );
  assert.ok(
    !ACCORDION.includes("step.status === 'running' || isManuallyExpanded"),
    'a running step must not auto-expand its details with Show details off',
  );
  assertPresent(ACCORDION, 'const hasDetailsContent = Boolean(step.details || step.output || step.filePath);', 'ActionHistoryAccordion');
});

// The label row shows only the label — no details/output/file names.
check('accordion: label row renders only step.label', () => {
  assertPresent(ACCORDION, '{step.label}', 'ActionHistoryAccordion');
  const labelAt = ACCORDION.indexOf('{step.label}');
  const gateAt = ACCORDION.indexOf(gatedMarker);
  assert.ok(labelAt < gateAt, 'the label must render before (outside) the gated details block');
});

// Server → client plumbing: the SSE step's `detail` becomes the client's
// `details`, and the App upsert merges later updates onto the same step
// id (so the per-file list accumulates instead of spawning steps).
check('plumbing: SSE detail maps onto client details', () => {
  assertPresent(GEMINI, 'details: typeof raw.details', 'src/lib/gemini.ts');
  assertPresent(GEMINI, 'parseActionSteps([{', 'src/lib/gemini.ts');
});
check('plumbing: App upserts steps by id, merging new detail/output in', () => {
  assertPresent(APP, 'const idx = current.findIndex(s => s.id === step.id);', 'src/App.tsx');
  assertPresent(APP, '? current.map((s, i) => (i === idx ? { ...s, ...step } : s))', 'src/App.tsx');
});

// Server leg (behaviour pinned in the server test): every parallel-coder
// update goes out on the stable step id carrying the per-file detail +
// output, including the engine/key completion line.
check('server: coder steps carry the per-file detail and output on the stable id', () => {
  assertPresent(PARALLEL, 'const stepIds = parts.map((_, i) => `parallel_coder_${String(i)}_${String(startedAt)}`);', 'parallelBuild.ts');
  assertPresent(PARALLEL, 'detail: renderFileDetail(i),', 'parallelBuild.ts');
  // L1: the completion line is rendered per attempt — attempt 2 names
  // the retry's engine/key (chat + spare key), never the first
  // attempt's. R-L1: attempt 2 is unconditionally 'chat', and a retry
  // with no recorded key is honestly 'unpinned', never the first key.
  assertPresent(PARALLEL, 'const retryKey = attempt > 1 ? retryKeyByPart.get(i) : undefined;', 'parallelBuild.ts');
  assertPresent(PARALLEL, "const engine = attempt > 1 ? 'chat' : (opts.coderEngine ?? 'chat');", 'parallelBuild.ts');
  assertPresent(PARALLEL, 'Engine: ${engine} · Assigned key: ${keyLabel}', 'parallelBuild.ts');
  assertPresent(PARALLEL, "'unpinned'", 'parallelBuild.ts');
  assertPresent(PARALLEL, 'Missing (not produced by the coder):', 'parallelBuild.ts');
});

if (failures.length > 0) {
  console.error(`\n${String(failures.length)} UI check(s) failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\n${String(checks)} checks passed — test-show-details-parallel-coder-ui`);
