// GitHub push via the Git Data API — one commit per push, no local git,
// no token in any URL (unlike the legacy /api/github/sync git-remote flow).
// Port of Nexus-ai6 GitHubPushClient.kt (pushFiles) + GitHubPushPaths.kt
// (path guard) + GitHubRepoCreator.kt. Auth: GITHUB_TOKEN env or the
// one-click connected token (see githubAuth.ts) — never in code.
import fs from 'fs/promises';
import { constants as fsConstants } from 'fs';
import path from 'path';
import type { Octokit } from 'octokit';
import { loadOctokit } from './lazyDeps.ts';
import { normalizePairingId } from './githubAuth.ts';
import { isOwnerPairing } from './pairingRegistry.ts';
import { isArchiveExcludedBasename, isSecretBasename, isSecretDirName, isSecretPath } from './secretDenyList.ts';
import { KEY_MATERIAL_RE } from './keyScrub.ts';
import { canonicalizePath } from './pathSafety.ts';

export interface PushFileInput {
  /** Repo-relative path, e.g. "index.html" or "assets/style.css". */
  repoPath: string;
  /** File content as text, or base64 when isBinary is true. Omit when
   * `sourcePath` is set — the file is then read at blob-upload time
   * (RAM S08: collectProjectDir retains paths+sizes only, so a deploy
   * never holds the whole project in memory). */
  content?: string;
  /** Absolute path to read at upload time (lazy collect). When set and
   * `content` is omitted, pushFilesToGitHub stats + reads this file
   * just before its blob upload and releases it right after. */
  sourcePath?: string;
  /** Byte size recorded at collect time (budget accounting). */
  sizeBytes?: number;
  isBinary?: boolean;
  /** Project root the lazy sourcePath must stay inside at upload
   * time (Pass3 C10-M6 parent-symlink TOCTOU). */
  sourceRoot?: string;
  /** Git tree mode (Pass3 C10-L9: executable bit was lost). */
  mode?: '100644' | '100755';
}

/** Per-file push cap (unchanged): files over this are skipped. */
export const COLLECT_MAX_FILE_BYTES = 1024 * 1024;
/** RAM S08 (R06-1): total project budget for one deploy push. The old
 * collect retained up to 500 files x 1 MB of strings (~500 MB) with no
 * total bound; files past this budget are skipped and reported in
 * `skipped[]` like the 500-file cap. 32 MB is far above a real built
 * site (usually <5 MB) and bounds 5 concurrent deploys' upload work. */
export const COLLECT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

/**
 * RAM S08 security fix (P09 audit): read one lazy-collected file at
 * upload time, symlink-safe and size-capped. The collect->upload window
 * spans network calls, so the path may have been swapped since collect:
 * plain stat+readFile followed symlinks (a swapped-in link to a secret
 * outside the project would be pushed under its clean repoPath) and a
 * file growing between stat and read was buffered whole before the
 * length check. O_NOFOLLOW makes a symlink fail the open (ELOOP)
 * instead of being followed; O_NONBLOCK keeps a swapped-in FIFO from
 * blocking the open; the handle is fstat'd (regular file, <=1 MB) and
 * then read into a buffer capped at 1 MB+1, so growth mid-read is
 * detected without ever buffering more than the cap + 1 byte.
 * Returns the bytes, or the skipped[] suffix explaining the drop.
 */
async function readLazyUploadFile(
  sourcePath: string,
  sourceRoot?: string,
): Promise<{ buf: Buffer } | { skipSuffix: string }> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(
      sourcePath,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0),
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { skipSuffix: code === 'ELOOP' ? '(symlink at upload)' : '(unreadable at upload)' };
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { skipSuffix: '(unreadable at upload)' };
    // Pass3 C10-M6: O_NOFOLLOW guards only the final component. A
    // parent directory swapped for a symlink after collect makes
    // the open land outside the project — verify the OPEN fd's
    // real path is inside the collect root before reading.
    if (sourceRoot) {
      try {
        const fdPath = await fs.readlink(`/proc/self/fd/${String(handle.fd)}`);
        const realRoot = canonicalizePath(sourceRoot);
        if (fdPath && !fdPath.endsWith(' (deleted)')
          && fdPath !== realRoot && !fdPath.startsWith(realRoot + path.sep)) {
          return { skipSuffix: '(symlink at upload)' };
        }
      } catch { /* no procfs: final-component guard already ran */ }
    }
    if (st.size > COLLECT_MAX_FILE_BYTES) return { skipSuffix: '(>1 MB)' };
    const buf = Buffer.alloc(COLLECT_MAX_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > COLLECT_MAX_FILE_BYTES) return { skipSuffix: '(>1 MB)' };
    return { buf: buf.subarray(0, offset) };
  } catch {
    return { skipSuffix: '(unreadable at upload)' };
  } finally {
    await handle.close().catch(() => {});
  }
}

export interface PushResult {
  repoUrl: string;
  commitSha: string;
  commitUrl: string;
  branch: string;
  filesPushed: number;
  skipped: string[];
}

// --- Path guard (GitHubPushPaths.kt, ported verbatim in intent) -------------
const BLOCKED_FILENAME = /^(google-services\.json|\.env.*|id_rsa.*|id_ed25519.*)$/i;
const BLOCKED_EXTENSION = /\.(pem|key|p12|pfx)$/i;
const BINARY_EXTENSIONS = new Set(
  'png jpg jpeg gif webp ico bmp pdf zip apk aab jar mp3 mp4 wav ogg ttf otf woff woff2 eot gz tar xz 7z rar exe dll so bin dat db sqlite class dex'.split(' '),
);

