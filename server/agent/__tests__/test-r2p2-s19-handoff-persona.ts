// R2-P2-S19 regression tests (audit round 2, pass 2, slice 19).
// H1/M1 github_release must not publish secret/data/other-pairing files,
//     and must stat/cap before reading. M3 store tools are per-owner.
// M4 RAG secret guard + README owner-gate + fresh goals. M5/M6/L5/L6
// persona + handoff identity/atomicity. M7 loadStore race. M8 ZIP
// import validation + ownership. L1-L9 validation/bounds residuals.
// (M2 github_import limits are deduped into S09-M6 — not covered here.)
//
// Run: npx tsx server/agent/__tests__/test-r2p2-s19-handoff-persona.ts
// No live services: temp cwd (chdir BEFORE imports), no GitHub token
// (validation must fail before any network call), Firestore absent.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'test-server-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r2p2-s19-'));
fs.mkdirSync(path.join(tmpRoot, 'data', 'chats'), { recursive: true });
fs.writeFileSync(path.join(tmpRoot, '.env'), 'SECRET_ENV_VALUE=1\n');
fs.writeFileSync(path.join(tmpRoot, 'data', 'persona.json'), JSON.stringify({
  assistantName: 'OwnerBot', personality: 'warm', memoryText: 'owner memory',
  characterText: '', identityText: '', updatedAtMs: 12345, facts: [],
}));
fs.writeFileSync(path.join(tmpRoot, 'README.md'), 'readmewombat readme text\n');
// Local chat with distinct created/updated (L6 createdAtMs).
fs.writeFileSync(path.join(tmpRoot, 'data', 'chats', 'chat-local-1.json'), JSON.stringify({
  id: 'chat-local-1', title: 'Local chat', createdAt: 1111, updatedAt: 2222,
  messages: [{ role: 'user', text: 'hi', at: 1111 }],
}));
// Store: legacy (ownerless) entries + bad entries (L4) + oversized deshCache.
const deshCache: Record<string, { value: unknown; expiresAt: number }> = {};
for (let i = 0; i < 250; i++) deshCache[`k${String(i)}`] = { value: i, expiresAt: Date.now() + 3600_000 };
deshCache.bad = { value: 1, expiresAt: 'never' as unknown as number };
fs.writeFileSync(path.join(tmpRoot, 'data', 'nexus-store.json'), JSON.stringify({
  goals: [
    { title: 'legacy goal', progress: 250, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
  ],
  reminders: [
    { id: 'rem-legacy-fired', message: 'legacy fired reminder', dueAt: '2026-01-01T00:00:00.000Z', fired: true, createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'rem-bad-date', message: 'bad date', dueAt: 'not-a-date', fired: false, createdAt: '' },
  ],
  watches: [
    { id: 'watch-legacy', url: 'https://example.com', kind: 'price', selector: 'body', targetPrice: 100, intervalMinutes: 30, createdAt: '', _lastRun: 'soon' },
    { id: 'watch-bad-kind', url: 'https://example.com', kind: 'bogus', selector: 'body', intervalMinutes: 30, createdAt: '' },
  ],
  vectorStore: [
    { id: 'vec-legacy', text: 'legacy vector text', embedding: [0.1, 0.2], metadata: { source: 'test' } },
    { id: 'vec-nometa', text: 'no metadata text', embedding: [0.1] },
    { id: 'vec-nan', text: 'nan text', embedding: ['x'] },
  ],
  deshCache,
}));
process.chdir(tmpRoot);

const storeMod = await import('../nexusStore.ts');
// M7: concurrent first loads must share one object (checked before any
// other loadStore call in this process).
const [storeA, storeB] = await Promise.all([storeMod.loadStore(), storeMod.loadStore()]);
const nexus = await import('../nexusTools.ts');
const persona = await import('../persona.ts');
const handoff = await import('../handoff.ts');
const ownership = await import('../sessionOwnership.ts');
ownership.setSessionOwnersFileForTests(path.join(tmpRoot, 'data', 'session-owners.json'));
ownership.setSessionOwnersMirrorForTests(null);
const pairing = await import('../pairingRegistry.ts');
pairing.setPairingRegistryFileForTests(path.join(tmpRoot, 'data', 'pairings.json'));
pairing.registerPairing('owner-pairing-s19', { claimOwnerIfNone: true });
ownership.claimSession('other-session', 'pairing-other');
ownership.claimSession('my-session', 'pairing-b');
// Project dirs are created AFTER the claims: claimSession refuses ids
// that already have stored data (they would be legacy-owned).
fs.mkdirSync(path.join(tmpRoot, 'projects', 'other-session'), { recursive: true });
fs.mkdirSync(path.join(tmpRoot, 'projects', 'my-session'), { recursive: true });
fs.writeFileSync(path.join(tmpRoot, 'projects', 'other-session', 'app.zip'), 'OTHER-ZIP');
fs.writeFileSync(path.join(tmpRoot, 'projects', 'my-session', 'app.zip'), 'MY-ZIP');
fs.writeFileSync(path.join(tmpRoot, 'projects', 'my-session', '.env'), 'ragsecretword=1\n');
fs.writeFileSync(path.join(tmpRoot, 'projects', 'my-session', 'notes.txt'), 'zebraquokka project notes\n');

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
type ToolRes = Record<string, unknown>;
const LEGACY = { sessionId: 'my-session', pairingId: null } as const;
const PAIR_B = { sessionId: 'my-session', pairingId: 'pairing-b' } as const;
async function tool(name: string, args: Record<string, unknown>, ctx: typeof LEGACY | typeof PAIR_B = LEGACY): Promise<ToolRes> {
  return (await nexus.executeNexusTool(name, args, ctx)) as ToolRes;
}
const errOf = (r: ToolRes): string => String(r.error || '');
const msgOf = (r: ToolRes): string => String(r.message || '');

// --- M7 + L4: store load race + entry validation/normalisation.
await check('M7 concurrent first loadStore calls share one store object', () => {
  assert.strictEqual(storeA, storeB, 'concurrent loadStore must return the identical object');
});
await check('L4 loadStore normalises/drops bad store entries', async () => {
  const store = await storeMod.loadStore();
  assert.strictEqual(store.goals[0]?.progress, 100, 'goal progress must be clamped to 100');
  assert.ok(!store.reminders.some((r) => r.id === 'rem-bad-date'), 'unparseable dueAt reminder must be dropped');
  assert.ok(!store.watches.some((w) => w.id === 'watch-bad-kind'), 'watch with unknown kind must be dropped');
  const legacyWatch = store.watches.find((w) => w.id === 'watch-legacy');
  assert.strictEqual(legacyWatch?._lastRun, undefined, 'string _lastRun must be cleared');
  assert.ok(!store.vectorStore.some((e) => e.id === 'vec-nan'), 'non-finite embedding entry must be dropped');
  const nometa = store.vectorStore.find((e) => e.id === 'vec-nometa');
  assert.deepStrictEqual(nometa?.metadata, {}, 'missing vector metadata must normalise to {}');
  assert.ok(Object.keys(store.deshCache).length <= 200, `deshCache must be capped, got ${String(Object.keys(store.deshCache).length)}`);
  assert.ok(!('bad' in store.deshCache), 'deshCache entry with non-finite expiresAt must be pruned');
});

// --- H1/M1/L9/L2: github_release asset gates (no token: a pass means
// validation succeeded and only the connected-state check failed).
await check('H1 github_release refuses .env asset', async () => {
  const res = await tool('github_release', { owner: 'o', repo: 'r', tag: 'v1', assetPath: '.env' });
  assert.ok(/secret|not allowed|refused/i.test(errOf(res)), `got: ${JSON.stringify(res)}`);
});
await check('H1 github_release refuses data/ asset', async () => {
  const res = await tool('github_release', { owner: 'o', repo: 'r', tag: 'v1', assetPath: 'data/persona.json' });
  assert.ok(/secret|not allowed|refused/i.test(errOf(res)), `got: ${JSON.stringify(res)}`);
});
await check('H1 github_release refuses another pairing project asset', async () => {
  const res = await tool('github_release', { owner: 'o', repo: 'r', tag: 'v1', assetPath: 'projects/other-session/app.zip' }, PAIR_B);
  assert.ok(/another|not allowed|refused|belongs/i.test(errOf(res)), `got: ${JSON.stringify(res)}`);
  const resLegacy = await tool('github_release', { owner: 'o', repo: 'r', tag: 'v1', assetPath: 'projects/other-session/app.zip' });
  assert.ok(/another|not allowed|refused|belongs/i.test(errOf(resLegacy)), `legacy must not publish pairing-other project, got: ${JSON.stringify(resLegacy)}`);
});
await check('H1 github_release accepts own project asset (fails only on no token)', async () => {
  const res = await tool('github_release', { owner: 'o', repo: 'r', tag: 'v1', assetPath: 'projects/my-session/app.zip' }, PAIR_B);
  assert.strictEqual(errOf(res), 'GitHub is not connected. Connect GitHub once in the UI or set GITHUB_TOKEN.', `got: ${JSON.stringify(res)}`);
});
await check('M1/L9 github_release validates asset type, directory, assetName, fields', async () => {
  const dir = await tool('github_release', { owner: 'o', repo: 'r', tag: 'v1', assetPath: 'projects/my-session' }, PAIR_B);
  assert.ok(/not a file/i.test(errOf(dir)), `directory asset: ${JSON.stringify(dir)}`);
  const obj = await tool('github_release', { owner: 'o', repo: 'r', tag: 'v1', assetPath: { x: 1 } });
  assert.ok(/assetPath must be/i.test(errOf(obj)), `object assetPath: ${JSON.stringify(obj)}`);
  const slash = await tool('github_release', { owner: 'o', repo: 'r', tag: 'v1', assetPath: 'projects/my-session/app.zip', assetName: 'a/b.zip' }, PAIR_B);
  assert.ok(/assetName/i.test(errOf(slash)), `slash assetName: ${JSON.stringify(slash)}`);
  const noTag = await tool('github_release', { owner: 'o', repo: 'r', tag: '' });
  assert.strictEqual(errOf(noTag), 'tag is required.', `got: ${JSON.stringify(noTag)}`);
  const missing = await tool('github_release', { owner: 'o', repo: 'r', tag: 'v1', assetPath: 'projects/my-session/nope.zip' }, PAIR_B);
  assert.ok(/not found/i.test(errOf(missing)), `missing asset: ${JSON.stringify(missing)}`);
});
await check('M1 isPathInsideDir handles filesystem root', () => {
  assert.strictEqual(nexus.isPathInsideDir('/etc/hosts', '/'), true);
  assert.strictEqual(nexus.isPathInsideDir('/', '/'), true);
});

// --- L1: parseOwnerRepo GitHub name rules + SSH form.
await check('L1 parseOwnerRepo validates GitHub names and accepts SSH form', () => {
  assert.deepStrictEqual(nexus.parseOwnerRepo('git@github.com:facebook/react.git'), { owner: 'facebook', repo: 'react' });
  assert.deepStrictEqual(nexus.parseOwnerRepo('owner/.github'), { owner: 'owner', repo: '.github' });
  for (const bad of ['-x/repo', 'x-/repo', 'a--b/repo', 'owner/...', 'owner/a..b', `${'o'.repeat(40)}/repo`, `owner/${'r'.repeat(101)}`]) {
    assert.throws(() => nexus.parseOwnerRepo(bad), Error, `must reject ${bad}`);
  }
});

// --- L2: GitHub executor validation residuals.
await check('L2 unknown github_issues / github_actions actions error, not list', async () => {
  const a = await tool('github_issues', { action: 'creat', owner: 'o', repo: 'r' });
  assert.ok(/Unknown github_issues action/.test(errOf(a)), `got: ${JSON.stringify(a)}`);
  const b = await tool('github_actions', { action: 'trigge', owner: 'o', repo: 'r' });
  assert.ok(/Unknown github_actions action/.test(errOf(b)), `got: ${JSON.stringify(b)}`);
});
await check('L2 comment/trigger/create_repo validate + friendly not-connected', async () => {
  const c = await tool('github_issues', { action: 'comment', owner: 'o', repo: 'r', number: 'abc', body: 'hi' });
  assert.ok(/number/i.test(errOf(c)), `NaN number: ${JSON.stringify(c)}`);
  const c2 = await tool('github_issues', { action: 'comment', owner: 'o', repo: 'r', number: 3, body: 'hi' });
  assert.strictEqual(errOf(c2), 'GitHub is not connected. Connect GitHub once in the UI or set GITHUB_TOKEN.', `got: ${JSON.stringify(c2)}`);
  const t = await tool('github_actions', { action: 'trigger', owner: 'o', repo: 'r', workflow: 'ci.yml' });
  assert.strictEqual(errOf(t), 'GitHub is not connected. Connect GitHub once in the UI or set GITHUB_TOKEN.', `got: ${JSON.stringify(t)}`);
  const cr = await tool('github_create_repo', { name: 'ok-name' });
  assert.strictEqual(errOf(cr), 'GitHub is not connected. Connect GitHub once in the UI or set GITHUB_TOKEN.', `got: ${JSON.stringify(cr)}`);
  const badName = await tool('github_create_repo', { name: '-bad-' });
  assert.ok(/name/i.test(errOf(badName)), `bad repo name: ${JSON.stringify(badName)}`);
});
await check('L2 code_search repo qualifier cannot inject extra qualifiers', async () => {
  const res = await tool('github_code_search', { query: 'useState', repo: 'o/r language:python' });
  assert.ok(/repo/i.test(errOf(res)), `got: ${JSON.stringify(res)}`);
});
await check('L2 github_file validates fields before network', async () => {
  const res = await tool('github_file', { owner: '', repo: 'r', path: 'README.md' });
  assert.strictEqual(errOf(res), 'owner is required.', `got: ${JSON.stringify(res)}`);
});

// --- M3: store tools scoped per owner.
await check('M3 goals/reminders/watches/vector are per-owner', async () => {
  const legacyGoals = await tool('goals', { action: 'list' });
  assert.ok(msgOf(legacyGoals).includes('legacy goal'), `legacy sees own goal: ${JSON.stringify(legacyGoals)}`);
  const bGoals = await tool('goals', { action: 'list' }, PAIR_B);
  assert.ok(!msgOf(bGoals).includes('legacy goal'), `pairing B must not see legacy goal: ${JSON.stringify(bGoals)}`);
  await tool('goals', { action: 'add', input: 'add :: b goal' }, PAIR_B);
  const legacyGoals2 = await tool('goals', { action: 'list' });
  assert.ok(!msgOf(legacyGoals2).includes('b goal'), 'legacy must not see pairing B goal');
  const bDue = await tool('remind', { action: 'due' }, PAIR_B);
  assert.ok(!msgOf(bDue).includes('legacy fired'), 'pairing B must not see legacy reminders');
  const bClear = await tool('remind', { action: 'clear' }, PAIR_B);
  assert.ok(!msgOf(bClear).includes('Cleared 1'), `pairing B clear must not clear legacy: ${JSON.stringify(bClear)}`);
  const bRemove = await tool('scheduled_browse', { action: 'remove', id: 'watch-legacy' }, PAIR_B);
  assert.ok(msgOf(bRemove).includes('No watch'), `pairing B must not remove legacy watch: ${JSON.stringify(bRemove)}`);
  const bVec = await tool('vector_store', { action: 'list' }, PAIR_B);
  assert.ok(!msgOf(bVec).includes('vec-legacy'), 'pairing B must not list legacy vectors');
  await tool('vector_store', { action: 'clear' }, PAIR_B);
  const legacyVec = await tool('vector_store', { action: 'list' });
  assert.ok(msgOf(legacyVec).includes('vec-legacy'), 'pairing B clear must not wipe legacy vectors');
});

// --- M4: RAG secret guard, README owner-gate, fresh goals.
await check('M4 local_rag never indexes secret files or README for non-owners', async () => {
  const secret = await tool('local_rag', { query: 'ragsecretword' }, PAIR_B);
  assert.ok(!msgOf(secret).includes('ragsecretword='), `secret leaked: ${JSON.stringify(secret)}`);
  assert.ok(!msgOf(secret).includes('.env'), `secret source leaked: ${JSON.stringify(secret)}`);
  const readmeB = await tool('local_rag', { query: 'readmewombat' }, PAIR_B);
  assert.ok(!msgOf(readmeB).includes('readmewombat readme'), `README leaked to non-owner: ${JSON.stringify(readmeB)}`);
  const notes = await tool('local_rag', { query: 'zebraquokka' }, PAIR_B);
  assert.ok(msgOf(notes).includes('zebraquokka'), `own project file must still be found: ${JSON.stringify(notes)}`);
});
await check('M4 local_rag sees a just-added goal despite the passage cache', async () => {
  await tool('local_rag', { query: 'zebraquokka' }); // warm legacy cache
  await tool('goals', { action: 'add', input: 'add :: platypusgoal' });
  const res = await tool('local_rag', { query: 'platypusgoal' });
  assert.ok(msgOf(res).includes('platypusgoal'), `fresh goal must be searchable: ${JSON.stringify(res)}`);
});

// --- M8: ZIP validation + build_site ownership before worker.
await check('M8 validateZipImport rejects symlink/oversized/too-many entries', () => {
  const validate = (nexus as Record<string, unknown>).validateZipImport as
    ((entries: Array<{ entryName: string; attr?: number; size?: number }>) => string | undefined) | undefined;
  assert.ok(typeof validate === 'function', 'validateZipImport must be exported');
  const symlinkAttr = (0o120777 << 16) >>> 0;
  assert.ok(validate([{ entryName: 'link', attr: symlinkAttr, size: 10 }])?.includes('symlink'), 'symlink entry must be rejected');
  assert.ok(validate([{ entryName: 'big.bin', size: 64 * 1024 * 1024 }]), 'oversized total must be rejected');
  assert.ok(validate(Array.from({ length: 5000 }, (_, i) => ({ entryName: `f${String(i)}.txt`, size: 1 }))), 'too many entries must be rejected');
  assert.strictEqual(validate([{ entryName: 'index.html', size: 100 }]), undefined, 'normal zip must pass');
});
await check('M8 build_site refuses another pairing session before worker check', async () => {
  const res = await nexus.executeNexusTool('build_site',
    { builder: 'lovable', prompt: 'make a shop' },
    { sessionId: 'other-session', pairingId: 'pairing-b' });
  assert.ok(/another|access denied|belongs/i.test(errOf(res as ToolRes)), `got: ${JSON.stringify(res)}`);
});

// --- L3: prune handles symlinked import entries, spares active imports.
await check('L3 pruneImportedRepos prunes stale symlinked import entries', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-s19-prune-'));
  fs.mkdirSync(path.join(root, 'projects'), { recursive: true });
  const target = path.join(root, 'elsewhere');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
  const link = path.join(root, 'projects', 'import_link_old');
  fs.symlinkSync(target, link);
  const old = new Date(Date.now() - 10 * 24 * 3600_000);
  fs.lutimesSync(link, old, old);
  const removed = await nexus.pruneImportedRepos(root, {});
  assert.strictEqual(removed, 1, 'stale symlinked import must be pruned');
  assert.ok(fs.existsSync(path.join(target, 'keep.txt')), 'symlink target must survive');
});

