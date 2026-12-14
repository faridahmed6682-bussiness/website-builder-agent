// Tool-schema proof — mocks/stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/tool-schema-proof.mts
// Proves (Step 4, P0):
//  1. The Gemini path offers exactly the core tools — the same name set
//     the OpenAI-compatible path sends. The 18 dropped tools are exactly
//     the expected list, and each keeps a live executor (no capability
//     deleted, only the per-call declaration cost removed).
//     C6 (2026-12-02): the counts are SINGLE-SOURCED — the proof asserts
//     the invariant filterCoreTools(serverTools) == CORE_TOOL_NAMES and
//     derives every other count from CORE_TOOL_NAMES.size (100 since the
//     R1 H4 re-registration of the four precise-edit tools, 118
//     serverTools). No count is hardcoded here AND
//     in test-routing-matrix.ts: that test pins 100 because the
//     matrix TEXT says "100 core tools"; the proof pins the invariant.
//  2. Tool-schema token size before vs after, on both paths
//     (estimateTokens, ~1 token / 4 chars).
//  3. Behavioural: driving runGeminiAgentLoop with a fake Gemini client,
//     no round's declarations contain any of the 18 dropped tools, the
//     loop never executes a dropped tool, and the final (16th) round is
//     sent with NO tools at all (system instruction preserved).
//  4. No raw `functionDeclarations: serverTools` remains in server/agent.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI, GenerateContentResponse, type CreateChatParameters, type GenerateContentConfig, type SendMessageParameters } from '@google/genai';
import { asRecord, asString, isRecord } from './proof-helpers.ts';

// --- Fake keys (obviously not real) / no keys at all ------------------------
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_API_KEYS;
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

// --- Isolated data dir (memory.ts resolves data/ from process.cwd()) --------
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tool-schema-proof-'));
process.chdir(tmpDir);
await fs.mkdir(path.join(tmpDir, 'data', 'chats'), { recursive: true });

// Dynamic imports AFTER chdir, so server modules bind to the temp dir.
const { serverTools, CORE_TOOL_NAMES, filterCoreTools, selectTurnTools } = await import('../server/agent/geminiService.ts');
const { estimateTokens } = await import('../server/agent/usage.ts');
const { toOpenAITools, runGeminiAgentLoop } = await import('../server/agent/apiOrchestrator.ts');

const names = (decls: Array<{ name?: string }>): string[] =>
  decls.map((d) => d.name).filter((n): n is string => typeof n === 'string');
const sorted = (xs: string[]) => [...xs].sort();

// The 18 tools dropped from the Gemini path's native declarations.
const EXPECTED_DROPPED = sorted([
  // Legacy aliases (canonical tool kept)
  'fileRead', 'fileWrite', 'fileEdit', 'bash',
  // Claw harness
  'claw_doctor', 'claw_status', 'claw_acp', 'claw_prompt',
  'omx_protocol', 'clawhip_router', 'lazycodex_runner',
  // Stubs / thin wrappers with a kept canonical tool
  'figma_import', 'focus_mode', 'set_up_oauth', 'remove_oauth',
  'cloudsql_update_schema',
  // Covered by remind + queue_job
  'schedule',
  // Bolt.diy action model (added by the bolt merge, not a core tool)
  'bolt_actions',
]);

// --- 1. Counts, sets, executors --------------------------------------------
// C6: single-sourced — the invariant is filterCoreTools(serverTools)
// == CORE_TOOL_NAMES. No count is hardcoded here (the registry is the
// source of truth); CORE_TOOL_NAMES.size is the core count everywhere
// below, so adding a tool can never make this proof and
// test-routing-matrix.ts contradict each other again.
const allNames = names(serverTools);
// Pass3 C16-M5/F9 (annotated pin): generate_image is owner-only AND
// withheld entirely while the shared FreeLLM backend is unconfigured
// (this proof deletes FREE_LLM_API_* above), so the owner set here is
// CORE minus generate_image (101 of 102). With a configured backend
// the owner set is the full 102 — asserted right below.
const coreDecls = filterCoreTools(serverTools);
assert.strictEqual(CORE_TOOL_NAMES.size, 102, 'core registry stays 102');
assert.strictEqual(coreDecls.length, CORE_TOOL_NAMES.size - 1, `unconfigured: filterCoreTools should keep every core tool except generate_image, got ${String(coreDecls.length)} of ${String(CORE_TOOL_NAMES.size)}`);
assert.deepStrictEqual(sorted(names(coreDecls)), sorted([...CORE_TOOL_NAMES].filter((n) => n !== 'generate_image')), 'unconfigured filtered declarations must equal CORE_TOOL_NAMES minus generate_image');
process.env.FREE_LLM_API_KEY = 'proof-dummy-key';
process.env.FREE_LLM_API_URL = 'https://llm.invalid';
try {
  const configured = filterCoreTools(serverTools);
  assert.strictEqual(configured.length, CORE_TOOL_NAMES.size, 'configured owner set must be the full core set');
  assert.deepStrictEqual(sorted(names(configured)), sorted([...CORE_TOOL_NAMES]), 'configured filtered declarations must equal CORE_TOOL_NAMES');
} finally {
  delete process.env.FREE_LLM_API_KEY;
  delete process.env.FREE_LLM_API_URL;
}

