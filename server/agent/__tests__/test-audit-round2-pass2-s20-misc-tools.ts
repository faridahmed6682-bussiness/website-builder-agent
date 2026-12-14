// Audit round 2, Pass 2, slice 20 — misc tools fixes (M1 excluded:
// deduped into S13-H1). Covers M2-M6 and L1-L15.
// Run: npx tsx server/agent/__tests__/test-audit-round2-pass2-s20-misc-tools.ts
import assert from 'node:assert';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-r2p2-s20-'));
process.chdir(tmpDir);
const projDir = path.join(tmpDir, 'projects', 'sess1');
await fs.promises.mkdir(projDir, { recursive: true });
await fs.promises.writeFile(path.join(projDir, 'index.html'), '<html><head><title>Old</title></head><body>hello</body></html>');

const { matchDirectCommand, applyDirectEdit, scoreSiteResult, resolveBrowserWork, getCachedToolResult, setCachedToolResult } =
  await import('../directTools.ts');
const { antigravityCoderFn, collectSnapshotFiles } = await import('../antigravityCoder.ts');
const { startAntigravityTask, validateSnapshotTar } = await import('../antigravity.ts');
const { parseBoltActions, BoltActionParser, BoltActionRunner } = await import('../boltActions.ts');
const google = await import('../googleApis.ts');
const { searchWeb, formatSearchResults, clearSearchCacheForTests } = await import('../webSearch.ts');
const { buildAxeEvaluateExpressions, parseAxeEvaluateResult } = await import('../axeScan.ts');
const { motionBrewDepsForImports, motionBrewComponentUrl, motionBrewGithubRawUrl } = await import('../motionBrew.ts');
const { filterToolsForRole } = await import('../roleTools.ts');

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
  cooldownUntil: 0, uses: 0, googleSub: 'uid-s20',
});

// --- M3: non-key failure does not burn the pool ---
console.log('M3. antigravity coder key retry:');
await check('task-level failure: one attempt, no key failure recorded', async () => {
  let calls = 0;
  let recorded = 0;
  const coder = antigravityCoderFn({
    googleSub: 'uid-s20',
    listGeminiKeys: () => Promise.resolve([key('k1'), key('k2')]),
    leaseKeyFn: () => Promise.resolve(true),
    releaseKeyFn: () => Promise.resolve(),
    recordFailureFn: () => { recorded += 1; return Promise.resolve(); },
    startTask: (async () => { calls += 1; throw new Error('agent failed: bad prompt'); }) as never,
  });
  await assert.rejects(
    coder({ system: 's', user: 'u', chain: [], maxTokens: 100, timeoutMs: 1000 }),
    /agent failed/,
  );
  assert.strictEqual(calls, 1);
  assert.strictEqual(recorded, 0);
});
await check('429 failure: records and tries next key', async () => {
  let calls = 0;
  let recorded = 0;
  const coder = antigravityCoderFn({
    googleSub: 'uid-s20',
    listGeminiKeys: () => Promise.resolve([key('k1'), key('k2')]),
    leaseKeyFn: () => Promise.resolve(true),
    releaseKeyFn: () => Promise.resolve(),
    recordFailureFn: () => { recorded += 1; return Promise.resolve(); },
    startTask: (async ({ snapshotDir }: { snapshotDir: string }) => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('HTTP 429 rate limited'), { status: 429 });
      await fs.promises.writeFile(path.join(snapshotDir, 'a.txt'), 'hi');
      return {
        interactionId: 'i1', status: 'completed', snapshotDir,
        usage: { total_input_tokens: 1, total_output_tokens: 1, total_tokens: 2, total_cached_tokens: 0 },
      } as never;
    }) as never,
  });
  const out = await coder({ system: 's', user: 'u', chain: [], maxTokens: 100, timeoutMs: 1000 });
  assert.strictEqual(calls, 2);
  assert.strictEqual(recorded, 1);
  assert.ok(out.files?.some((f) => f.rel === 'a.txt'));
});

