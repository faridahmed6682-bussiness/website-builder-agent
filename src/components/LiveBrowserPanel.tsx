import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Globe, Hand, Bot, X, RefreshCw, AlertTriangle, MousePointerClick, Keyboard, Maximize2, Minimize2, ChevronDown, ChevronRight, Plus, CornerDownLeft, Send, StretchHorizontal, ArrowRight, ArrowLeft, RotateCw, Search, ChevronUp, Copy, Check, Upload, Download, ExternalLink, MapPin, Camera, Mic, Bell, BookOpen, Languages, Printer, FileDown, Shield, Smartphone, Monitor, History, Cookie } from 'lucide-react';
import { cn } from '../lib/utils';
import { GoogleCookieImport, SiteCookieImport } from './GoogleCookieImport';
import { BrowserProfilePanel } from './BrowserProfilePanel';
import { loadAddressHistory, normalizeBrowserUrlInput, recordAddress, type AddressHistoryStore } from '../lib/browserHistory';

/** Translate targets offered in the reader overlay (code + name) —
 * mirrors TRANSLATE_TARGET_LANGS in server/agent/liveTranslate.ts
 * (the panel cannot import server code, so it keeps its own copy). */
const TRANSLATE_LANG_OPTIONS: Array<[string, string]> = [
  ['bn', 'Bengali'],
  ['en', 'English'],
  ['hi', 'Hindi'],
  ['ur', 'Urdu'],
  ['ar', 'Arabic'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
];

/** localStorage, guarded — history is best-effort (a blocked store
 * just means no history, never a crash). */
function safeLocalStorage(): AddressHistoryStore | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

interface LiveBrowserSession {
  id: string;
  url?: string;
  /** Phase 2: navigation-history state (from GET /api/browser/live/history).
   * Undefined = not fetched yet — the back/forward buttons stay disabled
   * until the first fetch answers, so they never promise a dead click. */
  canGoBack?: boolean;
  canGoForward?: boolean;
  /** R2 M-4: true when the tab was created on the secondary worker
   * (primary down at create time). The panel shows a notice: the
   * stored sign-in cookies are mirrored to the secondary on import,
   * but a mirror made while the secondary was down does not reach
   * it, so this tab may open unsigned. */
  createdOnSecondary?: boolean;
}

/** Functional tabs updater (C-MED-8): the panel upserts against the latest
 * tabs, so an agent-opened tab can't be dropped by a stale prop snapshot
 * after an awaited network call. The parent passes its setState directly. */
export type LiveBrowserTabsUpdater = (prev: LiveBrowserSession[]) => LiveBrowserSession[];

/** The worker pool holds 4 browser contexts — a 5th live tab has none. */
export const MAX_LIVE_TABS = 4;

const POOL_FULL_MSG = 'The live browser already has 4 tabs open — close a tab first, then try again.';

interface LiveBrowserPanelProps {
  /** Live tabs open in the panel (max 4); [] = no session yet. */
  tabs: LiveBrowserSession[];
  /** Which tab is visible. */
  activeTabId: string | null;
  /** Accepts a functional updater (C-MED-8) — tab changes upsert against
   * the latest state, never a stale prop snapshot. */
  onTabsChange: (tabs: LiveBrowserSession[] | LiveBrowserTabsUpdater) => void;
  onActiveTabChange: (id: string | null) => void;
  /** Called when the user takes over — the parent stops the agent turn. */
  onTakeOver: () => void;
  /** True while an agent turn is running (Send/Stop state). */
  isAgentRunning: boolean;
  /** 'full' = the Browser tab; 'mini' = compact inline panel inside chat. */
  variant?: 'full' | 'mini';
  /** Mini only: open the full Browser tab (same session). */
  onExpand?: () => void;
  /** Mini only: hide the mini panel (the session keeps running). */
  onCollapse?: () => void;
}

type StreamStatus = 'idle' | 'connecting' | 'waking' | 'live' | 'error' | 'stalled';

/** Backoff between stream reconnect attempts while the worker wakes up:
 * 5 s, 15 s, 30 s — 3 attempts, ~50 s of retries on top of the server's
 * own wake-wait, before the hard "Stream error" appears. */
const WAKE_RETRY_DELAYS_MS = [5000, 15000, 30000];
const MAX_WAKE_RETRIES = WAKE_RETRY_DELAYS_MS.length;

/** Phase 2: how often the panel reports its open tabs for keep-alive
 * (server touches each with one frame per 5 min) and how often it
 * refreshes the active tab's navigation history (link clicks move the
 * page without the panel noticing). */
const KEEPALIVE_REPORT_MS = 5 * 60 * 1000;
const HISTORY_REFRESH_MS = 30 * 1000;
const PERMISSIONS_REFRESH_MS = 10 * 1000;

/** One message from the live-browser SSE stream. */
interface LiveStreamMessage {
  type?: string;
  image?: string;
  width?: number;
  height?: number;
  error?: string;
  /** Phase 2: the worker session is gone (idle timeout / 60-min max
   * life / worker restart) — the panel shows Restore, not wake-retry. */
  sessionGone?: boolean;
}

/** One message from the worker screencast WebSocket (via the site proxy):
 * `hello` on subscribe, `frame` with base64 JPEG data, `pong` to pings,
 * `popup` when the page opened a new window (Phase 5). */
interface LiveWsMessage {
  type?: string;
  data?: string;
  sessionId?: string;
  width?: number;
  height?: number;
  paused?: boolean;
  ts?: number;
  /** Phase 5: popup notice — the adopted popup's session id + URL. */
  url?: string;
  title?: string;
  openerSessionId?: string;
}

/** Payload sent to the worker for one user input action on the live page. */
type LiveInputEvent =
  | { type: 'click'; x: number; y: number; button: 'left' | 'right' }
  | { type: 'key'; key: string }
  | { type: 'scroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { type: 'type'; text: string };

/** JSON body returned by the live-browser API endpoints. */
type LiveApiResponse = Record<string, unknown>;

/** An error thrown by postLive for a pause-gated route (R3 S03-L2):
 * the server answers 409 + `{ paused: true }` while the user drives,
 * and postLive carries the flag on the error so handlers branch on it
 * instead of regex-testing the worker's error text for "paused". */
type LiveApiError = Error & { paused?: boolean; sessionGone?: boolean };

/** True when a postLive error is a typed pause (R3 S03-L2). */
function isPausedError(err: unknown): boolean {
  return err instanceof Error && (err as LiveApiError).paused === true;
}

/** True when a live-route JSON body carries the typed pause flag. */
function isPausedJson(json: LiveApiResponse | null): boolean {
  return json?.paused === true;
}

const LIVE_WAKING_MESSAGE = 'সার্ভার এখন জেগে উঠছে — কয়েক সেকেন্ড অপেক্ষা করে আবার চেষ্টা করুন।';

/** R2-P3-S25-L1: GET counterpart of postLive's guard — a 2xx wake-up
 * HTML body yields json === null (never {}), so poll callers keep
 * their prior state and one-shot readers show the waking message
 * instead of applying a false empty state. */
async function getLiveJson(url: string, timeoutMs = 20_000): Promise<{ res: Response; json: LiveApiResponse | null }> {
  // Pass2 B07-M6: every panel fetch is time-bounded — a hung
  // request used to overlap polls and stick busy flags forever.
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const ct = res.headers.get('content-type') || '';
  const parsed: unknown = ct.includes('application/json')
    ? await res.json().catch(() => null)
    : null;
  const json = (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
    ? parsed as LiveApiResponse
    : null;
  return { res, json };
}

async function postLive(path: string, body: Record<string, unknown>, timeoutOverrideMs?: number): Promise<LiveApiResponse> {
  const timeoutMs = timeoutOverrideMs ?? (path === 'start' ? 150_000
    : path === 'translate' || path === 'upload' ? 90_000
      : path === 'input' || path === 'action' ? 8_000
        : 35_000);
  const res = await fetch(`/api/browser/live/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  // R2-P2-S25-M5: 2xx wake-up HTML is NOT success — take-over/type/
  // goto/upload must not claim effects that never happened.
  const ct = res.headers.get('content-type') || '';
  const json = (ct.includes('application/json')
    ? await res.json().catch(() => null)
    : null) as LiveApiResponse | null;
  if (res.ok && (json === null || typeof json !== 'object')) {
    throw new Error(LIVE_WAKING_MESSAGE);
  }
  if (!res.ok) {
    const errMsg = typeof json?.error === 'string' ? json.error : undefined;
    const err = new Error(errMsg || `Live browser ${path} failed (${String(res.status)})`) as LiveApiError;
    // R3 S03-L2: carry the server's typed pause flag on the error.
    if (json?.paused === true) err.paused = true;
    if (json?.sessionGone === true) err.sessionGone = true;
    throw err;
  }
  return json ?? {};
}

/** Short tab label: the site's hostname, else "Tab N". */
function tabTitle(tab: LiveBrowserSession, index: number): string {
  try {
    const host = new URL(tab.url || '').hostname.replace(/^www\./, '');
    if (host) return host;
  } catch { /* fall through */ }
  return tab.url ? tab.url.slice(0, 18) : `Tab ${String(index + 1)}`;
}

/** One popup the worker adopted for a tab (Phase 5): a window.open /
 * target=_blank page, routed into its own live session instead of
 * being lost. The panel offers it as a tab; the user opens or
 * dismisses it. */
interface LivePopupItem {
  sessionId: string;
  url: string;
  title: string;
  openerSessionId: string;
  /** OAuth / sign-in window (server-flagged, or matched locally for
   * WS notices) — banner says "Login window" so it is not dismissed
   * as an ad popup mid-sign-in. */
  isLogin?: boolean;
}

/** Local mirror of the server's login-popup heuristic, for WS popup
 * notices that arrive before the next popups poll. */
function looksLikeLoginPopup(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const labels = parsed.hostname.toLowerCase().split('.');
    if (labels.some((l) => l === 'accounts' || l === 'login' || l === 'auth' || l === 'oauth' || l === 'sso' || l === 'signin')) return true;
    return /(^|\/|[-_])(oauth2?|login|signin|sign-in|auth)(\/|[-_]|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

/** One permission request waiting on a tab (Phase 5): the page asked
 * and the worker is holding the call until the user answers. */
interface LivePermissionItem {
  id: string;
  type: string;
  origin: string;
}

/** R3 S03-L1 — poll bail-outs: the 30 s / 10 s pollers must return the
 * previous array reference when nothing changed, so the parent never
 * re-renders from a poll (the same bail-out fetchHistory already had).
 * Compared field-by-field — a new array identity every poll used to
 * re-render the panel at least every 10 s while mounted. */
function sameDownloadList(a: LiveDownloadItem[], b: LiveDownloadItem[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((d, i) => {
    const o = b[i];
    return d.id === o.id && d.fileName === o.fileName && d.size === o.size && d.mimeType === o.mimeType && d.savedAt === o.savedAt;
  });
}

function samePermissionList(a: LivePermissionItem[], b: LivePermissionItem[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((d, i) => {
    const o = b[i];
    return d.id === o.id && d.type === o.type && d.origin === o.origin;
  });
}

/** Short label for a permission type (server-side livePermissionLabel
 * is the same wording — the panel keeps its own copy; it cannot
 * import server code). */
function permissionLabel(type: string): string {
  if (type === 'geolocation') return 'Location';
  if (type === 'camera') return 'Camera';
  if (type === 'microphone') return 'Microphone';
  if (type === 'camera+microphone') return 'Camera + microphone';
  if (type === 'notifications') return 'Notifications';
  return 'Permission';
}

/** Hostname of a URL for the banner, or the raw URL when unparseable. */
function bannerHost(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    if (host) return host;
  } catch { /* fall through */ }
  return url ? url.slice(0, 30) : '';
}

/** One file the live tab downloaded (worker GET /api/live/:id/downloads). */
interface LiveDownloadItem {
  id: string;
  fileName: string;
  size: number;
  mimeType: string;
  savedAt: string;
}

/** Human size for the downloads list ("12 KB", "1.4 MB"). */
function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${String(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Phase 3 — live-tab upload cap (bytes), mirrored from the worker:
 * the worker's express.json limit is 1 MB, so 500 KB is the safe max. */
const MAX_LIVE_UPLOAD_BYTES = 500 * 1024;

/** Build a Playwright chord for one key event ("Control+a",
 * "Control+Shift+ArrowLeft", "Enter"). A bare modifier alone sends
 * nothing — pressing Control by itself must not reach the page. */
function chordKey(e: React.KeyboardEvent | KeyboardEvent): string | null {
  const key = e.key;
  if (key === 'Control' || key === 'Meta' || key === 'Alt' || key === 'Shift') return null;
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Control');
  if (e.metaKey) parts.push('Meta');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  parts.push(key.length === 1 ? key.toLowerCase() : key);
  return parts.join('+');
}

/**
 * Live Browser tab — a live screencast of the shared live pages, now
 * with up to 4 tabs. Only the ACTIVE tab streams frames (one EventSource
 * at a time, same load as the old single tab); switching tabs reconnects
 * the stream and the first frame arrives immediately. Each tab keeps its
 * own session, URL and Take over state; closing a tab closes its worker
 * session. Taking over pauses the active tab's worker session AND stops
 * the agent turn (via onTakeOver); giving back resumes it so the
 * next agent message can drive it. The agent drives ONE tab at a time —
 * it acts on a tab, then the next (round-robin), never two at once.
 */
export const LiveBrowserPanel: React.FC<LiveBrowserPanelProps> = ({
  tabs,
  activeTabId,
  onTabsChange,
  onActiveTabChange,
  onTakeOver,
  isAgentRunning,
  variant = 'full',
  onExpand,
  onCollapse,
}) => {
  const [frame, setFrame] = useState<string | null>(null);
  const [frameSize, setFrameSize] = useState<{ w: number; h: number } | null>(null);
  const [status, setStatus] = useState<StreamStatus>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  // Take over is per tab — the worker pauses sessions individually.
  const [takenOverById, setTakenOverById] = useState<Record<string, boolean>>({});
  const [urlInput, setUrlInput] = useState('');
  const [typeText, setTypeText] = useState('');
  const [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Phase 2: the worker session died (idle timeout / 60-min max life /
  // worker restart) — the frame is dead, not sleeping. Show Restore
  // instead of the wake-retry loop: a dead session cannot be woken back.
  const [sessionGone, setSessionGone] = useState(false);
  // Phase 2: a back/forward/reload round-trip is in flight.
  const [navBusy, setNavBusy] = useState(false);
  // Phase 3 — input parity: find bar, copy-text, upload, downloads.
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCount, setFindCount] = useState(0);
  const [findIndex, setFindIndex] = useState(-1);
  const [findBusy, setFindBusy] = useState(false);
  const [findError, setFindError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [downloads, setDownloads] = useState<LiveDownloadItem[]>([]);
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  // Phase 5 — popups + permission prompts for the active tab. Popups
  // are keyed by opener (a banner per popup); permissions belong to
  // the active tab only. Dismissed popups are remembered (popup id ->
  // opener id) so the 30 s poll does not re-offer them.
  const [pendingPopups, setPendingPopups] = useState<LivePopupItem[]>([]);
  const [pendingPermissions, setPendingPermissions] = useState<LivePermissionItem[]>([]);
  const [popupBusy, setPopupBusy] = useState(false);
  const [permBusyId, setPermBusyId] = useState<string | null>(null);
  const dismissedPopupsRef = useRef<Record<string, string>>({});
  // Phase 6 — polish: reader view, translate, print/PDF, ad-block,
  // mobile viewport, address history. Ad-block + viewport are
  // per-tab (like Take over); reader/translate share one overlay.
  const [readerOpen, setReaderOpen] = useState(false);
  const [readerTitle, setReaderTitle] = useState('');
  const [readerText, setReaderText] = useState('');
  const [readerBusy, setReaderBusy] = useState(false);
  const [readerError, setReaderError] = useState<string | null>(null);
  const [translatedText, setTranslatedText] = useState<string | null>(null);
  // R2-P2-S11-M4: partial-translation warning (failed/empty chunks,
  // capped page text) shown above the translated text — the route
  // always returned the counters, the panel dropped them and a
  // partial translation looked complete.
  const [translateWarning, setTranslateWarning] = useState<string | null>(null);
  const [translateLang, setTranslateLang] = useState('bn');
  const [translateBusy, setTranslateBusy] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [adblockById, setAdblockById] = useState<Record<string, boolean>>({});
  // Third-party cookies: per tab, default OFF (safe) — only turned
  // on when a sign-in / embedded flow needs them.
  const [thirdPartyCookiesById, setThirdPartyCookiesById] = useState<Record<string, boolean>>({});
  const [viewportMobileById, setViewportMobileById] = useState<Record<string, boolean>>({});
  const [historyOpen, setHistoryOpen] = useState(false);
  // R2-P2-S25-L17: query strings (signed/tokenised URLs) never persist.
  const stripQuery = (u: string): string => {
    try { const p = new URL(u); p.search = ''; p.hash = ''; return p.toString(); } catch { return u; }
  };
  const [addressHistory, setAddressHistory] = useState<string[]>(() =>
    Array.from(new Set(loadAddressHistory(safeLocalStorage()).map(stripQuery))));
  // One-line transient feedback (upload result, copy failure) under the
  // toolbar — functional, not chrome; auto-clears after 5 s.
  const [notice, setNotice] = useState<string | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const urlDirtyRef = useRef(false);
  const urlTabRef = useRef<string | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const panelRootRef = useRef<HTMLDivElement>(null);
  // Phase 3: mouse-hover throttle (last hover sent, ms).
  const lastHoverAtRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumps to re-run the stream effect (Restart session button).
  const [streamNonce, setStreamNonce] = useState(0);
  // Fit-width zoom: the frame fills the panel width (top-anchored, pan by
  // drag/wheel) instead of letterboxed object-contain.
  const [fitWidth, setFitWidth] = useState(false);
  // View mode only: floating type row (the bottom bar is hidden there).
  const [showViewType, setShowViewType] = useState(false);
  // Touch-drag state: a finger drag scrolls the page (native-browser feel);
  // a tap (no real movement) clicks. The click is deferred until pointerup
  // for touch pointers only — mouse/pen keep the immediate click.
  const touchDragRef = useRef<{
    startClientX: number; startClientY: number;
    lastClientX: number; lastClientY: number;
    moved: boolean; startPageX: number; startPageY: number;
  } | null>(null);
  const lastTouchScrollAtRef = useRef(0);
  // S25 M3: mouse-wheel scroll throttle (last wheel event sent, ms) —
  // the mirror of lastTouchScrollAtRef above.
  const lastWheelAtRef = useRef(0);
  // Wake-retry bookkeeping: how many reconnect attempts the current
  // connect has used while the worker wakes up, and the pending retry
  // timer (cleared on tab change / unmount so a dead tab never reconnects).
  // The budget belongs to a tab, not to an effect run — a nonce-bump
  // retry must NOT reset it, or retries would never be exhausted.
  const wakeAttemptRef = useRef(0);
  const wakeBudgetTabRef = useRef<string | null>(null);
  const wakeRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Esc exits fullscreen.
  useEffect(() => {
    if (!isFullscreen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setIsFullscreen(false); };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); };
  }, [isFullscreen]);
  const frameWrapRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const hadFrameRef = useRef(false);
  // C-LOW-14: timestamp of the last frame received — the watchdog below
  // uses it to spot a frozen stream (frames stop but the badge says Live).
  const lastFrameAtRef = useRef(0);
  // Phase 2: latest active-tab id + tab list for async callbacks (a
  // late history/keep-alive response must not act on a tab the user
  // already left) and for the keep-alive interval, which reads the ref
  // so it doesn't re-subscribe on every history refresh.
  const activeTabIdRef = useRef<string | null>(null);
  useEffect(() => { activeTabIdRef.current = activeTabId; }, [activeTabId]);
  const tabsRef = useRef<LiveBrowserSession[]>([]);
  useEffect(() => { tabsRef.current = tabs; }, [tabs]);
  // R2 G5 fetch storm: the CoderView wraps onTabsChange in an inline
  // arrow, so its identity changes on every parent render — and
  // fetchHistory depended on it, so the polling effect re-subscribed
  // (and re-fetched immediately) on every render, while fetchHistory's
  // updater always returned a new array, re-rendering the parent.
  // Read the callback through a ref like tabsRef/activeTabIdRef, so
  // the fetchers are stable and the poll ticks at its designed rate.
  const onTabsChangeRef = useRef(onTabsChange);
  useEffect(() => { onTabsChangeRef.current = onTabsChange; }, [onTabsChange]);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const takenOver = activeTabId ? takenOverById[activeTabId] : false;
  // While the agent is driving, only Take over unlocks user input — the
  // user's clicks must never race the agent's tool calls on the same
  // page. Defined here (not below sendInput) so the navigation
  // handlers above can read it too (A20 M44).
  const userInputLocked = !takenOver && isAgentRunning;
  // A20 M47: incrementing translate request id — a slower earlier
  // response must never overwrite a newer language's text.
  const translateReqIdRef = useRef(0);
  // A20 L47: consecutive input failures, for one debounced notice
  // instead of silent taps that do nothing.
  const inputFailCountRef = useRef(0);
  const inputFailNoticedRef = useRef(false);
  // Pass2 B07-M6: per-poller in-flight guard + serial input queue.
  const pollInFlightRef = useRef<Set<string>>(new Set());
  const beginPoll = (key: string): boolean => {
    if (pollInFlightRef.current.has(key)) return false;
    pollInFlightRef.current.add(key);
    return true;
  };
  const endPoll = (key: string): void => { pollInFlightRef.current.delete(key); };
  // Pass3 C07-M4: bounded serial input queue — hover/scroll coalesce
  // to the latest, stale coalescable inputs drop, depth is capped.
  const inputJobsRef = useRef<Array<{
    kind: string;
    enqueuedAt: number;
    fn: () => Promise<unknown>;
    resolve: (v: never) => void;
    reject: (e: unknown) => void;
  }>>([]);
  const inputRunningRef = useRef(false);
  const pumpInputQueue = (): void => {
    if (inputRunningRef.current) return;
    const job = inputJobsRef.current.shift();
    if (!job) return;
    if ((job.kind === 'hover' || job.kind === 'scroll') && Date.now() - job.enqueuedAt > 2_000) {
      job.resolve(undefined as never);
      pumpInputQueue();
      return;
    }
    inputRunningRef.current = true;
    job.fn().then(
      (v) => { inputRunningRef.current = false; job.resolve(v as never); pumpInputQueue(); },
      (e: unknown) => { inputRunningRef.current = false; job.reject(e); pumpInputQueue(); },
    );
  };
  const enqueueInput = <T,>(fn: () => Promise<T>, kind = 'other'): Promise<T> => {
    const coalescable = kind === 'hover' || kind === 'scroll';
    if (coalescable) {
      const existing = inputJobsRef.current.findIndex((j) => j.kind === kind);
      if (existing >= 0) {
        const [old] = inputJobsRef.current.splice(existing, 1);
        old?.resolve(undefined as never);
      }
    }
    if (inputJobsRef.current.length >= 30) {
      if (coalescable) return Promise.resolve(undefined as T);
      const dropIdx = inputJobsRef.current.findIndex((j) => j.kind === 'hover' || j.kind === 'scroll');
      if (dropIdx >= 0) {
        const [old] = inputJobsRef.current.splice(dropIdx, 1);
        old?.resolve(undefined as never);
      } else if (inputJobsRef.current.length >= 60) {
        return Promise.resolve(undefined as T);
      }
    }
    return new Promise<T>((resolve, reject) => {
      inputJobsRef.current.push({
        kind,
        enqueuedAt: Date.now(),
        fn: fn as () => Promise<unknown>,
        resolve: resolve as (v: never) => void,
        reject,
      });
      pumpInputQueue();
    });
  };

  // R2 S05 L-A: the single-row toolbar hides ~half its controls at 360px
  // with no scroll cue (scrollbar hidden, no fade). Track whether the
  // row can still scroll right; a fade + chevron at the right edge says
  // so. Re-checked whenever the row's contents change (tab, history,
  // downloads, takeover state) and on every scroll.
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const [toolbarCanScrollRight, setToolbarCanScrollRight] = useState(false);
  const updateToolbarScrollCue = useCallback(() => {
    const el = toolbarRef.current;
    if (!el) return;
    setToolbarCanScrollRight(el.scrollWidth > el.clientWidth + 4 && el.scrollLeft < el.scrollWidth - el.clientWidth - 4);
  }, []);
  useEffect(() => { updateToolbarScrollCue(); }, [updateToolbarScrollCue, activeTab, tabs.length, addressHistory.length, downloads.length, takenOver]);

  // R3 S05 F5: rotating the phone (or split-screen) changes scrollWidth
  // vs clientWidth without any scroll event, so the cue went stale —
  // shown when the row now fits, or missing when it now overflows.
  // Re-check on viewport resize / orientation change too.
  useEffect(() => {
    window.addEventListener('resize', updateToolbarScrollCue);
    window.addEventListener('orientationchange', updateToolbarScrollCue);
    return () => {
      window.removeEventListener('resize', updateToolbarScrollCue);
      window.removeEventListener('orientationchange', updateToolbarScrollCue);
    };
  }, [updateToolbarScrollCue]);

  // Phase 3 — one-line transient feedback (upload result, copy
  // failure). Auto-clears after 5 s; the timer is reset per notice.
  const showNotice = useCallback((msg: string): void => {
    setNotice(msg);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => { setNotice(null); }, 5000);
  }, []);

  // Keep the URL bar in step with the active tab (agent navigations too).
  // Phase 6: every navigation the panel sees is also recorded in the
  // address history, so the URL bar can offer it instead of retyping.
  const activeTabUrl = activeTab?.url || '';
  useEffect(() => {
    // R2-P2-S25-L16: never wipe a URL the user is mid-typing on the
    // same tab; a tab switch always re-seeds the bar.
    const tabChanged = urlTabRef.current !== activeTabId;
    urlTabRef.current = activeTabId;
    if (tabChanged) urlDirtyRef.current = false;
    if (tabChanged || !urlDirtyRef.current) setUrlInput(activeTabUrl);
    if (activeTabUrl) {
      const clean = stripQuery(activeTabUrl);
      setAddressHistory(Array.from(new Set(recordAddress(safeLocalStorage(), clean).map(stripQuery))));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabId, activeTabUrl]);

  // Restart the live stream after a dead-stream error: clear the stale
  // frame/error and reconnect (new EventSource). If the worker session
  // itself is gone, the stream error carries sessionGone and the panel
  // shows Restore instead (handleRestoreTab reopens the same URL) — a
  // manual restart resets the wake-retry budget too.
  const restartStream = useCallback(() => {
    if (wakeRetryTimerRef.current) {
      clearTimeout(wakeRetryTimerRef.current);
      wakeRetryTimerRef.current = null;
    }
    wakeAttemptRef.current = 0;
    setFrame(null);
    setFrameSize(null);
    hadFrameRef.current = false;
    lastFrameAtRef.current = 0;
    setErrorMsg(null);
    setSessionGone(false);
    setStatus('connecting');
    setStreamNonce((n) => n + 1);
  }, []);

  // Phase 2 — navigation history: where one tab sits in its history
  // (back/forward button state + the URL bar after link clicks).
  // Read-only on the worker, so it answers even while the user drives.
  // Best-effort: a failed fetch leaves the buttons in their last state.
  // A gone session (502 + sessionGone) shows Restore — but only if the
  // tab is still the active one when the answer lands.
  const fetchHistory = useCallback(async (tabId: string): Promise<void> => {
    if (!beginPoll(`history:${tabId}`)) return;
    try {
      const { res, json } = await getLiveJson(`/api/browser/live/history?sessionId=${encodeURIComponent(tabId)}`);
      if (!res.ok) {
        if (json?.sessionGone === true && tabId === activeTabIdRef.current) setSessionGone(true);
        return;
      }
      if (json === null) return; // R2-P3-S25-L1: wake-up body — keep last state
      const canGoBack = json?.canGoBack === true;
      const canGoForward = json?.canGoForward === true;
      const url = typeof json?.url === 'string' ? json.url : undefined;
      onTabsChangeRef.current((prev) => {
        // Bail out when nothing changed: returning the same array
        // reference lets React skip the parent re-render entirely —
        // the old code always mapped to a new array, which re-rendered
        // the parent on every poll and fed the fetch storm.
        const tab = prev.find((t) => t.id === tabId);
        if (!tab) return prev;
        if (tab.canGoBack === canGoBack && tab.canGoForward === canGoForward && (url === undefined || tab.url === url)) {
          return prev;
        }
        return prev.map((t) => (t.id === tabId
          ? { ...t, canGoBack, canGoForward, ...(url ? { url } : {}) }
          : t));
      });
    } catch {
      /* history is best-effort — the buttons keep their last state */
    } finally {
      endPoll(`history:${tabId}`);
    }
  }, []);

  // Phase 3 — downloads for the active tab (worker hook saves page
  // downloads into a per-session temp dir). Read-only, like history —
  // NOT pause-gated, so it answers while the user drives too. Polled
  // with the history refresh (30 s); a failed fetch keeps the last list.
  const fetchDownloads = useCallback(async (tabId: string): Promise<void> => {
    if (!beginPoll(`downloads:${tabId}`)) return;
    try {
      const { res, json } = await getLiveJson(`/api/browser/live/downloads?sessionId=${encodeURIComponent(tabId)}`);
      if (!res.ok) return;
      if (json === null) return; // R2-P3-S25-L1: wake-up body — keep last state
      if (tabId !== activeTabIdRef.current) return;
      const list: unknown[] = Array.isArray(json?.downloads) ? json.downloads : [];
      const next: LiveDownloadItem[] = list
        .filter((d): d is Record<string, unknown> => typeof d === 'object' && d !== null)
        .map((d) => ({
          id: typeof d.id === 'string' ? d.id : '',
          fileName: typeof d.fileName === 'string' ? d.fileName : 'download',
          size: typeof d.size === 'number' ? d.size : 0,
          mimeType: typeof d.mimeType === 'string' ? d.mimeType : 'application/octet-stream',
          savedAt: typeof d.savedAt === 'string' ? d.savedAt : '',
        }))
        .filter((d) => d.id !== '');
      // R3 S03-L1: bail out when nothing changed — same array
      // reference, so the parent skips the re-render (see fetchHistory).
      setDownloads((prev) => (sameDownloadList(prev, next) ? prev : next));
    } catch {
      /* downloads are best-effort — the list keeps its last state */
    } finally {
      endPoll(`downloads:${tabId}`);
    }
  }, []);

  // R2 S03 L4: a stale download id used to be a plain <a> to the bytes
  // route — a 404 there downloads a JSON error blob instead of telling
  // the user anything. Re-check the live list first; a missing id shows
  // an honest error and drops the stale row, and a failed check says so
  // instead of downloading. Only a confirmed-live id navigates, so the
  // bytes route is never asked for a file that is already gone.
  const handleDownloadClick = async (e: React.MouseEvent<HTMLAnchorElement>, d: LiveDownloadItem): Promise<void> => {
    e.preventDefault();
    if (!activeTab) return;
    const bytesUrl = `/api/browser/live/downloads/${encodeURIComponent(d.id)}?sessionId=${encodeURIComponent(activeTab.id)}`;
    try {
      const { res, json } = await getLiveJson(`/api/browser/live/downloads?sessionId=${encodeURIComponent(activeTab.id)}`);
      if (!res.ok) {
        showNotice('Could not check this download — the live session may be gone. Try reopening the tab.');
        return;
      }
      // R2-P3-S25-L1: wake-up body is not "expired" — keep the row.
      if (json === null) { showNotice(LIVE_WAKING_MESSAGE); return; }
      const list: unknown[] = Array.isArray(json?.downloads) ? json.downloads : [];
      const stillThere = list.some((x) => typeof x === 'object' && x !== null && (x as Record<string, unknown>).id === d.id);
      if (!stillThere) {
        showNotice(`“${d.fileName}” is no longer available — the download expired.`);
        setDownloads((prev) => prev.filter((x) => x.id !== d.id));
        return;
      }
      // Still there — let the phone's browser download it natively.
      const a = document.createElement('a');
      a.href = bytesUrl;
      a.download = d.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      showNotice('Could not check this download — try again.');
    }
  };

  // Phase 5 — popups the active tab adopted (worker GET
  // /api/live/:id/popups). Read-only, like history/downloads — the
  // panel polls it with the history refresh (30 s) as the SSE fallback
  // for the WS popup notice, and to catch popups that opened while the
  // user watched another tab. Dismissed popups are never re-offered;
  // ones already open as tabs are never offered either.
  const fetchPopups = useCallback(async (tabId: string): Promise<void> => {
    if (!beginPoll(`popups:${tabId}`)) return;
    try {
      const { res, json } = await getLiveJson(`/api/browser/live/popups?sessionId=${encodeURIComponent(tabId)}`);
      if (!res.ok) return;
      if (json === null) return; // R2-P3-S25-L1: wake-up body — keep last state
      if (tabId !== activeTabIdRef.current) return;
      const list: unknown[] = Array.isArray(json?.popups) ? json.popups : [];
      const fresh = list
        .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null)
        .map((p) => ({
          sessionId: typeof p.sessionId === 'string' ? p.sessionId : '',
          url: typeof p.url === 'string' ? p.url : '',
          title: typeof p.title === 'string' ? p.title : '',
          isLogin: p.isLogin === true,
        }))
        .filter((p) => p.sessionId !== '');
      // Prune dismissed entries whose opener tab is gone.
      const openIds = new Set(tabsRef.current.map((t) => t.id));
      dismissedPopupsRef.current = Object.fromEntries(
        Object.entries(dismissedPopupsRef.current).filter(([, openerId]) => openIds.has(openerId)),
      );
      setPendingPopups((prev) => {
        const openTabIds = new Set(tabsRef.current.map((t) => t.id));
        const kept = prev.filter((p) => p.openerSessionId !== tabId
          || fresh.some((f) => f.sessionId === p.sessionId));
        const added = fresh
          .filter((f) => !openTabIds.has(f.sessionId)
            && !dismissedPopupsRef.current[f.sessionId]
            && !prev.some((p) => p.sessionId === f.sessionId))
          .map((f) => ({ ...f, openerSessionId: tabId }));
        // R3 S03-L1: bail out when nothing was added or dropped —
        // returning the same reference skips the parent re-render.
        if (added.length === 0 && kept.length === prev.length) return prev;
        return [...kept, ...added];
      });
    } catch {
      /* popups are best-effort — the list keeps its last state */
    } finally {
      endPoll(`popups:${tabId}`);
    }
  }, []);

  // Phase 5 — permission requests waiting on the active tab (worker
  // GET /api/live/:id/permissions). Polled with the history refresh;
  // answering one (Allow/Deny) removes it server-side, so the next
  // poll drops it from the banner.
  const fetchPermissions = useCallback(async (tabId: string): Promise<void> => {
    if (!beginPoll(`permissions:${tabId}`)) return;
    try {
      const { res, json } = await getLiveJson(`/api/browser/live/permissions?sessionId=${encodeURIComponent(tabId)}`);
      if (!res.ok) return;
      if (json === null) return; // R2-P3-S25-L1: wake-up body — keep last state
      if (tabId !== activeTabIdRef.current) return;
      const list: unknown[] = Array.isArray(json?.permissions) ? json.permissions : [];
      const next: LivePermissionItem[] = list
        .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null)
        .map((p) => ({
          id: typeof p.id === 'string' ? p.id : '',
          type: typeof p.type === 'string' ? p.type : '',
          origin: typeof p.origin === 'string' ? p.origin : '',
        }))
        .filter((p) => p.id !== '');
      // R3 S03-L1: bail out when nothing changed — same array
      // reference, so the parent skips the re-render (see fetchHistory).
      setPendingPermissions((prev) => (samePermissionList(prev, next) ? prev : next));
    } catch {
      /* permissions are best-effort — the list keeps its last state */
    } finally {
      endPoll(`permissions:${tabId}`);
    }
  }, []);

  // Phase 2 — keep the back/forward buttons and the URL bar honest:
  // refresh history for the active tab when it changes and every 30 s
  // (link clicks move the page without the panel noticing). R1 S03 L4:
  // permission requests get their own 10 s poll — the 30 s tick left a
  // page asking for location/camera blocked for up to 30 s before the
  // Allow/Deny banner appeared (popups already push over the WS).
  useEffect(() => {
    if (!activeTabId) return;
    setPendingPermissions([]);
    // R2-P2-S25-L16: per-tab UI state must not bleed across tabs.
    setReaderOpen(false);
    setReaderTitle('');
    setReaderText('');
    setReaderError(null);
    setReaderBusy(false);
    setTranslatedText(null);
    setTranslateBusy(false);
    setDownloads([]);
    setDownloadsOpen(false);
    setFindQuery('');
    setFindCount(0);
    setFindIndex(-1);
    setFindError(null);
    setTypeText('');
    void fetchHistory(activeTabId);
    void fetchDownloads(activeTabId);
    void fetchPopups(activeTabId);
    void fetchPermissions(activeTabId);
    const timer = setInterval(() => { void fetchHistory(activeTabId); void fetchDownloads(activeTabId); void fetchPopups(activeTabId); }, HISTORY_REFRESH_MS);
    const permTimer = setInterval(() => { void fetchPermissions(activeTabId); }, PERMISSIONS_REFRESH_MS);
    return () => { clearInterval(timer); clearInterval(permTimer); };
  }, [activeTabId, fetchHistory, fetchDownloads, fetchPopups, fetchPermissions]);

  // Phase 2 — background-tab keep-alive: the panel reports every live
  // tab it still has open (active + background) and the server touches
  // each with one frame per 5 min, so a background tab no longer
  // idle-dies after 10 min while the user watches another tab. The
  // server stops entries the client stops reporting (10 min), and the
  // per-session touch stops after 3 failures — never 24/7. The interval
  // reads tabsRef so it doesn't re-subscribe on every history refresh;
  // unmounting the panel clears it (the server then expires the entries).
  useEffect(() => {
    let stopped = false;
    const report = (): void => {
      if (stopped) return;
      const ids = tabsRef.current.map((t) => t.id);
      if (ids.length === 0) return;
      void fetch('/api/browser/live/keepalive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionIds: ids }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => { /* best-effort — the active stream keeps its own tab alive */ });
    };
    report();
    const timer = setInterval(report, KEEPALIVE_REPORT_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, []);

  // Phase 2 — back / forward / reload for the active tab (the agent has
  // matching browser_back / browser_forward / browser_reload tools).
  // The worker reports navigated:false instead of failing at a history
  // bound, and the buttons are disabled there anyway.
  const handleTabAction = useCallback(async (action: 'back' | 'forward' | 'reload'): Promise<void> => {
    // A20 M44: locked while the agent drives — navigating the tab the
    // agent is driving races its actions (the exact race Take-over
    // exists to prevent). Restore is exempt (it never calls this).
    if (!activeTab || navBusy || userInputLocked) return;
    const tabId = activeTab.id;
    setNavBusy(true);
    try {
      const json = await enqueueInput(() => postLive('action', { sessionId: tabId, action }));
      const result = (typeof json.result === 'object' && json.result !== null ? json.result : {}) as LiveApiResponse;
      const url = typeof result.url === 'string' ? result.url : undefined;
      onTabsChange((prev) => prev.map((t) => (t.id === tabId
        ? { ...t, ...(url ? { url } : {}) }
        : t)));
      await fetchHistory(tabId);
    } catch (err) {
      // A gone session surfaces here too (the stream may not have
      // noticed yet) — show Restore instead of a bare error.
      const msg = err instanceof Error ? err.message : '';
      if (/session is gone/i.test(msg)) setSessionGone(true);
    } finally {
      setNavBusy(false);
    }
  }, [activeTab, navBusy, userInputLocked, fetchHistory, onTabsChange]);

  // Phase 5 — open an adopted popup as a tab: registers it under the
  // opener's owner (tab cap applies — a full cap answers 429 and the
  // popup stays listed for a later retry) and switches to it. The
  // agent's drive tools do the same adoption automatically when a
  // click opens a popup.
  const handleOpenPopup = useCallback(async (popup: LivePopupItem): Promise<void> => {
    if (popupBusy) return;
    setPopupBusy(true);
    try {
      const json = await postLive('popups', { sessionId: popup.openerSessionId, popupSessionId: popup.sessionId });
      const newId = typeof json.sessionId === 'string' ? json.sessionId : popup.sessionId;
      const url = typeof json.url === 'string' && json.url ? json.url : popup.url;
      // R3 L-2: the adopted popup runs on the opener's worker — carry
      // the secondary flag onto the new tab so the saved-sign-in
      // banner shows for it. The server sends the flag (adopted from
      // a secondary opener); fall back to the opener tab's own flag,
      // which the panel already knows, if the server ever omits it.
      const openerSecondary = tabsRef.current.find((t) => t.id === popup.openerSessionId)?.createdOnSecondary === true;
      const createdOnSecondary = json.createdOnSecondary === true || openerSecondary;
      onTabsChange((prev) => (prev.some((t) => t.id === newId) ? prev : [...prev, { id: newId, url, ...(createdOnSecondary ? { createdOnSecondary: true as const } : {}) }]));
      onActiveTabChange(newId);
      setPendingPopups((prev) => prev.filter((p) => p.sessionId !== popup.sessionId));
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Could not open the popup.');
    } finally {
      setPopupBusy(false);
    }
  }, [popupBusy, onTabsChange, onActiveTabChange, showNotice]);

  // Phase 5 — dismiss a popup banner. The popup session stays on the
  // worker (idle-swept after 10 min) — dismiss only hides the offer.
  const handleDismissPopup = useCallback((popup: LivePopupItem): void => {
    dismissedPopupsRef.current[popup.sessionId] = popup.openerSessionId;
    setPendingPopups((prev) => prev.filter((p) => p.sessionId !== popup.sessionId));
  }, []);

  // Phase 5 — answer a permission request (Allow/Deny). The worker
  // grants the context permission and lets the stashed call through
  // on Allow, or rejects it with the matching denial error on Deny —
  // either way the page stops waiting.
  const handleDecidePermission = useCallback(async (req: LivePermissionItem, allow: boolean): Promise<void> => {
    if (!activeTabId || permBusyId) return;
    setPermBusyId(req.id);
    try {
      await postLive('permissions', { sessionId: activeTabId, requestId: req.id, allow });
      setPendingPermissions((prev) => prev.filter((p) => p.id !== req.id));
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Could not answer the permission.');
    } finally {
      setPermBusyId(null);
    }
  }, [activeTabId, permBusyId, showNotice]);

  // Phase 2 — session restore: the worker session died (idle timeout,
  // 60-min max life, worker restart). Reopen the same URL in a fresh
  // session and swap the dead tab for it — the tab keeps its place in
  // the strip. The old session id is gone for good; the new session
  // starts with a fresh history.
  const handleRestoreTab = useCallback(async (): Promise<void> => {
    if (!activeTab || starting) return;
    const url = activeTab.url || '';
    const oldId = activeTab.id;
    setStarting(true);
    const swapIn = (sessionId: string, newUrl: string, createdOnSecondary?: boolean): void => {
      onTabsChange((prev) => prev.map((t) => (t.id === oldId
        ? { id: sessionId, url: newUrl, canGoBack: false, canGoForward: false, ...(createdOnSecondary ? { createdOnSecondary: true as const } : {}) }
        : t)));
      onActiveTabChange(sessionId);
      setSessionGone(false);
      setErrorMsg(null);
      setFrame(null);
      hadFrameRef.current = false;
      lastFrameAtRef.current = 0;
      setStreamNonce((n) => n + 1);
    };
    try {
      const json = await postLive('start', { url: url || undefined });
      const sessionId = typeof json.sessionId === 'string' ? json.sessionId : '';
      if (!sessionId) throw new Error('The browser worker did not return a session.');
      const newUrl = typeof json.url === 'string' && json.url ? json.url : url;
      swapIn(sessionId, newUrl, json.createdOnSecondary === true ? true : undefined);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not restore the live browser tab.';
      // R3 S03-L4: restoring at a full cap fails when the probe could
      // not prove the dead tab gone ('unknown' — worker flaky at exactly
      // the wrong moment), and the dead tab keeps holding its slot.
      // The session is already proven gone by the sessionGone flag, so
      // close it first — the close drops the owner record and frees the
      // slot — then restore once. A close error is ignored: the record
      // is dropped server-side either way. If the retry still fails,
      // say plainly to close the dead tab by hand first.
      if (/tab limit|close a tab first|pool/i.test(msg)) {
        try {
          try {
            await postLive('close', { sessionId: oldId });
          } catch {
            /* already dead on the worker — the record is dropped either way */
          }
          const retry = await postLive('start', { url: url || undefined });
          const retryId = typeof retry.sessionId === 'string' ? retry.sessionId : '';
          if (!retryId) throw new Error('The browser worker did not return a session.');
          const retryUrl = typeof retry.url === 'string' && retry.url ? retry.url : url;
          swapIn(retryId, retryUrl, retry.createdOnSecondary === true ? true : undefined);
        } catch {
          setErrorMsg('Close this dead tab first, then restore — it still holds its browser slot.');
        }
      } else {
        setErrorMsg(msg);
      }
    } finally {
      setStarting(false);
    }
  }, [activeTab, starting, onTabsChange, onActiveTabChange]);

  // (Re)connect the screencast stream for the ACTIVE tab only, whenever it
  // changes. Inactive tabs fetch no frames. Tries the CDP screencast
  // WebSocket first (change-driven frames, smoother than polling); if the
  // WS is unavailable the panel falls back to the SSE stream — the stream
  // never breaks because the WS is down.
  useEffect(() => {
    setFrame(null);
    setFrameSize(null);
    hadFrameRef.current = false;
    lastFrameAtRef.current = 0;
    setErrorMsg(null);
    setSessionGone(false);
    // New tab: fresh wake-retry budget, no pending retry. A nonce-bump
    // retry re-runs this effect for the SAME tab — it keeps its budget.
    if (wakeBudgetTabRef.current !== activeTabId) {
      wakeBudgetTabRef.current = activeTabId;
      wakeAttemptRef.current = 0;
      if (wakeRetryTimerRef.current) {
        clearTimeout(wakeRetryTimerRef.current);
        wakeRetryTimerRef.current = null;
      }
    }
    if (!activeTabId) {
      setStatus('idle');
      return;
    }
    setStatus('connecting');
    let closed = false;
    let es: EventSource | null = null;
    let ws: WebSocket | null = null;
    let wsOpenTimer: ReturnType<typeof setTimeout> | null = null;
    let wsPingTimer: ReturnType<typeof setInterval> | null = null;
    let fellBack = false;
    // Phase 2: the session is gone (set by onFrameData below). The
    // wake-retry / stalled paths must not fight it — a dead session
    // cannot be woken back, and Restore owns recovery from here.
    let sessionGoneLocal = false;
    // Pass3 C07-L1: ONE teardown for both transports + timers, used
    // by every fallback/error/cleanup path (WS+SSE used to run
    // simultaneously after fallback).
    const teardownTransports = (keepSse = false): void => {
      if (wsOpenTimer) { clearTimeout(wsOpenTimer); wsOpenTimer = null; }
      if (wsPingTimer) { clearInterval(wsPingTimer); wsPingTimer = null; }
      try { ws?.close(); } catch { /* already closed */ }
      ws = null;
      if (!keepSse) {
        try { es?.close(); } catch { /* already closed */ }
        es = null;
      }
    };

    // Shared frame handling for both transports.
    const onFrameData = (data: LiveStreamMessage): void => {
      // Pass2 B07-M3: heartbeat/hello/pong are liveness — a static
      // page sends no new frames and must not read as stalled.
      if (data.type === 'heartbeat' || data.type === 'hello' || data.type === 'pong') {
        lastFrameAtRef.current = Date.now();
        return;
      }
      if (data.type === 'frame' && data.image) {
        hadFrameRef.current = true;
        lastFrameAtRef.current = Date.now();
        wakeAttemptRef.current = 0;
        setFrame(data.image);
        if (data.width && data.height) setFrameSize({ w: data.width, h: data.height });
        setStatus('live');
        setErrorMsg(null);
      } else if (data.type === 'error') {
        // Phase 2: the session is gone (idle timeout / 60-min max life /
        // worker restart) — show Restore, not the wake-retry loop. Close
        // the transports now: the SSE route already ended the stream,
        // but EventSource would auto-reconnect and hammer a dead
        // session forever. Restore (not retry) owns recovery.
        if (data.sessionGone) {
          sessionGoneLocal = true;
          setSessionGone(true);
          setStatus('error');
          setErrorMsg(data.error || 'Live browser session is gone.');
          teardownTransports();
        } else {
          setStatus('error');
          setErrorMsg(data.error || 'Live stream failed.');
        }
      }
    };
    // Stream died before any frame arrived: the Render Free worker sleeps
    // after 15 min idle — retry with backoff (5 s / 15 s / 30 s) and show
    // "waking up" instead of the hard error; the error appears only after
    // all retries are exhausted. A retry already scheduled wins — the
    // EventSource auto-reconnect must not stack timers.
    const onNoFrameError = (): void => {
      // Phase 2: the session is gone — no wake-retry. Restore owns recovery.
      if (sessionGoneLocal) {
        setStatus('error');
        setErrorMsg('Live browser session is gone.');
        return;
      }
      if (wakeRetryTimerRef.current) return;
      // Close both transports before the wake-retry so EventSource
      // auto-reconnect cannot stack against the retry.
      teardownTransports();
      if (wakeAttemptRef.current < MAX_WAKE_RETRIES) {
        const delay = WAKE_RETRY_DELAYS_MS[wakeAttemptRef.current] ?? 30000;
        wakeAttemptRef.current += 1;
        setStatus('waking');
        setErrorMsg(null);
        wakeRetryTimerRef.current = setTimeout(() => {
          wakeRetryTimerRef.current = null;
          setStreamNonce((n) => n + 1);
        }, delay);
      } else {
        // R1 S03 L3: the wake-retry budget is exhausted — stop the
        // EventSource too, or its native auto-reconnect keeps hitting the
        // stream in the background and a late frame would silently clear
        // this hard error. Restart owns recovery from here (the
        // session-gone branch already closes the transports this way).
        setStatus('error');
        setErrorMsg('Could not connect to the live browser stream. Is the browser worker running?');
      }
    };
    // Frames arrived before, then the stream died — the last frame is now
    // frozen. Mark it stalled (never leave a "Live" badge on a frozen
    // frame); the next frame heals it back to live.
    const onStalled = (): void => {
      // Phase 2: the session is gone — the stalled overlay's Restore
      // button owns recovery, not the Restart path.
      if (sessionGoneLocal) {
        setStatus('error');
        setErrorMsg('Live browser session is gone.');
        return;
      }
      setStatus('stalled');
      setErrorMsg('Stream stalled — the live picture stopped updating. Restart to reconnect.');
    };
    const startSse = (): void => {
      // R3 S05-F7: never restart the stream against a dead session —
      // the session-gone branch closes both transports, and the WS
      // onclose / open-timer below must not resurrect the SSE stream.
      if (closed || sessionGoneLocal) return;
      const source = new EventSource(`/api/browser/live/stream?sessionId=${encodeURIComponent(activeTabId)}`);
      es = source;
      source.onmessage = (ev) => {
        try {
          onFrameData(JSON.parse(String(ev.data)) as LiveStreamMessage);
        } catch {
          /* ignore malformed frames */
        }
      };
      source.onerror = () => {
        // EventSource auto-reconnects; only surface an error if no frame
        // ever arrived, otherwise keep showing the last frame.
        if (!hadFrameRef.current) onNoFrameError();
        else onStalled();
      };
    };
    const startWs = (): void => {
      if (closed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(`${proto}//${window.location.host}/api/browser/live/stream-ws?sessionId=${encodeURIComponent(activeTabId)}`);
      ws = socket;
      // WS never opened (worker down, proxy unreachable): fall back to
      // SSE instead of hanging — the wake-retry budget owns the error.
      // Pass2 B07-M3: ping every 5 s so a static page's pong keeps
      // the watchdog honest (change-driven frames alone stall it).
      wsPingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          try { socket.send(JSON.stringify({ type: 'ping' })); } catch { /* close path handles */ }
        }
      }, 5000);
      wsOpenTimer = setTimeout(() => {
        if (!hadFrameRef.current && !fellBack) {
          fellBack = true;
          teardownTransports();
          startSse();
        }
      }, 8000);
      socket.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as LiveWsMessage;
          // Pass2 B07-M3: any WS control message proves liveness.
          lastFrameAtRef.current = Date.now();
          if (msg.type === 'hello') {
            if (msg.width && msg.height) setFrameSize({ w: msg.width, h: msg.height });
            return;
          }
          if (msg.type === 'pong' || msg.type === 'heartbeat') return;
          if (msg.type === 'frame' && msg.data) {
            onFrameData({ type: 'frame', image: `data:image/jpeg;base64,${msg.data}`, width: msg.width, height: msg.height });
          }
          // Phase 5: the worker adopted a popup for this tab — offer it
          // as a tab the moment it opens (the 30 s popups poll is the
          // fallback when the WS is down). Already-open and dismissed
          // popups are never re-offered.
          if (msg.type === 'popup' && msg.sessionId) {
            const opener = msg.openerSessionId || activeTabIdRef.current || '';
            const popupId = msg.sessionId;
            const popupUrl = msg.url || '';
            const popupTitle = msg.title || '';
            // Popup origin fence (client mirror of the server's):
            // a WS notice bypasses the popups poll, so never offer
            // a non-http(s) popup (file:/javascript:/data:) here.
            if (popupUrl && popupUrl !== 'about:blank' && !/^https?:\/\//i.test(popupUrl)) return;
            setPendingPopups((prev) => {
              if (prev.some((p) => p.sessionId === popupId)) return prev;
              if (tabsRef.current.some((t) => t.id === popupId)) return prev;
              if (dismissedPopupsRef.current[popupId]) return prev;
              return [...prev, { sessionId: popupId, url: popupUrl, title: popupTitle, openerSessionId: opener, isLogin: looksLikeLoginPopup(popupUrl) }];
            });
            return;
          }
          // 'pong' and anything else: ignore.
        } catch {
          /* ignore malformed frames */
        }
      };
      socket.onerror = () => {
        // R3 S05-F7: a dead session must not fall back to SSE.
        if (closed || sessionGoneLocal) return;
        if (!hadFrameRef.current && !fellBack) {
          fellBack = true;
          teardownTransports();
          startSse();
        } else if (hadFrameRef.current) {
          // R1 S03 M3: the WS died mid-stream — fall back to SSE polling
          // instead of freezing on a stale frame until manual Restart.
          // The stalled overlay stays as the last resort if SSE fails too.
          if (!fellBack) {
            fellBack = true;
            teardownTransports();
            startSse();
          } else {
            onStalled();
          }
        }
      };
      socket.onclose = () => {
        // R3 S05-F7: a dead session must not restart SSE against it —
        // the explicit ws.close() in the session-gone branch fires
        // onclose, and without this guard it resurrected the stream
        // on the dead session (plus a possible "Stream stalled"
        // overwrite of the session-gone message). Restore owns
        // recovery from here.
        if (closed || sessionGoneLocal) return;
        if (!hadFrameRef.current && !fellBack) {
          fellBack = true;
          teardownTransports();
          startSse();
        } else if (hadFrameRef.current) {
          // R1 S03 M3: same mid-stream fallback as onerror above.
          if (!fellBack) {
            fellBack = true;
            teardownTransports();
            startSse();
          } else {
            onStalled();
          }
        }
      };
    };
    startWs();
    return () => {
      closed = true;
      if (wakeRetryTimerRef.current) {
        clearTimeout(wakeRetryTimerRef.current);
        wakeRetryTimerRef.current = null;
      }
      teardownTransports();
    };
  }, [activeTabId, streamNonce]);

  // C-LOW-14: frame-age watchdog — even without an EventSource error, a
  // stream that stops sending frames for 10 s is stalled, not live.
  useEffect(() => {
    if (status !== 'live') return;
    const t = setInterval(() => {
      if (Date.now() - lastFrameAtRef.current > 20000) {
        setStatus('stalled');
        setErrorMsg('Stream stalled — no frames or heartbeat for 20s. Restart to reconnect.');
        // Phase 2: a stall can mean the session died (60-min cap while
        // watching) — probe history; a gone session shows Restore in
        // the stalled overlay instead of Restart.
        if (activeTabId) void fetchHistory(activeTabId);
      }
    }, 5000);
    return () => { clearInterval(t); };
  }, [status, activeTabId, fetchHistory]);

  // A20 L47: a failed click/key/hover used to vanish silently
  // (`.catch(() => {})` / console.warn only) — taps that do nothing
  // with no cue to take over / retry. After 3 consecutive failures
  // show one transient notice (debounced: it does not repeat until a
  // success resets the count).
  const noteInputFailure = useCallback(() => {
    inputFailCountRef.current += 1;
    if (inputFailCountRef.current >= 3 && !inputFailNoticedRef.current) {
      inputFailNoticedRef.current = true;
      showNotice('Live browser input failed — take over to drive, or retry.');
    }
  }, [showNotice]);

  // R2-P1-S25-L9: returns whether the input landed, so an explicit
  // user action (type) can keep the text on failure instead of eating
  // it. Fire-and-forget callers ignore the boolean as before.
  const sendInput = useCallback(async (event: LiveInputEvent): Promise<boolean> => {
    if (!activeTabId) return false;
    const tabId = activeTabId;
    // Pass2 B07-M6: serial per-panel input queue — rapid click/key/
    // scroll POSTs used to arrive at the worker out of order.
    return enqueueInput(async (): Promise<boolean> => {
      try {
        await postLive('input', { sessionId: tabId, ...event });
        inputFailCountRef.current = 0;
        inputFailNoticedRef.current = false;
        return true;
      } catch (err) {
        console.warn('Live browser input failed:', err);
        noteInputFailure();
        return false;
      }
    }, event.type);
  }, [activeTabId, noteInputFailure]);

  // Map a pointer event on the displayed frame to page-viewport coords.
  // ROOT CAUSE of the dead buttons: the old code scaled against the
  // WRAPPER rect, but the <img> is object-contain inside a taller/wider
  // wrapper — the page is letterboxed, so taps mapped to the wrong page
  // point (e.g. the Google sign-in Next button never got the click).
  // Use the image's own box; taps on the letterbox (outside the page)
  // are ignored.
  const pageCoordsFromEvent = (e: React.PointerEvent | React.WheelEvent): { x: number; y: number } | null => {
    const img = imgRef.current;
    if (!img) return null;
    const imgRect = img.getBoundingClientRect();
    if (imgRect.width <= 0 || imgRect.height <= 0) return null;
    const vw = frameSize?.w || img.naturalWidth || 1366;
    const vh = frameSize?.h || img.naturalHeight || 768;
    const px = e.clientX - imgRect.left;
    const py = e.clientY - imgRect.top;
    if (px < 0 || py < 0 || px > imgRect.width || py > imgRect.height) return null;
    return {
      x: Math.max(0, Math.min(vw - 1, Math.round((px / imgRect.width) * vw))),
      y: Math.max(0, Math.min(vh - 1, Math.round((py / imgRect.height) * vh))),
    };
  };

  // Pointer events cover mouse + touch with one handler. preventDefault
  // stops the tap becoming a scroll/zoom gesture or a second synthetic
  // mouse event; the frame is focused manually so keys reach the page.
  // Touch is special: the click is deferred until pointerup — a finger
  // drag scrolls the page (native-browser feel), a tap clicks.
  const handleFramePointerDown = (e: React.PointerEvent) => {
    if (!activeTabId || userInputLocked || !e.isPrimary) return;
    e.preventDefault();
    frameWrapRef.current?.focus({ preventScroll: true });
    const pt = pageCoordsFromEvent(e);
    if (!pt) return;
    if (e.pointerType === 'touch') {
      touchDragRef.current = {
        startClientX: e.clientX, startClientY: e.clientY,
        lastClientX: e.clientX, lastClientY: e.clientY,
        moved: false, startPageX: pt.x, startPageY: pt.y,
      };
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* no capture, taps still work */ }
      return;
    }
    void sendInput({ type: 'click', x: pt.x, y: pt.y, button: e.button === 2 ? 'right' : 'left' });
  };

  // Touch drag → scroll the remote page. Throttled to ~1 event per 50 ms
  // so a fast swipe does not flood the worker with input calls.
  // Phase 3 — mouse/pen hover: moving the pointer over the frame moves
  // the remote pointer too (throttled ~1 per 150 ms), so hover menus and
  // tooltips open. Best-effort: a paused session rejects the hover
  // (agent actions are rejected while the user drives) — and a taken-over
  // tab skips sending entirely instead of spamming 409s.
  const handleFramePointerMove = (e: React.PointerEvent) => {
    if (e.pointerType !== 'touch' && e.isPrimary && activeTabId && !userInputLocked && !takenOver) {
      const now = Date.now();
      if (now - lastHoverAtRef.current >= 150) {
        lastHoverAtRef.current = now;
        const pt = pageCoordsFromEvent(e);
        if (pt) {
          // Pass2 B07-M6: hover rides the same serial input queue.
          void enqueueInput(() => postLive('action', { sessionId: activeTabId, action: 'hover', x: pt.x, y: pt.y }), 'hover')
            .then(() => { inputFailCountRef.current = 0; inputFailNoticedRef.current = false; })
            .catch(() => { noteInputFailure(); /* hover is best-effort — a paused session rejects it */ });
        }
      }
    }
    const drag = touchDragRef.current;
    if (!drag || e.pointerType !== 'touch' || !e.isPrimary) return;
    const dx = e.clientX - drag.lastClientX;
    const dy = e.clientY - drag.lastClientY;
    drag.lastClientX = e.clientX;
    drag.lastClientY = e.clientY;
    if (Math.abs(e.clientX - drag.startClientX) + Math.abs(e.clientY - drag.startClientY) > 8) {
      drag.moved = true;
    }
    if (!drag.moved) return;
    const now = Date.now();
    if (now - lastTouchScrollAtRef.current < 50) return;
    lastTouchScrollAtRef.current = now;
    // Finger up = page scrolls down, so the delta is inverted.
    const pt = pageCoordsFromEvent(e) || { x: 683, y: 384 };
    void sendInput({ type: 'scroll', x: pt.x, y: pt.y, deltaX: Math.round(-dx), deltaY: Math.round(-dy) });
  };

  // Touch pointerup: a tap (no drag) clicks at the touchdown point.
  const handleFramePointerUp = (e: React.PointerEvent) => {
    const drag = touchDragRef.current;
    touchDragRef.current = null;
    if (!drag || e.pointerType !== 'touch' || !e.isPrimary) return;
    if (drag.moved || !activeTabId || userInputLocked) return;
    void sendInput({ type: 'click', x: drag.startPageX, y: drag.startPageY, button: 'left' });
  };

  const handleFramePointerCancel = () => {
    touchDragRef.current = null;
  };

  const handleFrameKeyDown = (e: React.KeyboardEvent) => {
    if (!activeTabId || userInputLocked) return;
    // Phase 3 — panel shortcuts (Ctrl+F find, Ctrl+L focus URL, Ctrl+R
    // reload, Ctrl+T new tab, Ctrl+W close tab) run in the panel, never
    // on the live page.
    if (handlePanelShortcut(e)) return;
    // The focused frame is a remote desktop: keys go to the live page —
    // chords included ("Control+a" selects all on the page, "Control+r"
    // reloads it). A bare modifier alone sends nothing.
    const chord = chordKey(e);
    if (!chord) return;
    e.preventDefault();
    void sendInput({ type: 'key', key: chord });
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (!activeTabId || userInputLocked) return;
    // S25 M3: a trackpad scroll emits dozens of wheel events per second
    // and each one used to become a fire-and-forget POST to the worker.
    // Throttle to ~1 per 50 ms, like the touch-drag scroll above —
    // hover is throttled the same way at ~1 per 150 ms.
    const now = Date.now();
    if (now - lastWheelAtRef.current < 50) return;
    lastWheelAtRef.current = now;
    // Include the pointer position — the worker wheels at x/y.
    const pt = pageCoordsFromEvent(e) || { x: 683, y: 384 };
    void sendInput({ type: 'scroll', x: pt.x, y: pt.y, deltaX: Math.round(e.deltaX), deltaY: Math.round(e.deltaY) });
  };

  const handleGo = async (urlOverride?: string) => {
    // A20 M44: locked while the agent drives.
    if (userInputLocked) return;
    // R2-P2-S08-L3: a bare hostname (facebook.com) gains https://
    // like a real address bar — the server allowlist is unchanged.
    const url = normalizeBrowserUrlInput(urlOverride ?? urlInput);
    if (!url) return;
    setStarting(true);
    setErrorMsg(null);
    try {
      if (activeTab) {
        await enqueueInput(() => postLive('action', { sessionId: activeTab.id, action: 'goto', url }));
        // C-MED-8: functional upsert — the awaited call above means the
        // `tabs` prop may be stale (an agent-opened tab arrived meanwhile).
        onTabsChange((prev) => prev.map((t) => (t.id === activeTab.id ? { ...t, url } : t)));
        // Phase 2: a goto adds a history entry — refresh so the back
        // button enables at once instead of waiting for the 30 s tick.
        await fetchHistory(activeTab.id);
      } else {
        const started = await postLive('start', { url });
        const sessionId = typeof started.sessionId === 'string' ? started.sessionId : '';
        // S25 L1: a 200 without a sessionId used to add a tab with id
        // '' — the stream effect treats '' as falsy, so the frame area
        // showed neither the empty state nor an error, with no way to
        // recover except closing the tab. Same guard as handleRestoreTab.
        if (!sessionId) throw new Error('The browser worker did not return a session.');
        const startedUrl = typeof started.url === 'string' ? started.url : undefined;
        const tab: LiveBrowserSession = { id: sessionId, url: startedUrl || url, ...(started.createdOnSecondary === true ? { createdOnSecondary: true as const } : {}) };
        onTabsChange((prev) => [...prev, tab]);
        onActiveTabChange(tab.id);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not open that URL in the live browser.');
    } finally {
      setStarting(false);
    }
  };

  const handleNewTab = async () => {
    // A20 M44: locked while the agent drives.
    if (userInputLocked) return;
    // Refuse the 5th tab up front — the worker pool holds 4 contexts.
    if (tabs.length >= MAX_LIVE_TABS) {
      setErrorMsg(POOL_FULL_MSG);
      return;
    }
    setStarting(true);
    setErrorMsg(null);
    try {
      // R2-P3-S08-L1: normalise like handleGo — a bare hostname typed
      // in the URL bar must work from New Tab too, not only Go/Enter.
      const url = normalizeBrowserUrlInput(urlInput) || undefined;
      const started = await postLive('start', { ...(url ? { url } : {}) });
      const sessionId = typeof started.sessionId === 'string' ? started.sessionId : '';
      // S25 L1: same guard as handleGo above — never add a tab with id ''.
      if (!sessionId) throw new Error('The browser worker did not return a session.');
      const startedUrl = typeof started.url === 'string' ? started.url : undefined;
      const tab: LiveBrowserSession = { id: sessionId, url: startedUrl || url, ...(started.createdOnSecondary === true ? { createdOnSecondary: true as const } : {}) };
      // C-MED-8: functional upsert (see handleGo).
      onTabsChange((prev) => [...prev, tab]);
      onActiveTabChange(tab.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not open a new live tab.');
    } finally {
      setStarting(false);
    }
  };

  const handleTakeOver = async () => {
    if (!activeTabId) return;
    setBusy(true);
    try {
      // Pause the worker session so the agent cannot act on it while the
      // user drives. R1 S03 M2: a failed pause must NOT claim taken-over
      // state — the worker-side `paused` flag is the only thing that
      // stops a *later* agent turn from racing the user's clicks, so
      // claiming "You are driving" after a failed pause would let the
      // agent drive the same page. Surface the failure with a retry.
      await enqueueInput(() => postLive('action', { sessionId: activeTabId, action: 'pause' }));
    } catch (err) {
      setBusy(false);
      showNotice(`Could not pause the agent — ${err instanceof Error ? err.message : 'pause failed'}. Tap the takeover button to retry.`);
      return;
    }
    setBusy(false);
    setTakenOverById((prev) => ({ ...prev, [activeTabId]: true }));
    onTakeOver();
  };

  const handleGiveBack = async () => {
    if (!activeTabId) return;
    setBusy(true);
    try {
      // R1 S03 M2 (mirror image): a failed resume must NOT clear
      // taken-over state — the worker stays paused, so the agent's next
      // actions would all fail 409 while the UI claimed it was driving.
      // Keep driving and surface the failure with a retry.
      await enqueueInput(() => postLive('action', { sessionId: activeTabId, action: 'resume' }));
    } catch (err) {
      setBusy(false);
      showNotice(`Could not hand the browser back — ${err instanceof Error ? err.message : 'resume failed'}. Tap the give-back button to retry.`);
      return;
    }
    setBusy(false);
    setTakenOverById((prev) => ({ ...prev, [activeTabId]: false }));
  };

  const handleCloseTab = async (id: string) => {
    // A20 M44: locked while the agent drives (Restore is exempt — it
    // closes the dead tab through its own path, not this one).
    if (userInputLocked) return;
    try {
      await postLive('close', { sessionId: id });
    } catch (err) {
      // Pass3 C07-L6: only a gone session removes the tab — other
      // failures keep it (the worker tab may still be signed in)
      // and say so with a retry path (tap close again).
      const gone = err instanceof Error
        && ((err as LiveApiError).sessionGone === true || /session is gone|not found/i.test(err.message));
      if (!gone) {
        showNotice(`Could not close the tab — ${err instanceof Error ? err.message : 'close failed'}. Tap close again to retry.`);
        return;
      }
    }
    // A20 L48: the next active tab used to be computed from the stale
    // `tabs` prop captured before the awaited close — an agent-opened
    // tab arriving meanwhile activated the wrong tab (or none). Read
    // the live list from tabsRef (and the live active id) instead.
    const current = tabsRef.current;
    const remaining = current.filter((t) => t.id !== id);
    setTakenOverById((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id)),
    );
    // C-MED-8: functional upsert — the awaited close above means the
    // `tabs` prop may be stale (an agent-opened tab arrived meanwhile).
    onTabsChange((prev) => prev.filter((t) => t.id !== id));
    if (activeTabIdRef.current === id) {
      // Activate the tab to the left, else the new first tab, else none.
      const idx = current.findIndex((t) => t.id === id);
      const nextActive = remaining.at(Math.max(0, idx - 1)) ?? null;
      onActiveTabChange(nextActive ? nextActive.id : null);
    }
  };

  const handleType = async () => {
    if (!typeText || userInputLocked) return;
    // R2-P1-S25-L9: sendInput used to swallow its own errors, so a
    // single failed send silently ate the typed text and the notice
    // only appeared after 3 consecutive failures. Clear only on
    // success; on failure keep the text and say so right away.
    const ok = await sendInput({ type: 'type', text: typeText });
    if (ok) {
      setTypeText('');
    } else {
      showNotice('Live browser input failed — take over to drive, or retry.');
    }
  };

  // Enter on the page — e.g. advance Google sign-in after typing the
  // email, without having to tap the Next button.
  const handlePressEnter = async () => {
    if (!activeTabId || userInputLocked) return;
    await sendInput({ type: 'key', key: 'Enter' });
  };

  // Phase 3 — panel keyboard shortcuts. Ctrl+F opens the find bar,
  // Ctrl+L focuses the URL bar, Ctrl+R reloads, Ctrl+T opens a new tab,
  // Ctrl+W closes the active tab. Returns true when the chord was
  // handled in the panel (the caller must not forward it to the page).
  // Called from the frame, the URL/type inputs, and the window backstop
  // below — the inputs' React handlers run first, so a handled chord
  // never reaches the backstop (defaultPrevented gate).
  const handlePanelShortcut = useCallback((e: React.KeyboardEvent | KeyboardEvent): boolean => {
    if (!e.ctrlKey && !e.metaKey) return false;
    const key = e.key.toLowerCase();
    if (key === 'f') {
      // The find bar lives in the full tab only — in the mini panel the
      // chord falls through to the page instead (its own in-page find).
      if (variant === 'mini' || !activeTab) return false;
      e.preventDefault();
      setFindOpen(true);
      setFindError(null);
      setTimeout(() => { findInputRef.current?.focus(); findInputRef.current?.select(); }, 0);
      return true;
    }
    if (key === 'l') {
      e.preventDefault();
      urlInputRef.current?.focus();
      urlInputRef.current?.select();
      return true;
    }
    if (key === 'r') {
      if (!activeTab) return false;
      e.preventDefault();
      void handleTabAction('reload');
      return true;
    }
    if (key === 't') {
      e.preventDefault();
      void handleNewTab();
      return true;
    }
    if (key === 'w') {
      if (!activeTab) return false;
      e.preventDefault();
      void handleCloseTab(activeTab.id);
      return true;
    }
    return false;
  }, [activeTab, handleTabAction, handleNewTab, handleCloseTab, variant]);

  // Phase 3 — window backstop for the shortcuts: when focus sits on a
  // toolbar button or tab chip (no React key handler of its own), the
  // chords still work. Only fires for keys pressed inside this panel,
  // and never for a chord an input already handled.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (!panelRootRef.current?.contains(e.target as Node)) return;
      void handlePanelShortcut(e);
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); };
  }, [handlePanelShortcut]);

  // Phase 3 — find on the page: count matches, jump to match `index`
  // (wraps on the server). A miss is "No match", not an error. While the
  // session is paused (user took over), the worker rejects the evaluate
  // behind find — the bar says so plainly instead of failing silently.
  const handleFind = useCallback(async (direction: 'first' | 'next' | 'prev'): Promise<void> => {
    if (!activeTab || findBusy) return;
    const query = findQuery.trim();
    if (!query) {
      findInputRef.current?.focus();
      return;
    }
    const index = direction === 'first' ? 0 : direction === 'next' ? findIndex + 1 : findIndex - 1;
    setFindBusy(true);
    setFindError(null);
    try {
      const json = await postLive('find', { sessionId: activeTab.id, query, index });
      setFindCount(typeof json.count === 'number' ? json.count : 0);
      setFindIndex(typeof json.index === 'number' ? json.index : -1);
      if (json.found !== true) setFindError('No match');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Find failed.';
      if (/session is gone/i.test(msg)) setSessionGone(true);
      else setFindError(isPausedError(err) ? 'Paused while you drive' : msg);
    } finally {
      setFindBusy(false);
    }
  }, [activeTab, findBusy, findQuery, findIndex]);

  // Phase 3 — close the find bar and clear the highlight on the page.
  const handleFindClose = useCallback(async (): Promise<void> => {
    setFindOpen(false);
    setFindQuery('');
    setFindCount(0);
    setFindIndex(-1);
    setFindError(null);
    if (!activeTab) return;
    try {
      await postLive('find-clear', { sessionId: activeTab.id });
    } catch {
      /* clearing the highlight is best-effort */
    }
  }, [activeTab]);

  // Phase 3 — copy the page's visible text. True text selection is
  // impossible on an image stream — this read path is the honest
  // substitute. Clipboard API first, transient-textarea fallback second.
  const handleCopyText = useCallback(async (): Promise<void> => {
    if (!activeTab) return;
    try {
      const { res, json } = await getLiveJson(`/api/browser/live/text?sessionId=${encodeURIComponent(activeTab.id)}`, 45_000);
      if (!res.ok) {
        const msg = typeof json?.error === 'string' ? json.error : 'Could not read the page text.';
        if (/session is gone/i.test(msg)) setSessionGone(true);
        else showNotice(isPausedJson(json) ? 'Paused while you drive' : msg);
        return;
      }
      if (json === null) { showNotice(LIVE_WAKING_MESSAGE); return; }
      const text = typeof json?.text === 'string' ? json.text : '';
      if (!text) {
        showNotice('No text on this page.');
        return;
      }
      let done = false;
      try {
        await navigator.clipboard.writeText(text);
        done = true;
      } catch {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          // eslint-disable-next-line @typescript-eslint/no-deprecated -- execCommand('copy') is the fallback for browsers where the async Clipboard API is unavailable; no drop-in replacement exists for a sync copy from a transient element.
          done = document.execCommand('copy');
          document.body.removeChild(ta);
        } catch {
          done = false;
        }
      }
      if (done) {
        setCopied(true);
        setTimeout(() => { setCopied(false); }, 2000);
      } else {
        showNotice('Copy failed — the clipboard is unavailable here.');
      }
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Could not read the page text.');
    }
  }, [activeTab, showNotice]);

  // Phase 3 — upload a file to the live page (file picker in the
  // toolbar). The worker sets it on the page's file input (focused input
  // wins, else the first visible one). 500 KB cap, enforced here and on
  // the worker; the file travels as base64 in JSON.
  const handleUploadPicked = useCallback(async (file: File): Promise<void> => {
    if (!activeTab) return;
    if (file.size === 0) {
      showNotice('That file is empty.');
      return;
    }
    if (file.size > MAX_LIVE_UPLOAD_BYTES) {
      showNotice('File is too large — live-tab uploads are capped at 500 KB.');
      return;
    }
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = reader.result;
          const text = typeof result === 'string' ? result : '';
          const comma = text.indexOf(',');
          resolve(comma >= 0 ? text.slice(comma + 1) : text);
        };
        reader.onerror = () => { reject(new Error('Could not read the file.')); };
        reader.readAsDataURL(file);
      });
      await postLive('upload', {
        sessionId: activeTab.id,
        fileName: file.name,
        mimeType: file.type || 'application/octet-stream',
        base64,
      });
      showNotice(`Uploaded ${file.name} — set on the page's file input.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upload failed.';
      if (/session is gone/i.test(msg)) setSessionGone(true);
      else showNotice(isPausedError(err) ? 'Paused while you drive' : msg);
    }
  }, [activeTab, showNotice]);

  // Phase 6 — reader view: the page as a clean article (navigation /
  // ads / forms stripped), in the overlay below the toolbar. The
  // worker's evaluate behind it is pause-gated like find/copy-text —
  // while the user has taken over it answers 409 and the overlay says
  // "Paused while you drive" instead of failing silently.
  const handleReader = useCallback(async (): Promise<void> => {
    if (!activeTab) return;
    setReaderOpen(true);
    setTranslatedText(null);
    setTranslateWarning(null);
    setReaderError(null);
    setReaderBusy(true);
    try {
      const { res, json } = await getLiveJson(`/api/browser/live/reader?sessionId=${encodeURIComponent(activeTab.id)}`, 45_000);
      if (!res.ok) {
        const msg = typeof json?.error === 'string' ? json.error : 'Could not read the page as an article.';
        if (/session is gone/i.test(msg)) setSessionGone(true);
        else setReaderError(isPausedJson(json) ? 'Paused while you drive' : msg);
        return;
      }
      if (json === null) { setReaderError(LIVE_WAKING_MESSAGE); return; }
      setReaderTitle(typeof json?.title === 'string' ? json.title : '');
      const text = typeof json?.text === 'string' ? json.text : '';
      setReaderText(text);
      if (!text) setReaderError('No article text on this page.');
    } catch (err) {
      setReaderError(err instanceof Error ? err.message : 'Could not read the page as an article.');
    } finally {
      setReaderBusy(false);
    }
  }, [activeTab]);

  // Phase 6 — translate the page (free model, default Bengali) into
  // the same reader overlay. Changing the language re-translates.
  const handleTranslate = useCallback(async (langOverride?: string): Promise<void> => {
    if (!activeTab || translateBusy) return;
    // A20 M47: tag this request — a slower earlier response must never
    // overwrite a newer language's text, and a superseded request must
    // not clear the busy flag of the request that replaced it. The
    // language select is disabled while translateBusy (see the reader
    // overlay), so a second request only starts from a fresh tap.
    const myId = ++translateReqIdRef.current;
    const lang = langOverride ?? translateLang;
    setReaderOpen(true);
    setTranslateBusy(true);
    setReaderError(null);
    try {
      const json = await postLive('translate', { sessionId: activeTab.id, target_lang: lang });
      if (myId !== translateReqIdRef.current) return;
      const text = typeof json.translatedText === 'string' ? json.translatedText : '';
      if (!text) {
        setReaderError('Translation came back empty.');
        return;
      }
      setTranslatedText(text);
      // R2-P2-S11-M4: surface missing passages / truncation, same
      // wording as the agent tool's note (nexusTools execBrowserTranslate).
      const failed = typeof json.failedChunks === 'number' ? json.failedChunks : 0;
      const skipped = typeof json.skippedEmptyChunks === 'number' ? json.skippedEmptyChunks : 0;
      const totalChunks = typeof json.chunks === 'number' ? json.chunks : 0;
      const notes: string[] = [];
      const missing = failed + skipped;
      if (missing > 0) {
        notes.push(`${String(missing)} of ${String(totalChunks)} passage${totalChunks === 1 ? '' : 's'} could not be translated and ${missing === 1 ? 'is' : 'are'} missing from the text below`);
      }
      if (json.truncated === true) {
        notes.push('the page text was capped, so only the first part of the page was translated');
      }
      setTranslateWarning(notes.length > 0 ? `Partial translation: ${notes.join('; ')}.` : null);
      if (typeof json.targetLang === 'string' && json.targetLang) setTranslateLang(json.targetLang);
    } catch (err) {
      if (myId !== translateReqIdRef.current) return;
      const msg = err instanceof Error ? err.message : 'Translation failed.';
      if (/session is gone/i.test(msg)) setSessionGone(true);
      else setReaderError(isPausedError(err) ? 'Paused while you drive' : msg);
    } finally {
      if (myId === translateReqIdRef.current) setTranslateBusy(false);
    }
  }, [activeTab, translateLang, translateBusy]);

  // Phase 6 — fetch the live page as a PDF (worker page.pdf). Shared
  // by the download + print buttons; null means "already reported".
  const fetchLivePdf = useCallback(async (): Promise<Blob | null> => {
    if (!activeTab) return null;
    setPdfBusy(true);
    try {
      const { res, json } = await getLiveJson(`/api/browser/live/pdf?sessionId=${encodeURIComponent(activeTab.id)}`, 90_000);
      if (!res.ok) {
        const msg = typeof json?.error === 'string' ? json.error : 'Could not make a PDF of this page.';
        if (/session is gone/i.test(msg)) setSessionGone(true);
        else showNotice(isPausedJson(json) ? 'Paused while you drive' : msg);
        return null;
      }
      // R2-P2-S25-L17: wake-up HTML must not download as a corrupt PDF.
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('application/pdf')) {
        showNotice('সার্ভার এখন জেগে উঠছে — কয়েক সেকেন্ড অপেক্ষা করে আবার চেষ্টা করুন।');
        return null;
      }
      return await res.blob();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : 'Could not make a PDF of this page.');
      return null;
    } finally {
      setPdfBusy(false);
    }
  }, [activeTab, showNotice]);

  const handlePdfDownload = useCallback(async (): Promise<void> => {
    if (!activeTab) return;
    const blob = await fetchLivePdf();
    if (!blob) return;
    const host = bannerHost(activeTab.url || '') || 'page';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${host}.pdf`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => { URL.revokeObjectURL(url); }, 5000);
  }, [activeTab, fetchLivePdf]);

  // Phase 6 — print: the PDF opens in a new tab (the phone's viewer
  // prints from there); a blocked popup falls back to a download.
  const handlePrint = useCallback(async (): Promise<void> => {
    if (!activeTab) return;
    const blob = await fetchLivePdf();
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const win = window.open(url, '_blank');
    if (!win) {
      const a = document.createElement('a');
      a.href = url;
      a.download = `${bannerHost(activeTab.url || '') || 'page'}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      showNotice('The print tab was blocked — the PDF was downloaded instead.');
    }
    setTimeout(() => { URL.revokeObjectURL(url); }, 60000);
  }, [activeTab, fetchLivePdf, showNotice]);

  // Phase 6 — ad-block toggle (per tab, default off). The worker
  // blocks known ad/tracker hosts and reloads the page so it takes
  // effect at once; turning it off reloads again. Pause-gated like
  // the other action verbs — 409 while the user drives.
  const handleAdblockToggle = useCallback(async (): Promise<void> => {
    if (!activeTab) return;
    const next = !(adblockById[activeTab.id] ?? false);
    try {
      const json = await postLive('adblock', { sessionId: activeTab.id, enabled: next });
      const applied = typeof json.enabled === 'boolean' ? json.enabled : next;
      setAdblockById((prev) => ({ ...prev, [activeTab.id]: applied }));
      showNotice(applied ? 'Ads blocked — the page reloaded.' : 'Ad-blocking off — the page reloaded.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not toggle ad-blocking.';
      if (/session is gone/i.test(msg)) setSessionGone(true);
      else showNotice(isPausedError(err) ? 'Paused while you drive' : msg);
    }
  }, [activeTab, adblockById, showNotice]);

  // Third-party cookies toggle (per tab, default off). Enabling
  // lets other sites set/read cookies inside this tab (needed by
  // some sign-in flows; also allows cross-site tracking here).
  const handleThirdPartyCookiesToggle = useCallback(async (): Promise<void> => {
    if (!activeTab) return;
    const next = !(thirdPartyCookiesById[activeTab.id] ?? false);
    try {
      const json = await postLive('third-party-cookies', { sessionId: activeTab.id, enabled: next });
      const applied = typeof json.enabled === 'boolean' ? json.enabled : next;
      setThirdPartyCookiesById((prev) => ({ ...prev, [activeTab.id]: applied }));
      showNotice(applied
        ? 'Third-party cookies on for this tab — sign-in windows can work; other sites can track this tab.'
        : 'Third-party cookies off for this tab.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not toggle third-party cookies.';
      if (/session is gone/i.test(msg)) setSessionGone(true);
      else showNotice(isPausedError(err) ? 'Paused while you drive' : msg);
    }
  }, [activeTab, thirdPartyCookiesById, showNotice]);

  // Desktop/mobile mode switch (per tab): desktop 1366px + desktop
  // user agent ↔ mobile 360px + mobile user agent + touch. The
  // route reports uaApplied honestly — an older worker applies the
  // width only, and the notice says so. Pause-gated, like the
  // other action verbs.
  const handleViewportToggle = useCallback(async (): Promise<void> => {
    if (!activeTab) return;
    const nextMobile = !(viewportMobileById[activeTab.id] ?? false);
    try {
      const json = await postLive('viewport', { sessionId: activeTab.id, preset: nextMobile ? 'mobile' : 'desktop' });
      const width = typeof json.width === 'number' ? json.width : 0;
      const isMobile = width > 0 ? width < 1000 : nextMobile;
      setViewportMobileById((prev) => ({ ...prev, [activeTab.id]: isMobile }));
      const uaApplied = json.uaApplied === true;
      showNotice(isMobile
        ? (uaApplied ? 'Mobile mode (360px + mobile user agent).' : 'Mobile width (360px) — worker has no user-agent switch yet.')
        : (uaApplied ? 'Desktop mode (1366px + desktop user agent).' : 'Desktop width (1366px) — worker has no user-agent switch yet.'));
      await fetchHistory(activeTab.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not change the viewport.';
      if (/session is gone/i.test(msg)) setSessionGone(true);
      else showNotice(isPausedError(err) ? 'Paused while you drive' : msg);
    }
  }, [activeTab, viewportMobileById, showNotice, fetchHistory]);

  const isViewMode = isFullscreen && takenOver;

  // Phase 5 — popup + permission banners, shared by the full and mini
  // panels (functional prompts, not chrome — one short line each).
  // Popups show for the ACTIVE tab only (a popup belongs to its
  // opener); permissions belong to the active tab too. Hidden in view
  // mode (the user is driving — the banner would cover the page).
  // R3 N1: every banner button is a >= 24px target — dismiss is p-1.5
  // (24px, was 16px) and Allow/Deny/Open are py-1.5 (~28.5px tall,
  // were ~20.5px) — with a 12px gap between them, so a missed dismiss
  // tap cannot land on Allow and grant a permission.
  const activePopups = pendingPopups.filter((p) => p.openerSessionId === activeTabId);
  const phase5Banners = !isViewMode && (activePopups.length > 0 || pendingPermissions.length > 0) ? (
    <div className="flex flex-col flex-shrink-0">
      {activePopups.map((popup) => (
        <div key={popup.sessionId} className="flex items-center gap-3 px-3 py-1.5 bg-amber-950/60 border-b border-amber-900/60">
          <ExternalLink className="w-3.5 h-3.5 text-amber-300 flex-shrink-0" />
          <span className="flex-1 min-w-0 truncate text-[11px] text-amber-200">{popup.isLogin ? 'Login window' : 'Popup'}: {bannerHost(popup.url) || popup.title || 'new window'}{popup.isLogin ? ' — open it to finish signing in' : ''}</span>
          <button
            onClick={() => void handleOpenPopup(popup)}
            disabled={popupBusy}
            className="px-2 py-1.5 rounded text-[11px] bg-amber-600 text-white hover:bg-amber-500 transition-colors cursor-pointer flex-shrink-0 disabled:opacity-40"
          >
            Open
          </button>
          <button
            onClick={() => { handleDismissPopup(popup); }}
            className="p-1.5 text-amber-300/70 hover:text-white rounded transition-colors cursor-pointer flex-shrink-0"
            title="Dismiss"
            aria-label="Dismiss"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      ))}
      {pendingPermissions.map((req) => (
        <div key={req.id} className="flex items-center gap-3 px-3 py-1.5 bg-sky-950/60 border-b border-sky-900/60">
          {req.type === 'geolocation' ? (
            <MapPin className="w-3.5 h-3.5 text-sky-300 flex-shrink-0" />
          ) : req.type === 'camera' || req.type === 'camera+microphone' ? (
            <Camera className="w-3.5 h-3.5 text-sky-300 flex-shrink-0" />
          ) : req.type === 'microphone' ? (
            <Mic className="w-3.5 h-3.5 text-sky-300 flex-shrink-0" />
          ) : (
            <Bell className="w-3.5 h-3.5 text-sky-300 flex-shrink-0" />
          )}
          <span className="flex-1 min-w-0 truncate text-[11px] text-sky-200">{bannerHost(req.origin)} wants your {permissionLabel(req.type).toLowerCase()}?</span>
          <button
            onClick={() => void handleDecidePermission(req, true)}
            disabled={permBusyId === req.id}
            className="px-2 py-1.5 rounded text-[11px] bg-sky-600 text-white hover:bg-sky-500 transition-colors cursor-pointer flex-shrink-0 disabled:opacity-40"
          >
            Allow
          </button>
          <button
            onClick={() => void handleDecidePermission(req, false)}
            disabled={permBusyId === req.id}
            className="px-2 py-1.5 rounded text-[11px] bg-slate-700 text-slate-200 hover:bg-slate-600 transition-colors cursor-pointer flex-shrink-0 disabled:opacity-40"
          >
            Deny
          </button>
        </div>
      ))}
    </div>
  ) : null;

  // A20 M45: in view mode the banners above are hidden, so a blocked
  // page waited invisibly (permission ask / adopted popup idle-swept
  // after 10 min). Show a compact floating prompt instead — one line +
  // Allow/Deny (or Open/Dismiss for a popup), with a +N badge when
  // more are waiting. Rendered inside the screencast div, next to the
  // floating cluster.

  // R2 M-4: a tab created on the secondary worker may open without the
  // stored sign-in (the cookie mirror only reaches a secondary that was
  // up at import time). One dismissible line on that tab — hidden in
  // view mode like the other banners, and dismissed per tab (the flag
  // is cleared on the tab record, so switching back does not re-show it).
  const secondaryBanner = !isViewMode && activeTab?.createdOnSecondary ? (
    <div className="flex items-center gap-3 px-3 py-1.5 bg-amber-950/60 border-b border-amber-900/60 flex-shrink-0">
      <ExternalLink className="w-3.5 h-3.5 text-amber-300 flex-shrink-0" />
      <span className="flex-1 min-w-0 truncate text-[11px] text-amber-200">This tab opened on the backup worker — your saved sign-in may not apply here. If pages show signed out, close this tab and reopen it once the main worker is back.</span>
      <button
        onClick={() => {
          const id = activeTab.id;
          onTabsChange((prev) => prev.map((t) => (t.id === id ? { ...t, createdOnSecondary: undefined } : t)));
        }}
        className="p-1.5 text-amber-300/70 hover:text-white rounded transition-colors cursor-pointer flex-shrink-0"
        title="Dismiss"
        aria-label="Dismiss"
      >
        <X className="w-3 h-3" />
      </button>
    </div>
  ) : null;
  const viewModePrompt = isViewMode && (activePopups.length > 0 || pendingPermissions.length > 0) ? (
    <div className="absolute top-2 left-2 z-10 flex items-center gap-2 bg-black/60 backdrop-blur-sm rounded-full pl-2 pr-1 py-1 max-w-[calc(100%-90px)]">
      {pendingPermissions.length > 0 ? (
        <>
          <span className="min-w-0 truncate text-[11px] text-sky-200">
            {bannerHost(pendingPermissions[0].origin)} wants your {permissionLabel(pendingPermissions[0].type).toLowerCase()}?
          </span>
          <button
            onClick={() => void handleDecidePermission(pendingPermissions[0], true)}
            disabled={permBusyId === pendingPermissions[0].id}
            className="px-2 py-1.5 rounded-full text-[11px] bg-sky-600 text-white hover:bg-sky-500 transition-colors cursor-pointer flex-shrink-0 disabled:opacity-40"
          >
            Allow
          </button>
          <button
            onClick={() => void handleDecidePermission(pendingPermissions[0], false)}
            disabled={permBusyId === pendingPermissions[0].id}
            className="px-2 py-1.5 rounded-full text-[11px] bg-slate-700 text-slate-200 hover:bg-slate-600 transition-colors cursor-pointer flex-shrink-0 disabled:opacity-40"
          >
            Deny
          </button>
          {pendingPermissions.length + activePopups.length > 1 && (
            <span className="px-1.5 py-0.5 rounded-full text-[10px] bg-slate-700 text-slate-200 flex-shrink-0">
              +{String(pendingPermissions.length + activePopups.length - 1)}
            </span>
          )}
        </>
      ) : (
        <>
          <span className="min-w-0 truncate text-[11px] text-amber-200">
            Popup: {bannerHost(activePopups[0].url) || activePopups[0].title || 'new window'}
          </span>
          <button
            onClick={() => void handleOpenPopup(activePopups[0])}
            disabled={popupBusy}
            className="px-2 py-1.5 rounded-full text-[11px] bg-amber-600 text-white hover:bg-amber-500 transition-colors cursor-pointer flex-shrink-0 disabled:opacity-40"
          >
            Open
          </button>
          <button
            onClick={() => { handleDismissPopup(activePopups[0]); }}
            className="p-1.5 text-amber-300/70 hover:text-white rounded-full transition-colors cursor-pointer flex-shrink-0"
            title="Dismiss"
            aria-label="Dismiss"
          >
            <X className="w-3 h-3" />
          </button>
          {activePopups.length > 1 && (
            <span className="px-1.5 py-0.5 rounded-full text-[10px] bg-slate-700 text-slate-200 flex-shrink-0">
              +{String(activePopups.length - 1)}
            </span>
          )}
        </>
      )}
    </div>
  ) : null;

  // --- MINI variant: compact inline panel inside the chat view. Same
  // session, same SSE stream, same input handlers as the full tab — only
  // the layout is smaller. Only one variant is ever mounted at a time
  // (chat tab renders mini, Browser tab renders full), so the stream is
  // never duplicated and opening the mini panel never starts a second
  // session. Fixed small height so the chat input is never crowded.
  if (variant === 'mini') {
    return (
      <div ref={panelRootRef} className="bg-[#0b0e14] border border-slate-800 rounded-2xl overflow-hidden">
        {/* Compact header: status + URL + takeover + expand/collapse/close.
            L79: header buttons are p-1.5 (26px) — p-1 (22px) missed too
            easily on a phone. */}
        <div className="flex items-center gap-1.5 px-2 py-1.5 border-b border-slate-800">
          <span className={cn(
            "w-1.5 h-1.5 rounded-full flex-shrink-0",
            status === 'live' ? "bg-emerald-400 animate-pulse" :
            status === 'error' ? "bg-rose-400" :
            status === 'stalled' ? "bg-amber-400" :
            status === 'waking' ? "bg-amber-400 animate-pulse" : "bg-slate-400 animate-pulse"
          )} />
          <span className="flex-1 min-w-0 truncate text-[11px] text-slate-300" title={activeTab?.url}>
            {activeTab?.url || 'Live browser'}
          </span>
          {/* Phase 2: back / forward / reload — icon-only, back/forward
              disabled at the history bounds. */}
          {activeTab && (
            <button
              onClick={() => void handleTabAction('back')}
              disabled={navBusy || userInputLocked || !activeTab.canGoBack}
              className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Back"
              aria-label="Back"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
            </button>
          )}
          {activeTab && (
            <button
              onClick={() => void handleTabAction('forward')}
              disabled={navBusy || userInputLocked || !activeTab.canGoForward}
              className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Forward"
              aria-label="Forward"
            >
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          )}
          {activeTab && (
            <button
              onClick={() => void handleTabAction('reload')}
              disabled={navBusy || userInputLocked}
              className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Reload"
              aria-label="Reload"
            >
              <RotateCw className="w-3.5 h-3.5" />
            </button>
          )}
          {activeTab && !takenOver && (
            <button
              onClick={() => void handleTakeOver()}
              disabled={busy}
              className="p-1.5 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Take over — pause the agent and drive the browser yourself"
              aria-label="Take over — pause the agent and drive the browser yourself"
            >
              <Hand className="w-3.5 h-3.5" />
            </button>
          )}
          {activeTab && takenOver && (
            <button
              onClick={() => void handleGiveBack()}
              disabled={busy}
              className="p-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Give back — resume the session so the agent can drive it again"
              aria-label="Give back — resume the session so the agent can drive it again"
            >
              <Bot className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            onClick={() => onExpand?.()}
            className="p-1.5 text-slate-400 hover:text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
            title="Open the full Browser tab (same session)"
            aria-label="Open the full Browser tab (same session)"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => onCollapse?.()}
            className="p-1.5 text-slate-400 hover:text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
            title="Hide the mini browser — the session keeps running, chat stays as is"
            aria-label="Hide the mini browser — the session keeps running, chat stays as is"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          {activeTab && (
            <button
              onClick={() => void handleCloseTab(activeTab.id)}
              disabled={userInputLocked}
              className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Close live session"
              aria-label="Close live session"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Phase 5 — popup + permission banners (same as the full tab). */}
        {phase5Banners}
        {secondaryBanner}

        {/* Compact screencast — fixed small height, same click/key/wheel input */}
        <div
          ref={frameWrapRef}
          tabIndex={0}
          onPointerDown={handleFramePointerDown}
          onPointerMove={handleFramePointerMove}
          onPointerUp={handleFramePointerUp}
          onPointerCancel={handleFramePointerCancel}
          onKeyDown={handleFrameKeyDown}
          onWheel={handleWheel}
          onContextMenu={(e) => { e.preventDefault(); }}
          className={cn("h-44 sm:h-56 relative flex justify-center overflow-hidden outline-none focus:ring-1 focus:ring-indigo-500/50 touch-none", fitWidth ? "items-start" : "items-center")}
        >
          {!activeTab && (
            <p className="text-slate-500 text-xs px-4 text-center">No live browser session yet.</p>
          )}
          {activeTab && (status === 'connecting' || status === 'waking') && !frame && (
            <div className="text-center">
              <RefreshCw className="w-5 h-5 text-slate-500 mx-auto mb-1 animate-spin" />
              <p className="text-slate-400 text-[11px]">{status === 'waking' ? 'ব্রাউজার জেগে উঠছে — একটু অপেক্ষা করুন…' : 'যুক্ত হচ্ছে…'}</p>
            </div>
          )}
          {activeTab && status === 'error' && !frame && (
            <div className="text-center px-4">
              <AlertTriangle className="w-6 h-6 text-rose-400 mx-auto mb-1" />
              <p className="text-slate-500 text-[11px]">{errorMsg || 'Live stream unavailable.'}</p>
              {/* Phase 2: a gone session gets Restore, not Restart. */}
              {sessionGone ? (
                <button
                  onClick={() => void handleRestoreTab()}
                  disabled={starting}
                  className="mt-2 p-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-md transition-colors cursor-pointer"
                  title="Restore this tab — reopen the same page in a fresh session"
                  aria-label="Restore this tab — reopen the same page in a fresh session"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                </button>
              ) : (
                <button
                  onClick={() => { restartStream(); }}
                  className="mt-2 p-1.5 bg-slate-700 hover:bg-slate-600 text-white rounded-md transition-colors cursor-pointer"
                  title="Restart session"
                  aria-label="Restart session"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}
          {frame && (
            <img
              ref={imgRef}
              src={frame}
              alt="Live browser"
              draggable={false}
              className={fitWidth ? "w-full h-auto object-contain select-none" : "max-w-full max-h-full object-contain select-none"}
            />
          )}
          {/* C-LOW-14: stalled overlay — the frame below is frozen; say so
              and offer Restart instead of leaving a "Live" badge on it. */}
          {status === 'stalled' && frame && (
            <div className="absolute inset-x-0 bottom-0 bg-amber-950/90 border-t border-amber-500/40 px-3 py-2 flex items-center justify-between gap-2">
              <span className="text-[11px] text-amber-200">{sessionGone ? 'Session ended — the live tab is gone.' : 'Stream stalled — showing the last frame.'}</span>
              {sessionGone ? (
                <button
                  onClick={() => void handleRestoreTab()}
                  disabled={starting}
                  className="p-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
                  title="Restore this tab"
                  aria-label="Restore this tab"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                </button>
              ) : (
                <button
                  onClick={() => { restartStream(); }}
                  className="p-1.5 bg-amber-500 hover:bg-amber-400 text-black rounded-md transition-colors cursor-pointer flex-shrink-0"
                  title="Restart"
                  aria-label="Restart"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}
        </div>

        {/* Compact type box (touch phones): the mini frame never opens
            the soft keyboard, so without this there is no way to type
            into the page at all from the mini panel. Same handlers as
            the full bottom bar; locked while the agent drives. */}
        {activeTab && (
          <div className="flex items-center gap-1.5 px-2 py-1.5 border-t border-slate-800">
            <Keyboard className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
            <input
              value={typeText}
              onChange={(e) => { setTypeText(e.target.value); }}
              onKeyDown={(e) => { if (handlePanelShortcut(e)) return; if (e.key === 'Enter') void handleType(); }}
              spellCheck={false}
              disabled={userInputLocked}
              className="flex-1 min-w-0 bg-[#131722] border border-slate-700 rounded-lg px-2 py-1 text-[11px] text-slate-200 focus:outline-none focus:border-indigo-400 disabled:opacity-50"
            />
            <button
              onClick={() => void handleType()}
              disabled={!typeText || userInputLocked}
              className="p-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Type into the page"
              aria-label="Type into the page"
            >
              <Send className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => void handlePressEnter()}
              disabled={userInputLocked}
              className="p-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Press Enter on the page"
              aria-label="Press Enter on the page"
            >
              <CornerDownLeft className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>
    );
  }

  // View mode: fullscreen + driving — the page gets the whole screen.
  // Chrome (tab strip, toolbar, cookie banner, bottom bar) is hidden and
  // a floating icon cluster (driving indicator, type, fit-width,
  // give-back, exit) replaces it. Giving back or exiting fullscreen
  // restores the chrome.
  // Fullscreen: portaled to document.body so it truly fills the viewport
  // (covers the app's bottom tab bar) regardless of any transformed
  // ancestor; Esc or the ✕/Minimize button exits.
  // R4 S05 M2 — layering contract: the fullscreen panel sits at z-[100],
  // BELOW every modal backdrop (z-[110]). (The old ServerLock at z-[200]
  // was deleted with the server lock, 2026-12-05.)
  // An agent question (or any modal) opening during fullscreen must be
  // visible above the panel — with the panel above the modals, the
  // question was invisible while focus was trapped inside it, and one
  // Escape silently skipped a question the user never saw. The panel
  // keeps its fullscreen state underneath the modal: Escape closes the
  // modal first (the hook's stopImmediatePropagation also blocks the
  // panel's own window-level Escape handler), and a second Escape exits
  // fullscreen.
  const fullPanel = (
    <div ref={panelRootRef} className={cn("flex flex-col bg-[#0b0e14]", isFullscreen ? "fixed inset-0 z-[100]" : "flex-1 min-h-0")}>
      {/* Tab strip: one chip per live tab + new-tab button (max 4). Hidden in view mode. */}
      {!isViewMode && (
      <div className="flex items-center gap-1 px-2 pt-2 flex-shrink-0 overflow-x-auto">
        {tabs.map((tab, i) => {
          const isActive = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              onClick={() => { onActiveTabChange(tab.id); }}
              className={cn(
                "flex items-center gap-1.5 pl-2 pr-1 py-1 rounded-t-lg text-xs cursor-pointer border border-b-0 flex-shrink-0",
                isActive ? "bg-[#131722] text-white border-slate-700" : "text-slate-400 hover:text-slate-200 border-transparent"
              )}
              title={tab.url || `Tab ${String(i + 1)}`}
            >
              <Globe className="w-3 h-3 flex-shrink-0" />
              <span className="max-w-[110px] truncate">{tabTitle(tab, i)}</span>
              {takenOverById[tab.id] && <Hand className="w-3 h-3 text-amber-400 flex-shrink-0" />}
              {/* L79: p-1.5 — the 16px target missed and tapped the tab
                  itself, switching to it instead of closing it. */}
              <button
                onClick={(e) => { e.stopPropagation(); void handleCloseTab(tab.id); }}
                disabled={userInputLocked}
                className="p-1.5 text-slate-500 hover:text-white disabled:opacity-40 rounded transition-colors cursor-pointer"
                title="Close this tab"
                aria-label="Close this tab"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}
        <button
          onClick={() => void handleNewTab()}
          disabled={starting || userInputLocked || tabs.length >= MAX_LIVE_TABS}
          className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer flex-shrink-0"
          title={tabs.length >= MAX_LIVE_TABS ? POOL_FULL_MSG : 'Open a new live tab'}
          aria-label={tabs.length >= MAX_LIVE_TABS ? POOL_FULL_MSG : 'Open a new live tab'}
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      </div>
      )}

      {/* Toolbar: URL bar + takeover controls (for the active tab). Hidden in view mode.
          R1 S05 M6: a single horizontally scrollable row below sm — the old
          flex-wrap row grew to 3–4 rows at 360px and squeezed the screencast.
          The URL input keeps a smaller min-width so the row still fits.
          R2 S05 L-A: the row hides ~half its controls at 360px with no
          scroll cue, so a right-edge fade + chevron (shown only while the
          row can still scroll right) says the row scrolls. */}
      {!isViewMode && (
      <div className="relative flex-shrink-0">
      <div ref={toolbarRef} onScroll={() => { updateToolbarScrollCue(); }} className="flex items-center gap-1.5 sm:gap-2 px-2 sm:px-3 py-2 border-b border-slate-800 flex-nowrap overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <Globe className="w-4 h-4 text-slate-400 flex-shrink-0" />
        {/* Phase 2: back / forward / reload — icon-only (no labels), and
            back/forward disabled at the history bounds. The URL bar
            keeps min-w so the row still fits at 360px. */}
        {activeTab && (
          <button
            onClick={() => void handleTabAction('back')}
            disabled={navBusy || userInputLocked || !activeTab.canGoBack}
            className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer flex-shrink-0"
            title="Back"
            aria-label="Back"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handleTabAction('forward')}
            disabled={navBusy || userInputLocked || !activeTab.canGoForward}
            className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer flex-shrink-0"
            title="Forward"
            aria-label="Forward"
          >
            <ArrowRight className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handleTabAction('reload')}
            disabled={navBusy || userInputLocked}
            className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer flex-shrink-0"
            title="Reload"
            aria-label="Reload"
          >
            <RotateCw className="w-4 h-4" />
          </button>
        )}
        {/* Phase 3 — input parity, icon-only like the rest of the
            toolbar. Find opens the find bar (Ctrl+F); copy reads the
            page's visible text to the clipboard; upload sets a file on
            the page's file input (max 500 KB); downloads lists files
            this tab downloaded. */}
        {activeTab && (
          <button
            onClick={() => {
              setFindOpen((v) => !v);
              if (!findOpen) setTimeout(() => { findInputRef.current?.focus(); }, 0);
              else void handleFindClose();
            }}
            disabled={userInputLocked}
            className={cn("p-1.5 rounded-lg transition-colors cursor-pointer flex-shrink-0 disabled:opacity-40", findOpen ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white")}
            title="Find on page (Ctrl+F)"
            aria-label="Find on page (Ctrl+F)"
          >
            <Search className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handleCopyText()}
            disabled={userInputLocked}
            className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer flex-shrink-0"
            title="Copy the page's text"
            aria-label="Copy the page's text"
          >
            {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => { uploadInputRef.current?.click(); }}
            disabled={userInputLocked}
            className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer flex-shrink-0"
            title="Upload a file to this page (max 500 KB)"
            aria-label="Upload a file to this page (max 500 KB)"
          >
            <Upload className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => { setDownloadsOpen((v) => !v); }}
            className={cn("relative p-1.5 rounded-lg transition-colors cursor-pointer flex-shrink-0", downloadsOpen ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white")}
            title="Downloads from this tab"
            aria-label="Downloads from this tab"
          >
            <Download className="w-4 h-4" />
            {downloads.length > 0 && (
              <span className="absolute -top-0.5 -right-0.5 min-w-[14px] h-3.5 px-0.5 rounded-full bg-indigo-500 text-white text-[9px] leading-[14px] text-center">{downloads.length}</span>
            )}
          </button>
        )}
        {/* Phase 6 — polish, icon-only like the rest of the toolbar.
            Reader shows the page as a clean article; translate renders
            it in Bengali (or the chosen language) in the same overlay;
            PDF saves the page, print opens it for printing; the shield
            blocks ads/trackers (off by default, reloads the page); the
            phone/monitor switch is the mobile-width check (360px). */}
        {activeTab && (
          <button
            onClick={() => void handleReader()}
            disabled={userInputLocked}
            className={cn("p-1.5 rounded-lg transition-colors cursor-pointer flex-shrink-0 disabled:opacity-40", readerOpen && translatedText === null ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white")}
            title="Reader — clean article text"
            aria-label="Reader — clean article text"
          >
            <BookOpen className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handleTranslate()}
            disabled={userInputLocked || translateBusy}
            className={cn("p-1.5 rounded-lg transition-colors cursor-pointer flex-shrink-0 disabled:opacity-40", translatedText !== null ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white")}
            title="Translate this page (Bengali)"
            aria-label="Translate this page (Bengali)"
          >
            <Languages className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handlePdfDownload()}
            disabled={userInputLocked || pdfBusy}
            className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer flex-shrink-0"
            title="Save this page as PDF"
            aria-label="Save this page as PDF"
          >
            <FileDown className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handlePrint()}
            disabled={userInputLocked || pdfBusy}
            className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer flex-shrink-0"
            title="Print this page"
            aria-label="Print this page"
          >
            <Printer className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handleAdblockToggle()}
            disabled={userInputLocked}
            className={cn("p-1.5 rounded-lg transition-colors cursor-pointer flex-shrink-0 disabled:opacity-40", adblockById[activeTab.id] ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white")}
            title={adblockById[activeTab.id] ? 'Ads blocked — tap to allow ads again' : 'Block ads and trackers'}
            aria-label={adblockById[activeTab.id] ? 'Ads blocked — tap to allow ads again' : 'Block ads and trackers'}
          >
            <Shield className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handleViewportToggle()}
            disabled={userInputLocked}
            className={cn("p-1.5 rounded-lg transition-colors cursor-pointer flex-shrink-0 disabled:opacity-40", viewportMobileById[activeTab.id] ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white")}
            title={viewportMobileById[activeTab.id] ? 'Mobile mode (360px) — tap for desktop mode' : 'Desktop mode (1366px) — tap for mobile mode (360px)'}
            aria-label={viewportMobileById[activeTab.id] ? 'Mobile mode (360px) — tap for desktop mode' : 'Desktop mode (1366px) — tap for mobile mode (360px)'}
          >
            {viewportMobileById[activeTab.id] ? <Smartphone className="w-4 h-4" /> : <Monitor className="w-4 h-4" />}
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handleThirdPartyCookiesToggle()}
            disabled={userInputLocked}
            className={cn("p-1.5 rounded-lg transition-colors cursor-pointer flex-shrink-0 disabled:opacity-40", thirdPartyCookiesById[activeTab.id] ? "bg-amber-600 text-white" : "text-slate-400 hover:text-white")}
            title={thirdPartyCookiesById[activeTab.id] ? 'Third-party cookies ON for this tab — tap to turn off' : 'Third-party cookies off (safe) — tap to allow for sign-in windows'}
            aria-label={thirdPartyCookiesById[activeTab.id] ? 'Third-party cookies on for this tab — tap to turn off' : 'Allow third-party cookies for this tab'}
          >
            <Cookie className="w-4 h-4" />
          </button>
        )}
        {/* Hidden picker for the upload button above — reset on change
            so the same file can be picked twice in a row. */}
        <input
          ref={uploadInputRef}
          type="file"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0] ?? null;
            e.target.value = '';
            if (f) void handleUploadPicked(f);
          }}
        />
        {/* Phase 6 — recent addresses (only when there is history to
            offer — the button never sits there dead). */}
        {addressHistory.length > 0 && (
          <button
            onClick={() => { setHistoryOpen((v) => !v); }}
            className={cn("p-1.5 rounded-lg transition-colors cursor-pointer flex-shrink-0", historyOpen ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white")}
            title="Recent addresses"
            aria-label="Recent addresses"
          >
            <History className="w-4 h-4" />
          </button>
        )}
        <input
          ref={urlInputRef}
          value={urlInput}
          onChange={(e) => { urlDirtyRef.current = true; setUrlInput(e.target.value); }}
          onBlur={() => { urlDirtyRef.current = false; }}
          onKeyDown={(e) => { if (handlePanelShortcut(e)) return; if (e.key === 'Enter') { urlDirtyRef.current = false; void handleGo(); } }}
          spellCheck={false}
          className="flex-1 min-w-[120px] bg-[#131722] border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-400"
        />
        <button
          onClick={() => void handleGo()}
          disabled={starting || userInputLocked || !urlInput.trim()}
          className="p-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg transition-colors cursor-pointer"
          title={activeTab ? 'Go' : 'Start browsing'}
          aria-label={activeTab ? 'Go' : 'Start browsing'}
        >
          <ArrowRight className="w-4 h-4" />
        </button>
        {activeTab && !takenOver && (
          <button
            onClick={() => void handleTakeOver()}
            disabled={busy}
            className="p-1.5 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black rounded-lg transition-colors cursor-pointer"
            title="Take over — pause the agent and drive the browser yourself"
            aria-label="Take over — pause the agent and drive the browser yourself"
          >
            <Hand className="w-4 h-4" />
          </button>
        )}
        {activeTab && takenOver && (
          <button
            onClick={() => void handleGiveBack()}
            disabled={busy}
            className="p-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg transition-colors cursor-pointer"
            title="Give back — resume the session so the agent can drive it again on your next message"
            aria-label="Give back — resume the session so the agent can drive it again on your next message"
          >
            <Bot className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => void handleCloseTab(activeTab.id)}
            disabled={userInputLocked}
            className="p-1.5 text-slate-400 hover:text-white disabled:opacity-40 rounded-lg transition-colors cursor-pointer"
            title="Close this live tab"
            aria-label="Close this live tab"
          >
            <X className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => { setFitWidth((v) => !v); }}
            className={cn("p-1.5 rounded-lg transition-colors cursor-pointer", fitWidth ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white")}
            title={fitWidth ? 'Fit screen — show the whole page' : 'Fit width — fill the screen width'}
            aria-label={fitWidth ? 'Fit screen — show the whole page' : 'Fit width — fill the screen width'}
          >
            <StretchHorizontal className="w-4 h-4" />
          </button>
        )}
        {activeTab && (
          <button
            onClick={() => { setIsFullscreen((v) => !v); }}
            className="p-1.5 text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer"
            title={isFullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen — fill the whole screen (Esc to exit)'}
            aria-label={isFullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen — fill the whole screen (Esc to exit)'}
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
        )}
      </div>
      {toolbarCanScrollRight && (
        <div className="pointer-events-none absolute right-0 top-0 bottom-0 w-10 bg-gradient-to-l from-[#0b0e14] via-[#0b0e14]/80 to-transparent flex items-center justify-end pr-1" aria-hidden="true">
          <ChevronRight className="w-4 h-4 text-slate-300" />
        </div>
      )}
      </div>
      )}

      {/* Phase 3 — transient one-line feedback (upload result, copy
          failure). Full tab only, below the toolbar. */}
      {notice && !isViewMode && (
        <div className="flex items-center justify-between gap-3 px-3 py-1.5 bg-slate-800/80 border-b border-slate-800 flex-shrink-0">
          <span className="text-[11px] text-slate-300 truncate">{notice}</span>
          <button
            onClick={() => { setNotice(null); }}
            className="p-1.5 text-slate-400 hover:text-white rounded transition-colors cursor-pointer flex-shrink-0"
            title="Dismiss"
            aria-label="Dismiss"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* Phase 5 — popup + permission banners (same as the mini panel). */}
      {phase5Banners}
      {secondaryBanner}

      {/* Phase 3 — find bar. Full tab only (the mini panel has no room;
          the agent's browser_find tool works from any variant). Enter =
          next match, Shift+Enter = previous, Esc = close + clear the
          highlight on the page. */}
      {activeTab && findOpen && !isViewMode && (
        <div className="flex items-center gap-1.5 px-3 py-1.5 border-b border-slate-800 flex-shrink-0 flex-wrap">
          <Search className="w-4 h-4 text-slate-400 flex-shrink-0" />
          <input
            ref={findInputRef}
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              setFindCount(0);
              setFindIndex(-1);
              setFindError(null);
            }}
            onKeyDown={(e) => {
              // R4 S05 L1: stop this Escape here. With the find bar open
              // AND a modal open (reachable only while the browser panel
              // is fullscreen — see M2), the event would otherwise keep
              // bubbling to the modal's document-level Escape listener
              // and close the topmost modal too: one keypress, two
              // closes. The modal's own Escape still works — this only
              // blocks the find input's Escape from reaching it.
              if (e.key === 'Escape') { e.stopPropagation(); void handleFindClose(); return; }
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleFind(e.shiftKey ? 'prev' : 'next');
              }
            }}
            spellCheck={false}
            disabled={userInputLocked}
            className="flex-1 min-w-[120px] bg-[#131722] border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200 focus:outline-none focus:border-indigo-400 disabled:opacity-50"
          />
          {findCount > 0 && (
            <span className="text-[11px] text-slate-400 flex-shrink-0">{`${String(findIndex + 1)} of ${String(findCount)}`}</span>
          )}
          {findError && (
            <span className="text-[11px] text-amber-300 flex-shrink-0">{findError}</span>
          )}
          <button
            onClick={() => void handleFind('prev')}
            disabled={findBusy || findCount === 0}
            className="p-1 text-slate-400 hover:text-white disabled:opacity-40 rounded-md transition-colors cursor-pointer flex-shrink-0"
            title="Previous match (Shift+Enter)"
            aria-label="Previous match (Shift+Enter)"
          >
            <ChevronUp className="w-4 h-4" />
          </button>
          <button
            onClick={() => void handleFind('next')}
            disabled={findBusy || findCount === 0}
            className="p-1 text-slate-400 hover:text-white disabled:opacity-40 rounded-md transition-colors cursor-pointer flex-shrink-0"
            title="Next match (Enter)"
            aria-label="Next match (Enter)"
          >
            <ChevronDown className="w-4 h-4" />
          </button>
          <button
            onClick={() => void handleFindClose()}
            className="p-1 text-slate-400 hover:text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
            title="Close find (Esc)"
            aria-label="Close find (Esc)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Phase 3 — downloads from the active tab. The list refreshes
          with the history poll (30 s); each file is checked against the
          live list on tap first (R2 S03 L4 — a stale id used to download
          a JSON error blob), then the phone's browser downloads it
          natively. Full tab only. */}
      {activeTab && downloadsOpen && !isViewMode && (
        <div className="px-3 py-1.5 border-b border-slate-800 flex-shrink-0">
          {downloads.length === 0 ? (
            <p className="text-[11px] text-slate-500">No downloads from this tab yet.</p>
          ) : (
            <ul className="space-y-1">
              {downloads.map((d) => (
                <li key={d.id} className="flex items-center gap-2">
                  <Download className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                  <a
                    href={`/api/browser/live/downloads/${encodeURIComponent(d.id)}?sessionId=${encodeURIComponent(activeTab.id)}`}
                    download={d.fileName}
                    onClick={(e) => { void handleDownloadClick(e, d); }}
                    className="flex-1 min-w-0 truncate text-[11px] text-indigo-300 hover:text-indigo-200"
                    title={d.fileName}
                  >
                    {d.fileName}
                  </a>
                  <span className="text-[10px] text-slate-500 flex-shrink-0">{formatBytes(d.size)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Phase 6 — reader / translate overlay. The page as a clean
          article, or its translation (language picker re-translates).
          Full tab only. */}
      {activeTab && readerOpen && !isViewMode && (
        <div className="px-3 py-2 border-b border-slate-800 flex-shrink-0 max-h-80 overflow-y-auto">
          <div className="flex items-center gap-2 mb-1.5 flex-wrap">
            <BookOpen className="w-4 h-4 text-slate-400 flex-shrink-0" />
            <span className="flex-1 min-w-0 truncate text-xs text-slate-200">{readerTitle || bannerHost(activeTab.url || '') || 'Reader'}</span>
            {translatedText !== null && (
              <select
                value={translateLang}
                disabled={translateBusy}
                onChange={(e) => { const lang = e.target.value; setTranslateLang(lang); void handleTranslate(lang); }}
                className="bg-[#131722] border border-slate-700 rounded px-1 py-0.5 text-[11px] text-slate-200 flex-shrink-0 disabled:opacity-50"
                title="Translate into"
              >
                {TRANSLATE_LANG_OPTIONS.map(([code, name]) => (
                  <option key={code} value={code}>{name}</option>
                ))}
              </select>
            )}
            <button
              onClick={() => { setReaderOpen(false); setTranslatedText(null); setTranslateWarning(null); setReaderError(null); }}
              className="p-1 text-slate-400 hover:text-white rounded-md transition-colors cursor-pointer flex-shrink-0"
              title="Close reader"
              aria-label="Close reader"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          {(readerBusy || translateBusy) ? (
            <p className="text-[11px] text-slate-500">{translateBusy ? 'Translating…' : 'Reading…'}</p>
          ) : readerError ? (
            <p className="text-[11px] text-amber-300">{readerError}</p>
          ) : (
            <>
              {translatedText !== null && translateWarning && (
                <p className="text-[11px] text-amber-300 mb-1">{translateWarning}</p>
              )}
              <p className="text-xs text-slate-300 whitespace-pre-wrap leading-relaxed">{translatedText ?? readerText}</p>
            </>
          )}
        </div>
      )}

      {/* Phase 6 — recent addresses. Tap one to open it (no retyping).
          Full tab only. */}
      {historyOpen && addressHistory.length > 0 && !isViewMode && (
        <div className="px-3 py-1.5 border-b border-slate-800 flex-shrink-0">
          <div className="flex items-center justify-between gap-2 pb-1">
            <span className="text-[11px] text-slate-500">Recent addresses</span>
            <button
              onClick={() => {
                try { localStorage.removeItem('nexus-live-browser-history'); } catch { /* ignore */ }
                setAddressHistory([]);
                setHistoryOpen(false);
              }}
              className="text-[11px] text-rose-400 hover:text-rose-300 py-1 cursor-pointer"
            >
              Clear history
            </button>
          </div>
          <ul className="space-y-1">
            {addressHistory.map((u) => (
              <li key={u}>
                <button
                  onClick={() => { setHistoryOpen(false); void handleGo(u); }}
                  // R4 N4: py-1 (25px row) — was unpadded 17px; a missed
                  // tap landed on the neighbouring address and navigated.
                  className="block w-full text-left truncate text-[11px] text-indigo-300 hover:text-indigo-200 py-1"
                  title={u}
                >
                  {u}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Sign-in cookie import — Google first, then any site (Phase 4).
          The reliable path when a site refuses to sign in inside the
          worker browser. Full tab only (the mini panel has no room);
          visible with or without a tab. Hidden in view mode. */}
      {!isViewMode && <GoogleCookieImport />}
      {!isViewMode && <SiteCookieImport />}
      {/* Saved logins (login persistence): per-identity encrypted
          profile — expiry view, import, capture this tab, delete. */}
      {!isViewMode && <BrowserProfilePanel activeSessionId={activeTabId} />}

      {/* Screencast (active tab only) */}
      <div
        ref={frameWrapRef}
        tabIndex={0}
        onPointerDown={handleFramePointerDown}
        onPointerMove={handleFramePointerMove}
        onPointerUp={handleFramePointerUp}
        onPointerCancel={handleFramePointerCancel}
        onKeyDown={handleFrameKeyDown}
        onWheel={handleWheel}
        onContextMenu={(e) => { e.preventDefault(); }}
        className={cn("flex-1 min-h-0 relative flex justify-center overflow-hidden outline-none focus:ring-1 focus:ring-indigo-500/50 touch-none", fitWidth ? "items-start" : "items-center")}
      >
        {/* View mode: floating icon cluster — driving indicator, type,
            fit-width, give-back, exit. The only chrome on the page. */}
        {isViewMode && (
          <div className="absolute top-2 right-2 z-10 flex items-center gap-1 bg-black/50 backdrop-blur-sm rounded-full px-1.5 py-1">
            <span className="p-1 text-amber-400" title="You are driving">
              <Hand className="w-4 h-4" />
            </span>
            {/* Phase 2: back / forward / reload in view mode too —
                icon-only, back/forward disabled at the history bounds. */}
            <button
              onClick={() => void handleTabAction('back')}
              disabled={navBusy || userInputLocked || !activeTab?.canGoBack}
              className="p-1 text-slate-300 hover:text-white rounded-full transition-colors cursor-pointer disabled:opacity-40"
              title="Back"
              aria-label="Back"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <button
              onClick={() => void handleTabAction('forward')}
              disabled={navBusy || userInputLocked || !activeTab?.canGoForward}
              className="p-1 text-slate-300 hover:text-white rounded-full transition-colors cursor-pointer disabled:opacity-40"
              title="Forward"
              aria-label="Forward"
            >
              <ArrowRight className="w-4 h-4" />
            </button>
            <button
              onClick={() => void handleTabAction('reload')}
              disabled={navBusy || userInputLocked}
              className="p-1 text-slate-300 hover:text-white rounded-full transition-colors cursor-pointer disabled:opacity-40"
              title="Reload"
              aria-label="Reload"
            >
              <RotateCw className="w-4 h-4" />
            </button>
            <button
              onClick={() => { setShowViewType((v) => !v); }}
              className={cn("p-1 rounded-full transition-colors cursor-pointer", showViewType ? "bg-indigo-600 text-white" : "text-slate-300 hover:text-white")}
              title="Type into the page"
              aria-label="Type into the page"
            >
              <Keyboard className="w-4 h-4" />
            </button>
            <button
              onClick={() => { setFitWidth((v) => !v); }}
              className={cn("p-1 rounded-full transition-colors cursor-pointer", fitWidth ? "bg-indigo-600 text-white" : "text-slate-300 hover:text-white")}
              title={fitWidth ? 'Fit screen — show the whole page' : 'Fit width — fill the screen width'}
              aria-label={fitWidth ? 'Fit screen — show the whole page' : 'Fit width — fill the screen width'}
            >
              <StretchHorizontal className="w-4 h-4" />
            </button>
            <button
              onClick={() => void handleGiveBack()}
              disabled={busy}
              className="p-1 text-slate-300 hover:text-white rounded-full transition-colors cursor-pointer disabled:opacity-50"
              title="Give back — resume the session so the agent can drive it again"
              aria-label="Give back — resume the session so the agent can drive it again"
            >
              <Bot className="w-4 h-4" />
            </button>
            <button
              onClick={() => { setIsFullscreen(false); }}
              className="p-1 text-slate-300 hover:text-white rounded-full transition-colors cursor-pointer"
              title="Exit fullscreen (Esc)"
              aria-label="Exit fullscreen (Esc)"
            >
              <Minimize2 className="w-4 h-4" />
            </button>
          </div>
        )}
        {/* A20 M45: permission / popup prompt in view mode (the banners
            above are hidden there) — one line + Allow/Deny or Open. */}
        {viewModePrompt}
        {/* View mode: floating type row (the bottom bar is hidden). */}
        {isViewMode && showViewType && activeTab && (
          <div className="absolute inset-x-2 bottom-2 z-10 flex items-center gap-1.5 bg-black/60 backdrop-blur-sm rounded-full px-2 py-1.5">
            <input
              value={typeText}
              onChange={(e) => { setTypeText(e.target.value); }}
              onKeyDown={(e) => { if (handlePanelShortcut(e)) return; if (e.key === 'Enter') void handleType(); }}
              spellCheck={false}
              disabled={userInputLocked}
              className="flex-1 min-w-0 bg-transparent px-1 text-xs text-slate-200 focus:outline-none disabled:opacity-50"
            />
            <button
              onClick={() => void handleType()}
              disabled={!typeText || userInputLocked}
              className="p-1 text-slate-200 hover:text-white rounded-full transition-colors cursor-pointer disabled:opacity-50"
              title="Type into the page"
              aria-label="Type into the page"
            >
              <Send className="w-4 h-4" />
            </button>
            <button
              onClick={() => void handlePressEnter()}
              disabled={userInputLocked}
              className="p-1 text-slate-200 hover:text-white rounded-full transition-colors cursor-pointer disabled:opacity-50"
              title="Press Enter on the page"
              aria-label="Press Enter on the page"
            >
              <CornerDownLeft className="w-4 h-4" />
            </button>
          </div>
        )}
        {!activeTab && (
          <div className="text-center px-6 max-w-md">
            {starting ? (
              <>
                <RefreshCw className="w-10 h-10 text-slate-500 mx-auto mb-3 animate-spin" />
                <p className="text-slate-300 text-sm font-semibold mb-1">ব্রাউজার জেগে উঠছে — একটু অপেক্ষা করুন…</p>
              </>
            ) : (
              <>
                <MousePointerClick className="w-10 h-10 text-slate-600 mx-auto mb-3" />
                <p className="text-slate-300 text-sm font-semibold mb-1">No live browser tab yet</p>
                <p className="text-slate-500 text-xs leading-relaxed">
                  Ask the agent to open pages (“open example.com and wikipedia.org in the browser”),
                  or paste a URL above and start browsing yourself. The agent and you share the same live tabs — up to 4 at once.
                  The agent works one tab at a time and switches between your open tabs as you ask it to.
                </p>
              </>
            )}
          </div>
        )}
        {activeTab && (status === 'connecting' || status === 'waking') && !frame && (
          <div className="text-center">
            <RefreshCw className="w-6 h-6 text-slate-500 mx-auto mb-2 animate-spin" />
            <p className="text-slate-400 text-xs">{status === 'waking' ? 'ব্রাউজার জেগে উঠছে — একটু অপেক্ষা করুন…' : 'লাইভ ব্রাউজারে যুক্ত হচ্ছে…'}</p>
          </div>
        )}
        {activeTab && status === 'error' && !frame && (
          <div className="text-center px-6 max-w-md">
            <AlertTriangle className="w-8 h-8 text-rose-400 mx-auto mb-2" />
            <p className="text-slate-500 text-xs leading-relaxed">{errorMsg || 'The browser worker did not return frames.'}</p>
            {/* Phase 2: a gone session gets Restore (reopen the same URL
                in a fresh session), not Restart — a dead session cannot
                be woken back. */}
            {sessionGone ? (
              <button
                onClick={() => void handleRestoreTab()}
                disabled={starting}
                className="mt-3 p-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg transition-colors cursor-pointer"
                title="Restore this tab — reopen the same page in a fresh session"
                aria-label="Restore this tab — reopen the same page in a fresh session"
              >
                <RotateCw className="w-4 h-4" />
              </button>
            ) : (
              <button
                onClick={() => { restartStream(); }}
                className="mt-3 p-2 bg-slate-700 hover:bg-slate-600 text-white rounded-lg transition-colors cursor-pointer"
                title="Restart session"
                aria-label="Restart session"
              >
                <RefreshCw className="w-4 h-4" />
              </button>
            )}
          </div>
        )}
        {frame && (
          <img
            ref={imgRef}
            src={frame}
            alt="Live browser"
            draggable={false}
            className={fitWidth ? "w-full h-auto object-contain select-none" : "max-w-full max-h-full object-contain select-none"}
          />
        )}
        {/* C-LOW-14: stalled overlay — the frame below is frozen; say so
            and offer Restart instead of leaving a "Live" badge on it. */}
        {status === 'stalled' && frame && (
          <div className="absolute inset-x-0 bottom-0 bg-amber-950/90 border-t border-amber-500/40 px-4 py-2.5 flex items-center justify-between gap-3">
            <span className="text-xs text-amber-200">{sessionGone ? 'Session ended — the live tab is gone.' : 'Stream stalled — showing the last frame.'}</span>
            {sessionGone ? (
              <button
                onClick={() => void handleRestoreTab()}
                disabled={starting}
                className="p-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg transition-colors cursor-pointer flex-shrink-0"
                title="Restore this tab"
                aria-label="Restore this tab"
              >
                <RotateCw className="w-4 h-4" />
              </button>
            ) : (
              <button
                onClick={() => { restartStream(); }}
                className="p-1.5 bg-amber-500 hover:bg-amber-400 text-black rounded-lg transition-colors cursor-pointer flex-shrink-0"
                title="Restart"
                aria-label="Restart"
              >
                <RefreshCw className="w-4 h-4" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Bottom bar: type box. Hidden in view mode (floating type row there). */}
      {activeTab && !isViewMode && (
        <div className="flex items-center gap-2 px-3 py-2 border-t border-slate-800 flex-shrink-0 flex-wrap">
          <Keyboard className="w-4 h-4 text-slate-400 flex-shrink-0" />
          <input
            value={typeText}
            onChange={(e) => { setTypeText(e.target.value); }}
            onKeyDown={(e) => { if (handlePanelShortcut(e)) return; if (e.key === 'Enter') void handleType(); }}
            spellCheck={false}
            disabled={!takenOver && isAgentRunning}
            className="flex-1 min-w-[140px] bg-[#131722] border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-400 disabled:opacity-50"
          />
          <button
            onClick={() => void handleType()}
            disabled={!typeText || userInputLocked}
            className="p-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-lg transition-colors cursor-pointer"
            title="Type into the page"
            aria-label="Type into the page"
          >
            <Send className="w-4 h-4" />
          </button>
          <button
            onClick={() => void handlePressEnter()}
            disabled={userInputLocked}
            className="p-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-lg transition-colors cursor-pointer"
            title="Press Enter on the page (e.g. advance after typing an email)"
            aria-label="Press Enter on the page (e.g. advance after typing an email)"
          >
            <CornerDownLeft className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
  if (isFullscreen) return createPortal(fullPanel, document.body);
  return fullPanel;
};
