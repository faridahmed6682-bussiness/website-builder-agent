// Login-persistence tests: per-identity encrypted cookie profile store.
//
// Run: npx tsx server/agent/__tests__/test-browser-profile.ts
// Exit 0 on pass, non-zero on failure. Uses a temp data dir + an
// in-memory Firestore-mirror fake — the real data/ store and Firestore
// are never touched, and no cookie value is ever printed.
//
// Pins:
//   - Identity scope rule: owner pool / admin -> 'owner', signed-in
//     visitor -> hashed uid scope, signed-out -> pairing scope. (The
//     WIP's single global owner identity is the bug this replaces.)
//   - cookies.txt (incl. #HttpOnly_) + storageState JSON parsing,
//     invalid/expired accounting, worker-shape validation (empty
//     values, bare public suffixes, SameSite=None without Secure).
//   - Encrypted at rest: disk + cloud envelopes contain no cookie
//     value, name, or raw uid/pairing; file mode 0600.
//   - Per-identity isolation: another scope sees an empty profile, and
//     an envelope copied into another scope's slot fails decryption.
//   - Firestore durability: wiping the local data dir (Render redeploy)
//     restores from the cloud envelope; a delete tombstone does not
//     resurrect; an unreachable cloud refuses writes instead of
//     clobbering an unseen profile.
//   - Status view: domains/counts/expiry/storage only (no values).
//   - Restore selection: unexpired only, host-narrowed, subdomain match.
//   - Merge signed-out pairing profile -> uid profile (destination
//     wins, source tombstoned), delete domain/all, re-import replace,
//     expired prune on write, count cap prune.
//   - Capture-on-close cannot resurrect a delete: a tab opened before
//     a whole-profile or domain delete is skipped, a tab opened after
//     captures normally, unknown open time fails closed, and explicit
//     import after delete still lands.
//   - Wiring pins: null pairing never maps to the owner scope in
//     browserProfileScopeForExecCtx (explicit owner pairing / verified
//     admin only, else no restore), and direct/browser-work exec
//     contexts thread googleSub.
//   - Key config: malformed env key fails loudly; production without a
//     durable key refuses to store.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'browser-profile-test-'));
process.env.BROWSER_PROFILE_DATA_DIR = tmp;
delete process.env.BROWSER_PROFILE_ENCRYPTION_KEY;
process.env.KEY_POOL_ENCRYPTION_KEY = 'aa'.repeat(32);
delete process.env.SERVER_AUTH_TOKEN;
delete process.env.RENDER;
delete process.env.NODE_ENV;

const {
  parseCookieImport,
  importBrowserCookieText,
  importBrowserCookies,
  captureBrowserCookies,
  getBrowserProfileStatus,
  getCookiesForRestore,
  deleteBrowserProfile,
  mergeBrowserProfiles,
  cookieMatchesHost,
  browserProfileScopeId,
  setBrowserProfileMirrorForTests,
} = await import('../browserProfileStore.ts');
type Envelope = import('../browserProfileStore.ts').BrowserProfileEnvelope;

// In-memory Firestore mirror fake, keyed by scope hash like production.
const cloud = new Map<string, { updatedAtMs: number; data: Envelope }>();
let cloudLoadFails = false;
function installMirror(): void {
  setBrowserProfileMirrorForTests((scopeHashHex) => ({
    load: () => {
      if (cloudLoadFails) throw new Error('cloud down');
      return Promise.resolve(cloud.get(scopeHashHex) ?? null);
    },
    loadWithOutcome: () => {
      if (cloudLoadFails) throw new Error('cloud down');
      const record = cloud.get(scopeHashHex);
      return Promise.resolve(record
        ? { outcome: 'record' as const, record }
        : { outcome: 'empty' as const, record: null });
    },
    save: (data, updatedAtMs) => {
      cloud.set(scopeHashHex, { updatedAtMs, data: JSON.parse(JSON.stringify(data)) as Envelope });
      return Promise.resolve(true);
    },
  }));
}
installMirror();

