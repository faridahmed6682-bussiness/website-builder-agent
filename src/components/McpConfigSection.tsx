import React, { useEffect, useState } from 'react';
import { CheckCircle, AlertCircle, Loader2, ToggleLeft, ToggleRight, Github, Database, BookOpen, Brain, CreditCard, Bug, Search, Rocket, Sparkles } from 'lucide-react';
import { deriveRepoWorkBranchPreview, buildRepoWorkPrTitlePreview, isValidRepoWorkButtonRequest } from '../lib/repoWorkBranch';

// MCP servers section for the Keys tab (SecretsModal). One row per
// server from GET /api/mcp/config: name, one-line description,
// enabled toggle, status badge, and credential fields only where the
// server needs them.
//
// SECURITY: the API never returns a credential value — only
// `credentialsSet` booleans — and this UI never renders a stored
// token back. Credential inputs are entry-only: after a successful
// save the token field is cleared. GitHub has NO token field here:
// it uses the existing GitHub OAuth connection (status from
// /api/github/connection, connect via /api/github/oauth/start).
// Signed out, the section shows the sign-in note — the API 401s
// without a Google identity.

interface McpServerStatus {
  id: string;
  name: string;
  description: string;
  ownerOnly: boolean;
  enabled: boolean;
  credentialsSet: boolean;
  needsCredentials: boolean;
  /** GitHub only: repos write tools may touch (empty = none allowed). */
  allowedRepos?: string[];
  /** Supabase + Stripe only: true = writes allowed. */
  writeEnabled?: boolean;
  /** Credential fields this server accepts (field names + labels only
   * — never values). The form below renders from this, so a new
   * server needs no UI change. */
  credentialFields: Array<{ field: string; label: string; input: 'password' | 'text' }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined;
    out.push(entry);
  }
  return out;
}

function asCredentialField(value: unknown): { field: string; label: string; input: 'password' | 'text' } | null {
  if (!isRecord(value)) return null;
  const field = asString(value.field);
  const label = asString(value.label);
  const input = asString(value.input);
  if (!field || !label || (input !== 'password' && input !== 'text')) return null;
  return { field, label, input };
}

function asCredentialFields(value: unknown): Array<{ field: string; label: string; input: 'password' | 'text' }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ field: string; label: string; input: 'password' | 'text' }> = [];
  for (const entry of value) {
    const parsed = asCredentialField(entry);
    if (parsed) out.push(parsed);
  }
  return out;
}

function asMcpServer(value: unknown): McpServerStatus | null {
  if (!isRecord(value)) return null;
  const id = asString(value.id);
  const name = asString(value.name);
  const description = asString(value.description);
  const ownerOnly = asBoolean(value.ownerOnly);
  const enabled = asBoolean(value.enabled);
  const credentialsSet = asBoolean(value.credentialsSet);
  const needsCredentials = asBoolean(value.needsCredentials);
  if (!id || !name || !description || ownerOnly === undefined || enabled === undefined
    || credentialsSet === undefined || needsCredentials === undefined) return null;
  return {
    id,
    name,
    description,
    ownerOnly,
    enabled,
    credentialsSet,
    needsCredentials,
    ...(id === 'github' ? { allowedRepos: asStringArray(value.allowedRepos) ?? [] } : {}),
    ...(id === 'supabase' || id === 'stripe' || id === 'railway' ? { writeEnabled: asBoolean(value.writeEnabled) ?? false } : {}),
    credentialFields: asCredentialFields(value.credentialFields),
  };
}

async function parseJsonSafe(res: Response): Promise<unknown> {
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) return null;
  try {
    return (await res.json()) as unknown;
  } catch { return null; }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'Unknown error';
}

