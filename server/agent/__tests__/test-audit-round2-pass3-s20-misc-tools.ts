// Audit round 2, Pass 3, slice 20 — misc tools fixes.
// Covers M1-M3 and L1-L11 (14 findings).
// Run: npx tsx server/agent/__tests__/test-audit-round2-pass3-s20-misc-tools.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-r2p3-s20-'));
process.chdir(tmpDir);
const projDir = path.join(tmpDir, 'projects', 'sess1');
await fs.promises.mkdir(projDir, { recursive: true });
await fs.promises.writeFile(path.join(projDir, 'index.html'), '<html><head><title>Old</title></head><body>hello</body></html>');

const direct = await import('../directTools.ts');
const { matchDirectCommand, applyDirectEdit, scoreSiteResult, resolveBrowserWork, getCachedToolResult, setCachedToolResult } = direct;
const { antigravityCoderFn, collectSnapshotFiles } = await import('../antigravityCoder.ts');
const antigravity = await import('../antigravity.ts');
const { startAntigravityTask, validateSnapshotTar } = antigravity;
const { parseBoltActions, BoltActionParser, BoltActionRunner } = await import('../boltActions.ts');
const google = await import('../googleApis.ts');
const { searchWeb, formatSearchResults, clearSearchCacheForTests } = await import('../webSearch.ts');
const axe = await import('../axeScan.ts');
const { buildAxeEvaluateExpressions, parseAxeEvaluateResult, runAxeAccessibilityScan } = axe;
const { motionBrewDepsForImports } = await import('../motionBrew.ts');
const { filterToolsForRole } = await import('../roleTools.ts');
const { isSecretBasename } = await import('../secretDenyList.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
const origFetch = globalThis.fetch;
const key = (id: string) => ({
  id, provider: 'gemini' as const, name: id, key: `AIzaFAKE_${id}`, source: 'pool' as const,
  cooldownUntil: 0, uses: 0, googleSub: 'uid-s20p3',
});

// --- M1: compound direct commands ---
console.log('M1. compound direct commands:');
await check('comma/semicolon/git/unlisted-verb compounds fall through to the model', () => {
  assert.strictEqual(matchDirectCommand('list my chats, delete the first one', 'sess1'), null);
  assert.strictEqual(matchDirectCommand('show my projects to delete the old one', 'sess1'), null);
  assert.strictEqual(matchDirectCommand('git status and push it', 'sess1'), null);
  assert.strictEqual(matchDirectCommand('git status; commit everything', 'sess1'), null);
  assert.strictEqual(matchDirectCommand('search my notes for pricing, then summarise it', 'sess1'), null);
  assert.strictEqual(matchDirectCommand('list files, then explain the structure', 'sess1'), null);
  assert.strictEqual(matchDirectCommand('show usage and tell me how to cut costs', 'sess1'), null);
  assert.strictEqual(matchDirectCommand('list my skills and compare them', 'sess1'), null);
});
await check('plain forms still match (incl. git with please, title with comma)', () => {
  assert.strictEqual(matchDirectCommand('list my chats', 'sess1')?.tool, 'list_chats');
  assert.strictEqual(matchDirectCommand('git status', 'sess1')?.tool, 'git_status');
  assert.strictEqual(matchDirectCommand('git diff please', 'sess1')?.tool, 'git_diff');
  assert.strictEqual(matchDirectCommand('search my notes for pricing', 'sess1')?.tool, 'local_rag');
  const title = matchDirectCommand('change the title to Fish, Chips and More', 'sess1');
  assert.strictEqual(title?.edit?.newText, 'Fish, Chips and More');
});

// --- M2: multi-word site names ---
console.log('M2. site resolution:');
await check('single token of a multi-word name caps at score 2; joined label scores 3', () => {
  assert.strictEqual(scoreSiteResult('https://docs.com/', 'google docs'), 2);
  assert.strictEqual(scoreSiteResult('https://music.com/', 'apple music'), 2);
  assert.strictEqual(scoreSiteResult('https://office.com/', 'microsoft office'), 2);
  assert.strictEqual(scoreSiteResult('https://googledocs.com/', 'google docs'), 3);
  assert.strictEqual(scoreSiteResult('https://stackoverflow.com/', 'stack overflow'), 3);
  assert.strictEqual(scoreSiteResult('https://canva.com/', 'canva'), 3);
});
await check('non-http(s) picked URL never scores / auto-opens', async () => {
  assert.strictEqual(scoreSiteResult('file://canva.com/etc', 'canva'), 0);
  process.env.BROWSER_WORKER_URL = 'https://worker.example';
  process.env.BROWSER_WORKER_KEY = 'test-key';
  globalThis.fetch = (async () => new Response(JSON.stringify({
    results: [
      { title: 'Music', url: 'https://music.com/', snippet: 'music' },
      { title: 'Apple Music', url: 'https://music.apple.com/', snippet: 'apple music' },
    ],
  }), { status: 200 })) as unknown as typeof fetch;
  try {
    const res = await resolveBrowserWork('open the browser apple music');
    assert.strictEqual(res?.resolvedVia, 'search-page');
    assert.ok(!res?.url.includes('music.com'), res?.url);
  } finally {
    globalThis.fetch = origFetch;
    delete process.env.BROWSER_WORKER_URL;
    delete process.env.BROWSER_WORKER_KEY;
  }
});

// --- M3 + L3: snapshot secret collection + fault tolerance ---
console.log('M3/L3. snapshot collection:');
await check('*.env, secrets.*, auth.json and secret dirs are not collected, omission counted', async () => {
  const dir = path.join(tmpDir, 'snap-secrets3');
  await fs.promises.mkdir(path.join(dir, '.docker'), { recursive: true });
  await fs.promises.mkdir(path.join(dir, '.aws'), { recursive: true });
  await fs.promises.mkdir(path.join(dir, '.kube'), { recursive: true });
  await fs.promises.writeFile(path.join(dir, 'prod.env'), 'A=1');
  await fs.promises.writeFile(path.join(dir, 'staging.env'), 'A=1');
  await fs.promises.writeFile(path.join(dir, 'secrets.yaml'), 'a: b');
  await fs.promises.writeFile(path.join(dir, 'secret.json'), '{}');
  await fs.promises.writeFile(path.join(dir, 'auth.json'), '{}');
  await fs.promises.writeFile(path.join(dir, '.docker', 'config.json'), '{}');
  await fs.promises.writeFile(path.join(dir, '.aws', 'config'), 'x');
  await fs.promises.writeFile(path.join(dir, '.kube', 'config'), 'x');
  await fs.promises.writeFile(path.join(dir, 'index.html'), '<title>x</title>');
  const collected = await collectSnapshotFiles(dir, dir);
  assert.deepStrictEqual(collected.files.map((f) => f.rel), ['index.html']);
  assert.strictEqual(collected.skippedFiles, 8, `skipped=${String(collected.skippedFiles)}`);
  assert.strictEqual(collected.truncated, true);
  assert.strictEqual(isSecretBasename('prod.env'), true);
  assert.strictEqual(isSecretBasename('secrets.yml'), true);
  assert.strictEqual(isSecretBasename('secret.ts'), false);
});
await check('one broken entry does not discard the whole collection', async () => {
  const dir = path.join(tmpDir, 'snap-broken');
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, 'good.txt'), 'good');
  await fs.promises.symlink(path.join(dir, 'missing-target'), path.join(dir, 'broken.txt'));
  const collected = await collectSnapshotFiles(dir, dir);
  assert.deepStrictEqual(collected.files.map((f) => f.rel), ['good.txt']);
  assert.ok(collected.skippedFiles >= 1, `skipped=${String(collected.skippedFiles)}`);
  assert.strictEqual(collected.truncated, true);
});
await check('mkdtemp failure still releases the key lease', async () => {
  let released = 0;
  const coder = antigravityCoderFn({
    googleSub: 'uid-s20p3',
    listGeminiKeys: () => Promise.resolve([key('k1')]),
    leaseKeyFn: () => Promise.resolve(true),
    releaseKeyFn: () => { released += 1; return Promise.resolve(); },
    recordFailureFn: () => Promise.resolve(),
    startTask: (async () => { throw new Error('must not be called'); }) as never,
  });
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = path.join(tmpDir, 'no-such-dir-xyz');
  try {
    await assert.rejects(coder({ system: 's', user: 'u', chain: [], maxTokens: 100, timeoutMs: 1000 }));
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
  }
  assert.strictEqual(released, 1);
});

