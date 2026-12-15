// App build-verify bridge (audit pass 4/5 parity): owner-only worker
// verify for the Android app. Injected identity/verify seams — no
// Firebase, no worker, no build execution in this test.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  isSafeAppVerifyPath,
  parseAppVerifyFiles,
  registerAppVerifyRoutes,
} from '../../worker/appVerifyRoutes.ts';
import { apiGuardFamily } from '../auditPass1Guards.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
let checks = 0;
const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const b64 = (s: string): string => Buffer.from(s, 'utf-8').toString('base64');
const goodFiles = [
  { path: 'package.json', contentB64: b64('{"scripts":{"build":"vite build"}}') },
  { path: 'src/App.tsx', contentB64: b64('export default function App(){return null}') },
];

await check('path fence: traversal, absolute, secret shapes refused', () => {
  for (const bad of ['../x.ts', '/etc/passwd', 'src/../../x', '.env', 'a/.env.local',
    'key.pem', 'id_rsa', '.ssh/config', 'src/secret.ts', 'a\\b.ts', '', 'a//b.ts']) {
    assert.strictEqual(isSafeAppVerifyPath(bad), false, bad);
  }
  for (const good of ['package.json', 'src/App.tsx', '.env.example', 'vite.config.ts']) {
    // .env.example is refused by the .env. prefix rule — deliberate:
    // the app must not ship env files to verify at all.
    assert.strictEqual(isSafeAppVerifyPath(good), good !== '.env.example', good);
  }
});

await check('payload validation: caps, duplicates, base64, package.json', () => {
  assert.strictEqual(parseAppVerifyFiles(goodFiles).ok, true);
  assert.strictEqual(parseAppVerifyFiles([]).ok, false);
  assert.strictEqual(parseAppVerifyFiles([{ path: 'src/a.ts', contentB64: b64('x') }]).ok, false);
  assert.strictEqual(parseAppVerifyFiles([...goodFiles, goodFiles[0]]).ok, false);
  assert.strictEqual(parseAppVerifyFiles([
    { path: 'package.json', contentB64: 'not!!base64' },
  ]).ok, false);
  const many = Array.from({ length: 401 }, (_, i) => ({
    path: i === 0 ? 'package.json' : `src/f${String(i)}.ts`, contentB64: b64('x'),
  }));
  const capped = parseAppVerifyFiles(many);
  assert.strictEqual(capped.ok, false);
  assert.strictEqual((capped as { status?: number }).status, 413);
});

// Route behaviour with injected seams.
let identityMode: 'owner' | 'visitor' | 'signed-out' = 'owner';
let verifyResult: unknown = {
  exitCode: 0, stdout: 'built', stderr: '', stdoutCapped: 'built',
  stderrCapped: '', durationMs: 123,
};
let verifyCalls = 0;
let hangUntilAbort = false;
let sawAbortSignal = false;
const app = express();
app.use(express.json({ limit: '10mb' }));
registerAppVerifyRoutes(app, {
  identity: () => Promise.resolve(identityMode === 'signed-out'
    ? { identity: null, pairingId: null, pairingBoundToUid: false, bearerRejected: false }
    : {
        identity: {
          uid: 'u1', email: 'owner@example.com',
          isOwner: identityMode === 'owner',
        },
        pairingId: null, pairingBoundToUid: false, bearerRejected: false,
      }),
  verify: async (_job: unknown, opts?: { signal?: AbortSignal }) => {
    verifyCalls += 1;
    if (hangUntilAbort) {
      sawAbortSignal = Boolean(opts?.signal);
      await new Promise<void>((resolve) => {
        if (opts?.signal?.aborted) resolve();
        else opts?.signal?.addEventListener('abort', () => { resolve(); }, { once: true });
      });
      return null;
    }
    return verifyResult as never;
  },
});
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const address = server.address();
assert.ok(address && typeof address === 'object');
const base = `http://127.0.0.1:${String(address.port)}`;
async function post(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}/api/verify/build`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

await check('owner: worker result returned, verify called once', async () => {
  identityMode = 'owner';
  const before = verifyCalls;
  const r = await post({ files: goodFiles });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.ok, true);
  assert.strictEqual(r.json.exitCode, 0);
  assert.strictEqual(verifyCalls, before + 1);
});

await check('visitor: 403 and verify never runs (build = code execution)', async () => {
  identityMode = 'visitor';
  const before = verifyCalls;
  const r = await post({ files: goodFiles });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(verifyCalls, before);
});

await check('signed out: 401 and verify never runs', async () => {
  identityMode = 'signed-out';
  const before = verifyCalls;
  const r = await post({ files: goodFiles });
  assert.strictEqual(r.status, 401);
  assert.strictEqual(verifyCalls, before);
});

await check('owner + secret path: 400 before verify', async () => {
  identityMode = 'owner';
  const before = verifyCalls;
  const r = await post({
    files: [...goodFiles, { path: '.env', contentB64: b64('X=1') }],
  });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(verifyCalls, before);
});

await check('worker unavailable (null): honest 503, no local fallback', async () => {
  identityMode = 'owner';
  verifyResult = null;
  const r = await post({ files: goodFiles });
  assert.strictEqual(r.status, 503);
});

await check('client disconnect aborts worker call and frees the slot', async () => {
  identityMode = 'owner';
  verifyResult = {
    exitCode: 0, stdout: 'built', stderr: '', stdoutCapped: 'built',
    stderrCapped: '', durationMs: 1,
  };
  hangUntilAbort = true;
  const controller = new AbortController();
  const pending = fetch(`${base}/api/verify/build`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ files: goodFiles }),
    signal: controller.signal,
  }).catch(() => null);
  // Let the route reach the hanging verify, then drop the socket
  // (the app timeout/cancel shape).
  await new Promise((resolve) => setTimeout(resolve, 150));
  controller.abort();
  await pending;
  hangUntilAbort = false;
  assert.strictEqual(sawAbortSignal, true);
  // Slot freed: the next owner verify runs instead of 409 (poll
  // briefly — socket close processing is async server-side).
  let status = 0;
  for (let i = 0; i < 20 && status !== 200; i += 1) {
    status = (await post({ files: goodFiles })).status;
    if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.strictEqual(status, 200);
});

await check('wiring: heavy guard + registration + scoped parser', () => {
  assert.strictEqual(apiGuardFamily('/api/verify/build', 'POST'), 'heavy');
  const serverSrc = readFileSync(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  assert.ok(serverSrc.includes('registerAppVerifyRoutes(app);'));
  assert.ok(serverSrc.includes("app.post('/api/verify/build', largeBodyGuard"));
});

server.close();
if (failures.length > 0) {
  console.error(`\napp-verify-route: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
} else {
  console.log(`\napp-verify-route: ${String(checks)}/${String(checks)} checks passed`);
}
