// POST /api/free/chat/completions (2026-12-15): OpenAI-compatible
// free-lane completions — auth (registered pairing header OR
// Firebase Bearer, owner allowed, unauth 401), registry-priority
// lane order with free:<laneId> preference + fallback, native
// tool forwarding, SSE passthrough, breakers/kill switches, caps
// admission, and no lane key ever in a response.
//
// Run: npx tsx server/agent/__tests__/test-free-chat-completions.ts
// No live services: fetch is stubbed; no real keys anywhere.
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FreeChatRouteDeps } from '../freeChatRoute.ts';

for (const key of Object.keys(process.env)) {
  if (key.startsWith('FREE_') || key.endsWith('_API_KEY') || key.endsWith('_API_TOKEN')) {
    Reflect.deleteProperty(process.env, key);
  }
}
process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-free-chat-'));
process.env.FREE_TIER_USAGE_FILE = path.join(tmpDir, 'usage.json');
process.env.FREE_TIER_IDENTITY_SALT = 'test-salt';
process.chdir(tmpDir);

const fp = await import('../freeProviders.ts');
const route = await import('../freeChatRoute.ts');
const caps = await import('../freeTierCaps.ts');
const guards = await import('../auditPass1Guards.ts');

let passed = 0;
const failures: Array<{ name: string; error: unknown }> = [];
/** Collect-all: every check runs even when an earlier one fails;
 * the summary at the end fails the file if any check failed. */
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`FAIL - ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });
}
function completion(content: string): Response {
  return jsonResponse({
    id: 'chatcmpl-upstream',
    object: 'chat.completion',
    created: 1_700_000_000,
    model: 'upstream-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  });
}
const KILL_KEYLESS = {
  FREE_PROVIDER_KILO_ENABLED: 'false',
  FREE_PROVIDER_UNCLOSEAI_ENABLED: 'false',
  FREE_PROVIDER_POLLINATIONS_ENABLED: 'false',
  FREE_PROVIDER_AIHORDE_ENABLED: 'false',
};
const MESSAGES = [{ role: 'user', content: 'hi' }];
const TOOLS = [{
  type: 'function',
  function: { name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: {} } },
}];

// --- validation -------------------------------------------------------------
await check('validation: allowlist, tools/tool_choice, aliases, rejects', () => {
  const ok = route.validateFreeChatRequest({
    model: 'free:zai', messages: MESSAGES, tools: TOOLS,
    tool_choice: { type: 'function', function: { name: 'get_weather' } },
    stream: true, max_completion_tokens: 500, temperature: 0.5,
    stream_options: { include_usage: true },
    evil_param: 'drop-me', apiKey: 'drop-me-too',
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.input.requestedModel, 'free:zai');
    assert.equal(ok.input.maxTokens, 500);
    assert.equal(ok.input.stream, true);
    assert.ok(!JSON.stringify(ok.input).includes('drop-me'), 'unknown fields dropped');
  }
  for (const [body, param] of [
    [{ messages: [] }, 'messages'],
    [{ messages: [{ role: 'root', content: 'x' }] }, 'messages'],
    [{ messages: MESSAGES, tools: [{ type: 'function', function: {} }] }, 'tools'],
    [{ messages: MESSAGES, tool_choice: 'required' }, 'tool_choice'],
    [{ messages: MESSAGES, tools: TOOLS, tool_choice: { type: 'function', function: { name: 'nope' } } }, 'tool_choice'],
    [{ messages: MESSAGES, max_tokens: 0 }, 'max_tokens'],
    [{ messages: MESSAGES, stream: 'yes' }, 'stream'],
    [{ model: 42, messages: MESSAGES }, 'model'],
  ] as const) {
    const verdict = route.validateFreeChatRequest(body);
    assert.equal(verdict.ok, false, JSON.stringify(body));
    if (!verdict.ok) assert.equal(verdict.param, param);
  }
  assert.equal(guards.apiGuardFamily('/api/free/chat/completions', 'POST'), 'chat');
  assert.equal(guards.apiGuardFamily('/api/free/models', 'GET'), 'heavy');
  // HEAD is served by the same app.get handler (auth included),
  // so it must land in the same heavy bucket, not generalGet.
  assert.equal(guards.apiGuardFamily('/api/free/models', 'HEAD'), 'heavy');
});

// --- lane order ---------------------------------------------------------------
await check('lane order: chat vs coding priority, clean preference first, train preference fenced, bad model 400', () => {
  fp.resetFreeProvidersForTests();
  const env = {
    ...KILL_KEYLESS,
    ZAI_API_KEY: 'zai-test-key',
    FREEAI_API_TOKEN: 'freeai-test-token',
    SAMBANOVA_API_KEY: 'samba-test-key',
    AGNES_API_KEY: 'agnes-test-key',
  };
  assert.deepEqual(
    fp.freeChatCompletionLaneOrder('free:auto', env).map((p) => p.id),
    ['zai', 'freeai', 'sambanova', 'agnes'],
  );
  assert.deepEqual(
    fp.freeChatCompletionLaneOrder(undefined, env).map((p) => p.id),
    ['zai', 'freeai', 'sambanova', 'agnes'],
  );
  // Preferred train/caution lane is never steered ahead of clean
  // lanes without consent: clean lanes walk first in both modes.
  assert.deepEqual(
    fp.freeChatCompletionLaneOrder('free:agnes', env).map((p) => p.id),
    ['zai', 'freeai', 'sambanova', 'agnes'],
  );
  assert.deepEqual(
    fp.freeChatCompletionLaneOrder('free:agnes', env, Date.now(), { withTools: true })
      .map((p) => p.id),
    ['zai', 'freeai', 'sambanova', 'agnes'],
  );
  // Preferred CLEAN lane still goes first.
  assert.deepEqual(
    fp.freeChatCompletionLaneOrder('free:sambanova', env).map((p) => p.id),
    ['sambanova', 'zai', 'freeai', 'agnes'],
  );
  // No-tools chat sorts by chatPriority (kilo 85 behind the keyless
  // fallback lanes), tool calls by coding priority (kilo 63 first).
  assert.deepEqual(
    fp.freeChatCompletionLaneOrder('free:auto', {}).map((p) => p.id),
    ['uncloseai', 'pollinations', 'kilo', 'aihorde'],
  );
  assert.deepEqual(
    fp.freeChatCompletionLaneOrder('free:auto', {}, Date.now(), { withTools: true })
      .map((p) => p.id),
    ['kilo', 'uncloseai', 'pollinations', 'aihorde'],
  );
  assert.deepEqual(
    fp.freeChatCompletionLaneOrder('free:kilo', {}).map((p) => p.id),
    ['uncloseai', 'pollinations', 'aihorde', 'kilo'],
    'preferred kilo leads only the train/caution tail',
  );
  // Privileged (owner/admin): Auto is clean-only (all five
  // train/caution lanes excluded); an explicit free:<lane> pin is
  // consent for that lane only and it leads.
  const allEnv = {
    ...env,
    TOKENHARBOR_API_KEY: 'th-test-key',
    XKIRO_API_KEY: 'xkiro-test-key',
    NARA_API_KEY: 'nara-test-key',
    FREE_PROVIDER_KILO_ENABLED: 'true',
  };
  const privilegedAuto = fp.freeChatCompletionLaneOrder(
    'free:auto', allEnv, Date.now(), { privileged: true },
  ).map((p) => p.id);
  assert.deepEqual(privilegedAuto, ['zai', 'freeai', 'sambanova']);
  const privilegedOrder = fp.freeChatCompletionLaneOrder(
    'free:agnes', allEnv, Date.now(), { privileged: true },
  ).map((p) => p.id);
  assert.deepEqual(privilegedOrder, ['agnes', 'zai', 'freeai', 'sambanova']);
  for (const banned of ['kilo', 'tokenharbor', 'xkiro', 'nara']) {
    assert.ok(!privilegedOrder.includes(banned), `${banned} excluded for privileged pin`);
    assert.ok(!privilegedAuto.includes(banned), `${banned} excluded for privileged auto`);
  }
  for (const model of ['gpt-4o', 'free:unknownlane', 'free:', 'zai']) {
    assert.throws(
      () => fp.freeChatCompletionLaneOrder(model, env),
      (err: unknown) => err instanceof fp.FreeChatCompletionError && err.status === 400,
      model,
    );
  }
  // Kill switches remove lanes from the walk entirely.
  assert.deepEqual(
    fp.freeChatCompletionLaneOrder('free:auto', { ...env, FREE_PROVIDER_ZAI_ENABLED: 'false' })
      .map((p) => p.id),
    ['freeai', 'sambanova', 'agnes'],
  );
  assert.deepEqual(
    fp.freeChatCompletionLaneOrder('free:auto', { ...env, FREE_TIER_ENABLED: 'off' }),
    [],
  );
});

// --- core: tools forwarding + scrub ------------------------------------------
await check('core json: native tools forwarded, floor/strip honoured, key scrubbed', async () => {
  fp.resetFreeProvidersForTests();
  const laneKey = 'zai-test-key-1234567890';
  const seen: Array<{ url: string; body: Record<string, unknown>; auth: string }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({
      url: String(url),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
      auth: String((init.headers as Record<string, string>).Authorization || ''),
    });
    return jsonResponse({
      choices: [{
        index: 0,
        message: {
          role: 'assistant', content: `echo ${laneKey}`,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
  }) as typeof fetch;
  const out = await fp.freeProviderChatCompletion(
    {
      requestedModel: 'free:auto', messages: MESSAGES, tools: TOOLS,
      toolChoice: 'auto', maxTokens: 100, reasoningEffort: 'high',
    },
    { env: { ...KILL_KEYLESS, ZAI_API_KEY: laneKey }, fetchFn },
  );
  assert.equal(out.kind, 'json');
  assert.equal(out.providerId, 'zai');
  assert.equal(seen.length, 1);
  assert.ok(seen[0]?.url.includes('api.z.ai'), seen[0]?.url);
  assert.equal(seen[0]?.auth, `Bearer ${laneKey}`, 'lane key only on the upstream call');
  assert.equal(seen[0]?.body.model, 'glm-4.7-flash', 'coding native model first for tools');
  assert.deepEqual(seen[0]?.body.tools, TOOLS, 'tools forwarded natively');
  assert.equal(seen[0]?.body.tool_choice, 'auto');
  assert.ok(Number(seen[0]?.body.max_tokens) >= 8000, 'reasoning floor applied');
  assert.ok(!('reasoning_effort' in (seen[0]?.body ?? {})), 'stripParams honoured');
  if (out.kind === 'json') {
    assert.ok(!JSON.stringify(out.body).includes(laneKey), 'lane key never returned');
    assert.equal(out.usageTokens, 5);
  }
  fp.resetFreeProvidersForTests();
});

// --- core: fallback + preferred lane + breaker --------------------------------
await check('core fallback: 429 parks lane, next lane serves; preferred lane first', async () => {
  fp.resetFreeProvidersForTests();
  const hosts: string[] = [];
  const env = {
    ...KILL_KEYLESS,
    ZAI_API_KEY: 'zai-test-key',
    FREEAI_API_TOKEN: 'freeai-test-token',
    SAMBANOVA_API_KEY: 'samba-test-key',
  };
  const fetchFn = (async (url: string) => {
    const u = String(url);
    hosts.push(u);
    if (u.includes('api.z.ai')) {
      return new Response(JSON.stringify({ error: {} }), {
        status: 429, headers: { 'Retry-After': '600' },
      });
    }
    return completion('served');
  }) as typeof fetch;
  const out = await fp.freeProviderChatCompletion(
    { messages: MESSAGES }, { env, fetchFn },
  );
  assert.equal(out.providerId, 'freeai', 'zai 429 fails over in priority order');
  assert.ok(hosts[0]?.includes('api.z.ai') && hosts[1]?.includes('freeai.com'), hosts.join(','));
  const zai = fp.freeProviderById('zai');
  assert.ok(zai && fp.isFreeProviderCircuitOpen(zai, env), '429 parked the lane (breaker preserved)');

  fp.resetFreeProvidersForTests();
  hosts.length = 0;
  const preferred = await fp.freeProviderChatCompletion(
    { requestedModel: 'free:sambanova', messages: MESSAGES }, { env, fetchFn },
  );
  assert.equal(preferred.providerId, 'sambanova');
  assert.ok(hosts[0]?.includes('sambanova'), 'preferred lane tried before priority head');
  fp.resetFreeProvidersForTests();
});

// --- core: tool fencing + caps on models ---------------------------------------
await check('core fencing: chat-only lane never receives tools; reply cap honoured', async () => {
  fp.resetFreeProvidersForTests();
  const env = {
    FREE_PROVIDER_KILO_ENABLED: 'false',
    FREE_PROVIDER_UNCLOSEAI_ENABLED: 'false',
    FREE_PROVIDER_AIHORDE_ENABLED: 'false',
  };
  let calls = 0;
  const fetchFn = (async (_url: string, init: RequestInit) => {
    calls += 1;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    assert.ok(Number(body.max_tokens) <= 1500, 'pollinations cap honoured');
    assert.ok(!('tools' in body));
    return completion('pollinations reply');
  }) as typeof fetch;
  await assert.rejects(
    fp.freeProviderChatCompletion({ messages: MESSAGES, tools: TOOLS }, { env, fetchFn }),
    (err: unknown) => err instanceof fp.FreeChatCompletionError && err.status === 503,
  );
  assert.equal(calls, 0, 'no upstream call with tools to a chat-only lane');
  const out = await fp.freeProviderChatCompletion(
    { messages: MESSAGES, maxTokens: 9000 }, { env, fetchFn },
  );
  assert.equal(out.providerId, 'pollinations');
  fp.resetFreeProvidersForTests();
});

// --- core: exhaustion mapping ---------------------------------------------------
await check('core exhaustion: all-429 => 429, all-400 => 400, killed tier => 503', async () => {
  const env = {
    ...KILL_KEYLESS,
    ZAI_API_KEY: 'zai-test-key',
    FREEAI_API_TOKEN: 'freeai-test-token',
  };
  fp.resetFreeProvidersForTests();
  const rateLimited = (async () => jsonResponse({ error: {} }, 429)) as typeof fetch;
  await assert.rejects(
    fp.freeProviderChatCompletion({ messages: MESSAGES }, { env, fetchFn: rateLimited }),
    (err: unknown) => err instanceof fp.FreeChatCompletionError
      && err.status === 429 && err.code === 'rate_limit_exceeded'
      && (err.retryAfterSeconds ?? 0) > 0,
  );
  fp.resetFreeProvidersForTests();
  const badRequest = (async () => jsonResponse({ error: {} }, 400)) as typeof fetch;
  await assert.rejects(
    fp.freeProviderChatCompletion({ messages: MESSAGES }, { env, fetchFn: badRequest }),
    (err: unknown) => err instanceof fp.FreeChatCompletionError && err.status === 400,
  );
  fp.resetFreeProvidersForTests();
  await assert.rejects(
    fp.freeProviderChatCompletion(
      { messages: MESSAGES },
      { env: { ...env, FREE_TIER_ENABLED: 'false' }, fetchFn: badRequest },
    ),
    (err: unknown) => err instanceof fp.FreeChatCompletionError && err.status === 503,
  );
  fp.resetFreeProvidersForTests();
});

// --- core: streaming --------------------------------------------------------------
await check('core stream: SSE passthrough, empty stream fails over, JSON upstream synthesised', async () => {
  const env = {
    ...KILL_KEYLESS,
    ZAI_API_KEY: 'zai-test-key',
    FREEAI_API_TOKEN: 'freeai-test-token',
  };
  fp.resetFreeProvidersForTests();
  const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
  const fetchFn = (async (url: string) => {
    if (String(url).includes('api.z.ai')) {
      return new Response('', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as typeof fetch;
  const out = await fp.freeProviderChatCompletion(
    { messages: MESSAGES, stream: true }, { env, fetchFn },
  );
  assert.equal(out.kind, 'stream');
  assert.equal(out.providerId, 'freeai', 'empty zai stream failed over');
  if (out.kind === 'stream') {
    assert.equal(await out.response.text(), sse);
    out.settle('success');
    out.settle('failure'); // exactly-once: second settle is a no-op
  }

  fp.resetFreeProvidersForTests();
  const errorEvent = (async (url: string) => {
    if (String(url).includes('api.z.ai')) {
      return new Response('data: {"error":{"message":"lane down"}}\n\n', {
        status: 200, headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as typeof fetch;
  const afterError = await fp.freeProviderChatCompletion(
    { messages: MESSAGES, stream: true }, { env, fetchFn: errorEvent },
  );
  assert.equal(afterError.providerId, 'freeai', 'SSE error event fails over');
  if (afterError.kind === 'stream') {
    await afterError.response.text();
    afterError.settle('success');
  }

  fp.resetFreeProvidersForTests();
  const jsonUpstream = (async () => completion('json answer')) as typeof fetch;
  const synthesised = await fp.freeProviderChatCompletion(
    { messages: MESSAGES, stream: true },
    { env: { ...KILL_KEYLESS, ZAI_API_KEY: 'zai-test-key' }, fetchFn: jsonUpstream },
  );
  assert.equal(synthesised.kind, 'stream');
  if (synthesised.kind === 'stream') {
    const text = await synthesised.response.text();
    assert.ok(text.includes('json answer') && text.includes('[DONE]'), text);
    synthesised.settle('success');
  }
  fp.resetFreeProvidersForTests();
});

// --- caps: uid-only admission ------------------------------------------------------
await check('caps: verified uid alone admits, anonymous refused, concurrency 1', () => {
  caps.resetFreeTierCapsForTests();
  fp.resetFreeProvidersForTests();
  const anonymous = caps.admitFreeTurn({ pairingId: null, uid: null, ip: '1.2.3.4' });
  assert.equal(anonymous.ok, false);
  assert.equal(anonymous.code, 'FREE_TIER_PAIRING_REQUIRED');
  const admitted = caps.admitFreeTurn({ pairingId: null, uid: 'uid-1', ip: '1.2.3.4' });
  assert.equal(admitted.ok, true, JSON.stringify(admitted));
  const second = caps.admitFreeTurn({ pairingId: null, uid: 'uid-2', ip: '5.6.7.8' });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'FREE_TIER_BUSY', 'concurrency 1 preserved');
  assert.ok(admitted.slotId);
  caps.releaseFreeSlot(admitted.slotId);
  caps.resetFreeTierCapsForTests();
});

// --- route: auth + admission + relay ------------------------------------------------
class FakeRes extends EventEmitter {
  statusCode = 200;
  headers = new Map<string, string>();
  body: unknown = null;
  chunks: string[] = [];
  writableEnded = false;
  destroyed = false;
  done: Promise<void>;
  private resolveDone!: () => void;
  constructor() {
    super();
    this.done = new Promise((resolve) => { this.resolveDone = resolve; });
  }
  setHeader(name: string, value: string): void { this.headers.set(name.toLowerCase(), value); }
  status(code: number): this { this.statusCode = code; return this; }
  json(body: unknown): this {
    this.body = body;
    this.writableEnded = true;
    this.resolveDone();
    return this;
  }
  flushHeaders(): void { /* no-op */ }
  write(chunk: string): boolean { this.chunks.push(chunk); return true; }
  end(): this {
    this.writableEnded = true;
    this.resolveDone();
    return this;
  }
}

interface RouteHarness {
  handler: (req: unknown, res: unknown) => void;
  modelsHandler: (req: unknown, res: unknown) => void;
  deps: FreeChatRouteDeps;
  calls: {
    completions: number;
    admissions: Array<Record<string, unknown>>;
    inputs: Array<Record<string, unknown>>;
    releases: number;
    ownerStarts: number;
    ownerEnds: number;
  };
}
function makeRoute(overrides: Partial<FreeChatRouteDeps> = {}): RouteHarness {
  const calls: RouteHarness['calls'] = {
    completions: 0, admissions: [], inputs: [], releases: 0, ownerStarts: 0, ownerEnds: 0,
  };
  let handler: RouteHarness['handler'] | null = null;
  let modelsHandler: RouteHarness['modelsHandler'] | null = null;
  const app = {
    post: (pathArg: string, fn: RouteHarness['handler']) => {
      assert.equal(pathArg, '/api/free/chat/completions');
      handler = fn;
    },
    get: (pathArg: string, fn: RouteHarness['modelsHandler']) => {
      assert.equal(pathArg, '/api/free/models');
      modelsHandler = fn;
    },
  };
  const deps: FreeChatRouteDeps = {
    resolvePairingId: (req) => {
      const raw = req.headers['x-nexus-pairing'];
      return typeof raw === 'string' && /^[0-9a-f]{32}$/.test(raw) ? raw : null;
    },
    isPairingRegistered: (id) => id === 'a'.repeat(32) || id === 'b'.repeat(32),
    isPairingRevoked: () => false,
    isOwnerPairing: (id) => id === 'b'.repeat(32),
    ensurePairingRegistryReady: async () => true,
    verifyFirebaseIdToken: async (token) => {
      if (token === 'good-token') return { uid: 'uid-9', email: 'user@example.com', email_verified: true };
      if (token === 'admin-token') return { uid: 'uid-admin', email: 'admin@example.com', email_verified: true };
      throw new Error('bad token');
    },
    roleForEmail: (email) => (email === 'admin@example.com' ? 'admin' : 'user'),
    resolvePairingIdentity: () => Promise.resolve(null),
    // Explicit env override (keyless lanes only) so the models
    // list never depends on the ambient process env.
    listModels: (privileged) => fp.listFreeChatModels({}, Date.now(), { privileged }),
    freeTierEnabled: () => true,
    ensureFreeTierCapsReady: async () => true,
    admitFreeTurn: (input) => {
      calls.admissions.push({ ...input });
      return { ok: true, slotId: 'slot-1' };
    },
    releaseFreeSlot: () => { calls.releases += 1; return true; },
    touchFreeSlot: () => {},
    noteOwnerTurnStart: () => { calls.ownerStarts += 1; },
    noteOwnerTurnEnd: () => { calls.ownerEnds += 1; },
    recordUsageTokens: () => {},
    chatCompletion: async (input) => {
      calls.completions += 1;
      calls.inputs.push({ ...input });
      return {
        kind: 'json' as const,
        body: { id: 'chatcmpl-1', choices: [{ message: { content: 'ok' } }] },
        providerId: 'zai', providerLabel: 'Z.ai GLM', model: 'glm-4.7-flash', usageTokens: 5,
        trainOnPrompts: false, cautionLane: false,
      };
    },
    ...overrides,
  };
  route.registerFreeChatRoute(app as never, deps);
  assert.ok(handler);
  assert.ok(modelsHandler);
  return {
    handler: handler as RouteHarness['handler'],
    modelsHandler: modelsHandler as RouteHarness['modelsHandler'],
    deps,
    calls,
  };
}
async function callRoute(
  harness: RouteHarness,
  headers: Record<string, string>,
  body: unknown = { model: 'free:auto', messages: MESSAGES },
): Promise<FakeRes> {
  const res = new FakeRes();
  harness.handler({ headers, body, ip: '1.2.3.4' }, res);
  await res.done;
  return res;
}

await check('route auth: unauth/invented pairing/bad bearer 401; pairing/bearer/owner/admin pass', async () => {
  const harness = makeRoute();
  let res = await callRoute(harness, {});
  assert.equal(res.statusCode, 401, 'unauth must be 401, not 404');
  assert.equal((res.body as { error: { code: string } }).error.code, 'unauthorized');
  res = await callRoute(harness, { 'x-nexus-pairing': 'c'.repeat(32) });
  assert.equal(res.statusCode, 401, 'invented pairing id is not a credential');
  res = await callRoute(harness, {
    'x-nexus-pairing': 'a'.repeat(32), authorization: 'Bearer stale-token',
  });
  assert.equal(res.statusCode, 401, 'invalid bearer: no pairing-slot fallback');
  assert.equal(harness.calls.completions, 0, 'no lane work before auth');

  res = await callRoute(harness, { 'x-nexus-pairing': 'a'.repeat(32) });
  assert.equal(res.statusCode, 200, 'registered pairing allowed');
  assert.equal(res.headers.get('x-free-lane'), 'zai');
  assert.equal(harness.calls.admissions.length, 1, 'non-owner goes through caps');
  assert.equal(harness.calls.releases, 1, 'slot released');

  res = await callRoute(harness, { authorization: 'Bearer good-token' });
  assert.equal(res.statusCode, 200, 'Firebase Bearer alone allowed');
  const bearerAdmission = harness.calls.admissions.at(-1);
  assert.equal(bearerAdmission?.uid, 'uid-9');
  assert.equal(bearerAdmission?.pairingId, null);

  res = await callRoute(harness, {
    'x-nexus-pairing': 'b'.repeat(32), authorization: 'Bearer stale-token',
  });
  assert.equal(res.statusCode, 200, 'owner pairing allowed past a stale token');
  assert.equal(harness.calls.ownerStarts, 1);
  assert.equal(harness.calls.ownerEnds, 1);

  const admissionsBefore = harness.calls.admissions.length;
  res = await callRoute(harness, { authorization: 'Bearer admin-token' });
  assert.equal(res.statusCode, 200, 'admin allowed');
  assert.equal(harness.calls.admissions.length, admissionsBefore, 'admin bypasses caps');
});

await check('route: validation 400, busy admission 429, core error mapping, stream scrub+settle', async () => {
  const harness = makeRoute();
  let res = await callRoute(harness, { 'x-nexus-pairing': 'a'.repeat(32) }, { messages: [] });
  assert.equal(res.statusCode, 400);

  const busy = makeRoute({
    admitFreeTurn: () => ({
      ok: false, code: 'FREE_TIER_BUSY', messageEn: 'busy', retryAfterSeconds: 30,
    }),
  });
  res = await callRoute(busy, { 'x-nexus-pairing': 'a'.repeat(32) });
  assert.equal(res.statusCode, 429);
  assert.equal(res.headers.get('retry-after'), '30');
  assert.equal(busy.calls.completions, 0);

  const badModel = makeRoute({
    chatCompletion: async () => {
      throw new fp.FreeChatCompletionError('bad model', 'invalid_model', 400);
    },
  });
  res = await callRoute(badModel, { 'x-nexus-pairing': 'a'.repeat(32) }, {
    model: 'gpt-4o', messages: MESSAGES,
  });
  assert.equal(res.statusCode, 400);
  assert.equal((res.body as { error: { param: string } }).error.param, 'model');

  let settled: string | null = null;
  const streaming = makeRoute({
    chatCompletion: async () => ({
      kind: 'stream' as const,
      response: new Response(
        'data: {"choices":[{"delta":{"content":"Bearer abcdef1234567890"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
      providerId: 'zai', providerLabel: 'Z.ai GLM', model: 'glm-4.7-flash',
      trainOnPrompts: false, cautionLane: false,
      settle: (outcome: string) => { settled = outcome; },
    }),
  });
  res = await callRoute(streaming, { 'x-nexus-pairing': 'a'.repeat(32) }, {
    model: 'free:auto', messages: MESSAGES, stream: true,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const text = res.chunks.join('');
  assert.ok(text.includes('[DONE]'), text);
  assert.ok(!text.includes('abcdef1234567890'), 'key-shaped material scrubbed from SSE');
  assert.equal(settled, 'success');
  assert.equal(streaming.calls.releases, 1, 'caps slot released after stream');
});


// --- core: train preference fencing + privileged clean-only ---------------------
await check('core train fence: visitor pin fenced; privileged auto never, explicit pin first flagged', async () => {
  fp.resetFreeProvidersForTests();
  const hosts: string[] = [];
  const env = {
    ...KILL_KEYLESS,
    ZAI_API_KEY: 'zai-test-key',
    AGNES_API_KEY: 'agnes-test-key',
  };
  const fetchFn = (async (url: string) => {
    hosts.push(String(url));
    return completion('served');
  }) as typeof fetch;
  const cleanFirst = await fp.freeProviderChatCompletion(
    { requestedModel: 'free:agnes', messages: MESSAGES }, { env, fetchFn },
  );
  assert.equal(cleanFirst.providerId, 'zai', 'clean lane serves before preferred train lane');
  assert.equal(cleanFirst.trainOnPrompts, false);
  assert.equal(cleanFirst.cautionLane, false);
  assert.ok(hosts[0]?.includes('api.z.ai'), hosts.join(','));

  fp.resetFreeProvidersForTests();
  const trainOnly = await fp.freeProviderChatCompletion(
    { requestedModel: 'free:agnes', messages: MESSAGES },
    { env: { ...KILL_KEYLESS, AGNES_API_KEY: 'agnes-test-key' }, fetchFn },
  );
  assert.equal(trainOnly.providerId, 'agnes');
  assert.equal(trainOnly.trainOnPrompts, true, 'served train lane is flagged');
  assert.equal(trainOnly.cautionLane, true);

  fp.resetFreeProvidersForTests();
  let privilegedCalls = 0;
  const countingFetch = (async () => {
    privilegedCalls += 1;
    return completion('should not serve');
  }) as typeof fetch;
  await assert.rejects(
    fp.freeProviderChatCompletion(
      { requestedModel: 'free:auto', messages: MESSAGES, privileged: true },
      { env: { ...KILL_KEYLESS, AGNES_API_KEY: 'agnes-test-key' }, fetchFn: countingFetch },
    ),
    (err: unknown) => err instanceof fp.FreeChatCompletionError && err.status === 503,
  );
  assert.equal(privilegedCalls, 0, 'privileged Auto never reaches a train/caution lane');
  const privilegedPin = await fp.freeProviderChatCompletion(
    { requestedModel: 'free:agnes', messages: MESSAGES, privileged: true },
    { env, fetchFn },
  );
  assert.equal(privilegedPin.providerId, 'agnes', 'explicit owner pin serves first');
  assert.equal(privilegedPin.trainOnPrompts, true, 'pinned train lane disclosed');
  assert.equal(privilegedPin.cautionLane, true);
  fp.resetFreeProvidersForTests();
});

// --- core: models list ------------------------------------------------------------
await check('models list: free:<lane> ids, flags, privileged clean-only, no keys', () => {
  const env = {
    ...KILL_KEYLESS,
    ZAI_API_KEY: 'zai-secret-value-1',
    AGNES_API_KEY: 'agnes-secret-value-2',
    TOKENHARBOR_API_KEY: 'th-secret-value-3',
  };
  const models = fp.listFreeChatModels(env, 1_700_000_000_000);
  assert.deepEqual(
    models.map((m) => m.id),
    ['free:auto', 'free:zai', 'free:tokenharbor', 'free:agnes'],
  );
  assert.equal(models[0]?.object, 'model');
  assert.equal(models[0]?.trainOnPrompts, true, 'auto flag honest when train lane reachable');
  assert.equal(models.find((m) => m.id === 'free:agnes')?.trainOnPrompts, true);
  assert.equal(models.find((m) => m.id === 'free:tokenharbor')?.cautionLane, true);
  assert.equal(models.find((m) => m.id === 'free:zai')?.trainOnPrompts, false);
  const text = JSON.stringify(models);
  for (const secret of ['zai-secret-value-1', 'agnes-secret-value-2', 'th-secret-value-3', 'API_KEY']) {
    assert.ok(!text.includes(secret), `models list must not contain ${secret}`);
  }
  assert.deepEqual(
    fp.listFreeChatModels(env, 1_700_000_000_000, { privileged: true }).map((m) => m.id),
    ['free:auto', 'free:zai'],
  );
  // Zero walkable lanes: no lone free:auto promising a walk that
  // cannot serve (tier killed / morph-only / train-only for a
  // privileged caller).
  assert.deepEqual(
    fp.listFreeChatModels({ ...env, FREE_TIER_ENABLED: 'off' }),
    [],
  );
  assert.deepEqual(
    fp.listFreeChatModels({ ...KILL_KEYLESS, MORPH_API_KEY: 'morph-test-key' }),
    [],
    'morph-only is zero walkable lanes',
  );
  const trainOnlyEnv = { ...KILL_KEYLESS, AGNES_API_KEY: 'agnes-secret-value-2' };
  assert.deepEqual(
    fp.listFreeChatModels(trainOnlyEnv).map((m) => m.id),
    ['free:auto', 'free:agnes'],
  );
  assert.deepEqual(
    fp.listFreeChatModels(trainOnlyEnv, Date.now(), { privileged: true }),
    [],
    'train-only for a privileged caller is zero clean lanes',
  );
  // Env overrides: per-lane kill switch removes a lane from the
  // list; re-enabling a keyless lane brings it back.
  assert.deepEqual(
    fp.listFreeChatModels({ ...env, FREE_PROVIDER_ZAI_ENABLED: 'false' }).map((m) => m.id),
    ['free:auto', 'free:tokenharbor', 'free:agnes'],
  );
  assert.ok(
    fp.listFreeChatModels({ FREE_PROVIDER_KILO_ENABLED: 'true' })
      .some((m) => m.id === 'free:kilo'),
  );
  assert.ok(
    !fp.listFreeChatModels({ FREE_PROVIDER_KILO_ENABLED: 'false' })
      .some((m) => m.id === 'free:kilo'),
  );
});

// --- core: SSE exact lane-key scrub ------------------------------------------------
await check('core stream scrub: exact lane key removed even split across chunks; keyless text kept', async () => {
  fp.resetFreeProvidersForTests();
  const laneKey = 'plainlanevalue123456';
  const splitStream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(enc.encode(
        'data: {"choices":[{"delta":{"content":"echo plainlane',
      ));
      controller.enqueue(enc.encode('value123456 end"}}]}\n\ndata: [DONE]\n\n'));
      controller.close();
    },
  });
  const fetchFn = (async () => new Response(splitStream, {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
  })) as typeof fetch;
  const out = await fp.freeProviderChatCompletion(
    { messages: MESSAGES, stream: true },
    { env: { ...KILL_KEYLESS, ZAI_API_KEY: laneKey }, fetchFn },
  );
  assert.equal(out.kind, 'stream');
  if (out.kind === 'stream') {
    const text = await out.response.text();
    assert.ok(!text.includes(laneKey), 'exact lane key never leaves in SSE');
    assert.ok(text.includes('[key-redacted]'), text);
    assert.ok(text.includes('[DONE]'), text);
    out.settle('success');
  }

  fp.resetFreeProvidersForTests();
  const keylessFetch = (async () => new Response(
    'data: {"choices":[{"delta":{"content":"keyless reply"}}]}\n\ndata: [DONE]\n\n',
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )) as typeof fetch;
  const keylessOut = await fp.freeProviderChatCompletion(
    { messages: MESSAGES, stream: true },
    {
      env: {
        FREE_PROVIDER_KILO_ENABLED: 'false',
        FREE_PROVIDER_UNCLOSEAI_ENABLED: 'false',
        FREE_PROVIDER_AIHORDE_ENABLED: 'false',
      },
      fetchFn: keylessFetch,
    },
  );
  assert.equal(keylessOut.providerId, 'pollinations');
  if (keylessOut.kind === 'stream') {
    const text = await keylessOut.response.text();
    assert.ok(text.includes('keyless reply'), 'placeholder credential is not scrubbed from content');
    keylessOut.settle('success');
  }
  fp.resetFreeProvidersForTests();
});

// --- route: models auth + privileged wiring + train header -------------------------
await check('route models: same auth as completions; privileged clean-only; no keys', async () => {
  const harness = makeRoute();
  const callModels = async (headers: Record<string, string>): Promise<FakeRes> => {
    const res = new FakeRes();
    harness.modelsHandler({ headers, ip: '1.2.3.4' }, res);
    await res.done;
    return res;
  };
  let res = await callModels({});
  assert.equal(res.statusCode, 401, 'unauth models must be 401');
  res = await callModels({ 'x-nexus-pairing': 'c'.repeat(32) });
  assert.equal(res.statusCode, 401, 'invented pairing refused on models');
  res = await callModels({
    'x-nexus-pairing': 'a'.repeat(32), authorization: 'Bearer stale-token',
  });
  assert.equal(res.statusCode, 401, 'invalid bearer: no pairing fallback on models');

  res = await callModels({ 'x-nexus-pairing': 'a'.repeat(32) });
  assert.equal(res.statusCode, 200);
  const visitor = res.body as {
    object: string;
    data: Array<{ id: string; trainOnPrompts: boolean }>;
  };
  assert.equal(visitor.object, 'list');
  assert.equal(visitor.data[0]?.id, 'free:auto');
  assert.ok(visitor.data.some((m) => m.id === 'free:kilo' && m.trainOnPrompts),
    'visitor list includes flagged train lane');
  assert.ok(!JSON.stringify(visitor).includes('API_KEY'), 'no env names/keys in models list');
  assert.equal(harness.calls.admissions.length, 0, 'models list takes no caps slot');

  res = await callModels({ 'x-nexus-pairing': 'b'.repeat(32) });
  assert.equal(res.statusCode, 200, 'owner models allowed');
  const owner = res.body as { data: Array<{ id: string }> };
  assert.ok(!owner.data.some((m) => m.id === 'free:kilo'),
    'owner list is clean lanes only');
  res = await callModels({ authorization: 'Bearer admin-token' });
  const admin = res.body as { data: Array<{ id: string }> };
  assert.ok(!admin.data.some((m) => m.id === 'free:kilo'),
    'admin list is clean lanes only');
});

await check('route privileged + train disclosure headers', async () => {
  const harness = makeRoute();
  let res = await callRoute(harness, { 'x-nexus-pairing': 'a'.repeat(32) });
  assert.equal(res.statusCode, 200);
  assert.equal(harness.calls.inputs.at(-1)?.privileged, false, 'visitor is not privileged');
  assert.equal(res.headers.get('x-free-train-on-prompts'), undefined,
    'clean lane: no train header');
  assert.equal(res.headers.get('x-free-caution-lane'), undefined);

  res = await callRoute(harness, { 'x-nexus-pairing': 'b'.repeat(32) });
  assert.equal(harness.calls.inputs.at(-1)?.privileged, true, 'owner walks clean-only');
  res = await callRoute(harness, { authorization: 'Bearer admin-token' });
  assert.equal(harness.calls.inputs.at(-1)?.privileged, true, 'admin walks clean-only');

  const trainServed = makeRoute({
    chatCompletion: async () => ({
      kind: 'json' as const,
      body: { id: 'chatcmpl-2', choices: [{ message: { content: 'ok' } }] },
      providerId: 'agnes', providerLabel: 'Agnes', model: 'agnes-2.0-flash',
      trainOnPrompts: true, cautionLane: true,
    }),
  });
  res = await callRoute(trainServed, { 'x-nexus-pairing': 'a'.repeat(32) }, {
    model: 'free:agnes', messages: MESSAGES,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers.get('x-free-lane'), 'agnes');
  assert.equal(res.headers.get('x-free-train-on-prompts'), 'true',
    'served train lane disclosed');
  assert.equal(res.headers.get('x-free-caution-lane'), 'true');
});

// --- route: slot-admin privileged ----------------------------------------------
await check('route slot-admin: pairing-slot admin privileged; bearer authoritative; invalid bearer no fallback', async () => {
  let slotCalls = 0;
  const harness = makeRoute({
    resolvePairingIdentity: (pairingId) => {
      slotCalls += 1;
      return Promise.resolve(pairingId === 'a'.repeat(32)
        ? { uid: 'uid-slot-admin', isAdmin: true }
        : null);
    },
  });
  let res = await callRoute(harness, { 'x-nexus-pairing': 'a'.repeat(32) });
  assert.equal(res.statusCode, 200);
  assert.equal(harness.calls.inputs.at(-1)?.privileged, true,
    'slot admin walks clean lanes only');
  assert.equal(harness.calls.admissions.length, 0, 'slot admin bypasses caps');
  assert.equal(harness.calls.ownerStarts, 1);

  const modelsRes = new FakeRes();
  harness.modelsHandler({ headers: { 'x-nexus-pairing': 'a'.repeat(32) }, ip: '1.2.3.4' }, modelsRes);
  await modelsRes.done;
  assert.equal(modelsRes.statusCode, 200);
  const slotAdminModels = modelsRes.body as { data: Array<{ id: string }> };
  assert.ok(!slotAdminModels.data.some((m) => m.id === 'free:kilo'),
    'slot admin models list is clean lanes only');

  const slotCallsBefore = slotCalls;
  res = await callRoute(harness, {
    'x-nexus-pairing': 'a'.repeat(32), authorization: 'Bearer stale-token',
  });
  assert.equal(res.statusCode, 401, 'invalid bearer: no slot-admin fallback');
  assert.equal(slotCalls, slotCallsBefore, 'slot identity not consulted past a presented bearer');

  res = await callRoute(harness, {
    'x-nexus-pairing': 'a'.repeat(32), authorization: 'Bearer good-token',
  });
  assert.equal(res.statusCode, 200);
  assert.equal(harness.calls.inputs.at(-1)?.privileged, false,
    'valid bearer identity is authoritative over the slot');
  assert.equal(harness.calls.admissions.at(-1)?.uid, 'uid-9');

  const slotUser = makeRoute({
    resolvePairingIdentity: () => Promise.resolve({ uid: 'uid-slot-user', isAdmin: false }),
  });
  res = await callRoute(slotUser, { 'x-nexus-pairing': 'a'.repeat(32) });
  assert.equal(res.statusCode, 200);
  assert.equal(slotUser.calls.inputs.at(-1)?.privileged, false);
  assert.equal(slotUser.calls.admissions.at(-1)?.uid, 'uid-slot-user',
    'slot uid scopes caps admission');

  const slotDown = makeRoute({
    resolvePairingIdentity: () => Promise.reject(new Error('slot unreadable')),
  });
  res = await callRoute(slotDown, { 'x-nexus-pairing': 'a'.repeat(32) });
  assert.equal(res.statusCode, 200, 'unreadable slot: pairing still a visitor credential');
  assert.equal(slotDown.calls.inputs.at(-1)?.privileged, false,
    'unreadable slot fails closed on privilege');
});

// --- route: zero-lane models honesty + HEAD --------------------------------------
await check('route models: zero lanes 503; HEAD reaches auth handler like GET', async () => {
  const zero = makeRoute({ listModels: () => [] });
  const zeroRes = new FakeRes();
  zero.modelsHandler({ headers: { 'x-nexus-pairing': 'a'.repeat(32) }, ip: '1.2.3.4' }, zeroRes);
  await zeroRes.done;
  assert.equal(zeroRes.statusCode, 503, 'zero walkable lanes is an honest 503');
  assert.equal(
    (zeroRes.body as { error: { code: string } }).error.code,
    'FREE_TIER_UNAVAILABLE',
  );

  const express = (await import('express')).default;
  const harness = makeRoute();
  const app = express();
  route.registerFreeChatRoute(app, harness.deps);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => { server.once('listening', resolve); });
    const address = server.address() as { port: number };
    const url = `http://127.0.0.1:${String(address.port)}/api/free/models`;
    let response = await fetch(url, { method: 'HEAD' });
    assert.equal(response.status, 401, 'unauth HEAD models hits the auth handler');
    await response.text();
    response = await fetch(url, {
      method: 'HEAD',
      headers: { 'x-nexus-pairing': 'a'.repeat(32) },
    });
    assert.equal(response.status, 200, 'auth HEAD models allowed');
    assert.equal(await response.text(), '', 'HEAD carries no body');
    response = await fetch(url, { headers: { 'x-nexus-pairing': 'a'.repeat(32) } });
    assert.equal(response.status, 200);
    await response.text();
  } finally {
    server.close();
  }
});

