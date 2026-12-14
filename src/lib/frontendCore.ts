// Frontend-core helpers (R2 Pass-2 Slice 24) — pure logic extracted
// from App.tsx so the server test suite can drive it directly
// (server/agent/__tests__/test-frontend-core-s24.ts). App.tsx owns the
// React state/refs; this module owns the decisions.
import type { ChatSession } from './db';

/** What a cloud-sync pull should do for one session (M2).
 * - 'full': no local copy, or the cloud copy is strictly newer.
 * - 'projectFilesOnly': same age and the local copy is missing project
 *   files the cloud has — merge only those, never replace the record.
 * - 'none': the cloud copy is older (or nothing is missing). An older
 *   cloud copy must never roll back a newer local session, even when
 *   the local session has no projectFiles (plain-HTML sessions never
 *   get any, so the old condition pulled on every sign-in). */
export function cloudPullAction(
  local: { updatedAt: number; hasProjectFiles: boolean } | null,
  metaUpdatedAt: number,
  metaHasProjectFiles: boolean,
): 'full' | 'projectFilesOnly' | 'none' {
  if (!local) return 'full';
  if (metaUpdatedAt > local.updatedAt) return 'full';
  if (metaUpdatedAt === local.updatedAt && !local.hasProjectFiles && metaHasProjectFiles) {
    return 'projectFilesOnly';
  }
  return 'none';
}

/** A turn counts as running for cloud-sync purposes in every state
 * where its saves/UI are live (M1): the stream itself, the loading
 * panel, a pending stream-break re-attach, and the silent status
 * poll. Testing only the send lock let a sign-in pull overwrite
 * IndexedDB and the live UI mid-re-attach. */
export function isTurnRunningForCloudSync(state: {
  isSending: boolean;
  isLoading: boolean;
  reattachPending: boolean;
  statusPollActive: boolean;
}): boolean {
  return state.isSending || state.isLoading || state.reattachPending || state.statusPollActive;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  } catch {
    return false;
  }
}

/** Merge a deferred cloud pull into the just-finished local session
 * (M1). Messages arrive pre-merged by the caller. For every other
 * field the pulled (newer-cloud) value wins UNLESS the local value
 * changed since `baseline` (the local snapshot captured when the
 * pull was deferred) — a field the just-finished turn wrote is newer
 * than the cloud copy and must survive. modifiedFiles are unioned so
 * neither side's file list is dropped. */
export function mergeDeferredCloudPull(
  local: ChatSession,
  pulled: ChatSession,
  baseline: ChatSession | null,
  mergedMessages: ChatSession['messages'],
): ChatSession {
  const pick = <K extends keyof ChatSession>(key: K): ChatSession[K] => {
    const pulledValue = pulled[key];
    if (pulledValue === undefined || pulledValue === null) return local[key];
    if (baseline && !sameValue(local[key], baseline[key])) return local[key];
    // R2-P3-S24-M1: no baseline (the session was created after the
    // pull snapshot) — the local record is the just-finished turn's
    // own write, so its present values win and the pulled copy only
    // fills what local lacks.
    if (!baseline && local[key] !== undefined && local[key] !== null) return local[key];
    return pulledValue;
  };
  const modifiedFiles = Array.from(new Set([
    ...(local.modifiedFiles ?? []),
    ...(pulled.modifiedFiles ?? []),
  ]));
  return {
    ...local,
    title: pick('title'),
    mode: pick('mode'),
    generatedHtml: pick('generatedHtml'),
    previewUrl: pick('previewUrl'),
    projectFiles: pick('projectFiles'),
    actionSteps: pick('actionSteps'),
    modifiedFiles: modifiedFiles.length > 0 ? modifiedFiles : local.modifiedFiles,
    messages: mergedMessages,
    updatedAt: Math.max(local.updatedAt || 0, pulled.updatedAt || 0),
  };
}

interface QueuedWrite {
  write: () => Promise<void>;
  coalesceKey?: string;
  resolve: () => void;
}

