// Per-provider failure isolation (F11) — runtime tests.
//
// AUDIT F11 (NO-API-KEY-TURN-AUDIT.md §F11): `hasAnyRouterKey` deliberately
// proceeds when another provider has keys (keys.ts), but
// `routeChatCompletion`'s `keyedProviders` loop (server/router/index.ts:530)
// and its per-model `listRouterKeys` call (:580) re-read the pool UNWRAPPED
// — one provider's transient pool-doc failure throws KEY_POOL_READ_FAILED
// out of the whole turn even when another provider's keys are healthy.
// The gate's careful design is undone one screen later. (The gate + chain
// builder also re-read each provider's pool doc, so a total outage costs
// up to ~9 Firestore reads with backoff before the honest error.)
//
// SPEC (what the F11 fix must deliver — the isolation implementation is
// being written in parallel on its own branch):
//   1. One provider's pool-doc failure does NOT kill a turn that has
//      healthy keys on another provider — the turn proceeds on the
//      healthy provider.
//   2. The turn fails honestly with KEY_POOL_READ_FAILED only when ALL
//      providers failed (or no keys exist at all, which is the distinct
//      NO_PROVIDER_KEYS failure).
//   3. The gate + chain builder do not re-read every provider's pool doc
//      excessively on total outage — pool-doc reads stay bounded
//      (3 providers x (1 initial + 2 retries) = 9 at the gate).
//
// WHAT THIS FILE PROVES AT CHECKPOINT e761740 (no F11 fix in this
// worktree):
//   - The gate (`hasAnyRouterKey`) ALREADY isolates per provider: it
//     returns true when any provider has a key, remembers a per-provider
//     read failure, and throws KEY_POOL_READ_FAILED only when no provider
//     yielded a key. Its read count is bounded (3 attempts per failing
//     provider, short-circuit on the first healthy one).
//   - `readPoolKeysForCall` / `listRouterKeys` throw KEY_POOL_READ_FAILED
//     per provider (the unwrapped throw site the fix must contain).
//   - `routeChatCompletion` on TOTAL outage already fails honestly with
//     KEY_POOL_READ_FAILED at the gate, without re-reading (9 reads).
//   - `routeChatCompletion` with NO keys at all fails with the distinct
//     NO_PROVIDER_KEYS code.
// SPEC-ONLY checks (marked `specCheck`) cover the turn-level isolation
// itself: they PASS once the fix lands, and at this checkpoint they
// report SPEC-ONLY PENDING instead of failing the run — the file exits
// 0 either way, and the pending list names exactly what the fix must
// close. A spec check fails the run only on an UNEXPECTED error (a test
// bug, not the missing fix).
//
// FIX 1 (F11 parallel-build hole, this worktree): the same isolation
// now covers the parallel coders — assignDistinctKeys / assignSpareKeys
// / tryRunParallelBuild (checks prefixed F11-pb). These are HARD checks,
// not spec-only: they fail the run if the fix regresses.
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
// Exit 0 on pass (spec-pending checks listed, not failures), non-zero
// on failure.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
process.chdir(REPO_ROOT);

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
const specPending: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A spec-only check: `fn` returns 'pending' when the behaviour it
 * pins needs the F11 fix (not yet in this worktree) — recorded, not
 * failed. It returns normally when the fix is present and the spec
 * holds. Any throw is a real failure (test bug or regression). */
