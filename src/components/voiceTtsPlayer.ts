// Voice reply playback — client side of POST /api/voice/speak.
//
// The AudioContext is the ONE shared context from src/lib/voiceAudio.ts
// (getSharedAudioContext) — the same context the live-call slice uses, so
// the two slices never create competing contexts. Playback here keeps its
// own single-source path (not PcmPlayer) because speakReply must resolve
// exactly when playback ends, with a generation guard so a stale speak
// never clears a newer speak's state. The server returns base64 PCM16
// mono; keys and model names never reach the client — only audio bytes.
import { useSyncExternalStore } from 'react';
import { getSharedAudioContext } from '../lib/voiceAudio';

export interface SpeakOptions {
  voice?: string;
  /** Chat session id — lets the server record the voice turn in memory. */
  conversationId?: string;
  /** The user's text for this turn (same memory record). */
  userText?: string;
}

let currentSource: AudioBufferSourceNode | null = null;
let currentAbort: AbortController | null = null;
let speaking = false;
/** Audit A20 M76: overall client-side timeout for the speak fetch — the
 * server caps its failover at 30 s, so the client must not wait longer
 * than that for a reply that will never come. */
export const TTS_FETCH_TIMEOUT_MS = 30_000;
/** Generation counter: a stale speak's finally must never clear the
 * speaking flag of a newer speak that already started. */
let speakSeq = 0;

const listeners = new Set<() => void>();

function setSpeaking(value: boolean): void {
  if (speaking === value) return;
  speaking = value;
  listeners.forEach((l) => { l(); });
}

/** React binding for the speaking state (mic button + speaker buttons). */
export function useSpeaking(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => { listeners.delete(onChange); };
    },
    () => speaking,
  );
}

/** R2-P3-S26-L11: race a promise against a deadline — resolves
 * true if it settled fulfilled in time, false on timeout/rejection.
 * A suspended AudioContext's resume() can stay pending until a user
 * gesture; speakReply must still settle when stopped. Exported for
 * tests. */
export async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true, () => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => { resolve(false); }, timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function isSpeaking(): boolean {
  return speaking;
}

/** Return the shared context (src/lib/voiceAudio.ts), creating/resuming
 * it on a tap gesture — VoiceInput calls this when the mic is tapped —
 * so the context is already running when the agent's spoken reply
 * arrives. Returns null instead of throwing when audio is unavailable. */
export function ensureAudioContext(): AudioContext | null {
  try {
    return getSharedAudioContext();
  } catch {
    return null;
  }
}

/** Strip what must never be read aloud: code fences, HTML, markdown
 * markup. Returns '' when the reply has nothing speakable (code only).
 * NOTE: this no longer caps the length — speakReply splits long replies
 * into chunks (R1 voice L7) instead of silently cutting them mid-sentence.
 * The server still caps each /api/voice/speak request at MAX_TTS_CHARS
 * (5000), which no single chunk ever reaches. */
