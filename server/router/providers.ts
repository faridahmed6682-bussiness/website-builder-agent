// Embedded router — provider adapters.
//
// All three providers expose an OpenAI-compatible /v1/chat/completions
// endpoint, so the router is one thin fetch per provider. The Gemini
// endpoint is Google's own OpenAI-compatible surface
// (generativelanguage.googleapis.com/v1beta/openai/) — it supports tools,
// streaming and reasoning_effort natively, and translates reasoning_effort
// to the Gemini thinking config server-side.
//
// reasoning_effort mapping: the OpenAI-compatible endpoints accept
// 'low'/'high' but not 'xhigh' (xhigh is a FreeLLMAPI translation of the
// Gemini thinking_level). The embedded router maps xhigh -> high and says so
// in the README; the external FreeLLMAPI path keeps the full xhigh
// translation. 'high' is the default knee — the loss from xhigh is small and
// only affects the hardest plans.
import type { RouterProvider } from './keys.ts';

export interface RouterChatRequest {
  model: string;
  /**
   * R2-P2-S03-M1: the caller's full failover chain, in order. When
   * present, embedded failover stays INSIDE this chain (auto: entries
   * resolved, unkeyed/excluded/non-generative entries dropped) instead
   * of re-deriving a quality-ordered chain from the classified task —
   * a cheap-only sub-call (planner/casual/vision) must never fail over
   * to Hydrogen. Absent for the /v1 mount, which keeps today's
   * derivation. `model` stays the chain head for existing callers.
   */
  chain?: string[];
  // OpenAI-compatible chat payloads — the router only JSON-serialises them
  // (and narrows message records where it needs to), so `unknown` is the
  // honest type; callers pass their own concrete message/tool shapes.
  messages: unknown[];
  tools?: unknown[];
  tool_choice?: unknown;
  stream?: boolean;
  max_tokens?: number;
  reasoning_effort?: string;
  /**
   * Parallel multi-agent build (2026-11-29): try this router key FIRST
   * whenever a model of its provider is attempted. The pin only sets the
   * first key tried — a 429 / failure still rotates to the next key on the
   * same model through the existing failover below, and a key of another
   * provider is simply ignored for that model. Never a key value, only the
   * key id.
   */
  pinKeyId?: string;
  /**
   * Key-pin follow-up (failover, 2026-12-01): pin by the assigned key's
   * SHA-256 fingerprint (`keyFingerprint` in server/agent/keyState.ts)
   * instead of — or in addition to — its pool id. Pool ids are NOT a
   * shared identity: the router calls an env key `gemini-env-1` while
   * the orchestrator calls the SAME value `env-gemini-1`, so a pin by
   * id can never match across the two pools, and env ids are positional
   * (they shift when the env list changes). The fingerprint is the
   * store's own key identity (provider + SHA-256 of the value) — stable
   * across pools, restarts and list order. Never a key value, only the
   * hex fingerprint. The router tries the fingerprinted key first for
   * models of its provider, then the rest in normal order (deduped) —
   * a 429 on the pinned key still rotates, exactly like pinKeyId.
   */
  pinKeyFingerprint?: string;
  /**
   * Phase 6: the lease holder this request runs under (a parallel
   * coder's run id, e.g. `parallel-build:<sessionId>`). Keys leased to
   * this holder stay selectable for this request — they are the caller's
   * own reservation; keys leased to anyone else are dropped by
   * listRouterKeys. Absent for ordinary (non-parallel) requests, for
   * which any leased key reads as reserved.
   */
  leaseHolder?: string;
  excludeKeyFingerprints?: string[];
  /**
   * R1 M2: the calling pairing's owner key (pairing id, or 'legacy').
   * When threaded, listRouterKeys selects only the caller's own keys
   * (+ shared env keys) — a second pairing's turns can no longer burn
   * the owner's dashboard/secrets keys or park them with 429s. Absent
   * for callers with no pairing identity (the /v1 HTTP mount, which
   * instead passes `unfiltered: true` below — its shared ROUTER_API_KEY
   * auth has no pairing dimension, so the mount reads the whole
   * server-side pool by design, see apiOrchestrator's turnOwnerKey
   * note). Per-account Firestore pool keys are still out of reach for
   * the mount: they are only loaded when a googleSub is threaded, and
   * the mount has no Google identity.
   */
  ownerKey?: string;
  /**
   * Google sign-in (2026-12-06): the acting account's Firebase Auth `uid`.
   * When threaded, listRouterKeys also selects the caller's own
   * Firestore pool keys; health state is namespaced by it. Absent for
   * callers with no Google identity (the /v1 HTTP mount — it reads the
   * server-side pool via `unfiltered: true` instead, and per-account
   * Firestore pool keys stay invisible there until a caller with a
   * Google identity uses the in-process path).
   */
  googleSub?: string | null;
  /**
   * M1 (slice 23): read the whole server-side key pool (env +
   * dashboard + secrets) instead of the env-only unscoped default.
   * Reserved for server-trusted callers that hold no pairing identity
   * — the /v1 HTTP mount, authenticated by the shared ROUTER_API_KEY.
   * A mount on a deploy whose keys live only in the Keys tab / secrets
   * pool used to answer NO_PROVIDER_KEYS while the in-process path
   * worked fine. Per-account Firestore pool keys are NOT included:
   * they load only when a googleSub is threaded, which the mount has
   * none of. In-process callers must NOT set this — they thread their
   * ownerKey / googleSub instead (R3 L1 fail-closed scoping).
   */
  unfiltered?: boolean;
  /**
   * ERR-L2: the caller's abort signal (chatOnce's timeout, or a Stop).
   * callProvider combines it with the per-call timeout bound, so an
   * abort cancels the in-flight provider fetch instead of leaving the
   * router call running after the caller gave up. Absent for the /v1
   * HTTP mount (an HTTP client disconnect aborts the response, not the
   * provider call — same as before).
   */
  signal?: AbortSignal;
  /**
   * Optional per-attempt HTTP timeout bound (ms) when multiple keys or
   * fallback models remain in the failover chain — prevents one hung
   * upstream request from consuming the caller's entire budget.
   */
  perAttemptTimeoutMs?: number;
}

