// Firebase connect tests — parseGoogleServicesJson, config encryption
// key handling, config delete, and the connect/setup 500 mapping.
//
// Run: npx tsx server/agent/__tests__/test-firebase-connect.ts
// Exit 0 on pass, non-zero on failure.
//
// No live Firebase needed: the Identity Toolkit probe in
// testFirebaseConfig runs against a stubbed fetch, and the config
// store uses the real data/ dir with backup/restore (same pattern as
// test-github-token-persist.ts).
//
// Pins (R2-P1-S06):
//   - L6: parseGoogleServicesJson prefers the first client that
//     actually carries an API key and warns loudly when the file has
//     more than one client, instead of silently taking client[0].
//   - L7: an invalid-length FIREBASE_CONFIG_ENCRYPTION_KEY is warned
//     about loudly (not silently ignored), and decrypting tries every
//     candidate key (env + file) so rotating the env key does not
//     orphan a config encrypted under the file key.
//   - L5: deleteFirebaseConfig propagates an rm failure instead of
//     swallowing it, so disconnect cannot report success while the
//     config remains.
//   - L8: storeFirebaseConfig marks a persistence failure
//     ('Could not save the Firebase config'), and the
//     /api/firebase/connect + /api/firebase/setup routes answer 500
//     (not 400) for it.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'firebase-config.enc.json');
const KEY_FILE = path.join(DATA_DIR, 'firebase-enc-key');
const FAKE_API_KEY = `AIza${'a'.repeat(35)}`;
const FAKE_PROJECT = 'test-project-123';

const {
  deleteFirebaseConfig,
  parseGoogleServicesJson,
  readFirebaseConfig,
  storeFirebaseConfig,
} = await import('../firebaseConnect.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function setEnv(name: string, value: string | undefined): void {
  process.env[name] = value === undefined ? '' : value;
}

