// AUDIT PASS2 F7b — regression pins for B13 (Dashboard/Keys) + B27
// (Firebase client auth). Run: npx tsx src/lib/__tests__/test-audit-pass2-f7b.ts
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bulkKeyHint, formatRetryIn, ownPoolKeys } from '../../components/Dashboard.tsx';
import {
  clearSignedOutIntent,
  hasSignedOutIntent,
  markSignedOutIntent,
  withAuthTimeout,
} from '../useGoogleAuth.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0;
function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve(fn()).then(() => {
    passed += 1;
    console.log(`ok - ${name}`);
  });
}

const key = (source: string) => ({
  id: source, name: source, provider: 'gemini', source, status: 'live', uses: 0,
});

// B13-H1: signed-in pool keys are own keys (toggle + note).
await check('ownPoolKeys counts pool/secrets/dashboard, not env', () => {
  assert.strictEqual(ownPoolKeys([key('pool')]).length, 1);
  assert.strictEqual(ownPoolKeys([key('secrets'), key('dashboard'), key('env')]).length, 2);
  assert.strictEqual(ownPoolKeys([key('env')]).length, 0);
});

// B13-L1/L4 helpers.
await check('formatRetryIn never renders raw 30-day seconds', () => {
  assert.strictEqual(formatRetryIn(45), '45s');
  assert.strictEqual(formatRetryIn(3600), '1h');
  assert.strictEqual(formatRetryIn(2_592_000), '30d');
  assert.strictEqual(formatRetryIn(0), '');
});
await check('bulkKeyHint hides unrecognized/short secrets', () => {
  assert.strictEqual(bulkKeyHint('hunter2password', false), '…');
  assert.strictEqual(bulkKeyHint('AIza', true), '…');
  assert.strictEqual(bulkKeyHint('AIzaSyExampleKeyValue', true), 'AIza…');
});

// B27-M6: intent mirror survives throwing storage.
await check('signed-out intent mirror with blocked storage', () => {
  const throwing = {
    getItem(): string | null { throw new Error('blocked'); },
    setItem(): void { throw new Error('blocked'); },
    removeItem(): void { throw new Error('blocked'); },
  };
  markSignedOutIntent(throwing);
  assert.strictEqual(hasSignedOutIntent(throwing), true);
  clearSignedOutIntent(throwing);
  assert.strictEqual(hasSignedOutIntent(throwing), false);
  // Working storage still round-trips.
  const mem = new Map<string, string>();
  const store = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); },
  };
  markSignedOutIntent(store);
  assert.strictEqual(hasSignedOutIntent(store), true);
  clearSignedOutIntent(store);
  assert.strictEqual(hasSignedOutIntent(store), false);
});

// B27-M3: bounded Firebase promise.
await check('withAuthTimeout resolves fallback for a hung promise', async () => {
  const hung = new Promise<string>(() => {});
  assert.strictEqual(await withAuthTimeout<string | undefined>(hung, 20, undefined), undefined);
  assert.strictEqual(await withAuthTimeout(Promise.resolve('tok'), 1000, 'x'), 'tok');
});

// Source pins for behaviour that needs a browser/Firebase to run.
await check('B27-H1 token re-checked after await', () => {
  const auth = read('src/lib/useGoogleAuth.ts');
  const idx = auth.indexOf('const token = await withAuthTimeout');
  assert.ok(idx > 0);
  const after = auth.slice(idx, idx + 600);
  assert.ok(after.includes('hasSignedOutIntent()'));
  assert.ok(after.includes('currentUser?.uid !== fbUser.uid'));
});
await check('B27-M1/M2 transient exchange + disconnect 5xx keep session/intent', () => {
  const auth = read('src/lib/useGoogleAuth.ts');
  assert.ok(auth.includes('TransientExchangeError'));
  assert.ok(auth.includes("res.status !== 400 && res.status !== 401 && res.status !== 403"));
  assert.ok(auth.includes('const definitive = res.status >= 400 && res.status < 500'));
});
await check('B27-M4/M5/L2/L4 alignment retry, force-refresh, chooser, bound', () => {
  const auth = read('src/lib/useGoogleAuth.ts');
  assert.ok(auth.includes('alignmentTransient'));
  assert.ok(auth.includes('getIdToken(true)'));
  assert.ok(auth.includes("prompt: 'select_account'"));
  assert.ok(auth.includes('alignmentFailuresRef.current.count < 3'));
  assert.ok(auth.includes('onIdTokenChanged(auth, () => {'));
  assert.ok(auth.includes('settleTimer'));
});
await check('B27-M8 firebase app full-config match', () => {
  const fb = read('src/lib/firebaseClient.ts');
  assert.ok(fb.includes('configMatches'));
  assert.ok(fb.includes('isFirebaseInitFailed'));
  assert.ok(!fb.includes("app.options.projectId === firebaseConfig.projectId)"));
});
await check('B13-H2/H3 pool delete + identity guard + disabled sign-in', () => {
  const dash = read('src/components/Dashboard.tsx');
  assert.ok(dash.includes("k.source === 'dashboard' || k.source === 'pool'"));
  assert.ok(dash.includes('capturedUid'));
  assert.ok(dash.includes('disabled={addingKey || bulkBusy || keyMutationBusy}'));
  assert.ok(dash.includes('encodeURIComponent(id)'));
});
await check('B13-H4/M2/M9 429 fallback, bulk backoff, draft clear', () => {
  const secrets = read('src/components/SecretsModal.tsx');
  assert.ok(secrets.includes('res.status === 403 || res.status === 429'));
  assert.ok(secrets.includes('prevIdentityRef'));
  const dash = read('src/components/Dashboard.tsx');
  assert.ok(dash.includes("res.headers.get('Retry-After')"));
  assert.ok(dash.includes('parseJsonSafe(res)'));
});
await check('B13-M1/M10 server duplicate/format/loop-cap before verify', () => {
  const server = read('server.ts');
  const batchIdx = server.indexOf('isRouterKeyDuplicate(provider, rawKey');
  const verifyIdx = server.indexOf('verifyRouterKey(cand.provider');
  assert.ok(batchIdx > 0 && verifyIdx > batchIdx);
  assert.ok(server.includes('acquireVerifyLoop(req)'));
  assert.ok(server.includes('batchVerifyThrottleCheck(req, 1)'));
  assert.ok(server.includes('agentUsageSummary(ownerKeyForPairing(resolvePairingId(req)), await googleSubForRequest(req))'));
});
await check('B13-M3/M4/M5/M6 keys.ts dedupe/gate/recover/env-id', () => {
  const keys = read('server/router/keys.ts');
  assert.ok(keys.includes('bestByValue'));
  assert.ok(keys.includes('isKeyOverDailyBudget(provider, apiKey'));
  assert.ok(keys.includes('sameNamespace'));
  assert.ok(keys.includes('stableEnvKeyId(provider, value)'));
  assert.ok(keys.includes('isRouterKeyDuplicate'));
});

console.log(`\n${String(passed)} checks passed`);
