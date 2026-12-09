// Free Live models — translate / transcribe lists + text-chain guard.
//
// Run: npx tsx server/agent/__tests__/test-live-models.ts
// Exit 0 on pass, non-zero on failure.
//
// Pins the Live API model lists added by the free-models-live slice
// (no live keys, no network — pure constants + cold-boot chain getters):
//   - LIVE_TRANSLATE_MODELS order: gemini-4-live-translate first,
//     gemini-3.5-live-translate-preview second; liveTranslateModels()
//     returns a copy in the same order
//   - VOICE_TRANSCRIBE_LIVE_MODELS lists only gemini-3.5-transcribe-live
//   - NO Live API model id appears in any text chain: the seed chains
//     (CODING / PLANNING / CHAT / CHEAP) and the cold-boot getters
//     (cheapChain / chatChain / codingChain / planningChain) contain
//     none of the Live / Live Translate / Live Transcribe ids, and the
//     TTS chain contains none either. Live API models speak only over a
//     WebSocket (BidiGenerateContent) — a generateContent / chatOnce call
//     on one would fail — so they must never be routable into a text
//     chain, including the translate path's cheapChain().
//   - The guard is pattern-based, not list-based (M4, audit slice 29):
//     production's isModelExcluded() rejects any Live-shaped id, so an
//     id never registered in any Live list is still caught; a
//     catalog-seeded chain and verifyLive() (the env-override path)
//     are checked too, not just cold boot.

import assert from 'node:assert';

// Cold boot, like test-gemini-chat-chain.ts: no keys, no env chain
// overrides, so the chain getters fall back to seeds / auto: floors and
// never touch the network or a live catalog.
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FREE_LLM_API_MODEL_CHAT = '';
process.env.FREE_LLM_API_MODEL_CHEAP = '';
process.env.FREE_LLM_API_MODEL_CODING = '';
process.env.FREE_LLM_API_MODEL_PLANNING = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

const { LIVE_TRANSLATE_MODELS, liveTranslateModels } = await import('../liveTranslate.ts');
const { VOICE_LIVE_MODELS, VOICE_TRANSCRIBE_LIVE_MODELS } = await import('../voiceLive.ts');
const { TTS_MODELS } = await import('../voiceTts.ts');
const {
  isModelExcluded,
  verifyLive,
  setCatalogIdsForTests,
  getChainForTask,
} = await import('../modelChain.ts');
const {
  CODING_SEED,
  PLANNING_SEED,
  CHAT_SEED,
  CHEAP_SEED,
  cheapChain,
  chatChain,
  codingChain,
  planningChain,
} = await import('../llmClient.ts');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Every model id that may only be spoken to over the Live API. */
const LIVE_API_MODEL_IDS: readonly string[] = [
  ...VOICE_LIVE_MODELS,
  ...LIVE_TRANSLATE_MODELS,
  ...VOICE_TRANSCRIBE_LIVE_MODELS,
];

function assertNoLiveModels(chain: readonly string[], label: string): void {
  for (const id of LIVE_API_MODEL_IDS) {
    assert.ok(!chain.includes(id), `${label} must not contain Live API model ${id}`);
  }
}

// 1. Live Translate list: 4 first, 3.5 preview second; no duplicates.
check('LIVE_TRANSLATE_MODELS order is 4-live-translate first', () => {
  assert.deepStrictEqual([...LIVE_TRANSLATE_MODELS], [
    'gemini-4-live-translate',
    'gemini-3.5-live-translate-preview',
  ]);
  assert.strictEqual(new Set(LIVE_TRANSLATE_MODELS).size, LIVE_TRANSLATE_MODELS.length);
});

// 2. The accessor returns the same list, as a copy (mutating the
//    returned array must not corrupt the exported constant).
check('liveTranslateModels() returns a copy in the same order', () => {
  const models = liveTranslateModels();
  assert.deepStrictEqual(models, [...LIVE_TRANSLATE_MODELS]);
  models.push('gemini-4-live-translate');
  assert.strictEqual(LIVE_TRANSLATE_MODELS.length, 2);
});

// 3. Live transcription list: the 3.5 transcribe-live model only.
check('VOICE_TRANSCRIBE_LIVE_MODELS lists only gemini-3.5-transcribe-live', () => {
  assert.deepStrictEqual([...VOICE_TRANSCRIBE_LIVE_MODELS], ['gemini-3.5-transcribe-live']);
});

// 4. No Live API model id in any text-chain SEED.
check('no Live API model id in any text-chain seed', () => {
  assertNoLiveModels(CODING_SEED, 'CODING_SEED');
  assertNoLiveModels(PLANNING_SEED, 'PLANNING_SEED');
  assertNoLiveModels(CHAT_SEED, 'CHAT_SEED');
  assertNoLiveModels(CHEAP_SEED, 'CHEAP_SEED');
});

// 5. No Live API model id in any cold-boot text chain getter — this is
//    the chain the translate path's cheapChain() actually returns, so a
//    Live Translate id here would mean translateText could call a Live
//    model via chatOnce (which cannot work).
check('no Live API model id in any cold-boot text chain', () => {
  assertNoLiveModels(cheapChain(), 'cheapChain()');
  assertNoLiveModels(chatChain(), 'chatChain()');
  assertNoLiveModels(codingChain(), 'codingChain()');
  assertNoLiveModels(planningChain(), 'planningChain()');
});

// 6. The TTS chain is a generateContent chain too — no Live API id in it.
check('no Live API model id in the TTS chain', () => {
  assertNoLiveModels(TTS_MODELS, 'TTS_MODELS');
});

