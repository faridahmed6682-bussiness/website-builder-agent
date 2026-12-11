// Slice A (Antigravity server client) proof — stubs ONLY, no real API keys,
// no network. Run: npx tsx scripts/antigravity-proof.mts
// Proves:
//  1. create is called with agent antigravity-preview-09-2026, model
//     gemini-4-hydrogen (never Carbon/Neon), max_total_tokens set from the
//     budget guard, environment "remote", background true, and the 5-min
//     create timeout.
//  2. The poll loop reaches completed and returns outputText + usage +
//     the files extracted from the snapshot tar.
//  3. An "incomplete" status surfaces as incomplete (not success).
//  4. A "failed" status throws with the agent's message.
//  5. A timeout cancels the interaction and then throws.
//  6. cancel/delete helpers are best-effort: a failing cleanup returns
//     false and never throws.
//  7. The module never loads the real SDK at import time (only a type-only
//     import) — the hermetic tests run with zero network and zero keys.
import assert from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// --- Isolation (R2-P3-S29 pattern, same as visual-qa-proof) ----------------
// Server modules pin data/ (keyState, modelChain, usage, chats, ...),
// projects/ and .secrets.json from process.cwd() at import time. Running
// from the repo root made this proof read AND write the checkout's
// accumulated runtime state: prior suite runs share fake keys, so
// data/key-state.json can accumulate counters at a provider's daily
// budget and gate this proof's keys out (the visual-qa / reviewer-gate
// poisoning). Chdir to a fresh tmp dir BEFORE importing any server
// module (and before computing any cwd-relative backup path) so every
// state file starts empty and lands in tmp, never in the repo.
// data/ and projects/ are deliberately NOT linked in — they are the
// state being isolated from.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


const execFileAsync = promisify(execFile);

const {
  ANTIGRAVITY_AGENT_ID,
  ANTIGRAVITY_MODEL,
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_POLL_MS,
  DEFAULT_TIMEOUT_MS,
  startAntigravityTask,
  cancelAntigravityTask,
  deleteAntigravityEnvironment,
} = await import('../server/agent/antigravity.ts');
import type {
  AntigravityClientLike,
  AntigravityInteractionLike,
} from '../server/agent/antigravity.ts';

const FAKE_KEY = 'fake-test-key-not-real';

// --- Build a real tarball for the mocked snapshot download ------------------
const tarSrc = await mkdtemp(path.join(tmpdir(), 'ag-proof-src-'));
await writeFile(path.join(tarSrc, 'index.html'), '<h1>hello</h1>');
await mkdir(path.join(tarSrc, 'src'));
await writeFile(path.join(tarSrc, 'src', 'app.js'), 'console.log(1);\n');
const tarPath = path.join(await mkdtemp(path.join(tmpdir(), 'ag-proof-tar-')), 'snapshot.tar');
await execFileAsync('tar', ['-cf', tarPath, '-C', tarSrc, '.']);
const tarBuf = await readFile(tarPath);
const tarArrayBuffer = (): ArrayBuffer =>
  tarBuf.buffer.slice(tarBuf.byteOffset, tarBuf.byteOffset + tarBuf.byteLength);

// --- Mock client ------------------------------------------------------------
interface MockState {
  createCalls: Array<{ params: Record<string, unknown>; options?: { timeout?: number } }>;
  getCalls: string[];
  cancelCalls: string[];
  deleteCalls: string[];
  createResult: AntigravityInteractionLike;
  getQueue: AntigravityInteractionLike[];
  getFallback?: AntigravityInteractionLike;
  cancelThrows: boolean;
  deleteThrows: boolean;
}

function makeMock(state: MockState): AntigravityClientLike {
  const client = {
    interactions: {
      create: (params: Record<string, unknown>, options?: { timeout?: number }) => {
        state.createCalls.push({ params, options });
        return Promise.resolve(state.createResult);
      },
      get: (id: string) => {
        state.getCalls.push(id);
        const next = state.getQueue.shift() ?? state.getFallback;
        if (!next) return Promise.reject(new Error('mock get queue empty'));
        return Promise.resolve(next);
      },
      cancel: (id: string) => {
        state.cancelCalls.push(id);
        if (state.cancelThrows) return Promise.reject(new Error('mock cancel boom'));
        return Promise.resolve({ ...state.createResult, status: 'cancelled' });
      },
    },
    environments: {
      delete: (id: string) => {
        state.deleteCalls.push(id);
        if (state.deleteThrows) return Promise.reject(new Error('mock delete boom'));
        return Promise.resolve(undefined);
      },
    },
  };
  return client;
}

