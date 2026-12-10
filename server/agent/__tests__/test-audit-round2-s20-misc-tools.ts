// Audit round 2, Pass 1, slice 20 — misc tools fixes.
//
//   M1  direct-edit path canonicalised (symlink escape closed)
//   M2  Gmail rfc822() rejects CR/LF in subject / to (header injection)
//   L1  per-file snapshot skips counted + truncation note (see also the
//       updated test-memory-fix-s2-snapshot-cap.ts check)
//   L2  axe totalViolations counts critical/serious only
//   L3  detached-turn sink records a cancelled done event as 'cancelled'
//   L4  Bolt runFileAction checks the canonical parent BEFORE mkdir
//   L5  webSearch fetchJson streams with a running byte cap
//   L6  docsCreate deletes the just-created empty Doc on insert failure
//   L7  resolveBrowserWork never guesses a <name>.com domain
//   L8  title command folds a non-path " in <Word>" back into the title
//
// Every check is a NEGATIVE CONTROL — it FAILS on the pre-fix behaviour
// and passes only with the fix.
//
// Run: npx tsx server/agent/__tests__/test-audit-round2-s20-misc-tools.ts
// No live services: fetch is stubbed wherever a provider is involved;
// all file work happens in a temp dir.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-r2p1-s20-'));
process.chdir(tmpDir);

const { resolveEditFile, applyDirectEdit, matchDirectCommand, resolveBrowserWork } = await import('../directTools.ts');
const { gmailSend, gmailDraft, docsCreate } = await import('../googleApis.ts');
const { buildAxeEvaluateExpressions } = await import('../axeScan.ts');
const { detachedTerminalStatus } = await import('../apiOrchestrator.ts');
const { BoltActionRunner } = await import('../boltActions.ts');
const { fetchJson } = await import('../webSearch.ts');
const { antigravityCoderFn } = await import('../antigravityCoder.ts');
const { parseCoderOutput } = await import('../parallelBuild.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}`);
  }
}

const origFetch = globalThis.fetch;

// ---------------------------------------------------------------------------
// M1 — direct-edit path confinement is canonical, not just lexical
// ---------------------------------------------------------------------------
console.log('M1. direct-edit symlink confinement:');

const projDir = path.join(tmpDir, 'projects', 'sess1');
await fs.promises.mkdir(path.join(tmpDir, 'outside'), { recursive: true });
await fs.promises.mkdir(projDir, { recursive: true });
await fs.promises.writeFile(path.join(tmpDir, 'outside', 'secret.txt'), '<title>Secret</title>', 'utf-8');
await fs.promises.writeFile(path.join(projDir, 'real.html'), '<title>Old</title>', 'utf-8');
await fs.promises.symlink('../../outside/secret.txt', path.join(projDir, 'index.html'));
await fs.promises.symlink('../../outside', path.join(projDir, 'sub'));

await check('resolveEditFile refuses a symlinked file inside the project', () => {
  assert.strictEqual(resolveEditFile('index.html', 'projects/sess1'), null);
});

await check('resolveEditFile refuses a file under a symlinked parent dir', () => {
  assert.strictEqual(resolveEditFile('sub/page.html', 'projects/sess1'), null);
});

await check('resolveEditFile still resolves a real project file', () => {
  const resolved = resolveEditFile('real.html', 'projects/sess1');
  assert.ok(resolved?.endsWith(path.join('projects', 'sess1', 'real.html')));
});

await check('applyDirectEdit refuses a symlinked target and leaves the outside file untouched', async () => {
  await assert.rejects(
    applyDirectEdit({
      kind: 'edit', tool: 'direct_edit', args: {}, label: 'test', cacheable: false,
      edit: { op: 'set_title', file: path.join(projDir, 'index.html'), newText: 'Pwned', projectDir: 'projects/sess1' },
    }),
    /outside the project directory/,
  );
  assert.strictEqual(await fs.promises.readFile(path.join(tmpDir, 'outside', 'secret.txt'), 'utf-8'), '<title>Secret</title>');
});

await check('applyDirectEdit still edits a real project file', async () => {
  const out = await applyDirectEdit({
    kind: 'edit', tool: 'direct_edit', args: {}, label: 'test', cacheable: false,
    edit: { op: 'set_title', file: path.join(projDir, 'real.html'), newText: 'New', projectDir: 'projects/sess1' },
  });
  assert.match(out, /Title changed to "New"/);
  assert.strictEqual(await fs.promises.readFile(path.join(projDir, 'real.html'), 'utf-8'), '<title>New</title>');
});

