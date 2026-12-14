// Audit Round 2, Pass 3, slice 27 — frontend lib fixes (76e21cc).
// 0C/0H/3M/9L. Behavioural where possible without a DOM; source pins
// for the React/IDB wiring that cannot run in node.
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s27-frontend-lib.ts

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeHistoryUrl } from '../../../src/lib/browserHistory';
import { CoalescingSessionSaveQueue } from '../../../src/lib/frontendCore';
import { deriveRepoWorkBranchPreview } from '../../../src/lib/repoWorkBranch';
import { deriveRepoWorkBranch } from '../repoWork.ts';
import { buildPreviewShareUrl } from '../../../src/lib/share';
import { isStopRequest } from '../../../src/lib/stopRequest';
import { resolveModalCloseFocusAction } from '../../../src/lib/useModalKeyboard';
import { ensureMicWorkletModule } from '../../../src/lib/voiceAudio';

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

// ---- M1: sign-out cannot be undone by refresh alignment -------------------
await check('M1: auto-align requires current generation, no intent, same uid', async () => {
  const mod = await import('../../../src/lib/useGoogleAuth');
  const base = {
    generationCurrent: true,
    signedOutIntent: false,
    hasToken: true,
    fbUid: 'uid-1',
    freshFbUid: 'uid-1',
    profileUid: undefined,
    mismatch: true,
  };
  assert.strictEqual(mod.shouldAutoAlignGoogleSession(base), true);
  assert.strictEqual(mod.shouldAutoAlignGoogleSession({ ...base, generationCurrent: false }), false,
    'stale generation (sign-out raced the probe) must not POST sign-in');
  assert.strictEqual(mod.shouldAutoAlignGoogleSession({ ...base, signedOutIntent: true }), false,
    'signed-out intent suppresses alignment');
  assert.strictEqual(mod.shouldAutoAlignGoogleSession({ ...base, freshFbUid: 'uid-2' }), false,
    'uid changed since the probe read it');
  assert.strictEqual(mod.shouldAutoAlignGoogleSession({ ...base, freshFbUid: undefined }), false);
  assert.strictEqual(mod.shouldAutoAlignGoogleSession({ ...base, mismatch: false, profileUid: 'uid-1' }), false,
    'aligned slot needs no POST');
  // Intent flag round-trips through storage.
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  assert.strictEqual(mod.hasSignedOutIntent(storage), false);
  mod.markSignedOutIntent(storage);
  assert.strictEqual(mod.hasSignedOutIntent(storage), true);
  mod.clearSignedOutIntent(storage);
  assert.strictEqual(mod.hasSignedOutIntent(storage), false);
  // Wiring: refresh checks intent before the POST; signOut marks it
  // before disconnect; only successful signIn clears it.
  const src = read('lib/useGoogleAuth.ts');
  assert.ok(src.indexOf('hasSignedOutIntent()') < src.indexOf("fetchAuthJson('/api/google/signin'"),
    'intent checked before alignment POST');
  assert.ok(src.indexOf('markSignedOutIntent()') < src.indexOf("fetchAuthJson(\n        '/api/google/disconnect'"),
    'intent marked before disconnect POST');
  assert.ok(src.includes('await waitForGoogleAlignments()'),
    'sign-out/sign-in wait out an in-flight alignment POST');
});

// ---- M2: fallback reconcile race + equal-ms outage edit --------------------
await check('M2: equal-updatedAt differing fallback copy wins; identical keeps IDB', async () => {
  const db = await import('../../../src/lib/db');
  const idb = { id: 's', title: 'idb', createdAt: 1, updatedAt: 100, messages: [] };
  const outage = { id: 's', title: 'outage edit', createdAt: 1, updatedAt: 100, messages: [] };
  // Pass3 C20-M8 (annotated pin): equal timestamp + differing content
  // must NOT overwrite — neither copy is provably newer, so the
  // stored IDB copy stands. A strictly newer fallback still wins.
  assert.strictEqual(db.fallbackSessionWins(outage, idb), false);
  assert.strictEqual(db.fallbackSessionWins({ ...idb }, idb), false);
  assert.strictEqual(db.fallbackSessionWins({ ...outage, updatedAt: 99 }, idb), false);
  assert.strictEqual(db.fallbackSessionWins({ ...outage, updatedAt: 101 }, idb), true);
  const merged = db.mergeFallbackSessions([idb], [outage], []);
  assert.strictEqual(merged[0]?.title, 'idb');
  const mergedNewer = db.mergeFallbackSessions([idb], [{ ...outage, updatedAt: 101 }], []);
  assert.strictEqual(mergedNewer[0]?.title, 'outage edit');
});