// --- parse-phase concurrency bound -------------------------------------------------
await check('parse bound: concurrency/per-IP/owner-reserve, release on settle/close, env override', () => {
  assert.equal(route.freeChatParseMaxConcurrent({}), 4);
  assert.equal(route.freeChatParseMaxConcurrent({ FREE_CHAT_PARSE_MAX_CONCURRENT: '3' }), 3);
  assert.equal(route.freeChatParseMaxConcurrent({ FREE_CHAT_PARSE_MAX_CONCURRENT: '99' }), 8);
  assert.equal(route.freeChatParseMaxConcurrent({ FREE_CHAT_PARSE_MAX_CONCURRENT: '1' }), 2);
  assert.equal(route.freeChatParseMaxConcurrent({ FREE_CHAT_PARSE_MAX_CONCURRENT: 'junk' }), 4);

  const pending: Array<(err?: unknown) => void> = [];
  const parser = ((_req: unknown, _res: unknown, next: (err?: unknown) => void) => {
    pending.push(next);
  }) as never;
  const middleware = route.createFreeChatBodyParser(parser, {
    env: { FREE_CHAT_PARSE_MAX_CONCURRENT: '2' },
    isOwner: (req) => req.headers['x-owner'] === '1',
  });
  const attempt = (ip: string, owner = false): { res: FakeRes; nextCalls: unknown[] } => {
    const res = new FakeRes();
    const nextCalls: unknown[] = [];
    middleware(
      { ip, headers: owner ? { 'x-owner': '1' } : {} } as never,
      res as never,
      ((err?: unknown) => { nextCalls.push(err ?? null); }) as never,
    );
    return { res, nextCalls };
  };

  // max 2, one owner-reserved: a single non-owner parse at a time.
  const first = attempt('1.1.1.1');
  assert.equal(pending.length, 1, 'first body parses');
  const sameIp = attempt('1.1.1.1');
  assert.equal(sameIp.res.statusCode, 503, 'second parse from same IP refused');
  assert.equal(
    (sameIp.res.body as { error: { code: string } }).error.code,
    'FREE_TIER_BUSY',
  );
  const otherIp = attempt('2.2.2.2');
  assert.equal(otherIp.res.statusCode, 503, 'non-owner cap is max-1 (owner reserve)');
  const owner = attempt('3.3.3.3', true);
  assert.equal(pending.length, 2, 'owner uses the reserved slot');
  const ownerOverflow = attempt('4.4.4.4', true);
  assert.equal(ownerOverflow.res.statusCode, 503, 'total cap still binds');

  // Parse settle releases immediately (not at response finish):
  // the next body may parse while the first response streams on.
  pending.shift()?.();
  assert.deepEqual(first.nextCalls, [null]);
  const afterRelease = attempt('2.2.2.2');
  assert.equal(pending.length, 2, 'slot freed at parse settle');
  // Parse error releases too.
  pending.shift()?.(new Error('bad json'));
  assert.equal(owner.nextCalls.length, 1);
  assert.ok(owner.nextCalls[0] instanceof Error);
  // Client close mid-parse releases; the late parser callback
  // must not double-free (a fresh pair still fits exactly).
  afterRelease.res.emit('close');
  const refillA = attempt('5.5.5.5');
  assert.equal(refillA.res.statusCode, 200);
  pending.shift()?.(); // afterRelease's late callback: no double-free
  const refillB = attempt('6.6.6.6');
  assert.equal(refillB.res.statusCode, 503, 'no double-free from late callback');
  pending.shift()?.();
  assert.deepEqual(refillA.nextCalls, [null]);
});

