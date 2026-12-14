// Pass4 H1+H2 regression tests.
// Run: npx tsx server/agent/__tests__/test-pass4-h1-h2.ts
//
// H1: browse_task / browse_job / browse_vision(screenshot) create
// worker browser contexts where the GLOBAL google/site cookie
// stores apply — a non-owner (or no-pairing) turn must be refused
// while a store is occupied, exactly like a live start (C07-H1).
// The owner pairing still browses; browse_vision's direct page-text
// path (no cookies) stays open to everyone.
//
// H2: Railway list_variables etc. return names-only unless the
// user's own message explicitly asked for the values, and ALL MCP
// results (not just GitHub) are key-material scrubbed in tools.ts.
//
// No live services: global fetch is stubbed for the worker, the MCP
// manager is an in-process fake, all values below are fake fixtures.
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

process.env.BROWSER_WORKER_URL = 'http://worker.test';
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests';
process.env.BROWSER_WORKER_URL2 = '';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pass4-h1h2-'));

const { executeNexusTool } = await import('../nexusTools.ts');
const {
  claimCookieStoreOwner,
  releaseCookieStoreOwner,
  setCookieStoreOwnersFileForTests,
} = await import('../browserWorker.ts');
const { registerPairing, setPairingRegistryFileForTests } = await import('../pairingRegistry.ts');
const { setBrowseJobsFileForTests, resetBrowseJobsForTests } = await import('../browseJobRegistry.ts');
const {
  isRailwayVariableValuesExplicitlyRequested,
  redactRailwayVariableValues,
} = await import('../../mcp/servers/railway.ts');
const { executeMcpTool, resetMcpCallRateLimitsForTests } = await import('../../mcp/tools.ts');
import type { McpToolsDeps } from '../../mcp/tools.ts';

setPairingRegistryFileForTests(path.join(tmp, 'pairings.json'));
registerPairing('owner-pairing-h1'); // first registered = owner
setCookieStoreOwnersFileForTests(path.join(tmp, 'cookie-owners.json'));
setBrowseJobsFileForTests(path.join(tmp, 'browse-jobs.json'));
resetBrowseJobsForTests();

// ---------------------------------------------------------------------------
// Fetch stub — worker browse/job/screenshot + one public page
// ---------------------------------------------------------------------------
const workerCalls: string[] = [];
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
globalThis.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  if (url.startsWith('http://worker.test/')) {
    workerCalls.push(`${method} ${url}`);
    if (url.endsWith('/api/browse')) return Promise.resolve(json({ result: 'browse result text' }));
    if (url.endsWith('/api/job') && method === 'POST') return Promise.resolve(json({ jobId: 'job-h1' }));
    if (/\/api\/job\/[^/]+$/.test(url)) return Promise.resolve(json({ jobId: 'job-h1', status: 'done', result: 'job result text' }));
    if (url.endsWith('/api/screenshot')) {
      // Oversize shot: browse_vision reports too-large and falls back
      // to page text BEFORE any vision LLM call — proving the gate
      // let the owner through to the worker without needing an LLM.
      return Promise.resolve(json({ jpegBase64: 'A'.repeat(200_000) }));
    }
    return Promise.resolve(json({ ok: false, error: 'not found' }, 404));
  }
  if (url === 'https://example.com/page') {
    return Promise.resolve(new Response(
      '<html><body><h1>About us</h1><p>We sell tea and biscuits.</p></body></html>',
      { status: 200, headers: { 'Content-Type': 'text/html' } },
    ));
  }
  return Promise.resolve(json({ ok: false, error: 'unexpected fetch' }, 404));
};

const VISITOR = { pairingId: 'visitor-pairing-h1' };
const OWNER = { pairingId: 'owner-pairing-h1' };
const VISION_ARGS = { url: 'https://example.com/page', question: 'What colour is the banner image?' };

