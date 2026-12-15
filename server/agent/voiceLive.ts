// Voice Live proxy — Slice B of the website-builder site calling system.
//
// The server holds a WebSocket to Google's Gemini Live API (`ai.live.connect`)
// and relays audio + transcripts to/from the browser over WS /api/voice/live.
// API keys NEVER leave the server: the browser only ever sees relayed audio,
// transcripts and status messages.
//
// Design doc: ~/workspace/wba-site-calling/docs/voice-calling-design.md
// (endpoint shapes, failover reuse, file list). Reference: the Nexus-ai6 app
// calling system, FIXED design (20 s setup watchdog, cancellation handlers,
// mic-leak / lease-release on every close path) — not its bugs.
//
// Wire protocol (browser <-> this server; the client in
// src/lib/liveCall.ts implements exactly this contract — audit A20 C3:
// the two sides used to speak different dialects and every transcript /
// speaking / barge-in message was dropped):
//   browser -> server (JSON):
//     { type: 'config', conversationId?: string }   // first message, optional
//     { type: 'audio', data: '<base64 PCM16 mono 16 kHz>' }
//     { type: 'mute', muted: boolean }             // R1 voice M1: server
//       drops audio frames while muted; the client re-sends it on
//       re-connect while still muted
//     { type: 'end' }                              // client ends the call
//   server -> browser (JSON):
//     { type: 'ready' }                            // Live session is open
//     { type: 'audio', data: '<base64 PCM16>', mimeType, sampleRate: 24000 }
//     { type: 'transcript', role: 'user' | 'model', text, final: true, turnId }
//       // final transcripts carry the turnId dedupe key; the same shape
//       // with final: false is the LIVE interim text, sent as each
//       // transcription fragment arrives so the UI shows words AS they
//       // are spoken (user bar #2/#3), not only at turn end.
//     { type: 'speaking', speaking: boolean }       // model audio started / ended
//     { type: 'interrupted' }                      // barge-in: stop playback
//     { type: 'turn-complete' }
//     { type: 'status', message }                  // e.g. wake-retry notice
//     { type: 'error', code, message, fallback: 'push-to-talk' }
//       // code 'pool-full' (cap reached) is sent as a pre-close message
//       // and the socket then closes with code 1013 — the client fails
//       // fast on it instead of burning wake-retries (audit A20 M78).
//     { type: 'ended', reason }
//     { type: 'live_browser', sessionId, url?, createdOnSecondary? }
//       // a voice turn opened a live browser tab — the client opens it
//       // exactly like a typed turn's `live_browser` SSE event.
//     { type: 'preview_ready', url, html?, sessionId? }
//       // a voice turn built a preview — the client opens it exactly
//       // like a typed turn's `preview_ready` SSE event.
//   No message in either direction ever carries an API key or a model name.
//
//   EXECUTION (2026-12-03, live-call like Muse AI): a spoken turn is
//   not only transcribed — when the user's turn completes, the server
//   hands the final text to the injected `executeTurn` (VoiceTurnExecutor,
//   implemented by voiceTaskBridge.ts). It classifies the turn with the
//   same intent routing as a typed message and runs task turns through
//   the exact typed-message path (handleOrchestratedChat), so a spoken
//   "build me a website" starts a build and a spoken "open the browser
//   and do X" drives the browser. The result is injected back into the
//   Live session as client content, so the model SPEAKS it, and its
//   transcription lands in chat like any other model reply. Casual
//   turns are never executed — the Live model already answered those by
//   voice, and executing them as well would speak the answer twice.
//
// Recording ownership (audit A20 M77 — decided BEFORE the C3 protocol
// fix, revised for user bar #7): the SERVER owns the durable
// server-side record (saveChatTurn + recordTurn at close, exactly once).
// The client mirrors each final transcript into the UI session
// (IndexedDB) exactly like a typed turn, so the call stays in the open
// chat after reload — one copy per store, no visible duplication (the
// UI reads IndexedDB only; the server file feeds memory/handoff).
// Dedupe key: every final transcript carries `turnId`
// (`live-<sessionId>-<role>-<n>-<hash of the text>`, `n` the per-session
// turn counter — R1 voice H1); the client skips a turnId it already
// displayed, and the server's close-time save runs once per session
// by construction.
//
// Auth: SERVER LOCK REMOVED (2026-12-05, user order) — the WS upgrade
// no longer requires the paired `nexus_auth` cookie or a token; the
// upgrade is accepted. Pairing revocation / pairing-id checks below
// are independent and stay in force.
//
// Failover: keys come from the modelChain pool (env + dashboard + secrets
// pool — the same list the chat chain uses) via readGeminiKeysFromStores,
// never the single-key geminiService client. Each attempt leases its key
// (10-min keyState lease); on 401 the key is parked 24 h, on 429 it is
// parked per keyState rules, and the next key/model is tried. A call never
// dies on one model's failure: models are tried in VOICE_LIVE_MODELS order
// (free models only), keys within each model, with bounded retries inside
// the 20 s setup watchdog.
//
// Render Free sleep: the server-side connect retries transient failures with
// backoff inside the watchdog budget; the wake itself is the client's job —
// the Slice-3 client retries the WS connect like LiveBrowserPanel retries
// the browser worker (3x, 5 s / 15 s / 30 s), which wakes a sleeping server.
//
// Recording: at session end, when any transcript exists, the full transcript
// is saved with saveChatTurn (the normal chat-history path, so it is never
// lost) and then recordChatTurn once (toolsUsed: ['voice-live'] so the turn
// is actually recorded — a casual no-work turn would otherwise record
// nothing). Both calls are best-effort and never throw into close().
// OWNERSHIP (audit A20 M77, revised for user bar #7): the server is
// the owner of the durable SERVER-SIDE record — the client mirrors each
// final transcript into the UI session (IndexedDB) exactly like a typed
// turn, so the call stays in the open chat after reload. One copy per
// store; the client dedupes by turnId.
//
// Concurrency: one Live session per browser connection, capped at 4
// (Render Free, 512 MB — same as the browser-worker tab cap). Extras get
// a pre-close { type: 'error', code: 'pool-full' } over the accepted
// upgrade, then close 1013 (audit A20 M78) — never a bare 503, which a
// browser WebSocket cannot tell from a sleeping server. SIGTERM closes
// live sessions first (server.ts calls closeAllVoiceLiveSessions() in
// gracefulShutdown).
import http from 'node:http';
import type { Duplex } from 'node:stream';
import {
  GoogleGenAI,
  Modality,
  type LiveConnectConfig,
  type LiveSendClientContentParameters,
  type LiveSendRealtimeInputParameters,
  type LiveServerMessage,
} from '@google/genai';
import { WebSocketServer, WebSocket } from 'ws';
import { readGeminiKeysFromStores, readGeminiKeyDescriptorsFromStores, type ProviderKeyDescriptor } from './modelChain.ts';
import {
  isKeyUsable,
  isKeyOverDailyBudget,
  leaseKey,
  releaseKey,
  recordKeySuccess,
  recordKeyFailure,
  reserveDailyUse,
  refundDailyUse,
  disableKey,
  setProjectId,
  setKeyGroup,
  INVALID_KEY_MESSAGE,
  KEY_LEASE_TTL_MS,
} from './keyState.ts';
import { saveChatTurn } from './memory.ts';
import { newTurnUsage, addLlmStep, usageTotals, recordTurnUsage, costTierOfModel, estimateTokens } from './usage.ts';
import { recordChatTurn } from './perChatMemory.ts';
import { claimSession, getSessionOwner, getSessionOwnerUid, hasSessionAccessNoClaim, ownerKeyForPairing, bindSessionUid, canAdoptSessionForUid, adoptSessionForUid, isOwnerKey } from './sessionOwnership.ts';
import { ensurePairingRegistryReady, isPairingRegistered, isPairingRevoked, isOwnerPairing } from './pairingRegistry.ts';
import { claimUpgradeSocket } from './upgradeFallback.ts';
import { resolvePairingId } from '../auth.ts';
import { getGoogleIdentity, isGoogleIdentityReadError, readLegacyIdentity } from './googleSignIn.ts';
import { isKeyPoolReadFailed } from './userKeyPools.ts';
import { scrubKeyMaterial, scrubDeep } from './keyScrub.ts';
import { SlidingWindowBuckets, clientIpFromForwarded, throttleIpKey, trustProxyEnabled } from './auditPass1Guards.ts';
import type { HistoryTurn } from './intentGate.ts';

/** One progress event from an executed voice turn (a parsed SSE event
 * from the orchestrated chat — `live_browser`, `preview_ready`,
 * `action`, ...). Forwarded to the browser so a voice turn's work is
 * visible exactly like a typed turn's. */
export interface VoiceTurnEvent {
  type: string;
  [key: string]: unknown;
}

/** A spoken turn handed to the executor (see VoiceTurnExecutor). */
export interface VoiceTurnRequest {
  /** Final transcript of the user's spoken turn. */
  text: string;
  /** The conversation the turn records into (the call's conversation). */
  conversationId: string;
  /** Owner key of the caller ('legacy' or the pairing id). */
  ownerKey: string;
  /** Verified Firebase Auth uid for the caller, or null when signed out. */
  googleSub?: string | null;
  /** Recent turns of this call, for the mid-task confirmation check. */
  history?: HistoryTurn[];
  /** True once any earlier turn of this call executed a task. */
  calledAnyTool?: boolean;
  /** Progress events from the turn, as they arrive. */
  onEvent?: (event: VoiceTurnEvent) => void;
}

export interface VoiceTurnOutcome {
  /** False for casual turns — the Live model already answered by voice,
   * so there is nothing to speak back and nothing was executed. */
  handled: boolean;
  /** Final assistant text of the executed turn (spoken back by the
   * caller). Empty when the turn errored — see `error`. */
  text?: string;
  /** Preview URL, when the turn built one. */
  previewUrl?: string;
  /** The turn's failure, in plain words, when it did not complete. */
  error?: string;
  /** R2-P2-S18-M4: false when the turn failed BEFORE the orchestrator
   * took it (e.g. the intent gate rethrew a coded key-pool/identity
   * read failure) — nothing was saved by the orchestrator, so the
   * close-time transcript save must keep the user line. Absent/true
   * for handled turns the orchestrator saved (including errored ones).
   * An executor THROW is likewise treated as pre-save: post-save
   * failures must return an outcome, never throw. */
  saved?: boolean;
  /** R2-P2-S18-M7: set when the outcome was produced by a timeout
   * while the underlying turn is STILL running — resolves when it
   * actually settles. The session speaks the outcome, then keeps the
   * serial turn queue blocked on this promise so the next spoken
   * turn never runs a second orchestrated turn concurrently. */
  stillRunning?: Promise<void>;
}

/**
 * A spoken turn's executor: decide casual vs task with the same intent
 * routing as a typed message, and run task turns through the exact
 * typed-message execution path. Implemented by
 * server/agent/voiceTaskBridge.ts (createVoiceTurnExecutor) and wired
 * in server.ts; tests inject a fake. The session owns the interface so
 * this file imports nothing new at runtime (no import cycle).
 */
export type VoiceTurnExecutor = (req: VoiceTurnRequest) => Promise<VoiceTurnOutcome>;

export const VOICE_LIVE_PATH = '/api/voice/live';
/** Free Live models only, in try order (design doc). No paid model anywhere.
 * gemini-4-live is the new primary — verified FREE on the API free tier
 * (Google pricing page, released 2 Dec 2026). User's AI Studio
 * rate-limits table (his account, no billing, 2026-12-03): the whole
 * Live family is Unlimited RPM/RPD; TPM 65K for all four models below
 * (gemini-4-live, gemini-3.8-live, gemini-3.8-live-extended-thinking,
 * gemini-3.1-flash-live-preview). 3.1 Flash Live Preview stays LAST as
 * the fallback. */
export const VOICE_LIVE_MODELS: readonly string[] = [
  'gemini-4-live',
  'gemini-3.8-live',
  'gemini-3.8-live-extended-thinking',
  'gemini-3.1-flash-live-preview',
];
/** V1 (app fix): setup must complete in 20 s or the call fails over to
 * push-to-talk instead of hanging on "connecting" forever. */
export const VOICE_LIVE_SETUP_WATCHDOG_MS = 20_000;
/** Render Free cap: same as the browser-worker tab cap. */
export const VOICE_LIVE_MAX_SESSIONS = 4;
/** R2 MEMORY F9: voice transcripts used to accumulate unboundedly for
 * the session lifetime (every turn pushed, nothing ever trimmed). Keep
 * only the last 200 turns per side — the full transcript is already
 * saved turn-by-turn to chat history via saveChatTurn, so trimming
 * the in-memory copy loses nothing the user can re-read. */
export const VOICE_LIVE_MAX_TRANSCRIPT_TURNS = 200;
/** R3 MEMORY M3: the 200-line cap bounded the COUNT, not the bytes —
 * `pendingUser` / `pendingAssistant` are plain string concatenations
 * flushed only on turnComplete/interrupted, so one turn that never
 * completes (long monologue, rambling model output) grew them without
 * bound, and each flushed line was one whole turn's text. Cap the
 * pending turn at 16 KB (further text in the same turn is dropped,
 * marked once) and each stored line at 8 KB, matching
 * CHAT_MAX_MESSAGE_CHARS in memory.ts. Worst case retained per session
 * is now 200 × 8 KB per side ≈ 1.6 MB, and the close-time join of both
 * sides is bounded by the same 200 × 8 KB (saveChatTurn then truncates
 * the joined text to 8 KB for storage). */
export const VOICE_LIVE_MAX_PENDING_CHARS = 16 * 1024;
export const VOICE_LIVE_MAX_TRANSCRIPT_LINE_CHARS = 8 * 1024;
/** R3 MEMORY M3: append `addition` to a pending turn transcript without
 * letting it grow past `VOICE_LIVE_MAX_PENDING_CHARS`. Once the cap is
 * hit the turn is marked truncated and further text in the same turn is
 * dropped — a monologue that never completes cannot grow the string
 * without bound.
 *
 * R1 voice L4: the fragments are ASSUMED incremental (each one the next
 * piece of the turn), but no live call was ever run from the sandbox to
 * confirm the Live API's streaming semantics — if it ever sends
 * cumulative text, a plain `+=` doubles/garbles the transcript. Guard
 * that shape here (this covers all three append sites — modelTurn
 * part.text, inputTranscription, outputTranscription):
 *  - cumulative: the new fragment already contains everything so far
 *    -> it REPLACES the pending text instead of appending to it.
 * R2-P1-S18-L1: there is deliberately NO exact-tail re-send drop
 * anymore. The round-1 fix dropped a fragment equal to the previous
 * one, but a genuine repeated word is textually identical to a
 * re-send of the previous fragment ("world", "world" — the user said
 * "world world"), so equality with the previous fragment cannot tell
 * them apart and the repeat was dropped. The Live API streams
 * incremental deltas, so the cumulative shape above is the only
 * dedupable shape; a hypothetical exact re-send would double its tail
 * instead of being dropped — that garble is the accepted trade-off
 * for never silently dropping words the user actually spoke. */
export function appendCappedTranscript(current: string, addition: string): string {
  if (!addition) return current;
  if (current.endsWith('…[turn transcript truncated]')) return current;
  // Pass2 B08-L3: cumulative-replace only for a substantial current
  // text — a short first fragment ('হ্যাঁ') that the next incremental
  // fragment happens to start with is a repeat, not a cumulative
  // resend, and replacing dropped the spoken word.
  if (current.trim().length >= 8 && addition.length > current.length && addition.startsWith(current)) {
    return capTranscriptText(addition);
  }
  return capTranscriptText(current + addition);
}

/** Cap one pending-turn string at VOICE_LIVE_MAX_PENDING_CHARS, marking
 * it truncated once the cap is hit (see appendCappedTranscript). */