await check('M2: winners judged against fresh rows; only applied entries cleared', async () => {
  const db = await import('../../../src/lib/db');
  const mk = (id: string, title: string, updatedAt: number) =>
    ({ id, title, createdAt: 1, updatedAt, messages: [] });
  // A save committed after the snapshot (fresh row newer) is not
  // rolled back; a deleted session (absent fresh, fallback pruned by
  // the delete) produces no winner; a tombstoned id never wins.
  const winners = db.selectFallbackWinners(
    [mk('saved', 'newer save', 200), mk('gone', 'x', 100)],
    [mk('saved', 'stale outage', 100), mk('gone', 'outage', 300), mk('fresh', 'outage new', 100)],
    ['gone'],
  );
  assert.deepStrictEqual(winners.map((s) => s.id), ['fresh']);
  // Unchanged fallback clears fully; changed fallback keeps new
  // entries and tombstones, dropping only applied sessions.
  const snapshot = { sessions: [mk('a', 'A', 100)], deletedIds: ['d'] };
  assert.deepStrictEqual(
    db.pruneAppliedFallback(snapshot, snapshot, snapshot.sessions),
    { sessions: [], deletedIds: [] },
  );
  const changed = { sessions: [mk('a', 'A', 100), mk('b', 'new outage', 200)], deletedIds: ['d', 'e'] };
  assert.deepStrictEqual(
    db.pruneAppliedFallback(changed, snapshot, snapshot.sessions),
    { sessions: [mk('b', 'new outage', 200)], deletedIds: ['d', 'e'] },
  );
  // Wiring: reconcile re-reads rows + fallback inside one readwrite tx.
  const src = read('lib/db.ts');
  const reconcile = src.slice(src.indexOf('R2-P3-S27-M2: reconcile inside ONE'));
  assert.ok(reconcile.includes("db.transaction(") && reconcile.includes("'readwrite'"));
  assert.ok(reconcile.indexOf('store.getAll()') < reconcile.indexOf('snapshot = readFallback()'),
    'fallback re-read inside the transaction, after the fresh rows');
  assert.ok(reconcile.includes('pruneAppliedFallback'), 'selective clear, not unconditional');
});

// ---- M3: delete tombstones the save queue ----------------------------------
await check('M3: cancelAndBlock drops pending, blocks new, waits out running', async () => {
  const q = new CoalescingSessionSaveQueue();
  const ran: string[] = [];
  let releaseFirst: () => void = () => {};
  const first = q.enqueue('s', async () => {
    await new Promise<void>((r) => { releaseFirst = r; });
    ran.push('running');
  });
  void q.enqueue('s', async () => { ran.push('queued-full-save'); });
  let blocked = false;
  const cancel = q.cancelAndBlock('s').then(() => { blocked = true; });
  // New writes while tombstoned resolve without running.
  await q.enqueue('s', async () => { ran.push('after-delete'); });
  assert.strictEqual(blocked, false, 'cancel waits for the running write');
  releaseFirst();
  await first;
  await cancel;
  assert.deepStrictEqual(ran, ['running'], 'queued + post-delete saves never ran');
  assert.strictEqual(q.isTombstoned('s'), true);
  await q.enqueue('s', async () => { ran.push('still-blocked'); });
  assert.deepStrictEqual(ran, ['running']);
  q.clearTombstone('s');
  await q.enqueue('s', async () => { ran.push('after-clear'); });
  assert.deepStrictEqual(ran, ['running', 'after-clear']);
  // Other sessions are unaffected.
  const q2 = new CoalescingSessionSaveQueue();
  await q2.cancelAndBlock('x');
  const ran2: string[] = [];
  await q2.enqueue('y', async () => { ran2.push('y'); });
  assert.deepStrictEqual(ran2, ['y']);
  // Wiring: Sidebar awaits the tombstone before deleting.
  const sidebar = read('components/SidebarDrawer.tsx');
  assert.ok(sidebar.indexOf('onBeforeDeleteSession') < sidebar.indexOf('await deleteSession(id)'),
    'tombstone before delete');
  assert.ok(sidebar.includes('onDeleteSessionAborted'), 'failed delete lifts the tombstone');
});