/** Per-session ordered session-save queue with coalescing (M5/L1).
 * Writes for one session run in enqueue order; different sessions are
 * independent. A write enqueued with a `coalesceKey` replaces a
 * still-pending write with the same key (streamed-chunk saves keep
 * only the newest snapshot instead of an unbounded backlog of
 * full-session writes). A write with `supersedeCoalesced` drops every
 * still-pending coalescible write for the session (the turn-end save
 * carries the final state, so queued chunk saves behind it are pure
 * delay). A failed write never blocks the queue. */
export class CoalescingSessionSaveQueue {
  /** A12-M10: notified when a queued write fails. */
  onWriteError: ((sessionId: string, err: unknown) => void) | null = null;
  private queues = new Map<string, QueuedWrite[]>();
  private running = new Set<string>();
  private idleWaiters = new Map<string, Array<() => void>>();
  /** R2-P3-S27-M3: sessions being deleted. Pending writes are dropped
   * and new writes refused (resolved without running) until the
   * tombstone is explicitly cleared — a queued captured-object save
   * (`saveSession(full/fetched)`) landing after the delete used to
   * resurrect the deleted session in IndexedDB. */
  private tombstoned = new Set<string>();

  enqueue(
    sessionId: string,
    write: () => Promise<void>,
    options?: { coalesceKey?: string; supersedeCoalesced?: boolean },
  ): Promise<void> {
    if (this.tombstoned.has(sessionId)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const queue = this.queues.get(sessionId) ?? [];
      this.queues.set(sessionId, queue);
      if (options?.supersedeCoalesced) {
        for (let i = queue.length - 1; i >= 0; i--) {
          if (queue[i].coalesceKey) {
            queue[i].resolve();
            queue.splice(i, 1);
          }
        }
      }
      if (options?.coalesceKey) {
        const pending = queue.find((q) => q.coalesceKey === options.coalesceKey);
        if (pending) {
          // Latest snapshot wins; the replaced write's waiter resolves
          // with the replacement (its state is a subset of it).
          const prevResolve = pending.resolve;
          pending.write = write;
          pending.resolve = () => { prevResolve(); resolve(); };
          return;
        }
      }
      queue.push({ write, coalesceKey: options?.coalesceKey, resolve });
      void this.drain(sessionId);
    });
  }

  /** R2-P3-S27-M3: tombstone a session for deletion — drop every
   * still-pending write (their waiters resolve; the state they
   * carried is being deleted), refuse new writes, and resolve once
   * any already-running write has landed, so the caller can delete
   * after it and nothing queued can resurrect the session. The
   * tombstone stays until clearTombstone (explicit re-open, or the
   * delete failing). */
  async cancelAndBlock(sessionId: string): Promise<void> {
    this.tombstoned.add(sessionId);
    const queue = this.queues.get(sessionId) ?? [];
    this.queues.set(sessionId, []);
    for (const pending of queue) pending.resolve();
    await this.whenIdle(sessionId);
  }

  /** Lift a delete tombstone (session explicitly re-opened, or the
   * delete was aborted/failed and saves must flow again). */
  clearTombstone(sessionId: string): void {
    this.tombstoned.delete(sessionId);
  }

  isTombstoned(sessionId: string): boolean {
    return this.tombstoned.has(sessionId);
  }

  /** Resolves when no write for the session is running or queued. */
  whenIdle(sessionId: string): Promise<void> {
    if (!this.running.has(sessionId) && (this.queues.get(sessionId)?.length ?? 0) === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const waiters = this.idleWaiters.get(sessionId) ?? [];
      waiters.push(resolve);
      this.idleWaiters.set(sessionId, waiters);
    });
  }

  private async drain(sessionId: string): Promise<void> {
    if (this.running.has(sessionId)) return;
    this.running.add(sessionId);
    try {
      for (;;) {
        const queue = this.queues.get(sessionId);
        const next = queue?.shift();
        if (!next) break;
        try {
          await next.write();
        } catch (err) {
          // A12-M10: never block later saves, but surface the failure.
          try { this.onWriteError?.(sessionId, err); } catch { /* listener */ }
        }
        next.resolve();
      }
    } finally {
      this.running.delete(sessionId);
      const waiters = this.idleWaiters.get(sessionId) ?? [];
      this.idleWaiters.delete(sessionId);
      for (const resolve of waiters) resolve();
    }
  }
}