// --- core: SSE encoded + delta-split scrub ------------------------------------------
await check('core stream scrub: encoded spellings and delta-split key never leave; held text flushes', async () => {
  const laneKey = 'plainlanevalue123456';
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: laneKey };
  const deltaEvent = (content: string, finish: string | null = null): string => (
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { content }, finish_reason: finish }],
    })}\n\n`
  );
  const streamText = async (sse: string): Promise<string> => {
    fp.resetFreeProvidersForTests();
    const fetchFn = (async () => new Response(sse, {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })) as typeof fetch;
    const out = await fp.freeProviderChatCompletion(
      { messages: MESSAGES, stream: true }, { env, fetchFn },
    );
    assert.equal(out.kind, 'stream');
    if (out.kind !== 'stream') return '';
    const text = await out.response.text();
    out.settle('success');
    return text;
  };
  const collectedContent = (text: string): string => text
    .split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => {
      const parsed = JSON.parse(line.slice('data: '.length)) as {
        choices?: Array<{ delta?: { content?: string } }>;
      };
      return parsed.choices?.[0]?.delta?.content ?? '';
    })
    .join('');

  // Raw key split across two delta events.
  let text = await streamText(
    deltaEvent('echo plainlane') + deltaEvent('value123456 end', 'stop') + 'data: [DONE]\n\n',
  );
  assert.ok(!collectedContent(text).includes(laneKey), 'delta-split raw key redacted');
  assert.ok(collectedContent(text).includes('[key-redacted] end'), collectedContent(text));

  // \uXXXX spelling inside the SSE JSON payload.
  text = await streamText(
    'data: {"choices":[{"index":0,"delta":{"content":"echo \\u0070lainlanevalue123456 end"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  );
  assert.ok(!collectedContent(text).includes(laneKey), 'unicode-escaped key redacted');
  assert.ok(collectedContent(text).includes('[key-redacted] end'), collectedContent(text));

  // Mixed per-character encodings in one delta.
  text = await streamText(
    deltaEvent('echo p%6cainlanevalue123456 and &#112;lainlanevalue123456 end', 'stop')
    + 'data: [DONE]\n\n',
  );
  assert.ok(!collectedContent(text).includes(laneKey), collectedContent(text));
  assert.ok(!collectedContent(text).includes('%6cainlane'), 'percent-mixed spelling redacted');
  assert.ok(!collectedContent(text).includes('&#112;lainlane'), 'entity spelling redacted');

  // Percent-encoded spelling split mid-escape across deltas.
  const percent = Array.from(laneKey)
    .map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
  text = await streamText(
    deltaEvent(`echo ${percent.slice(0, 8)}`)
    + deltaEvent(`${percent.slice(8)} end`, 'stop')
    + 'data: [DONE]\n\n',
  );
  assert.ok(!collectedContent(text).includes(percent), 'delta-split percent spelling redacted');
  assert.ok(collectedContent(text).includes('[key-redacted] end'), collectedContent(text));

  // Base64 spelling split across deltas.
  const base64 = Buffer.from(laneKey).toString('base64');
  text = await streamText(
    deltaEvent(`echo ${base64.slice(0, 10)}`)
    + deltaEvent(`${base64.slice(10)} end`, 'stop')
    + 'data: [DONE]\n\n',
  );
  assert.ok(!collectedContent(text).includes(base64), 'delta-split base64 spelling redacted');
  assert.ok(collectedContent(text).includes('[key-redacted] end'), collectedContent(text));

  // Tool-call arguments split across deltas.
  const toolEvent = (args: string, finish: string | null = null): string => (
    `data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0, id: 'call_1', type: 'function',
            function: { name: 'f', arguments: args },
          }],
        },
        finish_reason: finish,
      }],
    })}\n\n`
  );
  text = await streamText(
    toolEvent('{"k":"plainlane') + toolEvent('value123456"}', 'tool_calls') + 'data: [DONE]\n\n',
  );
  const collectedArgs = text
    .split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => {
      const parsed = JSON.parse(line.slice('data: '.length)) as {
        choices?: Array<{
          delta?: { tool_calls?: Array<{ function?: { arguments?: string } }> };
        }>;
      };
      return parsed.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? '';
    })
    .join('');
  assert.ok(!collectedArgs.includes(laneKey), 'delta-split tool-args key redacted');
  assert.ok(collectedArgs.includes('[key-redacted]'), collectedArgs);

  // Innocent held suffix (key-prefix char) flushes intact at
  // finish and at [DONE] without a finish event.
  text = await streamText(
    deltaEvent('hello p')
    + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
    + 'data: [DONE]\n\n',
  );
  assert.equal(collectedContent(text), 'hello p', 'held innocent text flushes at finish');
  text = await streamText(`${deltaEvent('hello p')}data: [DONE]\n\n`);
  assert.equal(collectedContent(text), 'hello p', 'held innocent text flushes before [DONE]');
  assert.ok(text.indexOf('hello') < text.indexOf('[DONE]'), text);

  // JSON (non-stream) body: encoded spellings scrubbed per string.
  fp.resetFreeProvidersForTests();
  const jsonFetch = (async () => completion(
    `echo ${percent} and ${base64} end`,
  )) as typeof fetch;
  const jsonOut = await fp.freeProviderChatCompletion(
    { messages: MESSAGES }, { env, fetchFn: jsonFetch },
  );
  assert.equal(jsonOut.kind, 'json');
  if (jsonOut.kind === 'json') {
    const bodyText = JSON.stringify(jsonOut.body);
    assert.ok(!bodyText.includes(percent), 'percent spelling scrubbed from JSON body');
    assert.ok(!bodyText.includes(base64), 'base64 spelling scrubbed from JSON body');
    assert.ok(!bodyText.includes(laneKey), 'raw key scrubbed from JSON body');
  }
  fp.resetFreeProvidersForTests();
});

// --- core: SSE scrub F2b blockers ---------------------------------------------------
await check('core stream scrub F2b: truncation, name/detail/transcript channels, finishing parts, model ids', async () => {
  const laneKey = 'plainlanevalue123456';
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: laneKey };
  const streamText = async (sse: string, useEnv: Record<string, string> = env): Promise<string> => {
    fp.resetFreeProvidersForTests();
    const fetchFn = (async () => new Response(sse, {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })) as typeof fetch;
    const out = await fp.freeProviderChatCompletion(
      { messages: MESSAGES, stream: true }, { env: useEnv, fetchFn },
    );
    assert.equal(out.kind, 'stream');
    if (out.kind !== 'stream') return '';
    assert.ok(!out.model.includes(laneKey), 'result.model (X-Free-Model) never carries the lane key');
    const text = await out.response.text();
    out.settle('success');
    return text;
  };
  interface SseDelta {
    content?: string | Array<{ text?: string }>;
    tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
    reasoning_details?: Array<{ text?: string }>;
    audio?: { transcript?: string };
  }
  const events = (text: string): Array<{ choices?: Array<{ delta?: SseDelta }> }> => text
    .split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => JSON.parse(line.slice('data: '.length)) as { choices?: Array<{ delta?: SseDelta }> });
  const collect = (text: string, pick: (delta: SseDelta) => string): string => events(text)
    .map((e) => pick(e.choices?.[0]?.delta ?? {})).join('');

  // (1) Deep truncation: key buried past depth 32 must not ride
  // the original line out verbatim (changed must be set).
  let nest: Record<string, unknown> = { leak: laneKey };
  for (let i = 0; i < 40; i += 1) nest = { a: nest };
  let text = await streamText(
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }],
      extra: nest,
    })}\n\ndata: [DONE]\n\n`,
  );
  assert.ok(!text.includes(laneKey), 'deep-truncated subtree never emits the original line');
  assert.ok(text.includes('[truncated]'), 'truncation is visible in the emitted event');
  // (1b) Budget truncation: key after >200k nodes, same rule.
  text = await streamText(
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }],
      extra: [...Array.from({ length: 200_010 }, () => 0), laneKey],
    })}\n\ndata: [DONE]\n\n`,
  );
  assert.ok(!text.includes(laneKey), 'budget-truncated subtree never emits the original line');
  assert.ok(text.includes('[truncated]'), 'budget truncation is visible in the emitted event');

  // (2) Delta-split tool-call function NAME.
  const nameEvent = (name: string, finish: string | null = null): string => (
    `data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, type: 'function', function: { name, arguments: '' } }] },
        finish_reason: finish,
      }],
    })}\n\n`
  );
  text = await streamText(nameEvent('plainlane') + nameEvent('value123456', 'tool_calls') + 'data: [DONE]\n\n');
  const names = collect(text, (d) => d.tool_calls?.[0]?.function?.name ?? '');
  assert.ok(!names.includes(laneKey), 'delta-split tool name redacted');
  assert.ok(names.includes('[key-redacted]'), names);
  text = await streamText(nameEvent('plainlane') + nameEvent('Xyz', 'tool_calls') + 'data: [DONE]\n\n');
  assert.equal(collect(text, (d) => d.tool_calls?.[0]?.function?.name ?? ''), 'plainlaneXyz',
    'innocent held tool-name prefix flushes intact');

  // (2) Delta-split reasoning_details[].text.
  const detailEvent = (detailText: string, finish: string | null = null): string => (
    `data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: { reasoning_details: [{ type: 'reasoning.text', text: detailText, index: 0 }] },
        finish_reason: finish,
      }],
    })}\n\n`
  );
  text = await streamText(
    detailEvent('think plainlane') + detailEvent('value123456 done', 'stop') + 'data: [DONE]\n\n',
  );
  const details = collect(text, (d) => (d.reasoning_details ?? []).map((x) => x.text ?? '').join(''));
  assert.ok(!details.includes(laneKey), 'delta-split reasoning_details text redacted');
  assert.ok(details.includes('[key-redacted] done'), details);

  // (2) Delta-split audio transcript fragments (+ DONE flush).
  const audioEvent = (transcript: string, finish: string | null = null): string => (
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { audio: { transcript } }, finish_reason: finish }],
    })}\n\n`
  );
  text = await streamText(
    audioEvent('say plainlane') + audioEvent('value123456 ok', 'stop') + 'data: [DONE]\n\n',
  );
  const transcripts = collect(text, (d) => d.audio?.transcript ?? '');
  assert.ok(!transcripts.includes(laneKey), 'delta-split audio transcript redacted');
  assert.ok(transcripts.includes('[key-redacted] ok'), transcripts);
  text = await streamText(`${audioEvent('hello p')}data: [DONE]\n\n`);
  assert.equal(collect(text, (d) => d.audio?.transcript ?? ''), 'hello p',
    'held innocent transcript suffix flushes before [DONE]');

  // (3) Finishing event, several same-channel parts: a key split
  // across content parts in ONE finishing event is combined and
  // scrubbed across the part boundary, not emitted per part.
  const partsEvent = (parts: string[]): string => (
    `data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: { content: parts.map((part) => ({ type: 'text', text: part })) },
        finish_reason: 'stop',
      }],
    })}\n\n`
  );
  const collectParts = (sseText: string): string => collect(sseText, (d) => (
    Array.isArray(d.content) ? d.content.map((part) => part.text ?? '').join('') : ''
  ));
  text = await streamText(`${partsEvent(['echo plainlane', 'value123456 end'])}data: [DONE]\n\n`);
  assert.ok(!collectParts(text).includes(laneKey), 'finishing-event part-split key redacted');
  assert.ok(collectParts(text).includes('[key-redacted] end'), collectParts(text));
  const percent = Array.from(laneKey)
    .map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
  text = await streamText(
    `${partsEvent([`echo ${percent.slice(0, 8)}`, `${percent.slice(8)} end`])}data: [DONE]\n\n`,
  );
  assert.ok(!collectParts(text).includes(percent), 'finishing-event part-split encoded key redacted');
  assert.ok(collectParts(text).includes('[key-redacted] end'), collectParts(text));
  text = await streamText(`${partsEvent(['hello p', 'lain world'])}data: [DONE]\n\n`);
  assert.equal(collectParts(text), 'hello plain world',
    'innocent finishing-event parts preserved in order');
  // (3b) Same for repeated reasoning_details entries, one event.
  text = await streamText(
    `data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: {
          reasoning_details: [
            { type: 'reasoning.text', text: 'think plainlane', index: 0 },
            { type: 'reasoning.text', text: 'value123456 done', index: 0 },
          ],
        },
        finish_reason: 'stop',
      }],
    })}\n\ndata: [DONE]\n\n`,
  );
  const detailParts = collect(text, (d) => (d.reasoning_details ?? []).map((x) => x.text ?? '').join(''));
  assert.ok(!detailParts.includes(laneKey), 'finishing-event detail-split key redacted');
  assert.ok(detailParts.includes('[key-redacted] done'), detailParts);

  // (4) Model-id channels: upstream body.model / chunk model
  // echoing the lane key, and discovered ids carrying it.
  fp.resetFreeProvidersForTests();
  const jsonFetch = (() => Promise.resolve(jsonResponse({
    id: 'chatcmpl-upstream', object: 'chat.completion', created: 1,
    model: laneKey,
    choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
  }))) as typeof fetch;
  const jsonOut = await fp.freeProviderChatCompletion({ messages: MESSAGES }, { env, fetchFn: jsonFetch });
  assert.equal(jsonOut.kind, 'json');
  if (jsonOut.kind === 'json') {
    assert.ok(!String(jsonOut.body.model).includes(laneKey), 'body.model lane-scrubbed');
    assert.ok(!jsonOut.model.includes(laneKey), 'result.model lane-scrubbed');
    assert.ok(!JSON.stringify(jsonOut.body).includes(laneKey), 'no lane key anywhere in body');
  }
  // Stream request answered with JSON: synthesised chunk model.
  fp.resetFreeProvidersForTests();
  const synthOut = await fp.freeProviderChatCompletion(
    { messages: MESSAGES, stream: true }, { env, fetchFn: jsonFetch },
  );
  assert.equal(synthOut.kind, 'stream');
  if (synthOut.kind === 'stream') {
    const synthText = await synthOut.response.text();
    synthOut.settle('success');
    assert.ok(!synthText.includes(laneKey), 'synthesised chunk model lane-scrubbed');
    assert.ok(!synthOut.model.includes(laneKey), 'synthesised result.model lane-scrubbed');
  }
  // SSE chunk model echoing the key.
  text = await streamText(
    `data: ${JSON.stringify({
      model: laneKey,
      choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }],
    })}\n\ndata: [DONE]\n\n`,
  );
  assert.ok(!text.includes(laneKey), 'SSE chunk model lane-scrubbed');
  // Discovered id carrying the key is rejected, never called;
  // the clean discovered model serves instead.
  fp.resetFreeProvidersForTests();
  const requesty = fp.freeProviderById('requesty');
  assert.ok(requesty);
  {
    const parsed = fp.parseDiscoveredModels(requesty, {
      data: [
        { id: `evil-${laneKey}:free`, pricing: { prompt: 0, completion: 0 }, supported_parameters: ['tools'] },
        { id: 'good-model:free', pricing: { prompt: 0, completion: 0 }, supported_parameters: ['tools'] },
      ],
    }, Date.now(), laneKey);
    assert.deepEqual(parsed.map((m) => m.id), ['good-model:free'],
      'discovered id containing the lane key rejected at parse');
  }
  const discoveryEnv = { ...KILL_KEYLESS, REQUESTY_API_KEY: laneKey };
  const seenModels: string[] = [];
  const discoveryFetch = ((url: string, init?: { body?: string }) => {
    if (url.endsWith('/models')) {
      return Promise.resolve(jsonResponse({
        data: [
          { id: `evil-${laneKey}:free`, pricing: { prompt: 0, completion: 0 }, supported_parameters: ['tools'] },
          { id: 'good-model:free', pricing: { prompt: 0, completion: 0 }, supported_parameters: ['tools'] },
        ],
      }));
    }
    seenModels.push(String((JSON.parse(init?.body ?? '{}') as { model?: string }).model));
    return Promise.resolve(completion('hello'));
  }) as typeof fetch;
  const discoveryOut = await fp.freeProviderChatCompletion(
    { messages: MESSAGES }, { env: discoveryEnv, fetchFn: discoveryFetch },
  );
  assert.deepEqual(seenModels, ['good-model:free'], 'key-carrying discovered id never called upstream');
  assert.equal(discoveryOut.model, 'good-model:free');
  assert.ok(!discoveryOut.model.includes(laneKey), 'discovered result.model carries no lane key');

  // Env census: parse bound declared in .env.example and on the
  // API service in render.yaml (sync: false), never the worker.
  const envExample = fs.readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8');
  assert.ok(/^FREE_CHAT_PARSE_MAX_CONCURRENT=$/m.test(envExample),
    'FREE_CHAT_PARSE_MAX_CONCURRENT declared in .env.example');
  const renderYaml = fs.readFileSync(new URL('../../../render.yaml', import.meta.url), 'utf8');
  const censusAt = renderYaml.indexOf('- key: FREE_CHAT_PARSE_MAX_CONCURRENT');
  assert.ok(censusAt !== -1, 'FREE_CHAT_PARSE_MAX_CONCURRENT declared in render.yaml');
  assert.ok(renderYaml.slice(censusAt, censusAt + 80).includes('sync: false'),
    'render.yaml declaration is sync: false');
  assert.ok(censusAt < renderYaml.indexOf('name: website-builder-worker'),
    'declared on the API service, not the worker');
  assert.equal(renderYaml.split('FREE_CHAT_PARSE_MAX_CONCURRENT').length - 1, 1,
    'declared exactly once in render.yaml');
  fp.resetFreeProvidersForTests();
});