// --- M6: secret snapshot files excluded ---
console.log('M6. snapshot secret exclusion:');
await check('.env / credentials / pem are not collected, omission counted', async () => {
  const dir = path.join(tmpDir, 'snap-secrets');
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, '.env'), 'SECRET=1');
  await fs.promises.writeFile(path.join(dir, 'credentials.json'), '{}');
  await fs.promises.writeFile(path.join(dir, 'key.pem'), 'pem');
  await fs.promises.writeFile(path.join(dir, 'index.html'), '<title>x</title>');
  const collected = await collectSnapshotFiles(dir, dir);
  assert.deepStrictEqual(collected.files.map((f) => f.rel), ['index.html']);
  assert.strictEqual(collected.skippedFiles, 3);
  assert.strictEqual(collected.truncated, true);
});

// --- M2 + L13: tar validation, snapshotDir creation, lifecycle ---
console.log('M2/L13. snapshot tar + lifecycle:');
await check('tar with symlink member is rejected; valid tar extracts into a not-yet-existing snapshotDir', async () => {
  const src = path.join(tmpDir, 'tar-src');
  await fs.promises.mkdir(src, { recursive: true });
  await fs.promises.writeFile(path.join(src, 'real.txt'), 'real');
  await fs.promises.symlink('/tmp', path.join(src, 'link'));
  const evilTar = path.join(tmpDir, 'evil.tar');
  await execFileAsync('tar', ['-cf', evilTar, '-C', src, 'real.txt', 'link']);
  await assert.rejects(validateSnapshotTar(evilTar), /link member/);

  const goodSrc = path.join(tmpDir, 'tar-good');
  await fs.promises.mkdir(goodSrc, { recursive: true });
  await fs.promises.writeFile(path.join(goodSrc, 'a.txt'), 'aaa');
  const goodTar = path.join(tmpDir, 'good.tar');
  await execFileAsync('tar', ['-cf', goodTar, '-C', goodSrc, 'a.txt']);
  const tarBytes = await fs.promises.readFile(goodTar);
  const snapshotDir = path.join(tmpDir, 'nested', 'not-yet', 'snap');
  const client = {
    interactions: {
      create: async () => ({ id: 'int-1', status: 'running', environment_id: 'env-1' }),
      get: async () => ({ id: 'int-1', status: 'completed', environment_id: 'env-1', output_text: 'done' }),
      cancel: async () => ({ id: 'int-1', status: 'cancelled' }),
    },
    environments: { delete: async () => ({}) },
  };
  const result = await startAntigravityTask({
    apiKey: 'fake', prompt: 'build', snapshotDir,
    clientFactory: () => client as never,
    fetchImpl: (async () => ({
      ok: true, status: 200,
      arrayBuffer: async () => tarBytes.buffer.slice(tarBytes.byteOffset, tarBytes.byteOffset + tarBytes.byteLength),
    })) as never,
    onProgress: () => { throw new Error('progress boom'); },
  });
  assert.strictEqual(result.status, 'completed');
  assert.deepStrictEqual(result.files.map((f) => f.path), ['a.txt']);
});
await check('timeout cancels AND deletes the environment', async () => {
  let deleted = '';
  let cancelled = false;
  const client = {
    interactions: {
      create: async () => ({ id: 'int-2', status: 'running', environment_id: 'env-2' }),
      get: async () => ({ id: 'int-2', status: 'running', environment_id: 'env-2' }),
      cancel: async () => { cancelled = true; return { id: 'int-2', status: 'cancelled' }; },
    },
    environments: { delete: async (id: string) => { deleted = id; return {}; } },
  };
  await assert.rejects(
    startAntigravityTask({
      apiKey: 'fake', prompt: 'build', timeoutMs: 30, pollMs: 5,
      clientFactory: () => client as never,
    }),
    /timed out/,
  );
  assert.strictEqual(cancelled, true);
  assert.strictEqual(deleted, 'env-2');
});

// --- M4: compound requests fall through ---
console.log('M4. compound direct commands:');
await check('compound / wrong-tool phrasings return null', () => {
  assert.strictEqual(matchDirectCommand('show index.html and change the title to X', 'sess1'), null);
  assert.strictEqual(matchDirectCommand('search my notes for pricing and fix the page', 'sess1'), null);
  assert.strictEqual(matchDirectCommand('show me how to build a free hosting website', 'sess1'), null);
  assert.strictEqual(matchDirectCommand('list files then remove the old ones', 'sess1'), null);
});
await check('plain forms still match', () => {
  assert.strictEqual(matchDirectCommand('list files', 'sess1')?.tool, 'list_dir');
  assert.strictEqual(matchDirectCommand('show index.html', 'sess1')?.tool, 'view_file');
  assert.strictEqual(matchDirectCommand('free hosting for a website', 'sess1')?.tool, 'free_tier_directory');
  assert.strictEqual(matchDirectCommand('what free tier database can I use', 'sess1')?.tool, 'free_tier_directory');
});

