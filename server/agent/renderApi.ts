// Render REST API client — fully-auto deploy per repo (Feature A).
//
// The Render API does NOT expose deploy hook URLs (dashboard-only), so
// Feature A never stores a hook URL: it stores the Render serviceId per
// repo (see deployService.ts) and triggers deploys with
// POST /v1/services/{serviceId}/deploys. Creating a service starts its
// first deploy automatically (the create response carries deployId).
//
// All calls: Authorization: Bearer <key>, Accept: application/json,
// 30 s timeout. Errors surface the HTTP status + first 200 chars of the
// body — never a fake success. The Render API key is never logged.
//
// `fetchFn` is injectable so tests can stub Render without touching the
// network (see server/agent/__tests__/test-render-auto-deploy.ts); it
// defaults to the global fetch, evaluated at call time.

import { scrubKeyMaterial } from './keyScrub.ts';
import { readCappedBodyText } from './cappedBody.ts';

const RENDER_API_BASE = 'https://api.render.com/v1';
const TIMEOUT_MS = 30_000;

export type RenderFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface RenderService {
  id: string;
  url?: string;
}

export interface RenderCreateResult {
  service: RenderService;
  deployId?: string;
  /** R2-P2-S10-L8: true when a 409 re-attached to a service another
   * deploy just created (its first deploy may still be running).
   * `deployId` then carries that in-flight deploy when it could be
   * read, so the caller polls it instead of triggering a second
   * deploy over it; with no deployId the caller must not trigger
   * blindly either. */
  reattached?: boolean;
}

export interface RenderTriggerResult {
  deployId?: string;
}

/** Narrow an `unknown` JSON value to a string-keyed record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Read a string field off an `unknown` JSON value; `undefined` otherwise. */
function stringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const v = value[key];
  return typeof v === 'string' ? v : undefined;
}

/** Auth + accept headers, plus any plain-object headers the caller passed
 * (Content-Type for POSTs). Headers/array forms are ignored — no caller
 * uses them. */
function renderHeaders(apiKey: string, extra: HeadersInit | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
  };
  if (extra && typeof extra === 'object' && !Array.isArray(extra) && !(extra instanceof Headers)) {
    for (const [k, v] of Object.entries(extra)) headers[k] = v;
  }
  return headers;
}

