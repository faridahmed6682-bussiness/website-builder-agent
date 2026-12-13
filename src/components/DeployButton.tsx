// One-click Deploy — build → push to GitHub → trigger the Render deploy hook
// → show live status + the final live URL.
//
// Needs: GitHub connected (Connect GitHub button) or GITHUB_TOKEN env, and
// RENDER_API_KEY env (fully-auto: the server creates one Render static site
// per repo via the API) or the legacy RENDER_DEPLOY_HOOK_URL env (one-time:
// create the Render static site from the repo once, copy its Deploy Hook URL
// from Settings). If Render is not configured, the button says exactly what
// setup is still needed instead of pretending to deploy.
import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Rocket, X, Loader2, CheckCircle, AlertCircle, ExternalLink, Copy } from 'lucide-react';
import { useModalKeyboard } from '../lib/useModalKeyboard';
import { parseJsonSafe, SERVER_WAKING_MESSAGE } from './SecretsModal';

interface DeployStatus {
  githubConnected: boolean;
  deployHookConfigured: boolean;
  renderApiConfigured: boolean;
  serviceUrlConfigured: boolean;
}

interface DeployJob {
  id: string;
  stage: string;
  message: string;
  repoUrl?: string;
  commitUrl?: string;
  liveUrl?: string;
  dashboardUrl?: string;
  setupNeeded?: string[];
  error?: string;
}

interface DeployStartResponse {
  jobId: string;
  error?: string;
}

const TERMINAL = new Set(['live', 'triggered', 'setup-needed', 'error']);

// R2-P2-S25-L6: storage can throw (blocked cookies/private mode) — it
// must never block rendering or deploying.
function storageGet(key: string): string {
  try { return localStorage.getItem(key) || ''; } catch { return ''; }
}
function storageSet(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}
// R2-P2-S25-L6: shape-narrowed parses — wake-up HTML / missing fields
// must not read as "GitHub NOT connected" or a blank-stage job.
function asDeployStatus(v: unknown): DeployStatus | null {
  if (!isRecord(v) || typeof v.githubConnected !== 'boolean') return null;
  return {
    githubConnected: v.githubConnected,
    deployHookConfigured: v.deployHookConfigured === true,
    renderApiConfigured: v.renderApiConfigured === true,
    serviceUrlConfigured: v.serviceUrlConfigured === true,
  };
}
function asDeployJob(v: unknown): DeployJob | null {
  if (!isRecord(v) || typeof v.id !== 'string' || typeof v.stage !== 'string') return null;
  const str = (x: unknown): string | undefined => (typeof x === 'string' ? x : undefined);
  return {
    id: v.id, stage: v.stage, message: str(v.message) || '',
    repoUrl: str(v.repoUrl), commitUrl: str(v.commitUrl), liveUrl: str(v.liveUrl),
    dashboardUrl: str(v.dashboardUrl),
    setupNeeded: Array.isArray(v.setupNeeded) ? v.setupNeeded.filter((x): x is string => typeof x === 'string') : undefined,
    error: str(v.error),
  };
}