// --- M5: weak hostname matches never auto-open ---
console.log('M5. site resolution:');
await check('canvas.com / google.com.evil.com score 0; exact scores 3', () => {
  assert.strictEqual(scoreSiteResult('https://canvas.com/', 'canva'), 0);
  assert.strictEqual(scoreSiteResult('https://google.com.evil.com/', 'google'), 0);
  assert.strictEqual(scoreSiteResult('https://canva.com/', 'canva'), 3);
  assert.strictEqual(scoreSiteResult('https://stackoverflow.blog/', 'stack overflow'), 2);
});
await check('weak match resolves to the search page, not the lookalike', async () => {
  process.env.BROWSER_WORKER_URL = 'https://worker.example';
  process.env.BROWSER_WORKER_KEY = 'test-key';
  globalThis.fetch = (async () => new Response(JSON.stringify({
    results: [{ title: 'Canvas prints', url: 'https://canvas.com/', snippet: 'canvas art' }],
  }), { status: 200 })) as unknown as typeof fetch;
  try {
    const res = await resolveBrowserWork('open the browser canva');
    assert.strictEqual(res?.resolvedVia, 'search-page');
    assert.ok(!res?.url.includes('canvas.com'));
  } finally {
    globalThis.fetch = origFetch;
    delete process.env.BROWSER_WORKER_URL;
    delete process.env.BROWSER_WORKER_KEY;
  }
});

// --- L1: grep/replace fold-back ---
console.log('L1. grep/replace in-tail:');
await check('"search for Login in Style" keeps the phrase', () => {
  const cmd = matchDirectCommand('search for Login in Style', 'sess1');
  assert.strictEqual(cmd?.tool, 'grep_search');
  assert.strictEqual(cmd?.args.Pattern, 'Login in Style');
  assert.strictEqual(cmd?.args.SearchPath, undefined);
});
await check('quoted phrase and real path tail both work', () => {
  const quoted = matchDirectCommand('search for "Login in Style"', 'sess1');
  assert.strictEqual(quoted?.args.Pattern, 'Login in Style');
  const pathed = matchDirectCommand('search for Login in src/app.ts', 'sess1');
  assert.strictEqual(pathed?.args.Pattern, 'Login');
  assert.strictEqual(pathed?.args.SearchPath, 'src/app.ts');
});
await check('replace folds a non-path tail into the new text', () => {
  const cmd = matchDirectCommand('replace "a" with "b" in Style', 'sess1');
  assert.strictEqual(cmd?.edit?.newText, 'b in Style');
  assert.ok(cmd?.edit?.file.endsWith(path.join('projects', 'sess1', 'index.html')));
});

// --- L2: $-substitutions + title escaping ---
console.log('L2. direct edit replacement:');
await check('title with $& and markup is literal + escaped', async () => {
  await applyDirectEdit({
    kind: 'edit', tool: 'direct_edit', args: {}, label: 't', cacheable: false,
    edit: { op: 'set_title', file: path.join(projDir, 'index.html'), newText: 'Price $& </title><b>', projectDir: 'projects/sess1' },
  });
  const content = await fs.promises.readFile(path.join(projDir, 'index.html'), 'utf-8');
  assert.ok(content.includes('<title>Price $&amp; &lt;/title&gt;&lt;b&gt;</title>'), content);
  assert.strictEqual((content.match(/<title>/g) || []).length, 1);
});
await check('replace_text keeps $$ literal', async () => {
  await fs.promises.writeFile(path.join(projDir, 'note.txt'), 'cost: OLD end');
  await applyDirectEdit({
    kind: 'edit', tool: 'direct_edit', args: {}, label: 't', cacheable: false,
    edit: { op: 'replace_text', file: path.join(projDir, 'note.txt'), oldText: 'OLD', newText: '$$5', projectDir: 'projects/sess1' },
  });
  assert.strictEqual(await fs.promises.readFile(path.join(projDir, 'note.txt'), 'utf-8'), 'cost: $$5 end');
});

