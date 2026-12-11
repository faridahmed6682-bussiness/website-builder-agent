// R2-P3-S19 regression tests (audit round 2, pass 3, slice 19).
// M1 github_release FIFO must not hang. M2 store caps are per-owner.
// M3 persona save queue normalised across the owner slot. L1 import
// watchdog abort releases the claim. L2 owner-slot store entries are
// unified. L3 handoff content-twin dedupe is occurrence-aware. L4
// input bounds (watch URL, grep query, github_push fields, deshCache
// bytes). L5 project dirs do not conflate sanitised session ids.
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s19-handoff-persona.ts
// No live services: temp cwd (chdir BEFORE imports), fake git on PATH,
// no GitHub token, Firestore absent.
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r2p3-s19-'));
fs.mkdirSync(path.join(tmpRoot, 'data', 'chats'), { recursive: true });
fs.mkdirSync(path.join(tmpRoot, 'projects'), { recursive: true });
fs.writeFileSync(path.join(tmpRoot, 'data', 'persona.json'), JSON.stringify({
  assistantName: 'OwnerBot', personality: 'warm', memoryText: 'owner memory',
  characterText: '', identityText: '', updatedAtMs: 12345, facts: [],
}));
// Store seed: legacy + owner-pairing-stamped + pairing-b entries (L2),
// plus a deshCache whose serialised size is far over any sane byte cap
// while staying under the 200-entry count cap (L4).
const deshCache: Record<string, { value: unknown; expiresAt: number }> = {};
for (let i = 0; i < 6; i++) {
  deshCache[`big${String(i)}`] = { value: 'x'.repeat(900_000), expiresAt: Date.now() + (i + 1) * 3600_000 };
}
fs.writeFileSync(path.join(tmpRoot, 'data', 'nexus-store.json'), JSON.stringify({
  goals: [
    { title: 'legacy goal', progress: 10, createdAt: '', updatedAt: '' },
    { title: 'owner pairing goal', progress: 20, createdAt: '', updatedAt: '', ownerKey: 'owner-pairing-s19' },
    { title: 'pairing b goal', progress: 30, createdAt: '', updatedAt: '', ownerKey: 'pairing-b' },
  ],
  reminders: [],
  watches: [
    { id: 'watch-legacy', url: 'https://example.com', kind: 'price', selector: 'body', targetPrice: 100, intervalMinutes: 30, createdAt: '' },
  ],
  vectorStore: [
    { id: 'vec-legacy', text: 'legacy vector text', embedding: [0.1], metadata: {} },
  ],
  deshCache,
}));
// Fake git: clone materialises an 11 MB file, then lingers so the size
// watchdog must fire while git is still running, then exits 0 (L1).
const fakeBin = path.join(tmpRoot, 'bin');
fs.mkdirSync(fakeBin, { recursive: true });
fs.writeFileSync(path.join(fakeBin, 'git'), [
  '#!/bin/sh',
  'if [ "$1" = "clone" ]; then',
  '  dest="$5"',
  '  mkdir -p "$dest"',
  '  head -c 11534336 /dev/zero > "$dest/big.bin"',
  '  sleep 2',
  '  exit 0',
  'fi',
  'exit 1',
  '',
].join('\n'), 'utf-8');
fs.chmodSync(path.join(fakeBin, 'git'), 0o755);
process.env.PATH = `${fakeBin}:${process.env.PATH || ''}`;
process.chdir(tmpRoot);

const storeMod = await import('../nexusStore.ts');
const nexus = await import('../nexusTools.ts');
const persona = await import('../persona.ts');
const handoff = await import('../handoff.ts');
const ownership = await import('../sessionOwnership.ts');
ownership.setSessionOwnersFileForTests(path.join(tmpRoot, 'data', 'session-owners.json'));
ownership.setSessionOwnersMirrorForTests(null);
const pairing = await import('../pairingRegistry.ts');
pairing.setPairingRegistryFileForTests(path.join(tmpRoot, 'data', 'pairings.json'));
pairing.registerPairing('owner-pairing-s19', { claimOwnerIfNone: true });
ownership.claimSession('my-session', 'pairing-b');
ownership.claimSession('fifo-session', 'pairing-b');
fs.mkdirSync(path.join(tmpRoot, 'projects', 'fifo-session'), { recursive: true });
execFileSync('mkfifo', [path.join(tmpRoot, 'projects', 'fifo-session', 'asset.pipe')]);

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
const OWNER_PAIRING = { sessionId: 'my-session', pairingId: 'owner-pairing-s19' } as const;
const PAIR_B = { sessionId: 'my-session', pairingId: 'pairing-b' } as const;
async function tool(name: string, args: Record<string, unknown>, ctx: typeof LEGACY | typeof OWNER_PAIRING | typeof PAIR_B = LEGACY): Promise<ToolRes> {
  return (await nexus.executeNexusTool(name, args, ctx)) as ToolRes;
}
const errOf = (r: ToolRes): string => String(r.error || '');
const msgOf = (r: ToolRes): string => String(r.message || '');