export const DeployButton: React.FC<{ sessionId?: string | null }> = ({ sessionId }) => {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<DeployStatus | null>(null);
  // R2-P2-S25-M8: remembered repo is per project/session, like the
  // live URL — a global value pre-filled project B with project A's repo.
  // R2-P3-S25-M2: ALL deploy state is per session — job/status/error/
  // branch/lastLiveUrl used to bleed from project A into project B
  // (wrong live URL shown, Deploy disabled by A's running job).
  const sessionKey = sessionId || 'default';
  const repoKey = `nexus-deploy-repo:${sessionKey}`;
  const [repo, setRepo] = useState(() => storageGet(repoKey));
  useEffect(() => { setRepo(storageGet(repoKey)); }, [repoKey]);
  const [branch, setBranch] = useState('main');
  const [job, setJob] = useState<DeployJob | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // C-LOW-13: the deploy-status fetch can fail (server asleep / offline).
  // Track it so the modal says so with a retry — instead of a permanently
  // dead disabled Deploy button with no explanation.
  const [statusError, setStatusError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // S2: the live URL used to vanish the moment the modal closed (or the
  // page reloaded) — the job lives only in this component's state, and the
  // server's job map is in-memory too. Remember the last live URL per
  // project in localStorage so reopening Deploy always shows where the
  // published site is.
  const [lastLiveUrl, setLastLiveUrl] = useState<string | null>(null);
  const liveUrlKey = `nexus-deploy-live-url:${sessionKey}`;
  const sessionKeyRef = useRef(sessionKey);
  useEffect(() => { sessionKeyRef.current = sessionKey; }, [sessionKey]);
  // Jobs are remembered per session so returning to A (whose deploy
  // may still be running) restores A's job instead of losing it.
  const jobsBySessionRef = useRef(new Map<string, DeployJob>());
  const rememberLiveUrl = (url: string | null | undefined, forKey: string) => {
    if (!url) return;
    storageSet(`nexus-deploy-live-url:${forKey}`, url);
    if (forKey === sessionKeyRef.current) setLastLiveUrl(url);
  };
  const [copyFailed, setCopyFailed] = useState(false);
  const copyLiveUrl = (url: string) => {
    // R2-P2-S25-L6: clipboard may be undefined (insecure context) —
    // guard it and report failure instead of throwing silently.
    if (!navigator.clipboard?.writeText) { setCopyFailed(true); return; }
    navigator.clipboard.writeText(url).then(() => {
      setCopyFailed(false);
      setCopied(true);
      setTimeout(() => { setCopied(false); }, 1500);
    }).catch(() => { setCopyFailed(true); });
  };
  // S2: explicit Copy + Open buttons for a live URL (Bengali-first, 360px-safe:
  // flex-wrap row, break-all URL text). The URL itself stays a link too.
  const liveUrlActions = (url: string) => (
    <div className="mt-2 flex flex-wrap gap-2">
      <button
        onClick={() => { copyLiveUrl(url); }}
        className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
      >
        <Copy className="w-3.5 h-3.5" /> কপি করুন
      </button>
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5"
      >
        <ExternalLink className="w-3.5 h-3.5" /> খুলুন
      </a>
      {copied && <span className="text-[11px] text-emerald-400 self-center">কপি হয়েছে</span>}
      {copyFailed && <span className="text-[11px] text-rose-400 self-center">কপি করা যায়নি — URLটি চেপে ধরে কপি করুন</span>}
    </div>
  );
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  // S02 M-R2-4 (R2): the open-effect below reads the latest job through
  // this ref — the effect itself only depends on `open`, so it must not
  // close over a stale `job` value.
  const jobRef = useRef<DeployJob | null>(null);
  useEffect(() => { jobRef.current = job; }, [job]);
  // R1 L7: the repo input closes over stale state in the poll tick
  // (same hazard as jobRef above) — read it through this ref when
  // qualifying a bare repo name from a job's repoUrl.
  const repoRef = useRef(repo);
  useEffect(() => { repoRef.current = repo; }, [repo]);
  // R1 L7: once a deploy is known, the job's repoUrl carries the full
  // owner/repo — remember it, so the status lookup stops using the
  // bare name (ambiguous when two owners share a repo name) and the
  // next open of the dialog asks for the exact repo.
  const qualifyRepoFromJob = (j: DeployJob, forKey: string) => {
    const m = j.repoUrl?.match(/github\.com\/([^/]+\/[^/?#]+)/);
    if (!m || !m[1]) return;
    const qualified = m[1].replace(/\.git$/, '').replace(/\/+$/, '');
    const knownRepo = forKey === sessionKeyRef.current ? repoRef.current : storageGet(`nexus-deploy-repo:${forKey}`);
    if (!qualified || !knownRepo.trim() || knownRepo.includes('/')) return;
    storageSet(`nexus-deploy-repo:${forKey}`, qualified);
    if (forKey === sessionKeyRef.current) setRepo(qualified);
  };
  const rememberJob = (j: DeployJob, forKey: string = sessionKeyRef.current) => {
    jobsBySessionRef.current.set(forKey, j);
    // A poll started for A must never paint A's job/URL over B.
    if (forKey !== sessionKeyRef.current) return;
    setJob(j);
    rememberLiveUrl(j.liveUrl, forKey);
    qualifyRepoFromJob(j, forKey);
  };
  // R2 S05 M-B: Escape-to-close + focus into the dialog on open + focus
  // return on close. The trigger lives in the phone More menu, which
  // closes (display: none) when the dialog opens — so the fallback is
  // the More button itself when the trigger is hidden at close time.
  const { dialogRef, triggerRef } = useModalKeyboard(open, () => { setOpen(false); }, { fallbackFocusSelector: '[aria-label="More actions"]' });

  const loadStatus = async (repoValue: string = repo, forKey: string = sessionKeyRef.current) => {
    try {
      // Repo-aware (Feature A): the status reflects the per-repo Render
      // service record for the repo currently in the dialog, when set.
      const qs = repoValue.trim() ? `?repo=${encodeURIComponent(repoValue.trim())}` : '';
      const r = await fetch(`/api/deploy/status${qs}`);
      const parsed = asDeployStatus(await parseJsonSafe(r));
      if (!r.ok || !parsed) throw new Error(parsed === null && r.ok ? SERVER_WAKING_MESSAGE : `Deploy status check failed (HTTP ${String(r.status)})`);
      if (forKey !== sessionKeyRef.current) return;
      setStatus(parsed);
      setStatusError(null);
    } catch (e: unknown) {
      if (forKey !== sessionKeyRef.current) return;
      setStatusError(e instanceof Error ? e.message : "Couldn't check deploy status.");
    }
  };

  const openRef = useRef(open);
  useEffect(() => { openRef.current = open; }, [open]);
  // R2-P3-S25-M2: on session switch, drop the previous project's
  // visible deploy state and restore THIS session's own job/URL.
  // The previous session's poll is stopped; its job stays in
  // jobsBySessionRef and resumes when the user returns + reopens.
  useEffect(() => {
    if (timer.current) clearInterval(timer.current);
    const own = jobsBySessionRef.current.get(sessionKey) ?? null;
    setJob(own);
    setStatus(null);
    setStatusError(null);
    setError(null);
    setBranch('main');
    setLoading(false);
    setCopied(false);
    setCopyFailed(false);
    setLastLiveUrl(storageGet(liveUrlKey) || null);
    if (openRef.current) {
      void loadStatus(storageGet(repoKey), sessionKey);
      if (own !== null && !TERMINAL.has(own.stage)) void resumeJobPoll(own.id, sessionKey);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- session switch only; helpers read refs
  }, [sessionKey]);

  useEffect(() => {
    if (open) {
      void loadStatus();
      setLastLiveUrl(storageGet(liveUrlKey) || null);
      // S02 M-R2-4 (R2): closing the modal mid-deploy cleared the poll
      // timer and nothing resumed it — reopening left Deploy disabled
      // on a stale non-terminal stage until page reload. Re-fetch the
      // job and resume polling when the modal reopens with a job still
      // running.
      const running = jobRef.current;
      // Only resume a job that belongs to THIS session (jobRef can
      // lag one render behind a session switch).
      if (running !== null && !TERMINAL.has(running.stage)
        && jobsBySessionRef.current.get(sessionKeyRef.current)?.id === running.id) {
        void resumeJobPoll(running.id);
      }
    }
    return () => { if (timer.current) clearInterval(timer.current); };
  }, [open ]);

  const poll = (jobId: string, forKey: string = sessionKeyRef.current) => {
    if (timer.current) clearInterval(timer.current);
    // R2-P2-S25-L6: one transient non-JSON/failed tick must not kill
    // polling permanently — only give up after 3 in a row.
    let failures = 0;
    let inFlight = false;
    let seq = 0;
    const tick = async () => {
      // A09-M8: single-flight, hidden gate, timeout, out-of-order ignore.
      if (inFlight) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      inFlight = true;
      const mySeq = ++seq;
      try {
        const r = await fetch(`/api/deploy/${jobId}`, { signal: AbortSignal.timeout(15_000) });
        // L-R2-4: the steady-state tick never checked r.ok — if the
        // server restarted mid-poll, the 404 body
        // ({ error: 'Deploy job not found.' }) parsed as JSON, j.stage
        // was undefined (never terminal), and the 2 s interval ran
        // forever with the modal stuck on a blank stage. Stop polling
        // and say so, like resumeJobPoll already does on reopen.
        const j = r.ok ? asDeployJob(await parseJsonSafe(r)) : null;
        if (!j) {
          failures += 1;
          if (failures >= 3) {
            if (timer.current) clearInterval(timer.current);
            if (forKey === sessionKeyRef.current) setError('Deploy status was lost (the server may have restarted) — press Deploy again.');
          }
          return;
        }
        if (mySeq !== seq) return;
        failures = 0;
        rememberJob(j, forKey);
        if (TERMINAL.has(j.stage)) {
          if (timer.current) clearInterval(timer.current);
        }
      } catch {
        failures += 1;
        if (failures >= 3) {
          if (timer.current) clearInterval(timer.current);
          if (forKey === sessionKeyRef.current) setError('Deploy status was lost (the server may be down) — press Deploy again.');
        }
      } finally {
        inFlight = false;
      }
    };
    timer.current = setInterval(() => { void tick(); }, 2000);
  };

  // S02 M-R2-4 (R2): re-fetch a running job when the modal reopens and
  // resume its poll. If the server no longer has the job (restart), the
  // stale job is cleared with an explanation instead of leaving Deploy
  // disabled forever on a stage that will never advance.
  const resumeJobPoll = async (jobId: string, forKey: string = sessionKeyRef.current) => {
    try {
      const r = await fetch(`/api/deploy/${jobId}`);
      if (r.status === 404) {
        jobsBySessionRef.current.delete(forKey);
        if (forKey !== sessionKeyRef.current) return;
        setJob(null);
        setError('The previous deploy is no longer tracked by the server (it may have restarted) — you can deploy again.');
        return;
      }
      if (!r.ok) {
        // R4-F9: the tick and the post-start fetch already stop polling
        // with an explanation on any non-OK (L-R2-4) — resumeJobPoll
        // only handled 404 and silently kept the stale non-terminal
        // job on a 500, leaving Deploy disabled until a page reload.
        // Mirror the tick: clear the job and say the status could not
        // be read, so the user can deploy again.
        jobsBySessionRef.current.delete(forKey);
        if (forKey !== sessionKeyRef.current) return;
        setJob(null);
        setError('Deploy status could not be read (the server may have restarted) — press Deploy again.');
        return;
      }
      const j = asDeployJob(await parseJsonSafe(r));
      if (!j) {
        jobsBySessionRef.current.delete(forKey);
        if (forKey !== sessionKeyRef.current) return;
        setJob(null);
        setError(SERVER_WAKING_MESSAGE);
        return;
      }
      rememberJob(j, forKey);
      if (!TERMINAL.has(j.stage)) poll(jobId, forKey);
    } catch {
      // S25 L2: a thrown re-fetch (network / server down) used to leave
      // the stale non-terminal job in place, which kept Deploy disabled
      // until a page reload — the "retry" the old comment promised was
      // unreachable. Clear the job and say the status could not be read,
      // so Deploy is usable again (mirrors the non-OK branches above).
      jobsBySessionRef.current.delete(forKey);
      if (forKey !== sessionKeyRef.current) return;
      setJob(null);
      setError('Deploy status could not be read (the server may be down) — press Deploy again.');
    }
  };

  const deploy = async () => {
    if (!repo.trim()) { setError('Repo name is required (e.g. "my-shop").'); return; }
    const forKey = sessionKey;
    setLoading(true);
    setError(null);
    setJob(null);
    jobsBySessionRef.current.delete(forKey);
    try {
      storageSet(repoKey, repo.trim());
      const res = await fetch('/api/deploy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionId || undefined, repo: repo.trim(), branch }),
      });
      // R4 S05 L4: check the status AND the content type BEFORE parsing
      // JSON — Render's free-plan proxy answers a deploy start with an
      // HTML wake-up/error page while the service is asleep, and
      // res.json() on that threw a raw SyntaxError ("Unexpected token
      // '<' … is not valid JSON") before the !res.ok check below ever
      // ran, so the user saw parser noise instead of "server waking
      // up — try again". The poll tick above and SecretsModal's
      // parseJsonSafe already guard the same hazard; the start path
      // had the hole. A non-JSON answer means the server never
      // answered JSON — say so plainly, with a retry.
      const deployWakingMessage = 'The server is waking up — please try again in a few seconds.';
      const contentType = res.headers.get('content-type') || '';
      const data = contentType.includes('application/json')
        ? await res.json().catch(() => null) as DeployStartResponse | null
        : null;
      if (!res.ok) throw new Error(data?.error || deployWakingMessage);
      if (!data || typeof data.jobId !== 'string') throw new Error(deployWakingMessage);
      // L-R2-4: the post-start fetch had the same unchecked shape as the
      // tick — a non-OK status here used to parse an error body as a job
      // and leave the modal on a blank stage.
      const r = await fetch(`/api/deploy/${data.jobId}`);
      const j = r.ok ? asDeployJob(await parseJsonSafe(r)) : null;
      if (!j) {
        // Job started; poll will pick it up even if this read failed.
        poll(data.jobId, forKey);
        return;
      }
      rememberJob(j, forKey);
      if (!TERMINAL.has(j.stage)) poll(data.jobId, forKey);
    } catch (e: unknown) {
      if (forKey === sessionKeyRef.current) setError(e instanceof Error ? e.message : 'Deploy failed');
    } finally {
      if (forKey === sessionKeyRef.current) setLoading(false);
    }
  };

  const stageLabel: Record<string, string> = {
    building: 'Building…', pushing: 'Pushing to GitHub…', deploying: 'Triggering Render deploy…',
    live: 'Live', triggered: 'Deploy triggered', 'setup-needed': 'Setup needed', error: 'Failed',
  };

  return (
    <>
      <button
        ref={triggerRef}
        onClick={() => { setOpen(true); }}
        className="flex items-center gap-1.5 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-semibold transition-all shadow-lg shadow-emerald-600/20"
        title="Deploy — build, push to GitHub, trigger Render, show the live URL"
      >
        <Rocket className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">Deploy</span>
      </button>
      {/* R1 S05 C1: the modal is portaled to document.body — this button
          lives inside the phone More dropdown, whose click handler hides
          the whole dropdown subtree; an inline modal was hidden the
          moment Deploy was tapped. R1 S05 M3: the dialog scrolls on short
          viewports (max-h + overflow-y-auto, Secrets/Dashboard pattern). */}
      {open && createPortal(
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/70 p-4 overflow-y-auto" onClick={() => { setOpen(false); }}>
          <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-md p-5 max-h-[90vh] overflow-y-auto my-auto" onClick={(e) => { e.stopPropagation(); }}>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-white font-bold flex items-center gap-2"><Rocket className="w-5 h-5 text-emerald-400" /> Deploy this project</h3>
              <button data-modal-autofocus onClick={() => { setOpen(false); }} className="p-1.5 text-slate-400 hover:text-white" aria-label="Close deploy dialog"><X className="w-5 h-5" /></button>
            </div>

            {statusError && !status && (
              <div className="flex items-center justify-between gap-2 mb-3 px-3 py-2 bg-amber-500/10 border border-amber-500/30 rounded-xl text-[11px] text-amber-300">
                <span>Couldn't check deploy status — {statusError}</span>
                <button
                  onClick={() => void loadStatus()}
                  className="px-2 py-1 bg-amber-500/20 hover:bg-amber-500/30 rounded-lg font-semibold flex-shrink-0 cursor-pointer"
                >
                  Retry
                </button>
              </div>
            )}

            {status && (
              <div className="flex flex-wrap gap-1.5 mb-3 text-[11px]">
                <span className={`px-2 py-0.5 rounded-md border ${status.githubConnected ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25' : 'bg-rose-500/10 text-rose-300 border-rose-500/25'}`}>
                  GitHub {status.githubConnected ? 'connected' : 'NOT connected'}
                </span>
                {/* The deploy hook is obsolete when the Render API path is
                    active (Feature A) — hide it so it never reads as a
                    missing setup step. Legacy hook path still shows it. */}
                {!status.renderApiConfigured && (
                  <span className={`px-2 py-0.5 rounded-md border ${status.deployHookConfigured ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25' : 'bg-amber-500/10 text-amber-300 border-amber-500/25'}`}>
                    Render hook {status.deployHookConfigured ? 'set' : 'not set'}
                  </span>
                )}
                {status.renderApiConfigured && <span className="px-2 py-0.5 rounded-md border bg-sky-500/10 text-sky-300 border-sky-500/25">Live status on</span>}
              </div>
            )}

            <label className="text-xs text-slate-400 block mb-1">GitHub repo (name or owner/repo)</label>
            <input
              value={repo}
              onChange={(e) => { setRepo(e.target.value); }}
              placeholder="my-shop"
              className="w-full bg-slate-800 border border-slate-700 rounded-xl px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none mb-2"
            />
            <label className="text-xs text-slate-400 block mb-1">Branch</label>
            <input
              value={branch}
              onChange={(e) => { setBranch(e.target.value); }}
              className="w-full bg-slate-800 border border-slate-700 rounded-xl px-3 py-2.5 text-sm text-white focus:outline-none mb-3"
            />

            <button
              onClick={() => void deploy()}
              // C-LOW-13: only disable when we KNOW GitHub isn't connected.
              // When the status check itself failed (status null), the
              // button stays usable — the server reports setup-needed
              // instead of a permanently dead button.
              // H63 (2026-12-02): the button used to re-enable the moment
              // the POST returned (loading false) while the job was still
              // building/pushing/deploying — a double click started a
              // second deploy for the same repo. It stays disabled until
              // the job reaches a terminal stage (the server also dedupes
              // in-flight deploys per repo — see deployService.ts).
              disabled={loading || (job !== null && !TERMINAL.has(job.stage)) || (status !== null && !status.githubConnected)}
              className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-xl text-sm font-semibold flex items-center justify-center gap-2"
            >
              {loading && <Loader2 className="w-4 h-4 animate-spin" />} Deploy now
            </button>
            {status && !status.githubConnected && (
              <p className="text-xs text-amber-300 mt-2">Connect GitHub first (header button) — then one click deploys.</p>
            )}

            {job && (
              <div className="mt-4 border border-slate-700 rounded-xl p-3">
                <p className="text-sm text-white font-semibold flex items-center gap-2">
                  {job.stage === 'live' ? <CheckCircle className="w-4 h-4 text-emerald-400" /> : job.stage === 'error' ? <AlertCircle className="w-4 h-4 text-rose-400" /> : <Loader2 className="w-4 h-4 animate-spin text-sky-400" />}
                  {stageLabel[job.stage] || job.stage}
                </p>
                <p className="text-xs text-slate-400 mt-1">{job.message}</p>
                {job.liveUrl && (
                  <div className="mt-2">
                    <p className="text-[11px] text-slate-400 mb-1">লাইভ URL</p>
                    <a href={job.liveUrl} target="_blank" rel="noreferrer" className="text-xs text-emerald-300 underline break-all">
                      {job.liveUrl}
                    </a>
                    {liveUrlActions(job.liveUrl)}
                  </div>
                )}
                {job.repoUrl && <a href={job.repoUrl} target="_blank" rel="noreferrer" className="text-xs text-sky-300 underline block mt-1">View repo on GitHub</a>}
                {job.stage === 'setup-needed' && job.setupNeeded && (
                  <div className="mt-2">
                    <p className="text-xs text-amber-300 font-semibold mb-1">One-time setup still needed:</p>
                    <ol className="text-xs text-slate-300 list-decimal list-inside space-y-1">
                      {job.setupNeeded.map((s, i) => <li key={i}>{s}</li>)}
                    </ol>
                  </div>
                )}
                {job.error && <p className="text-xs text-rose-400 mt-2">{job.error}</p>}
              </div>
            )}
            {!job?.liveUrl && lastLiveUrl && (
              <div className="mt-4 border border-slate-700 rounded-xl p-3">
                <p className="text-sm text-white font-semibold">সর্বশেষ লাইভ URL</p>
                <p className="text-xs text-slate-400 mt-1">আগের Deploy থেকে — সাইটটি এখনও এই ঠিকানায় লাইভ থাকতে পারে।</p>
                <a href={lastLiveUrl} target="_blank" rel="noreferrer" className="text-xs text-emerald-300 underline break-all block mt-2">
                  {lastLiveUrl}
                </a>
                {liveUrlActions(lastLiveUrl)}
              </div>
            )}
            {error && <p className="text-xs text-rose-400 mt-3 flex items-center gap-1.5"><AlertCircle className="w-3.5 h-3.5" /> {error}</p>}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
};
