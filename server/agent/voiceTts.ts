// Voice TTS — POST /api/voice/speak (Slice 1 of voice calling).
//
// The agent's text reply is spoken back with free Gemini TTS. Keys come
// from the modelChain Gemini pool (env lists + dashboard pool + synced
// secrets pool) and are accounted in keyState exactly like the Groq
// Whisper path in server.ts: on 401 the key is parked via
// recordKeyFailure, on 429 the next key is tried. Keys NEVER leave the
// server — the client only ever receives audio bytes.
//
//   POST /api/voice/speak  { text, voice?, conversationId?, userText? }
//     -> { audio, mimeType, sampleRateHz, voice, format: 'pcm16' }
//     (model names never reach the client — Pass2 B08-L8)
//
// `audio` is base64 PCM16 mono (24 kHz) the client plays through one
// shared AudioContext (src/components/voiceTtsPlayer.ts).
//
// Voice turns are recorded in per-chat memory through the same
// recordChatTurn path the orchestrator uses: when the client passes the
// turn's conversationId + userText, the turn is recorded best-effort.
// No tools/files are passed, so no work entry is duplicated — only a due
// summary refresh may run (guarded inside recordChatTurn).
import type { Request, Response } from 'express';
import { resolvePairingId } from '../auth.ts';
import { listProviderKeyDescriptors, parseRetryAfter, type ProviderKeyDescriptor } from './modelChain.ts';
import { isKeyUsable, recordKeyFailure, recordKeySuccess, disableKey, INVALID_KEY_MESSAGE, leaseKey, releaseKey, reserveDailyUse, refundDailyUse, setProjectId, setKeyGroup } from './keyState.ts';
import { recordChatTurn } from './perChatMemory.ts';
import { bindVoiceConversationIdAsync } from './voiceLive.ts';
import { recordVoiceUsageRow } from './usage.ts';
import { ownerKeyForPairing } from './sessionOwnership.ts';
import { scrubKeyMaterial } from './keyScrub.ts';
import { getGoogleIdentity, isGoogleIdentityReadError } from './googleSignIn.ts';
import { isKeyPoolReadFailed } from './userKeyPools.ts';
import { readCappedBodyText } from './cappedBody.ts';

/** Free-tier Gemini TTS models — flash first, flash-lite as the fallback.
 * C4 (2026-12-02): the 2.5 preview TTS models shut down 18 Dec 2026 —
 * both are retired, so the 3.8 GA models are the only ones configured.
 * User's AI Studio rate-limits table (his account, no billing,
 * 2026-12-03): BOTH models are 3 RPM / 10K TPM / 10 RPD. */
export const TTS_PRIMARY_MODEL = 'gemini-3.8-flash-tts';
export const TTS_FALLBACK_MODEL = 'gemini-3.8-flash-lite-tts';
export const TTS_MODELS: readonly string[] = [TTS_PRIMARY_MODEL, TTS_FALLBACK_MODEL];

/** Prebuilt Gemini voices the client may request (default: Kore).
 * All 30 prebuilt voices (Google TTS docs, verified 2026-12-02) — the
 * allowlist previously missed Zephyr, Orus and Achernar (C4/L88). */
export const TTS_DEFAULT_VOICE = 'Kore';
export const TTS_VOICES: ReadonlySet<string> = new Set([
  'Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Callirrhoe',
  'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina',
  'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Alnilam', 'Schedar',
  'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix',
  'Sadachbia', 'Sadaltager', 'Sulafat', 'Zephyr', 'Orus', 'Achernar',
]);

export const MAX_TTS_CHARS = 5000;
/** RAM S12 (R10 §5.1): cap on the provider response body, read
 * streaming via cappedBody instead of the old unbounded res.json().
 * The 5000-char chunk pin stays (quota contract — do not shrink);
 * this bounds the ANSWER: 24 kHz PCM16 is 64,000 base64 chars per
 * second of speech, so the per-char allowance below admits roughly
 * a fifth of a second of speech per input character (5 chars/s —
 * S12-F2 doubled the original 6,500/char so digit/number expansion,
 * heavy punctuation pauses, or a very slow expressive read cannot
 * false-positive a legitimate mid-length reply into a non-retryable
 * failure) with a 1 MB floor for short replies and a 32 MB hard
 * ceiling (unchanged; it binds from ~2,600 chars up). A body past the
 * cap is cut off mid-stream and fails honestly as non-retryable —
 * every key/model would return the same oversize audio, so the
 * failover loop must not burn the pool re-asking. */
