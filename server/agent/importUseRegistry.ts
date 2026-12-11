// In-use registry for imported repo clones (R2-P3-S09-M5).
//
// pruneImportedRepos (nexusTools.ts) evicts projects/import_* dirs by
// age/count. A plain github_import being coded in during a normal turn
// has no repo-work checkpoint and its top-dir mtime does not move when
// files in subdirs are edited, so past the 1 h grace window the 21st
// subsequent import could delete the clone mid-work. Any turn whose
// session IS an import session (and the repo-work code step) marks the
// clone in use here for the turn's lifetime; prune honours the mark.
// Leaf module (no imports) so both nexusTools and apiOrchestrator can
// use it without a cycle.

const inUseCounts = new Map<string, number>();

/** Mark an import clone in use; returns an idempotent release fn.
 * Refcounted — overlapping turns on the same clone each hold a mark. */
export function markImportedRepoInUse(importId: string): () => void {
  const id = (importId ?? '').trim();
  if (!id.startsWith('import_')) return () => {};
  inUseCounts.set(id, (inUseCounts.get(id) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (inUseCounts.get(id) ?? 1) - 1;
    if (next <= 0) inUseCounts.delete(id);
    else inUseCounts.set(id, next);
  };
}

export function isImportedRepoInUse(importId: string): boolean {
  return (inUseCounts.get(importId) ?? 0) > 0;
}

export function importedRepoIdsInUse(): ReadonlySet<string> {
  return new Set(inUseCounts.keys());
}
