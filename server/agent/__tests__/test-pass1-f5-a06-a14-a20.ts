// AUDIT PASS1 FIX F5 (A06/A14/A20) regression tests.
// Run: npx tsx server/agent/__tests__/test-pass1-f5-a06-a14-a20.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readCappedJson, readCappedBytes } from '../cappedBody.ts';
import { workerHealthProof, validateWorkerUrl } from '../../worker/workerClient.ts';
import { isKnownMcpTool, isMcpWriteTool, KNOWN_MCP_TOOLS } from '../../mcp/knownTools.ts';
import { GITHUB_MCP_TOOLS } from '../../mcp/servers/github.ts';
import { SUPABASE_MCP_TOOLS } from '../../mcp/servers/supabase.ts';
import { RAILWAY_MCP_TOOLS } from '../../mcp/servers/railway.ts';
import { atomicWriteFileSync, preserveCorruptFile, readFileSyncCapped } from '../atomicFile.ts';
import { CoalescingMirrorSaver, type CloudMirror } from '../cloudMirror.ts';
import { saveGatedMirror, validateSessionOwners, validatePairingRegistry } from '../durableRegistries.ts';
import { mergeFreeTierUsageStates, validateFreeTierUsageState, freeTierCapsConfig } from '../freeTierCaps.ts';
import { cleanSessionId, validCloudUid } from '../cloudSessions.ts';
import { stripUndefinedDeep, validatePersistedTurnRecord } from '../durableTurnStore.ts';
import { readSentryEnvConfig } from '../../mcp/servers/sentry.ts';
import { readSupabaseEnvConfig } from '../../mcp/servers/supabase.ts';