function capTranscriptText(text: string): string {
  const cap = VOICE_LIVE_MAX_PENDING_CHARS;
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}\n…[turn transcript truncated]`;
}

/** R3 MEMORY M3: cap one stored transcript line at 8 KB (the same
 * bound memory.ts stores per message). */
export function truncateTranscriptLine(line: string): string {
  if (line.length <= VOICE_LIVE_MAX_TRANSCRIPT_LINE_CHARS) return line;
  return `${line.slice(0, VOICE_LIVE_MAX_TRANSCRIPT_LINE_CHARS)}\n…[line truncated to ${String(VOICE_LIVE_MAX_TRANSCRIPT_LINE_CHARS / 1024)} KB]`;
}

/** Per-pairing share of the live-call cap (S18-M3, R1): one second
 * pairing holding all 4 sessions used to lock the owner out — the
 * same starvation shape H8 fixed for browser tabs. */
export const VOICE_LIVE_MAX_SESSIONS_OTHER = 2;

/** Audit A20 M74: the key lease (10 min) is never refreshed during a
 * live call, so after 10 minutes another session can lease the same key
 * mid-call. Re-lease every 5 min while live (same holder, same key —
 * leaseKey refreshes for the holder that already holds it). */
export const VOICE_LIVE_LEASE_HEARTBEAT_MS = 5 * 60 * 1000;

/** Close code sent when the pool is full (audit A20 M78): the upgrade is
 * accepted, a pre-close { type: 'error', code: 'pool-full' } is sent, and
 * the socket closes with this code so the client can tell a full pool
 * from a sleeping server and fail fast instead of wake-retrying. */
export const VOICE_LIVE_POOL_FULL_CLOSE_CODE = 1013;

/** Dedupe key for one final transcript line (audit A20 M77): the session
 * id + the speaking side + a hash of the text. R1 voice H1: a per-session
 * turn counter (`n`, monotonically increasing per final transcript)
 * distinguishes distinct turns with identical text — without it, saying
 * "হ্যাঁ" twice in one call shared one turnId and the client skipped the
 * second turn. The hash stays so a REPLAY of the same turn (same `n`,
 * same text) still dedupes. */
export function voiceTurnId(sessionId: string, role: 'user' | 'model', text: string, turnNumber?: number): string {
  let hash = 5381;
  const input = `${sessionId}|${role}|${text}`;
  for (let i = 0; i < input.length; i += 1) {
    hash = ((hash << 5) + hash + input.charCodeAt(i)) | 0;
  }
  const hex = (hash >>> 0).toString(16);
  return turnNumber === undefined
    ? `live-${sessionId}-${role}-${hex}`
    : `live-${sessionId}-${role}-${String(turnNumber)}-${hex}`;
}

/** Live-call cap for one owner key (4 for the owner — legacy caller
 * or an owner pairing, R3 S01 C-1 — 2 else). */
export function voiceLiveCapFor(ownerKey: string): number {
  return ownerKey === 'legacy' || isOwnerPairing(ownerKey) ? VOICE_LIVE_MAX_SESSIONS : VOICE_LIVE_MAX_SESSIONS_OTHER;
}

/** The conversation a call records into when the client names none:
 * the shared 'default' for the legacy owner, an owner-scoped id for
 * every other pairing — a second pairing must never land in the
 * owner's shared conversation. */
export function voiceDefaultConversationId(ownerKey: string): string {
  const owner = ownerKey || 'legacy';
  return owner === 'legacy' ? 'default' : `voice-${owner}`;
}

/**
 * Bind a client-supplied conversationId to the caller's pairing
 * (S18-M3, R1): the id must belong to the caller (first use claims it,
 * like the chat route). Returns the id to record into, or null when
 * the id belongs to another pairing — including the shared 'default',
 * which is legacy-only even when it has never been claimed. A null
 * result must never fall through to the shared conversation.
 */
export function bindVoiceConversationId(
  requested: string | undefined,
  ownerKey: string,
  identity?: { uid: string | null; isAdmin: boolean; ownerSlotUid?: string | null },
): string | null {
  const owner = ownerKeyForPairing(ownerKey);
  if (!requested || !requested.trim()) return voiceDefaultConversationId(owner);
  const id = requested.trim().slice(0, 128);
  if (id === 'default' && owner !== 'legacy') return null;
  if (id === voiceDefaultConversationId(owner)) return id;
  if (hasSessionAccessNoClaim(id, owner)) {
    // Pass3 C08-M4: stamp the verified uid while the pairing still
    // matches, like the typed path, so a later pairing change
    // recovers by uid alone.
    if (identity?.uid) bindSessionUid(id, owner, identity.uid, { isAdmin: identity.isAdmin });
    return id;
  }
  // Pass3 C08-M4: uid recovery — the same adoption proof the typed
  // path runs (bound uid / owner-slot uid / admin+legacy pool).
  if (identity?.uid) {
    const proof = { callerUid: identity.uid, isAdmin: identity.isAdmin, ownerSlotUid: identity.ownerSlotUid ?? null };
    if (canAdoptSessionForUid({ recordedOwner: getSessionOwner(id), recordedUid: getSessionOwnerUid(id), ...proof })
      && adoptSessionForUid(id, owner, proof)) {
      return id;
    }
  }
  // Pass2 B08-H1: a brand-new chat exists only in IndexedDB until
  // its first typed turn claims it server-side, so refusing every
  // unclaimed id made the first live call in a new chat always fail
  // ('live call does not connect'). Claim-on-first-use ONLY for
  // unguessable session_<32hex> ids (128-bit, minted by the client
  // session factory) with no owner and no stored data — arbitrary
  // ids still cannot be squatted (Pass1 A08-08), and a legacy-owned
  // id with stored data is never claimed away (getSessionOwner
  // returns 'legacy', not null, and claimSession refuses it too).
  if (/^session_[0-9a-f]{32}$/.test(id) && getSessionOwner(id) === null && claimSession(id, owner)) {
    if (identity?.uid) bindSessionUid(id, owner, identity.uid, { isAdmin: identity.isAdmin });
    return id;
  }
  return null;
}

/** Pass3 C08-M4: async bind resolving the caller's verified identity
 * (pairing slot) and the recorded owner's slot uid, then running the
 * same proof as the typed path. */
export async function bindVoiceConversationIdAsync(
  requested: string | undefined,
  ownerKey: string,
  knownIdentity?: { uid: string | null; isAdmin: boolean },
): Promise<string | null> {
  const owner = ownerKeyForPairing(ownerKey);
  let identity = knownIdentity;
  if (owner !== 'legacy' && (!identity?.uid || !identity.isAdmin)) {
    try {
      const slot = await getGoogleIdentity(owner);
      if (slot && (!identity?.uid || slot.uid === identity.uid)) {
        identity = { uid: slot.uid, isAdmin: slot.role === 'admin' || identity?.isAdmin === true };
      }
    } catch { /* no proof — sync rules decide */ }
  }
  let ownerSlotUid: string | null = null;
  if (identity?.uid && requested && requested.trim()) {
    const recordedOwner = getSessionOwner(requested.trim().slice(0, 128));
    try {
      if (recordedOwner !== null && isOwnerKey(recordedOwner)) {
        ownerSlotUid = (await readLegacyIdentity())?.uid ?? null;
      } else if (recordedOwner !== null) {
        ownerSlotUid = (await getGoogleIdentity(recordedOwner))?.uid ?? null;
      }
    } catch { /* other proofs may hold */ }
  }
  return bindVoiceConversationId(requested, owner, identity ? { ...identity, ownerSlotUid } : undefined);
}
export const VOICE_LIVE_INPUT_SAMPLE_RATE = 16000;
export const VOICE_LIVE_OUTPUT_SAMPLE_RATE = 24000;
/** Backoff between full key/model rounds, inside the watchdog budget. */
export const VOICE_LIVE_RETRY_DELAYS_MS: readonly number[] = [3000, 7000];
/** Largest single audio chunk accepted from the browser (~2 s of 16 kHz
 * mono PCM16). Oversize chunks are dropped, never buffered unboundedly. */
const MAX_AUDIO_CHUNK_BYTES = 64000;
/** Longest base64 string that can encode a chunk of
 * MAX_AUDIO_CHUNK_BYTES (ceil(n/3)*4) — checked BEFORE decoding, so an
 * oversize frame is never decoded into a buffer (R2-P1-S18-L3). */
const MAX_AUDIO_CHUNK_B64_CHARS = Math.ceil(MAX_AUDIO_CHUNK_BYTES / 3) * 4;
/** R2-P1-S18-L3: canonical base64 shape — alphabet plus up to two
 * trailing '=' pads, length a multiple of 4. Buffer.from(str, 'base64')
 * never throws on malformed input (it silently drops bad characters),
 * so garbage would otherwise decode to garbage bytes and reach the
 * Live session as audio. The browser client always emits padded
 * canonical base64 (see encodePcm16Base64 in src/lib/voiceAudio.ts). */
const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/;
/** R2-P1-S18-L3: hard cap on one voice WebSocket frame (128 KB covers
 * the worst legal audio frame — ~85 KB of base64 plus its JSON
 * wrapper — with headroom, and bounds what one frame can ever cost
 * the 512 MB Render instance; the `ws` default is 100 MB). */
const VOICE_LIVE_WS_MAX_PAYLOAD_BYTES = 128 * 1024;
/** R2-P3-S18-M1: server→browser audio backpressure cap. Model audio
 * is base64 PCM16 at ~64 KB/s; a client that stops reading (dead
 * network, wedged background tab) made `ws` queue it unboundedly —
 * tens of MB per stalled session on the 512 MB instance (the exact
 * shape the screencast proxy caps with LIVE_WS_MAX_BUFFERED_BYTES).
 * Live audio is disposable, latest-wins: past ~30 s of backlog the
 * frames are dropped, never queued. Transcripts/status are NOT
 * subject to this cap — they must not be dropped. */
export const VOICE_LIVE_MAX_BUFFERED_AUDIO_BYTES = 2 * 1024 * 1024;
/** R2-P1-S18-M2: a spoken delivery follows its injection within
 * seconds (the injection prompt asks for 1–3 sentences), so a
 * pending delivery older than this is stale — the model never
 * delivered it — and must stop claiming the next assistant turn. */
const VOICE_LIVE_DELIVERY_STALE_MS = 120_000;

const VOICE_LIVE_SYSTEM_INSTRUCTION =
  'You are the voice interface of this website-builder agent. ' +
  'The user speaks Bengali (Bangla) — reply in Bengali unless they speak English. ' +
  'Keep replies short and spoken-friendly: one or two sentences at a time. ' +
  // Live-call execution (2026-12-03): the user complained the agent said
  // it "cannot go to the browser" — that refusal is never correct. When
  // the user asks you to DO something (build or change a website, open
  // the browser, search, or any other task), never say you cannot do it
  // and never do it yourself: say one short acknowledgement in Bengali
  // (for example "করছি…") and wait. The server executes the task and
  // will send you the result to speak to the user.
  'When the user asks you to DO something — build or change a website, ' +
  'open the browser, search, or any other task — never say you cannot do ' +
  'it. Say one short acknowledgement in Bengali (for example "করছি…") and ' +
  'wait: the server executes the task and will send you the result to speak.';

// ---------------------------------------------------------------------------
// Inbound Live message (structural subset — the real SDK message is mapped
// onto this, and tests stub it with plain objects).
// ---------------------------------------------------------------------------
export interface LiveInboundMessage {
  setupComplete?: boolean;
  /** Pass1 A08-09: server will close soon (timeLeft like "30s"). */
  goAway?: { timeLeft?: string };
  /** Pass1 A08-09: resumable session handle for transparent reconnect. */
  sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean };
  /** MEM-L5: provider-reported token usage for the live session
   * (cumulative session totals, sent with responses). Mapped from
   * LiveServerMessage.usageMetadata — previously dropped entirely,
   * so live calls were unmetered. */
  usageMetadata?: {
    promptTokenCount?: number;
    responseTokenCount?: number;
    cachedContentTokenCount?: number;
    totalTokenCount?: number;
  };
  serverContent?: {
    modelTurn?: {
      parts?: Array<{
        inlineData?: { mimeType?: string; data?: string };
        text?: string;
      }>;
    };
    turnComplete?: boolean;
    interrupted?: boolean;
    inputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
  };
}

/** Exported for tests (MEM-L5): the Live usageMetadata mapping. */
export function mapLiveServerMessage(msg: LiveServerMessage): LiveInboundMessage {
  const sc = msg.serverContent;
  const out: LiveInboundMessage = {};
  if (msg.setupComplete) out.setupComplete = true;
  if (msg.goAway) out.goAway = { ...(msg.goAway.timeLeft ? { timeLeft: msg.goAway.timeLeft } : {}) };
  if (msg.sessionResumptionUpdate) {
    out.sessionResumptionUpdate = {
      ...(msg.sessionResumptionUpdate.newHandle ? { newHandle: msg.sessionResumptionUpdate.newHandle } : {}),
      ...(typeof msg.sessionResumptionUpdate.resumable === 'boolean' ? { resumable: msg.sessionResumptionUpdate.resumable } : {}),
    };
  }
  // MEM-L5: the Live API reports cumulative session token usage here.
  if (msg.usageMetadata) {
    const u = msg.usageMetadata;
    const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
    out.usageMetadata = {
      promptTokenCount: finite(u.promptTokenCount),
      responseTokenCount: finite(u.responseTokenCount),
      cachedContentTokenCount: finite(u.cachedContentTokenCount),
      totalTokenCount: finite(u.totalTokenCount),
    };
  }
  if (!sc) return out;
  out.serverContent = {
    modelTurn: sc.modelTurn
      ? {
          parts: (sc.modelTurn.parts ?? []).map((p) => ({
            inlineData: p.inlineData
              ? { mimeType: p.inlineData.mimeType, data: p.inlineData.data }
              : undefined,
            text: p.text,
          })),
        }
      : undefined,
    turnComplete: sc.turnComplete ?? undefined,
    interrupted: sc.interrupted ?? undefined,
    inputTranscription: sc.inputTranscription?.text
      ? { text: sc.inputTranscription.text }
      : undefined,
    outputTranscription: sc.outputTranscription?.text
      ? { text: sc.outputTranscription.text }
      : undefined,
  };
  return out;
}

// ---------------------------------------------------------------------------
// Error classification — the SDK throws plain Errors whose message may
// carry the HTTP status; props win over message sniffing.
// R3 F-10: the message-sniff fallback used to take ANY bare 401/429/…
// in the text — a transcript fragment merely mentioning 401
// permanently disabled the key via disableKey below. Only a real
// HTTP-error phrase may now yield a status from the message.
// ---------------------------------------------------------------------------
const LIVE_MODEL_ERROR_RE =
  /(?:is\s+not\s+found\s+for\s+api\s+version|not\s+supported\s+for\s+bidiGenerateContent|unsupported\s+model|model[^.\n]{0,60}not\s+found|unknown\s+model|invalid\s+argument)/i;
const LIVE_KEY_OR_QUOTA_ERROR_RE =
  /(?:api[_\s]*key|unauthenticated|permission[_\s]*denied|quota|resource[_\s]*exhausted|rate\s*limit|too\s+many\s+requests|billing)/i;

export function classifyLiveError(err: unknown): { status?: number; message: string; isModelError?: boolean } {
  const e = err as { status?: unknown; code?: unknown; message?: unknown } | null;
  const message = scrubKeyMaterial(typeof e?.message === 'string' && e.message ? e.message : 'Live error');
  let status: number | undefined;
  if (typeof e?.status === 'number') status = e.status;
  else if (typeof e?.code === 'number') status = e.code;
  else {
    // R3 F-10: HTTP-error phrasing only — "status 401", "HTTP 401",
    // "error 401", "401 Unauthorized" (or the matching reason phrase
    // for the others). A bare 401 in free-form text (a transcript
    // fragment, a request id, "after 401 attempts") must NOT disable
    // the key, so it leaves status undefined here.
    const m =
      /(?:http(?:\s+error)?|status(?:\s+code)?|error)\b[^0-9a-z]{0,30}?(401|429|404|500|502|503)\b/i.exec(message) ??
      /\b(401|429|404|500|502|503)\b\s*(unauthorized|too many requests|not found|internal server error|bad gateway|service unavailable)\b/i.exec(message);
    if (m) status = Number(m[1]);
  }
  const isModelError =
    status === 404 ||
    (((status === 1007 || status === 1008 || status === undefined) &&
      LIVE_MODEL_ERROR_RE.test(message) &&
      !LIVE_KEY_OR_QUOTA_ERROR_RE.test(message)) ||
      (status === 400 && /models\/[^\s]*\s+is\s+not\s+found|not\s+supported\s+for\s+bidiGenerateContent/i.test(message)));
  return { status, message, ...(isModelError ? { isModelError: true } : {}) };
}

// ---------------------------------------------------------------------------
// Injectable dependencies (production defaults below; tests inject fakes so
// no real key, file, or Google socket is ever touched by the test file).
// ---------------------------------------------------------------------------
export interface LiveKeyStore {
  isUsable(apiKey: string): Promise<boolean>;
  isOverBudget(apiKey: string): Promise<boolean>;
  lease(apiKey: string, holder: string): Promise<boolean>;
  release(apiKey: string, holder: string): Promise<void>;
  // MEM-L4: reserve-then-send for live calls (optional — test fakes
  // omit it and keep the old check-then-send behaviour; the
  // production store always implements it). A reservation held when
  // the call goes live is consumed by recordSuccess({alreadyReserved}).
  reserveDailyUse?(apiKey: string): Promise<boolean>;
  refundDailyUse?(apiKey: string): Promise<void>;
  recordSuccess(apiKey: string, opts?: { alreadyReserved?: boolean }): Promise<void>;
  recordFailure(apiKey: string, status?: number, message?: string | null): Promise<void>;
}

export function createScopedLiveKeyStore(
  ownerUid?: string | null,
  descriptors?: readonly ProviderKeyDescriptor[],
): LiveKeyStore {
  // R2-P2-S05-M4: each key is accounted in its OWN namespace — an
  // env/shared key no longer lands in the caller's namespace. Keys
  // with no descriptor (test seams) keep the scoped owner.
  const byValue = new Map((descriptors ?? []).map((d) => [d.value, d]));
  const ownerFor = (key: string): string | undefined => {
    const desc = byValue.get(key);
    return desc ? desc.ownerUid : (ownerUid ?? undefined);
  };
  return {
    isUsable: (key) => isKeyUsable('gemini', key, ownerFor(key)),
    isOverBudget: (key) => isKeyOverDailyBudget('gemini', key, ownerFor(key)),
    lease: (key, holder) => leaseKey('gemini', key, holder, KEY_LEASE_TTL_MS, ownerFor(key)),
    release: (key, holder) => releaseKey('gemini', key, holder, ownerFor(key)),
    reserveDailyUse: async (key) => {
      const desc = byValue.get(key);
      if (desc?.projectId) await setProjectId('gemini', key, desc.projectId, desc.ownerUid).catch(() => undefined);
      if (desc?.group) await setKeyGroup('gemini', key, desc.group, desc.ownerUid).catch(() => undefined);
      return reserveDailyUse('gemini', key, ownerFor(key));
    },
    refundDailyUse: (key) => refundDailyUse('gemini', key, ownerFor(key)),
    recordSuccess: (key, opts) => recordKeySuccess('gemini', key, { alreadyReserved: opts?.alreadyReserved }, ownerFor(key)).then(() => undefined),
    recordFailure: (key, status, message) =>
      recordKeyFailure('gemini', key, { status, message }, ownerFor(key))
        .then(async () => {
          // R2-F05: a 401 means the key itself is invalid — the chat path
          // permanently disables such keys (router Phase 4A); a 24 h park
          // here would keep retrying a dead key every day.
          if (status === 401) await disableKey('gemini', key, INVALID_KEY_MESSAGE, ownerFor(key)).catch(() => undefined);
        })
        .then(() => undefined),
  };
}

export const defaultLiveKeyStore: LiveKeyStore = createScopedLiveKeyStore();

export interface LiveRecorder {
  /** Normal chat-history path (saveChatTurn) — the transcript survives. */
  saveTurn(conversationId: string, userText: string, assistantText: string): Promise<void>;
  /** Per-chat memory (recordChatTurn, once per session). Audit A20 H35,
   * two layers: the caller forwards its owner key so the merge branch's
   * recordChatTurn can enforce per-chat ownership (memory cluster,
   * 42360cc — a call with no owner defaults to 'legacy' and is silently
   * refused for a paired owner's conversation). The session passes its
   * ownerKey here; the default recorder forwards it as opts.ownerKey. */
  recordTurn(conversationId: string, userText: string, assistantText: string, ownerKey?: string, googleSub?: string | null): Promise<void>;
}

export const defaultLiveRecorder: LiveRecorder = {
  saveTurn: (conversationId, userText, assistantText) =>
    saveChatTurn(conversationId, userText, assistantText),
  recordTurn: (conversationId, userText, assistantText, ownerKey, googleSub) =>
    recordChatTurn(conversationId, {
      userText,
      assistantText,
      toolsUsed: ['voice-live'],
    }, { ownerKey, googleSub }).then(() => undefined),
};

export interface LiveSessionHandle {
  sendRealtimeInput(params: LiveSendRealtimeInputParameters): void;
  sendClientContent(params: LiveSendClientContentParameters): void;
  close(): void;
}

export interface LiveConnectCallbacks {
  onopen?: () => void;
  onmessage: (msg: LiveInboundMessage) => void;
  onerror?: (err: Error) => void;
  onclose?: () => void;
}

export interface LiveConnectInput {
  apiKey: string;
  model: string;
  config: LiveConnectConfig;
  callbacks: LiveConnectCallbacks;
}

export type LiveConnectFn = (input: LiveConnectInput) => Promise<LiveSessionHandle>;

export function defaultLiveConnect(input: LiveConnectInput): Promise<LiveSessionHandle> {
  const ai = new GoogleGenAI({
    apiKey: input.apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: { 'User-Agent': 'aistudio-build' },
    },
  });
  let setupCompleteSeen = false;
  return ai.live
    .connect({
      model: input.model,
      config: input.config,
      callbacks: {
        onopen: () => {
          input.callbacks.onopen?.();
        },
        onmessage: (msg: LiveServerMessage) => {
          if (msg.setupComplete) setupCompleteSeen = true;
          input.callbacks.onmessage(mapLiveServerMessage(msg));
        },
        onerror: (e) => {
          input.callbacks.onerror?.(new Error(scrubKeyMaterial(e.message || 'Live connection error')));
        },
        onclose: (e?: { code?: number; reason?: string }) => {
          if (!setupCompleteSeen) {
            const code = typeof e?.code === 'number' ? e.code : undefined;
            const reason = typeof e?.reason === 'string' ? scrubKeyMaterial(e.reason.trim()) : '';
            if (reason || (code !== undefined && code !== 1000 && code !== 1001 && code !== 1005)) {
              const detail = reason
                ? (code !== undefined ? `WS ${String(code)}: ${reason}` : reason)
                : `WS close ${String(code)}`;
              const err = new Error(detail) as Error & { code?: number };
              if (code !== undefined) err.code = code;
              input.callbacks.onerror?.(err);
            }
          }
          input.callbacks.onclose?.();
        },
      },
    })
    .then((session) => ({
      sendRealtimeInput: (params) => {
        session.sendRealtimeInput(params);
      },
      sendClientContent: (params) => {
        session.sendClientContent(params);
      },
      close: () => {
        session.close();
      },
    }));
}

export interface VoiceLiveOptions {
  watchdogMs?: number;
  retryDelaysMs?: readonly number[];
  maxSessions?: number;
  /** Audit A20 M74 test seam: lease re-lease interval while live
   * (defaults to VOICE_LIVE_LEASE_HEARTBEAT_MS). */
  leaseHeartbeatMs?: number;
  models?: readonly string[];
  listKeys?: () => Promise<string[]>;
  keyStore?: LiveKeyStore;
  connectLive?: LiveConnectFn;
  recorder?: LiveRecorder;
  /** Test seam / explicit signed-in Firebase Auth uid. In production,
   * start() resolves this server-side from the pairing's stored identity. */
  googleSub?: string | null;
  /** Live-call execution (2026-12-03): runs a spoken turn through the
   * typed-message path (voiceTaskBridge.ts). Unset = transcript only,
   * the pre-2026-12-03 behaviour — tests that do not inject it keep
   * exactly the old behaviour. */
  executeTurn?: VoiceTurnExecutor;
  /** FreeAI keyless free tier (integration, R04 §5): when set and
   * it resolves true for the upgrade request, the live call is
   * refused at upgrade — free-tier callers get no voice/live-call
   * model use and spoken turns cannot bypass admission caps.
   * Unset (tests, token-unset deployments) = old behaviour. A
   * gate failure fails closed with a coded error (pass1 A08-01). */
  freeTierVoiceGate?: (req: http.IncomingMessage) => Promise<boolean>;
  /** Test seam: stale-delivery window (defaults to
   * VOICE_LIVE_DELIVERY_STALE_MS). */
  deliveryStaleMs?: number;
  /** Pass1 A08-04 session bounds (test seams). */
  maxCallMs?: number;
  idleMs?: number;
  pingMs?: number;
  audioBytesPerSecond?: number;
}

interface ResolvedDeps {
  watchdogMs: number;
  retryDelaysMs: readonly number[];
  maxSessions: number;
  leaseHeartbeatMs: number;
  models: readonly string[];
  listKeys: () => Promise<string[]>;
  keyStore: LiveKeyStore;
  connectLive: LiveConnectFn;
  recorder: LiveRecorder;
  executeTurn?: VoiceTurnExecutor;
  freeTierVoiceGate?: (req: http.IncomingMessage) => Promise<boolean>;
  deliveryStaleMs: number;
  maxCallMs: number;
  idleMs: number;
  pingMs: number;
  audioBytesPerSecond: number;
}

function resolveDeps(options: VoiceLiveOptions): ResolvedDeps {
  return {
    watchdogMs: options.watchdogMs ?? VOICE_LIVE_SETUP_WATCHDOG_MS,
    retryDelaysMs: options.retryDelaysMs ?? VOICE_LIVE_RETRY_DELAYS_MS,
    maxSessions: options.maxSessions ?? VOICE_LIVE_MAX_SESSIONS,
    leaseHeartbeatMs: options.leaseHeartbeatMs ?? VOICE_LIVE_LEASE_HEARTBEAT_MS,
    models: options.models ?? VOICE_LIVE_MODELS,
    listKeys: options.listKeys ?? readGeminiKeysFromStores,
    keyStore: options.keyStore ?? defaultLiveKeyStore,
    connectLive: options.connectLive ?? defaultLiveConnect,
    recorder: options.recorder ?? defaultLiveRecorder,
    ...(options.executeTurn ? { executeTurn: options.executeTurn } : {}),
    ...(options.freeTierVoiceGate ? { freeTierVoiceGate: options.freeTierVoiceGate } : {}),
    deliveryStaleMs: options.deliveryStaleMs ?? VOICE_LIVE_DELIVERY_STALE_MS,
    maxCallMs: options.maxCallMs ?? 30 * 60 * 1000,
    idleMs: options.idleMs ?? 5 * 60 * 1000,
    pingMs: options.pingMs ?? 30 * 1000,
    // 16 kHz PCM16 mono is 32 KB/s; 96 KB/s leaves burst headroom.
    audioBytesPerSecond: options.audioBytesPerSecond ?? 96 * 1024,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// SERVER LOCK REMOVED (2026-12-05, user order): checkVoiceLiveAuth (the
// paired-cookie / ?token= gate on the WS upgrade) is deleted — the
// upgrade is accepted without a server token. The pairing checks in
// attachVoiceLive (revocation, pairing id) are independent and stay.

// ---------------------------------------------------------------------------
// One browser connection <-> one Live session.
// ---------------------------------------------------------------------------
export type VoiceLiveState = 'connecting' | 'live' | 'closed';

export class VoiceLiveSession {
  readonly id: string;
  private readonly holder: string;
  private readonly socket: WebSocket;
  private readonly deps: ResolvedDeps;
  private state: VoiceLiveState = 'connecting';
  private liveHandle: LiveSessionHandle | null = null;
  private leasedKey: string | null = null;
  /** MEM-L5: the model the live socket actually connected with. */
  private connectedModel: string | null = null;
  /** MEM-L5: latest provider-reported live usage (cumulative session
   * totals — each message carries the running total, so the latest
   * values win; per-field max keeps them monotonic if a message ever
   * reports a smaller number). */
  private liveUsage: { promptTokenCount: number; responseTokenCount: number; cachedContentTokenCount: number; totalTokenCount: number } | null = null;
  /** MEM-L4: true while the leased key holds an unconsumed daily-use
   * reservation (set by connectWithFailover, consumed by the ready
   * branch's recordSuccess, refunded on setup failure). */
  private leasedKeyReserved = false;
  private watchdog: NodeJS.Timeout | null = null;
  /** Audit A20 M74: re-lease timer while live (cleared on every close). */
  private leaseHeartbeat: NodeJS.Timeout | null = null;
  /** Audit A20 C3: the client drives its speaking UI from this — true
   * from the first model-audio part until turn-complete / interrupted. */
  private speaking = false;
  private setupWaiter: ((result: { ok: boolean; status?: number; message?: string; isModelError?: boolean }) => void) | null = null;
  /** R4 voice R4-1 / R5 voice R5-1: attempt epoch — incremented per
   * attemptConnect, so a late message/handle/error/close from an
   * already-failed attempt can be told apart from the current
   * attempt's (see attemptConnect / onLiveMessage). Every callback
   * the attempt registers captures its epoch and ignores the event
   * when it is no longer current. */
  private setupEpoch = 0;
  private ready = false;
  private conversationId = 'default';
  private readonly ownerKey: string;
  private readonly pairingId: string | null;
  private readonly hasInjectedListKeys: boolean;
  private readonly hasInjectedKeyStore: boolean;
  private resolvedGoogleSub: string | null | undefined;
  private userLines: string[] = [];
  private assistantLines: string[] = [];
  /** S18 L2: per-line turn sequence (this.turnSeq at flush time) —
   * the two sides are appended independently, so only a shared order
   * recovers true chronological order for the intent gate (see
   * buildHistoryForGate). Spliced in step with the line arrays. */
  private userLineSeq: number[] = [];
  private assistantLineSeq: number[] = [];
  private pendingUser = '';
  private pendingAssistant = '';
  /** R1 voice H1: per-session final-transcript counter, fed into
   * voiceTurnId so identical repeated utterances get distinct ids. */
  private turnSeq = 0;
  /** R1 voice M1: set by the client's { type: 'mute' } message — audio
   * frames are dropped while muted (defence in depth: the client also
   * gates its mic frames, but a muted client that reconnects must not
   * stream until it re-sends its mute state). */
  private muted = false;
  /** Live-call execution (2026-12-03): spoken turns run one at a time,
   * in order — a second task waits behind a running build instead of
   * starting a parallel agent loop in the same session. */
  private turnQueue: Promise<void> = Promise.resolve();
  /** Fragments of the user's current turn, flushed across barge-in
   * boundaries (interrupted flushes the fragment spoken so far; the
   * turn completes at turnComplete). Joined into the one task text.
   * Each fragment carries the turnSeq its line was flushed with, so
   * the executed-mark below keys by turn identity (R2-P1-S18-M1). */
  private currentUserTurnParts: Array<{ text: string; seq: number }> = [];
  /** Turn sequences of the user lines the orchestrator already saved
   * (one save per executed turn) — the close-time transcript save
   * skips them, so the server record never holds the same user turn
   * twice. Keyed by turnSeq, NOT by text (R2-P1-S18-M1): a text-keyed
   * set drops EVERY line matching an executed text, so a genuine
   * repeated "হ্যাঁ" spoken later as a casual reply was silently
   * dropped from the record. */
  private executedUserSeqs = new Set<number>();
  /** Turn sequences of the assistant lines that are the spoken
   * delivery of an executed turn's result — the orchestrator already
   * saved the full result, so the close-time save skips the
   * paraphrase. Keyed by turnSeq, same reason as executedUserSeqs. */
  private deliveredAssistantSeqs = new Set<number>();
  /** R2-P1-S18-M2 + R2-P2-S18-M1: injected task results still
   * awaiting their spoken delivery — a QUEUE OF TOKENS, one per
   * injection, each carrying its own stale timer. Two quick task
   * turns inject twice while the first delivery is still pending;
   * each delivery flush removes the OLDEST token and clears ITS
   * timer, and a stale timer may only expire its own token. The
   * previous bare counter let an old timer (whose delivery had
   * already flushed) decrement a LATER delivery's pending mark, so
   * that delivery double-recorded at close. */
  private deliveryQueue: Array<{ timer: ReturnType<typeof setTimeout> | undefined }> = [];
  /** R2-P2-S18-M2: true once close() has computed the transcript it
   * will save. A queued/running voice turn that only then resolves
   * as casual / not-saved was excluded from that save (marked
   * executed at acceptance), so it must late-save its user line
   * itself instead of merely unmarking. */
  private closeTranscriptComputed = false;
  /** R2-P1-S18-L2: true once an earlier turn of this call actually
   * ran a task to completion (handled with no error). Kept apart
   * from executedUserSeqs on purpose: a turn the orchestrator
   * errored on was still saved by it (so its user line stays
   * executed-skipped), but it ran no tool — counting it would route
   * the next casual "হ্যাঁ" into the full agent loop. */
  private calledAnyTool = false;
  /** Last `action` status forwarded to the browser — consecutive
   * duplicates are dropped so the call bar does not flicker. */
  private lastActionStatus = '';
  /** Pass1 A08-04/09/11 session bounds + resumption state. */
  private sessionTimers: NodeJS.Timeout[] = [];
  private lastActivityAtMs = Date.now();
  private pongAlive = true;
  private resumptionHandle: string | null = null;
  private resumeAttempts = 0;
  private reconnecting = false;
  private everReady = false;
  private audioBucketBytes = 128 * 1024;
  private audioBucketAtMs = Date.now();
  private badMessageWindow: number[] = [];
  private controlWindow: number[] = [];
  /** Pass2 B08-M4/M6/M2: queued spoken turns, inbound frame window,
   * mic frames buffered across a resumption reconnect, goAway timer,
   * and per-leg usage accounting. */
  private queuedVoiceTurns = 0;
  private runningVoiceTurn = false;
  private requestedConversationId: string | undefined;
  /** True once a client-named conversation actually bound (URL id in
   * the constructor, identity re-bind in start(), or a config frame).
   * The config gate locks on this + ready, NOT on ready alone: the
   * server starts connecting to Live during the upgrade, before the
   * client even sees `open` and sends its config frame, so a fast
   * setupComplete used to mark the session ready first and the
   * config frame — the ONLY conversation carrier (Pass3 C08-L3) —
   * was refused as a mid-call switch, silently re-homing the call
   * to voice-<pairing> instead of the open chat. */
  private conversationBound = false;
  private lastConfigStatusAtMs = 0;
  private inboundFrameWindow: number[] = [];
  private reconnectAudioBuffer: string[] = [];
  private reconnectAudioBytes = 0;
  private goAwayTimer: NodeJS.Timeout | null = null;
  private usageBase = { promptTokenCount: 0, responseTokenCount: 0, cachedContentTokenCount: 0, totalTokenCount: 0 };
  private legUsage = { promptTokenCount: 0, responseTokenCount: 0, cachedContentTokenCount: 0, totalTokenCount: 0 };

  constructor(
    socket: WebSocket,
    options: VoiceLiveOptions = {},
    conversationId?: string,
    ownerKey?: string,
    pairingId?: string | null,
  ) {
    this.socket = socket;
    this.deps = resolveDeps(options);
    this.id = `live-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.holder = `voice-live:${this.id}`;
    this.ownerKey = ownerKeyForPairing(ownerKey);
    this.pairingId = pairingId !== undefined
      ? pairingId
      : (this.ownerKey && this.ownerKey !== 'legacy' ? this.ownerKey : null);
    this.hasInjectedListKeys = Boolean(options.listKeys);
    this.hasInjectedKeyStore = Boolean(options.keyStore);
    this.resolvedGoogleSub = options.googleSub !== undefined ? options.googleSub : undefined;
    // R1 M2: the default key list is the SESSION owner's pool (plus the
    // signed-in account's Firestore pool when googleSub resolves) — a
    // live call must not burn another pairing's dashboard/secrets keys.
    if (!options.listKeys) {
      this.deps.listKeys = () =>
        this.resolvedGoogleSub
          ? readGeminiKeysFromStores(this.ownerKey, { googleSub: this.resolvedGoogleSub })
          : readGeminiKeysFromStores(this.ownerKey);
    }
    // S18-M3: a foreign conversationId never lands here — an unusable
    // id falls back to the caller's own default conversation.
    this.requestedConversationId = conversationId;
    const constructorBound = bindVoiceConversationId(conversationId, this.ownerKey);
    this.conversationBound = Boolean(conversationId?.trim()) && constructorBound !== null;
    this.conversationId = constructorBound
      ?? voiceDefaultConversationId(this.ownerKey);
  }

  getState(): VoiceLiveState {
    return this.state;
  }

  getOwnerKey(): string {
    return this.ownerKey;
  }

  getConversationId(): string {
    return this.conversationId;
  }

  isClosed(): boolean {
    return this.state === 'closed';
  }

  // -- setup ---------------------------------------------------------------
  async start(): Promise<void> {
    this.armWatchdog();
    this.armSessionBounds();
    if (this.resolvedGoogleSub === undefined) {
      if (this.pairingId) {
        try {
          const identity = await getGoogleIdentity(this.pairingId);
          this.resolvedGoogleSub = identity?.uid ?? null;
        } catch (err) {
          if (isGoogleIdentityReadError(err)) {
            await this.failSetup('identity-read-failed', 'Could not verify your sign-in — please try again.');
            return;
          }
          this.resolvedGoogleSub = null;
        }
      } else {
        this.resolvedGoogleSub = null;
      }
    }
    // Pass3 C08-M4: re-bind with the verified identity — a chat the
    // sync constructor bind refused (pairing changed, uid proof
    // available) now recovers instead of silently re-homing the call.
    if (this.requestedConversationId && this.resolvedGoogleSub) {
      let isAdmin = false;
      if (this.pairingId) {
        try { isAdmin = (await getGoogleIdentity(this.pairingId))?.role === 'admin'; } catch { /* not admin */ }
      }
      const bound = await bindVoiceConversationIdAsync(this.requestedConversationId, this.ownerKey, {
        uid: this.resolvedGoogleSub,
        isAdmin,
      }).catch(() => null);
      if (bound) {
        this.conversationId = bound;
        this.conversationBound = true;
      }
    }
    if (!this.hasInjectedKeyStore && this.resolvedGoogleSub) {
      this.deps.keyStore = createScopedLiveKeyStore(this.resolvedGoogleSub);
    }
    const result = await this.connectWithFailover();
    if (this.isClosed()) return;
    if (result.ok) return; // ready: setupComplete cleared the watchdog
    await this.failSetup(result.code, result.message);
  }

  private armWatchdog(): void {
    this.clearWatchdog();
    this.watchdog = setTimeout(() => {
      void this.failSetup(
        'setup-timeout',
        'Live session did not open within 20 s — falling back to push-to-talk.',
      );
    }, this.deps.watchdogMs);
  }

  private clearWatchdog(): void {
    if (this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
    }
  }

  /** Pass1 A08-04: max duration, idle timeout, WS ping/pong. A call
   * previously held its key lease + session slot forever. */
  private armSessionBounds(): void {
    const maxTimer = setTimeout(() => {
      if (this.isClosed()) return;
      this.sendToBrowser({ type: 'error', code: 'max-duration', message: 'Live call reached its time limit — start a new call to continue.', fallback: 'push-to-talk' });
      void this.close('max-duration');
    }, this.deps.maxCallMs);
    const idleTimer = setInterval(() => {
      if (this.isClosed()) return;
      // Pass3 C08-M1: a running/queued spoken task is activity —
      // the idle close must not kill the call mid-build.
      if (this.queuedVoiceTurns > 0 || this.runningVoiceTurn) {
        this.lastActivityAtMs = Date.now();
        return;
      }
      if (Date.now() - this.lastActivityAtMs > this.deps.idleMs) {
        this.sendToBrowser({ type: 'error', code: 'idle-timeout', message: 'Live call ended after inactivity.', fallback: 'push-to-talk' });
        void this.close('idle-timeout');
      }
    }, Math.min(15_000, Math.max(250, Math.floor(this.deps.idleMs / 4))));
    const pingTimer = setInterval(() => {
      if (this.isClosed()) return;
      const sock = this.socket as unknown as { ping?: () => void; terminate?: () => void };
      if (typeof sock.ping !== 'function') return;
      if (!this.pongAlive) {
        try { sock.terminate?.(); } catch { /* gone */ }
        void this.close('ping-timeout');
        return;
      }
      this.pongAlive = false;
      try { sock.ping(); } catch { /* close path handles */ }
    }, this.deps.pingMs);
    for (const t of [maxTimer, idleTimer, pingTimer]) {
      if (typeof t.unref === 'function') t.unref();
      this.sessionTimers.push(t);
    }
  }

  private clearSessionBounds(): void {
    for (const t of this.sessionTimers) {
      clearTimeout(t);
      clearInterval(t);
    }
    this.sessionTimers = [];
  }

  /** WS pong from the browser socket (wired in attachVoiceLive). */
  notePong(): void {
    // Pass2 B08-M1: pong proves liveness only — it must NOT reset
    // the idle clock, or the 5-minute idle close can never fire on
    // a healthy socket (server pings every 30 s).
    this.pongAlive = true;
  }

  /** Pass1 A08-09: transparent reconnect with the resumption handle
   * after goAway / upstream close. Bounded attempts; failure closes
   * honestly instead of the old silent generic end. */
  private async reconnectLive(reason: string): Promise<void> {
    if (this.isClosed() || this.reconnecting) return;
    if (!this.resumptionHandle || !this.leasedKey || !this.connectedModel) {
      void this.close(reason);
      return;
    }
    if (this.resumeAttempts >= 2) {
      this.sendToBrowser({ type: 'error', code: 'live-ended', message: 'Live session ended — start a new call to continue.', fallback: 'push-to-talk' });
      void this.close(reason);
      return;
    }
    if (this.goAwayTimer) { clearTimeout(this.goAwayTimer); this.goAwayTimer = null; }
    this.reconnecting = true;
    this.resumeAttempts += 1;
    // Pass2 B08-M2: bank this leg's usage; the resumed leg reports
    // its own cumulative totals, added on top (the old Math.max
    // undercounted leg 2+).
    if (this.liveUsage) this.usageBase = { ...this.liveUsage };
    this.legUsage = { promptTokenCount: 0, responseTokenCount: 0, cachedContentTokenCount: 0, totalTokenCount: 0 };
    this.sendToBrowser({ type: 'status', message: 'Live session is reconnecting…' });
    const stale = this.liveHandle;
    this.liveHandle = null;
    this.ready = false;
    try { stale?.close(); } catch { /* already closed */ }
    const attempt = await this.attemptConnect(this.leasedKey, this.connectedModel, Date.now() + 10_000);
    this.reconnecting = false;
    if (this.isClosed()) return;
    if (attempt.ok) this.replayReconnectAudio();
    if (!attempt.ok) {
      this.sendToBrowser({ type: 'error', code: 'live-ended', message: 'Live session ended — start a new call to continue.', fallback: 'push-to-talk' });
      void this.close(reason);
    }
  }

  /** Pass2 B08-M2: replay mic frames buffered while reconnecting. */
  private replayReconnectAudio(): void {
    if (!this.liveHandle || this.reconnectAudioBuffer.length === 0) return;
    const buffered = this.reconnectAudioBuffer;
    this.reconnectAudioBuffer = [];
    this.reconnectAudioBytes = 0;
    // Pass3 C08-L2: muted audio never replays; each frame is
    // re-validated and charged to the byte bucket like live audio.
    if (this.muted) return;
    for (const data of buffered) {
      if (data.length > MAX_AUDIO_CHUNK_B64_CHARS || data.length % 4 !== 0 || !BASE64_SHAPE.test(data)) continue;
      const estimatedBytes = Math.floor((data.length * 3) / 4);
      const nowMs = Date.now();
      const refill = ((nowMs - this.audioBucketAtMs) / 1000) * this.deps.audioBytesPerSecond;
      this.audioBucketBytes = Math.min(128 * 1024, this.audioBucketBytes + refill);
      this.audioBucketAtMs = nowMs;
      if (estimatedBytes > this.audioBucketBytes) break;
      this.audioBucketBytes -= estimatedBytes;
      try {
        this.liveHandle.sendRealtimeInput({ audio: { data, mimeType: `audio/pcm;rate=${VOICE_LIVE_INPUT_SAMPLE_RATE.toString()}` } });
      } catch { break; }
    }
  }

  private liveConfig(): LiveConnectConfig {
    return {
      responseModalities: [Modality.AUDIO],
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      systemInstruction: { parts: [{ text: VOICE_LIVE_SYSTEM_INSTRUCTION }] },
      // Pass1 A08-09: ask for a resumable session; on reconnect pass
      // the latest handle so a goAway/rotation is transparent.
      sessionResumption: {
        transparent: true,
        ...(this.resumptionHandle ? { handle: this.resumptionHandle } : {}),
      },
    };
  }

  /**
   * Try every (model, key) pair until one opens, retrying whole rounds with
   * backoff while the watchdog budget remains. Returns the first failure
   * reason when the budget is spent or no usable key exists at all.
   */
  /** Pass3 C08-L4: bound keyStore awaits — a hung store held the
   * setup watchdog and the session slot past every deadline. */
  private async boundedKeyStore<T>(promise: Promise<T>, fallback: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.catch(() => fallback),
        new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), 10_000); }),
      ]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }

  private async connectWithFailover(): Promise<
    { ok: true } | { ok: false; code: string; message: string }
  > {
    const deadline = Date.now() + this.deps.watchdogMs;
    let round = 0;
    /** Audit A20 L90: "no keys" must mean no keys are configured — when
     * keys exist but every one is unusable / over budget / leased by
     * another holder, the user is told the keys are busy, not missing. */
    let anyKeysListed = false;
    for (;;) {
      let keys: string[] = [];
      try {
        if (this.hasInjectedListKeys) {
          keys = await this.deps.listKeys();
        } else {
          // R2-P2-S05-M4: descriptors so the key store accounts each
          // key in its own namespace, not the caller's.
          const descriptors = this.resolvedGoogleSub
            ? await readGeminiKeyDescriptorsFromStores(this.ownerKey, { googleSub: this.resolvedGoogleSub })
            : await readGeminiKeyDescriptorsFromStores(this.ownerKey);
          keys = descriptors.map((d) => d.value);
          if (!this.hasInjectedKeyStore) {
            this.deps.keyStore = createScopedLiveKeyStore(this.resolvedGoogleSub, descriptors);
          }
        }
      } catch (err) {
        console.error('[voice-live] Could not list Gemini keys:', err);
        if (isGoogleIdentityReadError(err)) {
          return {
            ok: false,
            code: 'identity-read-failed',
            message: 'Could not verify your sign-in — please try again.',
          };
        }
        if (isKeyPoolReadFailed(err)) {
          return {
            ok: false,
            code: 'pool-read-failed',
            message: 'Could not read your key pool — please try again.',
          };
        }
      }
      if (keys.length > 0) anyKeysListed = true;
      let triedAny = false;
      let allAttemptsModelErrors = true;
      let lastModelErrorMessage = '';
      for (const model of this.deps.models) {
        for (const key of keys) {
          if (this.isClosed() || Date.now() >= deadline) {
            return { ok: false, code: 'setup-timeout', message: 'Live session did not open within 20 s — falling back to push-to-talk.' };
          }
          if (this.isClosed()) return { ok: false, code: 'closed', message: 'Session closed.' };
          if (!(await this.boundedKeyStore(this.deps.keyStore.isUsable(key), false))) continue;
          if (await this.boundedKeyStore(this.deps.keyStore.isOverBudget(key), false)) continue;
          if (this.isClosed()) return { ok: false, code: 'closed', message: 'Session closed.' };
          if (!(await this.boundedKeyStore(this.deps.keyStore.lease(key, this.holder), false))) continue;
          // MEM-L4: reserve one daily use BEFORE the Live connect — the
          // isOverBudget check above is check-then-send, so two
          // concurrent calls could both pass at 499/500 and both open.
          // A store without reserve support (test fakes) skips this and
          // keeps the old behaviour. An exhausted budget releases the
          // lease and moves to the next key instead of opening past it.
          // L3 follow-up: leasedKeyReserved tracks a reservation that
          // ACTUALLY ran — a store without reserveDailyUse reserves
          // nothing, so the ready branch must record the success as a
          // fresh use (alreadyReserved:false), not consume a phantom
          // reservation.
          const reserveDailyUse = this.deps.keyStore.reserveDailyUse?.bind(this.deps.keyStore);
          const reserveSupported = typeof reserveDailyUse === 'function';
          const reserved = reserveSupported
            ? await this.boundedKeyStore(reserveDailyUse(key), false)
            : true;
          if (!reserved) {
            // Release THIS key's lease directly — leasedKey is not set
            // yet, so releaseLease() would release nothing and leak it.
            await this.deps.keyStore.release(key, this.holder).catch(() => undefined);
            continue;
          }
          this.leasedKey = key;
          this.leasedKeyReserved = reserveSupported;
          // S18 L1: close() (client disconnect, End, watchdog
          // failSetup) may have run during the lease/reserve awaits
          // above — dialling a Live session for a closed session
          // wastes a connect plus a key lease held up to the attempt
          // timeout. Re-check before attemptConnect; refund and
          // release what was just taken, then exit like the
          // post-attempt closed branch. Single-refund is safe here:
          // close() ran before leasedKey/leasedKeyReserved were set,
          // so it could not have refunded this reservation, and the
          // flag is cleared synchronously before the refund await.
          if (this.isClosed()) {
            if (this.leasedKeyReserved) {
              this.leasedKeyReserved = false;
              await this.deps.keyStore.refundDailyUse?.(key).catch(() => undefined);
            }
            await this.releaseLease();
            return { ok: false, code: 'closed', message: 'Session closed.' };
          }
          triedAny = true;
          const attempt = await this.attemptConnect(key, model, deadline);
          if (!attempt.ok) {
            // MEM-L4: the setup failed — refund the reservation (the
            // send never became a live call) before the failure handling
            // below parks the key and releases the lease.
            if (this.leasedKeyReserved) {
              this.leasedKeyReserved = false;
              await this.deps.keyStore.refundDailyUse?.(key).catch(() => undefined);
            }
          }
          if (this.isClosed()) return { ok: false, code: 'closed', message: 'Session closed.' };
          if (attempt.ok) {
            this.connectedModel = model;
            return { ok: true };
          }
          // Failed attempt: close the half-open Live session so its late
          // messages can never mark a later attempt ready.
          const stale = this.liveHandle;
          this.liveHandle = null;
          try {
            stale?.close();
          } catch {
            /* already closed */
          }
          if (attempt.isModelError) {
            // Model-level failure (404 / WS 1008 not found or unsupported
            // for bidiGenerateContent): no key will work on this model,
            // so release this key WITHOUT parking it and move on to the
            // next model with all healthy keys intact.
            if (attempt.message) lastModelErrorMessage = attempt.message;
            await this.releaseLease();
            if (Date.now() >= deadline) {
              return { ok: false, code: 'setup-timeout', message: 'Live session did not open within 20 s — falling back to push-to-talk.' };
            }
            break;
          }
          allAttemptsModelErrors = false;
          // Pass1 A08-12: park only on a real HTTP status — a
          // status-less setup timeout/close is transient network, and
          // parking healthy keys for it emptied small pools.
          if (attempt.status !== undefined) {
            await this.deps.keyStore
              .recordFailure(key, attempt.status, attempt.message)
              .catch(() => undefined);
          }
          await this.releaseLease();
          if (Date.now() >= deadline) {
            return { ok: false, code: 'setup-timeout', message: 'Live session did not open within 20 s — falling back to push-to-talk.' };
          }
        }
      }
      if (!triedAny) {
        // Audit A20 L90: distinguish "no key configured" from "keys
        // exist but all are busy / cooling down".
        if (!anyKeysListed) {
          return {
            ok: false,
            code: 'no-keys',
            message: 'No usable Gemini key is configured for live calls.',
          };
        }
        return {
          ok: false,
          code: 'keys-unavailable',
          message: 'All Gemini keys are busy or cooling down — try again shortly.',
        };
      }
      if (allAttemptsModelErrors) {
        return {
          ok: false,
          code: 'model-unavailable',
          message: scrubKeyMaterial(lastModelErrorMessage) || 'No configured Gemini Live model is available right now — falling back to push-to-talk.',
        };
      }
      // Whole round failed (transient Google failure / Render waking up):
      // back off and retry while the watchdog budget remains.
      const delay = this.deps.retryDelaysMs[Math.min(round, this.deps.retryDelaysMs.length - 1)];
      round += 1;
      const waitMs = Math.min(delay, Math.max(0, deadline - Date.now()));
      if (waitMs <= 0) {
        return { ok: false, code: 'setup-timeout', message: 'Live session did not open within 20 s — falling back to push-to-talk.' };
      }
      this.sendToBrowser({ type: 'status', message: 'Live is waking up — retrying…' });
      await sleep(waitMs);
    }
  }

  /**
   * One connect attempt. Resolves true on setupComplete, false on any
   * pre-setup error/close/timeout. After setup, the same callbacks keep
   * routing messages to the live handlers.
   */
  private attemptConnect(
    apiKey: string,
    model: string,
    deadline: number,
  ): Promise<{ ok: boolean; status?: number; message?: string; isModelError?: boolean }> {
    return new Promise((resolve) => {
      // R4 voice R4-1: attempt epoch — captured by the callbacks and
      // the .then below, so a stale attempt's messages/handles are
      // recognised as stale once the failover loop has moved on.
      const epoch = ++this.setupEpoch;
      let settled = false;
      const remaining = Math.max(0, deadline - Date.now());
      const attemptTimeoutMs = this.deps.watchdogMs >= 10_000 ? Math.min(remaining, 7000) : remaining;
      const timer = setTimeout(() => {
        settle({ ok: false, message: 'Live connect timed out before setup.' });
      }, attemptTimeoutMs);
      const settle = (result: { ok: boolean; status?: number; message?: string; isModelError?: boolean }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.setupWaiter = null;
        resolve(result);
      };
      this.setupWaiter = settle;
      // S18 L4: connectLive may throw synchronously (a future SDK
      // change, or an injected connectLive) — without this the throw
      // rejects attemptConnect, escapes connectWithFailover/start()
      // uncaught, and server.ts exits(1) on the unhandled rejection.
      // Settle the attempt as failed instead, so failover proceeds
      // to the next key/model like any other connect failure.
      let liveConnect: Promise<LiveSessionHandle>;
      try {
        liveConnect = this.deps.connectLive({
          apiKey,
          model,
          config: this.liveConfig(),
          callbacks: {
            onopen: () => {
              /* socket open — setupComplete still pending */
            },
            onmessage: (msg) => {
              this.onLiveMessage(msg, settle, epoch);
            },
            onerror: (err) => {
              // R5 voice R5-1: a stale attempt's socket can still fire
              // after the failover loop moved on (its connectLive
              // promise never resolved, so no handle was ever stored
              // for the loop to close). Without this check its error
              // kills a healthy live call after ready.
              if (epoch !== this.setupEpoch) return;
              const classified = classifyLiveError(err);
              if (!this.ready) {
                settle({
                  ok: false,
                  status: classified.status,
                  message: classified.message,
                  ...(classified.isModelError ? { isModelError: true } : {}),
                });
              } else if (this.resumptionHandle && !this.reconnecting) {
                void this.reconnectLive('live-error');
              } else {
                this.sendToBrowser({
                  type: 'error',
                  code: 'live-error',
                  message: 'Live connection error — falling back to push-to-talk.',
                  fallback: 'push-to-talk',
                });
                void this.close('live-error');
              }
            },
            onclose: () => {
              // R5 voice R5-1: same stale-attempt guard as onerror —
              // a stale socket closing after ready must not silently
              // end the live call.
              if (epoch !== this.setupEpoch) return;
              if (!this.ready) {
                settle({ ok: false, message: 'Live connection closed before setup.' });
              } else if (!this.reconnecting) {
                void this.reconnectLive('live-closed');
              }
            },
          },
        });
      } catch (err: unknown) {
        const classified = classifyLiveError(err);
        settle({
          ok: false,
          status: classified.status,
          message: classified.message,
          ...(classified.isModelError ? { isModelError: true } : {}),
        });
        return;
      }
      void liveConnect
        .then((handle) => {
          // R3 voice R3-2: the connect may resolve AFTER close() ran
          // (the user taps End during the 20 s setup window, or the
          // watchdog fired) — storing the handle then would orphan the
          // upstream Live session: close() already ran, the failover
          // loop already exited, and nothing would ever close it.
          // Close a late handle at once instead of storing it.
          if (this.isClosed()) {
            try {
              handle.close();
            } catch {
              /* already closed */
            }
            return;
          }
          // R4 voice R4-1: the connect may resolve AFTER the failover
          // loop has moved on to a later attempt (the earlier attempt
          // failed via onerror while its socket stayed open) — storing
          // that stale handle would overwrite the current attempt's
          // live session. Close it at once instead of storing it.
          if (epoch !== this.setupEpoch) {
            try {
              handle.close();
            } catch {
              /* already closed */
            }
            return;
          }
          this.liveHandle = handle;
        })
        .catch((err: unknown) => {
          const classified = classifyLiveError(err);
          settle({
            ok: false,
            status: classified.status,
            message: classified.message,
            ...(classified.isModelError ? { isModelError: true } : {}),
          });
        });
    });
  }

  private onLiveMessage(
    msg: LiveInboundMessage,
    setupSettle: (result: { ok: boolean; status?: number; message?: string }) => void,
    // R5 voice R5-1: the firing attempt's epoch, captured in
    // attemptConnect. Omitted only by direct unit probes that drive
    // the session without an attempt (test-r3-memory) — those are
    // treated as the current attempt. When supplied and stale, the
    // message is dropped: after ready a stale socket's serverContent
    // would otherwise inject a phantom final model turn into the
    // live call and, via flushTurn, into the durable chat record.
    epoch?: number,
  ): void {
    if (epoch !== undefined && epoch !== this.setupEpoch) return;
    // MEM-L5: accumulate the provider's cumulative live usage — the
    // latest totals are the session's metered consumption.
    if (msg.usageMetadata) {
      const u = msg.usageMetadata;
      this.legUsage = {
        promptTokenCount: Math.max(this.legUsage.promptTokenCount, u.promptTokenCount ?? 0),
        responseTokenCount: Math.max(this.legUsage.responseTokenCount, u.responseTokenCount ?? 0),
        cachedContentTokenCount: Math.max(this.legUsage.cachedContentTokenCount, u.cachedContentTokenCount ?? 0),
        totalTokenCount: Math.max(this.legUsage.totalTokenCount, u.totalTokenCount ?? 0),
      };
      this.liveUsage = {
        promptTokenCount: this.usageBase.promptTokenCount + this.legUsage.promptTokenCount,
        responseTokenCount: this.usageBase.responseTokenCount + this.legUsage.responseTokenCount,
        cachedContentTokenCount: this.usageBase.cachedContentTokenCount + this.legUsage.cachedContentTokenCount,
        totalTokenCount: this.usageBase.totalTokenCount + this.legUsage.totalTokenCount,
      };
    }
    if (this.isClosed()) return;
    // Pass3 C08-M1: idle tracks REAL content only — an empty
    // serverContent frame or setupComplete must not reset it.
    {
      const sc0 = msg.serverContent;
      const hasContent = Boolean(sc0 && (
        sc0.inputTranscription?.text?.trim()
        || sc0.outputTranscription?.text?.trim()
        || (sc0.modelTurn?.parts ?? []).some((part) => part.inlineData?.data || part.text?.trim())
      ));
      if (hasContent) this.lastActivityAtMs = Date.now();
    }
    if (msg.sessionResumptionUpdate?.newHandle && msg.sessionResumptionUpdate.resumable !== false) {
      this.resumptionHandle = msg.sessionResumptionUpdate.newHandle;
    }
    if (msg.goAway && this.ready && !this.reconnecting) {
      // Pass2 B08-M2: honour timeLeft — reconnect near expiry, not
      // immediately mid-sentence. Parse '30s' / '1m30s' shapes;
      // reconnect 2 s before the deadline, immediately if unknown
      // or already inside that window.
      const raw = msg.goAway.timeLeft ?? '';
      const mins = /(\d+)\s*m/.exec(raw);
      const secs = /(\d+(?:\.\d+)?)\s*s/.exec(raw);
      const leftMs = (mins ? Number(mins[1]) * 60_000 : 0) + (secs ? Number(secs[1]) * 1000 : 0);
      const delayMs = leftMs > 2000 ? Math.min(leftMs - 2000, 10 * 60 * 1000) : 0;
      if (delayMs > 0 && !this.goAwayTimer) {
        this.goAwayTimer = setTimeout(() => {
          this.goAwayTimer = null;
          if (!this.isClosed() && this.ready && !this.reconnecting) void this.reconnectLive('live-goaway');
        }, delayMs);
        this.goAwayTimer.unref?.();
      } else if (delayMs === 0) {
        // Pass3 C08-L2: content riding in the same frame is
        // processed below first; reconnect after this message.
        queueMicrotask(() => {
          if (!this.isClosed() && this.ready && !this.reconnecting) void this.reconnectLive('live-goaway');
        });
      }
    }
    if (!this.ready) {
      // R4 voice R4-1: only the attempt currently awaiting setup may
      // complete it — compare the firing attempt's settle with the
      // current waiter. A bare truthiness check on setupWaiter accepts
      // a late setupComplete from an already-failed attempt (the SDK
      // flushes queued messages to onmessage even after the attempt
      // settled false), which would mark us live with no live session.
      if (msg.setupComplete && setupSettle === this.setupWaiter) {
        this.ready = true;
        this.state = 'live';
        this.clearWatchdog();
        // Pass2 B08-M2: a resumption reconnect's setupComplete must
        // not recordSuccess again — one call consumed 2-3 daily uses.
        if (this.leasedKey && !this.everReady) {
          // MEM-L4: consume the reservation held since connect — the
          // success is counted exactly once, not twice.
          const alreadyReserved = this.leasedKeyReserved;
          this.leasedKeyReserved = false;
          void this.deps.keyStore.recordSuccess(this.leasedKey, { alreadyReserved }).catch(() => undefined);
        }
        // Pass3 C08-M2: a successful resume resets the attempt
        // budget — two lifetime reconnects used to end long calls.
        if (this.everReady) this.resumeAttempts = 0;
        this.replayReconnectAudio();
        this.startLeaseHeartbeat();
        // A resumed session is already 'ready' client-side.
        if (!this.everReady) this.sendToBrowser({ type: 'ready' });
        this.everReady = true;
        setupSettle({ ok: true });
        // R2-P2-S18-L5: fall through — serverContent riding in the
        // SAME message as setupComplete is real content, not
        // pre-setup chatter; the old unconditional return dropped it.
      } else {
        return; // pre-setup chatter is ignored
      }
    }
    const sc = msg.serverContent;
    if (!sc) return;
    for (const part of sc.modelTurn?.parts ?? []) {
      if (part.inlineData?.data && part.inlineData.data.length <= 512 * 1024) {
        // Audit A20 C3: the client never entered `speaking` because the
        // server never sent it — emit it on the first model-audio part
        // of a turn so the call bar / barge-in can work.
        if (!this.speaking) {
          this.speaking = true;
          this.sendToBrowser({ type: 'speaking', speaking: true });
        }
        // Pass3 C08-L9: trust the provider mime rate, not a
        // hardcoded 24000 (a rate change played chipmunk/slow).
        const rateMatch = /rate=(\d+)/.exec(part.inlineData.mimeType ?? '');
        const parsedRate = rateMatch ? Number(rateMatch[1]) : VOICE_LIVE_OUTPUT_SAMPLE_RATE;
        this.sendToBrowser({
          type: 'audio',
          data: part.inlineData.data,
          mimeType: part.inlineData.mimeType ?? 'audio/pcm;rate=24000',
          sampleRate: parsedRate >= 8000 && parsedRate <= 48000 ? parsedRate : VOICE_LIVE_OUTPUT_SAMPLE_RATE,
        });
      }
      // R3 MEMORY M3: pending text is capped per turn (see
      // appendCappedTranscript) — the old `+=` grew without bound
      // while a turn never completed.
      if (part.text) {
        this.pendingAssistant = appendCappedTranscript(this.pendingAssistant, part.text);
      }
    }
    if (sc.inputTranscription?.text) {
      this.pendingUser = appendCappedTranscript(this.pendingUser, sc.inputTranscription.text);
      // Audit A20 user bar #2 (live call like Muse AI): the user's words
      // must appear in the UI AS they speak, not only when the turn
      // completes — emit the running turn as an interim transcript. The
      // final message (flushTurn, turnId-carrying) replaces it.
      this.sendToBrowser({ type: 'transcript', role: 'user', text: this.pendingUser.slice(-2000), final: false });
    }
    if (sc.outputTranscription?.text) {
      this.pendingAssistant = appendCappedTranscript(this.pendingAssistant, sc.outputTranscription.text);
      // Same live treatment for the model's reply text (bar #3): the
      // reply appears as it is spoken, then the final replaces it.
      this.sendToBrowser({ type: 'transcript', role: 'model', text: this.pendingAssistant.slice(-2000), final: false });
    }
    if (sc.interrupted) {
      // Barge-in: the client must stop playback; keep the partial turn.
      // No execution here: the user's sentence is not finished — its
      // fragment joins the turn's parts and executes at turnComplete.
      this.flushTurn(false);
      this.setSpeaking(false);
      this.sendToBrowser({ type: 'interrupted' });
    }
    if (sc.turnComplete) {
      this.flushTurn(true);
      this.setSpeaking(false);
      this.sendToBrowser({ type: 'turn-complete' });
    }
  }

  /** Emit a speaking transition only when the state actually changes. */
  private setSpeaking(speaking: boolean): void {
    if (this.speaking === speaking) return;
    this.speaking = speaking;
    this.sendToBrowser({ type: 'speaking', speaking });
  }

  /** Audit A20 M74: re-lease the held key every few minutes while live
   * so a long call never loses key exclusivity to another session. A
   * failed re-lease is best-effort — the Live socket itself keeps
   * working; only the exclusivity lapses. */
  private startLeaseHeartbeat(): void {
    this.stopLeaseHeartbeat();
    const interval = setInterval(() => {
      const key = this.leasedKey;
      if (!key || this.isClosed()) {
        this.stopLeaseHeartbeat();
        return;
      }
      void this.deps.keyStore.lease(key, this.holder).catch(() => undefined);
    }, this.deps.leaseHeartbeatMs);
    // Never keep the process alive for a dead session's timer.
    if (typeof interval.unref === 'function') interval.unref();
    this.leaseHeartbeat = interval;
  }

  private stopLeaseHeartbeat(): void {
    if (this.leaseHeartbeat) {
      clearInterval(this.leaseHeartbeat);
      this.leaseHeartbeat = null;
    }
  }

  /** Move the current turn's transcripts into the session transcript and
   * forward them to the browser as final transcript messages.
   *
   * Live-call execution (2026-12-03): `scheduleTask` is true only at
   * turnComplete — the user's sentence is finished. The flushed user
   * fragments (this turn's parts, including any barge-in fragment) are
   * joined into the one task text and handed to `executeTurn` on the
   * serial turn queue; a barge-in flush only banks its fragment.
   * The assistant side marks a delivery: when a task result was injected
   * into the Live session, the model's next final turn is the spoken
   * delivery of that result, and the close-time save skips it (the
   * orchestrator already saved the full result). */
  private flushTurn(scheduleTask = false): void {
    // R2-P2-S18-M5: snapshot the intent-gate inputs NOW, at flush
    // time — history BEFORE this turn (excluding its barge-in
    // fragments and everything after them), calledAnyTool, and the
    // conversation. Reading them at dequeue time (the old code)
    // included the current "হ্যাঁ" plus the model's ack and any later
    // turns spoken while a previous build ran, so the mid-task
    // confirmation check never saw the model's earlier question at
    // the end of history, and a mid-call config switch re-homed a
    // queued turn.
    const gateSnapshot = scheduleTask
      ? {
          history: this.buildHistoryForGate(this.currentUserTurnParts[0]?.seq),
          calledAnyTool: this.calledAnyTool,
          conversationId: this.conversationId,
        }
      : null;
    const user = truncateTranscriptLine(this.pendingUser.trim());
    const assistant = truncateTranscriptLine(this.pendingAssistant.trim());
    this.pendingUser = '';
    this.pendingAssistant = '';
    if (user) {
      this.turnSeq += 1;
      this.userLines.push(user);
      this.userLineSeq.push(this.turnSeq);
      // R2 MEMORY F9: cap the transcript (see VOICE_LIVE_MAX_TRANSCRIPT_TURNS).
      if (this.userLines.length > VOICE_LIVE_MAX_TRANSCRIPT_TURNS) {
        const drop = this.userLines.length - VOICE_LIVE_MAX_TRANSCRIPT_TURNS;
        this.userLines.splice(0, drop);
        this.userLineSeq.splice(0, drop);
      }
      // Audit A20 M77: every final transcript carries its dedupe key
      // (R1 voice H1: with the per-session turn counter, so a repeated
      // identical utterance is a new turn, not a replay).
      this.sendToBrowser({ type: 'transcript', role: 'user', text: user, final: true, turnId: voiceTurnId(this.id, 'user', user, this.turnSeq) });
      // Pass3 C08-M7: byte-cap banked fragments keeping the
      // BEGINNING (the old count cap dropped the head of the task).
      {
        const banked = this.currentUserTurnParts.reduce((n, part) => n + part.text.length, 0);
        const room = 16_000 - banked;
        if (room > 0) {
          this.currentUserTurnParts.push({
            text: user.length > room ? `${user.slice(0, room)} …[spoken task truncated]` : user,
            seq: this.turnSeq,
          });
        }
      }
    }
    if (assistant) {
      this.turnSeq += 1;
      this.assistantLines.push(assistant);
      this.assistantLineSeq.push(this.turnSeq);
      if (this.assistantLines.length > VOICE_LIVE_MAX_TRANSCRIPT_TURNS) {
        const drop = this.assistantLines.length - VOICE_LIVE_MAX_TRANSCRIPT_TURNS;
        this.assistantLines.splice(0, drop);
        this.assistantLineSeq.splice(0, drop);
      }
      this.sendToBrowser({ type: 'transcript', role: 'model', text: assistant, final: true, turnId: voiceTurnId(this.id, 'model', assistant, this.turnSeq) });
      // R2-P1-S18-M2 + R2-P2-S18-M1/L1 + R2-P3-S18-L1: while a
      // delivery token is pending, every flushed assistant fragment
      // is part of that spoken delivery (the orchestrator already
      // saved the full result), so mark THIS turn's sequence
      // delivered — including a barge-in partial and the fragment
      // flushed by close() at hang-up, which used to double-record.
      // Only a turnComplete flush (scheduleTask) may CONSUME the
      // oldest token (remove it, clear ITS stale timer): a barge-in
      // partial must not spend the mark, or the resumed remainder
      // would double-record instead. A second injection made while
      // this one was pending still gets its own delivery marked.
      if (this.deliveryQueue.length > 0) {
        this.deliveredAssistantSeqs.add(this.turnSeq);
        if (scheduleTask) {
          const token = this.deliveryQueue.shift();
          if (token?.timer !== undefined) clearTimeout(token.timer);
        }
      }
    }
    if (scheduleTask && this.currentUserTurnParts.length > 0) {
      const parts = this.currentUserTurnParts;
      this.currentUserTurnParts = [];
      const taskText = parts.map((part) => part.text).join(' ').trim();
      // Pass2 B08-M4: cap queued spoken turns — speaking many tasks
      // during one long build queued them all to run after hangup.
      if (taskText && this.deps.executeTurn && this.state === 'live' && gateSnapshot && this.queuedVoiceTurns >= 3) {
        this.sendToBrowser({ type: 'status', message: 'Too many spoken tasks are already queued — wait for the current one.' });
        // Pass3 C08-M7: the model already acked — tell the user by
        // voice too, not only a status line they may never see.
        if (this.liveHandle) {
          const token: { timer: ReturnType<typeof setTimeout> | undefined } = { timer: undefined };
          token.timer = setTimeout(() => {
            const idx = this.deliveryQueue.indexOf(token);
            if (idx >= 0) this.deliveryQueue.splice(idx, 1);
          }, this.deps.deliveryStaleMs);
          if (typeof token.timer.unref === 'function') token.timer.unref();
          this.deliveryQueue.push(token);
          try {
            this.liveHandle.sendClientContent({
              turns: [{ role: 'user', parts: [{ text: '[সার্ভার: অনেক কাজ ইতিমধ্যে লাইনে আছে, এই কাজটি নেওয়া হয়নি — ব্যবহারকারীকে মুখে সংক্ষেপে বাংলায় জানাও, বর্তমান কাজ শেষ হলে আবার বলতে বলো।]' }] }],
              turnComplete: true,
            });
          } catch {
            const idx = this.deliveryQueue.indexOf(token);
            if (idx >= 0) this.deliveryQueue.splice(idx, 1);
            if (token.timer !== undefined) clearTimeout(token.timer);
          }
        }
      } else if (taskText && this.deps.executeTurn && this.state === 'live' && gateSnapshot) {
        this.queuedVoiceTurns += 1;
        // R2-P2-S18-M2: mark the parts executed at ACCEPTANCE, not
        // after execute() resolves — ending the call mid-build is
        // the normal way to leave a long task, and the close-time
        // save must skip a turn the orchestrator will save itself.
        // runVoiceTurn unmarks on casual / not-saved outcomes (and
        // late-saves if close already computed its transcript).
        for (const part of parts) this.executedUserSeqs.add(part.seq);
        // Fire-and-forget on the serial queue: a long build must never
        // block the Live message loop, and a second task waits behind it.
        this.turnQueue = this.turnQueue
          .then(async () => {
            this.queuedVoiceTurns = Math.max(0, this.queuedVoiceTurns - 1);
            this.runningVoiceTurn = true;
            try {
            // Pass2 B08-M4: a queued (not yet started) turn does not
            // execute after hangup — the RUNNING turn finishing is
            // the documented behaviour, queued ones are dropped and
            // their user lines unmarked/late-saved like casual turns.
            if (this.isClosed()) {
              for (const part of parts) this.executedUserSeqs.delete(part.seq);
              if (this.closeTranscriptComputed) {
                const userText = parts.map((part) => part.text).join('\n');
                await this.deps.recorder.saveTurn(gateSnapshot.conversationId, userText, '').catch(() => undefined);
                await this.deps.recorder.recordTurn(gateSnapshot.conversationId, userText, '', this.ownerKey, this.resolvedGoogleSub ?? null).catch(() => undefined);
              }
              return;
            }
            await this.runVoiceTurn(taskText, parts, gateSnapshot);
            } finally { this.runningVoiceTurn = false; }
          })
          .catch((err: unknown) => {
            console.error('[voice-live] Voice turn failed:', err);
          });
      }
    }
  }

  /** History for the intent gate: the call's turns so far, in true
   * chronological order (S18 L2: the two sides are appended
   * independently — barge-ins add user-only lines, deliveries add
   * assistant-only lines, a model greeting adds an assistant line
   * with no user line — so the old index-interleaving misordered
   * them and a stale model question could sort after the user's
   * later answer, flipping the mid-task confirmation check). Each
   * line carries the turn sequence it was flushed with, so the merge
   * below restores call order. Capped to the last 12 turns; only the
   * mid-task confirmation check reads it. */
  private buildHistoryForGate(beforeSeq?: number): HistoryTurn[] {
    const turns: { seq: number; role: 'user' | 'model'; text: string }[] = [];
    this.userLines.forEach((text, i) => {
      const seq = this.userLineSeq[i] ?? 0;
      // R2-P2-S18-M5: history is what came BEFORE the current turn.
      if (beforeSeq !== undefined && seq >= beforeSeq) return;
      turns.push({ seq, role: 'user', text });
    });
    this.assistantLines.forEach((text, i) => {
      const seq = this.assistantLineSeq[i] ?? 0;
      if (beforeSeq !== undefined && seq >= beforeSeq) return;
      turns.push({ seq, role: 'model', text });
    });
    turns.sort((a, b) => a.seq - b.seq);
    return turns.slice(-12).map(({ role, text }) => ({ role, parts: [{ text }] }));
  }

  /** Forward one progress event from an executed turn to the browser, so
   * a voice turn's work is visible exactly like a typed turn's: the
   * browser tab opens, the preview appears, and the call bar shows what
   * the agent is doing. Text/done/usage events are the turn's result —
   * they are spoken back, not forwarded as status. */
  private forwardTurnEvent(ev: VoiceTurnEvent): void {
    if (this.isClosed()) return;
    if (ev.type === 'live_browser' && typeof ev.sessionId === 'string' && ev.sessionId) {
      this.sendToBrowser({
        type: 'live_browser',
        sessionId: ev.sessionId,
        ...(typeof ev.url === 'string' && ev.url ? { url: ev.url } : {}),
        ...(ev.createdOnSecondary === true ? { createdOnSecondary: true } : {}),
      });
      return;
    }
    if (ev.type === 'preview_ready' && typeof ev.url === 'string' && ev.url) {
      this.sendToBrowser({
        type: 'preview_ready',
        url: ev.url,
        ...(typeof ev.html === 'string' && ev.html && ev.html.length <= 256_000 ? { html: ev.html } : {}),
        ...(typeof ev.sessionId === 'string' && ev.sessionId ? { sessionId: ev.sessionId } : {}),
      });
      return;
    }
    if (ev.type === 'action' && typeof ev.action === 'string' && ev.action) {
      const message = ev.action.slice(0, 120);
      if (message && message !== this.lastActionStatus) {
        this.lastActionStatus = message;
        this.sendToBrowser({ type: 'status', message });
      }
    }
  }

  /** Execute one spoken turn and speak the result back.
   *
   * `parts` are the flushed user fragments of this turn — each one
   * was marked executed (by its turnSeq) at acceptance in flushTurn
   * (R2-P2-S18-M2), so the close-time transcript save skips them
   * even when the call ends mid-task. Casual turns return
   * handled:false and nothing is spoken back: the Live model
   * already answered those by voice — the acceptance mark is then
   * removed (late-saving the user line if close already ran).
   * `gate` is the flush-time snapshot (R2-P2-S18-M5).
   *
   * The result is injected into the Live session as client content, so
   * the model SPEAKS it and its transcription lands in chat like any
   * other model reply — no second transcript message is sent, so the
   * chat never shows the result twice. If the call already ended, the
   * injection is skipped: the result is still in chat history from the
   * orchestrator's own save. */
  private async runVoiceTurn(
    taskText: string,
    parts: Array<{ text: string; seq: number }>,
    gate: { history: HistoryTurn[]; calledAnyTool: boolean; conversationId: string },
  ): Promise<void> {
    const execute = this.deps.executeTurn;
    if (!execute) return;
    let outcome: VoiceTurnOutcome;
    try {
      outcome = await execute({
        text: taskText,
        conversationId: gate.conversationId,
        ownerKey: this.ownerKey,
        googleSub: this.resolvedGoogleSub ?? null,
        history: gate.history,
        calledAnyTool: gate.calledAnyTool,
        onEvent: (ev) => {
          this.forwardTurnEvent(ev);
        },
      });
    } catch (err: unknown) {
      // R2-P2-S18-M4: an executor throw is a PRE-SAVE failure (the
      // intent gate rethrows coded key-pool/identity read failures
      // before anything ran or was saved). Speak the honest plain
      // message for the coded cases and mark the turn not-saved so
      // the user line stays in the record — the old code marked it
      // executed and the spoken turn vanished.
      console.error('[voice-live] Voice turn execution failed:', err);
      outcome = {
        handled: true,
        saved: false,
        error: isKeyPoolReadFailed(err)
          ? 'Could not read your key pool — please try again.'
          : isGoogleIdentityReadError(err)
            ? 'Could not verify your sign-in — please try again.'
            : 'কাজটি করতে গিয়ে সমস্যা হয়েছে।',
      };
    }
    if (!outcome.handled || outcome.saved === false) {
      // Casual, or failed before the orchestrator took it: the
      // acceptance mark (R2-P2-S18-M2) must come off so the
      // close-time save keeps the user line. If close already
      // computed its transcript, that save excluded the line — save
      // it late, into the conversation the turn was spoken in.
      for (const part of parts) this.executedUserSeqs.delete(part.seq);
      if (this.closeTranscriptComputed) {
        const userText = parts.map((part) => part.text).join('\n');
        try {
          await this.deps.recorder.saveTurn(gate.conversationId, userText, '');
        } catch (err) {
          console.error('[voice-live] Failed to late-save voice turn to chat history:', err);
        }
        try {
          await this.deps.recorder.recordTurn(gate.conversationId, userText, '', this.ownerKey, this.resolvedGoogleSub ?? null);
        } catch (err) {
          console.error('[voice-live] Failed to late-record voice turn in per-chat memory:', err);
        }
      }
      if (!outcome.handled) return;
      // handled + not-saved: fall through to speak the error.
    }
    // R2-P1-S18-L2: only a turn that completed without error counts
    // as having run a tool — an errored turn ran none, and counting
    // it would misroute the next casual "হ্যাঁ" into the agent loop.
    if (!outcome.error) this.calledAnyTool = true;
    const body = (outcome.error ? outcome.error : outcome.text || '').trim();
    if (!this.isClosed() && this.liveHandle && body) {
      // Cap the spoken injection: the full text lives in chat history
      // (the orchestrator saved the turn); the voice reply stays short.
      const spoken = body.slice(0, 2000);
      const prefix = outcome.error
        ? '[সার্ভারের কাজটি হয়নি — কারণটা এখন ব্যবহারকারীকে মুখে জানাও, সংক্ষেপে, বাংলায়।]\n'
        : '[সার্ভারের কাজের ফল — এটা এখন ব্যবহারকারীকে মুখে জানাও, সংক্ষেপে, বাংলায়, ১-৩ বাক্যে। নতুন কাজ শুরু করো না, নতুন প্রতিশ্রুতি দিও না।]\n';
      // R2-P1-S18-M2 + R2-P2-S18-M1: one delivery TOKEN per
      // injection, with a stale timer bound to that token — a
      // delivery the model never speaks stops claiming a later
      // assistant turn once ITS timer fires, and a flushed delivery
      // clears its own timer so it can never steal a later mark.
      const token: { timer: ReturnType<typeof setTimeout> | undefined } = { timer: undefined };
      token.timer = setTimeout(() => {
        const idx = this.deliveryQueue.indexOf(token);
        if (idx >= 0) this.deliveryQueue.splice(idx, 1);
      }, this.deps.deliveryStaleMs);
      if (typeof token.timer.unref === 'function') token.timer.unref();
      this.deliveryQueue.push(token);
      try {
        this.liveHandle.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: `${prefix}${spoken}` }] }],
          turnComplete: true,
        });
      } catch {
        const idx = this.deliveryQueue.indexOf(token);
        if (idx >= 0) this.deliveryQueue.splice(idx, 1);
        if (token.timer !== undefined) clearTimeout(token.timer);
      }
    }
    // R2-P2-S18-M7: a timeout outcome was spoken above, but the
    // underlying turn may still be running — keep the serial queue
    // blocked until it actually settles, so the next spoken turn
    // never starts a second orchestrated turn in this conversation.
    if (outcome.stillRunning) {
      await outcome.stillRunning.catch(() => undefined);
    }
  }

  // -- browser messages ------------------------------------------------------
  handleBrowserMessage(data: unknown): void {
    if (this.isClosed()) return;
    let msg: unknown;
    try {
      msg = JSON.parse(String(data));
    } catch {
      // Pass1 A08-04: bad-message spam is bounded — error replies
      // were an unbounded reflection loop.
      const nowMs = Date.now();
      this.badMessageWindow = this.badMessageWindow.filter((t) => nowMs - t < 10_000);
      this.badMessageWindow.push(nowMs);
      if (this.badMessageWindow.length > 20) {
        void this.close('bad-message-flood');
        return;
      }
      this.sendToBrowser({ type: 'error', code: 'bad-message', message: 'Expected a JSON message.' });
      return;
    }
    // Pass2 B08-M6: one inbound frame-rate window for ALL frame
    // types — valid-JSON floods (incl. config reflection) were
    // unthrottled. Legit mic audio is ~10 frames/s; 300/10 s is
    // generous headroom. Over-rate frames drop silently (no
    // reflection), except a sustained flood closes the session.
    {
      // Pass3 C08-L7: end/mute always process, even over the window
      // (a flooded client could not hang up or mute).
      const frameType = isRecord(msg) ? msg.type : undefined;
      if (frameType !== 'end' && frameType !== 'mute') {
        const nowMs = Date.now();
        this.inboundFrameWindow = this.inboundFrameWindow.filter((t) => nowMs - t < 10_000);
        this.inboundFrameWindow.push(nowMs);
        if (this.inboundFrameWindow.length > 600) {
          void this.close('frame-flood');
          return;
        }
        if (this.inboundFrameWindow.length > 300) return;
      }
    }
    if (!isRecord(msg)) return;
    switch (msg.type) {
      case 'config': {
        // Pass1 A08-08: no mid-call switch — re-homing after turns
        // were spoken splits the transcript. But `ready` alone must
        // not refuse the FIRST config: the Live connect starts
        // during the upgrade, before the client sees `open` and
        // sends this frame, so setupComplete can win the race and
        // the call silently re-homed to voice-<pairing> (flaky
        // test-voice-e2e). Lock only once a conversation actually
        // bound, or a turn is pending/spoken.
        if ((this.ready && this.conversationBound)
          || this.turnSeq > 0 || this.pendingUser || this.pendingAssistant) {
          // Pass3 C08-L7: status reply rate-limited (reflection).
          const nowMs = Date.now();
          if (nowMs - this.lastConfigStatusAtMs >= 10_000) {
            this.lastConfigStatusAtMs = nowMs;
            this.sendToBrowser({ type: 'status', message: 'The call conversation is already fixed for this call.' });
          }
          break;
        }
        if (typeof msg.conversationId === 'string' && msg.conversationId.trim()) {
          const requestedId = msg.conversationId;
          // Pass3 C08-L3 made this config frame the ONLY carrier of
          // the conversation id, so the bind must not lose a race
          // with `ready`: a same-pairing chat binds synchronously
          // here (even when setupComplete already landed, as long
          // as nothing bound yet and no turn was spoken); the async
          // uid-recovery path below may still apply after ready on
          // the same terms.
          const syncBound = bindVoiceConversationId(requestedId, this.ownerKey);
          if (syncBound !== null) {
            this.conversationId = syncBound;
            this.requestedConversationId = requestedId;
            this.conversationBound = true;
            break;
          }
          void bindVoiceConversationIdAsync(requestedId, this.ownerKey, {
            uid: this.resolvedGoogleSub ?? null,
            isAdmin: false,
          }).then((bound) => {
            if (this.isClosed() || this.turnSeq > 0 || this.pendingUser || this.pendingAssistant) return;
            // A later config (or the start() re-bind) already bound
            // a different conversation while this proof ran — the
            // stale async result must not overwrite it.
            if (this.conversationBound && this.requestedConversationId !== requestedId) return;
            if (bound === null) {
              this.sendToBrowser({ type: 'status', message: 'That voice conversation belongs to another browser — this call stays in its own conversation.' });
            } else {
              this.conversationId = bound;
              this.requestedConversationId = requestedId;
              this.conversationBound = true;
            }
          }).catch(() => undefined);
        }
        break;
      }
      case 'audio': {
        if (this.muted) break; // R1 voice M1: muted — drop, never relay
        if (typeof msg.data !== 'string' || !msg.data) break;
        if (this.state !== 'live' || !this.liveHandle) {
          // Pass2 B08-M2: buffer mic audio across a resumption
          // reconnect (bounded ~5 s) instead of silently dropping it.
          if (this.reconnecting && msg.data.length <= MAX_AUDIO_CHUNK_B64_CHARS
            && this.reconnectAudioBytes + msg.data.length <= 256 * 1024) {
            this.reconnectAudioBuffer.push(msg.data);
            this.reconnectAudioBytes += msg.data.length;
            this.lastActivityAtMs = Date.now();
          }
          break;
        }
        // R2-P1-S18-L3: bound the ENCODED length before decoding — a
        // huge data string used to be fully decoded into a buffer
        // before the oversize check ran — and reject malformed base64
        // up front (Buffer.from never throws on it; it silently drops
        // bad characters, so garbage decoded to garbage audio).
        if (msg.data.length > MAX_AUDIO_CHUNK_B64_CHARS) break;
        // Pass2 B08-M6: consult the byte-rate bucket on the ENCODED
        // length BEFORE regex/decode — malformed/oversize floods
        // cost full parse+regex+decode with no accounting.
        {
          const nowMs = Date.now();
          const refill = ((nowMs - this.audioBucketAtMs) / 1000) * this.deps.audioBytesPerSecond;
          this.audioBucketBytes = Math.min(128 * 1024, this.audioBucketBytes + refill);
          this.audioBucketAtMs = nowMs;
          const estimatedBytes = Math.floor((msg.data.length * 3) / 4);
          if (estimatedBytes > this.audioBucketBytes) break;
          this.audioBucketBytes -= estimatedBytes;
        }
        if (msg.data.length % 4 !== 0 || !BASE64_SHAPE.test(msg.data)) break;
        let buf: Buffer;
        try {
          buf = Buffer.from(msg.data, 'base64');
        } catch {
          break;
        }
        if (buf.length === 0 || buf.length > MAX_AUDIO_CHUNK_BYTES) break;
        // Pass3 C08-M1: only speech-level audio resets idle — a
        // silent mic streaming frames kept calls alive forever.
        {
          let sum = 0;
          const samples = Math.floor(buf.length / 2);
          const step = Math.max(1, Math.floor(samples / 512));
          let counted = 0;
          for (let i = 0; i + 1 < buf.length; i += step * 2) {
            const v = buf.readInt16LE(i) / 32768;
            sum += v * v;
            counted += 1;
          }
          const rms = counted > 0 ? Math.sqrt(sum / counted) : 0;
          if (rms >= 0.01) this.lastActivityAtMs = Date.now();
        }
        try {
          this.liveHandle.sendRealtimeInput({
            audio: { data: buf.toString('base64'), mimeType: `audio/pcm;rate=${VOICE_LIVE_INPUT_SAMPLE_RATE.toString()}` },
          });
        } catch {
          /* a failed send surfaces as a Live error/close via callbacks */
        }
        break;
      }
      case 'mute': {
        const nowMs = Date.now();
        this.controlWindow = this.controlWindow.filter((t) => nowMs - t < 10_000);
        this.controlWindow.push(nowMs);
        if (this.controlWindow.length > 60) break;
        // R1 voice M1: the client sends this on toggle AND on
        // re-connect while still muted — the flag gates the audio case
        // above, so a muted mic never reaches the Live session.
        if (typeof msg.muted === 'boolean') {
          this.muted = msg.muted;
          // Pass3 C08-M1: mute toggle is not activity.
        }
        break;
      }
      case 'end': {
        void this.close('client-ended');
        break;
      }
      default:
        // R2 voice N5: there is deliberately NO { type: 'text' } case
        // here — no client sends it (LiveClientMessage has no text
        // variant), and a typed message sent this way would reach the
        // model without ever landing in pendingUser/userLines, so the
        // server record would miss it. If a typed-during-call path is
        // ever wanted, it needs a client sendText + a pendingUser
        // append together — do not re-add the bare case.
        break;
    }
  }

  // -- teardown (every path releases the lease) -------------------------------
  private async failSetup(code: string, message: string): Promise<void> {
    if (this.isClosed()) return;
    this.clearWatchdog();
    await this.releaseLease();
    this.sendToBrowser({ type: 'error', code, message: scrubKeyMaterial(message), fallback: 'push-to-talk' });
    await this.close('setup-failed');
  }

  private async releaseLease(): Promise<void> {
    const key = this.leasedKey;
    this.leasedKey = null;
    if (!key) return;
    try {
      await this.deps.keyStore.release(key, this.holder);
    } catch (err) {
      // Never log the key value; the holder identifies the session.
      console.error('[voice-live] Failed to release key lease for', this.holder, err);
    }
  }

  private sendToBrowser(msg: Record<string, unknown>): void {
    try {
      if (this.socket.readyState !== WebSocket.OPEN) return;
      // R2-P3-S18-M1: drop disposable audio behind a stalled client
      // instead of queueing it unboundedly in `ws`. Only audio is
      // droppable — transcripts, status and errors always go out.
      if (
        msg.type === 'audio'
        && this.socket.bufferedAmount > VOICE_LIVE_MAX_BUFFERED_AUDIO_BYTES
      ) return;
      // Pass1 A08-11: interim transcripts are disposable under
      // backpressure; a hopelessly stalled socket is terminated
      // instead of queueing finals/status/previews without bound.
      if (
        msg.type === 'transcript' && msg.final === false
        && this.socket.bufferedAmount > 256 * 1024
      ) return;
      if (this.socket.bufferedAmount > 8 * 1024 * 1024 && msg.type !== 'ended') {
        const sock = this.socket as unknown as { terminate?: () => void };
        try { sock.terminate?.(); } catch { /* gone */ }
        void this.close('client-too-slow');
        return;
      }
      // C23-M4: transcripts/status are model text — scrub before the
      // browser (audio frames carry no text and skip the cost).
      this.socket.send(JSON.stringify(msg.type === 'audio' ? msg : scrubDeep(msg)));
    } catch {
      /* socket going away — close() handles teardown */
    }
  }

  /**
   * Idempotent close from ANY path (client disconnect, End, Live close,
   * watchdog, shutdown). Cancels the Live session, releases the key lease,
   * records the transcript, then closes the browser socket.
   */
  /** MEM-L5: meter the live call. The Live socket's audio tokens are
   * real model consumption — without this the Usage tab showed nothing
   * for live calls (they read as free). Provider-reported cumulative
   * totals when the socket sent usageMetadata; otherwise a transcript
   * estimate, explicitly labelled estimated so it never reads as a
   * measured number. Only for calls that actually went live — a
   * failed setup consumed no live tokens. */
  private recordLiveCallUsage(): void {
    // Pass3 C08-M3: everReady, not ready — a call ending during a
    // reconnect (ready=false) lost its usage row.
    if (!this.everReady) return;
    const model = this.connectedModel ?? this.deps.models[0] ?? 'gemini-3.8-flash';
    const u = newTurnUsage(this.conversationId);
    if (this.liveUsage && (this.liveUsage.promptTokenCount > 0 || this.liveUsage.responseTokenCount > 0)) {
      const { promptTokenCount, responseTokenCount, cachedContentTokenCount } = this.liveUsage;
      addLlmStep(u, {
        kind: 'llm',
        model,
        tier: costTierOfModel(model),
        promptTokens: promptTokenCount,
        completionTokens: responseTokenCount,
        cachedTokens: cachedContentTokenCount,
        estimated: false,
        note: 'live-call',
      });
    } else {
      // The provider sent no usageMetadata for this call — estimate
      // from the transcript and label it, rather than recording zero
      // (zero would claim the call was free).
      addLlmStep(u, {
        kind: 'llm',
        model,
        tier: costTierOfModel(model),
        promptTokens: estimateTokens(this.userLines.join('\n')),
        completionTokens: estimateTokens(this.assistantLines.join('\n')),
        estimated: true,
        note: 'live-call (provider sent no usageMetadata — transcript estimate)',
      });
    }
    try {
      recordTurnUsage(this.conversationId, usageTotals(u), undefined, {
        googleSub: this.resolvedGoogleSub ?? null,
        owner: this.ownerKey,
      });
    } catch {
      // Usage recording must never fail the close.
    }
  }

  async close(reason: string): Promise<void> {
    if (this.state === 'closed') return;
    this.state = 'closed';
    if (this.goAwayTimer) { clearTimeout(this.goAwayTimer); this.goAwayTimer = null; }
    this.reconnectAudioBuffer = [];
    this.reconnectAudioBytes = 0;
    this.clearWatchdog();
    this.clearSessionBounds();
    this.stopLeaseHeartbeat();
    // Unblock a connect attempt still awaiting setup, so the loop exits
    // promptly instead of waiting out its timer.
    const waiter = this.setupWaiter;
    this.setupWaiter = null;
    waiter?.({ ok: false, message: 'Session closed.' });
    // Flush the in-progress turn so a mid-turn disconnect keeps its words.
    // R2-P3-S18-L1: flush BEFORE clearing the delivery queue — a
    // delivery in progress at hang-up is exactly the flushed
    // fragment, and flushTurn marks it delivered while its token is
    // still pending (the old clear-first order left it unmarked, so
    // it double-recorded on top of the orchestrator's saved result).
    // The queue is then cleared with its timers; nothing after close
    // may claim a later turn (there is none).
    this.flushTurn();
    for (const token of this.deliveryQueue) {
      if (token.timer !== undefined) clearTimeout(token.timer);
    }
    this.deliveryQueue = [];
    // MEM-L4: refund an unconsumed reservation — the user can end the
    // call during the "Connecting…" window, after the reserve but before
    // the ready branch consumes it (the setup waiter above settles the
    // in-flight attempt as failed, and the failover loop's own refund
    // block then sees the flag already cleared — the check-and-clear
    // here is synchronous, so the two paths can never double-refund).
    if (this.leasedKeyReserved && this.leasedKey) {
      this.leasedKeyReserved = false;
      const keyToRefund = this.leasedKey;
      await this.deps.keyStore.refundDailyUse?.(keyToRefund).catch(() => undefined);
    }
    const handle = this.liveHandle;
    this.liveHandle = null;
    try {
      handle?.close();
    } catch {
      /* already closed */
    }
    await this.releaseLease();
    // Live-call execution (2026-12-03): turns the orchestrator already
    // saved (executed user turns + the spoken delivery of their results)
    // are skipped here — the server record must never hold the same turn
    // twice. When every line was executed, both strings are empty and no
    // second save happens at all; the orchestrator's saves stand.
    // R2-P1-S18-M1: the skip is by turn sequence, so a genuine repeat
    // of an executed text (a later casual "হ্যাঁ") is still saved.
    // R2-P2-S18-M2: from here the close save's contents are fixed —
    // a still-running voice turn resolving casual/not-saved after
    // this point late-saves its own user line (see runVoiceTurn).
    this.closeTranscriptComputed = true;
    const userText = this.userLines
      .filter((_line, i) => !this.executedUserSeqs.has(this.userLineSeq[i] ?? -1))
      .join('\n');
    const assistantText = this.assistantLines
      .filter((_line, i) => !this.deliveredAssistantSeqs.has(this.assistantLineSeq[i] ?? -1))
      .join('\n');
    if (userText || assistantText) {
      try {
        await this.deps.recorder.saveTurn(this.conversationId, userText, assistantText);
      } catch (err) {
        console.error('[voice-live] Failed to save voice turn to chat history:', err);
      }
      try {
        // Audit A20 H35: forward the session owner so the merge branch's
        // recordChatTurn accepts the turn for a paired owner (no owner
        // defaults to 'legacy' and is silently refused).
        await this.deps.recorder.recordTurn(this.conversationId, userText, assistantText, this.ownerKey, this.resolvedGoogleSub ?? null);
      } catch (err) {
        console.error('[voice-live] Failed to record voice turn in per-chat memory:', err);
      }
    }
    // MEM-L5: meter the live call's token consumption (provider totals
    // when reported, transcript estimate otherwise) before the socket
    // closes — the Usage tab must show the call, not silence.
    this.recordLiveCallUsage();
    try {
      if (this.socket.readyState === WebSocket.OPEN) {
        this.sendToBrowser({ type: 'ended', reason });
        this.socket.close(1000, reason);
      } else if (
        this.socket.readyState === WebSocket.CONNECTING ||
        this.socket.readyState === WebSocket.CLOSING
      ) {
        try {
          this.socket.close(1000, reason);
        } catch {
          /* already closing */
        }
      }
    } catch {
      /* socket already gone */
    }
  }
}

