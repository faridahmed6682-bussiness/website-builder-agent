// Shared voice-audio primitives for the calling system.
//
// One module owns ALL AudioContext use on the client: the TTS slice (Slice 1,
// POST /api/voice/speak playback) and the live-call slice (Slice 3) both
// import getSharedAudioContext() from here, so the two slices never create
// competing audio contexts. The context is created/resumed on a user tap
// (browsers block autoplay otherwise), never at module load.
//
// Mic capture (live mode) is also here: getUserMedia -> AudioWorklet (inline
// Blob module, no extra asset) with a ScriptProcessor fallback for WebViews
// that lack AudioWorklet. Frames are downsampled to 16 kHz PCM16 — the
// sample rate the /api/voice/live proxy expects upstream.

export interface LiveCallAudio {
  /** Open the mic and start delivering 16 kHz PCM16 frames + levels. */
  startMic(
    onFrame: (pcm16: Int16Array) => void,
    onLevel: (level: number) => void,
  ): Promise<void>;
  /** Stop mic tracks on EVERY exit path (app fix: mic-leak). */
  stopMic(): void;
  /** Queue a model-audio PCM16 chunk for playback. */
  playAudio(pcm16: Int16Array, sampleRate: number): void;
  /** Stop the current playback source and drop the queue. */
  stopPlayback(): void;
}

// ---- Shared AudioContext (single instance, gesture-created) --------------

let sharedContext: AudioContext | null = null;

/** The one AudioContext the calling system uses. Created lazily on first
 * call (always from a tap handler) and resumed if the browser suspended it. */
export function getSharedAudioContext(): AudioContext {
  if (!sharedContext) {
    // lib.dom types AudioContext as always present; older WebViews may
    // only have the prefixed constructor, so read it structurally.
    const win = window as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    const Ctor = win.AudioContext ?? win.webkitAudioContext;
    if (!Ctor) throw new Error('AudioContext is not supported in this browser.');
    sharedContext = new Ctor();
  }
  if (sharedContext.state === 'suspended') {
    void sharedContext.resume().catch(() => { /* resume needs a gesture; the tap already happened */ });
  }
  return sharedContext;
}

// ---- PCM helpers ----------------------------------------------------------

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** PCM16 (little-endian) -> base64, for the /api/voice/live WS frames. */
export function encodePcm16Base64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = i + 1 < bytes.length ? (bytes[i + 1] ?? 0) : 0;
    const b2 = i + 2 < bytes.length ? (bytes[i + 2] ?? 0) : 0;
    out += BASE64_ALPHABET[(b0 >> 2) & 0x3f] ?? '';
    out += BASE64_ALPHABET[((b0 << 4) | (b1 >> 4)) & 0x3f] ?? '';
    out += i + 1 < bytes.length ? (BASE64_ALPHABET[((b1 << 2) | (b2 >> 6)) & 0x3f] ?? '') : '=';
    out += i + 2 < bytes.length ? (BASE64_ALPHABET[b2 & 0x3f] ?? '') : '=';
  }
  return out;
}

/** base64 -> PCM16 (little-endian). Returns null on malformed input. */
export function decodePcm16Base64(b64: string): Int16Array | null {
  const clean = b64.replace(/\s/g, '');
  if (clean.length === 0 || clean.length % 4 !== 0) return null;
  const bytes = new Uint8Array((clean.length / 4) * 3);
  let n = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const v = (c: string): number => {
      if (c === '=') return 0;
      const idx = BASE64_ALPHABET.indexOf(c);
      return idx < 0 ? -1 : idx;
    };
    const a = v(clean[i] ?? '');
    const b = v(clean[i + 1] ?? '');
    const c = v(clean[i + 2] ?? '');
    const d = v(clean[i + 3] ?? '');
    if (a < 0 || b < 0 || c < 0 || d < 0) return null;
    bytes[n] = (a << 2) | (b >> 4);
    n += 1;
    if (clean[i + 2] !== '=') {
      bytes[n] = ((b << 4) | (c >> 2)) & 0xff;
      n += 1;
    }
    if (clean[i + 3] !== '=') {
      bytes[n] = ((c << 6) | d) & 0xff;
      n += 1;
    }
  }
  const pcm = new Int16Array(Math.floor(n / 2));
  for (let i = 0; i < pcm.length; i += 1) {
    const lo = bytes[i * 2] ?? 0;
    const hi = bytes[i * 2 + 1] ?? 0;
    pcm[i] = (hi << 8) | lo;
  }
  return pcm;
}