// 7. The three Live lists are disjoint — a model id belongs to exactly
//    one Live surface, so a future session can never pick the wrong one.
check('Live, Live Translate and Live Transcribe lists are disjoint', () => {
  const all = [...VOICE_LIVE_MODELS, ...LIVE_TRANSLATE_MODELS, ...VOICE_TRANSCRIBE_LIVE_MODELS];
  assert.strictEqual(new Set(all).size, all.length, 'a Live model id appears in two lists');
});

// 8. (R1 M2) No TTS model id in any text chain — *-tts ids are voice
//    only (voiceTts.ts drives them directly, never via the catalog), so
//    they must never be routable into a text/coding/chat chain. The
//    assertion is about TEXT seeds/chains, not TTS_MODELS itself, which
//    legitimately lists the TTS ids.
check('no *-tts model id in any text-chain seed or cold-boot chain', () => {
  const assertNoTtsModels = (chain: readonly string[], label: string): void => {
    for (const id of chain) {
      assert.ok(!/-tts/i.test(id), `${label} must not contain TTS model ${id}`);
    }
  };
  assertNoTtsModels(CODING_SEED, 'CODING_SEED');
  assertNoTtsModels(PLANNING_SEED, 'PLANNING_SEED');
  assertNoTtsModels(CHAT_SEED, 'CHAT_SEED');
  assertNoTtsModels(CHEAP_SEED, 'CHEAP_SEED');
  assertNoTtsModels(cheapChain(), 'cheapChain()');
  assertNoTtsModels(chatChain(), 'chatChain()');
  assertNoTtsModels(codingChain(), 'codingChain()');
  assertNoTtsModels(planningChain(), 'planningChain()');
  // The TTS ids themselves are excluded at ingestion, so a catalog that
  // lists them still cannot route them into a text chain.
  for (const id of TTS_MODELS) assert.ok(/-tts/i.test(id), `TTS_MODELS entry ${id} is expected to be a *-tts id`);
});

// 9. (M4, audit slice 29) The list-membership guard above is
//    self-referential: the "Live ids" set is built from production's
//    own Live lists, so a Live-capable id that was never registered in
//    any of those lists is invisible to it. The pattern guard below
//    does not depend on registration — production's isModelExcluded()
//    rejects any id shaped like a Live model (/-live/, /native-audio/,
//    modelChain.ts EXCLUDED_MODEL_PATTERNS). First prove the pattern
//    actually covers the registered lists (else this guard is vacuous),
//    then prove it catches ids that exist in NO list.
check('isModelExcluded() rejects every registered Live id (pattern guard is not vacuous)', () => {
  for (const id of LIVE_API_MODEL_IDS) {
    assert.ok(isModelExcluded(id), `registered Live id ${id} must be excluded by the pattern guard`);
  }
});
check('isModelExcluded() rejects Live-shaped ids registered in no list', () => {
  const unregisteredLiveIds = [
    'gemini-9.9-live',
    'gemini-3.8-live-turbo',
    'gemini-2.5-flash-native-audio-preview',
    'gemini-4-live-translate-v2',
  ];
  for (const id of unregisteredLiveIds) {
    assert.ok(!LIVE_API_MODEL_IDS.includes(id), `test fixture ${id} must not be a registered Live id`);
    assert.ok(isModelExcluded(id), `unregistered Live-shaped id ${id} must be excluded by the pattern guard`);
  }
  // And a legitimate free text id must NOT be excluded — the pattern
  // is a scalpel, not a blanket ban on the chain.
  for (const id of ['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite']) {
    assert.ok(!isModelExcluded(id), `legitimate text id ${id} must not be excluded`);
  }
});
check('no excluded (Live-shaped) id in any text-chain seed or cold-boot chain', () => {
  const assertNoExcluded = (chain: readonly string[], label: string): void => {
    for (const id of chain) {
      assert.ok(!isModelExcluded(id), `${label} must not contain excluded model ${id}`);
    }
  };
  assertNoExcluded(CODING_SEED, 'CODING_SEED');
  assertNoExcluded(PLANNING_SEED, 'PLANNING_SEED');
  assertNoExcluded(CHAT_SEED, 'CHAT_SEED');
  assertNoExcluded(CHEAP_SEED, 'CHEAP_SEED');
  assertNoExcluded(cheapChain(), 'cheapChain()');
  assertNoExcluded(chatChain(), 'chatChain()');
  assertNoExcluded(codingChain(), 'codingChain()');
  assertNoExcluded(planningChain(), 'planningChain()');
});

// 10. (M4) Chains built from a LIVE catalog, not just cold boot: seed
//     the catalog with a Live id alongside legitimate ids and prove
//     the catalog-built chain still drops it. verifyLive() is the
//     env-override path (llmClient verifiedEnvChain) — a Live id in an
//     env override must not survive it even when the catalog lists it.
check('catalog-built chains and env-override verification drop a Live id the catalog lists', () => {
  setCatalogIdsForTests(['gemini-4-live', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  try {
    assert.deepStrictEqual(
      verifyLive(['gemini-4-live', 'gemini-3.8-flash']),
      ['gemini-3.8-flash'],
      'verifyLive must drop a catalog-listed Live id',
    );
    const chainModels = getChainForTask('chat').map((e) => e.model);
    assert.ok(!chainModels.includes('gemini-4-live'), 'catalog-built chat chain must not contain gemini-4-live');
    assert.ok(chainModels.includes('gemini-3.8-flash'), 'catalog-built chat chain must still contain the legitimate ids (chain was really built)');
    for (const id of chainModels) {
      assert.ok(!isModelExcluded(id), `catalog-built chat chain must not contain excluded model ${id}`);
    }
  } finally {
    setCatalogIdsForTests(null);
  }
});

console.log(`\nlive-models: ${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('failures:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
