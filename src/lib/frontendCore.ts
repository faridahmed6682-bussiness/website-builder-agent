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
        } catch {
          // A failed save never blocks later saves for the session.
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