// ---------------------------------------------------------------------------
// fetch stub for the Identity Toolkit probe (POST accounts:signUp) —
// MISSING_EMAIL means the key was accepted and the project exists.
// ---------------------------------------------------------------------------
const realFetch = globalThis.fetch;
globalThis.fetch = (input: unknown, _init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith('https://identitytoolkit.googleapis.com/v1/accounts:signUp')) {
    return Promise.resolve(
      new Response(JSON.stringify({ error: { message: 'MISSING_EMAIL' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  }
  return Promise.reject(new Error(`Unexpected fetch in test: ${url}`));
};

// ---------------------------------------------------------------------------
// console capture (the L6/L7 warnings must be loud, not silent).
// ---------------------------------------------------------------------------
const realWarn = console.warn;
const realError = console.error;
const warnings: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };

// ---------------------------------------------------------------------------
// Ambient-state backup / restore.
// ---------------------------------------------------------------------------
const savedEnvKey = process.env.FIREBASE_CONFIG_ENCRYPTION_KEY;
let backupConfigFile: string | null = null;
let backupKeyFile: string | null = null;

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf-8');
  } catch {
    return null;
  }
}

async function removeIfExists(file: string): Promise<void> {
  await fs.unlink(file).catch(() => undefined);
}

async function removeTmpFiles(): Promise<void> {
  const entries = await fs.readdir(DATA_DIR).catch(() => [] as string[]);
  for (const entry of entries) {
    if (entry.startsWith('firebase-config.enc.json.tmp-')) {
      await fs.unlink(path.join(DATA_DIR, entry)).catch(() => undefined);
    }
  }
}

function googleServicesJson(clients: Array<{ appId: string; key?: string }>): string {
  return JSON.stringify({
    project_info: { project_id: FAKE_PROJECT, storage_bucket: `${FAKE_PROJECT}.appspot.com`, project_number: '123456789' },
    client: clients.map((c) => ({
      client_info: { mobilesdk_app_id: c.appId },
      ...(c.key ? { api_key: [{ current_key: c.key }] } : {}),
    })),
  });
}

try {
  backupConfigFile = await readIfExists(CONFIG_FILE);
  backupKeyFile = await readIfExists(KEY_FILE);
  await removeIfExists(CONFIG_FILE);
  await removeIfExists(KEY_FILE);
  setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', undefined);

  await check('L6: multi-client file warns and uses the first client with a key', () => {
    warnings.length = 0;
    const parsed = parseGoogleServicesJson(googleServicesJson([
      { appId: '1:123:android:aaa', key: FAKE_API_KEY },
      { appId: '1:123:ios:bbb', key: `AIza${'b'.repeat(35)}` },
    ]));
    assert.ok(parsed, 'multi-client file must still parse');
    assert.strictEqual(parsed.apiKey, FAKE_API_KEY, 'first client with a key wins');
    assert.strictEqual(parsed.appId, '1:123:android:aaa');
    assert.ok(
      warnings.some((w) => /2 clients/.test(w) && /ignored/.test(w)),
      `a multi-client file must warn loudly, got ${JSON.stringify(warnings)}`,
    );
  });

  await check('L6: first client without a key is skipped for one that has one', () => {
    warnings.length = 0;
    const parsed = parseGoogleServicesJson(googleServicesJson([
      { appId: '1:123:android:aaa' },
      { appId: '1:123:ios:bbb', key: FAKE_API_KEY },
    ]));
    assert.ok(parsed, 'file must parse when only the second client has a key');
    assert.strictEqual(parsed.apiKey, FAKE_API_KEY);
    assert.strictEqual(parsed.appId, '1:123:ios:bbb');
    assert.ok(warnings.length > 0, 'multi-client file must warn');
  });

  await check('L6: single-client file parses with no warning', () => {
    warnings.length = 0;
    const parsed = parseGoogleServicesJson(googleServicesJson([
      { appId: '1:123:android:aaa', key: FAKE_API_KEY },
    ]));
    assert.ok(parsed);
    assert.strictEqual(parsed.apiKey, FAKE_API_KEY);
    assert.strictEqual(warnings.length, 0, `single-client file must not warn, got ${JSON.stringify(warnings)}`);
  });

  await check('L7: an invalid env key warns loudly and the config still round-trips', async () => {
    errors.length = 0;
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', 'not-a-32-byte-key');
    const result = await storeFirebaseConfig({
      apiKey: FAKE_API_KEY,
      authDomain: `${FAKE_PROJECT}.firebaseapp.com`,
      projectId: FAKE_PROJECT,
    });
    assert.strictEqual(result.projectId, FAKE_PROJECT);
    assert.ok(
      errors.some((e) => /FIREBASE_CONFIG_ENCRYPTION_KEY is set but is not a 32-byte/.test(e)),
      `an invalid env key must warn loudly, got ${JSON.stringify(errors)}`,
    );
    const read = await readFirebaseConfig();
    assert.ok(read, 'config encrypted while the env key was invalid must still read back');
    assert.strictEqual(read.projectId, FAKE_PROJECT);
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', undefined);
  });

  await check('L7: rotating the env key does not orphan a config encrypted under the file key', async () => {
    await removeIfExists(CONFIG_FILE);
    await removeIfExists(KEY_FILE);
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', undefined);
    // Stored with no env key: encrypted under the machine-local file key.
    await storeFirebaseConfig({
      apiKey: FAKE_API_KEY,
      authDomain: `${FAKE_PROJECT}.firebaseapp.com`,
      projectId: FAKE_PROJECT,
    });
    // Now the operator sets a (valid, different) env key — the old
    // single-key decrypt would fail here and orphan the config.
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', '22'.repeat(32));
    const read = await readFirebaseConfig();
    assert.ok(read, 'config encrypted under the file key must stay readable after the env key rotates');
    assert.strictEqual(read.projectId, FAKE_PROJECT);
    assert.strictEqual(read.apiKey, FAKE_API_KEY);
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', undefined);
  });

  await check('L5: delete removes the config, and a failed rm propagates', async () => {
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', undefined);
    await storeFirebaseConfig({
      apiKey: FAKE_API_KEY,
      authDomain: `${FAKE_PROJECT}.firebaseapp.com`,
      projectId: FAKE_PROJECT,
    });
    assert.ok(await readFirebaseConfig(), 'precondition: config stored');
    await deleteFirebaseConfig();
    assert.strictEqual(await readFirebaseConfig(), null, 'config must be gone after delete');
    // A directory at the config path makes rm fail — the failure must
    // propagate (reject) instead of resolving as a silent success.
    await fs.mkdir(CONFIG_FILE, { recursive: true });
    await fs.writeFile(path.join(CONFIG_FILE, 'blocker'), 'x', 'utf-8');
    try {
      await assert.rejects(() => deleteFirebaseConfig(), /ENOTEMPTY|EISDIR|EPERM/);
      // The same blocked store must surface as a persistence failure
      // (L8 marker), not a validation error.
      await assert.rejects(
        () => storeFirebaseConfig({
          apiKey: FAKE_API_KEY,
          authDomain: `${FAKE_PROJECT}.firebaseapp.com`,
          projectId: FAKE_PROJECT,
        }),
        /Could not save the Firebase config/,
      );
    } finally {
      await fs.unlink(path.join(CONFIG_FILE, 'blocker')).catch(() => undefined);
      await fs.rmdir(CONFIG_FILE).catch(() => undefined);
      await removeTmpFiles();
    }
  });

  await check('L8: connect + setup routes answer 500 for a config-save failure', () => {
    const serverSrc = fsSync.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf-8');
    const mapping = "message.includes('Could not save the Firebase config') ? 500 : 400";
    const occurrences = serverSrc.split(mapping).length - 1;
    assert.ok(
      occurrences >= 2,
      `connect and setup catches must both map a save failure to 500, found ${String(occurrences)} occurrence(s)`,
    );
    assert.ok(
      !serverSrc.includes("res.status(400).json({ error: errMsg(err, 'Failed to connect Firebase.') })"),
      'connect must no longer return 400 for every error',
    );
  });
} finally {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
  console.error = realError;
  setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', savedEnvKey);
  await removeTmpFiles();
  await removeIfExists(CONFIG_FILE);
  await removeIfExists(KEY_FILE);
  if (backupConfigFile !== null) {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(CONFIG_FILE, backupConfigFile, { mode: 0o600 });
  }
  if (backupKeyFile !== null) {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(KEY_FILE, backupKeyFile, { mode: 0o600 });
  }
}

if (failures.length > 0) {
  console.error(`firebase-connect: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`firebase-connect: all ${String(checks)} checks passed`);