let checks = 0; const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks++;
  try { await fn(); console.log(`  ok: ${name}`); }
  catch (e) { failures.push(name); console.log(`  FAIL: ${name} — ${e instanceof Error ? e.message : String(e)}`); }
}
async function main(): Promise<void> {
  await check('A14-H1 capped JSON rejects oversized body', async () => {
    const res = new Response(JSON.stringify({ x: 'a'.repeat(5000) }));
    assert.equal(await readCappedJson(res, 100), null);
    const ok = await readCappedJson(new Response('{"a":1}'), 100) as { a: number };
    assert.equal(ok.a, 1);
  });
  await check('A14-M5 capped bytes', async () => {
    await assert.rejects(() => readCappedBytes(new Response('x'.repeat(500)), 100));
    assert.equal((await readCappedBytes(new Response('hi'), 100)).length, 2);
  });
  await check('A06-M3 worker health HMAC proof deterministic + secret-bound', () => {
    const a = workerHealthProof('secret-one', 'ab'.repeat(16));
    assert.equal(a, workerHealthProof('secret-one', 'ab'.repeat(16)));
    assert.notEqual(a, workerHealthProof('secret-two', 'ab'.repeat(16)));
    assert.match(a, /^[0-9a-f]{64}$/);
  });
  await check('A06-M3 expected host pin', () => {
    process.env.WORKER_EXPECTED_HOST = 'worker.example.onrender.com';
    try {
      assert.equal(validateWorkerUrl('https://evil.onrender.com'), null);
      assert.ok(validateWorkerUrl('https://worker.example.onrender.com'));
    } finally { delete process.env.WORKER_EXPECTED_HOST; }
  });
  await check('A06-M5 known/write tool classification', () => {
    assert.equal(isKnownMcpTool('github', 'create_repository'), true);
    assert.equal(isKnownMcpTool('github', 'no_such_tool'), false);
    assert.equal(isMcpWriteTool('github', 'create_repository'), true);
    assert.equal(isMcpWriteTool('railway', 'deploy'), true);
    assert.deepEqual([...KNOWN_MCP_TOOLS.github], [...GITHUB_MCP_TOOLS]);
    assert.deepEqual([...KNOWN_MCP_TOOLS.supabase], [...SUPABASE_MCP_TOOLS]);
    assert.deepEqual([...KNOWN_MCP_TOOLS.railway], [...RAILWAY_MCP_TOOLS]);
  });
  await check('A06-L4 env credential shapes fail closed', () => {
    const oldS = process.env.SENTRY_AUTH_TOKEN; const oldH = process.env.SENTRY_HOST;
    process.env.SENTRY_AUTH_TOKEN = 'not-a-token'; process.env.SENTRY_HOST = 'https://evil.example/x';
    try { assert.equal(readSentryEnvConfig().enabled, false); }
    finally { if (oldS === undefined) delete process.env.SENTRY_AUTH_TOKEN; else process.env.SENTRY_AUTH_TOKEN = oldS;
      if (oldH === undefined) delete process.env.SENTRY_HOST; else process.env.SENTRY_HOST = oldH; }
    const oldT = process.env.SUPABASE_ACCESS_TOKEN; const oldR = process.env.SUPABASE_PROJECT_REF;
    process.env.SUPABASE_ACCESS_TOKEN = 'bad'; process.env.SUPABASE_PROJECT_REF = '../evil';
    try { assert.equal(readSupabaseEnvConfig().enabled, false); }
    finally { if (oldT === undefined) delete process.env.SUPABASE_ACCESS_TOKEN; else process.env.SUPABASE_ACCESS_TOKEN = oldT;
      if (oldR === undefined) delete process.env.SUPABASE_PROJECT_REF; else process.env.SUPABASE_PROJECT_REF = oldR; }
  });
  await check('A20 atomic write + corrupt preserve + capped read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f5-'));
    const f = path.join(dir, 'x.json');
    atomicWriteFileSync(f, '{"a":1}');
    assert.equal(readFileSyncCapped(f), '{"a":1}');
    assert.throws(() => readFileSyncCapped(f, 2));
    const backup = preserveCorruptFile(f);
    assert.ok(backup && fs.existsSync(backup) && !fs.existsSync(f));
  });
  await check('A20-H1 gated mirror stays closed on unknown, forwards delete', async () => {
    let deleted = 0; let saved = 0;
    const fake: CloudMirror<{ a: number }> = {
      loadWithOutcome: async () => ({ outcome: 'unknown', record: null }),
      load: async () => null,
      save: async () => { saved++; return true; },
      delete: async () => { deleted++; },
    };
    const gated = saveGatedMirror(fake)!;
    await gated.loadWithOutcome!();
    assert.equal(await gated.save({ a: 1 }, Date.now()), false);
    await gated.delete!();
    assert.equal(saved, 0); assert.equal(deleted, 0);
    const okFake: CloudMirror<{ a: number }> = {
      loadWithOutcome: async () => ({ outcome: 'empty', record: null }),
      load: async () => null,
      save: async () => { saved++; return true; },
      delete: async () => { deleted++; },
    };
    const gated2 = saveGatedMirror(okFake)!;
    await gated2.loadWithOutcome!();
    assert.equal(await gated2.save({ a: 1 }, Date.now()), true);
    await gated2.delete!();
    assert.equal(saved, 1); assert.equal(deleted, 1);
  });
  await check('A20-M3 coalescing saver keeps latest only + flush status', async () => {
    const seen: number[] = [];
    const mirror: CloudMirror<{ n: number }> = {
      load: async () => null,
      save: async (d) => { await new Promise((r) => setTimeout(r, 20)); seen.push(d.n); return true; },
    };
    const saver = new CoalescingMirrorSaver<{ n: number }>();
    saver.enqueue(mirror, { n: 1 }, 1); saver.enqueue(mirror, { n: 2 }, 2); saver.enqueue(mirror, { n: 3 }, 3);
    assert.equal(await saver.flush(2000), 'saved');
    assert.deepEqual(seen, [1, 3]);
  });
  await check('A20-H3/M11 registry validators bound records/timestamps', () => {
    assert.equal(validateSessionOwners({ ['x'.repeat(300)]: { owner: 'a', createdAt: 1 } }), null);
    assert.ok(validateSessionOwners({ s1: { owner: 'a', createdAt: Date.now() } }));
    assert.equal(validatePairingRegistry({ p1: { createdAt: Number.NaN } }), null);
    assert.equal(validatePairingRegistry({ p1: { createdAt: Date.now() + 10_000_000 } }), null);
  });
  await check('A20-M10 free-tier merge cleared breaker wins, validator bounds', () => {
    const older = { version: 1 as const, days: {}, breakerUntilMs: 9999999999999, breakerSetAtMs: 100, upstreamDisabledFingerprint: 'abc', upstreamDisabledAtMs: 100, updatedAtMs: 100 };
    const newer = { version: 1 as const, days: {}, breakerUntilMs: 0, breakerClearedAtMs: 200, upstreamEnabledAtMs: 200, updatedAtMs: 200 };
    const merged = mergeFreeTierUsageStates(older, newer);
    assert.equal(merged.breakerUntilMs, 0);
    assert.equal(merged.upstreamDisabledFingerprint, undefined);
    assert.equal(validateFreeTierUsageState({ version: 1, days: { '2999-01-01': { turns: 1, builds: 0, tokens: 0, awakeApiMs: 0, awakeWorkerMs: 0, identities: {} } }, breakerUntilMs: 0, updatedAtMs: 0 }), null);
    assert.ok(freeTierCapsConfig().maxIdentitiesPerDay <= 5000);
  });
  await check('A20-M7 cloud session id hash + uid validation', () => {
    assert.notEqual(cleanSessionId('a/b'), cleanSessionId('a:b'));
    assert.equal(cleanSessionId('plain-id_1'), 'plain-id_1');
    assert.equal(validCloudUid('abc/def'), false);
    assert.equal(validCloudUid('abc123'), true);
  });
  await check('A20-M9 turn record validation + stripUndefinedDeep class safety', () => {
    assert.equal(validatePersistedTurnRecord({ turnId: 't', sessionId: 's', status: 'bogus' }), null);
    const rec = validatePersistedTurnRecord({ turnId: 't', sessionId: 's', status: 'done', updatedAt: Date.now() + 10_000_000, checkpoint: { evil: 'x'.repeat(10), geminiNextPayload: 'y' } });
    assert.ok(rec && rec.updatedAt <= Date.now() + 300_000);
    assert.equal((rec!.checkpoint as unknown as Record<string, unknown>).evil, undefined);
    const d = new Date(0);
    assert.equal(stripUndefinedDeep({ d, a: undefined }).d, d);
  });
  console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  if (failures.length) process.exit(1);
}
void main();