function newState(partial: Partial<MockState>): MockState {
  return {
    createCalls: [],
    getCalls: [],
    cancelCalls: [],
    deleteCalls: [],
    createResult: { id: 'it-1', status: 'in_progress' },
    getQueue: [],
    cancelThrows: false,
    deleteThrows: false,
    ...partial,
  };
}

// Mock fetch: returns the real tar built above; records URL + headers.
const fetchCalls: Array<{ url: string; headers?: Record<string, string> }> = [];
const fetchImpl = (url: string, init?: { headers?: Record<string, string> }) => {
  fetchCalls.push({ url, headers: init?.headers });
  return Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(tarArrayBuffer()) });
};

const completedInteraction = (id: string): AntigravityInteractionLike => ({
  id,
  status: 'completed',
  output_text: 'Built your site.',
  environment_id: 'env-123',
  usage: {
    total_tokens: 42000,
    total_input_tokens: 30000,
    total_output_tokens: 12000,
    total_cached_tokens: 5000,
  },
});

// --- 1. Create call shape: agent + Hydrogen + budget guard ------------------
const s1 = newState({
  createResult: { id: 'it-a', status: 'in_progress' },
  getQueue: [completedInteraction('it-a')],
});
const r1 = await startAntigravityTask({
  apiKey: FAKE_KEY,
  prompt: 'Build a landing page',
  budgetTokens: 5000,
  pollMs: 5,
  clientFactory: () => makeMock(s1),
  fetchImpl,
});
assert.equal(s1.createCalls.length, 1, 'one create call');
const firstCreate = s1.createCalls[0];
assert.ok(firstCreate, 'first create call recorded');
const createParams = firstCreate.params;
assert.equal(createParams.agent, 'antigravity-preview-09-2026', 'agent id pinned');
assert.equal(createParams.agent, ANTIGRAVITY_AGENT_ID, 'agent id matches export');
assert.equal(createParams.environment, 'remote', 'remote environment');
assert.equal(createParams.background, true, 'background run');
assert.equal(createParams.input, 'Build a landing page', 'input is the prompt');
const agentConfig = createParams.agent_config as Record<string, unknown>;
assert.equal(agentConfig.type, 'antigravity', 'agent_config type');
assert.equal(agentConfig.model, 'gemini-4-hydrogen', 'Hydrogen pinned');
assert.equal(agentConfig.model, ANTIGRAVITY_MODEL, 'model matches export');
assert.equal(agentConfig.max_total_tokens, '5000', 'budget guard passed through');
assert.equal(firstCreate.options?.timeout, 300000, 'create timeout 5 min');
// No generation-config params may ever be sent (they 400).
for (const banned of ['temperature', 'top_p', 'top_k', 'stop_sequences', 'max_output_tokens', 'thinking_level', 'thinking_summaries']) {
  assert.equal(banned in createParams, false, `no ${banned} in create params`);
  assert.equal(banned in agentConfig, false, `no ${banned} in agent_config`);
}
assert.equal(r1.status, 'completed', 'explicit-budget run completes');

// --- 2. Poll loop reaches completed: outputText + usage + snapshot files ----
assert.equal(DEFAULT_BUDGET_TOKENS, 100000, 'default budget 100k');
assert.equal(DEFAULT_POLL_MS, 5000, 'default poll 5s');
assert.equal(DEFAULT_TIMEOUT_MS, 600000, 'default timeout 10 min');
const s2 = newState({
  createResult: { id: 'it-b', status: 'in_progress' },
  getQueue: [
    { id: 'it-b', status: 'in_progress' },
    completedInteraction('it-b'),
  ],
});
const progress: string[] = [];
const r2 = await startAntigravityTask({
  apiKey: FAKE_KEY,
  prompt: 'Build a shop',
  pollMs: 5,
  onProgress: (p) => progress.push(p.status),
  clientFactory: () => makeMock(s2),
  fetchImpl,
});
assert.equal(r2.status, 'completed', 'completed status');
assert.equal(r2.interactionId, 'it-b', 'interaction id');
assert.equal(r2.environmentId, 'env-123', 'environment id');
assert.equal(r2.outputText, 'Built your site.', 'outputText returned');
assert.deepEqual(
  r2.usage,
  { total_tokens: 42000, total_input_tokens: 30000, total_output_tokens: 12000, total_cached_tokens: 5000 },
  'usage passthrough',
);
assert.deepEqual(
  r2.files.map((f) => f.path),
  ['index.html', 'src/app.js'],
  'snapshot tar extracted + listed',
);
assert.ok(r2.files.every((f) => f.size > 0), 'file sizes recorded');
assert.ok(r2.snapshotDir.length > 0, 'snapshotDir returned');
assert.deepEqual(progress, ['in_progress', 'completed'], 'onProgress saw both polls');
assert.equal(s2.getCalls.length, 2, 'polled until terminal');
const snapCall = fetchCalls.find((c) => c.url.includes('environment-env-123'));
assert.ok(snapCall, 'snapshot downloaded for the environment');
assert.match(snapCall.url, /\/v1beta\/files\/environment-env-123:download\?alt=media$/, 'snapshot URL shape');
assert.equal(snapCall.headers?.['x-goog-api-key'], FAKE_KEY, 'snapshot auth header sent');
assert.deepEqual(s2.deleteCalls, ['env-123'], 'environment deleted after snapshot');
await rm(r2.snapshotDir, { recursive: true, force: true });