/** Small LRU cache (L5): the per-session project-files cache used to
 * be an unbounded write-only Map. `get` promotes; `set` evicts the
 * least-recently-used entry past the cap. */
export class BoundedCache<K, V> {
  private map = new Map<K, V>();

  constructor(private readonly maxEntries: number) {}

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value !== undefined) {
      this.map.delete(key);
      this.map.set(key, value);
    }
    return value;
  }

  set(key: K, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value as K;
      this.map.delete(oldest);
    }
  }

  delete(key: K): void {
    this.map.delete(key);
  }
}

/** Why a programmatic send (starter prompt / repo work / rebuild /
 * analyze) must not dispatch right now, or null when it may (M4/L2).
 * These paths used to funnel into handleSend's silent drops — or,
 * during a live call, end the call and do nothing. The caller
 * surfaces the returned message as a visible error instead. */
export function sendBlockedMessage(state: {
  liveCallActive: boolean;
  workRunning: boolean;
  cooldownSeconds: number;
  applyingTemplate: boolean;
}): string | null {
  if (state.liveCallActive) {
    return 'লাইভ কল চলছে — কল শেষ করে আবার চেষ্টা করুন। (A live call is running — end the call, then try again.)';
  }
  if (state.applyingTemplate) {
    return 'টেমপ্লেট বসানো হচ্ছে — শেষ হলে আবার চেষ্টা করুন। (A template is being applied — try again when it finishes.)';
  }
  if (state.workRunning) {
    return 'কাজ চলছে — শেষ হলে আবার চেষ্টা করুন। (Work is already running — try again when it finishes.)';
  }
  if (state.cooldownSeconds > 0) {
    return `রেট-লিমিট কুলডাউন চলছে — ${String(Math.ceil(state.cooldownSeconds))}s অপেক্ষা করুন। (Rate-limit cooldown — please wait ${String(Math.ceil(state.cooldownSeconds))}s.)`;
  }
  return null;
}

/** Honest partial-failure note for template apply (M3): files that
 * failed to write are named instead of the success message claiming
 * the whole template is ready. Null when everything landed. */
export function templateFailureNote(failedPaths: string[]): string | null {
  if (failedPaths.length === 0) return null;
  return `⚠️ ${String(failedPaths.length)}টি ফাইল সংরক্ষণ করা যায়নি: ${failedPaths.join(', ')} — ওই পেজগুলো খুলবে না, আবার টেমপ্লেটটি ব্যবহার করে দেখুন। (Some template files could not be saved: ${failedPaths.join(', ')}.)`;
}

/** R2-P3-S24-M1: deferral is decided PER SESSION. A turn detached by
 * switching away keeps running server-side for its own session; a
 * cloud pull for that session must defer even though it is not the
 * current one, or the turn's next save overwrites the pulled copy.
 * `turnRunning` is the current-session flag set; `liveTurnSessionIds`
 * carries every session with a live or detached-but-running turn. */
export function shouldDeferCloudPull(args: {
  sessionId: string;
  currentSessionId: string | null;
  turnRunning: boolean;
  liveTurnSessionIds: ReadonlySet<string> | readonly string[];
}): boolean {
  const liveIds = args.liveTurnSessionIds;
  const live = Array.isArray(liveIds)
    ? (liveIds as readonly string[]).includes(args.sessionId)
    : (liveIds as ReadonlySet<string>).has(args.sessionId);
  if (live) return true;
  return args.currentSessionId === args.sessionId && args.turnRunning;
}

export interface PendingCloudPull {
  session: ChatSession;
  baseline: ChatSession | null;
  /** Google account uid the pull was deferred under. A pull must
   * never merge after sign-out or into a different account. */
  accountId: string;
}