// --- L1: tar validation ---
console.log('L1. snapshot tar validation:');
await check('device/FIFO members, member-count cap, unparseable size rejected', () => {
  const validateListing = (antigravity as Record<string, unknown>).validateSnapshotTarListing as
    ((names: string, verbose: string) => void) | undefined;
  if (typeof validateListing !== 'function') throw new Error('validateSnapshotTarListing export missing');
  const line = (type: string, size: string, name: string) =>
    `${type}rw-r--r-- user/group ${size} 2026-12-11 10:00 ${name}`;
  assert.throws(() => validateListing('dev0\n', `${line('c', '0', 'dev0')}\n`), /member/);
  assert.throws(() => validateListing('fifo0\n', `${line('p', '0', 'fifo0')}\n`), /member/);
  assert.throws(() => validateListing('a.txt\n', `${line('-', 'notanumber', 'a.txt')}\n`), /size/);
  const manyNames = Array.from({ length: 20001 }, (_, i) => `f${String(i)}.txt`).join('\n');
  const manyVerbose = Array.from({ length: 20001 }, (_, i) => line('-', '1', `f${String(i)}.txt`)).join('\n');
  assert.throws(() => validateListing(manyNames, manyVerbose), /too many|member/);
  // A normal listing passes.
  validateListing('a.txt\ndir/\ndir/b.txt\n',
    `${line('-', '3', 'a.txt')}\n${line('d', '0', 'dir/')}\n${line('-', '4', 'dir/b.txt')}\n`);
  assert.strictEqual(typeof validateSnapshotTar, 'function');
});