const PROVIDER_ENDPOINTS: Record<RouterProvider, string> = {
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  groq: 'https://api.groq.com/openai/v1/chat/completions',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
};

/** Strip a provider prefix for providers that want the bare model id. */
export function bareModelId(provider: RouterProvider, model: string): string {
  if (provider === 'gemini') {
    return model.replace(/^google\//, '').replace(/^gemini\//, '');
  }
  return model;
}

function mapReasoningEffort(effort: string | undefined): string | undefined {
  if (!effort) return undefined;
  if (effort === 'xhigh') return 'high'; // OpenAI-compat endpoints cap at 'high'
  return effort;
}

/** L2 (slice 23): the request body could not be JSON-serialised
 * (circular `messages`/`tools`, or a `BigInt`). This is a client bug,
 * not a provider failure — the router must fail fast with a 400
 * instead of parking every key in the chain for 60 s. Carries the
 * `INVALID_REQUEST_BODY` code so the /v1 mount can answer 400. */
export class NonSerializableRequestBodyError extends Error {
  readonly code = 'INVALID_REQUEST_BODY';
  constructor() {
    super('Request body is not JSON-serializable (circular structure or BigInt in messages/tools).');
    this.name = 'NonSerializableRequestBodyError';
  }
}

export async function callProvider(
  provider: RouterProvider,
  model: string,
  req: RouterChatRequest,
  apiKey: string,
  timeoutMs = 120000,
): Promise<Response> {
  const endpoint = PROVIDER_ENDPOINTS[provider];
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://localhost/';
    headers['X-Title'] = 'Website Builder Agent';
  }
  const body: Record<string, unknown> = {
    model: bareModelId(provider, model),
    messages: req.messages,
    stream: Boolean(req.stream),
  };
  // STEP 15 (b): ask for usage on streams — Gemini, Groq and OpenRouter
  // all honour stream_options.include_usage on their OpenAI-compatible
  // endpoints (Gemini: final chunk carries the usage object). Without this
  // the router can only record (0, 0) for every streamed reply.
  if (req.stream) body.stream_options = { include_usage: true };
  if (req.max_tokens) body.max_tokens = req.max_tokens;
  const effort = mapReasoningEffort(req.reasoning_effort);
  if (effort) body.reasoning_effort = effort;
  if (req.tools?.length) {
    body.tools = req.tools;
    body.tool_choice = req.tool_choice || 'auto';
  }
  // L2 (slice 23): JSON.stringify throws synchronously on a circular
  // body — without this guard the throw lands in the router's key-loop
  // catch, which records a model + key failure for EVERY key and parks
  // the whole chain. Throw the typed error instead; the router fails
  // fast without touching any key's health state.
  let bodyJson: string;
  try {
    bodyJson = JSON.stringify(body);
  } catch {
    throw new NonSerializableRequestBodyError();
  }
  // C03-M3: for streams timeoutMs bounds the header wait only — a
  // healthy long stream must not die at the per-attempt bound. The
  // caller's own signal still bounds the whole stream.
  if (req.stream) {
    const headerAbort = new AbortController();
    const timer = setTimeout(() => headerAbort.abort(new DOMException('The operation timed out.', 'TimeoutError')), timeoutMs);
    timer.unref?.();
    try {
      return await fetch(endpoint, {
        method: 'POST',
        redirect: 'error', // Audit5: credentialed stream leg, like the non-stream leg below
        headers,
        body: bodyJson,
        signal: req.signal ? AbortSignal.any([req.signal, headerAbort.signal]) : headerAbort.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
  return fetch(endpoint, {
    method: 'POST',
    redirect: 'error', // Pass3 C17-L4: credentialed provider leg
    headers,
    body: bodyJson,
    signal: req.signal
      ? AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs),
  });
}