// ---------------------------------------------------------------------------
// M2 — Gmail rfc822() header injection via CR/LF in the subject
// ---------------------------------------------------------------------------
console.log('M2. Gmail subject header injection:');

await check('gmailSend rejects a subject with CRLF + Bcc', async () => {
  await assert.rejects(
    gmailSend('user@example.com', 'Hello\r\nBcc: evil@example.com', 'body'),
    /header line break/,
  );
});

await check('gmailSend rejects a subject with a bare LF + Cc', async () => {
  await assert.rejects(
    gmailSend('user@example.com', 'Hello\nCc: evil@example.com', 'body'),
    /header line break/,
  );
});

await check('gmailDraft rejects a CRLF subject too', async () => {
  await assert.rejects(
    gmailDraft('user@example.com', 'Hi\r\nBcc: evil@example.com', 'body'),
    /header line break/,
  );
});

await check('gmailDraft rejects a CR/LF in the recipient (it never validated to)', async () => {
  await assert.rejects(
    gmailDraft('user@example.com\r\nBcc: evil@example.com', 'Hi', 'body'),
    /header line break/,
  );
});

await check('a clean subject passes rfc822 (fails later, at Google config — not at the header check)', async () => {
  await assert.rejects(gmailSend('user@example.com', 'Hello', 'body'), /Google is not connected/);
});

// ---------------------------------------------------------------------------
// L2 — axe totalViolations counts critical/serious only
// ---------------------------------------------------------------------------
console.log('L2. axe totalViolations:');

await check('in-browser expression counts the filtered set, not rawViolations', () => {
  const exprs = buildAxeEvaluateExpressions();
  const last = exprs[exprs.length - 1];
  assert.ok(last.includes('totalViolations: filteredViolations.length'), 'payload must count the filtered set');
  assert.ok(!last.includes('rawViolations.length'), 'payload must not count the unfiltered set');
});

// ---------------------------------------------------------------------------
// L3 — detached-turn sink: cancelled done event is 'cancelled'
// ---------------------------------------------------------------------------
console.log('L3. detached-turn terminal status:');

await check('done + cancelled:true maps to cancelled, not done', () => {
  assert.strictEqual(
    detachedTerminalStatus({ type: 'done', fullText: '⏹ Turn stopped — you took over the browser.', cancelled: true }),
    'cancelled',
  );
});

await check('plain done still maps to done; error to error; non-terminal to null', () => {
  assert.strictEqual(detachedTerminalStatus({ type: 'done', fullText: 'ok' }), 'done');
  assert.strictEqual(detachedTerminalStatus({ type: 'error', error: 'boom' }), 'error');
  assert.strictEqual(detachedTerminalStatus({ type: 'action', action: 'x' }), null);
  assert.strictEqual(detachedTerminalStatus(null), null);
});

// ---------------------------------------------------------------------------
// L4 — Bolt runFileAction checks the canonical parent BEFORE mkdir
// ---------------------------------------------------------------------------
console.log('L4. Bolt mkdir-before-symlink-check:');

const boltProj = path.join(tmpDir, 'bolt-proj');
const boltEvil = path.join(tmpDir, 'bolt-evil');
await fs.promises.mkdir(boltProj, { recursive: true });
await fs.promises.mkdir(boltEvil, { recursive: true });
await fs.promises.symlink('../bolt-evil', path.join(boltProj, 'sub'));

await check('file action under a symlinked dir fails AND creates nothing outside', async () => {
  const runner = new BoltActionRunner({ projectDir: boltProj, sessionId: 'bolt-test' });
  const states = await runner.runAll([{ type: 'file', filePath: 'sub/x/file.txt', content: 'hi' }]);
  assert.strictEqual(states[0].status, 'failed');
  assert.match(states[0].error || '', /outside the project dir/);
  assert.strictEqual(fs.existsSync(path.join(boltEvil, 'x')), false, 'mkdir must not have created dirs outside');
});

await check('file action in a real dir still works', async () => {
  const runner = new BoltActionRunner({ projectDir: boltProj, sessionId: 'bolt-test' });
  const states = await runner.runAll([{ type: 'file', filePath: 'hello.txt', content: 'hi' }]);
  assert.strictEqual(states[0].status, 'complete');
  assert.strictEqual(await fs.promises.readFile(path.join(boltProj, 'hello.txt'), 'utf-8'), 'hi');
});

// ---------------------------------------------------------------------------
// L8 — title command folds a non-path " in <Word>" back into the title
// ---------------------------------------------------------------------------
console.log('L8. title regex vs " in <Word>":');

