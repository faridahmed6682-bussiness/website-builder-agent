// Pass2 F9 regression tests (B16 image / B21 skills / B23 scrubbing
// / B29 Bengali copy). Synthetic values only — no real secrets.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrubKeyMaterial, scrubDeep } from '../keyScrub.ts';
import { sniffImageExt, saveGeneratedImage, reserveGeneratedSlot } from '../generatedImages.ts';
import { matchSkillsForPrompt, getSkillByName } from '../skillsRegistry.ts';
import { inlineSkillFullText } from '../geminiService.ts';
import { isRealPlanResult, truncateToolOutput, createInTurnReadCache } from '../apiOrchestrator.ts';
import { visionCapableChain } from '../vision.ts';
import { imageHeaderDimensions, imagePixelError, isAnimatedImage } from '../../../src/lib/frontendCore.ts';
import { FREE_TIER_CAP_MESSAGES } from '../../../src/lib/freeTier.ts';
import { FREE_TIER_MESSAGES } from '../freeTierCaps.ts';

let checks = 0;
function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => { checks += 1; console.log(`ok ${name}`); });
}

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

await check('B23-H1 authorization Bearer/Basic opaque tokens scrubbed (plain+JSON)', () => {
  for (const s of [
    'Authorization: Bearer ZZZZ1111YYYY2222',
    '{"Authorization":"Bearer ZZZZ1111YYYY2222"}',
    '{"authorization":"Basic ZZZZ1111YYYY2222ZZZZ"}',
    'Authorization: Basic dXNlcjpwYXNzd29yZA==',
  ]) {
    const out = scrubKeyMaterial(s);
    assert.ok(!out.includes('ZZZZ1111') && !out.includes('dXNlcjpw'), `${s} -> ${out}`);
  }
});

await check('B23-M3 shape gaps closed', () => {
  const samples = [
    'ya29.ABCDEFGHIJKLMNOP', '1//0ABCDEFGHIJKLMNOP', 'AKIAIOSFODNN7EXAMPLE',
    'https://x.test/?key=abc123secretvalue&y=1',
    'https://user:hunter2pass@host/x', 'postgres://u:p4ssw0rd@h/db',
    'x-goog-api-key abc123secretvalue', '{"secretKey":"abc123secretvalue"}',
    'Cookie: a=secretvalue1; b=secretvalue2',
    'pplx-abcdefgh12345678', 'npm_abcdefgh12345678',
  ];
  for (const s of samples) {
    const out = scrubKeyMaterial(s);
    assert.ok(!/secretvalue|hunter2pass|p4ssw0rd|ABCDEFGHIJKLMNOP|IOSFODNN/.test(out), `${s} -> ${out}`);
  }
});

await check('B23-M5 ordinary code/prose survives scrubbing', () => {
  for (const s of [
    'task-12345678', 'risk-assessment-2026', 'const token = getToken();',
    'session: true,', 'cookie: "consent"', 'secret: process.env.X',
    'the token is required', 'api key is missing', 'Basic authentication required',
  ]) {
    assert.strictEqual(scrubKeyMaterial(s), s, s);
  }
  assert.ok(!scrubKeyMaterial('api key is abc123secretvalue').includes('secretvalue'));
});

