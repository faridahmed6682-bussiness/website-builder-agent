// Nexus-ai6 tools, re-implemented in TypeScript for the Node service.
// Port of Nexus-ai6 (Kotlin/Android) tool behaviour — no Kotlin code copied.
// Free-only; no secrets in code (env vars / the encrypted GitHub store only).
// Every tool here is registered in `nexusTools` with a working implementation.
// Tool results are capped by the orchestrator (3000 chars) like Nexus-ai6's
// TOOL_RESULT_MAX_CHARS. Data catalogs live in server/nexusData/ (extracted
// mechanically from the Kotlin sources — see /tmp/extract-nexus-data.py).
import { Type, type FunctionDeclaration } from '@google/genai';
import { execFile } from 'child_process';
import { promisify } from 'util';
const execFilePromise = promisify(execFile);
import { fetchAllowlisted, stripUrlCredentials, redactUrlForLog } from './ssrfFetch.ts';
import { gitHardenedEnv } from './childEnv.ts';
import { wrapUntrustedWebContent } from './untrustedContent.ts';
import { spendWebToolBudget, type WebToolBudget } from './webToolBudget.ts';
import fs from 'fs/promises';
import { constants as fsConstants, type Dirent } from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { Octokit } from 'octokit';
import { loadAdmZip, loadOctokit } from './lazyDeps.ts';
import { pushFilesToGitHub, resolveGitHubToken, sanitizeRepoPath, containsKeyMaterial, containsKeyMaterialBytes } from './githubPush.ts';
import { mintGitHubAppInstallationToken } from './githubAppToken.ts';
import { isOwnerPairing } from './pairingRegistry.ts';
import { normalizePairingId } from './githubAuth.ts';
import { runBrowseTask, runBrowseJob, getScreenshot, resumeBrowseJob, isWorkerConfigured, startLiveSession, liveAction, liveInput, getLiveFrame, getLiveSnapshot, getLiveHistory, isLiveRef, snapshotHasRef, isPoolFullError, isWorkerPausedError, isWorkerBodyTooLargeError, liveFindText, livePageText, getLiveSessionCookies, setLiveSessionCookies, adoptLiveSession, livePermissionLabel, liveReaderText, liveSetViewport, liveSetDeviceMode, MOBILE_VIEWPORT, DESKTOP_VIEWPORT, MAX_LIVE_PAGE_TEXT_CHARS, canAccessLiveSession, validateLiveUrl, normalizeBrowserUrl, assertLiveStartCookieStoreAllowed } from './browserWorker.ts';
import { translateLivePage, normalizeTranslateLang, TRANSLATE_TARGET_LANGS } from './liveTranslate.ts';
import { searchWeb, formatSearchResults } from './webSearch.ts';
import { chatOnce, codingChain } from './llmClient.ts';
import { browserVisionChain, isVisionRefusal, isLoginPage, gemmaVisionChain } from './vision.ts';
import { loadStore, saveStoreSoon, enforceVectorStoreCap, enforceNexusStoreCaps, enforceDeshCacheCaps, newId, startNexusScheduler, stopNexusScheduler, flushNexusStore, waitForNexusSchedulerTicks, onReminder, onWatchHit, type VectorEntry, type WatchEntry } from './nexusStore.ts';
import { isSecretPath, isSecretDirName, isArchiveExcludedBasename } from './secretDenyList.ts';
import * as googleApis from './googleApis.ts';
import { startDeploy } from './deployService.ts';
import { ownerKeyForPairing, getSessionOwner, ensureSessionAccess, isOwnerKey, claimSession, ownerMatches, releaseSessionClaim, projectDirStem } from './sessionOwnership.ts';
import { getCheckpointsDir } from './turnState.ts';
import { recordBrowseJob, getBrowseJob, markBrowseJobStatus } from './browseJobRegistry.ts';
import { getGoogleIdentity } from './googleSignIn.ts';
import { browserProfileScopeId, getCookiesForRestore, mergeBrowserProfiles } from './browserProfileStore.ts';
import { parseBoltActions, BoltActionRunner, normalizeBoltAction } from './boltActions.ts';
import { importedRepoIdsInUse } from './importUseRegistry.ts';
import { isValidGitBranchName } from './repoWork.ts';
import { readFileSyncCapped } from './atomicFile.ts';
import { scrubKeyMaterial } from './keyScrub.ts';
import { readBodyCapped, reserveGeneratedSlot, saveGeneratedImage, generatedSessionTag, slicePrompt } from './generatedImages.ts';

// ---------------------------------------------------------------------------
// Types for tool arguments/results + small narrowing helpers.
// Tool args arrive from the model as untyped JSON, so every executor takes
// ToolArgs (a record of unknowns) and narrows each field it uses instead
// of trusting `any`. Template literals in this file must contain strings
// only (strict lint), so numbers/booleans are wrapped in String(...).
// ---------------------------------------------------------------------------
type ToolArgs = Record<string, unknown>;

interface ToolResult {
  success?: boolean;
  error?: string;
  message?: string;
  liveSessionId?: string;
  liveSessionUrl?: string;
  liveTab?: number;
  liveTabCount?: number;
  actions?: unknown;
  alerts?: unknown;
  [key: string]: unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/** Remove every occurrence of a secret from text (split/join, so no
 * regex-escaping issues). Used on tool-error text so a credential can
 * never leak through an error message. */
function scrubSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}

/** Error message for a caught value (Octokit errors also carry .status). */
function errMsg(err: unknown): string {
  // Pass1 A07-M12: tool errors reach the model — scrub key material
  // (worker bodies no longer ride in messages, see browserWorker).
  if (err instanceof Error) return scrubKeyMaterial(err.message);
  if (typeof err === 'string') return scrubKeyMaterial(err);
  if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') return String(err);
  return 'Unknown error';
}

/** Coerce an untyped tool argument to a string: strings pass through,
 * numbers/booleans stringify, anything else (objects, null, undefined)
 * yields the fallback instead of "[object Object]". */
function toolString(v: unknown, fallback = ''): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return fallback;
}

/** Record index access may miss; the result is possibly undefined
 * (without noUncheckedIndexedAccess the type alone would claim otherwise). */
function recordGet<T>(rec: Record<string, T>, key: string): T | undefined {
  return rec[key];
}

function errStatus(err: unknown): number | undefined {
  // S19 F1: the old body called itself with the same argument and never
  // read err.status, so any object-shaped error (e.g. an Octokit
  // RequestError) recursed until RangeError. Read .status once, like
  // errStatusNum in apiOrchestrator.ts.
  if (!isRecord(err) && !(err instanceof Error)) return undefined;
  const s = (err as { status?: unknown }).status;
  return typeof s === 'number' ? s : undefined;
}

/** Optional string field of a loosely-shaped JSON record. */
function recordString(v: unknown, key: string): string | undefined {
  return isRecord(v) && typeof v[key] === 'string' ? v[key] : undefined;
}

/** Optional number field of a loosely-shaped JSON record. */
function recordNumber(v: unknown, key: string): number | undefined {
  return isRecord(v) && typeof v[key] === 'number' ? v[key] : undefined;
}

// ---------------------------------------------------------------------------
// Bundled data (loaded once; empty arrays on failure — tools degrade cleanly)
// ---------------------------------------------------------------------------
const DATA_DIR = path.resolve(process.cwd(), 'server/agent/nexusData');
/** Parse a bundled JSON file, validating its shape; the fallback is used
 * when the file is missing, unparsable, or the wrong shape. */
function loadJson<T>(file: string, fallback: T, validate: (v: unknown) => v is T): T {
  try {
    const parsed: unknown = JSON.parse(readFileSyncCapped(path.join(DATA_DIR, file)));
    return validate(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}
interface PublicApiEntry { name: string; url: string; auth: string; category: string; descriptionBn: string; descriptionEn: string }
interface FreeTierEntry { name: string; category: string; freeTierEn: string; freeTierBn: string; needsCard: boolean; url: string }
interface DeshData {
  districtsByDivision?: Record<string, string[]>;
  numberWords0_99?: string[];
  banglaMonths?: string[];
  bijoy?: {
    BIJOY_SINGLE?: Record<string, string>;
    BIJOY_CONSONANT_KEYS?: string[];
    UNICODE_TO_BIJOY_CONSONANT?: Record<string, string>;
    UNICODE_TO_BIJOY?: Record<string, string>;
  };
}
function isRecordOfStringArrays(v: unknown): v is Record<string, string[]> {
  return isRecord(v) && Object.values(v).every((x) => isStringArray(x));
}
function isRecordOfStrings(v: unknown): v is Record<string, string> {
  return isRecord(v) && Object.values(v).every((x) => typeof x === 'string');
}
function isDeshData(v: unknown): v is DeshData {
  if (!isRecord(v)) return false;
  if (v.districtsByDivision !== undefined && !isRecordOfStringArrays(v.districtsByDivision)) return false;
  if (v.numberWords0_99 !== undefined && !isStringArray(v.numberWords0_99)) return false;
  if (v.banglaMonths !== undefined && !isStringArray(v.banglaMonths)) return false;
  if (v.bijoy !== undefined) {
    if (!isRecord(v.bijoy)) return false;
    if (v.bijoy.BIJOY_SINGLE !== undefined && !isRecordOfStrings(v.bijoy.BIJOY_SINGLE)) return false;
    if (v.bijoy.BIJOY_CONSONANT_KEYS !== undefined && !isStringArray(v.bijoy.BIJOY_CONSONANT_KEYS)) return false;
    if (v.bijoy.UNICODE_TO_BIJOY_CONSONANT !== undefined && !isRecordOfStrings(v.bijoy.UNICODE_TO_BIJOY_CONSONANT)) return false;
    if (v.bijoy.UNICODE_TO_BIJOY !== undefined && !isRecordOfStrings(v.bijoy.UNICODE_TO_BIJOY)) return false;
  }
  return true;
}
function isPublicApiList(v: unknown): v is PublicApiEntry[] {
  return Array.isArray(v) && v.every((e) =>
    isRecord(e) && typeof e.name === 'string' && typeof e.url === 'string' && typeof e.auth === 'string' &&
    typeof e.category === 'string' && typeof e.descriptionBn === 'string' && typeof e.descriptionEn === 'string');
}
function isFreeTierList(v: unknown): v is FreeTierEntry[] {
  return Array.isArray(v) && v.every((e) =>
    isRecord(e) && typeof e.name === 'string' && typeof e.category === 'string' && typeof e.freeTierEn === 'string' &&
    typeof e.freeTierBn === 'string' && typeof e.needsCard === 'boolean' && typeof e.url === 'string');
}
function isRagStopwords(v: unknown): v is { EN_STOPWORDS: string[]; BN_STOPWORDS: string[] } {
  return isRecord(v) && isStringArray(v.EN_STOPWORDS) && isStringArray(v.BN_STOPWORDS);
}
const PUBLIC_APIS = loadJson<PublicApiEntry[]>('public-apis.json', [], isPublicApiList);
const FREE_TIERS = loadJson<FreeTierEntry[]>('free-tiers.json', [], isFreeTierList);
const DESH_DATA = loadJson<DeshData>('desh-data.json', { districtsByDivision: {}, numberWords0_99: [], banglaMonths: [], bijoy: {} }, isDeshData);
const RAG_STOPWORDS = loadJson<{ EN_STOPWORDS: string[]; BN_STOPWORDS: string[] }>('rag-stopwords.json', { EN_STOPWORDS: [], BN_STOPWORDS: [] }, isRagStopwords);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const TOOL_TEXT_CAP = 3000;

function cap(text: string, n = TOOL_TEXT_CAP): string {
  if (text.length <= n) return text;
  return `${text.slice(0, n)}… (First ${String(n)} characters — ask for more to continue.)`;
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** BRW-L6: cap for fetchText bodies (same ~2 MB order as webSearch
 * MAX_RESPONSE_BYTES) — a huge page must never be buffered whole. */
const FETCH_TEXT_MAX_BYTES = 2_000_000;

async function fetchText(url: string, timeoutMs = 20000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, timeoutMs);
  try {
    // R3 S01 M-3: read_page / watch URLs are model- or user-supplied
    // and previously had NO allowlist at all — validate the URL and
    // every redirect target before fetching.
    // Pass1 A17-L4/H1: standard ports only, embedded credentials
    // never sent.
    const res = await fetchAllowlisted(stripUrlCredentials(url), {
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) NexusAI/1.1' },
      signal: controller.signal,
      allowedPorts: [80, 443],
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${String(res.status)} fetching ${redactUrlForLog(url)}`);
    }
    const contentLength = Number(res.headers.get('content-length') || '0');
    if (Number.isFinite(contentLength) && contentLength > FETCH_TEXT_MAX_BYTES) {
      throw new Error(`Page too large (${String(contentLength)} bytes > 2 MB cap) fetching ${redactUrlForLog(url)}`);
    }
    // Stream the body and stop the moment the cap is crossed, so an
    // unbounded (or lying Content-Length) response is never buffered.
    if (!res.body) {
      const text = await res.text();
      if (text.length > FETCH_TEXT_MAX_BYTES) throw new Error(`Page too large (over 2 MB cap) fetching ${redactUrlForLog(url)}`);
      return text;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > FETCH_TEXT_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`Page too large (over 2 MB cap) fetching ${redactUrlForLog(url)}`);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/** R2-P1-S19-H1: is `candidate` inside `dir`? The old github_release
 * check was a bare `startsWith(cwd)` with no trailing separator, so a
 * sibling directory sharing the cwd prefix (cwd `/a/src` vs
 * `/a/src-backup/secret.zip`) passed it. Require the exact dir or the
 * dir plus a path separator. */
export function isPathInsideDir(candidate: string, dir: string): boolean {
  const root = path.resolve(dir);
  const p = path.resolve(candidate);
  if (p === root) return true;
  // R2-P2-S19-M1: root '/' + sep is '//', which no child starts with.
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return p.startsWith(prefix);
}

/** R2-P2-S19-M3: is a store entry visible to `ownerKey`? Entries
 * stamped with an owner key belong to that pairing; ownerless
 * (pre-fix) entries belong to the legacy owner slot, reachable by
 * the legacy caller and owner pairings, never a non-owner pairing.
 * R2-P3-S19-L2: the owner slot is unified BOTH ways — an entry
 * stamped with an owner pairing (pre-L2 adds) is visible to the
 * legacy caller too, exactly as persona/handoff already unify. */
function entryVisibleToOwner(entry: { ownerKey?: string }, ownerKey: string): boolean {
  const entryOwner = entry.ownerKey || 'legacy';
  if (ownerMatches(entryOwner, ownerKey)) return true;
  return isOwnerKey(entryOwner) && isOwnerKey(ownerKey);
}

/** R2-P3-S19-L2: stamp owner-slot adds as 'legacy' (the handoff
 * claim-as-legacy pattern) so legacy and owner-pairing turns share
 * one pool instead of mutually invisible halves. */
function storeOwnerKey(ownerKey: string): string {
  return isOwnerKey(ownerKey) ? 'legacy' : ownerKey;
}

export function parseOwnerRepo(input: string): { owner: string; repo: string } {
  // R2-P1-S09 L1 + R2-P1-S19-L2 (merge-reconciled): anchored — accept
  // exactly `owner/repo`, a github.com URL (optional scheme/www,
  // optional trailing `.git` / `/`), or the SSH form
  // `git@github.com:owner/repo.git` (R2-P2-S19-L1). Anything else —
  // look-alike hosts, extra path segments, prose — is rejected.
  // L1 also validates GitHub's name rules: owner 1-39 chars,
  // alphanumerics/single hyphens, no leading/trailing hyphen; repo
  // 1-100 chars of [A-Za-z0-9._-], not `.`/`..`, no `..` inside
  // (`.github` stays legal). Unbounded names used to make importId
  // exceed filename limits after claimSession.
  const cleaned = input.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  const m = /^(?:https?:\/\/(?:www\.)?github\.com\/|(?:www\.)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/i.exec(cleaned);
  const ownerOk = !!m && m[1].length <= 39 && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(m[1]) && !m[1].includes('--');
  // L6 (pass3 S09): repo names never start with '.'/'-' ('.github' is
  // the one real exception) — the same rule the button/client and the
  // explicit repo-work validator enforce, so all three agree.
  const repoOk = !!m && m[2].length <= 100 && m[2] !== '.' && m[2] !== '..' && !m[2].includes('..')
    && (!m[2].startsWith('.') && !m[2].startsWith('-') || m[2] === '.github');
  if (!m || !ownerOk || !repoOk) {
    throw new Error(`Could not parse owner/repo from "${input}". Use owner/repo, a GitHub URL (https://github.com/owner/repo), or git@github.com:owner/repo.git.`);
  }
  return { owner: m[1], repo: m[2] };
}

/** Pass1 A10-L3: a credential PROBLEM (revoked token, missing repo
 * scope, undecryptable store) must surface as itself — the old
 * catch-all downgraded silently to anonymous reads, so private
 * reads failed as a generic 404 and masked the broken connection.
 * Simply-not-connected still reads anonymously (public repos). */
function isCredentialProblem(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /rejected by GitHub|revoked|repo.? scope|decrypt|could not be decrypted|invalid.*token|token.*invalid/i.test(msg);
}

async function githubClient(pairingId?: string | null): Promise<Octokit> {
  let token = '';
  try {
    token = await resolveGitHubToken(undefined, pairingId ?? null);
  } catch (err: unknown) {
    if (isCredentialProblem(err)) {
      throw new Error(`GitHub credential problem: ${err instanceof Error ? err.message : String(err)} Reconnect GitHub in Keys.`);
    }
    token = ''; // not connected — anonymous public reads still work
  }
  const Octokit = await loadOctokit();
  return new Octokit(token ? { auth: token, request: { timeout: 30_000 } } : { request: { timeout: 30_000 } });
}

/** Pass1 A10-M1 (minimum + opt-in tightening): when the operator
 * configured GITHUB_MCP_ALLOWED_REPOS, direct github write tools
 * honour the same allowlist as the MCP gate. Unset = no change
 * (the workflows/secret path blocks in sanitizeRepoPath always
 * apply). Returns a refusal or null. */
async function directGithubWriteRefusal(owner: string, repo: string, googleSub?: string | null): Promise<string | null> {
  if (!owner || !repo) return null;
  // Pass3 C10-M1: strict resolver — an unreadable per-user doc
  // (null) FAILS CLOSED instead of reading as "no list configured"
  // and dropping a configured allowlist; the env list never
  // shrinks on error (resolver returns env ∪ doc).
  const { resolveGitHubAllowedReposStrict } = await import('../mcp/servers/github.ts');
  const allowed = await resolveGitHubAllowedReposStrict(googleSub ?? null).catch(() => null);
  if (allowed === null) {
    return 'Refusing direct GitHub write: the GitHub allow-list could not be read, so writes fail closed. Try again in a moment.';
  }
  if (!allowed.length) return null; // opt-in tightening, as before
  if (allowed.includes(`${owner}/${repo}`.toLowerCase())) return null;
  return `Refusing direct GitHub write to ${owner}/${repo}: it is not in the GitHub allow-list. Add it in Keys → MCP Servers (GitHub) or GITHUB_MCP_ALLOWED_REPOS, or use a repo-work draft PR.`;
}

/** Pass3 C10-M4: key-scan free-text write bodies (issue/PR/comment/
 * release/repo description) — file content was scanned, these
 * published the same secrets unscanned. */
function keyMaterialRefusal(...texts: Array<string | undefined>): string | null {
  for (const t of texts) {
    if (t && containsKeyMaterial(t)) {
      return 'Refusing: the text contains key material (a private key or provider token shape) — remove it and use an env var/secret store.';
    }
  }
  return null;
}

/** Pass3 C10-L8: strict boolean for visibility/draft — an unknown
 * string ("maybe") must refuse, not silently mean public/publish. */
function toolBoolStrict(v: unknown, field: string): { value?: boolean; error?: string } {
  if (v === undefined || v === null) return {};
  if (typeof v === 'boolean') return { value: v };
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(t)) return { value: true };
    if (['false', '0', 'no', 'off', ''].includes(t)) return { value: false };
  }
  return { error: `${field} must be true or false.` };
}

/** B10-L2: string-boolean coercion — "false"/"0"/"no"/"off" are
 * false, not Boolean("false") === true. Undefined stays undefined. */
function toolBool(v: unknown): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase();
    if (['false', '0', 'no', 'off', ''].includes(t)) return false;
    if (['true', '1', 'yes', 'on'].includes(t)) return true;
    return false;
  }
  return Boolean(v);
}

// ---------------------------------------------------------------------------
// local_rag — TF-IDF over the service's own corpus (port of LocalRag.kt)
// ---------------------------------------------------------------------------
const EN_STOP = new Set(RAG_STOPWORDS.EN_STOPWORDS);
const BN_STOP = new Set(RAG_STOPWORDS.BN_STOPWORDS);

function tokenize(text: string): string[] {
  return (text.match(/[\p{L}\p{N}]+/gu) || []).map((t) => t.toLowerCase());
}

function scoringTokens(text: string): string[] {
  return tokenize(text).filter((t) => !EN_STOP.has(t) && !BN_STOP.has(t));
}

interface Passage { id: string; source: string; text: string }

function chunkText(text: string, maxLen = 800): string[] {
  const chunks: string[] = [];
  const paras = text.split(/\n\s*\n/);
  for (const para of paras) {
    if (para.length <= maxLen) {
      if (para.trim()) chunks.push(para.trim());
      continue;
    }
    const lines = para.split('\n');
    let cur = '';
    for (const line of lines) {
      if ((cur + '\n' + line).length > maxLen && cur) { chunks.push(cur.trim()); cur = line; }
      else cur = cur ? `${cur}\n${line}` : line;
      if (cur.length > maxLen) { chunks.push(cur.slice(0, maxLen)); cur = cur.slice(maxLen); }
    }
    if (cur.trim()) chunks.push(cur.trim());
  }
  return chunks;
}

const SKIP_RAG_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp3', 'mp4', 'apk', 'zip']);
const SKIP_RAG_DIRS = new Set(['node_modules', 'dist', '.git', 'data', '.aws', '.docker', '.kube', '.ssh', '.gnupg', '.azure']);

/** R2 S01 H-1: nexus file tools (file_grep, local_rag) walk the workspace
 * — a file under projects/<session>/ is readable only by that session's
 * owner (unclaimed = legacy, same rule as the HTTP file-read route and
 * geminiService's isModelPathReadableByOwner). Repo files outside
 * projects/ are owner-only (legacy + recorded owner pairings) — the
 * same fallback as server.ts isToolPathReadableByOwner (similar-bugs
 * H5): file_grep walks the whole workspace with no path argument, so
 * the old `return true` fallback let any paired browser's model turn
 * grep the site's own source (live-proven 2026-12-05). data/ is
 * already skipped by the callers. */
function isNexusPathReadableByOwner(rel: string, ownerKey: string): boolean {
  const r = (rel || '').replace(/\\/g, '/');
  const m = r.match(/^projects\/([^/]+)(?:\/|$)/);
  // Same ownerMatches alignment as isModelPathReadableByOwner
  // (clone-ownership, live 2026-12-06 ~04:17): a legacy-owned project
  // is readable by the legacy caller and by an owner pairing, still
  // refused to any other pairing. Pure check, no claim on read.
  if (m) return ownerMatches(getSessionOwner(m[1]) ?? 'legacy', ownerKey);
  // Similar-bugs H5 mirror: repo source is owner-only. A non-owner
  // pairing reads only its own projects/<session>/ files.
  return isOwnerKey(ownerKey);
}

/** R2 MEMORY F11: every local_rag / vector_store search re-walked
 * projects/ and re-read the 20 newest files. Cache the passages per
 * owner for 60 s — RAG is best-effort retrieval, so a minute of
 * staleness is fine, and the walk + reads happen at most once a minute
 * per owner. Keyed by cwd + owner: tests chdir between runs, and
 * different owners see different files. */
const RAG_PASSAGE_CACHE_TTL_MS = 60 * 1000;
const RAG_PASSAGE_CACHE_MAX_OWNERS = 8;
const ragPassageCache = new Map<string, { at: number; passages: Passage[] }>();

async function collectRagPassages(execCtx?: LiveExecCtx): Promise<Passage[]> {
  const ragOwner = ownerKeyForPairing(execCtx?.pairingId ?? null);
  // R2-P2-S19-M4: goal passages are built FRESH on every call and
  // only file passages are cached — the old code pushed goals first,
  // then returned the cached array on a hit, discarding fresh goals
  // for 60 s. M3: only the caller's own goals are injected.
  const store = await loadStore();
  const goalPassages: Passage[] = store.goals
    .filter((g) => entryVisibleToOwner(g, ragOwner))
    .map((g) => ({ id: `goal:${g.title}`, source: 'goals', text: `${g.title} — progress ${String(g.progress)}%` }));
  const ragCacheKey = `${process.cwd()}\0${ragOwner}`;
  const ragCached = ragPassageCache.get(ragCacheKey);
  if (ragCached && Date.now() - ragCached.at < RAG_PASSAGE_CACHE_TTL_MS) {
    return [...goalPassages, ...ragCached.passages];
  }
  const passages: Passage[] = [];
  const files: Array<{ abs: string; rel: string; mtime: number }> = [];
  // B05-M4: bounded walk (same shape as file_grep): entry cap,
  // deadline, and stop collecting far past the 20 used.
  let ragVisited = 0;
  const ragDeadline = Date.now() + 10_000;
  async function walk(dir: string, rel: string, depth = 0) {
    // Pass3 C05-L2: depth cap (deep trees) — visited cap existed.
    if (depth > 12) return;
    let entries: Dirent[] = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      ragVisited += 1;
      if (ragVisited > 2000 || Date.now() > ragDeadline) return;
      if (SKIP_RAG_DIRS.has(e.name)) continue;
      const abs = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      // R2 S01 H-1: never index (or descend into) another pairing's
      // session project — its content would leak into this turn's model
      // context through the ranked passages.
      if (!isNexusPathReadableByOwner(r, ragOwner)) continue;
      if (e.isDirectory()) await walk(abs, r, depth + 1);
      else if (e.isFile()) {
        // R2-P2-S19-M4: secret-file guard (file_grep had it, RAG did
        // not) — an own-project .env/key file was chunked into
        // passages and returned by local_rag / vector_store search.
        // Pass1 A05-H1: segment-aware (secret dirs skipped above,
        // data-store copies denied by basename anywhere).
        if (isSecretPath(r)) continue;
        const ext = e.name.split('.').pop()?.toLowerCase() || '';
        if (SKIP_RAG_EXT.has(ext)) continue;
        try {
          const st = await fs.stat(abs);
          if (st.size > 200 * 1024) continue;
          // Pass3 C05-L2: keep the NEWEST 200 by mtime, not the
          // first 200 in readdir order.
          files.push({ abs, rel: r, mtime: st.mtimeMs });
          if (files.length > 400) {
            files.sort((a, b) => b.mtime - a.mtime);
            files.length = 200;
          }
        } catch { /* skip */ }
      }
    }
  }
  await walk(path.resolve(process.cwd(), 'projects'), 'projects');
  // M4: README.md is a repo file — owner-only like every other repo
  // file (it was added unconditionally for every pairing).
  if (isOwnerKey(ragOwner)) {
    try {
      const abs = path.resolve(process.cwd(), 'README.md');
      const st = await fs.stat(abs);
      if (st.size <= 200 * 1024) files.push({ abs, rel: 'README.md', mtime: st.mtimeMs });
    } catch { /* skip */ }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  let n = 0;
  for (const f of files.slice(0, 20)) {
    try {
      const content = (await fs.readFile(f.abs, 'utf-8')).slice(0, 20000);
      for (const [i, chunk] of chunkText(content).entries()) {
        passages.push({ id: `file:${f.rel}#${String(i)}`, source: f.rel, text: chunk });
      }
      n++;
      if (n >= 20) break;
    } catch { /* skip */ }
  }
  ragPassageCache.set(ragCacheKey, { at: Date.now(), passages });
  while (ragPassageCache.size > RAG_PASSAGE_CACHE_MAX_OWNERS) {
    const oldestKey = ragPassageCache.keys().next().value;
    if (oldestKey === undefined) break;
    ragPassageCache.delete(oldestKey);
  }
  return [...goalPassages, ...passages];
}

function rankRag(query: string, passages: Passage[], topK = 5): Array<{ passage: Passage; score: number; snippet: string }> {
  const queryTokens = scoringTokens(query);
  const querySet = new Set(queryTokens);
  if (!queryTokens.length || !passages.length) return [];
  const N = passages.length;
  const df = new Map<string, number>();
  const passageTokens = passages.map((p) => {
    const toks = scoringTokens(p.text);
    const uniq = new Set(toks);
    for (const t of uniq) df.set(t, (df.get(t) || 0) + 1);
    return toks;
  });
  const idf = (t: string) => Math.log((N + 1) / ((df.get(t) || 0) + 1)) + 1;
  const results: Array<{ passage: Passage; score: number; snippet: string }> = [];
  const queryLower = query.toLowerCase();
  passages.forEach((p, i) => {
    const toks = passageTokens[i];
    if (!toks.length) return;
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const t of querySet) {
      const count = tf.get(t) || 0;
      if (count > 0) score += (1 + Math.log(count)) * idf(t);
    }
    if (score === 0) return;
    score /= Math.sqrt(toks.length);
    if (p.text.toLowerCase().includes(queryLower)) score += 1.5;
    // Snippet ≤300 chars centred on the earliest query-term hit.
    let snippet = p.text.slice(0, 300);
    const lower = p.text.toLowerCase();
    let hit = -1;
    for (const t of querySet) {
      const idx = lower.indexOf(t);
      if (idx >= 0 && (hit < 0 || idx < hit)) hit = idx;
    }
    if (hit >= 0) {
      const start = Math.max(0, hit - 100);
      snippet = `${start > 0 ? '…' : ''}${p.text.slice(start, start + 300)}${start + 300 < p.text.length ? '…' : ''}`;
    }
    results.push({ passage: p, score, snippet });
  });
  return results.sort((a, b) => b.score - a.score).slice(0, topK);
}

// ---------------------------------------------------------------------------
// vector_store — in-memory + JSON persistence, hash embedding (port of
// ObjectBoxVectorStore.kt). Default embedding is a deterministic FNV-1a
// char n-gram hash (128 dims) — lexical similarity, NOT meaning.
// ---------------------------------------------------------------------------
const VECTOR_DIMS = 128;