// --- L3: cache fingerprint ---
console.log('L3. direct cache staleness:');
await check('list_dir cache misses after a file changes; volatile locals uncacheable', async () => {
  const args = { DirectoryPath: 'projects/sess1' };
  await setCachedToolResult('list_dir', args, 'listing-v1', 'owner-s20', 'sess1');
  const hit = await getCachedToolResult('list_dir', args, 'owner-s20', 'sess1');
  assert.strictEqual(hit.hit, true);
  await new Promise((r) => { setTimeout(r, 5); });
  await fs.promises.writeFile(path.join(projDir, 'new-file.txt'), 'new');
  const miss = await getCachedToolResult('list_dir', args, 'owner-s20', 'sess1');
  assert.strictEqual(miss.hit, false);
  await setCachedToolResult('list_chats', {}, 'chats', 'owner-s20', 'sess1');
  assert.strictEqual((await getCachedToolResult('list_chats', {}, 'owner-s20', 'sess1')).hit, false);
});

// --- L4/L5: bolt parser + runner ---
console.log('L4/L5. bolt actions:');
await check('attribute order/quotes/extra attrs parse; unknown counted dropped', () => {
  const parsed = parseBoltActions(
    `<boltArtifact title='T'><boltAction filePath="a.ts" type='file' extra="1">x</boltAction>` +
    `<boltAction type="bogus">y</boltAction><boltAction type="supabase" operation="drop">z</boltAction></boltArtifact>`,
  );
  assert.strictEqual(parsed[0].title, 'T');
  assert.strictEqual(parsed[0].actions.length, 1);
  assert.strictEqual(parsed[0].droppedActions, 2);
});
await check('streaming title resets per artifact; incomplete reported at finish', () => {
  const seen: Array<[string, string]> = [];
  let dropped = 0;
  const parser = new BoltActionParser(
    (a, title) => { seen.push([a.type, title]); },
    () => { dropped += 1; },
  );
  parser.parseChunk('<boltArtifact title="One"><boltAction type="file" filePath="a.txt">x</boltAction></boltArtifact>');
  parser.parseChunk('<boltArtifact title="Two"><boltAction type="file" filePath="b.txt">y</boltAction></boltArtifact>');
  parser.parseChunk('<boltArtifact title="Three"><boltAction type="file" filePath="c.txt">never closed');
  parser.finish();
  assert.deepStrictEqual(seen, [['file', 'One'], ['file', 'Two']]);
  assert.strictEqual(dropped, 1);
  assert.strictEqual(parser.droppedActionCount, 1);
});
await check('preview URL sanitises the session id', async () => {
  const dir = path.join(tmpDir, 'bolt-preview');
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, 'index.html'), '<title>x</title>');
  const runner = new BoltActionRunner({ projectDir: dir, sessionId: 'a/b..c' });
  const states = await runner.runAll([{ type: 'start', content: '' }]);
  // R2-P3-S19-L5: a rewritten id gains a hash of the RAW id, so
  // colliding ids never share a project dir / preview URL.
  assert.strictEqual((states[0].result as { previewUrl: string }).previewUrl, '/projects/a_b__c-f8c6326b7f59/index.html');
});

