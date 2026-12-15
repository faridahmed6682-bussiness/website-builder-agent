import { GoogleGenAI, Type, ThinkingLevel, FunctionResponse, type FunctionDeclaration, type FunctionCall, type GenerateContentConfig, type Content, type Part } from "@google/genai";
import { fetchAllowlisted, jinaReaderUrl, stripUrlCredentials, redactUrlForLog , isSsrfRefusal } from './ssrfFetch.ts';
import { wrapUntrustedWebContent } from './untrustedContent.ts';
import { readCappedBodyText, readCappedBodyTextOrThrow } from './cappedBody.ts';
import { envProviderKeys, cleanEnvKeyValue } from './envKeys.ts';
import { runWithTurnIdentity, updateTurnIdentity } from './turnIdentity.ts';
import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { serverTools, executeServerTool, isRecord, strField, listSessionHtmlFiles, CORE_TOOL_NAMES, selectTurnTools, inlineSkillFullText, type ToolExecutionContext } from "./geminiService.ts";
import { getMcpTools, executeMcpTool, isMcpToolName, mcpToOpenAITools } from "../mcp/index.ts";
import { pingWorkerHealth } from "../worker/verifyExecutor.ts";
import { matchSkillsForPrompt, getSkillByName } from "./skillsRegistry.ts";
import { autoDeployWebsiteFromText, getNexusSystemInstruction, prepareGeminiHistoryAndLastMessage, type SystemInstructionOptions } from "./websiteDeployer.ts";
import { routeTurnModel, turnReasoningEffort, classifyTask, modeTurnTask, cheapChain, chatOnce, chatChain, firstCheapOpenRouterFreeModel, type PlanningEffort } from "./llmClient.ts";
import { getRouterApiKey, isRouterKeyVisibleTo, NO_PROVIDER_KEYS_MESSAGE, NO_PROVIDER_KEYS_CODE, KEY_POOL_READ_FAILED_MESSAGE } from "../router/keys.ts";
import { decideIntent, getCasualSystem, TASK_VERBS, hasUrlOrCodeSignal, isMidTaskConfirmation, detectPreferredBuildStack, type BuildStack } from "./intentGate.ts";
// FreeAI keyless free tier (S1): static chain + synthetic keys +
// eligibility (freeAi.ts), admission caps (freeTierCaps.ts, S3).
import {
  isFreeAiKeyId,
  evaluateFreeTierEligibility, isFreeTierToolAllowed,
  markFreeTierExecCtx, isFreeTierExecCtx,
  FREEAI_UNAVAILABLE_CODE, FREE_TIER_UNAVAILABLE_MESSAGE_BN,
  FREE_TIER_VERIFY_SKIPPED_NOTE_BN, FREE_TIER_TURN_NOTE,
} from "./freeAi.ts";
// Generic free-provider registry (freeProviders.ts): lanes beyond
// FreeAI (Z.ai/Agnes/Requesty/Cloudflare/Kilo + chat fallbacks),
// per-lane circuit breaker, synthetic entries, chat walker.
import {
  isFreeTierConfigured, isFreeTierKeyId, freeProviderIdForKeyId,
  freeProviderForKeyId, freeProviderKeyPriority,
  freeProviderEndpointForKeyId, freeProviderHeadersForKeyId,
  freeProviderStripParamsForKeyId, isFreeLaneModel,
  isFreeProviderCircuitOpen, noteFreeProviderFailure,
  noteFreeProviderSuccess, buildFreeProviderKeyConfigs, noteFreeProviderAttempt, freeProviderById,
  freeProviderChatOnce, FREE_TIER_UNAVAILABLE_CODE, freeChatDisclosureLanes,
  freeLaneSlotAvailable, acquireFreeLaneSlot, releaseFreeLaneSlot, isFreeLaneSlotBusyError,
  normalizePreferredFreeLaneId, isFreeTrainOrCautionLane, isFreeProviderLaneConfigured,
} from "./freeProviders.ts";
import {
  admitFreeTurn, recordFreeTurnUsage, freeTierEnabled,
  recordFreeBuildEscalation, noteFreeTierUpstreamFailure,
  noteFreeTierUpstreamSuccess, releaseFreeSlot, ensureFreeTierCapsReady, touchFreeSlot, 
} from "./freeTierCaps.ts";
import { loadPerChatMemory, buildPerChatMemoryBlock, recordChatTurn } from "./perChatMemory.ts";
import { buildBasePrompt, loadPersona } from "./persona.ts";
import { matchDirectCommand, resolveBrowserWork, getCachedToolResult, setCachedToolResult, applyDirectEdit, captureDirectToolFingerprint } from "./directTools.ts";
import { buildCacheKey, buildCacheConfigScope, buildCacheContextScope, buildCacheModelKey, getBuildCacheEntry, recordBuildCacheHit, noteBuildCacheGatedOut, setBuildCacheEntry, normalizeBuildPrompt, readBuildCacheProjectState, isSafeBuildCachePreviewTarget, isCacheHitSafeForProject, BUILD_CACHE_MAX_HTML_BYTES } from "./buildCache.ts";
import { readUserMemory, saveChatTurn, loadChat, listProjects, listChats } from "./memory.ts";
import { ownerKeyForPairing, ownerMatches, isOwnerKey, getSessionOwner, waitForSessionOwnersHydrated, projectDirStem } from "./sessionOwnership.ts";
import { isPairingRevoked, isOwnerPairing, waitForPairingRegistryHydrated } from "./pairingRegistry.ts";
// Repo-work mode (R1, 2026-12-07): "work on an existing repo" — core
// (parse/derive/guard/PR body/checkpoint/flow) lives in repoWork.ts;
// this file only wires the real step implementations + turn hook.
import {
  parseRepoWorkRequest,
  validateExplicitRepoWorkRequest,
  deriveRepoWorkBranch,
  isProtectedBranch,
  buildRepoWorkPrBody,
  collectRepoWorkPublishFiles,
  summarizeRepoWorkVerify,
  loadRepoWorkCheckpoint,
  repoWorkRequestMatchesCheckpoint,
  isResumableRepoWorkPublishFailure,
  isValidGitBranchName,
  hasRepoWorkPullUrl,
  runRepoWorkFlow,
  loadRepoWorkPublish,
  REPO_WORK_SUBTURN_MARKER,
  type RepoWorkState,
  type RepoWorkPhase,
  type RepoWorkFlowDeps,
  type RepoWorkFlowContext,
  type RepoWorkPublishModule,
} from "./repoWork.ts";
// Allow-list read for the repo-work gate — the SAME read path the MCP
// call-time gate uses (resolveGitHubAllowedRepos: per-user doc + env).
import { resolveGitHubAllowedRepos, GITHUB_MCP_DEF, resolveGitHubMcpToken } from "../mcp/servers/github.ts";
import { markImportedRepoInUse } from "./importUseRegistry.ts";
import { isMcpServerEnabledForUser } from "../mcp/config.ts";
import { googleUidForPairing } from "./googleSignIn.ts";
import { createVersion } from "./versions.ts";
import { splitHistoryWindow, ensureRollingSummary, summaryTurn } from "./historyWindow.ts";
import { readLessons, recordLesson } from "./lessons.ts";
import { newTurnUsage, addLlmStep, addToolCall, usageTotals, recordTurnUsage, costTierOfModel, estimateTokens, toolsSchemaTokensEstimate, sessionUsageSummary, type TurnUsage } from "./usage.ts";
import { parseSseUsageChunk } from "../router/index.ts";
import { hasAnyRouterKey, hasAnyConfiguredRouterKey } from "../router/keys.ts";
import { tryRunParallelBuild, clearParallelBuildForSession, sessionFileTarget, type CoderEngine } from "./parallelBuild.ts";
import { ensureScaffold, sessionDirFor, noteSerialScaffoldPlan, peekSerialScaffoldPlan, takeSerialScaffoldPlan, clearSerialScaffoldPlan } from "./ensureScaffold.ts";
import { logTurnMemory } from "./memoryInstrumentation.ts";
import { persistPlanFiles, readPersistedPlan, syncPlanTasksProgress } from "./planFile.ts";
import { listJobs } from "./jobs.ts";
import {
  createActiveTurn,
  attachTurnSubscriber,
  emitTurnEvent,
  finalizeActiveTurn,
  getActiveTurnForSession,
  getTurnById,
  getTurnRecordForSession,
  listActiveTurnsForOwner,
  loadTurnCheckpoint,
  listInterruptedTurnCheckpoints,
  saveTurnCheckpoint,
  markSessionResumeStarted,
  markSessionResumeFinished,
  checkpointAgeMs,
  formatCheckpointAgeMs,
  isCheckpointStaleForResume,
  markStaleInterruptedCheckpoint,
  markInterruptedCheckpoint,
  RESUME_STALENESS_MS,
  syncTurnCheckpointData,
  recordTurnFailedApi,
  recordTurnFailedFile,
  clearPendingQuestionFromTurn,
  forceFinalizeStuckTurn,
  capPersistedToolCallArguments,
  type ActiveTurn,
  type FailedApiAttempt,
  type PersistedTurnRecord,
  type TurnCompileVerdict,
  type PersistedOpenAIMessageSummary,
} from "./turnState.ts";
// R1 C1/H1/M1: tool-failure escalation (OpenRouter :free, never Hydrogen),
// verify-gated escalation decisions, and Qwen-style loop discipline
// (duplicate-call answers + stuck-loop detection). All three modules are
// pure / filesystem-only — no import cycles with this orchestrator.
import { escalationDecision, verifyRepairPrompt, escalationLogLine, REPAIR_CONFIG_GUARDRAIL, finalCheckGiveUpDecision, MAX_REPAIR_ROUNDS, MAX_FINAL_ROUND_EXTENSIONS, TURN_MAX_MS, repairBudgetCheck, repairCapStopNote, isTurnTimeLimitEnforced, type RepairBudgetCheck } from "./verifyEscalation.ts";
// D-slice: the gate lives in verifyEscalation.ts (pure leaf module) so
// parallelBuild.ts can call it without a module cycle; re-exported here
// so existing importers keep working unchanged.
export { isTurnTimeLimitEnforced };
import {
  dedupeToolCalls,
  createLoopTracker,
  toolCallFingerprint,
  batchFingerprint,
  nativeToolCallIdentity,
  loopDetectedNote,
  canonicalizeToolArgs,
  LOOP_DETECTION_REPEATS,
} from "./agentLoop.ts";
import { describeImage, describeLiveView, describeLivePageText, isLoginPage, visualQACheck, asksAboutImage } from "./vision.ts";
import { getLiveFrame, getLiveSnapshot, formatLiveElements, livePageText, getScreenshot, canAccessLiveSession, isWorkerBodyTooLargeError } from "./browserWorker.ts";
import { runPostBuildGates } from "./verifyGates.ts";
import { runPostMergeTypeGate } from "./typeGate.ts";
import { runAxeAccessibilityScan, formatAxeViolationFindings } from "./axeScan.ts";
import { checkBrowserTaskBudget, formatBrowserTaskBudgetSpent, browserTaskProgressText, newBrowserTaskBudget, BROWSER_TASK_MAX_ROUNDS, BROWSER_TASK_LIVE_VIEW_MAX } from "./browserTaskBudget.ts";
import { CODING_SKILLS_REGISTRY } from "./skillsRegistry.ts";
import {
  getChainForTask, nextAfterFailure, noteModelAttempt, recordModelSuccess, recordModelFailure,
  parseRetryAfter, degradationBetween, handoffNote, isModelLive, isModelExcluded, isNonGenerativeModel, isExpiredFreeModel, isExplicitModelAdmissible,
  classifyRateLimit, limitLabel, nextMidnightPacificMs, firstOpenRouterFreeModel, listCatalogIds,
  getPreferredModelForTask, providerOf, CATALOG_FETCH_MAX_BYTES, CATALOG_MAX_ID_LENGTH, validateFreeLlmApiUrl,
  isFreeAllowlistedModel, isModelHealthy, expectedProviderForModelId, servingKeyNamespace,
  type TaskKind, type RateLimitKind,
} from "./modelChain.ts";
import { getGoogleIdentity, verifyFirebaseIdToken, revalidateCheckpointUid, roleForEmail, isDeployedEnvironment } from './googleSignIn.ts';
import { readPoolKeysForCall, isKeyPoolDocInvalid, KEY_POOL_READ_FAILED_CODE, KEY_POOL_DOC_INVALID_CODE, setPoolKeyDisabled, type UserKeyProvider } from './userKeyPools.ts';
import {
  getKeyState as getPersistedKeyState,
  isOverDailyBudget,
  pacificDayString,
  recordKeySuccess as persistKeySuccess,
  recordDeliveredUses as persistDeliveredUses,
  recordKeyCooldown as persistKeyCooldown,
  recordKeyFailure as persistKeyFailure,
  reserveDailyUse as persistReserveDailyUse,
  refundDailyUse as persistRefundDailyUse,
  disableKey as persistDisableKey,
  reenableIfDisabled as persistReenableIfDisabled,
  dailyBudgetFor,
  getProjectId as getPersistedProjectId,
  providerUsesToday as getPersistedProviderUsesToday,
  keyFingerprint,
  listKeyStates,
  projectUnitKey,
  pruneKeyStates,
  setProjectId as persistSetProjectId,
  setKeyGroup as persistSetKeyGroup,
  normalizeKeyGroup,
  isPermanentInvalidKeyError,
  INVALID_KEY_MESSAGE,
} from "./keyState.ts";

export type ApiProviderId = 'gemini' | 'openrouter' | 'groq' | 'cerebras' | 'mistral' | 'grok' | 'custom' | 'freellmapi';

export interface KeyConfig {
  id: string;
  provider: ApiProviderId;
  name: string;
  apiKey: string;
  model: string;
  baseUrl?: string;
  isActive: boolean;
  rpmLimit: number;
  status?: 'healthy' | 'cooldown' | 'error';
  lastError?: string | null;
  /** Phase 5: user-supplied Gemini project label. Keys sharing a label
   * share one 500/day project budget; a key with no label is its own
   * project unit. Groq/OpenRouter quotas are org/account-wide, so the
   * label does not group them — it is still stored and shown. */
  projectId?: string;
  /** Optional Gmail/account group label used for interleaved rotation and
   * per-Gmail parallel coder assignment. */
  group?: string;
  /** Pairing that added this secrets-pool key (S18-H7): the nexus_pair_id
   * that saved it, or null for the legacy/default owner. Keys saved
   * before this stamp existed have no value — they belong to the owner. */
  addedBy?: string | null;
  /** Google sign-in (2026-12-06): the Firebase Auth `uid` that owns
   * this key (per-user Firestore pool keys, or JSON-pool keys claimed /
   * stamped while signed in). A stamped key is visible only to that account. */
  googleSub?: string | null;
  maxTokensCap?: number;
  maxTokensFloor?: number;
}

export type SseSendEvent = (data: Record<string, unknown>) => void;

interface StatusError extends Error {
  status?: number;
  code?: unknown;
}

// Pass2 B23-L1: errMsgText SCRUBS (like server.ts errMsg) — the raw
// variant was the trap behind the unscrubbed SSE error sites.
// Diagnostic words survive scrubbing, so classifiers reading the
// result (429/quota/network) are unaffected.
function errMsgText(err: unknown, fallback = '', literalSecrets?: readonly (string | null | undefined)[]): string {
  const raw = err instanceof Error ? (err.message || fallback)
    : isRecord(err) && typeof err.message === 'string' ? (err.message || fallback)
    : typeof err === 'string' ? (err || fallback)
    : fallback;
  // C23-L4: callers with the in-use key in scope pass it so a bare
  // echo of a custom/opaque lane key is scrubbed too.
  return scrubKeyMaterial(raw, literalSecrets);
}

function errStatusNum(err: unknown): number | undefined {
  if (!isRecord(err) && !(err instanceof Error)) return undefined;
  const s = (err as { status?: unknown }).status;
  return typeof s === 'number' ? s : undefined;
}

function errCodeVal(err: unknown): unknown {
  if (!isRecord(err) && !(err instanceof Error)) return undefined;
  return (err as { code?: unknown }).code;
}

function strArrField(obj: Record<string, unknown>, key: string): string[] | undefined {
  const v = obj[key];
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === 'string');
}

function numField(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  return typeof v === 'number' ? v : undefined;
}

function isKeyConfigLike(v: unknown): v is KeyConfig {
  return (
    isRecord(v) &&
    typeof v.id === 'string' &&
    typeof v.provider === 'string' &&
    typeof v.name === 'string' &&
    typeof v.apiKey === 'string' &&
    typeof v.model === 'string'
  );
}

interface OpenAIToolCallState {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface OpenAIMessage {
  role: string;
  content: string | null;
  tool_calls?: OpenAIToolCallState[];
  tool_call_id?: string;
}

interface KeyRuntimeStats {
  timestamps: number[]; // timestamps in last 60s
  cooldownUntil: number;
  totalRequests: number;
  lastError: string | null;
  lastUsedAt: number;
  /** Which budget the last 429 hit: rpm | tpm | rpd (null = no rate limit seen). */
  limitKind?: RateLimitKind | null;
  limitAt?: number;
  /** Midnight-Pacific reset time (ms epoch) when limitKind is rpd. */
  dailyResetAt?: number;
  /** Phase 2: manually disabled in the persisted store — never selected
   * until enableKey() + the next rehydrate (loadSecrets, each turn). */
  disabled?: boolean;
  disabledReason?: string | null;
  /** Phase 3: per-day use count + its Pacific-day bucket, rehydrated from
   * the persisted store (see rehydrateKeyStats) and bumped by
   * recordKeySuccess — selectBestKey skips a key at its daily budget. */
  usesToday: number;
  dayBucket: string;
  /** Verified Firebase Auth uid for user-scoped keys (undefined = shared/env). */
  ownerUid?: string;
}

const keyStatsMap = new Map<string, KeyRuntimeStats>();

/** RAM S10 (R13 §4): cap the in-memory lastError at 120 chars,
 * matching the persisted key-state twin (keyState.ts) — the raw
 * provider error text used to be retained whole per key. */
export const KEY_STATS_LAST_ERROR_MAX_CHARS = 120;

/** Test-only: how many entries the in-memory key-stats map holds
 * (R4 F-10: entries for deleted keys must be pruned on rehydrate). */
export function keyStatsCountForTests(): number {
  return keyStatsMap.size;
}

// Phase 5: per-project uses today, keyed by project unit
// (`project:<id>` for a labelled key, `key:<fingerprint>` for an
// unlabeled key — see projectUnitKey in keyState.ts). Rebuilt from the
// persisted store at every rehydrate (loadSecrets, once per turn) and
// bumped by recordKeySuccess, so selectBestKey sees this turn's
// successes without an async store read. Gemini's free quota is per
// Google Cloud project (500/day) — two keys in one project share one
// budget; Groq/OpenRouter quotas are org/account-wide, so the map is
// only consulted for Gemini. A stale bucket reads as 0 (fail open —
// the next rehydrate rebuilds it).
const projectUsesMap = new Map<string, number>();
let projectUsesDayBucket = '';

function projectUnitOf(k: KeyConfig): string {
  const unit = k.projectId ? `project:${k.projectId}` : `key:${keyFingerprint(k.apiKey)}`;
  return k.googleSub ? `${k.googleSub}:${unit}` : unit;
}

function rollProjectUsesIfNeeded(now: number): void {
  const today = pacificDayString(now);
  if (projectUsesDayBucket !== today) {
    projectUsesMap.clear();
    projectUsesDayBucket = today;
  }
}

function projectUsesTodayFor(unit: string): number {
  rollProjectUsesIfNeeded(Date.now());
  return projectUsesMap.get(unit) ?? 0;
}

// A20 (M88): in-memory SHARED day-counters for Groq / OpenRouter, the
// selectBestKey-side mirror of keyState.ts's persisted provider
// day-counters. Their quotas are org/account-wide, so one key's
// usesToday under-counts the pool — this map counts every success for
// the provider (bumped by recordKeySuccess, rebuilt from the persisted
// store at rehydrate alongside projectUsesMap) and selectBestKey
// consults it alongside the per-key check. A stale bucket reads as 0
// (fail open — the next rehydrate rebuilds it).
const sharedProviderUsesMap = new Map<string, number>();

function sharedProviderUsesKey(provider: string, ownerUid?: string | null): string {
  const p = (provider || '').toLowerCase();
  return ownerUid ? `${ownerUid}:${p}` : p;
}

function sharedProviderUsesTodayFor(provider: string, ownerUid?: string | null): number {
  rollProjectUsesIfNeeded(Date.now());
  return sharedProviderUsesMap.get(sharedProviderUsesKey(provider, ownerUid)) ?? 0;
}

/** Test-only: set the in-memory shared-provider count (lets a test
 * drive selectBestKey's shared-budget skip without a store round-trip). */
export function setSharedProviderUsesForTests(provider: string, usesToday: number, ownerUid?: string | null): void {
  rollProjectUsesIfNeeded(Date.now());
  sharedProviderUsesMap.set(sharedProviderUsesKey(provider, ownerUid), usesToday);
}

// ---------------------------------------------------------------------------
// Per-turn cancellation (Live Browser tab "Take over" + the Stop button).
// The frontend aborts its fetch AND POSTs /api/gemini/cancel; only the
// POST lands here. The agent loops check isTurnCancelled at every round
// boundary and stop issuing tool calls. A fresh turn clears its flag at
// start, so a cancel can never leak into the next turn. A client
// disconnect (fetch abort / SSE close / page reload) does NOT cancel the
// turn — it only detaches the SSE subscriber (see attachTurnSubscriber);
// the turn keeps running under its detached registry job
// (startDetachedChatTurn) until it settles or is explicitly stopped via
// /api/gemini/cancel. There is no res.on('close') handler in this file
// and handleOrchestratedChat registers none on the chat response. The old
// sentence claiming a disconnect cancels the turn was false and is
// corrected here (diagnosis 2026-12-10 §4.3).
// ---------------------------------------------------------------------------
const cancelledTurns = new Set<string>();
const cancelledTurnIds = new Set<string>();
// R2-P3-S01-H1: monotonic sequence per session-cancel assertion. A
// boolean snapshot cannot tell a stale session flag from the same flag
// re-asserted (Stop pressed again) during identity resolution; the
// sequence can — clearStaleTurnCancellation only clears the exact
// assertion that predated entry.
const sessionCancelSeq = new Map<string, number>();
let sessionCancelCounter = 0;

function markSessionCancelled(sessionId: string): void {
  // Refresh insertion order so a re-asserted flag is never the cap's
  // eviction victim in the same call.
  cancelledTurns.delete(sessionId);
  addCappedFlag(cancelledTurns, sessionId, (evicted) => sessionCancelSeq.delete(evicted), (k) => cancelFlagProtected('session', k));
  sessionCancelCounter += 1;
  sessionCancelSeq.set(sessionId, sessionCancelCounter);
}

/** R2 MEMORY F6 (second half): the flags are cleared at turn end, but a
 * session cancelled and never re-run — or a flood of distinct ids via
 * /api/gemini/cancel — grew these sets without bound. Cap them; the
 * oldest flag is dropped first (a flag older than 500 distinct cancels
 * is stale — turns clear their flag at start and end). */
export const CANCELLED_TURNS_MAX_ENTRIES = 500;

function addCappedFlag(set: Set<string>, key: string, onEvict?: (evicted: string) => void, isProtected?: (k: string) => boolean): void {
  set.add(key);
  while (set.size > CANCELLED_TURNS_MAX_ENTRIES) {
    // A04-L4/A09-M2: never evict a flag belonging to a currently
    // running turn — a cancel flood must not resurrect a stopped turn.
    // If every flag is protected the set may exceed the cap by the
    // number of running turns (itself capped by detached admission).
    let victim: string | undefined;
    for (const k of set) {
      if (k === key) continue;
      if (isProtected?.(k)) continue;
      victim = k;
      break;
    }
    if (victim === undefined) break;
    set.delete(victim);
    onEvict?.(victim);
  }
}

function cancelFlagProtected(kind: 'session' | 'turn', key: string): boolean {
  if (kind === 'session') {
    const active = getActiveTurnForSession(key);
    if (active && active.record.status === 'running') return true;
    const detached = detachedTurnJobsBySession.get(key);
    return !!detached && detached.status === 'running';
  }
  const active = getTurnById(key);
  if (active && active.record.status === 'running') return true;
  const detached = detachedTurnJobsById.get(key);
  return !!detached && detached.status === 'running';
}

export function cancelTurn(sessionId: string, turnId?: string): void {
  const active = sessionId ? getActiveTurnForSession(sessionId) : null;
  if (turnId) {
    // A09-M2: bind the turnId flag to the authorised session — a
    // turnId known to belong to a DIFFERENT session's active/detached
    // turn is never flagged from this session. An unknown turnId
    // (pre-registration cancel) is still honoured.
    const knownActive = getTurnById(turnId);
    const knownDetached = detachedTurnJobsById.get(turnId);
    const belongsElsewhere = (knownActive && knownActive.record.sessionId !== sessionId)
      || (knownDetached && knownDetached.sessionId !== sessionId);
    if (belongsElsewhere) return;
    addCappedFlag(cancelledTurnIds, turnId, undefined, (k) => cancelFlagProtected('turn', k));
    // Only mark the session cancelled if turnId belongs to its currently
    // active turn (prevents a stale Stop for an old turnId from killing
    // a freshly started turn in the same session). R2-P2-S01-H1: the
    // same guard for a detached turn still in its pre-registration
    // window — a Stop for an OLD turnId must not session-cancel the
    // new detached turn that has no ActiveTurn yet.
    const detached = sessionId ? detachedTurnJobsBySession.get(sessionId) : undefined;
    const detachedMismatch = !!detached && detached.status === 'running' && detached.turnId !== turnId;
    if ((!active || active.record.turnId === turnId) && !detachedMismatch) {
      if (sessionId) markSessionCancelled(sessionId);
      cancelPendingQuestions(sessionId);
    }
    settleQueuedDetachedTurns((e) => e.turnId === turnId, 'cancelled');
    return;
  }
  if (sessionId) markSessionCancelled(sessionId);
  if (active) addCappedFlag(cancelledTurnIds, active.record.turnId, undefined, (k) => cancelFlagProtected('turn', k));
  if (sessionId) settleQueuedDetachedTurns((e) => e.sessionId === sessionId, 'cancelled');
  // A20-M20: wake a turn parked on ask_question (scoped — a foreign
  // session's question is untouched).
  cancelPendingQuestions(sessionId);
}

export function isTurnCancelled(sessionId?: string): boolean {
  return !!sessionId && cancelledTurns.has(sessionId);
}

/** R2-P1-S07-H1: stop every running turn owned by one owner key —
 * the revoke handler's server-side stop for a revoked pairing's
 * detached (and live) chat turns. The live-turn registry is the
 * source: any running turn whose record owner matches is cancelled
 * by session + turn id (the turn loop stops at its next round
 * boundary / abort poll). Detached jobs that have not registered an
 * ActiveTurn yet are covered by the startDetachedChatTurn revocation
 * check instead. Returns the session ids cancelled. */
export function cancelTurnsForOwner(ownerKey: string): string[] {
  const cancelled: string[] = [];
  // Detached turns (the registry this function is named for) plus any
  // live turn the same pairing has running: both are ActiveTurns.
  for (const record of listActiveTurnsForOwner(ownerKey)) {
    if (record.status !== 'running') continue;
    cancelTurn(record.sessionId, record.turnId);
    cancelled.push(record.sessionId);
  }
  // A detached job registered a moment ago may not have an ActiveTurn
  // yet (createActiveTurn runs after the async identity resolution at
  // turn start): its turn id is still cancellable by id, and the
  // session flag is set when it is the active turn.
  settleQueuedDetachedTurns((e) => e.ownerKey === ownerKey, 'cancelled');
  for (const job of detachedTurnJobsById.values()) {
    if (job.status !== 'running') continue;
    if (cancelled.includes(job.sessionId)) continue;
    const active = getTurnById(job.turnId);
    const owner = active?.record.ownerKey ?? getSessionOwner(job.sessionId) ?? 'legacy';
    if (owner !== ownerKey) continue;
    cancelTurn(job.sessionId, job.turnId);
    cancelled.push(job.sessionId);
  }
  return cancelled;
}

export function clearTurnCancellation(sessionId?: string, turnId?: string): void {
  if (sessionId) {
    cancelledTurns.delete(sessionId);
    sessionCancelSeq.delete(sessionId);
  }
  if (turnId) cancelledTurnIds.delete(turnId);
}

// S13-H3 (2026-12-02): job-scoped cancellation. Cancelling a background
// job used to call cancelTurn(job.sessionId) — the SESSION flag — so it
// also stopped any live chat turn in the same session, and a new chat
// turn in that session cleared the flag (clearTurnCancellation at turn
// start) and let the "cancelled" job keep running. A job cancel now sets
// its own flag, keyed by job id; the loops check it only when the turn
// carries a jobId (chat Stop stays session-scoped).
const cancelledJobTurns = new Set<string>();

export function cancelJobTurn(jobId: string): void {
  if (jobId) addCappedFlag(cancelledJobTurns, jobId, undefined, (k) => jobCancelFlagProtected(k));
  // B04-H3: a queued detached turn for this job settles now, not at launch.
  settleQueuedDetachedTurns((e) => e.jobId === jobId, 'cancelled');
  // A20-M20: wake only this job's parked question.
  cancelPendingQuestions(undefined, jobId);
}

export function isJobTurnCancelled(jobId?: string): boolean {
  return !!jobId && cancelledJobTurns.has(jobId);
}

export function clearJobTurnCancellation(jobId?: string): void {
  if (jobId) cancelledJobTurns.delete(jobId);
}

/** A turn is cancelled when its session was stopped, or — for a
 * background-job turn — when that job was cancelled. */
export function isTurnCancelledFor(execCtx: { sessionId?: string; jobId?: string; turnId?: string }): boolean {
  return isTurnCancelled(execCtx.sessionId) || isJobTurnCancelled(execCtx.jobId) || (!!execCtx.turnId && cancelledTurnIds.has(execCtx.turnId));
}

/** R2-P2-S01-H1 + R2-P3-S01-H1: which cancel flags already existed when
 * a turn was entered (before the async identity resolution that
 * precedes createActiveTurn). Only the SESSION flag can be stale (a
 * previous turn's Stop lingering): it is cleared only when it is the
 * exact assertion that predated entry (sessionSeq unchanged). A
 * turnId/jobId is unique to one turn, so a flag for THIS turn's id —
 * whenever it landed, including before entry (job cancel / pairing
 * revoke while the pump was still starting the job) — is a deliberate
 * cancel of this turn and is never cleared as stale. */
export interface TurnCancellationSnapshot {
  session: boolean;
  sessionSeq?: number;
  turnId: boolean;
  job: boolean;
}

export function snapshotTurnCancellation(sessionId?: string, turnId?: string, jobId?: string): TurnCancellationSnapshot {
  return {
    session: isTurnCancelled(sessionId),
    sessionSeq: sessionId ? sessionCancelSeq.get(sessionId) : undefined,
    turnId: !!turnId && cancelledTurnIds.has(turnId),
    job: isJobTurnCancelled(jobId),
  };
}

/** Clear only the stale session flag that predated this turn (see
 * snapshotTurnCancellation) and report whether the turn is cancelled:
 * by its own turnId/job flag (pre- or post-entry), by a session Stop
 * re-asserted after entry, or by one that landed after entry. */
export function clearStaleTurnCancellation(
  sessionId: string | undefined,
  turnId: string | undefined,
  jobId: string | undefined,
  snapshot: TurnCancellationSnapshot,
): boolean {
  if (snapshot.session && sessionId
    && sessionCancelSeq.get(sessionId) === snapshot.sessionSeq) {
    cancelledTurns.delete(sessionId);
    sessionCancelSeq.delete(sessionId);
  }
  return isTurnCancelledFor({ sessionId, turnId, jobId });
}

/** R2-P3-S01-L2: clear a finished turn's cancel flags without wiping a
 * Stop aimed at a NEWER turn in the same session. finalizeActiveTurn
 * frees the registry slot before its save settles, so a new turn (or a
 * detached turn still registering) can already own the session when
 * the old turn's finish path clears flags — the session flag then
 * belongs to that newer turn. turnId/jobId flags are unique per turn
 * and always safe to clear. */
export function clearTurnCancellationForFinishedTurn(
  sessionId: string | undefined,
  turnId: string | undefined,
  jobId?: string,
): void {
  if (turnId) cancelledTurnIds.delete(turnId);
  if (jobId) cancelledJobTurns.delete(jobId);
  if (!sessionId) return;
  const active = getActiveTurnForSession(sessionId);
  if (active && active.record.turnId !== turnId) return;
  const detached = detachedTurnJobsBySession.get(sessionId);
  if (detached && detached.status === 'running' && detached.turnId !== turnId) return;
  cancelledTurns.delete(sessionId);
  sessionCancelSeq.delete(sessionId);
}

// ---------------------------------------------------------------------------
// Detached turn jobs — Slice A (2026-12-10, DIAGNOSIS §8.1.1).
//
// A chat turn used to be owned by the POST /api/gemini/chat request:
// handleOrchestratedChat ran inside the route handler with the live
// HTTP response as its SSE sink, so the turn's lifetime was tied to
// that request/response. It now runs as a server-side job owned by
// this registry instead: startDetachedChatTurn kicks the turn off on
// a headless response (the proven fake-Response shape from runJobTurn
// / runChatTurnAsText — it only parses SSE lines to learn the
// terminal event) and returns a handle immediately, with the turnId
// minted up front so the turn is queryable before its record exists.
// The HTTP response is only a SUBSCRIBER (the route attaches it via
// attachTurnSubscriber): it can attach, die, and re-attach without
// affecting the turn, and a client disconnect never cancels, pauses,
// or fails it — only explicit Stop/cancel (cancelTurn) does.
//
// The registry is the status source slices B/C/E build on: a client
// polls GET /api/gemini/turns/:sessionId (which now also serves the
// detached-job snapshot) or re-attaches via /stream. The turn's own
// checkpoint record remains the source of truth for steps/files; the
// registry only tracks lifecycle (running / done / exhausted / error /
// cancelled) and the registry-owned promise, which ALWAYS resolves
// with an outcome (a throw inside the turn becomes an 'error'
// outcome, never a rejected promise).
//
// This is NOT a second job system: user-queued jobs still go through
// jobs.ts (FIFO pump, data/jobs.json). Detached chat turns run
// concurrently (one per session, like live turns always did) and are
// tracked in memory only — the checkpoint file is their durable
// record, as before.
// ---------------------------------------------------------------------------

/** Terminal-or-running lifecycle of a detached chat turn. Mirrors
 * TurnStatus ('running' while the promise is pending, then the
 * checkpoint's terminal status). */
export type DetachedTurnStatus = 'running' | 'done' | 'exhausted' | 'error' | 'cancelled';

/** Map one parsed SSE event to the detached job's terminal status, or
 * null when the event is not terminal. R2-P1-S20-L3: a user-cancelled
 * turn emits `{ type: 'done', cancelled: true }`, not an `error` event
 * — the headless sink used to record that as 'done', so a superseded
 * cancelled turn settled as a success when the checkpoint record had
 * already moved on to a newer turn. Exported for the slice-20 test. */
export function detachedTerminalStatus(ev: unknown): DetachedTurnStatus | null {
  if (!isRecord(ev)) return null;
  if (ev.type === 'done') return ev.cancelled === true ? 'cancelled' : 'done';
  if (ev.type === 'error') return 'error';
  return null;
}

/** What the registry-owned promise resolves with when the turn settles. */
export interface DetachedTurnOutcome {
  turnId: string;
  sessionId: string;
  status: DetachedTurnStatus;
  /** Terminal error text, when status is 'error'. */
  error?: string;
}

/** One registry-owned chat turn. */
export interface DetachedTurnJob {
  turnId: string;
  sessionId: string;
  status: DetachedTurnStatus;
  /** B04-H3: true while waiting in the admission queue (not executing). */
  queued?: boolean;
  /** C04-L5: watchdog settled this job but the underlying turn is
   * still executing (zombie) — retained until the handle returns. */
  zombie?: boolean;
  /** Background job id when this detached turn drives a job. */
  jobId?: string;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  /** Registry-owned promise: resolves (never rejects) when the turn settles. */
  promise: Promise<DetachedTurnOutcome>;
}

/** JSON-safe status snapshot for GET /api/gemini/turns/:sessionId. */
export interface DetachedTurnStatusSnapshot {
  turnId: string;
  sessionId: string;
  status: DetachedTurnStatus;
  queued?: boolean;
  zombie?: boolean;
  startedAt: number;
  finishedAt?: number;
  error?: string;
}

function detachedTurnSnapshot(job: DetachedTurnJob): DetachedTurnStatusSnapshot {
  return {
    turnId: job.turnId,
    sessionId: job.sessionId,
    status: job.status,
    ...(job.queued ? { queued: true } : {}),
    ...(job.zombie ? { zombie: true } : {}),
    startedAt: job.startedAt,
    ...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
  };
}

/** Bound on retained jobs: the newest turn per session is what
 * clients poll, but a superseded turn stays queryable by id until
 * the cap prunes the oldest SETTLED entries (running jobs are never pruned). */
export const DETACHED_TURN_JOBS_MAX_ENTRIES = 100;
/** A14-M1: global turn semaphore — at most N turns run at once
 * (own-key/owner included); excess queue (bounded), free-tier
 * turns yield to non-free. Env override for larger hosts. */
export function maxConcurrentTurns(): number {
  const n = Number(process.env.TURN_MAX_CONCURRENT);
  return Number.isFinite(n) && n >= 1 ? Math.min(16, Math.floor(n)) : 3;
}
let runningTurnSlots = 0;
interface TurnSlotWaiter {
  free: boolean;
  owner: boolean;
  settled: boolean;
  resolve: (ok: boolean) => void;
  isCancelled?: () => boolean;
  timer?: ReturnType<typeof setInterval>;
}
const turnSlotWaiters: TurnSlotWaiter[] = [];
export function turnSemaphoreStatsForTests(): { running: number; queued: number } {
  return { running: runningTurnSlots, queued: turnSlotWaiters.length };
}
/** C04-H1: a repo-work coder sub-turn inherits its parent turn's
 * semaphore slot (the parent already holds one and is blocked waiting
 * for the sub-turn — re-acquiring deadlocks at cap). Nesting is
 * depth-capped so only genuine sub-turns inherit. */
export const MAX_TURN_SLOT_INHERIT_DEPTH = 2;
export function shouldInheritTurnSlot(req: { turnSlotHeld?: boolean; turnSlotDepth?: number }): boolean {
  return req.turnSlotHeld === true && (req.turnSlotDepth ?? 0) <= MAX_TURN_SLOT_INHERIT_DEPTH;
}
/** C04-H2: watchdog hung decision. After Stop, fire when no progress
 * for 2 min since the last post-cancel update, capped at 5 min from
 * cancel (continuous post-cancel progress cannot defeat it forever);
 * or 60 min with no progress at all. Exported for tests. */
export function watchdogShouldForceFinalize(args: {
  nowMs: number;
  cancelSeenAtMs: number;
  lastProgressMs: number;
}): 'hung-after-cancel' | 'hung-no-progress' | null {
  const { nowMs, cancelSeenAtMs, lastProgressMs } = args;
  if (cancelSeenAtMs > 0) {
    const sinceCancel = nowMs - cancelSeenAtMs;
    if (sinceCancel >= 5 * 60_000) return 'hung-after-cancel';
    if (sinceCancel >= 120_000 && nowMs - lastProgressMs >= 120_000) return 'hung-after-cancel';
  }
  if (nowMs - lastProgressMs >= 60 * 60_000) return 'hung-no-progress';
  return null;
}
/** C04-H2/C04-M6: sessions quarantined while a watchdog/job zombie
 * may still write files. Detached starts for a quarantined session
 * stay queued (pump skips them); direct starts refuse as
 * already-running (job pump re-queues). Released when the zombie
 * handle actually returns. */
const quarantinedSessions = new Map<string, number>();
export function quarantineTurnSession(sessionId: string): () => void {
  quarantinedSessions.set(sessionId, (quarantinedSessions.get(sessionId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (quarantinedSessions.get(sessionId) ?? 1) - 1;
    if (remaining <= 0) quarantinedSessions.delete(sessionId);
    else quarantinedSessions.set(sessionId, remaining);
    pumpDetachedAdmission();
  };
}
/** C04-H3/C04-M5: checkpoint resume eligibility + fresh-turn progress.
 * Same verified account on a new pairing is eligible; fresh resume
 * requires file/pending/plan progress (rounds/text alone do not). */
export function checkpointResumeEligible(
  prior: { ownerKey?: string; googleSub?: string | null; status?: string },
  turnOwnerKey: string,
  turnGoogleSub: string | null,
): boolean {
  return (ownerMatches(prior.ownerKey ?? null, turnOwnerKey)
    || Boolean(prior.googleSub && turnGoogleSub && prior.googleSub === turnGoogleSub))
    && (prior.status === 'running' || prior.status === 'exhausted' || prior.status === 'error');
}
export function checkpointHasFileProgress(prior: {
  pendingFiles?: string[]; doneFiles?: string[]; failedFiles?: string[];
  checkpoint?: { mutatedFiles?: string[]; planCompleted?: boolean } | null;
}): boolean {
  return (prior.pendingFiles?.length ?? 0) > 0
    || (prior.doneFiles?.length ?? 0) > 0
    || (prior.failedFiles?.length ?? 0) > 0
    || (prior.checkpoint?.mutatedFiles?.length ?? 0) > 0
    || prior.checkpoint?.planCompleted === true;
}
export function isTurnSessionQuarantined(sessionId: string): boolean {
  return quarantinedSessions.has(sessionId);
}
export const TURN_SLOT_WAIT_MAX_MS = 30 * 60_000;
/** Pass2 union (B28-M10 + B09-M6): queued waiters carry a deadline
 * (free 5 min, non-free 15 min) and a cancel poll; priority owner >
 * non-free > free. A settled/cancelled waiter never executes. */
async function acquireTurnSlot(
  free: boolean,
  opts?: { owner?: boolean; isCancelled?: () => boolean } | (() => boolean),
): Promise<boolean> {
  const isCancelled = typeof opts === 'function' ? opts : opts?.isCancelled;
  const owner = typeof opts === 'object' && opts?.owner === true;
  if (isCancelled?.()) return false;
  if (runningTurnSlots < maxConcurrentTurns() && turnSlotWaiters.length === 0) { runningTurnSlots += 1; return true; }
  // Pass3 C28-M6: owner reserve — non-owner waiters cap at 18 so
  // the owner can always queue (owner cap 24).
  if (turnSlotWaiters.length >= (owner ? 24 : 18)) return false;
  return await new Promise<boolean>((resolve) => {
    const waiter: TurnSlotWaiter = { free, owner, settled: false, resolve, isCancelled };
    const rank = (w: TurnSlotWaiter): number => (w.owner ? 0 : w.free ? 2 : 1);
    const i = turnSlotWaiters.findIndex((w) => rank(w) > rank(waiter));
    if (i >= 0) turnSlotWaiters.splice(i, 0, waiter);
    else turnSlotWaiters.push(waiter);
    const deadlineMs = free ? 5 * 60_000 : 15 * 60_000;
    const startedAt = Date.now();
    waiter.timer = setInterval(() => {
      if (waiter.settled) { if (waiter.timer) clearInterval(waiter.timer); return; }
      if (isCancelled?.() === true || Date.now() - startedAt >= deadlineMs) {
        if (waiter.timer) clearInterval(waiter.timer);
        waiter.settled = true;
        const idx = turnSlotWaiters.indexOf(waiter);
        if (idx >= 0) turnSlotWaiters.splice(idx, 1);
        resolve(false);
      }
    }, 1_000);
    waiter.timer.unref?.();
  });
}
function releaseTurnSlot(): void {
  runningTurnSlots = Math.max(0, runningTurnSlots - 1);
  // B04-L4: honour the CURRENT cap and skip settled/cancelled waiters.
  while (runningTurnSlots < maxConcurrentTurns() && turnSlotWaiters.length > 0) {
    const next = turnSlotWaiters.shift()!;
    if (next.timer) clearInterval(next.timer);
    if (next.settled) continue;
    next.settled = true;
    if (next.isCancelled?.()) { next.resolve(false); continue; }
    runningTurnSlots += 1;
    next.resolve(true);
  }
}

export { acquireTurnSlot as acquireTurnSlotForTests, releaseTurnSlot as releaseTurnSlotForTests };

const detachedTurnJobsById = new Map<string, DetachedTurnJob>();
const detachedTurnJobsBySession = new Map<string, DetachedTurnJob>();

/** R2-P3-S01-L3: point the by-session entry at the newest RUNNING job
 * for the session when the current entry is missing or settled and a
 * successor is still running (it may have registered after the first
 * turn settled). A settled entry with no running successor stays —
 * it is the session's latest terminal verdict. */
function promoteDetachedTurnForSession(sessionId: string): void {
  const current = detachedTurnJobsBySession.get(sessionId);
  if (current && current.status === 'running') return;
  let newestRunning: DetachedTurnJob | null = null;
  for (const job of detachedTurnJobsById.values()) {
    if (job.sessionId === sessionId && job.status === 'running') newestRunning = job;
  }
  if (newestRunning) detachedTurnJobsBySession.set(sessionId, newestRunning);
  else if (!current) detachedTurnJobsBySession.delete(sessionId);
}

function pruneDetachedTurnJobs(): void {
  if (detachedTurnJobsById.size <= DETACHED_TURN_JOBS_MAX_ENTRIES) return;
  for (const [turnId, job] of detachedTurnJobsById) {
    if (detachedTurnJobsById.size <= DETACHED_TURN_JOBS_MAX_ENTRIES) break;
    if (job.status === 'running' || job.zombie) continue;
    detachedTurnJobsById.delete(turnId);
    if (detachedTurnJobsBySession.get(job.sessionId) === job) {
      detachedTurnJobsBySession.delete(job.sessionId);
      // R2-P3-S01-L3: pruning the settled entry must not orphan a
      // still-running successor for the same session.
      promoteDetachedTurnForSession(job.sessionId);
    }
  }
}

/** Latest detached job for a session (the turn a polling client cares about), or null. */
export function getDetachedTurnForSession(sessionId: string): DetachedTurnJob | null {
  if (!sessionId) return null;
  return detachedTurnJobsBySession.get(sessionId) ?? null;
}

/** Any retained detached job by turn id, or null. */
export function getDetachedTurnById(turnId: string): DetachedTurnJob | null {
  if (!turnId) return null;
  return detachedTurnJobsById.get(turnId) ?? null;
}

/** JSON-safe lifecycle snapshot for a session's latest detached turn, or null. */
export function getDetachedTurnStatusForSession(sessionId: string): DetachedTurnStatusSnapshot | null {
  const job = getDetachedTurnForSession(sessionId);
  return job ? detachedTurnSnapshot(job) : null;
}

/**
 * Wait until the detached turn's ActiveTurn registers (createActiveTurn
 * runs after the async identity resolution at the top of
 * handleOrchestratedChat), so the caller can attach a live SSE
 * subscriber to it. Returns null when the turn never registers —
 * it failed before its record was created (e.g. identity-read
 * failure) or finished before the wait window elapsed. Polling, not
 * a wall-clock deadline on the turn itself: reaching registration is
 * local work, but arbitrarily slow under load.
 */
export async function waitForDetachedTurnActive(
  turnId: string,
  timeoutMs?: number,
): Promise<ActiveTurn | null> {
  // B04-H3: bounded by default — a queued turn must not hold the HTTP
  // route (and its admission/free slot) open indefinitely; the caller
  // falls through to the pollable queued outcome. Callers that truly
  // need longer pass an explicit timeout.
  const deadline = Date.now() + (timeoutMs === undefined ? 15_000 : timeoutMs);
  let delayMs = 25;
  for (;;) {
    const active = getTurnById(turnId);
    if (active) return active;
    // A04-L1: a job that already settled pre-registration (identity
    // failure) will never register — fail fast instead of polling.
    const job = detachedTurnJobsById.get(turnId);
    if (job && job.status !== 'running') return null;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, remaining)));
    delayMs = Math.min(500, delayMs * 2);
  }
}

/**
 * Start a chat turn as a registry-owned detached job. Returns
 * synchronously — the caller gets the turnId and the 'running' job
 * before the turn's record exists — and never throws for a turn-level
 * failure: a failure to start or run settles the job (and its
 * promise) as 'error' instead.
 *
 * The turn runs on a headless response: events fan out to real
 * subscribers through emitTurnEvent (the checkpoint + subscriber hub
 * in turnState), exactly as with runJobTurn's fake Response — the
 * headless sink only watches SSE lines for the terminal event so the
 * outcome carries the turn's own verdict. The live HTTP response
 * must be attached separately via attachTurnSubscriber; it is a
 * subscriber only and its death cannot touch this job.
 */
// A09-H1/A04-L2: global + per-owner admission for detached turns.
// Excess turns queue inside the registry (status 'running', not yet
// executing) instead of launching unbounded concurrent agent loops on
// a 512MB instance. Boot resume routes through the same gate.
export const MAX_CONCURRENT_DETACHED_TURNS = 4;
export const MAX_CONCURRENT_DETACHED_TURNS_PER_OWNER = 2;
/** B04-H3/B09-H2: the admission queue itself is bounded — each queued
 * entry retains its full request (messages/image) on a 512MB box. */
export const MAX_QUEUED_DETACHED_TURNS = 16;
export const MAX_QUEUED_DETACHED_TURNS_PER_OWNER = 6;
/** C04-M1: owner priority is not owner exclusion — owner entries may
 * fill at most this many of the 16 queue slots, reserving a visitor
 * lane. Owner priority (jump ahead, executing caps) is unchanged. */
export const MAX_QUEUED_DETACHED_TURNS_OWNER_TOTAL = 10;
export const DETACHED_QUEUE_MAX_WAIT_MS = 30 * 60_000;
let detachedTurnsExecuting = 0;
const detachedExecutingByOwner = new Map<string, number>();
interface DetachedQueueEntry {
  ownerKey: string;
  owner: boolean;
  turnId: string;
  sessionId: string;
  jobId?: string;
  enqueuedAt: number;
  launch: (counted?: boolean) => void;
  settleQueued: (status: DetachedTurnStatus, error?: string) => void;
  timer?: ReturnType<typeof setTimeout>;
}
const detachedAdmissionQueue: DetachedQueueEntry[] = [];

/** B04-L2/B09-L1: a job cancel flag is protected while its turn is
 * queued or executing, so a cancel flood cannot evict it. */
function jobCancelFlagProtected(jobId: string): boolean {
  if (detachedAdmissionQueue.some((e) => e.jobId === jobId)) return true;
  for (const job of detachedTurnJobsById.values()) {
    // C09-L5: a launched job waiting for a turn slot / in identity
    // resolution has no ActiveTurn yet and is no longer queued — its
    // detached record still protects the flag. C04-L3: direct
    // runJobTurn jobs are covered via active records below.
    if (job.status === 'running' && job.jobId === jobId) return true;
    if (job.status !== 'running' && !job.zombie) continue;
    const active = getTurnById(job.turnId);
    if (active?.record.jobId === jobId) return true;
  }
  return false;
}

/** Settle matching QUEUED detached turns immediately (cancel/revoke),
 * removing them from the admission queue. Executing turns are untouched
 * (their cancel flags stop them at the next boundary). */
function settleQueuedDetachedTurns(
  match: (e: DetachedQueueEntry) => boolean,
  status: DetachedTurnStatus,
  error?: string,
): number {
  let settledCount = 0;
  for (let i = detachedAdmissionQueue.length - 1; i >= 0; i--) {
    const entry = detachedAdmissionQueue[i];
    if (!match(entry)) continue;
    detachedAdmissionQueue.splice(i, 1);
    if (entry.timer) clearTimeout(entry.timer);
    entry.settleQueued(status, error);
    settledCount++;
  }
  if (settledCount > 0) pumpDetachedAdmission();
  return settledCount;
}

let detachedAdmissionStopped = false;
/** A09-M6: shutdown — no new detached turns launch; queued settle error. */
export function stopDetachedAdmission(): void {
  detachedAdmissionStopped = true;
  const queued = detachedAdmissionQueue.splice(0);
  for (const e of queued) { if (e.timer) clearTimeout(e.timer); e.launch(false); }
}
function pumpDetachedAdmission(): void {
  if (detachedAdmissionStopped) return;
  for (let i = 0; i < detachedAdmissionQueue.length; i++) {
    if (detachedTurnsExecuting >= MAX_CONCURRENT_DETACHED_TURNS) return;
    const entry = detachedAdmissionQueue[i];
    if (isTurnSessionQuarantined(entry.sessionId)) continue;
    if ((detachedExecutingByOwner.get(entry.ownerKey) ?? 0) >= MAX_CONCURRENT_DETACHED_TURNS_PER_OWNER) continue;
    detachedAdmissionQueue.splice(i, 1);
    i--;
    if (entry.timer) clearTimeout(entry.timer);
    detachedTurnsExecuting++;
    detachedExecutingByOwner.set(entry.ownerKey, (detachedExecutingByOwner.get(entry.ownerKey) ?? 0) + 1);
    entry.launch();
  }
}

export function startDetachedChatTurn(req: OrchestratedChatRequest, hooks?: { onLaunch?: () => void }): DetachedTurnJob {
  const sessionId = req.sessionId || 'default';
  const turnId = req.turnId ?? `turn_${crypto.randomUUID().replace(/-/g, '')}`;
  const startedAt = Date.now();

  let resolveOutcome!: (outcome: DetachedTurnOutcome) => void;
  const promise = new Promise<DetachedTurnOutcome>((resolve) => {
    resolveOutcome = resolve;
  });

  const job: DetachedTurnJob = {
    turnId,
    sessionId,
    status: 'running',
    ...(req.jobId ? { jobId: req.jobId } : {}),
    startedAt,
    promise,
  };
  detachedTurnJobsById.set(turnId, job);
  // R2-P3-S01-L3: a second concurrent turn for the session must not
  // displace the running first turn in the by-session registry — the
  // second settles 'error' (already running) while the first is the
  // live turn polling clients care about. Replace only a settled (or
  // absent) entry; settle() promotes a still-running successor.
  const previousForSession = detachedTurnJobsBySession.get(sessionId);
  if (!previousForSession || previousForSession.status !== 'running') {
    detachedTurnJobsBySession.set(sessionId, job);
  }
  pruneDetachedTurnJobs();

  // Terminal event seen on the headless sink (authoritative fallback
  // when the checkpoint record is no longer this turn's — e.g. a newer
  // turn in the same session replaced it before this one settled).
  let terminalStatus: DetachedTurnStatus | null = null;
  let terminalError: string | undefined;

  // Headless response — the proven shape from runJobTurn (server.ts)
  // and resumeInterruptedChatTurns below: on/once are recorded no-ops
  // (attachTurnSubscriber registers close/finish handlers on them and
  // never fires 'close' for a headless sink), setHeader/end are
  // no-ops, and write parses SSE lines. A progress listener must never
  // kill the turn, so parse failures are ignored.
  const headlessRes: OrchestratedChatResponse = {
    setHeader() {},
    on() { return this; },
    once() { return this; },
    write(chunk: string) {
      for (const line of String(chunk).split('\n')) {
        if (!line.startsWith('data: ')) continue;
        let ev: unknown;
        try {
          ev = JSON.parse(line.slice(6)) as unknown;
        } catch {
          continue;
        }
        if (!isRecord(ev)) continue;
        // R2-P1-S20-L3: detachedTerminalStatus maps a cancelled turn's
        // `done` (+ cancelled: true) event to 'cancelled', not 'done'.
        const st = detachedTerminalStatus(ev);
        if (st) {
          terminalStatus = st;
          terminalError = st === 'error'
            ? (typeof ev.error === 'string' ? ev.error.slice(0, 500) : 'Turn failed.')
            : undefined;
        }
      }
      return true;
    },
    end() {},
  };

  let settled = false;
  const settle = (status: DetachedTurnStatus, error?: string): void => {
    if (settled) return;
    settled = true;
    job.queued = false;
    job.status = status;
    job.finishedAt = Date.now();
    if (error !== undefined) job.error = error;
    // R2-P3-S01-L3: if this was the by-session entry and a successor
    // is still running (it registered after this turn settled), the
    // entry follows the successor instead of reporting this terminal
    // status for a live session.
    promoteDetachedTurnForSession(sessionId);
    pruneDetachedTurnJobs();
    resolveOutcome({ turnId, sessionId, status, ...(error !== undefined ? { error } : {}) });
  };

  // R2-P1-S07-H1: a pairing revoked after the chat route passed the
  // /api revocation middleware (or between route and start) must not
  // start a turn that then runs to completion — refuse it at once
  // instead of running the turn under a dead pairing.
  if (req.pairingId && isPairingRevoked(req.pairingId)) {
    settle('error', 'This browser pairing was revoked by the owner.');
  } else {
    const ownerKey = ownerKeyForPairing(req.pairingId ?? null);
    // B09-M6: admission is released exactly once — by the watchdog
    // settlement if the turn hangs, else by the turn's own finally.
    let admissionReleased = false;
    let admissionCounted = true;
    const releaseAdmissionOnce = (): void => {
      if (admissionReleased || !admissionCounted) return;
      admissionReleased = true;
      detachedTurnsExecuting = Math.max(0, detachedTurnsExecuting - 1);
      const remaining = (detachedExecutingByOwner.get(ownerKey) ?? 1) - 1;
      // B04-M8: delete zeroed owner entries instead of leaking one
      // map entry per distinct owner forever.
      if (remaining <= 0) detachedExecutingByOwner.delete(ownerKey);
      else detachedExecutingByOwner.set(ownerKey, remaining);
      pumpDetachedAdmission();
    };
    let watchdogSettled = false;
    // C04-M3: durable record at enqueue / refusal. Merges any prior
    // checkpoint's progress (never overwrites a live other turn or a
    // foreign owner's record), so queue-full/timeout/shutdown turns
    // survive a restart: 'running' boot-resumes, 'exhausted' is
    // explicitly resumable, 'cancelled' stays stopped.
    const persistQueuedCheckpoint = (status: 'running' | 'exhausted' | 'cancelled', error?: string): void => {
      void (async (): Promise<void> => {
        try {
          if (getTurnById(turnId)) return;
          const prior = await loadTurnCheckpoint(sessionId).catch(() => null);
          if (getTurnById(turnId)) return;
          if (prior && prior.turnId !== turnId && prior.status === 'running' && !prior.queuedCheckpoint) return;
          if (prior && prior.turnId !== turnId
            && !ownerMatches(prior.ownerKey, ownerKey)
            && !(prior.googleSub && req.googleSub && prior.googleSub === req.googleSub)) return;
          let prompt = req.resumeCheckpoint?.prompt || '';
          const msgs = Array.isArray(req.messages) ? req.messages : [];
          for (let i = msgs.length - 1; i >= 0 && !prompt; i--) {
            const m = msgs[i] as Record<string, unknown> | null;
            if (!m || typeof m !== 'object') continue;
            if (typeof m.content === 'string' && m.content.trim()) prompt = m.content;
            else if (Array.isArray(m.parts)) {
              const joined = m.parts.map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string' ? String((part as Record<string, unknown>).text) : '')).join('\n');
              if (joined.trim()) prompt = joined;
            }
          }
          const now = Date.now();
          const base = prior && prior.turnId !== turnId ? prior : null;
          const record: PersistedTurnRecord = {
            turnId,
            sessionId,
            ownerKey,
            googleSub: req.googleSub ?? base?.googleSub ?? null,
            jobId: req.jobId,
            mode: req.mode || base?.mode || 'general',
            prompt: prompt || base?.prompt || '',
            selectedModel: req.selectedModel ?? base?.selectedModel,
            preferredProvider: req.preferredProvider ?? base?.preferredProvider,
            developerPersona: req.developerPersona ?? base?.developerPersona,
            customSystemInstruction: req.customSystemInstruction ?? base?.customSystemInstruction,
            outputFormat: req.outputFormat ?? base?.outputFormat,
            multiAgent: req.multiAgent ?? base?.multiAgent,
            coderEngine: req.coderEngine ?? base?.coderEngine,
            origin: req.origin ?? base?.origin,
            preferOnlyCustomKeys: req.preferOnlyCustomKeys ?? base?.preferOnlyCustomKeys,
            stickyKeyId: req.stickyKeyId ?? base?.stickyKeyId,
            freeTier: req.freeTier === true || Boolean(req.freeTierSlotId) || base?.freeTier,
            useFreeLanes: req.useFreeLanes ?? base?.useFreeLanes,
            preferredFreeLane: req.preferredFreeLane ?? base?.preferredFreeLane,
            queuedCheckpoint: true,
            status,
            startedAt,
            updatedAt: now,
            ...(status === 'running' ? {} : { finishedAt: now }),
            actionSteps: base?.actionSteps ?? [],
            activityLogs: base?.activityLogs ?? [],
            actionLog: base?.actionLog ?? null,
            modifiedFiles: base?.modifiedFiles ?? [],
            committedText: base?.committedText ?? '',
            teamStatuses: base?.teamStatuses ?? [],
            pendingQuestion: base?.pendingQuestion ?? null,
            failedApis: base?.failedApis ?? [],
            doneFiles: base?.doneFiles ?? [],
            pendingFiles: base?.pendingFiles ?? [],
            failedFiles: base?.failedFiles ?? [],
            ...(error ? { finalError: error } : {}),
            ...(base?.checkpoint ? { checkpoint: base.checkpoint } : {}),
          };
          await saveTurnCheckpoint(record);
        } catch { /* durability is best-effort; never fail the turn */ }
      })();
    };
    const launch = (counted = true): void => {
      admissionCounted = counted;
      job.queued = false;
      if (detachedAdmissionStopped) {
        // C04-M3: keep the checkpoint 'running' so boot resume
        // re-drives this turn after the restart.
        persistQueuedCheckpoint('running');
        settle('error', 'Server is shutting down — turn not started.');
        releaseAdmissionOnce();
        return;
      }
      if (isTurnCancelledFor({ sessionId, turnId, jobId: req.jobId })) {
        clearTurnCancellationForFinishedTurn(sessionId, turnId, req.jobId);
        settle('cancelled');
        releaseAdmissionOnce();
        return;
      }
      // B04-M8: launch-time hook (boot resume marks/counts here).
      try { hooks?.onLaunch?.(); } catch { /* hook must not kill the turn */ }
      let watchdog: ReturnType<typeof setInterval> | undefined;
      // C04-H2/C09-M5: semaphore slot released exactly once — by the
      // watchdog settlement or the turn's own finally, whichever first.
      let slotHeld = false;
      let slotReleased = false;
      const releaseSlotOnce = (): void => {
        if (!slotHeld || slotReleased) return;
        slotReleased = true;
        releaseTurnSlot();
      };
      let releaseQuarantine: (() => void) | null = null;
      void (async (): Promise<void> => {
        const free = (req as { freeTier?: boolean }).freeTier === true
          || Boolean(req.freeTierSlotId) || req.useFreeLanes === true;
        const acquired = await acquireTurnSlot(free, {
          owner: isOwnerKey(ownerKey),
          isCancelled: () => settled || watchdogSettled
            || isTurnCancelledFor({ sessionId, turnId, jobId: req.jobId }),
        });
        if (!acquired) {
          if (settled || isTurnCancelledFor({ sessionId, turnId, jobId: req.jobId })) {
            clearTurnCancellationForFinishedTurn(sessionId, turnId, req.jobId);
            settle('cancelled');
            return;
          }
          persistQueuedCheckpoint('exhausted', 'সার্ভার ব্যস্ত: একসঙ্গে অনেক কাজ চলছে, একটু পরে আবার চেষ্টা করুন। — Server busy: too many concurrent turns.');
          throw new Error('সার্ভার ব্যস্ত: একসঙ্গে অনেক কাজ চলছে, একটু পরে আবার চেষ্টা করুন। — Server busy: too many concurrent turns.');
        }
        slotHeld = true;
        // B04-H2: a watchdog-settled job must never start executing.
        if (watchdogSettled || settled || isTurnCancelledFor({ sessionId, turnId, jobId: req.jobId })) { releaseSlotOnce(); if (!watchdogSettled) settle('cancelled'); return; }
        // A09-H2 watchdog, clock starting at EXECUTION (B04-H2: queue
        // time is not "no progress"). After a cancel with no checkpoint
        // progress for 2 min (or 60 min with no progress at all),
        // force-finalize ONLY this turnId so the session frees.
        const executionStartedAt = Date.now();
        let cancelSeenAt = 0;
        watchdog = setInterval(() => {
          if (job.status !== 'running') { if (watchdog) clearInterval(watchdog); return; }
          const active = getTurnById(turnId);
          const lastProgress = active?.record.updatedAt ?? executionStartedAt;
          const cancelled = isTurnCancelledFor({ sessionId, turnId, jobId: req.jobId });
          if (cancelled && cancelSeenAt === 0) cancelSeenAt = Date.now();
          const hung = watchdogShouldForceFinalize({
            nowMs: Date.now(),
            cancelSeenAtMs: cancelled ? cancelSeenAt : 0,
            lastProgressMs: lastProgress,
          });
          if (hung) {
            if (watchdog) clearInterval(watchdog);
            watchdogSettled = true;
            job.zombie = true;
            // C04-H2: quarantine the session until the zombie handle
            // returns — same-session starts wait, other sessions run.
            releaseQuarantine = quarantineTurnSession(sessionId);
            // Flag the zombie cancelled so it stops at its next
            // boundary instead of writing on beside a newer turn.
            cancelTurn(sessionId, turnId);
            // C09-M5: race force-finalize — a hung finalize must not
            // leak admission/slot (watchdog interval already cleared).
            void Promise.race([
              forceFinalizeStuckTurn(sessionId, req.jobId,
                hung === 'hung-after-cancel' ? 'Turn stopped — force-finalized after hanging past Stop with no progress.' : 'Turn force-finalized after 60 minutes with no progress.',
                turnId).catch(() => false),
              new Promise<boolean>((r) => { const t = setTimeout(() => r(false), 10_000); t.unref?.(); }),
            ]).then(() => {
              settle(hung === 'hung-after-cancel' ? 'cancelled' : 'error',
                hung === 'hung-after-cancel' ? undefined : 'Turn force-finalized after 60 minutes with no progress.');
              releaseAdmissionOnce();
              releaseSlotOnce();
            });
          }
        }, 30_000);
        watchdog.unref();
        try {
          await handleOrchestratedChat({ ...req, turnId, turnSlotHeld: true }, headlessRes);
        } finally { releaseSlotOnce(); }
      })().then(
    async () => {
      if (watchdogSettled) return;
      let status: DetachedTurnStatus | null = null;
      let error: string | undefined;
      try {
        const rec = await getTurnRecordForSession(sessionId);
        if (rec && rec.turnId === turnId && rec.status !== 'running') {
          status = rec.status;
          error = rec.finalError ?? undefined;
        }
      } catch {
        // Checkpoint read failure — fall through to the terminal event.
      }
      if (!status) {
        status = terminalStatus ?? 'done';
        error = terminalStatus === 'error' ? terminalError : undefined;
      }
      settle(status, error);
    },
    (err: unknown) => {
      if (watchdogSettled) return;
      const message = err instanceof Error ? err.message : String(err);
      settle('error', message.slice(0, 500) || 'Turn failed.');
    },
      ).finally(() => {
        if (watchdog) clearInterval(watchdog);
        releaseAdmissionOnce();
        // Zombie handle returned: unmark + lift the session quarantine.
        job.zombie = false;
        releaseQuarantine?.();
        releaseQuarantine = null;
      });
    };
    if (isTurnCancelledFor({ sessionId, turnId, jobId: req.jobId })) {
      settle('cancelled');
    } else if (detachedAdmissionStopped) {
      persistQueuedCheckpoint('running');
      settle('error', 'Server is shutting down — turn not started.');
    } else if ((isOwnerKey(ownerKey)
        ? detachedAdmissionQueue.length >= MAX_QUEUED_DETACHED_TURNS + 4 // Pass3 C28-M6 owner reserve
          || detachedAdmissionQueue.filter((e) => e.owner).length >= MAX_QUEUED_DETACHED_TURNS_OWNER_TOTAL // C04-M1
        : detachedAdmissionQueue.length >= MAX_QUEUED_DETACHED_TURNS - 2)
      || (!isOwnerKey(ownerKey)
        && detachedAdmissionQueue.filter((e) => e.ownerKey === ownerKey).length >= MAX_QUEUED_DETACHED_TURNS_PER_OWNER)) {
      // B04-H3: bounded queue — excess settles honestly as busy
      // instead of retaining unbounded requests. C04-M1: owner entries
      // are capped at 10 of 16 so a visitor lane always remains.
      persistQueuedCheckpoint('exhausted', 'সার্ভার ব্যস্ত: অনেক কাজ অপেক্ষায় আছে, একটু পরে আবার চেষ্টা করুন। — Server busy: too many queued turns.');
      settle('error', 'সার্ভার ব্যস্ত: অনেক কাজ অপেক্ষায় আছে, একটু পরে আবার চেষ্টা করুন। — Server busy: too many queued turns.');
    } else {
      job.queued = true;
      const owner = isOwnerKey(ownerKey);
      const entry: DetachedQueueEntry = {
        ownerKey, owner, turnId, sessionId, jobId: req.jobId,
        enqueuedAt: Date.now(), launch,
        settleQueued: (status, error) => {
          if (status === 'cancelled') {
            clearTurnCancellationForFinishedTurn(sessionId, turnId, req.jobId);
            persistQueuedCheckpoint('cancelled');
          } else {
            persistQueuedCheckpoint('exhausted', error);
          }
          settle(status, error);
        },
      };
      entry.timer = setTimeout(() => {
        settleQueuedDetachedTurns((e) => e === entry, 'error',
          'সার্ভার ব্যস্ত: এই কাজটি অনেকক্ষণ অপেক্ষা করেছে, আবার চেষ্টা করুন। — Server busy: queue wait too long.');
      }, DETACHED_QUEUE_MAX_WAIT_MS);
      entry.timer.unref?.();
      // Owner lane: ahead of every queued non-owner turn (B28-M5).
      if (owner) {
        const i = detachedAdmissionQueue.findIndex((e) => !e.owner);
        if (i >= 0) detachedAdmissionQueue.splice(i, 0, entry);
        else detachedAdmissionQueue.push(entry);
      } else {
        detachedAdmissionQueue.push(entry);
      }
      // C04-M3: durable queued record before any launch attempt.
      persistQueuedCheckpoint('running');
      pumpDetachedAdmission();
    }
  }

  return job;
}

// H4: per-round abort wiring — one AbortSignal that fires on (a) a
// wall-clock timeout (default 120 s) or (b) the user stopping the turn
// (Stop / Take over via POST /api/gemini/cancel — a client disconnect
// does NOT stop it; see the cancellation block above). Loops pass this signal into the
// round fetch / chat.sendMessageStream so Stop aborts the in-flight stream
// immediately instead of waiting for the next round boundary. Callers MUST
// call dispose() when the round's stream phase ends (it is called in a
// finally-equivalent spot after the reader loop); the timers are unref'd,
// so even a missed dispose never keeps the process alive — and (R4 F-04)
// the poll now self-clears when the signal aborts, so a missed dispose
// costs at most one 250 ms poll after the abort, not a leaked interval
// firing for the life of the process.
/** A04-M4: sleep in ≤250ms slices so Stop interrupts pool-retry waits. */
export async function sleepUnlessCancelled(ms: number, isCancelled: () => boolean): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (isCancelled()) return;
    await new Promise((r) => setTimeout(r, Math.min(250, deadline - Date.now())));
  }
}

export function makeTurnAbortSignal(sessionId: string | undefined, timeoutMs: number, jobId?: string, turnId?: string): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  let poll: ReturnType<typeof setInterval> | null = null;
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${String(timeoutMs)}ms`));
    // R4 F-04: the timeout used to abort the controller but never clear
    // the poll interval, so the "bounded ≤120 s" comment was false — a
    // missed dispose leaked the 250 ms poll forever.
    if (poll) clearInterval(poll);
  }, timeoutMs);
  timer.unref();
  poll = setInterval(() => {
    if (controller.signal.aborted) {
      // R4 F-04: self-clear once aborted — a missed dispose after a
      // cancel/timeout cannot leak this interval either.
      if (poll) clearInterval(poll);
      return;
    }
    // R2-P2-S01-H1: poll the turnId flag too — a turnId-only cancel
    // (stale-Stop guard kept it off the session flag) must still abort
    // the in-flight stream, not wait for a round boundary.
    if (isTurnCancelledFor({ sessionId, jobId, turnId })) controller.abort(new Error('Turn cancelled by user'));
  }, 250);
  poll.unref();
  return {
    signal: controller.signal,
    dispose: () => { clearTimeout(timer); clearInterval(poll); },
  };
}

// H4: read one stream chunk, racing the read against a stall timer — a
// provider that accepts the request and then never sends another byte used
// to hang the turn forever in the unbounded for(;;) reader loop.
// Exported for the black-hole stall tests.
export async function readStreamChunkWithStallTimeout<T>(reader: ReadableStreamDefaultReader<T>, stallMs = 60_000): Promise<ReadableStreamReadResult<T>> {
  let rejectStall: ((err: Error) => void) | undefined;
  const stall = new Promise<never>((_, reject) => {
    rejectStall = reject;
  });
  const timer = setTimeout(() => {
    rejectStall?.(new Error(`Stream stalled — no data for ${String(stallMs / 1000)}s`));
  }, stallMs);
  timer.unref();
  try {
    return await Promise.race([reader.read(), stall]);
  } finally {
    clearTimeout(timer);
  }
}

export interface SystemLogEntry {
  id: string;
  timestamp: number;
  level: 'error' | 'warn' | 'info' | 'success';
  category: 'auth' | 'rate_limit' | 'rotation' | 'execution' | 'network';
  keyName?: string;
  provider?: string;
  model?: string;
  message: string;
  details?: string;
}

const systemLogs: SystemLogEntry[] = [];
const MAX_LOGS = 200;
/** RAM S10 (R05 U12 / R13 §1): the 200-entry cap had no byte cap —
 * message/details were stored verbatim (scrubbed only), so 200
 * provider error bodies could retain unbounded text. Truncate at
 * store time, after scrubbing (a key straddling the cut is already
 * gone). */
export const SYSTEM_LOG_MESSAGE_MAX_CHARS = 2048;
export const SYSTEM_LOG_DETAILS_MAX_CHARS = 4096;

// R2 N5: key-shaped values must never be stored in a system log.
// Provider error text is logged verbatim at several call sites
// (details: errMsg), and providers sometimes echo the key in the error
// — the stored entries are returned whole to the owner pairing by GET
// /api/system-logs, so pairing B's key would land in a log pairing A
// can read, bypassing the S18-H7 listing filter. Same key shapes as
// sanitizeTestKeyError below (the test-key path already knew errors
// carry key material); scrubbing here, at the single store, covers
// every call site — message and details alike.
// R3 M2: also Groq `gsk_` keys (a first-class provider here) and
// fine-grained GitHub PATs (`github_pat_<22>_<59>`, the current GitHub
// default) — the R2 regex covered only classic `ghp_` PATs. `sk-`
// already covers `sk-or-v1-` / `sk-ant-` shapes.
// R4 M1: the regex + scrubber live in ./keyScrub.ts now, so the
// key-state store (keyState.ts) can share the one regex too — it could
// not import this file. Re-exported here so existing importers
// (tests, system-log callers) keep working unchanged.
export { scrubKeyMaterial };
import { KEY_MATERIAL_RE, scrubKeyMaterial } from './keyScrub.ts';

export function addSystemLog(log: Omit<SystemLogEntry, 'id' | 'timestamp'>) {
  const entry: SystemLogEntry = {
    id: `log_${String(Date.now())}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
    ...log,
    // R2 N5: scrub before storing — the log outlives the turn and is
    // owner-readable, so raw provider error text must never persist.
    message: scrubKeyMaterial(log.message).slice(0, SYSTEM_LOG_MESSAGE_MAX_CHARS),
    ...(log.keyName !== undefined ? { keyName: scrubKeyMaterial(String(log.keyName).replace(/[\r\n]+/g, ' ')).slice(0, 120) } : {}),
    ...(log.provider !== undefined ? { provider: scrubKeyMaterial(String(log.provider).replace(/[\r\n]+/g, ' ')).slice(0, 80) } : {}),
    ...(log.model !== undefined ? { model: scrubKeyMaterial(String(log.model).replace(/[\r\n]+/g, ' ')).slice(0, 120) } : {}),
    ...(log.details !== undefined ? { details: scrubKeyMaterial(log.details).slice(0, SYSTEM_LOG_DETAILS_MAX_CHARS) } : {}),
  };
  systemLogs.unshift(entry);
  if (systemLogs.length > MAX_LOGS) {
    systemLogs.pop();
  }
}

export function getSystemLogs(): SystemLogEntry[] {
  return [...systemLogs];
}

export function clearSystemLogs(): void {
  systemLogs.length = 0;
}

import fsSync from "fs";
import { atomicWriteFile, readFileHead } from './atomicFile.ts';

// Track last successful responding key persistently so Nexus remembers and prioritizes it across turns & restarts
const STICKY_KEY_FILE = path.resolve(process.cwd(), '.nexus_sticky_key.json');
const stickyByNamespace = new Map<string,string>();
try{const parsed:unknown=JSON.parse(fsSync.readFileSync(STICKY_KEY_FILE,'utf-8'));if(isRecord(parsed)){if(typeof parsed.keyId==='string')stickyByNamespace.set('legacy',parsed.keyId);if(isRecord(parsed.byNamespace))for(const [k,v] of Object.entries(parsed.byNamespace))if(typeof v==='string')stickyByNamespace.set(k,v);}}catch{}
export function getLastSuccessfulKeyId(namespace: string = 'legacy'): string | null { return stickyByNamespace.get(namespace) ?? null; }
/** B14-L4: LRU cap — one entry per namespace forever was a slow leak
 * + whole-map rewrite amplification. B14-M5: persistence debounced
 * (2 s) instead of a full atomic rewrite per success. */
const STICKY_MAX_NAMESPACES = 500;
let stickyPersistTimer: NodeJS.Timeout | null = null;
function persistStickyKeyId(keyId: string | null, namespace: string = 'legacy') {
  stickyByNamespace.delete(namespace);
  if(keyId)stickyByNamespace.set(namespace,keyId);
  while (stickyByNamespace.size > STICKY_MAX_NAMESPACES) {
    const oldest = stickyByNamespace.keys().next().value;
    if (oldest === undefined) break;
    stickyByNamespace.delete(oldest);
  }
  if (stickyPersistTimer) return;
  stickyPersistTimer = setTimeout(() => {
    stickyPersistTimer = null;
    atomicWriteFile(STICKY_KEY_FILE, JSON.stringify({ byNamespace: Object.fromEntries(stickyByNamespace), updatedAt: Date.now() })).catch(() => {});
  }, 2000);
  stickyPersistTimer.unref?.();
}
/** B20-H6: flush the debounced sticky-key write on shutdown. */
export async function flushStickyKeyId(): Promise<void> {
  if (stickyPersistTimer) { clearTimeout(stickyPersistTimer); stickyPersistTimer = null; }
  await atomicWriteFile(STICKY_KEY_FILE, JSON.stringify({ byNamespace: Object.fromEntries(stickyByNamespace), updatedAt: Date.now() })).catch(() => {});
}
const SECRETS_FILE = path.resolve(process.cwd(), '.secrets.json');

export function getFreeLLMAPIUrl(): string {
  // MERGE: FREE_LLM_API_URL is now an OPTIONAL override for an external
  // FreeLLMAPI. Default is the embedded router on this same service
  // (http://127.0.0.1:<PORT>/v1) — one service, one port, no second deploy.
  const raw = validateFreeLlmApiUrl(process.env.FREE_LLM_API_URL);
  if (raw) return raw;
  const port = process.env.PORT || '3000';
  return `http://127.0.0.1:${port}/v1`;
}

export function getFreeLLMAPIKey(): string {
  // C03-L3: external key only with a VALID external URL; an invalid
  // URL falls back to the embedded router + internal key together.
  const env = (process.env.FREE_LLM_API_KEY || '').trim().replace(/^["']|["']$/g, '');
  if (env && validateFreeLlmApiUrl(process.env.FREE_LLM_API_URL)) return env;
  // MERGE: no external key -> the internal router key (env ROUTER_API_KEY
  // when set, else a boot-generated key held in memory only).
  return getRouterApiKey();
}

/** B17-H1: fetch a provider endpoint without SSRF. User-supplied
 * custom/freellmapi baseUrls go through fetchAllowlisted (DNS
 * checked + pinned, redirects re-validated, credential headers
 * stripped cross-origin; https public only — parseKeyConfigs
 * already refused private/loopback spellings). The embedded
 * FreeLLMAPI router (loopback, this process) and an operator-set
 * FREE_LLM_API_URL loopback are the only loopback legs, fetched
 * with manual redirects. http loopback user baseUrl: freellmapi
 * local mode only. */
export async function providerEndpointFetch(
  provider: string,
  endpoint: string,
  init: RequestInit,
  baseUrl?: string,
): Promise<Response> {
  let u: URL;
  try { u = new URL(endpoint); } catch { throw new Error('Invalid provider endpoint URL.'); }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (isLoopback) {
    // Pass3 C17-L3: classify by endpoint EQUALITY with the
    // embedded/operator origin, not by "!baseUrl" — any loopback
    // port used to qualify when baseUrl was absent.
    const embeddedOrigin = `http://127.0.0.1:${process.env.PORT || '3000'}`;
    const operatorUrl = validateFreeLlmApiUrl(process.env.FREE_LLM_API_URL);
    let operatorOrigin = '';
    try { operatorOrigin = operatorUrl ? new URL(operatorUrl).origin : ''; } catch { operatorOrigin = ''; }
    const embedded = provider === 'freellmapi' && !baseUrl && !operatorUrl && u.origin === embeddedOrigin;
    const operatorEnv = provider === 'freellmapi' && !baseUrl && Boolean(operatorOrigin) && u.origin === operatorOrigin;
    const localUser = provider === 'freellmapi' && Boolean(baseUrl) && !isDeployedEnvironment() && u.protocol === 'http:';
    const localDirect = !provider && !isDeployedEnvironment();
    if (embedded || operatorEnv || localUser || localDirect) {
      return fetch(endpoint, { ...init, redirect: 'error' }); // Audit5: credentialed provider leg (loopback included)
    }
    throw new Error('Refusing to fetch a loopback provider endpoint (SSRF guard).');
  }
  if (u.protocol !== 'https:') {
    throw new Error('Refusing to fetch a non-https provider endpoint (SSRF guard).');
  }
  // Pass3 C17-L3: user-supplied custom endpoints are port-limited
  // to 443 (named residual: a custom provider on :8443 must front
  // 443); fixed provider hosts keep their known ports.
  return baseUrl
    ? fetchAllowlisted(endpoint, { ...init, allowedPorts: [443] })
    : fetchAllowlisted(endpoint, init);
}
export function getOpenAICompatibleEndpoint(provider: string, baseUrl?: string): string {
  if (provider === 'openrouter') return 'https://openrouter.ai/api/v1/chat/completions';
  if (provider === 'groq') return 'https://api.groq.com/openai/v1/chat/completions';
  if (provider === 'cerebras') return 'https://api.cerebras.ai/v1/chat/completions';
  if (provider === 'mistral') return 'https://api.mistral.ai/v1/chat/completions';
  if (provider === 'grok') return 'https://api.x.ai/v1/chat/completions';
  if (provider === 'freellmapi') {
    // FreeLLMAPI router: OpenAI-compatible /v1/chat/completions with full
    // function calling (tools) support, incl. streaming tool_calls deltas.
    // Base URL comes from the key's baseUrl, else FREE_LLM_API_URL env,
    // else the embedded router on this same service (getFreeLLMAPIUrl).
    const clean = (baseUrl || getFreeLLMAPIUrl()).trim().replace(/\/+$/, '');
    if (clean.endsWith('/chat/completions')) return clean;
    if (clean.endsWith('/v1')) return `${clean}/chat/completions`;
    return `${clean}/v1/chat/completions`;
  }
  const clean = (baseUrl || 'https://models.inference.ai.azure.com').trim().replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

/** Curated fallback model lists for the Keys picker, used only when the
 * live fetch fails or returns empty. Every id here must be a currently
 * live free id — verified against the live provider catalog, never
 * assumed. F2 (R2, verified 2026-12-03 against OpenRouter /v1/models):
 * deepseek-chat-v3-0324:free, mistral-small-3.1-24b-instruct:free
 * and gemma-3-27b-it:free are ABSENT from the live list, so they were
 * dropped; Gemma 4 31B/26B (:free, pricing $0) + Nemotron 3 Ultra
 * (:free) + openrouter/free are the live OpenRouter entries. Part B
 * (verified 2026-12-10 against live OpenRouter /v1/models, 474 total,
 * 14 $0/$0): meta/muse-ember-1.1:free is NEW (coding/agent, 1M
 * context, tools) and joins the roster; particle-ai/particle-1:free
 * is ABSENT from the live list again, so it leaves the roster (its
 * R5 L3 re-add is reverted); baidu/ernie-5.5-flash-preview:free and
 * scaledown/toolcall:free also leave — ernie is chain-excluded and
 * toolcall never generates text. The old "live-verified" comment
 * named ids that had not been re-checked since 26 Nov 2026.
 * Exported so tests can pin the roster (test-r2-routing-fixes.ts). */
export const CURATED_PROVIDER_MODELS: Record<string, Array<{ id: string; label: string; badge: string }>> = {
  gemini: [
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', badge: 'Free · Ultra Fast' },
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', badge: 'Free · Coding' },
    { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', badge: 'Free · Coding' },
    { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', badge: 'Free · ≈500 RPD/project' },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', badge: 'Deep Reasoning' },
  ],
  openrouter: [
    { id: 'openrouter/free', label: 'OpenRouter Free Auto-Router', badge: 'Free · Auto' },
    // M5 (R1): qwen3-coder:free, deepseek-r1:free and llama-3.3-70b:free
    // are no longer free (modelChain header, checked 26 Nov 2026).
    // F2 (R2): deepseek-chat-v3-0324:free,
    // mistral-small-3.1-24b-instruct:free and gemma-3-27b-it:free are
    // absent from the live catalog (checked 2026-12-03) — the entries
    // below are the ids verified live + $0 on that list. R5 L3:
    // particle-1:free was dropped by F2 as absent, but it is BACK on
    // the live list (verified 2026-12-03: 12 :free ids, 468 total) —
    // re-added below, not left dropped.
    { id: 'google/gemma-4-31b-it:free', label: 'Gemma 4 31B (:free)', badge: 'Free · Coding' },
    { id: 'google/gemma-4-26b-a4b-it:free', label: 'Gemma 4 26B (:free)', badge: 'Free · Coding' },
    { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra (:free)', badge: 'Free · Reasoning' },
    // Part B (2026-12-10, live /v1/models re-fetch): meta/muse-ember-1.1
    // is NEW — coding/agent model, 1M context, tools supported.
    // LIMITED-TIME free promo: the free window ends 11:59pm PT 15 Dec
    // 2026; after that the paid id is $0.07/M input / $0.35/M output.
    // Only the :free id is ever offered here — no code anywhere strips
    // ':free' into a callable id (the two :free-strips in modelChain.ts
    // are display labels only) — and when the :free variant leaves the
    // live list the refresh prune (M6, modelChain.ts) drops it from the
    // catalog and verifyLive drops it from every chain, so no paid call
    // is ever made. OpenRouter :free limits with no purchase: 20 req/min,
    // 50 req/day per account across ALL :free models (shared pool,
    // enforced in modelChain isHealthy via the persisted pool counter).
    // $10+ credits would lift it to 1,000/day but needs a card — the
    // user has none, so 50/day is the design cap. No purchase flow.
    // The other $0 ids stay out: google/lyria-3-pro-preview and
    // google/lyria-3-clip-preview ($0 price fields but NOT free —
    // music/audio, clips billed separately) and
    // ~recursive/flint-latest:free (rolling alias, excluded by
    // EXCLUDED_MODEL_PATTERNS ^~ in modelChain.ts).
    { id: 'meta/muse-ember-1.1:free', label: 'Muse Ember 1.1 (:free)', badge: 'Free · Coding' },
    { id: 'liquid/lfm-3-1.7b:free', label: 'LFM-3 1.7B (:free)', badge: 'Free · Ultra Fast' },
    { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', label: 'Nemotron 3 Nano Omni Reasoning (:free)', badge: 'Free · Reasoning' },
    { id: 'nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning (:free)', badge: 'Free · Fast' },
    { id: 'nvidia/nemotron-3.5-super-vl:free', label: 'Nemotron 3.5 Super VL (:free)', badge: 'Free · Multimodal' },
    { id: 'recursive/flint-v1.1:free', label: 'Flint 1.1 (:free)', badge: 'Free · Coding' },
    // Part B: baidu/ernie-5.5-flash-preview:free, scaledown/toolcall:free
    // and particle-ai/particle-1:free are GONE from the picker.
    // toolcall is still live + $0, but it NEVER generates text
    // (constrained-decoding only) and no chain uses it as a tool-calling
    // backend — offering it as a chat/coding model was a dead end, so
    // it leaves the picker. R2P1 M1: it is now also excluded at
    // ingestion in modelChain.ts (EXCLUDED_MODEL_PATTERNS), so it
    // leaves the live catalog and every chain too — the picker-only
    // removal still left it burning the first attempt of a turn.
    // ernie is excluded from every chain by modelChain.ts, and
    // particle-1 is ABSENT from the live list (checked 2026-12-10),
    // reverting its R5 L3 re-add.
    // Gemma 4 has no bare Gemini-API id (the Gemini API serves
    // gemma-3-27b-it) — it is callable only as an OpenRouter :free id,
    // so it lives in this list, never in the Gemini picker.
  ],
  groq: [
    // M5 (R1): llama-3.3-70b-versatile and llama-3.1-8b-instant lost
    // free access 16 Aug 2026 — replaced with verified Groq free ids.
    // R3: qwen/qwen3-32b is GONE — Groq shut it down 17 Jul 2026
    // (deprecation announced 17 Jun 2026, replacement gpt-oss-120b,
    // already listed first here); it 404s on free/developer tiers.
    { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', badge: 'Free · 120B' },
    { id: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B', badge: 'Free · Fast' },
    { id: 'qwen/qwen3.8-27b', label: 'Qwen 3.8 27B', badge: 'Free · Reasoning' },
  ],
  cerebras: [
    { id: 'llama-3.3-70b', label: 'Llama 3.3 70B', badge: 'Free · Fast' },
    { id: 'qwen-3-32b', label: 'Qwen 3 32B', badge: 'Free · Coding' },
    { id: 'llama3.1-8b', label: 'Llama 3.1 8B', badge: 'Free · Instant' },
  ],
  mistral: [
    { id: 'codestral-latest', label: 'Codestral Latest', badge: 'Free · Coding' },
    { id: 'mistral-small-latest', label: 'Mistral Small Latest', badge: 'Free · Fast' },
    { id: 'devstral-small-latest', label: 'Devstral Small', badge: 'Free · Agents' },
  ],
  grok: [
    { id: 'grok-2-latest', label: 'Grok 2 Latest', badge: 'Default' },
    { id: 'grok-3-mini', label: 'Grok 3 Mini', badge: 'Fast' },
  ],
  custom: [
    { id: 'gpt-4o-mini', label: 'gpt-4o-mini', badge: 'Custom' },
    { id: 'deepseek-r1', label: 'deepseek-r1', badge: 'Custom' },
    { id: 'qwen2.5-coder-32b-instruct', label: 'qwen2.5-coder-32b-instruct', badge: 'Custom' },
  ],
  freellmapi: [
    { id: 'auto:balanced', label: 'FreeLLMAPI Auto · Balanced (default)', badge: 'Free · Auto' },
    { id: 'auto:fast', label: 'FreeLLMAPI Auto · Fast', badge: 'Free · Fast' },
    { id: 'auto:smart', label: 'FreeLLMAPI Auto · Smart', badge: 'Free · Smart' },
    { id: 'auto:reliable', label: 'FreeLLMAPI Auto · Reliable', badge: 'Free · Reliable' },
    { id: 'auto:cheap', label: 'FreeLLMAPI Auto · Cheap', badge: 'Free · Cheap' },
  ],
};

export async function fetchLiveProviderModels(
  provider: string,
  apiKey?: string,
  baseUrl?: string
): Promise<Array<{ id: string; label: string; badge: string }>> {
  const curated = CURATED_PROVIDER_MODELS;

  try {
    if (provider === 'openrouter') {
      const res = await fetch('https://openrouter.ai/api/v1/models', {
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        redirect: 'error', // Pass3 C17-L4
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        // RAM S10 (R13 §3): capped body — the full provider list used
        // to be parsed whole before filtering/slicing.
        const json: unknown = JSON.parse(await readCappedBodyTextOrThrow(res, CATALOG_FETCH_MAX_BYTES, 'OpenRouter catalog response'));
        const rawModels: unknown[] = isRecord(json) && Array.isArray(json.data) ? json.data : [];
        const freeModels = rawModels
          .filter((m): m is Record<string, unknown> => {
            if (!isRecord(m)) return false;
            const id = strField(m, 'id') || '';
            // M5 (R1): the live list is filtered here, not by the caller —
            // paid/retired/non-generative ids (incl. *-tts) never reach
            // the picker even when the provider still lists them.
            // R2P1 L1: expired time-limited free ids are dropped too.
            if (!id || id.length > CATALOG_MAX_ID_LENGTH) return false;
            if (isModelExcluded(id) || isNonGenerativeModel(id) || isExpiredFreeModel(id)) return false;
            // C03-M13: allowlist shape only — $0 pricing fields on a
            // bare id never admit it.
            return isFreeAllowlistedModel(id) && (id.endsWith(':free') || id === 'openrouter/free');
          })
          .slice(0, 40)
          .map(m => {
            const id = strField(m, 'id') || '';
            const name = strField(m, 'name') || id;
            return {
              id,
              label: name,
              badge: 'Free · Live',
            };
          });
        if (freeModels.length > 0) {
          const hasAuto = freeModels.some(m => m.id === 'openrouter/free');
          return hasAuto
            ? freeModels
            : [{ id: 'openrouter/free', label: 'OpenRouter Free Auto-Router', badge: 'Free · Auto' }, ...freeModels];
        }
      }
    } else if (provider === 'gemini' && apiKey) {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`, {
        redirect: 'error', // Pass3 C17-L4: key in query
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        const json: unknown = JSON.parse(await readCappedBodyTextOrThrow(res, CATALOG_FETCH_MAX_BYTES, 'Gemini catalog response'));
        const rawModels: unknown[] = isRecord(json) && Array.isArray(json.models) ? json.models : [];
        const live = rawModels
          .filter((m): m is Record<string, unknown> => {
            if (!isRecord(m)) return false;
            const methods = strArrField(m, 'supportedGenerationMethods');
            return Boolean(methods && methods.includes('generateContent'));
          })
          .map((m) => {
            const id = (strField(m, 'name') || '').replace(/^models\//, '');
            const displayName = strField(m, 'displayName');
            return { id, label: displayName || id, badge: 'Live · Gemini' };
          })
          .filter((m) => m.id.length > 0 && m.id.length <= CATALOG_MAX_ID_LENGTH)
          .filter((m) => !m.id.includes('1.0') && !m.id.includes('1.5'))
          // M5 (R1): paid/retired/non-generative ids are dropped by the
          // exclusion gate HERE, before returning — never by the caller.
          // R2P1 L1: expired time-limited free ids are dropped too.
          .filter((m) => !isModelExcluded(m.id) && !isNonGenerativeModel(m.id) && !isExpiredFreeModel(m.id) && isFreeAllowlistedModel(m.id) && expectedProviderForModelId(m.id) === 'gemini');
        // STEP 16 (a): NO cap on the live list. The old `.slice(0, 25)`
        // silently dropped any free model past position 25; the full
        // live list is returned (paid/retired ids are dropped by the
        // exclusion gate above, never by position).
        if (live.length > 0) return live;
      }
    } else if (['groq', 'cerebras', 'mistral', 'grok', 'custom', 'freellmapi'].includes(provider) && apiKey) {
      const chatUrl = getOpenAICompatibleEndpoint(provider, baseUrl);
      const modelsUrl = chatUrl.replace(/\/chat\/completions$/, '/models');
      const res = await providerEndpointFetch(provider, modelsUrl, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(8000),
      }, baseUrl);
      if (res.ok) {
        const json: unknown = JSON.parse(await readCappedBodyTextOrThrow(res, CATALOG_FETCH_MAX_BYTES, 'Provider catalog response'));
        const rawData: unknown[] = isRecord(json) && Array.isArray(json.data) ? json.data : [];
        const list = rawData
          .map((m) => (isRecord(m) ? strField(m, 'id') : undefined))
          .filter((id): id is string => Boolean(id) && (id as string).length <= CATALOG_MAX_ID_LENGTH)
          // M5 (R1): same exclusion gate as the other live branches.
          // R2P1 L1: expired time-limited free ids are dropped too.
          .filter((id) => !isModelExcluded(id) && !isNonGenerativeModel(id) && !isExpiredFreeModel(id))
          // C03-M13: non-custom live lists are curated/allowlisted only.
          .filter((id) => provider === 'custom'
            || (curated[provider] ?? []).some((c) => c.id === id)
            || (provider === 'freellmapi' && isExplicitModelAdmissible(id)))
          .map((id) => ({ id, label: id, badge: `Live · ${provider}` }))
          .slice(0, 35);
        if (list.length > 0) return list;
      }
    }
  } catch (err: unknown) {
    console.warn(`Live model fetch failed for ${provider}:`, err);
  }

  // M5 (R1): the curated fallback goes through the same exclusion gate,
  // so a stale curated entry can never leak into the picker again.
  // R2P1 L1: expired time-limited free ids are dropped here too — the
  // curated list is the fallback exactly when the live fetch fails, so
  // without this the retired id would be offered until a refresh
  // finally succeeded.
  return (curated[provider] ?? curated.custom).filter((m) => !isModelExcluded(m.id) && !isNonGenerativeModel(m.id) && !isExpiredFreeModel(m.id)
    && (!curated[provider] || provider === 'custom' || provider === 'cerebras' || provider === 'mistral' || provider === 'grok'
      || isFreeAllowlistedModel(m.id) || m.id.startsWith('auto:')));
}

// Normalize any model name according to active @google/genai & free provider guidelines
export function normalizeModelName(provider: string, model?: string): string {
  if (provider === 'gemini') {
    if (!model) return 'gemini-3.5-flash-lite';
    const lower = model.toLowerCase().trim();
    // M6 (R1): paid/media ids are NEVER valid Gemini text models — they
    // route to the free default instead of being attempted (and the
    // exclusion gate below runs BEFORE the live check, so a live-listed
    // paid id still reroutes). gemini-2.5-pro is the exception to the
    // 2.5 rule below: Pro routes UP to 3.8-flash, plain 2.5-flash routes
    // DOWN to 3.5-flash-lite, and 2.5-flash-lite stays as-is.
    if (lower.includes('2.5-pro')) return 'gemini-3.8-flash';
    // Re-route deprecated 2.5/2.0/1.5 models to gemini-3.5-flash-lite
    // (2.5-flash-lite is excluded from this rule — it stays valid).
    if (
      lower.includes('1.5') ||
      lower.includes('2.0') ||
      (lower.includes('2.5') && !lower.includes('flash-lite')) ||
      lower.includes('gemini-pro') ||
      lower.includes('flash-latest') ||
      lower === 'gemini-flash'
    ) {
      return 'gemini-3.5-flash-lite';
    }
    // Paid, media, live-audio, TTS and non-generative ids never pass
    // through — gemini-3.1-pro / *-pro-preview / argon / neon / carbon /
    // *-image / nano-banana / *-live / *-tts / decision / embedding all
    // land on the free default.
    if (isModelExcluded(lower) || isNonGenerativeModel(lower) || /-live/i.test(lower) || /-tts/i.test(lower)) {
      return 'gemini-3.8-flash';
    }
    const validGeminiModels = [
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-3.1-flash-lite',
      'gemini-4-hydrogen',
    ];
    // Excluded ids (paid-only / retired / non-generative — e.g. the
    // phantom gemini-3.1-pro, which has no callable free id) never
    // survive normalization: a stored key model or an explicit picker
    // value naming one is re-routed to the free default instead of
    // being attempted and silently swapped later (R1 F2).
    if (isModelExcluded(model) || isNonGenerativeModel(model)) return 'gemini-3.8-flash';
    // Live-discovered Gemini ids are valid as-is: the catalog is the
    // authority for which ids exist today. Without this, any newly
    // discovered id not in the hardcoded list above was silently renamed
    // (and a stored key model rewritten on every loadSecrets).
    if (isModelLive(model)) return model;
    if (validGeminiModels.includes(model)) return model;
    return isFreeAllowlistedModel(model) && expectedProviderForModelId(model) === 'gemini' ? model : 'gemini-3.8-flash';
  }
  if (provider === 'openrouter') {
    // R2P2 S04 M1: a stored model past its free window falls back to
    // the auto-router instead of being attempted first every turn.
    const m = (model || '').trim();
    if (!m || m.includes('gemini-2.0-flash-lite:free') || !isExplicitModelAdmissible(m)
      || !(m.endsWith(':free') || m === 'openrouter/free')) {
      return 'openrouter/free';
    }
    return m;
  }
  if (provider === 'groq') {
    // M5 (R1): llama-3.3-70b-versatile's free access ended 16 Aug 2026 —
    // the default is now the verified-free gpt-oss-120b.
    // R2P2 S04 M1: same expiry fallback as OpenRouter above.
    const m = (model || '').trim();
    return ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'].includes(m) ? m : 'openai/gpt-oss-120b';
  }
  if (provider === 'cerebras') {
    const m = (model || '').trim();
    return (CURATED_PROVIDER_MODELS['cerebras'] ?? []).some((c) => c.id === m) ? m : 'llama-3.3-70b';
  }
  if (provider === 'mistral') {
    const m = (model || '').trim();
    return (CURATED_PROVIDER_MODELS['mistral'] ?? []).some((c) => c.id === m) ? m : 'codestral-latest';
  }
  if (provider === 'grok') {
    const m = (model || '').trim();
    return (CURATED_PROVIDER_MODELS['grok'] ?? []).some((c) => c.id === m) ? m : 'grok-2-latest';
  }
  if (provider === 'freellmapi') {
    // FreeLLMAPI router model strings: auto:<strategy> blends every enabled
    // free model (balanced = default), auto:<profile> uses a named chain,
    // or any explicit provider model id the router knows.
    const m = (model || '').trim();
    if (!m) return 'auto:balanced';
    if (m.startsWith('auto:')) {
      return ['auto:smart', 'auto:balanced', 'auto:fast', 'auto:reliable', 'auto:cheap'].includes(m) ? m : 'auto:balanced';
    }
    return isExplicitModelAdmissible(m) ? m : 'auto:balanced';
  }
  if (provider === 'custom') {
    return (model || 'gpt-4o-mini').trim();
  }
  return model || '';
}

/** R2-P3-S04-M2: the explicit Gemini primary for a turn, derived ONLY
 * from the admissible (safe) selection. A selection dropped by
 * isExplicitModelAdmissible (expired free id, excluded, non-generative)
 * must behave exactly like no selection — saved-preference / cheap-first
 * routing — instead of normalizing the raw value into an explicit
 * gemini-3.8-flash primary that overrides both. Pure + exported so the
 * derivation is unit-testable. */
export function explicitGeminiModelForSelection(safeSelectedModel: string | null): string | null {
  return safeSelectedModel && providerOf(safeSelectedModel) === 'gemini'
    ? normalizeModelName('gemini', safeSelectedModel)
    : null;
}

/**
 * All-keys-429 rule for the Gemini turn loop: drop to the next live Gemini
 * model ONLY when every Gemini key has already 429'd on this model this
 * turn; otherwise rotate keys on the SAME model. Pure function so the rule
 * is unit-testable (scripts/failover-proof.mts).
 */
export function shouldDropGeminiModel(hitKeyIds: Set<string>, allGeminiKeyIds: Set<string>): boolean {
  if (allGeminiKeyIds.size === 0) return false;
  for (const id of allGeminiKeyIds) if (!hitKeyIds.has(id)) return false;
  return true;
}

// STEP 16 (b): the primary model for the orchestrator's Gemini chain,
// gated by the SAME exclusion list the router uses (isModelExcluded).
// A key whose stored model is paid-only / retired (gemini-4-argon,
// gemini-4-carbon, *-pro-preview, media models) returns null, so
// buildGeminiModelChain falls back to the live/default list instead of
// attempting a model that can never succeed without billing. Non-generative
// models (embeddings) are gated the same way — they are not
// generateContent models and must never be prepended to a text chain.
// Pure function so the gate is unit-testable (scripts/step16-proof.mts).
export function gateGeminiPrimary(primary?: string | null): string | null {
  if (!primary) return null;
  // C03-M13: admissibility + Gemini shape, not exclusion alone.
  return isExplicitModelAdmissible(primary) && expectedProviderForModelId(primary) === 'gemini' ? primary : null;
}

/** C03-H1: upstream slug suggestion admissibility — never a paid slug. */
export function isSlugRetryAdmissible(slug: string, provider: string | undefined): boolean {
  if (!slug || slug.length > CATALOG_MAX_ID_LENGTH) return false;
  if (provider === 'openrouter') {
    return isExplicitModelAdmissible(slug) && (slug.endsWith(':free') || slug === 'openrouter/free');
  }
  if (provider === 'groq') {
    return ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'].includes(slug);
  }
  if (provider === 'gemini') {
    return isExplicitModelAdmissible(slug) && expectedProviderForModelId(slug) === 'gemini';
  }
  if (provider === 'freellmapi') {
    return ['auto:smart', 'auto:balanced', 'auto:fast', 'auto:reliable', 'auto:cheap'].includes(slug)
      || isExplicitModelAdmissible(slug);
  }
  if (provider === 'cerebras' || provider === 'mistral' || provider === 'grok') {
    return (CURATED_PROVIDER_MODELS[provider] ?? []).some((c) => c.id === slug);
  }
  return false; // custom/unknown: never follow an upstream slug
}

// STEP 16 (c): the task class for a turn, derived from the user's own
// message — the same derivation the router uses (routeChatCompletion
// derives its task from the user messages instead of hardcoding one).
// The orchestrator's canonical classifier is classifyTask (llmClient):
// 'reasoning' maps to the 'planning' chain, exactly as
// streamOpenAICompatible already does. buildGeminiModelChain uses this
// instead of the hardcoded 'coding' it used to pass to getChainForTask,
// so a chat/reasoning turn now goes down its own quality-ordered chain
// instead of the coding chain. Pure function, unit-testable.
export function orchestratorTurnTask(prompt: string): TaskKind {
  const classified = classifyTask(prompt);
  return classified === 'reasoning' ? 'planning' : classified;
}

// Order the Gemini models for one turn. Pure function so the ordering is
// unit-testable (server/agent/__tests__/test-gemini-chat-chain.ts).
// `primary` is the key's stored model (or the user's explicit pick),
// already passed through gateGeminiPrimary; `live` is the
// live-discovered Gemini-only chain (quality-ordered for the turn's
// task); `cheapGemini` is the live-verified cheap Gemini models
// (cheapChain(), Gemini entries only); `failed` is the set of models
// that already 429'd on every Gemini key this turn.
// A20 H5 (coordinator decision, 2026-12-02, under the user's standing
// rule "tool calling stays cheap (Flash-Lite); code writing moves to
// Hydrogen" and the cross-provider consistency rule): the tool loop
// starts CHEAP on Gemini exactly as on OpenRouter/Groq — cheap-first
// now covers 'coding' turns as well as 'chat' turns. The stored
// Hydrogen primary is NOT prepended and Hydrogen sits LAST as a
// fallback that should essentially never be reached. Hydrogen stays
// for planning sub-calls, debugging, review passes, and the parallel
// coders (codingChain, untouched) — the tool loop itself never burns
// it. Planning turns keep Hydrogen first, unchanged. An explicit user
// pick is always honored, and FREE_LLM_API_ROUTING=off preserves the
// old behaviour (primary first), mirroring routeTurnModel. (The
// routeTurnModel docstring in llmClient.ts already states this rule —
// it is NOT amended; the Gemini branch now implements it.)
// A20 L21: the appended Hydrogen (and any hardcoded default) is
// filtered through the live catalog when the catalog is non-empty — a
// dead/retired Hydrogen is never attempted as the last resort.
export function orderGeminiChain(opts: {
  turnTask: TaskKind;
  primary: string | null;
  explicitPrimary: boolean;
  live: string[];
  cheapGemini: string[];
  failed: ReadonlySet<string>;
  routingOff: boolean;
}): string[] {
  const defaults = [
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
  ];
  // A20 L21: when the live catalog is known, only live models (or router
  // profiles, which are not catalog ids) may be ordered — a hardcoded
  // default naming a dead model is dropped instead of attempted.
  const catalogKnown = listCatalogIds().length > 0;
  const liveOnly = (m: string): boolean => !catalogKnown || m.startsWith('auto:') || isModelLive(m);
  const base = (opts.live.length ? opts.live : defaults).filter(liveOnly);
  if ((opts.turnTask === 'chat' || opts.turnTask === 'coding') && !opts.explicitPrimary && !opts.routingOff) {
    const cheapFirst = (opts.cheapGemini.length ? opts.cheapGemini : ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'])
      .filter((m) => m !== 'gemini-4-hydrogen' && liveOnly(m));
    const rest = base.filter((m) => !cheapFirst.includes(m) && m !== 'gemini-4-hydrogen');
    const ordered = [...cheapFirst, ...rest, 'gemini-4-hydrogen'];
    return ordered.filter((m) => !opts.failed.has(m) && liveOnly(m));
  }
  const ordered = opts.primary
    ? [opts.primary, ...base.filter((m) => m !== opts.primary)]
    : base;
  // ORC-L1: the non-cheap branch must apply the same liveOnly filter as
  // the cheap branch above — a catalog-seeded retired primary (e.g. a
  // stale opts.primary) was ordered and attempted even though the
  // catalog says it is dead.
  return ordered.filter((m) => !opts.failed.has(m) && liveOnly(m));
}

// Audit F3: env-seeded / synthetic key ids are server-owned and
// read-only. The denylist must cover EVERY synthetic shape, not just
// the original env lists: FreeAI entries (env-freeai-*), registry
// lane entries (env-free-<lane>-*), and the bare env-<lane>-* shape
// for every registered lane, so a client-posted or persisted copy of
// a synthetic entry can never enter a turn pool or be written to
// .secrets.json (where its server token would leak at rest).
const ENV_SEEDED_KEY_ID_PREFIXES = [
  'env-gemini-', 'env-groq-', 'env-openrouter-',
  'env-freeai-', 'env-free-',
  'env-zai-', 'env-agnes-', 'env-requesty-', 'env-cloudflare-',
  'env-kilo-', 'env-uncloseai-', 'env-pollinations-', 'env-aihorde-',
  'env-sensenova-', 'env-sambanova-', 'env-routeway-', 'env-bazaarlink-',
  'env-novita-', 'env-inferencenet-', 'env-tokenharbor-', 'env-xkiro-',
  'env-nara-', 'env-sealion-', 'env-longcat-', 'env-nscale-',
  'env-publicai-', 'env-bytez-', 'env-morph-',
] as const;
export function isEnvSeededKeyId(id: string | null | undefined): boolean {
  return typeof id === 'string'
    && (id === 'env-freellmapi'
      || ENV_SEEDED_KEY_ID_PREFIXES.some((prefix) => id.startsWith(prefix)));
}

// Legacy user FreeLLMAPI rows (2026-12-15): the localhost preset was
// dropped from the add-key list and the client force-disables saved
// rows, but a persisted/posted row could still arrive isActive:true
// server-side and ride a turn. Every user freellmapi row is therefore
// force-inactive at each server pool boundary (parse, load, merge,
// save, turn pool, selection) — preserved visible/deletable, never
// selectable. The ONLY active freellmapi entry is the server-built
// env-freellmapi pseudo-key (embedded router, or the operator's
// external FREE_LLM_API_URL/KEY pair); a persisted/posted copy of
// that id is dropped by the env-seeded rules above, never trusted.
function isLegacyUserFreeLlmApiKey(k: Pick<KeyConfig, 'id' | 'provider'>): boolean {
  return k.provider === 'freellmapi' && k.id !== 'env-freellmapi';
}

/** Force a legacy user FreeLLMAPI row inactive in place; returns
 * true when it changed the row (callers persist the migration). */
function deactivateLegacyUserFreeLlmApiKey(k: KeyConfig): boolean {
  if (!isLegacyUserFreeLlmApiKey(k) || !k.isActive) return false;
  k.isActive = false;
  return true;
}

// Build the FreeLLMAPI key entry.
// MERGE: this entry ALWAYS exists now. With FREE_LLM_API_URL + FREE_LLM_API_KEY
// set it points at the external FreeLLMAPI; otherwise it points at the
// EMBEDDED router on this same service (internal URL + internal router key).
// FREE_LLM_API_MODEL = router model, default auto:balanced (free-only blend).
export function buildEnvFreeLLMAPIKey(): KeyConfig | null {
  const apiKey = getFreeLLMAPIKey();
  const external = Boolean(validateFreeLlmApiUrl(process.env.FREE_LLM_API_URL) && (process.env.FREE_LLM_API_KEY || '').trim());
  return {
    id: 'env-freellmapi',
    provider: 'freellmapi',
    name: external ? 'FreeLLMAPI (external)' : 'Embedded router (internal)',
    apiKey,
    model: normalizeModelName('freellmapi', process.env.FREE_LLM_API_MODEL || 'auto:balanced'),
    baseUrl: getFreeLLMAPIUrl(),
    isActive: true,
    rpmLimit: 60,
    status: 'healthy',
  };
}

// Build Gemini key entries from the environment list only.
// GEMINI_API_KEYS=<key1>,<key2>,... — one key per Google Cloud project
// (the user has 10, each from its own account). Quotas are PER PROJECT, not
// per key: keys from different projects each carry their own Hydrogen quota,
// so the pool multiplies capacity; keys from one project would share a cap.
// A legacy single GEMINI_API_KEY is merged in if it is not already listed.
// Key VALUES are never logged, never returned by any status endpoint, and
// never persisted to .secrets.json — env vars own them.
export function buildEnvGeminiKeys(): KeyConfig[] {
  const seen = new Set<string>();
  const out: KeyConfig[] = [];
  const push = (raw: string, n: number) => {
    const apiKey = (raw || '').trim().replace(/^["']|["']$/g, '');
    if (!apiKey || seen.has(apiKey)) return;
    seen.add(apiKey);
    out.push({
      id: `env-gemini-${String(n)}`,
      provider: 'gemini',
      name: `Gemini key ${String(n)} (env)`,
      apiKey,
      // Default model for the pool is Hydrogen (coding-first). Per-turn
      // routing overrides the model via buildGeminiModelChain; the key
      // itself is model-agnostic — rotation is per key, not per model.
      model: 'gemini-4-hydrogen',
      isActive: true,
      // No assumed RPM limit: pacing uses the generic 15/min client-side
      // throttle; the real limit is observed via 429s (see recordKeyRateLimit).
      rpmLimit: 0,
      status: 'healthy',
    });
  };
  envProviderKeys('gemini').forEach((k, i) => { push(k, i + 1); });
  return out;
}

// Build Groq key entries from the environment list only.
// GROQ_API_KEYS=<key1>,<key2>,... — the user has 11. Groq free caps are PER
// ORGANIZATION, not per key: keys in one org share one allowance (30 RPM /
// 1,000 RPD per chat model, checked 27 Nov 2026), so rotation adds
// availability, not multiplied quota — unlike Gemini project keys. Default
// model is the fast free gpt-oss-20b (Tier 1); the coding chain can route a
// Groq key to gpt-oss-120b when quality matters. Values never logged/shown.
export function buildEnvGroqKeys(): KeyConfig[] {
  const seen = new Set<string>();
  const out: KeyConfig[] = [];
  const list = envProviderKeys('groq');
  list.forEach((raw, i) => {
    const apiKey = (raw || '').trim().replace(/^["']|["']$/g, '');
    if (!apiKey || seen.has(apiKey)) return;
    seen.add(apiKey);
    out.push({
      id: `env-groq-${String(i + 1)}`,
      provider: 'groq',
      name: `Groq key ${String(i + 1)} (env)`,
      apiKey,
      model: 'openai/gpt-oss-20b',
      isActive: true,
      rpmLimit: 30,
      status: 'healthy',
    });
  });
  return out;
}

// Build OpenRouter key entries from the environment list only.
// OPENROUTER_API_KEYS=<key1>,<key2>,... — the user has 8. OpenRouter free is
// 50 requests/day TOTAL across free models (20 RPM, shared pool) — extra keys
// do not multiply it; they add availability. The default model is the first
// live :free model in the catalog (verified at boot/daily refresh), falling
// back to 'openrouter/free' (the auto-router, always present in the live
// list) when the catalog is not loaded yet. F3 (R2): the old fallback
// 'particle-ai/particle-1:free' was absent from the live OpenRouter catalog
// when it was dropped (checked 2026-12-03) — and a hardcoded single :free
// id must never be the cold-boot default, whatever the live list says
// (Part B: particle-1 is absent from the live list again, checked
// 2026-12-10, and is out of the picker; the default stays the
// auto-router). The live chain re-verifies the model on every turn —
// a stale default is dropped, never used.
export async function buildEnvOpenRouterKeys(): Promise<KeyConfig[]> {
  const liveDefault = (await firstOpenRouterFreeModel()) || 'openrouter/free';
  const seen = new Set<string>();
  const out: KeyConfig[] = [];
  const list = envProviderKeys('openrouter');
  list.forEach((raw, i) => {
    const apiKey = (raw || '').trim().replace(/^["']|["']$/g, '');
    if (!apiKey || seen.has(apiKey)) return;
    seen.add(apiKey);
    out.push({
      id: `env-openrouter-${String(i + 1)}`,
      provider: 'openrouter',
      name: `OpenRouter key ${String(i + 1)} (env)`,
      apiKey,
      model: liveDefault,
      isActive: true,
      rpmLimit: 20,
      status: 'healthy',
    });
  });
  return out;
}

// R3 MEMORY L5: last time the key-state prune ran (process-local).
// The 30-day horizon needs at most a daily sweep; loadSecrets runs far
// more often than that, so the throttle keeps the prune off the hot path.
let lastKeyStatePruneAt = 0;
const KEY_STATE_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
function pruneKeyStatesSoon(): void {
  const now = Date.now();
  if (now - lastKeyStatePruneAt < KEY_STATE_PRUNE_INTERVAL_MS) return;
  lastKeyStatePruneAt = now;
  void pruneKeyStates().catch((e: unknown) => { console.error('[key-state] Failed to prune stale key states:', e); });
}

// Load stored secrets from disk if exists
// Google sign-in (2026-12-06): with a verified Firebase uid, the
// caller's own Firestore pool keys are appended (decrypted in memory
// only) after the env + JSON pools; without one the pool is env + JSON
// exactly as before. Env keys STAY functional in this phase (the Render
// env removal happens only after the live proof, as a separate step).
// F1b (2026-12-06): a pool READ failure is NOT "no pool keys". On the
// turn path (opts.failOnPoolReadError) the coded KEY_POOL_READ_FAILED
// error is rethrown with the gate's honest message, so a persistent
// read failure surfaces as "could not read your key pool" instead of
// the misleading "no API key". Every other caller keeps the old
// fail-closed behaviour (a pool failure reads as no pool keys) so the
// Keys page, verify-on-save and catalog seeding are unaffected.
export async function loadSecrets(
  googleSub?: string | null,
  opts?: { failOnPoolReadError?: boolean },
): Promise<KeyConfig[]> {
  let parsed: KeyConfig[] = [];
  try {
    const raw = await fs.readFile(SECRETS_FILE, 'utf-8');
    try {
      const p: unknown = JSON.parse(raw);
      if (!Array.isArray(p)) throw new Error('.secrets.json is not an array');
      parsed = p.filter(isKeyConfigLike);
    } catch (parseErr: unknown) {
      // D5: a corrupt .secrets.json used to be silently discarded
      // (`catch { parsed = [] }`) — every synced key vanished with no
      // trace (same pattern as jobs.ts). Preserve the corrupt file for
      // inspection and start from an empty persisted list.
      // R2 N6: preserve the corrupt file UNDER data/, not the repo root
      // (same pattern as server/auth.ts's .server-auth-token.corrupt-*
      // backup). A repo-root backup persisted indefinitely holding every
      // pairing's keys — and the model-tool guard did not deny the
      // .corrupt-* name, so any pairing's agent turn could read it
      // (see R2 N2). Stale backups are rotated away, keeping only the
      // newest, so corrupt copies do not accumulate.
      const dataDir = path.resolve(process.cwd(), 'data');
      const backup = path.join(dataDir, `.secrets.json.corrupt-${String(Date.now())}`);
      await fs.mkdir(dataDir, { recursive: true }).catch(() => {});
      await fs.rename(SECRETS_FILE, backup).catch((e: unknown) => { console.error('[secrets] Could not preserve corrupt .secrets.json as ' + backup + ':', e); });
      console.error(`[secrets] .secrets.json is corrupt JSON — preserved as ${backup}, starting with an empty persisted key list:`, parseErr);
      await fs.readdir(dataDir).then((files) => Promise.all(files
        .filter((f) => f.startsWith('.secrets.json.corrupt-') && path.join(dataDir, f) !== backup)
        .map((f) => fs.unlink(path.join(dataDir, f)).catch(() => {})),
      )).catch(() => {});
      parsed = [];
    }
    let modified = false;
    for (const k of parsed) {
      const normalized = normalizeModelName(k.provider, k.model);
      if (normalized !== k.model) {
        k.model = normalized;
        modified = true;
      }
      // Legacy user FreeLLMAPI rows: a persisted isActive:true must
      // never become selectable again — force inactive on load and
      // persist the deactivation with the migration write below.
      if (deactivateLegacyUserFreeLlmApiKey(k)) modified = true;
    }
    if (modified) {
      // Migration write: a failure here is not fatal (the normalized list
      // is returned in memory and the migration retries on the next load),
      // but it must not fail silently — log it as an error. Env-seeded
      // and pool- copies are never re-persisted (C02-H1 / F3).
      await writeSecretsAtomic(parsed.filter((k) => !isEnvSeededKeyId(k.id) && !k.id.startsWith('pool-')))
        .catch((e: unknown) => { console.error('[secrets] Failed to persist normalized key models:', e); });
    }
  } catch {
    parsed = []; // no secrets file yet — start empty
  }
  // Env-seeded FreeLLMAPI key always comes first and is never stale:
  // the env var is the source of truth, so drop any persisted copy.
  // C02-H1: pool- rows in the JSON file are plaintext copies of
  // Firestore pool keys (auto-heal bug) — drop and rewrite cleaned
  // so no surviving copy remains.
  const hadPoolCopies = parsed.some((k) => k.id.startsWith('pool-'));
  const withoutEnv = parsed.filter(k => !isEnvSeededKeyId(k.id) && !k.id.startsWith('pool-'));
  if (hadPoolCopies) {
    await writeSecretsAtomic(withoutEnv).catch((e: unknown) => { console.error('[secrets] Failed to clean pool copies from secrets file:', e); });
  }
  const envKey = buildEnvFreeLLMAPIKey();
  const envGeminiKeys = buildEnvGeminiKeys();
  const envGroqKeys = buildEnvGroqKeys();
  const envOpenRouterKeys = await buildEnvOpenRouterKeys();
  // The embedded-router pseudo-key (env-freellmapi) is NOT a real provider
  // key — with no external FreeLLMAPI key it just carries the internal
  // router key. Including it unconditionally made a keyless server claim
  // "1 live key" in the pool UI and let the agent loop run with no key at
  // all (live QA 2026-11-27). Include it only when at least one REAL
  // provider key exists anywhere (env lists, an external FreeLLMAPI key,
  // or a persisted dashboard key with a real value). With no real key the
  // pool is empty, the agent loop's no-keys early return fires, and the
  // pool UI honestly shows 0 live / 0 keys.
  const hasRealProviderKey =
    envGeminiKeys.length > 0 ||
    envGroqKeys.length > 0 ||
    envOpenRouterKeys.length > 0 ||
    Boolean((process.env.FREE_LLM_API_KEY || '').trim()) ||
    // A legacy user FreeLLMAPI row is not a real provider key: alone
    // in the file it must not conjure the env pseudo-key into the pool.
    withoutEnv.some((k) => !isLegacyUserFreeLlmApiKey(k) && (k.apiKey || '').trim() && k.apiKey !== getRouterApiKey());
  const head = [...(envKey && hasRealProviderKey ? [envKey] : []), ...envGeminiKeys, ...envGroqKeys, ...envOpenRouterKeys];
  let all = head.length ? [...head, ...withoutEnv] : withoutEnv;
  // Google sign-in: the caller's own Firestore pool keys, as KeyConfigs
  // (id `pool-<provider>-<keyId>`, googleSub stamped). Decrypted in
  // memory only. A pool READ failure is not "no pool keys": on the turn
  // path it is rethrown (coded KEY_POOL_READ_FAILED, gate message) so
  // the turn fails honestly instead of reporting "no API key" for a
  // pool that exists — but only when NO provider's pool read succeeded
  // at all (F11: one provider's failure must not kill a turn that has
  // usable keys on another provider; the gate already proceeds in that
  // case). Other callers keep the fail-closed `[]`.
  let firstPoolReadFailure: unknown = null;
  let poolRowsLoaded = 0;
  if (googleSub) {
    // C02-L1: providers in parallel.
    const perProvider = await Promise.all((['gemini', 'groq', 'openrouter'] as UserKeyProvider[]).map(async (provider) => {
      try {
        return { provider, rows: await readPoolKeysForCall(googleSub, provider), error: null as unknown };
      } catch (err) {
        return { provider, rows: [] as Awaited<ReturnType<typeof readPoolKeysForCall>>, error: err };
      }
    }));
    for (const { provider, rows: poolRows, error } of perProvider) {
      if (error) {
        // C02-M2: non-coded pool errors are not swallowed either.
        if (!firstPoolReadFailure) firstPoolReadFailure = error;
        continue;
      }
      poolRowsLoaded += poolRows.length;
      for (const row of poolRows) {
        // R2-P3-S05-M1: dedupe a pool row only against entries visible
        // to the acting account (env keys, plus entries stamped with
        // the same uid). `all` holds EVERY account's secrets entries;
        // deduping against another account's copy deleted the caller's
        // own pool key, whose foreign twin was then visibility-
        // filtered out of the turn pool. Unstamped/pairing-stamped
        // entries are not stamped to this account, so they do not
        // shadow its pool row either.
        const shadowed = all.some((k) => (k.apiKey || '').trim() === row.apiKey
          && (k.id === 'env-freellmapi' || k.id.startsWith('env-') || k.googleSub === googleSub));
        if (shadowed) continue;
        all.push({
          id: `pool-${provider}-${row.id}`,
          provider,
          name: row.name,
          apiKey: row.apiKey,
          model: normalizeModelName(provider, ''),
          isActive: true,
          rpmLimit: 15,
          ...(row.projectId ? { projectId: row.projectId } : {}),
          ...(row.group ? { group: row.group } : {}),
          googleSub,
        });
      }
    }
    if (opts?.failOnPoolReadError && firstPoolReadFailure && poolRowsLoaded === 0) {
      const invalid = isKeyPoolDocInvalid(firstPoolReadFailure);
      const coded = new Error(invalid
        ? 'Your key pool data is unreadable — delete the corrupt pool doc and re-add your keys.'
        : KEY_POOL_READ_FAILED_MESSAGE);
      (coded as { code?: string }).code = invalid ? KEY_POOL_DOC_INVALID_CODE : KEY_POOL_READ_FAILED_CODE;
      throw coded;
    }
  }
  // R3 MEMORY L5: pruneKeyStates existed with zero callers — disabled /
  // removed keys' state entries lingered in the key-state map forever
  // (bounded by keys ever added, so a leak in shape only). Run it here,
  // throttled to once a day: loadSecrets runs once per turn plus the
  // 401/auto-heal paths, and a 30-day horizon needs no more than a daily
  // sweep. Fire-and-forget — a prune failure never breaks key loading.
  pruneKeyStatesSoon();
  // Phase 2: rehydrate persisted key parks into keyStatsMap — a key parked
  // until midnight Pacific stays parked after a restart. Runs on every
  // loadSecrets (once per turn + the 401/auto-heal paths); it only applies
  // the persisted park/counters, never the transient per-minute window.
  // A failed rehydrate must never break key loading — memory starts empty.
  await rehydrateKeyStats(all).catch((e: unknown) => { console.error('[key-state] Failed to rehydrate key stats:', e); });
  return all;
}

/**
 * Rehydrate keyStatsMap entries from the unified persisted store
 * (server/agent/keyState.ts), keyed by key VALUE — so two KeyConfig ids
 * sharing one value (router pool id + secrets pool id) rehydrate to the
 * same park. Expired parks read as live (the store derives that); the
 * per-minute timestamps window is transient and is never overwritten.
 */
export async function rehydrateKeyStats(keys: KeyConfig[]): Promise<void> {
  // R4 MEMORY F-10: a key deleted from .secrets.json kept its stats
  // entry in keyStatsMap forever (rehydrate only upserted). Drop
  // entries whose key id is absent from the current key list.
  // R2-P2-S05-L3: stats are keyed by (owner, keyId) — the same pool
  // key id under two accounts is two records, mirroring the persisted
  // store's (owner, provider, fingerprint) namespacing.
  const liveIds = new Set(keys.map((k) => statsMapKey(k.id, k.googleSub)));
  // R2-P3-S05-L4: prune only namespaces this list actually represents.
  // loadSecrets loads env + ALL secrets entries + only the CALLER's
  // pool rows, so an absent owner-stamped record usually means "that
  // account's pool was not loaded here", not "key deleted" — pruning
  // it evicted another account's in-flight stats and revived its
  // disabled/parked pool key for selectBestKey. Shared-namespace
  // records prune as before (the secrets list is complete), and an
  // owner's records prune when that owner's pool rows are in the list
  // (their own load — a deleted pool key is then genuinely absent).
  const poolOwnersLoaded = new Set(
    keys.filter((k) => k.id.startsWith('pool-') && k.googleSub).map((k) => k.googleSub as string),
  );
  for (const mapKey of [...keyStatsMap.keys()]) {
    if (liveIds.has(mapKey)) continue;
    const owner = mapKey.slice(0, mapKey.indexOf('\u0000'));
    if (owner && !poolOwnersLoaded.has(owner)) continue;
    keyStatsMap.delete(mapKey);
  }
  const ownersToHydrate = new Set<string | undefined>([undefined]);
  for (const k of keys) {
    if (k.googleSub) ownersToHydrate.add(k.googleSub);
    const st = await getPersistedKeyState(k.provider, k.apiKey, k.googleSub ?? undefined).catch(() => null);
    if (!st) continue;
    const stats = getOrCreateStats(k.id, k.googleSub);
    stats.cooldownUntil = st.cooldownUntil;
    stats.totalRequests = Math.max(stats.totalRequests, st.totalRequests);
    stats.lastUsedAt = Math.max(stats.lastUsedAt, st.lastUsedAt);
    stats.limitKind = st.limitKind;
    stats.limitAt = st.lastUsedAt;
    stats.dailyResetAt = st.limitKind === 'rpd' ? st.cooldownUntil : 0;
    stats.disabled = st.status === 'disabled';
    stats.disabledReason = st.disabledReason;
    // Phase 3: pre-send daily budget — copy the persisted per-day count so
    // selectBestKey can skip an at-budget key without an async store read.
    // The persisted store is authoritative (it also sees router-path uses
    // for the same value); the in-memory count only wins when a persist
    // failed after the in-memory bump. A stale bucket reads as 0 uses.
    const today = pacificDayString(Date.now());
    const persistedToday = st.dayBucket === today ? st.usesToday : 0;
    const memToday = stats.dayBucket === today ? stats.usesToday : 0;
    stats.usesToday = Math.max(persistedToday, memToday);
    stats.dayBucket = today;
    // A disabled key shows its reason, not a stale error label.
    stats.lastError = (st.status === 'disabled'
      ? (st.disabledReason || 'Key disabled')
      : st.lastError)?.slice(0, KEY_STATS_LAST_ERROR_MAX_CHARS) ?? null;
  }
  // Phase 5: push a present project label into the persisted store (only
  // when a label exists — never delete on load), then rebuild the
  // per-project uses map from the store. The store is authoritative: it
  // also sees router-path uses for the same value, and keys from every
  // pool. A failed label/map sync must never break rehydration.
  for (const k of keys) {
    if (k.projectId) {
      await persistSetProjectId(k.provider, k.apiKey, k.projectId, k.googleSub ?? undefined).catch(() => {});
    }
    if (k.group) {
      const norm = normalizeKeyGroup(k.group);
      if (norm.ok && norm.group) {
        await persistSetKeyGroup(k.provider, k.apiKey, norm.group, k.googleSub ?? undefined).catch(() => {});
      }
    }
  }
  try {
    const today = pacificDayString(Date.now());
    projectUsesMap.clear();
    projectUsesDayBucket = today;
    sharedProviderUsesMap.clear();
    for (const st of await listKeyStates()) {
      if (st.dayBucket !== today) continue;
      if (st.ownerUid) ownersToHydrate.add(st.ownerUid);
      const rawUnit = projectUnitKey(st);
      const unit = st.ownerUid ? `${st.ownerUid}:${rawUnit}` : rawUnit;
      projectUsesMap.set(unit, (projectUsesMap.get(unit) ?? 0) + st.usesToday);
    }
    // A20 (M88): rebuild the shared-provider map from the persisted
    // provider day-counters (same store) — the in-memory map must see
    // router-path uses for the same provider, not just this pool's.
    for (const owner of ownersToHydrate) {
      for (const p of ['groq', 'openrouter'] as const) {
        sharedProviderUsesMap.set(
          sharedProviderUsesKey(p, owner),
          await getPersistedProviderUsesToday(p, owner).catch(() => 0),
        );
      }
    }
  } catch (e) {
    console.error('[key-state] Failed to rebuild project uses map:', e);
  }
}

// D5: atomic secrets write — tmp file + rename (jobs.ts saveJobs
// pattern), so a crash mid-write can never leave a half-written
// .secrets.json behind for the next load to discard.
async function writeSecretsAtomic(toSave: KeyConfig[]): Promise<void> {
  // C20-M12: atomicWriteFile (fsync file+dir, O_EXCL tmp, cleanup).
  await atomicWriteFile(SECRETS_FILE, JSON.stringify(toSave, null, 2), { mode: 0o600 });
}

// D5: saves are serialised through one in-process promise chain — two
// concurrent saveSecrets calls used to interleave their writes and the
// loser silently overwrote the winner's keys.
let saveSecretsQueue: Promise<void> = Promise.resolve();
/** B20-H6: shutdown flush for the secrets save queue. */
export async function flushSecretsWrites(): Promise<void> { await saveSecretsQueue.catch(() => undefined); }

// S18-H7 — merge, don't replace, on POST /api/secrets. The old route
// wrote exactly the posted list to .secrets.json, so one POST with []
// (or with only the caller's own keys) silently wiped every other
// pairing's secrets-panel keys. The merge keeps every key the caller
// does not own, deletes-via-omission only the caller's own keys, and
// stamps every upserted entry with the caller — so a key's owner is
// always known afterwards. Returns null when a posted entry tries to
// modify a key owned by another pairing (the route turns that into a
// 403). Env-seeded ids (env-*) are server-wide and read-only: posting
// them back is a no-op (saveSecrets drops them on write anyway).
export function mergeSecretsSave(
  current: KeyConfig[],
  posted: KeyConfig[],
  callerOwnerKey: string,
  callerGoogleSub?: string | null,
): KeyConfig[] | null {
  const isLegacy = callerOwnerKey === 'legacy';
  const isEnvId = isEnvSeededKeyId;
  // A key is the caller's own when it is stamped with their pairing, or
  // (for the legacy owner) when it predates stamps (addedBy null) or is
  // stamped 'legacy'. Anything else belongs to another pairing.
  // Google sign-in (2026-12-06): a key stamped with a Firebase uid
  // belongs to that account alone — a different uid (or a signed-out
  // caller) can never modify it, whatever the pairing stamp says.
  const isCallersOwn = (owner: string | null, googleSub?: string | null): boolean => {
    if (googleSub) return callerGoogleSub != null && googleSub === callerGoogleSub;
    if (owner === null || owner === 'legacy') return isOwnerPairing(callerOwnerKey); // B02-H1
    return owner === callerOwnerKey;
  };
  void isLegacy;
  for (const p of posted) {
    if (!p.id || isEnvId(p.id) || p.id.startsWith('pool-')) continue; // C02-H1
    const existing = current.find((k) => k.id === p.id);
    if (!existing) continue;
    if (!isCallersOwn(existing.addedBy ?? null, existing.googleSub ?? null)) return null;
  }
  const postedIds = new Set(posted.filter((p) => p.id).map((p) => p.id));
  const kept = current.filter((k) => {
    // Env-seeded keys are server-wide and read-only — no save ever
    // drops them (a legacy save used to drop them from the merged list
    // whenever they were absent from the posted ids).
    if (k.id.startsWith('pool-')) return false; // C02-H1: never persist pool copies
    if (isEnvId(k.id)) return true;
    // Keep every key the caller does not own — including, for the legacy
    // owner, other pairings' keys (the old replace-everything behaviour
    // let EITHER side's save wipe the other's keys).
    if (!isCallersOwn(k.addedBy ?? null, k.googleSub ?? null)) return true;
    return postedIds.has(k.id);
  });
  // Legacy user FreeLLMAPI rows kept from the current pool (another
  // pairing's, or the caller's own re-posted below) stay preserved
  // but never active — a sync must not resurrect one.
  for (const k of kept) deactivateLegacyUserFreeLlmApiKey(k);
  const out = [...kept];
  for (const p of posted) {
    // Audit F3: a posted env-seeded/synthetic entry is dropped, never
    // merged — the server's own copy (kept above) is the only one,
    // and a client copy must not replace it even in memory.
    if (p.id && (isEnvId(p.id) || p.id.startsWith('pool-'))) continue;
    const entry: KeyConfig = {
      ...p,
      addedBy: callerOwnerKey,
      // Google sign-in: a signed-in save stamps the caller's uid — and
      // claims an unstamped key this pairing owns (legacy claiming on
      // first sign-in: exactly this one account, never every account).
      ...(callerGoogleSub ? { googleSub: callerGoogleSub } : {}),
      id: p.id || `secrets-${p.provider}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      // Posted legacy FreeLLMAPI row: preserved, never active (the
      // env pseudo-key is dropped above, so any freellmapi entry
      // reaching here is a user row).
      ...(p.provider === 'freellmapi' ? { isActive: false } : {}),
    };
    const idx = out.findIndex((k) => k.id === entry.id);
    if (idx >= 0) out[idx] = { ...out[idx], ...entry };
    else out.push(entry);
  }
  return out;
}

// Save secrets to disk — a failed write MUST throw: the old code caught
// the error and only console.error'd it, so POST /api/secrets returned
// success while the keys were never persisted (silent data loss on the
// next restart). Callers (the /api/secrets route) surface the 500.
export async function saveSecrets(keys: KeyConfig[]): Promise<void> {
  // Never persist env-seeded keys (env vars own them) or pool- keys
  // (C02-H1: Firestore pool keys are AES-GCM at rest; a JSON copy
  // would void that). Persisted copies would leak key material.
  const toSave = keys.filter(k => !isEnvSeededKeyId(k.id) && !k.id.startsWith('pool-'));
  for (const k of toSave) {
    k.model = normalizeModelName(k.provider, k.model);
    // Never persist a legacy user FreeLLMAPI row as active.
    deactivateLegacyUserFreeLlmApiKey(k);
  }
  const task = saveSecretsQueue.then(() => writeSecretsAtomic(toSave));
  // The chain itself must never break on a failure — the caller still
  // sees the rejection via `task`, while the next save runs normally.
  // ERR-L4: log the failure anyway — a caller that ignores the
  // rejection used to lose the write with no trace at all.
  saveSecretsQueue = task.catch((e: unknown) => { console.error('[secrets] Failed to persist secrets:', e); });
  return task;
}

/** C02-M4: serialise whole load-merge-save under one mutex.
 * Mutator receives a freshly loaded list (inside the lock) and
 * returns the list to save, or null to save nothing. */
let secretsMutationQueue: Promise<unknown> = Promise.resolve();
export function mutateSecrets<T>(googleSub: string | null | undefined, mutator: (current: KeyConfig[]) => { save: KeyConfig[] | null; result: T }): Promise<T> {
  const run = async (): Promise<T> => {
    const current = await loadSecrets(googleSub ?? undefined);
    const { save, result } = mutator(current);
    if (save) {
      const stable = (list: KeyConfig[]): string => JSON.stringify([...list].sort((a, b) => (a.id < b.id ? -1 : 1)));
      if (stable(save) !== stable(current)) await saveSecrets(save);
    }
    return result;
  };
  const task = secretsMutationQueue.then(run, run);
  secretsMutationQueue = task.then(() => undefined, () => undefined);
  return task;
}
/** Targeted auto-heal mutation (C02-H1/M4): pool rows disable in
 * Firestore; JSON rows mutate under the secrets mutex. */
export async function updateSecretsKeyState(
  keyId: string,
  googleSub: string | null | undefined,
  mutate: (k: KeyConfig) => void,
): Promise<void> {
  if (keyId.startsWith('pool-')) {
    const rest = keyId.slice('pool-'.length);
    const dash = rest.indexOf('-');
    if (dash > 0 && googleSub) {
      const provider = rest.slice(0, dash) as UserKeyProvider;
      if (provider === 'gemini' || provider === 'groq' || provider === 'openrouter') {
        await setPoolKeyDisabled(googleSub, provider, rest.slice(dash + 1), true).catch(() => false);
      }
    }
    return;
  }
  await mutateSecrets(googleSub, (current) => {
    const existing = current.find((k) => k.id === keyId && !k.id.startsWith('pool-'));
    if (!existing) return { save: null, result: undefined };
    mutate(existing);
    return { save: current, result: undefined };
  });
}
// R2-P2-S05-L3: (owner, keyId) composite — see rehydrateKeyStats.
function statsMapKey(keyId: string, ownerUid?: string | null): string {
  return `${ownerUid ?? ''}\u0000${keyId}`;
}

// Clean old timestamps and return stats
function getOrCreateStats(keyId: string, ownerUid?: string | null): KeyRuntimeStats {
  const mapKey = statsMapKey(keyId, ownerUid);
  let stats = keyStatsMap.get(mapKey);
  if (!stats) {
    stats = {
      timestamps: [],
      cooldownUntil: 0,
      totalRequests: 0,
      lastError: null,
      lastUsedAt: 0,
      limitKind: null,
      limitAt: 0,
      dailyResetAt: 0,
      usesToday: 0,
      dayBucket: '',
      ...(ownerUid ? { ownerUid } : {}),
    };
    keyStatsMap.set(mapKey, stats);
  }
  const now = Date.now();
  stats.timestamps = stats.timestamps.filter(ts => now - ts < 60_000);
  return stats;
}

// Check real-time status of all keys
export function getKeyPoolStatus(keys: KeyConfig[]) {
  const now = Date.now();
  return keys.map(k => {
    const stats = getOrCreateStats(k.id, k.googleSub);
    const inCooldown = stats.cooldownUntil > now;
    const cooldownRemainingSec = inCooldown ? Math.ceil((stats.cooldownUntil - now) / 1000) : 0;
    const requestsThisMinute = stats.timestamps.length;

    let status: 'healthy' | 'cooldown' | 'error' = 'healthy';
    if (stats.disabled) status = 'error';
    else if (inCooldown) status = 'cooldown';
    else if (stats.lastError && requestsThisMinute === 0) status = 'error';

    // RPM vs RPD, in plain words — never a raw 429 in the UI.
    const limitKind = stats.limitKind || null;
    const retryInSec = limitKind === 'rpm' || limitKind === 'tpm' ? cooldownRemainingSec : 0;
    return {
      id: k.id,
      provider: k.provider,
      name: k.name,
      model: k.model,
      // Legacy user FreeLLMAPI rows report inactive even if a stale
      // caller still carries isActive:true — they are never live.
      isActive: k.isActive && !isLegacyUserFreeLlmApiKey(k),
      rpmLimit: k.rpmLimit,
      status,
      isPinned: k.id === getLastSuccessfulKeyId(k.googleSub ?? 'legacy'),
      cooldownUntil: stats.cooldownUntil,
      cooldownRemainingSec,
      requestsThisMinute,
      totalRequests: stats.totalRequests,
      lastError: stats.lastError,
      lastUsedAt: stats.lastUsedAt,
      limitKind,
      limitLabel: limitKind ? limitLabel(limitKind, limitKind === 'rpd' ? undefined : Math.max(1, retryInSec)) : null,
      dailyResetAt: limitKind === 'rpd' && stats.dailyResetAt ? stats.dailyResetAt : null,
      retryInSec,
      projectId: k.projectId ?? null,
      group: k.group ?? null,
    };
  });
}

// Select the optimal key from the pool:
// 1) Remembers and prioritizes the previously working sticky key first
// 2) Keeps rotating through EVERY active key in the pool until a working one is found
/**
 * Enforced fallback (2026-12-02 live failure): the parallel coders wrote
 * ZERO files and the main agent has not written any either. The generic
 * "continue working" nudge is not enough — the model must be told
 * exactly which files to write itself, with the coders' failure reasons.
 * Returns null when there is no total failure to nudge about.
 */
export function parallelBuildFailureNudge(execCtx: ToolExecutionContext, didMutateFiles: boolean): string | null {
  const f = execCtx.parallelBuildFailure;
  if (!f || didMutateFiles) return null;
  const reasons = f.parts.map((p) => `${p.title}: ${p.reason}`).join('; ');
  // Main-agent session paths (2026-12-02): the failed names are bare plan
  // paths (src/...) — telling the model to write those gets refused by the
  // S18 file guard for paired turns, exactly like the coders' writes were.
  // Name the session-prefixed paths instead (same rule as mergePart).
  const files = f.failedFiles.map((file) => sessionFileTarget(file, execCtx.sessionId));
  return `The parallel background coders wrote nothing (${reasons}). Write the files yourself NOW with write_to_file at these exact session paths — ${files.join(', ') || 'the planned files'}. Never write them as bare repo paths like src/... (the file guard refuses those writes). Do not narrate next steps and do not end the turn without writing these files. Then verify with compile_applet and lint_applet.`;
}

/**
 * Progress note for the omo_coordinate tool result after a parallel build
 * (2026-12-02, main-agent session paths): file lists use the
 * session-prefixed paths, so a "write them yourself" instruction never
 * hands the model a bare repo path the file guard refuses.
 */
export function parallelBuildProgressNote(
  pb: { writtenFiles: string[]; failedFiles: string[]; parts: Array<{ title: string; failureReason?: string }> },
  sessionId?: string | null,
): string {
  const written = pb.writtenFiles.map((f) => sessionFileTarget(f, sessionId));
  const failed = pb.failedFiles.map((f) => sessionFileTarget(f, sessionId));
  if (written.length) {
    return `Parallel background coders already wrote these files — do NOT rewrite them: ${written.join(', ')}. ${failed.length ? `Still to do — write them yourself at these exact session paths: ${failed.join(', ')}.` : 'Verify the build (compile_applet / lint_applet), fix any gaps, then summarise.'}`;
  }
  return `Parallel background coders could not write any files even after a retry (${pb.parts.map((p) => `${p.title}: ${p.failureReason || 'no usable output'}`).join('; ')}). You MUST write them yourself with write_to_file at these exact session paths (${failed.join(', ') || 'no output'}) — do NOT end the turn without writing these files. If a file cannot be written, say so in your reply.`;
}

/**
 * Enforced fallback, last resort: the turn is about to end with zero
 * files written and no error. Report the failure plainly WITH the
 * coder's raw output attached (truncated), so the next failure is
 * diagnosable from the chat UI instead of three red "wrote nothing"
 * boxes and silence.
 */
export function formatParallelBuildFailureError(failure: NonNullable<ToolExecutionContext['parallelBuildFailure']>): string {
  const preview = failure.parts.map((p) => p.rawPreview).find((s) => s && s.trim()) || '';
  return `\n\n[⚠️ Build failed: the background coders could not write any files (${failure.failedFiles.join(', ') || 'no output'}), and no files were written this turn. ${failure.parts.map((p) => `${p.title}: ${p.reason}`).join('; ')}.${preview ? ` First coder's raw output: ${preview.slice(0, 500)}` : ''} Please try the prompt again — or tell me and I will build it step by step.]`;
}

export function selectBestKey(
  keys: KeyConfig[],
  preferredProvider: string = 'all',
  excludeKeyIds: Set<string> = new Set(),
  clientStickyKeyId?: string | null,
  preferredFreeLaneId?: string | null,
  explicitFreeLaneConsent?: boolean,
): { key: KeyConfig | null; reason?: string } {
  const now = Date.now();

  // Active and not yet tried in this request. Phase 2: a key disabled in
  // the persisted store is never a candidate (rehydrated at loadSecrets).
  // Legacy user FreeLLMAPI rows are never candidates, even if a
  // caller hands one in still flagged active; only the env
  // pseudo-key (env-freellmapi) may be selected for that provider.
  let candidates = keys.filter(k => k.isActive && !isLegacyUserFreeLlmApiKey(k) && !excludeKeyIds.has(k.id) && !getOrCreateStats(k.id, k.googleSub).disabled);

  // Phase 3: pre-send daily budget — a key at/over its provider's daily
  // budget is unavailable until the Pacific day rolls over. The count is
  // the persisted store's usesToday (rehydrated at loadSecrets, bumped by
  // recordKeySuccess), so it survives restarts and sees uses from every
  // pool. Per-key rpmLimit (per-minute) is a different thing and is
  // checked separately below; the budget skip changes nothing else about
  // selection order.
  // Phase 5: Gemini's daily budget is per PROJECT, not per key — a key
  // whose project unit is at/over 500 is unavailable even when the key
  // alone is under it. The project map is rebuilt at every rehydrate and
  // bumped by recordKeySuccess. Groq/OpenRouter quotas are shared across
  // all keys, so their per-key check below is the enforcement.
  candidates = candidates.filter(k => {
    if (k.provider === 'gemini') {
      const budget = dailyBudgetFor('gemini');
      if (budget !== undefined) {
        return projectUsesTodayFor(projectUnitOf(k)) < budget;
      }
    }
    // A20 (M88): Groq / OpenRouter quotas are SHARED across all keys,
    // so a key whose own usesToday is 0 can still be at the provider's
    // daily budget — skip it (the shared counter is the enforcement).
    if (k.provider === 'groq' || k.provider === 'openrouter') {
      const budget = dailyBudgetFor(k.provider);
      if (budget !== undefined && sharedProviderUsesTodayFor(k.provider, k.googleSub) >= budget) return false;
    }
    const stats = getOrCreateStats(k.id, k.googleSub);
    return !isOverDailyBudget(k.provider, stats.usesToday, stats.dayBucket);
  });

  // Filter by provider preference if specified and available
  if (preferredProvider && preferredProvider !== 'all') {
    const filtered = candidates.filter(k => k.provider === preferredProvider);
    if (filtered.length > 0) candidates = filtered;
  }

  if (candidates.length === 0) {
    return { key: null, reason: 'No active keys remaining to try.' };
  }

  // Free-tier lanes: strict registry priority (clean-terms lanes
  // first, Kilo last), skipping lanes whose circuit breaker is
  // open (a 429/401 on one lane must fail over to the next lane,
  // not retry the same lane's next model). Sticky/load ordering
  // must not reorder lanes. Owner pools never reach this branch:
  // free entries exist only in a keyless visitor's pool.
  if (candidates.every(k => isFreeTierKeyId(k.id))) {
    const usable = candidates.filter(k => {
      const lane = freeProviderForKeyId(k.id);
      // C03-M10: lane concurrency shared with the chat walker.
      return lane !== undefined && !isFreeProviderCircuitOpen(lane, process.env, now) && freeLaneSlotAvailable(lane.id);
    });
    if (usable.length === 0) {
      return { key: null, reason: 'All free lanes are temporarily unavailable.' };
    }
    // Preferred lane pin: clean pin (or explicit owner pin of a
    // train/caution lane) leads; a visitor train/caution pin only
    // leads the tail behind clean lanes. Fallback = registry order.
    const pinned = normalizePreferredFreeLaneId(preferredFreeLaneId);
    const pinnedLane = pinned ? freeProviderById(pinned) : undefined;
    const pinRank = (k: KeyConfig): number => {
      if (!pinned || !pinnedLane) return 0;
      const lane = freeProviderForKeyId(k.id);
      if (!lane) return 0;
      const isPinned = lane.id === pinned;
      if (explicitFreeLaneConsent || !isFreeTrainOrCautionLane(pinnedLane)) {
        return isPinned ? 0 : 1;
      }
      if (!isFreeTrainOrCautionLane(lane)) return 0;
      return isPinned ? 1 : 2;
    };
    usable.sort((a, b) => pinRank(a) - pinRank(b)
      || freeProviderKeyPriority(a.id) - freeProviderKeyPriority(b.id));
    return { key: usable[0] };
  }

  // Prefer keys not currently in cooldown; if all remaining keys are in a soft cooldown (not 401-disabled), still allow testing them!
  // R1 F-15: the old final fallback returned the UNFILTERED candidates
  // pool, so when every candidate carried an 'Invalid API key' error
  // the "never retry a dead key" guarantee was defeated — a 401 key was
  // reselected whenever all keys had that error. The fallback is now
  // the non-permanent-error set, and an empty set means no key at all.
  const readyKeys = candidates.filter(k => {
    const stats = getOrCreateStats(k.id, k.googleSub);
    return stats.cooldownUntil <= now;
  });

  const nonPermanentErrorKeys = candidates.filter(k => {
    const stats = getOrCreateStats(k.id, k.googleSub);
    return !stats.lastError?.includes('Invalid API key');
  });

  const effectiveReady = readyKeys.length > 0
    ? readyKeys
    : nonPermanentErrorKeys;
  if (effectiveReady.length === 0) {
    return { key: null, reason: 'All remaining keys previously reported an invalid API key — none will be retried.' };
  }

  // Filter out keys that have reached their RPM quota if others have spare RPM
  const underRpmKeys = effectiveReady.filter(k => {
    const stats = getOrCreateStats(k.id, k.googleSub);
    return stats.timestamps.length < (k.rpmLimit || 15);
  });

  const pool = underRpmKeys.length > 0 ? underRpmKeys : effectiveReady;

  // 1. Prioritize user-configured keys ahead of fallback studio_primary_key
  const customKeysPool = pool.filter(k => k.id !== 'studio_primary_key');
  const prioritizedPool = customKeysPool.length > 0 ? customKeysPool : pool;

  // 2. Sticky Key: Always try the remembered working key FIRST (unless already failed/excluded in this request)
  const stickyId = clientStickyKeyId || null;
  if (stickyId && !excludeKeyIds.has(stickyId)) {
    const preferredKey = prioritizedPool.find(k => k.id === stickyId);
    if (preferredKey) {
      return { key: preferredKey, reason: 'পূর্বের সচল কী অগ্রাধিকার পেয়েছে (Remembered Working Key)' };
    }
  }

  // 3. Otherwise pick the key with lowest RPM load (and earliest cooldown expiry if retrying)
  prioritizedPool.sort((a, b) => {
    const statsA = getOrCreateStats(a.id, a.googleSub);
    const statsB = getOrCreateStats(b.id, b.googleSub);
    if (statsA.cooldownUntil !== statsB.cooldownUntil) {
      return statsA.cooldownUntil - statsB.cooldownUntil;
    }
    return statsA.timestamps.length - statsB.timestamps.length;
  });

  return { key: prioritizedPool[0] };
}


// R2-P2-S05-M2: per-request reservation accounting for a key attempt.
// The attempt's first reserve (SEC-M1) covers the first agent round;
// every further paced round reserves its own daily use BEFORE sending
// (paceAndTrackKeyRound), and planner sub-calls reserve via
// reserveKeyExtraSend. Settlement refunds only the units that never
// delivered — a failure after successful rounds no longer refunds the
// whole attempt to 0, and a 16-round build counts 16 uses, not 1.
// Keyed by the KeyConfig object: concurrent turns hold distinct
// objects (loadSecrets per turn), so attempts never share a ledger.
interface KeyAttemptAccounting {
  reserved: number;
  pacedRounds: number;
  deliveredRounds: number;
  deliveredExtra: number;
}
const keyAttemptAccounting = new WeakMap<KeyConfig, KeyAttemptAccounting>();

/** Start accounting for an attempt whose first daily use is already
 * reserved (the SEC-M1 attempt reserve). */
export function beginKeyAttemptAccounting(key: KeyConfig): void {
  keyAttemptAccounting.set(key, { reserved: 1, pacedRounds: 0, deliveredRounds: 0, deliveredExtra: 0 });
}

/** Mark one paced agent round as delivered (provider reply received). */
export function noteKeyRoundDelivered(key: KeyConfig | undefined): void {
  if (!key) return;
  const acct = keyAttemptAccounting.get(key);
  if (acct) acct.deliveredRounds += 1;
}

/** Reserve one daily use for a planner sub-call on this key. True when
 * the send may proceed (including when no attempt accounting is active
 * — direct loop callers keep their old behaviour). */
export async function reserveKeyExtraSend(key: KeyConfig): Promise<boolean> {
  const acct = keyAttemptAccounting.get(key);
  if (!acct) return true;
  // FreeAI free tier: caps module is the budget; the synthetic token
  // must never enter persisted key-state (a persisted 401-disable
  // would kill the tier until manual re-enable, and the fingerprint
  // entry would outlive the turn). Ledger counts stay in-memory.
  if (isFreeTierKeyId(key.id)) { acct.reserved += 1; return true; }
  const ok = await persistReserveDailyUse(key.provider, key.apiKey, key.googleSub ?? undefined).catch(() => false);
  if (ok) acct.reserved += 1;
  return ok;
}

/** Settle a planner sub-call reserved via reserveKeyExtraSend. */
export async function settleKeyExtraSend(key: KeyConfig, delivered: boolean): Promise<void> {
  const acct = keyAttemptAccounting.get(key);
  if (!acct) return;
  if (delivered) {
    acct.deliveredExtra += 1;
  } else {
    acct.reserved -= 1;
    if (!isFreeTierKeyId(key.id)) {
      await persistRefundDailyUse(key.provider, key.apiKey, key.googleSub ?? undefined).catch(() => undefined);
    }
  }
}

/** R2-P3-S05-L1: reserve one daily use for a REVIEWER sub-call on the
 * attempt key. The conditional reviewer pass is an extra provider
 * request on the same key/endpoint; unreserved, it sent past the
 * daily-budget gate and never appeared in usesToday/shared counters.
 * With attempt accounting active it rides the attempt ledger
 * (reserveKeyExtraSend/settleKeyExtraSend, so settleKeyAttemptAccounting
 * counts a delivered review and refunds an undelivered one); a direct
 * loop caller with a tracked key but no attempt ledger gets a
 * standalone reserve/refund. No tracked key = no identity to reserve
 * against (unit callers) and the send proceeds uncounted, as before.
 * `ok: false` means the budget gate refused — the caller skips the
 * review (it is already fail-soft) instead of sending past the cap. */
export async function reserveReviewerSend(
  key: KeyConfig | undefined,
): Promise<{ ok: boolean; settle: (delivered: boolean) => Promise<void> }> {
  if (!key) return { ok: true, settle: async () => {} };
  // FreeAI free tier: reviewer rides the same synthetic entry; caps
  // already admitted the turn, no persisted reserve (see above).
  if (isFreeTierKeyId(key.id)) return { ok: true, settle: async () => {} };
  if (keyAttemptAccounting.has(key)) {
    const ok = await reserveKeyExtraSend(key);
    return { ok, settle: async (delivered) => { if (ok) await settleKeyExtraSend(key, delivered); } };
  }
  const ok = await persistReserveDailyUse(key.provider, key.apiKey, key.googleSub ?? undefined).catch(() => false);
  return {
    ok,
    settle: async (delivered) => {
      if (!ok) return;
      if (!delivered) {
        await persistRefundDailyUse(key.provider, key.apiKey, key.googleSub ?? undefined).catch(() => undefined);
        return;
      }
      const stats = getOrCreateStats(key.id, key.googleSub);
      const now = Date.now();
      rollStatsDayBucket(stats, now);
      stats.usesToday += 1;
      stats.totalRequests += 1;
      stats.lastUsedAt = now;
      await noteKeyUsesInMemoryMaps(key.provider, key.apiKey, key.googleSub, 1);
    },
  };
}

/** Bump the in-memory mirrors (project/shared maps) by `count` uses. */
async function noteKeyUsesInMemoryMaps(provider: string, apiKey: string, ownerUid: string | null | undefined, count: number): Promise<void> {
  if (count <= 0) return;
  const pid = await getPersistedProjectId(provider, apiKey, ownerUid ?? undefined).catch(() => undefined);
  const rawUnit = pid ? `project:${pid}` : `key:${keyFingerprint(apiKey)}`;
  const unit = ownerUid ? `${ownerUid}:${rawUnit}` : rawUnit;
  rollProjectUsesIfNeeded(Date.now());
  projectUsesMap.set(unit, (projectUsesMap.get(unit) ?? 0) + count);
  if (provider === 'groq' || provider === 'openrouter') {
    const spKey = sharedProviderUsesKey(provider, ownerUid);
    sharedProviderUsesMap.set(spKey, (sharedProviderUsesMap.get(spKey) ?? 0) + count);
  }
}

/** Settle an attempt: refund reserved units that never delivered and
 * return the delivered-use count. On failure the in-memory mirrors
 * are bumped by the delivered count here; on success the caller bumps
 * them via recordKeySuccess({ count }) so the success bookkeeping
 * (sticky/cooldown clear) runs exactly once. */
export async function settleKeyAttemptAccounting(key: KeyConfig, succeeded: boolean): Promise<number> {
  const acct = keyAttemptAccounting.get(key);
  if (!acct) return succeeded ? 1 : 0;
  keyAttemptAccounting.delete(key);
  let delivered = acct.deliveredRounds + acct.deliveredExtra;
  if (succeeded && delivered === 0) delivered = 1;
  const excess = acct.reserved - delivered;
  const freeKey = isFreeTierKeyId(key.id);
  for (let i = 0; i < excess; i++) {
    if (!freeKey) await persistRefundDailyUse(key.provider, key.apiKey, key.googleSub ?? undefined).catch(() => undefined);
  }
  if (!succeeded && delivered > 0) {
    const stats = getOrCreateStats(key.id, key.googleSub);
    const now = Date.now();
    stats.totalRequests += delivered;
    rollStatsDayBucket(stats, now);
    stats.usesToday += delivered;
    stats.lastUsedAt = now;
    if (!freeKey) {
      await persistDeliveredUses(key.provider, key.apiKey, delivered, key.googleSub ?? undefined).catch(() => undefined);
      await noteKeyUsesInMemoryMaps(key.provider, key.apiKey, key.googleSub, delivered);
    }
  }
  return delivered;
}

// Smart RPM pacing to protect free models from exhausting per-minute rate limits during multi-step tool loops
export async function paceAndTrackKeyRound(
  trackedKey: KeyConfig | undefined,
  round: number,
  sendEvent?: SseSendEvent
): Promise<void> {
  if (!trackedKey) return;
  const stats = getOrCreateStats(trackedKey.id, trackedKey.googleSub);
  const now = Date.now();
  const rpmLimit = Math.max(3, trackedKey.rpmLimit || 15);

  // If near per-minute limit, pause smoothly until the oldest request in the 60s window expires (max 6s wait)
  if (stats.timestamps.length >= rpmLimit - 1 && stats.timestamps.length > 0) {
    const oldest = stats.timestamps[0];
    const waitMs = Math.min(6000, Math.max(1200, 60_500 - (now - oldest)));
    if (sendEvent) {
      sendEvent({
        type: 'action',
        action: `⏱️ ${trackedKey.name}-এর ফ্রি RPM লিমিট (${String(stats.timestamps.length)}/${String(rpmLimit)}) বাঁচাতে ${(waitMs / 1000).toFixed(1)}s স্মার্ট পেসিং...`
      });
    }
    await new Promise(resolve => setTimeout(resolve, waitMs));
  } else if (round > 0 && trackedKey.id !== 'studio_primary_key') {
    // Only add brief anti-burst spacing when the key has already used >= 75% of its per-minute quota.
    // Low/normal load rounds proceed immediately without artificial sleep.
    const highLoadThreshold = Math.max(4, Math.floor(rpmLimit * 0.75));
    if (stats.timestamps.length >= highLoadThreshold) {
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  // R2-P2-S05-M2: reserve this round's daily use before sending (the
  // attempt's initial reserve covers the first paced round). Budget
  // exhaustion mid-loop fails the attempt so it rotates to the next
  // key instead of sending past the cap.
  const acct = keyAttemptAccounting.get(trackedKey);
  if (acct) {
    acct.pacedRounds += 1;
    if (acct.pacedRounds > 1 && !isFreeTierKeyId(trackedKey.id)) {
      const ok = await persistReserveDailyUse(trackedKey.provider, trackedKey.apiKey, trackedKey.googleSub ?? undefined).catch(() => false);
      if (!ok) {
        const err = new Error(`Daily budget reached for ${trackedKey.provider} — resets midnight Pacific.`) as Error & { status?: number };
        err.status = 429;
        throw err;
      }
      acct.reserved += 1;
    }
  }

  if (isFreeTierKeyId(trackedKey.id)) {
    const laneId = freeProviderIdForKeyId(trackedKey.id);
    if (laneId) noteFreeProviderAttempt(laneId);
  }
  const freshStats = getOrCreateStats(trackedKey.id, trackedKey.googleSub);
  freshStats.timestamps.push(Date.now());
  freshStats.lastUsedAt = Date.now();
}

// Phase 3: roll the in-memory per-day counter when the Pacific day
// changes, so a success after midnight starts the new day at 0 instead of
// carrying yesterday's count forward.
function rollStatsDayBucket(stats: KeyRuntimeStats, now: number): void {
  const today = pacificDayString(now);
  if (stats.dayBucket !== today) {
    stats.dayBucket = today;
    stats.usesToday = 0;
  }
}

// Record successful request on key and remember it persistently.
// L10: do NOT push a second RPM timestamp here — paceAndTrackKeyRound
// already pushed one for this round, and a second push made the key look
// twice as loaded as it really was (RPM pacing throttled it early).
// Phase 2: async + persisted through the unified key-state store (the
// provider + key value identify the entry, so the same value under another
// pool id shares the state). In-memory behaviour is unchanged — the store
// is the one that clears limitKind on success (rehydrated next turn).
export async function recordKeySuccess(keyId: string, provider?: ApiProviderId, apiKey?: string, opts: { alreadyReserved?: boolean; skipSticky?: boolean; count?: number } = {}, ownerUid?: string | null): Promise<void> {
  // SEC-M1: skipSticky lets the studio fallback record its use without
  // overwriting the sticky key id (it persists "studio_primary", a
  // legacy value that never matches a pool id).
  // FreeAI free tier: never overwrite the owner's sticky key, never
  // persist the synthetic token's state (in-memory stats only).
  const freeKey = isFreeTierKeyId(keyId);
  if (!opts.skipSticky && !freeKey) persistStickyKeyId(keyId, ownerUid ?? 'legacy');
  const stats = getOrCreateStats(keyId, ownerUid);
  const effectiveOwner = ownerUid !== undefined ? ownerUid : stats.ownerUid;
  const now = Date.now();
  // R2-P2-S05-M2: a multi-round attempt records every delivered round.
  const count = Math.max(1, Math.floor(opts.count ?? 1));
  stats.totalRequests += count;
  // Phase 3: the in-memory daily count moves with the persisted one, so
  // selectBestKey sees this turn's successes without waiting for the next
  // turn's rehydrate.
  rollStatsDayBucket(stats, now);
  stats.usesToday += count;
  stats.lastUsedAt = now;
  stats.cooldownUntil = 0;
  stats.lastError = null;
  if (provider && apiKey && !freeKey) {
    // SEC-M1: when the use was already reserved (reserveDailyUse before
    // the send), the persisted counter must not count it twice — the
    // in-memory bump above is independent of the persisted counter and
    // always applies.
    // Persisted: alreadyReserved units are already in the budget
    // counters via their reserves; count carries totalRequests.
    await persistKeySuccess(provider, apiKey, { alreadyReserved: opts.alreadyReserved, count }, effectiveOwner ?? undefined).catch((e: unknown) => { console.error('[key-state] Failed to persist key success:', e); });
    // Phase 5 + A20 (M88): bump the project/shared in-memory mirrors
    // by every delivered use, so selectBestKey sees this turn's
    // successes without waiting for the next turn's rehydrate.
    await noteKeyUsesInMemoryMaps(provider, apiKey, effectiveOwner, count);
  }
}

// Record error / cooldown on key. Phase 2: async + persisted through the
// unified store. `status` is the HTTP status when the caller knows it —
// Phase 4B: a 401 (or ACCOUNT_STATE_INVALID / API_KEY_INVALID) DISABLES
// the key in the persisted store (plain-words reason, invalid key)
// instead of a temporary park, so selectBestKey keeps skipping it across
// restarts; the way back is a successful testApiKey, which re-enables.
// Anything else persists as a plain durationSec cooldown.
export async function recordKeyCooldown(keyId: string, durationSec: number = 60, errorMsg?: string, provider?: ApiProviderId, apiKey?: string, status?: number, ownerUid?: string | null): Promise<void> {
  const stats = getOrCreateStats(keyId, ownerUid);
  const effectiveOwner = ownerUid !== undefined ? ownerUid : stats.ownerUid;
  const isInvalidKey = isPermanentInvalidKeyError(status, errorMsg);
  stats.cooldownUntil = Date.now() + durationSec * 1000;
  // R4 M1: the in-memory copy is surfaced by getKeyPoolStatus, so a
  // provider-echoed key must be scrubbed here too — not only in the
  // persisted store (persistKeyCooldown below).
  stats.lastError = (isInvalidKey
    ? INVALID_KEY_MESSAGE
    : (errorMsg ? scrubKeyMaterial(errorMsg) : 'Rate limit or failure')).slice(0, KEY_STATS_LAST_ERROR_MAX_CHARS);
  if (isFreeTierKeyId(keyId)) {
    // Free tier: in-memory cooldown only — never a persisted
    // disable. Legacy FreeAI entries park for the process lifetime
    // on 401 (R04 §7); registry lanes are owned by the per-lane
    // circuit breaker (freeProviders.ts), which recovers when the
    // lane's env value rotates, so their stats must not disable.
    if (status === 401 && isFreeAiKeyId(keyId)) {
      stats.disabled = true;
      stats.disabledReason = INVALID_KEY_MESSAGE;
    }
    return;
  }
  if (provider && apiKey) {
    if (isInvalidKey) {
      // Phase 4B: a dead key is not a temporary park. Disable it in
      // the persisted store (survives restarts; rehydrated as disabled by
      // loadSecrets) and flag it in-memory too, so the rest of this turn
      // already skips it. The in-memory cooldownUntil above still applies
      // this turn; the persisted disable is what lasts.
      stats.disabled = true;
      stats.disabledReason = INVALID_KEY_MESSAGE;
      await persistDisableKey(provider, apiKey, INVALID_KEY_MESSAGE, effectiveOwner ?? undefined).catch((e: unknown) => { console.error('[key-state] Failed to persist key disable:', e); });
    } else {
      await persistKeyCooldown(provider, apiKey, durationSec, errorMsg, effectiveOwner ?? undefined).catch((e: unknown) => { console.error('[key-state] Failed to persist key cooldown:', e); });
    }
  }
}

/**
 * Record a 429 / quota hit on a key, distinguishing the budget it hit.
 * RPM/TPM: per-minute budget, rolling reset — short cooldown (~65s or the
 * Retry-After value); the request rotates to the next key immediately.
 * RPD: daily wall — cooldown until midnight Pacific; the key is out for the
 * day. The stored lastError is a human label, never a raw 429.
 * Phase 2: async + persisted through the unified store, with the already
 * classified kind passed through (no re-classification from the message).
 */
export async function recordKeyRateLimit(keyId: string, kind: RateLimitKind, retryAfterSec?: number | null, errorMsg?: string, provider?: ApiProviderId, apiKey?: string, ownerUid?: string | null): Promise<void> {
  const stats = getOrCreateStats(keyId, ownerUid);
  const effectiveOwner = ownerUid !== undefined ? ownerUid : stats.ownerUid;
  const now = Date.now();
  stats.limitKind = kind;
  stats.limitAt = now;
  if (kind === 'rpd') {
    const resetAt = nextMidnightPacificMs(now);
    stats.dailyResetAt = resetAt;
    stats.cooldownUntil = resetAt;
    stats.lastError = 'daily limit — resets midnight Pacific';
  } else {
    const waitSec = Math.max(65, retryAfterSec ?? 65);
    stats.dailyResetAt = 0;
    stats.cooldownUntil = now + waitSec * 1000;
    stats.lastError = limitLabel(kind, waitSec);
  }
  if (provider && apiKey && !isFreeTierKeyId(keyId)) {
    await persistKeyFailure(provider, apiKey, { status: 429, retryAfter: retryAfterSec ?? null, message: errorMsg ?? null, kind }, effectiveOwner ?? undefined).catch((e: unknown) => { console.error('[key-state] Failed to persist key rate limit:', e); });
  }
}

// A20-M87: provider error text is NEVER forwarded verbatim from
// testApiKey — it can contain key material, account ids or internal
// detail (the verify-on-save path already honours this with a generic
// message; the test-key path did not). Map raw errors to the same
// plain-words message as verify-on-save, keeping only the failure
// class (invalid key / rate-limited / unreachable) and the HTTP
// status — never the provider's body.
const TEST_KEY_GENERIC_MESSAGE = 'Could not verify this key — check the key and try again.';
export function sanitizeTestKeyError(raw: string, provider: string, status?: number, literalKey?: string): string {
  const msg = (raw || '').trim();
  if (!msg) return TEST_KEY_GENERIC_MESSAGE;
  // Key-like material must never round-trip, even inside a provider error.
  // R3 M2: share the single KEY_MATERIAL_RE above (fresh RegExp — the
  // shared one is global, so .test() on it would be stateful) so the
  // test-key path cannot drift from the system-log scrubber again.
  if ((literalKey && literalKey.length >= 4 && msg.includes(literalKey)) || new RegExp(KEY_MATERIAL_RE.source, 'i').test(msg)) {
    return TEST_KEY_GENERIC_MESSAGE;
  }
  if (isPermanentInvalidKeyError(status, msg) || /invalid (api )?key|incorrect api key|authentication failed|unauthorized/i.test(msg)) {
    return 'The key was not accepted — check the key and try again.';
  }
  if (/\b429\b|rate limit|quota|RESOURCE_EXHAUSTED/i.test(msg)) {
    return 'The provider rate-limited the test — try again shortly.';
  }
  if (/network|timeout|ECONN|ENOTFOUND|fetch failed/i.test(msg)) {
    return 'Could not reach the provider — check the network and try again.';
  }
  if (status) return `${provider} returned status ${String(status)} — the key was not accepted.`;
  return TEST_KEY_GENERIC_MESSAGE;
}

// Test an API key connectivity
export async function testApiKey(
  provider: string,
  apiKey: string,
  model?: string,
  baseUrl?: string,
  opts?: { draft?: boolean; googleSub?: string | null }
): Promise<{ success: boolean; latencyMs: number; message?: string }> {
  const start = Date.now();
  // Phase 4B: a successful test is the way back for a key disabled by a
  // (possibly transient) 401 — re-enable it in the persisted store, but
  // ONLY when it was disabled and not a read-only draft check.
  const maybeReenable = (testedKey: string) => {
    if (opts?.draft) return Promise.resolve();
    return persistReenableIfDisabled(provider, testedKey, opts?.googleSub ?? undefined).catch((e: unknown) => {
      console.error('[key-state] Failed to re-enable key after successful test:', e);
    });
  };
  try {
    if (provider === 'gemini') {
      const cleanKey = apiKey.trim().replace(/^["']|["']$/g, '');
      // M6 (R1): a paid/retired stored model must never be attempted —
      // gate through gateGeminiPrimary; a gated-out id falls back to the
      // safe free default instead of failing the test.
      const targetModel = gateGeminiPrimary(normalizeModelName('gemini', model)) ?? 'gemini-3.5-flash-lite';
      try {
        const client = new GoogleGenAI({
          apiKey: cleanKey,
          httpOptions: {
            headers: {
              'User-Agent': 'aistudio-build'
            },
            // R-MED-2: a hung Gemini call used to block the test forever —
            // cap it at 30 s (the SDK aborts the request on timeout).
            timeout: 30000,
          }
        });
        const res = await client.models.generateContent({
          model: targetModel,
          contents: 'Hi. Reply with only one word: OK'
        });
        const latencyMs = Date.now() - start;
        const text = res.text || '';
        await maybeReenable(cleanKey);
        return { success: true, latencyMs, message: `Connected (${targetModel}) in ${String(latencyMs)}ms: ${text.trim().slice(0, 20)}` };
      } catch (geminiErr: unknown) {
        const rawMsg = errMsgText(geminiErr);
        // If AQ. key is a Vertex AI Express Mode key, also try vertexai: true before failing
        if (cleanKey.startsWith('AQ.') && /ACCESS_TOKEN_TYPE_UNSUPPORTED|API key not valid/i.test(rawMsg)) {
          try {
            const vertexClient = new GoogleGenAI({
              vertexai: true,
              apiKey: cleanKey,
              httpOptions: { headers: { 'User-Agent': 'aistudio-build' }, timeout: 30000 }
            });
            const vRes = await vertexClient.models.generateContent({
              model: targetModel,
              contents: 'Hi. Reply with only one word: OK'
            });
            const latencyMs = Date.now() - start;
            await maybeReenable(cleanKey);
            return { success: true, latencyMs, message: `Connected via Vertex Express (${targetModel}) in ${String(latencyMs)}ms: ${(vRes.text || '').trim().slice(0, 20)}` };
          } catch {
            // Fall through to helpful AQ. error diagnosis below
          }
        }
        const latencyMs = Date.now() - start;
        if (/ACCESS_TOKEN_TYPE_UNSUPPORTED/i.test(rawMsg)) {
          return {
            success: false,
            latencyMs,
            message: `Google সার্ভার এই AQ. কী-টি গ্রহণ করেনি (401 ACCESS_TOKEN_TYPE_UNSUPPORTED)। কারণ: (১) Google Cloud Console > Credentials-এ "API restrictions"-এ ভুল করে "Gemini API" দেওয়া থাকলে পরিবর্তন করে "Generative Language API" করুন অথবা "Don't restrict key" রাখুন; অথবা (২) কী-টি বাতিল/সীমাবদ্ধ হলে aistudio.google.com থেকে নতুন প্রজেক্টে নতুন কী তৈরি করুন।`
          };
        }
        // A20-M87: never forward the raw provider error.
        return { success: false, latencyMs, message: sanitizeTestKeyError(rawMsg, provider, undefined, apiKey) };
      }
    }

    if (['openrouter', 'groq', 'cerebras', 'mistral', 'grok', 'custom', 'freellmapi'].includes(provider)) {
      const targetModel = normalizeModelName(provider, model);
      const endpoint = getOpenAICompatibleEndpoint(provider, baseUrl);
      const extraHeaders: Record<string, string> = provider === 'openrouter'
        ? { 'HTTP-Referer': 'https://nexus-ai.local', 'X-Title': 'Nexus AI' }
        : {};
      const res = await providerEndpointFetch(provider, endpoint, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          ...extraHeaders,
        },
        body: JSON.stringify({
          model: targetModel,
          messages: [{ role: 'user', content: 'Reply with one word: OK' }],
          max_tokens: 10,
        }),
        // R-MED-2: a hung provider call used to block the test forever.
        signal: AbortSignal.timeout(30000),
      }, baseUrl);
      const latencyMs = Date.now() - start;
      if (!res.ok) {
        const errorData: unknown = await res.json().catch(() => ({}));
        const errObj = isRecord(errorData) && isRecord(errorData.error) ? errorData.error : undefined;
        const rawMsg = (errObj ? strField(errObj, 'message') : undefined) || `${provider} returned status ${String(res.status)}`;
        if (provider === 'openrouter' && rawMsg.includes('User not found')) {
          return {
            success: false,
            latencyMs,
            message: "User not found: এই OpenRouter কী-টি অকার্যকর বা মেয়াদোত্তীর্ণ।"
          };
        }
        return { success: false, latencyMs, message: sanitizeTestKeyError(rawMsg, provider, res.status, apiKey) };
      }
      await maybeReenable(apiKey);
      return { success: true, latencyMs, message: `Connected to ${provider.toUpperCase()} (${targetModel}) in ${String(latencyMs)}ms.` };
    }

    return { success: false, latencyMs: 0, message: `Unknown provider: ${provider}` };
  } catch (err: unknown) {
    return { success: false, latencyMs: Date.now() - start, message: sanitizeTestKeyError(errMsgText(err, 'Connection failed'), provider, undefined, apiKey) };
  }
}

// Re-export website, PWA deployer, and chat history sanitizer
export { autoDeployWebsiteFromText, prepareGeminiHistoryAndLastMessage } from "./websiteDeployer.ts";

export type ActionStepKind = 'thought' | 'command' | 'read' | 'edit' | 'build' | 'qc' | 'restart' | 'respond' | 'agent';

export function emitActionStep(
  sendEvent: SseSendEvent,
  kind: ActionStepKind,
  label: string,
  detail?: string,
  options?: {
    id?: string;
    status?: 'running' | 'done' | 'error';
    toolName?: string;
    filePath?: string;
    durationSec?: number;
    isError?: boolean;
    output?: string;
  }
): string {
  const stepId = options?.id || `step_${String(Date.now())}_${Math.random().toString(36).slice(2, 6)}`;
  sendEvent({
    type: "action_step",
    step: {
      id: stepId,
      kind,
      label,
      detail,
      ...(options?.output ? { output: options.output } : {}),
      status: options?.status || 'done',
      toolName: options?.toolName,
      filePath: options?.filePath,
      durationSec: options?.durationSec,
      isError: options?.isError,
      timestamp: Date.now()
    }
  });
  return stepId;
}

function formatStepInputSummary(toolName: string, args: Record<string, unknown>, baseDetail: string): string {
  const safeParts: string[] = [];
  if (baseDetail) safeParts.push(baseDetail);
  if (toolName === 'write_to_file' || toolName === 'fileWrite') {
    const code = args.CodeContent !== undefined ? args.CodeContent : args.content;
    if (typeof code === 'string') {
      const lines = code.split('\n').length;
      safeParts.push(`${String(lines)} lines · ${String(code.length)} chars`);
    }
    const desc = strField(args, 'Description');
    if (desc) safeParts.push(`purpose: ${desc}`);
  } else if (toolName === 'replace_file_content' || toolName === 'fileEdit') {
    const startLine = numField(args, 'StartLine');
    const endLine = numField(args, 'EndLine');
    if (startLine !== undefined && endLine !== undefined) {
      safeParts.push(`lines ${String(startLine)}–${String(endLine)}`);
    }
    const instruction = strField(args, 'Instruction') || strField(args, 'Description');
    if (instruction) safeParts.push(`instruction: ${instruction}`);
  } else if (toolName === 'multi_replace_file_content' && Array.isArray(args.ReplacementChunks)) {
    safeParts.push(`${String(args.ReplacementChunks.length)} edit chunks`);
    const instruction = strField(args, 'Instruction') || strField(args, 'Description');
    if (instruction) safeParts.push(`instruction: ${instruction}`);
  } else if ((toolName === 'view_file' || toolName === 'fileRead') && (numField(args, 'StartLine') !== undefined || numField(args, 'EndLine') !== undefined)) {
    const s = numField(args, 'StartLine') ?? 1;
    const e = numField(args, 'EndLine');
    safeParts.push(e !== undefined ? `lines ${String(s)}–${String(e)}` : `from line ${String(s)}`);
  } else if (toolName === 'read_multiple_files') {
    const paths = strArrField(args, 'FilePaths');
    if (paths && paths.length) safeParts.push(`${String(paths.length)} files: ${paths.slice(0, 5).join(', ')}${paths.length > 5 ? '…' : ''}`);
  } else if (toolName === 'grep_search' || toolName === 'ast_grep_search') {
    const pat = strField(args, 'Pattern') || strField(args, 'pattern');
    const p = strField(args, 'SearchPath') || strField(args, 'path');
    if (pat && !baseDetail.includes(pat)) safeParts.push(`pattern: "${pat}"`);
    if (p && !baseDetail.includes(p)) safeParts.push(`in: ${p}`);
  } else if (toolName === 'find_by_name') {
    const pat = strField(args, 'Pattern') || strField(args, 'pattern');
    const dir = strField(args, 'SearchDirectory') || strField(args, 'directory') || strField(args, 'dir');
    if (pat && !baseDetail.includes(pat)) safeParts.push(`pattern: "${pat}"`);
    if (dir && !baseDetail.includes(dir)) safeParts.push(`in: ${dir}`);
  } else if (toolName === 'list_dir' || toolName === 'listDir') {
    const dir = strField(args, 'DirectoryPath') || strField(args, 'dirPath') || strField(args, 'dir');
    if (dir && !baseDetail.includes(dir)) safeParts.push(`dir: ${dir}`);
  } else if (toolName === 'run_command' && strField(args, 'Cwd')) {
    safeParts.push(`cwd: ${strField(args, 'Cwd')}`);
  } else if (toolName === 'omo_coordinate' && Array.isArray(args.subAgents)) {
    const agents = args.subAgents.filter((s): s is string => typeof s === 'string');
    if (agents.length) safeParts.push(`agents: ${agents.join(' → ')}`);
  }
  return scrubKeyMaterial(safeParts.join(' · ')).slice(0, 800);
}

/** H1: failure brief for a `verify_live_preview` result. The executor
 * signals failure only via `ok: false` (no `error`/`message` field),
 * so the step output must be built from the check's own finding
 * lists — otherwise the step shows "Verified live preview ✓" with
 * no output at all. Exported for tests. */
export function verifyPreviewFailureBrief(toolResult: Record<string, unknown>): string {
  const parts: string[] = ['Preview verification FAILED'];
  const errText = strField(toolResult, 'error');
  if (errText) parts.push(`fetch error: ${errText}`);
  if (toolResult.isBuiltInReadyPage === true) parts.push('the preview served the built-in "Live Canvas Ready" placeholder — no real build exists at this URL yet');
  if (toolResult.hasVisibleText === false) parts.push('the page has no visible text (empty body or a JS-rendered shell)');
  if (toolResult.hasDocStructure === false) parts.push('missing HTML document structure (no <!doctype>/<html>/<body>)');
  const broken = Array.isArray(toolResult.brokenAssets) ? toolResult.brokenAssets : [];
  for (const b of broken.slice(0, 5)) {
    if (isRecord(b)) parts.push(`broken asset: ${strField(b, 'url') || ''} (HTTP ${String(numField(b, 'status') ?? '?')})`);
  }
  if (broken.length > 5) parts.push(`+${String(broken.length - 5)} more broken assets`);
  const markers = Array.isArray(toolResult.placeholderMarkers)
    ? toolResult.placeholderMarkers.filter((m): m is string => typeof m === 'string')
    : [];
  if (markers.length > 0) parts.push(`placeholder / fake content: ${markers.slice(0, 5).join(', ')}`);
  const jsErrs = Array.isArray(toolResult.jsSyntaxErrors) ? toolResult.jsSyntaxErrors : [];
  for (const j of jsErrs.slice(0, 3)) {
    if (isRecord(j)) parts.push(`local JS syntax error: ${strField(j, 'url') || ''} — ${strField(j, 'error') || 'unknown'}`);
  }
  const synErrs = Array.isArray(toolResult.syntaxErrors) ? toolResult.syntaxErrors : [];
  for (const e of synErrs.slice(0, 3)) {
    if (isRecord(e)) parts.push(`inline script #${String(numField(e, 'scriptIndex') ?? '?')} JS syntax error: ${strField(e, 'error') || 'unknown'}`);
  }
  const seoIssues = Array.isArray(toolResult.seoIssues)
    ? toolResult.seoIssues.filter((m): m is string => typeof m === 'string')
    : [];
  for (const s of seoIssues.slice(0, 3)) parts.push(`SEO: ${s}`);
  const a11yIssues = Array.isArray(toolResult.a11yIssues)
    ? toolResult.a11yIssues.filter((m): m is string => typeof m === 'string')
    : [];
  for (const a of a11yIssues.slice(0, 3)) parts.push(`Accessibility: ${a}`);
  const perfIssues = Array.isArray(toolResult.perfIssues)
    ? toolResult.perfIssues.filter((m): m is string => typeof m === 'string')
    : [];
  for (const p of perfIssues.slice(0, 3)) parts.push(`Performance: ${p}`);
  const pages = Array.isArray(toolResult.pages) ? toolResult.pages : [];
  const failedPages = pages.filter((p): p is Record<string, unknown> => isRecord(p) && p.ok === false);
  for (const p of failedPages.slice(0, 5)) parts.push(`page failed: ${strField(p, 'url') || ''}`);
  if (parts.length === 1) parts.push('failed for an unknown reason');
  return parts.join('; ');
}

/** L13: brief for a `detect_secrets` result that found secrets. Lists
 * file:line only — the `preview` snippets may contain the secret
 * values themselves, so they must never reach the UI. Exported for
 * tests. */
export function detectSecretsBrief(toolResult: Record<string, unknown>): string {
  const count = numField(toolResult, 'detectedCount') ?? (Array.isArray(toolResult.detected) ? toolResult.detected.length : 0);
  const lines = [`Found ${String(count)} hardcoded secret(s) in source files:`];
  if (Array.isArray(toolResult.detected)) {
    for (const d of toolResult.detected.slice(0, 10)) {
      if (!isRecord(d)) continue;
      const f = strField(d, 'file') || '';
      const line = numField(d, 'line');
      if (f) lines.push(`- ${f}${line !== undefined ? `:${String(line)}` : ''}`);
    }
    if (toolResult.detected.length > 10) lines.push(`… +${String(toolResult.detected.length - 10)} more`);
  }
  return lines.join('\n');
}

/** H1/L13: whether a tool result is a failure for step reporting.
 * Most tools signal failure with `error` or `success: false`, but
 * `verify_live_preview` signals it only via `ok: false` and
 * `detect_secrets` only via `safe: false` — without these two cases
 * the step rendered `done` with a green check on a failed check.
 * Exported for tests. */
export function toolResultHasError(toolName: string, toolResult: Record<string, unknown>): boolean {
  if (toolResult.error || toolResult.success === false) return true;
  if (toolName === 'verify_live_preview' && toolResult.ok === false) return true;
  if (toolName === 'detect_secrets' && toolResult.safe === false) return true;
  return false;
}

export function formatStepResultOutput(toolName: string, toolResult: Record<string, unknown>, hasError: boolean): string | undefined {
  const lines: string[] = [];
  if (hasError) {
    // H1/L13: tools that signal failure without an `error`/`success`
    // field still deserve a failure brief in the step output — the
    // step's job is to say what failed, not print "Execution failed".
    if (toolName === 'verify_live_preview') {
      lines.push(verifyPreviewFailureBrief(toolResult));
    } else if (toolName === 'detect_secrets') {
      lines.push(detectSecretsBrief(toolResult));
    }
    const errText = strField(toolResult, 'error') || strField(toolResult, 'message');
    if (errText) lines.push(`Error: ${errText}`);
    else if (lines.length === 0) lines.push('Error: Execution failed');
  } else if (toolName === 'omo_coordinate') {
    const pb = isRecord(toolResult.parallelBuild) ? toolResult.parallelBuild : null;
    if (pb && pb.ran === true) {
      const written = strArrField(pb, 'writtenFiles') || [];
      const failed = strArrField(pb, 'failedFiles') || [];
      const workers = Array.isArray(pb.workers) ? pb.workers : [];
      const workerSummary = workers
        .map((w, idx) => {
          if (!isRecord(w)) return null;
          return `#${String(idx + 1)} ${strField(w, 'provider') || 'coder'}/${strField(w, 'model') || 'auto'} (${strField(w, 'status') || 'done'})`;
        })
        .filter((x): x is string => Boolean(x))
        .join(', ');
      if (workerSummary) lines.push(`Parallel Workers: ${workerSummary}`);
      if (written.length) lines.push(`Written (${String(written.length)}): ${written.join(', ')}`);
      if (failed.length) lines.push(`Pending/Failed (${String(failed.length)}): ${failed.join(', ')}`);
    }
    if (Array.isArray(toolResult.coordinationPhases)) {
      for (const phase of toolResult.coordinationPhases) {
        if (!isRecord(phase)) continue;
        const agent = strField(phase, 'agent') || 'Agent';
        const status = strField(phase, 'status') || '';
        const output = strField(phase, 'output') || '';
        lines.push(`[${agent}${status ? ` · ${status}` : ''}]: ${output.slice(0, 260)}`);
      }
    }
  } else if (toolName === 'verify_live_preview') {
    // H1: a passing preview carries no message/summary/brief/stdout,
    // so the step used to show no output at all — name the check.
    const msg = strField(toolResult, 'message') || strField(toolResult, 'summary') || strField(toolResult, 'brief');
    if (msg) lines.push(msg);
    else {
      const status = numField(toolResult, 'status');
      const assets = numField(toolResult, 'assetsCheckedCount');
      const pagesChecked = numField(toolResult, 'pagesChecked');
      const pagesTotal = numField(toolResult, 'pagesTotal');
      lines.push(`Preview OK (HTTP ${String(status ?? '?')}${assets !== undefined ? `, ${String(assets)} assets checked` : ''}${pagesTotal !== undefined && pagesTotal > 1 ? `, ${String(pagesChecked ?? '?')} of ${String(pagesTotal)} pages verified` : ''})`);
    }
  } else if (toolName === 'detect_secrets') {
    // L13: a clean scan deserves its own line, not silence.
    lines.push('No hardcoded secrets found.');
  } else if (toolName === 'compileProject' || toolName === 'compile_applet' || toolName === 'lintProject' || toolName === 'lint_applet') {
    const msg = strField(toolResult, 'message') || strField(toolResult, 'summary') || strField(toolResult, 'brief');
    if (msg) lines.push(msg);
    const stdout = strField(toolResult, 'stdout') || strField(toolResult, 'output');
    if (stdout) lines.push(stdout.slice(0, 500));
  } else if (toolName === 'run_command') {
    const stdout = strField(toolResult, 'stdout') || strField(toolResult, 'output');
    const stderr = strField(toolResult, 'stderr');
    if (stdout) lines.push(stdout.slice(0, 600));
    if (stderr) lines.push(`stderr: ${stderr.slice(0, 300)}`);
  } else if (toolName === 'read_skill') {
    const title = strField(toolResult, 'title') || strField(toolResult, 'name') || strField(toolResult, 'skill');
    const inst = strField(toolResult, 'instructions');
    if (title) lines.push(`Skill: ${title}`);
    if (inst) lines.push(`Instructions loaded (${String(inst.length)} chars): ${inst.slice(0, 220).replace(/\s+/g, ' ')}…`);
  } else if (toolName === 'view_file' || toolName === 'fileRead') {
    const content = strField(toolResult, 'content');
    if (content) {
      const lineCount = content.split('\n').length;
      lines.push(`Read ${String(lineCount)} lines (${String(content.length)} chars)`);
    }
  } else if (toolName === 'write_to_file' || toolName === 'fileWrite') {
    const p = strField(toolResult, 'filePath') || strField(toolResult, 'path') || strField(toolResult, 'TargetFile');
    lines.push(`File written successfully${p ? `: ${p}` : ''}`);
  } else if (toolName === 'replace_file_content' || toolName === 'multi_replace_file_content' || toolName === 'fileEdit') {
    const p = strField(toolResult, 'filePath') || strField(toolResult, 'path');
    lines.push(`File updated successfully${p ? `: ${p}` : ''}`);
  } else if (toolName === 'find_by_name') {
    const count = numField(toolResult, 'count') ?? (Array.isArray(toolResult.files) ? toolResult.files.length : 0);
    lines.push(`Found ${String(count)} matching files:`);
    if (Array.isArray(toolResult.files) && toolResult.files.length > 0) {
      lines.push(toolResult.files.slice(0, 15).join('\n'));
      if (toolResult.files.length > 15) lines.push(`... +${String(toolResult.files.length - 15)} more`);
    }
  } else if (toolName === 'grep_search' || toolName === 'ast_grep_search') {
    const count = numField(toolResult, 'count') ?? (Array.isArray(toolResult.matches) ? toolResult.matches.length : 0);
    lines.push(`Found ${String(count)} matches:`);
    if (Array.isArray(toolResult.matches) && toolResult.matches.length > 0) {
      lines.push(toolResult.matches.slice(0, 10).join('\n'));
      if (toolResult.matches.length > 10) lines.push(`... +${String(toolResult.matches.length - 10)} more`);
    }
  } else if (toolName === 'list_dir' || toolName === 'listDir') {
    const items = Array.isArray(toolResult.items) ? toolResult.items : [];
    lines.push(`Directory contents (${String(items.length)} items):`);
    if (items.length > 0) {
      const summary = items
        .slice(0, 20)
        .map((it) => (isRecord(it) ? `${strField(it, 'type') === 'directory' ? '📁' : '📄'} ${strField(it, 'name') || ''}` : String(it)))
        .join(', ');
      lines.push(summary);
      if (items.length > 20) lines.push(`... +${String(items.length - 20)} more items`);
    }
  } else {
    const msg = strField(toolResult, 'message') || strField(toolResult, 'previewUrl') || strField(toolResult, 'liveView');
    if (msg) lines.push(msg);
    const modFiles = strArrField(toolResult, 'modifiedFiles');
    if (modFiles && modFiles.length) lines.push(`Files: ${modFiles.join(', ')}`);
  }
  const joined = scrubKeyMaterial(lines.join('\n').trim());
  return joined ? joined.slice(0, 1400) : undefined;
}

function mapToolToActionStep(toolName: string, args: unknown, projectDir?: string): { kind: ActionStepKind; label: string; detail: string; filePath?: string } {
  const a = isRecord(args) ? args : {};
  let kind: ActionStepKind = 'command';
  let label = 'Ran command';

  if (toolName === 'fileRead' || toolName === 'view_file') {
    kind = 'read';
    label = 'Read file';
  } else if (toolName === 'read_skill') {
    kind = 'thought';
    label = 'Loaded coding skill';
  } else if (toolName === 'analyze_project') {
    kind = 'read';
    label = 'Analyzed workspace project';
  } else if (toolName === 'grep_search') {
    kind = 'read';
    label = 'Searched code (grep)';
  } else if (toolName === 'find_by_name') {
    kind = 'read';
    label = 'Found workspace files';
  } else if (toolName === 'list_dir' || toolName === 'listDir') {
    kind = 'read';
    label = 'Listed directory';
  } else if (toolName === 'fileWrite' || toolName === 'write_to_file') {
    kind = 'edit';
    label = 'Wrote file';
  } else if (toolName === 'fileEdit' || toolName === 'replace_file_content' || toolName === 'multi_replace_file_content') {
    kind = 'edit';
    label = 'Edited file';
  } else if (toolName === 'delete_file' || toolName === 'fileDelete' || toolName === 'delete_dir' || toolName === 'move' || toolName === 'moveFile') {
    kind = 'edit';
    label = 'Updated workspace files';
  } else if (toolName === 'install_applet_package' || toolName === 'installPackage' || toolName === 'install_applet_dependencies') {
    kind = 'build';
    label = 'Installed dependencies';
  } else if (toolName === 'compileProject' || toolName === 'compile_applet') {
    kind = 'build';
    label = 'Built project';
  } else if (toolName === 'lintProject' || toolName === 'lint_applet' || toolName === 'detect_secrets') {
    kind = 'qc';
    label = toolName === 'detect_secrets' ? 'Scanned for secrets' : 'Ran quality control';
  } else if (toolName === 'restartServer' || toolName === 'restart_dev_server') {
    kind = 'restart';
    label = 'Restarted dev server';
  } else if (toolName === 'manage_task') {
    kind = 'command';
    label = `Managed background task (${strField(a, 'Action') || 'status'})`;
  } else if (toolName === 'git_status' || toolName === 'git_diff') {
    kind = 'read';
    label = toolName === 'git_status' ? 'Checked git status' : 'Inspected git diff';
  } else if (toolName === 'search_web' || toolName === 'webSearch' || toolName === 'webFetch') {
    kind = 'command';
    label = toolName === 'webFetch' ? 'Fetched webpage' : 'Searched web';
  } else if (toolName === 'generate_image' || toolName === 'generateImage') {
    kind = 'edit';
    label = 'Generated image';
  } else if (toolName === 'code_execution_sandbox') {
    kind = 'command';
    label = `Executed ${strField(a, 'Language') || 'code'} in Sandbox`;
  } else if (toolName === 'read_multiple_files') {
    kind = 'read';
    const filePathsLen = Array.isArray(a.FilePaths) ? a.FilePaths.length : 0;
    label = `Read ${String(filePathsLen)} files (Multi-File Context)`;
  } else if (toolName === 'compute_file_diff') {
    kind = 'read';
    label = 'Computed file diff';
  } else if (toolName === 'debug_error_analysis') {
    kind = 'qc';
    label = 'Analyzed error & diagnostics';
  } else if (toolName === 'claw_doctor') {
    kind = 'qc';
    label = 'Ran Claw Doctor health check';
  } else if (toolName === 'claw_status') {
    kind = 'thought';
    label = 'Checked Claw harness status';
  } else if (toolName === 'claw_acp') {
    kind = 'thought';
    label = 'Checked Agent Client Protocol';
  } else if (toolName === 'claw_prompt') {
    kind = 'command';
    label = `Dispatched Claw prompt (${strField(a, 'role') || 'agent'})`;
  } else if (toolName === 'omo_coordinate') {
    kind = 'agent';
    label = 'Orchestrated OmO Multi-Agent coordination';
  } else if (toolName === 'omx_protocol') {
    kind = 'agent';
    label = 'Constructed OmX Execution Protocol';
  } else if (toolName === 'clawhip_router') {
    kind = 'command';
    label = `Routed ClawHip event (${strField(a, 'action') || 'stream'})`;
  } else if (toolName === 'lazycodex_runner') {
    kind = 'command';
    label = 'Executed LazyCodex autonomous engine';
  } else if (toolName === 'ask_question' || toolName === 'plan') {
    kind = 'thought';
    label = toolName === 'plan' ? 'Created implementation plan' : 'Asked clarifying questions';
  } else if (toolName === 'verify_live_preview') {
    kind = 'qc';
    label = 'Verified live preview';
  } else if (toolName === 'set_up_firebase') {
    kind = 'build';
    label = 'Provisioned Firebase & Firestore';
  } else if (toolName === 'deploy_firebase') {
    kind = 'build';
    label = 'Deployed firestore.rules';
  } else if (toolName === 'set_up_oauth' || toolName === 'remove_oauth') {
    kind = 'command';
    label = toolName === 'remove_oauth' ? 'Removed OAuth scopes' : 'Configured OAuth client & scopes';
  } else if (toolName === 'cloudsql_execute_sql') {
    kind = 'command';
    label = 'Executed SQL query on Cloud SQL';
  } else if (toolName === 'cloudsql_update_schema') {
    kind = 'build';
    label = 'Updated database schema (Drizzle ORM)';
  } else if (toolName === 'figma_import') {
    kind = 'edit';
    // M17: the tool loads no Figma data (it fails honestly) — the
    // label must not claim an import happened.
    label = 'Figma spec noted for generation';
  } else if (toolName === 'focus_mode') {
    kind = 'edit';
    // M18: focus_mode sets no server-side state and edits nothing —
    // it only issues an instruction to the model. The label must say
    // so instead of claiming a mode-lock/edit.
    label = `Focus instruction issued (${strField(a, 'cssSelector') || 'target'})`;
  } else if (toolName === 'schedule') {
    kind = 'command';
    const dur = numField(a, 'DurationSeconds') ?? strField(a, 'DurationSeconds') ?? 5;
    label = `Scheduled background timer (${String(dur)}s)`;
  } else if (toolName === 'browser_goto') {
    kind = 'command';
    label = 'Opened live browser';
  } else if (toolName === 'browser_click') {
    kind = 'command';
    label = 'Clicked in live browser';
  } else if (toolName === 'browser_type') {
    kind = 'command';
    label = 'Typed in live browser';
  } else if (toolName === 'browser_press_key') {
    kind = 'command';
    label = 'Pressed key in live browser';
  } else if (toolName === 'browser_screenshot') {
    kind = 'command';
    label = 'Captured browser screenshot';
  }

  const filePath =
    strField(a, 'TargetFile') ||
    strField(a, 'AbsolutePath') ||
    strField(a, 'filePath') ||
    strField(a, 'DestinationPath') ||
    undefined;

  const filePathsList = strArrField(a, 'FilePaths');
  const packageNamesList = strArrField(a, 'PackageNames');
  const derivedDetail =
    filePath ||
    strField(a, 'SkillName') ||
    (filePathsList ? filePathsList.join(', ') : '') ||
    strField(a, 'Language') ||
    strField(a, 'Pattern') ||
    strField(a, 'CommandLine') ||
    strField(a, 'command') ||
    strField(a, 'query') ||
    strField(a, 'task') ||
    strField(a, 'goal') ||
    strField(a, 'prompt') ||
    strField(a, 'Prompt') ||
    strField(a, 'message') ||
    (packageNamesList ? packageNamesList.join(', ') : strField(a, 'packageName')) ||
    strField(a, 'TaskId') ||
    strField(a, 'url') ||
    strField(a, 'text') ||
    strField(a, 'key') ||
    '';
  // D-slice (2026-12-10, diagnosis §2.3): compile_applet takes NO
  // parameters, so no args field can ever supply a detail — the step
  // was output-less AND detail-less, and normalizeSettledSteps stamps
  // the generic "Turn ended or timed out before this step completed."
  // text onto exactly such a step at any unsuccessful settle. The
  // session project dir is the honest detail for a project-wide
  // compile, so the generic text can no longer misfire on it.
  // AUDIT-MINOR (2026-12-10): lint_applet takes NO parameters either
  // (same empty properties in geminiService.ts), so it joins the same
  // fallback instead of staying output-less and detail-less.
  const detail =
    derivedDetail ||
    ((toolName === 'compile_applet' || toolName === 'compileProject' || toolName === 'lint_applet') && projectDir ? projectDir : '');

  return { kind, label, detail, filePath };
}

// ANY-SITE BROWSER WORK (2026-11-29) — vision-in-the-loop driving.
// After a driving action in a browser-work turn the model is shown what the
// page looks like NOW (a short live-view description attached to the tool
// result), so it decides its next action from the visible page — live-browser
// driving instead of acting blind. Bounds: the per-task budget in
// browserTaskBudget.ts (40 browser actions / 10 minutes per browser-work
// task — the old flat 12-action turn cap is gone, Phase 5) and 12 live
// views per turn; frames over ~150 KB are skipped (tokens).
const BROWSER_DRIVE_TOOLS = new Set(['browser_goto', 'browser_click', 'browser_type', 'browser_press_key', 'browser_back', 'browser_forward', 'browser_reload', 'browser_hover', 'browser_find', 'browser_copy_text', 'browser_reader', 'browser_translate', 'browser_viewport', 'browser_screenshot']);
// R1 H1 — the job tools run the same long browser work through the
// worker's job poll (up to 10 min per browse_job call) but were never
// in the gated set, so a browse_job could spend the whole task budget
// while the budget reported actions left. They are gated on the same
// budget: the time leg counts the poll's wall clock, and each call
// counts as one drive step. browse_vision is deliberately NOT gated:
// a single-shot read (page text, else one ≤120 KB screenshot + one
// vision call) that cannot poll or drive a page.
const BROWSER_JOB_TOOLS = new Set(['browse_job', 'browse_task', 'browse_resume']);
const LIVE_VIEW_MAX_PER_TURN = BROWSER_TASK_LIVE_VIEW_MAX;
const LIVE_VIEW_MAX_FRAME_BYTES = 150 * 1024;

/**
 * BVF §1 step 5 — the post-parallel-build note the main agent sees in the
 * omo_coordinate result. Verbatim the previous note, plus one sentence
 * when the plan named scaffold files no parsed part owned: the main agent
 * is told exactly which file was planned-but-unassigned and where to
 * write it itself, so a normaliser/scaffold regression can no longer
 * lose a file silently. Plus, when the scaffold guarantee generated files
 * server-side (optional third arg), one sentence naming them — they also
 * join writtenFiles, so the do-NOT-rewrite coverage holds either way.
 * Exported for tests.
 */
export function parallelBuildSummaryNote(
  pb: { writtenFiles: string[]; failedFiles: string[]; unassignedPlanFiles?: string[] },
  _sessionId?: string,
  scaffoldCreated: string[] = [],
): string {
  const scaffoldSentence = scaffoldCreated.length
    ? `Scaffold files generated server-side from the template (the coders were never asked to write them): ${scaffoldCreated.join(', ')} — do NOT rewrite them. `
    : '';
  const base = pb.writtenFiles.length
    ? `Parallel background coders already wrote these files — do NOT rewrite them: ${pb.writtenFiles.join(', ')}. ${scaffoldSentence}${pb.failedFiles.length ? `Still to do — write them yourself: ${pb.failedFiles.join(', ')}.` : 'Verify the build (compile_applet / lint_applet), fix any gaps, then summarise.'}`
    : `Parallel background coders could not write any files. Build them yourself with write_to_file as planned (${pb.failedFiles.join(', ') || 'no output'}).`;
  if (!pb.unassignedPlanFiles?.length) return base;
  const lines = pb.unassignedPlanFiles.map((f) => {
    const name = f.split('/').pop() || f;
    return `${name} was planned but never assigned to a coder — write it yourself at ${f}`;
  });
  return `${base} Planned but never assigned to a coder: ${lines.join('; ')}.`;
}

/** C04-M7: per-tool dispatch timeout. Generous (browse polls run
 * 10 min, deploys ~5 min + push) but bounded — one hung tool can no
 * longer hold the semaphore slot until the 60-min watchdog. On
 * timeout dispatch settles with an error and the turn is marked
 * zombie-tool (the tool itself may continue in the background). */
export const TOOL_DISPATCH_TIMEOUT_MS = 15 * 60_000;
export const MAX_TOOL_CALLS_PER_BATCH = 16;
export async function raceToolDispatch<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function executeToolWithLiveEvents(
  callName: string,
  callArgs: unknown,
  sendEvent: SseSendEvent,
  execCtx: ToolExecutionContext
): Promise<Record<string, unknown>> {
  const argsObj = isRecord(callArgs) ? callArgs : {};
  // A04-M5: cancel gate at dispatch entry — a Stop that landed before
  // this call must not execute the tool at all.
  if (isTurnCancelledFor(execCtx)) {
    return { error: 'Turn stopped — tool call not started.', cancelled: true };
  }
  // FreeAI free tier (R04 §5): allowlist enforced at execution too,
  // not only in the declarations — a text-embedded <tool_call> naming
  // a withheld tool (MCP/GitHub/deploy/exec/browser/jobs/…) is refused
  // here, the single dispatch point for both agent loops.
  if (isFreeTierExecCtx(execCtx) && !isFreeTierToolAllowed(callName)) {
    return { error: `Tool '${callName}' is not available on the free tier. Use the file tools in this session project, or ask the user to add their own API key for full tools.` };
  }
  // Phase 5 — per-task drive budget (browserTaskBudget.ts): a
  // browser-work task that spent its actions or its time stops cleanly
  // and reports what it did and what is left, instead of looping
  // forever on an uncooperative page. The user re-prompts to continue
  // it with a fresh budget; Stop / Take over still ends it at once.
  // R1 H1: the gate covers the job tools too (browse_job/task/resume),
  // and the budget starts lazily — a turn whose opening message did
  // not match resolveBrowserWork gets its budget the first time a
  // browser tool is actually used, so job/drive work can never run
  // outside any budget.
  const isBudgetedBrowserCall = BROWSER_DRIVE_TOOLS.has(callName) || BROWSER_JOB_TOOLS.has(callName);
  if (isBudgetedBrowserCall) {
    if (!execCtx.browserTaskBudget) execCtx.browserTaskBudget = newBrowserTaskBudget();
    const budgetState = checkBrowserTaskBudget(execCtx.browserDriveSteps || 0, execCtx.browserTaskBudget);
    if (!budgetState.allowed) {
      return { error: formatBrowserTaskBudgetSpent(budgetState, execCtx.browserTaskBudget) };
    }
  }
  // ORC-L3: refuse to START a tool call past the turn deadline — a turn
  // that already spent its 10 minutes must not start new work. A tool
  // already running is left alone; there is no Promise.race timeout
  // here, which would leave in-flight work running (the ERR-L2 pattern).
  if (isTurnTimeLimitEnforced(execCtx) && execCtx.turnDeadlineMs !== undefined && Date.now() >= execCtx.turnDeadlineMs) {
    return { error: 'Turn time budget spent (10 min) — tool call not started.' };
  }
  const mapped = mapToolToActionStep(callName, argsObj, execCtx.sessionId ? `projects/${projectDirStem(execCtx.sessionId)}` : undefined);
  const stepId = `step_${String(Date.now())}_${Math.random().toString(36).slice(2, 7)}`;
  const startTime = Date.now();
  const richInputDetail = formatStepInputSummary(callName, argsObj, mapped.detail);

  // Emit live "running" step immediately before execution
  emitActionStep(sendEvent, mapped.kind, mapped.label, richInputDetail, {
    id: stepId,
    status: 'running',
    toolName: callName,
    filePath: mapped.filePath,
  });

  // executeServerTool returns unknown — narrow once to a record; every
  // read below goes through the record (strField for string slots).
  // R3 N1: view_file/fileRead return a bare string on success — the old
  // `... : {}` dropped it, so the model saw literal '{}' and could never
  // read file contents in any loop. Preserve it as { content } so
  // truncateToolOutput (which JSON-stringifies the record) carries the
  // text through to the model message.
  // MCP tools (mcp_<server>_<tool>) run through the MCP client, not
  // executeServerTool — this is the single dispatch point for both
  // agent loops (OpenAI-compatible + Gemini).
  const toolPromise: Promise<unknown> = isMcpToolName(callName)
    ? executeMcpTool(callName, argsObj, execCtx)
    : executeServerTool(
      callName,
      argsObj,
      (action) => { sendEvent({ type: "action", action }); },
      execCtx
    );
  const raced = await raceToolDispatch(toolPromise, TOOL_DISPATCH_TIMEOUT_MS);
  let rawToolResult: unknown;
  if (raced.timedOut) {
    // C04-M7: settle dispatch accounting; mark the turn zombie-tool.
    execCtx.zombieTool = callName;
    console.error(`[tool-dispatch] Tool ${callName} timed out after ${String(TOOL_DISPATCH_TIMEOUT_MS / 1000)}s — dispatch settled, tool may still be running (zombie).`);
    void toolPromise.catch(() => undefined);
    rawToolResult = { error: `Tool '${callName}' timed out after ${String(Math.round(TOOL_DISPATCH_TIMEOUT_MS / 60000))} minutes and was abandoned — it may still be running in the background, so verify state before retrying.`, timedOut: true, zombie: true };
  } else {
    rawToolResult = raced.value;
  }
  let toolResult: Record<string, unknown> = isRecord(rawToolResult)
    ? rawToolResult
    : typeof rawToolResult === 'string'
      ? { content: rawToolResult }
      : {};

  // F1 (shop repair loop): a 2nd identical compile_applet failure
  // costs repair budget — the loops' checkRepairBudget closures add
  // this count to repairRounds, so an in-loop compile failure that
  // changes nothing can no longer burn rounds for free. The note
  // itself is injected by the executor into the result message. The
  // same charge applies to a 2nd identical type-error failure from
  // the verify path (run_build/run_tests arm the same tracking in
  // runProjectScript) — the verify run is where repair rounds are
  // actually spent, and a failure already armed via compile_applet is
  // a re-arm there, never a second charge (see noteCompileFailure).
  if (!execCtx.inVerifyDispatch && (callName === 'compile_applet' || callName === 'run_build' || callName === 'run_tests') && toolResult.repeatedFailure === true) { // C19-M1: verify dispatch charges via its own repair round
    execCtx.repeatedCompileFailures = (execCtx.repeatedCompileFailures ?? 0) + 1;
  }

  // Parallel multi-agent build (2026-11-29): ONE main agent (this loop) is
  // the only agent the user talks to. When it calls omo_coordinate and the
  // planner splits the build into >=2 independent parts, background coder
  // workers run in parallel (each on its own key) and their files are
  // merged here. Workers never talk to the user; the main agent reports the
  // result. Fail-soft — tryRunParallelBuild returns null for single-part /
  // unparseable plans (and <2 keys) and the serial path runs unchanged.
  // A TOTAL key-pool read failure is NOT fail-soft: tryRunParallelBuild
  // throws the coded KEY_POOL_READ_FAILED out of this call (no catch
  // here) — it aborts this attempt and surfaces through the turn's
  // per-key error handling as an honest failure, never as a silent
  // serial run.
  // The summary goes FIRST in the tool result: tool results are truncated
  // to 3000 chars from the head, so the "do NOT rewrite these files" note
  // must survive the cut. `modifiedFiles` makes both loops absorb the
  // parallel-written files into mutatedFiles / didMutateFiles, so the
  // verify-then-fix + reviewer gates check the merged result as today; the
  // existing branches below emit file_modified / preview_ready for them.
  // A04-M5: a mutation invalidates any earlier compile verdict / skip
  // note — the final check must not trust a pre-mutation verdict.
  if (toolCallMutation(callName, toolResult, argsObj).mutated) {
    delete execCtx.lastCompileVerdict;
    delete execCtx.buildTestSkipped;
  }
  // A04-M5: cancel landing during executeServerTool must not proceed
  // into plan persistence / parallel coders / scaffold / compile.
  if (callName === 'omo_coordinate' && !toolResult.error && !isTurnCancelledFor(execCtx)) {
    const phases = toolResult.coordinationPhases;
    const planText = Array.isArray(phases)
      ? phases.map((p: unknown) => (isRecord(p) ? strField(p, 'output') || '' : '')).join('\n')
      : '';
    // R1 M2: plan-as-a-file — persist the plan as PLAN.md + tasks.md in
    // the session dir (the durable audit trail + reviewer checklist).
    // Best-effort: persistPlanFiles never throws and returns null without
    // a session, so a persist failure can never fail the turn.
    // R1 L4: a plan with no PARTS section at all (not even "PARTS: none")
    // usually means the planner hit its output cap and the section was
    // truncated — log it, so the silent downgrade to file-list chunking
    // is visible instead of silent.
    const persistedPlan = await persistPlanFiles(execCtx.sessionId, strField(argsObj, 'task') || '', planText);
    if (planText.trim() && !/^PARTS:/im.test(planText)) {
      console.warn('[omo] plan has no PARTS section — the parallel build falls back to file-list chunking (planner output may have been truncated at the token cap).');
    }
    if (persistedPlan && !persistedPlan.sanity.ok) {
      console.warn(`[omo] plan sanity check flagged: ${persistedPlan.sanity.issues.join('; ')}`);
    }
    // B04-M4: Stop during plan persistence must not launch coders.
    const ledgerStepsBefore = execCtx.usageLedger?.steps.length ?? 0;
    const pb = isTurnCancelledFor(execCtx) ? null : await tryRunParallelBuild({
      planText,
      task: strField(argsObj, 'task') || '',
      sessionId: execCtx.sessionId,
      execCtx,
      sendEvent,
      isCancelled: () => isTurnCancelledFor(execCtx),
      usageLedger: execCtx.usageLedger,
      coderEngine: execCtx.coderEngine,
      // 2026-12-06: the coders' router calls draw the caller's own
      // Firestore pool keys only when the uid is threaded through.
      googleSub: execCtx.googleSub ?? null,
    });
    // C19-L4: parallel-coder completion tokens meter against the
    // repair token budget (folded at budget check / checkpoint sync).
    if (execCtx.usageLedger) {
      const coderTokens = execCtx.usageLedger.steps.slice(ledgerStepsBefore)
        .reduce((sum, step) => sum + (step.completionTokens ?? 0), 0);
      if (coderTokens > 0) execCtx.repairExtraOutputTokens = (execCtx.repairExtraOutputTokens ?? 0) + coderTokens;
    }
    if (pb && pb.ran && !pb.cancelled && !isTurnCancelledFor(execCtx)) {
      // BVF scaffold guarantee (§1 step 3): the coders may never have
      // been asked to write package.json / vite.config.ts / tsconfig.json
      // (the plan normaliser drops bare scaffold names), so generate any
      // missing ones from the versioned template once the coders finish.
      // Created files join pb.writtenFiles so the summary note tells the
      // main agent not to rewrite them and the verify gates check them.
      // Fail-soft: a scaffold failure must never fail the turn.
      let scaffoldCreated: string[] = [];
      // B04-M4: re-check before scaffold (coders may have run long).
      let scaffoldCorruptNote = '';
      const scaffoldDir = sessionDirFor(execCtx.sessionId);
      if (scaffoldDir && execCtx.sessionId && !isTurnCancelledFor(execCtx)) {
        try {
          let corruptSurfaced = false;
          const scaffold = await ensureScaffold({
            sessionDir: scaffoldDir, sessionId: execCtx.sessionId, planText,
            // R2-P3-S13-L6: surface the backup the moment it happens,
            // before a later scaffold throw can lose the note.
            onCorruptBackup: (backupName) => {
              corruptSurfaced = true;
              scaffoldCorruptNote = ` Note: the existing package.json was corrupt and was backed aside as ${backupName} before scaffolding — any dependencies it declared are in that backup, not in the new package.json.`;
              sendEvent({ type: 'action', action: `⚠️ Corrupt package.json backed aside as ${backupName} — declared dependencies are in the backup.` });
            },
          });
          scaffoldCreated = scaffold.created;
          if (scaffoldCreated.length > 0) pb.writtenFiles.push(...scaffoldCreated);
          // R2-P2-S13-L13: a corrupt package.json backed aside must be
          // surfaced — its declared dependencies were set aside.
          if (scaffold.corruptPackageJsonBackedUp && !corruptSurfaced) {
            scaffoldCorruptNote = ` Note: the existing package.json was corrupt and was backed aside as ${scaffold.corruptPackageJsonBackedUp} before scaffolding — any dependencies it declared are in that backup, not in the new package.json.`;
            sendEvent({ type: 'action', action: `⚠️ Corrupt package.json backed aside as ${scaffold.corruptPackageJsonBackedUp} — scaffold wrote a fresh one.` });
          }
          if (scaffold.refusedOutside?.length) {
            scaffoldCorruptNote += ` Scaffold files refused (target resolves outside the session — symlinked path): ${scaffold.refusedOutside.join(', ')}.`;
            sendEvent({ type: 'action', action: `⚠️ Scaffold refused symlinked-outside targets: ${scaffold.refusedOutside.join(', ')}` });
          }
        } catch (scaffoldErr: unknown) {
          console.warn(`[omo] scaffold guarantee failed for ${execCtx.sessionId}: ${scaffoldErr instanceof Error ? scaffoldErr.message : String(scaffoldErr)}`);
        }
      }
      // D-slice (2026-12-10, diagnosis §8.2.1): deterministic
      // server-side compile, run HERE — immediately after the coders
      // and the scaffold guarantee — instead of merely telling the
      // model to verify. The live turn wrote 19/19 files and died at
      // verification with no verdict because nothing server-side ever
      // ran the checker. A failure brief goes to the model in the
      // note below, so it repairs in the following rounds (bounded by
      // the existing max-3 repair rounds); a pass tells it not to
      // re-run compile_applet unless it changes files. The verdict
      // is also on execCtx.lastCompileVerdict → the checkpoint.
      // B04-M4: Stop during coders/scaffold must not spend a compile.
      const postCoderCompile = isTurnCancelledFor(execCtx)
        ? { ok: false, brief: 'Compile check skipped — the turn was stopped.', timedOut: false }
        : await runDeterministicCompileCheck(sendEvent, execCtx);
      const compileNote = postCoderCompile.ok
        ? ' Deterministic server-side compile check passed after the coders finished — do not re-run compile_applet unless you change files.'
        : ` Deterministic server-side compile check FAILED after the coders finished: ${postCoderCompile.brief} Fix these errors with the file tools, then verify again — do not claim the build works until a later verification passes.`;
      const summary = {
        ran: true,
        coders: pb.parts.length,
        workers: pb.parts.map((p) => ({
          provider: p.provider,
          model: p.model,
          status: p.status,
          ...(p.groupName ? { groupName: p.groupName } : {}),
        })),
        writtenFiles: pb.writtenFiles,
        failedFiles: pb.failedFiles,
        compileCheck: { ok: postCoderCompile.ok, brief: postCoderCompile.brief, timedOut: postCoderCompile.timedOut },
        note: parallelBuildSummaryNote(pb, execCtx.sessionId, scaffoldCreated) + scaffoldCorruptNote + compileNote,
      };
      toolResult = {
        parallelBuild: summary,
        ...toolResult,
        modifiedFiles: pb.writtenFiles,
        previewUrl: pb.previewUrl,
        deployedHtml: pb.deployedHtml,
      };
    } else {
      // Serial path (single-part / unparseable plan, or the parallel
      // build was cancelled): the main agent writes the files itself, so
      // the scaffold check cannot run yet — stash the plan and run the
      // same guarantee at turn end, after its writes have landed (see
      // the turn-end hook in handleOrchestratedChat).
      if (execCtx.sessionId) noteSerialScaffoldPlan(execCtx.sessionId, planText);
    }
  }

  // R1 M3 — every gated drive/job attempt spends a budget step,
  // success or failure: a failed action still cost a model round and
  // a worker round-trip, and the "n/40 browser actions" progress must
  // count it. (The live view below still needs a success — a failed
  // action shows no trustworthy page state to describe.)
  if (isBudgetedBrowserCall) {
    execCtx.browserDriveSteps = (execCtx.browserDriveSteps || 0) + 1;
  }

  // VISION-IN-THE-LOOP: after a successful driving action, describe what
  // the page looks like NOW and attach it FIRST to the tool result
  // (truncateToolOutput keeps the head, so it survives the cut). A failed
  // view never fails the turn — the tool result stands alone.
  if (BROWSER_DRIVE_TOOLS.has(callName) && execCtx.browserWork && !toolResult.error && toolResult.success !== false && !isTurnCancelledFor(execCtx)) {
    if ((execCtx.liveViewCount || 0) < LIVE_VIEW_MAX_PER_TURN && execCtx.liveSessionId) {
      const liveId = execCtx.liveSessionId;
      let liveElements: string | undefined;
      try {
        // BRW-M6: login detection was URL-only, so a sign-in page at a
        // non-login URL wasted vision calls (Gemini refuses, Gemma
        // retries, then text fallback). Fetch the live page text first
        // when the URL is not already a login URL, and pass it in —
        // reusing the fetched text as the describe source when it is
        // a login page, so the extra fetch is not wasted.
        let isLoginUrl = isLoginPage(execCtx.liveSessionUrl || '');
        let prefetchedPageText: string | null = null;
        if (!isLoginUrl) {
          try {
            const page = await livePageText(liveId);
            prefetchedPageText = page.text;
            isLoginUrl = isLoginPage(execCtx.liveSessionUrl || '', page.text);
          } catch { /* text unavailable — fall through to frame vision */ }
        }
        if (isTurnCancelledFor(execCtx)) throw new Error('cancelled');
        const [snapRes, secondaryRes] = await Promise.allSettled([
          getLiveSnapshot(liveId),
          isLoginUrl
            ? (prefetchedPageText !== null ? Promise.resolve({ text: prefetchedPageText }) : livePageText(liveId))
            : getLiveFrame(liveId),
        ]);
        if (snapRes.status === 'fulfilled') {
          liveElements = formatLiveElements(snapRes.value);
        }

        let attached = false;
        if (isLoginUrl && secondaryRes.status === 'fulfilled') {
          try {
            if (isTurnCancelledFor(execCtx)) throw new Error('cancelled');
            const page = secondaryRes.value as { text: string };
            const desc = await describeLivePageText(page.text, execCtx.browserWork.task, { ownerKey: execCtx.pairingId ?? undefined, googleSub: execCtx.googleSub ?? null });
            execCtx.liveViewCount = (execCtx.liveViewCount || 0) + 1;
            toolResult = { liveView: `(login page, described from page text — no screenshot sent) ${desc.text.slice(0, 1200)}`, ...(liveElements ? { liveElements } : {}), ...toolResult };
            if (execCtx.usageLedger) {
              addLlmStep(execCtx.usageLedger, { kind: 'vision', agent: 'vision', model: desc.model, tier: costTierOfModel(desc.model), promptTokens: 1000, completionTokens: estimateTokens(desc.text), estimated: true, note: 'live view after browser action (login page, text-described)' });
            }
            attached = true;
          } catch { /* text description failed — handled below, never by screenshot */ }
        }

        // R2-P3-S11-M5: a KNOWN login page whose text description
        // failed (or whose page-text fetch rejected) must never fall
        // through to frame vision — that sent the sign-in screenshot
        // to the vision chain, breaking the "never a screenshot"
        // invariant. Attach an honest note instead; the frame path
        // below runs only for non-login pages.
        if (!attached && isLoginUrl) {
          toolResult = { liveView: '(login page — could not describe from page text; no screenshot sent)', ...(liveElements ? { liveElements } : {}), ...toolResult };
          attached = true;
        }

        if (!attached && !isLoginUrl) {
          const frame = secondaryRes.status === 'fulfilled'
            ? (secondaryRes.value as { image: string })
            : await getLiveFrame(liveId).catch(() => null);
          const b64 = (frame?.image || '').replace(/^data:image\/\w+;base64,/, '');
          const byteLen = Math.floor(b64.length * 0.75);
          if (b64 && byteLen <= LIVE_VIEW_MAX_FRAME_BYTES && !isTurnCancelledFor(execCtx)) {
            try {
              const view = await describeLiveView(b64, execCtx.browserWork.task, { ownerKey: execCtx.pairingId ?? undefined, googleSub: execCtx.googleSub ?? null });
              execCtx.liveViewCount = (execCtx.liveViewCount || 0) + 1;
              if (view.text) {
                toolResult = { liveView: view.text.slice(0, 1200), ...(liveElements ? { liveElements } : {}), ...toolResult };
                attached = true;
              }
              if (view.text && execCtx.usageLedger) {
                addLlmStep(execCtx.usageLedger, { kind: 'vision', agent: 'vision', model: view.model, tier: costTierOfModel(view.model), promptTokens: view.usage?.prompt_tokens ?? 1000, completionTokens: view.usage?.completion_tokens ?? estimateTokens(view.text), estimated: !view.usage, note: 'live view after browser action' });
              }
            } catch {
              // Vision refused or failed (e.g. unlisted sign-in URL): fall back to DOM page text.
              try {
                if (isTurnCancelledFor(execCtx)) throw new Error('cancelled');
                const page = await livePageText(liveId);
                const desc = await describeLivePageText(page.text, execCtx.browserWork.task, { ownerKey: execCtx.pairingId ?? undefined, googleSub: execCtx.googleSub ?? null });
                execCtx.liveViewCount = (execCtx.liveViewCount || 0) + 1;
                toolResult = { liveView: `(described from page text — vision unavailable) ${desc.text.slice(0, 1200)}`, ...(liveElements ? { liveElements } : {}), ...toolResult };
                if (execCtx.usageLedger) {
                  addLlmStep(execCtx.usageLedger, { kind: 'vision', agent: 'vision', model: desc.model, tier: costTierOfModel(desc.model), promptTokens: 1000, completionTokens: estimateTokens(desc.text), estimated: true, note: 'live view after browser action (text fallback)' });
                }
                attached = true;
              } catch { /* fall through — preserve liveElements below */ }
            }
          }
        }
        if (!attached && liveElements) {
          toolResult = { liveElements, ...toolResult };
        }
      } catch {
        if (liveElements) toolResult = { liveElements, ...toolResult };
      }
    }
  }

  const durationSec = Math.max(0.1, Number(((Date.now() - startTime) / 1000).toFixed(1)));
  // H1/L13: `ok: false` (verify_live_preview) and `safe: false`
  // (detect_secrets) are failures too — see toolResultHasError.
  const hasError = toolResultHasError(callName, toolResult);
  const stepOutput = formatStepResultOutput(callName, toolResult, hasError);
  // H1/L13: when a tool fails without an `error`/`message`, the step
  // detail falls back to the failure brief built above, not the bare
  // input detail — otherwise the "(failed)" label has no reason.
  const errorSummary = strField(toolResult, 'error') || strField(toolResult, 'message')
    || ((callName === 'verify_live_preview' || callName === 'detect_secrets') && hasError && stepOutput ? stepOutput.split('\n')[0] : undefined)
    || mapped.detail;
  // Phase 5 — live progress for a long browser task: a gated drive/job
  // step shows where the task stands against its budget
  // ("14/40 browser actions") in the chat step detail — success or
  // failure, since the step was spent either way (R1 M3).
  const doneDetail = isBudgetedBrowserCall
    ? `${richInputDetail || mapped.detail} · ${browserTaskProgressText(execCtx.browserDriveSteps || 0, execCtx.browserTaskBudget)}`
    : (richInputDetail || mapped.detail);

  // Update the same step to "done" or "error"
  emitActionStep(
    sendEvent,
    mapped.kind,
    hasError ? `${mapped.label} (failed)` : mapped.label,
    hasError ? scrubKeyMaterial(errorSummary).slice(0, 600) : doneDetail,
    {
      id: stepId,
      status: hasError ? 'error' : 'done',
      toolName: callName,
      filePath: strField(toolResult, 'cleanPath') || mapped.filePath,
      durationSec,
      isError: hasError,
      output: stepOutput,
    }
  );

  // Emit structured real file modification events
  if (!hasError) {
    // Live browser: a browser_* tool opened/used a shared live session —
    // tell the frontend so the Browser tab can show its screencast.
    if (toolResult.liveSessionId) {
      sendEvent({
        type: 'live_browser',
        sessionId: toolResult.liveSessionId,
        url: strField(toolResult, 'liveSessionUrl') || mapped.detail,
        ...(toolResult.createdOnSecondary === true ? { createdOnSecondary: true } : {}),
      });
    }
    if (['write_to_file', 'fileWrite', 'replace_file_content', 'fileEdit', 'multi_replace_file_content'].includes(callName)) {
      const fp = (strField(toolResult, 'cleanPath') || (strField(toolResult, 'path') || mapped.filePath || '').replace(/^\/+/, '')).trim();
      if (fp) {
        sendEvent({
          type: 'file_modified',
          filePath: fp,
          action: callName.includes('write') || callName.includes('Write') ? 'created' : 'edited',
        });
      }
    } else if (callName === 'delete_file' || callName === 'fileDelete') {
      const fp = (mapped.filePath || '').replace(/^\/+/, '').trim();
      if (fp) sendEvent({ type: 'file_modified', filePath: fp, action: 'deleted' });
    } else if (callName === 'move' || callName === 'moveFile') {
      const fp = (strField(argsObj, 'DestinationPath') || strField(argsObj, 'destinationPath') || '').replace(/^\/+/, '').trim();
      if (fp) sendEvent({ type: 'file_modified', filePath: fp, action: 'moved' });
    } else if (Array.isArray(toolResult.modifiedFiles)) {
      for (const fp of toolResult.modifiedFiles) {
        if (typeof fp === 'string' || typeof fp === 'number') {
          sendEvent({ type: 'file_modified', filePath: String(fp), action: 'created' });
        }
      }
    } else if (callName === 'deploy_firebase') {
      sendEvent({ type: 'file_modified', filePath: 'firestore.rules', action: 'edited' });
    } else if (callName === 'cloudsql_update_schema') {
      const schemaPathVal = strField(toolResult, 'schemaPath');
      if (schemaPathVal) {
        const rel = path.relative(process.cwd(), schemaPathVal);
        sendEvent({ type: 'file_modified', filePath: rel || 'src/db/schema.ts', action: 'edited' });
      }
    }

    // If an HTML website/PWA file was written/edited via tool, trigger Live Preview immediately!
    const previewUrlStr = strField(toolResult, 'previewUrl');
    if (previewUrlStr) {
      sendEvent({
        type: "action",
        action: `✓ Live Preview updated (${previewUrlStr})`,
      });
      sendEvent({
        type: "preview_ready",
        url: previewUrlStr,
        html: toolResult.deployedHtml,
        sessionId: execCtx.sessionId,
        timestamp: Date.now(),
      });
    }
  }

  if ((callName === "generateImage" || callName === "generate_image" || callName === "generate_image_pollinations") && toolResult.imageUrl) {
    sendEvent({ type: "image", imageUrl: toolResult.imageUrl });
  }

  return toolResult;
}

// STEP 4 (P0): KNOWN_TOOL_NAMES deliberately still covers ALL 120
// serverTools, not just the 102 core tools. It gates the TEXT-JSON fallback
// (extractAndStripTextToolCalls), where the model may name a tool the
// declarations did not offer — the OpenAI path already behaved this way,
// and the 18 non-core tools keep working executors. Only the native
// declarations sent per call are trimmed (filterCoreTools).
const KNOWN_TOOL_NAMES = new Set(
  serverTools.map((t) => t.name).filter((n): n is string => Boolean(n))
);

// STEP 4 (P0): the OpenAI path's tool set is the shared CORE_TOOL_NAMES
// (geminiService.ts) — the Gemini path now sends exactly the same 96.
const OPENAI_CORE_TOOL_NAMES = CORE_TOOL_NAMES;

interface PendingQuestionEntry {
  resolve: (val: { answers: Record<string, string[]>; skipped?: boolean; notes?: string }) => void;
  timer: NodeJS.Timeout;
  /** Owner key of the pairing whose turn asked the question (S01 M-4,
   * R1): the answer route 403s any other pairing. */
  ownerKey: string;
  /** C04-L5: verified uid of the asking account — the same account
   * on a new pairing may answer its own question. */
  googleSub?: string | null;
  /** A20-M20: session/job the question belongs to, so a cancel of that
   * turn wakes it (foreign-session cancels must not). */
  sessionId?: string;
  jobId?: string;
}

const pendingQuestionResolvers = new Map<string, PendingQuestionEntry>();

/** A20-M20: resolve every pending ask_question that belongs to the
 * cancelled turn, so a turn parked on a question ends at once instead
 * of hanging up to the 120 s timeout. Scoped by session/job — another
 * pairing's question is never resolved by this turn's cancel. */
function cancelPendingQuestions(sessionId?: string, jobId?: string): void {
  for (const [questionId, entry] of [...pendingQuestionResolvers.entries()]) {
    if ((sessionId && entry.sessionId === sessionId) || (jobId && entry.jobId === jobId)) {
      clearTimeout(entry.timer);
      pendingQuestionResolvers.delete(questionId);
      clearPendingQuestionFromTurn(entry.sessionId, questionId);
      entry.resolve({ answers: {}, skipped: true, notes: 'Turn stopped.' });
    }
  }
}

/** A20-M23: is there a question still waiting for an answer from this
 * pairing's turn? The intent gate uses it as real mid-task state
 * (a bare "ok" after the agent asked a question continues the build). */
export function hasPendingQuestionForOwner(ownerKey: string): boolean {
  for (const entry of pendingQuestionResolvers.values()) {
    if (entry.ownerKey === ownerKey) return true;
  }
  return false;
}

/** Test hook (A20-M20): register a pending ask_question exactly as
 * buildExecCtx's onAskQuestion does, so a test can prove cancelTurn /
 * cancelJobTurn wakes it. Production code never calls this. */
export function registerPendingQuestionForTest(
  sessionId: string | undefined,
  jobId: string | undefined,
  ownerKey: string
): { questionId: string; promise: Promise<{ answers: Record<string, string[]>; skipped?: boolean; notes?: string }> } {
  const questionId = `q_test_${String(Date.now())}_${Math.random().toString(36).slice(2, 10)}`;
  const promise = new Promise<{ answers: Record<string, string[]>; skipped?: boolean; notes?: string }>((resolve) => {
    const timer = setTimeout(() => {
      if (pendingQuestionResolvers.delete(questionId)) {
        clearPendingQuestionFromTurn(sessionId, questionId);
        resolve({ answers: {}, skipped: true, notes: 'Timed out waiting for response.' });
      }
    }, 120000);
    timer.unref();
    pendingQuestionResolvers.set(questionId, { resolve, timer, ownerKey, sessionId, jobId });
  });
  return { questionId, promise };
}

/** Owner key recorded for a pending question, or null when there is no
 * such question. The answer route uses this to 403 a foreign pairing
 * without resolving (and therefore without consuming) the question. */
export function pendingQuestionOwner(questionId: string): string | null {
  return pendingQuestionResolvers.get(questionId)?.ownerKey ?? null;
}
export function pendingQuestionGoogleSub(questionId: string): string | null {
  return pendingQuestionResolvers.get(questionId)?.googleSub ?? null;
}

export function resolvePendingQuestion(
  questionId: string,
  payload?: { answers?: Record<string, string[]>; skipped?: boolean; notes?: string }
): boolean {
  const entry = pendingQuestionResolvers.get(questionId);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pendingQuestionResolvers.delete(questionId);
  clearPendingQuestionFromTurn(entry.sessionId, questionId);
  entry.resolve({
    answers: payload?.answers || {},
    skipped: Boolean(payload?.skipped),
    notes: payload?.notes || '',
  });
  return true;
}

function extractAndStripTextToolCalls(rawText: string): {
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  cleanedText: string;
} {
  if (!rawText) return { calls: [], cleanedText: '' };

  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let cleaned = rawText;

  const pushParsedCall = (item: unknown): void => {
    if (!isRecord(item)) return;
    const fnObj = isRecord(item.function) ? item.function : undefined;
    const fnName = strField(item, 'name') || (fnObj ? strField(fnObj, 'name') : undefined) || strField(item, 'tool');
    if (!fnName || !KNOWN_TOOL_NAMES.has(fnName)) return;
    let rawArgs: unknown = item.arguments ?? item.args ?? item.parameters ?? fnObj?.arguments ?? {};
    if (typeof rawArgs === 'string') {
      try {
        rawArgs = JSON.parse(rawArgs);
      } catch {
        rawArgs = {};
      }
    }
    calls.push({ name: fnName, args: isRecord(rawArgs) ? rawArgs : {} });
  };

  const tryParseToolJsonBlock = (candidate: string): boolean => {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const before = calls.length;
        parsed.forEach(pushParsedCall);
        return calls.length > before;
      }
      if (!isRecord(parsed)) return false;
      if (Array.isArray(parsed.tool_calls)) {
        const before = calls.length;
        parsed.tool_calls.forEach(pushParsedCall);
        return calls.length > before;
      }
      const parsedName = strField(parsed, 'name');
      if (parsedName && KNOWN_TOOL_NAMES.has(parsedName)) {
        pushParsedCall(parsed);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  };

  // 1. <tool_call>...</tool_call> or <function_call>...</function_call>
  cleaned = cleaned.replace(/<(?:tool_call|function_call)>([\s\S]*?)<\/(?:tool_call|function_call)>/gi, (full: string, inner: string) => {
    return tryParseToolJsonBlock(inner) ? '' : full;
  });

  // 2. Fenced ```json ... ``` or ``json ... `` blocks containing tool_calls or single known tool object
  cleaned = cleaned.replace(/`{2,3}(?:json)?\s*([\s\S]*?)`{2,3}/gi, (full: string, inner: string) => {
    if (!inner.includes('"tool_calls"') && !inner.includes('"arguments"') && !inner.includes('"name"')) {
      return full;
    }
    return tryParseToolJsonBlock(inner) ? '' : full;
  });

  // 3. Unfenced (or unclosed fenced) {"tool_calls": [...]} JSON object
  const toolCallsMatch = cleaned.match(/`{0,3}(?:json)?\s*\{\s*"tool_calls"\s*:/i);
  if (toolCallsMatch && typeof toolCallsMatch.index === 'number') {
    const startIdx = toolCallsMatch.index;
    const jsonStartIdx = cleaned.indexOf('{', startIdx);
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let endIdx = -1;
    for (let i = jsonStartIdx; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inStr = !inStr;
        continue;
      }
      if (!inStr) {
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            endIdx = i + 1;
            break;
          }
        }
      }
    }
    if (endIdx !== -1) {
      const slice = cleaned.slice(jsonStartIdx, endIdx);
      if (tryParseToolJsonBlock(slice)) {
        const after = cleaned.slice(endIdx).replace(/^\s*`{1,3}/, '');
        cleaned = (cleaned.slice(0, startIdx) + after).trim();
      }
    } else {
      // Truncated tool_calls JSON at end of stream: try salvaging complete { "name": ... } objects and strip raw JSON noise
      const tail = cleaned.slice(jsonStartIdx);
      const itemMatches = tail.match(/\{\s*"name"\s*:\s*"[^"]+"\s*,\s*"arguments"\s*:\s*\{[\s\S]*?\}\s*\}/g) || [];
      for (const itemStr of itemMatches) {
        tryParseToolJsonBlock(itemStr);
      }
      cleaned = cleaned.slice(0, startIdx).trim();
    }
  }

  // Clean up stray backtick artifacts left behind when models wrap tool JSON weirdly
  cleaned = cleaned
    .replace(/(?:^|\n)\s*`{1,3}\s*(?=\n|$)/g, '\n')
    .replace(/`{2,3}\s*$/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { calls, cleanedText: cleaned };
}

function getSafeStreamableText(rawText: string): string {
  // Prevent partial <tool_call> or ```json { "tool_calls" ... from flashing in UI while streaming
  let safe = rawText;
  const openTagIdx = safe.search(/<(?:tool_call|function_call)/i);
  if (openTagIdx !== -1 && !/<\/(?:tool_call|function_call)>/i.test(safe.slice(openTagIdx))) {
    safe = safe.slice(0, openTagIdx);
  }
  const jsonToolIdx = safe.search(/`{0,3}(?:json)?\s*\{\s*"tool_calls"\s*:/i);
  if (jsonToolIdx !== -1) {
    safe = safe.slice(0, jsonToolIdx);
  }
  const { cleanedText } = extractAndStripTextToolCalls(safe);
  return cleanedText
    .replace(/(?:^|\n)\s*`{1,3}\s*(?=\n|$)/g, '\n')
    .replace(/`{1,3}\s*$/g, '')
    .trimEnd();
}

// H31 (round-2): the action/build test shares the intent gate's verb list
// (TASK_VERBS) so the gate and the plan-first guard cannot drift apart —
// the guard used to miss make/change/remove/delete/move/rename/copy/
// generate/publish/test and Bengali পরিবর্তন/মুছে/সরাও/লিখো, so those
// prompts skipped planning. The small EXTRA set below keeps verbs this
// guard needs that the gate does not list (implement/modify/inspect/
// compile and their Bengali forms).
const ACTION_EXTRA_VERBS = /(ফিচার|যুক্ত|এ্যাড|অ্যাড|দেখো|চেক\s*কর|সার্চ|ফিক্স|\bimplement\b|\bmodify\b|\binspect\b|\bcompile\b|\bfeature\b)/i;

// R2 F-11: pure prose turns are not implementation turns — "write a
// poem / story / email / letter / essay" needs no plan, no team and
// no frontend-design gate, even though TASK_VERBS contains "write".
// The exemption only applies when the turn names no workspace/code
// artifact (file/site/code/page/app/...) — "write a blog post and
// publish it on my site" is still a build turn.
const PROSE_WRITE_RE =
  /\bwrite\b[^.?!]{0,80}?\b(a\s+|an\s+|the\s+)?(poem|poetry|story|email|letter|essay|note|message|blog\s+post|article|speech|song|lyrics)\b/i;
const WORKSPACE_ARTIFACT_RE =
  /\b(file|files|site|website|web\s*site|web\s*app|app|page|code|component|repo|project|shop|store|dashboard|landing|game|database|api|endpoint|button|form|layout|html|css|javascript|typescript|react|firebase|github|preview|pwa|script|function|folder|branch|package)\b|বানাও|বানান|তৈরি\s*করো|তৈরি\s*কর|ঠিক\s*করো|ঠিক\s*কর|পরিবর্তন|লিখো|এডিট|সাইট|অ্যাপ|কোড|ওয়েবসাইট|দোকান|গেম|ড্যাশবোর্ড/i;

// Exported for the round-2 verify/planner proof (test-r2-verify-planner.ts).
export function isActionOrBuildPrompt(promptText: string): boolean {
  const text = promptText || '';
  if (PROSE_WRITE_RE.test(text) && !WORKSPACE_ARTIFACT_RE.test(text)) return false;
  return TASK_VERBS.test(text) || ACTION_EXTRA_VERBS.test(text);
}

// R1 F-05 (S06): is this turn a front-end build? The prompt calls
// read_skill('frontend-design') mandatory for front-end builds
// (website, landing page, dashboard, store, portfolio, game, or any
// UI) — the plan-first guard enforces it for these prompts. English
// keywords are \b-bounded; Bengali stays substring (JS \b is
// ASCII-only), mirroring TASK_VERBS.
// R2 F-11 + S06 R2-F04: the bare keyword test over-triggered on
// backend-only turns that merely mention a shop/store/game ("add a
// shop API endpoint" was held to a frontend-design read). The
// strong front-end words (website/landing/dashboard/portfolio/UI/…)
// still match on their own; the weak words (store/shop/game) now
// need a front-end signal in the same prompt (page, UI, design, html,
// css, …).
// R3 F-04: the old backend veto was all-or-nothing — one backend word
// anywhere ("build a shop page with an API") defeated a clear
// front-end signal. The veto is gone from the weak branch: a
// front-end signal word present in the prompt IS the strong signal,
// so a backend mention alongside it no longer blocks the gate. A
// weak word with NO front-end signal ("add a shop API endpoint")
// still returns false.
// R3 S06-F02: "game"/গেম moved from the strong set to the weak set
// ("add a game API endpoint" no longer matches on its own), and the
// unconditional Bengali দোকান fallback is gone — দোকান/গেম now need
// a front-end signal too (Bengali পেজ/ডিজাইন/ওয়েবসাইট/সাইট or a
// Bengali build verb, or an English signal word), so "দোকানে পণ্যের
// দাম API দিয়ে আনো" (price lookup, no front-end word) is not a
// front-end build, while "দোকান বানাও" still is. R3 merge: "build" is
// an English signal word too (the English build verb, mirroring Bengali
// বানাও) — without it "build a game" has a weak noun and no signal, so
// the R2 F-11 expectation broke. "create"/"make" stay OUT: "create a
// store API" must stay backend-only. R4 H-1: "build" as a full signal
// re-opened the backend misroute ("build a game API" routed frontend),
// so it is now only a WEAK signal — it counts when the prompt names no
// backend noun, and a backend noun (api/endpoint/backend/database/
// server/…) beats it. A real front-end signal (page/design/html/…)
// still wins over a backend mention ("build a shop page with an API").
const FRONTEND_STRONG_RE =
  /(\b(website|web\s*site|landing|dashboard|portfolio|web\s*app|webpage|web\s*page|ui|user\s*interface)\b|ওয়েবসাইট|ড্যাশবোর্ড)/i;
const FRONTEND_WEAK_RE = /\b(store|shop|game)\b|গেম/i;
const FRONTEND_SIGNAL_RE =
  /\b(website|web\s*site|web\s*app|webpage|web\s*page|page|ui|user\s*interface|design|html|css|landing|responsive|frontend|front-end|component|layout|style|theme|screen|mobile)\b/i;
const FRONTEND_SIGNAL_BN_RE = /(পেজ|পেইজ|ডিজাইন|ওয়েবসাইট|সাইট|বানাও|বানান|তৈরি\s*করো|তৈরি\s*কর)/;
const FRONTEND_WEAK_BN_RE = /দোকান/;
// R4 H-1: the weak "build" signal and the backend nouns that beat it.
const FRONTEND_BUILD_VERB_RE = /\bbuild\b/i;
const BACKEND_SIGNAL_RE = /\b(api|endpoint|backend|database|server|rest|graphql)\b/i;
// RAM two-service (P05/P15): last intent-gated worker wake ping.
// Throttled so parallel-coder sub-turns (which re-enter
// handleOrchestratedChat) don't spam health checks.
let lastWorkerPingAtMs = 0;

export function isFrontendBuildPrompt(promptText: string): boolean {
  const text = promptText || '';
  if (FRONTEND_STRONG_RE.test(text)) return true;
  if (!(FRONTEND_WEAK_RE.test(text) || FRONTEND_WEAK_BN_RE.test(text))) return false;
  // A real front-end signal wins over a backend mention.
  if (FRONTEND_SIGNAL_RE.test(text) || FRONTEND_SIGNAL_BN_RE.test(text)) return true;
  // "build" alone is only a weak signal: it counts when no backend
  // noun is present ("build a game"), and loses to one ("build a game API").
  if (FRONTEND_BUILD_VERB_RE.test(text) && !BACKEND_SIGNAL_RE.test(text)) return true;
  return false;
}

// R1 F-05: the skill name a read_skill call asked for, from the tool
// args as the model emitted them (SkillName is canonical; the other
// spellings are defensive — the executor reads 'SkillName'). Null when
// the call listed skills or named none.
export function skillNameFromArgs(args: unknown): string | null {
  if (!isRecord(args)) return null;
  for (const key of ['SkillName', 'skillName', 'skill', 'name']) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim().toLowerCase();
  }
  return null;
}

function isCasualOrConversationalOnly(promptText: string): boolean {
  const trimmed = (promptText || '').trim();
  if (!trimmed) return false;
  // Never treat as casual if it contains URLs, file paths, code fences, or build/inspect keywords.
  // R2-P1-S11-L3: this used to inline its own copy of the URL/code test
  // with a trailing bare `|[/\\]`, which matched ANY "/" — the precise
  // pattern the M2 fix removed from the intent gate ("and/or", "yes/no",
  // "50/50", "12/25" all returned "not casual" here). It now shares
  // hasUrlOrCodeSignal from intentGate.ts, so the two slash rules
  // cannot drift apart again.
  if (hasUrlOrCodeSignal(trimmed)) {
    return false;
  }
  if (isActionOrBuildPrompt(trimmed)) {
    return false;
  }
  const clean = trimmed.toLowerCase().replace(/[!?.।,~`'"]+/g, '').trim();
  const greetingPattern = /^(hi+|hello+|hey+|helo+|yo+|hola|salam|assalamu\s*alaikum|nomoshkar|namaste|good\s*(morning|afternoon|evening|night)|thanks?|thank\s*you|thx|ok|okay|bye|goodbye|হাই|হ্যালো|হেলো|সালাম|আসসালামু\s*আলাইকুম|নমস্কার|কেমন\s*আছো|কেমন\s*আছেন|কি\s*খবর|কী\s*খবর|ভালো\s*আছো|ধন্যবাদ|শুভ\s*(সকাল|দুপুর|সন্ধ্যা|রাত্রি)|ঠিক\s*আছে|ওকে)$/i;
  if (greetingPattern.test(clean)) return true;

  // Short casual chat/intro questions (<= 6 words, no coding/workspace intent)
  const wordCount = clean.split(/\s+/).filter(Boolean).length;
  if (wordCount <= 6 && /^(who are you|what can you do|how are you|what is your name|তুমি কে|আপনি কে|কি করতে পারো|কী করতে পারো|তুমি কি পারো|পরিচয় দাও)/i.test(clean)) {
    return true;
  }
  return false;
}

function looksLikeUnfinishedNarration(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return false;
  return /(শুরু করব|যুক্ত করব|তৈরি করব|করছি|করব\.?$|প্রতিক্ষয়ে|আরেকটি টুল কল|I will now|Let me |Next,? I will|Starting tool)/i.test(trimmed.slice(-220));
}

function convertSchemaToJsonSchema(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema)) return { type: 'object', properties: {} };
  const mapType = (t: unknown): string => {
    if (t === undefined || t === null) return 'string';
    const s = typeof t === 'string' ? t.toUpperCase() : '';
    if (s === 'OBJECT' || t === Type.OBJECT) return 'object';
    if (s === 'ARRAY' || t === Type.ARRAY) return 'array';
    if (s === 'INTEGER' || t === Type.INTEGER) return 'integer';
    if (s === 'NUMBER' || t === Type.NUMBER) return 'number';
    if (s === 'BOOLEAN' || t === Type.BOOLEAN) return 'boolean';
    return 'string';
  };
  const outType = mapType(schema.type);
  const out: Record<string, unknown> = { type: outType };
  if (schema.description) out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (isRecord(schema.properties)) {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = convertSchemaToJsonSchema(v);
    }
    out.properties = props;
  } else if (outType === 'object') {
    out.properties = {};
  }
  if (schema.items) {
    out.items = convertSchemaToJsonSchema(schema.items);
  }
  if (Array.isArray(schema.required) && schema.required.length > 0) {
    out.required = schema.required;
  }
  return out;
}

export function toOpenAITools(declarations: FunctionDeclaration[]): Array<Record<string, unknown>> {
  // Pass3 C16-M5 parity with filterCoreTools: generate_image is
  // withheld while the shared FreeLLM backend is unconfigured, on
  // BOTH declaration paths (owner gating already happened upstream
  // in selectTurnTools/filterCoreTools).
  const imageBackendConfigured = Boolean((process.env.FREE_LLM_API_KEY || '').trim()
    && (process.env.FREE_LLM_API_URL || '').trim());
  return declarations
    .filter((fn) => fn.name && OPENAI_CORE_TOOL_NAMES.has(fn.name)
      && (fn.name !== 'generate_image' || imageBackendConfigured))
    .map((fn) => ({
      type: 'function',
      function: {
        name: fn.name,
        description: fn.description || '',
        parameters: convertSchemaToJsonSchema(fn.parameters),
      },
    }));
}

// Convert messages to standard OpenAI format for OpenRouter, Groq, Cerebras, Mistral, Grok, Custom
export function convertToOpenAIMessages(
  messages: unknown[],
  mode: string,
  systemOptions: SystemInstructionOptions = {},
  enrichedLastMessage?: string
): OpenAIMessage[] {
  const systemPrompt = getNexusSystemInstruction(mode, systemOptions);

  const messagesUnknown: unknown = messages;
  const safeMessages: unknown[] = Array.isArray(messagesUnknown) ? messagesUnknown : [];
  const formatted: OpenAIMessage[] = [{ role: 'system', content: systemPrompt }];
  for (let i = 0; i < safeMessages.length; i++) {
    const rawMsg = safeMessages[i];
    const m: Record<string, unknown> = isRecord(rawMsg) ? rawMsg : {};
    const role = strField(m, 'role') || '';
    const isLastUser = i === safeMessages.length - 1 && role !== 'model' && role !== 'assistant';
    const parts: unknown[] | undefined = Array.isArray(m.parts) ? (m.parts as unknown[]) : undefined;
    const firstPartText = parts && isRecord(parts[0]) ? strField(parts[0], 'text') : undefined;
    const text = isLastUser && enrichedLastMessage
      ? enrichedLastMessage
      : (firstPartText || strField(m, 'content') || '');
    if (text) {
      formatted.push({
        role: role === 'model' || role === 'assistant' ? 'assistant' : 'user',
        content: text
      });
    }
  }
  // STEP 3 (P0): hard cap — system prompt + the last HISTORY_WINDOW_TURNS
  // turns (default 12), so input tokens stop growing linearly with session
  // length. The handler windows the list first and prepends the rolling
  // summary; this cap also covers any other caller.
  const { dropped } = splitHistoryWindow(formatted.slice(1));
  if (dropped.length > 0) formatted.splice(1, dropped.length);
  // Condense long older assistant turns (beyond the last 6 messages) so
  // bulky code dumps from earlier turns do not inflate input tokens on every round.
  const condenseCutoff = Math.max(1, formatted.length - 6);
  for (let idx = 1; idx < condenseCutoff; idx++) {
    const entry = formatted[idx];
    if (entry.role === 'assistant' && typeof entry.content === 'string' && entry.content.length > 900) {
      entry.content = `${entry.content.slice(0, 750)}\n[... older reply condensed to save tokens ...]`;
    }
  }
  return formatted;
}

/** R2-P2-S01-M4 + R2-P3-S01-M2: the persisted OpenAI tail for a
 * checkpoint. The old mapping dropped each assistant message's
 * tool_calls while keeping the following role:'tool' messages, so a
 * boot-resumed turn sent orphaned tool messages strict providers
 * reject with a 400. Persist tool_calls so the tail round-trips —
 * arguments capped as valid JSON (never sliced mid-string: a large
 * write's arguments truncated at 2000 chars were unparseable and
 * strict providers rejected the resumed tail on every key).
 * Exported for tests. */
/** A04-M7: elide executed write_to_file argument bodies from the
 * in-memory history so later rounds do not resend every prior file
 * body. Keeps path + char count; the tool result records the outcome. */
/** B04-M2: repeat-detection key without retaining tool argument
 * bodies (file contents) in memory/checkpoint. Hashed keys also
 * round-trip through the disk sanitiser's 500-char cap, unlike the
 * old full-args keys whose counts silently reset after restart. */
export function toolCallCountKey(toolName: string, args: Record<string, unknown>): string {
  let serialized = '';
  try { serialized = JSON.stringify(args) ?? ''; } catch { serialized = ''; }
  return `${toolName}:${crypto.createHash('sha256').update(serialized).digest('hex').slice(0, 32)}`;
}

export function elideExecutedWriteArgs(messages: OpenAIMessage[]): void {
  const WRITE_TOOLS = new Set(['write_to_file', 'fileWrite', 'replace_file_content', 'fileEdit', 'multi_replace_file_content']);
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (!WRITE_TOOLS.has(tc.function.name)) continue;
        const args = String(tc.function.arguments ?? '');
        if (args.length <= 500) continue;
        let target = '';
        try {
          const parsed = JSON.parse(args) as Record<string, unknown>;
          target = String(parsed.TargetFile ?? parsed.filePath ?? parsed.path ?? '');
        } catch { /* keep empty target */ }
        tc.function.arguments = JSON.stringify({
          _elided: true,
          ...(target ? { TargetFile: target } : {}),
          _note: `Executed write arguments elided from history (${String(args.length)} chars); the file is on disk and the following tool result records the outcome.`,
        });
      }
    }
    // B04-L1: mere mention of a write tool in a long legitimate
    // summary must not truncate it — only tool-call-shaped content.
    if (typeof m.content === 'string' && m.content.length > 4000
      && /write_to_file|replace_file_content/.test(m.content)
      && (/"(?:name|tool)"\s*:\s*"(?:write_to_file|replace_file_content)"/.test(m.content)
        || m.content.includes('<tool_call>')
        || /```[\s\S]{2000,}```/.test(m.content))) {
      m.content = `${m.content.slice(0, 500)}\n…[executed write tool-call elided from history (${String(m.content.length)} chars); the file is on disk]`;
    }
  }
}

/** C04-L1: Gemini mirror of elideExecutedWriteArgs — elide executed
 * write-tool argument bodies from Gemini Content history (functionCall
 * parts + tool-call-shaped text) so long turns do not retain/resend
 * every file body. Exported for tests. */
export function elideGeminiWriteArgs(contents: unknown): void {
  if (!Array.isArray(contents)) return;
  const WRITE_TOOLS = new Set(['write_to_file', 'fileWrite', 'replace_file_content', 'fileEdit', 'multi_replace_file_content']);
  for (const content of contents) {
    if (!isRecord(content) || !Array.isArray(content.parts)) continue;
    for (const part of content.parts) {
      if (!isRecord(part)) continue;
      const fc = isRecord(part.functionCall) ? part.functionCall : null;
      if (fc && typeof fc.name === 'string' && WRITE_TOOLS.has(fc.name) && isRecord(fc.args)) {
        const serialized = JSON.stringify(fc.args);
        if (serialized.length > 500) {
          const target = String(fc.args.TargetFile ?? fc.args.filePath ?? fc.args.path ?? '');
          fc.args = {
            _elided: true,
            ...(target ? { TargetFile: target } : {}),
            _note: `Executed write arguments elided from history (${String(serialized.length)} chars); the file is on disk and the following tool result records the outcome.`,
          };
        }
      }
      if (typeof part.text === 'string' && part.text.length > 4000
        && /write_to_file|replace_file_content/.test(part.text)
        && (/\"(?:name|tool)\"\s*:\s*\"(?:write_to_file|replace_file_content)\"/.test(part.text)
          || part.text.includes('<tool_call>')
          || /```[\s\S]{2000,}```/.test(part.text))) {
        part.text = `${part.text.slice(0, 500)}\n…[executed write tool-call elided from history (${String(part.text.length)} chars); the file is on disk]`;
      }
    }
  }
}
/** Elide the SDK chat's internal history in place (runtime property;
 * getHistory() deep-copies, so it cannot be used for this). Guarded:
 * any shape mismatch is a no-op. */
function elideGeminiChatHistory(chat: unknown): void {
  try {
    const history = (chat as { history?: unknown } | null)?.history;
    elideGeminiWriteArgs(history);
  } catch { /* elision is best-effort */ }
}

export function openAiTailForCheckpoint(messages: readonly OpenAIMessage[]): PersistedOpenAIMessageSummary[] {
  return messages.slice(1).slice(-14).map((m) => ({
    role: m.role as PersistedOpenAIMessageSummary['role'],
    content: typeof m.content === 'string' ? m.content.slice(0, 2000) : null,
    ...(typeof m.tool_call_id === 'string' ? { tool_call_id: m.tool_call_id } : {}),
    ...(Array.isArray(m.tool_calls) && m.tool_calls.length > 0
      ? {
          tool_calls: m.tool_calls.slice(0, 16).map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: { name: tc.function.name, arguments: capPersistedToolCallArguments(String(tc.function.arguments ?? '')) },
          })),
        }
      : {}),
  }));
}

/** R2-P3-S01-M2: arguments a strict provider will accept — valid JSON
 * passes through, empty becomes '{}', and anything unparseable (a
 * legacy tail truncated mid-JSON) becomes a valid placeholder instead
 * of failing every key with a 400. */
function restoredToolCallArguments(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : '';
  if (!text.trim()) return '{}';
  try {
    JSON.parse(text);
    return text;
  } catch {
    return JSON.stringify({
      _truncated: true,
      _note: 'Tool arguments were truncated in the checkpoint; the following tool result records the outcome.',
    });
  }
}

/** R2-P2-S01-M4: sanitise a restored OpenAI tail into a payload shape
 * strict providers accept: drop leading/orphaned tool messages, drop
 * assistant messages with no content and no tool calls, and drop an
 * assistant tool_calls block whose tool results are incomplete (the
 * slice(-14) tail can cut mid-batch, and pre-fix tails have no
 * tool_calls at all). Exported for tests. */
export function sanitizeRestoredOpenAiTail(
  tail: readonly PersistedOpenAIMessageSummary[],
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  for (let i = 0; i < tail.length; i++) {
    const m = tail[i];
    if (m.role === 'tool') continue; // consumed with its assistant block below; a stray here is orphaned
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const ids = new Set(m.tool_calls.map((tc) => tc.id));
      const results: PersistedOpenAIMessageSummary[] = [];
      let j = i + 1;
      while (j < tail.length && tail[j].role === 'tool') {
        if (tail[j].tool_call_id && ids.has(tail[j].tool_call_id!)) results.push(tail[j]);
        j++;
      }
      const answered = new Set(results.map((r) => r.tool_call_id));
      if (m.tool_calls.every((tc) => answered.has(tc.id))) {
        out.push({
          role: 'assistant',
          content: m.content,
          tool_calls: m.tool_calls.map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: { name: tc.function.name, arguments: restoredToolCallArguments(tc.function.arguments) },
          })),
        });
        for (const r of results) {
          out.push({ role: 'tool', content: r.content, tool_call_id: r.tool_call_id });
        }
      } else if (typeof m.content === 'string' && m.content.trim()) {
        out.push({ role: 'assistant', content: m.content });
      }
      i = j - 1;
      continue;
    }
    if (m.role === 'assistant' && !(typeof m.content === 'string' && m.content.trim())) continue;
    if (typeof m.content !== 'string' || !m.content) continue;
    out.push({ role: m.role, content: m.content });
  }
  return out;
}

// S13-M4 (round-2): run_command / delete / move also write or destroy
// files, so they need a plan first (like write_to_file) and must mark the
// turn as mutated so verify-then-fix and the reviewer run.
const FILE_WRITE_TOOL_NAMES = new Set([
  'write_to_file',
  'fileWrite',
  'replace_file_content',
  'fileEdit',
  'multi_replace_file_content',
  'run_command',
  'bash',
  'delete_file',
  'delete_dir',
  'move',
  // R2-P2-S01-M2: type-aware move, symbol rename and structural
  // rewrite all mutate files — without these, plan-first never gated
  // them, mutation tracking missed them (no verify/reviewer, empty
  // checkpoint file list) and the read cache served pre-edit content.
  'move_file',
  'rename_symbol',
  'ast_grep_rewrite',
]);

// R4 M-1 + L-2: one shared answer to "did this tool call change files
// on disk, and which files?" — used by all four loop gates and by the
// OpenAI loop's noteToolCall, so the loops can never drift apart again.
//   - File tools are atomic: a refused/failed write changed nothing
//     (R3 F-01), so they count only on success.
//   - run_command/bash key on the executor's filesystem snapshot, not
//     the exit code: a command that writes files then fails still
//     counts as mutated, and a failed command that wrote nothing does
//     not. A daemon still counts as mutated (its writes land after the
//     executor's 800 ms snapshot window). When the executor reports no
//     snapshot (refused before execution), the old exit-code gate applies.
//   - The mutated file path falls back through the arg spellings each
//     tool uses, so deletes (TargetFile) and moves (DestinationPath)
//     and directory deletes (DirectoryPath) join mutatedFiles just
//     like writes do — the reviewer LARGE_DIFF_FILES gate and the
//     checkpoint "files written" lists see them in both loops.
export function mutatedFilePathForToolCall(toolName: string, toolResult: unknown, args: unknown): string | null {
  const res = isRecord(toolResult) ? toolResult : null;
  const clean = res ? strField(res, 'cleanPath') : undefined;
  if (clean) return clean;
  if (!isRecord(args)) return null;
  // R2-P2-S01-M2: rename_symbol names its file `File`, ast_grep_rewrite
  // its target `SearchPath` (a file or directory; omitted means the
  // session project, recorded as '.' so reads under it stale).
  if (toolName === 'ast_grep_rewrite') return strField(args, 'SearchPath') || '.';
  for (const key of ['TargetFile', 'filePath', 'path', 'file', 'File', 'DestinationPath', 'destinationPath', 'DirectoryPath', 'dirPath']) {
    const v = strField(args, key);
    if (v) return v;
  }
  return null;
}

// A19-M5: tools that mutate the session project without being file
// writes (install rewrites package.json/lock/node_modules, image
// generation writes session assets, import/deploy write project files).
// Separate from FILE_WRITE_TOOL_NAMES so plan-first gating is unchanged;
// mutation tracking (verificationDone/reviewed reset) uses this set.
const MUTATION_TOOL_NAMES = new Set([
  ...FILE_WRITE_TOOL_NAMES,
  'install_applet_package', 'installPackage', 'install_applet_dependencies',
  'generate_image', 'generateImage', 'generate_image_pollinations',
  'github_import', 'import_github_repo', 'deploy_firebase', 'cloudsql_update_schema',
]);

export function toolCallMutation(toolName: string, toolResult: unknown, args: unknown): { mutated: boolean; files: string[] } {
  const res = isRecord(toolResult) ? toolResult : {};
  if (!MUTATION_TOOL_NAMES.has(toolName)) {
    // Result-flag contract: any successful tool reporting changed files
    // counts as a mutation, whatever its name.
    if (!res.error && res.success !== false) {
      const reported = [...(Array.isArray(res.changedFiles) ? res.changedFiles : []),
        ...(Array.isArray(res.modifiedFiles) ? res.modifiedFiles : [])]
        .filter((f): f is string => typeof f === 'string' && f.length > 0);
      if (reported.length > 0) return { mutated: true, files: [...new Set(reported)] };
    }
    return { mutated: false, files: [] };
  }
  if (toolName === 'run_command' || toolName === 'bash') {
    const changed = Array.isArray(res.changedFiles)
      ? res.changedFiles.filter((f): f is string => typeof f === 'string')
      : null;
    if (changed !== null) {
      return { mutated: changed.length > 0 || res.status === 'running_in_background', files: changed };
    }
    return { mutated: !res.error && res.success !== false, files: [] };
  }
  if (res.error || res.success === false) return { mutated: false, files: [] };
  // R2-P3-S01-M1: the precise-edit executors report EVERY file they
  // changed in changedFiles (rename/move update importers across the
  // program; a rewrite touches every matched file). Recording only
  // the one arg target left importer reads serving pre-edit content
  // from the read cache and checkpoint file lists incomplete. The
  // paths are rootDir-relative (session-relative for session work,
  // workspace-relative for ast_grep_rewrite) — recordBatchMutations
  // normalises them exactly like arg paths, so they compare equal to
  // read targets either way.
  if (toolName === 'rename_symbol' || toolName === 'move_file' || toolName === 'ast_grep_rewrite') {
    // A skipped/unavailable rewrite changed nothing — its failure
    // shapes carry neither error nor success:false, so without this
    // a no-op rewrite marked the turn mutated and checkpointed a
    // phantom file ('.' when SearchPath was omitted).
    if (toolName === 'ast_grep_rewrite' && (res.skipped === true || res.available === false)) {
      return { mutated: false, files: [] };
    }
    const changed = Array.isArray(res.changedFiles)
      ? res.changedFiles.filter((f): f is string => typeof f === 'string' && f.length > 0)
      : null;
    if (changed !== null) {
      if (changed.length === 0) {
        // Executor-confirmed no-op (zero matches / nothing applied).
        // An unconfirmed rewrite with candidates reports them in
        // changedFiles, so empty here really means nothing changed —
        // unless applied says otherwise, in which case fall back to
        // the arg target rather than lose the mutation.
        if (!(typeof res.applied === 'number' && res.applied > 0)) {
          return { mutated: false, files: [] };
        }
      } else {
        const files = [...new Set(changed)];
        // The move SOURCE is gone from its old path: a later read of
        // it must not answer pre-move content. (changedFiles already
        // names it in rootDir-relative form; the arg spelling covers
        // cross-world moves where the two forms differ.)
        if (toolName === 'move_file' && isRecord(args)) {
          const src = strField(args, 'SourcePath') || strField(args, 'sourcePath');
          if (src && !files.includes(src)) files.push(src);
        }
        return { mutated: true, files };
      }
    }
    // No changedFiles reported (legacy/test shapes): arg-target rule.
  }
  const fp = mutatedFilePathForToolCall(toolName, toolResult, args);
  const files = fp ? [fp] : [];
  // R2-P3-S01-M1: plain `move` likewise records its source path.
  if ((toolName === 'move' || toolName === 'move_file') && isRecord(args)) {
    const src = strField(args, 'SourcePath') || strField(args, 'sourcePath');
    if (src && !files.includes(src)) files.push(src);
  }
  return { mutated: true, files };
}

// R2 N3: in-batch dedupe must not answer a re-read with stale pre-write
// content. The duplicate map is built from the whole batch before
// execution, so [view_file(X), write_to_file(X, new), view_file(X)]
// answered the second view from the FIRST view's result — the model
// then believed X still held the old content and could repair on that
// basis. Only a read whose target was mutated AFTER its first call in
// the same batch is affected; pure duplicates (no intervening mutation)
// still answer from the first call's result.
const STALE_SENSITIVE_READ_TOOLS = new Set(['view_file', 'fileRead', 'grep_search', 'read_multiple_files', 'list_dir']);

/** Normalize a model-supplied file path the way resolveSafePath re-roots
 * it (bare + bare `projects/<file>` → `projects/<session>/…`), so a
 * write and a later read of the same file compare equal whatever
 * spelling the model used in each call. Idempotent on already-normalized
 * paths. Exported for tests. */
export function normalizeBatchFilePath(raw: string, sessionId: string | undefined): string {
  let cleaned = (raw || '').trim();
  // A genuine filesystem-absolute path under the workspace relativizes;
  // a workspace-rooted path ('/projects/<session>/…', the AbsolutePath
  // spelling view_file takes) only loses its leading slash — treating
  // it as filesystem-absolute would relativize it against the temp cwd
  // ('../../projects/…') and it would never match a mutated file.
  if (path.isAbsolute(cleaned) && cleaned.startsWith(process.cwd() + path.sep)) {
    cleaned = path.relative(process.cwd(), cleaned);
  }
  cleaned = cleaned.replace(/^[/\\]+/, '').replace(/\\/g, '/');
  // R5 N1: normalize `.` / `..` segments before the re-root decision,
  // so `pages/../x` and `pages/../..` are judged by where they really
  // point — the executor (resolveSafePath) normalizes the same way.
  cleaned = path.posix.normalize(cleaned);
  const safe = sessionId ? projectDirStem(sessionId) : '';
  // R3 N2/N3: '.' is the session dir itself once reads re-root — a
  // workspace-wide grep / bare list_dir over '.' must normalize to the
  // session dir (not 'projects/<session>/.'), or the overlap check in
  // duplicateReadIsStale would never match a file under it.
  if (cleaned === '.') return safe ? `projects/${safe}` : '.';
  if (safe) {
    const bareProjects = /^projects\/([^/]+)$/.exec(cleaned);
    // R3 N3: `projects/<session>` already IS this session's dir — the
    // bare-projects rule would otherwise re-root it a second time
    // ('projects/<session>/<session>'), so a list_dir/grep over the
    // session dir itself would never match a mutation under it.
    if (bareProjects) {
      if (bareProjects[1] === safe) return cleaned;
      return `projects/${safe}/${bareProjects[1]}`;
    }
    // R5 N1/N3: the executor re-roots EVERY relative path into the
    // session now, so the normaliser must too — otherwise a duplicate
    // grep/list over a multi-segment dir would be judged against a
    // directory the executor never searched. Paths that already name
    // a session dir are left alone; escapes (`../x`) are left alone
    // as well, matching the executor, which refuses them instead of
    // re-rooting them.
    if (cleaned !== '..' && !cleaned.startsWith('../') && !cleaned.startsWith('projects/')) {
      return `projects/${safe}/${cleaned}`;
    }
  }
  return cleaned;
}

/** The (normalized) file(s) a read call answers from, or null for non-read
 * calls / calls without a path. view_file takes AbsolutePath or
 * filePath; TargetFile/path/file are accepted for the same reason
 * mutatedFilePathForToolCall accepts every spelling. grep_search reads
 * through its SearchPath (a file or a directory; '.' when omitted —
 * the whole workspace, so any in-batch mutation stales it).
 * read_multiple_files reads its FilePaths list — the return is a list,
 * stale if ANY listed file was mutated. list_dir reads its directory —
 * stale if any file under it was mutated, mirroring the grep_search
 * directory-overlap rule. R3 N2: reads now re-root into the session
 * exactly like writes (the R2 comment here claimed the executor
 * resolved reads WITHOUT a session id — no longer true), so the target
 * is normalized WITH the session id, matching the mutated side
 * recorded by recordBatchMutations. Exported for tests. */
export function readTargetForToolCall(toolName: string, args: unknown, sessionId?: string): string | string[] | null {
  if (!isRecord(args)) return null;
  if (toolName === 'grep_search') {
    return normalizeBatchFilePath(strField(args, 'SearchPath') || '.', sessionId);
  }
  if (!STALE_SENSITIVE_READ_TOOLS.has(toolName)) return null;
  if (toolName === 'read_multiple_files') {
    const rawPaths = Array.isArray(args.FilePaths) ? args.FilePaths : (Array.isArray(args.filePaths) ? args.filePaths : []);
    const paths = rawPaths.filter((p): p is string => typeof p === 'string');
    if (paths.length === 0) return null;
    return paths.map((p) => normalizeBatchFilePath(p, sessionId));
  }
  if (toolName === 'list_dir') {
    return normalizeBatchFilePath(strField(args, 'DirectoryPath') || strField(args, 'dirPath') || '.', sessionId);
  }
  for (const key of ['AbsolutePath', 'filePath', 'TargetFile', 'path', 'file']) {
    const v = strField(args, key);
    if (v) return normalizeBatchFilePath(v, sessionId);
  }
  return null;
}

/** True when a duplicate read must re-execute instead of answering from
 * its first call's result: its target was mutated by an earlier call in
 * the same batch AFTER the first call ran (mutatedAt maps normalized
 * path → batch index of the latest mutation). A mutation at or before
 * the first call's index is already reflected in the first result, so
 * the duplicate is still safe to answer from cache. Overlap counts, not
 * just equality: a grep over a directory is staled by a write to any
 * file under it, and a workspace-wide grep (target '.') by any write.
 * R3 N3: the target may be a list (read_multiple_files) — stale if ANY
 * listed file was mutated. Exported for tests. */
export function duplicateReadIsStale(firstIndex: number, target: string | string[] | null, mutatedAt: ReadonlyMap<string, number>): boolean {
  if (target === null) return false;
  const targets = Array.isArray(target) ? target : [target];
  for (const t of targets) {
    for (const [mutated, mutatedIndex] of mutatedAt) {
      if (mutatedIndex <= firstIndex) continue;
      // R2-P2-S01-L3: symmetric overlap — a mutated ANCESTOR directory
      // (delete_dir / move destination) stales reads under it too.
      if (mutated === t || mutated.startsWith(`${t}/`) || t.startsWith(`${mutated}/`) || t === '.') return true;
    }
  }
  return false;
}

/** Record the files one executed batch call mutated, keyed by batch
 * index, for the R2 N3 stale-duplicate check. Covers the file tools
 * (via toolCallMutation) and parallel-build modifiedFiles. */
function recordBatchMutations(mutatedAt: Map<string, number>, toolName: string, toolResult: unknown, args: unknown, callIndex: number, sessionId: string | undefined): void {
  const mutation = toolCallMutation(toolName, toolResult, args);
  if (mutation.mutated) {
    for (const f of mutation.files) mutatedAt.set(normalizeBatchFilePath(f, sessionId), callIndex);
  }
  const res = isRecord(toolResult) ? toolResult : null;
  if (res && !res.error && res.success !== false && Array.isArray(res.modifiedFiles)) {
    for (const f of res.modifiedFiles) {
      if (typeof f === 'string') mutatedAt.set(normalizeBatchFilePath(f, sessionId), callIndex);
    }
  }
}

const PARALLEL_SAFE_READ_TOOLS = new Set([
  'view_file', 'fileRead', 'list_dir', 'grep_search', 'find_by_name',
  'read_multiple_files', 'analyze_project', 'git_status', 'git_diff',
  'compute_file_diff', 'file_grep', 'ast_grep_search', 'read_memory',
  'web_search', 'read_page', 'search_web', 'webFetch',
  // B10-M7: github_issues is NOT here — its write actions
  // (comment/close/reopen/labels) were prefetched in parallel.
  'github_repos', 'github_file', 'github_prs', 'github_code_search', 'detect_secrets',
]);

/** R2-P2-S01-M1: length of the LEADING run of parallel-safe reads in a
 * tool batch — the only run that may be prefetched. Prefetching runs
 * after a barrier (write / ask_question / any non-read) executed those
 * reads before the barrier ran, so a view after a write in the same
 * batch returned pre-write content. Later runs execute sequentially in
 * batch order. Exported for tests. */
export function parallelPrefetchRunLength(toolNames: readonly (string | undefined)[]): number {
  let n = 0;
  while (n < toolNames.length && toolNames[n] !== undefined && PARALLEL_SAFE_READ_TOOLS.has(toolNames[n]!)) n++;
  return n;
}

const CROSS_ROUND_CACHEABLE_TOOLS = new Set([
  'view_file', 'fileRead', 'list_dir', 'grep_search', 'find_by_name',
  'read_multiple_files', 'analyze_project', 'file_grep', 'ast_grep_search',
  'read_skill',
]);

interface InTurnCacheEntry {
  seq: number;
  target: string | string[] | null;
  summary: Record<string, unknown>;
}

/** Per-turn cache for unchanged file/directory reads and already-loaded skills.
 * Invalidates affected targets automatically whenever any tool mutates a file.
 * Exported for unit tests. */
export function createInTurnReadCache(sessionId?: string) {
  let seq = 0;
  const mutatedAt = new Map<string, number>();
  const cache = new Map<string, InTurnCacheEntry>();

  const targetFor = (toolName: string, args: unknown): string | string[] | null => {
    if (toolName === 'read_skill') return null;
    if (toolName === 'analyze_project') return '.';
    if (toolName === 'find_by_name') {
      const dir = isRecord(args) ? (strField(args, 'SearchDirectory') || strField(args, 'DirectoryPath') || strField(args, 'path')) : '';
      return dir ? normalizeBatchFilePath(dir, sessionId) : '.';
    }
    if (toolName === 'file_grep' || toolName === 'ast_grep_search') {
      const dir = isRecord(args) ? (strField(args, 'SearchPath') || strField(args, 'DirectoryPath') || strField(args, 'path')) : '';
      return dir ? normalizeBatchFilePath(dir, sessionId) : '.';
    }
    return readTargetForToolCall(toolName, args, sessionId);
  };

  // B21-L4: canonical read_skill args — every alias shape the
  // executor accepts (SkillName/skillName/skill/name + offset)
  // fingerprints identically.
  const canonicalArgs = (toolName: string, args: unknown): unknown => {
    if (toolName !== 'read_skill' || !isRecord(args)) return args;
    const name = String(args.SkillName || args.skillName || args.skill || args.name || '').trim().toLowerCase();
    const rawOffset = Number(args.SkillOffset ?? args.skillOffset ?? args.offset) || 0;
    const offset = Number.isFinite(rawOffset) ? Math.trunc(rawOffset) : rawOffset;
    return { SkillName: name, SkillOffset: offset };
  };
  const skillNameOf = (args: unknown): string =>
    isRecord(args) ? String(args.SkillName || args.skillName || args.skill || args.name || '').trim() : '';

  return {
    get(toolName: string, args: unknown): Record<string, unknown> | null {
      if (!CROSS_ROUND_CACHEABLE_TOOLS.has(toolName)) return null;
      if (toolName === 'read_skill' && skillNameOf(args).toLowerCase() === 'list') {
        return null;
      }
      const fp = toolCallFingerprint({ name: toolName, args: canonicalArgs(toolName, args) });
      const entry = cache.get(fp);
      if (!entry) return null;
      if (entry.target !== null && duplicateReadIsStale(entry.seq, entry.target, mutatedAt)) {
        cache.delete(fp);
        return null;
      }
      return entry.summary;
    },
    set(toolName: string, args: unknown, toolResult: unknown): void {
      if (!CROSS_ROUND_CACHEABLE_TOOLS.has(toolName)) return;
      if (!isRecord(toolResult) || toolResult.error || toolResult.success === false) return;
      if (toolName === 'read_skill') {
        const sName = skillNameOf(args);
        if (!sName || sName.toLowerCase() === 'list') return;
        // C21-M5: never cache a STOP stub / empty page — the retry it
        // instructs must actually re-read, not hit a false "already
        // loaded" summary.
        if (!isRealPlanResult('read_skill', toolResult)) return;
        const fp = toolCallFingerprint({ name: toolName, args: canonicalArgs(toolName, args) });
        cache.set(fp, {
          seq,
          target: null,
          summary: {
            cachedFromEarlierRound: true,
            skill: sName,
            note: `Skill '${sName}' was already loaded earlier in this turn — follow its instructions already in context above without re-reading.`,
          },
        });
        return;
      }
      const fp = toolCallFingerprint({ name: toolName, args });
      const target = targetFor(toolName, args);
      cache.set(fp, {
        seq,
        target,
        summary: {
          cachedFromEarlierRound: true,
          path: target,
          note: `Unchanged ${toolName} result already read earlier in this turn — reuse the content already in context above instead of re-reading.`,
        },
      });
    },
    noteMutation(toolName: string, toolResult: unknown, args: unknown): void {
      seq++;
      recordBatchMutations(mutatedAt, toolName, toolResult, args, seq, sessionId);
    },
  };
}

// R3 F-09 + R4 L-6: is this 400/422 a generic parameter rejection of
// stream_options/include_usage? R3 took the retry on any generic
// parameter phrasing, but a 400 about a genuinely bad parameter (e.g.
// a bad `model` value) also matches that phrasing, dropped
// stream_options, and wasted one fetch per key. The generic phrase
// must now sit next to stream_options/include_usage (within 80 chars
// either side) — a rejection that names the field outright is already
// caught by the caller's /stream_options|include_usage/ test. Cost of
// the tightening: a provider whose generic rejection never names any
// field no longer retries once here; it falls through to key/model
// rotation as before F-09, which is still self-healing. Exported for tests.
export function isStreamOptionsParamRejection(status: number, msg: string): boolean {
  if (status !== 400 && status !== 422) return false;
  const match = /unknown parameter|invalid (parameter|option)|unsupported (parameter|option)|unrecognized parameter|unexpected parameter/i.exec(msg);
  if (!match) return false;
  const window = msg.slice(Math.max(0, match.index - 80), match.index + match[0].length + 80);
  return /stream_options|include_usage/i.test(window);
}

// --- Performance loops: plan-first / verify-then-fix / reviewer / briefs ---
// Plan steps that satisfy the plan-first gate (any one before the first write).
const PLAN_TOOLS = new Set(['omo_coordinate', 'ask_question', 'plan', 'read_skill']);

// H35 (round-2): plan-first was satisfied by the tool NAME alone — calling
// omo_coordinate/read_skill/plan/ask_question counted even when it errored,
// listed skills, or returned nothing. A plan step counts only on a
// successful, non-empty result:
//   omo_coordinate — coordinationPhases with at least one phase (the static
//     fallback still counts: it is a plan, just a cheap one);
//   read_skill — a real skill (instructions text), not 'list', not an error;
//   plan — success with at least one step;
//   ask_question — answers actually arrived (not skipped, not unwired).
// Exported for the round-2 verify/planner proof (test-r2-verify-planner.ts).
export function isRealPlanResult(toolName: string, toolResult: Record<string, unknown>): boolean {
  if (typeof toolResult.error === 'string') return false;
  if (toolName === 'omo_coordinate') {
    const phases = toolResult.coordinationPhases;
    return Array.isArray(phases) && phases.length > 0;
  }
  if (toolName === 'read_skill') {
    const instructions = toolResult.instructions;
    if (typeof instructions !== 'string' || instructions.trim().length === 0) return false;
    // B21-H1: the STOP stub (fullTextIncluded:false with a pointer)
    // is not a real skill read — it must not satisfy the plan /
    // frontend-design gate. Inline-only skills have no pointer and
    // their instructions are the full text, so they still count.
    if (toolResult.fullTextIncluded === false
      && /server\/agent\/skills\//.test(instructions)) return false;
    if (instructions.startsWith('STOP —')) return false;
    // C21-M4: an empty/overflow page (pageChars 0) is not a read.
    if (typeof toolResult.pageChars === 'number' && toolResult.pageChars <= 0) return false;
    return true;
  }
  if (toolName === 'plan') {
    return toolResult.success === true && Array.isArray(toolResult.steps) && toolResult.steps.length > 0;
  }
  if (toolName === 'ask_question') {
    return Array.isArray(toolResult.answers) && toolResult.answers.length > 0 && toolResult.skipped !== true;
  }
  return false;
}
// Short-brief discipline: tool results are truncated to this many chars
// before entering model context (override with TOOL_RESULT_MAX_CHARS).
// L8: Number.isFinite guard with fallback (mirror
// AGENT_LOOP_MAX_OUTPUT_TOKENS just below it) — a non-numeric env value
// used to become NaN and truncate every tool result to nothing.
const _toolResultMaxChars = Number(process.env.TOOL_RESULT_MAX_CHARS || 2400);
const TOOL_RESULT_MAX_CHARS = Number.isFinite(_toolResultMaxChars) && _toolResultMaxChars > 0 ? Math.floor(_toolResultMaxChars) : 2400;
// STEP 10 (P1): per-round output cap for the two main agent loops —
// buildPayload (OpenAI-compatible path) sets max_tokens and the Gemini
// loop sets maxOutputTokens. One round must be able to emit a whole
// single-file site (~30 KB of code ≈ 8k tokens), so the default is 8192;
// the 16-round worst case is then bounded at 16 × 8192 ≈ 131k output
// tokens per turn instead of unbounded. Override with
// AGENT_LOOP_MAX_OUTPUT_TOKENS (e.g. lower it for a provider whose free
// models cap completion below 8192).
const _loopMaxOut = Number(process.env.AGENT_LOOP_MAX_OUTPUT_TOKENS || 8192);
// RAM S14: clamp the env override to a sane ceiling — an operator typo
// (or a huge value) must not re-open unbounded per-round accumulation.
export const AGENT_LOOP_MAX_OUTPUT_TOKENS_CEILING = 32768;
const AGENT_LOOP_MAX_OUTPUT_TOKENS = Number.isFinite(_loopMaxOut) && _loopMaxOut > 0 ? Math.min(AGENT_LOOP_MAX_OUTPUT_TOKENS_CEILING, Math.floor(_loopMaxOut)) : 8192;

// RAM S14 (R06-5): per-round stream accumulation ceiling for both main
// loops. Honest providers are bounded by max_tokens above (~30-60 KB a
// round), so 2 MB of accumulated text+reasoning+tool args, a 256 KB
// single SSE line, and 8 MB of raw stream bytes (matching the router
// twin, ROUTER_STREAM_MAX_BYTES) never bite a well-behaved provider —
// they only stop a buggy/dishonest one streaming without bound for the
// 120 s round window. On breach the round aborts cleanly with a
// model-failure error (router/llmClient capped-twin behaviour), never
// executing a half-accumulated tool call.
export const STREAM_ROUND_MAX_BYTES = 2 * 1024 * 1024;
export const STREAM_LINE_MAX_BYTES = 256 * 1024;
export const STREAM_ROUND_RAW_MAX_BYTES = 8 * 1024 * 1024;

export interface RoundStreamBudget {
  readonly usedBytes: number;
  readonly exceeded: boolean;
  readonly message: string;
  /** Count `text` BEFORE appending it; false = ceiling breached, do not append. */
  add(text: string): boolean;
  addBytes(bytes: number): boolean;
}

export function createRoundStreamBudget(maxBytes: number = STREAM_ROUND_MAX_BYTES): RoundStreamBudget {
  let used = 0;
  let exceeded = false;
  const message = streamCeilingMessage(maxBytes);
  const addBytes = (bytes: number): boolean => {
    if (exceeded) return false;
    if (used + bytes > maxBytes) { exceeded = true; return false; }
    used += bytes;
    return true;
  };
  return {
    get usedBytes() { return used; },
    get exceeded() { return exceeded; },
    message,
    addBytes,
    add: (text: string) => addBytes(Buffer.byteLength(text, 'utf8')),
  };
}

export function streamCeilingMessage(maxBytes: number): string {
  const size = maxBytes >= 1024 * 1024 ? `${String(Math.round(maxBytes / 1024 / 1024))} MB` : `${String(Math.round(maxBytes / 1024))} KB`;
  return `Model stream exceeds the ${size} per-round size cap`;
}

export function streamCeilingError(maxBytes: number = STREAM_ROUND_MAX_BYTES): Error & { status: number } {
  const err = new Error(streamCeilingMessage(maxBytes)) as Error & { status: number };
  err.status = 502;
  return err;
}

// RAM S14: preview coalescing — rebuilding committed+safe(roundText)
// per chunk is O(n^2) allocation churn on a long round. Emit the first
// preview immediately, then at most every 100 ms or 16 KB of growth;
// the post-round committed-text event always carries the full text, so
// no preview content is lost, only intermediate repaints.
export const STREAM_PREVIEW_MIN_INTERVAL_MS = 250; // B14-M7: cumulative-text events at 10fps were O(n^2) SSE bytes
export const STREAM_PREVIEW_MIN_GROWTH_CHARS = 4 * 1024; // C14-M4
export function createStreamPreviewCoalescer(
  minIntervalMs: number = STREAM_PREVIEW_MIN_INTERVAL_MS,
  minGrowthChars: number = STREAM_PREVIEW_MIN_GROWTH_CHARS,
): { shouldEmit(roundTextLength: number, now?: number): boolean } {
  let lastAt = -1;
  let lastLength = 0;
  return {
    shouldEmit(roundTextLength: number, now: number = Date.now()): boolean {
      // C14-M4: emit only when BOTH interval and growth thresholds pass
      // (was either) — cumulative-text events were O(n^2) at 4/s.
      if (lastAt >= 0 && (now - lastAt < minIntervalMs || roundTextLength - lastLength < minGrowthChars)) return false;
      lastAt = now;
      lastLength = roundTextLength;
      return true;
    },
  };
}
// Max repair rounds shared by the verify-then-fix loop and the reviewer pass.
// R1 M5: the sharing is DELIBERATE — a repair round is a repair round,
// whoever asked for it (a verify failure or a reviewer rejection), so one
// budget covers both. What is counted separately is verifyFailures
// (verifyEscalation.ts): the escalation decision keys on consecutive
// verify failures, never on this shared repair budget. A repair round is
// counted only when a repair brief is actually dispatched; an unanswered
// brief (repairBriefOutstanding) is never re-counted as a new failure.
// The cap itself lives in verifyEscalation.ts (MAX_REPAIR_ROUNDS = 3,
// with TURN_REPAIR_MAX_OUTPUT_TOKENS and TURN_MAX_MS beside it) — the
// single change point, imported here so the two can never drift apart.
// Every dispatch site runs repairBudgetCheck (rounds + escalation +
// tokens + wall clock + the 3rd-round deterministic-only gate) before
// dispatching; see the per-loop checkRepairBudget closures.

// STEP 8 (P1) — conditional reviewer. The reviewer pass costs 1 extra model
// call + a ~2,000-token brief, so it runs ONLY when the build warrants a
// second pair of eyes:
//   (a) verification failed and was fixed this turn — a real defect slipped
//       through once, so re-check the repair; or
//   (b) the diff is large; or
//   (c) it is the first build of the session — no prior build to compare
//       against, so establish the quality baseline.
// A small, clean follow-up build (verification passed first try, small
// diff, session already has a build) skips the reviewer entirely.
// Thresholds — calibrated, not guessed:
//   LARGE_DIFF_CHARS = 50,000: ~2.5x the ~21 KB typical single-file build
//     observed in projects/index.html, so ordinary first-pass builds stay
//     under it while genuinely big pages / multi-file rewrites trip it.
//   LARGE_DIFF_FILES = 5: a multi-file app (html + css + js + assets) is
//     worth a review even when each file is small.
export const REVIEWER_LARGE_DIFF_CHARS = 50000;
export const REVIEWER_LARGE_DIFF_FILES = 5;

export interface ReviewerGateState {
  verificationFailedAndFixed: boolean;
  mutatedFileCount: number;
  mutatedChars: number;
  isFirstBuildOfSession: boolean;
}

export function shouldRunReviewerPass(state: ReviewerGateState): { run: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (state.verificationFailedAndFixed) reasons.push('verification failed and was fixed this turn');
  if (state.mutatedChars >= REVIEWER_LARGE_DIFF_CHARS) reasons.push(`large diff: ${String(state.mutatedChars)} chars written (>= ${String(REVIEWER_LARGE_DIFF_CHARS)})`);
  if (state.mutatedFileCount >= REVIEWER_LARGE_DIFF_FILES) reasons.push(`large diff: ${String(state.mutatedFileCount)} files mutated (>= ${String(REVIEWER_LARGE_DIFF_FILES)})`);
  if (state.isFirstBuildOfSession) reasons.push('first build of session');
  return { run: reasons.length > 0, reasons };
}

// Chars actually written by one file-write tool call — the reviewer gate's
// "large diff" signal. F3: args are canonicalised first (agentLoop.ts),
// so this reads the same primary keys the executor reads instead of
// mirroring its alias chains. Unknown shapes count 0.
export function writtenCharsForToolCall(toolName: string, args: unknown): number {
  if (!isRecord(args)) return 0;
  const canon = canonicalizeToolArgs(toolName, args);
  if (!isRecord(canon)) return 0;
  if (toolName === 'write_to_file' || toolName === 'fileWrite') {
    return typeof canon.CodeContent === 'string' ? canon.CodeContent.length : 0;
  }
  if (toolName === 'replace_file_content' || toolName === 'fileEdit') {
    return typeof canon.ReplacementContent === 'string' ? canon.ReplacementContent.length : 0;
  }
  if (toolName === 'multi_replace_file_content') {
    const chunks: unknown[] = Array.isArray(canon.ReplacementChunks) ? canon.ReplacementChunks : [];
    return chunks.reduce<number>((n, c) => n + (isRecord(c) && typeof c.ReplacementContent === 'string' ? c.ReplacementContent.length : 0), 0);
  }
  return 0;
}

// STEP 8 (P1): does this session already have a built site? "First build
// of session" = no projects/<session>/index.html on disk when the turn
// starts. Same location the preview target and buildReviewBrief use.
export async function sessionHasPriorBuild(sessionId: string | undefined): Promise<boolean> {
  // L3: no session means no prior build — never read the shared
  // 'projects/index.html' (another session's site / the legacy file).
  if (!sessionId) return false;
  const dirName = `projects/${projectDirStem(sessionId)}`;
  try {
    await fs.stat(path.resolve(process.cwd(), dirName, 'index.html'));
    return true;
  } catch {
    return false;
  }
}

// Fresh-session isolation (2026-12-02): the workspace context note for a
// turn describes ONLY the current session's preview file — never the shared
// projects/index.html. Every build used to be mirrored to that shared file
// (deployHtmlFile), so the old code's [sessionPreviewTarget,
// 'projects/index.html'] candidates leaked the PREVIOUS session's site into
// every new chat: the injected "FIRST inspect the existing file with
// view_file" note made the model read the old site (wasted tokens) before
// building anything new. A fresh session has no prior build, so it gets no
// note at all; a session WITH a prior build still gets its own file noted,
// so same-chat modify keeps working. The no-session path is unchanged:
// the target IS 'projects/index.html' there — the legacy global file a
// no-session build writes/reads (pinned by
// test-fresh-session-isolation.ts: "no-session path still notes the shared
// file (legacy preserved)"). L3's no-shared-dir rule does NOT apply here:
// this file is the legacy global file itself, not another session's site.
// baseDir is injectable so tests can point it at a temp workspace.
export async function collectSessionWorkspaceNotes(
  sessionId: string | undefined,
  baseDir: string = process.cwd(),
): Promise<string[]> {
  const sessionDir = sessionId
    ? `projects/${projectDirStem(sessionId)}`
    : 'projects';
  const notes: string[] = [];

  if (sessionId) {
    for (const candidate of ['src/App.tsx', 'App.tsx', 'src/App.jsx', 'App.jsx']) {
      const rel = `${sessionDir}/${candidate}`;
      const cAbs = path.resolve(baseDir, rel);
      try {
        const st = await fs.stat(cAbs);
        if (st.isFile() && st.size > 20) {
          notes.push(`- ${rel} exists (${String(st.size)} bytes, React Sandpack project)`);
          return notes;
        }
      } catch { /* try next candidate */ }
    }
  }

  const target = `${sessionDir}/index.html`;
  const abs = path.resolve(baseDir, target);
  try {
    const stat = await fs.stat(abs);
    if (stat.isFile() && stat.size > 40) {
      const head = (await readFileHead(abs, 4096)).slice(0, 600); // B14-L2
      const titleMatch = head.match(/<title>([^<]+)<\/title>/i);
      notes.push(`- ${target} exists (${String(stat.size)} bytes${titleMatch ? `, title: "${titleMatch[1].trim()}"` : ''})`);
      return notes;
    }
  } catch { /* file missing */ }
  return notes;
}

export async function detectSessionDiskBuildStack(
  sessionId: string | undefined,
  baseDir: string = process.cwd(),
): Promise<BuildStack | null> {
  if (!sessionId) return null;
  const sessionDir = path.resolve(baseDir, 'projects', projectDirStem(sessionId));
  for (const candidate of ['src/App.tsx', 'App.tsx', 'src/App.jsx', 'App.jsx']) {
    try {
      const st = await fs.stat(path.join(sessionDir, candidate));
      if (st.isFile() && st.size > 20) return 'react';
    } catch { /* next */ }
  }
  try {
    const pkgRaw = await fs.readFile(path.join(sessionDir, 'package.json'), 'utf-8');
    if (/"react"\s*:/.test(pkgRaw)) return 'react';
  } catch { /* no package.json */ }
  try {
    const htmlStat = await fs.stat(path.join(sessionDir, 'index.html'));
    if (htmlStat.isFile() && htmlStat.size > 40) return 'html';
  } catch { /* no index.html */ }
  return null;
}

// STEP 15 (d): reference-website scrape cap — 6,000 chars of Jina Reader
// markdown (~1,200 tokens at ~5 chars/token for markdown, ~1,500 at the
// 1-token-per-4-chars estimate; was 14,000 chars / ~2,750 tokens). Jina
// markdown is front-loaded — navbar, hero, sections, pricing/feature cards
// and footer all sit near the top — so the cap keeps the design signal
// while roughly halving the context cost of a URL turn.
export const REFERENCE_SCRAPE_MAX_CHARS = 6000;
// Memory-fix R4: streaming byte cap for the Jina scrape body (2 MB) —
// enforced while reading, not after buffering; the 6000-char slice above
// already bounds what the model sees.
export const REFERENCE_SCRAPE_MAX_BYTES = 2 * 1024 * 1024;

// STEP 15 (a): turn checkpoint — partial progress preserved across an
// outer key rotation, so a late 429 resumes the turn instead of restarting
// it from scratch (re-paying the whole accumulated context and re-running
// every tool call). One checkpoint is created per turn in
// handleOrchestratedChat and passed into whichever loop serves the
// attempt; the loops mutate it in place as rounds complete, so a throw
// mid-turn leaves the progress behind for the next key to pick up.
// Files already written stay on disk; what the checkpoint adds is the
// conversation state (OpenAI messages incl. tool results) and the text /
// file list the next attempt must not redo. roundsCompleted caps TOTAL
// rounds across rotations at 16 — a resumed turn does not get a fresh 16.
export interface TurnCheckpoint {
  /** Total loop rounds already completed this turn, across all keys. */
  roundsCompleted: number;
  /** OpenAI-compatible loop: the accumulated messages (system + turns +
   * tool results). Shared by reference — the loop pushes onto this array. */
  openAiMessages: OpenAIMessage[] | null;
  /** R2-P3-S01-M2: openAiMessages came from a persisted checkpoint tail
   * (boot resume), not from this turn's live loop — the OpenAI loop
   * must sanitise it and rebuild the system prompt before first use,
   * even when the tail happens to start with a mid-conversation
   * system note. Cleared once sanitised. */
  openAiTailRestored?: boolean;
  /** Text the model has already produced this turn (both loops). */
  committedText: string;
  /** Files already written this turn (both loops). */
  mutatedFiles: string[];
  didMutateFiles: boolean;
  calledAnyTool: boolean;
  /** Gemini loop: the next payload to send (tool-response array), plus a
   * truncated text form of the last tool results for the resume brief.
   * geminiHasProgress is true only once a tool round actually ran — a
   * first-round failure must resume as a fresh start, not a resume brief. */
  geminiNextPayload: string | Part[] | null;
  geminiLastToolResults: string;
  geminiHasProgress: boolean;
  /** A20-H10/H17/M18 (2026-12-02): plan-first + repair/continuation
   * budgets are PER-TURN, not per key attempt. Before this, a 429
   * rotation re-initialised them to 0/false, so the first write after a
   * resume was refused with PLAN-FIRST and the repair cap (max 2)
   * restarted from scratch on every key. Both loops initialise their
   * locals from these fields and sync them back in syncCheckpoint(). */
  planCompleted: boolean;
  skillsRead: string[];
  repairRounds: number;
  /** R2-P2-S01-M5: count of +2 round-budget extensions granted this
   * turn (repair + final-round). Persisted so remainingRounds after a
   * key rotation / restart honours the budget the loop already
   * granted instead of falling back to the flat base. */
  roundExtensions?: number;
  /** R2-P2-S01-M5: final-round extensions used (cap is per turn, not
   * per key attempt). */
  finalRoundExtensions?: number;
  /** Model output tokens spent on repair rounds this turn (metered from
   * the per-round completion numbers that feed the usage ledger — see
   * recordRoundUsage / the Gemini usage fold). Persisted like
   * repairRounds, so a resumed turn does not get a fresh token budget. */
  repairOutputTokens: number;
  /** Wall-clock start of the turn (Date.now() ms); 0 = unset (the loop
   * sets it on first use). Persisted like repairRounds, so a resumed
   * turn does not get a fresh time budget. */
  turnStartedAtMs: number;
  verificationDone: boolean;
  /** D-slice (2026-12-10): the latest deterministic server-side
   * compile verdict this turn — set from execCtx.lastCompileVerdict
   * by syncCheckpoint(), so a re-attach/resume reads it instead of
   * re-running the check. */
  compileVerdict?: TurnCompileVerdict;
  continuationNudges: number;
  reviewed: boolean;
  /** Files whose write/edit failed during the turn. */
  failedFiles?: string[];
  /** Pass1 A04-M2/A19-H2: loop-local failure/escalation state (see
   * TurnCheckpointSnapshot in turnState.ts for the persisted shape). */
  verifyFailures: number;
  verificationFailedThisTurn: boolean;
  repairBriefOutstanding: boolean;
  repairMeteringActive: boolean;
  verifyEscalationParked?: string;
  failedToolCalls: number;
  consecutiveToolFailures: number;
  lastToolFailedName?: string;
  lastToolFailedError?: string;
  toolCallCounts: Record<string, number>;
  mutatedChars: number;
  escalatedToOpenRouter: boolean;
  repeatedCompileFailures: number;
  buildTestSkipped?: string;
  /** C19-L4/L5: persisted metering + note flags + skip channels. */
  repairMeteringRounds?: number;
  visualQaSkippedNoted?: boolean;
  buildTestSkippedNoted?: boolean;
  gatesSkippedNoted?: boolean;
  visualQaSkipped?: string;
  gatesSkipped?: string;
  /** Live sync callback to persist progress to turnState.ts. */
  onSync?: (cp: TurnCheckpoint) => void;
  /** Report an API/model failover attempt inside the loop. */
  onFailover?: (info: { keyId?: string; keyName?: string; provider?: string; model: string; nextModel?: string; reason: string; statusCode?: number }) => void;
  /** Report a failed file write/edit inside the loop. */
  onFailedFile?: (filePath: string) => void;
}

export function newTurnCheckpoint(): TurnCheckpoint {
  return {
    roundsCompleted: 0,
    openAiMessages: null,
    committedText: '',
    mutatedFiles: [],
    didMutateFiles: false,
    calledAnyTool: false,
    geminiNextPayload: null,
    geminiLastToolResults: '',
    geminiHasProgress: false,
    planCompleted: false,
    skillsRead: [],
    repairRounds: 0,
    roundExtensions: 0,
    finalRoundExtensions: 0,
    repairOutputTokens: 0,
    turnStartedAtMs: 0,
    verificationDone: false,
    continuationNudges: 0,
    reviewed: false,
    failedFiles: [],
    verifyFailures: 0,
    verificationFailedThisTurn: false,
    repairBriefOutstanding: false,
    repairMeteringActive: false,
    verifyEscalationParked: '',
    failedToolCalls: 0,
    consecutiveToolFailures: 0,
    toolCallCounts: {},
    mutatedChars: 0,
    escalatedToOpenRouter: false,
    repeatedCompileFailures: 0,
  };
}

// Last-turn files changed, per session (Feature 2 — task history): the
// turn checkpoint accumulates every file the loops write; the main turn
// end records the list here so the background-job runner can attach it
// to the finished Job. In-memory only, last 50 sessions. A job turn that
// never reaches the turn end (thrown out of the loop) records nothing —
// the runner checks endedAt against the job's start time, so a stale
// record from an earlier turn in the same session is never shown as this
// job's files.
const lastTurnFilesBySession = new Map<string, { filesChanged: string[]; endedAt: number }>();

export function getLastTurnFiles(sessionId: string): { filesChanged: string[]; endedAt: number } | null {
  return lastTurnFilesBySession.get(sessionId) || null;
}

function recordLastTurnFiles(sessionId: string, filesChanged: string[]): void {
  lastTurnFilesBySession.set(sessionId, { filesChanged: [...filesChanged], endedAt: Date.now() });
  if (lastTurnFilesBySession.size > 50) {
    const oldest = lastTurnFilesBySession.keys().next().value;
    if (oldest) lastTurnFilesBySession.delete(oldest);
  }
}
// FreeLLMAPI auto strategies to rotate through when the router errors.
const FREELLMAPI_AUTO_STRATEGIES = ['auto:balanced', 'auto:fast', 'auto:reliable', 'auto:smart', 'auto:cheap'];

// Pass1 A21-C1 + A23-M8: read_skill gets its own budget (the 2,400-char
// generic cap cut 626/629 skills to their stub+adaptation-notes head),
// and every tool result is scrubbed before it enters model context.
export const READ_SKILL_MAX_CHARS = 20_000;
export function truncateToolOutput(value: unknown, toolName?: string): string {
  const cap = toolName === 'read_skill' ? READ_SKILL_MAX_CHARS : TOOL_RESULT_MAX_CHARS;
  const raw = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  // B23-L5: pre-cap the scrub input at 4x the output cap (dropping a
  // 512-char guard band so a secret split at the cut cannot survive
  // as a fragment); final slice still happens after scrubbing.
  const scrubInput = raw.length > cap * 4 ? raw.slice(0, cap * 4 - 512) : raw;
  const text = scrubKeyMaterial(scrubInput);
  if (raw.length > cap * 4) {
    return text.slice(0, cap) +
      `\n…[truncated: ${String(raw.length - cap)} more chars omitted — ${toolName === 'read_skill' ? 'call read_skill again with SkillOffset to page the rest' : 'use grep_search / view_file on a narrow target instead of dumping whole files'}]`;
  }
  if (text.length <= cap) return text;
  const nextOffset = toolName === 'read_skill' && isRecord(value) && typeof value.nextOffset === 'number'
    ? value.nextOffset : undefined;
  return text.slice(0, cap) +
    `\n…[truncated: ${String(text.length - cap)} more chars omitted — ${toolName === 'read_skill' ? `call read_skill again with SkillOffset ${nextOffset !== undefined ? String(nextOffset) : '(see nextOffset)'} to page the rest` : 'use grep_search / view_file on a narrow target instead of dumping whole files'}]`;
}

// S4 Visual QA: screenshot the live preview via the browser worker and
// have the cheap free vision chain judge it for visible defects (layout
// breaks, overflow, unreadable text, misalignment). Runs ONLY after the
// deterministic checks passed — a page that does not load is repaired
// first, not screenshotted. NEVER fails verification on its own: worker
// down / unconfigured, no public URL for the worker to reach, oversize
// screenshot, or a vision error all degrade to { ran: false } and the
// deterministic result stands, so visual QA can never break a build turn.
// The screenshot URL must be public — the worker is a separate server and
// cannot load localhost or a relative path — so the base resolves like
// resolveBrowserOpenUrl: request origin, then RENDER_EXTERNAL_URL /
// SITE_URL / PUBLIC_URL. At most two QA calls per verification (desktop +
// mobile 360px); repair rounds (max 3) bound it per turn.
// S20-M1 (round-2): a mobile pass needs a shot that IS mobile-wide.
// Exported for the round-2 verify/planner proof. A desktop pass (no
// viewport) has no width requirement; a mobile pass requires a present
// width of 400 or less — an undefined width used to pass as 0.
export function isUsableMobileShot(shot: { width?: number | null }, viewport?: { width: number; height: number }): boolean {
  if (!viewport) return true;
  return shot.width !== undefined && shot.width !== null && shot.width <= 400;
}

// Exported for the visual-QA proof (scripts/visual-qa-proof.mts).
// R1 H2 (narrowed): the public URL a visual-QA screenshot needs. Single
// source of truth shared by runVisualQA and verifyBuiltSite — the two
// must agree on whether a public URL exists, or H2's "skip = failure"
// rule and the loop's reviewer flow disagree about the same turn.
function previewPublicUrl(targetUrl: string, execCtx: ToolExecutionContext): string {
  const base = (execCtx.origin || process.env.RENDER_EXTERNAL_URL || process.env.SITE_URL || process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (targetUrl.startsWith('http://') || targetUrl.startsWith('https://')) return targetUrl;
  return base ? `${base}${targetUrl.startsWith('/') ? targetUrl : `/${targetUrl}`}` : '';
}

// L6: per-turn record of the last axe scan's project fingerprint
// (ToolExecutionContext lives in geminiService.ts, which this fix may
// not edit, so the fingerprint rides in a WeakMap keyed by the turn's
// execCtx instead of a new field on it — the entry dies with the turn).
const axeScanFingerprints = new WeakMap<ToolExecutionContext, { fingerprint: string }>();

/** L6: fingerprint of the session project's files for the axe
 * re-scan skip — relative path + mtime + size for every file under
 * the session dir (bounded walk, skips node_modules / dot dirs).
 * Null when there is no session (nothing to compare against).
 * Exported for tests. */
export function axeScanFingerprint(sessionId?: string): string | null {
  if (!sessionId) return null;
  const dir = path.resolve(process.cwd(), 'projects', projectDirStem(sessionId));
  const parts: string[] = [];
  const walk = (d: string, rel: string): void => {
    if (parts.length >= 500) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = fsSync.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (parts.length >= 500) return;
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const childAbs = path.join(d, e.name);
      try {
        if (e.isDirectory()) walk(childAbs, childRel);
        else if (e.isFile()) {
          const st = fsSync.statSync(childAbs);
          parts.push(`${childRel}:${String(st.mtimeMs)}:${String(st.size)}`);
        }
      } catch { /* unreadable entry — ignore */ }
    }
  };
  walk(dir, '');
  return parts.sort().join('|');
}

export async function runVisualQA(
  targetUrl: string,
  sendEvent: SseSendEvent,
  execCtx: ToolExecutionContext
): Promise<{ ran: boolean; passed: boolean; brief: string; skippedReasons: string[] }> {
  // H48 (round-2): a skipped visual QA used to return passed:true with an
  // empty brief — the verify pipeline degraded to "passed" whenever the
  // screenshot or the vision call failed. A skip is now an honest
  // non-pass with the reason in the brief, so nothing downstream can
  // read it as a clean bill of health.
  const skipped = (reasons: string[]): { ran: boolean; passed: boolean; brief: string; skippedReasons: string[] } => {
    const brief = `visual QA skipped: ${reasons.join('; ')}`;
    for (const reason of reasons) console.warn(`[visual-qa] skipped: ${reason}`);
    return { ran: false, passed: false, brief, skippedReasons: reasons };
  };
  try {
    const publicUrl = previewPublicUrl(targetUrl, execCtx);
    if (!publicUrl) return skipped(['no public URL for the preview (no request origin and no RENDER_EXTERNAL_URL/SITE_URL/PUBLIC_URL)']);
    // One QA pass: screenshot + vision verdict for one viewport. Returns
    // null when the pass could not run (empty/oversize shot) — the caller
    // treats that as "not run", never as a pass or a fail.
    // M41 (20-agent audit): a failed pass is retried once — a transient
    // worker/vision hiccup used to drop the whole pass silently.
    const onePass = async (
      label: string,
      viewport?: { width: number; height: number },
    ): Promise<{ passed: boolean; findings: string } | null> => {
      let lastReason = 'unknown error';
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          // RAM S12: cap the worker body at this pass's usable size —
          // an oversize shot is cut off mid-stream (413) instead of
          // being fully buffered and then discarded below.
          const shot = await getScreenshot(publicUrl, undefined, viewport, execCtx.pairingId ?? undefined, { maxJpegBytes: LIVE_VIEW_MAX_FRAME_BYTES });
          const b64 = shot.jpegBase64 || '';
          const byteLen = Math.floor(b64.length * 0.75);
          if (!b64 || byteLen > LIVE_VIEW_MAX_FRAME_BYTES) {
            lastReason = !b64
              ? `${label}: worker returned an empty screenshot`
              : `${label}: screenshot too large for vision (${String(Math.round(byteLen / 1024))} KB > ${String(Math.round(LIVE_VIEW_MAX_FRAME_BYTES / 1024))} KB cap)`;
            console.warn(`[visual-qa] ${label} skipped: ${lastReason}${attempt === 0 ? ' — retrying once' : ''}`);
            continue;
          }
          if (viewport && !isUsableMobileShot(shot, viewport)) {
            // S20-M1 (round-2): a mobile pass needs a shot that IS mobile-wide.
            // The old check `(shot.width ?? 0) > 400` let an undefined width
            // through as 0 — a shot of unknown width was vision-checked and
            // reported as the mobile pass. Missing width skips the pass now,
            // as does a desktop-wide shot (older worker ignoring the viewport).
            lastReason = `${label}: worker returned a screenshot with no usable width (${String(shot.width)}), so it cannot be trusted as a mobile render`;
            console.warn(`[visual-qa] ${label} skipped: ${lastReason}`);
            return null;
          }
          // Identity: pass the pairing only when there is one. Fabricating
          // ownerKey 'legacy' (ownerKeyForPairing(null)) scoped the vision
          // call to a slot with no keys and disqualified the internal
          // grant, so visual QA always skipped "no API key" for
          // pairing-less turns. With no pairing, turn identity (visitor
          // turns) or the server-internal grant (background/proof)
          // governs key selection in chatOnce.
          const qa = await visualQACheck(b64, `${label} live preview of ${targetUrl}`, { ownerKey: execCtx.pairingId ?? undefined, googleSub: execCtx.googleSub ?? null });
          if (execCtx.usageLedger) {
            addLlmStep(execCtx.usageLedger, { kind: 'vision', agent: 'vision', model: qa.model, tier: costTierOfModel(qa.model), promptTokens: qa.usage?.prompt_tokens ?? 1000, completionTokens: qa.usage?.completion_tokens ?? estimateTokens(qa.findings), cachedTokens: qa.usage?.cached_tokens, estimated: !qa.usage, note: `visual QA (${label}) after verify_live_preview` });
          }
          return { passed: qa.passed, findings: qa.findings };
        } catch (err: unknown) {
          // RAM S12: an oversize screenshot (413 from the per-endpoint
          // body cap) is deterministic — map it to the same too-large
          // skip as the post-hoc size check above and do NOT spend
          // the retry on re-fetching the same oversize body.
          if (isWorkerBodyTooLargeError(err)) {
            lastReason = `${label}: screenshot too large for vision (> ${String(Math.round(LIVE_VIEW_MAX_FRAME_BYTES / 1024))} KB cap)`;
            console.warn(`[visual-qa] ${label} skipped: ${lastReason}`);
            return null;
          }
          lastReason = `${label}: ${errMsgText(err, 'unknown error')}`;
          console.warn(`[visual-qa] ${label} failed: ${lastReason}${attempt === 0 ? ' — retrying once' : ''}`);
        }
      }
      console.warn(`[visual-qa] ${label} skipped after retry: ${lastReason}`);
      return null;
    };
    // M41: the desktop and mobile passes run INDEPENDENTLY — a failed
    // desktop screenshot used to skip mobile too, so a mobile-only
    // overflow shipped with the site reported as fully verified.
    const desktop = await onePass('desktop');
    // Mobile 360px pass: same vision check on a phone-width render, so
    // overflow / cut-off content on small screens is caught before
    // delivery. Bounded: at most one extra vision call per verification.
    const mobile = await onePass('mobile 360px', { width: 360, height: 800 });
    const skippedReasons: string[] = [];
    if (!desktop) skippedReasons.push('desktop screenshot unavailable');
    if (!mobile) skippedReasons.push('mobile 360px screenshot unavailable');
    if (!desktop && !mobile) return skipped(skippedReasons);
    const findings: string[] = [];
    if (desktop && !desktop.passed) findings.push(desktop.findings);
    if (mobile && !mobile.passed) findings.push(`Mobile 360px: ${mobile.findings}`);

    // L6: the axe pass is a full ~72-chunk browser-worker injection —
    // skip it when desktop + mobile visual QA already failed (the
    // verify outcome is already "fail" and a repair round is already
    // guaranteed), and skip re-scanning when no file changed since the
    // last axe scan in this turn (the previous scan's findings still
    // stand, and its caveat note stays on execCtx — it is only reset
    // when a scan actually runs).
    const visualAlreadyFailed = desktop !== null && mobile !== null && !desktop.passed && !mobile.passed;
    const axeFingerprint = visualAlreadyFailed ? null : axeScanFingerprint(execCtx.sessionId);
    const axeUnchanged = axeFingerprint !== null && axeScanFingerprints.get(execCtx)?.fingerprint === axeFingerprint;
    if (visualAlreadyFailed) {
      console.warn('[visual-qa] axe scan skipped: desktop + mobile visual QA already failed');
    } else if (axeUnchanged) {
      console.warn('[visual-qa] axe scan skipped: no file changed since the last scan in this turn');
    } else {
      execCtx.axeCaveatNote = undefined;
      // Item 6 (axe-core runtime scan): best-effort automated WCAG check via
      // chunked browser-worker evaluate. Never skips visual QA when unavailable,
      // triggers at most 1 bounded repair round for critical/serious violations,
      // and attaches the ~57% WCAG coverage caveat via execCtx.axeCaveatNote.
      const axe = await runAxeAccessibilityScan(publicUrl, execCtx);
      if (axe.ran) {
        execCtx.axeCaveatNote = axe.caveat;
        if (axe.violations.length > 0) {
          const axeFindings = formatAxeViolationFindings(axe.violations);
          if (!execCtx.axeRepairTriggered) {
            execCtx.axeRepairTriggered = true;
            findings.push(...axeFindings, axe.caveat);
          } else {
            execCtx.axeCaveatNote = `Accessibility warning (after 1 repair round): ${axeFindings.slice(0, 4).join('; ')}. ${axe.caveat}`;
          }
        }
        // L6: remember the scanned state only when the scan actually
        // ran — a failed scan must not suppress the next attempt.
        if (axeFingerprint !== null) axeScanFingerprints.set(execCtx, { fingerprint: axeFingerprint });
      }
    }

    if (findings.length === 0) {
      return { ran: true, passed: true, brief: '', skippedReasons };
    }
    sendEvent({ type: 'action', action: `👁️ Visual QA found issues in the live preview — repair round next...` });
    return { ran: true, passed: false, brief: truncateFindingsAtBullet(findings.join('\n')), skippedReasons };
  } catch (err: unknown) {
    // Worker down, no key, timeout, vision chain exhausted — degrade.
    return skipped([errMsgText(err, 'unknown error')]);
  }
}

/**
 * run_build + run_tests as a verification step (2026-12-05): runs the
 * session project's own build script, then its test script, through the
 * same executeToolWithLiveEvents path the model calls use (same owner
 * gate, same owned-dir confinement, same output shaping). A project
 * with no script, no package.json, or a refused (non-owner / no
 * session) run SKIPS honestly — that is not a build failure. A script
 * that runs and fails (including "no node_modules — run
 * install_applet_dependencies first") IS a verification failure, with
 * the failing tail in the brief so the repair round knows what to fix.
 * Exported for tests.
 */
// ERR-L5: a noScript result (no build/test script in package.json)
// is UNVERIFIED, never a pass. The tool contract returns
// success:true + noScript:true for it (plus the usual run fields:
// output '', exitCode 0, durationMs, message); this verifier records
// it in `skipped` and the caller must surface it, so a project with
// no scripts is never reported as "build passed / tests passed".
export async function verifyProjectBuildAndTests(
  sendEvent: SseSendEvent,
  execCtx: ToolExecutionContext,
): Promise<{ ok: boolean; brief: string; skipped?: string; deterministic?: boolean }> {
  const skipped: string[] = [];
  for (const toolName of ['run_build', 'run_tests'] as const) {
    // C19-M1: inner repeats are charged by this dispatch's repair
    // round, not again per tool call.
    const prevInVerify = execCtx.inVerifyDispatch;
    execCtx.inVerifyDispatch = true;
    let result: Record<string, unknown>;
    try {
      result = await executeToolWithLiveEvents(toolName, {}, sendEvent, execCtx);
    } finally {
      execCtx.inVerifyDispatch = prevInVerify;
    }
    const errStr = strField(result, 'error');
    if (errStr) {
      // Owner / session refusal: the run cannot happen on this turn —
      // skip, do not fail the build for a gate the model cannot clear.
      skipped.push(`${toolName}: ${errStr.slice(0, 200)}`);
      continue;
    }
    if (result.noScript === true) {
      skipped.push(`${toolName}: no ${toolName === 'run_build' ? 'build' : 'test'} script in package.json`);
      continue;
    }
    if (result.success === true && Array.isArray(result.advisory) && result.advisory.length > 0) {
      // B19-M1: advisory remote success (fidelity drops) is NOT a clean
      // deterministic pass — record as skipped so buildTestSkipped,
      // the cache gate and the delivered note all see it.
      skipped.push(`${toolName}: advisory remote pass (drops: ${result.advisory.filter((a): a is string => typeof a === 'string').join(', ')}) — not deterministic`);
      continue;
    }
    if (result.success !== true) {
      const message = strField(result, 'message') || `${toolName} failed`;
      const output = strField(result, 'output') || '';
      const label = toolName === 'run_build' ? 'Build failed (run_build)' : 'Tests failed (run_tests)';
      // L12: a failure here does not erase an earlier skip — the
      // other step may have skipped (no script / owner refusal), and
      // the brief must say so instead of implying it ran.
      // F1 (shop repair loop): the per-file summary goes FIRST in the
      // brief — tool results truncate at 2400 chars from the head, so
      // a bare error dump hides which files to fix and the model
      // rewrites tsconfig.json instead. The summary names the files
      // with their error counts before the raw output.
      const fileSummary = buildRepairFileSummary(output);
      return {
        ok: false,
        brief: `${fileSummary ? `${fileSummary}\n` : ''}${label}: ${message}${output ? `\n${output}` : ''}`,
        skipped: skipped.length > 0 ? skipped.join('; ') : undefined,
        // C19-M5: infra failures (timeout/busy/install) are not code.
        deterministic: result.deterministic !== false &&
          !/timed out|heavy verify\/install slot|automatic install failed/i.test(message),
      };
    }
  }
  return { ok: true, brief: '', skipped: skipped.length > 0 ? skipped.join('; ') : undefined };
}

// F1 (shop repair loop, 2026-12-06): per-file error summary for a
// build/test failure's raw output, so the repair brief tells the model
// WHICH files to edit first instead of dumping a truncated error wall.
// The live shop failure was 25 TS errors across a few files; the model
// never saw the file list (tool results truncate at 2400 chars from the
// head) and rewrote tsconfig.json instead. Callers prepend this summary
// to the brief FIRST so it survives that truncation. Parses the three
// shapes the executor returns: tsc `file(line,col): error TS…`, vite /
// esbuild `file:line:col: ERROR: …`, and the in-process checker
// `file:line [TS…] …`. Exported for tests.
export function buildRepairFileSummary(output: string): string {
  const counts = new Map<string, number>();
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let file: string | undefined;
    let m = /^(.+?)\(\d+,\d+\): error TS\d+/.exec(line);
    if (m) file = m[1];
    if (!file) {
      m = /^(.+?):\d+:\d+: (?:ERROR|error TS\d+)/.exec(line);
      if (m) file = m[1];
    }
    if (!file) {
      m = /^(.+?)(?::\d+)? \[TS\d+\]/.exec(line);
      if (m) file = m[1];
    }
    if (!file) continue;
    file = file.trim().replace(/^\.\//, '');
    // Only project-relative source paths — never absolute paths or
    // node_modules noise (a dependency's own type errors are not the
    // model's files to fix).
    if (!file || file.startsWith('/') || file.includes('node_modules/')) continue;
    counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  if (counts.size === 0) return '';
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const MAX_FILES = 8;
  const shown = ranked.slice(0, MAX_FILES);
  const more = ranked.length - shown.length;
  const list = shown.map(([f, n]) => `${f} (${String(n)} ${n === 1 ? 'error' : 'errors'})`).join(', ');
  return `Fix these files first: ${list}.${more > 0 ? ` (+${String(more)} more file${more === 1 ? '' : 's'} with errors — see full output)` : ''}`;
}

// Deterministic build verification: live-preview check of the built site.
// A20-M24: rounds left in this turn's budget. When the checkpoint
// already used the whole budget, the resumed attempt runs ZERO further
// rounds — the old Math.max(1, 0) granted a 17th (or 41st) round on
// every budget-exhausted resume. The minimum of 1 applies only to a
// fresh turn (roundsCompleted === 0); a turn with no rounds left is
// budget-exhausted, and the loops return/throw that state instead of
// running another round.
export function remainingRounds(browserWorkMode: boolean, checkpoint?: TurnCheckpoint): number {
  const base = browserWorkMode ? BROWSER_TASK_MAX_ROUNDS : 16;
  const done = checkpoint?.roundsCompleted ?? 0;
  // R2-P3-S01-L1: a fresh turn (no rounds completed) gets exactly the
  // base budget — extensions granted to a PREVIOUS turn must not
  // inflate it. Extensions are only ever granted after rounds ran, so
  // a same-turn resume always has done > 0 when extensions exist.
  // A04-L3: extensions are honoured even when done is 0 (granted in a
  // round that then failed pre-stream); fresh-turn checkpoints carry
  // no extensions because restore only happens on restart resume.
  if (done <= 0 && !(checkpoint?.roundExtensions)) return base;
  // R2-P2-S01-M5: the granted budget is base + 2 per extension
  // (repair rounds and the final-round extension each grant +2 in the
  // loops). Ignoring extensions resumed a round-17 repair turn with
  // zero rounds after a key rotation.
  const budget = base + 2 * Math.max(0, checkpoint?.roundExtensions ?? 0);
  return Math.max(0, budget - done);
}

// A20-L30: chars a shell command actually wrote, from the executor's
// filesystem snapshot (changedFiles are relative to the turn's session
// project dir — the run_command cwd). The reviewer gate's "large diff"
// leg counted 0 for every shell-written build because
// writtenCharsForToolCall returns 0 for run_command; a scaffolded app
// written entirely via the shell could then skip the reviewer on the
// chars leg. Sizes come from disk (stat), never invented; a missing
// file (deleted by the same command) counts 0.
export function shellWrittenChars(toolName: string, toolResult: unknown, sessionId?: string): number {
  if (toolName !== 'run_command' && toolName !== 'bash') return 0;
  const res = isRecord(toolResult) ? toolResult : null;
  const changed = res && Array.isArray(res.changedFiles)
    ? res.changedFiles.filter((f): f is string => typeof f === 'string')
    : [];
  if (changed.length === 0) return 0;
  // L2: no session means no session project dir — never stat
  // same-named repo-root files (that inflated the count and could
  // skip the reviewer on the chars leg).
  if (!sessionId) return 0;
  const base = path.resolve(process.cwd(), 'projects', projectDirStem(sessionId));
  let total = 0;
  for (const f of changed) {
    try {
      const st = fsSync.statSync(path.resolve(base, f));
      if (st.isFile()) total += st.size;
    } catch { /* deleted mid-command — counts 0 */ }
  }
  return total;
}

// L40 (20-agent audit): truncate a findings list at a bullet boundary
// (a newline) instead of mid-bullet, with a higher cap — the old
// 1200-char slice cut the last defect's instruction in half.
// Exported for tests.
export function truncateFindingsAtBullet(text: string, maxChars = 4000): string {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lastBreak = cut.lastIndexOf('\n');
  return (lastBreak > maxChars / 2 ? cut.slice(0, lastBreak) : cut).trimEnd() + '\n…[truncated]';
}

// Deterministic build verification: live-preview check of the built site.
// Exported for the a20-verify test (test-a20-verify.ts).
// Exported for the round-1 coders proof (test-r1-coders-fixes.ts): H2 —
// a skipped visual QA is a verification failure, not a pass.
// `deterministicFailure` (on ok:false) tells the repair loop whether the
// failure is a deterministic build/test failure (preview, gates, build,
// tests — a 3rd repair round may be spent on it) or a judgement/infra
// failure (visual QA, verification crash — the 3rd round is gated off it).
export interface DeterministicCompileResult {
  ok: boolean;
  brief: string;
  timedOut: boolean;
}

/**
 * D-slice (2026-12-10, diagnosis §8.2): deterministic server-side
 * compile — runs the compile_applet checker DIRECTLY, not via the
 * model. The checker is invoked through executeToolWithLiveEvents (so
 * the run emits a real "Built project" action step with output and a
 * verdict, records the verdict via recordCompileVerdict, and arms the
 * existing repeated-failure tracking), but no model round is spent
 * asking for it: the call sites below (omo_coordinate branch after
 * the parallel coders + scaffold, and both loops' post-loop final
 * check) invoke this helper unconditionally on mutated files.
 *
 * Contract:
 * - Where it runs: (1) in executeToolWithLiveEvents' omo_coordinate
 *   branch, right after tryRunParallelBuild + ensureScaffold; (2) in
 *   both agent loops' post-loop final check, before verifyBuiltSite.
 * - Timeout: the checker itself carries it — 30 s for the tsc
 *   subprocess branch and 30 s (PROJECT_CHECK_TIMEOUT_MS) for the
 *   in-process checker. A timeout returns ok:false + timedOut:true
 *   ("check did not complete"), never a pass.
 * - Failures feed the existing repair machinery: the omo-branch
 *   failure brief goes to the model in the tool result note, so it
 *   repairs in the following rounds; a repeated identical failure
 *   costs repair budget via the F1 repeatedCompileFailures count the
 *   executor already arms; the post-loop failure becomes
 *   lastVerificationBrief, so the turn reports honestly instead of
 *   delivering a known-broken build silently. Max 3 repair rounds
 *   (MAX_REPAIR_ROUNDS) still bounds all of it.
 * - The verdict is recorded on execCtx.lastCompileVerdict and
 *   persisted into the turn checkpoint by the loops' syncCheckpoint(),
 *   so a re-attach/resume reads it instead of re-running the check.
 * - A stop (isTurnCancelledFor) skips the run — a stopped turn gets
 *   no verdict, not a stale one.
 */
export async function runDeterministicCompileCheck(
  sendEvent: SseSendEvent,
  execCtx: ToolExecutionContext,
): Promise<DeterministicCompileResult> {
  if (isTurnCancelledFor(execCtx)) {
    const brief = 'Compile check skipped — the turn was stopped before verification ran.';
    execCtx.lastCompileVerdict = { ok: false, brief, atMs: Date.now() };
    return { ok: false, brief, timedOut: false };
  }
  let result: Record<string, unknown>;
  const prevInVerify = execCtx.inVerifyDispatch;
  execCtx.inVerifyDispatch = true; // C19-M1
  try {
    result = await executeToolWithLiveEvents('compile_applet', {}, sendEvent, execCtx);
  } catch (err: unknown) {
    // A throw must still yield a verdict, never silence: the turn
    // ends knowing the check did not complete.
    const brief = `Compile check did not complete — the checker threw (${err instanceof Error ? err.message : String(err)}). TypeScript was not verified.`;
    execCtx.lastCompileVerdict = { ok: false, brief, atMs: Date.now() };
    return { ok: false, brief, timedOut: false };
  } finally {
    execCtx.inVerifyDispatch = prevInVerify;
  }
  const timedOut = result.timedOut === true;
  const message = strField(result, 'message') || strField(result, 'error') || '';
  const output = strField(result, 'output') || strField(result, 'stdout') || '';
  const ok = result.success === true;
  const brief = ok
    ? (message || 'Compile check passed.')
    : timedOut
      ? // R2-P2-S12-L3: a timeout that DID collect deterministic
        // issues must name them — the generic sentence discarded the
        // real errors already found.
        [
          'Compile check timed out after 30s — the check did not complete, so TypeScript was not verified (not a pass).',
          message,
          output ? output.slice(0, 600) : '',
        ]
          .filter(Boolean)
          .join('\n')
          .slice(0, 1000)
      : ([message, output ? output.slice(0, 600) : ''].filter(Boolean).join('\n').slice(0, 1000) || 'Compile check failed.');
  execCtx.lastCompileVerdict = { ok, brief, atMs: Date.now(), ...(timedOut ? { timedOut: true } : {}) };
  return { ok, brief, timedOut };
}

export async function verifyBuiltSite(
  targetUrl: string,
  sendEvent: SseSendEvent,
  execCtx: ToolExecutionContext
): Promise<{ ok: boolean; brief: string; visualQaSkipped?: string; buildTestSkipped?: string; gatesSkipped?: string; deterministicFailure?: boolean; skipped?: string }> {
  // ORC-L3: the turn deadline — a verify that starts past it must not
  // run (its build/test/visual steps would overrun the 10-min cap). A
  // timeout here is NOT deterministic: no repair round is spent on it.
  const deadlineSpent = (): { ok: boolean; brief: string; deterministicFailure: boolean } | null =>
    isTurnTimeLimitEnforced(execCtx) && execCtx.turnDeadlineMs !== undefined && Date.now() >= execCtx.turnDeadlineMs
      ? { ok: false, brief: 'verification stopped — turn time budget spent (10 min)', deterministicFailure: false }
      : null;
  try {
    // B19-L6: a stale skip reason from an earlier verify must not
    // survive an early failure return into checkpoint/cache gate.
    delete execCtx.buildTestSkipped;
    const spentAtStart = deadlineSpent();
    if (spentAtStart) return spentAtStart;
    // Multi-page (shop phase, 2026-12-02): when the session holds more
    // than one .html page, verify every page (checkAllPages) so a broken
    // sub-page or a missing SEO pack is caught before delivery.
    // M38 (20-agent audit): count recursively — nested pages count as
    // pages too.
    const sessionDirName = execCtx.sessionId
      ? `projects/${projectDirStem(execCtx.sessionId)}`
      : 'projects';
    const sessionDir = path.resolve(process.cwd(), sessionDirName);
    if (execCtx.sessionId && !execCtx.parallelBuildRan) {
      const serialDir = sessionDirFor(execCtx.sessionId);
      if (serialDir) {
        try {
          const st = await fs.stat(serialDir).catch(() => null);
          if (st?.isDirectory()) {
            let corruptSurfaced = false;
            const scaffoldRes = await ensureScaffold({
              sessionDir: serialDir,
              sessionId: execCtx.sessionId,
              planText: peekSerialScaffoldPlan(execCtx.sessionId) ?? undefined,
              // R2-P3-S13-L6: surface before a scaffold throw can lose it.
              onCorruptBackup: (backupName) => {
                corruptSurfaced = true;
                sendEvent({ type: 'action', action: `⚠️ Corrupt package.json backed aside as ${backupName} — declared dependencies are in the backup.` });
                sendEvent({ type: 'file_modified', filePath: `${sessionDirName}/${backupName}`, action: 'created' });
              },
            });
            for (const rel of scaffoldRes.created) {
              sendEvent({
                type: 'file_modified',
                filePath: `${sessionDirName}/${rel}`,
                action: 'created',
              });
            }
            // R2-P2-S13-L13: surface the corrupt-package.json backup.
            if (scaffoldRes.corruptPackageJsonBackedUp && !corruptSurfaced) {
              sendEvent({ type: 'action', action: `⚠️ Corrupt package.json backed aside as ${scaffoldRes.corruptPackageJsonBackedUp} — scaffold wrote a fresh one; declared dependencies are in the backup.` });
              sendEvent({ type: 'file_modified', filePath: `${sessionDirName}/${scaffoldRes.corruptPackageJsonBackedUp}`, action: 'created' });
            }
            if (scaffoldRes.refusedOutside?.length) {
              sendEvent({ type: 'action', action: `⚠️ Scaffold refused symlinked-outside targets: ${scaffoldRes.refusedOutside.join(', ')}` });
            }
          }
        } catch (scaffoldErr: unknown) {
          console.warn(`[scaffold] verifyBuiltSite scaffold check failed for ${execCtx.sessionId}: ${scaffoldErr instanceof Error ? scaffoldErr.message : String(scaffoldErr)}`);
        }
      }
    }
    // F4 (shop post-merge type gate, 2026-12-06): AUTOMATIC deterministic
    // type gate, BEFORE any preview work. Hook-point choice: here, at the
    // top of verifyBuiltSite, rather than at the omo_coordinate merge
    // site — every verify path (in-loop hook, final-tool-round hook,
    // post-loop final check, resume/FB paths) funnels through this
    // function, so the gate runs immediately after the parallel merge
    // AND after every later file mutation, with no per-call-site wiring.
    // A failure returns the same { ok:false, brief,
    // deterministicFailure:true } shape every caller already feeds into
    // verifyRepairPrompt (max 3 repair rounds) — a type error is a
    // deterministic failure, so the 3rd repair round may be spent on it.
    // No session → no session dir to gate (same L3 rule as the
    // post-build gates below: never scan the shared 'projects/' dir).
    // Dependency-free in-process checker — needs no node_modules, so it
    // does not depend on the install slice's work.
    let suppressedTypePkgs: string[] = [];
    if (execCtx.sessionId) {
      const typeGate = await runPostMergeTypeGate(sessionDir);
      suppressedTypePkgs = typeGate.suppressedUninstalledPackages ?? [];
      if (typeGate.ok && suppressedTypePkgs.length > 0) {
        // C19-M2: advisory pass — named skip, never cached clean;
        // gate re-runs after build/test auto-install below.
        const note = `type gate: declared package(s) not installed locally (${suppressedTypePkgs.join(', ')}) — types degraded/substituted, not fully type-verified`;
        execCtx.buildTestSkipped = execCtx.buildTestSkipped ? `${execCtx.buildTestSkipped}; ${note}` : note;
      }
      if (!typeGate.ok) {
        // R2-P1-S12-M4: a timeout (or a crash that named no actionable
        // issue) is "no verdict", not a deterministic failure — the
        // 3rd repair round is reserved for deterministic failures, and
        // the model must not "fix" code for an infra timeout. Matches
        // the final-check convention
        // (`deterministicFailure: !finalCompile.timedOut`).
        // R2-P2-S12-L3: a timeout WITH collected issues is a
        // deterministic failure (like the crash arm) — only a
        // zero-issue timeout is no-verdict.
        const noVerdict =
          (typeGate.timedOut === true && typeGate.issues.length === 0) ||
          (typeGate.typeCheckError !== undefined && typeGate.issues.length === 0);
        return { ok: false, brief: truncateFindingsAtBullet(typeGate.brief), deterministicFailure: !noVerdict };
      }
    }
    let multiPage = false;
    try {
      // L7: only the ">1 page?" decision is needed here — cap the walk
      // at 2 files instead of listing the whole session dir. The full
      // listing inside verify_live_preview (geminiService) is the
      // remaining duplication; passing this listing down needs an
      // executor change, left as follow-up.
      // L3: with no session there is no single session dir to count —
      // never count the shared 'projects/' dir (all sessions' pages).
      // Single-page is the honest answer for a session-less verify.
      if (execCtx.sessionId) {
        const htmlFiles = await listSessionHtmlFiles(sessionDir, 2);
        multiPage = htmlFiles.length > 1;
      }
    } catch { multiPage = false; }
    const result = await executeToolWithLiveEvents('verify_live_preview', { targetUrl, checkAssets: true, checkAllPages: multiPage }, sendEvent, execCtx);
    const statusVal = numField(result, 'status');
    const htmlBytesVal = numField(result, 'htmlBytes') ?? 0;
    const scriptsCheckedVal = numField(result, 'scriptsChecked') ?? 0;
    const assetsCheckedVal = numField(result, 'assetsCheckedCount') ?? 0;
    const pagesVal = Array.isArray(result.pages) ? result.pages : [];
    // M38: checked N of M pages (the executor reports the totals and
    // lists pages past the check cap).
    const pagesCheckedVal = numField(result, 'pagesChecked');
    const pagesTotalVal = numField(result, 'pagesTotal');
    const uncheckedPages = Array.isArray(result.uncheckedPages)
      ? result.uncheckedPages.filter((u): u is string => typeof u === 'string')
      : [];
    const pagesNote = pagesTotalVal !== undefined && pagesTotalVal > 1
      ? `, ${String(pagesCheckedVal ?? pagesVal.length)} of ${String(pagesTotalVal)} pages verified${uncheckedPages.length > 0 ? ` (unchecked: ${uncheckedPages.slice(0, 5).join(', ')}${uncheckedPages.length > 5 ? ', …' : ''})` : ''}`
      : pagesVal.length > 0 ? `, ${String(pagesVal.length)} pages verified` : '';
    // Phase 5: the numbers behind the perf findings (bytes, not grades).
    const perfNumbers = isRecord(result.perfNumbers) ? result.perfNumbers : null;
    const perfTotal = perfNumbers ? numField(perfNumbers, 'totalBytes') : null;
    const perfImages = perfNumbers ? numField(perfNumbers, 'imageBytes') : null;
    // R4 L-1: assets whose bytes could not be measured (HEAD-only past
    // the 30-asset cap) count as 0 in the weight above — the brief says
    // so, so a passing page is not silently over budget.
    const unknownBytesAssets = Array.isArray(result.assetsWithUnknownBytes)
      ? result.assetsWithUnknownBytes.filter((u): u is string => typeof u === 'string')
      : [];
    const unknownBytesNote = unknownBytesAssets.length > 0
      ? `; note: ${String(unknownBytesAssets.length)} asset(s) have unknown byte sizes (${unknownBytesAssets.slice(0, 5).join(', ')}${unknownBytesAssets.length > 5 ? ', …' : ''}) so the page weight above understates the real total`
      : '';
    // VER-M2: asset refs past the check cap — named in the success
    // brief so a pass never implies every asset was checked.
    const assetsUnchecked = Array.isArray(result.assetsUnchecked)
      ? result.assetsUnchecked.filter((u): u is string => typeof u === 'string')
      : [];
    const uncheckedAssetsNote = assetsUnchecked.length > 0
      ? `; note: ${String(assetsUnchecked.length)} asset(s) unchecked (past the 100-asset check cap: ${assetsUnchecked.slice(0, 5).join(', ')}${assetsUnchecked.length > 5 ? ', …' : ''})`
      : '';
    const seoIssues = Array.isArray(result.seoIssues)
      ? result.seoIssues.filter((m): m is string => typeof m === 'string')
      : [];
    const perfIssues = Array.isArray(result.perfIssues)
      ? result.perfIssues.filter((m): m is string => typeof m === 'string')
      : [];
    const a11yNotes = Array.isArray(result.a11yNotes)
      ? result.a11yNotes.filter((m): m is string => typeof m === 'string')
      : [];
    if (result.ok) {
      // L3: post-build gates scan a session project dir — with no session
      // there is no project to gate, so never scan the shared 'projects/' dir.
      const gates = execCtx.sessionId
        ? await runPostBuildGates(sessionDir)
        : { repairFindings: [] as string[], advisoryNotes: [] as string[], knip: undefined, aislop: undefined };
      // A19-M6: name the disabled code-quality gates in the verdict —
      // "verified" must not imply knip/aislop ran.
      const gatesSkippedNote = gates.knip?.skippedReason
        ? `Code-quality gates (knip/aislop) did not run: ${gates.knip.skippedReason}`
        : !execCtx.sessionId
          ? 'Code-quality gates (knip/aislop) did not run: no session project to gate' // C19-L8
          : '';
      if (gatesSkippedNote) execCtx.gatesSkipped = gatesSkippedNote;
      if (gates.repairFindings.length > 0) {
        return {
          ok: false,
          brief: truncateFindingsAtBullet(gates.repairFindings.join('\n')),
          deterministicFailure: true,
        };
      }
      if (result.isSandpackReact === true) {
        // A19-H1: Sandpack returns early — name everything that did NOT
        // run (build/test scripts, visual QA, unchecked pages) through
        // the same honesty channels as the normal path.
        const sandpackUncheckedPages = Array.isArray(result.uncheckedPages)
          ? result.uncheckedPages.filter((u): u is string => typeof u === 'string')
          : uncheckedPages;
        if (sandpackUncheckedPages.length > 0) {
          return { ok: false, brief: `unchecked pages (past the page check cap — verify them separately): ${sandpackUncheckedPages.join(', ')}`, deterministicFailure: true };
        }
        const checkedFiles = numField(result, 'sandpackFilesChecked') ?? scriptsCheckedVal;
        let sandpackScripts: string[] = [];
        try {
          const pkg = JSON.parse(await fs.readFile(path.join(sessionDir, 'package.json'), 'utf-8')) as { scripts?: Record<string, unknown> };
          sandpackScripts = ['build', 'test'].filter((k) => typeof pkg.scripts?.[k] === 'string');
        } catch { /* no package.json — no scripts to name */ }
        const sandpackUnchecked = numField(result, 'sandpackFilesUnchecked') ?? 0;
        const sandpackTruncationNote = sandpackUnchecked > 0
          ? `; ${String(sandpackUnchecked)} file(s) past the Sandpack check cap were NOT syntax/placeholder-checked`
          : '';
        const sandpackBuildTestSkipped = (sandpackScripts.length > 0
          ? `Sandpack preview (no node_modules) — ${sandpackScripts.map((k) => `npm run ${k}`).join(' and ')} did not run`
          : 'Sandpack preview (no node_modules) — no build/test script ran') + sandpackTruncationNote +
          (suppressedTypePkgs.length > 0 ? `; type gate: declared package(s) not installed locally (${suppressedTypePkgs.join(', ')}) — not fully type-verified` : '');
        execCtx.buildTestSkipped = sandpackBuildTestSkipped;
        const sandpackAdvisoryParts = [
          ...seoIssues.map((x) => `SEO: ${x}`),
          ...perfIssues.map((x) => `Performance: ${x}`),
          ...a11yNotes.map((x) => `Accessibility note: ${x}`),
          ...gates.advisoryNotes,
          ...(gatesSkippedNote ? [gatesSkippedNote] : []),
        ];
        const sandpackAdvisory = sandpackAdvisoryParts.length > 0 ? ` Advisory — ${sandpackAdvisoryParts.join('; ')}` : '';
        return {
          ok: true,
          brief: `React/TypeScript Sandpack project verified (${String(checkedFiles)} TSX/TS/JS files parsed cleanly with esbuild, ready for in-browser Sandpack runtime) — build/test NOT verified: ${sandpackBuildTestSkipped}; visual QA was skipped (Sandpack preview — not rendered).${sandpackAdvisory}`,
          visualQaSkipped: 'Sandpack preview — not rendered',
          buildTestSkipped: sandpackBuildTestSkipped,
          ...(gatesSkippedNote ? { gatesSkipped: gatesSkippedNote } : {}),
          skipped: sandpackBuildTestSkipped,
        };
      }
      // run_build / run_tests (2026-12-05): after the preview check passes
      // and the post-build gates pass, run the project's own build and
      // test scripts (owner-only; no-script / owner-refused runs skip
      // honestly instead of failing). Sandpack React projects return
      // above — they run in-browser with no local node_modules by
      // design, so a build/test step there would fail every turn.
      // Failures feed the same repair brief as every other verify
      // failure — no second repair loop. Deterministic: a failing
      // build/test is a deterministic failure, so a 3rd repair round
      // may be spent on it.
      const spentBeforeBuildTest = deadlineSpent();
      if (spentBeforeBuildTest) return spentBeforeBuildTest;
      const buildTest = await verifyProjectBuildAndTests(sendEvent, execCtx);
      // C19-M2: after auto-install, re-run the type gate — a now-real
      // type error fails deterministically; still-suppressed keeps
      // the advisory skip (merged below, never overwritten).
      let typeGateRerunFailure: string | null = null;
      if (suppressedTypePkgs.length > 0 && execCtx.sessionId && buildTest.ok) {
        const rerun = await runPostMergeTypeGate(sessionDir);
        if (!rerun.ok) typeGateRerunFailure = rerun.brief;
        else if ((rerun.suppressedUninstalledPackages ?? []).length === 0) {
          suppressedTypePkgs = [];
          delete execCtx.buildTestSkipped;
        }
      }
      // L12: name the skipped build/test runs in every delivered
      // brief — a verdict that never ran the project's build or tests
      // must not imply they ran. Defined once here so the failure
      // returns below share the ok-path note.
      const skippedNote = buildTest.skipped ? ` — build/tests skipped: ${buildTest.skipped}` : '';
      if (!buildTest.ok) {
        return { ok: false, brief: `${buildTest.brief}${skippedNote}`, deterministicFailure: buildTest.deterministic ?? true, skipped: buildTest.skipped };
      }
      if (typeGateRerunFailure) {
        return { ok: false, brief: truncateFindingsAtBullet(typeGateRerunFailure), deterministicFailure: true, skipped: buildTest.skipped };
      }
      // VER-M4: pages past the check cap are NOT verified — a success
      // brief must not claim the site is verified when pages were never
      // checked. Fail deterministically (the repair round writes or
      // removes the unchecked pages, or the cap is raised separately)
      // instead of silently passing with unchecked pages.
      if (uncheckedPages.length > 0) {
        return { ok: false, brief: `unchecked pages (past the ${String(pagesCheckedVal ?? 0)}-page check cap — verify them separately): ${uncheckedPages.join(', ')}`, deterministicFailure: true };
      }
      // ERR-L5 (Phase 2): a skipped build/test is unverified, not
      // passed — say so in the success brief (and as its own channel)
      // instead of letting "Preview OK" imply the build and tests ran
      // and passed.
      const suppressedNote = suppressedTypePkgs.length > 0
        ? `type gate: declared package(s) not installed locally (${suppressedTypePkgs.join(', ')}) — types degraded/substituted, not fully type-verified`
        : undefined;
      const buildTestSkipped = [buildTest.skipped, suppressedNote].filter(Boolean).join('; ') || undefined;
      execCtx.buildTestSkipped = buildTestSkipped;
      const buildTestNote = buildTestSkipped ? ` — build/test NOT verified: ${buildTestSkipped}` : '';
      // S4: deterministic checks passed — now LOOK at the page. Visual
      // findings feed the same repair rounds as a failed check: the brief
      // goes back to the model with the usual "fix every issue" prompt.
      const spentBeforeVisual = deadlineSpent();
      if (spentBeforeVisual) return spentBeforeVisual;
      const visual = await runVisualQA(targetUrl, sendEvent, execCtx);
      // M41: surface a skipped (or partially skipped) visual QA so the
      // caller can tell the USER, not only the model — the deterministic
      // result stands, but the visual appearance was not reviewed.
      const visualQaSkipped = visual.skippedReasons.length > 0 ? visual.skippedReasons.join('; ') : undefined;
      if (visualQaSkipped) execCtx.visualQaSkipped = visualQaSkipped;
      // M42: in single-page mode SEO/perf issues are report-only — they
      // used to vanish from the success brief entirely. Carry them as
      // advisory text so a missing <title> or an over-weight page is
      // visible, not silently "Preview OK". (In checkAllPages mode these
      // lists are empty on the ok path — they fail the page there.)
      const advisory: string[] = [
        ...seoIssues.map((s) => `SEO: ${s}`),
        ...perfIssues.map((p) => `Performance: ${p}`),
        ...a11yNotes.map((n) => `Accessibility note: ${n}`),
        ...gates.advisoryNotes,
        ...(gatesSkippedNote ? [gatesSkippedNote] : []),
      ];
      const advisoryNote = advisory.length > 0 ? ` Advisory — ${advisory.join('; ')}` : '';
      if (visual.ran && !visual.passed) {
        return { ok: false, brief: `Preview loads OK (HTTP ${String(statusVal ?? '')}, ${String(htmlBytesVal)} bytes), but VISUAL QA found issues:\n- ${visual.brief}${skippedNote}`, visualQaSkipped, deterministicFailure: false, skipped: buildTestSkipped };
      }
      // R1 H2 (narrowed — F-03): a SKIPPED visual QA is a verification
      // failure ONLY when a public URL exists but QA still did not run
      // (worker down, empty/oversize screenshot). In production there
      // is always a public URL, so that skip means something is wrong
      // and the build is unverified, not confirmed good. When there is
      // NO public URL at all (local dev, sandbox, tests), visual QA is
      // structurally unavailable, not a build defect: the deterministic
      // checks are the verification, the pass brief names the skip, and
      // visualQaSkipped carries the reason as its own channel (A20
      // M41). The absolute reading made every no-URL verification fail
      // forever, so the loop never reached its reviewer (F-03) — and
      // the M41 test's original ok:true expectation said the same.
      // The failure feeds the normal repair budget; a repair round
      // cannot fix an infra skip, so after the budget the turn reports
      // honestly instead of claiming "Preview OK".
      if (!visual.ran && previewPublicUrl(targetUrl, execCtx)) {
        return { ok: false, brief: `Preview loads OK (HTTP ${String(statusVal ?? '')}, ${String(htmlBytesVal)} bytes), but VISUAL QA did not run — ${visual.brief} — so the build is unverified, not confirmed good.${skippedNote}`, visualQaSkipped: visual.brief, deterministicFailure: false, skipped: buildTestSkipped };
      }
      // H19: visual QA covers the above-fold viewports only — say so,
      // and name any pass that was skipped, instead of implying full
      // visual coverage.
      const axeSuffix = execCtx.axeCaveatNote ? ` ${execCtx.axeCaveatNote}` : '';
      const visualNote = visual.ran
        ? ` — visual QA passed (above-fold viewports only; below-fold content was not visually checked)${visualQaSkipped ? `; skipped: ${visualQaSkipped}` : ''}.${axeSuffix}`
        : ` — ${visual.brief}`;
      return { ok: true, brief: `Preview OK (HTTP ${String(statusVal ?? '')}, ${String(htmlBytesVal)} bytes, ${String(scriptsCheckedVal)} inline scripts, ${String(assetsCheckedVal)} assets${pagesNote}${perfTotal !== null ? `, page weight ${String(perfTotal)} bytes (${String(perfImages ?? 0)} image bytes)` : ''}${unknownBytesNote}${uncheckedAssetsNote})${visualNote}${advisoryNote}${buildTestNote}`, visualQaSkipped, buildTestSkipped, ...(gatesSkippedNote ? { gatesSkipped: gatesSkippedNote } : {}), skipped: buildTestSkipped };
    }
    const problems: string[] = [];
    const errStr = strField(result, 'error');
    if (errStr) problems.push(`fetch error: ${errStr}`);
    // H47: without this the brief would say "failed for an unknown reason"
    // — the marker is the only thing that failed.
    if (result.isBuiltInReadyPage === true) problems.push('the preview served the built-in "Live Canvas Ready" placeholder — no real build exists at this URL yet; write the site files first');
    // H16: an empty body / JS-rendered shell fails ok with no other
    // field naming the cause — say so explicitly.
    if (result.hasVisibleText === false) problems.push('the page has no visible text (empty body or a JS-rendered shell — nothing renders without JavaScript)');
    if (result.hasDocStructure === false) problems.push('missing HTML document structure (no <!doctype>/<html>/<body>)');
    // R1 M4: an empty shell — valid document, no visible content — fails
    // with a named reason instead of the generic "unknown reason" brief.
    if (result.hasVisibleText === false) problems.push('the page renders no visible content (empty shell — JS may have failed to render)');
    const syntaxErrors = Array.isArray(result.syntaxErrors) ? result.syntaxErrors : [];
    for (const e of syntaxErrors) {
      if (isRecord(e)) {
        problems.push(`inline script #${String(numField(e, 'scriptIndex') ?? '?')} JS syntax error: ${strField(e, 'error') || 'unknown'}`);
      }
    }
    const brokenAssets = Array.isArray(result.brokenAssets) ? result.brokenAssets : [];
    for (const b of brokenAssets) {
      if (isRecord(b)) {
        problems.push(`broken asset: ${strField(b, 'url') || ''} (HTTP ${String(numField(b, 'status') ?? '?')})`);
      }
    }
    const placeholderMarkers = Array.isArray(result.placeholderMarkers)
      ? result.placeholderMarkers.filter((m): m is string => typeof m === 'string')
      : [];
    if (placeholderMarkers.length > 0) {
      problems.push(`placeholder / fake content found in the built page: ${placeholderMarkers.join(', ')} — replace it with real, working content`);
    }
    for (const s of seoIssues) problems.push(`SEO: ${s}`);
    const jsSyntaxErrors = Array.isArray(result.jsSyntaxErrors) ? result.jsSyntaxErrors : [];
    for (const j of jsSyntaxErrors) {
      if (isRecord(j)) {
        problems.push(`local JS syntax error: ${strField(j, 'url') || ''} — ${strField(j, 'error') || 'unknown'}`);
      }
    }
    // Phase 5: accessibility (fail-closed) + performance findings, each
    // naming the page + element so the repair round knows what to fix.
    const a11yIssues = Array.isArray(result.a11yIssues)
      ? result.a11yIssues.filter((m): m is string => typeof m === 'string')
      : [];
    for (const a of a11yIssues) problems.push(`Accessibility: ${a}`);
    for (const p of perfIssues) problems.push(`Performance: ${p}`);
    for (const n of a11yNotes) problems.push(`Accessibility note: ${n}`);
    // Multi-page: per-page failures, so the repair round knows exactly
    // which page is broken and how.
    for (const p of pagesVal) {
      if (!isRecord(p) || p.ok !== false) continue;
      const pageUrl = strField(p, 'url') || '';
      const pageIssues: string[] = [];
      const pErr = strField(p, 'error');
      if (pErr) pageIssues.push(`fetch error: ${pErr}`);
      if (p.isBuiltInReadyPage === true) pageIssues.push('served the built-in placeholder page — no real build at this URL');
      if (p.hasDocStructure === false) pageIssues.push('missing HTML document structure');
      for (const e of (Array.isArray(p.syntaxErrors) ? p.syntaxErrors : [])) {
        if (isRecord(e)) pageIssues.push(`inline script #${String(numField(e, 'scriptIndex') ?? '?')} JS syntax error: ${strField(e, 'error') || 'unknown'}`);
      }
      for (const b of (Array.isArray(p.brokenAssets) ? p.brokenAssets : [])) {
        if (isRecord(b)) pageIssues.push(`broken asset: ${strField(b, 'url') || ''} (HTTP ${String(numField(b, 'status') ?? '?')})`);
      }
      for (const m of (Array.isArray(p.placeholderMarkers) ? p.placeholderMarkers : [])) {
        if (typeof m === 'string') pageIssues.push(`placeholder / fake content: ${m}`);
      }
      for (const s of (Array.isArray(p.seoIssues) ? p.seoIssues : [])) {
        if (typeof s === 'string') pageIssues.push(`SEO: ${s}`);
      }
      for (const j of (Array.isArray(p.jsSyntaxErrors) ? p.jsSyntaxErrors : [])) {
        if (isRecord(j)) pageIssues.push(`local JS syntax error: ${strField(j, 'url') || ''} — ${strField(j, 'error') || 'unknown'}`);
      }
      for (const a of (Array.isArray(p.a11yIssues) ? p.a11yIssues : [])) {
        if (typeof a === 'string') pageIssues.push(`Accessibility: ${a}`);
      }
      for (const pf of (Array.isArray(p.perfIssues) ? p.perfIssues : [])) {
        if (typeof pf === 'string') pageIssues.push(`Performance: ${pf}`);
      }
      const pStatus = numField(p, 'status');
      if (pStatus && pStatus !== 200) pageIssues.push(`HTTP ${String(pStatus)}`);
      problems.push(`page ${pageUrl}: ${pageIssues.length > 0 ? pageIssues.join('; ') : 'failed'}`);
    }
    if (statusVal && statusVal !== 200) problems.push(`preview HTTP ${String(statusVal)}`);
    // M38: pages past the check cap are reported, not silently dropped.
    if (uncheckedPages.length > 0) problems.push(`unchecked pages (past the ${String(pagesCheckedVal ?? 0)}-page check cap — verify them separately): ${uncheckedPages.join(', ')}`);
    // ORC-M3: a preview failure (usually a 404/placeholder) can hide a
    // build/test failure underneath — run the project's build and tests
    // on this path too, and put a failing build/test FIRST in the brief
    // (it is the root cause; the preview symptoms follow). A passing or
    // skipped build/test leaves the preview brief unchanged.
    const spentBeforeBuildTest = deadlineSpent();
    if (spentBeforeBuildTest) return spentBeforeBuildTest;
    const buildTest = await verifyProjectBuildAndTests(sendEvent, execCtx);
    if (buildTest.skipped) execCtx.buildTestSkipped = buildTest.skipped; // C19-L8
    if (!buildTest.ok) {
      const previewBrief = problems.length > 0 ? problems.join('\n- ') : 'Live preview verification failed for an unknown reason.';
      return { ok: false, brief: `${buildTest.brief}\n- ${previewBrief}`, deterministicFailure: buildTest.deterministic ?? true, skipped: buildTest.skipped };
    }
    // L12: when the build/test step itself was skipped, say so in the
    // delivered brief — a failed verification must not imply the
    // project's build or tests ran.
    const buildTestsSkippedNote = buildTest.skipped ? ` — build/tests skipped: ${buildTest.skipped}` : '';
    // C19-M5: a preview FETCH error alone is infra, not code.
    const fetchOnly = problems.length > 0 && problems.every((pr) => pr.startsWith('fetch error:'));
    return { ok: false, brief: `${problems.length > 0 ? problems.join('\n- ') : 'Live preview verification failed for an unknown reason.'}${buildTestsSkippedNote}`, deterministicFailure: !fetchOnly, skipped: buildTest.skipped };
  } catch (err: unknown) {
    return { ok: false, brief: `verification crashed: ${errMsgText(err, 'unknown error')}`, deterministicFailure: false };
  }
}

// Compact brief for the reviewer pass: file list + head of the main page.
// Exported for the round-2 coders proof (test-r2-coders-fixes.ts).
export async function buildReviewBrief(sessionId: string | undefined, rawUserPrompt: string): Promise<string> {
  // L3: no session means no project to review — never list the shared
  // 'projects/' dir or read 'projects/index.html' (another session's
  // site). The reviewer gets the request alone and cannot approve a
  // build it cannot see.
  if (!sessionId) {
    return `User request: ${rawUserPrompt.slice(0, 500)}\n(No session project to review — no built files were listed.)`;
  }
  const dirName = `projects/${projectDirStem(sessionId)}`;
  try {
    const dir = path.resolve(process.cwd(), dirName);
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const lines: string[] = [
      `User request: ${rawUserPrompt.slice(0, 500)}`,
      `Built files in ${dirName}:`,
    ];
    for (const f of entries.filter(e => e.isFile()).slice(0, 12)) {
      try {
        const st = await fs.stat(path.join(dir, f.name));
        lines.push(`- ${f.name} (${String(st.size)} bytes)`);
      } catch { /* ignore */ }
    }
    const html = await readFileHead(path.join(dir, 'index.html'), 8192); // B14-L2
    if (html) lines.push(`\nMain index.html (first 1500 chars):\n${html.slice(0, 1500)}`);
    for (const rel of ['package.json', 'src/App.tsx', 'App.tsx', 'src/App.jsx', 'App.jsx']) {
      const content = await readFileHead(path.join(dir, rel), 8192); // B14-L2
      if (content) {
        lines.push(`\n${rel} (first 1500 chars):\n${content.slice(0, 1500)}`);
      }
    }
    // R2 N5: the reviewer checks the build against the PLAN it was
    // supposed to implement — the persisted PLAN.md + tasks.md
    // checklist (R1 M2 persisted them, but nothing read them back, so
    // the reviewer re-read code instead of the plan). Capped so the
    // brief stays near its ~2,000-token budget; absent when no plan
    // was persisted for this session.
    const persisted = await readPersistedPlan(sessionId);
    if (persisted) {
      if (persisted.planMd.trim()) lines.push(`\nPersisted plan (PLAN.md, first 1500 chars):\n${persisted.planMd.slice(0, 1500)}`);
      if (persisted.tasksMd.trim()) lines.push(`\nTask checklist (tasks.md, first 1000 chars):\n${persisted.tasksMd.slice(0, 1000)}`);
    }
    return lines.join('\n');
  } catch {
    return `User request: ${rawUserPrompt.slice(0, 500)}\n(Built files could not be listed.)`;
  }
}

// Reviewer pass (OmO Reviewer): one short, tool-free call over the same
// endpoint. Returns approved=true only on an exact "APPROVED" reply;
// when the reviewer itself is unreachable it returns
// { approved: false, skipped: true } and the caller delivers without a
// review — never block delivery on reviewer errors. (R1 F-12: the old
// comment claimed an unreachable reviewer returned approved=true; the
// code never did — the comment is corrected to match the code.)
// Exported for the round-2 verify/planner proof (test-r2-verify-planner.ts).
export async function runReviewerPass(
  endpoint: string,
  apiKey: string,
  model: string,
  headers: Record<string, string>,
  reviewBrief: string,
  usageLedger?: TurnUsage,
  trackedKey?: KeyConfig
): Promise<{ approved: boolean; findings: string; skipped?: boolean; completionTokens?: number }> {
  // R2-P3-S05-L1: reserve the reviewer send on the attempt key first;
  // a budget refusal skips the review instead of sending past the gate.
  const reserve = await reserveReviewerSend(trackedKey);
  if (!reserve.ok) {
    return { approved: false, skipped: true, findings: 'reviewer skipped — daily budget reached for this key' };
  }
  try {
    const res = await providerEndpointFetch(trackedKey?.provider ?? '', endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: 'You are a senior code reviewer. Review the built website described below for completeness and quality. Reply with exactly "APPROVED" if it fully implements the request with no material issues. Otherwise reply with a terse bullet list of concrete issues (file + defect only). No praise, no filler, and never cut validation, auth, or escaping to save tokens.' },
          { role: 'user', content: reviewBrief },
        ],
        max_tokens: 700,
        stream: false,
      }),
      signal: AbortSignal.timeout(60000),
    }, trackedKey?.baseUrl);
    // Any HTTP reply means the request reached the provider — the
    // reserved use is delivered and stays counted.
    if (!res.ok) {
      await reserve.settle(true);
      return { approved: false, skipped: true, findings: `reviewer request failed (HTTP ${String(res.status)})` };
    }
    const json: unknown = await res.json().catch(() => null);
    const choices = isRecord(json) && Array.isArray(json.choices) ? json.choices : [];
    const firstChoice = isRecord(choices[0]) ? choices[0] : undefined;
    const msgObj = firstChoice && isRecord(firstChoice.message) ? firstChoice.message : undefined;
    const text = (msgObj ? strField(msgObj, 'content') || '' : '').trim();
    let reviewerCompletionTokens = 0;
    if (text) {
      const ru = isRecord(json) && isRecord(json.usage) ? json.usage : undefined;
      const pTok = ru ? numField(ru, 'prompt_tokens') : undefined;
      const cTok = ru ? numField(ru, 'completion_tokens') : undefined;
      reviewerCompletionTokens = cTok ?? estimateTokens(text);
      if (usageLedger) addLlmStep(usageLedger, { kind: 'review', agent: 'reviewer', model, tier: costTierOfModel(model), promptTokens: pTok ?? estimateTokens(reviewBrief), completionTokens: reviewerCompletionTokens, estimated: !ru, note: 'reviewer pass' });
    }
    await reserve.settle(true);
    if (!text) return { approved: false, skipped: true, findings: 'reviewer returned no text' };
    // H50 (round-2): a clean pass is exactly "APPROVED" and nothing else.
    // The old /^approved\b/i prefix match approved "Approved, but …" —
    // a qualified approval with real findings was reported as a pass.
    if (/^approved$/i.test(text)) return { approved: true, findings: '', completionTokens: reviewerCompletionTokens };
    return { approved: false, findings: text.slice(0, 2000), completionTokens: reviewerCompletionTokens };
  } catch {
    await reserve.settle(false);
    return { approved: false, skipped: true, findings: 'reviewer request failed (network/model error)' };
  }
}

// Reviewer pass for the Gemini loop (R1 F-03): the STEP-8 conditional
// reviewer existed only in the OpenAI loop, yet Gemini is the primary
// provider path — the majority of build turns were never reviewed at
// all. Same contract as runReviewerPass (one short, tool-free call over
// the same model; exactly bare "APPROVED" passes; an unreachable
// reviewer returns { approved: false, skipped: true } and the caller
// delivers without a review — never block delivery on reviewer errors),
// but via the Gemini SDK instead of the OpenAI-compatible endpoint.
// Usage is metered as a 'review' step from usageMetadata when the
// response carries it, else estimated from the brief + reply.
export async function runGeminiReviewerPass(
  client: GoogleGenAI,
  model: string,
  reviewBrief: string,
  usageLedger?: TurnUsage,
  trackedKey?: KeyConfig
): Promise<{ approved: boolean; findings: string; skipped?: boolean; completionTokens?: number }> {
  // R2-P3-S05-L1: same reserve-then-send as runReviewerPass.
  const reserve = await reserveReviewerSend(trackedKey);
  if (!reserve.ok) {
    return { approved: false, skipped: true, findings: 'reviewer skipped — daily budget reached for this key' };
  }
  try {
    const res = await client.models.generateContent({
      model,
      contents: reviewBrief,
      config: {
        systemInstruction: 'You are a senior code reviewer. Review the built website described below for completeness and quality. Reply with exactly "APPROVED" if it fully implements the request with no material issues. Otherwise reply with a terse bullet list of concrete issues (file + defect only). No praise, no filler, and never cut validation, auth, or escaping to save tokens.',
        maxOutputTokens: 700,
      },
    });
    const text = (res.text || '').trim();
    let reviewerCompletionTokens = 0;
    if (text) {
      const meta = res.usageMetadata;
      const pTok = typeof meta?.promptTokenCount === 'number' ? meta.promptTokenCount : undefined;
      const cTok = typeof meta?.candidatesTokenCount === 'number' ? meta.candidatesTokenCount : undefined;
      reviewerCompletionTokens = cTok ?? estimateTokens(text);
      if (usageLedger) addLlmStep(usageLedger, { kind: 'review', agent: 'reviewer', model, tier: costTierOfModel(model), promptTokens: pTok ?? estimateTokens(reviewBrief), completionTokens: reviewerCompletionTokens, estimated: pTok === undefined, note: 'reviewer pass' });
    }
    await reserve.settle(true);
    if (!text) return { approved: false, skipped: true, findings: 'reviewer returned no text' };
    // H50: a clean pass is exactly "APPROVED" and nothing else.
    if (/^approved$/i.test(text)) return { approved: true, findings: '', completionTokens: reviewerCompletionTokens };
    return { approved: false, findings: text.slice(0, 2000), completionTokens: reviewerCompletionTokens };
  } catch {
    await reserve.settle(false);
    return { approved: false, skipped: true, findings: 'reviewer request failed (network/model error)' };
  }
}

// R1 C1 — Tool-failure escalation, OpenRouter only (2026-12-02, user:
// "ওপেনরাউটার করে দাও হাইড্রোজেন বাদ দিয়ে" — OpenRouter, never Hydrogen).
// When the cheap loop model fails 3 tool calls in a row or repeats the
// same call 3 times, the turn continues on the cheap chain's first
// OpenRouter :free model (google/gemma-4-31b-it:free):
//   - OpenRouter / FreeLLMAPI-router keys switch to it IN PLACE (both
//     endpoints serve OpenRouter ids) — see noteToolCall below.
//   - Any other provider (Groq/Cerebras/Mistral/Grok/custom) cannot serve
//     an OpenRouter id (it would 404), so the loop throws this error
//     AFTER recording the tool result; the outer key loop in
//     handleOrchestratedChat catches it and rotates to an OpenRouter key
//     with the parked model (see the catch there).
// The Gemini loop always throws (its chat is created once per key attempt
// with a fixed model — no in-place switch is possible there). The message
// deliberately matches NO retryable-error pattern (no 404/503/quota/auth
// wording), so the Gemini model-chain catch re-throws it instead of
// treating it as a model failure.
export class EscalateToOpenRouterError extends Error {
  /** The OpenRouter :free model the turn should continue on. */
  readonly model: string;
  constructor(model: string) {
    super(`Tool-failure escalation: continue the turn on OpenRouter ${model} — the cheap loop model kept failing tool calls.`);
    this.name = 'EscalateToOpenRouterError';
    this.model = model;
  }
}

/** Type guard for the escalation error (exported for tests). */
export function isEscalateToOpenRouterError(err: unknown): err is EscalateToOpenRouterError {
  return err instanceof EscalateToOpenRouterError;
}

/**
 * R1 M6 — the reviewer stays cheap always. Both reviewer call sites pass
 * the loop's (possibly escalated) model today, so after an escalation the
 * review pass would burn the escalated model's quota. The reviewer gets
 * the cheap chain's first Gemini id instead (a Gemini id is servable by
 * both the OpenAI-compatible endpoints and the Gemini SDK); on a cold
 * boot, when no cheap Gemini id is verified live, it keeps the loop's
 * model rather than guessing an unverified id.
 */
export function reviewerCheapModel(loopModel: string): string {
  return cheapChain().find((m) => m.startsWith('gemini-')) ?? loopModel;
}

// Stream chat with OpenAI-compatible endpoints (OpenRouter, Groq, Cerebras, Mistral, Grok, Custom) WITH full tool-calling + text-tool fallback loop
// Exported for the keyless proofs (scripts/step10-max-tokens-proof.mts
// and scripts/step15-proof.mts), which drive the loop with a stubbed
// fetch and record the request payloads — same pattern as
// runGeminiAgentLoop below.
export interface AccumulatedStreamToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ToolCallDeltaAccumulatorState {
  callsBySlot: Map<number, AccumulatedStreamToolCall>;
  idToSlot: Map<string, number>;
  lastSlotByRawIndex: Map<number, number>;
  nextSlot: number;
}

export function createToolCallDeltaAccumulatorState(): ToolCallDeltaAccumulatorState {
  return {
    callsBySlot: new Map(),
    idToSlot: new Map(),
    lastSlotByRawIndex: new Map(),
    nextSlot: 0,
  };
}

function hasCompleteJsonArguments(raw: string): boolean {
  const t = raw.trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return false;
  try {
    const parsed: unknown = JSON.parse(t);
    return isRecord(parsed);
  } catch {
    return false;
  }
}

/**
 * Merge OpenAI-compatible SSE `delta.tool_calls` safely across all providers.
 * Google Gemini's OpenAI-compatible SSE endpoint frequently omits `index` or
 * sends `index: 0` on ALL parallel tool calls in a round (with distinct `id`s
 * or complete `{ name, arguments }` entries). Keying solely by `index ?? 0`
 * previously collapsed parallel calls into slot 0 and concatenated names like
 * `read_skillread_skillread_skillomo_coordinate`.
 */
export function accumulateStreamToolCallDelta(
  state: ToolCallDeltaAccumulatorState,
  rawToolCalls: unknown[],
  round: number,
  knownToolNames: ReadonlySet<string> = KNOWN_TOOL_NAMES,
  budget?: RoundStreamBudget,
): boolean {
  for (const tcRaw of rawToolCalls) {
    if (!isRecord(tcRaw)) continue;
    const rawIdx = numField(tcRaw, 'index');
    const tcId = strField(tcRaw, 'id');
    const fnObj = isRecord(tcRaw.function) ? tcRaw.function : null;
    const fnName = fnObj ? strField(fnObj, 'name') : undefined;
    // R2-P2-S01-L4: some OpenAI-compatible providers send
    // function.arguments as a JSON object, not a string — strField
    // dropped it and the call executed with {}. Stringify the object;
    // the append below is guarded so a repeated object delta for the
    // same slot cannot concatenate into invalid JSON.
    const fnArgsRaw = fnObj?.arguments;
    const fnArgs = typeof fnArgsRaw === 'string'
      ? fnArgsRaw
      : (isRecord(fnArgsRaw) ? JSON.stringify(fnArgsRaw) : undefined);
    const fnArgsIsObject = isRecord(fnArgsRaw);

    let slot: number;
    if (tcId) {
      const mappedSlot = state.idToSlot.get(tcId);
      if (mappedSlot !== undefined) {
        slot = mappedSlot;
      } else if (rawIdx !== undefined && !state.callsBySlot.has(rawIdx)) {
        slot = rawIdx;
        state.idToSlot.set(tcId, slot);
      } else {
        slot = state.nextSlot;
        state.idToSlot.set(tcId, slot);
      }
    } else {
      const candidateSlot =
        rawIdx !== undefined
          ? state.lastSlotByRawIndex.get(rawIdx)
          : (rawToolCalls.length > 1 ? undefined : state.lastSlotByRawIndex.get(0));
      if (candidateSlot !== undefined) {
        const prevCall = state.callsBySlot.get(candidateSlot);
        const startsNewCall =
          Boolean(prevCall?.function.name) &&
          Boolean(fnName) &&
          (hasCompleteJsonArguments(prevCall!.function.arguments) ||
            (knownToolNames.has(prevCall!.function.name) && knownToolNames.has(fnName!)));
        slot = startsNewCall ? state.nextSlot : candidateSlot;
      } else {
        slot = rawIdx !== undefined && !state.callsBySlot.has(rawIdx) ? rawIdx : state.nextSlot;
      }
    }

    state.lastSlotByRawIndex.set(rawIdx ?? 0, slot);
    if (slot >= state.nextSlot) state.nextSlot = slot + 1;

    const existing = state.callsBySlot.get(slot) || {
      id: tcId || `call_${String(round)}_${String(slot)}_${String(Date.now())}`,
      type: 'function' as const,
      function: { name: '', arguments: '' },
    };
    if (tcId) existing.id = tcId;
    // RAM S14: count name/args against the round ceiling BEFORE
    // appending; on breach stop accumulating (caller aborts the round,
    // so the partial call never executes).
    if (fnName) {
      if (budget && !budget.add(fnName)) { state.callsBySlot.set(slot, existing); return false; }
      existing.function.name += fnName;
    }
    if (fnArgs && !(fnArgsIsObject && existing.function.arguments)) {
      if (budget && !budget.add(fnArgs)) { state.callsBySlot.set(slot, existing); return false; }
      existing.function.arguments += fnArgs;
    }
    state.callsBySlot.set(slot, existing);
  }
  return true;
}

export async function streamOpenAICompatible(
  ...args: Parameters<typeof streamOpenAICompatibleInner>
): Promise<string> {
  // C03-M10 + Pass4 M3: coding-loop lane slot accounting (released
  // on any exit). The acquire is atomic and THROWS when the lane is
  // at its concurrency cap, so this attempt fails over to the next
  // lane instead of over-admitting past the cap.
  const slot = acquireFreeLaneSlot(args[11]?.id);
  try {
    return await streamOpenAICompatibleInner(...args);
  } finally {
    releaseFreeLaneSlot(slot);
  }
}
async function streamOpenAICompatibleInner(
  endpoint: string,
  apiKey: string,
  model: string,
  headers: Record<string, string>,
  messages: unknown[],
  mode: string,
  sendEvent: SseSendEvent,
  systemOptions: SystemInstructionOptions = {},
  execCtx: ToolExecutionContext = {},
  enrichedLastMessage?: string,
  rawUserPrompt: string = '',
  trackedKey?: KeyConfig,
  allowTools: boolean = true,
  planningEffort?: PlanningEffort,
  usageLedger?: TurnUsage,
  checkpoint?: TurnCheckpoint
): Promise<string> {
  // Thread the turn's raw user prompt for the Railway destructive
  // gate (tools.ts reads execCtx.userMessage): a destructive Railway
  // tool runs only when the user's own words asked for it.
  if (!execCtx.userMessage && rawUserPrompt) execCtx.userMessage = rawUserPrompt;
  // INTEGRATION (2026-12-10): the deterministic compile check resolves
  // the project dir from execCtx.sessionId (ownedSessionProjectDir).
  // Direct loop callers (tests, probes) pass the session id in
  // systemOptions only, leaving execCtx.sessionId undefined — the
  // compile check then fails with "no session id" and the final check
  // reports the turn "still failing" even though the build was repaired
  // (test-r2-verify F-02 OA). Production callers already set it on
  // execCtx (buildExecCtx), so this is a no-op there.
  if (!execCtx.sessionId && systemOptions.sessionId) execCtx.sessionId = systemOptions.sessionId;
  // STEP 15 (a): resume from the checkpoint when a previous key already
  // ran rounds this turn — reuse the SAME messages array (shared by
  // reference, so pushes below persist into the checkpoint) instead of
  // rebuilding from `messages` and re-running every tool call.
  let openAiMessages: OpenAIMessage[] = checkpoint?.openAiMessages?.length
    ? checkpoint.openAiMessages
    : convertToOpenAIMessages(messages, mode, systemOptions, enrichedLastMessage);
  // R2-P2-S01-M4 + R2-P3-S01-M2: a boot-restored tail has no system
  // prompt (the persisted tail deliberately drops index 0) and may
  // carry orphaned tool messages / truncated arguments. Rebuild
  // [system, ...sanitised tail] before the first request. The
  // openAiTailRestored mark decides — NOT the first role: a tail whose
  // slice starts at a mid-conversation system note (handoff / summary)
  // used to skip sanitisation entirely. An in-turn checkpoint (live
  // messages, already system-headed) is untouched.
  if (openAiMessages.length > 0
    && (checkpoint?.openAiTailRestored || openAiMessages[0].role !== 'system')) {
    openAiMessages = [
      { role: 'system', content: getNexusSystemInstruction(mode, systemOptions) },
      ...sanitizeRestoredOpenAiTail(openAiMessages as PersistedOpenAIMessageSummary[]),
    ];
    if (checkpoint) {
      checkpoint.openAiMessages = openAiMessages;
      checkpoint.openAiTailRestored = false;
    }
  }
  if (checkpoint && !checkpoint.openAiMessages) checkpoint.openAiMessages = openAiMessages;
  // FreeAI free tier (S1/R04 §5): recognised by the synthetic key id
  // or the marked execCtx. No MCP tools at all, declarations filtered
  // to the free allowlist (execution re-checks in
  // executeToolWithLiveEvents), no verify/worker wake, no escalation
  // to OpenRouter, no modelChain catalog writes for FreeAI ids.
  const freeTierLoop = isFreeTierKeyId(trackedKey?.id) || isFreeTierExecCtx(execCtx);
  // MCP tools for this turn (lazy start inside getMcpTools; [] when
  // signed out / none enabled / all down — never throws).
  const mcpToolsForTurn = allowTools && !freeTierLoop ? await getMcpTools(execCtx) : [];
  const openAiDeclared = selectTurnTools(serverTools, {
    pairingId: execCtx.pairingId ?? null,
    mode,
    prompt: rawUserPrompt,
    browserWork: Boolean(systemOptions.browserWork),
    isBuildOrAction: isActionOrBuildPrompt(rawUserPrompt),
  });
  // Pass1 A05-M10: thread the declared set so the executor refuses
  // calls outside it (legacy fallback names stay exempt there).
  execCtx.declaredToolNames = new Set(openAiDeclared.map((t) => t.name).filter((n): n is string => Boolean(n)));
  const openAiTools = allowTools
    ? [
      ...toOpenAITools(openAiDeclared).filter((t) => {
        if (!freeTierLoop) return true;
        const fn = isRecord(t.function) ? t.function : null;
        return typeof fn?.name === 'string' && isFreeTierToolAllowed(fn.name);
      }),
      ...mcpToOpenAITools(mcpToolsForTurn),
    ]
    : [];
  let targetModel = model;
  let toolsEnabled = allowTools;
  let committedText = checkpoint?.committedText ?? '';
  let didMutateFiles = checkpoint?.didMutateFiles ?? false;
  let calledAnyTool = checkpoint?.calledAnyTool ?? false;
  const mutatedFiles = new Set<string>(checkpoint?.mutatedFiles ?? []);
  // STEP 15 (b): the tool-schema cost, counted once per round below (only
  // on the estimate path — provider-reported usage already includes it).
  const toolsSchemaTokens = toolsSchemaTokensEstimate(JSON.stringify(openAiTools).length);
  const syncCheckpoint = (): void => {
    if (!checkpoint) return;
    checkpoint.committedText = committedText;
    checkpoint.didMutateFiles = didMutateFiles;
    checkpoint.calledAnyTool = calledAnyTool;
    checkpoint.mutatedFiles = [...mutatedFiles];
    // A20-H10/H17/M18: plan-first + repair/continuation budgets persist
    // across key rotations (per-turn, not per-attempt).
    checkpoint.planCompleted = planCompleted;
    checkpoint.skillsRead = [...skillsRead];
    checkpoint.repairRounds = repairRounds;
    checkpoint.finalRoundExtensions = finalRoundExtensions;
    checkpoint.repairOutputTokens = repairOutputTokens;
    checkpoint.turnStartedAtMs = turnStartedAtMs;
    checkpoint.verificationDone = verificationDone;
    // D-slice: the deterministic compile verdict rides the same
    // checkpoint sync as verificationDone, so it persists to disk.
    checkpoint.compileVerdict = execCtx.lastCompileVerdict;
    checkpoint.continuationNudges = continuationNudges;
    checkpoint.reviewed = reviewed;
    // A20-M19: cross-provider resume — the Gemini loop reads
    // geminiLastToolResults for its resume brief, so the OpenAI loop
    // writes a truncated summary of its last tool results here (and
    // marks progress, so the Gemini resume brief is used at all).
    const toolSummary = openAiMessages.slice(-30)
      .filter((m) => m.role === 'tool' && typeof m.content === 'string' && m.content.trim())
      .slice(-3)
      .map((m) => (m.content as string).slice(0, 300))
      .join('\n');
    if (toolSummary) {
      checkpoint.geminiLastToolResults = toolSummary.slice(0, 1000);
      checkpoint.geminiHasProgress = true;
    }
    checkpoint.verifyFailures = verifyFailures;
    checkpoint.verificationFailedThisTurn = verificationFailedThisTurn;
    checkpoint.repairBriefOutstanding = repairBriefOutstanding;
    checkpoint.repairMeteringActive = repairMeteringActive;
    checkpoint.verifyEscalationParked = verifyEscalationParked;
    checkpoint.failedToolCalls = failedToolCalls;
    checkpoint.consecutiveToolFailures = consecutiveToolFailures;
    checkpoint.lastToolFailedName = lastToolFailed?.name;
    checkpoint.lastToolFailedError = lastToolFailed?.error;
    checkpoint.toolCallCounts = Object.fromEntries([...toolCallCounts.entries()].slice(-100));
    checkpoint.mutatedChars = mutatedChars;
    checkpoint.escalatedToOpenRouter = escalatedToOpenRouter;
    checkpoint.repeatedCompileFailures = execCtx.repeatedCompileFailures ?? checkpoint.repeatedCompileFailures;
    checkpoint.buildTestSkipped = execCtx.buildTestSkipped;
    checkpoint.visualQaSkipped = execCtx.visualQaSkipped;
    checkpoint.gatesSkipped = execCtx.gatesSkipped;
    // C19-L4: fold parallel-coder tokens, persist metering/note flags.
    if (execCtx.repairExtraOutputTokens) {
      repairOutputTokens += execCtx.repairExtraOutputTokens;
      execCtx.repairExtraOutputTokens = 0;
      checkpoint.repairOutputTokens = repairOutputTokens;
    }
    checkpoint.repairMeteringRounds = repairMeteringRounds;
    checkpoint.visualQaSkippedNoted = visualQaSkippedNoted;
    checkpoint.buildTestSkippedNoted = buildTestSkippedNoted;
    checkpoint.gatesSkippedNoted = gatesSkippedNoted;
    checkpoint.onSync?.(checkpoint);
  };
  let continuationNudges = checkpoint?.continuationNudges ?? 0;
  const turnReadCache = createInTurnReadCache(systemOptions.sessionId);
  const requiresImplementation = isActionOrBuildPrompt(rawUserPrompt);
  // BROWSER WORK: the model works in the live browser, never in workspace
  // files — so the file-write nudges below must not fire, and the
  // Planner -> Coder -> Reviewer team must not run. requiresImplementation
  // stays true on purpose: the PLAN-FIRST guard remains armed as a
  // backstop, so a stray file-write call is refused instead of executed.
  const browserWorkMode = Boolean(systemOptions.browserWork);

  // Quality-ordered failover state: the turn's task class, the tier it
  // started at, and whether a tier drop has already been surfaced.
  const classified = classifyTask(rawUserPrompt);
  const turnTask: TaskKind = classified === 'reasoning' ? 'planning' : classified;
  const startModel = targetModel;
  let degradationNoted = false;

  // Tiered-routing guardrail state: the cheap loop model (Tier 1) is watched
  // for bad tool choices. 3 consecutive tool failures, or the same tool+args
  // 3 times, escalates the turn to an OpenRouter free model once (2026-12-02,
  // user: "ওপেনরাউটার করে দাও হাইড্রোজেন বাদ দিয়ে" — Hydrogen is never the
  // escalation target).
  // 3 times, escalates the turn to the OpenRouter :free model once (R1 C1
  // — never Hydrogen). On OpenRouter / FreeLLMAPI-router keys the switch
  // happens in place; on any other provider the escalation is parked in
  // pendingEscalation and thrown after the batch's tool results are
  // recorded (see throwPendingEscalation below), so the outer key loop
  // can rotate to an OpenRouter key with the parked model.
  let consecutiveToolFailures = checkpoint?.consecutiveToolFailures ?? 0;
  // Analyze-phase death watch (2026-12-02 live re-proof): the turn died
  // before omo_coordinate — 5 failed view_file calls (absolute-path
  // doubling), zero files, no error to the user. The parallel-coder
  // guard below never fires there because the coders never ran. Track
  // whether the turn's LAST tool call failed and how many failed in
  // total, so the post-loop guard can report the death honestly instead
  // of ending silently. A single failed probe followed by a question
  // must NOT trip it (threshold >= 2 failed calls).
  let failedToolCalls = checkpoint?.failedToolCalls ?? 0;
  let lastToolFailed: { name: string; error: string } | null = checkpoint?.lastToolFailedName
    ? { name: checkpoint.lastToolFailedName, error: checkpoint.lastToolFailedError ?? 'tool call failed' }
    : null;
  const toolCallCounts = new Map<string, number>(Object.entries(checkpoint?.toolCallCounts ?? {}));
  // (mutatedFiles is declared above, from the checkpoint — shared so a
  // resumed turn keeps the written-files list.)
  // STEP 8 (P1): total chars written this turn — the reviewer gate's
  // "large diff" signal. Accumulated in noteToolCall (successful writes
  // only); counts the new content, so a 1-line edit to a big file stays
  // small while a full-page write counts in full.
  let mutatedChars = checkpoint?.mutatedChars ?? 0;
  let escalatedToOpenRouter = checkpoint?.escalatedToOpenRouter ?? false;
  // Parked cross-provider escalation: set by noteToolCall when the guard
  // fires on a key whose provider cannot serve an OpenRouter model id.
  // Thrown (as EscalateToOpenRouterError) at the end of the tool branch —
  // after the tool result is recorded and the checkpoint synced, so the
  // next key attempt resumes with a consistent history — and the outer
  // key loop rotates to an OpenRouter key with this model.
  /** R1 C1: parked cross-provider escalation — set by noteToolCall, thrown by throwPendingEscalation after the batch is recorded. */
  let pendingEscalation: EscalateToOpenRouterError | null = null;

  /** Throw the parked escalation, if any — called at the end of each tool batch, after the tool results + checkpoint are recorded. */
  const throwPendingEscalation = (): void => {
    if (!pendingEscalation) return;
    const err = pendingEscalation;
    pendingEscalation = null;
    openAiMessages.push({ role: 'system', content: handoffNote(targetModel, 'escalated to OpenRouter free after repeated tool failures', err.model) });
    throw err;
  };

  /** Compact handoff brief (~200-300 tokens): what was done, key files, tool
   * counts, last result — never the full tool output. The new model reads
   * only the files it needs. */
  const buildHandoffBrief = (): string => {
    const topCalls = [...toolCallCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4)
      .map(([k, n]) => `${k.split(':')[0]} ×${String(n)}`).join(', ') || 'none yet';
    const files = [...mutatedFiles].slice(0, 10).join(', ') || 'none yet';
    const lastTool = [...openAiMessages].reverse().find((m) => m.role === 'tool');
    const lastResult = lastTool && typeof lastTool.content === 'string' ? lastTool.content.slice(0, 300) : '';
    return `[HANDOFF BRIEF — continue from here; do NOT re-read everything. Files written so far: ${files}. Tool calls this turn: ${topCalls}. Last tool result (truncated): ${lastResult || 'none'}]`;
  };

  /** Switch to another model mid-turn: record the failure, hand off context, and surface a tier drop honestly. */
  const switchModel = (nextModel: string, reason: string) => {
    const prev = targetModel;
    targetModel = nextModel;
    const brief = buildHandoffBrief();
    openAiMessages.push({ role: 'system', content: handoffNote(prev, reason, nextModel) + (brief ? `\n\n${brief}` : '') });
    checkpoint?.onFailover?.({
      keyId: trackedKey?.id,
      keyName: trackedKey?.name,
      provider: trackedKey?.provider,
      model: prev,
      nextModel,
      reason,
    });
    const deg = degradationBetween(startModel, nextModel, turnTask);
    if (deg.dropped && !degradationNoted) {
      degradationNoted = true;
      const msgText = `⚠️ ${prev} (${reason}) — failing over to ${nextModel} (tier ${String(deg.toTier)}).`;
      sendEvent({ type: 'action', action: msgText });
      emitActionStep(sendEvent, 'command', `Failover: ${prev} → ${nextModel}`, scrubKeyMaterial(reason), { status: 'done' });
    } else {
      sendEvent({ type: 'action', action: `⚡ ${prev} failed (${reason}) — moving to ${nextModel}...` });
      emitActionStep(sendEvent, 'command', `Failover: ${prev} → ${nextModel}`, scrubKeyMaterial(reason), { status: 'done' });
    }
  };

  /** Watch one tool call for the escalation guardrail. Call after every tool
   * execution in this loop. Escalates to the OpenRouter :free model once
   * when the cheap loop model fails 3 tool calls in a row or repeats the
   * same call 3 times (R1 C1 — never Hydrogen). */
  const noteToolCall = (toolName: string, args: Record<string, unknown>, toolResult: Record<string, unknown>): void => {
    if (usageLedger) addToolCall(usageLedger, false);
    const key = toolCallCountKey(toolName, args);
    toolCallCounts.set(key, (toolCallCounts.get(key) || 0) + 1);
    while (toolCallCounts.size > 200) {
      const oldest = toolCallCounts.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      toolCallCounts.delete(oldest);
    }
    const failed = Boolean(toolResult.error || toolResult.success === false);
    consecutiveToolFailures = failed ? consecutiveToolFailures + 1 : 0;
    // Analyze-phase death watch (see above): only the LAST call's outcome
    // counts — a failure followed by a successful call means the turn
    // recovered, and the post-loop guard must stay quiet.
    if (failed) {
      failedToolCalls++;
      lastToolFailed = {
        name: toolName,
        error: typeof toolResult.error === 'string' ? toolResult.error : 'tool call failed',
      };
      if (FILE_WRITE_TOOL_NAMES.has(toolName)) {
        const target = strField(args, 'TargetFile') || strField(args, 'filePath') || strField(args, 'path');
        if (target) {
          checkpoint?.failedFiles?.push(target);
          checkpoint?.onFailedFile?.(target);
        }
      }
    } else {
      lastToolFailed = null;
    }
    // R4 M-1 + L-2: one shared mutation rule (see toolCallMutation) —
    // deletes/moves join mutatedFiles too, and a shell command that
    // changed files joins even when it exited non-zero. A refused or
    // failed file write still changed nothing on disk, so it must not
    // join mutatedFiles (R3 F-01).
    for (const f of toolCallMutation(toolName, toolResult, args).files) mutatedFiles.add(f);
    if (['write_to_file', 'fileWrite', 'replace_file_content', 'fileEdit', 'multi_replace_file_content'].includes(toolName) && !failed) {
      // STEP 8 (P1): only successful writes grow the diff — a refused or
      // failed write changed nothing on disk.
      mutatedChars += writtenCharsForToolCall(toolName, args);
    }
    // A20-L30: a shell command that changed files grows the diff too —
    // writtenCharsForToolCall returns 0 for run_command, so a build
    // written entirely via the shell never tripped the reviewer's
    // large-diff chars leg. Sizes come from disk (shellWrittenChars).
    if ((toolName === 'run_command' || toolName === 'bash') && toolCallMutation(toolName, toolResult, args).mutated) {
      mutatedChars += shellWrittenChars(toolName, toolResult, execCtx.sessionId);
    }
    // Parallel build: files the background coders wrote (attached to the
    // omo_coordinate result as modifiedFiles) count as mutations, so the
    // verify-then-fix + reviewer gates below check the merged result as
    // today. (verificationDone / reviewed are declared just below this
    // closure — they are only read at call time, during rounds, so this is
    // safe.)
    // R3 F-01: same success gate — a failed parallel build wrote
    // nothing, so its claimed files must not mark the turn mutated.
    if (!failed && Array.isArray(toolResult.modifiedFiles) && toolResult.modifiedFiles.length) {
      for (const f of toolResult.modifiedFiles) {
        if (typeof f === 'string') mutatedFiles.add(f);
      }
      didMutateFiles = true;
      verificationDone = false;
      reviewed = false;
    }
    // R1 M5: a tool execution answers the outstanding repair brief — the
    // model engaged with the repair, so the post-loop hook may re-verify
    // (see repairBriefOutstanding below).
    repairBriefOutstanding = false;
    if (escalatedToOpenRouter) return;
    // Free tier never escalates to OpenRouter (no such key exists for
    // the visitor; the parked error would just burn an attempt).
    if (freeTierLoop) return;
    const isCheapLoop = cheapChain().includes(targetModel) || targetModel.startsWith('auto:');
    if (!isCheapLoop) return;
    const repeated = (toolCallCounts.get(key) || 0) >= 3;
    if (consecutiveToolFailures >= 3 || repeated) {
      escalatedToOpenRouter = true;
      const why = repeated
        ? `the cheap loop model repeated the same tool call 3 times (${toolName})`
        : `the cheap loop model failed ${String(consecutiveToolFailures)} tool calls in a row`;
      // R1 C1: the escalation target is the cheap chain's first verified
      // OpenRouter :free model — never Hydrogen. No verified target (cold
      // boot) means no escalation at all, never a hardcoded id (A20 M17).
      const freeModel = firstCheapOpenRouterFreeModel();
      if (!freeModel) return;
      if (trackedKey?.provider === 'openrouter' || trackedKey?.provider === 'freellmapi') {
        // Both endpoints serve OpenRouter ids — switch in place.
        sendEvent({ type: 'action', action: `⬆️ Escalating to OpenRouter ${freeModel} — ${why}.` });
        switchModel(freeModel, `escalated to OpenRouter free model: ${why}`);
      } else {
        // Any other provider cannot serve an OpenRouter id (it would
        // 404) — park the escalation; it is thrown after this batch's
        // tool results are recorded, and the outer key loop rotates to
        // an OpenRouter key with the parked model.
        sendEvent({ type: 'action', action: `⬆️ Escalating to OpenRouter ${freeModel} — ${why}. Rotating to an OpenRouter key...` });
        pendingEscalation = new EscalateToOpenRouterError(freeModel);
      }
    }
  };

  // Performance-loop state (plan-first / verify-then-fix / reviewer)
  // Multi-agent team: Planner -> Coder -> Reviewer -> Tester, sequential,
  // 1 active at a time. Status events drive the TeamStatus UI panel.
  // Disabled for browser-work turns (no build, no team).
  const teamEnabled = allowTools && requiresImplementation && !browserWorkMode;
  let teamPlannerDone = false;
  let teamTesterDone = false;
  let lastFailureForLesson = '';
  // ORC-M1: A20-M21 final-round extensions this turn (capped at
  // MAX_FINAL_ROUND_EXTENSIONS = 1) — the Gemini loop holds its own.
  // R2-P2-S01-M5: seeded from the checkpoint so the cap is per turn.
  let finalRoundExtensions = checkpoint?.finalRoundExtensions ?? 0;
  if (teamEnabled) {
    sendEvent({ type: 'agent_status', agent: 'planner', status: 'working' });
  }
  let planCompleted: boolean = checkpoint?.planCompleted ?? false;
  let verificationDone = checkpoint?.verificationDone ?? false;
  let reviewed = checkpoint?.reviewed ?? false;
  // STEP 8 (P1): sticky for the turn — set the first time verification
  // fails, never cleared, so a later passing verification still counts as
  // "failed and was fixed" for the reviewer gate.
  let verificationFailedThisTurn = checkpoint?.verificationFailedThisTurn ?? false;
  let repairRounds = checkpoint?.repairRounds ?? 0;
  let lastVerificationBrief = '';
  // Repair-budget state (2026-12-05): repairOutputTokens meters model
  // output spent on repair rounds (see recordRoundUsage), turnStartedAtMs
  // anchors the TURN_MAX_MS wall-clock cap, and repairCapStop records
  // the first cap hit so the turn reports it instead of stopping
  // silently. Both counters persist in TurnCheckpoint (syncCheckpoint)
  // like repairRounds — a resumed turn gets no fresh budget.
  let repairOutputTokens = checkpoint?.repairOutputTokens ?? 0;
  const turnStartedAtMs = checkpoint?.turnStartedAtMs && checkpoint.turnStartedAtMs > 0
    ? checkpoint.turnStartedAtMs
    : Date.now();
  // ORC-L3: thread the turn deadline through execCtx so tools and verify
  // can refuse new work past it when enforced.
  // Note: For live user turns, turn time limits are disabled so tasks run to completion.
  if (isTurnTimeLimitEnforced(execCtx)) {
    execCtx.turnDeadlineMs = turnStartedAtMs + TURN_MAX_MS;
  } else {
    delete execCtx.turnDeadlineMs;
  }
  let repairCapStop: RepairBudgetCheck | null = null;
  /** The single gate for dispatching one more repair round — all three
   * bounds (rounds + tokens + wall clock) plus the escalation desync
   * fix and the 3rd-round deterministic-only gate. `prospective` is the
   * verify-failure count AFTER the failure now being handled (a verify
   * failure) or unchanged (a reviewer rejection, which is not a verify
   * failure). F1: identical compile failures count against the repair
   * budget too (execCtx.repeatedCompileFailures, charged in
   * executeToolWithLiveEvents) — a repeated in-loop compile failure is
   * a wasted repair attempt even though no verify round dispatched it. */
  const checkRepairBudget = (deterministicFailure: boolean, prospectiveVerifyFailures: number): RepairBudgetCheck =>
    repairBudgetCheck(
      { repairRounds: repairRounds + (execCtx.repeatedCompileFailures ?? 0), verifyFailures: prospectiveVerifyFailures, repairOutputTokens: repairOutputTokens + (execCtx.repairExtraOutputTokens ?? 0), turnStartedAtMs: isTurnTimeLimitEnforced(execCtx) ? turnStartedAtMs : 0, repeatedCompileFailures: execCtx.repeatedCompileFailures ?? 0 },
      { nowMs: Date.now(), deterministicFailure },
    );
  /** Record a cap hit: live event now, clear note in the delivered text
   * (appended once — guarded by repairCapStop). No repair is dispatched. */
  const noteRepairCap = (check: RepairBudgetCheck, brief: string): void => {
    if (repairCapStop) return;
    repairCapStop = check;
    lastVerificationBrief = brief;
    sendEvent({ type: 'action', action: `⚠️ Repair stopped — ${check.detail}.` });
    committedText += `\n\n${repairCapStopNote(check, brief)}`;
  };
  // VER-M4: surface a skipped visual QA in the delivered text — the
  // verify brief carries it, but callers ignore the brief on success,
  // so the user would never learn the appearance was not reviewed.
  // Appended once per turn (every verify success site calls this).
  let visualQaSkippedNoted = checkpoint?.visualQaSkippedNoted ?? committedText.includes('[Note: visual QA was skipped'); // C19-L4
  const noteVisualQaSkipped = (verification: { visualQaSkipped?: string }): void => {
    if (!verification.visualQaSkipped || visualQaSkippedNoted) return;
    visualQaSkippedNoted = true;
    committedText += `\n\n[Note: visual QA was skipped (${verification.visualQaSkipped}) — the build passed the deterministic checks but its appearance was not reviewed.]`;
  };
  // ERR-L5 (follow-up): mirror the visual-QA note — the verify brief
  // carries buildTestSkipped, but callers ignore the brief on success,
  // so a no-script project used to deliver "Preview OK" with nothing
  // saying the build/tests never ran. Appended once per turn.
  let buildTestSkippedNoted = checkpoint?.buildTestSkippedNoted ?? committedText.includes('[Note: build/test NOT verified'); // C19-L4
  let gatesSkippedNoted = checkpoint?.gatesSkippedNoted ?? committedText.includes('does not include those code-quality gates');
  const noteGatesSkipped = (verification: { gatesSkipped?: string }): void => {
    if (!verification.gatesSkipped || gatesSkippedNoted) return;
    gatesSkippedNoted = true;
    committedText += `\n\n[Note: ${verification.gatesSkipped} — "verified" does not include those code-quality gates.]`;
  };
  const noteBuildTestSkipped = (verification: { buildTestSkipped?: string }): void => {
    if (!verification.buildTestSkipped || buildTestSkippedNoted) return;
    buildTestSkippedNoted = true;
    committedText += `\n\n[Note: build/test NOT verified (${verification.buildTestSkipped}) — the preview loads, but that part of verification did not run deterministically, so the build was not fully verified.]`;
  };
  // R1 H1/M5: verify-gated escalation state, counted SEPARATELY from the
  // shared repair budget (repairRounds) — the escalation decision keys on
  // consecutive verify failures, not on repairs dispatched.
  // repairBriefOutstanding marks a pushed-but-unanswered repair brief:
  // while it is set, the post-loop hook must not re-verify the same
  // unchanged files as a new failure (that burned a repair round with
  // zero repair attempted). Any tool execution clears it (noteToolCall).
  // verifyEscalationParked names an escalation that was decided but
  // could not switch on this key — it is named in the final note.
  let verifyFailures = checkpoint?.verifyFailures ?? 0;
  let repairMeteringActive = checkpoint?.repairMeteringActive ?? false;
  let repairMeteringRounds = checkpoint?.repairMeteringRounds ?? 0; // C19-L4 persisted
  let repairBriefOutstanding = checkpoint?.repairBriefOutstanding ?? false;
  let verifyEscalationParked = checkpoint?.verifyEscalationParked ?? ''; // B19-L5: persisted across rotation/restart
  // R1 M1: stuck-loop detection (Qwen's loop detection, agentLoop.ts).
  // Two repeats above the escalation guard's threshold: the guard always
  // gets first say on cheap models (it escalates / throws there), and an
  // in-place escalation deserves a round on the new model plus one
  // confirmation before the turn is declared stuck. The tracker is the
  // backstop for Hydrogen / cold-boot turns where the guard cannot fire.
  const loopTracker = createLoopTracker(LOOP_DETECTION_REPEATS + 2);
  // R1 F-05: skills actually read this turn (successful read_skill
  // results only) + whether this is a front-end build, for the
  // plan-first gate's frontend-design enforcement below.
  const skillsRead = new Set(checkpoint?.skillsRead ?? []);
  const frontendBuild = isFrontendBuildPrompt(rawUserPrompt);
  // R1 F-05: record a plan step AND which skill was read (a real,
  // non-empty read_skill result only — a 'list' or an error counts for
  // neither). Called after every tool execution in both loops.
  const notePlanTool = (toolName: string, args: Record<string, unknown>, toolResult: Record<string, unknown>): boolean => {
    // Returns whether this call completed the plan; the call sites
    // assign planCompleted in the loop body so the type checker can see
    // the assignment (an assignment only inside this closure narrows
    // planCompleted to false at the team-status check, a false positive).
    const completedPlan = PLAN_TOOLS.has(toolName) && isRealPlanResult(toolName, toolResult);
    if (toolName === 'read_skill' && isRealPlanResult(toolName, toolResult)) {
      const skillName = skillNameFromArgs(args);
      if (skillName) skillsRead.add(skillName);
    }
    return completedPlan;
  };
  // R1 F-05: why the first write is still blocked, or null when the
  // gate passes. The old gate accepted ANY plan tool, so a build that
  // called only read_skill('bd-shop-frontend') + omo_coordinate wrote
  // without ever loading frontend-design, although the prompt calls
  // that read mandatory for front-end builds.
  const planBlockReason = (): string | null => {
    if (!requiresImplementation) return null;
    if (!planCompleted && isFreeTierExecCtx(execCtx)) return 'PLAN-FIRST: call read_skill for each relevant skill before writing code (omo_coordinate is not available on this free turn). For front-end builds read_skill(\'frontend-design\') is required — plus read_skill(\'frontend-developer\') for React apps.';
    if (!planCompleted) return 'PLAN-FIRST: no plan step has run yet. Before writing any code, call omo_coordinate with the task (Architect → Executor → Reviewer) and read_skill for each relevant skill. For front-end builds (website, landing page, dashboard, store, portfolio, game, or any UI), read_skill(\'frontend-design\') is required — plus read_skill(\'frontend-developer\') for React apps. Only call ask_question if the request is genuinely ambiguous — otherwise plan with sensible defaults and proceed.';
    if (frontendBuild && !skillsRead.has('frontend-design')) return 'PLAN-FIRST: a plan step ran, but this is a front-end build and read_skill(\'frontend-design\') has not been called yet — it is mandatory before the first write (anti-AI-slop, real state, responsive). Call read_skill with SkillName \'frontend-design\' first, then write.';
    return null;
  };

  // STEP 15 (a): total rounds across key rotations are capped at 16
  // BASE rounds plus up to 6 repair rounds (MAX_REPAIR_ROUNDS = 3
  // repairs x +2 rounds each) — 22 total, 50 for browser-work turns
  // (44 + 6). R3 F-05: the old comment promised "16 rounds total",
  // which the +2 repair extensions break (a resumed turn at 15/16
  // could reach 22). The budget itself is unchanged and bounded; only
  // the wording was wrong. A resumed turn continues its round budget,
  // it does not get a fresh 16.
  // Phase 5: a browser-work turn runs a long task (up to 40 drive
  // actions), so it gets the task's round budget instead — 16 rounds
  // could never spend a 40-action budget.
  // R1 F-10: `let`, not `const` — a repair round queued on the final
  // round extends the budget by two rounds (bounded by
  // MAX_REPAIR_ROUNDS), so a last-round verification failure can be
  // repaired instead of delivered broken with a note.
  // R2 F-02: the extension is +2, not +1 — the round after a final-
  // round repair is the new final round and sends NO tools (STEP 15
  // (c)), so a +1 extension handed the model a repair prompt it could
  // not act on (except via uninstructed text-embedded tool calls).
  // +2 gives one tool round to do the repair plus the summary round.
  let maxRounds = allowTools ? remainingRounds(browserWorkMode, checkpoint) : 1;
  // Free tier per-turn cap (R04 §5: <=20 model calls).
  if (freeTierLoop) maxRounds = Math.min(maxRounds, 20);
  // R2-P2-S01-M5: every +2 extension is recorded on the checkpoint so
  // a later key attempt / restart resumes with the granted budget.
  const grantRoundExtension = (): void => {
    maxRounds += 2;
    if (checkpoint) checkpoint.roundExtensions = (checkpoint.roundExtensions ?? 0) + 1;
  };
  // R2 F-01: whether this provider accepts stream_options.include_usage.
  // Cleared on the first rejection naming it — the estimate path in
  // recordRoundUsage then meters the round instead (see below).
  let streamOptionsSupported = true;
  for (let round = 0; round < maxRounds; round++) {
    // Take over / Stop: never issue another tool call after the user stopped the turn.
    if (isTurnCancelledFor(execCtx)) {
      sendEvent({ type: 'action', action: '⏹ Turn stopped — you took over the browser.' });
      break;
    }
    // TURN_MAX_MS wall-clock cap (2026-12-05): checked at every round
    // boundary like isTurnCancelled — a turn that already spent its
    // 10 minutes (e.g. resumed after a long key rotation) stops and
    // reports what is still failing instead of starting new rounds.
    // A repair cap hit also stops the loop at the next boundary — the
    // cap note is already in committedText (noteRepairCap).
    // TS CFA sees only the `null` initializer (assignments happen inside
    // the noteRepairCap closure, like lastToolFailed) — the cast restores
    // the declared type.
    const repairStopped = repairCapStop as RepairBudgetCheck | null;
    if (repairStopped) break;
    if (isTurnTimeLimitEnforced(execCtx) && Date.now() - turnStartedAtMs >= TURN_MAX_MS) {
      const detail = `turn time budget spent (${String(Math.floor((Date.now() - turnStartedAtMs) / 1000))}s of ${String(TURN_MAX_MS / 1000)}s used)`;
      // VER-M2(b): record the time cap as the repair stop so the post-loop
      // final check can skip its re-verify (a re-verify after the time cap
      // would burn more time reporting what is already known). No extra
      // note here — the branch appends its own note below.
      if (!repairCapStop) repairCapStop = { allowed: false, capHit: 'time', detail };
      sendEvent({ type: 'action', action: `⏱ Turn time budget spent — stopping and reporting what is still failing.` });
      committedText += `\n\n[⚠️ Repair stopped — ${detail}. Still failing: ${(lastVerificationBrief || 'the build is unverified').slice(0, 500)}]`;
      break;
    }
    await paceAndTrackKeyRound(trackedKey, round, sendEvent);
    // B04-L5: count the round only once its stream is established —
    // a pre-stream auth/network failure must not consume round budget.
    let roundCounted = false;
    const countRoundOnce = (): void => {
      if (!roundCounted && checkpoint) { checkpoint.roundsCompleted++; roundCounted = true; }
    };
    elideExecutedWriteArgs(openAiMessages); // A04-M7
    if (!freeTierLoop) noteModelAttempt(targetModel, trackedKey?.id, servingKeyNamespace(trackedKey?.googleSub, trackedKey?.addedBy));
    // STEP 15 (c): the final round is the summary round — like the Gemini
    // loop since step 4, it sends NO tools (the full schema is ~8,700–
    // 10,400 tokens). Any tool call made here would be executed blind:
    // the loop exits right after, so its result is discarded. All
    // refetches inside this round use the same flag.
    const isFinalRound = toolsEnabled && round === maxRounds - 1;
    const sendToolsThisRound = toolsEnabled && !isFinalRound;
    const buildPayload = (useModel: string, useTools: boolean) => {
      const payload: Record<string, unknown> = {
        model: useModel,
        messages: openAiMessages,
        stream: true,
        // R2 F-01 (R1 F-02 half-fix): ask the provider to send the usage
        // chunk on the stream — OpenAI-shape providers only send it when
        // stream_options.include_usage is requested (router
        // parseSseUsageChunk), and without it the ledger's estimate
        // fallback never ran for tool-call rounds either (see
        // recordRoundUsage). A provider that rejects the option is
        // handled below: the flag is cleared and the request retried
        // without it, so the turn never dies on this field.
        ...(streamOptionsSupported ? { stream_options: { include_usage: true } } : {}),
        // STEP 10 (P1): cap per-round output — see AGENT_LOOP_MAX_OUTPUT_TOKENS.
        // FreeAI reasoning models spend the budget thinking first:
        // below 8000 they return empty content (R01), so floor it.
        max_tokens: freeTierLoop
          ? Math.min(trackedKey?.maxTokensCap ?? Number.MAX_SAFE_INTEGER,
              Math.max(trackedKey?.maxTokensFloor ?? 8000, AGENT_LOOP_MAX_OUTPUT_TOKENS))
          : AGENT_LOOP_MAX_OUTPUT_TOKENS,
      };
      // reasoning_effort is honoured by FreeLLMAPI (translated to the
      // provider's thinking config). Only set for planning turns — execution
      // uses the model default (high knee). Free tier always 'low'
      // (R01 recipe; also bounds token burn per round).
      if (freeTierLoop) payload.reasoning_effort = 'low';
      else if (planningEffort) payload.reasoning_effort = planningEffort;
      if (useTools) {
        payload.tools = openAiTools;
        payload.tool_choice = 'auto';
      }
      // C03-C1: embedded-router calls carry caller identity so the
      // mount scopes to this turn's keys. Never sent externally.
      if (trackedKey?.id === 'env-freellmapi'
        && !(validateFreeLlmApiUrl(process.env.FREE_LLM_API_URL) && (process.env.FREE_LLM_API_KEY || '').trim())) {
        if (execCtx?.pairingId) payload.ownerKey = execCtx.pairingId;
        if (execCtx?.googleSub) payload.googleSub = execCtx.googleSub;
      }
      // Per-lane param hygiene: some free upstreams reject
      // reasoning_effort / stream_options outright (registry
      // stripParams) — remove them rather than burn an attempt.
      if (freeTierLoop) {
        for (const param of freeProviderStripParamsForKeyId(trackedKey?.id)) {
          delete payload[param];
        }
      }
      return JSON.stringify(payload);
    };

    let roundText = '';
    let roundReasoning = '';
    // STEP 15 (b): provider-reported usage for this round, when the final
    // SSE chunk carries it (see parseSseUsageChunk). Null = estimate path.
    let streamUsage: { promptTokens: number; completionTokens: number } | null = null;
    let streamError: { message: string; status: number } | null = null;
    // RAM S14: per-round accumulation ceiling + preview coalescer
    // (reset with the round state on an in-place network retry).
    let roundBudget = createRoundStreamBudget();
    let previewCoalescer = createStreamPreviewCoalescer();
    let toolCallState = createToolCallDeltaAccumulatorState();
    let toolCallsMap = toolCallState.callsBySlot;
    let turnAbort!: ReturnType<typeof makeTurnAbortSignal>;
    let cancelledDuringStream = false;

    for (let networkAttempt = 0; ; networkAttempt++) {
      // H4: the round fetch + stream share one abort signal — 120 s wall
      // timeout, and Stop aborts the in-flight stream immediately.
      turnAbort = makeTurnAbortSignal(execCtx.sessionId, 120_000, execCtx.jobId, execCtx.turnId);
      try {
        let res = await providerEndpointFetch(trackedKey?.provider ?? '', endpoint, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            ...headers
          },
          signal: turnAbort.signal,
          body: buildPayload(targetModel, sendToolsThisRound)
        }, trackedKey?.baseUrl);

        if (!res.ok) {
          const errorJson: unknown = await res.json().catch(() => null);
          const errObj = isRecord(errorJson) && isRecord(errorJson.error) ? errorJson.error : null;
          const msg = (errObj ? strField(errObj, 'message') : undefined) || `API error ${String(res.status)}: ${res.statusText}`;

          const isToolsUnsupported =
            toolsEnabled &&
            (res.status === 400 || res.status === 422 || res.status === 404) &&
            (msg.toLowerCase().includes('tool') ||
              msg.toLowerCase().includes('function') ||
              msg.toLowerCase().includes('support') ||
              msg.toLowerCase().includes('schema'));

          const slugMatch = msg.match(/use this slug instead:\s*([a-zA-Z0-9_:/-]+)/i);
          const isModelUnavailable = msg.includes("unavailable for free") ||
            msg.includes("not available") ||
            msg.includes("No endpoints found") ||
            msg.includes("not found") ||
            msg.includes("not a valid model ID") ||
            msg.includes("not a valid model");

          // R3 F-09: also take this branch on a generic 400/422 parameter
          // rejection (unknown/invalid/unsupported parameter|option) that
          // never names the field — otherwise the turn falls through to
          // key/model rotation and retries WITH stream_options on every
          // new key, burning one failed attempt per key before the
          // estimate path ever engages. R4 L-6: the generic phrase must
          // sit next to stream_options/include_usage (see
          // isStreamOptionsParamRejection), so a 400 about a genuinely
          // bad parameter no longer misfires this retry.
          const isGenericParamRejection = isStreamOptionsParamRejection(res.status, msg);
          if (streamOptionsSupported && (/stream_options|include_usage/i.test(msg) || isGenericParamRejection)) {
            // R2 F-01: this provider rejects stream_options — it is NOT a
            // "tools unsupported" error (that check below matches "support"
            // and would wrongly disable tools, then retry WITH the option
            // still set and fail again). Drop the option for the rest of
            // the turn and retry the same round; the ledger's estimate path
            // then meters the round.
            streamOptionsSupported = false;
            sendEvent({
              type: 'action',
              action: `⚡ ${targetModel} does not accept stream usage reporting — continuing with estimated usage.`,
            });
            res = await providerEndpointFetch(trackedKey?.provider ?? '', endpoint, {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                ...headers
              },
              signal: turnAbort.signal,
              body: buildPayload(targetModel, sendToolsThisRound)
            }, trackedKey?.baseUrl);
          } else if (isToolsUnsupported) {
            toolsEnabled = false;
            const sysContent = typeof openAiMessages[0]?.content === 'string' ? openAiMessages[0].content : '';
            openAiMessages[0] = {
              role: 'system',
              content: sysContent + `\n\n[FALLBACK TOOL EXECUTION PROTOCOL]:
Native function calling is unavailable on this model. Whenever you need to call a tool (e.g. view_file, write_to_file, replace_file_content, compile_applet, lint_applet, omo_coordinate, set_up_firebase), output ONLY:
<tool_call>{"name":"TOOL_NAME","arguments":{...}}</tool_call>
The server will execute it immediately and send back the result so you can continue.`
            };
            sendEvent({
              type: "action",
              action: `⚡ ${targetModel} switched to structured <tool_call> execution protocol...`
            });
            res = await providerEndpointFetch(trackedKey?.provider ?? '', endpoint, {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                ...headers
              },
              signal: turnAbort.signal,
              body: buildPayload(targetModel, false)
            }, trackedKey?.baseUrl);
          } else if (slugMatch && slugMatch[1] && slugMatch[1] !== targetModel && isSlugRetryAdmissible(slugMatch[1], trackedKey?.provider) && (!freeTierLoop || isFreeLaneModel(trackedKey?.id, slugMatch[1], Date.now(), 'coding'))) {
            targetModel = slugMatch[1];
            sendEvent({
              type: "action",
              action: `Switching to available model: ${targetModel}...`
            });
            res = await providerEndpointFetch(trackedKey?.provider ?? '', endpoint, {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                ...headers
              },
              signal: turnAbort.signal,
              body: buildPayload(targetModel, sendToolsThisRound)
            }, trackedKey?.baseUrl);
          } else if (
            endpoint.includes('openrouter.ai') &&
            !/free-models-per-day/i.test(msg) &&
            (isModelUnavailable || /provider returned error/i.test(msg) || [502, 503].includes(res.status))
          ) {
            // Quality-ordered live chain (OpenRouter provider) — the old hardcoded
            // list (qwen3-coder:free, llama-3.3-70b:free, …) is stale: those
            // models are no longer free on OpenRouter (checked 26 Nov 2026).
            recordModelFailure(targetModel, res.status, res.headers.get('retry-after'), msg, servingKeyNamespace(trackedKey?.googleSub, trackedKey?.addedBy));
            const next = nextAfterFailure(targetModel, turnTask, 'openrouter');
            if (next) {
              switchModel(next.model, `OpenRouter provider error (${String(res.status)})`);
              res = await providerEndpointFetch(trackedKey?.provider ?? '', endpoint, {
                method: 'POST',
                headers: {
                  'Authorization': `Bearer ${apiKey}`,
                  'Content-Type': 'application/json',
                  ...headers
                },
                signal: turnAbort.signal,
                body: buildPayload(targetModel, sendToolsThisRound)
              }, trackedKey?.baseUrl);
            }
          } else if (
            trackedKey?.provider === 'freellmapi' &&
            (isModelUnavailable || /provider returned error/i.test(msg) || [429, 502, 503].includes(res.status))
          ) {
            // FreeLLMAPI failover: the router already retries other providers
            // internally; if it still errors, walk the quality-ordered live
            // chain first, then rotate the auto strategy as the floor.
            recordModelFailure(targetModel, res.status, res.headers.get('retry-after'), msg, servingKeyNamespace(trackedKey?.googleSub, trackedKey?.addedBy));
            const next = nextAfterFailure(targetModel, turnTask);
            if (next) {
              switchModel(next.model, `FreeLLMAPI error (${String(res.status)})`);
              res = await providerEndpointFetch(trackedKey?.provider ?? '', endpoint, {
                method: 'POST',
                headers: {
                  'Authorization': `Bearer ${apiKey}`,
                  'Content-Type': 'application/json',
                  ...headers
                },
                signal: turnAbort.signal,
                body: buildPayload(targetModel, sendToolsThisRound)
              }, trackedKey?.baseUrl);
            } else {
              const strategies = FREELLMAPI_AUTO_STRATEGIES.filter(m => m !== targetModel);
              if (strategies.length > 0) {
                switchModel(strategies[round % strategies.length], 'FreeLLMAPI error — rotating auto strategy');
                res = await providerEndpointFetch(trackedKey?.provider ?? '', endpoint, {
                  method: 'POST',
                  headers: {
                    'Authorization': `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                    ...headers
                  },
                  signal: turnAbort.signal,
                  body: buildPayload(targetModel, sendToolsThisRound)
                }, trackedKey?.baseUrl);
              }
            }
          }

          if (!res.ok) {
            const secondError: unknown = await res.json().catch(() => null);
            const secondErrObj = isRecord(secondError) && isRecord(secondError.error) ? secondError.error : null;
            const finalMsg = (secondErrObj ? strField(secondErrObj, 'message') : undefined) || msg;
            // R5 M1: the provider's error message is echoed verbatim here —
            // scrub key-shaped material at the throw boundary (the R4 fix
            // scrubbed only the *stored* lastError). Classification above
            // reads the raw `msg`, so scrubbing only the thrown copy cannot
            // break the 429/quota/503 classifiers.
            const err: StatusError = new Error(scrubKeyMaterial(finalMsg));
            err.status = res.status;
            throw err;
          }
        }

        const reader = res.body?.getReader();
        countRoundOnce();
        if (!reader) throw new Error("No response stream available");

        const decoder = new TextDecoder();
        let buffer = '';
        let roundRawBytes = 0;

        for (;;) {
          // H4: each read races a 60 s stall timer, and a Stop aborts the
          // in-flight read at once via turnAbort.signal (reader.cancel() then
          // ends the turn at the check after this loop — no tool call from a
          // stopped turn ever executes). A genuine stall throws so the outer
          // catch retries in place once or rotates to the next key.
          let readResult: ReadableStreamReadResult<Uint8Array>;
          try {
            readResult = await readStreamChunkWithStallTimeout(reader);
          } catch (readErr: unknown) {
            if (isTurnCancelledFor(execCtx)) {
              try { await reader.cancel(); } catch { /* already closed */ }
              cancelledDuringStream = true;
              break;
            }
            // L1 (audit slice 20): cancel the abandoned reader before the
            // outer catch retries in place — otherwise the first response
            // body stays open with a still-pending read while the retry
            // opens a fresh stream (one leaked connection per stall).
            try { await reader.cancel(); } catch { /* already closed */ }
            throw readErr;
          }
          const { done, value } = readResult;
          // L2 (audit slice 20): flush the leftover buffer at stream end —
          // a final `data: {...}` line without a trailing newline is still
          // a line; the old `if (done) break` dropped it (often the final
          // text/tool-call delta). The decoder is flushed too, so a split
          // multi-byte char at the end is not lost.
          // RAM S14: raw-byte ceiling (router twin) checked before
          // decoding, so keepalive/comment floods cannot bypass the
          // content budget; line ceiling checked before JSON.parse.
          if (!done) {
            roundRawBytes += value.byteLength;
            if (roundRawBytes > STREAM_ROUND_RAW_MAX_BYTES) {
              streamError = { message: streamCeilingError(STREAM_ROUND_RAW_MAX_BYTES).message, status: 502 };
              try { await reader.cancel(); } catch { /* already closed */ }
              break;
            }
          }
          let lines: string[];
          if (done) {
            buffer += decoder.decode();
            lines = buffer.trim() ? [buffer] : [];
            buffer = '';
          } else {
            const chunkText = decoder.decode(value, { stream: true });
            // A partial line growing past the line cap with no newline
            // in sight is rejected before the concat retains it.
            if (!chunkText.includes('\n') && buffer.length + chunkText.length > STREAM_LINE_MAX_BYTES) {
              streamError = { message: streamCeilingError(STREAM_LINE_MAX_BYTES).message, status: 502 };
              try { await reader.cancel(); } catch { /* already closed */ }
              break;
            }
            buffer += chunkText;
            lines = buffer.split('\n');
            buffer = lines.pop() || '';
            if (buffer.length > STREAM_LINE_MAX_BYTES || lines.some((l) => l.length > STREAM_LINE_MAX_BYTES)) {
              streamError = { message: streamCeilingError(STREAM_LINE_MAX_BYTES).message, status: 502 };
              try { await reader.cancel(); } catch { /* already closed */ }
              break;
            }
          }
          if (done && lines.some((l) => l.length > STREAM_LINE_MAX_BYTES)) {
            streamError = { message: streamCeilingError(STREAM_LINE_MAX_BYTES).message, status: 502 };
            break;
          }

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith(':')) continue;
            if (trimmed === 'data: [DONE]') continue;
            if (trimmed.startsWith('data: ')) {
              let json: unknown = null;
              try {
                json = JSON.parse(trimmed.slice(6));
              } catch {
                continue;
              }

              const errObj = isRecord(json) && isRecord(json.error) ? json.error : null;
              if (errObj) {
                const metaObj = isRecord(errObj.metadata) ? errObj.metadata : null;
                const codeNum = numField(errObj, 'code') ?? (typeof errObj.code === 'string' ? Number(errObj.code) || 502 : 502);
                streamError = {
                  message: strField(errObj, 'message') || (metaObj ? strField(metaObj, 'raw') : undefined) || 'Provider returned error',
                  status: codeNum,
                };
                break;
              }

              // STEP 15 (b): capture the usage chunk BEFORE the delta check —
              // the final usage chunk often carries no delta, so checking the
              // delta first would drop it.
              const sseUsage = parseSseUsageChunk(json);
              if (sseUsage) streamUsage = sseUsage;

              const choicesArr = isRecord(json) && Array.isArray(json.choices) ? json.choices : null;
              const firstChoice = choicesArr && isRecord(choicesArr[0]) ? choicesArr[0] : null;
              const choiceDelta = firstChoice && isRecord(firstChoice.delta) ? firstChoice.delta : null;
              if (!choiceDelta) continue;

              const reasoningChunk =
                (typeof choiceDelta.reasoning_content === 'string' && choiceDelta.reasoning_content) ||
                (typeof choiceDelta.reasoning === 'string' && choiceDelta.reasoning) ||
                '';
              if (reasoningChunk) {
                if (!roundBudget.add(reasoningChunk)) {
                  streamError = { message: roundBudget.message, status: 502 };
                  break;
                }
                roundReasoning += reasoningChunk;
              }

              if (typeof choiceDelta.content === 'string' && choiceDelta.content.length > 0) {
                if (!roundBudget.add(choiceDelta.content)) {
                  streamError = { message: roundBudget.message, status: 502 };
                  break;
                }
                roundText += choiceDelta.content;
                if (previewCoalescer.shouldEmit(roundText.length)) {
                  const previewText = (committedText ? committedText + '\n\n' : '') + getSafeStreamableText(roundText);
                  if (previewText.trim()) {
                    sendEvent({ type: 'text', text: previewText });
                  }
                }
              }

              if (Array.isArray(choiceDelta.tool_calls)) {
                if (!accumulateStreamToolCallDelta(toolCallState, choiceDelta.tool_calls, round, KNOWN_TOOL_NAMES, roundBudget)) {
                  streamError = { message: roundBudget.message, status: 502 };
                  break;
                }
              }
            }
          }
          if (streamError) {
            try { await reader.cancel(); } catch { /* already closed */ }
            break;
          }
          if (done) break;
        }
        break;
      } catch (roundErr: unknown) {
        turnAbort.dispose();
        if (isTurnCancelledFor(execCtx)) {
          cancelledDuringStream = true;
          break;
        }
        const netMsg = errMsgText(roundErr, '');
        const canRetryInPlace =
          networkAttempt === 0 &&
          roundText === '' &&
          roundReasoning === '' &&
          toolCallsMap.size === 0 &&
          isNetworkErrorMessage(netMsg);
        if (!canRetryInPlace) {
          throw roundErr;
        }
        sendEvent({
          type: 'action',
          action: '🌐 নেটওয়ার্ক বিঘ্ন ঘটেছে — ২ সেকেন্ড পর একই রাউন্ড আবার চেষ্টা করা হচ্ছে...',
        });
        await new Promise((r) => setTimeout(r, 2000));
        if (isTurnCancelledFor(execCtx)) {
          cancelledDuringStream = true;
          break;
        }
        roundText = '';
        roundReasoning = '';
        streamUsage = null;
        streamError = null;
        roundBudget = createRoundStreamBudget();
        previewCoalescer = createStreamPreviewCoalescer();
        toolCallState = createToolCallDeltaAccumulatorState();
        toolCallsMap = toolCallState.callsBySlot;
      }
    }

    // H4: the stream phase is over — release the abort timers. A Stop
    // pressed mid-stream ends the turn here, before any tool call from
    // the half-read round is executed.
    turnAbort.dispose();
    if (cancelledDuringStream || isTurnCancelledFor(execCtx)) break;

    if (streamError) {
      const isAccountDailyCap = /free-models-per-day/i.test(streamError.message);
      const isOpenRouterProviderError =
        endpoint.includes('openrouter.ai') &&
        !isAccountDailyCap &&
        !committedText &&
        !calledAnyTool &&
        (/provider returned error/i.test(streamError.message) || [404, 502, 503].includes(streamError.status));

      if (isOpenRouterProviderError) {
        // Quality-ordered live chain (OpenRouter provider) — never the stale
        // hardcoded list (qwen3-coder:free / llama-3.3-70b:free are no longer
        // free on OpenRouter, checked 26 Nov 2026).
        recordModelFailure(targetModel, streamError.status, null, streamError.message, servingKeyNamespace(trackedKey?.googleSub, trackedKey?.addedBy));
        const next = nextAfterFailure(targetModel, turnTask, 'openrouter');
        if (round < 4 && next) {
          switchModel(next.model, `OpenRouter provider error (${String(streamError.status)})`);
          continue;
        }
      }

      const isFreeLLMAPIStreamError =
        trackedKey?.provider === 'freellmapi' &&
        !committedText &&
        !calledAnyTool &&
        (/provider returned error/i.test(streamError.message) || [404, 429, 502, 503].includes(streamError.status));
      if (isFreeLLMAPIStreamError) {
        recordModelFailure(targetModel, streamError.status, null, streamError.message, servingKeyNamespace(trackedKey?.googleSub, trackedKey?.addedBy));
        const next = nextAfterFailure(targetModel, turnTask);
        if (round < 4 && next) {
          switchModel(next.model, `FreeLLMAPI stream error (${String(streamError.status)})`);
          continue;
        }
        const strategies = FREELLMAPI_AUTO_STRATEGIES.filter(m => m !== targetModel);
        if (round < 4 && strategies.length > 0) {
          switchModel(strategies[round % strategies.length], 'FreeLLMAPI stream error — rotating auto strategy');
          continue;
        }
      }

      // R5 M1: same as the non-OK throw above — the mid-stream SSE error
      // chunk carries the provider's raw message (see the classifiers
      // above, which read the raw streamError.message before this throw).
      const err: StatusError = new Error(scrubKeyMaterial(streamError.message));
      err.status = streamError.status;
      throw err;
    }

    const nativeCalls = Array.from(toolCallsMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, call]) => call)
      .filter((c) => Boolean(c.function.name));

    // Also detect and strip text-embedded tool calls (e.g. ```json {"tool_calls": [...]} ``` or <tool_call>...</tool_call>)
    const { calls: textParsedCalls, cleanedText: cleanRoundText } = extractAndStripTextToolCalls(roundText);

    if (cleanRoundText) {
      committedText = committedText ? `${committedText}\n\n${cleanRoundText}` : cleanRoundText;
    }
    sendEvent({ type: 'text', text: committedText });

    const roundHasTools = nativeCalls.length > 0 || textParsedCalls.length > 0;
    const modelThoughtText = (roundReasoning || (roundHasTools ? cleanRoundText : '')).trim();
    if (modelThoughtText) {
      emitActionStep(
        sendEvent,
        'thought',
        'Model thinking & plan',
        modelThoughtText.length > 180 ? `${modelThoughtText.slice(0, 180)}…` : modelThoughtText,
        {
          output: roundReasoning
            ? `### Thinking Process\n${roundReasoning}${cleanRoundText ? `\n\n### Planned Actions\n${cleanRoundText}` : ''}`
            : cleanRoundText,
          status: 'done',
        }
      );
    }

    // Usage ledger: one step per model round (R1 F-02 / S13-H1). STEP 15
    // (b): use the provider-reported usage when the stream carried it
    // (estimated: false); otherwise estimate — and count the tool-schema
    // cost on the estimate path via toolsSchemaTokensEstimate (the schema
    // is sent as input tokens on every round that offers tools;
    // provider-reported usage already includes it, so it is never added
    // twice). This is a once-per-round closure, declared BEFORE the
    // tool-call branches: both of them `continue` before the terminal
    // text round, so recording only there dropped every tool-call
    // round's tokens from the per-agent Usage tab.
    // R2 F-01 (R1 F-02 half-fix): the old guard
    // `if (!roundText && !streamUsage) return` dropped exactly the
    // rounds that need the estimate — a tool-call-only round has empty
    // roundText, and without stream_options.include_usage the provider
    // sends no usage chunk, so NOTHING was recorded. Every call site
    // below is a real model round, so the step is now recorded
    // unconditionally: provider usage when present, otherwise an
    // estimate that also counts the tool-call JSON as completion
    // tokens (a tool-call round's output is the calls, not text).
    // Repair token budget (2026-12-05): a round counts as a repair round
    // only when it was prompted by a repair brief — repairBriefOutstanding
    // is true at THIS round's start exactly then (set at dispatch, cleared
    // by the first tool call of the repair round). Snapshotted here,
    // before the tool branches clear it: metering the triggering round
    // itself would charge the write that CAUSED the repair against the
    // repair budget and could block the 3rd round a turn early.
    const roundIsRepairRound = repairBriefOutstanding || repairMeteringActive;
    let roundUsageRecorded = false;
    const recordRoundUsage = (): void => {
      // L6: the meter increment sits BELOW the roundUsageRecorded guard,
      // not above it — the guard protects the usage ledger, and the meter
      // must share that protection so a future second call site in the
      // same round cannot double-count the repair-output meter. (Today
      // exactly one call site runs per round — native branch, text branch,
      // or terminal text round — so the move is behavior-identical.) The
      // meter still runs without a ledger, as before: only the ledger
      // write is skipped then.
      if (roundUsageRecorded) return;
      roundUsageRecorded = true;
      // R2-P2-S05-M2: this round's provider reply was delivered.
      noteKeyRoundDelivered(trackedKey);
      const toolCallTokens = estimateTokens(JSON.stringify(nativeCalls)) + estimateTokens(JSON.stringify(textParsedCalls));
      const roundCompletionTokens = streamUsage ? streamUsage.completionTokens : estimateTokens(roundText) + toolCallTokens;
      if (roundIsRepairRound) {
        repairOutputTokens += roundCompletionTokens;
        if (++repairMeteringRounds >= 3) repairMeteringActive = false;
      }
      if (!usageLedger) return;
      const toolsSentThisRound = sendToolsThisRound;
      if (streamUsage) {
        addLlmStep(usageLedger, { kind: 'llm', agent: 'coder', model: targetModel, provider: trackedKey?.provider, keyName: trackedKey?.name, tier: costTierOfModel(targetModel), promptTokens: streamUsage.promptTokens, completionTokens: roundCompletionTokens, estimated: false, note: 'provider-reported stream usage' });
      } else {
        addLlmStep(usageLedger, { kind: 'llm', agent: 'coder', model: targetModel, provider: trackedKey?.provider, keyName: trackedKey?.name, tier: costTierOfModel(targetModel), promptTokens: estimateTokens(JSON.stringify(openAiMessages).slice(-20000)) + (toolsSentThisRound ? toolsSchemaTokens : 0), completionTokens: roundCompletionTokens, estimated: true, note: toolsSentThisRound ? `estimate, incl. ~${String(toolsSchemaTokens)} tool-schema tokens` : 'estimate (no usage reported by provider)' });
      }
    };

    // R2 F-02 (R1 F-10 half-fix): a tool-call round `continue`s before
    // the verify hook below, so the model spending its LAST round
    // writing files was never verified in-loop — the post-loop final
    // check found the breakage and the build was delivered broken
    // with a note, even with repair rounds unspent. Verify on the
    // final tool-call round too, in both tool-call branches: a
    // failure queues a repair round here (same prompt as the in-loop
    // hook, +2 rounds so the repair round actually offers tools); a
    // pass marks verification done so the post-loop check skips.
    // No-op on any other round, when nothing was written, when the
    // build is already verified, or when the repair budget is spent.
    // R1 H1: apply the verify-gated escalation decision for one more
    // verify failure (verifyEscalation.ts). Returns whether this repair
    // runs escalated. The switch applies only where the loop supports
    // it: an OpenRouter / FreeLLMAPI key switches in place to the
    // OpenRouter :free model; on any other key the escalation is decided,
    // logged and parked (named in the final note), and the repair runs on
    // the cheap model. A cold boot (no verified :free target) never
    // escalates. Callers still dispatch the repair round themselves.
    const applyVerifyEscalation = (): 'escalated' | 'parked' | 'none' => {
      verifyFailures++;
      const decision = escalationDecision(verifyFailures);
      console.log(escalationLogLine(systemOptions.sessionId, verifyFailures, decision));
      if (decision.step !== 'escalate-openrouter') return 'none';
      const failWord = verifyFailures === 2 ? 'twice' : `${String(verifyFailures)} times`;
      const freeModel = firstCheapOpenRouterFreeModel();
      if (!freeModel) {
        verifyEscalationParked = `verify failed ${failWord} — escalated repair was decided, but no verified OpenRouter free model is known yet (cold boot), so the repair ran on the cheap model`;
        return 'parked';
      }
      if (trackedKey?.provider === 'openrouter' || trackedKey?.provider === 'freellmapi') {
        sendEvent({ type: 'action', action: `⬆️ Verify failed ${failWord} — escalated repair runs on OpenRouter ${freeModel}.` });
        switchModel(freeModel, `verify failed ${failWord} — escalated repair on OpenRouter ${freeModel}`);
        return 'escalated';
      }
      verifyEscalationParked = `verify failed ${failWord} — escalated repair was decided for OpenRouter ${freeModel}, but this ${trackedKey?.provider ?? 'unknown'}-provider key cannot serve an OpenRouter id, so the repair ran on the cheap model`;
      return 'parked';
    };

    const verifyFinalToolRound = async (): Promise<void> => {
      // Free tier: no verify (worker wake + RAM, R04 §6) — the
      // post-loop note tells the visitor honestly it was skipped.
      if (freeTierLoop) return;
      if (round !== maxRounds - 1 || !didMutateFiles || verificationDone || repairRounds >= MAX_REPAIR_ROUNDS) return;
      const previewTarget = systemOptions.sessionId
        ? `/projects/${projectDirStem(systemOptions.sessionId)}/index.html`
        : '/projects/index.html';
      if (teamEnabled) sendEvent({ type: 'agent_status', agent: 'tester', status: 'working' });
      const verification = await verifyBuiltSite(previewTarget, sendEvent, execCtx);
      repairMeteringActive = false; // A19-M4: metering ends at the verify verdict
      if (teamEnabled) sendEvent({ type: 'agent_status', agent: 'tester', status: verification.ok ? 'done' : 'failed' });
      if (verification.ok) {
        verificationDone = true;
        verifyFailures = 0; // A19-H2: consecutive-failure count resets on a pass
        noteVisualQaSkipped(verification);
        noteBuildTestSkipped(verification);
        noteGatesSkipped(verification);
        if (teamEnabled && !teamTesterDone) {
          teamTesterDone = true;
          sendEvent({ type: 'agent_status', agent: 'tester', status: 'done' });
        }
        // Learning from mistakes: a repair round fixed a real failure.
        if (lastFailureForLesson && repairRounds > 0) {
          recordLesson(lastFailureForLesson, 'Fixed in a verify-then-fix repair round — the repaired files now pass the live-preview check.', rawUserPrompt, ownerKeyForPairing(execCtx.pairingId ?? null)).catch(() => {});
          lastFailureForLesson = '';
        }
        return;
      }
      lastVerificationBrief = verification.brief;
      lastFailureForLesson = verification.brief;
      verificationFailedThisTurn = true;
      // Repair budget gate (2026-12-05): rounds + escalation + tokens +
      // wall clock + the 3rd-round deterministic-only gate, checked with
      // the PROSPECTIVE failure count (this failure included) so the
      // escalation give-up and the round cap can never disagree. On a
      // hit: no repair is dispatched — the loop stops at the next round
      // boundary (repairCapStop) and the final check reports honestly.
      const budgetCheck = checkRepairBudget(verification.deterministicFailure ?? true, verifyFailures + 1);
      if (!budgetCheck.allowed) {
        noteRepairCap(budgetCheck, verification.brief);
        return;
      }
      // R1 H1: the verify-gated escalation decision (counted on
      // verifyFailures, not on the shared repair budget).
      const escalated = applyVerifyEscalation() === 'escalated';
      repairRounds++;
      grantRoundExtension(); // R2 F-02: one tool round for the repair + the summary round
      repairBriefOutstanding = true; repairMeteringActive = true; repairMeteringRounds = 0; // R1 M5 + A19-M4: brief outstanding until a tool executes; metering until the next verify/reviewer verdict
      openAiMessages.push({ role: 'assistant', content: roundText || 'Verifying build.' });
      openAiMessages.push({ role: 'user', content: verifyRepairPrompt(verification.brief, repairRounds, MAX_REPAIR_ROUNDS, escalated, verifyFailures) });
      sendEvent({ type: 'action', action: `🔧 Verification failed — repair round ${String(repairRounds)}...` });
    };

    if (nativeCalls.length > 0) {
      calledAnyTool = true;
      openAiMessages.push({
        role: 'assistant',
        content: roundText || null,
        tool_calls: nativeCalls,
      });
      // C04-M7: per-batch cap — excess calls are answered as errors,
      // never executed.
      if (nativeCalls.length > MAX_TOOL_CALLS_PER_BATCH) {
        for (const excess of nativeCalls.splice(MAX_TOOL_CALLS_PER_BATCH)) {
          openAiMessages.push({
            role: 'tool',
            tool_call_id: excess.id,
            content: JSON.stringify({ error: `Tool batch cap (${String(MAX_TOOL_CALLS_PER_BATCH)}) exceeded — call not executed. Re-issue it in the next round if still needed.` }),
          });
        }
      }

      // R1 M1: identical calls twice in one batch execute once — a
      // duplicate is answered with the first call's result (Qwen's
      // duplicate rule), never re-executed.
      const nativeDupes = dedupeToolCalls(nativeCalls, (tc) => toolCallFingerprint(nativeToolCallIdentity(tc)));
      const nativeDupeOf = new Map<object, object>(nativeDupes.duplicates.map((d) => [d.call as object, d.first as object]));
      const nativeResults = new Map<object, string>();
      // R2 N3: batch index of each call + files mutated earlier in this
      // batch — a duplicate read of a file written after its first call
      // must re-execute (duplicateReadIsStale), never answer from the
      // first call's pre-write result.
      const nativeCallIndex = new Map<object, number>(nativeCalls.map((c, i) => [c as object, i]));
      const nativeMutatedAt = new Map<string, number>();
      // Parallel read-only prefetch for consecutive safe read calls before any barrier (mutating/plan/browser tool)
      const nativePrefetched = new Map<number, Record<string, unknown>>();
      // R2-P2-S01-M1: prefetch ONLY the leading safe-read run — reads
      // after a barrier must execute after it, in batch order.
      {
        const prefetchLimit = parallelPrefetchRunLength(nativeCalls.map((c) => c.function.name));
        let scanIdx = 0;
        while (scanIdx < prefetchLimit) {
          const runIndices: Array<{ idx: number; argsObj: Record<string, unknown> }> = [];
          while (scanIdx < prefetchLimit && PARALLEL_SAFE_READ_TOOLS.has(nativeCalls[scanIdx].function.name)) {
            const call = nativeCalls[scanIdx];
            if (!nativeDupeOf.has(call as object)) {
              let argsObj: Record<string, unknown> = {};
              try {
                const rawParsed: unknown = call.function.arguments ? JSON.parse(call.function.arguments) : {};
                argsObj = isRecord(rawParsed) ? rawParsed : {};
              } catch { argsObj = {}; }
              if (!turnReadCache.get(call.function.name, argsObj)) {
                runIndices.push({ idx: scanIdx, argsObj });
              }
            }
            scanIdx++;
          }
          if (runIndices.length >= 2 && !isTurnCancelledFor(execCtx)) {
            const settled = await Promise.all(
              runIndices.map(async ({ idx, argsObj }) => {
                const call = nativeCalls[idx];
                return { idx, result: await executeToolWithLiveEvents(call.function.name, argsObj, sendEvent, execCtx) };
              })
            );
            for (const item of settled) nativePrefetched.set(item.idx, item.result);
          }
          scanIdx++;
        }
      }
      for (let nativeCallIdx = 0; nativeCallIdx < nativeCalls.length; nativeCallIdx++) {
        const tc = nativeCalls[nativeCallIdx];
        // A20-M20: Stop ends the batch — a later call in the same batch
        // must not run after the user stopped the turn.
        // C04-M7: answer every unexecuted call with a synthetic
        // cancelled result so the checkpoint tail never dangles.
        if (isTurnCancelledFor(execCtx)) {
          for (let rest = nativeCallIdx; rest < nativeCalls.length; rest++) {
            openAiMessages.push({
              role: 'tool',
              tool_call_id: nativeCalls[rest].id,
              content: JSON.stringify({ error: 'Turn stopped — tool call not executed.', cancelled: true }),
            });
          }
          break;
        }
        let parsedArgs: Record<string, unknown> = {};
        try {
          const rawParsed: unknown = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
          parsedArgs = isRecord(rawParsed) ? rawParsed : {};
        } catch {
          parsedArgs = {};
        }
        const toolName = tc.function.name;
        // A duplicate of an earlier call in this batch: answer it with
        // the first call's result instead of executing it again — unless
        // it is a read of a file mutated after that first call (R2 N3:
        // the cached result is pre-write content, so re-execute).
        const dupeFirst = nativeDupeOf.get(tc);
        if (dupeFirst && !duplicateReadIsStale(nativeCallIndex.get(dupeFirst) ?? 0, readTargetForToolCall(toolName, parsedArgs, systemOptions.sessionId), nativeMutatedAt)) {
          openAiMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: nativeResults.get(dupeFirst) ?? JSON.stringify({ error: 'duplicate tool call — answered from the first call' }),
          });
          continue;
        }
        // PLAN-FIRST guard: refuse the first code write until a plan step ran
        // (R1 F-05: and, for front-end builds, until frontend-design was read).
        const planBlock = planBlockReason();
        if (planBlock && FILE_WRITE_TOOL_NAMES.has(toolName)) {
          const blocked = JSON.stringify({ error: planBlock });
          nativeResults.set(tc, blocked);
          openAiMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: blocked,
          });
          sendEvent({ type: 'action', action: '⛔ Plan-first: write blocked until omo_coordinate / read_skill runs.' });
          continue;
        }
        const cachedResult = nativePrefetched.has(nativeCallIdx) ? null : turnReadCache.get(toolName, parsedArgs);
        const toolResult = cachedResult ?? nativePrefetched.get(nativeCallIdx) ?? await executeToolWithLiveEvents(toolName, parsedArgs, sendEvent, execCtx);
        // H35: a plan step counts only on a successful, non-empty result.
        // R1 F-05: also records which skill was read (frontend-design gate).
        if (!cachedResult && notePlanTool(toolName, parsedArgs, toolResult)) {
          planCompleted = true;
          if (teamEnabled && !teamPlannerDone) {
            teamPlannerDone = true;
            sendEvent({ type: 'agent_status', agent: 'planner', status: 'done' });
            sendEvent({ type: 'agent_status', agent: 'coder', status: 'working' });
          }
        }
        // R4 M-1: mutation is decided by toolCallMutation — file tools
        // count only on success (R3 F-01), shell commands on real
        // filesystem changes regardless of exit code.
        if (toolCallMutation(toolName, toolResult, parsedArgs).mutated) {
          didMutateFiles = true;
          verificationDone = false;
          reviewed = false;
        }
        // R2 N3: record this call's mutations for later duplicates.
        recordBatchMutations(nativeMutatedAt, toolName, toolResult, parsedArgs, nativeCallIdx, systemOptions.sessionId);
        turnReadCache.noteMutation(toolName, toolResult, parsedArgs);
        if (!cachedResult) turnReadCache.set(toolName, parsedArgs, toolResult);
        noteToolCall(toolName, parsedArgs, toolResult);
        const resultText = truncateToolOutput(toolResult, toolName);
        nativeResults.set(tc, resultText);
        openAiMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: resultText,
        });
      }
      await verifyFinalToolRound(); // R2 F-02: last-round writes are verified here, not only post-loop
      // A20-M21: a final-round tool call must not execute blind — the
      // loop exits right after, so its result is never seen by a model
      // round. Extend the budget (one tool round + the summary round,
      // R2 F-02) — AFTER the verify hook, and only when the hook did
      // not already extend it. Extending before the hook moves the
      // final-round boundary, so the in-loop verification is skipped
      // and the repair count shifts by one (R2 F-02 spent-budget).
      // ORC-M1: capped at MAX_FINAL_ROUND_EXTENSIONS (1) per turn — the
      // old unconditional extension fired on ANY final-round tool batch
      // and repeated, so a turn whose final rounds kept passing verify
      // extended forever instead of ending. (The "extend only when the
      // verify hook dispatched a repair" clause cannot apply here:
      // verifyFinalToolRound ALREADY extends on dispatch, which makes
      // `round === maxRounds - 1` false — this site can only fire when
      // NO repair was dispatched. Gating it on dispatch would make it
      // dead code and reintroduce blind final-round tool execution.)
      if (round === maxRounds - 1 && finalRoundExtensions < MAX_FINAL_ROUND_EXTENSIONS) {
        grantRoundExtension();
        finalRoundExtensions += 1;
      }
      recordRoundUsage(); // R1 F-02: meter tool-call rounds before the continue
      syncCheckpoint(); // STEP 15 (a): tool results persist for the next key
      // R1 C1: a parked cross-provider escalation throws now — the batch
      // is fully recorded, so the outer key loop can rotate to an
      // OpenRouter key with the parked model.
      throwPendingEscalation();
      // R1 M1: stuck-loop stop — the same batch again (one repeat above
      // the escalation guard, which already had first say). The turn
      // ends with a note instead of burning more rounds.
      if (loopTracker.noteBatch(batchFingerprint(nativeCalls.map(nativeToolCallIdentity)))) {
        committedText += `\n\n${loopDetectedNote(loopTracker.lastBatchToolNames(), LOOP_DETECTION_REPEATS + 2)}`;
        sendEvent({ type: 'action', action: `⚠️ Stopped: the model repeated the same tool calls ${String(LOOP_DETECTION_REPEATS + 2)} rounds in a row.` });
        break;
      }
      continue;
    }

    if (textParsedCalls.length > 0) {
      calledAnyTool = true;
      openAiMessages.push({
        role: 'assistant',
        content: roundText,
      });
      const resultSummaries: Array<{ tool: string; result: unknown }> = [];
      if (textParsedCalls.length > MAX_TOOL_CALLS_PER_BATCH) {
        for (const excess of textParsedCalls.splice(MAX_TOOL_CALLS_PER_BATCH)) {
          resultSummaries.push({ tool: excess.name, result: { error: `Tool batch cap (${String(MAX_TOOL_CALLS_PER_BATCH)}) exceeded — call not executed.` } });
        }
      }
      // R1 M1: identical calls twice in one batch execute once — a
      // duplicate is answered with the first call's result (see the
      // native-calls branch above).
      const textDupes = dedupeToolCalls(textParsedCalls, (tc) => toolCallFingerprint({ name: tc.name, args: tc.args }));
      const textDupeOf = new Map<object, object>(textDupes.duplicates.map((d) => [d.call as object, d.first as object]));
      const textResults = new Map<object, unknown>();
      // R2 N3: batch index of each call + files mutated earlier in this
      // batch (see the native-calls branch above).
      const textCallIndex = new Map<object, number>(textParsedCalls.map((c, i) => [c as object, i]));
      const textMutatedAt = new Map<string, number>();
      const textPrefetched = new Map<number, Record<string, unknown>>();
      // R2-P2-S01-M1: prefetch ONLY the leading safe-read run — reads
      // after a barrier must execute after it, in batch order.
      {
        const prefetchLimit = parallelPrefetchRunLength(textParsedCalls.map((c) => c.name));
        let scanIdx = 0;
        while (scanIdx < prefetchLimit) {
          const runIndices: number[] = [];
          while (scanIdx < prefetchLimit && PARALLEL_SAFE_READ_TOOLS.has(textParsedCalls[scanIdx].name)) {
            const call = textParsedCalls[scanIdx];
            if (!textDupeOf.has(call as object) && !turnReadCache.get(call.name, call.args)) {
              runIndices.push(scanIdx);
            }
            scanIdx++;
          }
          if (runIndices.length >= 2 && !isTurnCancelledFor(execCtx)) {
            const settled = await Promise.all(
              runIndices.map(async (idx) => {
                const call = textParsedCalls[idx];
                return { idx, result: await executeToolWithLiveEvents(call.name, call.args, sendEvent, execCtx) };
              })
            );
            for (const item of settled) textPrefetched.set(item.idx, item.result);
          }
          scanIdx++;
        }
      }
      for (let textCallIdx = 0; textCallIdx < textParsedCalls.length; textCallIdx++) {
        const tc = textParsedCalls[textCallIdx];
        // A20-M20: Stop ends the batch (see the native branch above).
        if (isTurnCancelledFor(execCtx)) {
          for (let rest = textCallIdx; rest < textParsedCalls.length; rest++) {
            resultSummaries.push({ tool: textParsedCalls[rest].name, result: { error: 'Turn stopped — tool call not executed.', cancelled: true } });
          }
          break;
        }
        // A duplicate of an earlier call in this batch: answer it with
        // the first call's result instead of executing it again — unless
        // it is a read of a file mutated after that first call (R2 N3).
        const dupeFirst = textDupeOf.get(tc);
        if (dupeFirst && !duplicateReadIsStale(textCallIndex.get(dupeFirst) ?? 0, readTargetForToolCall(tc.name, tc.args, systemOptions.sessionId), textMutatedAt)) {
          resultSummaries.push({ tool: tc.name, result: textResults.get(dupeFirst) ?? { error: 'duplicate tool call — answered from the first call' } });
          continue;
        }
        const planBlock = planBlockReason();
        if (planBlock && FILE_WRITE_TOOL_NAMES.has(tc.name)) {
          const blocked = { error: planBlock };
          textResults.set(tc, blocked);
          resultSummaries.push({ tool: tc.name, result: blocked });
          continue;
        }
        const cachedResult = textPrefetched.has(textCallIdx) ? null : turnReadCache.get(tc.name, tc.args);
        const toolResult = cachedResult ?? textPrefetched.get(textCallIdx) ?? await executeToolWithLiveEvents(tc.name, tc.args, sendEvent, execCtx);
        // H35: a plan step counts only on a successful, non-empty result.
        // R1 F-05: also records which skill was read (frontend-design gate).
        if (!cachedResult && notePlanTool(tc.name, tc.args, toolResult)) {
          planCompleted = true;
          if (teamEnabled && !teamPlannerDone) {
            teamPlannerDone = true;
            sendEvent({ type: 'agent_status', agent: 'planner', status: 'done' });
            sendEvent({ type: 'agent_status', agent: 'coder', status: 'working' });
          }
        }
        // R4 M-1: mutation is decided by toolCallMutation (see the
        // native-calls branch above).
        if (toolCallMutation(tc.name, toolResult, tc.args).mutated) {
          didMutateFiles = true;
          verificationDone = false;
          reviewed = false;
        }
        // R2 N3: record this call's mutations for later duplicates.
        recordBatchMutations(textMutatedAt, tc.name, toolResult, tc.args, textCallIdx, systemOptions.sessionId);
        turnReadCache.noteMutation(tc.name, toolResult, tc.args);
        if (!cachedResult) turnReadCache.set(tc.name, tc.args, toolResult);
        noteToolCall(tc.name, tc.args, toolResult);
        const resultText = truncateToolOutput(toolResult, tc.name);
        textResults.set(tc, resultText);
        resultSummaries.push({ tool: tc.name, result: resultText });
      }
      openAiMessages.push({
        role: 'user',
        content: browserWorkMode
          ? `[TOOL EXECUTION RESULTS]:\n${JSON.stringify(resultSummaries)}\n\nContinue immediately in the live browser using the browser_* tools (browser_click / browser_type / browser_press_key, or browse_vision to read the page). Do NOT write any files and do NOT call omo_coordinate.`
          : `[TOOL EXECUTION RESULTS]:\n${JSON.stringify(resultSummaries)}\n\nContinue immediately: implement all requested features directly in workspace files using write_to_file or replace_file_content (never output tool_calls JSON or full code in chat), then verify and summarize.`,
      });
      await verifyFinalToolRound(); // R2 F-02: last-round writes are verified here, not only post-loop
      // A20-M21: a final-round tool call must not execute blind — the
      // loop exits right after, so its result is never seen by a model
      // round. Extend the budget (one tool round + the summary round,
      // R2 F-02) — AFTER the verify hook, and only when the hook did
      // not already extend it. Extending before the hook moves the
      // final-round boundary, so the in-loop verification is skipped
      // and the repair count shifts by one (R2 F-02 spent-budget).
      // ORC-M1: capped at MAX_FINAL_ROUND_EXTENSIONS (1) per turn — the
      // old unconditional extension fired on ANY final-round tool batch
      // and repeated, so a turn whose final rounds kept passing verify
      // extended forever instead of ending. (The "extend only when the
      // verify hook dispatched a repair" clause cannot apply here:
      // verifyFinalToolRound ALREADY extends on dispatch, which makes
      // `round === maxRounds - 1` false — this site can only fire when
      // NO repair was dispatched. Gating it on dispatch would make it
      // dead code and reintroduce blind final-round tool execution.)
      if (round === maxRounds - 1 && finalRoundExtensions < MAX_FINAL_ROUND_EXTENSIONS) {
        grantRoundExtension();
        finalRoundExtensions += 1;
      }
      recordRoundUsage(); // R1 F-02: meter tool-call rounds before the continue
      syncCheckpoint(); // STEP 15 (a): tool results persist for the next key
      // R1 C1: a parked cross-provider escalation throws now (see the
      // native-calls branch above).
      throwPendingEscalation();
      // R1 M1: stuck-loop stop (see the native-calls branch above).
      if (loopTracker.noteBatch(batchFingerprint(textParsedCalls.map((tc) => ({ name: tc.name, args: tc.args }))))) {
        committedText += `\n\n${loopDetectedNote(loopTracker.lastBatchToolNames(), LOOP_DETECTION_REPEATS + 2)}`;
        sendEvent({ type: 'action', action: `⚠️ Stopped: the model repeated the same tool calls ${String(LOOP_DETECTION_REPEATS + 2)} rounds in a row.` });
        break;
      }
      continue;
    }

    // Terminal text round: record this round's usage (no-op when a
    // tool-call branch already recorded it above).
    // R2-P2-S01-L1: a round with no tool calls resets the loop streak
    // (the tracker's contract) — identical batches either side of a
    // text/nudge round are not "in a row".
    loopTracker.noteBatch('');
    recordRoundUsage();
    syncCheckpoint();
    // Multi-agent team status (sequential: Planner -> Coder -> Reviewer ->
    // Tester). Planner works until the plan-first gate passes, then Coder.
    if (teamEnabled && planCompleted && !teamPlannerDone) {
      teamPlannerDone = true;
      sendEvent({ type: 'agent_status', agent: 'planner', status: 'done' });
      sendEvent({ type: 'agent_status', agent: 'coder', status: 'working' });
    }

    const remainingPlanTasks =
      !browserWorkMode && didMutateFiles && systemOptions.sessionId
        ? await syncPlanTasksProgress(systemOptions.sessionId, mutatedFiles)
        : [];
    const needsRemainingPlanTasks =
      !browserWorkMode &&
      requiresImplementation &&
      didMutateFiles &&
      !verificationDone &&
      remainingPlanTasks.length > 0 &&
      continuationNudges === 0 &&
      round < maxRounds - 2;

    // Auto-continuation guard: if model stopped after only planning/setup or narrated next tool calls without writing files yet
    // Browser-work turns never write files, so the file-write nudge must
    // not fire — a stalled browser turn is nudged back to the browser.
    const shouldNudge =
      needsRemainingPlanTasks ||
      (continuationNudges < 2 &&
        (browserWorkMode
          ? looksLikeUnfinishedNarration(roundText)
          : ((requiresImplementation && !didMutateFiles && (calledAnyTool || looksLikeUnfinishedNarration(roundText))) ||
            looksLikeUnfinishedNarration(roundText))));

    // R2 F-02: a nudge on the FINAL round is pointless — the loop exits
    // right after it, so the pushed nudge is never answered and the
    // verify hook below never runs; the post-loop check would then find
    // the breakage with no repair round left to spend. On the final
    // round fall through to the verify hook instead.
    if (shouldNudge && round < maxRounds - 1) {
      continuationNudges++;
      openAiMessages.push({
        role: 'assistant',
        content: roundText || 'Proceeding with next step.',
      });
      openAiMessages.push({
        role: 'user',
        content: needsRemainingPlanTasks
          ? `Some planned files in tasks.md are still missing (${remainingPlanTasks.slice(0, 6).join(', ')}). Write those remaining files NOW with write_to_file / replace_file_content, or update your entry files before verifying with compile_applet / lint_applet.`
          : browserWorkMode
            ? `Do NOT stop or narrate what tool you will call next. Continue working in the live browser — use browser_click / browser_type / browser_press_key to do the next step there (or browse_vision to read the page). Do NOT write any files and do NOT call omo_coordinate.`
            : toolsEnabled
              ? `Do NOT stop or narrate what tool you will call next. Immediately execute the real tool calls now (inspect target file with view_file if needed, write/update features directly in files using write_to_file or replace_file_content, and verify with compile_applet / lint_applet). Never write code or tool_calls JSON in chat.`
              : `Do NOT stop or narrate. Call the next tool immediately using <tool_call>{"name":"TOOL_NAME","arguments":{...}}</tool_call> to inspect/write the actual workspace files and add all requested features.`,
      });
      continue;
    }

    // VERIFY-THEN-FIX + REVIEWER PASS (deterministic, server-side):
    // never present a broken build as done. Verification runs first, then
    // one reviewer pass; findings go back to the model for repair
    // (max MAX_REPAIR_ROUNDS repair rounds in total).
    // Free tier skips verify+reviewer entirely (worker wake/RAM, R04 §6).
    if (didMutateFiles && repairRounds < MAX_REPAIR_ROUNDS && !freeTierLoop) {
      // R1 M5: the previous repair brief is still outstanding — the model
      // answered it with text and no tool calls, so the files are
      // unchanged. Re-verifying them here would burn another repair round
      // with zero repair attempted; break to the final check after the
      // loop, which verifies once and reports the true repair count.
      if (repairBriefOutstanding) break;
      const previewTarget = systemOptions.sessionId
        ? `/projects/${projectDirStem(systemOptions.sessionId)}/index.html`
        : '/projects/index.html';
      if (!verificationDone) {
        if (teamEnabled) sendEvent({ type: 'agent_status', agent: 'tester', status: 'working' });
        const verification = await verifyBuiltSite(previewTarget, sendEvent, execCtx);
        repairMeteringActive = false; // A19-M4: metering ends at the verify verdict
        if (teamEnabled) sendEvent({ type: 'agent_status', agent: 'tester', status: verification.ok ? 'done' : 'failed' });
        if (!verification.ok) {
          lastVerificationBrief = verification.brief;
          lastFailureForLesson = verification.brief;
          // STEP 8 (P1): condition (a) for the reviewer gate — a real
          // defect slipped through once this turn; the repair deserves a
          // second pair of eyes even if the diff is small.
          verificationFailedThisTurn = true;
          // Repair budget gate (2026-12-05): see verifyFinalToolRound.
          // On a hit: no repair is dispatched — break to the final
          // check, which verifies once more and reports honestly.
          const budgetCheck = checkRepairBudget(verification.deterministicFailure ?? true, verifyFailures + 1);
          if (!budgetCheck.allowed) {
            noteRepairCap(budgetCheck, verification.brief);
            break;
          }
          // R1 H1: the verify-gated escalation decision (counted on
          // verifyFailures, not on the shared repair budget).
          const escalated = applyVerifyEscalation() === 'escalated';
          repairRounds++;
          // R1 F-10: a repair queued on the final round gets rounds to
          // run in — otherwise the repair prompt is pushed and the loop
          // exits, delivering the broken build with only a note.
          // R2 F-02: +2, not +1 — the round after a final-round repair
          // is the new final round and sends NO tools (STEP 15 (c)),
          // so +1 handed the model a repair prompt it could not act
          // on. +2 gives one tool round for the repair plus the
          // summary round.
          if (round === maxRounds - 1) grantRoundExtension();
          repairBriefOutstanding = true; repairMeteringActive = true; repairMeteringRounds = 0; // R1 M5 + A19-M4: brief outstanding until a tool executes; metering until the next verify/reviewer verdict
          openAiMessages.push({ role: 'assistant', content: roundText || 'Verifying build.' });
          openAiMessages.push({ role: 'user', content: verifyRepairPrompt(verification.brief, repairRounds, MAX_REPAIR_ROUNDS, escalated, verifyFailures) });
          sendEvent({ type: 'action', action: `🔧 Verification failed — repair round ${String(repairRounds)}...` });
          continue;
        }
        verificationDone = true;
        verifyFailures = 0; // A19-H2: consecutive-failure count resets on a pass
        noteVisualQaSkipped(verification);
        noteBuildTestSkipped(verification);
        noteGatesSkipped(verification);
        if (teamEnabled && !teamTesterDone) {
          teamTesterDone = true;
          sendEvent({ type: 'agent_status', agent: 'tester', status: 'done' });
        }
        // Learning from mistakes: a repair round fixed a real failure — record it.
        if (lastFailureForLesson && repairRounds > 0) {
          recordLesson(lastFailureForLesson, 'Fixed in a verify-then-fix repair round — the repaired files now pass the live-preview check.', rawUserPrompt, ownerKeyForPairing(execCtx.pairingId ?? null)).catch(() => {});
          lastFailureForLesson = '';
        }
      }
      if (!reviewed) {
        reviewed = true;
        // STEP 8 (P1): conditional reviewer — run ONLY when the build
        // warrants it (verification failed-and-was-fixed, large diff, or
        // first build of session). A small clean build skips the 1 call +
        // ~2,000-token brief; the skip is logged so the activity feed
        // shows the decision. `reviewed` stays true for this pass, but a
        // later write resets it (see the write branches above) and the
        // gate re-evaluates with the grown diff / new failure state.
        const gate = shouldRunReviewerPass({
          verificationFailedAndFixed: verificationFailedThisTurn,
          mutatedFileCount: mutatedFiles.size,
          mutatedChars,
          isFirstBuildOfSession: systemOptions.isFirstBuildOfSession ?? false,
        });
        if (!gate.run) {
          sendEvent({ type: 'action', action: `⏭️ Reviewer skipped — small clean build (${String(mutatedChars)} chars in ${String(mutatedFiles.size)} file(s), verification passed first try).` });
        } else {
          if (teamEnabled) sendEvent({ type: 'agent_status', agent: 'reviewer', status: 'working' });
          const brief = await buildReviewBrief(systemOptions.sessionId, rawUserPrompt);
          // R1 M6: the reviewer stays cheap always — it gets the cheap
          // chain head, never the loop's (possibly escalated) model.
          repairMeteringActive = false; // A19-M4: metering ends at the reviewer verdict
          const review = await runReviewerPass(endpoint, apiKey, reviewerCheapModel(targetModel), headers, brief, usageLedger, trackedKey);
          repairOutputTokens += review.completionTokens ?? 0; // C19-L4
          if (teamEnabled) sendEvent({ type: 'agent_status', agent: 'reviewer', status: review.approved ? 'done' : 'failed' });
          // H50: the reviewer itself being unreachable is not a finding —
          // starting a repair round with an empty findings list would send
          // the model to "fix" nothing. Log the skip and deliver.
          if (review.skipped) {
            sendEvent({ type: 'action', action: `⏭️ Reviewer unavailable (${review.findings}) — delivering without a reviewer pass.` });
          } else if (!review.approved) {
            lastFailureForLesson = `Reviewer: ${review.findings.slice(0, 300)}`;
            // Repair budget gate (2026-12-05): a reviewer rejection is
            // not a verify failure (prospective count unchanged) and not
            // a deterministic build/test failure — so the 3rd round is
            // gated off it, like a visual-QA judgement call. On a hit:
            // no repair is dispatched; fall through to the loop-end
            // break and the final check, which reports honestly.
            const budgetCheck = checkRepairBudget(false, verifyFailures);
            if (!budgetCheck.allowed) {
              noteRepairCap(budgetCheck, `Reviewer: ${review.findings.slice(0, 500)}`);
            } else {
              repairRounds++;
              repairBriefOutstanding = true; repairMeteringActive = true; repairMeteringRounds = 0; // R1 M5 + A19-M4: reviewer brief outstanding; metering until the next verdict
            // R3 M3 (reviewer-gate M40): the in-loop verify already
            // passed, so verificationDone is true — but the reviewer
            // just found a real defect the verify does not check (e.g.
            // a missing footer). If the model answers the brief with
            // text and no writes, the R1 M5 break exits to the final
            // check, which is gated on !verificationDone and would
            // skip — delivering the known defect unverified. Clear the
            // flag here so the final check re-verifies the (possibly
            // unfixed) build; a real write resets it the same way, so
            // this only changes the no-write path.
            verificationDone = false;
            // R1 F-10: see the verification-failure extension above
            // (R2 F-02: +2 so the repair round actually offers tools).
            if (round === maxRounds - 1) grantRoundExtension();
            openAiMessages.push({ role: 'assistant', content: roundText || 'Reviewing build.' });
            openAiMessages.push({ role: 'user', content: `[REVIEWER PASS — repair round ${String(repairRounds)}/${String(MAX_REPAIR_ROUNDS)}]:\n${review.findings}\nFix every issue above in the workspace files with the file tools, then stop. ${REPAIR_CONFIG_GUARDRAIL}` });
            sendEvent({ type: 'action', action: `🔍 Reviewer found issues — repair round ${String(repairRounds)}...` });
            continue;
            }
          }
        }
      }
    }

    break;
  }

  // Final check when rounds ran out before the hook above could run.
  // R2 F-02: repairs are now queued IN the loop — the verify hook on
  // text rounds, verifyFinalToolRound on final tool-call rounds, and
  // the final-round nudge falling through to the hook — so reaching
  // here with repairRounds < MAX_REPAIR_ROUNDS means the loop exited
  // abnormally (Stop, or an empty-response break), where spending
  // another model round would be wrong: there is no round machinery
  // left outside the loop to run it in. The turn therefore reports
  // honestly instead of delivering a known-broken build silently —
  // and the note states the TRUE repair count (the old text always
  // claimed all MAX_REPAIR_ROUNDS ran, even when zero did).
  // VER-M2(b): skip this re-verify when the TIME cap stopped the turn —
  // the turn already reported what is still failing at the round
  // boundary; a re-verify here would burn more time (and another
  // build/test run) reporting what is already known.
  // INTEGRATION (2026-12-10): also run when verificationDone is
  // already true but no compile verdict exists yet — the in-loop
  // verify hooks (VERIFY-THEN-FIX text-round hook, verifyFinalToolRound)
  // call verifyBuiltSite directly, so a turn can reach here "verified"
  // with no deterministic compile verdict at all (the resumed-clean
  // case: preview passed, verificationDone=true, no Built project step,
  // no verdict). A compile failure here OVERRIDES the earlier pass —
  // the build is not verified — and becomes the brief; a pass with
  // verification already done needs no second verifyBuiltSite run.
  // AUDIT-MINOR (2026-12-10): also skip on a user STOP — a stopped
  // turn must not gain a "still failing" verdict: the deterministic
  // compile reports ok:false for a stopped turn, which would clear a
  // genuine earlier verificationDone=true and append the failure note.
  // Leave verificationDone/verdict untouched on a cancelled turn.
  if (didMutateFiles && !freeTierLoop && (!verificationDone || !execCtx.lastCompileVerdict) && (repairCapStop as RepairBudgetCheck | null)?.capHit !== 'time' && !isTurnCancelledFor(execCtx)) {
    const previewTarget = systemOptions.sessionId
      ? `/projects/${projectDirStem(systemOptions.sessionId)}/index.html`
      : '/projects/index.html';
    // D-slice (2026-12-10, diagnosis §8.2.1): deterministic compile
    // FIRST — the model may never have called compile_applet, and
    // verifyBuiltSite's type gate covers only the in-process checker,
    // not the tsc branch. A compile failure skips the preview/build/
    // test run (it would only re-report the same failure) and becomes
    // the verification brief, so the turn ends with a real compile
    // verdict instead of silence. No repair is dispatched here (no
    // round machinery left outside the loop — see the comment above);
    // the honest "still failing" note below reports it.
    const finalCompile = await runDeterministicCompileCheck(sendEvent, execCtx);
    const alreadyVerified = verificationDone;
    const verification: Awaited<ReturnType<typeof verifyBuiltSite>> = !finalCompile.ok
      ? { ok: false, brief: finalCompile.brief, deterministicFailure: !finalCompile.timedOut }
      : alreadyVerified
        ? { ok: true, brief: 'Already verified — deterministic compile verdict recorded.' }
        : await verifyBuiltSite(previewTarget, sendEvent, execCtx);
    if (verification.ok) {
      verificationDone = true;
      verifyFailures = 0; // A19-H2: consecutive-failure count resets on a pass
      repairMeteringActive = false;
      if (!alreadyVerified) {
        noteVisualQaSkipped(verification);
        noteBuildTestSkipped(verification);
        noteGatesSkipped(verification);
      }
    } else {
      // A real compile failure overrides an earlier verifyBuiltSite
      // pass: preview-OK does not excuse a failing type check.
      verificationDone = false;
      lastVerificationBrief = verification.brief;
      // R2 N4: the give-up step is reachable HERE — the repair hooks are
      // guarded by the repair cap, so verifyFailures never exceeds 3
      // in-loop; a failure in this final check after the budget is spent
      // is the 4th consecutive one. Count it and enforce it: no further
      // repair is dispatched (there is no round machinery left), the
      // turn reports honestly, and the give-up is named in the note.
      const giveUp = finalCheckGiveUpDecision(verifyFailures);
      if (giveUp) {
        verifyFailures++;
        console.log(escalationLogLine(systemOptions.sessionId, verifyFailures, giveUp));
        committedText += `\n\n[verify-escalation: gave up after ${String(verifyFailures)} verify failures — no further repair rounds; reporting honestly.]`;
      }
    }
  }
  // Free tier: files were written but verify was skipped by design —
  // say so in Bengali instead of implying a checked build (R04 §9).
  if (freeTierLoop && didMutateFiles && !isTurnCancelledFor(execCtx)) {
    committedText += FREE_TIER_VERIFY_SKIPPED_NOTE_BN;
  }
  // D-slice: the final check above may have set verificationDone and a
  // deterministic compile verdict — persist both before the turn ends.
  // The per-round syncCheckpoint() calls all ran before this check, so
  // without this the post-loop verdict would never reach the checkpoint.
  syncCheckpoint();
  // AUDIT-MINOR (2026-12-10): no failure note on a user STOP — the
  // turn was stopped, not failed; the stop note below is the reply.
  if (didMutateFiles && !verificationDone && lastVerificationBrief && !isTurnCancelledFor(execCtx)) {
    committedText += `\n\n[⚠️ Note: live preview verification still failing after ${String(repairRounds)} of ${String(MAX_REPAIR_ROUNDS)} repair rounds — ${lastVerificationBrief}]`;
    // R1 H1: name a parked verify escalation in the delivered note, so
    // the turn does not silently claim a cheap repair was escalated.
    if (verifyEscalationParked !== '') committedText += `\n\n[Note: ${verifyEscalationParked}]`;
  } else if (verifyEscalationParked !== '' && !isTurnCancelledFor(execCtx)) {
    // A19-M1: name a parked escalation even when the cheap repair
    // ultimately succeeded.
    committedText += `\n\n[Note: ${verifyEscalationParked}]`;
  }

  if (didMutateFiles && systemOptions.sessionId && !browserWorkMode && !isTurnCancelledFor(execCtx)) {
    const finalRemainingTasks = await syncPlanTasksProgress(systemOptions.sessionId, mutatedFiles);
    if (finalRemainingTasks.length > 0) {
      sendEvent({ type: 'continuation_available', remainingTasks: finalRemainingTasks });
      committedText += `\n\n[📋 tasks.md-এ বাকি কাজ (${String(finalRemainingTasks.length)}): ${finalRemainingTasks.slice(0, 6).join(', ')} — শেষ করতে "পরের ধাপ করো" লিখুন।]`;
    }
  }

  // Enforced fallback (2026-12-02 live failure): a turn that wrote zero
  // files must never end silently — report the failure with the coder's
  // raw output attached. A stop is not a failure (the empty-reply check
  // below returns a short note instead of throwing).
  // NOTE (TS CFA): failedToolCalls / lastToolFailed are only ever
  // mutated inside noteToolCall (a closure), so at this point TS sees
  // just the initializers (0 / null) and treats the guard below as
  // always-false — tsc narrows lastToolFailed to `never` and ESLint
  // flags the condition as unnecessary. The casts restore the declared
  // types; the runtime values are correct (proven by
  // test-resolve-safe-path.ts, which drives this loop with 4 failing
  // view_file rounds).
  const lastFailed = lastToolFailed as { name: string; error: string } | null;
  if (!didMutateFiles && execCtx.parallelBuildFailure && !isTurnCancelledFor(execCtx)) {
    committedText += formatParallelBuildFailureError(execCtx.parallelBuildFailure);
  } else if (
    !didMutateFiles && requiresImplementation && calledAnyTool &&
    lastFailed && failedToolCalls >= 2 && !isTurnCancelledFor(execCtx)
  ) {
    // Analyze-phase death (2026-12-02 live re-proof): the turn died
    // BEFORE omo_coordinate — repeated failed tool calls (5x view_file
    // on the doubled absolute path), zero files, and the parallel-coder
    // guard above never fires because the coders never ran. The 2-nudge
    // cap + text-round break ends such a turn with no error at all
    // (Preview: "no project built yet"). Report the last failed call
    // honestly so the user sees a failure, not silence. A single failed
    // probe followed by a question does not trip this (>= 2 failures,
    // and the last call must have failed).
    committedText += `\n\n[⚠️ Build failed before writing any files — the last tool call (${lastFailed.name}) failed: ${lastFailed.error.slice(0, 300)} Please try the prompt again — or tell me and I will build it step by step.]`;
  }

  // FIX (2026-11-27): an empty model reply used to be returned as success,
  // and the outer key loop then sent `done` with an empty fullText — the
  // user saw an empty reply with no error. An empty reply is a failure:
  // throw so the outer loop rotates to the next key/model and, when the
  // whole chain is exhausted, the friendly `!succeeded` error is sent.
  // A20-H9: a cancelled turn returns the stop note even when the model
  // already produced text — partial text is never delivered as success.
  // A stop is not a failure: the user took over, so return a short note
  // instead of throwing (which would rotate keys and retry the turn).
  // CLI-M2: settle the `coder: working` status emitted at the planner
  // hook — without this the TeamStatus strip pulsed "Coder …" forever
  // after every finished build. Failed on stop / empty reply, done on
  // a real finish (the client also settles in handleSend's finally, so
  // a dropped SSE still clears).
  if (teamEnabled && isTurnCancelledFor(execCtx)) sendEvent({ type: 'agent_status', agent: 'coder', status: 'failed', detail: 'Stopped' });
  if (isTurnCancelledFor(execCtx)) return '⏹ Turn stopped — you took over the browser.';
  if (!committedText.trim()) {
    // A20-M24: the round budget was already spent before this attempt
    // ran a round — report the exhausted budget, not a generic empty reply.
    if (teamEnabled) sendEvent({ type: 'agent_status', agent: 'coder', status: 'failed', detail: 'Empty reply' });
    if (maxRounds === 0) throw new Error('Turn round budget already exhausted — no rounds left this turn.');
    throw new Error('The model returned an empty response (no text produced).');
  }
  if (teamEnabled) sendEvent({ type: 'agent_status', agent: 'coder', status: 'done' });
  // FreeAI ids stay out of the modelChain catalog/health store.
  if (!freeTierLoop) recordModelSuccess(targetModel, servingKeyNamespace(trackedKey?.googleSub, trackedKey?.addedBy));
  return committedText;
}

// Exported for the keyless proof (scripts/tool-schema-proof.mts), which
// drives the loop with a fake Gemini client and records the tools offered
// per round.
export async function runGeminiAgentLoop(
  client: GoogleGenAI,
  targetModel: string,
  mode: string,
  systemOptions: SystemInstructionOptions,
  history: Content[],
  lastMessage: string,
  rawUserPrompt: string,
  sendEvent: SseSendEvent,
  execCtx: ToolExecutionContext,
  trackedKey?: KeyConfig,
  allowTools: boolean = true,
  usageLedger?: TurnUsage,
  checkpoint?: TurnCheckpoint,
  // M3 (R1): planning effort for this turn — 'high' puts the model in
  // high-thinking mode (thinkingLevel HIGH) for hard plans.
  reasoningEffort?: PlanningEffort
): Promise<string> {
  // Thread the turn's raw user prompt for the Railway destructive
  // gate (tools.ts reads execCtx.userMessage): a destructive Railway
  // tool runs only when the user's own words asked for it.
  if (!execCtx.userMessage && rawUserPrompt) execCtx.userMessage = rawUserPrompt;
  // INTEGRATION (2026-12-10): same sessionId normalization as the
  // OpenAI loop above — the deterministic compile check needs
  // execCtx.sessionId; direct callers pass it in systemOptions only.
  if (!execCtx.sessionId && systemOptions.sessionId) execCtx.sessionId = systemOptions.sessionId;
  // Hoisted so the last-round tool-free request (below) carries the exact
  // same system instruction the chat was created with — a per-request
  // config replaces the chat config wholesale, it does not inherit it.
  const systemInstruction = getNexusSystemInstruction(mode, systemOptions);
  // R4 S01 F1/F2/F3: the declarations this pairing may actually call —
  // owner-only tools (run_command, code_execution_sandbox,
  // cloudsql_execute_sql) are withheld from non-owner turns here as
  // well as refused at the executor.
  const coreToolsForTurn = selectTurnTools(serverTools, {
    pairingId: execCtx.pairingId ?? null,
    mode,
    prompt: rawUserPrompt,
    browserWork: Boolean(systemOptions.browserWork),
    isBuildOrAction: isActionOrBuildPrompt(rawUserPrompt),
  });
  // Pass1 A05-M10: declared-set enforcement at the executor.
  execCtx.declaredToolNames = new Set(coreToolsForTurn.map((t) => t.name).filter((n): n is string => Boolean(n)));
  // MCP tools for this turn (lazy start; [] when signed out / none
  // enabled / all down — never throws).
  const mcpToolsForTurn = allowTools ? await getMcpTools(execCtx) : [];
  elideGeminiWriteArgs(history);
  const chat = client.chats.create({
    model: targetModel,
    config: {
      systemInstruction,
      // STEP 10 (P1): cap per-round output — see AGENT_LOOP_MAX_OUTPUT_TOKENS.
      maxOutputTokens: AGENT_LOOP_MAX_OUTPUT_TOKENS,
      // STEP 4 (P0): offer only the 102 core tools, never all 120
      // serverTools — same set the OpenAI-compatible loop sends.
      ...(allowTools ? { tools: [{ functionDeclarations: [...coreToolsForTurn, ...mcpToolsForTurn] }] } : {}),
    },
    history
  });

  // STEP 15 (a): resume from the checkpoint when a previous key already
  // ran rounds this turn. A fresh chat cannot replay the previous
  // attempt's function calls, so the resume is a compact brief, not the
  // raw functionResponse array: what was written, what text exists, and
  // the last tool results — the next key continues from there instead of
  // re-doing the work. Files already written stay on disk either way.
  const mutatedFiles = new Set<string>(checkpoint?.mutatedFiles ?? []);
  let nextPayload: string | Part[] = lastMessage;
  let committedText = checkpoint?.committedText ?? '';
  let didMutateFiles = checkpoint?.didMutateFiles ?? false;
  let calledAnyTool = checkpoint?.calledAnyTool ?? false;
  let geminiHasProgress = checkpoint?.geminiHasProgress ?? false;
  if (checkpoint && (geminiHasProgress || checkpoint.committedText)) {
    const files = [...mutatedFiles].join(', ') || 'none';
    nextPayload = `[RESUMED AFTER KEY ROTATION — the previous key hit its limit mid-turn. Progress is preserved; do NOT redo completed work. Text produced so far: ${committedText || '(none)'}. Files already written: ${files}. Last tool results: ${checkpoint.geminiLastToolResults || 'none'}. Continue from here.]`;
  }
  // STEP 15 (b) / M5: provider-reported usage from the stream chunks'
  // usageMetadata. usageMetadata is PER-REQUEST (one round), not a turn
  // total — the SDK defines promptTokenCount as the tokens in THAT
  // request's prompt and candidatesTokenCount as the tokens generated for
  // THAT request (@google/genai GenerateContentResponseUsageMetadata). So
  // completion tokens SUM across rounds, and prompt tokens take the MAX
  // (each round's prompt includes the growing history, so the last round
  // is usually the largest). Within one round the last non-null chunk
  // wins, so a usageMetadata repeated across chunks is never double-counted.
  let geminiPromptTokens = 0;
  let geminiCompletionTokens = 0;
  // R3 F-06: rounds with NO usageMetadata used to vanish from the
  // ledger — a turn where only round 1 reported usage recorded ~one
  // round's tokens as if they were the whole turn. Silent rounds now
  // get a per-round estimate (same shape as the OpenAI loop's
  // recordRoundUsage) and the aggregate step is marked estimated
  // whenever any round was estimated.
  let geminiEstimatedPromptTokens = 0;
  let geminiEstimatedCompletionTokens = 0;
  let geminiReportedRounds = 0;
  let geminiEstimatedRounds = 0;
  let geminiRoundsRun = 0;
  // A20-M19: last tool-history summary already pushed into
  // checkpoint.openAiMessages, so syncCheckpoint never appends the
  // same summary twice on repeated calls within one round.
  let lastSyncedToolSummary = '';
  const syncCheckpoint = (): void => {
    if (!checkpoint) return;
    checkpoint.committedText = committedText;
    checkpoint.didMutateFiles = didMutateFiles;
    checkpoint.calledAnyTool = calledAnyTool;
    checkpoint.mutatedFiles = [...mutatedFiles];
    checkpoint.geminiNextPayload = nextPayload;
    checkpoint.geminiHasProgress = geminiHasProgress;
    // A20-H10/H17/M18: plan-first + repair/continuation budgets persist
    // across key rotations (per-turn, not per-attempt).
    checkpoint.planCompleted = planCompleted;
    checkpoint.skillsRead = [...skillsRead];
    checkpoint.repairRounds = repairRounds;
    checkpoint.finalRoundExtensions = finalRoundExtensions;
    checkpoint.repairOutputTokens = repairOutputTokens;
    checkpoint.turnStartedAtMs = turnStartedAtMs;
    checkpoint.verificationDone = verificationDone;
    // D-slice: the deterministic compile verdict rides the same
    // checkpoint sync as verificationDone, so it persists to disk.
    checkpoint.compileVerdict = execCtx.lastCompileVerdict;
    checkpoint.continuationNudges = continuationNudges;
    checkpoint.reviewed = reviewed;
    // A20-M19: cross-provider resume — the OpenAI loop reads only
    // checkpoint.openAiMessages, so the Gemini attempt appends a
    // compact tool-history summary as a system message there. Without
    // it the resumed model re-reads files and re-runs inspections it
    // already did. Deduped: only a changed summary is appended.
    const summary = checkpoint.geminiLastToolResults;
    if (summary && summary !== lastSyncedToolSummary && checkpoint.openAiMessages) {
      lastSyncedToolSummary = summary;
      checkpoint.openAiMessages.push({
        role: 'system',
        content: `[GEMINI TOOL HISTORY — compact summary of tool calls/results from the Gemini attempt (truncated, do NOT redo this work): ${summary.slice(0, 1000)}]`,
      });
    }
    checkpoint.verifyFailures = verifyFailures;
    checkpoint.verificationFailedThisTurn = verificationFailedThisTurn;
    checkpoint.repairBriefOutstanding = repairBriefOutstanding;
    checkpoint.repairMeteringActive = repairMeteringActive;
    checkpoint.verifyEscalationParked = verifyEscalationParked;
    checkpoint.failedToolCalls = failedToolCalls;
    checkpoint.consecutiveToolFailures = geminiConsecutiveFailures;
    checkpoint.lastToolFailedName = lastToolFailed?.name;
    checkpoint.lastToolFailedError = lastToolFailed?.error;
    checkpoint.toolCallCounts = Object.fromEntries([...geminiToolCallCounts.entries()].slice(-100));
    checkpoint.mutatedChars = mutatedChars;
    checkpoint.escalatedToOpenRouter = geminiEscalatedToOpenRouter;
    checkpoint.repeatedCompileFailures = execCtx.repeatedCompileFailures ?? checkpoint.repeatedCompileFailures;
    checkpoint.buildTestSkipped = execCtx.buildTestSkipped;
    checkpoint.visualQaSkipped = execCtx.visualQaSkipped;
    checkpoint.gatesSkipped = execCtx.gatesSkipped;
    // C19-L4: fold parallel-coder tokens, persist metering/note flags.
    if (execCtx.repairExtraOutputTokens) {
      repairOutputTokens += execCtx.repairExtraOutputTokens;
      execCtx.repairExtraOutputTokens = 0;
      checkpoint.repairOutputTokens = repairOutputTokens;
    }
    checkpoint.repairMeteringRounds = repairMeteringRounds;
    checkpoint.visualQaSkippedNoted = visualQaSkippedNoted;
    checkpoint.buildTestSkippedNoted = buildTestSkippedNoted;
    checkpoint.gatesSkippedNoted = gatesSkippedNoted;
    checkpoint.onSync?.(checkpoint);
  };
  let continuationNudges = checkpoint?.continuationNudges ?? 0;
  const turnReadCache = createInTurnReadCache(systemOptions.sessionId);
  // H3: plan-first + verify-then-fix state, mirroring streamOpenAICompatible.
  // planCompleted tracks whether a plan step ran this turn; verificationDone
  // / repairRounds / lastVerificationBrief drive the repair loop below.
  let planCompleted: boolean = checkpoint?.planCompleted ?? false;
  let verificationDone = checkpoint?.verificationDone ?? false;
  let repairRounds = checkpoint?.repairRounds ?? 0;
  let lastVerificationBrief = '';
  // Repair-budget state (2026-12-05) — mirrors the OpenAI loop: see its
  // block for the full note. repairOutputTokens meters repair-round
  // output (Gemini usage fold below), turnStartedAtMs anchors the
  // TURN_MAX_MS cap, repairCapStop records the first cap hit.
  let repairOutputTokens = checkpoint?.repairOutputTokens ?? 0;
  const turnStartedAtMs = checkpoint?.turnStartedAtMs && checkpoint.turnStartedAtMs > 0
    ? checkpoint.turnStartedAtMs
    : Date.now();
  // ORC-L3: thread the turn deadline through execCtx so tools and verify
  // can refuse new work past it when enforced.
  // Note: For live user turns, turn time limits are disabled so tasks run to completion.
  if (isTurnTimeLimitEnforced(execCtx)) {
    execCtx.turnDeadlineMs = turnStartedAtMs + TURN_MAX_MS;
  } else {
    delete execCtx.turnDeadlineMs;
  }
  let repairCapStop: RepairBudgetCheck | null = null;
  // F1: identical compile failures count against the repair budget too
  // (execCtx.repeatedCompileFailures, charged in
  // executeToolWithLiveEvents) — same rule as the OpenAI loop's gate.
  const checkRepairBudget = (deterministicFailure: boolean, prospectiveVerifyFailures: number): RepairBudgetCheck =>
    repairBudgetCheck(
      { repairRounds: repairRounds + (execCtx.repeatedCompileFailures ?? 0), verifyFailures: prospectiveVerifyFailures, repairOutputTokens: repairOutputTokens + (execCtx.repairExtraOutputTokens ?? 0), turnStartedAtMs: isTurnTimeLimitEnforced(execCtx) ? turnStartedAtMs : 0, repeatedCompileFailures: execCtx.repeatedCompileFailures ?? 0 },
      { nowMs: Date.now(), deterministicFailure },
    );
  const noteRepairCap = (check: RepairBudgetCheck, brief: string): void => {
    if (repairCapStop) return;
    repairCapStop = check;
    lastVerificationBrief = brief;
    sendEvent({ type: 'action', action: `⚠️ Repair stopped — ${check.detail}.` });
    committedText += `\n\n${repairCapStopNote(check, brief)}`;
  };
  // VER-M4: surface a skipped visual QA in the delivered text (see the
  // OpenAI loop — same once-per-turn note).
  let visualQaSkippedNoted = checkpoint?.visualQaSkippedNoted ?? committedText.includes('[Note: visual QA was skipped'); // C19-L4
  const noteVisualQaSkipped = (verification: { visualQaSkipped?: string }): void => {
    if (!verification.visualQaSkipped || visualQaSkippedNoted) return;
    visualQaSkippedNoted = true;
    committedText += `\n\n[Note: visual QA was skipped (${verification.visualQaSkipped}) — the build passed the deterministic checks but its appearance was not reviewed.]`;
  };
  // ERR-L5 (follow-up): mirror the visual-QA note — the verify brief
  // carries buildTestSkipped, but callers ignore the brief on success,
  // so a no-script project used to deliver "Preview OK" with nothing
  // saying the build/tests never ran. Appended once per turn.
  let buildTestSkippedNoted = checkpoint?.buildTestSkippedNoted ?? committedText.includes('[Note: build/test NOT verified'); // C19-L4
  let gatesSkippedNoted = checkpoint?.gatesSkippedNoted ?? committedText.includes('does not include those code-quality gates');
  const noteGatesSkipped = (verification: { gatesSkipped?: string }): void => {
    if (!verification.gatesSkipped || gatesSkippedNoted) return;
    gatesSkippedNoted = true;
    committedText += `\n\n[Note: ${verification.gatesSkipped} — "verified" does not include those code-quality gates.]`;
  };
  const noteBuildTestSkipped = (verification: { buildTestSkipped?: string }): void => {
    if (!verification.buildTestSkipped || buildTestSkippedNoted) return;
    buildTestSkippedNoted = true;
    committedText += `\n\n[Note: build/test NOT verified (${verification.buildTestSkipped}) — the preview loads, but that part of verification did not run deterministically, so the build was not fully verified.]`;
  };
  // R1 H1/M5: verify-gated escalation state — same shape as the OpenAI
  // loop (verifyFailures counted separately from the shared repair
  // budget; repairBriefOutstanding marks a pushed-but-unanswered repair
  // brief; verifyEscalationParked names a decided-but-unswitched
  // escalation for the final note).
  let verifyFailures = checkpoint?.verifyFailures ?? 0;
  let repairMeteringActive = checkpoint?.repairMeteringActive ?? false;
  let repairMeteringRounds = checkpoint?.repairMeteringRounds ?? 0; // C19-L4 persisted
  // VER-M5: the last verify/reviewer failure, recorded as a lesson when
  // a later repair round fixes it (mirror of the OpenAI loop — the
  // Gemini loop never recorded lessons, so its fixes taught nothing).
  let lastFailureForLesson = '';
  let repairBriefOutstanding = checkpoint?.repairBriefOutstanding ?? false;
  let verifyEscalationParked = checkpoint?.verifyEscalationParked ?? ''; // B19-L5: persisted across rotation/restart
  // ORC-M1: A20-M21 final-round extensions this turn (capped at
  // MAX_FINAL_ROUND_EXTENSIONS = 1) — the OpenAI loop holds its own.
  // R2-P2-S01-M5: seeded from the checkpoint so the cap is per turn.
  let finalRoundExtensions = checkpoint?.finalRoundExtensions ?? 0;
  // R1 M1: stuck-loop detection (agentLoop.ts) — two repeats above the
  // escalation guard's threshold: the guard always gets first say where
  // it applies, and an in-place escalation deserves a round on the new
  // model plus one confirmation before the turn is declared stuck. The
  // tracker is the backstop for Hydrogen / cold-boot turns.
  const loopTracker = createLoopTracker(LOOP_DETECTION_REPEATS + 2);
  // R1 C1 (H6): the Gemini mirror of the OpenAI loop's noteToolCall.
  // The Gemini chat is created once per key attempt with a fixed model,
  // so there is NO in-place switch here: on 3 consecutive failures or 3
  // repeats of the same call on a cheap model, park the escalation and
  // throw EscalateToOpenRouterError after the batch is recorded; the
  // outer key loop rotates to an OpenRouter key with the parked model.
  // On Hydrogen the guard does not fire; on a cold boot (no verified
  // :free target) it does not fire either.
  // A20 H6: the Gemini loop had no equivalent guard, so a cheap loop
  // model failing tool calls in a row burned rounds until maxRounds
  // with no escalation. Plan-blocked refusals never reach this function
  // (they are not executed tool calls).
  let geminiConsecutiveFailures = checkpoint?.consecutiveToolFailures ?? 0;
  const geminiToolCallCounts = new Map<string, number>(Object.entries(checkpoint?.toolCallCounts ?? {}));
  let geminiEscalatedToOpenRouter = checkpoint?.escalatedToOpenRouter ?? false;
  let pendingGeminiEscalation: EscalateToOpenRouterError | null = null;
  /** Throw the parked cross-provider escalation, if any — called after
   * the tool branch has recorded its results and synced the checkpoint,
   * so the next key attempt resumes with a consistent history. */
  const throwPendingGeminiEscalation = (): void => {
    if (!pendingGeminiEscalation) return;
    const err = pendingGeminiEscalation;
    pendingGeminiEscalation = null;
    throw err;
  };
  const noteGeminiToolCall = (toolName: string, args: Record<string, unknown>, toolResult: Record<string, unknown>): void => {
    if (usageLedger) addToolCall(usageLedger, false);
    const key = toolCallCountKey(toolName, args);
    geminiToolCallCounts.set(key, (geminiToolCallCounts.get(key) || 0) + 1);
    while (geminiToolCallCounts.size > 200) {
      const oldest = geminiToolCallCounts.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      geminiToolCallCounts.delete(oldest);
    }
    const failed = Boolean(toolResult.error || toolResult.success === false);
    geminiConsecutiveFailures = failed ? geminiConsecutiveFailures + 1 : 0;
    // R1 M5: a tool execution answers the outstanding repair brief.
    repairBriefOutstanding = false;
    if (pendingGeminiEscalation) return;
    if (geminiEscalatedToOpenRouter) return;
    const isCheapLoop = cheapChain().includes(targetModel) || targetModel.startsWith('auto:');
    if (!isCheapLoop) return;
    const repeated = (geminiToolCallCounts.get(key) || 0) >= 3;
    if (geminiConsecutiveFailures >= 3 || repeated) {
      geminiEscalatedToOpenRouter = true;
      const freeModel = firstCheapOpenRouterFreeModel();
      if (!freeModel) return; // nothing verified — skip escalation
      const why = repeated
        ? `the cheap loop model repeated the same tool call 3 times (${toolName})`
        : `the cheap loop model failed ${String(geminiConsecutiveFailures)} tool calls in a row`;
      sendEvent({ type: 'action', action: `⬆️ Escalating to OpenRouter ${freeModel} — ${why}. Rotating to an OpenRouter key...` });
      pendingGeminiEscalation = new EscalateToOpenRouterError(freeModel);
    }
  };
  // R1 F-03: the Gemini loop had no reviewer pass at all — these mirror
  // the OpenAI loop's STEP-8 state (reviewed, failed-and-fixed sticky,
  // mutatedChars for the large-diff gate) so the conditional reviewer
  // below can run here too.
  let reviewed = checkpoint?.reviewed ?? false;
  let verificationFailedThisTurn = checkpoint?.verificationFailedThisTurn ?? false;
  let mutatedChars = checkpoint?.mutatedChars ?? 0;
  // A20-H8: analyze-phase death watch, mirroring the OpenAI loop's
  // noteToolCall guard (5061437, never mirrored here). A build turn
  // that dies on repeated failing tool calls with zero files must
  // report the failure, not end silently on narration text.
  let failedToolCalls = checkpoint?.failedToolCalls ?? 0;
  let lastToolFailed: { name: string; error: string } | null = checkpoint?.lastToolFailedName
    ? { name: checkpoint.lastToolFailedName, error: checkpoint.lastToolFailedError ?? 'tool call failed' }
    : null;
  const noteGeminiToolFailure = (toolName: string, toolResult: Record<string, unknown>, args?: Record<string, unknown>): void => {
    const failed = Boolean(toolResult.error || toolResult.success === false);
    if (failed) {
      failedToolCalls++;
      lastToolFailed = {
        name: toolName,
        error: typeof toolResult.error === 'string' ? toolResult.error : 'tool call failed',
      };
      if (args && FILE_WRITE_TOOL_NAMES.has(toolName)) {
        const target = strField(args, 'TargetFile') || strField(args, 'filePath') || strField(args, 'path');
        if (target) {
          checkpoint?.failedFiles?.push(target);
          checkpoint?.onFailedFile?.(target);
        }
      }
    } else {
      lastToolFailed = null;
    }
  };
  // R1 F-05: skills actually read this turn + front-end-build flag, for
  // the plan-first gate's frontend-design enforcement (see the OpenAI
  // loop's notePlanTool / planBlockReason — same shape here).
  const skillsRead = new Set(checkpoint?.skillsRead ?? []);
  const frontendBuild = isFrontendBuildPrompt(rawUserPrompt);
  const notePlanTool = (toolName: string, args: Record<string, unknown>, toolResult: Record<string, unknown>): boolean => {
    // Returns whether this call completed the plan; the call sites
    // assign planCompleted in the loop body so the type checker can see
    // the assignment (an assignment only inside this closure narrows
    // planCompleted to false at the team-status check, a false positive).
    const completedPlan = PLAN_TOOLS.has(toolName) && isRealPlanResult(toolName, toolResult);
    if (toolName === 'read_skill' && isRealPlanResult(toolName, toolResult)) {
      const skillName = skillNameFromArgs(args);
      if (skillName) skillsRead.add(skillName);
    }
    return completedPlan;
  };
  const planBlockReason = (): string | null => {
    if (!requiresImplementation) return null;
    if (!planCompleted && isFreeTierExecCtx(execCtx)) return 'PLAN-FIRST: call read_skill for each relevant skill before writing code (omo_coordinate is not available on this free turn). For front-end builds read_skill(\'frontend-design\') is required — plus read_skill(\'frontend-developer\') for React apps.';
    if (!planCompleted) return 'PLAN-FIRST: no plan step has run yet. Before writing any code, call omo_coordinate with the task (Architect → Executor → Reviewer) and read_skill for each relevant skill. For front-end builds (website, landing page, dashboard, store, portfolio, game, or any UI), read_skill(\'frontend-design\') is required — plus read_skill(\'frontend-developer\') for React apps. Only call ask_question if the request is genuinely ambiguous — otherwise plan with sensible defaults and proceed.';
    if (frontendBuild && !skillsRead.has('frontend-design')) return 'PLAN-FIRST: a plan step ran, but this is a front-end build and read_skill(\'frontend-design\') has not been called yet — it is mandatory before the first write (anti-AI-slop, real state, responsive). Call read_skill with SkillName \'frontend-design\' first, then write.';
    return null;
  };
  const requiresImplementation = isActionOrBuildPrompt(rawUserPrompt);
  // BROWSER WORK: the model works in the live browser, never in workspace
  // files — so the file-write nudges below must not fire. (H3: the Gemini
  // loop now has the same server-side plan-first guard as the OpenAI loop,
  // so a stray file write is refused even here.)
  const browserWorkMode = Boolean(systemOptions.browserWork);
  const geminiTeamEnabled = allowTools && requiresImplementation && !browserWorkMode;
  let geminiTeamPlannerDone = planCompleted;
  if (geminiTeamEnabled && !geminiTeamPlannerDone) {
    sendEvent({ type: 'agent_status', agent: 'planner', status: 'working' });
  }
  // STEP 15 (a): total rounds across key rotations are capped at 16
  // BASE rounds plus up to 6 repair rounds (see the OpenAI loop's
  // note — R3 F-05 corrected the old "16 rounds total" wording).
  // Phase 5: a browser-work turn runs a long task (up to 40 drive
  // actions), so it gets the task's round budget instead — 16 rounds
  // could never spend a 40-action budget.
  // R1 F-10: `let`, not `const` — see the OpenAI loop's note.
  let maxRounds = allowTools ? remainingRounds(browserWorkMode, checkpoint) : 1;
  // R2-P2-S01-M5: every +2 extension is recorded on the checkpoint so
  // a later key attempt / restart resumes with the granted budget.
  const grantRoundExtension = (): void => {
    maxRounds += 2;
    if (checkpoint) checkpoint.roundExtensions = (checkpoint.roundExtensions ?? 0) + 1;
  };

  for (let round = 0; round < maxRounds; round++) {
    // Take over / Stop: never issue another tool call after the user stopped the turn.
    if (isTurnCancelledFor(execCtx)) {
      sendEvent({ type: 'action', action: '⏹ Turn stopped — you took over the browser.' });
      break;
    }
    // TURN_MAX_MS wall-clock cap + repair-cap stop (2026-12-05): same as
    // the OpenAI loop — checked at every round boundary.
    // TS CFA sees only the `null` initializer (assignments happen inside
    // the noteRepairCap closure, like lastToolFailed) — the cast restores
    // the declared type.
    const repairStopped = repairCapStop as RepairBudgetCheck | null;
    if (repairStopped) break;
    if (isTurnTimeLimitEnforced(execCtx) && Date.now() - turnStartedAtMs >= TURN_MAX_MS) {
      const detail = `turn time budget spent (${String(Math.floor((Date.now() - turnStartedAtMs) / 1000))}s of ${String(TURN_MAX_MS / 1000)}s used)`;
      // VER-M2(b): record the time cap as the repair stop so the post-loop
      // final check can skip its re-verify (a re-verify after the time cap
      // would burn more time reporting what is already known). No extra
      // note here — the branch appends its own note below.
      if (!repairCapStop) repairCapStop = { allowed: false, capHit: 'time', detail };
      sendEvent({ type: 'action', action: `⏱ Turn time budget spent — stopping and reporting what is still failing.` });
      committedText += `\n\n[⚠️ Repair stopped — ${detail}. Still failing: ${(lastVerificationBrief || 'the build is unverified').slice(0, 500)}]`;
      break;
    }
    await paceAndTrackKeyRound(trackedKey, round, sendEvent);
    let roundCounted = false; // B04-L5: count after stream established
    const isFinalRound = allowTools && round === maxRounds - 1;
    let roundText = '';
    let roundReasoning = '';
    const functionCalls: FunctionCall[] = [];
    // M5: this round's usage (last non-null usageMetadata wins within the
    // round — folded into the turn totals after the chunk loop).
    // RAM S14: per-round accumulation ceiling + preview coalescer
    // (reset with the round state on an in-place network retry).
    let roundBudget = createRoundStreamBudget();
    let previewCoalescer = createStreamPreviewCoalescer();
    let roundPromptTokens = 0;
    let roundCompletionTokens = 0;
    // R3 F-06: whether THIS round carried provider usage at all.
    let roundReported = false;
    let turnAbort!: ReturnType<typeof makeTurnAbortSignal>;
    let cancelledDuringStream = false;

    for (let networkAttempt = 0; ; networkAttempt++) {
      // H4: the round stream shares one abort signal — 120 s wall timeout,
      // and Stop aborts the in-flight stream immediately.
      turnAbort = makeTurnAbortSignal(execCtx.sessionId, 120_000, execCtx.jobId, execCtx.turnId);
      // H4: every round passes an explicit per-request config — the SDK
      // httpOptions.timeout (120 s) and abortSignal (Stop) live there.
      // The config replaces the chat config wholesale, so tools must be
      // repeated on non-final rounds or the model would get no tools at all.
      const roundConfig: GenerateContentConfig = {
        systemInstruction,
        maxOutputTokens: AGENT_LOOP_MAX_OUTPUT_TOKENS,
        httpOptions: { timeout: 120_000 },
        abortSignal: turnAbort.signal,
        ...(allowTools && !isFinalRound ? { tools: [{ functionDeclarations: coreToolsForTurn }] } : {}),
        // M3 (R1): high planning effort runs the model in high-thinking
        // mode; any other effort leaves thinking unset (the default).
        ...(reasoningEffort === 'high' ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } } : {}),
      };
      try {
        const currentResult = await chat.sendMessageStream({ message: nextPayload, config: roundConfig });
        if (!roundCounted && checkpoint) { checkpoint.roundsCompleted++; roundCounted = true; }

        // H4: manual async-iterator pull (not for await) so each chunk races a
        // 60 s stall timer and Stop aborts the in-flight stream at once via
        // turnAbort.signal — a stalled provider used to hang the turn forever.
        const streamIter = currentResult[Symbol.asyncIterator]();
        for (;;) {
          let iterResult: Awaited<ReturnType<typeof streamIter.next>>;
          let rejectStall: ((err: Error) => void) | undefined;
          const stall = new Promise<never>((_, reject) => {
            rejectStall = reject;
          });
          const stallTimer = setTimeout(() => {
            rejectStall?.(new Error('Gemini stream stalled — no chunk for 60s'));
          }, 60_000);
          stallTimer.unref();
          try {
            iterResult = await Promise.race([streamIter.next(), stall]);
          } catch (chunkErr: unknown) {
            if (isTurnCancelledFor(execCtx)) {
              cancelledDuringStream = true;
              break;
            }
            // L1 (audit slice 20): release the abandoned SDK iterator
            // before the outer catch retries in place — otherwise the
            // first stream stays open while the retry opens a fresh one.
            try { await streamIter.return?.(undefined); } catch { /* already closed */ }
            throw chunkErr;
          } finally {
            clearTimeout(stallTimer);
          }
          if (iterResult.done) break;
          const chunk = iterResult.value;
          // STEP 15 (b) / M5: capture provider-reported usage when the SDK
          // reports it (usageMetadata on the final chunk). Last non-null wins
          // within this round.
          const usageMeta = chunk.usageMetadata;
          if (usageMeta && typeof usageMeta.promptTokenCount === 'number') {
            roundReported = true;
            roundPromptTokens = usageMeta.promptTokenCount;
            roundCompletionTokens = typeof usageMeta.candidatesTokenCount === 'number' ? usageMeta.candidatesTokenCount : 0;
          }
          // RAM S14: count every accumulated piece against the round
          // ceiling BEFORE appending; on breach release the SDK
          // iterator and abort the round with a model-failure error
          // (the partial round's tool calls never execute).
          let ceilingHit = false;
          if (chunk.candidates?.[0]?.content?.parts) {
            for (const part of chunk.candidates[0].content.parts as Array<{ text?: string; thought?: boolean }>) {
              if (part.thought && part.text) {
                if (!roundBudget.add(part.text)) { ceilingHit = true; break; }
                roundReasoning += part.text;
              }
            }
          }
          if (!ceilingHit && chunk.text) {
            if (!roundBudget.add(chunk.text)) {
              ceilingHit = true;
            } else {
              roundText += chunk.text;
              if (previewCoalescer.shouldEmit(roundText.length)) {
                const previewText = (committedText ? committedText + '\n\n' : '') + getSafeStreamableText(roundText);
                if (previewText.trim()) {
                  sendEvent({ type: 'text', text: previewText });
                }
              }
            }
          }
          if (!ceilingHit && chunk.functionCalls && chunk.functionCalls.length > 0) {
            if (!roundBudget.add(JSON.stringify(chunk.functionCalls))) {
              ceilingHit = true;
            } else {
              functionCalls.push(...chunk.functionCalls);
            }
          }
          if (ceilingHit) {
            try { await streamIter.return?.(undefined); } catch { /* already closed */ }
            throw streamCeilingError();
          }
        }
        break;
      } catch (roundErr: unknown) {
        turnAbort.dispose();
        if (isTurnCancelledFor(execCtx)) {
          cancelledDuringStream = true;
          break;
        }
        const netMsg = errMsgText(roundErr, '');
        const canRetryInPlace =
          networkAttempt === 0 &&
          roundText === '' &&
          roundReasoning === '' &&
          functionCalls.length === 0 &&
          isNetworkErrorMessage(netMsg);
        if (!canRetryInPlace) {
          throw roundErr;
        }
        sendEvent({
          type: 'action',
          action: '🌐 নেটওয়ার্ক বিঘ্ন ঘটেছে — ২ সেকেন্ড পর একই রাউন্ড আবার চেষ্টা করা হচ্ছে...',
        });
        await new Promise((r) => setTimeout(r, 2000));
        if (isTurnCancelledFor(execCtx)) {
          cancelledDuringStream = true;
          break;
        }
        roundText = '';
        roundReasoning = '';
        roundBudget = createRoundStreamBudget();
        previewCoalescer = createStreamPreviewCoalescer();
        functionCalls.length = 0;
        roundPromptTokens = 0;
        roundCompletionTokens = 0;
        roundReported = false;
      }
    }

    if (cancelledDuringStream) {
      turnAbort.dispose();
      break;
    }

    // M5: fold this round's usage into the turn totals — completion tokens
    // SUM across rounds, prompt tokens take the MAX.
    // R3 F-06: a silent round (no usageMetadata) is estimated, not
    // dropped — prompt from the history sent this round + the tool
    // schemas when tools were offered, completion from the round's
    // text + function calls (mirrors the OpenAI loop's estimate path).
    geminiRoundsRun++;
    noteKeyRoundDelivered(trackedKey); // R2-P2-S05-M2
    if (roundReported) {
      geminiReportedRounds++;
      geminiPromptTokens = Math.max(geminiPromptTokens, roundPromptTokens);
      geminiCompletionTokens += roundCompletionTokens;
    } else {
      geminiEstimatedRounds++;
      geminiEstimatedPromptTokens +=
        estimateTokens(JSON.stringify(history).slice(-20000)) +
        (allowTools && !isFinalRound ? toolsSchemaTokensEstimate(JSON.stringify(coreToolsForTurn).length) : 0);
      geminiEstimatedCompletionTokens += estimateTokens(roundText) + estimateTokens(JSON.stringify(functionCalls));
    }
    // Repair token budget (2026-12-05): the fold runs BEFORE this round's
    // tool calls execute, so repairBriefOutstanding is still the
    // round-start value — true exactly when this round was prompted by a
    // repair brief (same snapshot rule as the OpenAI loop's
    // roundIsRepairRound). The numbers are the same completion numbers
    // recorded into the usage ledger below.
    const roundRepairCompletionTokens = roundReported
      ? roundCompletionTokens
      : estimateTokens(roundText) + estimateTokens(JSON.stringify(functionCalls));
    if (repairBriefOutstanding || repairMeteringActive) {
      repairOutputTokens += roundRepairCompletionTokens;
      if (++repairMeteringRounds >= 3) repairMeteringActive = false;
    }
    // H4: the stream phase is over — release the abort timers. A Stop
    // pressed mid-stream ends the turn here, before any tool call from
    // the half-read round is executed.
    turnAbort.dispose();
    if (isTurnCancelledFor(execCtx)) break;

    const { calls: textParsedCalls, cleanedText: cleanRoundText } = extractAndStripTextToolCalls(roundText);
    if (cleanRoundText) {
      committedText = committedText ? `${committedText}\n\n${cleanRoundText}` : cleanRoundText;
    }
    sendEvent({ type: 'text', text: committedText });
    syncCheckpoint(); // STEP 15 (a): text produced so far persists

    const hasGeminiTools = functionCalls.length > 0 || textParsedCalls.length > 0;
    const modelThoughtText = (roundReasoning || (hasGeminiTools ? cleanRoundText : '')).trim();
    if (modelThoughtText) {
      emitActionStep(
        sendEvent,
        'thought',
        'Model thinking & plan',
        modelThoughtText.length > 180 ? `${modelThoughtText.slice(0, 180)}…` : modelThoughtText,
        {
          output: roundReasoning
            ? `### Thinking Process\n${roundReasoning}${cleanRoundText ? `\n\n### Planned Actions\n${cleanRoundText}` : ''}`
            : cleanRoundText,
          status: 'done',
        }
      );
    }

    // R2 F-02: the OpenAI loop's verifyFinalToolRound, mirrored for
    // Gemini — a tool-call round `continue`s before the verify hook,
    // so a last-round write was never verified in-loop. Returns the
    // repair brief to send with the tool results (or null when no
    // repair is due); the caller appends it so the tool results are
    // never lost — nextPayload IS the results in this loop.
    // R1 H1: the verify-gated escalation decision for the Gemini loop.
    // The chat is created once per key attempt with a fixed model, so the
    // switch itself needs a loop restructure and stays parked: the
    // escalation is decided, logged and named in the final note, and the
    // repair runs on the cheap model (see verifyEscalation.ts).
    const applyVerifyEscalation = (): 'escalated' | 'parked' | 'none' => {
      verifyFailures++;
      const decision = escalationDecision(verifyFailures);
      console.log(escalationLogLine(systemOptions.sessionId, verifyFailures, decision));
      if (decision.step !== 'escalate-openrouter') return 'none';
      const failWord = verifyFailures === 2 ? 'twice' : `${String(verifyFailures)} times`;
      const freeModel = firstCheapOpenRouterFreeModel();
      if (!freeModel) {
        verifyEscalationParked = `verify failed ${failWord} — escalated repair was decided, but no verified OpenRouter free model is known yet (cold boot), so the repair ran on the cheap model`;
        return 'parked';
      }
      verifyEscalationParked = `verify failed ${failWord} — escalated repair was decided for OpenRouter ${freeModel}, but the Gemini loop cannot switch models mid-turn, so the repair ran on the cheap model`;
      return 'parked';
    };

    const verifyFinalToolRound = async (): Promise<string | null> => {
      if (round !== maxRounds - 1 || !didMutateFiles || verificationDone || repairRounds >= MAX_REPAIR_ROUNDS) return null;
      const previewTarget = systemOptions.sessionId
        ? `/projects/${projectDirStem(systemOptions.sessionId)}/index.html`
        : '/projects/index.html';
      const verification = await verifyBuiltSite(previewTarget, sendEvent, execCtx);
      repairMeteringActive = false; // A19-M4: metering ends at the verify verdict
      if (verification.ok) {
        verificationDone = true;
        verifyFailures = 0; // A19-H2: consecutive-failure count resets on a pass
        noteVisualQaSkipped(verification);
        noteBuildTestSkipped(verification);
        noteGatesSkipped(verification);
        // VER-M5: learning from mistakes — a repair round fixed a real
        // failure (mirror of the OpenAI loop's verifyFinalToolRound).
        if (lastFailureForLesson && repairRounds > 0) {
          recordLesson(lastFailureForLesson, 'Fixed in a verify-then-fix repair round — the repaired files now pass the live-preview check.', rawUserPrompt, ownerKeyForPairing(execCtx.pairingId ?? null)).catch(() => {});
          lastFailureForLesson = '';
        }
        return null;
      }
      lastVerificationBrief = verification.brief;
      lastFailureForLesson = verification.brief;
      verificationFailedThisTurn = true;
      // Repair budget gate (2026-12-05): see the OpenAI loop's
      // verifyFinalToolRound. On a hit: return null (no repair brief) —
      // the loop stops at the next round boundary (repairCapStop) and
      // the final check reports honestly.
      const budgetCheck = checkRepairBudget(verification.deterministicFailure ?? true, verifyFailures + 1);
      if (!budgetCheck.allowed) {
        noteRepairCap(budgetCheck, verification.brief);
        return null;
      }
      // R1 H1: the verify-gated escalation decision (counted on
      // verifyFailures, not on the shared repair budget).
      const escalated = applyVerifyEscalation() === 'escalated';
      repairRounds++;
      grantRoundExtension(); // R2 F-02: one tool round for the repair + the summary round
      repairBriefOutstanding = true; repairMeteringActive = true; repairMeteringRounds = 0; // R1 M5 + A19-M4: brief outstanding until a tool executes; metering until the next verify/reviewer verdict
      sendEvent({ type: 'action', action: `🔧 Verification failed — repair round ${String(repairRounds)}...` });
      return verifyRepairPrompt(verification.brief, repairRounds, MAX_REPAIR_ROUNDS, escalated, verifyFailures);
    };

    if (functionCalls.length > 0) {
      calledAnyTool = true;
      // H35 (round-2): the old pre-scan marked planCompleted for the whole
      // batch when ANY call was a plan tool, and Promise.all ran the batch
      // concurrently — a write listed BEFORE the plan tool in the same
      // batch slipped through unplanned. The batch now runs sequentially
      // in order, and a plan step counts only on a successful, non-empty
      // result (isRealPlanResult).
      const validResponses: Part[] = [];
      if (functionCalls.length > MAX_TOOL_CALLS_PER_BATCH) {
        for (const excess of functionCalls.splice(MAX_TOOL_CALLS_PER_BATCH)) {
          if (!excess.name) continue;
          const excessFr = new FunctionResponse();
          excessFr.name = excess.name;
          excessFr.response = { output: JSON.stringify({ error: `Tool batch cap (${String(MAX_TOOL_CALLS_PER_BATCH)}) exceeded — call not executed.` }) };
          validResponses.push({ functionResponse: excessFr });
        }
      }
      // R1 M1: identical calls twice in one batch execute once — a
      // duplicate is answered with the first call's result (Qwen's
      // duplicate rule), never re-executed. (Nameless calls are skipped
      // by the loop below, so only named calls enter the dedupe.)
      const namedCalls = functionCalls.filter((c) => Boolean(c.name));
      const geminiDupes = dedupeToolCalls(namedCalls, (c) => toolCallFingerprint({ name: c.name ?? '', args: isRecord(c.args) ? c.args : {} }));
      const geminiDupeOf = new Map<object, object>(geminiDupes.duplicates.map((d) => [d.call as object, d.first as object]));
      const geminiResults = new Map<object, string>();
      // R2 N3: batch index of each call + files mutated earlier in this
      // batch (see the OpenAI loop's native-calls branch).
      const geminiCallIndex = new Map<object, number>(functionCalls.map((c, i) => [c as object, i]));
      const geminiMutatedAt = new Map<string, number>();
      // Parallel read-only prefetch for consecutive safe read calls before any barrier (mutating/plan/browser tool)
      const geminiPrefetched = new Map<number, Record<string, unknown>>();
      // R2-P2-S01-M1: prefetch ONLY the leading safe-read run — reads
      // after a barrier must execute after it, in batch order.
      {
        const prefetchLimit = parallelPrefetchRunLength(functionCalls.map((c) => c.name));
        let scanIdx = 0;
        while (scanIdx < prefetchLimit) {
          const runIndices: number[] = [];
          while (scanIdx < prefetchLimit && functionCalls[scanIdx].name && PARALLEL_SAFE_READ_TOOLS.has(functionCalls[scanIdx].name!)) {
            const c = functionCalls[scanIdx];
            const argsObj = isRecord(c.args) ? c.args : {};
            if (!geminiDupeOf.has(c as object) && !turnReadCache.get(c.name!, argsObj)) {
              runIndices.push(scanIdx);
            }
            scanIdx++;
          }
          if (runIndices.length >= 2 && !isTurnCancelledFor(execCtx)) {
            const settled = await Promise.all(
              runIndices.map(async (idx) => {
                const c = functionCalls[idx];
                const argsObj = isRecord(c.args) ? c.args : {};
                return { idx, result: await executeToolWithLiveEvents(c.name!, argsObj, sendEvent, execCtx) };
              })
            );
            for (const item of settled) geminiPrefetched.set(item.idx, item.result);
          }
          scanIdx++;
        }
      }
      for (let geminiCallIdx = 0; geminiCallIdx < functionCalls.length; geminiCallIdx++) {
        const call = functionCalls[geminiCallIdx];
        // A20-M20: Stop ends the batch — a later call in the same batch
        // must not run after the user stopped the turn.
        if (isTurnCancelledFor(execCtx)) {
          for (let rest = geminiCallIdx; rest < functionCalls.length; rest++) {
            const restCall = functionCalls[rest];
            if (!restCall.name) continue;
            const cancelFr = new FunctionResponse();
            cancelFr.name = restCall.name;
            cancelFr.response = { output: JSON.stringify({ error: 'Turn stopped — tool call not executed.', cancelled: true }) };
            validResponses.push({ functionResponse: cancelFr });
          }
          break;
        }
        if (!call.name) continue;
        // A duplicate of an earlier call in this batch: answer it with
        // the first call's result instead of executing it again — unless
        // it is a read of a file mutated after that first call (R2 N3).
        const dupeFirst = geminiDupeOf.get(call);
        if (dupeFirst && !duplicateReadIsStale(geminiCallIndex.get(dupeFirst) ?? 0, readTargetForToolCall(call.name, call.args, systemOptions.sessionId), geminiMutatedAt)) {
          const dupFr = new FunctionResponse();
          dupFr.name = call.name;
          dupFr.response = { output: geminiResults.get(dupeFirst) ?? JSON.stringify({ error: 'duplicate tool call — answered from the first call' }) };
          validResponses.push({ functionResponse: dupFr });
          continue;
        }
        // PLAN-FIRST guard: refuse the first code write until a plan step ran
        // (R1 F-05: and, for front-end builds, until frontend-design was read).
        const planBlock = planBlockReason();
        if (planBlock && FILE_WRITE_TOOL_NAMES.has(call.name)) {
          sendEvent({ type: 'action', action: '⛔ Plan-first: write blocked until omo_coordinate / read_skill runs.' });
          const blockedFr = new FunctionResponse();
          blockedFr.name = call.name;
          const blockedOutput = JSON.stringify({ error: planBlock });
          blockedFr.response = { output: blockedOutput };
          geminiResults.set(call, blockedOutput);
          validResponses.push({ functionResponse: blockedFr });
          continue;
        }
        const callArgs = isRecord(call.args) ? call.args : {};
        const cachedResult = geminiPrefetched.has(geminiCallIdx) ? null : turnReadCache.get(call.name, callArgs);
        const toolResult = cachedResult ?? geminiPrefetched.get(geminiCallIdx) ?? await executeToolWithLiveEvents(call.name, callArgs, sendEvent, execCtx);
        // A20 H6: tool-failure escalation guard (mirrors noteToolCall).
        noteGeminiToolCall(call.name, callArgs, toolResult);
        // A20-H8: analyze-phase death watch (see noteGeminiToolFailure).
        noteGeminiToolFailure(call.name, toolResult, callArgs);
        // H35: a plan step counts only on a successful, non-empty result.
        // R1 F-05: also records which skill was read (frontend-design gate).
        if (!cachedResult && notePlanTool(call.name, callArgs, toolResult)) {
          planCompleted = true;
          if (geminiTeamEnabled && !geminiTeamPlannerDone) {
            geminiTeamPlannerDone = true;
            sendEvent({ type: 'agent_status', agent: 'planner', status: 'done' });
            sendEvent({ type: 'agent_status', agent: 'coder', status: 'working' });
          }
        }
        // R4 M-1 + L-2: mutation is decided by toolCallMutation — file
        // tools count only on success (R3 F-01), shell commands on real
        // filesystem changes regardless of exit code, and deletes/moves
        // join mutatedFiles via their arg spellings.
        const callMutation = toolCallMutation(call.name, toolResult, callArgs);
        if (callMutation.mutated) {
          didMutateFiles = true;
          verificationDone = false;
          reviewed = false;
          // R1 F-03: only successful writes grow the diff — the reviewer
          // gate's "large diff" signal (mirrors the OpenAI loop's noteToolCall).
          mutatedChars += writtenCharsForToolCall(call.name, callArgs);
          // ORC-M2: a shell command that changed files grows the diff too
          // (mirror of the OpenAI loop's A20-L30) — writtenCharsForToolCall
          // returns 0 for run_command, so a build written entirely via the
          // shell never tripped the reviewer's large-diff chars leg.
          if (call.name === 'run_command' || call.name === 'bash') {
            mutatedChars += shellWrittenChars(call.name, toolResult, execCtx.sessionId);
          }
          // R2 F-04: only WRITES join mutatedFiles. The old unconditional
          // add counted every read-only call (view_file/fileRead carry
          // filePath/AbsolutePath and return cleanPath), inflating the
          // reviewer's LARGE_DIFF_FILES gate and the checkpoint/handoff
          // "files written" lists with files merely read.
          for (const f of callMutation.files) mutatedFiles.add(f);
        }
        // R2 N3: record this call's mutations for later duplicates.
        recordBatchMutations(geminiMutatedAt, call.name, toolResult, callArgs, geminiCallIdx, systemOptions.sessionId);
        turnReadCache.noteMutation(call.name, toolResult, callArgs);
        if (!cachedResult) turnReadCache.set(call.name, callArgs, toolResult);
        // Parallel build: files the background coders wrote (attached to
        // the omo_coordinate result as modifiedFiles) count as mutations
        // for the checkpoint, so verify / reviewer see the merged result.
        const pbFiles = toolResult.modifiedFiles;
        // R3 F-01: a failed parallel build wrote nothing — its claimed
        // files must not mark the turn mutated.
        if (!toolResult.error && toolResult.success !== false && Array.isArray(pbFiles) && pbFiles.length) {
          didMutateFiles = true;
          verificationDone = false;
          reviewed = false;
          for (const f of pbFiles) {
            if (typeof f === 'string') mutatedFiles.add(f);
          }
        }
        const okFr = new FunctionResponse();
        okFr.name = call.name;
        const okOutput = truncateToolOutput(toolResult, call.name);
        okFr.response = { output: okOutput };
        geminiResults.set(call, okOutput);
        validResponses.push({ functionResponse: okFr });
      }
      elideGeminiChatHistory(chat);
      if (validResponses.length === 0) break;
      // R2 F-02: a repair brief rides WITH the tool results (a text
      // part after the functionResponse parts) — overwriting nextPayload
      // would drop results the model still needs.
      const repairBrief = await verifyFinalToolRound();
      // A20-M21: a final-round tool call must not execute blind — the
      // loop exits right after, so its result is never seen by a model
      // round. Extend the budget (one tool round + the summary round,
      // R2 F-02) — AFTER the verify hook, and only when the hook did
      // not already extend it. Extending before the hook moves the
      // final-round boundary, so the in-loop verification is skipped
      // and the repair count shifts by one (R2 F-02 spent-budget).
      // ORC-M1: capped at MAX_FINAL_ROUND_EXTENSIONS (1) per turn — the
      // old unconditional extension fired on ANY final-round tool batch
      // and repeated, so a turn whose final rounds kept passing verify
      // extended forever instead of ending. (The "extend only when the
      // verify hook dispatched a repair" clause cannot apply here:
      // verifyFinalToolRound ALREADY extends on dispatch, which makes
      // `round === maxRounds - 1` false — this site can only fire when
      // NO repair was dispatched. Gating it on dispatch would make it
      // dead code and reintroduce blind final-round tool execution.)
      if (round === maxRounds - 1 && finalRoundExtensions < MAX_FINAL_ROUND_EXTENSIONS) {
        grantRoundExtension();
        finalRoundExtensions += 1;
      }
      nextPayload = repairBrief ? [...validResponses, { text: repairBrief }] : validResponses;
      geminiHasProgress = true;
      if (checkpoint) checkpoint.geminiLastToolResults = JSON.stringify(validResponses).slice(0, 1000);
      syncCheckpoint(); // STEP 15 (a): progress persists for the next key
      // R1 C1 (H6): a parked escalation throws now — the batch is fully
      // recorded, so the outer key loop can rotate to an OpenRouter key
      // with the parked model.
      throwPendingGeminiEscalation();
      // R1 M1: stuck-loop stop (see the OpenAI loop).
      if (loopTracker.noteBatch(batchFingerprint(namedCalls.map((c) => ({ name: c.name ?? '', args: isRecord(c.args) ? c.args : {} }))))) {
        committedText += `\n\n${loopDetectedNote(loopTracker.lastBatchToolNames(), LOOP_DETECTION_REPEATS + 2)}`;
        sendEvent({ type: 'action', action: `⚠️ Stopped: the model repeated the same tool calls ${String(LOOP_DETECTION_REPEATS + 2)} rounds in a row.` });
        break;
      }
      continue;
    }

    if (textParsedCalls.length > 0) {
      calledAnyTool = true;
      const results: Array<{ tool: string; result: unknown }> = [];
      if (textParsedCalls.length > MAX_TOOL_CALLS_PER_BATCH) {
        for (const excess of textParsedCalls.splice(MAX_TOOL_CALLS_PER_BATCH)) {
          results.push({ tool: excess.name, result: { error: `Tool batch cap (${String(MAX_TOOL_CALLS_PER_BATCH)}) exceeded — call not executed.` } });
        }
      }
      // R1 M1: identical calls twice in one batch execute once — a
      // duplicate is answered with the first call's result (see the
      // functionCalls branch above).
      const geminiTextDupes = dedupeToolCalls(textParsedCalls, (tc) => toolCallFingerprint({ name: tc.name, args: tc.args }));
      const geminiTextDupeOf = new Map<object, object>(geminiTextDupes.duplicates.map((d) => [d.call as object, d.first as object]));
      const geminiTextResults = new Map<object, unknown>();
      // R2 N3: batch index of each call + files mutated earlier in this
      // batch (see the functionCalls branch above).
      const geminiTextCallIndex = new Map<object, number>(textParsedCalls.map((c, i) => [c as object, i]));
      const geminiTextMutatedAt = new Map<string, number>();
      const geminiTextPrefetched = new Map<number, Record<string, unknown>>();
      // R2-P2-S01-M1: prefetch ONLY the leading safe-read run — reads
      // after a barrier must execute after it, in batch order.
      {
        const prefetchLimit = parallelPrefetchRunLength(textParsedCalls.map((c) => c.name));
        let scanIdx = 0;
        while (scanIdx < prefetchLimit) {
          const runIndices: number[] = [];
          while (scanIdx < prefetchLimit && PARALLEL_SAFE_READ_TOOLS.has(textParsedCalls[scanIdx].name)) {
            const call = textParsedCalls[scanIdx];
            if (!geminiTextDupeOf.has(call as object) && !turnReadCache.get(call.name, call.args)) {
              runIndices.push(scanIdx);
            }
            scanIdx++;
          }
          if (runIndices.length >= 2 && !isTurnCancelledFor(execCtx)) {
            const settled = await Promise.all(
              runIndices.map(async (idx) => {
                const call = textParsedCalls[idx];
                return { idx, result: await executeToolWithLiveEvents(call.name, call.args, sendEvent, execCtx) };
              })
            );
            for (const item of settled) geminiTextPrefetched.set(item.idx, item.result);
          }
          scanIdx++;
        }
      }
      for (let geminiTextCallIdx = 0; geminiTextCallIdx < textParsedCalls.length; geminiTextCallIdx++) {
        const tc = textParsedCalls[geminiTextCallIdx];
        // A20-M20: Stop ends the batch (see the functionCalls branch).
        if (isTurnCancelledFor(execCtx)) {
          for (let rest = geminiTextCallIdx; rest < textParsedCalls.length; rest++) {
            results.push({ tool: textParsedCalls[rest].name, result: { error: 'Turn stopped — tool call not executed.', cancelled: true } });
          }
          break;
        }
        // A duplicate of an earlier call in this batch: answer it with
        // the first call's result instead of executing it again — unless
        // it is a read of a file mutated after that first call (R2 N3).
        const dupeFirst = geminiTextDupeOf.get(tc);
        if (dupeFirst && !duplicateReadIsStale(geminiTextCallIndex.get(dupeFirst) ?? 0, readTargetForToolCall(tc.name, tc.args, systemOptions.sessionId), geminiTextMutatedAt)) {
          results.push({ tool: tc.name, result: geminiTextResults.get(dupeFirst) ?? { error: 'duplicate tool call — answered from the first call' } });
          continue;
        }
        // H3: plan-first (mirror streamOpenAICompatible) — refuse the
        // write and report the refusal instead of executing it.
        // R1 F-05: the refusal names the missing step (plan and/or frontend-design).
        const planBlock = planBlockReason();
        if (planBlock && FILE_WRITE_TOOL_NAMES.has(tc.name)) {
          const blocked = { error: planBlock };
          geminiTextResults.set(tc, blocked);
          results.push({ tool: tc.name, result: blocked });
          sendEvent({ type: 'action', action: '⛔ Plan-first: write blocked until omo_coordinate / read_skill runs.' });
          continue;
        }
        const cachedResult = geminiTextPrefetched.has(geminiTextCallIdx) ? null : turnReadCache.get(tc.name, tc.args);
        const toolResult = cachedResult ?? geminiTextPrefetched.get(geminiTextCallIdx) ?? await executeToolWithLiveEvents(tc.name, tc.args, sendEvent, execCtx);
        // A20 H6: tool-failure escalation guard (mirrors noteToolCall).
        noteGeminiToolCall(tc.name, tc.args, toolResult);
        // A20-H8: analyze-phase death watch (see noteGeminiToolFailure).
        noteGeminiToolFailure(tc.name, toolResult, tc.args);
        // H35: a plan step counts only on a successful, non-empty result.
        // R1 F-05: also records which skill was read (frontend-design gate).
        if (!cachedResult && notePlanTool(tc.name, tc.args, toolResult)) {
          planCompleted = true;
          if (geminiTeamEnabled && !geminiTeamPlannerDone) {
            geminiTeamPlannerDone = true;
            sendEvent({ type: 'agent_status', agent: 'planner', status: 'done' });
            sendEvent({ type: 'agent_status', agent: 'coder', status: 'working' });
          }
        }
        // R4 M-1 + L-2: mutation is decided by toolCallMutation
        // (see the functionCalls branch above).
        const tcMutation = toolCallMutation(tc.name, toolResult, tc.args);
        if (tcMutation.mutated) {
          didMutateFiles = true;
          verificationDone = false;
          reviewed = false;
          // R1 F-03: only successful writes grow the diff (see the
          // functionCalls branch above).
          mutatedChars += writtenCharsForToolCall(tc.name, tc.args);
          // ORC-M2: a shell command that changed files grows the diff too
          // (mirror of the OpenAI loop's A20-L30 — see the functionCalls
          // branch above).
          if (tc.name === 'run_command' || tc.name === 'bash') {
            mutatedChars += shellWrittenChars(tc.name, toolResult, execCtx.sessionId);
          }
          // R2 F-04: only WRITES join mutatedFiles (see the
          // functionCalls branch above) — read-only calls must not
          // inflate the reviewer large-diff gate.
          for (const f of tcMutation.files) mutatedFiles.add(f);
        }
        // R2 N3: record this call's mutations for later duplicates.
        recordBatchMutations(geminiTextMutatedAt, tc.name, toolResult, tc.args, geminiTextCallIdx, systemOptions.sessionId);
        turnReadCache.noteMutation(tc.name, toolResult, tc.args);
        if (!cachedResult) turnReadCache.set(tc.name, tc.args, toolResult);
        // Parallel build: see the functionCalls branch above.
        const pbFiles = toolResult.modifiedFiles;
        // R3 F-01: a failed parallel build wrote nothing — its claimed
        // files must not mark the turn mutated.
        if (!toolResult.error && toolResult.success !== false && Array.isArray(pbFiles) && pbFiles.length) {
          didMutateFiles = true;
          verificationDone = false;
          reviewed = false;
          for (const f of pbFiles) {
            if (typeof f === 'string') mutatedFiles.add(f);
          }
        }
        const resultText = truncateToolOutput(toolResult, tc.name);
        geminiTextResults.set(tc, resultText);
        results.push({ tool: tc.name, result: resultText });
      }
      const repairBrief = await verifyFinalToolRound(); // R2 F-02: last-round writes are verified here, not only post-loop
      // A20-M21: a final-round tool call must not execute blind — the
      // loop exits right after, so its result is never seen by a model
      // round. Extend the budget (one tool round + the summary round,
      // R2 F-02) — AFTER the verify hook, and only when the hook did
      // not already extend it. Extending before the hook moves the
      // final-round boundary, so the in-loop verification is skipped
      // and the repair count shifts by one (R2 F-02 spent-budget).
      // ORC-M1: capped at MAX_FINAL_ROUND_EXTENSIONS (1) per turn — the
      // old unconditional extension fired on ANY final-round tool batch
      // and repeated, so a turn whose final rounds kept passing verify
      // extended forever instead of ending. (The "extend only when the
      // verify hook dispatched a repair" clause cannot apply here:
      // verifyFinalToolRound ALREADY extends on dispatch, which makes
      // `round === maxRounds - 1` false — this site can only fire when
      // NO repair was dispatched. Gating it on dispatch would make it
      // dead code and reintroduce blind final-round tool execution.)
      if (round === maxRounds - 1 && finalRoundExtensions < MAX_FINAL_ROUND_EXTENSIONS) {
        grantRoundExtension();
        finalRoundExtensions += 1;
      }
      nextPayload = browserWorkMode
        ? `[TOOL EXECUTION RESULTS]:\n${JSON.stringify(results)}\n\nContinue immediately in the live browser using the browser_* tools (browser_click / browser_type / browser_press_key). Do NOT write any files and do NOT call omo_coordinate.`
        : `[TOOL EXECUTION RESULTS]:\n${JSON.stringify(results)}\n\nContinue immediately using real function calls (write_to_file / replace_file_content) to write all requested code into workspace files. Do NOT output tool_calls JSON in chat.${repairBrief ? `\n\n${repairBrief}` : ''}`;
      geminiHasProgress = true;
      if (checkpoint) checkpoint.geminiLastToolResults = JSON.stringify(results).slice(0, 1000);
      syncCheckpoint(); // STEP 15 (a): progress persists for the next key
      // R1 C1 (H6): a parked escalation throws now (see the functionCalls
      // branch above).
      throwPendingGeminiEscalation();
      // R1 M1: stuck-loop stop (see the functionCalls branch above).
      if (loopTracker.noteBatch(batchFingerprint(textParsedCalls.map((tc) => ({ name: tc.name, args: tc.args }))))) {
        committedText += `\n\n${loopDetectedNote(loopTracker.lastBatchToolNames(), LOOP_DETECTION_REPEATS + 2)}`;
        sendEvent({ type: 'action', action: `⚠️ Stopped: the model repeated the same tool calls ${String(LOOP_DETECTION_REPEATS + 2)} rounds in a row.` });
        break;
      }
      continue;
    }

    // R2-P2-S01-L1: text round — reset the loop streak (see OpenAI loop).
    loopTracker.noteBatch('');
    const remainingPlanTasks =
      !browserWorkMode && didMutateFiles && systemOptions.sessionId
        ? await syncPlanTasksProgress(systemOptions.sessionId, mutatedFiles)
        : [];
    const needsRemainingPlanTasks =
      !browserWorkMode &&
      requiresImplementation &&
      didMutateFiles &&
      !verificationDone &&
      remainingPlanTasks.length > 0 &&
      continuationNudges === 0 &&
      round < maxRounds - 2;

    // Browser-work turns never write files, so the file-write nudge must
    // not fire — a stalled browser turn is nudged back to the browser.
    const shouldNudge =
      needsRemainingPlanTasks ||
      (continuationNudges < 2 &&
        (browserWorkMode
          ? looksLikeUnfinishedNarration(roundText)
          : ((requiresImplementation && !didMutateFiles && (calledAnyTool || looksLikeUnfinishedNarration(roundText))) ||
            looksLikeUnfinishedNarration(roundText))));

    // R2 F-02: a nudge on the FINAL round is pointless — the loop exits
    // right after it, so the pushed nudge is never answered and the
    // verify hook below never runs. On the final round fall through
    // to the verify hook instead (mirrors the OpenAI loop).
    if (shouldNudge && round < maxRounds - 1) {
      continuationNudges++;
      nextPayload = needsRemainingPlanTasks
        ? `Some planned files in tasks.md are still missing (${remainingPlanTasks.slice(0, 6).join(', ')}). Write those remaining files NOW with write_to_file / replace_file_content, or update your entry files before verifying with compile_applet / lint_applet.`
        : browserWorkMode
          ? `Do NOT stop or narrate next steps. Continue working in the live browser — use browser_click / browser_type / browser_press_key to do the next step there (or browse_vision to read the page). Do NOT write any files and do NOT call omo_coordinate.`
          : `Do NOT stop or narrate next steps. Call write_to_file or replace_file_content NOW to write/update the actual files with all requested features, then verify with compile_applet and lint_applet. Never write code or tool_calls JSON in chat.`;
      continue;
    }

    // H3: VERIFY-THEN-FIX + REVIEWER PASS (deterministic, server-side —
    // mirrors streamOpenAICompatible): never present a broken build as
    // done. Verification runs first, then the conditional STEP-8 reviewer
    // (first build / large diff / failed-and-fixed); findings go back to
    // the model for a repair round (max MAX_REPAIR_ROUNDS in total).
    // R1 F-03: the Gemini loop is the primary provider path and had NO
    // reviewer pass at all — the reviewer gate existed only in the
    // OpenAI loop, so the majority of build turns were never reviewed.
    if (didMutateFiles && repairRounds < MAX_REPAIR_ROUNDS) {
      // R1 M5: the previous repair brief is still outstanding — the model
      // answered it with text and no tool calls, so the files are
      // unchanged. Re-verifying them here would burn another repair round
      // with zero repair attempted; break to the final check after the
      // loop, which verifies once and reports the true repair count.
      if (repairBriefOutstanding) break;
      const previewTarget = systemOptions.sessionId
        ? `/projects/${projectDirStem(systemOptions.sessionId)}/index.html`
        : '/projects/index.html';
      if (!verificationDone) {
        const verification = await verifyBuiltSite(previewTarget, sendEvent, execCtx);
        repairMeteringActive = false; // A19-M4: metering ends at the verify verdict
        if (!verification.ok) {
          lastVerificationBrief = verification.brief;
          lastFailureForLesson = verification.brief;
          // STEP 8 (P1): condition (a) for the reviewer gate — a real
          // defect slipped through once this turn; the repair deserves a
          // second pair of eyes even if the diff is small.
          verificationFailedThisTurn = true;
          // Repair budget gate (2026-12-05): see the OpenAI loop's
          // post-loop hook. On a hit: break to the final check.
          const budgetCheck = checkRepairBudget(verification.deterministicFailure ?? true, verifyFailures + 1);
          if (!budgetCheck.allowed) {
            noteRepairCap(budgetCheck, verification.brief);
            break;
          }
          // R1 H1: the verify-gated escalation decision (counted on
          // verifyFailures, not on the shared repair budget).
          const escalated = applyVerifyEscalation() === 'escalated';
          repairRounds++;
          // R1 F-10: a repair queued on the final round gets a round to
          // run in (see the OpenAI loop).
          // R2 F-02: +2, not +1 — the round after a final-round repair
          // is the new final round and offers NO tools, so +1 handed
          // the model a repair prompt it could not act on.
          if (round === maxRounds - 1) grantRoundExtension();
          repairBriefOutstanding = true; repairMeteringActive = true; repairMeteringRounds = 0; // R1 M5 + A19-M4: brief outstanding until a tool executes; metering until the next verify/reviewer verdict
          nextPayload = verifyRepairPrompt(verification.brief, repairRounds, MAX_REPAIR_ROUNDS, escalated, verifyFailures);
          sendEvent({ type: 'action', action: `🔧 Verification failed — repair round ${String(repairRounds)}...` });
          continue;
        }
        verificationDone = true;
        verifyFailures = 0; // A19-H2: consecutive-failure count resets on a pass
        noteVisualQaSkipped(verification);
        noteBuildTestSkipped(verification);
        noteGatesSkipped(verification);
        // VER-M5: learning from mistakes — a repair round fixed a real
        // failure (mirror of the OpenAI loop's in-loop hook).
        if (lastFailureForLesson && repairRounds > 0) {
          recordLesson(lastFailureForLesson, 'Fixed in a verify-then-fix repair round — the repaired files now pass the live-preview check.', rawUserPrompt, ownerKeyForPairing(execCtx.pairingId ?? null)).catch(() => {});
          lastFailureForLesson = '';
        }
      }
      if (!reviewed) {
        reviewed = true;
        // STEP 8 (P1): conditional reviewer — run ONLY when the build
        // warrants it (verification failed-and-was-fixed, large diff, or
        // first build of session). A small clean build skips the 1 call +
        // ~2,000-token brief; the skip is logged so the activity feed
        // shows the decision. `reviewed` stays true for this pass, but a
        // later write resets it (see the write branches above) and the
        // gate re-evaluates with the grown diff / new failure state.
        const gate = shouldRunReviewerPass({
          verificationFailedAndFixed: verificationFailedThisTurn,
          mutatedFileCount: mutatedFiles.size,
          mutatedChars,
          isFirstBuildOfSession: systemOptions.isFirstBuildOfSession ?? false,
        });
        if (!gate.run) {
          sendEvent({ type: 'action', action: `⏭️ Reviewer skipped — small clean build (${String(mutatedChars)} chars in ${String(mutatedFiles.size)} file(s), verification passed first try).` });
        } else {
          const brief = await buildReviewBrief(systemOptions.sessionId, rawUserPrompt);
          // R1 M6: the reviewer stays cheap always — it gets the cheap
          // chain head, never the loop's (possibly escalated) model.
          repairMeteringActive = false; // A19-M4: metering ends at the reviewer verdict
          const review = await runGeminiReviewerPass(client, reviewerCheapModel(targetModel), brief, usageLedger, trackedKey);
          repairOutputTokens += review.completionTokens ?? 0; // C19-L4
          // H50: the reviewer itself being unreachable is not a finding —
          // starting a repair round with an empty findings list would send
          // the model to "fix" nothing. Log the skip and deliver.
          if (review.skipped) {
            sendEvent({ type: 'action', action: `⏭️ Reviewer unavailable (${review.findings}) — delivering without a reviewer pass.` });
          } else if (!review.approved) {
            // VER-M5: a reviewer rejection is a lesson candidate too
            // (mirror of the OpenAI loop) — if the repair fixes it and
            // verify then passes, the lesson is recorded above.
            lastFailureForLesson = `Reviewer: ${review.findings.slice(0, 300)}`;
            // Repair budget gate (2026-12-05): see the OpenAI loop's
            // reviewer pass — a reviewer rejection is not a deterministic
            // build/test failure, so the 3rd round is gated off it. On a
            // hit: no repair is dispatched; fall through to the loop-end
            // break and the final check.
            const budgetCheck = checkRepairBudget(false, verifyFailures);
            if (!budgetCheck.allowed) {
              noteRepairCap(budgetCheck, `Reviewer: ${review.findings.slice(0, 500)}`);
            } else {
              repairRounds++;
              repairBriefOutstanding = true; repairMeteringActive = true; repairMeteringRounds = 0; // R1 M5 + A19-M4: reviewer brief outstanding; metering until the next verdict
              // R3 M3 (reviewer-gate M40): see the OpenAI loop — a
              // reviewer rejection after a passing verify must clear
              // verificationDone, or the final check (gated on
              // !verificationDone) skips and the known defect is
              // delivered unverified when the model answers with text
              // and no writes.
              verificationDone = false;
              // R1 F-10: see the verification-failure extension above
              // (R2 F-02: +2 so the repair round actually offers tools).
              if (round === maxRounds - 1) grantRoundExtension();
              nextPayload = `[REVIEWER PASS — repair round ${String(repairRounds)}/${String(MAX_REPAIR_ROUNDS)}]:\n${review.findings}\nFix every issue above in the workspace files with the file tools, then stop. Do not narrate the fix, just do it. ${REPAIR_CONFIG_GUARDRAIL}`;
              sendEvent({ type: 'action', action: `🔍 Reviewer found issues — repair round ${String(repairRounds)}...` });
              continue;
            }
          }
        }
      }
    }

    break;
  }

  // Final check when rounds ran out before the hook above could run
  // (mirrors streamOpenAICompatible): one last verification so a broken
  // build is never silently presented as done.
  // R2 F-02: repairs are queued IN the loop now (see the OpenAI loop's
  // note) — reaching here with unspent repair rounds means the loop
  // exited abnormally (Stop / empty-response break), where another
  // model round would be wrong. The note states the TRUE repair
  // count, not the maximum.
  // VER-M2(b): skip this re-verify when the TIME cap stopped the turn
  // (see the OpenAI loop's final check) — the turn already reported what
  // is still failing at the round boundary.
  // INTEGRATION (2026-12-10): also run when verificationDone is
  // already true but no compile verdict exists yet — mirror of the
  // OpenAI loop's final check above (in-loop verify hooks can mark a
  // turn verified via verifyBuiltSite with no deterministic compile
  // verdict). A compile failure overrides the earlier pass.
  // AUDIT-MINOR (2026-12-10): also skip on a user STOP — mirror of the
  // OpenAI loop's guard above; a stopped turn must not gain a "still
  // failing" verdict or lose a genuine earlier verificationDone=true.
  if (didMutateFiles && (!verificationDone || !execCtx.lastCompileVerdict) && (repairCapStop as RepairBudgetCheck | null)?.capHit !== 'time' && !isTurnCancelledFor(execCtx)) {
    const previewTarget = systemOptions.sessionId
      ? `/projects/${projectDirStem(systemOptions.sessionId)}/index.html`
      : '/projects/index.html';
    // D-slice (2026-12-10, diagnosis §8.2.1): deterministic compile
    // FIRST — mirror of the OpenAI loop's final check above. A compile
    // failure skips verifyBuiltSite and becomes the verification brief,
    // so the turn ends with a real compile verdict instead of silence.
    const finalCompile = await runDeterministicCompileCheck(sendEvent, execCtx);
    const alreadyVerified = verificationDone;
    const verification: Awaited<ReturnType<typeof verifyBuiltSite>> = !finalCompile.ok
      ? { ok: false, brief: finalCompile.brief, deterministicFailure: !finalCompile.timedOut }
      : alreadyVerified
        ? { ok: true, brief: 'Already verified — deterministic compile verdict recorded.' }
        : await verifyBuiltSite(previewTarget, sendEvent, execCtx);
    if (verification.ok) {
      verificationDone = true;
      verifyFailures = 0; // A19-H2: consecutive-failure count resets on a pass
      repairMeteringActive = false;
      if (!alreadyVerified) {
        noteVisualQaSkipped(verification);
        noteBuildTestSkipped(verification);
        noteGatesSkipped(verification);
      }
    } else {
      // A real compile failure overrides an earlier verifyBuiltSite pass.
      verificationDone = false;
      lastVerificationBrief = verification.brief;
      // R2 N4: the give-up step is reachable HERE (see the OpenAI
      // loop's final check) — a failure in this final check after the
      // repair budget is spent is the 4th consecutive one. Count it
      // and enforce it: no further repair is dispatched, the turn
      // reports honestly, and the give-up is named in the note.
      const giveUp = finalCheckGiveUpDecision(verifyFailures);
      if (giveUp) {
        verifyFailures++;
        console.log(escalationLogLine(systemOptions.sessionId, verifyFailures, giveUp));
        committedText += `\n\n[verify-escalation: gave up after ${String(verifyFailures)} verify failures — no further repair rounds; reporting honestly.]`;
      }
    }
  }
  // D-slice: the final check above may have set verificationDone and a
  // deterministic compile verdict — persist both before the turn ends
  // (mirror of the OpenAI loop's post-final-check sync above).
  syncCheckpoint();
  // AUDIT-MINOR (2026-12-10): no failure note on a user STOP — mirror
  // of the OpenAI loop's guard above.
  if (didMutateFiles && !verificationDone && lastVerificationBrief && !isTurnCancelledFor(execCtx)) {
    committedText += `\n\n[⚠️ Note: live preview verification still failing after ${String(repairRounds)} of ${String(MAX_REPAIR_ROUNDS)} repair rounds — ${lastVerificationBrief}]`;
    // R1 H1: name a parked verify escalation in the delivered note, so
    // the turn does not silently claim a cheap repair was escalated.
    if (verifyEscalationParked !== '') committedText += `\n\n[Note: ${verifyEscalationParked}]`;
  } else if (verifyEscalationParked !== '' && !isTurnCancelledFor(execCtx)) {
    // A19-M1: name a parked escalation even when the cheap repair
    // ultimately succeeded.
    committedText += `\n\n[Note: ${verifyEscalationParked}]`;
  }

  if (didMutateFiles && systemOptions.sessionId && !browserWorkMode && !isTurnCancelledFor(execCtx)) {
    const finalRemainingTasks = await syncPlanTasksProgress(systemOptions.sessionId, mutatedFiles);
    if (finalRemainingTasks.length > 0) {
      sendEvent({ type: 'continuation_available', remainingTasks: finalRemainingTasks });
      committedText += `\n\n[📋 tasks.md-এ বাকি কাজ (${String(finalRemainingTasks.length)}): ${finalRemainingTasks.slice(0, 6).join(', ')} — শেষ করতে "পরের ধাপ করো" লিখুন।]`;
    }
  }

  // Enforced fallback (2026-12-02 live failure): a turn that wrote zero
  // files must never end silently — report the failure with the coder's
  // raw output attached. A stop is not a failure (the empty-reply check
  // below returns a short note instead of throwing).
  // NOTE (TS CFA): failedToolCalls / lastToolFailed are only ever
  // mutated inside noteGeminiToolFailure (a closure), so at this point
  // TS narrows lastToolFailed to `never` — same as the OpenAI loop's
  // noteToolCall guard. The cast restores the declared type; the
  // runtime values are correct.
  const lastFailed = lastToolFailed as { name: string; error: string } | null;
  if (!didMutateFiles && execCtx.parallelBuildFailure && !isTurnCancelledFor(execCtx)) {
    committedText += formatParallelBuildFailureError(execCtx.parallelBuildFailure);
  } else if (
    // A20-H8: analyze-phase death guard, mirroring the OpenAI loop
    // (5061437). A build turn that died on repeated failing tool calls
    // with zero files must report the failure, not end silently on
    // narration text. Same conditions: >= 2 failures, last call failed.
    !didMutateFiles && requiresImplementation && calledAnyTool &&
    lastFailed && failedToolCalls >= 2 && !isTurnCancelledFor(execCtx)
  ) {
    committedText += `\n\n[⚠️ Build failed before writing any files — the last tool call (${lastFailed.name}) failed: ${lastFailed.error.slice(0, 300)} Please try the prompt again — or tell me and I will build it step by step.]`;
  }

  // Usage ledger (aggregate for the direct-Gemini loop). STEP 15 (b):
  // provider-reported usage when the stream carried usageMetadata
  // (estimated: false); otherwise an estimate that COUNTS the tool-schema
  // cost via toolsSchemaTokensEstimate (the 102 core declarations are sent
  // as input tokens on every round that offers tools).
  // R3 F-06: the aggregate step is recorded whenever any round ran —
  // the old `committedText` gate dropped failed-turn usage entirely
  // (an empty-reply throw skipped it), and a turn with only some
  // rounds reporting usage now records the silent rounds as estimates
  // and marks the step estimated instead of overstating confidence.
  if (usageLedger && geminiRoundsRun > 0) {
    const schemaTokens = toolsSchemaTokensEstimate(JSON.stringify(coreToolsForTurn).length);
    // M5: prompt tokens = MAX across rounds, completion tokens = SUM
    // across rounds (usageMetadata is per-request, not a turn total).
    // Silent rounds contribute per-round estimates on top of the
    // reported totals (see the fold above).
    const anyEstimated = geminiEstimatedRounds > 0;
    if (geminiPromptTokens > 0 || geminiCompletionTokens > 0 || geminiEstimatedPromptTokens > 0 || geminiEstimatedCompletionTokens > 0) {
      addLlmStep(usageLedger, { kind: 'llm', agent: 'coder', model: targetModel, tier: costTierOfModel(targetModel), promptTokens: geminiPromptTokens + geminiEstimatedPromptTokens, completionTokens: geminiCompletionTokens + geminiEstimatedCompletionTokens, estimated: anyEstimated, note: anyEstimated ? `direct Gemini loop (aggregate, mixed: ${String(geminiReportedRounds)} round(s) provider-reported, ${String(geminiEstimatedRounds)} round(s) estimated; prompt=max reported + sum estimated, completion=sum)` : 'direct Gemini loop (aggregate, provider-reported; prompt=max across rounds, completion=sum across rounds)' });
    } else {
      addLlmStep(usageLedger, { kind: 'llm', agent: 'coder', model: targetModel, tier: costTierOfModel(targetModel), promptTokens: estimateTokens(JSON.stringify(history).slice(-20000) + lastMessage) + (allowTools ? schemaTokens : 0), completionTokens: estimateTokens(committedText), estimated: true, note: `direct Gemini loop (aggregate estimate, incl. ~${String(schemaTokens)} tool-schema tokens)` });
    }
  }
  // FIX (2026-11-27): see the same guard in streamOpenAICompatible — an
  // empty reply is a failure, not a success. Throw so the outer loop
  // rotates to the next key/model instead of sending an empty `done`.
  // A20-H9: a cancelled turn returns the stop note even when the model
  // already produced text — partial text is never delivered as success.
  // A stop is not a failure: the user took over, so return a short note
  // instead of throwing (which would rotate keys and retry the turn).
  // CLI-M2: settle the coder status (see the OpenAI loop's terminal
  // block) — this loop never emitted `coder: working` at all, but a
  // `coder: done` here still clears any strip state from a previous
  // attempt on the same turn. (No teamEnabled here — this loop has no
  // team-status variable, so the team gate is inlined.)
  if (geminiTeamEnabled && isTurnCancelledFor(execCtx)) sendEvent({ type: 'agent_status', agent: 'coder', status: 'failed', detail: 'Stopped' });
  if (isTurnCancelledFor(execCtx)) return '⏹ Turn stopped — you took over the browser.';
  if (!committedText.trim()) {
    // A20-M24: the round budget was already spent before this attempt
    // ran a round — report the exhausted budget, not a generic empty reply.
    if (geminiTeamEnabled) sendEvent({ type: 'agent_status', agent: 'coder', status: 'failed', detail: 'Empty reply' });
    if (maxRounds === 0) throw new Error('Turn round budget already exhausted — no rounds left this turn.');
    throw new Error('The model returned an empty response (no text produced).');
  }
  if (geminiTeamEnabled) sendEvent({ type: 'agent_status', agent: 'coder', status: 'done' });
  recordModelSuccess(targetModel, servingKeyNamespace(trackedKey?.googleSub, trackedKey?.addedBy));
  return committedText;
}

// Orchestrated Chat Execution with Multi-Key Failover and Smart Rotation
// --- Tier 0 direct-command handlers (zero model calls) ---------------------
async function runLocalDirectCommand(tool: string, sessionId?: string, pairingId?: string | null): Promise<string> {
  switch (tool) {
    case 'list_projects': {
      // S18-H5: the model only ever lists the caller's own projects.
      const ps = await listProjects(ownerKeyForPairing(pairingId));
      if (!ps.length) return 'No projects yet. Build a site first — it will appear here.';
      return 'Your projects:\n' + ps.map((p) => `- ${p.title} (${String(p.files)} files, ${String(Math.round(p.sizeBytes / 1024))} KB) — ${p.url}`).join('\n');
    }
    case 'list_chats': {
      // S18-H1: the model only ever lists the caller's own chats.
      const cs = await listChats(ownerKeyForPairing(pairingId));
      if (!cs.length) return 'No past chats yet.';
      return 'Past chats:\n' + cs.map((c) => `- ${c.title} (${String(c.messageCount)} messages${c.hasProject ? ', has project' : ''})`).join('\n');
    }
    case 'show_memory':
      // S18-H3: the model only ever reads the caller's own memory.
      return readUserMemory(ownerKeyForPairing(pairingId));
    case 'show_usage': {
      const s = sessionUsageSummary(sessionId || 'default');
      if (!s) return 'No usage recorded yet this session.';
      return `Usage this session (${String(s.turns)} turns): ${String(s.requests)} requests, ${String(s.totalTokens)} tokens, ${String(s.toolCalls)} tool calls (${String(s.toolCacheHits)} served from cache), ${String(s.directTurns)} direct (zero-cost) turns.`;
    }
    case 'list_skills': {
      const cats = [...new Set(CODING_SKILLS_REGISTRY.map((sk) => sk.category))].sort();
      return `Skills: ${String(CODING_SKILLS_REGISTRY.length)} in ${String(cats.length)} categories (${cats.join(', ')}). Ask "show skill <name>" for one skill, or search in the Tools panel. First 40: ` + CODING_SKILLS_REGISTRY.slice(0, 40).map((sk) => sk.name).join(', ');
    }
    default:
      return `Unknown direct command: ${tool}`;
  }
}

function formatDirectResult(tool: string, result: unknown): string {
  const cap = tool === 'read_skill' || tool === 'show_skill' ? READ_SKILL_MAX_CHARS : 8000;
  const capped = (t: string, c: number): string =>
    scrubKeyMaterial(t.length > c * 4 ? t.slice(0, c * 4 - 512) : t).slice(0, c);
  if (typeof result === 'string') return capped(result, cap);
  if (isRecord(result) && typeof result.content === 'string') return capped(result.content, cap);
  if (isRecord(result) && typeof result.message === 'string' && result.error) return capped(result.message, 2000);
  const text = JSON.stringify(result, null, 2) || '';
  return capped(text, cap);
}

// Transport/network failures (fetch failed, ECONNRESET, socket hang up,
// "network error") are TRANSIENT: the provider/model/key is fine, the
// connection broke. They must rotate like 429/5xx/timeout — next model,
// next key, at least one retry — never a hard stop (live bug 2026-11-27: a
// build died on "network error" with no failover and an empty Preview).
export const NETWORK_ERROR_RE =
  /fetch failed|network error|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang ?up|connection (reset|aborted|closed)|TLS|SSL|undici|request aborted|terminated|timed? ?out|AbortError/i;
export function isNetworkErrorMessage(msg: string): boolean {
  return NETWORK_ERROR_RE.test(msg || '');
}

export interface OrchestratedChatRequest {
  messages: unknown[];
  mode?: string;
  userKeys?: KeyConfig[];
  keys?: KeyConfig[];
  preferredProvider?: string;
  safePacing?: boolean;
  sessionId?: string;
  /** Per-pairing id (Feature B, multi-user GitHub): the nexus_pair_id
   * cookie of the browser that started this turn, or null for the
   * legacy/default slot. Threaded into the turn's execCtx so agent
   * GitHub tools + deploy_site use this pairing's token, not the
   * owner's legacy token. Set server-side from the request cookie —
   * never accepted from the chat body. */
  pairingId?: string | null;
  /** Client IP for free-tier admission caps (R04 dual pairing+IP
   * buckets). Set server-side from the HTTP request (req.ip behind
   * trust-proxy) — never accepted from the chat body. Null/absent
   * (jobs, resumes, local) simply means the IP bucket cannot apply;
   * pairing/uid/global caps still do. */
  clientIp?: string | null;
  /** FreeAI keyless free tier (integration): set server-side ONLY by
   * the chat route after it admitted this turn against the caps
   * (single admission owner — see admitFreeTierOnce). Never read
   * from the chat body (parseOrchestratedChatRequest drops it), so
   * a client cannot forge admission or a slot id. Absent on
   * non-HTTP entries (voice bridge is gated before it gets here;
   * restart-resumed turns re-admit in the orchestrator). */
  freeTier?: boolean;
  freeTierSlotId?: string;
  /** Client toggle (signed-in key holder opts into free lanes
   * instead of own keys; default off/absent). A preference only —
   * the server re-validates owner/admin/job/legacy and applies
   * free-turn tool fencing whenever a free lane serves the turn;
   * it never grants owner tools/MCP/GitHub. */
  useFreeLanes?: boolean;
  /** Preferred free lane pin (Dashboard lane click). A preference
   * only: validated against the registry; owner/admin free entry
   * additionally requires useFreeLanes (explicit consent pair). */
  preferredFreeLane?: string | null;
  /** Whether route admission already charged the build budget. */
  freeTierIsBuild?: boolean;
  /** Internal: detached launcher already holds a global turn slot. */
  turnSlotHeld?: boolean;
  /** C04-H1: nesting depth of a slot-inheriting sub-turn (repo-work
   * coder). Inheritance is refused past MAX_TURN_SLOT_INHERIT_DEPTH. */
  turnSlotDepth?: number;
  /** Raw Firebase ID token for this turn, set server-side from the
   * chat request's Authorization: Bearer header — never accepted from
   * the chat body/query. The turn's uid is resolved from this token
   * via verifyFirebaseIdToken (see resolveTurnGoogleSub); when absent
   * or stale the pairing-slot identity is used instead (null when
   * there is no pairing id — the turn never inherits the legacy
   * slot for pool access, F2b). */
  idToken?: string;
  /** Server-trusted Firebase `uid` for this turn, set server-side by
   * runJobTurn from the job record (job.googleSub — written at queue
   * time from a VERIFIED token, never client-supplied; same trust
   * level as pairingId) or by resumeInterruptedChatTurns from the
   * checkpointed uid the turn verified at turn start (see F5a). A
   * headless job turn has no live token and no request cookie, so this
   * is the only way it can still act as the account that queued it.
   * resolveTurnGoogleSub prefers it after the live-token check, before
   * the pairing-slot read. */
  googleSub?: string | null;
  /** Background job id (S13-H3, 2026-12-02): set server-side by
   * runJobTurn for background-job turns only — never accepted from the
   * chat body. Threaded into the turn's execCtx so the agent loops stop
   * when that job is cancelled. */
  jobId?: string;
  /** Page origin the user is on (sent by the frontend) — used to resolve
   * a bare "open the site" request to the current project's preview URL.
   * Falls back to RENDER_EXTERNAL_URL server-side. */
  origin?: string;
  selectedModel?: string;
  developerPersona?: string;
  customSystemInstruction?: string;
  outputFormat?: 'auto' | 'markdown' | 'json';
  multiAgent?: boolean;
  /** Coder engine for the parallel-build stage ('chat' default, or
   * 'antigravity' for the remote Antigravity agent). Threaded via the
   * turn's execCtx into tryRunParallelBuild; the main chat loop is
   * unaffected. */
  coderEngine?: CoderEngine;
  preferOnlyCustomKeys?: boolean;
  stickyKeyId?: string | null;
  imageBase64?: string;
  imageMime?: string;
  /** B16-M6: set server-side when an attached image was dropped
   * (bad mime/oversize/magic mismatch) so the turn can say so. */
  imageDroppedReason?: string;
  /** STEP 13 (P1): "rebuild anyway" — skip the build-cache lookup for this turn. */
  bypassCache?: boolean;
  /** Live browser tabs the user has open in the Browser tab (max 4).
   * Seeded into the turn's execCtx so the agent can drive tabs the user
   * opened — not only ones it opened itself this turn. */
  liveTabs?: Array<{ id: string; url?: string }>;
  /** Which of liveTabs is the active (visible) one in the Browser tab. */
  activeLiveTabId?: string;
  /** Server-internal: persisted checkpoint when resuming after server restart. */
  resumeCheckpoint?: PersistedTurnRecord;
  /** Server-internal: registry-assigned turn id for a detached turn
   * (startDetachedChatTurn). Never accepted from the chat body — the
   * registry mints it so the turn is queryable before its record is
   * created. Threaded into createActiveTurn below. */
  turnId?: string;
  /** Server-internal: true when invoked automatically after a server restart. */
  resumeFromRestart?: boolean;
  /** Explicit repo-work request from the Keys tab "Connect repo"
   * button (Part A): { repo, issueNumber?, task } — structured
   * params, NOT free-text prompt parsing. Set server-side from the
   * chat body by parseOrchestratedChatRequest (server.ts); validated
   * by validateExplicitRepoWorkRequest in the repo-work block below,
   * which throws loudly on anything malformed. When present it wins
   * over the free-text parse of the turn's message. */
  repoWork?: { repo: string; issueNumber?: number; task: string };
}

export interface OrchestratedChatResponse {
  setHeader(name: string, value: string): unknown;
  on(event: string, listener: () => void): unknown;
  once(event: string, listener: () => void): unknown;
  write(chunk: string): unknown;
  end(): unknown;
}

/** BRW-H1 (full-code audit, Phase 2): filter client-supplied liveTabs
 * down to the sessions the caller owns, through the same owner gate the
 * HTTP live routes enforce (S18-H8 / canAccessLiveSession). A foreign
 * session id is dropped silently — its existence is not confirmed to the
 * caller — so a non-owner pairing can never drive another pairing's
 * signed-in tab through the agent path. Exported for tests. */
export function filterOwnedLiveTabs(
  tabs: Array<{ id: string; url?: string }>,
  pairingId: string | null | undefined,
): Array<{ id: string; url?: string }> {
  const callerOwnerKey = ownerKeyForPairing(pairingId ?? null);
  return tabs.filter((t) => canAccessLiveSession(t.id, callerOwnerKey));
}

async function verifyFilesOnDisk(sessionId: string | undefined, candidates: Iterable<string>): Promise<string[]> {
  const safe = sessionId ? projectDirStem(sessionId) : '';
  const baseSessionDir = safe ? path.resolve(process.cwd(), 'projects', safe) : null;
  const workspaceRoot = path.resolve(process.cwd());
  const verified: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const clean = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!clean || seen.has(clean)) continue;
    let exists = false;
    if (baseSessionDir) {
      const rel = clean.startsWith(`projects/${safe}/`)
        ? clean.slice(`projects/${safe}/`.length)
        : (clean.startsWith('projects/') ? clean.slice('projects/'.length) : clean);
      const sessionCandidate = path.resolve(baseSessionDir, rel);
      if (sessionCandidate.startsWith(baseSessionDir + path.sep)) {
        try {
          const st = await fs.stat(sessionCandidate);
          if (st.isFile() && st.size > 0) exists = true;
        } catch { /* check workspace root next */ }
      }
    }
    if (!exists) {
      const wsCandidate = path.resolve(workspaceRoot, clean);
      if (wsCandidate.startsWith(workspaceRoot + path.sep)) {
        try {
          const st = await fs.stat(wsCandidate);
          if (st.isFile() && st.size > 0) exists = true;
        } catch { /* missing */ }
      }
    }
    if (exists) {
      seen.add(clean);
      verified.push(clean);
    }
  }
  return verified;
}

function summarizeFailedApis(attempts: FailedApiAttempt[]): string {
  if (!attempts.length) return 'none';
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const a of attempts) {
    const label = `${a.keyName} (${a.provider.toUpperCase()} • ${a.model}): ${scrubKeyMaterial(a.reason).slice(0, 120)}`;
    if (!seen.has(label)) {
      seen.add(label);
      parts.push(label);
    }
    if (parts.length >= 6) break;
  }
  return parts.join('; ');
}

/** Coded error for a transient stored-identity read failure (see
 * resolveTurnGoogleSub): the turn must fail with an honest error,
 * never with NO_PROVIDER_KEYS for a read failure. A sibling change to
 * readStoredIdentity throws this code; this module also throws it so
 * callers can detect the case either way. */
export const GOOGLE_IDENTITY_READ_FAILED = 'GOOGLE_IDENTITY_READ_FAILED';

/** F5a (2026-12-06): the verified Firebase `uid` checkpointed with a
 * turn record. PersistedTurnRecord carries a typed `googleSub` field
 * (Fix 4, 2026-12-06 — previously it rode as an untyped extra
 * property); sanitizeRecordForDisk spreads the record, so it survives
 * to disk, and the checkpoint loaders cast parsed JSON, so it reads
 * back on resume. A uid is an account identifier, not key material —
 * it is never logged. The stamped uid is REVALIDATED at resume
 * (resolveCheckpointedUid below), never trusted as-is. */
function checkpointedGoogleSub(cp: PersistedTurnRecord | null | undefined): string | null {
  const v = cp?.googleSub;
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** Revalidate the uid a checkpoint stamped at turn start (Fix 4 /
 * F5a, 2026-12-06): the SAME two checks as a stored identity — the
 * 30-day TTL and the live Admin SDK getUser check
 * (revalidateCheckpointUid in googleSignIn.ts). The checkpoint
 * stores only the uid string (no verifiedAtMs), so the checkpoint's
 * updatedAt (falling back to startedAt) is the verification-time
 * proxy: the checkpoint was written at turn start, so its timestamp
 * is when the uid was verified. Returns the uid when it may still be
 * trusted, or null when it must not be run as. A null here does NOT
 * fail the resume: the caller passes null as req.googleSub and
 * resolveTurnGoogleSub falls through to re-reading the live
 * pairing-slot identity fresh at turn start (the existing resume
 * path) — and if the slot also yields nothing, the turn fails
 * honestly there. A checkpointed uid is never run unvalidated.
 * Exported for tests. */
export async function resolveCheckpointedUid(
  cp: PersistedTurnRecord | null | undefined,
): Promise<string | null> {
  const uid = checkpointedGoogleSub(cp);
  if (!uid) return null;
  const updatedAt = typeof cp?.updatedAt === 'number' ? cp.updatedAt : NaN;
  const startedAt = typeof cp?.startedAt === 'number' ? cp.startedAt : NaN;
  const verifiedAtMs = Number.isFinite(updatedAt) ? updatedAt : startedAt;
  const trusted = await revalidateCheckpointUid(uid, verifiedAtMs);
  if (!trusted) {
    // The specific reason (expired / disabled / deleted) was already
    // logged by revalidateCheckpointUid; this line records the
    // consequence. No identifier is ever logged.
    console.warn('[turn-identity] Checkpointed uid failed revalidation — dropping it and re-resolving identity from the live pairing slot.');
  }
  return trusted;
}

/** Token-based turn identity (2026-12-06 audit follow-up, HIGH #2):
 * resolve the acting account's Firebase `uid` for this turn.
 *
 * 1. When `req.idToken` is present, verify it with
 *    verifyFirebaseIdToken and use the verified uid — the uid comes
 *    only from the verified token, never from the body/query. A
 *    verification failure (stale/expired token — it may have expired
 *    between send and verify) falls through to the pairing slot; the
 *    turn is NOT failed on a stale token. On a successful verify the
 *    pairing-slot uid is ALSO read (Fix 6, 2026-12-06) and compared:
 *    a mismatch is logged loudly and the token uid still wins; a
 *    slot-read failure is logged and the token uid still wins — a
 *    verified token is never blocked on the slot.
 * 2. Otherwise, when `req.googleSub` is present — the server-trusted
 *    uid runJobTurn passes from the job record (written at queue time
 *    from a verified token, never client-supplied), or the uid
 *    resumeInterruptedChatTurns passes from the checkpoint the turn
 *    verified at turn start (F5a) — use it. The checkpointed uid is
 *    revalidated at resume first (Fix 4, 2026-12-06:
 *    resolveCheckpointedUid — same 30-day TTL + live Admin SDK
 *    getUser check as stored identities), so only a still-valid uid
 *    ever arrives here. A headless job/resumed turn has no live
 *    token and no request cookie, so this is the only way it still
 *    acts as the account that queued/started it, even after the user
 *    re-signed-in under a new pairing. The checkpointed uid is
 *    preferred over the frozen pairing slot: a uid survives a
 *    re-sign-in, a pairing slot does not.
 * 3. Otherwise (or on token failure) the pairing-slot identity from
 *    getGoogleIdentity(req.pairingId) is used — but ONLY when a
 *    pairing id is present. A null pairingId does NOT fall back to
 *    the 'legacy' slot (F2b, 2026-12-06): since Fix 5 (2026-12-06)
 *    getGoogleIdentity(null) returns null — the legacy-slot read is
 *    confined to the migration path (readLegacyIdentity in
 *    googleSignIn.ts) and the turn path never reads it — so a
 *    cookie-less caller cannot inherit the owner's legacy identity
 *    for pool access. Null pairingId means signed out for pool access
 *    (env + JSON pools only). The legacy OWNER path is unaffected:
 *    turnOwnerKey still resolves through ownerKeyForPairing(null) ===
 *    'legacy'; only the turn's pool-access identity stops inheriting
 *    legacy.
 * 4. If the pairing-slot read itself fails transiently — the sibling
 *    change makes readStoredIdentity THROW with code
 *    GOOGLE_IDENTITY_READ_FAILED instead of returning null — that
 *    coded error is re-thrown as an honest, retryable error so the
 *    turn fails loudly instead of emitting NO_PROVIDER_KEYS for a
 *    read failure. Any other read error still resolves to null
 *    (today's shape, before the sibling change lands).
 *
 * Called fresh at the top of EVERY handleOrchestratedChat invocation
 * — live, resumed and job turns alike — so a turn never runs on a
 * checkpoint-frozen pairing: the uid is re-resolved at turn start,
 * and a resumed turn prefers the verified uid its own turn start
 * checkpointed. Throws only for case 4, before the turn record is
 * created, so the chat route / job worker surfaces the honest error.
 * Exported for tests. */
export async function resolveTurnGoogleSub(req: {
  pairingId?: string | null;
  idToken?: string;
  googleSub?: string | null;
}): Promise<string | null> {
  if (req.idToken) {
    try {
      const profile = await verifyFirebaseIdToken(req.idToken);
      const tokenUid = profile.uid;
      // Fix 6 (2026-12-06): token/slot mismatch detection. A verified
      // token is authoritative, but a token uid that differs from the
      // pairing-slot uid means the slot is stale (e.g. the user
      // re-signed-in under a new pairing) — log loudly instead of
      // silently running as the slot uid. This extra slot read happens
      // ONLY on the token-verified path; the token-less path below is
      // unchanged. No identifier is ever logged (googleSignIn.ts
      // revalidate convention).
      if (req.pairingId != null) {
        try {
          const slotUid = (await getGoogleIdentity(req.pairingId))?.uid ?? null;
          if (slotUid !== null && slotUid !== tokenUid) {
            console.warn('[turn-identity] Verified token uid differs from pairing-slot uid — preferring the verified token uid.');
          }
        } catch {
          // The verified token is authoritative: a slot-read failure
          // (including a coded GOOGLE_IDENTITY_READ_FAILED) must never
          // block it or surface as an error here — the turn already
          // has a verified identity. Log and keep the token uid.
          console.warn('[turn-identity] Pairing-slot identity read failed after token verification; preferring the verified token uid.');
        }
      }
      return tokenUid;
    } catch {
      // Stale/expired/invalid token — fall through to the pairing
      // slot. The token value is never logged.
      console.warn('[turn-identity] Firebase ID token verification failed; falling back to pairing-slot identity.');
    }
  }
  if (req.googleSub) return req.googleSub;
  // F2b: a null pairingId must NOT resolve the legacy slot.
  // Since Fix 5 (2026-12-06) getGoogleIdentity(null) returns null —
  // the legacy-slot read is confined to the migration path
  // (readLegacyIdentity in googleSignIn.ts) and the turn path never
  // reads it — so a cookie-less caller cannot inherit the owner's
  // legacy identity for pool access. Return null here (honest "not
  // signed in": env + JSON pools only) before ever calling the
  // identity read. The legacy OWNER path is untouched — turnOwnerKey
  // is resolved separately via ownerKeyForPairing(null) === 'legacy'.
  if (req.pairingId == null) return null;
  try {
    const identity = await getGoogleIdentity(req.pairingId);
    return identity?.uid ?? null;
  } catch (err: unknown) {
    if (errCodeVal(err) === GOOGLE_IDENTITY_READ_FAILED) {
      const honest = new Error('Could not read your Google sign-in — please try again.') as Error & { code?: string };
      honest.code = GOOGLE_IDENTITY_READ_FAILED;
      throw honest;
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// Repo-work mode (R1, 2026-12-07) — "work on an existing repo".
//
// The turn hook lives inside handleOrchestratedChat (right after the
// last message is extracted, before the Tier-0 direct commands and the
// intent gate — a repo-work prompt must never be answered casually or
// as a direct command). These helpers are the real step
// implementations wired into runRepoWorkFlow (repoWork.ts):
//   import  → github_import tool (claim-before-clone ownership)
//   issue   → mcp_github_get_issue (MCP gate: owner + enabled + token)
//   code    → coder sub-turn via runChatTurnAsText (the exact typed-
//             message path — same intent gate, same agent loop, same
//             tools — scoped to the imported project's session)
//   verify  → verifyProjectBuildAndTests (run_build + run_tests in the
//             imported project)
//   publish → R2's publishRepoWorkChange (push to the new branch +
//             open the PR, one idempotent call)
// ---------------------------------------------------------------------------

/** Verbs that mark a "owner/repo ..." message as a request to DO work
 * on the repo (rather than a casual mention of it). parseRepoWorkRequest
 * alone is the detector; this gate keeps a bare mention ("I like
 * foo/bar") from starting a clone + push + PR. An issue number or a
 * github.com URL counts as a trigger on its own. */
export const REPO_WORK_TRIGGER_RE =
  /(?:\b(?:fix|fixing|fixed|implement|implementing|resolve|resolving|close|closing|address|addressing|work on|working on|update|updating|change|changing|patch|patching|build|building|add|adding|refactor|refactoring|handle|handling|investigate|repair|repairing|correct|correcting|improve|improving|modify|modifying|create|creating|write|writing|develop|developing)\b|ঠিক কর|বদলাও|বদলে দাও|যোগ কর|তৈরি কর|আপডেট কর|পরিবর্তন কর|সমাধান কর|মেরামত কর|উন্নত কর|লিখে দাও|বানাও|কাজ কর)/i;

/** "Continue"-style resumes of an interrupted repo-work run (M3:
 * Bengali forms included — the owner's language must resume too). */
export const REPO_WORK_CONTINUE_RE =
  /^\s*(?:(?:continue|resume|carry on|keep going)\b|চালিয়ে যাও|চালিয়ে যান|আবার চালাও|আবার শুরু করো|আবার শুরু করুন|চালু করো|চালু রাখো|এগিয়ে যাও)/i;

/** R2-P1-S09 H1: parse the import session id out of a github_import
 * success message. The id is built from the RAW repo name
 * (`import_<repo>_<time36>`), so the class must admit `-` and `.`
 * — both legal and extremely common in GitHub repo names
 * (website-builder-agent, foo.github.io). The old `[A-Za-z0-9_]`
 * class truncated at the first hyphen/dot and the next step died
 * with a misleading ENOENT after a successful clone. */
export function parseRepoWorkImportSessionId(message: string | null | undefined): string | null {
  const match = /projects\/(import_[A-Za-z0-9_.-]+)/.exec(message ?? '');
  return match ? match[1] : null;
}

/** M2: read the clone's checked-out (default) branch out of the
 * github_import success message ("Default branch: develop."). */
export function parseRepoWorkImportDefaultBranch(message: string | null | undefined): string | null {
  // L4 (pass3 S09): the import message quotes the branch
  // (Default branch: "release+hotfix".) so legal git ref characters
  // like '+'/'@' survive unambiguously; the legacy unquoted form is
  // still read. Either way the name must be a valid git branch name.
  const text = message ?? '';
  const quoted = /Default branch: "([^"]+)"/.exec(text);
  if (quoted) return isValidGitBranchName(quoted[1]) ? quoted[1] : null;
  const match = /Default branch: ([A-Za-z0-9_./+@-]+)\./.exec(text);
  return match && isValidGitBranchName(match[1]) ? match[1] : null;
}

function repoWorkPhaseLabel(phase: RepoWorkPhase): string {
  switch (phase) {
    case 'imported': return 'Importing repo';
    case 'issue-read': return 'Reading issue';
    case 'changed': return 'Applying code change';
    case 'tested': return 'Running build + tests';
    case 'pushed': return 'Pushing branch';
    case 'pr-opened': return 'Opening pull request';
    case 'done': return 'Repo-work done';
    case 'failed': return 'Repo-work failed';
  }
}

/** Snapshot of a directory's files (relative path → size + mtime), so
 * the code-change step can report exactly which files the coder
 * touched. node_modules / .git are never part of a change. */
export interface RepoWorkSnapshotEntry {
  size: number;
  mtimeMs: number;
  linkTarget?: string;
  /** L1 (pass3 S09): hash of what a symlink points AT (target file
   * bytes, or a bounded listing of a symlinked directory) — editing
   * through the link changes neither link size/mtime nor the target
   * string, so without this the edit was invisible. */
  contentHash?: string;
}

export async function snapshotRepoWorkFiles(
  dir: string,
): Promise<Map<string, RepoWorkSnapshotEntry>> {
  const out = new Map<string, RepoWorkSnapshotEntry>();
  const hashSymlinkTarget = async (abs: string): Promise<string> => {
    const hash = crypto.createHash('sha256');
    try {
      const st = await fs.stat(abs); // follows the link
      if (st.isFile()) {
        if (st.size <= 1024 * 1024) hash.update(await fs.readFile(abs));
        else hash.update(`file:${String(st.size)}:${String(st.mtimeMs)}`);
      } else if (st.isDirectory()) {
        // Bounded recursive listing (names+sizes+mtimes); never
        // follows nested symlinks, so cycles cannot loop it.
        let visited = 0;
        const rec = async (d: string, rel: string): Promise<void> => {
          const entries = await fs.readdir(d, { withFileTypes: true }).catch(() => []);
          for (const e of entries) {
            visited += 1;
            if (visited > 500) return;
            if (e.name === 'node_modules' || e.name === '.git') continue;
            const childRel = rel ? `${rel}/${e.name}` : e.name;
            const childAbs = path.join(d, e.name);
            if (e.isDirectory()) await rec(childAbs, childRel);
            else {
              const cst = await fs.lstat(childAbs).catch(() => null);
              hash.update(`${childRel}:${String(cst?.size ?? 0)}:${String(cst?.mtimeMs ?? 0)}\n`);
            }
          }
        };
        await rec(abs, '');
      } else {
        hash.update(`other:${String(st.size)}:${String(st.mtimeMs)}`);
      }
    } catch {
      hash.update('dangling');
    }
    return hash.digest('hex');
  };
  const walk = async (d: string, rel: string): Promise<void> => {
    const entries = await fs.readdir(d, { withFileTypes: true }).catch(() => null);
    if (!entries) return;
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const childAbs = path.join(d, entry.name);
      if (entry.isDirectory()) {
        await walk(childAbs, childRel);
      } else if (entry.isSymbolicLink()) {
        // L6: Dirent.isFile() is false for a symlink, so edits through
        // a repo symlink were invisible. Record link + target.
        const st = await fs.lstat(childAbs).catch(() => null);
        const target = await fs.readlink(childAbs).catch(() => '');
        if (st) {
          out.set(childRel, {
            size: st.size, mtimeMs: st.mtimeMs, linkTarget: target,
            contentHash: await hashSymlinkTarget(childAbs),
          });
        }
      } else if (entry.isFile()) {
        const st = await fs.stat(childAbs).catch(() => null);
        if (st) out.set(childRel, { size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  };
  await walk(dir, '');
  return out;
}

/** Files added, modified, or deleted between two snapshots. */
export function diffRepoWorkSnapshots(
  before: Map<string, RepoWorkSnapshotEntry>,
  after: Map<string, RepoWorkSnapshotEntry>,
): string[] {
  const changed: string[] = [];
  for (const [rel, meta] of after) {
    const prev = before.get(rel);
    if (!prev || prev.size !== meta.size || prev.mtimeMs !== meta.mtimeMs
      || prev.linkTarget !== meta.linkTarget
      || prev.contentHash !== meta.contentHash) changed.push(rel);
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) changed.push(rel);
  }
  return changed.sort();
}

/** The coder sub-turn's prompt. Carries REPO_WORK_SUBTURN_MARKER so
 * parseRepoWorkRequest never re-triggers repo-work mode inside the
 * sub-turn (its prompt quotes the issue body, which may itself mention
 * the repo slug) — and never names the bare "owner/repo" slug. */
function buildRepoWorkCoderPrompt(ctx: RepoWorkFlowContext): string {
  const lines: string[] = [
    REPO_WORK_SUBTURN_MARKER,
    `You are working on an imported repository in this chat's project directory (import session ${ctx.importSessionId ?? 'unknown'}).`,
    `Task: ${ctx.task}`,
  ];
  if (ctx.issueNumber !== undefined) {
    lines.push(`GitHub issue #${ctx.issueNumber} for this repository:`);
    lines.push(ctx.issueBody ? ctx.issueBody.slice(0, 8000) : '(issue body unavailable — work from the task description above)');
  }
  lines.push(
    'Rules for this sub-turn:',
    '- Edit ONLY files inside this imported project. Do not touch any other project or session.',
    "- Implement the task (fix the issue) with minimal, focused changes, following the repo's existing style and build machinery (its own package.json scripts, configs, and tests).",
    "- Run the repo's own build and tests to verify your change; fix failures before finishing.",
    '- Do NOT push, commit, or open a pull request — the outer turn publishes the change.',
    '- Publish limit: a single changed file over about 48 KB cannot be published through repo-work — if the task touches such a file, split the change into smaller files instead of editing the large file in place. Executable scripts and symlinks also cannot be published (their mode/link would be lost) — do not modify those.',
    '- Do NOT deploy, preview, or open a browser — this is a code change, not a website build.',
    '- When done, reply with a short summary of the files you changed and the build/test result.',
  );
  return lines.join('\n');
}

interface RepoWorkStepDepsParams {
  sessionId: string;
  pairingId: string | null;
  googleSub: string | null;
  jobId?: string;
  sendEvent: SseSendEvent;
  publishModule: RepoWorkPublishModule;
  isCancelled?: () => boolean;
}

/** The real step implementations for runRepoWorkFlow. The execCtx
 * carries the turn's own pairing + Firebase uid, so github_import
 * claims the clone for this browser and the MCP issue read runs under
 * the caller's own GitHub connection. */
function buildRepoWorkStepDeps(params: RepoWorkStepDepsParams): RepoWorkFlowDeps {
  const { sessionId, pairingId, googleSub, jobId, sendEvent, publishModule, isCancelled } = params;
  const toolCtx: ToolExecutionContext = { sessionId, pairingId, googleSub, jobId };
  return {
    isCancelled,
    onPhase(phase, status) {
      const label = repoWorkPhaseLabel(phase);
      sendEvent({
        type: 'action',
        action: status === 'skipped'
          ? `Repo-work: ${label} — skipped (already done)`
          : status === 'started'
            ? `Repo-work: ${label}…`
            : status === 'done'
              ? `Repo-work: ${label} — done`
              : `Repo-work: ${label} — failed`,
      });
    },

    async importRepo(ctx) {
      const result = await executeToolWithLiveEvents(
        'github_import',
        { repoUrl: `https://github.com/${ctx.repo}` },
        sendEvent,
        toolCtx,
      );
      const err = strField(result, 'error');
      if (err) throw new Error(`Repo-work import failed: ${err}`);
      const message = strField(result, 'message');
      const importSessionId = parseRepoWorkImportSessionId(message);
      if (!importSessionId) {
        throw new Error('Repo-work import succeeded but the import session id could not be read from the tool result.');
      }
      const importDir = path.resolve(process.cwd(), 'projects', importSessionId);
      await fs.stat(importDir);
      const defaultBranch = parseRepoWorkImportDefaultBranch(message);
      return { importSessionId, importDir, ...(defaultBranch ? { defaultBranch } : {}) };
    },

    async readIssue(ctx) {
      if (ctx.issueNumber === undefined) return null;
      const [owner, repoName] = ctx.repo.split('/');
      const result = await executeToolWithLiveEvents(
        'mcp_github_get_issue',
        { owner, repo: repoName, issue_number: ctx.issueNumber },
        sendEvent,
        toolCtx,
      );
      const err = strField(result, 'error');
      if (err) throw new Error(`Repo-work issue read failed: ${err}`);
      const text = strField(result, 'content')
        || (result.structuredContent ? JSON.stringify(result.structuredContent) : '');
      if (!text.trim()) {
        throw new Error(`Repo-work issue read returned no content for ${ctx.repo}#${ctx.issueNumber}.`);
      }
      let title = `Issue #${ctx.issueNumber}`;
      let body = text;
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed)) {
          if (typeof parsed.title === 'string' && parsed.title.trim()) title = parsed.title.trim().slice(0, 200);
          if (typeof parsed.body === 'string') body = parsed.body;
        }
      } catch {
        // Not JSON — the whole content is the body.
      }
      return { title, body: body.slice(0, 8000) };
    },

    async applyCodeChange(ctx) {
      if (!ctx.importSessionId || !ctx.importDir) {
        throw new Error('Repo-work code change has no imported project to work in (import step did not run).');
      }
      const codeStepStartedAt = Date.now();
      const before = await snapshotRepoWorkFiles(ctx.importDir);
      // Dynamic import (never static): chatTurnRunner imports this
      // orchestrator, so a static import would be a cycle. The coder
      // sub-turn runs the EXACT typed-message path
      // (runChatTurnAsText → handleOrchestratedChat) with the import
      // session as its project — same intent gate, same agent loop,
      // same tools, same key rotation as a normal turn.
      const { runChatTurnAsText } = await import('./chatTurnRunner.ts');
      // M5: the clone is in use for the whole coder phase — prune
      // must never evict it, however long the phase runs.
      const releaseImportUse = markImportedRepoInUse(ctx.importSessionId);
      // M3 (pass3 S09): propagate Stop into the coder sub-turn. It
      // runs under the import session id, so an outer-session Stop
      // never reached it and it kept spending keys to completion.
      // Poll the outer cancellation and cancel the sub-turn's own
      // session the moment it lands.
      let cancelPoll: ReturnType<typeof setInterval> | undefined;
      if (isCancelled) {
        const importSessionId = ctx.importSessionId;
        cancelPoll = setInterval(() => {
          if (isCancelled()) cancelTurn(importSessionId);
        }, 500);
        cancelPoll.unref?.();
      }
      let sub;
      try {
        sub = await runChatTurnAsText(
          {
            messages: [{ role: 'user', parts: [{ text: buildRepoWorkCoderPrompt(ctx) }] }],
            sessionId: ctx.importSessionId,
            pairingId: ctx.pairingId,
            googleSub: ctx.googleSub,
            mode: 'coding',
            multiAgent: true,
            // C04-H1: inherit the parent turn's semaphore slot — the
            // parent holds one and blocks on this sub-turn, so
            // re-acquiring deadlocks deterministically at cap.
            turnSlotHeld: true,
            turnSlotDepth: 1,
          },
        );
        // C04-H1: on timeout the coder may still be writing the
        // import dir — cancel it and await actual settlement before
        // snapshot/verify/publish, never publish beside a zombie.
        if (sub.stillRunning) {
          cancelTurn(ctx.importSessionId);
          await sub.stillRunning;
        }
      } finally {
        if (cancelPoll) clearInterval(cancelPoll);
        releaseImportUse();
      }
      if (sub.error) throw new Error(`Repo-work code change failed: ${sub.error}`);
      const after = await snapshotRepoWorkFiles(ctx.importDir);
      const changed = diffRepoWorkSnapshots(before, after);
      // Merge the sub-turn's own checkpointed modified files (covers
      // edits the snapshot misses, e.g. same-size same-mtime writes).
      try {
        const subCheckpoint = await loadTurnCheckpoint(ctx.importSessionId);
        // L6: merge ONLY this sub-turn's files — a checkpoint from an
        // earlier sub-turn in the same import session (started before
        // this code step) must not re-add untouched files, and only
        // paths under THIS import dir map into the change set.
        const fresh = !!subCheckpoint
          && typeof subCheckpoint.startedAt === 'number'
          && subCheckpoint.startedAt >= codeStepStartedAt - 2000;
        if (fresh) {
          const prefix = `projects/${ctx.importSessionId}/`;
          for (const f of subCheckpoint.modifiedFiles ?? []) {
            if (!f.startsWith(prefix)) continue;
            const rel = f.slice(prefix.length);
            if (!rel || rel.includes('..')) continue;
            if (!changed.includes(rel)) changed.push(rel);
          }
        }
      } catch {
        // Snapshot diff alone is enough; the merge is best-effort.
      }
      // M7: mark the clone recently used for the import prune.
      const now = new Date();
      await fs.utimes(ctx.importDir, now, now).catch(() => {});
      const filesChanged = changed.sort();
      // M1 (pass3 S09): publish preflight RIGHT AFTER the code step —
      // a single changed file over the ~48 KB publish budget (or an
      // executable/symlink/deleted/binary entry) is refused here,
      // before the verify cycle, instead of at the last step after
      // clone + coder + verify all ran. Collect is stat-bounded
      // (M4), so this read is cheap and safe.
      if (filesChanged.length > 0) {
        await collectRepoWorkPublishFiles(ctx.importDir, filesChanged);
      }
      return { filesChanged };
    },

    async verify(ctx) {
      if (!ctx.importSessionId) {
        throw new Error('Repo-work verify has no imported project (import step did not run).');
      }
      const importCtx: ToolExecutionContext = {
        sessionId: ctx.importSessionId,
        pairingId,
        googleSub,
        jobId,
      };
      const result = await verifyProjectBuildAndTests(sendEvent, importCtx);
      if (!result.ok) return { ok: false, summary: result.brief || 'Build or tests failed.' };
      // L-b: summarizeRepoWorkVerify says "skipped", never "passed",
      // when both scripts were skipped — nothing ran, so nothing passed.
      return { ok: true, summary: summarizeRepoWorkVerify(result) };
    },

    async publish(ctx) {
      if (!ctx.importDir) {
        throw new Error('Repo-work publish has no imported project (import step did not run).');
      }
      if (ctx.filesChanged.length === 0) {
        throw new Error('Repo-work publish refused: no files changed, nothing to push.');
      }
      // M-B: read every changed file as strict UTF-8 BEFORE calling
      // publishRepoWorkChange. A deleted file (gone from disk) or a
      // binary file (not valid UTF-8) is refused LOUDLY here, naming
      // the file(s) — no push, no PR. push_files cannot express a
      // deletion and cannot carry binary content, so skipping the file
      // or pushing replacement-character bytes is never acceptable.
      const files = await collectRepoWorkPublishFiles(ctx.importDir, ctx.filesChanged);
      if (files.length === 0) {
        throw new Error('Repo-work publish refused: no changed files left to push (they were deleted).');
      }
      const prState: RepoWorkState = {
        sessionId: ctx.sessionId,
        pairingId: ctx.pairingId,
        repo: ctx.repo,
        ...(ctx.issueNumber !== undefined ? { issueNumber: ctx.issueNumber } : {}),
        task: ctx.task,
        branch: ctx.branch,
        baseBranch: ctx.baseBranch,
        phase: 'tested',
        filesChanged: [...ctx.filesChanged],
        testSummary: ctx.testSummary,
        ...(ctx.importSessionId ? { importSessionId: ctx.importSessionId } : {}),
        ...(ctx.issueBody ? { issueBody: ctx.issueBody } : {}),
      };
      const title = (ctx.issueNumber !== undefined ? `Fix #${ctx.issueNumber}: ${ctx.task}` : ctx.task).slice(0, 120);
      const result = await publishModule.publishRepoWorkChange({
        repo: ctx.repo,
        branch: ctx.branch,
        baseBranch: ctx.baseBranch,
        files,
        commitMessage: title,
        prTitle: title,
        prBody: buildRepoWorkPrBody(prState),
        ...(ctx.issueNumber !== undefined ? { issueNumber: ctx.issueNumber } : {}),
        pairingId: ctx.pairingId,
        // H2 provenance: publish requires the publishAttemptedAt
        // marker in this session's checkpoint before pushing to an
        // already-existing branch, and records it via this callback
        // the moment this run creates the branch.
        sessionId: ctx.sessionId,
        baseBranchKnown: ctx.baseBranchKnown === true,
        // M5: publish under the exact uid the gates checked.
        googleSub,
        onPublishAttempted: () => { ctx.publishAttemptedAt = Date.now(); },
        // M3: Stop during publish stops further chunks/PR creation.
        ...(isCancelled ? { isCancelled } : {}),
      });
      return {
        prNumber: result.prNumber,
        prUrl: result.prUrl,
        // L-s09: pass the resolved default branch back so the flow
        // checkpoints the real base instead of the 'main' guess.
        ...(result.defaultBranch ? { resolvedBaseBranch: result.defaultBranch } : {}),
      };
    },
  };
}

/** Human turn-end summary for a finished (or failed) repo-work run. */
function repoWorkSummaryText(state: RepoWorkState): string {
  if (state.error && /cancelled by the user/i.test(state.error)
    && state.phase !== 'done' && state.phase !== 'pr-opened') {
    return state.phase === 'failed'
      ? `⏸️ ${state.repo}-এর রিপো-কাজ শুরুর আগেই বাতিল হয়েছে — কিছুই প্রকাশ হয়নি। আবার শুরু করতে অনুরোধটি আবার পাঠান।`
      : `⏸️ ${state.repo}-এর রিপো-কাজ '${state.phase}' ধাপে বাতিল হয়েছে — কিছুই প্রকাশ হয়নি। চালিয়ে যেতে "চালিয়ে যাও" লিখুন।`;
  }
  if (state.phase === 'done' && state.prUrl) {
    return `✅ Repo-work done: ${state.repo} → ${state.prUrl} (branch ${state.branch}, ${state.filesChanged.length} file(s) changed). Tests: ${state.testSummary || 'no tests run'}.`;
  }
  if (state.phase === 'done') {
    return `✅ Repo-work done: ${state.repo} (branch ${state.branch}, ${state.filesChanged.length} file(s) changed), but no PR URL was returned — check the branch on GitHub. Tests: ${state.testSummary || 'no tests run'}.`;
  }
  if (state.phase === 'pushed') {
    // L-a: corrected to match the real behavior. The 'pushed' phase is
    // never checkpointed (the single publish call returns only after
    // the PR step), and a re-run returns a 'pushed' state as-is — it
    // does NOT open the PR. Do not promise a re-run recovery here.
    return `⚠️ Repo-work stopped after the push: ${state.repo} branch ${state.branch} is pushed, but the pull request was not opened (the turn was interrupted after the push). Re-running the same request will not open the PR — open it manually on GitHub from branch ${state.branch} (base: ${state.baseBranch}).`;
  }
  if (state.phase === 'tested' && state.error) {
    // H1: publish failed/cancelled after verify — resumable, not dead.
    return `⚠️ Repo-work publish did not finish for ${state.repo} (branch ${state.branch}): ${scrubKeyMaterial(state.error).slice(0, 500)} The change is saved — re-send the same request (or send "continue") to retry publishing on the same branch.`;
  }
  return `⚠️ Repo-work failed at phase '${state.phase}' for ${state.repo}: ${scrubKeyMaterial(state.error || 'unknown error').slice(0, 500)}`;
}

export async function handleOrchestratedChat(
  req: OrchestratedChatRequest,
  res: OrchestratedChatResponse
): Promise<void> {
  // B04-M5/M6: EVERY entry (detached, job pump, voice, direct) runs
  // inside its own identity context (never inheriting a previous
  // turn's via enterWith bleed) and under the global turn semaphore
  // (jobs/voice used to bypass it, so real concurrency exceeded the
  // 512MB budget). The detached launcher already holds a slot and
  // passes turnSlotHeld to avoid double-acquiring.
  // C04-M8: fail-closed preliminary identity — unverified uid / admin
  // flag are never visible to consumers during identity resolution.
  const preliminaryIdentity = {
    ownerKey: (req.resumeFromRestart && req.resumeCheckpoint?.ownerKey)
      ? req.resumeCheckpoint.ownerKey
      : ownerKeyForPairing(req.pairingId ?? null),
    googleSub: null,
    isOwnerOrAdmin: false,
  };
  return runWithTurnIdentity(preliminaryIdentity, async () => {
    if (shouldInheritTurnSlot(req)) return handleOrchestratedChatInner(req, res);
    const free = req.freeTier === true || Boolean(req.freeTierSlotId) || req.useFreeLanes === true;
    // C04-M1: direct entries (owner job/voice) rank as owner too.
    const acquired = await acquireTurnSlot(free, {
      owner: isOwnerPairing(req.pairingId ?? null),
      isCancelled: () => isTurnCancelledFor({
        sessionId: req.sessionId, turnId: req.turnId ?? req.resumeCheckpoint?.turnId, jobId: req.jobId,
      }),
    });
    if (!acquired) {
      if (isTurnCancelledFor({ sessionId: req.sessionId, turnId: req.turnId, jobId: req.jobId })) {
        throw new Error('Turn cancelled before it started.');
      }
      throw new Error('সার্ভার ব্যস্ত: একসঙ্গে অনেক কাজ চলছে, একটু পরে আবার চেষ্টা করুন। — Server busy: too many concurrent turns.');
    }
    try {
      return await handleOrchestratedChatInner(req, res);
    } finally {
      releaseTurnSlot();
    }
  });
}

async function handleOrchestratedChatInner(
  req: OrchestratedChatRequest,
  res: OrchestratedChatResponse
) {
  const {
    messages: rawMessages,
    mode = "general",
    userKeys: reqUserKeys,
    keys: reqKeys,
    preferredProvider = 'all',
    sessionId,
    selectedModel,
    developerPersona,
    customSystemInstruction,
    outputFormat = 'auto',
    multiAgent = true,
    preferOnlyCustomKeys = false,
    stickyKeyId: reqStickyKeyId = null,
    imageMime,
    bypassCache = false
  } = req;
  // RAM S14 (R10): `let`, released after the vision block below so the
  // base64 copy is not pinned for the whole multi-minute turn.
  let imageBase64: string | undefined = req.imageBase64;

  const effectiveSessionId = sessionId || (isOwnerPairing(req.pairingId ?? null) ? 'default' : `visitor_${req.pairingId ? crypto.createHash('sha256').update(req.pairingId).digest('hex').slice(0,16) : crypto.randomUUID().replace(/-/g,'').slice(0,16)}`);
  // M5 (pass3 S09): a turn whose session IS an imported clone marks
  // it in use for the turn's lifetime, so import prune can never
  // count-evict the clone mid-work (plain github_import turns have
  // no repo-work checkpoint to protect them). Released in finishTurn.
  const releaseImportUse = effectiveSessionId.startsWith('import_')
    ? markImportedRepoInUse(effectiveSessionId)
    : null;
  const turnOwnerKey = (req.resumeFromRestart && req.resumeCheckpoint?.ownerKey)
    ? req.resumeCheckpoint.ownerKey
    : ownerKeyForPairing(req.pairingId ?? null);
  // Google sign-in (2026-12-06, Firebase Auth): the acting account's
  // Firebase `uid`, resolved server-side — from the verified Firebase
  // ID token when the chat request carried one (see resolveTurnGoogleSub),
  // else from this browser's pairing slot, never from the chat body.
  // A null pairingId resolves to null here (F2b: the turn never
  // inherits the legacy slot for pool access) — signed out means
  // env + JSON pools only. A transient identity-read failure throws
  // GOOGLE_IDENTITY_READ_FAILED here and fails the turn honestly
  // (before any turn record is created) — never NO_PROVIDER_KEYS
  // for a read failure.
  // R2-P2-S01-H1: snapshot pre-existing cancel flags BEFORE the async
  // identity resolution — only those may be cleared as stale at turn
  // start; a Stop/revoke/job-cancel landing during resolution targets
  // THIS turn and must survive (see clearStaleTurnCancellation).
  const cancelSnapshotAtEntry = snapshotTurnCancellation(
    sessionId,
    req.turnId ?? req.resumeCheckpoint?.turnId,
    req.jobId,
  );
  // A04-C1: load the PRIOR checkpoint before createActiveTurn and the
  // turn-start save overwrite it — loading afterwards returned this
  // turn's own empty record, destroying saved progress and making
  // every turn look like a checkpoint resume.
  let priorCheckpointAtEntry: PersistedTurnRecord | null = null;
  let turnGoogleSub: Awaited<ReturnType<typeof resolveTurnGoogleSub>>;
  try {
    // C04-M5: load by effectiveSessionId — a no-session turn runs
    // under the deterministic default/visitor session and must see
    // (and owner-check) that session's prior checkpoint.
    priorCheckpointAtEntry = req.resumeCheckpoint
      ?? await loadTurnCheckpoint(effectiveSessionId).catch(() => null);
    turnGoogleSub = await resolveTurnGoogleSub(req);
  } catch (err) {
    // A04-H1: identity failure before finishTurn exists must not leak
    // the import-clone in-use mark.
    releaseImportUse?.();
    throw err;
  }
  updateTurnIdentity({ ownerKey: turnOwnerKey, googleSub: turnGoogleSub, isOwnerOrAdmin: isOwnerPairing(req.pairingId ?? null) });

  // FreeAI keyless free tier (S1): eligibility decided ONCE here, at
  // turn start after identity resolution (R03 §1.4). Candidate only
  // when a server token is configured AND caps are enabled AND the
  // caller is a non-legacy, non-owner, non-admin pairing with a truly
  // empty caller-visible pool (configured-but-exhausted does NOT
  // qualify, pool-read failure does NOT qualify — R02 trap 3) and no
  // client-sent keys and no env studio key. When the token is unset
  // this whole block is skipped: owner/keyless behaviour is exactly
  // the old path, zero added reads. Caps ADMISSION (which consumes
  // quota) is deferred to first actual free-model use below
  // (admitFreeTierOnce) so direct commands / cache hits / refused
  // turns never burn a visitor's daily budget, and isBuild is known.
  let turnIsAdmin = false;
  let freeTierCandidate = false;
  const preferredFreeLane = normalizePreferredFreeLaneId(req.preferredFreeLane);
  // Explicit consent = owner/admin pin (resolved below); a visitor
  // pin never steers a train/caution lane ahead of clean lanes.
  let freeLanePinConsent = false;
  let freeTierTurn = false; // admitted + synthetic keys injected (task path)
  let freeTierAdmitted = false;
  let freeTierSlotId: string | null = null;
  let freeTierRefusalMessage: string | null = null;
  let freeTierRefusalCode: string | null = null;
  let freeAdmissionPromise: Promise<boolean> | null = null;
  // SINGLE ADMISSION OWNER (integration): the HTTP chat route
  // (server.ts) admits the turn and holds the concurrency slot
  // BEFORE startDetachedChatTurn, passing freeTierSlotId here.
  // admitFreeTierOnce must therefore NOT admit again for such a
  // turn (that would double-charge daily/burst counts and take a
  // second slot) — it only (a) charges build escalation when the
  // route admitted as chat but the turn is really a build, and
  // (b) records token usage + releases the slot at turn end (the
  // route's settle-release is idempotent). Deferred admission
  // below remains only for non-HTTP entries with no route
  // admission (restart-resumed turns); voice/live turns are gated
  // at the WS upgrade and jobs are never free-tier eligible, so
  // neither reaches this path as a free turn.
  const admitFreeTierOnce = (isBuild: boolean): Promise<boolean> => {
    if (!freeAdmissionPromise) {
      freeAdmissionPromise = (async () => {
        try {
          if (req.freeTierSlotId) {
            freeTierAdmitted = true;
            freeTierSlotId = req.freeTierSlotId;
            ensureFreeHeartbeat();
            if (isBuild && !req.freeTierIsBuild) {
              const escalation = recordFreeBuildEscalation({
                pairingId: req.pairingId ?? null,
                ip: req.clientIp ?? null,
                uid: turnGoogleSub ?? null,
                isBuild: true,
              });
              if (!escalation.ok) {
                freeTierRefusalCode = escalation.code ?? null;
                freeTierRefusalMessage = escalation.messageBn || FREE_TIER_UNAVAILABLE_MESSAGE_BN;
                return false;
              }
            }
            return true;
          }
          // Audit F2: deferred admission (no route slot — e.g. a
          // restart-resumed turn) must hydrate the caps mirror
          // first, exactly like the HTTP route. admitFreeTurn only
          // fails closed once a mirror is KNOWN configured, so
          // admitting before ensureFreeTierCapsReady() has ever run
          // would judge daily caps against empty counters. An
          // unhydrated/failed mirror fails closed here.
          const capsReady = await ensureFreeTierCapsReady();
          if (!capsReady) {
            freeTierRefusalMessage = FREE_TIER_UNAVAILABLE_MESSAGE_BN;
            return false;
          }
          const admission = admitFreeTurn({
            pairingId: req.pairingId ?? null,
            ip: req.clientIp ?? null,
            uid: turnGoogleSub ?? null,
            isBuild,
          });
          if (admission.ok) {
            freeTierAdmitted = true;
            freeTierSlotId = admission.slotId ?? null;
            if (freeTierSlotId) ensureFreeHeartbeat();
            return true;
          }
          freeTierRefusalCode = admission.code ?? null;
          freeTierRefusalMessage = admission.messageBn || FREE_TIER_UNAVAILABLE_MESSAGE_BN;
          return false;
        } catch {
          // Caps failure fails CLOSED: no admission, no fallback to
          // any other key (the pool is empty by construction).
          freeTierRefusalMessage = FREE_TIER_UNAVAILABLE_MESSAGE_BN;
          return false;
        }
      })();
    }
    return freeAdmissionPromise;
  };
  // B04-H1: created lazily only when a free slot actually exists and
  // cleared on every settle path (finishTurn/record/release) — the old
  // unconditional interval leaked on almost every turn, retaining the
  // whole request closure and firing forever on the 512MB instance.
  let freeHeartbeat: ReturnType<typeof setInterval> | null = null;
  const ensureFreeHeartbeat = (): void => {
    if (freeHeartbeat) return;
    freeHeartbeat = setInterval(() => { if (freeTierSlotId) touchFreeSlot(freeTierSlotId); }, 30_000);
    freeHeartbeat.unref?.();
  };
  const stopFreeHeartbeat = (): void => {
    if (freeHeartbeat) clearInterval(freeHeartbeat);
    freeHeartbeat = null;
  };
  let freeUsageRecorded = false;
  const recordFreeUsageOnce = async (tokens: number): Promise<void> => {
    stopFreeHeartbeat();
    if (!freeTierAdmitted || freeUsageRecorded) return;
    freeUsageRecorded = true;
    try {
      // slotId releases the concurrency slot (idempotent with the
      // route's settle-release); tokens charge the global budget.
      recordFreeTurnUsage({
        pairingId: req.pairingId ?? null,
        ip: req.clientIp ?? null,
        uid: turnGoogleSub ?? null,
        tokens: Math.max(0, Math.floor(tokens) || 0),
        ...(freeTierSlotId ? { slotId: freeTierSlotId } : {}),
      });
    } catch { /* accounting must never fail the turn */ }
  };
  // Slot release for settle paths that never reach a usage record
  // (unhandled error, empty casual reply). Idempotent.
  const releaseFreeSlotOnce = (): void => {
    stopFreeHeartbeat();
    if (freeTierSlotId) {
      try { releaseFreeSlot(freeTierSlotId); } catch { /* idempotent */ }
      freeTierSlotId = null;
    }
    req.freeTierSlotId = undefined;
  };
  if (isFreeTierConfigured() && freeTierEnabled()) {
    const clientKeys = reqUserKeys || reqKeys || [];
    // A legacy user FreeLLMAPI row is not a configured/usable own
    // key — it must not deny its owner the free lanes.
    const hasClientKeys = clientKeys.some((k) => Boolean(k && k.isActive && k.apiKey && k.provider !== 'freellmapi'));
    const hasStudioEnvKey = Boolean(cleanEnvKeyValue(process.env.GEMINI_API_KEY)) && !preferOnlyCustomKeys && isOwnerPairing(req.pairingId ?? null);
    // Owner orders 2026-12-14: signed-in non-owner with no USABLE
    // own keys = free lanes like keyless; key holder may opt in
    // (useFreeLanes toggle, default off) to free-first. Owner/admin
    // enter only with an explicit lane pin too; job/legacy never
    // enter; fencing applies on free turns.
    const useFreeLanesOptIn = req.useFreeLanes === true;
    const pinnedLaneCfg = preferredFreeLane ? freeProviderById(preferredFreeLane) : undefined;
    const explicitFreeLanePin = pinnedLaneCfg !== undefined
      && isFreeProviderLaneConfigured(pinnedLaneCfg);
    const preliminary = evaluateFreeTierEligibility({
      configured: true,
      pairingId: req.pairingId ?? null,
      ownerKey: turnOwnerKey,
      isOwner: isOwnerPairing(req.pairingId ?? null),
      isAdmin: false,
      hasConfiguredKeys: hasClientKeys || hasStudioEnvKey,
      hasUsableOwnKeys: hasStudioEnvKey, // client keys probed below (dead keys don't deny)
      useFreeLanesOptIn,
      explicitFreeLanePin,
      poolReadFailed: false,
      isJob: Boolean(req.jobId),
    });
    if (preliminary.eligible || useFreeLanesOptIn) {
      let hasConfiguredKeys = hasClientKeys || hasStudioEnvKey;
      let hasUsableOwnKeys = hasStudioEnvKey;
      // Client-sent keys count usable only if not known-dead
      // (disabled/cooldown in keyState) — B11-M1.
      for (const k of clientKeys) {
        if (!k?.isActive || !k.apiKey || k.provider === 'freellmapi') continue;
        // C11-M2: shape-invalid keys are not usable.
        const v = k.apiKey.trim();
        const shapeOk = k.provider === 'gemini' ? (v.startsWith('AIza') || v.startsWith('AQ.'))
          : k.provider === 'groq' ? v.startsWith('gsk_')
          : k.provider === 'openrouter' ? v.startsWith('sk-or-v1-') : v.length >= 8;
        if (!shapeOk) continue;
        const st = await getPersistedKeyState(k.provider, k.apiKey, turnGoogleSub ?? undefined).catch(() => null);
        if (!st || (st.status !== 'disabled' && st.cooldownUntil <= Date.now())) { hasUsableOwnKeys = true; break; }
      }
      let poolReadFailed = false;
      let isAdmin = false;
      try {
        const [configured, usable] = await Promise.all([
          hasAnyConfiguredRouterKey({
            ownerKey: turnOwnerKey,
            googleSub: turnGoogleSub ?? null,
          }),
          hasAnyRouterKey(undefined, turnOwnerKey, turnGoogleSub ?? null),
        ]);
        hasConfiguredKeys = hasConfiguredKeys || configured;
        hasUsableOwnKeys = hasUsableOwnKeys || usable;
      } catch {
        // KEY_POOL_READ_FAILED (or any probe failure): never free
        // tier; the normal path surfaces the honest pool error.
        poolReadFailed = true;
      }
      // Security audit 1: admin from the VERIFIED token profile too
      // (bearer-only admin with no slot identity must never enter
      // the free tier), not only the pairing slot.
      if (!poolReadFailed && req.idToken) {
        try {
          const profile = await verifyFirebaseIdToken(req.idToken);
          if (profile.uid === turnGoogleSub
            && roleForEmail(profile.email, profile.email_verified) === 'admin') {
            isAdmin = true;
          }
        } catch { /* stale token: slot identity below decides */ }
      }
      if (!poolReadFailed && turnGoogleSub && req.pairingId) {
        try {
          const identity = await getGoogleIdentity(req.pairingId);
          // Role counts only when the slot identity IS this turn's
          // verified account (a stale slot must not label the turn).
          isAdmin = isAdmin || (identity?.uid === turnGoogleSub && identity.role === 'admin');
        } catch {
          poolReadFailed = true; // fail closed, normal path errors honestly
        }
      }
      turnIsAdmin = isAdmin;
      freeLanePinConsent = explicitFreeLanePin
        && (isOwnerPairing(req.pairingId ?? null) || isAdmin);
      freeTierCandidate = evaluateFreeTierEligibility({
        configured: true,
        pairingId: req.pairingId ?? null,
        ownerKey: turnOwnerKey,
        isOwner: isOwnerPairing(req.pairingId ?? null),
        isAdmin,
        hasConfiguredKeys,
        hasUsableOwnKeys,
        useFreeLanesOptIn,
        explicitFreeLanePin,
        poolReadFailed,
        isJob: Boolean(req.jobId),
      }).eligible;
    }
  }
  // C04-M8: resolved admin flag joins the identity (replace, not mutate).
  if (turnIsAdmin) {
    updateTurnIdentity({ ownerKey: turnOwnerKey, googleSub: turnGoogleSub, isOwnerOrAdmin: true });
  }
  if (!freeTierCandidate && !req.freeTierSlotId) stopFreeHeartbeat();
  if (req.freeTierSlotId && !freeTierCandidate) {
    // Route admitted but orchestrator eligibility differs: release
    // the slot immediately instead of holding it during an own-key turn.
    // C04-L2: clear the field so the heartbeat can never touch a
    // released (potentially reused) slot id again.
    try { releaseFreeSlot(req.freeTierSlotId); } catch { /* idempotent */ }
    req.freeTierSlotId = undefined;
    stopFreeHeartbeat();
  }
  const messages = Array.isArray(rawMessages) ? rawMessages : [];
  const promptFallback = req.resumeCheckpoint?.prompt || '';
  const initialPromptPreview = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!isRecord(m)) continue;
      if (typeof m.content === 'string' && m.content.trim()) return m.content;
      if (typeof m.text === 'string' && m.text.trim()) return m.text;
      if (Array.isArray(m.parts)) {
        const joined = m.parts.map((p) => (isRecord(p) && typeof p.text === 'string' ? p.text : (typeof p === 'string' ? p : ''))).join('\n');
        if (joined.trim()) return joined;
      }
    }
    return promptFallback;
  })();

  // B04-M7: validate checkpoint ownership BEFORE createActiveTurn +
  // turn-start save overwrite that session's checkpoint file. A turn
  // that does not own the prior checkpoint must not destroy the real
  // owner's saved progress before being refused the resume.
  if (priorCheckpointAtEntry
    && priorCheckpointAtEntry.turnId !== (req.turnId ?? req.resumeCheckpoint?.turnId)
    && !(priorCheckpointAtEntry.googleSub && turnGoogleSub && priorCheckpointAtEntry.googleSub === turnGoogleSub)
    && !ownerMatches(priorCheckpointAtEntry.ownerKey, turnOwnerKey)) {
    stopFreeHeartbeat();
    releaseImportUse?.();
    throw new Error('এই চ্যাটটি অন্য ব্রাউজার বা অ্যাকাউন্টের — সেই অ্যাকাউন্ট দিয়ে সাইন ইন করুন, অথবা নতুন চ্যাট শুরু করুন। — This chat belongs to another browser or account.');
  }

  // C04-H2/C04-M6: a quarantined session's zombie may still write —
  // direct starts refuse as already-running (job pump re-queues;
  // detached starts queue in admission instead of reaching here).
  if (isTurnSessionQuarantined(effectiveSessionId) && !req.turnSlotHeld) {
    stopFreeHeartbeat();
    releaseImportUse?.();
    throw new Error('A turn is already running for this session (previous turn is still settling); wait for it to finish or stop it before starting another.');
  }
  let activeTurn: ActiveTurn;
  try {
    activeTurn = createActiveTurn({
    sessionId: effectiveSessionId,
    ownerKey: turnOwnerKey,
    jobId: req.jobId,
    mode,
    prompt: initialPromptPreview,
    selectedModel,
    preferredProvider,
    developerPersona,
    customSystemInstruction,
    outputFormat,
    multiAgent,
    coderEngine: req.coderEngine,
    origin: req.origin,
    preferOnlyCustomKeys,
    stickyKeyId: reqStickyKeyId,
    freeTier: req.freeTier === true || Boolean(req.freeTierSlotId) || freeTierCandidate,
    useFreeLanes: req.useFreeLanes,
    preferredFreeLane: req.preferredFreeLane ?? undefined,
    turnId: req.turnId ?? req.resumeCheckpoint?.turnId,
    initialFailedApis: req.resumeCheckpoint?.failedApis,
    initialModifiedFiles: req.resumeCheckpoint?.modifiedFiles,
    initialActionSteps: req.resumeCheckpoint?.actionSteps,
    initialActivityLogs: req.resumeCheckpoint?.activityLogs,
    initialCommittedText: req.resumeCheckpoint?.committedText,
    });
  } catch (err) {
    // A04-H1: TURN_ALREADY_RUNNING (duplicate send) must not leak the
    // import-clone in-use mark.
    stopFreeHeartbeat();
    releaseImportUse?.();
    throw err;
  }
  const turnId = activeTurn.record.turnId;
  if (req.freeTierSlotId) ensureFreeHeartbeat();

  // BVF plan §5 step 5 (2026-12-06): memory instrumentation FIRST —
  // the 04:08 double-break + proxy 502 left no memory evidence, so log
  // RSS/heap at turn start and (in finishTurn below) at turn finish.
  // The tag carries turn/session/mode so a turn's memory delta is
  // greppable from the Render log alone.
  logTurnMemory('started', turnId, effectiveSessionId, `mode=${mode}`);

  // F5a: persist the live turn's resolved uid into the checkpoint
  // record at turn start — and persist the record itself immediately —
  // so a restart mid-turn resumes under this verified uid instead of
  // the frozen pairing slot. The uid is written on every turn start
  // (null when the turn resolved none), so a stale checkpointed uid
  // can never outlive the turn that verified it. The await is safe:
  // saveTurnCheckpoint never throws (a failed write only warns).
  // Side benefit: a turn interrupted before its first sync now has a
  // checkpoint at all — previously it left no record on disk.
  activeTurn.record.googleSub = turnGoogleSub;
  await saveTurnCheckpoint(activeTurn.record);

  // Browser reload/close ONLY detaches the SSE viewer — it NEVER cancels
  // the turn. Explicit Stop / Take over cancels via /api/gemini/cancel or
  // /api/jobs/:id/cancel.
  attachTurnSubscriber(activeTurn, res, { replayState: Boolean(req.resumeFromRestart) });

  const sendEvent = (data: Record<string, unknown>) => {
    emitTurnEvent(activeTurn, data);
  };

  let finalized = false;
  const finishTurn = async (outcome: {
    status: 'done' | 'exhausted' | 'error' | 'cancelled';
    doneFiles?: string[];
    pendingFiles?: string[];
    failedFiles?: string[];
    finalError?: string;
    isAuthError?: boolean;
    isExhausted?: boolean;
  }) => {
    if (finalized) return;
    finalized = true;
    stopFreeHeartbeat();
    // BVF plan §5 step 5: turn-finish memory line — the matching half
    // of the turn-start line above. Logged before finalize so the line
    // exists even if finalization itself fails.
    logTurnMemory('finished', turnId, effectiveSessionId, `status=${outcome.status}`);
    // R2-P3-S01-L2: clear this turn's cancel flags BEFORE awaiting the
    // final save — finalize frees the session slot before its save
    // settles, so a clear afterwards could wipe a Stop aimed at the
    // next turn. The conditional clear also covers a newer turn that
    // registered while this turn was finishing.
    clearTurnCancellationForFinishedTurn(sessionId, turnId, req.jobId);
    await finalizeActiveTurn(activeTurn, outcome);
    // R2-P3-S09-M5: release the import-clone in-use mark. (The old
    // unconditional cancel-flag clears that stood here are subsumed
    // by the conditional clearTurnCancellationForFinishedTurn above.)
    releaseImportUse?.();
  };

  // A fresh turn starts un-cancelled — a previous turn's stop must never
  // leak into this one. R2-P2-S01-H1: only flags that predated this
  // turn's entry are cleared; a cancel that landed during identity
  // resolution / checkpoint save was aimed at this turn, so finalise
  // as cancelled now instead of wiping it and running to completion.
  if (clearStaleTurnCancellation(sessionId, turnId, req.jobId, cancelSnapshotAtEntry)) {
    const stopNote = '⏹ Turn stopped — you took over the browser.';
    sendEvent({ type: 'done', fullText: stopNote, cancelled: true });
    await finishTurn({ status: 'cancelled' });
    return;
  }
  // Same for the parallel build: a fresh turn may run its parallel coders
  // once, even if a previous turn already did.
  clearParallelBuildForSession(sessionId);
  // Same for the serial-path scaffold stash: a fresh turn re-notes its own
  // plan; a previous turn's stashed plan must never leak into this one.
  clearSerialScaffoldPlan(sessionId);

  // F5a: a resumed turn must never silently run under a stale/empty slot
  // and report NO_PROVIDER_KEYS while the user is signed in. When no
  // identity could be resolved at resume time (no checkpointed uid and
  // the frozen pairing slot now reads empty) AND no fallback key exists
  // (env / JSON stores — the pool is unreachable without a uid, and
  // hasAnyRouterKey with a null uid reads exactly those stores, the
  // same predicate the gate uses), the turn would hit the gate's
  // NO_PROVIDER_KEYS with certainty — so fail it here with the honest
  // cause instead. The checkpoint finalizes as an error, so the user
  // sees the real reason and the turn is not retried as 'running' on
  // the next restart. When a fallback key DOES exist the turn proceeds
  // (signed-out resumes keep working).
  if (req.resumeFromRestart && !turnGoogleSub) {
    let hasFallbackKey = true;
    try {
      hasFallbackKey = await hasAnyRouterKey(undefined, turnOwnerKey, null);
    } catch {
      // Key-store read failure: do not block the resume on it — the
      // gate surfaces the honest pool-read error downstream.
      hasFallbackKey = true;
    }
    if (!hasFallbackKey) {
      const identityMsg = 'Could not resolve your Google sign-in for this resumed turn, and no other API keys are configured — please sign in again (or add a key in the Keys tab) and retry.';
      console.error(`[turn-identity] Resumed turn ${turnId} for session ${effectiveSessionId} has no resolvable identity and no fallback keys; failing honestly instead of NO_PROVIDER_KEYS.`);
      sendEvent({ type: 'error', error: identityMsg });
      await finishTurn({ status: 'error', finalError: identityMsg });
      return;
    }
  }

  if (messages.length === 0 && !req.resumeCheckpoint) {
    const emptyMsg = "অনুগ্রহ করে একটি বৈধ প্রম্পট বা মেসেজ পাঠান (messages array is empty or missing)।";
    sendEvent({
      type: "error",
      error: emptyMsg
    });
    await finishTurn({ status: 'error', finalError: emptyMsg });
    return;
  }

  try {
  // Per-turn usage ledger (token/request transparency) + the final assistant
  // text (saved to server chat history before ending).
  const usageLedger = newTurnUsage(effectiveSessionId);
  let finalAssistantText = '';
  const userKeys = reqUserKeys || reqKeys || [];
  const systemOptions: SystemInstructionOptions = {
    developerPersona,
    customSystemInstruction,
    outputFormat,
    // Free tier: single coder, no planner/parallel team (R04 §5).
    multiAgent: freeTierCandidate ? false : multiAgent,
    sessionId,
  };
  // STEP 8 (P1): isFirstBuildOfSession is snapshotted once per task turn
  // right before the agent loop (alongside parallel persona/memory/secrets
  // preloads) so direct commands, build cache hits, and casual turns never
  // pay for an extra disk check, while retries within the turn still use
  // the pre-loop snapshot.
  const rawSelectedModel = selectedModel && selectedModel !== 'Default' && selectedModel !== 'auto'
    ? selectedModel.trim()
    : null;
  // R2P2 S04 M1: shared admissibility gate — an expired
  // time-limited free selection is dropped like a paid/retired one,
  // instead of being attempted first on every turn past its window.
  const safeSelectedModel = rawSelectedModel && isExplicitModelAdmissible(rawSelectedModel)
    ? rawSelectedModel
    : null;
  const selectedProvider = safeSelectedModel ? providerOf(safeSelectedModel) : null;
  // R2-P3-S04-M2: derive from the SAFE selection only — deriving from
  // rawSelectedModel turned a dropped inadmissible selection (e.g. the
  // expired Muse Ember id) into an explicit gemini-3.8-flash primary.
  const explicitGeminiModel = explicitGeminiModelForSelection(safeSelectedModel);

  const sessionPreviewTarget = sessionId
    ? `projects/${projectDirStem(sessionId)}/index.html`
    : 'projects/index.html';
  
  // Merge server-stored chat history (memory): if the client sent only the
  // new message, prepend the stored conversation so the agent continues where
  // it stopped. The stored shape ({role, text}) is accepted by the sanitizer.
  let messagesForHistory = messages;
  if (messages.length <= 1 && sessionId) {
    try {
      const stored = await loadChat(sessionId);
      if (stored && stored.messages.length > 0) {
        messagesForHistory = [...stored.messages.map((m) => ({ role: m.role, parts: [{ text: m.text }] })), ...messages];
      }
    } catch { /* stored history unavailable — continue with client history */ }
  }

  // STEP 3 (P0): cap the history the model sees to the last
  // HISTORY_WINDOW_TURNS turns (default 12) — the client sends the whole
  // conversation every turn and the stored session is only capped at 500
  // messages, so without this input tokens grew LINEARLY with session
  // length on every round. `recentMessages` feeds BOTH loops below (the
  // Gemini loop via `history`, the OpenAI-compatible loop via
  // `messagesForModel`); the sanitizer / converter hard-cap again as a
  // second line of defence. The rolling summary of the dropped turns is
  // prepended after the intent gate (only turns that reach a model loop
  // pay for a summary call — casual turns send no history at all).
  const { recent: recentMessages, dropped: droppedMessages } = splitHistoryWindow(messagesForHistory);
  let messagesForModel: unknown[] = recentMessages;

  // Extract and sanitize messages once
  const initialSanitized = prepareGeminiHistoryAndLastMessage(messagesForModel);
  let history = initialSanitized.history;
  const initialLastMessage = initialSanitized.lastMessage;
  let lastMessage = initialLastMessage;

  // --- Repo-work mode (R1, 2026-12-07) -------------------------------------
  // A repo-work request ("owner/repo" + issue #N or task) runs the
  // dedicated flow (import → issue → code change → build/tests →
  // publish → PR) and ends the turn here — it must never be answered
  // casually or as a Tier-0 direct command, and the intent gate below
  // must never see it. Detection is parseRepoWorkRequest plus the
  // trigger gate (an issue number, a github.com URL, or a work verb —
  // a bare mention of a repo is not a request). An interrupted run
  // resumes from its checkpoint on boot resume (resumeFromRestart,
  // same prompt re-driven) or on an explicit "Continue": completed
  // phases are skipped, and the publish step is never re-run for a
  // 'pushed' / 'pr-opened' state.
  //
  // Part A explicit entry point: the Keys tab "Connect repo" button
  // sends structured req.repoWork ({ repo, issueNumber?, task }) with
  // the turn. It is validated here (validateExplicitRepoWorkRequest)
  // and, when present, it IS the request: the free-text parse of the
  // message is never consulted, so the button never depends on prompt
  // parsing. A malformed explicit request is captured, not thrown
  // here — it becomes the turn's repo-work error inside the try
  // below (error event + finishTurn), never an unhandled throw that
  // would kill the turn without reporting.
  let explicitRepoWork: ReturnType<typeof validateExplicitRepoWorkRequest> | null = null;
  let explicitRepoWorkError: Error | null = null;
  if (req.repoWork !== undefined) {
    try {
      explicitRepoWork = validateExplicitRepoWorkRequest(req.repoWork);
    } catch (err: unknown) {
      explicitRepoWorkError = err instanceof Error ? err : new Error(String(err));
    }
  }
  const repoWorkParsed = explicitRepoWork ?? parseRepoWorkRequest(initialLastMessage);
  const repoWorkIsTrigger = !!explicitRepoWork || !!explicitRepoWorkError || (!!repoWorkParsed
    && (repoWorkParsed.issueNumber !== undefined
      || /github\.com\//i.test(initialLastMessage)
      || REPO_WORK_TRIGGER_RE.test(initialLastMessage)));
  const existingRepoWork = (repoWorkIsTrigger || req.resumeFromRestart || REPO_WORK_CONTINUE_RE.test(initialLastMessage))
    ? await loadRepoWorkCheckpoint(effectiveSessionId, req.pairingId ?? null)
    : null;
  // H1 (pass3 S09): a 'failed' checkpoint WITH the publish marker is
  // a resumable publish failure, not a terminal run — excluding it
  // here made the identical re-request start fresh, overwrite the
  // marker, and wedge the branch forever.
  const existingResumable = !!existingRepoWork
    && existingRepoWork.phase !== 'done'
    && (existingRepoWork.phase !== 'failed'
      || isResumableRepoWorkPublishFailure(existingRepoWork));
  const repoWorkResume = !repoWorkParsed && existingResumable
    && (req.resumeFromRestart || REPO_WORK_CONTINUE_RE.test(initialLastMessage));
  // H3: same repo is NOT enough to resume — the new request must
  // match the checkpointed run (same issue / same task / continue),
  // otherwise the new task was silently discarded and the old change
  // published as its answer.
  const repoWorkSameRepo = !!repoWorkParsed && existingResumable
    && repoWorkRequestMatchesCheckpoint(repoWorkParsed, existingRepoWork as RepoWorkState);
  const repoWorkPullUrl = !explicitRepoWork && hasRepoWorkPullUrl(initialLastMessage)
    && REPO_WORK_TRIGGER_RE.test(initialLastMessage);
  if (repoWorkIsTrigger || repoWorkResume || repoWorkPullUrl) {
    const resumeState = (repoWorkSameRepo || repoWorkResume) ? existingRepoWork : null;
    // On a resume the CHECKPOINT is the truth of the in-flight run
    // (its task/issue/branch describe the change already made); a
    // fresh request uses the parsed values.
    const targetRepo = (resumeState?.repo ?? repoWorkParsed?.repo ?? '').trim();
    const targetIssue = resumeState ? resumeState.issueNumber : repoWorkParsed?.issueNumber;
    const targetTask = (resumeState?.task ?? repoWorkParsed?.task ?? '').trim();
    try {
      // A malformed explicit (button) request fails the turn loudly
      // here — inside the repo-work error path — never silently.
      if (explicitRepoWorkError) throw explicitRepoWorkError;
      if (repoWorkPullUrl && !repoWorkParsed) {
        throw new Error('Pull-request লিংক থেকে repo-র কাজ শুরু করা যায় না — repo (owner/repo) আর issue নম্বর বা কাজের বিবরণ দিন, পরিবর্তনটি নতুন draft PR হিসেবে খুলবে। — Repo-work cannot start from a pull-request URL.');
      }
      // Gate 1 — owner-only (isOwnerKey on the turn's owner key).
      if (!isOwnerKey(turnOwnerKey)) {
        throw new Error(freeTierCandidate ? 'ফ্রি সার্ভিসে GitHub repo-তে কাজ করা যাবে না — নিজের key যোগ করে owner হিসেবে চেষ্টা করুন।' : 'GitHub repo-তে কাজ শুধু মালিকের ব্রাউজার থেকে করা যায় — এই ব্রাউজারটি মালিকের নয়।');
      }
      // Gate 2 — allow-list, via the SAME read path the MCP call-time
      // gate uses. No uid / empty list / unlisted repo fails CLOSED.
      if (!targetRepo) {
        throw new Error('Repo-র কাজের জন্য repo (owner/repo) দরকার — এই বার্তা থেকে পড়া যায়নি। — Repo-work needs a repo.');
      }
      const allowedRepos = await resolveGitHubAllowedRepos(turnGoogleSub ?? null).catch(() => [] as string[]);
      if (!allowedRepos.includes(targetRepo.toLowerCase())) {
        throw new Error(`Repo-র কাজ বন্ধ: ${targetRepo} GitHub allow-list-এ নেই। Keys → MCP Servers (GitHub)-এ যোগ করুন। — Repo-work refused: not in the GitHub allow-list.`);
      }
      if (!targetTask) {
        throw new Error('Repo-র কাজের জন্য কাজের বিবরণ বা issue নম্বর দরকার। — Repo-work needs a task or issue number.');
      }
      // Gate 3 — the push branch is never main/master (derive +
      // guard at the call site, before any work starts). On a resume
      // the checkpointed branch is the truth (derivation is
      // deterministic, so a fresh derive would match it anyway).
      const repoWorkBranch = resumeState?.branch ?? deriveRepoWorkBranch(targetRepo, targetIssue, targetTask);
      if (isProtectedBranch(repoWorkBranch)) {
        throw new Error(`Repo-র কাজ বন্ধ: "${repoWorkBranch}" branch-টি সুরক্ষিত। — Repo-work refused: protected branch.`);
      }
      // The publish module is built in parallel (R2) — load it BEFORE
      // any work starts, and fail LOUDLY if it is missing, so the turn
      // never does the work and then silently skips the push/PR.
      const publishModule = await loadRepoWorkPublish();
      // M5 preflight: everything publish needs, checked BEFORE the
      // clone/coder work — one identity (gate uid === publish uid),
      // GitHub MCP enabled, and a stored GitHub token for this
      // pairing. A run that can never publish fails in milliseconds
      // with the real reason, not after verify. Skipped when the
      // resumed run already pushed/opened its PR (nothing to publish).
      const needsPublish = !(resumeState
        && (resumeState.phase === 'pr-opened' || resumeState.phase === 'pushed'));
      if (needsPublish) {
        if (!turnGoogleSub) {
          throw new Error('Repo-র কাজ বন্ধ: আগে Google দিয়ে সাইন ইন করুন — প্রকাশের জন্য যাচাই করা পরিচয় দরকার। — Repo-work refused: sign in with Google first.');
        }
        const publishUid = await googleUidForPairing(req.pairingId ?? null).catch(() => null);
        if (publishUid !== turnGoogleSub) {
          throw new Error('Repo-র কাজ বন্ধ: এই ব্রাউজারের সাইন ইন মিলছে না — আবার সাইন ইন করে অনুরোধটি পাঠান। — Repo-work refused: sign-in mismatch.');
        }
        const mcpEnabled = await isMcpServerEnabledForUser(turnGoogleSub, GITHUB_MCP_DEF).catch(() => false);
        if (!mcpEnabled) {
          throw new Error('Repo-র কাজ বন্ধ: আপনার অ্যাকাউন্টে GitHub MCP বন্ধ আছে — Keys → MCP Servers (GitHub) থেকে চালু করুন। — Repo-work refused: GitHub MCP disabled.');
        }
        const mcpToken = await resolveGitHubMcpToken(req.pairingId ?? null).catch(() => null);
        if (!mcpToken) {
          throw new Error('Repo-work refused: GitHub is not connected for this browser — connect GitHub (OAuth or a personal access token) in Keys, then re-send the request.');
        }
      }
      if (existingRepoWork
        && existingResumable
        && !resumeState) {
        // H3: abandoning covers a different repo AND a different task
        // on the same repo — always named, never silent.
        sendEvent({ type: 'action', action: `Repo-work: abandoning the interrupted ${existingRepoWork.repo} run (phase '${existingRepoWork.phase}', task: ${existingRepoWork.task.slice(0, 80)}) for this new request.` });
      } else if (resumeState && repoWorkParsed) {
        sendEvent({ type: 'action', action: `Repo-work: resuming the interrupted ${resumeState.repo} run (phase '${resumeState.phase}', task: ${resumeState.task.slice(0, 80)}).` });
      }
      const deps = buildRepoWorkStepDeps({
        sessionId: effectiveSessionId,
        pairingId: req.pairingId ?? null,
        googleSub: turnGoogleSub ?? null,
        jobId: req.jobId,
        sendEvent,
        publishModule,
        // M4: Stop must stop the flow — checked before every phase
        // and immediately before publish.
        // M3: include turnId — a turn-id-only cancel was invisible.
        isCancelled: () => isTurnCancelledFor({ sessionId: effectiveSessionId, jobId: req.jobId, turnId }),
      });
      const finalState = await runRepoWorkFlow(
        {
          sessionId: effectiveSessionId,
          pairingId: req.pairingId ?? null,
          googleSub: turnGoogleSub ?? null,
          repo: targetRepo,
          ...(targetIssue !== undefined ? { issueNumber: targetIssue } : {}),
          task: targetTask,
          branch: repoWorkBranch,
          baseBranch: resumeState?.baseBranch ?? 'main',
          baseBranchKnown: resumeState?.baseBranchKnown ?? false,
          resumed: resumeState,
        },
        deps,
      );
      const summaryText = repoWorkSummaryText(finalState);
      finalAssistantText = summaryText;
      sendEvent({ type: 'text', text: summaryText });
      sendEvent({ type: 'done', fullText: summaryText, model: 'repo-work', direct: false, apiCalls: 0 });
      await saveChatTurn(effectiveSessionId, initialLastMessage, summaryText).catch(() => {});
      if (sessionId) {
        recordChatTurn(sessionId, { userText: initialLastMessage, assistantText: summaryText }, { ownerKey: turnOwnerKey, googleSub: turnGoogleSub }).catch(() => {});
      }
      const totals = usageTotals(usageLedger);
      recordTurnUsage(effectiveSessionId, totals, usageLedger.startedAt);
      sendEvent({ type: 'usage_summary', usage: totals });
      await finishTurn({
        status: finalState.phase === 'done' || finalState.phase === 'pushed' ? 'done' : 'error',
        finalError: finalState.phase === 'done' || finalState.phase === 'pushed'
          ? undefined
          : (finalState.error || `Repo-work stopped at phase '${finalState.phase}'.`),
      });
      return;
    } catch (err: unknown) {
      const msg = `Repo-work failed: ${scrubKeyMaterial(errMsgText(err, 'unknown error')).slice(0, 500)}`;
      sendEvent({ type: 'error', error: msg });
      finalAssistantText = msg;
      await saveChatTurn(effectiveSessionId, initialLastMessage, msg).catch(() => {});
      const totals = usageTotals(usageLedger);
      recordTurnUsage(effectiveSessionId, totals, usageLedger.startedAt);
      sendEvent({ type: 'usage_summary', usage: totals });
      await finishTurn({ status: 'error', finalError: msg });
      return;
    }
  }

  // (STEP 17: vision moved below — after the intent gate — so casual and
  // direct-command turns with an image never pay for a description.)
  // --- Tier 0: rule-based direct commands (zero model calls) ---------------
  // Deterministic commands (show file / list files / git status / search)
  // run as code and go straight to the UI — the model is never involved.
  const direct = matchDirectCommand(initialLastMessage, sessionId, req.origin);
  // Free tier: Tier-0 direct commands obey the same allowlist as the
  // loop (no direct browser open, git, rag/vector, or API-directory
  // tools). Local read-only listings + deterministic session edits +
  // allowlisted file tools still serve at zero model cost; anything
  // else falls through to the restricted task turn.
  if (direct && (!freeTierCandidate || direct.kind === 'local' || direct.kind === 'edit' || isFreeTierToolAllowed(direct.tool))) {
    try {
      let resultText = '';
      let servedFromCache = false;
      if (direct.kind === 'local') {
        resultText = await runLocalDirectCommand(direct.tool, sessionId, req.pairingId ?? null);
      } else if (direct.kind === 'edit') {
        // Deterministic file edit (Step 14): exact string op on a known
        // file — no model call, never cached (it is a write).
        resultText = await applyDirectEdit(direct);
      } else if (direct.kind === 'browser') {
        // Direct "open in browser": start a live session + goto, nothing
        // else — no model call, no omo_coordinate, no file edits, no
        // rebuild. The live_browser event tells the frontend to switch to
        // the Browser tab (same event the agent loop emits for browser_*
        // tools). The reply is a short confirmation in the user's language.
        // R2 S01 H-1: thread the pairing — a direct browser open is still
        // a turn for this caller, and its tools must enforce ownership.
        // R2 L-3 note: this Tier-0 open has no drive budget and no model
        // loop after it — it IS the turn — so there is no budget step to
        // count here (unlike the browser-work pre-turn goto, which seeds
        // browserWorkPreTurnDriveSteps for the loop that follows).
        const browserExecCtx: ToolExecutionContext = { sessionId, pairingId: req.pairingId ?? null, googleSub: turnGoogleSub ?? null };
        const browserResult: unknown = await executeServerTool('browser_goto', direct.args, (a) => { sendEvent({ type: 'action', action: a }); }, browserExecCtx);
        const isBn = /[\u0980-\u09FF]/.test(initialLastMessage);
        const targetUrl = strField(direct.args, 'url') || '';
        if (isRecord(browserResult) && typeof browserResult.liveSessionId === 'string' && browserResult.liveSessionId) {
          sendEvent({ type: 'live_browser', sessionId: browserResult.liveSessionId, url: (typeof browserResult.liveSessionUrl === 'string' ? browserResult.liveSessionUrl : '') || targetUrl, ...(browserResult.createdOnSecondary === true ? { createdOnSecondary: true } : {}) });
        }
        if (isRecord(browserResult) && browserResult.error) {
          resultText = isBn
            ? `⚠️ ব্রাউজারে খুলতে পারিনি: ${errMsgText(browserResult.error).slice(0, 300)}`
            : `⚠️ Could not open in the browser: ${errMsgText(browserResult.error).slice(0, 300)}`;
        } else {
          resultText = isBn
            ? `✅ ব্রাউজার ট্যাবে খোলা হয়েছে: ${targetUrl}`
            : `✅ Opened in the Browser tab: ${targetUrl}`;
        }
      } else {
        // L5: thread the session so the file fingerprint validates
        // against the session file the read actually read, not the
        // repo-root file of the same bare name.
        const cached = await getCachedToolResult(direct.tool, direct.args, ownerKeyForPairing(req.pairingId ?? null), sessionId);
        if (cached.hit) {
          servedFromCache = true;
          resultText = formatDirectResult(direct.tool, cached.result);
        } else {
          // R2 S01 H-1: thread the pairing — a direct tool call runs for
          // this caller, so its file tools must enforce ownership.
          // R2-P3-S20-L4: fingerprint BEFORE the run so a file changed
          // during it is not cached as fresh against the old result.
          const preRunFingerprint = await captureDirectToolFingerprint(direct.tool, direct.args, sessionId);
          const result = await executeServerTool(direct.tool, direct.args, (a) => { sendEvent({ type: 'action', action: a }); }, { sessionId, pairingId: req.pairingId ?? null, googleSub: turnGoogleSub ?? null });
          await setCachedToolResult(direct.tool, direct.args, result, ownerKeyForPairing(req.pairingId ?? null), sessionId, preRunFingerprint);
          resultText = formatDirectResult(direct.tool, result);
        }
      }
      usageLedger.directServed = true;
      addToolCall(usageLedger, servedFromCache);
      sendEvent({ type: 'action', action: direct.label + (servedFromCache ? ' (cached)' : '') });
      sendEvent({ type: 'text', text: resultText });
      finalAssistantText = resultText;
      sendEvent({ type: 'done', fullText: resultText, direct: true, apiCalls: 0, model: null });
      await saveChatTurn(effectiveSessionId, initialLastMessage, finalAssistantText || '(direct command)').catch(() => {});
      await createVersion(effectiveSessionId, initialLastMessage).catch(() => {});
      const totals = usageTotals(usageLedger);
      recordTurnUsage(effectiveSessionId, totals, usageLedger.startedAt);
      sendEvent({ type: 'usage_summary', usage: totals });
      await finishTurn({ status: 'done' });
      return;
    } catch (err: unknown) {
      const errText = `Direct command failed: ${errMsgText(err, 'Unknown error').slice(0, 200)}`;
      sendEvent({ type: 'error', error: errText });
      await saveChatTurn(effectiveSessionId, initialLastMessage, '(direct command)').catch(() => {});
      const totals = usageTotals(usageLedger);
      recordTurnUsage(effectiveSessionId, totals, usageLedger.startedAt);
      sendEvent({ type: 'usage_summary', usage: totals });
      await finishTurn({ status: 'error', finalError: errText });
      return;
    }
  }

  // BROWSER WORK — "open the browser and use site X to do Y" (e.g.
  // "ব্রাউজার খুলে গুগল এআই স্টুডিওকে প্রম্পট দিয়ে ওয়েবসাইট বানাও"):
  // the work happens IN the browser, not in Nexus's own build pipeline.
  // The browser is opened FIRST (deterministically, before any model
  // call), then the turn runs the normal agent loop with a browser-work
  // system instruction (no omo_coordinate, no file writes). Pure
  // navigation is already handled by the Tier-0 direct path above, and
  // plain build requests never match matchBrowserWork, so they are
  // unaffected. A failed browser open ends the turn with a plain-words
  // error — it must NOT fall through to the build pipeline, which would
  // silently do the wrong thing.
  // ANY-SITE (2026-11-29): resolveBrowserWork also handles UNKNOWN site
  // names (web search → URL, else a search-results page) — a clear
  // browser-work request never falls through to the build pipeline just
  // because the site is not in the known list.
  // Free tier has no browser tools (R04 §5): never open a live
  // browser session for a free candidate — the turn runs as a normal
  // restricted task turn and the free-tier note explains the limit.
  const browserWork = freeTierCandidate ? null : await resolveBrowserWork(initialLastMessage);
  let browserWorkLiveSessionId: string | undefined;
  // R2 L-3: the deterministic pre-turn open is one drive step. The
  // drive gate counts model-loop tool calls only, so without this the
  // "n/40 browser actions" progress started at 0/40 with the tab
  // already open. Seeded into the loop's execCtx below (the budget
  // itself still starts when the loop starts).
  let browserWorkPreTurnDriveSteps = 0;
  if (browserWork) {
    const isBn = /[\u0980-\u09FF]/.test(initialLastMessage);
    try {
      // R3 S01 M-5 (carried): the pre-turn goto ran without a pairing, so
// the live session was claimed for 'legacy' — the real caller could
// not watch its own tab, and a cookie-less caller could drive it.
// Thread the turn's pairing like the direct-command path above.
const bwCtx: ToolExecutionContext = { sessionId, pairingId: req.pairingId ?? null, googleSub: turnGoogleSub ?? null };
      const gotoResult: unknown = await executeServerTool('browser_goto', { url: browserWork.url }, (a) => { sendEvent({ type: 'action', action: a }); }, bwCtx);
      const liveSessionId = isRecord(gotoResult) ? strField(gotoResult, 'liveSessionId') : undefined;
      if (!isRecord(gotoResult) || gotoResult.error || !liveSessionId) {
        throw new Error((isRecord(gotoResult) ? errMsgText(gotoResult.error) : '') || 'live browser session could not be started');
      }
      browserWorkLiveSessionId = liveSessionId;
      browserWorkPreTurnDriveSteps = 1; // R2 L-3: the open counts as one drive step (see above)
      sendEvent({ type: 'live_browser', sessionId: browserWorkLiveSessionId, url: strField(gotoResult, 'liveSessionUrl') || browserWork.url, ...(isRecord(gotoResult) && gotoResult.createdOnSecondary === true ? { createdOnSecondary: true } : {}) });
      const openedNote = browserWork.resolvedVia === 'search-page'
        ? (isBn ? `🌐 ব্রাউজার খোলা হয়েছে: ${browserWork.site}-এর সার্চ পেজ — ঠিক সাইটটা খুঁজে সেখানেই কাজ করছি।` : `🌐 Live browser opened: search page for ${browserWork.site} — finding the right site and working there.`)
        : browserWork.resolvedVia === 'guess'
          ? (isBn ? `🌐 ব্রাউজার খোলা হয়েছে: ${browserWork.site} (${browserWork.url}) — ঠিকানাটা নাম থেকে আন্দাজ করা হয়েছে, ঠিক সাইট কিনা দেখে নিচ্ছি।` : `🌐 Live browser opened: ${browserWork.site} (${browserWork.url}) — address guessed from the name, checking it is the right site.`)
          : browserWork.resolvedVia === 'search'
          ? (isBn ? `🌐 ব্রাউজার খোলা হয়েছে: ${browserWork.site} (${browserWork.url}) — সেখানেই কাজ করছি।` : `🌐 Live browser opened: ${browserWork.site} (${browserWork.url}) — working there now.`)
          : (isBn ? `🌐 ব্রাউজার খোলা হয়েছে: ${browserWork.site} — সেখানেই কাজ করছি।` : `🌐 Live browser opened: ${browserWork.site} — working there now.`);
      sendEvent({ type: 'action', action: openedNote });
      systemOptions.browserWork = { site: browserWork.site, url: browserWork.url, task: browserWork.action };
      lastMessage += `\n\n[BROWSER-WORK TURN — the live browser is ALREADY OPEN at ${browserWork.url} (${browserWork.site}). Do the requested work IN that browser with the browser_* tools. Do NOT call omo_coordinate and do NOT write any workspace files.]`;
      if (browserWork.resolvedVia === 'search-page') {
        lastMessage += `\n[The site was NOT found directly — the browser opened the search-results page for "${browserWork.site}" instead. Your FIRST step is to open the right result from that page, then do the task there. If no result looks like the right site, say so plainly and stop.]`;
      } else if (browserWork.resolvedVia === 'guess') {
        lastMessage += `\n[The site address was GUESSED from its name (${browserWork.url}) — the web search knew the name but did not return the official homepage. Check the opened page carefully: if it is clearly the WRONG site, search again once from the browser, then tell the user plainly if it still looks wrong.]`;
      } else if (browserWork.resolvedVia === 'search') {
        lastMessage += `\n[The site URL came from a web search for "${browserWork.site}" — if the opened page is clearly the WRONG site, search again once from the browser, then tell the user plainly if it still looks wrong.]`;
      }
      // VISION-IN-THE-LOOP: show the model the just-opened page once, so
      // its first action is decided from what is visible (fail-soft — a
      // missing view never blocks the turn). Item 1: the aria snapshot
      // rides along so the first click can use a ref; Item 3: a login
      // page is described from live-tab DOM text, never a screenshot.
      try {
        // BRW-M6: as in the post-action loop above — a sign-in page at
        // a non-login URL must be caught from its page text before any
        // screenshot is sent to vision.
        let isLoginOpen = isLoginPage(browserWork.url);
        let prefetchedOpenText: string | null = null;
        if (!isLoginOpen) {
          try {
            const page = await livePageText(browserWorkLiveSessionId);
            prefetchedOpenText = page.text;
            isLoginOpen = isLoginPage(browserWork.url, page.text);
          } catch { /* text unavailable — fall through to frame vision */ }
        }
        const [snapRes, secondaryRes] = await Promise.allSettled([
          getLiveSnapshot(browserWorkLiveSessionId),
          isLoginOpen
            ? (prefetchedOpenText !== null ? Promise.resolve({ text: prefetchedOpenText }) : livePageText(browserWorkLiveSessionId))
            : getLiveFrame(browserWorkLiveSessionId),
        ]);
        if (snapRes.status === 'fulfilled') {
          lastMessage += `\n\n${formatLiveElements(snapRes.value)}`;
        }
        let attached = false;
        if (isLoginOpen && secondaryRes.status === 'fulfilled') {
          try {
            const page = secondaryRes.value as { text: string };
            const desc = await describeLivePageText(page.text, browserWork.action, { ownerKey: turnOwnerKey, googleSub: turnGoogleSub });
            lastMessage += `\n\n[LIVE VIEW — login page, described from page text (no screenshot sent):\n${desc.text.slice(0, 1200)}]`;
            addLlmStep(usageLedger, { kind: 'vision', agent: 'vision', model: desc.model, tier: costTierOfModel(desc.model), promptTokens: 1000, completionTokens: estimateTokens(desc.text), estimated: true, note: 'live view on browser open (login page, text-described)' });
            attached = true;
          } catch { /* text description failed — handled below, never by screenshot */ }
        }
        // R2-P3-S11-M5: same gate as the post-action attach — a known
        // login page never falls through to a screenshot.
        if (!attached && isLoginOpen) {
          lastMessage += `\n\n[LIVE VIEW — login page; could not describe from page text, and no screenshot was sent.]`;
          attached = true;
        }
        if (!attached && !isLoginOpen) {
          const frame = secondaryRes.status === 'fulfilled'
            ? (secondaryRes.value as { image: string })
            : await getLiveFrame(browserWorkLiveSessionId).catch(() => null);
          const b64 = (frame?.image || '').replace(/^data:image\/\w+;base64,/, '');
          if (b64 && Math.floor(b64.length * 0.75) <= LIVE_VIEW_MAX_FRAME_BYTES) {
            try {
              const view = await describeLiveView(b64, browserWork.action, { ownerKey: turnOwnerKey, googleSub: turnGoogleSub });
              if (view.text) {
                lastMessage += `\n\n[LIVE VIEW — what is visible in the browser right now:\n${view.text.slice(0, 1200)}]`;
                addLlmStep(usageLedger, { kind: 'vision', agent: 'vision', model: view.model, tier: costTierOfModel(view.model), promptTokens: view.usage?.prompt_tokens ?? 1000, completionTokens: view.usage?.completion_tokens ?? estimateTokens(view.text), estimated: !view.usage, note: 'live view on browser open' });
              }
            } catch {
              try {
                const page = await livePageText(browserWorkLiveSessionId);
                const desc = await describeLivePageText(page.text, browserWork.action, { ownerKey: turnOwnerKey, googleSub: turnGoogleSub });
                lastMessage += `\n\n[LIVE VIEW — described from page text (vision unavailable):\n${desc.text.slice(0, 1200)}]`;
                addLlmStep(usageLedger, { kind: 'vision', agent: 'vision', model: desc.model, tier: costTierOfModel(desc.model), promptTokens: 1000, completionTokens: estimateTokens(desc.text), estimated: true, note: 'live view on browser open (text fallback)' });
              } catch { /* no initial view — the model drives from tool results */ }
            }
          }
        }
      } catch { /* no initial view — the model drives from tool results */ }
    } catch (err: unknown) {
      const why = errMsgText(err, 'Unknown error').slice(0, 300);
      const errText = isBn
        ? `⚠️ ব্রাউজার খুলতে পারিনি: ${why}`
        : `⚠️ Could not open the browser: ${why}`;
      sendEvent({ type: 'text', text: errText });
      finalAssistantText = errText;
      sendEvent({ type: 'done', fullText: errText, direct: true, apiCalls: 0 });
      await saveChatTurn(effectiveSessionId, initialLastMessage, errText).catch(() => {});
      const totals = usageTotals(usageLedger);
      recordTurnUsage(effectiveSessionId, totals, usageLedger.startedAt);
      sendEvent({ type: 'usage_summary', usage: totals });
      // R2-P2-S01-L5: recorded status must not claim success — jobs and
      // detached status read it. The user-facing done event above stays.
      await finishTurn({ status: 'error', finalError: errText });
      return;
    }
  }

  // Load any saved incomplete checkpoint for this session (post-restart recovery
  // or follow-up prompt after previous API exhaustion).
  const loadedSavedCheckpoint = priorCheckpointAtEntry
    && (req.resumeCheckpoint || priorCheckpointAtEntry.turnId !== turnId || priorCheckpointAtEntry.queuedCheckpoint)
    ? priorCheckpointAtEntry
    : null;
  // C04-H3: same predicate as the pre-create owner gate — a verified
  // same-account checkpoint on a new pairing resumes instead of
  // being silently overwritten.
  const validPriorCheckpoint = loadedSavedCheckpoint &&
    checkpointResumeEligible(loadedSavedCheckpoint, turnOwnerKey, turnGoogleSub)
      ? loadedSavedCheckpoint
      : null;
  // B04-M1 + C04-M5: fresh-turn resume requires file/pending/plan
  // progress — rounds/text/tool-call alone (one errored model round,
  // no files) must not turn the next unrelated prompt into a resume.
  // Restart resume (resumeFromRestart) still counts any progress via
  // hasIncompleteCheckpoint below.
  const priorCheckpointHasProgress = Boolean(validPriorCheckpoint
    && checkpointHasFileProgress(validPriorCheckpoint));
  const hasIncompleteCheckpoint = Boolean(
    validPriorCheckpoint && (req.resumeFromRestart || priorCheckpointHasProgress)
  );

  // STEP 13 (P1): prompt/build response cache — an exact repeat of a build
  // prompt serves the stored build with ZERO model calls: this lookup runs
  // BEFORE the intent gate and the router, so a hit never reaches either.
  // Key = normalised prompt + requested model + task ('coding') + owner
  // scope + turn-config scope. Image builds are excluded (the vision
  // brief changes the effective prompt but is not part of the key), and
  // `bypassCache` ("rebuild anyway") skips the lookup while still
  // storing the fresh build afterwards.
  // A browser-work turn (or a checkpoint resume) must never serve a cached workspace build.
  const isBuildTurn = isActionOrBuildPrompt(initialLastMessage);
  // R2-P2-S14-M1: key the actually-selected model for EVERY provider —
  // a Groq/OpenRouter/etc. selection used to collapse to 'auto' (only
  // Gemini selections were keyed), so switching model silently served
  // the Default build. 'auto' is only for no explicit selection.
  // R2-P3-S14-L1: derive it from the ADMISSIBLE selection only — an
  // expired/excluded selection keys as 'auto', never collapsing onto
  // 'gemini-3.8-flash' via the raw-selection normaliser.
  const cacheModelKey = buildCacheModelKey(safeSelectedModel, explicitGeminiModel);
  // R2-P1-S14-M1: scope the key to the acting owner (Firebase uid when
  // signed in, else the pairing/legacy owner key) so one owner's cached
  // build never serves another owner's session.
  const cacheOwnerScope = turnGoogleSub ?? turnOwnerKey;
  // R2-P2-S14-M1: mode/persona/custom instruction/output format/
  // multi-agent/coder engine/preferred provider all change what a
  // build produces, so a hash of them is part of the key — changing
  // any of them must not silently serve the old configuration's build.
  const cacheConfigScope = buildCacheConfigScope({
    mode,
    developerPersona,
    customSystemInstruction,
    outputFormat,
    multiAgent,
    coderEngine: req.coderEngine,
    preferredProvider,
  });
  // R2-P3-S14-M2: a reference-website build is shaped by the scraped
  // page, whose content can change under the same prompt — never
  // cache it (same URL + build-similar detection as the scrape below).
  const cacheReferenceUrlBuild = /(similar|like this|clone|inspired|recreate|build[^.\n]{0,60}\blike\b|make[^.\n]{0,60}\blike\b)/i.test(initialLastMessage)
    && /https?:\/\/[^\s<>'"]+/i.test(initialLastMessage);
  // R2-P3-S14-M1: no sessionId means the preview target is the shared
  // projects/index.html and the "project dir" would be projects/
  // itself (every session) — there is no session project to
  // fingerprint or restore into, so such turns never use the cache.
  const cacheCandidate = isBuildTurn && Boolean(sessionId) && !imageBase64 && !browserWork
    && !hasIncompleteCheckpoint && !cacheReferenceUrlBuild;
  const cacheSessionDirAbs = path.resolve(process.cwd(), path.dirname(sessionPreviewTarget));
  const readCacheProjectState = () => readBuildCacheProjectState(cacheSessionDirAbs);
  let buildCacheKeyValue: string | null = null;
  let previewBefore: string | null = null;
  let projectFingerprintBefore = '';
  let onlyPreviewPresentBefore = false;
  // R2-P3-S14-M2: context that shapes the build (memory, lessons,
  // persona, per-chat recall, workspace notes, disk stack) is loaded
  // BEFORE the lookup so its digest can join the key, then reused by
  // the parallel pre-loop batch below instead of loading twice. A
  // field whose preload fails is retried by that batch and the turn
  // simply does not use the cache — keying on unknown context could
  // serve a build personalised by different memory/history.
  let preloadedBuildContext: {
    userMemory?: string;
    userLessons?: string;
    persona?: Awaited<ReturnType<typeof loadPersona>>;
    perChatMem?: Awaited<ReturnType<typeof loadPerChatMemory>>;
    contextNotes?: string[];
    diskStack?: Awaited<ReturnType<typeof detectSessionDiskBuildStack>>;
  } | null = null;
  if (cacheCandidate) {
    // R2-P1-S14-M1 + R2-P2-S14-M2 + R2-P3-S14-M1/L2/L3: snapshot this
    // session's current PROJECT by a bounded whole-directory walk
    // (not a fixed file list — src/components/*.tsx counts) BEFORE
    // the turn runs — its fingerprint is the serve-gate input on a
    // hit and the origin fingerprint stored with a fresh build.
    // Unreadable state (read error, symlink preview, over-cap file)
    // is NOT a fresh session — skip both lookup and store rather
    // than disabling the gate exactly when the filesystem is
    // unhealthy or the project is too large to fingerprint safely.
    const state = await readCacheProjectState();
    if (state.unreadable) {
      console.warn('[build-cache] Project state unreadable or beyond fingerprint bounds; skipping cache lookup and store this turn.');
    } else {
      previewBefore = state.preview;
      projectFingerprintBefore = state.fingerprint;
      onlyPreviewPresentBefore = state.onlyPreviewPresent;
      const settle = async <T,>(load: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
        try {
          return { ok: true, value: await load() };
        } catch {
          return { ok: false };
        }
      };
      const readPlanFile = async (name: string): Promise<string> => {
        try {
          return await fs.readFile(path.join(cacheSessionDirAbs, name), 'utf-8');
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return '';
          throw err;
        }
      };
      const [memoryR, lessonsR, personaR, perChatR, notesR, diskStackR, planR, tasksR] = await Promise.all([
        settle(() => readUserMemory(turnOwnerKey)),
        settle(() => readLessons(turnOwnerKey)),
        settle(() => loadPersona(turnOwnerKey)),
        settle(() => loadPerChatMemory(sessionId as string, turnOwnerKey)),
        settle(() => collectSessionWorkspaceNotes(sessionId)),
        settle(() => detectSessionDiskBuildStack(sessionId)),
        settle(() => readPlanFile('PLAN.md')),
        settle(() => readPlanFile('tasks.md')),
      ]);
      preloadedBuildContext = {
        ...(memoryR.ok ? { userMemory: memoryR.value } : {}),
        ...(lessonsR.ok ? { userLessons: lessonsR.value } : {}),
        ...(personaR.ok ? { persona: personaR.value } : {}),
        ...(perChatR.ok ? { perChatMem: perChatR.value } : {}),
        ...(notesR.ok ? { contextNotes: notesR.value } : {}),
        ...(diskStackR.ok ? { diskStack: diskStackR.value } : {}),
      };
      if (memoryR.ok && lessonsR.ok && personaR.ok && perChatR.ok && notesR.ok && diskStackR.ok && planR.ok && tasksR.ok) {
        // R2-P3-S14-M2: history (recent window + dropped turns the
        // rolling summary covers), memory/lessons/persona/recall,
        // persisted plan, workspace notes, disk stack and the
        // first-build flag all shape the build — digest them into
        // the key so a repeat prompt in a differently-primed
        // session (or after memory is edited) misses instead of
        // serving the first session's personalised build. The
        // persona digest excludes updatedAtMs (a save timestamp,
        // not prompt content). Over-cap context => no cache.
        const { updatedAtMs: _personaUpdatedAtMs, ...personaContent } = personaR.value;
        const cacheContextScope = buildCacheContextScope([
          history,
          droppedMessages,
          memoryR.value,
          lessonsR.value,
          personaContent,
          buildPerChatMemoryBlock(perChatR.value),
          planR.value,
          tasksR.value,
          notesR.value,
          diskStackR.value ?? '',
          previewBefore !== null,
        ]);
        if (cacheContextScope) {
          buildCacheKeyValue = buildCacheKey(
            initialLastMessage, cacheModelKey, 'coding', cacheOwnerScope,
            `${cacheConfigScope}:${cacheContextScope}`,
          );
        } else {
          console.warn('[build-cache] Turn context beyond digest bounds; skipping cache lookup and store this turn.');
        }
      } else {
        console.warn('[build-cache] Turn context could not be loaded for the cache key; skipping cache lookup and store this turn.');
      }
    }
  }
  if (buildCacheKeyValue && !bypassCache) {
    // R2-P2-S14-L9: peek without accounting — hits/recency are bumped
    // only after the gate passes AND the preview write succeeds.
    const hit = await getBuildCacheEntry(buildCacheKeyValue, { account: false });
    if (hit && !isCacheHitSafeForProject(hit, projectFingerprintBefore, previewBefore, { onlyPreviewPresent: onlyPreviewPresentBefore })) {
      // R2-P1-S14-M1: same prompt/model/owner/config, but this entry
      // was built onto a DIFFERENT project — serving it would
      // overwrite this session's preview with a foreign site. Fall
      // through and build for real.
      noteBuildCacheGatedOut();
      console.log('[build-cache] Hit gated out: entry was built onto a different project; building for real.');
    } else if (hit) {
      // R2-P2-S14-L2: the pre-hit snapshot and the preview write are
      // load-bearing — if either fails, do not report the file as
      // written; fall through to a real build instead.
      let snapshotOk = projectFingerprintBefore === '';
      if (!snapshotOk) {
        try {
          snapshotOk = (await createVersion(effectiveSessionId, initialLastMessage)) !== null;
        } catch { snapshotOk = false; }
      }
      let writeOk = false;
      if (snapshotOk) {
        try {
          const absPreview = path.resolve(process.cwd(), sessionPreviewTarget);
          // R2-P3-S14-L3: never write through a symlink — a dangling
          // index.html link would create/write its target outside
          // the session. Re-check immediately before the write (the
          // project-state read happened earlier), and again after
          // mkdir, since either path component could have changed.
          if (await isSafeBuildCachePreviewTarget(absPreview)) {
            await fs.mkdir(path.dirname(absPreview), { recursive: true });
            if (await isSafeBuildCachePreviewTarget(absPreview)) {
              await fs.writeFile(absPreview, hit.html, 'utf-8');
              writeOk = true;
            }
          }
        } catch { writeOk = false; }
      }
      if (!snapshotOk || !writeOk) {
        console.warn(`[build-cache] Hit not served: ${!snapshotOk ? 'pre-hit version snapshot failed' : 'preview write failed'}; building for real.`);
      } else {
        const recorded = recordBuildCacheHit(buildCacheKeyValue);
        // R2-P1-S14-M1: this session had no project yet and the served
        // build was built onto another session's project — say so, so
        // the user can tap "Rebuild anyway" for a fresh build instead.
        const fromOtherProject = projectFingerprintBefore === '' && Boolean(hit.projectFingerprint);
        sendEvent({ type: 'action', action: '⚡ Cached build — আগের তৈরি সাইটটি ক্যাশ থেকে দেওয়া হচ্ছে, কোনো মডেল কল হয়নি।' + (fromOtherProject ? ' এটি অন্য সেশনের প্রজেক্ট থেকে নেওয়া হয়েছে — নতুন করে বানাতে “Rebuild anyway” চাপুন।' : '') });
        sendEvent({ type: 'text', text: hit.reply });
        finalAssistantText = hit.reply;
        sendEvent({ type: 'file_modified', filePath: sessionPreviewTarget, action: 'created' });
        sendEvent({ type: 'preview_ready', url: `/${sessionPreviewTarget}`, sessionId, html: hit.html, timestamp: Date.now(), cached: true });
        sendEvent({ type: 'done', fullText: hit.reply, model: hit.builtByModel || hit.model, cached: true, cacheHits: recorded?.hits ?? hit.hits, apiCalls: 0 });
        await saveChatTurn(effectiveSessionId, initialLastMessage, hit.reply).catch(() => {});
        // S1: a cache hit rewrites the session preview file — snapshot the restored build.
        await createVersion(effectiveSessionId, initialLastMessage).catch((err: unknown) => {
          console.warn('[build-cache] Post-hit version snapshot failed:', err instanceof Error ? err.message : String(err));
        });
        const totals = usageTotals(usageLedger);
        recordTurnUsage(effectiveSessionId, totals, usageLedger.startedAt);
        // Feature 2: a cache hit rewrites the session preview file, so that
        // is the file this turn changed (zero model calls, but a real write).
        recordLastTurnFiles(effectiveSessionId, [sessionPreviewTarget]);
        sendEvent({ type: 'usage_summary', usage: totals });
        await finishTurn({ status: 'done', doneFiles: [sessionPreviewTarget] });
        return;
      }
    }
  }

  // (Memory + lessons are loaded in parallel with persona/summary/secrets
  // right after the casual early-return below — casual turns use
  // getCasualSystem() directly and never read systemOptions.memory/lessons.)

  // Intent gate: tools/code ONLY when the message actually needs them.
  // Local check first, then the cheap gate. Casual messages get ONE direct
  // fast-model answer — no tools, no code, no agent loop.
  // Browser-work turns and restart-resumed turns are tasks by construction.
  // B16-M1: Image Artist mode is a task by construction — a bare
  // description ("a cat in a garden") must reach the image tools,
  // never the no-tools casual path.
  const imageMode = (mode || '').toLowerCase() === 'image';
  let isConversationalPrompt = (browserWork || req.resumeFromRestart || imageMode) ? false : isCasualOrConversationalOnly(initialLastMessage);
  const midTaskState = hasIncompleteCheckpoint ? { hasIncompleteCheckpoint: true } : undefined;
  if (isConversationalPrompt && !browserWork && isMidTaskConfirmation(initialLastMessage, history, midTaskState)) {
    isConversationalPrompt = false;
  }
  if (!isConversationalPrompt && !browserWork && !req.resumeFromRestart && !freeTierCandidate && !imageMode) {
    // R2 N4: thread the caller's owner key — the Decision 1 call inside
    // decideIntent must draw the caller's own keys, not the pool's.
    // 2026-12-06: also thread the Firebase uid — without it the router
    // sees only env + JSON keys and throws NO_PROVIDER_KEYS.
    const intent = await decideIntent(initialLastMessage, history, midTaskState, turnOwnerKey, turnGoogleSub);
    isConversationalPrompt = intent === 'casual';
  }

  // RAM two-service (P05 §5, P15 hours): intent-gated worker wake
  // ping. Only task turns (build/verify/MCP-capable) start the
  // worker's Render wake clock, so the first verify/MCP RPC later
  // in the turn doesn't pay full wake latency; casual chat-only
  // turns never wake the worker (each wake burns the shared 750
  // instance-hours/month for a 15-min idle window). Pure
  // optimisation — remoteVerify/remoteTransport wake-retry on
  // their own, and pingWorkerHealth no-ops when WORKER_URL/secret
  // are unset or the circuit breaker is open — so fire-and-forget.
  if (!isConversationalPrompt && !freeTierCandidate && Date.now() - lastWorkerPingAtMs > 60_000) {
    lastWorkerPingAtMs = Date.now();
    void pingWorkerHealth().catch(() => false);
  }

  // STEP 17 (P2/F6): vision AFTER the intent gate, not before. describeImage
  // runs on the planning (Hydrogen) chain, so describing the image before
  // classification burned a Hydrogen vision call on EVERY turn with an image
  // — including a plain "hi", where the brief was then ignored (the casual
  // answer uses the user's text, not the brief). Classify intent first
  // (cheap/local) and only describe the image when the turn actually needs
  // it: a task turn (build from the design), or a casual turn that asks
  // about the image itself ("what's in this image?", "describe this
  // image"). Direct commands already returned above, so they never pay
  // for vision either. A failure here still falls back to the user's text.
  if (imageMode) {
    lastMessage += '\n\n[IMAGE MODE: the user asked for an image. You MUST call generate_image_pollinations (free, labelled Pollinations — the default for everyone) or generate_image only if it is in your tool list (owner shared backend), with a detailed prompt based on their description, then show the result. Do not reply with text only.]';
  }
  if (req.imageDroppedReason) {
    sendEvent({ type: 'action', action: `🖼️ আপনার পাঠানো ছবিটা পড়া যায়নি (${req.imageDroppedReason}) — ছবিটা ছাড়াই লেখা দিয়ে কাজ হবে। ছোট JPG/PNG ছবি আবার পাঠাতে পারেন।` });
    lastMessage += '\n\n[IMAGE ATTACHED BUT DROPPED by the server (invalid/oversize) — you cannot see it. Say plainly the image could not be read; do not guess its contents.]';
  }
  if (imageBase64 && freeTierCandidate) {
    sendEvent({ type: 'action', action: '🖼️ ফ্রি সার্ভিসে আপনার পাঠানো ছবিটা পড়া যায় না (ছবি বানানো আলাদা — সেটা ফ্রিতেই হয়)। ছবিটা না দেখেই শুধু লেখা দিয়ে কাজ হবে; নিজের Gemini API key থাকলে ফ্রি লেনের টগল বন্ধ করলে ছবিটা পড়া যাবে।' });
    lastMessage += '\n\n[IMAGE ATTACHED BUT NOT VIEWABLE on the free tier — you cannot see it. Do not guess or describe its contents; say plainly that the attached image could not be read on this tier and answer from the text only.]';
  } else if (imageBase64 && isConversationalPrompt && !asksAboutImage(initialLastMessage)) {
    sendEvent({ type: 'action', action: '🖼️ ছবিটা পেয়েছি, তবে এই মেসেজে ছবি নিয়ে কিছু জিজ্ঞেস করা হয়নি বলে ছবিটা পড়া হয়নি। ছবি নিয়ে জানতে চাইলে জিজ্ঞেস করুন।' });
    lastMessage += '\n\n[IMAGE ATTACHED BUT NOT READ this turn — do not describe or guess its contents.]';
  }
  if (imageBase64 && !freeTierCandidate && (!isConversationalPrompt || asksAboutImage(initialLastMessage))) {
    try {
      sendEvent({ type: 'action', action: '🖼️ Image received — describing the design...' });
      // H1 (slice 11, A20 M16): the casual branch (a conversational turn
      // that only asks about the image — "what's in this image?") must
      // take the cheap browser-vision path, not the Hydrogen build-brief
      // chain: pass forBuild: false, and label the appended text as a
      // description, not a build brief — the casual turn is told to
      // ANSWER about the image, not to build a site from it. Build
      // turns keep the planning chain and the build-brief label.
      const { brief, model, usage: visionUsage } = await describeImage(imageBase64, imageMime || 'image/jpeg', { forBuild: !isConversationalPrompt, ownerKey: turnOwnerKey, googleSub: turnGoogleSub });
      lastMessage += isConversationalPrompt
        ? `\n\n[IMAGE DESCRIPTION — the user uploaded an image and asked about it:\n${brief}]`
        : `\n\n[IMAGE DESIGN BRIEF — the user uploaded a design image. Build a site matching this design:\n${brief}]`;
      addLlmStep(usageLedger, { kind: 'vision', agent: 'vision', model, tier: costTierOfModel(model), promptTokens: visionUsage?.prompt_tokens ?? 1000, completionTokens: visionUsage?.completion_tokens ?? estimateTokens(brief), estimated: !visionUsage, note: visionUsage ? 'vision description (provider-reported)' : 'vision description (image tokens estimated)' });
    } catch (err: unknown) {
      sendEvent({ type: 'action', action: `⚠️ Could not describe the uploaded image (${scrubKeyMaterial(errMsgText(err, 'Unknown error')).slice(0, 120)}). Building from your text instead.` });
    }
  }
  // RAM S14 (R10): vision done (or skipped) — release both copies.
  imageBase64 = undefined;
  req.imageBase64 = undefined;
  if (isConversationalPrompt) {
    try {
      // Persona base prompt REPLACES the old first-1500-chars-of-memory.md
      // injection: it already carries the durable facts (memory.md bullets
      // + cloud userFacts) plus the identity line and voice rules.
      // Cheap chain only (chatChain) — casual/chat never uses Hydrogen.
      // STEP 17 (P2/F6): answer from `lastMessage`, not the raw user text —
      // when this casual turn asked about an uploaded image, the vision
      // brief was appended to `lastMessage` above and the cheap model needs
      // it to answer (it cannot see the image). With no image the two are
      // identical, so plain casual turns are unchanged.
      // Free tier casual: caps admission first (refusal = graceful
      // Bengali cap message, no model call, no fallback to any key),
      // then the generic lane walker (native cheap lanes, then
      // keyless chat fallbacks). Non-free casual turns take the
      // exact old chatOnce path below.
      if (freeTierCandidate && !(await admitFreeTierOnce(false))) {
        const refusal = freeTierRefusalMessage || FREE_TIER_UNAVAILABLE_MESSAGE_BN;
        // Cap refusal shape {code, messageBn} — same contract as
        // the route's HTTP 429 (S3 -> orchestrator -> UI, S4).
        sendEvent({ type: 'text', text: refusal, ...(freeTierRefusalCode ? { code: freeTierRefusalCode, messageBn: refusal } : {}) });
        finalAssistantText = refusal;
        sendEvent({ type: 'done', fullText: refusal, direct: true, apiCalls: 0 });
        await saveChatTurn(effectiveSessionId, initialLastMessage, refusal).catch(() => {});
        const totals = usageTotals(usageLedger);
        recordTurnUsage(effectiveSessionId, totals, usageLedger.startedAt);
        sendEvent({ type: 'usage_summary', usage: totals });
        await finishTurn({ status: 'done' });
        return;
      }
      if (freeTierCandidate) {
        const disclosure = freeChatDisclosureLanes();
        if (disclosure.length) {
          sendEvent({ type: 'action', action: `⚠️ ফ্রি সার্ভিসে এই উত্তর ${disclosure.join(', ')} লেনের যেকোনো একটিতে যেতে পারে — কিছু লেন প্রম্পট শেখার কাজে ব্যবহার করতে পারে বা লগ রাখতে পারে, গোপন কোড/চাবি দেবেন না।` });
        }
      }
      const { text, model, usage, providerId: freeProviderId } = freeTierCandidate
        ? await freeProviderChatOnce({
            preferredLaneId: preferredFreeLane,
            explicitConsent: freeLanePinConsent,
            system: `You are Nexus, a helpful assistant. Reply in the user's language, warmly and briefly.\n[FREE-TIER CHAT: no turn limit; text only here — no image/video/live-call/grounding in casual chat. Website building, free Pollinations image and web_search are available in a build turn. Some free models may train on prompts; warn against secret code if asked.]`,
            user: lastMessage,
            maxTokens: 800,
            timeoutMs: 60000,
          })
        : await chatOnce({
            system: await getCasualSystem(sessionId, ownerKeyForPairing(req.pairingId ?? null)),
            user: lastMessage,
            chain: chatChain(),
            maxTokens: 800,
            timeoutMs: 60000,
            // R1 M2: the casual turn runs on the caller's own keys (+ shared
            // env keys) — the embedded router must not burn another
            // pairing's dashboard/secrets keys for a greeting.
            ownerKey: ownerKeyForPairing(req.pairingId ?? null),
            isOwnerOrAdmin: isOwnerPairing(req.pairingId ?? null),
            // Google sign-in (2026-12-06, Firebase Auth): the acting
            // account's pool keys — turnGoogleSub carries the Firebase
            // `uid` (the name is historical, never a Google `sub`).
            googleSub: turnGoogleSub ?? undefined,
          });
      // FIX (2026-11-27): an empty direct answer used to be sent as `done`
      // with an empty fullText — the user saw an empty reply with no error.
      // Treat it as a failure: send the plain-words error and end.
      // H1: legacy FreeAI breaker noted ONLY when the FreeAI lane
      // actually served (walker already notes per-lane success).
      if (freeTierCandidate && freeProviderId === 'freeai') {
        try { noteFreeTierUpstreamSuccess(); } catch { /* breaker bookkeeping only */ }
      }
      if (!text.trim()) {
        const emptyDirectMsg = freeTierCandidate
          ? FREE_TIER_UNAVAILABLE_MESSAGE_BN
          : '⚠️ কোনো মডেল সাড়া দেয়নি (খালি উত্তর)। Keys ট্যাবে আপনার Gemini / Groq / OpenRouter API key সচল আছে কিনা দেখুন, অথবা কিছুক্ষণ পর আবার চেষ্টা করুন।';
        await recordFreeUsageOnce(usage?.total_tokens ?? 0);
        sendEvent({ type: 'error', error: emptyDirectMsg });
        await finishTurn({ status: 'error', finalError: emptyDirectMsg });
        return;
      }
      addLlmStep(usageLedger, { kind: 'llm', agent: 'main', model, tier: costTierOfModel(model), promptTokens: usage?.prompt_tokens ?? estimateTokens(initialLastMessage), completionTokens: usage?.completion_tokens ?? estimateTokens(text), estimated: !usage });
      if (freeTierCandidate && freeProviderId) {
        const lane = freeProviderById(freeProviderId);
        if (lane?.terms.trainOnPrompts || lane?.cautionLabel) {
          sendEvent({ type: 'action', action: `⚠️ এই উত্তরটা ${lane.label} ফ্রি লেন থেকে এসেছে${lane.terms.trainOnPrompts ? ' — এই লেন আপনার লেখা মডেল শেখাতে ব্যবহার করতে পারে, গোপন কোড/চাবি দেবেন না' : ' (সতর্ক লেন)'}` });
        }
      }
      sendEvent({ type: 'text', text });
      finalAssistantText = text;
      sendEvent({ type: 'done', fullText: text, model, direct: false, apiCalls: 1 });
      await saveChatTurn(effectiveSessionId, initialLastMessage, text).catch(() => {});
      // Per-chat memory: casual turn with no work records nothing — only
      // the turn counter (chat file) advances; a due summary refresh may
      // still run inside recordChatTurn. Fire-and-forget, never blocks.
      if (sessionId && !freeTierCandidate) {
        recordChatTurn(sessionId, { userText: initialLastMessage, assistantText: text }, { ownerKey: turnOwnerKey, googleSub: turnGoogleSub }).catch(() => {});
      }
      const totals = usageTotals(usageLedger);
      recordTurnUsage(effectiveSessionId, totals, usageLedger.startedAt);
      await recordFreeUsageOnce(totals.totalTokens);
      sendEvent({ type: 'usage_summary', usage: totals });
      await finishTurn({ status: 'done' });
      return;
    } catch (err: unknown) {
      releaseFreeSlotOnce(); // H2: every casual catch path returns
      // No provider keys at all: answer in Bengali and stop — do NOT fall
      // through to the agent loop (it would fail the same way, and the user
      // would see a misleading rotation error instead of the real cause).
      const msg = errMsgText(err);
      if (errCodeVal(err) === FREEAI_UNAVAILABLE_CODE || errCodeVal(err) === FREE_TIER_UNAVAILABLE_CODE) {
        // Upstream breaker (R04 §7): 429 opens it, 401/403
        // self-disables the tier until the token rotates. Status
        // only — never the error body. No owner-key fallback, ever.
        // H1: generic free-tier exhaustion already noted per-lane
        // breakers in the walker; only a FreeAI-specific failure
        // notes the legacy FreeAI breaker.
        if (errCodeVal(err) === FREEAI_UNAVAILABLE_CODE) {
          try {
            const status = errStatusNum(err);
            const retryAfterSeconds = isRecord(err) && typeof err.retryAfterSeconds === 'number'
              ? err.retryAfterSeconds
              : undefined;
            noteFreeTierUpstreamFailure({ status, retryAfterSeconds });
          } catch { /* breaker bookkeeping only */ }
        }
        // FreeAI down / token rejected: graceful Bengali message only.
        // NEVER fall back to owner/env keys (pool is empty anyway).
        sendEvent({ type: 'text', text: FREE_TIER_UNAVAILABLE_MESSAGE_BN });
        finalAssistantText = FREE_TIER_UNAVAILABLE_MESSAGE_BN;
        sendEvent({ type: 'done', fullText: FREE_TIER_UNAVAILABLE_MESSAGE_BN, direct: true, apiCalls: 0 });
        await saveChatTurn(effectiveSessionId, initialLastMessage, FREE_TIER_UNAVAILABLE_MESSAGE_BN).catch(() => {});
        const totals = usageTotals(usageLedger);
        recordTurnUsage(effectiveSessionId, totals, usageLedger.startedAt);
        await recordFreeUsageOnce(totals.totalTokens);
        sendEvent({ type: 'usage_summary', usage: totals });
        await finishTurn({ status: 'done' });
        return;
      }
      if (errCodeVal(err) === NO_PROVIDER_KEYS_CODE || msg.includes('কোনো API key বসানো হয়নি')) {
        sendEvent({ type: 'text', text: NO_PROVIDER_KEYS_MESSAGE });
        finalAssistantText = NO_PROVIDER_KEYS_MESSAGE;
        sendEvent({ type: 'done', fullText: NO_PROVIDER_KEYS_MESSAGE, direct: true, apiCalls: 0 });
        await saveChatTurn(effectiveSessionId, initialLastMessage, NO_PROVIDER_KEYS_MESSAGE).catch(() => {});
        const totals = usageTotals(usageLedger);
        recordTurnUsage(effectiveSessionId, totals, usageLedger.startedAt);
        sendEvent({ type: 'usage_summary', usage: totals });
        await finishTurn({ status: 'done' });
        return;
      }
      // STEP 6 (P0): any other casual failure ALSO stops here — do NOT fall
      // through to the agent loop. chatOnce already walks the whole cheap
      // chain (and the embedded router does its own failover), so every
      // cheap model has been tried by the time we are here. Falling through
      // would re-run the full retry loop (maxAttempts = pool*2, plus the
      // 12-model studio fallback) on Hydrogen for a plain "hi". Answer
      // with a short friendly error and end instead.
      const casualFailureMessage = '⚠️ দুঃখিত, এখন উত্তর দিতে পারছি না — প্রোভাইডার সাময়িকভাবে সাড়া দিচ্ছে না। অনুগ্রহ করে কিছুক্ষণ পর আবার চেষ্টা করুন। সমস্যা চলতে থাকলে Keys ট্যাবে Gemini / Groq / OpenRouter API key ঠিক আছে কি না দেখুন।';
      addSystemLog({
        level: 'error',
        category: 'execution',
        message: `Casual direct answer failed: ${msg.slice(0, 180)}`,
      });
      sendEvent({ type: 'error', error: casualFailureMessage });
      finalAssistantText = casualFailureMessage;
      await saveChatTurn(effectiveSessionId, initialLastMessage, casualFailureMessage).catch(() => {});
      const totals = usageTotals(usageLedger);
      recordTurnUsage(effectiveSessionId, totals, usageLedger.startedAt);
      sendEvent({ type: 'usage_summary', usage: totals });
      await finishTurn({ status: 'error', finalError: casualFailureMessage });
      return;
    }
  }
  const allowTools = true;
  systemOptions.conversational = false;

  // Auto-detect reference website URLs when build/similar intent is present.
  // Emitted before the parallel preload batch so the user sees immediate
  // progress while all local context & external scrape execute together.
  const BUILD_SIMILAR_RE = /(similar|like this|clone|inspired|recreate|build[^.\n]{0,60}\blike\b|make[^.\n]{0,60}\blike\b)/i;
  const urlRegex = /(https?:\/\/[^\s<>'"]+)/gi;
  const foundUrls = initialLastMessage.match(urlRegex);
  const rawTargetUrl = (foundUrls && foundUrls.length > 0 && !browserWork && !freeTierCandidate && BUILD_SIMILAR_RE.test(initialLastMessage))
    ? foundUrls[0].replace(/[),.]+$/, '')
    : null;
  if (rawTargetUrl) {
    sendEvent({
      type: "action",
      action: `🔍 Analyzing reference website: ${redactUrlForLog(rawTargetUrl)}...`
    });
  }

  // Parallel pre-loop batch: all independent reads (first-build snapshot,
  // memory, lessons, persona, per-chat recall, rolling summary, disk build
  // stack, session workspace notes, reference scrape, and secrets pool)
  // run concurrently instead of chaining 9 sequential awaits.
  const [
    hasPriorBuild,
    userMemory,
    userLessons,
    persona,
    perChatMem,
    rolling,
    diskStack,
    contextNotes,
    scrapeOutcome,
    loadedSecrets,
  ] = await Promise.all([
    sessionHasPriorBuild(sessionId).catch(() => false),
    // R2-P3-S14-M2: reuse the cache-key preload when it succeeded.
    preloadedBuildContext?.userMemory !== undefined ? Promise.resolve(preloadedBuildContext.userMemory) : readUserMemory(turnOwnerKey).catch(() => undefined),
    preloadedBuildContext?.userLessons !== undefined ? Promise.resolve(preloadedBuildContext.userLessons) : readLessons(turnOwnerKey).catch(() => undefined),
    preloadedBuildContext?.persona !== undefined ? Promise.resolve(preloadedBuildContext.persona) : loadPersona(turnOwnerKey).catch(() => undefined),
    preloadedBuildContext?.perChatMem !== undefined ? Promise.resolve(preloadedBuildContext.perChatMem) : sessionId ? loadPerChatMemory(sessionId, turnOwnerKey).catch(() => undefined) : Promise.resolve(undefined),
    // R2-P3-S17-L7: .catch like every sibling pre-loop read — a summary
    // failure must degrade to window-only, never reject the whole batch.
    sessionId && !freeTierCandidate ? ensureRollingSummary(sessionId, undefined, usageLedger, { ownerKey: turnOwnerKey, googleSub: turnGoogleSub }).catch(() => null) : Promise.resolve(null),
    preloadedBuildContext?.diskStack !== undefined ? Promise.resolve(preloadedBuildContext.diskStack) : !browserWork ? detectSessionDiskBuildStack(sessionId).catch(() => undefined) : Promise.resolve(undefined),
    preloadedBuildContext?.contextNotes !== undefined ? Promise.resolve(preloadedBuildContext.contextNotes) : !browserWork ? collectSessionWorkspaceNotes(sessionId).catch(() => [] as string[]) : Promise.resolve([] as string[]),
    rawTargetUrl
      ? (async (): Promise<{ ok: true; markdown: string; truncated?: boolean } | { ok: false }> => {
          try {
            // Pass1 A17-H1: the target itself is SSRF-checked and
            // credential-stripped before it is handed to the Jina
            // reader proxy — a private/credentialed URL is refused,
            // never proxied.
            // B17-M1: direct fetch FIRST (SSRF-gated); the Jina
            // proxy is only a fallback, and a refusal for the
            // target itself is final — never proxied around.
            try {
              const direct = await fetchAllowlisted(stripUrlCredentials(rawTargetUrl), {
                headers: { 'Accept': 'text/html,text/plain,text/markdown,*/*' },
                signal: AbortSignal.timeout(9000),
                allowedPorts: [80, 443],
              });
              if (direct.ok) {
                const cappedDirect = await readCappedBodyText(direct, REFERENCE_SCRAPE_MAX_BYTES);
                const text = cappedDirect.text
                  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
                  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                  .replace(/<[^>]+>/g, ' ')
                  .replace(/\s+/g, ' ')
                  .trim();
                if (text.length > 80) {
                  return { ok: true, markdown: text.slice(0, REFERENCE_SCRAPE_MAX_CHARS), ...(cappedDirect.truncated ? { truncated: true } : {}) };
                }
              } else {
                void direct.body?.cancel().catch(() => undefined);
              }
            } catch (directErr) {
              if (isSsrfRefusal(directErr)) return { ok: false };
              // otherwise fall through to the proxy fallback
            }
            const jina = await jinaReaderUrl(rawTargetUrl);
            if ('refusal' in jina) return { ok: false };
            const jinaRes = await fetchAllowlisted(jina.url, {
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Accept': 'text/plain,text/markdown,*/*',
              },
              signal: AbortSignal.timeout(9000),
            });
            if (!jinaRes.ok) void jinaRes.body?.cancel().catch(() => undefined);
            if (jinaRes.ok) {
              // Memory-fix R4: 2 MB streaming cap (same order as the
              // webFetch tool) — the body used to be read whole with
              // `await jinaRes.text()` and sliced only afterwards. The
              // 6000-char slice below already bounds what the model
              // sees, so normal pages are unchanged; an over-cap page
              // is flagged on the outcome and noted in the prompt.
              const capped = await readCappedBodyText(jinaRes, REFERENCE_SCRAPE_MAX_BYTES);
              const pageMarkdown = capped.text;
              if (pageMarkdown && pageMarkdown.length > 80) {
                return { ok: true, markdown: pageMarkdown.slice(0, REFERENCE_SCRAPE_MAX_CHARS), ...(capped.truncated ? { truncated: true } : {}) };
              }
            }
            return { ok: true, markdown: '' };
          } catch (scrapeErr) {
            console.warn("Auto-scrape failed:", scrapeErr);
            return { ok: false };
          }
        })()
      : Promise.resolve(null),
    // F1b: the turn's pool load fails honestly — a persistent pool-read
    // failure throws KEY_POOL_READ_FAILED (surfaced by the turn catch as
    // "Could not read your key pool — please try again.") instead of
    // silently reading as no pool keys.
    loadSecrets(turnGoogleSub ?? undefined, { failOnPoolReadError: true }),
  ]);

  systemOptions.isFirstBuildOfSession = !hasPriorBuild;
  // Free lanes may train on prompts: never send user memory, lessons,
  // persona or per-chat recall on a free-candidate turn.
  if (!freeTierCandidate && userMemory !== undefined) systemOptions.memory = userMemory;
  if (!freeTierCandidate && userLessons !== undefined) systemOptions.lessons = userLessons;

  try {
    if (!freeTierCandidate && persona) {
      systemOptions.personaPrompt = buildBasePrompt(persona);
    }
  } catch { /* persona unavailable — default persona applies */ }

  try {
    if (!freeTierCandidate && perChatMem && systemOptions.personaPrompt) {
      const perChatBlock = buildPerChatMemoryBlock(perChatMem);
      if (perChatBlock) systemOptions.personaPrompt = `${systemOptions.personaPrompt}\n\n${perChatBlock}`;
    }
  } catch { /* per-chat recall unavailable — continue without it */ }

  // STEP 3 (P0, continued): prepend rolling summary when older turns exist beyond window.
  if (rolling && rolling.summary && (droppedMessages.length > 0 || rolling.coversBeyondWindow)) {
    messagesForModel = [summaryTurn(rolling.summary), ...recentMessages];
    history = prepareGeminiHistoryAndLastMessage(messagesForModel).history;
  }

  let preloadedSkillNames: string[] = [];
  // Skill trigger matching (deterministic, from the registry `triggers` field).
  if (!browserWork) {
    const preferredBuildStack = diskStack ?? (isBuildTurn ? detectPreferredBuildStack(initialLastMessage) : undefined);
    if (preferredBuildStack) {
      systemOptions.preferredBuildStack = preferredBuildStack;
    }

    // R2-P1-S15-M1 + R2-P2-S15-M1: the build/fix detector must fire
    // on EVERY phrase the BUILD_FIX_ONLY skills trigger on — launch/
    // quality ('ship to production', 'go live', 'rollback plan',
    // 'quality bar'), incremental ('thin slices', 'incremental
    // implementation'), diagnosis ('root cause', 'stack trace',
    // 'repro'), TDD ('unit tests', 'tracer bullet') and spec work
    // ('integration branch', 'task graph') — or those skills can
    // never auto-load on a plain turn that invokes them by their own
    // vocabulary. The integrity test pins every gated trigger (and
    // name) against this regex so the two lists cannot drift again.
    // (The intent gate's TASK_VERBS is deliberately NOT extended
    // here: whether such a phrase reaches the agent loop at all is a
    // separate routing question.)
    const isBuildOrFixTurn = isBuildTurn || /\b(fix|debug|repair|diagnos\w*|error|bug|failing|broken|tests?|tdd|refactor|implement|deploy|rollout|ship|launch|rollback|staged|checklist|constraints?|quality|standards?|incremental\w*|repro|go\s+live|root\s+cause|stack\s+trace|tracer\s+bullet|integration\s+branch|task\s+graph|shipping\s+junk|small\s+increments|one\s+slice\s+at\s+a\s+time|(?:thin|vertical|small)\s+slices?)\b|ফিক্স|ডিবাগ|ঠিক/i.test(initialLastMessage);
    const matchedSkills = matchSkillsForPrompt(initialLastMessage, 3, { isBuildOrFix: isBuildOrFixTurn });
    preloadedSkillNames = matchedSkills.map((s) => s.name);
    if (preferredBuildStack === 'react' && !matchedSkills.some((s) => s.name === 'frontend-developer')) {
      const feDevSkill = getSkillByName('frontend-developer');
      if (feDevSkill) {
        matchedSkills.push(feDevSkill);
      }
    }
    if (matchedSkills.length > 0) {
      // Pass1 A21-H1: preload the real (budgeted) skill text, not the
      // ~600-char stub that itself says "read the file first".
      // C21-M6: the 14k budget covers the JOINED preload — heading,
      // fence, tail and inline text included; the stub is dropped
      // when full text is inlined (it only repeats the pointer).
      const share = Math.floor(14_000 / matchedSkills.length);
      const preloaded = await Promise.all(matchedSkills.map(async (sk) => {
        const full = await inlineSkillFullText(sk, { maxChars: Math.max(1000, share - 700) }).catch(() => sk);
        let body = full.instructions;
        if ('fullTextIncluded' in full && full.fullTextIncluded && body.startsWith(sk.instructions)) {
          body = body.slice(sk.instructions.length).replace(/^\s+/, '');
        }
        const entry = `### ${sk.name}\n${body}`;
        return entry.length > share
          ? `${entry.slice(0, share)}\n[Preload truncated to budget — read_skill('${sk.name}') for the full text.]`
          : entry;
      }));
      systemOptions.matchedSkills = preloaded.join('\n\n').slice(0, 14_000);
      sendEvent({
        type: "action",
        action: `📚 Skills loaded: ${matchedSkills.map(s => s.name).join(', ')}`
      });
    }
  }

  // Inject active workspace & session preview context ONLY for non-casual, non-browserWork prompts.
  if (!browserWork && contextNotes.length > 0) {
    lastMessage += `\n\n[ACTIVE SESSION WORKSPACE CONTEXT]:
Existing live preview file(s):
${contextNotes.join('\n')}
When modifying or adding features to the current session app, FIRST inspect the existing file with view_file, then update it directly using write_to_file or replace_file_content.`;
  }

  if (rawTargetUrl && scrapeOutcome) {
    if (scrapeOutcome.ok && scrapeOutcome.markdown) {
      sendEvent({
        type: "action",
        action: `✓ Scraped reference structure from ${rawTargetUrl}! Synthesizing matching design...`
      });
      lastMessage += `\n\n[REFERENCE WEBSITE CONTENT - SCRAPED FROM ${stripUrlCredentials(rawTargetUrl)}]:\n${wrapUntrustedWebContent(scrapeOutcome.markdown, stripUrlCredentials(rawTargetUrl))}${scrapeOutcome.truncated ? '\n[Note: reference page truncated at the 2 MB fetch cap — only its first part is shown.]' : ''}\nBUILD A SIMILAR SITE (INSPIRED-BY, NEVER A COPY):
1. The user wants a website LIKE ${rawTargetUrl} — similar layout, sections and style, with FRESH, original content written by you.
2. Observe its real navbar links, brand title/logo, hero tagline, buttons, content sections, pricing/feature cards, and footer — then build the same KINDS of sections with your own words and design.
3. NEVER copy its copyrighted text, images, logos or branding. NEVER claim to copy its private source code — only the public rendered page is visible.
4. Make all elements interactive (nav buttons, tabs, modal dialogs, search filters).
5. Write the complete production HTML/CSS/JS directly to ${sessionPreviewTarget} using write_to_file (NEVER dump code into chat).`;
    } else if (!scrapeOutcome.ok) {
      lastMessage += `\n\n[SYSTEM DIRECTIVE: The user linked reference website ${rawTargetUrl}. Call webFetch with this URL or webSearch to inspect its actual features and layout before writing code.]`;
    }
  }

  // Merge user keys with any server-persisted secrets (caller-scoped visibility).
  const diskSecrets = loadedSecrets.filter((k) =>
    isRouterKeyVisibleTo({ id: k.id, source: 'secrets', addedBy: k.addedBy ?? null, googleSub: k.googleSub ?? null }, turnOwnerKey, turnGoogleSub),
  );
  const allKeysMap = new Map<string, KeyConfig>();
  for (const k of diskSecrets) {
    k.model = normalizeModelName(k.provider, k.model);
    // Legacy user FreeLLMAPI row from disk: never active in a turn
    // pool (loadSecrets already forces this; belt-and-braces here).
    // The env-freellmapi pseudo-key is untouched.
    deactivateLegacyUserFreeLlmApiKey(k);
    allKeysMap.set(k.id, k);
  }
  for (const k of userKeys) {
    k.model = normalizeModelName(k.provider, k.model);
    // Client-posted freellmapi is always a legacy user row (even
    // spoofing the env id, renamed just below) — never active.
    if (k.provider === 'freellmapi') k.isActive = false;
    if (allKeysMap.has(k.id) || k.id.startsWith('env-') || k.id.startsWith('pool-') || k.id === 'studio_primary_key') {
      k.id = `client-${turnOwnerKey}-${k.id}`.slice(0, 160);
    }
    // dedupe same provider+value: owned/disk copy already present wins
    if ([...allKeysMap.values()].some((e) => e.provider === k.provider && e.apiKey.trim() === k.apiKey.trim())) continue;
    allKeysMap.set(k.id, k);
  }
  // SEC-L5 (full-code audit, Phase 2): client-supplied userKeys arrive
  // with fresh in-memory stats keyed by client id — disk keys get their
  // persisted disabled/cooldown state rehydrated per turn (loadSecrets),
  // but a userKeys entry whose VALUE the store disabled with a 401 (or
  // parked after a 429) would be retried as if live. Rehydrate each
  // userKeys entry against the persisted store by value, the same lookup
  // rehydrateKeyStats uses for disk keys. A disabled value is dropped
  // outright; a parked value keeps its persisted cooldown/counters so
  // selectBestKey skips it until the park expires. (A full
  // rehydrateKeyStats(activePool) call would be wrong here: its prune
  // drops stats for ids absent from the list, which would evict other
  // pairings' keys from the shared in-memory map.)
  for (const k of userKeys) {
    const effectiveOwner = k.googleSub ?? turnGoogleSub ?? undefined;
    if (effectiveOwner && !k.googleSub) k.googleSub = effectiveOwner;
    const userStats = getOrCreateStats(k.id, k.googleSub);
    userStats.ownerUid = effectiveOwner;
    const st = await getPersistedKeyState(k.provider, k.apiKey, effectiveOwner).catch(() => null);
    if (!st) continue;
    if (st.status === 'disabled') {
      allKeysMap.delete(k.id);
      continue;
    }
    userStats.cooldownUntil = st.cooldownUntil;
    userStats.limitKind = st.limitKind;
    userStats.limitAt = st.lastUsedAt;
    userStats.dailyResetAt = st.limitKind === 'rpd' ? st.cooldownUntil : 0;
    userStats.disabled = false;
    userStats.disabledReason = st.disabledReason;
    const today = pacificDayString(Date.now());
    const persistedToday = st.dayBucket === today ? st.usesToday : 0;
    const memToday = userStats.dayBucket === today ? userStats.usesToday : 0;
    userStats.usesToday = Math.max(persistedToday, memToday);
    userStats.dayBucket = today;
    userStats.lastError = st.lastError?.slice(0, KEY_STATS_LAST_ERROR_MAX_CHARS) ?? null;
    userStats.totalRequests = Math.max(userStats.totalRequests, st.totalRequests);
    userStats.lastUsedAt = Math.max(userStats.lastUsedAt, st.lastUsedAt);
  }
  const activePool = Array.from(allKeysMap.values()).filter(k =>
    Boolean(k.isActive && k.apiKey) && !isLegacyUserFreeLlmApiKey(k)
  );

  if (cleanEnvKeyValue(process.env.GEMINI_API_KEY) && !preferOnlyCustomKeys && isOwnerPairing(req.pairingId ?? null)) {
    const hasStudio = activePool.some(k => k.id === 'studio_primary_key' || (k.provider==='gemini' && k.apiKey.trim()===cleanEnvKeyValue(process.env.GEMINI_API_KEY)));
    if (!hasStudio) {
      activePool.push({
        id: 'studio_primary_key',
        name: 'Primary Studio Engine',
        provider: 'gemini',
        apiKey: cleanEnvKeyValue(process.env.GEMINI_API_KEY),
        model: 'gemini-3.5-flash-lite',
        isActive: true,
        rpmLimit: 60,
        status: 'healthy'
      });
    }
  }

  // Free candidate (keyless, signed-in no usable keys, or toggle
  // opt-in): the synthetic free-lane pool REPLACES the whole active
  // pool — own keys are never mixed into a free turn, and fencing
  // (freeTierTurn/execCtx) applies. Admission refusal empties the
  // pool so the turn shows the free refusal, never an own-key run
  // the user opted out of / has no usable key for.
  if (freeTierCandidate) {
    if (await admitFreeTierOnce(isBuildTurn)) {
      // Generic lanes: native-tool coding models only, priority
      // order (Kilo last — may train on prompts, labelled in its
      // key name and in the note below when it is in the pool).
      const freeKeys = await buildFreeProviderKeyConfigs({
        preferredLaneId: preferredFreeLane,
        explicitConsent: freeLanePinConsent,
      });
      if (freeKeys.length > 0) {
        activePool.splice(0, activePool.length, ...freeKeys);
        freeTierTurn = true;
        lastMessage += FREE_TIER_TURN_NOTE;
        const trainLabels = [...new Set(freeKeys.filter((k) => k.name.includes('may train on prompts')).map((k) => k.name.replace(/ free tier.*$/, '')))];
        const kiloNote = trainLabels.length
          ? ` শেষ বিকল্প ${trainLabels.join(', ')} প্রম্পট শেখার কাজে ব্যবহার করতে পারে — গোপন/ব্যক্তিগত কোড দেবেন না।`
          : '';
        // Caution lanes (xKiro/TokenHarbor in coding): labelled
        // last-resort lanes — disclose before any prompt rides one.
        const cautionNote = freeKeys.some((k) => k.name.includes('caution lane'))
          ? ' শেষ বিকল্প লেনে প্রম্পট কিছুদিন লগ থাকতে বা অন্য দেশের সার্ভার/অংশীদার প্রতিষ্ঠানের কাছে যেতে পারে — গোপন/ব্যক্তিগত কোড দেবেন না।'
          : '';
        const pinnedLane = preferredFreeLane ? freeProviderById(preferredFreeLane) : undefined;
        const pinNote = pinnedLane
          ? ` পছন্দের লেন: ${pinnedLane.label}${pinnedLane.terms.trainOnPrompts ? ' (প্রম্পট শেখার কাজে ব্যবহার করতে পারে)' : pinnedLane.cautionLabel ? ' (সতর্ক লেন)' : ''} — আগে এই লেন, ব্যর্থ হলে বাকি লেন।`
          : '';
        sendEvent({ type: 'action', action: `🆓 এই টার্নটা ফ্রি সার্ভিসে চলছে${pinNote} — প্রম্পটটা তৃতীয় পক্ষের ফ্রি মডেলের কাছে যাচ্ছে, গোপন/ব্যক্তিগত কোড দেবেন না। নিজের API key থাকলে ফ্রি জায়গার অপেক্ষা লাগে না ও বেশি টুল পাওয়া যায়, তবে সেই key-এর নিজের ফ্রি সীমা থাকে।${kiloNote}${cautionNote}` });
      } else if (!freeTierRefusalMessage) {
        // Admitted but every coding lane is parked/unconfigured:
        // graceful Bengali exhaustion, never an owner-key fallback.
        freeTierRefusalMessage = FREE_TIER_UNAVAILABLE_MESSAGE_BN;
      }
    }
    // Admission refused: fall through to the empty-pool abort below,
    // which shows the caps refusal message instead of no-keys.
    if (!freeTierTurn) activePool.splice(0, activePool.length);
  }

  if (activePool.length === 0) {
    const candidateFiles = [
      ...(validPriorCheckpoint?.doneFiles ?? []),
      ...(validPriorCheckpoint?.checkpoint?.mutatedFiles ?? []),
    ];
    const doneFiles = await verifyFilesOnDisk(sessionId, candidateFiles);
    const pendingFiles = sessionId && !browserWork
      ? await syncPlanTasksProgress(sessionId, doneFiles)
      : [...(validPriorCheckpoint?.pendingFiles ?? [])];
    const failedFiles = [...(validPriorCheckpoint?.failedFiles ?? [])];
    const noKeyMsg = freeTierRefusalMessage
      ? freeTierRefusalMessage
      : hasIncompleteCheckpoint && (doneFiles.length > 0 || pendingFiles.length > 0)
      ? `⚠️ কোনো সচল প্রোভাইডার কী পাওয়া যায়নি। আগের কাজ সংরক্ষিত আছে (${String(doneFiles.length)}টি ফাইল ডিস্কে সেভড: ${doneFiles.slice(0, 8).join(', ') || 'none'})। বাকি কাজ: ${pendingFiles.slice(0, 8).join(', ') || 'none'}। Keys ট্যাবে একটি সচল API কী যোগ করে "Continue" লিখুন।`
      : "⚠️ কোনো সচল API key পাওয়া যায়নি! Keys ট্যাবে Gemini / Groq / OpenRouter API key যোগ করুন।";
    addSystemLog({
      level: 'error',
      category: 'auth',
      message: 'রিকোয়েস্ট বাতিল: কোনো সচল API key পাওয়া যায়নি। মূল মডেল বন্ধ রাখা হয়েছে।'
    });
    sendEvent({
      type: "error",
      error: noKeyMsg,
      // Cap refusal shape {code, messageBn} (S3 -> UI contract).
      ...(freeTierRefusalCode ? { code: freeTierRefusalCode, messageBn: noKeyMsg } : {}),
      isAuthError: true,
      isExhausted: hasIncompleteCheckpoint,
      doneFiles,
      pendingFiles,
      failedFiles,
    });
    await finishTurn({
      status: hasIncompleteCheckpoint ? 'exhausted' : 'error',
      doneFiles,
      pendingFiles,
      failedFiles,
      finalError: noKeyMsg,
      isAuthError: true,
      isExhausted: hasIncompleteCheckpoint,
    });
    releaseFreeSlotOnce(); // H2: deferred-admission slot leak
    return;
  }

  const excludedKeyIds = new Set<string>();
  let previewMtimeBefore: number | null = null;
  try {
    previewMtimeBefore = (await fs.stat(path.resolve(process.cwd(), sessionPreviewTarget))).mtimeMs;
  } catch { /* no preview yet — any file afterwards is this turn's work */ }
  let lastUsedModel: string | null = null;

  const maxAttempts = Math.min(activePool.length * 2, 48); // bounded failover even with all free models in pool
  let attempts = 0;
  // STEP 15 (a): one checkpoint for the whole turn — every key attempt
  // resumes from it, and reload/restart/exhaustion persist & resume from it.
  const turnCheckpoint = newTurnCheckpoint();
  if (validPriorCheckpoint && hasIncompleteCheckpoint) {
    const savedCp = validPriorCheckpoint.checkpoint;
    const candidateFiles = [
      ...(validPriorCheckpoint.doneFiles ?? []),
      ...(savedCp?.mutatedFiles ?? []),
    ];
    const verifiedDiskFiles = await verifyFilesOnDisk(sessionId, candidateFiles);
    const remainingPlanTasks = sessionId && !browserWork
      ? await syncPlanTasksProgress(sessionId, verifiedDiskFiles)
      : [...(validPriorCheckpoint.pendingFiles ?? [])];
    if (verifiedDiskFiles.length > 0) {
      turnCheckpoint.mutatedFiles = verifiedDiskFiles;
      turnCheckpoint.didMutateFiles = true;
      turnCheckpoint.calledAnyTool = true;
    } else if (savedCp?.calledAnyTool) {
      turnCheckpoint.calledAnyTool = true;
    }
    if (savedCp) {
      // B04-M1: plan/skills/compile state is same-turn state — a fresh
      // follow-up must not skip PLAN-FIRST or inherit a stale verdict.
      turnCheckpoint.planCompleted = req.resumeFromRestart ? Boolean(savedCp.planCompleted) : false;
      // C21-M6: preloaded frontend-design/developer already count as
      // read — no duplicate 16k read_skill to satisfy the gate.
      turnCheckpoint.skillsRead = req.resumeFromRestart
        ? [...(savedCp.skillsRead ?? [])]
        : preloadedSkillNames.filter((n) => n === 'frontend-design' || n === 'frontend-developer');
      // A04-M3: a fresh follow-up turn (not a restart resume of the
      // same turn) gets fresh repair/review/verify budgets — restoring
      // spent repairRounds/reviewed/verificationDone denied repairs
      // and skipped reviewer/final verify on new work. Same-turn
      // restart resume restores everything below.
      turnCheckpoint.verificationDone = req.resumeFromRestart ? Boolean(savedCp.verificationDone) : false;
      // D-slice: a resumed turn keeps the previous turn's compile
      // verdict (and buildExecCtx seeds execCtx.lastCompileVerdict
      // from it), so the loops do not re-run a check that already
      // produced a verdict.
      turnCheckpoint.compileVerdict = req.resumeFromRestart ? savedCp.compileVerdict : undefined;
      turnCheckpoint.reviewed = req.resumeFromRestart ? Boolean(savedCp.reviewed) : false;
      turnCheckpoint.repairRounds = req.resumeFromRestart ? (savedCp.repairRounds ?? 0) : 0;
      turnCheckpoint.repairOutputTokens = req.resumeFromRestart ? (savedCp.repairOutputTokens ?? 0) : 0;
      if (req.resumeFromRestart) {
        turnCheckpoint.verifyFailures = savedCp.verifyFailures ?? 0;
        turnCheckpoint.verificationFailedThisTurn = Boolean(savedCp.verificationFailedThisTurn);
        turnCheckpoint.repairBriefOutstanding = Boolean(savedCp.repairBriefOutstanding);
        turnCheckpoint.repairMeteringActive = Boolean(savedCp.repairMeteringActive);
        turnCheckpoint.verifyEscalationParked = savedCp.verifyEscalationParked ?? '';
        turnCheckpoint.failedToolCalls = savedCp.failedToolCalls ?? 0;
        turnCheckpoint.consecutiveToolFailures = savedCp.consecutiveToolFailures ?? 0;
        turnCheckpoint.lastToolFailedName = savedCp.lastToolFailedName;
        turnCheckpoint.lastToolFailedError = savedCp.lastToolFailedError;
        turnCheckpoint.toolCallCounts = { ...(savedCp.toolCallCounts ?? {}) };
        turnCheckpoint.mutatedChars = savedCp.mutatedChars ?? 0;
        turnCheckpoint.escalatedToOpenRouter = Boolean(savedCp.escalatedToOpenRouter);
        turnCheckpoint.repeatedCompileFailures = savedCp.repeatedCompileFailures ?? 0;
        turnCheckpoint.buildTestSkipped = savedCp.buildTestSkipped;
        turnCheckpoint.repairMeteringRounds = savedCp.repairMeteringRounds ?? 0;
        turnCheckpoint.visualQaSkippedNoted = savedCp.visualQaSkippedNoted;
        turnCheckpoint.buildTestSkippedNoted = savedCp.buildTestSkippedNoted;
        turnCheckpoint.gatesSkippedNoted = savedCp.gatesSkippedNoted;
        turnCheckpoint.visualQaSkipped = savedCp.visualQaSkipped;
        turnCheckpoint.gatesSkipped = savedCp.gatesSkipped;
      }
      if (req.resumeFromRestart) {
        // R2-P2-S01-M5: restore granted extensions together with the
        // rounds they extended; pre-fix checkpoints have none
        // recorded, so derive from repairRounds (each repair granted
        // +2) rather than resuming with zero rounds. R2-P3-S01-L1:
        // ONLY on a restart resume — a fresh follow-up turn restoring
        // extensions without roundsCompleted got up to 8 extra rounds
        // (and was denied its own final-round extension).
        turnCheckpoint.roundExtensions = savedCp.roundExtensions ?? savedCp.repairRounds ?? 0;
        turnCheckpoint.finalRoundExtensions = savedCp.finalRoundExtensions ?? 0;
        turnCheckpoint.roundsCompleted = savedCp.roundsCompleted ?? 0;
        turnCheckpoint.continuationNudges = savedCp.continuationNudges ?? 0;
        turnCheckpoint.turnStartedAtMs = savedCp.turnStartedAtMs ?? 0;
        turnCheckpoint.committedText = validPriorCheckpoint.committedText || '';
        turnCheckpoint.geminiLastToolResults = savedCp.geminiLastToolResults || '';
        turnCheckpoint.geminiHasProgress = Boolean(savedCp.geminiHasProgress || verifiedDiskFiles.length > 0);
        if (savedCp.openAiTailMessages && savedCp.openAiTailMessages.length > 0) {
          turnCheckpoint.openAiMessages = savedCp.openAiTailMessages.map((m) => ({
            role: m.role,
            content: m.content,
            ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
            ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
          }));
          // R2-P3-S01-M2: mark the tail as checkpoint-restored so the
          // OpenAI loop always sanitises it (see streamOpenAICompatible).
          turnCheckpoint.openAiTailRestored = true;
        }
      }
    }
    if (req.resumeFromRestart && validPriorCheckpoint.failedFiles?.length) {
      turnCheckpoint.failedFiles = [...validPriorCheckpoint.failedFiles];
    }
    const resumeSummaryLines = [
      // Clone-ownership follow-up (live 2026-12-06 ~04:17): the pending
      // tasks below are the PREVIOUS turn's unfinished work for this
      // chat — background, not the current request. When the user asked
      // for something else (e.g. cloning a repo) and that path then
      // failed, the turn silently resumed these old tasks instead of
      // reporting the failure. The current message always takes
      // precedence; return to the pending tasks only when it asks to
      // continue them (e.g. "Continue") or after the current request
      // is done. This keeps the exhaustion/restart resume flows (their
      // message IS the continuation) while stopping the silent hijack.
      'These pending tasks are the PREVIOUS turn\'s unfinished work for this chat — background, NOT the current request. Do the user\'s current message FIRST; only return to these pending tasks if the current message asks to continue them (e.g. "Continue") or after the current request is done. If the current request fails, report the failure — do not silently switch to these tasks.',
      verifiedDiskFiles.length > 0
        ? `Files ALREADY completed & saved on disk (DO NOT rewrite or redo these unless fixing an explicit defect): ${verifiedDiskFiles.join(', ')}`
        : 'Files completed so far: (none yet)',
      remainingPlanTasks.length > 0
        ? `Remaining pending tasks / files to finish next: ${remainingPlanTasks.join(', ')}`
        : 'Remaining tasks: inspect existing workspace files and complete any unfinished requirements before verifying.',
      validPriorCheckpoint.failedFiles?.length
        ? `Files that failed earlier and still need attention: ${validPriorCheckpoint.failedFiles.join(', ')}`
        : '',
    ].filter(Boolean).join('\n');
    lastMessage += `\n\n[SAVED CHECKPOINT RESUME — CONTINUE FROM CHECKPOINT WITHOUT REDOING COMPLETED FILES]:\n${resumeSummaryLines}`;
    emitActionStep(
      sendEvent,
      'command',
      req.resumeFromRestart ? 'Resumed interrupted turn after server restart' : 'Resuming from saved checkpoint',
      `${String(verifiedDiskFiles.length)} saved file(s) · ${String(remainingPlanTasks.length)} pending task(s)`,
      { status: 'done' },
    );
    sendEvent({
      type: 'action',
      action: `🔄 Checkpoint loaded: ${String(verifiedDiskFiles.length)} saved file(s) kept on disk, ${String(remainingPlanTasks.length)} remaining task(s). Continuing without redoing finished files...`,
    });
  }

  turnCheckpoint.onSync = (cp) => {
    const openAiTail = cp.openAiMessages ? openAiTailForCheckpoint(cp.openAiMessages) : undefined;
    syncTurnCheckpointData(activeTurn, {
      roundsCompleted: cp.roundsCompleted,
      mutatedFiles: cp.mutatedFiles,
      didMutateFiles: cp.didMutateFiles,
      calledAnyTool: cp.calledAnyTool,
      planCompleted: cp.planCompleted,
      skillsRead: cp.skillsRead,
      repairRounds: cp.repairRounds,
      roundExtensions: cp.roundExtensions,
      finalRoundExtensions: cp.finalRoundExtensions,
      repairOutputTokens: cp.repairOutputTokens,
      turnStartedAtMs: cp.turnStartedAtMs,
      verificationDone: cp.verificationDone,
      // D-slice: persist the deterministic compile verdict with the
      // rest of the checkpoint (a resume reads it instead of
      // re-running the check).
      compileVerdict: cp.compileVerdict,
      continuationNudges: cp.continuationNudges,
      reviewed: cp.reviewed,
      verifyFailures: cp.verifyFailures,
      verificationFailedThisTurn: cp.verificationFailedThisTurn,
      repairBriefOutstanding: cp.repairBriefOutstanding,
      repairMeteringActive: cp.repairMeteringActive,
      verifyEscalationParked: cp.verifyEscalationParked,
      failedToolCalls: cp.failedToolCalls,
      consecutiveToolFailures: cp.consecutiveToolFailures,
      lastToolFailedName: cp.lastToolFailedName,
      lastToolFailedError: cp.lastToolFailedError,
      toolCallCounts: cp.toolCallCounts,
      mutatedChars: cp.mutatedChars,
      escalatedToOpenRouter: cp.escalatedToOpenRouter,
      repeatedCompileFailures: cp.repeatedCompileFailures,
      buildTestSkipped: cp.buildTestSkipped,
      repairMeteringRounds: cp.repairMeteringRounds,
      visualQaSkippedNoted: cp.visualQaSkippedNoted,
      buildTestSkippedNoted: cp.buildTestSkippedNoted,
      gatesSkippedNoted: cp.gatesSkippedNoted,
      visualQaSkipped: cp.visualQaSkipped,
      gatesSkipped: cp.gatesSkipped,
      geminiLastToolResults: cp.geminiLastToolResults || undefined,
      geminiHasProgress: cp.geminiHasProgress,
      openAiTailMessages: openAiTail,
    });
  };
  turnCheckpoint.onFailover = (info) => {
    recordTurnFailedApi(activeTurn, {
      keyId: info.keyId,
      keyName: info.keyName || info.provider || 'API',
      provider: info.provider || 'unknown',
      model: info.model,
      reason: info.reason,
      statusCode: info.statusCode,
      timestamp: Date.now(),
    });
  };
  turnCheckpoint.onFailedFile = (fp) => {
    recordTurnFailedFile(activeTurn, fp);
  };
  // Initial checkpoint save so interrupted turns immediately survive crash/refresh
  turnCheckpoint.onSync(turnCheckpoint);

  let succeeded = false;
  let freeServedByFreeAi = false; // H1: legacy breaker attribution
  // R2-P2-S14-L8: set when a chat-dumped build's preview verification
  // FAILED — such a build must not be cached and re-served. (Agent-loop
  // builds are covered at the store gate via turnCheckpoint
  // verificationDone/compileVerdict.)
  let buildVerificationFailed = false;
  let sawDailyFreeLimit = false;
  let sawRateLimit = false;
  let sawProviderOverload = false;
  let sawAuthError = false;
  let sawNetworkError = false;
  // Per-minute-limit tracking for the all-keys-RPM wait-and-retry: RPM/TPM
  // budgets roll over every minute, so if every key failed only on RPM/TPM
  // (never daily, never auth), the turn waits once and retries the pool.
  let sawRpmLimit = false;
  let lastRetryAfterSec = 60;
  let didMinuteRolloverRetry = false;
  let didNetworkRetry = false;
  let lastFailureMessage = '';
  // R1 C1: a tool-failure escalation parks the OpenRouter :free model
  // here (escalatedModel) and steers the next key selection at an
  // OpenRouter key (effectivePreferredProvider — preferredProvider itself
  // is a const destructure of the request). sawEscalation records that
  // the turn ended on an escalation, so the final error can say the
  // OpenRouter key is missing instead of blaming the provider.
  // H2 (R1): a parked tool-failure escalation — when the cheap loop
  // fires on a key whose provider cannot serve an OpenRouter model id, it
  // throws EscalateToOpenRouterError; the catch below parks the model here,
  // and the next key attempt prefers an OpenRouter key and uses this model
  // instead of routeTurnModel's head. Hydrogen is never the target.
  let escalatedModel: string | null = null;
  let effectivePreferredProvider = preferredProvider;
  let sawEscalation = false;
  const failedGeminiModels = new Set<string>();
  // Turn-scoped (model -> keyIds) map of pairs that already 429'd this
  // turn. A 429 rotates keys on the SAME model; only when EVERY Gemini key
  // has 429'd on that model does the turn drop to the next live model.
  const gemini429ByModel = new Map<string, Set<string>>();
  const geminiKeyIds = new Set(activePool.filter((k) => k.provider === 'gemini').map((k) => k.id));

  // The task this turn is really doing — MODE-DRIVEN (2026-12-02, user:
  // "মোড দিয়ে চালাও"): modeTurnTask maps the UI mode to the routing
  // task, so coding mode is always coding, chat is cheap unless the
  // message is a genuine build request (which escalates to coding),
  // search/image are always chat. This feeds buildGeminiModelChain
  // (orderGeminiChain) below and the OpenRouter/Groq branch's
  // routeTurnModel, so no provider bypasses mode routing. The
  // "Selected key …" step reads chain[0], so it shows the model that will
  // actually answer under mode routing too.
  // A20 L22: routing-off falls back to the text classification
  // (modeTurnTask's routingOff parameter).
  const turnTask = modeTurnTask(mode, initialLastMessage, (process.env.FREE_LLM_API_ROUTING || '').toLowerCase() === 'off');
  // C03-H5: owner preferences are owner-only + admissible + healthy.
  const rawSavedTaskPref = getPreferredModelForTask(turnTask);
  const savedTaskPref = rawSavedTaskPref && isOwnerPairing(req.pairingId ?? null)
    && isExplicitModelAdmissible(rawSavedTaskPref) && isModelHealthy(rawSavedTaskPref)
    ? rawSavedTaskPref : undefined;
  if (effectivePreferredProvider === 'all') {
    const desiredModel = safeSelectedModel || savedTaskPref;
    if (desiredModel) {
      const desiredProvider = providerOf(desiredModel);
      if (desiredProvider && desiredProvider !== 'freellmapi' && activePool.some((k) => k.provider === desiredProvider)) {
        effectivePreferredProvider = desiredProvider;
      }
    }
  }

  const buildGeminiModelChain = (primary?: string | null, explicitPrimary = false) => {
    const prefGemini = !explicitPrimary && savedTaskPref && providerOf(savedTaskPref) === 'gemini'
      ? gateGeminiPrimary(normalizeModelName('gemini', savedTaskPref))
      : null;
    const usablePrimary = prefGemini ?? gateGeminiPrimary(primary);
    const effectiveExplicitPrimary = explicitPrimary || Boolean(prefGemini);
    if (primary && !usablePrimary) {
      console.warn(`[orchestrator] Stored primary model ${primary} is paid-only/retired — excluded from the Gemini chain.`);
    }
    return orderGeminiChain({
      turnTask,
      primary: usablePrimary,
      explicitPrimary: effectiveExplicitPrimary,
      live: getChainForTask(turnTask, 'gemini', 12).map((e) => e.model),
      cheapGemini: cheapChain().filter((m) => m.startsWith('gemini-')),
      failed: failedGeminiModels,
      routingOff: (process.env.FREE_LLM_API_ROUTING || '').toLowerCase() === 'off',
    });
  };

  // SEC-M1 (full-code audit, Phase 2): reserve-then-send for the direct
  // agent path. selectBestKey's budget gate is check-then-send on
  // in-memory maps, so two concurrent turns could both pass at 499/500
  // and both send. reserveDailyUse is the atomic check+increment (the
  // serialised save chain in keyState.ts); a failed attempt refunds its
  // reservation (settled at the top of the next iteration, and once more
  // after the loop), and a success records with alreadyReserved so the
  // use is counted exactly once. `attemptReserved` holds the pending
  // reservation for the attempt currently running.
  let attemptReserved: { key: KeyConfig } | null = null;
  // A04-M1/H3: ONE execCtx per turn, reused across key/model attempts
  // and by the studio fallback — per-attempt copies reset the browser
  // drive budget, live-view count, compile-failure charge, etc., and
  // the fallback copy lost turnId/googleSub/onAskQuestion/live state.
  let sharedExecCtx: ToolExecutionContext | null = null;
  // B04-M3: builder hoisted out of the attempt loop so the studio
  // fallback (no attempt ran) gets the same live-session/budget ctx.
      const buildExecCtx = (): ToolExecutionContext => {
        if (sharedExecCtx) return sharedExecCtx;
        // Multi-tab: seed the turn's live tabs from the Browser tab so the
        // agent can drive tabs the user opened (not only its own). The
        // active tab is the one the user is looking at (else the first).
        const rawLiveTabs: unknown = req.liveTabs;
        const seededTabs = Array.isArray(rawLiveTabs)
          ? rawLiveTabs
              .filter((t): t is { id: string; url?: unknown } => isRecord(t) && typeof t.id === 'string')
              .slice(0, 4)
              .map((t) => ({ id: t.id, url: typeof t.url === 'string' ? t.url : undefined }))
          : [];
        // BRW-H1 (full-code audit, Phase 2): the agent path must not
        // drive a live session the caller does not own. Client-supplied
        // liveTabs are filtered through the same owner gate the HTTP
        // live routes enforce (S18-H8 / canAccessLiveSession) — a
        // foreign session id is dropped silently (its existence is not
        // confirmed to the caller), so a non-owner pairing can never
        // click, type, navigate, screenshot, or read page text inside
        // another pairing's signed-in tab. The pre-turn browser-work
        // session below is opened by this turn itself, so it is already
        // owned by the caller and is not filtered.
        const ownedSeededTabs = filterOwnedLiveTabs(seededTabs, req.pairingId ?? null);
        // BROWSER WORK: the browser was opened before the loop — every
        // browser_* tool call in this turn reuses that same session, so
        // the model never starts a second one (and never sees "no live
        // browser session yet"). It becomes the active tab (prepended to
        // the seeded list when not already there).
        const liveSessions = browserWorkLiveSessionId
          ? (ownedSeededTabs.some((t) => t.id === browserWorkLiveSessionId)
              ? ownedSeededTabs
              : [{ id: browserWorkLiveSessionId, url: browserWork?.url }, ...ownedSeededTabs].slice(0, 4))
          : ownedSeededTabs;
        const seededActive = liveSessions.find((t) => t.id === req.activeLiveTabId) ?? liveSessions.at(0);
        const activeTab = browserWorkLiveSessionId
          ? { id: browserWorkLiveSessionId, url: browserWork?.url }
          : seededActive;
        const ctx: ToolExecutionContext = {
          sessionId,
          // S13-H3: the background job this turn belongs to (undefined for
          // chat turns) — the loops stop when that job is cancelled.
          jobId: req.jobId,
          turnId,
          // C4 (2026-12-02): whose GitHub token this turn's agent tools
          // use — from the chat request's pairing cookie (null = legacy).
          pairingId: req.pairingId ?? null,
          // 2026-12-06: the signed-in account's Firebase uid, resolved
          // once per turn (turnGoogleSub). The OmO planner + parallel
          // coders forward it so the router draws the caller's own
          // Firestore pool keys. Null = signed out (fail-closed).
          googleSub: turnGoogleSub ?? null,
          // S4 visual QA: the request origin resolves the public preview
          // URL for the remote browser worker's screenshot.
          origin: req.origin,
          liveSessions,
          liveSessionId: activeTab?.id,
          liveSessionUrl: activeTab?.url,
          // ANY-SITE browser work: marks this turn's execCtx so the
          // vision-in-the-loop hook + drive-step budget in
          // executeToolWithLiveEvents apply to its browser_* calls.
          browserWork: browserWork ? { site: browserWork.site, url: browserWork.url, task: browserWork.action } : undefined,
          // Antigravity coder engine for this turn's parallel build
          // ('chat' default) — the omo_coordinate hook threads it into
          // tryRunParallelBuild.
          coderEngine: req.coderEngine,
          // Phase 5 — the task's drive budget starts when the browser
          // opened for it (40 actions / 10 minutes); the gate spends
          // it, and the step detail shows the progress.
          browserTaskBudget: browserWork ? newBrowserTaskBudget() : undefined,
          // R2 L-3: the deterministic pre-turn open already spent one
          // drive step (browserWorkPreTurnDriveSteps = 1 when the
          // browser-work goto succeeded), so the "n/40" progress
          // starts at 1/40, not 0/40 with the tab already open.
          browserDriveSteps: browserWorkPreTurnDriveSteps > 0 ? browserWorkPreTurnDriveSteps : undefined,
          // Per-agent usage: sub-agent calls made through tools (OmO
          // planner, parallel coders, vision-in-the-loop) record their
          // tokens on this turn's ledger instead of dropping them.
          usageLedger,
          // D-slice: seed the deterministic compile verdict from a
          // restored checkpoint (undefined on a fresh turn) — the
          // loops' syncCheckpoint() carries it back into the
          // checkpoint, so a verdict survives key rotations.
          lastCompileVerdict: turnCheckpoint.compileVerdict,
          // Browse-job cancel: long worker polls check this every round so
          // a stopped turn ends the poll instead of hanging up to 10 min.
          // S13-H3: job turns also stop when their job is cancelled.
          isCancelled: () => isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId }),
          onAskQuestion: (questions) => {
            // S01 M-4 (R1): longer id (16 base36 chars, not 6) + the
            // asking pairing stamped on the entry, so only that pairing
            // may answer it — the route checks pendingQuestionOwner.
            const questionId = `q_${String(Date.now())}_${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
            return new Promise((resolve) => {
              const timer = setTimeout(() => {
                if (pendingQuestionResolvers.delete(questionId)) {
                  clearPendingQuestionFromTurn(sessionId, questionId);
                  resolve({ answers: {}, skipped: true, notes: 'Timed out waiting for response.' });
                }
              }, 120000);
              timer.unref?.();
              pendingQuestionResolvers.set(questionId, { resolve, timer, ownerKey: ownerKeyForPairing(req.pairingId ?? null), googleSub: turnGoogleSub ?? null, sessionId, jobId: req.jobId });
              // Note: page reload/disconnect must NOT auto-skip ask_question;
              // the modal re-hydrates when the client re-attaches, and
              // explicit Stop / Take over cancels via cancelPendingQuestions.
              sendEvent({
                type: 'ask_question',
                questionId,
                questions,
              });
            });
          },
          onAgentStep: (agentStep) => {
            emitActionStep(sendEvent, agentStep.kind, agentStep.label, agentStep.detail, {
              id: agentStep.id,
              status: agentStep.status,
              durationSec: agentStep.durationSec,
              isError: agentStep.status === 'error',
              output: agentStep.output,
            });
          },
        };
        // Free tier: mark so tool execution enforces the allowlist
        // and the loop skips MCP/verify/escalation for this turn.
        if (freeTierTurn) markFreeTierExecCtx(ctx);
        ctx.repeatedCompileFailures = turnCheckpoint.repeatedCompileFailures;
        ctx.buildTestSkipped = turnCheckpoint.buildTestSkipped;
        ctx.visualQaSkipped = turnCheckpoint.visualQaSkipped;
        ctx.gatesSkipped = turnCheckpoint.gatesSkipped;
        sharedExecCtx = ctx;
        return ctx;
      };

  const reserveKeyDailyUse = (key: KeyConfig): Promise<boolean> =>
    key.googleSub
      ? persistReserveDailyUse(key.provider, key.apiKey, key.googleSub)
      : persistReserveDailyUse(key.provider, key.apiKey);
  const settleAttemptReservation = async (): Promise<void> => {
    if (!attemptReserved || succeeded) return;
    const pending = attemptReserved;
    attemptReserved = null;
    // R2-P2-S05-M2: refund only units that never delivered — rounds
    // that already replied stay counted.
    await settleKeyAttemptAccounting(pending.key, false).catch(() => 0);
  };

  while (attempts < maxAttempts && !succeeded) {
    attempts++;
    // Settle the previous attempt's reservation before selecting the
    // next key, so a failed attempt's held use is freed promptly.
    await settleAttemptReservation();

    // Select the best key: prioritizes remembered working key, otherwise rotates through every remaining active key.
    // A parked tool-failure escalation overrides the provider preference:
    // the next attempt must land on an OpenRouter key (selectBestKey falls
    // back to the unfiltered pool when no OpenRouter key exists).
    const { key, reason: selectionReason } = selectBestKey(activePool, effectivePreferredProvider, excludedKeyIds, reqStickyKeyId ?? getLastSuccessfulKeyId(turnGoogleSub ?? turnOwnerKey), preferredFreeLane, freeLanePinConsent);

    if (key) {
      excludedKeyIds.add(key.id);
      getOrCreateStats(key.id, key.googleSub);
      // SEC-M1: reserve one daily use BEFORE any send on this key. When
      // the budget is already exhausted the key is skipped (like the
      // router path's `continue`) instead of sending past the cap.
      const reserved = isFreeTierKeyId(key.id) ? true : await reserveKeyDailyUse(key).catch(() => false);
      if (!reserved) {
        sawDailyFreeLimit = true;
        sendEvent({ type: 'action', action: `⏳ ${key.name}: daily budget reached — trying the next key...` });
        continue;
      }
      beginKeyAttemptAccounting(key);
      attemptReserved = { key };
      if (selectionReason) {
        sendEvent({ type: "action", action: `🔑 ${selectionReason}: ${key.name}` });
      }
      // R1 F2: the displayed model must be the one the turn will
      // actually attempt first — the head of the gated Gemini chain —
      // not the raw explicit id. An excluded explicit id (e.g. a stored
      // gemini-3.1-pro) is dropped by the chain gate, so naming it here
      // would tell the user they got a model they never get.
      const activeModel = key.provider === 'gemini'
        ? (buildGeminiModelChain(explicitGeminiModel || normalizeModelName('gemini', key.model))[0] ?? 'gemini-3.8-flash')
        : (key.model || 'default');
      sendEvent({
        type: "key_active",
        keyId: key.id,
        keyName: key.name,
        provider: key.provider,
        model: activeModel,
        isCustomKey: key.id !== 'studio_primary_key'
      });
      sendEvent({
        type: "action",
        action: `Routing via ${key.name} (${key.provider.toUpperCase()} • ${activeModel})...`
      });
      // M15: this step must not claim "Connected" before any
      // connection exists — no network call has happened yet. Emit
      // it as a running "Selected key" step and upgrade it to
      // "Connected" only after the first successful model round on
      // this key (recordKeySuccess, both provider branches below);
      // a key that never serves a round is marked error in the
      // catch below, so it never spins forever.
      let keyConnected = false;
      const keyStepId = emitActionStep(
        sendEvent,
        'command',
        `Selected key ${key.name} (${activeModel})`,
        `${key.provider.toUpperCase()} • ${activeModel}`,
        { status: 'running' }
      );

      try {
        if (key.provider === 'gemini') {
          const cleanGeminiKey = key.apiKey.trim().replace(/^["']|["']$/g, '');
          let client = new GoogleGenAI({
            apiKey: cleanGeminiKey,
            // ERR-H3: bound the planner call — a hung provider used to
            // stall the turn forever (120 s matches the per-round abort).
            httpOptions: {
              headers: {
                "User-Agent": "aistudio-build"
              },
              timeout: 120_000
            }
          });
          const geminiChain = buildGeminiModelChain(explicitGeminiModel || normalizeModelName('gemini', key.model), Boolean(explicitGeminiModel));
          // FIX (2026-11-27): when every model in the chain was already
          // marked failed this turn, geminiChain is EMPTY and the candidate
          // loop below runs zero times — fullText stays '' and the code
          // fell through to `done` with an empty reply (silent success).
          // An empty chain is a failure, not a success.
          if (geminiChain.length === 0) {
            throw new Error('All Gemini models in this turn\u2019s chain were already tried and failed — rotating to the next key.');
          }
          let fullText = '';
          let usedModel = geminiChain[0];
          let geminiChainErr: unknown = null;
          let triedVertexExpress = false;

          for (let modelIdx = 0; modelIdx < geminiChain.length; modelIdx++) {
            if (isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId })) break;
            const candidateModel = geminiChain[modelIdx];
            usedModel = candidateModel;
            try {
              const execCtx = buildExecCtx();

              fullText = await runGeminiAgentLoop(
                client,
                candidateModel,
                mode,
                systemOptions,
                history,
                lastMessage,
                initialLastMessage,
                sendEvent,
                execCtx,
                key,
                allowTools,
                usageLedger,
                turnCheckpoint,
                // A20 H7: high planning effort runs in high-thinking mode.
                turnReasoningEffort(initialLastMessage, turnTask)
              );
              geminiChainErr = null;
              break;
            } catch (mErr: unknown) {
              // Explicit Stop/Take over: never rotate or record a model error.
              if (isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId })) {
                geminiChainErr = null;
                break;
              }
              if (isEscalateToOpenRouterError(mErr)) throw mErr;
              geminiChainErr = mErr;
              const mMsg = errMsgText(mErr, '', [cleanGeminiKey]);
              const mStatus = errStatusNum(mErr);
              if (!triedVertexExpress && cleanGeminiKey.startsWith('AQ.') && /ACCESS_TOKEN_TYPE_UNSUPPORTED|API key not valid/i.test(mMsg)) {
                triedVertexExpress = true;
                try {
                  client = new GoogleGenAI({
                    vertexai: true,
                    apiKey: cleanGeminiKey,
                    // ERR-H3: same 120 s bound as the main-loop client.
                    httpOptions: { headers: { "User-Agent": "aistudio-build" }, timeout: 120_000 }
                  });
                  const vExecCtx = buildExecCtx();
                  fullText = await runGeminiAgentLoop(
                    client,
                    candidateModel,
                    mode,
                    systemOptions,
                    history,
                    lastMessage,
                    initialLastMessage,
                    sendEvent,
                    vExecCtx,
                    key,
                    allowTools,
                    usageLedger,
                    turnCheckpoint,
                    // A20 H7: high planning effort runs in high-thinking mode.
                    turnReasoningEffort(initialLastMessage, turnTask)
                  );
                  geminiChainErr = null;
                  break;
                } catch (vErr: unknown) {
                  if (isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId })) {
                    geminiChainErr = null;
                    break;
                  }
                  if (isEscalateToOpenRouterError(vErr)) throw vErr;
                  geminiChainErr = vErr;
                }
              }
              const nextBackupModel = geminiChain[modelIdx + 1];
              const isQuota = mStatus === 429 || /429|quota|resource_exhausted|rate limit|free-models-per-day/i.test(mMsg);
              if (isQuota) {
                let hitKeys = gemini429ByModel.get(candidateModel);
                if (!hitKeys) { hitKeys = new Set(); gemini429ByModel.set(candidateModel, hitKeys); }
                hitKeys.add(key.id);
                const allKeysHit = shouldDropGeminiModel(hitKeys, geminiKeyIds);
                if (allKeysHit) {
                  failedGeminiModels.add(candidateModel);
                  recordTurnFailedApi(activeTurn, { keyId: key.id, keyName: key.name, provider: key.provider, model: candidateModel, reason: '429 rate/quota limit across keys', statusCode: 429, timestamp: Date.now() });
                  const nextLabel = nextBackupModel || 'next available provider';
                  sendEvent({
                    type: "action",
                    action: `⚡ ${key.name} (${candidateModel}): সব কী-তে লিমিট — ${nextLabel}-এ যাওয়া হচ্ছে...`
                  });
                  emitActionStep(sendEvent, 'command', `Failover: ${candidateModel} → ${nextLabel}`, 'All Gemini keys hit 429 quota limit', { status: 'done' });
                  continue;
                }
                sendEvent({
                  type: "action",
                  action: `⚡ ${key.name} (${candidateModel}): quota/429 limit — rotating to next key, same model...`
                });
                break;
              }
              const isAuth = isPermanentInvalidKeyError(mStatus, mMsg) || /401/i.test(mMsg);
              const isNetwork = isNetworkErrorMessage(mMsg);
              const isModelRetryable =
                mStatus === 503 ||
                mStatus === 404 ||
                isNetwork ||
                /503|404|high demand|UNAVAILABLE|not found|not supported/i.test(mMsg);
              if (isAuth || !isModelRetryable) throw geminiChainErr;
              const failReason = isNetwork ? 'network/timeout error' : `HTTP ${String(mStatus || 503)} unavailable`;
              recordTurnFailedApi(activeTurn, { keyId: key.id, keyName: key.name, provider: key.provider, model: candidateModel, reason: scrubKeyMaterial(failReason), statusCode: mStatus, timestamp: Date.now() });
              const nextLabel = nextBackupModel || 'next API key';
              if (isNetwork) {
                sendEvent({
                  type: "action",
                  action: `⚠️ নেটওয়ার্ক সমস্যায় ${candidateModel} সাড়া দেয়নি — ${nextLabel} দিয়ে আবার চেষ্টা করা হচ্ছে...`
                });
                emitActionStep(sendEvent, 'command', `Failover: ${candidateModel} → ${nextLabel}`, 'Network/timeout error — retrying', { status: 'done' });
              } else {
                failedGeminiModels.add(candidateModel);
                sendEvent({
                  type: "action",
                  action: `⚡ ${candidateModel} unavailable (${failReason}) — moving to ${nextLabel}...`
                });
                emitActionStep(sendEvent, 'command', `Failover: ${candidateModel} → ${nextLabel}`, failReason, { status: 'done' });
              }
            }
          }

          if (isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId })) {
            await settleAttemptReservation();
            emitActionStep(sendEvent, 'command', `Stopped (${key.name})`, 'Cancelled by user', { id: keyStepId, status: 'done' });
            break;
          }

          if (geminiChainErr) {
            throw geminiChainErr instanceof Error
              ? geminiChainErr
              : new Error(errMsgText(geminiChainErr, 'Gemini model chain failed'));
          }

          const deliveredUses = await settleKeyAttemptAccounting(key, true);
          attemptReserved = null;
          await recordKeySuccess(key.id, key.provider, key.apiKey, { alreadyReserved: true, count: deliveredUses }, key.googleSub ?? null);
          if (isFreeTierKeyId(key.id)) {
            const laneId = freeProviderIdForKeyId(key.id);
            if (laneId) noteFreeProviderSuccess(laneId, undefined, key.model, { countAttempt: false });
          }
          // M15: first successful model round on this key — the
          // "Selected key" step may now honestly say "Connected".
          keyConnected = true;
          emitActionStep(sendEvent, 'command', `Connected ${key.name} (${usedModel})`, `${key.provider.toUpperCase()} • ${usedModel}`, { id: keyStepId, status: 'done' });
          lastUsedModel = usedModel;
          addSystemLog({
            level: 'success',
            category: 'execution',
            keyName: key.name,
            provider: key.provider,
            model: usedModel,
            message: `✓ Success: ${key.name} responded successfully (${usedModel}). Saved as sticky key for next turn.`
          });
          // H32 (round-2): chat-dumped HTML used to auto-deploy with no
          // plan/verify gate. When the turn already wrote (and verified)
          // files, the files ARE the build — chat HTML must not overwrite
          // them. Deploy the chat text only when no file was written, and
          // announce success only if it verifies.
          if (!turnCheckpoint.didMutateFiles) {
            const deployed = await autoDeployWebsiteFromText(fullText, sessionId);
            if (deployed.success) {
              const previewUrl = deployed.url || "/projects/index.html";
              // R2-P3-S10-L5: a partial multi-page deploy must not
              // announce as full success — surface the failed pages.
              const partialNote = deployed.partialFailure ? ` ⚠️ Partial deploy: ${deployed.partialFailure}` : '';
              // Free tier: no verify (worker wake, R04 §6) — deploy
              // the preview, report the skip honestly below. Verify
              // stays skipped even when freeTierWorkerBudgetAvailable()
              // (caps) would allow a wake: no free turn may wake the
              // worker in this slice (also: no worker ping, no MCP,
              // no parallel coders, compile tool withheld).
              const chatExecCtx: ToolExecutionContext = { sessionId, jobId: req.jobId, origin: req.origin, usageLedger, pairingId: req.pairingId ?? null };
              const verification = freeTierTurn
                ? { ok: true, brief: 'Free tier: verification skipped.', buildTestSkipped: 'free tier — verification skipped' }
                : await verifyBuiltSite(previewUrl, sendEvent, chatExecCtx);
              // C19-L5: chat dump is a mutation; skip channels reach
              // the checkpoint so advisory builds are never cached.
              turnCheckpoint.didMutateFiles = true;
              if (deployed.path) turnCheckpoint.mutatedFiles = [...new Set([...turnCheckpoint.mutatedFiles, deployed.path])];
              turnCheckpoint.buildTestSkipped = verification.buildTestSkipped ?? chatExecCtx.buildTestSkipped;
              turnCheckpoint.visualQaSkipped = verification.visualQaSkipped ?? chatExecCtx.visualQaSkipped;
              turnCheckpoint.gatesSkipped = verification.gatesSkipped ?? chatExecCtx.gatesSkipped;
              turnCheckpoint.verificationDone = verification.ok && !turnCheckpoint.buildTestSkipped && !turnCheckpoint.visualQaSkipped && !turnCheckpoint.gatesSkipped;
              sendEvent({ type: "file_modified", filePath: deployed.path || 'projects/index.html', action: 'created' });
              if (verification.ok) {
                sendEvent({ type: "action", action: `✓ Website deployed to ${previewUrl}! Live Preview ready.${verification.buildTestSkipped ? ` (build/test NOT verified: ${verification.buildTestSkipped})` : ''}${partialNote}` });
                emitActionStep(sendEvent, 'build', 'Deployed PWA preview', previewUrl, { status: 'done' });
                sendEvent({
                  type: "preview_ready",
                  url: previewUrl,
                  sessionId,
                  html: deployed.html,
                  timestamp: Date.now()
                });
              } else {
                buildVerificationFailed = true;
              sendEvent({ type: "action", action: `⚠️ Chat HTML deployed to ${previewUrl}, but verification FAILED — ${verification.brief}${partialNote}` });
              }
            }
          }
          emitActionStep(sendEvent, 'respond', 'Responded', undefined, { status: 'done' });
          finalAssistantText = fullText;
          sendEvent({ 
            type: "done", 
            fullText, 
            activeKeyId: key.id,
            keyName: key.name,
            provider: key.provider,
            model: usedModel,
            isCustomKey: key.id !== 'studio_primary_key'
          });
          succeeded = true;
          if (isFreeAiKeyId(key.id)) freeServedByFreeAi = true;
          break;
        }
        else if (['openrouter', 'groq', 'cerebras', 'mistral', 'grok', 'custom', 'freellmapi'].includes(key.provider)) {
          // Quality-ordered routing: the turn's first model comes from the
          // live chain for its task (coding → cheap chain head, NOT
          // Hydrogen — routeTurnModel returns cheapChain()[0] for coding;
          // planning → strongest free reasoner; chat → fastest). The
          // configured model is the fallback when discovery has no data.
          // H3 (R1): the mode-derived turnTask overrides the text
          // classification, so the mode decides the budget on every
          // provider, not just Gemini.
          const configuredModel = normalizeModelName(key.provider, key.model);
          const explicitNonGemini = safeSelectedModel && (selectedProvider === key.provider || key.provider === 'freellmapi')
            ? safeSelectedModel
            : null;
          const savedForProvider = savedTaskPref && (providerOf(savedTaskPref) === key.provider || key.provider === 'freellmapi')
            ? savedTaskPref
            : null;
          // Free tier: the synthetic entry's model IS the model —
          // visitor selectedModel / saved prefs / escalation / chain
          // routing must never substitute a non-FreeAI id.
          const targetModel = isFreeTierKeyId(key.id)
            ? key.model
            : escalatedModel && (key.provider === 'openrouter' || key.provider === 'freellmapi')
              ? escalatedModel
              : (explicitNonGemini ?? savedForProvider ?? routeTurnModel(initialLastMessage, configuredModel, turnTask));
          const turnEffort = isFreeTierKeyId(key.id) ? 'low' as const : turnReasoningEffort(initialLastMessage, turnTask);
          // Free lanes carry their exact chat-completions URL in
          // the registry (Z.ai /v4 base, Cloudflare account path);
          // owner/custom keys keep the generic normalisation.
          const endpoint = freeProviderEndpointForKeyId(key.id)
            ?? getOpenAICompatibleEndpoint(key.provider, key.baseUrl);
          const extraHeaders: Record<string, string> = key.provider === 'openrouter'
            ? { 'HTTP-Referer': 'https://nexus-ai.local', 'X-Title': 'Nexus AI' }
            : freeProviderHeadersForKeyId(key.id);

          // R2-P2-S03-L4: the dead planner invoker that used to be
          // constructed here (planning chain walked against this one
          // key's endpoint, parking healthy foreign-provider models)
          // is deleted — nothing ever consumed it; the OmO planner
          // runs through chatOnce on the cheap chain. (S05-M2's
          // reserve/settle accounting now serves the reviewer
          // sub-calls — R2-P3-S05-L1 reserveReviewerSend.)
          const execCtx = buildExecCtx();

          const fullText = await streamOpenAICompatible(
            endpoint,
            key.apiKey,
            targetModel,
            extraHeaders,
            messagesForModel, // STEP 3: windowed history (+ rolling summary), not the raw full history
            mode,
            sendEvent,
            systemOptions,
            execCtx,
            lastMessage,
            initialLastMessage,
            key,
            allowTools,
            turnEffort,
            usageLedger,
            turnCheckpoint
          );

          const deliveredUses = await settleKeyAttemptAccounting(key, true);
          attemptReserved = null;
          await recordKeySuccess(key.id, key.provider, key.apiKey, { alreadyReserved: true, count: deliveredUses }, key.googleSub ?? null);
          if (isFreeTierKeyId(key.id)) {
            const laneId = freeProviderIdForKeyId(key.id);
            if (laneId) noteFreeProviderSuccess(laneId, undefined, key.model, { countAttempt: false });
          }
          // M15: first successful model round on this key — the
          // "Selected key" step may now honestly say "Connected".
          keyConnected = true;
          emitActionStep(sendEvent, 'command', `Connected ${key.name} (${targetModel})`, `${key.provider.toUpperCase()} • ${targetModel}`, { id: keyStepId, status: 'done' });
          lastUsedModel = targetModel;
          addSystemLog({
            level: 'success',
            category: 'execution',
            keyName: key.name,
            provider: key.provider,
            model: targetModel,
            message: `✓ Success: ${key.name} (${key.provider.toUpperCase()} · ${targetModel}) responded successfully. Saved as sticky key for next turn.`
          });
          // H32 (round-2): chat-dumped HTML used to auto-deploy with no
          // plan/verify gate. When the turn already wrote (and verified)
          // files, the files ARE the build — chat HTML must not overwrite
          // them. Deploy the chat text only when no file was written, and
          // announce success only if it verifies.
          if (!turnCheckpoint.didMutateFiles) {
            const deployed = await autoDeployWebsiteFromText(fullText, sessionId);
            if (deployed.success) {
              const previewUrl = deployed.url || "/projects/index.html";
              // R2-P3-S10-L5: a partial multi-page deploy must not
              // announce as full success — surface the failed pages.
              const partialNote = deployed.partialFailure ? ` ⚠️ Partial deploy: ${deployed.partialFailure}` : '';
              // Free tier: no verify (worker wake, R04 §6) — deploy
              // the preview, report the skip honestly below. Verify
              // stays skipped even when freeTierWorkerBudgetAvailable()
              // (caps) would allow a wake: no free turn may wake the
              // worker in this slice (also: no worker ping, no MCP,
              // no parallel coders, compile tool withheld).
              const chatExecCtx: ToolExecutionContext = { sessionId, jobId: req.jobId, origin: req.origin, usageLedger, pairingId: req.pairingId ?? null };
              const verification = freeTierTurn
                ? { ok: true, brief: 'Free tier: verification skipped.', buildTestSkipped: 'free tier — verification skipped' }
                : await verifyBuiltSite(previewUrl, sendEvent, chatExecCtx);
              // C19-L5: chat dump is a mutation; skip channels reach
              // the checkpoint so advisory builds are never cached.
              turnCheckpoint.didMutateFiles = true;
              if (deployed.path) turnCheckpoint.mutatedFiles = [...new Set([...turnCheckpoint.mutatedFiles, deployed.path])];
              turnCheckpoint.buildTestSkipped = verification.buildTestSkipped ?? chatExecCtx.buildTestSkipped;
              turnCheckpoint.visualQaSkipped = verification.visualQaSkipped ?? chatExecCtx.visualQaSkipped;
              turnCheckpoint.gatesSkipped = verification.gatesSkipped ?? chatExecCtx.gatesSkipped;
              turnCheckpoint.verificationDone = verification.ok && !turnCheckpoint.buildTestSkipped && !turnCheckpoint.visualQaSkipped && !turnCheckpoint.gatesSkipped;
              sendEvent({ type: "file_modified", filePath: deployed.path || 'projects/index.html', action: 'created' });
              if (verification.ok) {
                sendEvent({ type: "action", action: `✓ Website deployed to ${previewUrl}! Live Preview ready.${verification.buildTestSkipped ? ` (build/test NOT verified: ${verification.buildTestSkipped})` : ''}${partialNote}` });
                emitActionStep(sendEvent, 'build', 'Deployed PWA preview', previewUrl, { status: 'done' });
                sendEvent({
                  type: "preview_ready",
                  url: previewUrl,
                  sessionId,
                  html: deployed.html,
                  timestamp: Date.now()
                });
              } else {
                buildVerificationFailed = true;
              sendEvent({ type: "action", action: `⚠️ Chat HTML deployed to ${previewUrl}, but verification FAILED — ${verification.brief}${partialNote}` });
              }
            }
          }
          emitActionStep(sendEvent, 'respond', 'Responded', undefined, { status: 'done' });
          finalAssistantText = fullText;
          sendEvent({ 
            type: "done", 
            fullText, 
            activeKeyId: key.id,
            keyName: key.name,
            provider: key.provider,
            model: targetModel,
            isCustomKey: true
          });
          succeeded = true;
          if (isFreeAiKeyId(key.id)) freeServedByFreeAi = true;
          break;
        }
      } catch (err: unknown) {
        if (isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId })) {
          await settleAttemptReservation();
          emitActionStep(sendEvent, 'command', `Stopped (${key.name})`, 'Cancelled by user', { id: keyStepId, status: 'done' });
          break;
        }
        const errMsg = errMsgText(err, 'Unknown error', [key.apiKey]);
        const errStatus = errStatusNum(err);
        const errCode = errCodeVal(err);
        lastFailureMessage = errMsg;
        if (isEscalateToOpenRouterError(err)) {
          keyConnected = true;
          emitActionStep(sendEvent, 'command', `Selected key ${key.name} (${activeModel})`, `Connected — continuing on OpenRouter ${err.model}`, { id: keyStepId, status: 'done' });
          sawEscalation = true;
          escalatedModel = err.model;
          effectivePreferredProvider = 'openrouter';
          addSystemLog({
            level: 'info',
            category: 'rotation',
            keyName: key.name,
            provider: key.provider,
            model: err.model,
            message: `Tool-failure escalation: rotating to an OpenRouter key on ${err.model}.`,
          });
          sendEvent({
            type: 'action',
            action: `⬆️ Tool failures — continuing on OpenRouter ${err.model}...`,
          });
          continue;
        }
        if (!keyConnected) {
          emitActionStep(sendEvent, 'command', `Selected key ${key.name} (${activeModel}) (failed)`, scrubKeyMaterial(errMsg).slice(0, 600), { id: keyStepId, status: 'error', isError: true });
        }
        const isDailyFreeLimit = /free-models-per-day/i.test(errMsg);
        const is429 = errStatus === 429 || errMsg.includes("429") || /quota|rate limit|free-models-per-day/i.test(errMsg);
        const is503 = errStatus === 503 || errStatus === 502 || /503|502|high demand|provider returned error|unavailable/i.test(errMsg);
        const isModelNotSupported = errStatus === 404 || /not supported for generateContent/i.test(errMsg);
        const isQuotaExceeded = is429 || /quota exceeded|resource_exhausted/i.test(errMsg);
        const isAuthError = errStatus === 401 || errCode === 401 || isPermanentInvalidKeyError(errStatus, errMsg) || /401/i.test(errMsg);
        const isNetworkError = isNetworkErrorMessage(errMsg);

        const limitKind: RateLimitKind | null = is429 ? classifyRateLimit(errStatus === 429 ? 429 : undefined, errMsg) : null;
        if (limitKind === 'rpd') sawDailyFreeLimit = true;
        const retryAfterMatch = /retry[- ]after\s*[:=]?\s*(\d+)|retry in\s+(\d+)\s*s/i.exec(errMsg);
        const retryAfterSec = retryAfterMatch ? Number(retryAfterMatch[1] || retryAfterMatch[2]) : parseRetryAfter(null);
        // Pass4 M3: a lane at its concurrency cap is healthy, just
        // full — rotate without noting a breaker failure.
        if (isFreeTierKeyId(key.id) && !isFreeLaneSlotBusyError(err)) {
          // Per-lane circuit breaker: strict status only (a "401"
          // substring in a message must never disable a lane); 429
          // inferred only from the existing quota classification.
          // The attempt loop rotates to the next LANE (selectBestKey
          // skips breaker-open lanes) — never to owner keys (the
          // pool holds only synthetic free entries). FreeAI also
          // notes the legacy caps breaker, which now closes
          // admission only when no lane remains available.
          try {
            const laneId = freeProviderIdForKeyId(key.id);
            if (laneId) {
              noteFreeProviderFailure(laneId, {
                status: errStatus ?? (is429 ? 429 : undefined),
                retryAfterSeconds: retryAfterSec ?? undefined,
                model: key.model,
                countAttempt: false,
              });
              addSystemLog({
                level: 'warn',
                category: 'rotation',
                keyName: key.name,
                provider: key.provider,
                model: activeModel,
                message: `Free lane ${laneId} failed (${String(errStatus ?? 'network')}) — circuit breaker noted, failing over to the next free lane.`,
              });
            }
            if (isFreeAiKeyId(key.id)) {
              noteFreeTierUpstreamFailure({
                status: errStatus ?? (is429 ? 429 : undefined),
                retryAfterSeconds: retryAfterSec ?? undefined,
              });
            }
          } catch { /* breaker bookkeeping only */ }
        }
        if (limitKind === 'rpm' || limitKind === 'tpm') {
          sawRpmLimit = true;
          lastRetryAfterSec = Math.max(1, Math.min(60, retryAfterSec ?? 60));
        }

        if (isDailyFreeLimit) sawDailyFreeLimit = true;
        if (isQuotaExceeded) sawRateLimit = true;
        if (is503) sawProviderOverload = true;
        if (isAuthError) sawAuthError = true;
        if (isNetworkError) sawNetworkError = true;

        const nextCandidateHint = selectBestKey(activePool, effectivePreferredProvider, excludedKeyIds, reqStickyKeyId ?? getLastSuccessfulKeyId(turnGoogleSub ?? turnOwnerKey), preferredFreeLane, freeLanePinConsent).key;
        const nextKeyDesc = nextCandidateHint
          ? `${nextCandidateHint.name} (${nextCandidateHint.provider.toUpperCase()})`
          : 'next fallback API';

        if (isAuthError) {
          recordTurnFailedApi(activeTurn, {
            keyId: key.id,
            keyName: key.name,
            provider: key.provider,
            model: activeModel,
            reason: '401 Unauthorized / Invalid key',
            statusCode: errStatus ?? 401,
            timestamp: Date.now(),
          });
          addSystemLog({
            level: 'error',
            category: 'auth',
            keyName: key.name,
            provider: key.provider,
            model: key.model,
            message: `❌ ${key.name}: Invalid API Key (401 Unauthorized / Access Token Unsupported). Key disabled.`,
            details: errMsg
          });
          key.isActive = false;
          if (!isFreeTierKeyId(key.id)) void updateSecretsKeyState(key.id, turnGoogleSub ?? undefined, (existing) => {
            existing.isActive = false;
            existing.status = 'error';
            existing.lastError = 'Invalid API key format or unauthorized';
          }).catch((e: unknown) => { console.error('[secrets] Failed to persist key state:', e); });
          await recordKeyCooldown(key.id, 86400, "Invalid API key", key.provider, key.apiKey, 401, key.googleSub ?? null);
          sendEvent({
            type: "action",
            action: `❌ ${key.name} (${key.provider.toUpperCase()} • ${activeModel}) failed (401 Unauthorized) — moving to ${nextKeyDesc}...`
          });
          emitActionStep(sendEvent, 'command', `Failover: ${key.name} → ${nextKeyDesc}`, '401 Unauthorized / invalid key', { status: 'done' });
        } else {
          if (isModelNotSupported && key.provider === 'gemini' && key.model !== 'gemini-3.5-flash-lite') {
            const oldModel = key.model;
            key.model = 'gemini-3.5-flash-lite';
            if (!key.id.startsWith('pool-')) void updateSecretsKeyState(key.id, turnGoogleSub ?? undefined, (existing) => {
              existing.model = 'gemini-3.5-flash-lite';
            }).catch((e: unknown) => { console.error('[secrets] Failed to persist auto-healed model:', e); });
            addSystemLog({
              level: 'warn',
              category: 'rotation',
              keyName: key.name,
              provider: key.provider,
              message: `⚡ Auto-healed ${key.name} from ${oldModel} to Gemini 3.5 Flash Lite.`
            });
          }

          const kind = limitKind ?? (isDailyFreeLimit ? 'rpd' : null);
          let cooldownSec: number;
          if (kind) {
            await recordKeyRateLimit(key.id, kind, kind === 'rpd' ? null : lastRetryAfterSec, errMsg, key.provider, key.apiKey, key.googleSub ?? null);
            cooldownSec = kind === 'rpd'
              ? Math.ceil((nextMidnightPacificMs() - Date.now()) / 1000)
              : Math.max(65, lastRetryAfterSec);
          } else {
            cooldownSec = isQuotaExceeded ? 60 : 15;
            await recordKeyCooldown(key.id, cooldownSec, errMsg, key.provider, key.apiKey, errStatus, key.googleSub ?? null);
          }
          const friendly = kind
            ? limitLabel(kind, kind === 'rpd' ? undefined : cooldownSec)
            : (isFreeLaneSlotBusyError(err) ? 'free lane busy — trying the next free lane' : (isNetworkError ? 'network error — retrying with the next key' : (is429 ? 'rate limit — retrying shortly' : 'provider error')));
          recordTurnFailedApi(activeTurn, {
            keyId: key.id,
            keyName: key.name,
            provider: key.provider,
            model: activeModel,
            reason: friendly,
            statusCode: errStatus,
            timestamp: Date.now(),
          });
          addSystemLog({
            level: 'warn',
            category: isQuotaExceeded ? 'rate_limit' : 'execution',
            keyName: key.name,
            provider: key.provider,
            message: `⚠️ ${key.name} rotated (${friendly}).`,
            details: errMsg
          });
          sendEvent({
            type: "action",
            action: `⚠️ ${key.name} (${key.provider.toUpperCase()} • ${activeModel}) failed (${friendly}) — moving to ${nextKeyDesc}...`
          });
          emitActionStep(sendEvent, 'command', `Failover: ${key.name} → ${nextKeyDesc}`, `${key.provider.toUpperCase()} • ${activeModel}: ${friendly}`, { status: 'done' });
          sendEvent({
            type: "key_cooldown",
            keyId: key.id,
            reason: friendly,
            cooldownSec,
            limitKind: kind
          });
        }
      }
    } else {
      if (isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId })) break;
      if (sawRpmLimit && !sawDailyFreeLimit && !sawAuthError && !didMinuteRolloverRetry) {
        didMinuteRolloverRetry = true;
        const waitSec = Math.max(1, Math.min(60, lastRetryAfterSec || 60));
        addSystemLog({
          level: 'info',
          category: 'rate_limit',
          message: `⏱️ All keys hit per-minute limits — waiting ${String(waitSec)}s for the minute to roll over, then retrying the pool.`
        });
        sendEvent({ type: 'action', action: `⏱️ সব কী-তে per-minute limit — ${String(waitSec)}s অপেক্ষা করে আবার চেষ্টা করা হচ্ছে...` });
        sendEvent({ type: 'rate_limit_wait', kind: 'rpm', waitSec });
        await sleepUnlessCancelled(waitSec * 1000, () => isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId }));
        if (isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId })) break;
        for (const k of activePool) {
          const st = getOrCreateStats(k.id, k.googleSub);
          if (st.limitKind === 'rpm' || st.limitKind === 'tpm') st.cooldownUntil = 0;
        }
        excludedKeyIds.clear();
        attempts = 0;
        sawRpmLimit = false;
        continue;
      }
      if (sawNetworkError && !sawDailyFreeLimit && !sawAuthError && !didNetworkRetry) {
        didNetworkRetry = true;
        const waitSec = 5;
        addSystemLog({
          level: 'info',
          category: 'execution',
          message: `🌐 সব চেষ্টা নেটওয়ার্ক সমস্যায় ব্যর্থ — ${String(waitSec)}s অপেক্ষা করে পুল আবার চেষ্টা করা হচ্ছে...`
        });
        sendEvent({ type: 'action', action: `🌐 নেটওয়ার্ক সমস্যা — ${String(waitSec)}s অপেক্ষা করে আবার চেষ্টা করা হচ্ছে...` });
        await sleepUnlessCancelled(waitSec * 1000, () => isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId }));
        if (isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId })) break;
        for (const k of activePool) {
          const st = getOrCreateStats(k.id, k.googleSub);
          if (st.lastError && isNetworkErrorMessage(st.lastError)) st.cooldownUntil = 0;
        }
        excludedKeyIds.clear();
        attempts = 0;
        sawNetworkError = false;
        continue;
      }
      addSystemLog({
        level: 'warn',
        category: 'rotation',
        message: 'পুল থেকে আর কোনো সক্রিয় ও প্রস্তুত API key পাওয়া যায়নি।'
      });
      break;
    }
  }

  await settleAttemptReservation();
  if (freeTierTurn && succeeded && freeServedByFreeAi) {
    try { noteFreeTierUpstreamSuccess(); } catch { /* breaker bookkeeping only */ }
  }

  const wasCancelledBeforeFallback = isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId });
  // Seamless Fallback: If custom keys hit errors or rate limits, auto-fallback across resilient Gemini Studio models
  if (!succeeded && !freeTierTurn && !wasCancelledBeforeFallback && !preferOnlyCustomKeys && cleanEnvKeyValue(process.env.GEMINI_API_KEY) && isOwnerPairing(req.pairingId ?? null) && !activePool.some((k)=>k.provider==='gemini' && k.apiKey.trim()===cleanEnvKeyValue(process.env.GEMINI_API_KEY))) {
    const client = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: { headers: { "User-Agent": "aistudio-build" }, timeout: 120_000 }
    });
    const fallbackChain = buildGeminiModelChain(explicitGeminiModel, Boolean(explicitGeminiModel));

    for (const fallbackModel of fallbackChain) {
      if (isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId })) break;
      const fbReserved = await persistReserveDailyUse('gemini', cleanEnvKeyValue(process.env.GEMINI_API_KEY)).catch(() => false);
      if (!fbReserved) {
        sawDailyFreeLimit = true;
        continue;
      }
      // R2-P2-S05-M2: same per-round accounting as the main attempt —
      // a synthetic KeyConfig so pace/planner reserves land on the
      // studio key, and settlement refunds only undelivered units.
      const studioKey: KeyConfig = {
        id: 'studio_primary_key', provider: 'gemini', name: 'Primary Studio Engine',
        apiKey: cleanEnvKeyValue(process.env.GEMINI_API_KEY), model: fallbackModel, isActive: true, rpmLimit: 15,
      };
      beginKeyAttemptAccounting(studioKey);
      try {
        addSystemLog({
          level: 'info',
          category: 'rotation',
          message: `স্বয়ংক্রিয় ব্যাকআপ হিসেবে মূল মডেল (${fallbackModel}) চেষ্টা করা হচ্ছে...`
        });
        sendEvent({
          type: "key_active",
          keyId: "studio_primary",
          keyName: "Primary Studio Engine",
          provider: "gemini",
          model: fallbackModel,
          isCustomKey: false
        });
        sendEvent({
          type: "action",
          action: `⚡ মূল মডেল (${fallbackModel}) সক্রিয় করা হয়েছে...`
        });

        // A04-H3: the fallback runs with the turn's full execCtx
        // (turnId, googleSub, onAskQuestion, live tabs, budgets,
        // usage ledger, coder engine, compile verdict). sharedExecCtx
        // is built by the first attempt; if no attempt ran, build the
        // same shape here.
        const fbExecCtx: ToolExecutionContext = buildExecCtx();
        sharedExecCtx = fbExecCtx;

        const fullText = await runGeminiAgentLoop(
          client,
          fallbackModel,
          mode,
          systemOptions,
          history,
          lastMessage,
          initialLastMessage,
          sendEvent,
          fbExecCtx,
          studioKey,
          allowTools,
          usageLedger,
          turnCheckpoint,
          turnReasoningEffort(initialLastMessage, turnTask)
        );

        succeeded = true;
        lastUsedModel = fallbackModel;
        finalAssistantText = fullText;
        persistStickyKeyId("studio_primary_key", turnOwnerKey);
        const fbDeliveredUses = await settleKeyAttemptAccounting(studioKey, true);
        await recordKeySuccess('studio_primary_key', 'gemini', process.env.GEMINI_API_KEY, { alreadyReserved: true, skipSticky: true, count: fbDeliveredUses }, null);

        if (!turnCheckpoint.didMutateFiles) {
          const deployed = await autoDeployWebsiteFromText(fullText, sessionId);
          if (deployed.success) {
            const previewUrl = deployed.url || "/projects/index.html";
            // R2-P3-S10-L5: surface partial multi-page failures.
            const partialNote = deployed.partialFailure ? ` ⚠️ Partial deploy: ${deployed.partialFailure}` : '';
            const verification = await verifyBuiltSite(previewUrl, sendEvent, fbExecCtx);
            turnCheckpoint.didMutateFiles = true;
            if (deployed.path) turnCheckpoint.mutatedFiles = [...new Set([...turnCheckpoint.mutatedFiles, deployed.path])];
            turnCheckpoint.buildTestSkipped = verification.buildTestSkipped ?? fbExecCtx.buildTestSkipped;
            turnCheckpoint.visualQaSkipped = verification.visualQaSkipped ?? fbExecCtx.visualQaSkipped;
            turnCheckpoint.gatesSkipped = verification.gatesSkipped ?? fbExecCtx.gatesSkipped;
            turnCheckpoint.verificationDone = verification.ok && !turnCheckpoint.buildTestSkipped && !turnCheckpoint.visualQaSkipped && !turnCheckpoint.gatesSkipped;
            sendEvent({ type: "file_modified", filePath: deployed.path || 'projects/index.html', action: 'created' });
            if (verification.ok) {
              sendEvent({ type: "action", action: `✓ Website deployed to ${previewUrl}! Live Preview ready.${verification.buildTestSkipped ? ` (build/test NOT verified: ${verification.buildTestSkipped})` : ''}${partialNote}` });
              emitActionStep(sendEvent, 'build', 'Deployed PWA preview', previewUrl, { status: 'done' });
              sendEvent({ type: "preview_ready", url: previewUrl, html: deployed.html, sessionId: sessionId || undefined });
            } else {
              buildVerificationFailed = true;
              sendEvent({ type: "action", action: `⚠️ Chat HTML deployed to ${previewUrl}, but verification FAILED — ${verification.brief}${partialNote}` });
            }
          }
        }

        emitActionStep(sendEvent, 'respond', 'Responded', undefined, { status: 'done' });
        sendEvent({ type: "done", fullText, keyId: "studio_primary", model: fallbackModel });
        break;
      } catch (fbErr: unknown) {
        // R2-P2-S05-M2: never refund/retry after success (e.g. an
        // auto-deploy throw) — delivered rounds stay counted and the
        // turn is already succeeded.
        if (succeeded) break;
        await settleKeyAttemptAccounting(studioKey, false).catch(() => 0);
        if (isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId })) break;
        const fbMsg = errMsgText(fbErr);
        lastFailureMessage = fbMsg;
        recordTurnFailedApi(activeTurn, {
          keyId: 'studio_primary',
          keyName: 'Primary Studio Engine',
          provider: 'gemini',
          model: fallbackModel,
          reason: scrubKeyMaterial(fbMsg).slice(0, 160),
          statusCode: errStatusNum(fbErr),
          timestamp: Date.now(),
        });
        if (isEscalateToOpenRouterError(fbErr)) {
          sawEscalation = true;
          escalatedModel = fbErr.model;
          break;
        }
        if (/503|high demand|UNAVAILABLE/i.test(fbMsg)) sawProviderOverload = true;
        if (/429|quota|rate limit/i.test(fbMsg)) sawRateLimit = true;
        addSystemLog({
          level: 'warn',
          category: 'rotation',
          provider: 'gemini',
          model: fallbackModel,
          message: `প্রাইমারি ব্যাকআপ মডেল (${fallbackModel}) ব্যস্ত/ব্যর্থ: ${fbMsg.slice(0, 120)}`
        });
      }
    }
  }

  // BVF scaffold guarantee, serial path (§1 step 3): when omo_coordinate
  // fell back to the serial path this turn, the main agent wrote the
  // files itself — now that its writes have landed, generate any missing
  // React scaffold files from the versioned template. Fail-soft; created
  // files join mutatedFiles so they flow into doneFiles / the checkpoint
  // / recordLastTurnFiles below, and the next turn finds a complete
  // project instead of a missing package.json.
  if (sessionId) {
    const serialPlan = takeSerialScaffoldPlan(sessionId);
    if (serialPlan) {
      const serialDir = sessionDirFor(sessionId);
      if (serialDir) {
        try {
          let corruptSurfaced = false;
          const serialScaffold = await ensureScaffold({
            sessionDir: serialDir, sessionId, planText: serialPlan,
            // R2-P3-S13-L6: surface before a scaffold throw can lose it.
            onCorruptBackup: (backupName) => {
              corruptSurfaced = true;
              sendEvent({ type: 'action', action: `⚠️ Corrupt package.json backed aside as ${backupName} — declared dependencies are in the backup.` });
              turnCheckpoint.mutatedFiles = [...new Set([...turnCheckpoint.mutatedFiles, backupName])];
              turnCheckpoint.didMutateFiles = true;
            },
          });
          // R2-P2-S13-L13: surface the corrupt-package.json backup.
          if (serialScaffold.corruptPackageJsonBackedUp && !corruptSurfaced) {
            sendEvent({ type: 'action', action: `⚠️ Corrupt package.json backed aside as ${serialScaffold.corruptPackageJsonBackedUp} — scaffold wrote a fresh one; declared dependencies are in the backup.` });
            turnCheckpoint.mutatedFiles = [...new Set([...turnCheckpoint.mutatedFiles, serialScaffold.corruptPackageJsonBackedUp])];
            turnCheckpoint.didMutateFiles = true;
          }
          if (serialScaffold.refusedOutside?.length) {
            sendEvent({ type: 'action', action: `⚠️ Scaffold refused symlinked-outside targets: ${serialScaffold.refusedOutside.join(', ')}` });
          }
          if (serialScaffold.created.length > 0) {
            turnCheckpoint.mutatedFiles = [...new Set([...turnCheckpoint.mutatedFiles, ...serialScaffold.created])];
            turnCheckpoint.didMutateFiles = true;
            for (const rel of serialScaffold.created) {
              sendEvent({
                type: 'file_modified',
                filePath: `projects/${projectDirStem(sessionId)}/${rel}`,
                action: 'created',
              });
            }
          }
        } catch (serialScaffoldErr: unknown) {
          console.warn(`[scaffold] serial-path scaffold guarantee failed for ${sessionId}: ${serialScaffoldErr instanceof Error ? serialScaffoldErr.message : String(serialScaffoldErr)}`);
        }
      }
    }
  }

  const wasExplicitlyCancelled = isTurnCancelledFor({ sessionId, jobId: req.jobId, turnId });
  let finalStatus: 'done' | 'exhausted' | 'error' | 'cancelled' = 'done';
  let doneFiles: string[] = [];
  let pendingFiles: string[] = [];
  let failedFiles: string[] = [...new Set([...(turnCheckpoint.failedFiles ?? []), ...activeTurn.record.failedFiles])];
  let finalErrorText: string | undefined;
  let finalErrorAuth = false;

  if (!succeeded && wasExplicitlyCancelled) {
    finalStatus = 'cancelled';
    const stopNote = '⏹ Turn stopped — you took over the browser.';
    finalAssistantText = stopNote;
    emitActionStep(sendEvent, 'respond', 'Stopped by user', undefined, { status: 'done' });
    sendEvent({ type: 'done', fullText: stopNote, cancelled: true });
  } else if (!succeeded) {
    finalStatus = 'exhausted';
    doneFiles = await verifyFilesOnDisk(sessionId, [
      ...turnCheckpoint.mutatedFiles,
      ...activeTurn.record.modifiedFiles,
    ]);
    pendingFiles = sessionId && !browserWork
      ? await syncPlanTasksProgress(sessionId, doneFiles)
      : [];
    const failedApiSummary = summarizeFailedApis(activeTurn.record.failedApis);

    let baseError = "⚠️ কোনো কাজ করা API বা মডেল এই মুহূর্তে পাওয়া যায়নি।";
    let finalIsAuthError = false;

    if (freeTierTurn) {
      // FreeAI failed on every chain model: one graceful Bengali
      // message (R04 §9). No owner-key fallback was attempted, and
      // the failed-API dump / resume-with-key hint do not apply.
      baseError = FREE_TIER_UNAVAILABLE_MESSAGE_BN;
    } else
    if (/কোনো API key বসানো হয়নি|NO_PROVIDER_KEYS/i.test(lastFailureMessage)) {
      baseError = NO_PROVIDER_KEYS_MESSAGE;
      finalIsAuthError = true;
    } else if (sawEscalation) {
      baseError = "⚠️ সস্তা মডেল বারবার টুল কলে ব্যর্থ হচ্ছিল, তাই OpenRouter ফ্রি মডেলে যাওয়ার কথা ছিল — কিন্তু কোনো OpenRouter কী পাওয়া যায়নি। 🔑 API Keys মেনুতে একটি OpenRouter কী যুক্ত করুন।";
    } else if (sawDailyFreeLimit) {
      baseError = "⚠️ সব API কী-গুলোর দৈনিক লিমিট (RPD/Quota) পূর্ণ হয়ে গেছে।";
    } else if (sawRateLimit && !sawAuthError) {
      baseError = "⚠️ সব API কী-গুলোর per-minute রেট লিমিট পূর্ণ হয়েছে।";
    } else if (sawProviderOverload && !sawAuthError) {
      baseError = "⚠️ সব এআই মডেল প্রোভাইডার এই মুহূর্তে ব্যস্ত/অকার্যকর (503 High Demand / Provider Error)।";
    } else if (sawAuthError) {
      baseError = "⚠️ যুক্ত করা API key-গুলোতে অনুমোদন সমস্যা রয়েছে (401 Unauthorized / Invalid Key)।";
      finalIsAuthError = true;
    } else if (sawNetworkError) {
      baseError = "⚠️ নেটওয়ার্ক সমস্যায় সব কী ও মডেল ব্যর্থ হয়েছে।";
    } else if (lastFailureMessage) {
      baseError = `⚠️ সব API চেষ্টা ব্যর্থ হয়েছে: ${scrubKeyMaterial(lastFailureMessage).slice(0, 180)}`;
    }

    const doneLine = doneFiles.length > 0
      ? `\n• সংরক্ষিত ফাইল (ডিস্কে রাখা হয়েছে): ${doneFiles.join(', ')}`
      : '\n• সংরক্ষিত ফাইল: এখনো কোনো ফাইল লেখা হয়নি';
    const pendingLine = pendingFiles.length > 0
      ? `\n• বাকি ফাইল/কাজ: ${pendingFiles.join(', ')}`
      : '';
    const failedFileLine = failedFiles.length > 0
      ? `\n• ব্যর্থ ফাইল: ${failedFiles.join(', ')}`
      : '';
    const apisLine = !freeTierTurn && failedApiSummary !== 'none'
      ? `\n• ব্যর্থ API/মডেলসমূহ: ${failedApiSummary}`
      : '';
    const resumeHint = freeTierTurn ? '' : '\n• পরবর্তী ধাপ: চেকপয়েন্ট সংরক্ষিত আছে — নতুন/সক্রিয় API কী যোগ করে অথবা "Continue" লিখে বাকি কাজ শুরু করুন (সম্পন্ন ফাইলগুলো পুনরায় লেখা হবে না)।';

    const finalUserError = `${baseError}${apisLine}${doneLine}${pendingLine}${failedFileLine}${resumeHint}`;
    finalErrorText = finalUserError;
    finalErrorAuth = finalIsAuthError;

    emitActionStep(
      sendEvent,
      'respond',
      'All APIs exhausted — checkpoint saved',
      scrubKeyMaterial(`${String(doneFiles.length)} saved · ${String(pendingFiles.length)} pending · ${failedApiSummary}`).slice(0, 600),
      { status: 'error', isError: true },
    );
    addSystemLog({
      level: 'error',
      category: finalIsAuthError ? 'auth' : sawRateLimit ? 'rate_limit' : 'execution',
      message: finalUserError
    });
    sendEvent({
      type: "error",
      error: finalUserError,
      isAuthError: finalIsAuthError,
      isExhausted: true,
      failedApis: activeTurn.record.failedApis,
      doneFiles,
      pendingFiles,
      failedFiles,
    });
  } else {
    doneFiles = await verifyFilesOnDisk(sessionId, [
      ...turnCheckpoint.mutatedFiles,
      ...activeTurn.record.modifiedFiles,
    ]);
    pendingFiles = sessionId && !browserWork
      ? await syncPlanTasksProgress(sessionId, doneFiles)
      : [];
  }

  // R2-P2-S14-L8: never cache a verification-failed build — a repeat
  // prompt would deterministically re-serve the broken site instead
  // of giving the model a fresh attempt. verificationDone is set
  // only on a verification PASS inside the agent loops (and cleared
  // on a later failure/write), so a mutated-files turn without it is
  // unverified or still failing; chat-dumped builds set
  // buildVerificationFailed above.
  const verificationOkForCache = !buildVerificationFailed
    && turnCheckpoint.compileVerdict?.ok !== false
    && !turnCheckpoint.buildTestSkipped
    && !turnCheckpoint.visualQaSkipped
    && !turnCheckpoint.gatesSkipped
    && (!turnCheckpoint.didMutateFiles || turnCheckpoint.verificationDone);
  if (succeeded && !freeTierTurn && isBuildTurn && finalAssistantText && buildCacheKeyValue && verificationOkForCache) {
    try {
      const absPreview = path.resolve(process.cwd(), sessionPreviewTarget);
      const st = await fs.stat(absPreview);
      const rewrotePreview = previewMtimeBefore === null || st.mtimeMs > previewMtimeBefore;
      if (rewrotePreview && st.size > 40 && st.size <= BUILD_CACHE_MAX_HTML_BYTES) {
        const html = await fs.readFile(absPreview, 'utf-8');
        // R2-P2-S14-M2 + R2-P3-S14-M1: fingerprint the post-build
        // project (whole-directory walk) so a repeat prompt in this
        // session passes the serve gate — and store ONLY when the
        // post-build project is index.html alone (plus bookkeeping).
        // A multi-file/React build's stored HTML would be a scaffold
        // shell referencing src/ the entry cannot restore; serving
        // it into a fresh session was a blank site announced as
        // success. Unreadable after-state stores nothing.
        const afterState = await readCacheProjectState().catch(() => null);
        if (afterState && !afterState.unreadable && afterState.onlyPreviewPresent) await setBuildCacheEntry({
          key: buildCacheKeyValue,
          prompt: normalizeBuildPrompt(initialLastMessage),
          model: cacheModelKey,
          task: 'coding',
          builtByModel: lastUsedModel || undefined,
          // R2-P1-S14-M1: the project state this build was applied to
          // (snapshotted before the turn ran) — the serve gate on a
          // later hit compares against it.
          projectFingerprint: projectFingerprintBefore,
          projectFingerprintAfter: afterState.fingerprint,
          soleFileBuild: true,
          reply: finalAssistantText,
          html,
          createdAt: Date.now(),
          lastServedAt: Date.now(),
          hits: 0,
        });
      }
    } catch { /* preview unreadable — skip caching this turn */ }
  }

  if (finalAssistantText) {
    await saveChatTurn(effectiveSessionId, initialLastMessage, finalAssistantText).catch(() => {});
  }
  if (sessionId && !freeTierTurn) {
    recordChatTurn(sessionId, {
      userText: initialLastMessage,
      assistantText: finalAssistantText || '',
      filesChanged: turnCheckpoint.mutatedFiles,
    }, { ownerKey: turnOwnerKey, googleSub: turnGoogleSub }).catch(() => {});
  }
  if (succeeded && sessionId) {
    await createVersion(sessionId, initialLastMessage).catch(() => {});
  }
  const totals = usageTotals(usageLedger);
  recordTurnUsage(effectiveSessionId, totals, usageLedger.startedAt);
  await recordFreeUsageOnce(totals.totalTokens);
  recordLastTurnFiles(effectiveSessionId, turnCheckpoint.mutatedFiles);
  sendEvent({ type: 'usage_summary', usage: totals });

  await finishTurn({
    status: finalStatus,
    doneFiles,
    pendingFiles,
    failedFiles,
    finalError: finalErrorText,
    isAuthError: finalErrorAuth,
    isExhausted: finalStatus === 'exhausted',
  });
  } catch (unhandledErr: unknown) {
    // Free-tier slot must not leak on an unhandled settle path
    // (route settle-release is the backstop; both idempotent).
    releaseFreeSlotOnce();
    const errText = scrubKeyMaterial(errMsgText(unhandledErr, 'Unexpected orchestrator error')).slice(0, 500);
    if (!finalized) {
      sendEvent({ type: 'error', error: errText });
      await finishTurn({ status: 'error', finalError: errText });
    }
  }
}

/**
 * Resume any interrupted `'running'` chat turns persisted on disk after a
 * server restart. Turns belonging to active background jobs (`jobs.ts`) are
 * skipped here because `startJobWorker()` re-queues and drives them.
 */
/** C04-M2: per-boot resume cap + delayed re-sweep for the excess. */
export const MAX_BOOT_RESUME_PER_SWEEP = 20;
let resumeSweepTimer: ReturnType<typeof setTimeout> | null = null;
let resumeSweepRunning = false;
function scheduleResumeSweep(): void {
  if (resumeSweepTimer) return;
  resumeSweepTimer = setTimeout(() => {
    resumeSweepTimer = null;
    if (resumeSweepRunning) { scheduleResumeSweep(); return; }
    resumeSweepRunning = true;
    void resumeInterruptedChatTurns()
      .catch(() => 0)
      .finally(() => { resumeSweepRunning = false; });
  }, 5 * 60_000);
  resumeSweepTimer.unref?.();
}

export async function resumeInterruptedChatTurns(): Promise<number> {
  // R2-P3-S07-H3: background work fails closed on an unsettled
  // pairing hydrate — the bounded ensure used to time out / cool
  // down and the revocation check below then read a wiped registry,
  // re-driving a revoked pairing's turn. Wait for the hydrate to
  // settle; if it has not within the bound, leave every checkpoint
  // interrupted for the next boot instead of guessing.
  const [pairingHydrated, ownersHydrated] = await Promise.all([
    waitForPairingRegistryHydrated(),
    waitForSessionOwnersHydrated(),
  ]);
  if (!pairingHydrated || !ownersHydrated) {
    console.log('[turnState] Pairing registry hydrate has not settled — deferring boot resume to the next boot.');
    return 0;
  }
  // Enumerate ALL running checkpoints (no bound here): the staleness
  // decision is made per-checkpoint below via isCheckpointStaleForResume,
  // so stale ones are MARKED interrupted (retired on disk, still
  // explicitly resumable) instead of silently skipped at every boot.
  // The lister's maxAgeMs default (RESUME_STALENESS_MS) still bounds
  // its other callers, and the effective boot bound stays
  // RESUME_STALENESS_MS, enforced in the loop below.
  const interrupted = await listInterruptedTurnCheckpoints(Number.MAX_SAFE_INTEGER).catch(() => []);
  if (!interrupted.length) return 0;

  let jobsLoadFailed = false;
  const jobs = await listJobs().catch(() => { jobsLoadFailed = true; return []; });
  const activeJobIds = new Set(
    jobs.filter((j) => j.status === 'queued' || j.status === 'working').map((j) => j.id),
  );
  const jobById = new Map(jobs.map((j) => [j.id, j]));

  let resumed = 0;
  const toResume: PersistedTurnRecord[] = [];
  for (const cp of interrupted) {
    if (cp.jobId && activeJobIds.has(cp.jobId)) continue;
    // R2-P2-S17-H1: a checkpoint whose job EXISTS and is terminal
    // (done/failed) or cancel-requested must NEVER be re-driven —
    // the old gate skipped only ACTIVE jobs, so a job the user
    // cancelled (settled to failed at load) had its still-running
    // checkpoint resurrected headlessly after a restart, invisibly
    // burning quota and writing files. Mark it interrupted instead.
    // R2-P3-S17-L1: a checkpoint whose job is ABSENT also fails
    // closed. Absence is not proof the job never existed: an
    // unreadable/corrupt jobs.json loads as an empty list (listJobs
    // resolves, so jobsLoadFailed stays false), and a terminal row
    // can be dropped by the load cap / createJob trim — in each case
    // the old "absent may resume" rule resurrected exactly the
    // cancelled work H1 closed. A live job's checkpoint is driven by
    // the job pump (activeJobIds skip above), so no legitimate
    // auto-resume needs the absent case; leave it interrupted for
    // explicit resume. If the job list itself failed to load,
    // job-owned checkpoints are left untouched for the next boot
    // (fail closed, never guess).
    if (cp.jobId) {
      if (jobsLoadFailed) continue;
      const job = jobById.get(cp.jobId);
      if (!job || job.status === 'done' || job.status === 'failed' || job.cancelRequested) {
        const note = !job
          ? 'Not auto-resumed at boot: the background job record for this turn could not be found (the jobs file may have been unreadable, or the finished job was trimmed), so the interrupted turn stays stopped rather than guessing. Resume it explicitly (e.g. "Continue") to pick it up again.'
          : job.cancelRequested || job.error === 'Cancelled by the user.'
            ? 'Not auto-resumed at boot: the background job for this turn was cancelled by the user, so the interrupted turn stays stopped. Resume it explicitly (e.g. "Continue") to pick it up again.'
            : 'Not auto-resumed at boot: the background job for this turn already finished, so the interrupted checkpoint is retired instead of re-driven. Resume it explicitly (e.g. "Continue") to pick it up again.';
        console.log(
          `[turnState] Skipping interrupted turn ${cp.turnId} for session ${cp.sessionId} ` +
          `(job ${cp.jobId} is ${job ? `${job.status}${job.cancelRequested ? ', cancel requested' : ''}` : 'absent from the job list'}) — marking it interrupted, not auto-resuming.`,
        );
        await markInterruptedCheckpoint(cp, note).catch((err) => {
          console.error(`[turnState] Failed to mark terminal-job interrupted turn ${cp.turnId} as interrupted:`, err);
        });
        continue;
      }
    }
    if (getActiveTurnForSession(cp.sessionId)) continue;
    // R2-P1-S07-H1: never re-drive a checkpoint owned by a pairing
    // the owner revoked — a restart must not resurrect a revoked
    // pairing's turn. Mark it interrupted like a stale checkpoint
    // (it stays on disk for explicit user resume) instead of
    // auto-resuming it.
    if (cp.ownerKey && cp.ownerKey !== 'legacy' && isPairingRevoked(cp.ownerKey)) {
      console.log(
        `[turnState] Skipping interrupted turn ${cp.turnId} for session ${cp.sessionId} ` +
        `(owned by revoked pairing ${cp.ownerKey}) — marking it interrupted, not auto-resuming.`,
      );
      await markStaleInterruptedCheckpoint(cp).catch((err) => {
        console.error(`[turnState] Failed to mark revoked-pairing interrupted turn ${cp.turnId} as interrupted:`, err);
      });
      continue;
    }
    // Boot-resume staleness bound (2026-12-06): never re-drive a
    // checkpoint older than RESUME_STALENESS_MS headlessly. Mark it
    // interrupted instead — it stays on disk for explicit user resume.
    // Job-owned and already-active turns above are untouched: they are
    // not auto-resumed by this path in the first place.
    if (isCheckpointStaleForResume(cp)) {
      const ageText = formatCheckpointAgeMs(checkpointAgeMs(cp));
      const boundText = formatCheckpointAgeMs(RESUME_STALENESS_MS);
      console.log(
        `[turnState] Skipping stale interrupted turn ${cp.turnId} for session ${cp.sessionId} ` +
        `(last updated ${ageText} ago, older than the ${boundText} boot-resume bound) — ` +
        `marking it interrupted, not auto-resuming.`,
      );
      await markStaleInterruptedCheckpoint(cp).catch((err) => {
        console.error(`[turnState] Failed to mark stale interrupted turn ${cp.turnId} as interrupted:`, err);
      });
      continue;
    }
    toResume.push(cp);
  }
  // C04-M2: cap per sweep (oldest first — the lister sorts oldest
  // first); the excess is re-swept in 5 minutes instead of waiting
  // for the next boot.
  if (toResume.length > MAX_BOOT_RESUME_PER_SWEEP) {
    console.log(`[turnState] ${String(toResume.length)} interrupted turns — resuming ${String(MAX_BOOT_RESUME_PER_SWEEP)} now, re-sweeping the rest shortly.`);
    toResume.length = MAX_BOOT_RESUME_PER_SWEEP;
    scheduleResumeSweep();
  }
  // A04-H2/A09-H1: launch through the detached registry's admission
  // queue (global + per-owner caps) instead of fire-and-forgetting
  // every interrupted turn at once; uid revalidation runs with
  // bounded concurrency (C04-M2) so a mass resume cannot stampede
  // the Admin SDK / Firestore.
  const googleSubs: Array<string | null> = new Array(toResume.length).fill(null);
  let uidCursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, toResume.length) }, async () => {
    while (uidCursor < toResume.length) {
      const idx = uidCursor++;
      googleSubs[idx] = await resolveCheckpointedUid(toResume[idx]).catch(() => null);
    }
  }));
  for (let i = 0; i < toResume.length; i++) {
    const cp = toResume[i];
    console.log(`[turnState] Resuming interrupted turn ${cp.turnId} for session ${cp.sessionId}`);
    let launched = false;
    const job = startDetachedChatTurn({
      messages: [{ role: 'user', parts: [{ text: cp.prompt || 'Continue from saved checkpoint.' }] }],
      sessionId: cp.sessionId,
      turnId: cp.turnId,
      pairingId: cp.ownerKey && cp.ownerKey !== 'legacy' ? cp.ownerKey : null,
      googleSub: googleSubs[i],
      mode: cp.mode || 'coding',
      selectedModel: cp.selectedModel,
      preferredProvider: cp.preferredProvider,
      developerPersona: cp.developerPersona,
      customSystemInstruction: cp.customSystemInstruction,
      outputFormat: cp.outputFormat,
      multiAgent: cp.multiAgent,
      coderEngine: cp.coderEngine as CoderEngine | undefined,
      origin: cp.origin,
      preferOnlyCustomKeys: cp.preferOnlyCustomKeys,
      stickyKeyId: cp.stickyKeyId,
      jobId: cp.jobId,
      // C04-M1: checkpointed free eligibility ranks the resume as
      // free (no slot id is persisted or reused).
      freeTier: cp.freeTier,
      useFreeLanes: cp.useFreeLanes,
      preferredFreeLane: cp.preferredFreeLane,
      resumeCheckpoint: cp,
      resumeFromRestart: true,
    }, {
      // B04-M8: mark resume-started at launch, not enqueue — a resume
      // cancelled/settled in queue must not suppress checkpoint reads.
      // C04-M2: count only actual launches.
      onLaunch: () => { launched = true; resumed++; markSessionResumeStarted(cp.sessionId); },
    });
    if (job.status !== 'running') scheduleResumeSweep();
    void job.promise.finally(() => {
      // C04-M2: never mark finished a resume that never launched.
      if (launched) markSessionResumeFinished(cp.sessionId);
    });
  }
  return resumed;
}