async function renderRequest(
  apiKey: string,
  path: string,
  init: RequestInit,
  fetchFn: RenderFetch,
  opts?: { allowNonJson?: boolean },
): Promise<unknown> {
  const res = await fetchFn(`${RENDER_API_BASE}${path}`, {
    ...init,
    redirect: 'error', // Audit5: Bearer credential must never ride a redirect
    headers: renderHeaders(apiKey, init.headers),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const { text } = await readCappedBodyText(res, 256 * 1024);
  if (!res.ok) {
    throw new Error(`Render API ${path} failed (HTTP ${String(res.status)}): ${scrubKeyMaterial(text).slice(0, 200)}`);
  }
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // R2-P2-S10-L9: a non-JSON 200 used to parse as {} — for the
    // service list that read as "zero services", so the caller
    // created a duplicate: the exact outcome the throw-on-list-
    // failure rule exists to prevent, reached via garbage instead of
    // an error status. Treat it as a failure. Only the deploy
    // trigger opts out: there the deploy may genuinely have started,
    // and "started, untracked" beats a fake failure.
    if (opts?.allowNonJson) return {};
    throw new Error(`Render API ${path} returned a non-JSON response (HTTP ${String(res.status)}) — refusing to guess from it. Try again.`);
  }
}

/**
 * Workspace (owner) id for the API key: GET /v1/owners, first user owner.
 * RENDER_OWNER_ID may pin the workspace — but it is VERIFIED against
 * /owners (R3-L3): the old code returned the env value unchecked, so a
 * team workspace id (tea-…) or a stale id from another account silently
 * defeated the user-workspace guard below and deployed into that
 * workspace. An env id that is not a `user`-type owner in this key's
 * list now fails loudly instead.
 */
export async function getOwnerId(apiKey: string, fetchFn: RenderFetch = globalThis.fetch): Promise<string> {
  const envOwner = (process.env.RENDER_OWNER_ID || '').trim();
  const body = await renderRequest(apiKey, '/owners', { method: 'GET' }, fetchFn);
  // Real shape (Render OpenAPI / Pulumi SDK): GET /v1/owners returns a
  // TOP-LEVEL ARRAY of { owner: { id, type, ... }, cursor } — there is no
  // `owners` property and no flat item. The old code parsed body.owners,
  // so it always threw and no first deploy could ever be created without
  // RENDER_OWNER_ID set. (A record with an `items` array is accepted too,
  // defensively — some SDKs surface the list that way.)
  const items: unknown[] = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body.items)
      ? (body.items as unknown[])
      : [];
  const owners = items
    .map((item) => (isRecord(item) ? item.owner : undefined))
    .filter((o): o is Record<string, unknown> => isRecord(o));
  if (envOwner) {
    // R3-L3: verify the pinned id instead of returning it unchecked.
    const pinned = owners.find((o) => stringField(o, 'id') === envOwner);
    if (!pinned) {
      throw new Error(`RENDER_OWNER_ID "${envOwner}" was not found among the workspaces for this Render API key — check the id or unset it to use the user workspace.`);
    }
    if (stringField(pinned, 'type') !== 'user') {
      throw new Error(`RENDER_OWNER_ID "${envOwner}" is a ${stringField(pinned, 'type') || 'non-user'} workspace, not a user workspace — deploys must go to a user workspace. Unset it or set it to a user workspace id.`);
    }
    return envOwner;
  }
  const userOwner = owners.find((o) => stringField(o, 'type') === 'user');
  const id = userOwner ? stringField(userOwner, 'id') : undefined;
  if (id) return id;
  // No user workspace found: fail loudly instead of silently deploying
  // into whichever team workspace happens to be listed first.
  throw new Error('Render API /owners returned no user workspace — set RENDER_OWNER_ID to the workspace id.');
}

/**
 * Create a static site for a repo. Response contains the service (id +
 * serviceDetails.url) and deployId — creating the service starts its
 * first deploy automatically. `autoDeployTrigger: "off"` so the GitHub
 * push does not ALSO trigger a deploy; deploys are triggered explicitly
 * per Deploy click via triggerServiceDeploy.
 */