const failures: string[] = [];
let checks = 0;
function check(name: string, fn: () => void): void {
  checks += 1;
  try { fn(); } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try { await fn(); } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const nowSec = Math.floor(Date.now() / 1000);
const future = nowSec + 30 * 24 * 3600;
const soon = nowSec + 2 * 24 * 3600;
const past = nowSec - 3600;
const SECRET_VALUE = 'test-session-value-do-not-leak';

const ownerScope = browserProfileScopeId({ uid: null, ownerKey: 'legacy', isOwnerKey: true });
const uidScope = browserProfileScopeId({ uid: 'visitor-uid-1', ownerKey: 'a'.repeat(32), isOwnerKey: false });
const pairingScope = browserProfileScopeId({ uid: null, ownerKey: 'b'.repeat(32), isOwnerKey: false });

const cookiesTxt = [
  '# Netscape HTTP Cookie File',
  `.example.com\tTRUE\t/\tTRUE\t${String(future)}\tsession_id\t${SECRET_VALUE}`,
  `#HttpOnly_.example.com\tTRUE\t/\tTRUE\t${String(soon)}\tauth_token\tanother-value`,
  `sub.example.com\tFALSE\t/app\tFALSE\t0\ttheme\tdark`,
  `.other-site.org\tTRUE\t/\tFALSE\t${String(past)}\told\tgone`,
  'not-a-cookie-line',
  `.bad_domain\tTRUE\t/\tTRUE\t${String(future)}\tx\ty`,
].join('\n');

check('scope rule: owner pool/admin, hashed uid, pairing', () => {
  assert.equal(ownerScope, 'owner');
  assert.equal(browserProfileScopeId({ uid: 'admin-uid', isAdmin: true, ownerKey: 'c'.repeat(32), isOwnerKey: false }), 'owner');
  assert.equal(browserProfileScopeId({ uid: 'owner-uid', ownerKey: 'd'.repeat(32), isOwnerKey: true }), 'owner');
  assert.match(uidScope, /^uid:[0-9a-f]{64}$/);
  assert.ok(!uidScope.includes('visitor-uid-1'), 'raw uid in scope');
  assert.equal(pairingScope, `pairing:${'b'.repeat(32)}`);
  // Same uid on a different pairing = same profile (follows account).
  assert.equal(
    browserProfileScopeId({ uid: 'visitor-uid-1', ownerKey: 'e'.repeat(32), isOwnerKey: false }),
    uidScope,
  );
});

check('parse cookies.txt incl HttpOnly + invalid count', () => {
  const { cookies, invalid } = parseCookieImport(cookiesTxt);
  assert.equal(cookies.length, 4);
  assert.equal(invalid, 2);
  const auth = cookies.find((c) => c.name === 'auth_token');
  assert.equal(auth?.httpOnly, true);
  assert.equal(auth?.secure, true);
  const theme = cookies.find((c) => c.name === 'theme');
  assert.equal(theme?.expires, -1); // session cookie
});

check('parse storageState JSON + SameSite=None forces Secure', () => {
  const { cookies } = parseCookieImport(JSON.stringify({
    cookies: [
      { name: 'sid', value: 'v', domain: '.example.com', path: '/', expires: future, secure: true, httpOnly: false, sameSite: 'Lax' },
      { name: 'xsite', value: 'v2', domain: '.example.com', path: '/', expires: future, secure: false, sameSite: 'None' },
    ],
    origins: [],
  }));
  assert.equal(cookies.length, 2);
  assert.equal(cookies[0]?.sameSite, 'Lax');
  assert.equal(cookies[1]?.secure, true);
});

check('worker-shape validation: empty value, public suffix, bad name', () => {
  const { cookies, invalid } = parseCookieImport(JSON.stringify([
    { name: 'a', value: '', domain: '.example.com', expires: future },
    { name: 'b', value: 'v', domain: '.com', expires: future },
    { name: 'bad name', value: 'v', domain: '.example.com', expires: future },
    { name: 'c', value: 'v;injected', domain: '.example.com', expires: future },
    { name: 'ok', value: 'v', domain: 'localhost', expires: future },
  ]));
  assert.equal(cookies.length, 1);
  assert.equal(cookies[0]?.domain, 'localhost');
  assert.equal(invalid, 4);
});

check('cookieMatchesHost subdomain rules', () => {
  assert.equal(cookieMatchesHost('.example.com', 'www.example.com'), true);
  assert.equal(cookieMatchesHost('.example.com', 'example.com'), true);
  assert.equal(cookieMatchesHost('.example.com', 'evil-example.com'), false);
  assert.equal(cookieMatchesHost('sub.example.com', 'example.com'), false);
});

await checkAsync('import merges, skips expired, status has expiry/storage + no values', async () => {
  const result = await importBrowserCookieText(ownerScope, cookiesTxt);
  assert.equal(result.imported, 3);
  assert.equal(result.skippedExpired, 1);
  assert.equal(result.skippedInvalid, 2);
  const status = result.status;
  assert.equal(status.stored, true);
  assert.equal(status.total, 3);
  assert.equal(status.sessionCount, 1);
  assert.equal(status.expiringSoonCount, 1);
  assert.ok(status.earliestExpiry);
  assert.equal(status.durableKey, true);
  assert.equal(status.storage, 'firestore');
  assert.equal(status.cloudSynced, true);
  assert.ok(status.domains.some((d) => d.domain === '.example.com' && d.count === 2));
  assert.ok(!JSON.stringify(status).includes(SECRET_VALUE), 'status leaked a cookie value');
  assert.ok(!JSON.stringify(status).includes('session_id'), 'status leaked a cookie name');
});

await checkAsync('encrypted at rest: no value/name/scope on disk or cloud, mode 0600', async () => {
  const dir = path.join(tmp, 'browser-profiles');
  const files = await fs.readdir(dir);
  assert.equal(files.length, 1);
  const file = path.join(dir, files[0] ?? '');
  const raw = await fs.readFile(file, 'utf-8');
  assert.ok(!raw.includes(SECRET_VALUE), 'plaintext cookie value on disk');
  assert.ok(!raw.includes('session_id'), 'plaintext cookie name on disk');
  assert.ok(!(files[0] ?? '').includes('owner'), 'scope in filename');
  const mode = (await fs.stat(file)).mode & 0o777;
  assert.equal(mode, 0o600);
  const cloudRaw = JSON.stringify([...cloud.values()]);
  assert.ok(!cloudRaw.includes(SECRET_VALUE), 'plaintext cookie value in cloud envelope');
  assert.ok(!cloudRaw.includes('session_id'), 'plaintext cookie name in cloud envelope');
});

await checkAsync('per-identity isolation + copied envelope fails decrypt', async () => {
  const other = await getBrowserProfileStatus(uidScope);
  assert.equal(other.stored, false);
  assert.equal(other.total, 0);
  // Copy owner's file into the uid scope's slot (and drop its cloud
  // record so the file is the chosen envelope): per-scope key + AAD
  // must refuse it.
  const dir = path.join(tmp, 'browser-profiles');
  const [ownerFile] = await fs.readdir(dir);
  const uidHash = crypto.createHash('sha256').update(uidScope).digest('hex');
  await fs.copyFile(path.join(dir, ownerFile || ''), path.join(dir, `${uidHash}.enc.json`));
  installMirror(); // clear read cache
  await assert.rejects(() => getBrowserProfileStatus(uidScope), /could not be decrypted/);
  await fs.unlink(path.join(dir, `${uidHash}.enc.json`));
  installMirror();
});

await checkAsync('restore: host-narrowed, unexpired only', async () => {
  const forExample = await getCookiesForRestore(ownerScope, 'https://www.example.com/login');
  assert.equal(forExample.length, 2);
  assert.ok(forExample.some((c) => c.value === SECRET_VALUE));
  const forOther = await getCookiesForRestore(ownerScope, 'https://unrelated.net/');
  assert.equal(forOther.length, 0);
  const all = await getCookiesForRestore(ownerScope);
  assert.equal(all.length, 3);
});

await checkAsync('redeploy: wiped disk restores from Firestore envelope', async () => {
  await fs.rm(path.join(tmp, 'browser-profiles'), { recursive: true, force: true });
  installMirror(); // fresh process: no read cache, no local files
  const status = await getBrowserProfileStatus(ownerScope);
  assert.equal(status.stored, true);
  assert.equal(status.total, 3);
  assert.equal(status.storage, 'firestore');
  const restored = await getCookiesForRestore(ownerScope, 'https://example.com/');
  assert.ok(restored.some((c) => c.value === SECRET_VALUE));
});

await checkAsync('cloud unreachable: write refuses, status never claims empty', async () => {
  await fs.rm(path.join(tmp, 'browser-profiles'), { recursive: true, force: true });
  cloudLoadFails = true;
  installMirror();
  await assert.rejects(
    () => importBrowserCookies(ownerScope, [
      { name: 'n', value: 'v', domain: '.example.com', path: '/', expires: future, secure: true, httpOnly: false },
    ]),
    /could not be checked/,
  );
  await assert.rejects(() => getBrowserProfileStatus(ownerScope), /could not be checked/);
  cloudLoadFails = false;
  installMirror();
  // The unseen cloud profile survived the refused write untouched.
  const status = await getBrowserProfileStatus(ownerScope);
  assert.equal(status.total, 3);
});

await checkAsync('re-import replaces same cookie; expired stored pruned on write', async () => {
  const result = await importBrowserCookies(ownerScope, [
    { name: 'session_id', value: 'rotated-value', domain: '.example.com', path: '/', expires: future, secure: true, httpOnly: false },
    { name: 'sid', value: 'v2', domain: '.newsite.io', path: '/', expires: future, secure: false, httpOnly: false },
  ]);
  assert.equal(result.imported, 2);
  assert.equal(result.status.total, 4);
  const restored = await getCookiesForRestore(ownerScope, 'https://example.com/');
  assert.ok(restored.some((c) => c.value === 'rotated-value'));
  assert.ok(!restored.some((c) => c.value === SECRET_VALUE));
});

await checkAsync('merge pairing profile into uid profile, source tombstoned', async () => {
  await importBrowserCookies(pairingScope, [
    { name: 'p', value: 'pairing-value', domain: '.pairing-site.io', path: '/', expires: future, secure: true, httpOnly: false },
    { name: 'shared', value: 'from-pairing', domain: '.shared.io', path: '/', expires: future, secure: true, httpOnly: false },
  ]);
  await importBrowserCookies(uidScope, [
    { name: 'shared', value: 'from-uid', domain: '.shared.io', path: '/', expires: future, secure: true, httpOnly: false },
  ]);
  assert.equal(await mergeBrowserProfiles(pairingScope, uidScope), true);
  const uidCookies = await getCookiesForRestore(uidScope);
  assert.ok(uidCookies.some((c) => c.value === 'pairing-value'));
  assert.ok(uidCookies.some((c) => c.value === 'from-uid'), 'destination must win conflicts');
  assert.ok(!uidCookies.some((c) => c.value === 'from-pairing'));
  assert.equal((await getBrowserProfileStatus(pairingScope)).stored, false);
  assert.equal(await mergeBrowserProfiles(pairingScope, uidScope), false);
});

await checkAsync('delete one domain incl subdomains, then delete all (tombstone)', async () => {
  const afterDomain = await deleteBrowserProfile(ownerScope, 'example.com');
  assert.equal(afterDomain.total, 1);
  assert.equal(afterDomain.domains[0]?.domain, '.newsite.io');
  const afterAll = await deleteBrowserProfile(ownerScope);
  assert.equal(afterAll.stored, false);
  assert.equal(afterAll.total, 0);
  // Redeploy after delete: the cloud tombstone must not resurrect it.
  await fs.rm(path.join(tmp, 'browser-profiles'), { recursive: true, force: true });
  installMirror();
  const status = await getBrowserProfileStatus(ownerScope);
  assert.equal(status.stored, false);
  assert.equal(status.total, 0);
});

await checkAsync('capture-on-close cannot resurrect a delete; post-delete tab captures', async () => {
  const scope = browserProfileScopeId({ uid: 'capture-uid', ownerKey: 'f'.repeat(32), isOwnerKey: false });
  const cookie = (domain: string, value: string) => ({
    name: 'sid', value, domain, path: '/', expires: future, secure: true, httpOnly: false,
  });
  await importBrowserCookies(scope, [cookie('.gone.io', 'deleted-value'), cookie('.kept.io', 'kept-value')]);
  const tabOpenedBeforeDelete = Date.now() - 60_000;
  // Domain delete while the tab is open: its close-time capture still
  // holds the deleted domain's cookie and must not re-import it (the
  // kept domain is untouched either way).
  await deleteBrowserProfile(scope, 'gone.io');
  const skippedDomain = await captureBrowserCookies(
    scope, [cookie('.gone.io', 'deleted-value'), cookie('.kept.io', 'kept-value')], tabOpenedBeforeDelete,
  );
  assert.equal(skippedDomain.skippedDeleted, true);
  assert.equal(skippedDomain.imported, 0);
  assert.ok(!(await getCookiesForRestore(scope)).some((c) => c.value === 'deleted-value'), 'deleted domain resurrected');
  assert.ok((await getCookiesForRestore(scope)).some((c) => c.value === 'kept-value'));
  // Whole-profile delete: pre-delete tab and unknown-open-time tab
  // both fail closed; the tombstone stands.
  await deleteBrowserProfile(scope);
  const skippedAll = await captureBrowserCookies(scope, [cookie('.kept.io', 'kept-value')], tabOpenedBeforeDelete);
  assert.equal(skippedAll.skippedDeleted, true);
  const skippedUnknown = await captureBrowserCookies(scope, [cookie('.kept.io', 'kept-value')], null);
  assert.equal(skippedUnknown.skippedDeleted, true);
  assert.equal((await getBrowserProfileStatus(scope)).stored, false);
  // A tab opened after the delete is a fresh login: capture lands.
  await new Promise((r) => { setTimeout(r, 5); });
  const fresh = await captureBrowserCookies(scope, [cookie('.kept.io', 'fresh-login')], Date.now());
  assert.equal(fresh.skippedDeleted, false);
  assert.equal(fresh.imported, 1);
  assert.ok((await getCookiesForRestore(scope)).some((c) => c.value === 'fresh-login'));
  // Explicit import after a delete is the user's own action: lands,
  // and does not clear the marker for pre-delete tabs.
  await deleteBrowserProfile(scope);
  const explicit = await importBrowserCookies(scope, [cookie('.kept.io', 'explicit-value')]);
  assert.equal(explicit.imported, 1);
  const stillSkipped = await captureBrowserCookies(scope, [cookie('.kept.io', 'kept-value')], tabOpenedBeforeDelete);
  assert.equal(stillSkipped.skippedDeleted, true);
  assert.ok(!(await getCookiesForRestore(scope)).some((c) => c.value === 'kept-value'));
  await deleteBrowserProfile(scope);
});

await checkAsync('wiring: null pairing is not owner scope; googleSub threaded', async () => {
  const nexusTools = await fs.readFile(new URL('../nexusTools.ts', import.meta.url), 'utf-8');
  const scopeFn = nexusTools.slice(
    nexusTools.indexOf('async function browserProfileScopeForExecCtx'),
    nexusTools.indexOf('/** Inject this identity'),
  );
  assert.ok(scopeFn.includes('if (!execCtx?.pairingId) return null;'), 'null pairing must mean no restore');
  assert.ok(scopeFn.includes('isOwnerPairing(pairingId)'), 'owner scope needs an explicit owner pairing');
  assert.ok(!scopeFn.includes('isOwnerKey(ownerKey)'), 'legacy owner slot must not grant owner scope');
  assert.ok(nexusTools.includes('if (!scope) return 0;'), 'restore must no-op without a scope');
  const orchestrator = await fs.readFile(new URL('../apiOrchestrator.ts', import.meta.url), 'utf-8');
  assert.ok(
    orchestrator.includes('const browserExecCtx: ToolExecutionContext = { sessionId, pairingId: req.pairingId ?? null, googleSub: turnGoogleSub ?? null };'),
    'direct browser exec ctx must thread googleSub',
  );
  assert.ok(
    orchestrator.includes('const bwCtx: ToolExecutionContext = { sessionId, pairingId: req.pairingId ?? null, googleSub: turnGoogleSub ?? null };'),
    'browser-work exec ctx must thread googleSub',
  );
  const server = await fs.readFile(new URL('../../../server.ts', import.meta.url), 'utf-8');
  assert.ok(
    server.includes('captureBrowserCookies(scope, usable, getLiveSessionCreatedAtMs(sessionId))'),
    'capture-on-close must be tombstone-aware with the tab open time',
  );
});

await checkAsync('count cap prunes oldest-existing, fresh import survives', async () => {
  const many = Array.from({ length: 1005 }, (_, i) => ({
    name: `c${String(i)}`, value: 'v', domain: '.cap.io', path: '/', expires: future, secure: true, httpOnly: false,
  }));
  const result = await importBrowserCookies(pairingScope, many);
  assert.equal(result.status.total, 1000);
  assert.equal(result.prunedOverCap, 5);
  const restored = await getCookiesForRestore(pairingScope, 'https://cap.io/');
  assert.ok(restored.some((c) => c.name === 'c1004'));
  await deleteBrowserProfile(pairingScope);
});

await checkAsync('malformed env key fails loudly; production without key refuses', async () => {
  process.env.BROWSER_PROFILE_ENCRYPTION_KEY = 'not-a-key';
  installMirror();
  await assert.rejects(
    () => importBrowserCookies(ownerScope, [
      { name: 'n', value: 'v', domain: '.example.com', path: '/', expires: future, secure: true, httpOnly: false },
    ]),
    /not a 32-byte/,
  );
  delete process.env.BROWSER_PROFILE_ENCRYPTION_KEY;
  delete process.env.KEY_POOL_ENCRYPTION_KEY;
  process.env.NODE_ENV = 'production';
  installMirror();
  await assert.rejects(
    () => importBrowserCookies(ownerScope, [
      { name: 'n', value: 'v', domain: '.example.com', path: '/', expires: future, secure: true, httpOnly: false },
    ]),
    /No durable encryption key/,
  );
  delete process.env.NODE_ENV;
  process.env.KEY_POOL_ENCRYPTION_KEY = 'aa'.repeat(32);
  installMirror();
});

setBrowserProfileMirrorForTests(null);
await fs.rm(tmp, { recursive: true, force: true });

if (failures.length) {
  console.error(`FAIL ${String(failures.length)}/${String(checks)} checks:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS ${String(checks)}/${String(checks)} browser-profile checks`);