// NOTE: the M1 fixture above symlinked projects/sess1/index.html at the
// outside file, so the default-index resolution for sess1 would (by
// design, M1) refuse it. L8 gets its own session with a real index.html.
const l8Dir = path.join(tmpDir, 'projects', 'sessL8');
await fs.promises.mkdir(l8Dir, { recursive: true });
await fs.promises.writeFile(path.join(l8Dir, 'index.html'), '<title>Old</title>', 'utf-8');

await check('"change the title to Login in Style" sets the title to "Login in Style"', () => {
  const cmd = matchDirectCommand('change the title to Login in Style', 'sessL8');
  assert.ok(cmd?.edit, 'must match as a direct edit');
  assert.strictEqual(cmd.edit.newText, 'Login in Style');
  assert.ok(cmd.edit.file.endsWith(path.join('projects', 'sessL8', 'index.html')));
});

await check('"change the title to Welcome in about.html" still treats about.html as the file', () => {
  const cmd = matchDirectCommand('change the title to Welcome in about.html', 'sessL8');
  assert.ok(cmd?.edit, 'must match as a direct edit');
  assert.strictEqual(cmd.edit.newText, 'Welcome');
  assert.ok(cmd.edit.file.endsWith(path.join('projects', 'sessL8', 'about.html')));
});

await check('"change the title to Guide in docs/intro" still treats docs/intro as the file', () => {
  const cmd = matchDirectCommand('change the title to Guide in docs/intro', 'sessL8');
  assert.ok(cmd?.edit, 'must match as a direct edit');
  assert.strictEqual(cmd.edit.newText, 'Guide');
  assert.ok(cmd.edit.file.endsWith(path.join('projects', 'sessL8', 'docs', 'intro')));
});

// ---------------------------------------------------------------------------
// L1 — per-file oversize skip is visible end to end through the coder
// ---------------------------------------------------------------------------
console.log('L1. per-file snapshot skip visible through the coder:');

await check('a snapshot with one >1 MB file carries a SNAPSHOT TRUNCATED note naming it', async () => {
  const k1 = { id: 'gem-1', provider: 'gemini' as const, name: 'Gem 1', key: 'AIzaFAKE_S20_1', source: 'pool' as const, cooldownUntil: 0, uses: 0, googleSub: 'uid-s20' };
  const coder = antigravityCoderFn({
    googleSub: 'uid-s20',
    listGeminiKeys: () => Promise.resolve([k1]),
    leaseKeyFn: () => Promise.resolve(true),
    releaseKeyFn: () => Promise.resolve(),
    recordFailureFn: () => Promise.resolve(),
    startTask: (async ({ snapshotDir }: { snapshotDir?: string }) => {
      if (!snapshotDir) throw new Error('expected snapshotDir');
      await fs.promises.writeFile(path.join(snapshotDir, 'big.txt'), Buffer.alloc(1_000_001, 'a'));
      await fs.promises.writeFile(path.join(snapshotDir, 'small.txt'), 'hello');
      return {
        interactionId: 'int-s20',
        status: 'completed',
        snapshotDir,
        usage: { total_input_tokens: 10, total_output_tokens: 20, total_tokens: 30, total_cached_tokens: 0 },
      } as never;
    }) as never,
  });
  const out = await coder({ system: 'sys', user: 'build', chain: ['gemini-3.8-flash'], maxTokens: 4000, timeoutMs: 10_000 });
  assert.ok(out.text.includes('SNAPSHOT TRUNCATED'), 'per-file-only truncation must be visible');
  assert.ok(out.text.includes('1 file(s)'), 'note must name the skipped file count');
  assert.ok(out.text.includes('1000001 bytes'), 'note must name the skipped bytes');
  const parsed = parseCoderOutput(out.text, ['big.txt', 'small.txt']);
  assert.strictEqual(parsed.size, 1, 'only the small file must parse out');
  assert.ok((parsed.get('small.txt') ?? '').includes('hello'));
});

// ---------------------------------------------------------------------------
// L5 — fetchJson streams with a running byte cap (no Content-Length)
// ---------------------------------------------------------------------------
console.log('L5. fetchJson streaming cap:');

function countingStream(totalBytes: number, chunkBytes: number, counter: { reads: number }): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) { controller.close(); return; }
      const n = Math.min(chunkBytes, totalBytes - sent);
      sent += n;
      counter.reads += 1;
      controller.enqueue(new Uint8Array(n).fill(97));
    },
  });
}

