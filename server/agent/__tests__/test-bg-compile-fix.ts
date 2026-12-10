// Slice D — deterministic server-side compile after coders (2026-12-10).
//
// Diagnosis: DIAGNOSIS-turn-timeout-bg-jobs-2026-12-10.md (§8.2, §2, §1.4).
// The live turn (session_959bc57c) wrote 19/19 files with 4 coders
// (303–374 s each, ~6m19s in) and died at verification with NO verdict:
// nothing server-side ever ran the compile checker — the model was only
// TOLD to verify, and the compile step was output-less and detail-less,
// so the client stamped the generic "Turn ended or timed out" text.
//
// Run: npx tsx server/agent/__tests__/test-bg-compile-fix.ts
// Exit 0 on pass, non-zero on failure.

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolExecutionContext } from '../geminiService.ts';

const origCwd = process.cwd();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-compile-fix-test-'));
fs.mkdirSync(path.join(tmpRoot, 'projects'), { recursive: true });
process.chdir(tmpRoot);

// Production behaviour for this slice: the turn limit is DISABLED in
// live (the owner's order — no 10-minute limit), so the slow-coder
// verdict checks below run with DISABLE_TURN_TIMEOUT=true, the way the
// incident turn ran. Saved + restored at the end.
const savedDisable = process.env.DISABLE_TURN_TIMEOUT;
const savedEnable = process.env.ENABLE_TURN_TIMEOUT;
const savedNodeEnv = process.env.NODE_ENV;
process.env.DISABLE_TURN_TIMEOUT = 'true';
delete process.env.ENABLE_TURN_TIMEOUT;
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FREE_LLM_API_KEY = '';
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;