// --- L2: antigravity lifecycle ---
console.log('L2. antigravity abort/deadline:');
function mockClient(over: Record<string, unknown> = {}) {
  const state = { cancelled: false, deleted: [] as string[] };
  const client = {
    interactions: {
      create: async () => ({ id: 'int-x', status: 'running', environment_id: 'env-tracked' }),
      get: async () => ({ id: 'int-x', status: 'running', environment_id: 'env-tracked' }),
      cancel: async () => { state.cancelled = true; return { id: 'int-x', status: 'cancelled' }; },
    },
    environments: { delete: async (id: string) => { state.deleted.push(id); return {}; } },
    ...over,
  };
  return { client, state };
}
await check('abort during poll sleep cancels AND deletes the tracked environment', async () => {
  const { client, state } = mockClient();
  const controller = new AbortController();
  const promise = startAntigravityTask({
    apiKey: 'AIzaFAKE', prompt: 'build', timeoutMs: 60000, pollMs: 50,
    signal: controller.signal, clientFactory: () => client as never,
  });
  setTimeout(() => controller.abort(), 120);
  await assert.rejects(promise);
  assert.strictEqual(state.cancelled, true);
  assert.deepStrictEqual(state.deleted, ['env-tracked']);
});
await check('terminal payload without environment_id still snapshots + deletes via tracked id', async () => {
  const { client, state } = mockClient();
  (client.interactions as Record<string, unknown>).get = async () => (
    { id: 'int-x', status: 'failed', errors: [{ message: 'boom' }] }
  );
  await assert.rejects(startAntigravityTask({
    apiKey: 'AIzaFAKE', prompt: 'build', timeoutMs: 60000, pollMs: 10,
    clientFactory: () => client as never,
  }), /boom/);
  assert.deepStrictEqual(state.deleted, ['env-tracked']);
});
await check('snapshot phase respects the task deadline', async () => {
  const { client, state } = mockClient();
  (client.interactions as Record<string, unknown>).get = async () => (
    { id: 'int-x', status: 'completed', environment_id: 'env-tracked', output_text: 'done' }
  );
  const started = Date.now();
  const result = await startAntigravityTask({
    apiKey: 'AIzaFAKE', prompt: 'build', timeoutMs: 250, pollMs: 10,
    snapshotDir: path.join(tmpDir, 'snap-deadline'),
    clientFactory: () => client as never,
    fetchImpl: (async (_url: string, init?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('fetch mock: 5s elapsed')), 5000);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('fetch aborted'));
      }, { once: true });
    })) as never,
  });
  const elapsed = Date.now() - started;
  assert.strictEqual(result.status, 'completed');
  assert.deepStrictEqual(result.files, []);
  assert.ok(elapsed < 3000, `elapsed=${String(elapsed)}ms — snapshot overran the deadline`);
  assert.deepStrictEqual(state.deleted, ['env-tracked']);
});