await check('chunked 3 MB body over the 2 MB cap throws after ~2 MB, not after buffering all 3 MB', async () => {
  const counter = { reads: 0 };
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    headers: new Headers({}),
    body: countingStream(3_000_000, 65536, counter),
  })) as unknown as typeof fetch;
  try {
    await assert.rejects(fetchJson('https://provider-a.example/search?format=json', 5000), /provider response too large/);
    assert.ok(counter.reads < 40, `reader must be cancelled near the cap (reads: ${String(counter.reads)}, full body would be 46)`);
    assert.ok(counter.reads >= 30, `cap must actually be enforced by bytes read (reads: ${String(counter.reads)})`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

await check('small chunked body parses normally', async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ results: [] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })) as unknown as typeof fetch;
  try {
    const body = await fetchJson('https://provider-b.example/search?format=json', 5000);
    assert.deepStrictEqual(body, { results: [] });
  } finally {
    globalThis.fetch = origFetch;
  }
});

await check('Content-Length over the cap still throws before reading the body', async () => {
  const counter = { reads: 0 };
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-length': '5000000' }),
    body: countingStream(100, 100, counter),
  })) as unknown as typeof fetch;
  try {
    await assert.rejects(fetchJson('https://provider-c.example/search?format=json', 5000), /provider response too large \(5000000 bytes\)/);
    // The (5000000 bytes) message proves the Content-Length pre-check
    // threw. The stream eagerly pre-fills ONE chunk on construction
    // (ReadableStream pull runs once with no reader attached — verified
    // standalone), so <= 1 pull is "never read by fetchJson"; a real
    // read would pull again to refill (>= 2).
    assert.ok(counter.reads <= 1, `pre-check must fire before any body read (pulls: ${String(counter.reads)})`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// L6 — docsCreate deletes the just-created empty Doc on insert failure
// ---------------------------------------------------------------------------
console.log('L6. docsCreate orphan cleanup:');

await check('insert failure deletes the created doc and rethrows the insert error', async () => {
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client';
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-secret';
  process.env.GOOGLE_OAUTH_REFRESH_TOKEN = 'test-refresh';
  const calls: Array<{ method: string; url: string }> = [];
  globalThis.fetch = (async (url: unknown, init?: { method?: string }) => {
    const u = String(url);
    calls.push({ method: (init?.method || 'GET').toUpperCase(), url: u });
    const text = async (): Promise<string> => {
      if (u === 'https://oauth2.googleapis.com/token') return JSON.stringify({ access_token: 'tok-test', expires_in: 3600 });
      if (u === 'https://docs.googleapis.com/v1/documents') return JSON.stringify({ documentId: 'doc-123' });
      return JSON.stringify({});
    };
    if (u.includes(':batchUpdate')) {
      return { ok: false, status: 500, json: async () => ({}), text: async () => 'internal error' } as unknown as Response;
    }
    return { ok: true, status: 200, json: async () => JSON.parse(await text()), text } as unknown as Response;
  }) as unknown as typeof fetch;
  try {
    await assert.rejects(docsCreate('My Doc', 'hello'), /Google API error \(HTTP 500\)/);
    const del = calls.find((c) => c.method === 'DELETE');
    assert.ok(del, 'a DELETE must have been issued for the orphaned doc');
    assert.strictEqual(del.url, 'https://www.googleapis.com/drive/v3/files/doc-123');
  } finally {
    globalThis.fetch = origFetch;
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    delete process.env.GOOGLE_OAUTH_REFRESH_TOKEN;
  }
});

// ---------------------------------------------------------------------------
// L7 — resolveBrowserWork never guesses a <name>.com domain
// ---------------------------------------------------------------------------
console.log('L7. resolveBrowserWork domain guess:');

await check('search mentions the name but returns no homepage -> search page, never a guessed .com', async () => {
  process.env.BROWSER_WORKER_URL = 'https://worker.example';
  process.env.BROWSER_WORKER_KEY = 'test-key';
  let searched = false;
  globalThis.fetch = (async (url: unknown) => {
    if (String(url).includes('/api/search')) searched = true;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        results: [
          { title: 'Zqxford official blog', url: 'https://zqxford.blog/about', snippet: 'Zqxford is a new social app. Visit Zqxford for more.' },
        ],
      }),
    };
  }) as unknown as typeof fetch;
  try {
    const res = await resolveBrowserWork('open the browser Zqxford');
    assert.ok(searched, 'the worker search must actually have run — otherwise this check cannot tell guess from search-page');
    assert.ok(res, 'must resolve');
    assert.strictEqual(res.resolvedVia, 'search-page');
    assert.strictEqual(res.url, 'https://html.duckduckgo.com/html/?q=Zqxford');
    assert.ok(!res.url.startsWith('https://zqxford.com'), 'must not guess the .com domain');
  } finally {
    globalThis.fetch = origFetch;
    delete process.env.BROWSER_WORKER_URL;
    delete process.env.BROWSER_WORKER_KEY;
  }
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