/** Resample a mono Float32 frame to 16 kHz (linear interpolation).
 * Input below 16 kHz is UPSAMPLED to 16 kHz (audit A20 L89 — passing
 * it through unchanged mislabelled 8 kHz audio as 16 kHz, so it
 * arrived at half speed); input above is downsampled. */
export function downsampleTo16k(input: Float32Array, inputRate: number): Int16Array {
  if (inputRate === 16000) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) out[i] = clamp16((input[i] ?? 0) * 32767);
    return out;
  }
  const ratio = inputRate / 16000;
  const outLen = Math.floor(input.length / ratio);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] ?? 0;
    const b = input[idx + 1] ?? a;
    out[i] = clamp16((a + (b - a) * frac) * 32767);
  }
  return out;
}

function clamp16(v: number): number {
  if (v > 32767) return 32767;
  if (v < -32768) return -32768;
  return Math.trunc(v);
}

/** RMS level 0..1 (x2 gain so normal speech visibly moves the waveform). */
export function computeRmsLevel(input: Float32Array): number {
  if (input.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < input.length; i += 1) {
    const v = input[i] ?? 0;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / input.length) * 2;
  return rms > 1 ? 1 : rms;
}

// ---- PCM playback (one source at a time, exactly-once onended) -----------

/** Gapless sample-accurate PCM16 playback on the shared context. Chunks are
 * scheduled back-to-back using ctx.currentTime + nextStartTime so streamed
 * speech plays smoothly without gaps or clicks. stop() halts and disconnects
 * all active sources immediately (barge-in / end-of-call). */
export class PcmPlayer {
  private readonly ctx: AudioContext;
  private readonly activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;

  constructor(ctx: AudioContext) {
    this.ctx = ctx;
  }

  play(pcm: Int16Array, sampleRate: number): void {
    if (pcm.length === 0) return;
    // Pass1 A08-11: cap queued playback (~15 s) — a fast/flooding
    // server must not schedule unbounded stale audio.
    if (this.nextStartTime - this.ctx.currentTime > 15) return;
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    let buffer: AudioBuffer;
    try {
      buffer = this.ctx.createBuffer(1, pcm.length, sampleRate);
    } catch {
      // Bad sample rate or disposed context — drop this chunk without wedging playback.
      return;
    }
    buffer.getChannelData(0).set(toFloat32(pcm));
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.ctx.destination);
    this.activeSources.add(src);
    src.onended = () => {
      this.activeSources.delete(src);
      try { src.disconnect(); } catch { /* already disconnected */ }
      if (this.activeSources.size === 0 && this.ctx.currentTime >= this.nextStartTime) {
        this.nextStartTime = 0;
      }
    };
    const now = this.ctx.currentTime;
    // Schedule slightly ahead when starting fresh/underrunning so audio hardware doesn't clip.
    const startAt = this.nextStartTime > now + 0.005 ? this.nextStartTime : now + 0.015;
    this.nextStartTime = startAt + buffer.duration;
    try {
      src.start(startAt);
    } catch {
      this.activeSources.delete(src);
      try { src.disconnect(); } catch { /* ignore */ }
      this.nextStartTime = 0;
    }
  }

  get isPlaying(): boolean {
    return this.activeSources.size > 0;
  }

  stop(): void {
    this.nextStartTime = 0;
    const sources = Array.from(this.activeSources);
    this.activeSources.clear();
    for (const src of sources) {
      src.onended = null;
      try { src.stop(); } catch { /* already stopped */ }
      try { src.disconnect(); } catch { /* already disconnected */ }
    }
  }
}

