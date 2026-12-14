// Durable turn checkpoints (Slice B — background execution,
// diagnosis §8.2).
//
// Turn checkpoints lived only in data/turn-checkpoints/ (ephemeral
// disk on Render: wiped on every redeploy), so a re-attaching client
// after a restart/redeploy found nothing and boot resume could never
// fire. This module moves them to the EXISTING Firestore durable
// store — the same nexus_users/{uid}/serverState collection the four
// registries use (durableRegistries.ts) — one document per session:
//
//   nexus_users/{uid}/serverState/turn-<sanitized-session-id>
//     { updatedAtMs, schemaVersion: 1, data: PersistedTurnRecord }
//
// No new collection, no new service: Firestore is already in use and
// the doc shape follows the registry pattern ({ updatedAtMs,
// schemaVersion, data }) exactly. The disk file stays as the local
// cache / offline fallback (turnState.ts keeps writing it first).
//
// Two Firestore facts shape this module, both handled here so no
// other caller has to think about them:
//   1. Firestore rejects `undefined` field values. The sanitized
//      record legitimately carries them (optional fields such as
//      checkpoint/finalError/detail are `undefined` when unset), so
//      every save strips undefined values recursively first —
//      without this, nearly every cloud save would throw (swallowed
//      by the best-effort mirror) and the store would silently hold
//      nothing.
//   2. A Firestore document caps at 1 MiB. A pathological turn
//      (250 capped steps + 40k committedText + an uncapped
//      geminiNextPayload) can exceed it, so saves over 900_000 bytes
//      are skipped with a log line instead of failing: the disk cache
//      still holds the record, and loads fall back to it.
//
// Env-gating is the same as the registries: cloud is available only
// when getFirestoreDb() / getCloudUid() resolve (service-account JSON
// + AGENT_FIRESTORE_UID); otherwise createFirestoreTurnStore()
// returns null and turnState stays disk-only. Every method never
// throws — a Firestore outage degrades to the disk cache.
//
// Pruning: one doc per session accumulates forever, so
// pruneDurableTurnCheckpoints() deletes terminal (non-running) docs
// older than 7 days, and pruneDiskTurnCheckpoints() deletes the
// matching terminal files from data/turn-checkpoints/. Both run once,
// fire-and-forget, at boot (server.ts); running turns and fresh
// terminal turns are never touched — a re-attaching client after a
// redeploy still finds them.
import fs from 'node:fs/promises';
import { scrubKeyMaterial } from './keyScrub.ts';
import path from 'node:path';
import { getCloudUid, getFirestoreDb } from './durableMemory.ts';
import {
  SERVER_STATE_COLLECTION,
  firestoreMirror,
} from './durableRegistries.ts';
import type { CloudMirror } from './cloudMirror.ts';
import {
  getCheckpointsDir,
  getDurableTurnStore,
  sanitizeCheckpointSessionId,
  setDurableTurnStore,
  type DurableTurnStore,
  type PersistedTurnRecord,
  type TurnActionStep,
  type TurnCheckpointSnapshot,
  type TurnTeamStatus,
} from './turnState.ts';

/** Doc-id prefix inside the serverState collection (listing filters
 * on it, so repo-work and registry docs are never mistaken for turn
 * checkpoints). */
export const TURN_CHECKPOINT_DOC_PREFIX = 'turn-';

/** Default prune bound: terminal turn docs older than this are
 * deleted at boot. Running turns are never pruned. */
export const TURN_CLOUD_PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Firestore document cap is 1 MiB; stay safely under it (the stored
 * envelope adds updatedAtMs/schemaVersion on top of the record). */
export const TURN_CLOUD_MAX_BYTES = 900_000;