await check('B23-M2 plural env pools scrub per key', () => {
  const prev = process.env.GEMINI_API_KEYS;
  process.env.GEMINI_API_KEYS = 'alpha1111key,beta2222key';
  try {
    assert.ok(!scrubKeyMaterial('echo beta2222key end').includes('beta2222key'));
  } finally {
    if (prev === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prev;
  }
});

await check('B23-H2/L4 scrubDeep scrubs values and keys', () => {
  const out = scrubDeep({ 'Authorization: Bearer ZZZZ1111YYYY2222': ['token=abc123secretvalue'] });
  assert.ok(!JSON.stringify(out).includes('ZZZZ1111'));
  assert.ok(!JSON.stringify(out).includes('secretvalue'));
});

await check('B21-H1 STOP stub does not satisfy plan gate', () => {
  assert.strictEqual(isRealPlanResult('read_skill', {
    instructions: 'STOP — the full text of this skill (server/agent/skills/x/SKILL.md) could not be read',
    fullTextIncluded: false,
  }), false);
  assert.strictEqual(isRealPlanResult('read_skill', {
    instructions: 'real skill text', fullTextIncluded: true,
  }), true);
  assert.strictEqual(isRealPlanResult('read_skill', { instructions: 'inline only skill' }), true);
});

await check('B21-C1 pointer skill inlines real text; bundle copy wired', async () => {
  const skill = getSkillByName('using-superpowers');
  assert.ok(skill);
  const full = await inlineSkillFullText(skill, { maxChars: 16_000 });
  assert.strictEqual(full.fullTextIncluded, true);
  assert.ok(full.instructions.length > 1000);
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf-8')) as {
    scripts: Record<string, string>;
  };
  assert.ok(pkg.scripts['build:api'].includes('copy-skills'));
  assert.ok(pkg.scripts['build:server'].includes('copy-skills'));
  assert.ok(fs.existsSync(path.join(process.cwd(), 'scripts', 'copy-skills.mjs')));
});

await check('B21-H2 read_skill page fits 20k cap with nextOffset visible', async () => {
  const skill = getSkillByName('security-engineer') ?? getSkillByName('using-superpowers');
  assert.ok(skill);
  const page = await inlineSkillFullText(skill, { maxChars: 16_000 });
  const text = truncateToolOutput(page, 'read_skill');
  assert.ok(text.length <= 20_200, `len ${String(text.length)}`);
  if (page.nextOffset !== undefined) {
    assert.ok(text.includes(String(page.nextOffset)), 'nextOffset must survive truncation note');
  }
});

await check('B21-M1 generic single words do not preload junk', () => {
  for (const q of ['optimize my code', 'senior manager', 'railway station']) {
    assert.deepStrictEqual(matchSkillsForPrompt(q, 3, { isBuildOrFix: true }), [], q);
  }
  const shop = matchSkillsForPrompt('make a website for my shop', 3, { isBuildOrFix: true }).map((s) => s.name);
  assert.ok(!shop.includes('zapier-make-patterns'), shop.join(','));
  const bn = matchSkillsForPrompt('আমার দোকানের ওয়েবসাইট বানাও', 3, { isBuildOrFix: true });
  assert.ok(bn.length > 0);
});

await check('B21-L4 read_skill cache alias shapes hit', () => {
  const cache = createInTurnReadCache('s1');
  cache.set('read_skill', { skill: 'frontend-design' }, { instructions: 'x' });
  assert.ok(cache.get('read_skill', { SkillName: 'frontend-design' }));
  assert.strictEqual(cache.get('read_skill', { name: 'list' }), null);
});

await check('B16-L2 structural sniff: tiny real PNG ok, polyglot rejected', () => {
  assert.strictEqual(sniffImageExt(PNG_1PX), 'png');
  assert.ok(PNG_1PX.length < 1024, 'tiny legitimate image under old floor');
  assert.strictEqual(sniffImageExt(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])), null);
  assert.strictEqual(sniffImageExt(Buffer.from('GIF89a' + 'x'.repeat(40))), null, 'no trailer');
});