// ---- H1: store occupied -> non-owner refused before any worker call ----
claimCookieStoreOwner('google', 'legacy');
try {
  await check('H1: visitor browse_task refused while store occupied, no worker call', async () => {
    workerCalls.length = 0;
    const res = await executeNexusTool('browse_task', { task: 'open example.com', url: 'https://example.com/page' }, VISITOR);
    assert.ok(String(res.error ?? '').includes('owner-only'), JSON.stringify(res));
    assert.deepStrictEqual(workerCalls, []);
  });
  await check('H1: no-pairing browse_task refused (null is not the legacy owner)', async () => {
    workerCalls.length = 0;
    const res = await executeNexusTool('browse_task', { task: 'open example.com', url: 'https://example.com/page' }, { pairingId: null });
    assert.ok(String(res.error ?? '').includes('owner-only'), JSON.stringify(res));
    assert.deepStrictEqual(workerCalls, []);
  });
  await check('H1: visitor browse_job refused while store occupied, no worker call', async () => {
    workerCalls.length = 0;
    const res = await executeNexusTool('browse_job', { url: 'https://example.com/page', type: 'read' }, VISITOR);
    assert.ok(String(res.error ?? '').includes('owner-only'), JSON.stringify(res));
    assert.deepStrictEqual(workerCalls, []);
  });
  await check('H1: visitor browse_vision gets page text, never a screenshot', async () => {
    workerCalls.length = 0;
    const res = await executeNexusTool('browse_vision', VISION_ARGS, VISITOR);
    assert.ok(!res.error, JSON.stringify(res));
    assert.ok(String(res.message ?? '').includes('owner-only'), String(res.message));
    assert.ok(String(res.message ?? '').includes('tea and biscuits'), String(res.message));
    assert.deepStrictEqual(workerCalls, []);
  });
  await check('H1: owner browse_task/job/vision still reach the worker', async () => {
    workerCalls.length = 0;
    const task = await executeNexusTool('browse_task', { task: 'open example.com', url: 'https://example.com/page' }, OWNER);
    assert.ok(!task.error && String(task.message).includes('browse result'), JSON.stringify(task));
    const job = await executeNexusTool('browse_job', { url: 'https://example.com/page', type: 'read' }, OWNER);
    assert.ok(!job.error && String(job.message).includes('job result'), JSON.stringify(job));
    const vision = await executeNexusTool('browse_vision', VISION_ARGS, OWNER);
    assert.ok(!vision.error && String(vision.message).includes('too large'), JSON.stringify(vision));
    assert.ok(workerCalls.some((c) => c.endsWith('/api/browse')), workerCalls.join(','));
    assert.ok(workerCalls.some((c) => c.endsWith('/api/screenshot')), workerCalls.join(','));
  });
} finally {
  releaseCookieStoreOwner('google');
}

// ---- H1: store empty (status probe 404s) -> visitor may browse ----
await check('H1: visitor browse_task allowed when no store is occupied', async () => {
  workerCalls.length = 0;
  const res = await executeNexusTool('browse_task', { task: 'open example.com', url: 'https://example.com/page' }, VISITOR);
  assert.ok(!res.error && String(res.message).includes('browse result'), JSON.stringify(res));
});

// ---- H2: explicit-ask matcher ----
await check('H2: explicit values ask arms, plain list/negation does not', () => {
  assert.strictEqual(isRailwayVariableValuesExplicitlyRequested('show me the variable values'), true);
  assert.strictEqual(isRailwayVariableValuesExplicitlyRequested('what is the value of DATABASE_URL?'), true);
  assert.strictEqual(isRailwayVariableValuesExplicitlyRequested('ভ্যারিয়েবলগুলো মানসহ দেখাও'), true);
  assert.strictEqual(isRailwayVariableValuesExplicitlyRequested('list the railway variables'), false);
  assert.strictEqual(isRailwayVariableValuesExplicitlyRequested('show the variables'), false);
  assert.strictEqual(isRailwayVariableValuesExplicitlyRequested("don't show the values, just the names"), false);
  assert.strictEqual(isRailwayVariableValuesExplicitlyRequested('মান দেখিও না, শুধু নামগুলো দাও'), false);
  assert.strictEqual(isRailwayVariableValuesExplicitlyRequested(''), false);
  assert.strictEqual(isRailwayVariableValuesExplicitlyRequested(null), false);
});

// ---- H2: pure redaction shapes ----
await check('H2: list_variables text + structured reduced to names-only', () => {
  const text = 'DATABASE_URL=postgres://fakeuser:fakepass@db.example.test/app\nPORT=3000\nMY_CUSTOM_FLAG=plain-fake-value';
  const structured = {
    variables: [
      { name: 'DATABASE_URL', value: 'postgres://fakeuser:fakepass@db.example.test/app' },
      { name: 'PORT', value: '3000' },
    ],
    DATABASE_URL: 'postgres://fakeuser:fakepass@db.example.test/app',
  };
  const out = redactRailwayVariableValues('list_variables', text, structured);
  assert.ok(!out.text.includes('fakepass') && !out.text.includes('plain-fake-value'), out.text);
  assert.ok(out.text.includes('DATABASE_URL=[redacted]'), out.text);
  assert.ok(out.text.includes('PORT=[redacted]'), out.text);
  const s = JSON.stringify(out.structuredContent);
  assert.ok(!s.includes('fakepass') && s.includes('DATABASE_URL') && s.includes('[redacted]'), s);
});
await check('H2: JSON text and get_service_config variables map redacted, config kept', () => {
  const jsonText = JSON.stringify({ DATABASE_URL: 'postgres://u:fakepass2@h/db', NODE_ENV: 'production' });
  const out = redactRailwayVariableValues('list_variables', jsonText, undefined);
  assert.ok(!out.text.includes('fakepass2') && out.text.includes('DATABASE_URL'), out.text);
  const cfg = redactRailwayVariableValues(
    'get_service_config',
    'buildCommand: npm run build\nDATABASE_URL=postgres://u:fakepass3@h/db',
    { buildCommand: 'npm run build', variables: { API_SECRET: 'fake-secret-value' } },
  );
  assert.ok(cfg.text.includes('npm run build'), cfg.text);
  assert.ok(!cfg.text.includes('fakepass3'), cfg.text);
  const s = JSON.stringify(cfg.structuredContent);
  assert.ok(s.includes('npm run build') && !s.includes('fake-secret-value') && s.includes('API_SECRET'), s);
});