// ---------------------------------------------------------------------------
// Mounting on the existing http server.
// ---------------------------------------------------------------------------
const liveSessions = new Set<VoiceLiveSession>();
/** Pass1 A08-03 + Pass2 B01-L4/B28-H3/B07-M2: per-IP voice upgrade
 * attempts in a bounded bucket; IP = socket address or proxy-appended
 * LAST XFF hop when a proxy is trusted (first entry is caller-supplied).
 * Pending upgrades awaiting registry/gate are also capped. */
const voiceUpgradeBuckets = new SlidingWindowBuckets(2000);
export const VOICE_UPGRADE_HITS_MAX_ENTRIES = 1000;
let pendingVoiceUpgrades = 0;
export const VOICE_UPGRADE_MAX_PENDING = 20;
const attachedServers = new WeakMap<object, { closeAll(): Promise<void>; activeCount(): number }>();

export function activeVoiceLiveCount(): number {
  return liveSessions.size;
}

export async function closeAllVoiceLiveSessions(): Promise<void> {
  await Promise.all([...liveSessions].map((s) => s.close('server-shutdown')));
}

/** R2 L-4: close only one pairing's live sessions (pairing revoke).
 * Revoke only ever names a real pairing id, never the legacy owner,
 * so this cannot close the owner's sessions by accident. */
