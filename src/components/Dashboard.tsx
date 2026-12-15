// ONE UNIFIED DASHBOARD — Build/Chat is the main view; this panel is the
// rest: Keys (add/remove Gemini/Groq/OpenRouter provider keys, per-key
// live/limited status) + Usage (requests/tokens per model, cost $0) + Chain
// status (which model/key is serving, failover state) + Projects (reopen,
// continue, edit, redeploy) + Jobs (background jobs).
// The FreeLLMAPI standalone dashboard is not needed day-to-day.
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useModalKeyboard } from '../lib/useModalKeyboard';
import { X, Key, BarChart3, Link2, FolderOpen, Clock, Plus, Trash2, Play, ExternalLink, Loader2, Copy, ChevronRight, ArrowLeft, MessageSquare } from 'lucide-react';
import { DeployButton } from './DeployButton';
import { parseJsonSafe } from './SecretsModal';
import { GoogleSignInButton } from './GoogleSignInButton';
import type { GoogleAuthState } from '../lib/useGoogleAuth';
import { getFreshGoogleIdToken } from '../lib/useGoogleAuth';
import { diagnoseFreeLanes, fetchFreeTierStatus, freeTierBannerCopy, getPreferredFreeLane, getUseFreeLanes, groupFreeLanes, setPreferredFreeLane, setUseFreeLanes, type FreeLaneDiagnoseResult, type FreeLanesDiagnoseReport, type FreeLaneStatus, type FreeTierStatus } from '../lib/freeTier';
import { applyBulkChunkResults, type BulkKeyResultRow } from '../lib/bulkKeyResults';

type Tab = 'keys' | 'usage' | 'chain' | 'projects' | 'jobs';

// ---- API response shapes (narrowed from unknown JSON below) -------------
interface ProviderKey {
  id: string;
  /** Pass3 C13-M6: original server id for actions; `id` may carry a
   * client-side uniqueness suffix for React keys only. */
  actionId?: string;
  name: string;
  provider: string;
  source: string;
  status: string;
  limitLabel?: string;
  retryInSec?: number;
  uses: number;
  group?: string;
  disabled?: boolean;
  undecryptable?: boolean;
  hint?: string;
}

interface UsageModelRow {
  model: string;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  /** A20 (L105): true when the numbers are a character-count estimate. */
  estimated?: boolean;
}

interface UsageKeyRow {
  keyPrefix: string;
  requests: number;
  lastUsedAt: number;
}

interface RouterUsage {
  totalRequests: number;
  totalTokens: number;
  byModel: UsageModelRow[];
  /** A20 (L106): per-key attribution (fingerprint prefix). */
  byKey?: UsageKeyRow[];
}

interface AgentUsageStep {
  agent: string;
  promptTokens?: number;
  completionTokens?: number;
  model?: string;
  /** A20 (L107): which key served the step (name, never a value). */
  keyName?: string;
  estimated?: boolean;
  requests?: number;
}

interface AgentUsageTurn {
  sessionId?: string;
  startedAt?: number;
  totalTokens?: number;
  directServed?: boolean;
  /** A20 (H42): per-agent totals + in/out split persisted with the
   * turn — the retained steps are trimmed to 10, so summing steps
   * undercounts any turn with >10 steps. */
  byAgent?: Record<string, { requests?: number; tokens?: number }>;
  byAgentPc?: Record<string, { promptTokens?: number; completionTokens?: number }>;
  stepsDropped?: number;
  steps?: AgentUsageStep[];
}

interface AgentUsage {
  turns?: AgentUsageTurn[];
  turnCount?: number;
  /** A20 (H42): summary-level per-agent totals + in/out split — the
   * totals section renders THESE, never a re-sum of trimmed steps. */
  byAgent?: Record<string, { requests?: number; tokens?: number }>;
  byAgentPc?: Record<string, { promptTokens?: number; completionTokens?: number }>;
}

interface ChainEntry {
  model: string;
  provider: string;
  tier: number;
  healthy: boolean;
  limitLabel?: string;
  limitKind?: string;
}

interface ChainResponse {
  chain?: ChainEntry[];
  catalog?: { total?: number; sources?: string[] };
}

interface ProjectRow {
  sessionId: string;
  files: number;
  updatedAt?: number;
}

interface JobTokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  byAgent?: Record<string, { promptTokens?: number; completionTokens?: number }>;
}

interface JobRow {
  id: string;
  prompt: string;
  status: string;
  sessionId?: string;
  createdAt?: number;
  startedAt?: number;
  finishedAt?: number;
  note?: string;
  filesChanged?: string[];
  tokenUsage?: JobTokenUsage;
  summary?: string;
  previewUrl?: string;
  error?: string;
}

// ---- Unknown-JSON narrowing helpers -------------------------------------
// fetch().json() returns `any`; every access below goes through these
// guards so a malformed payload degrades to an empty list / null instead
// of an unsafe value flowing into state and the UI.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

// B13-H3/M7: an external abort (close/identity change) plus a
// hard timeout, without AbortSignal.any (older phone browsers).
function combinedAbortSignal(external: AbortSignal, timeoutMs: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(new DOMException('Timed out', 'TimeoutError')); }, timeoutMs);
  const onAbort = (): void => { clearTimeout(timer); controller.abort(external.reason); };
  if (external.aborted) onAbort();
  else external.addEventListener('abort', onAbort, { once: true });
  controller.signal.addEventListener('abort', () => { clearTimeout(timer); }, { once: true });
  return controller.signal;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'Unknown error';
}

// S25 M1: every tab fetch used to call r.json() unchecked — Render's
// free-plan proxy answers with an HTML wake-up page while the service
// is asleep, and the SyntaxError surfaced verbatim as the Dashboard
// error. parseJsonSafe returns null for a non-JSON body, so say plainly
// the server is waking up instead of showing parser noise. A JSON
// error body still surfaces the server's own message.
async function loadJson(res: Response): Promise<unknown> {
  const data = await parseJsonSafe(res);
  if (data === null) throw new Error('The server is waking up — please try again in a few seconds.');
  if (!res.ok) throw new Error((isRecord(data) ? asString(data.error) : undefined) || `Request failed (HTTP ${String(res.status)})`);
  return data;
}

function isProviderKey(value: unknown): value is Omit<ProviderKey, 'actionId'> {
  if (!isRecord(value)) return false;
  // B13-L3: optional fields are type-validated too — a malformed
  // limitLabel/retryInSec must not reach the render.
  return typeof value.id === 'string' && value.id !== ''
    && typeof value.name === 'string'
    && typeof value.provider === 'string'
    && typeof value.source === 'string'
    && typeof value.status === 'string'
    && typeof value.uses === 'number' && Number.isFinite(value.uses)
    && (value.limitLabel === undefined || typeof value.limitLabel === 'string')
    && (value.retryInSec === undefined || (typeof value.retryInSec === 'number' && Number.isFinite(value.retryInSec)))
    && (value.group === undefined || typeof value.group === 'string')
    && (value.disabled === undefined || typeof value.disabled === 'boolean')
    && (value.undecryptable === undefined || typeof value.undecryptable === 'boolean')
    && (value.hint === undefined || typeof value.hint === 'string');
}

function asProviderKeys(value: unknown): ProviderKey[] {
  if (!Array.isArray(value)) return [];
  const seenIds = new Set<string>();
  const out: ProviderKey[] = [];
  for (const k of value.filter(isProviderKey)) {
    // B13-M3/L3: clean object (no unvalidated spread), unique ids.
    let id = k.id;
    if (seenIds.has(id)) {
      let suffix = 2;
      while (seenIds.has(`${id}-${String(suffix)}`)) suffix += 1;
      id = `${id}-${String(suffix)}`;
    }
    seenIds.add(id);
    out.push({
      id, actionId: k.id, name: k.name, provider: k.provider, source: k.source, status: k.status,
      uses: k.uses,
      ...(k.limitLabel ? { limitLabel: k.limitLabel } : {}),
      ...(k.retryInSec !== undefined ? { retryInSec: k.retryInSec } : {}),
      ...(k.group ? { group: k.group } : {}),
      ...(k.disabled ? { disabled: true } : {}),
      ...(k.undecryptable ? { undecryptable: true } : {}),
      ...(k.hint ? { hint: k.hint } : {}),
    });
  }
  return out;
}

/** B13-L1: human retry duration — never raw 2592000s. */
export function formatRetryIn(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return `${String(Math.ceil(sec))}s`;
  if (sec < 3600) return `${String(Math.ceil(sec / 60))}m`;
  if (sec < 86_400) return `${String(Math.ceil(sec / 3600))}h`;
  return `${String(Math.ceil(sec / 86_400))}d`;
}

/** B13-L4: bulk-result hint — recognized keys only, and never for
 * short strings (a pasted password must not render its first 4). */
export function bulkKeyHint(line: string, recognized: boolean): string {
  return recognized && line.length > 8 ? `${line.slice(0, 4)}…` : '…';
}

function isUsageModelRow(value: unknown): value is UsageModelRow {
  if (!isRecord(value)) return false;
  return typeof value.model === 'string'
    && typeof value.requests === 'number'
    && typeof value.promptTokens === 'number'
    && typeof value.completionTokens === 'number'
    && (value.estimated === undefined || typeof value.estimated === 'boolean');
}

function isUsageKeyRow(value: unknown): value is UsageKeyRow {
  if (!isRecord(value)) return false;
  return typeof value.keyPrefix === 'string'
    && typeof value.requests === 'number'
    && typeof value.lastUsedAt === 'number';
}

function asRouterUsage(value: unknown): RouterUsage | null {
  if (!isRecord(value)) return null;
  if (typeof value.totalRequests !== 'number' || typeof value.totalTokens !== 'number') return null;
  return {
    totalRequests: value.totalRequests,
    totalTokens: value.totalTokens,
    byModel: Array.isArray(value.byModel) ? value.byModel.filter(isUsageModelRow) : [],
    byKey: Array.isArray(value.byKey) ? value.byKey.filter(isUsageKeyRow) : [],
  };
}

function isAgentUsageStep(value: unknown): value is AgentUsageStep {
  return isRecord(value) && typeof value.agent === 'string';
}

function isAgentUsageTurn(value: unknown): value is AgentUsageTurn {
  if (!isRecord(value)) return false;
  if (value.steps !== undefined && (!Array.isArray(value.steps) || !value.steps.every(isAgentUsageStep))) return false;
  return true;
}