async function specCheck(name: string, fn: () => Promise<'pending' | 'pass'>): Promise<void> {
  checks += 1;
  try {
    const outcome = await fn();
    if (outcome === 'pending') {
      specPending.push(name);
      console.log(`  SPEC-ONLY PENDING: ${name}`);
    }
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

// The turn writes usage/key-state rows on success; snapshot the data
// files (and .secrets.json) so the run leaves the worktree untouched.
const DATA_DIR = path.join(REPO_ROOT, 'data');
const DATA_FILES = ['key-state.json', 'router-usage.json', 'router-keys.json'];
const dataExistedBefore = await fs.stat(DATA_DIR).then(() => true).catch(() => false);
const dataBackup = new Map<string, Buffer | null>();
for (const f of DATA_FILES) {
  dataBackup.set(f, await fs.readFile(path.join(DATA_DIR, f)).catch(() => null));
}
const secretsExistedBefore = await fs.stat(path.join(REPO_ROOT, '.secrets.json')).then(() => true).catch(() => false);

async function main(): Promise<void> {
  try {
    await check('setup: no pre-existing dashboard/secrets keys leak into the run', async () => {
      assert.equal(dataBackup.get('router-keys.json'), null, 'data/router-keys.json must not pre-exist for this test');
      assert.equal(secretsExistedBefore, false, '.secrets.json must not pre-exist for this test');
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

    // --- SPEC-ONLY: the turn-level isolation the F11 fix must deliver. ---
    await specCheck('SPEC-ONLY (F11): turn with gemini pool failing + groq healthy proceeds on groq', async () => {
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
        let result: Awaited<ReturnType<typeof routeChatCompletion>>;
        try {
          result = await routeChatCompletion({
            model: GROQ_MODEL,
            messages: [{ role: 'user', content: 'hi' }],
            ownerKey: 'legacy',
            googleSub: UID,
          });
        } catch (err) {
          if (isKeyPoolReadFailed(err) || codeOf(err) === KEY_POOL_READ_FAILED_CODE) {
            // Checkpoint behaviour (F11 as audited): the keyedProviders
            // loop re-reads the failing gemini pool unwrapped and the
            // whole turn dies, even though groq keys are healthy.
            return 'pending';
          }
          throw err;
        }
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

    await specCheck('SPEC-ONLY (F11): keyedProviders loop tolerates a per-provider pool-read failure (source pin)', async () => {
      const indexText = await fs.readFile(path.join(REPO_ROOT, 'server', 'router', 'index.ts'), 'utf-8');
      const loopStart = indexText.indexOf('const keyedProviders');
      const loopEnd = indexText.indexOf('pushChain(getChainForTask', loopStart);
      assert.ok(loopStart !== -1 && loopEnd !== -1, 'keyedProviders loop must exist in routeChatCompletion');
      const loopSlice = indexText.slice(loopStart, loopEnd);
      // Heuristic pin (the runtime check above is authoritative): the
      // loop region must handle a per-provider listRouterKeys throw
      // instead of letting it escape the turn.
      if (!/catch/.test(loopSlice)) return 'pending';
      return 'pass';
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
      const projectDir = path.join(REPO_ROOT, 'projects', sessionId);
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
        // write_to_file records the session owner in
        // data/session-owners.json — drop only this check's entry (and
        // the file if it ends up empty) so the run leaves no residue.
        const ownersPath = path.join(DATA_DIR, 'session-owners.json');
        const ownersRaw = await fs.readFile(ownersPath, 'utf-8').catch(() => null);
        if (ownersRaw !== null) {
          try {
            const owners = JSON.parse(ownersRaw) as Record<string, unknown>;
            delete owners[sessionId];
            if (Object.keys(owners).length === 0) await fs.rm(ownersPath, { force: true });
            else await fs.writeFile(ownersPath, JSON.stringify(owners, null, 2));
          } catch { /* ownership residue is git-ignored — never fail the check on it */ }
        }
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
    // Restore the data files the run may have touched (usage/key-state
    // rows on a served turn); remove the data dir if the run created it.
    for (const [f, buf] of dataBackup) {
      const p = path.join(DATA_DIR, f);
      if (buf === null) await fs.rm(p, { force: true });
      else await fs.writeFile(p, buf);
    }
    if (!dataExistedBefore) await fs.rmdir(DATA_DIR).catch(() => {});
  }

  const passed = checks - failures.length - specPending.length;
  if (failures.length > 0) {
    console.error(`\ntest-provider-failure-isolation: ${String(passed)}/${String(checks)} checks passed (${String(specPending.length)} spec-only pending)`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(
    `test-provider-failure-isolation: ${String(passed)}/${String(checks)} checks passed`
    + (specPending.length > 0 ? ` (${String(specPending.length)} spec-only pending the F11 fix)` : ' (no spec-only checks pending)'),
  );
}

await main();