// ---- L1: stacked-modal focus hand-off --------------------------------------
await check('L1: top close focuses remaining modal; lower close suppresses', () => {
  assert.strictEqual(resolveModalCloseFocusAction(true, 1), 'focus-remaining');
  assert.strictEqual(resolveModalCloseFocusAction(false, 1), 'suppress');
  assert.strictEqual(resolveModalCloseFocusAction(true, 0), 'return-trigger');
  assert.strictEqual(resolveModalCloseFocusAction(false, 0), 'return-trigger');
  const src = read('lib/useModalKeyboard.ts');
  assert.ok(src.includes('focusIntoDialog(remaining.dialog)'), 'focus handed into remaining modal');
});

// ---- L2: camelCase / bare token params stripped from history ---------------
await check('L2: camelCase and bare token params never persist in history', () => {
  for (const param of ['accessToken', 'refreshToken', 'authToken', 'sessionId', 'key', 'jwt', 'otp', 'pwd', 'pass', 'apiKey', 'access_token']) {
    const url = normalizeHistoryUrl(`https://example.com/page?${param}=SECRET&keep=1`);
    assert.ok(url && !url.includes('SECRET') && url.includes('keep=1'), `${param} stripped: ${url}`);
  }
  // Innocent params survive.
  const ok = normalizeHistoryUrl('https://example.com/page?monkey=1&keyboard=2&passage=3');
  assert.ok(ok?.includes('monkey=1') && ok.includes('keyboard=2') && ok.includes('passage=3'), ok ?? '');
});

// ---- L3: emoji/punctuation/accent task distinctions hash --------------------
await check('L3: symbol/emoji/accent-only distinctions derive distinct branches', () => {
  const pairs: Array<[string, string]> = [
    ['fix 🚀', 'fix 🐛'],
    ['café menu', 'cafe menu'],
    ['fix login!', 'fix login?'],
    ['fix_login', 'fix login'],
  ];
  for (const [a, b] of pairs) {
    const branchA = deriveRepoWorkBranchPreview('owner/repo', undefined, a);
    const branchB = deriveRepoWorkBranchPreview('owner/repo', undefined, b);
    assert.notStrictEqual(branchA, branchB, `${a} vs ${b}`);
    assert.strictEqual(branchA, deriveRepoWorkBranch('owner/repo', undefined, a), 'client/server parity');
    assert.strictEqual(branchB, deriveRepoWorkBranch('owner/repo', undefined, b), 'client/server parity');
  }
  // Plain ASCII tasks keep the readable slug, no hash.
  assert.strictEqual(deriveRepoWorkBranchPreview('owner/repo', undefined, 'fix the login bug'),
    'repo-work/fix-the-login-bug');
  assert.match(deriveRepoWorkBranchPreview('owner/repo', undefined, 'fix café bug'),
    /^repo-work\/fix-cafe-bug-[0-9a-f]{8}$/);
});