/** R2-P3-S24-M1: pending deferred pulls keyed by session (the old
 * single slot let a second pull silently overwrite the first) and
 * bound to the account that deferred them (sign-out / account change
 * clears them instead of merging one account's pull into another's
 * local session on a shared browser). */
export class PendingCloudPullStore {
  private map = new Map<string, PendingCloudPull>();

  get size(): number {
    return this.map.size;
  }

  set(pending: PendingCloudPull): void {
    this.map.delete(pending.session.id);
    this.map.set(pending.session.id, pending);
    while (this.map.size > 100) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  peek(sessionId: string): PendingCloudPull | undefined {
    return this.map.get(sessionId);
  }

  /** Consume the pull for `sessionId` only if it belongs to
   * `accountId`; a mismatched entry is dropped, never merged. */
  get(sessionId: string, accountId: string): PendingCloudPull | undefined {
    const pending = this.map.get(sessionId);
    if (!pending) return undefined;
    this.map.delete(sessionId);
    return pending.accountId === accountId ? pending : undefined;
  }

  delete(sessionId: string): void {
    this.map.delete(sessionId);
  }

  /** Drop every pull not deferred under `accountId` (null = signed
   * out: drop all). */
  clearForAccount(accountId: string | null): void {
    for (const [id, pending] of this.map) {
      if (accountId === null || pending.accountId !== accountId) {
        this.map.delete(id);
      }
    }
  }
}

/** R2-P3-S24-M2: why a checkpoint restore must refuse right now, or
 * null when it may proceed. Restore replaces messages/HTML/files and
 * writes disk; racing a turn, live call, template apply, or an
 * unknown background-job state overwrites live work. */
export function checkpointRestoreBlockedMessage(state: {
  workRunning: boolean;
  liveCallActive: boolean;
  applyingTemplate: boolean;
  jobStateUnknown: boolean;
}): string | null {
  if (state.liveCallActive) {
    return 'লাইভ কল চলছে — কল শেষ করে চেকপয়েন্ট ফেরান। (A live call is running — end the call, then restore the checkpoint.)';
  }
  if (state.applyingTemplate) {
    return 'টেমপ্লেট বসানো হচ্ছে — শেষ হলে চেকপয়েন্ট ফেরান। (A template is being applied — restore the checkpoint when it finishes.)';
  }
  if (state.workRunning) {
    return 'কাজ চলছে — শেষ হলে চেকপয়েন্ট ফেরান। (Work is already running — restore the checkpoint when it finishes.)';
  }
  if (state.jobStateUnknown) {
    return 'ব্যাকগ্রাউন্ড কাজ আছে কিনা যাচাই হচ্ছে — এক মুহূর্ত পরে আবার চেষ্টা করুন। (Checking for background work — try again in a moment.)';
  }
  return null;
}

/** R2-P3-S24-L1: the jobs array of a /api/jobs body, or null when the
 * body is malformed. A 200 without a `jobs` array is a failed read,
 * NOT "no job running" — treating it as empty unblocked sends and
 * removed Stop while a job ran. */
export function jobsArrayFromResponse(data: unknown): unknown[] | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const jobs = (data as { jobs?: unknown }).jobs;
  return Array.isArray(jobs) ? jobs : null;
}

/** RAM B1 (750 h protection, P16-hours.md): the /api/jobs poll gate.
 * Render free services spin down after 15 min without inbound
 * traffic, so ANY recurring poll keeps the API awake (and burning
 * the shared 750 instance-hours) for as long as a tab stays open —
 * slowing the interval cannot help, the poll must actually stop.
 * The gate: poll every 5 s only while a job for the session is
 * queued/working (polling is load-bearing then — it detects
 * completion and keeps the service awake for the running job);
 * pause while the tab is hidden; when no job is running the poll
 * stops entirely and a single resume probe runs on the next
 * interaction / visibility return / back-online. While the job
 * state is still unknown, retrying is what unblocks sends, so
 * retries continue — but only up to the idle timeout since the
 * last interaction or successful probe, so a dead server or a
 * forgotten tab cannot keep the service awake forever; the next
 * interaction or visibility return resumes probing.
 *
 * AUDIT2 F7 / AUDIT3 M10: a KNOWN queued/working job is different —
 * it keeps polling past the idle timeout even while probes keep
 * failing. The old gate fell into the idle-timeout branch, so after
 * 120 s of failed probes polling stopped with a job known to be
 * running: completion was never detected and sends stayed blocked
 * until the user interacted. A running job is exactly the state
 * polling exists for (and the service is awake doing the work
 * anyway); only a successful probe reporting done/failed, or the
 * tab hiding, stops it. */
