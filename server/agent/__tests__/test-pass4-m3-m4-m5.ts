// Pass4 M3+M4+M5 regression pins.
// M3: free-lane slot acquire is atomic — at cap it FAILS (busy
//     error) instead of over-admitting on the coding path.
// M4: release archive scan covers ALL entries (any name/typeflag),
//     size-capped — a key hidden in photo.png/data.bin is refused.
// M5: chat imageUrl origin allowlist (data:/blob:/same-origin/app
//     CDNs) in sanitizeChatMessage via allowedChatImageUrl.
// Run: npx tsx server/agent/__tests__/test-pass4-m3-m4-m5.ts
// No live services: temp cwd (chdir BEFORE imports), no GitHub
// token (release validation must refuse before any network call).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';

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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-pass4-m345-'));
fs.mkdirSync(path.join(tmpRoot, 'data'), { recursive: true });
fs.mkdirSync(path.join(tmpRoot, 'projects'), { recursive: true });

// Clearly-fake key material (assignment shape the scanner refuses).
const FAKE_SECRET = 'MY_API_KEY=fakefakefake1234\n';

function writeZip(name: string, entries: Array<[string, Buffer]>): void {
  const zip = new AdmZip();
  for (const [entry, data] of entries) zip.addFile(entry, data);
  zip.writeZip(path.join(tmpRoot, name));
}
writeZip('evil-png.zip', [
  ['index.html', Buffer.from('<h1>hi</h1>')],
  ['photo.png', Buffer.from(FAKE_SECRET)],
]);
writeZip('evil-bin.zip', [['assets/data.bin', Buffer.from(FAKE_SECRET)]]);
writeZip('clean.zip', [
  ['index.html', Buffer.from('<h1>hi</h1>')],
  ['photo.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(2048)])],
]);
writeZip('oversize.zip', [['assets/data.bin', Buffer.alloc(1024 * 1024 + 1)]]);

// Minimal ustar tar with one regular entry.
function writeTar(name: string, entry: string, data: Buffer): void {
  const hdr = Buffer.alloc(512);
  hdr.write(entry, 0, 100, 'utf-8');
  hdr.write('0000644\0', 100, 8, 'ascii');
  hdr.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  hdr.write('00000000000\0', 136, 12, 'ascii');
  hdr.write('        ', 148, 8, 'ascii');
  hdr[156] = '0'.charCodeAt(0);
  hdr.write('ustar\0', 257, 6, 'ascii');
  let sum = 0;
  for (const b of hdr) sum += b;
  hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  fs.writeFileSync(path.join(tmpRoot, name), Buffer.concat([hdr, padded, Buffer.alloc(1024)]));
}
writeTar('evil.tar', 'photo.png', Buffer.from(FAKE_SECRET));
writeTar('clean.tar', 'photo.png', Buffer.alloc(1024, 7));

process.chdir(tmpRoot);

const free = await import('../freeProviders.ts');
const nexus = await import('../nexusTools.ts');
const { allowedChatImageUrl } = await import('../../../src/lib/frontendCore.ts');

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

// --- M3 -------------------------------------------------------------------
await check('M3 acquire at cap fails with busy code (concurrency 1 lane)', () => {
  const slot = free.acquireFreeLaneSlot('env-free-routeway-1');
  assert.strictEqual(slot, 'routeway');
  try {
    assert.strictEqual(free.freeLaneSlotAvailable('routeway'), false);
    assert.throws(
      () => free.acquireFreeLaneSlot('env-free-routeway-2'),
      (err: unknown) => free.isFreeLaneSlotBusyError(err),
    );
  } finally {
    free.releaseFreeLaneSlot(slot);
  }
  // After release the slot is acquirable again (no leak on refusal).
  const again = free.acquireFreeLaneSlot('env-free-routeway-1');
  assert.strictEqual(again, 'routeway');
  free.releaseFreeLaneSlot(again);
});
await check('M3 cap is the lane concurrency (2), non-free keys hold no slot', () => {
  assert.strictEqual(free.acquireFreeLaneSlot('owner-key-1'), null);
  assert.strictEqual(free.acquireFreeLaneSlot(null), null);
  const a = free.acquireFreeLaneSlot('env-free-zai-1');
  const b = free.acquireFreeLaneSlot('env-free-zai-2');
  try {
    assert.throws(
      () => free.acquireFreeLaneSlot('env-free-zai-1'),
      (err: unknown) => free.isFreeLaneSlotBusyError(err),
    );
  } finally {
    free.releaseFreeLaneSlot(a);
    free.releaseFreeLaneSlot(b);
  }
});
await check('M3 orchestrator rotates on busy without noting a breaker failure', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/agent/apiOrchestrator.ts'), 'utf-8');
  assert.ok(src.includes('isFreeTierKeyId(key.id) && !isFreeLaneSlotBusyError(err)'));
  assert.ok(src.includes('const slot = acquireFreeLaneSlot(args[11]?.id);'));
});

