// Audit Round 2, Pass 2, slice 27 — frontend lib fixes (d03970c).
// S27-L1 (owned by S26-M2) and S27-L6 (owned by S08-L5) are NOT here.
//
// Run: npx tsx server/agent/__tests__/test-r2p2-s27-frontend-lib.ts
// Behavioural where possible without a DOM (M4/L5 branch+repo rules,
// L7 stop negations, L4 CSV formula guard via node:vm, L8 shape
// filters, M3 fallback merge); source-level pins for the React/IDB/
// network wiring (M1 is pinned behaviourally in test-live-call.ts,
// M2/M5/L2/L3/L9 here).

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { isStopRequest } from '../../../src/lib/stopRequest';
import {
  deriveRepoWorkBranchPreview,
  isValidRepoWorkButtonRequest,
} from '../../../src/lib/repoWorkBranch';
import { deriveRepoWorkBranch } from '../repoWork.ts';
import { BUSINESS_JS } from '../../../src/lib/businessTemplate';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../../../src');
const read = (rel: string): string => fs.readFileSync(path.join(SRC, rel), 'utf8');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---- M4: non-ASCII tasks must not collide on one branch -------------------
await check('M4: distinct Bengali tasks derive distinct branches (client+server parity)', () => {
  const a = deriveRepoWorkBranchPreview('owner/repo', undefined, 'লগইন বাগ ঠিক করো');
  const b = deriveRepoWorkBranchPreview('owner/repo', undefined, 'পেমেন্ট পেজ বানাও');
  assert.notStrictEqual(a, b);
  assert.match(a, /^repo-work\/task-[0-9a-f]{8}$/);
  assert.strictEqual(a, deriveRepoWorkBranch('owner/repo', undefined, 'লগইন বাগ ঠিক করো'));
  assert.strictEqual(b, deriveRepoWorkBranch('owner/repo', undefined, 'পেমেন্ট পেজ বানাও'));
  // Deterministic: same task, same branch.
  assert.strictEqual(a, deriveRepoWorkBranchPreview('owner/repo', undefined, 'লগইন বাগ ঠিক করো'));
});

await check('M4: Bengali task with an issue keeps issue + hash; empty task unchanged', () => {
  const withIssue = deriveRepoWorkBranchPreview('owner/repo', 7, 'লগইন বাগ ঠিক করো');
  assert.match(withIssue, /^repo-work\/issue-7-task-[0-9a-f]{8}$/);
  assert.strictEqual(withIssue, deriveRepoWorkBranch('owner/repo', 7, 'লগইন বাগ ঠিক করো'));
  assert.strictEqual(deriveRepoWorkBranchPreview('owner/repo', undefined, ''), 'repo-work/task');
  assert.strictEqual(deriveRepoWorkBranchPreview('owner/repo', 7, '   '), 'repo-work/issue-7');
  assert.strictEqual(deriveRepoWorkBranch('owner/repo', undefined, ''), 'repo-work/task');
});

await check('M4: mixed ASCII+Bengali tasks differing only in Bengali do not collide', () => {
  const a = deriveRepoWorkBranchPreview('owner/repo', undefined, 'fix লগইন');
  const b = deriveRepoWorkBranchPreview('owner/repo', undefined, 'fix পেমেন্ট');
  assert.notStrictEqual(a, b);
  assert.strictEqual(a, deriveRepoWorkBranch('owner/repo', undefined, 'fix লগইন'));
  // Pure-ASCII tasks keep their readable slug, no hash; an accented
  // task hashes (R2-P3-S27-L3: café vs cafe must not collide).
  assert.match(deriveRepoWorkBranchPreview('owner/repo', undefined, 'fix café bug'), /^repo-work\/fix-cafe-bug-[0-9a-f]{8}$/);
  assert.strictEqual(deriveRepoWorkBranchPreview('owner/repo', undefined, 'fix the login bug'), 'repo-work/fix-the-login-bug');
});

// ---- L5: repo-connect validation ------------------------------------------
await check('L5: impossible GitHub names are rejected, real ones pass', () => {
  const bad = [
    'owner/..', 'owner/.', 'owner/...', 'owner/-x', 'owner/.hidden',
    `owner/${'a'.repeat(101)}`, 'owner-/repo', 'own--er/repo', '-owner/repo',
    `${'a'.repeat(40)}/repo`,
  ];
  for (const repo of bad) {
    assert.strictEqual(isValidRepoWorkButtonRequest(repo, undefined, 'fix it'), false, repo);
  }
  const good = ['owner/repo', 'owner/my.app.v2', 'o/r', 'a-b/c-d_e.f', `owner/${'a'.repeat(100)}`];
  for (const repo of good) {
    assert.strictEqual(isValidRepoWorkButtonRequest(repo, undefined, 'fix it'), true, repo);
  }
});