// ---- H2: executeMcpTool wiring (fake manager) ----
const FAKE_KEY = 'sk-fakefakefakefake1234';
let fakeResult: { ok: boolean; text?: string; structuredContent?: unknown; error?: string } = { ok: true, text: '' };
const fakeManager = {
  getDef: () => undefined,
  listTools: async () => [
    { name: 'list_variables', description: 'List variables.' },
    { name: 'execute_sql', description: 'Run SQL.' },
  ],
  callTool: async () => fakeResult,
} as unknown as McpToolsDeps['manager'];
const mcpDeps: McpToolsDeps = {
  manager: fakeManager,
  enabledForUser: async () => true,
  resolveIdentity: async () => ({
    uid: 'owner-uid-h2', email: 'owner@example.test', role: 'admin' as const, verifiedAtMs: Date.now(),
  }),
  isOwnerPairingFn: () => true,
};
const MCP_CTX = { googleSub: 'owner-uid-h2', pairingId: 'c3'.repeat(16) };

await check('H2: railway list_variables names-only by default via executeMcpTool', async () => {
  resetMcpCallRateLimitsForTests();
  fakeResult = {
    ok: true,
    text: `DATABASE_URL=postgres://u:fakepass4@h/db\nOPENAI_KEY=${FAKE_KEY}`,
    structuredContent: { variables: { DATABASE_URL: 'postgres://u:fakepass4@h/db' } },
  };
  const res = await executeMcpTool('mcp_railway_list_variables', {}, { ...MCP_CTX, userMessage: 'list the railway variables' }, mcpDeps);
  const all = JSON.stringify(res);
  assert.ok(!all.includes('fakepass4') && !all.includes(FAKE_KEY), all);
  assert.ok(all.includes('DATABASE_URL'), all);
});
await check('H2: explicit ask shows plain values, key-shaped still scrubbed', async () => {
  resetMcpCallRateLimitsForTests();
  fakeResult = { ok: true, text: `MY_FLAG=plain-fake-value\nOPENAI_KEY=${FAKE_KEY}` };
  const res = await executeMcpTool('mcp_railway_list_variables', {}, { ...MCP_CTX, userMessage: 'show me the variable values' }, mcpDeps);
  const all = JSON.stringify(res);
  assert.ok(all.includes('plain-fake-value'), all);
  assert.ok(!all.includes(FAKE_KEY), all);
});
await check('H2: non-GitHub MCP results scrubbed (supabase text + structured + error)', async () => {
  resetMcpCallRateLimitsForTests();
  fakeResult = {
    ok: true,
    text: `row contains ${FAKE_KEY}`,
    structuredContent: { rows: [{ note: `key is ${FAKE_KEY}` }] },
  };
  const res = await executeMcpTool('mcp_supabase_execute_sql', { query: 'select 1' }, MCP_CTX, {
    ...mcpDeps,
    supabaseWriteEnabled: async () => true,
  });
  assert.ok(!JSON.stringify(res).includes(FAKE_KEY), JSON.stringify(res));
  fakeResult = { ok: false, error: `upstream failed with ${FAKE_KEY}` };
  const err = await executeMcpTool('mcp_supabase_execute_sql', { query: 'select 1' }, MCP_CTX, {
    ...mcpDeps,
    supabaseWriteEnabled: async () => true,
  });
  assert.ok(!JSON.stringify(err).includes(FAKE_KEY), JSON.stringify(err));
});
await check('H2: railway variable error text names-only too', async () => {
  resetMcpCallRateLimitsForTests();
  fakeResult = { ok: false, error: 'failed reading DATABASE_URL=postgres://u:fakepass5@h/db' };
  const res = await executeMcpTool('mcp_railway_list_variables', {}, { ...MCP_CTX, userMessage: 'list variables' }, mcpDeps);
  assert.ok(!JSON.stringify(res).includes('fakepass5'), JSON.stringify(res));
});

setCookieStoreOwnersFileForTests(null);
setPairingRegistryFileForTests(null);

if (failures.length > 0) {
  console.error(`test-pass4-h1-h2: ${String(failures.length)}/${String(checks)} FAILED`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-pass4-h1-h2: ${String(checks)}/${String(checks)} passed`);