// --- 3. "incomplete" is honest, never a silent success -----------------------
const s3 = newState({
  createResult: { id: 'it-c', status: 'in_progress' },
  getQueue: [
    { id: 'it-c', status: 'in_progress' },
    { id: 'it-c', status: 'incomplete', output_text: 'Ran out of budget.', environment_id: 'env-9', usage: { total_tokens: 100000, total_input_tokens: 90000, total_output_tokens: 10000, total_cached_tokens: 0 } },
  ],
});
const r3 = await startAntigravityTask({
  apiKey: FAKE_KEY,
  prompt: 'Build something huge',
  pollMs: 5,
  clientFactory: () => makeMock(s3),
  fetchImpl,
});
assert.equal(r3.status, 'incomplete', 'incomplete surfaces as incomplete');
assert.notEqual(r3.status, 'completed', 'incomplete is NOT reported as success');
assert.equal(r3.outputText, 'Ran out of budget.', 'partial output kept');
assert.equal(r3.usage.total_tokens, 100000, 'budget usage reported');
await rm(r3.snapshotDir, { recursive: true, force: true });

// --- 4. "failed" throws with the agent's message -----------------------------
const s4 = newState({
  createResult: { id: 'it-d', status: 'in_progress' },
  getQueue: [
    { id: 'it-d', status: 'failed', environment_id: 'env-4', errors: [{ message: 'agent exploded: sandbox OOM' }] },
  ],
});
await assert.rejects(
  () =>
    startAntigravityTask({
      apiKey: FAKE_KEY,
      prompt: 'Doomed task',
      pollMs: 5,
      clientFactory: () => makeMock(s4),
      fetchImpl,
    }),
  /agent exploded: sandbox OOM/,
  'failed throws the agent message',
);
assert.deepEqual(s4.deleteCalls, ['env-4'], 'environment still cleaned up on failure');

// --- 5. Timeout cancels the interaction, then throws -------------------------
const s5 = newState({
  createResult: { id: 'it-e', status: 'in_progress' },
  getFallback: { id: 'it-e', status: 'in_progress' },
});
await assert.rejects(
  () =>
    startAntigravityTask({
      apiKey: FAKE_KEY,
      prompt: 'Never finishes',
      timeoutMs: 150,
      pollMs: 10,
      clientFactory: () => makeMock(s5),
      fetchImpl,
    }),
  /timed out after 150ms/,
  'timeout throws',
);
assert.deepEqual(s5.cancelCalls, ['it-e'], 'timeout cancelled the interaction');

// --- 6. Cleanup helpers are best-effort --------------------------------------
const s6 = newState({ cancelThrows: true, deleteThrows: true });
assert.equal(
  await cancelAntigravityTask({ apiKey: FAKE_KEY, interactionId: 'it-x', clientFactory: () => makeMock(s6) }),
  false,
  'failing cancel returns false',
);
assert.equal(
  await deleteAntigravityEnvironment({ apiKey: FAKE_KEY, environmentId: 'env-x', clientFactory: () => makeMock(s6) }),
  false,
  'failing delete returns false',
);
assert.equal(
  await deleteAntigravityEnvironment({ apiKey: FAKE_KEY, environmentId: null, clientFactory: () => makeMock(s6) }),
  true,
  'null environment id is a no-op success',
);