export async function createStaticSite(
  apiKey: string,
  opts: { name: string; repoUrl: string; branch: string },
  fetchFn: RenderFetch = globalThis.fetch,
): Promise<RenderCreateResult> {
  const ownerId = await getOwnerId(apiKey, fetchFn);
  let body: unknown;
  try {
    body = await renderRequest(
      apiKey,
      '/services',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'static_site',
          name: opts.name,
          ownerId,
          repo: opts.repoUrl,
          branch: opts.branch,
          autoDeployTrigger: 'off',
          serviceDetails: {
            buildCommand: "echo 'static site - nothing to build'",
            publishPath: '.',
          },
        }),
      },
      fetchFn,
    );
  } catch (err) {
    // R1 S02 M3: a 409 means a Render service with this name already
    // exists (names are unique per workspace) — the generic
    // "Render API /services failed (HTTP 409)" told the user nothing
    // actionable.
    const msg = err instanceof Error ? err.message : String(err);
    if (/HTTP 409/.test(msg)) {
      // R2-P1-S10-L4: a 409 does NOT always mean "rename the repo".
      // Two pairings deploying the same repo at the same moment both
      // pass the per-pairing guard, both find no service, and both
      // create — the loser 409s on the service the winner created a
      // fraction of a second earlier. Re-list once: if the service is
      // there now (same name + repo + branch), re-attach to it and let
      // the caller trigger it, instead of telling the user to rename a
      // repo that is already theirs. Only when the re-list still finds
      // nothing does the rename-the-repo advice stand. (A re-list
      // failure of its own propagates — it already says "try again"
      // instead of guessing.)
      let reattached = await findRenderServiceByName(apiKey, opts.name, { repoUrl: opts.repoUrl, branch: opts.branch }, fetchFn);
      // R2-P3-S10-L1: the just-created service may not be visible in
      // the list yet — re-list with growing delays before the
      // rename-the-repo advice is allowed to stand. (An incomplete
      // pagination-capped list now throws inside listRenderServices
      // instead of reading as "absent", so the advice can no longer
      // be produced by a truncated list either.)
      for (const delayMs of [500, 1500]) {
        if (reattached) break;
        await new Promise((r) => setTimeout(r, delayMs));
        reattached = await findRenderServiceByName(apiKey, opts.name, { repoUrl: opts.repoUrl, branch: opts.branch }, fetchFn);
      }
      if (reattached) {
        // R2-P2-S10-L8: adopt the winner's in-flight first deploy
        // instead of letting the caller trigger a second deploy over
        // it (Render supersedes the first — two deploys, one wasted,
        // exactly what the in-flight guard prevents within a pairing).
        const latest = await getLatestRenderDeploy(apiKey, reattached.id, fetchFn);
        const inFlight = latest !== null && !TERMINAL_RENDER_DEPLOY_STATUSES.has(latest.status);
        return {
          service: reattached,
          deployId: inFlight ? latest.id : undefined,
          // Only flag reattached when a deploy may still be running
          // (in-flight, or unreadable). A terminal latest deploy
          // means nothing is running — the caller triggers normally
          // to publish its own commit.
          reattached: latest === null || inFlight,
        };
      }
      throw new Error(
        `A Render service named "${opts.name}" already exists — rename the repo or delete/rename the existing service on the Render dashboard, then deploy again. (Render API returned 409.)`,
      );
    }
    throw err;
  }
  const service = isRecord(body) ? body.service : undefined;
  const serviceId = stringField(service, 'id');
  if (!serviceId) {
    throw new Error('Render API create service returned no service id.');
  }
  const details = isRecord(service) ? service.serviceDetails : undefined;
  const deploy = isRecord(body) ? body.deploy : undefined;
  return {
    service: { id: serviceId, url: stringField(details, 'url') },
    deployId: stringField(deploy, 'id') || stringField(body, 'deployId') || undefined,
  };
}

/**
 * Trigger a deploy for an existing service. commitId is the pushed commit
 * SHA — omit it when the push did not return one. Returns the new
 * deploy id when the API provides one.
 */
export async function triggerServiceDeploy(
  apiKey: string,
  serviceId: string,
  commitId?: string,
  fetchFn: RenderFetch = globalThis.fetch,
): Promise<RenderTriggerResult> {
  const body = await renderRequest(
    apiKey,
    `/services/${encodeURIComponent(serviceId)}/deploys`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(commitId ? { commitId } : {}),
    },
    fetchFn,
    { allowNonJson: true },
  );
  const deploy = isRecord(body) ? body.deploy : undefined;
  return { deployId: stringField(deploy, 'id') || stringField(body, 'id') || undefined };
}

/**
 * R2-H10: verify a stored Render service still exists before reusing it.
 * A service deleted on the Render dashboard (or on another account) used
 * to be re-triggered forever — every deploy failed at the trigger call
 * with no recovery. Three states, because a transient API failure must
 * NOT be treated as "service gone" (that would delete a good record and
 * create a duplicate service):
 *   'exists'  — GET 200 (service + url when the API returns one),
 *   'missing' — GET 404 (service is gone; drop the record, re-create),
 *   'unknown' — any other failure (caller reuses the stored service and
 *               lets the trigger call fail loudly if it is really gone).
 */