function hashEmbed(text: string, dims = VECTOR_DIMS): number[] {
  const vec = new Array<number>(dims).fill(0);
  const lower = text.toLowerCase();
  const addGram = (gram: string, weight: number) => {
    let hash = -2128831035; // FNV-1a offset basis as signed int
    for (let i = 0; i < gram.length; i++) {
      hash ^= gram.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const bucket = Math.abs(hash) % dims;
    vec[bucket] += weight;
  };
  for (let i = 0; i + 2 <= lower.length; i++) addGram(lower.slice(i, i + 2), 1.0);
  for (let i = 0; i + 3 <= lower.length; i++) addGram(lower.slice(i, i + 3), 1.5);
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map((v) => v / norm);
}

function cosine(a: number[], b: number[]): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/** Score a set of vector entries against a query (pure — no store I/O). */
function scoreVectorEntries(entries: VectorEntry[], queryText: string, topK = 5): Array<{ entry: VectorEntry; score: number }> {
  const q = hashEmbed(queryText);
  const scored = entries
    .filter((e) => e.embedding.length === VECTOR_DIMS)
    .map((e) => ({ entry: e, score: cosine(q, e.embedding) }));
  return scored.sort((a, b) => b.score - a.score).slice(0, topK);
}


// ---------------------------------------------------------------------------
// desh_api — Bangladesh helpers (port of DeshApiTools.kt).
// Offline parts are pure functions; live parts hit deshapi.riadul.com
// (no key) with a JSON-file cache and never throw.
// ---------------------------------------------------------------------------
const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
const LATIN_DIGITS = '0123456789';

function toBanglaDigits(text: string): string {
  return Array.from(text).map((ch) => {
    const i = LATIN_DIGITS.indexOf(ch);
    return i >= 0 ? BN_DIGITS[i] : ch;
  }).join('');
}

function toLatinDigits(text: string): string {
  return Array.from(text).map((ch) => {
    const i = BN_DIGITS.indexOf(ch);
    return i >= 0 ? LATIN_DIGITS[i] : ch;
  }).join('');
}

function banglaNumberWords(n: number): string {
  const words: string[] = DESH_DATA.numberWords0_99 || [];
  const w = (x: number): string => words[x] || String(x);
  if (n === 0) return 'শূন্য';
  if (n < 0) return `ঋণাত্মক ${banglaNumberWords(-n)}`;
  if (n < 100) return w(n);
  const parts: string[] = [];
  const crore = Math.floor(n / 10_000_000);
  if (crore > 0) parts.push(`${banglaNumberWords(crore)} কোটি`);
  const lakh = Math.floor((n % 10_000_000) / 100_000);
  if (lakh > 0) parts.push(`${banglaNumberWords(lakh)} লাখ`);
  const thousand = Math.floor((n % 100_000) / 1000);
  if (thousand > 0) parts.push(`${banglaNumberWords(thousand)} হাজার`);
  const hundred = Math.floor((n % 1000) / 100);
  if (hundred > 0) parts.push(`${banglaNumberWords(hundred)}শত`);
  const rest = n % 100;
  if (rest > 0) parts.push(banglaNumberWords(rest));
  return parts.join(' ');
}

function formatDecimal(value: number): string {
  return value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function groupIndianDigits(digits: string): string {
  if (digits.length <= 3) return digits;
  const lastThree = digits.slice(-3);
  let rest = digits.slice(0, -3);
  const groups: string[] = [];
  while (rest.length > 2) { groups.unshift(rest.slice(-2)); rest = rest.slice(0, -2); }
  if (rest) groups.unshift(rest);
  groups.push(lastThree);
  return groups.join(',');
}

function formatLakhCrore(amount: number): string {
  if (!Number.isFinite(amount)) return '';
  if (amount === 0) return '০';
  const negative = amount < 0;
  const rounded = Math.abs(amount).toFixed(2);
  const [intText, fracRaw] = rounded.split('.');
  const fracText = (fracRaw || '').replace(/0+$/, '');
  const grouped = groupIndianDigits(intText);
  const text = fracText ? `${toBanglaDigits(grouped)}.${toBanglaDigits(fracText)}` : toBanglaDigits(grouped);
  return negative ? `ঋণাত্মক ${text}` : text;
}

function formatLakhCroreWords(amount: number): string {
  if (!Number.isFinite(amount)) return '';
  if (amount === 0) return '০';
  const negative = amount < 0;
  const value = Math.abs(amount);
  if (value < 1000) {
    const text = toBanglaDigits(formatDecimal(value));
    return negative ? `ঋণাত্মক ${text}` : text;
  }
  let scaled: number; let unit: string;
  if (value >= 10_000_000) { scaled = value / 10_000_000; unit = 'কোটি'; }
  else if (value >= 100_000) { scaled = value / 100_000; unit = 'লাখ'; }
  else { scaled = value / 1000; unit = 'হাজার'; }
  const text = `${toBanglaDigits(formatDecimal(scaled))} ${unit}`;
  return negative ? `ঋণাত্মক ${text}` : text;
}

function takaInWords(amount: number): string {
  if (!Number.isFinite(amount) || amount < 0) return '';
  const rounded = amount.toFixed(2);
  const [takaStr, paisaStr] = rounded.split('.');
  const taka = parseInt(takaStr, 10);
  const paisa = parseInt(paisaStr, 10);
  const takaWords = banglaNumberWords(taka);
  return paisa === 0 ? `${takaWords} টাকা` : `${takaWords} টাকা ${banglaNumberWords(paisa)} পয়সা`;
}

function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function toBanglaDate(year: number, month: number, day: number): string {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return '';
  const pohela = new Date(Date.UTC(year, 3, 14));
  let banglaYear: number; let start: Date;
  if (date >= pohela) { banglaYear = year - 593; start = pohela; }
  else { banglaYear = year - 594; start = new Date(Date.UTC(year - 1, 3, 14)); }
  const falgunLength = isLeapYear(start.getUTCFullYear() + 1) ? 30 : 29;
  const lengths = [31, 31, 31, 31, 31, 31, 30, 30, 30, 30, falgunLength, 30];
  let remaining = Math.floor((date.getTime() - start.getTime()) / 86400000);
  let monthIndex = 0;
  while (monthIndex < 11 && remaining >= lengths[monthIndex]) { remaining -= lengths[monthIndex]; monthIndex++; }
  const months: string[] = DESH_DATA.banglaMonths || [];
  return `${toBanglaDigits(String(remaining + 1))} ${months[monthIndex] || ''} ${toBanglaDigits(String(banglaYear))} বঙ্গাব্দ`;
}

function bijoyToUnicode(text: string): string {
  const single: Record<string, string> = DESH_DATA.bijoy?.BIJOY_SINGLE || {};
  const consonants = new Set<string>(DESH_DATA.bijoy?.BIJOY_CONSONANT_KEYS || []);
  if (!text) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('Av', i)) { out += 'আ'; i += 2; continue; }
    const ch = text[i];
    if (ch === 'w' || ch === 'x') {
      const kar = ch === 'w' ? 'ি' : 'ী';
      const next = text[i + 1];
      const mapped = next ? single[next] : undefined;
      if (next && mapped && consonants.has(next)) { out += mapped + kar; i += 2; }
      else { out += kar; i += 1; }
      continue;
    }
    out += single[ch] ?? ch;
    i += 1;
  }
  return out;
}

function unicodeToBijoy(text: string): string {
  const toCons: Record<string, string> = DESH_DATA.bijoy?.UNICODE_TO_BIJOY_CONSONANT || {};
  const toBijoy: Record<string, string> = DESH_DATA.bijoy?.UNICODE_TO_BIJOY || {};
  if (!text) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const code = toCons[ch];
    if (code) {
      const next = text[i + 1];
      if (next === 'ি') { out += 'w' + code; i += 2; continue; }
      if (next === 'ী') { out += 'x' + code; i += 2; continue; }
      out += code; i += 1; continue;
    }
    out += toBijoy[ch] ?? ch;
    i += 1;
  }
  return out;
}

function isValidNidFormat(nid: string): boolean {
  const digits = toLatinDigits(nid.trim());
  return (digits.length === 10 || digits.length === 17) && /^\d+$/.test(digits);
}

function isValidPlateFormat(plate: string): boolean {
  const normalized = toLatinDigits(plate.trim()).replace(/\s+/g, ' ').replace(/\s*-\s*/g, '-');
  if (!normalized) return false;
  const bnLetter = '[\\u0980-\\u09FF]';
  const bnWord = `${bnLetter}+(?: ${bnLetter}+)*`;
  const latinWord = '[A-Za-z]+(?: [A-Za-z]+)*';
  const patterns = [
    new RegExp(`^${bnWord} মেট্রো[ -]${bnLetter}[ -]\\d{2}-\\d{4}$`),
    new RegExp(`^${bnWord}[ -]${bnLetter}[ -]\\d{2}-\\d{4}$`),
    new RegExp(`^${latinWord} Metro[ -][A-Za-z][ -]\\d{2}-\\d{4}$`, 'i'),
    new RegExp(`^${latinWord}[ -][A-Za-z][ -]\\d{2}-\\d{4}$`, 'i'),
  ];
  return patterns.some((p) => p.test(normalized));
}

const TAX_SLABS: Array<[number, number]> = [
  [350000, 0.0], [450000, 0.05], [750000, 0.10], [1150000, 0.15], [1650000, 0.20],
];
const TAX_TOP_RATE = 0.25;

function incomeTax(monthlyIncome: number): number {
  if (!Number.isFinite(monthlyIncome) || monthlyIncome <= 0) return 0;
  const annual = monthlyIncome * 12;
  let tax = 0; let lower = 0;
  for (const [limit, rate] of TAX_SLABS) {
    if (annual <= lower) break;
    tax += (Math.min(annual, limit) - lower) * rate;
    lower = limit;
  }
  if (annual > lower) tax += (annual - lower) * TAX_TOP_RATE;
  return tax;
}

const DESH_API_BASE = (process.env.DESH_API_BASE_URL || 'https://deshapi.riadul.com').replace(/\/$/, '');

/** Shapes of the Desh API responses we use (all fields optional — the
 * API may omit them; call sites fall back to ''). */
interface DeshBank { nameBn?: string; name?: string; code?: string }
interface DeshBranch { nameBn?: string; name?: string; district?: string; routingNumber?: string }
interface DeshGold { perVoriBdt?: number; perGramBdt?: number; updatedAt?: string }
type DeshUnion = string | { nameBn?: string; name?: string };
function isDeshBankList(v: unknown): v is DeshBank[] {
  return Array.isArray(v) && v.every(isRecord);
}
function isDeshBranchList(v: unknown): v is DeshBranch[] {
  return Array.isArray(v) && v.every(isRecord);
}
function isDeshGold(v: unknown): v is DeshGold {
  return isRecord(v);
}
function isDeshUnionList(v: unknown): v is DeshUnion[] {
  return Array.isArray(v) && v.every((u) => typeof u === 'string' || isRecord(u));
}

/** Cached Desh fetch: the cached value is re-validated on read (the store
 * is plain JSON on disk, so a stale entry could hold any shape). */
async function deshCached<T>(key: string, ttlMs: number, fetcher: () => Promise<unknown>, validate: (v: unknown) => v is T): Promise<T | null> {
  const store = await loadStore();
  // R2-P2-S19-L4: keys embed user-controlled codes/slugs — bound the
  // key length (hash-suffix when truncated, so distinct long keys do
  // not collide) and cap the cache size on insert.
  const cacheKey = key.length <= 200
    ? key
    : `${key.slice(0, 180)}:${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  const hit = recordGet(store.deshCache, cacheKey);
  const cached: unknown = hit?.value;
  if (hit && hit.expiresAt > Date.now() && validate(cached)) return cached;
  try {
    const raw: unknown = await fetcher();
    if (!validate(raw)) return hit && validate(cached) ? cached : null;
    store.deshCache[cacheKey] = { value: raw, expiresAt: Date.now() + ttlMs };
    // R2-P3-S19-L4: enforce count + total-byte caps on insert (the
    // old insert path evicted one entry for count only, so values up
    // to the 1 MB deshGet cap could bloat the store toward ~200 MB).
    enforceDeshCacheCaps(store);
    saveStoreSoon();
    return raw;
  } catch {
    return hit && validate(cached) ? cached : null;
  }
}

/** R2-P2-S19-L4: bounded Desh API body — res.json() buffered an
 * unbounded response into the 512 MB process. Stream with a 1 MB cap. */
const DESH_MAX_BYTES = 1_000_000;

async function deshGet(pathname: string): Promise<unknown> {
  // B17-M5: env-overridable base — redirect-safe fetch.
  const res = await fetchAllowlisted(`${DESH_API_BASE}${pathname}`, {
    headers: { 'User-Agent': 'NexusAIStudio/1.0 (Desh API tools; Node)' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Desh API HTTP ${String(res.status)}`);
  if (!res.body) {
    const text = await res.text();
    if (text.length > DESH_MAX_BYTES) throw new Error('Desh API response too large');
    return JSON.parse(text) as unknown;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > DESH_MAX_BYTES) throw new Error('Desh API response too large');
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
}

// ---------------------------------------------------------------------------
// Tool declarations
// ---------------------------------------------------------------------------
const S = (description: string) => ({ type: Type.STRING, description });
const I = (description: string) => ({ type: Type.INTEGER, description });
const B = (description: string) => ({ type: Type.BOOLEAN, description });

export const nexusTools: FunctionDeclaration[] = [
  {
    name: 'github_push',
    description: 'Push files to a GitHub repo as ONE commit via the Git Data API (no local git). Auth comes from the one-click connected GitHub account or the GITHUB_TOKEN env var — never pass a token. Blocked paths (secrets, keys, .env, .git, .github/workflows, secret directories) are refused or skipped and named; file contents that look like key material are also refused. Creates the repo if it does not exist. Prefer github_create_pr / repo-work for reviewable changes.',
    parameters: { type: Type.OBJECT, properties: {
      owner: S('GitHub owner (user/org). Omit to use the connected account.'),
      repo: S('Repository name (no slashes or spaces).'),
      branch: S('Branch (default main).'),
      message: S('Commit message.'),
      files: { type: Type.ARRAY, description: 'Files to push.', items: { type: Type.OBJECT, properties: {
        repoPath: S('Repo-relative path, e.g. index.html or assets/style.css.'),
        content: S('File content as text (or base64 when isBinary is true).'),
        isBinary: B('True when content is base64.'),
      }, required: ['repoPath', 'content'] } },
      isPrivate: B('Create the repo as private when creating it.'),
    }, required: ['repo', 'message', 'files'] },
  },
  {
    name: 'github_create_repo',
    description: 'Create a GitHub repository for the authenticated user. Note: GitHub App installation tokens cannot create repos — a PAT with repo scope is needed (connect GitHub with a PAT, or set GITHUB_TOKEN).',
    parameters: { type: Type.OBJECT, properties: {
      name: S('Repository name (no slashes or spaces).'),
      description: S('Optional description.'),
      private: B('True for a private repo (default public).'),
    }, required: ['name'] },
  },
  {
    name: 'github_repos',
    description: 'List GitHub repositories — the connected user’s repos (needs a token) or a named user’s public repos.',
    parameters: { type: Type.OBJECT, properties: {
      username: S('Optional GitHub username for public repos. Omit for the connected user.'),
    }, required: [] },
  },
  {
    name: 'github_file',
    description: 'Read one file from a GitHub repo (contents API, base64-decoded, first 3000 chars).',
    parameters: { type: Type.OBJECT, properties: {
      owner: S('Repo owner.'), repo: S('Repo name.'), path: S('File path in the repo, e.g. README.md.'),
    }, required: ['owner', 'repo', 'path'] },
  },
  {
    name: 'github_issues',
    description: 'GitHub issues — bug tracking for built projects. action: "list" (default, max 10 open), "create" (file a bug), "comment" (add a note to an issue). Bug-fix flow: a failed build or found bug is filed as an issue (or logged) before the fix.',
    parameters: { type: Type.OBJECT, properties: {
      action: S('"list", "create" or "comment" (default list).'),
      owner: S('Repo owner.'), repo: S('Repo name.'),
      title: S('Issue title (create).'), body: S('Issue body / comment text (create, comment).'),
      number: S('Issue number (comment).'), labels: S('Comma-separated labels (create).'),
    }, required: ['owner', 'repo'] },
  },
  {
    name: 'github_prs',
    description: 'List open pull requests of a GitHub repo (max 10).',
    parameters: { type: Type.OBJECT, properties: {
      owner: S('Repo owner.'), repo: S('Repo name.'),
    }, required: ['owner', 'repo'] },
  },
  {
    name: 'github_create_issue',
    description: 'Create a GitHub issue.',
    parameters: { type: Type.OBJECT, properties: {
      owner: S('Repo owner.'), repo: S('Repo name.'), title: S('Issue title.'), body: S('Issue body.'),
      labels: S('Comma-separated labels.'),
    }, required: ['owner', 'repo', 'title'] },
  },
  {
    name: 'github_create_pr',
    description: 'Create a GitHub pull request. Draft by default (draft: true) — a draft does not request reviews, but CI workflows may still run on it depending on the repo settings; pass draft: false to open it ready for review.',
    parameters: { type: Type.OBJECT, properties: {
      owner: S('Repo owner.'), repo: S('Repo name.'), title: S('PR title.'), body: S('PR body.'),
      head: S('Head branch (with the changes).'), base: S('Base branch (default main).'),
      draft: B('Draft PR (default true).'),
    }, required: ['owner', 'repo', 'title', 'head'] },
  },
  {
    name: 'github_pull_request',
    description: 'Pull requests — create a PR (so code goes through review instead of a direct push) or list open PRs. Bug-fix flow: after fixing a bug, open a PR from the fix branch, then check CI with github_actions before presenting the work as done. Created PRs are draft by default (draft: true); pass draft: false to open one ready for review.',
    parameters: { type: Type.OBJECT, properties: {
      action: S('"create" or "list" (default list).'),
      owner: S('Repo owner.'), repo: S('Repo name.'),
      title: S('PR title (create).'), body: S('PR body (create).'),
      head: S('Head branch with the changes (create).'), base: S('Base branch, default main (create).'),
      draft: B('Draft PR (create; default true).'),
    }, required: ['owner', 'repo'] },
  },
  {
    name: 'github_actions',
    description: 'GitHub Actions — list recent workflow runs (CI status/conclusion after a push or PR) or trigger a workflow dispatch. Use after a push or PR to confirm CI is green before presenting the work as done.',
    parameters: { type: Type.OBJECT, properties: {
      action: S('"list_runs" (default) or "trigger".'),
      owner: S('Repo owner.'), repo: S('Repo name.'),
      workflow: S('Workflow file or id, e.g. "ci.yml" (trigger).'),
      ref: S('Branch/tag to run on, default main (trigger).'),
      branch: S('Filter runs by branch (list_runs).'),
    }, required: ['owner', 'repo'] },
  },
  {
    name: 'github_release',
    description: 'Publish a built app as a GitHub release with an optional asset (e.g. a ZIP of the built site). Creates the release (tag, name, notes) and uploads the asset file from the workspace when assetPath is given.',
    parameters: { type: Type.OBJECT, properties: {
      owner: S('Repo owner.'), repo: S('Repo name.'),
      tag: S('Tag name, e.g. v1.0.0.'), name: S('Release title (default = tag).'), body: S('Release notes.'),
      assetPath: S('Optional workspace file to attach, e.g. projects/my-shop.zip or a file inside the project folder.'),
      assetName: S('Optional asset filename (default = the file name).'),
      draft: B('Create as a draft release (default false — published immediately).'),
    }, required: ['owner', 'repo', 'tag'] },
  },
  {
    name: 'github_code_search',
    description: 'Search code across GitHub for examples (e.g. how others implement a feature). Returns matching files with links. Code search needs a connected GitHub token.',
    parameters: { type: Type.OBJECT, properties: {
      query: S('Code search query, e.g. "useState debounce" or "tailwind navbar".'),
      repo: S('Optional owner/repo to limit the search to one repo.'),
    }, required: ['query'] },
  },
  {
    name: 'github_import',
    description: 'Import a GitHub repo into the workspace: shallow-clones it with git (depth 1), up to 200 files / 200 KB each / 10 MB total (the download is aborted if it passes 10 MB, and imports over the limits are refused and nothing is kept), into projects/import_<repo>_<time>/. Then inspect and work on it with the file tools. Public repos clone without a token; private repos need the connected GitHub account (or, on the owner browser, the GitHub App installation) to have access. Symlinks, nested .git, secret files/directories and .npmrc are stripped at import.',
    parameters: { type: Type.OBJECT, properties: {
      repoUrl: S('GitHub repo URL or owner/repo, e.g. https://github.com/facebook/react or tashfeenahmed/freellmapi.'),
    }, required: ['repoUrl'] },
  },
  {
    name: 'build_page',
    description: 'Build ONE complete single-file HTML page from a description: one LLM call (coding model chain, Hydrogen first) writes a full standalone page with inline CSS into projects/page-<time>.html and returns its preview URL. For multi-file apps use write_to_file instead.',
    parameters: { type: Type.OBJECT, properties: {
      description: S('What the page should be, e.g. "a landing page for Munsi Store, a small shop in Rangpur".'),
    }, required: ['description'] },
  },
  {
    name: 'bolt_actions',
    description: 'Run a bolt.diy-style action artifact against the current project: parses <boltArtifact><boltAction type="file|shell|start|build|supabase">…</boltAction></boltArtifact> text and executes the actions in order. file writes into projects/<session>/ (200 KB cap, no .git/node_modules, no escape); start resolves the Live Preview URL; build checks the entry point. shell is NOT executed (no sandbox on this host — refused with the reason) and supabase has no target here (this site uses Firebase). Use it to apply a model-produced artifact in one call instead of one write_to_file call per file.',
    parameters: { type: Type.OBJECT, properties: {
      artifact: S('The full <boltArtifact title="…">…</boltArtifact> text, with one <boltAction> per action. file actions need filePath="…" and the file content as the tag body.'),
      sessionId: S('Session project to apply to; omit for the current session. Must be this chat\'s own session — another chat\'s session is refused.'),
    }, required: ['artifact'] },
  },
  {
    name: 'build_site',
    description: 'Build a full site through an external builder (Google AI Studio or Lovable) driven by the browser worker: the worker opens the builder, pastes the prompt, waits for the build (up to ~10 min), downloads the ZIP and imports it into projects/<name>/. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY and a signed-in Google/Lovable session in the worker browser. If the builder shows a login page, the build stops with LOGIN_REQUIRED.',
    parameters: { type: Type.OBJECT, properties: {
      builder: S('Builder to use: "aistudio" or "lovable".'),
      prompt: S('What to build — the full prompt sent to the builder.'),
      projectName: S('Project folder name (default nexus-site).'),
      github: S('Optional GitHub repo name for the builder’s own Publish → Push to GitHub step.'),
    }, required: ['builder', 'prompt'] },
  },
  {
    name: 'deploy_site',
    description: 'One-click deploy of the current built project: build-check → push to GitHub → trigger the Render deploy hook. Returns IMMEDIATELY after starting the deploy job with its job id — the deploy itself runs in the background and the UI polls its live status (job reaches live/triggered/setup-needed/error). Needs GitHub connected (or GITHUB_TOKEN). If the Render deploy hook is not configured, the job reports the exact one-time setup instead of pretending to deploy.',
    parameters: { type: Type.OBJECT, properties: {
      repo: S('GitHub repo: owner/repo or a plain name (uses the connected account).'),
      branch: S('Branch (default main).'),
      sessionId: S('Session project to deploy; omit for the latest built project.'),
      isPrivate: B('Create the repo as private when it must be created (default false).'),
    }, required: ['repo'] },
  },
  {
    name: 'web_search',
    description: 'Live web search — searches the web (multi-provider chain where available, then SearXNG, DuckDuckGo, Wikipedia; free turns skip the worker leg and results are not Google grounding) and returns results with source URLs. Answer FROM these results, never from memory when results exist, and list the source URLs under a Sources: line. If it returns no results, say so honestly instead of inventing an answer.',
    parameters: { type: Type.OBJECT, properties: { query: S('Search query.') }, required: ['query'] },
  },
  {
    name: 'read_page',
    description: 'Fetch a web page and return its readable text (tags stripped, first 3000 chars). No JS rendering — JS-heavy pages need browse_task instead.',
    parameters: { type: Type.OBJECT, properties: { url: S('Page URL.') }, required: ['url'] },
  },
  {
    name: 'generate_image_pollinations',
    description: 'Generate one image with Pollinations (free, no key, Flux model). The prompt is sent to image.pollinations.ai in the URL — never put secrets in it. Saves under public/generated/ plus a copy in the session project (generated/) and returns imageUrl + projectPath; reference projectPath from built sites so the image survives deploy.',
    parameters: { type: Type.OBJECT, properties: {
      prompt: S('Image prompt (trimmed to 300 chars).'),
      width: I('Width in px (default 512).'), height: I('Height in px (default 512).'),
    }, required: ['prompt'] },
  },
  {
    name: 'file_grep',
    description: 'Search the workspace files for lines containing a query (case-insensitive substring, max 20 lines, each filename:lineno: line).',
    parameters: { type: Type.OBJECT, properties: { query: S('Text to search for.') }, required: ['query'] },
  },
  {
    name: 'local_rag',
    description: 'Zero-token retrieval over the user’s own corpus (workspace project files + saved goals): TF-IDF ranking, top 5 passages with snippets. Returns FOUND with passages, or NOT_FOUND (fall through to the LLM — never invent an answer).',
    parameters: { type: Type.OBJECT, properties: {
      query: S('Question to search the local corpus for.'), topK: I('How many passages (default 5).'),
    }, required: ['query'] },
  },
  {
    name: 'vector_store',
    description: 'Small vector store over the local corpus (hash embeddings, 128 dims — lexical similarity, not meaning; persisted to disk). Actions: add (id+text), search (query), list, remove (id), clear. On search, local_rag passages are scored alongside the stored entries without modifying the store.',
    parameters: { type: Type.OBJECT, properties: {
      action: S('add | search | list | remove | clear.'),
      id: S('Entry id (add/remove).'), text: S('Text to store (add).'),
      query: S('Query text (search).'), topK: I('How many hits (default 5).'),
    }, required: ['action'] },
  },
  {
    name: 'public_api_discovery',
    description: 'Search a bundled offline snapshot (200 free public APIs, checked Nov 2026) — no key, no network. Blank query lists categories; "nokey" lists no-key APIs; a category name lists that category; otherwise keyword search (max 10 shown).',
    parameters: { type: Type.OBJECT, properties: {
      query: S('Keyword, category name, "nokey", or blank to list categories.'),
    }, required: [] },
  },
  {
    name: 'free_tier_directory',
    description: 'Search a bundled offline snapshot (45 free-tier services across hosting/database/email/storage/monitoring/AI/maps/auth, checked Nov 2026) — no key, no network. Give a need ("host a website", "database") for the best no-card match, or a keyword to search.',
    parameters: { type: Type.OBJECT, properties: {
      query: S('A need (e.g. "host a website") or a keyword (e.g. "postgres").'),
    }, required: [] },
  },
  {
    name: 'desh_api',
    description: 'Bangladesh helpers. Offline (no key): divisions, districts <division>, number <n> (Bengali words), taka <amount> (taka in words / lakh-crore format), date <yyyy-mm-dd> (Bangla calendar), nid <number> (format check only), plate <plate> (format check only), tax <monthly income> (annual tax by slabs), zakat <assets>, bijoy <text> (Bijoy→Unicode), unicode <text> (Unicode→Bijoy). Live (no key, cached): banks, branches <bank-code> [district], gold, unions <upazila-slug>.',
    parameters: { type: Type.OBJECT, properties: {
      command: S('Subcommand, e.g. "districts ঢাকা", "number 1250", "tax 30000", "banks", "gold".'),
    }, required: ['command'] },
  },
  {
    name: 'browse_task',
    description: 'Run a natural-language browser task on the user’s browser worker (POST /api/browse): open pages, search, read, click through. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      task: S('What the browser should do, in plain language.'), url: S('Optional starting URL.'),
    }, required: ['task'] },
  },
  {
    name: 'browse_job',
    description: 'Run a structured browser job on the worker (read/screenshot/fill/download): creates the job and polls up to 10 min. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY. A paused job (CAPTCHA/login) returns its job id — resume it with browse_resume after the user solves the challenge.',
    parameters: { type: Type.OBJECT, properties: {
      type: S('Job type: read | screenshot | fill | download (default read).'),
      url: S('Target URL (required).'),
      selector: S('Optional CSS selector.'),
      submit: B('Submit the form after filling (fill jobs).'),
    }, required: ['url'] },
  },
  {
    name: 'browse_vision',
    description: 'Answer a question about a web page using a screenshot only when the page text cannot answer it (text first, screenshot last resort; screenshot capped at 120 KB). Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      url: S('Page URL.'), question: S('Question about the page.'),
    }, required: ['url', 'question'] },
  },
  {
    name: 'browse_resume',
    description: 'Resume a paused browser job after the user solved its CAPTCHA/login challenge in the live browser tab. Harvests that tab\u2019s cookies and hands them to the job, so it resumes signed in instead of hitting the challenge again. Pass sessionId for the tab where the challenge was solved (defaults to the active live tab).',
    parameters: { type: Type.OBJECT, properties: {
      jobId: S('Paused job id from browse_job.'),
      sessionId: S('Live browser session id of the tab where the user solved the challenge (optional — defaults to the active live tab).'),
    }, required: ['jobId'] },
  },
  {
    name: 'browser_goto',
    description: 'Open a URL in the live browser. First call in a turn starts live tab 1; later calls navigate the ACTIVE tab — unless new_tab is true, which opens a NEW tab (max 4 tabs at once; the worker pool holds 4). You drive ONE tab at a time: act on a tab, then the next (round-robin), never two at once. The user watches the same tabs live in the Browser tab, so narrate what you are doing there. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      url: S('URL to open in the live browser (required).'),
      new_tab: B('Open a NEW live tab instead of navigating the current one (default false).'),
    }, required: ['url'] },
  },
  {
    name: 'browser_click',
    description: 'Click in a live browser tab (browser_goto first). Prefer ref=e12 from the latest [LIVE ELEMENTS] snapshot — it clicks the exact element instead of guessed coordinates. Otherwise pass a selector, or x + y viewport coordinates. Pass expect_url / expect_text when the click must land somewhere specific — the click is verified and retried once if it does not. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      x: I('Viewport x coordinate in CSS pixels.'),
      y: I('Viewport y coordinate in CSS pixels.'),
      selector: S('Optional CSS selector to click instead of coordinates.'),
      ref: S('Element id from the latest [LIVE ELEMENTS] snapshot (e.g. "e12") — clicks that element directly. Refs expire after the next action; use the latest snapshot.'),
      expect_url: S('Optional URL the click should land on (substring) — verified after the click, retried once if it does not.'),
      expect_text: S('Optional text that should appear on the page after the click — verified after the click, retried once if it is missing.'),
      button: S('Mouse button: left (default) | right | middle.'),
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: [] },
  },
  {
    name: 'browser_type',
    description: 'Type text into a live browser tab (browser_goto first) — focuses the selector first when given, otherwise types into the currently focused field. A ref from the latest [LIVE ELEMENTS] snapshot (e.g. "e12") also focuses the field. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      text: S('Text to type.'),
      selector: S('Optional CSS selector of the field to type into.'),
      ref: S('Element id from the latest [LIVE ELEMENTS] snapshot (e.g. "e12") — types into that field.'),
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: ['text'] },
  },
  {
    name: 'browser_press_key',
    description: 'Press a key in a live browser tab (browser_goto first): Enter, Tab, Escape, ArrowDown, ArrowUp, PageDown, Backspace, etc. Control+r reloads the page. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      key: S('Key name, e.g. "Enter", "Tab", "Escape", "ArrowDown".'),
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: ['key'] },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture the current frame of a live browser tab (browser_goto first). The frame is shown to the user in the Browser tab; the result confirms the capture and its size. For a vision answer about a page, use browse_vision instead. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: [] },
  },
  {
    name: 'browser_list_tabs',
    description: 'List the live browser tabs open in this turn (number, URL, which is active). Use it before acting on a tab the user opened in the Browser tab, or when you have lost track of which tabs are open. Max 4 tabs at once.',
    parameters: { type: Type.OBJECT, properties: {}, required: [] },
  },
  {
    name: 'browser_back',
    description: 'Go back to the previous page in a live browser tab (browser_goto first) — the tab\'s own history, like a browser back button. Reports "already at the first page" instead of failing when there is no previous page. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: [] },
  },
  {
    name: 'browser_forward',
    description: 'Go forward to the next page in a live browser tab (browser_goto first) — after browser_back, like a browser forward button. Reports "already at the latest page" instead of failing when there is no next page. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: [] },
  },
  {
    name: 'browser_reload',
    description: 'Reload the current page in a live browser tab (browser_goto first) — re-fetches the page, like a browser reload button. Use it when a page looks stale or a load failed halfway. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: [] },
  },
  {
    name: 'browser_hover',
    description: 'Move the pointer over a spot in a live browser tab without clicking (browser_goto first) — opens hover menus and tooltips. Pass x + y viewport coordinates, or a selector. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      x: I('Viewport x coordinate in CSS pixels.'),
      y: I('Viewport y coordinate in CSS pixels.'),
      selector: S('Optional CSS selector to hover instead of coordinates.'),
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: [] },
  },
  {
    name: 'browser_find',
    description: 'Find text on the live browser page (browser_goto first) — Ctrl+F for the live tab. Returns how many matches exist and which one is now highlighted + scrolled into view. Pass index to jump to a later match (0 = first, wraps around). Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      query: S('Text to find on the page (required, max 200 chars).'),
      index: I('Which match to jump to (default 0 = first; wraps around).'),
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: ['query'] },
  },
  {
    name: 'browser_copy_text',
    description: 'Read the live browser page\'s visible text (browser_goto first) — the copy path for a page shown as an image stream, where true text selection is impossible. Returns the page text (capped at 8000 chars) so you can quote or copy from it. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: [] },
  },
  {
    name: 'browser_reader',
    description: 'Read the live browser page as a clean article (browser_goto first) — strips navigation, ads, headers/footers and forms and returns the title + article text (capped at 8000 chars). Use it when the user asks what an article or page says, instead of browser_copy_text\'s raw visible text. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: [] },
  },
  {
    name: 'browser_translate',
    description: 'Translate the live browser page\'s text (browser_goto first) into another language — free, via the site\'s own free model (no paid API, no key). Default target is Bengali (bn), the user\'s language. Returns the translated text (capped at 8000 chars of source). Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      target_lang: S('Target language code, e.g. "bn" (Bengali, default), "en", "hi", "ur", "ar".'),
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: [] },
  },
  {
    name: 'browser_viewport',
    description: 'Switch the live browser tab between desktop mode (1366px + desktop user agent) and mobile mode (360px + mobile user agent + touch) (browser_goto first) — check how the page looks on a phone, or force the desktop site. A custom width/height is a plain resize. Needs BROWSER_WORKER_URL + BROWSER_WORKER_KEY.',
    parameters: { type: Type.OBJECT, properties: {
      preset: S('Viewport preset: "mobile" (360px wide) or "desktop" (1366px wide).'),
      width: I('Custom width in px (200–2000) — overrides preset when given.'),
      height: I('Custom height in px (200–2000) — with width.'),
      tab: S('Which live tab: its number (1-4, e.g. "2") or its session id. Omit for the active tab.'),
    }, required: [] },
  },
  {
    name: 'gmail_list',
    description: 'List the newest Gmail messages (subject + sender). Needs Google OAuth env (GOOGLE_OAUTH_CLIENT_ID/SECRET/REFRESH_TOKEN).',
    parameters: { type: Type.OBJECT, properties: { maxResults: I('How many (default 5).') }, required: [] },
  },
  {
    name: 'gmail_search',
    description: 'Search Gmail. Needs Google OAuth env.',
    parameters: { type: Type.OBJECT, properties: { query: S('Gmail search query.') }, required: ['query'] },
  },
  {
    name: 'gmail_send',
    description: 'Send an email from the connected Gmail account. Needs Google OAuth env.',
    parameters: { type: Type.OBJECT, properties: {
      to: S('Recipient email.'), subject: S('Subject.'), body: S('Plain-text body.'),
    }, required: ['to', 'subject', 'body'] },
  },
  {
    name: 'gmail_draft',
    description: 'Save a Gmail draft (does not send). Needs Google OAuth env.',
    parameters: { type: Type.OBJECT, properties: {
      to: S('Recipient email.'), subject: S('Subject.'), body: S('Plain-text body.'),
    }, required: ['to', 'subject', 'body'] },
  },
  {
    name: 'calendar_list',
    description: 'List upcoming Google Calendar events. Needs Google OAuth env.',
    parameters: { type: Type.OBJECT, properties: { maxResults: I('How many (default 5).') }, required: [] },
  },
  {
    name: 'calendar_create',
    description: 'Create a Google Calendar event. Needs Google OAuth env.',
    parameters: { type: Type.OBJECT, properties: {
      title: S('Event title.'), start: S('Start ISO datetime, e.g. 2026-12-01T10:00:00+06:00.'),
      end: S('End ISO datetime.'),
    }, required: ['title', 'start', 'end'] },
  },
  {
    name: 'drive_list',
    description: 'List Google Drive files (Drive scope sees only files this app created). Needs Google OAuth env.',
    parameters: { type: Type.OBJECT, properties: { query: S('Optional name filter.') }, required: [] },
  },
  {
    name: 'docs_create',
    description: 'Create a Google Doc with text. Needs Google OAuth env.',
    parameters: { type: Type.OBJECT, properties: {
      title: S('Document title.'), text: S('Body text.'),
    }, required: ['title'] },
  },
  {
    name: 'docs_read',
    description: 'Read a Google Doc by name. Needs Google OAuth env.',
    parameters: { type: Type.OBJECT, properties: { name: S('Document name.') }, required: ['name'] },
  },
  {
    name: 'remind',
    description: 'Reminders: add ("in 30 minutes :: message" or "at 18:30 :: message", Asia/Dhaka), list, due (fired reminders to surface in chat), or clear (acknowledge fired reminders so due stops re-listing them). The server fires them while awake; on Render free the server sleeps when idle, so a reminder may fire late.',
    parameters: { type: Type.OBJECT, properties: {
      action: S('add | list | due | clear.'), input: S('For add: "in 30 minutes :: message" or "at 18:30 :: message".'),
    }, required: ['action'] },
  },
  {
    name: 'goals',
    description: 'Goals: list, add ("add :: title"), or progress ("progress :: title :: 50"). Stored on the server.',
    parameters: { type: Type.OBJECT, properties: {
      action: S('list | add | progress.'), input: S('For add/progress: "add :: title" or "progress :: title :: 50".'),
    }, required: ['action'] },
  },
  {
    name: 'scheduled_browse',
    description: 'Scheduled browse watches (min interval 15 min): add a price watch ("price", url, target price) or an offer watch ("offer", url, keyword); list watches and their last hits; remove by id. The server checks them while awake.',
    parameters: { type: Type.OBJECT, properties: {
      action: S('add | list | remove.'), url: S('URL to watch (add).'),
      kind: S('price | offer (add).'), keyword: S('Keyword to watch for (offer).'),
      targetPrice: I('Target price in BDT (price).'), intervalMinutes: I('Check interval, min 15 (default 60).'),
      id: S('Watch id (remove).'),
    }, required: ['action'] },
  },
];