// --- L7: remind/goals/vector/watch bounds.
await check('L7 reminder input bounds + Dhaka wall-time label', async () => {
  const zero = await tool('remind', { action: 'add', input: 'in 0 minutes :: x' });
  assert.ok(errOf(zero), `in 0 minutes must error: ${JSON.stringify(zero)}`);
  const huge = await tool('remind', { action: 'add', input: 'in 999999999 minutes :: x' });
  assert.ok(errOf(huge), `huge reminder must error: ${JSON.stringify(huge)}`);
  const ok = await tool('remind', { action: 'add', input: 'in 30 minutes :: drink water' });
  assert.ok(msgOf(ok).includes('Asia/Dhaka'), `label: ${JSON.stringify(ok)}`);
  assert.ok(!/T\d{2}:\d{2}:\d{2}\.\d{3}Z \(Asia\/Dhaka\)/.test(msgOf(ok)), `UTC ISO must not be labelled Dhaka: ${msgOf(ok)}`);
});
await check('L7 goals/vector/watch input bounds and validation', async () => {
  const goal = await tool('goals', { action: 'add', input: `add :: ${'g'.repeat(500)}` });
  assert.ok(errOf(goal), `overlong goal title must error: ${JSON.stringify(goal)}`);
  const vec = await tool('vector_store', { action: 'add', id: 'v-big', text: 'x'.repeat(30000) });
  assert.ok(errOf(vec), `overlong vector text must error: ${JSON.stringify(vec)}`);
  const kind = await tool('scheduled_browse', { action: 'add', url: 'https://example.com', kind: 'bogus', keyword: 'sale' });
  assert.ok(/kind/i.test(errOf(kind)), `unknown kind: ${JSON.stringify(kind)}`);
  const interval = await tool('scheduled_browse', { action: 'add', url: 'https://example.com', kind: 'offer', keyword: 'sale', intervalMinutes: Infinity });
  assert.ok(/interval/i.test(errOf(interval)), `infinite interval: ${JSON.stringify(interval)}`);
  const badUrl = await tool('scheduled_browse', { action: 'add', url: 'not a url', kind: 'offer', keyword: 'sale' });
  assert.ok(/url/i.test(errOf(badUrl)), `bad url: ${JSON.stringify(badUrl)}`);
});