export function sanitizeRepoPath(raw: string): string | null {
  let p = (raw || '').replace(/\\/g, '/').trim();
  while (p.startsWith('./')) p = p.slice(2);
  while (p.startsWith('/')) p = p.slice(1);
  p = p.replace(/\/{2,}/g, '/');
  // Pass3 C10-L5: normalize '.' segments anywhere (x/. , x/./y) —
  // they used to pass through un-normalised.
  const segments = p.split('/').filter((seg) => seg !== '' && seg !== '.');
  p = segments.join('/');
  if (!p) return null;
  if (segments.some((s) => s === '..' || s.toLowerCase() === '.git')) return null;
  if (segments.some((s) => /secret|credential/i.test(s))) return null;
  // Pass3 C10-L5: a secret basename as a DIRECTORY segment
  // (.env/x, id_rsa/x) is still a secret path.
  if (segments.some((seg) => isSecretBasename(seg))) return null;
  // Pass3 C10-L9: .gitmodules is not publishable via direct push.
  if (segments.some((seg) => seg.toLowerCase() === '.gitmodules')) return null;
  // Pass1 A10-M2: secret-store DIRECTORIES (.aws/credentials,
  // .docker/config.json, .kube/config) — the basename checks below
  // never saw them. And A10-M1: .github/workflows/* is executable
  // CI config; direct model pushes must not write it (repo-work PR
  // flow has its own protected list; deploy collect inherits this).
  if (segments.some((s) => isSecretDirName(s))) return null;
  // Pass3 C10-L5: CI-executable configs — workflows AND composite
  // actions (case-insensitive), CircleCI, GitLab CI, Azure Pipelines.
  const lowerSegs = segments.map((seg) => seg.toLowerCase());
  if (lowerSegs[0] === '.github' && (lowerSegs[1] === 'workflows' || lowerSegs[1] === 'actions')) return null;
  if (lowerSegs[0] === '.circleci') return null;
  if (['.gitlab-ci.yml', 'azure-pipelines.yml', 'azure-pipelines.yaml', '.azure-pipelines.yml'].includes(lowerSegs[lowerSegs.length - 1] as string)) return null;
  if (isSecretPath(p)) return null;
  const fileName = segments[segments.length - 1];
  if (BLOCKED_FILENAME.test(fileName) || BLOCKED_EXTENSION.test(fileName)) return null;
  // R1 M1: the shared archive deny-list — firebase.js / firebase.ts
  // (plaintext Firebase apiKey, H40) and every secret store — is the
  // last line of defence before a push. collectProjectDir already
  // skips these (and reports them), but a file handed to
  // pushFilesToGitHub directly must never reach the repo either.
  // The files are still served from /projects/<id>/ at runtime — only
  // the GitHub push excludes them, exactly like downloads/snapshots.
  if (isArchiveExcludedBasename(fileName)) return null;
  return p;
}

/** Pass1 A10-M3: owner/repo/branch shape validation. Branch goes
 * into Octokit ref templates ({+ref}) — a branch like
 * `x/../../tags/v1` or one with `..`/`~`/`^`/`:`/spaces must never
 * reach the API. Returns a refusal string or null. */
/** B10-L1: one git branch-name validator shared by push/PR/actions.
 * Mirrors git check-ref-format for refs/heads/<name>: no control
 * chars, space, ~ ^ : ? * [ \, no .., @{, //, component starting
 * with '.' or ending '.lock', no leading/trailing slash or dot,
 * not '@'/'HEAD', no leading '-' (option-shaped). Legal '+', '@'
 * (not leading @{), '_', ']' etc. are allowed. */
export function isValidGitBranchName(name: string): boolean {
  if (!name || name.length > 200) return false;
  if (name === '@' || name === 'HEAD') return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  if (name.includes('..') || name.includes('@{') || name.includes('//')) return false;
  for (const comp of name.split('/')) {
    if (!comp || comp.startsWith('.') || comp.endsWith('.lock')) return false;
  }
  return true;
}

export function githubRefRefusal(owner: string, repo: string, branch?: string): string | null {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner)) {
    return `Invalid GitHub owner "${owner}" — use the account/org login only.`;
  }
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || repo === '.' || repo === '..' || repo.endsWith('.git')) {
    return `Invalid repository name "${repo}".`;
  }
  if (branch !== undefined && !isValidGitBranchName(branch)) {
    return `Invalid branch name "${branch}".`;
  }
  return null;
}

/** Pass1 A10-M2 + Pass3 C10-M2: key-material content scan for text
 * being pushed. The shape set is DERIVED from keyScrub.ts
 * KEY_MATERIAL_RE (single source — the push scan used to lag the
 * scrubber by whole provider families: npm_/pypi-/SG./Stripe
 * sk_live/Telegram/Discord/userinfo passwords all published).
 * Supplemental patterns below cover only shapes the scrubber does
 * not carry (glpat-, PGP block header, Azure AccountKey, prefixed
 * env names, YAML unquoted passwords, AWS secret assignment).
 * Firebase web apiKeys (AIza…) in a firebase config context are
 * public by design and carved out before scanning. */