export const NEXUS_TOOL_NAMES = new Set(nexusTools.map((t) => t.name));

/** Audit pass3 HIGH: Google Workspace tools act on the OWNER's connected
 * Google account (server-side GOOGLE_OAUTH_* refresh token) — reading
 * mail, sending mail, calendar/drive/docs. Owner-only at declaration
 * (geminiService filterCoreTools via OWNER_ONLY_CORE_TOOLS) AND at this
 * executor, so a non-owner pairing can neither see nor call them. The
 * legacy slot (no pairing) is the owner (SEC-H1 owner-open posture). */
export const GOOGLE_WORKSPACE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'gmail_list', 'gmail_search', 'gmail_send', 'gmail_draft',
  'calendar_list', 'calendar_create', 'drive_list', 'docs_create', 'docs_read',
]);

// ---------------------------------------------------------------------------
// Executors
// ---------------------------------------------------------------------------
function stripCodeFences(text: string): string {
  let t = text.trim();
  t = t.replace(/^```(?:html|xml)?\s*\n?/i, '').replace(/\n?```\s*$/i, '');
  return t.trim();
}

async function execGithubPush(args: ToolArgs, pairingId?: string | null, googleSub?: string | null): Promise<ToolResult> {
  // R2-P3-S19-L4: validate the declared-required fields up front —
  // an empty repo/message used to sail through to a confusing
  // downstream GitHub error (and an empty branch defeated the
  // 'main' default, the L2 empty-string bug).
  const missing = missingGithubField(args, ['repo', 'message']);
  if (missing) return { error: `${missing} is required.` };
  const filesInput: unknown = args.files;
  if (!Array.isArray(filesInput) || !filesInput.length) {
    return { error: 'github_push needs files: [{repoPath, content}].' };
  }
  const files = filesInput.map((f) => {
    const rec: Record<string, unknown> = isRecord(f) ? f : {};
    return {
      repoPath: toolString(rec.repoPath),
      content: toolString(rec.content),
      isBinary: toolBool(rec.isBinary) ?? false,
    };
  });
  // Pass1 A10-M3: caps + validation BEFORE any side effect (the old
  // path created the repo first, then sanitised; file count/size
  // were unbounded on the direct path). pushFilesToGitHub enforces
  // the same caps again for its other callers.
  if (files.length > 500) return { error: `github_push refused: ${String(files.length)} files (cap 500 per push).` };
  let pushTotalBytes = 0;
  for (const f of files) {
    const bytes = Buffer.byteLength(f.content, 'utf-8');
    if (bytes > 1024 * 1024) return { error: `github_push refused: ${f.repoPath} is over the 1 MB per-file cap.` };
    pushTotalBytes += bytes;
    if (!sanitizeRepoPath(f.repoPath)) {
      return { error: `github_push refused: path "${f.repoPath}" is blocked (secret/protected/workflow path or invalid). Nothing was pushed.` };
    }
  }
  if (pushTotalBytes > 32 * 1024 * 1024) return { error: 'github_push refused: total content over the 32 MB cap.' };
  const pushBranch = toolStringOr(args, 'branch', 'main');
  if (!isValidGitBranchName(pushBranch)) return { error: `github_push refused: "${pushBranch}" is not a valid branch name.` };
  const pushOwner = toolString(args.owner).trim();
  const pushRepo = toolString(args.repo).trim();
  if (pushOwner) {
    try { parseOwnerRepo(`${pushOwner}/${pushRepo}`); } catch (err: unknown) { return { error: errMsg(err) }; }
    const allowRefusal = await directGithubWriteRefusal(pushOwner, pushRepo, googleSub);
    if (allowRefusal) return { error: allowRefusal };
  }
  const priv = toolBoolStrict(args.isPrivate, 'isPrivate');
  if (priv.error) return { error: priv.error };
  try {
    const result = await pushFilesToGitHub({
      owner: pushOwner || undefined,
      repo: pushRepo,
      branch: pushBranch,
      message: toolString(args.message).trim(),
      files,
      isPrivate: priv.value,
      googleSub: googleSub ?? null,
      // C4 (2026-12-02): push with THIS pairing's token, never the legacy one.
      pairingId: pairingId ?? null,
    });
    // M-s09: name the files the path guard withheld — a push that
    // silently lacked a requested file used to read as a full
    // success ("Pushed N file(s)") with no mention of the drop.
    const skippedNote = result.skipped.length
      ? ` Skipped ${String(result.skipped.length)} file(s) blocked by the push guard: ${result.skipped.join(', ')}.`
      : '';
    return { success: true, message: `Pushed ${String(result.filesPushed)} file(s): ${result.commitUrl}${skippedNote}` };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

/** R2-P1-S19-L5/M3 + R2-P2-S19-L2: shared GitHub write validation —
 * required fields and connected state first, with the same "GitHub is
 * not connected" message execGithubRepos uses, instead of raw 422s. */
function missingGithubField(args: ToolArgs, fields: string[]): string | null {
  for (const f of fields) {
    if (!toolString(args[f]).trim()) return f;
  }
  return null;
}

async function githubWriteToken(pairingId?: string | null): Promise<string> {
  try {
    return await resolveGitHubToken(undefined, pairingId ?? null);
  } catch (err: unknown) {
    // Pass1 A10-L3: credential problems surface; plain
    // not-connected keeps the friendly GITHUB_NOT_CONNECTED path.
    if (isCredentialProblem(err)) {
      throw new Error(`GitHub credential problem: ${err instanceof Error ? err.message : String(err)} Reconnect GitHub in Keys.`);
    }
    return '';
  }
}

const GITHUB_NOT_CONNECTED = 'GitHub is not connected. Connect GitHub once in the UI or set GITHUB_TOKEN.';

/** Trimmed string arg with fallback — an empty-string arg must not
 * defeat the default (L2: `base: ""` used to send an empty base). */
function toolStringOr(args: ToolArgs, field: string, fallback: string): string {
  const v = toolString(args[field]).trim();
  return v || fallback;
}

/** R2-P1-S19-M3: PRs are draft by default (repo-work policy). L2:
 * string "0"/"no"/"off" also mean not-draft, not just "false". */
function toolDraft(args: ToolArgs): boolean {
  const d = args.draft;
  if (d === undefined || d === null) return true;
  if (typeof d === 'string') return !['false', '0', 'no', 'off'].includes(d.trim().toLowerCase());
  return Boolean(d);
}

/** L2: labels arrive as a comma-separated string (declared shape) or
 * an array — normalise to a clean string list, or undefined. */
function toolLabels(args: ToolArgs): string[] | undefined {
  const raw = args.labels;
  const list = typeof raw === 'string'
    ? raw.split(',')
    : Array.isArray(raw) ? raw.map((x) => toolString(x)) : [];
  const labels = list.map((x) => x.trim()).filter((x) => x.length > 0 && x.length <= 50).slice(0, 20); // Pass3 C10-L8 per-label cap
  return labels.length ? labels : undefined;
}

async function execGithubCreateRepo(args: ToolArgs, pairingId?: string | null, googleSub?: string | null): Promise<ToolResult> {
  const name = toolString(args.name, '').trim();
  // L2: GitHub repo-name rules + connected state, before the API call.
  if (!name || name.length > 100 || !/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..' || name.includes('..') || name.startsWith('-') || name.endsWith('-') || name.endsWith('.') || name.endsWith('.git')) {
    return { error: 'Repository name must be 1-100 characters of letters, digits, ".", "-" or "_" (no "/" or spaces).' };
  }
  try {
    const token = await githubWriteToken(pairingId);
    if (!token) return { error: GITHUB_NOT_CONNECTED };
    const Octokit = await loadOctokit();
    const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
    // B10-M1(c): create-then-push must not reach a non-allowlisted
    // repo — check the would-be full name before creating.
    {
      const { data: me } = await octokit.rest.users.getAuthenticated();
      const allowRefusal = await directGithubWriteRefusal(me.login, name, googleSub);
      if (allowRefusal) return { error: allowRefusal };
    }
    const priv = toolBoolStrict(args.private, 'private');
    if (priv.error) return { error: priv.error };
    const description = typeof args.description === 'string' && args.description ? args.description.slice(0, 350) : 'Built with Nexus AI Studio';
    const keyRefusal = keyMaterialRefusal(description);
    if (keyRefusal) return { error: keyRefusal };
    const { data } = await octokit.rest.repos.createForAuthenticatedUser({
      name,
      description,
      private: priv.value ?? false,
      auto_init: false,
    });
    return { success: true, message: `Created repository ${data.full_name}: ${data.html_url}` };
  } catch (err: unknown) {
    if (errStatus(err) === 403 || errStatus(err) === 404) {
      return { error: 'GitHub App installation tokens cannot create repos — use a PAT with repo scope (connect GitHub with a PAT, or set GITHUB_TOKEN).' };
    }
    return { error: errMsg(err) };
  }
}

async function execGithubRepos(args: ToolArgs, pairingId?: string | null): Promise<ToolResult> {
  try {
    if (args.username) {
      // B10-L6: validate username shape; list up to 100 with a
      // truncation note instead of a silent 30 cap.
      const username = toolString(args.username).trim();
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(username)) return { error: 'username must be a GitHub login.' };
      // Pass1 A10-L7: another user's PUBLIC repos are listed
      // anonymously — the authenticated client spent the caller's
      // rate limit (and identity) for a public read.
      const Octokit = await loadOctokit();
      const anon = new Octokit({ request: { timeout: 30_000 } });
      const { data } = await anon.rest.repos.listForUser({ username, per_page: 100, sort: 'updated' });
      if (!data.length) return { success: true, message: `No public repos for ${toolString(args.username)}.` };
      return { success: true, message: scrubKeyMaterial(data.map((r) => `• ${r.full_name} — ${r.description || ''}`).join('\n')) + (data.length >= 100 ? '\n(Showing the 100 most recently updated — there may be more.)' : '') };
    }
    const token = await resolveGitHubToken(undefined, pairingId ?? null).catch(() => '');
    if (!token) return { error: GITHUB_NOT_CONNECTED };
    const octokit = await githubClient(pairingId);
    const { data } = await octokit.rest.repos.listForAuthenticatedUser({ per_page: 100, sort: 'updated' });
    if (!data.length) return { success: true, message: 'No repos yet.' };
    return { success: true, message: scrubKeyMaterial(data.map((r) => `• ${r.full_name} — ${r.description || ''}`).join('\n')) + (data.length >= 100 ? '\n(Showing the 100 most recently updated — there may be more.)' : '') };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

async function execGithubFile(args: ToolArgs, pairingId?: string | null): Promise<ToolResult> {
  const missing = missingGithubField(args, ['owner', 'repo', 'path']);
  if (missing) return { error: `${missing} is required.` };
  // B10-M8: never hand secret files to the model.
  if (isSecretPath(toolString(args.path)) || isArchiveExcludedBasename(toolString(args.path))) {
    return { error: 'Refusing to read a secret file through github_file.' };
  }
  try {
    const octokit = await githubClient(pairingId);
    const { data } = await octokit.rest.repos.getContent({
      owner: toolString(args.owner), repo: toolString(args.repo), path: toolString(args.path),
    });
    if (Array.isArray(data) || data.type !== 'file') return { error: 'That path is not a file.' };
    // L2: the contents API returns no base64 for files over 1 MB
    // (encoding "none") — that used to read as empty/garbled success.
    if (data.encoding !== 'base64' || (data.size > 0 && !data.content)) {
      return { error: `That file is too large to read through the contents API (${String(data.size)} bytes; over 1 MB returns no content). Clone/import the repo instead.` };
    }
    const buf = Buffer.from(data.content.replace(/\n/g, ''), 'base64');
    if (buf.includes(0)) return { error: 'That file is binary — github_file only reads text files.' };
    return { success: true, message: cap(scrubKeyMaterial(buf.toString('utf-8'))) };
  } catch (err: unknown) {
    // Pass1 A10-L3: a 404 may mean "private repo, no usable token"
    // — say so instead of a bare not-found.
    return { error: errStatus(err) === 404 ? 'File not found (if this is a private repo, connect GitHub in Keys — anonymous reads only see public repos).' : errMsg(err) };
  }
}

async function execGithubIssues(args: ToolArgs, kind: 'issues' | 'prs', pairingId?: string | null): Promise<ToolResult> {
  const missing = missingGithubField(args, ['owner', 'repo']);
  if (missing) return { error: `${missing} is required.` };
  try {
    const octokit = await githubClient(pairingId);
    const listFn = kind === 'issues' ? octokit.rest.issues.listForRepo : octokit.rest.pulls.list;
    const { data } = await listFn({ owner: toolString(args.owner), repo: toolString(args.repo), state: 'open', per_page: 10 });
    if (!data.length) return { success: true, message: `No open ${kind}.` };
    return { success: true, message: scrubKeyMaterial(data.map((i) => `• #${String(i.number)} ${'pull_request' in i && i.pull_request ? '[PR] ' : ''}${i.title}`).join('\n')) };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

async function execGithubCreateIssue(args: ToolArgs, pairingId?: string | null, googleSub?: string | null): Promise<ToolResult> {
  try {
    const missing = missingGithubField(args, ['owner', 'repo', 'title']);
    if (missing) return { error: `${missing} is required.` };
    const allowRefusal = await directGithubWriteRefusal(toolString(args.owner), toolString(args.repo), googleSub);
    if (allowRefusal) return { error: allowRefusal };
    const keyRefusal = keyMaterialRefusal(toolString(args.title), args.body ? toolString(args.body) : undefined);
    if (keyRefusal) return { error: keyRefusal };
    const token = await githubWriteToken(pairingId);
    if (!token) return { error: GITHUB_NOT_CONNECTED };
    const Octokit = await loadOctokit();
    const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
    const { data } = await octokit.rest.issues.create({
      owner: toolString(args.owner), repo: toolString(args.repo),
      title: toolString(args.title).slice(0, 256), body: args.body ? toolString(args.body).slice(0, 65536) : undefined,
      // L2: declared labels were never passed through.
      labels: toolLabels(args),
    });
    return { success: true, message: `Issue created: #${String(data.number)} — ${data.html_url}` };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

async function execGithubCreatePr(args: ToolArgs, pairingId?: string | null, googleSub?: string | null): Promise<ToolResult> {
  try {
    const missing = missingGithubField(args, ['owner', 'repo', 'title', 'head']);
    if (missing) return { error: `${missing} is required.` };
    const allowRefusal = await directGithubWriteRefusal(toolString(args.owner), toolString(args.repo), googleSub);
    if (allowRefusal) return { error: allowRefusal };
    const keyRefusal = keyMaterialRefusal(toolString(args.title), args.body ? toolString(args.body) : undefined);
    if (keyRefusal) return { error: keyRefusal };
    {
      // B10-L1: cross-fork head form user:branch is legal.
      const headRaw = toolString(args.head);
      const colon = headRaw.indexOf(':');
      const headBranch = colon > 0 ? headRaw.slice(colon + 1) : headRaw;
      const headUserOk = colon <= 0 || /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(headRaw.slice(0, colon));
      if (!headUserOk || !isValidGitBranchName(headBranch) || !isValidGitBranchName(toolStringOr(args, 'base', 'main'))) {
        return { error: 'head/base must be valid branch names (head may be user:branch for a fork).' };
      }
    }
    const token = await githubWriteToken(pairingId);
    if (!token) return { error: GITHUB_NOT_CONNECTED };
    const Octokit = await loadOctokit();
    const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
    const { data } = await octokit.rest.pulls.create({
      owner: toolString(args.owner), repo: toolString(args.repo),
      title: toolString(args.title).slice(0, 256), body: args.body ? toolString(args.body).slice(0, 65536) : undefined,
      head: toolString(args.head), base: toolStringOr(args, 'base', 'main'),
      draft: toolDraft(args),
    });
    return { success: true, message: `Created pull request: ${data.html_url}` };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

async function execGithubPullRequest(args: ToolArgs, pairingId?: string | null, googleSub?: string | null): Promise<ToolResult> {
  try {
    const action = toolStringOr(args, 'action', 'list');
    // R2-P1-S19-M3: any action other than "create" used to fall through
    // to a list — a typo like "creat" silently did the wrong operation.
    if (action !== 'create' && action !== 'list') return { error: `Unknown github_pull_request action "${action}" — use "create" or "list".` };
    if (action === 'create') return await execGithubCreatePr(args, pairingId, googleSub);
    const missing = missingGithubField(args, ['owner', 'repo']);
    if (missing) return { error: `${missing} is required.` };
    const octokit = await githubClient(pairingId);
    const { data } = await octokit.rest.pulls.list({ owner: toolString(args.owner), repo: toolString(args.repo), state: 'open', per_page: 10 });
    if (!data.length) return { success: true, message: 'No open pull requests.' };
    return { success: true, message: scrubKeyMaterial(data.map((p) => `• #${String(p.number)} ${p.title} (${p.head.ref} → ${p.base.ref})`).join('\n')) };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

async function execGithubIssuesUnified(args: ToolArgs, pairingId?: string | null, googleSub?: string | null): Promise<ToolResult> {
  const action = toolStringOr(args, 'action', 'list');
  try {
    // L2: unknown action used to silently list (the M3 bug, sibling tool).
    if (action !== 'create' && action !== 'comment' && action !== 'list') {
      return { error: `Unknown github_issues action "${action}" — use "list", "create" or "comment".` };
    }
    if (action === 'create') return await execGithubCreateIssue(args, pairingId, googleSub);
    if (action === 'comment') {
      const missing = missingGithubField(args, ['owner', 'repo', 'body']);
      if (missing) return { error: `${missing} is required.` };
      // Pass3 C10-L8: strict number — boolean true / "1e3" must not
      // coerce into an issue number.
      const number = typeof args.number === 'number' && Number.isInteger(args.number)
        ? args.number
        : typeof args.number === 'string' && /^\d+$/.test(args.number.trim())
          ? Number(args.number.trim())
          : NaN;
      if (!Number.isInteger(number) || number <= 0) return { error: 'number must be a positive issue number to comment on an issue.' };
      const keyRefusal = keyMaterialRefusal(toolString(args.body));
      if (keyRefusal) return { error: keyRefusal };
      // B10-M1(b): comment is a write — allowlist applies.
      const allowRefusal = await directGithubWriteRefusal(toolString(args.owner), toolString(args.repo), googleSub);
      if (allowRefusal) return { error: allowRefusal };
      const token = await githubWriteToken(pairingId);
      if (!token) return { error: GITHUB_NOT_CONNECTED };
      const Octokit = await loadOctokit();
      const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
      const { data } = await octokit.rest.issues.createComment({
        owner: toolString(args.owner), repo: toolString(args.repo),
        issue_number: number, body: toolString(args.body).slice(0, 65536),
      });
      return { success: true, message: `Comment added: ${data.html_url}` };
    }
    return await execGithubIssues(args, 'issues', pairingId);
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

async function execGithubActions(args: ToolArgs, pairingId?: string | null, googleSub?: string | null): Promise<ToolResult> {
  try {
    const action = toolStringOr(args, 'action', 'list_runs');
    // L2: unknown action used to silently list runs.
    if (action !== 'trigger' && action !== 'list_runs') {
      return { error: `Unknown github_actions action "${action}" — use "list_runs" or "trigger".` };
    }
    const missing = missingGithubField(args, ['owner', 'repo']);
    if (missing) return { error: `${missing} is required.` };
    const owner = toolString(args.owner);
    const repo = toolString(args.repo);
    if (action === 'trigger') {
      const workflow = toolString(args.workflow, '').trim();
      if (!workflow) return { error: 'workflow is required to trigger a run (e.g. "ci.yml").' };
      const ref = toolStringOr(args, 'ref', 'main');
      const allowRefusal = await directGithubWriteRefusal(owner, repo, googleSub);
      if (allowRefusal) return { error: allowRefusal };
      if (!isValidGitBranchName(ref)) return { error: 'ref must be a valid branch name.' };
      const token = await githubWriteToken(pairingId);
      if (!token) return { error: GITHUB_NOT_CONNECTED };
      const Octokit = await loadOctokit();
      const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
      await octokit.rest.actions.createWorkflowDispatch({ owner, repo, workflow_id: workflow, ref });
      return { success: true, message: `Triggered workflow ${workflow} on ${ref}. Check github_actions list_runs in a minute for the result.` };
    }
    const octokit = await githubClient(pairingId);
    const { data } = await octokit.rest.actions.listWorkflowRunsForRepo({
      owner, repo, per_page: 5,
      ...(args.branch ? { branch: toolString(args.branch) } : {}),
    });
    if (!data.workflow_runs.length) return { success: true, message: 'No workflow runs found.' };
    return { success: true, message: scrubKeyMaterial(data.workflow_runs.map((r) => `• ${(r.name ?? '')} #${String(r.run_number)} — ${(r.status ?? '')}${r.conclusion ? ` / ${r.conclusion}` : ''} (${(r.head_branch ?? '')}) ${r.html_url}`).join('\n')) };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

/**
 * RAM S08 security fix (P09 audit): validate a release's upload_url
 * before the GitHub Bearer token is attached to the streamed asset
 * upload. The old Octokit uploadReleaseAsset used Octokit's hardcoded
 * uploads.github.com endpoint; the streamed upload trusts the host the
 * createRelease response names, so a spoofed/compromised response
 * could exfiltrate the token. Require https + exactly
 * uploads.github.com (no userinfo, no non-443 port) and return the
 * template-stripped base URL, or null to fail into the release
 * rollback path without sending anything.
 */
export function validateReleaseUploadUrl(raw: unknown): string | null {
  const base = String(raw || '').replace(/\{\?name,label\}$/, '');
  if (!base) return null;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'uploads.github.com' ||
    url.username ||
    url.password ||
    (url.port !== '' && url.port !== '443')
  ) {
    return null;
  }
  return base;
}

/** Pass3 C10-M7 + Pass4 M4: release asset scan. Format is SNIFFED
 * from magic bytes (a zip renamed site.bin/.apk/.jar used to skip
 * the scan entirely); entry names AND the contents of ALL entries
 * are key-scanned — not only text-named ones (a key hidden in
 * photo.png / data.bin used to pass unscanned). Scanning stays
 * size-capped (1 MB per entry, 8 MB total) and anything beyond the
 * caps, >5000 entries, or a short read refuses instead of silently
 * passing. Returns error or null. */
const RELEASE_SCAN_TEXT_EXT = new Set(['txt', 'md', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'html', 'htm', 'css', 'xml', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'env', 'sh', 'py', 'rb', 'php', 'java', 'kt', 'go', 'rs', 'c', 'h', 'cpp', 'sql', 'properties', 'gradle', 'plist', 'pem', 'key', 'csv', 'log']);
function releaseEntryIsText(name: string): boolean {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  return RELEASE_SCAN_TEXT_EXT.has(ext) || !name.split('/').pop()?.includes('.');
}
async function scanReleaseArchive(
  handle: Awaited<ReturnType<typeof fs.open>>,
  assetName: string,
): Promise<string | null> {
  const refuse = (why: string) => `assetPath refused: ${why}`;
  try {
    const st = await handle.stat();
    const readExact = async (len: number, pos: number): Promise<Buffer | null> => {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await handle.read(buf, 0, len, pos);
      return bytesRead === len ? buf : null;
    };
    const checkName = (n: string): string | null => {
      const clean = n.replace(/^\.\//, '');
      if (isSecretPath(clean) || isArchiveExcludedBasename(clean)) {
        return refuse(`archive contains a secret file (${clean}) — remove it before publishing.`);
      }
      return null;
    };
    let scannedBytes = 0;
    const scanContent = (name: string, data: Buffer): string | null => {
      scannedBytes += data.length;
      if (scannedBytes > 8 * 1024 * 1024) return refuse('archive content too large to inspect for key material.');
      if (containsKeyMaterialBytes(data)) {
        return refuse(`archive entry ${name} contains key material — remove it before publishing.`);
      }
      return null;
    };
    const head = st.size > 0 ? await readExact(Math.min(512, st.size), 0) : Buffer.alloc(0);
    if (!head) return refuse('asset could not be read for inspection.');
    const isZip = head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b
      && ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06) || (head[2] === 0x07 && head[3] === 0x08));
    const isGzip = head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;
    const isTar = head.length >= 265 && head.subarray(257, 262).toString('ascii') === 'ustar';

    if (isZip) {
      const tailLen = Math.min(st.size, 1024 * 1024);
      const tail = await readExact(tailLen, st.size - tailLen);
      if (!tail) return refuse('zip archive could not be inspected (short read).');
      let eocd = -1;
      for (let i = tailLen - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
      }
      if (eocd < 0) return refuse('zip archive could not be inspected for secret entries.');
      const totalEntries = tail.readUInt16LE(eocd + 10);
      if (totalEntries > 5000) return refuse('zip archive has too many entries to inspect safely.');
      const cdSize = tail.readUInt32LE(eocd + 12);
      const cdOffset = tail.readUInt32LE(eocd + 16);
      if (cdSize > 8 * 1024 * 1024) return refuse('zip central directory too large to inspect.');
      const cd = await readExact(cdSize, cdOffset);
      if (!cd) return refuse('zip archive could not be inspected (short read).');
      let off = 0;
      let seen = 0;
      while (off + 46 <= cd.length && cd.readUInt32LE(off) === 0x02014b50) {
        seen += 1;
        if (seen > 5000) return refuse('zip archive has too many entries to inspect safely.');
        const method = cd.readUInt16LE(off + 10);
        const compSize = cd.readUInt32LE(off + 20);
        const rawSize = cd.readUInt32LE(off + 24);
        const nameLen = cd.readUInt16LE(off + 28);
        const extraLen = cd.readUInt16LE(off + 30);
        const commentLen = cd.readUInt16LE(off + 32);
        const localOff = cd.readUInt32LE(off + 42);
        const name = cd.subarray(off + 46, off + 46 + nameLen).toString('utf-8');
        const nameErr = checkName(name);
        if (nameErr) return nameErr;
        if (!name.endsWith('/')) { // Pass4 M4: every entry, any name
          // Cap BOTH sizes before allocating the read buffer: a
          // lying central directory (rawSize small, compSize huge)
          // must not force a giant allocation.
          if (rawSize > 1024 * 1024 || compSize > 2 * 1024 * 1024) return refuse(`archive entry ${name} is too large to inspect for key material.`);
          const lh = await readExact(30, localOff);
          if (!lh || lh.readUInt32LE(0) !== 0x04034b50) return refuse('zip archive could not be inspected (bad local header).');
          const dataOff = localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
          const comp = await readExact(compSize, dataOff);
          if (!comp) return refuse('zip archive could not be inspected (short read).');
          let data: Buffer;
          if (method === 0) data = comp;
          else if (method === 8) {
            const { inflateRawSync } = await import('node:zlib');
            data = inflateRawSync(comp, { maxOutputLength: 1024 * 1024 });
          } else return refuse(`archive entry ${name} uses an unsupported compression method and cannot be inspected.`);
          const contentErr = scanContent(name, data);
          if (contentErr) return contentErr;
        }
        off += 46 + nameLen + extraLen + commentLen;
      }
      return null;
    }

    if (isGzip || isTar) {
      let tar: Buffer | null = null;
      if (isGzip) {
        if (st.size > 5 * 1024 * 1024) return refuse('compressed archive too large to inspect for secret entries — publish the files uncompressed or split the asset.');
        const raw = await readExact(st.size, 0);
        if (!raw) return refuse('archive could not be inspected (short read).');
        const { gunzipSync } = await import('node:zlib');
        tar = gunzipSync(raw, { maxOutputLength: 64 * 1024 * 1024 });
      }
      // Tar walk over buffer (gzip) or positioned reads (plain).
      let off = 0;
      let seen = 0;
      let pendingName: string | null = null;
      for (;;) {
        const hdr = tar
          ? (off + 512 <= tar.length ? tar.subarray(off, off + 512) : null)
          : (off + 512 <= st.size ? await readExact(512, off) : null);
        if (!hdr) break;
        const rawName = hdr.subarray(0, 100).toString('utf-8').replace(/\0.*$/, '');
        if (!rawName) break;
        seen += 1;
        if (seen > 5000) return refuse('tar archive has too many entries to inspect safely.');
        const size = parseInt(hdr.subarray(124, 136).toString('ascii').trim() || '0', 8) || 0;
        const typeflag = String.fromCharCode(hdr[156] || 48);
        const prefix = hdr.subarray(345, 500).toString('utf-8').replace(/\0.*$/, '');
        const dataOff = off + 512;
        const readData = async (): Promise<Buffer | null> => tar
          ? (dataOff + size <= tar.length ? tar.subarray(dataOff, dataOff + size) : null)
          : readExact(size, dataOff);
        if (typeflag === 'L') { // GNU longname
          if (size > 1024 * 1024) return refuse('tar archive entry is too large to inspect for key material.');
          const d = await readData();
          if (!d) return refuse('tar archive could not be inspected (short read).');
          const contentErr = scanContent(rawName, Buffer.from(d)); // Pass4 M4
          if (contentErr) return contentErr;
          pendingName = d.toString('utf-8').replace(/\0.*$/, '');
        } else if (typeflag === 'x' || typeflag === 'g') { // pax extended header
          if (size > 1024 * 1024) return refuse('tar archive entry is too large to inspect for key material.');
          const d = await readData();
          if (!d) return refuse('tar archive could not be inspected (short read).');
          const contentErr = scanContent(rawName, Buffer.from(d)); // Pass4 M4
          if (contentErr) return contentErr;
          const m = d.toString('utf-8').match(/\d+ path=([^\n]*)\n/);
          if (m && typeflag === 'x') pendingName = m[1] as string;
        } else {
          const name = pendingName ?? (prefix ? `${prefix}/${rawName}` : rawName);
          pendingName = null;
          const nameErr = checkName(name);
          if (nameErr) return nameErr;
          if (size > 0) { // Pass4 M4: every entry, any name/typeflag
            if (size > 1024 * 1024) return refuse(`archive entry ${name} is too large to inspect for key material.`);
            const d = await readData();
            if (!d) return refuse('tar archive could not be inspected (short read).');
            const contentErr = scanContent(name, Buffer.from(d));
            if (contentErr) return contentErr;
          }
        }
        off += 512 + Math.ceil(size / 512) * 512;
      }
      return null;
    }

    // Non-archive asset: content-scan bounded text (notes.txt with
    // a key published unscanned before).
    if (releaseEntryIsText(assetName)) {
      if (st.size > 2 * 1024 * 1024) return refuse('text asset too large to inspect for key material.');
      const data = st.size > 0 ? await readExact(st.size, 0) : Buffer.alloc(0);
      if (!data) return refuse('asset could not be read for inspection.');
      if (containsKeyMaterialBytes(data)) return refuse('asset contains key material — remove it before publishing.');
    }
    return null;
  } catch {
    return 'assetPath refused: archive could not be inspected for secret entries.';
  }
}

async function execGithubRelease(args: ToolArgs, pairingId?: string | null, googleSub?: string | null): Promise<ToolResult> {
  try {
    const missing = missingGithubField(args, ['owner', 'repo', 'tag']);
    if (missing) return { error: `${missing} is required.` };
    const owner = toolString(args.owner).trim();
    const repo = toolString(args.repo).trim();
    const tag = toolString(args.tag).trim();
    // S19 F3: validate the asset BEFORE creating the release — the old
    // order published the release/tag first, so a bad asset left an
    // orphan public release and a retry failed on the existing tag.
    // RAM S08 (R06-6): the asset is STREAMED from its open handle at
    // upload time — the old code read it whole (<=100 MB Buffer, plus
    // Octokit's copy). The 100 MB cap itself is unchanged so the
    // owner's large-asset flow keeps working; only the buffering goes.
    let assetHandle: Awaited<ReturnType<typeof fs.open>> | null = null;
    let assetSize = 0;
    let assetName = '';
    if (args.assetPath !== undefined && args.assetPath !== null && args.assetPath !== '') {
      // L9: a truthy non-string assetPath used to become '' and resolve
      // to the cwd, surfacing a raw EISDIR instead of a validation error.
      if (typeof args.assetPath !== 'string' || !args.assetPath.trim()) {
        return { error: 'assetPath must be a workspace file path string.' };
      }
      // M1: canonicalise the root too — comparing realpath(file)
      // against an unresolved cwd rejected every legitimate asset
      // when cwd itself contained a symlink component.
      const workspaceRoot = await fs.realpath(process.cwd()).catch(() => path.resolve(process.cwd()));
      const filePath = path.resolve(workspaceRoot, args.assetPath);
      if (!isPathInsideDir(filePath, workspaceRoot)) return { error: 'assetPath must be inside the workspace.' };
      let realPath: string;
      try {
        realPath = await fs.realpath(filePath);
      } catch {
        return { error: `Asset not found: ${args.assetPath}` };
      }
      if (!isPathInsideDir(realPath, workspaceRoot)) return { error: 'assetPath must be inside the workspace.' };
      const rel = path.relative(workspaceRoot, realPath).replace(/\\/g, '/');
      // R2-P2-S19-H1: "inside cwd" is not enough — the workspace root
      // is the whole server repo, so .env, data/persona.json,
      // data/nexus-store.json or another pairing's project could be
      // published to a public release. Reject secret/data/.git paths
      // outright and require the asset to be readable by the caller's
      // owner key (own project, or repo files for the owner only).
      // Pass1 A05-H1: segment-aware — .docker/config.json and
      // friends have innocent basenames.
      if (rel === 'data' || rel.startsWith('data/') || rel === '.git' || rel.startsWith('.git/') || isSecretPath(rel) || isArchiveExcludedBasename(rel)) {
        return { error: 'assetPath refused: secret and data files can never be published as release assets.' };
      }
      const callerOwner = ownerKeyForPairing(pairingId ?? null);
      if (!isNexusPathReadableByOwner(rel, callerOwner)) {
        return { error: 'assetPath refused: that file belongs to another browser (or is owner-only).' };
      }
      // L9: assetName must be a plain filename; empty means basename.
      const rawAssetName = typeof args.assetName === 'string' ? args.assetName.trim() : '';
      if (rawAssetName && (rawAssetName.length > 255 || /[\x00-\x1f\x7f]/.test(rawAssetName) || /[/\\]/.test(rawAssetName) || rawAssetName === '.' || rawAssetName === '..')) {
        return { error: 'assetName must be a plain filename without "/" or "\\".' };
      }
      assetName = rawAssetName || path.basename(realPath);
      // R2-P3-S19-M1: stat the PATH before opening — opening a FIFO
      // for reading blocks until a writer appears, so the previous
      // open-then-fstat order hung forever on a FIFO asset and never
      // reached the not-a-file rejection. The open itself is
      // O_NONBLOCK so a path swapped to a FIFO between stat and open
      // still cannot block; the handle is then fstat'd (reject
      // non-files, enforce the cap from stat.size) before reading —
      // readFile-then-check buffered an arbitrarily large file whole
      // (OOM on the 512 MB host before the cap message). The fd's
      // /proc path is re-checked against the validated realpath so a
      // symlink swapped between realpath and open is caught (TOCTOU).
      const preStat = await fs.stat(realPath).catch(() => null);
      if (!preStat) return { error: `Asset not found: ${args.assetPath}` };
      if (!preStat.isFile()) return { error: 'assetPath is not a file.' };
      if (preStat.size > 100 * 1024 * 1024) return { error: 'Asset is too large (100 MB cap for uploads through this tool).' };
      const handle = await fs.open(realPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
      // Validate the open fd, then KEEP it open for the streamed
      // upload below (closed in the finally around token+release+
      // upload). Any validation failure closes it before returning.
      let validationError: string | null = null;
      try {
        const st = await handle.stat();
        if (!st.isFile()) validationError = 'assetPath is not a file.';
        else if (st.size > 100 * 1024 * 1024) validationError = 'Asset is too large (100 MB cap for uploads through this tool).';
        else {
          assetSize = st.size;
          try {
            const fdPath = await fs.readlink(`/proc/self/fd/${String(handle.fd)}`);
            if (fdPath && fdPath !== realPath && !fdPath.endsWith(' (deleted)')) {
              validationError = 'assetPath must be inside the workspace.';
            }
          } catch { /* non-Linux / no procfs: realpath check already ran */ }
        }
      } catch (err: unknown) {
        await handle.close().catch(() => {});
        throw err;
      }
      if (validationError) {
        await handle.close().catch(() => {});
        return { error: validationError };
      }
      assetHandle = handle;
    }
    // Pass3 C10-M7 + Pass4 M4: scan EVERY asset (format sniffed
    // inside) as part of local asset validation — before token
    // resolution and any network call, so a secret-bearing archive
    // is refused deterministically and never reaches GitHub.
    if (assetHandle) {
      const scanErr = await scanReleaseArchive(assetHandle, assetName);
      if (scanErr) {
        await assetHandle.close().catch(() => {});
        return { error: scanErr };
      }
    }
    // Token resolution AFTER asset validation (rebase merge fix,
    // 2026-12-11): local input validation first — deterministic and
    // network-free — then the connected-state check (L2: friendly
    // message, not the raw resolver throw).
    try {
    const allowRefusal = await directGithubWriteRefusal(owner, repo, googleSub);
    if (allowRefusal) return { error: allowRefusal };
    const token = await githubWriteToken(pairingId);
    if (!token) return { error: GITHUB_NOT_CONNECTED };
    const Octokit = await loadOctokit();
    const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
    // B10-M4: record whether the tag pre-existed; rollback may
    // delete only a tag this call created.
    let tagPreExisted = false;
    try {
      await octokit.rest.git.getRef({ owner, repo, ref: `tags/${tag}` });
      tagPreExisted = true;
    } catch (err: unknown) {
      // Pass3 C10-L1: only 404 proves absence — a 403/5xx probe
      // failure used to mark a pre-existing tag as ours, and
      // rollback then deleted someone else's tag.
      if (errStatus(err) === 404) tagPreExisted = false;
      else tagPreExisted = true; // assume pre-existing: never delete
    }
    const relKeyRefusal = keyMaterialRefusal(toolStringOr(args, 'name', tag), args.body ? toolString(args.body) : undefined);
    if (relKeyRefusal) return { error: relKeyRefusal };
    const draft = toolBoolStrict(args.draft, 'draft');
    if (draft.error) return { error: draft.error };
    const { data: rel } = await octokit.rest.repos.createRelease({
      owner, repo, tag_name: tag,
      name: toolStringOr(args, 'name', tag),
      body: args.body ? toolString(args.body) : undefined,
      draft: draft.value ?? false,
    });
    let assetMsg = '';
    if (assetHandle) {
      let downloadUrl = '';
      try {
        // Stream the asset straight from disk to GitHub's upload host
        // (the release's upload_url template) — no whole-file Buffer
        // and no Octokit copy. Auth/content headers match what
        // uploadReleaseAsset sent; content-length is the fstat size
        // validated above. A file that changes size mid-upload fails
        // the request (length mismatch) and rolls back below, instead
        // of silently publishing different bytes than were validated.
        // P09: never attach the Bearer token to an unvalidated host —
        // a bad upload_url fails here and rolls the release back.
        const uploadBase = validateReleaseUploadUrl(rel.upload_url);
        if (!uploadBase) throw new Error('GitHub returned an unexpected upload URL for the release — refusing to send the token to an unvalidated host.');
        const uploadUrl = `${uploadBase}?name=${encodeURIComponent(assetName)}`;
        const stream = assetHandle.createReadStream();
        const res = await fetch(uploadUrl, {
          method: 'POST',
          redirect: 'error', // Pass3 C17-L4: Bearer token leg
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/octet-stream',
            'content-length': String(assetSize),
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
          },
          body: stream as unknown as BodyInit,
          // undici requires duplex:'half' for stream bodies.
          duplex: 'half',
          signal: AbortSignal.timeout(10 * 60_000),
        } as RequestInit);
        if (!res.ok) {
          const detail = (await res.text().catch(() => '')).slice(0, 300);
          throw new Error(`GitHub asset upload failed (HTTP ${String(res.status)})${detail ? `: ${detail}` : ''}`);
        }
        const up = (await res.json().catch(() => ({}))) as { browser_download_url?: string };
        downloadUrl = up.browser_download_url || '';
      } catch (uploadErr: unknown) {
        // R2-P1-S19-M2: roll the just-published release back so a retry
        // can succeed. L9: report the rollback outcome honestly — the
        // old code claimed "deleted" even when the delete failed.
        const rolledBack = await octokit.rest.repos
          .deleteRelease({ owner, repo, release_id: rel.id })
          .then(() => true)
          .catch(() => false);
        // Pass1 A10-L4: deleteRelease leaves the created tag behind
        // — a retry reused it at the old commit. Delete the tag too
        // (best-effort; a pre-existing tag pointing elsewhere is
        // still removed only when the release rollback succeeded).
        let tagDeleted = false;
        if (rolledBack && !tagPreExisted) {
          tagDeleted = await octokit.rest.git
            .deleteRef({ owner, repo, ref: `tags/${tag}` })
            .then(() => true)
            .catch(() => false);
        }
        return {
          error: rolledBack
            ? `Asset upload failed (${errMsg(uploadErr)}). The release${tagDeleted ? ' and its tag were' : ' was'} deleted so you can retry.${tagDeleted ? '' : ` Note: tag ${tag} may still exist — delete it before retrying if the retry complains.`}`
            : `Asset upload failed (${errMsg(uploadErr)}). The release could NOT be deleted automatically — delete release ${rel.html_url} manually before retrying.`,
        };
      }
      assetMsg = ` Asset uploaded: ${downloadUrl || assetName}`;
    }
    return { success: true, message: `Release published: ${rel.html_url}${assetMsg}` };
    } finally {
      if (assetHandle) await assetHandle.close().catch(() => {});
    }
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

async function execGithubCodeSearch(args: ToolArgs, pairingId?: string | null): Promise<ToolResult> {
  try {
    let q = toolString(args.query, '').trim();
    if (!q) return { error: 'query is required.' };
    // B10-L6: a query carrying its own repo:/user:/org: qualifier
    // must not broaden past the intended limit.
    q = q.replace(/\b(?:repo|user|org|path|filename|extension|language):\S+/gi, '').replace(/\s+/g, ' ').trim(); // Pass3 C10-L8
    if (!q) return { error: 'query is required (repo:/user:/org: qualifiers are not accepted; use the repo argument).' };
    if (args.repo) {
      // L2: args.repo was interpolated raw into the search query, so
      // spaces injected extra qualifiers (language:, user:, …).
      const repoArg = toolString(args.repo).trim();
      let parsed: { owner: string; repo: string };
      try {
        parsed = parseOwnerRepo(repoArg);
      } catch {
        return { error: 'repo must be owner/repo to limit the search to one repo.' };
      }
      q += ` repo:${parsed.owner}/${parsed.repo}`;
    }
    if (q.length > 256) return { error: 'query is too long (256 character cap, including the repo limit).' };
    const octokit = await githubClient(pairingId);
    const { data } = await octokit.rest.search.code({ q, per_page: 5 });
    if (!data.items.length) return { success: true, message: 'No code matches found.' };
    return { success: true, message: data.items.map((i) => `• ${i.repository.full_name} — ${i.path}\n  ${i.html_url}`).join('\n') };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

/** S19 F4: the limits the github_import declaration promises. */
const IMPORT_MAX_FILES = 200;
const IMPORT_MAX_FILE_BYTES = 200 * 1024;
const IMPORT_MAX_TOTAL_BYTES = 10 * 1024 * 1024;

/** Does a clone failure look like GitHub rejecting the credential (or
 * the repo needing one)? `could not read Username` is git prompting
 * for a username because the request was 401'd; a public repo never
 * prompts when the request carries NO credential, so this shape means
 * a bad credential was sent (dead stored/env token) or the repo is
 * private and no usable credential was sent. A VALID credential that
 * cannot access the repo is a different shape: GitHub answers 404 and
 * git prints `repository '...' not found` / `remote: Repository not
 * found.` — that is still an auth/access failure (retrying down the
 * chain can help: the App token may be installed on the repo even
 * though the stored token has no access). The 401/403 alternatives
 * are ANCHORED (`returned error: 40[13]`, `HTTP 40[13]`) so a repo or
 * owner name containing `401`/`403` in an otherwise non-auth error is
 * not misclassified as an auth failure. */
function isRateLimitCloneFailure(msg: string): boolean {
  return /rate limit|secondary rate|abuse detection|too many requests|returned error: 429|HTTP 429/i.test(msg);
}

/** L5 (pass3 S09): a bare 403 with no auth/rate-limit wording is
 * cannot-tell — GitHub secondary rate limiting, abuse detection and
 * SSO enforcement all surface this way, and none of them is fixed by
 * retrying down the credential chain (that only hammers a throttled
 * endpoint) or by blaming the credential. Only a 401 or explicit
 * auth wording proves credential rejection. */
export function isAmbiguous403CloneFailure(msg: string): boolean {
  if (isRateLimitCloneFailure(msg)) return false;
  if (/could not read Username|could not read Password|Authentication failed|Invalid username or password/i.test(msg)) return false;
  return /returned error: 403|HTTP 403/i.test(msg);
}

export function isAuthCloneFailure(msg: string): boolean {
  // L2: a rate-limit 403 is not a credential rejection — retrying
  // down the credential chain only hammers GitHub harder.
  if (isRateLimitCloneFailure(msg)) return false;
  // L5: neither is a bare 403 (see isAmbiguous403CloneFailure).
  if (isAmbiguous403CloneFailure(msg)) return false;
  return /could not read Username|could not read Password|Authentication failed|Invalid username or password|repository .* not found|remote: Repository not found|returned error: 401|HTTP 401/i.test(msg);
}

/** R2-P1-S09 L2: bounded retention for `projects/import_*` dirs.
 * execGithubImport creates one dir per import and never removed
 * them, so repeated imports accumulated unboundedly on the 512 MB
 * Render disk. Same shape as the pruneSessionOwners bound in
 * sessionOwnership.ts: delete dirs older than IMPORT_PRUNE_MAX_AGE_MS
 * (default 7 days), then cap the count at IMPORT_PRUNE_MAX_COUNT
 * (default 20), oldest first. Only `import_*` dirs under
 * `<root>/projects` are ever touched; a missing projects/ dir is a
 * no-op returning 0. Best-effort per dir — an undeletable dir is left
 * for the next prune, never thrown. Runs after each successful import
 * and once at boot (wireNexusScheduler). */
const IMPORT_PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const IMPORT_PRUNE_MAX_COUNT = 20;
/** M7: a clone younger than this is never count-evicted — it may be
 * downloading or being coded in right now. */
const IMPORT_PRUNE_GRACE_MS = 60 * 60 * 1000;
/** M7 + R2-P2-S19-L3: import ids with a clone in flight in this process — prune must never delete an actively-used import out from under its turn. */
const activeImportIds = new Set<string>();

/** M7: import ids a non-terminal, non-stale repo-work checkpoint will
 * resume from — pruning one would break that run (see M1). */
async function checkpointProtectedImportIds(now: number): Promise<Set<string>> {
  const protectedIds = new Set<string>();
  try {
    const dir = getCheckpointsDir();
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith('.repo-work.json')) continue;
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(path.join(dir, name), 'utf-8'));
        const rec = parsed as { updatedAt?: unknown; state?: { importSessionId?: unknown; phase?: unknown; publishAttemptedAt?: unknown } };
        // M5 (pass3 S09): protect for the prune age bound (7 days),
        // not just the 24 h resume-staleness bound — a coder phase
        // running over 24 h used to outlive its clone's protection.
        if (typeof rec.updatedAt !== 'number' || now - rec.updatedAt > IMPORT_PRUNE_MAX_AGE_MS) continue;
        const phase = rec.state?.phase;
        // H1: a failed publish with the marker is resumable — its
        // clone is still needed.
        const resumableFailed = phase === 'failed'
          && typeof rec.state?.publishAttemptedAt === 'number'
          && (rec.state.publishAttemptedAt as number) > 0;
        if (phase === 'done' || (phase === 'failed' && !resumableFailed)) continue;
        const id = rec.state?.importSessionId;
        if (typeof id === 'string' && id.startsWith('import_')) protectedIds.add(id);
      } catch { /* unreadable checkpoint: protect nothing extra */ }
    }
  } catch { /* no checkpoint dir: nothing protected */ }
  return protectedIds;
}

export async function pruneImportedRepos(
  rootDir: string = process.cwd(),
  opts: {
    maxAgeMs?: number; maxCount?: number; now?: number;
    graceMs?: number; protectedImportIds?: ReadonlySet<string>;
  } = {},
): Promise<number> {
  const maxAgeMs = opts.maxAgeMs ?? IMPORT_PRUNE_MAX_AGE_MS;
  const maxCount = opts.maxCount ?? IMPORT_PRUNE_MAX_COUNT;
  const graceMs = opts.graceMs ?? IMPORT_PRUNE_GRACE_MS;
  const now = opts.now ?? Date.now();
  const projectsDir = path.join(rootDir, 'projects');
  let entries;
  try {
    entries = await fs.readdir(projectsDir, { withFileTypes: true });
  } catch {
    return 0; // No projects/ dir (or unreadable) — nothing to prune.
  }
  // M7: never evict a checkpointed resume clone, an in-flight clone,
  // or (for the count cap) a clone inside the grace window. Age
  // eviction still applies past maxAgeMs unless checkpointed/active —
  // a resumable checkpoint goes stale in 24h, well before 7 days.
  const protectedIds = new Set<string>([
    ...activeImportIds,
    // M5: clones a live turn is coding in (any turn whose session is
    // the import session, repo-work or plain) are never evicted.
    ...importedRepoIdsInUse(),
    ...(opts.protectedImportIds ?? []),
    ...(await checkpointProtectedImportIds(now)),
  ]);
  const imports: { name: string; mtimeMs: number; isSymlink: boolean }[] = [];
  for (const e of entries) {
    // L3: symlinked import_* entries were never pruned (isDirectory()
    // is false for a link) — include them via lstat; removing a link
    // never touches its target.
    if ((!e.isDirectory() && !e.isSymbolicLink()) || !e.name.startsWith('import_')) continue;
    if (activeImportIds.has(e.name)) continue;
    try {
      const st = await fs.lstat(path.join(projectsDir, e.name));
      imports.push({ name: e.name, mtimeMs: st.mtimeMs, isSymlink: e.isSymbolicLink() });
    } catch { /* Unreadable dir: leave it alone. */ }
  }
  imports.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const doomed = new Set<string>();
  for (const imp of imports) {
    if (protectedIds.has(imp.name)) continue;
    if (now - imp.mtimeMs > maxAgeMs) doomed.add(imp.name);
  }
  const survivors = imports.filter((i) => !doomed.has(i.name));
  let excess = survivors.length - maxCount;
  for (const imp of survivors) {
    if (excess <= 0) break;
    if (protectedIds.has(imp.name)) continue;
    if (now - imp.mtimeMs < graceMs) continue;
    doomed.add(imp.name);
    excess -= 1;
  }
  let removed = 0;
  for (const imp of imports) {
    if (!doomed.has(imp.name)) continue;
    try {
      // A symlink is unlinked itself, never followed into its target.
      if (imp.isSymlink) await fs.unlink(path.join(projectsDir, imp.name));
      else await fs.rm(path.join(projectsDir, imp.name), { recursive: true, force: true });
      await fs.rm(path.join(projectsDir, '.import-markers', `${imp.name}.json`), { force: true }).catch(() => {});
      removed++;
    } catch { /* Best-effort: left for the next prune. */ }
  }
  return removed;
}

// Pass1 A10-M4: concurrent-import cap — each clone polls the disk
// every 100 ms and can hold 10 MB; unbounded parallel imports on
// the 512 MB host starved everything else.
let activeGithubImports = 0;
const GITHUB_IMPORT_MAX_CONCURRENT = 2;

async function execGithubImport(args: ToolArgs, pairingId?: string | null): Promise<ToolResult> {
  if (activeGithubImports >= GITHUB_IMPORT_MAX_CONCURRENT) {
    return { error: 'Two GitHub imports are already running — wait for one to finish, then retry.' };
  }
  activeGithubImports += 1;
  try {
    return await execGithubImportInner(args, pairingId);
  } finally {
    activeGithubImports -= 1;
  }
}

async function execGithubImportInner(args: ToolArgs, pairingId?: string | null): Promise<ToolResult> {
  const repoUrl = toolString(args.repoUrl, '');
  let owner: string, repo: string;
  try { ({ owner, repo } = parseOwnerRepo(repoUrl)); } catch (err: unknown) { return { error: errMsg(err) }; }
  // S19 F2: the token lives here (outside the try) only so the catch can
  // scrub it out of any error text. It is NEVER put in a URL or argv.
  // The minted App token is tracked separately so BOTH tokens can be
  // scrubbed (they differ — the stored token is a PAT/OAuth token, the
  // minted one an installation access token). `storedToken` is a const:
  // the retry loop below reassigns `token` to the minted token, and
  // without this the catch would scrub the minted token twice and the
  // stored token not at all.
  // R2-P2-S09-C1 (Pass 2 Critical): the credential chain is
  // pairing-bound. A null/malformed pairing resolves to the LEGACY
  // slot in resolveGitHubToken (legacy stored token, then the
  // GITHUB_TOKEN env fallback) — the owner's credentials — and the
  // minted App token reads the owner's private repos. A cookie-less
  // or malformed-pairing caller must therefore get NO credential at
  // all (bare anonymous clone only), and the App-token mint is
  // owner-pairing-only. A valid non-owner pairing keeps its OWN
  // stored token (resolveGitHubToken refuses the env fallback for
  // valid pairings) and falls through to bare — never to a mint.
  // isOwnerPairing is the strict registry check: null, malformed,
  // unknown, and revoked pairings are never the owner (unlike
  // isOwnerKey(ownerKeyForPairing(null)), which is the legacy slot).
  const validPairingId = normalizePairingId(pairingId ?? null);
  const mayUseAppToken = isOwnerPairing(validPairingId);
  // R2-P2-S06-L9 + merge: resolveGitHubToken live-verifies the stored
  // token, so a dead one is refused BEFORE any clone carries it. Track
  // that refusal so a bare success still notes the rejected credential
  // (and the failure path still classifies as had-credential).
  let storedCredentialRejected = false;
  const storedToken = validPairingId
    ? await resolveGitHubToken(undefined, validPairingId).catch((err: unknown) => {
        if (/rejected by GitHub|revoked|repo. scope/i.test(errMsg(err))) storedCredentialRejected = true;
        return '';
      })
    : '';
  let token = storedToken;
  let mintedToken = '';
  // R2-P1-S19-L1: destDir lives here too, so the catch can remove the
  // partial checkout on ANY failure (see below).
  let destDir = '';
  let importId = '';
  let destCreated = false;
  // L3: remember whether WE claimed the import id, so a failed import
  // releases exactly its own claim (never a pre-existing one).
  let claimedImportId = '';
  const releaseImportClaim = (): void => {
    if (destDir) activeImportIds.delete(path.basename(destDir));
    if (claimedImportId) {
      releaseSessionClaim(claimedImportId, ownerKeyForPairing(pairingId ?? null));
      activeImportIds.delete(claimedImportId);
      claimedImportId = '';
    }
  };
  try {
    if (token) {
    }
    // Pass1 A10-L1: no upfront App-token mint. The old flow minted a
    // full-installation token before EVERY owner import with no
    // stored token — including public repos that clone bare. Now the
    // clone starts bare (or with the stored token) and a mint happens
    // only after an auth failure proves the repo needs credentials
    // (retry chain below). Owner-only gate unchanged.
    // L5: a random suffix — two same-millisecond imports of the same
    // repo used to derive the identical id/dir, and the loser's
    // cleanup deleted the winner's clone.
    importId = `import_${repo}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    activeImportIds.add(importId);
    // Clone-ownership (live 2026-12-06 ~04:17): the import used to
    // create projects/import_<repo>_<time>/ with NO ownership record,
    // so getSessionOwner() classified it 'legacy' (stored data, no
    // record) and the very next list_dir 403'd for the browser that
    // asked for the import — list_dir compares the recorded owner with
    // the turn's pairing by strict equality, and 'legacy' !== pairing.
    // Claim the import for the requesting browser BEFORE any file
    // exists for it: claimSession refuses ids that already have stored
    // data (they belong to legacy), so claiming after the clone would
    // leave the import legacy-owned. Same claim-before-copy pattern as
    // the chat clone in memory.ts. The owner key is the turn's own
    // pairing identity (or 'legacy' for a cookie-less caller) — the
    // same identity every later file tool checks against, so the
    // requesting browser can open its own import while any other
    // pairing is still refused.
    if (getSessionOwner(importId) === null) claimedImportId = importId;
    claimSession(importId, ownerKeyForPairing(pairingId ?? null));
    destDir = path.resolve(process.cwd(), 'projects', importId);
    await fs.mkdir(path.dirname(destDir), { recursive: true });
    // L5: non-recursive mkdir — EEXIST means a collision, never a
    // shared dir another import's cleanup can delete.
    await fs.mkdir(destDir);
    destCreated = true;

    // S19 F2: never embed the token in the clone URL or argv — Node's
    // execFile failure message embeds the invoked command line, so a
    // failed clone used to return the live token in the tool error, and
    // the token was also visible in /proc/<pid>/cmdline while cloning.
    // Authenticate via git config passed through the environment
    // (GIT_CONFIG_COUNT/KEY/VALUE): env is not part of the command
    // line, so it can never surface in an execFile error message, and
    // the argv shape stays `clone --depth 1 <url> <dest>` (the fake-git
    // ownership test relies on that order). The catch below scrubs the
    // token (and its base64 form) out of any error text as a backstop.
    //
    // Credential chain (live 2026-12-10 ~21:48, corrected diagnosis):
    // a PUBLIC repo (N-Final) failed with git's username prompt, and a
    // bare anonymous clone of it succeeds — so the clone was sending a
    // BAD credential: GitHub 401s a bad credential even for a public
    // repo, and git then prompts for a username. On an auth-looking
    // failure the clone is retried down the chain — stored pairing
    // token → minted GitHub App installation token → bare (no
    // credential at all). A failed attempt's partial dest dir is
    // removed before the next attempt (git refuses to clone into a
    // non-empty dir). A non-auth failure throws immediately: retrying
    // a network error with fewer credentials cannot help.
    const cloneUrl = `https://github.com/${owner}/${repo}.git`;
    const cloneArgs = ['clone', '--depth', '1', cloneUrl, destDir];
    // Pass1 A05-M1/A10-M4: scrubbed + git-hardened env — the clone
    // child used to inherit the full server process.env. The token
    // still rides only in the extraheader config value.
    const envForToken = (tok: string): NodeJS.ProcessEnv => (tok
      ? {
          ...gitHardenedEnv(),
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${tok}`).toString('base64')}`,
        }
      : gitHardenedEnv());
    const cloneDeadline = Date.now() + 90_000;
    let attemptToken = token;
    let mintedAttempted = false; // Pass1 A10-L1: mint only after an auth failure
    let retriedBareAfterCredential = false;
    for (;;) {
      // R2-P1-S19-M1: the F4 limits were enforced only AFTER the full
      // clone downloaded — a multi-GB repo filled the (512 MB, ephemeral)
      // disk before the walk below ever ran. Bound the download itself:
      // poll destDir while git runs and abort the clone the moment it
      // passes the 10 MB total limit. The walk counts everything under
      // destDir INCLUDING .git (the pack lands there before checkout, so
      // skipping it would miss the disk-fill itself); the post-clone walk
      // below stays as the backstop for the final tree. The watchdog
      // wraps EVERY credential-chain attempt, and a limit abort returns
      // immediately — size is not an auth failure, so retrying down the
      // chain cannot help.
      const abortCtl = new AbortController();
      let cloneAbortedForLimit = false;
      let cloneDone = false;
      // M6: async watchdog — the old synchronous recursive walk every
      // 250ms blocked the event loop for file-heavy repos, and
      // statSync followed symlinks (a link to a big outside file
      // counted toward the abort). lstat counts a link as a link.
      const watchSize = async (): Promise<void> => {
        // L2 (pass3 S09) + R2-P3-S19-L1: poll every 100 ms — the
        // old first poll at 750 ms let a fast clone fill disk
        // before anyone looked; past 20,000 entries the tree is
        // over the limit outright (see du below).
        while (!cloneDone) {
          // R2-P3-S19-L1: 100 ms sampling — a well-compressing
          // checkout expands fast, and the transient disk-fill
          // window is the poll interval. (S09's first-poll-100 ms
          // is subsumed: every poll is 100 ms.)
          await new Promise((r) => setTimeout(r, 100));
          if (cloneDone) return;
          try {
            let total = 0;
            let visited = 0;
            const du = async (dir: string): Promise<boolean> => {
              let entries;
              try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return false; }
              for (const e of entries) {
                if (cloneDone) return false;
                visited += 1;
                // R2-P3-S19-L1: no partial-count bail-out — 20,000
                // entries is already far past the 200-file limit, so
                // an uncountable tree is over the limit, not "not
                // over" (the old return false let it keep filling).
                if (visited > 20_000) return true;
                const abs = path.join(dir, e.name);
                if (e.isDirectory()) { if (await du(abs)) return true; }
                else {
                  try { total += (await fs.lstat(abs)).size; } catch { /* unreadable: walk below counts it */ }
                  if (total > IMPORT_MAX_TOTAL_BYTES) return true;
                }
              }
              return false;
            };
            if (await du(destDir)) {
              cloneAbortedForLimit = true;
              abortCtl.abort();
              return;
            }
          } catch { /* the watchdog must never break the clone */ }
        }
      };
      const sizeWatch = watchSize();
      let cloneError: unknown = null;
      try {
        // B10-L9: whole credential chain shares a 90 s budget, not
        // 60 s per attempt.
        const remainingCloneMs = Math.max(5_000, cloneDeadline - Date.now());
        await execFilePromise('git', cloneArgs, { timeout: Math.min(60000, remainingCloneMs), env: envForToken(attemptToken), signal: abortCtl.signal });
      } catch (err: unknown) { cloneError = err; } finally { cloneDone = true; }
      void sizeWatch;
      // M6: the watchdog may have fired while git still exited 0 —
      // the limit verdict stands even on clone success.
      if (!cloneError && cloneAbortedForLimit) {
        await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
        // L7 (pass3 S09) + R2-P3-S19-L1: release the session claim
        // too, like every sibling failure path — deleting only the
        // activeImportIds entry leaked the ownership record.
        releaseImportClaim();
        return { error: `GitHub import refused: ${owner}/${repo} is over the 10 MB total limit during download (200 files / 200 KB each / 10 MB total). Nothing was kept.` };
      }
      if (!cloneError) break;
      if (cloneAbortedForLimit) {
        await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
        releaseImportClaim();
        return { error: `GitHub import refused: ${owner}/${repo} is over the 10 MB total limit during download (200 files / 200 KB each / 10 MB total). Nothing was kept.` };
      }
      if (!isAuthCloneFailure(errMsg(cloneError))) throw cloneError;
      if (!mintedAttempted && mayUseAppToken) {
        // The stored token was rejected — try a minted App token
        // before giving up on credentials (the App may be installed
        // on this repo even though the stored token is dead).
        // Owner pairing only (R2-P2-S09-C1): a non-owner's rejected
        // stored token falls straight through to the bare attempt.
        mintedAttempted = true;
        await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
        try {
          mintedToken = await mintGitHubAppInstallationToken(owner, validPairingId, repo);
        } catch (mintErr: unknown) {
          console.warn(`[github-import] installation-token mint failed for ${owner}/${repo}: ${errMsg(mintErr).slice(0, 200)}`);
          mintedToken = '';
        }
        if (mintedToken) {
          token = mintedToken;
          attemptToken = mintedToken;
          continue;
        }
        // Mint failed — fall through to the bare attempt below
        // (or throw, if this attempt already was bare).
      }
      if (attemptToken !== '') {
        // The credential was rejected and no better one exists (or
        // the minted one was rejected too): retry with NO credential.
        // A public repo clones fine bare; a private one fails again
        // with an auth error, which the catch below turns into the
        // clear private-repo error.
        retriedBareAfterCredential = true;
        await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
        attemptToken = '';
        continue;
      }
      throw cloneError;
    }
    // M2: capture the checked-out (default) branch from .git/HEAD
    // before removing .git — repo-work publish uses it as the true
    // PR base instead of guessing 'main'.
    let defaultBranch = '';
    try {
      const head = await fs.readFile(path.join(destDir, '.git', 'HEAD'), 'utf-8');
      const m = /^ref: refs\/heads\/(.+)$/m.exec(head.trim());
      // L4 (pass3 S09): full legal git ref charset ('release+hotfix',
      // 'dev@team') — the old [A-Za-z0-9_./-] class dropped those
      // default branches and publish then depended on search.
      if (m && isValidGitBranchName(m[1].trim())) defaultBranch = m[1].trim();
    } catch { /* no HEAD readable: publish resolves via search */ }
    // Remove .git so it's a working directory for the agent
    await fs.rm(path.join(destDir, '.git'), { recursive: true, force: true }).catch(() => {});

    // S19 F4: enforce the limits the tool declaration promises
    // (200 files / 200 KB each / 10 MB total). The old code counted
    // files only and reported "No size or file count limits applied."
    let importedCount = 0;
    let importedBytes = 0;
    let limitBreach: string | null = null;
    // L2 (pass3 S09): committed node_modules deletion is REPORTED
    // (path + approx size), never silent — the imported tree differs
    // from the repo and the coder/user must know. M1: files over the
    // ~48 KB publish budget are named at import, before any coding.
    const removedNodeModules: string[] = [];
    // Pass1 A05-L6/A10-M4: stripped-at-import entries, reported.
    const strippedAtImport: string[] = [];
    const publishOversizeFiles: string[] = [];
    const dirSizeApprox = async (dir: string): Promise<number> => {
      let total = 0;
      let visited = 0;
      const rec = async (d: string): Promise<void> => {
        const entries = await fs.readdir(d, { withFileTypes: true }).catch(() => []);
        for (const e of entries) {
          visited += 1;
          if (visited > 20_000) return;
          const abs = path.join(d, e.name);
          if (e.isDirectory()) await rec(abs);
          else {
            try { total += (await fs.lstat(abs)).size; } catch { /* approx only */ }
          }
        }
      };
      await rec(dir);
      return total;
    };
    const walk = async (dir: string, rel: string) => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        if (limitBreach) return;
        const abs = path.join(dir, e.name);
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.name === 'node_modules') {
          // M6: a committed node_modules used to skip the limits
          // entirely (unbounded disk). Delete it like .git — the
          // coder reinstalls dependencies; snapshot/publish already
          // exclude it. A symlinked node_modules loses only the link.
          const approx = e.isSymbolicLink() ? 0 : await dirSizeApprox(abs);
          removedNodeModules.push(`${childRel} (~${String(Math.round(approx / 1024))} KB)`);
          if (e.isSymbolicLink()) await fs.unlink(abs).catch(() => {});
          else await fs.rm(abs, { recursive: true, force: true }).catch(() => {});
          continue;
        }
        // Pass1 A05-L6/A10-M4: nested .git dirs, symlinks, secret
        // directories/files and .npmrc are REMOVED at import — the
        // old walk left them on disk (a planted .aws/credentials or
        // a symlink out of the tree survived into the project).
        if (e.name === '.git') {
          strippedAtImport.push(childRel);
          if (e.isSymbolicLink()) await fs.unlink(abs).catch(() => {});
          else await fs.rm(abs, { recursive: true, force: true }).catch(() => {});
          continue;
        }
        if (e.isSymbolicLink()) {
          strippedAtImport.push(`${childRel} (symlink)`);
          await fs.unlink(abs).catch(() => {});
          continue;
        }
        if (e.isDirectory() && isSecretDirName(e.name)) {
          strippedAtImport.push(childRel);
          await fs.rm(abs, { recursive: true, force: true }).catch(() => {});
          continue;
        }
        if (!e.isDirectory() && e.name === '.gitmodules') {
          // B10-L9: submodules import empty; strip + report instead
          // of pretending the content is present.
          strippedAtImport.push(`${childRel} (submodules not imported)`);
          await fs.unlink(abs).catch(() => {});
          continue;
        }
        if (!e.isDirectory() && (isSecretPath(childRel) || isArchiveExcludedBasename(e.name) || e.name === '.npmrc')) {
          strippedAtImport.push(childRel);
          await fs.unlink(abs).catch(() => {});
          continue;
        }
        if (e.isDirectory()) await walk(abs, childRel);
        else {
          let size = 0;
          try { size = (await fs.lstat(abs)).size; } catch { /* unreadable file: count it, skip its bytes */ }
          if (size > IMPORT_MAX_FILE_BYTES) { limitBreach = `file ${e.name} is over the 200 KB per-file limit`; return; }
          if (size <= 1024) {
            // B10-L9: LFS pointers are not content.
            const head = await fs.readFile(abs, 'utf-8').catch(() => '');
            if (head.startsWith('version https://git-lfs.github.com/spec/')) {
              strippedAtImport.push(`${childRel} (Git LFS pointer, content not imported)`);
              await fs.unlink(abs).catch(() => {});
              continue;
            }
          }
          if (size > 48_000 && publishOversizeFiles.length < 5) publishOversizeFiles.push(childRel);
          importedCount++;
          importedBytes += size;
          if (importedCount > IMPORT_MAX_FILES) { limitBreach = 'over the 200-file limit'; return; }
          if (importedBytes > IMPORT_MAX_TOTAL_BYTES) { limitBreach = 'over the 10 MB total limit'; return; }
        }
      }
    };
    await walk(destDir, '');
    if (!limitBreach && importedCount === 0) {
      // B10-L9: empty repo is not a successful import.
      await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
      releaseImportClaim();
      return { error: `GitHub import failed: ${owner}/${repo} contains no importable files (empty repository, or everything was stripped for safety). Nothing was kept.` };
    }
    if (limitBreach) {
      await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
      releaseImportClaim();
      return { error: `GitHub import refused: ${owner}/${repo} is ${limitBreach} (200 files / 200 KB each / 10 MB total). Nothing was kept.` };
    }

    // Loud backstop: never report a successful import the requesting
    // browser cannot actually open. If the ownership claim above did
    // not land (e.g. the id collided with pre-existing data), fail
    // HERE with the reason instead of letting the turn hit "Access
    // denied" on the next step and drift off to an unrelated
    // checkpoint's pending work.
    if (!ensureSessionAccess(importId, pairingId ?? null)) {
      // R2-P1-S19-L1: same cleanup as the limit-breach path — a failed
      // import must not litter projects/ with a partial checkout.
      await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
      releaseImportClaim();
      return { error: `Import into projects/${importId}/ could not be opened by this browser (ownership check failed for this pairing). The partial import was removed; ask the owner browser to retry the import.` };
    }

    // R2-P1-S09 L2: bound the accumulated import dirs after every
    // successful import (best-effort; a prune failure must never fail
    // the import itself).
    // L3 (pass3 S09): import marker NEXT TO the clone (never inside
    // it, so it never pollutes the tree/snapshot) — resume validation
    // proves the clone is this repo's non-empty import, and prune
    // removes the marker with the clone.
    try {
      const markerDir = path.join(path.dirname(destDir), '.import-markers');
      await fs.mkdir(markerDir, { recursive: true });
      await fs.writeFile(
        path.join(markerDir, `${importId}.json`),
        JSON.stringify({ repo: `${owner}/${repo}`, fileCount: importedCount, importedAt: Date.now() }),
        'utf-8',
      );
    } catch { /* marker is a resume aid; import success must not depend on it */ }
    activeImportIds.delete(importId);
    claimedImportId = '';
    await pruneImportedRepos().catch(() => {});

    return {
      success: true,
      message: `Successfully cloned and imported full repository ${owner}/${repo} (${String(importedCount)} files, ${String(Math.round(importedBytes / 1024))} KB total — within the 200-file / 200 KB-per-file / 10 MB limits) into ${path.relative(process.cwd(), destDir)}/.${defaultBranch ? ` Default branch: "${defaultBranch}".` : ''} Ready for work.${removedNodeModules.length > 0 ? ` Note: committed node_modules was removed at import (${removedNodeModules.join(', ')}) — the imported tree differs from the repo there; dependencies must be reinstalled before building.` : ''}${strippedAtImport.length > 0 ? ` Note: stripped at import for safety (${strippedAtImport.slice(0, 10).join(', ')}${strippedAtImport.length > 10 ? `, +${String(strippedAtImport.length - 10)} more` : ''}) — symlinks, nested .git, secret files/directories and .npmrc are never kept.` : ''}${publishOversizeFiles.length > 0 ? ` Note: ${publishOversizeFiles.join(', ')} exceed(s) the ~48 KB repo-work publish limit — editing that file through repo-work cannot be published in one push; split it or publish manually.` : ''}${retriedBareAfterCredential || (storedCredentialRejected && attemptToken === '') ? ' Note: the GitHub credential for this browser was rejected by GitHub, so this public repository was imported without credentials. If private repositories fail, reconnect GitHub in Keys or check the Nexus Agent GitHub App installation.' : ''}`,
    };
  } catch (err: unknown) {
    // R2-P1-S19-L1: the old catch returned the scrubbed error but never
    // removed destDir — a failed clone (private repo, wrong name,
    // network failure, missing git) left a partial checkout including
    // its .git plus a claimed session pointing at partial data, and
    // repeated failures littered projects/ on a small ephemeral disk.
    // Remove the partial checkout, matching the limit-breach path.
    // L5: only remove a dir THIS import created — an EEXIST collision
    // dir belongs to the other import.
    if (destDir && destCreated) await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
    releaseImportClaim();
    // S19 F2 backstop: scrub ALL THREE tokens (raw and base64 forms)
    // out of any error text before it is returned as a tool result.
    // The stored and minted tokens differ, so each is scrubbed in turn;
    // `storedToken` is the immutable copy — `token` may have been
    // reassigned to the minted token by the retry loop.
    const msg = errMsg(err);
    const scrubbed = [storedToken, token, mintedToken].reduce(
      (acc, t) => (t ? scrubSecret(scrubSecret(acc, t), Buffer.from(`x-access-token:${t}`).toString('base64')) : acc),
      msg,
    );
    // Private-clone fix: never surface git's raw credential-prompt
    // failure (`fatal: could not read Username for 'https://github.com'`)
    // — it reads as a broken tool, not as the real cause. An auth
    // failure reaching here means the whole credential chain was
    // exhausted (stored token → minted App token → bare): the repo is
    // private (or does not exist) and no credential this browser has
    // can read it. The bare retry already proved it is not a
    // stale-credential problem — a public repo would have cloned bare.
    if (importId) activeImportIds.delete(importId);
    // L2 (pass2 S09): name the actual failure class instead of always
    // claiming "not connected" — a valid token without access, a
    // rate limit, and no credential at all need different remedies.
    if (isRateLimitCloneFailure(scrubbed)) {
      return { error: `GitHub import failed for ${owner}/${repo}: GitHub rate-limited the request (HTTP 403/429) — this is not a credential problem. Wait a few minutes and try again.` };
    }
    if (isAmbiguous403CloneFailure(scrubbed)) {
      // L5: bare 403 — cannot tell throttling/abuse/SSO from access;
      // do not blame the credential and do not retry the chain.
      return { error: `GitHub import failed for ${owner}/${repo}: GitHub returned HTTP 403 with no further detail — this is usually rate-limiting/throttling, abuse detection, or SSO enforcement, and the connected credential is not proven rejected. Wait a few minutes and try again; if it persists, check SSO authorization for the connected account.` };
    }
    if (isAuthCloneFailure(scrubbed)) {
      const hadCredential = Boolean(storedToken || mintedToken || storedCredentialRejected);
      const notFound = /repository .* not found|remote: Repository not found/i.test(scrubbed);
      if (hadCredential && notFound) {
        return { error: `GitHub import failed for ${owner}/${repo}: the connected GitHub credential has no access to this repository, or the repository does not exist. Check the repo name and that the connected account (or the Nexus Agent GitHub App installation) can read ${owner}/${repo} — reconnecting a working connection will not help.` };
      }
      if (hadCredential) {
        return { error: `GitHub import failed for ${owner}/${repo}: this looks like a private repository (or one that does not exist), and GitHub rejected the connected credential for this browser. Connect GitHub again (OAuth or a personal access token) in Keys, or check the Nexus Agent GitHub App installation on ${owner}/${repo}, then try again.` };
      }
      return { error: `GitHub import failed for ${owner}/${repo}: this looks like a private repository or a repository that does not exist, and no credential this browser can use could read it. Connect GitHub (OAuth or a personal access token) in Keys, or — on the owner browser — make sure the Nexus Agent GitHub App is installed on ${owner}/${repo} (its installation token is owner-only), then try again.` };
    }
    return { error: `Git clone import failed for ${owner}/${repo}: ${scrubbed}` };
  }
}

async function execBuildPage(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const description = toolString(args.description, '').trim();
  if (!description) return { error: 'build_page needs a description.' };
  // Pass1 A05-M6: a session is required — the session-less path
  // wrote into the shared projects/ root where every pairing's
  // pages landed side by side.
  if (!execCtx?.sessionId) {
    return { error: 'build_page needs a chat session project — open a chat and ask there so the page lands in your own project.' };
  }
  // L8: never write into another pairing's session project dir
  // (checked before the model call, not after it).
  if (!ensureSessionAccess(execCtx.sessionId, execCtx?.pairingId ?? null)) {
    return { error: 'Access denied — this project belongs to another browser.' };
  }
  try {
    const { text, model } = await chatOnce({
      // B03-H3: server-internal sub-call (turn identity still wins).
      internal: true,
      // C03-M2: absent pairing = absent owner, never bare 'legacy'.
      ownerKey: execCtx?.pairingId ?? undefined,
      googleSub: execCtx?.googleSub ?? undefined,
      system: 'You are a web designer. Output ONLY a complete single-file HTML page (inline CSS, no external files) for the request below. No markdown fences, no explanation.',
      user: description,
      chain: codingChain(),
      maxTokens: 8000,
      timeoutMs: 120000,
    });
    const html = stripCodeFences(text);
    if (!/<html/i.test(html)) return { error: `The model did not return a complete HTML page (model: ${model}). Try again with a clearer description.` };
    // L8: random suffix — same-millisecond calls overwrote each other.
    const fileName = `page-${String(Date.now())}-${crypto.randomBytes(4).toString('hex')}.html`;
    // R1 L12: a build_page call from a session turn writes into that
    // session's project dir (projects/<session>/), not the global
    // projects/ root — the serial path's bare writes landed alongside
    // other sessions' files. No session: keep the old global behaviour.
    // R2-P3-S19-L5: hash-suffixed stem — sanitising alone conflated
    // colliding session ids into one shared project dir.
    const sessionDir = projectDirStem(execCtx.sessionId);
    const rel = `projects/${sessionDir}/${fileName}`;
    const abs = path.resolve(process.cwd(), rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, html, 'utf-8');
    return { success: true, message: `Page built with ${model}: /${rel} — preview it at /${rel} and download from the preview.` };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

async function execBoltActions(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const artifact = toolString(args.artifact, '').trim();
  if (!artifact) return { error: 'bolt_actions needs the <boltArtifact>…</boltArtifact> text.' };
  if (artifact.length > 500 * 1024) return { error: 'Artifact too large (500 KB cap).' };
  // R4 S06 F-01: the model applies the artifact only to the project of
  // the session it is working in — the S18-H6 deploy_site pattern. A
  // sessionId from another pairing's chat is refused, and the effective
  // session must be one the caller owns (a turn with no session may not
  // name a foreign session outright).
  const requestedSession = typeof args.sessionId === 'string' && args.sessionId ? args.sessionId : undefined;
  const turnSession = execCtx?.sessionId;
  if (requestedSession && turnSession && requestedSession !== turnSession) {
    return { error: 'bolt_actions can only apply to this chat\'s own project.' };
  }
  const sessionId = requestedSession || turnSession;
  // Pass1 A05-M6: no session at all used to run the runner against
  // projects/ itself — sanitizeProjectPath then allowed
  // <foreign-session>/index.html and package.json writes at the
  // shared root. A session is required.
  if (!sessionId) {
    return { error: 'bolt_actions needs a chat session project — open a chat and apply the artifact there so files land in your own project.' };
  }
  if (!ensureSessionAccess(sessionId, execCtx?.pairingId ?? null)) {
    return { error: 'Access denied — this project belongs to another browser.' };
  }
  const parsed = parseBoltActions(artifact);
  const actions = parsed.flatMap((a) => a.actions);
  // R2-P2-S20-L4: dropped (unparseable/unknown) actions must be
  // visible — partial execution is not complete success.
  const droppedActions = parsed.reduce((n, a) => n + (a.droppedActions || 0), 0);
  if (actions.length === 0) {
    return { error: 'No <boltAction> found in the artifact — expected <boltArtifact title="…"><boltAction type="file" filePath="…">…</boltAction></boltArtifact>.' };
  }
  const alerts: { type: string; title: string; description: string }[] = [];
  const runner = new BoltActionRunner({
    sessionId,
    onAlert: (a) => alerts.push({ type: a.type, title: a.title, description: a.description }),
  });
  const states = await runner.runAll(actions);
  const lines = states.map((s) => {
    const label = s.action.type === 'file'
      ? `file ${s.action.filePath || ''}`
      : s.action.type;
    if (s.status === 'complete') {
      const extra = s.action.type === 'start' && s.result
        ? ` -> preview ${recordString(s.result, 'previewUrl') || ''}`
        : s.action.type === 'build' && s.result
          ? ` (${String(recordNumber(s.result, 'files') ?? 0)} files)`
          : s.action.type === 'file' && s.result
            ? ` (${String(recordNumber(s.result, 'bytes') ?? 0)} bytes)`
            : '';
      return `• ${label}: done${extra}`;
    }
    return `• ${label}: ${s.status}${s.error ? ` — ${s.error}` : ''}`;
  });
  const failed = states.filter((s) => s.status === 'failed').length + droppedActions;
  const wrote = states.filter((s) => s.status === 'complete' && s.action.type === 'file').length;
  return {
    success: failed === 0,
    message: `Bolt artifact: ${String(states.length)} action(s), ${String(states.filter((s) => s.status === 'complete').length)} done, ${String(failed)} failed. ${String(wrote)} file(s) written to ${path.relative(process.cwd(), runner.getProjectDir()) || 'projects/'}.`
      + (droppedActions > 0 ? ` ${String(droppedActions)} action(s) could not be parsed and were dropped — the artifact was only partially applied.` : '')
      + (failed > droppedActions ? ' Refused actions (shell/supabase) are listed below — they were not executed.' : '')
      + '\n' + lines.join('\n'),
    actions: states.map((s) => ({
      type: s.action.type,
      status: s.status,
      filePath: s.action.type === 'file' ? s.action.filePath : undefined,
      error: s.error,
      result: s.result,
      normalized: normalizeBoltAction(s.action).kind,
    })),
    alerts,
  };
}

/** R2-S14-H1: the directory a build_site ZIP imports into. The requesting
 * session's project dir when the turn has one — never a model-named dir,
 * so the build appears in the chat's own preview and two chats cannot
 * overwrite each other's "nexus-site". Without a session, the old
 * projectName dir (back-compat). Exported for the R2 tests. */
export function resolveBuildSiteDestDir(sessionId: string | undefined, projectName: string): string {
  // R2-P3-S19-L5: hash-suffixed stem (projectDirStem) — see execBuildPage.
  const sessionDir = sessionId ? projectDirStem(sessionId) : '';
  return sessionDir
    ? path.resolve(process.cwd(), 'projects', sessionDir)
    : path.resolve(process.cwd(), 'projects', projectName);
}

/** R2-H52 (bonus): the first ZIP entry name that would escape the project
 * dir on extract (AdmZip does not sanitize — zip-slip). Returns it, or
 * undefined when every entry is safe. Exported for the R2 tests. */
export function findUnsafeZipEntry(entryNames: string[]): string | undefined {
  return entryNames.find((raw) => {
    const name = (raw || '').replace(/\\/g, '/');
    return !name || name.startsWith('/') || name.split('/').some((s) => s === '..');
  });
}

/** R2-P2-S19-M8: ZIP import bounds — entry count, total uncompressed
 * size (zip-bomb disk fill), and symlink entries (a symlink entry
 * followed by entries under that link extracts THROUGH it; AdmZip
 * does not sanitise). Returns a refusal reason or undefined.
 * Exported for the R2 tests. */
const ZIP_IMPORT_MAX_ENTRIES = 2000;
const ZIP_IMPORT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export function validateZipImport(
  entries: Array<{ entryName: string; attr?: number; size?: number }>,
): string | undefined {
  const badName = findUnsafeZipEntry(entries.map((e) => e.entryName));
  if (badName !== undefined) return `entry "${badName}" escapes the project directory (zip-slip)`;
  if (entries.length > ZIP_IMPORT_MAX_ENTRIES) {
    return `too many entries (${String(entries.length)} > ${String(ZIP_IMPORT_MAX_ENTRIES)} cap)`;
  }
  let total = 0;
  for (const e of entries) {
    // Unix file type lives in the high 16 bits of the external attrs;
    // 0o120000 is a symlink.
    if (typeof e.attr === 'number' && ((e.attr >>> 16) & 0o170000) === 0o120000) {
      return `entry "${e.entryName}" is a symlink (symlink entries are refused)`;
    }
    total += typeof e.size === 'number' && Number.isFinite(e.size) && e.size > 0 ? e.size : 0;
    if (total > ZIP_IMPORT_MAX_TOTAL_BYTES) {
      return `extracted size over the ${String(ZIP_IMPORT_MAX_TOTAL_BYTES / (1024 * 1024))} MB cap (zip-bomb guard)`;
    }
  }
  return undefined;
}

async function execBuildSite(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  // M8: session-ownership check FIRST (bolt_actions/deploy_site
  // pattern) — before the worker check and the up-to-10-minute build,
  // so a foreign session is refused immediately. Without a session
  // the model-named project dir is claimed/checked the same way, so
  // one pairing cannot overwrite another's shared-name project.
  // Pass1 A05-M6: a turn session is required — the session-less
  // path claimed a model-named shared dir (projectName), so two
  // pairings building "nexus-site" fought over one directory.
  if (!execCtx?.sessionId) {
    return { error: 'build_site needs a chat session project — open a chat and build there so the site lands in your own project.' };
  }
  if (!ensureSessionAccess(execCtx.sessionId, execCtx?.pairingId ?? null)) {
    return { error: 'Access denied — this project belongs to another browser.' };
  }
  if (!isWorkerConfigured()) {
    return { error: 'build_site needs the browser worker (BROWSER_WORKER_URL + BROWSER_WORKER_KEY).' };
  }
  const builder = toolString(args.builder, '').toLowerCase();
  if (builder !== 'aistudio' && builder !== 'lovable') {
    return { error: 'build_site builder must be "aistudio" or "lovable".' };
  }
  const prompt = toolString(args.prompt, '').trim();
  if (!prompt) return { error: 'build_site needs a prompt.' };
  const projectName = (toolString(args.projectName, 'nexus-site') || 'nexus-site').replace(/[^A-Za-z0-9-_]/g, '-');
  const siteUrl = builder === 'aistudio' ? 'https://aistudio.google.com/' : 'https://lovable.dev';
  const task = builder === 'aistudio'
    ? `Open ${siteUrl}. If a Google sign-in page appears and nobody is signed in, stop and reply exactly LOGIN_REQUIRED. Create a new app build named "${projectName}" with this prompt: ${prompt}. Wait for the build to finish (up to 10 minutes). If a free-quota or limit error appears, reply exactly LIMIT_REACHED. When the build is done, download the project ZIP. End your summary with DOWNLOAD: <download URL or file path, or NONE> and FILES: <number of files>.`
    : `Open ${siteUrl}. If a sign-in page appears and nobody is signed in, stop and reply exactly LOGIN_REQUIRED. Create a new project named "${projectName}" with this prompt: ${prompt}. Wait for the build to finish (up to 10 minutes). If a limit error appears, reply exactly LIMIT_REACHED. When the build is done, download the project ZIP. End your summary with DOWNLOAD: <download URL or file path, or NONE> and FILES: <number of files>.`;
  try {
    // Pass5 HIGH: build_site drives the worker browser (AI Studio /
    // Lovable) where the GLOBAL google/site cookie stores apply —
    // same owner-only gate as browse_task/browse_job (Pass4 H1),
    // before BOTH worker calls, or a visitor turn browses/builds
    // signed in as the owner.
    await assertBrowseCookieStoreAllowed(execCtx);
    const summary = await runBrowseTask(task, siteUrl);
    if (/LOGIN_REQUIRED/.test(summary)) {
      return { error: 'The builder needs a signed-in Google/Lovable session in the worker browser (LOGIN_REQUIRED). Sign in once in the worker browser, then try again.' };
    }
    if (/LIMIT_REACHED/.test(summary)) {
      return { error: 'The builder hit its free-quota limit (LIMIT_REACHED). Wait for the quota to reset or switch builders.' };
    }
    const dlMatch = summary.match(/DOWNLOAD:\s*(\S+)/);
    const filesMatch = summary.match(/FILES:\s*(\d+)/);
    if (!dlMatch || dlMatch[1] === 'NONE' || !/^https?:\/\//.test(dlMatch[1])) {
      return { success: true, message: `Builder finished but no ZIP download was returned. ${summary.slice(0, 800)}` };
    }
    // Download the ZIP through the worker (≤8 MB) and import it.
    // Pass5 HIGH: re-gate — a store occupied during the (up to
    // 10-minute) build must not let the download job open a worker
    // context signed in as the owner either.
    await assertBrowseCookieStoreAllowed(execCtx);
    const job = await runBrowseJob({ type: 'download', url: dlMatch[1] }, {
      onCreated: (jobId, workerUrl) => recordBrowseJob(jobId, execCtx?.pairingId ?? null, workerUrl),
    });
    let payload: unknown = null;
    try { payload = JSON.parse(job.result || ''); } catch { /* not JSON */ }
    const b64 = recordString(payload, 'base64');
    if (!b64) return { success: true, message: `Build done (${filesMatch?.[1] || '?'} files) but the ZIP download failed: ${job.error || 'no file returned'}. Download URL was: ${dlMatch[1]}` };
    // M8: enforce the ≤8 MB worker-download bound on the payload
    // itself (base64 inflates by 4/3) before decoding it.
    if (b64.length > Math.ceil((8 * 1024 * 1024 * 4) / 3) + 4) {
      return { error: 'build_site refused the downloaded ZIP: over the 8 MB download cap.' };
    }
    const AdmZip = await loadAdmZip();
    const zip = new AdmZip(Buffer.from(b64, 'base64'));
    // S14-H1 (2026-12-02): the ZIP used to land in projects/<projectName>/
    // — a directory named by the model, never the requesting session — so
    // the build never appeared in the chat's own preview and two chats
    // building "nexus-site" overwrote each other. It now imports into the
    // requesting session's project dir; without a session it keeps the old
    // projectName dir.
    const destDir = resolveBuildSiteDestDir(execCtx?.sessionId, projectName);
    // H52 (bonus): AdmZip does not sanitize entry names — a ZIP entry
    // like ../../.env would escape the project dir on extract (zip-slip).
    // Validate every entry name first; a single bad entry refuses the
    // whole import instead of extracting the rest.
    const zipProblem = validateZipImport(zip.getEntries().map((e) => ({
      entryName: e.entryName,
      attr: e.attr,
      size: e.header.size,
    })));
    if (zipProblem) {
      return { error: `build_site refused the downloaded ZIP: ${zipProblem}.` };
    }
    await fs.mkdir(destDir, { recursive: true });
    zip.extractAllTo(destDir, true);
    // Pass1 A05-H4/L6: strip secret files/dirs, .npmrc and symlinks
    // the builder ZIP may have planted (same discipline as
    // github_import) before anything installs or runs from it.
    {
      const stripWalk = async (dir: string, rel: string): Promise<void> => {
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const e of entries) {
          const abs = path.join(dir, e.name);
          const childRel = rel ? `${rel}/${e.name}` : e.name;
          if (e.isSymbolicLink() || e.name === '.npmrc'
            || (e.isDirectory() && isSecretDirName(e.name))
            || (!e.isDirectory() && (isSecretPath(childRel) || isArchiveExcludedBasename(e.name)))) {
            await fs.rm(abs, { recursive: true, force: true }).catch(() => {});
            continue;
          }
          if (e.isDirectory() && e.name !== 'node_modules') await stripWalk(abs, childRel);
        }
      };
      await stripWalk(destDir, '');
    }
    const entries = zip.getEntries().map((e) => e.entryName).slice(0, 20);
    const previewDir = execCtx?.sessionId ? projectDirStem(execCtx.sessionId) : projectName;
    return { success: true, message: `Site built: ${path.relative(process.cwd(), destDir)}/ (${String(filesMatch?.[1] || entries.length)} file(s)). Files: ${entries.join(', ')}. Preview it at /projects/${previewDir}/index.html.` };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

async function execDeploySite(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const repo = toolString(args.repo, '').trim();
  if (!repo) return { error: 'deploy_site needs a repo (owner/repo or a plain name).' };
  // S18-H6: the model deploys only the project of the session it is
  // working in. A sessionId from another pairing's chat is refused —
  // deploying it would push (and go live with) someone else's site.
  const requestedSession = args.sessionId ? toolString(args.sessionId) : undefined;
  const turnSession = execCtx?.sessionId;
  if (requestedSession && turnSession && requestedSession !== turnSession) {
    return { error: 'deploy_site can only deploy this chat\'s own project.' };
  }
  // R2-P2-S10-M1: mirror execBoltActions — the mismatch check above
  // only fires when BOTH ids exist, so a turn with no session (live/
  // voice) could name another pairing's session outright and deploy
  // (publish) their project under the caller's token. The effective
  // session must be one the caller owns.
  const sessionId = requestedSession || turnSession;
  // Pass1 A05-M6: no session = deploy of whatever the shared
  // projects/ root held. A session is required.
  if (!sessionId) {
    return { error: 'deploy_site needs a chat session project — open the chat whose project you want to deploy.' };
  }
  if (!ensureSessionAccess(sessionId, execCtx?.pairingId ?? null)) {
    return { error: 'Access denied — this project belongs to another browser.' };
  }
  const priv = toolBoolStrict(args.isPrivate, 'isPrivate');
  if (priv.error) return { error: priv.error };
  const job = await startDeploy({
    sessionId,
    repo,
    isPrivate: priv.value,
    branch: args.branch ? toolString(args.branch) : 'main',
    commitMessage: 'Deploy site from Nexus AI Studio',
    // C4 (2026-12-02): deploy with THIS pairing's token, never the legacy one.
    pairingId: execCtx?.pairingId ?? null,
    googleSub: execCtx?.googleSub ?? null,
  });
  // L6: return immediately with the job id — do NOT block the turn polling
  // the job for up to 6 minutes. The UI's Deploy button already polls
  // the job status, and the model can check it via the deploy job id.
  // (Narration change: the reply now says the deploy STARTED, not that it
  // finished — the live URL arrives when the job reaches 'live'.)
  return { success: true, message: `Deploy started (job ${job.id}). The Deploy button in the UI polls live status — the site goes live once the job reaches 'live'.` };
}

async function execWebSearch(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const q = toolString(args.query, '').trim();
  if (!q) return { error: 'web_search needs a query.' };
  // Pass1 A17-M7: per-turn search budget.
  const budgetRefusal = spendWebToolBudget(execCtx, 'search');
  if (budgetRefusal) return { error: budgetRefusal };
  try {
    // One shared implementation (server/agent/webSearch.ts): worker
    // multi-provider chain first, then SearXNG, DuckDuckGo, Wikipedia.
    // Free-tier turns skip the worker leg (security audit 2: never
    // wake the worker / burn its search keys for a free turn).
    const { isFreeTierExecCtx } = await import('./freeAi.ts');
    // Pass1 A17-H2 (model-tool side): only owner turns may wake the
    // worker / burn its search keys; free-tier and non-owner turns
    // use the keyless legs.
    const ownerTurn = isOwnerKey(ownerKeyForPairing(execCtx?.pairingId ?? null));
    const outcome = await searchWeb(q, { noWorker: isFreeTierExecCtx(execCtx) || !ownerTurn });
    return { success: true, message: formatSearchResults(outcome, q) };
  } catch (err: unknown) {
    return { error: `Web search failed: ${errMsg(err)}` };
  }
}

async function execReadPage(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const url = toolString(args.url, '').trim();
  if (!url) return { error: 'read_page needs a url.' };
  // Pass1 A17-M7: per-turn fetch budget.
  const budgetRefusal = spendWebToolBudget(execCtx, 'fetch');
  if (budgetRefusal) return { error: budgetRefusal };
  try {
    const html = await fetchText(url);
    const text = stripHtmlToText(html);
    if (!text) return { success: true, message: '(Page returned no readable text — it may be JS-rendered; use browse_task instead.)' };
    // Pass1 A17-M5: page text is untrusted data, framed as such.
    return { success: true, message: wrapUntrustedWebContent(cap(text), stripUrlCredentials(url)) };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

async function execGenerateImage(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const rawPrompt = toolString(args.prompt, '').trim();
  const { text: prompt, truncated: promptTruncated } = slicePrompt(rawPrompt, 300);
  if (!prompt) return { error: 'generate_image_pollinations needs a prompt.' };
  const reqW = Math.trunc(Number(args.width)) || 512;
  const reqH = Math.trunc(Number(args.height)) || 512;
  const width = Math.min(Math.max(reqW, 64), 1024);
  const height = Math.min(Math.max(reqH, 64), 1024);
  // C16-H1: no pairing is NEVER the owner; identity is pairing/
  // googleSub, never the rotatable sessionId.
  const imgOwner = execCtx?.pairingId != null && isOwnerKey(ownerKeyForPairing(execCtx.pairingId));
  const imgIdentity = execCtx?.pairingId || execCtx?.googleSub || 'anon-shared';
  const release = reserveGeneratedSlot(generatedSessionTag(imgIdentity), imgOwner);
  if (!release) return { error: 'Too many image generations in flight right now — wait for one to finish, then retry.' };
  try {
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${String(width)}&height=${String(height)}&model=flux&nologo=true`;
    // B17-M5: fixed host, but a redirect to private must not be followed.
    const res = await fetchAllowlisted(url, {
      allowedPorts: [80, 443],
      headers: { 'User-Agent': 'NexusAI/1.1' },
      signal: AbortSignal.timeout(90000),
    });
    if (!res.ok) throw new Error(`Pollinations HTTP ${String(res.status)}`);
    const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(contentType)) {
      void res.body?.cancel().catch(() => undefined);
      return { error: `Pollinations returned a non-image response (${contentType || 'no content-type'}). Try a different prompt.` };
    }
    const buf = await readBodyCapped(res);
    const saved = await saveGeneratedImage(buf, { sessionId: execCtx?.sessionId, owner: imgOwner, identityKey: imgIdentity });
    const notes: string[] = [];
    if (promptTruncated) notes.push(`prompt was truncated to 300 chars (was ${String(Array.from(rawPrompt).length)})`);
    if (width !== reqW || height !== reqH) notes.push(`dimensions clamped to ${String(width)}x${String(height)} (requested ${String(reqW)}x${String(reqH)}, allowed 64-1024)`);
    return {
      success: true,
      imageUrl: saved.imageUrl,
      ...(saved.projectPath ? { projectPath: saved.projectPath } : {}),
      width, height,
      message: `Image generated: ${saved.imageUrl} (Pollinations, free, no key; ${String(width)}x${String(height)}).${saved.projectPath ? ` A copy is in the project at ${saved.projectPath} — reference that relative path from the built site so it survives deploy/export.` : ''}${saved.projectCopyError ? ` Note: project copy failed (${saved.projectCopyError}); the preview URL works but will expire in 7 days.` : ''}${notes.length ? ` Note: ${notes.join('; ')}.` : ''}`,
    };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  } finally {
    release();
  }
}

async function execFileGrep(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const query = toolString(args.query, '').toLowerCase();
  if (!query) return { error: 'file_grep needs a query.' };
  // R2-P3-S19-L4: bound the query — it is lowercased/includes-matched
  // against every scanned line, so an unbounded query is pure waste.
  if (query.length > 500) return { error: 'file_grep query is too long (500 character cap).' };
  // H2: secret-file guard shared with geminiService (grep_search there).
  // Dynamic import, NOT a static one: geminiService imports nexusTools
  // and spreads it at module top level, so a static import back would
  // crash with a TDZ ReferenceError whenever nexusTools loads first
  // (proven: `Cannot access 'nexusTools' before initialization`). At
  // call time both modules are fully initialised, so this resolves.
  const { isSecretRelativePath } = await import('./geminiService.ts');
  const skipDirs = new Set(['node_modules', 'dist', '.git', 'data', '.aws', '.docker', '.kube', '.ssh', '.gnupg', '.azure']);
  // R2 S01 H-1: never grep another pairing's project files.
  const grepOwner = ownerKeyForPairing(execCtx?.pairingId ?? null);
  const hits: string[] = [];
  // L8: total budget — a per-file cap alone still walked/read the
  // whole workspace on every call.
  const grepDeadline = Date.now() + 10000;
  let grepFilesScanned = 0;
  let grepVisited = 0; // Pass3 C05-L2: empty-dir trees count too
  let grepBytesScanned = 0;
  let grepBudgetHit = false;
  const grepBudgetExhausted = (): boolean => {
    if (grepFilesScanned >= 2000 || grepVisited >= 20000 || grepBytesScanned >= 20 * 1024 * 1024 || Date.now() > grepDeadline) {
      grepBudgetHit = true;
      return true;
    }
    return false;
  };
  async function walk(dir: string, rel: string) {
    if (hits.length >= 20 || grepBudgetExhausted()) return;
    let entries: Dirent[] = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      grepVisited += 1;
      if (hits.length >= 20 || grepBudgetExhausted()) return;
      if (e.isDirectory()) {
        const dirRel = rel ? `${rel}/${e.name}` : e.name;
        // 'projects' is a container, not content: descend through it so
        // a non-owner turn can still reach its OWN session files below
        // it — the helper itself stays strict (like server.ts
        // isToolPathReadableByOwner, which the HTTP call sites also
        // special-case for 'projects'), and every session dir and file
        // below it still goes through isNexusPathReadableByOwner.
        const traversable = dirRel === 'projects' || isNexusPathReadableByOwner(dirRel, grepOwner);
        if (!skipDirs.has(e.name) && traversable) await walk(path.join(dir, e.name), dirRel);
      } else if (e.isFile()) {
        // H2: never grep secret files — a match would leak key material
        // into the model's context (mirrors geminiService grep_search).
        const fileRel = rel ? `${rel}/${e.name}` : e.name;
        if (isSecretRelativePath(fileRel)) continue;
        if (!isNexusPathReadableByOwner(fileRel, grepOwner)) continue;
        const ext = e.name.split('.').pop()?.toLowerCase() || '';
        if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'mp3', 'mp4', 'zip', 'apk'].includes(ext)) continue;
        try {
          const st = await fs.stat(path.join(dir, e.name));
          if (st.size > 200 * 1024) continue;
          grepFilesScanned++;
          grepBytesScanned += st.size;
          const content = await fs.readFile(path.join(dir, e.name), 'utf-8');
          const lines = content.split('\n');
          lines.forEach((line, i) => {
            if (hits.length < 20 && line.toLowerCase().includes(query)) {
              hits.push(`${rel ? `${rel}/` : ''}${e.name}:${String(i + 1)}: ${line.trim().slice(0, 120)}`);
            }
          });
        } catch { /* skip unreadable */ }
      }
    }
  }
  await walk(process.cwd(), '');
  const budgetNote = grepBudgetHit ? '\n(Search stopped at its file/byte/time budget — results may be incomplete.)' : '';
  if (!hits.length) return { success: true, message: `No matches for "${toolString(args.query)}".${budgetNote}` };
  return { success: true, message: hits.join('\n') + budgetNote };
}

async function execLocalRag(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const query = toolString(args.query, '').trim();
  if (!query) return { error: 'local_rag needs a query.' };
  const passages = await collectRagPassages(execCtx);
  if (!passages.length) return { success: true, message: 'EMPTY_INDEX — the local corpus is empty (no project files or goals yet).' };
  const ranked = rankRag(query, passages, Math.min(Math.max(Number(args.topK) || 5, 1), 10));
  if (!ranked.length) return { success: true, message: `NOT_FOUND — nothing in the local corpus matches "${query}".` };
  const lines = ranked.map((r, i) => `${String(i + 1)}. [${r.score.toFixed(2)}] [${r.passage.source}]\n   ${r.snippet}`);
  return { success: true, message: `FOUND:\n${lines.join('\n')}` };
}

async function execVectorStore(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const action = toolString(args.action, '').toLowerCase();
  const store = await loadStore();
  // R2-P2-S19-M3: entries are scoped to the caller's owner key — a
  // second pairing can no longer list/search/remove/clear the
  // owner's vectors (execCtx was received but never used for this).
  const owner = ownerKeyForPairing(execCtx?.pairingId ?? null);
  const mine = store.vectorStore.filter((e) => entryVisibleToOwner(e, owner));
  if (action === 'add') {
    const id = toolString(args.id, '').trim();
    const text = toolString(args.text, '').trim();
    if (!id || !text) return { error: 'vector_store add needs id + text.' };
    // L7: bound id/text (text is re-embedded and persisted whole).
    if (id.length > 200) return { error: 'vector_store id is too long (200 character cap).' };
    if (text.length > 20000) return { error: 'vector_store text is too long (20000 character cap).' };
    const embedding = hashEmbed(text);
    const idx = store.vectorStore.findIndex((e) => e.id === id && entryVisibleToOwner(e, owner));
    const entry: VectorEntry = { id, text, embedding, metadata: {}, ownerKey: storeOwnerKey(owner) };
    if (idx >= 0) store.vectorStore[idx] = entry;
    else store.vectorStore.push(entry);
    // R2 MEMORY F7: enforce the 200 cap in memory at the push site.
    enforceVectorStoreCap(store);
    saveStoreSoon();
    const myCount = store.vectorStore.filter((e) => entryVisibleToOwner(e, owner)).length;
    return { success: true, message: `Stored "${id}" (${idx >= 0 ? 'replaced' : 'new'}). Store size: ${String(myCount)}.` };
  }
  if (action === 'search') {
    const query = toolString(args.query, '').trim();
    if (!query) return { error: 'vector_store search needs a query.' };
    // S19 F5: search is a read — score RAG passages ephemerally
    // alongside the caller's stored entries, never mutating the store.
    const passages = await collectRagPassages(execCtx);
    const ragEntries: VectorEntry[] = passages.map((p, i) => ({
      id: `rag:${String(i)}`, text: p.text, embedding: hashEmbed(p.text), metadata: { source: p.source },
    }));
    const candidates = [...mine, ...ragEntries];
    if (!candidates.length) return { success: true, message: 'Vector store is empty.' };
    const hits = scoreVectorEntries(candidates, query, Math.min(Math.max(Number(args.topK) || 5, 1), 10));
    if (!hits.length) return { success: true, message: 'No hits.' };
    return { success: true, message: hits.map((h, i) => `${String(i + 1)}. [${h.score.toFixed(2)}] [${h.entry.metadata?.source || h.entry.id}]\n   ${h.entry.text.slice(0, 300)}`).join('\n') };
  }
  if (action === 'list') {
    if (!mine.length) return { success: true, message: 'Vector store is empty.' };
    return { success: true, message: `${String(mine.length)} entries:\n${mine.slice(0, 20).map((e) => `• ${e.id} — ${e.text.slice(0, 80)}`).join('\n')}` };
  }
  if (action === 'remove') {
    const id = toolString(args.id, '').trim();
    const before = mine.length;
    store.vectorStore = store.vectorStore.filter((e) => !(e.id === id && entryVisibleToOwner(e, owner)));
    saveStoreSoon();
    const after = store.vectorStore.filter((e) => entryVisibleToOwner(e, owner)).length;
    return { success: true, message: before === after ? `No entry "${id}".` : `Removed "${id}".` };
  }
  if (action === 'clear') {
    store.vectorStore = store.vectorStore.filter((e) => !entryVisibleToOwner(e, owner));
    saveStoreSoon();
    return { success: true, message: 'Vector store cleared.' };
  }
  return { error: 'vector_store action must be add | search | list | remove | clear.' };
}

function authLabel(auth: string): string {
  if (auth === 'none') return 'No key';
  if (auth === 'api_key') return 'API key';
  return 'OAuth';
}

function execPublicApiDiscovery(args: ToolArgs): ToolResult {
  const q = toolString(args.query, '').trim();
  const categories = [...new Set(PUBLIC_APIS.map((a) => a.category))].sort();
  if (!q) return { success: true, message: `API categories (${String(categories.length)}): ${categories.join(', ')}. Give a category or a keyword to search.` };
  if (q.toLowerCase() === 'nokey') {
    const list = PUBLIC_APIS.filter((a) => a.auth === 'none').slice(0, 10);
    return { success: true, message: `No-key APIs (${String(PUBLIC_APIS.filter((a) => a.auth === 'none').length)} total, showing ${String(list.length)}):\n${list.map((a) => `• ${a.name} — ${a.category} • No key\n  ${a.descriptionBn}\n  ${a.url}`).join('\n')}` };
  }
  const catMatch = categories.find((c) => c.toLowerCase() === q.toLowerCase());
  let results: PublicApiEntry[] = [];
  if (catMatch) results = PUBLIC_APIS.filter((a) => a.category === catMatch);
  else {
    const lq = q.toLowerCase();
    results = PUBLIC_APIS.filter((a) =>
      a.name.toLowerCase().includes(lq) || a.category.toLowerCase().includes(lq) ||
      a.descriptionBn.includes(q) || a.descriptionEn.toLowerCase().includes(lq));
  }
  if (!results.length) return { success: true, message: `No APIs found for "${q}".` };
  const shown = results.slice(0, 10);
  return { success: true, message: `${String(results.length)} result(s)${results.length > 10 ? ` (showing 10)` : ''}:\n${shown.map((a) => `• ${a.name} — ${a.category} • ${authLabel(a.auth)}\n  ${a.descriptionBn}\n  ${a.url}`).join('\n')}\nSnapshot checked Nov 2026 — verify the live API before using it.` };
}

const NEED_TO_CATEGORY: Array<[RegExp, string]> = [
  [/host|deploy|website|site|static/i, 'hosting'],
  [/db|database|sql|postgres|mongo|mysql/i, 'database'],
  [/mail|smtp|email/i, 'email'],
  [/storage|file|upload|cdn/i, 'storage'],
  [/monitor|uptime|sentry|log/i, 'monitoring'],
  [/ai|llm|gemini|groq|model/i, 'ai'],
  [/map|geo|location/i, 'maps'],
  [/auth|login|sign|user/i, 'auth'],
];

function execFreeTierDirectory(args: ToolArgs): ToolResult {
  const q = toolString(args.query, '').trim();
  const note = 'Snapshot checked Nov 2026 — free tiers change; verify the current tier on the provider’s pricing page before choosing.';
  if (!q) {
    const cats = [...new Set(FREE_TIERS.map((s) => s.category))].sort();
    return { success: true, message: `Free-tier categories: ${cats.join(', ')}. Describe a need (e.g. "host a website") or a keyword.` };
  }
  const catHit = NEED_TO_CATEGORY.find(([re]) => re.test(q));
  let results: FreeTierEntry[] = [];
  if (catHit) results = FREE_TIERS.filter((s) => s.category === catHit[1] && !s.needsCard);
  if (!results.length) {
    const lq = q.toLowerCase();
    results = FREE_TIERS.filter((s) =>
      s.name.toLowerCase().includes(lq) || s.category.toLowerCase().includes(lq) ||
      s.freeTierEn.toLowerCase().includes(lq) || s.freeTierBn.includes(q) || s.url.toLowerCase().includes(lq));
  }
  if (!results.length) return { success: true, message: `No free-tier services found for "${q}".` };
  const shown = results.slice(0, 8);
  return { success: true, message: `${String(results.length)} result(s)${results.length > 8 ? ' (showing 8)' : ''}:\n${shown.map((s) => `• ${s.name} — ${s.freeTierEn} ${s.needsCard ? 'A card is required.' : 'No card needed.'}\n  ${s.url}`).join('\n')}\n${note}` };
}

/** R2-P2-S19-L8: strict numeric parsing for desh_api — parseInt/
 * parseFloat truncated decimals and trailing junk (`number 12.9`,
 * `taka 12abc`) and negative taka/tax/zakat produced nonsense. */
function parseDeshInteger(raw: string): number | null {
  const t = toLatinDigits(raw).trim().replace(/,/g, '');
  if (!/^-?\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) && Math.abs(n) <= 999_999_999_999 ? n : null;
}
function parseDeshAmount(raw: string): number | null {
  const t = toLatinDigits(raw).trim().replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) && n <= 1e12 ? n : null;
}

async function execDeshApi(args: ToolArgs): Promise<ToolResult> {
  const raw = toolString(args.command, '').trim();
  if (!raw) return { error: 'desh_api needs a command, e.g. "divisions", "districts ঢাকা", "number 1250", "tax 30000", "banks", "gold".' };
  const [head, ...rest] = raw.split(/\s+/);
  const tail = rest.join(' ');
  const cmd = head.toLowerCase();
  const districts: Record<string, string[]> = DESH_DATA.districtsByDivision || {};
  switch (cmd) {
    case 'divisions': {
      const divs = Object.keys(districts);
      // L8: counts computed from the bundled data, not hard-coded
      // strings that drift (upazila/union/bank counts are not in the
      // bundled data, so they are not claimed here).
      const districtCount = Object.values(districts).reduce((n, list) => n + list.length, 0);
      return { success: true, message: `Divisions (${String(divs.length)}): ${divs.join(', ')}. Districts: ${String(districtCount)}.` };
    }
    case 'districts': {
      const div = tail || raw;
      const byName = recordGet(districts, div);
      const list = byName ?? Object.entries(districts).find(([k]) => k.includes(div) || div.includes(k))?.[1];
      if (!list) return { success: true, message: `Unknown division "${div}". Try: ${Object.keys(districts).join(', ')}.` };
      return { success: true, message: `Districts of ${div} (${String(list.length)}): ${list.join(', ')}` };
    }
    case 'number': {
      const n = parseDeshInteger(tail);
      if (n === null) return { error: `"number" needs an integer, e.g. "number 1250".` };
      return { success: true, message: `${String(n)} = ${banglaNumberWords(n)}` };
    }
    case 'taka': {
      const amount = parseDeshAmount(tail);
      if (amount === null) return { error: `"taka" needs a non-negative amount, e.g. "taka 1250.50".` };
      return { success: true, message: `${formatLakhCrore(amount)} (${formatLakhCroreWords(amount)}) — ${takaInWords(amount)}` };
    }
    case 'date': {
      const m = tail.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
      if (!m) return { error: `"date" needs yyyy-mm-dd, e.g. "date 2026-12-16".` };
      const out = toBanglaDate(Number(m[1]), Number(m[2]), Number(m[3]));
      return out ? { success: true, message: `${tail} = ${out}` } : { error: 'Invalid date.' };
    }
    case 'nid': {
      const ok = isValidNidFormat(tail);
      return { success: true, message: ok ? 'Valid NID format (10 or 17 digits). Format only — nothing is looked up.' : 'Not a valid NID format (needs 10 or 17 digits).' };
    }
    case 'plate': {
      const ok = isValidPlateFormat(tail);
      return { success: true, message: ok ? 'Looks like a valid Bangladeshi plate format. Format only — nothing is looked up.' : 'Not a recognised Bangladeshi plate format (e.g. "ঢাকা মেট্রো-গ ১২-৩৪৫৬").' };
    }
    case 'tax': {
      const monthly = parseDeshAmount(tail);
      if (monthly === null) return { error: `"tax" needs a non-negative monthly income, e.g. "tax 30000".` };
      const annual = monthly * 12;
      const tax = incomeTax(monthly);
      return { success: true, message: `Monthly ৳${monthly.toLocaleString('en-US')} → annual ৳${annual.toLocaleString('en-US')}, estimated income tax ৳${Math.round(tax).toLocaleString('en-US')} per year (slabs 0%/5%/10%/15%/20%/25%; no exemption/rebate/minimum tax applied).` };
    }
    case 'zakat': {
      const assets = parseDeshAmount(tail);
      if (assets === null) return { error: `"zakat" needs a non-negative asset amount, e.g. "zakat 500000".` };
      return { success: true, message: `Zakat at 2.5% on ৳${assets.toLocaleString('en-US')} = ৳${(assets * 0.025).toLocaleString('en-US')} (check the assets reach nisab first — 87.48 g gold or 612.36 g silver).` };
    }
    case 'bijoy': {
      return { success: true, message: bijoyToUnicode(tail) };
    }
    case 'unicode': {
      return { success: true, message: unicodeToBijoy(tail) };
    }
    case 'banks': {
      const banks = await deshCached<DeshBank[]>('banks', 7 * 24 * 3600 * 1000, () => deshGet('/v1/banks'), isDeshBankList);
      if (!banks) return { success: true, message: 'Bank list is unavailable offline right now (no cached data and the Desh API could not be reached).' };
      return { success: true, message: `${String(banks.length)} banks:\n${banks.slice(0, 20).map((b) => `• ${b.nameBn || b.name || ''} (${b.code || ''})`).join('\n')}${banks.length > 20 ? `\n…${String(banks.length - 20)} more` : ''}` };
    }
    case 'branches': {
      const [bankCode, district] = tail.split(/\s+/);
      if (!bankCode) return { error: `"branches" needs a bank code, e.g. "branches dbbl".` };
      const key = `branches:${bankCode}:${district || ''}`;
      const branches = await deshCached<DeshBranch[]>(key, 7 * 24 * 3600 * 1000, () =>
        deshGet(`/v1/banks/${encodeURIComponent(bankCode)}/branches${district ? `?district=${encodeURIComponent(district)}` : ''}`), isDeshBranchList);
      if (!branches) return { success: true, message: 'Branch list is unavailable offline right now.' };
      return { success: true, message: `${String(branches.length)} branches:\n${branches.slice(0, 15).map((b) => `• ${b.nameBn || b.name || ''} — ${b.district || ''}${b.routingNumber ? ` (routing ${b.routingNumber})` : ''}`).join('\n')}${branches.length > 15 ? `\n…${String(branches.length - 15)} more` : ''}` };
    }
    case 'gold': {
      const gold = await deshCached<DeshGold>('gold', 24 * 3600 * 1000, () => deshGet('/v1/gold/prices'), isDeshGold);
      if (!gold) return { success: true, message: 'Gold price is unavailable offline right now (no cached data and the Desh API could not be reached).' };
      return { success: true, message: `Gold (BAJUS 22k): ৳${(gold.perVoriBdt || 0).toLocaleString('en-US')} per vori, ৳${(gold.perGramBdt || 0).toLocaleString('en-US')} per gram${gold.updatedAt ? ` (updated ${gold.updatedAt})` : ''}.` };
    }
    case 'unions': {
      const upazila = tail.trim();
      if (!upazila) return { error: `"unions" needs an upazila slug, e.g. "unions palashbari".` };
      const unions = await deshCached<DeshUnion[]>(`unions:${upazila}`, 7 * 24 * 3600 * 1000, () => deshGet(`/v1/unions?upazila=${encodeURIComponent(upazila)}`), isDeshUnionList);
      if (!unions) return { success: true, message: 'Union list is unavailable offline right now.' };
      const names = unions.map((u) => (typeof u === 'string' ? u : u.nameBn || u.name)).filter((n): n is string => typeof n === 'string');
      return { success: true, message: `Unions of ${upazila} (${String(names.length)}): ${names.join(', ')}` };
    }
    default: {
      // Bare text falls back to a district search, then number words.
      const list = Object.entries(districts).find(([k, v]) => v.includes(raw) || k === raw);
      if (list) return { success: true, message: `${raw} is a district of ${list[0]} division.` };
      const n = parseDeshInteger(raw);
      if (n !== null) {
        return { success: true, message: `${String(n)} = ${banglaNumberWords(n)}` };
      }
      return { error: `Unknown desh_api command "${head}". Try: divisions, districts <division>, number <n>, taka <amount>, date <yyyy-mm-dd>, nid <n>, plate <plate>, tax <monthly>, zakat <assets>, bijoy <text>, unicode <text>, banks, branches <code>, gold, unions <upazila>.` };
    }
  }
}

/** Pass4 H1 + Pass5 HIGH: browse_task / browse_job / browse_vision
 * (screenshot) / build_site (runBrowseTask + download runBrowseJob)
 * create worker browser contexts exactly like a live tab, and the
 * worker applies its GLOBAL google/site cookie stores to every new
 * context — so a non-owner turn could browse signed in as the owner
 * even though live starts are gated (Pass3 C07-H1). Same gate here:
 * owner pairing or verified admin identity is exempt; anyone else
 * (including NO pairing — null must never fall through to the
 * 'legacy' owner slot, per the login-persistence audit) is refused
 * while either store is occupied, and a probe failure fails closed.
 * The live-start error text points at browse_task as the fallback,
 * which is wrong here, so refusals are reworded for these tools. */
async function assertBrowseCookieStoreAllowed(execCtx?: LiveExecCtx): Promise<void> {
  const pairingId = execCtx?.pairingId ?? null;
  if (pairingId && isOwnerPairing(pairingId)) return;
  let isAdmin = false;
  if (pairingId) {
    try {
      const identity = await getGoogleIdentity(pairingId);
      // A threaded googleSub that disagrees with the pairing's stored
      // identity forfeits admin (same rule as browserProfileScopeForExecCtx).
      isAdmin = identity?.role === 'admin'
        && (execCtx?.googleSub == null || identity.uid === execCtx.googleSub);
    } catch { isAdmin = false; }
  }
  try {
    await assertLiveStartCookieStoreAllowed(pairingId ?? 'no-pairing', isAdmin);
  } catch (err: unknown) {
    const status = (err as { status?: unknown } | null)?.status;
    if (status === 503) {
      throw new Error('Browsing is unavailable right now — the saved sign-in store could not be checked. Please try again in a moment.');
    }
    throw new Error('Browsing is owner-only while a saved sign-in is stored — a visitor browser would open signed in as the owner. Ask the owner to clear the saved sign-in, or use read_page / web_search instead.');
  }
}

async function execBrowseTask(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  try {
    await assertBrowseCookieStoreAllowed(execCtx);
    const text = await runBrowseTask(toolString(args.task, ''), args.url ? toolString(args.url) : undefined);
    return { success: true, message: text || '(The browser worker returned no text.)' };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

async function execBrowseJob(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  try {
    await assertBrowseCookieStoreAllowed(execCtx);
    const result = await runBrowseJob({
      type: args.type ? toolString(args.type) : 'read',
      url: toolString(args.url, ''),
      selector: args.selector ? toolString(args.selector) : undefined,
      submit: Boolean(args.submit),
    }, {
      isCancelled: execCtx?.isCancelled,
      // B09-M2: ownership recorded at creation (before polling).
      onCreated: (jobId, workerUrl) => recordBrowseJob(jobId, execCtx?.pairingId ?? null, workerUrl),
    });
    if (result.jobId) {
      void markBrowseJobStatus(result.jobId,
        ['paused', 'paused-needs-user', 'needs-user', 'waiting-user', 'challenge'].includes(result.status) ? 'paused' : 'terminal')
        .catch(() => undefined);
    }
    if (['done', 'completed', 'success'].includes(result.status)) {
      return { success: true, message: result.result || '(Job finished with no result text.)' };
    }
    if (['paused', 'paused-needs-user', 'needs-user', 'waiting-user', 'challenge'].includes(result.status)) {
      if (result.recorded === false) {
        return { success: true, message: `Job ${result.jobId} is paused and needs you (CAPTCHA / login), BUT its ownership record could not be saved on this server, so browse_resume will refuse it (fail-closed). Solve the challenge in your browser and re-run the job instead of resuming.` };
      }
      return { success: true, message: `Job ${result.jobId} is paused and needs you (CAPTCHA / login). Solve the challenge in your browser — open the same page in a live tab and complete it there — then call browse_resume with jobId ${result.jobId} (it harvests that tab's cookies, so the job resumes signed in).` };
    }
    return { error: `Browse job ${result.status}: ${result.error || 'failed'}` };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

async function execBrowseVision(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const url = toolString(args.url, '').trim();
  const question = toolString(args.question, '').trim();
  if (!url || !question) return { error: 'browse_vision needs url + question.' };
  // 1. Text first.
  let pageText = '';
  try { pageText = stripHtmlToText(await fetchText(url)); } catch { /* fall through to vision */ }
  const questionWords = question.toLowerCase().split(/[\s,?.!]+/).filter((w) => w.length >= 3);
  // BRW-L7: one shared word (e.g. "color" in a footer) used to skip
  // vision entirely. Require a strict majority of the question's
  // distinctive words to appear in the page text before answering
  // from text — the same majority rule webSearch relevantResults uses.
  const matchedWords = questionWords.filter((w) => pageText.toLowerCase().includes(w));
  const requiredMatches = Math.floor(questionWords.length / 2) + 1;
  if (pageText && questionWords.length > 0 && matchedWords.length >= requiredMatches) {
    return { success: true, message: `Answered from the page text (no screenshot needed):\n${cap(pageText)}` };
  }
  // Item 3 — login pages are describe-only from page text: a sign-in
  // screenshot is never sent to vision (Gemini refuses it "for
  // security reasons"), and no credential is ever read, typed, or
  // submitted. LOGIN_REQUIRED / user-solves-challenge behaviour is
  // untouched — this only changes how the page is described.
  if (isLoginPage(url, pageText)) {
    if (pageText) {
      return { success: true, message: `This is a sign-in page — described from the page text (screenshots are not sent to vision for login pages):\n${cap(pageText)}` };
    }
    return { success: true, message: 'This looks like a sign-in page, but no readable page text was found — I cannot describe it from a screenshot. Open it in the live browser (browser_goto) and read the live tab text, or ask the user what it says.' };
  }
  // 2. Screenshot (last resort), capped at 120 KB. Pass4 H1: the
  // screenshot is a worker browser context (global cookie stores
  // apply), so it is gated like a live start; the direct page-text
  // paths above fetch without cookies and stay available to all.
  try {
    await assertBrowseCookieStoreAllowed(execCtx);
  } catch (err: unknown) {
    return { success: true, message: `${errMsg(err)} Page text instead:\n${cap(pageText || '(no readable text)')}` };
  }
  try {
    // SEC-H1 (Phase 2): the turn's pairing id rides along so a
    // screenshot of the site's own preview passes the pairing gate on
    // /projects; foreign URLs never get the cookie (see
    // screenshotAuthCookies).
    // RAM S12: cap the worker body at the 120 KB vision limit — an
    // oversize shot is cut off mid-stream (413, mapped below to the
    // same too-large message) instead of buffered whole then dropped.
    const shot = await getScreenshot(url, undefined, undefined, execCtx?.pairingId ?? undefined, { maxJpegBytes: 120 * 1024 });
    const byteLen = Math.floor(shot.jpegBase64.length * 0.75);
    if (byteLen > 120 * 1024) {
      return { success: true, message: `The screenshot is too large for vision (${String(Math.round(byteLen / 1024))} KB > 120 KB cap), so here is the page text instead:\n${cap(pageText || '(no readable text)')}` };
    }
    // Browser vision chain (2026-12-02): 3.8-flash first, Flash-Lite
    // second, OpenRouter free Gemma 4 last — NO Hydrogen (saved for
    // planning/coding). See browserVisionChain in vision.ts.
    // Item 3: a Gemini refusal is TEXT, not an error — a refused
    // answer must never be returned as if it were an answer. Retry
    // once on the Gemma-only chain, then fall back to page text.
    const visionChain = browserVisionChain();
    const visionSystem = 'You are a vision assistant. Answer the question using ONLY what is visible in the screenshot. If it cannot be answered from the image, say so — never invent an answer.';
    const first = await chatOnce({
      // B03-H3: server-internal sub-call (turn identity still wins).
      internal: true,
      system: visionSystem,
      user: question,
      imageBase64: shot.jpegBase64,
      imageMime: 'image/jpeg',
      chain: visionChain,
      maxTokens: 2000,
      // C03-M2: absent pairing = absent owner, never bare 'legacy'.
      ownerKey: execCtx?.pairingId ?? undefined,
      googleSub: execCtx?.googleSub ?? undefined,
    });
    let answer = (first.text || '').trim();
    if (isVisionRefusal(answer)) {
      const retry = await chatOnce({
        // B03-H3: server-internal sub-call (turn identity still wins).
        internal: true,
        system: visionSystem,
        user: question,
        imageBase64: shot.jpegBase64,
        imageMime: 'image/jpeg',
        chain: gemmaVisionChain(),
        maxTokens: 2000,
        // C03-M2: absent pairing = absent owner, never bare 'legacy'.
        ownerKey: execCtx?.pairingId ?? undefined,
        googleSub: execCtx?.googleSub ?? undefined,
      });
      answer = (retry.text || '').trim();
    }
    if (!answer || isVisionRefusal(answer)) {
      return { success: true, message: `Vision would not describe this page, so here is the page text instead:\n${cap(pageText || '(no readable text)')}` };
    }
    return { success: true, message: answer };
  } catch (err: unknown) {
    // RAM S12: oversize screenshot (413 body cap) keeps the existing
    // too-large outcome instead of reading as a generic vision failure.
    if (isWorkerBodyTooLargeError(err)) {
      return { success: true, message: `The screenshot is too large for vision (> 120 KB cap), so here is the page text instead:\n${cap(pageText || '(no readable text)')}` };
    }
    return { success: true, message: `Vision failed (${errMsg(err)}). Page text instead:\n${cap(pageText || '(no readable text)')}` };
  }
}

async function execBrowseResume(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const jobId = toolString(args.jobId, '');
  // R3 L-3: an empty jobId used to skip the ownership check below
  // (`if (jobId)`), harvest cookies, and call resumeBrowseJob(''),
  // which posted to /api/job//resume on the primary. Schema-required
  // is not enforced server-side, so refuse here — before any harvest
  // or worker call — with a plain message naming what is missing.
  if (!jobId) {
    return { error: 'browse_resume needs a jobId from a paused browse_job.' };
  }
  // Phase 4: resume is no longer a dead end — harvest the solved live
  // session's cookies and hand them to the job, so it resumes signed in
  // instead of hitting the same challenge again. The session is the
  // `sessionId` argument when given, else the turn's active live tab.
  // With no live tab at all, resume with no cookies (the old behaviour)
  // and say so — the job may hit the challenge again.
  const sessionId = toolString(args.sessionId, '') || execCtx?.liveSessionId || '';
  // R3 S03 M2: the harvest used to run on ANY model-supplied session id
  // with no ownership check — the one agent path bypassing S18-H8. A
  // foreign session's signed-in identity must never be applied to the
  // caller's job. The turn's own tab (execCtx.liveSessionId) passes.
  const callerKey = ownerKeyForPairing(execCtx?.pairingId ?? null);
  // R2 M-2: the job-ownership check used to look the id up in the
  // agent background-job registry (jobs.ts `getJob`) — browser-worker
  // jobs are never recorded there, so the check could never fire and
  // any pairing could resume any worker job id. The check now runs
  // against the pairing-stamped browse-job registry (browseJobRegistry):
  // a job created by another pairing is refused, and an id this
  // server never created (or whose record expired after 24 h) is
  // refused too — fail closed. A legacy (unstamped) job belongs to
  // the owner — an owner pairing may resume it.
  let resumeWorkerUrl: string | undefined;
  if (jobId) {
    const record = await getBrowseJob(jobId);
    if (!record) {
      return { error: `Unknown browse job ${jobId} — it was not created by this server (or its record expired). Create it again with browse_job.` };
    }
    resumeWorkerUrl = record.workerUrl;
    const jobOwner = record.pairingId ?? null;
    const jobAllowed = jobOwner === (execCtx?.pairingId ?? null)
      || (jobOwner === null && isOwnerKey(callerKey));
    if (!jobAllowed) {
      return { error: `Browse job ${jobId} belongs to another browser.` };
    }
  }
  let cookies: Array<{ name: string; value: string; domain?: string }> = [];
  let harvestedFrom = '';
  if (sessionId) {
    // R3 S03-M2: harvest only from a session this pairing owns — a
    // model-supplied session id must never hand a foreign pairing's
    // signed-in cookies to this job. The default (the turn's own live
    // tab) passes the check, as does any tab the turn opened.
    if (!canAccessLiveSession(sessionId, callerKey)) {
      return { error: 'This live browser session belongs to another browser.' };
    }
    try {
      cookies = await getLiveSessionCookies(sessionId);
      harvestedFrom = sessionId;
    } catch (err: unknown) {
      // A dead session must not block the resume itself — the job gets
      // no cookies, and the message says the harvest failed.
      return { error: `Could not read the solved tab's cookies (${errMsg(err)}), so the job was NOT resumed — open the page in a live tab, solve the challenge there, then resume again.` };
    }
  }
  try {
    // R2 L-2: resume on the worker the job actually runs on — the
    // registry record carries it from creation (a secondary-created
    // job used to be resumed on the primary, where its id does not
    // exist). The ownership check above guarantees the record exists.
    await resumeBrowseJob(jobId, cookies, resumeWorkerUrl);
    const carried = cookies.length > 0
      ? ` Resumed with ${String(cookies.length)} harvested cookie(s) from the solved tab, so it should continue signed in.`
      : (harvestedFrom
        ? ' The solved tab had no cookies to carry over, so the job resumes without them.'
        : ' No live tab was open to harvest cookies from, so the job resumes without them and may hit the challenge again.');
    return { success: true, message: `Resume requested for job ${jobId}.${carried} Poll its status with browse_job if needed.` };
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

// ---------------------------------------------------------------------------
// Live browser tools — up to 4 live tabs per turn (execCtx.liveSessions),
// one per worker context (the pool cap). The same sessions are what the
// user's Browser tab watches; the frontend learns session ids from the
// tool results (liveSessionId) via the orchestrator's `live_browser` SSE
// event. The agent drives ONE tab at a time — it acts on a tab, then the
// next (round-robin), never literally two at once.
// ---------------------------------------------------------------------------
/** The worker pool holds 4 browser contexts — a 5th live tab has none. */
export const MAX_LIVE_TABS = 4;

type LiveTab = { id: string; url?: string; createdOnSecondary?: boolean };
type LiveExecCtx = { sessionId?: string; pairingId?: string | null; googleSub?: string | null; webToolBudget?: WebToolBudget; liveSessionId?: string; liveSessionUrl?: string; liveSessions?: LiveTab[]; isCancelled?: () => boolean };

/** The turn's tab list, kept in sync with the legacy single-session fields
 * (liveSessionId/liveSessionUrl = the ACTIVE tab, for back-compat). */
function liveTabList(execCtx?: LiveExecCtx): LiveTab[] {
  if (!execCtx) return [];
  if (!Array.isArray(execCtx.liveSessions)) execCtx.liveSessions = [];
  if (execCtx.liveSessionId && !execCtx.liveSessions.some((t) => t.id === execCtx.liveSessionId)) {
    execCtx.liveSessions.push({ id: execCtx.liveSessionId, url: execCtx.liveSessionUrl });
  }
  return execCtx.liveSessions;
}

function setActiveLiveTab(execCtx: LiveExecCtx | undefined, tab: LiveTab): void {
  if (!execCtx) return;
  execCtx.liveSessionId = tab.id;
  execCtx.liveSessionUrl = tab.url;
}

function liveTabNumber(execCtx: LiveExecCtx | undefined, tab: LiveTab): number {
  return Math.max(1, liveTabList(execCtx).indexOf(tab) + 1);
}

/** Resolve a `tab` argument: 1-based tab number, or a session id. No arg
 * means the active tab. Returns the tab or a clear error naming the open tabs. */
function resolveLiveTab(execCtx: LiveExecCtx | undefined, tabArg: unknown): { tab?: LiveTab; error?: string } {
  const tabs = liveTabList(execCtx);
  if (tabs.length === 0) return { error: 'No live browser session yet — call browser_goto with a url first.' };
  if (tabArg === undefined || tabArg === null || tabArg === '') {
    return { tab: tabs.find((t) => t.id === execCtx?.liveSessionId) || tabs[0] };
  }
  const n = Number(tabArg);
  if (Number.isInteger(n)) {
    if (n >= 1 && n <= tabs.length) return { tab: tabs[n - 1] };
    return { error: `There is no live browser tab ${String(n)} — ${String(tabs.length)} tab(s) open (${tabs.map((t, i) => `${String(i + 1)}: ${t.url || t.id}`).join(', ')}). Use browser_list_tabs to see them.` };
  }
  const byId = tabs.find((t) => t.id === toolString(tabArg));
  if (byId) return { tab: byId };
  return { error: `No live browser tab "${toolString(tabArg)}" — ${String(tabs.length)} tab(s) open. Use browser_list_tabs to see them.` };
}

/** Refusing a 5th tab: the pool is full, so the only way forward is for
 * the user to close a tab in the Browser tab first. */
const POOL_FULL_ERROR = 'The live browser already has 4 tabs open — close a tab in the Browser tab first, then try again.';

/** R3 S03-L2 — a worker 409 while the user drives is a typed pause,
 * not a generic failure: the model must stop and wait for the user to
 * give the browser back, not retry the action. Returns the message to
 * report, or null when the error is not a pause. */
function livePausedError(err: unknown): string | null {
  return isWorkerPausedError(err)
    ? 'Paused while you drive — the user has taken over the live browser. Stop and wait for the user to give the browser back; do not retry the action.'
    : null;
}

/** Login persistence for agent-opened tabs: the turn identity's profile
 * scope (owner pool / signed-in uid / pairing — same rule as the HTTP
 * routes), merging a signed-out pairing profile into the uid profile
 * only when the pairing's stored identity is that same uid. */
const mergedExecProfileScopes = new Set<string>();
async function browserProfileScopeForExecCtx(execCtx?: LiveExecCtx): Promise<string | null> {
  // No pairing = no proven identity for a saved-login restore. A null
  // pairing must NOT fall through ownerKeyForPairing to the 'legacy'
  // owner slot: an anonymous/agent turn would receive the owner's
  // saved logins. Owner scope requires an explicit owner pairing
  // (strict registry check) or a verified admin identity stored for
  // this pairing; anything else is uid/pairing scope, and no pairing
  // at all means no restore.
  if (!execCtx?.pairingId) return null;
  const pairingId = execCtx.pairingId;
  if (isOwnerPairing(pairingId)) return 'owner';
  const ownerKey = ownerKeyForPairing(pairingId);
  const uid = execCtx.googleSub ?? null;
  let identity: Awaited<ReturnType<typeof getGoogleIdentity>> = null;
  try { identity = await getGoogleIdentity(pairingId); } catch { identity = null; }
  // The pairing's stored identity is the same proof the HTTP routes
  // use; a threaded googleSub that disagrees with it wins for scope
  // (and forfeits admin), never the other way round.
  const effectiveUid = uid ?? identity?.uid ?? null;
  const isAdmin = identity?.role === 'admin' && identity.uid === effectiveUid;
  const scope = browserProfileScopeId({ uid: effectiveUid, isAdmin, ownerKey, isOwnerKey: false });
  const pairingScope = `pairing:${ownerKey}`;
  if (identity?.uid && identity.uid === effectiveUid && scope !== pairingScope && scope !== 'owner') {
    const mergeKey = `${pairingScope}->${scope}`;
    if (!mergedExecProfileScopes.has(mergeKey)) {
      if (mergedExecProfileScopes.size > 1000) mergedExecProfileScopes.clear();
      mergedExecProfileScopes.add(mergeKey);
      await mergeBrowserProfiles(pairingScope, scope).catch(() => {
        mergedExecProfileScopes.delete(mergeKey);
      });
    }
  }
  return scope;
}

/** Inject this identity's saved cookies for `url`'s host into a tab it
 * owns. Best-effort: browsing must not block on a profile problem.
 * Returns how many cookies the worker applied (never values). */
async function restoreSavedLogins(execCtx: LiveExecCtx | undefined, sessionId: string, url: string): Promise<number> {
  try {
    const scope = await browserProfileScopeForExecCtx(execCtx);
    if (!scope) return 0;
    const cookies = await getCookiesForRestore(scope, url);
    if (cookies.length === 0) return 0;
    const result = await setLiveSessionCookies(sessionId, cookies);
    return result.applied;
  } catch {
    return 0;
  }
}

async function execBrowserGoto(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  // R2-P2-S08-L3: a bare hostname gains https:// like a real address
  // bar; anything already carrying a scheme is untouched and still
  // faces the allowlist below.
  const url = normalizeBrowserUrl(toolString(args.url, ''));
  if (!url) return { error: 'browser_goto needs a url.' };
  // R2-P1-S08-H1: scheme allowlist before any worker call — a
  // file:// (or javascript:/data:) URL never reaches the browser.
  const urlError = validateLiveUrl(url);
  if (urlError) return { error: urlError };
  const newTab = Boolean(args.new_tab);
  try {
    const tabs = liveTabList(execCtx);
    const active = tabs.find((t) => t.id === execCtx?.liveSessionId);
    if (active && !newTab) {
      // Restore this identity's saved logins for the new host before
      // navigating, then navigate the active tab in place.
      await restoreSavedLogins(execCtx, active.id, url);
      const result = await liveAction(active.id, 'goto', { url });
      active.url = url;
      if (execCtx) execCtx.liveSessionUrl = url;
      const n = tabs.indexOf(active) + 1;
      // Phase 5: a navigation can open a popup or leave a permission
      // request waiting — surface both instead of losing them.
      const notes = await surfaceLiveResult(result, execCtx, active.id);
      const suffix = notes.length > 0 ? ` ${notes.join(' ')}` : '';
      return { success: true, message: `Navigated live browser tab ${String(n)} to ${url}.${suffix}`, liveSessionId: active.id, liveSessionUrl: url, liveTab: n, liveTabCount: tabs.length };
    }
    // A new tab (first tab, or new_tab=true): the worker pool holds 4.
    if (tabs.length >= MAX_LIVE_TABS) return { error: POOL_FULL_ERROR };
    // S18-H8: the live session is owned by the pairing whose turn
    // opened it — the HTTP routes + WS proxy only let that pairing
    // drive it, and the per-pairing tab cap is enforced in the worker.
    let isAdmin = false;
    if (execCtx?.pairingId) {
      try { isAdmin = (await getGoogleIdentity(execCtx.pairingId))?.role === 'admin'; } catch { /* not admin */ }
    }
    const session = await startLiveSession(url, ownerKeyForPairing(execCtx?.pairingId ?? null), { isAdmin });
    // Login persistence: inject saved cookies, then reload so the page
    // renders signed in (best-effort; the tab is usable either way).
    const restoredLogins = await restoreSavedLogins(execCtx, session.id, url);
    if (restoredLogins > 0) await liveAction(session.id, 'goto', { url }).catch(() => undefined);
    const tab: LiveTab = { id: session.id, url };
    tabs.push(tab);
    setActiveLiveTab(execCtx, tab);
    return { success: true, message: `Opened ${url} in the live browser (tab ${String(tabs.length)} of ${String(tabs.length)}, session ${session.id})${restoredLogins > 0 ? ' with saved sign-in cookies restored' : ''}. The user can watch it in the Browser tab — narrate what you do there.`, liveSessionId: session.id, liveSessionUrl: url, liveTab: tabs.length, liveTabCount: tabs.length, ...(session.createdOnSecondary ? { createdOnSecondary: true } : {}) };
  } catch (err: unknown) {
    if (isPoolFullError(err)) return { error: POOL_FULL_ERROR };
    return { error: livePausedError(err) ?? errMsg(err) };
  }
}

/** Browser-accuracy Item 2 — verify-after-click: the before/after
 * state of a click, from artefacts the site side already has (tab URL
 * + live history URL + live page text). `urlKnown` is false when the
 * history read failed, `textRead` false when the page-text read
 * failed — when neither read worked the outcome is inconclusive and
 * the click is reported unverified, never failed. */
interface ClickPageState {
  url: string;
  text: string;
  urlKnown: boolean;
  textRead: boolean;
}

interface ClickExpectation {
  expectUrl?: string;
  expectText?: string;
}

interface ClickOutcome {
  urlChanged: boolean;
  textChanged: boolean;
  changed: boolean;
  expectedMet: boolean;
  conclusive: boolean;
  summary: string;
}

/** Pure comparator for a click's before/after state — unit-testable.
 * With an expectation, `expectedMet` is the verdict (expected URL
 * landed on / expected text now present); without one, any URL or
 * text change counts as an effect. Exported for tests. */
export function compareClickOutcome(before: ClickPageState, after: ClickPageState, expected: ClickExpectation = {}): ClickOutcome {
  // BRW-L4: a tab that started blank (before.url === '') has no known
  // starting URL — a real navigation to a known URL IS a change, not
  // "URL unchanged".
  const beforeUrlKnown = before.urlKnown && Boolean(before.url);
  const urlChanged = after.urlKnown && Boolean(after.url) && (!beforeUrlKnown || before.url !== after.url);
  const textChanged = before.textRead && after.textRead && before.text !== after.text;
  const changed = urlChanged || textChanged;
  const conclusive = after.urlKnown || after.textRead;
  let expectedMet = changed;
  if (expected.expectUrl) {
    expectedMet = after.urlKnown ? after.url.includes(expected.expectUrl) : false;
    if (expected.expectText) expectedMet = expectedMet && after.textRead && after.text.toLowerCase().includes(expected.expectText.toLowerCase());
  } else if (expected.expectText) {
    expectedMet = after.textRead && after.text.toLowerCase().includes(expected.expectText.toLowerCase());
  }
  const bits: string[] = [];
  bits.push(urlChanged ? `URL changed (${before.url} → ${after.url})` : `URL unchanged (${after.urlKnown ? after.url : 'unknown'})`);
  bits.push(textChanged ? 'page text changed' : 'page text unchanged');
  if (expected.expectUrl) bits.push(`expected URL "${expected.expectUrl}" ${expectedMet ? 'reached' : 'NOT reached'}`);
  if (expected.expectText) bits.push(`expected text "${expected.expectText}" ${expectedMet ? 'present' : 'NOT present'}`);
  return { urlChanged, textChanged, changed, expectedMet, conclusive, summary: bits.join('; ') };
}

/** Capture the click's before/after state. Each read is fail-soft —
 * a dead tab or a worker hiccup leaves that half unknown instead of
 * failing the click itself. */
async function captureClickState(sessionId: string, fallbackUrl: string): Promise<ClickPageState> {
  let url = fallbackUrl;
  let urlKnown = false;
  let text = '';
  let textRead = false;
  try {
    const history = await getLiveHistory(sessionId);
    if (history.url) {
      url = history.url;
      urlKnown = true;
    }
  } catch { /* history unavailable — URL stays unknown */ }
  try {
    const page = await livePageText(sessionId);
    text = page.text;
    textRead = true;
  } catch { /* page text unavailable */ }
  return { url, text, urlKnown, textRead };
}

/** BRW-M2: settle wait before a verify-after-click after-state capture.
 * Polls the tab's URL/text for up to ~2 s and returns the first state
 * that differs from `before` — an SPA route that is still rendering
 * must not be captured as "no visible effect" (which used to trigger
 * the blind Tab+Enter retry, BRW-H3). Returns the last captured state
 * when nothing changed within the window. */
async function waitForClickSettle(sessionId: string, before: ClickPageState, fallbackUrl: string, timeoutMs = 2000): Promise<ClickPageState> {
  const deadline = Date.now() + timeoutMs;
  let last = await captureClickState(sessionId, fallbackUrl);
  while (Date.now() < deadline) {
    if (last.url !== before.url || last.text !== before.text) return last;
    await new Promise((resolve) => { setTimeout(resolve, 250); });
    last = await captureClickState(sessionId, fallbackUrl);
  }
  return last;
}

async function execBrowserClick(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const { tab, error } = resolveLiveTab(execCtx, args.tab);
  if (!tab) return { error };
  const id = tab.id;
  const ref = toolString(args.ref, '').trim();
  const selector = toolString(args.selector, '').trim();
  const button = toolString(args.button, 'left');
  const expectUrl = toolString(args.expect_url, '').trim();
  const expectText = toolString(args.expect_text, '').trim();
  const x = Number(args.x);
  const y = Number(args.y);
  const hasCoords = Number.isFinite(x) && Number.isFinite(y);
  if (ref && !isLiveRef(ref)) return { error: 'browser_click ref must be an element id like e12 (from the latest [LIVE ELEMENTS] snapshot).' };
  if (!ref && !selector && !hasCoords) return { error: 'browser_click needs x + y viewport coordinates (or a selector, or a ref).' };
  const label = ref ? `ref=${ref}` : selector ? selector : `(${String(x)}, ${String(y)})`;
  const tabNo = liveTabNumber(execCtx, tab);
  try {
    const before = await captureClickState(id, tab.url || execCtx?.liveSessionUrl || '');
    let result: unknown;
    let methodNote = '';
    if (ref) {
      // Item 1: ref click via /action. If the worker rejects it, the
      // ref may be stale (page changed since the snapshot) — re-snapshot
      // once: ref still there means transient, retry it; ref gone means
      // stale, fall back to coordinates when given. A worker with no
      // /snapshot route at all cannot support refs — say so plainly.
      try {
        result = await liveAction(id, 'click', { ref, button });
      } catch (firstErr: unknown) {
        if (isWorkerPausedError(firstErr)) throw firstErr;
        let snap: Awaited<ReturnType<typeof getLiveSnapshot>> | null = null;
        let snapshotFailed = false;
        try {
          snap = await getLiveSnapshot(id);
        } catch {
          snapshotFailed = true;
        }
        if (snapshotFailed) {
          // BRW-M1: a snapshot failure must not discard the coordinates
          // fallback the code promises — fall back to x/y when given.
          if (hasCoords) {
            result = await liveInput(id, { type: 'click', x, y, button });
            methodNote = ` (snapshot unavailable — fell back to coordinates)`;
          } else {
            return { error: `Ref click failed (${errMsg(firstErr)}) and the worker has no snapshot to re-check against — use x/y coordinates or a selector instead of ref.` };
          }
        } else if (snap && snapshotHasRef(snap, ref)) {
          result = await liveAction(id, 'click', { ref, button });
        } else if (hasCoords) {
          result = await liveInput(id, { type: 'click', x, y, button });
          methodNote = ` (ref ${ref} was stale — fell back to coordinates)`;
        } else {
          throw firstErr;
        }
      }
    } else if (selector) {
      // Selector clicks must go through the worker's /action endpoint
      // (page.click(selector)); liveInput drops the selector and would
      // click (0,0) instead.
      result = await liveAction(id, 'click', { selector, button });
    } else {
      result = await liveInput(id, { type: 'click', x, y, button });
    }
    // Item 2 — verify-after-click, inside this one tool call (no extra
    // drive step against the 40-action budget; the after-state
    // description reuses the orchestrator's existing live-view slot).
    // BRW-M2: settle first — capture only after the SPA route has had
    // ~2 s to render, so a good click is not misread as "no effect".
    const after = await waitForClickSettle(id, before, tab.url || execCtx?.liveSessionUrl || '');
    if (after.urlKnown && after.url) {
      tab.url = after.url;
      if (execCtx?.liveSessionId === id) execCtx.liveSessionUrl = after.url;
    }
    const expectation: ClickExpectation = {
      ...(expectUrl ? { expectUrl } : {}),
      ...(expectText ? { expectText } : {}),
    };
    const outcome = compareClickOutcome(before, after, expectation);
    const verifyNotes: string[] = [];
    if (outcome.conclusive) {
      if (outcome.expectedMet) {
        verifyNotes.push(outcome.changed
          ? `Clicked ${label} — page now shows the result (${outcome.summary}).`
          : `Clicked ${label} — no page change was expected and none happened.`);
      } else if (expectUrl || expectText) {
        // Strict mismatch (an expectation was given and unmet): retry
        // ONCE with the SAME click, re-resolved — never Tab+Enter
        // (BRW-H3: Tab focuses the first focusable element, which can
        // submit/delete/toggle the wrong thing), and never a direct
        // navigation to expectUrl (that would report success while
        // skipping the click's side effect, e.g. "add to cart" never
        // happening). A ref click re-snapshots first: ref still there
        // means transient, retry it; ref gone means stale, fall back
        // to the coordinates given.
        let retryNote = '';
        try {
          if (ref) {
            const snap = await getLiveSnapshot(id).catch(() => null);
            if (snap && snapshotHasRef(snap, ref)) {
              result = await liveAction(id, 'click', { ref, button });
              retryNote = `retried the same ref click (${ref})`;
            } else if (snap && hasCoords) {
              result = await liveInput(id, { type: 'click', x, y, button });
              retryNote = `retried with coordinates (ref ${ref} was stale)`;
            } else if (snap) {
              throw new Error(`ref ${ref} is no longer on the page and no coordinates were given to fall back to`);
            } else {
              result = await liveAction(id, 'click', { ref, button });
              retryNote = `retried the same ref click (${ref})`;
            }
          } else if (selector) {
            result = await liveAction(id, 'click', { selector, button });
            retryNote = 'retried the same selector click';
          } else {
            result = await liveInput(id, { type: 'click', x, y, button });
            retryNote = 'retried the same coordinates click';
          }
          const afterRetry = await waitForClickSettle(id, before, tab.url || execCtx?.liveSessionUrl || '');
          if (afterRetry.urlKnown && afterRetry.url) {
            tab.url = afterRetry.url;
            if (execCtx?.liveSessionId === id) execCtx.liveSessionUrl = afterRetry.url;
          }
          const retryOutcome = compareClickOutcome(before, afterRetry, expectation);
          if (retryOutcome.expectedMet) {
            verifyNotes.push(`Clicked ${label} had no visible effect at first (${outcome.summary}) — ${retryNote} and it worked (${retryOutcome.summary}).`);
          } else {
            return { error: `Clicked ${label} but the expected result did not happen (${outcome.summary}) — ${retryNote}, still no result (${retryOutcome.summary}). Before URL: ${before.url || '(unknown)'}; after URL: ${afterRetry.url || '(unknown)'}.`, liveSessionId: id };
          }
        } catch (retryErr: unknown) {
          return { error: `Clicked ${label} but the expected result did not happen (${outcome.summary}) — retry failed (${errMsg(retryErr)}). Before URL: ${before.url || '(unknown)'}; after URL: ${after.url || '(unknown)'}.`, liveSessionId: id };
        }
      } else {
        verifyNotes.push(`Clicked ${label} — click had no visible effect (${outcome.summary}).`);
      }
    }
    const notes = await surfaceLiveResult(result, execCtx, id, verifyNotes);
    const suffix = notes.length > 0 ? ` ${notes.join(' ')}` : '';
    return { success: true, message: `Clicked ${label} in live browser tab ${String(tabNo)}.${methodNote}${suffix}`, liveSessionId: id };
  } catch (err: unknown) {
    return { error: livePausedError(err) ?? errMsg(err) };
  }
}

async function execBrowserType(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const { tab, error } = resolveLiveTab(execCtx, args.tab);
  if (!tab) return { error };
  const id = tab.id;
  const text = toolString(args.text);
  if (!text) return { error: 'browser_type needs text.' };
  const ref = toolString(args.ref, '').trim();
  if (ref && !isLiveRef(ref)) return { error: 'browser_type ref must be an element id like e12 (from the latest [LIVE ELEMENTS] snapshot).' };
  try {
    if (ref) {
      // Item 1: ref typing via /action (page.fill(ref)); falls back to
      // the selector / focused-field paths below when no ref is given.
      // BRW-M3: mirror the click path's stale-ref recovery — on failure
      // re-snapshot once: ref still there means transient, retry it;
      // ref gone means stale, fall back to the selector when given,
      // else to typing into the focused field.
      let result: unknown;
      let methodNote = '';
      try {
        result = await liveAction(id, 'type', { ref, text });
      } catch (firstErr: unknown) {
        if (isWorkerPausedError(firstErr)) throw firstErr;
        let snap;
        try {
          snap = await getLiveSnapshot(id);
        } catch {
          throw firstErr;
        }
        if (snapshotHasRef(snap, ref)) {
          result = await liveAction(id, 'type', { ref, text });
        } else if (args.selector) {
          result = await liveAction(id, 'type', { selector: toolString(args.selector), text });
          methodNote = ` (ref ${ref} was stale — fell back to selector)`;
        } else {
          result = await liveInput(id, { type: 'type', text });
          methodNote = ` (ref ${ref} was stale — typed into the focused field)`;
        }
      }
      const notes = await surfaceLiveResult(result, execCtx, id);
      const suffix = notes.length > 0 ? ` ${notes.join(' ')}` : '';
      return { success: true, message: `Typed ${String(text.length)} chars into ref=${ref} in live browser tab ${String(liveTabNumber(execCtx, tab))}.${methodNote}${suffix}`, liveSessionId: id };
    }
    if (args.selector) {
      // Selector typing must go through /action (page.fill(selector));
      // liveInput drops the selector and would type into whatever is
      // focused (or nothing).
      const result = await liveAction(id, 'type', { selector: toolString(args.selector), text });
      const notes = await surfaceLiveResult(result, execCtx, id);
      const suffix = notes.length > 0 ? ` ${notes.join(' ')}` : '';
      return { success: true, message: `Typed ${String(text.length)} chars in live browser tab ${String(liveTabNumber(execCtx, tab))}.${suffix}`, liveSessionId: id };
    }
    const result = await liveInput(id, { type: 'type', text });
    const notes = await surfaceLiveResult(result, execCtx, id);
    const suffix = notes.length > 0 ? ` ${notes.join(' ')}` : '';
    return { success: true, message: `Typed ${String(text.length)} chars in live browser tab ${String(liveTabNumber(execCtx, tab))}.${suffix}`, liveSessionId: id };
  } catch (err: unknown) {
    return { error: livePausedError(err) ?? errMsg(err) };
  }
}

async function execBrowserPressKey(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const { tab, error } = resolveLiveTab(execCtx, args.tab);
  if (!tab) return { error };
  const id = tab.id;
  const key = toolString(args.key, '').trim();
  if (!key) return { error: 'browser_press_key needs a key (e.g. "Enter").' };
  try {
    const result = await liveInput(id, { type: 'key', key });
    const notes = await surfaceLiveResult(result, execCtx, id);
    const suffix = notes.length > 0 ? ` ${notes.join(' ')}` : '';
    return { success: true, message: `Pressed ${key} in live browser tab ${String(liveTabNumber(execCtx, tab))}.${suffix}`, liveSessionId: id };
  } catch (err: unknown) {
    return { error: livePausedError(err) ?? errMsg(err) };
  }
}

async function execBrowserScreenshot(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const { tab, error } = resolveLiveTab(execCtx, args.tab);
  if (!tab) return { error };
  const id = tab.id;
  try {
    const frame = await getLiveFrame(id);
    const size = frame.width && frame.height ? ` (${String(frame.width)}x${String(frame.height)})` : '';
    return { success: true, message: `Captured the current frame of live browser tab ${String(liveTabNumber(execCtx, tab))}${size} — it is visible in the Browser tab.`, liveSessionId: id };
  } catch (err: unknown) {
    return { error: livePausedError(err) ?? errMsg(err) };
  }
}

function execBrowserListTabs(_args: ToolArgs, execCtx?: LiveExecCtx): ToolResult {
  const tabs = liveTabList(execCtx);
  if (tabs.length === 0) return { success: true, message: 'No live browser tabs open yet — call browser_goto with a url to open the first tab (up to 4 tabs at once).' };
  const lines = tabs.map((t, i) => `${String(i + 1)}. ${t.url || '(blank page)'}${t.id === execCtx?.liveSessionId ? ' [active]' : ''} (session ${t.id})`);
  return { success: true, message: `Live browser tabs (${String(tabs.length)}/4):\n${lines.join('\n')}\nYou drive one tab at a time — pass tab: <number> to any browser_* tool, or browser_goto with new_tab: true to open another.` };
}

/** One field out of a liveAction result (an untyped record). */
function liveResultField(result: unknown, name: string): unknown {
  if (typeof result === 'object' && result !== null && name in result) {
    return (result as Record<string, unknown>)[name];
  }
  return undefined;
}

/** Phase 5 — surface what a live action/input caused, as note lines to
 * append to the tool message:
 * - Popups the call opened: adopted as new tabs (the agent drives them
 *   with `tab: N`, like any tab it opened itself). A popup the tab cap
 *   refuses stays listed on its opener — the note says to close a tab
 *   first instead of silently losing it.
 * - Permission requests still waiting on the page: the note names what
 *   the page wants and tells the model the USER answers it in the
 *   Browser tab — the agent never decides Allow/Deny itself.
 * The opener tab id is the tab the call ran on (its popups belong to
 * it for the S18-H8 owner check inside adoptLiveSession). */
async function surfaceLiveResult(
  result: unknown,
  execCtx: LiveExecCtx | undefined,
  openerId: string,
  extraNotes: string[] = [],
): Promise<string[]> {
  const notes: string[] = [];
  const opened = liveResultField(result, 'popupsOpened');
  if (Array.isArray(opened)) {
    for (const p of opened) {
      if (!isRecord(p)) continue;
      const popupId = typeof p.sessionId === 'string' ? p.sessionId : '';
      const popupUrl = typeof p.url === 'string' ? p.url : '';
      if (!popupId) continue;
      const tabs = liveTabList(execCtx);
      if (tabs.length >= MAX_LIVE_TABS) {
        notes.push(`A popup opened (${popupUrl || popupId}) but all ${String(MAX_LIVE_TABS)} live tabs are open — close a tab in the Browser tab first, then switch to it.`);
        continue;
      }
      try {
        const adopted = await adoptLiveSession(popupId, openerId, ownerKeyForPairing(execCtx?.pairingId ?? null));
        // R3 L-2: carry the opener's secondary flag onto the adopted
        // tab, like the panel path — the agent has no banner to show,
        // but the turn's tab list (and the live_browser event built
        // from it) must not silently drop it.
        tabs.push({ id: adopted.id, url: adopted.url, ...(adopted.createdOnSecondary ? { createdOnSecondary: true as const } : {}) });
        const n = tabs.length;
        notes.push(`A popup opened as live browser tab ${String(n)} (${adopted.url || popupUrl || popupId}) — pass tab: ${String(n)} to any browser_* tool to switch to it.`);
      } catch (err: unknown) {
        notes.push(`A popup opened (${popupUrl || popupId}) but it could not be adopted as a tab (${errMsg(err)}).`);
      }
    }
  }
  const waiting = liveResultField(result, 'pendingPermissions');
  if (Array.isArray(waiting) && waiting.length > 0) {
    const kinds = waiting
      .filter((w): w is Record<string, unknown> => isRecord(w))
      .map((w) => {
        const type = typeof w.type === 'string' ? w.type : '';
        const origin = typeof w.origin === 'string' && w.origin ? ` on ${w.origin}` : '';
        return `${livePermissionLabel(type)} permission${origin}`;
      })
      .filter((k) => k.length > 0);
    if (kinds.length > 0) {
      notes.push(`The page is asking for ${kinds.join(', ')} — it is waiting for the user to Allow or Deny it in the Browser tab. Do NOT decide it yourself; tell the user plainly and keep working on anything that does not need it.`);
    }
  }
  // Browser-accuracy Item 2 — caller-supplied outcome notes (e.g. the
  // verify-after-click verdict) ride the same surfacing path as the
  // popup/permission notes, so the model sees them in one place.
  for (const note of extraNotes) {
    if (note) notes.push(note);
  }
  return notes;
}

/** Shared back/forward/reload executor: run the worker action, sync the
 * tab's URL from the result, and say plainly where the tab landed.
 * A no-op (already at the first/latest page) is a success with a clear
 * message, not an error. */
async function execBrowserNavigate(
  args: ToolArgs,
  execCtx: LiveExecCtx | undefined,
  action: 'back' | 'forward' | 'reload',
): Promise<ToolResult> {
  const { tab, error } = resolveLiveTab(execCtx, args.tab);
  if (!tab) return { error };
  const id = tab.id;
  try {
    const result = await liveAction(id, action, {});
    const url = liveResultField(result, 'url');
    const navigated = liveResultField(result, 'navigated') === true;
    if (typeof url === 'string' && url) {
      tab.url = url;
      if (execCtx?.liveSessionId === id) execCtx.liveSessionUrl = url;
    }
    const n = liveTabNumber(execCtx, tab);
    const where = typeof url === 'string' && url ? url : 'the current page';
    const out: ToolResult = { success: true, message: '', liveSessionId: id };
    if (typeof url === 'string' && url) out.liveSessionUrl = url;
    // Phase 5: a reload can open a popup or leave a permission request
    // waiting — surface both instead of losing them.
    const notes = await surfaceLiveResult(result, execCtx, id);
    const suffix = notes.length > 0 ? ` ${notes.join(' ')}` : '';
    if (action === 'back') {
      out.message = navigated
        ? `Went back in live browser tab ${String(n)} to ${where}.${suffix}`
        : `Live browser tab ${String(n)} is already at the first page — nothing to go back to.${suffix}`;
    } else if (action === 'forward') {
      out.message = navigated
        ? `Went forward in live browser tab ${String(n)} to ${where}.${suffix}`
        : `Live browser tab ${String(n)} is already at the latest page — nothing to go forward to.${suffix}`;
    } else {
      out.message = `Reloaded live browser tab ${String(n)} (${where}).${suffix}`;
    }
    return out;
  } catch (err: unknown) {
    return { error: livePausedError(err) ?? errMsg(err) };
  }
}

async function execBrowserBack(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  return execBrowserNavigate(args, execCtx, 'back');
}

async function execBrowserForward(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  return execBrowserNavigate(args, execCtx, 'forward');
}

async function execBrowserReload(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  return execBrowserNavigate(args, execCtx, 'reload');
}

/** Hover without clicking: x/y or a selector, like browser_click but
 * with no click — opens hover menus and tooltips. */
async function execBrowserHover(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const { tab, error } = resolveLiveTab(execCtx, args.tab);
  if (!tab) return { error };
  const id = tab.id;
  try {
    if (args.selector) {
      const result = await liveAction(id, 'hover', { selector: toolString(args.selector) });
      const notes = await surfaceLiveResult(result, execCtx, id);
      const suffix = notes.length > 0 ? ` ${notes.join(' ')}` : '';
      return { success: true, message: `Hovered ${toolString(args.selector)} in live browser tab ${String(liveTabNumber(execCtx, tab))}.${suffix}`, liveSessionId: id };
    }
    const x = Number(args.x);
    const y = Number(args.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { error: 'browser_hover needs x + y viewport coordinates (or a selector).' };
    const result = await liveAction(id, 'hover', { x, y });
    const notes = await surfaceLiveResult(result, execCtx, id);
    const suffix = notes.length > 0 ? ` ${notes.join(' ')}` : '';
    return { success: true, message: `Hovered (${String(x)}, ${String(y)}) in live browser tab ${String(liveTabNumber(execCtx, tab))}.${suffix}`, liveSessionId: id };
  } catch (err: unknown) {
    return { error: livePausedError(err) ?? errMsg(err) };
  }
}

/** Find text on the page: count matches, highlight + scroll to match
 * `index` (wraps). A miss is a plain success with count 0, not an error. */
async function execBrowserFind(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const { tab, error } = resolveLiveTab(execCtx, args.tab);
  if (!tab) return { error };
  const id = tab.id;
  const query = toolString(args.query, '').trim();
  if (!query) return { error: 'browser_find needs a query.' };
  const index = Number.isFinite(Number(args.index)) ? Math.trunc(Number(args.index)) : 0;
  try {
    const found = await liveFindText(id, query, index);
    const n = liveTabNumber(execCtx, tab);
    if (!found.found) {
      return { success: true, message: `No match for "${query}" on live browser tab ${String(n)}.`, liveSessionId: id };
    }
    return { success: true, message: `"${query}" — match ${String(found.index + 1)} of ${String(found.count)} on live browser tab ${String(n)}, highlighted + scrolled into view.`, liveSessionId: id };
  } catch (err: unknown) {
    return { error: livePausedError(err) ?? errMsg(err) };
  }
}

/** Copy path for the image stream: return the page's visible text
 * (capped) in the result so the model can quote or copy from it. */
async function execBrowserCopyText(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const { tab, error } = resolveLiveTab(execCtx, args.tab);
  if (!tab) return { error };
  const id = tab.id;
  try {
    const page = await livePageText(id);
    const n = liveTabNumber(execCtx, tab);
    const shown = page.text.slice(0, 4000);
    const note = page.truncated ? ` (page text continues past ${String(page.length)} chars — this is the first ${String(shown.length)})` : '';
    return { success: true, message: `Visible text of live browser tab ${String(n)}${note}:\n${shown}`, liveSessionId: id };
  } catch (err: unknown) {
    return { error: livePausedError(err) ?? errMsg(err) };
  }
}

/** Reader view for the agent: the page as a clean article (title +
 * body, navigation/ads/forms stripped). A page with no article text
 * is a plain success saying so, not an error. */
async function execBrowserReader(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const { tab, error } = resolveLiveTab(execCtx, args.tab);
  if (!tab) return { error };
  const id = tab.id;
  try {
    const reader = await liveReaderText(id);
    const n = liveTabNumber(execCtx, tab);
    if (!reader.text) {
      return { success: true, message: `Live browser tab ${String(n)} has no article text to read (title: ${reader.title || 'untitled'}).`, liveSessionId: id };
    }
    const shown = reader.text.slice(0, 4000);
    const note = reader.truncated ? ` (article continues past ${String(reader.length)} chars — this is the first ${String(shown.length)})` : '';
    const title = reader.title ? `${reader.title}\n` : '';
    return { success: true, message: `Article on live browser tab ${String(n)}${note}:\n${title}${shown}`, liveSessionId: id };
  } catch (err: unknown) {
    return { error: livePausedError(err) ?? errMsg(err) };
  }
}

/** Translate the live tab's text with the free model (default
 * Bengali). The tool returns the translation so the model can quote
 * it — the page itself is unchanged. */
async function execBrowserTranslate(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const { tab, error } = resolveLiveTab(execCtx, args.tab);
  if (!tab) return { error };
  const id = tab.id;
  const targetLang = normalizeTranslateLang(args.target_lang);
  const targetName = TRANSLATE_TARGET_LANGS[targetLang] || 'Bengali';
  try {
    const translated = await translateLivePage(id, targetLang);
    const n = liveTabNumber(execCtx, tab);
    const shown = translated.translatedText.slice(0, 4000);
    // R2-P1-S11-M4: the tool used to report success: true for a partial
    // translation and never mention the missing passages — the only
    // note covered the 4000-char display cut, not missing content.
    // The counters exist precisely so the caller can warn: failed /
    // empty chunks are missing passages, and `truncated` means only
    // the first MAX_LIVE_PAGE_TEXT_CHARS of the page were translated.
    // Still success: true with the warning — the translated chunks are
    // usable — but never a silent "complete" translation.
    const notes: string[] = [];
    if (translated.translatedText.length > shown.length) {
      notes.push(`translation continues — this is the first ${String(shown.length)} chars`);
    }
    const missing = translated.failedChunks + translated.skippedEmptyChunks;
    if (missing > 0) {
      notes.push(`${String(missing)} of ${String(translated.chunks)} passage${translated.chunks === 1 ? '' : 's'} could not be translated and ${missing === 1 ? 'is' : 'are'} missing from the text below`);
    }
    if (translated.truncated) {
      notes.push(`the page text was capped at ${String(MAX_LIVE_PAGE_TEXT_CHARS)} characters, so only the first part of the page was translated`);
    }
    const note = notes.length > 0 ? ` (${notes.join('; ')})` : '';
    return { success: true, message: `Live browser tab ${String(n)} translated into ${targetName}${note}:\n${shown}`, liveSessionId: id };
  } catch (err: unknown) {
    return { error: livePausedError(err) ?? errMsg(err) };
  }
}

/** Switch the live tab's viewport: preset mobile (360x800) /
 * desktop (1366x768) device mode (viewport + UA + touch), or a
 * custom width/height resize. Honest limit in the message:
 * uaApplied says whether the worker really switched the UA. */
async function execBrowserViewport(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const { tab, error } = resolveLiveTab(execCtx, args.tab);
  if (!tab) return { error };
  const id = tab.id;
  const preset = toolString(args.preset, '').trim().toLowerCase();
  const customWidth = Number(args.width);
  const customHeight = Number(args.height);
  const hasCustomWidth = Number.isFinite(customWidth);
  const hasCustomHeight = Number.isFinite(customHeight);
  // BRW-L3: a half-specified custom size used to fall through to the
  // desktop preset, so the agent thought it set a mobile viewport but
  // got desktop. Require width and height together (mirrors the HTTP
  // /viewport route, which 400s on half-specified sizes).
  if (hasCustomWidth !== hasCustomHeight) {
    return { error: 'browser_viewport needs width and height together — pass both, or use preset "mobile" / "desktop".' };
  }
  let width = DESKTOP_VIEWPORT.width;
  let height = DESKTOP_VIEWPORT.height;
  if (hasCustomWidth && hasCustomHeight) {
    width = Math.trunc(customWidth);
    height = Math.trunc(customHeight);
  } else if (preset === 'mobile') {
    width = MOBILE_VIEWPORT.width;
    height = MOBILE_VIEWPORT.height;
  } else if (preset === 'desktop' || preset === '') {
    width = DESKTOP_VIEWPORT.width;
    height = DESKTOP_VIEWPORT.height;
  } else {
    return { error: `browser_viewport preset must be "mobile" or "desktop", got "${preset}".` };
  }
  try {
    const n = liveTabNumber(execCtx, tab);
    if (hasCustomWidth && hasCustomHeight) {
      const applied = await liveSetViewport(id, width, height);
      return { success: true, message: `Live browser tab ${String(n)} is now ${String(applied.width)}x${String(applied.height)} (custom size — user agent unchanged).`, liveSessionId: id };
    }
    const mode = preset === 'mobile' ? 'mobile' : 'desktop';
    const applied = await liveSetDeviceMode(id, mode);
    const uaNote = applied.uaApplied
      ? `${mode} user agent applied`
      : 'layout width only — the worker did not apply the user agent yet';
    return { success: true, message: `Live browser tab ${String(n)} is now in ${mode} mode, ${String(applied.width)}x${String(applied.height)} (${uaNote}).`, liveSessionId: id };
  } catch (err: unknown) {
    return { error: livePausedError(err) ?? errMsg(err) };
  }
}

async function execGoogle(args: ToolArgs, kind: string): Promise<ToolResult> {
  try {
    switch (kind) {
      case 'gmail_list': return { success: true, message: await googleApis.gmailList(Number(args.maxResults) || 5) };
      case 'gmail_search': return { success: true, message: await googleApis.gmailSearch(toolString(args.query, '')) };
      case 'gmail_send': return { success: true, message: await googleApis.gmailSend(toolString(args.to, ''), toolString(args.subject, ''), toolString(args.body, '')) };
      case 'gmail_draft': return { success: true, message: await googleApis.gmailDraft(toolString(args.to, ''), toolString(args.subject, ''), toolString(args.body, '')) };
      case 'calendar_list': return { success: true, message: await googleApis.calendarList(Number(args.maxResults) || 5) };
      case 'calendar_create': return { success: true, message: await googleApis.calendarCreate(toolString(args.title, ''), toolString(args.start, ''), toolString(args.end, '')) };
      case 'drive_list': return { success: true, message: await googleApis.driveList(toolString(args.query, '')) };
      case 'docs_create': return { success: true, message: await googleApis.docsCreate(toolString(args.title, ''), toolString(args.text, '')) };
      case 'docs_read': return { success: true, message: await googleApis.docsRead(toolString(args.name, '')) };
      default: return { error: `Unknown Google tool ${kind}.` };
    }
  } catch (err: unknown) {
    return { error: errMsg(err) };
  }
}

// Dhaka "now" parts via Intl (server TZ is UTC; reminders are Asia/Dhaka).
function dhakaNow(): { date: Date; y: number; m: number; d: number; hh: number; mm: number; ss: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0);
  return { date: new Date(), y: get('year'), m: get('month'), d: get('day'), hh: get('hour') % 24, mm: get('minute'), ss: get('second') };
}

/** Format an instant as Dhaka wall time (L7: the success message used
 * to print a UTC ISO string labelled "(Asia/Dhaka)"). */
function formatDhakaTime(date: Date): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function parseReminderInput(input: string): { dueAt: Date; message: string } | { error: string } {
  const text = input.trim();
  const inMatch = text.match(/^in\s+(\d+)\s*(minute|minutes|hour|hours)\s*(?:::?\s*(.*))?$/i);
  if (inMatch) {
    const n = Number(inMatch[1]);
    const isHours = /hour/i.test(inMatch[2]);
    // L7: bound the count — `in 0 minutes` fired immediately and a
    // huge count produced an invalid Date (toISOString RangeError).
    const max = isHours ? 8760 : 525600; // one year
    if (!Number.isSafeInteger(n) || n < 1 || n > max) {
      return { error: `Reminder delay must be between 1 and ${String(max)} ${isHours ? 'hours' : 'minutes'}.` };
    }
    const ms = isHours ? n * 3600 * 1000 : n * 60 * 1000;
    const message = ((inMatch[3] || 'Reminder').trim() || 'Reminder').slice(0, 500);
    return { dueAt: new Date(Date.now() + ms), message };
  }
  const atMatch = text.match(/^at\s+(\d{1,2}):(\d{2})\s*(?:::?\s*(.*))?$/i);
  if (atMatch) {
    const hh = Number(atMatch[1]); const mm = Number(atMatch[2]);
    if (hh > 23 || mm > 59) return { error: 'Invalid time — use HH:MM (24h).' };
    const now = dhakaNow();
    // Build the target in Dhaka wall time. L7: include seconds in
    // "now" so `at HH:MM` fires at HH:MM:00, not up to ~60 s late.
    const nowDhakaMs = Date.UTC(now.y, now.m - 1, now.d, now.hh, now.mm, now.ss);
    let targetDhakaMs = Date.UTC(now.y, now.m - 1, now.d, hh, mm, 0);
    if (targetDhakaMs <= nowDhakaMs) targetDhakaMs += 24 * 3600 * 1000;
    const deltaMs = targetDhakaMs - nowDhakaMs;
    const message = ((atMatch[3] || 'Reminder').trim() || 'Reminder').slice(0, 500);
    return { dueAt: new Date(Date.now() + deltaMs), message };
  }
  return { error: 'Use "in 30 minutes :: message" or "at 18:30 :: message".' };
}

async function execRemind(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const action = toolString(args.action, '').toLowerCase();
  const store = await loadStore();
  // R2-P2-S19-M3: only the caller's own reminders.
  const owner = ownerKeyForPairing(execCtx?.pairingId ?? null);
  const mine = store.reminders.filter((r) => entryVisibleToOwner(r, owner));
  if (action === 'add') {
    const parsed = parseReminderInput(toolString(args.input, ''));
    if ('error' in parsed) return { error: parsed.error };
    const entry = { id: newId('rem'), message: parsed.message, dueAt: parsed.dueAt.toISOString(), fired: false, createdAt: new Date().toISOString(), ownerKey: storeOwnerKey(owner) };
    store.reminders.push(entry);
    enforceNexusStoreCaps(store); // R3 MEMORY L9: reminders capped at 200
    saveStoreSoon();
    return { success: true, message: `Reminder set for ${formatDhakaTime(parsed.dueAt)} (Asia/Dhaka): ${parsed.message}` };
  }
  if (action === 'list') {
    const pending = mine.filter((r) => !r.fired);
    if (!pending.length) return { success: true, message: 'No pending reminders.' };
    return { success: true, message: pending.map((r) => `• ${formatDhakaTime(new Date(r.dueAt))} (Asia/Dhaka) — ${r.message}`).join('\n') };
  }
  if (action === 'due') {
    const due = mine.filter((r) => r.fired);
    if (!due.length) return { success: true, message: 'No fired reminders to surface.' };
    return { success: true, message: due.map((r) => `• ${formatDhakaTime(new Date(r.dueAt))} (Asia/Dhaka) — ${r.message}`).join('\n') };
  }
  if (action === 'clear' || action === 'ack') {
    // R2-P1-S19-L4: fired reminders were never cleared or acknowledged,
    // so every later `remind due` re-listed every reminder that had ever
    // fired. Clear acknowledges them: the fired entries are removed.
    // M3: only the caller's own fired reminders.
    const fired = mine.filter((r) => r.fired);
    if (!fired.length) return { success: true, message: 'No fired reminders to clear.' };
    const firedIds = new Set(fired.map((r) => r.id));
    store.reminders = store.reminders.filter((r) => !(firedIds.has(r.id) && entryVisibleToOwner(r, owner)));
    saveStoreSoon();
    return { success: true, message: `Cleared ${String(fired.length)} fired reminder${fired.length === 1 ? '' : 's'}.` };
  }
  return { error: 'remind action must be add | list | due | clear.' };
}

async function execGoals(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const action = toolString(args.action, '').toLowerCase();
  const input = toolString(args.input, '').trim();
  const store = await loadStore();
  // R2-P2-S19-M3: only the caller's own goals.
  const owner = ownerKeyForPairing(execCtx?.pairingId ?? null);
  const mine = store.goals.filter((g) => entryVisibleToOwner(g, owner));
  if (action === 'list') {
    if (!mine.length) return { success: true, message: 'No goals yet. Add one with: goals add :: <title>.' };
    return { success: true, message: mine.map((g) => `• ${g.title} — ${String(g.progress)}%`).join('\n') };
  }
  if (action === 'add') {
    const title = input.replace(/^add\s*::\s*/i, '').trim();
    if (!title) return { error: 'goals add needs a title: "add :: <title>".' };
    // L7: bound the title (store file / prompt bloat).
    if (title.length > 200) return { error: 'Goal title is too long (200 character cap).' };
    if (mine.some((g) => g.title.toLowerCase() === title.toLowerCase())) {
      return { success: true, message: `Goal "${title}" already exists.` };
    }
    store.goals.push({ title, progress: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ownerKey: storeOwnerKey(owner) });
    enforceNexusStoreCaps(store); // R3 MEMORY L9: goals capped at 500
    saveStoreSoon();
    return { success: true, message: `Goal added: "${title}".` };
  }
  if (action === 'progress') {
    const m = input.match(/^progress\s*::\s*(.+?)\s*::\s*(\d+)\s*%?$/i);
    if (!m) return { error: 'Use: "progress :: <title> :: <0-100>".' };
    const goal = mine.find((g) => g.title.toLowerCase() === m[1].trim().toLowerCase());
    if (!goal) return { error: `No goal named "${m[1].trim()}".` };
    goal.progress = Math.min(100, Math.max(0, Number(m[2])));
    goal.updatedAt = new Date().toISOString();
    saveStoreSoon();
    return { success: true, message: `Goal "${goal.title}" is now ${String(goal.progress)}%.` };
  }
  return { error: 'goals action must be list | add | progress.' };
}

function extractPrice(text: string): number | null {
  // L7: a `$` price is not taka — skip dollar amounts and keep
  // looking for a BDT price instead of comparing dollars to a ৳ target.
  const re = /(৳|Tk|BDT|\$|price|Price|দাম)\s*:?\s*([\d,]+(?:\.\d+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1] === '$') continue;
    const v = parseFloat(m[2].replace(/,/g, ''));
    if (Number.isFinite(v)) return v;
  }
  return null;
}

/** WatchEntry (nexusStore.ts) declares no `lastHit`, but the persisted
 * store JSON round-trips this extra runtime field, so this local view
 * names it instead of reaching for `any`. */
interface WatchEntryWithHit extends WatchEntry { lastHit?: string }

async function checkWatchNow(watchId: string): Promise<string> {
  const store = await loadStore();
  const w = store.watches.find((x) => x.id === watchId);
  if (!w) return `No watch ${watchId}.`;
  try {
    const text = stripHtmlToText(await fetchText(w.url));
    if (w.kind === 'offer') {
      const hit = w.keyword ? text.toLowerCase().includes(w.keyword.toLowerCase()) : false;
      w.lastValue = hit ? `keyword "${(w.keyword ?? '')}" found` : 'keyword not found';
      if (hit) (w as WatchEntryWithHit).lastHit = new Date().toISOString();
      saveStoreSoon();
      return hit ? `Offer watch HIT: "${(w.keyword ?? '')}" appeared on ${w.url}.` : `Offer watch: "${(w.keyword ?? '')}" not found on ${w.url} yet.`;
    }
    const price = extractPrice(text);
    w.lastValue = price !== null ? `৳${String(price)}` : 'no price found';
    if (price !== null && w.targetPrice !== undefined && price <= w.targetPrice) {
      (w as WatchEntryWithHit).lastHit = new Date().toISOString();
      saveStoreSoon();
      return `Price watch HIT: ${w.url} is now ৳${String(price)} (target ≤ ৳${String(w.targetPrice)}).`;
    }
    saveStoreSoon();
    return price !== null ? `Price watch: ${w.url} is ৳${String(price)} (target ≤ ৳${String(w.targetPrice ?? '')}).` : `Price watch: no price found on ${w.url}.`;
  } catch (err: unknown) {
    return `Watch check failed: ${errMsg(err)}`;
  }
}

async function execScheduledBrowse(args: ToolArgs, execCtx?: LiveExecCtx): Promise<ToolResult> {
  const action = toolString(args.action, '').toLowerCase();
  const store = await loadStore();
  // R2-P2-S19-M3: only the caller's own watches.
  const owner = ownerKeyForPairing(execCtx?.pairingId ?? null);
  const mine = store.watches.filter((w) => entryVisibleToOwner(w, owner));
  if (action === 'add') {
    const url = toolString(args.url, '').trim();
    if (!url) return { error: 'scheduled_browse add needs a url.' };
    // R2-P3-S19-L4: bound the stored URL (persisted + echoed in list).
    if (url.length > 2048) return { error: 'scheduled_browse url is too long (2048 character cap).' };
    // L7: validate kind/interval/URL up front (unknown kind silently
    // became 'offer', Infinity interval was accepted, URL unchecked
    // until fetch).
    const kindRaw = toolString(args.kind, 'offer').trim().toLowerCase() || 'offer';
    if (kindRaw !== 'price' && kindRaw !== 'offer') {
      return { error: `scheduled_browse kind must be "price" or "offer", got "${kindRaw}".` };
    }
    const kind: 'price' | 'offer' = kindRaw;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      return { error: 'scheduled_browse url must be a valid http(s) URL.' };
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return { error: 'scheduled_browse url must be a valid http(s) URL.' };
    }
    let interval = 60;
    if (args.intervalMinutes !== undefined && args.intervalMinutes !== null && args.intervalMinutes !== '') {
      const rawInterval = Number(args.intervalMinutes);
      if (!Number.isFinite(rawInterval) || rawInterval <= 0) {
        return { error: 'intervalMinutes must be a finite number of minutes (minimum 15).' };
      }
      interval = Math.min(10080, Math.max(15, Math.trunc(rawInterval)));
    }
    if (kind === 'price' && args.targetPrice === undefined) return { error: 'A price watch needs targetPrice.' };
    // S19 F6: reject non-finite/negative targetPrice (a NaN watch can
    // never fire and lists as target ≤ ৳NaN).
    let targetPrice: number | undefined;
    if (kind === 'price') {
      targetPrice = Number(args.targetPrice);
      if (!Number.isFinite(targetPrice) || targetPrice < 0) return { error: 'targetPrice must be a finite number ≥ 0.' };
    }
    const keyword = args.keyword ? toolString(args.keyword).trim().slice(0, 200) : undefined;
    if (kind === 'offer' && !keyword) return { error: 'An offer watch needs a keyword.' };
    const watch = {
      id: newId('watch'), url, kind,
      selector: 'body',
      keyword,
      targetPrice,
      intervalMinutes: interval, createdAt: new Date().toISOString(), ownerKey: storeOwnerKey(owner),
    };
    store.watches.push(watch);
    enforceNexusStoreCaps(store); // R3 MEMORY L9: watches capped at 100
    saveStoreSoon();
    return { success: true, message: `Watch added (${watch.id}): ${kind} on ${url}, every ${String(interval)} min (minimum 15).` };
  }
  if (action === 'list') {
    if (!mine.length) return { success: true, message: 'No browse watches. Add one with: scheduled_browse add.' };
    return {
      success: true,
      message: mine.map((w) => `• ${w.id} — ${w.kind} ${w.url} (every ${String(w.intervalMinutes)} min)${w.lastValue ? ` — last: ${w.lastValue}` : ''}${(w as WatchEntryWithHit).lastHit ? ` — HIT at ${((w as WatchEntryWithHit).lastHit ?? '')}` : ''}`).join('\n'),
    };
  }
  if (action === 'remove') {
    const id = toolString(args.id, '').trim();
    const before = mine.length;
    store.watches = store.watches.filter((w) => !(w.id === id && entryVisibleToOwner(w, owner)));
    saveStoreSoon();
    const after = store.watches.filter((w) => entryVisibleToOwner(w, owner)).length;
    return { success: true, message: before === after ? `No watch ${id}.` : `Removed watch ${id}.` };
  }
  return { error: 'scheduled_browse action must be add | list | remove.' };
}

// ---------------------------------------------------------------------------
// Scheduler wiring (registered once at module load; server must stay awake
// for timed jobs to fire — Render free sleeps when idle, documented).
// ---------------------------------------------------------------------------
let schedulerWired = false;
/** B09-M5: shutdown stop+flush for the scheduler/store. */
export async function stopNexusSchedulerAndFlush(): Promise<void> {
  stopNexusScheduler();
  // C09-M4: in-flight watch/reminder ticks finish (bounded) BEFORE the
  // final flush, so a completing check cannot saveStoreSoon after it.
  await waitForNexusSchedulerTicks(3000);
  await flushNexusStore();
}
export function wireNexusScheduler(): void {
  if (schedulerWired) return;
  schedulerWired = true;
  // R2-P1-S09 L2: prune stale imported repos once at boot so
  // projects/import_* cannot accumulate across restarts either.
  pruneImportedRepos().catch(() => {});
  startNexusScheduler();
  onReminder((r) => {
    console.log(`[nexus-reminder] ${r.dueAt} — ${r.message}`);
  });
  onWatchHit(async (w) => {
    const msg = await checkWatchNow(w.id);
    console.log(`[nexus-watch] ${w.id}: ${msg}`);
    if (msg.startsWith('Watch check failed')) throw new Error(msg);
  });
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------
export async function executeNexusTool(
  name: string,
  args: ToolArgs,
  execCtx?: LiveExecCtx,
): Promise<ToolResult> {
  try {
    switch (name) {
      // C4 (2026-12-02): every agent GitHub tool + deploy_site resolves
      // its token with the turn's pairing id (execCtx.pairingId) — before
      // this they all ran as the owner's legacy token and a second user's
      // connected token was ignored.
      case 'github_push': return await execGithubPush(args, execCtx?.pairingId, execCtx?.googleSub);
      case 'github_create_repo': return await execGithubCreateRepo(args, execCtx?.pairingId, execCtx?.googleSub);
      case 'github_repos': return await execGithubRepos(args, execCtx?.pairingId);
      case 'github_file': return await execGithubFile(args, execCtx?.pairingId);
      case 'github_issues': return await execGithubIssuesUnified(args, execCtx?.pairingId, execCtx?.googleSub);
      case 'github_prs': return await execGithubIssues(args, 'prs', execCtx?.pairingId);
      case 'github_create_issue': return await execGithubCreateIssue(args, execCtx?.pairingId, execCtx?.googleSub);
      case 'github_create_pr': return await execGithubCreatePr(args, execCtx?.pairingId, execCtx?.googleSub);
      case 'github_pull_request': return await execGithubPullRequest(args, execCtx?.pairingId, execCtx?.googleSub);
      case 'github_actions': return await execGithubActions(args, execCtx?.pairingId, execCtx?.googleSub);
      case 'github_release': return await execGithubRelease(args, execCtx?.pairingId, execCtx?.googleSub);
      case 'github_code_search': return await execGithubCodeSearch(args, execCtx?.pairingId);
      case 'github_import': return await execGithubImport(args, execCtx?.pairingId);
      case 'build_page': return await execBuildPage(args, execCtx);
      case 'bolt_actions': return await execBoltActions(args, execCtx);
      case 'build_site': return await execBuildSite(args, execCtx);
      case 'deploy_site': return await execDeploySite(args, execCtx);
      case 'web_search': return await execWebSearch(args, execCtx);
      case 'read_page': return await execReadPage(args, execCtx);
      case 'generate_image_pollinations': return await execGenerateImage(args, execCtx);
      case 'file_grep': return await execFileGrep(args, execCtx);
      case 'local_rag': return await execLocalRag(args, execCtx);
      case 'vector_store': return await execVectorStore(args, execCtx);
      case 'public_api_discovery': return execPublicApiDiscovery(args);
      case 'free_tier_directory': return execFreeTierDirectory(args);
      case 'desh_api': return await execDeshApi(args);
      case 'browse_task': return await execBrowseTask(args, execCtx);
      case 'browse_job': return await execBrowseJob(args, execCtx);
      case 'browse_vision': return await execBrowseVision(args, execCtx);
      case 'browse_resume': return await execBrowseResume(args, execCtx);
      case 'browser_goto': return await execBrowserGoto(args, execCtx);
      case 'browser_click': return await execBrowserClick(args, execCtx);
      case 'browser_type': return await execBrowserType(args, execCtx);
      case 'browser_press_key': return await execBrowserPressKey(args, execCtx);
      case 'browser_screenshot': return await execBrowserScreenshot(args, execCtx);
      case 'browser_list_tabs': return execBrowserListTabs(args, execCtx);
      case 'browser_back': return await execBrowserBack(args, execCtx);
      case 'browser_forward': return await execBrowserForward(args, execCtx);
      case 'browser_reload': return await execBrowserReload(args, execCtx);
      case 'browser_hover': return await execBrowserHover(args, execCtx);
      case 'browser_find': return await execBrowserFind(args, execCtx);
      case 'browser_copy_text': return await execBrowserCopyText(args, execCtx);
      case 'browser_reader': return await execBrowserReader(args, execCtx);
      case 'browser_translate': return await execBrowserTranslate(args, execCtx);
      case 'browser_viewport': return await execBrowserViewport(args, execCtx);
      case 'gmail_list': case 'gmail_search': case 'gmail_send': case 'gmail_draft':
      case 'calendar_list': case 'calendar_create':
      case 'drive_list': case 'docs_create': case 'docs_read': {
        // Audit pass3 HIGH: owner-only executor gate (see
        // GOOGLE_WORKSPACE_TOOL_NAMES) — these run on the owner's
        // connected Google account, never a second pairing's behalf.
        if (!isOwnerKey(ownerKeyForPairing(execCtx?.pairingId ?? null))) {
          return { error: `${name} is available only to the owner browser — Google Workspace tools act on the owner's connected Google account.` };
        }
        return await execGoogle(args, name);
      }
      case 'remind': return await execRemind(args, execCtx);
      case 'goals': return await execGoals(args, execCtx);
      case 'scheduled_browse': return await execScheduledBrowse(args, execCtx);
      default: return { error: `Unknown Nexus tool: ${name}` };
    }
  } catch (err: unknown) {
    return { error: errMsg(err) || `Error executing tool ${name}` };
  }
}
