// Pass3 F9 regression tests (C16 image / C21 skills / C23 scrubbing
// / C29 Bengali copy). Synthetic values only — no real secrets.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrubKeyMaterial, scrubDeep, routeErrorStatus } from '../keyScrub.ts';
import { sniffImageExt, saveGeneratedImage, generatedSessionTag } from '../generatedImages.ts';
import { matchSkillsForPrompt, getSkillByName } from '../skillsRegistry.ts';
import { inlineSkillFullText, modelPathWriteDenied } from '../geminiService.ts';
import { isRealPlanResult, createInTurnReadCache } from '../apiOrchestrator.ts';
import { isVisionCapableModel } from '../modelChain.ts';
import { imagePixelError, jpegExifOrientation } from '../../../src/lib/frontendCore.ts';
import { freeTierBannerCopy } from '../../../src/lib/freeTier.ts';

let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  checks += 1;
  console.log(`ok ${name}`);
}

const V = 'ZZZZ' + '1111YYYY2222';
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

// ---- C23-H1: scrubDeep fails closed -------------------------------------
await check('C23-H1 scrubDeep depth/node/class/circular fail closed', () => {
  let deep: Record<string, unknown> = { t: `Bearer ${V}` };
  for (let i = 0; i < 40; i++) deep = { a: deep };
  assert.ok(!JSON.stringify(scrubDeep(deep)).includes(V), 'deep nest leaks');
  const big: Record<string, unknown> = {};
  for (let i = 0; i < 5000; i++) big[`k${String(i)}`] = 'v';
  big.last = `Bearer ${V}`;
  assert.ok(!JSON.stringify(scrubDeep(big)).includes(V), '5000-node leaks');
  class Holder { t = `Bearer ${V}`; }
  assert.ok(!JSON.stringify(scrubDeep(new Holder())).includes(V), 'class instance leaks');
  const circ: Record<string, unknown> = { t: `Bearer ${V}` };
  circ.self = circ;
  const circOut = JSON.stringify(scrubDeep(circ));
  assert.ok(!circOut.includes(V) && circOut.includes('[circular]'));
  const collision = scrubDeep({ [`token=${V}`]: 1, 'token=CCCC3333DDDD4444': 2 }) as Record<string, unknown>;
  assert.strictEqual(Object.keys(collision).length, 2, 'key collision drops a value');
});

// ---- C23-H2/M2/L5: prefixed/compound names, schemes, URL shapes ---------
await check('C23-H2 prefixed/compound/Set-Cookie/scheme leaks closed', () => {
  const samples = [
    `WORKER_SHARED_SECRET=${V}`, `MY_CUSTOM_API_KEY=${V}`, `GSC_REFRESH_TOKEN=${V}`,
    `aws_secret_access_key = ${V}`, `Set-Cookie: sid=${V}; Path=/`,
    `{"id_token":"${V}"}`, `{"sessionToken":"${V}"}`, `{"secretAccessKey":"${V}"}`,
    `{"webhookSecret":"${V}"}`, `{"signingSecret":"${V}"}`, `{"accessKeyId":"${V}"}`,
    `{"private_key_id":"${V}"}`, `X-Auth: ${V}`, `X-Session-Id: ${V}`,
    `X-CSRF-Token: ${V}`, `passphrase: ${V}`,
    `Authorization: ApiKey ${V}`, `Authorization: Negotiate ${V}`,
    `Authorization: Digest username="u", response="${V}"`,
    `Authorization: Hawk id="1", mac="${V}"`,
    `https://x.test/?sig=${V}`, `https://x.test/?X-Amz-Signature=${V}`,
    `https://x.test/#id_token=${V}`, 'redis://:p4ssw0rd99@host:6379',
    `https://${V}${V}@github.com/u/r.git`, 'curl -u admin:p4ssw0rd99 https://x.test',
    `machine h login u password ${V}`, `Authorization%3A%20Bearer%20${V}`,
    '{"password":"hunter2"}', 'Bearer abc123',
  ];
  for (const s of samples) {
    const out = scrubKeyMaterial(s);
    assert.ok(!out.includes(V) && !out.includes('hunter2') && !out.includes('p4ssw0rd99')
      && !out.includes('abc123'), `${s} -> ${out}`);
  }
});