// --- L4: direct cache ---
console.log('L4. direct cache:');
await check('cache key includes the session (cross-session miss)', async () => {
  const args = { DirectoryPath: 'projects/sess1' };
  await setCachedToolResult('list_dir', args, 'listing-sess1', 'owner-p3', 'sess1');
  assert.strictEqual((await getCachedToolResult('list_dir', args, 'owner-p3', 'sess1')).hit, true);
  assert.strictEqual((await getCachedToolResult('list_dir', args, 'owner-p3', 'sess2')).hit, false);
});
await check('over-bound directory (too deep) is uncacheable, not stale-served', async () => {
  const deep = path.join(tmpDir, 'projects', 'sessDeep', 'a', 'b', 'c', 'd', 'e', 'f', 'g');
  await fs.promises.mkdir(deep, { recursive: true });
  await fs.promises.writeFile(path.join(deep, 'leaf.txt'), 'leaf');
  const args = { DirectoryPath: 'projects/sessDeep' };
  await setCachedToolResult('list_dir', args, 'deep-listing', 'owner-p3', 'sessDeep');
  assert.strictEqual((await getCachedToolResult('list_dir', args, 'owner-p3', 'sessDeep')).hit, false);
});
await check('change between pre-run fingerprint and store prevents caching', async () => {
  const capture = (direct as Record<string, unknown>).captureDirectToolFingerprint as
    ((tool: string, args: Record<string, unknown>, sessionId?: string) => Promise<string | null>) | undefined;
  if (typeof capture !== 'function') throw new Error('captureDirectToolFingerprint export missing');
  const args = { DirectoryPath: 'projects/sess1' };
  const pre = await capture('list_dir', args, 'sess1');
  await new Promise((r) => { setTimeout(r, 5); });
  await fs.promises.writeFile(path.join(projDir, 'changed-during-run.txt'), 'new');
  await setCachedToolResult('list_dir', args, 'stale-listing', 'owner-p3b', 'sess1', pre ?? undefined);
  assert.strictEqual((await getCachedToolResult('list_dir', args, 'owner-p3b', 'sess1')).hit, false);
});

// --- L5/L6: bolt parser + secret writes ---
console.log('L5/L6. bolt actions:');
await check('prose mentioning <boltAction does not wedge the streaming parser', () => {
  const seen: string[] = [];
  const parser = new BoltActionParser((a) => { seen.push(a.type); });
  parser.parseChunk('Use <boltAction> tags like this: ');
  parser.parseChunk('<boltArtifact title="T"><boltAction type="file" filePath="a.txt">x</boltAction></boltArtifact>');
  parser.finish();
  assert.deepStrictEqual(seen, ['file']);
  assert.strictEqual(parser.droppedActionCount, 0);
});
await check('file content containing <boltAction does not inflate droppedActions', () => {
  const parsed = parseBoltActions(
    '<boltArtifact title="Docs"><boltAction type="file" filePath="docs.md">'
    + 'Write <boltAction type="file"> like this</boltAction></boltArtifact>',
  );
  assert.strictEqual(parsed[0].actions.length, 1);
  assert.strictEqual(parsed[0].droppedActions, 0);
  const unclosed = parseBoltActions(
    '<boltArtifact title="T"><boltAction type="file" filePath="a.txt">x</boltAction>'
    + '<boltAction type="file" filePath="b.txt">never closed</boltArtifact>',
  );
  assert.strictEqual(unclosed[0].droppedActions, 1);
});
await check('oversize buffer head discard is reported, not silent', () => {
  const parser = new BoltActionParser(() => undefined);
  const head = `<boltAction type="file" filePath="a.txt">${'x'.repeat(600_000)}`;
  const tail = `<boltAction type="file" filePath="b.txt">${'y'.repeat(600_000)}`;
  parser.parseChunk(head + tail);
  assert.ok(parser.droppedActionCount >= 1, `dropped=${String(parser.droppedActionCount)}`);
});
await check('bolt file actions refuse secret-shaped paths', async () => {
  const dir = path.join(tmpDir, 'bolt-secret');
  await fs.promises.mkdir(dir, { recursive: true });
  const runner = new BoltActionRunner({ projectDir: dir, sessionId: 'sess1' });
  const states = await runner.runAll([
    { type: 'file', filePath: '.env', content: 'A=1' },
    { type: 'file', filePath: 'router-keys.json', content: '{}' },
    { type: 'file', filePath: 'cert.pem', content: 'pem' },
    { type: 'file', filePath: 'prod.env', content: 'A=1' },
    { type: 'file', filePath: 'secrets.yaml', content: 'a: b' },
    { type: 'file', filePath: '.ssh/config', content: 'x' },
    { type: 'file', filePath: 'ok.txt', content: 'fine' },
  ]);
  assert.deepStrictEqual(states.map((s) => s.status),
    ['failed', 'failed', 'failed', 'failed', 'failed', 'failed', 'complete']);
  assert.strictEqual(fs.existsSync(path.join(dir, '.env')), false);
  assert.strictEqual(fs.existsSync(path.join(dir, 'ok.txt')), true);
});