// --- L4 (deshCache bytes): enforced on load.
await check('L4 deshCache is capped by total serialised bytes on load', async () => {
  const store = await storeMod.loadStore();
  const bytes = JSON.stringify(store.deshCache).length;
  assert.ok(bytes <= storeMod.NEXUS_MAX_DESH_CACHE_BYTES,
    `deshCache serialised ${String(bytes)} bytes > cap ${String(storeMod.NEXUS_MAX_DESH_CACHE_BYTES)}`);
});

// --- L2: owner slot unified in the store.
await check('L2 legacy sees owner-pairing-stamped entries, pairing-b does not', async () => {
  const legacy = await tool('goals', { action: 'list' });
  assert.ok(msgOf(legacy).includes('owner pairing goal'), `legacy must see owner-pairing goal: ${JSON.stringify(legacy)}`);
  assert.ok(!msgOf(legacy).includes('pairing b goal'), 'legacy must not see pairing-b goal');
  const b = await tool('goals', { action: 'list' }, PAIR_B);
  assert.ok(!msgOf(b).includes('owner pairing goal'), 'pairing-b must not see owner goal');
});
await check('L2 owner-pairing adds are visible to legacy and vice versa', async () => {
  await tool('goals', { action: 'add', input: 'add :: added by owner pairing' }, OWNER_PAIRING);
  const legacy = await tool('goals', { action: 'list' });
  assert.ok(msgOf(legacy).includes('added by owner pairing'), `legacy must see it: ${JSON.stringify(legacy)}`);
  await tool('goals', { action: 'add', input: 'add :: added by legacy' });
  const ownerPairing = await tool('goals', { action: 'list' }, OWNER_PAIRING);
  assert.ok(msgOf(ownerPairing).includes('added by legacy'), `owner pairing must see it: ${JSON.stringify(ownerPairing)}`);
  await tool('remind', { action: 'add', input: 'in 30 minutes :: owner pairing reminder' }, OWNER_PAIRING);
  const legacyRem = await tool('remind', { action: 'list' });
  assert.ok(msgOf(legacyRem).includes('owner pairing reminder'), `legacy reminders: ${JSON.stringify(legacyRem)}`);
  await tool('scheduled_browse', { action: 'add', url: 'https://example.com/owner', kind: 'offer', keyword: 'sale' }, OWNER_PAIRING);
  const legacyWatches = await tool('scheduled_browse', { action: 'list' });
  assert.ok(msgOf(legacyWatches).includes('example.com/owner'), `legacy watches: ${JSON.stringify(legacyWatches)}`);
});
await check('L2 vector replace by owner pairing stays visible to legacy', async () => {
  await tool('vector_store', { action: 'add', id: 'vec-legacy', text: 'replaced by owner pairing' }, OWNER_PAIRING);
  const legacy = await tool('vector_store', { action: 'list' });
  assert.ok(msgOf(legacy).includes('vec-legacy'), `legacy vectors: ${JSON.stringify(legacy)}`);
  const b = await tool('vector_store', { action: 'list' }, PAIR_B);
  assert.ok(!msgOf(b).includes('vec-legacy'), 'pairing-b must not see owner vector');
});