function serverIcon(id: string): React.ReactNode {
  if (id === 'github') return <Github className="w-4 h-4 text-slate-300" />;
  if (id === 'supabase') return <Database className="w-4 h-4 text-emerald-400" />;
  if (id === 'context7') return <BookOpen className="w-4 h-4 text-sky-400" />;
  if (id === 'stripe') return <CreditCard className="w-4 h-4 text-violet-400" />;
  if (id === 'sentry') return <Bug className="w-4 h-4 text-rose-400" />;
  if (id === 'search-console') return <Search className="w-4 h-4 text-amber-400" />;
  if (id === 'railway') return <Rocket className="w-4 h-4 text-teal-400" />;
  if (id === 'gemini-docs') return <Sparkles className="w-4 h-4 text-indigo-400" />;
  return <Brain className="w-4 h-4 text-violet-400" />;
}

export const McpConfigSection: React.FC<{
  signedIn: boolean;
  /** Part A — "Connect repo" button: dispatch an explicit repo-work
   * turn carrying structured { repo, issueNumber?, task } params.
   * Absent, the button is not offered. */
  onStartRepoWork?: (req: { repo: string; issueNumber?: number; task: string }) => void;
}> = ({ signedIn, onStartRepoWork }) => {
  const [servers, setServers] = useState<McpServerStatus[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // M9 (slice 26): saving state is tracked PER server id. A single
  // shared `savingId` could be cleared by a different server's save
  // settling first, re-enabling a still-saving server's controls
  // mid-flight and allowing a double-submit.
  const [savingIds, setSavingIds] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [githubLogin, setGithubLogin] = useState<string | null>(null);
  const [githubConnected, setGithubConnected] = useState<boolean | null>(null);
  const [oauthConfigured, setOauthConfigured] = useState(false);
  // Credential drafts — entry-only, never filled from the server.
  // Keyed by server id, then by credential field name.
  const [credentialDrafts, setCredentialDrafts] = useState<Record<string, Record<string, string>>>({});
  // H3 write controls — drafts, saved through the same POST route.
  const [githubReposDraft, setGithubReposDraft] = useState<string | null>(null);
  // Part A "Connect repo" — repo + optional issue + task drafts for
  // the one-click repo-work button below (GitHub block).
  const [repoWorkRepo, setRepoWorkRepo] = useState('');
  const [repoWorkIssue, setRepoWorkIssue] = useState('');
  const [repoWorkTask, setRepoWorkTask] = useState('');
  const [repoWorkBusy, setRepoWorkBusy] = useState(false);
  const [supabaseWriteDraft, setSupabaseWriteDraft] = useState<boolean | null>(null);
  const [stripeWriteDraft, setStripeWriteDraft] = useState<boolean | null>(null);
  const [railwayWriteDraft, setRailwayWriteDraft] = useState<boolean | null>(null);

  const loadConfig = async () => {
    if (!signedIn) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/mcp/config');
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        setError(isRecord(data) && typeof data.error === 'string'
          ? data.error
          : 'MCP settings could not be loaded.');
        setServers(null);
        return;
      }
      if (isRecord(data) && Array.isArray(data.servers)) {
        setServers(data.servers.map(asMcpServer).filter((s): s is McpServerStatus => s !== null));
      } else {
        // R2-P2-S25-L13: non-JSON/malformed is an error, not "no servers".
        setError('MCP settings could not be read — the server may be waking up. Reopen this tab in a few seconds.');
        setServers(null);
      }
    } catch (err: unknown) {
      setError(errorMessage(err));
      setServers(null);
    } finally {
      setLoading(false);
    }
  };

  const loadGithub = async () => {
    try {
      const res = await fetch('/api/github/connection');
      const data: unknown = await parseJsonSafe(res);
      if (!res.ok || !isRecord(data) || typeof data.connected !== 'boolean') {
        setGithubConnected(null);
        setGithubLogin(null);
      } else if (data.connected === true) {
        setGithubConnected(true);
        setGithubLogin(asString(data.login) ?? null);
      } else {
        setGithubConnected(false);
        setGithubLogin(null);
      }
    } catch {
      setGithubConnected(null);
    }
    try {
      const res = await fetch('/api/github/oauth/config');
      const data: unknown = await parseJsonSafe(res);
      if (res.ok && isRecord(data)) setOauthConfigured(data.configured === true);
    } catch {
      setOauthConfigured(false);
    }
  };

  useEffect(() => {
    if (signedIn) {
      void loadConfig();
      void loadGithub();
    } else {
      // R2-P2-S25-L13: sign-out clears every draft — credentials/repos
      // must not persist for the next (possibly different) account.
      setServers(null);
      setCredentialDrafts({});
      setGithubReposDraft(null);
      setRepoWorkRepo('');
      setRepoWorkIssue('');
      setRepoWorkTask('');
      setSupabaseWriteDraft(null);
      setStripeWriteDraft(null);
      setRailwayWriteDraft(null);
      setGithubLogin(null);
      setGithubConnected(null);
      setNotice(null);
      setError(null);
    }
    // Load once per modal open / sign-in change, like the rest of the tab.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn]);

  const postConfig = async (serverId: string, payload: Record<string, unknown>): Promise<McpServerStatus | null> => {
    setSavingIds((prev) => { const next = new Set(prev); next.add(serverId); return next; });
    setNotice(null);
    setError(null);
    try {
      const res = await fetch('/api/mcp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId, ...payload }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        setError(isRecord(data) && typeof data.error === 'string'
          ? data.error
          : 'Could not save MCP settings.');
        return null;
      }
      const saved = isRecord(data) ? asMcpServer(data.server) : null;
      if (!saved) {
        // R2-P2-S25-L13: 2xx non-JSON/malformed save is not silent.
        setError('MCP settings may not have saved — the server may be waking up. Check the setting and try again.');
      }
      if (saved) {
        setServers((prev) => (prev ?? []).map((s) => (s.id === saved.id ? saved : s)));
      }
      return saved;
    } catch (err: unknown) {
      setError(errorMessage(err));
      return null;
    } finally {
      // M9: clear only THIS server's id — another server's save may
      // still be in flight.
      setSavingIds((prev) => { const next = new Set(prev); next.delete(serverId); return next; });
    }
  };

  const handleToggle = async (server: McpServerStatus) => {
    const saved = await postConfig(server.id, { enabled: !server.enabled });
    if (saved) setNotice(`${saved.name} ${saved.enabled ? 'enabled' : 'disabled'}.`);
  };

  const handleSaveCredentials = async (server: McpServerStatus) => {
    const drafts = credentialDrafts[server.id] ?? {};
    const credentials: Record<string, string> = {};
    for (const { field } of server.credentialFields) {
      const value = (drafts[field] ?? '').trim();
      if (value) credentials[field] = value;
    }
    if (Object.keys(credentials).length === 0) {
      setError('Enter at least one credential first.');
      return;
    }
    const saved = await postConfig(server.id, { credentials });
    if (saved) {
      // Entry-only: the token is never shown back — clear it on save.
      setCredentialDrafts((prev) => ({ ...prev, [server.id]: {} }));
      setNotice(`${server.name} credentials saved (stored encrypted).`);
    }
  };

  const handleSaveGithubRepos = async (server: McpServerStatus) => {
    const raw = githubReposDraft ?? (server.allowedRepos ?? []).join(', ');
    const allowedRepos = raw.split(',').map((s) => s.trim()).filter(Boolean);
    const saved = await postConfig('github', { allowedRepos });
    if (saved) {
      setGithubReposDraft(null);
      const savedRepos = saved.allowedRepos ?? [];
      setNotice(savedRepos.length > 0
        ? `GitHub writes allowed for ${savedRepos.length} repo(s).`
        : 'GitHub writes disabled — no repos allowed.');
    }
  };

  /**
   * Part A — "Connect repo & open draft PR": one click connects a repo
   * and starts repo work on it. "Connect a repo" = the GitHub OAuth
   * connection above + an allow-list entry for the repo — there is no
   * separate "connected repo" server state. So: the repo is added to
   * the allow-list first when missing (same POST as "Save repos"),
   * then an EXPLICIT repo-work turn is dispatched carrying structured
   * { repo, issueNumber?, task } params — never free-text prompt
   * parsing. The server still enforces every gate (owner-only,
   * allow-list re-check, never main/master) and opens the PR as a
   * draft. The preview above the button shows exactly what will
   * happen before anything runs.
   */
  const handleStartRepoWork = async (server: McpServerStatus) => {
    if (!onStartRepoWork) return;
    const repo = repoWorkRepo.trim();
    const issueText = repoWorkIssue.trim();
    const issueNumber = issueText === '' ? undefined : Number(issueText);
    const task = repoWorkTask.trim();
    if (githubConnected !== true) {
      setError('Connect GitHub above first — repo work uses your GitHub account.');
      return;
    }
    if (!isValidRepoWorkButtonRequest(repo, issueNumber, task)) {
      setError('Enter a repo as owner/name and a task to work on (issue number is optional).');
      return;
    }
    setRepoWorkBusy(true);
    setError(null);
    setNotice(null);
    try {
      // Allow-list add first when the repo is not listed yet: the
      // turn's owner + allow-list gates refuse unlisted repos.
      // R2-P2-S25-M6 + S09-L4: check/post against the SERVER
      // allow-list only — an unsaved draft (including unintended
      // removals) must neither skip the add nor be persisted as a
      // side effect of clicking "Connect repo". The draft itself is
      // kept, with the repo appended so a later manual save does not
      // silently drop it again.
      const current = server.allowedRepos ?? [];
      if (!current.some((r) => r.toLowerCase() === repo.toLowerCase())) {
        const saved = await postConfig('github', { allowedRepos: [...current, repo] });
        if (!saved || !(saved.allowedRepos ?? []).some((r) => r.toLowerCase() === repo.toLowerCase())) {
          setError('Could not add the repo to the allow-list — repo work was not started.');
          return;
        }
        if (githubReposDraft !== null
          && !githubReposDraft.split(',').some((r) => r.trim().toLowerCase() === repo.toLowerCase())) {
          setGithubReposDraft(githubReposDraft.trim() ? `${githubReposDraft.replace(/,\s*$/, '')}, ${repo}` : repo);
        }
      }
      onStartRepoWork({ repo, ...(issueNumber !== undefined ? { issueNumber } : {}), task });
    } finally {
      setRepoWorkBusy(false);
    }
  };

  const handleToggleSupabaseWrites = async (server: McpServerStatus) => {
    const next = !(supabaseWriteDraft ?? server.writeEnabled ?? false);
    const saved = await postConfig('supabase', { writeEnabled: next });
    if (saved) {
      setSupabaseWriteDraft(null);
      setNotice(saved.writeEnabled
        ? 'Supabase writes enabled — the server will restart without --read-only.'
        : 'Supabase is read-only again.');
    }
  };

  const handleToggleStripeWrites = async (server: McpServerStatus) => {
    const next = !(stripeWriteDraft ?? server.writeEnabled ?? false);
    const saved = await postConfig('stripe', { writeEnabled: next });
    if (saved) {
      setStripeWriteDraft(null);
      setNotice(saved.writeEnabled
        ? 'Stripe writes enabled — charges, refunds and subscriptions can now run.'
        : 'Stripe is read-only again.');
    }
  };

  const handleToggleRailwayWrites = async (server: McpServerStatus) => {
    const next = !(railwayWriteDraft ?? server.writeEnabled ?? false);
    const saved = await postConfig('railway', { writeEnabled: next });
    if (saved) {
      setRailwayWriteDraft(null);
      setNotice(saved.writeEnabled
        ? 'Railway writes enabled — projects, services, volumes and domains can now be created.'
        : 'Railway is read-only again.');
    }
  };

  const statusBadge = (server: McpServerStatus): { label: string; cls: string } => {
    if (!server.enabled) return { label: 'Disabled', cls: 'bg-slate-800 text-slate-400 border-slate-700/70' };
    if (server.needsCredentials) return { label: 'Needs credentials', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' };
    if (server.ownerOnly) return { label: 'Configured', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' };
    return { label: 'Enabled', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' };
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-bold text-slate-300 text-[11px] uppercase tracking-wider">
          MCP Servers — extra tools for the agent
        </h4>
        <span className="text-[10px] text-slate-500">tokens are stored encrypted, never shown back</span>
      </div>

      {!signedIn ? (
        <div className="p-4 bg-slate-900/40 border border-dashed border-slate-800 rounded-xl text-center text-slate-500 text-xs">
          Sign in with Google above to manage MCP servers. Context7 and Sequential Thinking need no sign-in and are on by default.
        </div>
      ) : loading && servers === null ? (
        <div className="p-4 bg-slate-900/40 border border-slate-800 rounded-xl text-center text-slate-500 text-xs flex items-center justify-center gap-2">
          <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading MCP servers…
        </div>
      ) : (
        <div className="space-y-2">
          {(servers ?? []).map((server) => {
            const badge = statusBadge(server);
            return (
              <div key={server.id} className="p-3 bg-slate-900 rounded-xl space-y-2 border border-slate-800">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {serverIcon(server.id)}
                    <div className="min-w-0">
                      <div className="font-bold text-slate-200 text-xs flex flex-wrap items-center gap-1.5">
                        <span>{server.name}</span>
                        {server.ownerOnly && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-semibold bg-indigo-500/15 text-indigo-300 border border-indigo-500/25">owner only</span>
                        )}
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-mono border ${badge.cls}`}>{badge.label}</span>
                      </div>
                      <div className="text-[11px] text-slate-500 leading-relaxed">{server.description}</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleToggle(server)}
                    disabled={savingIds.has(server.id)}
                    className="p-1.5 text-slate-400 hover:text-white cursor-pointer shrink-0 disabled:opacity-50"
                    role="switch"
                    aria-checked={server.enabled}
                    title={server.enabled ? 'Disable' : 'Enable'}
                    aria-label={server.enabled ? `Disable ${server.name}` : `Enable ${server.name}`}
                  >
                    {savingIds.has(server.id)
                      ? <Loader2 className="w-5 h-5 animate-spin" />
                      : server.enabled
                        ? <ToggleRight className="w-5 h-5 text-emerald-400" />
                        : <ToggleLeft className="w-5 h-5 text-slate-600" />}
                  </button>
                </div>

                {/* GitHub: connection status + OAuth connect — no token field. */}
                {server.id === 'github' && (
                  <div className="space-y-2 pl-7">
                    <div className="flex flex-wrap items-center gap-2">
                      {githubConnected === true ? (
                        <span className="text-[11px] text-emerald-300 flex items-center gap-1.5">
                          <CheckCircle className="w-3.5 h-3.5" />
                          Connected as {githubLogin ? `@${githubLogin}` : 'GitHub'}
                        </span>
                      ) : githubConnected === false ? (
                        <>
                          <span className="text-[11px] text-slate-400">Not connected — the agent uses your GitHub account.</span>
                          <button
                            type="button"
                            onClick={() => { window.location.href = '/api/github/oauth/start'; }}
                            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg font-semibold cursor-pointer"
                          >
                            Connect GitHub
                          </button>
                          {!oauthConfigured && (
                            <span className="text-[10px] text-amber-300/90">
                              First connect needs a free GitHub OAuth App (Settings → GitHub) — then this button works.
                            </span>
                          )}
                        </>
                      ) : null}
                    </div>
                    <div>
                      <label htmlFor="mcp-github-repos" className="text-[10px] text-slate-400 mb-1 block">
                        Repos the agent may write to (comma-separated owner/repo — empty = no writes allowed)
                      </label>
                      <div className="flex gap-2">
                        <input
                          id="mcp-github-repos"
                          type="text"
                          value={githubReposDraft ?? (server.allowedRepos ?? []).join(', ')}
                          onChange={(e) => { setGithubReposDraft(e.target.value); }}
                          placeholder="e.g. me/my-site, me/other-repo"
                          autoComplete="off"
                          className="flex-1 min-w-0 bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                        />
                        <button
                          type="button"
                          onClick={() => void handleSaveGithubRepos(server)}
                          disabled={savingIds.has('github')}
                          className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg font-semibold cursor-pointer shrink-0"
                        >
                          {savingIds.has('github') ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Save repos'}
                        </button>
                      </div>
                    </div>
                    {/* Part A — one-click repo-connect → draft PR. "Connect
                        a repo" = the GitHub OAuth connection above + an
                        allow-list entry: the button adds the repo to the
                        list when missing, then dispatches an explicit
                        repo-work turn (structured repo + task/issue, no
                        prompt parsing). The preview shows exactly what
                        will happen BEFORE anything runs: the repo, the
                        derived branch, and the draft PR that will be
                        opened. Nothing is pushed to main/master, ever. */}
                    {onStartRepoWork && (
                      <div className="pt-2 mt-1 border-t border-slate-800 space-y-2">
                        <div className="text-[10px] text-slate-400">
                          Connect a repo &amp; open a draft PR — the agent clones it, does the task, and opens a <span className="text-slate-200 font-semibold">draft</span> pull request.
                        </div>
                        <div className="flex gap-2">
                          <input
                            type="text"
                            value={repoWorkRepo}
                            onChange={(e) => { setRepoWorkRepo(e.target.value); }}
                            placeholder="owner/repo" aria-label="Repo (owner/name)"
                            autoComplete="off"
                            className="flex-1 min-w-0 bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                          />
                          <input
                            type="text"
                            inputMode="numeric"
                            value={repoWorkIssue}
                            onChange={(e) => { setRepoWorkIssue(e.target.value.replace(/[^0-9]/g, '')); }}
                            placeholder="Issue # (optional)" aria-label="Issue number (optional)"
                            autoComplete="off"
                            className="w-28 shrink-0 bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                        <input
                          type="text"
                          value={repoWorkTask}
                          onChange={(e) => { setRepoWorkTask(e.target.value); }}
                          placeholder="What should the agent do? e.g. fix the login bug" aria-label="Task for the agent"
                          autoComplete="off"
                          className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white text-xs focus:outline-none focus:border-indigo-500"
                        />
                        {(() => {
                          const issueNum = repoWorkIssue.trim() === '' ? undefined : Number(repoWorkIssue.trim());
                          const valid = isValidRepoWorkButtonRequest(repoWorkRepo.trim(), issueNum, repoWorkTask.trim());
                          if (!valid) return null;
                          const branch = deriveRepoWorkBranchPreview(repoWorkRepo.trim(), issueNum, repoWorkTask.trim());
                          const prTitle = buildRepoWorkPrTitlePreview(issueNum, repoWorkTask.trim());
                          return (
                            <div className="bg-slate-900/70 border border-slate-800 rounded-lg px-2.5 py-2 text-[11px] leading-relaxed text-slate-300 space-y-0.5">
                              <div><span className="text-slate-500">Repo:</span> <span className="font-mono">{repoWorkRepo.trim()}</span></div>
                              <div><span className="text-slate-500">Branch:</span> <span className="font-mono">{branch}</span> <span className="text-slate-500">(new branch, never main/master)</span></div>
                              <div><span className="text-slate-500">Pull request:</span> <span className="font-mono">{prTitle}</span> <span className="text-slate-500">— draft, onto the repo&apos;s default branch</span></div>
                            </div>
                          );
                        })()}
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleStartRepoWork(server)}
                            disabled={repoWorkBusy || savingIds.has('github') || githubConnected !== true}
                            className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg font-semibold cursor-pointer"
                          >
                            {repoWorkBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Connect repo & open draft PR'}
                          </button>
                          {githubConnected !== true && (
                            <span className="text-[10px] text-amber-300/90">Connect GitHub above first.</span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Credential fields (entry-only) — rendered from the
                    server's credentialFields, so a new server needs no
                    UI change. GitHub has none (OAuth). */}
                {server.id !== 'github' && server.credentialFields.length > 0 && (
                  <div className="space-y-2 pl-7">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {server.credentialFields.map(({ field, label, input }) => (
                        <div key={field}>
                          <label htmlFor={`mcp-cred-${server.id}-${field}`} className="text-[10px] text-slate-400 mb-1 block">
                            {label} {server.credentialsSet && input === 'password' && (
                              <span className="text-emerald-400">(set — enter a new one to replace it)</span>
                            )}
                          </label>
                          <input
                            id={`mcp-cred-${server.id}-${field}`}
                            type={input}
                            value={(credentialDrafts[server.id] ?? {})[field] ?? ''}
                            onChange={(e) => {
                              const value = e.target.value;
                              setCredentialDrafts((prev) => ({
                                ...prev,
                                [server.id]: { ...(prev[server.id] ?? {}), [field]: value },
                              }));
                            }}
                            placeholder={label}
                            autoComplete="off"
                            className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                      ))}
                    </div>
                    <div className="flex items-center justify-end">
                      <button
                        type="button"
                        onClick={() => void handleSaveCredentials(server)}
                        disabled={savingIds.has(server.id) || !server.credentialFields.some(({ field }) => ((credentialDrafts[server.id] ?? {})[field] ?? '').trim())}
                        className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg font-semibold cursor-pointer"
                      >
                        {savingIds.has(server.id) ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : `Save ${server.name} credentials`}
                      </button>
                    </div>
                    {server.id === 'supabase' && (
                      <label className="flex items-start gap-2 text-[11px] text-slate-400 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={supabaseWriteDraft ?? server.writeEnabled ?? false}
                          onChange={() => void handleToggleSupabaseWrites(server)}
                          disabled={savingIds.has('supabase')}
                          className="mt-0.5 accent-indigo-500"
                        />
                        <span>
                          Allow writes (SQL, migrations, branches). Off = read-only:
                          the server hides its write tools and refuses write calls.
                        </span>
                      </label>
                    )}
                    {server.id === 'stripe' && (
                      <label className="flex items-start gap-2 text-[11px] text-slate-400 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={stripeWriteDraft ?? server.writeEnabled ?? false}
                          onChange={() => void handleToggleStripeWrites(server)}
                          disabled={savingIds.has('stripe')}
                          className="mt-0.5 accent-indigo-500"
                        />
                        <span>
                          Allow writes (charges, refunds, subscriptions, customers).
                          Off = read-only: write calls are refused at call time.
                          Use a restricted key with only the permissions the agent needs.
                        </span>
                      </label>
                    )}
                    {server.id === 'railway' && (
                      <label className="flex items-start gap-2 text-[11px] text-slate-400 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={railwayWriteDraft ?? server.writeEnabled ?? false}
                          onChange={() => void handleToggleRailwayWrites(server)}
                          disabled={savingIds.has('railway')}
                          className="mt-0.5 accent-indigo-500"
                        />
                        <span>
                          Allow writes (create projects, services, volumes, domains).
                          Off = read-only: write calls are refused at call time.
                          Deleting or redeploying still needs your explicit ask
                          in the message, even with writes on.
                        </span>
                      </label>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {(servers ?? []).length === 0 && !loading && (
            <div className="p-4 bg-slate-900/40 border border-dashed border-slate-800 rounded-xl text-center text-slate-500 text-xs">
              No MCP servers to show.
            </div>
          )}
        </div>
      )}

      {notice && (
        <div className="p-2 rounded-lg border text-[11px] flex items-center gap-1.5 bg-emerald-500/10 border-emerald-500/30 text-emerald-300">
          <CheckCircle className="w-3.5 h-3.5 flex-shrink-0" />
          <span>{notice}</span>
        </div>
      )}
      {error && (
        <div className="p-2 rounded-lg border text-[11px] flex items-center gap-1.5 bg-rose-500/10 border-rose-500/30 text-rose-300">
          <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}
    </div>
  );
};