const {
  checkProjectImportsAndTypes,
  clearProjectCheckCache,
  PROJECT_CHECK_TIMEOUT_MS,
} = await import('../projectTypeCheck.ts');
const {
  runCompileAppletCheck,
  getLastCompileVerdict,
  clearCompileVerdicts,
  tscRunFingerprint,
  listFilesWithExtension,
} = await import('../geminiService.ts');
const { runDeterministicCompileCheck, executeToolWithLiveEvents } = await import('../apiOrchestrator.ts');
const { isTurnTimeLimitEnforced } = await import('../verifyEscalation.ts');
const { createActiveTurn, syncTurnCheckpointData } = await import('../turnState.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks++;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

function makeSession(sessionId: string, files: Record<string, string>): string {
  const dir = path.join(tmpRoot, 'projects', sessionId);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
  return dir;
}

function sessionFiles(sessionId: string): Record<string, string> {
  return {
    'package.json': JSON.stringify({ name: sessionId, private: true, version: '0.0.0', dependencies: {} }),
  };
}

const BROKEN = 'bg-broken';
const CLEAN = 'bg-clean';

const brokenDir = makeSession(BROKEN, {
  ...sessionFiles(BROKEN),
  'src/util.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
  'src/bad.ts': "import { add } from './util';\nconst n: number = 'oops';\nexport default add(1, n);\n",
  'src/main.ts': "import { helper } from './missing';\nexport const out = helper();\n",
});
const cleanDir = makeSession(CLEAN, {
  ...sessionFiles(CLEAN),
  'src/util.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
  'src/main.ts': "import { add } from './util';\nexport const out = add(1, 2);\n",
});

type CapturedEvent = Record<string, unknown>;
function captureEvents(): { events: CapturedEvent[]; sendEvent: (data: Record<string, unknown>) => void } {
  const events: CapturedEvent[] = [];
  return {
    events,
    sendEvent: (data: Record<string, unknown>) => {
      events.push(data);
    },
  };
}

function compileSteps(events: CapturedEvent[]): Array<Record<string, unknown>> {
  return events
    .filter((e) => e.type === 'action_step')
    .map((e) => e.step as Record<string, unknown>)
    .filter((s) => s.toolName === 'compile_applet');
}

try {
  // --- 1. The timeout value: 30 s, the same number as the tsc branch.
  await check('PROJECT_CHECK_TIMEOUT_MS is 30s, matching the tsc-subprocess timeout', async () => {
    assert.equal(PROJECT_CHECK_TIMEOUT_MS, 30000, `expected 30000, got ${String(PROJECT_CHECK_TIMEOUT_MS)}`);
    const geminiSrc = fs.readFileSync(path.join(origCwd, 'server', 'agent', 'geminiService.ts'), 'utf-8');
    assert.ok(geminiSrc.includes('timeout: 30000'), 'geminiService tsc branch must still carry timeout: 30000');
  });

  // --- 2. The in-process checker times out on a tiny budget — and never passes.
  await check('in-process checker on a 1ms budget times out (ok:false, timedOut:true, never a pass)', async () => {
    clearProjectCheckCache();
    const res = await checkProjectImportsAndTypes(brokenDir, { timeoutMs: 1 });
    assert.equal(res.ok, false, `timed-out check must not pass, got ${JSON.stringify(res)}`);
    assert.equal(res.timedOut, true, `timedOut must be true, got ${JSON.stringify(res)}`);
    assert.match(res.typeCheckError ?? '', /timed out after 1ms/, `typeCheckError must name the timeout, got ${String(res.typeCheckError)}`);
  });

  await check('a timed-out check is never cached as a verdict (a re-run with the default budget still fails honestly)', async () => {
    const res = await checkProjectImportsAndTypes(brokenDir);
    assert.equal(res.ok, false, `re-run must still fail on the real errors, got ${JSON.stringify(res)}`);
    assert.notEqual(res.timedOut, true, 're-run must not carry the timedOut flag');
    assert.match(JSON.stringify(res.issues), /TS2322/, 're-run must report the real TS2322 type error');
  });

  await check('in-process checker passes a small clean project on the default budget', async () => {
    clearProjectCheckCache();
    const res = await checkProjectImportsAndTypes(cleanDir);
    assert.equal(res.ok, true, `clean project must pass, got ${JSON.stringify(res)}`);
    assert.equal(res.timedOut, undefined, 'a passing check must not carry timedOut');
  });

  // --- 3. The extracted checker: the tool case is a thin wrapper.
  await check('runCompileAppletCheck (extracted) fails honestly on the broken project', async () => {
    clearCompileVerdicts();
    const res = await runCompileAppletCheck({ sessionId: BROKEN });
    assert.equal(res.success, false, `expected success:false, got ${JSON.stringify(res)}`);
    assert.match(String(res.output ?? ''), /TS2322/, 'output must name the TS2322 type error');
    assert.match(String(res.output ?? ''), /missing/, 'output must name the missing local module');
    const verdict = getLastCompileVerdict(BROKEN);
    assert.ok(verdict && verdict.ok === false, `recordCompileVerdict must hold ok:false, got ${JSON.stringify(verdict)}`);
  });

  await check('runCompileAppletCheck passes on the clean project', async () => {
    const res = await runCompileAppletCheck({ sessionId: CLEAN });
    assert.equal(res.success, true, `expected success:true, got ${JSON.stringify(res)}`);
    const verdict = getLastCompileVerdict(CLEAN);
    assert.ok(verdict && verdict.ok === true, `recordCompileVerdict must hold ok:true, got ${JSON.stringify(verdict)}`);
  });

  await check('compile_applet tool still routes through the extracted checker', async () => {
    const res = await executeToolWithLiveEvents('compile_applet', {}, () => {}, { sessionId: BROKEN });
    assert.equal(res.success, false, `tool must still fail on the broken project, got ${JSON.stringify(res)}`);
    assert.match(String(res.output ?? ''), /TS2322/, 'tool output must name the TS2322 type error');
  });

  // --- 4. THE INCIDENT CASE: a slow-coder turn still gets a compile verdict.
  // Coders ran 303–374 s; compile was attempted ~6m19s into the turn,
  // with the turn limit disabled in production. The deterministic
  // check must run to a real verdict here — no model call, no waiting
  // on the stream — with a step that carries a real detail AND output,
  // so the generic "Turn ended or timed out" text can never misfire.
  await check('slow-coder turn (past 10-min deadline, limit disabled) still gets a compile verdict', async () => {
    clearCompileVerdicts();
    const { events, sendEvent } = captureEvents();
    const execCtx: ToolExecutionContext = {
      sessionId: BROKEN,
      // The incident turn was ~377 s in when compile ran; a deadline
      // set that long ago is already past — with the limit disabled
      // (production) the check must run anyway.
      turnDeadlineMs: Date.now() - 377_000,
    };
    const result = await runDeterministicCompileCheck(sendEvent, execCtx);
    assert.equal(result.ok, false, `expected a failing verdict, got ${JSON.stringify(result)}`);
    assert.equal(result.timedOut, false, 'a type-error failure is not a timeout');
    assert.match(result.brief, /TS2322/, `brief must name the TS2322 error, got ${result.brief}`);
    const steps = compileSteps(events);
    assert.ok(steps.length >= 2, `expected a running + a final compile_applet step, got ${String(steps.length)}`);
    // The misfire fix lives on the RUNNING step: while compile runs,
    // the step must carry a real detail (the session project dir) so
    // normalizeSettledSteps can never stamp the generic "Turn ended
    // or timed out" text onto it — the incident's exact failure.
    const running = steps.find((s) => s.status === 'running');
    assert.ok(running, 'expected a running compile_applet step');
    assert.equal(running.detail, `projects/${BROKEN}`, `running compile step must carry the session project dir as its detail, got ${JSON.stringify(running.detail)}`);
    // The FINAL step carries the failure brief as its detail (H1/L13)
    // and the error output — so it too is never output-less AND
    // detail-less at settle time.
    const done = steps[steps.length - 1];
    assert.equal(done.status, 'error', `final compile step must be error, got ${String(done.status)}`);
    assert.match(String(done.detail ?? ''), /TS2322/, `final compile step detail must name the TS2322 error, got ${JSON.stringify(done.detail)}`);
    assert.match(String(done.output ?? ''), /TS2322/, `compile step output must name the TS2322 error, got ${JSON.stringify(done.output)}`);
    assert.ok(execCtx.lastCompileVerdict && execCtx.lastCompileVerdict.ok === false, 'execCtx.lastCompileVerdict must hold the failing verdict');
    const recorded = getLastCompileVerdict(BROKEN);
    assert.ok(recorded && recorded.ok === false, 'getLastCompileVerdict must agree with the deterministic verdict');
  });

  await check('slow-coder control: with the limit ENFORCED the same past deadline refuses to start the tool', async () => {
    delete process.env.DISABLE_TURN_TIMEOUT;
    process.env.ENABLE_TURN_TIMEOUT = 'true';
    try {
      const { events, sendEvent } = captureEvents();
      const execCtx: ToolExecutionContext = { sessionId: BROKEN, turnDeadlineMs: Date.now() - 377_000 };
      const result = await runDeterministicCompileCheck(sendEvent, execCtx);
      assert.equal(result.ok, false, 'refused check must not report ok');
      assert.match(result.brief, /Turn time budget spent/, `brief must name the spent budget, got ${result.brief}`);
      assert.equal(compileSteps(events).length, 0, 'a refused check must emit no compile step at all');
} finally {
      delete process.env.ENABLE_TURN_TIMEOUT;
      process.env.DISABLE_TURN_TIMEOUT = 'true';
    }
  });

  await check('deterministic compile passes a clean project with a done step carrying the project-dir detail', async () => {
    const { events, sendEvent } = captureEvents();
    const execCtx: ToolExecutionContext = { sessionId: CLEAN, turnDeadlineMs: Date.now() - 377_000 };
    const result = await runDeterministicCompileCheck(sendEvent, execCtx);
    assert.equal(result.ok, true, `expected a passing verdict, got ${JSON.stringify(result)}`);
    const steps = compileSteps(events);
    assert.ok(steps.length >= 1, 'expected at least one compile_applet step');
    const done = steps[steps.length - 1];
    assert.equal(done.status, 'done', `final compile step must be done, got ${String(done.status)}`);
    assert.equal(done.detail, `projects/${CLEAN}`, `compile step must carry the session project dir as its detail, got ${JSON.stringify(done.detail)}`);
    assert.ok(execCtx.lastCompileVerdict && execCtx.lastCompileVerdict.ok === true, 'execCtx.lastCompileVerdict must hold the passing verdict');
  });

  // --- 5. The checkpoint carries the verdict (persistence layer).
  await check('syncTurnCheckpointData persists compileVerdict on the turn record', async () => {
    const turn = createActiveTurn({ sessionId: BROKEN, ownerKey: 'test-owner', mode: 'chat', prompt: 'test' });
    syncTurnCheckpointData(turn, {
      roundsCompleted: 1,
      mutatedFiles: ['src/bad.ts'],
      didMutateFiles: true,
      calledAnyTool: true,
      planCompleted: false,
      skillsRead: [],
      repairRounds: 0,
      repairOutputTokens: 0,
      turnStartedAtMs: Date.now() - 377_000,
      verificationDone: false,
      continuationNudges: 0,
      reviewed: false,
      compileVerdict: { ok: false, brief: 'Build failed with TypeScript/import errors: src/bad.ts:1 [TS2322]', atMs: Date.now() },
    });
    assert.deepEqual(
      turn.record.checkpoint?.compileVerdict?.ok,
      false,
      `checkpoint must carry the failing compile verdict, got ${JSON.stringify(turn.record.checkpoint?.compileVerdict)}`,
    );
    assert.match(
      turn.record.checkpoint?.compileVerdict?.brief ?? '',
      /TS2322/,
      'checkpoint verdict brief must name the error',
    );
  });

  // --- 6. The divergent coder-abort check now calls the shared gate.
  await check('parallelBuild.ts:1542 calls isTurnTimeLimitEnforced (no divergent inline check)', async () => {
    const src = fs.readFileSync(path.join(origCwd, 'server', 'agent', 'parallelBuild.ts'), 'utf-8');
    assert.ok(src.includes('isTurnTimeLimitEnforced(opts.execCtx)'), 'parallelBuild must call isTurnTimeLimitEnforced(opts.execCtx)');
    assert.ok(!src.includes("DISABLE_TURN_TIMEOUT !== 'true' && opts.execCtx.turnDeadlineMs"), 'the old divergent inline check must be gone');
    assert.ok(src.includes("from './verifyEscalation.ts'"), 'the gate must come from the leaf module (no orchestrator cycle)');
  });

  await check('isTurnTimeLimitEnforced: disabled wins over a past deadline; enabled enforces it', async () => {
    const past = { turnDeadlineMs: Date.now() - 377_000 };
    process.env.DISABLE_TURN_TIMEOUT = 'true';
    delete process.env.ENABLE_TURN_TIMEOUT;
    assert.equal(isTurnTimeLimitEnforced(past), false, 'DISABLE_TURN_TIMEOUT=true must disable the limit even past the deadline');
    delete process.env.DISABLE_TURN_TIMEOUT;
    process.env.ENABLE_TURN_TIMEOUT = 'true';
    assert.equal(isTurnTimeLimitEnforced(past), true, 'ENABLE_TURN_TIMEOUT=true must enforce the limit');
    assert.equal(isTurnTimeLimitEnforced(undefined), true, 'ENABLE_TURN_TIMEOUT=true enforces even without a deadline');
    delete process.env.ENABLE_TURN_TIMEOUT;
    process.env.DISABLE_TURN_TIMEOUT = 'true';
    assert.equal(isTurnTimeLimitEnforced(undefined), false, 'DISABLE_TURN_TIMEOUT=true disables the limit entirely');
  });

  // --- 7. The false disconnect-cancels comment is corrected.
  await check('apiOrchestrator no longer claims a disconnect cancels the turn', async () => {
    const src = fs.readFileSync(path.join(origCwd, 'server', 'agent', 'apiOrchestrator.ts'), 'utf-8');
    assert.ok(!src.includes('marks the turn cancelled the same way'), 'the false sentence must be gone');
    assert.ok(src.includes('does NOT cancel the'), 'the corrected comment must state that disconnect does not cancel');
    // An actual close-handler registration passes a listener (comma);
    // a comment merely naming res.on('close') is not one.
    assert.ok(!/\.on\('close',|\.once\('close',/.test(src), 'no res.on(close, …) handler registration may exist in apiOrchestrator.ts');
    assert.ok(src.includes('export { isTurnTimeLimitEnforced }'), 'the moved gate must stay re-exported from apiOrchestrator.ts');
  });

  // --- 8. AUDIT-MINOR (2026-12-10): a user-stopped turn gets no
  // "still failing" verdict — both post-loop final checks AND both
  // failure-note paths are guarded by !isTurnCancelledFor(execCtx),
  // so a stop leaves verificationDone/verdict untouched. And
  // lint_applet joins compile_applet/compileProject in the
  // mapToolToActionStep project-dir detail fallback (it takes no
  // parameters either), so its step is never output-less AND
  // detail-less.
  await check('stopped turns skip the final compile check and the failure note; lint_applet gets the project-dir detail', async () => {
    const src = fs.readFileSync(path.join(origCwd, 'server', 'agent', 'apiOrchestrator.ts'), 'utf-8');
    const finalCheckLines = src.split('\n').filter((l) => l.includes('(!verificationDone || !execCtx.lastCompileVerdict)'));
    assert.equal(finalCheckLines.length, 2, `both loops must have a post-loop final check, found ${String(finalCheckLines.length)}`);
    for (const line of finalCheckLines) {
      assert.ok(line.includes('!isTurnCancelledFor(execCtx)'), `final check must skip a stopped turn: ${line.trim()}`);
    }
    const noteLines = src.split('\n').filter((l) => l.includes('if (didMutateFiles && !verificationDone && lastVerificationBrief'));
    assert.equal(noteLines.length, 2, `both loops must have a failure-note path, found ${String(noteLines.length)}`);
    for (const line of noteLines) {
      assert.ok(line.includes('!isTurnCancelledFor(execCtx)'), `failure note must skip a stopped turn: ${line.trim()}`);
    }
    assert.ok(
      src.includes("(toolName === 'compile_applet' || toolName === 'compileProject' || toolName === 'lint_applet') && projectDir"),
      'lint_applet must join the project-dir detail fallback in mapToolToActionStep',
    );
  });
      // --- 9. R2-P1-S12-M5/L1: the tsc-subprocess fingerprint covers
  // referenced tsconfigs and the full .ts/.tsx set, and content-hashes
  // small files (no 200-file cap, no mtime/size-only staleness).
  const fpRefDir = path.join(tmpRoot, 'fp-refs');
  fs.mkdirSync(path.join(fpRefDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(fpRefDir, 'package.json'), JSON.stringify({ name: 'fp-refs', private: true, version: '0.0.0', dependencies: {} }), 'utf-8');
  fs.writeFileSync(
    path.join(fpRefDir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true }, include: ['src'], references: [{ path: './tsconfig.app.json' }] }, null, 2),
    'utf-8',
  );
  fs.writeFileSync(
    path.join(fpRefDir, 'tsconfig.app.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true, baseUrl: '.', paths: { '@/*': ['src/*'] } }, include: ['src'] }, null, 2),
    'utf-8',
  );
  fs.writeFileSync(path.join(fpRefDir, 'src', 'main.ts'), "import { u } from '@/util';\nexport const m = u + 1;\n", 'utf-8');
  fs.writeFileSync(path.join(fpRefDir, 'src', 'util.ts'), 'export const u = 1;\n', 'utf-8');

  await check('M5: editing a referenced tsconfig.app.json changes the tsc fingerprint', async () => {
    const before = await tscRunFingerprint(fpRefDir);
    const appPath = path.join(fpRefDir, 'tsconfig.app.json');
    const appRaw = JSON.parse(fs.readFileSync(appPath, 'utf-8')) as Record<string, unknown>;
    const opts = appRaw.compilerOptions as Record<string, unknown>;
    opts.paths = { '@/*': ['./nowhere/*'] };
    fs.writeFileSync(appPath, JSON.stringify(appRaw, null, 2), 'utf-8');
    const after = await tscRunFingerprint(fpRefDir);
    assert.notEqual(after, before, 'fingerprint must change when tsconfig.app.json changes (else the stale tsc verdict replays)');
  });

  const fpCapDir = path.join(tmpRoot, 'fp-cap');
  fs.mkdirSync(path.join(fpCapDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(fpCapDir, 'package.json'), JSON.stringify({ name: 'fp-cap', private: true, version: '0.0.0', dependencies: {} }), 'utf-8');
  fs.writeFileSync(
    path.join(fpCapDir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true }, include: ['src'] }, null, 2),
    'utf-8',
  );
  for (let i = 0; i < 201; i++) {
    fs.writeFileSync(path.join(fpCapDir, 'src', `f${String(i).padStart(3, '0')}.ts`), `export const v${i} = ${i};\n`, 'utf-8');
  }

  await check('M5: editing a .ts file past the old 200-file cap changes the tsc fingerprint', async () => {
    const capped = await listFilesWithExtension(fpCapDir, ['.ts', '.tsx']);
    assert.equal(capped.length, 200, `default cap must still be 200, got ${String(capped.length)}`);
    const cappedSet = new Set(capped.map((f) => path.resolve(f)));
    const all = await listFilesWithExtension(fpCapDir, ['.ts', '.tsx'], Number.POSITIVE_INFINITY);
    assert.equal(all.length, 201, `uncapped list must hold all 201 files, got ${String(all.length)}`);
    const beyondCap = all.find((f) => !cappedSet.has(path.resolve(f)));
    assert.ok(beyondCap, 'some file must fall outside the capped list');
    const before = await tscRunFingerprint(fpCapDir);
    fs.appendFileSync(beyondCap, '// touched\n', 'utf-8');
    const after = await tscRunFingerprint(fpCapDir);
    assert.notEqual(after, before, `fingerprint must change when a file past the 200 cap is edited (${String(beyondCap)})`);
  });

  await check('L1: same-size rewrite with identical mtime changes the tsc fingerprint', async () => {
    const dir = path.join(tmpRoot, 'fp-hash');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fp-hash', private: true, version: '0.0.0', dependencies: {} }), 'utf-8');
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true }, include: ['src'] }, null, 2),
      'utf-8',
    );
    const file = path.join(dir, 'src', 'a.ts');
    const fixedT = new Date('2026-01-01T00:00:00.000Z');
    fs.writeFileSync(file, 'export const v: string = 421;\n', 'utf-8');
    fs.utimesSync(file, fixedT, fixedT);
    const before = await tscRunFingerprint(dir);
    fs.writeFileSync(file, "export const v: string = '7';\n", 'utf-8');
    fs.utimesSync(file, fixedT, fixedT);
    const after = await tscRunFingerprint(dir);
    assert.notEqual(after, before, 'fingerprint must change on a same-size, same-mtime rewrite');
  });

} finally {
  process.chdir(origCwd);
  if (savedDisable === undefined) delete process.env.DISABLE_TURN_TIMEOUT;
  else process.env.DISABLE_TURN_TIMEOUT = savedDisable;
  if (savedEnable === undefined) delete process.env.ENABLE_TURN_TIMEOUT;
  else process.env.ENABLE_TURN_TIMEOUT = savedEnable;
  if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = savedNodeEnv;
}

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(` - ${f}`);
  process.exit(1);
}
