// Audit Pass2 F4 regression tests (B05 tools/exec, B10 GitHub,
// B17 search/fetch SSRF). Standalone: exit 0 pass, non-zero fail.
// Run: npx tsx server/agent/__tests__/test-pass2-f4-tools-github-search.ts
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let checks = 0;
const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try { await fn(); } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const ssrf = await import('../ssrfFetch.ts');
await check('B17-L1 special-purpose ranges', () => {
  for (const ip of ['192.88.99.1', '192.175.48.1', '2001:20::1', '2001:10::1',
    '3fff::1', '5f00::1', '400::1', '2001:1::1', '2620:4f::1']) {
    assert.equal(ssrf.isPrivateOrReservedIp(ip), true, ip);
  }
  assert.equal(ssrf.isPrivateOrReservedIp('2606:4700:4700::1111'), false);
  assert.equal(ssrf.isPrivateOrReservedIp('8.8.8.8'), false);
});
await check('B17-L2 redactUrlForLog', () => {
  const out = ssrf.redactUrlForLog('https://user:pw@example.com/x?token=abc123&ok=1&sig=zz');
  assert.ok(!out.includes('abc123') && !out.includes('pw@') && !out.includes('sig=zz'), out);
  assert.ok(out.includes('ok=1'), out);
});
await check('B17-M1 jina strips signed query', async () => {
  const r = await ssrf.jinaReaderUrl('https://example.com/page?token=abc123&expires=99&ok=1');
  assert.ok(!('refusal' in r), JSON.stringify(r));
  if (!('refusal' in r)) {
    assert.ok(!r.url.includes('abc123') && !r.url.includes('expires'), r.url);
  }
});

const orch = await import('../apiOrchestrator.ts');
await check('B17-H1 provider endpoint SSRF refusals', async () => {
  await assert.rejects(() => orch.providerEndpointFetch('custom',
    'https://169.254.169.254/latest/meta-data/', { method: 'POST' }, 'https://169.254.169.254'));
  await assert.rejects(() => orch.providerEndpointFetch('custom',
    'http://127.0.0.1:3000/api/x', { method: 'POST' }, 'http://127.0.0.1:3000'));
  await assert.rejects(() => orch.providerEndpointFetch('custom',
    'https://127.0.0.1:8443/v1/chat/completions', { method: 'POST' }, 'https://127.0.0.1:8443'));
  await assert.rejects(() => orch.providerEndpointFetch('custom',
    'http://example.com/v1/chat/completions', { method: 'POST' }, 'http://example.com'));
});

