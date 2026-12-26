import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs/promises';
import { createReadStream, lstatSync, mkdirSync, readFileSync, statSync } from 'fs';
import crypto from 'crypto';
import { createGzip, gzip as gzipAsync } from 'zlib';
/** C14-L1: honour q=0 — `gzip;q=0` means NOT acceptable. */
function acceptsGzip(header: string | string[] | undefined): boolean {
  const h = Array.isArray(header) ? header.join(',') : (header ?? '');
  for (const part of h.split(',')) {
    const [name, ...params] = part.trim().split(';').map((x) => x.trim());
    if (name.toLowerCase() !== 'gzip' && name !== '*') continue;
    const q = params.find((x) => x.startsWith('q='));
    if (q && Number.parseFloat(q.slice(2)) === 0) continue;
    return true;
  }
  return false;
}
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
const gzipPromise = promisify(gzipAsync);
import { pathToFileURL } from 'url';
import dotenv from 'dotenv';
import { loadOctokit } from './server/agent/lazyDeps.ts';
import { checkServerAuthToken, getServerAuthToken, setServerAuthCookie, clearServerAuthCookie, resolvePairingId, isOwnerRequest, requestIsHttps, setPairingIdCookie, clearPairingIdCookie, SERVER_AUTH_REQUIRED_CODE } from './server/auth.ts';
import { scrubKeyMaterial, installConsoleScrub, scrubbedErrorText, KEY_MATERIAL_RE } from './server/agent/keyScrub.ts';
import { mountScanRelay } from './server/scanRelay.ts';
import { formatMemoryUsage, heapLimitsSummary, startMemorySampler } from './server/agent/memoryInstrumentation.ts';
import {
  executeServerTool,
  isRecord,
  strField,
  manageBackgroundTask,
  runCodeInSandbox,
  runDebugErrorAnalysis,
  runClawDoctor,
  getClawStatus,
  getClawAcpInfo,
  runClawPrompt,
  runOmoCoordinate,
  runOmxProtocol,
  routeClawHipEvent,
  runLazyCodex,
  serverTools,
  normalizePackageSpecs,
  validateInstallProject,
  withHeavyChildSlot,
  scrubbedChildEnv,
  projectScriptChildEnv,
  tscChildEnv,
  inlineSkillFullText,
  stopAllBackgroundTasks, stopBackgroundTaskSpawns } from './server/agent/geminiService.ts';
import { CODING_SKILLS_REGISTRY, getSkillByName } from './server/agent/skillsRegistry.ts';
import { getFirebaseStatus, storeFirebaseConfig, deleteFirebaseConfig, parseFirebaseWebConfig, parseGoogleServicesJson, addFirebaseToProject, deployFirebaseHosting } from './server/agent/firebaseConnect.ts';
import { getGitHubConnection, getGitHubToken, getGitHubTokenWithError, isOAuthConfigured, getOAuthCallbackUrl, newOAuthState, consumeOAuthStateOwner, peekOAuthStateOwner, burnOAuthState, buildAuthorizeUrl, exchangeCodeForToken, storeGitHubToken, deleteStoredGitHubToken, disconnectGitHubToken, tokenRepoScope, revokeOAuthToken } from './server/agent/githubAuth.ts';
import { isGoogleSignInConfigured, verifyFirebaseIdToken, storeFirebaseIdentity, getGoogleConnection, disconnectFirebaseIdentity, getGoogleIdentity, isGoogleIdentityReadError, GOOGLE_IDENTITY_READ_FAILED, adoptLegacyIdentityForPairing, isDeployedEnvironment, roleForEmail, readLegacyIdentity } from './server/agent/googleSignIn.ts';
import { canRestoreServerKeys, isKeyPoolReadFailed, isKeyPoolDocInvalid, isPoolStoreAvailable, probeKeyPoolStore } from './server/agent/userKeyPools.ts';
import { listCloudSessions, getCloudSession, saveCloudSession, deleteCloudSession } from './server/agent/cloudSessions.ts';
import { claimSession, projectDirStem, countSessionsForOwner, hasSessionAccessNoClaim, listSessionIdsForOwner, withProjectDirLock, releaseSessionClaim } from './server/agent/sessionOwnership.ts';
import { isSessionTombstoned, markSessionTombstoned } from './server/agent/sessionTombstones.ts';
import { decodeStaticPath, isLoopbackAddress, validPort, trustProxyEnabled, isCrossSiteMutation, isExtensionOrigin, isExtensionBridgePath, mintShareToken, verifyShareToken, shareTokenExpiry, normalizeRoutePath, throttleIpKey, makeLogLimiter, SlidingWindowBuckets, checkTwoBucketSets, normalizeStaticSegment, verifiedShareBucketKey, apiGuardFamily, ReservationLedger, generatedImageExtension, imageDimensionsFromHeader, MAX_UPLOAD_IMAGE_PIXELS } from './server/agent/auditPass1Guards.ts';
import { startDeploy, getDeployJob, deployStatus, restoreDeployJobs, cancelDeployJob, flushDeployJobPersists, stopDeployProducers } from './server/agent/deployService.ts';
import { deployHtmlFile, refreshBlogRssForSessionDir } from './server/agent/websiteDeployer.ts';
import {
  initModelChain,
  refreshCatalog, catalogRefreshAgeMs,
  scheduleCatalogRefreshAfterKeyAdd,
  getChainForTask,
  catalogStatus,
  modelChainStatus,
  getAllModelsByTask,
  getTaskModelPreferences,
  setTaskModelPreference,
  setTaskModelPreferences,
  listProviderKeyDescriptors,
  type TaskKind,
} from './server/agent/modelChain.ts';
import { wireNexusScheduler, stopNexusSchedulerAndFlush } from './server/agent/nexusTools.ts';
import { flushBrowseJobsToCloud, stopBrowseJobRecording } from './server/agent/browseJobRegistry.ts';
import { readUserMemory, appendUserMemory, setUserMemory, USER_MEMORY_MAX_BYTES, loadChat, listChats, listProjects, cloneProject, streamBackup } from './server/agent/memory.ts';
import { SkippedList, StreamingZipWriter, ZIP_ENTRY_MAX_BYTES, ZIP_MAX_ENTRIES } from './server/agent/streamZip.ts';
import { distStaticSetHeaders, generatedStaticSetHeaders, isMissingStaticAssetPath, NO_CACHE_CONTROL, distFileEtag, distNotModified } from './server/agent/staticCacheHeaders.ts';
import { registerPersonaRoutes } from './server/agent/personaRoutes.ts';
import { registerMemoryRoutes } from './server/agent/memoryRoutes.ts';
import { registerPerChatMemoryRoutes } from './server/agent/perChatMemoryRoutes.ts';
import { registerHandoffRoutes } from './server/agent/handoffRoutes.ts';
import { registerFcmPushRoutes } from './server/agent/fcmPush.ts';
import { registerMcpConfigRoutes } from './server/mcp/configRoutes.ts';
import { registerMcpBridgeRoutes } from './server/mcp/bridgeRoutes.ts';
import { registerAppVerifyRoutes } from './server/worker/appVerifyRoutes.ts';
import { getMcpManager, getMcpStatusMode, getMcpStatusSnapshot } from './server/mcp/index.ts';
import { createVersion, listVersions, restoreVersion } from './server/agent/versions.ts';
import { readLessons, flushLessonsWrites } from './server/agent/lessons.ts';
import { ensureSessionAccess, ensureSessionOwnersReady, flushSessionOwnersToCloud, ownerKeyForPairing, ownerMatches, getSessionOwner, getSessionOwnerUid, bindSessionUid, canAdoptSessionForUid, adoptSessionForUid, isOwnerKey, newSessionId, filterGitStatusForOwner, filterGitDiffForOwner, pairingFileStem, waitForSessionOwnersHydrated, listSessionOwnerKeys } from './server/agent/sessionOwnership.ts';
import { isSecretBasename, isArchiveExcludedPath, hasSecretDirSegment, isSecretPath } from './server/agent/secretDenyList.ts';
import { gitHardenedEnv, installChildEnv } from './server/agent/childEnv.ts';
import { canonicalizePath, canonicalInside } from './server/agent/pathSafety.ts';
import { createJob, listJobs, getJob, cancelJob, cancelJobsForPairing, deleteJobsForSession, startJobWorker, stopJobWorker, flushJobsToCloud, JOB_QUEUE_FULL_MESSAGE, JOB_PAIRING_QUOTA_MESSAGE, MAX_JOB_PROMPT_CHARS, JobDeferredError, referencedJobPairingIds, type Job } from './server/agent/jobs.ts';
import { mountRouter, routerStatus, routerUsageSummary, flushRouterUsage } from './server/router/index.ts';
import { agentUsageSummary, lastTurnUsage, byAgentPromptCompletion, flushPersistedUsage, recordVoiceUsageRow } from './server/agent/usage.ts';
import { addRouterKey, addRouterKeysBulk, isRouterKeyDuplicate, invalidatePoolDuplicateCache, removeRouterKey, routerKeyStatus, routerKeyCounts, isRouterKeyVisibleTo, hasAnyRouterKey, hasOwnRouterKey, type RouterProvider } from './server/router/keys.ts';
import { classifyTask } from './server/agent/llmClient.ts';
import { freeTierEnabled, shouldApplyFreeTierCaps, admitFreeTurn, releaseFreeSlot, ensureFreeTierCapsReady, noteFreeTierOwnerTurnStart, noteFreeTierOwnerTurnEnd, touchFreeTierOwnerTurn, touchFreeSlot, freeTierVisitorStatus, recordFreeTurnUsage, FREE_TIER_MESSAGES } from './server/agent/freeTierCaps.ts';
import { FREE_CHAT_MAX_BODY_BYTES, createFreeChatBodyParser, registerFreeChatRoute } from './server/agent/freeChatRoute.ts';
import { freeProviderById, freeProviderLaneStatus, diagnoseFreeLanes, isFreeProviderLaneConfigured, normalizePreferredFreeLaneId, validateFreeProviderRegistryAtBoot, isFreeTierConfigured, warmUpFreeLanesDiscovery } from './server/agent/freeProviders.ts';
import { authorizeWhatsAppRequest, disconnectWhatsApp, startWhatsAppPairing, whatsAppPairingStatus, WHATSAPP_BLOCKER_NO_ALWAYS_ON_HOST, WHATSAPP_PAIRING_UNAVAILABLE_CODE, WHATSAPP_UNAVAILABLE_MESSAGE } from './server/agent/whatsappPairing.ts';
import { recordKeySuccess, recordKeyFailure, normalizeKeyGroup, isKeyUsable, reserveDailyUse, refundDailyUse, setProjectId, setKeyGroup, leaseKey, releaseKey } from './server/agent/keyState.ts';
export { normalizeKeyGroup } from './server/agent/keyState.ts';
import {
  handleOrchestratedChat,
  startDetachedChatTurn,
  getDetachedTurnStatusForSession,
  waitForDetachedTurnActive,
  resolvePendingQuestion,
  pendingQuestionOwner,
  pendingQuestionGoogleSub,
  quarantineTurnSession,
  cancelTurn,
  cancelJobTurn,
  cancelTurnsForOwner,
  resumeInterruptedChatTurns,
  stopDetachedAdmission,
  getLastTurnFiles,
  loadSecrets, 
  mergeSecretsSave, mutateSecrets,
  testApiKey, 
  fetchLiveProviderModels,
  getKeyPoolStatus,
  getLastSuccessfulKeyId,
  flushSecretsWrites,
  flushStickyKeyId,
  getFreeLLMAPIUrl,
  getSystemLogs,
  clearSystemLogs,
  type ApiProviderId,
  type KeyConfig,
  type OrchestratedChatRequest,
  type OrchestratedChatResponse,
} from './server/agent/apiOrchestrator.ts';
import {
  getTurnRecordForSession,
  getActiveTurnForSession,
  attachTurnSubscriber,
  streamPersistedTurnSnapshot,
  interruptStaleRunningCheckpoint,
  listActiveTurnsForOwner,
  listRunningTurnIds,
  listRunningTurnSessionIds,
  forceFinalizeStuckTurn,
  flushTurnCheckpointWrites,
  deleteTurnCheckpoint,
} from './server/agent/turnState.ts';
import { startLiveSession, liveAction, liveInput, closeLiveSession, getLiveFrame, getLiveSnapshot, getLiveHistory, setLiveSessionPaused, isPoolFullError, isLiveTabCapError, isWorkerSessionGoneError, isWorkerPausedError, isDownloadNotFoundError, canAccessLiveSession, getLiveSessionCreatedAtMs, canAccessCookieStore, claimCookieStoreOwner, tryClaimCookieStoreOwner, releaseCookieStoreOwner, restoreCookieStoreOwner, sealCookieStoreIfOccupied, getCookieStoreOwner, ensureCookieStoreClaimsReady, flushCookieStoreClaimsToCloud, ensureLiveSessionOwnersReady, readoptLiveSessions, validateLiveSessionCookies, waitForWorkerReady, pingWorker, isWorkerConfigured, getGoogleCookiesStatus, importGoogleCookies, clearGoogleCookies, getSiteCookiesStatus, importSiteCookies, clearSiteCookies, getLiveSessionCookies, setLiveSessionCookies, liveFindText, liveClearFind, livePageText, uploadLiveFile, listLiveDownloads, getLiveDownload, listLivePopups, adoptLiveSession, listLivePermissions, decideLivePermission, liveReaderText, liveSetViewport, liveSetDeviceMode, livePagePdf, liveSetAdBlock, liveSetThirdPartyCookies, MOBILE_VIEWPORT, DESKTOP_VIEWPORT, MAX_LIVE_UPLOAD_BYTES, validateLiveAction, validateLiveInput, base64DecodedByteLength, isValidBase64, contentDispositionAttachment, safeDownloadMimeType, clientSafeErrorMessage, isLargeLiveTransferBusyError, listCookieStoreClaimOwners, listLiveSessionOwnerKeys, flushLiveSessionOwnersToCloud } from './server/agent/browserWorker.ts';
import { initDurableRegistries } from './server/agent/durableRegistries.ts';
import { browserProfileScopeId, getBrowserProfileStatus, importBrowserCookieText, importBrowserCookies, captureBrowserCookies, deleteBrowserProfile, getCookiesForRestore, mergeBrowserProfiles, BrowserProfileError } from './server/agent/browserProfileStore.ts';
import { flushFileStoreMirrors, initFileStoreMirrors } from './server/agent/fileStoreMirror.ts';
import { flushFreeTierCaps } from './server/agent/freeTierCaps.ts';
import { flushDirectCache } from './server/agent/directTools.ts';
import { initDurableTurnStore, pruneDiskTurnCheckpoints, pruneDurableTurnCheckpoints } from './server/agent/durableTurnStore.ts';
import { translateLivePage, normalizeTranslateLang } from './server/agent/liveTranslate.ts';
import { runWithTurnIdentity } from './server/agent/turnIdentity.ts';
import { registerLiveTabs, unregisterLiveTab, unregisterLiveTabsForOwner } from './server/agent/liveKeepAlive.ts';
import { searchWeb } from './server/agent/webSearch.ts';
import { attachVoiceLive, closeAllVoiceLiveSessions, closeVoiceLiveSessionsForOwner, bindVoiceConversationIdAsync, VOICE_LIVE_MODELS } from './server/agent/voiceLive.ts';
import { registerPairing, removePairing, revokePairing, listPairings, adoptOwnerPairing, isPairingRegistered, isPairingRevoked, isOwnerPairing, ensurePairingRegistryReady, flushPairingRegistryToCloud, canOwnerCancelRevokedWork, relinquishOwnerPairing, waitForPairingRegistryHydrated, onPairingRegistryHydrated, listRevokedPairingIds, setPairingReferenceProvider, touchPairingLastSeen } from './server/agent/pairingRegistry.ts';
import { createPairingCode, redeemPairingCodeScoped } from './server/agent/pairingCode.ts';
import { attachLiveScreencast, closeLiveScreencastsForOwner, acquireLiveStreamSlot, releaseLiveStreamSlot } from './server/agent/liveScreencastProxy.ts';
import { attachUnknownUpgradeFallback } from './server/agent/upgradeFallback.ts';
import { atomicWriteFileSync, preserveCorruptFile } from './server/agent/atomicFile.ts';
import { flushStoreSave } from './server/agent/nexusStore.ts';
import { flushKeyStateWrites } from './server/agent/keyState.ts';
import { flushPersonaWrites } from './server/agent/persona.ts';
import { flushMemoryWrites, deleteLocalChatFiles } from './server/agent/memory.ts';
import { deleteCloudConversation } from './server/agent/durableMemory.ts';
import { deletePerChatMemory } from './server/agent/perChatMemory.ts';
import { flushBuildCache } from './server/agent/buildCache.ts';
import { handleVoiceSpeak, TTS_MODELS } from './server/agent/voiceTts.ts';
import { createVoiceTurnExecutor } from './server/agent/voiceTaskBridge.ts';
import { fetchAllowlisted, isSsrfRefusal, isPrivateOrReservedIp } from './server/agent/ssrfFetch.ts';
import net from 'node:net';
import { readCappedBodyText } from './server/agent/cappedBody.ts';
import { registerInternalRoutes, resolveServiceRole } from './server/worker/internalRoutes.ts';
import { startWorker } from './server/worker/workerBoot.ts';
import { purgeWorkerMcp } from './server/mcp/remoteTransport.ts';

/** Re-exported for tests (and for the model path, which used to define
 * its own copy): the SSRF allowlist lives in ssrfFetch.ts now (R3
 * S01 M-3 — the redirect-safe fetch lives there too). */
export { fetchUrlRefusal } from './server/agent/ssrfFetch.ts';

dotenv.config();

const execPromise = promisify(exec);
const execFilePromise = promisify(execFile);
/** A14-M6: shared in-flight budget for large-body routes
 * (transcribe/TTS/file-write): max 3 concurrent, 503 beyond. */
let largeBodyInFlight = 0;
let largeBodyNonOwnerInFlight = 0;
const largeBodyByIp = new Map<string, number>();
export const LARGE_BODY_MAX_CONCURRENT = 4;
// Pass2 B28-H2: one slot reserved for the owner, non-owners capped
// at 3 total and 1 per IP — a single visitor holding all slots with
// slow 10 MB bodies used to lock the owner out of file-write.
function largeBodyGuard(req: Request, res: Response, next: NextFunction): void {
  const owner = isOwnerRequest(req);
  const ipKey = throttleIpKey(req.ip || 'unknown'); // Pass3 C28-L2: /64, not raw IPv6
  const overTotal = largeBodyInFlight >= LARGE_BODY_MAX_CONCURRENT;
  const overNonOwner = !owner && largeBodyNonOwnerInFlight >= LARGE_BODY_MAX_CONCURRENT - 1;
  const overIp = !owner && (largeBodyByIp.get(ipKey) ?? 0) >= 1;
  if (overTotal || overNonOwner || overIp) {
    res.setHeader('Retry-After', '5');
    res.status(503).json({ success: false, error: 'Server busy with large uploads — try again shortly.', retryAfterSeconds: 5 });
    return;
  }
  largeBodyInFlight += 1;
  if (!owner) {
    largeBodyNonOwnerInFlight += 1;
    largeBodyByIp.set(ipKey, (largeBodyByIp.get(ipKey) ?? 0) + 1);
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    largeBodyInFlight -= 1;
    if (!owner) {
      largeBodyNonOwnerInFlight -= 1;
      const n = (largeBodyByIp.get(ipKey) ?? 1) - 1;
      if (n <= 0) largeBodyByIp.delete(ipKey); else largeBodyByIp.set(ipKey, n);
    }
  };
  res.once('finish', release); res.once('close', release);
  next();
}

// Path-confinement helper (LOW bug: `absolutePath.startsWith(process.cwd())`
// is a prefix check, not a directory check — a sibling like
// /app-evil passes for cwd /app. A path is inside only when it IS the dir
// or starts with dir + separator).
// A20-H2: canonical (realpath) confinement, not lexical: both sides are
// canonicalized, so a symlink component escaping the root is refused
// even when the lexical path looks inside (see server/agent/pathSafety.ts).
function isPathInside(dir: string, target: string): boolean {
  return canonicalInside(dir, target);
}

/** R2 S01 L-3 — SSRF allowlist for the server-side fetch routes
 * (web-fetch / send-http-request / test-api-endpoint / send-webhook) and
 * the model webFetch tool: the server must never fetch a private,
 * loopback, link-local or otherwise reserved address on a paired
 * caller's behalf (http://127.0.0.1:<port>/… would reach this same
 * server's /api routes, and 169.254/16 is the cloud-metadata range).
 * Hostnames are resolved first and refused when ANY answer is reserved
 * (a name that also resolves publicly is still refused — DNS rebinding
 * must not smuggle a private answer past the check). The allowlist
 * itself lives in server/agent/ssrfFetch.ts (R3 S01 M-3 — the
 * redirect-safe fetch lives there too); fetchUrlRefusal is re-exported
 * above for tests. */

/** Secret basenames the download endpoints deny (GET /api/project/download
 * and /api/projects/:id/download) — a file with one of these names must
 * never be served from /projects either. Exported for tests. Kept in sync
 * with server/agent/secretDenyList.ts (the shared list — see
 * isSecretBasename); this Set is the exact-name subset for callers that
 * need a Set. */
export const PROJECT_SECRET_FILE_NAMES = new Set(['.secrets.json', '.env', '.env.local', '.env.production', '.nexus_sticky_key.json', '.server-auth-token', 'google-services.json', '.nexus_local.db', 'router-keys.json', 'secrets.json', '.npmrc', '.netrc', 'id_rsa', 'id_ed25519', '.oauth-config.json', 'firebase-enc-key', 'github-enc-key', 'key-pool-enc-key']);

/** True when a /projects request must never be served: any dotfile path
 * segment (`.env`, `.secrets.json`, `.git/…`), a secret basename
 * (`google-services.json`), or a key extension (`*.pem`, `*.key`).
 * C1 (2026-12-02): the fallback handler used to serve these to anyone.
 * Exported for tests. */
/** A12-H1/A26-C1: generated project HTML is untrusted code. Served
 * with a CSP sandbox (opaque origin) so even a direct-open/share-link
 * document cannot reach the app origin's storage or credentialed
 * /api — the iframe sandbox attribute alone only covers embedding. */
export const PROJECT_HTML_CSP_SANDBOX = 'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads';

/** A26-H4: binary sniff for file-read (NUL byte in the first chunk). */
export function looksBinaryBuffer(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i += 1) { if (buf[i] === 0) return true; }
  return false;
}

export function isForbiddenProjectFile(requestedFile: string): boolean {
  const rel = (requestedFile || '').replace(/\\/g, '/');
  const segments = rel.split('/').filter((s) => s.length > 0);
  if (segments.some((s) => s.startsWith('.'))) return true;
  const base = segments[segments.length - 1] || '';
  // A20-M3/L102/H38: basename-wide shared deny-list (prefix rules cover
  // .env.* variants and .secrets.json.corrupt-*/.tmp-*).
  // NOTE: firebase.js is deliberately NOT denied here — the built site's
  // own pages load ./firebase.js at runtime (H40 excludes it only from
  // offline copies: backups/downloads/snapshots that leave the server).
  if (isSecretBasename(base)) return true;
  if (base.endsWith('.pem') || base.endsWith('.key')) return true;
  return false;
}

/** R1 C-1 (2026-12-02): the data/ stores the R2-C1 list missed. Every
 * pairing-scoped store lives under data/ — chats, jobs, usage, the
 * pairing→session registry, the OAuth states, the encrypted Firebase
 * config + its key file, deploy records, persona. None of these is ever
 * readable through the generic file tools; the pairing-scoped accessors
 * (GET /api/chats, /api/memory, /api/jobs, ...) are the only way in.
 * Matched by exact data/-relative path, so a project file that merely
 * shares a basename stays readable. */
const DATA_STORE_REL_PATHS = new Set([
  'data/session-owners.json',
  'data/cookie-store-owners.json',
  'data/jobs.json',
  'data/agent-usage.json',
  'data/firebase-config.enc.json',
  'data/firebase-enc-key',
  // Slice-05 H1: the pool-encryption key file (userKeyPools.ts) — the
  // raw 32-byte AES key decrypting every pool key. Its .corrupt-<ts>
  // backups are covered by the shared deny-list prefix rule
  // (secretDenyList.ts), not by this exact-path set.
  'data/key-pool-enc-key',
  'data/github-oauth-states.json',
  'data/deploy-services.json',
  'data/nexus-store.json',
  'data/key-state.json',
  'data/persona.json',
  // Pass2 B22-H1: share-token signing secret + revocation epochs.
  'data/.share-token-secret',
  'data/share-token-epochs.json',
]);

/** True when a /api/tools/file-read request must be refused: the path
 * holds key/token material. R2-C1 (2026-12-02): file-read checked only
 * path confinement, so any paired caller could read full API-key values
 * (.secrets.json, data/router-keys.json) and the server token itself
 * (data/.server-auth-token). Same deny-list approach as the /projects
 * fix, plus the per-pairing token files. R1 C-1: extended with every
 * data/ store above (the R2 list missed all of them) and the
 * extension-less firebase-enc-key file. Exported for tests. */
export function isForbiddenToolFile(relativePath: string): boolean {
  const rel = (relativePath || '').replace(/\\/g, '/');
  const base = rel.split('/').pop() || '';
  // A20-H39: the whole .git/ tree is forbidden — .git/config used to
  // carry a plaintext GitHub token (sync route) and is readable via
  // file-read otherwise; no tool needs .git/ internals.
  if (rel === '.git' || rel.startsWith('.git/')) return true;
  // Pass1 A05-H1: secret-store directories anywhere in the path
  // (.aws/credentials, .docker/config.json, .kube/config).
  if (hasSecretDirSegment(rel) || isSecretPath(rel)) return true;
  // A20-M3/L102/H38: basename-wide shared deny-list — prefix rules
  // cover .env.* variants, .secrets.json.corrupt-*/.tmp-* and
  // router-keys.json copies anywhere (not just data/).
  if (isSecretBasename(base)) return true;
  if (base.endsWith('.pem') || base.endsWith('.key')) return true;
  if (rel === 'data/router-keys.json') return true;
  if (DATA_STORE_REL_PATHS.has(rel)) return true;
  if (base.startsWith('github-token') || base === 'github-enc-key' || base === 'firebase-enc-key') return true;
  return false;
}

/** True when a /api/tools/file-write|edit|delete|move request must be
 * refused (S18 wave, 2026-12-02): the file-read deny-list above, plus
 * the protected repo files (server.ts / vite.config.ts / tsconfig.json —
 * the agent tools refuse writes to these too). R2 C-1: package.json and
 * package-lock.json join the list — no pairing may rewrite the server's
 * own dependency manifest through the file tools (that is how the
 * "lint"/"build" scripts executed by lint-project/verify-build got
 * attacker-controlled). npm itself is the only writer of the manifest,
 * via the owner-only install-package route. A caller must never be able
 * to overwrite, corrupt, or move away key material or the server's own
 * code. Exported for tests. */
export function isForbiddenToolWritePath(relativePath: string): boolean {
  const rel = (relativePath || '').replace(/\\/g, '/');
  if (isForbiddenToolFile(rel)) return true;
  if (['server.ts', 'vite.config.ts', 'tsconfig.json', 'package.json', 'package-lock.json'].includes(rel)) return true;
  return false;
}

/** Artifacts-explorer scope (2026-12-05): the explorer's "সব ফাইল"
 * (All files) view must show ONLY the user's own projects — never the
 * site's own source (server/, src/, package.json, .github, docs, ...),
 * which the old workspace-root listing exposed. Explorer calls carry
 * `explorer: true` in the JSON body; those calls are confined to
 * projects/ (the directory itself, or anything under it). The agent's
 * own file tools do NOT send the flag and keep their existing scoping,
 * so agent behaviour is untouched. A `..` traversal out of projects/
 * canonicalizes outside it and is refused, exactly like any other
 * out-of-scope path. Exported for tests. */
export function isWithinProjectsDir(relativePath: string): boolean {
  const rel = (relativePath || '').replace(/\\/g, '/');
  return rel === 'projects' || rel.startsWith('projects/');
}

export function isExplorerScopedRequest(body: unknown): boolean {
  return isRecord(body) && body.explorer === true;
}

/** R1 C-1/C-2 (2026-12-02): ownership-aware readability for the file
 * tools (file-read, grep, glob). True when `ownerKey` may read `rel`:
 * - data/chats/<session>.json and .memory.json: only the session's
 *   owner (a session with stored data but no registry record is the
 *   legacy owner's — never a stranger's). Reads never claim: an
 *   unclaimed id counts as legacy-owned, so a second pairing cannot
 *   read a path into ownership by asking for it.
 * - data/memory.md: legacy only; data/memory-<pairing>.md: that pairing only.
 * - every other data/ path: nobody's through these tools (jobs, usage,
 *   session-owners, tokens, Firebase config — the scoped accessors own them).
 * - projects/<session>/...: only that session's owner.
 * - everything else (repo source, docs): the OWNER only (legacy or a
 *   recorded owner pairing). A non-owner pairing may read only its own
 *   projects/<session>/ files through these tools — the old fallback
 *   (`return true`) let any paired browser read the site's own source
 *   (similar-bugs H5/H6/M1/M2: file-read, glob, grep, analyze-project,
 *   debug-analyze). The agent's own model tools do not go through this
 *   function for repo source.
 * Exported for tests. */
export function isToolPathReadableByOwner(relativePath: string, ownerKey: string): boolean {
  const rel = (relativePath || '').replace(/\\/g, '/');
  const chatMatch = rel.match(/^data\/chats\/([^/]+)\.json$/);
  if (chatMatch) {
    let sessionId = chatMatch[1];
    if (sessionId.endsWith('.memory')) sessionId = sessionId.slice(0, -'.memory'.length);
    // R2-P2-S16-L10: resolve the owner from the STORED id inside the
    // file, not filename surgery — a legacy session id ending in
    // -<12hex> was looked up as its prefix session. Only when the
    // file cannot be read/parsed does the hash-strip fallback apply
    // (R2-P1-S16-M1: MEM-L2 stems are <safe>-<12hex>).
    let storedId: string | null = null;
    try {
      const abs = path.join(process.cwd(), rel);
      if (statSync(abs).size <= 2 * 1024 * 1024) {
        const rec = JSON.parse(readFileSync(abs, 'utf-8')) as { id?: unknown; conversationId?: unknown };
        if (typeof rec.id === 'string' && rec.id) storedId = rec.id;
        else if (typeof rec.conversationId === 'string' && rec.conversationId) storedId = rec.conversationId;
      }
    } catch { /* unreadable — filename fallback below */ }
    if (storedId) sessionId = storedId;
    else {
      const hashSuffix = /-[0-9a-f]{12}$/.exec(sessionId);
      if (hashSuffix) sessionId = sessionId.slice(0, -hashSuffix[0].length);
    }
    return ownerMatches(getSessionOwner(sessionId) ?? 'legacy', ownerKey);
  }
  // R3 S01 C-1: the owner's memory file is readable by the legacy
  // caller AND by an owner pairing (which claims the legacy slot's
  // data) — never by a non-owner pairing.
  if (rel === 'data/memory.md') return ownerMatches('legacy', ownerKey);
  const memoryMatch = rel.match(/^data\/memory-([A-Za-z0-9_-]+)\.md$/);
  if (memoryMatch) {
    if (ownerKey === 'legacy') return false;
    return memoryMatch[1] === pairingFileStem(ownerKey);
  }
  if (rel === 'data' || rel.startsWith('data/')) return false;
  const projectMatch = rel.match(/^projects\/([^/]+)(?:\/|$)/);
  if (projectMatch) {
    return ownerMatches(getSessionOwner(projectMatch[1]) ?? 'legacy', ownerKey);
  }
  // Similar-bugs H5: repo source / docs / anything else is owner-only.
  // A non-owner pairing reads only its own projects/<session>/ files.
  return isOwnerKey(ownerKey);
}

/** R3 S01 C-1/M-6 (2026-12-02): owner-only gates use isOwnerRequest
 * (server/auth.ts) — true ONLY when the request carries a pairing id
 * recorded server-side as an owner pairing. The old test was "no
 * pairing cookie" (the "legacy owner"), so any paired caller became
 * the owner by dropping the cookie and bypassed every owner-only gate
 * and revocation itself. A request with no pairing cookie is never
 * the owner; the intended path for a cookie-less browser is the pair
 * flow (POST /api/auth/pair).
 *
 * OWNER_PAIRING_REQUIRED_CODE: owner-gate 403s carry this code so the
 * UI can tell the owner browser to pair again (Settings → Pair this
 * browser) instead of showing a dead-end error. */
export const OWNER_PAIRING_REQUIRED_CODE = 'OWNER_PAIRING_REQUIRED';

/** R1 L4: masked form of a key for GET /api/secrets. Env keys are
 * server-wide, so every pairing sees them in the list — but the old
 * first-4 + last-4 mask still confirms key identity across pairings
 * and marginally aids offline guessing. A non-owner pairing sees only
 * '****' for env keys; the owner (legacy or an owner pairing) keeps
 * the 4+4 mask, and a pairing's own dashboard/secrets keys keep it
 * too. Exported for tests. */
export function maskSecretApiKey(apiKey: string, isEnvKey: boolean, isOwner: boolean): string {
  if (!apiKey) return '';
  if (isEnvKey && !isOwner) return '****';
  return apiKey.length > 8 ? `${apiKey.slice(0, 4)}...${apiKey.slice(-4)}` : '****';
}

/** R1 H-2 (2026-12-02): true when a file-tool WRITE to `rel` must be
 * refused for this caller because the path belongs to another pairing's
 * project. Only paths under projects/<session>/ are session-owned; the
 * repo working area (src/, server/, ...) stays shared, as before.
 * Writes claim: a genuinely new session id is first-use-claimed for the
 * caller, exactly like POST /api/gemini/chat — a second pairing can
 * therefore still start its own new project, but can never touch an
 * existing session it does not own. Exported for tests. */
export function projectSessionWriteDenied(relativePath: string, req: Request): boolean {
  const rel = (relativePath || '').replace(/\\/g, '/');
  const m = rel.match(/^projects\/([^/]+)(?:\/|$)/);
  if (!m) return false;
  return !ensureSessionAccess(m[1], ownerKeyForPairing(resolvePairingId(req)));
}

/** Pass2 B01-M3: ownership check WITHOUT claiming — quota runs
 * before the claim so an over-cap attempt leaves no registry
 * record. Unclaimed (null owner) is not denied here; the claim
 * after quota decides. */
export function projectSessionWriteDeniedNoClaim(relativePath: string, req: Request): boolean {
  const rel = (relativePath || '').replace(/\\/g, '/');
  const m = rel.match(/^projects\/([^/]+)(?:\/|$)/);
  if (!m) return false;
  const owner = getSessionOwner(m[1]);
  if (owner === null) return false;
  return !ownerMatches(owner, ownerKeyForPairing(resolvePairingId(req)));
}

/** R2 C-1/L-7 (2026-12-02): true when a file-tool WRITE to `rel` must be
 * refused because the path is repo source outside any session project
 * dir and the caller is not the legacy owner. R1 H-2 confined
 * directory deletes/moves and session-owned writes, but a single file
 * anywhere in the repo (server/agent/*.ts, src/*, package.json, ...) was
 * still overwritable by any pairing — and on a persistent host a
 * corrupted source file breaks the next restart. The owner keeps full
 * access (the agent's own working area); a second pairing may only
 * write inside projects/ (its own session, via projectSessionWriteDenied
 * above). data/ is not this guard's job — the deny-list above refuses it
 * for everyone first. Exported for tests. */
export function repoSourceWriteDenied(relativePath: string, req: Request): boolean {
  if (isOwnerRequest(req)) return false;
  const rel = (relativePath || '').replace(/\\/g, '/');
  if (rel === 'data' || rel.startsWith('data/')) return false;
  return !rel.startsWith('projects/');
}

/** Similar-bugs M4: the session project dir for a Firebase rules/status
 * call. The session id is sanitized to a single path segment, so the
 * result always stays inside projects/ — the repo-root
 * firestore.rules / src/lib/firebase.ts are never the target. Callers
 * still check ensureSessionAccess on the raw id first. Exported for tests. */
export function sessionProjectDir(sessionId: string): string {
  // Pass2 B01-H1: the stem — sanitise-only split-brained dotted ids.
  return path.resolve(process.cwd(), 'projects', projectDirStem(sessionId));
}

function bodyRecord(req: Request): Record<string, unknown> {
  return isRecord(req.body) ? req.body : {};
}

function queryStr(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return '';
}

function strVal(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function errMsgRaw(err: unknown, fallback = 'Unknown error'): string {
  if (err instanceof Error) return clientSafeErrorMessage(err, fallback) || fallback;
  const msg = strField(err, 'message');
  if (msg) return msg;
  if (typeof err === 'string' && err) return err;
  return fallback;
}
/** Pass1 A23-H1: client-facing by default — scrubbed. Classifiers that
 * regex the text still work (only key-shaped material is removed);
 * errMsgRaw exists for the rare internal exact-match need. */
function errMsg(err: unknown, fallback = 'Unknown error'): string {
  return scrubKeyMaterial(errMsgRaw(err, fallback));
}

/** R4-F5: where a refused OAuth start/callback sends the user. The
 * L-R2-12 refusal (no APP_URL / RENDER_EXTERNAL_URL, remote Host) used
 * to throw into the error middleware as bare 500 JSON — on the callback
 * the user had just authorised on github.com and landed on raw JSON
 * instead of the `?github=error=` redirect the UI parses. A relative
 * redirect keeps the user on this site (same-origin, unsteerable —
 * neither Host nor Origin is trusted here). Exported for tests. */
/** R2-P3-S21-M2: retire the warm GitHub MCP runtime for a pairing
 * whenever its stored GitHub credential changes (connect,
 * disconnect, unpair, revoke). A ready runtime is reused without
 * re-resolving credentials, so without this the old token — a PAT
 * stays valid at GitHub after disconnect — keeps serving, and
 * reconnecting a different account keeps acting as the old one,
 * indefinitely under active use. Best-effort: the credential change
 * already succeeded; a close failure is logged, never reported as
 * a failed connect/disconnect. */
async function closeGitHubMcpRuntimeForPairing(pairingId: string | null | undefined): Promise<void> {
  if (!pairingId) return;
  try {
    await getMcpManager().closeByPairing(pairingId, 'github');
  } catch (err: unknown) {
    console.error(`[github] Failed to close the GitHub MCP runtime after a credential change: ${errMsg(err)}`);
  }
  // P12 §3: the worker-side child + cached declarations must retire
  // too (purge RPC + API declaration-cache purge). Fire-and-forget:
  // purgeWorkerMcp never throws, and a sleeping/unreachable worker's
  // children are unreachable-by-credHash and idle-evict.
  void purgeWorkerMcp(pairingId, 'github');
}

export function oauthRefusalRedirectTarget(err: unknown): string {
  return `/?github=error=${encodeURIComponent(errMsg(err, 'GitHub OAuth is not configured.').slice(0, 120))}`;
}

function errNum(err: unknown, key: string): number | undefined {
  if (!isRecord(err)) return undefined;
  const v = err[key];
  return typeof v === 'number' ? v : undefined;
}

/** RAM S12-F1 (P20): hard deadline on a slot-held send, matching the
 * 120 s large-transfer queue wait (MAX_LARGE_TRANSFER_QUEUE_WAIT_MS
 * in browserWorker.ts). `httpServer.requestTimeout = 0` (deliberate,
 * for SSE turns) means nothing else ever times a send out, so without
 * this a client that stays connected but stops reading (dead mobile
 * radio, half-open TCP, slowloris) would hold the sole transfer slot
 * forever and PDF/download would 429 for everyone until its socket
 * died. On expiry the response is destroyed — that fires 'close',
 * which resolves the waiter and releases the slot. */
export const SEND_BYTES_DEADLINE_MS = 120_000;

/** RAM S12 (R10 §4.2): send `bytes` and resolve only when the
 * response has finished or the client has gone away. The download /
 * PDF routes run this inside the large-transfer slot (the `consume`
 * callback), so the up-to-50 MB buffer is retained under the slot
 * for the whole send — a slow client can no longer pin its copy
 * while the next transfer starts beside it. A response that is
 * already gone resolves immediately (its 'close' already fired, so
 * waiting for it would hold the slot forever). A send still running
 * at `deadlineMs` is destroyed (S12-F1) so a stalled client releases
 * the slot instead of blocking every later transfer. Exported for
 * tests; production callers use the default deadline. */
export function sendBytesAndWaitForDone(
  res: Response,
  bytes: Buffer,
  deadlineMs: number = SEND_BYTES_DEADLINE_MS,
): Promise<void> {
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  const effectiveDeadlineMs = Number.isFinite(deadlineMs) && deadlineMs > 0
    ? deadlineMs
    : SEND_BYTES_DEADLINE_MS;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      res.removeListener('finish', done);
      res.removeListener('close', done);
      resolve();
    };
    // No unref: the caller is actively awaiting this send inside the
    // slot — an unref'd timer could let the wait go unsettled if it
    // were the only pending handle (same reasoning as the queue wait).
    timer = setTimeout(() => {
      console.warn(
        `[live-transfer] send of ${String(bytes.length)} bytes did not finish within `
        + `${String(effectiveDeadlineMs)}ms — destroying the stalled response so the `
        + 'large-transfer slot releases.',
      );
      try {
        res.destroy();
      } catch { /* already gone — done() below still releases the slot */ }
      // destroy() fires 'close' (which resolves via done), but resolve
      // directly too so the slot releases even if 'close' never fires.
      done();
    }, effectiveDeadlineMs);
    res.once('finish', done);
    res.once('close', done);
    try {
      res.send(bytes);
    } catch (err: unknown) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        res.removeListener('finish', done);
        res.removeListener('close', done);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
}

/** R3 S03-L2 — typed pause answer for the live-browser routes: a
 * worker 409 while the user drives is a 409 + `{ paused: true }`,
 * not a generic 502 whose message merely happens to contain
 * "paused". Returns true when it answered, so the caller's catch can
 * `return` right after it. */
function pausedResponse(res: Response, err: unknown): boolean {
  if (!isWorkerPausedError(err)) return false;
  res.status(409).json({ success: false, paused: true, error: 'Paused while you drive — give the browser back to the agent to continue.' });
  return true;
}

function toStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function toStringArrayMap(value: unknown): Record<string, string[]> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(value)) {
    if (Array.isArray(v)) out[k] = v.filter((item): item is string => typeof item === 'string');
  }
  return out;
}

export const MAX_CHAT_KEYS = 500;
export const MAX_CHAT_MESSAGES = 1000;
function parseKeyConfigs(raw: unknown[]): KeyConfig[] {
  const out: KeyConfig[] = [];
  for (const item of raw.slice(0, MAX_CHAT_KEYS)) {
    if (!isRecord(item)) continue;
    const provider = strVal(item.provider);
    if (!['gemini','groq','openrouter','cerebras','mistral','grok','custom','freellmapi'].includes(provider)) continue;
    const rawBase = typeof item.baseUrl === 'string' ? item.baseUrl.trim() : undefined;
    let baseUrl: string | undefined;
    if (rawBase) {
      // B17-H1: user-supplied provider baseUrl is an SSRF surface.
      // Only custom/freellmapi may carry one; https to a public host
      // only (IP-literal private/loopback/metadata and local names
      // refused here, DNS checked + pinned at fetch time in
      // apiOrchestrator). http loopback only for freellmapi in
      // explicit local (non-deployed) mode — never custom, never
      // deployed. Other providers' endpoints are fixed; drop theirs.
      if (provider !== 'custom' && provider !== 'freellmapi') {
        baseUrl = undefined;
      } else {
        try {
          const u = new URL(rawBase);
          const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
          const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
          const localMode = !isDeployedEnvironment();
          const httpLoopbackOk = provider === 'freellmapi' && localMode && u.protocol === 'http:' && isLoopback;
          const httpsPublicOk = u.protocol === 'https:' && !isLoopback
            && !host.endsWith('.localhost') && !host.endsWith('.local')
            && !(net.isIP(host) && isPrivateOrReservedIp(host));
          if (u.username || u.password || (!httpLoopbackOk && !httpsPublicOk)) continue;
          baseUrl = rawBase;
        } catch { continue; }
      }
    }
    out.push({
      id: strVal(item.id).slice(0,160),
      provider: provider as ApiProviderId,
      name: strVal(item.name).slice(0,120),
      apiKey: strVal(item.apiKey),
      model: strVal(item.model).slice(0, 256),
      baseUrl,
      // Legacy user FreeLLMAPI rows are preserved (visible/deletable
      // in the Keys tab) but NEVER active server-side: the localhost
      // preset is dead on the deployed site, and a posted row —
      // including one spoofing the env-freellmapi id — must not ride
      // a turn or a secrets sync as a live key. The only active
      // freellmapi entry is the server-built env pseudo-key, which
      // never arrives through this parser.
      isActive: provider === 'freellmapi' ? false : Boolean(item.isActive),
      rpmLimit: typeof item.rpmLimit === 'number' && Number.isFinite(item.rpmLimit) ? Math.min(10000, Math.max(0, Math.floor(item.rpmLimit))) : 15,
      projectId: typeof item.projectId === 'string' ? item.projectId.slice(0,64) : undefined,
      ...(typeof item.group === 'string' ? { group: item.group } : {}),
    });
  }
  return out;
}

/** RAM S12 (R10 §2): belt-and-braces twin of the client's send-copy
 * strip (trimMessagesToWindow) — an old client still sends the vision
 * image twice (top-level imageBase64 + messages[].imageUrl data-URL,
 * re-sent every turn). Replace data-URL imageUrls with the same short
 * marker so the duplicate is not retained in the parsed request for
 * the whole turn. Non-data URLs (generated-image paths) pass through;
 * messages without a data-URL keep their identity. */
export function stripDataUrlImagesFromMessages(messages: unknown[]): unknown[] {
  return messages.map((message) => {
    if (!isRecord(message)) return message;
    const imageUrl = message.imageUrl;
    if (typeof imageUrl !== 'string' || !/^\s*data:/i.test(imageUrl)) return message;
    return { ...message, imageUrl: 'attached-image' };
  });
}

/** Last user message text (free-tier build classification only —
 * the orchestrator's intent gate remains authoritative in-turn). */
function lastUserPromptText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!isRecord(message)) continue;
    if (typeof message.role === 'string' && message.role !== 'user') continue;
    if (typeof message.content === 'string') return message.content;
    if (typeof message.text === 'string') return message.text;
    if (Array.isArray(message.parts)) {
      const text = message.parts
        .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
        .join(' ')
        .trim();
      if (text) return text;
    }
  }
  return '';
}

export function parseOrchestratedChatRequest(body: Record<string, unknown>): OrchestratedChatRequest {
  const outFmt = body.outputFormat;
  const outputFormat = outFmt === 'auto' || outFmt === 'markdown' || outFmt === 'json' ? outFmt : undefined;
  const liveTabs = Array.isArray(body.liveTabs)
    ? body.liveTabs
        .slice(0, 16).filter((t): t is Record<string, unknown> => isRecord(t) && typeof t.id === 'string')
        .map((t) => ({ id: String(t.id), url: typeof t.url === 'string' ? t.url : undefined }))
    : undefined;
  return {
    messages: Array.isArray(body.messages) ? stripDataUrlImagesFromMessages(body.messages.slice(-MAX_CHAT_MESSAGES)) : [],
    mode: typeof body.mode === 'string' ? body.mode : undefined,
    userKeys: Array.isArray(body.userKeys) ? parseKeyConfigs(body.userKeys) : undefined,
    keys: Array.isArray(body.keys) ? parseKeyConfigs(body.keys) : undefined,
    preferredProvider: typeof body.preferredProvider === 'string' ? body.preferredProvider : undefined,
    safePacing: typeof body.safePacing === 'boolean' ? body.safePacing : undefined,
    sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
    origin: typeof body.origin === 'string' ? body.origin : undefined,
    selectedModel: typeof body.selectedModel === 'string' ? body.selectedModel : undefined,
    developerPersona: typeof body.developerPersona === 'string' ? body.developerPersona : undefined,
    customSystemInstruction: typeof body.customSystemInstruction === 'string' ? body.customSystemInstruction : undefined,
    outputFormat,
    multiAgent: typeof body.multiAgent === 'boolean' ? body.multiAgent : undefined,
    // Antigravity coder engine for the parallel-build stage: string
    // only, and only the two known engines — anything else is dropped.
    coderEngine: body.coderEngine === 'chat' || body.coderEngine === 'antigravity' ? body.coderEngine : undefined,
    preferOnlyCustomKeys: typeof body.preferOnlyCustomKeys === 'boolean' ? body.preferOnlyCustomKeys : undefined,
    useFreeLanes: typeof body.useFreeLanes === 'boolean' ? body.useFreeLanes : undefined,
    preferredFreeLane: typeof body.preferredFreeLane === 'string' && body.preferredFreeLane.length <= 32
      ? body.preferredFreeLane : undefined,
    stickyKeyId: typeof body.stickyKeyId === 'string' || body.stickyKeyId === null ? body.stickyKeyId : undefined,
    // Pass1 A16-M3: mime allowlist + base64 shape — a crafted mime was
    // interpolated into the provider data URL verbatim.
    ...((): { imageBase64?: string; imageMime?: string; imageDroppedReason?: string } => {
      const mime = typeof body.imageMime === 'string' ? body.imageMime.toLowerCase() : '';
      const b64 = typeof body.imageBase64 === 'string' ? body.imageBase64 : '';
      if (!b64 && !mime) return {};
      // B16-M6: a dropped image is announced, never silent; magic
      // bytes must agree with the claimed mime; cap fits the 2 MB
      // JSON body limit so the message is image-specific.
      if (!b64 || !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mime)) {
        return { imageDroppedReason: 'সমর্থিত ফরম্যাট নয় (JPG/PNG/WebP/GIF)' };
      }
      if (b64.length > 1_400_000) return { imageDroppedReason: 'ছবিটি অনেক বড়' };
      if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) return { imageDroppedReason: 'ছবির ডেটা নষ্ট' };
      const clean = b64.replace(/\s+/g, '');
      // C16-M7: structural sniff + header pixel cap server-side (the
      // client cap is not a boundary). The b64 cap above bounds the
      // decode to ~1 MB.
      const buf = Buffer.from(clean, 'base64');
      const ext = generatedImageExtension(buf);
      const extForMime: Record<string, string> = {
        'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
      };
      if (!ext || ext !== extForMime[mime]) {
        return { imageDroppedReason: 'ছবির ডেটা ফরম্যাটের সঙ্গে মেলেনি' };
      }
      const dims = imageDimensionsFromHeader(buf);
      if (!dims || dims.width <= 0 || dims.height <= 0
        || dims.width * dims.height > MAX_UPLOAD_IMAGE_PIXELS) {
        return { imageDroppedReason: 'ছবিটির মাপ অনেক বড়' };
      }
      return { imageBase64: clean, imageMime: mime };
    })(),
    bypassCache: typeof body.bypassCache === 'boolean' ? body.bypassCache : undefined,
    // Part A explicit repo-work request (Keys tab "Connect repo"
    // button): passed through structurally only — the orchestrator
    // validates it (validateExplicitRepoWorkRequest) and throws loudly
    // on anything malformed. A non-record, or a record without string
    // repo/task, is dropped here, so a malformed button payload can
    // never smuggle a repo into the turn.
    repoWork: isRecord(body.repoWork)
      && typeof body.repoWork.repo === 'string'
      && typeof body.repoWork.task === 'string'
      ? {
        repo: body.repoWork.repo,
        task: body.repoWork.task,
        ...(typeof body.repoWork.issueNumber === 'number' ? { issueNumber: body.repoWork.issueNumber } : {}),
      }
      : undefined,
    liveTabs,
    activeLiveTabId: typeof body.activeLiveTabId === 'string' ? body.activeLiveTabId : undefined,
  };
}

function toAsyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

function resolvePort(): number {
  // A01-L10: validate 1..65535 — an out-of-range value used to die
  // at listen() with a RangeError instead of falling back cleanly.
  const portFlagIdx = process.argv.findIndex((arg) => arg === '--port' || arg === '-p');
  if (portFlagIdx !== -1 && process.argv[portFlagIdx + 1]) {
    const parsed = validPort(process.argv[portFlagIdx + 1]);
    if (parsed !== null) return parsed;
    console.error(`[startup] Ignoring invalid --port value "${process.argv[portFlagIdx + 1]}" (must be 1-65535).`);
  }
  const eqFlag = process.argv.find((arg) => arg.startsWith('--port='));
  if (eqFlag) {
    const parsed = validPort(eqFlag.split('=')[1]);
    if (parsed !== null) return parsed;
    console.error(`[startup] Ignoring invalid --port value "${eqFlag.split('=')[1]}" (must be 1-65535).`);
  }
  const envPort = validPort(process.env.PORT);
  if (envPort !== null) return envPort;
  if ((process.env.PORT ?? '').trim() !== '') {
    console.error(`[startup] Ignoring invalid PORT env value "${process.env.PORT}" (must be 1-65535); using 3000.`);
  }
  return 3000;
}

// R-MED-6: cap for buffered fetch bodies in the generic tool endpoints
// (~1 MB) — an unbounded response.text() could OOM the 512 MB Render
// instance. Callers report `truncated: true` when the cap bites.
const FETCH_BODY_LIMIT = 1024 * 1024;

// S22-H1: stream a fetch body with a hard BYTE cap instead of
// response.text(). response.text() buffers the entire body before any
// slice is applied, so a multi-hundred-MB response from an allowlisted
// host was held as a string (+ the JSON serialisation copy) against a
// 512 MB instance. The reader is cancelled the moment the cap bites,
// so the rest of the body is never downloaded or buffered. The cap is
// in bytes now, not UTF-16 code units (the old `string.length` slice).
async function readCappedFetchBody(response: globalThis.Response): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: '', truncated: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > FETCH_BODY_LIMIT) {
        // Keep only the bytes up to the cap, then stop the download.
        chunks.push(value.subarray(0, value.byteLength - (total - FETCH_BODY_LIMIT)));
        truncated = true;
        break;
      }
      chunks.push(value);
    }
  } finally {
    // Cancel the stream so the server stops downloading the rest of the
    // body (and releases the connection) instead of draining it.
    await reader.cancel().catch(() => {});
  }
  return { text: Buffer.concat(chunks).toString('utf-8'), truncated };
}

// S22-H2: bulk key verification bounds — one request may carry thousands
// of keys inside the 2 MB body limit, and each is a sequential live
// provider call (quota burn) with no deadline (requestTimeout = 0), so
// a bulk paste could run for tens of minutes after the client left.
// At most this many NEW keys are verified per request; keys already in
// the pool skip verification and do not count.
const MAX_KEY_VERIFY_BATCH = 50;

// ---- Phase 4A: verify-on-save -------------------------------------------
// A key whose value has never been seen is verified against its provider
// before it is persisted; a bad key is rejected with a plain-words reason
// and never reaches the pool. Provider error text is NEVER forwarded —
// testApiKey returns raw provider messages on failure, and those can
// contain key material, account ids or internal detail. A verify throw
// (network down, provider unreachable) is a rejection too, not a crash:
// one bad key never fails the whole sync. The `verify` parameter exists
// so the proof harness can stub verification (no network, fake keys);
// the routes always call these helpers with the default (testApiKey).
export type VerifyKeyFn = (
  provider: string,
  apiKey: string,
  model?: string,
  baseUrl?: string,
) => Promise<{ success: boolean; latencyMs: number; message?: string }>;

export const UNVERIFIED_KEY_MESSAGE = 'Could not verify this key — check the key and try again.';

export interface RejectedSecretKey {
  // R2-P3-S26-M2: the rejected key's id — names repeat by design, so
  // the client must prune by id, never guess among same-name keys.
  id: string;
  provider: string;
  name: string;
  reason: string;
}

/** Phase 5: validate + normalize a user-supplied Gemini project label.
 * Rules: text only, trimmed, at most 40 chars, charset [A-Za-z0-9_-].
 * A blank / absent label means "no label" (the key is its own project
 * unit). The failure reason is plain words — it is shown to the user, so
 * it must never contain provider detail. */
export type NormalizeProjectIdResult =
  | { ok: true; projectId: string | undefined }
  | { ok: false; reason: string };
export function normalizeProjectId(value: unknown): NormalizeProjectIdResult {
  if (value === undefined) return { ok: true, projectId: undefined };
  if (typeof value !== 'string') return { ok: false, reason: 'Project label must be text.' };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, projectId: undefined };
  if (trimmed.length > 40) return { ok: false, reason: 'Project label is too long — use at most 40 characters.' };
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) return { ok: false, reason: 'Project label may only use letters, numbers, "-" and "_".' };
  return { ok: true, projectId: trimmed };
}

/** Split an incoming secrets sync into keys to save and keys to reject.
 * Only values NOT already in the pool (`knownValues`, built from
 * loadSecrets() — which returns env-seeded keys too, so those are known
 * and never re-verified) are verified. Empty values pass through
 * unverified, exactly as before — verification is about new keys, not
 * about re-validating what is already stored. */
export async function verifyNewSecretsKeys(
  incoming: KeyConfig[],
  knownValues: Set<string>,
  verify: VerifyKeyFn = testApiKey,
  googleSub?: string | null,
  // S22-H2: `signal` aborts the loop when the client disconnects (the
  // route wires it to the response close); the verify count is capped
  // at MAX_KEY_VERIFY_BATCH live provider calls per request — extra new
  // keys are rejected, never verified.
  opts?: { signal?: AbortSignal },
): Promise<{ accepted: KeyConfig[]; rejected: RejectedSecretKey[] }> {
  const accepted: KeyConfig[] = [];
  const rejected: RejectedSecretKey[] = [];
  let verifiedCount = 0;
  for (const k of incoming) {
    // Client left — stop burning provider quota on a dead request.
    if (opts?.signal?.aborted) return { accepted, rejected };
    // Phase 5: normalize the project label before anything else — an
    // invalid label is rejected even for a key already in the pool, and a
    // valid label is stored trimmed (blank means no label).
    const label = normalizeProjectId(k.projectId);
    if (!label.ok) {
      rejected.push({ id: k.id, provider: k.provider, name: k.name || '', reason: label.reason });
      continue;
    }
    k.projectId = label.projectId;
    const grp = normalizeKeyGroup(k.group);
    if (!grp.ok) {
      rejected.push({ id: k.id, provider: k.provider, name: k.name || '', reason: grp.reason });
      continue;
    }
    k.group = grp.group;
    const value = (k.apiKey || '').trim();
    // R2-F08: an empty value used to be ACCEPTED without verification —
    // a blank key landed in the pool. Reject it; only a value already
    // in the pool skips re-verification.
    if (!value) {
      rejected.push({ id: k.id, provider: k.provider, name: k.name || '', reason: 'Key value is empty.' });
      continue;
    }
    // Legacy user FreeLLMAPI row: preserved disabled, never live-
    // verified (the localhost router is dead on the site; probing
    // its baseUrl would burn budget / chase a dead endpoint) and
    // never counted against the verify batch. mergeSecretsSave
    // drops a posted env-freellmapi copy, so only user rows persist.
    if (k.provider === 'freellmapi') { k.isActive = false; accepted.push(k); continue; }
    if (knownValues.has(`${k.provider}\u0000${value}`) || knownValues.has(value)) { accepted.push(k); continue; }
    // S22-H2: bound the live provider calls per request — a 2 MB body
    // can carry thousands of new keys. Keys past the cap are rejected
    // with a plain-words reason instead of being verified.
    if (verifiedCount >= MAX_KEY_VERIFY_BATCH) {
      rejected.push({ id: k.id, provider: k.provider, name: k.name || '', reason: `Too many new keys in one save — at most ${String(MAX_KEY_VERIFY_BATCH)} new keys are verified per save. Save the rest in a second batch.` });
      continue;
    }
    verifiedCount++;
    const reserved = await reserveDailyUse(k.provider, value, googleSub ?? undefined).catch(() => false);
    if (!reserved) { rejected.push({ id: k.id, provider: k.provider, name: k.name || '', reason: 'Daily budget reached for this key — try again after midnight Pacific.' }); continue; }
    let ok = false;
    try {
      const result = await verify(k.provider, value, k.model, k.baseUrl);
      ok = result.success;
    } catch {
      ok = false;
    }
    if (!ok) await refundDailyUse(k.provider, value, googleSub ?? undefined).catch(() => undefined);
    // A20 (L104): a successful verify IS a real provider request — it
    // burns one request of the daily budget, so record it as a use
    // instead of leaving it uncounted (one invisible request per key
    // added or re-verified).
    if (ok) {
      await recordKeySuccess(k.provider, value, { alreadyReserved: true, preservePark: true }, googleSub ?? undefined).catch((e: unknown) => { console.error('[verify] Failed to record verify as a use:', e); });
      accepted.push(k);
    } else rejected.push({ id: k.id, provider: k.provider, name: k.name || '', reason: UNVERIFIED_KEY_MESSAGE });
  }
  return { accepted, rejected };
}

/** Verify a single router key before it is added to the dashboard pool.
 * A20 (L104): a successful verify burns one real provider request, so
 * it is recorded as a use (recordKeySuccess) — verify-on-save used to
 * consume daily budget invisibly. */
export async function verifyRouterKey(
  provider: string,
  apiKey: string,
  verify: VerifyKeyFn = testApiKey,
  googleSub?: string | null,
): Promise<boolean> {
  const reserved = await reserveDailyUse(provider, apiKey, googleSub ?? undefined).catch(() => false);
  if (!reserved) return false;
  try {
    const result = await verify(provider, apiKey);
    if (result.success) {
      await recordKeySuccess(provider, apiKey, { alreadyReserved: true, preservePark: true }, googleSub ?? undefined).catch((e: unknown) => { console.error('[verify] Failed to record verify as a use:', e); });
    } else await refundDailyUse(provider, apiKey, googleSub ?? undefined).catch(() => undefined);
    return result.success;
  } catch {
    await refundDailyUse(provider, apiKey, googleSub ?? undefined).catch(() => undefined);
    return false;
  }
}

// F9 legacy→pairing migration (2026-12-06): pairing ids whose
// already-signed-in adoption attempt has run once this process (see the
// chat route). Adoption is a one-time migration per pairing — once the
// slot holds an identity, or the legacy slot is definitively absent /
// mismatched, there is nothing to retry, and the hot chat path must not
// pay a token verification + identity reads on every turn. The pairing
// is marked before the attempt, so even a throw (transient read
// failure, stale token) is one attempt per boot — the turn still works
// via the token, and the next fresh sign-in (which does not consult
// this set) or the next server restart re-attempts. Legacy records are
// never created by current code (sign-in mints a pairing first), so a
// "no legacy identity" outcome cannot turn into a missed migration
// later in the same process.
const legacyAdoptionAttemptedPairings = new Set<string>();
/** RAM S10 (R05 U5): FIFO cap — the add-only set grew per pairing
 * presenting a bearer token, for the process lifetime. An evicted
 * pairing simply re-attempts the (token-verified, idempotent)
 * adoption on its next chat turn. */
const LEGACY_ADOPTION_ATTEMPTED_MAX_ENTRIES = 1000;

// Exported for in-process e2e proofs (paperclip-e2e-proof): importing
// server.ts still boots nothing (Phase 4A guard below), but a proof
// whose global fetch stub must apply to the server's own provider calls
// cannot spawn the server as a child process, so it boots explicitly
// via this export. A boot failure then throws here with the real error
// instead of surfacing as a health-check timeout.
export async function startServer() {
  // RAM/two-service Wave 2 S05: SERVICE_ROLE=api|worker|all (default
  // all = today's single service). Worker role boots ONLY the internal
  // surface (GET /internal/health + secret-gated verify/MCP POSTs,
  // everything else 404) and skips every API-side init below —
  // Firebase, key pools, model catalog, MCP boot, frontend dist gate,
  // voice/screencast WS — so it starts with only SERVICE_ROLE +
  // WORKER_SHARED_SECRET set and no dist/index.html. The shared secret
  // is never logged; only whether it is configured.
  installConsoleScrub();
  const serviceRole = resolveServiceRole();
  if (serviceRole === 'worker') {
    // Shared worker boot (P07): identical surface/wiring/shutdown
    // to the slim dist-server/worker.js entry. This full-bundle
    // path is the dev/rollback route; production worker runs the
    // slim entry (less parent RSS + bootstrap secret scrub).
    startWorker();
    return;
  }

  const app = express();
  // S05: in api/all role the internal tree does not exist — 404 before
  // CORS, body parsers and the SPA catch-all can answer it (the
  // catch-all would otherwise serve index.html for /internal/health).
  registerInternalRoutes(app, { role: serviceRole });
  // SEC-L7 follow-up (L2): the pair/search/exec throttles key on
  // req.ip, and behind Render req.ip is the shared proxy address
  // unless Express trusts the proxy — the 10-attempt bucket would be
  // effectively global. Render terminates TLS at a single proxy hop,
  // so trust exactly one.
  // A28-H5: trust one proxy hop ONLY on Render / explicit opt-in —
  // elsewhere a caller-set X-Forwarded-For would reset every IP
  // bucket at will (Termux/LAN/VPS/direct-to-origin).
  if (trustProxyEnabled(process.env)) app.set('trust proxy', 1);
  // A15-M6: baseline security headers on every response (headers,
  // not auth gating — SEC-H1 owner decision untouched). No CSP yet:
  // Sandpack/inline boot script need a careful policy first.
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    // Pass3 C01-L6: HSTS whenever the request arrived over https,
    // not only when NODE_ENV happens to say production.
    if (process.env.NODE_ENV === 'production' || requestIsHttps(req)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });
  const httpServer = http.createServer(app);
  // ERR-H1 (full-code audit, Phase 2): Node 22 defaults requestTimeout
  // to 300 s, but a build turn legitimately runs 300–600 s (TURN_MAX_MS
  // is 10 min, each round up to 120 s) — the SSE stream was cut off
  // mid-turn with no error event. Disable the request timeout (the
  // turn's own budget + round aborts are the bound) and set
  // headersTimeout explicitly above the 60 s keep-alive window so a
  // slow header send cannot trip it either.
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 65_000;
  // A01-M6/A28-M4: bound total sockets; the body-phase deadline
  // middleware below bounds slow-body trickle per connection.
  httpServer.maxConnections = validPort(process.env.MAX_CONNECTIONS) ?? 256;
  // Pass3 C28-M5: per-IP concurrent connection cap — one IP could
  // pin all 256 sockets (slow bodies, upgrades) and lock everyone
  // out. 64 per /64 leaves room for NAT households under the global
  // cap. Pass3 C01-M8: shuttingDown refuses new /api work below.
  let shuttingDown = false;
  const connectionsByIp = new Map<string, number>();
  httpServer.on('connection', (socket) => {
    const ipKey = throttleIpKey(socket.remoteAddress || 'unknown');
    const count = (connectionsByIp.get(ipKey) ?? 0) + 1;
    if (count > 64) {
      try { socket.destroy(); } catch { /* gone */ }
      return;
    }
    connectionsByIp.set(ipKey, count);
    socket.once('close', () => {
      const n = (connectionsByIp.get(ipKey) ?? 1) - 1;
      if (n <= 0) connectionsByIp.delete(ipKey);
      else connectionsByIp.set(ipKey, n);
    });
  });
  const PORT = resolvePort();

  await fs.mkdir(path.join(process.cwd(), 'projects'), { recursive: true }).catch(() => {});
  await fs.mkdir(path.join(process.cwd(), 'public', 'generated'), { recursive: true }).catch(() => {});

  // CORS (CRITICAL bug fix): the old `app.use(cors())` allowed ANY website
  // to call /api/* from the user's browser. Now only this site's own origin
  // (same host as the request, the Render external URL, or localhost dev
  // origins) gets cross-origin access. Direct requests still go through
  // the server-auth middleware below.
  // A28-L1: every 429 carries Retry-After (default 60s when the
  // refusing bucket did not compute a precise value).
  app.use((_req, res, next) => {
    const originalStatus = res.status.bind(res);
    res.status = (code: number) => {
      if (code === 429 && !res.getHeader('Retry-After')) res.setHeader('Retry-After', '60');
      return originalStatus(code);
    };
    next();
  });
  const allowedCorsOrigins = [
    (process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, ''),
    'http://localhost:3000',
    'http://localhost:5173',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:5173',
  ].filter(Boolean);
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      const host = req.headers.host || '';
      const allowed = allowedCorsOrigins.includes(origin)
        || (isExtensionOrigin(origin) && isExtensionBridgePath(req.originalUrl || ''))
        || origin === `https://${host}`
        || origin === `http://${host}`;
      if (allowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Expose-Headers', 'X-Free-Lane, X-Free-Model, X-Free-Train-On-Prompts, X-Free-Caution-Lane, Retry-After, X-Request-Id');
      }
      if (req.method === 'OPTIONS') {
        if (allowed) {
          res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-nexus-pairing');
          res.setHeader('Access-Control-Max-Age', '86400');
        }
        return res.status(allowed ? 204 : 403).end();
      }
    }
    next();
  });

  // A01-M6/A28-M4: body-phase deadline. requestTimeout stays 0 for
  // long SSE responses, but a request body must finish arriving
  // within 60 s or the socket is dropped (slowloris bound).
  app.use((req, res, next) => {
    // Pass3 C01-M2: GET/HEAD with a body trickled forever
    // (requestTimeout = 0) — the deadline follows the body headers,
    // not the method.
    const hasBody = req.headers['content-length'] !== undefined
      || req.headers['transfer-encoding'] !== undefined;
    if (!hasBody) { next(); return; }
    // Pass2 B28-H2: large-body routes get 30 s, not 60 s.
    const deadlinePath = normalizeRoutePath(req.originalUrl || '');
    const deadlineMs = deadlinePath === '/api/tools/file-write'
      || deadlinePath.endsWith('/restore-files') || deadlinePath === '/api/voice/transcribe'
      ? 30_000 : 60_000;
    const timer = setTimeout(() => {
      if (!res.headersSent) res.status(408).json({ error: 'Request body took too long to arrive.' });
      req.destroy();
    }, deadlineMs);
    timer.unref();
    req.once('end', () => clearTimeout(timer));
    req.once('close', () => clearTimeout(timer));
    next();
  });
  // A01-L7: Origin/Sec-Fetch-Site check on state-changing /api
  // routes (defence in depth beside SameSite=Lax; an opaque-origin
  // sandboxed preview cannot mutate the API with the owner's cookie).
  app.use('/api', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') { next(); return; }
    if (isCrossSiteMutation(req.headers, req.headers.host || '', allowedCorsOrigins, req.originalUrl || '')) {
      res.status(403).json({ success: false, error: 'Cross-site request refused.' });
      return;
    }
    next();
  });

  // Pass2 B28-H2: revocation + apiGuard run BEFORE body parsing —
  // a refused request must not first allocate a parsed 2-10 MB body.
  // (Route registrations stay after the parsers, so handlers still
  // see parsed bodies.)
  app.use('/api', toAsyncHandler(async (req, res, next) => {
    // Pass2 B28-H1: normalised path (case/trailing-slash variants
    // route to the same handlers and get the same verdict).
    const url = normalizeRoutePath(req.originalUrl || '');
    // R2-P3-S07-M1: POST /api/google/signin is exempt from the
    // revocation refusal — its handler mints a fresh pairing for a
    // revoked presentation (R2-P2-S07-M2), but the middleware used
    // to 403 the known-revoked browser before that recovery ran.
    const isGoogleSignin = req.method === 'POST' && url === '/api/google/signin';
    if (url === '/api/auth' || url.startsWith('/api/auth/') || url === '/api/health' || isGoogleSignin) {
      next();
      return;
    }
    // R2-P2-S07-M1: concurrent, not sequential — a hung Firestore
    // must not stack both registries' hydrate bounds on one request.
    // Pass3 C01-M8: no new /api work once shutdown begins (health
    // exempt above) — existing connections kept accepting turns
    // while the flush phases starved.
    if (shuttingDown) {
      res.status(503).json({ success: false, error: 'Server is restarting — please retry in a moment.' });
      return;
    }
    await Promise.all([ensurePairingRegistryReady(), ensureSessionOwnersReady()]);
    if (isPairingRevoked(resolvePairingId(req))) {
      res.status(403).json({ success: false, error: 'This browser pairing was revoked by the owner. Pair again to continue.' });
      return;
    }
    // Pass3 C01-L3: ordinary use refreshes lastSeenAt (throttled,
    // in-memory; persistence rides the next registry save).
    touchPairingLastSeen(resolvePairingId(req));
    next();
  }));

  const pairThrottle = new SlidingWindowBuckets();
  const PAIR_THROTTLE_MAX = 10;
  const PAIR_THROTTLE_WINDOW_MS = 10 * 60 * 1000;
  function pairAttemptCheck(req: Request): { allowed: boolean; retryAfterSeconds: number } {
    return pairThrottle.check([`ip:${throttleIpKey(req.ip)}`], PAIR_THROTTLE_MAX, PAIR_THROTTLE_WINDOW_MS);
  }
  // Pass2 B28-M1/M3: the IP half is a FIXED max*3 (presenting any
  // 32-hex id used to multiply it 6x), the pairing bucket exists
  // only for REGISTERED pairings, IPv6 aggregates to /64, and the
  // owner skips the IP half (their pairing bucket still bounds
  // them) so a NAT flood cannot lock the owner out.
  function dualThrottleKeys(
    max: number,
    req: Request,
    opts?: { pairKeyOverride?: string; ipBucketSuffix?: string },
  ): { keys: string[]; maxima: number[] } {
    const pairingId = resolvePairingId(req);
    const ipKey = `ip:${throttleIpKey(req.ip)}${opts?.ipBucketSuffix ?? ''}`;
    const pairKey = opts?.pairKeyOverride
      ?? (pairingId && isPairingRegistered(pairingId) ? `pair:${pairingId}` : null);
    if (!pairKey) return { keys: [ipKey], maxima: [max * 3] };
    if (isOwnerRequest(req) && !opts?.pairKeyOverride) {
      return { keys: [pairKey], maxima: [max] };
    }
    return { keys: [pairKey, ipKey], maxima: [max, max * 3] };
  }
  function dualThrottleCheck(
    buckets: SlidingWindowBuckets,
    max: number,
    windowMs: number,
    req: Request,
    cost: number = 1,
    opts?: { pairKeyOverride?: string; ipBucketSuffix?: string },
  ): { allowed: boolean; retryAfterSeconds: number } {
    const { keys, maxima } = dualThrottleKeys(max, req, opts);
    return buckets.check(keys, maxima, windowMs, Date.now(), cost);
  }
  // A28-H1/H3/H4/M5/M8 + A01-M2/M3: one coarse guard for the route
  // families that had NO bucket (file mutation, live browser, chat
  // starts, auth mints, owner-heavy, general API). Checked before
  // identity/pool reads and before any claim/mint in the handlers.
  // Pass3 C28-L3: low-max families get smaller entry caps.
  const apiGuardBuckets = {
    chat: new SlidingWindowBuckets(2000),
    liveStart: new SlidingWindowBuckets(2000),
    live: new SlidingWindowBuckets(2000),
    writeFiles: new SlidingWindowBuckets(2000),
    fileRead: new SlidingWindowBuckets(2000),
    writeMeta: new SlidingWindowBuckets(2000),
    authSignin: new SlidingWindowBuckets(2000),
    authPair: new SlidingWindowBuckets(2000),
    heavy: new SlidingWindowBuckets(2000),
    generalGet: new SlidingWindowBuckets(2000),
    generalPost: new SlidingWindowBuckets(2000),
    health: new SlidingWindowBuckets(2000),
    ready: new SlidingWindowBuckets(2000),
  };
  const API_GUARD_MAX: Record<string, number> = {
    health: 120, ready: 30, chat: 20, liveStart: 10, live: 240,
    writeFiles: 60, fileRead: 300, writeMeta: 60, authSignin: 30,
    authPair: 30, heavy: 60, generalGet: 1200, generalPost: 300,
  };
  // Pass2 B28-M2: global per-family ceilings (owner bypasses — the
  // reserve) so distributed IPs cannot multiply a family without
  // bound. Generous vs single-IP maxima; they bind only floods.
  const apiGuardGlobalBuckets = new SlidingWindowBuckets(64);
  const API_GUARD_GLOBAL_MAX: Record<string, number> = {
    chat: 240, liveStart: 120, live: 2400, writeFiles: 600, fileRead: 1500, writeMeta: 600,
    authSignin: 300, authPair: 300, heavy: 600, generalGet: 6000,
    generalPost: 1500, health: 600, ready: 300,
  };
  function apiGuardLimit(req: Request): { buckets: SlidingWindowBuckets; max: number; family: string } {
    // Pass2 B28-H1 + Pass3 C28-M8: classify on the NORMALISED path
    // via the pure apiGuardFamily table (route-table tested).
    const url = normalizeRoutePath(req.originalUrl || req.url || '');
    const family = apiGuardFamily(url, req.method);
    return {
      buckets: apiGuardBuckets[family as keyof typeof apiGuardBuckets] ?? apiGuardBuckets.generalPost,
      max: API_GUARD_MAX[family] ?? 300,
      family,
    };
  }
  app.use('/api', (req, res, next) => {
    const { buckets, max, family } = apiGuardLimit(req);
    const { keys, maxima } = dualThrottleKeys(max, req);
    // Pass3 C01-M1/C28-H3: peek BOTH the global ceiling and the
    // per-IP/pairing buckets, commit both only when both allow —
    // one IP at its own cap used to burn the global budget on
    // refused requests and lock the family for every visitor.
    const verdict = isOwnerRequest(req)
      ? buckets.check(keys, maxima, 60_000)
      : checkTwoBucketSets(
        apiGuardGlobalBuckets, [`global:${family}`], API_GUARD_GLOBAL_MAX[family] ?? 1500,
        buckets, keys, maxima,
        60_000,
      );
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({ success: false, error: 'Too many requests — please wait a minute and try again.', retryAfterSeconds: verdict.retryAfterSeconds });
      return;
    }
    next();
  });
  // R2P3-S22-L1/L2/L3: buckets for route families defined across the
  // whole file (downloads and file lists register before the later
  // exec/heavy buckets exist), so they live here next to
  // dualThrottleCheck. All dual pairing+ip, fixed 1-minute windows.
  // L1: github status/connection + deploy status each live-verify the
  // caller's token (getAuthenticated) per hit — one shared 20/min
  // bucket, checked before any token resolution.
  const githubStatusThrottle = new SlidingWindowBuckets();
  function githubStatusThrottleCheck(req: Request): { allowed: boolean; retryAfterSeconds: number } {
    return dualThrottleCheck(githubStatusThrottle, 20, 60_000, req);
  }
  // L2: both project ZIP downloads stream a full archive per hit —
  // the same 5/min heavy shape as backup, one shared bucket.
  const downloadThrottle = new SlidingWindowBuckets();
  function downloadThrottleCheck(req: Request): { allowed: boolean; retryAfterSeconds: number } {
    return dualThrottleCheck(downloadThrottle, 5, 60_000, req);
  }
  // L3: both file-tree list routes walk a directory tree per hit —
  // one shared 20/min bucket (the walks also carry entry budgets).
  const fileListThrottle = new SlidingWindowBuckets();
  function fileListThrottleCheck(req: Request): { allowed: boolean; retryAfterSeconds: number } {
    return dualThrottleCheck(fileListThrottle, 20, 60_000, req);
  }
  const cancelThrottle = new SlidingWindowBuckets();
  // R2 MEMORY F5: the file-write route is the ONE route that
  // legitimately takes a large JSON body (a whole file's content on a
  // hand edit — up to a few MB). It gets its own 10 MB parser,
  // registered before the global one; body-parser skips the second
  // parse once req._body is set.
  app.post('/api/tools/file-write', largeBodyGuard, express.json({ limit: '10mb' }));
  // Pass2 B22-M5: restore-files advertises a 4 MB cap — give it a
  // parser that can actually carry it (the 2 MB global rejected
  // legitimate restores first).
  app.post('/api/projects/:id/restore-files', largeBodyGuard, express.json({ limit: '5mb' }));
  // App build-verify bridge: project files as base64 (route caps
  // decoded bytes at 6 MiB; base64 + JSON overhead needs ~9 MB).
  app.post('/api/verify/build', largeBodyGuard, express.json({ limit: '10mb' }));
  // Free completions: the validator's byte caps (messages 1.8 MB +
  // tools 512 KB + bounded overhead) exceed the 2 MB global parser,
  // which rejected validator-legal bodies before the route ran.
  // Scoped parser at the validator's own ceiling, wrapped in a
  // parse-phase concurrency bound (freeChatRoute.ts): the apiGuard
  // chat bucket bounds rate, not concurrent slow 3 MiB bodies
  // buffering pre-auth. Not largeBodyGuard — its slot is held to
  // response finish, so a long SSE stream would hold it for
  // minutes; the parse slot releases when parsing settles.
  app.post(
    '/api/free/chat/completions',
    createFreeChatBodyParser(
      express.json({ limit: FREE_CHAT_MAX_BODY_BYTES }),
      { isOwner: (req) => isOwnerRequest(req) },
    ),
  );
  // R2 MEMORY F5: the old global limit was 50 MB — one oversized
  // body allocated a 50 MB string plus a parsed object graph (~2–3×
  // the JSON size) transiently, ~100–150 MB against ~174 MB of
  // headroom. 2 MB covers every other legitimate payload found:
  // chat imageBase64 (the client downscales attachments to ≤1024 px
  // JPEG 0.85, typically 100–400 KB, worst case ~1 MB), live-tab
  // upload base64 (500 KB cap), cookie import text (200 KB cap).
  // Pass3 C28-M5: parser-before-guard off /api — /v1/* and unknown
  // paths reached the JSON parser with no throttle at all. Coarse
  // per-IP brake on body-carrying non-/api requests before parsing
  // (router auth still runs in its handler; this only bounds rate).
  const nonApiBodyThrottle = new SlidingWindowBuckets(2000);
  app.use((req, res, next) => {
    const url = normalizeRoutePath(req.originalUrl || req.url || '');
    const hasBody = req.headers['content-length'] !== undefined
      || req.headers['transfer-encoding'] !== undefined;
    if (!hasBody || url.startsWith('/api/') || url === '/api') { next(); return; }
    const verdict = nonApiBodyThrottle.check([`ip:${throttleIpKey(req.ip)}`], 1200, 60_000);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({ error: 'Too many requests — please wait a minute and try again.' });
      return;
    }
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  mountScanRelay(app, {
    ownerOf: (req) => {
      const id = resolvePairingId(req);
      return id && isPairingRegistered(id) && !isPairingRevoked(id) ? id : null;
    },
    publicOrigin: (req) => `${requestIsHttps(req) ? 'https' : 'http'}://${req.headers.host}`,
  });
  // Pass2 B28-L4: 5xx/error log lines are rate-limited with a
  // suppressed-count summary (a flood used to bury the log).
  const api5xxLog = makeLogLimiter((line: string) => console.error(line));
  // Pass3 C01-L5: gzipped-JSON cache (content-hash keyed, bounded)
  // + async gzip for large bodies — gzipSync of a multi-MB JSON on
  // the event loop stalled every other request.
  const jsonGzipCache = new Map<string, Buffer>();
  let jsonGzipCacheBytes = 0;
  let jsonGzipInFlight = 0;
  const appendVary = (res: Response, value: string): void => {
    const existing = res.getHeader('Vary');
    const parts = (Array.isArray(existing) ? existing.join(',') : String(existing ?? ''))
      .split(',').map((v) => v.trim()).filter(Boolean);
    if (!parts.some((v) => v.toLowerCase() === value.toLowerCase())) parts.push(value);
    res.setHeader('Vary', parts.join(', '));
  };
  // Pass1 A23-L1: every 429 carries Retry-After (+ retryAfterSeconds
  // in JSON bodies) so clients never guess backoff per endpoint.
  app.use((req, res, next) => {
    // Pass1 A23-M5: correlation id on every response; 5xx logged once
    // at the boundary (scrubbed) so a user report ties to a log line.
    const requestId = Math.random().toString(36).slice(2, 10);
    res.setHeader('X-Request-Id', requestId);
    const origJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      // B14-M2: gzip large JSON responses (project-files captures,
      // session lists) — previously only static text assets were
      // compressed. Small bodies and non-gzip clients untouched.
      if (req.method === 'GET' && res.statusCode !== 429 && acceptsGzip(req.headers['accept-encoding']) && !res.headersSent && !res.getHeader('Content-Encoding')) {
        try {
          const text = JSON.stringify(body) ?? 'null';
          if (text.length > 8192) {
            const sendGz = (gz: Buffer): void => {
              if (res.headersSent || res.writableEnded) return;
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Content-Encoding', 'gzip');
              appendVary(res, 'Accept-Encoding'); // Pass3 C01-L5: append, never overwrite Origin
              res.setHeader('Content-Length', String(gz.length));
              // Pass3 C28-L5: shared log limiter (was direct console.error).
              if (res.statusCode >= 500) api5xxLog(`[api-5xx] ${req.method} ${req.path} ${String(res.statusCode)} req=${requestId}`);
              res.end(gz);
            };
            const cacheKey = crypto.createHash('sha256').update(text).digest('hex');
            const cachedGz = jsonGzipCache.get(cacheKey);
            if (cachedGz) { sendGz(cachedGz); return res; }
            const storeGz = (gz: Buffer): void => {
              while (jsonGzipCacheBytes + gz.length > 8 * 1024 * 1024 && jsonGzipCache.size > 0) {
                const oldest = jsonGzipCache.keys().next().value as string;
                jsonGzipCacheBytes -= jsonGzipCache.get(oldest)?.length ?? 0;
                jsonGzipCache.delete(oldest);
              }
              if (gz.length <= 8 * 1024 * 1024) {
                jsonGzipCache.set(cacheKey, gz);
                jsonGzipCacheBytes += gz.length;
              }
            };
            // C14-L1: async gzip off the event loop (bounded in-flight).
            if (jsonGzipInFlight < 4) {
              jsonGzipInFlight += 1;
              void gzipPromise(text).then((gz) => {
                jsonGzipInFlight -= 1;
                if (res.headersSent || res.writableEnded) return;
                storeGz(gz);
                sendGz(gz);
              }).catch(() => {
                jsonGzipInFlight -= 1;
                if (!res.headersSent && !res.writableEnded) origJson(body);
              });
              return res;
            }
            // gzip busy: plain JSON below rather than queueing.
          }
        } catch { /* fall through to plain json */ }
      }
      if (res.statusCode >= 500) {
        const errText = isRecord(body) && typeof body.error === 'string' ? body.error : '';
        api5xxLog(`[api-5xx] ${req.method} ${req.path} ${String(res.statusCode)} req=${requestId} ${scrubKeyMaterial(errText).slice(0, 300)}`);
      }
      if (res.statusCode === 429 && !res.getHeader('Retry-After')) {
        res.setHeader('Retry-After', '60');
        if (isRecord(body) && body.retryAfterSeconds === undefined) {
          return origJson({ ...body, retryAfterSeconds: 60 });
        }
      }
      return origJson(body);
    }) as typeof res.json;
    next();
  });


  // SERVER LOCK REMOVED (2026-12-05, user order "হ্যাঁ, তালা খুলে দাও"):
  // /api/* is now public — no per-install token, no lock screen. The
  // pair endpoints (/api/auth/pair etc.) stay in place but nothing
  // requires them for access. Per-pairing ownership checks and the
  // revocation middleware below are independent and stay in force.

  // S18-M4 (R1): a pairing revoked by the owner is refused on every
  // /api route. /api/auth/* is exempt (a revoked browser must still be
  // able to re-pair and get a fresh id), as is /api/health. Legacy
  // browsers carry no pairing id and are unaffected. The WS upgrades
  // (voice live, screencast) check revocation the same way (R2 L-4)
  // and revoking closes the pairing's open voice/screencast sessions
  // (server.ts revoke handler). Residual (R3 S01 C-1, measured R4 S01
  // F6 — CARRIED, not closed): a revoked browser that drops its
  // pairing cookie is indistinguishable from a genuine legacy browser,
  // so it keeps reading/writing the owner's legacy-owned data
  // (chats/memory/projects/jobs) — it is NOT the owner (owner gates
  // need a recorded owner pairing), and it cannot reach any session
  // recorded under its revoked id, but revocation must NOT be presented
  // to the owner as a full lockout. A clean close needs "no pairing
  // cookie means no data access", which would lock out the Bearer-only
  // app until it presents a pairing id (R4 S01 F8 now gives it the
  // x-nexus-pairing header path — the app client still has to adopt
  // it) and force every legacy browser to re-pair once; until the app
  // adopts the header, that close risks locking the owner out, so it
  // stays open with this warning instead of a half-close.
  // S07-H1: lazily hydrate the pairing + session-owner registries
  // before ANY /api route reads them (the sync isPairingRevoked /
  // ensureSessionAccess / isOwnerRequest gates below serve from the
  // cache). Boot hydrates with a 15 s race; without this, a slow boot
  // hydrate transiently serves an empty registry — a revoked pairing
  // slips past this gate and a first-use claim can hand a stranger's
  // session to the legacy owner. A no-op once hydrated (or with no
  // cloud mirror), the same lazy-retry shape as the cookie routes.
  // Pair / unpair the browser (SERVER LOCK REMOVED 2026-12-05, user
  // order: the token check below can no longer succeed — the server
  // never initialises a token — so POST /api/auth/pair stays callable
  // but cannot mint a pairing anymore. The endpoints stay in place;
  // nothing invokes them for locking.)
  // SEC-L7 (full-code audit, Phase 2): pairing attempts were
  // unthrottled — each success mints a pairing id and writes to
  // data/pairings.json, so an unbounded caller could grow the registry
  // without limit (the 256-bit token itself is not brute-forceable).
  // Small per-IP brake: 10 attempts per 10-minute window; legitimate
  // pairing is one attempt. Same lazy-prune + bounded-map shape as the
  // search throttle below. The key is req.ip, which is the real client
  // IP only because the app trusts one proxy hop (app.set('trust
  // proxy', 1) in startServer — Render is a single hop); without it
  // the bucket would be keyed on Render's shared proxy address, i.e.
  // global.
  // RAM S10 (R05 U11): hard cap for every throttle map below. The
  // lazy prune only dropped EXPIRED entries past 1,000, so distinct
  // IPs/pairings inside one window grew a map without limit. Past
  // the cap the oldest buckets are evicted (their budget resets —
  // the bounded-RAM trade), never the bucket being checked.
  // A28-L2/L5/M1: sliding-window buckets (no 2x boundary burst, LRU
  // refresh on hit, bounded map) and the IP half gets a multiple of
  // the pairing max so CGNAT/campus-NAT neighbours do not spend each
  // other's budget; pairing rotation still cannot reset the IP half.
  app.post('/api/auth/pair', toAsyncHandler(async (req, res) => {
    const pairVerdict = pairAttemptCheck(req);
    if (!pairVerdict.allowed) {
      res.setHeader('Retry-After', String(pairVerdict.retryAfterSeconds));
      return res.status(429).json({ success: false, error: 'Too many pairing attempts — please wait a few minutes and try again.', retryAfterSeconds: pairVerdict.retryAfterSeconds });
    }
    const token = strVal(bodyRecord(req).token).trim();
    const code = strVal(bodyRecord(req).code).trim();
    const viaCodeScope = (code !== '' ? redeemPairingCodeScoped(code) : null) || (/^\d{6}$/.test(token) ? redeemPairingCodeScoped(token) : null);
    const viaCode = viaCodeScope !== null;
    if (!viaCode && (!token || !checkServerAuthToken(token))) {
      return res.status(401).json({ success: false, error: 'Wrong pairing code or token.', code: SERVER_AUTH_REQUIRED_CODE });
    }
    if (!viaCode) setServerAuthCookie(res, req);
    // S07-H1: hydrate before any registry read — registerPairing is
    // first-pair-wins, so pairing against a still-empty registry after
    // a slow boot hydrate would hand owner powers to a stranger.
    const registryKnown = await ensurePairingRegistryReady();
    // S18-M4 (R1): a revoked pairing id must never be revived by
    // re-pairing — mint a fresh id. R2-P2-S07-M2: forceNew, not
    // clear-then-set (setPairingIdCookie re-read the revoked id off
    // the request and re-issued it). R2-P3-S06-M1: an unknown
    // registry (hydrate timeout) may hide a revocation of the
    // presented id — mint fresh rather than re-registering it live;
    // registerPairing withholds the owner claim while unknown.
    const presentedId = resolvePairingId(req);
    const presentedRevoked = isPairingRevoked(presentedId) || (!registryKnown && presentedId !== null);
    // Multi-user (Feature B): mint (or keep, on re-pair) this browser's
    // pairing id — it selects the browser's own GitHub token slot.
    const pairingId = setPairingIdCookie(req, res, { forceNew: presentedRevoked });
    // S18-M4 (R1): record the pairing server-side so the owner can list
    // and revoke it (best-effort — pairing must never fail on registry IO).
    try { registerPairing(pairingId, { claimOwnerIfNone: false }); if (viaCodeScope === 'owner' && !isExtensionOrigin(req.headers.origin)) adoptOwnerPairing(pairingId); } catch { /* registry write failed — pairing still succeeds */ }
    // S07-H1: wait for the cloud write to land (bounded 10 s inside
    // flush) so a redeploy right after pairing cannot lose the record.
    await flushPairingRegistryToCloud();
    // R4 S01 F8: return the id as well as setting the cookie — a
    // Bearer-only client (no cookie jar) stores it and presents it in
    // the x-nexus-pairing header on later calls, so it can hold owner
    // powers (first-pair-wins / adopt) like a paired browser.
    // R4 S05 H1: the client must also know whether THIS pairing claimed
    // owner access — the first registration claims it, a later one does
    // not, and the old bare { success: true } let the "Pair this browser"
    // button promise owner powers a second browser never got. isOwner is
    // read after registration, so it reflects the first-pair-wins rule.
    res.json({ success: true, pairingId, extensionToken: 'ext_' + pairingId, isOwner: isOwnerPairing(pairingId) });
  }));
  // R4 S05 H1: this browser's own pairing id + owner state, so the UI
  // can tell whether it is an owner and tag itself in the pairings list.
  // Reveals only the caller's own id (already in its cookie) — never
  // another pairing's. No auth gate: an unpaired caller simply gets
  // pairingId null / isOwner false.
  app.get('/api/auth/me', toAsyncHandler(async (req, res) => {
    // R2-P2-S07-L2: /api/auth/* is exempt from the middleware hydrate,
    // so ensure here — otherwise a slow boot hydrate tells the owner
    // UI isOwner:false until some other /api call hydrates.
    await ensurePairingRegistryReady();
    const pairingId = resolvePairingId(req);
    res.json({
      pairingId,
      isOwner: pairingId !== null && isOwnerPairing(pairingId),
      // Pass1 A08-14: own-pairing registration state, so the voice
      // client can fail fast instead of guessing from dead fields.
      registered: pairingId !== null && listPairings().some((entry) => entry.id === pairingId),
      revoked: isPairingRevoked(pairingId),
    });
  }));
  // Local / Termux session bootstrap: only active when neither server-lock
  // nor Google sign-in is configured. Mints the same-origin nexus_pair_id
  // cookie required by WS routes (/api/voice/live) and claims owner on first
  // local visit when no owner pairing exists yet.
  app.post('/api/auth/local-session', toAsyncHandler(async (req, res) => {
    // R2-P2-S06-H2: never on a deployed host, whatever the Google
    // configuration state — a missing/malformed service account on
    // a public deployment used to reopen this unauthenticated
    // bootstrap, whose first caller claimed isOwner on an ownerless
    // registry. The genuinely-local (Termux/dev) flow is unaffected.
    // A01-M4: loopback socket only, no forwarded headers — a LAN/
    // tunnel/port-forwarded dev instance must not let the first
    // remote caller claim owner.
    const forwarded = req.headers['x-forwarded-for'] !== undefined || req.headers['x-forwarded-proto'] !== undefined;
    if (forwarded || !isLoopbackAddress(req.socket.remoteAddress)
      || isDeployedEnvironment() || getServerAuthToken() !== null || isGoogleSignInConfigured()) {
      return res.status(403).json({
        success: false,
        error: 'Local session bootstrap is disabled when server auth or Google sign-in is configured.',
      });
    }
    // S07-H1: hydrate before any registry read — the owner-claim below
    // is first-pair-wins on an empty registry after a slow boot hydrate.
    // R2-P3-S06-M1: on an unknown registry (hydrate timeout) a
    // presented id may be revoked in the unseen cloud record — mint
    // fresh instead of re-registering it live; registerPairing
    // withholds the owner claim while the registry is unknown.
    const registryKnown = await ensurePairingRegistryReady();
    const presentedId = resolvePairingId(req);
    const pairingId = setPairingIdCookie(req, res, { forceNew: isPairingRevoked(presentedId) || (!registryKnown && presentedId !== null) });
    try {
      // R2-P1-S07-L1: register unconditionally — registration is not an
      // owner grant (registerPairing only claims isOwner when no owner
      // exists yet), and the old no-owner-exists guard left every
      // local-session browser after the first unregistered: invisible,
      // unrevocable, unadoptable, and never self-healing.
      registerPairing(pairingId);
    } catch { /* registry write failed — session cookie still set */ }
    // S07-H1: wait for the cloud write to land (bounded 10 s inside
    // flush) so a redeploy right after bootstrap cannot lose the record.
    await flushPairingRegistryToCloud();
    res.json({ success: true, pairingId, isOwner: isOwnerPairing(pairingId) });
  }));
  // FreeAI keyless free tier (S3): anonymous visitor pairing mint.
  // A cookie-less visitor is otherwise the `legacy` slot — the
  // owner's data pool (R03 §1.3) — so a free-tier turn must never
  // run cookie-less. This mint gives the visitor their own
  // non-owner pairing (isolated sessions/projects/quota) under the
  // existing pair-attempt throttle (10/10 min/IP, R04 §8).
  // claimOwnerIfNone is ALWAYS false here: a visitor mint can never
  // claim owner powers, even on an ownerless registry — the owner
  // claim paths (verified-admin Google sign-in, genuinely-local
  // bootstrap) are untouched. An already-paired browser keeps its
  // id (owner browsers included; nothing is re-registered).
  async function mintVisitorPairing(req: Request, res: Response): Promise<{ pairingId: string } | { throttled: true }> {
    const presentedId = resolvePairingId(req);
    const registryKnown = await ensurePairingRegistryReady();
    // A01-M5: an unknown registry may hide a revocation of the
    // presented id — never keep/re-register it in the hydrate
    // window; mint fresh instead (mirror Google sign-in).
    if (registryKnown && presentedId && !isPairingRevoked(presentedId)
      && listPairings().some((entry) => entry.id === presentedId)) {
      return { pairingId: presentedId };
    }
    // A28-H4: throttle BEFORE the expensive real-pairing probe
    // (registry scan + identity read) for unknown ids, so rotating
    // invented ids cannot amplify Firestore/Auth reads.
    if (!pairAttemptCheck(req).allowed) return { throttled: true };
    if (registryKnown && presentedId && !isPairingRevoked(presentedId)) {
      let realPairing = listSessionOwnerKeys().includes(presentedId);
      if (!realPairing) {
        try { realPairing = (await getGoogleIdentity(presentedId)) !== null; } catch { /* unreadable slot — fall through to the mint */ }
      }
      if (realPairing) {
        try {
          registerPairing(presentedId, { claimOwnerIfNone: false });
          await flushPairingRegistryToCloud();
        } catch { /* registry write failed — the kept cookie still owns its chats */ }
        return { pairingId: presentedId };
      }
    }
    const pairingId = setPairingIdCookie(req, res, { forceNew: presentedId !== null });
    try {
      registerPairing(pairingId, { claimOwnerIfNone: false });
      await flushPairingRegistryToCloud();
    } catch { /* registry write failed — cookie still isolates the visitor */ }
    return { pairingId };
  }
  // Chat-ownership uid recovery (2026-12-14 live bug: the signed-in
  // owner got "This chat belongs to another browser." on his own
  // chat after his pairing changed). Pairing ownership stays the
  // first gate; when it refuses, a server-verified uid may still
  // prove the chat is the caller's own (uid-bound session, recorded
  // owner's identity slot holding the same uid, or verified admin +
  // legacy owner pool — canAdoptSessionForUid) and the session is
  // adopted to the caller's pairing. A genuinely foreign chat has
  // none of those proofs and stays refused, with a Bengali message
  // and a new-chat path instead of the bare English refusal.
  const CHAT_FOREIGN_BROWSER_MESSAGE_BN = 'এই চ্যাটটি অন্য ব্রাউজার বা অন্য Google অ্যাকাউন্টের বলে মনে হচ্ছে — যে অ্যাকাউন্ট দিয়ে চ্যাটটি তৈরি হয়েছিল সেই অ্যাকাউন্টে সাইন ইন করে খুলুন, অথবা নতুন চ্যাট শুরু করুন।';
  function refuseForeignChat(res: Response, extra?: Record<string, unknown>): void {
    res.status(403).json({
      error: CHAT_FOREIGN_BROWSER_MESSAGE_BN,
      code: 'CHAT_FOREIGN_BROWSER',
      messageBn: CHAT_FOREIGN_BROWSER_MESSAGE_BN,
      ...(extra ?? {}),
    });
  }
  async function resolveVerifiedCallerIdentity(
    req: { headers: { authorization?: string | string[] } },
    pairingId: string | null,
  ): Promise<{ uid: string | null; isAdmin: boolean }> {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      try {
        const profile = await verifyFirebaseIdToken(authHeader.slice('Bearer '.length).trim());
        return { uid: profile.uid, isAdmin: roleForEmail(profile.email, profile.email_verified) === 'admin' };
      } catch {
        // Pass2 B01-L8: a presented-but-invalid Bearer must not fall
        // back to the pairing slot's (possibly admin) identity.
        return { uid: null, isAdmin: false };
      }
    }
    if (pairingId) {
      try {
        const identity = await getGoogleIdentity(pairingId);
        if (identity) return { uid: identity.uid, isAdmin: identity.role === 'admin' };
      } catch { /* unreadable slot — no proof, recovery refuses */ }
    }
    return { uid: null, isAdmin: false };
  }
  /** Pass3 C01-M5: uid in the recorded owner's identity slot. */
  async function slotUidForSession(sessionId: string): Promise<string | null> {
    try {
      const recordedOwner = getSessionOwner(sessionId);
      if (recordedOwner !== null && isOwnerKey(recordedOwner)) {
        return (await readLegacyIdentity())?.uid ?? null;
      }
      if (recordedOwner !== null) {
        return (await getGoogleIdentity(recordedOwner))?.uid ?? null;
      }
    } catch { /* unreadable slot */ }
    return null;
  }
  async function ensureChatSessionAccess(
    req: Request,
    res: Response,
    sessionId: string,
    pairingId: string | null,
    knownIdentity?: { uid: string | null; isAdmin: boolean },
    opts?: { claim?: boolean },
  ): Promise<{ ok: true; pairingId: string | null } | { ok: false }> {
    // A01-L7: read routes pass claim:false — a GET must not squat
    // an unclaimed session id; only writes/turns claim.
    if (opts?.claim === false && getSessionOwner(sessionId) === null) return { ok: false };
    if (ensureSessionAccess(sessionId, ownerKeyForPairing(pairingId))) {
      // Bind the verified uid while the pairing still matches, so a
      // later pairing change recovers by uid alone.
      if (knownIdentity?.uid) {
        bindSessionUid(sessionId, ownerKeyForPairing(pairingId), knownIdentity.uid, {
          isAdmin: knownIdentity.isAdmin,
          slotUid: await slotUidForSession(sessionId),
        });
      }
      return { ok: true, pairingId };
    }
    const identity = knownIdentity?.uid
      ? knownIdentity
      : await resolveVerifiedCallerIdentity(req, pairingId);
    if (!identity.uid) return { ok: false };
    const recordedOwner = getSessionOwner(sessionId);
    let ownerSlotUid: string | null = null;
    try {
      if (recordedOwner !== null && isOwnerKey(recordedOwner)) {
        ownerSlotUid = (await readLegacyIdentity())?.uid ?? null;
      } else if (recordedOwner !== null) {
        ownerSlotUid = (await getGoogleIdentity(recordedOwner))?.uid ?? null;
      }
    } catch { /* unreadable owner slot — other proofs may still hold */ }
    const proof = { callerUid: identity.uid, isAdmin: identity.isAdmin, ownerSlotUid };
    if (!canAdoptSessionForUid({
      recordedOwner,
      recordedUid: getSessionOwnerUid(sessionId),
      ...proof,
    })) return { ok: false };
    let targetPairingId = pairingId;
    if (!targetPairingId && recordedOwner !== null && !isOwnerKey(recordedOwner)) {
      // Cookie-less caller recovering a pairing-owned chat: mint a
      // pairing for this browser instead of adopting the chat into
      // the legacy owner pool (where owner pairings could read it).
      targetPairingId = setPairingIdCookie(req, res);
      try {
        registerPairing(targetPairingId, { claimOwnerIfNone: identity.isAdmin });
        await flushPairingRegistryToCloud();
      } catch { /* registry write failed — adoption below still binds the chat */ }
    }
    if (!adoptSessionForUid(sessionId, ownerKeyForPairing(targetPairingId), proof)) {
      return { ok: false };
    }
    return { ok: true, pairingId: targetPairingId };
  }
  app.post('/api/auth/visitor-session', toAsyncHandler(async (req, res) => {
    if (!freeTierEnabled()) {
      return res.status(403).json({ success: false, error: FREE_TIER_MESSAGES.FREE_TIER_DISABLED.bn, code: 'FREE_TIER_DISABLED' });
    }
    await ensurePairingRegistryReady();
    const minted = await mintVisitorPairing(req, res);
    if ('throttled' in minted) {
      res.setHeader('Retry-After', '120');
      return res.status(429).json({ success: false, error: 'অল্প সময়ে অনেকবার চেষ্টা হয়েছে — ২ মিনিট পর পেজটি রিফ্রেশ করে আবার চেষ্টা করুন।', code: 'FREE_TIER_PAIRING_REQUIRED', messageBn: 'অল্প সময়ে অনেকবার চেষ্টা হয়েছে — ২ মিনিট পর পেজটি রিফ্রেশ করে আবার চেষ্টা করুন।', retryAfterSeconds: 120 });
    }
    res.json({ success: true, pairingId: minted.pairingId, isOwner: isOwnerPairing(minted.pairingId) });
  }));
  // FreeAI keyless free tier (integration): is this caller a
  // would-be free-tier user (tier enabled + keyless + non-owner +
  // non-admin, all decided server-side)? Used to gate surfaces
  // the free tier must not use — background jobs, voice
  // transcribe/speak, live-call — so caps cannot be bypassed
  // through a side door (R04 §5). Owner/admin/own-key callers and
  // the no-lane deployment are never gated (old behaviour).
  // Eligibility-unknown (identity/pool read failure) is NOT
  // gated: the normal path surfaces that failure honestly.
  // Pass1 A08-01/A07-C1: own-key verdict for own-key-only surfaces
  // (voice, live browser). Env/shared keys and the legacy pool are
  // NOT the caller's own keys (hasOwnRouterKey) — counting them let
  // keyless/cookie-less callers spend the owner's keys and browse
  // signed in as the owner. 'unknown' = identity/pool read failure:
  // voice/live fail closed on it, free-tier job gating does not.
  async function ownKeyGateVerdict(
    req: { headers: { cookie?: string | string[]; authorization?: string | string[] } },
    // Pass2 B08-M5: surfaces that spend a specific provider gate on
    // THAT provider's own key (live/TTS = Gemini, transcribe = Groq).
    providers?: readonly RouterProvider[],
  ): Promise<'allow' | 'deny' | 'unknown'> {
    const ownerRequest = isOwnerRequest(req);
    const pairingId = resolvePairingId(req);
    let uid: string | null = null;
    let isAdmin = false;
    let bearerInvalid = false;
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      try {
        const profile = await verifyFirebaseIdToken(authHeader.slice('Bearer '.length).trim());
        uid = profile.uid;
        isAdmin = roleForEmail(profile.email, profile.email_verified) === 'admin';
      } catch {
        // Pass2 B01-L8: invalid Bearer — no slot fallback (fail closed
        // for everyone else). The recorded OWNER pairing is an
        // independent credential, though: a stale/expired token in
        // the owner's own browser must not lock the owner out of
        // jobs/live/voice (the chat path already bypasses the owner
        // here). Owner continues with uid=null, isAdmin=false — no
        // slot identity is ever attributed to the invalid Bearer.
        if (!ownerRequest) return 'unknown';
        bearerInvalid = true;
      }
    }
    if (!uid && !bearerInvalid && pairingId) {
      try {
        const identity = await getGoogleIdentity(pairingId);
        if (identity) {
          uid = identity.uid;
          isAdmin = identity.role === 'admin';
        }
      } catch {
        // Same owner rule: the slot identity is not needed to allow
        // the recorded owner pairing (env keys are visible to it);
        // everyone else fails closed on an unreadable identity.
        if (!ownerRequest) return 'unknown';
      }
    }
    if (ownerRequest || isAdmin) {
      // Pass3 C08-M5: the owner/admin bypass only holds when a usable
      // key of THAT provider is actually visible to the caller (env
      // keys are owner-pairing-only in the descriptors) — otherwise
      // the surface failed deep with 'no Gemini key' after the UI
      // had promised the call. No provider named = old bypass.
      if (!providers || providers.length === 0) return 'allow';
      try {
        for (const provider of providers) {
          if (provider !== 'gemini' && provider !== 'groq') continue;
          const visible = await listProviderKeyDescriptors(provider, ownerKeyForPairing(pairingId), { googleSub: uid });
          if (visible.length > 0) return 'allow';
        }
        return 'deny';
      } catch {
        return 'unknown';
      }
    }
    try {
      const hasOwnKeys = await hasOwnRouterKey(ownerKeyForPairing(pairingId), uid, providers);
      return hasOwnKeys ? 'allow' : 'deny';
    } catch (err: unknown) {
      console.warn('[free-tier-gate] key-pool read failed, failing closed:', scrubKeyMaterial(errMsg(err)).slice(0, 200));
      return 'unknown';
    }
  }
  async function freeTierOnlyCaller(req: { headers: { cookie?: string | string[]; authorization?: string | string[] } }): Promise<boolean> {
    if (!freeTierEnabled()) return false;
    const verdict = await ownKeyGateVerdict(req);
    // Pass1 A23-M7: eligibility-unknown FAILS CLOSED for jobs too —
    // a store outage must not open own-key surfaces to keyless
    // callers silently (owner/admin already returned 'allow').
    return verdict !== 'allow';
  }
  // Voice gate for attachVoiceLive: own-key-only regardless of the
  // free tier, fail closed (throw) on eligibility-unknown.
  async function voiceCallerGated(req: { headers: { cookie?: string | string[]; authorization?: string | string[] } }): Promise<boolean> {
    const verdict = await ownKeyGateVerdict(req, ['gemini']);
    if (verdict === 'unknown') throw new Error('voice gate eligibility unknown');
    return verdict === 'deny';
  }
  const FREE_TIER_JOBS_MESSAGE_BN = 'ফ্রি সার্ভিসে ব্যাকগ্রাউন্ড জব চলবে না — চ্যাটে সরাসরি কাজ করুন, অথবা Keys ট্যাবে নিজের API key (Gemini/Groq/OpenRouter যেকোনো একটি) যোগ করুন।';
  const FREE_TIER_VOICE_MESSAGE_BN = 'ফ্রি সার্ভিসে ভয়েস চলবে না — লিখে মেসেজ পাঠান। ভয়েসের জন্য Keys ট্যাবে নিজের Gemini API key (কথা বলা/লাইভ কল) আর Groq API key (কথা শুনে লেখা) লাগবে — অন্য key দিলে ভয়েস চলবে না।';
  // Public, secret-free free-tier status for the UI banner (S4
  // contract): availability verdict + this visitor's remaining
  // free messages today. No token, no identity, no global counts.
  // freeTierAvailable is false when no lane is configured, the kill
  // switch is off, the upstream breaker is open, or today's
  // global budget is spent — the banner never promises a closed
  // tier. Never mints a pairing (a status poll must not create
  // identities); a cookie-less caller gets the global verdict.
  // Audit F4: light dual pairing+IP throttle (30/min) — the status
  // route does identity work (token verify + identity read) per hit.
  const freeTierStatusThrottle = new SlidingWindowBuckets();
  // OpenAI-compatible free-lane completions for the app
  // (POST /api/free/chat/completions + GET /api/free/models):
  // registered pairing header OR Firebase Bearer, owner allowed
  // (clean lanes only), chat/coding lane walk with native tools +
  // SSE passthrough (freeChatRoute.ts).
  registerFreeChatRoute(app, {
    resolvePairingId,
    isPairingRegistered,
    isPairingRevoked,
    isOwnerPairing,
    ensurePairingRegistryReady,
    verifyFirebaseIdToken,
    roleForEmail,
    // Slot-admin parity (ownKeyGateVerdict): with no Bearer, the
    // pairing slot's stored identity decides admin privilege.
    resolvePairingIdentity: async (pairingId) => {
      const identity = await getGoogleIdentity(pairingId);
      return identity ? { uid: identity.uid, isAdmin: identity.role === 'admin' } : null;
    },
    freeTierEnabled,
    ensureFreeTierCapsReady,
    admitFreeTurn,
    releaseFreeSlot,
    touchFreeSlot,
    noteOwnerTurnStart: noteFreeTierOwnerTurnStart,
    noteOwnerTurnEnd: noteFreeTierOwnerTurnEnd,
    recordUsageTokens: recordFreeTurnUsage,
  });
  app.get('/api/free-tier/status', toAsyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // Audit F4: enabled check BEFORE any identity work — a disabled
    // tier answers the closed verdict with no token verification and
    // no identity read at all.
    if (!freeTierEnabled()) {
      const status = freeTierVisitorStatus({ pairingId: null, ip: null, uid: null });
      return res.json({
        freeTierAvailable: false,
        freeTierBusy: false,
        dailyLimit: status.dailyLimit,
        remainingToday: status.remainingToday,
        resetsAt: status.resetsAt,
        // Owner pairing (cookie check only, no identity work) still
        // sees the full lane list so a killed tier is diagnosable.
        freeTierLanes: isOwnerRequest(req) ? freeProviderLaneStatus() : [],
      });
    }
    const throttle = dualThrottleCheck(freeTierStatusThrottle, 30, 60_000, req);
    if (!throttle.allowed) {
      res.setHeader('Retry-After', String(throttle.retryAfterSeconds));
      return res.status(429).json({ success: false, error: 'Too many status checks — please wait a minute and try again.' });
    }
    const pairingId = resolvePairingId(req);
    let uid: string | null = null;
    let isAdmin = false;
    const authHeader = req.headers.authorization;
    let bearerInvalid = false;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      try {
        const profile = await verifyFirebaseIdToken(authHeader.slice('Bearer '.length).trim());
        uid = profile.uid;
        isAdmin = roleForEmail(profile.email, profile.email_verified) === 'admin';
      } catch { bearerInvalid = true; /* Pass2 B01-L8: no slot fallback */ }
    }
    if (!uid && !bearerInvalid && pairingId) {
      try {
        const identity = await getGoogleIdentity(pairingId);
        uid = identity?.uid ?? null;
        isAdmin = identity?.role === 'admin';
      } catch { /* status stays pairing/IP-scoped */ }
    }
    // Full lane list is owner/admin-only: recorded owner pairing
    // (registry hydrated first) or a verified/slot admin identity.
    // An invalid Bearer never falls back to the slot (B01-L8); the
    // owner pairing alone remains an independent credential.
    await ensurePairingRegistryReady().catch(() => false);
    const privileged = isOwnerRequest(req) || isAdmin;
    if (freeTierEnabled()) await ensureFreeTierCapsReady();
    const status = freeTierVisitorStatus({ pairingId, ip: req.ip ?? null, uid });
    res.json({
      freeTierAvailable: status.available,
      freeTierChatAvailable: status.chatAvailable,
      freeTierCodingAvailable: status.codingAvailable,
      freeTierBusy: status.busy,
      dailyLimit: status.dailyLimit,
      remainingToday: status.remainingToday,
      resetsAt: status.resetsAt,
      // B11-L4: visitors get train-on-prompts labels only (UI
      // disclosure). Owner/admin get all 24 lanes (id, configured/
      // available, train/caution, kind, chat-only, parked, model
      // count) — still no env names, keys or upstream model ids.
      freeTierLanes: privileged
        ? freeProviderLaneStatus()
        : freeProviderLaneStatus()
          .filter((lane) => lane.configured && lane.trainOnPrompts)
          .map((lane) => ({ label: lane.label, trainOnPrompts: true })),
    });
  }));
  // Owner/admin per-provider live diagnose: one tiny server-side
  // probe per configured free lane (env keys never leave the
  // server; the response carries categories/latency/model only —
  // no key values, env names or upstream bodies/URLs). Privileged
  // = recorded owner pairing OR a verified admin Bearer; unlike
  // the status route there is NO pairing-slot identity fallback,
  // and an invalid Bearer never grants anything. Rate-limited
  // (the 5-minute result cache in diagnoseFreeLanes is the quota
  // guard; force bypasses cache + breaker parks, never pacing).
  const freeLaneDiagnoseThrottle = new SlidingWindowBuckets();
  app.post('/api/free/lanes/diagnose', toAsyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const throttle = dualThrottleCheck(freeLaneDiagnoseThrottle, 6, 60_000, req);
    if (!throttle.allowed) {
      res.setHeader('Retry-After', String(throttle.retryAfterSeconds));
      return res.status(429).json({ success: false, error: 'Too many provider tests — please wait a minute and try again.' });
    }
    await ensurePairingRegistryReady().catch(() => false);
    let privileged = isOwnerRequest(req);
    if (!privileged) {
      const authHeader = req.headers.authorization;
      if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        try {
          const profile = await verifyFirebaseIdToken(authHeader.slice('Bearer '.length).trim());
          privileged = roleForEmail(profile.email, profile.email_verified) === 'admin';
        } catch { privileged = false; }
      }
    }
    if (!privileged) {
      return res.status(403).json({ success: false, error: 'Provider testing belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
    }
    const report = await diagnoseFreeLanes({ force: bodyRecord(req).force === true });
    return res.json({ success: true, ...report });
  }));
  // WhatsApp linked-device pairing (app contract: WhatsAppPairing.kt
  // + WhatsAppTools.kt). Every /api/whatsapp/… call must carry BOTH
  // a verified Firebase Bearer and the site pairing id bound to
  // that same account (or owner pairing + admin Bearer) — pairing
  // state is per-account, never anonymous or cross-account. No
  // linked-device transport ships yet (see whatsappPairing.ts), so
  // status is an honest not_connected/available:false and start /
  // chats / messages / send answer 501, which the app renders as
  // "server pairing is not set up yet" — never a fake code or a
  // fake connected state.
  const whatsAppStatusThrottle = new SlidingWindowBuckets();
  const whatsAppMutateThrottle = new SlidingWindowBuckets();
  async function whatsAppGuard(req: Request, res: Response): Promise<string | null> {
    res.setHeader('Cache-Control', 'no-store');
    await ensurePairingRegistryReady().catch(() => false);
    const pairingId = resolvePairingId(req);
    let bearerUid: string | null = null;
    let isAdmin = false;
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      try {
        const profile = await verifyFirebaseIdToken(authHeader.slice('Bearer '.length).trim());
        bearerUid = profile.uid;
        isAdmin = roleForEmail(profile.email, profile.email_verified) === 'admin';
      } catch { bearerUid = null; }
    }
    let pairingUid: string | null = null;
    if (pairingId) {
      try {
        pairingUid = (await getGoogleIdentity(pairingId))?.uid ?? null;
      } catch { pairingUid = null; }
    }
    const decision = authorizeWhatsAppRequest({
      bearerUid,
      pairingId,
      pairingUid,
      isOwnerPairing: pairingId !== null && isOwnerPairing(pairingId),
      isAdmin,
    });
    if (!decision.allowed) {
      res.status(decision.httpStatus).json({ success: false, error: decision.error });
      return null;
    }
    return decision.uid;
  }
  app.get('/api/whatsapp/pairing/status', toAsyncHandler(async (req, res) => {
    // The app polls every 5 s for up to ~3 min while pairing.
    const throttle = dualThrottleCheck(whatsAppStatusThrottle, 60, 60_000, req);
    if (!throttle.allowed) {
      res.setHeader('Retry-After', String(throttle.retryAfterSeconds));
      return res.status(429).json({ success: false, error: 'Too many status checks — please wait a minute and try again.' });
    }
    const uid = await whatsAppGuard(req, res);
    if (!uid) return;
    return res.json(await whatsAppPairingStatus(uid));
  }));
  app.post('/api/whatsapp/pairing/start', toAsyncHandler(async (req, res) => {
    const throttle = dualThrottleCheck(whatsAppMutateThrottle, 6, 60_000, req);
    if (!throttle.allowed) {
      res.setHeader('Retry-After', String(throttle.retryAfterSeconds));
      return res.status(429).json({ success: false, error: 'Too many pairing attempts — please wait a minute and try again.' });
    }
    const uid = await whatsAppGuard(req, res);
    if (!uid) return;
    const result = await startWhatsAppPairing(uid, bodyRecord(req).phone);
    if (!result.ok) {
      return res.status(result.httpStatus).json({ success: false, error: result.error, code: result.code, ...(result.blocker ? { blocker: result.blocker } : {}) });
    }
    return res.json(result.status);
  }));
  app.post('/api/whatsapp/pairing/disconnect', toAsyncHandler(async (req, res) => {
    const throttle = dualThrottleCheck(whatsAppMutateThrottle, 6, 60_000, req);
    if (!throttle.allowed) {
      res.setHeader('Retry-After', String(throttle.retryAfterSeconds));
      return res.status(429).json({ success: false, error: 'Too many pairing attempts — please wait a minute and try again.' });
    }
    const uid = await whatsAppGuard(req, res);
    if (!uid) return;
    return res.json(await disconnectWhatsApp(uid));
  }));
  // Tool surface (whatsapp_list_chats / read / send): same guard,
  // honest 501 until a transport exists — the app tools already
  // map 501 to "not set up on the server yet".
  const whatsAppToolUnavailable = toAsyncHandler(async (req: Request, res: Response) => {
    const uid = await whatsAppGuard(req, res);
    if (!uid) return;
    const status = await whatsAppPairingStatus(uid);
    if (!status.available) {
      return res.status(501).json({ success: false, state: 'not_connected', connected: false, error: WHATSAPP_UNAVAILABLE_MESSAGE, code: WHATSAPP_PAIRING_UNAVAILABLE_CODE, blocker: WHATSAPP_BLOCKER_NO_ALWAYS_ON_HOST });
    }
    if (!status.connected) {
      return res.status(409).json({ success: false, state: status.state, connected: false, error: 'WhatsApp is not connected — pair it first from menu → Connectors.' });
    }
    // A transport is connected but tool execution is not wired
    // yet; say so instead of returning an empty fake success.
    return res.status(501).json({ success: false, state: 'connected', connected: true, error: 'WhatsApp is paired, but chat tools are not wired on the server yet.', code: WHATSAPP_PAIRING_UNAVAILABLE_CODE });
  });
  app.get('/api/whatsapp/chats', whatsAppToolUnavailable);
  app.get('/api/whatsapp/messages', whatsAppToolUnavailable);
  app.post('/api/whatsapp/send', whatsAppToolUnavailable);
  app.post('/api/auth/unpair', toAsyncHandler(async (req, res) => {
    // S18-M4 (R1): unpair deletes the pairing's registry record — the id
    // no longer selects its slots if the cookie is ever replayed. (Its
    // chats/projects stay owned by the id; re-pairing mints a fresh one.)
    // S07-H1: hydrate first so the removal targets the hydrated state,
    // then flush so the deletion reaches the cloud (bounded 10 s).
    // R2-P2-S07-L1/M3: hydrate the cookie-store claims too, so the
    // claim release below reads the durable record, not a stale file.
    await Promise.all([ensurePairingRegistryReady(), ensureCookieStoreClaimsReady()]);
    const pairingId = resolvePairingId(req);
    try { removePairing(pairingId || ''); } catch { /* registry write failed — unpair still succeeds */ }
    // R2-P3-S07-M2: cancel the pairing's work FIRST, before any
    // flush/delete awaits — the cancels used to land after up to
    // ~20 s of flushes, during which a turn could finish and the
    // pump could even START a queued job (a deleted record reads
    // not-revoked). R2-P2-S07-M3 cleanup set unchanged: detached/
    // live turns, queued/working jobs, voice/screencast sessions,
    // cookie-store claims. Removal above already cleared any owner
    // flag, so cancelTurnsForOwner matches this pairing exactly and
    // cannot touch legacy turns. Best-effort: unpair already succeeded.
    if (pairingId) {
      const unpairedOwner = ownerKeyForPairing(pairingId);
      try {
        // Guard: if the removal above failed and this pairing is
        // still recorded as owner, ownerMatches would also match
        // legacy turns — never cancel those on an unpair.
        if (!isOwnerPairing(pairingId)) cancelTurnsForOwner(unpairedOwner);
      } catch { /* unpair already recorded */ }
      try {
        const { working } = await cancelJobsForPairing(pairingId);
        for (const jobId of working) cancelJobTurn(jobId);
      } catch { /* unpair already recorded */ }
      closeVoiceLiveSessionsForOwner(unpairedOwner).catch(() => undefined);
      try { closeLiveScreencastsForOwner(unpairedOwner); } catch { /* unpair already recorded */ }
      // Pass3 C07-M2: SSE streams + keep-alive entries die with the pairing.
      try { closeLiveSseStreamsForOwner(unpairedOwner); } catch { /* unpair already recorded */ }
      try { unregisterLiveTabsForOwner(unpairedOwner); } catch { /* unpair already recorded */ }
      for (const store of ['google', 'site'] as const) {
        if (getCookieStoreOwner(store) === unpairedOwner) releaseCookieStoreOwner(store);
      }
    }
    await flushPairingRegistryToCloud();
    if (pairingId) await flushCookieStoreClaimsToCloud();
    // R2-P1-S06-L9: mirror revoke — best-effort delete the pairing's
    // stored GitHub token and Google identity, so orphaned credentials
    // do not accumulate under an id nobody holds anymore (the cookie
    // is cleared below, so re-pairing mints a fresh id and can never
    // reclaim them). Failures are logged, not reported: unpair itself
    // already succeeded.
    if (pairingId) {
      const tokenDeleted = await deleteStoredGitHubToken(pairingId).catch(() => false);
      if (!tokenDeleted) console.warn(`[pairings] Unpaired pairing (id withheld): its stored GitHub token could not be deleted (Firestore delete failed — the local file copy was kept).`);
      await closeGitHubMcpRuntimeForPairing(pairingId);
      const identityDisconnected = await disconnectFirebaseIdentity(pairingId).catch(() => ({ success: false }));
      if (!identityDisconnected.success) console.warn(`[pairings] Unpaired pairing (id withheld): its stored Google identity could not be deleted (the cloud store was unreachable — the sign-in is still stored).`);
    }
    clearServerAuthCookie(res, req);
    clearPairingIdCookie(res, req);
    res.json({ success: true });
  }));
  // S18-M4 (R1): pairing registry for the owner — a second pairing
  // must never learn or revoke other pairings' ids. R3 S01 C-1/M-6:
  // owner-only means a recorded owner pairing, not "no pairing
  // cookie": a cookie-less caller is never the owner, and the owner's
  // own second browser (paired after Feature B) passes once it is an
  // owner pairing (first-pair-wins, or adopted below).
  app.post('/api/auth/pair-code', toAsyncHandler(async (req, res) => {
    await ensurePairingRegistryReady();
    if (!isOwnerRequest(req)) return res.status(403).json({ error: 'Owner only.', code: OWNER_PAIRING_REQUIRED_CODE });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, ...createPairingCode(Date.now(), bodyRecord(req).scope === 'extension' ? 'extension' : 'owner') });
  }));
  app.get('/api/auth/pairings', toAsyncHandler(async (req, res) => {
    // S07-H1: hydrate before the owner gate + list read — an
    // unhydrated registry 403s the real owner and lists nothing.
    await ensurePairingRegistryReady();
    if (!isOwnerRequest(req)) {
      return res.status(403).json({ error: 'Pairing management belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
    }
    res.json({ pairings: listPairings() });
  }));
  app.post('/api/auth/pairings/:id/revoke', toAsyncHandler(async (req, res) => {
    // S07-H1: hydrate before the owner gate + revoke — revoking
    // against a still-empty registry 404s a real pairing, and the
    // flush below makes the revocation durable in the cloud.
    // R2-P2-S07-L1: hydrate the cookie-store claims too — the claim
    // release below used to read a possibly unhydrated cache, no-op,
    // and let the later hydrate adopt a ghost claim for the revoked id.
    await Promise.all([ensurePairingRegistryReady(), ensureCookieStoreClaimsReady()]);
    if (!isOwnerRequest(req)) {
      return res.status(403).json({ error: 'Pairing management belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
    }
    const id = strVal(req.params.id);
    if (!id) return res.status(400).json({ error: 'pairing id is required' });
    if (!revokePairing(id)) return res.status(404).json({ error: 'Pairing not found or already revoked.' });
    const revokedOwner = ownerKeyForPairing(id);
    // R2-P3-S07-M2: stop the pairing's work FIRST — detached/live
    // turns, queued/running jobs, voice and screencast sessions —
    // before the flushes and credential deletes below (up to ~20 s
    // of awaits during which the work kept running and could
    // finish). R2-P1-S07-H1/R2 L-4 cleanup set unchanged.
    try {
      cancelTurnsForOwner(revokedOwner);
    } catch { /* revocation already recorded */ }
    try {
      const { working } = await cancelJobsForPairing(id);
      for (const jobId of working) cancelJobTurn(jobId);
    } catch { /* revocation already recorded */ }
    closeVoiceLiveSessionsForOwner(revokedOwner).catch(() => undefined);
    try { closeLiveScreencastsForOwner(revokedOwner); } catch { /* revocation already recorded */ }
    try { closeLiveSseStreamsForOwner(revokedOwner); } catch { /* revocation already recorded */ }
    try { unregisterLiveTabsForOwner(revokedOwner); } catch { /* revocation already recorded */ }
    await flushPairingRegistryToCloud();
    // R1 L9: revoking must also delete the pairing's stored GitHub
    // token — otherwise the encrypted token sits in Firestore under a
    // dead id indefinitely — and release any cookie-store claims it
    // holds, so the next importer can own those stores again.
    // Best-effort: the revocation is already recorded; a failed token
    // delete is logged, not reported as a revoke failure.
    const tokenDeleted = await deleteStoredGitHubToken(id).catch(() => false);
    if (!tokenDeleted) console.warn(`[pairings] Revoked pairing (id withheld): its stored GitHub token could not be deleted (Firestore delete failed — the local file copy was kept).`);
    await closeGitHubMcpRuntimeForPairing(id);
    // R2-P1-S06-M4: revoking must also delete the pairing's stored
    // Google identity — otherwise a revoked browser's already-queued
    // / detached work keeps resolving the revoked pairing's uid and
    // spending that account's key pool. Best-effort, like the token
    // delete above: the revocation is already recorded. (The
    // runtime isPairingRevoked enforcement in the jobs pump /
    // runJobTurn / detached turns / boot resume belongs to slice 07,
    // not here.)
    const identityDisconnected = await disconnectFirebaseIdentity(id).catch(() => ({ success: false }));
    if (!identityDisconnected.success) console.warn(`[pairings] Revoked pairing (id withheld): its stored Google identity could not be deleted (the cloud store was unreachable — the sign-in is still stored).`);
    for (const store of ['google', 'site'] as const) {
      if (getCookieStoreOwner(store) === revokedOwner) releaseCookieStoreOwner(store);
    }
    // R2-P2-S07-L1: flush the release — a redeploy right after revoke
    // used to restore the claim from the cloud document.
    await flushCookieStoreClaimsToCloud();
    res.json({ success: true });
  }));
  // R3 S01 M-6: adopt a pairing into the owner set — the owner's own
  // second browser/phone pairs (getting its own id) and the owner
  // promotes it from an already-owner browser, so Verify/Lint/Install
  // and the other owner-only routes stop 403ing it. Owner-only.
  app.post('/api/auth/pairings/:id/adopt-owner', toAsyncHandler(async (req, res) => {
    // S07-H1: hydrate before the owner gate + adopt — adopting against
    // a still-empty registry 404s a real pairing; flush afterwards.
    await ensurePairingRegistryReady();
    if (!isOwnerRequest(req)) {
      return res.status(403).json({ error: 'Pairing management belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
    }
    const id = strVal(req.params.id);
    if (!id) return res.status(400).json({ error: 'pairing id is required' });
    if (!adoptOwnerPairing(id)) return res.status(404).json({ error: 'Pairing not found or already revoked.' });
    await flushPairingRegistryToCloud();
    res.json({ success: true, pairings: listPairings() });
  }));

  // MERGE: the embedded FreeLLMAPI-compatible router on this same service
  // (POST /v1/chat/completions, GET /v1/models, GET /v1/router/status).
  // Protected by the internal router key (env ROUTER_API_KEY or boot-generated).
  mountRouter(app);

  // Render / Cloud health check — D7: 'ok' ONLY when the built frontend
  // exists; otherwise 'degraded' (the API may still work, but the SPA
  // cannot load). Never blocks on network fetches. Still HTTP 200 so the
  // Render health check does not flap on a missing dist.
  // A01-L3/A28-M9: non-owners get status only; dist check cached.
  let healthDistCache: { ok: boolean; atMs: number } | null = null;
  app.get('/api/health', toAsyncHandler(async (req, res) => {
    if (!healthDistCache || Date.now() - healthDistCache.atMs > 30_000) {
      let distOk = false;
      try {
        await fs.access(path.join(process.cwd(), 'dist', 'index.html'));
        distOk = true;
      } catch { /* dist missing — degraded */ }
      healthDistCache = { ok: distOk, atMs: Date.now() };
    }
    const status = healthDistCache.ok ? 'ok' : 'degraded';
    if (!isOwnerRequest(req)) return res.json({ status, timestamp: Date.now() });
    return res.json({
      status,
      uptime: Math.round(process.uptime()),
      port: PORT,
      env: process.env.NODE_ENV || 'development',
      keyPoolStoreConfigured: Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_APPLICATION_CREDENTIALS),
      // A15-M8: liveness stays 200 (Render must not flap), but the
      // body now surfaces role + whether a worker is configured so
      // a functionally degraded instance is visible, not just 'ok'.
      role: serviceRole,
      workerConfigured: Boolean(process.env.WORKER_URL),
      freeTierEnabled: freeTierEnabled() && isFreeTierConfigured(),
      timestamp: Date.now(),
    });
  }));

  // MCP server status (owner-only): per-server lifecycle + last error.
  app.get('/api/mcp/status', toAsyncHandler(async (req, res) => {
    if (!isOwnerRequest(req)) return res.status(403).json({ success: false, error: 'Owner only.' });
    const identity = await getGoogleIdentity(resolvePairingId(req)).catch(() => null);
    // A06-L3: report worker mode; snapshot only an admin identity's
    // uid (the authorised identity), never a different account's.
    res.json({ success: true, mode: getMcpStatusMode(), servers: getMcpStatusSnapshot(identity?.role === 'admin' ? identity.uid : null) });
  }));

  app.get('/api/ready', toAsyncHandler(async (req, res) => {
    const catalog = catalogStatus();
    let dataWritable = false;
    try {
      await fs.access(path.join(process.cwd(), 'data'), fs.constants.W_OK);
      dataWritable = true;
    } catch { /* not writable */ }
    const ready = catalog.total > 0 && dataWritable;
    if (!isOwnerRequest(req)) {
      return res.status(ready ? 200 : 503).json({ ready, timestamp: Date.now() });
    }
    return res.status(ready ? 200 : 503).json({
      ready,
      catalogTotal: catalog.total,
      catalogFetchedAt: catalog.fetchedAt,
      keyPools: await routerKeyCounts(),
      dataWritable,
      uptime: Math.round(process.uptime()),
      timestamp: Date.now(),
    });
  }));

  // A22-H1/H2/M3 + A01-H1: preview/generated isolation headers.
  // CSP sandbox (no allow-same-origin) makes preview documents an
  // opaque origin even on top-level navigation; the iframe sandbox
  // attribute matches (App.tsx/GoogleAIStudioCoderView.tsx).
  const PREVIEW_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; frame-ancestors 'self'";
  function setStaticIsolationHeaders(res: Response): void {
    res.setHeader('Content-Security-Policy', PREVIEW_CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  }
  function setProjectFileHeaders(res: Response, filePath: string): void {
    setStaticIsolationHeaders(res);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const lower = filePath.toLowerCase();
    const projectsRoot = path.resolve(process.cwd(), 'projects');
    const segment = path.relative(projectsRoot, filePath).split(path.sep).filter(Boolean)[0];
    if (lower.endsWith('.js') || lower.endsWith('.mjs')) {
      // A22-H1 + Pass2 B22-L4: SW scope confined to its own session
      // dir, never '/'; only a plain dir-name segment is trusted in
      // the header value.
      if (segment && /^[A-Za-z0-9_-]+$/.test(segment)) {
        res.setHeader('Service-Worker-Allowed', `/projects/${encodeURIComponent(segment)}/`);
      }
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    } else if (lower.endsWith('.webmanifest') || lower.endsWith('manifest.json')) {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    } else if (lower.endsWith('.json')) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
  }
  // A22-M4: static mounts get a generous dual bucket (asset bursts
  // are legitimate; unbounded re-fetch loops are not).
  const staticThrottle = new SlidingWindowBuckets(2000);
  function staticThrottleGuard(req: Request, res: Response, next: NextFunction): void {
    // Pass3 C28-H1/C22-M8/C01-L2: share-ness is VERIFIED, never
    // self-asserted. Any `?share=x` (or cookie substring) used to
    // mint a fresh share:<segment> bucket — rotating the segment
    // (incl. /random/../assets/bundle.js dot-segment tricks) gave
    // unthrottled egress, and fake-share requests drained a real
    // segment's bucket. Now: segment from the dot-normalised path,
    // share bucket only when the token verifies for that segment,
    // keyed segment+IP. Everything else is ordinary IP/pairing
    // traffic. (shareTokenSecret/shareEpochFor are function
    // declarations below; they run after boot initialised them.)
    let verdict: { allowed: boolean; retryAfterSeconds: number };
    const segment = normalizeStaticSegment(req.path || '');
    const isProjectsMount = req.baseUrl === '/projects';
    const presented = isProjectsMount && segment ? shareTokenFromRequest(req, segment) : null;
    const shareKey = presented && !isOwnerRequest(req)
      ? verifiedShareBucketKey(req.path || '', presented, throttleIpKey(req.ip), (seg, token) =>
        verifyShareToken(
          shareTokenSecret(), seg, token, Date.now(),
          getSessionOwner(seg) ?? 'legacy', shareEpochFor(seg),
        ))
      : null;
    if (shareKey) {
      verdict = staticThrottle.check([shareKey], 1200, 60_000);
    } else if (!resolvePairingId(req)) {
      verdict = dualThrottleCheck(staticThrottle, 1200, 60_000, req, 1, { ipBucketSuffix: ':anon' });
    } else {
      verdict = dualThrottleCheck(staticThrottle, 1200, 60_000, req);
    }
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).send('Too many requests');
      return;
    }
    next();
  }
  // Pass2 B28-H4 + Pass3 C28-M4: static byte budget. Two-window
  // sliding approximation (no fixed-window 2x burst), an upfront
  // reservation estimate reconciled with actual bytes (concurrent
  // requests cannot all pass under budget), expired entries pruned
  // and oldest evicted instead of clear-all at 5000 keys.
  interface ByteWindow { windowStart: number; cur: number; prev: number }
  const staticByteWindows = new Map<string, ByteWindow>();
  function byteWindowEffective(w: ByteWindow, now: number): number {
    const elapsed = now - w.windowStart;
    if (elapsed >= 120_000) return 0;
    if (elapsed >= 60_000) return w.cur * (1 - (elapsed - 60_000) / 60_000);
    return w.prev * (1 - elapsed / 60_000) + w.cur;
  }
  function byteWindowCharge(key: string, n: number, now: number): void {
    let w = staticByteWindows.get(key);
    if (!w) {
      if (staticByteWindows.size >= 5000) {
        // Evict expired first, then oldest — never clear everyone.
        for (const [k, v] of staticByteWindows) {
          if (byteWindowEffective(v, now) <= 0) staticByteWindows.delete(k);
        }
        while (staticByteWindows.size >= 5000) {
          const oldest = staticByteWindows.keys().next().value as string;
          staticByteWindows.delete(oldest);
        }
      }
      w = { windowStart: now, cur: 0, prev: 0 };
      staticByteWindows.set(key, w);
    }
    const elapsed = now - w.windowStart;
    if (elapsed >= 120_000) { w.windowStart = now; w.cur = 0; w.prev = 0; }
    else if (elapsed >= 60_000) { w.prev = w.cur; w.cur = 0; w.windowStart += 60_000; }
    w.cur = Math.max(0, w.cur + n);
    // Refresh LRU order.
    staticByteWindows.delete(key);
    staticByteWindows.set(key, w);
  }
  function staticByteBudgetGuard(req: Request, res: Response, next: NextFunction): void {
    if (isOwnerRequest(req)) { next(); return; }
    const pairingId = resolvePairingId(req);
    const keys: Array<{ key: string; max: number }> = [
      { key: `ip:${throttleIpKey(req.ip)}`, max: 384 * 1024 * 1024 },
    ];
    if (pairingId && isPairingRegistered(pairingId)) {
      keys.push({ key: `pair:${pairingId}`, max: 128 * 1024 * 1024 });
    }
    const now = Date.now();
    // Reserve an estimate upfront: the Range length when present,
    // else 4 MB. Reconciled against actual bytes on finish.
    let estimate = 4 * 1024 * 1024;
    const range = req.headers.range;
    if (typeof range === 'string') {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Number(m[2]) : start + estimate;
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          estimate = Math.min(64 * 1024 * 1024, Math.max(1, end - start + 1));
        }
      }
    }
    for (const { key, max } of keys) {
      const w = staticByteWindows.get(key);
      if (w && byteWindowEffective(w, now) + estimate > max) {
        res.setHeader('Retry-After', '60');
        res.status(429).send('Too many bytes — please wait a minute and try again.');
        return;
      }
    }
    for (const { key } of keys) byteWindowCharge(key, estimate, now);
    let actual = 0;
    let reconciled = false;
    const reconcile = (): void => {
      if (reconciled) return;
      reconciled = true;
      const delta = actual - estimate;
      if (delta !== 0) {
        const at = Date.now();
        for (const { key } of keys) byteWindowCharge(key, delta, at);
      }
    };
    res.once('finish', reconcile);
    res.once('close', reconcile);
    const countChunk = (chunk: unknown): void => {
      actual += typeof chunk === 'string' ? Buffer.byteLength(chunk)
        : Buffer.isBuffer(chunk) ? chunk.length
        : chunk instanceof Uint8Array ? chunk.byteLength : 0;
    };
    const origWrite = res.write.bind(res) as (...args: unknown[]) => boolean;
    const origEnd = res.end.bind(res) as (...args: unknown[]) => Response;
    res.write = ((chunk: unknown, ...rest: unknown[]) => {
      countChunk(chunk);
      return origWrite(chunk, ...rest);
    }) as typeof res.write;
    res.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (chunk !== undefined && typeof chunk !== 'function') countChunk(chunk);
      return origEnd(chunk, ...rest);
    }) as typeof res.end;
    next();
  }
  // A22-H3: signed expiring share tokens (see POST share-token).
  let shareTokenSecretCache: string | null = null;
  function shareTokenSecret(): string {
    if (shareTokenSecretCache) return shareTokenSecretCache;
    const envSecret = (process.env.SHARE_TOKEN_SECRET || '').trim();
    if (envSecret.length >= 32) { shareTokenSecretCache = envSecret; return envSecret; }
    if (envSecret.length > 0) {
      // Pass3 C01-L7: a short env secret was silently ignored —
      // rotating it changed nothing and revoked links revived.
      console.error('[share-token] SHARE_TOKEN_SECRET is set but shorter than 32 chars — IGNORED. Set a >=32-char secret or remove it; share-link revocation durability depends on it.');
    }
    const file = path.join(process.cwd(), 'data', '.share-token-secret');
    try {
      const existing = readFileSync(file, 'utf-8').trim();
      if (existing.length >= 32) { shareTokenSecretCache = existing; return existing; }
    } catch { /* generate below */ }
    const generated = crypto.randomBytes(32).toString('hex');
    try {
      atomicWriteFileSync(file, generated + '\n', { mode: 0o600 }); // C20-M12
    } catch { /* in-memory secret still binds this boot */ }
    shareTokenSecretCache = generated;
    return generated;
  }
  function shareCookieName(segment: string): string {
    // Pass3 C22-L6: hash the segment — 64-char truncation let two
    // long segments collide on one cookie name.
    const hash = crypto.createHash('sha256').update(segment).digest('hex').slice(0, 32);
    return `nexus_share_${hash}`;
  }
  function legacyShareCookieName(segment: string): string {
    return `nexus_share_${segment.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)}`;
  }
  function shareTokenFromRequest(req: Request, segment: string): string | null {
    const query = typeof req.query.share === 'string' ? req.query.share : null;
    if (query) return query;
    const cookieHeader = Array.isArray(req.headers.cookie) ? req.headers.cookie.join('; ') : req.headers.cookie || '';
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const cookieName = part.slice(0, idx).trim();
      if (cookieName === shareCookieName(segment) || cookieName === legacyShareCookieName(segment)) {
        try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch { return null; }
      }
    }
    return null;
  }
  // Pass2 B22-M2 + Pass3 C22-M2/C01-L7: per-segment share-token
  // revocation epochs. Atomic writes (tmp+rename), reload on mtime
  // change (mirror restore / other instance), corrupt file fails
  // CLOSED (preserved for evidence; a boot epoch offset makes every
  // previously-minted token stale instead of reviving revoked
  // links), pruned when segments vanish, mirrored to Firestore via
  // fileStoreMirror so revocation survives redeploy.
  const shareEpochsFile = path.join(process.cwd(), 'data', 'share-token-epochs.json');
  let shareEpochsCache: Record<string, number> | null = null;
  let shareEpochsMtimeMs = -1;
  let shareEpochFailClosedBase = 0;
  function shareEpochs(): Record<string, number> {
    let mtimeMs = -1;
    try { mtimeMs = statSync(shareEpochsFile).mtimeMs; } catch { /* absent */ }
    if (shareEpochsCache && mtimeMs === shareEpochsMtimeMs) return shareEpochsCache;
    if (mtimeMs === -1) {
      shareEpochsCache = shareEpochsCache ?? {};
      shareEpochsMtimeMs = -1;
      return shareEpochsCache;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(shareEpochsFile, 'utf-8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      shareEpochsCache = Object.fromEntries(Object.entries(parsed as Record<string, unknown>)
        .filter(([, v]) => typeof v === 'number' && Number.isInteger(v) && v >= 0)) as Record<string, number>;
      shareEpochsMtimeMs = mtimeMs;
    } catch {
      // Corrupt: preserve evidence, fail closed. The base offset
      // jumps past any epoch a live token could carry, so old
      // tokens (incl. revoked ones) stop verifying; new mints use
      // the offset epoch and keep working.
      preserveCorruptFile(shareEpochsFile);
      console.error('[share-token] share-token-epochs.json is corrupt — preserved a copy and failing closed: all existing share links are invalidated.');
      shareEpochFailClosedBase = Math.max(shareEpochFailClosedBase, 1_000_000);
      shareEpochsCache = {};
      shareEpochsMtimeMs = mtimeMs;
    }
    return shareEpochsCache;
  }
  function shareEpochFor(segment: string): number {
    return shareEpochFailClosedBase + (shareEpochs()[segment] ?? 0);
  }
  function bumpShareEpoch(segment: string): number {
    const epochs = shareEpochs();
    epochs[segment] = (epochs[segment] ?? 0) + 1;
    // Pass3 C22-L6: prune epochs whose project dir is gone and
    // which have no recorded owner (unbounded growth + whole-file
    // rewrite per revoke).
    const names = Object.keys(epochs);
    if (names.length > 1000) {
      for (const name of names) {
        if (name === segment) continue;
        const dir = path.join(process.cwd(), 'projects', name);
        let exists = true;
        try { exists = statSync(dir).isDirectory(); } catch { exists = false; }
        if (!exists && getSessionOwner(name) === null) {
          const rest = { ...epochs };
          delete rest[name];
          Object.keys(epochs).forEach((k) => { delete epochs[k]; });
          Object.assign(epochs, rest);
        }
      }
    }
    try {
      mkdirSync(path.join(process.cwd(), 'data'), { recursive: true });
      atomicWriteFileSync(shareEpochsFile, JSON.stringify(epochs), { mode: 0o600 });
      try { shareEpochsMtimeMs = statSync(shareEpochsFile).mtimeMs; } catch { /* keep cache */ }
    } catch { /* in-memory epoch still revokes this boot */ }
    // Push to the durable mirror promptly (60 s timer is the backstop).
    void flushFileStoreMirrors().catch(() => undefined);
    return shareEpochFor(segment);
  }
  // A22-M1: /generated guard — decoded-path canonical confinement +
  // forbidden basenames + isolation headers (ownership remains
  // unguessable-name based; see audit report deferral).
  app.use('/generated', staticThrottleGuard, staticByteBudgetGuard, toAsyncHandler(async (req, res, next) => {
    // Pass2 B22-M8: a revoked pairing loses /generated too.
    await ensurePairingRegistryReady();
    if (isPairingRevoked(resolvePairingId(req))) {
      res.status(403).send('Access denied');
      return;
    }
    const decoded = decodeStaticPath(req.path || '');
    if (!decoded.ok || isForbiddenProjectFile(decoded.path)) {
      res.status(403).send('Access denied');
      return;
    }
    // Pass3 C22-M5: extension allowlist — /generated served any
    // file dropped there (HTML/SVG/JS included) with no check.
    if (decoded.path !== '/' && !/\.(?:png|jpe?g|webp|gif)$/i.test(decoded.path)) {
      res.status(403).send('Access denied');
      return;
    }
    const generatedRoot = path.resolve(process.cwd(), 'public', 'generated');
    const canonicalTarget = canonicalizePath(path.resolve(generatedRoot, `.${decoded.path}`));
    if (!isPathInside(generatedRoot, canonicalTarget)) {
      res.status(403).send('Access denied');
      return;
    }
    const canonicalRel = path.relative(canonicalizePath(generatedRoot), canonicalTarget).replace(/\\/g, '/');
    if (canonicalRel && isForbiddenProjectFile(canonicalRel)) {
      res.status(403).send('Access denied');
      return;
    }
    setStaticIsolationHeaders(res);
    next();
  }));
  app.use('/generated', express.static(path.join(process.cwd(), 'public', 'generated'), { setHeaders: generatedStaticSetHeaders }));

  // C1 (2026-12-02): /projects used to be served with NO auth — anyone with the
  // public URL could fetch a project's .env / google-services.json /
  // *.pem with a guessable session id. The server-lock mount that closed
  // that hole was removed 2026-12-05 (user order); the forbidden-file
  // and ownership checks below stay in force.
  // C1: the static mount serves any non-dotfile BEFORE the fallback
  // handler runs — the fallback's deny check alone is not enough
  // (google-services.json / *.pem / *.key came back 200). Reject
  // forbidden files here so neither layer can serve them.
  app.use('/projects', staticThrottleGuard, staticByteBudgetGuard, (req, res, next) => {
    // A22-C1: judge the DECODED path express.static will serve —
    // percent-encoding used to defeat ownership, the secret
    // deny-list and symlink confinement in one move.
    const decoded = decodeStaticPath(req.path || '');
    if (!decoded.ok) {
      res.status(403).send('Access denied');
      return;
    }
    (req as Request & { decodedStaticPath?: string }).decodedStaticPath = decoded.path;
    if (isForbiddenProjectFile(decoded.path)) {
      res.status(403).send('Access denied');
      return;
    }
    // A20-H2: express.static follows symlinks — a symlink inside a
    // project pointing at data/ (or anywhere outside projects/) would
    // otherwise be served with no further check. Refuse anything whose
    // canonical path escapes projects/ before static ever sees it.
    // R2P3-S22-M1: judge the CANONICAL relative path for forbidden
    // files too — a symlink with an innocent name pointing at a
    // secret basename (.env, *.pem) inside projects/ passed the
    // lexical check above and was served.
    const projectsRoot = path.resolve(process.cwd(), 'projects');
    const canonicalTarget = canonicalizePath(path.resolve(projectsRoot, `.${decoded.path}`));
    if (!isPathInside(projectsRoot, canonicalTarget)) {
      res.status(403).send('Access denied');
      return;
    }
    const canonicalRel = path.relative(canonicalizePath(projectsRoot), canonicalTarget).replace(/\\/g, '/');
    if (canonicalRel && isForbiddenProjectFile(canonicalRel)) {
      res.status(403).send('Access denied');
      return;
    }
    // A directory request is served its index.html (static index /
    // fallback) — judge that file canonically as well, so a
    // symlinked index.html cannot smuggle a foreign/secret target
    // past a directory whose own segment looks fine.
    try {
      if (statSync(canonicalTarget).isDirectory()) {
        const canonicalIndex = canonicalizePath(path.join(canonicalTarget, 'index.html'));
        const indexRel = path.relative(canonicalizePath(projectsRoot), canonicalIndex).replace(/\\/g, '/');
        if (!isPathInside(projectsRoot, canonicalIndex) || (indexRel && isForbiddenProjectFile(indexRel))) {
          res.status(403).send('Access denied');
          return;
        }
      }
    } catch { /* missing target — static/fallback answer 404 */ }
    next();
  });
  // S18-H5 / S01 H-1 (R1): the static mount used to serve ANY pairing's
  // built site to any authenticated browser — the ownership check lived
  // only on the list/clone/download routes. The first path segment is
  // the session id; a pairing may only fetch its own sessions' bytes.
  // Sessions with no record but stored data belong to the legacy owner
  // (same rule as the download route); a bare /projects request has no
  // segment and passes through to the fallback handler.
  app.use('/projects', toAsyncHandler(async (req, res, next) => {
    // R2P3-S22-M1: derive the session segment from the CANONICAL
    // path, not the lexical first segment — a symlink inside the
    // caller's project pointing into another pairing's project used
    // to pass ownership on the caller's own segment while
    // express.static served the foreign target. A directory request
    // also judges its index.html target (see the middleware above).
    const projectsRoot = path.resolve(process.cwd(), 'projects');
    const canonicalRoot = canonicalizePath(projectsRoot);
    const decodedPath = (req as Request & { decodedStaticPath?: string }).decodedStaticPath ?? req.path ?? '';
    const canonicalTarget = canonicalizePath(path.resolve(projectsRoot, `.${decodedPath}`));
    if (!isPathInside(projectsRoot, canonicalTarget)) {
      res.status(403).send('Access denied');
      return;
    }
    const segments = [path.relative(canonicalRoot, canonicalTarget).split(path.sep).filter(Boolean)[0]];
    try {
      if (statSync(canonicalTarget).isDirectory()) {
        const canonicalIndex = canonicalizePath(path.join(canonicalTarget, 'index.html'));
        if (!isPathInside(projectsRoot, canonicalIndex)) {
          res.status(403).send('Access denied');
          return;
        }
        segments.push(path.relative(canonicalRoot, canonicalIndex).split(path.sep).filter(Boolean)[0]);
      }
    } catch { /* missing target — static/fallback answer 404 */ }
    const segment = segments[0];
    if (!segment) {
      // Pass2 B22-H2: bare /projects is the legacy root site — it
      // was served to anyone (incl. revoked pairings). It is
      // legacy-owned like root files: owner pool only.
      await Promise.all([ensurePairingRegistryReady(), ensureSessionOwnersReady()]);
      if (isPairingRevoked(resolvePairingId(req))
        || !ownerMatches('legacy', ownerKeyForPairing(resolvePairingId(req)))) {
        res.status(403).send('Access denied');
        return;
      }
      next();
      return;
    }
    // R3 S01 C-1: an owner pairing may fetch legacy-owned sessions
    // (its pre-Feature-B projects); any other pairing may only fetch
    // its own.
    // S07-H1: hydrate the session-owner registry first — getSessionOwner
    // serves from the cache, so after a slow boot hydrate a stored
    // session owned by another pairing reads as unclaimed ('legacy')
    // here: an owner pairing could fetch it, while its real owner is
    // 403d from its own files until the late hydrate lands.
    // R2-P2-S07-L2: hydrate the pairing registry too and refuse a
    // revoked pairing — revocation used to gate /api and the WS
    // upgrades only, so a revoked browser kept fetching its own
    // session's project files indefinitely, and ownerMatches read a
    // stale isOwner cache.
    await Promise.all([ensurePairingRegistryReady(), ensureSessionOwnersReady()]);
    const callerKey = ownerKeyForPairing(resolvePairingId(req));
    // A22-H3 + Pass2 B22-M2: a valid signed share token for this
    // exact segment, bound to its recorded owner + revocation
    // epoch, grants read access; redeeming it sets a path-scoped
    // cookie (remaining token life, Secure on https) so
    // subresources load. A revoked pairing holding a valid share
    // link may still read through the link.
    const shareSegment = segments[0];
    const shareToken = shareSegment ? shareTokenFromRequest(req, shareSegment) : null;
    const shareOwner = shareSegment ? (getSessionOwner(shareSegment) ?? 'legacy') : 'legacy';
    const shareOk = Boolean(shareSegment && shareToken
      && verifyShareToken(shareTokenSecret(), shareSegment, shareToken, Date.now(), shareOwner, shareEpochFor(shareSegment))
      && segments.every((seg) => !seg || seg === shareSegment));
    if (isPairingRevoked(resolvePairingId(req)) && !shareOk) {
      res.status(403).send('Access denied');
      return;
    }
    // Pass3 C22-M1: a share link grants the BUILT site, not the
    // source tree. Share-only access (caller does not own the
    // segment) cannot read src/**, package.json or config files.
    const callerOwnsSegment = shareSegment
      ? ownerMatches(getSessionOwner(shareSegment) ?? 'legacy', callerKey)
      : false;
    if (shareOk && !callerOwnsSegment) {
      const relParts = decodedPath.split('/').filter(Boolean).slice(1);
      const relLower = relParts.join('/').toLowerCase();
      const baseLower = (relParts[relParts.length - 1] ?? '').toLowerCase();
      const sourceLike = relParts[0]?.toLowerCase() === 'src'
        || baseLower === 'package.json'
        || /^(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|tsconfig.*\.json|vite\.config\..*|firebase.*\.(js|ts|json)|\.env.*)$/.test(baseLower)
        || relLower.includes('/src/');
      if (sourceLike) {
        res.status(403).send('Access denied');
        return;
      }
    }
    if (shareOk && shareSegment && shareToken && typeof req.query.share === 'string') {
      const exp = shareTokenExpiry(shareToken);
      res.cookie(shareCookieName(shareSegment), shareToken, {
        httpOnly: true,
        sameSite: 'lax',
        secure: requestIsHttps(req),
        path: `/projects/${shareSegment}/`,
        maxAge: exp ? Math.max(0, exp - Date.now()) : 0,
      });
      // Pass3 C22-M1: strip ?share= from the URL after redeeming
      // into the cookie — shared-page JS could otherwise read the
      // token from location.search and exfiltrate it. Document
      // navigations redirect to the clean URL; subresources (which
      // carry the cookie) are untouched.
      const accept = String(req.headers.accept ?? '');
      if (req.method === 'GET' && accept.includes('text/html')) {
        const clean = new URL(req.originalUrl, 'http://localhost');
        clean.searchParams.delete('share');
        res.redirect(302, `${clean.pathname}${clean.search}`);
        return;
      }
    }
    for (const seg of segments) {
      if (seg && !shareOk && !ownerMatches(getSessionOwner(seg) ?? 'legacy', callerKey)) {
        res.status(403).send('Access denied');
        return;
      }
    }
    next();
  }));

  // Serve generated projects statically with PWA headers and fallback
  app.use('/projects', express.static(path.join(process.cwd(), 'projects'), {
    setHeaders: (res, filePath) => setProjectFileHeaders(res as unknown as Response, filePath),
  }));
  app.get(['/projects', '/projects/*'], toAsyncHandler(async (req, res) => {
    const params = req.params as Record<string, string | undefined>;
    const rawParam = params[0] || '';
    const cleanParam = rawParam.replace(/^\/+/, '');
    const requestedFile = cleanParam || 'index.html';
    // CRITICAL bug fix: the old code did path.join(cwd, 'projects',
    // requestedFile) with no confinement — /projects/../data/router-keys.json
    // served any workspace file, including secrets. Confine the resolved
    // path under projects/ before serving anything.
    const projectsRoot = path.resolve(process.cwd(), 'projects');
    const resolved = path.resolve(projectsRoot, requestedFile);
    if (!isPathInside(projectsRoot, resolved)) {
      return res.status(403).send('Access denied');
    }
    // C1 (2026-12-02): the fallback used to serve dotfiles that
    // express.static skips — .env / google-services.json / *.pem to
    // anyone. Never serve a dotfile segment, a secret basename, or a
    // key file from /projects, even to an authenticated caller.
    if (isForbiddenProjectFile(requestedFile)) {
      return res.status(403).send('Access denied');
    }
    let filePath = resolved;
    setProjectFileHeaders(res, resolved);
    // D10: remember whether the request resolved to a directory — a bare
    // directory request is an index request even without a trailing slash.
    let wasDirectory = false;
    try {
      let stat = await fs.stat(filePath);
      if (stat.isDirectory()) {
        wasDirectory = true;
        filePath = path.join(filePath, 'index.html');
        stat = await fs.stat(filePath);
      }
      // A22-L1: existing files of any size are served.
      if (stat.isFile()) {
        setProjectFileHeaders(res, filePath);
        res.sendFile(filePath); return;
      }
    } catch { /* file missing — fall through */ }

    // D10: a MISSING asset (e.g. /projects/<id>/missing.png) must 404 —
    // the old code served the global projects/index.html for ANY miss,
    // so a broken asset silently rendered the wrong page. The global
    // fallback stays ONLY for directory / index.html requests.
    const isIndexRequest = wasDirectory
      || requestedFile === 'index.html'
      || requestedFile.endsWith('/index.html')
      || requestedFile.endsWith('/');
    if (!isIndexRequest) {
      // Pass2 B22-M6: SPA client routes — an extensionless missing
      // path under an existing project serves that project's index
      // (the router takes over), instead of a bare 404.
      const seg = requestedFile.split('/')[0];
      const lastSeg = requestedFile.split('/').pop() || '';
      // Pass3 C22-L2: dot-containing client routes (/users/john.doe)
      // 404'd, and an existing subdir without index.html 404'd.
      // Serve the project index unless the suffix is a known asset
      // type (missing assets still 404 honestly).
      const assetExt = /\.(?:js|mjs|css|png|jpe?g|gif|webp|svg|ico|json|map|woff2?|ttf|otf|mp4|webm|mp3|wav|pdf|zip|txt|xml|webmanifest)$/i;
      if (seg && !assetExt.test(lastSeg)) {
        const projectIndex = path.join(projectsRoot, seg, 'index.html');
        try {
          const st = await fs.stat(projectIndex);
          if (st.isFile()) {
            setProjectFileHeaders(res, projectIndex);
            res.sendFile(projectIndex);
            return;
          }
        } catch { /* no project index — 404 below */ }
      }
      return res.status(404).send('Project file not found');
    }

    // Fresh-session isolation (2026-12-02): NO fallback to the shared
    // projects/index.html here. A missing projects/<session>/index.html
    // used to serve the previous session's site, so a new chat's preview
    // showed old code. A missing build now renders the built-in ready
    // page below instead.
    // H47 (round-2): the marker below lets verify_live_preview tell this
    // built-in placeholder apart from a real build — without it, the ready
    // page (HTTP 200, valid HTML) verified as a working site.
    // Pass2 B22-M6: a missing index is a 404 (body still renders in
    // the preview iframe), not a 200 placeholder.
    res.status(404).send(`<!DOCTYPE html>
<!-- nexus-built-in-ready-page -->
<html lang="en">
<head><meta charset="UTF-8"><style>body{margin:0;font-family:system-ui,sans-serif;background:#020617;color:#f1f5f9;display:flex;min-height:100vh;align-items:center;justify-content:center}.card{max-width:28rem;background:#0f172a;border:1px solid #1e293b;border-radius:1.5rem;padding:2rem;text-align:center}</style></head>
<body>
  <div class="card">
    <div class="w-14 h-14 bg-indigo-600/20 border border-indigo-500/30 rounded-2xl flex items-center justify-center mx-auto mb-4 text-indigo-400">
      <svg class="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/></svg>
    </div>
    <h2 class="text-xl font-bold text-white mb-2">Live Canvas Ready</h2>
    <p class="text-slate-400 text-xs leading-relaxed mb-4">Nexus AI is ready. Request any design or website to see it live.</p>
    <div class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/10 text-emerald-400 text-xs font-semibold">
      <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
      Workspace Online
    </div>
  </div>
</body>
</html>`);
  }));

  // A28-H2: global/per-pairing/per-IP active-turn caps (owner
  // headroom reserved). Fake-key turns count exactly like own-key.
  const activeChatTurns = { total: 0, byPairing: new Map<string, number>(), byIp: new Map<string, number>() };
  function chatTurnAdmission(req: Request, pairingId: string | null, isOwner: boolean): { ok: true; release: () => void } | { ok: false } {
    const pairingKey = pairingId ?? 'legacy';
    const ipKey = throttleIpKey(req.ip || 'unknown'); // Pass3 C01-L4/C28-L2: /64
    const pairingActive = activeChatTurns.byPairing.get(pairingKey) ?? 0;
    const ipActive = activeChatTurns.byIp.get(ipKey) ?? 0;
    const globalCap = isOwner ? 8 : 6;
    if (activeChatTurns.total >= globalCap || pairingActive >= 3 || ipActive >= 4) return { ok: false };
    activeChatTurns.total += 1;
    activeChatTurns.byPairing.set(pairingKey, pairingActive + 1);
    activeChatTurns.byIp.set(ipKey, ipActive + 1);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        activeChatTurns.total = Math.max(0, activeChatTurns.total - 1);
        const p = (activeChatTurns.byPairing.get(pairingKey) ?? 1) - 1;
        if (p <= 0) activeChatTurns.byPairing.delete(pairingKey); else activeChatTurns.byPairing.set(pairingKey, p);
        const i = (activeChatTurns.byIp.get(ipKey) ?? 1) - 1;
        if (i <= 0) activeChatTurns.byIp.delete(ipKey); else activeChatTurns.byIp.set(ipKey, i);
      },
    };
  }
  // Server-side Multi-Provider Orchestrated Streaming Chat endpoint
  app.post('/api/gemini/chat', toAsyncHandler(async (req, res) => {
    // C04-L4: heartbeat ownership — cleared in finally unless the
    // detached turn started (its settle handler then owns clearing).
    let routeHeartbeat: ReturnType<typeof setInterval> | null = null;
    let detachedStarted = false;
    try {
      // C4 (2026-12-02): the pairing id comes from the request cookie,
      // never from the chat body — it selects whose GitHub token the
      // agent's GitHub tools + deploy_site use this turn.
      let pairingId = resolvePairingId(req);
      const parsed = parseOrchestratedChatRequest(bodyRecord(req));
      // Token threading (slice C, 2026-12-06): forward the caller's
      // Firebase ID token to the orchestrator as `idToken` so a turn
      // can resolve the acting account even when the stored identity
      // read is stale — verification happens in apiOrchestrator
      // (sibling B), never here, and the token is never logged. Only a
      // Bearer token is forwarded, only when present; the field is
      // omitted entirely when absent.
      const authHeader = req.headers.authorization;
      const rawBearer = typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice('Bearer '.length).trim()
        : undefined;
      const bearerToken = rawBearer && !rawBearer.startsWith('ext_') ? rawBearer : undefined;
      // FreeAI keyless free tier admission (S3, R04): caps apply
      // ONLY to a keyless non-owner non-admin turn, decided
      // server-side here before startDetachedChatTurn. Owner,
      // admin and own-key turns bypass caps entirely and never
      // burn free quota. When the tier is disabled this whole
      // block is skipped and the route behaves exactly as before.
      let freeSlotId: string | null = null;
      let freeAdmissionIsBuild = false;
      let ownerTurnTracked = false;
      const heartbeat = setInterval(() => { if (freeSlotId) touchFreeSlot(freeSlotId); if (ownerTurnTracked) touchFreeTierOwnerTurn(); }, 30_000);
      heartbeat.unref?.();
      routeHeartbeat = heartbeat;
      let sessionChecked: boolean = false;
      let routeHandedOff = false;
      let detached: ReturnType<typeof startDetachedChatTurn> | undefined;
      let turnAdmissionRelease: (() => void) | null = null; // C04-M4: mirrored out for the 202 release
      try { // C11-M7: heartbeat/slot/owner-count owned until handoff
      // Verified caller identity resolved by the free-tier block
      // below (mirrored out so the session check can bind/recover by
      // uid without a second token verification).
      let callerUid: string | null = null;
      let callerIsAdmin = false;
      const checkSessionAccess = async (): Promise<boolean> => {
        sessionChecked = true;
        // S18-H1: a chat session belongs to the pairing that first
        // used it; a foreign sessionId is refused before model work.
        // Uid recovery (2026-12-14): a signed-in caller whose pairing
        // changed recovers his own chat by verified uid instead of
        // being refused forever (ensureChatSessionAccess).
        if (!parsed.sessionId) return true;
        const access = await ensureChatSessionAccess(
          req, res, parsed.sessionId, pairingId,
          callerUid ? { uid: callerUid, isAdmin: callerIsAdmin } : undefined,
        );
        if (!access.ok) {
          refuseForeignChat(res);
          clearInterval(heartbeat); return false;
        }
        pairingId = access.pairingId;
        return true;
      };
      if (freeTierEnabled()) {
        const isOwner = isOwnerRequest(req);
        let uid: string | null = null;
        let isAdmin = false;
        let eligibilityUnknown = false;
        const clientKeys = [...(parsed.userKeys ?? []), ...(parsed.keys ?? [])];
        // Owner order 2026-12-14: signed-in non-owner users with no
        // USABLE own keys get free lanes exactly like keyless
        // visitors; key holders may opt in via the UI toggle
        // (useFreeLanes, default off). Owner/admin enter only with an
        // explicit preferred-lane pin too (consent pair).
        const useFreeLanesOptIn = parsed.useFreeLanes === true;
        // Explicit preferred-lane pin (Dashboard click): with the
        // toggle it is the owner/admin consent to run free at all.
        const pinnedLaneId = normalizePreferredFreeLaneId(parsed.preferredFreeLane);
        const pinnedLane = pinnedLaneId ? freeProviderById(pinnedLaneId) : undefined;
        const explicitFreeLanePin = pinnedLane !== undefined
          && isFreeProviderLaneConfigured(pinnedLane);
        // A01-L8: env keys are the owner's, not the visitor's own —
        // they count as own keys only for the owner himself.
        // B11-M1: client-sent presence alone is not usable — dead
        // browser keys must not deny free lanes. Usability is
        // probed below (keyState + server stores).
        let hasOwnKeys = (isOwner && Boolean(process.env.GEMINI_API_KEY) && parsed.preferOnlyCustomKeys !== true);
        if (!isOwner) {
          let bearerInvalid = false;
          if (bearerToken) {
            try {
              const profile = await verifyFirebaseIdToken(bearerToken);
              uid = profile.uid;
              isAdmin = roleForEmail(profile.email, profile.email_verified) === 'admin';
            } catch {
              // Pass2 B01-L8: invalid Bearer — never the slot identity.
              bearerInvalid = true;
              eligibilityUnknown = true;
            }
          }
          if (!uid && !bearerInvalid && pairingId) {
            try {
              const identity = await getGoogleIdentity(pairingId);
              if (identity) {
                uid = identity.uid;
                isAdmin = identity.role === 'admin';
              }
            } catch {
              // Identity read failure is not "signed out/keyless":
              // skip free admission, the normal turn path reports
              // the failure honestly.
              eligibilityUnknown = true;
            }
          }
          if (!hasOwnKeys && !isAdmin && !eligibilityUnknown && !useFreeLanesOptIn) {
            for (const k of clientKeys) {
              if (!k.isActive || typeof k.apiKey !== 'string' || !k.apiKey.trim()) continue;
              const v = k.apiKey.trim();
              const shapeOk = k.provider === 'gemini' ? (v.startsWith('AIza') || v.startsWith('AQ.'))
                : k.provider === 'groq' ? v.startsWith('gsk_')
                : k.provider === 'openrouter' ? v.startsWith('sk-or-v1-') : v.length >= 8;
              if (!shapeOk) continue; // C11-M2
              if (await isKeyUsable(k.provider, v, uid).catch(() => false)) { hasOwnKeys = true; break; }
            }
          }
          if (!hasOwnKeys && !isAdmin && !eligibilityUnknown && !useFreeLanesOptIn) {
            try {
              // USABLE (selectable now) keys count, not merely
              // configured: a signed-in user whose keys are all
              // exhausted/disabled/cooling has no usable own keys
              // and gets free lanes (owner order 2026-12-14,
              // superseding R02 trap 3 for this case). Env keys
              // visible to the caller still count as usable.
              hasOwnKeys = await hasAnyRouterKey(
                undefined,
                ownerKeyForPairing(pairingId),
                uid,
                null,
                { excludeEnv: true },
              );
            } catch {
              // KEY_POOL_READ_FAILED must never read as keyless.
              eligibilityUnknown = true;
            }
          }
        }
        callerUid = uid;
        callerIsAdmin = isAdmin;
        if (eligibilityUnknown && !isOwner && !isAdmin && (!hasOwnKeys || useFreeLanesOptIn)) {
          res.setHeader('Retry-After', '30');
          res.status(503).json({ success: false, error: 'Could not verify eligibility — please try again in a moment.', retryAfterSeconds: 30 });
          clearInterval(heartbeat); return;
        }
        if (!eligibilityUnknown && shouldApplyFreeTierCaps({ enabled: true, isOwner, isAdmin, hasOwnKeys, useFreeLanesOptIn, explicitFreeLanePin })) {
          if (!pairingId) {
            // Cookie-less legacy must never enter owner scope via
            // the free tier: mint an isolated non-owner visitor
            // pairing first (throttled, never claims owner).
            const minted = await mintVisitorPairing(req, res);
            if ('throttled' in minted) {
              res.setHeader('Retry-After', '120');
              res.status(429).json({ success: false, error: FREE_TIER_MESSAGES.FREE_TIER_BUSY.bn, code: 'FREE_TIER_BUSY', messageBn: FREE_TIER_MESSAGES.FREE_TIER_BUSY.bn, messageEn: FREE_TIER_MESSAGES.FREE_TIER_BUSY.en, retryAfterSeconds: 120 });
              clearInterval(heartbeat); return;
            }
            pairingId = minted.pairingId;
          }
          if (!(await checkSessionAccess())) { clearInterval(heartbeat); return; }
          const isBuild = (parsed.mode || '').toLowerCase() === 'coding'
            || classifyTask(lastUserPromptText(parsed.messages)) === 'coding';
          freeAdmissionIsBuild = isBuild;
          const capsReady = await ensureFreeTierCapsReady();
          if (!capsReady) {
            res.setHeader('Retry-After', '120');
            res.status(429).json({ success: false, error: FREE_TIER_MESSAGES.FREE_TIER_UPSTREAM_DOWN.bn, code: 'FREE_TIER_UPSTREAM_DOWN', messageBn: FREE_TIER_MESSAGES.FREE_TIER_UPSTREAM_DOWN.bn, messageEn: FREE_TIER_MESSAGES.FREE_TIER_UPSTREAM_DOWN.en, retryAfterSeconds: 120 });
            clearInterval(heartbeat); return;
          }
          const admission = admitFreeTurn({ pairingId, ip: req.ip, uid, isBuild });
          if (!admission.ok) {
            if (admission.retryAfterSeconds) res.setHeader('Retry-After', String(admission.retryAfterSeconds));
            res.status(429).json({
              success: false,
              error: admission.messageBn,
              code: admission.code,
              messageBn: admission.messageBn,
              messageEn: admission.messageEn,
              retryAfterSeconds: admission.retryAfterSeconds,
            });
            clearInterval(heartbeat); return;
          }
          freeSlotId = admission.slotId ?? null;
        } else if (isOwner || isAdmin) {
          // Session check first: tracking the owner turn before a
          // 403 return would leak the owner-active count.
          if (!(await checkSessionAccess())) { clearInterval(heartbeat); return; }
          // Owner priority + awake accounting (R04 §3/§4): free
          // builds are not admitted beside an owner turn.
          noteFreeTierOwnerTurnStart();
          ownerTurnTracked = true;
        }
      }
      if (!sessionChecked && !(await checkSessionAccess())) return;
      const turnAdmission = chatTurnAdmission(req, pairingId, isOwnerRequest(req));
      if (turnAdmission.ok) turnAdmissionRelease = turnAdmission.release;
      if (!turnAdmission.ok) {
        if (freeSlotId) releaseFreeSlot(freeSlotId);
        if (ownerTurnTracked) noteFreeTierOwnerTurnEnd();
        res.setHeader('Retry-After', '30');
        res.status(429).json({ success: false, error: 'Too many chat turns are already running — please wait for one to finish and try again.', retryAfterSeconds: 30 });
        clearInterval(heartbeat); return;
      }
      // F9 legacy→pairing migration for the already-signed-in user
      // (2026-12-06): a browser that signed in before the mint holds
      // its identity ONLY in the legacy slot, so token-less requests
      // (Keys page, router status) still resolve it from there while
      // the turn works via the token. On the first chat turn carrying
      // a verified Bearer token for a pairing that has not been
      // adoption-checked this process, adopt the legacy identity into
      // the pairing slot when it is the same user's verified identity.
      // SAFE here because the profile comes only from
      // verifyFirebaseIdToken (Admin SDK), never from the request —
      // unlike googleSubForRequest / GET /api/google/connection, which
      // carry no verified credential and must NEVER trigger adoption
      // (any pairing id could otherwise claim the legacy identity).
      // Best-effort and once per pairing per process (see
      // legacyAdoptionAttemptedPairings): a failure — stale token,
      // transient read — never fails the turn, which proceeds with the
      // token identity via the orchestrator as before. The token is
      // verified again inside the orchestrator; the double verification
      // happens only on this first turn per pairing per boot.
      if (bearerToken && pairingId && !legacyAdoptionAttemptedPairings.has(pairingId)) {
        legacyAdoptionAttemptedPairings.add(pairingId);
        while (legacyAdoptionAttemptedPairings.size > LEGACY_ADOPTION_ATTEMPTED_MAX_ENTRIES) {
          const oldest = legacyAdoptionAttemptedPairings.values().next().value;
          if (oldest === undefined) break;
          legacyAdoptionAttemptedPairings.delete(oldest);
        }
        try {
          const profile = await verifyFirebaseIdToken(bearerToken);
          // Uid recovery binding (2026-12-14): this verified profile
          // is already paid for once per pairing per process — bind
          // it to the session so a later pairing change recovers the
          // chat by uid (the session check above may not have had a
          // resolved uid on the owner path).
          if (parsed.sessionId) {
            bindSessionUid(parsed.sessionId, ownerKeyForPairing(pairingId), profile.uid, {
              isAdmin: roleForEmail(profile.email, profile.email_verified) === 'admin',
              slotUid: await slotUidForSession(parsed.sessionId),
            });
          }
          const adoption = await adoptLegacyIdentityForPairing(pairingId, profile);
          if (adoption.adopted) console.log('[google-signin] Adopted legacy Google identity into the pairing slot on a chat turn.');
        } catch {
          // Adoption is a migration convenience, not a gate — the turn
          // resolves its identity from the token regardless.
        }
      }
      // Slice A (2026-12-10, DIAGNOSIS §8.1.1): the turn runs as a
      // registry-owned detached job, NOT as this request. The POST
      // only starts it (turnId minted up front) and attaches this
      // response as an SSE SUBSCRIBER: the stream can die and
      // re-attach without affecting the turn, and awaiting the
      // registry promise below keeps this stream open until the turn
      // settles — a client disconnect ends only this wait, never the
      // turn. Explicit Stop/cancel (/api/gemini/cancel) is still the
      // only way a client ends a turn early.
      try {
        detached = startDetachedChatTurn({
          ...parsed,
          pairingId,
          // Integration: client IP for free-tier caps, server-side
          // only (req.ip behind trust-proxy; never from the body —
          // parseOrchestratedChatRequest drops any clientIp field).
          clientIp: req.ip ?? null,
          ...(bearerToken ? { idToken: bearerToken } : {}),
          // S1 seam: explicit free-tier opt-in for this turn only,
          // derived server-side above (never from the body). This
          // route is the SINGLE admission owner: the slot id tells
          // the orchestrator the turn is already admitted (no
          // second charge/slot); it records usage + releases, and
          // the settle-release below is idempotent either way.
          // freeTierIsBuild lets it charge build escalation only
          // when admission was chat-classified.
          ...(freeSlotId ? { freeTier: true, freeTierSlotId: freeSlotId, freeTierIsBuild: freeAdmissionIsBuild } : {}),
        });
      } catch (startErr: unknown) {
        turnAdmission.release();
        clearInterval(heartbeat);
        routeHeartbeat = null;
        if (freeSlotId) releaseFreeSlot(freeSlotId);
        if (ownerTurnTracked) noteFreeTierOwnerTurnEnd();
        throw startErr;
      }
      detachedStarted = true;
      // Slot/owner release on turn settle (done/error/cancel) —
      // attached to the detached promise so a client disconnect
      // cannot leak the free concurrency slot.
      routeHandedOff = true;
      void detached!.promise.then(
        () => {
          turnAdmission.release();
          clearInterval(heartbeat);
          if (freeSlotId) releaseFreeSlot(freeSlotId);
          if (ownerTurnTracked) noteFreeTierOwnerTurnEnd();
        },
        () => {
          turnAdmission.release();
          clearInterval(heartbeat);
          if (freeSlotId) releaseFreeSlot(freeSlotId);
          if (ownerTurnTracked) noteFreeTierOwnerTurnEnd();
        },
      );
      } catch (routeErr: unknown) {
        if (!routeHandedOff) {
          clearInterval(heartbeat);
          if (freeSlotId) releaseFreeSlot(freeSlotId);
          if (ownerTurnTracked) noteFreeTierOwnerTurnEnd();
        }
        throw routeErr;
      }
      if (!detached) throw new Error('Chat turn failed to start');
      const activeTurn = await waitForDetachedTurnActive(detached.turnId, 15_000);
      if (!activeTurn && detached.status === 'running') {
        // B04-H3/B09-H2: still queued behind admission — answer with a
        // pollable queued outcome instead of holding this request (and
        // its route/free admission) open indefinitely. The client
        // polls turn status and attaches when the turn registers.
        // C04-M4: release ROUTE admission at 202 — the queued turn
        // must not hold HTTP admission for its whole queue wait. The
        // free slot + owner tracking stay until settle (free-tier
        // concurrency 1 and owner priority are preserved).
        turnAdmissionRelease?.();
        if (!res.headersSent) {
          res.status(202).json({ queued: true, turnId: detached.turnId, sessionId: detached.sessionId, status: 'running' });
        }
        return;
      }
      if (activeTurn) {
        // Replay state: events emitted between turn creation and this
        // attach (turn_started + any fast early steps) are in the
        // checkpoint record, so the subscriber gets the full turn from
        // the start instead of joining mid-stream.
        attachTurnSubscriber(activeTurn, res, { replayState: true });
        await detached.promise;
      } else {
        // The turn never registered (failed before its record was
        // created) or finished before the attach window elapsed. The
        // registry outcome is still authoritative: replay the settled
        // checkpoint as SSE when one exists (same shape as /stream),
        // else answer the start failure as JSON — the same boundary
        // today's route catch produced for a pre-start throw.
        const outcome = await detached.promise;
        const record = await getTurnRecordForSession(detached.sessionId, ownerKeyForPairing(pairingId));
        if (record && record.turnId === detached.turnId) {
          streamPersistedTurnSnapshot(record, res);
        } else if (!res.headersSent) {
          // C04-M4: busy refusals are 429 + Retry-After, not 500.
          const busy = /server busy|too many (?:queued|concurrent) turns|waited too long in the queue/i.test(outcome.error || '');
          if (busy) res.setHeader('Retry-After', '30');
          res.status(busy ? 429 : 500).json({ error: outcome.error || 'Failed to start turn', ...(busy ? { retryAfterSeconds: 30 } : {}) });
        }
      }
    } catch (err: unknown) {
      console.error("Orchestrated chat error:", scrubKeyMaterial(errMsg(err)));
      if (!res.headersSent) {
        const busy = /server busy|too many (?:queued|concurrent) turns|waited too long in the queue/i.test(errMsg(err));
        if (busy) res.setHeader('Retry-After', '30');
        res.status(busy ? 429 : 500).json({ error: scrubKeyMaterial(errMsg(err, "Failed to process chat")), ...(busy ? { retryAfterSeconds: 30 } : {}) });
      }
    } finally {
      if (!detachedStarted && routeHeartbeat) clearInterval(routeHeartbeat);
    }
  }));

  // Resume a paused ask_question tool call with user answers
  app.post('/api/gemini/answer-question', toAsyncHandler(async (req, res) => {
    const body = bodyRecord(req);
    const questionId = body.questionId;
    if (!questionId || typeof questionId !== 'string') {
      return res.status(400).json({ success: false, error: 'questionId is required' });
    }
    // S01 M-4 (R1): only the pairing whose turn asked the question may
    // answer it — a foreign pairing gets 403 and the question stays
    // pending (it is NOT consumed by the refused attempt).
    const asker = pendingQuestionOwner(questionId);
    if (asker !== null && !ownerMatches(asker, ownerKeyForPairing(resolvePairingId(req)))) {
      // C04-L5: the same verified account on a new pairing may answer.
      const askerUid = pendingQuestionGoogleSub(questionId);
      let callerUid: string | null = null;
      const authHeader = req.headers.authorization;
      const bearer = typeof authHeader === 'string' && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (bearer) {
        try { callerUid = (await verifyFirebaseIdToken(bearer)).uid; } catch { callerUid = null; }
      }
      if (!callerUid) {
        const pairingId = resolvePairingId(req);
        if (pairingId) {
          try { callerUid = (await getGoogleIdentity(pairingId))?.uid ?? null; } catch { callerUid = null; }
        }
      }
      if (!askerUid || !callerUid || askerUid !== callerUid) {
        return res.status(403).json({ success: false, error: 'এই প্রশ্নটি অন্য ব্রাউজারের — যে ব্রাউজার/অ্যাকাউন্টে চ্যাটটি তৈরি, সেখান থেকে উত্তর দিন।' });
      }
    }
    const resolved = resolvePendingQuestion(questionId, {
      answers: toStringArrayMap(body.answers),
      skipped: typeof body.skipped === 'boolean' ? body.skipped : undefined,
      notes: typeof body.notes === 'string' ? body.notes : undefined,
    });
    if (!resolved) {
      return res.status(404).json({ success: false, error: 'Question session expired or not found' });
    }
    res.json({ success: true });
  }));

  // Stop the running turn (Stop button / Browser-tab "Take over"). The
  // agent loops check the flag at every round boundary and stop issuing
  // tool calls; explicit Stop/cancel is the ONLY way a client ends a turn early
  // (SSE disconnect/page reload never cancels the server turn).
  app.post('/api/gemini/cancel', (req, res) => {
    // A09-M2: throttle cancel flood (flag eviction / abuse).
    const ct = dualThrottleCheck(cancelThrottle, 30, 60_000, req);
    if (!ct.allowed) { res.setHeader('Retry-After', String(ct.retryAfterSeconds)); return res.status(429).json({ success: false, error: 'Too many cancel requests — please wait a minute.' }); }
    const body = bodyRecord(req);
    const sessionId = body.sessionId;
    if (!sessionId || typeof sessionId !== 'string') {
      return res.status(400).json({ success: false, error: 'sessionId is required' });
    }
    const turnId = strVal(body.turnId);
    // S18-H1: a pairing may only stop its own turn — cancelling another
    // pairing's session would kill their in-flight work.
    // R2-P1-S07-H1: owner override — a turn owned by a REVOKED pairing
    // is otherwise uncancellable (its browser is 403'd by the /api
    // revocation middleware and ownerMatches fails for the owner
    // pairing), so an owner pairing may cancel it.
    const callerPairingId = resolvePairingId(req);
    const callerOwnerKey = ownerKeyForPairing(callerPairingId);
    if (!ensureSessionAccess(sessionId, callerOwnerKey)
      && !canOwnerCancelRevokedWork(callerPairingId, getSessionOwner(sessionId))) {
      return res.status(403).json({ success: false, error: 'এই চ্যাটটি অন্য ব্রাউজার বা অন্য Google অ্যাকাউন্টের — সেই অ্যাকাউন্টে সাইন ইন করুন, অথবা নতুন চ্যাট শুরু করুন।' });
    }
    cancelTurn(sessionId, turnId || undefined);
    res.json({ success: true });
  });

  // Refresh-resilient turn status & live SSE re-attach endpoints:
  // clients query /api/gemini/turns/:sessionId on mount/session select and
  // re-attach via /api/gemini/turns/:sessionId/stream if status === 'running'.
  app.get('/api/gemini/turns/:sessionId', toAsyncHandler(async (req, res) => {
    const sessionId = strVal(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({ exists: false, error: 'sessionId is required' });
    }
    // Uid recovery (2026-12-14): opening the chat on a changed
    // pairing self-heals by verified uid before any refusal.
    const access = await ensureChatSessionAccess(req, res, sessionId, resolvePairingId(req), undefined, { claim: false });
    if (!access.ok) {
      refuseForeignChat(res, { exists: false });
      return;
    }
    const ownerKey = ownerKeyForPairing(access.pairingId);
    const record = await getTurnRecordForSession(sessionId, ownerKey);
    const queuedDetached = getDetachedTurnStatusForSession(sessionId);
    if (queuedDetached?.status === 'running' && queuedDetached.queued
      && (!record || record.turnId !== queuedDetached.turnId)) {
      // B04-H3: queued turn has no checkpoint yet — report it as
      // running/queued instead of the previous turn's stale record.
      return res.json({
        exists: true, turnId: queuedDetached.turnId, sessionId,
        status: 'running', startedAt: queuedDetached.startedAt, updatedAt: queuedDetached.startedAt,
        detachedJob: queuedDetached,
      });
    }
    if (!record) {
      return res.status(404).json({ exists: false });
    }
    // Plan §5 step 3: a persisted 'running' checkpoint with no live turn
    // is a dead turn (server restarted mid-turn) — serve it as
    // interrupted instead of stale 'running'.
    const served = await interruptStaleRunningCheckpoint(record);
    // Slice A: the detached-job lifecycle rides along so a client can
    // poll running/done/error without inferring it from the record
    // alone (e.g. a 'running' record with a live detached job is a
    // live turn; without one it is stale and interrupted above).
    const detachedJob = getDetachedTurnStatusForSession(sessionId);
    // A09-M7: project to client-used fields only (no checkpoint/persona/uid).
    const r = served as unknown as Record<string, unknown>;
    const projected: Record<string, unknown> = { exists: true };
    for (const k of ['turnId','sessionId','status','startedAt','updatedAt','finishedAt','prompt','mode','actionSteps','activityLogs','actionLog','modifiedFiles','committedText','latestImageUrl','imageUrls','previewUrl','keyInfo','teamStatuses','pendingQuestion','usage','doneFiles','pendingFiles','failedFiles','finalError','isAuthError','isExhausted','freeTierCode','messageBn']) {
      if (r[k] !== undefined) projected[k] = r[k];
    }
    return res.json({ ...projected, ...(detachedJob ? { detachedJob } : {}) });
  }));

  app.get('/api/gemini/turns/:sessionId/stream', toAsyncHandler(async (req, res) => {
    const sessionId = strVal(req.params.sessionId);
    if (!sessionId) {
      return res.status(400).json({ error: 'sessionId is required' });
    }
    const access = await ensureChatSessionAccess(req, res, sessionId, resolvePairingId(req), undefined, { claim: false });
    if (!access.ok) {
      refuseForeignChat(res);
      return;
    }
    const ownerKey = ownerKeyForPairing(access.pairingId);
    let activeTurn = getActiveTurnForSession(sessionId);
    if (!activeTurn) {
      const queuedDetached = getDetachedTurnStatusForSession(sessionId);
      if (queuedDetached?.status === 'running') {
        activeTurn = await waitForDetachedTurnActive(queuedDetached.turnId, 10_000);
        if (!activeTurn && queuedDetached.queued) {
          return res.status(202).json({ queued: true, turnId: queuedDetached.turnId, sessionId, status: 'running' });
        }
      }
    }
    if (activeTurn && ownerMatches(activeTurn.record.ownerKey, ownerKey)) {
      attachTurnSubscriber(activeTurn, res, { replayState: true });
      return;
    }
    const record = await getTurnRecordForSession(sessionId, ownerKey);
    if (!record) {
      return res.status(404).json({ error: 'No active or saved turn for this session.' });
    }
    // Plan §5 step 3: a persisted 'running' checkpoint with no live turn
    // is a dead turn — mark it interrupted so the replay ends WITH a
    // terminal error event instead of a bare close with no done event.
    const served = await interruptStaleRunningCheckpoint(record);
    streamPersistedTurnSnapshot(served, res);
  }));

  // R4 S03-M5: every live route first makes sure the durable
  // live-session owner map has been hydrated from Firestore (once per
  // process; a no-op after that). Without this, a request served after
  // a restart whose boot hydrate was skipped or failed would 403 the
  // owner's own tab. The cookie routes do their own ensure (they
  // hydrate the cookie claims, not this map).
  // Pass1 A07-C1/H2/L1: the live browser is owner/admin/own-key +
  // REGISTERED-pairing only. The worker's cookie stores are global —
  // every live session opens signed in with the stored cookies — so
  // a keyless visitor, a cookie-less legacy caller, or an invented
  // pairing id must never reach any live route. Positive verdicts
  // cache per pairing for 5 min (frame/input routes are frequent);
  // registration/revocation are re-checked on every request, and
  // negatives are never cached (adding a key unlocks at once).
  // Pass2 B01-L6/B28-L5: positive verdicts cache 60 s (was 5 min),
  // negatives 30 s (were uncached — every denied poll re-read the
  // identity + pool), and secrets/sign-in/disconnect invalidate.
  const liveGateCache = new Map<string, { until: number; verdict: 'allow' | 'deny' }>();
  function invalidateLiveGate(pairingId?: string | null): void {
    if (pairingId) liveGateCache.delete(pairingId);
    else liveGateCache.clear();
  }
  // Pass2 B28-M9: coalesce concurrent frame/snapshot/text reads per
  // session (250 ms frame cache) — polling multiplied worker load.
  const liveReadInflight = new Map<string, Promise<unknown>>();
  const liveFrameCache = new Map<string, { at: number; value: unknown }>();
  async function liveReadCoalesced<T>(key: string, fn: () => Promise<T>, cacheMs: number = 0): Promise<T> {
    if (cacheMs > 0) {
      const hit = liveFrameCache.get(key);
      if (hit && Date.now() - hit.at < cacheMs) return hit.value as T;
    }
    const existing = liveReadInflight.get(key);
    if (existing) return existing as Promise<T>;
    const promise = fn().then((value) => {
      if (cacheMs > 0) {
        if (liveFrameCache.size > 64) liveFrameCache.clear();
        liveFrameCache.set(key, { at: Date.now(), value });
      }
      return value;
    }).finally(() => {
      if (liveReadInflight.get(key) === promise) liveReadInflight.delete(key);
    });
    liveReadInflight.set(key, promise);
    return promise;
  }
  // Pass3 C07-M2: live SSE streams by owner, so revoke/unpair can
  // end them (they used to stream frames until the client left).
  const liveSseStreams = new Map<string, Set<() => void>>();
  function closeLiveSseStreamsForOwner(owner: string): void {
    const set = liveSseStreams.get(owner);
    if (!set) return;
    liveSseStreams.delete(owner);
    for (const close of [...set]) { try { close(); } catch { /* already gone */ } }
  }
  const liveStartThrottle = new SlidingWindowBuckets();
  const liveHeavyThrottle = new SlidingWindowBuckets();
  const liveKeepaliveThrottle = new SlidingWindowBuckets();
  const liveStreamThrottle = new SlidingWindowBuckets();
  const liveInputThrottle = new SlidingWindowBuckets();
  const liveReadThrottle = new SlidingWindowBuckets();
  let liveStartsInFlight = 0;
  let liveStartsNonOwnerInFlight = 0;
  app.use('/api/browser/live', toAsyncHandler(async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    // Pass2 B28-L5/H1: throttles BEFORE the gate's identity/pool
    // reads, classified on the normalised subpath (/start/ and
    // /START used to classify as read=600 instead of start=10).
    const subPath = normalizeRoutePath(req.originalUrl || '')
      .replace(/^\/api\/browser\/live/, '') || '/';
    // Pass3 C28-L1: peek the throttle, run the gate, commit only
    // when the gate passes — denied polls used to burn the bucket.
    const [throttleBuckets, throttleMax] = subPath === '/start'
      ? [liveStartThrottle, 10] as const
      : ((subPath === '/google-cookies' || subPath === '/site-cookies' || subPath.startsWith('/profile')) && req.method !== 'GET') || subPath === '/pdf' || subPath.startsWith('/downloads/')
        ? [liveHeavyThrottle, 5] as const
        : subPath === '/keepalive'
          ? [liveKeepaliveThrottle, 12] as const
          : subPath === '/stream'
            ? [liveStreamThrottle, 20] as const
            : subPath === '/action' || subPath === '/input' || subPath === '/upload'
              ? [liveInputThrottle, 900] as const
              : [liveReadThrottle, 600] as const;
    const throttleKeys = dualThrottleKeys(throttleMax, req);
    const throttle = throttleBuckets.peek(throttleKeys.keys, throttleKeys.maxima, 60_000);
    if (!throttle.allowed) {
      res.setHeader('Retry-After', String(throttle.retryAfterSeconds));
      return res.status(429).json({ success: false, error: 'Too many live browser requests — please wait a minute and try again.' });
    }
    await ensureLiveSessionOwnersReady();
    await ensurePairingRegistryReady();
    if (!isOwnerRequest(req)) {
      const pairingId = resolvePairingId(req);
      const registered = pairingId !== null
        && !isPairingRevoked(pairingId)
        && isPairingRegistered(pairingId);
      if (!registered) {
        return res.status(403).json({
          success: false,
          code: 'LIVE_BROWSER_PAIRING_REQUIRED',
          error: 'লাইভ ব্রাউজার শুধু মালিক ও নিজের API key থাকা ব্যবহারকারীর জন্য — Keys ট্যাবে নিজের ফ্রি API key যোগ করুন। (Live browser needs your own API key — add one in the Keys tab.)',
        });
      }
      // Pass3 C01-M4: the verdict depends on the presented Bearer
      // identity, so a Bearer request never reads/writes the
      // pairing-keyed cache.
      const hasBearer = typeof req.headers.authorization === 'string'
        && /^Bearer\s+/i.test(req.headers.authorization);
      const cached = hasBearer ? undefined : liveGateCache.get(pairingId as string);
      if (!cached || cached.until <= Date.now()) {
        const verdict = await ownKeyGateVerdict(req);
        if (verdict === 'unknown') {
          return res.status(503).json({ success: false, code: 'LIVE_BROWSER_GATE_UNAVAILABLE', error: 'Could not verify your keys — please try again.' });
        }
        if (!hasBearer) {
          if (liveGateCache.size > 1000) liveGateCache.clear();
          liveGateCache.set(pairingId as string, {
            until: Date.now() + (verdict === 'allow' ? 60_000 : 30_000),
            verdict,
          });
        }
        if (verdict === 'deny') {
          return res.status(403).json({
            success: false,
            code: 'LIVE_BROWSER_OWN_KEY_REQUIRED',
            error: 'লাইভ ব্রাউজার শুধু মালিক ও নিজের API key থাকা ব্যবহারকারীর জন্য — Keys ট্যাবে নিজের ফ্রি API key যোগ করুন। (Live browser needs your own API key — add one in the Keys tab.)',
          });
        }
      } else if (cached.verdict === 'deny') {
        return res.status(403).json({
          success: false,
          code: 'LIVE_BROWSER_OWN_KEY_REQUIRED',
          error: 'লাইভ ব্রাউজার শুধু মালিক ও নিজের API key থাকা ব্যবহারকারীর জন্য — Keys ট্যাবে নিজের ফ্রি API key যোগ করুন। (Live browser needs your own API key — add one in the Keys tab.)',
        });
      }
    }
    throttleBuckets.commit(throttleKeys.keys, 60_000, Date.now());
    next();
  }));

  // --- Saved browser logins (login persistence): per-identity encrypted
  // cookie profile (browserProfileStore.ts). These routes sit under the
  // same /api/browser/live gate above (owner, or a registered pairing
  // with its own keys) — SEC-H1 posture unchanged — and every profile
  // read/write/restore/capture is scoped to the caller's server-verified
  // identity (owner pool / signed-in uid / pairing), never a
  // client-supplied id. Status/view returns domains, counts and expiry
  // ONLY; cookie values never leave the server except into a live
  // session this same identity owns.
  const mergedProfileScopes = new Set<string>();
  async function browserProfileScopeForRequest(req: Request): Promise<string> {
    const pairingId = resolvePairingId(req);
    const ownerKey = ownerKeyForPairing(pairingId);
    if (isOwnerKey(ownerKey)) return 'owner';
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
      // Bearer identity only — never merge a pairing profile on a
      // Bearer claim (the pairing may be a different person's browser).
      const identity = await resolveVerifiedCallerIdentity(req, pairingId);
      return browserProfileScopeId({ uid: identity.uid, isAdmin: identity.isAdmin, ownerKey, isOwnerKey: false });
    }
    let identity: Awaited<ReturnType<typeof getGoogleIdentity>> = null;
    if (pairingId) {
      try { identity = await getGoogleIdentity(pairingId); } catch { identity = null; }
    }
    const scope = browserProfileScopeId({
      uid: identity?.uid ?? null,
      isAdmin: identity?.role === 'admin',
      ownerKey,
      isOwnerKey: false,
    });
    // A profile saved while signed out on this pairing follows the
    // account once the pairing's stored identity proves same person.
    const pairingScope = `pairing:${ownerKey}`;
    if (scope !== pairingScope && scope !== 'owner') {
      const mergeKey = `${pairingScope}->${scope}`;
      if (!mergedProfileScopes.has(mergeKey)) {
        if (mergedProfileScopes.size > 1000) mergedProfileScopes.clear();
        mergedProfileScopes.add(mergeKey);
        await mergeBrowserProfiles(pairingScope, scope).catch((err: unknown) => {
          mergedProfileScopes.delete(mergeKey);
          console.error('[browser-profile] Signed-out profile merge failed (will retry):', errMsg(err));
        });
      }
    }
    return scope;
  }
  /** Inject this identity's saved cookies for `url`'s host (all hosts
   * when no url) into a session it owns. Best-effort: browsing must not
   * block on a profile problem — the caller reports restored/error. */
  async function restoreBrowserProfileIntoSession(
    scope: string,
    sessionId: string,
    url?: string,
  ): Promise<{ restored: number; error?: string }> {
    try {
      const cookies = await getCookiesForRestore(scope, url);
      if (cookies.length === 0) return { restored: 0 };
      const result = await setLiveSessionCookies(sessionId, cookies);
      return { restored: result.applied };
    } catch (err: unknown) {
      return { restored: 0, error: errMsg(err, 'Saved browser logins could not be restored.') };
    }
  }
  /** Capture a session's current cookies into this identity's profile
   * so a login done inside the live browser persists. Best-effort.
   * Automatic (close-time) capture only: tombstone-aware — if the
   * profile or a domain in it was deleted after this tab opened, the
   * capture is skipped so closing the tab cannot resurrect the
   * deleted logins. Explicit capture (profile/capture route) stays
   * an importBrowserCookies call, as the user's own action. */
  async function captureBrowserProfileFromSession(
    scope: string,
    sessionId: string,
  ): Promise<{ captured: number; error?: string }> {
    try {
      const cookies = await getLiveSessionCookies(sessionId);
      const usable = cookies.filter((c) => typeof c.domain === 'string' && c.domain.length > 0);
      if (usable.length === 0) return { captured: 0 };
      const result = await captureBrowserCookies(scope, usable, getLiveSessionCreatedAtMs(sessionId));
      return { captured: result.imported };
    } catch (err: unknown) {
      return { captured: 0, error: errMsg(err, 'Current browser logins could not be saved.') };
    }
  }
  const profileErrorStatus = (err: unknown): number =>
    err instanceof BrowserProfileError && (err.code === 'BAD_IMPORT' || err.code === 'BAD_DOMAIN') ? 400
      : err instanceof BrowserProfileError && err.code === 'CLOUD_UNAVAILABLE' ? 503
        : 502;

  // --- Live browser tab: proxy to the browser worker's live
  // sessions. The worker key never leaves the server — the frontend only
  // ever sees session ids and frames. ------------------------------------
  // R1 L6 — lightweight worker status for the Browser tab / operator:
  // is the worker configured, and is it reachable right now (one
  // /health ping, either worker — see pingWorker)? No session data, no
  // secrets. Owner-scoped: the operator's browser only.
  app.get('/api/browser/live/status', toAsyncHandler(async (req, res) => {
    if (!isOwnerRequest(req)) {
      return res.status(403).json({ success: false, error: 'Worker status belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
    }
    res.json({ success: true, configured: isWorkerConfigured(), reachable: await pingWorker() });
  }));

  app.post('/api/browser/live/start', toAsyncHandler(async (req, res) => {
    // Pass1 A07-H2 + Pass3 C28-M6: global live-start bound with an
    // owner reserve (non-owners at most 3 of 4 in flight).
    const liveStartOwner = isOwnerRequest(req);
    if (liveStartsInFlight >= 4 || (!liveStartOwner && liveStartsNonOwnerInFlight >= 3)) {
      res.setHeader('Retry-After', '5');
      return res.status(429).json({ success: false, error: 'Too many live browser starts at once — retry in a few seconds.' });
    }
    liveStartsInFlight += 1;
    if (!liveStartOwner) liveStartsNonOwnerInFlight += 1;
    try {
      const body = bodyRecord(req);
      // R2-P2-S08-L7: validate types explicitly — a non-string url
      // used to open a blank tab silently, and Number() coercion
      // turned "360" into a size, true into 1 and 0 into "default".
      // Malformed input is the caller's 400, mirroring the viewport
      // route's strictness for the same fields.
      if (body.url !== undefined && typeof body.url !== 'string') {
        return res.status(400).json({ success: false, error: 'url must be a string' });
      }
      const url = body.url;
      // A01-M2/A28-H3: keyless free-tier callers cannot exhaust
      // the shared live-browser pool (same gate as voice/jobs).
      if (await freeTierOnlyCaller(req)) {
        return res.status(403).json({ success: false, error: 'ফ্রি সার্ভিসে লাইভ ব্রাউজার চলবে না — Keys ট্যাবে নিজের ফ্রি API key যোগ করুন।', code: 'FREE_TIER_DISABLED' });
      }
      const { width, height } = body;
      if ((width === undefined) !== (height === undefined)
        || (width !== undefined && (!Number.isInteger(width) || !Number.isInteger(height)))) {
        return res.status(400).json({ success: false, error: 'width and height must both be integers, or both omitted' });
      }
      // S18-H8: the new live session is owned by the calling pairing
      // (per-pairing tab cap enforced inside startLiveSession).
      // Pass2 B07-M4: disconnect while queued/waking drops the start.
      const startDisconnect = new AbortController();
      const onStartClose = (): void => { if (!res.writableEnded) startDisconnect.abort(); };
      res.on('close', onStartClose);
      let session: Awaited<ReturnType<typeof startLiveSession>>;
      try {
        const startPairingId = resolvePairingId(req);
        const startIdentity = await resolveVerifiedCallerIdentity(req, startPairingId);
        session = await startLiveSession(
          url,
          ownerKeyForPairing(startPairingId),
          { width: width as number | undefined, height: height as number | undefined, signal: startDisconnect.signal, isAdmin: startIdentity.isAdmin },
        );
      } finally {
        res.off('close', onStartClose);
      }
      if (res.destroyed || res.writableEnded) return;
      // Login persistence: inject this identity's saved cookies, then
      // reload the target so it renders signed in (the worker applied
      // its global store at creation; this per-identity profile lands
      // after). Best-effort — a profile problem never blocks the tab.
      const profileScope = await browserProfileScopeForRequest(req);
      const restore = await restoreBrowserProfileIntoSession(profileScope, session.id, url || undefined);
      if (restore.restored > 0 && url) {
        await liveAction(session.id, 'goto', { url }).catch(() => undefined);
      }
      if (res.destroyed || res.writableEnded) return;
      res.json({ success: true, sessionId: session.id, url: session.url, width: session.width, height: session.height, restoredCookies: restore.restored, ...(restore.error ? { profileError: restore.error } : {}), ...(session.createdOnSecondary ? { createdOnSecondary: true } : {}) });
    } catch (err: unknown) {
      // Per-pairing tab cap (S18-H8): a clean 429 with the caller's own
      // cap in the message — not a worker 502.
      if (isLiveTabCapError(err)) {
        res.status(429).json({ success: false, poolFull: true, error: errMsg(err, 'Live browser tab limit reached') });
        return;
      }
      // Pool full (a 5th tab has no context): a clean 429 the Browser tab
      // turns into "close a tab first" instead of a bare worker error.
      if (isPoolFullError(err)) {
        res.status(429).json({ success: false, poolFull: true, error: 'The live browser already has 4 tabs open — close a tab first, then try again.' });
        return;
      }
      // A20 M48: an out-of-range start size is the caller's error (400),
      // not a worker failure (502) — same rule as the viewport route.
      // R2-P1-S08-H1: a non-http(s) start URL is likewise the caller's
      // 400 — it is rejected before any worker call.
      if (/Viewport must be|Live browser URLs must/i.test(errMsg(err))) {
        res.status(400).json({ success: false, error: errMsg(err, 'Failed to start a live browser session') });
        return;
      }
      // Pass3 C07-H1: the cookie-store gate's 403/503 reaches the
      // panel as itself, not a generic worker 502.
      const startErrStatus = (err as { status?: unknown })?.status;
      if (startErrStatus === 403 || startErrStatus === 503) {
        res.status(startErrStatus).json({ success: false, error: errMsg(err, 'Failed to start a live browser session') });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to start a live browser session') });
    } finally {
      liveStartsInFlight -= 1;
      if (!liveStartOwner) liveStartsNonOwnerInFlight -= 1;
    }
  }));

  app.post('/api/browser/live/action', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const sessionId = strVal(body.sessionId);
      const action = strVal(body.action);
      if (!sessionId || !action) return res.status(400).json({ success: false, error: 'sessionId and action are required' });
      // S18-H8: a pairing may only drive a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      // 'pause'/'resume' are NOT worker /action verbs — they go through the
      // worker's dedicated /pause endpoint (Take over / Give back to agent).
      if (action === 'pause' || action === 'resume') {
        const result = await setLiveSessionPaused(sessionId, action === 'pause');
        res.json({ success: true, result: result ?? null });
        return;
      }
      // A20 M43: allowlist + per-verb payload shape — unknown verbs and
      // malformed payloads are 400 here, never forwarded to the worker,
      // and only the verb's known fields reach it.
      const validated = validateLiveAction(action, body);
      if ('error' in validated) {
        return res.status(400).json({ success: false, error: validated.error });
      }
      // Login persistence: a goto to a new host first receives this
      // identity's saved cookies for that host (session ownership was
      // checked above), so the navigation lands signed in.
      if (action === 'goto' && typeof validated.payload.url === 'string') {
        const profileScope = await browserProfileScopeForRequest(req);
        await restoreBrowserProfileIntoSession(profileScope, sessionId, validated.payload.url);
      }
      const result = await liveAction(sessionId, action, validated.payload);
      res.json({ success: true, result: result ?? null });
    } catch (err: unknown) {
      // R2-P3-S08-L2: a goto the SSRF gate refuses is the caller's 400
      // (mirroring live/start), not a worker 502; a busy large-transfer
      // slot is a retryable 429.
      if (/Live browser URLs must/i.test(errMsg(err))) {
        res.status(400).json({ success: false, error: errMsg(err, 'Live browser action failed') });
        return;
      }
      if (isLargeLiveTransferBusyError(err)) {
        res.status(429).json({ success: false, error: errMsg(err, 'Live browser action failed') });
        return;
      }
      // Session gone (idle timeout / 60-min max life / worker restart):
      // the client shows Restore instead of the wake-retry loop.
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      if (pausedResponse(res, err)) return;
      res.status(502).json({ success: false, error: errMsg(err, 'Live browser action failed') });
    }
  }));

  app.post('/api/browser/live/input', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const sessionId = strVal(body.sessionId);
      const event: Record<string, unknown> = { ...body };
      delete event.sessionId;
      if (!sessionId || !event.type) return res.status(400).json({ success: false, error: 'sessionId and event type are required' });
      // S18-H8: a pairing may only type/click in a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      // R1 M5: allowlist + per-type field shape — unknown event types
      // and malformed payloads are 400 here, never forwarded to the
      // worker (same pattern as validateLiveAction on /action).
      const validatedInput = validateLiveInput(event);
      if ('error' in validatedInput) {
        return res.status(400).json({ success: false, error: validatedInput.error });
      }
      await liveInput(sessionId, validatedInput.event);
      res.json({ success: true });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      if (pausedResponse(res, err)) return;
      res.status(502).json({ success: false, error: errMsg(err, 'Live browser input failed') });
    }
  }));

  app.post('/api/browser/live/close', toAsyncHandler(async (req, res) => {
    let sessionId = '';
    try {
      sessionId = strVal(bodyRecord(req).sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: a pairing may only close a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      // Login persistence: capture current cookies BEFORE closing so a
      // login done in this tab survives (ownership checked above).
      // Best-effort — capture failure must never block closing.
      const profileScope = await browserProfileScopeForRequest(req);
      const capture = await captureBrowserProfileFromSession(profileScope, sessionId);
      await closeLiveSession(sessionId);
      unregisterLiveTab(sessionId);
      res.json({ success: true, capturedCookies: capture.captured, ...(capture.error ? { profileError: capture.error } : {}) });
    } catch (err: unknown) {
      // Pass1 A07-L11: close is idempotent — an already-dead tab is
      // the desired end state, not a 502.
      if (isWorkerSessionGoneError(err)) {
        unregisterLiveTab(sessionId);
        res.json({ success: true, sessionGone: true });
        return;
      }
      // R4 S03-L7: a close that 409s while the user has taken over
      // answers the typed pause like the other 11 routes, not a
      // generic 502.
      if (pausedResponse(res, err)) return;
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to close the live browser session') });
    }
  }));

  app.get('/api/browser/live/frame', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = queryStr(req.query.sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: a pairing may only watch a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const frame = await liveReadCoalesced(`frame:${sessionId}`, () => getLiveFrame(sessionId), 250);
      // R1 L5: the worker frame endpoint returns raw JPEG bytes, so it
      // carries no dimensions — the route no longer promises width /
      // height it never fills (the WS screencast path still carries
      // them, and the panel guards on their presence).
      res.json({ success: true, image: frame.image });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to fetch a live browser frame') });
    }
  }));

  // Browser-accuracy Item 1 — aria snapshot: the live page's
  // accessible tree with [ref=eN] markers, so the panel/agent can
  // click an element by stable id instead of coordinates. Mirrors
  // GET /frame above: same S18-H8 owner check, same session-gone 502.
  // An older worker without the snapshot route answers 404, surfaced
  // as a plain 502 — the caller degrades to coordinates.
  app.get('/api/browser/live/snapshot', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = queryStr(req.query.sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: a pairing may only watch a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const snapshot = await liveReadCoalesced(`snapshot:${sessionId}`, () => getLiveSnapshot(sessionId));
      // Pass1 A07-L12: cap at the HTTP layer (worker body already
      // capped; the panel gets a truncation flag, not 256 KB).
      const aria = typeof snapshot.ariaSnapshot === 'string' ? snapshot.ariaSnapshot : '';
      res.json({
        success: true,
        ...snapshot,
        ariaSnapshot: aria.slice(0, 64_000),
        ...(aria.length > 64_000 ? { truncated: true } : {}),
      });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to fetch a live browser snapshot') });
    }
  }));

  // Phase 2 — navigation history: where one live tab sits in its
  // history (canGoBack/canGoForward for the back/forward buttons, plus
  // the current URL so the URL bar stays in step with link clicks).
  // Read-only on the worker, so it answers even while the session is
  // paused. A gone session answers sessionGone:true — the client shows
  // Restore, not the wake-retry loop.
  app.get('/api/browser/live/history', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = queryStr(req.query.sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: navigation history is that session's browsing — a
      // pairing may only read a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const history = await getLiveHistory(sessionId);
      res.json({ success: true, ...history });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to fetch live browser history') });
    }
  }));

  // Phase 2 — background-tab keep-alive: the panel reports every live
  // tab it still has open (active + background) and the server touches
  // each with one frame per 5 min so background tabs don't idle-die
  // after 10 min. Bounded: entries the client stops reporting expire
  // after 10 min, and the per-session touch stops after 3 failures.
  // Cost: ~12 tiny frame fetches per open tab per hour; the Render
  // instance is already awake while any tab streams, so background
  // tabs add no extra instance-hours.
  // (sync handler — registerLiveTabs is synchronous, so no
  // toAsyncHandler wrapper is needed; the try/catch covers failures.)
  app.post('/api/browser/live/keepalive', (req, res) => {
    try {
      const body = bodyRecord(req);
      const ids = Array.isArray(body.sessionIds)
        ? body.sessionIds.filter((id): id is string => typeof id === 'string' && id.length <= 128).slice(0, 16)
        : [];
      // S18-H8: a pairing may only keep alive its own live sessions —
      // foreign ids are dropped, never registered.
      const owner = ownerKeyForPairing(resolvePairingId(req));
      const ownIds = [...new Set(ids.filter((id) => canAccessLiveSession(id, owner)))];
      // S03-L2 (R1) + R2-P2-S08-L4: keptAlive is the ACCEPTED count
      // registerLiveTabs returns for this owner — reporting ownIds
      // .length claimed success for tabs the cap silently dropped,
      // which then idle-died despite the success response.
      res.json({ success: true, keptAlive: registerLiveTabs(ownIds, { ownerKey: owner }) });
    } catch (err: unknown) {
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to register live tab keep-alive') });
    }
  });

  // Phase 3 — input parity routes. Find / copy-text run through the
  // worker's `evaluate` action (an agent action — rejected 409 while the
  // session is paused, i.e. while the user has taken over; the panel
  // shows that plainly). Upload / downloads are NOT pause-gated on the
  // worker: upload is the user's own file from the Browser tab (the
  // agent has no upload tool) and downloads are read-only, like history.
  app.post('/api/browser/live/find', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const sessionId = strVal(body.sessionId);
      const query = strVal(body.query);
      const index = Math.min(10_000, Math.max(0, Math.floor(Number(body.index) || 0)));
      if (!sessionId || !query) return res.status(400).json({ success: false, error: 'sessionId and query are required' });
      // S18-H8: find reads that session's page — a pairing may only
      // search a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const found = await liveFindText(sessionId, query, index);
      res.json({ success: true, ...found });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      if (pausedResponse(res, err)) return;
      res.status(502).json({ success: false, error: errMsg(err, 'Live browser find failed') });
    }
  }));

  app.post('/api/browser/live/find-clear', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = strVal(bodyRecord(req).sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: same owner check as /find.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      await liveClearFind(sessionId);
      res.json({ success: true });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      if (pausedResponse(res, err)) return;
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to clear the live browser find') });
    }
  }));

  app.get('/api/browser/live/text', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = queryStr(req.query.sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: page text is that session's browsing — a pairing may
      // only read a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const page = await liveReadCoalesced(`text:${sessionId}`, () => livePageText(sessionId));
      res.json({ success: true, ...page });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      if (pausedResponse(res, err)) return;
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to read live browser page text') });
    }
  }));

  app.post('/api/browser/live/upload', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const sessionId = strVal(body.sessionId);
      const fileName = strVal(body.fileName);
      const base64 = strVal(body.base64);
      if (!sessionId || !fileName || !base64) return res.status(400).json({ success: false, error: 'sessionId, fileName and base64 are required' });
      if (fileName.length > 255 || strVal(body.mimeType).length > 128 || strVal(body.selector).length > 2000) {
        return res.status(400).json({ success: false, error: 'fileName, mimeType or selector is too long' });
      }
      // S18-H8: an upload lands a file on that session's page — a
      // pairing may only upload to a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      // Reject oversize files before the worker ever sees them — the
      // worker's express.json limit is 1 MB and the cap is 500 KB.
      // R2-P1-S08-L1: use the padding-correct helper, as the worker
      // does — the old floor(len*3/4) rejected an exactly-at-cap file.
      // R2-P2-S08-L8: shape before size — invalid base64 used to size
      // as a passing (even negative) byte count and fail on the worker.
      if (!isValidBase64(base64)) {
        return res.status(400).json({ success: false, error: 'base64 is not valid base64 data' });
      }
      if (base64DecodedByteLength(base64) > MAX_LIVE_UPLOAD_BYTES) {
        return res.status(413).json({ success: false, error: 'File is too large — live-tab uploads are capped at 500 KB.' });
      }
      const result = await uploadLiveFile(sessionId, {
        fileName,
        mimeType: strVal(body.mimeType) || 'application/octet-stream',
        base64,
        selector: strVal(body.selector) || undefined,
      });
      res.json({ success: true, ...result });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      if (pausedResponse(res, err)) return;
      res.status(502).json({ success: false, error: errMsg(err, 'Live browser upload failed') });
    }
  }));

  app.get('/api/browser/live/downloads', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = queryStr(req.query.sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: downloads are that session's files — a pairing may only
      // list a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const downloads = await listLiveDownloads(sessionId);
      res.json({ success: true, downloads });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to list live browser downloads') });
    }
  }));

  app.get('/api/browser/live/downloads/:downloadId', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = queryStr(req.query.sessionId);
      const downloadId = strVal(req.params.downloadId);
      if (!sessionId || !downloadId) return res.status(400).json({ success: false, error: 'sessionId and downloadId are required' });
      // S18-H8: same owner check as the downloads list.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      // R2-P3-S08-L4: if the client disconnects while queued/running,
      // drop/abort the transfer instead of holding the single
      // large-transfer slot for a caller that already left.
      const downloadAbort = new AbortController();
      res.on('close', () => { downloadAbort.abort(); });
      // RAM S12: the send runs inside the large-transfer slot and is
      // awaited to finish/close, so a slow client retains its copy
      // under the slot instead of beside the next transfer.
      await getLiveDownload(sessionId, downloadId, downloadAbort.signal, async (file) => {
        // R2-P2-S08-L2: the file name comes from the worker's id-keyed
        // lookup (never a user path) and may be non-ASCII (a Bengali
        // filename) — RFC 5987 disposition + token-shaped mime, so
        // setHeader can never throw ERR_INVALID_CHAR into a 502.
        res.setHeader('Content-Type', safeDownloadMimeType(file.mimeType));
        res.setHeader('Content-Disposition', contentDispositionAttachment(file.fileName));
        res.setHeader('Content-Length', String(file.bytes.length));
        await sendBytesAndWaitForDone(res, file.bytes);
      });
    } catch (err: unknown) {
      // R2-P3-S08-L2/L4: queue-full is a retryable 429, not a 502; a
      // client that already disconnected gets no response at all.
      if (isLargeLiveTransferBusyError(err)) {
        res.status(429).json({ success: false, error: errMsg(err, 'Failed to fetch the live browser download') });
        return;
      }
      if (res.destroyed || res.writableEnded) return;
      // S03-M1 (R1): a missing download id is a plain 404, never
      // sessionGone — the session is alive, only the file is gone.
      if (isDownloadNotFoundError(err)) {
        res.status(404).json({ success: false, error: 'Download not found' });
        return;
      }
      // A20 H20: an over-cap download is the caller's 413, not a 502.
      if (err instanceof Error && /exceeds the .* MB cap/.test(err.message)) {
        res.status(413).json({ success: false, error: errMsg(err) });
        return;
      }
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to fetch the live browser download') });
    }
  }));

  // Phase 4 — per-session cookie proxy: the worker already harvests /
  // injects one live session's cookies (GET/POST /api/live/:id/cookies);
  // the site proxies them so the agent and the panel share the session's
  // cookies. GET returns the session's cookie VALUES to the owning
  // pairing only (its own signed-in session — same authenticated
  // channel as job responses, which also carry cookies); a foreign
  // pairing gets 403 before the worker is touched.
  app.get('/api/browser/live/:sessionId/cookies', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = strVal(req.params.sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // Pass1 A07-C1: cookie VALUES are owner-only, always — a
      // non-owner who legitimately opened a session (own keys) still
      // never receives the stored sign-in's values.
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ success: false, code: 'COOKIE_VALUES_OWNER_ONLY', error: 'Cookie values belong to the owner.' });
      }
      // S18-H8: cookies are that session's signed-in identity — a
      // pairing may only harvest a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const cookies = await getLiveSessionCookies(sessionId);
      res.json({ success: true, sessionId, count: cookies.length, cookies });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to read live browser cookies') });
    }
  }));

  app.post('/api/browser/live/:sessionId/cookies', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = strVal(req.params.sessionId);
      const cookies = bodyRecord(req).cookies;
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      if (!Array.isArray(cookies) || cookies.length === 0) {
        return res.status(400).json({ success: false, error: 'cookies (a non-empty array) is required' });
      }
      if (cookies.length > 1000) {
        return res.status(400).json({ success: false, error: 'Too many cookies — at most 1000 at once.' });
      }
      // R3 S03-L8: per-entry shape check (string name/value, 8 KB
      // per-value cap) — malformed entries are refused here, not
      // forwarded to the worker to be silently skipped.
      const shapeError = validateLiveSessionCookies(cookies);
      if (shapeError) {
        return res.status(400).json({ success: false, error: shapeError });
      }
      // S18-H8: injecting cookies signs the session in as someone — a
      // pairing may only inject into a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const result = await setLiveSessionCookies(sessionId, cookies as Array<{ name: string; value: string; domain?: string; path?: string }>);
      res.json({ success: true, sessionId, ...result });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      // R4 S03-L7: a cookie inject that 409s while the user has taken
      // over answers the typed pause like the other 11 routes.
      if (pausedResponse(res, err)) return;
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to set live browser cookies') });
    }
  }));

  // Phase 5 — popups + permission prompts. Popups: the worker adopts a
  // window.open / target=_blank page as its own live session (same
  // context — no pool context spent); the panel lists them and adopts
  // one as a tab (ownership registered under the opener's owner, tab
  // cap applies — a full cap answers 429 and the popup stays listed).
  // Permissions: the worker holds the page's geolocation / camera /
  // mic / notification calls until the user answers; the panel lists
  // the waiting requests and sends the Allow/Deny decision. The list
  // routes are read-only (answer even while paused, like history);
  // deciding is the user's own action (like /input and /upload — NOT
  // pause-gated), and the agent never decides.
  app.get('/api/browser/live/popups', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = queryStr(req.query.sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: popups are that session's browsing — a pairing may only
      // list a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const popups = await listLivePopups(sessionId);
      res.json({ success: true, sessionId, popups: Array.isArray(popups) ? popups.slice(0, 50) : popups });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to list live browser popups') });
    }
  }));

  app.post('/api/browser/live/popups', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const sessionId = strVal(body.sessionId);
      const popupSessionId = strVal(body.popupSessionId);
      if (!sessionId || !popupSessionId) return res.status(400).json({ success: false, error: 'sessionId and popupSessionId are required' });
      // S18-H8: only the opener's owner may adopt its popup.
      const owner = ownerKeyForPairing(resolvePairingId(req));
      if (!canAccessLiveSession(sessionId, owner)) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const adoptIdentity = await resolveVerifiedCallerIdentity(req, resolvePairingId(req));
      const adopted = await adoptLiveSession(popupSessionId, sessionId, owner, { isAdmin: adoptIdentity.isAdmin });
      // R3 L-2: forward the opener's secondary flag — a popup adopted
      // from a secondary opener runs on the secondary, and the panel
      // needs the flag to show the saved-sign-in banner for it.
      res.json({ success: true, sessionId: adopted.id, url: adopted.url, ...(adopted.createdOnSecondary ? { createdOnSecondary: true } : {}) });
    } catch (err: unknown) {
      // Per-pairing tab cap (S18-H8): a clean 429 with the caller's own
      // cap in the message — the popup stays listed for a later retry.
      if (isLiveTabCapError(err)) {
        res.status(429).json({ success: false, poolFull: true, error: errMsg(err, 'Live browser tab limit reached') });
        return;
      }
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to adopt the live browser popup') });
    }
  }));

  app.get('/api/browser/live/permissions', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = queryStr(req.query.sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: permission requests are that session's browsing — a
      // pairing may only read a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const permissions = await listLivePermissions(sessionId);
      res.json({ success: true, sessionId, permissions: Array.isArray(permissions) ? permissions.slice(0, 50) : permissions });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to list live browser permissions') });
    }
  }));

  app.post('/api/browser/live/permissions', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const sessionId = strVal(body.sessionId);
      const requestId = strVal(body.requestId);
      const allow = body.allow;
      if (!sessionId || !requestId) return res.status(400).json({ success: false, error: 'sessionId and requestId are required' });
      if (typeof allow !== 'boolean') return res.status(400).json({ success: false, error: 'allow (boolean) is required' });
      // S18-H8: answering a permission grants it to that session's page
      // — a pairing may only decide for a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const result = await decideLivePermission(sessionId, requestId, allow);
      res.json({ success: true, sessionId, ...result });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to answer the live browser permission') });
    }
  }));

  // Phase 6 — polish routes. Reader / translate / PDF / viewport /
  // ad-block. All five go through the worker's action verbs (reader
  // via evaluate), so they share Phase 3's pause-gating: while the
  // user has taken over, the worker rejects them 409 and the panel
  // says "Paused while you drive" instead of failing silently. The
  // pause contract is NOT weakened — no user-bypass flag anywhere.
  app.get('/api/browser/live/reader', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = queryStr(req.query.sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: the article is that session's browsing — a pairing
      // may only read a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const reader = await liveReaderText(sessionId);
      res.json({ success: true, ...reader });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      if (pausedResponse(res, err)) return;
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to read the live browser page as an article') });
    }
  }));

  app.post('/api/browser/live/translate', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const sessionId = strVal(body.sessionId);
      const targetLang = normalizeTranslateLang(body.target_lang ?? body.targetLang);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: the page text is that session's browsing — a pairing
      // may only translate a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const translated = await runWithTurnIdentity(
        { ownerKey: ownerKeyForPairing(resolvePairingId(req)), isOwnerOrAdmin: isOwnerRequest(req) },
        () => translateLivePage(sessionId, targetLang),
      );
      res.json({ success: true, ...translated });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      if (pausedResponse(res, err)) return;
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to translate the live browser page') });
    }
  }));

  app.get('/api/browser/live/pdf', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = queryStr(req.query.sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: the PDF is that session's page — a pairing may only
      // print a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      // R2-P3-S08-L4: client-disconnect signal, as on the download route.
      const pdfAbort = new AbortController();
      res.on('close', () => { pdfAbort.abort(); });
      // RAM S12: send inside the large-transfer slot, awaited to
      // finish/close (see the download route).
      await livePagePdf(sessionId, pdfAbort.signal, async (pdf) => {
        // The file name comes from the page's own host (never a user
        // path) — strip anything that is not a hostname character so it
        // cannot break the header.
        let host = 'page';
        try {
          const parsed = new URL(pdf.url || '');
          if (parsed.hostname) host = parsed.hostname.replace(/^www\./, '');
        } catch { /* fall through with 'page' */ }
        const safeName = `${host.replace(/[^A-Za-z0-9.-]/g, '-') || 'page'}.pdf`;
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        res.setHeader('Content-Length', String(pdf.bytes.length));
        await sendBytesAndWaitForDone(res, pdf.bytes);
      });
    } catch (err: unknown) {
      // R2-P3-S08-L2/L4: queue-full 429 (not 502); disconnected client
      // gets no response.
      if (isLargeLiveTransferBusyError(err)) {
        res.status(429).json({ success: false, error: errMsg(err, 'Failed to print the live browser page as PDF') });
        return;
      }
      if (res.destroyed || res.writableEnded) return;
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      if (pausedResponse(res, err)) return;
      // A20 H20: an over-cap PDF is the caller's 413, not a 502.
      if (err instanceof Error && /exceeds the .* MB cap/.test(err.message)) {
        res.status(413).json({ success: false, error: errMsg(err) });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to print the live browser page as PDF') });
    }
  }));

  app.post('/api/browser/live/viewport', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const sessionId = strVal(body.sessionId);
      const preset = strVal(body.preset).toLowerCase();
      const width = Number(body.width);
      const height = Number(body.height);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      // S18-H8: the viewport is that session's page — a pairing may
      // only resize a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      let w = DESKTOP_VIEWPORT.width;
      let h = DESKTOP_VIEWPORT.height;
      let deviceMode: 'desktop' | 'mobile' | null = null;
      // S03-L5 (R1): a half-specified size (width without height or vice
      // versa) used to fail silently back to desktop — it is a client
      // error now, not a silent fallback.
      if ((Number.isFinite(width) && !Number.isFinite(height)) || (!Number.isFinite(width) && Number.isFinite(height))) {
        return res.status(400).json({ success: false, error: 'Pass width and height together (or use preset "mobile" / "desktop").' });
      }
      if (Number.isFinite(width) && Number.isFinite(height)) {
        w = Math.trunc(width);
        h = Math.trunc(height);
      } else if (preset === 'mobile') {
        w = MOBILE_VIEWPORT.width;
        h = MOBILE_VIEWPORT.height;
        deviceMode = 'mobile';
      } else if (preset === 'desktop' || preset === '') {
        w = DESKTOP_VIEWPORT.width;
        h = DESKTOP_VIEWPORT.height;
        deviceMode = 'desktop';
      } else {
        return res.status(400).json({ success: false, error: 'preset must be "mobile" or "desktop" (or pass width + height).' });
      }
      // A preset is a device-mode switch (viewport + user agent +
      // touch; uaApplied says honestly whether the worker applied
      // the UA). A custom size stays a plain resize.
      const applied = deviceMode
        ? await liveSetDeviceMode(sessionId, deviceMode)
        : await liveSetViewport(sessionId, w, h);
      res.json({ success: true, ...applied });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      if (pausedResponse(res, err)) return;
      // S03-L5 (R1): an out-of-range size is the caller's error (400),
      // not a worker failure (502).
      if (/Viewport must be/i.test(errMsg(err))) {
        res.status(400).json({ success: false, error: errMsg(err, 'Failed to change the live browser viewport') });
        return;
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to change the live browser viewport') });
    }
  }));

  app.post('/api/browser/live/adblock', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const sessionId = strVal(body.sessionId);
      const enabled = body.enabled;
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      if (typeof enabled !== 'boolean') return res.status(400).json({ success: false, error: 'enabled (boolean) is required' });
      // S18-H8: ad-blocking changes what that session's page loads —
      // a pairing may only toggle it for a live session it opened.
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const result = await liveSetAdBlock(sessionId, enabled);
      res.json({ success: true, sessionId, ...result });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      if (pausedResponse(res, err)) return;
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to toggle live browser ad-blocking') });
    }
  }));

  // Third-party cookies toggle (per tab, default off/safe): some
  // sign-in / embedded flows need them; enabling allows cross-site
  // tracking inside that tab only. Owner-checked like adblock.
  app.post('/api/browser/live/third-party-cookies', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const sessionId = strVal(body.sessionId);
      const enabled = body.enabled;
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      if (typeof enabled !== 'boolean') return res.status(400).json({ success: false, error: 'enabled (boolean) is required' });
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const result = await liveSetThirdPartyCookies(sessionId, enabled);
      res.json({ success: true, sessionId, ...result });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
        return;
      }
      if (pausedResponse(res, err)) return;
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to toggle live browser third-party cookies') });
    }
  }));

  // SSE screencast relay: polls the worker's frame endpoint (~2 fps) and
  // pushes data-URL frames to the Browser tab. Polling keeps this working
  // even if the worker's own WS/SSE screencast is unavailable.
  app.get('/api/browser/live/stream', toAsyncHandler(async (req, res) => {
    const sessionId = queryStr(req.query.sessionId);
    if (!sessionId) {
      res.status(400).json({ success: false, error: 'sessionId is required' });
      return;
    }
    // S18-H8: a pairing may only watch a live session it opened.
    const streamOwner = ownerKeyForPairing(resolvePairingId(req));
    if (!canAccessLiveSession(sessionId, streamOwner)) {
      res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      return;
    }
    // Render Free worker sleeps after 15 min idle: wait for it to wake
    // (up to 60 s) before the first frame attempt, so a cold start shows
    // "waking up" in the Browser tab instead of an instant stream error.
    // If it never wakes, fall through — the frame failures below surface
    // the error, and the client retries with backoff. The close listener
    // goes on first so a client that leaves during the wait is noticed.
    const streamState = { closed: false };
    // R2P2-S22-L4: only the request that actually acquired the slot
    // may release it. The old close handler released unconditionally,
    // so a duplicate stream closing during the wake wait (or refused
    // 429 below) freed the FIRST stream's slot and the one-stream cap
    // was bypassable by opening and closing a duplicate.
    let slotAcquired = false;
    res.on('close', () => { streamState.closed = true; if (slotAcquired) releaseLiveStreamSlot(streamOwner, sessionId, 'sse'); });
    await waitForWorkerReady(60000);
    // Client left while the worker was waking: don't start a stream on
    // a dead response.
    if (res.destroyed || streamState.closed) return;
    // R1 L3: the stream slot is taken AFTER the wake wait, not before
    // — holding it during the 60 s wake 429'd a second window for a
    // stream that had no frames flowing yet. One SSE stream per
    // (pairing, session) still applies once frames flow; a second
    // stream for the same tab is 429 instead of doubling frame-fetch
    // load on the shared worker pool. Released on stream close.
    if (!acquireLiveStreamSlot(streamOwner, sessionId, 'sse')) {
      res.status(429).json({ success: false, error: 'This live tab already has a stream open in another window.' });
      return;
    }
    slotAcquired = true;
    // Client left in the same tick the slot was taken: hand it back
    // instead of holding it for a dead response.
    if (res.destroyed || streamState.closed) {
      if (slotAcquired) releaseLiveStreamSlot(streamOwner, sessionId, 'sse');
      slotAcquired = false;
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'keep-alive');
    const state = { closed: false, inFlight: false, failures: 0, lastFrameKey: '', lastWriteAtMs: Date.now() };
    // R-HIGH-2: the 600 ms interval could overlap getLiveFrame calls
    // (slow worker → concurrent frames, out-of-order writes, writes after
    // the client disconnected). One frame in flight at a time, and every
    // write re-checks that the response is still open.
    const isClosed = (): boolean => state.closed || res.writableEnded;
    const sendFrame = async (): Promise<void> => {
      if (state.closed || state.inFlight) return;
      // R2-P2-S08-M3 (owns deduped S18-M6): backpressure — a slow/
      // stalled panel client must not make the server queue ~6.7 MB
      // frames unboundedly on the 512 MB instance. Frames are
      // replaceable: skip this tick (and the worker fetch) while the
      // socket is backed up; the next tick supersedes it.
      if (res.writableLength > 8 * 1024 * 1024) return;
      state.inFlight = true;
      try {
        const frame = await getLiveFrame(sessionId);
        state.failures = 0;
        if (isClosed()) return;
        // Pass1 A07-L13: identical frames are not re-sent (a static
        // page re-sent ~6.7 MB every 600 ms); a comment heartbeat
        // every ~15 s keeps proxies/clients aware the stream lives.
        const image = typeof frame.image === 'string' ? frame.image : '';
        // Pass3 C07-L7: hash the FULL frame — length+edges let a
        // changed middle (typed text, a dialog) read as identical.
        const frameKey = crypto.createHash('sha256').update(image).digest('hex');
        if (frameKey === state.lastFrameKey) {
          // Pass2 B07-M3: heartbeat as a DATA event the panel can
          // see (comment heartbeats never reach onmessage, so a
          // static page read as 'stalled' after 10 s).
          if (Date.now() - state.lastWriteAtMs > 5_000) {
            state.lastWriteAtMs = Date.now();
            res.write(`data: ${JSON.stringify({ type: 'heartbeat' })}\n\n`);
          }
          return;
        }
        state.lastFrameKey = frameKey;
        state.lastWriteAtMs = Date.now();
        // R1 L5: no width/height — the frame fetch returns raw JPEG
        // bytes with no dimensions (see the /frame route).
        res.write(`data: ${JSON.stringify({ type: 'frame', image: frame.image })}\n\n`);
      } catch (err: unknown) {
        if (isClosed()) return;
        state.failures++;
        // Session gone (idle timeout / 60-min max life / worker
        // restart): the client shows Restore — no point retrying
        // frames for a dead session, so end the stream at once.
        if (isWorkerSessionGoneError(err)) {
          res.write(`data: ${JSON.stringify({ type: 'error', sessionGone: true, error: errMsg(err, 'Live browser session is gone') })}\n\n`);
          clearInterval(timer);
          res.end();
          return;
        }
        if (state.failures >= 5) {
          res.write(`data: ${JSON.stringify({ type: 'error', error: errMsg(err, 'Live browser frame unavailable') })}\n\n`);
          clearInterval(timer);
          res.end();
        }
      } finally {
        state.inFlight = false;
      }
    };
    const timer = setInterval(() => { void sendFrame(); }, 600);
    timer.unref();
    // Pass3 C07-L7: heartbeat from its own timer — frame-fetch
    // failures used to starve it and proxies killed the stream.
    const heartbeatTimer = setInterval(() => {
      if (isClosed()) return;
      if (Date.now() - state.lastWriteAtMs > 5_000 && res.writableLength <= 8 * 1024 * 1024) {
        state.lastWriteAtMs = Date.now();
        res.write(`data: ${JSON.stringify({ type: 'heartbeat' })}\n\n`);
      }
    }, 5_000);
    heartbeatTimer.unref();
    // Pass3 C07-M2: periodic revocation/gate recheck — a stream
    // opened before revoke/key-removal used to run indefinitely.
    const recheckTimer = setInterval(() => {
      void (async () => {
        if (isClosed()) return;
        const pairingId = resolvePairingId(req);
        const stillAllowed = isOwnerRequest(req)
          || (pairingId !== null && isPairingRegistered(pairingId) && !isPairingRevoked(pairingId)
            && canAccessLiveSession(sessionId, streamOwner)
            && (await ownKeyGateVerdict(req)) === 'allow');
        if (!stillAllowed && !isClosed()) {
          try { res.write(`data: ${JSON.stringify({ type: 'error', error: 'Live browser access was revoked.' })}\n\n`); } catch { /* gone */ }
          endStream();
        }
      })().catch(() => undefined);
    }, 30_000);
    recheckTimer.unref();
    const endStream = (): void => {
      state.closed = true;
      clearInterval(timer);
      clearInterval(heartbeatTimer);
      clearInterval(recheckTimer);
      const set = liveSseStreams.get(streamOwner);
      if (set) { set.delete(endStream); if (set.size === 0) liveSseStreams.delete(streamOwner); }
      if (slotAcquired) { releaseLiveStreamSlot(streamOwner, sessionId, 'sse'); slotAcquired = false; }
      try { res.end(); } catch { /* already gone */ }
    };
    if (!liveSseStreams.has(streamOwner)) liveSseStreams.set(streamOwner, new Set());
    liveSseStreams.get(streamOwner)?.add(endStream);
    res.on('close', () => { endStream(); });
    res.on('error', () => { /* client gone — 'close' handles teardown */ });
    await sendFrame();
  }));

  // --- Google sign-in cookies for the live browser: the user signs in to
  // Google in his own Chrome, exports cookies.txt ("Get cookies.txt
  // LOCALLY"), and imports it here. The site proxies to the worker — the
  // worker key never reaches the client, and cookie VALUES are never
  // logged or returned (status = counts/domains only). The worker may
  // not have the endpoint yet if its deploy is still pending — a 404
  // from the worker becomes a plain "deploy pending" message, not a
  // stack trace. ---------------------------------------------------------
  const googleCookiesPending = 'The browser worker does not support cookie import yet — its deploy is still pending. Try again after the worker redeploys.';
  // S03-H1 / S01 H-3 (R1): the cookie stores are global on the worker —
  // the worker applies them to EVERY new live session before navigation.
  // Only the store's owner may read/import/clear them: a second pairing
  // must never import its own cookies into the owner's tabs or delete
  // the owner's stored sign-in. (Per-pairing worker stores do not
  // exist yet — this site-side allow-list is the fix until they do.)
  // S03-M2 (R2): the R1 gate was legacy-only, which over-blocked — the
  // owner's own second browser (paired after Feature B) got 403 on its
  // own import. Now the owner passes (a recorded owner pairing), and
  // a paired browser passes when it owns the store (first importer —
  // see canAccessCookieStore in browserWorker.ts) or is an owner
  // pairing importing into a store nobody has claimed yet (R1 M4:
  // first-claim is owner-only — a non-owner first import is refused,
  // so a second pairing can never claim an empty store). Any other
  // pairing gets an honest 403. R3 S01 C-1: a request with NO pairing cookie is never
  // the owner — the old "legacy always passes" rule let any paired
  // caller import its own cookies into the owner's tabs (or delete
  // the owner's stored sign-in) by dropping the cookie. A cookie-less
  // browser must pair first (POST /api/auth/pair), which registers
  // its pairing id; the owner's first pair claims ownership.
  // (SERVER LOCK REMOVED 2026-12-05: pairing via the token cannot
  // succeed anymore — a cookie-less browser gains owner access only
  // by adoption from an owner browser.)
  // R3 S03-H1/M1/L6: the claim is now PER STORE (google and site are
  // independent worker buckets — deleting one releases only that
  // store's claim) and DURABLE in Firestore (R4 S03-H1/H2 — the
  // data/cookie-store-owners.json file is only the offline fallback),
  // so a redeploy never resets a store to "unclaimed". Every handler
  // first loads the durable record (ensureCookieStoreClaimsReady)
  // BEFORE any gate/seal decision. POST/DELETE seal the store
  // (sealCookieStoreIfOccupied): a store that already holds cookies
  // but has no recorded claim is owned-by-unknown, and no non-owner
  // pairing may touch it — but a status GET NEVER seals (R4 S03-M3:
  // merely opening the cookie panel must not seal a store out from
  // under its first importer). POST claims the store BEFORE the worker
  // import and rolls the claim back if the import fails, so two
  // concurrent first imports cannot both pass the gate; the claim is
  // flushed to Firestore before the response, so it survives the next
  // redeploy. An owner pairing may reclaim an unknown-sealed store by
  // importing into it (R4 S03-M4 — the dead legacy-reclaim path is
  // removed; see browserWorker.ts).
  // Merged R3: per-store claims AND the owner/403 logic — the owner
  // pairing passes, a cookie-less caller 403s with
  // OWNER_PAIRING_REQUIRED, and any other pairing must own the store.
  // (An unknown-sealed store can no longer be reclaimed by a direct
  // import — the owner deletes it first, which releases the claim —
  // or reclaims it by importing as an owner pairing.)
  // R4 S03 (403 wording): the two 403s below say WHAT happened and
  // WHAT TO DO. A store sealed as 'unknown' holds cookies whose owner
  // record was lost (saved before ownership tracking, or before a
  // site update) — the old "belong to the owner" text blamed
  // ownership for that case and told the owner nothing useful.
  const sealedStoreMessage = 'These stored sign-in cookies were saved before this site kept ownership records, so the site no longer knows which browser imported them. The owner\u2019s browser can clear them and re-import its cookies.txt — keep that cookies.txt export, because clearing deletes the only stored copy of the sign-in.';
  const foreignStoreMessage = 'Stored sign-in cookies belong to the owner. Only the browser that first imported them — or the owner\u2019s browser — can read or change them. The owner can adopt this browser from Settings → Paired browsers on an owner browser.';
  const forbidNonLegacyCookieStore = (req: Request, res: Response, store: 'google' | 'site'): boolean => {
    if (isOwnerRequest(req)) return false;
    const pairingId = resolvePairingId(req);
    if (!pairingId) {
      res.status(403).json({ success: false, error: 'Pair this browser first — stored sign-in cookies need a pairing. Settings → Pair this browser.', code: OWNER_PAIRING_REQUIRED_CODE });
      return true;
    }
    if (!canAccessCookieStore(store, ownerKeyForPairing(pairingId), { forImport: req.method === 'POST' })) {
      // R4 S05 H1: this browser IS paired, so "Pair this browser" would
      // be a dead end -- pairing again changes nothing. The remedy is
      // adopting this browser from an owner browser (or the owner
      // deleting the store first, which releases its claim), so the
      // foreign-store message says that instead of sending the user back
      // to the pair button. An unknown-sealed store gets the sealed-store
      // message instead (R4 S03 honest 403s).
      const message = getCookieStoreOwner(store) === 'unknown' ? sealedStoreMessage : foreignStoreMessage;
      res.status(403).json({ success: false, error: message });
      return true;
    }
    return false;
  };
  // Pass1 A07-M3: per-store mutex around seal+gate+claim+worker
  // write+flush — concurrent import/delete used to interleave claim
  // and worker state (delete releasing a claim under a landing
  // import, two imports disagreeing whose cookies survived).
  const cookieStoreMutexes = new Map<string, Promise<unknown>>();
  function runCookieStoreExclusive<T>(store: 'google' | 'site', fn: () => Promise<T>): Promise<T> {
    const prior = cookieStoreMutexes.get(store) ?? Promise.resolve();
    const run = prior.then(fn, fn);
    cookieStoreMutexes.set(store, run.catch(() => undefined));
    return run;
  }
  app.get('/api/browser/live/profile', toAsyncHandler(async (req, res) => {
    try {
      const status = await getBrowserProfileStatus(await browserProfileScopeForRequest(req));
      res.json({ success: true, ...status });
    } catch (err: unknown) {
      res.status(profileErrorStatus(err)).json({ success: false, error: errMsg(err, 'Failed to read saved browser logins') });
    }
  }));

  app.post('/api/browser/live/profile/import', toAsyncHandler(async (req, res) => {
    try {
      const cookiesText = bodyRecord(req).cookiesText;
      if (!cookiesText || typeof cookiesText !== 'string' || !cookiesText.trim()) {
        return res.status(400).json({ success: false, error: 'Paste or choose a cookies.txt file first.' });
      }
      // Same cap as the google/site cookie imports.
      if (cookiesText.length > 200_000) {
        return res.status(400).json({ success: false, error: 'That file is too large to be a cookie export.' });
      }
      const result = await importBrowserCookieText(await browserProfileScopeForRequest(req), cookiesText);
      res.json({ success: true, imported: result.imported, skippedExpired: result.skippedExpired, skippedInvalid: result.skippedInvalid, prunedOverCap: result.prunedOverCap, ...result.status });
    } catch (err: unknown) {
      res.status(profileErrorStatus(err)).json({ success: false, error: errMsg(err, 'Failed to import browser logins') });
    }
  }));

  // Save the CURRENT live session's logins without closing the tab.
  // Ownership-checked like every other session route: a pairing can
  // only capture a session it opened, into its own profile.
  app.post('/api/browser/live/profile/capture', toAsyncHandler(async (req, res) => {
    try {
      const sessionId = strVal(bodyRecord(req).sessionId);
      if (!sessionId) return res.status(400).json({ success: false, error: 'sessionId is required' });
      if (!canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ success: false, error: 'এই লাইভ ব্রাউজার সেশনটি অন্য ব্রাউজারের — নিজের ব্রাউজার থেকে আবার খুলুন।' });
      }
      const scope = await browserProfileScopeForRequest(req);
      const cookies = await getLiveSessionCookies(sessionId);
      const usable = cookies.filter((c) => typeof c.domain === 'string' && c.domain.length > 0);
      const result = await importBrowserCookies(scope, usable);
      res.json({ success: true, capturedCookies: result.imported, skippedExpired: result.skippedExpired, skippedInvalid: result.skippedInvalid, prunedOverCap: result.prunedOverCap, ...result.status });
    } catch (err: unknown) {
      if (isWorkerSessionGoneError(err)) {
        return res.status(502).json({ success: false, sessionGone: true, error: errMsg(err, 'Live browser session is gone') });
      }
      res.status(profileErrorStatus(err)).json({ success: false, error: errMsg(err, 'Failed to save current browser logins') });
    }
  }));

  app.delete('/api/browser/live/profile', toAsyncHandler(async (req, res) => {
    try {
      const domain = queryStr(req.query.domain) || strVal(bodyRecord(req).domain);
      const status = await deleteBrowserProfile(await browserProfileScopeForRequest(req), domain || undefined);
      res.json({ success: true, ...status });
    } catch (err: unknown) {
      res.status(profileErrorStatus(err)).json({ success: false, error: errMsg(err, 'Failed to delete saved browser logins') });
    }
  }));

  app.get('/api/browser/live/google-cookies', toAsyncHandler(async (req, res) => {
    try {
      // R4 S03-M3: a status GET never seals — the seal lives only in
      // POST/DELETE. The durable record is still loaded first, so the
      // gate sees the Firestore claim, not a post-redeploy blank.
      await ensureCookieStoreClaimsReady();
      if (forbidNonLegacyCookieStore(req, res, 'google')) return;
      const status = await getGoogleCookiesStatus();
      // R4 L-1: a pending mirror for this store is reported on the
      // status read too, so the divergence warning survives a panel
      // reload — the write-time response is not the only surface.
      res.json({ success: true, stored: status.stored, domains: status.domains, count: status.count, ...(status.secondaryMirrorFailed ? { secondaryMirrorFailed: true, warning: 'The backup worker could not be reached — the saved sign-in may differ there until the pending mirror is retried automatically.' } : {}) });
    } catch (err: unknown) {
      if (errNum(err, 'status') === 404) return res.status(502).json({ success: false, error: googleCookiesPending });
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to check stored Google cookies') });
    }
  }));

  app.post('/api/browser/live/google-cookies', toAsyncHandler((req, res) => runCookieStoreExclusive('google', async () => {
    try {
      await ensureCookieStoreClaimsReady();
      await sealCookieStoreIfOccupied('google', getGoogleCookiesStatus);
      if (forbidNonLegacyCookieStore(req, res, 'google')) return;
      const cookiesText = bodyRecord(req).cookiesText;
      if (!cookiesText || typeof cookiesText !== 'string' || !cookiesText.trim()) {
        return res.status(400).json({ success: false, error: 'Paste or choose a cookies.txt file first.' });
      }
      // A cookies.txt export is a few KB — refuse absurd payloads.
      if (cookiesText.length > 200_000) {
        return res.status(400).json({ success: false, error: 'That file is too large to be a cookies.txt export.' });
      }
      const owner = ownerKeyForPairing(resolvePairingId(req));
      const ownerBefore = getCookieStoreOwner('google');
      // R3 S03-L6: claim BEFORE the import (first claim wins, persisted
      // at once). A caller that lost the race 403s WITHOUT importing.
      if (owner !== 'legacy' && !tryClaimCookieStoreOwner('google', owner)) {
        const message = ownerBefore === 'unknown' ? sealedStoreMessage : foreignStoreMessage;
        return res.status(403).json({ success: false, error: message });
      }
      let status;
      try {
        status = await importGoogleCookies(cookiesText);
      } catch (err: unknown) {
        // The import failed — roll back a claim this import just made,
        // so a failed first import does not squat on the store.
        // R2-P1-S08-L7: restore ownerBefore, not just release — when
        // the import reclaimed an 'unknown'-sealed store, releasing
        // would spend the seal without a successful import.
        if (owner !== 'legacy' && ownerBefore !== owner) {
          restoreCookieStoreOwner('google', ownerBefore);
          await flushCookieStoreClaimsToCloud();
        }
        throw err;
      }
      // R2-P2-S08-L6: an import that stored ZERO cookies is a failed
      // import (wrong file / all domains filtered), not a success —
      // roll the claim back exactly like the error path instead of
      // squatting the store, and answer non-success so the panel
      // keeps the user's file/paste for a retry.
      if (status.count === 0) {
        if (owner !== 'legacy' && ownerBefore !== owner) {
          restoreCookieStoreOwner('google', ownerBefore);
          await flushCookieStoreClaimsToCloud();
        }
        return res.status(400).json({ success: false, stored: status.stored, domains: status.domains, count: 0, error: 'No cookies were imported — check that this is a cookies.txt export and try again.' });
      }
      // A successful import claims the store (no-op when tryClaim
      // already claimed it above); an owner-pairing import reclaims a
      // store sealed as unknown. See claimCookieStoreOwner.
      claimCookieStoreOwner('google', owner);
      // R4 S03-H1/H2: the claim is durable before the response — a
      // redeploy straight after this import must not lose it.
      await flushCookieStoreClaimsToCloud();
      // R3 L-4: say honestly when the secondary mirror did not land —
      // the import is on the primary, the failed mirror is recorded
      // for retry, and a failover session may open unsigned until it
      // lands.
      res.json({ success: true, stored: status.stored, domains: status.domains, count: status.count, ...(status.secondaryMirrorFailed ? { secondaryMirrorFailed: true, warning: 'The saved sign-in was stored, but the backup worker could not be reached — it will be retried automatically. A tab opened on the backup worker may open unsigned until then.' } : {}) });
    } catch (err: unknown) {
      if (errNum(err, 'status') === 404) return res.status(502).json({ success: false, error: googleCookiesPending });
      if (/cookies\.txt|No valid cookies|No Google sign-in cookies|too many/i.test(errMsg(err))) {
        return res.status(400).json({ success: false, error: errMsg(err, 'Failed to import Google cookies') });
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to import Google cookies') });
    }
  })));

  app.delete('/api/browser/live/google-cookies', toAsyncHandler((req, res) => runCookieStoreExclusive('google', async () => {
    try {
      await ensureCookieStoreClaimsReady();
      await sealCookieStoreIfOccupied('google', getGoogleCookiesStatus);
      if (forbidNonLegacyCookieStore(req, res, 'google')) return;
      const cleared = await clearGoogleCookies();
      // R3 S03-M1: deleting the Google store releases ONLY the Google
      // claim — the site-cookies claim is untouched.
      releaseCookieStoreOwner('google');
      await flushCookieStoreClaimsToCloud();
      // R3 L-4: a failed secondary clear must NOT answer as a clean
      // success — the deleted sign-in stays alive on the backup
      // worker until the recorded mirror retry lands, and a failover
      // session could come back signed in meanwhile.
      res.json({ success: true, stored: false, domains: [], count: 0, ...(cleared.secondaryMirrorFailed ? { secondaryMirrorFailed: true, warning: 'The stored sign-in was deleted here, but the backup worker could not be reached — the deleted sign-in may still be there, and will be cleared automatically when the backup worker is reachable again.' } : {}) });
    } catch (err: unknown) {
      if (errNum(err, 'status') === 404) return res.status(502).json({ success: false, error: googleCookiesPending });
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to clear stored Google cookies') });
    }
  })));

  // --- All-sites sign-in cookies (Phase 4): same proxy shape as the
  // Google import above, without the Google-only filter — the user
  // signs in to ANY site in his own Chrome, exports cookies.txt, and
  // imports it here. The worker stores it and applies it to every new
  // live session. Status is counts/domains only; values never leave
  // the worker. A 404 from the worker means its deploy is still
  // pending (the site-cookies routes landed in the worker after the
  // Google ones). -------------------------------------------------------
  const siteCookiesPending = 'The browser worker does not support all-sites cookie import yet — its deploy is still pending. Try again after the worker redeploys.';
  app.get('/api/browser/live/site-cookies', toAsyncHandler(async (req, res) => {
    try {
      // R4 S03-M3: a status GET never seals (see the Google GET above).
      await ensureCookieStoreClaimsReady();
      if (forbidNonLegacyCookieStore(req, res, 'site')) return;
      const status = await getSiteCookiesStatus();
      // R4 L-1: a pending mirror for this store is reported on the
      // status read too (see the Google GET above).
      res.json({ success: true, stored: status.stored, domains: status.domains, count: status.count, ...(status.secondaryMirrorFailed ? { secondaryMirrorFailed: true, warning: 'The backup worker could not be reached — the saved sign-in may differ there until the pending mirror is retried automatically.' } : {}) });
    } catch (err: unknown) {
      if (errNum(err, 'status') === 404) return res.status(502).json({ success: false, error: siteCookiesPending });
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to check stored site cookies') });
    }
  }));

  app.post('/api/browser/live/site-cookies', toAsyncHandler((req, res) => runCookieStoreExclusive('site', async () => {
    try {
      await ensureCookieStoreClaimsReady();
      await sealCookieStoreIfOccupied('site', getSiteCookiesStatus);
      if (forbidNonLegacyCookieStore(req, res, 'site')) return;
      const cookiesText = bodyRecord(req).cookiesText;
      if (!cookiesText || typeof cookiesText !== 'string' || !cookiesText.trim()) {
        return res.status(400).json({ success: false, error: 'Paste or choose a cookies.txt file first.' });
      }
      // A cookies.txt export is a few KB — refuse absurd payloads.
      if (cookiesText.length > 200_000) {
        return res.status(400).json({ success: false, error: 'That file is too large to be a cookies.txt export.' });
      }
      const owner = ownerKeyForPairing(resolvePairingId(req));
      const ownerBefore = getCookieStoreOwner('site');
      // R3 S03-L6: claim BEFORE the import (first claim wins, persisted
      // at once). A caller that lost the race 403s WITHOUT importing.
      if (owner !== 'legacy' && !tryClaimCookieStoreOwner('site', owner)) {
        const message = ownerBefore === 'unknown' ? sealedStoreMessage : foreignStoreMessage;
        return res.status(403).json({ success: false, error: message });
      }
      let status;
      try {
        status = await importSiteCookies(cookiesText);
      } catch (err: unknown) {
        // The import failed — roll back a claim this import just made,
        // so a failed first import does not squat on the store.
        // R2-P1-S08-L7: restore ownerBefore, not just release — when
        // the import reclaimed an 'unknown'-sealed store, releasing
        // would spend the seal without a successful import.
        if (owner !== 'legacy' && ownerBefore !== owner) {
          restoreCookieStoreOwner('site', ownerBefore);
          await flushCookieStoreClaimsToCloud();
        }
        throw err;
      }
      // R2-P2-S08-L6: an import that stored ZERO cookies is a failed
      // import (wrong file / all domains filtered), not a success —
      // roll the claim back exactly like the error path instead of
      // squatting the store, and answer non-success so the panel
      // keeps the user's file/paste for a retry.
      if (status.count === 0) {
        if (owner !== 'legacy' && ownerBefore !== owner) {
          restoreCookieStoreOwner('site', ownerBefore);
          await flushCookieStoreClaimsToCloud();
        }
        return res.status(400).json({ success: false, stored: status.stored, domains: status.domains, count: 0, error: 'No cookies were imported — check that this is a cookies.txt export and try again.' });
      }
      // A successful import claims the store (no-op when tryClaim
      // already claimed it above); an owner-pairing import reclaims a
      // store sealed as unknown. See claimCookieStoreOwner.
      claimCookieStoreOwner('site', owner);
      // R4 S03-H1/H2: the claim is durable before the response.
      await flushCookieStoreClaimsToCloud();
      // R3 L-4: say honestly when the secondary mirror did not land
      // (see the Google import above).
      res.json({ success: true, stored: status.stored, domains: status.domains, count: status.count, ...(status.secondaryMirrorFailed ? { secondaryMirrorFailed: true, warning: 'The saved sign-in was stored, but the backup worker could not be reached — it will be retried automatically. A tab opened on the backup worker may open unsigned until then.' } : {}) });
    } catch (err: unknown) {
      if (errNum(err, 'status') === 404) return res.status(502).json({ success: false, error: siteCookiesPending });
      if (/cookies\.txt|No valid cookies|too many/i.test(errMsg(err))) {
        return res.status(400).json({ success: false, error: errMsg(err, 'Failed to import site cookies') });
      }
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to import site cookies') });
    }
  })));

  app.delete('/api/browser/live/site-cookies', toAsyncHandler((req, res) => runCookieStoreExclusive('site', async () => {
    try {
      await ensureCookieStoreClaimsReady();
      await sealCookieStoreIfOccupied('site', getSiteCookiesStatus);
      if (forbidNonLegacyCookieStore(req, res, 'site')) return;
      const cleared = await clearSiteCookies();
      // R3 S03-M1: deleting the site store releases ONLY the site
      // claim — the Google claim is untouched.
      releaseCookieStoreOwner('site');
      await flushCookieStoreClaimsToCloud();
      // R3 L-4: a failed secondary clear must NOT answer as a clean
      // success (see the Google DELETE above).
      res.json({ success: true, stored: false, domains: [], count: 0, ...(cleared.secondaryMirrorFailed ? { secondaryMirrorFailed: true, warning: 'The stored sign-in was deleted here, but the backup worker could not be reached — the deleted sign-in may still be there, and will be cleared automatically when the backup worker is reachable again.' } : {}) });
    } catch (err: unknown) {
      if (errNum(err, 'status') === 404) return res.status(502).json({ success: false, error: siteCookiesPending });
      res.status(502).json({ success: false, error: errMsg(err, 'Failed to clear stored site cookies') });
    }
  })));

  // Google sign-in (2026-12-06, Firebase Auth): the Firebase Auth
  // `uid` for this request's browser slot, or null when signed out.
  // Resolved server-side from the pairing cookie via the stored
  // identity — never from the request body/query (a caller-supplied uid
  // would be a hole). (The `googleSub` name is historical — the value
  // is the Firebase uid now, never a Google `sub`.)
  async function googleSubForRequest(req: Request): Promise<string | null> {
    // F2d (C1, 2026-12-06): a caller with NO pairing cookie must never
    // inherit the identity stored in the legacy (null-pairing) slot.
    // getGoogleIdentity(null) is structurally null since Fix 5
    // (2026-12-06) — the legacy slot is read only by
    // readLegacyIdentity on the migration path — so a cookie-less
    // caller can no longer inherit the owner's uid on the
    // Keys/Secrets routes below. Return null WITHOUT calling
    // getGoogleIdentity anyway: no Firestore pool read/write
    // happens for a null pairing, and the early return keeps that
    // guarantee even if the helper changes. (Residual, pre-existing and left
    // as-is: with a null uid the write routes still land in the local
    // JSON stores — data/router-keys.json / .secrets.json, stamped
    // 'legacy' — the public-site behaviour that follows the 2026-12-05
    // lock removal; only the Firestore pool is closed off here.)
    const pairingId = resolvePairingId(req);
    if (pairingId == null) return null;
    try {
      const identity = await getGoogleIdentity(pairingId);
      // Pass3 C01-L8: a presented Bearer is the claimed identity —
      // mismatch/invalid never silently uses the pairing slot.
      const authHeader = req.headers.authorization;
      if (typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
        try {
          const profile = await verifyFirebaseIdToken(authHeader.replace(/^Bearer\s+/i, '').trim());
          if (identity && identity.uid !== profile.uid) return null;
          return profile.uid;
        } catch {
          return null;
        }
      }
      return identity ? identity.uid : null;
    } catch (err: unknown) {
      // HIGH #1: a failed Firestore identity read is NOT "signed out" —
      // swallowing it as null ran turns / listed keys without the
      // caller's pool ("no API key added") while the Keys page still
      // showed it live. Map the coded read failure to an honest
      // 500-style error ("could not verify sign-in — try again"), never
      // a silent null. Any other read error still reads as signed out.
      if (isGoogleIdentityReadError(err)) {
        const e = new Error('Could not verify sign-in — please try again.');
        (e as unknown as { code: string }).code = GOOGLE_IDENTITY_READ_FAILED;
        throw e;
      }
      return null;
    }
  }

  /** R2P1 L5: providers the requesting caller actually holds keys for,
   * from the same Keys-tab listing the user sees (env + dashboard +
   * per-login pool, owner-scoped via routerKeyStatus). Any status
   * counts — a cooled-down or gate-limited key still means the
   * provider is configured; the picker must not call it keyless.
   * Null when the listing cannot be read (e.g. a transient pool-read
   * failure throws KEY_POOL_READ_FAILED) — the picker then degrades
   * to the unfiltered list instead of hiding models on a guess. */
  async function keyedProvidersForRequest(req: Request): Promise<Set<string> | null> {
    try {
      const statuses = await routerKeyStatus(ownerKeyForPairing(resolvePairingId(req)), await googleSubForRequest(req));
      return new Set(statuses.map((s) => s.provider));
    } catch {
      return null;
    }
  }

  /** Secrets-pool visibility: env keys are server-wide; a key stamped
   * with a Firebase uid belongs to that account alone (fail closed —
   * signed-out callers and other accounts never see it); otherwise the
   * S18-H7 pairing rule applies. */
  function isSecretsKeyVisibleTo(k: KeyConfig, owner: string, googleSub: string | null): boolean {
    // A01-L2: env-key metadata is owner-pool only in the secrets
    // listing (stricter than router visibility, where env-freellmapi
    // stays routable); legacy/null keys are visible symmetrically to
    // the whole owner pool. Non-env keys defer to the router rule.
    if (k.id === 'env-freellmapi' || k.id.startsWith('env-')) return isOwnerPairing(owner); // C02-M1 bare legacy owns nothing
    if (k.googleSub) return googleSub != null && k.googleSub === googleSub;
    const kOwner = k.addedBy ?? null;
    if (kOwner === null || kOwner === 'legacy') return isOwnerPairing(owner);
    return ownerMatches(kOwner, owner)
      && isRouterKeyVisibleTo({ id: k.id, source: k.id.startsWith('pool-') ? 'pool' : 'secrets', addedBy: k.addedBy ?? null, googleSub: k.googleSub ?? null }, owner, googleSub);
  }

  // Secrets: Get stored keys with masked values and real-time status
  app.get('/api/secrets', toAsyncHandler(async (req, res) => {
    try {
      // S18-H7: a pairing sees only its own secrets-panel keys + the
      // server-wide env keys. Keys added before ownership stamps existed
      // (addedBy null) belong to the legacy owner.
      // Google sign-in (2026-12-06, Firebase Auth): a key stamped with
      // a Firebase uid is visible only to that account (see
      // isSecretsKeyVisibleTo).
      const owner = ownerKeyForPairing(resolvePairingId(req));
      const googleSub = await googleSubForRequest(req);
      const keys = (await loadSecrets(googleSub ?? undefined)).filter((k) => isSecretsKeyVisibleTo(k, owner, googleSub));
      const statusList = getKeyPoolStatus(keys);
      res.json({
        // SECURITY FIX (2026-11-27): never return raw key values. The old
        // code spread `...k` (including the full apiKey) into this response.
        // No client reads GET /api/secrets (the UI uses /api/secrets/pool-
        // status + POST to save), so only masked values are returned here.
        keys: keys.map((k, index) => {
          const st = statusList.at(index);
          return {
            id: k.id,
            provider: k.provider,
            name: k.name,
            model: k.model,
            baseUrl: k.baseUrl,
            isActive: k.isActive,
            rpmLimit: k.rpmLimit,
            projectId: k.projectId ?? null,
            group: k.group ?? null,
            // R1 L4: env keys are '****' for non-owner pairings — the
            // old 4+4 mask confirmed key identity across pairings.
            apiKeyMasked: maskSecretApiKey(k.apiKey, k.id === 'env-freellmapi' || k.id.startsWith('env-'), isOwnerPairing(owner)),
            status: st?.status || 'healthy',
            cooldownRemainingSec: st?.cooldownRemainingSec || 0,
            requestsThisMinute: st?.requestsThisMinute || 0,
            totalRequests: st?.totalRequests || 0,
            lastError: st?.lastError || null,
          };
        })
      });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  }));

  // Pass3 merge: secrets-save serialisation lives in mutateSecrets
  // (C02-M4 mutex, same C13-M3 intent) — no second chain here.

  // Secrets: Save / sync API keys
  app.post('/api/secrets', toAsyncHandler(async (req, res) => {
    try {
      const rawKeys = bodyRecord(req).keys;
      if (!Array.isArray(rawKeys)) {
        return res.status(400).json({ error: "Expected an array of keys" });
      }
      // Google sign-in (2026-12-06): restore gating — the redeploy
      // self-heal (restoreServerKeysFromLocal) must NEVER run signed-out
      // and must never seed one user's keys into another user's pool.
      // A restore-flagged POST without a verified Google identity is
      // refused outright; ordinary saves keep the old signed-out path.
      const googleSub = await googleSubForRequest(req);
      if (!googleSub && ownerKeyForPairing(resolvePairingId(req)) === 'legacy' && rawKeys.length > 0) {
        return res.status(403).json({ error: 'Pair this browser or sign in with Google first — keys added without a pairing cannot be kept as yours.' });
      }
      if (bodyRecord(req).restore === true && !canRestoreServerKeys(googleSub)) {
        return res.status(401).json({ error: 'Sign in with Google first — restoring saved keys needs a signed-in account.' });
      }
      // Phase 4A: verify-on-save — only values not already in the pool
      // are verified (loadSecrets returns env-seeded keys too, so those
      // are known and never re-verified). Failed new keys are excluded
      // from the save and reported; one bad key never fails the sync.
      const keys = parseKeyConfigs(rawKeys);
      // Pass3 C13-M2: per-provider cap BEFORE any live verify — a
      // 60-300 key paste used to burn verifies, then 400 on the cap.
      const postedPerProvider = new Map<string, number>();
      for (const k of keys) postedPerProvider.set(k.provider, (postedPerProvider.get(k.provider) ?? 0) + 1);
      if ([...postedPerProvider.values()].some((n) => n > 50)) {
        return res.status(400).json({ error: 'Too many keys for one provider — at most 50 per provider.' });
      }
      const current = await loadSecrets(googleSub ?? undefined);
      const knownValues = new Set(current.flatMap((k) => { const v=(k.apiKey||'').trim(); return v ? [`${k.provider}\u0000${v}`] : []; }));
      // S22-H2: throttle — saving verifies every NEW key against its
      // provider live, so a save with new keys shares the key-test
      // budget (10/min per pairing/IP, same bucket as test-key).
      // Checked after the restore gate, so refused restores never
      // consume budget; a save with no new keys verifies nothing and
      // is never throttled.
      const newKeyCount = keys.filter((k) => { const v = (k.apiKey || '').trim(); return Boolean(v) && !knownValues.has(`${k.provider}\u0000${v}`); }).length;
      const hasNewKey = newKeyCount > 0;
      if (!hasNewKey) {
        const saveThrottle = dualThrottleCheck(secretsSaveThrottle, 30, 60_000, req);
        if (!saveThrottle.allowed) {
          res.setHeader('Retry-After', String(saveThrottle.retryAfterSeconds));
          return res.status(429).json({ error: 'Too many key saves — please wait a minute and try again.' });
        }
      }
      let releaseVerifyLoop: (() => void) | null = null;
      if (hasNewKey) {
        const throttle = batchVerifyThrottleCheck(req, newKeyCount);
        if (!throttle.allowed) {
          res.setHeader('Retry-After', String(throttle.retryAfterSeconds));
          return res.status(429).json({ error: 'Too many key saves — please wait a minute and try again.' });
        }
      }
      // S22-H2: stop verifying when the client disconnects — with
      // requestTimeout = 0 the loop would otherwise run on for tens of
      // minutes, burning provider quota for nobody.
      if (hasNewKey) {
        releaseVerifyLoop = acquireVerifyLoop(req);
        if (!releaseVerifyLoop) return res.status(429).json({ error: 'Too many key saves are already running — please wait and try again.' });
      }
      const verifyAbort = new AbortController();
      res.on('close', () => { verifyAbort.abort(); });
      let accepted: KeyConfig[]; let rejected: RejectedSecretKey[];
      try {
        ({ accepted, rejected } = await verifyNewSecretsKeys(keys, knownValues, testApiKey, googleSub, { signal: verifyAbort.signal }));
      } finally {
        releaseVerifyLoop?.();
      }
      if (verifyAbort.signal.aborted) return; // client left; nothing to save or answer
      // S18-H7: merge, don't replace. The old code wrote exactly the
      // posted list, so one POST with [] (or with only the caller's own
      // keys) silently wiped every other pairing's secrets-panel keys.
      // mergeSecretsSave keeps every key the caller does not own and
      // stamps the caller's keys with their pairing — and returns null
      // when a posted entry tries to modify another pairing's key.
      // C02-M4: re-load + merge + save inside the secrets mutex
      // (verification above used the earlier snapshot only to decide
      // which keys are new).
      const callerOwner = ownerKeyForPairing(resolvePairingId(req));
      const mergeOutcome = await mutateSecrets(googleSub, (fresh) => {
        const merged = mergeSecretsSave(fresh, accepted, callerOwner, googleSub);
        if (!merged) return { save: null, result: 'forbidden' as const };
        const perProvider = new Map<string, number>();
        for (const k of merged) { if ((k.addedBy ?? null) === callerOwner || (googleSub && k.googleSub === googleSub)) perProvider.set(k.provider, (perProvider.get(k.provider) ?? 0) + 1); }
        if ([...perProvider.values()].some((n) => n > 50)) return { save: null, result: 'too-many' as const };
        return { save: merged, result: 'ok' as const };
      });
      if (mergeOutcome === 'forbidden') {
        return res.status(403).json({ error: 'One of the keys belongs to another browser.' });
      }
      if (mergeOutcome === 'too-many') return res.status(400).json({ error: 'Too many keys for one provider — at most 50 per provider.' });
      invalidatePoolDuplicateCache(googleSub);
      // Pass3 merge (F1+F2a): F1 C01-M4 clear-all (uid-keyed pools span
      // pairings) is a superset of F2a's per-pairing invalidation; the
      // per-provider cap + stable-skip rewrite now live inside
      // mutateSecrets (C02-M4), so F1's inline copies are not repeated.
      invalidateLiveGate();
      // R2P2 S04 L6: keys saved via the secrets pool seed the catalog
      // too (debounced; only when a genuinely new key was saved).
      if (hasNewKey && accepted.length) {
        scheduleCatalogRefreshAfterKeyAdd(ownerKeyForPairing(resolvePairingId(req)), googleSub);
      }
      res.json({ success: true, count: accepted.length, rejected });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  }));

  // Secrets: Test an API key connectivity — R2 S01 M-3: this was a
  // key-validity oracle for any pairing (submit any candidate key, learn
  // live whether it is valid — and a successful test re-enables a
  // disabled pool key). Gate (2026-12-06 fix): the legacy owner OR an
  // admin-signed-in user WITH a pairing id — all three of (a) a non-null
  // pairing id, (b) a stored identity for that pairing, (c) that
  // identity's role is 'admin'. Anonymous callers get the 403 below, and
  // so does any signed-in non-admin account: a cookie-less visitor must
  // never inherit the identity stored in the legacy (null-pairing) slot,
  // and a signed-in account must never be able to probe arbitrary keys.
  // Every pairing's save flow (POST /api/secrets, POST /api/router/keys)
  // already verifies new keys and reports the result — so no pairing
  // loses the ability to check its own key, only the free-standing
  // oracle goes away.
  // F10c: rate limit on POST /api/secrets/test-key — the route is a
  // key-validity oracle reachable by the two admin accounts' own
  // browsers, so a compromised admin session could probe unbounded.
  // Same lightweight per-pairing/IP fixed-window bucket as the search
  // (20/min) and exec (10/min) throttles. 10/min: each test is a live
  // provider call (~10 s round trip), so a human owner testing keys
  // one by one cannot plausibly exceed ~5/min; 10 is generous for
  // legitimate use and bounds probing to 10 guesses per minute per
  // pairing/IP. Applies to both oracle routes (/api/secrets/test-key
  // and /api/secrets/models — one shared budget per pairing/IP),
  // checked after the owner/admin gate — anonymous and non-admin
  // callers still get their 403 and never consume the budget. Entries
  // are pruned lazily and the map is bounded by the prune.
  const testKeyThrottle = new SlidingWindowBuckets();
  const TEST_KEY_THROTTLE_MAX = 10;
  const TEST_KEY_THROTTLE_WINDOW_MS = 60_000;
  function testKeyThrottleCheck(req: Request, cost: number = 1): { allowed: boolean; retryAfterSeconds: number } {
    // A28-M2: charge per key verified, not per request.
    return dualThrottleCheck(testKeyThrottle, TEST_KEY_THROTTLE_MAX, TEST_KEY_THROTTLE_WINDOW_MS, req, cost);
  }
  // A28-M2: batch verify budget charged per key (120 keys/min —
  // bulk paste of 50 still works, 500/min oracle does not).
  const batchVerifyThrottle = new SlidingWindowBuckets();
  function batchVerifyThrottleCheck(req: Request, keyCount: number): { allowed: boolean; retryAfterSeconds: number } {
    // Pass2 B28-M8/L1: charge at most the per-request verify cap.
    return dualThrottleCheck(batchVerifyThrottle, 120, 60_000, req, Math.min(50, Math.max(1, keyCount)));
  }
  // A28-M2 + Pass2 B28-M8: concurrent verify loops capped globally
  // (4), per IP (2) and per pairing (2) — the pairing key alone was
  // forgeable/rotatable.
  const activeVerifyLoops = new Map<string, number>();
  let activeVerifyLoopsTotal = 0;
  function acquireVerifyLoop(req: Request): (() => void) | null {
    const keys = [`ip:${throttleIpKey(req.ip)}`];
    const pairingId = resolvePairingId(req);
    if (pairingId) keys.push(`pair:${pairingId}`);
    if (activeVerifyLoopsTotal >= 4) return null;
    if (keys.some((k) => (activeVerifyLoops.get(k) ?? 0) >= 2)) return null;
    activeVerifyLoopsTotal += 1;
    for (const k of keys) activeVerifyLoops.set(k, (activeVerifyLoops.get(k) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeVerifyLoopsTotal = Math.max(0, activeVerifyLoopsTotal - 1);
      for (const k of keys) {
        const next = (activeVerifyLoops.get(k) ?? 1) - 1;
        if (next <= 0) activeVerifyLoops.delete(k); else activeVerifyLoops.set(k, next);
      }
    };
  }
  // Pass2 B28-M8: no-new-key saves still load + re-save the whole
  // pool — give them their own bucket.
  const secretsSaveThrottle = new SlidingWindowBuckets();
  app.post('/api/secrets/test-key', toAsyncHandler(async (req, res) => {
    try {
      // Google sign-in (2026-12-06): an admin-signed-in user may test
      // their own keys. The legacy-owner gate predates per-login pools
      // and blocks every signed-in user from the Test button. The
      // identity is resolved server-side from THIS request's pairing id
      // only — never from the legacy (null-pairing) slot and never from
      // the body — so a cookie-less visitor cannot inherit whoever
      // signed in last, and a signed-in non-admin account cannot use
      // this route as a key-validity oracle. The role is derived
      // server-side from the identity's email (isAdmin). The live call
      // uses only the key the caller submitted, and a successful
      // non-draft test re-enables only keys in the caller's own pool
      // (reenableIfDisabled is namespaced by ownerUid). Draft tests
      // never re-enable. Anonymous callers still get the 403.
      const pairingId = resolvePairingId(req);
      // HIGH #1: a failed Firestore identity read is NOT "signed out"
      // and must never fall through to the 403 below — a transient
      // read failure gets an honest 500 ("could not verify sign-in —
      // try again"), not a 403 and not a silent null.
      let identity: Awaited<ReturnType<typeof getGoogleIdentity>> = null;
      try {
        identity = pairingId ? await getGoogleIdentity(pairingId) : null;
      } catch (err: unknown) {
        if (isGoogleIdentityReadError(err)) {
          return res.status(500).json({ success: false, error: 'Could not verify sign-in — please try again.' });
        }
        throw err;
      }
      const googleSub = identity ? identity.uid : null;
      if (!isOwnerRequest(req) && !(identity && identity.role === 'admin')) return res.status(403).json({ success: false, error: 'Testing a key directly belongs to the owner — save the key in the Keys tab instead; saving verifies it and reports the result.', code: OWNER_PAIRING_REQUIRED_CODE });
      // F10c: throttle AFTER the gate — only an admin/owner caller
      // can reach the oracle, so only their requests consume budget.
      const throttle = testKeyThrottleCheck(req);
      if (!throttle.allowed) {
        res.setHeader('Retry-After', String(throttle.retryAfterSeconds));
        return res.status(429).json({ success: false, error: 'Too many key tests — please wait a minute and try again.' });
      }
      const body = bodyRecord(req);
      const provider = strVal(body.provider);
      const apiKey = strVal(body.apiKey);
      const model = typeof body.model === 'string' ? body.model : undefined;
      const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl : undefined;
      const draft = body.draft === true;
      if (!provider || !apiKey) {
        return res.status(400).json({ success: false, error: "Provider and apiKey are required" });
      }
      const result = await testApiKey(provider, apiKey, model, baseUrl, draft ? { draft: true } : { googleSub });
      res.json(result);
    } catch (err: unknown) {
      res.status(500).json({ success: false, error: errMsg(err) });
    }
  }));

  // Secrets: Fetch live available models (especially :free models) for a provider
  // R2 S01 M-3: same oracle class as test-key (an arbitrary key can be
  // probed through it) — legacy-only, same reason and same save-flow
  // fallback.
  app.post('/api/secrets/models', toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) return res.status(403).json({ success: false, error: 'Listing provider models with a key belongs to the owner — save the key in the Keys tab instead; saving verifies it.', code: OWNER_PAIRING_REQUIRED_CODE });
      // Fix 2: same oracle class as test-key (an arbitrary key is sent
      // to the provider's live /models endpoint and the response
      // reveals whether it is valid), so the same shared bucket
      // applies. Throttle AFTER the gate — non-owners still get their
      // 403 and never consume budget. Same 429 shape as test-key.
      const throttle = testKeyThrottleCheck(req);
      if (!throttle.allowed) {
        res.setHeader('Retry-After', String(throttle.retryAfterSeconds));
        return res.status(429).json({ success: false, error: 'Too many model-list requests — please wait a minute and try again.' });
      }
      const body = bodyRecord(req);
      const provider = strVal(body.provider, 'openrouter') || 'openrouter';
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : undefined;
      const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl : undefined;
      const models = await fetchLiveProviderModels(provider, apiKey, baseUrl);
      res.json({ success: true, provider, models });
    } catch (err: unknown) {
      res.status(500).json({ success: false, error: errMsg(err) });
    }
  }));

  // Secrets: Get real-time status of current pool
  app.get('/api/secrets/pool-status', toAsyncHandler(async (req, res) => {
    try {
      // S18-H7: same filter as GET /api/secrets — a pairing sees only
      // its own keys' status + the server-wide env keys.
      const owner = ownerKeyForPairing(resolvePairingId(req));
      const googleSub = await googleSubForRequest(req);
      const keys = (await loadSecrets(googleSub ?? undefined)).filter((k) => isSecretsKeyVisibleTo(k, owner, googleSub));
      const poolStatus = getKeyPoolStatus(keys);
      res.json({
        pool: poolStatus,
        googleSignedIn: googleSub !== null,
        lastSuccessfulKeyId: getLastSuccessfulKeyId(googleSub ?? owner),
        hasEnvGeminiKey: isOwnerPairing(owner) && !!process.env.GEMINI_API_KEY,
        // GEMINI_API_KEYS: one key per Google Cloud project (10 in the user's
        // case). Count only — values are never exposed.
        envGeminiKeyCount: poolStatus.filter((p) => p.id.startsWith('env-gemini-')).length,
        envGeminiKeysLive: poolStatus.filter((p) => p.id.startsWith('env-gemini-') && p.status === 'healthy').length,
        // GROQ_API_KEYS (11) + OPENROUTER_API_KEYS (8): counts only.
        envGroqKeyCount: poolStatus.filter((p) => p.id.startsWith('env-groq-')).length,
        envOpenRouterKeyCount: poolStatus.filter((p) => p.id.startsWith('env-openrouter-')).length,
        // FreeLLMAPI router status (env-seeded key only; the key value is never exposed)
        hasEnvFreeLLMAPIKey: isOwnerPairing(owner) && !!process.env.FREE_LLM_API_KEY,
        // D18: show the URL the server actually uses (env override, else
        // the embedded router on this same port) — the old hardcoded
        // localhost:3001 default was a different service that no longer
        // exists since the merge.
        freeLLMAPIUrl: isOwnerPairing(owner) ? getFreeLLMAPIUrl() : null,
        freeLLMAPIEnvModel: (process.env.FREE_LLM_API_MODEL || 'auto:balanced').trim()
      });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  }));

  // System Logs: Diagnostic logs for error tracking, key rotation & execution
  // A20-M8: owner-only — any paired browser used to read the shared log
  // (which can carry provider error text) and wipe it for everyone.
  app.get('/api/system-logs', (req, res) => {
    try {
      if (!isOwnerRequest(req)) return res.status(403).json({ error: 'System logs belong to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      res.json({ logs: getSystemLogs() });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  });

  app.delete('/api/system-logs', (req, res) => {
    try {
      if (!isOwnerRequest(req)) return res.status(403).json({ error: 'System logs belong to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      clearSystemLogs();
      res.json({ success: true, message: 'লগ মুছে ফেলা হয়েছে' });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  });

  // --- Tool Endpoints ---

  // Project Download (ZIP) — one session project only, never the repo
  // root. Similar-bugs M5: this used to zip the whole workspace source
  // (process.cwd()) whenever the caller had no active project, so a
  // "download project" click with no project handed out the site's own
  // code. Now a sessionId query (?sessionId=<id>) is required: without
  // one there is no project to download (404), and with one only that
  // session's project dir is zipped (ownership-checked, like
  // /api/projects/:id/download below). The repo root is never zipped
  // from this route. R3 MEMORY M1: streamed with StreamingZipWriter
  // instead of AdmZip's toBuffer() — the old code held every file's
  // Buffer plus the final archive copy (~2× the workspace, no per-file
  // cap at all). The stream holds one file at a time (≤ 5 MB);
  // oversized files are listed in _skipped-large-files.txt instead of
  // being read.
  app.get('/api/project/download', toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'This download belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      // Similar-bugs M5: no session project, no download — never fall
      // back to zipping the repo root.
      const downloadSessionId = queryStr(req.query.sessionId);
      if (!downloadSessionId) {
        return res.status(404).json({ error: 'No project to download — build a project first, then download it from that project.' });
      }
      if (!ownerMatches(getSessionOwner(downloadSessionId) ?? 'legacy', ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      // R2P3-S22-L2: 5/min shared download bucket, after ownership.
      const downloadThrottleResult = downloadThrottleCheck(req);
      if (!downloadThrottleResult.allowed) {
        res.setHeader('Retry-After', String(downloadThrottleResult.retryAfterSeconds));
        return res.status(429).json({ error: 'Too many downloads — please wait a minute and try again.' });
      }
      if (downloadSessionId === '.' || downloadSessionId === '..') {
        return res.status(400).json({ error: 'Invalid project id.' });
      }
      const downloadProjectsDir = path.resolve(process.cwd(), 'projects');
      // Pass2 B01-H1: stem, not sanitise-only.
      const downloadSafeId = projectDirStem(downloadSessionId);
      const projectDir = path.resolve(downloadProjectsDir, downloadSafeId);
      if (projectDir === downloadProjectsDir || !isPathInside(downloadProjectsDir, projectDir)) {
        return res.status(400).json({ error: 'Invalid project id.' });
      }
      try {
        const downloadStat = await fs.stat(projectDir);
        if (!downloadStat.isDirectory()) {
          return res.status(404).json({ error: 'No project to download — build a project first, then download it from that project.' });
        }
      } catch {
        return res.status(404).json({ error: 'No project to download — build a project first, then download it from that project.' });
      }
      const ignoreList = ['node_modules', 'dist', '.git', '.next', 'nexus-project.zip'];
      // CRITICAL bug fix: the ZIP used to include the secret stores
      // (.secrets.json, data/router-keys.json, .env) — anyone with the
      // download got every API key. Deny secret files by basename at ANY
      // depth, and the top-level data/ dir (key pool, usage, jobs, cache).
      // A20-H40/M85: the shared deny-list (secretDenyList.ts) — the old
      // hand-kept set missed .env.* variants, corrupt/tmp secret files
      // and firebase.js (plaintext Firebase apiKey in every Firebase-wired
      // project), so a project ZIP could still leak API keys.
      const isSecretEntry = (name: string, isDir: boolean, isTopLevel: boolean, rel: string): boolean => {
        if (ignoreList.includes(name)) return true;
        // Pass2 B22-H1: path-aware (.aws/config, dotfiles, …).
        if (isArchiveExcludedPath(rel)) return true;
        if (isDir && isTopLevel && name === 'data') return true;
        return false;
      };

      const zip = new StreamingZipWriter(res);
      const skipped = new SkippedList();
      const downloadWalk = { visited: 0 };
      const addFilesToZip = async (dir: string, zipPath: string, isTopLevel = false, depth = 0) => {
        // RAM S13 (R11 F3): both caps hit -> stop descending; the
        // skipped-list note reports its count as a lower bound.
        if (zip.isEntryCapReached && skipped.isCapped) { skipped.markWalkStopped(); return; }
        // Pass3 C22-M4: excluded entries count, depth bounded.
        if (depth > 32 || downloadWalk.visited > 100_000) { skipped.markWalkStopped(); return; }
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (zip.isEntryCapReached && skipped.isCapped) { skipped.markWalkStopped(); return; }
          downloadWalk.visited += 1;
          if (downloadWalk.visited > 100_000) { skipped.markWalkStopped(); return; }
          const relativePath = path.join(zipPath, entry.name);
          if (isSecretEntry(entry.name, entry.isDirectory(), isTopLevel, relativePath)) continue;
          const fullPath = path.join(dir, entry.name);
          // R1 L3: never follow a symlink out of the workspace — a link
          // to data/ or outside would be zipped under an innocent name.
          // (addFile lstat-guards too, belt-and-braces.)
          // R2-P2-S13-L11: listed by name, not silently dropped.
          if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
            skipped.push(`${relativePath} (symlink or special file — not included)`);
            continue;
          }
          if (entry.isDirectory()) {
            await zip.addDirectory(relativePath);
            await addFilesToZip(fullPath, relativePath, false, depth + 1);
          } else {
            const result = await zip.addFile(relativePath, fullPath);
            if (result !== 'added') skipped.push(relativePath);
          }
        }
      };

      res.set('Content-Type', 'application/zip');
      res.set('Content-Disposition', `attachment; filename=project-${downloadSafeId}.zip`);
      await addFilesToZip(projectDir, "", true);
      if (skipped.length > 0) {
        await zip.addBuffer(
          '_skipped-large-files.txt',
          Buffer.from(
            StreamingZipWriter.skippedListText(
              `These files were over the ${String(ZIP_ENTRY_MAX_BYTES / 1024 / 1024)} MB per-file limit, or past the ${String(ZIP_MAX_ENTRIES)}-entry archive cap, and were left out of this download:`,
              skipped,
            ),
            'utf-8',
          ),
        );
      }
      await zip.finish();
      res.end();
    } catch (error: unknown) {
      // A streaming failure mid-body cannot become a JSON 500 — the
      // headers (and a partial zip) are already on the wire. Destroy
      // the socket; when the failure happens before streaming starts
      // the normal JSON error still applies.
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // S2 (AI Studio parity): Per-project Download (ZIP) — GET /api/projects/:id/download
  // Zips ONLY projects/<id>/ — the sibling /api/project/download route
  // above zips one named session project too (never the repo root since
  // similar-bugs M5); this one takes the id in the path instead of a
  // query. R3 MEMORY M1: streamed with
  // StreamingZipWriter (one file ≤ 5 MB at a time) instead of AdmZip's
  // toBuffer(), with the same per-file cap the whole-repo endpoint has. Exclusion logic mirrors the whole-repo
  // endpoint exactly: node_modules/dist/.git/.next skipped, secret files
  // denied by basename at ANY depth, .pem/.key denied, so a project ZIP can
  // never leak API keys. Path traversal: :id must be a plain project id —
  // any '/' '\' or '..' is rejected with 400, and the resolved dir is
  // asserted inside projects/ via isPathInside before anything is read.
  // Unknown ids (missing dir / not a directory) return 404.
  app.get('/api/projects/:id/download', toAsyncHandler(async (req, res) => {
    try {
      const rawId = req.params.id || '';
      if (!rawId || rawId === '.' || rawId.includes('/') || rawId.includes('\\') || rawId.includes('..')) {
        return res.status(400).json({ error: 'Invalid project id.' });
      }
      // S18-H5: a pairing may only download its own projects.
      if (!ownerMatches(getSessionOwner(rawId) ?? 'legacy', ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      // R2P3-S22-L2: 5/min shared download bucket, after ownership.
      const downloadThrottleResult = downloadThrottleCheck(req);
      if (!downloadThrottleResult.allowed) {
        res.setHeader('Retry-After', String(downloadThrottleResult.retryAfterSeconds));
        return res.status(429).json({ error: 'Too many downloads — please wait a minute and try again.' });
      }
      const projectsDir = path.resolve(process.cwd(), 'projects');
      // A01-H2: restore into the stemmed dir ownership describes.
      const projectDir = path.resolve(projectsDir, projectDirStem(rawId));
      if (!isPathInside(projectsDir, projectDir)) {
        return res.status(400).json({ error: 'Invalid project id.' });
      }
      let stat;
      try {
        stat = await fs.stat(projectDir);
      } catch {
        return res.status(404).json({ error: 'Project not found.' });
      }
      if (!stat.isDirectory()) {
        return res.status(404).json({ error: 'Project not found.' });
      }

      const zip = new StreamingZipWriter(res);
      const skipped = new SkippedList();
      const ignoreList = ['node_modules', 'dist', '.git', '.next', 'nexus-project.zip'];
      // Same secret deny-list as /api/project/download above — keep the two
      // in sync: a project ZIP must never carry keys either.
      // A20-H40/M85: the shared deny-list (secretDenyList.ts) — the old
      // hand-kept set missed .env.* variants, corrupt/tmp secret files
      // and firebase.js (plaintext Firebase apiKey).
      const isSecretEntry = (name: string, rel: string): boolean => {
        if (ignoreList.includes(name)) return true;
        if (isArchiveExcludedPath(rel)) return true;
        return false;
      };
      const downloadWalk = { visited: 0 };
      const addFilesToZip = async (dir: string, zipPath: string, depth = 0) => {
        // RAM S13 (R11 F3): both caps hit -> stop descending; the
        // skipped-list note reports its count as a lower bound.
        if (zip.isEntryCapReached && skipped.isCapped) { skipped.markWalkStopped(); return; }
        if (depth > 32 || downloadWalk.visited > 100_000) { skipped.markWalkStopped(); return; }
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (zip.isEntryCapReached && skipped.isCapped) { skipped.markWalkStopped(); return; }
          downloadWalk.visited += 1;
          if (downloadWalk.visited > 100_000) { skipped.markWalkStopped(); return; }
          const relativePath = path.join(zipPath, entry.name);
          if (isSecretEntry(entry.name, relativePath)) continue;
          const fullPath = path.join(dir, entry.name);
          // R1 L3: never follow a symlink out of the project — a link
          // to data/ or outside would be zipped under an innocent name.
          // (addFile lstat-guards too, belt-and-braces.)
          // R2-P2-S13-L11: listed by name, not silently dropped.
          if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
            skipped.push(`${relativePath} (symlink or special file — not included)`);
            continue;
          }
          if (entry.isDirectory()) {
            await zip.addDirectory(relativePath);
            await addFilesToZip(fullPath, relativePath, depth + 1);
          } else {
            const result = await zip.addFile(relativePath, fullPath);
            if (result !== 'added') skipped.push(relativePath);
          }
        }
      };

      res.set('Content-Type', 'application/zip');
      const safeName = rawId.replace(/[^a-zA-Z0-9_-]/g, '_');
      res.set('Content-Disposition', `attachment; filename=project-${safeName}.zip`);
      await addFilesToZip(projectDir, '');
      if (skipped.length > 0) {
        await zip.addBuffer(
          '_skipped-large-files.txt',
          Buffer.from(
            StreamingZipWriter.skippedListText(
              `These files were over the ${String(ZIP_ENTRY_MAX_BYTES / 1024 / 1024)} MB per-file limit, or past the ${String(ZIP_MAX_ENTRIES)}-entry archive cap, and were left out of this download:`,
              skipped,
            ),
            'utf-8',
          ),
        );
      }
      await zip.finish();
      res.end();
    } catch (error: unknown) {
      // As in /api/project/download above: a failure mid-stream cannot
      // become a JSON 500 once headers are sent.
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // In-browser Sandpack Runtime & Multi-File Project Inspector — GET /api/projects/:id/files
  // Returns sanitized text files under projects/<id>/ (keyed as "/src/App.tsx", etc.),
  // plus parsed runtime dependencies and React project detection, bounded so the 512 MB
  // Render instance stays safe. Enforces the exact same ownership, path confinement,
  // and secret-file denial rules as /api/projects/:id/download.
  app.get('/api/projects/:id/files', toAsyncHandler(async (req, res) => {
    try {
      const rawId = req.params.id || '';
      if (!rawId || rawId === '.' || rawId.includes('/') || rawId.includes('\\') || rawId.includes('..')) {
        return res.status(400).json({ error: 'Invalid project id.' });
      }
      if (!ownerMatches(getSessionOwner(rawId) ?? 'legacy', ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      const projectsDir = path.resolve(process.cwd(), 'projects');
      // Pass2 B01-H1/B22-C1: stem — raw id '.' resolved to the
      // projects/ ROOT and listed every session's files.
      const projectDir = path.resolve(projectsDir, projectDirStem(rawId));
      if (projectDir === projectsDir || !isPathInside(projectsDir, projectDir)) {
        return res.status(400).json({ error: 'Invalid project id.' });
      }

      let dirStat;
      try {
        dirStat = await fs.stat(projectDir);
      } catch {
        return res.json({
          exists: false,
          isReactProject: false,
          template: 'static',
          dependencies: {},
          files: {},
          filePaths: [],
        });
      }
      if (!dirStat.isDirectory()) {
        return res.json({
          exists: false,
          isReactProject: false,
          template: 'static',
          dependencies: {},
          files: {},
          filePaths: [],
        });
      }

      // R2P3-S22-L3: shared file-list bucket, after ownership checks.
      const fileListThrottleResult = fileListThrottleCheck(req);
      if (!fileListThrottleResult.allowed) {
        res.setHeader('Retry-After', String(fileListThrottleResult.retryAfterSeconds));
        return res.status(429).json({ error: 'Too many file listings — please wait a minute and try again.' });
      }
      const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', '.next', 'build']);
      const BINARY_EXTS = new Set([
        '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico',
        '.woff', '.woff2', '.ttf', '.eot', '.otf',
        '.mp3', '.mp4', '.wav', '.ogg', '.webm', '.zip', '.pdf',
      ]);
      const MAX_FILES = 80;
      const MAX_FILE_BYTES = 256 * 1024;
      const MAX_TOTAL_BYTES = 1.5 * 1024 * 1024;
      // R2P3-S22-L3: entry budget — the collected-file caps above do
      // not bound traversal of a tree with very many directories or
      // non-collected files. Every entry visited counts; past the
      // budget the walk stops and reports truncated.
      const MAX_WALK_ENTRIES = 5000;
      let walkEntries = 0;

      const files: Record<string, string> = {};
      const filePaths: string[] = [];
      let totalBytes = 0;
      let truncated = false;
      // B20-M4: every skipped user file is reported, not silent.
      const skippedFiles: string[] = [];
      const noteSkipped = (rel: string): void => {
        truncated = true;
        if (skippedFiles.length < 100) skippedFiles.push(rel);
      };

      // Pass2 B22-L1: two passes — entry/config files first so the
      // 80-file cap cannot starve package.json/index/src entry;
      // binary content is sniffed and skipped, and the byte charge
      // is the actual content length.
      const isPriorityRel = (rel: string): boolean => (
        rel === 'package.json' || rel === 'index.html'
        || /^src\/(main|App|index)\.(tsx|jsx|ts|js|css)$/.test(rel)
        || /^(vite|tailwind|postcss)\.config\./.test(rel)
        || /^tsconfig.*\.json$/.test(rel)
      );
      // Pass3 C22-L1: ONE walk collecting candidates (the priority
      // pass used to traverse the whole tree and could exhaust the
      // shared budget before entry files), then priority files are
      // read first. Skipped deduped; expanded UTF-8 length charged.
      const skippedSeen = new Set<string>();
      const noteSkippedOnce = (rel: string): void => {
        if (skippedSeen.has(rel)) return;
        skippedSeen.add(rel);
        noteSkipped(rel);
      };
      const candidates: Array<{ rel: string; full: string }> = [];
      const collect = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
        if (depth > 32 || walkEntries >= MAX_WALK_ENTRIES) { truncated = true; return; }
        const entries = await fs.readdir(dir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          walkEntries += 1;
          if (walkEntries > MAX_WALK_ENTRIES) { truncated = true; break; }
          const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (entry.name.startsWith('.')) {
            if (entry.isFile() || entry.isDirectory()) noteSkippedOnce(rel);
            continue;
          }
          if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
          if (isForbiddenProjectFile(rel) || isForbiddenToolFile(rel)) { noteSkippedOnce(rel); continue; }
          const full = path.join(dir, entry.name);
          if (!isPathInside(projectDir, full)) continue;
          if (entry.isSymbolicLink()) { noteSkippedOnce(rel); continue; } // C20-M7
          if (entry.isDirectory()) {
            await collect(full, rel, depth + 1);
          } else if (entry.isFile()) {
            const ext = path.extname(entry.name).toLowerCase();
            if (BINARY_EXTS.has(ext) || entry.name === 'nexus-project.zip') { noteSkippedOnce(rel); continue; }
            candidates.push({ rel, full });
          }
        }
      };
      await collect(projectDir, '', 0);
      candidates.sort((a, b) =>
        Number(isPriorityRel(b.rel)) - Number(isPriorityRel(a.rel))
        || a.rel.localeCompare(b.rel));
      for (const { rel, full } of candidates) {
        if (filePaths.length >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) {
          truncated = true;
          break;
        }
        try {
          const st = await fs.stat(full);
          if (st.size > MAX_FILE_BYTES) { truncated = true; continue; }
          const raw = await fs.readFile(full);
          if (looksBinaryBuffer(raw)) continue;
          const content = raw.toString('utf-8');
          const expanded = Buffer.byteLength(content, 'utf-8');
          if (totalBytes + expanded > MAX_TOTAL_BYTES) { truncated = true; continue; }
          files[`/${rel}`] = content;
          // Pass3 C22-M9: stem path, matching the on-disk dir.
          filePaths.push(`projects/${projectDirStem(rawId)}/${rel}`);
          totalBytes += expanded;
        } catch { noteSkippedOnce(rel); }
      }

      const fileKeys = Object.keys(files);
      const hasTsxOrJsx = fileKeys.some((k) => /\.(tsx|jsx)$/i.test(k));

      const BUILD_ONLY_PKGS = new Set([
        'vite', '@vitejs/plugin-react', '@vitejs/plugin-react-swc',
        '@tailwindcss/vite', '@tailwindcss/postcss', 'tailwindcss',
        'autoprefixer', 'postcss', 'typescript', 'eslint', 'tsx',
        'vite-plugin-pwa', '@eslint/js', 'globals', 'typescript-eslint',
      ]);

      const dependencies: Record<string, string> = {};
      let hasReactDep = false;
      const pkgRaw = files['/package.json'];
      if (pkgRaw) {
        try {
          const parsed: unknown = JSON.parse(pkgRaw);
          if (isRecord(parsed)) {
            const deps = isRecord(parsed.dependencies) ? parsed.dependencies : {};
            const devDeps = isRecord(parsed.devDependencies) ? parsed.devDependencies : {};
            if (typeof deps.react === 'string' || typeof devDeps.react === 'string') {
              hasReactDep = true;
            }
            for (const [pkg, ver] of Object.entries(deps)) {
              if (typeof ver !== 'string') continue;
              if (BUILD_ONLY_PKGS.has(pkg) || pkg.startsWith('@types/')) continue;
              dependencies[pkg] = ver;
            }
          }
        } catch { /* invalid package.json — ignore */ }
      }

      const hasScriptSources = fileKeys.some((k) =>
        /\.(tsx|jsx|ts|js)$/i.test(k) && k !== '/sw.js'
      );
      const isReactProject = hasTsxOrJsx || (hasReactDep && hasScriptSources);

      const ENTRY_CANDIDATES = [
        '/src/main.tsx', '/src/main.jsx',
        '/src/index.tsx', '/src/index.jsx',
        '/index.tsx', '/index.jsx',
        '/main.tsx', '/main.jsx',
        '/src/App.tsx', '/src/App.jsx',
        '/App.tsx', '/App.jsx',
      ];
      const entry = ENTRY_CANDIDATES.find((c) => c in files);

      res.json({
        exists: fileKeys.length > 0,
        isReactProject,
        template: isReactProject ? 'react-ts' : 'static',
        entry,
        dependencies,
        files,
        filePaths,
        truncated,
        ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
      });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Disk Rehydration — POST /api/projects/:id/restore-files
  // Safely restores project code files (and/or generatedHtml) into projects/<id>/
  // on ephemeral container restart, reload, or cloud sync.
  // A28-H1/A01-M3: disk quotas — per-session bytes, per-owner
  // session count, and a global free-disk floor for non-owners.
  const MAX_SESSION_PROJECT_BYTES = 256 * 1024 * 1024;
  const MAX_SESSIONS_PER_OWNER = 200;
  const MAX_OWNER_PROJECT_BYTES = 1024 * 1024 * 1024;
  async function directorySizeBytes(dir: string, budget: number): Promise<number> {
    // Pass2 B01-M2: entry + depth budgets — millions of zero-byte
    // files walked forever on every write. Over-entry reads as
    // over-budget (refuse).
    let total = 0;
    let entriesSeen = 0;
    const walk = async (current: string, depth: number): Promise<void> => {
      if (total > budget || depth > 64) return;
      let entries;
      try { entries = await fs.readdir(current, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (total > budget) return;
        entriesSeen += 1;
        if (entriesSeen > 50_000) { total = budget + 1; return; }
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) await walk(full, depth + 1);
        else if (entry.isFile()) {
          try { total += (await fs.stat(full)).size; } catch { /* vanished */ }
        }
      }
    };
    await walk(dir, 0);
    return total;
  }
  // Pass2 B01-M2/B22-H3/B28-M6: byte reservations. Check-then-write
  // raced (parallel restores/clones each passed, together they
  // filled the disk); incoming bytes are now reserved before the
  // write and released after, per session, per owner and globally.
  // Per-owner total cap 1 GiB for non-owner pairings (measured
  // total cached 60 s); session-count cap binds at >= 200 for a
  // NEW session; the free-disk floor accounts reservations.
  // Pass3 C01-H2/C28-H2: reservations live in a TTL ledger — any
  // missed release (415 path, mkdir/write throw, future route)
  // self-heals at expiry instead of leaking quota until restart.
  // transientBytes (restore staging/snapshot duplicates of already
  // counted bytes) charge only the global/free-disk budget;
  // netBytes is the net growth charged to owner/session caps
  // (overwrites no longer double-count, C01-L4). A new-session slot
  // is reserved alongside the bytes so parallel claims cannot pass
  // the 200 cap together. Unregistered (forged) pairings share one
  // quota bucket instead of minting a fresh allowance per id
  // (C28-M3); legacy/owner pool unchanged (SEC-H1 owner decision).
  const projectReservationLedger = new ReservationLedger(10 * 60_000);
  const ownerProjectBytesCache = new Map<string, { bytes: number; at: number }>();
  function invalidateOwnerProjectBytes(owner?: string): void {
    if (owner) ownerProjectBytesCache.delete(owner);
    else ownerProjectBytesCache.clear();
  }
  async function measureOwnerProjectBytes(owner: string): Promise<number> {
    const hit = ownerProjectBytesCache.get(owner);
    if (hit && Date.now() - hit.at < 60_000) return hit.bytes;
    let total = 0;
    for (const stem of listSessionIdsForOwner(owner)) {
      total += await directorySizeBytes(
        path.join(process.cwd(), 'projects', stem),
        MAX_OWNER_PROJECT_BYTES,
      );
      if (total > MAX_OWNER_PROJECT_BYTES) break;
    }
    ownerProjectBytesCache.delete(owner);
    ownerProjectBytesCache.set(owner, { bytes: total, at: Date.now() });
    while (ownerProjectBytesCache.size > 500) ownerProjectBytesCache.delete(ownerProjectBytesCache.keys().next().value as string); // C14-L4
    return total;
  }
  type ProjectReservation =
    | { ok: true; release: (success: boolean) => void }
    | { ok: false; refusal: string };
  async function reserveProjectBytes(
    req: Request,
    sessionSegment: string | null,
    incomingBytes: number,
    opts?: { claimingNew?: boolean; transientBytes?: number; netBytes?: number },
  ): Promise<ProjectReservation> {
    const pairingId = resolvePairingId(req);
    const rawOwner = ownerKeyForPairing(pairingId);
    const owner = !isOwnerKey(rawOwner) && pairingId !== null && !isPairingRegistered(pairingId)
      ? 'unregistered'
      : rawOwner;
    const incoming = Math.max(0, incomingBytes);
    const transient = Math.max(0, opts?.transientBytes ?? 0);
    const net = Math.max(0, opts?.netBytes ?? incoming);
    const claimingNew = !isOwnerKey(owner) && (opts?.claimingNew
      ?? (sessionSegment !== null && getSessionOwner(sessionSegment) === null));
    const amounts = new Map<string, number>([
      ['global', incoming + transient],
      [`owner:${owner}`, net],
    ]);
    if (sessionSegment) amounts.set(`session:${sessionSegment}`, net);
    if (claimingNew) amounts.set(`slot:${owner}`, 1);
    const reservationId = projectReservationLedger.reserve(amounts);
    let released = false;
    const release = (success: boolean): void => {
      if (released) return;
      released = true;
      projectReservationLedger.release(reservationId);
      if (success && net > 0) {
        const hit = ownerProjectBytesCache.get(owner);
        if (hit) hit.bytes += net;
      }
    };
    const refuse = (refusal: string): ProjectReservation => {
      release(false);
      return { ok: false, refusal };
    };
    if (!isOwnerKey(owner)) {
      if (claimingNew
        && countSessionsForOwner(owner) + projectReservationLedger.total(`slot:${owner}`) > MAX_SESSIONS_PER_OWNER) {
        return refuse('Too many projects for this browser — delete an old project and try again.');
      }
      const ownerTotal = await measureOwnerProjectBytes(owner);
      if (ownerTotal + projectReservationLedger.total(`owner:${owner}`) > MAX_OWNER_PROJECT_BYTES) {
        return refuse('This browser has reached its total project storage limit — delete an old project and try again.');
      }
    }
    if (sessionSegment) {
      const dir = path.join(process.cwd(), 'projects', sessionSegment);
      const existing = await directorySizeBytes(dir, MAX_SESSION_PROJECT_BYTES);
      const reserved = projectReservationLedger.total(`session:${sessionSegment}`);
      if (existing + reserved > MAX_SESSION_PROJECT_BYTES) {
        return refuse('This project is too large — remove large files and try again.');
      }
    }
    if (!isOwnerRequest(req)) {
      try {
        const stat = await fs.statfs(process.cwd());
        const freeBytes = Number(stat.bavail) * Number(stat.bsize);
        if (freeBytes - projectReservationLedger.total('global') < 128 * 1024 * 1024) {
          return refuse('Server storage is nearly full — please try again later.');
        }
      } catch { /* statfs unavailable — other quotas still bind */ }
    }
    return { ok: true, release };
  }
  app.post('/api/projects/:id/restore-files', toAsyncHandler(async (req, res) => {
    try {
      const rawId = req.params.id || '';
      if (!rawId || rawId === '.' || rawId.includes('/') || rawId.includes('\\') || rawId.includes('..')) {
        return res.status(400).json({ error: 'Invalid project id.' });
      }
      if (isSessionTombstoned(rawId)) return res.status(410).json({ error: 'This chat was deleted.' }); // C20-H2
      const callerOwner = ownerKeyForPairing(resolvePairingId(req));
      const existingOwner = getSessionOwner(rawId);
      if (existingOwner && !ownerMatches(existingOwner, callerOwner)) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      const projectsDir = path.resolve(process.cwd(), 'projects');
      // Pass2 B01-H1/B22-C1: stem — raw id '.' resolved to the
      // projects/ ROOT and overwrote every session's files.
      const stem = projectDirStem(rawId);
      const projectDir = path.resolve(projectsDir, stem);
      if (projectDir === projectsDir || !isPathInside(projectsDir, projectDir)) {
        return res.status(400).json({ error: 'Invalid project id.' });
      }

      const body = bodyRecord(req);
      const filesObj = isRecord(body.files) ? (body.files as Record<string, unknown>) : {};
      const generatedHtml = typeof body.generatedHtml === 'string' ? body.generatedHtml : null;

      // Pass2 B22-M5: normalise-then-dedupe FIRST ('./index.html',
      // 'a//index.html' and 'index.html' are one entry), caps and
      // the actual byte total computed before any write.
      const MAX_RESTORE_FILES = 120;
      const MAX_FILE_BYTES = 350 * 1024;
      const MAX_TOTAL_RESTORE_BYTES = 4 * 1024 * 1024;
      const totalRequested = Object.values(filesObj).filter((v) => typeof v === 'string').length;
      const normalised = new Map<string, string>();
      for (const [rawRelPath, contentVal] of Object.entries(filesObj)) {
        if (typeof contentVal !== 'string') continue;
        const cleanRel = rawRelPath.replace(/\\/g, '/').replace(/^\/+/, '').trim()
          .split('/').filter((seg) => seg !== '' && seg !== '.').join('/');
        if (!cleanRel || cleanRel.split('/').includes('..')) continue;
        if (isForbiddenProjectFile(cleanRel) || isForbiddenToolFile(cleanRel)) continue;
        normalised.set(cleanRel, contentVal);
      }
      const entries: Array<{ rel: string; content: string; byteLen: number }> = [];
      let totalBytes = 0;
      for (const [rel, content] of normalised) {
        if (entries.length >= MAX_RESTORE_FILES) break;
        const byteLen = Buffer.byteLength(content, 'utf-8');
        if (byteLen > MAX_FILE_BYTES || totalBytes + byteLen > MAX_TOTAL_RESTORE_BYTES) continue;
        entries.push({ rel, content, byteLen });
        totalBytes += byteLen;
      }
      const indexRestored = entries.some((e) => e.rel === 'index.html');
      let generatedIndex: { content: string; byteLen: number } | null = null;
      let skippedCount = totalRequested - entries.length;
      if (generatedHtml && !indexRestored) {
        const byteLen = Buffer.byteLength(generatedHtml, 'utf-8');
        if (byteLen <= MAX_FILE_BYTES && totalBytes + byteLen <= MAX_TOTAL_RESTORE_BYTES) {
          generatedIndex = { content: generatedHtml, byteLen };
          totalBytes += byteLen;
        } else {
          skippedCount += 1;
        }
      }

      // Quota on ACTUAL bytes, reserved (B01-M2), before claiming.
      // Pass3 C01-M7/C22-H1: the staging seed copy + pre-restore
      // snapshot duplicate the live tree — reserve those transient
      // bytes against the global/free-disk budget too (they were
      // completely unbudgeted disk amplification).
      const liveBytes = await directorySizeBytes(projectDir, MAX_SESSION_PROJECT_BYTES);
      const transientBytes = liveBytes + Math.min(liveBytes, MAX_SESSION_PROJECT_BYTES);
      const reservation = await reserveProjectBytes(req, stem, totalBytes, { transientBytes });
      if (!reservation.ok) return res.status(413).json({ error: reservation.refusal });
      try {
        // A01-H2: claim BEFORE creating the dir and honour refusal.
        if (!existingOwner) {
          if (!claimSession(rawId, callerOwner)) {
            reservation.release(false);
            return res.status(403).json({ error: 'This project belongs to another browser.' });
          }
          await flushSessionOwnersToCloud();
        }
        // Pass2 B22-M5/M9: snapshot first, stage the overlay on a
        // copy of the live dir, swap atomically — under the
        // per-project lock. A failure leaves the live dir untouched.
        // Snapshot BEFORE the lock: createVersion takes the same
        // per-project lock, so calling it inside self-deadlocked.
        await createVersion(rawId, 'before restore').catch(() => null);
        const restoredCount = await withProjectDirLock(rawId, async () => {
          const rand = `${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
          const stageDir = path.join(projectsDir, `.restore-tmp-${stem}-${rand}`);
          const backupDir = path.join(projectsDir, `.restore-backup-${stem}-${rand}`);
          await fs.mkdir(stageDir, { recursive: true });
          try {
            // Seed the stage with the live dir (partial overlay).
            // Pass3 C01-M7: bounded (entries/depth/bytes) and
            // symlinks/special files are counted, not silently
            // dropped — in-project symlinks are recreated.
            const copyBudget = { entries: 0, bytes: 0, skipped: 0 };
            const copyTree = async (src: string, dest: string, depth: number): Promise<void> => {
              if (depth > 32) { copyBudget.skipped += 1; return; }
              let dirEntries;
              try { dirEntries = await fs.readdir(src, { withFileTypes: true }); } catch { return; }
              for (const e of dirEntries) {
                copyBudget.entries += 1;
                if (copyBudget.entries > 20_000) throw new Error('Project has too many files to restore safely.');
                const from = path.join(src, e.name);
                const to = path.join(dest, e.name);
                if (e.isDirectory()) {
                  await fs.mkdir(to, { recursive: true });
                  await copyTree(from, to, depth + 1);
                } else if (e.isFile()) {
                  const st = await fs.stat(from).catch(() => null);
                  copyBudget.bytes += st?.size ?? 0;
                  if (copyBudget.bytes > MAX_SESSION_PROJECT_BYTES) {
                    throw new Error('Project is too large to restore safely.');
                  }
                  await fs.copyFile(from, to);
                } else if (e.isSymbolicLink()) {
                  try {
                    const target = await fs.readlink(from);
                    const resolvedTarget = path.resolve(path.dirname(from), target);
                    if (isPathInside(projectDir, resolvedTarget)) {
                      await fs.symlink(target, to);
                    } else {
                      copyBudget.skipped += 1;
                    }
                  } catch { copyBudget.skipped += 1; }
                } else {
                  copyBudget.skipped += 1;
                }
              }
            };
            await copyTree(projectDir, stageDir, 0);
            skippedCount += copyBudget.skipped;
            let count = 0;
            for (const entry of entries) {
              const targetAbs = path.resolve(stageDir, entry.rel);
              if (!isPathInside(stageDir, targetAbs)) continue;
              await fs.mkdir(path.dirname(targetAbs), { recursive: true });
              await fs.writeFile(targetAbs, entry.content, 'utf-8');
              count += 1;
            }
            if (generatedIndex) {
              await fs.writeFile(path.join(stageDir, 'index.html'), generatedIndex.content, 'utf-8');
              count += 1;
            }
            const destExists = await fs.stat(projectDir).then(() => true).catch(() => false);
            if (destExists) await fs.rename(projectDir, backupDir);
            try {
              await fs.rename(stageDir, projectDir);
            } catch (swapErr) {
              if (destExists) await fs.rename(backupDir, projectDir).catch(() => {});
              throw swapErr;
            }
            await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
            return count;
          } catch (err) {
            await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
            throw err;
          }
        });
        if (generatedIndex) {
          try {
            await deployHtmlFile(generatedIndex.content, rawId, 'index.html');
          } catch { /* ignore deploy note */ }
        }
        reservation.release(true);
        res.json({ success: true, restoredCount, skippedCount, totalRequested, partial: skippedCount > 0 });
      } catch (err) {
        reservation.release(false);
        throw err;
      }
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // File Read
  // ERR-L1: cap single-file reads — the tool used to read an unbounded
  // file into memory (a multi-GB log or data file could OOM the server).
  // Stat first; refuse anything over the cap instead of reading it.
  const TOOL_FILE_READ_MAX_BYTES = 1 * 1024 * 1024; // 1 MB
  app.post('/api/tools/file-read', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const filePath = strVal(body.filePath);
      if (!filePath) return res.status(400).json({ error: 'filePath is required' });

      // A20-H2: canonicalize before ANY check — a symlink
      // projects/<own>/leak -> data/ must be judged as data/, not as
      // the caller's own project.
      const absolutePath = canonicalizePath(path.resolve(process.cwd(), filePath));
      if (!isPathInside(process.cwd(), absolutePath)) {
        return res.status(403).json({ error: 'Access denied' });
      }
      // R2-C1 (2026-12-02): confinement alone let any paired caller read
      // full API-key values (.secrets.json, data/router-keys.json) and
      // the server token itself (data/.server-auth-token). Never serve
      // secret/key files through this tool.
      const relativePath = path.relative(process.cwd(), absolutePath);
      // Artifacts-explorer scope (2026-12-05): explorer calls are
      // confined to projects/ — the site's own source is unreachable
      // from the explorer even if a stale tab or crafted path asks for
      // it. Non-explorer callers keep the existing rules.
      if (isExplorerScopedRequest(body) && !isWithinProjectsDir(relativePath)) {
        return res.status(403).json({ error: 'Explorer files are limited to projects/' });
      }
      if (isForbiddenToolFile(relativePath)) {
        return res.status(403).json({ error: 'Access denied' });
      }
      // R1 C-1: the deny-list above stops secret/key files, but every
      // other pairing's data also lives outside it (chats, memory, jobs,
      // usage, the ownership registry). A pairing may read only its own
      // data — everything else goes through the scoped accessors.
      if (!isToolPathReadableByOwner(relativePath, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const st = await fs.stat(absolutePath);
      if (st.size > TOOL_FILE_READ_MAX_BYTES) {
        return res.status(413).json({ error: `File too large to read (${String(st.size)} bytes exceeds the ${String(TOOL_FILE_READ_MAX_BYTES)} byte limit).` });
      }
      const raw = await fs.readFile(absolutePath);
      // A26-H4: flag binary so the explorer never opens/edits it as
      // lossy UTF-8 text (saving that back corrupts the file).
      if (looksBinaryBuffer(raw)) {
        return res.json({ content: '', binary: true, size: st.size });
      }
      res.json({ content: raw.toString('utf-8'), binary: false });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // File Write
  /** S14-H2 (round-2): hand edits through the file-write/file-edit routes
   * never snapshotted, so a bad edit could not be undone. Snapshot the
   * session project after the write (best effort — a snapshot failure
   * never fails the write). The session comes from the request body when
   * given, else from a projects/<session>/... path. */
  // Pass2 B28-M7: hand-edit snapshots debounce per session (1/min,
  // trailing) — every edit used to copy the whole project.
  const snapshotDebounce = new Map<string, ReturnType<typeof setTimeout>>();
  const snapshotLastAt = new Map<string, number>();
  async function snapshotEditedSession(sessionIdArg: unknown, relativePath: string): Promise<void> {
    const fromPath = relativePath.startsWith('projects/') ? relativePath.split('/')[1] : undefined;
    const sessionId = fromPath ?? (typeof sessionIdArg === 'string' && sessionIdArg ? sessionIdArg : undefined);
    if (!sessionId) return;
    const now = Date.now();
    const last = snapshotLastAt.get(sessionId) ?? 0;
    if (now - last >= 60_000 && !snapshotDebounce.has(sessionId)) {
      snapshotLastAt.set(sessionId, now);
      try { await createVersion(sessionId, 'hand edit'); } catch { /* best effort */ }
      return;
    }
    // Pass3 C01-M6/C28-M7: bound the debounce maps.
    if (snapshotLastAt.size > 1000) {
      const cutoff = now - 3600_000;
      for (const [k, v] of snapshotLastAt) if (v < cutoff) snapshotLastAt.delete(k);
      if (snapshotLastAt.size > 1000) snapshotLastAt.clear();
    }
    if (!snapshotDebounce.has(sessionId) && snapshotDebounce.size < 256) {
      const timer = setTimeout(() => {
        snapshotDebounce.delete(sessionId);
        snapshotLastAt.set(sessionId, Date.now());
        void createVersion(sessionId, 'hand edit').catch(() => null);
      }, Math.max(1_000, 60_000 - (now - last)));
      timer.unref();
      snapshotDebounce.set(sessionId, timer);
    }
  }

  app.post('/api/tools/file-write', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const filePath = strVal(body.filePath);
      const content = body.content;
      const sessionId = body.sessionId;
      if (!filePath || typeof content !== 'string') return res.status(400).json({ error: 'filePath and content are required' });

      // A20-H2: canonicalize before ANY check (see file-read).
      const absolutePath = canonicalizePath(path.resolve(process.cwd(), filePath));
      if (!isPathInside(process.cwd(), absolutePath)) {
        return res.status(403).json({ error: 'Access denied' });
      }
      // S18 wave: same secret/protected deny-list as file-read — a
      // write must never overwrite key material or the server's code.
      // The whole data/ directory is off-limits too (key/token stores,
      // chats, memory — the server writes those itself, never through
      // this route).
      const relativePath = path.relative(process.cwd(), absolutePath);
      // Artifacts-explorer scope (2026-12-05): explorer edits are
      // confined to projects/ — the site's own source is uneditable
      // from the explorer. Non-explorer callers keep the existing rules.
      if (isExplorerScopedRequest(body) && !isWithinProjectsDir(relativePath)) {
        return res.status(403).json({ error: 'Explorer files are limited to projects/' });
      }
      if (relativePath === 'data' || relativePath.startsWith('data/') || isForbiddenToolWritePath(relativePath)) {
        return res.status(403).json({ error: 'Access denied' });
      }
      // R2 L-7: a second pairing may not write repo source outside the
      // session project dir (server/agent/*.ts, src/*, package.json,
      // ...). The owner keeps full access; the deny-list above already
      // refuses package.json for everyone.
      if (repoSourceWriteDenied(relativePath, req)) {
        return res.status(403).json({ error: 'Only the owner browser may write files outside projects/' });
      }
      // R1 H-2 + Pass2 B01-M3: ownership WITHOUT claiming first —
      // quota/reservation runs before any claim, so an over-cap
      // attempt leaves no registry record.
      if (projectSessionWriteDeniedNoClaim(relativePath, req)) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      const writeSegment = relativePath.replace(/\\/g, '/').startsWith('projects/')
        ? relativePath.replace(/\\/g, '/').split('/')[1] ?? null
        : null;
      const contentBytes = Buffer.byteLength(content, 'utf-8');
      const existingWriteBytes = await fs.stat(absolutePath).then((st) => st.size).catch(() => 0);
      const writeReservation = await reserveProjectBytes(
        req, writeSegment, contentBytes,
        { netBytes: Math.max(0, contentBytes - existingWriteBytes) },
      );
      if (!writeReservation.ok) return res.status(413).json({ error: writeReservation.refusal });
      // Claim now (quota passed), then write under the reservation.
      const claimDenied = projectSessionWriteDenied(relativePath, req)
        || (relativePath.replace(/\\/g, '/').startsWith('projects/')
          && typeof sessionId === 'string' && sessionId
          && !ensureSessionAccess(sessionId, ownerKeyForPairing(resolvePairingId(req))));
      if (claimDenied) {
        writeReservation.release(false);
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      // Pass3 C01-H2: everything after the reservation runs under
      // try/finally — the explorer-binary 415 and mkdir/write
      // throws used to leak the reservation permanently. Pass3
      // C01-M6: the write itself holds the per-project lock so a
      // restore swap cannot interleave with it.
      let writeSucceeded = false;
      try {
      const doWrite = async (): Promise<'binary' | 'ok'> => {
      // A26-H4: the explorer may never overwrite a binary file with
      // decoded text.
      if (isExplorerScopedRequest(body)) {
        // B14-M3: sniff only the head — never buffer a whole
        // (possibly tens-of-MB) existing file to check binary.
        let existing: Buffer | null = null;
        try {
          const handle = await fs.open(absolutePath, 'r');
          try {
            const buf = Buffer.alloc(8192);
            const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
            existing = buf.subarray(0, bytesRead);
          } finally { await handle.close(); }
        } catch { existing = null; }
        if (existing && looksBinaryBuffer(existing)) {
          return 'binary';
        }
      }
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, content, 'utf-8');
      return 'ok';
      };
      const writeOutcome = writeSegment
        ? await withProjectDirLock(writeSegment, doWrite)
        : await doWrite();
      if (writeOutcome === 'binary') {
        return res.status(415).json({ error: 'Binary files cannot be edited as text.' });
      }
      writeSucceeded = true;
      } finally {
        writeReservation.release(writeSucceeded);
      }
      // Pass3 C28-L2: snapshot after the write without holding the
      // large-body slot through it (debounced, best-effort).
      void snapshotEditedSession(sessionId, relativePath);

      // Step 11: writing a projects/*.html file runs the same deployHtmlFile
      // PWA path the agent's write_to_file tool already uses (manifest +
      // service worker + session copy), so a static template applied via
      // this endpoint previews exactly like a model-built site. A deploy
      // failure never fails the write itself.
      const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
      // M64: writing posts.json regenerates rss.xml from it right away —
      // the feed no longer waits for some page to be re-deployed after
      // posts.json lands. Best-effort: never fails the write itself.
      if (normalized.startsWith('projects/') && normalized.endsWith('posts.json')) {
        try {
          const sessionDir = path.dirname(absolutePath);
          await refreshBlogRssForSessionDir(sessionDir);
        } catch (err: unknown) {
          console.warn('file-write RSS refresh note:', errMsg(err));
        }
      }
      if (normalized.startsWith('projects/') && normalized.endsWith('.html')) {
        try {
          // Multi-page (shop phase): the target filename goes through so
          // a sub-page is enriched in place instead of overwriting index.
          const deployed = await deployHtmlFile(content, typeof sessionId === 'string' ? sessionId : undefined, path.basename(normalized));
          if (deployed.success) {
            return res.json({ success: true, previewUrl: deployed.url, deployedHtml: deployed.html, path: deployed.path });
          }
        } catch (err: unknown) {
          console.warn('file-write PWA deploy note:', errMsg(err));
        }
      }

      res.json({ success: true });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // File Edit
  app.post('/api/tools/file-edit', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const filePath = strVal(body.filePath);
      const oldText = strVal(body.oldText);
      const newText = strVal(body.newText);
      if (!filePath) return res.status(400).json({ error: 'filePath is required' });
      // S22-M1: an empty oldText "matches" everywhere — 'abc'.includes('')
      // is true and 'abc'.replace('', 'X') is 'Xabc' — so a call that
      // omits oldText silently prepended newText to the file instead of
      // failing. (Empty newText stays legitimate: it deletes oldText.)
      if (!oldText) return res.status(400).json({ error: 'oldText is required' });
      // A20-H2: canonicalize before ANY check (see file-read).
      const absolutePath = canonicalizePath(path.resolve(process.cwd(), filePath));
      if (!isPathInside(process.cwd(), absolutePath)) return res.status(403).json({ error: 'Access denied' });
      // S18 wave: same secret/protected deny-list as file-read, and the
      // whole data/ directory is off-limits (see file-write).
      const relativePath = path.relative(process.cwd(), absolutePath);
      // Artifacts-explorer scope (2026-12-05): confined to projects/,
      // same as file-write (see above).
      if (isExplorerScopedRequest(body) && !isWithinProjectsDir(relativePath)) {
        return res.status(403).json({ error: 'Explorer files are limited to projects/' });
      }
      if (relativePath === 'data' || relativePath.startsWith('data/') || isForbiddenToolWritePath(relativePath)) {
        return res.status(403).json({ error: 'Access denied' });
      }
      // R2 L-7: same repo-source rule as file-write.
      if (repoSourceWriteDenied(relativePath, req)) {
        return res.status(403).json({ error: 'Only the owner browser may write files outside projects/' });
      }
      // R1 H-2 + Pass2 B01-M3: no-claim check; claim after quota.
      if (projectSessionWriteDeniedNoClaim(relativePath, req)) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }

      const st = await fs.stat(absolutePath);
      if (st.size > TOOL_FILE_READ_MAX_BYTES) {
        return res.status(413).json({ error: `File too large to edit through this route (${String(st.size)} bytes exceeds the ${String(TOOL_FILE_READ_MAX_BYTES)} byte limit).` });
      }
      const content = await fs.readFile(absolutePath, 'utf-8');
      if (!content.includes(oldText)) {
        return res.status(400).json({ error: 'Target text not found in file.' });
      }

      const newContent = content.replace(oldText, newText);
      // Pass2 B01-M2: file-edit had NO quota call — charge the growth.
      const editSegment = relativePath.replace(/\\/g, '/').startsWith('projects/')
        ? relativePath.replace(/\\/g, '/').split('/')[1] ?? null
        : null;
      const delta = Math.max(0, Buffer.byteLength(newContent, 'utf-8') - Buffer.byteLength(content, 'utf-8'));
      const editReservation = await reserveProjectBytes(req, editSegment, delta);
      if (!editReservation.ok) return res.status(413).json({ error: editReservation.refusal });
      if (projectSessionWriteDenied(relativePath, req)) {
        editReservation.release(false);
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      // Pass3 C01-H2/M6: finally-release + per-project lock.
      let editSucceeded = false;
      try {
        const doEdit = async (): Promise<void> => {
          await fs.writeFile(absolutePath, newContent, 'utf-8');
        };
        if (editSegment) await withProjectDirLock(editSegment, doEdit);
        else await doEdit();
        editSucceeded = true;
      } finally {
        editReservation.release(editSucceeded);
      }
      void snapshotEditedSession(undefined, relativePath);
      res.json({ success: true });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Glob (File Search) — argv array via execFile, never a shell string:
  // the old `find . -name "${pattern}"` executed $(...) / backticks in the
  // pattern. The pattern is one argv to -name, so shell metacharacters are
  // inert. A pattern starting with '-' is still just -name's argument.
  app.post('/api/tools/glob', execThrottleGuard, toAsyncHandler(async (req, res) => {
    // L2 (audit follow-up, 2026-12-05): find on a missing projects/
    // exits 1 — the catch below must know this was an explorer call
    // to answer { files: [] } instead of a 500.
    let explorerScoped = false;
    try {
      const body = bodyRecord(req);
      const pattern = body.pattern;
      if (!pattern || typeof pattern !== 'string') return res.status(400).json({ error: 'pattern is required' });
      // Artifacts-explorer scope (2026-12-05): an explorer search runs
      // inside projects/ only, so the site's own filenames are never
      // even enumerated for it. Non-explorer callers search the whole
      // workspace as before.
      explorerScoped = isExplorerScopedRequest(body);
      const searchRoot = explorerScoped ? 'projects' : '.';
      const { stdout } = await execFilePromise('find', [searchRoot, '-name', pattern, '-not', '-path', '*/node_modules/*', '-not', '-path', '*/.git/*', '-not', '-path', './data/*'], { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024, timeout: 30_000 });
      // R1 C-2: never enumerate secret/token filenames or another
      // pairing's data — filter every hit through the same ownership +
      // deny-list rules as file-read.
      const owner = ownerKeyForPairing(resolvePairingId(req));
      const files = stdout.split('\n').filter(f => f.trim() !== '').map(f => f.replace('./', '')).filter((f) => {
        if (!isToolPathReadableByOwner(f, owner) || isForbiddenToolFile(f)) return false;
        if (!explorerScoped) return true;
        if (!isWithinProjectsDir(f)) return false;
        // L1 (audit follow-up, 2026-12-05): find enumerates a symlink
        // FILE inside projects/ pointing at site source, leaking its
        // name even though opening it is refused. Judge the canonical
        // target (A20-H2), not the lexical path — and drop a broken
        // symlink, which has no target to show. A symlink to another
        // real file inside projects/ still passes.
        const abs = path.resolve(process.cwd(), f);
        try {
          if (lstatSync(abs).isSymbolicLink()) statSync(abs);
        } catch {
          return false;
        }
        const canonicalRel = path.relative(process.cwd(), canonicalizePath(abs));
        return isWithinProjectsDir(canonicalRel);
      });
      res.json({ files });
    } catch (error: unknown) {
      // L2 (audit follow-up, 2026-12-05): projects/ is created at
      // startup, but if it is deleted while the server runs, find exits
      // 1 with ENOENT — an explorer search over an empty workspace,
      // not a 500.
      if (explorerScoped && error instanceof Error && error.message.includes('No such file or directory')) {
        return res.json({ files: [] });
      }
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Grep (Content Search with line numbers) — argv array via execFile.
  // The old code interpolated pattern + path into a shell string (only
  // double quotes were escaped), so $(...) / backticks executed. `--`
  // ends option parsing so a searchPath starting with '-' cannot become
  // a grep flag; output is capped to 100 lines in JS instead of `| head`.
  // R2P2-S22-L1: the pattern itself sits in option position, so it is
  // passed as `-e pattern` — a pattern like `-v` or `--file=<path>`
  // used to be parsed as a grep flag, not searched literally.
  // R2P2-S22-L2: glob/grep/git-status/git-diff run in the exec bucket.
  app.post('/api/tools/grep', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const pattern = strVal(body.pattern);
      const searchPath = strVal(body.searchPath, '.') || '.';
      if (!pattern) return res.status(400).json({ error: 'pattern is required' });
      // R1 C-2: the search path itself must stay inside the workspace,
      // never inside data/ (chats, tokens, jobs of every pairing), and
      // never inside another pairing's project.
      // A20-H2: canonicalize first — a symlink inside the caller's own
      // project pointing at data/ must be judged as data/. Grep itself
      // runs on the canonical relative path so its output stays
      // workspace-relative.
      const searchAbs = canonicalizePath(path.resolve(process.cwd(), searchPath));
      if (!isPathInside(process.cwd(), searchAbs)) {
        return res.status(403).json({ error: 'Access denied' });
      }
      const searchRel = path.relative(process.cwd(), searchAbs).replace(/\\/g, '/');
      const searchRoot = searchRel === '' ? '.' : searchRel;
      const owner = ownerKeyForPairing(resolvePairingId(req));
      if (searchRel === 'data' || searchRel.startsWith('data/') || !isToolPathReadableByOwner(searchRel === '' ? '.' : searchRel, owner)) {
        return res.status(403).json({ error: 'Access denied' });
      }
      try {
        const { stdout } = await execFilePromise(
          'grep',
          ['-rnE', '-e', pattern, '--exclude-dir=node_modules', '--exclude-dir=.git', '--exclude-dir=dist', '--exclude-dir=data', '--', searchRoot],
          { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024, timeout: 30_000 }
        );
        // S22-L5: filter FIRST, then cap — the old code sliced the first
        // 100 raw matches and only then dropped secret/foreign files, so
        // a search whose first 100 hits were all filtered out returned
        // nothing even when legitimate matches existed past line 100.
        const matches = stdout.split('\n').filter(f => f.trim() !== '').map(f => f.replace(/^\.\//, ''))
          // R1 C-2: drop any match that landed in a secret file or in
          // another pairing's data — a grep across '.' used to return raw
          // key values out of .secrets.json and other pairings' chats.
          .filter((m) => {
            const file = m.split(':')[0];
            return isToolPathReadableByOwner(file, owner) && !isForbiddenToolFile(file);
          })
          .slice(0, 100);
        res.json({ matches, files: Array.from(new Set(matches.map(m => m.split(':')[0]))) });
      } catch (err: unknown) {
        if (errNum(err, 'code') === 1) return res.json({ matches: [], files: [] });
        throw err;
      }
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Bash Execution — owner-only (R1 C-3).
  app.post('/api/tools/bash', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      // R1 C-3: an unrestricted shell as the server user nullifies every
      // file guard and all S18 isolation (one `cat` reads any pairing's
      // chats, keys and the server token). Shell access is owner-only —
      // the model path (run_command) stays confined, and paired browsers
      // get an honest refusal instead of a shell.
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Shell access is available only to the owner browser.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const command = strVal(bodyRecord(req).command);
      if (!command) return res.status(400).json({ error: 'command is required' });
      const { stdout, stderr } = await withHeavyChildSlot('owner shell', () => execPromise(command, { cwd: process.cwd(), timeout: 120_000, env: scrubbedChildEnv(), maxBuffer: 4 * 1024 * 1024 }), { priority: true });
      res.json({ stdout, stderr });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error), stdout: strField(error, 'stdout'), stderr: strField(error, 'stderr') });
    }
  }));

  // R2P1-S22-M2: the same lightweight per-pairing throttle for the
  // outbound-fetch routes (web-fetch / send-http-request /
  // test-api-endpoint) — the 1 MB body cap bounds one response, not
  // the number of responses, so a tight loop was a sustained
  // bandwidth/CPU burn against the 512 MB instance and a hammer
  // against allowlisted hosts, with no 429 ever returned. 20/min per
  // pairing/IP, one shared budget across the three routes (same shape
  // as the search throttle). send-http-request additionally gates on
  // the owner inside its handler, before the throttle, so a non-owner
  // hammer still gets 403 and never consumes budget. Entries are
  // pruned lazily and the map is bounded by the prune.
  const fetchThrottle = new SlidingWindowBuckets();
  const oauthStartThrottle = new SlidingWindowBuckets();
  const signinMintThrottle = new SlidingWindowBuckets();
  const FETCH_THROTTLE_MAX = 20;
  const FETCH_THROTTLE_WINDOW_MS = 60_000;
  function fetchRouteAllowed(req: Request): boolean {
    // Pass3 C28-L1: peek only — commit after the outbound slot is
    // acquired, so slot refusals do not burn the fetch bucket.
    const { keys, maxima } = dualThrottleKeys(FETCH_THROTTLE_MAX, req);
    return fetchThrottle.peek(keys, maxima, FETCH_THROTTLE_WINDOW_MS).allowed;
  }
  function fetchRouteCommit(req: Request): void {
    const { keys } = dualThrottleKeys(FETCH_THROTTLE_MAX, req);
    fetchThrottle.commit(keys, FETCH_THROTTLE_WINDOW_MS, Date.now());
  }
  // Pass2 B28-M9: outbound-fetch concurrency cap with owner reserve
  // (8 global, non-owner 6) — a loop of slow allowlisted fetches
  // pinned unbounded sockets/buffers.
  let outboundFetchInFlight = 0;
  let outboundFetchInFlightNonOwner = 0;
  function acquireOutboundFetchSlot(req: Request, res: Response): boolean {
    const owner = isOwnerRequest(req);
    if (outboundFetchInFlight >= 8 || (!owner && outboundFetchInFlightNonOwner >= 6)) {
      res.setHeader('Retry-After', '5');
      res.status(503).json({ error: 'Too many outbound fetches in flight — please retry in a moment.' });
      return false;
    }
    outboundFetchInFlight += 1;
    if (!owner) outboundFetchInFlightNonOwner += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      outboundFetchInFlight = Math.max(0, outboundFetchInFlight - 1);
      if (!owner) outboundFetchInFlightNonOwner = Math.max(0, outboundFetchInFlightNonOwner - 1);
    };
    res.once('finish', release);
    res.once('close', release);
    return true;
  }

  // Web Fetch
  app.post('/api/tools/web-fetch', toAsyncHandler(async (req, res) => {
    try {
      // R2P1-S22-M2: throttled (shared 20/min fetch budget) before
      // any work — a loop here is a server-side outbound fetch per
      // call (15 s timeout, up to 1 MB downloaded).
      const url = strVal(bodyRecord(req).url);
      if (!url) return res.status(400).json({ error: 'url is required' });
      if (!fetchRouteAllowed(req)) {
        return res.status(429).json({ error: 'Too many fetch requests — please wait a minute and try again.' });
      }
      if (!acquireOutboundFetchSlot(req, res)) return;
      fetchRouteCommit(req);
      // R2 S01 L-3 + R3 S01 M-3: SSRF allowlist, redirect-safe — the
      // initial URL and every redirect target are re-validated, so a
      // public URL may not 302 to a private/loopback host.
      // R-MED-6: 15 s timeout + ~1 MB body cap (with a truncation note)
      // instead of an unbounded fetch + response.text().
      let response: globalThis.Response;
      try {
        response = await fetchAllowlisted(url, { signal: AbortSignal.timeout(15000), allowedPorts: [80, 443] });
      } catch (err: unknown) {
        if (isSsrfRefusal(err)) return res.status(400).json({ error: errMsg(err) });
        throw err;
      }
      // S22-H1: stream with a hard byte cap — the old response.text()
      // buffered the whole body before slicing it.
      const { text: raw, truncated } = await readCappedFetchBody(response);
      res.json({ data: raw, truncated });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Web Search — one shared implementation (server/agent/webSearch.ts):
  // worker multi-provider chain first, then SearXNG, DuckDuckGo,
  // Wikipedia. The old route called the DuckDuckGo instant-answer API
  // only, with NO timeout, and returned nothing for prices, news and
  // "latest" queries. Shape is unchanged for the ToolsModal client.
  // A20 M53: light per-pairing throttle on the two search routes (20
  // requests per minute per pairing/IP) — the keyless legs have no
  // quota of their own, so an accidental loop must not burn them.
  // Entries are pruned lazily and the map is bounded by the prune.
  const searchThrottle = new SlidingWindowBuckets();
  const SEARCH_THROTTLE_MAX = 20;
  const SEARCH_THROTTLE_WINDOW_MS = 60_000;
  function searchRouteAllowed(req: Request): boolean {
    // R2P2-S22-L3: pairing AND ip buckets (see dualThrottleCheck).
    return dualThrottleCheck(searchThrottle, SEARCH_THROTTLE_MAX, SEARCH_THROTTLE_WINDOW_MS, req).allowed;
  }
  // ERR-L7: the same lightweight per-pairing throttle for the heavy
  // exec routes (bash / tsc / npm install / npm audit / claw / OmO /
  // lazycodex / verify-build) — an accidental (or malicious) loop used
  // to run unbounded shell work per pairing. 10/min is plenty for the
  // human Tools-modal flows these routes serve; the agent's own turns
  // run their tools in-process, not through these HTTP routes.
  const execThrottle = new SlidingWindowBuckets();
  const EXEC_THROTTLE_MAX = 10;
  const EXEC_THROTTLE_WINDOW_MS = 60_000;
  function execRouteAllowed(req: Request): boolean {
    // R2P2-S22-L3: pairing AND ip buckets (see dualThrottleCheck).
    return dualThrottleCheck(execThrottle, EXEC_THROTTLE_MAX, EXEC_THROTTLE_WINDOW_MS, req).allowed;
  }
  const OWNER_ONLY_EXEC_PATHS = new Set([
    '/api/tools/bash', '/api/tools/install-package', '/api/tools/compile-project',
    '/api/tools/lint-project', '/api/tools/sandbox', '/api/tools/verify-build',
    '/api/tools/scan-vulnerabilities', '/api/tools/claw-doctor', '/api/tools/claw-hip',
    '/api/tools/clawhip', '/api/tools/omo-coordinate', '/api/tools/omx-protocol',
    '/api/tools/lazycodex',
  ]);
  function execThrottleGuard(req: Request, res: Response, next: NextFunction): void {
    // A28-L3: cheap owner gate before the shared IP bucket.
    const guardPath = normalizeRoutePath(req.originalUrl || req.url || '');
    if (OWNER_ONLY_EXEC_PATHS.has(guardPath) && !isOwnerRequest(req)) {
      res.status(403).json({ error: 'This tool belongs to the owner browser.', code: OWNER_PAIRING_REQUIRED_CODE });
      return;
    }
    if (!execRouteAllowed(req)) {
      res.status(429).json({ error: 'Too many exec requests — please wait a minute and try again.' });
      return;
    }
    next();
  }
  app.post('/api/tools/web-search', toAsyncHandler(async (req, res) => {
    const query = strVal(bodyRecord(req).query);
    try {
      if (!query) return res.status(400).json({ error: 'query is required' });
      if (!searchRouteAllowed(req)) {
        return res.status(429).json({ error: 'Too many searches — please wait a minute and try again.' });
      }
      if (!query) return res.status(400).json({ error: 'query is required' });
      // Pass1 A17-H2: only the owner may wake the worker / burn its
      // search keys through this public route; everyone else gets
      // the keyless legs.
      const outcome = await searchWeb(query, { noWorker: !isOwnerRequest(req) });
      const results = outcome.results.map((r) => ({ text: r.snippet || r.title, url: r.url }));
      res.json({
        results,
        abstract: outcome.results[0] ? outcome.results[0].snippet : '',
        // Pass1 A17-M6: name the real provider; the old google.com
        // searchUrl implied Google grounding that never happened.
        source: outcome.provider === 'none' ? 'No results' : outcome.provider,
        provider: outcome.provider,
        cached: outcome.cached === true,
      });
    } catch (error: unknown) {
      // A20 L53: an overlong query is a client error, not a 500.
      if (errMsg(error).includes('too long')) {
        return res.status(400).json({ error: errMsg(error) });
      }
      api5xxLog(`Search error: ${scrubKeyMaterial(errMsg(error))}`); // Pass3 C28-L5
      res.status(500).json({
        error: "Search failed — please try again in a moment.",
      });
    }
  }));

  // Live web search (GET) — same shared implementation, for the client
  // and skills that need real results with source URLs. Public like every
  // other /api route since the server lock was removed 2026-12-05.
  app.get('/api/search', toAsyncHandler(async (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q : (typeof req.query.query === 'string' ? req.query.query : '');
    if (!query.trim()) return res.status(400).json({ error: 'query is required (?q=...)' });
    if (!searchRouteAllowed(req)) {
      return res.status(429).json({ error: 'Too many searches — please wait a minute and try again.' });
    }
    try {
      const outcome = await searchWeb(query.trim(), { noWorker: !isOwnerRequest(req) });
      res.json({ query: query.trim(), provider: outcome.provider, cached: outcome.cached === true, results: outcome.results });
    } catch (error: unknown) {
      // A20 L53: an overlong query is a client error, not a 500.
      if (errMsg(error).includes('too long')) {
        return res.status(400).json({ error: errMsg(error) });
      }
      throw error;
    }
  }));

  // Project Analysis — R2 S01 H-5: this used to walk the whole workspace
  // and return the first 10 .html/.ts/.tsx/.css files, including other
  // pairings' session projects. The list is now filtered through the
  // same ownership rule as file-read (foreign session projects + secret
  // files never appear), and only the caller's readable files are read.
  // R2P2-S22-M3: exec-throttled (whole-workspace walk per call), and
  // every candidate is judged by its CANONICAL path — the old walk
  // filtered the lexical name then readFile followed symlinks, so a
  // symlink inside the caller's project pointing at a secret or a
  // foreign project returned its target's contents; reads were also
  // uncapped and the walk unbounded.
  app.post('/api/tools/analyze-project', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      const analysisBody = bodyRecord(req);
      const analysisType = analysisBody.type;
      const owner = ownerKeyForPairing(resolvePairingId(req));
      const requestedSessionId = strVal(analysisBody.sessionId);
      let analyzeRoot = process.cwd();
      if (requestedSessionId) {
        if (!ensureSessionAccess(requestedSessionId, owner)) {
          return res.status(403).json({ error: 'This project belongs to another browser.' });
        }
        const projectsRoot = path.resolve(process.cwd(), 'projects');
        analyzeRoot = path.resolve(projectsRoot, projectDirStem(requestedSessionId));
        if (!isPathInside(projectsRoot, analyzeRoot)) {
          return res.status(400).json({ error: 'Invalid project id.' });
        }
        try {
          const stat = await fs.stat(analyzeRoot);
          if (!stat.isDirectory()) return res.json({ files: [], analysisType });
        } catch {
          return res.json({ files: [], analysisType });
        }
        // A symlinked session dir must still land inside projects/.
        analyzeRoot = canonicalizePath(analyzeRoot);
        if (!isPathInside(canonicalizePath(projectsRoot), analyzeRoot)) {
          return res.status(400).json({ error: 'Invalid project id.' });
        }
      }
      // Bounded walk: at most ANALYZE_WALK_MAX_ENTRIES entries visited,
      // symlink entries dropped outright (never followed, like the
      // download routes), data/ never walked.
      const ANALYZE_WALK_MAX_ENTRIES = 5000;
      let walkBudget = ANALYZE_WALK_MAX_ENTRIES;
      const collected: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        if (walkBudget <= 0) return;
        let entries: import('fs').Dirent[];
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (walkBudget <= 0) return;
          walkBudget -= 1;
          if (entry.isSymbolicLink()) continue;
          if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
          if (entry.name === 'data' && dir === process.cwd()) continue;
          const resPath = path.resolve(dir, entry.name);
          if (entry.isDirectory()) await walk(resPath);
          else if (entry.isFile()) collected.push(resPath);
        }
      };
      await walk(analyzeRoot);
      const relevantFiles: Array<{ rel: string; abs: string }> = [];
      for (const abs of collected) {
        if (relevantFiles.length >= 10) break;
        if (!(abs.endsWith('.html') || abs.endsWith('.tsx') || abs.endsWith('.ts') || abs.endsWith('.css'))) continue;
        const canonicalAbs = canonicalizePath(abs);
        if (!isPathInside(process.cwd(), canonicalAbs)) continue;
        const canonicalRel = path.relative(process.cwd(), canonicalAbs).replace(/\\/g, '/');
        if (isForbiddenToolFile(canonicalRel) || !isToolPathReadableByOwner(canonicalRel, owner)) continue;
        try {
          const st = await fs.stat(canonicalAbs);
          if (!st.isFile() || st.size > TOOL_FILE_READ_MAX_BYTES) continue;
        } catch {
          continue;
        }
        relevantFiles.push({ rel: path.relative(process.cwd(), abs).replace(/\\/g, '/'), abs: canonicalAbs });
      }
      const fileContents = await Promise.all(relevantFiles.map(async (f) => ({
        path: f.rel,
        content: await fs.readFile(f.abs, 'utf-8')
      })));
      res.json({ files: fileContents, analysisType });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // GitHub Status
  app.get('/api/github/status', toAsyncHandler(async (req, res) => {
    try {
      // R2P3-S22-L1: shared status bucket before token resolution —
      // each hit live-verifies against GitHub (twice on the env-token
      // path), so a loop burned the token's rate limit unbounded.
      const statusThrottle = githubStatusThrottleCheck(req);
      if (!statusThrottle.allowed) {
        res.setHeader('Retry-After', String(statusThrottle.retryAfterSeconds));
        return res.status(429).json({ configured: false, error: 'Too many GitHub status checks — please wait a minute and try again.' });
      }
      // D15: a stored token that failed to decrypt used to read as plain
      // "not connected" — surface the failure so the UI can say the token
      // is unreadable and must be reconnected. (The read itself is a
      // cheap local decrypt attempt.)
      //
      // R4-F1: resolve through getGitHubTokenWithError, never with an
      // inline env-var fallback — the GITHUB_TOKEN env token is the
      // LEGACY owner's only (L-R2-10), and the old fallback reported a
      // second pairing with no stored token as connected under the
      // owner's login. The read failure rides in the returned `error`
      // (M1) — the old code read it from the module-level
      // getGitHubTokenReadError() getter, which a concurrent read for
      // another pairing could have set or cleared.
      const resolved = await getGitHubTokenWithError(resolvePairingId(req));
      if (resolved.error) return res.json({ configured: false, error: resolved.error });
      const token = resolved.token?.token;
      if (!token) return res.json({ configured: false });
      const Octokit = await loadOctokit();
      const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
      const userRes = await octokit.rest.users.getAuthenticated();
      // R2-P1-S06-L4: status live-verifies identity but never checked
      // scope for a stored token — a scope-less stored token reported
      // configured until a deploy failed at push time. Only a PROVEN
      // lack of `repo` scope refuses it (a missing header means a
      // fine-grained PAT / installation token, which is accepted).
      if (tokenRepoScope(userRes.headers) === false) {
        return res.json({ configured: false, error: 'The GitHub token does not have the `repo` scope — deploys need it. Reconnect GitHub with a token that has repo scope.' });
      }
      const { data: user } = userRes;
      res.json({
        configured: true,
        user: user.login,
        name: user.name || user.login,
        avatar: user.avatar_url
      });
    } catch (err: unknown) {
      res.json({ configured: false, error: errMsg(err) });
    }
  }));

  // Verify Personal Access Token
  // A20-L7: owner-only, like /api/secrets/test-key and /api/secrets/models
  // — the route is a validity oracle for arbitrary GitHub tokens.
  app.post('/api/github/verify-token', toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Verifying a GitHub token belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const token = strVal(bodyRecord(req).token);
      if (!token) return res.status(400).json({ error: 'Token is required' });
      // R2P2-S22-M4: same oracle class as test-key — shared 10/min
      // bucket, checked after the owner gate so non-owners get 403.
      const verifyThrottle = testKeyThrottleCheck(req);
      if (!verifyThrottle.allowed) {
        res.setHeader('Retry-After', String(verifyThrottle.retryAfterSeconds));
        return res.status(429).json({ error: 'Too many token checks — please wait a minute and try again.' });
      }
      const Octokit = await loadOctokit();
      const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
      const { data: user } = await octokit.rest.users.getAuthenticated();
      res.json({
        valid: true,
        user: user.login,
        name: user.name || user.login,
        avatar: user.avatar_url
      });
    } catch {
      res.status(400).json({ valid: false, error: 'Invalid GitHub Token or insufficient permissions.' });
    }
  }));

  // GitHub Full Sync (Create Repo & Push Code) — LEGACY, DANGEROUS BY DESIGN:
  // it runs `git init + add -A + commit + push --force` in the SERVICE's own
  // directory (pushing the agent's own code, not a built project) and embeds
  // the token in a remote URL. The deploy flow (POST /api/deploy) is the safe
  // replacement — it pushes only the built project via the Git Data API.
  // This endpoint is DISABLED by default; set ALLOW_GITHUB_SYNC=true to
  // re-enable it explicitly (and only if you understand what it does).
  // Pass1 A10-M5: one sync at a time — concurrent syncs raced git
  // init/add/commit/push in the same working tree.
  let githubSyncInFlight = false;
  app.post('/api/github/sync', toAsyncHandler(async (req, res) => {
    if (process.env.ALLOW_GITHUB_SYNC !== 'true') {
      return res.status(403).json({ error: 'GitHub full sync is disabled by default (it force-pushes this service’s own code). Use the Deploy button / POST /api/deploy to push a built project instead. Set ALLOW_GITHUB_SYNC=true to re-enable it.' });
    }
    // A20-H39: owner-only, like the other shell-equivalent routes — the
    // route force-pushes and used to embed the GitHub token in .git/config.
    if (!isOwnerRequest(req)) {
      return res.status(403).json({ error: 'GitHub full sync belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
    }
    if (githubSyncInFlight) {
      return res.status(409).json({ error: 'A GitHub sync is already running — wait for it to finish.' });
    }
    githubSyncInFlight = true;
    try {
      const body = bodyRecord(req);
      const clientToken = strVal(body.token);
      const bodyRepoName = strVal(body.repoName);
      const bodyRepo = strVal(body.repo);
      // Pass3 C10-L6: default PRIVATE; only an explicit false
      // (boolean or string) creates a public repo — Boolean('false')
      // used to mean private and Boolean(undefined) public.
      const isPrivate = !(body.isPrivate === false || body.isPrivate === 'false');
      const bodyCommitMessage = strVal(body.commitMessage);
      const bodyMessage = strVal(body.message);
      // R4-F2: resolve through getGitHubToken — the GITHUB_TOKEN env
      // fallback is legacy-only (L-R2-10). A second pairing with no
      // stored token gets 401 here, never the owner's env token (which
      // this route would then use to force-push the service's own code).
      const resolved = await getGitHubToken(resolvePairingId(req)).catch(() => null);
      const token = clientToken || resolved?.token;
      if (!token) return res.status(401).json({ error: 'GitHub Personal Access Token is required.' });
      const rawRepo = (bodyRepoName || bodyRepo).trim().replace(/^\/+|\/+$/g, '');
      if (!rawRepo) return res.status(400).json({ error: 'Repository name is required.' });
      const commitMessage = (bodyCommitMessage || bodyMessage).trim() || 'Sync project from Nexus AI';

      const Octokit = await loadOctokit();
      const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
      const { data: user } = await octokit.rest.users.getAuthenticated();

      const repoParts = rawRepo.split('/').filter(Boolean);
      if (repoParts.length > 2 || !repoParts.every((p) => /^[A-Za-z0-9_.-]+$/.test(p))) {
        return res.status(400).json({ error: 'Invalid repository name. Use "repo" or "owner/repo".' });
      }
      const targetOwner = repoParts.length === 2 ? repoParts[0] : user.login;
      const targetRepo = repoParts.length === 2 ? repoParts[1] : repoParts[0];

      // Check if repo already exists, if not, create it
      let repoUrl = `https://github.com/${targetOwner}/${targetRepo}`;
      try {
        const { data: repo } = await octokit.rest.repos.get({
          owner: targetOwner,
          repo: targetRepo
        });
        repoUrl = repo.html_url;
      } catch (e: unknown) {
        if (errNum(e, 'status') === 404 && targetOwner.toLowerCase() === user.login.toLowerCase()) {
          const { data: newRepo } = await octokit.rest.repos.createForAuthenticatedUser({
            name: targetRepo,
            private: isPrivate,
            description: "Built and synced with Nexus AI",
            auto_init: false
          });
          repoUrl = newRepo.html_url;
        } else {
          throw e;
        }
      }

      // Configure git locally — argv arrays via execFile. The old code
      // interpolated user.name / user.email / commitMessage / the token
      // remote URL into shell strings (only quotes escaped), so $(...) /
      // backticks in any of them executed as shell.
      await execFilePromise('git', ['config', '--global', '--add', 'safe.directory', process.cwd()], { cwd: process.cwd(), timeout: 60_000, env: gitHardenedEnv() }).catch(() => {}); // Pass3 C10-L6: scoped, not '*'
      try {
        await execFilePromise('git', ['init', '-b', 'main'], { cwd: process.cwd(), timeout: 60_000, env: gitHardenedEnv() });
      } catch {
        await execFilePromise('git', ['checkout', '-B', 'main'], { cwd: process.cwd(), timeout: 60_000, env: gitHardenedEnv() });
      }
      await execFilePromise('git', ['config', 'user.name', user.name || user.login], { cwd: process.cwd(), timeout: 60_000, env: gitHardenedEnv() });
      await execFilePromise('git', ['config', 'user.email', user.email || `${user.login}@users.noreply.github.com`], { cwd: process.cwd(), timeout: 60_000, env: gitHardenedEnv() });

      // Stage files and commit — never projects/ (every pairing's built
      // sites) or public/generated/ (generated assets): a sync used to
      // force-push all of them into the caller's repo (A20-H39).
      await execFilePromise('git', ['add', '-A', '--', ':!projects', ':!public/generated'], { cwd: process.cwd(), timeout: 60_000, env: gitHardenedEnv() });
      // R1 L5: defence in depth — the same staged-secret check
      // git-commit does. .gitignore covers the secret files, but a
      // secret force-added to the index earlier (or a removed
      // .gitignore entry) would otherwise be staged and force-pushed.
      // Unstage + refuse instead of pushing.
      // B10-M5: fail CLOSED on diff error; -z names (no quoting).
      let cached: string;
      try {
        ({ stdout: cached } = await execFilePromise('git', ['diff', '--cached', '--name-only', '-z'], { cwd: process.cwd(), timeout: 60_000, env: gitHardenedEnv() }));
      } catch {
        return res.status(500).json({ error: 'Refusing to sync: the staged-file secret check could not run, so nothing was pushed.' });
      }
      const stagedSecret = cached.split('\0').filter(Boolean)
        .filter((f) => isSecretBasename(path.basename(f)) || isForbiddenToolFile(f));
      if (stagedSecret.length > 0) {
        await execFilePromise('git', ['reset', '-q', '--', ...stagedSecret], { cwd: process.cwd(), timeout: 60_000, env: gitHardenedEnv() }).catch(() => {});
        return res.status(400).json({ error: `Refusing to sync: these files hold key material and were unstaged: ${stagedSecret.join(', ')}` });
      }
      // Pass3 C10-L6: content key-scan of staged files (names were
      // checked; a key inside an innocently-named file was not).
      {
        const keyRe = new RegExp(KEY_MATERIAL_RE.source, 'i');
        const stagedFiles = cached.split('\0').filter(Boolean);
        const offenders: string[] = [];
        for (const f of stagedFiles.slice(0, 2000)) {
          try {
            const abs = path.resolve(process.cwd(), f);
            if (!abs.startsWith(process.cwd() + path.sep)) continue;
            const st = await fs.stat(abs).catch(() => null);
            if (!st || !st.isFile() || st.size > 1024 * 1024) continue;
            const text = await fs.readFile(abs, 'utf-8').catch(() => '');
            if (text && keyRe.test(text)) offenders.push(f);
          } catch { /* unreadable staged file: name check already ran */ }
        }
        if (offenders.length > 0) {
          await execFilePromise('git', ['reset', '-q', '--', ...offenders], { cwd: process.cwd(), timeout: 60_000, env: gitHardenedEnv() }).catch(() => {});
          return res.status(400).json({ error: `Refusing to sync: these staged files contain key material and were unstaged: ${offenders.join(', ')}` });
        }
      }
      // B10-M5: only "nothing to commit" is benign; hook/signing/
      // lock failures must not force-push old HEAD as success.
      try {
        await execFilePromise('git', ['commit', '-m', commitMessage], { cwd: process.cwd(), timeout: 60_000, env: gitHardenedEnv() });
      } catch (commitErr: unknown) {
        const out = `${String((commitErr as { stdout?: unknown })?.stdout ?? '')}\n${String((commitErr as { stderr?: unknown })?.stderr ?? '')}`;
        if (!/nothing to commit/i.test(out)) throw commitErr;
      }

      // Configure remote and push. A20-H39: the token NEVER persists in
      // .git/config (the old code embedded it in the remote URL, readable
      // via file-read). The remote is token-free; the push authenticates
      // through a one-shot credential helper fed from the child-process
      // env — the token travels in memory only, never in a file or argv.
      const remoteUrl = `https://github.com/${targetOwner}/${targetRepo}.git`;
      await execFilePromise('git', ['remote', 'remove', 'origin'], { cwd: process.cwd(), timeout: 60_000, env: gitHardenedEnv() }).catch(() => {});
      await execFilePromise('git', ['remote', 'add', 'origin', remoteUrl], { cwd: process.cwd(), timeout: 60_000, env: gitHardenedEnv() });
      const { stdout, stderr } = await execFilePromise('git', ['-c', 'credential.helper=!f() { echo username=x-access-token; echo password="$GIT_SYNC_TOKEN"; }; f', 'push', '-u', 'origin', 'main', '--force'], { cwd: process.cwd(), timeout: 120_000, env: { ...gitHardenedEnv(), GIT_SYNC_TOKEN: token } });

      void stdout; void stderr;
      res.json({
        success: true,
        repoUrl,
        message: `Successfully synced project to ${repoUrl}!`,
      });
    } catch (error: unknown) {
      // ERR-M2 + Pass1 A10-M5: scrub the RETURNED error too (the old
      // code scrubbed only the log line).
      console.error('GitHub Sync Error:', scrubKeyMaterial(errMsg(error)));
      res.status(500).json({ error: scrubKeyMaterial(errMsg(error, 'Failed to sync to GitHub.')) });
    } finally {
      githubSyncInFlight = false;
    }
  }));

  // Firebase Status (legacy shape, now sourced from the encrypted store —
  // projectId/authDomain only, never the API key)
  // Similar-bugs M4: hasRules/hasSdk describe the CALLER'S session
  // project (projects/<session>/firestore.rules and
  // src/lib/firebase.ts there — the files addFirebaseToProject writes
  // and deployFirebaseHosting deploys), never the repo root. Pass
  // ?sessionId=<id>; without one there is no project to report on, so
  // both are false instead of reporting on the site's own wiring.
  app.get('/api/firebase/status', toAsyncHandler(async (req, res) => {
    try {
      const status = await getFirebaseStatus();
      const statusSessionId = queryStr(req.query.sessionId);
      let hasRules = false;
      let hasSdk = false;
      if (statusSessionId) {
        const statusOwner = getSessionOwner(statusSessionId);
        if (statusOwner === null || !ownerMatches(statusOwner, ownerKeyForPairing(resolvePairingId(req)))) {
          return res.status(403).json({ error: 'This project belongs to another browser.' });
        }
        const projectDir = sessionProjectDir(statusSessionId);
        const rulesPath = path.join(projectDir, 'firestore.rules');
        const libPath = path.join(projectDir, 'src', 'lib', 'firebase.ts');
        // R2P3-S22-M2: existence is judged canonically — a symlinked
        // firestore.rules/firebase.ts pointing outside the session
        // project is an existence oracle for arbitrary files.
        const canonicalProjectDir = canonicalizePath(projectDir);
        const insideProject = (target: string): boolean =>
          isPathInside(canonicalProjectDir, canonicalizePath(target));
        try { if (insideProject(rulesPath)) { await fs.access(rulesPath); hasRules = true; } } catch { /* absent */ }
        try { if (insideProject(libPath)) { await fs.access(libPath); hasSdk = true; } } catch { /* absent */ }
      }
      res.json({
        configured: status.connected,
        config: status.connected && isOwnerRequest(req) ? { projectId: status.projectId, authDomain: status.authDomain, storageBucket: status.storageBucket } : null,
        projectId: isOwnerRequest(req) ? status.projectId || null : null,
        hasRules,
        hasSdk,
        ...(status.error ? { error: status.error } : {}),
      });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  }));

  // Firebase one-click connect — status (project id only, never the key)
  app.get('/api/firebase/connection', toAsyncHandler(async (req, res) => {
    try {
      const status = await getFirebaseStatus();
      // A01-L3: project/config detail is owner-only.
      res.json(isOwnerRequest(req) ? status : { connected: status.connected });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  }));

  // Firebase one-click connect — R2 S01 H-3: the Firebase config is a
  // single shared encrypted store (the owner's project), so connecting a
  // different project or wiping it is owner-only. The same legacy-only
  // gate applies to disconnect / setup / rules-write / deploy-hosting
  // below; add-to-project is instead scoped by session ownership (a
  // pairing may wire Firebase into its OWN project only).
  app.post('/api/firebase/connect', toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) return res.status(403).json({ error: 'Firebase configuration belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      const body = bodyRecord(req);
      let config = null;
      if (body.googleServicesJson) {
        config = parseGoogleServicesJson(typeof body.googleServicesJson === 'string' ? body.googleServicesJson : JSON.stringify(body.googleServicesJson));
      } else if (body.config) {
        config = parseFirebaseWebConfig(body.config);
      } else {
        config = parseFirebaseWebConfig(body);
      }
      if (!config) {
        return res.status(400).json({ error: 'Could not read a Firebase config. Paste the Firebase web config object (apiKey + projectId) or a google-services.json.' });
      }
      const result = await storeFirebaseConfig(config);
      res.json({ success: true, projectId: result.projectId, verified: result.verified, warning: result.warning || null, message: result.verified ? `Firebase connected (project: ${result.projectId}).` : `Firebase saved for project ${result.projectId}, but the live test could not reach Google.` });
    } catch (err: unknown) {
      // R2-P1-S06-L8: a persistence failure (config save) is a 500,
      // not a 400 — the old code returned 400 for everything, so a
      // disk failure looked like a malformed pasted config.
      const message = errMsg(err, 'Failed to connect Firebase.');
      res.status(message.includes('Could not save the Firebase config') ? 500 : 400).json({ error: message });
    }
  }));

  // Firebase disconnect — deletes the stored config (server-side only).
  // R2 S01 H-3: legacy-only (see /api/firebase/connect).
  app.post('/api/firebase/disconnect', toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) return res.status(403).json({ error: 'Firebase configuration belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      await deleteFirebaseConfig();
      res.json({ success: true, message: 'Firebase disconnected — the stored config was deleted.' });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  }));

  // Firebase Setup & Bootstrap (legacy endpoint, kept for the FirebaseModal):
  // now delegates to the encrypted connect flow. With apiKey + projectId it
  // connects; with only a projectId it succeeds only when that project is
  // already connected. It NEVER writes a plaintext firebase-config.json.
  // R2 S01 H-3: legacy-only (see /api/firebase/connect).
  app.post('/api/firebase/setup', toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) return res.status(403).json({ error: 'Firebase configuration belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      const body = bodyRecord(req);
      const apiKey = strVal(body.apiKey);
      const authDomain = strVal(body.authDomain);
      const projectId = strVal(body.projectId);
      const storageBucket = strVal(body.storageBucket);
      const messagingSenderId = strVal(body.messagingSenderId);
      const appId = strVal(body.appId);
      if (apiKey && projectId) {
        const result = await storeFirebaseConfig({ apiKey, authDomain: authDomain || `${projectId}.firebaseapp.com`, projectId, storageBucket: storageBucket || `${projectId}.appspot.com`, messagingSenderId: messagingSenderId || '', appId: appId || '' });
        // R2-P2-S06-L7: mirror the connect route — never claim
        // readiness when the live test did not verify the key.
        return res.json({ success: true, message: result.verified ? 'Firebase successfully connected! Firestore, Auth, and Storage are ready.' : `Firebase saved for project ${result.projectId}, but the live test could not reach Google — the key is unverified.`, projectId: result.projectId, verified: result.verified, warning: result.warning || null });
      }
      if (projectId) {
        const status = await getFirebaseStatus();
        if (status.connected && status.projectId === projectId) {
          return res.json({ success: true, message: `Firebase already connected (project: ${projectId}).`, projectId });
        }
        if (status.error) {
          return res.status(400).json({ error: status.error });
        }
        return res.status(400).json({ error: `Firebase is not connected for project "${projectId}". Click "Connect Firebase" and paste the Firebase web config (or google-services.json) first — the API key is needed to connect.` });
      }
      return res.status(400).json({ error: 'apiKey and projectId are required.' });
    } catch (err: unknown) {
      console.error('Firebase Setup Error:', err);
      // R2-P1-S06-L8: same 500-for-persistence rule as
      // /api/firebase/connect — a config-save failure is server-side,
      // not bad client input.
      const message = errMsg(err, 'Failed to setup Firebase.');
      res.status(message.includes('Could not save the Firebase config') ? 500 : 400).json({ error: message });
    }
  }));

  // Add Firebase to the current built project (one click per project):
  // wires the SDK + Auth + Firestore into projects/<session>/, plus
  // firebase.json + .firebaserc + firestore.rules. BACKEND RULE: only call
  // this when the user asked for backend/Firebase work.
  // R2 S01 H-3: sessionId is required and must belong to the caller —
  // the old code wired Firebase files into ANY session's project (and
  // with no sessionId, into the shared projects/ root).
  app.post('/api/firebase/add-to-project', toAsyncHandler(async (req, res) => {
    try {
      const rawSessionId = bodyRecord(req).sessionId;
      if (typeof rawSessionId !== 'string' || !rawSessionId) {
        return res.status(400).json({ error: 'sessionId is required to add Firebase to a project.' });
      }
      if (!ensureSessionAccess(rawSessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      const result = await addFirebaseToProject(rawSessionId);
      if (!result.success) return res.status(400).json({ error: result.error || 'Failed to add Firebase to the project.' });
      res.json({ success: true, projectId: result.projectId, filesWritten: result.filesWritten, needsInstall: result.needsInstall, message: `Firebase added to the project (${result.projectId}): ${result.filesWritten.join(', ')}.` });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  }));

  // Deploy the current built project to Firebase Hosting (real deploy).
  // Needs FIREBASE_TOKEN (one-time `firebase login:ci`); without it, returns
  // the exact setup steps instead of pretending to deploy.
  // R2 S01 H-3: legacy-only — the deploy target is the owner's Firebase
  // project. A sessionId, when given, must also belong to the caller.
  app.post('/api/firebase/deploy-hosting', toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) return res.status(403).json({ error: 'Firebase configuration belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      const rawSessionId = bodyRecord(req).sessionId;
      if (typeof rawSessionId === 'string' && rawSessionId
        && !ensureSessionAccess(rawSessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      const result = await deployFirebaseHosting(typeof rawSessionId === 'string' ? rawSessionId : undefined);
      if (result.status === 'live') return res.json({ success: true, status: 'live', url: result.url, projectId: result.projectId });
      if (result.status === 'setup-needed') return res.json({ success: false, status: 'setup-needed', projectId: result.projectId, steps: result.steps });
      return res.status(500).json({ success: false, status: 'error', error: result.error });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  }));


  // Get firestore.rules — Similar-bugs M4: reads the CALLER'S session
  // project rules (projects/<session>/firestore.rules, via
  // ?sessionId=<id>), never the repo-root file. Without a sessionId
  // there is no project file to read, so the default template is
  // returned (as before when the file was absent).
  app.get('/api/firebase/rules', toAsyncHandler(async (req, res) => {
    try {
      const rulesSessionId = queryStr(req.query.sessionId);
      if (!rulesSessionId) {
        return res.json({
          rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{userId} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
    match /{document=**} {
      allow read, write: if request.auth != null;
    }
  }
}`
        });
      }
      // Pass3 C01-L1: a GET must not first-use-claim the session.
      if (!hasSessionAccessNoClaim(rulesSessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      // R2P3-S22-M2: canonical confinement + size cap — a symlinked
      // firestore.rules pointing at a key store (or a foreign
      // project) used to return its target whole. Anything escaping
      // the session project, forbidden, or over 256 KB falls through
      // to the default template in the catch below.
      const rulesProjectDir = sessionProjectDir(rulesSessionId);
      const rulesPath = path.join(rulesProjectDir, 'firestore.rules');
      const canonicalRulesPath = canonicalizePath(rulesPath);
      const canonicalRulesRel = path.relative(canonicalizePath(rulesProjectDir), canonicalRulesPath).replace(/\\/g, '/');
      if (!isPathInside(canonicalizePath(rulesProjectDir), canonicalRulesPath)
        || isForbiddenProjectFile(canonicalRulesRel)
        || isForbiddenToolFile(canonicalRulesRel)) {
        throw new Error('firestore.rules escapes the session project');
      }
      const rulesStat = await fs.stat(canonicalRulesPath);
      if (!rulesStat.isFile() || rulesStat.size > 256 * 1024) {
        throw new Error('firestore.rules too large');
      }
      const content = await fs.readFile(canonicalRulesPath, 'utf-8');
      res.json({ rules: content });
    } catch {
      res.json({
        rules: `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{userId} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
    match /{document=**} {
      allow read, write: if request.auth != null;
    }
  }
}`
      });
    }
  }));

  // Save / Deploy firestore.rules — R2 S01 H-3: legacy-only (see
  // /api/firebase/connect). Reading the rules stays open to any pairing
  // for its OWN project (GET above, session-scoped).
  // Similar-bugs M4: writes the CALLER'S session project rules
  // (projects/<session>/firestore.rules — the file the deploy reads),
  // never the repo-root file. sessionId is required.
  app.post('/api/firebase/rules', toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) return res.status(403).json({ error: 'Firebase configuration belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      const rulesBody = bodyRecord(req);
      const rules = rulesBody.rules;
      if (typeof rules !== 'string' || !rules) return res.status(400).json({ error: 'Rules content is required' });
      const rulesSessionId = strVal(rulesBody.sessionId);
      if (!rulesSessionId) return res.status(400).json({ error: 'sessionId is required — Firebase rules belong to a project.' });
      if (!ensureSessionAccess(rulesSessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      const projectDir = sessionProjectDir(rulesSessionId);
      const rulesPath = path.join(projectDir, 'firestore.rules');
      await fs.mkdir(projectDir, { recursive: true });
      await fs.writeFile(rulesPath, rules, 'utf-8');
      res.json({ success: true, message: 'firestore.rules updated and validated!' });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  }));

  // ---- GitHub one-click connect (OAuth App or PAT fallback) ------------
  app.get('/api/github/oauth/config', (req, res) => {
    // L-R2-12: getOAuthCallbackUrl throws when no APP_URL /
    // RENDER_EXTERNAL_URL is set and the Host is remote — surface that
    // as a configuration error instead of crashing the handler.
    try {
      res.json({ configured: isOAuthConfigured(), callbackUrl: getOAuthCallbackUrl(req.headers.origin || '', req.headers.host) });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  });
  app.get('/api/github/oauth/start', toAsyncHandler(async (req, res) => {
    if (!isOAuthConfigured()) return res.status(400).json({ error: 'GitHub OAuth App is not configured (GITHUB_OAUTH_CLIENT_ID / GITHUB_OAUTH_CLIENT_SECRET). Use the PAT fallback instead.' });
    // R4-F5: resolve the callback URL BEFORE minting state — the old
    // order minted (and orphaned) a state, then threw the L-R2-12
    // refusal into the error middleware as bare 500 JSON on a
    // top-level navigation. A refusal now redirects to the UI's
    // ?github=error= path instead.
    let callbackUrl: string;
    try {
      // R-HIGH-1: pass the request Host so the callback URL falls back to
      // RENDER_EXTERNAL_URL, then https://<host> — never Origin alone.
      callbackUrl = getOAuthCallbackUrl(req.headers.origin || '', req.headers.host);
    } catch (err: unknown) {
      res.redirect(oauthRefusalRedirectTarget(err));
      return;
    }
    // R2 S01 M-6: the state is bound to the pairing that started the flow,
    // so the callback stores the token in THAT pairing's slot even when
    // the callback arrives without a pairing cookie (see the callback).
    // C1b: a cookie-less/revoked start is refused here — the store gate
    // would reject the callback anyway (null never selects the legacy
    // slot any more), so fail before sending the user to github.com.
    const pairingId = resolvePairingId(req);
    if (!pairingId || isPairingRevoked(pairingId)) {
      res.redirect(oauthRefusalRedirectTarget(new Error('Pair this browser first, then connect GitHub.')));
      return;
    }
    // Pass2 B28-M4: start brake (10/10min per pairing+IP) and the
    // per-IP live-state cap inside newOAuthState; a refusal redirects
    // instead of 500ing on a top-level navigation.
    // Pass3 C28-L1: peek, mint state, commit only on success — a
    // state-cap refusal used to burn the start brake too.
    const oauthKeys = dualThrottleKeys(10, req);
    if (!oauthStartThrottle.peek(oauthKeys.keys, oauthKeys.maxima, 600_000).allowed) {
      res.redirect(oauthRefusalRedirectTarget(new Error('Too many GitHub connect attempts — please wait a few minutes and try again.')));
      return;
    }
    try {
      const state = await newOAuthState(pairingId, throttleIpKey(req.ip));
      oauthStartThrottle.commit(oauthKeys.keys, 600_000, Date.now());
      res.redirect(buildAuthorizeUrl(callbackUrl, state));
    } catch (err: unknown) {
      res.redirect(oauthRefusalRedirectTarget(err instanceof Error ? err : new Error('Could not start GitHub connect.')));
    }
  }));
  app.get('/api/github/oauth/callback', toAsyncHandler(async (req, res) => {
    const code = queryStr(req.query.code);
    const state = queryStr(req.query.state);
    // R4-F5: same refusal as /oauth/start — the old code computed the
    // origin first and threw, so a user fresh from authorising on
    // github.com landed on raw 500 JSON instead of the ?github=error=
    // redirect the UI parses. Refuse with that redirect instead.
    let origin: string;
    try {
      origin = getOAuthCallbackUrl(req.headers.origin || '', req.headers.host).replace(/\/api\/github\/oauth\/callback$/, '');
    } catch (err: unknown) {
      res.redirect(oauthRefusalRedirectTarget(err));
      return;
    }
    const redirect = (params: string) => { res.redirect(`${origin}/?github=${params}`); };
    if (!code || !state) { redirect('error=invalid_state'); return; }
    // R2 S01 M-6 + Pass1 A10-H1: the state is bound to the pairing
    // that started the flow — the token lands in THAT pairing's slot,
    // never the legacy one. A state with no binding (unknown,
    // expired, or already consumed) is refused outright. C1b: a null
    // binding (flow started cookie-less before the start gate
    // existed) is refused by the store gate below and lands on the
    // error redirect — the legacy slot is never written.
    // Pass1 A10-H1/L5: peek (do not consume yet), then enforce the
    // pairing-cookie binding. The old flow never compared the
    // callback's cookie with the state's bound pairing, so an
    // attacker who started a flow could trick a victim into
    // authorising it and the victim's token landed in the ATTACKER's
    // slot (login CSRF). When a pairing cookie is present it must
    // match the bound pairing; a mismatch burns the state. A
    // cookie-less callback still stores into the bound slot (the
    // state itself is the credential there). The state is consumed
    // only after a successful exchange, so a transient exchange
    // failure no longer burns it.
    const bound = await peekOAuthStateOwner(state);
    if (!bound.ok) { redirect('error=invalid_state'); return; }
    const cookiePairing = resolvePairingId(req);
    // Pass2 B01-M4: the cookie must be PRESENT and equal — a
    // cookie-less callback (attacker-started flow authorised by a
    // victim whose browser blocks the cookie, or a stripped-cookie
    // replay) no longer stores into the bound slot. The Lax pairing
    // cookie rides the top-level GET back from github.com, so the
    // real flow is unaffected; a cookie-blocked flow restarts.
    if (!cookiePairing || !bound.pairingId || cookiePairing !== bound.pairingId) {
      await burnOAuthState(state);
      redirect('error=pairing_mismatch');
      return;
    }
    try {
      const callbackUrl = getOAuthCallbackUrl(req.headers.origin || '', req.headers.host);
      const token = await exchangeCodeForToken(code, callbackUrl);
      // B10-L5: store BEFORE consuming — a store failure must not
      // strand the user with code and state both spent. A consume
      // race loser revokes its exchanged token instead of dropping
      // a live credential on the floor.
      let meta;
      try {
        meta = await storeGitHubToken(token, 'oauth', bound.pairingId);
      } catch (storeErr: unknown) {
        // Pass3 C10-L2: a store failure must not strand a live
        // exchanged token — revoke it before reporting.
        await revokeOAuthToken(token).catch(() => undefined);
        throw storeErr;
      }
      const consumed = await consumeOAuthStateOwner(state);
      if (!consumed.ok) {
        // Pass3 C10-L2: delete the just-stored slot if it holds
        // THIS token (consume race loser), then revoke.
        const current = await getGitHubToken(bound.pairingId).catch(() => null);
        if (current && current.token === token) {
          await deleteStoredGitHubToken(bound.pairingId).catch(() => undefined);
        }
        await revokeOAuthToken(token).catch(() => undefined);
        redirect('error=invalid_state');
        return;
      }
      // R2-P3-S21-M2: a warm runtime holds the previous account's
      // token — retire it so the next turn spawns as this account.
      await closeGitHubMcpRuntimeForPairing(bound.pairingId);
      // R2-P2-S06-L11: surface a local-only save warning instead of
      // a bare "connected" the next redeploy silently undoes.
      if (meta.warning) {
        res.redirect(`${origin}/?github=connected&github_warning=${encodeURIComponent(meta.warning)}`);
        return;
      }
      redirect('connected'); return;
    } catch (err: unknown) {
      redirect('error=' + encodeURIComponent(errMsg(err, 'exchange_failed').slice(0, 120))); return;
    }
  }));
  app.post('/api/github/connect-pat', toAsyncHandler(async (req, res) => {
    try {
      const token = strVal(bodyRecord(req).token).trim();
      if (!token) return res.status(400).json({ error: 'Token is required.' });
      // R2P2-S22-M4: connect-pat live-validates the token and reports
      // whose login it is — the same validity oracle the owner-gated
      // verify-token route guards, but this route must stay open to
      // every pairing (it is their own token slot), so it joins the
      // shared key-test 10/min bucket instead of an owner gate.
      const patThrottle = testKeyThrottleCheck(req);
      if (!patThrottle.allowed) {
        res.setHeader('Retry-After', String(patThrottle.retryAfterSeconds));
        return res.status(429).json({ error: 'Too many token checks — please wait a minute and try again.' });
      }
      const patPairingId = resolvePairingId(req);
      const meta = await storeGitHubToken(token, 'pat', patPairingId);
      await closeGitHubMcpRuntimeForPairing(patPairingId);
      res.json({ success: true, login: meta.login, ...(meta.warning ? { warning: meta.warning } : {}) });
    } catch (err: unknown) {
      // L6: a 400 used to cover everything, including Octokit/network
      // failures — a bad token and a GitHub outage looked identical.
      // A 5xx Octokit status or a network-shaped failure is a server /
      // upstream problem (503); only a rejected token / scope error
      // stays a 400.
      const message = errMsg(err, 'Invalid token.');
      const status = (err as { status?: unknown })?.status;
      const isServerOrNetwork =
        (typeof status === 'number' && status >= 500) ||
        /fetch failed|network|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up/i.test(message);
      res.status(isServerOrNetwork ? 503 : 400).json({ error: message });
    }
  }));
  app.get('/api/github/connection', toAsyncHandler(async (req, res) => {
    try {
      // R2P3-S22-L1: shared status bucket (live-verifies per hit).
      const statusThrottle = githubStatusThrottleCheck(req);
      if (!statusThrottle.allowed) {
        res.setHeader('Retry-After', String(statusThrottle.retryAfterSeconds));
        return res.status(429).json({ error: 'Too many GitHub status checks — please wait a minute and try again.' });
      }
      res.json(await getGitHubConnection(resolvePairingId(req)));
    } catch (err: unknown) { res.status(500).json({ error: errMsg(err) }); }
  }));
  app.post('/api/github/disconnect', toAsyncHandler(async (req, res) => {
    try {
      // R1 M1/M2: the disconnect rules live in disconnectGitHubToken
      // (githubAuth.ts) — a failed OAuth revocation keeps the token and
      // answers an error, and a PAT disconnect carries the message the
      // UI must show (the PAT stays valid at GitHub until deleted
      // there). An env-token disconnect carries its own message (the
      // server's GITHUB_TOKEN stays live until unset). A failed
      // stored-token delete is reported, not claimed.
      // R2-P3-S06-L5: { force: true } is the explicit
      // force-disconnect (delete without revocation confirmation),
      // offered by the UI after a forceAvailable failure.
      const force = bodyRecord(req).force === true;
      const disconnectPairingId = resolvePairingId(req);
      const result = await disconnectGitHubToken(disconnectPairingId, { force });
      if (!result.success) return res.status(500).json({ error: result.error || 'Could not disconnect GitHub.', ...(result.forceAvailable ? { forceAvailable: true } : {}) });
      // R2-P3-S21-M2: disconnect must stop the already-spawned
      // server using the token (a PAT remains valid at GitHub).
      await closeGitHubMcpRuntimeForPairing(disconnectPairingId);
      res.json({ success: true, ...(result.message ? { message: result.message } : {}) });
    } catch (err: unknown) { res.status(500).json({ error: errMsg(err) }); }
  }));

  // ---- Google sign-in (Firebase Auth ID-token flow) --------------
  // User order (2026-12-06 ~00:02): "রেন্ডার থেকে কি সরাও আর গুগল সাইন
  // ইন সিস্টেম করো". Reversed from GIS to Firebase Auth 2026-12-06
  // ~00:44 — no GIS, no nonce, no google-auth-library, no
  // GOOGLE_SIGNIN_CLIENT_ID. No callback route: the browser signs in
  // with Firebase Auth (Google provider) and POSTs the Firebase ID
  // token; the server verifies it with the Admin SDK (googleSignIn.ts)
  // and stores only the verified profile. GET /api/google/config
  // reports server-side readiness (Admin SDK available) — there is no
  // public Client ID to serve anymore. Admins: the connection response
  // carries role 'admin' | 'user' (isAdmin in googleSignIn.ts).
  app.get('/api/google/config', (_req, res) => {
    const configured = isGoogleSignInConfigured();
    res.json({ configured, clientId: null });
  });
  // Pass3 C27-M4: disconnect tombstones. A late alignment POST
  // (x-google-align: 1) carrying a just-disconnected pairing must
  // not resurrect its identity/owner claim; an explicit sign-in
  // (no header) clears the tombstone. Entries expire in 10 min.
  const googleDisconnectTombstones = new Map<string, number>();
  const tombstoneFor = (pairingId: string | null): number | null => {
    if (!pairingId) return null;
    const at = googleDisconnectTombstones.get(pairingId);
    if (at === undefined) return null;
    if (Date.now() - at > 600_000) { googleDisconnectTombstones.delete(pairingId); return null; }
    return at;
  };

  app.post('/api/google/signin', toAsyncHandler(async (req, res) => {
    try {
      // The Firebase ID token rides ONLY as an Authorization Bearer
      // header — never in a JSON body. useGoogleAuth.ts sends no body
      // at all; the old `body.idToken` / `body.credential` reads died
      // with the GIS client (its credential POST is gone), and a token
      // in a request body lands in logs and error reports. A missing
      // header is a 400, same as the old missing-body case.
      const auth = strVal(req.headers.authorization);
      const idToken = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : '';
      if (!idToken) {
        return res.status(400).json({ success: false, error: 'A Firebase ID token is required — sign in with Google and try again.' });
      }
      // Google sign-in mints a pairing id (2026-12-06): pairing minting
      // via POST /api/auth/pair is dead since the lock removal (the
      // server token is never initialised), so a browser without a
      // pairing cookie stored its identity in the legacy (null-pairing)
      // slot — which the test-key gate (and every owner gate)
      // deliberately never reads. That made the Test button 403 for a
      // signed-in admin with no pairing, and left the turn's key
      // loading on the legacy slot alone. Minting here restores the
      // invariant "signed-in user ⇒ has a pairing with a stored
      // identity", with no client change (same-origin fetch sends the
      // HttpOnly cookie). setPairingIdCookie keeps an existing id, so
      // already-paired browsers are unaffected. The identity stored
      // under the new pairing still comes only from the verified token.
      // LOW #5 (2026-12-06): verify the token FIRST — a failed sign-in
      // must leave no fresh pairing id behind. The cookie is minted
      // only after successful verification, and the verified profile is
      // then stored under the minted pairing.
      const profile = await verifyFirebaseIdToken(idToken);
      // R2-P2-S07-M2: hydrate BEFORE resolving the pairing, and never
      // store identity under a revoked id. Sign-in used to reuse a
      // revoked pairing id: the identity revoke deleted was re-stored
      // under the dead id, registerPairing no-opped (revoked), the
      // response said success, and every later /api call 403'd — a
      // lockout loop. A revoked presented id now mints a fresh pairing
      // (forceNew, same as pair/local-session) before adoption/store.
      let registryKnown = await ensurePairingRegistryReady();
      const presentedPairingId = resolvePairingId(req);
      const isAlignmentPost = req.headers['x-google-align'] === '1';
      const tombstoneAtStart = tombstoneFor(presentedPairingId);
      if (isAlignmentPost && tombstoneAtStart !== null) {
        return res.status(409).json({ success: false, error: 'This browser was just signed out — sign in again to continue.' });
      }
      // R2-P3-S06-M1: a hydrate timeout/cooldown means the registry
      // state is unknown — the presented id may be revoked in the
      // cloud record not yet seen. Storing identity and registering
      // against the file-only view would revive that pairing, and
      // the later write-during-hydrate merge would keep the live
      // local record and erase the revocation. Defer the sign-in
      // (retryable) instead. A browser with NO presented id mints a
      // fresh random id below, which cannot be a revoked id, so it
      // may proceed — with the owner claim withheld until the
      // registry is known (claimOwnerIfNone below).
      if (presentedPairingId !== null && !registryKnown) {
        return res.status(503).json({ success: false, error: 'Sign-in is temporarily unavailable while the pairing registry loads — please try again in a moment.' });
      }
      const presentedRevoked = presentedPairingId !== null && isPairingRevoked(presentedPairingId);
      // A01-M9: account switch on the same browser rotates the
      // pairing — the previous account's chats/projects/GitHub slot
      // stay bound to the old pairing, not inherited by account B.
      let accountSwitch = false;
      if (presentedPairingId && !presentedRevoked) {
        try {
          const previous = await getGoogleIdentity(presentedPairingId);
          accountSwitch = Boolean(previous && previous.uid !== profile.uid);
        } catch {
          // Pass2 B01-M1: unreadable previous identity fails CLOSED
          // (treat as a switch, rotate) — chats recover by uid.
          accountSwitch = true;
        }
      }
      // Pass2 B28-M4: a presented id the registry has never seen is
      // kept only with real-pairing proof (identity slot or session
      // ownership, mirroring mintVisitorPairing) — an invented id is
      // replaced by a server-minted one, never registered as-is.
      let forgedPresented = false;
      if (presentedPairingId && !presentedRevoked && !accountSwitch
        && !isPairingRegistered(presentedPairingId)) {
        let realPairing = listSessionOwnerKeys().includes(presentedPairingId);
        if (!realPairing) {
          try { realPairing = (await getGoogleIdentity(presentedPairingId)) !== null; } catch { realPairing = false; }
        }
        forgedPresented = !realPairing;
      }
      const mintingNew = presentedRevoked || accountSwitch || forgedPresented || !presentedPairingId;
      // Pass3 C28-M2: registering an unregistered presented id is
      // a mint too — self-claimed session ownership used to bypass
      // the brakes entirely. Pass3 C28-L1: peek both brakes, commit
      // both only when both allow.
      const registeringNew = mintingNew
        || (presentedPairingId !== null && !isPairingRegistered(presentedPairingId));
      if (registeringNew) {
        const ipKey = `ip:${throttleIpKey(req.ip)}`;
        const uidKeys = dualThrottleKeys(10, req, {
          pairKeyOverride: `uid:${profile.uid}`,
          ipBucketSuffix: ':signin-uid',
        });
        const ipBrake = pairThrottle.peek([ipKey], PAIR_THROTTLE_MAX, PAIR_THROTTLE_WINDOW_MS);
        const uidBrake = signinMintThrottle.peek(uidKeys.keys, uidKeys.maxima, 600_000);
        if (!ipBrake.allowed || !uidBrake.allowed) {
          return res.status(429).json({ success: false, error: 'Too many sign-in attempts from this network — please wait a few minutes and try again.' });
        }
        pairThrottle.commit([ipKey], PAIR_THROTTLE_WINDOW_MS, Date.now());
        signinMintThrottle.commit(uidKeys.keys, 600_000, Date.now());
      }
      // Pass2 B01-M1: on an account switch the owner flag is
      // relinquished on the OLD pairing before rotating — it used to
      // stay orphaned there (whoever later held that cookie had
      // owner powers). A verified admin re-claims on the new pairing
      // after registration below.
      if (accountSwitch && presentedPairingId) {
        try {
          relinquishOwnerPairing(presentedPairingId);
          await flushPairingRegistryToCloud();
        } catch { /* registration below still proceeds */ }
        invalidateLiveGate(presentedPairingId);
        // Pass3 C01-M3: account switch closes the old pairing's
        // live voice/screencast sessions (revoke already did).
        closeVoiceLiveSessionsForOwner(ownerKeyForPairing(presentedPairingId));
        closeLiveScreencastsForOwner(ownerKeyForPairing(presentedPairingId));
      }
      let pairingId = mintingNew ? null : presentedPairingId;
      if (!pairingId) pairingId = setPairingIdCookie(req, res, { forceNew: mintingNew });
      // F9 legacy→pairing migration (2026-12-06): a browser that signed
      // in before the mint holds its identity ONLY in the legacy slot
      // (googleIdentities/legacy or data/google-identity.json). Adopt
      // it into this freshly minted pairing when it is the same user's
      // verified identity (adoptLegacyIdentityForPairing enforces the
      // email + uid match and never overwrites an existing pairing
      // identity; the legacy record is NOT deleted here). Best-effort:
      // the verified store below is authoritative and populates the
      // slot either way, so an adoption failure must never fail
      // sign-in.
      try {
        const adoption = await adoptLegacyIdentityForPairing(pairingId, profile);
        if (adoption.adopted) console.log('[google-signin] Adopted legacy Google identity into the pairing slot at sign-in.');
      } catch (err: unknown) {
        console.error('[google-signin] Legacy identity adoption failed at sign-in (continuing with the fresh verified store):', err);
      }
      if (isPairingRevoked(pairingId)) {
        // Revoked during adoption: remove anything adoption stored
        // and refuse instead of storing a fresh identity.
        await disconnectFirebaseIdentity(pairingId).catch(() => undefined);
        clearPairingIdCookie(res, req);
        return res.status(403).json({ success: false, error: 'This browser pairing was revoked by the owner. Pair again to continue.' });
      }
      // Pass3 C27-M4: a disconnect landing during this handler
      // tombstones the presented pairing — abort before storing
      // (explicit sign-in racing sign-out: sign-out wins).
      if (tombstoneFor(presentedPairingId) !== tombstoneAtStart
        && tombstoneFor(presentedPairingId) !== null) {
        return res.status(409).json({ success: false, error: 'Sign-out completed first — sign in again to continue.' });
      }
      const identity = await storeFirebaseIdentity(pairingId, profile);
      // R2-P3-S06-M1: re-check revocation AFTER the store — a revoke
      // landing during the store await deleted the old identity,
      // and the fresh store above would otherwise leave a live
      // identity under the revoked id for slot-based readers.
      // Compensate exactly like the adoption branch: disconnect the
      // just-stored identity, clear the cookie, refuse.
      if (isPairingRevoked(pairingId)) {
        await disconnectFirebaseIdentity(pairingId).catch(() => undefined);
        clearPairingIdCookie(res, req);
        return res.status(403).json({ success: false, error: 'This browser pairing was revoked by the owner. Pair again to continue.' });
      }
      // Owner-claim guard: registerPairing is first-pair-wins — when
      // no owner is recorded yet, registration claims isOwner. The
      // pairing is always registered (R2-P1-S07-L1: an unregistered
      // browser is invisible, unrevocable, unadoptable), but the
      // owner CLAIM is gated on the verified identity being an
      // admin (claimOwnerIfNone below): a non-admin first sign-in on
      // an ownerless registry is recorded without isOwner, so it can
      // never claim owner powers. Registration failure never fails
      // sign-in (the test-key gate reads the stored identity's admin
      // role, not the registry).
      // F10b (2026-12-06, audit gap 6 — resolved KEEP, verified from
      // code): registerPairing is NOT removed. Never calling it would
      // 403 every owner gate: isOwnerRequest (server/auth.ts:272) is
      // synchronous, and the only identity-based replacement —
      // getGoogleIdentity — is async (Firestore read) with no sync
      // reader on a deployed host (identity is Firestore-only there),
      // so it cannot serve the sync gates (repoSourceWriteDenied,
      // forbidNonLegacyCookieStore) or the sync isOwnerPairing
      // consumers (sessionOwnership/isOwnerKey, browserWorker,
      // voiceLive, deployService, handoff, modelChain, router/keys)
      // and the memoryRoutes gate — files outside this change's scope.
      // Registration is also the registry's only write path: without it
      // no pairing is ever known, so listPairings stays empty and
      // revoke/adopt both 404. This sign-in route is the only live
      // registration path (POST /api/auth/pair can never succeed since
      // the lock removal).
      // S07-H1: hydrate before registration — on a slow boot hydrate
      // the registry reads empty, which would let an admin claim
      // against a stale-empty state (or a non-admin record land
      // without the durable owner beside it). Flush afterwards so
      // the record is durable.
      registryKnown = await ensurePairingRegistryReady();
      // R2-P3-S06-M1: the second hydrate may have settled onto a
      // revocation of this id — never register over it.
      if (isPairingRevoked(pairingId)) {
        await disconnectFirebaseIdentity(pairingId).catch(() => undefined);
        clearPairingIdCookie(res, req);
        return res.status(403).json({ success: false, error: 'This browser pairing was revoked by the owner. Pair again to continue.' });
      }
      try {
        // R2-P1-S07-L1 (merge-reconciled): register unconditionally so
        // every signed-in browser is visible/revocable/adoptable, but
        // only an admin identity may claim isOwner on an ownerless
        // registry — unconditional registration alone would hand
        // owner powers to the first non-admin who signs in before
        // any owner exists (registerPairing claims isOwner exactly
        // then). R2-P3-S06-M1: the claim also waits for a KNOWN
        // registry — on a hydrate timeout the unseen cloud record
        // may already hold an owner.
        registerPairing(pairingId, { claimOwnerIfNone: registryKnown && identity.role === 'admin' });
        // Pass2 B01-M1: verified admin after an account switch (or a
        // fresh mint while the old pairing held the flag) re-claims
        // owner on THIS pairing in the same step.
        if (identity.role === 'admin' && accountSwitch) adoptOwnerPairing(pairingId);
        invalidateLiveGate(pairingId);
        // R2-P2-S06-L1: a non-admin account signing in on the
        // owner's browser must not keep owner powers on the pairing
        // cookie alone — relinquish (a later verified-admin sign-in
        // on this pairing reclaims via the marker).
        if (identity.role !== 'admin') relinquishOwnerPairing(pairingId);
        await flushPairingRegistryToCloud();
      } catch { /* registry write failed — sign-in still succeeds */ }
      // R2-P3-S06-M1: a revoke landing during registration/flush
      // must not leave the just-stored identity live under the
      // revoked id (registerPairing already refused to revive the
      // record; the identity slot needs the same compensation).
      if (isPairingRevoked(pairingId)) {
        await disconnectFirebaseIdentity(pairingId).catch(() => undefined);
        clearPairingIdCookie(res, req);
        return res.status(403).json({ success: false, error: 'This browser pairing was revoked by the owner. Pair again to continue.' });
      }
      if (tombstoneFor(presentedPairingId) !== tombstoneAtStart
        && tombstoneFor(presentedPairingId) !== null) {
        await disconnectFirebaseIdentity(pairingId).catch(() => undefined);
        return res.status(409).json({ success: false, error: 'Sign-out completed first — sign in again to continue.' });
      }
      if (presentedPairingId) googleDisconnectTombstones.delete(presentedPairingId);
      // Pass3 C27-L5c: pairingId is the HttpOnly cookie's value —
      // never echo it to page JS.
      res.json({ success: true, uid: identity.uid, email: identity.email, name: identity.name ?? null, picture: identity.picture ?? null, role: identity.role, ...(identity.warning ? { warning: identity.warning } : {}) });
    } catch (err: unknown) {
      // L6: the outer catch used to return 400 for every error,
      // including the storeFirebaseIdentity persistence failure
      // ("Could not save your Google sign-in") — a server-side
      // Firestore/file failure, not a bad client request. Persistence
      // failures are a 500; token-verification failures stay a 400.
      // R2-P1-S06-M2: a verification timeout (hung Auth backend) is
      // likewise a retryable server-side failure, not a bad token.
      const message = errMsg(err);
      const isPersistenceFailure = message.includes('Could not save your Google sign-in');
      const isVerificationTimeout = message.includes('Firebase ID token verification timed out');
      res.status(isPersistenceFailure || isVerificationTimeout ? 500 : 400).json({ success: false, error: message });
    }
  }));
  app.get('/api/google/connection', toAsyncHandler(async (req, res) => {
    try {
      // F2a: a caller with no pairing id must never read the legacy
      // identity — the legacy slot is not this browser's identity, so a
      // cookie-less probe reports signed out instead of leaking it.
      const pairingId = resolvePairingId(req);
      const slot = pairingId ? await getGoogleConnection(pairingId) : { connected: false as const };
      // R2-P2-S06-M3: the client sends its Firebase ID token — it
      // used to be ignored, so the UI could show account A (slot)
      // while turns acted as account B (token). Verify a presented
      // bearer and report the mismatch; the client then re-signs-in
      // to align the slot. An invalid bearer is ignored (the slot
      // answer stands), never trusted.
      const auth = strVal(req.headers.authorization);
      const bearer = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : '';
      if (bearer) {
        try {
          const profile = await verifyFirebaseIdToken(bearer);
          const slotUid = slot.connected ? slot.uid : null;
          if (profile.uid !== slotUid) {
            return res.json({ ...slot, mismatch: true, tokenUid: profile.uid });
          }
        } catch {
          // Pass3 C27-M2: distinguish "bad bearer" from "no bearer"
          // so the client force-refresh recovery can actually fire.
          return res.json({ ...slot, authRejected: true });
        }
      }
      res.json(slot);
    } catch (err: unknown) { res.status(500).json({ error: errMsg(err) }); }
  }));
  app.post('/api/google/disconnect', toAsyncHandler(async (req, res) => {
    try {
      // F2a: a caller with no pairing id must never delete the legacy
      // identity record — disconnect touches only the caller's own slot.
      const pairingId = resolvePairingId(req);
      if (!pairingId) return res.status(401).json({ error: 'Sign in with Google first — disconnect needs a signed-in account.' });
      const result = await disconnectFirebaseIdentity(pairingId);
      if (!result.success) return res.status(500).json({ error: result.error || 'Could not disconnect Google.' });
      // Pass3 C27-M4/L5d: tombstone this pairing against late
      // alignment POSTs. Sign-out = this browser + slot; the
      // Firebase refresh token is deliberately not revoked
      // server-side (other devices stay signed in).
      googleDisconnectTombstones.set(pairingId, Date.now());
      while (googleDisconnectTombstones.size > 500) {
        const oldest = googleDisconnectTombstones.keys().next().value;
        if (!oldest) break;
        googleDisconnectTombstones.delete(oldest);
      }
      // R2-P2-S06-L1: sign-out also relinquishes owner powers held
      // by this pairing — they used to survive disconnect on the
      // pairing cookie alone. A later verified-admin sign-in on
      // this pairing reclaims them (ownerRelinquished marker).
      await ensurePairingRegistryReady();
      const ownerRelinquished = relinquishOwnerPairing(pairingId);
      if (ownerRelinquished) await flushPairingRegistryToCloud();
      // A01-M9: disconnect rotates to a fresh visitor pairing so
      // the next person on this browser does not inherit the
      // signed-out account's chats/projects/GitHub slot. Signing
      // back in recovers chats by verified uid.
      invalidateLiveGate(pairingId);
      // Pass3 C01-M3: disconnect closes live sessions too.
      closeVoiceLiveSessionsForOwner(ownerKeyForPairing(pairingId));
      closeLiveScreencastsForOwner(ownerKeyForPairing(pairingId));
      const freshPairingId = setPairingIdCookie(req, res, { forceNew: true });
      try {
        registerPairing(freshPairingId, { claimOwnerIfNone: false });
        await flushPairingRegistryToCloud();
      } catch { /* cookie still rotates */ }
      void freshPairingId; // Pass3 C27-L5c: cookie value stays HttpOnly-only
      res.json({ success: true, ownerRelinquished });
    } catch (err: unknown) { res.status(500).json({ error: errMsg(err) }); }
  }));

  // ---- Cloud Sessions & Project Files (Firebase Firestore) ----------------
  // Keyed by verified Firebase Auth uid under nexus_users/{uid}/chatSessions/{sessionId}
  async function resolveVerifiedUidForCloud(req: Request): Promise<string | null> {
    const auth = req.headers.authorization;
    const bearerToken = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : '';
    // A01-M8: a presented Bearer token must verify and is the ONLY
    // identity used — never silently fall back to the pairing slot
    // (cross-account commingling on switched browsers).
    if (bearerToken) {
      try {
        const profile = await verifyFirebaseIdToken(bearerToken);
        return profile?.uid ?? null;
      } catch {
        return null;
      }
    }
    try {
      const uid = await googleSubForRequest(req);
      if (uid) return uid;
    } catch {
      // identity read failure — signed out for cloud purposes
    }
    return null;
  }

  // List all saved cloud sessions for the signed-in user
  app.get('/api/cloud/sessions', toAsyncHandler(async (req, res) => {
    try {
      const uid = await resolveVerifiedUidForCloud(req);
      if (!uid) {
        return res.status(401).json({ error: 'Sign in with Google to access cloud sessions.' });
      }
      const sessions = await listCloudSessions(uid);
      res.json({ sessions });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  }));

  // Get full cloud session and re-assembled project files
  app.get('/api/cloud/sessions/:id', toAsyncHandler(async (req, res) => {
    try {
      const uid = await resolveVerifiedUidForCloud(req);
      if (!uid) {
        return res.status(401).json({ error: 'Sign in with Google to access cloud sessions.' });
      }
      const rawId = req.params.id || '';
      if (!rawId) return res.status(400).json({ error: 'Session ID is required.' });

      const session = await getCloudSession(uid, rawId);
      if (!session) {
        return res.status(404).json({ error: 'Session not found in cloud storage.' });
      }
      res.json({ session });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  }));

  // Save / Sync session and project files to Firestore
  app.put('/api/cloud/sessions/:id', toAsyncHandler(async (req, res) => {
    try {
      const uid = await resolveVerifiedUidForCloud(req);
      if (!uid) {
        return res.status(401).json({ error: 'Sign in with Google to sync sessions.' });
      }
      const rawId = req.params.id || '';
      if (!rawId) return res.status(400).json({ error: 'Session ID is required.' });

      const body = bodyRecord(req);
      const sessionDoc = {
        id: rawId,
        ownerUid: uid,
        title: typeof body.title === 'string' ? body.title : 'Untitled Project',
        createdAt: typeof body.createdAt === 'number' ? body.createdAt : Date.now(),
        updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : Date.now(),
        messages: Array.isArray(body.messages) ? body.messages : [],
        mode: typeof body.mode === 'string' ? body.mode : 'general',
        generatedHtml: typeof body.generatedHtml === 'string' ? body.generatedHtml : undefined,
        previewUrl: typeof body.previewUrl === 'string' ? body.previewUrl : undefined,
        modifiedFiles: Array.isArray(body.modifiedFiles) ? body.modifiedFiles : [],
        actionSteps: Array.isArray(body.actionSteps) ? body.actionSteps : [],
        projectFiles: isRecord(body.projectFiles) ? (body.projectFiles as any) : undefined,
        expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
      };
      if (isSessionTombstoned(rawId)) return res.status(409).json({ success: false, stale: true, deleted: true, id: rawId }); // C20-H2

      const result = await saveCloudSession(uid, sessionDoc);
      // B20-H4: stale snapshot rejected — 409 so the client knows a
      // newer cloud copy exists instead of treating it as saved.
      if (result.stale) return res.status(409).json(result);
      res.json(result);
    } catch (err: unknown) {
      // Pass2 B01-M2: per-uid cloud quota refusal is a 413, not 500.
      const message = errMsg(err);
      res.status(/cloud (session|storage) limit/i.test(message) ? 413 : 500).json({ error: message });
    }
  }));

  // Delete cloud session
  app.delete('/api/cloud/sessions/:id', toAsyncHandler(async (req, res) => {
    try {
      const uid = await resolveVerifiedUidForCloud(req);
      if (!uid) {
        return res.status(401).json({ error: 'Sign in with Google to delete cloud sessions.' });
      }
      const rawId = req.params.id || '';
      if (!rawId) return res.status(400).json({ error: 'Session ID is required.' });

      await markSessionTombstoned(rawId); // C20-H2 server registry tombstone
      const ok = await deleteCloudSession(uid, rawId);
      // B20-L3: failure is a real HTTP failure, not 200 {success:false}.
      if (!ok) return res.status(502).json({ success: false, error: 'Cloud session delete failed.' });
      res.json({ success: true });
    } catch (err: unknown) {
      res.status(500).json({ error: errMsg(err) });
    }
  }));

  // B20-H5: delete ALL server-side copies of a chat (local chat file,
  // per-chat memory local+cloud, durable-memory conversation,
  // projects/<id>/, data/versions/<id>/, turn checkpoint). Ownership
  // checked like the project-files route. Partial failures are
  // reported per part instead of a blanket success.
  app.delete('/api/sessions/:id/server-data', toAsyncHandler(async (req, res) => {
    const rawId = req.params.id || '';
    if (!rawId || rawId.includes('/') || rawId.includes('\\') || rawId.includes('..')) {
      return res.status(400).json({ error: 'Invalid session id.' });
    }
    if (!ownerMatches(getSessionOwner(rawId) ?? 'legacy', ownerKeyForPairing(resolvePairingId(req)))) {
      return res.status(403).json({ error: 'This chat belongs to another browser.' });
    }
    const parts: Record<string, boolean> = {};
    const run = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
      // C20-M5: per-part timeout — a hung Firestore delete must not
      // hang the sidebar action forever.
      try {
        const r = await Promise.race([fn(), new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('delete timeout')), 10_000))]);
        parts[name] = r !== false;
      } catch { parts[name] = false; }
    };
    // C20-H2: tombstone FIRST + cancel any in-flight turn so writers
    // racing the delete are refused instead of resurrecting the chat.
    await run('tombstone', () => markSessionTombstoned(rawId));
    try { cancelTurn(rawId); } catch { /* no live turn */ }
    await run('jobs', () => deleteJobsForSession(rawId));
    await run('chatFile', () => deleteLocalChatFiles(rawId));
    await run('perChatMemory', () => deletePerChatMemory(rawId));
    await run('durableConversation', () => deleteCloudConversation(rawId));
    await run('turnCheckpoint', () => deleteTurnCheckpoint(rawId));
    const stem = projectDirStem(rawId);
    const projectsDir = path.resolve(process.cwd(), 'projects');
    const projectDir = path.resolve(projectsDir, stem);
    await run('project', async () => {
      if (!isPathInside(projectsDir, projectDir)) return false;
      await fs.rm(projectDir, { recursive: true, force: true });
      return true;
    });
    const versionsDir = path.resolve(process.cwd(), 'data', 'versions');
    const sessionVersionsDir = path.resolve(versionsDir, stem);
    await run('versions', async () => {
      if (!isPathInside(versionsDir, sessionVersionsDir)) return false;
      await fs.rm(sessionVersionsDir, { recursive: true, force: true });
      return true;
    });
    // C20-M5: drop the session-owner registry entry last (ownership
    // was already verified above).
    await run('sessionOwner', async () => {
      releaseSessionClaim(rawId, ownerKeyForPairing(resolvePairingId(req)));
      return getSessionOwner(rawId) === null;
    });
    const success = Object.values(parts).every(Boolean);
    return res.status(success ? 200 : 502).json({ success, parts });
  }));

  // R2P2-S22-L2: deploy (real repo-create/push/Render work; the
  // in-flight guard is per-repo only) and backup (full zip stream per
  // hit) each get a small dedicated 5/min bucket.
  const deployThrottle = new SlidingWindowBuckets();
  const backupThrottle = new SlidingWindowBuckets();
  const HEAVY_ROUTE_THROTTLE_MAX = 5;
  const HEAVY_ROUTE_THROTTLE_WINDOW_MS = 60_000;

  // ---- One-click deploy ---------------------------------------------------
  app.get('/api/deploy/status', toAsyncHandler(async (req, res) => {
    // R2P3-S22-L1: shared status bucket — deployStatus live-verifies
    // the GitHub connection per hit.
    const statusThrottle = githubStatusThrottleCheck(req);
    if (!statusThrottle.allowed) {
      res.setHeader('Retry-After', String(statusThrottle.retryAfterSeconds));
      return res.status(429).json({ error: 'Too many GitHub status checks — please wait a minute and try again.' });
    }
    const repo = queryStr(req.query.repo) || undefined;
    res.json(await deployStatus({ repo, pairingId: resolvePairingId(req) }));
  }));
  app.post('/api/deploy', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
      const repo = strVal(body.repo);
      const branch = typeof body.branch === 'string' ? body.branch : undefined;
      const isPrivate = typeof body.isPrivate === 'boolean' ? body.isPrivate : undefined;
      const commitMessage = typeof body.commitMessage === 'string' ? body.commitMessage : undefined;
      if (!repo) return res.status(400).json({ error: 'repo is required (e.g. "my-shop").' });
      // H1 (defense in depth — the main sanitization lives in
      // deployService.ts): a sessionId with path separators or `..`
      // must never reach the deployer.
      if (typeof sessionId === 'string' && (sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..'))) {
        return res.status(400).json({ error: 'Invalid sessionId.' });
      }
      // S18-H6: a pairing deploys only its own session's project.
      if (sessionId && !ensureSessionAccess(sessionId, ownerKeyForPairing(resolvePairingId(req)))) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      // R2P2-S22-L2: throttled after validation/gates (see bucket note).
      if (!dualThrottleCheck(deployThrottle, HEAVY_ROUTE_THROTTLE_MAX, HEAVY_ROUTE_THROTTLE_WINDOW_MS, req).allowed) {
        return res.status(429).json({ error: 'Too many deploys — please wait a minute and try again.' });
      }
      const job = await startDeploy({ sessionId, repo, branch, isPrivate, commitMessage, pairingId: resolvePairingId(req), googleSub: await googleSubForRequest(req).catch(() => null) });
      res.status(202).json({ jobId: job.id, stage: job.stage });
    } catch (err: unknown) { res.status(400).json({ error: errMsg(err) }); }
  }));
  app.get('/api/deploy/:jobId', (req, res) => {
    const job = getDeployJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Deploy job not found.' });
    // S18-H6: a deploy job belongs to the pairing that started it
    // (unstamped jobs belong to the legacy owner). R1 L1: ownerMatches,
    // not strict !== — an adopted owner pairing must reach legacy-owned
    // jobs, like the chats/projects list routes already allow.
    const owner = job.pairingId ?? 'legacy';
    if (!ownerMatches(owner, ownerKeyForPairing(resolvePairingId(req)))) {
      return res.status(403).json({ error: 'This deploy job belongs to another browser.' });
    }
    res.json(job);
  });
  app.post('/api/deploy/:jobId/cancel', (req, res) => {
    const job = getDeployJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'Deploy job not found.' });
    const owner = job.pairingId ?? 'legacy';
    if (!ownerMatches(owner, ownerKeyForPairing(resolvePairingId(req)))) {
      return res.status(403).json({ error: 'This deploy job belongs to another browser.' });
    }
    const ok = cancelDeployJob(req.params.jobId);
    const stage = getDeployJob(req.params.jobId)?.stage;
    res.json({
      success: ok,
      stage,
      ...(ok ? {} : { message: stage === 'triggered'
        ? 'Already triggered on Render — this deploy can no longer be cancelled here; cancel it in the Render dashboard if needed.'
        : 'This deploy can no longer be cancelled.' }),
    });
  });

  // ---- Model chain (live discovery + failover state + all free models) ---
  app.get('/api/models/chain', toAsyncHandler(async (req, res) => {
    const rawTask = queryStr(req.query.task) || 'coding';
    const task: TaskKind = rawTask === 'planning' || rawTask === 'chat' ? rawTask : 'coding';
    // R2P1 L5: the picker marks models of providers the caller holds
    // no key for as unselectable (with a "needs a key" hint) instead of
    // offering them as live choices. A null keyed set (key listing
    // unreadable) degrades to the unfiltered picker.
    const keyedProviders = await keyedProvidersForRequest(req);
    res.json({
      task,
      chain: getChainForTask(task),
      catalog: catalogStatus(),
      models: modelChainStatus(),
      // C03-M5: unreadable key listing fails closed (empty set).
      byTask: getAllModelsByTask({ voiceModels: VOICE_LIVE_MODELS, ttsModels: TTS_MODELS, keyedProviders: keyedProviders ?? new Set<string>() }),
      preferences: isOwnerRequest(req) ? getTaskModelPreferences() : {},
    });
  }));

  app.get('/api/models/preferences', (req, res) => {
    res.json({ preferences: isOwnerRequest(req) ? getTaskModelPreferences() : {} });
  });

  app.post('/api/models/preferences', toAsyncHandler(async (req, res) => {
    if (!isOwnerRequest(req)) {
      return res.status(403).json({
        error: 'Saving model preferences belongs to the owner.',
        code: OWNER_PAIRING_REQUIRED_CODE,
      });
    }
    const body = bodyRecord(req);
    if (isRecord(body.preferences)) {
      // S22-M6: validate the whole batch and persist once — the old
      // per-entry loop persisted each good entry before a later bad one
      // failed, so a 400 response left earlier changes saved.
      const entries: Array<{ task: string; modelId: string | null | undefined }> = [];
      for (const [task, model] of Object.entries(body.preferences)) {
        const modelStr = model === null ? '' : typeof model === 'string' ? model : undefined;
        if (modelStr === undefined) {
          return res.status(400).json({ error: `Invalid model value for task "${task}".` });
        }
        entries.push({ task, modelId: modelStr });
      }
      // R2P1 L5: a preference for a provider the caller holds no key
      // for is rejected with the missing key named, not stored and
      // silently ignored at turn time. A null keyed set (key listing
      // unreadable) leaves the gate off.
      const keyedProviders = await keyedProvidersForRequest(req);
      const saved = await setTaskModelPreferences(entries, { keyedProviders: keyedProviders ?? new Set<string>() });
      if (!saved.ok) return res.status(400).json({ error: saved.reason });
      return res.json({ success: true, preferences: saved.preferences });
    }
    const task = strVal(body.task).trim();
    if (!task) {
      return res.status(400).json({ error: 'task is required (coding | planning | chat | vision).' });
    }
    const rawModel = body.model;
    const model = rawModel === null ? '' : typeof rawModel === 'string' ? rawModel : '';
    // R2P1 L5: same keyed-provider gate as the batch path above.
    const keyedProviders = await keyedProvidersForRequest(req);
    const result = await setTaskModelPreference(task, model, { keyedProviders: keyedProviders ?? new Set<string>() });
    if (!result.ok) {
      return res.status(400).json({ error: result.reason });
    }
    return res.json({ success: true, preferences: result.preferences });
  }));
  // On-demand catalog refresh (failover P1). Public since the server lock
  // was removed 2026-12-05 (owner-only check below still applies). Triggers
  // the same refreshCatalog() as boot + the 24h timer and returns its
  // counts; a failed live fetch never wipes the catalog (see modelChain).
  // R1 L7: owner-only — any paired caller could otherwise force
  // repeated live model-list fetches against Google on the owner's
  // first Gemini key, with no throttle at all.
  // T13 (2026-12-06, fix-29): thread the requester's keys into the
  // refresh — the same (ownerKey, googleSub) shape as GET
  // /api/router/keys below. readProviderKeysFromStores puts the
  // shared env keys first, then the requester's own store keys
  // (owner-scoped, never unfiltered), so an owner whose keys live
  // only in the store/Firestore pool now gets live discovery, while
  // a requester with no keys still fails closed on env keys only.
  let modelsRefreshInFlight: Promise<{ freellmapi: number; openrouter: number; geminiLive: number; total: number; live: boolean }> | null = null;
  app.post('/api/models/refresh', toAsyncHandler(async (req, res) => {
    if (!isOwnerRequest(req)) {
      return res.status(403).json({ error: 'Refreshing the model catalog belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
    }
    // C03-M4: 60 s minimum interval after a completed refresh.
    if (!modelsRefreshInFlight && catalogRefreshAgeMs() < 60_000) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((60_000 - catalogRefreshAgeMs()) / 1000))));
      return res.status(429).json({ success: false, error: 'Model catalog was just refreshed — try again shortly.' });
    }
    try {
      // A28-M8: coalesce concurrent refreshes into one upstream walk.
      if (!modelsRefreshInFlight) {
        modelsRefreshInFlight = (async () => refreshCatalog(ownerKeyForPairing(resolvePairingId(req)), await googleSubForRequest(req)))()
          .finally(() => { modelsRefreshInFlight = null; });
      }
      const counts = await modelsRefreshInFlight;
      res.json({ success: true, ...counts, catalog: catalogStatus() });
    } catch (err: unknown) {
      res.status(500).json({ success: false, error: errMsg(err, 'Catalog refresh failed.') });
    }
  }));

  // ---- Router dashboard: provider keys, status, usage ----------------------
  // Keys tab: list (no values ever), add, remove. Env keys are read-only here.
  // R2 S01 M-2: the listing is filtered by pairing (routerKeyStatus takes
  // the caller's owner key) — a pairing sees only its own keys + the
  // server-wide env keys, the same rule as GET /api/secrets. Usage is
  // NOT filtered here: routerUsageSummary aggregates by model with no
  // owner field on the records (see server/router/index.ts) — scoping it
  // needs a usage-schema change, out of this cluster. The per-pairing
  // agent-usage endpoint (/api/agent-usage, ownerMatches-filtered since
  // R2 — R1 filtered it by strict equality, which hid legacy history
  // from a re-paired owner pairing) is the scoped usage view.
  app.get('/api/router/keys', toAsyncHandler(async (req, res) => { res.json({ keys: await routerKeyStatus(ownerKeyForPairing(resolvePairingId(req)), await googleSubForRequest(req)) }); }));
  app.post('/api/router/keys', toAsyncHandler(async (req, res) => {
    const body = bodyRecord(req);
    const ownerKey = ownerKeyForPairing(resolvePairingId(req));
    const googleSub = await googleSubForRequest(req);

    // Batch bulk upload: { keys: [{ provider?, key, projectId?, group? }], group? }
    if (Array.isArray(body.keys)) {
      // R2P1-S22-L3: refuse an oversized paste BEFORE the throttle —
      // the old order burned 10/min budget on a paste that verified
      // nothing, so splitting a real 200–300-key list into batches
      // could 429 the legitimate saves that followed.
      if (body.keys.length > MAX_KEY_VERIFY_BATCH) {
        return res.status(400).json({ error: `At most ${String(MAX_KEY_VERIFY_BATCH)} keys per batch — split a larger paste into smaller batches.` });
      }
      // B13-M1/M10: pre-validate every row (format vs provider,
      // duplicate-in-pool) BEFORE any live verify, so a re-paste or
      // a mismatched provider/key pair burns no provider request
      // and never sends a credential to the wrong provider. Only
      // rows that will actually verify consume throttle budget.
      let clientGone = false;
      res.on('close', () => { clientGone = true; });
      const topGroup = normalizeKeyGroup(body.group);
      if (!topGroup.ok) return res.status(400).json({ error: topGroup.reason });
      const detectBatchProvider = (val: string): RouterProvider | null => {
        if (val.startsWith('AIza') || val.startsWith('AQ.')) return 'gemini';
        if (val.startsWith('gsk_')) return 'groq';
        if (val.startsWith('sk-or-v1-')) return 'openrouter';
        return null;
      };
      const added: Array<{ index: number; id: string; provider: RouterProvider; hint: string; group?: string }> = [];
      const rejected: Array<{ index: number; provider: string; hint: string; status: 'exists' | 'failed' | 'unrecognized'; reason: string }> = [];
      const verifiedRows: Array<{ index: number; provider: RouterProvider; rawKey: string; hint: string; projectId?: string; group?: string }> = [];
      const batchSeen = new Set<string>();
      const candidates: Array<{ index: number; provider: RouterProvider; rawKey: string; hint: string; projectId?: string; group?: string }> = [];
      for (let i = 0; i < body.keys.length; i++) {
        const raw = body.keys[i];
        const row = isRecord(raw) ? raw : {};
        const rawKey = strVal(row.key).trim();
        if (!rawKey) continue;
        const hint = rawKey.length <= 8 ? '…' : `${rawKey.slice(0, 4)}…`;
        const explicitProv = strVal(row.provider);
        const detected = detectBatchProvider(rawKey);
        if (!detected || (explicitProv && explicitProv !== detected)) {
          rejected.push({ index: i, provider: explicitProv || 'unknown', hint, status: 'unrecognized', reason: detected ? `Key format looks like ${detected}, not ${explicitProv} — it was not sent to the wrong provider.` : 'Unrecognized key format — expected Gemini (AIza…/AQ.…), Groq (gsk_…), or OpenRouter (sk-or-v1-…).' });
          continue;
        }
        const provider = detected;
        if (batchSeen.has(rawKey)) {
          rejected.push({ index: i, provider, hint, status: 'exists', reason: 'Duplicate key in paste.' });
          continue;
        }
        batchSeen.add(rawKey);
        const label = normalizeProjectId(row.projectId);
        if (!label.ok) {
          rejected.push({ index: i, provider, hint, status: 'failed', reason: label.reason });
          continue;
        }
        const rowGroup = row.group !== undefined ? normalizeKeyGroup(row.group) : topGroup;
        if (!rowGroup.ok) {
          rejected.push({ index: i, provider, hint, status: 'failed', reason: rowGroup.reason });
          continue;
        }
        try {
          if (await isRouterKeyDuplicate(provider, rawKey, ownerKey, googleSub)) {
            rejected.push({ index: i, provider, hint, status: 'exists', reason: 'This key is already in the pool.' });
            continue;
          }
        } catch {
          rejected.push({ index: i, provider, hint, status: 'failed', reason: 'Could not read your key pool — please try again.' });
          continue;
        }
        candidates.push({ index: i, provider, rawKey, hint, ...(label.projectId ? { projectId: label.projectId } : {}), ...(rowGroup.group ? { group: rowGroup.group } : {}) });
      }
      if (candidates.length > 0) {
        // Union B13-M1/M10 + B02-M6: throttle/loop-cap charged per
        // key actually verified, verify each, then ONE bulk add per
        // provider (signed-in = one pool transaction).
        const batchThrottle = batchVerifyThrottleCheck(req, candidates.length);
        if (!batchThrottle.allowed) {
          res.setHeader('Retry-After', String(batchThrottle.retryAfterSeconds));
          return res.status(429).json({ error: 'Too many key batches — please wait a minute and try again.' });
        }
        const releaseVerifyLoop = acquireVerifyLoop(req);
        if (!releaseVerifyLoop) return res.status(429).json({ error: 'Too many key saves are already running — please wait and try again.' });
        try {
          for (const cand of candidates) {
            if (clientGone) return;
            if (!(await verifyRouterKey(cand.provider, cand.rawKey, testApiKey, googleSub))) {
              rejected.push({ index: cand.index, provider: cand.provider, hint: cand.hint, status: 'failed', reason: UNVERIFIED_KEY_MESSAGE });
              continue;
            }
            verifiedRows.push(cand);
          }
          for (const provider of ['gemini', 'groq', 'openrouter'] as RouterProvider[]) {
            const rows = verifiedRows.filter((r) => r.provider === provider);
            if (!rows.length) continue;
            let results;
            try {
              results = await addRouterKeysBulk(provider, rows.map((r) => ({ value: r.rawKey, projectId: r.projectId, group: r.group })), ownerKey, googleSub);
            } catch {
              for (const row of rows) rejected.push({ index: row.index, provider, hint: row.hint, status: 'failed', reason: 'Could not read your key pool — please try again.' });
              continue;
            }
            for (const result of results) {
              const row = rows[result.index];
              if (result.id) {
                added.push({ index: row.index, id: result.id, provider, hint: row.hint, ...(row.group ? { group: row.group } : {}) });
              } else {
                const msg = result.reason ?? 'rejected';
                rejected.push({ index: row.index, provider, hint: row.hint, status: msg.includes('already in the pool') ? 'exists' : 'failed', reason: msg });
              }
            }
          }
        } finally {
          releaseVerifyLoop();
        }
      }
      added.sort((a, b) => a.index - b.index);
      rejected.sort((a, b) => a.index - b.index);
      // R2P2 S04 L6: a newly added provider's models must appear
      // without waiting for boot / 24 h / manual refresh (debounced).
      if (added.length) scheduleCatalogRefreshAfterKeyAdd(ownerKey, googleSub);
      return res.json({ success: true, added, rejected });
    }

    const provider = strVal(body.provider);
    const key = strVal(body.key);
    if (provider !== 'gemini' && provider !== 'groq' && provider !== 'openrouter') {
      return res.status(400).json({ error: 'provider must be gemini, groq or openrouter.' });
    }
    if (!key) return res.status(400).json({ error: 'key is required.' });
    // A20 (M92): an optional Gemini project label — keys added in the
    // Keys tab can now carry a project label, so same-project keys share
    // one 500/day project budget instead of each being its own unit.
    const label = normalizeProjectId(body.projectId);
    if (!label.ok) return res.status(400).json({ error: label.reason });
    const grp = normalizeKeyGroup(body.group);
    if (!grp.ok) return res.status(400).json({ error: grp.reason });
    try {
      // Phase 4A: verify-on-save — a key that fails verification is
      // rejected with a plain-words error and never enters the pool.
      const clean = key.trim();
      // B13-M1: format must match the provider (never send a
      // credential to the wrong provider) and a duplicate is
      // refused before any live verify burns quota/budget.
      const detectedSingle = clean.startsWith('AIza') || clean.startsWith('AQ.') ? 'gemini'
        : clean.startsWith('gsk_') ? 'groq'
        : clean.startsWith('sk-or-v1-') ? 'openrouter' : null;
      if (!detectedSingle || detectedSingle !== provider) {
        return res.status(400).json({ error: detectedSingle ? `Key format looks like ${detectedSingle}, not ${provider} — it was not sent to the wrong provider.` : 'Unrecognized key format — expected Gemini (AIza…/AQ.…), Groq (gsk_…), or OpenRouter (sk-or-v1-…).' });
      }
      try {
        if (await isRouterKeyDuplicate(provider, clean, ownerKey, googleSub)) {
          return res.status(400).json({ error: 'This key is already in the pool.' });
        }
      } catch {
        return res.status(503).json({ error: 'Could not read your key pool — please try again.' });
      }
      // R2P1-S22-M1: the single-key path shares the key-test budget
      // (10/min per pairing/IP, same bucket as the batch and
      // secrets-save paths) — each save is one sequential live
      // provider call, so an unthrottled one-key loop burned quota
      // exactly like the bulk path the S22-H2 fix capped, and doubled
      // as a key-validity oracle. Checked after the 400 validations
      // above, so a malformed save never consumes budget.
      const singleThrottle = testKeyThrottleCheck(req);
      if (!singleThrottle.allowed) {
        res.setHeader('Retry-After', String(singleThrottle.retryAfterSeconds));
        return res.status(429).json({ error: 'Too many key saves — please wait a minute and try again.' });
      }
      // B13-M10: single adds also draw from the shared 120/min
      // batch verify budget, so single+batch combined cannot exceed
      // it; and the verify loop is concurrency-capped like secrets.
      const sharedThrottle = batchVerifyThrottleCheck(req, 1);
      if (!sharedThrottle.allowed) {
        res.setHeader('Retry-After', String(sharedThrottle.retryAfterSeconds));
        return res.status(429).json({ error: 'Too many key saves — please wait a minute and try again.' });
      }
      const releaseSingleVerify = acquireVerifyLoop(req);
      if (!releaseSingleVerify) return res.status(429).json({ error: 'Too many key saves are already running — please wait and try again.' });
      let id: string;
      try {
        if (!(await verifyRouterKey(provider, clean, testApiKey, googleSub))) {
          return res.status(400).json({ error: UNVERIFIED_KEY_MESSAGE });
        }
        ({ id } = await addRouterKey(provider, clean, label.projectId, ownerKey, grp.group, googleSub));
      } finally {
        releaseSingleVerify();
      }
      // R2P2 S04 L6: seed/refresh the catalog for the new provider.
      scheduleCatalogRefreshAfterKeyAdd(ownerKey, googleSub);
      res.json({ success: true, id });
    } catch (err: unknown) { res.status(400).json({ error: errMsg(err) }); }
  }));
  app.delete('/api/router/keys/:id', toAsyncHandler(async (req, res) => {
    // S18-H7: only the pairing that added the key (or the legacy owner)
    // may delete it — tri-state so a foreign key is a 403, not a
    // silent no-op or a misleading "not found".
    const result = await removeRouterKey(req.params.id, ownerKeyForPairing(resolvePairingId(req)), await googleSubForRequest(req));
    if (result === 'not-found') return res.status(400).json({ error: 'Key not found or it is an env key (unset the env var to remove it).' });
    if (result === 'forbidden') return res.status(403).json({ error: 'This key was added by another browser.' });
    invalidateLiveGate(); // Pass3 C01-M4: key deletion must drop cached allow verdicts
    res.json({ success: true });
  }));
  // R2 S01 M-2: the key list inside the status payload is filtered by
  // pairing (usage stays global — see the /api/router/keys note).
  app.get('/api/router/status', toAsyncHandler(async (req, res) => { res.json(await routerStatus(ownerKeyForPairing(resolvePairingId(req)), await googleSubForRequest(req))); }));
  app.get('/api/router/usage', toAsyncHandler(async (req, res) => { res.json(await routerUsageSummary(isOwnerRequest(req))); }));

  // ---- Per-agent usage (Feature 1): tokens per agent + per-turn history --
  // Persisted per-turn ledger (data/agent-usage.json). Public since the
  // server lock was removed 2026-12-05.
  // Cost is always $0.00 — free tiers only (Gemini + Groq + OpenRouter).
  app.get('/api/agent-usage', toAsyncHandler(async (req, res) => { res.json(await agentUsageSummary(ownerKeyForPairing(resolvePairingId(req)), await googleSubForRequest(req))); }));

  // ---- Memory / chats / projects / backup / lessons ------------------------
  // S18-H3: memory is per-pairing — read/write only the caller's file.
  app.get('/api/memory', toAsyncHandler(async (req, res) => { res.json({ memory: await readUserMemory(ownerKeyForPairing(resolvePairingId(req))) }); }));
  app.post('/api/memory', toAsyncHandler(async (req, res) => {
    const body = bodyRecord(req);
    const append = body.append;
    const content = body.content;
    const owner = ownerKeyForPairing(resolvePairingId(req));
    // R4 F-02: the memory payload is capped — a whole-file set over the
    // 512 KB budget is rejected (413) instead of being written and then
    // trimmed, and a single append over 64 KB is rejected too (the
    // per-line cap in appendUserMemory is 8 KB; anything larger is a
    // paste, not a fact).
    if (typeof content === 'string' && Buffer.byteLength(content, 'utf-8') > USER_MEMORY_MAX_BYTES) {
      return res.status(413).json({ error: `Memory content exceeds the ${String(USER_MEMORY_MAX_BYTES / 1024)} KB limit.` });
    }
    if (typeof append === 'string' && Buffer.byteLength(append, 'utf-8') > 64 * 1024) {
      return res.status(413).json({ error: 'Memory append exceeds the 64 KB limit.' });
    }
    if (typeof content === 'string') { await setUserMemory(content, owner); return res.json({ success: true }); }
    if (typeof append === 'string') { await appendUserMemory(append, owner); return res.json({ success: true }); }
    return res.status(400).json({ error: 'Provide {append} or {content}.' });
  }));

  // ---- Chat agent (site phase): persona + durable memory + handoff ------
  // Persona (same identity as the app), durable-memory status/sync, and
  // cross-surface handoff. All public since the server lock was removed
  // 2026-12-05 (per-pairing ownership checks still apply).
  registerPersonaRoutes(app);
  registerMemoryRoutes(app);
  registerPerChatMemoryRoutes(app);
  registerHandoffRoutes(app);
  registerFcmPushRoutes(app);
  registerMcpConfigRoutes(app);
  registerMcpBridgeRoutes(app);
  registerAppVerifyRoutes(app);

  app.get('/api/chats', toAsyncHandler(async (req, res) => { res.json({ chats: await listChats(ownerKeyForPairing(resolvePairingId(req))) }); }));
  app.get('/api/chats/:id', toAsyncHandler(async (req, res) => {
    // S18-H1: a pairing may only open its own chats. Uid recovery
    // (2026-12-14): the signed-in owner on a changed pairing adopts
    // his own chat back instead of a permanent 403.
    const access = await ensureChatSessionAccess(req, res, req.params.id, resolvePairingId(req), undefined, { claim: false });
    if (!access.ok) {
      refuseForeignChat(res);
      return;
    }
    const chat = await loadChat(req.params.id);
    if (!chat) return res.status(404).json({ error: 'Chat not found.' });
    res.json(chat);
  }));
  app.get('/api/projects', toAsyncHandler(async (req, res) => { res.json({ projects: await listProjects(ownerKeyForPairing(resolvePairingId(req))) }); }));
  // Clone / remix a project: copies projects/<id>/ + the stored chat to a
  // new session id (Step 14). The client then duplicates the IndexedDB
  // session copy under the returned id.
  app.post('/api/projects/:id/clone', toAsyncHandler(async (req, res) => {
    try {
      // S18-H5: a pairing may only clone its own projects. R1 L1:
      // ownerMatches, not strict !== — an adopted owner pairing must
      // clone legacy-owned (pre-Feature-B) projects, like the list
      // routes already allow.
      const owner = ownerKeyForPairing(resolvePairingId(req));
      if (!req.params.id || req.params.id === '.' || req.params.id === '..') {
        return res.status(400).json({ error: 'Invalid project id.' });
      }
      if (!ownerMatches(getSessionOwner(req.params.id) ?? 'legacy', owner)) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      // Pass2 B22-H3: measure the source (bounded walk) and RESERVE
      // those bytes before copying — clone used to charge 0.
      const sourceBytes = await directorySizeBytes(
        path.join(process.cwd(), 'projects', projectDirStem(req.params.id)),
        MAX_SESSION_PROJECT_BYTES,
      );
      // Pass3 C22-M3: versions tree bytes reserved too (second
      // unreserved 256 MB budget before).
      const versionsBytes = await directorySizeBytes(
        path.join(process.cwd(), 'data', 'versions', projectDirStem(req.params.id)),
        MAX_SESSION_PROJECT_BYTES,
      );
      const cloneReservation = await reserveProjectBytes(
        req, null, sourceBytes + versionsBytes, { claimingNew: true },
      );
      if (!cloneReservation.ok) return res.status(413).json({ error: cloneReservation.refusal });
      try {
        const cloned = await cloneProject(req.params.id, owner);
        if (!cloned) {
          cloneReservation.release(false);
          return res.status(404).json({ error: 'Project not found.' });
        }
        cloneReservation.release(true);
        res.json({ success: true, ...cloned });
      } catch (e: unknown) {
        cloneReservation.release(false);
        const message = errMsg(e, 'Clone failed.');
        res.status(/too large|budget/i.test(message) ? 413 : 500).json({ error: message });
      }
    } catch (e: unknown) {
      res.status(500).json({ error: errMsg(e, 'Clone failed.') });
    }
  }));
  // ---- S1: Version checkpoints + restore (AI Studio-style Versions) ----
  // Snapshots live in data/versions/<sessionId>/<versionId>/ (see
  // server/agent/versions.ts). List is newest-first; restore copies the
  // snapshot back over projects/<id>/ (pre-restore state auto-saved).
  // These sit under /api like the other /api/projects routes — public
  // since the server lock was removed 2026-12-05.
  // A22-H3: mint a signed expiring share link for the caller's own
  // project (7 days). The token redeems via ?share= on /projects.
  const shareMintThrottle = new SlidingWindowBuckets(2000);
  app.post('/api/projects/:id/share-token', toAsyncHandler(async (req, res) => {
    const owner = ownerKeyForPairing(resolvePairingId(req));
    // Pass3 C22-L6: dedicated mint throttle.
    if (!dualThrottleCheck(shareMintThrottle, 30, 60_000, req).allowed) {
      return res.status(429).json({ error: 'Too many share links — please wait a minute and try again.' });
    }
    // Pass2 B22-M2 + Pass3 C22-M6: recorded owner matching the
    // caller, OR a legacy stored-data project (no record, dir
    // exists) for the owner pool — legacy projects could never
    // mint/revoke before. A token for a nonexistent id still 404s.
    const segment = projectDirStem(req.params.id);
    const projectDir = path.join(process.cwd(), 'projects', segment);
    const dirExists = await fs.stat(projectDir).then((st) => st.isDirectory()).catch(() => false);
    if (!dirExists) return res.status(404).json({ error: 'Project not found.' });
    const recordedOwner = getSessionOwner(req.params.id) ?? 'legacy';
    if (!ownerMatches(recordedOwner, owner)) {
      return res.status(403).json({ error: 'This project belongs to another browser.' });
    }
    const token = mintShareToken(
      shareTokenSecret(), segment, 7 * 24 * 60 * 60 * 1000, Date.now(), recordedOwner, shareEpochFor(segment),
    );
    res.json({ success: true, sharePath: `/projects/${segment}/index.html?share=${token}`, expiresInDays: 7 });
  }));
  // Pass2 B01-L7/B22-M2: revoke every outstanding share link for the
  // project (epoch bump — old tokens fail verification at once).
  app.post('/api/projects/:id/share-token/revoke', toAsyncHandler(async (req, res) => {
    const owner = ownerKeyForPairing(resolvePairingId(req));
    if (!dualThrottleCheck(shareMintThrottle, 30, 60_000, req).allowed) {
      return res.status(429).json({ error: 'Too many share operations — please wait a minute and try again.' });
    }
    // Pass3 C22-M6: legacy stored-data projects can revoke too.
    const recordedOwner = getSessionOwner(req.params.id) ?? 'legacy';
    if (!ownerMatches(recordedOwner, owner)) {
      return res.status(403).json({ error: 'This project belongs to another browser.' });
    }
    const segment = projectDirStem(req.params.id);
    const epoch = bumpShareEpoch(segment);
    res.json({ success: true, revoked: true, epoch });
  }));
  app.get('/api/projects/:id/versions', toAsyncHandler(async (req, res) => {
    try {
      // S18-H5: versions are that project's history — only its owner
      // may list them. R1 L1: ownerMatches (see clone above).
      const owner = ownerKeyForPairing(resolvePairingId(req));
      if (!ownerMatches(getSessionOwner(req.params.id) ?? 'legacy', owner)) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      res.json({ versions: await listVersions(req.params.id) });
    } catch (e: unknown) {
      res.status(500).json({ error: errMsg(e, 'Could not list versions.') });
    }
  }));
  app.post('/api/projects/:id/versions/:v/restore', toAsyncHandler(async (req, res) => {
    try {
      // S18-H5: restoring overwrites the project — owner only.
      // R1 L1: ownerMatches (see clone above).
      const owner = ownerKeyForPairing(resolvePairingId(req));
      if (!ownerMatches(getSessionOwner(req.params.id) ?? 'legacy', owner)) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      // Pass3 C22-H1: safety snapshot + staged copy duplicate the
      // live tree — reserve transient bytes before restoring.
      const stem = projectDirStem(req.params.id);
      const liveBytes = await directorySizeBytes(
        path.join(process.cwd(), 'projects', stem), MAX_SESSION_PROJECT_BYTES,
      );
      const versionBytes = await directorySizeBytes(
        path.join(process.cwd(), 'data', 'versions', stem, req.params.v),
        MAX_SESSION_PROJECT_BYTES,
      );
      const restoreReservation = await reserveProjectBytes(req, stem, 0, {
        transientBytes: Math.min(liveBytes, MAX_SESSION_PROJECT_BYTES) + versionBytes,
        netBytes: 0,
      });
      if (!restoreReservation.ok) return res.status(413).json({ error: restoreReservation.refusal });
      let restored;
      try {
        restored = await restoreVersion(req.params.id, req.params.v);
      } finally {
        restoreReservation.release(Boolean(restored));
      }
      if (!restored) return res.status(404).json({ error: 'Version not found.' });
      res.json({ success: true, version: restored, previewUrl: `/projects/${projectDirStem(req.params.id)}/index.html` });
    } catch (e: unknown) {
      res.status(400).json({ error: errMsg(e, 'Restore failed.') });
    }
  }));
  app.get('/api/backup', toAsyncHandler(async (req, res) => {
    // R2P2-S22-L2: 5/min — each hit streams a full zip (see bucket note).
    if (!dualThrottleCheck(backupThrottle, HEAVY_ROUTE_THROTTLE_MAX, HEAVY_ROUTE_THROTTLE_WINDOW_MS, req).allowed) {
      return res.status(429).json({ error: 'Too many backups — please wait a minute and try again.' });
    }
    // S18-H5: a backup contains only the caller's own chats/projects —
    // and no key material at all (streamBackup drops it).
    // R3 MEMORY M1: streamed — the old code buffered the whole archive
    // (~2× its bytes in RAM, no total cap) before sending it.
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="website-builder-backup.zip"');
    try {
      await streamBackup(res, ownerKeyForPairing(resolvePairingId(req)));
      res.end();
    } catch (error: unknown) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.status(500).json({ error: errMsg(error) });
    }
  }));
  app.get('/api/lessons', toAsyncHandler(async (req, res) => { res.json({ lessons: await readLessons(ownerKeyForPairing(resolvePairingId(req))) }); }));

  // ---- Background jobs ------------------------------------------------------
  // S18-H9: jobs are stamped with the creating pairing — a pairing can
  // only create jobs in its own sessions, and can only see/cancel its
  // own jobs. Cancelling another pairing's job would kill their work.
  // R2P1-S22-L1: light per-pairing throttle on job creation (10/min
  // per pairing/IP, same shape as the exec throttle) — a looping agent
  // queue_job path or a flooding Jobs panel must not fill the 50-job
  // queue for every other pairing. Checked after the session-access
  // gate below, so a foreign-session probe never consumes budget.
  const jobCreateThrottle = new SlidingWindowBuckets();
  const JOB_CREATE_THROTTLE_MAX = 10;
  const JOB_CREATE_THROTTLE_WINDOW_MS = 60_000;
  // B09-L2: project jobs to UI fields — pairingId/googleSub are
  // internal identity fields and never ride API responses.
  function publicJob(job: Job): Omit<Job, 'pairingId' | 'googleSub'> {
    const { pairingId: _pairingId, googleSub: _googleSub, ...rest } = job;
    return rest;
  }
  function jobCreateAllowed(req: Request): boolean {
    // R2P2-S22-L3: pairing AND ip buckets (see dualThrottleCheck).
    return dualThrottleCheck(jobCreateThrottle, JOB_CREATE_THROTTLE_MAX, JOB_CREATE_THROTTLE_WINDOW_MS, req).allowed;
  }
  app.post('/api/jobs', toAsyncHandler(async (req, res) => {
    const body = bodyRecord(req);
    const prompt = strVal(body.prompt);
    // R1 L8: the default session id is unguessable (newSessionId,
    // 128-bit random) like the chat path — not session_<Date.now()>,
    // which a second pairing could spray and first-claim.
    const sessionId = strVal(body.sessionId) || newSessionId();
    if (!prompt) return res.status(400).json({ error: 'prompt is required.' });
    // Free tier: no background jobs (R04 §5) — a queued job would
    // run outside admission/concurrency caps. Owner/own-key and
    // token-unset deployments unchanged.
    if (await freeTierOnlyCaller(req)) {
      return res.status(403).json({ success: false, error: FREE_TIER_JOBS_MESSAGE_BN, code: 'FREE_TIER_DISABLED', messageBn: FREE_TIER_JOBS_MESSAGE_BN });
    }
    const owner = ownerKeyForPairing(resolvePairingId(req));
    if (!ensureSessionAccess(sessionId, owner)) {
      return res.status(403).json({ error: 'এই চ্যাটটি অন্য ব্রাউজার বা অন্য Google অ্যাকাউন্টের — সেই অ্যাকাউন্টে সাইন ইন করুন, অথবা নতুন চ্যাট শুরু করুন।' });
    }
    // R2P1-S22-L1: throttled after the gate (see above).
    if (!jobCreateAllowed(req)) {
      return res.status(429).json({ error: 'Too many jobs — please wait a minute and try again.' });
    }
    // Job-turn identity (slice B/C, 2026-12-06): stamp the job with the
    // queuing account's Firebase `uid`, verified server-side from the
    // request's Bearer token — never from the body. Best-effort: no
    // token / an unverifiable token queues the job with null (it runs
    // with the pairing-slot identity, as before). The token value is
    // never logged. The stored uid lets the headless job turn act as
    // the account that queued it even after the user re-signs-in under
    // a new pairing.
    let jobGoogleSub: string | null = null;
    let jobProfile: { uid: string; email: string; email_verified: boolean } | null = null;
    const jobAuthHeader = req.headers.authorization;
    if (typeof jobAuthHeader === 'string' && jobAuthHeader.startsWith('Bearer ')) {
      const jobToken = jobAuthHeader.slice('Bearer '.length).trim();
      if (jobToken) {
        try {
          jobProfile = await verifyFirebaseIdToken(jobToken);
          jobGoogleSub = jobProfile.uid;
        } catch {
          jobGoogleSub = null;
          jobProfile = null;
        }
      }
    }
    // F9 legacy→pairing migration for the already-signed-in user
    // (2026-12-06): same safe shape as the chat route — the profile
    // above is server-verified from the Bearer token, so adopting the
    // legacy identity into this pairing slot (same user only, never
    // overwriting) is safe. Best-effort: a failure never fails job
    // creation; the job runs with its stamped googleSub regardless.
    if (jobProfile) {
      try {
        const adoption = await adoptLegacyIdentityForPairing(resolvePairingId(req), jobProfile);
        if (adoption.adopted) console.log('[google-signin] Adopted legacy Google identity into the pairing slot on job creation.');
      } catch {
        // Migration convenience only — the job is unaffected.
      }
    }
    // F5b follow-up (2026-12-06): the Bearer branch above never fires
    // in practice — no caller sends an Authorization header on POST
    // /api/jobs (Dashboard createJob sends none; the agent queue_job
    // path passes no googleSub either), so every real job queued with
    // googleSub null and its headless turn still re-read the pairing
    // slot at run time — the stale-slot failure this stamp exists to
    // prevent. When no Bearer token verified, snapshot the queue-time
    // identity from the pairing slot instead: the same server-side
    // read the run-time fallback would do, but taken now, while the
    // queuing browser is demonstrably signed in under this pairing —
    // so a redeploy / re-sign-in between queue and run cannot strand
    // the turn on an empty slot. Best-effort and fail-closed: any
    // read failure (including the coded identity-read failure)
    // leaves null and the job falls back to the run-time slot read,
    // as before — never another user's identity (the read is keyed
    // by this request's own pairing cookie, server-side; nothing
    // comes from the body, and the uid is never logged). Queueing
    // itself never fails on an identity-read problem.
    if (!jobGoogleSub) {
      // Integration guard (2026-12-06): snapshot only when this request
      // carries a pairing id. getGoogleIdentity(null) is structurally
      // null since Fix 5 (2026-12-06) — the legacy slot is read only
      // by readLegacyIdentity on the migration path — so no legacy uid
      // can be stamped here; the pairing-id guard stays as defence in
      // depth. A cookie-less job keeps googleSub null and resolves
      // signed-out at run time.
      const queuePairingId = resolvePairingId(req);
      if (queuePairingId) {
        try {
          jobGoogleSub = (await getGoogleIdentity(queuePairingId))?.uid ?? null;
        } catch {
          jobGoogleSub = null;
        }
      }
    }
    // R2P1-S22-L1: a full queue is a refusal (429), not a silent
    // eviction — createJob throws JOB_QUEUE_FULL_MESSAGE instead of
    // dropping the oldest queued job.
    let job: Job;
    try {
      job = await createJob(prompt, sessionId, resolvePairingId(req), jobGoogleSub);
    } catch (err: unknown) {
      if (errMsg(err) === JOB_QUEUE_FULL_MESSAGE) {
        return res.status(429).json({ error: JOB_QUEUE_FULL_MESSAGE });
      }
      // R2-P2-S17-L6/L7: per-pairing quota is a 429, an over-long
      // prompt a 400 with the limit named — neither is a 500.
      if (errMsg(err) === JOB_PAIRING_QUOTA_MESSAGE) {
        return res.status(429).json({ error: JOB_PAIRING_QUOTA_MESSAGE });
      }
      if (errMsg(err).includes(`limit ${String(MAX_JOB_PROMPT_CHARS)}`)) {
        return res.status(400).json({ error: errMsg(err) });
      }
      throw err;
    }
    res.status(202).json(publicJob(job));
  }));
  app.get('/api/jobs', toAsyncHandler(async (req, res) => {
    const pairingId = resolvePairingId(req);
    const ownerKey = ownerKeyForPairing(pairingId);
    res.json({
      // R2-P1-S07-M1: pass the caller owner key so the list filter is
      // ownerMatches (legacy jobs visible to owners), matching
      // GET /api/jobs/:id and the active-turns list below.
      jobs: (await listJobs(pairingId, ownerKey)).map(publicJob),
      // A09-M7: id/session/status only — full records never ride polls.
      activeTurns: listActiveTurnsForOwner(ownerKey).map((t) => ({ turnId: t.turnId, sessionId: t.sessionId, status: t.status, startedAt: t.startedAt, updatedAt: t.updatedAt })),
    });
  }));
  app.get('/api/jobs/:id', toAsyncHandler(async (req, res) => {
    const job = await getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    // A job queued before pairing stamps existed belongs to the owner.
    // R1 L1: ownerMatches, not strict !== — an adopted owner pairing
    // must see/cancel legacy-owned jobs, like the list routes allow.
    const owner = job.pairingId ?? 'legacy';
    if (!ownerMatches(owner, ownerKeyForPairing(resolvePairingId(req)))) {
      return res.status(403).json({ error: 'This job belongs to another browser.' });
    }
    res.json(publicJob(job));
  }));
  app.post('/api/jobs/:id/cancel', toAsyncHandler(async (req, res) => {
    const job = await getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found.' });
    const owner = job.pairingId ?? 'legacy';
    // R2-P1-S07-H1: owner override — a job owned by a REVOKED pairing
    // is otherwise uncancellable (its browser is 403'd by the /api
    // revocation middleware and ownerMatches fails for the owner
    // pairing), so an owner pairing may cancel it.
    const callerPairingId = resolvePairingId(req);
    if (!ownerMatches(owner, ownerKeyForPairing(callerPairingId))
      && !canOwnerCancelRevokedWork(callerPairingId, job.pairingId)) {
      return res.status(403).json({ error: 'This job belongs to another browser.' });
    }
    let ok = false;
    try {
      ok = await cancelJob(req.params.id);
    } finally {
      // S13-H3: a 'working' job's turn loop checks the JOB cancel flag at
      // every round boundary — set it so the run stops promptly. The old
      // code set the SESSION flag (cancelTurn), which also stopped any live
      // chat turn in the same session — and a new chat turn cleared it, so
      // the "cancelled" job kept running.
      // R2-P2-S17-L2: in a finally — if cancelJob's save failed, the
      // in-memory cancel flag is still set, and the turn loop must
      // still get its stop signal instead of running to completion
      // while the user holds a 500.
      cancelJobTurn(job.id);
    }
    if (!ok) return res.status(400).json({ error: 'Job cannot be cancelled (already finished).' });
    res.json({ success: true });
  }));

  // ---- Voice input (Bengali-first, free Groq Whisper) -----------------------
  // R1 voice M3: overall failover deadline across the whole Groq key
  // list (30 s, matching the TTS overall deadline in voiceTts.ts) —
  // without it, N keys × 60 s per-attempt timeouts stack to minutes of
  // a stuck "transcribing" spinner.
  const TRANSCRIBE_OVERALL_TIMEOUT_MS = 30_000;
  // R2-P3-S18-L2: never START a transcribe attempt with less than
  // this much of the overall budget left — the deadline abort that
  // follows a near-zero-budget attempt used to be recorded as a
  // provider/key failure, parking a healthy Groq key for 60 s
  // (same fix as TTS_MIN_ATTEMPT_BUDGET_MS in voiceTts.ts).
  const TRANSCRIBE_MIN_ATTEMPT_BUDGET_MS = 2_000;
  // R2P2-S22-M2: transcribe/speak each spend a live provider call
  // (shared env keys tried first on transcribe) and had no throttle —
  // a loop burned Groq/Gemini daily quota and held connections up to
  // 30 s each. One shared 20/min bucket (like search/fetch), checked
  // before the raw-body parse on transcribe and before key loading.
  const voiceThrottle = new SlidingWindowBuckets();
  const VOICE_THROTTLE_MAX = 20;
  const VOICE_THROTTLE_WINDOW_MS = 60_000;
  function voiceThrottleGuard(req: Request, res: Response, next: NextFunction): void {
    if (!dualThrottleCheck(voiceThrottle, VOICE_THROTTLE_MAX, VOICE_THROTTLE_WINDOW_MS, req).allowed) {
      res.status(429).json({ error: 'Too many voice requests — please wait a minute and try again.' });
      return;
    }
    next();
  }
  // Pass1 A08-01/02: voice HTTP is registered-pairing + owner/admin/
  // own-key only (env/legacy keys are not the caller's), checked
  // BEFORE the raw audio body is parsed, with a global concurrency
  // bound — 20 concurrent 10 MB transcribes could OOM the instance.
  let voiceHttpInFlight = 0;
  let voiceHttpNonOwnerInFlight = 0;
  const VOICE_HTTP_MAX_CONCURRENT = 3;
  function voiceGateGuard(provider: RouterProvider) {
    return (req: Request, res: Response, next: NextFunction): void => {
    void (async (): Promise<void> => {
      await ensurePairingRegistryReady();
      if (!isOwnerRequest(req)) {
        const pairingId = resolvePairingId(req);
        const registered = pairingId !== null
          && !isPairingRevoked(pairingId)
          && listPairings().some((entry) => entry.id === pairingId);
        if (!registered) {
          res.status(403).json({ success: false, error: FREE_TIER_VOICE_MESSAGE_BN, code: 'FREE_TIER_DISABLED', messageBn: FREE_TIER_VOICE_MESSAGE_BN });
          return;
        }
        const verdict = await ownKeyGateVerdict(req, [provider]);
        if (verdict === 'unknown') {
          res.status(503).json({ success: false, error: 'Could not verify your keys — please try again.', code: 'VOICE_GATE_UNAVAILABLE' });
          return;
        }
        if (verdict === 'deny') {
          res.status(403).json({ success: false, error: FREE_TIER_VOICE_MESSAGE_BN, code: 'FREE_TIER_DISABLED', messageBn: FREE_TIER_VOICE_MESSAGE_BN });
          return;
        }
      }
      // Pass2 B08-H2/B07-M1: a client that disconnected during the
      // async gate already emitted 'close' — incrementing now and
      // attaching release listeners after would leak the slot
      // forever (3 leaks = transcribe+speak 429 until restart).
      if (res.destroyed || res.writableEnded || req.aborted) return;
      // Pass3 C28-M6: non-owners capped at 2 of 3 — one slot is
      // always reserved for the owner.
      const voiceOwner = isOwnerRequest(req);
      if (voiceHttpInFlight >= VOICE_HTTP_MAX_CONCURRENT
        || (!voiceOwner && voiceHttpNonOwnerInFlight >= VOICE_HTTP_MAX_CONCURRENT - 1)) {
        res.setHeader('Retry-After', '5');
        res.status(429).json({ error: 'Too many voice requests at once — retry in a few seconds.' });
        return;
      }
      voiceHttpInFlight += 1;
      if (!voiceOwner) voiceHttpNonOwnerInFlight += 1;
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        voiceHttpInFlight -= 1;
        if (!voiceOwner) voiceHttpNonOwnerInFlight -= 1;
      };
      res.on('finish', release);
      res.on('close', release);
      // Re-check after attaching: a close in between already fired
      // the listener if it landed after attach; if the socket died
      // before attach, destroyed is set and we release at once.
      if (res.destroyed) { release(); return; }
      next();
    })().catch(() => {
      if (!res.headersSent && !res.destroyed) res.status(503).json({ success: false, error: 'Could not verify your keys — please try again.', code: 'VOICE_GATE_UNAVAILABLE' });
    });
    };
  }
  app.post('/api/voice/transcribe', voiceThrottleGuard, voiceGateGuard('groq'), express.raw({ type: 'audio/*', limit: '10mb' }), toAsyncHandler(async (req, res) => {
    try {
      // Pass1 A08-01: registered + own-key gate ran in voiceGateGuard
      // before the body parse.
      // R-MED-3: iterate the WHOLE Groq key list — env lists plus the
      // secrets-pool Groq keys — retrying Whisper on 429/5xx. The old code
      // used only the first env key, so one rate-limited key killed voice.
      // R1 M2: the secrets-pool half is the CALLER's own Groq keys only
      // (same S18-H7 rule as GET /api/secrets) — a second pairing's
      // transcriptions must not burn the owner's Groq keys. Env keys
      // stay shared (server-wide by design).
      const owner = ownerKeyForPairing(resolvePairingId(req));
      const googleSub = await googleSubForRequest(req);
      // R2-P2-S05-M4: descriptors (env + dashboard + secrets + pool,
      // visibility-filtered) carry each key's own accounting
      // namespace — transcribe used to attribute every key to the
      // caller and send with no usable/budget/reserve check at all.
      const groqKeys = await listProviderKeyDescriptors('groq', owner, { googleSub });
      if (!groqKeys.length) return res.status(400).json({ error: 'কথা শুনে লেখার জন্য Keys ট্যাবে নিজের Groq API key যোগ করুন — অন্য key দিয়ে এই কাজ হবে না।' });
      const audioBody: unknown = req.body;
      if (!(audioBody instanceof Buffer) || audioBody.length === 0) return res.status(400).json({ error: 'No audio received.' });
      // Pass1 A08-07: allowlisted audio type with matching filename —
      // a spoofed/mismatched type used to forward as voice.webm.
      const audioMime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const audioFileByMime: Record<string, string> = {
        'audio/webm': 'voice.webm',
        'audio/ogg': 'voice.ogg',
        'audio/mp4': 'voice.m4a',
        'audio/m4a': 'voice.m4a',
        'audio/x-m4a': 'voice.m4a',
        'audio/wav': 'voice.wav',
        'audio/x-wav': 'voice.wav',
        'audio/mpeg': 'voice.mp3',
        'audio/flac': 'voice.flac',
      };
      const audioFileName = Object.hasOwn(audioFileByMime, audioMime) ? audioFileByMime[audioMime] : undefined;
      if (!audioFileName) return res.status(400).json({ error: 'Unsupported audio type — send webm, ogg, m4a, wav, mp3 or flac audio.' });
      // Pass2 B08-M7/L5: client disconnect aborts upstream work;
      // the audio Blob is built once, not per key attempt.
      const disconnect = new AbortController();
      const onTranscribeClose = (): void => { if (!res.writableEnded) disconnect.abort(); };
      res.on('close', onTranscribeClose);
      const audioBlob = new Blob([audioBody as unknown as BlobPart], { type: audioMime });
      const transcribeHolder = `transcribe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      let lastError: { status: number; message: string } | null = null;
      // Pass3 C08-L1/L4: bounded keyStore awaits + failover accounting.
      let consecutive403 = 0;
      let skippedKeys = 0;
      const boundedKeyStore = async <T,>(promise: Promise<T>, fallback: T): Promise<T> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            promise.catch(() => fallback),
            new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), 10_000); }),
          ]);
        } finally { if (timer !== undefined) clearTimeout(timer); }
      };
      // R1 voice M3: one deadline for the whole key loop — never start
      // a new attempt past it, and cap each attempt at the time left.
      const transcribeDeadline = Date.now() + TRANSCRIBE_OVERALL_TIMEOUT_MS;
      for (const desc of groqKeys) {
        if (disconnect.signal.aborted) break;
        // R2-P3-S18-L2: past the deadline, or too little budget left
        // for a real attempt — stop instead of starting a doomed one.
        if (transcribeDeadline - Date.now() < TRANSCRIBE_MIN_ATTEMPT_BUDGET_MS) break;
        const groqKey = desc.value;
        const keyOwner = desc.ownerUid;
        // M4: never send on a disabled/parked key, and reserve the
        // daily use atomically before sending (refund on failure).
        if (!(await boundedKeyStore(isKeyUsable('groq', groqKey, keyOwner), false))) { skippedKeys += 1; continue; }
        // Pass2 B08-L5: lease the Groq key (TTS/live lease Gemini) —
        // transcribe could share a key with a running chat turn and
        // park it via 429. Released in the finally below.
        if (disconnect.signal.aborted) break;
        const leased = await boundedKeyStore(leaseKey('groq', groqKey, transcribeHolder, 2 * 60 * 1000, keyOwner), false);
        if (!leased) { skippedKeys += 1; continue; }
        try {
        if (desc.projectId) await setProjectId('groq', groqKey, desc.projectId, keyOwner).catch(() => undefined);
        if (desc.group) await setKeyGroup('groq', groqKey, desc.group, keyOwner).catch(() => undefined);
        const reserved = await boundedKeyStore(reserveDailyUse('groq', groqKey, keyOwner), false);
        if (!reserved) {
          lastError = { status: 429, message: 'Groq daily budget reached — resets midnight Pacific.' };
          continue;
        }
        let refunded = false;
        let fetchStarted = false;
        const refundOnce = async (): Promise<void> => {
          if (refunded) return;
          refunded = true;
          // Pass3 C08-L4: a disconnect after the provider request
          // started may already have spent quota — no refund then.
          if (fetchStarted && disconnect.signal.aborted) return;
          await boundedKeyStore(refundDailyUse('groq', groqKey, keyOwner), undefined);
        };
        const form = new FormData();
        form.append('file', audioBlob, audioFileName);
        form.append('model', 'whisper-large-v3-turbo');
        // R2 voice N6: NO `language` param — Whisper auto-detects the
        // spoken language. Forcing 'bn' mistranscribed English speech
        // (the live-call instruction already expects English input);
        // Bengali stays the default everywhere else (VoiceInput's
        // SpeechRecognition default is still 'bn-BD').
        form.append('response_format', 'json');
        // R2-P3-S18-L2: usable/reserve checks above also spend
        // budget — re-check right before the send, refunding the
        // reservation if an attempt no longer fits.
        if (transcribeDeadline - Date.now() < TRANSCRIBE_MIN_ATTEMPT_BUDGET_MS) {
          await refundOnce();
          break;
        }
        let r: Awaited<ReturnType<typeof fetch>>;
        fetchStarted = true;
        try {
          r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${groqKey}` }, body: form, redirect: 'error', signal: AbortSignal.any([disconnect.signal, AbortSignal.timeout(Math.min(60000, Math.max(1, transcribeDeadline - Date.now())))]) });
        } catch (err: unknown) {
          await refundOnce();
          // Pass2 B08-M7: client gone — stop, never park the key.
          if (disconnect.signal.aborted) break;
          // R2-P3-S18-L2: the fetch signal IS the remaining overall
          // budget, so an abort at/past the deadline is our own
          // deadline firing — not a provider/key failure. Do not
          // park a healthy key for it; the loop is out of budget.
          const deadlineAbort = Date.now() >= transcribeDeadline;
          if (deadlineAbort) break;
          // Network/timeout failure — record it (60 s cooldown, like
          // any other provider failure) and try the next key.
          // SEC-M3: transcription used to be invisible to key accounting.
          await recordKeyFailure('groq', groqKey, { message: errMsg(err, 'Groq Whisper request failed.') }, keyOwner).catch(() => { /* accounting must never fail the transcription */ });
          lastError = { status: 502, message: errMsg(err, 'Groq Whisper request failed.') };
          continue;
        }
        // Pass1 A08-07: capped streaming read (was unbounded r.json()).
        const capped = await readCappedBodyText(r, 1024 * 1024).catch(() => ({ text: '', truncated: true }));
        let j: unknown = null;
        if (!capped.truncated && capped.text) {
          try { j = JSON.parse(capped.text) as unknown; } catch { j = null; }
        }
        if (r.ok) {
          // Pass2 B07-L6: a 200 with truncated/invalid JSON is a
          // retryable provider failure, not empty-text success.
          if (!isRecord(j) || typeof j.text !== 'string') {
            await refundOnce();
            lastError = { status: 502, message: 'Groq Whisper returned an unreadable response.' };
            continue;
          }
          // SEC-M3: a transcription is a real Groq use — record it so
          // the daily-budget gate and the Keys tab see voice traffic.
          await boundedKeyStore(recordKeySuccess('groq', groqKey, { alreadyReserved: true }, keyOwner), undefined);
          recordVoiceUsageRow({
            sessionId: `voice-transcribe:${owner}`,
            ownerKey: owner,
            googleSub,
            model: 'whisper-large-v3-turbo',
            provider: 'groq',
            note: 'voice-transcribe (estimate)',
            promptTokens: Math.ceil(audioBody.length / 1600),
            completionTokens: Math.ceil(j.text.length / 4),
          });
          res.off('close', onTranscribeClose);
          return res.json({
            text: j.text,
            language: typeof j.language === 'string' ? j.language : 'bn',
          });
        }
        // SEC-M3: the provider error text reaches the client verbatim
        // below — scrub key-shaped material first (a provider 5xx can
        // echo the key that was sent). recordKeyFailure also stores the
        // failure (401 disables the key, 429 parks it) so a dead Groq
        // key is not retried on every transcription call.
        const jErr = scrubKeyMaterial(isRecord(j) && isRecord(j.error) && typeof j.error.message === 'string' ? j.error.message : '');
        await refundOnce();
        // Pass1 A08-06: client-caused 4xx must not park a healthy
        // key — repeatable bad audio was a pool DoS.
        if (r.status === 401 || r.status === 403 || r.status === 429 || r.status >= 500) {
          await boundedKeyStore(recordKeyFailure('groq', groqKey, { status: r.status, message: jErr || undefined }, keyOwner), undefined);
        }
        // R2-P3-S18-L3: 401 joins 429/5xx in failing over — the dead
        // key was just disabled by recordKeyFailure above, so the
        // next key gets its chance in THIS request instead of the
        // user retrying once per dead key (the TTS path already
        // treats 401 this way). Only genuine bad-request statuses
        // (e.g. 400) return immediately below.
        // Pass3 C08-L1: 403 (permission-dead key, parked above),
        // 404 (model missing on that project) and 413 fail over
        // like TTS, with 403s capped so a shared permission error
        // does not burn the whole pool.
        if (r.status === 403) consecutive403 += 1; else consecutive403 = 0;
        if (r.status === 401 || r.status === 429 || r.status >= 500
          || r.status === 404 || r.status === 413
          || (r.status === 403 && consecutive403 < 3)) {
          lastError = { status: r.status, message: jErr || `Groq Whisper failed (HTTP ${String(r.status)}).` };
          continue;
        }
        return res.status(r.status).json({ error: jErr || `Groq Whisper failed (HTTP ${String(r.status)}).` });
        } finally {
          await boundedKeyStore(releaseKey('groq', groqKey, transcribeHolder, keyOwner), undefined);
        }
      }
      res.off('close', onTranscribeClose);
      if (disconnect.signal.aborted) return;
      // R1 voice M3 + R2-P3-S18-L2: the overall deadline spent the
      // budget (or left less than one attempt's minimum window with
      // nothing tried) — say so plainly instead of blaming the last
      // key tried.
      if (Date.now() >= transcribeDeadline
        || (!lastError && transcribeDeadline - Date.now() < TRANSCRIBE_MIN_ATTEMPT_BUDGET_MS)) {
        return res.status(502).json({ error: 'Groq Whisper timed out (30 s failover deadline).' });
      }
      if (!lastError && skippedKeys > 0) {
        return res.status(503).json({ error: 'All Groq keys are busy right now — please try again in a moment.' });
      }
      return res.status(lastError?.status === 429 ? 429 : 502).json({ error: scrubKeyMaterial(lastError?.message || 'Groq Whisper failed on every configured key.') });
    } catch (err: unknown) {
      if (isKeyPoolReadFailed(err) || isKeyPoolDocInvalid(err) || isGoogleIdentityReadError(err)) {
        return res.status(500).json({ error: scrubKeyMaterial(errMsg(err, 'Could not read your key pool — please try again.')) });
      }
      res.status(500).json({ error: scrubKeyMaterial(errMsg(err)) });
    }
  }));

  // ---- Voice reply (free Gemini TTS, Slice 1 of voice calling) -----------
  // POST /api/voice/speak { text, voice?, conversationId?, userText? }
  // -> { audio (base64 PCM16 mono), mimeType, sampleRateHz, model, voice }.
  // Keys stay server-side (modelChain pool + keyState failover, see
  // server/agent/voiceTts.ts); public since the server lock was removed
  // 2026-12-05, like /api/voice/transcribe.
  app.post('/api/voice/speak', voiceThrottleGuard, voiceGateGuard('gemini'), (req, res) => {
    // Free tier: no voice model use (R04 §5). Checked before any
    // conversation binding or key loading.
    // Pass1 A08-01: gate ran in voiceGateGuard (fail-closed).
    voiceSpeakAfterFreeTierGate(req, res);
  });
  function voiceSpeakAfterFreeTierGate(req: Request, res: Response): void {
    // S18-M3 (R1) + Pass3 C08-M4: async uid-recovery bind, same
    // proof as the typed path.
    const conversationId = bodyRecord(req).conversationId;
    if (typeof conversationId === 'string' && conversationId.trim()) {
      const pairingId = resolvePairingId(req);
      void (async () => {
        const identity = await resolveVerifiedCallerIdentity(req, pairingId);
        const bound = await bindVoiceConversationIdAsync(conversationId, ownerKeyForPairing(pairingId), identity);
        if (bound === null) {
          if (!res.destroyed && !res.writableEnded) res.status(403).json({ error: 'That voice conversation belongs to another browser.' });
          return;
        }
        await handleVoiceSpeak(req, res);
      })().catch(() => {
        if (!res.destroyed && !res.writableEnded) res.status(500).json({ error: 'Voice synthesis failed.' });
      });
      return;
    }
    void handleVoiceSpeak(req, res);
  }

  // Pass3 C01-M6: project segment from a repo-relative path.
  function projectSegmentFromRel(rel: string): string | null {
    const parts = rel.replace(/\\/g, '/').split('/');
    return parts[0] === 'projects' && parts[1] ? parts[1] : null;
  }

  // File Delete
  app.post('/api/tools/file-delete', toAsyncHandler(async (req, res) => {
    try {
      const filePath = strVal(bodyRecord(req).filePath);
      if (!filePath) return res.status(400).json({ error: 'filePath is required' });
      // A20-H2: canonicalize before ANY check (see file-read).
      const absolutePath = canonicalizePath(path.resolve(process.cwd(), filePath));
      if (!isPathInside(process.cwd(), absolutePath)) return res.status(403).json({ error: 'Access denied' });
      // S18 wave: same secret/protected deny-list as file-read — and the
      // data/ directory itself is never deletable (recursive delete of
      // data/ would wipe every key/token store at once).
      const relativePath = path.relative(process.cwd(), absolutePath);
      if (relativePath === 'data' || relativePath.startsWith('data/') || isForbiddenToolWritePath(relativePath)) {
        return res.status(403).json({ error: 'Access denied' });
      }
      
      const stat = await fs.stat(absolutePath);
      // R1 H-2: recursive delete is confined to projects/ (the model
      // delete_dir rule) — deleting src/, server/, .git or projects/
      // itself would wipe the server or every pairing's sites at once.
      if (stat.isDirectory()) {
        const relSlash = relativePath.replace(/\\/g, '/');
        if (relSlash === 'projects' || !relSlash.startsWith('projects/')) {
          return res.status(403).json({ error: 'Directories may only be deleted inside projects/' });
        }
      }
      // R1 H-2: same project-ownership rule as file-write.
      if (projectSessionWriteDenied(relativePath, req)) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      // R2 L-7: same repo-source rule as file-write — a single file
      // anywhere in the repo (server/agent/*.ts, src/*) was still
      // deletable by any pairing; directories are already confined to
      // projects/ above.
      if (repoSourceWriteDenied(relativePath, req)) {
        return res.status(403).json({ error: 'Only the owner browser may write files outside projects/' });
      }
      // Pass3 C01-M6/C22-L3: delete under the project lock.
      const deleteSegment = projectSegmentFromRel(relativePath);
      const doDelete = async (): Promise<boolean> => {
        if (stat.isDirectory()) {
          // A20-M5: non-empty directory needs { force: true }.
          if (!bodyRecord(req).force) {
            let entries: string[] = [];
            try { entries = await fs.readdir(absolutePath); } catch { /* missing dir */ }
            if (entries.length > 0) {
              res.status(400).json({ error: `Directory ${filePath} is not empty — pass { force: true } to delete it recursively.` });
              return false;
            }
          }
          await fs.rm(absolutePath, { recursive: true, force: true });
        } else {
          await fs.unlink(absolutePath);
        }
        return true;
      };
      const deleted = deleteSegment
        ? await withProjectDirLock(deleteSegment, doDelete)
        : await doDelete();
      if (!deleted) return;
      // Pass3 C01-L4: owner-bytes cache must see deletes.
      invalidateOwnerProjectBytes();
      res.json({ success: true, message: `Deleted ${filePath}` });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // List Directory
  app.post('/api/tools/list-dir', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const dirPath = strVal(body.dirPath, '.') || '.';
      // A20-H2: canonicalize before ANY check (see file-read) — a
      // symlinked dir must be judged as its target (data/ is refused).
      let targetDir = canonicalizePath(path.resolve(process.cwd(), dirPath));
      if (!isPathInside(process.cwd(), targetDir)) return res.status(403).json({ error: 'Access denied' });
      // S18 wave: the data/ directory holds every key/token store plus
      // chats and memory — its listing would enumerate per-pairing token
      // files and other pairings' session ids. Never list it (the model
      // has list_chats / list_projects / read_memory for those).
      let relDir = path.relative(process.cwd(), targetDir);
      if (relDir === 'data' || relDir.startsWith('data/')) {
        return res.status(403).json({ error: 'Access denied' });
      }
      // R2 S01 H-4: projects/ is ownership-filtered exactly like GET
      // /api/files/list — listing a foreign session dir is refused, and
      // listing projects/ itself only names the caller's own sessions.
      const listOwner = ownerKeyForPairing(resolvePairingId(req));
      let relSlash = relDir.replace(/\\/g, '/');
      // Similar-bugs M1: the workspace root (dirPath '.') is owner-only
      // — it used to enumerate the site's whole source tree to any
      // pairing (the reconnaissance step for H5/H6). A non-owner caller
      // that passes its sessionId gets that session's project dir
      // instead; without one the root listing is refused. Any other
      // repo-source dir (src/, server/, docs/, ...) is owner-only too.
      if (relDir === '') {
        if (isOwnerKey(listOwner)) {
          // Owner: root listing as before.
        } else {
          const listSessionId = strVal(body.sessionId);
          if (!listSessionId || !ensureSessionAccess(listSessionId, listOwner)) {
            return res.status(403).json({ error: 'Access denied — listing the workspace root belongs to the owner; pass sessionId to list your project.' });
          }
          const safeListSessionId = projectDirStem(listSessionId);
          targetDir = path.resolve(process.cwd(), 'projects', safeListSessionId);
          relDir = `projects/${safeListSessionId}`;
          relSlash = relDir;
          try {
            const listStat = await fs.stat(targetDir);
            if (!listStat.isDirectory()) return res.json({ items: [] });
          } catch {
            return res.json({ items: [] });
          }
        }
      } else if (relSlash !== 'projects' && !relSlash.startsWith('projects/') && !isOwnerKey(listOwner)) {
        return res.status(403).json({ error: 'Access denied — only the owner browser may list files outside projects/' });
      }
      // Artifacts-explorer scope (2026-12-05): explorer listings are
      // confined to projects/ — the workspace root ('.' / '') and every
      // site directory are refused, so "সব ফাইল" can never list the
      // site's own source. Non-explorer callers keep the existing rules.
      if (isExplorerScopedRequest(body) && !isWithinProjectsDir(relSlash)) {
        return res.status(403).json({ error: 'Explorer files are limited to projects/' });
      }
      if (relSlash.startsWith('projects/')) {
        const sessionId = relSlash.split('/')[1];
        if (sessionId && !ownerMatches(getSessionOwner(sessionId) ?? 'legacy', listOwner)) {
          return res.status(403).json({ error: 'Access denied' });
        }
      }

      const entries = await fs.readdir(targetDir, { withFileTypes: true });
      // Same deny-list as file-read: secret files are never even named
      // in a listing.
      const items = entries
        .filter((entry) => {
          if (relSlash === 'projects' && !ownerMatches(getSessionOwner(entry.name) ?? 'legacy', listOwner)) return false;
          return !isForbiddenToolFile(path.join(relDir, entry.name));
        })
        .map(entry => ({
          name: entry.name,
          type: entry.isDirectory() ? 'directory' : 'file',
          path: path.relative(process.cwd(), path.join(targetDir, entry.name))
        }));
      res.json({ items });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Move or Rename File
  app.post('/api/tools/move-file', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const sourcePath = strVal(body.sourcePath);
      const destinationPath = strVal(body.destinationPath);
      if (!sourcePath || !destinationPath) {
        return res.status(400).json({ error: 'sourcePath and destinationPath are required' });
      }
      const absSrc = canonicalizePath(path.resolve(process.cwd(), sourcePath));
      const absDest = canonicalizePath(path.resolve(process.cwd(), destinationPath));
      if (!isPathInside(process.cwd(), absSrc) || !isPathInside(process.cwd(), absDest)) {
        return res.status(403).json({ error: 'Access denied' });
      }
      // S18 wave: the HTTP move route had NO guard at all (the agent
      // tool's move guard lives in geminiService.ts) — a caller could
      // move .secrets.json / router-keys.json out into projects/ and
      // read them, or move the server's code away. Same deny-list as
      // file-read, on BOTH ends, plus the data/ directory.
      const relSrc = path.relative(process.cwd(), absSrc);
      const relDest = path.relative(process.cwd(), absDest);
      if (
        relSrc === 'data' || relSrc.startsWith('data/') ||
        relDest === 'data' || relDest.startsWith('data/') ||
        isForbiddenToolWritePath(relSrc) || isForbiddenToolWritePath(relDest)
      ) {
        return res.status(403).json({ error: 'Access denied' });
      }
      // R1 H-2: moving a whole directory is confined to projects/ (the
      // model move guard's missing half), and both ends must belong to
      // the caller's own project when they sit under projects/.
      let srcIsDir = false;
      try { srcIsDir = (await fs.stat(absSrc)).isDirectory(); } catch { /* missing source: rename below reports it, as before */ }
      if (srcIsDir) {
        const relSrcSlash = relSrc.replace(/\\/g, '/');
        if (relSrcSlash === 'projects' || !relSrcSlash.startsWith('projects/')) {
          return res.status(403).json({ error: 'Directories may only be moved inside projects/' });
        }
      }
      if (projectSessionWriteDenied(relSrc, req) || projectSessionWriteDenied(relDest, req)) {
        return res.status(403).json({ error: 'This project belongs to another browser.' });
      }
      // R2 L-7: same repo-source rule as file-write, on BOTH ends — a
      // rename out of projects/ into repo source overwrites it, and a
      // rename of a source file into projects/ exposes it for reading.
      if (repoSourceWriteDenied(relSrc, req) || repoSourceWriteDenied(relDest, req)) {
        return res.status(403).json({ error: 'Only the owner browser may write files outside projects/' });
      }

      // Pass3 C01-M6/C22-L3: move under both project locks in
      // sorted order (opposite moves cannot deadlock).
      const moveSegments = [...new Set(
        [projectSegmentFromRel(relSrc), projectSegmentFromRel(relDest)].filter(Boolean) as string[],
      )].sort();
      const doMove = async (): Promise<void> => {
        await fs.mkdir(path.dirname(absDest), { recursive: true });
        await fs.rename(absSrc, absDest);
      };
      if (moveSegments.length === 2) {
        await withProjectDirLock(moveSegments[0], () => withProjectDirLock(moveSegments[1], doMove));
      } else if (moveSegments.length === 1) {
        await withProjectDirLock(moveSegments[0], doMove);
      } else {
        await doMove();
      }
      invalidateOwnerProjectBytes();
      res.json({ success: true, message: `Moved ${sourcePath} to ${destinationPath}` });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Install Package — argv array via execFile. The package name is
  // validated against the npm name shape (optionally scoped, optionally
  // with @version); anything else is rejected before it reaches npm, so
  // `; rm -rf` / $(...) / flags like --ignore-scripts can never be smuggled
  // in. The old code interpolated it straight into a shell string.
  app.post('/api/tools/install-package', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      // R2 C-1: an npm install runs the package's preinstall/install/
      // postinstall scripts as the server user — one call with a
      // crafted package was a shell for any paired caller, bypassing
      // the R1 C-3 owner-only bash/sandbox gate. Installs are owner-only
      // like bash/sandbox, and the install itself passes --ignore-scripts
      // as defence in depth: even the owner's install never silently
      // executes a package's lifecycle scripts as the server user. A
      // package that genuinely needs its install scripts can be
      // installed by the owner via the owner-only bash tool instead.
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Installing packages is available only to the owner browser.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const body = bodyRecord(req);
      const packageName = body.packageName;
      const isDev = Boolean(body.isDev);
      if (!packageName || typeof packageName !== 'string') return res.status(400).json({ error: 'packageName is required' });
      // BVF §2 step 1(e): validate through the same normalizer/validator
      // as the executor's install_applet_package case, so the two gates
      // cannot drift again. The HTTP route takes a single name — a
      // space/comma-packed value normalizes to != 1 token and is rejected.
      const { valid: normalizedNames, invalid: invalidNames } = normalizePackageSpecs(packageName);
      if (normalizedNames.length !== 1 || invalidNames.length > 0) {
        return res.status(400).json({ error: 'Invalid package name.' });
      }
      const validatedPackageName = normalizedNames[0];
      // Pass1 A05-H4: the existing manifest/lockfile/.npmrc must be
      // registry-only before npm touches it, the registry is pinned,
      // and the child env is scrubbed + git-hardened.
      const installRefusal = await validateInstallProject(process.cwd());
      if (installRefusal) return res.status(400).json({ error: installRefusal });
      const argv = ['install', '--ignore-scripts', '--registry=https://registry.npmjs.org/', ...(isDev ? ['-D'] : []), validatedPackageName];
      const { stdout, stderr } = await withHeavyChildSlot('npm install route', () => execFilePromise('npm', argv, { cwd: process.cwd(), timeout: 300_000, env: installChildEnv(), maxBuffer: 4 * 1024 * 1024 }));
      res.json({ success: true, message: `Installed ${validatedPackageName}`, stdout, stderr });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error), stderr: strField(error, 'stderr') });
    }
  }));

  // Compile / Build Project
  app.post('/api/tools/compile-project', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      // R2 C-1: the fixed tsc binary still runs as the server user, and
      // a planted node_modules/.bin/tsc would execute instead — owner-
      // only, like bash/sandbox (R1 C-3). The command itself is fixed
      // (no package.json script indirection).
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Compiling the project is available only to the owner browser.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const { stdout, stderr } = await withHeavyChildSlot('tsc route', () => execPromise(`npx tsc --noEmit`, { cwd: process.cwd(), timeout: 180_000, env: tscChildEnv(), maxBuffer: 4 * 1024 * 1024 }));
      res.json({ success: true, message: 'Compilation succeeded with 0 errors.', stdout, stderr });
    } catch (error: unknown) {
      res.status(400).json({ 
        success: false, 
        message: 'Compilation failed.', 
        error: errMsg(error), 
        stdout: strField(error, 'stdout'), 
        stderr: strField(error, 'stderr') 
      });
    }
  }));

  // Lint Project
  app.post('/api/tools/lint-project', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      // R2 C-1: this used to run `npm run lint`, i.e. the "lint" script
      // from package.json — and package.json was writable by any pairing
      // through file-write, so the executed command was attacker-
      // controlled. Owner-only like bash/sandbox (R1 C-3), and the fixed
      // `npx tsc --noEmit` command is run directly instead of the
      // package.json script (identical to what "lint" runs today), so a
      // tampered manifest can no longer redirect it.
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Linting the project is available only to the owner browser.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const { stdout, stderr } = await withHeavyChildSlot('tsc route', () => execPromise(`npx tsc --noEmit`, { cwd: process.cwd(), timeout: 180_000, env: tscChildEnv(), maxBuffer: 4 * 1024 * 1024 }));
      res.json({ success: true, message: 'Lint passed successfully.', stdout, stderr });
    } catch (error: unknown) {
      res.status(400).json({ 
        success: false, 
        message: 'Lint found issues.', 
        error: errMsg(error), 
        stdout: strField(error, 'stdout'), 
        stderr: strField(error, 'stderr') 
      });
    }
  }));

  // Restart Dev Server
  // ERR-M7: this used to return a fake success ("refreshed and ready")
  // while doing nothing — the production server never restarts itself,
  // so the client believed a restart had happened. Answer honestly: a
  // redeploy is required (same honest-501 pattern as geminiService's
  // restart handling).
  app.post('/api/tools/restart-server', (_req, res) => {
    res.status(501).json({
      success: false,
      error: 'Server restart is not available from the running server — redeploy the service (e.g. push to main and let Render rebuild) to pick up the new code.',
    });
  });

  // Git Status
  app.post('/api/tools/git-status', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      // R2P3-S22-L5: explicit maxBuffer — Node's 1 MB default killed
      // the child on a large status/diff and the route 500d before
      // the owner-scoping filters could run.
      const { stdout: branch } = await execPromise('git branch --show-current || echo "main"', { cwd: process.cwd(), env: gitHardenedEnv(), timeout: 60_000, maxBuffer: 10 * 1024 * 1024 });
      const { stdout: status } = await execPromise('git status -s || echo ""', { cwd: process.cwd(), env: gitHardenedEnv(), timeout: 60_000, maxBuffer: 10 * 1024 * 1024 });
      // R3 S01 M-1: git status is repo-wide — filter to the caller's own
      // paths so a pairing never learns another pairing's session ids or
      // changed files (the legacy owner sees the full output).
      // Filter the RAW output: trimming first would corrupt the first
      // line's `XY ` porcelain prefix (see filterGitStatusForOwner).
      const scopedRaw = filterGitStatusForOwner(status, ownerKeyForPairing(resolvePairingId(req))).trim();
      const scoped = scopedRaw.length > 200_000
        ? `${scopedRaw.slice(0, 200_000)}\n… (truncated — status output too large to show whole)`
        : scopedRaw;
      res.json({ branch: branch.trim(), status: scoped || 'Working directory clean.' });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Git Commit — argv arrays via execFile. The old code interpolated the
  // message into `git commit -m "..."` (only quotes escaped), so $(...) /
  // backticks in a commit message executed as shell.
  app.post('/api/tools/git-commit', toAsyncHandler(async (req, res) => {
    try {
      // A20-H3: owner-only, like bash/sandbox/verify-build — any paired
      // browser used to commit every pairing's uncommitted work (including
      // foreign sessions' projects/) into shared history.
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Committing belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const message = strVal(bodyRecord(req).message);
      if (!message) return res.status(400).json({ error: 'Commit message is required' });
      // A20-M84: refuse to stage secret files — `git add .` would
      // otherwise stage .secrets.json.corrupt-*, *.pem, *.key,
      // google-services.json and friends (see .gitignore).
      const { stdout: statusOut } = await execFilePromise('git', ['status', '--porcelain', '--', '.'], { cwd: process.cwd(), env: gitHardenedEnv(), timeout: 60_000 }).catch(() => ({ stdout: '' }));
      const changed = statusOut.split('\n')
        .map((l) => l.slice(3).trim().replace(/^"(.+)"$/, '$1'))
        .filter(Boolean)
        .map((f) => f.split(' -> ').pop() || f);
      const secret = changed.filter((f) => isSecretBasename(path.basename(f)) || isForbiddenToolFile(f));
      if (secret.length > 0) {
        return res.status(400).json({ error: `Refusing to commit: these files hold key material and must never be staged: ${secret.join(', ')}` });
      }
      await execFilePromise('git', ['add', '.'], { cwd: process.cwd(), env: gitHardenedEnv(), timeout: 60_000 });
      // Defence in depth: verify nothing secret actually landed in the
      // index (e.g. a force-add elsewhere) — unstage it and refuse.
      const { stdout: cached } = await execFilePromise('git', ['diff', '--cached', '--name-only'], { cwd: process.cwd(), env: gitHardenedEnv(), timeout: 60_000 }).catch(() => ({ stdout: '' }));
      const stagedSecret = cached.split('\n').map((s) => s.trim()).filter(Boolean)
        .filter((f) => isSecretBasename(path.basename(f)) || isForbiddenToolFile(f));
      if (stagedSecret.length > 0) {
        await execFilePromise('git', ['reset', '-q', '--', ...stagedSecret], { cwd: process.cwd(), env: gitHardenedEnv(), timeout: 60_000 }).catch(() => {});
        return res.status(400).json({ error: `Refusing to commit: these files hold key material and were unstaged: ${stagedSecret.join(', ')}` });
      }
      // S22-M3: only "nothing to commit" is a success — the old .catch
      // turned EVERY commit failure (hook failure, lock, bad message)
      // into the stdout string 'Nothing to commit' and the handler
      // answered { success: true } regardless. A real failure is now a
      // 500 carrying the real stdout/stderr, so the caller can tell
      // "committed", "nothing to commit" and "commit failed" apart.
      let commitStdout = '';
      try {
        ({ stdout: commitStdout } = await execFilePromise('git', ['commit', '-m', message], { cwd: process.cwd(), env: gitHardenedEnv(), timeout: 60_000 }));
      } catch (e: unknown) {
        const errOut = strField(e, 'stdout') || '';
        const errErr = strField(e, 'stderr') || '';
        if (errNum(e, 'code') === 1 && /nothing to commit/i.test(`${errOut}\n${errErr}`)) {
          return res.json({ success: true, stdout: 'Nothing to commit' });
        }
        return res.status(500).json({ error: `git commit failed: ${errMsg(e)}`, stdout: errOut.trim(), stderr: errErr.trim() });
      }
      res.json({ success: true, stdout: commitStdout.trim() });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Git Diff
  app.post('/api/tools/git-diff', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      const { stdout } = await execPromise('git diff || echo ""', { cwd: process.cwd(), env: gitHardenedEnv(), timeout: 60_000, maxBuffer: 10 * 1024 * 1024 });
      // R3 S01 M-1: git diff is repo-wide — drop file sections that belong
      // to another pairing's session project (the legacy owner sees the
      // full diff).
      const scopedRaw = filterGitDiffForOwner(stdout, ownerKeyForPairing(resolvePairingId(req))).trim();
      const scoped = scopedRaw.length > 200_000
        ? `${scopedRaw.slice(0, 200_000)}\n… (truncated — diff too large to show whole)`
        : scopedRaw;
      res.json({ diff: scoped || 'No uncommitted changes detected.' });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Send HTTP Request
  app.post('/api/tools/send-http-request', toAsyncHandler(async (req, res) => {
    try {
      // R2P1-S22-M2: POSTing arbitrary bodies to allowlisted hosts is
      // owner-only (same gate as bash / detect-secrets), checked
      // before the throttle so a non-owner hammer gets 403, never 429,
      // and consumes no budget.
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Sending HTTP requests belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      // R2P1-S22-M2: throttled — shared 20/min fetch budget with
      // web-fetch / test-api-endpoint.
      if (!fetchRouteAllowed(req)) {
        return res.status(429).json({ error: 'Too many fetch requests — please wait a minute and try again.' });
      }
      if (!acquireOutboundFetchSlot(req, res)) return;
      fetchRouteCommit(req);
      const reqBody = bodyRecord(req);
      const url = strVal(reqBody.url);
      const method = strVal(reqBody.method, 'GET') || 'GET';
      const headers = toStringRecord(reqBody.headers);
      const body = reqBody.body;
      if (!url) return res.status(400).json({ error: 'url is required' });
      // R2 S01 L-3 + R3 S01 M-3: SSRF allowlist, redirect-safe (see
      // web-fetch above).
      // R-MED-6: 15 s timeout + ~1 MB body cap (with a truncation note).
      let response: globalThis.Response;
      try {
        response = await fetchAllowlisted(url, {
          method,
          headers,
          body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
          signal: AbortSignal.timeout(15000),
        });
      } catch (err: unknown) {
        if (isSsrfRefusal(err)) return res.status(400).json({ error: errMsg(err) });
        throw err;
      }
      const contentType = response.headers.get('content-type') || '';
      // S22-H1: stream with a hard byte cap — the old response.text()
      // buffered the whole body before slicing it.
      const { text: rawText, truncated } = await readCappedFetchBody(response);
      const capped = rawText;
      let responseData: unknown = capped;
      if (contentType.includes('application/json')) {
        try { responseData = JSON.parse(capped) as unknown; } catch { /* truncated JSON — return the capped text */ }
      }
      res.json({ status: response.status, statusText: response.statusText, data: responseData, truncated });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Test API Endpoint
  app.post('/api/tools/test-api-endpoint', toAsyncHandler(async (req, res) => {
    try {
      // R2P1-S22-M2: throttled (shared 20/min fetch budget) before
      // any work.
      if (!fetchRouteAllowed(req)) {
        return res.status(429).json({ error: 'Too many fetch requests — please wait a minute and try again.' });
      }
      if (!acquireOutboundFetchSlot(req, res)) return;
      fetchRouteCommit(req);
      const url = strVal(bodyRecord(req).url);
      if (!url) return res.status(400).json({ error: 'url is required' });
      // R2 S01 L-3 + R3 S01 M-3: SSRF allowlist, redirect-safe (see
      // web-fetch above).
      const start = Date.now();
      // R-MED-6: 15 s timeout instead of an unbounded fetch.
      let response: globalThis.Response;
      try {
        response = await fetchAllowlisted(url, { signal: AbortSignal.timeout(15000), ...(isOwnerRequest(req) ? {} : { allowedPorts: [80, 443] }) });
      } catch (err: unknown) {
        if (isSsrfRefusal(err)) return res.status(400).json({ error: errMsg(err), reachable: false });
        throw err;
      }
      const latency = Date.now() - start;
      // B17-L3: status only — release the socket.
      void response.body?.cancel().catch(() => undefined);
      res.json({ status: response.status, latencyMs: latency, reachable: response.ok });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error), reachable: false });
    }
  }));

  // Set Environment Variable — R2 S01 H-2: .env is a single shared server
  // file, so only the legacy owner may write it — and security-sensitive
  // keys may never go through this route at all (they must be set as real
  // env vars on the host, or in the Keys tab). The file-write/file-edit
  // deny-list already refuses .env; this route was the bypass around it.
  // Choice documented: legacy-only + sensitive-key blocklist (rather than
  // removing the route) keeps the owner's agent flows that set harmless
  // project vars (e.g. VITE_PUBLIC_*) working.
  app.post('/api/tools/set-env-variable', toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const key = body.key;
      const value = body.value;
      if (!key || typeof key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return res.status(400).json({ error: 'key must be a valid env var name (letters, digits, underscore).' });
      if (!isOwnerRequest(req)) return res.status(403).json({ error: 'Setting environment variables belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      if (/^(SERVER_AUTH_TOKEN|ROUTER_API_KEY|BROWSER_WORKER_KEY)$/i.test(key)
        || /TOKEN|API_KEY|APIKEY|SECRET|PASSWORD|PRIVATE|ENCRYPTION/i.test(key)
        || /^(GITHUB|FIREBASE)_/i.test(key)) {
        return res.status(403).json({ error: `Refusing to set ${key} through this route — set sensitive keys as real environment variables (host dashboard → Environment) or in the Keys tab.` });
      }
      // R-LOW-6: a value with a newline would inject extra lines into
      // .env (a second KEY=value line) — reject it outright.
      if (typeof value !== 'string' || /[\r\n]/.test(value)) return res.status(400).json({ error: 'value must not contain newlines.' });
      const envPath = path.resolve(process.cwd(), '.env');
      let envContent = '';
      try {
        envContent = await fs.readFile(envPath, 'utf-8');
      } catch {
        envContent = '';
      }
      const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`^${escapedKey}=.*$`, 'm');
      if (regex.test(envContent)) {
        envContent = envContent.replace(regex, `${key}=${value}`);
      } else {
        envContent += `\n${key}=${value}\n`;
      }
      await fs.writeFile(envPath, envContent.trim() + '\n', 'utf-8');
      res.json({ success: true, message: `Set environment variable ${key}` });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Scan Security Vulnerabilities — R1 M3: owner-only like
  // compile-project (it runs `npm audit` as the server user, and a
  // looped call spawns unbounded npm processes on a 512 MB instance).
  app.post('/api/tools/scan-vulnerabilities', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Scanning for vulnerabilities belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const { stdout, stderr } = await withHeavyChildSlot('npm audit route', () => execPromise('npm audit --audit-level=moderate || true', { cwd: process.cwd(), timeout: 120_000, env: installChildEnv(), maxBuffer: 4 * 1024 * 1024 }));
      res.json({ report: stdout || stderr || 'No vulnerabilities found.' });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Detect Hardcoded Secrets
  // A20-M86: owner-only, and the report carries file/line/pattern ONLY —
  // the old code returned the matched line itself (up to 80 chars), so a
  // hardcoded secret in src/ was handed to any paired caller verbatim.
  app.post('/api/tools/detect-secrets', toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Detecting hardcoded secrets belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const secretPatterns = [
        // S22-M2: no /g flag — a global regex keeps lastIndex across
        // test() calls, so a secret on the line after a hit was
        // systematically missed (the next line was tested from the
        // previous match's end offset). Without /g every test starts at 0.
        /(?:api[_-]?key|secret|token|password|auth|bearer)\s*[:=]\s*['"][a-zA-Z0-9_-]{16,}['"]/i
      ];
      const getFilesRecursively = async (dir: string): Promise<string[]> => {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const files = await Promise.all(entries.map(async (entry) => {
          const resPath = path.resolve(dir, entry.name);
          if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') return [];
          return entry.isDirectory() ? getFilesRecursively(resPath) : [resPath];
        }));
        return files.flat();
      };
      const files = await getFilesRecursively(path.resolve(process.cwd(), 'src'));
      // A20-M86: no `preview` — the matched line itself can BE the
      // secret. Report where it is and what shape matched, never the text.
      const detected: Array<{ file: string; line: number; pattern: string }> = [];
      // R2P1-S22-L2: stat first — a single huge file under src/ (a big
      // generated asset, a binary checked in by mistake) used to be
      // buffered whole as a UTF-8 string. Skip anything over the same
      // 1 MB cap file-read / file-edit enforce, and count it so the
      // report says a file was skipped instead of silently not scanned.
      let skippedOversizeFiles = 0;
      for (const file of files) {
        let size = 0;
        try {
          size = (await fs.stat(file)).size;
        } catch {
          continue;
        }
        if (size > TOOL_FILE_READ_MAX_BYTES) {
          skippedOversizeFiles += 1;
          continue;
        }
        const content = await fs.readFile(file, 'utf-8');
        const lines = content.split('\n');
        lines.forEach((line, index) => {
          for (const pattern of secretPatterns) {
            if (pattern.test(line) && !line.includes('process.env')) {
              detected.push({
                file: path.relative(process.cwd(), file),
                line: index + 1,
                pattern: 'apiKey|secret|token|password|auth|bearer assignment'
              });
            }
          }
        });
      }
      res.json({ safe: detected.length === 0, detectedCount: detected.length, detected, skippedOversizeFiles });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Send Webhook Notification
  app.post('/api/tools/send-webhook', toAsyncHandler(async (req, res) => {
    try {
      // R2P2-S22-M1: the fourth outbound-fetch route the R2P1 M2 fix
      // missed — arbitrary-body POSTs to allowlisted hosts are
      // owner-only (like send-http-request), gate before the shared
      // 20/min fetch throttle so a non-owner hammer gets 403.
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Sending webhooks belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      if (!fetchRouteAllowed(req)) {
        return res.status(429).json({ error: 'Too many fetch requests — please wait a minute and try again.' });
      }
      if (!acquireOutboundFetchSlot(req, res)) return;
      fetchRouteCommit(req);
      const reqBody = bodyRecord(req);
      const webhookUrl = strVal(reqBody.webhookUrl);
      const message = strVal(reqBody.message);
      const payload = isRecord(reqBody.payload) ? reqBody.payload : {};
      if (!webhookUrl) return res.status(400).json({ error: 'webhookUrl is required' });
      // R2 S01 L-3 + R3 S01 M-3: SSRF allowlist, redirect-safe — never
      // POST to private/loopback hosts, including via a redirect.
      const body = { content: message, text: message, ...payload };
      // R-MED-6: webhooks get the 30 s timeout (they may be slow) instead
      // of an unbounded fetch.
      let response: globalThis.Response;
      try {
        response = await fetchAllowlisted(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30000),
        });
      } catch (err: unknown) {
        if (isSsrfRefusal(err)) return res.status(400).json({ error: errMsg(err) });
        throw err;
      }
      void response.body?.cancel().catch(() => undefined);
      res.json({ success: response.ok, status: response.status });
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Execute Database / SQL Query (real persistent SQLite via node:sqlite)
  app.post('/api/tools/execute-sql-query', toAsyncHandler(async (req, res) => {
    try {
      // R3 S01 L-1 (carried): .nexus_local.db is one shared, unscoped
      // SQL store — any pairing could SELECT/wipe another's rows. Only
      // the owner may run SQL through this route.
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Running SQL queries belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const query = strVal(bodyRecord(req).query);
      if (!query) return res.status(400).json({ error: 'SQL query is required' });
      const result: unknown = await executeServerTool('cloudsql_execute_sql', { sql_statement: query });
      if (isRecord(result) && result.error) {
        return res.status(400).json(result);
      }
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // List Files
  app.get('/api/files/list', toAsyncHandler(async (req, res) => {
    interface FileTreeNode {
      name: string;
      path: string;
      type: 'directory' | 'file';
      children?: FileTreeNode[];
      truncated?: boolean;
    }
    try {
      // S18-H5: the file tree must never expose another pairing's work
      // or any key material — data/ is hidden entirely, secret files
      // are never named, and projects/ shows only the caller's own
      // session directories (unclaimed dirs belong to the owner).
      // Similar-bugs M1: the workspace-root tree itself is owner-only.
      // A non-owner caller that passes ?sessionId=<id> gets that one
      // session's project tree instead; without one the listing is
      // refused rather than enumerating the site's source tree.
      const owner = ownerKeyForPairing(resolvePairingId(req));
      // R2P3-S22-L3: entry + depth budgets — the walk used to recurse
      // the whole tree (Promise.all over every entry) with no cap, so
      // a huge imported tree made each call a full scan + giant JSON.
      // Every entry visited counts (synchronously, before any await,
      // so parallel branches cannot overshoot by more than their own
      // already-counted directories); past the budget the walk stops
      // and the response carries a truncated signal.
      const MAX_LIST_ENTRIES = 5000;
      const MAX_LIST_DEPTH = 32;
      let listEntries = 0;
      let listTruncated = false;
      const getFiles = async (dir: string, depth = 0): Promise<FileTreeNode[]> => {
        if (listEntries >= MAX_LIST_ENTRIES || depth > MAX_LIST_DEPTH) {
          listTruncated = true;
          return [];
        }
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const files = await Promise.all(entries.map(async (entry): Promise<FileTreeNode | null> => {
          listEntries += 1;
          if (listEntries > MAX_LIST_ENTRIES) {
            listTruncated = true;
            return null;
          }
          const resPath = path.resolve(dir, entry.name);
          const relativePath = path.relative(process.cwd(), resPath);
          if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') return null;
          if (relativePath === 'data' || relativePath.startsWith('data/')) return null;
          if (isForbiddenToolFile(relativePath)) return null;
          if (relativePath === 'projects' || relativePath.startsWith('projects/')) {
            const sessionId = relativePath.split('/')[1];
            // R1 L1: ownerMatches — an adopted owner pairing must see
            // legacy-owned projects in the tree, like the list routes.
            if (sessionId && !ownerMatches(getSessionOwner(sessionId) ?? 'legacy', owner)) return null;
          }
          if (entry.isDirectory()) {
            return { name: entry.name, path: relativePath, type: 'directory', children: await getFiles(resPath, depth + 1) };
          } else {
            return { name: entry.name, path: relativePath, type: 'file' };
          }
        }));
        return files.filter((f): f is FileTreeNode => f !== null);
      };
      if (!isOwnerKey(owner)) {
        const treeSessionId = queryStr(req.query.sessionId);
        if (!treeSessionId) {
          return res.status(403).json({ error: 'Access denied — the workspace file listing belongs to the owner; pass ?sessionId=... to list your project.' });
        }
        // Pass2 B01-L1: a GET never claims.
        if (!hasSessionAccessNoClaim(treeSessionId, owner)) {
          return res.status(403).json({ error: 'This project belongs to another browser.' });
        }
        const safeTreeSessionId = projectDirStem(treeSessionId);
        const treeProjectDir = path.resolve(process.cwd(), 'projects', safeTreeSessionId);
        try {
          const treeStat = await fs.stat(treeProjectDir);
          if (!treeStat.isDirectory()) {
            return res.status(404).json({ error: 'Project not found.' });
          }
        } catch {
          return res.status(404).json({ error: 'Project not found.' });
        }
        // R2P3-S22-L3: shared file-list bucket, after the gates.
        const fileListThrottleResult = fileListThrottleCheck(req);
        if (!fileListThrottleResult.allowed) {
          res.setHeader('Retry-After', String(fileListThrottleResult.retryAfterSeconds));
          return res.status(429).json({ error: 'Too many file listings — please wait a minute and try again.' });
        }
        const children = await getFiles(treeProjectDir);
        if (listTruncated) res.setHeader('X-File-List-Truncated', 'true');
        return res.json([{ name: safeTreeSessionId, path: `projects/${safeTreeSessionId}`, type: 'directory', children, ...(listTruncated ? { truncated: true } : {}) }]);
      }
      const fileListThrottleResult = fileListThrottleCheck(req);
      if (!fileListThrottleResult.allowed) {
        res.setHeader('Retry-After', String(fileListThrottleResult.retryAfterSeconds));
        return res.status(429).json({ error: 'Too many file listings — please wait a minute and try again.' });
      }
      const fileTree = await getFiles(process.cwd());
      if (listTruncated) res.setHeader('X-File-List-Truncated', 'true');
      res.json(fileTree);
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Coding Mode Skills & Tools Registry (including Function Calling schemas)
  // R2 MEMORY F8: the tools list is static — serialise it once, not on
  // every request (the tools are mapped per call, and /api/skills is polled).
  // R3 MEMORY L1: the SKILLS half was still re-serialised on every poll
  // (~593 KB of JSON at the time — live: +27 MB RSS after 30 polls).
  // The whole payload is now serialised ONCE into a Buffer and served
  // as-is; the registry is static for the life of the process, so the
  // cached bytes never go stale.
  let cachedSkillsPayload: Buffer | null = null;
  let cachedPublicSkillsPayload: Buffer | null = null;
  app.get('/api/skills', (req, res) => {
    // A01-L3: full registry + tool schemas are owner-only;
    // other callers get names/descriptions only.
    // Pass2 B01-L3/B21-M2: same URL, cookie-varying body — private
    // + Vary on BOTH branches, never public; non-owner payload cached.
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Vary', 'Cookie');
    if (!isOwnerRequest(req)) {
      cachedPublicSkillsPayload ??= Buffer.from(JSON.stringify({
        skills: CODING_SKILLS_REGISTRY.map((sk) => ({ name: sk.name, description: sk.description })),
        tools: serverTools.map((t) => ({ name: t.name, description: t.description })),
      }), 'utf-8');
      return res.type('application/json').send(cachedPublicSkillsPayload);
    }
    cachedSkillsPayload ??= Buffer.from(
      JSON.stringify({
        // Pass1 A21-M1: slim list (name/category/description); full
        // text is per-skill via /api/skills/:name.
        skills: CODING_SKILLS_REGISTRY.map(({ name, category, description }) => ({ name, category, description })),
        tools: serverTools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters || null,
        })),
      }),
      'utf-8',
    );
    res.type('application/json').send(cachedSkillsPayload);
  });

  app.get('/api/skills/:name', toAsyncHandler(async (req, res) => {
    if (!isOwnerRequest(req)) return res.status(403).json({ error: 'Skill details belong to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
    const skill = getSkillByName(req.params.name);
    if (!skill) return res.status(404).json({ error: 'Skill not found' });
    // C21-L2: detail is owner-only text — no-store so it cannot
    // outlive unpairing in a browser cache; ?offset= pages long skills.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Cookie');
    const offset = Number(req.query.offset) || 0;
    res.json(await inlineSkillFullText(skill, { offset }));
  }));

  // Code Execution Sandbox endpoint — owner-only (R1 C-3, same hole as
  // /api/tools/bash in a different shape: the snippet runs as a real
  // node/python/bash process with full filesystem access).
  app.post('/api/tools/sandbox', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Code execution is available only to the owner browser.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const body = bodyRecord(req);
      const language = strVal(body.language, 'javascript') || 'javascript';
      const code = strVal(body.code);
      const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 10000;
      if (!code.trim()) return res.status(400).json({ error: 'code is required' });
      const result = await runCodeInSandbox(language, code, timeoutMs);
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ success: false, error: errMsg(error) });
    }
  }));

  // Debugging & Error Analysis endpoint — R2 S01 H-5: the targetFile
  // preview used to read any named file (e.g. another pairing's
  // projects/<session>/index.html). A foreign project file is refused
  // here with a 403 before runDebugErrorAnalysis ever sees it (which
  // also guards the same path when the owner is threaded through).
  app.post('/api/tools/debug-analyze', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const errorMessage = typeof body.errorMessage === 'string' ? body.errorMessage : undefined;
      const errorLog = typeof body.errorLog === 'string' ? body.errorLog : undefined;
      const targetFile = typeof body.targetFile === 'string' ? body.targetFile : undefined;
      const filePath = typeof body.filePath === 'string' ? body.filePath : undefined;
      const target = targetFile || filePath;
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
      const owner = ownerKeyForPairing(resolvePairingId(req));
      // Audit #6 (H3 incomplete): the route never threaded a sessionId,
      // so the owner debugging via ToolsModal got the repo-root tsc
      // verdict. Accept sessionId, refuse a foreign session, and pass
      // it through so runDebugErrorAnalysis type-checks (and previews)
      // inside the caller's session project.
      if (sessionId && !ensureSessionAccess(sessionId, owner)) {
        return res.status(403).json({ error: 'Access denied — this project belongs to another browser.' });
      }
      let judgedTarget = target;
      if (target) {
        // R2P2-S22-M3: judge the CANONICAL path — a symlink inside the
        // caller's project pointing at data/ or a foreign project used
        // to pass on its lexical name, and the preview then read the
        // target. The canonical relative path is what gets analysed.
        const abs = canonicalizePath(path.resolve(process.cwd(), target));
        const rel = path.relative(process.cwd(), abs).replace(/\\/g, '/');
        if (!isPathInside(process.cwd(), abs) || isForbiddenToolFile(rel) || !isToolPathReadableByOwner(rel, owner)) {
          return res.status(403).json({ error: 'Access denied — this file belongs to another browser.' });
        }
        judgedTarget = rel;
      }
      const result = await runDebugErrorAnalysis(errorMessage || errorLog, judgedTarget, owner, { sessionId });
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // --- UltraWorkers & Claw Code Harness API Routes ---

  // Claw Doctor: Health check for environment, runtimes, port, memory, API keys
  // A20-H1: explicit GET+POST (was app.all — an unauthenticated OPTIONS
  // request used to execute this via the auth bypass).
  const clawDoctorHandler = toAsyncHandler(async (req: Request, res: Response) => {
    try {
      // R1 M3: owner-only like compile-project — it spawns `node -v`,
      // `python3 --version`, `git --version`, `npx tsx -v` (and
      // optionally fetches google.com) per call, with no throttle.
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Running the environment health check belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const source = req.method === 'POST' ? bodyRecord(req) : req.query;
      const runNetworkCheck = Boolean(source.runNetworkCheck);
      const result = await runClawDoctor(runNetworkCheck);
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  });
  app.get('/api/tools/claw-doctor', execThrottleGuard, clawDoctorHandler);
  app.post('/api/tools/claw-doctor', execThrottleGuard, clawDoctorHandler);

  // Claw Status: Harness runtime state & metrics (GET only)
  app.get('/api/tools/claw-status', toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) return res.status(403).json({ error: 'Claw status belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      const result = await getClawStatus();
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Claw ACP: Agent Client Protocol capabilities & handshake (GET+POST)
  const clawAcpHandler = (req: Request, res: Response): void => {
    try {
      const action = req.method === 'POST'
        ? (strVal(bodyRecord(req).action, 'status') || 'status')
        : (queryStr(req.query.action) || 'status');
      const result = getClawAcpInfo(action);
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  };
  app.get('/api/tools/claw-acp', execThrottleGuard, clawAcpHandler);
  app.post('/api/tools/claw-acp', execThrottleGuard, clawAcpHandler);

  // Claw Prompt: Direct task execution harness
  app.post('/api/tools/claw-prompt', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const prompt = strVal(body.prompt);
      const role = strVal(body.role, 'developer') || 'developer';
      const dryRun = Boolean(body.dryRun);
      if (!prompt.trim()) return res.status(400).json({ error: 'prompt is required' });
      const result = await runClawPrompt(prompt, role, dryRun);
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // OmO (oh-my-openagent): Multi-Agent Coordination (Architect -> Executor -> Reviewer)
  // R1 M3: owner-only — each call spends a real cheap-chain LLM call
  // (600 max tokens, 30 s timeout) with no throttle, so a looped call
  // burns shared quota; the sibling LLM/compute routes are owner-gated
  // for the same reason.
  app.post('/api/tools/omo-coordinate', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Running multi-agent coordination belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const body = bodyRecord(req);
      const task = strVal(body.task);
      const context = typeof body.context === 'string' ? body.context : undefined;
      const subAgents = Array.isArray(body.subAgents)
        ? body.subAgents.filter((s): s is string => typeof s === 'string')
        : undefined;
      if (!task.trim()) return res.status(400).json({ error: 'task is required' });
      const result = await runOmoCoordinate(task, context, subAgents);
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // OmX (oh-my-codex): Structured Execution Protocol
  app.post('/api/tools/omx-protocol', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      const body = bodyRecord(req);
      const goal = strVal(body.goal);
      const targetStack = typeof body.targetStack === 'string' ? body.targetStack : undefined;
      if (!goal.trim()) return res.status(400).json({ error: 'goal is required' });
      const result = await runOmxProtocol(goal, targetStack);
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // ClawHip: Event & Notification Router (GET+POST; was app.all — A20-H1)
  const clawHipHandler = (req: Request, res: Response): void => {
    try {
      // R2P2-S22-L7: the event buffer is process-global with no
      // pairing scoping — any pairing could list, emit into, and
      // clear every event. Owner-only, like claw-doctor/omo/lazycodex.
      if (!isOwnerRequest(req)) {
        res.status(403).json({ error: 'The ClawHip event router belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
        return;
      }
      const postBody = req.method === 'POST' ? bodyRecord(req) : null;
      const action = postBody ? (strVal(postBody.action, 'list') || 'list') : (queryStr(req.query.action) || 'list');
      const eventType = postBody ? (typeof postBody.eventType === 'string' ? postBody.eventType : undefined) : (queryStr(req.query.eventType) || undefined);
      const message = postBody ? (typeof postBody.message === 'string' ? postBody.message : undefined) : (queryStr(req.query.message) || undefined);
      const metadata = postBody ? postBody.metadata : req.query.metadata;
      const result = routeClawHipEvent(action, eventType, message, metadata);
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  };
  app.get('/api/tools/clawhip', execThrottleGuard, clawHipHandler);
  app.post('/api/tools/clawhip', execThrottleGuard, clawHipHandler);

  // Gajae-Code / LazyCodex: Autonomous Task Runner with compiler verification
  // R1 M3: owner-only like compile-project — it runs `npx tsc --noEmit`
  // as the server user, with no throttle.
  app.post('/api/tools/lazycodex', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Running LazyCodex belongs to the owner.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const body = bodyRecord(req);
      const task = strVal(body.task);
      const targetFiles = Array.isArray(body.targetFiles)
        ? body.targetFiles.filter((f): f is string => typeof f === 'string')
        : [];
      const maxIterations = typeof body.maxIterations === 'number' ? body.maxIterations : 3;
      if (!task.trim()) return res.status(400).json({ error: 'task is required' });
      const result = await runLazyCodex(task, targetFiles, maxIterations);
      res.json(result);
    } catch (error: unknown) {
      res.status(500).json({ error: errMsg(error) });
    }
  }));

  // Manage background tasks — R2 S01 M-5: tasks are stamped with the
  // spawning pairing (geminiService.ts); this route only ever lists or
  // touches the caller's own tasks — a foreign taskId reads as "not found".
  app.post('/api/tools/manage-task', (req, res) => {
    const body = bodyRecord(req);
    const rawAction = strVal(body.action, 'list');
    const action: 'list' | 'status' | 'kill' | 'send_input' =
      rawAction === 'status' || rawAction === 'kill' || rawAction === 'send_input' ? rawAction : 'list';
    const taskId = typeof body.taskId === 'string' ? body.taskId : undefined;
    const input = typeof body.input === 'string' ? body.input : undefined;
    res.json(manageBackgroundTask(action, taskId, input, ownerKeyForPairing(resolvePairingId(req))));
  });

  // Dual verification: compile + lint
  app.post('/api/tools/verify-build', execThrottleGuard, toAsyncHandler(async (req, res) => {
    try {
      // R2 C-1: this used to run `npm run build`, i.e. the "build" script
      // from package.json — writable by any pairing through file-write,
      // so the executed command was attacker-controlled. Owner-only like
      // bash/sandbox (R1 C-3), and the two fixed commands are run
      // directly instead of the package.json script (identical to what
      // "build" runs today: lint, then vite build), so a tampered
      // manifest can no longer redirect them. ToolsModal's Verify button
      // calls this from the owner browser, which stays working.
      if (!isOwnerRequest(req)) {
        return res.status(403).json({ error: 'Verifying the build is available only to the owner browser.', code: OWNER_PAIRING_REQUIRED_CODE });
      }
      const { stdout: lintOut } = await withHeavyChildSlot('tsc route', () => execPromise('npx tsc --noEmit', { cwd: process.cwd(), timeout: 180_000, env: tscChildEnv(), maxBuffer: 4 * 1024 * 1024 }));
      const { stdout: buildOut } = await withHeavyChildSlot('vite build route', () => execPromise('npx vite build', { cwd: process.cwd(), timeout: 300_000, env: projectScriptChildEnv(), maxBuffer: 4 * 1024 * 1024 }));
      res.json({ success: true, lintOutput: lintOut.trim() || 'No TypeScript errors', buildOutput: buildOut.trim() });
    } catch (error: unknown) {
      res.status(500).json({
        success: false,
        error: errMsg(error),
        output: strField(error, 'stdout') || strField(error, 'stderr') || '',
      });
    }
  }));

  // Background-job runner: a queued job runs the same orchestrated chat
  // with a fake Response that buffers SSE events. The job's chat history is
  // saved under its sessionId, so the user can reopen it like any chat.
  async function runJobTurn(job: Job): Promise<{ summary: string; previewUrl?: string; filesChanged?: string[]; tokenUsage?: Job['tokenUsage'] }> {
    // R2-P3-S07-H3: background work waits for the hydrate to SETTLE
    // (no request latency to protect) and fails closed — the job
    // stays queued — when it has not within the bound. The bounded
    // ensure timed out / cooled down and the revocation check below
    // then read a wiped registry as live.
    const [pairingHydrated, ownersHydrated] = await Promise.all([
      waitForPairingRegistryHydrated(),
      waitForSessionOwnersHydrated(),
    ]);
    if (!pairingHydrated || !ownersHydrated) {
      throw new JobDeferredError('Pairing registry hydrate has not settled yet.');
    }
    return new Promise((resolve, reject) => {
      // R2-P1-S07-H1: never run a job whose pairing was revoked after
      // the pump picked it up (defence in depth — the pump checks
      // first, but a revoke landing between pick-up and run must not
      // let the turn burn quota and write files).
      if (job.pairingId && isPairingRevoked(job.pairingId)) {
        reject(new Error('Job cancelled: the browser pairing that queued this job was revoked by the owner.'));
        return;
      }
      type FakeResListener = () => void;
      // R2-P1-S01-M4: each `text` event carries the FULL accumulated
      // preview text (cumulative snapshots, not deltas), so appending
      // every event garbled every job summary ("HHeHelHellHello…").
      // Keep only the latest event's value, capped; a `done` event's
      // fullText wins when one arrives. The old S5 comment claimed the
      // append was byte-identical to chunks.join('').slice(0, 2000);
      // that identity holds only for deltas.
      const SUMMARY_MAX_CHARS = 2000;
      let summary = '';
      let doneText: string | undefined;
      let previewUrl: string | undefined;
      let lastError: string | undefined;
      let finished = false;
      // R2-P2-S01-M6: safety timeout, mirroring runChatTurnAsText — a
      // turn hung inside a tool/verify/checkpoint save never reaches a
      // round boundary, so without this the single job pump blocked
      // forever and every queued job waited. On timeout the job cancel
      // flag is set (the turn stops at its next boundary) and the
      // runner rejects so the pump marks the job failed and moves on.
      // R2-P3-S01-M3: also force-finalise the stuck ActiveTurn — the
      // cancel flag alone never frees a hung turn's session, so the
      // next same-session job failed permanently at createActiveTurn
      // and the session stayed bricked until restart. The pump also
      // re-queues (never fails) a job whose session is still busy.
      // A09-M1: inactivity timeout, not wall-clock — progressing work
      // (any SSE event) resets it; only 30m with NO event force-finalizes.
      // Pump serialisation: runner does not settle until turn actually
      // ends or force-finalize + grace, so same-session work cannot overlap.
      const JOB_TURN_INACTIVITY_MS = 30 * 60 * 1000;
      let lastJobEventAt = Date.now();
      let jobTurnTimer: ReturnType<typeof setInterval> | undefined;
      let jobTimedOut = false;
      let releaseJobQuarantine: (() => void) | null = null;
      const armJobWatchdog = (): void => {
        jobTurnTimer = setInterval(() => {
          if (finished || jobTimedOut) return;
          if (Date.now() - lastJobEventAt < JOB_TURN_INACTIVITY_MS) return;
          // B04-H2: do NOT reject yet — the pump must not start the
          // next job while this zombie turn may still write files.
          // Cancel + force-finalize, then reject only when the turn
          // actually settles (fakeRes.end / handle catch below).
          jobTimedOut = true;
          if (jobTurnTimer) clearInterval(jobTurnTimer);
          cancelJobTurn(job.id);
          const timeoutError = `Job turn timed out after ${String(JOB_TURN_INACTIVITY_MS / 1000)}s without progress`;
          void forceFinalizeStuckTurn(job.sessionId, job.id, timeoutError).catch(() => undefined);
          // C04-M6: bounded grace — if the zombie still has not
          // settled in 5 min, quarantine its session (same-session
          // work re-queues) and reject so the single pump moves on
          // to other sessions instead of blocking forever.
          const grace = setTimeout(() => {
            if (finished) return;
            finished = true;
            releaseJobQuarantine = quarantineTurnSession(job.sessionId);
            console.error(`[jobs] Job ${job.id} turn still hung 5m after force-finalize — session quarantined, pump released.`);
            reject(new Error(timeoutError));
          }, 5 * 60_000);
          grace.unref?.();
        }, 30_000);
        jobTurnTimer.unref?.();
      };
      armJobWatchdog();
      const noteJobProgress = (): void => { lastJobEventAt = Date.now(); };
      const fakeRes: OrchestratedChatResponse & { _handlers: Record<string, FakeResListener[]> } = {
        setHeader() {},
        // Stop fix (2026-11-29): handleOrchestratedChat registers
        // res.on('finish') / res.on('close') (and res.once('close')
        // elsewhere), but this fake Response had neither — so EVERY
        // background job died instantly with "res.on is not a function"
        // and no job ever ran. A job has no client connection, so these
        // are recorded no-ops; end() fires 'finish' like a real Response
        // so the orchestrator's heartbeat is cleared and a completed job
        // is never marked cancelled by its own 'close'.
        _handlers: {},
        on(event: string, fn: FakeResListener) {
          const existing = this._handlers[event] as FakeResListener[] | undefined;
          if (existing) existing.push(fn);
          else this._handlers[event] = [fn];
          return this;
        },
        once(event: string, fn: FakeResListener) {
          const existing = this._handlers[event] as FakeResListener[] | undefined;
          if (existing) existing.push(fn);
          else this._handlers[event] = [fn];
          return this;
        },
        write(chunk: string) {
          noteJobProgress();
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            try {
              const ev: unknown = JSON.parse(line.slice(6));
              if (!isRecord(ev)) continue;
              if (ev.type === 'text' && typeof ev.text === 'string' && ev.text) {
                // Cumulative snapshot: replace, do not append (R2-P1-S01-M4).
                summary = ev.text.slice(0, SUMMARY_MAX_CHARS);
              }
              if (ev.type === 'done' && typeof ev.fullText === 'string' && ev.fullText) {
                doneText = ev.fullText.slice(0, SUMMARY_MAX_CHARS);
              }
              if (ev.type === 'error' && ev.error !== undefined) lastError = errMsg(ev.error, '');
              if (ev.type === 'preview_ready' && typeof ev.url === 'string' && ev.url) previewUrl = ev.url;
            } catch { /* ignore malformed SSE lines */ }
          }
        },
        end() {
          if (finished) return;
          finished = true;
          if (jobTimedOut) {
            if (jobTurnTimer) clearInterval(jobTurnTimer);
            reject(new Error(`Job turn timed out after ${String(JOB_TURN_INACTIVITY_MS / 1000)}s without progress`));
            return;
          }
          if (jobTurnTimer) clearInterval(jobTurnTimer);
          const finishHandlers = this._handlers.finish as FakeResListener[] | undefined;
          for (const fn of finishHandlers ?? []) {
            try { fn(); } catch { /* ignore */ }
          }
          // FIX (2026-11-27): a turn that ended with an error event (e.g.
          // every LLM key failed) used to resolve as "done" with the
          // meaningless summary "Job finished.". An errored turn is a
          // FAILED job, with the error as the reason.
          if (lastError) {
            reject(new Error(lastError.slice(0, 500)));
            return;
          }
          // Feature 2 — task history: attach the turn's files + tokens.
          // Both are read back from the per-session ledgers the turn
          // recorded just before res.end() (usage via recordTurnUsage,
          // files via the turn checkpoint). The startedAt/endedAt guards
          // reject a stale record from an earlier turn in this session —
          // a turn that threw out of the loop records nothing at all, so
          // a failed job simply has no files/tokens.
          const since = job.startedAt || 0;
          const lastUsage = lastTurnUsage(job.sessionId);
          const lastFiles = getLastTurnFiles(job.sessionId);
          const tokenUsage = lastUsage && lastUsage.startedAt >= since
            ? {
                promptTokens: lastUsage.totals.promptTokens,
                completionTokens: lastUsage.totals.completionTokens,
                byAgent: byAgentPromptCompletion(lastUsage.totals),
              }
            : undefined;
          const filesChanged = lastFiles && lastFiles.endedAt >= since ? lastFiles.filesChanged : undefined;
          resolve({ summary: (doneText ?? summary) || 'Job finished.', previewUrl, filesChanged, tokenUsage });
        },
      };
      // S18-H9: the job's turn runs with the pairing that queued it
      // (its GitHub token + its memory + its session) — a job queued by
      // one pairing must never run with another pairing's identity. Jobs
      // queued before pairing stamps existed run as the legacy owner.
      // Job-turn identity (slice B/C): pass the uid verified at queue
      // time (job.googleSub) so the headless turn still acts as the
      // queuing account even after the user re-signed-in under a new
      // pairing — there is no live token and no request cookie at run
      // time. Null for jobs queued without a verified token.
      handleOrchestratedChat({ messages: [{ role: 'user', parts: [{ text: job.prompt }] }], sessionId: job.sessionId, pairingId: job.pairingId ?? null, googleSub: job.googleSub ?? null, jobId: job.id }, fakeRes).then(() => {
        releaseJobQuarantine?.(); releaseJobQuarantine = null;
        // Turn settled without end() (e.g. pre-registration throw path
        // resolved) — a timed-out zombie rejects here, freeing the pump.
        if (jobTimedOut && !finished) {
          finished = true;
          if (jobTurnTimer) clearInterval(jobTurnTimer);
          reject(new Error(`Job turn timed out after ${String(JOB_TURN_INACTIVITY_MS / 1000)}s without progress`));
        }
      }).catch((e: unknown) => {
        releaseJobQuarantine?.(); releaseJobQuarantine = null;
        if (!finished) { finished = true; if (jobTurnTimer) clearInterval(jobTurnTimer); reject(jobTimedOut ? new Error(`Job turn timed out after ${String(JOB_TURN_INACTIVITY_MS / 1000)}s without progress`) : (e instanceof Error ? e : new Error(errMsg(e)))); }
      });
    });
  }

  // D10: unknown /api/* paths must get a JSON 404 — registered BEFORE
  // the Vite middleware / SPA catch-all below, which would otherwise
  // answer them with index.html (200 + HTML for a mistyped API route).
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  // D11: fail loudly at startup when the production build is missing —
  // otherwise the SPA catch-all serves nothing and /api/health reports
  // 'degraded' with no error in the log.
  // A15-M1: fail closed. Production static serving is the default
  // whenever a built dist/ exists; the Vite dev middleware (unbuilt
  // source + HMR) requires an EXPLICIT NODE_ENV=development. A
  // hand-created/mirrored service missing NODE_ENV therefore serves
  // the built app instead of silently becoming a public dev server.
  let distExists = false;
  try {
    await fs.access(path.join(process.cwd(), 'dist', 'index.html'));
    distExists = true;
  } catch { /* no build yet */ }
  // Pass3 C01-L6: a deployed host never runs the Vite dev server,
  // even with NODE_ENV=development set by mistake.
  const serveProduction = process.env.NODE_ENV === 'production'
    || isDeployedEnvironment()
    || (process.env.NODE_ENV !== 'development' && distExists);
  if (serveProduction && !distExists && isDeployedEnvironment()) {
    console.error('[startup] FATAL: deployed environment but dist/index.html is missing — refusing to fall back to the Vite dev server.');
    throw new Error('dist/index.html is missing on a deployed host');
  }
  if (process.env.NODE_ENV === 'production' && !distExists) {
    console.error('[startup] FATAL: dist/index.html is missing — the frontend build did not produce output. Refusing to start (run `npm run build` first).');
    throw new Error('dist/index.html is missing');
  }

  // Vite Middleware — dynamic import only: vite (~25 MB RSS) must not
  // load at boot in production, where this branch never runs (RAM S01).
  if (!serveProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    // Pass2 B28-H4: dist static + gzip + catch-all were the only
    // unthrottled surface — same static bucket as /projects.
    app.use(staticThrottleGuard);
    // Pass3 C28-H1: dist egress gets the byte budget too (was
    // request-count only — unthrottled bundle bytes).
    app.use(staticByteBudgetGuard);
    // RAM S13 (R11 F6): hashed /assets/* immutable 1y; index.html /
    // sw.js / manifest no-cache (see staticCacheHeaders.ts).
    // A14-L1: gzip text assets (no compression middleware before).
    // Union B28-H4/B14-M2: throttled (above) + precompressed cache
    // bounded 8 MB total, ETag/304, stat revalidated every 30 s.
    const gzipCache = new Map<string, { etag: string; mtimeMs: number; size: number; checkedAt: number; body: Buffer }>();
    const gzipInflight = new Map<string, Promise<Buffer>>();
    let gzipCacheBytes = 0;
    app.use((req, res, next) => {
      // C15-L7: Range requests fall through to express.static
      // (which answers 206/Content-Range) instead of a full 200
      // gzip body that wastes metered bytes. C14-L1: q=0 honoured.
      if (req.method !== 'GET' || req.headers.range || !acceptsGzip(req.headers['accept-encoding'])) { next(); return; }
      // B15-L5: no .map (sourcemaps must not be served if a future
      // build emits them into dist).
      if (!/\.(?:js|css|html|json|svg|txt)$/.test(req.path)) { next(); return; }
      const filePath = path.join(distPath, req.path === '/' ? 'index.html' : req.path);
      if (!filePath.startsWith(distPath + path.sep)) { next(); return; }
      const cached0 = gzipCache.get(filePath);
      const nowMs = Date.now();
      let st: { isFile: () => boolean; size: number; mtimeMs: number } | null = null;
      if (!cached0 || nowMs - cached0.checkedAt > 30_000) {
        try { st = statSync(filePath); } catch { next(); return; }
        if (!st.isFile() || st.size < 1024) { next(); return; }
        if (cached0 && cached0.etag === distFileEtag(st.size, st.mtimeMs)) cached0.checkedAt = nowMs;
      }
      const size = st?.size ?? cached0!.size;
      const mtimeMs = st?.mtimeMs ?? cached0!.mtimeMs;
      const etag = distFileEtag(size, mtimeMs);
      const types: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml', '.txt': 'text/plain' };
      res.setHeader('ETag', etag);
      res.setHeader('Last-Modified', new Date(mtimeMs).toUTCString());
      distStaticSetHeaders(distPath)(res, filePath);
      if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', NO_CACHE_CONTROL);
      if (distNotModified(req.headers, size, mtimeMs)) { res.status(304).end(); return; }
      res.setHeader('Content-Type', types[path.extname(filePath)] ?? 'application/octet-stream');
      res.setHeader('Content-Encoding', 'gzip');
      appendVary(res, 'Accept-Encoding');
      const cached = gzipCache.get(filePath);
      if (cached && cached.etag === etag) {
        // C14-L1: touch-on-hit LRU.
        gzipCache.delete(filePath); gzipCache.set(filePath, cached);
        res.setHeader('Content-Length', String(cached.body.length));
        res.end(cached.body);
        return;
      }
      if (st && st.size <= 2 * 1024 * 1024) {
        // C14-L1: async gzip + in-flight dedupe (N cold hits, one gzip).
        const inflight = gzipInflight.get(filePath);
        const job = inflight ?? (async (): Promise<Buffer> => {
          const raw = await fs.readFile(filePath);
          return gzipPromise(raw);
        })();
        if (!inflight) {
          gzipInflight.set(filePath, job);
          void job.catch(() => undefined).finally(() => gzipInflight.delete(filePath));
        }
        void job.then((body) => {
          if (res.writableEnded) return;
          const cur = gzipCache.get(filePath);
          if (!cur || cur.etag !== etag) {
            if (cur) { gzipCacheBytes -= cur.body.length; gzipCache.delete(filePath); }
            while (gzipCacheBytes + body.length > 8 * 1024 * 1024 && gzipCache.size > 0) {
              const oldest = gzipCache.keys().next().value as string;
              gzipCacheBytes -= gzipCache.get(oldest)?.body.length ?? 0;
              gzipCache.delete(oldest);
            }
            if (body.length <= 8 * 1024 * 1024) {
              gzipCache.set(filePath, { etag, mtimeMs, size, checkedAt: nowMs, body });
              gzipCacheBytes += body.length;
            }
          }
          res.setHeader('Content-Length', String(body.length));
          res.end(body);
        }).catch(() => { if (!res.headersSent) next(); });
        return;
      }
      const srcStream = createReadStream(filePath);
      const gzStream = createGzip();
      srcStream.on('error', () => { gzStream.destroy(); if (!res.headersSent) next(); else res.destroy(); });
      gzStream.on('error', () => { srcStream.destroy(); res.destroy(); });
      res.on('close', () => { srcStream.destroy(); gzStream.destroy(); });
      srcStream.pipe(gzStream).pipe(res);
    });
    app.use(express.static(distPath, { setHeaders: distStaticSetHeaders(distPath) }));
    app.get('*', (req, res) => {
      // A missing asset must 404, not return SPA HTML 200 (stale tab
      // after a deploy would load index.html as its JS bundle).
      if (isMissingStaticAssetPath(req.path)) {
        res.status(404).send('Not found');
        return;
      }
      res.sendFile(path.join(distPath, 'index.html'), { headers: { 'Cache-Control': NO_CACHE_CONTROL } });
    });
  }

  // D11: final error middleware — logs the error and returns JSON for
  // /api/* (instead of Express's default HTML error page).
  const apiErrorLog = api5xxLog; // Pass3 C28-L5: one shared limiter
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    apiErrorLog(`[api-error] ${req.method} ${req.path} ${scrubKeyMaterial(errMsg(err))}`);
    if (res.headersSent) { next(err); return; }
    // R2 obs-1: body-parser errors carry their own status (413 entity
    // too large, 400 malformed JSON) — the old code answered 500 for
    // all of them. Honour the error's status when it is a valid HTTP
    // error status; anything else stays 500.
    const rawStatus = errNum(err, 'status') ?? errNum(err, 'statusCode');
    const status = rawStatus !== undefined && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
    if (req.path.startsWith('/api')) {
      // R5 M1: a route that throws provider error text used to reach the
      // client verbatim here. Scrub at this client-facing boundary only —
      // errMsg itself stays raw because callers also use it for
      // server-side classification (e.g. the /Viewport must be/ check).
      return res.status(status).json({ error: scrubKeyMaterial(errMsg(err, 'Internal server error')) });
    }
    return res.status(status).send('Internal server error');
  });

  // Startup: live model catalog, Nexus scheduler (reminders/watches),
  // background-job worker.
  // D12: the catalog refresh does network fetches — race it against a
  // ~25 s timeout so a hung refresh can never block listen() forever.
  // The refresh keeps running in the background when it times out.
  const catalogPromise = initModelChain();
  catalogPromise.catch((e: unknown) => { console.error('[startup] Model catalog refresh failed:', e); });
  const catalogReady = await Promise.race([
    catalogPromise.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => { resolve(false); }, 25000)),
  ]);
  if (catalogReady) {
    console.log(`[startup] Model catalog ready: ${String(catalogStatus().total)} models`);
  } else {
    console.log('[startup] Model catalog refresh timed out after 25 s — starting with persisted/empty catalog.');
  }
  // Boot self-check (2026-12-06): the per-login Firestore pool is the
  // only key source left (env keys deleted, data/ wiped on redeploy).
  // Log whether it is reachable at boot so a later "no API key added"
  // is pinnable from the Render log as a boot problem vs. a turn-time
  // read failure. A false here means signed-in turns will see no keys
  // until the store recovers.
  console.log(`[startup] Per-login key pool store available: ${String(isPoolStoreAvailable())}`);
  // Boot probe (slice A helper, wired by slice C): isPoolStoreAvailable
  // is config-presence only — this probe is the real reachability
  // check (one short-timeout nexus_users limit-1 read). A false here
  // means signed-in turns will see no keys until the store recovers.
  console.log(`[startup] Per-login key pool store reachable: ${String(await probeKeyPoolStore())}`);
  // R4 S03-H1/H2/M5 + R2-P2-S07-H1 (incl. the merged S22-M5): hydrate
  // the durable registries (cookie-store claims, session owners,
  // pairings, live-session owners) from Firestore BEFORE listen() and
  // before the job worker / interrupted-turn resume start — after a
  // redeploy the first request must see the Firestore records, not a
  // wiped data/ dir, and the pump/resume revocation checks must not
  // run against an unhydrated registry (a revoked pairing's queued or
  // interrupted work re-drove after restart whenever the hydrate lost
  // the race). Bounded (15 s) and never throws: a Firestore outage
  // degrades to the file fallback for this boot, and the cookie
  // routes / live routes / pairing routes / /api middleware /
  // /projects middleware retry the hydrate lazily on first touch
  // (S07-H1). If the bound expires with a hydrate still in flight,
  // runJobTurn and the resume wrapper below re-await the ensures
  // (bounded, cooled down) before their revocation checks.
  // R2-P3-S07-L2: the pairing cap prune must never evict a pairing
  // still referenced by sessions, live jobs, cookie claims or live
  // sessions (its data would stay usable while its record — the
  // owner's revoke/adopt handle — vanished).
  setPairingReferenceProvider(() => new Set([
    ...listSessionOwnerKeys(),
    ...referencedJobPairingIds(),
    ...listCookieStoreClaimOwners(),
    ...listLiveSessionOwnerKeys(),
  ]));
  // R2-P3-S07-H3: when the pairing hydrate first settles, stop any
  // work started in the window under a pairing the cloud record
  // says is revoked (turns/jobs/voice/screencast + cookie claims).
  onPairingRegistryHydrated(() => {
    for (const revokedId of listRevokedPairingIds()) {
      const revokedOwner = ownerKeyForPairing(revokedId);
      try { cancelTurnsForOwner(revokedOwner); } catch { /* best-effort */ }
      void cancelJobsForPairing(revokedId)
        .then(({ working }) => { for (const jobId of working) cancelJobTurn(jobId); })
        .catch(() => undefined);
      closeVoiceLiveSessionsForOwner(revokedOwner).catch(() => undefined);
      try { closeLiveScreencastsForOwner(revokedOwner); } catch { /* best-effort */ }
      try { closeLiveSseStreamsForOwner(revokedOwner); } catch { /* best-effort */ }
      try { unregisterLiveTabsForOwner(revokedOwner); } catch { /* best-effort */ }
      void (async () => {
        await ensureCookieStoreClaimsReady();
        let released = false;
        for (const store of ['google', 'site'] as const) {
          if (getCookieStoreOwner(store) === revokedOwner) {
            releaseCookieStoreOwner(store);
            released = true;
          }
        }
        if (released) await flushCookieStoreClaimsToCloud();
      })().catch(() => undefined);
    }
  });
  await initFileStoreMirrors(); // A20-H5 restore file stores before registries/jobs load
  await initDurableRegistries();
  // FreeAI free tier (S3): hydrate persisted daily counters from
  // the Firestore mirror in the background; the chat route awaits
  // the same promise before admission, so a slow hydrate delays
  // only the first free turn, never boot or the owner path.
  validateFreeProviderRegistryAtBoot();
  // Boot warm-up: discover configured free lanes once (bounded,
  // fire-and-forget) so first visitor turns skip discovery lag.
  if (freeTierEnabled()) void warmUpFreeLanesDiscovery().catch(() => undefined);
  if (freeTierEnabled()) void ensureFreeTierCapsReady();

  wireNexusScheduler();
  startJobWorker(runJobTurn);
  // R2-P3-S07-H3: resumeInterruptedChatTurns itself waits for the
  // registries to settle and fails closed (checkpoints stay
  // interrupted) when they have not.
  void resumeInterruptedChatTurns().catch((e: unknown) => {
    console.error('[turnState] Failed to resume interrupted turns:', e);
  });

  // Slice B: install the Firestore mirror for turn checkpoints, so a
  // re-attaching client finds a running/finished turn after a
  // restart/redeploy (disk data/ is ephemeral). Never throws; without
  // cloud configured the disk checkpoint stays the only copy.
  initDurableTurnStore();
  // R2-P1-S10-L2: restore deploy jobs persisted before a restart/
  // redeploy, so a polling UI finds the job instead of a 404 and the
  // guard for a still-running deploy survives the restart.
  // Best-effort and never throws; without cloud configured the disk
  // copy is the only source.
  // R2-P2-S10-M2: AWAITED before listen() (like initDurableRegistries
  // above) — the old fire-and-forget let a deploy POST/GET landing
  // before the restore finished see an empty guard/map: a 404 for a
  // job that exists, or a duplicate deploy started before the guard
  // was re-hydrated.
  try {
    await restoreDeployJobs();
  } catch (e: unknown) {
    console.error('[startup] Failed to restore deploy jobs:', e);
  }
  // Best-effort prune of old terminal turn docs (7 d default) so the
  // serverState collection does not grow one doc per session forever.
  // Running turns and fresh terminal turns are never touched.
  void pruneDurableTurnCheckpoints().catch(() => {});
  // S5 (memory fix): same prune for the disk cache
  // (data/turn-checkpoints/, one JSON file per session) — the cloud
  // prune above never touched it, so the dir grew forever. Runs after
  // boot resume (above) has already read the running checkpoints.
  // data/chats/ (user data) is never pruned.
  void pruneDiskTurnCheckpoints().catch(() => {});

  // D9: log memory at boot so an OOM on Render free (512 MB) can be
  // diagnosed from the log (NODE_OPTIONS caps old-space at 256 MB).
  const bootMem = process.memoryUsage();
  console.log(`[startup] memory rss=${String(Math.round(bootMem.rss / 1048576))} MB heapUsed=${String(Math.round(bootMem.heapUsed / 1048576))} MB heapTotal=${String(Math.round(bootMem.heapTotal / 1048576))} MB (Render limit 512 MB)`);
  // Memory-fix round S1 (2026-12-10, R4 §3.2): log the heap limits once
  // at boot — heap_size_limit AND the old-space ceiling the process
  // actually dies at — so a reader never mistakes the ~448 MB
  // heap_size_limit for survivable headroom under --max-old-space-size=256.
  console.log(`[startup] heap limits ${heapLimitsSummary()}`);

  // BVF plan §5 step 5 (2026-12-06): 60 s periodic memory sample, so a
  // slow leak or a spike between turns is visible in the Render log
  // even when no turn is running. Unref'd — it never keeps the process
  // alive on its own. The 04:08 double-break + proxy 502 left no
  // memory evidence; this is what makes the next one diagnosable.
  // Memory-fix round S1: pass the running-turn ids so a sample over
  // 200 MB heapUsed names the live turns (R2 §3.7).
  startMemorySampler(undefined, listRunningTurnIds);

  // D8: HTTP server errors must be logged, not crash silently.
  httpServer.on('error', (err) => {
    console.error('[server] HTTP server error:', err);
  });

  // D8: graceful shutdown — stop accepting connections, flush pending
  // saves, then exit. Render sends SIGTERM on redeploy/sleep.
  const gracefulShutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    // A09-M6: stop new background work first, close listener early.
    try { stopJobWorker(); } catch { /* ignore */ }
    try { stopDetachedAdmission(); } catch { /* ignore */ }
    // C09-M4 (F3a slice): gate every producer this group owns BEFORE
    // flushing, so no browse/deploy/daemon write lands after its
    // final flush snapshot.
    try { stopBrowseJobRecording(); } catch { /* ignore */ }
    try { stopDeployProducers(); } catch { /* ignore */ }
    try { stopBackgroundTaskSpawns(); } catch { /* ignore */ }
    const shutdownStartedAt = Date.now();
    // BVF plan §5 step 5: memory snapshot on SIGTERM/SIGINT — Render
    // sends SIGTERM on redeploy/sleep AND on OOM-kill restart, so this
    // line is what distinguishes a clean shutdown from a kill at the
    // memory limit in the log.
    console.log(`[shutdown] ${signal} received — stopping... ${formatMemoryUsage()}`);
    // ERR-M1: arm the forced-exit timer FIRST — a hung cleanup used to
    // block shutdown forever, because the timer was only armed after
    // the two awaits below. Each cleanup is also raced against the
    // grace period so a stuck flush cannot outlive it.
    const forcedExit = setTimeout(() => {
      console.error('[shutdown] Forced exit after 10 s grace.');
      // R2-P1-S14-L8: a turn may have cached a build during the grace
      // window (after the earlier flush) — flush once more before
      // exiting, but never let the flush delay the exit by more than
      // 2 s.
      void Promise.race([
        flushBuildCache().catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]).finally(() => process.exit(0));
    }, 10000);
    forcedExit.unref();
    // Pass2 B01-L5: unique sentinel — a void flush resolving
    // undefined used to read as a timeout and log a false failure.
    const SHUTDOWN_TIMEOUT = Symbol('shutdown-timeout');
    // Pass3 merge (C01-M8 + C09-M4 + C20-H4): ONE global 9 s deadline
    // budgeted per phase; final phase reserved for file-store
    // mirrors. Three phases post-F3a (mirrors share phase 2).
    const shutdownDeadline = shutdownStartedAt + 9000;
    const phaseBudgetsMs = [2500, 4500, 1500];
    let phaseDeadline = shutdownDeadline;
    const withTimeout = async <T>(p: Promise<T>, label: string): Promise<T | typeof SHUTDOWN_TIMEOUT> => {
      let timer: NodeJS.Timeout | undefined;
      const budget = Math.max(100, Math.min(phaseDeadline, shutdownDeadline) - Date.now());
      try {
        return await Promise.race([
          p,
          new Promise<typeof SHUTDOWN_TIMEOUT>((resolve) => {
            timer = setTimeout(() => {
              console.error(`[shutdown] ${label} timed out after ${String(budget)}ms — continuing shutdown.`);
              resolve(SHUTDOWN_TIMEOUT);
            }, budget);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    // B20-H6: ordered flush — (1) stop producers, (2) file-writing
    // queues, (3) registry/cloud mirrors, (4) file-store mirrors
    // LAST so they capture the final on-disk state (they used to race
    // the writers they mirror). Each phase parallel under the same
    // per-flush timeout; failures logged, never blocking exit.
    httpServer.close(() => console.log('[shutdown] HTTP server closed.'));
    // Pass3 C01-M8: drop idle keep-alive sockets at once; the
    // revocation middleware refuses new /api work on live ones.
    try { httpServer.closeIdleConnections(); } catch { /* older Node */ }
    const phases: Array<Array<[string, () => Promise<unknown>]>> = [
      [
        ['voice live sessions', () => closeAllVoiceLiveSessions()],
        ['MCP servers', () => getMcpManager().closeAll()],
        ['nexus scheduler', () => stopNexusSchedulerAndFlush()],
        ['background daemons', () => stopAllBackgroundTasks(2000)],
        // C20-H4: stop turn producers in phase 1 so they cannot keep
        // writing after their flush phase ran.
        ['live turns', async () => { for (const id of listRunningTurnSessionIds()) { try { cancelTurn(id); } catch { /* ignore */ } } }],
      ],
      [
        ['nexus store', () => flushStoreSave()],
        ['persisted usage', () => flushPersistedUsage()],
        ['build cache', () => flushBuildCache()],
        ['direct cache', () => flushDirectCache()],
        ['free tier', () => flushFreeTierCaps()],
        ['turn checkpoints (disk+cloud)', () => flushTurnCheckpointWrites()],
        ['secrets', () => flushSecretsWrites()],
        ['key state', () => flushKeyStateWrites()],
        ['sticky key', () => flushStickyKeyId()],
        ['lessons', () => flushLessonsWrites()],
        ['persona', () => flushPersonaWrites()],
        ['memory', () => flushMemoryWrites()],
        ['router usage', () => flushRouterUsage()],
        ['deploy job persists', () => flushDeployJobPersists(5000)],
        // C09-M4: registry/cloud mirrors run in the SAME parallel
        // phase (producers already gated above) so jobs/browse
        // mirrors cannot starve behind a sequential phase boundary.
        ['pairing registry', () => flushPairingRegistryToCloud()],
        ['session owners', () => flushSessionOwnersToCloud()],
        ['cookie claims', () => flushCookieStoreClaimsToCloud()],
        ['live session owners', () => flushLiveSessionOwnersToCloud()],
        ['jobs mirror', () => flushJobsToCloud(5000)],
        ['browse jobs mirror', () => flushBrowseJobsToCloud(5000)],
      ],
      [
        ['file store mirrors', () => flushFileStoreMirrors()],
      ],
    ];
    for (let pi = 0; pi < phases.length; pi++) {
      const phase = phases[pi];
      phaseDeadline = Math.min(shutdownDeadline, Date.now() + (phaseBudgetsMs[pi] ?? 1500));
      const results = await Promise.allSettled(phase.map(async ([label, fn]) => {
        const r = await withTimeout(fn(), label);
        if (r === SHUTDOWN_TIMEOUT) throw new Error('timed out');
        // C20-H4: inspect flush statuses — 'failed'/'timed-out'/'gated'
        // and non-empty failure lists are logged, never silent.
        if (typeof r === 'string' && r !== 'saved' && r !== 'idle') {
          console.error(`[shutdown] flush ${label} finished with status: ${r}`);
        }
        if (Array.isArray(r) && r.length > 0) {
          console.error(`[shutdown] flush ${label} failed for: ${r.join(', ')}`);
        }
        return label;
      }));
      results.forEach((r, i) => {
        if (r.status === 'rejected') console.error(`[shutdown] flush did not complete: ${phase[i][0]}`, r.reason instanceof Error ? r.reason.message : '');
      });
    }
    process.exit(0);
  };
  process.once('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => void gracefulShutdown('SIGINT'));

  // Slice B — voice Live proxy: WS /api/voice/live on this same server
  // (works in dev with Vite middlewareMode + HMR and in prod behind
  // express.static). The server holds the Gemini Live socket; keys never
  // go to the browser. Mounted before listen() so upgrades are accepted
  // from the first connection.
  // Live-call execution (2026-12-03): a spoken turn runs the exact
  // typed-message path (voiceTaskBridge.ts) — a spoken "build me a
  // website" builds, a spoken "open the browser and do X" drives the
  // browser — and the result is spoken back into the call.
  attachVoiceLive(httpServer, {
    executeTurn: createVoiceTurnExecutor(),
    // Free tier: no live-call model use (R04 §5) — a keyless
    // free-tier caller is refused at the WS upgrade, before any
    // Gemini Live key is touched or spoken turn can run.
    freeTierVoiceGate: (upgradeReq) => voiceCallerGated(upgradeReq),
  });

  // Browser parity Phase 1b — live screencast WS proxy: WS
  // /api/browser/live/stream-ws on this same server. The server holds the
  // worker WS (key server-side); the Browser tab gets change-driven
  // frames instead of 600 ms polling, with SSE fallback when the WS is
  // down. Mounted before listen() like the voice proxy.
  attachLiveScreencast(httpServer, {
    // Pass2 B07-L2: same own-key gate as the HTTP live routes.
    ownKeyGate: async (upgradeReq) => {
      if (isOwnerRequest(upgradeReq)) return false;
      const verdict = await ownKeyGateVerdict(upgradeReq);
      if (verdict === 'unknown') throw new Error('live gate eligibility unknown');
      return verdict === 'deny';
    },
  });
  // Pass3 C01-H1: unknown-path upgrades are destroyed, not hung.
  attachUnknownUpgradeFallback(httpServer);

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${String(PORT)}`);
  });

  // R4 S03-M5: re-adopt surviving worker sessions in the background
  // (the map is already hydrated, so the gates work immediately —
  // this only drops records for sessions the worker says are gone and
  // frees their cap slots). Best-effort: a sleeping worker reads
  // 'unknown' and keeps every record, never orphans a live tab.
  void readoptLiveSessions()
    .then(({ kept, dropped }) => {
      if (kept > 0 || dropped > 0) {
        console.log(`[startup] Live sessions re-adopted after restart: ${String(kept)} kept, ${String(dropped)} gone.`);
      }
    })
    .catch(() => {
      /* best-effort — the hydrated map still serves the gates */
    });
}

// D8: never let an unhandled rejection / uncaught exception die silently.
// ERR-M5: log first, then exit(1) — a process that keeps serving after a
// fatal process error is in an unknown state (a half-dead server that
// still accepts turns is worse than a clean restart).
process.on('unhandledRejection', (reason) => {
  // ERR-M2 + ERR-M5: scrub the reason, then exit — a process that
  // keeps serving after an unhandled rejection is in an unknown state.
  // BVF plan §5 step 5: memory snapshot on crash, for the same reason
  // as the SIGTERM line above — a heap-OOM crash must be recognizable.
  installConsoleScrub();
  console.error('[unhandledRejection]', scrubbedErrorText(reason), formatMemoryUsage());
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  // ERR-M2 + ERR-M5: scrub, then exit — same unknown-state rule.
  installConsoleScrub();
  console.error('[uncaughtException]', scrubbedErrorText(err), formatMemoryUsage());
  process.exit(1);
});

// Phase 4A: only boot the HTTP server when this file is the entry point
// (`npx tsx server.ts` — the dev/start script). Importing server.ts must
// not bind a port or start Vite: the failover proof imports
// verifyNewSecretsKeys / verifyRouterKey from here, and any other
// importer must not get a running server as a side effect.
const isMainModule = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMainModule) {
  startServer().catch((err: unknown) => {
    console.error('[startup] Fatal server error:', scrubKeyMaterial(errMsg(err)), formatMemoryUsage());
    process.exit(1);
  });
}
