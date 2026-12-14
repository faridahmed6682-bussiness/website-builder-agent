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
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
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
});

// --- lane order ---------------------------------------------------------------
await check('lane order: registry priority, free:<lane> first, bad model 400', () => {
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
  assert.deepEqual(
    fp.freeChatCompletionLaneOrder('free:agnes', env).map((p) => p.id),
    ['agnes', 'zai', 'freeai', 'sambanova'],
  );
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
  calls: {
    completions: number;
    admissions: Array<Record<string, unknown>>;
    releases: number;
    ownerStarts: number;
    ownerEnds: number;
  };
}
function makeRoute(overrides: Partial<FreeChatRouteDeps> = {}): RouteHarness {
  const calls: RouteHarness['calls'] = {
    completions: 0, admissions: [], releases: 0, ownerStarts: 0, ownerEnds: 0,
  };
  let handler: RouteHarness['handler'] | null = null;
  const app = {
    post: (pathArg: string, fn: RouteHarness['handler']) => {
      assert.equal(pathArg, '/api/free/chat/completions');
      handler = fn;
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
    chatCompletion: async () => {
      calls.completions += 1;
      return {
        kind: 'json' as const,
        body: { id: 'chatcmpl-1', choices: [{ message: { content: 'ok' } }] },
        providerId: 'zai', providerLabel: 'Z.ai GLM', model: 'glm-4.7-flash', usageTokens: 5,
      };
    },
    ...overrides,
  };
  route.registerFreeChatRoute(app as never, deps);
  assert.ok(handler);
  return { handler: handler as RouteHarness['handler'], calls };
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

console.log(`\n${String(passed)} checks passed`);