// ---- L4: nested shapes narrowed ---------------------------------------------
await check('L4: cloud session nested fields narrowed, unknown stripped', async () => {
  const { parseCloudSession } = await import('../../../src/lib/cloudSessionSync');
  const session = parseCloudSession({
    id: 'session_abc',
    title: 'T',
    createdAt: 1,
    updatedAt: 2,
    messages: [
      {
        role: 'user', parts: [{ text: 'hi' }, { text: 42 }, 'junk'],
        imageUrl: '/generated/y.png', junkField: { evil: true },
        keyInfo: { keyName: 'K', model: 7 },
      },
      { role: 'system', parts: [{ text: 'drop me' }] },
      { role: 'model', parts: 'not-an-array' },
    ],
    actionSteps: [
      { id: 'a1', kind: 'tool', label: 'ran', toolName: { evil: true }, status: 'done' },
      { id: 'a2', kind: 'nope', label: 'bad kind' },
      { label: 'no id' },
    ],
    projectFiles: {
      exists: true,
      isReactProject: true,
      files: { 'index.html': '<html/>', 'bad.js': 42 },
      dependencies: { react: '^18', bad: null },
      // filePaths missing on purpose — must default, not crash callers
    },
  });
  assert.ok(session);
  assert.strictEqual(session.messages.length, 1);
  const message = session.messages[0] as unknown as Record<string, unknown>;
  assert.deepStrictEqual(message.parts, [{ text: 'hi' }]);
  assert.strictEqual(message.imageUrl, '/generated/y.png'); // Pass5 M5 allowlisted origin
  assert.strictEqual('junkField' in message, false);
  assert.deepStrictEqual(message.keyInfo, { keyName: 'K' });
  assert.strictEqual(session.actionSteps?.length, 1);
  assert.strictEqual(session.actionSteps?.[0]?.toolName, undefined);
  assert.deepStrictEqual(session.projectFiles?.files, { 'index.html': '<html/>' });
  assert.deepStrictEqual(session.projectFiles?.dependencies, { react: '^18' });
  assert.deepStrictEqual(session.projectFiles?.filePaths, ['index.html']);
  // Path-unsafe ids rejected (L8 root).
  for (const id of ['../etc', 'a/b', 'a?b', 'a#b', 'a b']) {
    assert.strictEqual(parseCloudSession({ id, title: 'T', createdAt: 1, updatedAt: 2, messages: [] }), null, id);
  }
});

await check('L4: key list strips unknown/non-string fields; pairings + snapshot narrowed', async () => {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  store.set('nexus_api_keys_pool', JSON.stringify([{
    id: 'k1', apiKey: 'x', provider: 'gemini', name: 'K1', model: 'm',
    group: { evil: true }, baseUrl: 42, status: 'weird', unknownField: 'drop',
  }, {
    id: 'k2', apiKey: 'y', provider: 'groq', name: 'K2', model: 'm2',
    group: 'user@example.com', baseUrl: 'https://api.example.com', status: 'healthy',
  }]));
  const { getLocalKeys, accountIdForUser } = await import('../../../src/lib/secretsManager');
  const keys = getLocalKeys();
  assert.strictEqual(keys.length, 2);
  assert.strictEqual(keys[0]?.group, undefined);
  assert.strictEqual(keys[0]?.baseUrl, undefined);
  assert.strictEqual(keys[0]?.status, undefined);
  assert.strictEqual('unknownField' in (keys[0] ?? {}), false);
  assert.strictEqual(keys[1]?.group, 'user@example.com');
  assert.strictEqual(keys[1]?.baseUrl, 'https://api.example.com');
  // L5 rides along: uid verbatim, email lowercased.
  assert.strictEqual(accountIdForUser({ uid: 'AbC123', email: 'X@Y.com' }), 'AbC123');
  assert.notStrictEqual(accountIdForUser({ uid: 'AbC123' }), accountIdForUser({ uid: 'abc123' }));
  assert.strictEqual(accountIdForUser({ email: '  X@Y.com ' }), 'x@y.com');
  assert.strictEqual(accountIdForUser(null), null);

  const { parsePairings } = await import('../../../src/lib/serverAuth');
  assert.deepStrictEqual(parsePairings([
    { id: 'p1', createdAt: 1, lastSeenAt: 2, isOwner: true, junk: 1 },
    { id: 42, createdAt: 1, lastSeenAt: 2 },
    { id: 'p2', createdAt: 'x', lastSeenAt: 2 },
    'junk',
  ]), [{ id: 'p1', createdAt: 1, lastSeenAt: 2, isOwner: true }]);

  const { parseTurnStatusSnapshot } = await import('../../../src/lib/gemini');
  const snapshot = parseTurnStatusSnapshot({
    exists: true, turnId: 't1', sessionId: 's1', status: 'running',
    startedAt: 1, updatedAt: 2,
    teamStatuses: [{ agent: 'a', status: 'working', detail: 42 }, { agent: 1, status: 'x' }],
    pendingQuestion: { questionId: 'q1', questions: [{ question: 'Q?', options: ['a', 2] }, { question: 3, options: [] }] },
    actionSteps: [{ id: 'a1', kind: 'tool', label: 'ran', details: { evil: true } }],
    modifiedFiles: ['a.ts', 7],
    committedText: 42,
    junkField: 'drop',
  });
  assert.ok(snapshot);
  assert.deepStrictEqual(snapshot.teamStatuses, [{ agent: 'a', status: 'working' }]);
  assert.deepStrictEqual(snapshot.pendingQuestion, { questionId: 'q1', questions: [{ question: 'Q?', options: ['a'] }] });
  assert.strictEqual(snapshot.actionSteps?.[0]?.details, undefined);
  assert.deepStrictEqual(snapshot.modifiedFiles, ['a.ts']);
  assert.strictEqual(snapshot.committedText, undefined);
  assert.strictEqual('junkField' in snapshot, false);
  assert.strictEqual(parseTurnStatusSnapshot({ exists: true, turnId: 't1' }), null,
    'missing required fields is not a snapshot');
  assert.strictEqual(parseTurnStatusSnapshot({ exists: true, turnId: 't1', sessionId: 's', status: 'bogus', startedAt: 1, updatedAt: 2 }), null);
});