await check('B16-H1/H2/M3 quota partitions, project copies counted, mutex', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-f9-img-'));
  const prevCwd = process.cwd();
  process.chdir(tmp);
  try {
    const saved = await saveGeneratedImage(PNG_1PX, { sessionId: 'sess.1', owner: false, identityKey: 'pairing-a' });
    // C22-M5 (annotated pin): no identity tag in the public name —
    // image-<uuid>.<ext> for free and owner alike; the index carries
    // the owner/free distinction.
    assert.match(saved.fileName, /^image-[0-9a-f-]{36}\.png$/, saved.fileName);
    assert.ok(saved.projectPath);
    // L4: project dir uses the shared stem rule (dot -> _ + hash).
    const projDirs = fs.readdirSync(path.join(tmp, 'projects'));
    assert.ok(projDirs[0].startsWith('sess_1-'), projDirs.join(','));
    const ownerSaved = await saveGeneratedImage(PNG_1PX, { sessionId: 'owner-sess', owner: true, identityKey: 'owner' });
    assert.match(ownerSaved.fileName, /^image-[0-9a-f-]{36}\.png$/, ownerSaved.fileName);
    // Concurrent saves all land (mutex serialises quota scan+write).
    const many = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      saveGeneratedImage(PNG_1PX, { sessionId: `s${String(i)}`, owner: true, identityKey: `id${String(i)}` })));
    assert.strictEqual(new Set(many.map((m) => m.fileName)).size, 6);
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await check('B16-H1 in-flight fairness: owner lane reserved', () => {
  const r1 = reserveGeneratedSlot('free-a', false);
  const r2 = reserveGeneratedSlot('free-b', false);
  const r3 = reserveGeneratedSlot('free-c', false);
  assert.ok(r1 && r2 && r3);
  assert.strictEqual(reserveGeneratedSlot('free-d', false), null, 'non-owner capped at 3');
  const ownerSlot = reserveGeneratedSlot('owner-x', true);
  assert.ok(ownerSlot, 'owner still gets the 4th slot');
  r1?.(); r2?.(); r3?.(); ownerSlot?.();
});

await check('B16-M7 vision chain capability filter', () => {
  const chain = visionCapableChain([
    'gemini-embedding-001', 'gemini-3.8-flash', 'qwen2.5-vl-72b',
    'nvidia/nemotron-3-ultra-550b-a55b:free', 'auto:smart', 'gemini-2.5-flash-tts',
  ]);
  assert.deepStrictEqual(chain, ['gemini-3.8-flash', 'qwen2.5-vl-72b']);
});

await check('B16-M5 header dimensions + pixel cap + animated detect', () => {
  assert.deepStrictEqual(imageHeaderDimensions(new Uint8Array(PNG_1PX)), { width: 1, height: 1 });
  const bomb = Buffer.from(PNG_1PX);
  bomb.writeUInt32BE(30000, 16);
  bomb.writeUInt32BE(30000, 20);
  assert.ok(imagePixelError(imageHeaderDimensions(new Uint8Array(bomb))));
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(30), Buffer.from([0x21, 0xf9, 0, 0x21, 0xf9])]);
  assert.strictEqual(isAnimatedImage(new Uint8Array(gif)), true);
});

await check('B29 templates: no owner identity, no unconditional phone promise, no placeholders', () => {
  for (const f of ['shopTemplate.ts', 'blogTemplate.ts', 'mediaTemplate.ts', 'templates.ts', 'businessTemplate.ts']) {
    const src = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', f), 'utf-8');
    assert.ok(!src.includes('মেহেদী') && !src.includes('মুনসি'), f);
    assert.ok(!src.includes('@your-handle'), f);
    assert.ok(!/\(নাম বসান\)|\(দুই পরিবারের নাম বসান\)|\(শিক্ষকের নাম বসান\)|\(ইমামের নাম বসান\)/.test(src), f);
  }
  const shop = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', 'shopTemplate.ts'), 'utf-8');
  assert.ok(!shop.includes('অর্ডারটি সংরক্ষিত হয়েছে, দোকানদার ফোনে যোগাযোগ করবেন'));
  assert.ok(shop.includes('শুধু এই ডিভাইসে সংরক্ষিত হয়েছে'));
});

await check('B29-13 sources are NFC-normalized', () => {
  const roots = ['src', 'server'];
  const bad: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== '__tests__' && e.name !== 'skills' && e.name !== 'node_modules') walk(abs);
      } else if (/\.(ts|tsx)$/.test(e.name)) {
        const t = fs.readFileSync(abs, 'utf-8');
        if (t.normalize('NFC') !== t) bad.push(abs);
      }
    }
  };
  for (const r of roots) walk(path.join(process.cwd(), r));
  assert.deepStrictEqual(bad, []);
});

await check('B29-18 free-tier refusal copy in sync client/server', () => {
  for (const code of Object.keys(FREE_TIER_MESSAGES) as Array<keyof typeof FREE_TIER_MESSAGES>) {
    assert.strictEqual(FREE_TIER_CAP_MESSAGES[code], FREE_TIER_MESSAGES[code].bn, code);
  }
});

console.log(`\n${String(checks)} checks passed — test-pass2-f9`);