export function turnCheckpointDocId(sessionId: string): string {
  return `${TURN_CHECKPOINT_DOC_PREFIX}${sanitizeCheckpointSessionId(sessionId)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recursively drop `undefined`-valued keys (objects) — Firestore
 * rejects undefined field values anywhere in the document, including
 * inside arrays. Arrays keep their length (an undefined element
 * becomes null — our arrays never hold undefined elements, only
 * objects with undefined optional fields).
 */
export function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => (v === undefined ? null : stripUndefinedDeep(v))) as T;
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value; // Date/Map/Timestamp untouched
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = stripUndefinedDeep(v);
    }
    return out as T;
  }
  return value;
}

/** Serialised size of the record as it would be stored (undefined
 * stripped, as in save). Infinity when it cannot be serialised. */
export function turnRecordCloudBytes(record: PersistedTurnRecord): number {
  try {
    return Buffer.byteLength(JSON.stringify(stripUndefinedDeep(record)), 'utf-8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** B20-L4: trim an oversized checkpoint to fit the cloud budget
 * instead of skipping the cloud save entirely (the long/complex
 * turns are exactly the ones whose resume matters). Tails are kept
 * (newest text/steps/logs); identity/status/checkpoint scalars are
 * never touched. Returns the trimmed record, or null when even the
 * minimal shape does not fit. */
export function trimTurnRecordForCloud(record: PersistedTurnRecord, maxBytes = TURN_CLOUD_MAX_BYTES): PersistedTurnRecord | null {
  if (turnRecordCloudBytes(record) <= maxBytes) return record;
  const out: PersistedTurnRecord = {
    ...record,
    committedText: record.committedText ?? '',
    actionSteps: [...(record.actionSteps ?? [])],
    activityLogs: [...(record.activityLogs ?? [])],
    checkpoint: record.checkpoint ? { ...record.checkpoint } : undefined,
  };
  for (let round = 0; round < 24; round++) {
    if (turnRecordCloudBytes(out) <= maxBytes) return out;
    let shrank = false;
    if (out.committedText.length > 4096) { out.committedText = out.committedText.slice(-Math.floor(out.committedText.length / 2)); shrank = true; }
    if (out.actionSteps.length > 10) { out.actionSteps = out.actionSteps.slice(-Math.ceil(out.actionSteps.length / 2)); shrank = true; }
    if (out.activityLogs.length > 10) { out.activityLogs = out.activityLogs.slice(-Math.ceil(out.activityLogs.length / 2)); shrank = true; }
    if (out.checkpoint?.openAiTailMessages && out.checkpoint.openAiTailMessages.length > 4) {
      out.checkpoint.openAiTailMessages = out.checkpoint.openAiTailMessages.slice(-Math.ceil(out.checkpoint.openAiTailMessages.length / 2));
      shrank = true;
    }
    if (out.checkpoint?.geminiLastToolResults && out.checkpoint.geminiLastToolResults.length > 4096) {
      out.checkpoint.geminiLastToolResults = out.checkpoint.geminiLastToolResults.slice(-4096);
      shrank = true;
    }
    if (out.actionLog && out.actionLog.length > 4096) { out.actionLog = out.actionLog.slice(-4096); shrank = true; }
    if (!shrank) break;
  }
  return turnRecordCloudBytes(out) <= maxBytes ? out : null;
}

const TURN_STATUSES = new Set(['running', 'done', 'exhausted', 'error', 'cancelled']);

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function validateTurnActionStep(value: unknown): TurnActionStep | null {
  if (!isRecord(value)) return null;
  return {
    id: asString(value.id),
    kind: asString(value.kind, 'command'),
    label: asString(value.label, 'Step'),
    detail: asOptionalString(value.detail),
    details: asOptionalString(value.details),
    output: asOptionalString(value.output),
    status: value.status === 'running' || value.status === 'error' ? value.status : 'done',
    toolName: asOptionalString(value.toolName),
    filePath: asOptionalString(value.filePath),
    durationSec: typeof value.durationSec === 'number' ? value.durationSec : undefined,
    isError: asOptionalBoolean(value.isError),
    timestamp: asNumber(value.timestamp),
  };
}

function validateCheckpoint(value: unknown): TurnCheckpointSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const validated: TurnCheckpointSnapshot = {
    roundsCompleted: asNumber(value.roundsCompleted),
    mutatedFiles: asStringArray(value.mutatedFiles),
    didMutateFiles: value.didMutateFiles === true,
    calledAnyTool: value.calledAnyTool === true,
    planCompleted: value.planCompleted === true,
    skillsRead: asStringArray(value.skillsRead),
    repairRounds: asNumber(value.repairRounds),
    roundExtensions: typeof value.roundExtensions === 'number' ? value.roundExtensions : undefined,
    finalRoundExtensions: typeof value.finalRoundExtensions === 'number' ? value.finalRoundExtensions : undefined,
    repairOutputTokens: asNumber(value.repairOutputTokens),
    turnStartedAtMs: asNumber(value.turnStartedAtMs),
    verificationDone: value.verificationDone === true,
    continuationNudges: asNumber(value.continuationNudges),
    reviewed: value.reviewed === true,
    verifyFailures: typeof value.verifyFailures === 'number' ? value.verifyFailures : undefined,
    verificationFailedThisTurn: asOptionalBoolean(value.verificationFailedThisTurn),
    repairBriefOutstanding: asOptionalBoolean(value.repairBriefOutstanding),
    repairMeteringActive: asOptionalBoolean(value.repairMeteringActive),
    failedToolCalls: typeof value.failedToolCalls === 'number' ? value.failedToolCalls : undefined,
    consecutiveToolFailures: typeof value.consecutiveToolFailures === 'number' ? value.consecutiveToolFailures : undefined,
    lastToolFailedName: asOptionalString(value.lastToolFailedName)?.slice(0, 128),
    lastToolFailedError: asOptionalString(value.lastToolFailedError)?.slice(0, 500),
    toolCallCounts: isRecord(value.toolCallCounts)
      ? Object.fromEntries(Object.entries(value.toolCallCounts).slice(0, 100)
          .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
          .map(([k, v]) => [k.slice(0, 500), v as number]))
      : undefined,
    mutatedChars: typeof value.mutatedChars === 'number' ? value.mutatedChars : undefined,
    escalatedToOpenRouter: asOptionalBoolean(value.escalatedToOpenRouter),
    repeatedCompileFailures: typeof value.repeatedCompileFailures === 'number' ? value.repeatedCompileFailures : undefined,
    buildTestSkipped: asOptionalString(value.buildTestSkipped)?.slice(0, 500),
    repairMeteringRounds: typeof value.repairMeteringRounds === 'number' ? value.repairMeteringRounds : undefined,
    visualQaSkippedNoted: asOptionalBoolean(value.visualQaSkippedNoted),
    buildTestSkippedNoted: asOptionalBoolean(value.buildTestSkippedNoted),
    gatesSkippedNoted: asOptionalBoolean(value.gatesSkippedNoted),
    visualQaSkipped: asOptionalString(value.visualQaSkipped)?.slice(0, 500),
    gatesSkipped: asOptionalString(value.gatesSkipped)?.slice(0, 500),
    geminiLastToolResults: asOptionalString(value.geminiLastToolResults),
    geminiHasProgress: asOptionalBoolean(value.geminiHasProgress),
    openAiTailMessages: Array.isArray(value.openAiTailMessages)
      ? (value.openAiTailMessages as unknown[]).filter(isRecord).map((m) => ({
          role:
            m.role === 'system' || m.role === 'user' || m.role === 'assistant' || m.role === 'tool'
              ? m.role
              : 'assistant',
          content: m.content === null ? null : asString(m.content),
          ...(typeof m.tool_call_id === 'string' ? { tool_call_id: m.tool_call_id } : {}),
          // R2-P2-S01-M4: keep tool_calls through the cloud round-trip.
          ...(Array.isArray(m.tool_calls)
            ? {
                tool_calls: (m.tool_calls as unknown[]).filter(isRecord).flatMap((tc) =>
                  typeof tc.id === 'string' && isRecord(tc.function) && typeof tc.function.name === 'string'
                    ? [{ id: tc.id, type: 'function' as const, function: { name: tc.function.name, arguments: asString(tc.function.arguments) } }]
                    : []),
              }
            : {}),
        }))
      : undefined,
  };
  // The checkpoint carries forward-compatible extras the typed shape
  // does not name (e.g. geminiNextPayload — the disk sanitizer
  // preserves it by spread, and resume reads it). Keep them; the
  // validated fields above always win for the fields they name.
  const extras: Record<string, unknown> = {};
  if (value.geminiNextPayload !== undefined && JSON.stringify(value.geminiNextPayload)?.length <= 200_000) extras.geminiNextPayload = value.geminiNextPayload;
  return { ...extras, ...validated };
}

/**
 * Validate a stored turn record, or null when the shape is wrong (a
 * corrupt cloud doc reads as "no record" — the disk fallback stands,
 * and the next save overwrites the bad doc). Strict on identity and
 * status (turnId, sessionId, a known TurnStatus); tolerant elsewhere,
 * with defaults for missing fields — only our own sanitized writer
 * produces these docs, so a partial doc is a corrupt doc, not an
 * older schema.
 */
export function validatePersistedTurnRecord(value: unknown): PersistedTurnRecord | null {
  if (!isRecord(value)) return null;
  if (typeof value.turnId !== 'string' || !value.turnId) return null;
  if (typeof value.sessionId !== 'string' || !value.sessionId) return null;
  if (typeof value.status !== 'string' || !TURN_STATUSES.has(value.status)) return null;
  const record: PersistedTurnRecord = {
    turnId: value.turnId,
    sessionId: value.sessionId,
    ownerKey: asString(value.ownerKey, 'legacy'),
    mode: asString(value.mode, 'general'),
    prompt: asString(value.prompt),
    status: value.status as PersistedTurnRecord['status'],
    startedAt: Math.min(asNumber(value.startedAt), Date.now() + 300_000),
    updatedAt: Math.min(asNumber(value.updatedAt), Date.now() + 300_000),
    actionSteps: Array.isArray(value.actionSteps)
      ? (value.actionSteps as unknown[])
          .map(validateTurnActionStep)
          .filter((s): s is TurnActionStep => s !== null)
      : [],
    activityLogs: asStringArray(value.activityLogs),
    actionLog: value.actionLog === null ? null : asOptionalString(value.actionLog) ?? null,
    modifiedFiles: asStringArray(value.modifiedFiles),
    committedText: asString(value.committedText),
    teamStatuses: Array.isArray(value.teamStatuses)
      ? (value.teamStatuses as unknown[]).filter(isRecord).map(
          (t): TurnTeamStatus => ({
            agent: asString(t.agent),
            status: asString(t.status),
            detail: asOptionalString(t.detail),
          }),
        )
      : [],
    pendingQuestion:
      isRecord(value.pendingQuestion) &&
      typeof value.pendingQuestion.questionId === 'string' &&
      Array.isArray(value.pendingQuestion.questions)
        ? (value.pendingQuestion as unknown as PersistedTurnRecord['pendingQuestion'])
        : null,
    failedApis: Array.isArray(value.failedApis)
      ? (value.failedApis as unknown[]).filter(isRecord).map((f) => ({
          keyName: asString(f.keyName),
          provider: asString(f.provider),
          model: asString(f.model),
          reason: asString(f.reason),
          ...(typeof f.keyId === 'string' ? { keyId: f.keyId } : {}),
          ...(typeof f.statusCode === 'number' ? { statusCode: f.statusCode } : {}),
          timestamp: asNumber(f.timestamp),
        }))
      : [],
    doneFiles: asStringArray(value.doneFiles),
    pendingFiles: asStringArray(value.pendingFiles),
    failedFiles: asStringArray(value.failedFiles),
  };
  // Optional fields, kept only when the stored type matches.
  if (typeof value.googleSub === 'string' || value.googleSub === null) {
    record.googleSub = value.googleSub;
  }
  if (typeof value.jobId === 'string') record.jobId = value.jobId;
  if (typeof value.selectedModel === 'string') record.selectedModel = value.selectedModel;
  if (typeof value.preferredProvider === 'string') record.preferredProvider = value.preferredProvider;
  if (typeof value.developerPersona === 'string') record.developerPersona = value.developerPersona;
  if (typeof value.customSystemInstruction === 'string') {
    record.customSystemInstruction = value.customSystemInstruction;
  }
  if (
    value.outputFormat === 'auto' ||
    value.outputFormat === 'markdown' ||
    value.outputFormat === 'json'
  ) {
    record.outputFormat = value.outputFormat;
  }
  if (typeof value.multiAgent === 'boolean') record.multiAgent = value.multiAgent;
  if (typeof value.coderEngine === 'string') record.coderEngine = value.coderEngine;
  if (typeof value.origin === 'string') record.origin = value.origin;
  if (typeof value.preferOnlyCustomKeys === 'boolean') {
    record.preferOnlyCustomKeys = value.preferOnlyCustomKeys;
  }
  if (typeof value.stickyKeyId === 'string' || value.stickyKeyId === null) {
    record.stickyKeyId = value.stickyKeyId;
  }
  if (typeof value.finishedAt === 'number' && Number.isFinite(value.finishedAt)) {
    record.finishedAt = value.finishedAt;
  }
  if (typeof value.latestImageUrl === 'string') record.latestImageUrl = scrubKeyMaterial(value.latestImageUrl);
  if (Array.isArray(value.imageUrls)) record.imageUrls = value.imageUrls.filter((u): u is string => typeof u === 'string').slice(-12).map((u) => scrubKeyMaterial(u));
  if (typeof value.previewUrl === 'string') record.previewUrl = value.previewUrl;
  if (isRecord(value.keyInfo)) {
    const ki: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value.keyInfo)) {
      ki[k] = typeof v === 'string' ? scrubKeyMaterial(v).slice(0, 500) : v;
    }
    record.keyInfo = ki;
  }
  if (value.usage !== undefined) record.usage = value.usage;
  if (typeof value.finalError === 'string') record.finalError = scrubKeyMaterial(value.finalError).slice(0, 2000);
  if (typeof value.isAuthError === 'boolean') record.isAuthError = value.isAuthError;
  if (typeof value.isExhausted === 'boolean') record.isExhausted = value.isExhausted;
  if (isRecord(value.terminalEvent)) {
    // Scrub-on-load: a record written before a scrub fix round-trips clean.
    const te = { ...(value.terminalEvent as Record<string, unknown>) };
    for (const k of ['error', 'message', 'finalError']) {
      if (typeof te[k] === 'string') te[k] = scrubKeyMaterial(te[k] as string).slice(0, 2000);
    }
    record.terminalEvent = te;
  }
  const checkpoint = validateCheckpoint(value.checkpoint);
  if (checkpoint) record.checkpoint = checkpoint;
  return record;
}

/**
 * A Firestore-backed DurableTurnStore, or null when the cloud is
 * unavailable (no service-account JSON / uid, or the Admin SDK failed
 * to init) — the caller then stays disk-only. One document per
 * session in the existing serverState collection, via the shared
 * firestoreMirror factory (same { updatedAtMs, schemaVersion, data }
 * envelope as the four registries). Reads/writes never throw.
 */
export function createFirestoreTurnStore(): DurableTurnStore | null {
  const db = getFirestoreDb();
  const uid = getCloudUid();
  if (!db || !uid) return null;
  const collectionRef = db.collection('nexus_users').doc(uid).collection(SERVER_STATE_COLLECTION);

  const mirrorFor = (sessionId: string): CloudMirror<PersistedTurnRecord> | null =>
    firestoreMirror(turnCheckpointDocId(sessionId), validatePersistedTurnRecord);
  // A09-L2: boot calls list() twice (resume + prune) — memoise for
  // 30s, invalidated on save/delete.
  let listCache: { at: number; value: Array<{ sessionId: string; updatedAtMs: number; data: PersistedTurnRecord }> } | null = null;

  return {
    async load(sessionId: string) {
      try {
        const mirror = mirrorFor(sessionId);
        if (!mirror) return null;
        const loaded = await mirror.load();
        if (loaded && loaded.data.sessionId !== sessionId && sanitizeCheckpointSessionId(loaded.data.sessionId) !== sanitizeCheckpointSessionId(sessionId)) return null;
        return loaded;
      } catch { return null; }
    },
    async save(sessionId: string, data: PersistedTurnRecord, updatedAtMs: number) {
      // Firestore rejects undefined values anywhere in the doc and
      // caps docs at 1 MiB: strip the former, skip (with a log line)
      // the latter. The disk cache still holds the skipped record,
      // and loads fall back to it.
      // S5 (memory fix): stringify once per save — the old code called
      // turnRecordCloudBytes() twice (check + log line), building the
      // whole serialised record string twice.
      const recordBytes = turnRecordCloudBytes(data);
      // B20-L4: trim to fit rather than disk-only.
      const toSave = recordBytes > TURN_CLOUD_MAX_BYTES ? trimTurnRecordForCloud(data) : data;
      if (!toSave) {
        console.warn(
          `[durableTurnStore] Skipping cloud save for ${sessionId}: record is ` +
            `${String(recordBytes)} bytes and cannot be trimmed under the ${String(TURN_CLOUD_MAX_BYTES)}-byte cloud budget; disk cache still holds it.`,
        );
        return;
      }
      if (toSave !== data) {
        console.warn(`[durableTurnStore] Trimmed oversized checkpoint for ${sessionId} (${String(recordBytes)} bytes) to fit the cloud budget; disk cache keeps the full record.`);
      }
      listCache = null;
      const mirror = mirrorFor(sessionId);
      if (mirror) await mirror.save(stripUndefinedDeep(toSave), updatedAtMs);
    },
    async delete(sessionId: string) {
      listCache = null;
      const mirror = mirrorFor(sessionId);
      if (!mirror) return false;
      return (await mirror.delete?.()) !== false; // C20-M5
    },
    async deleteByDocId(docId: string) {
      try { await collectionRef.doc(docId).delete(); return true; } catch { return false; }
    },
    async list() {
      if (listCache && Date.now() - listCache.at < 30_000) return listCache.value;
      try {
        // A09-L2: prefix range query + cap instead of reading the
        // whole serverState collection.
        // B20-M6: paginate (bounded 4x500) and keep the NEWEST 500 —
        // an unordered limit(500) made records beyond the cut
        // arbitrarily invisible to boot resume/prune.
        const docs: Array<{ id: string; data: () => unknown }> = [];
        let cursor: unknown = null;
        for (let page = 0; page < 4; page++) {
          let query = collectionRef
            .where('__name__', '>=', TURN_CHECKPOINT_DOC_PREFIX)
            .where('__name__', '<', `${TURN_CHECKPOINT_DOC_PREFIX}\uf8ff`)
            .limit(500);
          if (cursor) query = query.startAfter(cursor as never);
          const snap = await query.get();
          docs.push(...snap.docs);
          if (snap.docs.length < 500) break;
          cursor = snap.docs[snap.docs.length - 1];
        }
        const out: Array<{ sessionId: string; docId?: string; updatedAtMs: number; data: PersistedTurnRecord }> = [];
        for (const doc of docs) {
          if (!doc.id.startsWith(TURN_CHECKPOINT_DOC_PREFIX)) continue;
          const raw: unknown = doc.data() ?? {};
          if (!isRecord(raw)) continue;
          const updatedAtMs =
            typeof raw.updatedAtMs === 'number' && Number.isFinite(raw.updatedAtMs) ? raw.updatedAtMs : 0;
          const data = validatePersistedTurnRecord(raw.data);
          if (!data) continue;
          out.push({ sessionId: data.sessionId, docId: doc.id, updatedAtMs: Math.min(updatedAtMs, Date.now() + 300_000), data });
        }
        out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
        const newest = out.slice(0, 500);
        listCache = { at: Date.now(), value: newest };
        return newest;
      } catch {
        return [];
      }
    },
  };
}

/**
 * Install the Firestore turn store at boot. Best-effort and never
 * throws: with no cloud configured this is a no-op and turnState
 * stays disk-only. Returns true when the mirror was installed.
 */
export function initDurableTurnStore(): boolean {
  try {
    const store = createFirestoreTurnStore();
    setDurableTurnStore(store);
    if (store) {
      console.log(
        '[startup] Durable turn checkpoints: Firestore mirror installed ' +
          '(nexus_users/{uid}/serverState/turn-<session>); disk stays as the local cache.',
      );
    }
    return store !== null;
  } catch {
    setDurableTurnStore(null);
    return false;
  }
}

/**
 * Delete terminal (non-running) cloud turn docs older than maxAgeMs
 * (default 7 days) so the serverState collection does not grow one
 * doc per session forever. Running turns and fresh terminal turns
 * are never touched. Best-effort, never throws; returns how many
 * docs were deleted. Runs once at boot (fire-and-forget).
 */
export async function pruneDurableTurnCheckpoints(
  maxAgeMs: number = TURN_CLOUD_PRUNE_AGE_MS,
  now: number = Date.now(),
): Promise<number> {
  const store = getDurableTurnStore();
  if (!store) return 0;
  let removed = 0;
  try {
    const all = await store.list();
    for (const entry of all) {
      // A09-L2: running checkpoints older than the prune age are
      // retired too — otherwise stale running records accumulate and
      // are re-listed every boot when resume keeps deferring.
      const last =
        entry.updatedAtMs ||
        (typeof entry.data.updatedAt === 'number' ? entry.data.updatedAt : 0) ||
        (typeof entry.data.startedAt === 'number' ? entry.data.startedAt : 0);
      if (!Number.isFinite(last) || now - last <= maxAgeMs) continue;
      try {
        const ok = entry.docId && store.deleteByDocId ? await store.deleteByDocId(entry.docId) : await store.delete(entry.sessionId);
        if (ok !== false) removed++;
      } catch {
        // Best-effort per doc; the next boot retries it.
      }
    }
  } catch {
    return removed;
  }
  return removed;
}

/**
 * Delete terminal (non-running) turn-checkpoint FILES older than
 * maxAgeMs (default 7 days) from the disk cache dir
 * (data/turn-checkpoints/, one JSON file per session) — the disk
 * mirror of pruneDurableTurnCheckpoints(), which only prunes the
 * cloud half. Without this the dir grows one file per session
 * forever (disk growth, not heap, but unbounded).
 *
 * Same rules as the cloud prune: running turns and fresh terminal
 * turns are never touched; a record with no usable timestamp is
 * never deleted (fail closed, like the cloud prune); an unreadable
 * or unparseable file is left alone. Repo-work files sharing the
 * dir (<session>.repo-work.json) and data/chats/ (user data) are
 * never touched. Best-effort, never throws; returns how many files
 * were deleted. Runs once at boot (fire-and-forget), after boot
 * resume has already read the running checkpoints (server.ts).
 */
export async function pruneDiskTurnCheckpoints(
  maxAgeMs: number = TURN_CLOUD_PRUNE_AGE_MS,
  now: number = Date.now(),
): Promise<number> {
  const dir = getCheckpointsDir();
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return 0; // No dir yet — nothing to prune.
  }
  const baseWithSep = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
  let removed = 0;
  for (const file of files) {
    // Turn checkpoints only: skip repo-work files sharing this dir
    // and the atomic-write tmp files (not .json).
    if (!file.endsWith('.json') || file.endsWith('.repo-work.json')) continue;
    const target = path.resolve(dir, file);
    if (!target.startsWith(baseWithSep)) continue;
    try {
      // A09-L2: capped read — a hand-grown file is not read whole.
      const stat = await fs.stat(target);
      if (stat.size > 2 * 1024 * 1024) {
        if (now - stat.mtimeMs > maxAgeMs) { await fs.unlink(target); removed++; }
        continue;
      }
      const raw = await fs.readFile(target, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) continue;
      // Running records retire by age like terminal ones (A09-L2).
      const updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : NaN;
      const startedAt = typeof parsed.startedAt === 'number' ? parsed.startedAt : NaN;
      const last = Number.isFinite(updatedAt) ? updatedAt : startedAt;
      if (!Number.isFinite(last) || now - last <= maxAgeMs) continue;
      await fs.unlink(target);
      removed++;
    } catch {
      // Best-effort per file; the next boot retries it.
    }
  }
  return removed;
}
