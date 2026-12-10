// GitHub App installation tokens, minted through the browser worker.
//
// Live failure 2026-12-10 ~21:48: repo-work on a PRIVATE repo
// (faridahmed6682-bussiness/shaadi-mubarak) failed at github_import with
// `fatal: could not read Username for 'https://github.com'` — a bare
// `git clone` over HTTPS, no credentials, no terminal on Render.
// execGithubImport already authenticates via a stored pairing token
// (S19 F2), but a pairing with no stored OAuth/PAT gets an empty token
// and the clone goes out bare. The Nexus Agent GitHub App is installed
// on the owner's repos, and the browser worker can mint a short-lived
// installation access token for it (POST /api/github/installation-token,
// x-api-key auth) — this module is the server-side caller of that mint.
//
// The token is NEVER logged and NEVER appears in an error message: the
// mint functions throw errors that name the failure, not the token.
// Callers must still scrub the minted token out of any downstream
// error text (same S19 F2 backstop as the stored token).
//
// Minting is intentionally NOT per-pairing-gated: the minted token is
// scoped to the owner's GitHub App installations (the repos the Nexus
// Agent App is installed on), not to any one browser pairing — any
// pairing that can name the owner gets a token for that owner's
// installation. The pairing boundary lives in the stored-token path
// (resolveGitHubToken), not here.
import { getWorkerConfig, workerFetchWithFallback } from './browserWorker.ts';

/** Per-call budget for the worker round-trips (list + mint). */
const WORKER_TIMEOUT_MS = 10_000;
/** Worker error detail is capped before it is embedded in a message. */
const MAX_WORKER_ERROR_CHARS = 200;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** Message text for a caught worker failure, capped so a huge body
 * can never inflate an error (and never carry a token — the mint
 * responses that fail carry no token). */
function workerErrText(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : 'Unknown error';
  return raw.slice(0, MAX_WORKER_ERROR_CHARS);
}

/** The `error` field of a worker `{ ok: false, error }` body, capped. */
function workerBodyError(body: unknown): string {
  if (!isRecord(body)) return '';
  const detail = body.error;
  return typeof detail === 'string' ? detail.slice(0, MAX_WORKER_ERROR_CHARS) : '';
}

interface InstallationRecord {
  installationId: number;
  accountLogin?: string;
}

/** Narrow the worker's installations list. The worker records each
 * installation as `{ installationId, account: { login }, repositories,
 * status, ... }` from its GitHub webhook events; tolerate the GitHub
 * API shape `{ id, account: { login } }` too. */
function parseInstallations(body: unknown): InstallationRecord[] {
  if (!isRecord(body)) return [];
  const list: unknown = body.installations;
  if (!Array.isArray(list)) return [];
  const out: InstallationRecord[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const rawId: unknown = item.installationId ?? item.id;
    const id = typeof rawId === 'number' ? rawId : parseInt(String(rawId ?? ''), 10);
    if (!Number.isInteger(id) || id <= 0) continue;
    const account: unknown = item.account;
    const login = isRecord(account) && typeof account.login === 'string' ? account.login : undefined;
    out.push({ installationId: id, accountLogin: login });
  }
  return out;
}

/** Resolve the GitHub App installation id for a repo owner.
 * (1) `GITHUB_APP_INSTALLATION_ID` env when set (digits only — a
 * bare parseInt would silently accept `184892800abc` as 184892800);
 * (2) the worker's recorded installations — the one whose account
 * login matches the owner (case-insensitive), or the only one when
 * exactly one exists AND its account login is unknown (a single
 * installation whose login is known but does not match the owner is
 * NOT used — it belongs to someone else); (3) otherwise a clear
 * error. An empty installations list does NOT mean nothing is
 * installed — the worker records installations from webhook events
 * only, and its state file is ephemeral — so the error says to check
 * the install / set the env id instead of claiming the App is
 * absent. */