export const JOB_POLL_INTERVAL_MS = 5000;
export const JOB_POLL_IDLE_TIMEOUT_MS = 120000;
/** AUDIT3 M10: a hung /api/jobs fetch must not wedge the poll loop
 * (jobPollInFlightRef stuck true forever). Probes abort after this
 * long and count as a failed probe for the gate, which reschedules
 * (a known running job keeps polling; a waking service answers a
 * later probe). 30 s bounds a genuinely hung connection without
 * aborting slow-but-alive responses. */
export const JOB_POLL_FETCH_TIMEOUT_MS = 30000;
/** Minimum gap between interaction-triggered resume probes, so
 * typing/clicking in an idle tab probes at most this often instead
 * of turning back into a poll. Visibility-return and back-online
 * probes are not throttled (leave/return must re-sync at once). */
export const JOB_POLL_RESUME_THROTTLE_MS = 30000;

/** Delay before the next /api/jobs probe, or null to stop polling
 * (resume is event-driven: interaction / visibility / online).
 * `msSinceActivityOrSuccess` is the time since the last user
 * interaction or successful probe, whichever is later. */
export function jobPollNextDelayMs(state: {
  hasRunningJob: boolean;
  stateUnknown: boolean;
  probeOk: boolean;
  documentHidden: boolean;
  msSinceActivityOrSuccess: number;
}): number | null {
  // Hidden tab: pause. The visibility-return probe resumes and
  // re-decides, so completion is still detected on return.
  if (state.documentHidden) return null;
  // A known queued/working job: keep polling until a probe reports
  // it done/failed (that probe returns hasRunningJob=false below) —
  // including through failing probes past the idle timeout (F7/M10:
  // stopping here strands a known-running job undetected).
  if (state.hasRunningJob) return JOB_POLL_INTERVAL_MS;
  // No job, state known, probe healthy: idle — stop entirely.
  if (!state.stateUnknown && state.probeOk) return null;
  // State unknown and/or probes failing with no known job: retry,
  // bounded by the idle timeout so the retry loop itself cannot pin
  // the service awake. Interaction/visibility/online resume after
  // the stop.
  return state.msSinceActivityOrSuccess < JOB_POLL_IDLE_TIMEOUT_MS
    ? JOB_POLL_INTERVAL_MS
    : null;
}

/** R2-P3-S24-L3: /api/tools/file-write reports success in the body of
 * a 200 (`{ success: boolean }`); HTTP-ok alone is not a write. */
export function fileWriteSucceeded(httpOk: boolean, body: unknown): boolean {
  if (!httpOk) return false;
  return typeof body === 'object' && body !== null
    && (body as { success?: unknown }).success === true;
}

export interface HydrationMessage {
  role: 'user' | 'model';
  parts: { text: string }[];
  isFinished?: boolean;
  isError?: boolean;
  imageUrl?: string;
}

const STOPPED_NOTE_TEXT = '⏹ Turn stopped.';

/** R2-P3-S24-L5: merge a server turn's prompt + committed text into
 * the local message list. The old hydration added the prompt only to
 * an empty list and the text only onto an unfinished bubble or after
 * a trailing user bubble, so a turn started on another device (or one
 * whose local bubble was already finished by an error/stopped note)
 * settled with its prompt and answer silently dropped. Here each is
 * appended when not already represented in the FINAL turn (dedupe by
 * content within that turn only — a repeated prompt from an earlier
 * turn must not suppress the new one), and a finished error/stopped
 * bubble is replaced by the server's real text. */
