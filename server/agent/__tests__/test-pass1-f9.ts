// Pass1 F9 (A16/A21/A23/A29) regression checks.
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { scrubKeyMaterial } from '../keyScrub.ts';
import { sniffImageExt, slicePrompt, reserveGeneratedSlot } from '../generatedImages.ts';
import { isUuidGeneratedName, generatedCacheControl, GENERATED_IMMUTABLE_CACHE_CONTROL } from '../staticCacheHeaders.ts';
import { matchSkillsForPrompt, suggestSkills } from '../skillsRegistry.ts';
import { visionCapableChain, browserVisionChain, gemmaVisionChain } from '../vision.ts';
import { FREE_TIER_MESSAGES } from '../freeTierCaps.ts';

let checks = 0;
const check = (name: string, fn: () => void) => { fn(); checks += 1; console.log(`ok ${name}`); };

// A23-M1 scrubber canaries
check('scrubber covers Pass1 shapes', () => {
  const samples = [
    'sntryu_abcdefgh12345678', 'GOCSPX-abcdefgh1234', 'rnd_abcdefgh1234',
    'sb_secret_abcdefgh1234', 'hf_abcdefgh12345678',
    'refresh_token=abc123secretvalue', 'client_secret=abc123secretvalue',
    'password=hunter2secret', 'token=abc123secretvalue',
    'Authorization: Basic dXNlcjpwYXNzd29yZA==',
    'Cookie: session=abc123secretvalue',
    'api key is abc123secretvalue',
    '-----BEGIN PRIVATE KEY-----\nMIIsecret\n-----END PRIVATE KEY-----',
  ];
  for (const s of samples) {
    const out = scrubKeyMaterial(`failed: ${s} end`);
    assert.ok(!out.includes('secretvalue') && !out.includes('hunter2') && !out.includes('MIIsecret'), `${s} -> ${out}`);
  }
  assert.ok(!scrubKeyMaterial('x custom-shape-value y', ['custom-shape-value']).includes('custom-shape-value'));
});

// A16 image helpers
check('magic-byte sniff + surrogate-safe slice + reservation', () => {
  assert.strictEqual(sniffImageExt(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64')), 'png'); // Pass2 B16-L2: structural sniff
  assert.strictEqual(sniffImageExt(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2])), null, 'prefix-only polyglot rejected');
  assert.strictEqual(sniffImageExt(Buffer.from('<svg onload=alert(1)>')), null);
  assert.strictEqual(sniffImageExt(Buffer.from('<html>nope</html>')), null);
  const sliced = slicePrompt('a'.repeat(299) + '😀😀', 300);
  assert.ok(!sliced.text.includes('\uFFFD'));
  assert.doesNotThrow(() => encodeURIComponent(sliced.text));
  const r1 = reserveGeneratedSlot('testtag1');
  const r2 = reserveGeneratedSlot('testtag1');
  assert.ok(r1 && r2);
  assert.strictEqual(reserveGeneratedSlot('testtag1'), null);
  r1?.(); r2?.();
});
check('session-tagged generated name is immutable-cached', () => {
  const name = 'image-abcd1234-123e4567-e89b-12d3-a456-426614174000.png';
  assert.ok(isUuidGeneratedName(name));
  assert.strictEqual(generatedCacheControl(`/x/public/generated/${name}`), GENERATED_IMMUTABLE_CACHE_CONTROL);
});

// A21 skills
check('matcher: no false preloads, Bengali + animation match, zero limit', () => {
  assert.deepStrictEqual(matchSkillsForPrompt('write a poem about rain', 3), []);
  assert.deepStrictEqual(matchSkillsForPrompt('I said email again about design', 3), []);
  assert.deepStrictEqual(matchSkillsForPrompt('shop website', 0), []);
  assert.deepStrictEqual(suggestSkills('frontend', 0), []);
  const anim = matchSkillsForPrompt('make a landing page with animation', 3, { isBuildOrFix: true }).map((s) => s.name);
  assert.ok(anim.includes('motion-brew-components'), anim.join(','));
  const bn = matchSkillsForPrompt('আমার দোকানের ওয়েবসাইট বানাও', 3, { isBuildOrFix: true }).map((s) => s.name);
  assert.ok(bn.length > 0, 'Bengali shop prompt matches a skill');
});
check('read_skill budget + list bound are in source', () => {
  const orch = fs.readFileSync(path.join(process.cwd(), 'server/agent/apiOrchestrator.ts'), 'utf-8');
  assert.ok(orch.includes('READ_SKILL_MAX_CHARS = 20_000'));
  assert.ok(orch.includes("toolName === 'read_skill' ? READ_SKILL_MAX_CHARS"));
  const gem = fs.readFileSync(path.join(process.cwd(), 'server/agent/geminiService.ts'), 'utf-8');
  assert.ok(!gem.includes('CODING_SKILLS_REGISTRY.map((s) => s.name).join'));
  assert.ok(gem.includes('SkillQuery'));
});

// A16-M5 vision chains
check('vision chains contain only vision-capable models', () => {
  for (const chain of [browserVisionChain(), gemmaVisionChain()]) {
    assert.ok(chain.every((m) => /gemini|gemma/i.test(m)), chain.join(','));
    assert.ok(!chain.some((m) => m.startsWith('auto:')), chain.join(','));
  }
  assert.deepStrictEqual(
    visionCapableChain(['nvidia/nemotron-3-ultra-550b-a55b:free', 'gemini-3.8-flash', 'auto:smart']),
    ['gemini-3.8-flash'],
  );
});

// A29 copy honesty (server side; client mirror checked by source)
check('free-tier copy makes no false promises', () => {
  const all = Object.values(FREE_TIER_MESSAGES).map((m) => `${m.bn} ${m.en}`).join(' ');
  for (const bad of ['অনেকেই', '১–২ মিনিট', 'অপেক্ষা ছাড়া', '1–2 minutes', 'skip the wait']) {
    assert.ok(!all.includes(bad), `copy still contains ${bad}`);
  }
  const client = fs.readFileSync(path.join(process.cwd(), 'src/lib/freeTier.ts'), 'utf-8');
  assert.ok(client.includes(FREE_TIER_MESSAGES.FREE_TIER_BUSY.bn), 'client BUSY copy mirrors server');
  assert.ok(client.includes(FREE_TIER_MESSAGES.FREE_TIER_DISABLED.bn), 'client DISABLED copy mirrors server');
  assert.ok(!client.includes('যত খুশি মেসেজ'));
});

console.log(`\n${String(checks)} checks passed — test-pass1-f9`);