function asAgentUsageMap(value: unknown): Record<string, { requests?: number; tokens?: number }> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, { requests?: number; tokens?: number }> = {};
  for (const [k, v] of Object.entries(value)) {
    if (isRecord(v) && (typeof v.requests === 'number' || typeof v.tokens === 'number')) {
      out[k] = { requests: asNumber(v.requests), tokens: asNumber(v.tokens) };
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function asAgentUsagePcMap(value: unknown): Record<string, { promptTokens?: number; completionTokens?: number }> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, { promptTokens?: number; completionTokens?: number }> = {};
  for (const [k, v] of Object.entries(value)) {
    if (isRecord(v) && (typeof v.promptTokens === 'number' || typeof v.completionTokens === 'number')) {
      out[k] = { promptTokens: asNumber(v.promptTokens), completionTokens: asNumber(v.completionTokens) };
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function asAgentUsage(value: unknown): AgentUsage | null {
  if (!isRecord(value)) return null;
  const turns = Array.isArray(value.turns) ? value.turns.filter(isAgentUsageTurn) : [];
  // A20 (H42): carry the persisted per-turn aggregates through the
  // narrowing guard — the turn rows below render from these.
  const enrichedTurns: AgentUsageTurn[] = turns.map((t) => ({
    ...t,
    byAgent: asAgentUsageMap((t as Record<string, unknown>).byAgent),
    byAgentPc: asAgentUsagePcMap((t as Record<string, unknown>).byAgentPc),
    stepsDropped: asNumber((t as Record<string, unknown>).stepsDropped),
  }));
  return {
    turns: enrichedTurns,
    turnCount: asNumber(value.turnCount),
    byAgent: asAgentUsageMap(value.byAgent),
    byAgentPc: asAgentUsagePcMap(value.byAgentPc),
  };
}

function isChainEntry(value: unknown): value is ChainEntry {
  if (!isRecord(value)) return false;
  return typeof value.model === 'string'
    && typeof value.provider === 'string'
    && typeof value.tier === 'number'
    && typeof value.healthy === 'boolean';
}

function asChainResponse(value: unknown): ChainResponse | null {
  if (!isRecord(value)) return null;
  const catalog = isRecord(value.catalog)
    ? { total: asNumber(value.catalog.total), sources: Array.isArray(value.catalog.sources) ? value.catalog.sources.filter((s): s is string => typeof s === 'string') : [] }
    : undefined;
  return {
    chain: Array.isArray(value.chain) ? value.chain.filter(isChainEntry) : [],
    catalog,
  };
}

function isProjectRow(value: unknown): value is ProjectRow {
  if (!isRecord(value)) return false;
  return typeof value.sessionId === 'string' && typeof value.files === 'number';
}

function asProjectRows(value: unknown): ProjectRow[] {
  return Array.isArray(value) ? value.filter(isProjectRow) : [];
}

function isJobRow(value: unknown): value is JobRow {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.prompt === 'string'
    && typeof value.status === 'string';
}

function asJobRows(value: unknown): JobRow[] {
  return Array.isArray(value) ? value.filter(isJobRow) : [];
}

/** B13-H1: the caller's OWN keys — dashboard JSON pool, signed-in
 * Firestore pool ('pool', the normal signed-in path) and the
 * Secrets-panel pool ('secrets', visibility-filtered server-side
 * to the caller). Only env keys are not the visitor's. Counting
 * 'dashboard' alone hid the free-lane toggle from every signed-in
 * pool user and showed them the keyless free-tier note. */
export function ownPoolKeys(keys: ProviderKey[]): ProviderKey[] {
  return keys.filter((k) => k.source === 'dashboard' || k.source === 'pool' || k.source === 'secrets');
}
/** A13-M6: provider from key prefix (bulk + single add). */
export function detectKeyProvider(line: string): 'gemini' | 'groq' | 'openrouter' | null {
  if (line.startsWith('AIza') || line.startsWith('AQ.')) return 'gemini';
  if (line.startsWith('gsk_')) return 'groq';
  if (line.startsWith('sk-or-v1-')) return 'openrouter';
  return null;
}

interface DashboardProps {
  open: boolean;
  onClose: () => void;
  onSelectProject: (sessionId: string) => void;
  /** Open a session's chat (loads its messages) — the job detail view's
      "Open chat" link. Falls back to onSelectProject when unset. */
  onSelectSession?: (sessionId: string) => void;
  /** Current chat session — jobs queued from here are bound to it, so the
      chat's job poll (and Stop button) sees them. Without this the server
      invents a fresh session id and the job is invisible to the chat. */
  currentSessionId?: string | null;
  /** R2 voice N1: while a live call runs, switching chats would split
      the record (server keeps recording into the old chat, the UI mirror
      lands in the new one) — the session-switch controls are disabled
      until the call ends. App passes liveCallActive. */
  sessionSwitchDisabled?: boolean;
  /** Google sign-in session (user order 2026-12-06 ~00:02): the shared
   * useGoogleAuth state from App. The Keys tab shows the signed-in
   * account (the router pool is scoped by that identity server-side);
   * signed out it shows the sign-in prompt and today's shared pool. */
  googleAuth?: GoogleAuthState;
  /** Free tier (S4): open on this tab (the free-tier banner's
      "add your own key" button passes 'keys'). Undefined keeps the
      tab the Dashboard was last left on. */
  initialTab?: Tab;
  /** Free tier (S4): server status when known (null = unknown).
      The Keys tab shows the free-tier note to a keyless visitor
      unless the server explicitly says the tier is closed. */
  freeTierStatus?: FreeTierStatus | null;
}

export const Dashboard: React.FC<DashboardProps> = ({ open, onClose, onSelectProject, onSelectSession, currentSessionId, sessionSwitchDisabled, googleAuth, initialTab, freeTierStatus }) => {
  const { dialogRef } = useModalKeyboard(open, onClose);
  const addingKeyRef = useRef(false);
  // B13-H3: identity + open refs for mutation guards — add/bulk
  // capture the uid at start and re-check it between chunks, and
  // closing the modal aborts in-flight key mutations instead of
  // letting them land/repopulate after the close-clear.
  const dashUid = googleAuth?.user?.uid ?? null;
  const dashUidRef = useRef<string | null>(dashUid);
  dashUidRef.current = dashUid;
  const openRef = useRef(open);
  openRef.current = open;
  // Pass3 C13-M5: a SET of abort controllers + one busy flag —
  // add/bulk/remove are mutually exclusive and close/identity
  // aborts every in-flight mutation, not just the latest.
  const keyMutationAbortsRef = useRef<Set<AbortController>>(new Set());
  const keyMutationBusyRef = useRef(false);
  const [keyMutationBusy, setKeyMutationBusy] = useState(false);
  const abortKeyMutations = (): void => {
    for (const c of keyMutationAbortsRef.current) c.abort();
    keyMutationAbortsRef.current.clear();
  };
  const beginKeyMutation = (): AbortController | null => {
    if (keyMutationBusyRef.current) return null;
    keyMutationBusyRef.current = true;
    setKeyMutationBusy(true);
    const controller = new AbortController();
    keyMutationAbortsRef.current.add(controller);
    return controller;
  };
  const endKeyMutation = (controller: AbortController): void => {
    keyMutationAbortsRef.current.delete(controller);
    keyMutationBusyRef.current = false;
    setKeyMutationBusy(false);
  };
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [addingKey, setAddingKey] = useState(false);
  const [tab, setTab] = useState<Tab>('keys');
  const [useFreeLanes, setUseFreeLanesState] = useState(false);
  useEffect(() => {
    setUseFreeLanesState(getUseFreeLanes(googleAuth?.user?.uid));
  }, [googleAuth?.user?.uid]);
  // Owner/admin free-lane list: the prop status may be the visitor
  // shape (App polls without a token), so on open re-fetch with the
  // signed-in token — the server sends all 24 lanes only to a
  // privileged caller. Signed-out/visitor: lanes stay absent and
  // only the existing banner shows.
  const [laneStatus, setLaneStatus] = useState<FreeTierStatus | null>(null);
  const [preferredLane, setPreferredLaneState] = useState<string | null>(null);
  useEffect(() => {
    setPreferredLaneState(getPreferredFreeLane(googleAuth?.user?.uid));
    if (!open || !googleAuth?.user) { setLaneStatus(null); return; }
    setLaneStatus(null);
    let live = true;
    void (async () => {
      const token = await getFreshGoogleIdToken().catch(() => undefined);
      const status = await fetchFreeTierStatus(fetch, token);
      if (live && status) setLaneStatus(status);
    })();
    return () => { live = false; };
  }, [open, googleAuth?.user?.uid]);
  const freeLanes: FreeLaneStatus[] = laneStatus?.lanes ?? freeTierStatus?.lanes ?? [];
  const pickFreeLane = (lane: FreeLaneStatus): void => {
    const uid = googleAuth?.user?.uid;
    const next = preferredLane === lane.id ? null : lane.id;
    if (!setPreferredFreeLane(uid, next)) {
      setError('সেটিংটা সেভ করা যায়নি (ব্রাউজার স্টোরেজ বন্ধ?) — আবার চেষ্টা করুন।');
      return;
    }
    setPreferredLaneState(next);
    // Pinning a lane is the explicit consent to run free: turn the
    // free-lane toggle on with it (Auto click leaves it as-is).
    if (next && !useFreeLanes && setUseFreeLanes(uid, true)) {
      setUseFreeLanesState(true);
    }
  };
  // Owner/admin live diagnose: one tiny server-side probe per
  // configured lane (key values never reach the browser). Results
  // badge each lane row; the server caches for 5 minutes, so a
  // repeat click inside that window shows the cached verdict.
  const [laneDiagnose, setLaneDiagnose] = useState<FreeLanesDiagnoseReport | null>(null);
  const [laneDiagnoseBusy, setLaneDiagnoseBusy] = useState(false);
  const runLaneDiagnose = async (force = false): Promise<void> => {
    if (laneDiagnoseBusy) return;
    setLaneDiagnoseBusy(true);
    try {
      const token = await getFreshGoogleIdToken().catch(() => undefined);
      const report = await diagnoseFreeLanes(fetch, token, force);
      setLaneDiagnose(report);
      // Refresh the lane list too: probes note breaker state, so
      // configured/parked badges should match the verdicts.
      const status = await fetchFreeTierStatus(fetch, token);
      if (status) setLaneStatus(status);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Provider test failed — please try again.');
    } finally {
      setLaneDiagnoseBusy(false);
    }
  };
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [keys, setKeys] = useState<ProviderKey[]>([]);
  // Free tier (S4): the empty-pool note waits for the first keys
  // fetch, so it never flashes at a key holder on open.
  const [keysLoaded, setKeysLoaded] = useState(false);
  const [newProvider, setNewProvider] = useState('gemini');
  const [newKey, setNewKey] = useState('');
  const [bulkGroup, setBulkGroup] = useState('');
  const [bulkText, setBulkText] = useState('');
  const [usage, setUsage] = useState<RouterUsage | null>(null);
  const [agentUsage, setAgentUsage] = useState<AgentUsage | null>(null);
  const [chainTask, setChainTask] = useState('coding');
  const [chain, setChain] = useState<ChainResponse | null>(null);
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [jobPrompt, setJobPrompt] = useState('');
  // Feature 2 — task history: the job whose detail view is open (null =
  // the list). Derived from the polled `jobs` list, so the detail stays
  // live while a job runs — no separate fetch needed.
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const selectedJob = selectedJobId ? jobs.find((j) => j.id === selectedJobId) ?? null : null;
  const prevJobStatusRef = useRef<Map<string, string>>(new Map());

  // S25 L4: the 5 s Jobs poll used to call load() directly, which set
  // `loading` true on every tick and flashed the "Loading…" line even
  // though only a background refresh happened. A background load skips
  // the loading indicator only — failures still surface, and a
  // successful tick clears a stale poll error.
  const loadSeqRef = useRef(0);
  const loadInFlightRef = useRef(false);
  const load = useCallback(async (background = false) => {
    // A09-M8: single-flight background polls; A13-M2: only the
    // latest load may set state — tab/chain/poll/manual races used
    // to interleave stale results.
    if (background && loadInFlightRef.current) return;
    if (background) loadInFlightRef.current = true;
    const seq = ++loadSeqRef.current;
    const stale = () => seq !== loadSeqRef.current;
    if (!background) {
      setLoading(true);
      setError(null);
    }
    try {
      if (tab === 'keys') {
        const r = await fetch('/api/router/keys', { signal: AbortSignal.timeout(30_000) });
        const d: unknown = await loadJson(r);
        if (!stale()) { setKeys(asProviderKeys(isRecord(d) ? d.keys : undefined)); setKeysLoaded(true); }
      } else if (tab === 'usage') {
        const r = await fetch('/api/router/usage', { signal: AbortSignal.timeout(30_000) });
        const usageData = asRouterUsage(await loadJson(r)); if (!stale()) setUsage(usageData);
        // Per-agent usage (main-loop turns) — a failure here must not hide
        // the router usage above, so it has its own try/catch.
        try {
          const ar = await fetch('/api/agent-usage', { signal: AbortSignal.timeout(30_000) });
          const agentData = asAgentUsage(await loadJson(ar)); if (!stale()) setAgentUsage(agentData);
        } catch { if (!stale()) setAgentUsage(null); }
      } else if (tab === 'chain') {
        const r = await fetch(`/api/models/chain?task=${chainTask}`, { signal: AbortSignal.timeout(30_000) });
        const chainData = asChainResponse(await loadJson(r)); if (!stale()) setChain(chainData);
      } else if (tab === 'projects') {
        const r = await fetch('/api/projects', { signal: AbortSignal.timeout(30_000) });
        const d: unknown = await loadJson(r);
        if (!stale()) setProjects(asProjectRows(isRecord(d) ? d.projects : undefined));
      } else {
        // Tab is the 5-way union above and the four cases are handled,
        // so this branch is always 'jobs' — no comparison needed.
        const r = await fetch('/api/jobs', { signal: AbortSignal.timeout(15_000) });
        const d: unknown = await loadJson(r);
        if (!stale()) setJobs(asJobRows(isRecord(d) ? d.jobs : undefined));
      }
      if (background && !stale()) setError(null);
    } catch (e: unknown) {
      if (!stale()) setError(e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
        ? 'সার্ভার থেকে উত্তর আসতে দেরি হচ্ছে — আবার চেষ্টা করুন।'
        : errorMessage(e));
    } finally {
      if (background) loadInFlightRef.current = false;
      if (!background && !stale()) setLoading(false);
    }
  }, [tab, chainTask, googleAuth?.user?.uid]);

  useEffect(() => { if (open) void load(); }, [open, load]);
  // A13-H1/M5: identity change or close clears the loaded pool and
  // every key draft — a stale pool/draft must never sit under a new
  // account.
  const prevDashUidRef = useRef<string | null>(dashUid);
  useEffect(() => {
    if (prevDashUidRef.current !== dashUid) {
      prevDashUidRef.current = dashUid;
      abortKeyMutations();
      setKeys([]);
      setKeysLoaded(false);
      setNewKey('');
      setBulkText('');
      setBulkGroup('');
      setBulkResults([]);
      // Pass3 C13-M4: usage/projects/chain/error are identity-
      // scoped too — never render under the next account.
      setUsage(null);
      setAgentUsage(null);
      setProjects([]);
      setChain(null);
      setError(null);
      // B09-L2: prior account's jobs/prompt/selection never linger.
      setJobs([]);
      setJobPrompt('');
      setSelectedJobId(null);
      prevJobStatusRef.current = new Map();
    }
  }, [dashUid]);
  useEffect(() => {
    if (!open) {
      // B13-H3/L5: close cancels in-flight key mutations and clears
      // bulk results too — stale outcomes must not greet reopen.
      abortKeyMutations();
      setKeys([]);
      setKeysLoaded(false);
      setNewKey('');
      setBulkText('');
      setBulkGroup('');
      // Pass3 C13-M4: no previous-session flash on reopen.
      setUsage(null);
      setAgentUsage(null);
      setProjects([]);
      setChain(null);
      setError(null);
      // C09-L6: keep jobs + prev-status on close so terminal
      // notifications still fire with the panel closed (uid change
      // above still clears them — no prior-account leakage).
      setJobPrompt('');
      setSelectedJobId(null);
      setBulkResults([]);
    }
  }, [open]);
  // Free tier (S4): land on the requested tab when opened with one.
  useEffect(() => {
    if (open && initialTab) { setTab(initialTab); setSelectedJobId(null); }
  }, [open, initialTab]);
  // B09-L4: browser Notification on terminal transition, only when
  // permission was already granted (never prompt unprompted). First
  // sight of a job only records status — no notification spam on load.
  useEffect(() => {
    const prev = prevJobStatusRef.current;
    const next = new Map<string, string>();
    for (const j of jobs) {
      next.set(j.id, j.status);
      const before = prev.get(j.id);
      if (before && before !== j.status && (j.status === 'done' || j.status === 'failed')) {
        try {
          if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            new Notification(j.status === 'done' ? 'Background job finished' : 'Background job failed', {
              body: j.prompt.slice(0, 120),
              tag: `job-${j.id}`,
            });
          }
        } catch { /* notification is best-effort */ }
      }
    }
    prevJobStatusRef.current = next;
  }, [jobs]);
  const hasActiveJobs = jobs.some((j) => j.status === 'queued' || j.status === 'working');
  useEffect(() => {
    if (!hasActiveJobs) return;
    // C09-L6: poll while active jobs exist even with the panel closed
    // or another tab selected (30 s, jobs-only fetch) so the terminal
    // Notification fires overnight; 5 s full load only on the open
    // Jobs tab. Hidden documents still get the minimal poll.
    const jobsOnly = async (): Promise<void> => {
      try {
        const r = await fetch('/api/jobs', { signal: AbortSignal.timeout(15_000) });
        const d: unknown = await loadJson(r);
        setJobs(asJobRows(isRecord(d) ? d.jobs : undefined));
      } catch { /* notification poll is best-effort */ }
    };
    const fast = open && tab === 'jobs';
    const t = setInterval(() => {
      if (fast) {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        void load(true);
      } else {
        void jobsOnly();
      }
    }, fast ? 5000 : 30_000);
    return () => { clearInterval(t); };
  }, [open, tab, load, hasActiveJobs]);

  // B13-L5: tick once a second while a job detail is open and the
  // job is still running, so "running for…" is not stale between
  // 5 s polls.
  useEffect(() => {
    if (!open || tab !== 'jobs' || !selectedJobId) return;
    const t = setInterval(() => { setNowTick(Date.now()); }, 1000);
    return () => { clearInterval(t); };
  }, [open, tab, selectedJobId]);

  const addKey = async () => {
    if (!newKey.trim() || addingKeyRef.current || keyMutationBusyRef.current) return;
    // A13-M6: never send a key to the wrong provider — detect the
    // prefix and block a mismatch before anything leaves the browser.
    const detected = detectKeyProvider(newKey.trim());
    if (detected && detected !== newProvider) {
      setError(`এই key-টা ${detected} প্রোভাইডারের মনে হচ্ছে, ${newProvider} নয় — প্রোভাইডার বদলে আবার চেষ্টা করুন।`);
      return;
    }
    if (!detected) {
      setError('key-র ধরন চেনা যায়নি — Gemini (AIza…/AQ.…), Groq (gsk_…) বা OpenRouter (sk-or-v1-…) key বসান।');
      return;
    }
    const abort = beginKeyMutation();
    if (!abort) return;
    addingKeyRef.current = true;
    setAddingKey(true);
    setLoading(true);
    const submittedKey = newKey;
    // B13-H3: capture identity; an account switch (or close) during
    // the verify must not land/report under the new account.
    const capturedUid = dashUidRef.current;
    try {
      const res = await fetch('/api/router/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: newProvider, key: newKey.trim() }),
        signal: combinedAbortSignal(abort.signal, 60_000),
      });
      if (dashUidRef.current !== capturedUid || !openRef.current) return;
      // R2-P1-S25-M1: parse through loadJson() like load() does — a bare
      // res.json() on Render's HTML wake-up page threw a raw SyntaxError
      // before the !res.ok check ever ran.
      await loadJson(res);
      if (dashUidRef.current !== capturedUid || !openRef.current) return;
      // Pass3 C13-L1: clear only the submitted value.
      setNewKey((cur) => (cur === submittedKey ? '' : cur));
      void load();
    } catch (e: unknown) {
      if (dashUidRef.current === capturedUid && openRef.current) {
        setError(e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
          ? 'key যাচাইয়ে দেরি হচ্ছে — Keys তালিকা দেখে আবার চেষ্টা করুন।'
          : errorMessage(e));
      }
    } finally { addingKeyRef.current = false; setAddingKey(false); setLoading(false); endKeyMutation(abort); }
  };

  const removeKey = async (id: string, label?: string) => {
    if (keyMutationBusyRef.current) return;
    // C-LOW-17: confirm before a destructive delete. B13-L2: name
    // the exact row (provider + hint) so same-name keys are not
    // deleted by guesswork.
    if (!window.confirm(`Remove this provider key${label ? ` (${label})` : ''}? This cannot be undone.`)) return;
    const abort = beginKeyMutation();
    if (!abort) return;
    const capturedUid = dashUidRef.current;
    // S25 L6: the DELETE result used to be ignored entirely — a failed
    // delete was only discoverable because the key reappeared after
    // the refresh. Surface the failure instead of reloading over it.
    try {
      const res = await fetch(`/api/router/keys/${encodeURIComponent(id)}`, { method: 'DELETE', signal: combinedAbortSignal(abort.signal, 30_000) });
      const d: unknown = await parseJsonSafe(res);
      // R2-P3-S25-M1: a 2xx wake-up HTML body is not a removal — only
      // a JSON record confirms it, else the key silently stayed.
      if (!res.ok || !isRecord(d)) throw new Error(d === null ? 'The server is waking up — the key was not removed. Please try again in a few seconds.' : (isRecord(d) ? asString(d.error) : undefined) || 'Could not remove the key — please try again.');
      if (dashUidRef.current === capturedUid && openRef.current) void load();
    } catch (e: unknown) {
      // Pass3 C13-M5: identity-guard the error like add's.
      if (dashUidRef.current === capturedUid && openRef.current && !abort.signal.aborted) {
        setError(e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
          ? 'key মুছতে দেরি হচ্ছে — আবার চেষ্টা করুন।'
          : errorMessage(e));
      }
    } finally {
      endKeyMutation(abort);
    }
  };

  // ---- Bulk key entry: paste many keys at once, one per line -------------
  // Provider is auto-detected from the key prefix; unrecognized lines are
  // reported and never sent. Key VALUES are never shown back — results show
  // only provider + a 4-char hint.
  // (bulk state declared with the other key state above)
  const [bulkBusy, setBulkBusy] = useState(false);
  type BulkResult = BulkKeyResultRow;
  const [bulkResults, setBulkResults] = useState<BulkResult[]>([]);

  const detectProvider = detectKeyProvider;

  const addBulkKeys = async () => {
    const lines = bulkText.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length || bulkBusy || keyMutationBusyRef.current) return;
    const abort = beginKeyMutation();
    if (!abort) return;
    setBulkBusy(true);
    setBulkResults([]);
    // B13-H3: capture identity + an abort handle (close/identity
    // change aborts). Re-checked before every chunk and before any
    // state write, so chunks never land in another account and a
    // closed modal is never repopulated.
    const capturedUid = dashUidRef.current;
    const identityGone = (): boolean => dashUidRef.current !== capturedUid || !openRef.current || abort.signal.aborted;

    const results: BulkResult[] = [];
    const batchItems: Array<{ resultIdx: number; provider: 'gemini' | 'groq' | 'openrouter'; key: string; hint: string }> = [];
    for (const line of lines) {
      const provider = detectProvider(line);
      const hint = bulkKeyHint(line, provider !== null);
      if (!provider) {
        results.push({ provider: 'অচেনা', hint, status: 'unrecognized', message: 'প্রোভাইডার চেনা যায়নি — AIza / AQ. / gsk_ / sk-or-v1- দিয়ে শুরু হতে হবে।' });
        continue;
      }
      const resultIdx = results.push({ provider, hint, status: 'failed', message: 'যাচাই হচ্ছে…' }) - 1;
      batchItems.push({ resultIdx, provider, key: line, hint });
    }

    // A13-L4: server caps a batch at 50 — chunk client-side so a
    // 200-300 key pool paste works; indexes are per-chunk.
    // B13-M2: the server batch budget is 120 keys/min, so a large
    // paste WILL 429 part-way — wait out Retry-After and retry the
    // same chunk (bounded) instead of failing every key in it.
    let stoppedForIdentity = false;
    for (let chunkStart = 0; chunkStart < batchItems.length; chunkStart += 50) {
      if (identityGone()) { stoppedForIdentity = true; break; }
      const chunkItems = batchItems.slice(chunkStart, chunkStart + 50);
      let attempt = 0;
      for (;;) {
        attempt += 1;
        try {
          const res = await fetch('/api/router/keys', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              group: bulkGroup.trim() || undefined,
              keys: chunkItems.map((item) => ({ provider: item.provider, key: item.key })),
            }),
            // B13-M7: bounded — 50 sequential verifies get a generous
            // but finite window; close/identity aborts sooner.
            signal: combinedAbortSignal(abort.signal, 240_000),
          });
          // B13-L6: same content-type gate as everywhere else — a
          // wake-up HTML 200 is "server waking", not per-key failure.
          const d: unknown = await parseJsonSafe(res);
          if (res.status === 429 && attempt <= 4 && !identityGone()) {
            const retryAfterSec = Number(res.headers.get('Retry-After'));
            const waitMs = Math.min(65_000, Math.max(2_000, (Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec : 60) * 1000));
            for (const item of chunkItems) {
              results[item.resultIdx] = { provider: item.provider, hint: item.hint, status: 'failed', message: `সার্ভারের সীমা — ${String(Math.ceil(waitMs / 1000))} সেকেন্ড অপেক্ষা করে আবার চেষ্টা হচ্ছে…` };
            }
            if (!identityGone()) setBulkResults([...results]);
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, waitMs);
              abort.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
            });
            if (identityGone()) { stoppedForIdentity = true; }
            else continue;
            break;
          }
          if (!res.ok || d === null) {
            const msg = d === null
              ? 'সার্ভার জেগে উঠছে — কয়েক সেকেন্ড পর আবার চেষ্টা করুন।'
              : (isRecord(d) ? asString(d.error) : undefined) || `HTTP ${String(res.status)} ব্যর্থ হয়েছে`;
            for (const item of chunkItems) {
              results[item.resultIdx] = { provider: item.provider, hint: item.hint, status: 'failed', message: msg };
            }
          } else if (applyBulkChunkResults(results, chunkItems, d)) {
            // Pass3 C13-H1: index / results[] / hint-only contracts
            // all map here; added wins, unmentioned = unconfirmed.
          } else {
            // R2-P1-S25-L2: a 200 in any other shape — say plainly
            // the reply was unexpected and point at the Keys list.
            for (const item of chunkItems) {
              results[item.resultIdx] = { provider: item.provider, hint: item.hint, status: 'failed', message: 'সার্ভার অপ্রত্যাশিত উত্তর দিয়েছে — Keys তালিকায় দেখুন কী যোগ হয়েছে।' };
            }
          }
        } catch (e: unknown) {
          if (identityGone()) { stoppedForIdentity = true; break; }
          const msg = e instanceof Error && e.name === 'TimeoutError'
            ? 'যাচাইয়ে অনেক দেরি হচ্ছে — Keys তালিকা দেখে বাকিগুলো আবার চেষ্টা করুন।'
            : errorMessage(e);
          for (const item of chunkItems) {
            results[item.resultIdx] = { provider: item.provider, hint: item.hint, status: 'failed', message: msg };
          }
        }
        break;
      }
      if (stoppedForIdentity) break;
      if (!identityGone()) setBulkResults([...results]);
    }

    setBulkBusy(false);
    // B13-H3: identity changed / modal closed mid-bulk — write
    // nothing back (the identity/close effect already cleared the
    // drafts); already-submitted chunks are visible on next load.
    if (identityGone()) { endKeyMutation(abort); return; }
    if (stoppedForIdentity) {
      setError('অ্যাকাউন্ট বদলে গেছে — বাকি key যোগ করা হয়নি। আবার চেষ্টা করুন।');
    }
    setBulkResults(results);
    // R2-P2-S25-L1: keep failed/unrecognized lines for fix/retry —
    // only added/exists lines leave the box.
    setBulkText(lines.filter((_, i) => results[i]?.status === 'failed' || results[i]?.status === 'unrecognized').join('\n'));
    endKeyMutation(abort);
    void load();
  };

  // C-LOW-21(i): in-flight guard — a double-click must not queue the
  // same job twice.
  const [creatingJob, setCreatingJob] = useState(false);

  const createJob = async () => {
    if (!jobPrompt.trim() || creatingJob) return;
    // C09-L6: request Notification permission on the create gesture
    // (best-effort; never blocks queueing).
    try {
      if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
        void Notification.requestPermission().catch(() => undefined);
      }
    } catch { /* best-effort */ }
    setCreatingJob(true);
    try {
      // F8d: queue-time token identity — the server verifies this Bearer
      // token best-effort at POST /api/jobs and stamps the verified uid
      // as job.googleSub, so the job turn runs from the queuing
      // account's key pool instead of falling back to the pairing-slot
      // identity. getFreshGoogleIdToken never throws; when no token
      // exists (signed out / refresh failed) no header is sent and the
      // server falls back exactly as before. The token is never logged,
      // never put in the body, and never stored.
      const idToken = await getFreshGoogleIdToken();
      // S25 M2: the POST result used to be ignored and there was no
      // catch at all — a failed queue (4xx/5xx, or the server asleep)
      // still cleared the prompt, showed no error, and queued nothing,
      // and a thrown fetch became an unhandled rejection at the
      // `void createJob()` call site. Only clear the prompt once the
      // server has accepted the job; surface the failure otherwise.
      const res = await fetch('/api/jobs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
        },
        body: JSON.stringify({
          prompt: jobPrompt.trim(),
          ...(currentSessionId ? { sessionId: currentSessionId } : {}),
        }),
      });
      const d: unknown = await parseJsonSafe(res);
      // R2-P3-S25-M1: require a JSON record on 2xx too — wake-up HTML
      // used to fall through, clearing the prompt as if queued.
      if (!res.ok || !isRecord(d)) {
        throw new Error(
          d === null
            ? 'The server is waking up — your job was not queued. Please try again in a few seconds.'
            : (isRecord(d) ? asString(d.error) : undefined) || 'Could not queue the job — please try again.',
        );
      }
      setJobPrompt('');
      void load();
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setCreatingJob(false);
    }
  };

  const cancelJob = async (id: string) => {
    // R2-P1-S25-L1: the POST result used to be ignored with no catch —
    // a failed cancel was silent and a thrown fetch became an unhandled
    // rejection at the `void cancelJob(...)` call sites. Mirror
    // createJob: check the result and surface the failure.
    try {
      const res = await fetch(`/api/jobs/${id}/cancel`, { method: 'POST' });
      const d: unknown = await parseJsonSafe(res);
      // R2-P3-S25-M1: same 2xx record gate as createJob.
      if (!res.ok || !isRecord(d)) {
        throw new Error(
          d === null
            ? 'The server is waking up — the job was not cancelled. Please try again in a few seconds.'
            : (isRecord(d) ? asString(d.error) : undefined) || 'Could not cancel the job — please try again.',
        );
      }
      void load();
    } catch (e: unknown) {
      setError(errorMessage(e));
    }
  };

  // Clone / remix a project (Step 14): server copies projects/<id>/ + the
  // stored chat; the copy appears in this list on reload.
  const [cloningId, setCloningId] = useState<string | null>(null);
  const cloneProject = async (sessionId: string) => {
    setCloningId(sessionId);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(sessionId)}/clone`, { method: 'POST' });
      const d: unknown = await parseJsonSafe(res);
      // R2-P3-S25-M1: wake-up HTML parsed as {} and read as a
      // successful clone — require a JSON record on 2xx.
      if (!res.ok || !isRecord(d)) throw new Error(d === null ? 'The server is waking up — the project was not cloned. Please try again in a few seconds.' : (isRecord(d) ? asString(d.error) : undefined) || 'Clone failed');
      await load();
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setCloningId(null);
    }
  };

  // ---- Job detail helpers (Feature 2 — task history) ------------------
  // Duration is finishedAt - startedAt, computed — never stored.
  const formatDuration = (ms?: number | null): string => {
    if (ms == null || ms < 0) return '—';
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${String(s)}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${String(m)}m ${String(s % 60)}s`;
    const h = Math.floor(m / 60);
    return `${String(h)}h ${String(m % 60)}m`;
  };
  const formatTime = (ts?: number | null): string => (ts ? new Date(ts).toLocaleString('bn-BD') : '—');
  // Tokens by agent for one job, most tokens first (tester is 0 by
  // design — it makes no model calls).
  const jobAgentRows = (job: JobRow): Array<[string, { promptTokens: number; completionTokens: number }]> => {
    const byAgent = job.tokenUsage?.byAgent ?? {};
    return Object.entries(byAgent)
      .map(([agent, t]): [string, { promptTokens: number; completionTokens: number }] => [agent, { promptTokens: t.promptTokens ?? 0, completionTokens: t.completionTokens ?? 0 }])
      .sort((a, b) => (b[1].promptTokens + b[1].completionTokens) - (a[1].promptTokens + a[1].completionTokens));
  };

  // ---- Per-agent usage helpers (Usage tab) -------------------------------
  // Aggregate one turn's steps per agent: in/out tokens, models used,
  // request count, and whether any step was estimated (provider gave no
  // usage). Used for both the totals and the per-turn rows.
  // A20 (H42): per-turn rows render the turn's persisted byAgent /
  // byAgentPc aggregates — the retained steps are trimmed to 10, so
  // summing steps undercounts any turn with >10 steps. When a legacy
  // row has byAgent but no byAgentPc, the in/out split is marked
  // "detail trimmed" instead of being recomputed from the trimmed steps.
  type AgentRow = { in: number; out: number; tokens?: number; models: Set<string>; estimated: boolean; requests: number; trimmed?: boolean };
  // R2-P1-S25-L3: the total a row renders — a trimmed row's total lives
  // in `tokens` (in/out are 0), a split row renders in + out. Sorting
  // the byAgent branches on in + out alone dropped a high-token
  // trimmed agent to the bottom, contradicting the number shown.
  const agentRowTotal = (a: AgentRow): number => (a.trimmed ? (a.tokens ?? (a.in + a.out)) : (a.in + a.out));
  const agentRowsForTurn = (turn: AgentUsageTurn): Array<[string, AgentRow]> => {
    if (turn.byAgent) {
      const map = new Map<string, AgentRow>();
      for (const [agent, v] of Object.entries(turn.byAgent)) {
        const pc = turn.byAgentPc?.[agent];
        map.set(agent, {
          in: pc?.promptTokens ?? 0,
          out: pc?.completionTokens ?? 0,
          tokens: v.tokens ?? 0,
          models: new Set<string>(),
          estimated: false,
          requests: v.requests ?? 0,
          trimmed: pc === undefined,
        });
      }
      // Retained steps still supply the model names + estimated flag.
      for (const s of turn.steps ?? []) {
        const a = map.get(s.agent) || { in: 0, out: 0, models: new Set<string>(), estimated: false, requests: 0 };
        if (s.model) a.models.add(s.model);
        if (s.estimated) a.estimated = true;
        map.set(s.agent, a);
      }
      return [...map.entries()].sort((a, b) => agentRowTotal(b[1]) - agentRowTotal(a[1]));
    }
    const map = new Map<string, AgentRow>();
    for (const s of turn.steps ?? []) {
      const a = map.get(s.agent) || { in: 0, out: 0, models: new Set<string>(), estimated: false, requests: 0 };
      a.in += s.promptTokens ?? 0;
      a.out += s.completionTokens ?? 0;
      if (s.model) a.models.add(s.model);
      if (s.estimated) a.estimated = true;
      a.requests += s.requests ?? 1;
      map.set(s.agent, a);
    }
    return [...map.entries()].sort((a, b) => (b[1].in + b[1].out) - (a[1].in + a[1].out));
  };
  // A20 (H42): the totals section renders the SUMMARY's byAgent /
  // byAgentPc — never a re-sum of the (trimmed) per-turn steps. Legacy
  // summaries without byAgent fall back to summing the turn rows.
  const agentTotals = (usage: AgentUsage): Array<[string, AgentRow]> => {
    if (usage.byAgent) {
      const map = new Map<string, AgentRow>();
      for (const [agent, v] of Object.entries(usage.byAgent)) {
        const pc = usage.byAgentPc?.[agent];
        map.set(agent, {
          in: pc?.promptTokens ?? 0,
          out: pc?.completionTokens ?? 0,
          tokens: v.tokens ?? 0,
          models: new Set<string>(),
          estimated: false,
          requests: v.requests ?? 0,
          trimmed: pc === undefined,
        });
      }
      for (const t of usage.turns ?? []) {
        for (const s of t.steps ?? []) {
          const a = map.get(s.agent);
          if (!a) continue;
          if (s.model) a.models.add(s.model);
          if (s.estimated) a.estimated = true;
        }
      }
      return [...map.entries()].sort((a, b) => agentRowTotal(b[1]) - agentRowTotal(a[1]));
    }
    const map = new Map<string, AgentRow>();
    for (const t of usage.turns ?? []) {
      for (const [agent, row] of agentRowsForTurn(t)) {
        // S25 L5: the accumulator used to drop row.tokens — a legacy
        // turn whose byAgent row carries a total in `tokens` but 0 in
        // `in`/`out` (no byAgentPc split) rendered as 0 tok. Carry the
        // total through when the row has one, and sort on the same value
        // the row renders. Only a positive total counts: agentRowsForTurn
        // defaults a byAgent row's tokens to 0 when the server sent none,
        // and carrying that 0 into a.tokens would mask the render's
        // `tokens ?? (in + out)` fallback for an agent that also has
        // steps-only turns (or a byAgentPc split) contributing in/out.
        const a = map.get(agent) || { in: 0, out: 0, models: new Set<string>(), estimated: false, requests: 0 };
        a.in += row.in; a.out += row.out; a.requests += row.requests;
        if (row.tokens !== undefined && row.tokens > 0) a.tokens = (a.tokens ?? 0) + row.tokens;
        row.models.forEach((m) => a.models.add(m));
        if (row.estimated) a.estimated = true;
        map.set(agent, a);
      }
    }
    const totalOf = (a: AgentRow): number => a.tokens ?? (a.in + a.out);
    return [...map.entries()].sort((a, b) => totalOf(b[1]) - totalOf(a[1]));
  };

  if (!open) return null;

  const tabs: Array<{ id: Tab; label: string; icon: React.ReactNode }> = [
    { id: 'keys', label: 'Keys', icon: <Key className="w-3.5 h-3.5" /> },
    { id: 'usage', label: 'Usage', icon: <BarChart3 className="w-3.5 h-3.5" /> },
    { id: 'chain', label: 'Chain', icon: <Link2 className="w-3.5 h-3.5" /> },
    { id: 'projects', label: 'Projects', icon: <FolderOpen className="w-3.5 h-3.5" /> },
    { id: 'jobs', label: 'Jobs', icon: <Clock className="w-3.5 h-3.5" /> },
  ];

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Dashboard" tabIndex={-1} className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-2xl max-h-[85vh] flex flex-col" onClick={(e) => { e.stopPropagation(); }}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
          <h3 className="text-white font-bold">Dashboard</h3>
          <button data-modal-autofocus onClick={onClose} aria-label="Close dashboard" className="p-1.5 text-slate-400 hover:text-white"><X className="w-5 h-5" /></button>
        </div>
        <div role="tablist" aria-label="Dashboard sections" className="flex gap-1 px-5 pt-3 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {tabs.map((t) => (
            <button
              key={t.id}
              role="tab"
              id={`dashboard-tab-${t.id}`}
              aria-controls={`dashboard-panel-${t.id}`}
              aria-selected={tab === t.id}
              onClick={() => { if (tab === t.id) { void load(); } setTab(t.id); setSelectedJobId(null); }}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
                const idx = tabs.findIndex((x) => x.id === tab);
                const next = tabs[(idx + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
                setTab(next.id); setSelectedJobId(null);
                document.getElementById(`dashboard-tab-${next.id}`)?.focus();
              }}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold flex-shrink-0 whitespace-nowrap ${tab === t.id ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}
            >
              {t.icon} {t.label}
            </button>
          ))}
        </div>
        <div className="flex-1 overflow-y-auto p-5" role="tabpanel" id={`dashboard-panel-${tab}`} aria-labelledby={`dashboard-tab-${tab}`}>
          {error && (
            <p role="alert" className="text-xs text-rose-400 mb-3 flex flex-wrap items-center gap-2">
              <span className="min-w-0 break-words">{error}</span>
              <button type="button" onClick={() => { void load(); }} className="px-2 py-1 rounded-lg bg-slate-800 text-slate-200 font-semibold flex-shrink-0">আবার চেষ্টা করুন</button>
            </p>
          )}
          {loading && <p aria-live="polite" className="text-xs text-slate-400 flex items-center gap-2"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading…</p>}

          {tab === 'keys' && (
            <div>
              {/* Google sign-in account line (2026-12-06): who this pool
                  belongs to. Signed out, the same row is the sign-in
                  prompt — the list below is today's shared router pool
                  (the server scopes it by the signed-in identity). */}
              {googleAuth && (
                <div className="flex items-center justify-between gap-2 mb-3">
                  <GoogleSignInButton auth={googleAuth} variant="inline" disabled={addingKey || bulkBusy || keyMutationBusy} />
                  {googleAuth.user && (
                    <span className="text-[10px] text-slate-500 flex-shrink-0">আপনার অ্যাকাউন্টের key pool</span>
                  )}
                </div>
              )}
              {!googleAuth?.user && (
                <p className="text-[11px] text-amber-300/90 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 mb-3 leading-relaxed">
                  Google দিয়ে সাইন ইন করুন — আপনার key pool দেখতে। সাইন ইন না করলে এখানে শেয়ার করা পুল দেখাবে, আপনার নিজের key আলাদা থাকবে না।
                </p>
              )}
              {/* Free tier (S4): a keyless visitor is already covered
                  by the free tier — say so here, where they came to
                  add a key, instead of leaving "no keys" to read as
                  "nothing works". Hidden for the admin/owner, once
                  own keys exist, and when the server says the tier
                  is closed. */}
              {keysLoaded && (ownPoolKeys(keys).length === 0 || ownPoolKeys(keys).every((k) => k.status !== 'live')) && googleAuth?.user?.role !== 'admin'
                && freeTierStatus?.available === true && (
                <p className="text-[11px] text-emerald-200/90 bg-emerald-500/10 border border-emerald-500/30 rounded-lg px-3 py-2 mb-3 leading-relaxed">
                  <span className="font-bold">{freeTierBannerCopy(freeTierStatus ?? null, Boolean(googleAuth?.user)).title} — </span>
                  {freeTierBannerCopy(freeTierStatus ?? null, Boolean(googleAuth?.user)).body}
                </p>
              )}
              {/* Pass3: visible to every signed-in key holder
                  (default OFF) unless the server explicitly says
                  the free tier is closed. */}
              {googleAuth?.user
                && keysLoaded && (ownPoolKeys(keys).length > 0 || freeLanes.length > 0)
                && (freeTierStatus?.available !== false || useFreeLanes || freeLanes.length > 0) && (
                <div className="flex items-start justify-between gap-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 mb-3">
                  <p className="text-[11px] text-emerald-100/90 leading-relaxed">
                    <span className="font-bold">ফ্রি লেন ব্যবহার করুন</span> — চালু করলে চ্যাট ও ওয়েবসাইট
                    বানানোর টার্নে নিজের API key-এর বদলে ফ্রি মডেল চলবে (টার্নের সংখ্যার সীমা নেই, একসঙ্গে একজন ফ্রি
                    ব্যবহারকারী; কিছু টুল ফ্রিতে নেই; কিছু ফ্রি মডেল আপনার প্রম্পট, কোড ও চ্যাটের ইতিহাস দেখতে বা শেখার কাজে ব্যবহার করতে পারে — গোপন/ব্যক্তিগত কিছু দেবেন না)।
                    ব্যাকগ্রাউন্ড জব ও লাইভ কল সবসময় নিজের key দিয়েই চলবে। বন্ধ থাকলে সাধারণত নিজের key চলবে — তবে নিজের
                    সব key সীমায় পৌঁছে গেলে বা বন্ধ থাকলে তখনও ফ্রি সার্ভিসে যেতে পারে।
                  </p>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={useFreeLanes}
                    aria-label="ফ্রি লেন ব্যবহার করুন"
                    onClick={() => {
                      const next = !useFreeLanes;
                      // A13-M7: only flip when the choice persisted.
                      if (setUseFreeLanes(googleAuth.user?.uid, next)) {
                        setUseFreeLanesState(next);
                      } else {
                        setError('সেটিংটা সেভ করা যায়নি (ব্রাউজার স্টোরেজ বন্ধ?) — আবার চেষ্টা করুন।');
                      }
                    }}
                    className={`relative h-6 w-11 flex-shrink-0 rounded-full transition-colors ${useFreeLanes ? 'bg-emerald-500' : 'bg-slate-600'}`}
                  >
                    <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all ${useFreeLanes ? 'left-[22px]' : 'left-0.5'}`} />
                  </button>
                </div>
              )}
              {googleAuth?.user && freeLanes.length > 0 && (() => {
                const grouped = groupFreeLanes(freeLanes);
                const laneRow = (lane: FreeLaneStatus) => {
                  const pinned = preferredLane === lane.id;
                  const selectable = lane.configured && !lane.specialist;
                  const diag: FreeLaneDiagnoseResult | undefined = laneDiagnose?.lanes.find((d) => d.id === lane.id);
                  const diagBadge = diag ? (
                    <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${diag.status === 'ok' ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' : diag.status === 'fail' ? 'bg-rose-500/15 text-rose-300 border-rose-500/30' : diag.status === 'parked' ? 'bg-amber-500/15 text-amber-300 border-amber-500/30' : 'bg-slate-700/50 text-slate-400 border-slate-600/50'}`}>
                      {diag.status === 'ok'
                        ? `✓ ok${diag.latencyMs !== undefined ? ` · ${String(diag.latencyMs)}ms` : ''}`
                        : diag.status === 'fail'
                          ? `✗ fail${diag.httpStatus ? ` · HTTP ${String(diag.httpStatus)}` : ''}${diag.reason ? ` · ${diag.reason}` : ''}${diag.latencyMs !== undefined ? ` · ${String(diag.latencyMs)}ms` : ''}`
                          : diag.status === 'parked'
                            ? `parked${diag.reason ? ` · ${diag.reason}` : ''}${diag.retryAfterSeconds ? ` · ${String(diag.retryAfterSeconds)}s` : ''}`
                            : diag.status === 'not-configured' ? 'not-configured' : `skipped${diag.reason ? ` · ${diag.reason}` : ''}`}
                    </span>
                  ) : null;
                  return (
                    <button
                      key={lane.id}
                      type="button"
                      disabled={!selectable}
                      aria-pressed={pinned}
                      onClick={() => { pickFreeLane(lane); }}
                      title={lane.specialist
                        ? 'Specialist lane — general chat/coding-এ চলে না'
                        : selectable
                          ? (pinned ? 'Auto-তে ফিরতে আবার ক্লিক করুন' : 'এই লেন আগে চালাতে ক্লিক করুন')
                          : 'এই লেন এখন configured নয়'}
                      className={`w-full text-left rounded-lg border px-3 py-2 transition-colors ${pinned ? 'border-emerald-400 bg-emerald-500/15' : 'border-slate-700 bg-slate-800/60'} ${selectable ? 'hover:border-emerald-500/60 cursor-pointer' : 'opacity-60 cursor-not-allowed'}`}
                    >
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-white">{lane.label}</span>
                        {pinned && <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-500/20 text-emerald-200 border border-emerald-400/40">★ পছন্দের লেন</span>}
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${lane.available ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' : lane.configured ? 'bg-amber-500/15 text-amber-300 border-amber-500/30' : 'bg-slate-700/50 text-slate-400 border-slate-600/50'}`}>
                          {lane.available ? 'চালু (available)' : lane.parked ? 'সাময়িক বন্ধ (parked)' : lane.configured ? 'configured' : 'configured নয়'}
                        </span>
                        {diagBadge}
                        <span className="px-1.5 py-0.5 rounded text-[9px] bg-slate-700/50 text-slate-300 border border-slate-600/50">{lane.freeKind}</span>
                        {lane.modelCount > 0 && <span className="text-[10px] text-slate-400">{lane.modelCount} models</span>}
                        {lane.trainOnPrompts && <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-rose-500/15 text-rose-300 border border-rose-500/30">প্রম্পট শিখতে পারে</span>}
                        {lane.caution && <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">সতর্ক লেন (caution)</span>}
                        {lane.chatOnly && <span className="px-1.5 py-0.5 rounded text-[9px] bg-sky-500/15 text-sky-300 border border-sky-500/30">chat-only</span>}
                        {lane.specialist && <span className="px-1.5 py-0.5 rounded text-[9px] bg-violet-500/15 text-violet-300 border border-violet-500/30">specialist</span>}
                      </span>
                      {diag?.model && <span className="block text-[10px] text-slate-400 mt-1 leading-relaxed break-all">model: {diag.model}</span>}
                      {lane.note && <span className="block text-[10px] text-slate-400 mt-1 leading-relaxed">{lane.note}</span>}
                    </button>
                  );
                };
                return (
                  <div className="rounded-lg border border-slate-700 bg-slate-900/60 px-3 py-3 mb-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-bold text-white">
                        ফ্রি লেনসমূহ (Free lanes) — {grouped.configuredCount}/{freeLanes.length} configured
                      </p>
                      {googleAuth?.user?.role === 'admin' && (
                        <span className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={laneDiagnoseBusy}
                            onClick={() => { void runLaneDiagnose(false); }}
                            className="px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg text-[11px] font-semibold flex items-center gap-1"
                          >
                            {laneDiagnoseBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                            {laneDiagnoseBusy ? 'Testing…' : 'Test all providers'}
                          </button>
                          {laneDiagnose && (
                            <button
                              type="button"
                              disabled={laneDiagnoseBusy}
                              onClick={() => { void runLaneDiagnose(true); }}
                              title="Cache বাদ দিয়ে আবার live test (parked লেনও probe হবে)"
                              className="px-2.5 py-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-lg text-[11px] font-semibold"
                            >
                              Force retest
                            </button>
                          )}
                        </span>
                      )}
                    </div>
                    {laneDiagnose && (
                      <p className="text-[11px] text-slate-400 leading-relaxed mt-1">
                        Live test: {laneDiagnose.lanes.filter((d) => d.status === 'ok').length} ok ·{' '}
                        {laneDiagnose.lanes.filter((d) => d.status === 'fail').length} fail ·{' '}
                        {laneDiagnose.lanes.filter((d) => d.status === 'parked').length} parked ·{' '}
                        {laneDiagnose.lanes.filter((d) => d.status === 'not-configured').length} not-configured
                        {laneDiagnose.cached ? ' · cached result (৫ মিনিটের মধ্যে আবার test করলে একই ফল; Force retest-এ নতুন probe)' : ''}
                        {!laneDiagnose.tierEnabled ? ' · ফ্রি টিয়ার এখন বন্ধ (kill switch) — test শুধু key যাচাই করেছে' : ''}
                      </p>
                    )}
                    <p className="text-[11px] text-slate-400 leading-relaxed mt-1 mb-2">
                      {preferredLane
                        ? 'পছন্দের লেন আগে চলবে, ব্যর্থ হলে বাকি লেনগুলো। পছন্দের লেনে আবার ক্লিক করলে Auto।'
                        : 'Auto: পরিষ্কার লেন আগে, প্রম্পট-শেখা/সতর্ক লেন সবার শেষে। কোনো configured লেনে ক্লিক করলে সেটাই আগে চলবে (সতর্ক লেন হলেও — আপনার স্পষ্ট পছন্দ, উত্তরে লেবেল থাকবে)। Chat-only লেন শুধু সাধারণ চ্যাটে আগে চলবে, coding-এ নয়।'}
                    </p>
                    <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">Coding lanes</p>
                    <div className="space-y-1.5 mb-3">{grouped.coding.map(laneRow)}</div>
                    <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">Chat-only lanes</p>
                    <div className="space-y-1.5">{grouped.chatOnly.map(laneRow)}</div>
                  </div>
                );
              })()}
              <p className="text-xs text-slate-400 mb-3 leading-relaxed">
                {googleAuth?.user
                  ? `আপনার Google অ্যাকাউন্টে (${googleAuth.user.email || googleAuth.user.name || 'signed-in account'}) সেভ করা API key-গুলো এখানে থাকে। Key-এর মান কখনো দেখানো হয় না। প্রতিটি key-এর নিজের ফ্রি সীমা (RPM/RPD) থাকে।`
                  : 'এখানে API key যোগ করা যায়, তবে সাইন ইন ছাড়া যোগ করা key আলাদা করে আপনার থাকে না — আগে Google দিয়ে সাইন ইন করুন। Key-এর মান কখনো দেখানো হয় না।'}
              </p>
              <div className="space-y-2 mb-4">
                {keys.length === 0 && !error && keysLoaded && <p className="text-xs text-slate-500">এখনো কোনো API key নেই — নিচে যোগ করুন।</p>}
                {keys.slice(0, 50).map((k) => (
                  // R3 N2: the row must fit 360px with the Remove button
                  // on-screen — the left group shrinks (min-w-0) and the
                  // name + status truncate into it; the uses count hides
                  // below sm. Dialog 328px - content p-5 (40) - row px-3
                  // (24) = 264px; Remove 24 + gap 8 = 32, leaving 232
                  // for the left group (dot 8 + provider ~130 + status
                  // ~22 + 3x8 gaps = 184 fixed, name gets >= 48px).
                  <div key={k.id} className="flex items-center justify-between gap-2 bg-slate-800 border border-slate-700 rounded-xl px-3 py-2">
                    <div className="flex items-center gap-2 text-xs min-w-0">
                      <span className={`w-2 h-2 flex-shrink-0 rounded-full ${k.status === 'live' ? 'bg-emerald-400' : k.status === 'limited' ? 'bg-rose-400' : 'bg-amber-400'}`} />
                      <span className="text-white font-medium truncate">{k.name}</span>
                      {k.hint && <span className="text-slate-500 font-mono flex-shrink-0">{k.hint}</span>}
                      <span className="text-slate-400 flex-shrink-0 whitespace-nowrap">· {k.provider} · {k.source}</span>
                      {(k.disabled || k.undecryptable) && (
                        <span className="flex-shrink-0 px-1.5 py-0.5 rounded text-[9px] font-bold bg-rose-500/15 text-rose-300 border border-rose-500/30">{k.undecryptable ? 'পড়া যায়নি' : 'বন্ধ'}</span>
                      )}
                      <span className="text-slate-400 truncate">{k.status === 'live' ? 'live' : k.limitLabel || k.status}{k.retryInSec && !k.disabled ? ` (${formatRetryIn(k.retryInSec)})` : ''}</span>
                      {k.group && <span className="text-sky-300 truncate max-w-[80px] sm:max-w-[120px]">· {k.group}</span>}
                      <span className="hidden sm:inline text-slate-500">· {k.uses} uses</span>
                    </div>
                    {(k.source === 'dashboard' || k.source === 'pool') && (
                      <button disabled={keyMutationBusy} onClick={() => void removeKey(k.actionId ?? k.id, `${k.provider}${k.hint ? ` ${k.hint}` : ''}${k.group ? ` · ${k.group}` : ''}`)} className="p-1.5 flex-shrink-0 text-slate-400 hover:text-rose-400" title="Remove key" aria-label="Remove key">
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
                {keys.length > 50 && (
                  <p className="text-[11px] text-slate-500">আরও {String(keys.length - 50)}টি key আছে — প্রথম ৫০টি দেখানো হচ্ছে।</p>
                )}
              </div>
              <div className="flex gap-2">
                <select disabled={keyMutationBusy} aria-label="Key provider" value={newProvider} onChange={(e) => { setNewProvider(e.target.value); }} className="bg-slate-800 border border-slate-700 rounded-xl px-2 py-2 text-xs text-white">
                  <option value="gemini">Gemini</option>
                  <option value="groq">Groq</option>
                  <option value="openrouter">OpenRouter</option>
                </select>
                <input
                  type="password"
                  disabled={keyMutationBusy}
                  value={newKey}
                  onChange={(e) => { setNewKey(e.target.value); }}
                  placeholder="Paste a provider API key…" aria-label="Provider API key" autoComplete="off" spellCheck={false}
                  className="flex-1 min-w-0 bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                />
                <button onClick={() => void addKey()} disabled={!newKey.trim() || addingKey || keyMutationBusy} className="px-3 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold flex items-center gap-1">
                  <Plus className="w-3.5 h-3.5" /> Add
                </button>
              </div>

              {/* Bulk entry — paste all keys at once, one per line */}
              <div className="mt-5 border-t border-slate-800 pt-4">
                <p className="text-xs font-semibold text-white mb-1">একসাথে অনেক key বসান (বাল্ক)</p>
                <p className="text-[11px] text-slate-500 mb-2 leading-relaxed">
                  একটি Gmail নাম দিয়ে ওই Gmail-এর সব key (10–15টি) একসাথে পেস্ট করুন — এক লাইনে একটা key। Gemini (AIza… / AQ.…), Groq (gsk_…) ও OpenRouter (sk-or-v1-…) নিজে থেকেই চেনা হবে এবং সংরক্ষণের আগে যাচাই হবে। Key-র মান কোথাও দেখানো হয় না।
                </p>
                <input
                  type="text"
                  disabled={keyMutationBusy}
                  value={bulkGroup}
                  onChange={(e) => { setBulkGroup(e.target.value); }}
                  placeholder="Gmail / Group নাম (ঐচ্ছিক, যেমন account1@gmail.com)" aria-label="Gmail / group name (optional)"
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:outline-none mb-2"
                />
                <textarea
                  disabled={keyMutationBusy}
                  value={bulkText}
                  onChange={(e) => { setBulkText(e.target.value); }}
                  placeholder={'AIza… / AQ.…\ngsk_…\nsk-or-v1-…'}
                  rows={4}
                  aria-label="Bulk API keys, one per line" autoComplete="off" spellCheck={false}
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:outline-none font-mono resize-y"
                />
                <div className="flex items-center gap-2 mt-2">
                  <button onClick={() => void addBulkKeys()} disabled={!bulkText.trim() || bulkBusy || keyMutationBusy} className="px-3 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold flex items-center gap-1">
                    {bulkBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />} সবগুলো যোগ করুন
                  </button>
                  {bulkResults.length > 0 && (
                    <span className="text-[11px] text-slate-400">
                      {bulkResults.filter((r) => r.status === 'added').length}টি যুক্ত হয়েছে · {bulkResults.filter((r) => r.status === 'exists').length}টি আগে থেকেই ছিল · {bulkResults.filter((r) => r.status === 'failed' || r.status === 'unrecognized').length}টি ব্যর্থ
                    </span>
                  )}
                </div>
                {bulkResults.length > 0 && (
                  <div className="space-y-1.5 mt-3">
                    {bulkResults.slice(0, 50).map((r, i) => (
                      <div key={i} className="flex items-center gap-2 bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${r.status === 'added' ? 'bg-emerald-400' : r.status === 'exists' ? 'bg-amber-400' : 'bg-rose-400'}`} />
                        <span className="text-white font-medium">{r.provider}</span>
                        <span className="text-slate-500 font-mono">{r.hint}</span>
                        <span className={r.status === 'added' ? 'text-emerald-300' : r.status === 'exists' ? 'text-amber-300' : 'text-rose-300'}>
                          {r.status === 'added' ? 'যুক্ত হয়েছে' : r.status === 'exists' ? 'আগে থেকেই আছে' : r.status === 'unrecognized' ? 'চেনা যায়নি' : 'ব্যর্থ'}
                        </span>
                        {r.message && <span className="text-slate-400 truncate">{r.message}</span>}
                      </div>
                    ))}
                    {bulkResults.length > 50 && (
                      <p className="text-[11px] text-slate-500">আরও {String(bulkResults.length - 50)}টি ফল আছে — প্রথম ৫০টি দেখানো হচ্ছে।</p>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'usage' && !usage && !loading && (
            <p className="text-xs text-slate-500">{error ? 'Usage লোড হয়নি — উপরের "আবার চেষ্টা করুন" চাপুন।' : 'Usage এখনো লোড হয়নি।'}</p>
          )}
          {tab === 'usage' && usage && (
            <div>
              <p className="text-[11px] text-slate-500 mb-3 leading-relaxed">নিচের মোট হিসাব (Requests / মডেল অনুযায়ী) পুরো সার্ভারের — সব ব্যবহারকারীর মিলিয়ে। Per-agent ইতিহাস আপনার অ্যাকাউন্ট/ব্রাউজারের।</p>
              <div className="flex gap-4 text-xs text-slate-300 mb-3">
                <span>Requests: <b className="text-white">{usage.totalRequests}</b></span>
                <span>Total tokens: <b className="text-white">{usage.totalTokens.toLocaleString()}</b></span>
                <span>খরচ: <b className="text-emerald-400">ফ্রি সীমার মধ্যে হলে $0</b> (নিজের paid key যোগ করলে সেই provider-এর হিসাব আলাদা)</span>
              </div>
              {usage.byModel.length === 0 && <p className="text-xs text-slate-500">No LLM usage yet — send a message and it appears here, per model and per step.</p>}
              <div className="space-y-2">
                {usage.byModel.slice(0, 50).map((m) => (
                  <div key={m.model} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs flex flex-wrap gap-x-2 justify-between">
                    <span className="text-white font-mono break-all min-w-0">{m.model}{m.estimated ? ' ~est' : ''}</span>
                    <span className="text-slate-400">{m.requests} req · {m.promptTokens.toLocaleString()} in / {m.completionTokens.toLocaleString()} out</span>
                  </div>
                ))}
                {usage.byModel.length > 50 && (
                  <p className="text-[11px] text-slate-500">আরও {String(usage.byModel.length - 50)}টি মডেল আছে — প্রথম ৫০টি দেখানো হচ্ছে।</p>
                )}
              </div>
              {(usage.byKey?.length ?? 0) > 0 && (
                <div className="mt-4">
                  <p className="text-xs font-semibold text-white mb-2">Per-key requests</p>
                  <div className="space-y-1.5">
                    {(usage.byKey ?? []).slice(0, 50).map((k) => (
                      <div key={k.keyPrefix} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs flex flex-wrap gap-x-2 justify-between">
                        <span className="text-white font-mono">key {k.keyPrefix}…</span>
                        <span className="text-slate-400">{k.requests} req · last {k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString('bn-BD') : '—'}</span>
                      </div>
                    ))}
                    {(usage.byKey ?? []).length > 50 && (
                      <p className="text-[11px] text-slate-500">আরও {String((usage.byKey ?? []).length - 50)}টি key আছে — প্রথম ৫০টি দেখানো হচ্ছে।</p>
                    )}
                  </div>
                </div>
              )}
              <p className="text-[11px] text-slate-500 mt-3">Token counts come from the provider when reported; streaming steps report requests only. Per-turn usage (which model served each step) is shown under each chat reply.</p>

              {/* Per-agent usage (Feature 1): the main agent loop bypasses
                  the router, so its tokens never appear in the per-model
                  list above. These come from the persisted per-turn ledger
                  (data/agent-usage.json). Cost stays $0.00 — free tiers only. */}
              {agentUsage && (
                <div className="mt-5 border-t border-slate-800 pt-4">
                  <p className="text-xs font-semibold text-white mb-1">Per-agent tokens</p>
                  <p className="text-[11px] text-slate-500 mb-2 leading-relaxed">
                    Main-loop turns the router store never sees — planner, coder, reviewer, parallel coders, vision. “~est” means the provider did not report usage, so the number is a character-count estimate. Tester makes no model calls, so it is always 0.
                  </p>
                  <div className="space-y-1.5 mb-4">
                    {agentTotals(agentUsage).slice(0, 50).map(([agent, a]) => (
                      <div key={agent} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                        <span className="text-white font-medium">{agent}{a.estimated ? ' ~est' : ''}</span>
                        <span className="text-slate-500 font-mono truncate max-w-[45%]">{[...a.models].join(', ') || '—'}</span>
                        <span className="text-slate-400 shrink-0">{a.requests} req · {((a.tokens ?? (a.in + a.out))).toLocaleString()} tok {a.trimmed ? '(detail trimmed)' : `(${a.in.toLocaleString()} in / ${a.out.toLocaleString()} out)`}</span>
                      </div>
                    ))}
                    <div className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                      <span className="text-white font-medium">tester</span>
                      <span className="text-slate-500">no model calls — 0 by design</span>
                      <span className="text-slate-400 shrink-0">0 req · 0 tok</span>
                    </div>
                  </div>
                  <p className="text-xs font-semibold text-white mb-2">Per-turn history ({agentUsage.turnCount ?? 0} turns)</p>
                  {(agentUsage.turns ?? []).length === 0 && <p className="text-xs text-slate-500">No turns recorded yet — send a message and it appears here, per agent and per step.</p>}
                  <div className="space-y-2">
                    {(agentUsage.turns ?? []).slice(0, 20).map((t, i) => (
                      <div key={`${String(t.startedAt ?? '')}-${String(i)}`} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="text-white font-medium truncate" title={t.sessionId}>{(t.sessionId ?? '').slice(0, 20)}</span>
                          <span className="text-slate-400 shrink-0">{t.startedAt ? new Date(t.startedAt).toLocaleString('bn-BD') : '—'} · {(t.totalTokens ?? 0).toLocaleString()} tok</span>
                        </div>
                        {agentRowsForTurn(t).map(([agent, a]) => (
                          <div key={agent} className="flex items-center justify-between gap-2 text-[11px] mt-1">
                            <span className="text-slate-300 font-medium shrink-0">{agent}{a.estimated ? ' ~est' : ''}</span>
                            <span className="text-slate-500 font-mono truncate">{[...a.models].join(', ') || '—'}</span>
                            <span className="text-slate-400 shrink-0">{a.requests} req · {a.trimmed ? `${((a.tokens ?? (a.in + a.out))).toLocaleString()} tok (detail trimmed)` : `${a.in.toLocaleString()} in / ${a.out.toLocaleString()} out`}</span>
                          </div>
                        ))}
                        {t.directServed && <p className="text-[11px] text-slate-500 mt-1">Direct (Tier 0) — no model calls this turn.</p>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {tab === 'chain' && (
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <span className="text-xs text-slate-400">Task:</span>
              {['coding', 'planning', 'chat'].map((t) => (
                <button key={t} onClick={() => { setChainTask(t); }} className={`px-2.5 py-1 rounded-lg text-xs font-semibold ${chainTask === t ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300'}`}>{t}</button>
              ))}
              {!chain && !loading && <span className="text-xs text-slate-500">{error ? 'Chain লোড হয়নি — আবার চেষ্টা করুন।' : 'Chain লোড হচ্ছে…'}</span>}
            </div>
          )}
          {tab === 'chain' && chain && (
            <div>
              <p className="text-xs text-slate-500 mb-3 break-words">Catalog: {chain.catalog?.total ?? 0} live models ({(chain.catalog?.sources ?? []).join(', ')})</p>
              <p className="text-[11px] text-slate-500 mb-3 leading-relaxed">Chain-এর অবস্থা পুরো সার্ভারের — অন্য ব্যবহারকারীর সীমায় পৌঁছানো মডেলও এখানে limited দেখাতে পারে।</p>
              <div className="space-y-2">
                {(chain.chain ?? []).slice(0, 50).map((e, i) => (
                  <div key={`${e.provider}-${e.model}-${String(i)}`} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs flex flex-wrap gap-x-2 justify-between items-center">
                    <span className="text-white font-mono break-all min-w-0">#{i + 1} {e.model}</span>
                    <span className="text-slate-400">{e.provider} · tier {e.tier} · {e.healthy ? 'healthy' : `limited (${e.limitLabel || e.limitKind || ''})`}</span>
                  </div>
                ))}
                {(chain.chain ?? []).length > 50 && (
                  <p className="text-[11px] text-slate-500">আরও {String((chain.chain ?? []).length - 50)}টি এন্ট্রি আছে — প্রথম ৫০টি দেখানো হচ্ছে।</p>
                )}
              </div>
              <p className="text-[11px] text-slate-500 mt-3">Quality-ordered failover: on 429 / 5xx / timeout the request moves to the next entry, same task, same tier if possible. Hydrogen is first for coding, rotated across the available Gemini keys before any fallback.</p>
            </div>
          )}

          {tab === 'projects' && (
            <div>
              {projects.length === 0 && !error && <p className="text-xs text-slate-500">No built projects yet — ask the agent to build a website and it appears here. Projects persist on the server and survive closing the chat.</p>}
              <div className="space-y-2">
                {projects.slice(0, 50).map((p) => (
                  <div key={p.sessionId} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2.5 flex items-center justify-between gap-2">
                    <div className="text-xs min-w-0">
                      <p className="text-white font-medium truncate">{p.sessionId}</p>
                      <p className="text-slate-400">{p.files} files · updated {p.updatedAt ? new Date(p.updatedAt).toLocaleString('bn-BD') : '—'}</p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        onClick={() => { onSelectProject(p.sessionId); onClose(); }}
                        disabled={sessionSwitchDisabled}
                        title={sessionSwitchDisabled ? 'চ্যাট বদলাতে লাইভ কল শেষ করুন' : undefined}
                        className="px-2.5 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center gap-1"
                      >
                        <Play className="w-3 h-3" /> Open
                      </button>
                      <button
                        onClick={() => void cloneProject(p.sessionId)}
                        disabled={cloningId === p.sessionId}
                        className="px-2.5 py-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center gap-1"
                        title="এই প্রজেক্টের কপি বানান — copies its files and chat to a new project"
                      >
                        {cloningId === p.sessionId ? <Loader2 className="w-3 h-3 animate-spin" /> : <Copy className="w-3 h-3" />} Remix
                      </button>
                      <DeployButton sessionId={p.sessionId} />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'projects' && projects.length > 50 && (
            <p className="text-[11px] text-slate-500 mt-2">আরও {String(projects.length - 50)}টি প্রজেক্ট আছে — প্রথম ৫০টি দেখানো হচ্ছে।</p>
          )}
          {tab === 'jobs' && (
            <div>
              {/* Feature 2 — task history: tapping a row opens its detail
                  view (timeline, duration, files, tokens, summary, links).
                  The 5 s poll keeps both the list and the open detail live. */}
              {selectedJob ? (
                <div>
                  <button onClick={() => { setSelectedJobId(null); }} className="text-xs text-sky-300 hover:text-sky-200 flex items-center gap-1 mb-3 py-1">{/* R4 N2: py-1 (24px) — was unpadded 16px. */}
                    <ArrowLeft className="w-3.5 h-3.5" /> All jobs
                  </button>
                  <div className="flex items-start justify-between gap-2 mb-3">
                    <p className="text-sm text-white font-medium break-words">{selectedJob.prompt}</p>
                    <span className={`shrink-0 px-2 py-0.5 rounded-md text-xs ${selectedJob.status === 'done' ? 'bg-emerald-500/10 text-emerald-300' : selectedJob.status === 'failed' ? 'bg-rose-500/10 text-rose-300' : selectedJob.status === 'working' ? 'bg-sky-500/10 text-sky-300' : 'bg-slate-700 text-slate-300'}`}>{selectedJob.status}</span>
                  </div>

                  {/* Status timeline (queued → working → done/failed) */}
                  <p className="text-xs font-semibold text-white mb-1.5">Timeline</p>
                  <div className="space-y-1.5 mb-4 text-xs">
                    <div className="flex items-center gap-2">
                      <span className="w-2 h-2 rounded-full bg-slate-400 shrink-0" />
                      <span className="text-slate-300 shrink-0">Queued</span>
                      <span className="text-slate-500 truncate">{formatTime(selectedJob.createdAt)}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${selectedJob.startedAt ? 'bg-sky-400' : 'bg-slate-700'}`} />
                      <span className="text-slate-300 shrink-0">Started</span>
                      <span className="text-slate-500 truncate">{selectedJob.startedAt ? formatTime(selectedJob.startedAt) : 'not started yet'}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${selectedJob.status === 'done' ? 'bg-emerald-400' : selectedJob.status === 'failed' ? 'bg-rose-400' : 'bg-slate-700'}`} />
                      <span className="text-slate-300 shrink-0">{selectedJob.status === 'failed' ? 'Failed' : 'Finished'}</span>
                      <span className="text-slate-500 truncate">{selectedJob.finishedAt ? formatTime(selectedJob.finishedAt) : selectedJob.status === 'working' ? `running for ${formatDuration(nowTick - (selectedJob.startedAt || nowTick))}…` : '—'}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="w-2 h-2 rounded-full bg-indigo-400 shrink-0" />
                      <span className="text-slate-300 shrink-0">Duration</span>
                      <span className="text-slate-400">
                        {selectedJob.startedAt && selectedJob.finishedAt
                          ? formatDuration(selectedJob.finishedAt - selectedJob.startedAt)
                          : selectedJob.startedAt
                            ? `${formatDuration(nowTick - selectedJob.startedAt)} so far`
                            : '—'}
                      </span>
                    </div>
                    {selectedJob.note && <p className="text-[11px] text-amber-300/90 pl-4">{selectedJob.note}</p>}
                  </div>

                  {/* Files changed */}
                  <p className="text-xs font-semibold text-white mb-1.5">Files changed ({(selectedJob.filesChanged ?? []).length})</p>
                  <div className="mb-4">
                    {(selectedJob.filesChanged ?? []).length > 0 ? (
                      <div className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 max-h-32 overflow-y-auto">
                        {(selectedJob.filesChanged ?? []).slice(0, 50).map((f, fi) => (
                          <p key={`${f}-${String(fi)}`} className="text-[11px] text-slate-300 font-mono break-all">{f}</p>
                        ))}
                        {(selectedJob.filesChanged ?? []).length > 50 && (
                          <p className="text-[11px] text-slate-500">+{String((selectedJob.filesChanged ?? []).length - 50)} more</p>
                        )}
                      </div>
                    ) : (
                      <p className="text-xs text-slate-500">{selectedJob.status === 'done' ? 'No files changed this turn — or no file list was recorded (jobs finished before this update have none).' : 'No files recorded yet.'}</p>
                    )}
                  </div>

                  {/* Tokens by agent */}
                  <p className="text-xs font-semibold text-white mb-1.5">Tokens by agent</p>
                  <div className="mb-4">
                    {selectedJob.tokenUsage ? (
                      <div className="space-y-1.5">
                        <div className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-x-2">
                          <span className="text-white font-medium">Total</span>
                          <span className="text-slate-400">{((selectedJob.tokenUsage.promptTokens ?? 0) + (selectedJob.tokenUsage.completionTokens ?? 0)).toLocaleString()} tok ({(selectedJob.tokenUsage.promptTokens ?? 0).toLocaleString()} in / {(selectedJob.tokenUsage.completionTokens ?? 0).toLocaleString()} out)</span>
                        </div>
                        {jobAgentRows(selectedJob).map(([agent, t]) => (
                          <div key={agent} className="bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-x-2">
                            <span className="text-slate-300 font-medium">{agent}</span>
                            <span className="text-slate-400">{(t.promptTokens + t.completionTokens).toLocaleString()} tok ({t.promptTokens.toLocaleString()} in / {t.completionTokens.toLocaleString()} out)</span>
                          </div>
                        ))}
                        <p className="text-[11px] text-slate-500">ফ্রি সীমার মধ্যে খরচ $0; নিজের paid key থাকলে provider-এর হিসাব আলাদা।</p>
                      </div>
                    ) : (
                      <p className="text-xs text-slate-500">{selectedJob.status === 'done' ? 'No token data recorded for this turn (jobs finished before this update have none).' : 'No token data yet.'}</p>
                    )}
                  </div>

                  {/* Summary / preview / error */}
                  {selectedJob.summary && (
                    <div className="mb-4">
                      <p className="text-xs font-semibold text-white mb-1.5">Summary</p>
                      <p className="text-xs text-slate-400 leading-relaxed whitespace-pre-wrap break-words">{selectedJob.summary}</p>
                    </div>
                  )}
                  {selectedJob.previewUrl && (
                    <a href={selectedJob.previewUrl} target="_blank" rel="noreferrer" className="text-xs text-sky-300 underline inline-flex items-center gap-1 mb-4">
                      Preview <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                  {selectedJob.error && <p className="text-xs text-rose-400 mb-4">{selectedJob.error}</p>}

                  {/* Open the session (chat) and its project */}
                  <div className="flex flex-wrap gap-2">
                    {/* C-LOW-21(j): guard — a job with no sessionId must
                        never call onSelectSession(undefined). */}
                    <button
                      onClick={() => {
                        if (!selectedJob.sessionId) return;
                        if (onSelectSession) { onSelectSession(selectedJob.sessionId); } else { onSelectProject(selectedJob.sessionId); }
                        onClose();
                      }}
                      disabled={!selectedJob.sessionId || sessionSwitchDisabled}
                      className="px-3 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold flex items-center gap-1"
                      title={sessionSwitchDisabled ? 'চ্যাট বদলাতে লাইভ কল শেষ করুন' : selectedJob.sessionId ? 'এই কাজের চ্যাট খুলুন' : 'এই কাজের কোনো চ্যাট নেই'}
                    >
                      <MessageSquare className="w-3.5 h-3.5" /> Open chat
                    </button>
                    <button
                      onClick={() => { if (!selectedJob.sessionId) return; onSelectProject(selectedJob.sessionId); onClose(); }}
                      disabled={!selectedJob.sessionId || sessionSwitchDisabled}
                      title={sessionSwitchDisabled ? 'চ্যাট বদলাতে লাইভ কল শেষ করুন' : undefined}
                      className="px-3 py-2 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-xl text-xs font-semibold flex items-center gap-1"
                    >
                      <FolderOpen className="w-3.5 h-3.5" /> Open project
                    </button>
                    {(selectedJob.status === 'queued' || selectedJob.status === 'working') && (
                      <button onClick={() => void cancelJob(selectedJob.id)} className="px-3 py-2 bg-slate-800 hover:bg-rose-500/20 text-rose-300 rounded-xl text-xs font-semibold">Cancel job</button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex gap-2 mb-4">
                    <input
                      value={jobPrompt}
                      onChange={(e) => { setJobPrompt(e.target.value); }}
                      maxLength={8000}
                      placeholder='e.g. "Build me a shop website by morning" (max 8000 characters)' aria-label="Background job prompt"
                      className="flex-1 min-w-0 bg-slate-800 border border-slate-700 rounded-xl px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:outline-none"
                    />
                    <button onClick={() => void createJob()} disabled={!jobPrompt.trim() || creatingJob} className="px-3 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold">{creatingJob ? 'Queueing…' : 'Queue job'}</button>
                  </div>
                  <p className="text-[11px] text-slate-500 mb-3">Jobs run in the background; the agent works while you do other things. On Render free the service sleeps after 15 min idle, so long jobs need a keep-alive or Termux — see README. Tap a job to see its timeline, files and tokens.</p>
                  {jobs.length === 0 && !error && <p className="text-xs text-slate-500">No background jobs yet.</p>}
                  <div className="space-y-2">
                    {jobs.slice(0, 50).map((j) => (
                      <div
                        key={j.id}
                        className="bg-slate-800 border border-slate-700 hover:border-slate-500 rounded-xl px-3 py-2.5 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <button type="button" onClick={() => { setSelectedJobId(j.id); }} className="text-white font-medium truncate text-left cursor-pointer min-w-0" aria-label={`Open job: ${j.prompt}`}>{j.prompt}</button>
                          <span className="flex items-center gap-1 shrink-0">
                            <span className={`px-2 py-0.5 rounded-md ${j.status === 'done' ? 'bg-emerald-500/10 text-emerald-300' : j.status === 'failed' ? 'bg-rose-500/10 text-rose-300' : j.status === 'working' ? 'bg-sky-500/10 text-sky-300' : 'bg-slate-700 text-slate-300'}`}>{j.status}</span>
                            <ChevronRight className="w-3.5 h-3.5 text-slate-500" />
                          </span>
                        </div>
                        {j.startedAt && j.finishedAt && (
                          <p className="text-slate-500 mt-1">{formatDuration(j.finishedAt - j.startedAt)}{j.tokenUsage ? ` · ${((j.tokenUsage.promptTokens ?? 0) + (j.tokenUsage.completionTokens ?? 0)).toLocaleString()} tok` : ''}{j.filesChanged ? ` · ${String(j.filesChanged.length)} file${j.filesChanged.length === 1 ? '' : 's'}` : ''}</p>
                        )}
                        {j.summary && <p className="text-slate-400 mt-1 line-clamp-2">{j.summary}</p>}
                        {j.previewUrl && (
                          <a href={j.previewUrl} target="_blank" rel="noreferrer" onClick={(e) => { e.stopPropagation(); }} className="text-sky-300 underline inline-flex items-center gap-1 mt-1">
                            Preview <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                        {j.error && <p className="text-rose-400 mt-1">{j.error}</p>}
                        {j.status === 'queued' && (
                          <button onClick={(e) => { e.stopPropagation(); void cancelJob(j.id); }} className="text-slate-400 hover:text-rose-400 mt-1 block py-1">{/* R4 N2: py-1 (24px) — was unpadded ~16px. */}Cancel</button>
                        )}
                      </div>
                    ))}
                  </div>
                  {jobs.length > 50 && (
                    <p className="text-[11px] text-slate-500">আরও {String(jobs.length - 50)}টি জব আছে — প্রথম ৫০টি দেখানো হচ্ছে।</p>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