export function hydrateServerTurnMessages<M extends HydrationMessage>(
  prev: M[],
  prompt: string | undefined,
  committedText: string | undefined,
  finished: boolean,
  createUser: (text: string) => M,
  createModel: (text: string, finished: boolean) => M,
): M[] {
  let updated = [...prev];
  // The final turn = trailing model bubbles + the user bubble before
  // them (if any). Representation is judged inside it only.
  const finalTurnStart = (): number => {
    let i = updated.length;
    while (i > 0 && updated[i - 1].role === 'model') i -= 1;
    if (i > 0 && updated[i - 1].role === 'user') i -= 1;
    return i;
  };
  if (prompt) {
    const finalTurn = updated.slice(finalTurnStart());
    const promptIdx = finalTurn.findIndex(
      (m) => m.role === 'user' && m.parts[0]?.text === prompt,
    );
    // A matching final user bubble represents this prompt UNLESS a
    // finished real answer already follows it and the server text is
    // different/absent — then that was a completed earlier turn with
    // the same prompt and this is a new turn repeating it.
    const completedEarlierAnswer = promptIdx >= 0 && finalTurn
      .slice(promptIdx + 1)
      .some((m) => m.role === 'model' && m.isFinished !== false && m.isError !== true
        && Boolean(m.parts[0]?.text) && m.parts[0]?.text !== STOPPED_NOTE_TEXT
        && m.parts[0]?.text !== committedText);
    const represented = promptIdx >= 0 && !completedEarlierAnswer;
    if (!represented) {
      // Insert before any trailing model bubbles of the final turn so
      // prompt precedes its answer; otherwise append.
      let insertAt = updated.length;
      while (insertAt > 0 && updated[insertAt - 1].role === 'model') insertAt -= 1;
      // Only splice into the middle when those trailing bubbles are
      // not a completed earlier answer with no prompt of their own:
      // an unfinished/error/stopped trailing bubble belongs to this
      // turn; a finished real answer is a previous turn, so the new
      // prompt goes after it.
      const trailing = updated[insertAt];
      const belongsToThisTurn = trailing !== undefined
        && (trailing.isFinished === false || trailing.isError === true
          || trailing.parts[0]?.text === STOPPED_NOTE_TEXT || !trailing.parts[0]?.text);
      if (!belongsToThisTurn) insertAt = updated.length;
      updated = [...updated.slice(0, insertAt), createUser(prompt), ...updated.slice(insertAt)];
    }
  }
  if (committedText) {
    const represented = updated
      .slice(finalTurnStart())
      .some((m) => m.role === 'model' && m.parts[0]?.text === committedText);
    if (!represented) {
      const last = updated.at(-1);
      const replaceable = last?.role === 'model'
        && (last.isFinished === false || last.isError === true
          || last.parts[0]?.text === STOPPED_NOTE_TEXT || !last.parts[0]?.text);
      if (replaceable && last) {
        const replacement = createModel(committedText, finished);
        updated = [...updated.slice(0, -1), { ...last, ...replacement, isError: replacement.isError, imageUrl: replacement.imageUrl ?? last.imageUrl }];
      } else {
        updated = [...updated, createModel(committedText, finished)];
      }
    } else if (finished) {
      // Already represented: just make sure it reads finished.
      const idx = updated.map((m) => m.role === 'model' && m.parts[0]?.text === committedText)
        .lastIndexOf(true);
      if (idx >= 0 && updated[idx].isFinished === false) {
        updated = updated.map((m, i) => (i === idx ? { ...m, isFinished: true } : m));
      }
    }
  }
  return updated;
}

/** R2-P3-S24-L6: image-attach guards. A very large photo read whole
 * into a data URL + decoded bitmap can OOM a 4 GB phone before the
 * 1024px downscale ever runs; a zero-dimension image produced a 0×0
 * canvas whose data URL split yielded `base64: undefined`. */