// --- L6/L7/L8: Google APIs ---
console.log('L6/L7/L8. google apis:');
process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-secret';
process.env.GOOGLE_OAUTH_REFRESH_TOKEN = 'test-refresh';
await check('Bengali subject is RFC2047-encoded; draft recipient validated', async () => {
  let sentRaw = '';
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    sentRaw = JSON.parse(init?.body || '{}').raw || '';
    return new Response(JSON.stringify({ id: 'm1' }), { status: 200 });
  }) as unknown as typeof fetch;
  try {
    await google.gmailSend('user@example.com', 'আমার দোকানের হিসাব', 'body');
    const decoded = Buffer.from(sentRaw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');
    assert.ok(decoded.includes('Subject: =?UTF-8?B?'), decoded);
    assert.ok(!decoded.includes('আমার'), 'raw UTF-8 subject must not appear in headers');
    await assert.rejects(google.gmailDraft('a@b.com, c@d.com', 'Hi', 'x'), /Invalid recipient/);
  } finally {
    globalThis.fetch = origFetch;
  }
});
await check('maxResults clamped; calendar dates validated; no undefined', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    urls.push(u);
    if (u.includes('oauth2.googleapis.com')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('/messages?')) return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    return new Response(JSON.stringify({}), { status: 200 });
  }) as unknown as typeof fetch;
  try {
    await google.gmailList(500);
    assert.ok(urls.some((u) => u.includes('maxResults=25')), urls.join(' '));
    await assert.rejects(google.calendarCreate('X', 'not-a-date', '2026-12-12T10:00:00Z'), /Invalid event start/);
    await assert.rejects(
      google.calendarCreate('X', '2026-12-12T11:00:00Z', '2026-12-12T10:00:00Z'),
      /end must be after/,
    );
    const out = await google.calendarCreate('Meeting', '2026-12-12T10:00:00Z', '2026-12-12T11:00:00Z');
    assert.ok(!out.includes('undefined'), out);
    assert.ok(out.includes('Meeting'), out);
  } finally {
    globalThis.fetch = origFetch;
  }
});
await check('docsRead filters mimeType, escapes backslash, reports ambiguity; docsCreate validates id', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    urls.push(u);
    if (u.includes('oauth2.googleapis.com')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('drive/v3/files')) {
      return new Response(JSON.stringify({ files: [{ id: 'd1', name: 'a\\b' }, { id: 'd2', name: 'a\\b' }] }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as unknown as typeof fetch;
  try {
    const out = await google.docsRead('a\\b');
    assert.ok(out.includes('2 documents'), out);
    const driveUrl = urls.find((u) => u.includes('drive/v3/files')) || '';
    const q = decodeURIComponent(driveUrl);
    assert.ok(q.includes("mimeType='application/vnd.google-apps.document'"), q);
    assert.ok(q.includes("name='a\\\\b'"), q);
    await assert.rejects(google.docsCreate('NoId', 'text'), /no document id/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// --- L9/L10/L11: web search ---
console.log('L9/L10/L11. web search:');
await check('none outcome is not cached; results are copies; bad schemes dropped', async () => {
  clearSearchCacheForTests();
  process.env.BROWSER_WORKER_URL = 'https://worker.example';
  process.env.BROWSER_WORKER_KEY = 'test-key';
  let workerCalls = 0;
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    if (u.includes('/api/search')) {
      workerCalls += 1;
      if (workerCalls === 1) return new Response(JSON.stringify({ results: [] }), { status: 200 });
      return new Response(JSON.stringify({
        results: [
          { title: 'Zebra facts', url: 'javascript:alert(1)', snippet: 'zebra' },
          { title: 'Zebra facts', url: 'https://example.com/zebra', snippet: 'zebra stripes' },
        ],
      }), { status: 200 });
    }
    return new Response('down', { status: 500 });
  }) as unknown as typeof fetch;
  try {
    const first = await searchWeb('zebra stripes');
    assert.strictEqual(first.provider, 'none');
    const second = await searchWeb('zebra stripes');
    assert.strictEqual(second.provider, 'worker', 'retry must re-run legs, not serve cached none');
    assert.deepStrictEqual(second.results.map((r) => r.url), ['https://example.com/zebra']);
    second.results.length = 0;
    const third = await searchWeb('zebra stripes');
    assert.strictEqual(third.results.length, 1, 'mutating a returned outcome must not corrupt the cache');
  } finally {
    globalThis.fetch = origFetch;
    delete process.env.BROWSER_WORKER_URL;
    delete process.env.BROWSER_WORKER_KEY;
    clearSearchCacheForTests();
  }
});
await check('relevance: substring junk rejected, hyphenated query matches', async () => {
  clearSearchCacheForTests();
  process.env.BROWSER_WORKER_URL = 'https://worker.example';
  process.env.BROWSER_WORKER_KEY = 'test-key';
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes('/api/search')) {
      const body = JSON.parse(init?.body || '{}') as { q?: string };
      if ((body.q || '').includes('react-router')) {
        return new Response(JSON.stringify({
          results: [{ title: 'React Router guide', url: 'https://example.com/rr', snippet: 'routing' }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        results: [{ title: 'Category theory', url: 'https://example.com/category', snippet: 'categories' }],
      }), { status: 200 });
    }
    return new Response('down', { status: 500 });
  }) as unknown as typeof fetch;
  try {
    assert.strictEqual((await searchWeb('cat')).provider, 'none');
    assert.strictEqual((await searchWeb('react-router guide')).provider, 'worker');
  } finally {
    globalThis.fetch = origFetch;
    delete process.env.BROWSER_WORKER_URL;
    delete process.env.BROWSER_WORKER_KEY;
    clearSearchCacheForTests();
  }
});
await check('formatSearchResults stays in budget with a huge URL', () => {
  const text = formatSearchResults(
    { provider: 'worker', results: [{ title: 'T'.repeat(500), url: `https://example.com/${'a'.repeat(4000)}`, snippet: 's'.repeat(300) }] },
    'query',
  );
  assert.ok(text.length <= 3000, `length ${String(text.length)}`);
  assert.ok(text.includes('Sources:'));
});

// --- L12: axe ---
console.log('L12. axe scan:');
await check('namespaced injection, NaN chunk size, clamped counts', () => {
  const exprs = buildAxeEvaluateExpressions(Number.NaN);
  assert.ok(exprs.length > 2);
  const last = exprs[exprs.length - 1];
  assert.ok(last.includes('__nxAxe'));
  assert.ok(!last.includes('if (!window.axe)'));
  const parsed = parseAxeEvaluateResult({
    totalViolations: -5,
    violations: [{ id: 'x', impact: 'critical', help: 'h', nodesCount: -3, nodes: [] }],
  });
  assert.strictEqual(parsed.totalViolations, 1);
  assert.strictEqual(parsed.violations[0].nodesCount, 0);
});

// --- L14: motion brew ---
console.log('L14. motion brew:');
await check('re-export/dynamic/require/scoped/subpath deps; commented ignored; slug validated', () => {
  const deps = motionBrewDepsForImports([
    "export { gsap } from 'gsap';",
    "const t = await import('three/examples/jsm/x.js');",
    "const c = require('clsx/dist/clsx');",
    "import { useGSAP } from '@gsap/react';",
    "// import 'motion/react';",
    "import React from 'react';",
  ].join('\n'));
  assert.deepStrictEqual(deps, ['@gsap/react', 'clsx', 'gsap', 'three']);
  assert.throws(() => motionBrewComponentUrl('../etc'), /Invalid Motion Brew slug/);
  assert.throws(() => motionBrewGithubRawUrl('a/b'), /Invalid Motion Brew slug/);
  assert.strictEqual(motionBrewComponentUrl('blur-text'), 'https://motion-brew.com/r/blur-text.tsx');
});

// --- L15: roleTools + persisted cache bounds (child process) ---
console.log('L15. role tools + persisted cache:');
await check('unknown role returns [] instead of crashing', () => {
  assert.deepStrictEqual(filterToolsForRole([{ name: 'view_file' }], 'bogus' as never), []);
});
await check('persisted oversized entry is refused on load', async () => {
  const childDir = path.join(tmpDir, 'cache-child');
  await fs.promises.mkdir(path.join(childDir, 'data'), { recursive: true });
  const entry = {
    key: 'legacy:list_dir:{"DirectoryPath":"projects/sess1"}',
    result: 'x'.repeat(70_000),
    at: Date.now() + 10 * 365 * 24 * 3600 * 1000,
    ttlMs: 999_999_999,
  };
  await fs.promises.writeFile(path.join(childDir, 'data', 'direct-cache.json'), JSON.stringify([entry]));
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
  const script = path.join(childDir, 'probe.mts');
  await fs.promises.writeFile(script, [
    `const { getCachedToolResult } = await import(${JSON.stringify(path.join(repoRoot, 'server/agent/directTools.ts'))});`,
    `const hit = await getCachedToolResult('list_dir', { DirectoryPath: 'projects/sess1' });`,
    `console.log(hit.hit ? 'HIT' : 'MISS');`,
  ].join('\n'));
  const { stdout } = await execFileAsync(
    path.join(repoRoot, 'node_modules', '.bin', 'tsx'),
    [script],
    { cwd: childDir, timeout: 60000 },
  );
  assert.ok(stdout.includes('MISS'), stdout);
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