export async function closeVoiceLiveSessionsForOwner(ownerKey: string): Promise<void> {
  const target = ownerKeyForPairing(ownerKey);
  const mine = [...liveSessions].filter((s) => s.getOwnerKey() === target);
  await Promise.all(mine.map((s) => s.close('pairing-revoked')));
}

/**
 * Attach WS /api/voice/live to the existing httpServer (same port, dev +
 * prod). Uses `noServer: true` + a manual 'upgrade' listener that ONLY
 * handles this path and returns otherwise — the design doc's
 * `new WebSocketServer({ server, path })` would 400-abort every other
 * upgrade, which breaks Vite HMR in dev (HMR shares this same server).
 * Attaching twice to the same server is a no-op returning the first handle.
 */
export function attachVoiceLive(
  httpServer: http.Server,
  options: VoiceLiveOptions = {},
): { closeAll(): Promise<void>; activeCount(): number } {
  const existing = attachedServers.get(httpServer);
  if (existing) return existing;
  const deps = resolveDeps(options);
  const wss = new WebSocketServer({ noServer: true, maxPayload: VOICE_LIVE_WS_MAX_PAYLOAD_BYTES });
  const handleVoiceUpgrade = async (req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    let pathname = '';
    let conversationId: string | undefined;
    try {
      const url = new URL(req.url || '', 'http://localhost');
      pathname = url.pathname;
      conversationId = url.searchParams.get('conversationId') || undefined;
    } catch {
      try {
        socket.destroy();
      } catch {
        /* already destroyed */
      }
      return;
    }
    if (pathname !== VOICE_LIVE_PATH) return; // not ours — Vite HMR etc.
    // Pass3 C01-H1: claim synchronously so the unknown-upgrade
    // fallback (registered last) never destroys our socket.
    claimUpgradeSocket(socket);
    // Pass1 A08-03/05: non-retryable rejections are ACCEPTED upgrades
    // with a pre-close coded error (like pool-full) — a bare 403 is
    // indistinguishable from a sleeping server and the client burned
    // ~50 s of wake-retries without ever seeing the reason.
    const rejectCoded = (code: string, message: string): void => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        try {
          ws.send(JSON.stringify({ type: 'error', code, message, fallback: 'push-to-talk' }));
        } catch { /* socket going away */ }
        try { ws.close(1008, code); } catch { /* already closed */ }
        // Pass2 B08-L6: terminate deadline — a client that never
        // answers the close handshake must not hold the socket.
        const t = setTimeout(() => {
          if (ws.readyState !== WebSocket.CLOSED) {
            try { ws.terminate(); } catch { /* gone */ }
          }
        }, 1000);
        t.unref?.();
      });
    };
    // Origin check (defence in depth beyond SameSite=Lax): a present
    // Origin must be same-host.
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin) {
      let originHost = '';
      try { originHost = new URL(origin).host.toLowerCase(); } catch { originHost = ''; }
      if (!originHost || originHost !== String(req.headers.host || '').toLowerCase()) {
        rejectCoded('origin-forbidden', 'Cross-origin live calls are refused.');
        return;
      }
    }
    // Upgrade throttle per IP — invented pairings previously reached
    // identity/pool reads at whatever rate the caller chose.
    {
      const ip = throttleIpKey(clientIpFromForwarded(
        req.headers['x-forwarded-for'],
        req.socket.remoteAddress,
        trustProxyEnabled(process.env),
      ));
      const verdict = voiceUpgradeBuckets.check([`ip:${ip}`, 'global'], [60, 240], 60_000);
      if (!verdict.allowed) {
        rejectCoded('upgrade-throttled', 'Too many live-call attempts — wait a minute and retry.');
        return;
      }
    }
    // Pass2 B07-M2: bound upgrades pending on registry/gate awaits.
    if (pendingVoiceUpgrades >= VOICE_UPGRADE_MAX_PENDING) {
      rejectCoded('upgrade-throttled', 'Too many live-call attempts — wait a minute and retry.');
      return;
    }
    pendingVoiceUpgrades += 1;
    // Pending-upgrade timeout: a hung registry/gate must not hold
    // the raw socket (and a pending slot) forever.
    const pendingTimer = setTimeout(() => {
      try { socket.destroy(); } catch { /* gone */ }
    }, 20_000);
    pendingTimer.unref?.();
    try {
      await handleVoiceUpgradeGated(req, socket, head, conversationId, rejectCoded);
    } finally {
      clearTimeout(pendingTimer);
      pendingVoiceUpgrades -= 1;
    }
  };
  const handleVoiceUpgradeGated = async (
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    conversationId: string | undefined,
    rejectCoded: (code: string, message: string) => void,
  ): Promise<void> => {
    // R2-P3-S07-M5: hydrate the pairing registry before the
    // revocation read — a WS-only client never triggers the /api
    // middleware ensure, so after a degraded boot hydrate the sync
    // cache read a revoked pairing as live indefinitely.
    await ensurePairingRegistryReady();
    // SERVER LOCK REMOVED (2026-12-05, user order): the WS upgrade no
    // longer requires the paired `nexus_auth` cookie or `?token=` — the
    // upgrade is accepted and the session proceeds. The pairing checks
    // below (revocation, pairing id) are independent and stay in force.
    // R2 L-4: a revoked pairing may not open new voice sessions (the
    // /api middleware refuses it, but the WS upgrade path never checked).
    if (isPairingRevoked(resolvePairingId(req))) {
      rejectCoded('pairing-revoked', 'This browser pairing has been revoked. Pair again to continue.');
      return;
    }
    // SEC-H1 (Phase 2): no pairing id means no data access. The WS
    // upgrade path never goes through the /api middleware, and a spoken
    // turn runs the typed-message path in-process with no /api hop — so
    // without this check a revoked browser that drops its pairing
    // cookie could still open a live call as the legacy owner. A paired
    // browser always carries its cookie on a same-origin WS upgrade;
    // anything else must pair first (POST /api/auth/pair).
    if (resolvePairingId(req) === null) {
      rejectCoded('pairing-required', 'This browser is not paired with the server. Pair again to continue.');
      return;
    }
    // Pass1 A08-03: an invented 32-hex id is not an identity — the
    // pairing must be registered server-side.
    if (!isPairingRegistered(resolvePairingId(req))) {
      rejectCoded('pairing-required', 'This browser is not paired with the server. Pair again to continue.');
      return;
    }
    // S18-M3 (R1): the 4-call cap is per pairing, not global — a
    // second pairing holds at most 2 calls and can never lock the
    // owner out. Bearer/?token= clients carry no pairing cookie, so
    // they count as the legacy owner.
    // Free tier gate (R04 §5): refuse before any Live key lookup
    // or session-cap accounting.
    if (deps.freeTierVoiceGate) {
      let gated = false;
      try {
        gated = await deps.freeTierVoiceGate(req);
      } catch {
        // Pass1 A08-01: gate failure fails CLOSED with a coded,
        // fail-fast error — resolving open let keyless callers spend
        // shared keys whenever the identity/pool read hiccuped.
        rejectCoded('voice-gate-unavailable', 'Could not verify your keys — please try again.');
        return;
      }
      if (gated) {
        rejectCoded('free-tier-voice', 'Free tier: voice/live calls need your own API key. Please type your message instead.');
        return;
      }
    }
    // Pass3 C01-M3: re-check revocation/registration AFTER the gate
    // await — a revoke landing while the gate read identity/pools
    // used to still get a live session.
    if (isPairingRevoked(resolvePairingId(req)) || !isPairingRegistered(resolvePairingId(req))) {
      rejectCoded('pairing-revoked', 'This browser pairing has been revoked. Pair again to continue.');
      return;
    }
    const pairingId = resolvePairingId(req);
    const ownerKey = ownerKeyForPairing(pairingId);
    const ownSessions = [...liveSessions].filter((s) => s.getOwnerKey() === ownerKey).length;
    // Audit A20 H33: the global cap binds FIRST — the per-pairing check
    // alone let owner (4) + a second pairing (2) hold 6 sessions on a
    // 512 MB Render instance. Audit A20 M78: a bare HTTP 503 is
    // indistinguishable from a sleeping server to a browser WebSocket
    // (no status is exposed), so the upgrade is ACCEPTED and the pool
    // is signalled over the socket instead: a pre-close error with
    // code 'pool-full', then close 1013. The client fails fast on it
    // instead of burning wake-retries.
    // A28-M6: reserve one slot of the global pool for the owner —
    // non-owner pairings in aggregate may hold at most max-1.
    const isOwnerCaller = voiceLiveCapFor(ownerKey) >= deps.maxSessions;
    const nonOwnerSessions = [...liveSessions].filter((s) => voiceLiveCapFor(s.getOwnerKey()) < deps.maxSessions).length;
    if (liveSessions.size >= deps.maxSessions
      || (!isOwnerCaller && deps.maxSessions >= 4 && nonOwnerSessions >= deps.maxSessions - 1)
      || ownSessions >= Math.min(deps.maxSessions, voiceLiveCapFor(ownerKey))) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        try {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'pool-full',
            message: 'Too many live calls — close one and retry.',
            fallback: 'push-to-talk',
          }));
        } catch {
          /* socket going away */
        }
        try {
          ws.close(VOICE_LIVE_POOL_FULL_CLOSE_CODE, 'pool-full');
        } catch {
          /* already closed */
        }
        const t = setTimeout(() => {
          if (ws.readyState !== WebSocket.CLOSED) {
            try { ws.terminate(); } catch { /* gone */ }
          }
        }, 1000);
        t.unref?.();
      });
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const session = new VoiceLiveSession(ws, options, conversationId, ownerKey, pairingId);
      liveSessions.add(session);
      ws.on('message', (data) => {
        session.handleBrowserMessage(data);
      });
      ws.on('pong', () => {
        session.notePong();
      });
      ws.on('close', () => {
        liveSessions.delete(session);
        void session.close('client-disconnected');
      });
      ws.on('error', () => {
        liveSessions.delete(session);
        void session.close('client-error');
      });
      // S18 L4: start() is awaited nowhere — a rejection here used to
      // float up as an unhandled rejection and exit the server via
      // server.ts's handler. attemptConnect now settles sync connectLive
      // throws as attempt failures, but never let a future throw in the
      // setup path (e.g. createScopedLiveKeyStore) crash the server:
      // log it and close the session instead.
      void session.start().catch((err: unknown) => {
        console.error('[voice-live] session start failed:', err instanceof Error ? err.message : String(err));
        void session.close('start-failed');
      });
    });
  };
  httpServer.on('upgrade', (req, socket, head) => {
    // Pass2 B07-M2: an unexpected throw must not become an
    // unhandled rejection (server.ts exits(1) on those) — mirror
    // the screencast proxy: log + destroy the socket.
    void handleVoiceUpgrade(req, socket, head).catch((err: unknown) => {
      console.error('[voice-live] upgrade failed:', err instanceof Error ? err.message : String(err));
      try { socket.destroy(); } catch { /* already destroyed */ }
    });
  });
  const handle = { closeAll: closeAllVoiceLiveSessions, activeCount: activeVoiceLiveCount };
  attachedServers.set(httpServer, handle);
  return handle;
}
