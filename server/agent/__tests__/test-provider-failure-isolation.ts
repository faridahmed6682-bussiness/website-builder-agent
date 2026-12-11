// Per-provider failure isolation (F11) — runtime tests.
//
// AUDIT F11 (NO-API-KEY-TURN-AUDIT.md §F11): `hasAnyRouterKey` deliberately
// proceeds when another provider has keys (keys.ts), but
// `routeChatCompletion`'s `keyedProviders` loop and its per-model
// `listRouterKeys` call used to re-read the pool UNWRAPPED — one
// provider's transient pool-doc failure threw KEY_POOL_READ_FAILED out
// of the whole turn even when another provider's keys were healthy.
//
// The F11 fix has landed (per-provider catch in the keyedProviders
// loop; the turn fails honestly only when no provider survives), so
// every check here is a HARD check (R2-P3-S29-L1) — a regression
// fails the file instead of reporting a soft skip:
//   1. One provider's pool-doc failure does NOT kill a turn that has
//      healthy keys on another provider — the turn proceeds on the
//      healthy provider (groq-served turn, pinned end to end).
//   2. The turn fails honestly with KEY_POOL_READ_FAILED only when ALL
//      providers failed (or no keys exist at all, which is the distinct
//      NO_PROVIDER_KEYS failure).
//   3. The gate + chain builder do not re-read every provider's pool doc
//      excessively on total outage — pool-doc reads stay bounded
//      (3 providers x 3 attempts = 9 at the gate).
//   4. The same isolation covers the parallel coders —
//      assignDistinctKeys / assignSpareKeys / tryRunParallelBuild
//      (checks prefixed F11-pb).
//
// Isolation (R2-P3-S29-L3): the run chdirs to a tmp dir BEFORE
// importing the router/model-chain modules, which pin data/ (and
// .secrets.json) from process.cwd() at import time. Usage/key-state
// rows, router keys and parallel-build project files therefore land
// in tmp — the real checkout's data files are never read, written,
// backed up or restored, and the file passes on a dev checkout that
// has dashboard keys.
//
// Mocking: a counting FakeFirestore stands in for the Admin SDK handle
// (same shape as test-user-key-pools.ts). Its `get()` throws for the
// providers in `failProviders` — after keys were seeded while healthy —
// and counts every pool-doc read per provider, so the bounded-read
// assertions are exact. No live Firestore, no live provider calls: the
// turn-level check stubs global `fetch` and serves a canned Groq reply.
// No key VALUE is ever asserted; the fetch stub's Authorization header
// is checked by prefix only.
//
// Run: npx tsx server/agent/__tests__/test-provider-failure-isolation.ts
// Exit 0 on pass, non-zero on failure.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// R2-P3-S29-L3: tmp cwd BEFORE the dynamic imports below pin data/
// from process.cwd() — never the real repo root.
const TMP_CWD = fsSync.mkdtempSync(path.join(os.tmpdir(), 'provider-failure-isolation-'));
process.chdir(TMP_CWD);

// No keys anywhere except the fake per-login pools: env lists empty,
// Firestore creds empty (the pool store is reachable only through the
// test cloud handle set below). Set before the dynamic imports.
process.env.GEMINI_API_KEYS = '';
process.env.GEMINI_API_KEY = '';
process.env.GROQ_API_KEYS = '';
process.env.GROQ_API_KEY = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.OPENROUTER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
// Test-only encryption key (64 hex chars) — not a real secret.
process.env.KEY_POOL_ENCRYPTION_KEY = 'aa'.repeat(32);

// Fake Firebase uid (test fixture only — not a real account id).
const UID = 'firebase-uid-test-00000000000000000003';
// Fake pool key values (valid formats only; never real keys).
const FAKE_GEMINI_KEY = `AIza${'x'.repeat(35)}`;
const FAKE_GROQ_KEY = `gsk_${'y'.repeat(32)}`;
// Second groq key (Fix 1 checks): the 2-coder run needs two healthy
// groq keys once the gemini pool is failing.
const FAKE_GROQ_KEY2 = `gsk_${'z'.repeat(32)}`;
const GROQ_MODEL = 'openai/gpt-oss-20b';