export const TTS_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
export function ttsResponseCapBytes(textChars: number): number {
  return Math.max(1024 * 1024, Math.min(TTS_MAX_RESPONSE_BYTES, textChars * 13_000));
}
const TTS_TIMEOUT_MS = 60000;
/** Audit A20 M76: overall failover deadline across the whole models ×
 * keys loop — without it, several stalled 60 s attempts stack up to
 * minutes of silence before the 502. */
export const TTS_OVERALL_TIMEOUT_MS = 30_000;
/** R2-P3-S18-L2: never START an attempt with less than this much of
 * the overall budget left — a near-zero-budget attempt is aborted by
 * the deadline signal almost immediately, and that self-inflicted
 * abort used to be recorded as a provider/key failure, parking a
 * healthy key for 60 s. (Scaled down for small test deadlines in
 * speakText so a 300 ms overall budget can still attempt.) */
export const TTS_MIN_ATTEMPT_BUDGET_MS = 2_000;
/** Audit A20 M75: a TTS attempt leases its key for 2 min (covers the
 * 60 s per-attempt timeout) and releases it right after — TTS used to
 * ignore leasing entirely, so a TTS burst could 429 the key a live call
 * was holding. */
export const TTS_LEASE_TTL_MS = 2 * 60 * 1000;
const DEFAULT_SAMPLE_RATE_HZ = 24000;

/** Key-lease seam for TTS (audit A20 M75) — the live path's keyStore
 * lease, reused here so TTS and live calls never share a key. */
export interface TtsKeyStore {
  lease(apiKey: string, holder: string): Promise<boolean>;
  release(apiKey: string, holder: string): Promise<void>;
}

export interface TtsResult {
  audioBase64: string;
  mimeType: string;
  sampleRateHz: number;
  model: string;
  voice: string;
  /** Pass1 A08-13: true when input exceeded MAX_TTS_CHARS and only
   * the first chunk was spoken (was silent truncation). */
  truncated?: boolean;
  spokenChars?: number;
  originalChars?: number;
}

/** Upstream failure carrying the HTTP status so the handler can map it. */
export class TtsUpstreamError extends Error {
  readonly status: number;
  readonly retryAfter: number | null;
  /** RAM S12: deterministic failure (oversize response body) — the
   * failover loop stops instead of re-asking every key/model for
   * the same oversize answer, and the key is not parked for it. */
  readonly nonRetryable: boolean;
  constructor(status: number, message: string, retryAfter: number | null = null, nonRetryable = false) {
    super(message);
    this.name = 'TtsUpstreamError';
    this.status = status;
    this.retryAfter = retryAfter;
    this.nonRetryable = nonRetryable;
  }
}

export interface SpeakOptions {
  voice?: string;
  /** R1 M2: the calling pairing's owner key — scopes the Gemini pool
   * to the caller's own keys (+ shared env keys). */
  ownerKey?: string;
  /** Signed-in Firebase Auth uid for per-user Firestore pools & keyState. */
  googleSub?: string | null;
  /** Test seam: key list override (defaults to the modelChain pool). */
  keys?: string[];
  /** Test seam: fetch implementation (defaults to global fetch). */
  fetchImpl?: typeof fetch;
  /** Test seam: key-lease store (defaults to the live keyStore lease). */
  keyStore?: TtsKeyStore;
  /** Test seam: overall failover deadline in ms (defaults to 30 s). */
  overallTimeoutMs?: number;
  /** Test seam: key-usability check (defaults to keyState). */
  keyUsable?: (apiKey: string) => Promise<boolean>;
  /** Pass2 B08-M7: client-disconnect signal — aborts upstream work
   * and stops the failover loop instead of synthesizing for nobody. */
  signal?: AbortSignal;
}

