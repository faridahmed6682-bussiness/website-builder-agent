import React, { useState, useEffect, useRef, useCallback } from 'react';
import { projectDirStem } from '../lib/projectStem';
import { 
  Sparkles, 
  Plus, 
  ArrowLeft, 
  MoreHorizontal, 
  Mic, 
  PlusCircle, 
  ChevronDown, 
  Square, 
  ArrowUp, 
  Flag, 
  Copy, 
  Check, 
  RotateCcw, 
  Download, 
  ExternalLink, 
  RefreshCw, 
  Monitor, 
  MousePointerClick,
  Smartphone, 
  FileCode, 
  Menu,
  Key,
  LayoutDashboard,
  ShoppingBag,
  BarChart3,
  Gamepad2,
  CheckSquare,
  Briefcase,
  ScrollText,
  SlidersHorizontal,
  Bug,
  Bot,
  Eye,
  Globe,
  AlertTriangle,
  X,
  Share2,
  QrCode,
  Phone,
  Code2,
  Maximize2,
  Minimize2
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../lib/utils';
import { motion, AnimatePresence } from 'motion/react';
import { ActionHistoryAccordion } from './ActionHistoryAccordion';
import { VoiceCall, type VoiceCallControl } from './VoiceCall';
import { PWAInstallButton } from './PWAInstallButton';
import { GitHubConnectButton } from './GitHubConnectButton';
import { DeployButton } from './DeployButton';
import { FirebaseConnectButton, AddFirebaseButton } from './FirebaseConnectButton';
import { ActionStep, type KeyMetadata } from '../types/secrets';
import { TeamStatus, type AgentStatus } from './TeamStatus';
import { LiveBrowserPanel, type LiveBrowserTabsUpdater } from './LiveBrowserPanel';
import { SandpackPreview } from './SandpackPreview';
import { ArtifactsExplorer } from './ArtifactsExplorer';
import { parseJsonSafe } from './SecretsModal';
import {
  getCheckpoint,
  saveCheckpoint,
  checkpointHistoryKey,
  checkpointLabelFor,
  checkpointSubPages,
  saveCheckpointHistoryEntry,
  listCheckpointHistory,
  deleteCheckpointHistoryEntry,
  type Checkpoint,
  type CheckpointHistoryEntry,
  type CheckpointRestoreResult,
} from '../lib/db';
import QRCode from 'qrcode';
import {
  openPreviewInNewTab,
  isSafeSessionPreviewUrl,
  isSafeSharePath,
  untrustedPreviewErrorPrompt,
  parseModelPrefs,
  sanitizePreviewErrorPayload,
  appendCacheBuster,
  modelPrefValue,
  modelPrefMatches,
  STRONG_PIN_MODEL,
  strongPinPreferences,
  isStrongPinned,
} from '../lib/previewOpen';


/** Chat modes shared with App.tsx (same union, defined here so this view
    types its mode menu without importing App). */
type AppMode = 'general' | 'coding' | 'image' | 'search';


// Pass2 B26-H3: unsaved editor edits persist per session+file, so a
// session switch / new chat / mode switch (unmount) cannot silently
// discard them. Restored on return; cleared on save/cancel.
const ARTIFACT_DRAFT_PREFIX = 'nexus_artifact_draft:';
function artifactDraftKey(sessionId: string, path: string): string {
  return `${ARTIFACT_DRAFT_PREFIX}${sessionId}:${path}`;
}
const ARTIFACT_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ARTIFACT_DRAFT_TOTAL_CAP = 4_000_000;
/** Pass3 C26-M3: drafts expire (7d) and total bytes are capped with
 * oldest-first eviction — abandoned drafts used to accumulate up to
 * 1.5MB each forever until quota broke other storage. */
function sweepArtifactDrafts(): void {
  try {
    const now = Date.now();
    const entries: Array<{ key: string; size: number; savedAt: number }> = [];
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(ARTIFACT_DRAFT_PREFIX)) continue;
      const raw = localStorage.getItem(key) ?? '';
      let savedAt = 0;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed) && typeof parsed.savedAt === 'number') savedAt = parsed.savedAt;
      } catch { /* corrupt draft evicted below */ }
      if (!savedAt || now - savedAt > ARTIFACT_DRAFT_TTL_MS) {
        localStorage.removeItem(key);
      } else {
        entries.push({ key, size: raw.length, savedAt });
      }
    }
    let total = entries.reduce((sum, e) => sum + e.size, 0);
    entries.sort((a, b) => a.savedAt - b.savedAt);
    for (const e of entries) {
      if (total <= ARTIFACT_DRAFT_TOTAL_CAP) break;
      localStorage.removeItem(e.key);
      total -= e.size;
    }
  } catch { /* storage */ }
}
function loadArtifactDraft(sessionId: string | null, path: string): { content: string; base: string } | null {
  if (!sessionId || !path) return null;
  sweepArtifactDrafts();
  try {
    const raw = localStorage.getItem(artifactDraftKey(sessionId, path));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.content !== 'string' || typeof parsed.base !== 'string') return null;
    if (parsed.content === parsed.base) return null;
    return { content: parsed.content, base: parsed.base };
  } catch { return null; }
}
/** Pass3 C26-H4: restore clears every persisted draft of the session. */
function clearAllArtifactDrafts(sessionId: string | null): void {
  if (!sessionId) return;
  try {
    const prefix = `${ARTIFACT_DRAFT_PREFIX}${sessionId}:`;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix)) localStorage.removeItem(key);
    }
  } catch { /* storage */ }
}
function clearArtifactDraft(sessionId: string | null, path: string): void {
  if (!sessionId || !path) return;
  try { localStorage.removeItem(artifactDraftKey(sessionId, path)); } catch { /* storage */ }
}

const messageRenderCache = new Map<string, React.ReactNode>();

interface ChatMessagePart {
  text: string;
}

interface ChatMessageKeyInfo {
  keyName?: string;
  isCustomKey?: boolean;
  model?: string;
}

interface ChatMessage {
  role: 'user' | 'model';
  parts: ChatMessagePart[];
  /** Legacy plain-text field read by the redo/retry lookup. */
  text?: string;
  imageUrl?: string;
  isFinished?: boolean;
  isError?: boolean;
  keyInfo?: ChatMessageKeyInfo;
  actionSteps?: ActionStep[];
  modifiedFiles?: string[];
  runDuration?: number;
}

interface ModeMenuEntry {
  id: AppMode;
  icon: LucideIcon;
  label: string;
  desc: string;
}

interface ProjectVersion {
  id: string;
  createdAt: number;
  label: string;
  files: number;
  sizeBytes: number;
}

interface ProjectFilesPayload {
  exists: boolean;
  isReactProject: boolean;
  entry?: string;
  dependencies: Record<string, string>;
  files: Record<string, string>;
  filePaths: string[];
  // CLI-M5: the server caps the file list (80 files / 1.5 MB) — when
  // true the preview/explorer hold only a partial file set.
  truncated?: boolean;
  template?: string;
  skippedFiles?: string[];
}

/** A26-C2: content signature for project-files payloads — identical
 * payloads must keep identity and never re-notify the parent (that
 * identity churn was the loadProjectFiles infinite loop). */
export function projectFilesSignature(pf: ProjectFilesPayload | null | undefined): string {
  if (!pf) return 'null';
  const filePart = Object.keys(pf.files || {}).sort().map((k) => {
    const v = pf.files[k] || '';
    // C20-M11: two independent 32-bit hashes (64-bit combined).
    let h = 2166136261; let d = 5381;
    for (let i = 0; i < v.length; i += 1) {
      const c = v.charCodeAt(i);
      h ^= c; h = Math.imul(h, 16777619);
      d = (Math.imul(d, 33) ^ c) >>> 0;
    }
    return `${k}:${String(v.length)}:${(h >>> 0).toString(16)}.${d.toString(16)}`;
  }).join('|');
  // C20-M11: dependency VALUES, template, skippedFiles all count.
  const depPart = Object.keys(pf.dependencies || {}).sort()
    .map((k) => `${k}@${pf.dependencies[k]}`).join(',');
  return [pf.exists ? '1' : '0', pf.isReactProject ? '1' : '0', pf.entry || '',
    pf.template || '', depPart,
    (pf.filePaths || []).join(','), pf.truncated ? 't' : '',
    (pf.skippedFiles || []).join(','), filePart].join('::');
}

// ---- Unknown-JSON narrowing helpers -------------------------------------
// fetch().json() returns `any`; every access below goes through these
// guards so a malformed payload degrades to a fallback instead of an
// unsafe value flowing into state and the UI.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function isProjectVersion(value: unknown): value is ProjectVersion {
  if (!isRecord(value)) return false;
  // Pass2 B26-L8: finite, plausible values only (NaN/Infinity/1970
  // dates and negative sizes used to render as-is).
  return typeof value.id === 'string' && value.id.length > 0
    && typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)
    && value.createdAt > 946_684_800_000 && value.createdAt < Date.now() + 86_400_000
    && typeof value.label === 'string'
    && typeof value.files === 'number' && Number.isFinite(value.files) && value.files >= 0
    && typeof value.sizeBytes === 'number' && Number.isFinite(value.sizeBytes) && value.sizeBytes >= 0;
}

// Pass3 C26-H3: payload shape/coercion lives in previewOpen
// (sanitizePreviewErrorPayload) — line/col objects crashed render.

/** Web Speech API (Chrome-only, webkit-prefixed) — typed structurally
    because lib.dom ships no SpeechRecognition declarations. */
interface SpeechRecognitionAlternative {
  transcript: string;
}

interface SpeechRecognitionResult {
  isFinal?: boolean;
  0: SpeechRecognitionAlternative;
  readonly length: number;
  [index: number]: SpeechRecognitionAlternative;
}

interface SpeechRecognitionResultList {
  0: SpeechRecognitionResult;
  readonly length: number;
  [index: number]: SpeechRecognitionResult;
}

interface SpeechRecognitionEvent extends Event {
  readonly results: SpeechRecognitionResultList;
  readonly resultIndex?: number;
}

interface SpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

interface SpeechRecognitionConstructor {
  new (): SpeechRecognitionInstance;
}

interface WindowWithSpeechRecognition extends Window {
  SpeechRecognition?: SpeechRecognitionConstructor;
  webkitSpeechRecognition?: SpeechRecognitionConstructor;
}

function getSpeechRecognition(): SpeechRecognitionConstructor | undefined {
  const win = window as unknown as WindowWithSpeechRecognition;
  return win.SpeechRecognition ?? win.webkitSpeechRecognition;
}

interface GoogleAIStudioCoderViewProps {
  messages: ChatMessage[];
  input: string;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  isLoading: boolean;
  actionLog: string | null;
  activityLogs: string[];
  actionSteps?: ActionStep[];
  modifiedFiles: string[];
  currentSessionId: string | null;
  currentSessionTitle: string;
  currentSessionHtml: string | null;
  previewUrl: string;
  previewDevice: 'desktop' | 'mobile';
  setPreviewDevice: (d: 'desktop' | 'mobile') => void;
  previewKey: number;
  setPreviewKey: React.Dispatch<React.SetStateAction<number>>;
  error: string | null;
  cooldown: number;
  handleSend: (text?: string | React.MouseEvent, options?: { viaEnter?: boolean }) => void;
  handleNewChat: () => void;
  handleDownloadHtml: () => void;
  handleCopyCode: () => void;
  copiedCode: boolean;
  onOpenDrawer: () => void;
  onOpenSettings: () => void;
  onOpenTools: () => void;
  onOpenSecrets?: () => void;
  onOpenLogs?: () => void;
  /** Audit5: dismiss the error box (App owns the error state). */
  onDismissError?: () => void;
  /** Open the Dashboard (Keys / Usage / Jobs) — without this the
      Dashboard is unreachable in General/Coding mode: its only opener
      was the fallback-view header (image/search modes). */
  onOpenDashboard?: () => void;
  /** Free tier (S4): optional note rendered directly under the
      header (App passes the keyless-visitor free-tier banner, or
      null for the owner / key holders — layout unchanged then). */
  topBanner?: React.ReactNode;
  activeKeysCount?: number;
  currentActiveKeyInfo?: KeyMetadata | null;
  activeMode: AppMode;
  setActiveMode: (mode: AppMode) => void;
  selectedModel?: string;
  setSelectedModel?: (model: string) => void;
  /** Coder engine for the parallel-build stage ('chat' default, or
   * 'antigravity' for the remote Antigravity agent). A coder engine,
   * not a model — deliberately separate from MODEL_OPTIONS, and it
   * never touches the 'Default' model display fallback below. */
  coderEngine?: 'chat' | 'antigravity';
  setCoderEngine?: (engine: 'chat' | 'antigravity') => void;
  developerPersona?: string;
  setDeveloperPersona?: (persona: string) => void;
  customSystemInstruction?: string;
  setCustomSystemInstruction?: (instruction: string) => void;
  outputFormat?: 'auto' | 'markdown' | 'json';
  setOutputFormat?: (format: 'auto' | 'markdown' | 'json') => void;
  multiAgent?: boolean;
  setMultiAgent?: (enabled: boolean) => void;
  onToggleTeamPanel?: () => void;
  // Team panel: the Multi-Agent button (in this view) toggles it, so the
  // panel MUST render in this same mounted tree. App.tsx used to render
  // <TeamStatus> only in its non-coding branch, which never mounts while
  // this coding view is active (the default) — the button flipped state
  // that no mounted component read, so no panel ever appeared (live QA
  // round 2, 2026-11-27).
  showTeamPanel?: boolean;
  teamStatuses?: AgentStatus[];
  onAnalyzeError?: (errText: string) => void;
  // Step 12 (P1): called after an artifact edit is saved to disk, so the
  // parent can sync any in-memory copy (e.g. currentSessionHtml, which the
  // preview iframe renders via srcDoc) with the edited content.
  onArtifactSaved?: (filePath: string, content: string) => void;
  // Restore a saved checkpoint (C-MED-9): the parent owns messages /
  // currentSessionHtml / modifiedFiles / actionSteps, so it applies the
  // snapshot; this view only loads it from IndexedDB and hands it over.
  // R1 M5: the parent reports whether the restored HTML actually
  // reached disk ({written, reason}) so the toast can say so honestly.
  onRestoreCheckpoint?: (checkpoint: Checkpoint) => Promise<CheckpointRestoreResult> | undefined;
  // Live Browser tab: the live tabs open in the panel (max 4 — the worker
  // pool cap). Empty = no session yet. The active id is the visible tab.
  liveBrowserTabs?: Array<{ id: string; url?: string }>;
  activeLiveBrowserTabId?: string | null;
  // Accepts a functional updater too (C-MED-8): the panel upserts tabs
  // against the latest state, so an agent-opened tab can't be dropped by
  // a stale prop snapshot after an awaited network call.
  onLiveBrowserTabsChange?: (tabs: Array<{ id: string; url?: string }> | LiveBrowserTabsUpdater) => void;
  onActiveLiveBrowserTabChange?: (id: string | null) => void;
  // Stop the running agent turn (Stop button / Browser-tab "Take over").
  onStopTurn?: () => void;
  // R1 S05 H2 — live voice call, wired into the main UI (same state the
  // fallback view already owns in App.tsx: liveCallMode swaps the
  // push-to-talk Mic for the live VoiceCall; liveCallActive makes Send
  // act as Stop via App.handleSend; controlRef is shared with the
  // fallback mount — only one mounts at a time, by mode).
  liveCallMode?: boolean;
  onLiveCallModeChange?: (enabled: boolean) => void;
  liveCallActive?: boolean;
  onLiveCallActiveChange?: (active: boolean) => void;
  liveCallControlRef?: { current: VoiceCallControl | null };
  /** R1 voice C1: the active chat session — threaded into the VoiceCall
      so the call records into the open chat (audit A20 H34), not the
      shared default conversation. */
  liveCallConversationId?: string;
  /** R3 voice R3-1: App's up-front session creation for a live call
      started with no open session — threaded into the VoiceCall so
      the call binds the real session id (see App.ensureLiveCallSession). */
  onEnsureLiveCallConversationId?: () => string;
  onLiveCallUserTurn?: (text: string, turnId?: string) => void;
  onLiveCallAssistantTurn?: (text: string, turnId?: string) => void;
  /** Live-call execution (2026-12-03): a voice turn opened a live
   * browser tab / built a preview — threaded into the VoiceCall so App
   * handles them exactly like a typed turn's events. */
  onLiveCallBrowser?: (info: { sessionId: string; url?: string; createdOnSecondary?: boolean }) => void;
  onLiveCallPreviewReady?: (url: string, html?: string, sessionId?: string) => void;
  liveCallDisabled?: boolean;
  // A background job running under this session (Jobs panel / queue_job).
  // The chat turn's isLoading is false while a job runs, so the Send
  isBackgroundJobRunning?: boolean;
  initialProjectFiles?: ProjectFilesPayload | null;
  onProjectFilesChange?: (files: ProjectFilesPayload) => void;
}

const STARTER_PROMPTS = [
  {
    icon: Smartphone,
    title: "PWA টাস্ক ও নোটস অ্যাপ",
    badge: "PWA Offline",
    color: "from-indigo-500/20 to-purple-500/20 border-indigo-500/30 text-indigo-300",
    prompt: "একটি পূর্ণাঙ্গ প্রোগ্রেসিভ ওয়েব অ্যাপ (PWA) টাস্ক ও নোটস ম্যানেজার বানাও যাতে অফলাইন ক্যাশ, ইনস্টল বোতাম (beforeinstallprompt), ফিল্টারিং ও লোকালস্টোরেজ পার্সিস্টেন্স থাকে।"
  },
  {
    icon: ShoppingBag,
    title: "ই-কমার্স শপিং স্টোর",
    badge: "E-Commerce",
    color: "from-emerald-500/20 to-teal-500/20 border-emerald-500/30 text-emerald-300",
    prompt: "একটি আধুনিক গ্যাজেট ও ফ্যাশন ই-কমার্স স্টোর ওয়েবসাইট তৈরি করো যাতে প্রোডাক্ট ফিল্টারিং, ইন্টারেক্টিভ কার্ট ড্রয়ার, কোড ভ্যালিডেশন ও চেকআউট মডাল থাকে।"
  },
  {
    icon: BarChart3,
    title: "SaaS অ্যানালিটিক্স ড্যাশবোর্ড",
    badge: "Dashboard",
    color: "from-blue-500/20 to-cyan-500/20 border-blue-500/30 text-blue-300",
    prompt: "একটি প্রফেশনাল SaaS বিজনেস অ্যানালিটিক্স ড্যাশবোর্ড তৈরি করো যাতে ইন্টারঅ্যাক্টিভ চার্ট, মেট্রিক কেপিআই কার্ড, ডেটা টেবিল ও ডার্ক থিম থাকে।"
  },
  {
    icon: Gamepad2,
    title: "2D ক্যানভাস স্নেক গেম PWA",
    badge: "Game PWA",
    color: "from-amber-500/20 to-orange-500/20 border-amber-500/30 text-amber-300",
    prompt: "একটি রেট্রো স্নেক / আর্কেড গেম PWA তৈরি করো যাতে স্কোরবোর্ড, হাই-স্কোর লোকালস্টোরেজে সেভ, সাউন্ড ইফেক্ট এবং মোবাইল টাচ কন্ট্রোল থাকে।"
  },
  {
    icon: Briefcase,
    title: "ক্রিয়েটিভ পোর্টফোলিও",
    badge: "Portfolio",
    color: "from-fuchsia-500/20 to-pink-500/20 border-fuchsia-500/30 text-fuchsia-300",
    prompt: "একটি আকর্ষণীয় গ্লাসমরফিজম ডার্ক পোর্টফোলিও ওয়েবসাইট তৈরি করো যাতে প্রোজেক্ট ফিল্টারিং, স্কিল বার, টেস্টিমোনিয়াল ও রিয়েল-টাইম কন্টাক্ট ফর্ম থাকে।"
  },
  {
    icon: CheckSquare,
    title: "ড্র্যাগ & ড্রপ কানবান বোর্ড",
    badge: "Productivity",
    color: "from-rose-500/20 to-red-500/20 border-rose-500/30 text-rose-300",
    prompt: "একটি ইন্টারঅ্যাক্টিভ ড্র্যাগ-অ্যান্ড-ড্রপ কানবান প্রজেক্ট ম্যানেজমেন্ট ওয়েব অ্যাপ বানাও (To Do, In Progress, Done) যাতে লোকালস্টোরেজে টাস্ক সেভ থাকে।"
  }
];