// --- M4 -------------------------------------------------------------------
type ToolRes = Record<string, unknown>;
async function release(assetPath: string): Promise<string> {
  const res = (await nexus.executeNexusTool(
    'github_release',
    { owner: 'o', repo: 'r', tag: 'v1', assetPath },
    { sessionId: 'my-session', pairingId: null },
  )) as ToolRes;
  return String(res.error || '');
}
await check('M4 zip key hidden in photo.png entry is refused', async () => {
  const err = await release('evil-png.zip');
  assert.ok(err.includes('photo.png') && err.includes('key material'), `got: ${err}`);
});
await check('M4 zip key hidden in data.bin entry is refused', async () => {
  const err = await release('evil-bin.zip');
  assert.ok(err.includes('data.bin') && err.includes('key material'), `got: ${err}`);
});
await check('M4 tar key hidden in photo.png entry is refused', async () => {
  const err = await release('evil.tar');
  assert.ok(err.includes('photo.png') && err.includes('key material'), `got: ${err}`);
});
await check('M4 oversize binary entry refuses (size cap, fail closed)', async () => {
  const err = await release('oversize.zip');
  assert.ok(err.includes('too large to inspect'), `got: ${err}`);
});
await check('M4 clean zip/tar with binary entries pass the scan', async () => {
  for (const asset of ['clean.zip', 'clean.tar']) {
    const err = await release(asset);
    assert.ok(!err.includes('key material') && !err.includes('refused'), `${asset} got: ${err}`);
    assert.ok(err.length > 0, `${asset} should fail later (no GitHub token)`);
  }
});

// --- M5 -------------------------------------------------------------------
await check('M5 allowlist keeps app-produced image origins', () => {
  const origin = 'https://site.example';
  assert.strictEqual(allowedChatImageUrl('data:image/jpeg;base64,AAAA', origin), 'data:image/jpeg;base64,AAAA');
  assert.strictEqual(allowedChatImageUrl('data:image/png;base64,AAAA', origin), 'data:image/png;base64,AAAA');
  assert.strictEqual(allowedChatImageUrl('/generated/cat.png', origin), '/generated/cat.png');
  assert.strictEqual(allowedChatImageUrl(`${origin}/generated/cat.png`, origin), `${origin}/generated/cat.png`);
  assert.strictEqual(
    allowedChatImageUrl('blob:https://site.example/1234-uuid', origin),
    'blob:https://site.example/1234-uuid',
  );
  assert.strictEqual(
    allowedChatImageUrl('https://image.pollinations.ai/prompt/cat', origin),
    'https://image.pollinations.ai/prompt/cat',
  );
  assert.strictEqual(
    allowedChatImageUrl('https://images.unsplash.com/photo-1?w=800', origin),
    'https://images.unsplash.com/photo-1?w=800',
  );
});
await check('M5 allowlist drops foreign/smuggled image origins', () => {
  const origin = 'https://site.example';
  for (const bad of [
    'https://evil.example/track.png',
    'http://image.pollinations.ai/prompt/cat',
    'https://image.pollinations.ai.evil.example/x.png',
    'https://user:pass@images.unsplash.com/x.png',
    '//evil.example/track.png',
    '/\\evil.example/track.png',
    'javascript:alert(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'data:image/png;base64,AAAA\nhttps://evil.example',
    'blob:https://evil.example/1234-uuid',
    'generated/cat.png',
    `https://evil.example/${'a'.repeat(3000)}`,
    '',
    123,
    null,
    undefined,
  ]) {
    assert.strictEqual(allowedChatImageUrl(bad, origin), undefined, `must drop: ${String(bad)}`);
  }
});
await check('M5 sanitizeChatMessage applies the allowlist to both fields', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf-8');
  assert.ok(src.includes('const imageUrl = allowedChatImageUrl(value.imageUrl);'));
  assert.ok(src.includes('.map((u) => allowedChatImageUrl(u))'));
});

console.log(`\npass4-m3-m4-m5: ${String(passed)} passed, ${String(failures.length)} failed`);
if (failures.length) process.exit(1);