// --- M2: caps evict only the flooding owner's oldest entries.
await check('M2 store caps are per-owner (flooding pairing cannot evict legacy)', async () => {
  const store = await storeMod.loadStore();
  for (let i = 0; i < 150; i++) {
    store.watches.push({
      id: `watch-b-${String(i)}`, url: 'https://example.com', kind: 'offer', selector: 'body',
      keyword: 'sale', intervalMinutes: 60, createdAt: '', ownerKey: 'pairing-b',
    });
  }
  for (let i = 0; i < 600; i++) {
    store.goals.push({ title: `b goal ${String(i)}`, progress: 0, createdAt: '', updatedAt: '', ownerKey: 'pairing-b' });
  }
  for (let i = 0; i < 250; i++) {
    store.reminders.push({
      id: `rem-b-${String(i)}`, message: 'x', dueAt: '2999-01-01T00:00:00.000Z',
      fired: false, createdAt: '', ownerKey: 'pairing-b',
    });
  }
  storeMod.enforceNexusStoreCaps(store);
  assert.ok(store.watches.some((w) => w.id === 'watch-legacy'), 'legacy watch must survive pairing-b flood');
  assert.strictEqual(store.watches.filter((w) => w.ownerKey === 'pairing-b').length, storeMod.NEXUS_MAX_WATCHES);
  assert.ok(store.goals.some((g) => g.title === 'legacy goal'), 'legacy goal must survive pairing-b flood');
  assert.strictEqual(store.goals.filter((g) => g.ownerKey === 'pairing-b').length, storeMod.NEXUS_MAX_GOALS);
  assert.strictEqual(store.reminders.filter((r) => r.ownerKey === 'pairing-b').length, storeMod.NEXUS_MAX_REMINDERS);
  for (let i = 0; i < 250; i++) {
    store.vectorStore.push({ id: `vec-b-${String(i)}`, text: 'x', embedding: [0.1], metadata: {}, ownerKey: 'pairing-b' });
  }
  storeMod.enforceVectorStoreCap(store);
  assert.ok(store.vectorStore.some((e) => e.id === 'vec-legacy'), 'legacy vector must survive pairing-b flood');
  assert.strictEqual(store.vectorStore.filter((e) => e.ownerKey === 'pairing-b').length, 200);
});

// --- M1: FIFO asset returns promptly with not-a-file.
await check('M1 github_release FIFO asset does not hang', async () => {
  const res = await Promise.race([
    tool('github_release', { owner: 'o', repo: 'r', tag: 'v1', assetPath: 'projects/fifo-session/asset.pipe' }, PAIR_B),
    new Promise<ToolRes>((resolve) => { setTimeout(() => { resolve({ error: 'TIMED OUT (hung on FIFO open)' }); }, 5000); }),
  ]);
  assert.ok(/not a file/i.test(errOf(res)), `got: ${JSON.stringify(res)}`);
});

// --- M3: concurrent legacy + owner-pairing persona saves keep both fields.
await check('M3 concurrent legacy + owner-pairing persona saves do not lose fields', async () => {
  for (let round = 0; round < 5; round++) {
    const name = `Bot${String(round)}`;
    const memory = `memory round ${String(round)}`;
    await Promise.all([
      persona.savePersona({ assistantName: name }, 'legacy'),
      persona.savePersona({ memoryText: memory }, 'owner-pairing-s19'),
    ]);
    const snap = await persona.loadPersona('legacy');
    assert.strictEqual(snap.assistantName, name, `round ${String(round)} name lost: ${JSON.stringify(snap)}`);
    assert.strictEqual(snap.memoryText, memory, `round ${String(round)} memory lost: ${JSON.stringify(snap)}`);
  }
});

// --- L3: occurrence-aware content-twin dedupe + honest counts.
await check('L3 identical local messages with one cloud twin keep the duplicate', () => {
  const local = [
    { role: 'user' as const, text: 'ok', at: 1000 },
    { role: 'user' as const, text: 'ok', at: 1000 },
  ];
  const cloud = [{ id: 'cloud-1', text: 'ok', role: 'USER', createdAtMs: 1000 }];
  const merged = handoff.mergeCloudMessagesIntoLocal(local, cloud);
  assert.strictEqual(merged.messages.length, 2, `one cloud + one surviving local duplicate, got ${String(merged.messages.length)}`);
  assert.strictEqual(merged.dropped, 0, `nothing was dropped, got dropped=${String(merged.dropped)}`);
  assert.strictEqual(merged.preserved, 2, `both local turns preserved (one via twin), got ${String(merged.preserved)}`);
  // Two cloud twins consume both local copies — no duplication.
  const cloud2 = [...cloud, { id: 'cloud-2', text: 'ok', role: 'USER', createdAtMs: 1000 }];
  const merged2 = handoff.mergeCloudMessagesIntoLocal(local, cloud2);
  assert.strictEqual(merged2.messages.length, 2, `two cloud twins, got ${String(merged2.messages.length)}`);
  assert.strictEqual(merged2.dropped, 0);
});