export const GoogleAIStudioCoderView: React.FC<GoogleAIStudioCoderViewProps> = ({
  messages,
  input,
  setInput,
  isLoading,
  actionLog,
  activityLogs = [],
  actionSteps = [],
  modifiedFiles,
  currentSessionId,
  currentSessionTitle,
  currentSessionHtml,
  previewUrl,
  previewDevice,
  setPreviewDevice,
  previewKey,
  setPreviewKey,
  error,
  cooldown,
  handleSend,
  handleNewChat,
  handleDownloadHtml,
  handleCopyCode,
  copiedCode,
  onOpenDrawer,
  onOpenTools,
  onOpenSecrets,
  onOpenLogs,
  onDismissError,
  onOpenDashboard,
  topBanner,
  activeKeysCount = 0,
  currentActiveKeyInfo,
  activeMode,
  setActiveMode,
  selectedModel,
  setSelectedModel,
  coderEngine = 'antigravity',
  setCoderEngine,
  developerPersona = '',
  setDeveloperPersona,
  customSystemInstruction = '',
  setCustomSystemInstruction,
  outputFormat = 'auto',
  setOutputFormat,
  multiAgent = true,
  setMultiAgent,
  onToggleTeamPanel,
  showTeamPanel = false,
  teamStatuses = [],
  onAnalyzeError,
  onArtifactSaved,
  onRestoreCheckpoint,
  liveBrowserTabs = [],
  activeLiveBrowserTabId = null,
  onLiveBrowserTabsChange,
  onActiveLiveBrowserTabChange,
  onStopTurn,
  isBackgroundJobRunning = false,
  liveCallMode = false,
  onLiveCallModeChange,
  liveCallActive = false,
  onLiveCallActiveChange,
  liveCallControlRef,
  liveCallConversationId,
  onEnsureLiveCallConversationId,
  onLiveCallUserTurn,
  onLiveCallAssistantTurn,
  onLiveCallBrowser,
  onLiveCallPreviewReady,
  liveCallDisabled = false,
  initialProjectFiles = null,
  onProjectFilesChange,
}) => {
  // Busy = a chat turn is streaming OR a background job is running under
  // this session. The Send button shows Stop for both; the streaming-only
  // indicators below still use isLoading on its own.
  const isBusy = isLoading || isBackgroundJobRunning;
  const [activeCoderTab, setActiveCoderTab] = useState<'chat' | 'preview' | 'artifacts' | 'browser'>('chat');
  // Mode menu (2026-11-29): General Assistant now uses this same view, so
  // the old coding<->general toggle becomes a full 4-mode menu — otherwise
  // Image Artist / Web Explorer would be unreachable from here.
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  // Inline mini-browser (in-chat): a compact panel above the input showing
  // the SAME live session as the full Browser tab — the user watches the
  // agent work without leaving the chat. Only one view renders at a time,
  // so the session is never duplicated.
  const [miniBrowserOpen, setMiniBrowserOpen] = useState(false);
  // Last session id the auto-open effect already handled, so re-renders
  // and tab switches never re-open a mini panel the user collapsed.
  const lastAutoOpenedSessionRef = useRef<string | null>(null);
  const [executionDuration, setExecutionDuration] = useState<number>(0);
  const [, setLastRunDuration] = useState<number>(0);
  const [selectedModelLabel, setSelectedModelLabel] = useState<string>('Default');
  const [showModelDropdown, setShowModelDropdown] = useState(false);
  // Coder-engine picker (next to the model dropdown): which engine the
  // parallel-build coders run on. Independent open state from the model
  // menu — opening one closes the other.
  const [showCoderEngineDropdown, setShowCoderEngineDropdown] = useState(false);
  const [showPersonaPopover, setShowPersonaPopover] = useState(false);
  const personaTriggerRef = useRef<HTMLButtonElement | null>(null);
  const modeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null);
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const engineTriggerRef = useRef<HTMLButtonElement | null>(null);
  const closePersonaPopover = useCallback(() => {
    setShowPersonaPopover(false);
    personaTriggerRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!showPersonaPopover) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closePersonaPopover(); };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); };
  }, [showPersonaPopover, closePersonaPopover]);
  // Pass3 C26-L2: Esc closes every menu and returns focus to its trigger.
  useEffect(() => {
    if (!modeMenuOpen && !moreMenuOpen && !showModelDropdown && !showCoderEngineDropdown) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showModelDropdown) { setShowModelDropdown(false); modelTriggerRef.current?.focus(); }
      else if (showCoderEngineDropdown) { setShowCoderEngineDropdown(false); engineTriggerRef.current?.focus(); }
      else if (modeMenuOpen) { setModeMenuOpen(false); modeTriggerRef.current?.focus(); }
      else if (moreMenuOpen) { setMoreMenuOpen(false); moreTriggerRef.current?.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); };
  }, [modeMenuOpen, moreMenuOpen, showModelDropdown, showCoderEngineDropdown]);
  const [isListening, setIsListening] = useState(false);
  const [selectedArtifact, setSelectedArtifact] = useState<string>(() =>
    currentSessionId ? `projects/${projectDirStem(currentSessionId)}/index.html` : ''
  );
  const manuallyPickedArtifactRef = useRef(false);
  // CLI-H2 / CLI-M1: latest-selection mirrors for async-load guards —
  // a fetch started for file/session A must never apply its result
  // after the user has moved to file/session B.
  const selectedArtifactRef = useRef(selectedArtifact);
  const currentSessionIdRef = useRef(currentSessionId);
  selectedArtifactRef.current = selectedArtifact;
  currentSessionIdRef.current = currentSessionId;
  const [artifactContent, setArtifactContent] = useState<string | null>(null);
  const [artifactReloadTick, setArtifactReloadTick] = useState(0);
  // Step 12 (P1): editable Artifacts panel. Read-only code inspector stays the
  // default; Edit opens a line-numbered editor whose Save calls the EXISTING
  // /api/tools/file-write endpoint (server.ts) — no new server code, no
  // model call — then bumps previewKey so the preview refreshes.
  const [isEditingArtifact, setIsEditingArtifact] = useState(false);
  const [editedArtifactContent, setEditedArtifactContent] = useState('');
  const [artifactSaveStatus, setArtifactSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [artifactSaveError, setArtifactSaveError] = useState<string | null>(null);
  // C-MED-5: true only after a real file read succeeds (or the in-memory
  // currentSessionHtml backs an index.html view). Edit/Save stay blocked
  // while loading or when the read failed — never seed the editor from a
  // "Loading file..." / error placeholder.
  const [artifactLoaded, setArtifactLoaded] = useState(false);
  // A26-H3/H4: base content the edit started from, external-change
  // conflict flag, binary flag.
  const artifactBaseRef = useRef<string>('');
  const editedArtifactContentRef = useRef('');
  const [artifactConflict, setArtifactConflict] = useState(false);
  const [artifactBinary, setArtifactBinary] = useState(false);
  // Pass2 B26-M15: disk-read failure with cache shown.
  const [artifactLoadError, setArtifactLoadError] = useState<string | null>(null);
  const lastConfirmedArtifactRef = useRef<{ path: string; content: string } | null>(null);
  const restoredDraftKeyRef = useRef<string>('');
  const isArtifactDirty = isEditingArtifact && editedArtifactContent !== artifactBaseRef.current;
  const isBusyRef = useRef(isBusy);
  isBusyRef.current = isBusy;
  // Pass3 C26-H4: a successful restore exits edit mode and kills the
  // buffer/base/conflict + every persisted draft of the session, so
  // Save / draft-restore cannot overwrite the just-restored state.
  const clearEditorAfterRestore = (sessionId: string | null): void => {
    clearAllArtifactDrafts(sessionId);
    restoredDraftKeyRef.current = '';
    artifactBaseRef.current = '';
    editedArtifactContentRef.current = '';
    setEditedArtifactContent('');
    setIsEditingArtifact(false);
    setArtifactConflict(false);
    setArtifactSaveStatus('idle');
    setArtifactSaveError(null);
    setArtifactContent(null);
    setArtifactLoaded(false);
    setArtifactReloadTick((t) => t + 1);
  };
  const [checkpointToast, setCheckpointToastState] = useState<string | null>(null);
  const checkpointToastIdRef = useRef(0);
  const setCheckpointToast = useCallback((msg: string | null) => {
    const id = ++checkpointToastIdRef.current;
    setCheckpointToastState(msg);
    if (msg) {
      setTimeout(() => {
        if (checkpointToastIdRef.current === id) setCheckpointToastState(null);
      }, 3000);
    }
  }, []);
  // C-MED-9: whether a real checkpoint exists for this session (drives the
  // Restore button — it only renders when there is something to restore).
  const [hasCheckpoint, setHasCheckpoint] = useState(false);
  // S1: per-turn version checkpoints (server snapshots of
  // projects/<sessionId>/, newest first) + 1-click restore.
  const [versions, setVersions] = useState<ProjectVersion[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [restoringVersionId, setRestoringVersionId] = useState<string | null>(null);
  const [versionNotice, setVersionNotice] = useState<string | null>(null);
  // Phase 6 (H2): checkpoint history — every Checkpoint save for this
  // session, newest first, capped at 10 in db.ts. Loaded with the
  // Artifacts tab, restored through the same onRestoreCheckpoint path
  // as the single latest-wins checkpoint.
  const [checkpointHistory, setCheckpointHistory] = useState<CheckpointHistoryEntry[]>([]);
  const [checkpointHistoryLoading, setCheckpointHistoryLoading] = useState(false);
  const checkpointHistorySeqRef = useRef(0);
  const loadCheckpointHistory = useCallback(async (sessionId: string) => {
    // Pass3 C26-M11: per-list sequence — out-of-order refreshes must
    // not resurrect a stale list or clear a newer load's flag.
    const seq = ++checkpointHistorySeqRef.current;
    setCheckpointHistoryLoading(true);
    try {
      const history = await listCheckpointHistory(sessionId);
      if (seq !== checkpointHistorySeqRef.current) return;
      if (sessionId !== currentSessionIdRef.current) return;
      setCheckpointHistory(history);
    } catch {
      if (seq !== checkpointHistorySeqRef.current) return;
      if (sessionId !== currentSessionIdRef.current) return;
      setCheckpointHistory([]);
    } finally {
      if (seq === checkpointHistorySeqRef.current) setCheckpointHistoryLoading(false);
    }
  }, []);
  const versionsSeqRef = useRef(0);
  const loadVersions = useCallback(async (sessionId: string) => {
    const seq = ++versionsSeqRef.current;
    setVersionsLoading(true);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(sessionId)}/versions`, { signal: AbortSignal.timeout(20_000) });
      const data: unknown = await parseJsonSafe(res);
      if (seq !== versionsSeqRef.current) return;
      if (sessionId !== currentSessionIdRef.current) return;
      // R2-P2-S25-L18: wake-up/error keeps the previous list + notice,
      // never silently empties history.
      if (!res.ok || !isRecord(data) || !Array.isArray(data.versions)) {
        setVersionNotice('⚠ সার্ভার জেগে উঠছে — ভার্সন ইতিহাস এখন লোড করা যায়নি, আগের তালিকাই দেখানো হচ্ছে');
        return;
      }
      setVersions(data.versions.filter(isProjectVersion).sort((a, b) => b.createdAt - a.createdAt));
    } catch {
      if (seq !== versionsSeqRef.current) return;
      if (sessionId !== currentSessionIdRef.current) return;
      setVersionNotice('⚠ ভার্সন ইতিহাস লোড করা যায়নি — আগের তালিকাই দেখানো হচ্ছে');
    } finally {
      if (seq === versionsSeqRef.current) setVersionsLoading(false);
    }
  }, []);
  // Refresh the list whenever the Artifacts tab opens for a session —
  // a turn that just finished has already snapshotted on the server.
  useEffect(() => {
    if (activeCoderTab !== 'artifacts' || !currentSessionId) {
      if (!currentSessionId) {
        setVersions([]);
        setCheckpointHistory([]);
      }
      return;
    }
    void loadVersions(currentSessionId);
    void loadCheckpointHistory(currentSessionId);
  }, [activeCoderTab, currentSessionId, loadVersions, loadCheckpointHistory]);
  const [projectFiles, setProjectFiles] = useState<ProjectFilesPayload | null>(null);
  // A26-C2/M5: refs so loadProjectFiles identity is stable; signature
  // dedupe; explicit load-error/loading states (not "no project").
  const initialProjectFilesRef = useRef(initialProjectFiles);
  initialProjectFilesRef.current = initialProjectFiles;
  const currentSessionHtmlRef = useRef(currentSessionHtml);
  currentSessionHtmlRef.current = currentSessionHtml;
  const onProjectFilesChangeRef = useRef(onProjectFilesChange);
  onProjectFilesChangeRef.current = onProjectFilesChange;
  const projectFilesSigRef = useRef<string>('');
  const [projectFilesLoading, setProjectFilesLoading] = useState(false);
  const [projectFilesLoadError, setProjectFilesLoadError] = useState<string | null>(null);
  const applyProjectFiles = useCallback((nextPf: ProjectFilesPayload, notify: boolean) => {
    const sig = projectFilesSignature(nextPf);
    if (sig === projectFilesSigRef.current) return; // unchanged: keep identity, no parent churn
    setProjectFiles(nextPf);
    // C20-M11: record signature only after parent notify succeeds —
    // a failed save must not mark the payload as persisted.
    if (notify) onProjectFilesChangeRef.current?.(nextPf);
    projectFilesSigRef.current = sig;
  }, []);
  // M5 (slice 26): restore-to-disk failure message — loadProjectFiles used
  // to claim in-memory files were on disk while the restore POST failed
  // silently. Plus a per-session guard so a failed restore is attempted
  // once per visit instead of re-POSTing on every loadProjectFiles poll.
  const [projectFilesRestoreError, setProjectFilesRestoreError] = useState<string | null>(null);
  const restoreAttemptedSessionRef = useRef<string | null>(null);
  const [sandpackRuntimeError, setSandpackRuntimeError] = useState(false);
  const [previewLoadTimedOut, setPreviewLoadTimedOut] = useState(false);
  // Audit5: preview REMOUNT nonce — bumped ONLY by explicit Reload /
  // refresh taps. previewKey (App) still bumps on content changes to
  // reload the disk src via its cache-buster, but neither the iframe
  // element nor Sandpack remounts/refreshes for those or for tab
  // switches, so preview-internal state survives.
  const [previewRefreshNonce, setPreviewRefreshNonce] = useState(0);
  const handlePreviewRefresh = useCallback(() => {
    setPreviewKey((k) => k + 1);
    setPreviewRefreshNonce((k) => k + 1);
  }, [setPreviewKey]);
  // Pass2 B26-M1: a successful load cancels the timeout banner.
  const previewLoadedRef = useRef(false);
  useEffect(() => {
    setPreviewLoadTimedOut(false);
    previewLoadedRef.current = false;
    if (activeCoderTab !== 'preview') return;
    const t = setTimeout(() => {
      if (!previewLoadedRef.current) setPreviewLoadTimedOut(true);
    }, 20_000);
    return () => { clearTimeout(t); };
  }, [previewKey, activeCoderTab, currentSessionId, previewDevice]);
  const [sandpackShowCode, setSandpackShowCode] = useState(false);
  const [previewEngineOverride, setPreviewEngineOverride] = useState<'auto' | 'sandpack' | 'html'>('auto');
  const [isPreviewFullscreen, setIsPreviewFullscreen] = useState(false);

  useEffect(() => {
    if (activeCoderTab !== 'preview' && isPreviewFullscreen) {
      setIsPreviewFullscreen(false);
    }
  }, [activeCoderTab, isPreviewFullscreen]);

  useEffect(() => {
    if (!isPreviewFullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsPreviewFullscreen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => { window.removeEventListener('keydown', onKeyDown); };
  }, [isPreviewFullscreen]);

  // Pass2 B26-H5: monotonic request sequence — a slow older response
  // must never overwrite newer state (or re-restore stale files).
  const loadProjectFilesSeqRef = useRef(0);
  // Pass2 B26-M14: one shared file-operation lock (version restore,
  // checkpoint restore/save, artifact save).
  const fileOpLockRef = useRef(false);
  // Pass3 C26-H2: explicit-op generation — a loadProjectFiles that
  // started before an explicit restore/save must not POST its stale
  // restore-files snapshot after that op lands.
  const explicitFileOpGenRef = useRef(0);
  const [fileOpBusy, setFileOpBusy] = useState(false);
  const acquireFileOp = (): boolean => {
    if (fileOpLockRef.current) return false;
    explicitFileOpGenRef.current += 1;
    fileOpLockRef.current = true;
    setFileOpBusy(true);
    return true;
  };
  const releaseFileOp = (): void => {
    fileOpLockRef.current = false;
    setFileOpBusy(false);
  };
  const loadProjectFiles = useCallback(async (sessionId: string): Promise<boolean> => {
    const seq = ++loadProjectFilesSeqRef.current;
    const explicitGenAtStart = explicitFileOpGenRef.current;
    const isLatest = (): boolean => seq === loadProjectFilesSeqRef.current;
    const initialProjectFiles = initialProjectFilesRef.current;
    const currentSessionHtml = currentSessionHtmlRef.current;
    setProjectFilesLoading(true);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(sessionId)}/files`, { signal: AbortSignal.timeout(30_000) });
      if (!isLatest()) return false;
      if (!res.ok) {
        if (sessionId === currentSessionIdRef.current) {
          setProjectFilesLoadError('প্রজেক্ট ফাইল লোড করা যায়নি — সার্ভার জেগে উঠছে, আবার চেষ্টা করুন।');
        }
        return false;
      }
      // R2-P3-S25-L3: wake-up HTML must not throw into the catch
      // (which reseeds initialProjectFiles) — parseJsonSafe gives
      // null and the prior state simply stays.
      const raw: unknown = await parseJsonSafe(res);
      if (!isLatest()) return false;
      if (!isRecord(raw)) {
        if (sessionId === currentSessionIdRef.current) {
          setProjectFilesLoadError('প্রজেক্ট ফাইল লোড করা যায়নি — সার্ভার জেগে উঠছে, আবার চেষ্টা করুন।');
        }
        return false;
      }
      if (sessionId === currentSessionIdRef.current) setProjectFilesLoadError(null);
      // CLI-M1: ignore a slow load that resolves after a session switch.
      if (sessionId !== currentSessionIdRef.current) return false;
      const filesObj: Record<string, string> = {};
      if (isRecord(raw.files)) {
        for (const [k, v] of Object.entries(raw.files)) {
          if (typeof v === 'string') filesObj[k] = v;
        }
      }
      const depsObj: Record<string, string> = {};
      if (isRecord(raw.dependencies)) {
        for (const [k, v] of Object.entries(raw.dependencies)) {
          if (typeof v === 'string') depsObj[k] = v;
        }
      }
      const filePaths = Array.isArray(raw.filePaths)
        ? raw.filePaths.filter((p): p is string => typeof p === 'string')
        : [];
      if (raw.exists) {
        const nextPf: ProjectFilesPayload = {
          exists: true,
          isReactProject: Boolean(raw.isReactProject),
          entry: asString(raw.entry),
          dependencies: depsObj,
          files: filesObj,
          filePaths,
          truncated: raw.truncated === true,
        };
        applyProjectFiles(nextPf, true);
        setProjectFilesRestoreError(null);
        return true;
      } else {
        // Disk files missing (e.g. Render container restart / disk wipe).
        // Restore the persisted files to disk and only claim them once
        // the server confirms. M5 (slice 26): the old code set the
        // in-memory files as the project state and fired the restore
        // POST fire-and-forget (.catch(() => {})), so a failed restore
        // left preview/artifacts/download presenting files that were
        // not on disk. One attempt per session visit — loadProjectFiles
        // is polled, so without the guard a failed restore would
        // re-POST forever.
        if (restoreAttemptedSessionRef.current !== sessionId) {
          restoreAttemptedSessionRef.current = sessionId;
          const hasPersistedFiles = initialProjectFiles?.exists && Object.keys(initialProjectFiles.files || {}).length > 0;
          const restoreBody = hasPersistedFiles
            ? { files: initialProjectFiles.files, generatedHtml: currentSessionHtml || undefined }
            : currentSessionHtml
              ? { files: {}, generatedHtml: currentSessionHtml }
              : null;
          if (restoreBody) {
            // Pass3 C26-H2: hold the file-op lock across the POST and
            // re-check the explicit-op generation immediately before
            // sending — a stale snapshot must never land after an
            // explicit restore/save. Superseded = skip silently (the
            // explicit op reloads project files itself).
            if (explicitFileOpGenRef.current !== explicitGenAtStart || !acquireFileOp()) {
              return false;
            }
            let restored = false;
            try {
              const restoreRes = await fetch(`/api/projects/${encodeURIComponent(sessionId)}/restore-files`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(restoreBody),
                signal: AbortSignal.timeout(30_000),
              });
              // R2-P3-S25-L3: a 2xx wake-up body wrote nothing —
              // only the server's JSON success field confirms disk.
              const restoreData: unknown = await parseJsonSafe(restoreRes);
              restored = restoreRes.ok && isRecord(restoreData) && restoreData.success === true;
            } catch {
              restored = false;
            } finally {
              releaseFileOp();
            }
            // CLI-M1: ignore a slow restore that resolves after a session switch.
            if (sessionId !== currentSessionIdRef.current || !isLatest()) return false;
            if (restored) {
              setProjectFilesRestoreError(null);
              if (hasPersistedFiles && initialProjectFiles) {
                applyProjectFiles(initialProjectFiles, true);
              } else {
                void loadProjectFiles(sessionId);
              }
              return true;
            } else {
              setProjectFilesRestoreError('প্রজেক্ট ফাইল সার্ভারে ফেরানো যায়নি — প্রিভিউ/ডাউনলোডে ফাইল নাও থাকতে পারে। আবার বানাতে বলুন বা রিলোড করুন।');
              applyProjectFiles({ exists: false, isReactProject: false, dependencies: {}, files: {}, filePaths: [] }, false);
              return false;
            }
          } else {
            applyProjectFiles({ exists: false, isReactProject: false, dependencies: {}, files: {}, filePaths: [] }, false);
            return false;
          }
        } else {
          applyProjectFiles({ exists: false, isReactProject: false, dependencies: {}, files: {}, filePaths: [] }, false);
          return false;
        }
      }
    } catch {
      if (sessionId !== currentSessionIdRef.current || !isLatest()) return false;
      // A26-M5: surface the failure instead of presenting as empty.
      setProjectFilesLoadError('প্রজেক্ট ফাইল লোড করা যায়নি — নেটওয়ার্ক/সার্ভার সমস্যা, আবার চেষ্টা করুন।');
      if (initialProjectFiles?.exists && Object.keys(initialProjectFiles.files || {}).length > 0) {
        applyProjectFiles(initialProjectFiles, false);
      }
      return false;
    } finally {
      // Pass2 B26-H6: clear unconditionally (latest request only, so
      // an older resolution cannot hide a newer load).
      if (isLatest()) setProjectFilesLoading(false);
    }
  }, [applyProjectFiles]);

  useEffect(() => {
    // M5 (slice 26): a fresh visit to a session gets one fresh restore
    // attempt — the guard is keyed per visit, not per session forever.
    restoreAttemptedSessionRef.current = null;
    setProjectFilesRestoreError(null);
  }, [currentSessionId]);

  useEffect(() => {
    // A26-C2: keyed on the SESSION only. initialProjectFiles identity
    // churn (parent echoing our own payload back) must not reset the
    // engine/history or refetch — that was the infinite loop.
    setPreviewEngineOverride('auto');
    setSandpackRuntimeError(false);
    setAnnotationMode(false);
    setIsPreviewFullscreen(false);
    setShareOpen(false);
    projectFilesSigRef.current = '';
    const seed = initialProjectFilesRef.current;
    // Pass3 C26-M4: no session = no project files surface at all.
    if (seed && currentSessionId) applyProjectFiles(seed, false); else setProjectFiles(null);
    setVersions([]);
    setCheckpointHistory([]);
    // Pass2 B26-H6: no stuck loading flags across a switch.
    setVersionsLoading(false);
    setCheckpointHistoryLoading(false);
    setRestoringVersionId(null);
    if (!currentSessionId) {
      setProjectFilesLoading(false);
      return;
    }
    void loadProjectFiles(currentSessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSessionId]);
  // Late-arriving initial files (cloud pull) for the same session:
  // seed only when we hold nothing yet.
  useEffect(() => {
    if (!currentSessionId || !initialProjectFiles?.exists) return;
    if (projectFiles?.exists && Object.keys(projectFiles.files || {}).length > 0) return;
    applyProjectFiles(initialProjectFiles, false);
  }, [initialProjectFiles, projectFiles, applyProjectFiles, currentSessionId]);

  useEffect(() => {
    if (!currentSessionId) return;
    if (activeCoderTab !== 'preview' && activeCoderTab !== 'artifacts' && !isLoading && modifiedFiles.length === 0) {
      return;
    }
    const timer = setTimeout(() => {
      void loadProjectFiles(currentSessionId);
    }, isLoading ? 600 : 120);
    return () => { clearTimeout(timer); };
  }, [currentSessionId, activeCoderTab, isLoading, modifiedFiles.length, previewKey, loadProjectFiles]);

  const handleRestoreVersion = async (version: ProjectVersion) => {
    if (!currentSessionId || restoringVersionId || fileOpLockRef.current) return;
    // Pass3 C26-M2: never race a running turn/job writing disk.
    if (isBusyRef.current) { setVersionNotice('⚠ কাজ চলছে — শেষ হলে ভার্সন ফেরান।'); return; }
    const dirtyNote = isArtifactDirty ? ' আপনার সংরক্ষণ না করা এডিট হারিয়ে যাবে।' : '';
    if (!window.confirm(`এই ভার্সনে ফিরে যাবেন? বর্তমান ফাইলগুলো এই ভার্সনের ফাইল দিয়ে বদলে যাবে।${dirtyNote}`)) return;
    if (!acquireFileOp()) return;
    const forSession = currentSessionId;
    // Pass2 B26-H5: never auto-restore stale files right after an
    // explicit restore.
    restoreAttemptedSessionRef.current = forSession;
    setRestoringVersionId(version.id);
    setVersionNotice(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(currentSessionId)}/versions/${encodeURIComponent(version.id)}/restore`,
        { method: 'POST', signal: AbortSignal.timeout(30_000) },
      );
      // R2-P1-S25-L10: a bare res.json() on Render's HTML wake-up page
      // threw a raw SyntaxError into the notice. parseJsonSafe returns
      // null for non-JSON, so say plainly the server is waking up.
      // (SERVER_WAKING_MESSAGE is key-test wording — "press Test again"
      // — so the restore path uses its own plain message instead.)
      const data: unknown = await parseJsonSafe(res);
      if (data === null) throw new Error('সার্ভার জেগে উঠছে — কয়েক সেকেন্ড পরে আবার চেষ্টা করুন');
      const body = isRecord(data) ? data : {};
      if (!res.ok || !asBoolean(body.success)) throw new Error(asString(body.error) || 'Restore failed.');
      if (currentSessionIdRef.current !== forSession) return;
      clearEditorAfterRestore(forSession); // Pass3 C26-H4
      let restoreWarning = false;
      // Preview remount: the iframe renders currentSessionHtml via
      // srcDoc when set, so sync it from the restored index.html, then
      // bump previewKey so the URL-served iframe reloads too.
      try {
        const htmlRes = await fetch(`/projects/${projectDirStem(forSession)}/index.html?restore=${encodeURIComponent(version.id)}`, { signal: AbortSignal.timeout(15_000) });
        if (htmlRes.ok) {
          const html = await htmlRes.text();
          // A26-M6: re-check session after EVERY await.
          if (currentSessionIdRef.current !== forSession) return;
          onArtifactSaved?.(`projects/${projectDirStem(forSession)}/index.html`, html);
        } else if (currentSessionIdRef.current === forSession) {
          restoreWarning = true;
          setVersionNotice('⚠ ভার্সন ফিরেছে, কিন্তু প্রিভিউ আপডেট পড়া যায়নি — রিফ্রেশ করুন');
        }
      } catch {
        // Pass3 C26-M11: silent catch used to let success overwrite.
        if (currentSessionIdRef.current === forSession) {
          restoreWarning = true;
          setVersionNotice('⚠ ভার্সন ফিরেছে, কিন্তু প্রিভিউ আপডেট পড়া যায়নি — রিফ্রেশ করুন');
        }
      }
      if (currentSessionIdRef.current !== forSession) return;
      const filesOk = await loadProjectFiles(forSession);
      if (currentSessionIdRef.current !== forSession) return;
      setPreviewKey((k) => k + 1);
      // Pass3 C26-M11: success never overwrites its own warning.
      if (!filesOk && !restoreWarning) {
        setVersionNotice('⚠ ভার্সন ফিরেছে, কিন্তু ফাইল তালিকা লোড হয়নি — রিফ্রেশ করুন');
      } else if (!restoreWarning) {
        setVersionNotice('✅ ভার্সন ফিরিয়ে আনা হয়েছে — প্রিভিউ আপডেট হচ্ছে');
      }
      setTimeout(() => { setVersionNotice(null); }, 4000);
      await loadVersions(forSession);
    } catch (err: unknown) {
      if (currentSessionIdRef.current !== forSession) return;
      setVersionNotice(`⚠ ফেরানো যায়নি: ${err instanceof Error && err.message ? err.message : 'অজানা ত্রুটি'}`);
      setTimeout(() => { setVersionNotice(null); }, 4000);
    } finally {
      // Pass2 B26-H6: unconditional — a mid-flight switch stuck this.
      setRestoringVersionId(null);
      releaseFileOp();
    }
  };
  // C-HIGH-1: the session-scoped index.html path — the Artifacts tree
  // entry and the edit-save target for this session's site, so an edit
  // never lands in another session's (or the shared) projects/index.html.
  // Pass2 B26-H7: no session = no artifact path at all (the shared
  // projects/index.html was selectable/editable/savable).
  const sessionIndexPath = currentSessionId
    ? `projects/${projectDirStem(currentSessionId)}/index.html`
    : '';
  const [previewErrors, setPreviewErrors] = useState<Array<{ message: string; source?: string; line?: number; col?: number }>>([]);
  // S3 annotation mode: while on, clicks in the Live Preview iframe are
  // captured by the injected bridge script (server/agent/websiteDeployer.ts)
  // and reported here as 'nexus-preview-annotate'; the captured element
  // pre-fills the chat input so the user just adds what to change.
  // One-shot: a capture turns the mode off again. Off by default, so
  // normal preview interaction (links, buttons, scrolling) is untouched.
  const [annotationMode, setAnnotationMode] = useState(false);
  // Pass2 B26-H1: the message handler reads this ref — annotate
  // messages are honoured ONLY while the user enabled annotation.
  const annotationModeRef = useRef(false);
  annotationModeRef.current = annotationMode;
  const previewIframeRef = useRef<HTMLIFrameElement | null>(null);
  const chatInputRef = useRef<HTMLTextAreaElement | null>(null);
  const sendAnnotationModeToPreview = useCallback((enabled: boolean) => {
    try {
      // A26-C1: preview is opaque-origin now, so targetOrigin must
      // be '*' — but the message goes only to that iframe's window
      // and carries just an enable flag.
      previewIframeRef.current?.contentWindow?.postMessage(
        { type: 'nexus-annotation-mode', enabled },
        '*',
      );
    } catch { /* preview not mounted yet — iframe onLoad re-syncs */ }
  }, []);
  // Pass3 C26-M4: ignore initialProjectFiles with no session.
  const activePf = !currentSessionId
    ? null
    : (projectFiles?.exists ? projectFiles : null) ?? (initialProjectFiles?.exists ? initialProjectFiles : null) ?? projectFiles;
  const isSandpackActive = Boolean(
    activePf?.exists &&
    (activePf.isReactProject ? previewEngineOverride !== 'html' : previewEngineOverride === 'sandpack')
  );
  const hasDiskHtmlEntry = Boolean(
    activePf?.exists &&
    activePf.files &&
    ('/index.html' in activePf.files || 'index.html' in activePf.files)
  );
  // Pass2 B26-M8: parse + same-origin + session-path check, never a
  // substring test. No session = no disk preview (B26-H7).
  const resolvedPreviewBase =
    isSafeSessionPreviewUrl(previewUrl, currentSessionId, window.location.origin)
      ? previewUrl
      : currentSessionId
        ? `/projects/${encodeURIComponent(currentSessionId)}/index.html`
        : '';
  const diskPreviewSrc = resolvedPreviewBase
    ? appendCacheBuster(resolvedPreviewBase, 'v', previewKey)
    : '';
  // Pass3 C26-M10: prefer srcDoc when in-memory HTML is newer than
  // (differs from) the disk index — disk used to win while stale.
  const diskIndexHtml = activePf?.files?.['/index.html'] ?? activePf?.files?.['index.html'];
  const shouldUseDiskIframe = !currentSessionHtml
    || (hasDiskHtmlEntry && diskIndexHtml === currentSessionHtml);
  // No project built yet: no generated HTML, no project files, and no files modified in this
  // session — show a friendly Bengali empty state instead of a blank white
  // iframe (live QA 2026-11-27).
  const hasAnyProjectFiles = Boolean(currentSessionId && (
    (projectFiles?.exists && Object.keys(projectFiles.files || {}).length > 0) ||
    (initialProjectFiles?.exists && Object.keys(initialProjectFiles.files || {}).length > 0)
  ));
  const noProjectYet = !currentSessionHtml && !previewUrl && modifiedFiles.length === 0 && !hasAnyProjectFiles && !projectFilesLoading;
  // Pass3 C26-M10: iframe onLoad fires for 404 pages too — probe the
  // disk preview and surface the timeout banner on a definitive miss.
  useEffect(() => {
    if (activeCoderTab !== 'preview' || !shouldUseDiskIframe || !resolvedPreviewBase || noProjectYet) return;
    let cancelled = false;
    void fetch(resolvedPreviewBase, { method: 'GET', signal: AbortSignal.timeout(15_000) })
      .then((r) => {
        void r.body?.cancel().catch(() => undefined);
        if (!cancelled && !r.ok) setPreviewLoadTimedOut(true);
      })
      .catch(() => { /* unreachable: the 20s timeout banner covers it */ });
    return () => { cancelled = true; };
  }, [activeCoderTab, shouldUseDiskIframe, resolvedPreviewBase, previewKey, noProjectYet]);

  // Phase 6 (H3): preview share + QR. shareUrl is null until a real
  // project exists — the panel then shows the honest empty state
  // instead of a QR code for a placeholder URL. The QR is rendered
  // client-side from that exact URL (qrcode package, no service).
  const [shareOpen, setShareOpen] = useState(false);
  const [shareQrUrl, setShareQrUrl] = useState<string | null>(null);
  // R1 L1: a failed QR render must say so — without this the panel
  // showed "QR কোড তৈরি হচ্ছে…" forever after a failure.
  const [shareQrError, setShareQrError] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);
  // Pass2 B22-M2: ONLY the signed token URL is shareable — the
  // plain URL 403s for anyone else, so showing/copying/QR-ing it
  // first handed out a dead link. No QR/copy until the mint lands;
  // a mint failure says so.
  const [tokenShareUrl, setTokenShareUrl] = useState<string | null>(null);
  // Union B22-M2/B26-M7: only the signed token URL is shareable;
  // pending/failed states are said out loud, never a dead plain link.
  const [shareMintState, setShareMintState] = useState<'idle' | 'pending' | 'ready' | 'failed'>('idle');
  useEffect(() => {
    setTokenShareUrl(null);
    setShareRevoked(false);
    if (!shareOpen || !currentSessionId || noProjectYet) { setShareMintState('idle'); return; }
    let cancelled = false;
    setShareMintState('pending');
    void fetch(`/api/projects/${encodeURIComponent(currentSessionId)}/share-token`, { method: 'POST', signal: AbortSignal.timeout(15_000) })
      .then(async (r) => (r.ok ? (await r.json()) as { sharePath?: string } : null))
      .then((data) => {
        if (cancelled) return;
        if (isSafeSharePath(data?.sharePath)) {
          setTokenShareUrl(`${window.location.origin}${data.sharePath}`);
          setShareMintState('ready');
        } else {
          setShareMintState('failed');
        }
      })
      .catch(() => { if (!cancelled) setShareMintState('failed'); });
    return () => { cancelled = true; };
  }, [shareOpen, currentSessionId, noProjectYet]);
  const shareUrl = shareMintState === 'pending' ? null : tokenShareUrl;
  useEffect(() => {
    if (!shareOpen || !shareUrl) {
      setShareQrUrl(null);
      setShareQrError(false);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(shareUrl, { width: 200, margin: 1, color: { dark: '#0f172a', light: '#ffffff' } })
      .then((url) => { if (!cancelled) { setShareQrUrl(url); setShareQrError(false); } })
      .catch(() => { if (!cancelled) { setShareQrUrl(null); setShareQrError(true); } });
    return () => { cancelled = true; };
  }, [shareOpen, shareUrl]);

  // Pass3 C22-M1: revoke button — the panel promised revocation
  // but offered no way to do it.
  const [shareRevoked, setShareRevoked] = useState(false);
  const handleRevokeShareLinks = async () => {
    if (!currentSessionId) return;
    try {
      const r = await fetch(
        `/api/projects/${encodeURIComponent(currentSessionId)}/share-token/revoke`,
        { method: 'POST' },
      );
      if (!r.ok) throw new Error('revoke failed');
      setTokenShareUrl(null);
      setShareQrUrl(null);
      setShareMintState('idle');
      setShareRevoked(true);
      setCheckpointToast('সব শেয়ার লিংক বাতিল করা হয়েছে ✓');
    } catch {
      setCheckpointToast('⚠ শেয়ার লিংক বাতিল করা যায়নি — আবার চেষ্টা করুন');
    }
  };

  const handleCopyShareLink = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setShareCopied(true);
      setTimeout(() => { setShareCopied(false); }, 2000);
    } catch {
      setCheckpointToast('⚠ লিংক কপি করা যায়নি — ঠিকানা বার থেকে কপি করুন');

    }
  };

  const handleSharePreview = async () => {
    if (!shareUrl) return;
    // Web Share API first (phone share sheet); a dismissed sheet or a
    // missing API falls through to the clipboard copy below.
    if (typeof navigator !== 'undefined' && 'share' in navigator) {
      try {
        await navigator.share({ title: currentSessionTitle || 'Nexus Preview', url: shareUrl });
        return;
      } catch (err: unknown) {
        // R2-P2-S25-L21: user dismissed the share sheet — respect it,
        // do not overwrite their clipboard.
        if (err instanceof Error && err.name === 'AbortError') return;
        // Other failures fall through to clipboard.
      }
    }
    await handleCopyShareLink();
  };

  useEffect(() => {
    setPreviewErrors([]);
  }, [previewKey, currentSessionId]);

  // Live Browser: when the agent opens a live tab (or the active tab
  // changes), show it where the user already is — as the inline mini
  // panel if they are in chat (stay in chat, no tab yank), otherwise
  // switch to the full Browser tab so the tab is still visible.
  // Collapsing the mini panel is respected: the same tab id never
  // re-opens it.
  const activeLiveBrowserTab = liveBrowserTabs.find((t) => t.id === activeLiveBrowserTabId) ?? null;
  useEffect(() => {
    if (!activeLiveBrowserTabId) {
      lastAutoOpenedSessionRef.current = null;
      setMiniBrowserOpen(false);
      return;
    }
    if (lastAutoOpenedSessionRef.current === activeLiveBrowserTabId) return;
    lastAutoOpenedSessionRef.current = activeLiveBrowserTabId;
    if (activeCoderTab === 'chat') setMiniBrowserOpen(true);
    else setActiveCoderTab('browser');
  }, [activeLiveBrowserTabId, activeCoderTab]);

  const isPreviewFullscreenRef = useRef(false);
  isPreviewFullscreenRef.current = isPreviewFullscreen;
  const activeCoderTabRef = useRef(activeCoderTab);
  activeCoderTabRef.current = activeCoderTab;
  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>) => {
      // A26-M4/C1: opaque-origin preview reports origin "null" — the
      // trust check is the SOURCE window being our preview iframe.
      if (!previewIframeRef.current || event.source !== previewIframeRef.current.contentWindow) return;
      const data = event.data;
      if (!isRecord(data) || typeof data.type !== 'string') return;
      // Pass3 C26-M6: escape only acts in fullscreen/annotation —
      // any preview could otherwise exit fullscreen / cancel modes.
      if (data.type === 'nexus-preview-escape') {
        if (isPreviewFullscreenRef.current || annotationModeRef.current) {
          setIsPreviewFullscreen(false);
          setAnnotationMode(false);
        }
        return;
      }
      if (data.type === 'nexus-preview-error') {
        // Pass3 C26-H3/M6: sanitized payload, and only while the
        // preview is actually being viewed.
        if (activeCoderTabRef.current !== 'preview' && !isPreviewFullscreenRef.current) return;
        const payload = sanitizePreviewErrorPayload(data.payload);
        if (!payload) return;
        setPreviewErrors((prev) => {
          if (prev.some((e) => e.message === payload.message)) return prev;
          return [...prev.slice(-4), payload];
        });
      }
      // S3 annotation capture: the bridge reports the clicked element's
      // selector + visible text. Pre-fill the chat prompt (do NOT
      // auto-send — the user adds what to change), switch to chat and
      // focus the input. The prompt then routes through the existing
      // agent loop unchanged; the model edits via replace_file_content.
      const annotatePayload = isRecord(data.payload) ? data.payload : null;
      if (data.type === 'nexus-preview-annotate' && annotationModeRef.current && annotatePayload && typeof annotatePayload.selector === 'string') {
        // One-shot: consume the mode before acting.
        annotationModeRef.current = false;
        const selector = annotatePayload.selector.slice(0, 300);
        const text = typeof annotatePayload.text === 'string' ? annotatePayload.text : '';
        // Pass3 C26-M6: selector is untrusted too — JSON-quote it so
        // embedded newlines/instructions cannot read as user text.
        const label = `${JSON.stringify(selector)}${text ? ` — (পেজের লেখা: ${JSON.stringify(text.slice(0, 120))})` : ''}`;
        const line = `এই এলিমেন্টটি বদলাও: ${label} — `;
        setInput((prev) => (prev.trim() ? `${prev.trim()}\n${line}` : line));
        setAnnotationMode(false);
        setActiveCoderTab('chat');
        setTimeout(() => chatInputRef.current?.focus(), 60);
      }
    };
    window.addEventListener('message', onMessage);
    return () => { window.removeEventListener('message', onMessage); };
  }, []);

  // S3: push the annotation flag into the preview iframe whenever the
  // mode flips or the preview (re)mounts — the iframe may already be
  // loaded (toggle pressed while viewing it), so onLoad alone is not
  // enough; onLoad covers the mount-while-on case.
  useEffect(() => {
    if (activeCoderTab === 'preview') sendAnnotationModeToPreview(annotationMode);
  }, [annotationMode, activeCoderTab, previewKey, sendAnnotationModeToPreview]);
  // A26-L2: Esc closes share panel / annotation mode.
  useEffect(() => {
    if (!shareOpen && !annotationMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setShareOpen(false); setAnnotationMode(false); }
    };
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('keydown', onKey); };
  }, [shareOpen, annotationMode]);

  type ModelTaskTab = 'coding' | 'planning' | 'chat' | 'vision' | 'voice' | 'tts';
  type SelectableModelTask = 'coding' | 'planning' | 'chat' | 'vision';
  interface LiveModelOption {
    id: string;
    provider: string;
    label: string;
    short: string;
    desc: string;
    healthy: boolean;
    limitLabel?: string;
    selectable: boolean;
  }
  const MODEL_TASK_TABS: ReadonlyArray<{ id: ModelTaskTab; label: string; selectable: boolean }> = [
    { id: 'coding', label: 'Coding', selectable: true },
    { id: 'planning', label: 'Plan', selectable: true },
    { id: 'chat', label: 'Chat', selectable: true },
    { id: 'vision', label: 'Vision', selectable: true },
    { id: 'voice', label: 'Voice', selectable: false },
    { id: 'tts', label: 'TTS', selectable: false },
  ];
  const [modelsByTask, setModelsByTask] = useState<Partial<Record<ModelTaskTab, LiveModelOption[]>>>({});
  const [activeModelTaskTab, setActiveModelTaskTab] = useState<ModelTaskTab>('coding');
  const [taskModelPrefs, setTaskModelPrefs] = useState<Partial<Record<SelectableModelTask, string>>>(() => {
    try {
      const saved = localStorage.getItem('nexus_model_prefs_by_task');
      // Pass2 B26-M10: validate shape — a stored array/string/number
      // used to flow into state by bare cast.
      return saved ? parseModelPrefs(JSON.parse(saved) as unknown, ['coding', 'planning', 'chat', 'vision']) : {};
    } catch {
      return {};
    }
  });
  const taskModelPrefsRef = useRef(taskModelPrefs);
  taskModelPrefsRef.current = taskModelPrefs;
  const refreshLiveModelsSeqRef = useRef(0);
  const modelPrefSaveInFlightRef = useRef(0);
  // Pass3 C26-L1: generation bumped at save QUEUE time.
  const modelPrefGenRef = useRef(0);
  const [modelPrefSaveError, setModelPrefSaveError] = useState<string | null>(null);
  // Audit5 selector honesty: loading + stale state for the live model
  // list. A failed refresh used to silently keep the old (or built-in
  // fallback) list looking live.
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsStale, setModelsStale] = useState(false);

  const refreshLiveModels = useCallback(async () => {
    const seq = ++refreshLiveModelsSeqRef.current;
    const genAtStart = modelPrefGenRef.current;
    setModelsLoading(true);
    try {
      const res = await fetch('/api/models/chain');
      const data: unknown = await parseJsonSafe(res);
      if (seq !== refreshLiveModelsSeqRef.current) return;
      if (!res.ok || !isRecord(data)) { setModelsStale(true); return; }
      // R2-P2-S25-L18: narrow payload shapes; server preferences REPLACE
      // local ones so server-deleted prefs disappear too.
      if (isRecord(data.byTask)) {
        const byTask: Partial<Record<ModelTaskTab, LiveModelOption[]>> = {};
        for (const [task, list] of Object.entries(data.byTask)) {
          if (!Array.isArray(list)) continue;
          byTask[task as ModelTaskTab] = list.filter((m): m is LiveModelOption =>
            isRecord(m) && typeof m.id === 'string' && typeof m.label === 'string');
        }
        setModelsByTask(byTask);
        setModelsStale(false);
      } else {
        setModelsStale(true);
      }
      // Pass2 B26-M10: never overwrite prefs with a snapshot older
      // than a pending save (it reverted the just-made choice).
      if (isRecord(data.preferences) && modelPrefSaveInFlightRef.current === 0
        && modelPrefGenRef.current === genAtStart) {
        const serverPrefs = parseModelPrefs(data.preferences, ['coding', 'planning', 'chat', 'vision']);
        // Pass3 C26-L5: server stores bare ids; keep the local
        // provider:id composite when it names the same model.
        setTaskModelPrefs((prev) => {
          const merged: Partial<Record<SelectableModelTask, string>> = { ...serverPrefs };
          for (const task of ['coding', 'planning', 'chat', 'vision'] as SelectableModelTask[]) {
            const local = prev[task];
            if (local && serverPrefs[task] && local.endsWith(`:${serverPrefs[task]}`)) merged[task] = local;
          }
          try { localStorage.setItem('nexus_model_prefs_by_task', JSON.stringify(merged)); } catch { /* ignore */ }
          return merged;
        });
      }
    } catch {
      // Fallback to MODEL_OPTIONS / last known list — but say it is stale.
      if (seq === refreshLiveModelsSeqRef.current) setModelsStale(true);
    } finally {
      if (seq === refreshLiveModelsSeqRef.current) setModelsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshLiveModels();
  }, [refreshLiveModels]);

  useEffect(() => {
    if (showModelDropdown) void refreshLiveModels();
  }, [showModelDropdown, refreshLiveModels]);

  const effectiveModel = selectedModel ?? selectedModelLabel;
  const effectiveModelRef = useRef(effectiveModel);
  effectiveModelRef.current = effectiveModel;
  const handleSelectModel = (modelId: string) => {
    setSelectedModelLabel(modelId);
    setSelectedModel?.(modelId);
    setShowModelDropdown(false);
  };
  const modelPrefChainRef = useRef<Promise<void>>(Promise.resolve());
  const handleSelectModelForTask = (task: ModelTaskTab, modelId: string, provider?: string): Promise<void> => {
    modelPrefGenRef.current += 1; // Pass3 C26-L1: at queue time
    const run = modelPrefChainRef.current.then(() => doSelectModelForTask(task, modelId, provider));
    modelPrefChainRef.current = run.catch(() => {});
    return run;
  };
  const doSelectModelForTask = async (task: ModelTaskTab, modelId: string, provider?: string) => {
    if (task === 'voice' || task === 'tts') return;
    setModelPrefSaveError(null);
    // M4 (slice 26): keep the previous prefs so a failed save can roll
    // the optimistic choice back instead of showing a model the server
    // never stored (the next refresh then reverted it silently).
    const prevTaskModel: string | undefined = taskModelPrefs[task];
    // Audit5: the coding choice also moves selectedModel (App state +
    // persisted settings) — capture it so a failed save rolls THAT
    // back too, not only the per-task pref.
    const prevSelectedModel = effectiveModelRef.current;
    const nextPrefs: Partial<Record<SelectableModelTask, string>> = { ...taskModelPrefs };
    if (modelId === 'Default') {
      delete nextPrefs[task];
    } else {
      // Pass3 C26-L5: composite identity locally; bare id to server.
      nextPrefs[task] = provider ? modelPrefValue(provider, modelId) : modelId;
    }
    setTaskModelPrefs(nextPrefs);
    try {
      localStorage.setItem('nexus_model_prefs_by_task', JSON.stringify(nextPrefs));
    } catch { /* ignore storage errors */ }
    if (task === 'coding') {
      handleSelectModel(modelId);
    } else {
      setShowModelDropdown(false);
    }
    const rollbackTask = (): void => {
      if (task === 'coding' && effectiveModelRef.current === modelId) {
        setSelectedModelLabel(prevSelectedModel);
        setSelectedModel?.(prevSelectedModel);
      }
      setTaskModelPrefs((prev) => {
        const next = { ...prev };
        if (prevTaskModel === undefined) delete next[task]; else next[task] = prevTaskModel;
        try { localStorage.setItem('nexus_model_prefs_by_task', JSON.stringify(next)); } catch { /* ignore */ }
        return next;
      });
    };
    modelPrefSaveInFlightRef.current += 1;
    try {
      const res = await fetch('/api/models/preferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task, model: modelId === 'Default' ? '' : modelId }),
        signal: AbortSignal.timeout(15_000),
      });
      const rawPayload: unknown = await parseJsonSafe(res);
      const payload = isRecord(rawPayload)
        ? rawPayload as { preferences?: Partial<Record<SelectableModelTask, string>>; error?: string }
        : null;
      // R2-P2-S25-L18: 2xx non-JSON stored nothing — roll back.
      if (!res.ok || payload === null) {
        // M4 (slice 26): only a 400 used to set an error — a 401/403/500
        // (or a wake-up HTML page, payload === null) failed silently
        // while the UI already showed the new model, which the next
        // refresh then reverted with no explanation. Roll the optimistic
        // preference back and say why.
        rollbackTask();
        setModelPrefSaveError(
          payload?.error || `Could not save the model for ${task} (HTTP ${String(res.status)}) — the choice may revert on reload.`,
        );
        return;
      }
      if (payload?.preferences && typeof payload.preferences === 'object') {
        const validated = parseModelPrefs(payload.preferences, ['coding', 'planning', 'chat', 'vision']);
        // Keep composite for the just-saved task (server echoes bare).
        if (provider && modelId !== 'Default' && validated[task] === modelId) {
          validated[task] = modelPrefValue(provider, modelId);
        }
        setTaskModelPrefs(validated);
        try {
          localStorage.setItem('nexus_model_prefs_by_task', JSON.stringify(validated));
        } catch { /* ignore storage errors */ }
      }
    } catch {
      // M4: a network failure also leaves the server preference unsaved,
      // so roll the optimistic choice back and warn instead of keeping
      // a local-only preference that reverts on the next refresh.
      rollbackTask();
      setModelPrefSaveError('Could not reach the server to save the model preference — the choice may revert on reload.');
    } finally {
      modelPrefSaveInFlightRef.current = Math.max(0, modelPrefSaveInFlightRef.current - 1);
    }
  };
  /** Strong-model pin (one tap): pin Hydrogen for every selectable
   * task at once, or clear all four pins back to Auto. One batch
   * POST ({preferences}) — the server validates + persists it once
   * (S22-M6), so routing never sees a half-applied pin. Serialised
   * on the same chain as per-task saves; optimistic locally with
   * rollback on failure, mirroring doSelectModelForTask. The coding
   * choice also moves selectedModel (header label), like the
   * per-task coding pick. */
  const [strongPinSaving, setStrongPinSaving] = useState(false);
  const handleStrongPin = (pin: boolean): void => {
    modelPrefGenRef.current += 1; // queue time, like per-task saves
    const run = modelPrefChainRef.current.then(async () => {
      setModelPrefSaveError(null);
      setStrongPinSaving(true);
      const prevPrefs = taskModelPrefsRef.current;
      const prevSelectedModel = effectiveModelRef.current;
      const nextPrefs: Partial<Record<SelectableModelTask, string>> = pin
        ? {
            coding: modelPrefValue('gemini', STRONG_PIN_MODEL),
            planning: modelPrefValue('gemini', STRONG_PIN_MODEL),
            chat: modelPrefValue('gemini', STRONG_PIN_MODEL),
            vision: modelPrefValue('gemini', STRONG_PIN_MODEL),
          }
        : {};
      const applyLocal = (prefs: Partial<Record<SelectableModelTask, string>>): void => {
        setTaskModelPrefs(prefs);
        try {
          localStorage.setItem('nexus_model_prefs_by_task', JSON.stringify(prefs));
        } catch { /* ignore storage errors */ }
      };
      applyLocal(nextPrefs);
      // Not handleSelectModel: that closes the dropdown, and the
      // pin row must stay visible so the tap's result is seen.
      setSelectedModelLabel(pin ? STRONG_PIN_MODEL : 'Default');
      setSelectedModel?.(pin ? STRONG_PIN_MODEL : 'Default');
      modelPrefSaveInFlightRef.current += 1;
      try {
        const res = await fetch('/api/models/preferences', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preferences: strongPinPreferences(pin) }),
          signal: AbortSignal.timeout(15_000),
        });
        const rawPayload: unknown = await parseJsonSafe(res);
        const payload = isRecord(rawPayload)
          ? rawPayload as { preferences?: Partial<Record<SelectableModelTask, string>>; error?: string }
          : null;
        if (!res.ok || payload === null) {
          applyLocal(prevPrefs);
          setSelectedModelLabel(prevSelectedModel);
          setSelectedModel?.(prevSelectedModel);
          setModelPrefSaveError(
            payload?.error || `Could not save the strong-model pin (HTTP ${String(res.status)}) — the choice may revert on reload.`,
          );
          return;
        }
        if (payload.preferences && typeof payload.preferences === 'object') {
          // Server echoes bare ids; keep the local composite form.
          const validated = parseModelPrefs(payload.preferences, ['coding', 'planning', 'chat', 'vision']);
          const merged: Partial<Record<SelectableModelTask, string>> = { ...validated };
          for (const task of ['coding', 'planning', 'chat', 'vision'] as SelectableModelTask[]) {
            if (validated[task] === STRONG_PIN_MODEL) {
              merged[task] = modelPrefValue('gemini', STRONG_PIN_MODEL);
            }
          }
          applyLocal(merged);
        }
      } catch {
        applyLocal(prevPrefs);
        setSelectedModelLabel(prevSelectedModel);
        setSelectedModel?.(prevSelectedModel);
        setModelPrefSaveError('Could not reach the server to save the strong-model pin — the choice may revert on reload.');
      } finally {
        modelPrefSaveInFlightRef.current = Math.max(0, modelPrefSaveInFlightRef.current - 1);
        setStrongPinSaving(false);
      }
    });
    modelPrefChainRef.current = run.catch(() => {});
  };
  /** Coder engine options — a coder ENGINE, not a model: 'Chat' runs
   * the parallel coders on the coding chain; 'Antigravity' runs each
   * part on Google's remote Antigravity agent (Gemini 4 Hydrogen,
   * token-budget guarded). Never added to MODEL_OPTIONS. */
  const CODER_ENGINE_OPTIONS = [
    { id: 'chat' as const, label: 'Chat', desc: 'Parallel coders on the coding chain' },
    { id: 'antigravity' as const, label: 'Antigravity', desc: 'Remote agent · Gemini 4 Hydrogen · budget-guarded' },
  ];
  const handleSelectCoderEngine = (engine: 'chat' | 'antigravity') => {
    setCoderEngine?.(engine);
    setShowCoderEngineDropdown(false);
  };
  const MODEL_OPTIONS = [
    { id: 'Default', label: 'Default (Key Model)', short: 'Default', desc: 'Uses each API key’s chosen model' },
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', short: '3.5 Lite', desc: 'Free tier · ultra-fast & light' },
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', short: '3.8 Flash', desc: 'Fast coding & UI builds' },
    { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', short: '3.6 Flash', desc: 'Free tier · fast coding' },
    { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', short: '3.1 Lite', desc: 'Free tier · ≈500 RPD/project' },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', short: 'Hydrogen', desc: 'Flagship deep reasoning' },
  ];
  // Pass2 B26-L6: dedupe by provider+id — the same model id from two
  // free-lane providers is two distinct options.
  const allLiveModelOptions: Array<{ id: string; label: string; short: string; desc: string }> = [
    ...MODEL_OPTIONS,
    ...(['coding', 'planning', 'chat', 'vision'] as SelectableModelTask[])
      .flatMap((t) => modelsByTask[t] ?? [])
      .filter((live, idx, arr) =>
        arr.findIndex((x) => x.id === live.id && x.provider === live.provider) === idx
        && !MODEL_OPTIONS.some((m) => m.id === live.id),
      ),
  ];
  const PERSONA_OPTIONS = [
    { id: '', label: 'Default Senior Engineer' },
    { id: 'Senior React & TypeScript Specialist', label: 'React & TypeScript' },
    { id: 'Node.js & Express API Architect', label: 'Node.js & Express' },
    { id: 'Python & Automation Engineer', label: 'Python & Automation' },
    { id: 'Debugging & QA Specialist', label: 'Debugging & Error Analysis' },
  ];
  const hasActiveSystemConfig = Boolean(developerPersona || customSystemInstruction.trim() || outputFormat !== 'auto');
  const executionTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Session switch / new chat: clear the previous session's selected file & content immediately
  useEffect(() => {
    manuallyPickedArtifactRef.current = false;
    setSelectedArtifact(sessionIndexPath);
    setArtifactContent(null);
    setArtifactLoaded(false);
    setIsEditingArtifact(false);
    setArtifactSaveStatus('idle');
    setArtifactSaveError(null);
  }, [currentSessionId, sessionIndexPath]);

  // Auto-select the best entry file when entering Artifacts or when a session builds files
  useEffect(() => {
    if (activeCoderTab !== 'artifacts') return;
    if (manuallyPickedArtifactRef.current) return;
    // R2-P3-S25-L2: never auto-switch files under a dirty editor —
    // the switch effect exits edit mode and the typed edits would be
    // silently discarded (manual picks already confirm; this is the
    // programmatic path). Auto-select resumes once edits are saved
    // or cancelled.
    if (isArtifactDirty) return;
    if (currentSessionId && projectFiles?.exists) {
      // Pass2 B26-H7: entry/filePaths are server data — normalise and
      // confine to this session before selecting (no traversal).
      const safeRel = (rel: string): string => {
        const clean = rel.replace(/^\/+/, '');
        if (!clean || clean.includes('\\') || clean.split('/').some((seg) => seg === '..' || seg === '.')) return '';
        return clean;
      };
      const entryRel = projectFiles.entry ? safeRel(projectFiles.entry) : '';
      const firstPath = projectFiles.filePaths[0] ?? '';
      const firstSafe = firstPath.startsWith(`projects/${projectDirStem(currentSessionId)}/`)
        && safeRel(firstPath.slice(`projects/${projectDirStem(currentSessionId)}/`.length))
        ? firstPath
        : sessionIndexPath;
      const target = entryRel
        ? `projects/${projectDirStem(currentSessionId)}/${entryRel}`
        : firstSafe;
      if (target && target !== selectedArtifact) {
        setSelectedArtifact(target);
      }
    } else if (currentSessionId && currentSessionHtml && selectedArtifact !== sessionIndexPath) {
      setSelectedArtifact(sessionIndexPath);
    }
  }, [activeCoderTab, currentSessionId, projectFiles, currentSessionHtml, sessionIndexPath, selectedArtifact, isEditingArtifact, editedArtifactContent, artifactContent]);

  // Whether a checkpoint exists for this session (C-MED-9 restore button).
  useEffect(() => {
    if (!currentSessionId) {
      setHasCheckpoint(false);
      return;
    }
    let cancelled = false;
    getCheckpoint(currentSessionId)
      .then((cp) => { if (!cancelled) setHasCheckpoint(Boolean(cp)); })
      .catch(() => { if (!cancelled) setHasCheckpoint(false); });
    return () => { cancelled = true; };
  }, [currentSessionId]);

  useEffect(() => {
    if (activeCoderTab !== 'artifacts') return;
    // Pass2 B26-H7: no session / no selection = nothing to load
    // (never the shared projects/index.html).
    if (!currentSessionId || !selectedArtifact) {
      setArtifactContent(null);
      setArtifactLoaded(false);
      return;
    }
    // Pass2 B26-H3: restore a persisted dirty draft for this file.
    const draftKey = artifactDraftKey(currentSessionId, selectedArtifact);
    if (!isEditingArtifact && restoredDraftKeyRef.current !== draftKey) {
      const draft = loadArtifactDraft(currentSessionId, selectedArtifact);
      // Pass3 C26-L4: draft restore respects the Edit size cap.
      if (draft && (draft.content.length > 1_000_000
        || draft.content.split('\n').length > 6000)) {
        restoredDraftKeyRef.current = draftKey;
        setCheckpointToast('⚠ আগের এডিটটি অনেক বড় — এডিটরে খোলা যায়নি, ফাইল ডাউনলোড করে দেখুন।');
      } else if (draft) {
        restoredDraftKeyRef.current = draftKey;
        artifactBaseRef.current = draft.base;
        setEditedArtifactContent(draft.content);
        editedArtifactContentRef.current = draft.content;
        setArtifactContent(draft.base);
        setArtifactLoaded(true);
        setIsEditingArtifact(true);
        setCheckpointToast('আগের সংরক্ষণ না-করা পরিবর্তন ফিরিয়ে আনা হয়েছে — সংরক্ষণ বা বাতিল করুন।');
      }
    }
    const isSessionHtmlFile = selectedArtifact === sessionIndexPath;
    // Pass2 B26-H4: one external-content path for all three sources.
    // Clean editor follows the external change (base+buffer move);
    // dirty editor keeps its buffer and flags a conflict.
    const applyExternal = (content: string, loaded: boolean): void => {
      if (isEditingArtifact) {
        const dirty = editedArtifactContentRef.current !== artifactBaseRef.current;
        if (!dirty) {
          artifactBaseRef.current = content;
          setEditedArtifactContent(content);
          editedArtifactContentRef.current = content;
          setArtifactConflict(false);
        } else if (content !== artifactBaseRef.current && content !== editedArtifactContentRef.current) {
          setArtifactConflict(true);
        } else {
          // Pass3 C26-M1: external returned to base/buffer — stale
          // conflict clears.
          setArtifactConflict(false);
        }
      }
      setArtifactContent(content);
      setArtifactLoaded(loaded);
    };
    // Pass3 C26-M1: prop applied immediately, but disk is still read
    // below — a newer disk copy must raise conflict / be followed,
    // not be clobbered by a stale prop on Save.
    const propBackedHtml = isSessionHtmlFile && currentSessionHtml ? currentSessionHtml : null;
    if (propBackedHtml) {
      setArtifactBinary(false);
      setArtifactLoadError(null);
      applyExternal(propBackedHtml, true);
    }

    // Check in-memory files cache (from activePf)
    const memFiles = activePf?.files;
    let foundMemContent: string | null = null;
    if (memFiles && currentSessionId) {
      const prefix = `projects/${projectDirStem(currentSessionId)}/`;
      const rel = selectedArtifact.startsWith(prefix) ? selectedArtifact.slice(prefix.length) : selectedArtifact;
      const cleanRel = rel.replace(/^\/+/, '');
      const candidates = [`/${cleanRel}`, cleanRel];
      for (const c of candidates) {
        if (typeof memFiles[c] === 'string') {
          foundMemContent = memFiles[c];
          // Pass2 B26-M15: cache identical to the last disk-confirmed
          // content stays editable (no Edit flicker on every poll);
          // otherwise display-only until the disk read confirms.
          const confirmed = lastConfirmedArtifactRef.current;
          applyExternal(foundMemContent,
            Boolean(confirmed && confirmed.path === selectedArtifact && confirmed.content === foundMemContent));
          break;
        }
      }
    }

    if (
      selectedArtifact === sessionIndexPath &&
      !activePf?.exists &&
      !currentSessionHtml &&
      modifiedFiles.length === 0
    ) {
      setArtifactContent(
        '<!-- এই চ্যাটে এখনো কোনো ফাইল তৈরি হয়নি।\n     চ্যাটে ওয়েবসাইট বা অ্যাপ বানাতে বলুন — তারপর এখানে শুধু এই সেশনের কোড দেখা যাবে। -->'
      );
      setArtifactLoaded(false);
      return;
    }

    if (foundMemContent === null && !propBackedHtml) {
      setArtifactContent('Loading file...');
      setArtifactLoaded(false);
    }

    // CLI-H2: guard the fetch with the selection at fetch start AND an
    // AbortController — a slow read for file A must never seed the
    // editor/viewer after the user has picked file B (Save would then
    // overwrite B with A's content). The controller aborts the
    // in-flight request on selection change; the guard covers a
    // response that already landed.
    // Artifacts-explorer scope (2026-12-05): the artifact panel reads
    // through the explorer-scoped file-read, so only projects/ files
    // are readable from it — the site's own source is unreachable even
    // if a stale selectedArtifact pointed at it. Every real artifact
    // path is projects/<session>/... (see sessionIndexPath / auto-select).
    const requestedArtifact = selectedArtifact;
    const requestedSessionId = currentSessionId;
    const controller = new AbortController();
    const readTimeout = setTimeout(() => { controller.abort(); }, 20_000);
    fetch('/api/tools/file-read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath: selectedArtifact, explorer: true }),
      signal: controller.signal,
    })
      .then(async (res) => ({ res, data: await parseJsonSafe(res) }))
      .then(({ res, data }) => {
        if (requestedArtifact !== selectedArtifactRef.current || requestedSessionId !== currentSessionIdRef.current) return;
        const body = isRecord(data) ? data : {};
        const content = res.ok ? asString(body.content) : undefined;
        if (res.ok && body.binary === true) {
          // A26-H4: binary placeholder, never editable text.
          setArtifactBinary(true);
          setArtifactContent('// বাইনারি ফাইল — টেক্সট হিসেবে দেখা/এডিট করা যাবে না। ডাউনলোড করে দেখুন।');
          setArtifactLoaded(false);
        } else if (content !== undefined) {
          setArtifactBinary(false);
          setArtifactLoadError(null);
          lastConfirmedArtifactRef.current = { path: requestedArtifact, content };
          applyExternal(content, true);
        } else if (propBackedHtml) {
          // Disk unreadable: keep the prop copy editable; the
          // save-time re-read (C26-M1) is the conflict gate.
          setArtifactLoaded(true);
        } else if (foundMemContent !== null) {
          setArtifactLoadError('ডিস্ক থেকে ফাইল পড়া যায়নি — ক্যাশের কপি দেখানো হচ্ছে। সেভ করলে ওভাররাইট নিশ্চিত করতে হবে।');
          setArtifactLoaded(true);
        } else {
          setArtifactContent(`// ${requestedArtifact}\n// ${asString(body.error) ?? 'File ready in workspace'}`);
          setArtifactLoaded(false);
        }
      })
      .catch((err: unknown) => {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (requestedArtifact !== selectedArtifactRef.current || requestedSessionId !== currentSessionIdRef.current) return;
        if (propBackedHtml) {
          setArtifactLoaded(true);
        } else if (foundMemContent !== null) {
          setArtifactLoadError('ডিস্ক থেকে ফাইল পড়া যায়নি — ক্যাশের কপি দেখানো হচ্ছে। সেভ করলে ওভাররাইট নিশ্চিত করতে হবে।');
          setArtifactLoaded(true);
        } else {
          setArtifactContent(`// Failed to read ${requestedArtifact}`);
          setArtifactLoaded(false);
        }
      });
    return () => { clearTimeout(readTimeout); controller.abort(); };
  }, [activeCoderTab, selectedArtifact, currentSessionId, currentSessionHtml, sessionIndexPath, activePf?.exists, activePf?.files, modifiedFiles.length, artifactReloadTick, isEditingArtifact]);

  useEffect(() => { editedArtifactContentRef.current = editedArtifactContent; }, [editedArtifactContent]);
  // A26-H3: warn before unload with unsaved edits.
  useEffect(() => {
    if (!isArtifactDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => { window.removeEventListener('beforeunload', onBeforeUnload); };
  }, [isArtifactDirty]);

  // Pass2 B26-H3 + Pass3 C26-M3/L4: persist the dirty buffer
  // (debounced — per-keystroke serialisation janked typing), warn
  // when it cannot persist, sweep expired/over-cap drafts.
  const draftWarnedKeyRef = useRef('');
  useEffect(() => {
    if (!currentSessionId || !selectedArtifact) return;
    if (!isArtifactDirty) {
      if (isEditingArtifact) clearArtifactDraft(currentSessionId, selectedArtifact);
      return;
    }
    const warnKey = artifactDraftKey(currentSessionId, selectedArtifact);
    const timer = setTimeout(() => {
      try {
        const payload = JSON.stringify({ content: editedArtifactContent, base: artifactBaseRef.current, savedAt: Date.now() });
        if (payload.length > 1_500_000) {
          if (draftWarnedKeyRef.current !== warnKey) {
            draftWarnedKeyRef.current = warnKey;
            setCheckpointToast('⚠ এডিটটি অনেক বড় — অটো-সেভ (খসড়া) রাখা যাচ্ছে না, নিজে সেভ করুন।');
          }
          return;
        }
        sweepArtifactDrafts();
        localStorage.setItem(warnKey, payload);
      } catch {
        if (draftWarnedKeyRef.current !== warnKey) {
          draftWarnedKeyRef.current = warnKey;
          setCheckpointToast('⚠ খসড়া অটো-সেভ করা যাচ্ছে না (স্টোরেজ পূর্ণ?) — নিজে সেভ করুন।');
        }
      }
    }, 500);
    return () => { clearTimeout(timer); };
  }, [isArtifactDirty, isEditingArtifact, editedArtifactContent, currentSessionId, selectedArtifact]);

  // Step 12 (P1): switching files exits edit mode and clears the save
  // status. Pass2 B26-H3: not on mount (that would kill a restored
  // draft), and a switch re-arms draft restore for the new file.
  const prevSelectedArtifactRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevSelectedArtifactRef.current === null) {
      prevSelectedArtifactRef.current = selectedArtifact;
      return;
    }
    if (prevSelectedArtifactRef.current === selectedArtifact) return;
    prevSelectedArtifactRef.current = selectedArtifact;
    restoredDraftKeyRef.current = '';
    setIsEditingArtifact(false);
    setArtifactSaveStatus('idle');
    setArtifactSaveError(null);
    setArtifactLoadError(null);
  }, [selectedArtifact]);

  // The content shown in the read-only view.
  const displayedArtifactContent = artifactContent !== null
    ? artifactContent
    : (currentSessionId && selectedArtifact === sessionIndexPath
        ? (currentSessionHtml || "<!-- Open preview to see generated HTML -->")
        : `// ${selectedArtifact}\n// Active in workspace`);

  const handleStartEditingArtifact = () => {
    // Pass2 B26-H7: no session = read-only.
    if (!currentSessionId) return;
    // C-MED-5: never seed the editor from a loading / error placeholder —
    // only a real read (or the in-memory session HTML) is editable.
    if (!artifactLoaded || artifactBinary || artifactContent === 'Loading file...') return;
    artifactBaseRef.current = displayedArtifactContent;
    // Pass2 B26-M15: cache-seeded after a failed disk read — saving
    // must confirm the overwrite.
    setArtifactConflict(Boolean(artifactLoadError));
    setEditedArtifactContent(displayedArtifactContent);
    setArtifactSaveStatus('idle');
    setArtifactSaveError(null);
    setIsEditingArtifact(true);
  };

  const handleSaveArtifact = async () => {
    if (artifactSaveStatus === 'saving' || fileOpLockRef.current) return;
    if (isBusyRef.current) { // Pass3 C26-M2
      setArtifactSaveStatus('error');
      setArtifactSaveError('কাজ চলছে — শেষ হলে সেভ করুন।');
      return;
    }
    // Pass2 B26-H7: no session = read-only (shared projects/index.html
    // must never be editable).
    if (!currentSessionId) {
      setArtifactSaveStatus('error');
      setArtifactSaveError('আগে একটি চ্যাট শুরু করুন — সেশন ছাড়া ফাইল সেভ করা যাবে না।');
      return;
    }
    // C-MED-5: block Save until a real read succeeds — saving the
    // placeholder text would overwrite the real file with an error note.
    if (!artifactLoaded) {
      setArtifactSaveStatus('error');
      setArtifactSaveError('File has not loaded yet — wait for the real content before saving.');
      return;
    }
    if (artifactBinary) return;
    // A26-H3: refuse to overwrite a file that changed on disk since
    // editing began, unless the user explicitly confirms.
    const conflictConfirmed = artifactConflict;
    if (artifactConflict && !window.confirm('ফাইলটি ডিস্কে বদলে গেছে (এজেন্ট/অন্য সেভ)। আপনার সংস্করণ দিয়ে ওভাররাইট করবেন?')) return;
    if (!acquireFileOp()) return;
    const saveArtifactPath = selectedArtifact;
    const saveSessionId = currentSessionId;
    const saveContent = editedArtifactContent;
    const saveBase = artifactBaseRef.current;
    restoreAttemptedSessionRef.current = saveSessionId;
    setArtifactSaveStatus('saving');
    setArtifactSaveError(null);
    try {
      // Pass3 C26-M1: save-time re-read — an external write landing
      // after the last observed prop must not be silently clobbered.
      if (!conflictConfirmed) {
        const readRes = await fetch('/api/tools/file-read', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filePath: saveArtifactPath, explorer: true }),
          signal: AbortSignal.timeout(20_000),
        });
        const readData: unknown = await parseJsonSafe(readRes);
        const readBody = isRecord(readData) ? readData : {};
        const diskContent = readRes.ok ? asString(readBody.content) : undefined;
        if (diskContent !== undefined
          && diskContent !== saveBase && diskContent !== saveContent) {
          setArtifactConflict(true);
          setArtifactSaveStatus('error');
          setArtifactSaveError('ফাইলটি ডিস্কে বদলে গেছে — আবার সেভ চাপলে ওভাররাইট নিশ্চিত করতে বলা হবে।');
          return;
        }
        if (diskContent === undefined && readRes.status !== 404 && saveBase) {
          setArtifactSaveStatus('error');
          setArtifactSaveError('সেভের আগে ডিস্ক যাচাই করা যায়নি — আবার চেষ্টা করুন।');
          return;
        }
      }
      // Existing endpoint only (server.ts: /api/tools/file-write) — no new
      // server code, no model call. Writes the whole edited file.
      // C-HIGH-1: pass currentSessionId so the server deploys the save
      // into this session's projects/<sessionId>/ copy (and preview), not
      // just the shared projects/index.html.
      // Artifacts-explorer scope (2026-12-05): explorer: true confines
      // the save to projects/ — a session file edit can never touch the
      // site's own source.
      const res = await fetch('/api/tools/file-write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath: saveArtifactPath, content: saveContent, sessionId: saveSessionId || undefined, explorer: true }),
        signal: AbortSignal.timeout(30_000),
      });
      const data: unknown = await parseJsonSafe(res);
      const body = isRecord(data) ? data : {};
      if (!res.ok || asBoolean(body.success) !== true) {
        throw new Error(asString(body.error) || `Save failed (HTTP ${String(res.status)})`);
      }
      // R2-P2-S25-L19: completion for a left session/file applies nowhere.
      if (selectedArtifactRef.current !== saveArtifactPath || currentSessionIdRef.current !== saveSessionId) {
        // Pass2 B26-H6: but the saving flag must not stick.
        setArtifactSaveStatus('idle');
        return;
      }
      // A26-H2: typed during the save? Keep editing with the newer
      // buffer instead of discarding it.
      const typedDuringSave = editedArtifactContentRef.current !== saveContent;
      artifactBaseRef.current = saveContent;
      clearArtifactDraft(saveSessionId, saveArtifactPath);
      setArtifactConflict(false);
      setArtifactContent(saveContent);
      // Sync the parent's in-memory copy (e.g. currentSessionHtml backing
      // the preview srcDoc) so the edited file actually shows in preview.
      onArtifactSaved?.(saveArtifactPath, saveContent);
      // A26-M2: only merge into THIS session's snapshot when the
      // saved path is inside it ("সব ফাইল" foreign edits must not
      // pollute the current session).
      if (saveSessionId && saveArtifactPath.startsWith(`projects/${projectDirStem(saveSessionId)}/`)) {
        const prefix = `projects/${projectDirStem(saveSessionId)}/`;
        const rel = saveArtifactPath.slice(prefix.length);
        const key = `/${rel.replace(/^\/+/, '')}`;
        // L6 (slice 26): compute the next payload outside the updater
        // and call the parent callback there — updaters must be pure
        // (React may invoke them twice in StrictMode dev, firing the
        // callback twice for one save).
        const base = projectFiles ?? activePf;
        if (base) {
          const nextFiles = { ...base.files, [key]: saveContent };
          const nextPf: ProjectFilesPayload = { ...base, files: nextFiles };
          applyProjectFiles(nextPf, true);
        }
      }
      if (saveSessionId) void loadProjectFiles(saveSessionId);
      // Remount the preview iframe so it re-renders the saved file.
      setPreviewKey((k) => k + 1);
      setArtifactSaveStatus('saved');
      if (!typedDuringSave) setIsEditingArtifact(false);
    } catch (err: unknown) {
      // A26-H2: same session/file guard as the success path.
      if (selectedArtifactRef.current !== saveArtifactPath || currentSessionIdRef.current !== saveSessionId) {
        setArtifactSaveStatus('idle');
        return;
      }
      setArtifactSaveStatus('error');
      setArtifactSaveError(err instanceof Error && err.message ? err.message : 'Save failed');
    } finally {
      releaseFileOp();
    }
  };

  // Live timer for "Gemini 3.8 Flash • Running for Xm Ys" matching screenshot
  useEffect(() => {
    if (isLoading) {
      const startTime = Date.now();
      setExecutionDuration(0);
      executionTimerRef.current = setInterval(() => {
        setExecutionDuration(Math.floor((Date.now() - startTime) / 1000));
      }, 1000);
    } else {
      if (executionTimerRef.current) {
        clearInterval(executionTimerRef.current);
        executionTimerRef.current = null;
      }
      if (executionDuration > 0) {
        setLastRunDuration(executionDuration);
      }
    }
    return () => {
      if (executionTimerRef.current) clearInterval(executionTimerRef.current);
    };
    // NOTE: executionDuration is read in the else branch on purpose and
    // left out of the deps — adding it would restart the interval every
    // second (each tick re-renders), resetting startTime forever.
  }, [isLoading]);

  const formatDuration = (sec: number) => {
    if (sec < 60) return `${String(sec)}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m)}m ${String(s)}s`;
  };

  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  // Pass2 B26-M11: stop dictation on unmount / session switch — it
  // used to append into the next chat and keep the mic hot.
  useEffect(() => {
    return () => {
      try { recognitionRef.current?.stop(); } catch { /* already stopped */ }
      recognitionRef.current = null;
    };
  }, [currentSessionId]);
  const handleVoiceInput = () => {
    // R2-P2-S25-L21: one instance, tap again to stop, errors spoken.
    if (recognitionRef.current) {
      recognitionRef.current.stop();
      recognitionRef.current = null;
      setIsListening(false);
      return;
    }
    const SpeechRecognition = getSpeechRecognition();
    if (!SpeechRecognition) {
      setCheckpointToast('⚠ ভয়েস টাইপিংয়ের জন্য Chrome ব্রাউজার ব্যবহার করুন।');

      return;
    }
    try {
      const recognition = new SpeechRecognition();
      recognitionRef.current = recognition;
      recognition.lang = 'bn-BD';
      recognition.interimResults = false;
      setIsListening(true);
      // Pass2 B26-M11: consume only NEW final results — cumulative
      // result events used to append the transcript repeatedly.
      let consumedFinals = 0;
      const dictationSessionId = currentSessionIdRef.current;
      recognition.onresult = (event) => {
        // Pass3 C26-L9: queued results must not append into the
        // next chat; a reset results list re-arms consumption.
        if (recognitionRef.current !== recognition) return;
        if (currentSessionIdRef.current !== dictationSessionId) return;
        if (event.results.length < consumedFinals) consumedFinals = event.resultIndex ?? 0;
        const parts: string[] = [];
        const start = Math.max(event.resultIndex ?? 0, consumedFinals);
        for (let i = start; i < event.results.length; i++) {
          const result = event.results[i];
          if (result?.isFinal === false) continue;
          consumedFinals = i + 1;
          const t = result[0]?.transcript;
          if (t) parts.push(t.trim());
        }
        const transcript = parts.join(' ').trim();
        if (transcript) setInput((prev) => (prev ? `${prev} ${transcript}` : transcript));
      };
      recognition.onerror = (event) => {
        recognitionRef.current = null;
        setIsListening(false);
        if (event?.error !== 'aborted') {
          setCheckpointToast('⚠ ভয়েস শোনা যায়নি — মাইক্রোফোন অনুমতি যাচাই করে আবার চেষ্টা করুন।');

        }
      };
      recognition.onend = () => { recognitionRef.current = null; setIsListening(false); };
      recognition.start();
    } catch {
      recognitionRef.current = null;
      setIsListening(false);
      setCheckpointToast('⚠ ভয়েস টাইপিং শুরু করা যায়নি।');

    }
  };

  // C-HIGH-3: Redo / Retry resends the LAST USER message's text — the same
  // lookup handleRebuildAnyway uses in App.tsx. No-op when there is no
  // user message yet. Never send the model's own reply as a prompt.
  const handleRedoRetry = () => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === 'user') {
        const text = m.parts.map((p) => p.text || '').join(' ').trim()
          || m.text || '';
        if (text) handleSend(text);
        return;
      }
    }
  };

  // C-MED-9: real checkpoint — persist {messages, currentSessionHtml,
  // modifiedFiles, actionSteps} to IndexedDB under this session id, so the
  // state can actually be restored (Restore button, same action row, last
  // message only). Without a session there is nothing to key it under.
  // R4 M4: also snapshot the sub-pages' contents (files) from the
  // served session dir, so restore can write back every page instead
  // of only index.html. Best-effort per file — a file that cannot be
  // read is simply absent from the snapshot and the restore reports
  // it as skipped.
  const fetchCheckpointFiles = async (sessionId: string, filesAtClick: string[]): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    const TEXT_EXT = /\.(html|js|css|json|xml|txt|md|svg)$/i;
    // Pass2 B26-M2: parallel, bounded, size-capped — a hung fetch
    // used to leave checkpointBusyRef set forever.
    const names = checkpointSubPages(filesAtClick).filter((n) => TEXT_EXT.test(n)).slice(0, 40);
    await Promise.all(names.map(async (name) => {
      try {
        const url = `/projects/${projectDirStem(sessionId)}/${name.split('/').map(encodeURIComponent).join('/')}?t=${String(Date.now())}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) return;
        const text = await res.text();
        if (text.length <= 2_000_000) out[name] = text;
      } catch {
        // Best-effort — that file just isn't in the snapshot.
      }
    }));
    return out;
  };
  const checkpointBusyRef = useRef(false);
  const handleCheckpoint = async () => {
    if (checkpointBusyRef.current || fileOpLockRef.current) return;
    // Pass3 C26-M2/M7: no checkpoint mid-turn (mixed snapshot).
    if (isBusyRef.current) { setCheckpointToast('⚠ কাজ চলছে — শেষ হলে চেকপয়েন্ট নিন।'); return; }
    if (!currentSessionId) {
      setCheckpointToast("⚠ No session yet — send a message first, then save a checkpoint");

      return;
    }
    if (!acquireFileOp()) return;
    const forSession = currentSessionId;
    checkpointBusyRef.current = true;
    const savedAt = Date.now();
    // Pass2 B26-M2: snapshot the click-time state consistently.
    const messagesAtClick = messages;
    const htmlAtClick = currentSessionHtml;
    const filesAtClick = modifiedFiles;
    const stepsAtClick = actionSteps;
    try {
      const files = await fetchCheckpointFiles(forSession, filesAtClick);
      await saveCheckpoint({
        id: forSession,
        savedAt,
        messages: messagesAtClick,
        currentSessionHtml: htmlAtClick,
        modifiedFiles: filesAtClick,
        actionSteps: stepsAtClick,
        files,
      });
      // Phase 6 (H2): also append to the per-session history (newest
      // first, capped at 10 in db.ts). Best-effort — the latest-wins
      // checkpoint above already saved, so a failed history write
      // never blocks the toast.
      try {
        await saveCheckpointHistoryEntry({
          key: checkpointHistoryKey(forSession, savedAt),
          sessionId: forSession,
          savedAt,
          label: checkpointLabelFor(messagesAtClick),
          messages: messagesAtClick,
          currentSessionHtml: htmlAtClick,
          modifiedFiles: filesAtClick,
          actionSteps: stepsAtClick,
          files,
        });
        if (currentSessionIdRef.current === forSession) void loadCheckpointHistory(forSession);
      } catch {
        // History write failed (storage unavailable) — the checkpoint
        // itself is saved; the history list just stays as it was.
      }
      if (currentSessionIdRef.current !== forSession) return;
      setHasCheckpoint(true);
      setCheckpointToast("✓ Checkpoint saved at this step");
    } catch {
      if (currentSessionIdRef.current === forSession) {
        setCheckpointToast("⚠ Checkpoint could not be saved (storage unavailable)");
      }
    } finally {
      checkpointBusyRef.current = false;
      releaseFileOp();
    }

  };

  // A20 H32: the restore toast must come from the disk-write result —
  // a failed /api/tools/file-write (or a null-HTML restore) must not
  // toast success while the share/QR link still serves the old build.
  // R4 M4: a partial restore (index written, sub-pages skipped) must
  // not toast full success either — it says only the index came back.
  const historyRestoreToast = (res: CheckpointRestoreResult | undefined): string => {
    if (res && res.written && res.skippedFiles && res.skippedFiles.length > 0 && res.extraFiles && res.extraFiles.length > 0) return '⚠ শুধু index.html ফেরানো হয়েছে — অন্য পাতাগুলো আগের অবস্থায় আছে; চেকপয়েন্টের পরে যোগ করা ফাইল ডিস্কে রয়ে গেছে';
    if (res && res.written && res.skippedFiles && res.skippedFiles.length > 0) return '⚠ শুধু index.html ফেরানো হয়েছে — অন্য পাতাগুলো আগের অবস্থায় আছে';
    // R5 L5: files added after the checkpoint stay on disk (and stay
    // tracked) — the toast must say so instead of claiming a clean
    // restore to exactly the checkpoint.
    if (res && res.written && res.extraFiles && res.extraFiles.length > 0) return '⚠ চেকপয়েন্ট ফেরানো হয়েছে — চেকপয়েন্টের পরে যোগ করা ফাইল ডিস্কে রয়ে গেছে';
    if (res && res.written) return '✓ চেকপয়েন্ট ফেরানো হয়েছে';
    if (res && res.reason === 'no-html') return '⚠ চেকপয়েন্টে HTML নেই — ডিস্কে লেখা হয়নি';
    if (res && res.reason === 'no-session') return '⚠ চেকপয়েন্টে সেশন নেই — ডিস্কে লেখা হয়নি';
    return '⚠ ডিস্কে লেখা যায়নি — শেয়ার লিংক পুরনো সংস্করণ দেখাবে';
  };

  // Phase 6 (H2): restore / delete one history entry. Restore reuses
  // the exact same onRestoreCheckpoint path as the single checkpoint.
  const handleRestoreHistoryEntry = async (entry: CheckpointHistoryEntry) => {
    if (!currentSessionId || !onRestoreCheckpoint || checkpointBusyRef.current || fileOpLockRef.current) return;
    if (isBusyRef.current) { setCheckpointToast('⚠ কাজ চলছে — শেষ হলে ফেরান।'); return; }
    if (!window.confirm(`এই চেকপয়েন্ট ফিরিয়ে আনবেন? বর্তমান মেসেজ ও ফাইল বদলে যাবে।${isArtifactDirty ? ' সংরক্ষণ না করা এডিট হারিয়ে যাবে।' : ''}`)) return;
    if (!acquireFileOp()) return;
    const forSession = currentSessionId;
    checkpointBusyRef.current = true;
    try {
      const res = await onRestoreCheckpoint({ ...entry, id: entry.sessionId });
      if (currentSessionIdRef.current !== forSession) return;
      clearEditorAfterRestore(forSession); // Pass3 C26-H4
      setCheckpointToast(historyRestoreToast(res));

    } catch {
      if (currentSessionIdRef.current === forSession) {
        setCheckpointToast('⚠ চেকপয়েন্ট ফেরানো যায়নি');

      }
    } finally {
      checkpointBusyRef.current = false;
      releaseFileOp();
    }
  };

  const handleDeleteHistoryEntry = async (entry: CheckpointHistoryEntry) => {
    // R2-P1-S25-L11: a history entry is the only copy of that checkpoint
    // snapshot — one tap on a small X used to delete it permanently with
    // no confirm and no undo. Confirm first, as Dashboard.removeKey
    // does for keys.
    if (!window.confirm('Delete this checkpoint from history? This cannot be undone.')) return;
    const forSession = currentSessionIdRef.current;
    try {
      await deleteCheckpointHistoryEntry(entry.key);
      if (currentSessionIdRef.current !== forSession) return;
      setCheckpointHistory((prev) => prev.filter((e) => e.key !== entry.key));
    } catch {
      if (currentSessionIdRef.current !== forSession) return;
      setCheckpointToast('⚠ চেকপয়েন্ট মুছে ফেলা যায়নি — আবার চেষ্টা করুন');

    }
  };

  const handleRestoreCheckpoint = async () => {
    if (!currentSessionId || !onRestoreCheckpoint || checkpointBusyRef.current || fileOpLockRef.current) return;
    if (isBusyRef.current) { setCheckpointToast('⚠ কাজ চলছে — শেষ হলে ফেরান।'); return; }
    if (!window.confirm(`চেকপয়েন্ট ফিরিয়ে আনবেন? বর্তমান মেসেজ ও ফাইল বদলে যাবে।${isArtifactDirty ? ' সংরক্ষণ না করা এডিট হারিয়ে যাবে।' : ''}`)) return;
    if (!acquireFileOp()) return;
    const forSession = currentSessionId;
    checkpointBusyRef.current = true;
    try {
      const cp = await getCheckpoint(forSession);
      if (!cp) {
        setCheckpointToast("⚠ No checkpoint saved for this session yet");

        return;
      }
      const res = await onRestoreCheckpoint(cp);
      if (currentSessionIdRef.current !== forSession) return;
      clearEditorAfterRestore(forSession); // Pass3 C26-H4
      // R4 M4: a partial restore toasts honestly in English here, as
      // the full-success branch does (the history path uses
      // historyRestoreToast, same rule, in Bengali). R5 L5: same
      // honesty for files added after the checkpoint.
      setCheckpointToast(res && res.written ? (res.skippedFiles && res.skippedFiles.length > 0 && res.extraFiles && res.extraFiles.length > 0 ? '⚠ Only index.html was restored — other pages are unchanged, and files added after the checkpoint are still on disk' : res.skippedFiles && res.skippedFiles.length > 0 ? '⚠ Only index.html was restored — other pages are unchanged' : res.extraFiles && res.extraFiles.length > 0 ? '⚠ Checkpoint restored — files added after the checkpoint are still on disk' : '✓ Checkpoint restored') : historyRestoreToast(res));

    } catch {
      if (currentSessionIdRef.current === forSession) {
        setCheckpointToast("⚠ Checkpoint could not be restored (storage unavailable)");

      }
    } finally {
      checkpointBusyRef.current = false;
      releaseFileOp();
    }
  };

  const handleDownloadZip = () => {
    // M5: /api/project/download no longer zips the repo — with no
    // session it 404s. Download the current session's project only
    // when it has files on disk (the per-project route 404s as a bare
    // JSON page otherwise); a session with no files on disk gets the
    // honest toast instead of a navigation to that 404.
    // Pass3 C26-M8: gate on DISK-confirmed files only — cloud-only
    // payloads navigated away to a bare 404 JSON page.
    if (currentSessionId && projectFiles?.exists) {
      window.location.href = `/api/projects/${encodeURIComponent(currentSessionId)}/download`;
      return;
    }
    if (currentSessionId && activePf?.exists) {
      setCheckpointToast('⚠ ফাইলগুলো এখনো সার্ভারের ডিস্কে নেই — প্রিভিউ রিলোড করে আবার চেষ্টা করুন, বা আবার বানাতে বলুন।');
      void loadProjectFiles(currentSessionId);
      return;
    }
    setCheckpointToast('⚠ ডাউনলোড করার মতো প্রজেক্ট এখনো নেই — আগে একটি প্রজেক্ট বানান।');

  };

  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const chatNearBottomRef = useRef(true);
  // Pass3 C26-L3: own send always scrolls into view.
  const sendFromComposer = (text?: string | React.MouseEvent, options?: { viaEnter?: boolean }): void => {
    chatNearBottomRef.current = true;
    handleSend(text, options);
    requestAnimationFrame(() => {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    });
  };
  useEffect(() => {
    // Pass2 B26-M5: only auto-scroll when already near the bottom —
    // streamed tokens must not yank a reader of history down.
    if (activeCoderTab === 'chat' && chatNearBottomRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: isLoading ? 'auto' : 'smooth' });
    }
  }, [messages, activeCoderTab, isLoading]);

  // Pass3 C26-L6: cache is session-keyed and cleared on switch —
  // chat text must not be retained across sessions/sign-out.
  useEffect(() => { messageRenderCache.clear(); }, [currentSessionId]);
  const renderMessageContent = (text: string) => {
    if (!text) return null;
    const cacheKey = `${currentSessionId ?? ''}\u0000${text}`;
    const cached = messageRenderCache.get(cacheKey);
    if (cached) return cached;
    let displayText = text;
    // Pass3 C26-L6: tool-call blocks render collapsed, not deleted.
    const toolBlocks: string[] = [];
    displayText = displayText
      .replace(/<(?:tool_call|function_call)>([\s\S]*?)<\/(?:tool_call|function_call)>/gi,
        (_m, inner: string) => {
          toolBlocks.push(inner.trim());
          return `\n\u0001TOOL${String(toolBlocks.length - 1)}\u0001\n`;
        })
      .replace(/(?:^|\n)\s*`{1,3}\s*(?=\n|$)/g, '\n');

    // R2-P2-S25-L21: large code is NEVER deleted or claimed saved —
    // it renders as a collapsible block below (recoverable in chat).
    // A bare HTML document becomes a fenced block so it collapses too.
    displayText = displayText.replace(
      /<!DOCTYPE\s+html[\s\S]{300,}?<\/html>/gi,
      (doc: string) => `\`\`\`html\n${doc}\n\`\`\``,
    ).trim();

    const renderInlineTokens = (line: string, keyPrefix: string) => {
      const tokens = line.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g);
      return tokens.map((token, idx) => {
        if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
          return (
            <code
              key={`${keyPrefix}-c-${String(idx)}`}
              className="inline-block px-1.5 py-0.5 mx-0.5 rounded bg-[#28292c] text-emerald-300 font-mono text-xs border border-slate-700/60 shadow-sm"
            >
              {token.slice(1, -1)}
            </code>
          );
        }
        if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
          return (
            <strong key={`${keyPrefix}-b-${String(idx)}`} className="font-semibold text-white">
              {token.slice(2, -2)}
            </strong>
          );
        }
        return <React.Fragment key={`${keyPrefix}-t-${String(idx)}`}>{token}</React.Fragment>;
      });
    };

    const renderTextSegment = (segment: string, segIdx: number) => {
      const lines = segment.split('\n');
      return (
        <div key={`seg-${String(segIdx)}`} className="space-y-1.5">
          {lines.map((line, lIdx) => {
            const trimmed = line.trim();
            const toolMatch = trimmed.match(/^\u0001TOOL(\d+)\u0001$/);
            if (toolMatch) {
              const inner = toolBlocks[Number(toolMatch[1])] ?? '';
              return (
                <details key={`tool-${String(segIdx)}-${String(lIdx)}`} className="rounded-lg bg-[#18191e] border border-slate-700/60 px-3 py-2">
                  <summary className="text-xs text-sky-300 cursor-pointer">টুল কল — দেখতে চাপুন</summary>
                  <pre className="mt-2 overflow-x-auto text-xs font-mono text-slate-300 whitespace-pre-wrap break-words">{inner}</pre>
                </details>
              );
            }
            if (!trimmed) {
              return <div key={`sp-${String(segIdx)}-${String(lIdx)}`} className="h-1" />;
            }
            const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
            if (headingMatch) {
              const level = headingMatch[1].length;
              return (
                <div
                  key={`hd-${String(segIdx)}-${String(lIdx)}`}
                  className={cn(
                    "font-semibold text-white pt-1",
                    level === 1 ? "text-base" : level === 2 ? "text-[15px]" : "text-sm text-sky-200"
                  )}
                >
                  {renderInlineTokens(headingMatch[2], `h-${String(segIdx)}-${String(lIdx)}`)}
                </div>
              );
            }
            const bulletMatch = trimmed.match(/^(?:[-*]|\d+\.)\s+(.+)$/);
            if (bulletMatch) {
              return (
                <div key={`bl-${String(segIdx)}-${String(lIdx)}`} className="flex items-start gap-2 pl-1">
                  <span className="text-sky-400 mt-1.5 w-1.5 h-1.5 rounded-full bg-sky-400 flex-shrink-0" />
                  <div className="flex-1">{renderInlineTokens(bulletMatch[1], `b-${String(segIdx)}-${String(lIdx)}`)}</div>
                </div>
              );
            }
            return (
              <p key={`p-${String(segIdx)}-${String(lIdx)}`} className="leading-relaxed">
                {renderInlineTokens(line, `p-${String(segIdx)}-${String(lIdx)}`)}
              </p>
            );
          })}
        </div>
      );
    };

    // Split cleanly by triple-backtick code fences BEFORE any inline backtick parsing
    const fenceRegex = /```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g;
    const blocks: Array<{ type: 'text' | 'code'; lang?: string; content: string }> = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = fenceRegex.exec(displayText)) !== null) {
      if (match.index > lastIndex) {
        blocks.push({ type: 'text', content: displayText.slice(lastIndex, match.index) });
      }
      blocks.push({ type: 'code', lang: match[1] || 'text', content: match[2].trimEnd() });
      lastIndex = fenceRegex.lastIndex;
    }
    if (lastIndex < displayText.length) {
      blocks.push({ type: 'text', content: displayText.slice(lastIndex) });
    }

    const rendered = (
      <div className="space-y-2.5 text-sm leading-relaxed text-slate-100">
        {blocks.map((block, idx) => {
          if (block.type !== 'code') return renderTextSegment(block.content, idx);
          const lineCount = block.content.split('\n').length;
          const large = lineCount > 28 || block.content.length > 900;
          const codeEl = (
            <pre className="p-3 overflow-x-auto text-xs font-mono text-emerald-300 leading-relaxed max-h-[60vh] overflow-y-auto">
              <code>{block.content}</code>
            </pre>
          );
          return (
            <div key={`code-${String(idx)}`} className="rounded-xl bg-[#18191e] border border-slate-700/70 overflow-hidden my-2">
              <div className="px-3 py-1.5 bg-[#202229] border-b border-slate-700/60 text-[11px] font-mono text-slate-400 uppercase tracking-wider">
                {block.lang || 'code'}
              </div>
              {large ? (
                <details>
                  <summary className="px-3 py-2 text-xs text-sky-300 cursor-pointer">
                    বড় কোড ব্লক ({lineCount} লাইন) — দেখতে চাপুন
                  </summary>
                  {codeEl}
                </details>
              ) : codeEl}
            </div>
          );
        })}
      </div>
    );
    if (text.length <= 20_000) {
      if (messageRenderCache.size >= 100) {
        const oldest = messageRenderCache.keys().next().value;
        if (oldest !== undefined) messageRenderCache.delete(oldest);
      }
      messageRenderCache.set(cacheKey, rendered);
    }
    return rendered;
  };

  return (
    <div className="flex flex-col h-dvh pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] bg-[#131314] text-slate-100 font-sans overflow-hidden">
      {/* Toast Notification — R2 N4: capped to the viewport +
          centred text so the longest message (~66 chars ≈ 456px
          uncapped) wraps inside 360px instead of clipping ~48px
          off each side; the icon never squashes and the span wraps. */}
      <AnimatePresence>
        {checkpointToast && (
          <motion.div 
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="fixed top-16 left-1/2 -translate-x-1/2 max-w-[calc(100vw-32px)] text-center bg-[#1c1d22] border border-emerald-500/40 text-emerald-300 px-4 py-2 rounded-full text-xs font-semibold shadow-2xl z-50 flex items-center gap-2"
          >
            <Check className="w-4 h-4 text-emerald-400 flex-shrink-0" />
            <span className="min-w-0">{checkpointToast}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Top Header matching Google AI Studio screenshot */}
      <header className="h-14 border-b border-slate-800/80 flex items-center justify-between px-3 sm:px-4 bg-[#131314] sticky top-0 z-30 flex-shrink-0 gap-2">
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={onOpenDrawer}
            className="p-1.5 -ml-1 max-sm:min-h-10 max-sm:min-w-10 max-sm:p-2 text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer shrink-0 flex items-center justify-center"
            title="Menu"
            aria-label="Menu"
          >
            <Menu className="w-5 h-5" />
          </button>
          <div className="flex items-center gap-1.5 sm:gap-2 truncate">
            <Sparkles className="w-4 h-4 text-sky-400 fill-sky-400 flex-shrink-0" />
            <span className="hidden sm:inline font-semibold text-slate-100 text-sm tracking-tight truncate">Nexus AI</span>
          </div>
        </div>

        {/* Right side: connect/install buttons scroll in the middle at
            360px; the mode badge + New Chat (+) stay pinned right and
            never scroll off-screen (they used to sit inside this same
            scrolling row, with no affordance). */}
        <div className="flex items-center gap-1.5 sm:gap-2 min-w-0 flex-1 justify-end">
          {/* Backdrop to close the More menu on outside tap (phones only),
              same pattern as the mode menu. */}
          {moreMenuOpen && (
            <button
              className="fixed inset-0 z-40 cursor-default sm:hidden"
              aria-label="Close more menu"
              onClick={() => { setMoreMenuOpen(false); }}
            />
          )}
          {/* Icon row: horizontal scroll row at sm+ (with snap so it never
              rests half-clipped); on phones it hides and reopens as the
              More dropdown panel. Same element, never duplicated — the
              buttons own modals/listeners. */}
          <div
            className={`header-more-menu flex items-center gap-1.5 sm:gap-2 min-w-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden snap-x snap-proximity [&>*]:shrink-0 [&>*]:snap-start ${
              moreMenuOpen
                ? 'max-sm:absolute max-sm:right-3 max-sm:top-full max-sm:mt-2 max-sm:z-50 max-sm:w-60 max-sm:flex-col max-sm:items-stretch max-sm:overflow-visible max-sm:rounded-2xl max-sm:border max-sm:border-slate-700 max-sm:bg-[#1e2024] max-sm:p-2 max-sm:shadow-2xl'
                : 'max-sm:hidden'
            }`}
            onClick={() => { setMoreMenuOpen(false); }}
          >
          {/* Mobile & Desktop PWA Install App Button */}
          <PWAInstallButton />
          <GitHubConnectButton />
          <DeployButton sessionId={currentSessionId} />
          <FirebaseConnectButton />
          <AddFirebaseButton sessionId={currentSessionId} />

          {/* Key Pool Status Badge */}
          {onOpenSecrets && (
            <button
              onClick={onOpenSecrets}
              className="flex items-center gap-1.5 px-2 sm:px-2.5 py-1 rounded-full text-[11px] font-medium bg-[#1e2024] hover:bg-[#282a30] text-slate-200 border border-slate-700/60 transition-colors cursor-pointer"
              title="Manage API Keys & Secrets"
              aria-label="Manage API Keys & Secrets"
            >
              <Key className="w-3.5 h-3.5 text-amber-400" />
              <span className="hidden sm:inline">
                {activeKeysCount > 0 
                  ? `${String(activeKeysCount)}টি সচল কী` 
                  : 'কী যোগ করুন'}
              </span>
              {activeKeysCount > 0 && (
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              )}
            </button>
          )}

          {/* Diagnostics / Logs Button */}
          {onOpenLogs && (
            <button
              onClick={onOpenLogs}
              className="flex items-center gap-1.5 px-2 sm:px-2.5 py-1 rounded-full text-[11px] font-medium bg-[#1e2024] hover:bg-rose-950/40 text-rose-300 border border-rose-500/30 transition-colors cursor-pointer"
              title="সিস্টেম সমস্যা ও এরর লগ"
              aria-label="সিস্টেম সমস্যা ও এরর লগ"
            >
              <ScrollText className="w-3.5 h-3.5 text-rose-400" />
              <span className="hidden md:inline">লগ</span>
            </button>
          )}

          </div>

          {/* Pinned right slot — mode badge + New Chat (+) never scroll. */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {/* More (overflow) button — phones only. Opens the icon row as a
              dropdown panel below sm, so no button clips at 360px. */}
          <button
            ref={moreTriggerRef}
            onClick={() => { setMoreMenuOpen((v) => !v); }}
            className="sm:hidden min-h-10 min-w-10 flex items-center justify-center text-slate-400 hover:text-white hover:bg-slate-800/80 rounded-lg transition-colors cursor-pointer shrink-0"
            title="More actions"
            aria-label="More actions"
            aria-expanded={moreMenuOpen}
            aria-haspopup="menu"
          >
            <MoreHorizontal className="w-5 h-5" />
          </button>
          {/* Mode Badge — opens the 4-mode menu (General / Coder / Image / Search) */}
          <div className="relative">
            <button
              ref={modeTriggerRef}
              onClick={() => { setModeMenuOpen((v) => !v); }}
              className="flex items-center gap-1.5 px-2.5 sm:px-3 min-h-10 rounded-full text-[11px] font-semibold bg-indigo-500/10 text-indigo-300 border border-indigo-500/25 hover:bg-indigo-500/20 transition-colors cursor-pointer"
              title="Switch Mode"
              aria-label="Switch Mode"
              aria-expanded={modeMenuOpen}
              aria-haspopup="menu"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              <span className="hidden sm:inline">{activeMode === 'general' ? 'General Assistant' : activeMode === 'coding' ? 'Nexus Coder' : activeMode}</span>
              <span className="sm:hidden">{activeMode === 'general' ? 'General' : activeMode === 'coding' ? 'Coder' : activeMode}</span>
              <ChevronDown className="w-3 h-3" />
            </button>
            {modeMenuOpen && (
              <>
                <button
                  className="fixed inset-0 z-40 cursor-default"
                  aria-label="Close mode menu"
                  onClick={() => { setModeMenuOpen(false); }}
                />
                <div role="menu" className="absolute right-0 top-full mt-2 w-64 z-50 bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl p-2">
                  <div className="px-3 pt-1 pb-2 text-[10px] font-bold tracking-widest text-slate-500">SELECT AGENT MODE</div>
                  {([
                    { id: 'general', icon: Sparkles, label: 'General Assistant', desc: 'Chat & guidance' },
                    { id: 'coding', icon: FileCode, label: 'PWA & Web Builder', desc: 'PWAs, Stores, Dashboards & Games' },
                    { id: 'image', icon: Eye, label: 'Image Artist', desc: 'Generate visuals' },
                    { id: 'search', icon: Globe, label: 'Web Explorer', desc: 'Live search' },
                  ] as ModeMenuEntry[]).map((m) => (
                    <button
                      key={m.id}
                      role="menuitem"
                      onClick={() => { setActiveMode(m.id); setModeMenuOpen(false); }}
                      className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left transition-colors ${activeMode === m.id ? 'bg-indigo-600 text-white' : 'hover:bg-slate-800 text-slate-200'}`}
                    >
                      <span className={`w-8 h-8 rounded-lg flex items-center justify-center ${activeMode === m.id ? 'bg-white/20' : 'bg-slate-800'}`}>
                        <m.icon className="w-4 h-4" />
                      </span>
                      <span>
                        <span className="block text-sm font-semibold leading-tight">{m.label}</span>
                        <span className="block text-[11px] opacity-70 leading-tight">{m.desc}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>

          {/* Plus (New Chat) Button matching screenshot top right */}
          <button
            onClick={handleNewChat}
            className="min-h-10 min-w-10 flex items-center justify-center text-slate-400 hover:text-white hover:bg-slate-800/80 rounded-lg transition-colors cursor-pointer shrink-0"
            title="New Chat (+)"
            aria-label="New Chat (+)"
          >
            <Plus className="w-5 h-5" />
          </button>

          {/* Dashboard (Keys / Usage / Jobs) — the per-agent usage and
              task history live here. Pinned right so it never scrolls
              off-screen at 360px. */}
          {onOpenDashboard && (
            <button
              onClick={onOpenDashboard}
              className="min-h-10 min-w-10 flex items-center justify-center text-slate-400 hover:text-white hover:bg-slate-800/80 rounded-lg transition-colors cursor-pointer shrink-0"
              title="Dashboard — Keys, Usage, Chain, Projects, Jobs"
              aria-label="Dashboard — Keys, Usage, Chain, Projects, Jobs"
            >
              <LayoutDashboard className="w-5 h-5" />
            </button>
          )}
          </div>
        </div>
      </header>

      {/* Free tier (S4): keyless-visitor note under the header. */}
      {topBanner}

      {/* Multi-agent team panel (Planner → Coder → Reviewer → Tester).
          Rendered here — in the same mounted tree as the Multi-Agent
          button — so the button visibly opens it. Shows all 4 agents
          grey/idle when no run is active. */}
      {(showTeamPanel || teamStatuses.length > 0) && (
        <div className="px-4 pt-2 pb-1 border-b border-slate-800/60 bg-[#131314] flex-shrink-0">
          <div className="max-w-2xl xl:max-w-4xl mx-auto w-full flex items-center gap-2">
            <span className="text-[10px] font-bold uppercase tracking-widest text-slate-500 flex-shrink-0">Team</span>
            <TeamStatus statuses={teamStatuses} />
          </div>
        </div>
      )}

      {/* Main Body Area (Chat / Preview / Artifacts) */}
      <main className="flex-1 overflow-hidden flex flex-col relative">
        {/* --- TAB 1: CHAT VIEW --- */}
        {activeCoderTab === 'chat' && (
          <div className="flex-1 flex flex-col h-full overflow-hidden">
            {/* Conversation Messages — R1 S05 L1: select-text so chat
                text can be long-pressed and copied on phones (the root
                used to be select-none). */}
            <div
              ref={chatScrollRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                chatNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
              }}
              className={cn(
              "flex-1 overflow-y-auto px-4 py-5 space-y-6 scrollbar-thin scrollbar-thumb-slate-800 select-text",
              // Call panel pinned at top (user order 2026-12-03): while a
              // live call is active the fixed bar covers ~150px below the
              // header — pad the scroll area so no message hides under it.
              liveCallActive && "pt-40",
            )}>
              {/* Empty State / Starter Templates */}
              {messages.length === 0 && (
                <div className="h-full flex flex-col items-center justify-center max-w-2xl xl:max-w-4xl mx-auto py-6 text-center">
                  <div className="w-14 h-14 bg-gradient-to-tr from-sky-500/20 to-indigo-500/20 border border-sky-500/30 rounded-2xl flex items-center justify-center mb-4 text-sky-400 shadow-xl">
                    <Sparkles className="w-7 h-7" />
                  </div>
                  <h2 className="text-xl sm:text-2xl font-bold mb-2 text-white">
                    Google AI Studio Coder Engine
                  </h2>
                  <p className="text-slate-400 text-xs sm:text-sm mb-6 max-w-md leading-relaxed">
                    সব কাজ হবে সরাসরি এই সিস্টেমে। যেকোনো PWA, ই-কমার্স, ড্যাশবোর্ড বা গেম তৈরি করতে নিচের প্রম্পট সিলেক্ট করুন অথবা নিচে লিখুন।
                  </p>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 w-full text-left">
                    {STARTER_PROMPTS.map((item, idx) => (
                      <button
                        key={idx}
                        onClick={() => { sendFromComposer(item.prompt); }}
                        className="p-3.5 rounded-2xl bg-[#1e2024]/70 hover:bg-[#25272c] border border-slate-800 hover:border-slate-700 transition-all flex items-start gap-3 text-left group"
                      >
                        <div className={cn("w-8 h-8 rounded-xl flex items-center justify-center bg-gradient-to-br border flex-shrink-0 mt-0.5", item.color)}>
                          <item.icon className="w-4 h-4" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between mb-0.5">
                            <span className="text-xs font-bold text-slate-200 group-hover:text-sky-300 transition-colors truncate">
                              {item.title}
                            </span>
                            <span className="text-[9px] px-1.5 py-0.2 rounded bg-slate-800 text-slate-400 font-mono">
                              {item.badge}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-400 line-clamp-2 leading-relaxed">
                            {item.prompt}
                          </p>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Message List */}
              {messages.map((m, i) => {
                const isUser = m.role === 'user';
                const isLastMessage = i === messages.length - 1;
                const isLatestStreamingModel = isLoading && i === messages.length - 1 && !isUser;
                const msgSteps: ActionStep[] = isLatestStreamingModel
                  ? actionSteps
                  : (m.actionSteps ?? []);
                const msgFiles: string[] = isLatestStreamingModel
                  ? modifiedFiles
                  : (m.modifiedFiles ?? []);
                const hasHtmlUpdate = msgFiles.some((f) => /\.(html|tsx|jsx|ts|js|css)$/i.test(f));

                return (
                  <div key={i} className="max-w-2xl xl:max-w-4xl mx-auto w-full space-y-2">
                    {!isUser ? (
                      /* Model Message matching Google AI Studio screenshot */
                      <div className="space-y-2">
                        {(isLatestStreamingModel || msgSteps.length > 0 || msgFiles.length > 0) && (
                          <ActionHistoryAccordion
                            steps={msgSteps}
                            modifiedFiles={msgFiles}
                            isLoading={isLatestStreamingModel}
                            modelName={m.keyInfo?.model || (isLatestStreamingModel ? (currentActiveKeyInfo?.model || (effectiveModel === 'Default' ? 'Auto chain (free / key)' : effectiveModel)) : 'Model not recorded')}
                            durationText={isLatestStreamingModel || m.runDuration ? formatDuration(isLatestStreamingModel ? executionDuration : (m.runDuration ?? 0)) : ''}
                            defaultExpanded={isLatestStreamingModel}
                            activityLogs={isLatestStreamingModel ? activityLogs : undefined}
                          />
                        )}

                        {/* Model response body — failed requests (isError)
                            render as a visibly distinct red bubble, same as
                            App's non-coding view: without this, an error
                            reply looked identical to a normal reply in this
                            (default) view, so a failed turn was
                            indistinguishable — and uncountable — in live QA. */}
                        <div className={m.isError
                          ? "text-rose-200 bg-rose-500/10 border border-rose-500/30 rounded-xl px-3 py-2 text-sm leading-relaxed"
                          : "text-slate-100 text-sm leading-relaxed pt-1"}>
                          {renderMessageContent(m.parts.map((part) => part.text).join('\n') || m.text || '')}
                          {m.imageUrl && (
                            <img src={m.imageUrl} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none'; }} className="rounded-xl w-full max-w-sm border border-slate-800 mt-2" alt="ছবি" />
                          )}
                        </div>

                        {/* Quick Live Preview jump pill when HTML files were modified */}
                        {hasHtmlUpdate && !isLatestStreamingModel && (
                          <div className="pt-1">
                            <button
                              onClick={() => {
                                setActiveCoderTab('preview');
                              }}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-indigo-300 text-xs font-semibold transition-colors cursor-pointer"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              <span>Live Preview-এ দেখুন</span>
                            </button>
                          </div>
                        )}

                        {/* Action buttons matching screenshot: ⚑ Checkpoint | Copy | Redo */}
                        <div className="pt-2 flex items-center justify-between text-xs text-slate-400 border-t border-slate-800/40">
                          <div className="flex items-center gap-3">
                            {isLastMessage && (
                            <button
                              disabled={isBusy || fileOpBusy}
                              onClick={() => void handleCheckpoint()}
                              // R4 N1: py-1 (24px target) — was unpadded 16px
                              // while row siblings Copy/Redo are 24px.
                              className="inline-flex items-center gap-1.5 min-h-10 px-1 hover:text-white transition-colors cursor-pointer disabled:opacity-50"
                              title="Save Checkpoint"
                              aria-label="Save Checkpoint"
                            >
                              <Flag className="w-3.5 h-3.5 text-slate-400" />
                              <span>Checkpoint</span>
                            </button>
                            )}
                            {/* C-MED-9: restore the saved checkpoint — only
                                on the last message, and only when one exists
                                for this session. */}
                            {isLastMessage && hasCheckpoint && onRestoreCheckpoint && (
                              <button
                                disabled={isBusy || fileOpBusy}
                                onClick={() => void handleRestoreCheckpoint()}
                                // R4 N1: py-1 (24px target) — was unpadded 16px.
                                className="inline-flex items-center gap-1.5 min-h-10 px-1 hover:text-white transition-colors cursor-pointer disabled:opacity-50"
                                title="Restore the saved checkpoint (chat, HTML, files, steps)"
                                aria-label="Restore the saved checkpoint (chat, HTML, files, steps)"
                              >
                                <RotateCcw className="w-3.5 h-3.5 text-slate-400" />
                                <span>Restore</span>
                              </button>
                            )}
                          </div>

                          <div className="flex items-center gap-3">
                            <button
                              onClick={() => {
                                // R2-P1-S25-L8: the toast used to claim
                                // "✓ Copied to clipboard" while the write
                                // was still pending — toast success only
                                // once it resolves, failure on reject
                                // (same pattern as handleCopyShareLink).
                                const text = m.parts.map((part) => part.text).join('\n') || m.text || '';
                                if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
                                  setCheckpointToast('⚠ কপি করা যায়নি — ব্রাউজারের ক্লিপবোর্ড অনুমতি দিন');
                                  setTimeout(() => { setCheckpointToast(null); }, 2000);
                                  return;
                                }
                                void navigator.clipboard.writeText(text).then(() => {
                                  setCheckpointToast('✓ Copied to clipboard');
                                  setTimeout(() => { setCheckpointToast(null); }, 2000);
                                }).catch(() => {
                                  setCheckpointToast('⚠ কপি করা যায়নি — ব্রাউজারের ক্লিপবোর্ড অনুমতি দিন');
                                  setTimeout(() => { setCheckpointToast(null); }, 2000);
                                });
                              }}
                              className="p-1 hover:text-white transition-colors cursor-pointer"
                              title="Copy"
                              aria-label="Copy"
                            >
                              <Copy className="w-4 h-4" />
                            </button>
                            {isLastMessage && (
                            <button
                              onClick={handleRedoRetry}
                              className="min-h-10 min-w-10 flex items-center justify-center hover:text-white transition-colors cursor-pointer"
                              title="Redo / Retry — resend your last message"
                              aria-label="Redo / Retry — resend your last message"
                            >
                              <RotateCcw className="w-4 h-4" />
                            </button>
                            )}
                          </div>
                        </div>
                      </div>
                    ) : (
                      /* User Message card matching screenshot: dark rounded box */
                      <div className="flex justify-end">
                        <div className="bg-[#242529] border border-slate-800/80 rounded-2xl p-4 text-slate-100 text-sm max-w-xl leading-relaxed shadow-md">
                          {m.imageUrl && (
                            <img src={m.imageUrl} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={(e) => { e.currentTarget.style.display = 'none'; }} className="rounded-xl w-full max-w-sm border border-slate-800 mb-2" alt="আপনার পাঠানো ছবি" />
                          )}
                          <span className="whitespace-pre-wrap break-words">{m.parts.map((part) => part.text).join('\n') || m.text || ''}</span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Real-time Execution Card before first text chunk arrives */}
              {isLoading && messages[messages.length - 1]?.role !== 'model' && (
                <div className="max-w-2xl xl:max-w-4xl mx-auto w-full space-y-3 pt-2">
                  <ActionHistoryAccordion
                    steps={actionSteps}
                    modifiedFiles={modifiedFiles}
                    isLoading={true}
                    modelName={currentActiveKeyInfo?.model || (effectiveModel === 'Default' ? 'Auto chain (free / key)' : effectiveModel)}
                    durationText={formatDuration(executionDuration)}
                    defaultExpanded={true}
                    activityLogs={activityLogs}
                  />
                </div>
              )}

              {/* Error box */}
              {error && (
                <div role="alert" className="max-w-2xl xl:max-w-4xl mx-auto w-full p-3.5 bg-rose-500/10 border border-rose-500/25 rounded-2xl text-rose-300 text-xs flex flex-wrap items-center justify-between gap-2.5 shadow-lg">
                  <div className="flex-1 min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed">{error}</div>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    {onDismissError && (
                      <button
                        onClick={onDismissError}
                        className="p-1.5 text-rose-300/80 hover:text-rose-200 flex-shrink-0 cursor-pointer"
                        title="Dismiss error (বন্ধ করুন)"
                        aria-label="Dismiss error (বন্ধ করুন)"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                    {onAnalyzeError && (
                      <button
                        onClick={() => { onAnalyzeError(error); }}
                        className="px-3 py-1.5 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/30 rounded-xl font-bold text-[11px] flex items-center gap-1.5 transition-all cursor-pointer shadow-sm"
                      >
                        <Bug className="w-3.5 h-3.5 text-amber-400" />
                        <span>Debug & Fix</span>
                      </button>
                    )}
                    {onOpenLogs && (
                      <button
                        onClick={onOpenLogs}
                        className="px-3 py-1.5 bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 border border-rose-500/30 rounded-xl font-bold text-[11px] flex items-center gap-1.5 transition-all cursor-pointer shadow-sm"
                      >
                        <ScrollText className="w-3.5 h-3.5 text-rose-400" />
                        <span>লগ দেখুন</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>

            {/* Inline mini-browser: the active live tab, small, inside
                the chat — watch the agent work without leaving the chat.
                Docked above the input so the input is never crowded. */}
            {activeLiveBrowserTab && miniBrowserOpen && (
              <div className="px-3 sm:px-4 pt-2 pb-1 bg-[#131314] flex-shrink-0">
                <div className="max-w-2xl xl:max-w-4xl mx-auto">
                  <LiveBrowserPanel
                    variant="mini"
                    tabs={liveBrowserTabs}
                    activeTabId={activeLiveBrowserTabId}
                    onTabsChange={(t) => onLiveBrowserTabsChange?.(t)}
                    onActiveTabChange={(id) => onActiveLiveBrowserTabChange?.(id)}
                    onTakeOver={() => onStopTurn?.()}
                    isAgentRunning={isBusy}
                    onExpand={() => { setActiveCoderTab('browser'); }}
                    onCollapse={() => { setMiniBrowserOpen(false); }}
                  />
                </div>
              </div>
            )}
            {activeLiveBrowserTab && !miniBrowserOpen && (
              <div className="px-3 sm:px-4 pt-2 pb-1 bg-[#131314] flex-shrink-0">
                <div className="max-w-2xl xl:max-w-4xl mx-auto">
                  <button
                    onClick={() => { setMiniBrowserOpen(true); }}
                    className="w-full flex items-center gap-2 px-3 py-2 rounded-xl bg-[#1e2024] hover:bg-[#25272c] border border-slate-800 text-xs text-slate-300 transition-colors cursor-pointer"
                    title="Show the live browser inside the chat"
                    aria-label="Show the live browser inside the chat"
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse flex-shrink-0" />
                    <Globe className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                    <span className="flex-1 min-w-0 truncate text-left">
                      Live browser{activeLiveBrowserTab.url ? `: ${activeLiveBrowserTab.url}` : ''}{liveBrowserTabs.length > 1 ? ` · ${String(liveBrowserTabs.length)} tabs` : ''}
                    </span>
                    <span className="text-indigo-300 font-semibold flex-shrink-0">Show</span>
                  </button>
                </div>
              </div>
            )}

            {/* Live narration: the agent's current action, one line above
                the input while a turn runs — the same line the fallback
                view shows. actionLog was passed in but never rendered
                here, so "🌐 ব্রাউজার খোলা হয়েছে" never painted even
                with a real key. */}
            {isLoading && (
              <div className="px-4 pt-2 flex-shrink-0">
                <div className="max-w-2xl xl:max-w-4xl mx-auto flex items-center gap-2 text-xs text-slate-400">
                  <span className="w-2 h-2 rounded-full bg-indigo-500 animate-pulse flex-shrink-0" />
                  <span className="truncate font-mono">{actionLog || 'Thinking & Executing Tools...'}</span>
                </div>
              </div>
            )}

            {/* Input Card Container matching screenshot */}
            <div className="px-4 py-3 bg-[#131314] flex-shrink-0">
              <div className="max-w-2xl xl:max-w-4xl mx-auto bg-[#1e2024] border border-slate-700/60 rounded-3xl p-3 shadow-2xl flex flex-col gap-2">
                {/* R2 N1: coder-engine picker lives in its own row above
                    the textarea — the input row at 360px has 304px and
                    the model + mic/phone/send chrome already fills it
                    (96px left + 120px right + 88px model); the ~110px
                    engine button sat in that row and pushed Send
                    off-screen while crushing the model label to ~44px.
                    One tap away here, same menu. The header More menu
                    was rejected as a home: its overflow-x-auto row
                    would clip the dropdown panel. */}
                <div className="flex items-center px-1.5">
                  <div className="relative">
                    <button
                      ref={engineTriggerRef}
                      aria-expanded={showCoderEngineDropdown}
                      aria-haspopup="menu"
                      onClick={() => {
                        setShowCoderEngineDropdown(!showCoderEngineDropdown);
                        setShowModelDropdown(false);
                        setShowPersonaPopover(false);
                      }}
                      className="flex items-center gap-1.5 px-3 min-h-10 rounded-full bg-[#27282d] hover:bg-[#2f3137] text-slate-200 text-xs font-medium border border-slate-700/80 transition-colors cursor-pointer"
                      title="Coder engine for parallel builds — Chat runs the coders on the coding chain; Antigravity runs each part on Google's remote agent (Gemini 4 Hydrogen, token-budget guarded)"
                      aria-label="Coder engine for parallel builds"
                    >
                      <span>Coder: {CODER_ENGINE_OPTIONS.find(o => o.id === coderEngine)?.label || 'Chat'}</span>
                      <ChevronDown className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                    </button>

                    {showCoderEngineDropdown && (
                      <>
                        <button
                          className="fixed inset-0 z-40 cursor-default"
                          aria-label="Close coder engine menu"
                          onClick={() => { setShowCoderEngineDropdown(false); }}
                        />
                        {/* R2 N1/N2: left-anchored to its button (first in
                            its row), so the 200px panel always opens
                            rightward from x≈34 at 360px and can never
                            clip the left edge the way the right-anchored
                            model panel did. */}
                        <div role="menu" className="absolute bottom-full mb-2 left-0 bg-[#1c1d22] border border-slate-700 rounded-xl p-1.5 shadow-2xl z-50 w-[200px] sm:w-[240px] max-w-[calc(100vw-32px)]">
                          {CODER_ENGINE_OPTIONS.map((o) => (
                            <button
                              key={o.id}
                              role="menuitem"
                              onClick={() => { handleSelectCoderEngine(o.id); }}
                              className="w-full text-left px-3 py-2 rounded-lg text-xs hover:bg-slate-800 text-slate-200 flex items-center justify-between gap-2 cursor-pointer"
                            >
                              <div>
                                <div className="font-medium text-white">{o.label}</div>
                                <div className="text-[10px] text-slate-400">{o.desc}</div>
                              </div>
                              {coderEngine === o.id && <Check className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />}
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                </div>

                <textarea
                  ref={chatInputRef}
                  value={input}
                  onChange={(e) => { setInput(e.target.value); }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      sendFromComposer(undefined, { viaEnter: true });
                    }
                  }}
                  placeholder="Make changes, add new features, ask for anything"
                  rows={2}
                  className="w-full bg-transparent resize-none focus:outline-none text-slate-100 placeholder:text-slate-500 text-sm px-1.5 py-1"
                />

                {/* R2 N2: `relative` — the model dropdown panel anchors
                    to this row (full card width), not to the model
                    button, so a button added to the row can never push
                    the panel off the left edge again (same pattern as
                    the Persona popover, which anchors to the row). */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 relative">
                  {/* Left: ⊕ PlusCircle + System Instructions & Persona button */}
                  <div className="flex items-center gap-1.5 relative">
                    <button 
                      onClick={onOpenTools}
                      className="min-h-10 min-w-10 flex items-center justify-center text-slate-400 hover:text-white rounded-full hover:bg-slate-800 transition-colors cursor-pointer"
                      title="Coding Tools, Sandbox & Skills"
                      aria-label="Coding Tools, Sandbox & Skills"
                    >
                      <PlusCircle className="w-5 h-5" />
                    </button>

                    {/* Persona popover: positioned against the input row
                        (the `relative` flex row above), NOT the button —
                        anchoring to the button pushed its Done button off
                        the right edge at 360px. Width is capped to the
                        viewport so it always fits. */}
                    <div>
                      <button
                        ref={personaTriggerRef}
                        onClick={() => {
                          setShowPersonaPopover(!showPersonaPopover);
                          setShowModelDropdown(false);
                        }}
                        className={cn(
                          "flex items-center gap-1.5 px-1.5 sm:px-2.5 py-1 rounded-full text-xs font-medium border transition-colors cursor-pointer",
                          hasActiveSystemConfig
                            ? "bg-indigo-500/20 border-indigo-500/40 text-indigo-300"
                            : "bg-[#27282d] hover:bg-[#2f3137] border-slate-700/80 text-slate-300"
                        )}
                        title="System Instructions, Developer Persona & Output Format"
                        aria-label="System Instructions, Developer Persona & Output Format"
                      >
                        <SlidersHorizontal className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">
                          {developerPersona ? developerPersona.split(' ')[0] : 'Persona'}
                          {outputFormat !== 'auto' ? ` · ${outputFormat.toUpperCase()}` : ''}
                        </span>
                      </button>

                      {showPersonaPopover && (
                        <>
                        <button type="button" aria-label="Close persona menu" className="fixed inset-0 z-40 cursor-default" onClick={closePersonaPopover} />
                        <div className="absolute bottom-full mb-2 left-0 bg-[#1c1d22] border border-slate-700 rounded-2xl p-3.5 shadow-2xl z-50 w-80 max-w-[calc(100vw-32px)] space-y-3">
                          <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                            <span className="text-xs font-bold text-white">System Instructions & Format</span>
                            {/* R3 N6: py-1 — text-[11px] with no padding
                                was a ~16.5px target; 16.5 + 8 = 24.5px. */}
                            <button
                              onClick={closePersonaPopover}
                              className="text-[11px] text-slate-400 hover:text-white cursor-pointer py-1 px-1.5"
                            >
                              Done
                            </button>
                          </div>

                          <div className="space-y-1.5">
                            <label className="text-[11px] text-slate-400 font-medium block">Developer Persona</label>
                            <select
                              value={developerPersona}
                              onChange={(e) => setDeveloperPersona?.(e.target.value)}
                              className="w-full bg-[#131314] border border-slate-700 rounded-xl px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                            >
                              {PERSONA_OPTIONS.map((p) => (
                                <option key={p.id || 'default'} value={p.id}>{p.label}</option>
                              ))}
                            </select>
                          </div>

                          <div className="space-y-1.5">
                            <label className="text-[11px] text-slate-400 font-medium block">Structured Code Output</label>
                            <div className="grid grid-cols-3 gap-1.5">
                              {(['auto', 'markdown', 'json'] as const).map((fmt) => (
                                <button
                                  key={fmt}
                                  type="button"
                                  onClick={() => setOutputFormat?.(fmt)}
                                  className={cn(
                                    "py-1.5 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer uppercase",
                                    outputFormat === fmt
                                      ? "bg-indigo-600/25 border-indigo-500 text-indigo-300"
                                      : "bg-[#131314] border-slate-800 text-slate-400 hover:text-slate-200"
                                  )}
                                >
                                  {fmt}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="space-y-1.5">
                            <label className="text-[11px] text-slate-400 font-medium block">Custom System Instruction</label>
                            <textarea
                              rows={3}
                              value={customSystemInstruction}
                              onChange={(e) => setCustomSystemInstruction?.(e.target.value)}
                              placeholder="e.g. Always use strict TypeScript, React functional hooks, and Tailwind v4..."
                              className="w-full bg-[#131314] border border-slate-700 rounded-xl px-2.5 py-1.5 text-xs text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-indigo-500 resize-none"
                            />
                          </div>
                        </div>
                        </>
                      )}
                    </div>

                    {setMultiAgent && (
                      <button
                        type="button"
                        onClick={() => { setMultiAgent(!multiAgent); onToggleTeamPanel?.(); }}
                        className={cn(
                          "flex items-center gap-1.5 px-1.5 sm:px-2.5 py-1 rounded-full text-xs font-medium border transition-colors cursor-pointer",
                          multiAgent
                            ? "bg-violet-500/20 border-violet-500/40 text-violet-300"
                            : "bg-[#27282d] hover:bg-[#2f3137] border-slate-700/80 text-slate-400"
                        )}
                        title="Multi-Agent Orchestration (Architect → Executor → Reviewer) — টিম প্যানেল খুলুন"
                        aria-label="Multi-Agent Orchestration (Architect → Executor → Reviewer) — টিম প্যানেল খুলুন"
                      >
                        <Bot className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">Multi-Agent</span>
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {/* Center: Multi-Model Selector dropdown — the button
                        only; its panel lives at the end of this row
                        (R2 N2), anchored to the row, not the button. */}
                    <button
                      ref={modelTriggerRef}
                      aria-expanded={showModelDropdown}
                      aria-haspopup="menu"
                      aria-label="মডেল বাছুন"
                      onClick={() => {
                        setShowModelDropdown(!showModelDropdown);
                        setShowPersonaPopover(false);
                        setShowCoderEngineDropdown(false);
                      }}
                      className="flex items-center gap-1.5 px-2 sm:px-3 min-h-10 rounded-full bg-[#27282d] hover:bg-[#2f3137] text-slate-200 text-xs font-medium border border-slate-700/80 transition-colors cursor-pointer min-w-0 max-w-[112px] sm:max-w-none"
                    >
                      {/* R1 F5 (budget re-derived R2 N1): at 360px the
                          card inner width is 304px (360 − 2×16 px-4 −
                          2×12 p-3); the left group takes 96px
                          (PlusCircle 32 + Persona 26 + Multi-Agent 26 +
                          2×6 gaps, px-1.5 below sm) and mic/phone/send
                          take 120px (96 + 3×8 gaps), leaving 88px for
                          the model button — the longest short label
                          ("3.8 Flash" ≈54px) needs 86px at px-1.5, so
                          it fits; the full label ("Default (Key Model)"
                          ≈169px) would overflow it. Below sm the short
                          label is shown, truncated as a guard; the full
                          label returns at sm+. In live-call mode the
                          40px VoiceCall replaces the 32px mic and the
                          button shrinks to 80px via min-w-0 instead of
                          pushing Send off-screen. */}
                      <span className="sm:hidden truncate">{allLiveModelOptions.find(m => m.id === effectiveModel)?.short || effectiveModel}</span>
                      <span className="hidden sm:inline truncate">{allLiveModelOptions.find(m => m.id === effectiveModel)?.label || effectiveModel}</span>
                      <ChevronDown className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                    </button>

                    {/* Voice: live call in the main UI (R1 S05 H2) — the
                        same VoiceCall the fallback view mounts, with the
                        same wake-retry / barge-in / mute / Send-as-Stop
                        stack. The Phone button toggles live mode; the Mic
                        stays as push-to-talk dictation when live is off. */}
                    {liveCallMode ? (
                      <VoiceCall
                        disabled={liveCallDisabled}
                        conversationId={liveCallConversationId}
                        onEnsureConversationId={onEnsureLiveCallConversationId}
                        onUserTurn={(text, turnId) => { onLiveCallUserTurn?.(text, turnId); }}
                        onAssistantTurn={(text, turnId) => { onLiveCallAssistantTurn?.(text, turnId); }}
                        onLiveBrowser={(info) => { onLiveCallBrowser?.(info); }}
                        onPreviewReady={(url, html, sessionId) => { onLiveCallPreviewReady?.(url, html, sessionId); }}
                        onActiveChange={(active) => { onLiveCallActiveChange?.(active); }}
                        onRequestPushToTalk={() => { onLiveCallModeChange?.(false); }}
                        controlRef={liveCallControlRef}
                      />
                    ) : (
                      <button
                        onClick={handleVoiceInput}
                        className={cn(
                          "min-h-10 min-w-10 flex items-center justify-center rounded-full transition-colors",
                          isListening ? "bg-red-500/20 text-red-400 animate-pulse" : "text-slate-400 hover:text-white hover:bg-slate-800"
                        )}
                        title="Voice Input (ভয়েস টাইপিং)"
                        aria-label="Voice input — dictate a message"
                      >
                        <Mic className="w-4 h-4" />
                      </button>
                    )}
                    <button
                      onClick={() => { onLiveCallModeChange?.(!liveCallMode); }}
                      disabled={liveCallActive}
                      className={cn(
                        "min-h-10 min-w-10 flex items-center justify-center rounded-full transition-colors disabled:opacity-50",
                        liveCallMode ? "bg-emerald-600/20 text-emerald-400" : "text-slate-400 hover:text-white hover:bg-slate-800"
                      )}
                      title={liveCallMode ? 'Live call mode — tap to switch back to push-to-talk' : 'Live voice call — tap to switch to live mode'}
                      aria-label={liveCallMode ? 'Switch back to push-to-talk voice input' : 'Switch to live voice call'}
                    >
                      <Phone className="w-4 h-4" />
                    </button>

                    {/* Circular Send / Stop button — Stop while ANY work
                        runs (chat turn or background job) or while a live
                        call is active (Send-as-Stop, R1 S05 H2 — App's
                        handleSend ends the call first); clicking it stops
                        the work and never sends the input text.
                        C-MED-7: disabled during cooldown (like the fallback
                        view) and shows the remaining seconds on the button. */}
                    <button
                      onClick={() => { sendFromComposer(); }}
                      disabled={(!isBusy && !liveCallActive && !input.trim()) || (cooldown > 0 && !isBusy && !liveCallActive)}
                      className={cn(
                        "w-10 h-10 rounded-full flex items-center justify-center transition-all shrink-0",
                        cooldown > 0
                          ? "bg-slate-800 text-slate-400 cursor-not-allowed"
                          : isBusy || liveCallActive
                            ? "bg-slate-800 text-white hover:bg-slate-700"
                            : input.trim()
                              ? "bg-white text-slate-900 hover:bg-slate-200 shadow-md cursor-pointer"
                              : "bg-slate-800 text-slate-500 cursor-not-allowed"
                      )}
                      title={isBusy || liveCallActive ? "Stop" : cooldown > 0 ? `Wait ${String(cooldown)}s — rate limit cooldown` : "Send"}
                      aria-label={isBusy || liveCallActive ? "Stop" : cooldown > 0 ? `Wait ${String(cooldown)} seconds — rate limit cooldown` : "Send message"}
                    >
                      {cooldown > 0 && !isBusy && !liveCallActive ? (
                        <span className="text-[11px] font-bold">{cooldown}s</span>
                      ) : isBusy || liveCallActive ? (
                        <Square className="w-3.5 h-3.5 fill-current" />
                      ) : (
                        <ArrowUp className="w-4 h-4 stroke-[2.5]" />
                      )}
                    </button>
                  </div>

                  {/* R2 N2: model dropdown panel, anchored to the input
                      ROW (the relative flex row above) — NOT to the
                      model button. R1 F5 right-anchored it to the
                      button; when the Antigravity button joined the row
                      the button moved left and the 200px panel spanned
                      ≈−16..184 at 360px, clipping every option label.
                      Row-anchored with left-0 below sm, the panel spans
                      28..228 (row left = 16 px-4 + 12 p-3) whatever sits
                      in the row; at sm+ it returns to the right edge,
                      which is the button's right edge there. Same
                      absolute-position pattern as the Persona popover,
                      which anchors to the row for the same reason. */}
                  {showModelDropdown && (
                    <>
                      {/* C-LOW-16: outside-click close (backdrop button,
                          like the persona popover and the mode menu). */}
                      <button
                        className="fixed inset-0 z-40 cursor-default"
                        aria-label="Close model menu"
                        onClick={() => { setShowModelDropdown(false); }}
                      />
                      <div role="menu" className="absolute bottom-full mb-2 left-0 sm:left-auto sm:right-0 bg-[#1c1d22] border border-slate-700 rounded-xl p-1.5 shadow-2xl z-50 w-[200px] sm:w-[240px] max-w-[calc(100vw-32px)]">
                        {/* Strong-model pin: one tap pins Hydrogen for
                            coding/planning/chat/vision (tried first
                            everywhere); Auto clears every pin. */}
                        <div className="flex gap-1 px-1 pb-1.5 mb-1 border-b border-slate-800">
                          <button
                            type="button"
                            disabled={strongPinSaving}
                            aria-pressed={isStrongPinned(taskModelPrefs)}
                            title="সব কাজে Hydrogen আগে চলবে (কোটা বেশি খরচ হতে পারে)"
                            onClick={() => { handleStrongPin(true); }}
                            className={cn(
                              "flex-1 min-h-10 px-2 rounded text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50",
                              isStrongPinned(taskModelPrefs)
                                ? "bg-amber-500/25 text-amber-200 border border-amber-400/50"
                                : "text-slate-300 hover:bg-slate-800 border border-slate-700",
                            )}
                          >
                            ★ Hydrogen pin
                          </button>
                          <button
                            type="button"
                            disabled={strongPinSaving}
                            aria-pressed={Object.keys(taskModelPrefs).length === 0 && effectiveModel === 'Default'}
                            title="সব pin মুছে Auto chain-এ ফিরুন"
                            onClick={() => { handleStrongPin(false); }}
                            className={cn(
                              "flex-1 min-h-10 px-2 rounded text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50",
                              Object.keys(taskModelPrefs).length === 0 && effectiveModel === 'Default'
                                ? "bg-indigo-600/30 text-indigo-200 border border-indigo-500/50"
                                : "text-slate-300 hover:bg-slate-800 border border-slate-700",
                            )}
                          >
                            Auto
                          </button>
                        </div>
                        <div className="flex flex-wrap gap-1 px-1 pb-1.5 mb-1 border-b border-slate-800">
                          {MODEL_TASK_TABS.map((tab) => (
                            <button
                              key={tab.id}
                              type="button"
                              onClick={() => { setActiveModelTaskTab(tab.id); }}
                              className={cn(
                                "px-2.5 min-h-10 rounded text-[11px] font-medium transition-colors cursor-pointer",
                                activeModelTaskTab === tab.id
                                  ? "bg-indigo-600/30 text-indigo-300 border border-indigo-500/40"
                                  : "text-slate-400 hover:text-slate-200 hover:bg-slate-800"
                              )}
                            >
                              {tab.label}
                            </button>
                          ))}
                        </div>
                        {modelsLoading && (
                          <div role="status" className="px-2 py-1 mb-1 text-[10px] text-sky-300 bg-sky-950/40 rounded">
                            ⟳ Loading live models…
                          </div>
                        )}
                        {!modelsLoading && modelsStale && (
                          <div role="status" className="px-2 py-1 mb-1 text-[10px] text-amber-300 bg-amber-950/40 rounded">
                            ⚠ Live list unavailable — showing {Object.values(modelsByTask).some((l) => l && l.length > 0) ? 'last known (stale)' : 'built-in fallback'} models
                          </div>
                        )}
                        {modelPrefSaveError && (
                          <div role="alert" className="px-2 py-1 mb-1 text-[10px] text-amber-300 bg-amber-950/40 rounded flex items-start justify-between gap-2">
                            <span className="min-w-0">{modelPrefSaveError}</span>
                            <button type="button" aria-label="Dismiss model save error" title="Dismiss" onClick={() => { setModelPrefSaveError(null); }} className="flex-shrink-0 cursor-pointer text-amber-300/80 hover:text-amber-200">
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        )}
                        <div className="max-h-[260px] overflow-y-auto space-y-0.5">
                          {activeModelTaskTab !== 'voice' && activeModelTaskTab !== 'tts' && (
                            <button
                              type="button"
                              onClick={() => { void handleSelectModelForTask(activeModelTaskTab, 'Default'); }}
                              className="w-full text-left px-3 py-2 rounded-lg text-xs hover:bg-slate-800 text-slate-200 flex items-center justify-between gap-2 cursor-pointer"
                            >
                              <div className="min-w-0">
                                <div className="font-medium text-white truncate">Default (Auto Chain)</div>
                                <div className="text-[10px] text-slate-400 truncate">Task automatic free rotation</div>
                              </div>
                              {((activeModelTaskTab === 'coding' ? effectiveModel === 'Default' : !taskModelPrefs[activeModelTaskTab])) && (
                                <Check className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />
                              )}
                            </button>
                          )}
                          {(() => {
                            const liveList = modelsByTask[activeModelTaskTab];
                            const fallbackList: LiveModelOption[] =
                              activeModelTaskTab === 'coding' || activeModelTaskTab === 'planning' || activeModelTaskTab === 'chat'
                                ? MODEL_OPTIONS.filter((m) => m.id !== 'Default').map((m) => ({
                                    id: m.id,
                                    provider: 'gemini',
                                    label: m.label,
                                    short: m.short,
                                    desc: m.desc,
                                    healthy: true,
                                    selectable: true,
                                  }))
                                : [];
                            const items = liveList && liveList.length > 0 ? liveList : fallbackList;
                            const activePref =
                              activeModelTaskTab !== 'voice' && activeModelTaskTab !== 'tts'
                                ? (taskModelPrefs[activeModelTaskTab] || (activeModelTaskTab === 'coding' ? effectiveModel : ''))
                                : '';
                            if (items.length === 0) {
                              return (
                                <div className="px-3 py-2 text-[11px] text-slate-500">
                                  No live free models in this category yet.
                                </div>
                              );
                            }
                            return items.map((m) => (
                              <button
                                key={`${m.provider}:${m.id}`}
                                type="button"
                                disabled={!m.selectable}
                                onClick={() => {
                                  if (m.selectable) void handleSelectModelForTask(activeModelTaskTab, m.id, m.provider);
                                }}
                                className={cn(
                                  "w-full text-left px-3 py-2 rounded-lg text-xs flex items-center justify-between gap-2",
                                  m.selectable ? "hover:bg-slate-800 text-slate-200 cursor-pointer" : "text-slate-400 cursor-default opacity-80"
                                )}
                              >
                                <div className="min-w-0">
                                  <div className="font-medium text-white truncate">{m.label}</div>
                                  <div className="text-[10px] text-slate-400 truncate">
                                    {m.desc}{!m.healthy && m.limitLabel ? ` · ${m.limitLabel}` : ''}
                                  </div>
                                </div>
                                {m.selectable && modelPrefMatches(activePref, m.provider, m.id,
                                  items.findIndex((x) => x.id === m.id) === items.indexOf(m)) && (
                                  <Check className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />
                                )}
                              </button>
                            ));
                          })()}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* --- TAB 2: LIVE PREVIEW VIEW (Pass3 C26-M10: kept mounted
            while hidden so tab switches preserve preview state) --- */}
        {(
          <div
            aria-hidden={activeCoderTab !== 'preview' && !isPreviewFullscreen}
            className={cn(
              "flex-1 flex-col h-full bg-slate-950 overflow-hidden",
              activeCoderTab === 'preview' || isPreviewFullscreen ? "flex" : "hidden",
              isPreviewFullscreen && "fixed inset-0 z-50"
            )}
          >
            {/* CLI-M5: the server caps the file list (80 files / 1.5 MB)
                — a truncated project previews/explores only a partial
                file set, so say so instead of looking broken. */}
            {!isPreviewFullscreen && projectFiles?.truncated && (
              <div className="flex-shrink-0 px-4 py-2 bg-amber-500/10 border-b border-amber-500/30 text-xs text-amber-300">
                Showing only the first 80 files of this project (server limit) — some files are missing from this preview. Download the ZIP for the full project.
              </div>
            )}
            {/* Preview Toolbar */}
            {!isPreviewFullscreen && (
            <div className="min-h-12 border-b border-slate-800 px-3 sm:px-4 py-1 bg-[#18191d] flex flex-wrap items-center justify-between gap-2 flex-shrink-0">
              <div className="flex items-center gap-2 truncate min-w-0">
                {/* Phase 6 (H4): the "Live Preview" label + session title
                    were clipped mid-word at 360px (the icon row takes the
                    width) — icon-led below sm, labels back at sm+. */}
                <span className="hidden sm:inline text-xs font-bold uppercase tracking-wider text-slate-300">
                  Live Preview
                </span>
                <span className="hidden sm:inline text-slate-600 font-mono text-xs">•</span>
                <span className="hidden sm:inline text-xs font-medium text-slate-400 truncate max-w-[150px]">
                  {currentSessionTitle}
                </span>
                {/* R1 L1: no project yet, no readiness claim. */}
                {!noProjectYet && (
                  <span className="hidden md:inline text-xs font-medium text-emerald-400 whitespace-nowrap shrink-0">
                    {isSandpackActive ? '· React Sandpack' : '· PWA Ready'}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-1 sm:gap-1.5 min-w-0 [&>*]:shrink-0">
                {projectFiles?.isReactProject && (
                  <>
                    <button
                      type="button"
                      onClick={() => { setSandpackShowCode((v) => !v); }}
                      aria-pressed={sandpackShowCode}
                      className={cn(
                        "flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0",
                        sandpackShowCode
                          ? "bg-indigo-600 text-white"
                          : "text-slate-400 hover:text-white"
                      )}
                      title="Toggle Sandpack Code Editor"
                      aria-label="Toggle Sandpack Code Editor"
                    >
                      <Code2 className="w-4 h-4" />
                      <span className="hidden md:inline">Code</span>
                    </button>
                    {currentSessionHtml && (
                      <button
                        type="button"
                        onClick={() => { setPreviewEngineOverride((m) => (m === 'html' ? 'sandpack' : 'html')); }}
                        className="px-2 py-1 rounded-lg text-[11px] font-medium bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                        title={isSandpackActive ? 'Switch to Static HTML view' : 'Switch to React Sandpack view'}
                      >
                        {isSandpackActive ? 'HTML' : 'React'}
                      </button>
                    )}
                  </>
                )}

                {/* Desktop / Mobile Switch */}
                <button
                  onClick={() => { setPreviewDevice('desktop'); }}
                  aria-pressed={previewDevice === 'desktop'}
                  className={cn(
                    "min-h-10 min-w-10 flex items-center justify-center rounded-lg text-xs transition-colors",
                    previewDevice === 'desktop' ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white"
                  )}
                  title="Desktop View"
                  aria-label="Desktop View"
                >
                  <Monitor className="w-4 h-4" />
                </button>
                <button
                  onClick={() => { setPreviewDevice('mobile'); }}
                  aria-pressed={previewDevice === 'mobile'}
                  className={cn(
                    "min-h-10 min-w-10 flex items-center justify-center rounded-lg text-xs transition-colors",
                    previewDevice === 'mobile' ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white"
                  )}
                  title="Mobile View"
                  aria-label="Mobile View"
                >
                  <Smartphone className="w-4 h-4" />
                </button>

                <div className="w-px h-4 bg-slate-800 mx-1" />

                {/* S3 annotation mode: pick an element in the preview to
                    change it. Icon-only at 360px (label shows ≥sm). While
                    on, preview clicks are captured, not followed. */}
                <button
                  onClick={() => { setAnnotationMode((v) => !v); }}
                  disabled={noProjectYet || isSandpackActive}
                  aria-pressed={annotationMode}
                  className={cn(
                    "flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-semibold transition-colors",
                    annotationMode
                      ? "bg-amber-500 text-white"
                      : "text-slate-400 hover:text-white",
                    (noProjectYet || isSandpackActive) && "opacity-40 cursor-not-allowed"
                  )}
                  title={
                    isSandpackActive
                      ? "অ্যানোটেট শুধু HTML প্রিভিউতে চালু থাকে"
                      : noProjectYet
                        ? "প্রথমে একটি প্রজেক্ট বানান"
                        : annotationMode
                          ? "অ্যানোটেট বন্ধ করুন"
                          : "অ্যানোটেট: প্রিভিউতে ক্লিক করে এলিমেন্ট বাছুন"
                  }
                  aria-label={
                    isSandpackActive
                      ? "অ্যানোটেট শুধু HTML প্রিভিউতে চালু থাকে"
                      : noProjectYet
                        ? "প্রথমে একটি প্রজেক্ট বানান"
                        : annotationMode
                          ? "অ্যানোটেট বন্ধ করুন"
                          : "অ্যানোটেট: প্রিভিউতে ক্লিক করে এলিমেন্ট বাছুন"
                  }
                >
                  <MousePointerClick className="w-4 h-4" />
                  <span className="hidden sm:inline">অ্যানোটেট</span>
                </button>

                {/* Reload */}
                <button
                  onClick={() => {
                    if (currentSessionId) void loadProjectFiles(currentSessionId);
                    handlePreviewRefresh();
                  }}
                  className="p-1.5 text-slate-400 hover:text-white rounded-lg transition-colors"
                  title="Reload"
                  aria-label="Reload"
                >
                  <RefreshCw className="w-4 h-4" />
                </button>

                {/* Copy Code */}
                {currentSessionHtml && !isSandpackActive && (
                  <button
                    onClick={handleCopyCode}
                    className="p-1.5 text-slate-400 hover:text-emerald-400 rounded-lg transition-colors"
                    title="Copy HTML"
                    aria-label="Copy HTML"
                  >
                    {copiedCode ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                  </button>
                )}

                {/* Download */}
                {(currentSessionHtml || isSandpackActive) && (
                  <button
                    onClick={() => {
                      if (isSandpackActive) {
                        handleDownloadZip(); // Pass3 C26-M8 disk gate
                      } else {
                        handleDownloadHtml();
                      }
                    }}
                    className="p-1.5 text-slate-400 hover:text-emerald-400 rounded-lg transition-colors"
                    title={isSandpackActive ? "Download Project (ZIP)" : "Download HTML & PWA"}
                    aria-label={isSandpackActive ? "Download Project (ZIP)" : "Download HTML & PWA"}
                  >
                    <Download className="w-4 h-4" />
                  </button>
                )}

                {/* Open in New Tab */}
                <button
                  onClick={() => {
                    // Pass2 B26-H2: generated code never runs on the
                    // app origin — wrapper + opaque sandboxed iframe.
                    const opened = shouldUseDiskIframe && resolvedPreviewBase
                      ? openPreviewInNewTab({ url: resolvedPreviewBase })
                      : currentSessionHtml
                        ? openPreviewInNewTab({ html: currentSessionHtml })
                        : resolvedPreviewBase
                          ? openPreviewInNewTab({ url: resolvedPreviewBase })
                          : false;
                    if (!opened) setCheckpointToast('⚠ নতুন ট্যাব খোলা যায়নি — ব্রাউজার পপআপ আটকে দিয়েছে, অনুমতি দিয়ে আবার চেষ্টা করুন।');
                  }}
                  className="p-1.5 text-slate-400 hover:text-white rounded-lg transition-colors"
                  title="Open in New Tab"
                  aria-label="Open in New Tab"
                >
                  <ExternalLink className="w-4 h-4" />
                </button>

                {/* Full Screen Preview */}
                <button
                  type="button"
                  onClick={() => {
                    setShareOpen(false);
                    setIsPreviewFullscreen(true);
                  }}
                  disabled={noProjectYet}
                  className={cn(
                    "p-1.5 text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer shrink-0",
                    noProjectYet && "opacity-40 cursor-not-allowed"
                  )}
                  title="Full Screen Preview"
                  aria-label="Full Screen Preview"
                >
                  <Maximize2 className="w-4 h-4" />
                </button>

                {/* Phase 6 (H3): share + QR — icon-only at 360px. Opens
                    the share panel below the toolbar; when there is no
                    real preview yet the panel says so honestly. */}
                <button
                  onClick={() => { setShareOpen((v) => !v); }}
                  aria-expanded={shareOpen}
                  className={cn(
                    "p-1.5 rounded-lg transition-colors cursor-pointer shrink-0",
                    shareOpen ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white"
                  )}
                  title="প্রিভিউ শেয়ার করুন / QR কোড"
                  aria-label="প্রিভিউ শেয়ার করুন / QR কোড"
                >
                  <Share2 className="w-4 h-4" />
                </button>
              </div>
            </div>
            )}

            {/* Phase 6 (H3): share panel — copy link, Web Share (phone
                share sheet, clipboard fallback) and a client-side QR
                code for the real preview URL. */}
            {!isPreviewFullscreen && shareOpen && (
              <div className="relative flex-shrink-0 z-30">
                <button type="button" aria-label="শেয়ার প্যানেল বন্ধ করুন" className="fixed inset-0 z-[-1] cursor-default" onClick={() => { setShareOpen(false); }} />
                <div className="absolute right-2 top-2 w-[calc(100%-16px)] max-w-sm rounded-2xl border border-slate-700 bg-[#18191d] p-4 shadow-2xl">
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-xs font-bold text-slate-200 flex items-center gap-1.5">
                      <QrCode className="w-4 h-4 text-indigo-400" />
                      প্রিভিউ শেয়ার করুন
                    </span>
                    <button
                      onClick={() => { setShareOpen(false); }}
                      className="p-1 text-slate-400 hover:text-white rounded-lg cursor-pointer"
                      title="বন্ধ করুন"
                      aria-label="বন্ধ করুন"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  {shareMintState === 'pending' ? (
                    <p className="text-xs text-slate-400 leading-relaxed">নিরাপদ শেয়ার লিংক তৈরি হচ্ছে… এক মুহূর্ত অপেক্ষা করুন।</p>
                  ) : shareUrl ? (
                    <>
                      <p className="truncate font-mono text-xs text-slate-300 break-all" title={shareUrl}>{shareUrl}</p>
                      {shareQrError ? (
                        <p className="my-3 text-center text-xs text-amber-400">QR তৈরি হয়নি — লিংক কপি করুন</p>
                      ) : shareQrUrl ? (
                        <img
                          src={shareQrUrl}
                          alt="প্রিভিউ লিংকের QR কোড"
                          className="mx-auto my-3 h-44 w-44 rounded-lg bg-white p-2"
                        />
                      ) : (
                        <p className="my-3 text-center text-xs text-slate-500">QR কোড তৈরি হচ্ছে…</p>
                      )}
                      <div className="flex gap-2">
                        <button
                          onClick={() => { void handleCopyShareLink(); }}
                          className="flex-1 px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-100 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                        >
                          {shareCopied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                          <span>{shareCopied ? 'কপি হয়েছে ✓' : 'লিংক কপি করুন'}</span>
                        </button>
                        <button
                          onClick={() => { void handleSharePreview(); }}
                          className="flex-1 px-3 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                        >
                          <Share2 className="w-3.5 h-3.5" />
                          <span>শেয়ার করুন</span>
                        </button>
                      </div>
                      <button
                        onClick={() => { void handleRevokeShareLinks(); }}
                        className="mt-2 w-full px-3 py-2 bg-rose-950/60 hover:bg-rose-900/60 text-rose-200 border border-rose-800/50 rounded-lg text-xs font-bold transition-colors cursor-pointer"
                      >
                        সব শেয়ার লিংক বাতিল করুন
                      </button>
                      <p className="mt-2 text-[11px] text-slate-500 leading-relaxed">
                        ফোনের ক্যামেরা দিয়ে QR কোড স্ক্যান করলে এই প্রিভিউ খুলবে। লিংকটি ৭ দিন পর্যন্ত কাজ করবে; বাতিল করলে পুরনো সব লিংক সঙ্গে সঙ্গে কাজ বন্ধ করবে।
                      </p>
                    </>
                  ) : shareRevoked ? (
                    <p className="text-xs text-slate-300 leading-relaxed">
                      সব শেয়ার লিংক বাতিল করা হয়েছে। নতুন লিংক পেতে প্যানেল বন্ধ করে আবার খুলুন।
                    </p>
                  ) : shareMintState === 'failed' ? (
                    <p className="text-xs text-amber-400 leading-relaxed">
                      শেয়ার লিংক তৈরি হয়নি — প্রজেক্টটি এই ব্রাউজারের না হলে বা এখনো সেভ না হলে এমন হয়। প্যানেল বন্ধ করে আবার খুলুন।
                    </p>
                  ) : noProjectYet ? (
                    <p className="text-xs text-slate-400 leading-relaxed">
                      এখনো কোনো প্রিভিউ তৈরি হয়নি — প্রথমে একটি সাইট বানান, তারপর এখান থেকে লিংক কপি বা QR কোড শেয়ার করা যাবে।
                    </p>
                  ) : (
                    <p className="text-xs text-slate-400 leading-relaxed">শেয়ার লিংক তৈরি হচ্ছে…</p>
                  )}
                </div>
              </div>
            )}

            {/* Live Preview Runtime Error Banner */}
            {/* 1-tap Fix stays reachable in fullscreen too (the
                Sandpack banner already did; the iframe banner was
                hidden there, leaving a broken fullscreen preview
                with no fix path). */}
            {previewErrors.length > 0 && (
              <div className="bg-rose-950/90 border-b border-rose-500/40 px-4 py-2.5 flex items-center justify-between gap-3 flex-shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <AlertTriangle className="w-4 h-4 text-rose-400 flex-shrink-0" />
                  <div className="text-xs text-rose-200 truncate">
                    <span className="font-bold text-rose-300">প্রিভিউ এরর (অবিশ্বস্ত প্রিভিউ থেকে): </span>
                    <span className="font-mono">{previewErrors[previewErrors.length - 1].message}</span>
                    {previewErrors[previewErrors.length - 1].line ? (
                      <span className="text-rose-400/80 ml-1.5 font-mono">
                        (line {previewErrors[previewErrors.length - 1].line})
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="flex items-center gap-2 flex-shrink-0">
                  <button
                    type="button"
                    disabled={isBusy}
                    aria-label="Fix this preview error with Nexus"
                    title={isBusy ? 'কাজ চলছে — শেষ হলে Fix চাপুন' : 'এক ট্যাপে এই এরর ফিক্স করতে বলুন'}
                    onClick={() => {
                      const errSummary = previewErrors
                        .map((e) => `${e.message}${e.line ? ` (line ${String(e.line)}:${String(e.col ?? 0)})` : ''}`)
                        .join('\n');
                      setActiveCoderTab('chat');
                      handleSend(untrustedPreviewErrorPrompt(
                        'Live Preview-তে Runtime JavaScript Error ধরা পড়েছে। অনুগ্রহ করে HTML/JS ফাইলটি inspect ও fix করে verify_live_preview দিয়ে যাচাই করো।',
                        errSummary.split('\n'),
                      ));
                    }}
                    className="px-2.5 py-1 rounded-lg bg-rose-500 hover:bg-rose-400 disabled:opacity-50 disabled:cursor-not-allowed text-white text-[11px] font-bold flex items-center gap-1 transition-colors cursor-pointer"
                  >
                    <Bug className="w-3 h-3" />
                    <span>Fix with Nexus</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => { setPreviewErrors([]); }}
                    className="p-1.5 text-rose-300 hover:text-white rounded-md cursor-pointer"
                    title="Dismiss error"
                    aria-label="Dismiss error"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}

            {/* M5 (slice 26): the disk restore failed — say so instead of
                presenting in-memory files as if they were on disk. */}
            {!isPreviewFullscreen && projectFilesLoadError && (
              <div className="bg-rose-500/10 border-b border-rose-500/30 px-4 py-2.5 flex items-center justify-between gap-3 flex-shrink-0" role="alert">
                <p className="text-xs text-rose-200 leading-relaxed min-w-0">{projectFilesLoadError}</p>
                <button type="button" onClick={() => { if (currentSessionId) void loadProjectFiles(currentSessionId); }} className="px-2.5 py-1 rounded-lg bg-slate-800 text-slate-100 text-[11px] font-bold flex-shrink-0 cursor-pointer">আবার চেষ্টা করুন</button>
              </div>
            )}
            {!isPreviewFullscreen && previewLoadTimedOut && !noProjectYet && !isSandpackActive && (
              <div className="bg-amber-500/10 border-b border-amber-500/30 px-4 py-2.5 flex items-center justify-between gap-3 flex-shrink-0" role="alert">
                <p className="text-xs text-amber-200 min-w-0">প্রিভিউ লোড হতে দেরি হচ্ছে — সার্ভার জেগে উঠছে।</p>
                <button type="button" onClick={handlePreviewRefresh} className="px-2.5 py-1 rounded-lg bg-slate-800 text-slate-100 text-[11px] font-bold flex-shrink-0 cursor-pointer">রিফ্রেশ করুন</button>
              </div>
            )}
            {!isPreviewFullscreen && projectFilesLoading && !hasAnyProjectFiles && (
              <p className="px-4 py-2 text-xs text-slate-400 flex-shrink-0" aria-live="polite">প্রজেক্ট ফাইল লোড হচ্ছে…</p>
            )}
            {!isPreviewFullscreen && projectFilesRestoreError && (
              <div className="bg-amber-500/10 border-b border-amber-500/30 px-4 py-2.5 flex items-center justify-between gap-3 flex-shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0" />
                  <p className="text-xs text-amber-200 leading-relaxed">{projectFilesRestoreError}</p>
                </div>
                <button
                  type="button"
                  onClick={() => { setProjectFilesRestoreError(null); }}
                  className="p-1.5 text-amber-300 hover:text-white rounded-md cursor-pointer flex-shrink-0"
                  title="Dismiss"
                  aria-label="Dismiss"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* S3 annotation-mode hint: what a preview click does, and how
                to cancel. Wraps at 360px; the preview itself is untouched. */}
            {!isPreviewFullscreen && annotationMode && (
              <div className="bg-amber-500/10 border-b border-amber-500/30 px-4 py-2 flex items-center justify-between gap-3 flex-shrink-0">
                <p className="text-xs text-amber-200 leading-relaxed min-w-0">
                  <span className="font-bold">অ্যানোটেট চালু</span> — প্রিভিউতে যেকোনো এলিমেন্টে ক্লিক করুন; সেটি চ্যাটে যোগ হবে, তারপর কী বদলাতে চান লিখুন।
                </p>
                <button
                  type="button"
                  onClick={() => { setAnnotationMode(false); }}
                  className="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-white text-[11px] font-bold flex-shrink-0 transition-colors cursor-pointer"
                >
                  বন্ধ করুন
                </button>
              </div>
            )}

            {/* Fullscreen floating controls (Google AI Studio style — unobtrusive corner pill) */}
            {isPreviewFullscreen && (
              <div className="fixed top-3 right-3 z-[60] flex items-center gap-1 rounded-full bg-[#18191d]/90 backdrop-blur-md border border-slate-700/80 p-1 shadow-2xl">
                <button
                  type="button"
                  onClick={() => {
                    if (currentSessionId) void loadProjectFiles(currentSessionId);
                    handlePreviewRefresh();
                  }}
                  className="p-1.5 text-slate-300 hover:text-white rounded-full transition-colors cursor-pointer"
                  title="Reload Preview"
                  aria-label="Reload Preview"
                >
                  <RefreshCw className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => { setIsPreviewFullscreen(false); }}
                  className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-slate-100 hover:text-white bg-slate-800/80 hover:bg-slate-700 rounded-full transition-colors cursor-pointer"
                  title="Exit Full Screen Preview (Esc)"
                  aria-label="Exit Full Screen Preview"
                >
                  <Minimize2 className="w-3.5 h-3.5" />
                  <span>Exit</span>
                </button>
              </div>
            )}

            {/* Frame Body — R1 S05 H1: the mobile frame is 375px + 16px
                border = 391px; the old `justify-center` pushed its left
                edge off-screen at 360px with no way to scroll to it.
                `m-auto` on the child is safe centring (centres when it
                fits, scrolls from both edges when it overflows) and
                `max-w-full` caps the frame to the container width. */}
            <div className={cn(
              "flex-1 overflow-auto flex",
              previewDevice === 'mobile' && !isPreviewFullscreen ? "bg-slate-900/60 p-4" : "bg-white"
            )}>
              {noProjectYet ? (
                <div className="flex-1 self-stretch flex flex-col items-center justify-center text-center px-6 py-10 bg-slate-950">
                  <div className="w-14 h-14 rounded-2xl bg-indigo-600/20 border border-indigo-500/30 flex items-center justify-center mb-4">
                    <Monitor className="w-7 h-7 text-indigo-400" />
                  </div>
                  <p className="text-white font-bold text-sm mb-1">এখনো কোনো প্রজেক্ট বানানো হয়নি</p>
                  <p className="text-slate-400 text-xs leading-relaxed max-w-xs">
                    চ্যাটে কিছু বানাতে বলুন — যেমন “আমার দোকানের একটা ওয়েবসাইট বানাও” — তারপর এখানে লাইভ প্রিভিউ দেখা যাবে।
                  </p>
                </div>
              ) : isSandpackActive && activePf ? (
                <div className={previewDevice === 'mobile' && !isPreviewFullscreen
                  ? "w-[375px] max-w-full m-auto h-[min(700px,calc(100dvh-10rem))] rounded-[36px] border-[8px] border-slate-700 bg-[#131314] shadow-2xl flex flex-col overflow-hidden relative shrink-0 pt-4"
                  : "flex-1 flex min-w-0"}>
                  {previewDevice === 'mobile' && !isPreviewFullscreen && (
                    <div className="absolute top-0 left-1/2 -translate-x-1/2 w-28 h-4 bg-slate-700 rounded-b-xl z-30 flex items-center justify-center">
                      <div className="w-10 h-1 bg-slate-600 rounded-full" />
                    </div>
                  )}
                  <SandpackPreview
                    files={activePf.files}
                    dependencies={activePf.dependencies}
                    entry={activePf.entry}
                    sessionKey={currentSessionId || 'default'}
                    refreshNonce={previewRefreshNonce}
                    showCode={sandpackShowCode && !isPreviewFullscreen}
                    fullscreen={isPreviewFullscreen}
                    onRuntimeErrorChange={setSandpackRuntimeError}
                    fixDisabled={isBusy}
                    onSendFixPrompt={(errSummary) => {
                      setActiveCoderTab('chat');
                      handleSend(untrustedPreviewErrorPrompt(
                        'Sandpack Live Preview-তে React/TypeScript Error ধরা পড়েছে। অনুগ্রহ করে ফাইলগুলো inspect ও fix করে verify_live_preview দিয়ে যাচাই করো।',
                        errSummary.split('\n'),
                      ));
                    }}
                  />
                </div>
              ) : (
                <div className={previewDevice === 'mobile' && !isPreviewFullscreen
                  ? "w-[375px] max-w-full m-auto h-[min(700px,calc(100dvh-10rem))] rounded-[36px] border-[8px] border-slate-700 bg-white shadow-2xl flex flex-col overflow-hidden relative shrink-0"
                  : "flex-1 flex min-w-0"}>
                  {previewDevice === 'mobile' && !isPreviewFullscreen && (
                    <div className="absolute top-0 left-1/2 -translate-x-1/2 w-28 h-4 bg-slate-700 rounded-b-xl z-30 flex items-center justify-center">
                      <div className="w-10 h-1 bg-slate-600 rounded-full" />
                    </div>
                  )}
                  {/* Pass3 C26-M10: ONE iframe across device switches —
                      CSS only, preview state survives. Opaque-origin
                      sandbox kept (no allow-same-origin). */}
                  <iframe
                    key={`${currentSessionId ?? ''}-${String(previewRefreshNonce)}`}
                    ref={previewIframeRef}
                    onLoad={() => { previewLoadedRef.current = true; setPreviewLoadTimedOut(false); sendAnnotationModeToPreview(annotationMode); }}
                    {...(shouldUseDiskIframe || !currentSessionHtml
                      ? { src: diskPreviewSrc }
                      : { srcDoc: currentSessionHtml })}
                    className={cn("w-full h-full border-none bg-white", previewDevice === 'mobile' && !isPreviewFullscreen && "pt-4")}
                    title="Live Preview"
                    sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"
                  />
                </div>
              )}

            </div>
          </div>
        )}
        {/* --- TAB 3: ARTIFACTS VIEW (Google AI Studio File Explorer & Code Inspector) --- */}
        {activeCoderTab === 'artifacts' && (
          <>
          {/* CLI-M5: same truncation warning as the Preview tab — the
              "Active build" list below is partial when truncated. */}
          {projectFiles?.truncated && (
            <div className="flex-shrink-0 px-4 py-2 bg-amber-500/10 border-b border-amber-500/30 text-xs text-amber-300">
              Showing only the first 80 files of this project (server limit) — some files are missing from this list. Download the ZIP for the full project.
            </div>
          )}
          {artifactLoadError && (
            <div role="alert" className="flex-shrink-0 px-4 py-2 bg-amber-500/10 border-b border-amber-500/30 text-xs text-amber-300 flex items-center justify-between gap-2">
              <span>{artifactLoadError}</span>
              <button type="button" className="underline shrink-0 cursor-pointer" onClick={() => { setArtifactReloadTick((t) => t + 1); }}>আবার চেষ্টা</button>
            </div>
          )}
          <ArtifactsExplorer
            currentSessionId={currentSessionId}
            selectedArtifact={selectedArtifact}
            onSelectArtifact={(fp, opts) => {
              // R2-P2-S25-L19 + Pass2 B26-M12: base-based dirty check.
              // (Dirty edits are also draft-persisted, B26-H3.)
              if (!opts?.skipDirtyConfirm && fp !== selectedArtifact && isArtifactDirty
                && !window.confirm('সংরক্ষণ না করা পরিবর্তন আছে — অন্য ফাইলে গেলে সেগুলো খসড়া হিসেবে থেকে যাবে। তবু যাবেন?')) return false;
              manuallyPickedArtifactRef.current = true;
              if (fp === selectedArtifact) {
                setArtifactReloadTick((t) => t + 1);
              } else {
                setSelectedArtifact(fp);
              }
              return true;
            }}
            artifactContent={artifactContent}
            artifactLoaded={artifactLoaded}
            isEditingArtifact={isEditingArtifact}
            onStartEditingArtifact={handleStartEditingArtifact}
            onCancelEditingArtifact={() => {
              if (isArtifactDirty
                && !window.confirm('সংরক্ষণ না করা পরিবর্তন বাতিল করবেন?')) return;
              clearArtifactDraft(currentSessionId, selectedArtifact);
              setIsEditingArtifact(false);
            }}
            editedArtifactContent={editedArtifactContent}
            onChangeEditedArtifactContent={setEditedArtifactContent}
            onSaveArtifact={handleSaveArtifact}
            isArtifactDirty={isArtifactDirty}
            fileOperationBusy={fileOpBusy || isBusy}
            artifactSaveStatus={artifactSaveStatus}
            artifactSaveError={artifactSaveError}
            copiedCode={copiedCode}
            onCopyCode={handleCopyCode}
            currentSessionHtml={currentSessionHtml}
            modifiedFiles={modifiedFiles}
            projectFilePaths={activePf?.filePaths ?? []}
            isReactProject={Boolean(activePf?.isReactProject)}
            projectFilesContent={activePf?.files}
            onProjectFileUpdated={(filePath, content) => {
              // A26-M2: foreign-session files never merge here.
              if (!currentSessionId || !filePath.startsWith(`projects/${projectDirStem(currentSessionId)}/`)) return;
              const prefix = `projects/${projectDirStem(currentSessionId)}/`;
              const rel = filePath.slice(prefix.length);
              const key = `/${rel.replace(/^\/+/, '')}`;
              // L6 (slice 26): same pure-updater fix as handleSaveArtifact
              // — compute outside, call the parent callback, then set.
              const base = projectFiles ?? activePf;
              if (!base) return;
              const nextFiles = { ...base.files, [key]: content };
              const nextPf: ProjectFilesPayload = { ...base, files: nextFiles };
              applyProjectFiles(nextPf, true);
            }}
            artifactBinary={artifactBinary}
            artifactConflict={artifactConflict}
            onDownloadZip={handleDownloadZip}
            versions={versions}
            versionsLoading={versionsLoading}
            restoringVersionId={restoringVersionId}
            versionNotice={versionNotice}
            onRefreshVersions={() => { if (currentSessionId) void loadVersions(currentSessionId); }}
            onRestoreVersion={(v) => { void handleRestoreVersion(v); }}
            checkpointHistory={checkpointHistory}
            checkpointHistoryLoading={checkpointHistoryLoading}
            onRefreshCheckpointHistory={() => { if (currentSessionId) void loadCheckpointHistory(currentSessionId); }}
            onRestoreHistoryEntry={(entry) => { void handleRestoreHistoryEntry(entry); }}
            onDeleteHistoryEntry={(entry) => { void handleDeleteHistoryEntry(entry); }}
            onRefreshProjectFiles={() => { if (currentSessionId) void loadProjectFiles(currentSessionId); }}
          />
          </>
        )}

        {activeCoderTab === 'browser' && (
          <LiveBrowserPanel
            tabs={liveBrowserTabs}
            activeTabId={activeLiveBrowserTabId}
            onTabsChange={(t) => onLiveBrowserTabsChange?.(t)}
            onActiveTabChange={(id) => onActiveLiveBrowserTabChange?.(id)}
            onTakeOver={() => onStopTurn?.()}
            isAgentRunning={isBusy}
          />
        )}
      </main>

      {/* Sticky Bottom Navigation Bar matching Google AI Studio screenshot.
          Phase 6 (H4): at 360px the pill used to overflow and "Browser"
          was cut at the right edge — paddings + font shrink below sm,
          the Browser label hides to its icon only (tooltip keeps the
          name), so the whole bar fits 360px with room to spare. */}
      <footer className="h-14 border-t border-slate-800/80 bg-[#131314] px-2 sm:px-4 flex items-center justify-between flex-shrink-0 z-40">
        {/* Back arrow */}
        <button
          onClick={() => {
            if (activeCoderTab !== 'chat') setActiveCoderTab('chat');
            else onOpenDrawer();
          }}
          className="p-1.5 sm:p-2 text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer"
          title="Back"
          aria-label="Back"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>

        {/* Center Pill Segmented Switcher matching screenshot: [ Chat | Preview | Artifacts ] */}
        <div role="tablist" aria-label="Coder view" className="flex items-center bg-[#1e2024] p-1 rounded-full border border-slate-800 min-w-0">
          <button
            role="tab"
            aria-selected={activeCoderTab === 'chat'}
            onClick={() => { setActiveCoderTab('chat'); }}
            className={cn(
              "px-2 sm:px-4 min-h-10 rounded-full text-[11px] sm:text-xs font-semibold transition-all cursor-pointer whitespace-nowrap",
              activeCoderTab === 'chat' 
                ? "bg-[#2b2d33] text-white shadow-sm" 
                : "text-slate-400 hover:text-slate-200"
            )}
          >
            Chat
          </button>
          <button
            role="tab"
            aria-selected={activeCoderTab === 'preview'}
            onClick={() => {
              setActiveCoderTab('preview');
            }}
            className={cn(
              "px-2 sm:px-4 min-h-10 rounded-full text-[11px] sm:text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer whitespace-nowrap",
              activeCoderTab === 'preview' 
                ? "bg-[#2b2d33] text-white shadow-sm" 
                : "text-slate-400 hover:text-slate-200"
            )}
          >
            <span>Preview</span>
            {previewErrors.length > 0 || sandpackRuntimeError ? (
              <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" title="Runtime error detected" />
            ) : currentSessionHtml || projectFiles?.exists ? (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
            ) : null}
          </button>
          <button
            role="tab"
            aria-selected={activeCoderTab === 'artifacts'}
            onClick={() => { setActiveCoderTab('artifacts'); }}
            className={cn(
              "px-2 sm:px-4 min-h-10 rounded-full text-[11px] sm:text-xs font-semibold transition-all cursor-pointer whitespace-nowrap",
              activeCoderTab === 'artifacts' 
                ? "bg-[#2b2d33] text-white shadow-sm" 
                : "text-slate-400 hover:text-slate-200"
            )}
          >
            Artifacts
          </button>
          <button
            role="tab"
            aria-selected={activeCoderTab === 'browser'}
            onClick={() => { setActiveCoderTab('browser'); }}
            className={cn(
              "px-2 sm:px-4 min-h-10 rounded-full text-[11px] sm:text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer whitespace-nowrap",
              activeCoderTab === 'browser' 
                ? "bg-[#2b2d33] text-white shadow-sm" 
                : "text-slate-400 hover:text-slate-200"
            )}
            title="Browser"
            aria-label="Browser"
          >
            <Globe className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Browser</span>
            {liveBrowserTabs.length > 0 ? (
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" title={`${String(liveBrowserTabs.length)} live browser tab(s) open`} />
            ) : null}
          </button>
        </div>

        {/* More options button (...) matching screenshot */}
        <button
          onClick={onOpenDrawer}
          className="p-1.5 sm:p-2 text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer"
          title="More Options"
          aria-label="More Options"
        >
          <MoreHorizontal className="w-5 h-5" />
        </button>
      </footer>
    </div>
  );
};