// ---- Unknown-value narrowing helpers (repo style: no `any`) -------------
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function upstreamErrorMessage(body: unknown, fallback: string): string {
  if (!isRecord(body)) return fallback;
  const err = body.error;
  if (!isRecord(err)) return fallback;
  // SEC-L10 (full-code audit, Phase 2): the upstream message reaches the
  // client verbatim through handleVoiceSpeak — scrub key-shaped material
  // first (a provider error can echo the key that was sent). With the
  // SEC-M2 AQ./freellmapi- gap closed, the scrub now covers every key
  // shape this system uses.
  const raw = typeof err.message === 'string' && err.message ? err.message : fallback;
  return scrubKeyMaterial(raw);
}

/** First inlineData audio part in a generateContent response, if any. */
function extractInlineAudio(body: unknown): { data: string; mimeType: string } | null {
  if (!isRecord(body)) return null;
  const candidates = body.candidates;
  if (!Array.isArray(candidates)) return null;
  for (const cand of candidates) {
    if (!isRecord(cand)) continue;
    const content = cand.content;
    if (!isRecord(content)) continue;
    const parts = content.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!isRecord(part)) continue;
      const inline = part.inlineData;
      if (!isRecord(inline)) continue;
      const data = inline.data;
      const mimeType = inline.mimeType;
      // R2-P2-S18-L6: only an AUDIO part counts — any inlineData
      // (an image, say) used to be returned as "audio" and handed
      // to the client's PCM player.
      if (typeof mimeType === 'string' && mimeType && !mimeType.toLowerCase().startsWith('audio/')) {
        continue;
      }
      if (typeof data === 'string' && data.length > 0) {
        // PCM16 is 2 bytes per sample: an odd decoded length is
        // malformed audio the client cannot play — skip the part
        // instead of passing it through to throw there.
        const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
        const decodedBytes = Math.floor((data.length * 3) / 4) - padding;
        if (decodedBytes <= 0 || decodedBytes % 2 !== 0) continue;
        return {
          data,
          mimeType:
            typeof mimeType === 'string' && mimeType
              ? mimeType
              : 'audio/L16;codec=pcm;rate=24000',
        };
      }
    }
  }
  return null;
}

function sampleRateFromMimeType(mimeType: string): number {
  const match = /rate=(\d+)/.exec(mimeType);
  const rate = match ? Number.parseInt(match[1], 10) : Number.NaN;
  // R2-P2-S18-L6: validate the range (mirroring the live path) — an
  // absurd rate (rate=999999999) reached the client's createBuffer
  // and threw a raw DOMException instead of degrading to 24 kHz.
  return Number.isFinite(rate) && rate >= 8000 && rate <= 48000
    ? rate
    : DEFAULT_SAMPLE_RATE_HZ;
}

async function generateTtsAudio(
  model: string,
  apiKey: string,
  text: string,
  voice: string,
  fetchImpl: typeof fetch,
  /** Audit A20 M76: the loop-wide deadline signal — aborts a stalled
   * attempt when the overall budget is spent, not just the 60 s cap. */
  deadlineSignal?: AbortSignal,
): Promise<TtsResult> {
  // Pass1 A08-10: key in the x-goog-api-key header, never the URL
  // query (URLs land in logs/proxies).
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let res: Awaited<ReturnType<typeof fetch>>;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      // Pass2 B07-L8: never follow a redirect with the API-key header.
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
          },
        },
      }),
      signal: deadlineSignal
        ? AbortSignal.any([AbortSignal.timeout(TTS_TIMEOUT_MS), deadlineSignal])
        : AbortSignal.timeout(TTS_TIMEOUT_MS),
    });
  } catch (err: unknown) {
    throw new TtsUpstreamError(
      502,
      err instanceof Error ? err.message : 'Gemini TTS request failed.',
    );
  }
  // RAM S12: capped streaming read instead of res.json() — the old
  // read buffered the whole body (text + parsed base64 copies) with
  // no ceiling at all on the 512 MB instance.
  let body: unknown = null;
  let truncated = false;
  try {
    const capped = await readCappedBodyText(res, ttsResponseCapBytes(text.length));
    truncated = capped.truncated;
    if (!truncated && capped.text) {
      try {
        body = JSON.parse(capped.text) as unknown;
      } catch {
        body = null;
      }
    }
  } catch {
    body = null;
  }
  if (truncated && res.ok) {
    throw new TtsUpstreamError(
      502,
      'Gemini TTS returned an oversize audio response (over the size cap for this text) — not retrying other keys.',
      null,
      true,
    );
  }
  if (!res.ok) {
    throw new TtsUpstreamError(
      res.status,
      upstreamErrorMessage(body, `Gemini TTS failed (HTTP ${String(res.status)}).`),
      parseRetryAfter(res.headers.get('retry-after')),
    );
  }
  const audio = extractInlineAudio(body);
  if (!audio) throw new TtsUpstreamError(502, 'Gemini TTS returned no audio.');
  return {
    audioBase64: audio.data,
    mimeType: audio.mimeType,
    sampleRateHz: sampleRateFromMimeType(audio.mimeType),
    model,
    voice,
  };
}

