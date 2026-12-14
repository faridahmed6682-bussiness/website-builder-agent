/**
 * Integration tests for:
 *  1) Gmail-grouped keys, normalizeKeyGroup, Gmail-interleaved rotation (listRouterKeys)
 *  2) Per-Gmail parallel coder assignment (assignDistinctKeys, assignSpareKeys, runParallelCoders)
 *  3) Free-only per-task model preferences, all-models catalog (getAllModelsByTask),
 *     write/read validation rejecting paid/retired/live/tts/image/non-generative models,
 *     and routing overrides across llmClient & vision.
 *
 * Run standalone: `npx tsx server/agent/__tests__/test-gmail-groups-and-models.ts`
 */
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.NODE_ENV = 'test';

const { normalizeKeyGroup } = await import('../keyState.js');
const {
  addRouterKey,
  removeRouterKey,
  listRouterKeys,
  routerKeyStatus,
} = await import('../../router/keys.js');
const {
  assignDistinctKeys,
  assignSpareKeys,
  runParallelCoders,
} = await import('../parallelBuild.js');
const {
  setCatalogIdsForTests,
  isSelectableFreeModel,
  setTaskModelPreference,
  getTaskModelPreferences,
  getPreferredModelForTask,
  getAllModelsByTask,
  reloadModelPreferencesForTest,
  seedConfiguredProviderModels,
} = await import('../modelChain.js');
const {
  codingChain,
  planningChain,
  chatChain,
  routeTurnModel,
} = await import('../llmClient.js');
const { browserVisionChain } = await import('../vision.js');
const { runWithTurnIdentity } = await import('../turnIdentity.js');
const { newTurnUsage } = await import('../usage.js');

const DATA_DIR = path.resolve(process.cwd(), 'data');
const ROUTER_KEYS_FILE = path.join(DATA_DIR, 'router-keys.json');
const KEY_STATE_FILE = path.join(DATA_DIR, 'key-state.json');
const MODEL_PREFS_FILE = path.join(DATA_DIR, 'model-preferences.json');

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

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

const origRouterKeys = await snapshotFile(ROUTER_KEYS_FILE);
const origKeyState = await snapshotFile(KEY_STATE_FILE);
const origModelPrefs = await snapshotFile(MODEL_PREFS_FILE);