// --- L8: desh numeric strictness.
await check('L8 desh_api strict numbers and non-negative amounts', async () => {
  for (const cmd of ['number 12.9', 'number 12abc', 'taka -5', 'tax -100', 'zakat -1']) {
    const res = await tool('desh_api', { command: cmd });
    assert.ok(errOf(res), `${cmd} must error, got: ${JSON.stringify(res)}`);
  }
  const ok = await tool('desh_api', { command: 'number 1250' });
  assert.ok(msgOf(ok).includes('1250'), `valid number still works: ${JSON.stringify(ok)}`);
});

// --- M5/L5: persona identity, empty-patch, concurrency, owner pairing.
await check('L5 personaFileFor does not collide sanitised owner keys', () => {
  assert.notStrictEqual(persona.personaFileFor('a/b'), persona.personaFileFor('a_b'));
  assert.notStrictEqual(
    persona.personaFileFor(`${'x'.repeat(80)}1`),
    persona.personaFileFor(`${'x'.repeat(80)}2`),
  );
});
await check('L5 cleanName strips newlines/control chars, caps by code point', () => {
  assert.ok(!persona.cleanName('Bad\nName\rInject').includes('\n'), 'newline must be stripped');
  assert.strictEqual(persona.cleanName('😀'.repeat(31)), '😀'.repeat(30));
});
await check('M5 empty persona patch does not restamp/rewrite', async () => {
  const before = fs.readFileSync(path.join(tmpRoot, 'data', 'persona.json'), 'utf-8');
  const snap = await persona.savePersona({}, 'legacy');
  assert.strictEqual(snap.updatedAtMs, 12345, 'empty patch must not bump updatedAtMs');
  assert.strictEqual(fs.readFileSync(path.join(tmpRoot, 'data', 'persona.json'), 'utf-8'), before, 'empty patch must not rewrite the file');
});
await check('M5 concurrent persona saves do not lose fields', async () => {
  await Promise.all([
    persona.savePersona({ assistantName: 'ConcurrentBot' }, 'pairing-b'),
    persona.savePersona({ memoryText: 'concurrent memory' }, 'pairing-b'),
  ]);
  const snap = await persona.loadPersona('pairing-b');
  assert.strictEqual(snap.assistantName, 'ConcurrentBot', `name lost: ${JSON.stringify(snap)}`);
  assert.strictEqual(snap.memoryText, 'concurrent memory', `memory lost: ${JSON.stringify(snap)}`);
});
await check('L5 owner pairing shares the owner persona, not a fresh one', async () => {
  const snap = await persona.loadPersona('owner-pairing-s19');
  assert.strictEqual(snap.assistantName, 'OwnerBot', `owner pairing must see owner persona: ${JSON.stringify(snap)}`);
});

