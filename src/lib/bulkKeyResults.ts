// Pass3 C13-H1: Dashboard bulk-add result mapping, robust to BOTH
// server contracts. The signed-in bulk path once reported every
// added key as "already in the pool" because result rows were
// matched by a display hint whose ellipsis form differed between
// stores ('AIza' vs 'AIza…'). The client must therefore never
// depend on one exact shape:
//   - current: { added: [{index,…}], rejected: [{index,status,reason}] }
//   - per-input: { results: [{index, id|reason|status}] }
//   - hint-only rows (no index): matched FIFO within the same
//     provider by hint with the ellipsis normalised away.
// An 'added' verdict always wins over a later 'rejected' row for
// the same input, and an input the server never mentions is
// reported as unconfirmed (kept for retry), never as added/exists.
// Key values are never read here — only provider + masked hint.

export type BulkKeyStatus = 'added' | 'exists' | 'failed' | 'unrecognized';

export interface BulkKeyResultRow {
  provider: string;
  hint: string;
  status: BulkKeyStatus;
  message?: string;
}

export interface BulkChunkItem {
  resultIdx: number;
  provider: string;
  hint: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** 'AIza…' / 'AIza' / '…AIza' all normalise to 'AIza'. */
export function normalizeBulkHint(hint: string | undefined): string {
  return (hint ?? '').replace(/…/g, '').trim();
}

function statusOf(value: unknown, fallback: BulkKeyStatus): BulkKeyStatus {
  return value === 'added' || value === 'exists' || value === 'failed' || value === 'unrecognized'
    ? value
    : fallback;
}

/**
 * Apply one chunk's server reply onto `results` (mutated in place,
 * indexed by each item's resultIdx). Returns false when the reply
 * carries no recognisable result rows at all, so the caller can
 * show its generic "unexpected reply" message instead.
 */
export function applyBulkChunkResults(
  results: BulkKeyResultRow[],
  chunkItems: BulkChunkItem[],
  payload: unknown,
): boolean {
  if (!isRecord(payload)) return false;
  const addedArr = Array.isArray(payload.added) ? payload.added : null;
  const rejArr = Array.isArray(payload.rejected) ? payload.rejected : null;
  const resultsArr = Array.isArray(payload.results) ? payload.results : null;
  if (!addedArr && !rejArr && !resultsArr) return false;

  const settled = new Set<number>(); // chunk positions with a verdict
  const addedPositions = new Set<number>();

  const positionFor = (row: unknown): number | undefined => {
    if (typeof row === 'number') {
      const idx = asIndex(row);
      return idx !== undefined && idx < chunkItems.length ? idx : undefined;
    }
    if (!isRecord(row)) return undefined;
    const idx = asIndex(row.index);
    if (idx !== undefined) return idx < chunkItems.length ? idx : undefined;
    // Hint-only row: FIFO among unsettled same-provider items whose
    // normalised hint matches. Hints are first-4 only, so this is a
    // last resort for a legacy contract — never preferred over index.
    const hint = normalizeBulkHint(asString(row.hint));
    if (!hint) return undefined;
    const provider = asString(row.provider);
    for (let pos = 0; pos < chunkItems.length; pos += 1) {
      if (settled.has(pos)) continue;
      const item = chunkItems[pos];
      if (provider && item.provider !== provider) continue;
      if (normalizeBulkHint(item.hint) === hint) return pos;
    }
    return undefined;
  };

  const applyRow = (row: unknown, kind: 'added' | 'rejected' | 'result'): void => {
    const pos = positionFor(row);
    if (pos === undefined) return;
    const item = chunkItems[pos];
    const rec = isRecord(row) ? row : {};
    let status: BulkKeyStatus;
    if (kind === 'added') status = 'added';
    else if (kind === 'rejected') status = statusOf(rec.status, 'failed');
    else if (rec.id !== undefined && rec.id !== null && rec.id !== '') status = 'added';
    else status = statusOf(rec.status, rec.reason ? 'failed' : 'failed');
    // Added wins: a duplicate/conflicting rejected row for an input
    // already confirmed added must not flip it back to exists/failed
    // (that flip is what kept added keys in the paste box for retry).
    if (addedPositions.has(pos) && status !== 'added') return;
    if (status === 'added') addedPositions.add(pos);
    settled.add(pos);
    results[item.resultIdx] = status === 'added'
      ? { provider: item.provider, hint: item.hint, status }
      : {
          provider: item.provider,
          hint: item.hint,
          status,
          message: asString(rec.reason) || asString(rec.message) || 'ব্যর্থ হয়েছে',
        };
  };

  for (const row of addedArr ?? []) applyRow(row, 'added');
  for (const row of resultsArr ?? []) applyRow(row, 'result');
  for (const row of rejArr ?? []) applyRow(row, 'rejected');

  // Inputs the server never mentioned: unconfirmed, kept for retry.
  for (let pos = 0; pos < chunkItems.length; pos += 1) {
    if (settled.has(pos)) continue;
    const item = chunkItems[pos];
    results[item.resultIdx] = {
      provider: item.provider,
      hint: item.hint,
      status: 'failed',
      message: 'সার্ভার এই key-র ফল জানায়নি — Keys তালিকায় দেখে আবার চেষ্টা করুন।',
    };
  }
  return true;
}
