// Durable-registry cloud mirror — Round 4 final audit, slice 03
// (S03 H1/H2: the cookie-store claim, session-owners registry and
// pairing registry all lived in ephemeral data/ and were wiped on
// every Render redeploy).
//
// A registry's durable home is one Firestore document; its data/
// file stays as the offline fallback and local mirror. The mirror
// interface is deliberately tiny and transport-agnostic so tests can
// inject an in-memory fake (no Firestore, no network) and production
// wires the real Firestore mirror in durableRegistries.ts.
//
// Merge rule (enforced by every registry's hydrate step, not here):
// the cloud document wins when it is at least as new as the file
// (updatedAtMs >= file mtime); the file wins ONLY when it is strictly
// newer — i.e. it holds a write the cloud has not seen yet (a failed
// cloud save) — and is then pushed UP to the cloud at once. A stale
// file never silently overrides a Firestore record.
export type MirrorLoadOutcome = 'record' | 'empty' | 'unknown';
export interface CloudMirror<T> {
  /** A20-H1: per-call outcome (no shared mutable probe race). */
  loadWithOutcome?(): Promise<{ outcome: MirrorLoadOutcome; record: { updatedAtMs: number; data: T } | null }>;
  /** The cloud record, or null when no record exists / the stored
   * shape fails validation. THROWS on a transport failure
   * (R2-P3-S07-H2/H3) so a hydrate can tell "empty" from "unread"
   * and stay unsettled instead of settling on a guess. */
  load(): Promise<{ updatedAtMs: number; data: T } | null>;
  /** R2-P3-S06-M1: outcome of the most recent load() — 'empty' only
   * when the cloud document provably does not exist, 'unknown' when
   * the load failed / the shape was invalid (load() returns null for
   * both, so callers that must not write over an unseen record need
   * this to tell a fresh registry from an outage). Optional: fakes
   * and registries that do not care may omit it (treated unknown). */
  lastLoadOutcome?(): 'record' | 'empty' | 'unknown' | null;
  /** Persist a snapshot with its write time. Never throws (a failed
   * write resolves — the file still holds the snapshot and the next
   * hydrate adopts it up). */
  save(data: T, updatedAtMs: number): Promise<void | boolean>;
  /** Delete the cloud record. Optional: registries that never delete
   * need not implement it. Never throws — a failed delete resolves
   * and the next prune retries it. */
  delete?(): Promise<void | boolean>;
}

export type MirrorFlushStatus = 'saved' | 'gated' | 'timed-out' | 'failed' | 'idle';
/** A20-M3: coalescing serial saver — only the latest snapshot is
 * retained while a save is in flight (bounded memory), and flush
 * reports saved/gated/timed-out/failed distinctly. */
export class CoalescingMirrorSaver<T> {
  private inFlight: Promise<void> | null = null;
  private latest: { mirror: CloudMirror<T>; snapshot: T; updatedAtMs: number } | null = null;
  private lastResult: MirrorFlushStatus = 'idle';
  enqueue(mirror: CloudMirror<T>, snapshot: T, updatedAtMs: number): void {
    this.latest = { mirror, snapshot: JSON.parse(JSON.stringify(snapshot)) as T, updatedAtMs };
    if (!this.inFlight) this.inFlight = this.drain();
  }
  private async drain(): Promise<void> {
    while (this.latest) {
      const job = this.latest; this.latest = null;
      try {
        const r = await job.mirror.save(job.snapshot, job.updatedAtMs);
        this.lastResult = r === false ? 'failed' : 'saved'; // C20-H4: save()===false (size/LWW/gate) is a failure to persist, never labelled 'gated'
      } catch (err) {
        this.lastResult = 'failed';
        // A01-L6: surface cloud-save failure instead of swallowing —
        // a silently failing whole-document save ends durability.
        console.error('[cloud-mirror] Registry cloud save failed:', err instanceof Error ? err.message : String(err));
      }
    }
    this.inFlight = null;
  }
  promise(): Promise<void> | null { return this.inFlight; }
  async flush(timeoutMs = 10_000): Promise<MirrorFlushStatus> {
    if (!this.inFlight) return this.lastResult;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timed = await Promise.race([
      this.inFlight.then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), timeoutMs); }),
    ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
    return timed ? 'timed-out' : this.lastResult;
  }
}