const dropped = sorted(allNames.filter((n) => !CORE_TOOL_NAMES.has(n)));
assert.deepStrictEqual(dropped, EXPECTED_DROPPED, `dropped set mismatch: ${JSON.stringify(dropped)}`);

// Every dropped tool keeps a live executor — in geminiService's
// executeServerTool switch, or (bolt_actions) in nexusTools' executeNexusTool.
const geminiSrcReal = await fs.readFile(new URL('../server/agent/geminiService.ts', import.meta.url), 'utf-8');
const nexusSrcReal = await fs.readFile(new URL('../server/agent/nexusTools.ts', import.meta.url), 'utf-8');
for (const name of EXPECTED_DROPPED) {
  assert.ok(geminiSrcReal.includes(`case '${name}':`) || nexusSrcReal.includes(`case '${name}':`),
    `dropped tool ${name} lost its executor case`);
}

// No raw (unfiltered) declaration list is sent anywhere in server/agent.
for (const rel of ['server/agent/geminiService.ts', 'server/agent/apiOrchestrator.ts']) {
  const src = await fs.readFile(new URL(`../${rel}`, import.meta.url), 'utf-8');
  assert.ok(!/functionDeclarations:\s*serverTools\b/.test(src), `${rel} still sends raw serverTools`);
}

// --- 2. Token size before vs after, both paths ------------------------------
const geminiBefore = estimateTokens(JSON.stringify(serverTools));
const geminiAfter = estimateTokens(JSON.stringify(coreDecls));
const openAiTools = toOpenAITools(serverTools);
const openAiTokens = estimateTokens(JSON.stringify(openAiTools));
assert.strictEqual(openAiTools.length, coreDecls.length, `OpenAI path should send the same ${String(coreDecls.length)} tools as Gemini (unconfigured: no generate_image), got ${String(openAiTools.length)}`);
assert.deepStrictEqual(sorted(openAiTools.map((t) => asString(asRecord(asRecord(t).function).name))), sorted(names(coreDecls)),
  'Gemini-after and OpenAI name sets must be identical');
assert.ok(geminiAfter < geminiBefore, 'Gemini schema tokens must drop');
assert.ok(geminiBefore - geminiAfter > 1000, `expected >1000 tokens saved, got ${String(geminiBefore - geminiAfter)}`);
console.log(`Gemini path: ${String(allNames.length)} tools, ${String(geminiBefore)} tokens  ->  ${String(coreDecls.length)} tools, ${String(geminiAfter)} tokens  (saved ${String(geminiBefore - geminiAfter)}, -${((1 - geminiAfter / geminiBefore) * 100).toFixed(1)}%)`);
console.log(`OpenAI path: ${String(openAiTools.length)} tools, ${String(openAiTokens)} tokens (unchanged — already filtered; name set now identical to Gemini)`);

// --- 3. Behavioural: fake Gemini client drives the real loop ----------------
const sentConfigs: Array<GenerateContentConfig | undefined> = [];
const sentChatConfigs: Array<GenerateContentConfig | undefined> = [];
const executedToolNames: string[] = [];
const events: Array<Record<string, unknown>> = [];
const sendEvent = (data: unknown): void => {
  const record = asRecord(data);
  events.push(record);
  const step = record.step;
  if (isRecord(step)) {
    const toolName = step.toolName;
    if (typeof toolName === 'string') executedToolNames.push(toolName);
  }
};

let roundIdx = 0;
const fakeChat = {
  sendMessageStream(params: SendMessageParameters): Promise<AsyncGenerator<GenerateContentResponse>> {
    sentConfigs.push(params.config);
    const i = roundIdx++;
    // A real SDK response instance: text/functionCalls are getters the
    // loop reads, computed from candidates[0].content.parts.
    const chunk = new GenerateContentResponse();
    if (i < 15) {
      // R1 M1: the path varies per round ON PURPOSE. The loop-detection
      // tracker (createLoopTracker) stops a model repeating an identical
      // batch — 15 identical calls would stop this proof's 16-round run
      // at the tracker threshold. This proof's purpose is the per-round
      // tool-count invariant, not stuck-loop behaviour, so each round
      // asks for a different (still nonexistent) file.
      chunk.candidates = [{
        content: {
          role: 'model',
          parts: [{ functionCall: { name: 'view_file', args: { AbsolutePath: `/nonexistent-proof-file-xyz-${String(i)}.html` } } }],
        },
      }];
    } else {
      chunk.candidates = [{ content: { role: 'model', parts: [{ text: 'Done — test build summary.' }] } }];
    }
    async function* gen(): AsyncGenerator<GenerateContentResponse> {
      // Async generator by contract (the loop pulls chunks via
      // Symbol.asyncIterator); the stub has no I/O to await.
      await Promise.resolve();
      yield chunk;
    }
    return Promise.resolve(gen());
  },
};
// A real GoogleGenAI instance (fake key, never makes a request) whose chats
// member is replaced with the stub: the loop only ever calls
// client.chats.create() + chat.sendMessageStream(), so the stub is a real
// stand-in for those two calls, not a cast.
const fakeClient = Object.assign(new GoogleGenAI({ apiKey: 'fake-key-for-proof' }), {
  chats: {
    create: (opts: CreateChatParameters) => {
      sentChatConfigs.push(opts.config);
      return fakeChat;
    },
  },
});

