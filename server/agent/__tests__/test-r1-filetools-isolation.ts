// Round-1 final audit, file-tools cluster F1 (2026-12-02): server
// file-tool isolation criticals.
//
// Every check below is a NEGATIVE CONTROL: pairing B must NOT reach
// pairing A's chat, memory, jobs or token files through the file tools
// — each assertion FAILS on the old behaviour (no ownership check,
// deny-list missing every data/ store, grep/glob unfiltered, bash and
// sandbox unrestricted) and passes only with the fix.
//
//   C-1  file-read / model view_file: ownership check + deny-list covers
//        every data/ store except the caller's own.
//   C-2  grep / glob: same secret + ownership filter (grep must never
//        return a planted key value from a secret file; glob must never
//        list another pairing's token file).
//   C-3  bash / sandbox: owner-only (recorded owner pairing, R3 S01
//        C-1 — the old "no pairing cookie" test let any paired caller
//        become the owner by dropping the cookie); a second pairing
//        gets an honest refusal, never a shell.
//   H-2  file-write/edit/delete/move: project ownership + directory
//        delete/move confined to projects/.
//
// Run: npx tsx server/agent/__tests__/test-r1-filetools-isolation.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: all state lives in a temp cwd's data/ dir
// (chdir BEFORE importing — the agent modules resolve data paths at
// load), keys are fake values, Firestore is absent.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);

// A key value that exists ONLY in .secrets.json — no grep (HTTP or
// model) may ever return it. A second marker lives in an allowed
// project file, so the positive controls prove grep still works.
const SECRET_ONLY_KEY = 'r1-secret-only-KEY-111';
const SHARED_MARKER = 'r1-shared-marker-222';

process.env.SERVER_AUTH_TOKEN = 'test-server-auth-token-for-r1-filetools';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = 'test-gemini-key-for-r1-filetools';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r1-filetools-'));
process.chdir(TMP_DIR);

// Claim the sessions FIRST — like production, where the chat route
// claims a session on first use before any file exists for it. (A
// claim after the files exist is a no-op by design: sessions with
// stored data but no record belong to the legacy owner.)
const { claimSession, setSessionOwnersFileForTests } = await import('../sessionOwnership.ts');
setSessionOwnersFileForTests(path.join(TMP_DIR, 'data', 'session-owners.json'));
claimSession('session_a', PAIRING_A);
claimSession('session_b', PAIRING_B);

// --- Seed: two pairings' chats + projects, one legacy chat/project. ---
async function seedChat(id: string): Promise<void> {
  await fs.mkdir(path.join(TMP_DIR, 'data', 'chats'), { recursive: true });
  await fs.writeFile(
    path.join(TMP_DIR, 'data', 'chats', `${id}.json`),
    JSON.stringify({ id, title: `${id} shop`, createdAt: 1000, updatedAt: 2000, messages: [{ role: 'user', content: `hello from ${id}` }] }),
    'utf-8',
  );
  await fs.writeFile(
    path.join(TMP_DIR, 'data', 'chats', `${id}.memory.json`),
    JSON.stringify({ id, facts: [`fact of ${id}`] }),
    'utf-8',
  );
  await fs.mkdir(path.join(TMP_DIR, 'projects', id), { recursive: true });
  await fs.writeFile(path.join(TMP_DIR, 'projects', id, 'index.html'), `<html><body>${id}</body></html>`, 'utf-8');
}
await seedChat('session_a');
await seedChat('session_b');
await seedChat('session_legacy');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', 'notes.txt'), `marker ${SHARED_MARKER} lives here\n`, 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_a', 'data.json'), JSON.stringify({ ok: true }), 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', 'memory.md'), '# Memory\n- legacy fact one\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', `memory-${PAIRING_A}.md`), '# Memory\n- A fact one\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', `memory-${PAIRING_B}.md`), '# Memory\n- B fact one\n', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', 'jobs.json'), JSON.stringify([{ id: 'job_a', sessionId: 'session_a' }]), 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', 'agent-usage.json'), JSON.stringify([{ sessionId: 'session_a', model: 'gemini' }]), 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', `github-token-${PAIRING_A}.enc.json`), JSON.stringify({ v: 1, data: 'AAAA' }), 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', '.server-auth-token'), 'test-server-auth-token-for-r1-filetools', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', 'firebase-enc-key'), 'fake-firebase-enc-key', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', 'firebase-config.enc.json'), JSON.stringify({ v: 1 }), 'utf-8');
await fs.writeFile(path.join(TMP_DIR, '.secrets.json'), JSON.stringify([{ id: 'k1', provider: 'gemini', apiKey: SECRET_ONLY_KEY }]), 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'data', 'router-keys.json'), JSON.stringify([{ id: 'rk1', provider: 'gemini', key: SECRET_ONLY_KEY }]), 'utf-8');