// Two-part plan for the tryRunParallelBuild checks (Fix 1): no
// index.html, so the merge writes exactly these two files and no
// preview redeploy runs.
const TWO_PART_PLAN = 'ARCHITECTURE: test site.\nPARTS:\n1. Page one — files: page1.html\n2. Page two — files: page2.html\n';

type AnyRecord = Record<string, unknown>;

class FakeSnapshot {
  constructor(private readonly dataObj: AnyRecord | null) {}
  get exists(): boolean {
    return this.dataObj !== null;
  }
  data(): AnyRecord | null {
    return this.dataObj ? JSON.parse(JSON.stringify(this.dataObj)) : null;
  }
}

/** Counting FakeFirestore: `get()` on a pool doc for a provider in
 * `failProviders` throws (simulated transient Firestore read failure),
 * after the keys were seeded while healthy; every pool-doc read is
 * counted per provider. `set()` always works, so seeding is unaffected
 * by the failure injection. */
class FakeFirestore {
  readonly store = new Map<string, AnyRecord>();
  readonly failProviders = new Set<string>();
  readonly readCounts = new Map<string, number>();
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this, name);
  }
  providerOfPath(p: string): string | null {
    const m = /\/keyPools\/(gemini|groq|openrouter)$/.exec(p);
    return m ? m[1] : null;
  }
  countRead(p: string): void {
    const provider = this.providerOfPath(p);
    if (!provider) return;
    this.readCounts.set(provider, (this.readCounts.get(provider) ?? 0) + 1);
  }
  totalReads(): number {
    let n = 0;
    for (const v of this.readCounts.values()) n += v;
    return n;
  }
  resetCounts(): void {
    this.readCounts.clear();
  }
}

class FakeDocRef {
  constructor(private readonly db: FakeFirestore, private readonly path: string) {}
  collection(name: string): FakeCollectionRef {
    return new FakeCollectionRef(this.db, `${this.path}/${name}`);
  }
  async get(): Promise<FakeSnapshot> {
    this.db.countRead(this.path);
    const provider = this.db.providerOfPath(this.path);
    if (provider && this.db.failProviders.has(provider)) {
      throw new Error(`simulated transient pool-doc read failure for ${provider} (F11 test)`);
    }
    return new FakeSnapshot(this.db.store.get(this.path) ?? null);
  }
  async set(data: AnyRecord, _options?: { merge?: boolean }): Promise<void> {
    this.db.store.set(this.path, JSON.parse(JSON.stringify(data)));
  }
  async delete(): Promise<void> {
    this.db.store.delete(this.path);
  }
}

class FakeCollectionRef {
  constructor(private readonly db: FakeFirestore, private readonly path: string) {}
  doc(id: string): FakeDocRef {
    return new FakeDocRef(this.db, `${this.path}/${id}`);
  }
}

const fakeDb = new FakeFirestore();

const {
  setUserKeyPoolsCloudHandleForTests,
  addKeysToPool,
  readPoolKeysForCall,
  isKeyPoolReadFailed,
} = await import('../userKeyPools.ts');

const {
  hasAnyRouterKey,
  listRouterKeys,
  KEY_POOL_READ_FAILED_CODE,
  NO_PROVIDER_KEYS_CODE,
} = await import('../../router/keys.ts');

const { routeChatCompletion } = await import('../../router/index.ts');

const { seedConfiguredProviderModels } = await import('../modelChain.ts');

// Fix 1 (F11 parallel-build hole): key assignment for the parallel
// coders must isolate per provider exactly like the gate.
const { assignDistinctKeys, assignSpareKeys, tryRunParallelBuild } = await import('../parallelBuild.ts');
const { releaseKey } = await import('../keyState.ts');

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

function codeOf(err: unknown): string | undefined {
  return (err as { code?: unknown } | null)?.code as string | undefined;
}

function setFailures(...providers: string[]): void {
  fakeDb.failProviders.clear();
  for (const p of providers) fakeDb.failProviders.add(p);
}