const fullText = await runGeminiAgentLoop(
  fakeClient,
  'fake-model-for-proof',
  'general',
  { sessionId: 'proof-session' },
  [],
  'build a test landing page',
  'build a test landing page',
  sendEvent,
  {},
  undefined,
  true,
  undefined,
);
assert.ok(fullText.includes('test build summary'), `loop should return the final summary text, got: ${fullText.slice(0, 200)}`);
assert.strictEqual(sentConfigs.length, 16, `loop should run all 16 rounds, got ${String(sentConfigs.length)}`);
assert.strictEqual(sentChatConfigs.length, 1, 'one chat should be created');

const expectedTurnDecls = selectTurnTools(serverTools, {
  pairingId: null,
  mode: 'general',
  prompt: 'build a test landing page',
  browserWork: false,
  isBuildOrAction: true,
});
assert.ok(expectedTurnDecls.length > 0 && expectedTurnDecls.length < CORE_TOOL_NAMES.size,
  `selectTurnTools should narrow build prompt below ${String(CORE_TOOL_NAMES.size)}, got ${String(expectedTurnDecls.length)}`);

// Chat-level declarations: turn-selected core tools, none dropped.
const chatConfig = sentChatConfigs[0];
assert.ok(chatConfig, 'chat should be created with a config');
const firstTool = chatConfig.tools?.[0];
const chatDecls = firstTool && 'functionDeclarations' in firstTool ? (firstTool.functionDeclarations ?? []) : [];
assert.strictEqual(chatDecls.length, expectedTurnDecls.length, `chat should be created with ${String(expectedTurnDecls.length)} turn-scoped tools, got ${String(chatDecls.length)}`);
for (const d of chatDecls) {
  const name = d.name;
  assert.ok(typeof name === 'string', 'chat declaration must have a name');
  assert.ok(CORE_TOOL_NAMES.has(name), `chat offered non-core tool ${name}`);
  assert.ok(!EXPECTED_DROPPED.includes(name), `chat offered dropped tool ${name}`);
}
// Rounds 0-14 carry a per-request config (H4: the SDK timeout + abort
// signal live there, so the config replaces the chat config wholesale and
// the turn-selected tools are repeated stably on every non-final round).
for (let r = 0; r < 15; r++) {
  const cfg = sentConfigs[r];
  assert.ok(cfg && typeof cfg === 'object', `round ${String(r)} must pass a per-request config`);
  const roundTools = cfg.tools;
  assert.ok(Array.isArray(roundTools) && roundTools.length === 1, `round ${String(r)} must repeat the tool declarations`);
  const roundTool = roundTools[0];
  const roundDecls = 'functionDeclarations' in roundTool ? (roundTool.functionDeclarations ?? []) : [];
  assert.strictEqual(roundDecls.length, expectedTurnDecls.length, `round ${String(r)} should offer ${String(expectedTurnDecls.length)} tools, got ${String(roundDecls.length)}`);
  for (const d of roundDecls) {
    const name = d.name;
    assert.ok(typeof name === 'string', 'round declaration must have a name');
    assert.ok(CORE_TOOL_NAMES.has(name), `round ${String(r)} offered non-core tool ${name}`);
    assert.ok(!EXPECTED_DROPPED.includes(name), `round ${String(r)} offered dropped tool ${name}`);
  }
}
// Final round: explicit tool-free config, system instruction preserved.
const finalConfig = sentConfigs[15];
assert.ok(finalConfig && typeof finalConfig === 'object', 'final round must pass a per-request config');
assert.ok(!('tools' in finalConfig), `final round must send NO tools, got keys: ${Object.keys(finalConfig).join(', ')}`);
assert.ok(typeof finalConfig.systemInstruction === 'string' && finalConfig.systemInstruction.length > 0,
  'final round must preserve the system instruction');
assert.strictEqual(finalConfig.systemInstruction, chatConfig.systemInstruction,
  'final-round system instruction must equal the chat-level one');
// The loop never executed a dropped tool (it was only ever offered view_file).
assert.ok(executedToolNames.length > 0, 'expected at least one tool execution to observe');
for (const t of executedToolNames) {
  assert.ok(!EXPECTED_DROPPED.includes(t), `loop executed dropped tool ${t}`);
  assert.ok(CORE_TOOL_NAMES.has(t), `loop executed non-core tool ${t}`);
}
console.log(`Behavioural: ${String(sentConfigs.length)} rounds; offered tools/round: ${String(expectedTurnDecls.length)} turn-scoped of ${String(CORE_TOOL_NAMES.size)} core (rounds 0-14), 0 (final round 15); executed tools: ${[...new Set(executedToolNames)].join(', ')} (no dropped tool offered or executed)`);

console.log('tool-schema proof: PASS');