export async function resolveGitHubAppInstallationId(owner: string): Promise<number> {
  const envIdRaw = (process.env.GITHUB_APP_INSTALLATION_ID || '').trim();
  const envId = /^\d+$/.test(envIdRaw) ? Number(envIdRaw) : NaN;
  if (Number.isInteger(envId) && envId > 0) return envId;
  const cfg = getWorkerConfig();
  if (!cfg) {
    throw new Error(
      'No GitHub App installation id is configured and the browser worker is not configured (BROWSER_WORKER_URL / BROWSER_WORKER_KEY), so no installation token can be minted. Set GITHUB_APP_INSTALLATION_ID or configure the browser worker.',
    );
  }
  let body: unknown;
  try {
    ({ body } = await workerFetchWithFallback(cfg, '/api/github/installations', {}, WORKER_TIMEOUT_MS));
  } catch (err: unknown) {
    throw new Error(`Could not list GitHub App installations from the browser worker: ${workerErrText(err)}`);
  }
  if (!isRecord(body) || body.ok === false) {
    const detail = workerBodyError(body);
    throw new Error(
      `Could not list GitHub App installations from the browser worker${detail ? `: ${detail}` : '.'}`,
    );
  }
  const installations = parseInstallations(body);
  const match = installations.find(
    (i) => i.accountLogin !== undefined && i.accountLogin.toLowerCase() === owner.toLowerCase(),
  );
  if (match) return match.installationId;
  // The single-installation shortcut applies ONLY when the one
  // recorded installation's owner is unknown: when its login is known
  // and does not match, it belongs to someone else and must not be
  // used for this owner.
  if (installations.length === 1 && installations[0].accountLogin === undefined) {
    return installations[0].installationId;
  }
  if (installations.length === 0) {
    throw new Error(
      `No GitHub App installation is recorded for ${owner}. Make sure the Nexus Agent GitHub App is installed on ${owner}'s repositories, or set GITHUB_APP_INSTALLATION_ID to the installation id.`,
    );
  }
  if (installations.length === 1) {
    throw new Error(
      `The only recorded GitHub App installation belongs to ${installations[0].accountLogin}, not ${owner}. Set GITHUB_APP_INSTALLATION_ID to the installation id for ${owner}.`,
    );
  }
  throw new Error(
    `Several GitHub App installations are recorded but none matches ${owner}. Set GITHUB_APP_INSTALLATION_ID to the installation id for ${owner}.`,
  );
}

/** Mint a short-lived GitHub App installation access token for the
 * installation covering `owner`'s repos. The token is scoped to the
 * repos the App is installed on and expires within ~1 hour
 * (GitHub-set). Never logged; callers must scrub it from errors. */
export async function mintGitHubAppInstallationToken(owner: string): Promise<string> {
  const installationId = await resolveGitHubAppInstallationId(owner);
  const cfg = getWorkerConfig();
  if (!cfg) {
    // Reachable only when the id came from the env: resolving it needs
    // no worker, but minting does.
    throw new Error(
      'The browser worker is not configured (BROWSER_WORKER_URL / BROWSER_WORKER_KEY), so no GitHub App installation token can be minted.',
    );
  }
  let body: unknown;
  try {
    ({ body } = await workerFetchWithFallback(
      cfg,
      '/api/github/installation-token',
      { method: 'POST', body: JSON.stringify({ installationId }) },
      WORKER_TIMEOUT_MS,
    ));
  } catch (err: unknown) {
    throw new Error(
      `Could not mint a GitHub App installation token for installation ${String(installationId)}: ${workerErrText(err)}`,
    );
  }
  if (!isRecord(body) || body.ok === false || typeof body.token !== 'string' || !body.token) {
    const detail = workerBodyError(body);
    throw new Error(
      `Could not mint a GitHub App installation token for installation ${String(installationId)}${detail ? `: ${detail}` : '.'}`,
    );
  }
  return body.token;
}