// --- 7. Hermetic: the SDK is never loaded at module import time --------
// (a) Static imports, single- or multi-line: [^;]*? confines each match
// to one statement even when the `from '@google/genai'` lands on a
// later line (the old line-by-line check only saw `import ...` lines).
// R2-P3-S28-L2: a semicolon CAN appear inside a comment in the
// statement (`import /* ; */ { X } from '@google/genai'`), so comment
// segments are consumed as units the [^;] run may cross. The specifier
// may carry a subpath (`@google/genai/...`): a value import from a
// subpath loads the SDK just as surely as the bare one, so it is caught
// here and held to the same type-only rule. Only type-only is allowed.
// The ^ anchor keeps prose/comments mentioning the SDK out of the
// match. R2-P2-S28-L2: `import{...}from'...'` (no whitespace) and
// side-effect `import'...'` match too. A re-export (`export { X } from
// '@google/genai'`, `export * from ...`, comments between any tokens)
// loads the SDK at module import time exactly like a value import, so
// it is held to the same type-only rule.
const COMMENT_SEG = String.raw`(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$))`;
const WS_OR_COMMENT = String.raw`(?:\s|${COMMENT_SEG})`;
const staticSdkImportRe = () =>
  new RegExp(
    String.raw`^import(?:${WS_OR_COMMENT}*['"]@google\/genai(?:\/[^'"]*)?['"]|[\s{*\/](?:${COMMENT_SEG}|[^;])*?['"]@google\/genai(?:\/[^'"]*)?['"])`,
    'gm',
  );
const sdkReExportRe = () =>
  new RegExp(
    String.raw`^export${WS_OR_COMMENT}*(?:type${WS_OR_COMMENT}+)?(?:\*|\{[^}]*\})${WS_OR_COMMENT}*(?:as${WS_OR_COMMENT}+\w+${WS_OR_COMMENT}*)?from${WS_OR_COMMENT}*['"]@google\/genai(?:\/[^'"]*)?['"]`,
    'gm',
  );
// Dynamic imports: EVERY import( in the module counts, not only ones
// whose specifier text mentions genai (R2-P3-S28-L2: a variable
// specifier and a nested call before the specifier were uncounted).
// The single allowed lazy load must be the literal-specifier form; a
// template-literal, concatenated, or variable specifier fails the
// literal count even though it loads the same SDK.
const anyDynamicImportRe = () =>
  new RegExp(String.raw`\bimport${WS_OR_COMMENT}*\(`, 'g');
const literalSdkDynamicImportRe = () =>
  new RegExp(String.raw`\bimport${WS_OR_COMMENT}*\(\s*['"]@google\/genai['"]\s*\)`, 'g');
const moduleSrc = await readFile(
  new URL('../server/agent/antigravity.ts', import.meta.url),
  'utf-8',
);
const staticSdkImports = [...moduleSrc.matchAll(staticSdkImportRe())];
assert.ok(staticSdkImports.length >= 1, 'expected the type-only SDK import to exist');
for (const m of staticSdkImports) {
  assert.match(m[0], new RegExp(String.raw`^import${WS_OR_COMMENT}+type\b`), `only a type-only SDK import allowed, found: ${m[0].trim().slice(0, 120)}`);
}
for (const m of moduleSrc.matchAll(sdkReExportRe())) {
  assert.match(m[0], new RegExp(String.raw`^export${WS_OR_COMMENT}+type\b`), `only a type-only SDK re-export allowed, found: ${m[0].trim().slice(0, 120)}`);
}
// (b) Dynamic import(): the lazy load inside the default client factory
// is the documented exception — the SDK loads at first real use, never
// at module import time. Exactly one, inside that factory's body.
const dynamicImports = [...moduleSrc.matchAll(anyDynamicImportRe())];
assert.equal(dynamicImports.length, 1, `expected exactly one dynamic import in the module, got ${String(dynamicImports.length)}`);
const dynamicSdkImports = [...moduleSrc.matchAll(literalSdkDynamicImportRe())];
assert.equal(dynamicSdkImports.length, 1, `expected exactly one lazy dynamic SDK import with a literal specifier, got ${String(dynamicSdkImports.length)}`);
const factoryAt = moduleSrc.indexOf('export async function defaultAntigravityClientFactory');
assert.ok(factoryAt >= 0, 'expected the default client factory');
const factoryEnd = moduleSrc.indexOf('\n}\n', factoryAt);
assert.ok(factoryEnd >= 0, 'expected the factory body to close');
const dynamicAt = dynamicSdkImports[0].index ?? -1;
assert.ok(dynamicAt > factoryAt && dynamicAt < factoryEnd,
  'the dynamic SDK import must live inside defaultAntigravityClientFactory (lazy), never at module top level');