function toFloat32(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) out[i] = (pcm[i] ?? 0) / 32768;
  return out;
}

// ---- Browser mic + playback (live mode) -----------------------------------

const MIC_WORKLET_SOURCE = `
class LiveCallMic extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      const copy = channel.slice(0);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('live-call-mic', LiveCallMic);
`;

const LEVEL_EMIT_MS = 100;

/** R2-P3-S27-L7: the mic worklet module registers the processor name
 * 'live-call-mic' in the SHARED AudioContext; registering it again
 * throws NotSupportedError, so every call after the first silently
 * fell back to ScriptProcessor. Register once per context and reuse
 * the promise; a failed registration is evicted so a later call can
 * retry (and still fall back meanwhile). */
const micWorkletRegistrations = new WeakMap<object, Promise<void>>();

export function ensureMicWorkletModule(
  ctx: object,
  load: () => Promise<void>,
): Promise<void> {
  const existing = micWorkletRegistrations.get(ctx);
  if (existing) return existing;
  const registration = load().catch((err: unknown) => {
    micWorkletRegistrations.delete(ctx);
    throw err;
  });
  micWorkletRegistrations.set(ctx, registration);
  return registration;
}

export class BrowserLiveCallAudio implements LiveCallAudio {
  private stream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private silentGainNode: GainNode | null = null;
  // ScriptProcessor is deprecated but kept deliberately: it is the mic
  // fallback for WebViews without AudioWorklet (see startMic).
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  private scriptNode: ScriptProcessorNode | null = null;
  private player: PcmPlayer | null = null;
  private lastLevelEmit = 0;
  /** R2-P2-S18-M3: mic generation — stopMic() bumps it, and a
   * startMic still awaiting getUserMedia / worklet load re-checks
   * after each await. A stale start stops its just-opened stream
   * and throws MIC_CANCELLED instead of wiring a hot mic into a
   * dead call (End/unmount during the permission prompt). */
  private micGeneration = 0;

  async startMic(
    onFrame: (pcm16: Int16Array) => void,
    onLevel: (level: number) => void,
  ): Promise<void> {
    const generation = ++this.micGeneration;
    const isStale = (): boolean => generation !== this.micGeneration;
    // lib.dom types mediaDevices as always present; an insecure context
    // or a WebView without mic exposes none of it, so read it structurally.
    const mediaDevices: MediaDevices | undefined =
      (navigator as unknown as { mediaDevices?: MediaDevices }).mediaDevices;
    if (!mediaDevices?.getUserMedia) {
      // Insecure context, or a WebView that exposes no mic at all (the Muse
      // in-app browser mic behaviour is UNVERIFIED — degrade, don't crash).
      throw new Error('MIC_UNAVAILABLE');
    }
    // Create/unlock the shared AudioContext synchronously inside the user tap
    // gesture BEFORE awaiting getUserMedia, otherwise mobile browsers block
    // AudioContext startup and playback arrives silently.
    const ctx = getSharedAudioContext();
    let stream: MediaStream;
    try {
      stream = await mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        throw new Error('MIC_DENIED');
      }
      throw new Error('MIC_UNAVAILABLE');
    }
    // R2-P2-S18-M3: End/unmount ran during the permission prompt —
    // stop the just-granted stream at once, never wire it up.
    if (isStale()) {
      stream.getTracks().forEach((t) => { t.stop(); });
      throw new Error('MIC_CANCELLED');
    }
    this.stream = stream;
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    if (isStale()) {
      stream.getTracks().forEach((t) => { t.stop(); });
      if (this.stream === stream) this.stream = null;
      throw new Error('MIC_CANCELLED');
    }
    const source = ctx.createMediaStreamSource(stream);
    this.sourceNode = source;

