/**
 * Gemini-only coder key assignment — REAL gate (audit slice 29, C1).
 *
 * This file used to print PASS with no import of any production module,
 * no assertion, and an IIFE that could never throw — it exited 0
 * unconditionally while claiming "Gemini-only coder key assignment logic
 * verified". It now exercises the actual assignment production runs:
 * `assignDistinctKeys()` in server/agent/parallelBuild.ts, against fake
 * router keys added through the real `addRouterKey()` path.
 *
 * Standing rule under test (parallelBuild.ts, assignDistinctKeys):
 * parallel coders get Gemini keys ONLY while any Gemini key is free —
 * Groq/OpenRouter are used ONLY when zero Gemini keys are available.
 * A non-Gemini key must never be assigned to a coder while a Gemini
 * key is free, and the fallback must trigger only when Gemini is empty.
 *
 * Run: npx tsx server/agent/__tests__/test-gemini-only-coders-live-files.ts
 * Exit 0 on pass, non-zero on failure. No live keys, no network: the
 * keys are fake values in the test owner's isolated pool, and the
 * pre-existing data/router-keys.json + data/key-state.json are
 * snapshotted and restored.
 */
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

// No env keys: an env Gemini key would be visible to every owner and
// would break the "zero Gemini keys" fallback check below.
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.NODE_ENV = 'test';

const { addRouterKey, removeRouterKey } = await import('../../router/keys.js');
const { assignDistinctKeys } = await import('../parallelBuild.js');
const { releaseKey } = await import('../keyState.js');

const DATA_DIR = path.resolve(process.cwd(), 'data');
const ROUTER_KEYS_FILE = path.join(DATA_DIR, 'router-keys.json');
const KEY_STATE_FILE = path.join(DATA_DIR, 'key-state.json');

// Owner unique to this file: keys added under it are visible ONLY to
// this owner, so other suites' legacy keys can never leak into the
// assignment under test (and this file's keys never leak into theirs).
const OWNER = 's29-gemini-only-coders';

async function snapshotFile(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf-8');
  } catch {
    return null;
  }
}

async function restoreFile(filePath: string, content: string | null): Promise<void> {
  if (content === null) {
    await fs.rm(filePath, { force: true });
  } else {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, 'utf-8');
  }
}

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const origRouterKeys = await snapshotFile(ROUTER_KEYS_FILE);
const origKeyState = await snapshotFile(KEY_STATE_FILE);

try {
  // Fake keys (never real key material): three Gemini keys in three
  // distinct projects/groups, one Groq key.
  const specs = [
    { provider: 'gemini' as const, key: 'AIzaS29GeminiOnlyA_001', projectId: 's29-p1', group: 's29-a@gmail.com' },
    { provider: 'gemini' as const, key: 'AIzaS29GeminiOnlyB_002', projectId: 's29-p2', group: 's29-b@gmail.com' },
    { provider: 'gemini' as const, key: 'AIzaS29GeminiOnlyC_003', projectId: 's29-p3', group: 's29-c@gmail.com' },
    { provider: 'groq' as const, key: 'gsk_S29GeminiOnlyGroq_004', projectId: 's29-p4', group: 's29-d@gmail.com' },
  ];
  const added: Array<{ id: string; provider: 'gemini' | 'groq'; key: string }> = [];
  for (const s of specs) {
    const res = await addRouterKey(s.provider, s.key, s.projectId, OWNER, s.group);
    added.push({ id: res.id, provider: s.provider, key: s.key });
  }

  try {
    await check('coders get Gemini keys only while Gemini keys are free', async () => {
      const holder = `s29-gemini-only-${Date.now()}`;
      const picked = await assignDistinctKeys(3, holder, OWNER);
      try {
        assert.strictEqual(picked.length, 3, `expected 3 assigned keys, got ${String(picked.length)}`);
        assert.ok(
          picked.every((k) => k.provider === 'gemini'),
          `non-Gemini key assigned while Gemini keys were free: ${picked.map((k) => `${k.provider}/${k.id}`).join(', ')}`,
        );
        assert.strictEqual(new Set(picked.map((k) => k.id)).size, 3, 'assigned keys must be distinct');
        assert.strictEqual(
          new Set(picked.map((k) => k.group)).size,
          3,
          'assigned keys must come from distinct Gmail groups',
        );
      } finally {
        for (const k of picked) await releaseKey(k.provider, k.key, holder).catch(() => {});
      }
    });

    await check('fewer Gemini keys than coders caps the assignment instead of topping up with Groq', async () => {
      // Remove one Gemini key: 2 Gemini + 1 Groq for 3 coders. The
      // fallback runs ONLY when zero Gemini keys are assigned, so the
      // result must be exactly the 2 Gemini keys — the Groq key must
      // NOT be pulled in to fill the third slot.
      await removeRouterKey(added[2].id, 'legacy');
      const holder = `s29-gemini-short-${Date.now()}`;
      const picked = await assignDistinctKeys(3, holder, OWNER);
      try {
        assert.strictEqual(picked.length, 2, `expected 2 assigned keys, got ${String(picked.length)}`);
        assert.ok(
          picked.every((k) => k.provider === 'gemini'),
          `Groq key used to top up a short Gemini pool: ${picked.map((k) => `${k.provider}/${k.id}`).join(', ')}`,
        );
      } finally {
        for (const k of picked) await releaseKey(k.provider, k.key, holder).catch(() => {});
      }
      // Put the key back for the fallback check below.
      const res = await addRouterKey('gemini', specs[2].key, specs[2].projectId, OWNER, specs[2].group);
      added[2] = { id: res.id, provider: 'gemini', key: specs[2].key };
    });

    await check('non-Gemini keys ARE assigned when zero Gemini keys are available (fallback)', async () => {
      // Remove all three Gemini keys: only the Groq key remains.
      for (const k of added.filter((a) => a.provider === 'gemini')) {
        await removeRouterKey(k.id, 'legacy');
      }
      const holder = `s29-gemini-fallback-${Date.now()}`;
      const picked = await assignDistinctKeys(1, holder, OWNER);
      try {
        assert.strictEqual(picked.length, 1, `expected 1 fallback key, got ${String(picked.length)}`);
        assert.strictEqual(picked[0].provider, 'groq', 'with zero Gemini keys the fallback must supply a Groq key');
      } finally {
        for (const k of picked) await releaseKey(k.provider, k.key, holder).catch(() => {});
      }
    });
  } finally {
    for (const k of added) {
      await removeRouterKey(k.id, 'legacy').catch(() => {});
    }
  }
} finally {
  await restoreFile(ROUTER_KEYS_FILE, origRouterKeys);
  await restoreFile(KEY_STATE_FILE, origKeyState);
}

if (failures.length > 0) {
  console.error(`\ntest-gemini-only-coders-live-files: ${String(failures.length)} of ${String(checks)} checks FAILED`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-gemini-only-coders-live-files: ALL ${String(checks)} checks passed (Gemini-only coder key assignment verified)`);
process.exit(0);