export async function checkRenderService(
  apiKey: string,
  serviceId: string,
  fetchFn: RenderFetch = globalThis.fetch,
): Promise<{ state: 'exists' | 'missing' | 'unknown'; service?: RenderService; name?: string; repo?: string; branch?: string }> {
  let res: Response;
  try {
    res = await fetchFn(`${RENDER_API_BASE}/services/${encodeURIComponent(serviceId)}`, {
      redirect: 'error', // Audit5: Bearer credential must never ride a redirect
      headers: renderHeaders(apiKey, undefined),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { state: 'unknown' };
  }
  if (res.status === 404) return { state: 'missing' };
  if (!res.ok) return { state: 'unknown' };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    // R2-P2-S10-L9: an unparseable 200 is not proof the service
    // exists with this repo/branch — the old code returned 'exists'
    // with no repo/branch and the reuse path triggered the stored
    // service unverified. Shape-less means unknown.
    return { state: 'unknown' };
  }
  const service = isRecord(body) ? body.service : undefined;
  if (!isRecord(service) || !stringField(service, 'id')) return { state: 'unknown' };
  const details = isRecord(service) ? service.serviceDetails : undefined;
  return {
    state: 'exists',
    service: { id: stringField(service, 'id') || serviceId, url: stringField(details, 'url') },
    name: stringField(service, 'name'),
    // L-R2-2: the reuse path must be able to re-validate the stored
    // record against the service's actual repo/branch — a poisoned
    // record used to be trusted on existence alone.
    repo: stringField(service, 'repo'),
    branch: stringField(service, 'branch'),
  };
}

/**
 * R2-H11: list Render services (GET /v1/services) so a deploy can
 * re-attach to a service created by an earlier deploy whose record was
 * lost (create-before-store orphan, data/ wiped on a redeploy). The list
 * response is a top-level array of { cursor, service } pairs (Render's
 * pagination doc: the cursor is a sibling of the service, not a member
 * of it; some SDKs surface the service object directly — both shapes
 * are accepted). Only the fields the caller needs are kept.
 */
export interface RenderListedService {
  id: string;
  name?: string;
  type?: string;
  url?: string;
  /** Linked repo URL (Render service.repo) — the re-attach disambiguator. */
  repo?: string;
  /** Linked branch (Render service.branch). */
  branch?: string;
}

export async function listRenderServices(
  apiKey: string,
  fetchFn: RenderFetch = globalThis.fetch,
): Promise<RenderListedService[]> {
  // R1 S02 L1: the old code fetched one page of 100 and stopped — a
  // workspace with more services could miss the one to re-attach. The
  // list response carries a `cursor` for the next page; follow it.
  // R2-P3-S10-L1: the cap is 50 pages (5000 services) and hitting it
  // with a cursor still outstanding THROWS — a truncated list must
  // never read as "service absent" (that produced duplicate creates
  // and misleading rename-the-repo advice for the user's own
  // service past the old 10-page cap). The FIRST request is exactly
  // /services?limit=100, as before, so existing stubs still match.
  const MAX_PAGES = 50;
  const out: RenderListedService[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = cursor ? `/services?limit=100&cursor=${encodeURIComponent(cursor)}` : '/services?limit=100';
    const body = await renderRequest(apiKey, query, { method: 'GET' }, fetchFn);
    // R2-P2-S10-L9: a shape-less 200 ({} / empty body) is NOT an
    // empty workspace — reading it as zero services made the caller
    // create a duplicate. Only a real array (or {items:[...]}) is a
    // list; anything else throws like a list failure (S10-M1).
    if (!Array.isArray(body) && !(isRecord(body) && Array.isArray(body.items))) {
      throw new Error('Render API /services returned an unexpected response shape — refusing to treat it as an empty service list. Try again.');
    }
    const items: unknown[] = Array.isArray(body)
      ? body
      : (body as { items: unknown[] }).items;
    for (const item of items) {
      const service = isRecord(item) && isRecord(item.service) ? item.service : isRecord(item) ? item : undefined;
      if (!service) continue;
      const id = stringField(service, 'id');
      if (!id) continue;
      const details = isRecord(service.serviceDetails) ? service.serviceDetails : undefined;
      out.push({
        id,
        name: stringField(service, 'name'),
        type: stringField(service, 'type'),
        url: stringField(details, 'url'),
        // R1 S02 H1: the list parser used to discard repo/branch, so
        // re-attach could only match by name.
        repo: stringField(service, 'repo'),
        branch: stringField(service, 'branch'),
      });
    }
    // R2 S02 M-R2-1: the R1 L1 fix read the next-page cursor from
    // `body.cursor`, but Render's list responses are a TOP-LEVEL ARRAY
    // of { cursor, service } pairs — the cursor is a per-item SIBLING
    // of the service, never a member of the body — so it was always
    // undefined and pagination never advanced past page 1. Take the
    // cursor from the LAST item of the page (Render's pagination doc:
    // the next page uses "the cursor of the last resource returned in
    // the previous response"). The `body.cursor` read survives only
    // for the hypothetical { items, cursor } record shape.
    const lastItem = items.length > 0 ? items[items.length - 1] : undefined;
    const next =
      stringField(lastItem, 'cursor') ??
      (!Array.isArray(body) && isRecord(body) ? stringField(body, 'cursor') : undefined);
    if (!next) { cursor = undefined; break; }
    cursor = next;
  }
  if (cursor) {
    throw new Error(`Render API /services list is incomplete — more than ${String(MAX_PAGES * 100)} services and the list did not end; refusing to treat a truncated list as complete. Try again.`);
  }
  return out;
}

/** Normalise a repo reference for comparison: `https://github.com/
 * Alice/Shop.git`, `git@github.com:alice/shop`, `github.com/alice/shop`
 * and `alice/shop` all mean the same repo. Case-insensitive; a
 * trailing `.git` or `/` is ignored. */
export function normalizeRepoRef(value: string): string {
  // R2 S02 L-R2-1: strip trailing slashes BEFORE '.git' — the old
  // order left 'https://github.com/alice/shop.git/' as 'alice/shop.git'
  // (a re-attach mismatch for the same repo).
  const v = value.trim().toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '');
  const ssh = v.match(/^git@[^:]+:(.+)$/);
  if (ssh) return ssh[1];
  const url = v.match(/^https?:\/\/[^/]+\/(.+)$/);
  if (url) return url[1];
  return v.replace(/^github\.com\//, '');
}

/** R2-H11 + R1 S02 H1: the stored-service record is gone — find the
 * service the earlier deploy created instead of creating a duplicate.
 * Name alone is NOT enough: two repos with the same name (different
 * owners/pairings) share a Render service name, and matching by name
 * only re-attached to the wrong service. The match requires the name +
 * static_site + the linked repo (normalised: scheme/host, trailing
 * .git and case are ignored) + the branch when the caller provides
 * one and the listed service carries one. No match returns null and
 * the caller creates a fresh service. A LIST failure THROWS (S10-M1)
 * instead of returning null: a swallowed list error used to be read as
 * "no service exists", so the caller created a duplicate service (or
 * hit a misleading 409 on the same derived name) on a transient Render
 * error — the same guess R4-F7 refuses for the per-service check
 * below. The same throw rule applies there: when a name-matching
 * candidate cannot be verified after one retry, this THROWS instead of
 * returning null, so the caller never creates a duplicate service on
 * a guess.
 *
 * `name` may be a list of candidate names, tried in order with a
 * SINGLE list fetch: the caller passes the current (owner-qualified)
 * name first and the legacy unqualified name second (R2 S02 M-R2-3),
 * so services created before owner-qualification still re-attach. */
export async function findRenderServiceByName(
  apiKey: string,
  name: string | string[],
  optsOrFetch?: RenderFetch | { repoUrl?: string; branch?: string },
  fetchFnArg?: RenderFetch,
): Promise<{ id: string; url?: string } | null> {
  const opts = typeof optsOrFetch === 'function' ? undefined : optsOrFetch;
  const fetchFn = typeof optsOrFetch === 'function' ? optsOrFetch : (fetchFnArg ?? globalThis.fetch);
  const names = Array.isArray(name) ? name : [name];
  let services: RenderListedService[];
  try {
    services = await listRenderServices(apiKey, fetchFn);
  } catch (err) {
    // S10-M1: a list failure is NOT "no service exists" — returning null
    // here made the caller create a duplicate service (or 409 on the
    // same derived name) on a transient Render error. Throw so the
    // deploy ends in an error job ("try again") instead of creating on
    // a guess, the same rule R4-F7 applies to the verify below.
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not list Render services to check for an existing service (the Render API did not answer: ${detail}) — refusing to create a possible duplicate service. Try Deploy again.`);
  }
  const wantedRepo = opts?.repoUrl ? normalizeRepoRef(opts.repoUrl) : undefined;
  const wantedBranch = opts?.branch;
  for (const candidate of names) {
    for (const s of services) {
      // R3-L2: Render service names are matched case-insensitively —
      // repo identity is case-insensitive while the old exact compare
      // missed a re-attach on owner/repo case alone.
      if ((s.name ?? '').toLowerCase() !== candidate.toLowerCase()) continue;
      if (s.type !== undefined && s.type !== 'static_site') continue;
      // R1 S02 H1: a listed service that carries a repo for a DIFFERENT
      // repo is never matched — the caller creates fresh instead.
      if (wantedRepo && s.repo && normalizeRepoRef(s.repo) !== wantedRepo) continue;
      if (wantedBranch && s.branch && s.branch !== wantedBranch) continue;
      // L-R2-3: a listed service with NO repo field must NOT fall back
      // to name-only matching (that was the R1 H1 failure mode, kept as
      // "legacy tolerance"). When the wanted repo is known, verify the
      // candidate with GET /v1/services/{id} first and re-attach only
      // when the check confirms the repo (and branch, when it reports
      // one). A check that cannot confirm the repo is a miss, not a
      // match — the caller creates fresh instead.
      //
      // R4-F7: a check that comes back 'unknown' (transient Render API
      // failure) is NOT a miss — treating it as one created a duplicate
      // service, the exact outcome re-attach exists to prevent. Retry
      // once; if the service still cannot be verified, refuse to
      // create a duplicate and fail loudly so the deploy ends in an
      // error job ("try again") instead of a second service.
      // R2-P2-S10-L9: branch confirmation is required too — a
      // candidate whose branch is absent (list and check both omit
      // it) used to match on repo alone, so a same-repo service on a
      // different branch could be re-attached and triggered. Verify
      // whenever the repo OR the wanted branch is unconfirmed, and
      // require the check to confirm both.
      if ((wantedRepo && !s.repo) || (wantedBranch && !s.branch)) {
        let check = await checkRenderService(apiKey, s.id, fetchFn);
        if (check.state === 'unknown') check = await checkRenderService(apiKey, s.id, fetchFn);
        if (check.state === 'unknown') {
          throw new Error(`Could not verify the existing Render service "${candidate}" (the Render API did not answer) — refusing to create a possible duplicate service. Try Deploy again.`);
        }
        if (check.state !== 'exists') continue;
        if (wantedRepo && (!check.repo || normalizeRepoRef(check.repo) !== wantedRepo)) continue;
        if (wantedBranch && check.branch !== wantedBranch) continue;
      }
      return { id: s.id, url: s.url };
    }
  }
  return null;
}

/** Render deploy statuses after which no deploy is running anymore. */
export const TERMINAL_RENDER_DEPLOY_STATUSES = new Set([
  'live',
  'build_failed',
  'update_failed',
  'deactivated',
  'pre_deploy_failed',
  'canceled',
]);

/** R2-P2-S10-L8: the newest deploy for a service, or null when it
 * cannot be read (API error / shape-less body). Used to ADOPT an
 * in-flight deploy (409 re-attach, cross-pairing re-attach) instead
 * of triggering a second deploy over it. Never throws — an unreadable
 * answer leaves the caller's old behaviour in place. */
export async function getLatestRenderDeploy(
  apiKey: string,
  serviceId: string,
  fetchFn: RenderFetch = globalThis.fetch,
): Promise<{ id: string; status: string } | null> {
  try {
    const body = await renderRequest(
      apiKey,
      `/services/${encodeURIComponent(serviceId)}/deploys?limit=1`,
      { method: 'GET' },
      fetchFn,
    );
    const items: unknown[] = Array.isArray(body)
      ? body
      : isRecord(body) && Array.isArray(body.items)
        ? (body.items as unknown[])
        : [];
    const first = items[0];
    const deploy = isRecord(first) && isRecord(first.deploy) ? first.deploy : isRecord(first) ? first : undefined;
    const id = stringField(deploy, 'id');
    const status = stringField(deploy, 'status');
    if (!id || !status) return null;
    return { id, status };
  } catch {
    return null;
  }
}