try {
  // -------------------------------------------------------------------------
  // 1) normalizeKeyGroup validation
  // -------------------------------------------------------------------------
  await check('normalizeKeyGroup accepts empty/valid emails & labels and rejects bad chars/length', () => {
    assert.deepStrictEqual(normalizeKeyGroup(undefined), { ok: true, group: undefined });
    assert.deepStrictEqual(normalizeKeyGroup('   '), { ok: true, group: undefined });
    assert.deepStrictEqual(normalizeKeyGroup(' Acct1@Gmail.com '), { ok: true, group: 'Acct1@Gmail.com' });
    assert.deepStrictEqual(normalizeKeyGroup('team_alpha-01.dev'), { ok: true, group: 'team_alpha-01.dev' });
    const badSpace = normalizeKeyGroup('acct 1@gmail.com');
    assert.strictEqual(badSpace.ok, false);
    const badChars = normalizeKeyGroup('acct<script>');
    assert.strictEqual(badChars.ok, false);
    const tooLong = normalizeKeyGroup('a'.repeat(65) + '@gmail.com');
    assert.strictEqual(tooLong.ok, false);
  });

  // -------------------------------------------------------------------------
  // 2) Gmail-grouped router keys & Gmail-interleaved rotation
  // -------------------------------------------------------------------------
  await check('addRouterKey stores group & listRouterKeys interleaves round-robin across Gmail groups', async () => {
    const k1 = await addRouterKey('gemini', 'AIzaSyTestGroup1Proj1_111111', 'proj-g1-1', 'owner-pairing-gmail-test', 'acct1@gmail.com');
    const k2 = await addRouterKey('gemini', 'AIzaSyTestGroup1Proj2_222222', 'proj-g1-2', 'owner-pairing-gmail-test', 'acct1@gmail.com');
    const k3 = await addRouterKey('gemini', 'AIzaSyTestGroup1Proj3_333333', 'proj-g1-3', 'owner-pairing-gmail-test', 'acct1@gmail.com');
    const k4 = await addRouterKey('gemini', 'AIzaSyTestGroup2Proj1_444444', 'proj-g2-1', 'owner-pairing-gmail-test', 'acct2@gmail.com');
    const k5 = await addRouterKey('gemini', 'AIzaSyTestGroup2Proj2_555555', 'proj-g2-2', 'owner-pairing-gmail-test', 'acct2@gmail.com');
    const k6 = await addRouterKey('gemini', 'AIzaSyTestGroup3Proj1_666666', 'proj-g3-1', 'owner-pairing-gmail-test', 'acct3@gmail.com');
    const createdIds = new Set([k1.id, k2.id, k3.id, k4.id, k5.id, k6.id]);

    try {
      const list = await listRouterKeys('gemini', { ownerKey: 'owner-pairing-gmail-test' });
      const ownTestKeys = list.filter((k) => createdIds.has(k.id));
      const groups = ownTestKeys.map((k) => k.group);
      // Must NOT take 3 acct1 keys in a row before touching acct2 & acct3.
      assert.deepStrictEqual(groups.slice(0, 3), ['acct1@gmail.com', 'acct2@gmail.com', 'acct3@gmail.com']);
      assert.deepStrictEqual(groups.slice(3, 5), ['acct1@gmail.com', 'acct2@gmail.com']);
      assert.strictEqual(groups[5], 'acct1@gmail.com');

      const status = await routerKeyStatus('owner-pairing-gmail-test');
      const expectedPairs: Array<[{ id: string }, string]> = [
        [k1, 'acct1@gmail.com'],
        [k2, 'acct1@gmail.com'],
        [k3, 'acct1@gmail.com'],
        [k4, 'acct2@gmail.com'],
        [k5, 'acct2@gmail.com'],
        [k6, 'acct3@gmail.com'],
      ];
      for (const [added, expectedGroup] of expectedPairs) {
        const found = status.find((s) => s.id === added.id);
        assert.ok(found, `expected status entry for ${added.id}`);
        assert.strictEqual(found.group, expectedGroup);
        assert.ok(!JSON.stringify(found).includes('AIzaSyTestGroup'), 'routerKeyStatus must never expose plaintext keys');
      }
    } finally {
      for (const added of [k1, k2, k3, k4, k5, k6]) {
        await removeRouterKey(added.id, 'owner-pairing-gmail-test');
      }
    }
  });

  // -------------------------------------------------------------------------
  // 3) Per-Gmail parallel coders + spare keys + groupName reporting
  // -------------------------------------------------------------------------
const { releaseKey } = await import('../keyState.js');

  await check('assignDistinctKeys prioritizes distinct Gmail groups and Gemini-first', async () => {
    const added: Array<{ id: string; provider: 'gemini' | 'groq'; key: string; group: string }> = [];
    const holderDistinct = `run-gmail-distinct-${Date.now()}`;
    const holderFallback = `run-gmail-fallback-${Date.now()}`;
    try {
      const specs: Array<{ provider: 'gemini' | 'groq'; key: string; projectId: string; group: string }> = [
        { provider: 'gemini', key: 'AIzaTestParallelG1A_001', projectId: 'p1', group: 'acct1@gmail.com' },
        { provider: 'gemini', key: 'AIzaTestParallelG1B_002', projectId: 'p2', group: 'acct1@gmail.com' },
        { provider: 'gemini', key: 'AIzaTestParallelG1C_003', projectId: 'p3', group: 'acct1@gmail.com' },
        { provider: 'gemini', key: 'AIzaTestParallelG2A_004', projectId: 'p4', group: 'acct2@gmail.com' },
        { provider: 'gemini', key: 'AIzaTestParallelG3A_005', projectId: 'p5', group: 'acct3@gmail.com' },
        { provider: 'groq', key: 'gsk_TestParallelGroq_006', projectId: 'p6', group: 'acct4@gmail.com' },
      ];
      for (const s of specs) {
        const res = await addRouterKey(s.provider, s.key, s.projectId, 'owner-pairing-gmail-test', s.group);
        added.push({ id: res.id, provider: s.provider, key: s.key, group: s.group });
      }
      const picked = await assignDistinctKeys(3, holderDistinct, 'owner-pairing-gmail-test');
      assert.strictEqual(picked.length, 3);
      assert.ok(picked.every((k) => k.provider === 'gemini'), 'coders must be Gemini-first');
      const groups = new Set(picked.map((k) => k.group));
      assert.strictEqual(groups.size, 3, `expected 3 distinct Gmail groups, got ${JSON.stringify([...groups])}`);

      for (const k of picked) {
        await releaseKey(k.provider, k.key, holderDistinct);
      }

      // Fallback when fewer distinct Gmails exist than requested coders (3 coders across 2 Gmails):
      await removeRouterKey(added[4].id, 'owner-pairing-gmail-test'); // remove acct3
      const pickedFallback = await assignDistinctKeys(3, holderFallback, 'owner-pairing-gmail-test');
      assert.strictEqual(pickedFallback.length, 3);
      const fbGroups = new Set(pickedFallback.map((k) => k.group));
      assert.strictEqual(fbGroups.size, 2, 'must cover both available Gmails before reusing acct1');
      for (const k of pickedFallback) {
        await releaseKey(k.provider, k.key, holderFallback);
      }
    } finally {
      for (const k of added) {
        await releaseKey(k.provider, k.key, holderDistinct).catch(() => {});
        await releaseKey(k.provider, k.key, holderFallback).catch(() => {});
        await removeRouterKey(k.id, 'owner-pairing-gmail-test').catch(() => {});
      }
    }
  });

  await check('assignSpareKeys excludes failed coders Gmail groups first', async () => {
    const k1 = await addRouterKey('gemini', 'AIzaTestSpareG1_001', 'sp1', 'owner-pairing-gmail-test', 'failed@gmail.com');
    const k2 = await addRouterKey('gemini', 'AIzaTestSpareG2_002', 'sp2', 'owner-pairing-gmail-test', 'fresh@gmail.com');
    const holder = `run-spare-exclude-${Date.now()}`;
    try {
      const excludeGroups = new Set<string>(['group:failed@gmail.com']);
      const spares = await assignSpareKeys(new Set<string>(), 1, holder, 'owner-pairing-gmail-test', excludeGroups);
      assert.strictEqual(spares.length, 1);
      assert.strictEqual(spares[0].group, 'fresh@gmail.com');
      for (const s of spares) {
        await releaseKey(s.provider, s.key, holder);
      }
    } finally {
      await releaseKey('gemini', 'AIzaTestSpareG1_001', holder).catch(() => {});
      await releaseKey('gemini', 'AIzaTestSpareG2_002', holder).catch(() => {});
      await removeRouterKey(k1.id, 'owner-pairing-gmail-test').catch(() => {});
      await removeRouterKey(k2.id, 'owner-pairing-gmail-test').catch(() => {});
    }
  });

  const { ensureSessionAccess } = await import('../sessionOwnership.js');

  await check('runParallelCoders reports groupName cleanly in results, usage steps, and step events without leaking keys', async () => {
    const testSessionId = `test-gmail-parallel-${Date.now()}`;
    const sessionDir = path.resolve(process.cwd(), 'projects', testSessionId);
    ensureSessionAccess(testSessionId, 'legacy');
    try {
      const stepEvents: Array<{ label: string; detail?: string; output?: string; status?: string }> = [];
      const ledger = newTurnUsage(testSessionId);
      const fakeKeys = [
        { id: 'p-g1', provider: 'gemini' as const, name: 'Test Gemini 1', key: 'AIzaSecretKeyShouldNeverLeak_1111', projectId: 'pg1', source: 'dashboard' as const, cooldownUntil: 0, addedAt: 1, uses: 0, group: 'alpha@gmail.com' },
        { id: 'p-g2', provider: 'gemini' as const, name: 'Test Gemini 2', key: 'AIzaSecretKeyShouldNeverLeak_2222', projectId: 'pg2', source: 'dashboard' as const, cooldownUntil: 0, addedAt: 2, uses: 0, group: 'beta@gmail.com' },
      ];
      setCatalogIdsForTests(['gemini-3.8-flash', 'gemini-3.5-flash-lite']);

      const result = await runParallelCoders({
        task: 'Build alpha and beta modules',
        architecture: 'Minimal two-module layout',
        parts: [
          { title: 'Part A', files: ['src/a.ts'] },
          { title: 'Part B', files: ['src/b.ts'] },
        ],
        sessionId: testSessionId,
        execCtx: {
          sessionId: testSessionId,
          pairingId: null,
          onAgentStep: (step) => {
            stepEvents.push({ label: step.label, detail: step.detail, output: step.output, status: step.status });
          },
        },
        usageLedger: ledger,
        keys: fakeKeys,
        spareKeys: [],
        coderFn: async ({ user }) => {
          const target = user.includes('src/a.ts') ? 'src/a.ts' : 'src/b.ts';
          return {
            text: `--- FILE: ${target} ---\nexport const ok = true;\n--- END FILE ---`,
            model: 'gemini-3.8-flash',
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          };
        },
      });

      assert.strictEqual(result.parts.length, 2);
      const resultGroups = result.parts.map((r) => r.groupName).sort();
      assert.deepStrictEqual(resultGroups, ['alpha@gmail.com', 'beta@gmail.com']);

      const stepGroups = ledger.steps.map((s) => s.groupName).filter(Boolean).sort();
      assert.deepStrictEqual(stepGroups, ['alpha@gmail.com', 'beta@gmail.com']);

      const outputs = stepEvents.map((e) => e.output || '').join('\n');
      assert.ok(outputs.includes('Group: alpha@gmail.com'), 'step event should show Group: alpha@gmail.com');
      assert.ok(outputs.includes('Group: beta@gmail.com'), 'step event should show Group: beta@gmail.com');
      assert.ok(!outputs.includes('AIzaSecretKeyShouldNeverLeak'), 'step events must NEVER contain API keys');
    } finally {
      setCatalogIdsForTests(null);
      await fs.rm(sessionDir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // 4) Free-only per-task model selection & enforcement
  // -------------------------------------------------------------------------
  await check('setTaskModelPreference & getTaskModelPreferences reject paid/retired/live/tts/image/non-generative models at write & read', async () => {
    await restoreFile(MODEL_PREFS_FILE, null);
    reloadModelPreferencesForTest();
    setCatalogIdsForTests([
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
      'openai/gpt-oss-120b',
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      // Simulate if a non-generative model was cataloged
      'gemini-embedding-001',
    ]);

    try {
      const blocked = [
        'gemini-4-neon',
        'gemini-4-carbon',
        'gemini-4-argon',
        'gemini-3.1-pro-preview',
        'gemini-3.1-pro',
        'gemini-4-genie',
        'genie-4',
        'omni-flash',
        'nano-banana-pro',
        'lyria-realtime',
        'gemini-4-live',
        'gemini-3.8-flash-tts',
        'gemini-3.1-flash-lite-image',
        'gemini-embedding-001',
        'gemini-decision-1',
        'auto:smart',
        'uncatalogued-paid-model',
      ];
      for (const bad of blocked) {
        const res = await setTaskModelPreference('coding', bad);
        assert.strictEqual(res.ok, false, `expected ${bad} to be rejected`);
        assert.strictEqual(isSelectableFreeModel(bad).ok, false, `isSelectableFreeModel(${bad}) must be false`);
      }

      // Reject saving text preferences under read-only voice/tts tasks
      const voiceTaskWrite = await setTaskModelPreference('voice', 'gemini-3.8-flash');
      assert.strictEqual(voiceTaskWrite.ok, false);
      const ttsTaskWrite = await setTaskModelPreference('tts', 'gemini-3.8-flash');
      assert.strictEqual(ttsTaskWrite.ok, false);

      // Accept valid free generative models & verify chains honor them
      assert.strictEqual((await setTaskModelPreference('coding', 'gemini-3.8-flash')).ok, true);
      assert.strictEqual((await setTaskModelPreference('planning', 'nvidia/nemotron-3-ultra-550b-a55b:free')).ok, true);
      assert.strictEqual((await setTaskModelPreference('chat', 'gemini-3.5-flash-lite')).ok, true);
      assert.strictEqual((await setTaskModelPreference('vision', 'gemini-3.8-flash')).ok, true);

      assert.strictEqual(getPreferredModelForTask('coding'), 'gemini-3.8-flash');
      // Pass2: owner preferences apply only on owner/admin turns.
      runWithTurnIdentity({ ownerKey: 'owner-pairing-gmail-test', isOwnerOrAdmin: true }, () => {
        assert.strictEqual(codingChain()[0], 'gemini-3.8-flash');
        assert.strictEqual(planningChain()[0], 'nvidia/nemotron-3-ultra-550b-a55b:free');
        assert.strictEqual(chatChain()[0], 'gemini-3.5-flash-lite');
        assert.strictEqual(browserVisionChain()[0], 'gemini-3.8-flash');
        assert.strictEqual(routeTurnModel('build a landing page', 'fallback-model', 'coding'), 'gemini-3.8-flash');
      });

      // All-models grouped output includes all 6 categories & marks voice/tts read-only
      const byTask = getAllModelsByTask({
        voiceModels: ['gemini-4-live', 'gemini-3.8-live'],
        ttsModels: ['gemini-3.8-flash-tts'],
      });
      assert.ok(byTask.coding.some((m) => m.id === 'gemini-3.8-flash'));
      assert.ok(!byTask.coding.some((m) => m.id === 'gemini-embedding-001'));
      assert.ok(byTask.vision.every((m) => !m.id.includes('gpt-oss')));
      assert.ok(byTask.voice.every((m) => m.selectable === false));
      assert.ok(byTask.tts.every((m) => m.selectable === false));

      // Read-time enforcement: tamper data/model-preferences.json on disk & verify paid/TTS IDs drop
      await fs.writeFile(
        MODEL_PREFS_FILE,
        JSON.stringify({
          coding: 'gemini-4-neon',
          planning: 'gemini-4-hydrogen',
          chat: 'gemini-4-live',
          vision: 'gemini-3.8-flash-tts',
        }),
        'utf-8',
      );
      reloadModelPreferencesForTest();
      assert.deepStrictEqual(getTaskModelPreferences(), { planning: 'gemini-4-hydrogen' });
    } finally {
      setCatalogIdsForTests(null);
    }
  });

  // -------------------------------------------------------------------------
  // R2P1 L5: picker + preferences honour the caller's keyed providers
  // -------------------------------------------------------------------------
  await check('R2P1 L5: keyless-provider models are unselectable with a hint, and cannot be stored', async () => {
    const savedGemini = process.env.GEMINI_API_KEYS;
    const savedGroq = process.env.GROQ_API_KEYS;
    const savedOr = process.env.OPENROUTER_API_KEYS;
    process.env.GEMINI_API_KEYS = 'fake-gemini-key';
    process.env.GROQ_API_KEYS = 'fake-groq-key';
    process.env.OPENROUTER_API_KEYS = 'fake-or-key';
    try {
      const added = await seedConfiguredProviderModels();
      assert.ok(added > 0, `expected configured models seeded, got ${String(added)}`);
      // Gemini-only caller: Groq + OpenRouter models stay visible but
      // unselectable, with the missing key named.
      const geminiOnly = getAllModelsByTask({ keyedProviders: new Set(['gemini']) });
      const geminiEntry = geminiOnly.coding.find((m) => m.id === 'gemini-3.8-flash');
      assert.ok(geminiEntry?.selectable, 'a Gemini model must stay selectable for a Gemini-keyed caller');
      const groqEntry = geminiOnly.coding.find((m) => m.id === 'openai/gpt-oss-120b');
      assert.ok(groqEntry, 'the Groq model must still be listed (visible, not filtered out)');
      assert.strictEqual(groqEntry.selectable, false, 'a Groq model must be unselectable for a caller with no Groq key');
      assert.match(groqEntry.desc, /needs a Groq key/, `hint must name the missing key, got: ${groqEntry.desc}`);
      const orEntry = geminiOnly.coding.find((m) => m.id === 'openrouter/free');
      assert.ok(orEntry, 'the auto-router must still be listed');
      assert.strictEqual(orEntry.selectable, false, 'openrouter/free must be unselectable for a caller with no OpenRouter key');
      assert.match(orEntry.desc, /needs a OpenRouter key/);
      // The write path rejects the same choice, and accepts it once
      // the provider is keyed.
      assert.strictEqual(isSelectableFreeModel('openai/gpt-oss-120b', { keyedProviders: new Set(['gemini']) }).ok, false);
      const rejected = await setTaskModelPreference('coding', 'openai/gpt-oss-120b', { keyedProviders: new Set(['gemini']) });
      assert.strictEqual(rejected.ok, false, 'storing a Groq model without a Groq key must fail');
      assert.match(!rejected.ok ? rejected.reason : '', /needs a Groq key/);
      assert.strictEqual(isSelectableFreeModel('openai/gpt-oss-120b', { keyedProviders: new Set(['gemini', 'groq']) }).ok, true);
      const accepted = await setTaskModelPreference('coding', 'openai/gpt-oss-120b', { keyedProviders: new Set(['gemini', 'groq']) });
      assert.strictEqual(accepted.ok, true, 'storing a Groq model with a Groq key must succeed');
      // Without keyedProviders the old behaviour stands (no gate).
      assert.strictEqual(isSelectableFreeModel('openai/gpt-oss-120b').ok, true);
      const unfiltered = getAllModelsByTask({});
      assert.ok(unfiltered.coding.find((m) => m.id === 'openai/gpt-oss-120b')?.selectable, 'without keyed providers every catalog model stays selectable');
    } finally {
      const restoreEnv = (key: string, saved: string | undefined): void => {
        if (saved === undefined) delete process.env[key]; else process.env[key] = saved;
      };
      restoreEnv('GEMINI_API_KEYS', savedGemini);
      restoreEnv('GROQ_API_KEYS', savedGroq);
      restoreEnv('OPENROUTER_API_KEYS', savedOr);
      // The seeded 'configured' entries stay in this process's catalog,
      // but this is the last check — the process exits next. The stored
      // preference is restored by the file's finally block.
    }
  });

  console.log(`gmail-groups-and-models: all ${String(passed)} checks passed`);
} finally {
  await restoreFile(ROUTER_KEYS_FILE, origRouterKeys);
  await restoreFile(KEY_STATE_FILE, origKeyState);
  await restoreFile(MODEL_PREFS_FILE, origModelPrefs);
  reloadModelPreferencesForTest();
}