export const MAX_IMAGE_ATTACH_BYTES = 15 * 1024 * 1024;

export function imageAttachSizeError(sizeBytes: number): string | null {
  if (sizeBytes <= MAX_IMAGE_ATTACH_BYTES) return null;
  const mb = Math.round(MAX_IMAGE_ATTACH_BYTES / (1024 * 1024));
  return `ছবিটি অনেক বড় — সর্বোচ্চ ${String(mb)} MB পর্যন্ত ছবি দেওয়া যাবে, ছোট করে আবার চেষ্টা করুন। (Image is too large — maximum ${String(mb)} MB.)`;
}

export function scaledImageDimensions(
  width: number,
  height: number,
  maxSide = 1024,
): { width: number; height: number } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function base64FromDataUrl(dataUrl: string): string | null {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const base64 = dataUrl.slice(comma + 1);
  return /^[A-Za-z0-9+/]+={0,2}$/.test(base64) ? base64 : null;
}

/** Pass4 M5: chat imageUrl origin allowlist. Persisted/cloud chat
 * records are untrusted input — an arbitrary imageUrl rendered into
 * <img> is a tracking/IP-leak beacon (and a javascript:/data:text
 * smuggling surface). Only origins the app itself produces survive:
 * data:image/* (user uploads, canvas JPEG), blob: (same-origin
 * object URLs), same-origin paths/URLs (/generated/…), and the
 * image CDNs the app itself uses (Pollinations generation,
 * Unsplash template/media photos). Everything else is dropped.
 * `origin` is injectable for tests; defaults to location.origin. */
const CHAT_IMAGE_CDN_HOSTS = new Set(['image.pollinations.ai', 'images.unsplash.com']);
const CHAT_IMAGE_DATA_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)(?:;[^,]*)?,/i;
export function allowedChatImageUrl(value: unknown, origin?: string): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  // Browsers strip tabs/newlines inside URLs and treat backslashes
  // as slashes — reject any such smuggling outright.
  if (/[\s\\\u0000-\u001f\u007f]/.test(value)) return undefined;
  if (/^data:/i.test(value)) {
    // Uploads are downscaled canvas JPEGs; cap generously so a
    // poisoned record cannot pin an unbounded string in state.
    return value.length <= 16 * 1024 * 1024 && CHAT_IMAGE_DATA_RE.test(value) ? value : undefined;
  }
  if (value.length > 2048) return undefined;
  const selfOrigin = origin
    ?? (typeof location !== 'undefined' ? location.origin : undefined);
  if (/^blob:/i.test(value)) {
    // blob:<origin>/<uuid> — only this origin's object URLs.
    const inner = value.slice('blob:'.length);
    if (!selfOrigin) return undefined;
    try {
      return new URL(inner).origin === selfOrigin ? value : undefined;
    } catch {
      return undefined;
    }
  }
  // Same-origin relative path (generated images: /generated/…).
  // Protocol-relative //host and /\host are NOT same-origin.
  if (value.startsWith('/')) {
    return value.startsWith('//') ? undefined : value;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  if (selfOrigin && url.origin === selfOrigin) return value;
  if (url.protocol === 'https:' && !url.port && CHAT_IMAGE_CDN_HOSTS.has(url.hostname)) {
    return value;
  }
  return undefined;
}

/** Pass2 B16-M5: parse pixel dimensions from the image HEADER only
 * (PNG IHDR / GIF LSD / JPEG SOF / WebP VP8*) so a decompression
 * bomb is rejected before any full decode on a 4 GB phone.
 * Returns null when the header is unrecognised/truncated. */