const { isForbiddenToolFile, isToolPathReadableByOwner, projectSessionWriteDenied } =
  await import('../../../server.ts');
const { isOwnerRequest } = await import('../../auth.ts');
const { registerPairing } = await import('../pairingRegistry.ts');
// R3 S01 C-1: the owner is a recorded owner pairing, not "no cookie".
// Pairing A pairs first, so it claims ownership (first-pair-wins).
registerPairing(PAIRING_A);
const { executeServerTool, isSecretRelativePath } = await import('../geminiService.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

function fakeReq(pairingId: string | null): import('express').Request {
  const cookie = pairingId ? `nexus_pair_id=${pairingId}` : '';
  return { headers: { cookie } } as unknown as import('express').Request;
}

type ToolOut = Record<string, unknown> | string;
async function tool(name: string, args: Record<string, unknown>): Promise<ToolOut> {
  const out: unknown = await executeServerTool(name, args, () => {}, { sessionId: 'session_a', pairingId: PAIRING_A });
  if (typeof out === 'string') return out;
  if (!out || typeof out !== 'object') throw new Error(`${name} returned non-object`);
  return out as ToolOut;
}
function errText(r: ToolOut): string {
  return typeof r === 'object' && typeof r.error === 'string' ? r.error : '';
}

// ---------------------------------------------------------------------------
// C-1 — the deny-list covers every data/ store (not just router-keys).
// ---------------------------------------------------------------------------
const FORBIDDEN_STORES = [
  'data/session-owners.json',
  'data/jobs.json',
  'data/agent-usage.json',
  'data/firebase-config.enc.json',
  'data/firebase-enc-key',
  'data/github-oauth-states.json',
  'data/deploy-services.json',
  'data/nexus-store.json',
  'data/key-state.json',
  'data/persona.json',
  'data/router-keys.json',
  `data/github-token-${PAIRING_A}.enc.json`,
  'data/.server-auth-token',
  '.secrets.json',
];
for (const p of FORBIDDEN_STORES) {
  await check(`C-1 deny-list refuses ${p}`, () => {
    assert.strictEqual(isForbiddenToolFile(p), true, `${p} must never be read through file-read`);
  });
}
await check('C-1 deny-list still allows repo + project files', () => {
  for (const p of ['server.ts', 'projects/session_a/index.html', 'src/App.tsx', 'package.json', 'data/memory.md']) {
    assert.strictEqual(isForbiddenToolFile(p), false, `${p} must stay readable`);
  }
});

// ---------------------------------------------------------------------------
// C-1 — ownership: pairing B must NOT read A's data; A may read its own.
// ---------------------------------------------------------------------------
await check('C-1 B cannot read A chat', () => {
  assert.strictEqual(isToolPathReadableByOwner('data/chats/session_a.json', PAIRING_B), false);
});
await check('C-1 B cannot read A per-chat memory', () => {
  assert.strictEqual(isToolPathReadableByOwner('data/chats/session_a.memory.json', PAIRING_B), false);
});
await check('C-1 A can read its own chat + per-chat memory', () => {
  assert.strictEqual(isToolPathReadableByOwner('data/chats/session_a.json', PAIRING_A), true);
  assert.strictEqual(isToolPathReadableByOwner('data/chats/session_a.memory.json', PAIRING_A), true);
});
await check('C-1 A can read its own HASH-SUFFIXED chat + per-chat memory (R2-P1-S16-M1)', async () => {
  const { chatFileStem } = await import('../memory.ts');
  const { memoryFileStem } = await import('../perChatMemory.ts');
  // Claim first (before any file exists), like production.
  claimSession('session_m1', PAIRING_A);
  await fs.mkdir(path.join(TMP_DIR, 'data', 'chats'), { recursive: true });
  await fs.writeFile(
    path.join(TMP_DIR, 'data', 'chats', `${chatFileStem('session_m1')}.json`),
    JSON.stringify({ id: 'session_m1', title: 'm1 shop', createdAt: 1000, updatedAt: 2000, messages: [] }),
    'utf-8',
  );
  await fs.writeFile(
    path.join(TMP_DIR, 'data', 'chats', `${memoryFileStem('session_m1')}.memory.json`),
    JSON.stringify({ conversationId: 'session_m1', summary: 'm1 memory' }),
    'utf-8',
  );
  assert.strictEqual(
    isToolPathReadableByOwner(`data/chats/${chatFileStem('session_m1')}.json`, PAIRING_A),
    true,
    'the owner pairing must read its own hash-suffixed chat file',
  );
  assert.strictEqual(
    isToolPathReadableByOwner(`data/chats/${memoryFileStem('session_m1')}.memory.json`, PAIRING_A),
    true,
    'the owner pairing must read its own hash-suffixed .memory.json file',
  );
  assert.strictEqual(
    isToolPathReadableByOwner(`data/chats/${chatFileStem('session_m1')}.json`, PAIRING_B),
    false,
    'another pairing must still NOT read it',
  );
});
await check('L10: legacy id ending in -<12hex> resolves by stored id, not prefix (R2-P2-S16)', async () => {
  claimSession('hexprefix', PAIRING_B);
  claimSession('hexprefix-abcdef123456', PAIRING_A);
  await fs.writeFile(
    path.join(TMP_DIR, 'data', 'chats', 'hexprefix-abcdef123456.json'),
    JSON.stringify({ id: 'hexprefix-abcdef123456', title: 'hex', createdAt: 1, updatedAt: 2, messages: [] }),
    'utf-8',
  );
  assert.strictEqual(
    isToolPathReadableByOwner('data/chats/hexprefix-abcdef123456.json', PAIRING_B),
    false,
    'the prefix session owner must not gain the hex-suffixed session',
  );
  assert.strictEqual(
    isToolPathReadableByOwner('data/chats/hexprefix-abcdef123456.json', PAIRING_A),
    true,
  );
});
await check('C-1 B cannot read legacy chat (stored data, no record)', () => {
  assert.strictEqual(isToolPathReadableByOwner('data/chats/session_legacy.json', PAIRING_B), false);
  assert.strictEqual(isToolPathReadableByOwner('data/chats/session_legacy.json', 'legacy'), true);
});
await check('C-1 B cannot read A memory file; A can read its own', () => {
  assert.strictEqual(isToolPathReadableByOwner(`data/memory-${PAIRING_A}.md`, PAIRING_B), false);
  assert.strictEqual(isToolPathReadableByOwner(`data/memory-${PAIRING_A}.md`, PAIRING_A), true);
});
await check('C-1 legacy memory is legacy-only', () => {
  assert.strictEqual(isToolPathReadableByOwner('data/memory.md', 'legacy'), true);
  assert.strictEqual(isToolPathReadableByOwner('data/memory.md', PAIRING_B), false);
});
await check('C-1 nobody reads jobs/usage/session-owners through file tools', () => {
  for (const p of ['data/jobs.json', 'data/agent-usage.json', 'data/session-owners.json']) {
    assert.strictEqual(isToolPathReadableByOwner(p, PAIRING_A), false, p);
    assert.strictEqual(isToolPathReadableByOwner(p, 'legacy'), false, p);
  }
});
await check('C-1 B cannot read A project; A can; repo source is owner-only (similar-bugs fix)', () => {
  assert.strictEqual(isToolPathReadableByOwner('projects/session_a/index.html', PAIRING_B), false);
  assert.strictEqual(isToolPathReadableByOwner('projects/session_a/index.html', PAIRING_A), true);
  assert.strictEqual(isToolPathReadableByOwner('src/App.tsx', PAIRING_B), false);
});

// ---------------------------------------------------------------------------
// C-1 — model path: view_file + the shared secret guard deny data/.
// ---------------------------------------------------------------------------
await check('C-1 model view_file refuses A chat file', async () => {
  const r = await tool('view_file', { AbsolutePath: 'data/chats/session_a.json' });
  assert.ok(errText(r).includes('Access denied'), `expected Access denied, got ${JSON.stringify(r)}`);
});
await check('C-1 model view_file refuses jobs.json', async () => {
  const r = await tool('view_file', { AbsolutePath: 'data/jobs.json' });
  assert.ok(errText(r).includes('Access denied'), `expected Access denied, got ${JSON.stringify(r)}`);
});
await check('C-1 model view_file still reads a project file', async () => {
  const r = await tool('view_file', { AbsolutePath: 'projects/session_a/index.html' });
  assert.strictEqual(typeof r, 'string', `expected file content, got ${JSON.stringify(r)}`);
  assert.ok((r as string).includes('session_a'), 'content must be the project file');
});
await check('C-1 isSecretRelativePath denies all of data/ + key extensions', () => {
  for (const p of ['data/chats/session_a.json', 'data/jobs.json', 'data/memory.md', 'data/github-token-x.enc.json', 'data/firebase-enc-key', 'foo.key', 'cert.pem']) {
    assert.strictEqual(isSecretRelativePath(p), true, p);
  }
  for (const p of ['projects/session_a/index.html', 'src/App.tsx', 'server.ts']) {
    assert.strictEqual(isSecretRelativePath(p), false, p);
  }
});

// ---------------------------------------------------------------------------
// C-2 — model grep/find: no planted key, no token file enumeration.
// ---------------------------------------------------------------------------
await check('C-2 model grep_search never returns the planted key value', async () => {
  const r = await tool('grep_search', { Pattern: SECRET_ONLY_KEY });
  const matches = (typeof r === 'object' && Array.isArray(r.matches) ? r.matches : []) as string[];
  assert.ok(!matches.join('\n').includes(SECRET_ONLY_KEY), `planted key leaked: ${JSON.stringify(matches)}`);
  assert.ok(!matches.join('\n').includes('.secrets.json'), `secret file hit: ${JSON.stringify(matches)}`);
});
await check('C-2 model grep_search still finds an allowed marker (positive control)', async () => {
  const r = await tool('grep_search', { Pattern: SHARED_MARKER });
  const matches = (typeof r === 'object' && Array.isArray(r.matches) ? r.matches : []) as string[];
  assert.ok(matches.some((m) => m.includes('projects/session_a/notes.txt')), `expected a project hit, got ${JSON.stringify(matches)}`);
});
await check('C-2 model grep_search refuses a data/ search path', async () => {
  const r = await tool('grep_search', { Pattern: 'hello', SearchPath: 'data/chats' });
  assert.ok(errText(r).includes('Access denied'), `expected Access denied, got ${JSON.stringify(r)}`);
});
await check('C-2 model find_by_name never lists a token file', async () => {
  const r = await tool('find_by_name', { Pattern: 'github-token*' });
  const files = (typeof r === 'object' && Array.isArray(r.files) ? r.files : []) as string[];
  assert.ok(!files.some((f) => f.includes('github-token')), `token file enumerated: ${JSON.stringify(files)}`);
});
await check('C-2 model find_by_name lists project files but no data/ files', async () => {
  const r = await tool('find_by_name', { Pattern: '*.json' });
  const files = (typeof r === 'object' && Array.isArray(r.files) ? r.files : []) as string[];
  assert.ok(files.some((f) => f === 'projects/session_a/data.json'), `expected project json, got ${JSON.stringify(files)}`);
  assert.ok(!files.some((f) => f.startsWith('data/')), `data/ file enumerated: ${JSON.stringify(files)}`);
});
await check('C-2 direct file_grep never returns the planted key value', async () => {
  const r = await tool('file_grep', { query: SECRET_ONLY_KEY });
  const msg = typeof r === 'object' && typeof r.message === 'string' ? r.message : '';
  // The no-match message echoes the query itself, so assert on the
  // outcome, not on the absence of the query string: no file hit.
  assert.ok(msg.startsWith('No matches for'), `expected no hits at all, got: ${msg}`);
  assert.ok(!msg.includes('.secrets.json'), `secret file hit via file_grep: ${msg}`);
});

// ---------------------------------------------------------------------------
// C-3 — bash / sandbox: owner-only. A second pairing gets no shell.
// ---------------------------------------------------------------------------
await check('C-3 bash/sandbox gate: pairing B is refused', () => {
  assert.strictEqual(isOwnerRequest(fakeReq(PAIRING_B)), false);
});
await check('C-3 bash/sandbox gate: pairing A is the owner (first-pair-wins)', () => {
  assert.strictEqual(isOwnerRequest(fakeReq(PAIRING_A)), true);
});
await check('C-3 bash/sandbox gate: no cookie is NEVER the owner (R3 S01 C-1)', () => {
  assert.strictEqual(isOwnerRequest(fakeReq(null)), false);
});
await check('C-3 owner pairing keeps legacy-owned reads (claims the legacy slot)', () => {
  assert.strictEqual(isToolPathReadableByOwner('data/chats/session_legacy.json', PAIRING_A), true);
  assert.strictEqual(isToolPathReadableByOwner('data/memory.md', PAIRING_A), true);
});

// ---------------------------------------------------------------------------
// H-2 — file-tool writes: another pairing's project is off-limits.
// ---------------------------------------------------------------------------
await check('H-2 B cannot write into A project', () => {
  assert.strictEqual(projectSessionWriteDenied('projects/session_a/index.html', fakeReq(PAIRING_B)), true);
});
await check('H-2 A can write into its own project', () => {
  assert.strictEqual(projectSessionWriteDenied('projects/session_a/index.html', fakeReq(PAIRING_A)), false);
});
await check('H-2 B can start its own new project (first-use claim on write)', () => {
  assert.strictEqual(projectSessionWriteDenied('projects/session_brand_new/index.html', fakeReq(PAIRING_B)), false);
});
await check('H-2 repo working area is not session-gated', () => {
  assert.strictEqual(projectSessionWriteDenied('src/App.tsx', fakeReq(PAIRING_B)), false);
});

if (failures.length > 0) {
  console.error(`r1-filetools-isolation: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r1-filetools-isolation: all ${String(checks)} checks passed`);