// ---- L7: stop negations -----------------------------------------------------
await check('L7: negated stop requests do not cancel work', () => {
  for (const text of [
    "don't stop, keep going",
    'do not cancel this',
    'never stop building',
    'বন্ধ করো না, চালিয়ে যাও',
    'কাজ বন্ধ কোরো না',
    'থামো না, চলতে থাকো',
    'কাজ থামিও না',
    'stop koro na, chaliye jao',
  ]) {
    assert.strictEqual(isStopRequest(text), false, text);
  }
});

await check('L7: real stop requests still match', () => {
  for (const text of [
    'stop', 'please stop the work', 'cancel', 'বন্ধ করো', 'কাজ বন্ধ করো',
    'থামো', 'না, বন্ধ করো', "stop, don't cancel the other one",
  ]) {
    assert.strictEqual(isStopRequest(text), true, text);
  }
  assert.strictEqual(isStopRequest('stopwatch'), false);
  assert.strictEqual(isStopRequest('non-stop building'), false);
});

// ---- L4: CSV formula injection ----------------------------------------------
await check('L4: CSV export neutralises formula-leading visitor cells', () => {
  const store = new Map<string, string>();
  const sandbox: Record<string, unknown> = {
    console,
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(BUSINESS_JS, sandbox);
  const Biz = (sandbox as { Biz?: Record<string, (...a: never[]) => unknown> }).Biz
    ?? (vm.runInContext('typeof Biz !== "undefined" ? Biz : undefined', sandbox) as Record<string, (...a: never[]) => unknown>);
  assert.ok(Biz, 'Biz exported by business.js');
  const saveEnquiry = Biz.saveEnquiry as (f: Record<string, string>) => unknown;
  const enquiriesToCsv = Biz.enquiriesToCsv as () => string;
  saveEnquiry({ name: '=cmd|calc', phone: '01712345678', subject: '@SUM(1+1)', message: '-2+3' });
  saveEnquiry({ name: '+8801700000000', phone: '01712345678', subject: 'x', message: 'hello' });
  const csv = enquiriesToCsv();
  assert.ok(csv.includes("'=cmd|calc"), csv);
  assert.ok(csv.includes("'+8801700000000"), csv);
  assert.ok(csv.includes("'@SUM(1+1)"), csv);
  assert.ok(csv.includes("'-2+3"), csv);
  assert.ok(!/(^|,)=cmd/m.test(csv), csv);
});

// ---- L8: shape filters --------------------------------------------------------
await check('L8: cloud session parsing drops malformed rows/shapes', async () => {
  const mod = await import('../../../src/lib/cloudSessionSync') as Record<string, unknown>;
  const parseSummaries = mod.parseCloudSessionSummaries as ((v: unknown) => unknown[]) | undefined;
  const parseSession = mod.parseCloudSession as ((v: unknown) => Record<string, unknown> | null) | undefined;
  assert.strictEqual(typeof parseSummaries, 'function', 'parseCloudSessionSummaries exported');
  assert.strictEqual(typeof parseSession, 'function', 'parseCloudSession exported');
  const rows = parseSummaries!([
    { id: 'a', title: 'A', createdAt: 1, updatedAt: 2, hasHtml: true, hasProjectFiles: false, isReactProject: false },
    { id: 42, title: 'bad id', createdAt: 1, updatedAt: 2 },
    'junk',
    { id: 'b', title: 'B', createdAt: 'x', updatedAt: 2 },
    { id: 'c', title: 'C', createdAt: 1, updatedAt: 2, hasHtml: 'yes' },
  ]) as Array<Record<string, unknown>>;
  assert.deepStrictEqual(rows.map((r) => r.id), ['a', 'c']);
  assert.strictEqual(rows[1].hasHtml, false, 'non-boolean flags coerce to false');
  assert.strictEqual(parseSession!('a string'), null);
  assert.strictEqual(parseSession!({ id: 'x' }), null);
  const ok = parseSession!({
    id: 'x', title: 'T', createdAt: 1, updatedAt: 2,
    messages: [{ role: 'user', parts: [{ text: 'hi' }] }, 'junk', null],
    modifiedFiles: ['a.ts', 7],
  });
  assert.ok(ok);
  assert.strictEqual((ok.messages as unknown[]).length, 1);
  assert.deepStrictEqual(ok.modifiedFiles, ['a.ts']);
});

await check('L8: key-list parsing drops rows missing provider/model/name', async () => {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  store.set('nexus_api_keys_pool', JSON.stringify([
    { id: 'k1', apiKey: 'x', provider: 'gemini', name: 'K1', model: 'm', isActive: true, rpmLimit: 15 },
    { id: 'k2', apiKey: 'y' },
    { id: 'k3', apiKey: 'z', provider: 'nope', name: 'K3', model: 'm' },
    { id: 'k4', apiKey: 'w', provider: 'groq', name: 'K4', model: 'm2' },
  ]));
  const { getLocalKeys } = await import('../../../src/lib/secretsManager');
  const keys = getLocalKeys();
  assert.deepStrictEqual(keys.map((k) => k.id), ['k1', 'k4']);
  assert.strictEqual(keys[1].isActive, true, 'missing isActive defaults on');
  assert.strictEqual(typeof keys[1].rpmLimit, 'number');
});

// ---- M3: fallback merge -------------------------------------------------------
await check('M3: fallback merge keeps outage saves, honours tombstones, newest wins', async () => {
  const mod = await import('../../../src/lib/db') as Record<string, unknown>;
  const merge = mod.mergeFallbackSessions as
    | ((idb: unknown[], fallback: unknown[], deleted: string[]) => Array<Record<string, unknown>>)
    | undefined;
  const parse = mod.parseFallbackSessions as ((raw: string | null) => unknown[]) | undefined;
  assert.strictEqual(typeof merge, 'function', 'mergeFallbackSessions exported');
  assert.strictEqual(typeof parse, 'function', 'parseFallbackSessions exported');
  assert.deepStrictEqual(parse!('{"not":"an array"}'), []);
  assert.deepStrictEqual(parse!('not json'), []);
  assert.deepStrictEqual(parse!(null), []);
  const merged = merge!(
    [
      { id: 'keep', title: 'old', createdAt: 1, updatedAt: 10, messages: [] },
      { id: 'gone', title: 'deleted in outage', createdAt: 1, updatedAt: 10, messages: [] },
    ],
    [
      { id: 'keep', title: 'newer outage save', createdAt: 1, updatedAt: 20, messages: [] },
      { id: 'fresh', title: 'created in outage', createdAt: 2, updatedAt: 20, messages: [] },
    ],
    ['gone'],
  );
  assert.deepStrictEqual(merged.map((s) => s.id).sort(), ['fresh', 'keep']);
  assert.strictEqual(merged.find((s) => s.id === 'keep')?.title, 'newer outage save');
});

// ---- Source pins: M2 / M3 wiring / M5 / L2 / L3 / L9 --------------------------
await check('M2: delete cancels pending sync and syncs are sequenced (source)', () => {
  const src = read('lib/cloudSessionSync.ts');
  assert.ok(src.includes('deletedSessions'), 'tombstone set present');
  assert.ok(/deleteCloudSession[\s\S]{0,600}clearTimeout/.test(src), 'delete clears the debounce timer');
  assert.ok(src.includes('syncChains'), 'per-session sync chain serialises PUTs');
});

await check('M3/L2/L3: db reconciles fallback, closes blocked-late connection, deletes checkpoints (source)', () => {
  const src = read('lib/db.ts');
  assert.ok(src.includes('nexus_sessions_fallback_deleted'), 'fallback tombstones recorded');
  assert.ok(/removeItem\('nexus_sessions_fallback'\)/.test(src), 'fallback cleared after reconcile');
  assert.ok(/settled/.test(src) && src.includes('onblocked'), 'openDB settled guard present');
  assert.ok(
    src.includes('[STORE_NAME, CHECKPOINT_STORE, CHECKPOINT_HISTORY_STORE]'),
    'deleteSession spans all three stores',
  );
});

await check('M5: useGoogleAuth sequences refresh/signIn/signOut/unmount (source)', () => {
  const src = read('lib/useGoogleAuth.ts');
  assert.ok(src.includes('generationRef'), 'generation counter present');
  assert.ok((src.match(/generationRef\.current \+= 1/g) ?? []).length >= 3, 'bumped by refresh-adjacent paths');
});

await check('L9: modal skips focus-return under a top modal and ignores IME Escape (source)', () => {
  const src = read('lib/useModalKeyboard.ts');
  assert.ok(src.includes('e.isComposing'), 'IME composition guard present');
  assert.ok(src.includes('resolveModalCloseFocusAction'), 'stacked-close focus decision present (R2-P3-S27-L1)');
});

if (failures.length > 0) {
  console.error(`r2p2-s27-frontend-lib: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2p2-s27-frontend-lib: all ${String(checks)} checks passed`);