export function imageHeaderDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const u16le = (o: number): number => bytes[o] | (bytes[o + 1] << 8);
  const u16be = (o: number): number => (bytes[o] << 8) | bytes[o + 1];
  const u32be = (o: number): number =>
    ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
  const ascii = (o: number, n: number): string =>
    String.fromCharCode(...bytes.subarray(o, o + n));
  if (bytes.length >= 24 && bytes[0] === 0x89 && ascii(1, 3) === 'PNG' && ascii(12, 4) === 'IHDR') {
    return { width: u32be(16), height: u32be(20) };
  }
  if (bytes.length >= 10 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) {
    return { width: u16le(6), height: u16le(8) };
  }
  if (bytes.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    const kind = ascii(12, 4);
    if (kind === 'VP8X' && bytes.length >= 30) {
      const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return { width: w, height: h };
    }
    if (kind === 'VP8L' && bytes.length >= 25) {
      const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    if (kind === 'VP8 ' && bytes.length >= 30) {
      return { width: u16le(26) & 0x3fff, height: u16le(28) & 0x3fff };
    }
    return null;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let o = 2;
    while (o + 9 < bytes.length) {
      if (bytes[o] !== 0xff) return null;
      const marker = bytes[o + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: u16be(o + 7), height: u16be(o + 5) };
      }
      const len = u16be(o + 2);
      if (len < 2) return null;
      o += 2 + len;
    }
  }
  return null;
}

/** Pixel-count ceiling for uploads (40 MP ≈ a big phone photo). */
export const MAX_IMAGE_PIXELS = 40_000_000;

export function imagePixelError(dims: { width: number; height: number } | null): string | null {
  // C16-M4: unparseable header fails CLOSED — the old null pass fell
  // through to a full decode, exactly the decompression bomb.
  if (!dims) return 'ছবিটির মাপ বোঝা যায়নি — অন্য একটি JPG/PNG ছবি পাঠান। (Could not read the image dimensions.)';
  if (dims.width <= 0 || dims.height <= 0 || dims.width * dims.height > MAX_IMAGE_PIXELS) {
    return 'ছবিটির মাপ অনেক বড় — ছোট মাপের ছবি পাঠান। (Image dimensions are too large.)';
  }
  return null;
}

/** Animated GIF/WebP detection for the first-frame notice (B16-L3). */
export function isAnimatedImage(bytes: Uint8Array): boolean {
  const ascii = (o: number, n: number): string =>
    String.fromCharCode(...bytes.subarray(o, o + n));
  if (bytes.length >= 6 && ascii(0, 4) === 'GIF8') {
    let frames = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9) frames += 1;
      if (frames > 1) return true;
    }
    return false;
  }
  if (bytes.length >= 21 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    return ascii(12, 4) === 'VP8X' && (bytes[20] & 0x02) !== 0;
  }
  return false;
}

/** C16-L4: JPEG EXIF orientation (1-8) from the APP1 segment, so a
 * resize target can swap width/height for orientations 5-8 instead
 * of squash-resizing a rotated phone photo. Null when absent. */
export function jpegExifOrientation(bytes: Uint8Array): number | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const u16be = (o: number): number => (bytes[o] << 8) | bytes[o + 1];
  let o = 2;
  while (o + 4 <= bytes.length && bytes[o] === 0xff) {
    const marker = bytes[o + 1];
    const len = u16be(o + 2);
    if (len < 2) return null;
    if (marker === 0xe1 && o + 10 <= bytes.length
      && String.fromCharCode(...bytes.subarray(o + 4, o + 10)) === 'Exif\0\0') {
      const tiff = o + 10;
      if (tiff + 8 > bytes.length) return null;
      const le = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
      const u16 = (p: number): number => (le ? bytes[p] | (bytes[p + 1] << 8) : u16be(p));
      const u32 = (p: number): number => (le
        ? (bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16) | (bytes[p + 3] << 24)) >>> 0
        : ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]) >>> 0);
      const ifd = tiff + u32(tiff + 4);
      if (ifd + 2 > bytes.length) return null;
      const entries = u16(ifd);
      for (let i = 0; i < entries; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 12 > bytes.length) return null;
        if (u16(e) === 0x0112) {
          const v = u16(e + 8);
          return v >= 1 && v <= 8 ? v : null;
        }
      }
      return null;
    }
    if (marker === 0xda) return null; // SOS: header over
    o += 2 + len;
  }
  return null;
}