// (c) Pin the patterns themselves (R2-P2-S28-L2): each of these forms
// slipped the previous regexes, so a refactor could have reintroduced
// an import-time SDK load with the proof still green.
assert.equal([..."import{GoogleGenAI}from'@google/genai';".matchAll(staticSdkImportRe())].length, 1,
  'no-space static SDK import must match');
assert.equal([..."import'@google/genai';".matchAll(staticSdkImportRe())].length, 1,
  'side-effect SDK import must match');
assert.equal([..."export { GoogleGenAI } from '@google/genai';".matchAll(sdkReExportRe())].length, 1,
  'SDK re-export must match');
assert.equal([..."export*from'@google/genai/sub';".matchAll(sdkReExportRe())].length, 1,
  'SDK star re-export must match');
assert.equal([...'const m = await import(`@google/genai`);'.matchAll(anyDynamicImportRe())].length, 1,
  'template-literal dynamic import must count');
assert.equal([...'const m = await import(`@google/genai`);'.matchAll(literalSdkDynamicImportRe())].length, 0,
  'template-literal specifier is not the allowed literal form');
assert.equal([..."const m = await import('@google/' + 'genai');".matchAll(anyDynamicImportRe())].length, 1,
  'concatenated dynamic import must count');
assert.equal([..."const m = await import('@google/' + 'genai');".matchAll(literalSdkDynamicImportRe())].length, 0,
  'concatenated specifier is not the allowed literal form');
// R2-P3-S28-L2 pins: comment-semicolon static import, comment inside a
// re-export, variable specifier, nested call before the specifier.
assert.equal([..."import /* ; */ { GoogleGenAI } from '@google/genai';".matchAll(staticSdkImportRe())].length, 1,
  'comment-semicolon static SDK import must match');
assert.equal([..."import // ;\n{ GoogleGenAI } from '@google/genai';".matchAll(staticSdkImportRe())].length, 1,
  'line-comment static SDK import must match');
assert.equal([..."export { GoogleGenAI } /* x */ from '@google/genai';".matchAll(sdkReExportRe())].length, 1,
  'comment-inside re-export must match');
assert.equal([..."const s = '@google/genai'; await import(s);".matchAll(anyDynamicImportRe())].length, 1,
  'variable-specifier dynamic import must count');
assert.equal([..."const s = '@google/genai'; await import(s);".matchAll(literalSdkDynamicImportRe())].length, 0,
  'variable specifier is not the allowed literal form');
assert.equal([..."await import(foo(), '@google/genai');".matchAll(anyDynamicImportRe())].length, 1,
  'nested-call dynamic import must count');
assert.equal([..."await import(foo(), '@google/genai');".matchAll(literalSdkDynamicImportRe())].length, 0,
  'nested-call specifier is not the allowed literal form');
assert.equal([..."const m = await import('@google/genai');".matchAll(literalSdkDynamicImportRe())].length, 1,
  'literal dynamic SDK import still matches (the allowed form)');
assert.equal([..."import type { GoogleGenAI } from '@google/genai';".matchAll(staticSdkImportRe())].length, 1,
  'type-only SDK import still matches (and is allowed by the type check above)');

// --- 8. M3 (audit slice 20): snapshot downloads through a streaming body
// (real fetch) — the tar is written chunk-by-chunk with the cap enforced
// while streaming, and the extracted files are identical to the buffered
// path (group 2). ---
const s8 = newState({
  createResult: { id: 'it-h', status: 'in_progress' },
  getQueue: [completedInteraction('it-h')],
});
const streamFetchImpl = (_url: string, _init?: { headers?: Record<string, string>; signal?: AbortSignal }) => {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < tarBuf.length; i += 8192) {
    chunks.push(new Uint8Array(tarBuf.subarray(i, Math.min(i + 8192, tarBuf.length))));
  }
  return Promise.resolve({
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(tarArrayBuffer()),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        controller.close();
      },
    }),
  });
};
const r8 = await startAntigravityTask({
  apiKey: FAKE_KEY,
  prompt: 'Build a shop (streamed snapshot)',
  pollMs: 5,
  clientFactory: () => makeMock(s8),
  fetchImpl: streamFetchImpl,
});
assert.equal(r8.status, 'completed', 'streamed snapshot run completes');
assert.deepEqual(
  r8.files.map((f) => f.path),
  ['index.html', 'src/app.js'],
  'streamed snapshot tar extracted + listed, same as buffered path',
);
assert.deepEqual(s8.deleteCalls, ['env-123'], 'environment deleted after streamed snapshot');
await rm(r8.snapshotDir, { recursive: true, force: true });

console.log('antigravity-proof: all checks passed (8 groups, mocked client + mocked fetch — no live API call, no real key).');