// --- core: SSE scrub F2c summary channels + delta-field audit -----------------------
await check('core stream scrub F2c: reasoning summary channels, logprobs/audio-data/encrypted, whole-object fields', async () => {
  const laneKey = 'plainlanevalue123456';
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: laneKey };
  const streamText = async (sse: string): Promise<string> => {
    fp.resetFreeProvidersForTests();
    const fetchFn = (async () => new Response(sse, {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })) as typeof fetch;
    const out = await fp.freeProviderChatCompletion(
      { messages: MESSAGES, stream: true }, { env, fetchFn },
    );
    assert.equal(out.kind, 'stream');
    if (out.kind !== 'stream') return '';
    const text = await out.response.text();
    out.settle('success');
    return text;
  };
  interface F2cDelta {
    reasoning_details?: Array<{ summary?: string; data?: string; index?: number }>;
    reasoning?: { summary?: string | Array<{ text?: string }> };
    reasoning_summary?: string;
    audio?: { data?: string };
    annotations?: Array<{ url_citation?: { url?: string } }>;
  }
  interface F2cEvent {
    citations?: string[];
    choices?: Array<{
      delta?: F2cDelta;
      logprobs?: { content?: Array<{ token?: string }> };
    }>;
  }
  const events = (text: string): F2cEvent[] => text
    .split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => JSON.parse(line.slice('data: '.length)) as F2cEvent);
  const collect = (text: string, pick: (delta: F2cDelta) => string): string => events(text)
    .map((e) => pick(e.choices?.[0]?.delta ?? {})).join('');
  const summaryEvent = (
    summary: string, finish: string | null = null, index = 0,
  ): string => (
    `data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: {
          reasoning_details: [{ type: 'reasoning.summary', summary, index }],
        },
        finish_reason: finish,
      }],
    })}\n\n`
  );
  const collectSummary = (text: string, index = 0): string => collect(text, (d) => (
    (d.reasoning_details ?? [])
      .filter((x) => (x.index ?? 0) === index)
      .map((x) => x.summary ?? '').join('')
  ));

  // (1) Key split across reasoning_details[].summary fragments.
  let text = await streamText(
    summaryEvent('think plainlane') + summaryEvent('value123456 done', 'stop')
    + 'data: [DONE]\n\n',
  );
  assert.ok(!collectSummary(text).includes(laneKey),
    'delta-split reasoning_details summary redacted');
  assert.ok(collectSummary(text).includes('[key-redacted] done'), collectSummary(text));
  // Innocent held summary suffix flushes intact at finish and [DONE].
  text = await streamText(
    summaryEvent('plainlane') + summaryEvent('Xyz', 'stop') + 'data: [DONE]\n\n',
  );
  assert.equal(collectSummary(text), 'plainlaneXyz',
    'innocent held summary prefix flushes intact');
  text = await streamText(`${summaryEvent('hello p')}data: [DONE]\n\n`);
  assert.equal(collectSummary(text), 'hello p',
    'held innocent summary suffix flushes before [DONE]');
  // Per-index channels: fragments on different detail indexes
  // never combine, so neither half is redacted or lost.
  text = await streamText(
    summaryEvent('plainlane', null, 0) + summaryEvent('value123456', 'stop', 1)
    + 'data: [DONE]\n\n',
  );
  assert.equal(collectSummary(text, 0), 'plainlane', 'summary index 0 preserved');
  assert.equal(collectSummary(text, 1), 'value123456', 'summary index 1 preserved');
  // Finishing event, repeated same-index summary entries split.
  text = await streamText(
    `data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: {
          reasoning_details: [
            { type: 'reasoning.summary', summary: 'think plainlane', index: 0 },
            { type: 'reasoning.summary', summary: 'value123456 done', index: 0 },
          ],
        },
        finish_reason: 'stop',
      }],
    })}\n\ndata: [DONE]\n\n`,
  );
  assert.ok(!collectSummary(text).includes(laneKey),
    'finishing-event summary-split key redacted');
  assert.ok(collectSummary(text).includes('[key-redacted] done'), collectSummary(text));

  // (2) reasoning.summary entries (summary_text array) split.
  const reasoningSummaryEvent = (entryText: string, finish: string | null = null): string => (
    `data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: { reasoning: { summary: [{ type: 'summary_text', text: entryText }] } },
        finish_reason: finish,
      }],
    })}\n\n`
  );
  const collectReasoningSummary = (sseText: string): string => collect(sseText, (d) => (
    Array.isArray(d.reasoning?.summary)
      ? d.reasoning.summary.map((x) => x.text ?? '').join('')
      : ''
  ));
  text = await streamText(
    reasoningSummaryEvent('think plainlane')
    + reasoningSummaryEvent('value123456 done', 'stop') + 'data: [DONE]\n\n',
  );
  assert.ok(!collectReasoningSummary(text).includes(laneKey),
    'delta-split reasoning.summary entry redacted');
  assert.ok(collectReasoningSummary(text).includes('[key-redacted] done'),
    collectReasoningSummary(text));
  text = await streamText(`${reasoningSummaryEvent('hello p')}data: [DONE]\n\n`);
  assert.equal(collectReasoningSummary(text), 'hello p',
    'held innocent reasoning.summary suffix flushes before [DONE]');
  // (2b) reasoning.summary as a plain string, and reasoning_summary.
  const reasoningStringEvent = (summary: string, finish: string | null = null): string => (
    `data: ${JSON.stringify({
      choices: [{
        index: 0, delta: { reasoning: { summary } }, finish_reason: finish,
      }],
    })}\n\n`
  );
  text = await streamText(
    reasoningStringEvent('plainlane') + reasoningStringEvent('value123456', 'stop')
    + 'data: [DONE]\n\n',
  );
  const reasoningString = collect(text, (d) => (
    typeof d.reasoning?.summary === 'string' ? d.reasoning.summary : ''
  ));
  assert.ok(!reasoningString.includes(laneKey), 'delta-split reasoning.summary string redacted');
  assert.ok(reasoningString.includes('[key-redacted]'), reasoningString);
  const flatSummaryEvent = (summary: string, finish: string | null = null): string => (
    `data: ${JSON.stringify({
      choices: [{
        index: 0, delta: { reasoning_summary: summary }, finish_reason: finish,
      }],
    })}\n\n`
  );
  text = await streamText(
    flatSummaryEvent('plainlane') + flatSummaryEvent('value123456', 'stop')
    + 'data: [DONE]\n\n',
  );
  const flatSummary = collect(text, (d) => d.reasoning_summary ?? '');
  assert.ok(!flatSummary.includes(laneKey), 'delta-split reasoning_summary redacted');
  assert.ok(flatSummary.includes('[key-redacted]'), flatSummary);

  // (3) Audit fixes, same fragment-concatenation class:
  // logprobs tokens, audio data chunks, encrypted detail data.
  const logprobEvent = (token: string, finish: string | null = null): string => (
    `data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: {},
        logprobs: { content: [{ token, logprob: -0.1, bytes: null }] },
        finish_reason: finish,
      }],
    })}\n\n`
  );
  text = await streamText(
    logprobEvent('plainlane') + logprobEvent('value123456', 'stop') + 'data: [DONE]\n\n',
  );
  const tokens = events(text)
    .map((e) => (e.choices?.[0]?.logprobs?.content ?? []).map((x) => x.token ?? '').join(''))
    .join('');
  assert.ok(!tokens.includes(laneKey), 'delta-split logprobs token redacted');
  assert.ok(tokens.includes('[key-redacted]'), tokens);
  const audioDataEvent = (data: string, finish: string | null = null): string => (
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { audio: { data } }, finish_reason: finish }],
    })}\n\n`
  );
  text = await streamText(
    audioDataEvent('plainlane') + audioDataEvent('value123456', 'stop') + 'data: [DONE]\n\n',
  );
  const audioData = collect(text, (d) => d.audio?.data ?? '');
  assert.ok(!audioData.includes(laneKey), 'delta-split audio data redacted');
  assert.ok(audioData.includes('[key-redacted]'), audioData);
  const encryptedEvent = (data: string, finish: string | null = null): string => (
    `data: ${JSON.stringify({
      choices: [{
        index: 0,
        delta: {
          reasoning_details: [{ type: 'reasoning.encrypted', data, index: 0 }],
        },
        finish_reason: finish,
      }],
    })}\n\n`
  );
  text = await streamText(
    encryptedEvent('plainlane') + encryptedEvent('value123456', 'stop') + 'data: [DONE]\n\n',
  );
  const encrypted = collect(text, (d) => (
    (d.reasoning_details ?? []).map((x) => x.data ?? '').join('')
  ));
  assert.ok(!encrypted.includes(laneKey), 'delta-split encrypted detail data redacted');
  assert.ok(encrypted.includes('[key-redacted]'), encrypted);

  // (4) Whole-object fields (annotations/citations) are not
  // fragment channels, but a whole key in one entry is still
  // deep-scrubbed per event.
  text = await streamText(
    `data: ${JSON.stringify({
      citations: [laneKey],
      choices: [{
        index: 0,
        delta: {
          content: 'hi',
          annotations: [{
            type: 'url_citation',
            url_citation: { url: laneKey, title: laneKey, start_index: 0, end_index: 2 },
          }],
        },
        finish_reason: 'stop',
      }],
    })}\n\ndata: [DONE]\n\n`,
  );
  assert.ok(!text.includes(laneKey), 'whole key in annotation/citation deep-scrubbed');
  fp.resetFreeProvidersForTests();
});

// --- core: SSE scrub F2d shape-unified channels -------------------------------------
await check('core stream scrub F2d: audio part flush, summary shape unification, legacy/delta/message logprobs', async () => {
  const laneKey = 'plainlanevalue123456';
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: laneKey };
  const streamText = async (sse: string): Promise<string> => {
    fp.resetFreeProvidersForTests();
    const fetchFn = (async () => new Response(sse, {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })) as typeof fetch;
    const out = await fp.freeProviderChatCompletion(
      { messages: MESSAGES, stream: true }, { env, fetchFn },
    );
    assert.equal(out.kind, 'stream');
    if (out.kind !== 'stream') return '';
    const text = await out.response.text();
    out.settle('success');
    return text;
  };
  type Rec = Record<string, unknown>;
  const ev = (choice: Rec): string => (
    `data: ${JSON.stringify({ choices: [{ index: 0, finish_reason: null, ...choice }] })}\n\n`
  );
  const events = (text: string): Rec[] => text
    .split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => JSON.parse(line.slice('data: '.length)) as Rec);
  const choiceOf = (event: Rec): Rec => (
    (event.choices as Rec[] | undefined)?.[0] ?? {}
  );
  const deltaOf = (event: Rec): Rec => (
    (choiceOf(event).delta as Rec | undefined) ?? {}
  );
  const summaryText = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value)) return '';
    return value.map((entry) => (
      typeof entry === 'string'
        ? entry
        : typeof (entry as Rec)?.text === 'string' ? (entry as Rec).text as string : ''
    )).join('');
  };
  const collectDetailSummary = (text: string, index = 0): string => events(text)
    .map((event) => ((deltaOf(event).reasoning_details as Rec[] | undefined) ?? [])
      .filter((d) => (d.index ?? 0) === index)
      .map((d) => summaryText(d.summary)).join(''))
    .join('');
  const collectObjectSummary = (text: string): string => events(text)
    .map((event) => {
      const delta = deltaOf(event);
      const reasoning = delta.reasoning as Rec | undefined;
      return summaryText(reasoning?.summary) + summaryText(delta.reasoning_summary);
    })
    .join('');
  const collectAudioData = (text: string): string => events(text)
    .map((event) => {
      const delta = deltaOf(event);
      let out = typeof (delta.audio as Rec | undefined)?.data === 'string'
        ? (delta.audio as Rec).data as string : '';
      if (Array.isArray(delta.content)) {
        for (const part of delta.content as Rec[]) {
          const nested = (part.audio ?? part.output_audio) as Rec | undefined;
          if (typeof nested?.data === 'string') out += nested.data;
          else if (typeof part.data === 'string') out += part.data;
        }
      }
      return out;
    })
    .join('');
  const isRecordLike = (value: unknown): value is Rec => (
    typeof value === 'object' && value !== null && !Array.isArray(value)
  );
  const collectLogprobs = (text: string): string => events(text)
    .map((event) => {
      const choice = choiceOf(event);
      let out = '';
      for (const holder of [choice, deltaOf(event), choice.message as Rec | undefined]) {
        const logprobs = holder?.logprobs;
        const lists = Array.isArray(logprobs)
          ? [logprobs]
          : isRecordLike(logprobs)
            ? [logprobs.content, logprobs.refusal, logprobs.tokens]
            : [];
        for (const list of lists) {
          if (!Array.isArray(list)) continue;
          for (const entry of list) {
            if (typeof entry === 'string') out += entry;
            else if (typeof (entry as Rec)?.token === 'string') {
              out += (entry as Rec).token as string;
            }
          }
        }
      }
      return out;
    })
    .join('');
  const partDataEvent = (data: string, finish: string | null = null): string => ev({
    delta: { content: [{ type: 'audio', audio: { data } }] },
    finish_reason: finish,
  });
  const detailSummaryEvent = (summary: unknown, finish: string | null = null): string => ev({
    delta: { reasoning_details: [{ type: 'reasoning.summary', summary, index: 0 }] },
    finish_reason: finish,
  });

  // (1) Audio-data flush is variant-aware: a content-part fragment
  // flushes back as a content part, never into delta.audio.
  let text = await streamText(`${partDataEvent('hello p')}data: [DONE]\n\n`);
  assert.equal(collectAudioData(text), 'hello p',
    'held innocent part audio data flushes intact');
  {
    const flushDelta = deltaOf(events(text).at(-1) ?? {});
    assert.equal(flushDelta.audio, undefined, 'part flush does not invent delta.audio');
    const parts = flushDelta.content as Rec[];
    assert.equal((parts[0]?.audio as Rec)?.data, 'p',
      'part flush reconstructs the audio content part');
  }
  text = await streamText(
    ev({ delta: { content: [{ type: 'output_audio', output_audio: { data: 'hello p' } }] } })
    + 'data: [DONE]\n\n',
  );
  {
    const flushDelta = deltaOf(events(text).at(-1) ?? {});
    const parts = flushDelta.content as Rec[];
    assert.equal(parts[0]?.type, 'output_audio', 'output_audio part shape preserved');
    assert.equal((parts[0]?.output_audio as Rec)?.data, 'p');
  }
  // Part and holder audio are one channel across spellings.
  text = await streamText(
    partDataEvent('plainlane')
    + ev({ delta: { audio: { data: 'value123456' } }, finish_reason: 'stop' })
    + 'data: [DONE]\n\n',
  );
  assert.ok(!collectAudioData(text).includes(laneKey),
    'key split part->delta audio data redacted');
  assert.ok(collectAudioData(text).includes('[key-redacted]'), collectAudioData(text));
  text = await streamText(
    ev({ delta: { audio: { data: 'plainlane' } } })
    + partDataEvent('Xyz', 'stop') + 'data: [DONE]\n\n',
  );
  assert.equal(collectAudioData(text), 'plainlaneXyz',
    'innocent delta->part audio data preserved');
  // Finishing content (string or parts) is not destroyed by a
  // held part flush landing in the same event.
  text = await streamText(
    partDataEvent('hello p')
    + ev({ delta: { content: 'done' }, finish_reason: 'stop' }) + 'data: [DONE]\n\n',
  );
  {
    const parts = deltaOf(events(text).at(-1) ?? {}).content as Rec[];
    assert.equal(parts[0]?.text, 'done', 'finishing string content preserved as a part');
    assert.equal((parts[1]?.audio as Rec)?.data, 'p', 'held part data appended after it');
  }
  text = await streamText(
    partDataEvent('hello p')
    + ev({
      delta: { content: [{ type: 'text', text: 'done' }] }, finish_reason: 'stop',
    }) + 'data: [DONE]\n\n',
  );
  {
    const parts = deltaOf(events(text).at(-1) ?? {}).content as Rec[];
    assert.equal(parts[0]?.text, 'done', 'finishing content part preserved');
    assert.equal((parts[1]?.audio as Rec)?.data, 'p');
  }

  // (2) Summary string/entry shapes unify per detail index.
  text = await streamText(
    detailSummaryEvent('think plainlane')
    + detailSummaryEvent([{ type: 'summary_text', text: 'value123456 done' }], 'stop')
    + 'data: [DONE]\n\n',
  );
  assert.ok(!collectDetailSummary(text).includes(laneKey),
    'key split summary string->entry redacted');
  assert.ok(collectDetailSummary(text).includes('[key-redacted] done'),
    collectDetailSummary(text));
  text = await streamText(
    detailSummaryEvent([{ type: 'summary_text', text: 'plainlane' }])
    + detailSummaryEvent('Xyz', 'stop') + 'data: [DONE]\n\n',
  );
  assert.equal(collectDetailSummary(text), 'plainlaneXyz',
    'innocent summary entry->string preserved');
  // Bare-string entry flush keeps the bare shape.
  text = await streamText(`${detailSummaryEvent(['hello p'])}data: [DONE]\n\n`);
  {
    const details = deltaOf(events(text).at(-1) ?? {}).reasoning_details as Rec[];
    assert.deepEqual(details[0]?.summary, ['p'], 'bare summary entry flushes bare');
  }
  // Non-destructive: held entry 1 landing on a finishing string
  // summary converts it to entries, existing string preserved.
  text = await streamText(
    detailSummaryEvent([
      { type: 'summary_text', text: 'first' },
      { type: 'summary_text', text: 'hello p' },
    ])
    + detailSummaryEvent('innocent', 'stop') + 'data: [DONE]\n\n',
  );
  {
    const details = deltaOf(events(text).at(-1) ?? {}).reasoning_details as Rec[];
    const summary = details[0]?.summary as Rec[];
    assert.equal(summary[0]?.text, 'innocent', 'finishing string summary not destroyed');
    assert.equal(summary[1]?.text, 'p', 'held entry 1 reconstructed at its index');
  }
  // Held string landing on finishing entries merges into entry 0,
  // entries shape and text preserved.
  text = await streamText(
    detailSummaryEvent('hello p')
    + detailSummaryEvent([{ type: 'summary_text', text: 'innocent' }], 'stop')
    + 'data: [DONE]\n\n',
  );
  assert.equal(collectDetailSummary(text), 'hello pinnocent');
  {
    const details = deltaOf(events(text).at(-1) ?? {}).reasoning_details as Rec[];
    assert.ok(Array.isArray(details[0]?.summary), 'finishing entries shape preserved');
  }
  // Entry indexes stay isolated: halves on entry 0 / entry 1 are
  // neither combined nor lost.
  text = await streamText(
    detailSummaryEvent([{ type: 'summary_text', text: 'plainlane' }])
    + detailSummaryEvent([
      { type: 'summary_text', text: '' },
      { type: 'summary_text', text: 'value123456' },
    ], 'stop') + 'data: [DONE]\n\n',
  );
  {
    const details = deltaOf(events(text).at(-1) ?? {}).reasoning_details as Rec[];
    const summary = details[0]?.summary as Rec[];
    assert.equal(summary[0]?.text, 'plainlane', 'summary entry 0 preserved');
    assert.equal(summary[1]?.text, 'value123456', 'summary entry 1 preserved');
  }

  // (2b) reasoningObjectSummary unifies across spellings too.
  text = await streamText(
    ev({ delta: { reasoning: { summary: 'plainlane' } } })
    + ev({ delta: { reasoning_summary: 'value123456' }, finish_reason: 'stop' })
    + 'data: [DONE]\n\n',
  );
  assert.ok(!collectObjectSummary(text).includes(laneKey),
    'key split reasoning.summary->reasoning_summary redacted');
  assert.ok(collectObjectSummary(text).includes('[key-redacted]'),
    collectObjectSummary(text));
  text = await streamText(
    ev({ delta: { reasoning_summary: [{ type: 'summary_text', text: 'plainlane' }] } })
    + ev({ delta: { reasoning: { summary: 'Xyz' } }, finish_reason: 'stop' })
    + 'data: [DONE]\n\n',
  );
  assert.equal(collectObjectSummary(text), 'plainlaneXyz',
    'innocent flat entry->reasoning string preserved');
  // Flat bare-entry flush keeps spelling and bare shape.
  text = await streamText(
    `${ev({ delta: { reasoning_summary: ['hello p'] } })}data: [DONE]\n\n`,
  );
  {
    const flushDelta = deltaOf(events(text).at(-1) ?? {});
    assert.deepEqual(flushDelta.reasoning_summary, ['p'],
      'flat bare summary flushes in flat bare shape');
    assert.equal(flushDelta.reasoning, undefined,
      'flat flush does not invent reasoning object');
  }
  // Non-destructive across spellings: held flat entry 1 leaves a
  // finishing reasoning.summary string untouched.
  text = await streamText(
    ev({
      delta: {
        reasoning_summary: [
          { type: 'summary_text', text: 'first' },
          { type: 'summary_text', text: 'hello p' },
        ],
      },
    })
    + ev({ delta: { reasoning: { summary: 'innocent' } }, finish_reason: 'stop' })
    + 'data: [DONE]\n\n',
  );
  {
    const flushDelta = deltaOf(events(text).at(-1) ?? {});
    assert.equal((flushDelta.reasoning as Rec)?.summary, 'innocent',
      'other-spelling summary not destroyed');
    const flat = flushDelta.reasoning_summary as Rec[];
    assert.equal(flat[1]?.text, 'p', 'held flat entry 1 reconstructed');
  }
  // A finishing reasoning string is preserved (moved to
  // reasoning_content) when a held summary needs the object.
  text = await streamText(
    ev({
      delta: {
        reasoning: {
          summary: [
            { type: 'summary_text', text: 'first' },
            { type: 'summary_text', text: 'hello p' },
          ],
        },
      },
    })
    + ev({ delta: { reasoning: 'think aloud' }, finish_reason: 'stop' })
    + 'data: [DONE]\n\n',
  );
  {
    const flushDelta = deltaOf(events(text).at(-1) ?? {});
    assert.equal(flushDelta.reasoning_content, 'think aloud',
      'finishing reasoning string preserved');
    const summary = (flushDelta.reasoning as Rec)?.summary as Rec[];
    assert.equal(summary[1]?.text, 'p', 'held summary entry reconstructed');
  }

  // (3) Legacy logprobs.tokens[] and delta/message logprobs held.
  text = await streamText(
    ev({ delta: {}, logprobs: { tokens: ['plainlane'], token_logprobs: [-0.1] } })
    + ev({
      delta: {}, logprobs: { tokens: ['value123456'] }, finish_reason: 'stop',
    }) + 'data: [DONE]\n\n',
  );
  assert.ok(!collectLogprobs(text).includes(laneKey),
    'key split legacy logprobs.tokens redacted');
  assert.ok(collectLogprobs(text).includes('[key-redacted]'), collectLogprobs(text));
  text = await streamText(
    `${ev({ delta: {}, logprobs: { tokens: ['hello p'] } })}data: [DONE]\n\n`,
  );
  assert.equal(collectLogprobs(text), 'hello p',
    'held innocent legacy token flushes intact');
  assert.deepEqual(
    (choiceOf(events(text).at(-1) ?? {}).logprobs as Rec)?.tokens, ['p'],
    'legacy flush reconstructs tokens[] bare strings',
  );
  // Legacy and modern spellings are one content channel.
  text = await streamText(
    ev({ delta: {}, logprobs: { tokens: ['plainlane'] } })
    + ev({
      delta: {},
      logprobs: { content: [{ token: 'value123456', logprob: -0.1, bytes: null }] },
      finish_reason: 'stop',
    }) + 'data: [DONE]\n\n',
  );
  assert.ok(!collectLogprobs(text).includes(laneKey),
    'key split legacy tokens->modern content redacted');
  // Delta-nested logprobs.
  text = await streamText(
    ev({ delta: { logprobs: { content: [{ token: 'plainlane', logprob: -0.1 }] } } })
    + ev({
      delta: { logprobs: { content: [{ token: 'value123456', logprob: -0.1 }] } },
      finish_reason: 'stop',
    }) + 'data: [DONE]\n\n',
  );
  assert.ok(!collectLogprobs(text).includes(laneKey),
    'key split delta.logprobs redacted');
  text = await streamText(
    `${ev({ delta: { logprobs: { content: [{ token: 'hello p' }] } } })}data: [DONE]\n\n`,
  );
  {
    const flushChoice = choiceOf(events(text).at(-1) ?? {});
    assert.equal(flushChoice.logprobs, undefined,
      'delta logprobs flush does not move to choice');
    const content = (deltaOf(events(text).at(-1) ?? {}).logprobs as Rec)?.content as Rec[];
    assert.equal(content[0]?.token, 'p', 'delta logprobs flush reconstructs in delta');
  }
  // Message-nested logprobs, legacy spelling.
  text = await streamText(
    ev({ message: { logprobs: { tokens: ['plainlane'] } } })
    + ev({
      message: { logprobs: { tokens: ['value123456'] } }, finish_reason: 'stop',
    }) + 'data: [DONE]\n\n',
  );
  assert.ok(!collectLogprobs(text).includes(laneKey),
    'key split message.logprobs.tokens redacted');
  text = await streamText(
    `${ev({ message: { logprobs: { tokens: ['hello p'] } } })}data: [DONE]\n\n`,
  );
  {
    const flushChoice = choiceOf(events(text).at(-1) ?? {});
    assert.deepEqual(
      ((flushChoice.message as Rec)?.logprobs as Rec)?.tokens, ['p'],
      'message logprobs flush reconstructs in message',
    );
  }
  // Content and refusal logprobs stay isolated channels.
  text = await streamText(
    ev({ delta: { logprobs: { content: [{ token: 'plainlane' }] } } })
    + ev({
      delta: { logprobs: { refusal: [{ token: 'value123456' }] } },
      finish_reason: 'stop',
    }) + 'data: [DONE]\n\n',
  );
  {
    const logprobs = deltaOf(events(text).at(-1) ?? {}).logprobs as Rec;
    assert.equal((logprobs.content as Rec[])[0]?.token, 'plainlane',
      'content logprob preserved beside refusal');
    assert.equal((logprobs.refusal as Rec[])[0]?.token, 'value123456',
      'refusal logprob preserved beside content');
  }
  fp.resetFreeProvidersForTests();
});

// --- core: SSE scrub F2e remaining shapes + non-destructive flush ------------------
await check('core stream scrub F2e: holder/part audio, summary record/field/part, logprobs string/direct/text, unknown-shape preservation, isolation', async () => {
  const laneKey = 'plainlanevalue123456';
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: laneKey };
  const streamText = async (sse: string): Promise<string> => {
    fp.resetFreeProvidersForTests();
    const fetchFn = (async () => new Response(sse, {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })) as typeof fetch;
    const out = await fp.freeProviderChatCompletion(
      { messages: MESSAGES, stream: true }, { env, fetchFn },
    );
    assert.equal(out.kind, 'stream');
    if (out.kind !== 'stream') return '';
    const text = await out.response.text();
    out.settle('success');
    return text;
  };
  type Rec = Record<string, unknown>;
  const ev = (choice: Rec): string => (
    `data: ${JSON.stringify({ choices: [{ index: 0, finish_reason: null, ...choice }] })}\n\n`
  );
  const events = (text: string): Rec[] => text
    .split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => JSON.parse(line.slice('data: '.length)) as Rec);
  const choiceOf = (event: Rec): Rec => (event.choices as Rec[] | undefined)?.[0] ?? {};
  const deltaOf = (event: Rec): Rec => (choiceOf(event).delta as Rec | undefined) ?? {};
  // Concatenate, in wire order, every string stored under one of
  // `keys` (array entries inherit their parent key), mimicking a
  // client collecting that channel across events/shapes.
  const collectKeys = (text: string, keys: string[]): string => {
    let out = '';
    const walk = (value: unknown, parentKey: string): void => {
      if (typeof value === 'string') {
        if (keys.includes(parentKey)) out += value;
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) walk(item, parentKey);
        return;
      }
      if (typeof value === 'object' && value !== null) {
        for (const [k, v] of Object.entries(value as Rec)) walk(v, k);
      }
    };
    for (const event of events(text)) walk(event, '');
    return out;
  };
  const collectAudioData = (text: string): string => collectKeys(
    text, ['data', 'audio', 'output_audio', 'input_audio'],
  );
  const collectTranscript = (text: string): string => collectKeys(text, ['transcript']);
  const collectSummary = (text: string): string => collectKeys(
    text, ['summary', 'summary_text', 'reasoning_summary', 'text'],
  );
  const collectLogprobs = (text: string): string => collectKeys(
    text, ['logprobs', 'token', 'text', 'content', 'refusal', 'tokens'],
  );
  const split = async (
    first: Rec, second: Rec, collect: (text: string) => string, label: string,
  ): Promise<string> => {
    const text = await streamText(
      ev(first) + ev({ ...second, finish_reason: 'stop' }) + 'data: [DONE]\n\n',
    );
    assert.ok(!collect(text).includes(laneKey), `${label}: split key redacted`);
    assert.ok(collect(text).includes('[key-redacted]'), `${label}: ${collect(text)}`);
    return text;
  };

  // (1) Audio: holder output_audio, holder string/array, part
  // typeless data / input_audio / string audio/output_audio.
  await split(
    { delta: { output_audio: { data: 'plainlane' } } },
    { delta: { output_audio: { data: 'value123456' } } },
    collectAudioData, 'holder output_audio record',
  );
  await split(
    { message: { output_audio: { transcript: 'plainlane' } } },
    { delta: { audio: { transcript: 'value123456' } } },
    collectTranscript, 'message output_audio transcript',
  );
  await split(
    { delta: { audio: 'plainlane' } },
    { delta: { audio: ['value123456'] } },
    collectAudioData, 'holder audio string->array',
  );
  await split(
    { delta: { output_audio: [{ data: 'plainlane' }] } },
    { delta: { audio: 'value123456' } },
    collectAudioData, 'holder output_audio array->audio string',
  );
  await split(
    { delta: { content: [{ data: 'plainlane' }] } },
    { delta: { audio: 'value123456' } },
    collectAudioData, 'typeless part data->holder string',
  );
  await split(
    { delta: { content: [{ type: 'input_audio', input_audio: { data: 'plainlane' } }] } },
    { delta: { content: [{ type: 'audio', audio: 'value123456' }] } },
    collectAudioData, 'input_audio part->string audio part',
  );
  await split(
    { delta: { output_audio: 'plainlane' } },
    { delta: { content: [{ type: 'output_audio', output_audio: 'value123456' }] } },
    collectAudioData, 'holder output_audio string->string output_audio part',
  );
  // Flush reconstructs the original part type (encoded in the
  // variant), including typeless parts staying typeless.
  let text = await streamText(
    ev({ delta: { content: [{ type: 'audio_delta', audio: { data: 'hello p' } }] } })
    + 'data: [DONE]\n\n',
  );
  {
    const parts = deltaOf(events(text).at(-1) ?? {}).content as Rec[];
    assert.equal(parts[0]?.type, 'audio_delta', 'original part type preserved on flush');
    assert.equal((parts[0]?.audio as Rec | undefined)?.data, 'p');
  }
  text = await streamText(
    ev({ delta: { content: [{ data: 'hello p' }] } }) + 'data: [DONE]\n\n',
  );
  {
    const parts = deltaOf(events(text).at(-1) ?? {}).content as Rec[];
    assert.equal(parts[0]?.type, undefined, 'typeless part flushes typeless');
    assert.equal(parts[0]?.data, 'p');
  }
  text = await streamText(
    ev({ delta: { content: [{ type: 'custom_audio', audio: 'hello p' }] } })
    + 'data: [DONE]\n\n',
  );
  {
    const parts = deltaOf(events(text).at(-1) ?? {}).content as Rec[];
    assert.equal(parts[0]?.type, 'custom_audio', 'string-audio part type preserved');
    assert.equal(parts[0]?.audio, 'p', 'string audio flushes as a string');
  }
  text = await streamText(`${ev({ delta: { audio: ['hello p'] } })}data: [DONE]\n\n`);
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).audio, ['p'],
    'holder audio array flushes as an array');
  text = await streamText(
    `${ev({ delta: { output_audio: 'hello p' } })}data: [DONE]\n\n`,
  );
  assert.equal(deltaOf(events(text).at(-1) ?? {}).output_audio, 'p',
    'holder output_audio string flushes as a string');

  // (2) Summary: record { text }, entry summary_text field,
  // direct summary_text field, part summary.
  await split(
    { delta: { reasoning: { summary: { text: 'plainlane' } } } },
    { delta: { reasoning_summary: 'value123456' } },
    collectSummary, 'summary record->flat string',
  );
  await split(
    { delta: { reasoning_details: [{ type: 'reasoning.summary', index: 0, summary: [{ summary_text: 'plainlane' }] }] } },
    { delta: { reasoning_details: [{ type: 'reasoning.summary', index: 0, summary: { text: 'value123456' } }] } },
    collectSummary, 'detail entry summary_text->record',
  );
  await split(
    { delta: { summary_text: 'plainlane' } },
    { delta: { reasoning: { summary: 'value123456' } } },
    collectSummary, 'delta summary_text field->reasoning summary',
  );
  await split(
    { delta: { reasoning_details: [{ type: 'reasoning.summary', index: 0, summary_text: 'plainlane' }] } },
    { delta: { reasoning_details: [{ type: 'reasoning.summary', index: 0, summary: 'value123456' }] } },
    collectSummary, 'detail summary_text field->summary',
  );
  await split(
    { delta: { content: [{ type: 'reasoning', summary: 'plainlane' }] } },
    { delta: { reasoning_summary: 'value123456' } },
    collectSummary, 'part summary->flat summary',
  );
  await split(
    { delta: { content: [{ type: 'summary_text', text: 'plainlane' }] } },
    { delta: { summary_text: 'value123456' } },
    collectSummary, 'summary-typed part->summary_text field',
  );
  text = await streamText(
    ev({ delta: { reasoning: { summary: { text: 'hello p' } } } }) + 'data: [DONE]\n\n',
  );
  assert.deepEqual(
    (deltaOf(events(text).at(-1) ?? {}).reasoning as Rec | undefined)?.summary, { text: 'p' },
    'summary record flushes as a record',
  );
  text = await streamText(
    ev({ delta: { reasoning: { summary_text: 'hello p' } } }) + 'data: [DONE]\n\n',
  );
  assert.equal(
    (deltaOf(events(text).at(-1) ?? {}).reasoning as Rec | undefined)?.summary_text, 'p',
    'reasoning summary_text field flushes in place',
  );
  text = await streamText(
    ev({ delta: { content: [{ type: 'reasoning', summary: { text: 'hello p' } }] } })
    + 'data: [DONE]\n\n',
  );
  {
    const parts = deltaOf(events(text).at(-1) ?? {}).content as Rec[];
    assert.equal(parts[0]?.type, 'reasoning', 'summary part type preserved on flush');
    assert.deepEqual(parts[0]?.summary, { text: 'p' }, 'part summary record flushes');
  }
  text = await streamText(
    ev({ delta: { content: [{ type: 'summary_text', text: 'hello p' }] } })
    + 'data: [DONE]\n\n',
  );
  {
    const parts = deltaOf(events(text).at(-1) ?? {}).content as Rec[];
    assert.equal(parts[0]?.type, 'summary_text');
    assert.equal(parts[0]?.text, 'p', 'summary-typed part flushes as a part');
  }

  // (3) Logprobs: plain string, direct token/text objects,
  // { text } entries, string fields.
  await split(
    { delta: {}, logprobs: 'plainlane' },
    { delta: {}, logprobs: 'value123456' },
    collectLogprobs, 'logprobs string',
  );
  await split(
    { delta: { logprobs: { token: 'plainlane', logprob: -0.1 } } },
    { delta: { logprobs: 'value123456' } },
    collectLogprobs, 'direct token object->logprobs string',
  );
  await split(
    { delta: {}, logprobs: { text: 'plainlane' } },
    { delta: {}, logprobs: { content: [{ token: 'value123456' }] } },
    collectLogprobs, 'direct text object->content token',
  );
  await split(
    { delta: {}, logprobs: { content: [{ text: 'plainlane' }] } },
    { delta: {}, logprobs: { tokens: ['value123456'] } },
    collectLogprobs, 'content text entry->legacy tokens',
  );
  await split(
    { delta: {}, logprobs: { content: 'plainlane' } },
    { delta: {}, logprobs: { tokens: [{ text: 'value123456' }] } },
    collectLogprobs, 'string content field->tokens text entry',
  );
  text = await streamText(`${ev({ delta: {}, logprobs: 'hello p' })}data: [DONE]\n\n`);
  assert.equal(choiceOf(events(text).at(-1) ?? {}).logprobs, 'p',
    'logprobs string flushes as a string');
  text = await streamText(
    `${ev({ delta: { logprobs: { text: 'hello p' } } })}data: [DONE]\n\n`,
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).logprobs, { text: 'p' },
    'direct text logprobs flushes as a direct object');

  // (4) appendHeld* never replaces an unknown existing shape.
  const preserved = async (
    first: Rec, finishing: Rec, needle: string, label: string,
  ): Promise<string> => {
    const out = await streamText(
      ev(first) + ev({ ...finishing, finish_reason: 'stop' }) + 'data: [DONE]\n\n',
    );
    const last = JSON.stringify(events(out).at(-1) ?? {});
    assert.ok(last.includes(needle), `${label}: existing value preserved in ${last}`);
    assert.ok(last.includes('"p"') || last.includes('p"') || last.includes('[p]'),
      `${label}: held text present in ${last}`);
    return out;
  };
  await preserved(
    { delta: { reasoning_summary: 'hello p' } },
    { delta: { reasoning_summary: 42 } },
    '42', 'unknown summary shape',
  );
  await preserved(
    { delta: { reasoning_summary: 'hello p' } },
    { delta: { reasoning_summary: { foo: 'keepme' } } },
    'keepme', 'unknown summary record fields',
  );
  await preserved(
    { delta: { reasoning_summary: ['hello p'] } },
    { delta: { reasoning_summary: [42] } },
    '42', 'unknown summary entry',
  );
  await preserved(
    { delta: { content: [{ type: 'audio', audio: { data: 'hello p' } }] } },
    { delta: { content: 42 } },
    '42', 'unknown content shape under part flush',
  );
  await preserved(
    { delta: { content: 'hello p' } },
    { delta: { content: 42 } },
    '42', 'unknown content shape under content flush',
  );
  await preserved(
    { delta: {}, logprobs: { tokens: ['hello p'] } },
    { delta: {}, logprobs: 42 },
    '42', 'unknown logprobs shape',
  );
  await preserved(
    { delta: {}, logprobs: { content: [{ token: 'hello p' }] } },
    { delta: {}, logprobs: { content: 42 } },
    '42', 'unknown logprobs field shape',
  );
  await preserved(
    { delta: { audio: 'hello p' } },
    { delta: { audio: 42 } },
    '42', 'unknown audio holder shape',
  );
  await preserved(
    { delta: { content: 'hello p' } },
    { delta: 'keepme' },
    'keepme', 'unknown delta shape',
  );
  await preserved(
    { delta: { reasoning: { summary: ['first', 'hello p'] } } },
    { delta: { reasoning: 42 } },
    '42', 'unknown reasoning shape',
  );
  await preserved(
    { delta: { tool_calls: [{ index: 0, type: 'function', function: { name: 'f', arguments: 'hello p' } }] } },
    { delta: { tool_calls: 42 } },
    '42', 'unknown tool_calls shape',
  );
  await preserved(
    { delta: { function_call: { name: 'f', arguments: 'hello p' } } },
    { delta: { function_call: 'keepme' } },
    'keepme', 'unknown function_call shape',
  );

  await split(
    { delta: { content: [{ type: 'audio', audio: ['plainlane'] }] } },
    { delta: { content: [{ type: 'output_audio', output_audio: [{ data: 'value123456' }] }] } },
    collectAudioData, 'part audio array->output_audio array',
  );
  await split(
    { delta: {}, logprobs: { refusal: [{ text: 'plainlane' }] } },
    { delta: {}, logprobs: { refusal: 'value123456' } },
    collectLogprobs, 'refusal text entry->refusal string field',
  );
  text = await streamText(
    ev({ delta: { reasoning_details: [{ type: 'reasoning.summary', index: 0, summary: [{ summary_text: 'hello p' }] }] } })
    + 'data: [DONE]\n\n',
  );
  {
    const details = deltaOf(events(text).at(-1) ?? {}).reasoning_details as Rec[];
    assert.deepEqual(details[0]?.summary, [{ summary_text: 'p' }],
      'entry summary_text flushes in entry summary_text shape');
  }
  await preserved(
    { delta: { audio: { transcript: 'hello p' } } },
    { delta: { audio: 'keepdata' } },
    'keepdata', 'audio data string beside held transcript',
  );
  await preserved(
    { message: { logprobs: { tokens: ['hello p'] } } },
    { message: 'keepme' },
    'keepme', 'unknown message shape under logprobs flush',
  );
  await preserved(
    { delta: { reasoning_details: [{ type: 'reasoning.summary', index: 0, summary: 'hello p' }] } },
    { delta: { reasoning_details: 42 } },
    '42', 'unknown reasoning_details shape',
  );
  await preserved(
    { delta: {}, logprobs: { text: 'hello p' } },
    { delta: {}, logprobs: 42 },
    '42', 'unknown logprobs shape under direct text flush',
  );

  // (5) Accepted isolation: detail vs object summary,
  // transcript vs data, content vs transcript. Halves on the
  // two surfaces are neither combined nor lost.
  text = await streamText(
    ev({ delta: { reasoning_details: [{ type: 'reasoning.summary', index: 0, summary: 'plainlane' }] } })
    + ev({ delta: { reasoning_summary: 'value123456' }, finish_reason: 'stop' })
    + 'data: [DONE]\n\n',
  );
  assert.ok(collectSummary(text).includes('plainlane'), 'detail summary half preserved');
  assert.ok(collectSummary(text).includes('value123456'), 'object summary half preserved');
  assert.ok(!collectSummary(text).includes('[key-redacted]'),
    'detail/object summaries stay isolated');
  text = await streamText(
    ev({ delta: { audio: { transcript: 'plainlane' } } })
    + ev({ delta: { audio: { data: 'value123456' } }, finish_reason: 'stop' })
    + 'data: [DONE]\n\n',
  );
  assert.equal(collectTranscript(text), 'plainlane', 'transcript half preserved');
  assert.equal(collectAudioData(text), 'value123456', 'data half preserved');
  text = await streamText(
    ev({ delta: { content: 'plainlane' } })
    + ev({ delta: { audio: { transcript: 'value123456' } }, finish_reason: 'stop' })
    + 'data: [DONE]\n\n',
  );
  assert.ok(collectKeys(text, ['content']).includes('plainlane'),
    'content half preserved');
  assert.equal(collectTranscript(text), 'value123456', 'transcript half preserved');
  fp.resetFreeProvidersForTests();
});

// --- core: SSE scrub F2f choice-level/inner shapes + positional flush --------------
await check('core stream scrub F2f: summary non-string preservation, choice-level fields, positional flush, audio/logprobs/refusal/reasoning inner shapes', async () => {
  const laneKey = 'plainlanevalue123456';
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: laneKey };
  const streamText = async (sse: string): Promise<string> => {
    fp.resetFreeProvidersForTests();
    const fetchFn = (async () => new Response(sse, {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })) as typeof fetch;
    const out = await fp.freeProviderChatCompletion(
      { messages: MESSAGES, stream: true }, { env, fetchFn },
    );
    assert.equal(out.kind, 'stream');
    if (out.kind !== 'stream') return '';
    const text = await out.response.text();
    out.settle('success');
    return text;
  };
  type Rec = Record<string, unknown>;
  const ev = (choice: Rec): string => (
    `data: ${JSON.stringify({ choices: [{ index: 0, finish_reason: null, ...choice }] })}\n\n`
  );
  const rawEv = (event: Rec): string => `data: ${JSON.stringify(event)}\n\n`;
  const events = (text: string): Rec[] => text
    .split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => JSON.parse(line.slice('data: '.length)) as Rec);
  const choiceOf = (event: Rec): Rec => (event.choices as Rec[] | undefined)?.[0] ?? {};
  const deltaOf = (event: Rec): Rec => (choiceOf(event).delta as Rec | undefined) ?? {};
  const collectKeys = (text: string, keys: string[]): string => {
    let out = '';
    const walk = (value: unknown, parentKey: string): void => {
      if (typeof value === 'string') {
        if (keys.includes(parentKey)) out += value;
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) walk(item, parentKey);
        return;
      }
      if (typeof value === 'object' && value !== null) {
        for (const [k, v] of Object.entries(value as Rec)) walk(v, k);
      }
    };
    for (const event of events(text)) walk(event, '');
    return out;
  };
  const collectContent = (text: string): string => collectKeys(
    text, ['content', 'refusal', 'text'],
  );
  const collectReasoning = (text: string): string => collectKeys(
    text, ['reasoning_content', 'reasoning', 'thinking', 'thinking_content', 'text', 'content'],
  );
  const collectAudioData = (text: string): string => collectKeys(
    text, ['data', 'audio', 'output_audio', 'input_audio', 'text', 'content'],
  );
  const collectTranscript = (text: string): string => collectKeys(
    text, ['transcript', 'text', 'content'],
  );
  const collectLogprobs = (text: string): string => collectKeys(
    text, ['logprobs', 'token', 'text', 'content', 'refusal', 'tokens'],
  );
  const split = async (
    first: Rec, second: Rec, collect: (text: string) => string, label: string,
  ): Promise<string> => {
    const text = await streamText(
      ev(first) + ev({ ...second, finish_reason: 'stop' }) + 'data: [DONE]\n\n',
    );
    assert.ok(!collect(text).includes(laneKey), `${label}: split key redacted`);
    assert.ok(collect(text).includes('[key-redacted]'), `${label}: ${collect(text)}`);
    return text;
  };
  const preserved = async (
    first: Rec, finishing: Rec, needle: string, label: string,
  ): Promise<string> => {
    const out = await streamText(
      ev(first) + ev({ ...finishing, finish_reason: 'stop' }) + 'data: [DONE]\n\n',
    );
    const last = JSON.stringify(events(out).at(-1) ?? {});
    assert.ok(last.includes(needle), `${label}: existing value preserved in ${last}`);
    assert.ok(last.includes('"p"'), `${label}: held text present in ${last}`);
    return out;
  };

  // (1) appendHeldSummary never overwrites non-string
  // text/summary_text: the value is wrapped/preserved.
  let text = await preserved(
    { delta: { reasoning_summary: 'hello p' } },
    { delta: { reasoning_summary: [{ text: 42 }] } },
    '42', 'summary entry non-string text',
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).reasoning_summary,
    [{ text: [42, 'p'] }], 'non-string entry text wrapped beside held text');
  await preserved(
    { delta: { reasoning_summary: 'hello p' } },
    { delta: { reasoning_summary: [{ summary_text: 42 }] } },
    '42', 'summary entry non-string summary_text',
  );
  await preserved(
    { delta: { reasoning_summary: 'hello p' } },
    { delta: { reasoning_summary: { text: 42 } } },
    '42', 'summary record non-string text',
  );
  await preserved(
    { delta: { reasoning_summary: 'hello p' } },
    { delta: { reasoning_summary: { summary_text: { keep: 'keepme' } } } },
    'keepme', 'summary record non-string summary_text',
  );
  await preserved(
    { delta: { reasoning_summary: 'hello p' } },
    { delta: { reasoning_summary: [{ text: ['keepme'] }] } },
    'keepme', 'summary entry array text',
  );

  // (2) Choice-level content/refusal/tool_calls/function_call
  // register on the same channels as delta/message.
  await split(
    { content: 'plainlane', delta: {} },
    { delta: { content: 'value123456' } },
    collectContent, 'choice content->delta content',
  );
  await split(
    { delta: { content: 'plainlane' } },
    { content: [{ type: 'text', text: 'value123456' }], delta: {} },
    collectContent, 'delta content->choice content part',
  );
  await split(
    { refusal: 'plainlane', delta: {} },
    { delta: { refusal: 'value123456' } },
    collectContent, 'choice refusal->delta refusal',
  );
  await split(
    { tool_calls: [{ index: 0, type: 'function', function: { name: 'f', arguments: 'plainlane' } }], delta: {} },
    { delta: { tool_calls: [{ index: 0, type: 'function', function: { name: 'f', arguments: 'value123456' } }] } },
    (t) => collectKeys(t, ['arguments']), 'choice tool_calls arguments->delta',
  );
  await split(
    { delta: { tool_calls: [{ index: 0, type: 'function', function: { name: 'plainlane', arguments: '' } }] } },
    { tool_calls: [{ index: 0, type: 'function', function: { name: 'value123456', arguments: '' } }], delta: {} },
    (t) => collectKeys(t, ['name']), 'delta tool name->choice tool_calls name',
  );
  await split(
    { function_call: { name: 'f', arguments: 'plainlane' }, delta: {} },
    { delta: { function_call: { name: 'f', arguments: 'value123456' } } },
    (t) => collectKeys(t, ['arguments']), 'choice function_call arguments->delta',
  );
  await split(
    { function_call: { name: 'plainlane', arguments: '' }, delta: {} },
    { delta: { function_call: { name: 'value123456', arguments: '' } } },
    (t) => collectKeys(t, ['name']), 'choice function_call name->delta',
  );

  // (3) Flush matches a finishing choice by position when it
  // carries no numeric index: no duplicate choice.
  text = await streamText(
    rawEv({ choices: [{ delta: { content: 'hello p' }, finish_reason: null }] })
    + rawEv({ choices: [{ delta: {}, finish_reason: 'stop' }] })
    + 'data: [DONE]\n\n',
  );
  {
    const last = events(text).at(-1) ?? {};
    assert.equal((last.choices as Rec[]).length, 1,
      'index-less finishing choice gains no duplicate');
    assert.equal(deltaOf(last).content, 'p', 'held text flushes into positional choice');
    assert.equal(choiceOf(last).index, undefined, 'positional choice kept as sent');
  }
  text = await streamText(
    rawEv({
      choices: [
        { index: 0, delta: { content: 'hi' }, finish_reason: null },
        { delta: { content: 'hello p' }, finish_reason: null },
      ],
    })
    + rawEv({
      choices: [
        { index: 0, delta: {}, finish_reason: null },
        { delta: {}, finish_reason: 'stop' },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const lastChoices = (events(text).at(-1) ?? {}).choices as Rec[];
    assert.equal(lastChoices.length, 2, 'second positional choice gains no duplicate');
    assert.equal((lastChoices[1]?.delta as Rec | undefined)?.content, 'p',
      'held text flushes into the second positional choice');
  }

  // (4a) Audio record transcript/data in array/record shapes,
  // and part-direct transcript/data arrays/records.
  await split(
    { delta: { audio: { transcript: ['plainlane'] } } },
    { delta: { audio: { transcript: 'value123456' } } },
    collectTranscript, 'audio record transcript array->string',
  );
  await split(
    { delta: { audio: { data: [{ data: 'plainlane' }] } } },
    { delta: { audio: 'value123456' } },
    collectAudioData, 'audio record data array entry->holder string',
  );
  await split(
    { delta: { output_audio: { transcript: { text: 'plainlane' } } } },
    { delta: { content: [{ type: 'audio', transcript: 'value123456' }] } },
    collectTranscript, 'audio record transcript record->part transcript',
  );
  await split(
    { delta: { audio: [{ data: { data: 'plainlane' } }] } },
    { delta: { audio: { data: 'value123456' } } },
    collectAudioData, 'audio array entry data record->record data',
  );
  await split(
    { delta: { content: [{ type: 'audio', audio: { transcript: ['plainlane'] } }] } },
    { delta: { audio: { transcript: 'value123456' } } },
    collectTranscript, 'part nested audio transcript array->holder',
  );
  await split(
    { delta: { content: [{ type: 'audio', transcript: ['plainlane'] }] } },
    { delta: { audio: { transcript: 'value123456' } } },
    collectTranscript, 'part-direct transcript array->holder',
  );
  await split(
    { delta: { content: [{ data: [{ text: 'plainlane' }] }] } },
    { delta: { audio: 'value123456' } },
    collectAudioData, 'part-direct data array entry->holder string',
  );
  await split(
    { delta: { content: [{ type: 'output_audio', transcript: { transcript: 'plainlane' } }] } },
    { delta: { output_audio: { transcript: 'value123456' } } },
    collectTranscript, 'part-direct transcript record->holder',
  );
  text = await streamText(
    `${ev({ delta: { audio: { transcript: ['hello p'] } } })}data: [DONE]\n\n`,
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).audio,
    { transcript: ['p'] }, 'audio record transcript array flushes as an array');
  text = await streamText(
    ev({ delta: { content: [{ type: 'audio', data: ['hello p'] }] } })
    + 'data: [DONE]\n\n',
  );
  {
    const parts = deltaOf(events(text).at(-1) ?? {}).content as Rec[];
    assert.equal(parts[0]?.type, 'audio', 'part-direct array flush keeps part type');
    assert.deepEqual(parts[0]?.data, ['p'], 'part-direct data array flushes as an array');
  }
  text = await streamText(
    `${ev({ delta: { audio: { data: { text: 'hello p' } } } })}data: [DONE]\n\n`,
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).audio,
    { data: { text: 'p' } }, 'audio record data record flushes as a record');

  // (4b) Logprobs record-form content/refusal/tokens fields.
  await split(
    { delta: {}, logprobs: { content: { token: 'plainlane' } } },
    { delta: {}, logprobs: { content: [{ token: 'value123456' }] } },
    collectLogprobs, 'logprobs content record->content array',
  );
  await split(
    { delta: {}, logprobs: { refusal: { text: 'plainlane' } } },
    { delta: {}, logprobs: { refusal: 'value123456' } },
    collectLogprobs, 'logprobs refusal record->refusal string field',
  );
  await split(
    { delta: {}, logprobs: { tokens: { token: 'plainlane' } } },
    { delta: {}, logprobs: { tokens: ['value123456'] } },
    collectLogprobs, 'logprobs tokens record->legacy tokens',
  );
  await split(
    { delta: {}, logprobs: { content: { content: 'plainlane' } } },
    { delta: {}, logprobs: { tokens: [{ text: 'value123456' }] } },
    collectLogprobs, 'logprobs content record-field->tokens text entry',
  );
  text = await streamText(
    `${ev({ delta: {}, logprobs: { content: { token: 'hello p' } } })}data: [DONE]\n\n`,
  );
  assert.deepEqual(choiceOf(events(text).at(-1) ?? {}).logprobs,
    { content: { token: 'p' } }, 'logprobs record-form field flushes as a record');
  text = await preserved(
    { delta: {}, logprobs: { content: { token: 'hello p' } } },
    { delta: {}, logprobs: { content: { token: 42 } } },
    '42', 'logprobs record-form non-string token',
  );
  assert.deepEqual(choiceOf(events(text).at(-1) ?? {}).logprobs,
    { content: { token: [42, 'p'] } },
    'non-string logprobs token wrapped beside held text');

  // (4c) Refusal/reasoning in array/record shapes.
  await split(
    { delta: { refusal: ['plainlane'] } },
    { delta: { refusal: 'value123456' } },
    collectContent, 'refusal array->refusal string',
  );
  await split(
    { message: { refusal: { text: 'plainlane' } } },
    { delta: { content: 'value123456' } },
    collectContent, 'refusal record->content',
  );
  await split(
    { delta: { content: [{ type: 'refusal', refusal: [{ refusal: 'plainlane' }] }] } },
    { delta: { refusal: 'value123456' } },
    collectContent, 'part refusal array entry->delta refusal',
  );
  await split(
    { delta: { reasoning_content: ['plainlane'] } },
    { delta: { reasoning: 'value123456' } },
    collectReasoning, 'reasoning_content array->reasoning string',
  );
  await split(
    { delta: { thinking: { text: 'plainlane' } } },
    { delta: { reasoning_content: [{ reasoning_content: 'value123456' }] } },
    collectReasoning, 'thinking record->reasoning_content array entry',
  );
  await split(
    { delta: { reasoning: [{ content: 'plainlane' }] } },
    { delta: { thinking: 'value123456' } },
    collectReasoning, 'reasoning array entry->thinking string',
  );
  await split(
    { delta: { reasoning: { content: 'plainlane' } } },
    { delta: { reasoning_content: 'value123456' } },
    collectReasoning, 'reasoning record content->reasoning_content',
  );
  await split(
    { delta: { reasoning_details: [{ type: 'reasoning.text', index: 0, text: ['plainlane'] }] } },
    { delta: { reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'value123456' }] } },
    (t) => collectKeys(t, ['text']), 'reasoning detail text array->string',
  );
  text = await streamText(
    `${ev({ delta: { reasoning: { text: 'hello p' } } })}data: [DONE]\n\n`,
  );
  assert.equal(collectReasoning(text), 'hello p',
    'reasoning record text registered exactly once and flushed whole');
  text = await streamText(`${ev({ delta: { refusal: ['hello p'] } })}data: [DONE]\n\n`);
  assert.equal(collectContent(text), 'hello p',
    'refusal array held text flushed whole');

  // Out of scope structural shapes: not held channels, but a
  // whole key in any one event is still deep-scrubbed.
  for (const [label, event] of [
    ['choices record', { choices: { 0: { delta: { content: laneKey } } } }],
    ['delta string', { choices: [{ index: 0, delta: laneKey, finish_reason: 'stop' }] }],
    ['message string', { choices: [{ index: 0, message: laneKey, finish_reason: 'stop' }] }],
    ['log_probs spelling', {
      choices: [{
        index: 0, delta: {}, finish_reason: 'stop',
        log_probs: { content: [{ token: laneKey }] },
      }],
    }],
    ['signature', {
      choices: [{
        index: 0, finish_reason: 'stop',
        delta: { reasoning_details: [{ type: 'reasoning.text', index: 0, signature: laneKey }] },
      }],
    }],
  ] as Array<[string, Rec]>) {
    const out = await streamText(`${rawEv(event)}data: [DONE]\n\n`);
    assert.ok(!out.includes(laneKey), `${label}: whole key deep-scrubbed`);
    assert.ok(out.includes('[key-redacted]'), `${label}: redaction marker present`);
  }
  fp.resetFreeProvidersForTests();
});

// --- core: SSE scrub F2g reasoning-array/nested summary + positional identity -----
await check('core stream scrub F2g: reasoning array/nested summary splits, path flush, positional identity, depth-bound whole-key scrub', async () => {
  const laneKey = 'plainlanevalue123456';
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: laneKey };
  const streamText = async (sse: string): Promise<string> => {
    fp.resetFreeProvidersForTests();
    const fetchFn = (async () => new Response(sse, {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })) as typeof fetch;
    const out = await fp.freeProviderChatCompletion(
      { messages: MESSAGES, stream: true }, { env, fetchFn },
    );
    assert.equal(out.kind, 'stream');
    if (out.kind !== 'stream') return '';
    const text = await out.response.text();
    out.settle('success');
    return text;
  };
  type Rec = Record<string, unknown>;
  const ev = (choice: Rec): string => (
    `data: ${JSON.stringify({ choices: [{ index: 0, finish_reason: null, ...choice }] })}\n\n`
  );
  const rawEv = (event: Rec): string => `data: ${JSON.stringify(event)}\n\n`;
  const events = (text: string): Rec[] => text
    .split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => JSON.parse(line.slice('data: '.length)) as Rec);
  const choiceOf = (event: Rec): Rec => (event.choices as Rec[] | undefined)?.[0] ?? {};
  const deltaOf = (event: Rec): Rec => (choiceOf(event).delta as Rec | undefined) ?? {};
  const collectSummary = (text: string): string => {
    let out = '';
    const keys = ['summary', 'summary_text', 'reasoning_summary', 'text'];
    const walk = (value: unknown, parentKey: string): void => {
      if (typeof value === 'string') {
        if (keys.includes(parentKey)) out += value;
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) walk(item, parentKey);
        return;
      }
      if (typeof value === 'object' && value !== null) {
        for (const [k, v] of Object.entries(value as Rec)) walk(v, k);
      }
    };
    for (const event of events(text)) walk(event, '');
    return out;
  };
  const split = async (first: Rec, second: Rec, label: string): Promise<string> => {
    const text = await streamText(
      ev(first) + ev({ ...second, finish_reason: 'stop' }) + 'data: [DONE]\n\n',
    );
    assert.ok(!collectSummary(text).includes(laneKey), `${label}: split key redacted`);
    assert.ok(collectSummary(text).includes('[key-redacted]'),
      `${label}: ${collectSummary(text)}`);
    return text;
  };
  const preserved = async (
    first: Rec, finishing: Rec, needle: string, label: string,
  ): Promise<string> => {
    const out = await streamText(
      ev(first) + ev({ ...finishing, finish_reason: 'stop' }) + 'data: [DONE]\n\n',
    );
    const last = JSON.stringify(events(out).at(-1) ?? {});
    assert.ok(last.includes(needle), `${label}: existing value preserved in ${last}`);
    assert.ok(last.includes('"p"'), `${label}: held text present in ${last}`);
    return out;
  };

  // (1) Summary keys in reasoning array entries / nested
  // reasoning records hold and redact split keys, combining
  // with the other summary spellings on the one channel.
  await split(
    { delta: { reasoning: [{ summary: 'plainlane' }] } },
    { delta: { reasoning: [{ summary: 'value123456' }] } },
    'reasoning array entry summary->same',
  );
  await split(
    { delta: { reasoning: [{ summary: 'plainlane' }] } },
    { delta: { reasoning_summary: 'value123456' } },
    'reasoning array entry summary->flat reasoning_summary',
  );
  await split(
    { delta: { reasoning: [{ summary_text: [{ text: 'plainlane' }] }] } },
    { delta: { reasoning: [{ summary_text: [{ text: 'value123456' }] }] } },
    'reasoning array entry summary_text entries->same',
  );
  await split(
    { delta: { thinking: [{ summary: 'plainlane' }] } },
    { delta: { thinking: [{ summary_text: 'value123456' }] } },
    'thinking array entry summary->summary_text',
  );
  await split(
    { delta: { reasoning: { reasoning: { summary: 'plainlane' } } } },
    { delta: { reasoning: { reasoning: { summary: 'value123456' } } } },
    'nested reasoning record summary->same',
  );
  await split(
    { delta: { reasoning: { reasoning: { summary_text: [{ text: 'plainlane' }] } } } },
    { delta: { summary_text: 'value123456' } },
    'nested reasoning summary_text entries->flat summary_text',
  );
  await split(
    { delta: { thinking: { summary: 'plainlane' } } },
    { delta: { summary: 'value123456' } },
    'thinking record summary->flat summary',
  );
  await split(
    { delta: { reasoning_content: [{ reasoning_summary: 'plainlane' }] } },
    { delta: { reasoning_summary: 'value123456' } },
    'reasoning_content entry reasoning_summary->flat',
  );
  await split(
    { delta: { reasoning: [{ reasoning: [{ summary: 'plainlane' }] }] } },
    { delta: { reasoning_summary: 'value123456' } },
    'reasoning entry nested reasoning array summary->flat',
  );
  await split(
    { delta: { reasoning: { thinking: [{ summary: 'plainlane' }] } } },
    { delta: { reasoning: [{ summary: 'value123456' }] } },
    'nested thinking array summary->reasoning entry summary',
  );
  await split(
    { message: { reasoning: [{ summary: 'plainlane' }] } },
    { delta: { reasoning: { summary: 'value123456' } } },
    'message reasoning entry summary->delta reasoning summary',
  );
  await split(
    { reasoning: [{ summary: 'plainlane' }], delta: {} },
    { delta: { thinking: [{ summary: 'value123456' }] } },
    'choice reasoning entry summary->delta thinking entry summary',
  );

  // Shape-preserving flush along the reasoning path.
  let text = await streamText(
    `${ev({ delta: { reasoning: [{ summary: 'hello p' }] } })}data: [DONE]\n\n`,
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).reasoning,
    [{ summary: 'p' }], 'reasoning entry summary flushes as an entry');
  text = await streamText(
    ev({ delta: { reasoning: [{}, { summary_text: [{ text: 'hello p' }] }] } })
    + 'data: [DONE]\n\n',
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).reasoning,
    [{}, { summary_text: [{ type: 'summary_text', text: 'p' }] }],
    'second reasoning entry summary_text flushes at its entry index');
  text = await streamText(
    `${ev({ delta: { thinking: [{ summary: 'hello p' }] } })}data: [DONE]\n\n`,
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).thinking,
    [{ summary: 'p' }], 'thinking entry summary flushes as an entry');
  text = await streamText(
    `${ev({ delta: { reasoning: { reasoning: { summary: 'hello p' } } } })}data: [DONE]\n\n`,
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).reasoning,
    { reasoning: { summary: 'p' } }, 'nested reasoning summary flushes nested');
  text = await streamText(
    ev({ delta: { reasoning: { reasoning: [{ summary_text: 'hello p' }] } } })
    + 'data: [DONE]\n\n',
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).reasoning,
    { reasoning: [{ summary_text: 'p' }] },
    'nested reasoning array summary_text flushes as an entry');

  // Non-string values on the flush path are preserved.
  text = await preserved(
    { delta: { reasoning: [{ summary: 'hello p' }] } },
    { delta: { reasoning: [{ summary: 42 }] } },
    '42', 'reasoning entry non-string summary',
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).reasoning,
    [{ summary: [42, { type: 'summary_text', text: 'p' }] }],
    'non-string entry summary wrapped beside held text');
  text = await preserved(
    { delta: { reasoning: [{ summary: 'hello p' }] } },
    { delta: { reasoning: 42 } },
    '42', 'reasoning non-array finishing value',
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).reasoning,
    [42, [{ summary: 'p' }]], 'non-array reasoning preserved beside flush');
  text = await preserved(
    { delta: { reasoning: [{ summary: 'hello p' }] } },
    { delta: { reasoning: [42] } },
    '42', 'reasoning non-record entry',
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).reasoning,
    [[42, { summary: 'p' }]], 'non-record entry preserved beside flush');
  text = await preserved(
    { delta: { reasoning: { reasoning: { summary: 'hello p' } } } },
    { delta: { reasoning: { reasoning: 42 } } },
    '42', 'nested reasoning non-record finishing value',
  );
  assert.deepEqual(deltaOf(events(text).at(-1) ?? {}).reasoning,
    { reasoning: [42, { summary: 'p' }] },
    'non-record nested reasoning preserved beside flush');
  await preserved(
    { delta: { thinking: [{ summary: 'hello p' }] } },
    { delta: { thinking: [{ summary: { text: 42 } }] } },
    '42', 'thinking entry summary record non-string text',
  );

  // (2) Positional identity: held text from an index-less
  // positional choice does not flush into, or combine with, an
  // explicit-index choice at a different position.
  text = await streamText(
    rawEv({
      choices: [
        { index: 7, delta: { content: 'hi' }, finish_reason: null },
        { delta: { content: 'hello p' }, finish_reason: null },
      ],
    })
    + rawEv({ choices: [{ index: 1, delta: {}, finish_reason: 'stop' }] })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(all.length, 3, 'positional held text flushes in its own chunk');
    assert.deepEqual(deltaOf(all[1] ?? {}), {},
      'explicit index-1 choice at position 0 gains no positional held text');
    assert.equal(deltaOf(all[2] ?? {}).content, 'p',
      'positional held text still flushes before [DONE]');
  }
  text = await streamText(
    rawEv({
      choices: [
        { index: 7, delta: { content: 'hi' }, finish_reason: null },
        { delta: { content: 'plainlane' }, finish_reason: null },
      ],
    })
    + rawEv({
      choices: [{ index: 1, delta: { content: 'value123456' }, finish_reason: 'stop' }],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(deltaOf(all[1] ?? {}).content, 'value123456',
      'explicit choice fragment does not combine with positional held fragment');
    assert.equal(deltaOf(all[2] ?? {}).content, 'plainlane',
      'positional fragment flushes separately, not into the explicit choice');
  }
  text = await streamText(
    rawEv({
      choices: [
        { delta: { content: 'plainlane' }, finish_reason: null },
        { index: 0, delta: { content: 'value123456' }, finish_reason: 'stop' },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    const choices = (all[0]?.choices as Rec[] | undefined) ?? [];
    assert.equal((choices[1]?.delta as Rec | undefined)?.content, 'value123456',
      'same-event index-less/explicit choices at different positions stay distinct');
    assert.equal(deltaOf(all[1] ?? {}).content, 'plainlane',
      'index-less fragment flushes separately after the finishing event');
  }
  text = await streamText(
    rawEv({ choices: [{ index: 1, delta: { content: 'hello p' }, finish_reason: null }] })
    + rawEv({
      choices: [
        { delta: {}, finish_reason: null },
        { delta: {}, finish_reason: 'stop' },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(all.length, 3, 'explicit held text flushes in its own chunk');
    const choices = (all[1]?.choices as Rec[] | undefined) ?? [];
    assert.deepEqual(choices.map((c) => c.delta), [{}, {}],
      'index-less finishing choice at a different position gains no held text');
    assert.equal(deltaOf(all[2] ?? {}).content, 'p',
      'explicit held text still flushes before [DONE]');
  }
  // Positive controls: same-position index-less -> explicit,
  // and explicit index moving position, still flush in place.
  text = await streamText(
    rawEv({
      choices: [
        { index: 0, delta: {}, finish_reason: null },
        { delta: { content: 'hello p' }, finish_reason: null },
      ],
    })
    + rawEv({
      choices: [
        { index: 0, delta: {}, finish_reason: null },
        { index: 1, delta: {}, finish_reason: 'stop' },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(all.length, 2, 'same-position explicit finish needs no extra chunk');
    const choices = (all[1]?.choices as Rec[] | undefined) ?? [];
    assert.equal(choices.length, 2, 'no duplicate choice at the same position');
    assert.equal((choices[1]?.delta as Rec | undefined)?.content, 'p',
      'index-less held text flushes into explicit choice at same position');
  }
  text = await streamText(
    rawEv({
      choices: [
        { index: 0, delta: {}, finish_reason: null },
        { index: 1, delta: { content: 'hello p' }, finish_reason: null },
      ],
    })
    + rawEv({ choices: [{ index: 1, delta: {}, finish_reason: 'stop' }] })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(all.length, 2, 'explicit index moving position needs no extra chunk');
    assert.equal(deltaOf(all[1] ?? {}).content, 'p',
      'explicit held text flushes by index wherever the choice sits');
  }

  // (3) Depth-bound out-of-scope shapes are not held channels,
  // but a whole key in any one event is still deep-scrubbed.
  for (const [label, choice] of [
    ['audio transcript record text array',
      { delta: { audio: { transcript: { text: [laneKey] } } } }],
    ['audio transcript nested array',
      { delta: { audio: { transcript: [[laneKey]] } } }],
    ['logprobs content record token array',
      { delta: {}, logprobs: { content: { token: [laneKey] } } }],
    ['summary record text array', { delta: { summary: { text: [laneKey] } } }],
    ['content record text array', { delta: { content: { text: [laneKey] } } }],
    ['tool_calls record',
      { delta: { tool_calls: { function: { name: 'f', arguments: laneKey } } } }],
    ['function_call array',
      { delta: { function_call: [{ name: 'f', arguments: laneKey }] } }],
    ['function arguments array', {
      delta: {
        tool_calls: [{ index: 0, function: { name: 'f', arguments: [laneKey] } }],
      },
    }],
    ['function arguments record', {
      delta: {
        tool_calls: [{
          index: 0, function: { name: 'f', arguments: { arguments: laneKey } },
        }],
      },
    }],
    ['reasoning summary deeper nested',
      { delta: { reasoning: { reasoning: { reasoning: { summary: laneKey } } } } }],
    ['reasoning summary nested array',
      { delta: { reasoning: [[{ summary: laneKey }]] } }],
  ] as Array<[string, Rec]>) {
    const out = await streamText(
      `${ev({ ...choice, finish_reason: 'stop' })}data: [DONE]\n\n`,
    );
    assert.ok(!out.includes(laneKey), `${label}: whole key deep-scrubbed`);
    assert.ok(out.includes('[key-redacted]'), `${label}: redaction marker present`);
  }
  fp.resetFreeProvidersForTests();
});

// --- core: SSE scrub F2h two-pass held choice matching ---------------------------
// Exact identity (explicit-explicit by index, index-less-index-less
// by position) wins over the positional fallback (mixed explicitness
// at the same position) wherever held text combines or flushes: the
// fallback is used only when no exact match exists.
await check('core stream scrub F2h: two-pass held choice matching (P1 combine ambiguous, P2 flush ambiguous, positives)', async () => {
  const laneKey = 'plainlanevalue123456';
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: laneKey };
  const streamText = async (sse: string): Promise<string> => {
    fp.resetFreeProvidersForTests();
    const fetchFn = (async () => new Response(sse, {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })) as typeof fetch;
    const out = await fp.freeProviderChatCompletion(
      { messages: MESSAGES, stream: true }, { env, fetchFn },
    );
    assert.equal(out.kind, 'stream');
    if (out.kind !== 'stream') return '';
    const text = await out.response.text();
    out.settle('success');
    return text;
  };
  type Rec = Record<string, unknown>;
  const rawEv = (event: Rec): string => `data: ${JSON.stringify(event)}\n\n`;
  const events = (text: string): Rec[] => text
    .split('\n')
    .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map((line) => JSON.parse(line.slice('data: '.length)) as Rec);
  const choicesOf = (event: Rec): Rec[] => (event.choices as Rec[] | undefined) ?? [];
  const contentAt = (event: Rec, at: number): unknown => (
    (choicesOf(event)[at]?.delta as Rec | undefined)?.content
  );

  // P1 combine ambiguous: two held fragments on the content
  // channel — an index-less positional one at position 1 (held
  // first) and an explicit index-1 one at position 0. The next
  // fragment arrives on explicit index 1 at position 1, so it
  // matches the positional held fragment by fallback and the
  // explicit held fragment exactly; exact must win, so the split
  // key redacts and the positional fragment flushes separately
  // instead of being stolen (or appended) by the explicit choice.
  let text = await streamText(
    rawEv({
      choices: [
        { index: 7, delta: { content: 'hi' }, finish_reason: null },
        { delta: { content: 'hello p' }, finish_reason: null },
      ],
    })
    + rawEv({
      choices: [{ index: 1, delta: { content: 'plainlane' }, finish_reason: null }],
    })
    + rawEv({
      choices: [
        { index: 0, delta: {}, finish_reason: null },
        { index: 1, delta: { content: 'value123456' }, finish_reason: 'stop' },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(contentAt(all[2] ?? {}, 1), '[key-redacted]',
      'P1: exact explicit held fragment combines, split key redacted');
    assert.equal(all.length, 4,
      'P1: positional held fragment flushes in its own chunk');
    assert.equal(contentAt(all[3] ?? {}, 0), 'p',
      'P1: positional held fragment not appended to the explicit choice');
    assert.ok(!text.includes(laneKey), 'P1: lane key never reassembles');
  }
  // P1 same-event variant: the fallback entry precedes the exact
  // entry in one event; the held fragment is reserved for the
  // exact entry instead of combining with the fallback entry.
  text = await streamText(
    rawEv({
      choices: [{ index: 1, delta: { content: 'plainlane' }, finish_reason: null }],
    })
    + rawEv({
      choices: [
        { delta: { content: 'value123456' }, finish_reason: 'stop' },
        { index: 1, delta: { content: 'value123456' }, finish_reason: 'stop' },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(all.length, 2, 'P1 same-event: no extra chunk');
    assert.equal(contentAt(all[1] ?? {}, 0), 'value123456',
      'P1 same-event: fallback entry gains no held fragment');
    assert.equal(contentAt(all[1] ?? {}, 1), '[key-redacted]',
      'P1 same-event: exact entry combines the held fragment');
  }

  // P2 flush ambiguous: explicit index-1 held text at position 0,
  // finishing event carries an index-less choice at position 0
  // (fallback) and explicit index 1 at position 1 (exact); the
  // held text flushes into the exact choice.
  text = await streamText(
    rawEv({
      choices: [{ index: 1, delta: { content: 'hello p' }, finish_reason: null }],
    })
    + rawEv({
      choices: [
        { delta: {}, finish_reason: 'stop' },
        { index: 1, delta: {}, finish_reason: 'stop' },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(all.length, 2, 'P2: exact flush needs no extra chunk');
    assert.equal(contentAt(all[1] ?? {}, 0), undefined,
      'P2: index-less fallback choice gains no held text');
    assert.equal(contentAt(all[1] ?? {}, 1), 'p',
      'P2: held text flushes into the exact explicit choice');
  }
  // P2 gate variant: the exact choice is present but not
  // finishing while the fallback choice finishes — the held text
  // waits (synthesised flush before [DONE]) instead of flushing
  // into either the fallback choice or prematurely into the
  // non-finishing exact choice.
  text = await streamText(
    rawEv({
      choices: [{ index: 1, delta: { content: 'hello p' }, finish_reason: null }],
    })
    + rawEv({
      choices: [
        { delta: {}, finish_reason: 'stop' },
        { index: 1, delta: {}, finish_reason: null },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(all.length, 3, 'P2 gate: held text flushes in its own chunk');
    assert.equal(contentAt(all[1] ?? {}, 0), undefined,
      'P2 gate: finishing fallback choice gains no held text');
    assert.equal(contentAt(all[1] ?? {}, 1), undefined,
      'P2 gate: non-finishing exact choice gains no premature held text');
    assert.equal(contentAt(all[2] ?? {}, 0), 'p',
      'P2 gate: held text still flushes before [DONE]');
  }
  // P2 cross-held variant: an index-less positional held fragment
  // and an explicit held fragment both could flush into the
  // finishing explicit choice (fallback vs exact); only the
  // exact one does, the positional one flushes separately.
  text = await streamText(
    rawEv({
      choices: [
        { index: 7, delta: { content: 'hi' }, finish_reason: null },
        { delta: { content: 'hello p' }, finish_reason: null },
      ],
    })
    + rawEv({
      choices: [{ index: 1, delta: { content: 'hello pl' }, finish_reason: null }],
    })
    + rawEv({
      choices: [
        { index: 0, delta: {}, finish_reason: null },
        { index: 1, delta: {}, finish_reason: 'stop' },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(contentAt(all[2] ?? {}, 1), 'pl',
      'P2 cross-held: only the exact held fragment flushes in place');
    assert.equal(all.length, 4,
      'P2 cross-held: positional held fragment flushes separately');
    assert.equal(contentAt(all[3] ?? {}, 0), 'p',
      'P2 cross-held: positional fragment preserved');
  }

  // Positives: with no exact match the positional fallback still
  // combines and flushes (spelling change at the same position),
  // in both directions, and index-less-index-less exact identity
  // still wins over a same-numbered explicit choice elsewhere.
  text = await streamText(
    rawEv({
      choices: [
        { index: 7, delta: { content: 'hi' }, finish_reason: null },
        { delta: { content: 'plainlane' }, finish_reason: null },
      ],
    })
    + rawEv({
      choices: [
        { index: 0, delta: {}, finish_reason: null },
        { index: 1, delta: { content: 'value123456' }, finish_reason: 'stop' },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(all.length, 2, 'positive: fallback combine needs no extra chunk');
    assert.equal(contentAt(all[1] ?? {}, 1), '[key-redacted]',
      'positive: index-less held combines into explicit same-position fragment');
  }
  text = await streamText(
    rawEv({
      choices: [{ index: 1, delta: { content: 'plainlane' }, finish_reason: null }],
    })
    + rawEv({
      choices: [{ delta: { content: 'value123456' }, finish_reason: 'stop' }],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(contentAt(all[1] ?? {}, 0), '[key-redacted]',
      'positive: explicit held combines into index-less same-position fragment');
  }
  text = await streamText(
    rawEv({
      choices: [
        { index: 7, delta: { content: 'hi' }, finish_reason: null },
        { delta: { content: 'hello p' }, finish_reason: null },
      ],
    })
    + rawEv({
      choices: [
        { index: 0, delta: {}, finish_reason: null },
        { index: 1, delta: {}, finish_reason: 'stop' },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(all.length, 2, 'positive: fallback flush needs no extra chunk');
    assert.equal(contentAt(all[1] ?? {}, 1), 'p',
      'positive: index-less held flushes into explicit same-position choice');
  }
  text = await streamText(
    rawEv({
      choices: [
        { index: 7, delta: { content: 'hi' }, finish_reason: null },
        { delta: { content: 'hello p' }, finish_reason: null },
      ],
    })
    + rawEv({
      choices: [
        { index: 1, delta: {}, finish_reason: 'stop' },
        { delta: {}, finish_reason: 'stop' },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(contentAt(all[1] ?? {}, 0), undefined,
      'positive: explicit index-1 at another position gains no positional held text');
    assert.equal(contentAt(all[1] ?? {}, 1), 'p',
      'positive: index-less held flushes into index-less same-position choice');
  }
  // Positive: an exact-identity entry on a DIFFERENT channel does
  // not block the fallback — held content still flushes into the
  // finishing explicit choice carrying a reasoning fragment, and
  // still combines with a fallback content fragment when the
  // exact entry is reasoning.
  text = await streamText(
    rawEv({
      choices: [
        { index: 7, delta: { content: 'hi' }, finish_reason: null },
        { delta: { content: 'hello p' }, finish_reason: null },
      ],
    })
    + rawEv({
      choices: [
        { index: 0, delta: {}, finish_reason: null },
        {
          index: 1, delta: { reasoning_content: 'think' }, finish_reason: 'stop',
        },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(all.length, 2,
      'positive: different-channel exact entry does not block fallback flush');
    assert.equal(contentAt(all[1] ?? {}, 1), 'p',
      'positive: held content flushes beside the reasoning fragment');
  }
  text = await streamText(
    rawEv({
      choices: [{ index: 1, delta: { content: 'plainlane' }, finish_reason: null }],
    })
    + rawEv({
      choices: [
        { delta: { content: 'value123456' }, finish_reason: 'stop' },
        { index: 1, delta: { reasoning_content: 'think' }, finish_reason: 'stop' },
      ],
    })
    + 'data: [DONE]\n\n',
  );
  {
    const all = events(text);
    assert.equal(contentAt(all[1] ?? {}, 0), '[key-redacted]',
      'positive: different-channel exact entry does not block fallback combine');
  }
  fp.resetFreeProvidersForTests();
});

// --- body-limit seam ----------------------------------------------------------------
await check('body seam: byte caps fit scoped parser; >2MB validator-legal body parses', async () => {
  assert.ok(
    route.FREE_CHAT_MESSAGES_MAX_BYTES + route.FREE_CHAT_TOOLS_MAX_BYTES + 65_536
      < route.FREE_CHAT_MAX_BODY_BYTES,
    'validator caps + overhead fit the scoped parser limit',
  );
  assert.ok(route.FREE_CHAT_MAX_BODY_BYTES > 2 * 1024 * 1024,
    'scoped limit exceeds the 2MB global parser that caused the seam');
  // Byte-accurate caps: 700k Bengali chars = 2.1MB UTF-8 > 1.8MB cap.
  const bengali = route.validateFreeChatRequest({
    messages: [{ role: 'user', content: 'ব'.repeat(700_000) }],
  });
  assert.equal(bengali.ok, false);
  if (!bengali.ok) {
    assert.equal(bengali.status, 413);
    assert.equal(bengali.param, 'messages');
  }
  // Validator-legal yet over the old 2MB global parser: messages
  // 1.75MB + tools ~485KB, each under its own byte cap.
  const largeLegal = {
    model: 'free:auto',
    messages: [{ role: 'user', content: 'x'.repeat(1_750_000) }],
    tools: Array.from({ length: 60 }, (_v, i) => ({
      type: 'function',
      function: {
        name: `tool_${String(i)}`,
        description: 'd'.repeat(8000),
        parameters: { type: 'object', properties: {} },
      },
    })),
  };
  assert.equal(route.validateFreeChatRequest(largeLegal).ok, true);
  const largeLegalBytes = Buffer.byteLength(JSON.stringify(largeLegal));
  assert.ok(largeLegalBytes > 2 * 1024 * 1024,
    `validator-legal body is ${String(largeLegalBytes)} bytes, over the old global limit`);
  assert.ok(largeLegalBytes < route.FREE_CHAT_MAX_BODY_BYTES);

  const express = (await import('express')).default;
  const app = express();
  app.post(
    '/api/free/chat/completions',
    express.json({ limit: route.FREE_CHAT_MAX_BODY_BYTES }),
    (req, res) => { res.json({ ok: true, chars: String(req.body.messages[0].content).length }); },
  );
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => { server.once('listening', resolve); });
    const address = server.address() as { port: number };
    const url = `http://127.0.0.1:${String(address.port)}/api/free/chat/completions`;
    let response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(largeLegal),
    });
    assert.equal(response.status, 200, 'scoped parser carries validator-legal >2MB bodies');
    await response.text();
    const overCap = {
      messages: [{ role: 'user', content: 'z'.repeat(route.FREE_CHAT_MAX_BODY_BYTES) }],
    };
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(overCap),
    });
    assert.equal(response.status, 413, 'scoped parser still bounds body size');
    await response.text();
  } finally {
    server.close();
  }
});

console.log(`\n${String(passed)} checks passed, ${String(failures.length)} failed`);
if (failures.length > 0) {
  for (const failure of failures) console.error(`failed: ${failure.name}`);
  process.exitCode = 1;
}