export function sanitizeForSpeech(text: string): string {
  return (text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    // L8 (r2p2-s26): an UNCLOSED fence (truncated reply) used to leave
    // the code speakable — strip from a dangling fence to end-of-text.
    .replace(/```[\s\S]*$/, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/** R1 voice L7: one spoken chunk — the server caps a single TTS request
 * at 5000 chars (MAX_TTS_CHARS in server/agent/voiceTts.ts), so a chunk
 * must stay at or below that. R2 voice N7: the chunk IS the full cap —
 * every chunk is one /api/voice/speak request, i.e. one TTS quota unit
 * against the 10 RPD per-key limit, so a smaller chunk would burn the
 * daily budget faster for no benefit (a 9000-char reply costs 2 units
 * at 5000, 3 at the old 4000). Pinned equal to MAX_TTS_CHARS by
 * test-r2-voice-fixes.ts — never raise it past the server cap. */
export const TTS_SPEAK_CHUNK_CHARS = 5000;

/** Split speakable text into <= maxChars chunks, preferring a sentence
 * boundary (Bengali danda included), then a word boundary, inside the
 * limit — a long reply is spoken whole, in order, instead of being cut
 * mid-sentence with no notice. A single over-long word/sentence is hard
 * sliced at the limit. Returns [] for empty text. */
export function splitSpeechChunks(text: string, maxChars: number = TTS_SPEAK_CHUNK_CHARS): string[] {
  const clean = (text || '').trim();
  if (!clean) return [];
  // R2-P3-S18-L4: clamp a non-positive/NaN/infinite cap to the
  // default (mirroring splitTranslateChunksDetailed) — maxChars <= 0
  // made `cut` <= 0 so `rest` never shrank and the loop below spun
  // forever on the tab's main thread; NaN returned one over-cap chunk.
  const cap = Number.isFinite(maxChars) && maxChars >= 1 ? Math.floor(maxChars) : TTS_SPEAK_CHUNK_CHARS;
  if (clean.length <= cap) return [clean];
  const chunks: string[] = [];
  let rest = clean;
  while (rest.length > cap) {
    const head = rest.slice(0, cap);
    // Sentence boundary: the last '.', '?', '!', '।' or newline in the
    // first `cap` chars — only when it leaves a worthwhile chunk.
    const sentenceEnd = Math.max(
      head.lastIndexOf('. '),
      head.lastIndexOf('? '),
      head.lastIndexOf('! '),
      head.lastIndexOf('। '),
      head.lastIndexOf('\n'),
    );
    let cut: number;
    if (sentenceEnd > cap / 2) {
      // Keep the sentence-ending punctuation in this chunk.
      cut = sentenceEnd + 1;
    } else {
      const space = head.lastIndexOf(' ');
      cut = space > cap / 2 ? space : cap;
    }
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** R2-P2-S18-L6: decode guard — malformed base64 or an odd byte
 * count (PCM16 is 2 bytes/sample) degrades to a plain error / a
 * trimmed final byte instead of throwing a raw DOMException /
 * RangeError out of speakReply. Exported for tests. */
export function base64ToFloat32(base64: string): Float32Array {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new Error('Voice reply audio was invalid.');
  }
  const evenLength = binary.length - (binary.length % 2);
  const bytes = new Uint8Array(evenLength);
  for (let i = 0; i < evenLength; i++) bytes[i] = binary.charCodeAt(i);
  const pcm = new Int16Array(bytes.buffer);
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = (pcm[i] ?? 0) / 32768;
  return out;
}

/** R2-P2-S18-L6: a sample rate outside the playable range falls
 * back to 24 kHz instead of throwing in createBuffer. */
export function validTtsSampleRate(rate: unknown): number {
  return typeof rate === 'number' && rate >= 8000 && rate <= 48000 ? rate : 24000;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Stop any in-flight speak: aborts the fetch and halts playback. */
export function stopSpeaking(): void {
  speakSeq += 1;
  try { currentAbort?.abort(); } catch { /* already settled */ }
  currentAbort = null;
  const source = currentSource;
  currentSource = null;
  if (source) {
    // M5 (audit slice 29): do NOT null onended before stop() —
    // AudioBufferSourceNode.stop() fires onended, and speakReply's
    // playback promise resolves on it. Nulling it first left a
    // stopped speakReply hanging forever (a caller awaiting it never
    // settled). The promise's `done` guard owns exactly-once
    // settlement, so the fired onended is safe; speakReply's finally
    // clears onended for the owned source afterwards.
    try { source.stop(); } catch { /* already stopped */ }
  }
  setSpeaking(false);
}

/**
 * Fetch the spoken reply and play it. Resolves when playback ends (or
 * is stopped); rejects on fetch/HTTP/decode failure. Starting a new
 * speak stops the previous one. The completion settles exactly once —
 * stop() also fires onended, so a guard owns the settle.
 * R1 voice L7: a long reply is spoken in <= 5000-char chunks, in order,
 * instead of being cut mid-sentence — each chunk is its own
 * /api/voice/speak request, so the server's 5000-char cap never clips.
 * R2 voice N7 (quota cost, stated honestly): each chunk costs ONE TTS
 * quota unit — both TTS models are 10 RPD per key on the user's AI
 * Studio table — so a long reply costs ceil(chars / 5000) units, and
 * the pool fails over to the next key when one is exhausted; the user
 * only hears a failure when the whole pooled key list is spent.
 * R2 voice N4: the next chunk is fetched WHILE the current one plays
 * (one-chunk lookahead), so there is no dead air at chunk boundaries —
 * the old serial fetch-then-play loop stalled a full TTS round-trip
 * (typically 1–3 s, up to 30 s on failover) between chunks. The
 * lookahead is exactly one chunk, not all of them: if the user stops
 * mid-reply, at most one unplayed chunk's quota is already spent.
 */
export const TTS_MAX_SPEAK_CHUNKS = 12;

export async function speakReply(text: string, opts: SpeakOptions = {}): Promise<void> {
  const spoken = sanitizeForSpeech(text);
  // Pass3 C08-L9: cap total spoken chunks (quota + time) — a huge
  // reply no longer burns unbounded TTS units; truncation is spoken.
  let chunks = splitSpeechChunks(spoken);
  if (chunks.length > TTS_MAX_SPEAK_CHUNKS) {
    chunks = [...chunks.slice(0, TTS_MAX_SPEAK_CHUNKS), 'বাকি অংশ অনেক লম্বা, তাই এখানেই থামছি।'];
  }
  if (!chunks.length) return;
  stopSpeaking();
  const ctx = ensureAudioContext();
  if (!ctx) throw new Error('Audio playback is not available in this browser.');
  const abort = new AbortController();
  currentAbort = abort;
  const seq = speakSeq;
  let source: AudioBufferSourceNode | null = null;
  setSpeaking(true);
  // R2 voice N4: fetch one chunk — a closure so the loop can start the
  // NEXT chunk's fetch while the current one plays (one-chunk
  // lookahead), instead of the old serial fetch-then-play that left a
  // full TTS round-trip of dead air at every chunk boundary.
  const fetchChunk = async (chunkIndex: number): Promise<{ audioBase64: string; sampleRate: number }> => {
    const chunk = chunks[chunkIndex] ?? '';
    const res = await fetch('/api/voice/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: chunk,
        ...(opts.voice ? { voice: opts.voice } : {}),
        // R1 voice L7: the memory record goes on the FIRST chunk only
        // — once per reply, never once per chunk. recordText carries
        // the FULL reply for that record, so a chunked reply is
        // recorded whole (handleVoiceSpeak prefers it over the chunk).
        ...(chunkIndex === 0 && opts.conversationId ? { conversationId: opts.conversationId } : {}),
        ...(chunkIndex === 0 && opts.userText ? { userText: opts.userText.slice(0, 20_000) } : {}),
        ...(chunkIndex === 0 && chunks.length > 1 ? { recordText: spoken.slice(0, 50_000) } : {}),
      }),
      // Audit A20 M76: stopSpeaking's abort + the 30 s overall timeout —
      // whichever fires first ends the fetch.
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(TTS_FETCH_TIMEOUT_MS)]),
    });
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const message = (isRecord(data) ? asString(data.error) : undefined) || 'Voice reply failed.';
      throw new Error(message);
    }
    const audioBase64 = isRecord(data) ? asString(data.audio) : undefined;
    const sampleRate = validTtsSampleRate(isRecord(data) ? data.sampleRateHz : undefined);
    if (!audioBase64) throw new Error('Voice reply contained no audio.');
    return { audioBase64, sampleRate };
  };
  try {
    // The fetch for chunk N+1 already in flight (null before chunk 0).
    let nextFetch: Promise<{ audioBase64: string; sampleRate: number }> | null = null;
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      // Stopped while speaking an earlier chunk — do not start the next.
      if (speakSeq !== seq) return;
      const fetchP = nextFetch ?? fetchChunk(chunkIndex);
      nextFetch = null;
      let fetched: { audioBase64: string; sampleRate: number };
      try {
        fetched = await fetchP;
      } catch (err) {
        // R2-P3-S26-L11: stop/supersede during the fetch aborts it —
        // that is a stop, not a failure: resolve silently per the
        // documented contract. A timeout while still current (same
        // generation) remains a real rejection.
        if (speakSeq !== seq) return;
        throw err;
      }
      const { audioBase64, sampleRate } = fetched;
      // R3 voice R3-4: start the NEXT chunk's fetch only after the
      // current chunk's fetch has resolved — the old code started it
      // before the await above, so a chunk-0 failure still spent
      // chunk 1's quota (and lost the first-chunk-only memory record)
      // for audio that was never played. The lookahead still overlaps
      // playback: this fetch runs while the current chunk plays below.
      if (chunkIndex + 1 < chunks.length) {
        nextFetch = fetchChunk(chunkIndex + 1);
        // Swallow the prefetch's rejection HERE so it never surfaces
        // as an unhandled rejection — the loop awaits the same promise
        // below and throws there, after the current chunk has played,
        // exactly like the old serial loop did.
        void nextFetch.catch(() => undefined);
      }
      // Stopped while fetching (stopSpeaking bumps the generation) — do
      // not start playback. The generation counter is the live check: the
      // AbortSignal's `aborted` flag is narrowed to false by control flow
      // after the first check, so it cannot see a stop here.
      if (speakSeq !== seq) return;
      let samples: Float32Array;
      try {
        samples = base64ToFloat32(audioBase64);
      } catch {
        throw new Error('Voice reply contained no audio.');
      }
      // L8 (r2p2-s26): createBuffer(1, 0, rate) throws raw — an empty
      // payload is the friendly no-audio error instead.
      if (samples.length === 0) throw new Error('Voice reply contained no audio.');
      const buffer = ctx.createBuffer(1, samples.length, sampleRate);
      buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
      // R2-P3-S26-L11: resume() on a suspended context can hang
      // until a gesture — race it so stopSpeaking still settles
      // this promise (the generation check below then returns).
      if (ctx.state === 'suspended') await settleWithin(ctx.resume(), 2000);
      if (speakSeq !== seq) return;
      // The source is created outside the promise so the finally block can
      // compare against a plain local — a source assigned only inside the
      // executor is narrowed to null by control flow after the await.
      source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      currentSource = source;
      const started = source;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        started.onended = finish;
        try {
          started.start();
        } catch {
          finish();
        }
      });
    }
  } finally {
    if (currentAbort === abort) currentAbort = null;
    // Only clear the source this call owns — a newer speak may already
    // have replaced it, and its onended must stay live.
    const owned = currentSource;
    if (owned && owned === source) {
      owned.onended = null;
      currentSource = null;
    }
    // Only this generation may clear the flag — a newer speak that
    // started while this one settled keeps speaking=true.
    if (seq === speakSeq) setSpeaking(false);
  }
}