/**
 * Synthesise `text` with Gemini TTS, iterating the whole Gemini key pool
 * (Groq-Whisper pattern) and falling back to the second free TTS model
 * when every key fails on the first. On 401/429/5xx the key is accounted
 * in keyState before the next key is tried; 4xx other than 401/429 is a
 * bad request, not a bad key, so it is not recorded — the attempt just
 * moves on. HTTP 404 is a MODEL-level failure (the model is retired or
 * removed): no key will succeed on that model, so the remaining keys on
 * it are skipped and the caller gets a distinct "voice model retired"
 * error instead of a misleading key-failure message. Exactly one audio
 * result is returned per call.
 */
export async function speakText(text: string, opts: SpeakOptions = {}): Promise<TtsResult> {
  const clean = (text || '').trim();
  if (!clean) throw new TtsUpstreamError(400, 'No text to speak.');
  const voice = (opts.voice || TTS_DEFAULT_VOICE).trim();
  if (!TTS_VOICES.has(voice)) throw new TtsUpstreamError(400, `Unknown voice: ${voice}.`);
  const spoken = clean.slice(0, MAX_TTS_CHARS);
  const textTruncated = clean.length > MAX_TTS_CHARS;
  const fetchImpl = opts.fetchImpl ?? fetch;

  // R2-P2-S18-L2: arm the overall deadline BEFORE listing/scanning
  // keys — the pool can be hundreds of keys and the sequential
  // usability scan used to run entirely outside the 30 s budget, so
  // speakText could exceed the client's abort while the server kept
  // leasing/synthesising for a gone client.
  const overallMs = opts.overallTimeoutMs ?? TTS_OVERALL_TIMEOUT_MS;
  const deadline = Date.now() + overallMs;
  // R2-P3-S18-L2: minimum budget to start an attempt (see
  // TTS_MIN_ATTEMPT_BUDGET_MS), scaled so an explicitly small
  // overall deadline still gets its first attempt.
  const minAttemptBudgetMs = Math.max(0, Math.min(TTS_MIN_ATTEMPT_BUDGET_MS, overallMs / 2));
  const deadlineSignal = opts.signal
    ? AbortSignal.any([AbortSignal.timeout(overallMs), opts.signal])
    : AbortSignal.timeout(overallMs);
  const timeoutError = (): TtsUpstreamError =>
    new TtsUpstreamError(502, `Gemini TTS timed out (${String(Math.round(overallMs / 1000))} s failover deadline).`);
  /** Race a pre-loop await against the deadline. */
  const withinDeadline = async <T>(p: Promise<T>): Promise<T> => {
    if (Date.now() >= deadline) throw timeoutError();
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_resolve, reject) => {
          onAbort = () => { reject(timeoutError()); };
          deadlineSignal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) deadlineSignal.removeEventListener('abort', onAbort);
    }
  };

  // Pass3 C08-L4: bound keyStore awaits like the deadline race.
  const boundedKeyStore = async <T,>(promise: Promise<T>, fallback: T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.catch(() => fallback),
        new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), 10_000); }),
      ]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  };
  const ownerUid = opts.googleSub ?? undefined;
  // R2-P2-S05-M4: descriptors carry each key's OWN accounting
  // namespace — env/shared keys are no longer attributed to the
  // caller. The test-seam key list keeps the caller's namespace.
  let allKeys: ProviderKeyDescriptor[];
  try {
    allKeys = opts.keys
      ? opts.keys.map((value) => ({ value, ownerUid, source: 'pool' as const }))
      : await withinDeadline(
        opts.googleSub
          ? listProviderKeyDescriptors('gemini', opts.ownerKey, { googleSub: opts.googleSub })
          : listProviderKeyDescriptors('gemini', opts.ownerKey),
      );
  } catch (err: unknown) {
    if (err instanceof TtsUpstreamError) throw err;
    if (isGoogleIdentityReadError(err)) {
      throw new TtsUpstreamError(500, 'Could not verify sign-in — please try again.');
    }
    if (isKeyPoolReadFailed(err)) {
      throw new TtsUpstreamError(500, 'Could not read your key pool — please try again.');
    }
    throw err;
  }
  if (!allKeys.length) {
    throw new TtsUpstreamError(
      400,
      'No Gemini key configured (GEMINI_API_KEYS env). Voice replies need a free Gemini key.',
    );
  }
  // Skip keys keyState already parked (disabled / cooling down) — a
  // parked key is never tried, so a rate-limited key cannot burn the
  // request's time budget.
  const keys: ProviderKeyDescriptor[] = [];
  for (const desc of allKeys) {
    // R2-P2-S18-L2: the scan itself is bounded by the deadline. The
    // injected seam sees the bare value; the default check runs in
    // the key's OWN namespace (S05-M4).
    const usable = opts.keyUsable
      ? await withinDeadline(opts.keyUsable(desc.value))
      : await withinDeadline(isKeyUsable('gemini', desc.value, desc.ownerUid));
    if (usable) keys.push(desc);
  }
  if (!keys.length) {
    throw new TtsUpstreamError(
      429,
      'All Gemini keys are cooling down (rate limit). Try again shortly.',
    );
  }

  let lastError: TtsUpstreamError | null = null;
  const retiredModels: string[] = [];
  // Pass2 B07-M5/B08-L1: consecutive same-status 403s are a shared
  // permission failure, not per-key bad luck — cap them.
  let consecutive403 = 0;
  // Audit A20 M76 + R2-P2-S18-L2: the one deadline armed above
  // covers listing, the usability scan, and the whole failover loop.
  let leasedAny = false;
  // Audit A20 M75: one holder per call; each attempt leases its key and
  // releases it right after, so TTS never shares a key with a live call.
  const holder = `tts-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  outer: for (let modelIdx = 0; modelIdx < TTS_MODELS.length; modelIdx++) {
    const model = TTS_MODELS[modelIdx];
    for (const desc of keys) {
      const key = desc.value;
      const keyOwner = desc.ownerUid;
      // Audit A20 M76 + R2-P3-S18-L2: never start a new attempt past
      // the deadline — or with so little budget left that the
      // deadline abort is a foregone conclusion.
      if (opts.signal?.aborted) break outer;
      if (deadline - Date.now() < minAttemptBudgetMs) break outer;
      // Audit A20 M75: a key leased by another holder (e.g. a live call)
      // is skipped, not shared. M4: the lease is in the key's own
      // namespace (an injected store keeps its own scoping).
      const leased = opts.keyStore
        ? await boundedKeyStore(opts.keyStore.lease(key, holder), false)
        : await boundedKeyStore(leaseKey('gemini', key, holder, TTS_LEASE_TTL_MS, keyOwner, { ignoreCooldown: modelIdx > 0 }), false);
      if (!leased) continue;
      leasedAny = true;
      // R2-P2-S05-M4: reserve-then-send, like the chat path — the
      // daily-budget gate is checked atomically before the send, a
      // failed send refunds, a success counts exactly once. Project/
      // group labels land first so the reserve sees the project unit.
      if (desc.projectId) await setProjectId('gemini', key, desc.projectId, keyOwner).catch(() => undefined);
      if (desc.group) await setKeyGroup('gemini', key, desc.group, keyOwner).catch(() => undefined);
      const reserved = await boundedKeyStore(reserveDailyUse('gemini', key, keyOwner), false);
      if (!reserved) {
        lastError = new TtsUpstreamError(429, 'Gemini daily budget reached — resets midnight Pacific.');
        if (opts.keyStore) await opts.keyStore.release(key, holder).catch(() => undefined);
        else await releaseKey('gemini', key, holder, keyOwner).catch(() => undefined);
        continue;
      }
      let refunded = false;
      let fetchStarted = false;
      const refundOnce = async (): Promise<void> => {
        if (refunded) return;
        refunded = true;
        // Pass3 C08-L4: disconnect after the provider request
        // started may already have spent quota — no refund.
        if (fetchStarted && opts.signal?.aborted) return;
        await boundedKeyStore(refundDailyUse('gemini', key, keyOwner), undefined);
      };
      try {
        // R2-P3-S18-L2: leasing/reserving above also spends budget —
        // re-check right before the send, refunding the reservation
        // if the remaining budget no longer justifies an attempt.
        if (deadline - Date.now() < minAttemptBudgetMs) {
          lastError = timeoutError();
          await refundOnce();
          break outer;
        }
        fetchStarted = true;
        const result = await generateTtsAudio(model, key, spoken, voice, fetchImpl, deadlineSignal);
        result.truncated = textTruncated;
        result.spokenChars = spoken.length;
        result.originalChars = clean.length;
        await boundedKeyStore(recordKeySuccess('gemini', key, { alreadyReserved: true }, keyOwner), undefined);
        return result;
      } catch (err: unknown) {
        await refundOnce();
        if (!(err instanceof TtsUpstreamError)) {
          lastError = new TtsUpstreamError(502, 'Gemini TTS failed.');
          continue;
        }
        // R2-P3-S18-L2: our own overall-deadline abort (wrapped as a
        // generic 502 by generateTtsAudio) is not a provider/key
        // failure — do not recordKeyFailure/disable a healthy key
        // for it. A real provider status (401/404/429/5xx response)
        // still goes through the accounting below even if the
        // deadline happened to fire at the same moment.
        if (err.status === 502 && deadlineSignal.aborted) {
          lastError = timeoutError();
          break outer;
        }
        lastError = err;
        // RAM S12: deterministic failure (oversize body) — stop the
        // whole loop; no key/model will answer smaller, and the key
        // is not at fault, so nothing is recorded against it.
        if (err.nonRetryable) break outer;
        // C4: HTTP 404 is a model-level failure (retired model) — no key
        // will succeed on this model, so skip the remaining keys on it
        // and move to the next model instead of burning the whole pool.
        if (err.status === 404) {
          retiredModels.push(model);
          break;
        }
        // 401/429/5xx: the key (or Google) is at fault — park it, try next.
        if (err.status === 401 || err.status === 403 || err.status === 429 || err.status >= 500) {
          // Pass3 C08-L6: park permission-dead (403) keys too, so
          // the next request does not re-pay the same dead keys.
          await boundedKeyStore(recordKeyFailure('gemini', key, {
            status: err.status,
            retryAfter: err.retryAfter,
            message: err.message,
          }, keyOwner), undefined);
          // R2-F05: a 401 means the key itself is invalid — the chat
          // path permanently disables such keys (router Phase 4A), so
          // TTS must too instead of a 24 h park that retries a dead key.
          if (err.status === 401) {
            await disableKey('gemini', key, INVALID_KEY_MESSAGE, keyOwner).catch(() => undefined);
          }
        }
        // Pass2 B07-M5/B08-L1: deterministic 4xx (400 blocked text,
        // 403 permission) used to retry every key x both models.
        // 400/other non-key 4xx stop the whole loop at once; 403
        // gets a small consecutive cap (a per-key permission error
        // can differ, a shared one cannot succeed hundreds of times).
        if (err.status === 403) {
          consecutive403 += 1;
          // Pass3 C08-L6: cap at 12 distinct dead keys — a working
          // 4th key behind three dead ones must be reachable, while
          // a shared permission error still cannot burn hundreds.
          if (consecutive403 >= 12) break outer;
          continue;
        }
        consecutive403 = 0;
        if (err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 429) break outer;
      } finally {
        if (opts.keyStore) await boundedKeyStore(opts.keyStore.release(key, holder), undefined);
        else await boundedKeyStore(releaseKey('gemini', key, holder, keyOwner), undefined);
      }
    }
  }
  // R2-P3-S18-L2: no attempt ever started because the scan/lease
  // phase spent the budget below the minimum attempt window — that
  // is a timeout, not "busy" and not "failed on every key".
  if (!lastError && deadline - Date.now() < minAttemptBudgetMs) {
    throw timeoutError();
  }
  // R2-P2-S18-L2: every usable key was leased by another holder —
  // that is "busy", not "failed on every configured key".
  if (!leasedAny && !lastError && retiredModels.length === 0) {
    throw new TtsUpstreamError(
      429,
      'All Gemini keys are busy (in use by a live call). Try again shortly.',
    );
  }
  // R1 voice L8: the retired-model signal wins over the 429 — when the
  // primary model 404s (retired) and the fallback ends in 429, the
  // caller must learn the model is gone, not just that keys are limited.
  // C4: distinct "voice model retired" error — a 404 means the model is
  // gone, not that the keys are bad; say so instead of blaming the keys.
  if (retiredModels.length > 0) {
    throw new TtsUpstreamError(
      502,
      `Gemini TTS voice model retired (HTTP 404): ${retiredModels.join(', ')} — the configured voice model is no longer available; update TTS_MODELS in server/agent/voiceTts.ts.`,
    );
  }
  if (lastError && lastError.status === 429) throw lastError;
  throw new TtsUpstreamError(
    502,
    lastError?.message || 'Gemini TTS failed on every configured key.',
  );
}

function asOptionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * POST /api/voice/speak handler. Public since the server lock was
 * removed 2026-12-05 (this module adds none of its own auth).
 * Never returns key material — only audio bytes + metadata.
 *
 * Audit A20 H35: the conversationId is bound to the caller's pairing
 * exactly like the live path (bindVoiceConversationId) BEFORE any
 * recordChatTurn — a foreign id is dropped/ignored, never recorded
 * into. The /api route in server.ts already 403s a foreign id; this
 * handler-level bind is defence in depth (the handler must stay safe
 * even if it is ever mounted without that gate).
 */
export interface VoiceSpeakHandlerDeps {
  /** Test seam: the caller's owner key (defaults to the pairing on the
   * request — legacy when there is none). */
  ownerKey?: string;
  /** Test seam: explicit Firebase Auth uid (defaults to pairing identity). */
  googleSub?: string | null;
  /** Test seam: per-chat-memory recorder (defaults to recordChatTurn).
   * Audit A20 H35: the handler passes the caller's owner key as the 3rd
   * argument so the merge branch's recordChatTurn accepts the turn for a
   * paired owner (no owner defaults to 'legacy' and is silently refused
   * for a paired owner's conversation — memory cluster, 42360cc). */
  recordTurn?: (
    conversationId: string,
    turn: { userText: string; assistantText: string },
    ownerKey?: string,
  ) => Promise<unknown>;
}

export async function handleVoiceSpeak(
  req: Request,
  res: Response,
  deps: VoiceSpeakHandlerDeps = {},
): Promise<void> {
  try {
    const body: unknown = req.body;
    if (!isRecord(body)) {
      res.status(400).json({ error: 'Request body must be JSON.' });
      return;
    }
    const text = asOptionalString(body, 'text');
    if (!text) {
      res.status(400).json({ error: 'text is required.' });
      return;
    }
    const voice = asOptionalString(body, 'voice');
    if (voice && !TTS_VOICES.has(voice)) {
      res.status(400).json({ error: `Unknown voice: ${voice}.` });
      return;
    }
    const conversationId = asOptionalString(body, 'conversationId');
    const rawUserText = asOptionalString(body, 'userText');
    // R1 voice L7: a chunked client reply sends the FULL reply text for
    // the memory record (the spoken `text` is only one chunk) — the
    // record stays one entry with the whole reply, never one per chunk
    // and never just the first chunk.
    const rawRecordText = asOptionalString(body, 'recordText');
    // Pass2 B08-L2/B07-L7: over-cap record fields are SLICED, not a
    // 400 that silences the whole reply — a >50k-char reply still
    // gets speech, with a bounded memory record. `text` itself is
    // likewise capped for the record (speech slices to 5000 inside
    // speakText; the record used the uncapped text before).
    const userText = rawUserText ? rawUserText.slice(0, 20_000) : undefined;
    const recordText = rawRecordText ? rawRecordText.slice(0, 50_000) : undefined;

    // R1 M2: the voice turn runs on the caller's own Gemini keys (+
    // shared env keys) — the same owner key is reused below for the
    // per-chat memory record.
    const pairingId = resolvePairingId(req);
    const ownerKey = deps.ownerKey ?? ownerKeyForPairing(pairingId);
    let googleSub: string | null = deps.googleSub ?? null;
    if (deps.googleSub === undefined && pairingId) {
      try {
        googleSub = (await getGoogleIdentity(pairingId))?.uid ?? null;
      } catch (err: unknown) {
        if (isGoogleIdentityReadError(err)) {
          res.status(500).json({ error: 'Could not verify sign-in — please try again.' });
          return;
        }
        googleSub = null;
      }
    }
    // Pass2 B08-M7: client disconnect aborts synthesis.
    const disconnect = new AbortController();
    const onClose = (): void => { if (!res.writableEnded) disconnect.abort(); };
    res.on('close', onClose);
    let result;
    try {
      result = googleSub
        ? await speakText(text, { voice, ownerKey, googleSub, signal: disconnect.signal })
        : await speakText(text, { voice, ownerKey, signal: disconnect.signal });
    } finally {
      res.off('close', onClose);
    }
    if (res.destroyed || res.writableEnded) return;
    // Voice turn in per-chat memory (best-effort, never blocks the audio):
    // the orchestrator already records the turn itself, but a casual
    // no-work voice turn records nothing there unless a summary refresh
    // fires — this second call is what makes the voice turn land in the
    // chat's memory even then. No tools/files are passed, so no work
    // entry is ever duplicated.
    // Audit A20 H35: bind the id to the caller's pairing first — a
    // foreign id is dropped, never recorded into another pairing's chat.
    recordVoiceUsageRow({
      sessionId: conversationId || `voice-tts:${ownerKey}`,
      ownerKey,
      googleSub,
      model: result.model,
      provider: 'gemini',
      note: 'voice-tts (estimate)',
      promptTokens: Math.ceil((result.spokenChars ?? text.length) / 4),
      completionTokens: Math.ceil(result.audioBase64.length / 64),
    });
    if (conversationId && userText) {
      const bound = await bindVoiceConversationIdAsync(conversationId, ownerKey, { uid: googleSub, isAdmin: false });
      if (bound) {
        const record = deps.recordTurn ??
          ((id: string, turn: { userText: string; assistantText: string }, owner?: string) =>
            recordChatTurn(id, turn, { ownerKey: owner, googleSub }));
        void record(bound, {
          userText,
          assistantText: recordText ?? text.slice(0, 50_000),
        }, ownerKey).catch(() => undefined);
      }
    }
    res.json({
      audio: result.audioBase64,
      mimeType: result.mimeType,
      sampleRateHz: result.sampleRateHz,
      voice: result.voice,
      format: 'pcm16',
      truncated: result.truncated === true,
      spokenChars: result.spokenChars ?? text.length,
      originalChars: result.originalChars ?? text.length,
    });
  } catch (err: unknown) {
    // Pass3 C08-L4: never write JSON to a destroyed socket.
    if (res.destroyed || res.writableEnded) return;
    if (err instanceof TtsUpstreamError) {
      res.status(err.status === 429 ? 429 : err.status === 400 ? 400 : err.status === 500 ? 500 : 502).json({
        // SEC-L10: scrub at the client-facing boundary too — the message
        // is built from upstream text (see upstreamErrorMessage) and
        // from local failures, neither of which may carry key material.
        error: scrubKeyMaterial(err.message),
      });
      return;
    }
    res.status(500).json({ error: scrubKeyMaterial(err instanceof Error ? err.message : 'Voice synthesis failed.') });
  }
}