// ---- L6/L7: live-call frame queue + worklet registration --------------------
await check('L6: frame queue cleared on server close and at start (source)', () => {
  const src = read('lib/liveCall.ts');
  const onClose = src.slice(src.indexOf('private onLiveClose'), src.indexOf('private promoteInterims'));
  assert.ok(onClose.includes('clearFrameQueue()'), 'onLiveClose clears queued frames');
  const start = src.slice(src.indexOf('async start()'), src.indexOf('async start()') + 600);
  assert.ok(start.includes('clearFrameQueue()'), 'start clears queued frames');
});

await check('L7: worklet module registers once per context, retries after failure', async () => {
  const ctx = {};
  let loads = 0;
  const load = async (): Promise<void> => { loads += 1; };
  await ensureMicWorkletModule(ctx, load);
  await ensureMicWorkletModule(ctx, load);
  assert.strictEqual(loads, 1, 'second call reuses the registration');
  const otherCtx = {};
  await ensureMicWorkletModule(otherCtx, load);
  assert.strictEqual(loads, 2, 'a different context registers its own');
  const failCtx = {};
  let attempts = 0;
  const flaky = async (): Promise<void> => {
    attempts += 1;
    if (attempts === 1) throw new Error('no worklet');
  };
  await assert.rejects(ensureMicWorkletModule(failCtx, flaky));
  await ensureMicWorkletModule(failCtx, flaky);
  assert.strictEqual(attempts, 2, 'failed registration is evicted for retry');
});

// ---- L8: share URL encodes the session id -----------------------------------
await check('L8: preview share URL encodes a hostile session id', () => {
  const url = buildPreviewShareUrl('https://example.com', '', '../admin?x=1#frag');
  // Pass3 (annotated pin): the id goes through projectDirStem —
  // sanitised to a single safe segment + hash suffix, stronger than
  // percent-encoding (no ../, ? or # can survive at all).
  assert.match(url ?? '', /^https:\/\/example\.com\/projects\/[A-Za-z0-9_-]+-[0-9a-f]{12}\/index\.html$/);
  assert.ok(!(url ?? '').includes('..') && !(url ?? '').includes('?') && !(url ?? '').includes('#'));
  assert.strictEqual(
    buildPreviewShareUrl('https://example.com', '', 'session_abc123'),
    'https://example.com/projects/session_abc123/index.html',
  );
});

// ---- L9: auxiliary/adverb stop negations ------------------------------------
await check('L9: auxiliary Bengali and adverb English negations do not cancel', () => {
  for (const text of [
    'বন্ধ করা যাবে না, চালিয়ে যাও',
    'বন্ধ করা উচিত না',
    'কাজ বন্ধ করা হবে না',
    'থামা যাবে না, চলতে থাকো',
    'never ever stop',
    "don't you dare stop",
    'do not ever cancel this',
    "don't stop, keep going",
    'বন্ধ করো না, চালিয়ে যাও',
  ]) {
    assert.strictEqual(isStopRequest(text), false, text);
  }
  for (const text of ['stop', 'বন্ধ করো', 'কাজ বন্ধ করো', 'থামো', 'না, বন্ধ করো', 'please cancel the build']) {
    assert.strictEqual(isStopRequest(text), true, text);
  }
});

if (failures.length > 0) {
  console.error(`r2p3-s27-frontend-lib: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2p3-s27-frontend-lib: all ${String(checks)} checks passed`);