async function main(): Promise<void> {
  try {
    await check('setup: run is isolated in a tmp cwd (real dashboard/secrets keys cannot leak in)', async () => {
      assert.equal(process.cwd(), TMP_CWD, 'run must stay in the isolated tmp cwd');
      assert.ok(TMP_CWD.startsWith(os.tmpdir()), `tmp cwd must be under tmpdir, got ${TMP_CWD}`);
      assert.notEqual(TMP_CWD, REPO_ROOT, 'run must not execute in the real repo root');
      // Fresh tmp: no dashboard keys / secrets file exists to leak in,
      // regardless of what the real checkout holds.
      assert.equal(await fs.stat(path.join(TMP_CWD, 'data', 'router-keys.json')).then(() => true).catch(() => false), false);
      assert.equal(await fs.stat(path.join(TMP_CWD, '.secrets.json')).then(() => true).catch(() => false), false);
    });

    setUserKeyPoolsCloudHandleForTests({ db: fakeDb as never, uid: UID } as never);

    await check('gate: no keys anywhere returns false (not a read failure)', async () => {
      fakeDb.resetCounts();
      assert.equal(await hasAnyRouterKey('legacy', 'legacy', UID), false);
      // One pool-doc read per provider, no retries on a clean miss.
      assert.equal(fakeDb.totalReads(), 3, `expected 3 pool reads, got ${String(fakeDb.totalReads())}`);
    });

    await check('turn: no keys at all fails with NO_PROVIDER_KEYS, not KEY_POOL_READ_FAILED', async () => {
      await assert.rejects(
        routeChatCompletion({ model: GROQ_MODEL, messages: [{ role: 'user', content: 'hi' }], ownerKey: 'legacy', googleSub: UID }),
        (err: unknown) => codeOf(err) === NO_PROVIDER_KEYS_CODE,
      );
    });

    // Seed both pools while healthy; failure injection starts after this.
    await check('setup: gemini + groq pool keys seed', async () => {
      const g = await addKeysToPool(UID, 'gemini', [{ key: FAKE_GEMINI_KEY }]);
      assert.equal(g.added.length, 1, `gemini seed rejected: ${JSON.stringify(g.rejected)}`);
      const q = await addKeysToPool(UID, 'groq', [{ key: FAKE_GROQ_KEY }]);
      assert.equal(q.added.length, 1, `groq seed rejected: ${JSON.stringify(q.rejected)}`);
      assert.equal((await readPoolKeysForCall(UID, 'gemini')).length, 1);
      assert.equal((await readPoolKeysForCall(UID, 'groq')).length, 1);
      assert.deepEqual(await readPoolKeysForCall(UID, 'openrouter'), []);
    });

    // Seed the model catalog from the pool store so a Groq model is
    // live for the turn-level check (same call as
    // test-pool-key-catalog-seed).
    await check('setup: catalog seeds the Groq model from the pool store', async () => {
      const added = await seedConfiguredProviderModels();
      assert.ok(added > 0, `expected models seeded, got ${String(added)}`);
    });

    await check('pool read: one provider failing throws KEY_POOL_READ_FAILED, the other still reads', async () => {
      setFailures('gemini');
      fakeDb.resetCounts();
      await assert.rejects(readPoolKeysForCall(UID, 'gemini'), (err: unknown) => isKeyPoolReadFailed(err));
      // 1 initial read + 2 retries (3 attempts total), then the coded error.
      assert.equal(fakeDb.readCounts.get('gemini'), 3, `gemini must be read 3x (3 attempts total), got ${String(fakeDb.readCounts.get('gemini'))}`);
      const groqRows = await readPoolKeysForCall(UID, 'groq');
      assert.equal(groqRows.length, 1, 'healthy groq pool must still read');
      assert.equal(fakeDb.readCounts.get('groq'), 1);
      setFailures();
    });

    await check('gate: gemini pool failing + groq healthy returns true (isolation already at the gate)', async () => {
      setFailures('gemini');
      fakeDb.resetCounts();
      assert.equal(await hasAnyRouterKey('legacy', 'legacy', UID), true);
      // Gemini read 3x (3 attempts total), groq read once and short-circuits — openrouter
      // is never touched.
      assert.equal(fakeDb.readCounts.get('gemini'), 3);
      assert.equal(fakeDb.readCounts.get('groq'), 1);
      assert.equal(fakeDb.readCounts.get('openrouter') ?? 0, 0);
      setFailures();
    });

    await check('gate: groq pool failing + gemini healthy returns true (mirror direction)', async () => {
      setFailures('groq');
      fakeDb.resetCounts();
      assert.equal(await hasAnyRouterKey('legacy', 'legacy', UID), true);
      // Gemini is tried first and succeeds — the failing groq pool is
      // never read at all.
      assert.equal(fakeDb.readCounts.get('gemini'), 1);
      assert.equal(fakeDb.readCounts.get('groq') ?? 0, 0);
      assert.equal(fakeDb.readCounts.get('openrouter') ?? 0, 0);
      setFailures();
    });

    await check('gate: total outage throws KEY_POOL_READ_FAILED with a bounded read count', async () => {
      setFailures('gemini', 'groq', 'openrouter');
      fakeDb.resetCounts();
      await assert.rejects(hasAnyRouterKey('legacy', 'legacy', UID), (err: unknown) => isKeyPoolReadFailed(err));
      // 3 providers x 3 attempts = 9 reads, no more.
      assert.equal(fakeDb.readCounts.get('gemini'), 3);
      assert.equal(fakeDb.readCounts.get('groq'), 3);
      assert.equal(fakeDb.readCounts.get('openrouter'), 3);
      assert.equal(fakeDb.totalReads(), 9);
      setFailures();
    });

    await check('listRouterKeys: a failing provider throws KEY_POOL_READ_FAILED out of the list (unwrapped throw site)', async () => {
      setFailures('gemini');
      await assert.rejects(listRouterKeys('gemini', { ownerKey: 'legacy', googleSub: UID }), (err: unknown) => isKeyPoolReadFailed(err));
      const groqKeys = await listRouterKeys('groq', { ownerKey: 'legacy', googleSub: UID });
      assert.equal(groqKeys.length, 1, 'healthy groq list must still return its key');
      assert.equal(groqKeys[0].provider, 'groq');
      setFailures();
    });

    await check('turn: total outage fails honestly with KEY_POOL_READ_FAILED and does not re-read past the gate', async () => {
      setFailures('gemini', 'groq', 'openrouter');
      fakeDb.resetCounts();
      await assert.rejects(
        routeChatCompletion({ model: GROQ_MODEL, messages: [{ role: 'user', content: 'hi' }], ownerKey: 'legacy', googleSub: UID }),
        (err: unknown) => codeOf(err) === KEY_POOL_READ_FAILED_CODE,
      );
      // The gate throws after 9 reads; the chain builder never runs,
      // so the turn adds no further pool reads.
      assert.equal(fakeDb.totalReads(), 9, `expected 9 pool reads on total outage, got ${String(fakeDb.totalReads())}`);
      setFailures();
    });

    // --- Turn-level isolation (F11, landed): hard check. ---
    await check('F11: turn with gemini pool failing + groq healthy proceeds on groq', async () => {
      setFailures('gemini');
      fakeDb.resetCounts();
      const originalFetch = globalThis.fetch;
      const fetchCalls: Array<{ url: string; authorization: string }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        fetchCalls.push({ url: String(input), authorization: headers.Authorization ?? '' });
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: 'hello from groq (F11 test)' } }],
            usage: { prompt_tokens: 3, completion_tokens: 4 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;
      try {
        // A KEY_POOL_READ_FAILED throw here is the F11 regression:
        // the keyedProviders loop must contain the failing gemini
        // pool read and serve the turn on healthy groq.
        const result = await routeChatCompletion({
          model: GROQ_MODEL,
          messages: [{ role: 'user', content: 'hi' }],
          ownerKey: 'legacy',
          googleSub: UID,
        });
        assert.equal(result.provider, 'groq', 'the turn must be served by the healthy provider');
        assert.equal(result.model, GROQ_MODEL);
        assert.ok((await result.response.text()).includes('hello from groq (F11 test)'), 'the served reply must come from the stubbed groq call');
        assert.equal(fetchCalls.length, 1, `expected exactly one provider call, got ${String(fetchCalls.length)}`);
        assert.ok(fetchCalls[0].url.includes('api.groq.com'), `provider call must go to groq, got ${fetchCalls[0].url}`);
        assert.ok(!fetchCalls[0].url.includes('generativelanguage.googleapis.com'), 'the failing gemini provider must never be called');
        assert.ok(fetchCalls[0].authorization.startsWith('Bearer gsk_'), 'the groq call must carry a groq pool key (prefix only)');
        // R2-P3-S23-L6: the per-turn cache is created before the gate,
        // so the gate's reads are the turn's reads — gate (gemini 3
        // attempts, failure cached + groq 1) + chain build (gemini 0 +
        // groq 0, cached; openrouter 1) + per-model list (groq 0,
        // cached) = 5 reads. The old gate-uncached shape paid 9.
        assert.equal(fakeDb.totalReads(), 5, `expected 5 pool reads on the partial-failure turn (gate 4 + chain 1 + per-model 0), got ${String(fakeDb.totalReads())}`);
        return 'pass';
      } finally {
        globalThis.fetch = originalFetch;
        setFailures();
      }
    });

    await check('F11: keyedProviders loop tolerates a per-provider pool-read failure (source pin)', async () => {
      const indexText = await fs.readFile(path.join(REPO_ROOT, 'server', 'router', 'index.ts'), 'utf-8');
      const loopStart = indexText.indexOf('const keyedProviders');
      const loopEnd = indexText.indexOf('pushChain(getChainForTask', loopStart);
      assert.ok(loopStart !== -1 && loopEnd !== -1, 'keyedProviders loop must exist in routeChatCompletion');
      const loopSlice = indexText.slice(loopStart, loopEnd);
      // Heuristic pin (the runtime check above is authoritative): the
      // loop region must handle a per-provider listRouterKeys throw
      // instead of letting it escape the turn.
      assert.ok(/catch/.test(loopSlice), 'keyedProviders loop must catch per-provider pool-read failures');
    });

    // --- Fix 1: F11 parallel-build isolation. assignDistinctKeys /
    // assignSpareKeys / tryRunParallelBuild must isolate per provider
    // exactly like the gate: one provider's pool-doc failure never
    // kills the run when another provider has healthy keys, and a
    // total outage throws the coded KEY_POOL_READ_FAILED — never a
    // silent empty key list, never a silent serial run. ---
    await check('F11-pb setup: second groq key seeds (two groq keys for the 2-coder run)', async () => {
      const q2 = await addKeysToPool(UID, 'groq', [{ key: FAKE_GROQ_KEY2 }]);
      assert.equal(q2.added.length, 1, `second groq seed rejected: ${JSON.stringify(q2.rejected)}`);
      assert.equal((await readPoolKeysForCall(UID, 'groq')).length, 2);
      setFailures();
    });

    await check('F11-pb (a): gemini pool failing + healthy groq keys → coders get groq keys', async () => {
      setFailures('gemini');
      const holder = 'f11-pb-a';
      let assigned: Awaited<ReturnType<typeof assignDistinctKeys>> = [];
      try {
        assigned = await assignDistinctKeys(2, holder, 'legacy', UID);
        assert.equal(assigned.length, 2, `expected 2 groq keys, got ${JSON.stringify(assigned.map((k) => `${k.provider}/${k.id}`))}`);
        for (const k of assigned) assert.equal(k.provider, 'groq', `coder key must come from the healthy provider, got ${k.provider}`);
      } finally {
        for (const k of assigned) await releaseKey(k.provider, k.key, holder, k.googleSub ?? undefined).catch(() => {});
        setFailures();
      }
    });

    await check('F11-pb (c): assignSpareKeys falls back per provider (gemini failing, groq spare found)', async () => {
      setFailures('gemini');
      const holder = 'f11-pb-c';
      const groqKeys = await listRouterKeys('groq', { ownerKey: 'legacy', googleSub: UID });
      assert.equal(groqKeys.length, 2, 'two groq keys must be listed for the spare check');
      let spares: Awaited<ReturnType<typeof assignSpareKeys>> = [];
      try {
        spares = await assignSpareKeys(new Set([groqKeys[0].id]), 1, holder, 'legacy', new Set(), UID);
        assert.equal(spares.length, 1, `expected 1 groq spare, got ${String(spares.length)}`);
        assert.equal(spares[0].provider, 'groq', `spare must come from the healthy provider, got ${spares[0].provider}`);
        assert.notEqual(spares[0].id, groqKeys[0].id, 'the spare must differ from the excluded key');
      } finally {
        for (const k of spares) await releaseKey(k.provider, k.key, holder, k.googleSub ?? undefined).catch(() => {});
        setFailures();
      }
    });

    await check('F11-pb (b): ALL providers failing → assignDistinctKeys throws KEY_POOL_READ_FAILED (not an empty list)', async () => {
      setFailures('gemini', 'groq', 'openrouter');
      try {
        await assert.rejects(
          assignDistinctKeys(2, 'f11-pb-b', 'legacy', UID),
          (err: unknown) => isKeyPoolReadFailed(err) && codeOf(err) === KEY_POOL_READ_FAILED_CODE,
        );
      } finally {
        setFailures();
      }
    });

    await check('F11-pb (b): ALL providers failing → assignSpareKeys throws KEY_POOL_READ_FAILED', async () => {
      setFailures('gemini', 'groq', 'openrouter');
      try {
        await assert.rejects(
          assignSpareKeys(new Set(), 1, 'f11-pb-b2', 'legacy', new Set(), UID),
          (err: unknown) => isKeyPoolReadFailed(err) && codeOf(err) === KEY_POOL_READ_FAILED_CODE,
        );
      } finally {
        setFailures();
      }
    });

    await check('F11-pb (a2): tryRunParallelBuild with gemini failing runs the coders on groq keys', async () => {
      setFailures('gemini');
      const sessionId = 'f11-pb-e2e';
      const projectDir = path.join(TMP_CWD, 'projects', sessionId);
      try {
        const result = await tryRunParallelBuild({
          planText: TWO_PART_PLAN,
          task: 'F11 test build',
          sessionId,
          execCtx: { sessionId, pairingId: null, googleSub: UID, parallelBuildRan: false } as never,
          coderFn: (async () => ({
            text: '--- FILE: page1.html ---\n<h1>one</h1>\n--- END FILE ---\n--- FILE: page2.html ---\n<h1>two</h1>\n--- END FILE ---\n',
            model: 'stub-groq',
          })) as never,
        });
        if (result === null) throw new Error('the parallel build must run (not fail-soft null) when groq keys are healthy');
        assert.equal(result.ran, true, 'the parallel build must report ran');
        assert.equal(result.parts.length, 2, `expected 2 coder parts, got ${String(result.parts.length)}`);
        for (const p of result.parts) assert.equal(p.provider, 'groq', `coder part must run on groq, got ${String(p.provider)}`);
        assert.equal(result.writtenFiles.length, 2, `expected 2 written files, got ${JSON.stringify(result.writtenFiles)}`);
        const page1 = await fs.readFile(path.join(projectDir, 'page1.html'), 'utf-8');
        assert.ok(page1.includes('<h1>one</h1>'), 'page1.html must contain the stub coder output');
        const page2 = await fs.readFile(path.join(projectDir, 'page2.html'), 'utf-8');
        assert.ok(page2.includes('<h1>two</h1>'), 'page2.html must contain the stub coder output');
      } finally {
        setFailures();
        await fs.rm(projectDir, { recursive: true, force: true });
        // Session-owner rows land in the tmp cwd's data/ (isolation
        // above), so there is no real-checkout residue to clean up.
      }
    });

    await check('F11-pb (d): tryRunParallelBuild with ALL providers failing throws KEY_POOL_READ_FAILED (no silent serial)', async () => {
      setFailures('gemini', 'groq', 'openrouter');
      try {
        await assert.rejects(
          tryRunParallelBuild({
            planText: TWO_PART_PLAN,
            task: 'F11 test build',
            sessionId: 'f11-pb-total',
            execCtx: { sessionId: 'f11-pb-total', pairingId: null, googleSub: UID, parallelBuildRan: false } as never,
            coderFn: (async () => ({ text: '', model: 'stub' })) as never,
          }),
          (err: unknown) => isKeyPoolReadFailed(err) && codeOf(err) === KEY_POOL_READ_FAILED_CODE,
        );
      } finally {
        setFailures();
      }
    });
  } finally {
    setUserKeyPoolsCloudHandleForTests(null);
    setFailures();
  }

  const passed = checks - failures.length;
  if (failures.length > 0) {
    console.error(`\ntest-provider-failure-isolation: ${String(passed)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-provider-failure-isolation: ${String(passed)}/${String(checks)} checks passed`);
}

await main();