await check('C23-M5 placeholders/prose survive scrubbing', () => {
  for (const s of [
    'const apiKey = "your-api-key-here";',
    'document.cookie = "theme=dark; path=/";',
    'Bearer authentication is used here',
    'https://x.test/?key=keyboard-shortcuts',
    'Cookie: consent=yes; theme=dark',
    'const token = getToken();', 'session: true,', 'api key is missing',
  ]) {
    assert.strictEqual(scrubKeyMaterial(s), s, s);
  }
  assert.ok(!scrubKeyMaterial('Authorization: Bearer ${token}').includes('${token}') === false);
});

await check('C23-M1 GSC exact value + SA JSON fragments not over-scrubbed', () => {
  const prevGsc = process.env.GSC_REFRESH_TOKEN;
  const prevSa = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  process.env.GSC_REFRESH_TOKEN = 'gsc-refresh-value-1234';
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
    type: 'service_account', project_id: 'demo-proj', private_key: 'sa-private-value-9876',
  });
  try {
    assert.ok(!scrubKeyMaterial('echo gsc-refresh-value-1234 end').includes('gsc-refresh'));
    assert.ok(!scrubKeyMaterial('echo sa-private-value-9876 end').includes('sa-private'));
    assert.strictEqual(
      scrubKeyMaterial('{"type":"service_account","project_id":"demo-proj"}'),
      '{"type":"service_account","project_id":"demo-proj"}',
    );
  } finally {
    if (prevGsc === undefined) delete process.env.GSC_REFRESH_TOKEN; else process.env.GSC_REFRESH_TOKEN = prevGsc;
    if (prevSa === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON; else process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevSa;
  }
});

await check('C23-L2 declared status wins over message wording', () => {
  const err = Object.assign(new Error('invalid upstream response'), { status: 502 });
  assert.strictEqual(routeErrorStatus(err), 502);
  assert.strictEqual(routeErrorStatus(new Error('thing not found')), 404);
});