const KEY_MATERIAL_SCAN_RE = new RegExp(KEY_MATERIAL_RE.source, 'i');
const KEY_MATERIAL_SUPPLEMENTAL: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/,
  /\bglpat-[A-Za-z0-9_-]{8,}/,
  /\b(?:AccountKey|SharedAccessKey)\s*=\s*[A-Za-z0-9+/=]{16,}/i,
  /(?:aws_secret_access_key|aws_session_token)\s*[:=]\s*['"]?[A-Za-z0-9/+=]{16,}/i,
  // Prefixed env/assignment names (MY_API_KEY=…, app-secret: …,
  // mySecretKey = …) — the scrubber's lookbehind anchors the bare
  // name, so prefixed spellings sailed through.
  /(?:^|[\s"'])[A-Z][A-Z0-9_]*_(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|CLIENT_SECRET|SECRET|PASSWORD|PRIVATE_KEY)\s*=\s*\S{8,}/m,
  /\b[A-Za-z][A-Za-z0-9_-]*[_-](?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret|password)\s*[:=]\s*["']?[^\s"',;]{8,}/i,
  /\b[a-z]+(?:ApiKey|AccessToken|AuthToken|ClientSecret|SecretKey|PrivateKey)\s*[:=]\s*["'][^"'\s]{8,}["']/,
  // YAML unquoted password/secret (pure-alpha values under the
  // scrubber's value-shape floor), common placeholder words aside.
  /^\s*(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*:\s*(?!(?:true|false|null|~|required|optional|string|your[-_]|example|placeholder|changeme|\$\{|process\.env)\b)[^\s#]{4,}\s*$/im,
];

function containsKeyMaterialInner(text: string, depth: number): boolean {
  let scan = text;
  // Firebase web config carve-out: AIza keys beside
  // authDomain/projectId/storageBucket are public identifiers.
  if (/authDomain|projectId|storageBucket/.test(scan)) {
    scan = scan.replace(/AIza[0-9A-Za-z_-]{10,}/g, 'public');
  }
  if (KEY_MATERIAL_SCAN_RE.test(scan)) return true;
  if (KEY_MATERIAL_SUPPLEMENTAL.some((re) => re.test(scan))) return true;
  // Pass3 C10-M2: a base64 blob of a private key inside a text
  // file was never decoded. Decode long base64 runs (bounded)
  // and scan the decoded view once.
  if (depth === 0) {
    let runs = 0;
    for (const m of scan.matchAll(/[A-Za-z0-9+/]{40,}={0,2}/g)) {
      if (++runs > 8) break;
      const run = m[0];
      if (run.length > 100_000 || run.length % 4 === 1) continue;
      try {
        const decoded = Buffer.from(run, 'base64');
        if (decoded.length > 0 && containsKeyMaterialBytesDepth(decoded, 1)) return true;
      } catch { /* not decodable — the literal scan already ran */ }
    }
  }
  return false;
}

export function containsKeyMaterial(text: string): boolean {
  return containsKeyMaterialInner(text || '', 0);
}

/** B10-M2 + Pass3 C10-M2: scan raw bytes in utf-8 AND utf-16
 * views — UTF-16LE/BE key material scanned false via utf-8. */
export function containsKeyMaterialBytes(buf: Buffer): boolean {
  return containsKeyMaterialBytesDepth(buf, 0);
}
function containsKeyMaterialBytesDepth(buf: Buffer, depth: number): boolean {
  if (containsKeyMaterialInner(buf.toString('utf-8'), depth)) return true;
  if (buf.length >= 16) {
    if (containsKeyMaterialInner(buf.toString('utf16le'), 1)) return true;
    const swapped = Buffer.alloc(buf.length - (buf.length % 2));
    for (let i = 0; i + 1 < buf.length; i += 2) {
      swapped[i] = buf[i + 1] as number;
      swapped[i + 1] = buf[i] as number;
    }
    if (containsKeyMaterialInner(swapped.toString('utf16le'), 1)) return true;
  }
  return false;
}
export function containsKeyMaterialBase64(b64: string): boolean {
  const clean = b64.replace(/\s+/g, '');
  // Buffer.from never throws on garbage — validate the alphabet.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 === 1) return true;
  return containsKeyMaterialBytes(Buffer.from(clean, 'base64'));
}

function isBinaryPath(p: string, content: Buffer): boolean {
  const ext = p.split('.').pop()?.toLowerCase() || '';
  if (BINARY_EXTENSIONS.has(ext)) return true;
  return content.subarray(0, 1024).includes(0);
}

/** Read an HTTP-ish `.status` off a thrown value without using `any`. */
function errorStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status = err.status;
    return typeof status === 'number' ? status : undefined;
  }
  return undefined;
}

/** Read a `Retry-After` delay (seconds) off a thrown value, when the
 * API sent one. Octokit errors carry it on `response.headers` (plain
 * object or Headers instance); a few paths surface `headers` directly. */
function retryAfterSeconds(err: unknown): number | undefined {
  const readHeaders = (headers: unknown): string | undefined => {
    if (!headers || typeof headers !== 'object') return undefined;
    if (typeof (headers as Headers).get === 'function') {
      const v = (headers as Headers).get('retry-after');
      return typeof v === 'string' ? v : undefined;
    }
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (k.toLowerCase() === 'retry-after' && typeof v === 'string') return v;
    }
    return undefined;
  };
  if (typeof err !== 'object' || err === null) return undefined;
  const rec = err as Record<string, unknown>;
  const raw = readHeaders(rec.response && typeof rec.response === 'object'
    ? (rec.response as Record<string, unknown>).headers
    : undefined) ?? readHeaders(rec.headers);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** True when an error is a rate-limit refusal (GitHub secondary rate
 * limits come back as 403 WITH a Retry-After header and/or a "rate
 * limit" message — a plain 403 for insufficient scope has neither). */
function isRateLimitError(err: unknown): boolean {
  if (retryAfterSeconds(err) !== undefined) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /rate limit/i.test(msg);
}

async function apiCall<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = errorStatus(err);
      // L-R2-6: retry what is transient — 429 and 5xx, honouring
      // Retry-After when the API sends one (capped at 30 s so a long
      // server-side backoff cannot stall a deploy indefinitely). A
      // plain 403 (insufficient scope) is NOT transient — retrying it
      // three times only delayed every forbidden call; it is retried
      // only when it is actually a rate limit (Retry-After header or
      // "rate limit" in the message).
      const retryable =
        status === 429 ||
        (status !== undefined && status >= 500 && status < 600) ||
        (status === 403 && isRateLimitError(err));
      if (retryable && i < attempts - 1) {
        const retryAfter = retryAfterSeconds(err);
        const delayMs = retryAfter !== undefined
          ? Math.min(retryAfter, 30) * 1000
          : 1000 * (i + 1);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/** Resolve the token to push with. `pairingId` selects whose stored
 * token is used; a provided token always wins. HARD rule: one
 * pairing's stored token is NEVER returned for another pairing, and
 * C1b: a null/malformed/revoked pairing resolves NOTHING — the
 * legacy stored token and the GITHUB_TOKEN env var are the owner's
 * credential, reachable only by a recorded owner pairing (the gate
 * lives in getGitHubToken, so every caller here inherits it). */
export async function resolveGitHubToken(provided?: string, pairingId?: string | null): Promise<string> {
  if (provided) return provided;
  // B10-M3: one live-verifying resolution (getGitHubTokenWithError
  // falls through proven-dead slots and returns the verified token;
  // a transient cannot-tell returns the stored token so the push
  // fails loudly if it is really unusable).
  const { getGitHubTokenWithError } = await import('./githubAuth.ts');
  const resolved = await getGitHubTokenWithError(pairingId ?? null);
  if (resolved.token) return resolved.token.token;
  if (resolved.error) throw new Error(`GitHub is not connected. ${resolved.error}`);
  if (!isOwnerPairing(normalizePairingId(pairingId ?? null))) {
    throw new Error(
      'GitHub is not connected. Connect GitHub once with the "Connect GitHub" button (OAuth or PAT), then press Deploy again.',
    );
  }
  throw new Error(
    'GitHub is not connected. Connect GitHub once in the UI (OAuth or PAT) or set the GITHUB_TOKEN env var.',
  );
}

export async function getGitHubLogin(token: string): Promise<string> {
  const Octokit = await loadOctokit();
  const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
  const { data: user } = await apiCall(() => octokit.rest.users.getAuthenticated());
  return user.login;
}

/** Login of the account behind an already-built Octokit (R2-H4: the
 * create path in ensureRepo has the client, not the token). Returns null
 * when the lookup itself fails. A null login is NOT a licence to create
 * — ensureRepo fails CLOSED on it (M-s09): createForAuthenticatedUser
 * succeeds under the token owner's account even when the requested
 * owner differs, so a failed lookup must never be treated as "the
 * create call will fail loudly on its own". */
async function getAuthenticatedLogin(octokit: Octokit): Promise<string | null> {
  try {
    const { data: user } = await apiCall(() => octokit.rest.users.getAuthenticated());
    return user.login;
  } catch {
    return null;
  }
}

export async function ensureRepo(
  octokit: Octokit,
  owner: string,
  repo: string,
  isPrivate: boolean | undefined,
  description?: string,
): Promise<string> {
  try {
    const { data } = await apiCall(() => octokit.rest.repos.get({ owner, repo }));
    // R2-H5: the old code returned the existing repo without checking its
    // visibility — a deploy that asked for a private repo silently pushed
    // to a public one (and vice versa). Refuse on mismatch.
    // B10-L3: omitted isPrivate means 'existing repo, any visibility'
    // (private only decides creation), not 'must be public'.
    if (isPrivate !== undefined && typeof data.private === 'boolean' && data.private !== isPrivate) {
      throw new Error(
        `Repo ${owner}/${repo} already exists as ${data.private ? 'private' : 'public'} but this deploy asked for ${isPrivate ? 'private' : 'public'} — pick a different repo name or match the existing visibility.`,
      );
    }
    return data.html_url;
  } catch (err) {
    if (errorStatus(err) !== 404) throw err;
    // R2-H4: createForAuthenticatedUser creates under the TOKEN owner's
    // account, but every later git call uses the requested owner — asking
    // for an org (or someone else's) account used to create a stray repo
    // under the user's own name and then push at the wrong owner. Refuse
    // before creating anything. M-s09: fail CLOSED when the login is
    // unknown — a transient getAuthenticated failure (5xx / rate-limit
    // exhausted after the apiCall retries) must not skip the guard:
    // the create call does NOT fail when owner !== login, it succeeds
    // and creates the repo under the token owner's account, which is
    // exactly the stray-repo outcome this guard exists to prevent.
    const login = await getAuthenticatedLogin(octokit);
    if (!login) {
      throw new Error(
        `Cannot create repo ${owner}/${repo}: the connected GitHub account could not be verified `
        + '(the account lookup failed) — the repo was NOT created. Check the GitHub connection and try again.',
      );
    }
    // L7: GitHub logins are case-insensitive.
    if (login.toLowerCase() !== owner.toLowerCase()) {
      throw new Error(
        `Cannot create repo ${owner}/${repo}: the connected GitHub account is "${login}", and repos can only be created under that account — use "${login}/${repo}" (or push to an existing ${owner}/${repo} instead).`,
      );
    }
    try {
      const { data } = await apiCall(() =>
        octokit.rest.repos.createForAuthenticatedUser({
          name: repo,
          private: Boolean(isPrivate),
          description: description || 'Built with Nexus AI Studio',
          auto_init: false,
        }),
      );
      return data.html_url;
    } catch (createErr) {
      const createStatus = errorStatus(createErr);
      // Pass3 C10-L7: concurrent ensureRepo creates race to 422
      // (already exists) — re-read and use the winner's repo.
      if (createStatus === 422) {
        try {
          const { data } = await apiCall(() => octokit.rest.repos.get({ owner, repo }));
          if (isPrivate !== undefined && typeof data.private === 'boolean' && data.private !== isPrivate) {
            throw new Error(
              `Repo ${owner}/${repo} already exists as ${data.private ? 'private' : 'public'} but this deploy asked for ${isPrivate ? 'private' : 'public'} — pick a different repo name or match the existing visibility.`,
            );
          }
          return data.html_url;
        } catch (getErr) {
          if (getErr instanceof Error && /already exists as/.test(getErr.message)) throw getErr;
          throw createErr;
        }
      }
      if (createStatus === 403 || createStatus === 404) {
        // L-R2-5: word this neutrally — a 403 here is at least as likely
        // to be a PAT/OAuth token without `repo` scope as a GitHub App
        // installation token, and 404 has no established "installation
        // token" cause at all. The old wording sent PAT users to
        // reconnect with another PAT and hit the same 403.
        throw new Error(
          `GitHub refused repo creation (HTTP ${String(createStatus)}) — the connected token cannot create repos here. Use a PAT with repo scope (connect GitHub with a PAT, or set GITHUB_TOKEN), or push to an existing repo instead.`,
        );
      }
      throw createErr;
    }
  }
}

/** Push files to owner/repo/branch as ONE commit (Git Data API). */
export async function pushFilesToGitHub(opts: {
  token?: string;
  /** Whose stored token the push uses (C1b: null/malformed/revoked
   * resolves no token at all; only an owner pairing may fall through
   * to the legacy stored token / env var). */
  pairingId?: string | null;
  owner?: string;
  repo: string;
  branch?: string;
  message: string;
  files: PushFileInput[];
  isPrivate?: boolean;
  description?: string;
  /** B10-M1: per-user allowlist identity (Firestore allowedRepos). */
  googleSub?: string | null;
}): Promise<PushResult> {
  const branch = opts.branch || 'main';
  const repo = opts.repo;
  if (!opts.files.length) throw new Error('No files to push.');
  // Pass1 A10-M3: caps + path sanitisation + ref validation happen
  // BEFORE any token resolution or repo creation — the old order
  // created the repo (ensureRepo) and only then discovered every
  // path was blocked, and accepted unbounded file counts/sizes.
  if (opts.files.length > 500) {
    throw new Error(`Too many files to push (${String(opts.files.length)} > 500 cap).`);
  }
  let declaredTotal = 0;
  for (const f of opts.files) {
    const size = f.sizeBytes ?? (f.content !== undefined ? Buffer.byteLength(f.content, f.isBinary ? 'base64' : 'utf-8') : 0);
    if (size > COLLECT_MAX_FILE_BYTES) {
      throw new Error(`File ${f.repoPath} is over the 1 MB push cap — remove it or split it.`);
    }
    declaredTotal += size;
  }
  if (declaredTotal > COLLECT_MAX_TOTAL_BYTES) {
    throw new Error('Push is over the 32 MB total cap.');
  }
  // Sanitise + de-duplicate (last wins). M-s09: files the guard blocks
  // are recorded in `skipped` instead of vanishing — the push used to
  // report unqualified success while the pushed tree silently lacked a
  // file the user asked to push.
  const byPath = new Map<string, PushFileInput>();
  const skipped: string[] = [];
  // Pass3 C10-L7: de-duplicate BEFORE the content scan — a skipped
  // secret entry for a path whose clean twin was already queued
  // used to report skipped AND push the file.
  for (const f of opts.files) {
    const clean = sanitizeRepoPath(f.repoPath);
    if (!clean) {
      skipped.push(f.repoPath);
      continue;
    }
    byPath.set(clean, { ...f, repoPath: clean });
  }
  for (const [clean, f] of [...byPath.entries()]) {
    // Pass1 A10-M2: content scan for inline text (lazy files are
    // scanned at upload time below).
    if (f.content !== undefined && (f.isBinary ? containsKeyMaterialBase64(f.content) : containsKeyMaterial(f.content))) {
      skipped.push(`${clean} (contains key material)`);
      byPath.delete(clean);
    }
  }
  const files = [...byPath.values()];
  if (!files.length) throw new Error('All file paths were blocked by the safety guard (secrets/keys/.env/.git paths are never pushed).');
  if (opts.owner) {
    const refusal = githubRefRefusal(opts.owner, repo, branch);
    if (refusal) throw new Error(refusal);
  } else if (githubRefRefusal('placeholder-owner', repo, branch)) {
    throw new Error(githubRefRefusal('placeholder-owner', repo, branch) as string);
  }

  // Pass3 C10-M4: commit message / repo description are published
  // text — key-scan them like file content.
  if (containsKeyMaterial(opts.message) || (opts.description && containsKeyMaterial(opts.description))) {
    throw new Error('Refusing GitHub push: the commit message/description contains key material.');
  }
  const token = await resolveGitHubToken(opts.token, opts.pairingId ?? null);
  const Octokit = await loadOctokit();
  const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
  const owner = opts.owner || (await getGitHubLogin(token));
  // B10-M1: allowlist checked HERE, after owner resolution, so an
  // omitted owner, github_create_repo-then-push, and the deploy
  // push path cannot bypass it. Opt-in tightening preserved: only
  // when an allowlist is configured (env and/or per-user doc).
  {
    const envList = (process.env.GITHUB_MCP_ALLOWED_REPOS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    let allowed = envList;
    if (opts.googleSub) {
      // Pass3 C10-M1: an unreadable per-user allowlist doc must
      // FAIL CLOSED — the old resolver returned [] on error and
      // the direct path read empty as "not configured", silently
      // dropping a configured env+per-user list.
      const { resolveGitHubAllowedReposStrict } = await import('../mcp/servers/github.ts');
      const resolved = await resolveGitHubAllowedReposStrict(opts.googleSub);
      if (resolved === null) {
        throw new Error('Refusing GitHub push: the GitHub allow-list could not be read, so the push fails closed. Retry in a moment.');
      }
      allowed = resolved;
    }
    if (allowed.length > 0 && !allowed.includes(`${owner}/${repo}`.toLowerCase())) {
      throw new Error(`Refusing GitHub push to ${owner}/${repo}: it is not in the GitHub allow-list. Add it in Keys → MCP Servers (GitHub) or GITHUB_MCP_ALLOWED_REPOS.`);
    }
  }
  const repoUrl = await ensureRepo(octokit, owner, repo, opts.isPrivate, opts.description);

  // Base commit/tree (if the branch exists yet).
  let headSha: string | null = null;
  let baseTreeSha: string | null = null;
  // R2-H3: whether the REQUESTED branch itself exists. headSha may be set
  // from the default branch (fork) while this branch does not exist yet —
  // the ref update below must create it, not update it.
  let branchExists = false;
  try {
    const { data: ref } = await apiCall(() => octokit.rest.git.getRef({ owner, repo, ref: `heads/${branch}` }));
    headSha = ref.object.sha;
    branchExists = true;
  } catch (err) {
    // A missing branch is a 404; a fresh empty repo is a 409
    // ("Git Repository is empty") for getRef — both mean no base commit
    // on THIS branch.
    const status = errorStatus(err);
    if (status !== 404 && status !== 409) throw err;
    if (status === 404) {
      // R2-H3: a new branch used to be created with NO base commit — an
      // orphan branch that lost the repo's whole history when it became
      // the deploy target. Fork from the repo's default branch instead:
      // the new branch starts from the default branch's head commit.
      // The lookup is best-effort: a repo with no commits yet (fresh
      // empty repo) has no default branch to fork from, so a failed
      // lookup means "no base commit" and the push proceeds as before —
      // the later blob/tree calls fail loudly if the repo is really gone.
      try {
        const { data: repoData } = await apiCall(() => octokit.rest.repos.get({ owner, repo }));
        const defaultBranch = repoData.default_branch;
        if (defaultBranch && defaultBranch !== branch) {
          try {
            const { data: ref } = await apiCall(() => octokit.rest.git.getRef({ owner, repo, ref: `heads/${defaultBranch}` }));
            headSha = ref.object.sha;
          } catch (defErr) {
            // The default branch has no commits yet (empty repo) — no base
            // commit. Anything else is a real failure.
            const defStatus = errorStatus(defErr);
            if (defStatus !== 404 && defStatus !== 409) throw defErr;
            headSha = null;
          }
        }
      } catch (repoErr) {
        const repoStatus = errorStatus(repoErr);
        if (repoStatus !== 404 && repoStatus !== 409) throw repoErr;
        headSha = null;
      }
    }
    // 409 (empty repo) or no usable default branch: no base commit.
  }
  // R2-H6: getCommit has NO swallow. The old shared catch treated a
  // failed getCommit like a missing ref — headSha stayed set while
  // baseTreeSha was null, so the next createTree ran with no base_tree
  // and the commit silently DELETED every file not in this push. A ref
  // that exists but whose commit cannot be read is a hard failure now.
  if (headSha) {
    const { data: commit } = await apiCall(() => octokit.rest.git.getCommit({ owner, repo, commit_sha: headSha }));
    baseTreeSha = commit.tree.sha;
  }

  // Blobs. RAM S08: lazy files (sourcePath, no content) are read one
  // at a time here — at most one <=1 MB buffer (+ its base64 form) is
  // live per push, however large the collected project is.
  const tree: Array<{ path: string; mode: '100644' | '100755'; type: 'blob'; sha: string }> = [];
  // Pass3 C10-L7: overall push deadline + actual-byte accounting
  // (declared sizeBytes was trusted and never rechecked at read).
  const pushDeadline = Date.now() + 10 * 60_000;
  let actualTotalBytes = 0;
  for (const f of files) {
    if (Date.now() > pushDeadline) {
      throw new Error('GitHub push exceeded its 10-minute deadline — split the push or retry.');
    }
    let content = f.content;
    let isBinary = f.isBinary;
    if (content === undefined) {
      if (!f.sourcePath) {
        skipped.push(`${f.repoPath} (no content)`);
        continue;
      }
      // The file may have grown past the per-file cap, vanished, or
      // been swapped for a symlink between collect and upload. Read
      // it symlink-safe and capped (readLazyUploadFile); skip and
      // report it like every other drop instead of buffering it
      // whole, following the link, or failing the whole deploy.
      const lazy = await readLazyUploadFile(f.sourcePath, f.sourceRoot);
      if (!('buf' in lazy)) {
        skipped.push(`${f.repoPath} ${lazy.skipSuffix}`);
        continue;
      }
      const buf = lazy.buf;
      isBinary = isBinary ?? isBinaryPath(f.repoPath, buf);
      content = isBinary ? buf.toString('base64') : buf.toString('utf-8');
      // B10-M2: lazy files scanned on raw bytes regardless of the
      // binary sniff (a NUL byte must not skip the scan).
      if (containsKeyMaterialBytes(buf)) {
        skipped.push(`${f.repoPath} (contains key material)`);
        continue;
      }
    }
    const blobContent = content;
    const blobBinary = isBinary;
    actualTotalBytes += blobBinary
      ? Buffer.byteLength(blobContent, 'base64')
      : Buffer.byteLength(blobContent, 'utf-8');
    if (actualTotalBytes > COLLECT_MAX_TOTAL_BYTES) {
      throw new Error('Push is over the 32 MB total cap (actual bytes at upload).');
    }
    const { data: blob } = await apiCall(() =>
      octokit.rest.git.createBlob({
        owner,
        repo,
        content: blobContent,
        encoding: blobBinary ? 'base64' : 'utf-8',
      }),
    );
    tree.push({ path: f.repoPath, mode: f.mode ?? '100644', type: 'blob', sha: blob.sha });
  }
  if (!tree.length) throw new Error('No files could be read for the push — every collected file was skipped (see the deploy log).');

  const { data: newTree } = await apiCall(() =>
    octokit.rest.git.createTree({
      owner,
      repo,
      base_tree: baseTreeSha || undefined,
      tree,
    }),
  );
  const { data: newCommit } = await apiCall(() =>
    octokit.rest.git.createCommit({
      owner,
      repo,
      message: opts.message,
      tree: newTree.sha,
      parents: headSha ? [headSha] : [],
    }),
  );
  const commitUrl = newCommit.html_url || `https://github.com/${owner}/${repo}/commit/${newCommit.sha}`;
  try {
    if (branchExists) {
      await apiCall(() =>
        octokit.rest.git.updateRef({ owner, repo, ref: `heads/${branch}`, sha: newCommit.sha, force: false }),
      );
    } else {
      await apiCall(() =>
        octokit.rest.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha: newCommit.sha }),
      );
    }
  } catch (err) {
    if (errorStatus(err) === 422) {
      // L-R2-7: the two ref calls fail for different reasons — a 422 on
      // updateRef means the branch moved (non-fast-forward), a 422 on
      // createRef means the new branch could not be created (invalid
      // branch name, or the repo disallows it). The old code reported
      // both as "the branch moved", which is false for createRef.
      if (branchExists) {
        throw new Error(
          `Push rejected: the ${branch} branch moved since the push started (non-fast-forward). Pull the latest changes and push again.`,
        );
      }
      throw new Error(
        `Push rejected: GitHub could not create the ${branch} branch (HTTP 422) — check the branch name is valid and the repo allows new branches.`,
      );
    }
    throw err;
  }
  return { repoUrl, commitSha: newCommit.sha, commitUrl, branch, filesPushed: tree.length, skipped };
}

/** Collect a project directory into pushable files (≤500 files, ≤1 MB
 * each, ≤32 MB total). RAM S08 (R06-1): stat-first — a file over the
 * per-file cap is skipped WITHOUT being read (the old code buffered
 * it whole, then discarded it) — and only paths+sizes are retained;
 * contents are read one at a time at blob-upload time in
 * pushFilesToGitHub. Files past the total budget are skipped and
 * reported in `skipped[]`, same shape as the 500-file cap; smaller
 * files later in the walk that still fit are still collected. */
export async function collectProjectDir(dir: string): Promise<{ files: PushFileInput[]; skipped: string[] }> {
  const files: PushFileInput[] = [];
  const skipped: string[] = [];
  // Paths already reported in `skipped` for a size/budget reason, so
  // the 500-file-cap remainder count below does not double-count them.
  const sizeSkippedPaths = new Set<string>();
  let totalBytes = 0;
  const skipDirs = new Set(['.git', 'node_modules', '.nexus_sticky_key.json', '.aws', '.docker', '.kube', '.ssh', '.gnupg', '.azure']);
  // M-s09: the 500-file cap used to stop the walk with no record — a
  // >500-file project deployed incomplete with a success message. The
  // walk now notes where the cap stopped (capHitAt) and, after the
  // walk, counts the pushable files that were left out so the drop is
  // reported in `skipped` like every other drop reason.
  let capHit = false;
  let capHitAt = '';
  function noteCapHit(rel: string): void {
    if (!capHit) {
      capHit = true;
      capHitAt = rel;
    }
  }
  const realRoot = canonicalizePath(dir);
  async function walk(current: string, rel: string) {
    if (capHit) return;
    if (files.length >= 500) {
      noteCapHit(rel);
      return;
    }
    // Pass3 C10-M6: a parent swapped for a symlink mid-walk must
    // not let readdir descend outside the project.
    const realCurrent = canonicalizePath(current);
    if (realCurrent !== realRoot && !realCurrent.startsWith(realRoot + path.sep)) {
      skipped.push(`${rel || '.'} (symlink skipped)`);
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      // B10-L9: one unreadable directory must not abort the collect.
      skipped.push(`${rel || '.'} (unreadable directory)`);
      return;
    }
    for (const entry of entries) {
      // L5-cap: re-check the 500-file cap INSIDE the walk loop — the
      // entry-only check above let one readdir batch push far past 500.
      if (files.length >= 500) {
        noteCapHit(rel);
        return;
      }
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      const abs = path.join(current, entry.name);
      // R1 M1: firebase.js / firebase.ts embed the project's plaintext
      // Firebase apiKey (H40) — the same files downloads, backups,
      // snapshots and clones already exclude. They are skipped here so
      // a Firebase-wired project deploys without them, and the push
      // guard in sanitizeRepoPath above is the backstop for files
      // handed to pushFilesToGitHub directly. The files stay in the
      // project dir and are still served at runtime.
      if (isArchiveExcludedBasename(entry.name)) {
        skipped.push(`${relPath} (excluded: carries key material)`);
        continue;
      }
      if (entry.isSymbolicLink()) {
        // B10-L9: report dropped symlinks instead of silent loss.
        skipped.push(`${relPath} (symlink skipped)`);
        continue;
      }
      if (entry.name === '.gitmodules') {
        skipped.push(`${relPath} (submodules are not collected)`);
        continue;
      }
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) await walk(abs, relPath);
      } else if (entry.isFile()) {
        if (entry.name === '.DS_Store') continue;
        // R-LOW-8: the skip list used to apply to directories only — a
        // FILE named e.g. .nexus_sticky_key.json was pushed to the repo.
        if (skipDirs.has(entry.name)) {
          skipped.push(`${relPath} (skipped)`);
          continue;
        }
        // Stat BEFORE any read: an oversize file is never buffered.
        let size: number;
        let fileMode: '100644' | '100755' = '100644';
        try {
          const st = await fs.stat(abs);
          size = st.size;
          // Pass3 C10-L9: preserve the executable bit.
          if ((st.mode & 0o111) !== 0) fileMode = '100755';
        } catch {
          skipped.push(`${relPath} (unreadable)`);
          sizeSkippedPaths.add(relPath);
          continue;
        }
        if (size > COLLECT_MAX_FILE_BYTES) {
          skipped.push(`${relPath} (>1 MB)`);
          sizeSkippedPaths.add(relPath);
          continue;
        }
        if (size <= 1024) {
          // B10-L9: LFS pointer files must not be pushed over real
          // content; detect the pointer header on small files.
          try {
            const head = await fs.readFile(abs, 'utf-8');
            if (head.startsWith('version https://git-lfs.github.com/spec/')) {
              skipped.push(`${relPath} (Git LFS pointer, content not collected)`);
              continue;
            }
          } catch { /* unreadable handled by stat path above */ }
        }
        // Pass3 C10-L9: key-material files are detected at collect
        // (one bounded buffer at a time) so they neither consume
        // the deploy budget nor reach the upload scan as surprises.
        // Binary-extension files keep the upload-time scan only.
        const ext = entry.name.split('.').pop()?.toLowerCase() || '';
        if (!BINARY_EXTENSIONS.has(ext)) {
          const probe = await readLazyUploadFile(abs, dir);
          if ('buf' in probe && containsKeyMaterialBytes(probe.buf)) {
            skipped.push(`${relPath} (contains key material)`);
            continue;
          }
        }
        if (totalBytes + size > COLLECT_MAX_TOTAL_BYTES) {
          skipped.push(`${relPath} (over ${String(COLLECT_MAX_TOTAL_BYTES / (1024 * 1024))} MB deploy budget)`);
          sizeSkippedPaths.add(relPath);
          continue;
        }
        totalBytes += size;
        // Lazy: path + size only. Binary sniffing happens at upload
        // time on the one buffer read there.
        files.push({ repoPath: relPath, sourcePath: abs, sizeBytes: size, sourceRoot: dir, mode: fileMode });
      }
    }
  }
  await walk(dir, '');
  if (capHit) {
    // Exact remainder count (readdir + stat only, no file reads):
    // every pushable file the capped walk never reached, excluding
    // files already pushed and files already reported in `skipped`
    // for another reason (>1 MB, key material). A failed count still
    // records the drop — just without the number.
    let remaining: number | null = null;
    try {
      const pushed = new Set(files.map((f) => f.repoPath));
      let count = 0;
      async function countUnpushed(current: string, rel: string): Promise<void> {
        const entries = await fs.readdir(current, { withFileTypes: true });
        for (const entry of entries) {
          const relPath = rel ? `${rel}/${entry.name}` : entry.name;
          if (isArchiveExcludedBasename(entry.name)) continue;
          if (entry.isDirectory()) {
            if (!skipDirs.has(entry.name)) await countUnpushed(path.join(current, entry.name), relPath);
          } else if (entry.isFile()) {
            if (entry.name === '.DS_Store' || skipDirs.has(entry.name)) continue;
            if (pushed.has(relPath)) continue;
            if (sizeSkippedPaths.has(relPath)) continue;
            const st = await fs.stat(path.join(current, entry.name));
            if (st.size > COLLECT_MAX_FILE_BYTES) continue;
            count++;
          }
        }
      }
      await countUnpushed(dir, '');
      remaining = count;
    } catch {
      remaining = null;
    }
    skipped.push(
      remaining !== null
        ? `${capHitAt || '.'} (over 500-file cap — ${remaining} more file(s) not pushed)`
        : `${capHitAt || '.'} (over 500-file cap — remaining files not pushed)`,
    );
  }
  return { files, skipped };
}