// --- L4: input bounds.
await check('L4 watch URL and grep query are length-capped', async () => {
  const longUrl = `https://example.com/${'a'.repeat(3000)}`;
  const watch = await tool('scheduled_browse', { action: 'add', url: longUrl, kind: 'offer', keyword: 'sale' });
  assert.ok(/url/i.test(errOf(watch)) && /long|cap/i.test(errOf(watch)), `long watch url: ${JSON.stringify(watch)}`);
  const grep = await tool('file_grep', { query: 'q'.repeat(2000) });
  assert.ok(/query/i.test(errOf(grep)) && /long|cap/i.test(errOf(grep)), `long grep query: ${JSON.stringify(grep)}`);
});
await check('L4 github_push validates required repo/message, empty branch defaults', async () => {
  const files = [{ repoPath: 'index.html', content: '<html></html>' }];
  const noRepo = await tool('github_push', { repo: '', message: 'm', files });
  assert.strictEqual(errOf(noRepo), 'repo is required.', `got: ${JSON.stringify(noRepo)}`);
  const noMessage = await tool('github_push', { repo: 'r', message: '', files });
  assert.strictEqual(errOf(noMessage), 'message is required.', `got: ${JSON.stringify(noMessage)}`);
  // Empty branch must fall back to main: validation passes and the
  // failure is the missing GitHub connection, not an empty-branch push.
  const emptyBranch = await tool('github_push', { repo: 'r', branch: '', message: 'm', files });
  assert.ok(!/branch/i.test(errOf(emptyBranch)), `empty branch must default, got: ${JSON.stringify(emptyBranch)}`);
  assert.ok(errOf(emptyBranch).length > 0, 'push without a token must error, not succeed');
});

// --- L5: sanitised session ids do not share a project dir.
await check('L5 project dir stem separates sanitised-colliding session ids', () => {
  const a = nexus.resolveBuildSiteDestDir('a/b', 'nexus-site');
  const b = nexus.resolveBuildSiteDestDir('a:b', 'nexus-site');
  assert.notStrictEqual(a, b, 'a/b and a:b must not share a project dir');
  const long1 = nexus.resolveBuildSiteDestDir(`${'s'.repeat(90)}1`, 'nexus-site');
  const long2 = nexus.resolveBuildSiteDestDir(`${'s'.repeat(90)}2`, 'nexus-site');
  assert.notStrictEqual(long1, long2, 'shared-prefix long ids must not share a project dir');
  // Normal session ids keep their exact legacy dir (preview URLs stable).
  assert.strictEqual(
    nexus.resolveBuildSiteDestDir('session_abc123', 'nexus-site'),
    path.join(tmpRoot, 'projects', 'session_abc123'),
  );
  assert.strictEqual(ownership.projectDirStem('session_abc123'), 'session_abc123');
  assert.notStrictEqual(ownership.projectDirStem('a/b'), ownership.projectDirStem('a:b'));
});
await check('L5 ownership registry separates colliding session ids', () => {
  assert.strictEqual(ownership.claimSession('collide/a', 'pairing-b'), true);
  // Same sanitised form, different raw id, same owner: its own claim.
  assert.strictEqual(ownership.getSessionOwner('collide:a'), null,
    'colliding raw id must not inherit the other id claim');
  assert.strictEqual(ownership.claimSession('collide:a', 'pairing-b'), true);
  assert.strictEqual(ownership.getSessionOwner('collide/a'), 'pairing-b');
  assert.strictEqual(ownership.getSessionOwner(ownership.projectDirStem('collide/a')), 'pairing-b',
    'dir-stem lookup must resolve to the claim');
});

// --- L1: watchdog-fired-but-git-exited-0 releases the import claim.
await check('L1 import size abort releases the session claim', async () => {
  const res = await tool('github_import', { repoUrl: 'owner/bigrepo' }, PAIR_B);
  assert.ok(/over the 10 MB/i.test(errOf(res)), `got: ${JSON.stringify(res)}`);
  const registry = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'data', 'session-owners.json'), 'utf-8')) as Record<string, unknown>;
  const owners = (registry.owners && typeof registry.owners === 'object' ? registry.owners : registry) as Record<string, unknown>;
  const importKeys = Object.keys(owners).filter((k) => k.startsWith('import_'));
  assert.deepStrictEqual(importKeys, [], `orphan import claims left: ${importKeys.join(', ')}`);
  const leftovers = fs.readdirSync(path.join(tmpRoot, 'projects')).filter((n) => n.startsWith('import_'));
  assert.deepStrictEqual(leftovers, [], `partial import dirs left: ${leftovers.join(', ')}`);
});

if (failures.length > 0) {
  console.error(`\n${String(failures.length)} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`\nAll ${String(checks)} r2p3-s19 checks passed!`);