// ---- C16-H1/H2/M1/M3/L5: image store ------------------------------------
await check('C16-H2 junk in generated/ does not poison quota; project copy kept', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-p3-img-'));
  const prevCwd = process.cwd();
  process.chdir(tmp);
  try {
    // Junk files (visitor write_to_file shape) in a project generated/.
    const junkDir = path.join(tmp, 'projects', 'visitor1', 'generated');
    fs.mkdirSync(junkDir, { recursive: true });
    for (let i = 0; i < 20; i++) {
      fs.writeFileSync(path.join(junkDir, `junk${String(i)}.bin`), Buffer.alloc(1024 * 1024));
    }
    const saved = await saveGeneratedImage(PNG_1PX, { sessionId: 'sess-a', owner: false, identityKey: 'pairing-a' });
    assert.ok(saved.fileName.startsWith('image-f-'), saved.fileName);
    assert.ok(saved.projectPath);
    // 16-hex identity tag (C16-L5).
    assert.ok(/^image-f-[0-9a-f]{16}-/.test(saved.fileName), saved.fileName);
    assert.strictEqual(generatedSessionTag('x').length, 16);
    // Old project copy (past TTL) is NOT pruned (C16-M1); old public
    // copy IS pruned.
    const projFile = path.join(tmp, 'projects', fs.readdirSync(path.join(tmp, 'projects'))
      .find((d) => d.startsWith('sess-a') || d.startsWith('sess_a')) ?? '', 'generated', saved.fileName);
    const old = new Date(Date.now() - 8 * 24 * 3600_000);
    if (fs.existsSync(projFile)) fs.utimesSync(projFile, old, old);
    const pubFile = path.join(tmp, 'public', 'generated', saved.fileName);
    fs.utimesSync(pubFile, old, old);
    await saveGeneratedImage(PNG_1PX, { sessionId: 'sess-b', owner: true, identityKey: 'owner' });
    assert.ok(!fs.existsSync(pubFile), 'public copy TTL-pruned');
    if (fs.existsSync(path.dirname(projFile))) {
      assert.ok(fs.existsSync(projFile), 'project copy survives TTL');
    }
    // Model writes into generated/ are refused (C16-H2).
    assert.strictEqual(modelPathWriteDenied('projects/visitor1/generated/junk.bin', undefined), true);
    assert.strictEqual(modelPathWriteDenied('projects/visitor1/index.html', undefined), false);
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await check('C16-M3 daily counter survives delete; M4 pixel cap; L1 exact trailer', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-p3-img2-'));
  const prevCwd = process.cwd();
  process.chdir(tmp);
  try {
    for (let i = 0; i < 20; i++) {
      const s = await saveGeneratedImage(PNG_1PX, { sessionId: `s${String(i)}`, owner: false, identityKey: 'pairing-cap' });
      fs.unlinkSync(path.join(tmp, 'public', 'generated', s.fileName));
    }
    await assert.rejects(
      saveGeneratedImage(PNG_1PX, { sessionId: 's99', owner: false, identityKey: 'pairing-cap' }),
      /Daily free-image limit/,
    );
    // Pixel bomb: header declares 30000x30000.
    const bomb = Buffer.from(PNG_1PX);
    bomb.writeUInt32BE(30000, 16);
    bomb.writeUInt32BE(30000, 20);
    await assert.rejects(
      saveGeneratedImage(bomb, { sessionId: 'sx', owner: true, identityKey: 'owner' }),
      /dimensions/,
    );
    // WebP polyglot tail rejected; tiny GIF accepted shape-wise.
    const webp = Buffer.concat([
      Buffer.from('RIFF'), Buffer.from([16, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(8),
    ]);
    assert.strictEqual(sniffImageExt(webp), 'webp');
    assert.strictEqual(sniffImageExt(Buffer.concat([webp, Buffer.from('<script>')])), null);
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await check('C16-M4/L3/L4 frontend fail-closed, vision segments, EXIF', () => {
  assert.ok(imagePixelError(null), 'unknown header fails closed');
  assert.strictEqual(isVisionCapableModel('qwen2.5-vl-72b'), true);
  assert.strictEqual(isVisionCapableModel('gemini-3.8-flash'), true);
  assert.strictEqual(isVisionCapableModel('revision-helper-7b'), false);
  assert.strictEqual(isVisionCapableModel('text-visionary-7b'), false);
  assert.strictEqual(jpegExifOrientation(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])), null);
});

// ---- C21 -----------------------------------------------------------------
await check('C21-M1 Bengali suffix triggers match', () => {
  const cases: Array<[string, string]> = [
    ['ওয়েবসাইটটা ঠিক করো', 'frontend-design'],
    ['দোকানটা আপডেট করো', 'bd-shop-frontend'],
    ['হোমপেজটা বদলাও', 'frontend-design'],
    ['ব্যানারটা বানাও', 'image-generation'],
    ['অর্ডারগুলো দেখাও', 'bd-shop-frontend'],
    ['পণ্যগুলো যোগ করো', 'bd-shop-frontend'],
    ['সাইটটা বানাও', 'frontend-developer'],
  ];
  for (const [q, want] of cases) {
    const got = matchSkillsForPrompt(q, 3, { isBuildOrFix: true }).map((s) => s.name);
    assert.ok(got.includes(want), `${q} -> ${got.join(',')}`);
  }
});

await check('C21-M2/M3 false preloads down, domain vocabulary up', () => {
  for (const q of ['clean my room', 'actions speak louder', 'motion sickness',
    'generation gap', 'templates for birthday', 'video editing', 'summarize this']) {
    assert.deepStrictEqual(matchSkillsForPrompt(q, 3, { isBuildOrFix: true }), [], q);
  }
  const domain: Array<[string, string]> = [
    ['ডাটাবেস বানাও', 'database-design'], ['লগইন সিস্টেম বানাও', 'auth-integration-engineer'],
    ['পেমেন্ট যোগ করো', 'payment-integration'], ['চ্যাটবট বানাও', 'agent-messaging'],
    ['বাগ ফিক্স করো', 'systematic-debugging'], ['অ্যাডমিন প্যানেল বানাও', 'shadcn-admin-dashboard'],
    ['login page', 'auth-integration-engineer'], ['whatsapp bot', 'agent-messaging'],
    ['make a website for my shop', 'bd-shop-frontend'],
  ];
  for (const [q, want] of domain) {
    const got = matchSkillsForPrompt(q, 3, { isBuildOrFix: true }).map((s) => s.name);
    assert.ok(got.includes(want), `${q} -> ${got.join(',')}`);
  }
  assert.deepStrictEqual(
    matchSkillsForPrompt('আমার দোকানের হিসাব', 3, { isBuildOrFix: false }), [],
  );
});

await check('C21-M4 overflow page is not a plan read; M5 cache not poisoned', async () => {
  const skill = getSkillByName('security-engineer');
  assert.ok(skill);
  const overflow = await inlineSkillFullText(skill, { offset: 999_999, maxChars: 16_000 });
  assert.strictEqual(overflow.pageChars, 0);
  assert.strictEqual(isRealPlanResult('read_skill', { ...overflow }), false);
  const eof = await inlineSkillFullText(skill, { offset: Number.POSITIVE_INFINITY, maxChars: 16_000 });
  assert.strictEqual(eof.pageChars, 0);
  const cache = createInTurnReadCache('s1');
  cache.set('read_skill', { skill: 'ponytail' }, {
    instructions: 'STOP — the full text of this skill (server/agent/skills/x/SKILL.md) could not be read',
    fullTextIncluded: false,
  });
  assert.strictEqual(cache.get('read_skill', { SkillName: 'ponytail' }), null, 'STOP retry must re-read');
  cache.set('read_skill', { skill: 'Ponytail' }, { instructions: 'real text', fullTextIncluded: true, pageChars: 100 });
  assert.ok(cache.get('read_skill', { SkillName: 'ponytail', SkillOffset: 0.7 }), 'canonical name/offset');
});

await check('C21-L1 copy-skills cleans dst; build:worker copies', () => {
  const script = fs.readFileSync(path.join(process.cwd(), 'scripts', 'copy-skills.mjs'), 'utf-8');
  assert.ok(script.includes('rmSync(dst'), 'dst cleaned before copy');
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf-8')) as {
    scripts: Record<string, string>;
  };
  assert.ok(pkg.scripts['build:worker'].includes('copy-skills'));
  assert.ok(pkg.scripts['build:api'].includes('copy-skills'));
});

// ---- C29 -----------------------------------------------------------------
await check('C29-M1/M2/M3 templates: no owner identity, no unconditional promise', () => {
  const tpl = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', 'templates.ts'), 'utf-8');
  for (const bad of ['Mehedi Hasan', 'Munsi Store', 'Crochet', '(your email here)',
    'লঞ্চের দিন আপনাকেই প্রথম জানানো হবে', 'ভর্তির বিষয়ে শীঘ্রই ফোন করা হবে',
    'আপনার উপস্থিতির অপেক্ষায় থাকব', 'Real client words go here — never write an invented quote. Add',
    'নিজের নাম ও পরিচয় এখানে বসান']) {
    assert.ok(!tpl.includes(bad), `templates still contain: ${bad}`);
  }
  const blog = fs.readFileSync(path.join(process.cwd(), 'src', 'lib', 'blogTemplate.ts'), 'utf-8');
  assert.ok(!blog.includes('নিজের নাম ও পরিচয় এখানে বসান'));
  assert.ok(!blog.includes('অনলাইন থেকে এখন নিয়মিত অর্ডার আসে'));
});

await check('C29-L1 Pollinations disclosure in both banner states', () => {
  const withLanes = freeTierBannerCopy(
    { trainingLanes: ['lane-a'] } as Parameters<typeof freeTierBannerCopy>[0], false,
  );
  assert.ok(withLanes.body.includes('Pollinations'));
  const without = freeTierBannerCopy(null, false);
  assert.ok(without.body.includes('Pollinations'));
});

console.log(`test-pass3-f9: ${String(checks)} checks passed`);