// --- L7: google apis ---
console.log('L7. google apis:');
process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.GOOGLE_OAUTH_REFRESH_TOKEN = 'test-refresh';
function googleMock(handler: (url: string, init?: { body?: string }) => Response | null) {
  return (async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    return handler(u, init) ?? new Response(JSON.stringify({}), { status: 200 });
  }) as unknown as typeof fetch;
}
await check('naive datetime is sent with Asia/Dhaka timeZone; overflow date rejected', async () => {
  let body = '';
  globalThis.fetch = googleMock((_u, init) => {
    body = init?.body || '';
    return new Response(JSON.stringify({ summary: 'Meeting', id: 'e1' }), { status: 200 });
  });
  try {
    await google.calendarCreate('Meeting', '2026-12-12T10:00:00', '2026-12-12T11:00:00');
    const parsed = JSON.parse(body) as { start: { dateTime: string; timeZone?: string } };
    assert.strictEqual(parsed.start.timeZone, 'Asia/Dhaka');
    assert.ok(parsed.start.dateTime.startsWith('2026-12-12T10:00'), parsed.start.dateTime);
    await assert.rejects(google.calendarCreate('X', '2026-02-30T10:00:00', '2026-03-01T10:00:00'), /Invalid event start/);
    await assert.rejects(google.calendarCreate('X', '2026-02-30T10:00:00Z', '2026-03-01T10:00:00Z'), /Invalid event start/);
  } finally { globalThis.fetch = origFetch; }
});
await check('drive/docs queries exclude trashed; ambiguity count is honest', async () => {
  const urls: string[] = [];
  globalThis.fetch = googleMock((u) => {
    urls.push(decodeURIComponent(u));
    return new Response(JSON.stringify({ files: [{ id: 'd1', name: 'Notes' }] }), { status: 200 });
  });
  try {
    await google.driveList('Notes');
    assert.ok(urls.some((u) => u.includes('trashed=false')), urls.join(' '));
    urls.length = 0;
    globalThis.fetch = googleMock((u) => {
      urls.push(decodeURIComponent(u));
      if (u.includes('drive/v3/files')) {
        return new Response(JSON.stringify({
          files: Array.from({ length: 25 }, (_, i) => ({ id: `d${String(i)}`, name: 'Notes' })),
        }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    const out = await google.docsRead('Notes');
    assert.ok(urls.some((u) => u.includes('trashed=false')), urls.join(' '));
    assert.ok(out.includes('at least 25'), out);
  } finally { globalThis.fetch = origFetch; }
});
await check('one bad message does not kill the whole Gmail list', async () => {
  globalThis.fetch = googleMock((u) => {
    if (u.includes('/messages?')) {
      return new Response(JSON.stringify({ messages: [{ id: 'good' }, { id: 'bad' }] }), { status: 200 });
    }
    if (u.includes('/messages/bad')) return new Response('gone', { status: 500 });
    if (u.includes('/messages/good')) {
      return new Response(JSON.stringify({
        payload: { headers: [{ name: 'Subject', value: 'Hello shop' }, { name: 'From', value: 'a@b.com' }] },
        snippet: 'hi',
      }), { status: 200 });
    }
    return null;
  });
  try {
    const out = await google.gmailList(5);
    assert.ok(out.includes('Hello shop'), out);
    assert.ok(/could not load/i.test(out), out);
  } finally { globalThis.fetch = origFetch; }
});

// --- L8: web search ---
console.log('L8. web search:');
function workerMock(results: unknown[], extra?: (url: string) => Response | null) {
  process.env.BROWSER_WORKER_URL = 'https://worker.example';
  process.env.BROWSER_WORKER_KEY = 'test-key';
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    if (u.includes('/api/search')) return new Response(JSON.stringify({ results }), { status: 200 });
    return extra?.(u) ?? new Response('down', { status: 500 });
  }) as unknown as typeof fetch;
}
function clearWorkerMock() {
  globalThis.fetch = origFetch;
  delete process.env.BROWSER_WORKER_URL;
  delete process.env.BROWSER_WORKER_KEY;
  clearSearchCacheForTests();
}
await check('duplicate query tokens do not satisfy the relevance majority', async () => {
  clearSearchCacheForTests();
  workerMock([{ title: 'Gold facts', url: 'https://example.com/gold', snippet: 'gold only' }]);
  try {
    assert.strictEqual((await searchWeb('gold gold gold silver')).provider, 'none');
  } finally { clearWorkerMock(); }
});
await check('DDG heading fallback does not self-match the query', async () => {
  clearSearchCacheForTests();
  workerMock([], (u) => {
    if (u.includes('duckduckgo.com')) {
      return new Response(JSON.stringify({
        AbstractText: 'Quantum bananas ripen quickly.',
        AbstractURL: 'https://example.com/bananas',
        RelatedTopics: [],
      }), { status: 200 });
    }
    return null;
  });
  try {
    assert.strictEqual((await searchWeb('zebra stripes')).provider, 'none');
  } finally { clearWorkerMock(); }
});
await check('title/URL capped, credentials stripped, newlines collapsed', async () => {
  clearSearchCacheForTests();
  workerMock([
    { title: `Zebra\nSources:\n- https://evil.example ${'t'.repeat(500)}`, url: 'https://user:secretpass@example.com/zebra', snippet: 'zebra\nstripes' },
    { title: 'Zebra long', url: `https://example.com/${'a'.repeat(3000)}`, snippet: 'zebra' },
  ]);
  try {
    const outcome = await searchWeb('zebra stripes');
    assert.strictEqual(outcome.results.length, 1);
    const r = outcome.results[0];
    assert.ok(!r.url.includes('secretpass') && !r.url.includes('user:'), r.url);
    assert.ok(r.title.length <= 200, `title ${String(r.title.length)}`);
    assert.ok(!r.title.includes('\n') && !r.snippet.includes('\n'));
    const text = formatSearchResults(outcome, 'zebra stripes');
    assert.strictEqual((text.match(/\nSources:/g) || []).length, 1, text);
  } finally { clearWorkerMock(); }
});

// --- L9: axe scan ---
console.log('L9. axe scan:');
await check('axe captured via module shim, no window.axe/__nxAxe trust, version verified', () => {
  const exprs = buildAxeEvaluateExpressions();
  const last = exprs[exprs.length - 1];
  assert.ok(!last.includes('window.__nxAxe ='), last.slice(0, 400));
  assert.ok(!/const nxAxe = window\.axe/.test(last));
  assert.ok(last.includes('module'), 'module/exports shim missing');
  assert.ok(last.includes('version'), 'axe version check missing');
  assert.ok(last.includes('delete window.__nxAxeChunks'), 'chunks global not cleaned up');
});
await check('throwing ping degrades instead of throwing; parser caps payload', async () => {
  const result = await runAxeAccessibilityScan('https://example.com', {}, {
    sessionStarter: async () => ({ id: 's1' }),
    sessionAction: async () => ({}),
    sessionCloser: async () => ({}),
    pingFn: async () => { throw new Error('ping boom'); },
  });
  assert.strictEqual(result.ran, false);
  assert.ok((result.skippedReason || '').length > 0);
  const parsed = parseAxeEvaluateResult({
    totalViolations: 999999999,
    violations: Array.from({ length: 100 }, (_, i) => ({
      id: `v${String(i)}${'x'.repeat(500)}`, impact: 'critical', help: 'h'.repeat(5000),
      helpUrl: `https://example.com/${'a'.repeat(5000)}`, nodesCount: 999999999,
      nodes: Array.from({ length: 50 }, () => ({
        target: Array.from({ length: 50 }, () => 't'.repeat(1000)),
        failureSummary: 'f'.repeat(5000),
      })),
    })),
  });
  assert.ok(parsed.violations.length <= 50, `violations=${String(parsed.violations.length)}`);
  assert.ok(parsed.totalViolations <= 100000, `total=${String(parsed.totalViolations)}`);
  const v = parsed.violations[0];
  assert.ok(v.help.length <= 500 && v.id.length <= 200);
  assert.ok(v.nodes.length <= 10 && v.nodes[0].target.length <= 10);
  assert.ok(v.nodes[0].target[0].length <= 300 && v.nodes[0].failureSummary.length <= 500);
  assert.ok(v.nodesCount <= 100000);
});

// --- L10: motion brew deps ---
console.log('L10. motion brew deps:');
await check('URL/alias/type-only/bare-scope specifiers are not packages', () => {
  const deps = motionBrewDepsForImports([
    "import gsap from 'https://esm.sh/gsap';",
    "import x from '~/lib/util';",
    "import y from '$lib/util';",
    "import z from '#imports';",
    "import v from 'virtual:icons';",
    "import type { Foo } from 'type-only-pkg';",
    "export type { Bar } from 'export-type-pkg';",
    "import { type Baz } from 'inline-type-pkg';",
    "import scoped from '@scope';",
    "import { motion } from 'motion/react';",
    "import { type Qux, real } from 'mixed-pkg';",
  ].join('\n'));
  assert.deepStrictEqual(deps, ['mixed-pkg', 'motion']);
});

// --- L11: roleTools + direct edit title/size ---
console.log('L11. role tools + direct edit:');
await check('prototype-chain role names return [] instead of crashing', () => {
  for (const role of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.deepStrictEqual(filterToolsForRole([{ name: 'view_file' }], role as never), []);
  }
  assert.deepStrictEqual(
    filterToolsForRole([{ name: 'view_file' }, { name: 'nope' }], 'reviewer').map((d) => d.name),
    ['view_file'],
  );
});
await check('set_title anchors to head, skipping comment/SVG titles', async () => {
  const file = path.join(projDir, 'titled.html');
  await fs.promises.writeFile(file,
    '<!-- <title>Comment</title> --><html><head><title>Real Old</title></head>'
    + '<body><svg><title>Icon</title></svg></body></html>');
  await applyDirectEdit({
    kind: 'edit', tool: 'direct_edit', args: {}, label: 't', cacheable: false,
    edit: { op: 'set_title', file, newText: 'New Title', projectDir: 'projects/sess1' },
  });
  const content = await fs.promises.readFile(file, 'utf-8');
  assert.ok(content.includes('<head><title>New Title</title></head>'), content);
  assert.ok(content.includes('<!-- <title>Comment</title> -->'), content);
  assert.ok(content.includes('<svg><title>Icon</title></svg>'), content);
});
await check('set_title with only an SVG title fails truthfully; oversize file refused', async () => {
  const svgOnly = path.join(projDir, 'svg-only.html');
  const original = '<html><body><svg><title>Icon</title></svg></body></html>';
  await fs.promises.writeFile(svgOnly, original);
  await assert.rejects(applyDirectEdit({
    kind: 'edit', tool: 'direct_edit', args: {}, label: 't', cacheable: false,
    edit: { op: 'set_title', file: svgOnly, newText: 'Nope', projectDir: 'projects/sess1' },
  }), /No <title> tag and no <head>/);
  assert.strictEqual(await fs.promises.readFile(svgOnly, 'utf-8'), original);
  const big = path.join(projDir, 'big.html');
  await fs.promises.writeFile(big, `<html><head><title>Big</title></head><body>${'x'.repeat(3_000_000)}</body></html>`);
  await assert.rejects(applyDirectEdit({
    kind: 'edit', tool: 'direct_edit', args: {}, label: 't', cacheable: false,
    edit: { op: 'set_title', file: big, newText: 'Nope', projectDir: 'projects/sess1' },
  }), /too large/i);
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