const gem = await import('../geminiService.ts');
const base = path.join(process.cwd(), 'projects', 'sess_test');
await check('B05-H1 command guard bypass spellings', () => {
  const bad = [
    "cat da''ta/chats/x.json",
    "cat .e''nv",
    'cat d*/chats/x.json',
    'cat .e*',
    'cat \\/etc\\/passwd',
    'cat ..\\/..\\/data/chats/x.json',
    'cd $HOME; cat .ssh/id_rsa',
    'cd ${HOME} && ls',
    'pushd $HOME',
    'cd ~; ls',
    'cd -; ls',
    'popd; ls',
    'cat $SECRET_FILE',
    'cat ../../data/chats/x.json',
  ];
  for (const cmd of bad) {
    assert.ok(gem.blockedCommandReason(cmd, base, 'legacy'), cmd);
  }
  for (const cmd of ['ls -la', 'npm run build', 'echo $PORT', 'cat src/index.ts', 'ls *.ts']) {
    assert.equal(gem.blockedCommandReason(cmd, base, 'legacy'), null, cmd);
  }
});
await check('B05-M1 inline-code misses', () => {
  const bad = [
    "python3.12 -c \"import os; print(os.getcwd())\"",
    "awk 'BEGIN{system(\"cat /etc/passwd\")}'",
    "lua -e \"os.execute('id')\"",
    "Rscript -e \"system('id')\"",
    'find . -exec cat {} \\;',
    'find . -delete',
    'ls | xargs cat',
    'tar --to-command=cat -xf a.tar',
    "sed -e 'e cat /etc/passwd' file.txt",
  ];
  for (const cmd of bad) {
    assert.ok(gem.blockedCommandReason(cmd, base, 'legacy'), cmd);
  }
});
await check('B17-H2 preview asset gate', () => {
  const page = 'http://127.0.0.1:3000/projects/sess1/index.html';
  const ctx = { sessionId: 'sess1', pairingId: 'p1' } as never;
  assert.equal(gem.previewAssetRefusal('http://127.0.0.1:3000/projects/sess1/app.js', page, ctx), null);
  for (const u of [
    'http://127.0.0.1:3000/api/secrets',
    'http://127.0.0.1:9999/projects/sess1/app.js',
    'http://127.0.0.1:3000/projects/other/app.js',
    'https://evil.example.com/projects/sess1/app.js',
  ]) {
    assert.ok(gem.previewAssetRefusal(u, page, ctx), u);
  }
  // protocol-relative + backslash refs resolve cross-origin/port
  const protoRel = new URL('//127.0.0.1:9999/api/x', page).toString();
  assert.ok(gem.previewAssetRefusal(protoRel, page, ctx), protoRel);
});
await check('B17-H2 selfFetchHeaders origin pin', () => {
  // Pass3 C17-M2: trust comes from the env origin, not ctx.origin.
  const prevSite = process.env.SITE_URL;
  process.env.SITE_URL = 'https://example.com';
  try {
  const ctx = { pairingId: 'p1', origin: 'https://example.com' } as never;
  assert.ok(gem.selfFetchHeaders('https://example.com/projects/s/index.html', ctx)['x-nexus-pairing']);
  assert.deepEqual(gem.selfFetchHeaders('https://example.com:8443/projects/s/index.html', ctx), {});
  assert.deepEqual(gem.selfFetchHeaders('http://example.com/projects/s/index.html', ctx), {});
  assert.deepEqual(gem.selfFetchHeaders('http://127.0.0.1:9999/projects/s/index.html', ctx), {});
  } finally {
    if (prevSite === undefined) delete process.env.SITE_URL; else process.env.SITE_URL = prevSite;
  }
});
await check('B05-L5 install validation file:/workspaces', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'f4-install-'));
  try {
    await fs.writeFile(path.join(dir, 'package.json'),
      JSON.stringify({ name: 'x', workspaces: ['../outside'] }));
    assert.ok(await gem.validateInstallProject(dir));
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x' }));
    await fs.writeFile(path.join(dir, 'package-lock.json'),
      JSON.stringify({ packages: { 'node_modules/x': { resolved: 'file:/etc/passwd' } } }));
    assert.ok(await gem.validateInstallProject(dir));
    await fs.writeFile(path.join(dir, 'package-lock.json'),
      JSON.stringify({ packages: { 'node_modules/x': { resolved: 'file:./vendor/x' } } }));
    assert.equal(await gem.validateInstallProject(dir), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const gh = await import('../githubPush.ts');
await check('B10-M2 key material shapes (synthetic)', () => {
  const samples = [
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345',
    'gsk_abcdefghijklmnopqrstuvwxyz0123456789',
    'password = "hunter2hunter2"',
    'aws_secret_access_key = abcdefghijklmnopqrstuvwxyz0123456789ABCD',
    '-----BEGIN ENCRYPTED PRIVATE KEY-----',
    '-----BEGIN DSA PRIVATE KEY-----',
    'ghp_abcdefghij1234',
  ];
  for (const sText of samples) assert.equal(gh.containsKeyMaterial(sText), true, sText.slice(0, 24));
  assert.equal(gh.containsKeyMaterial('const x = 1; // hello world'), false);
  const b64 = Buffer.from(samples[0], 'utf-8').toString('base64');
  assert.equal(gh.containsKeyMaterialBase64(b64), true);
  assert.equal(gh.containsKeyMaterialBase64('!!!not-base64!!!'), true, 'undecodable fails closed');
});
await check('B10-L1 branch validator', () => {
  for (const ok of ['main', 'feature/x-1', 'release+hotfix', 'a]b', 'user@host', 'v1.2.3']) {
    assert.equal(gh.isValidGitBranchName(ok), true, ok);
  }
  for (const bad of ['', '-x', '@', 'HEAD', 'a/.b', 'a.lock/b', 'a.', 'a@{b}',
    'a..b', 'a//b', '/a', 'a/', 'a b', 'a~b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b']) {
    assert.equal(gh.isValidGitBranchName(bad), false, bad);
  }
});

console.log(`pass2-f4: ${String(checks - failures.length)}/${String(checks)} checks passed`);
for (const f of failures) console.error(`FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