    const handleFloat = (frame: Float32Array): void => {
      if (isStale()) return;
      const now = Date.now();
      if (now - this.lastLevelEmit >= LEVEL_EMIT_MS) {
        this.lastLevelEmit = now;
        onLevel(computeRmsLevel(frame));
      }
      onFrame(downsampleTo16k(frame, ctx.sampleRate));
    };

    // AudioWorklet first; ScriptProcessor fallback for older WebViews.
    try {
      await ensureMicWorkletModule(ctx, async () => {
        const blob = new Blob([MIC_WORKLET_SOURCE], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        try {
          await ctx.audioWorklet.addModule(url);
        } finally {
          URL.revokeObjectURL(url);
        }
      });
      // R2-P2-S18-M3: cancelled during the worklet load — tear down
      // only THIS start's stream/source (a restarted call's mic,
      // sharing this object, must not be stopped).
      if (isStale()) {
        try { source.disconnect(); } catch { /* already disconnected */ }
        stream.getTracks().forEach((t) => { t.stop(); });
        if (this.stream === stream) this.stream = null;
        if (this.sourceNode === source) this.sourceNode = null;
        throw new Error('MIC_CANCELLED');
      }
      const node = new AudioWorkletNode(ctx, 'live-call-mic');
      node.port.onmessage = (ev: MessageEvent<unknown>) => {
        if (ev.data instanceof Float32Array) {
          handleFloat(ev.data);
        }
      };
      source.connect(node);
      // Worklet nodes need a (silent) output connection to keep processing.
      const silent = ctx.createGain();
      silent.gain.value = 0;
      node.connect(silent);
      silent.connect(ctx.destination);
      this.workletNode = node;
      this.silentGainNode = silent;
    } catch (err) {
      // R2-P2-S18-M3: a cancelled start must not fall through to the
      // fallback capture path.
      if (err instanceof Error && err.message === 'MIC_CANCELLED') throw err;
      if (isStale()) {
        try { source.disconnect(); } catch { /* already disconnected */ }
        stream.getTracks().forEach((t) => { t.stop(); });
        if (this.stream === stream) this.stream = null;
        if (this.sourceNode === source) this.sourceNode = null;
        throw new Error('MIC_CANCELLED');
      }
      // ScriptProcessor fallback for WebViews without AudioWorklet —
      // deprecated, but the only capture path there.
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      const node = ctx.createScriptProcessor(4096, 1, 1);
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      node.onaudioprocess = (ev: AudioProcessingEvent) => {
        // eslint-disable-next-line @typescript-eslint/no-deprecated
        handleFloat(ev.inputBuffer.getChannelData(0));
      };
      source.connect(node);
      const silent = ctx.createGain();
      silent.gain.value = 0;
      node.connect(silent);
      silent.connect(ctx.destination);
      this.scriptNode = node;
      this.silentGainNode = silent;
    }
  }

  stopMic(): void {
    // R2-P2-S18-M3: cancel any startMic still awaiting permission /
    // worklet load — it will stop its own stream when it resumes.
    this.micGeneration += 1;
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
    }
    if (this.scriptNode) {
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      this.scriptNode.onaudioprocess = null;
    }
    try { this.workletNode?.disconnect(); } catch { /* already disconnected */ }
    try { this.scriptNode?.disconnect(); } catch { /* already disconnected */ }
    try { this.silentGainNode?.disconnect(); } catch { /* already disconnected */ }
    try { this.sourceNode?.disconnect(); } catch { /* already disconnected */ }
    this.workletNode = null;
    this.scriptNode = null;
    this.silentGainNode = null;
    this.sourceNode = null;
    if (this.stream) {
      // Every exit path stops the tracks (app fix: mic-leak).
      this.stream.getTracks().forEach((t) => { t.stop(); });
      this.stream = null;
    }
  }

  playAudio(pcm16: Int16Array, sampleRate: number): void {
    const ctx = getSharedAudioContext();
    if (!this.player) this.player = new PcmPlayer(ctx);
    this.player.play(pcm16, sampleRate);
  }

  stopPlayback(): void {
    this.player?.stop();
  }
}
