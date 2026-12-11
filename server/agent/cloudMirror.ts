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
export interface CloudMirror<T> {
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
  save(data: T, updatedAtMs: number): Promise<void>;
  /** Delete the cloud record. Optional: registries that never delete
   * need not implement it. Never throws — a failed delete resolves
   * and the next prune retries it. */
  delete?(): Promise<void>;
}