// --- M6/L6: handoff merge ids, list createdAt, sync owner gate.
await check('L6 merge keeps identical messages at the same millisecond', () => {
  const local = [
    { role: 'user' as const, text: 'same', at: 1000 },
    { role: 'user' as const, text: 'same', at: 1000 },
  ];
  const merged = handoff.mergeCloudMessagesIntoLocal(local, []);
  assert.strictEqual(merged.messages.length, 2, `identical same-ms messages must both survive, got ${String(merged.messages.length)}`);
});
await check('L6 listCloudConversations reports real local createdAtMs', async () => {
  const rows = await handoff.listCloudConversations('legacy');
  const row = rows.find((r) => r.id === 'chat-local-1');
  assert.ok(row, `local chat must be listed: ${JSON.stringify(rows)}`);
  assert.strictEqual(row.createdAtMs, 1111);
  assert.strictEqual(row.updatedAtMs, 2222);
});
await check('L6 syncSiteTurnToCloud refuses a non-owner pairing', async () => {
  const res = await handoff.syncSiteTurnToCloud('chat-local-1', 'pairing-b');
  assert.strictEqual(res.synced, false);
  assert.ok(/owner/i.test(res.error || ''), `got: ${JSON.stringify(res)}`);
});

if (failures.length > 0) {
  console.error(`\n${String(failures.length)} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`\nAll ${String(checks)} r2p2-s19 checks passed!`);
