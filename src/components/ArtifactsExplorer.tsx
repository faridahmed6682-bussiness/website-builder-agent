import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { projectDirStem } from '../lib/projectStem';
import {
  FileCode,
  FileJson,
  FileText,
  Folder,
  FolderOpen,
  ChevronRight,
  ChevronDown,
  Search,
  ChevronsLeft,
  ChevronsRight,
  FolderArchive,
  Download,
  Copy,
  Check,
  Pencil,
  Save,
  X,
  AlertTriangle,
  AlertCircle,
  History,
  Flag,
  RotateCcw,
  RefreshCw,
  WrapText,
  Code2,
  Lock,
  FileType,
  Braces,
} from 'lucide-react';
import { cn } from '../lib/utils';
import { getFileExtension, renderHighlightedLine } from '../lib/codeSyntax';
import type { CheckpointHistoryEntry } from '../lib/db';
import { parseJsonSafe } from './SecretsModal';
import { shouldRetrySynthesizedDir } from '../lib/previewOpen';

export interface ExplorerProjectVersion {
  id: string;
  createdAt: number;
  label: string;
  files: number;
  sizeBytes: number;
}

interface DirItem {
  name: string;
  type: 'directory' | 'file';
  path: string;
}

interface ArtifactsExplorerProps {
  currentSessionId: string | null;
  selectedArtifact: string;
  onSelectArtifact: (filePath: string, opts?: { skipDirtyConfirm?: boolean }) => boolean | void;
  artifactContent: string | null;
  artifactLoaded: boolean;
  isEditingArtifact: boolean;
  onStartEditingArtifact: () => void;
  onCancelEditingArtifact: () => void;
  editedArtifactContent: string;
  onChangeEditedArtifactContent: (val: string) => void;
  onSaveArtifact: () => Promise<void>;
  artifactSaveStatus: 'idle' | 'saving' | 'saved' | 'error';
  artifactSaveError: string | null;
  copiedCode: boolean;
  onCopyCode: () => void;
  currentSessionHtml: string | null;
  modifiedFiles: string[];
  projectFilePaths: string[];
  isReactProject: boolean;
  onDownloadZip: () => void;
  versions: ExplorerProjectVersion[];
  versionsLoading: boolean;
  restoringVersionId: string | null;
  versionNotice: string | null;
  onRefreshVersions: () => void;
  onRestoreVersion: (v: ExplorerProjectVersion) => void;
  checkpointHistory: CheckpointHistoryEntry[];
  checkpointHistoryLoading: boolean;
  onRefreshCheckpointHistory: () => void;
  onRestoreHistoryEntry: (entry: CheckpointHistoryEntry) => void;
  onDeleteHistoryEntry: (entry: CheckpointHistoryEntry) => void;
  /** CLI-L3: refresh the parent's "Active build" file list too — it
      comes from loadProjectFiles, not from the directory trees below. */
  onRefreshProjectFiles?: () => void;
  projectFilesContent?: Record<string, string>;
  onProjectFileUpdated?: (filePath: string, content: string) => void;
  artifactBinary?: boolean;
  artifactConflict?: boolean;
  /** Pass2 B26-M12: base-based dirty (not vs displayed content). */
  isArtifactDirty?: boolean;
  /** Pass2 B26-M14: shared file-operation lock. */
  fileOperationBusy?: boolean;
}

const BINARY_EXTENSIONS = new Set(['png','jpg','jpeg','gif','webp','ico','bmp','avif','woff','woff2','ttf','otf','eot','zip','gz','tar','pdf','mp3','mp4','wav','ogg','webm','exe','dll','so','dylib','bin','wasm']);
export function isBinaryFileName(name: string): boolean {
  const ext = name.toLowerCase().split('.').pop() || '';
  return BINARY_EXTENSIONS.has(ext);
}

const HIDDEN_WORKSPACE_NAMES = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-server',
  'data',
  'coverage',
  '.next',
  '.cache',
]);

const PROTECTED_WRITE_PATHS = new Set([
  'server.ts',
  'vite.config.ts',
  'tsconfig.json',
  'package.json',
  'package-lock.json',
]);

// Artifacts-explorer scope (2026-12-05): the "সব ফাইল" (All files) view
// shows ONLY the user's own projects — never the site's own source
// (server/, src/, package.json, .github, docs, ...). The explorer's
// workspace root is projects/, not the server working directory, and
// every explorer call carries `explorer: true` so the server confines
// it to projects/ too (see server.ts isExplorerScopedRequest).
const EXPLORER_PROJECTS_ROOT = 'projects';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function normalizeRelPath(p: string): string {
  // Audit follow-up L3 (2026-12-05): the old version stripped only a
  // leading './' and '/', so 'projects/../server.ts' passed the UI
  // gate in handleOpenFile. Resolve '.' and '..' segments lexically —
  // a '..' that would climb above the root is dropped, so
  // 'projects/../server.ts' becomes 'server.ts' and the projects/-
  // only gate refuses it. Legitimate explorer paths never contain
  // '..'; a '..' that stays inside projects/ (e.g.
  // 'projects/a/../b/index.html') still resolves to a projects/ path.
  const out: string[] = [];
  for (const part of p.replace(/\\/g, '/').replace(/^\/+/, '').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join('/');
}

function formatHistoryDate(ts: number): string {
  // Pass2 B26-L8: never render Invalid Date / 1970.
  if (!Number.isFinite(ts) || ts < 946_684_800_000) return 'তারিখ অজানা';
  return new Date(ts).toLocaleString('bn-BD', {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  });
}

function sortDirItems(items: DirItem[]): DirItem[] {
  return [...items]
    .filter((item) => !HIDDEN_WORKSPACE_NAMES.has(item.name))
    .sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

function FileIcon({ fileName, className }: { fileName: string; className?: string }) {
  const ext = getFileExtension(fileName);
  const lower = fileName.toLowerCase();

  if (ext === 'json' || ext === 'webmanifest' || ext === 'jsonc') {
    return <Braces className={cn('w-3.5 h-3.5 text-amber-400 shrink-0', className)} />;
  }
  if (ext === 'ts' || ext === 'tsx') {
    return <FileCode className={cn('w-3.5 h-3.5 text-sky-400 shrink-0', className)} />;
  }
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs') {
    return <FileCode className={cn('w-3.5 h-3.5 text-yellow-400 shrink-0', className)} />;
  }
  if (ext === 'css' || ext === 'scss') {
    return <FileType className={cn('w-3.5 h-3.5 text-pink-400 shrink-0', className)} />;
  }
  if (ext === 'html' || ext === 'htm') {
    return <Code2 className={cn('w-3.5 h-3.5 text-orange-400 shrink-0', className)} />;
  }
  if (ext === 'md' || lower === 'license' || ext === 'txt' || ext === 'yaml' || ext === 'yml') {
    return <FileText className={cn('w-3.5 h-3.5 text-slate-400 shrink-0', className)} />;
  }
  if (ext === 'lock') {
    return <FileJson className={cn('w-3.5 h-3.5 text-slate-400 shrink-0', className)} />;
  }
  return <FileText className={cn('w-3.5 h-3.5 text-slate-400 shrink-0', className)} />;
}

export const ArtifactsExplorer: React.FC<ArtifactsExplorerProps> = ({
  currentSessionId,
  selectedArtifact,
  onSelectArtifact,
  artifactContent,
  artifactLoaded,
  isEditingArtifact,
  onStartEditingArtifact,
  onCancelEditingArtifact,
  editedArtifactContent,
  onChangeEditedArtifactContent,
  onSaveArtifact,
  artifactSaveStatus,
  artifactSaveError,
  copiedCode: _copiedCode,
  onCopyCode: _onCopyCode,
  currentSessionHtml,
  modifiedFiles,
  projectFilePaths,
  isReactProject,
  onDownloadZip,
  versions,
  versionsLoading,
  restoringVersionId,
  versionNotice,
  onRefreshVersions,
  onRestoreVersion,
  checkpointHistory,
  checkpointHistoryLoading,
  onRefreshCheckpointHistory,
  onRestoreHistoryEntry,
  onDeleteHistoryEntry,
  onRefreshProjectFiles,
  projectFilesContent,
  onProjectFileUpdated,
  artifactBinary = false,
  artifactConflict = false,
  isArtifactDirty = false,
  fileOperationBusy = false,
}) => {
  void onProjectFileUpdated; void _copiedCode; void _onCopyCode;
  // A26-M1: explorer-owned copied state (parent's copied session HTML).
  const [fileCopied, setFileCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyCurrentFile = async () => {
    if (artifactBinary || isBinaryFileName(selectedArtifact)) {
      setExportNotice('বাইনারি ফাইল টেক্সট হিসেবে কপি করা যাবে না — ডাউনলোড করুন।');
      return;
    }
    const contentToCopy = currentExportContent();
    if (contentToCopy === null) { setExportNotice('ফাইলটি এখনো লোড হয়নি — লোড হলে কপি করুন।'); return; }
    if (!navigator.clipboard?.writeText) { setExportNotice('ক্লিপবোর্ড পাওয়া যায়নি — ফাইল ডাউনলোড করে নিন।'); return; }
    try {
      await navigator.clipboard.writeText(contentToCopy);
      setFileCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => { setFileCopied(false); }, 2000);
    } catch {
      setExportNotice('কপি করা যায়নি — আবার চেষ্টা করুন।');
    }
  };
  const [subView, setSubView] = useState<'code' | 'history'>('code');
  const [explorerOpen, setExplorerOpen] = useState(true);
  const [explorerScope, setExplorerScope] = useState<'session' | 'workspace'>('session');
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [globMatches, setGlobMatches] = useState<string[] | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const [wordWrap, setWordWrap] = useState(false);

  const [dirCache, setDirCache] = useState<Record<string, DirItem[] | undefined>>({});
  const dirCacheRef = useRef(dirCache);
  dirCacheRef.current = dirCache;
  // Pass3 C26-H1: synthesized listing timestamps (retry throttle).
  const synthesizedAtRef = useRef<Map<string, number>>(new Map());
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean | undefined>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean | undefined>>({ [EXPLORER_PROJECTS_ROOT]: true });
  const [treeError, setTreeError] = useState<string | null>(null);
  // R2-P2-S25-L14: per-directory load errors (not just the root) and a
  // generation guard so a slow fetch for session A cannot bleed into B.
  const [dirErrors, setDirErrors] = useState<Record<string, string | undefined>>({});
  const fetchGenRef = useRef(0);
  const dirSeqRef = useRef<Record<string, number>>({});
  const [searchError, setSearchError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [showAllLines, setShowAllLines] = useState(false);
  const exportButtonRef = useRef<HTMLButtonElement>(null);

  const [openTabs, setOpenTabs] = useState<string[]>(() => [selectedArtifact]);

  const gutterRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const sessionDirPrefix = currentSessionId ? `projects/${projectDirStem(currentSessionId)}` : null;

  const modifiedSet = useMemo(() => {
    const s = new Set<string>();
    for (const f of modifiedFiles) s.add(normalizeRelPath(f));
    return s;
  }, [modifiedFiles]);

  const sessionFiles = useMemo(() => {
    const fromContent = projectFilesContent
      ? Object.keys(projectFilesContent).map((k) => {
          const cleanK = k.replace(/^\/+/, '');
          return sessionDirPrefix ? `${sessionDirPrefix}/${cleanK}` : cleanK;
        })
      : [];
    const merged = Array.from(
      new Set([
        ...projectFilePaths.map(normalizeRelPath),
        ...modifiedFiles.map(normalizeRelPath),
        ...fromContent.map(normalizeRelPath),
      ])
    );
    return merged
      .filter((fp) => {
        if (!fp || !sessionDirPrefix) return false;
        // A26-L5: only this session's files; bare/legacy duplicates
        // and hidden dirs (node_modules/dist/.git) never list here.
        if (fp.split('/').some((seg) => HIDDEN_WORKSPACE_NAMES.has(seg))) return false;
        return fp.startsWith(`${sessionDirPrefix}/`);
      })
      .sort((a, b) => a.localeCompare(b));
  }, [projectFilePaths, modifiedFiles, sessionDirPrefix, projectFilesContent]);

  // Reset explorer state whenever switching sessions so another session's
  // open tabs, directory cache, or workspace view never bleed across chats.
  useEffect(() => {
    fetchGenRef.current += 1;
    setDirErrors({});
    setShowAllLines(false);
    const defaultTab = currentSessionId
      ? normalizeRelPath(`projects/${projectDirStem(currentSessionId)}/index.html`)
      : '';
    setOpenTabs(defaultTab ? [defaultTab] : []);
    setExplorerScope('session');
    setDirCache({});
    synthesizedAtRef.current.clear();
    setExpandedDirs(currentSessionId ? { [`projects/${projectDirStem(currentSessionId)}`]: true } : {});
    setGlobMatches(null);
    setSearchQuery('');
    setTreeError(null);
    setSubView('code');
    setSearchOpen(false);
    setExportMenuOpen(false);
    setExplorerOpen(true);
    setFileCopied(false);
  }, [currentSessionId]);

  useEffect(() => { setShowAllLines(false); setExportNotice(null); }, [selectedArtifact]);

  // Keep selectedArtifact inside openTabs when changed externally
  useEffect(() => {
    if (!selectedArtifact) return;
    const normalized = normalizeRelPath(selectedArtifact);
    if (
      explorerScope === 'session' &&
      currentSessionId &&
      normalized.startsWith('projects/') &&
      !normalized.startsWith(`projects/${projectDirStem(currentSessionId)}/`) &&
      normalized !== 'projects/index.html'
    ) {
      return;
    }
    setOpenTabs((prev) => {
      if (prev.includes(normalized)) return prev;
      return [...prev.slice(-7), normalized];
    });
  }, [selectedArtifact, explorerScope, currentSessionId]);

  const fetchDir = useCallback(async (dirPath: string, force = false) => {
    const key = dirPath === '' ? EXPLORER_PROJECTS_ROOT : normalizeRelPath(dirPath) || EXPLORER_PROJECTS_ROOT;
    // Pass3 C26-H1: synthesized listings satisfy the cache until an
    // explicit refresh / 30s retry interval — the old retry-on-revisit
    // plus dirCache-in-deps was an unbounded request loop.
    if (!force && key in dirCacheRef.current
      && !shouldRetrySynthesizedDir(synthesizedAtRef.current.get(key), Date.now(), force)) return;
    if (!currentSessionId) return; // Pass3 C26-M4
    const gen = fetchGenRef.current;
    const seq = (dirSeqRef.current[key] = (dirSeqRef.current[key] ?? 0) + 1);
    const isCurrent = (): boolean => fetchGenRef.current === gen && dirSeqRef.current[key] === seq;
    setLoadingDirs((prev) => ({ ...prev, [key]: true }));
    if (key === EXPLORER_PROJECTS_ROOT || key === sessionDirPrefix) setTreeError(null);
    const synthesize = (): boolean => {
      if (!(sessionFiles.length > 0 && sessionDirPrefix && (key === sessionDirPrefix || key.startsWith(`${sessionDirPrefix}/`)))) return false;
      const synthesizedMap = new Map<string, DirItem>();
      const prefix = `${key}/`;
      for (const fp of sessionFiles) {
        if (!fp.startsWith(prefix)) continue;
        const rest = fp.slice(prefix.length);
        const segs = rest.split('/');
        if (segs.length > 1) {
          const dirName = segs[0];
          const dirPath2 = `${prefix}${dirName}`;
          if (!synthesizedMap.has(dirPath2)) synthesizedMap.set(dirPath2, { name: dirName, type: 'directory', path: dirPath2 });
        } else if (segs.length === 1 && segs[0]) {
          synthesizedMap.set(fp, { name: segs[0], type: 'file', path: fp });
        }
      }
      if (synthesizedMap.size === 0) return false;
      synthesizedAtRef.current.set(key, Date.now());
      setDirCache((prev) => ({ ...prev, [key]: sortDirItems(Array.from(synthesizedMap.values())) }));
      return true;
    };
    try {
      const res = await fetch('/api/tools/list-dir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dirPath: key, explorer: true }),
        signal: AbortSignal.timeout(20_000),
      });
      const data: unknown = await parseJsonSafe(res);
      if (!isCurrent()) return;
      // R2-P2-S25-L14: synthesize from sessionFiles ONLY on fetch
      // failure — a confirmed-empty listing stays empty (deleted files
      // must not resurrect).
      if (!res.ok || !isRecord(data) || !Array.isArray(data.items)) {
        if (synthesize()) return;
        const msg = 'Failed to load files';
        if (key === EXPLORER_PROJECTS_ROOT) setTreeError(msg);
        setDirErrors((prev) => ({ ...prev, [key]: msg }));
        return;
      }
      const parsed: DirItem[] = [];
      for (const rawItem of data.items) {
        if (!isRecord(rawItem)) continue;
        if (typeof rawItem.name === 'string'
          && (rawItem.type === 'directory' || rawItem.type === 'file')
          && typeof rawItem.path === 'string') {
          parsed.push({ name: rawItem.name, type: rawItem.type, path: normalizeRelPath(rawItem.path) });
        }
      }
      synthesizedAtRef.current.delete(key);
      setDirErrors((prev) => ({ ...prev, [key]: undefined }));
      setDirCache((prev) => ({ ...prev, [key]: sortDirItems(parsed) }));
    } catch {
      if (!isCurrent()) return;
      if (synthesize()) return;
      const msg = 'Failed to load files';
      if (key === EXPLORER_PROJECTS_ROOT) setTreeError(msg);
      setDirErrors((prev) => ({ ...prev, [key]: msg }));
    } finally {
      if (isCurrent()) setLoadingDirs((prev) => ({ ...prev, [key]: false }));
    }
  }, [currentSessionId, sessionDirPrefix, sessionFiles]);

  // Load either only the active session folder (default) or the projects/
  // root when toggled — never the server working directory, so the site's
  // own source can never appear in "সব ফাইল".
  useEffect(() => {
    if (explorerScope === 'workspace') {
      void fetchDir(EXPLORER_PROJECTS_ROOT);
      if (sessionDirPrefix && sessionFiles.length > 0) {
        setExpandedDirs((prev) => ({ ...prev, [EXPLORER_PROJECTS_ROOT]: true, [sessionDirPrefix]: true }));
        void fetchDir(sessionDirPrefix);
      }
      return;
    }
    if (sessionDirPrefix && sessionFiles.length > 0) {
      setExpandedDirs((prev) => ({ ...prev, [sessionDirPrefix]: true }));
      void fetchDir(sessionDirPrefix);
    }
  }, [explorerScope, sessionDirPrefix, sessionFiles.length, fetchDir]);

  // A26-M3: agent create/delete, restore, save change sessionFiles —
  // refetch expanded dirs so the tree never resurrects deleted files.
  const sessionFilesSig = sessionFiles.join('|');
  const prevSessionFilesSigRef = useRef(sessionFilesSig);
  useEffect(() => {
    if (prevSessionFilesSigRef.current === sessionFilesSig) return;
    prevSessionFilesSigRef.current = sessionFilesSig;
    for (const d of Object.keys(expandedDirs)) {
      if (expandedDirs[d]) void fetchDir(d, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionFilesSig]);

  // Debounced file search via /api/tools/glob (projects/ only — see below)
  useEffect(() => {
    const q = searchQuery.trim();
    if (!searchOpen || !q) {
      setGlobMatches(null);
      setSearchLoading(false);
      return;
    }
    // Pass3 C26-L8: a query of only stripped chars must not become
    // pattern '**' matching everything.
    if (!q.replace(/[*?\\[\]{}/]/g, '').trim()) {
      setGlobMatches([]);
      setSearchLoading(false);
      setSearchError('খুঁজতে অক্ষর লিখুন।');
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const searchTimeout = setTimeout(() => { controller.abort(); }, 20_000);
    setSearchLoading(true);
    const timer = setTimeout(() => {
      const safePattern = `*${q.slice(0, 100).replace(/[*?\\[\]{}/]/g, '')}*`;
      fetch('/api/tools/glob', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pattern: safePattern, explorer: true }),
        signal: controller.signal,
      })
        .then(async (res) => ({ res, data: await parseJsonSafe(res) }))
        .then(({ res, data }) => {
          if (cancelled) return;
          if (!res.ok || !isRecord(data) || !Array.isArray(data.files)) {
            setSearchError('Server search unavailable — showing local matches only.');
            setGlobMatches(sessionFiles.filter((f) => f.toLowerCase().includes(q.toLowerCase())).slice(0, 60));
            return;
          }
          setSearchError(null);
          const files = isRecord(data) && Array.isArray(data.files)
            ? data.files
                .filter((f): f is string => typeof f === 'string')
                .map(normalizeRelPath)
                .filter((f) => {
                  const segs = f.split('/');
                  if (segs.some((s) => HIDDEN_WORKSPACE_NAMES.has(s))) return false;
                  if (explorerScope === 'session') {
                    return Boolean(sessionDirPrefix && f.startsWith(`${sessionDirPrefix}/`));
                  }
                  // "সব ফাইল" searches the user's projects only — the
                  // site's own source is never a search hit.
                  return f.startsWith('projects/');
                })
            : [];
          const combined = Array.from(
            new Set([
              ...sessionFiles.filter((f) => f.toLowerCase().includes(q.toLowerCase())),
              ...files,
            ])
          ).slice(0, 60);
          setGlobMatches(combined);
        })
        .catch(() => {
          if (!cancelled) {
            setSearchError('Server search unavailable — showing local matches only.');
            setGlobMatches(
              sessionFiles.filter((f) => f.toLowerCase().includes(q.toLowerCase())).slice(0, 60)
            );
          }
        })
        .finally(() => {
          if (!cancelled) setSearchLoading(false);
        });
    }, 220);

    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
      clearTimeout(searchTimeout);
    };
  }, [searchOpen, searchQuery, sessionFiles, explorerScope, sessionDirPrefix]);

  const handleToggleDir = (dirPath: string) => {
    const isExpanded = expandedDirs[dirPath] === true;
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: !isExpanded }));
    if (!isExpanded) {
      void fetchDir(dirPath);
    }
  };

  const handleOpenFile = (filePath: string) => {
    if (!currentSessionId) return; // Pass3 C26-M4
    const normalized = normalizeRelPath(filePath);
    // Explorer scope: only the user's project files may be opened. The
    // tree/search can only yield projects/ paths, but a stale tab or a
    // crafted path must not open the site's own source either. Session
    // files listed as bare relative paths (legacy) stay openable; the
    // server's explorer guard on file-read is the second layer.
    if (!normalized.startsWith('projects/') && !sessionFiles.includes(normalized)) return;
    setSubView('code');
    onSelectArtifact(normalized);
  };

  const handleCloseTab = (e: React.MouseEvent, tabPath: string) => {
    e.stopPropagation();
    if (openTabs.length <= 1) return;
    const idx = openTabs.indexOf(tabPath);
    const nextTabs = openTabs.filter((t) => t !== tabPath);
    if (normalizeRelPath(selectedArtifact) === tabPath) {
      // A26-L1: confirm BEFORE mutating tabs; cancelling keeps the
      // open file's tab.
      if (isArtifactDirty
        && !window.confirm('সংরক্ষণ না করা পরিবর্তন আছে — ট্যাব বন্ধ করলে খসড়া হিসেবে থেকে যাবে। তবু বন্ধ করবেন?')) {
        return;
      }
      const nextTarget = nextTabs[Math.max(0, idx - 1)] || nextTabs[0];
      if (nextTarget) onSelectArtifact(nextTarget, { skipDirtyConfirm: true });
      // Pass3 C26-L8: focus follows to the next tab, not body.
      if (nextTarget) {
        requestAnimationFrame(() => {
          document.querySelector<HTMLElement>(`[data-tab-path="${CSS.escape(nextTarget)}"]`)?.focus();
        });
      }
    } else {
      const focusTarget = nextTabs[Math.min(idx, nextTabs.length - 1)];
      if (focusTarget) {
        requestAnimationFrame(() => {
          document.querySelector<HTMLElement>(`[data-tab-path="${CSS.escape(focusTarget)}"]`)?.focus();
        });
      }
    }
    setOpenTabs(nextTabs);
  };

  const handleRefreshAll = () => {
    const defaultRoot = explorerScope === 'workspace' ? EXPLORER_PROJECTS_ROOT : sessionDirPrefix;
    const dirsToRefresh = Object.keys(expandedDirs).filter((k) => expandedDirs[k]);
    if (defaultRoot && !dirsToRefresh.includes(defaultRoot)) dirsToRefresh.unshift(defaultRoot);
    for (const d of dirsToRefresh) {
      void fetchDir(d, true);
    }
    // CLI-L3: Refresh must also refresh the "Active build" list, which
    // comes from the parent's loadProjectFiles — files created on disk
    // since the last poll otherwise never appear until the next turn.
    onRefreshProjectFiles?.();
    onSelectArtifact(selectedArtifact);
  };

  // R2-P2-S25-M7: export exactly the selected file — edited content
  // while editing, its loaded content otherwise, session HTML ONLY for
  // the session index, and '' is a legitimately empty file.
  const currentExportContent = (): string | null => {
    if (isEditingArtifact) return editedArtifactContent;
    // Pass3 C26-M5: placeholders/errors are not the file.
    if (artifactContent !== null) return artifactLoaded ? artifactContent : null;
    const sel = normalizeRelPath(selectedArtifact);
    const isSessionIndex = sessionDirPrefix !== null && sel === `${sessionDirPrefix}/index.html`;
    return isSessionIndex ? currentSessionHtml : null;
  };
  const handleDownloadCurrentFile = () => {
    if (!currentSessionId) { setExportNotice('আগে একটি চ্যাট শুরু করুন।'); return; }
    // A26-H4: binary downloads come from disk, never decoded text.
    if (artifactBinary || isBinaryFileName(selectedArtifact)) {
      const a = document.createElement('a');
      a.href = `/${normalizeRelPath(selectedArtifact).split('/').map(encodeURIComponent).join('/')}`;
      a.download = selectedArtifact.split('/').pop() || 'file';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setExportMenuOpen(false);
      return;
    }
    const content = currentExportContent();
    if (content === null) {
      setExportNotice('ফাইলটি এখনো লোড হয়নি — লোড হলে ডাউনলোড করুন।');
      return;
    }
    setExportNotice(null);
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = selectedArtifact.split('/').pop() || 'file.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    // S25 L7: revoking the blob URL synchronously after click() can
    // cancel the download before the browser has started fetching it
    // (notably Firefox). Delay the revoke, like the LiveBrowserPanel
    // PDF download does (5 s there).
    setTimeout(() => { URL.revokeObjectURL(url); }, 5000);
    setExportMenuOpen(false);
  };

  const normalizedSelected = normalizeRelPath(selectedArtifact);
  const selectedFileName = normalizedSelected.split('/').pop() || normalizedSelected;
  const selectedExt = getFileExtension(normalizedSelected);
  const isProtectedWritePath = !normalizedSelected.startsWith('projects/') && PROTECTED_WRITE_PATHS.has(normalizedSelected.split('/').pop() || ''); // project package.json/vite.config are editable by design

  // Pass2 B26-M13: session HTML only for THIS session's index.
  const displayText =
    artifactContent !== null
      ? artifactContent
      : sessionDirPrefix !== null && normalizedSelected === `${sessionDirPrefix}/index.html` && currentSessionHtml
        ? currentSessionHtml
        : normalizedSelected
          ? `// ${normalizedSelected}\n// Select a file from the File explorer to inspect code`
          : '// এখনো কোনো সেশন নেই — চ্যাটে ওয়েবসাইট বানাতে বলুন, তারপর এখানে ফাইল দেখা যাবে।';

  const codeLines = useMemo(() => {
    const split = displayText.split('\n');
    return split.length > 0 ? split : [''];
  }, [displayText]);

  const editLinesCount = useMemo(() => {
    let count = 1;
    for (let i = 0; i < editedArtifactContent.length; i += 1) {
      if (editedArtifactContent.charCodeAt(i) === 10) count += 1;
    }
    return count;
  }, [editedArtifactContent]);

  const renderTreeNodes = (dirPath: string, depth: number, visited: ReadonlySet<string> = new Set()): React.ReactNode => {
    // Pass3 C26-L8: depth cap + cycle guard on server-supplied paths.
    if (depth > 12 || visited.has(dirPath)) {
      return <div className="py-1 text-[11px] text-slate-500" style={{ paddingLeft: `${String(depth * 14 + 24)}px` }}>…</div>;
    }
    const items = dirCache[dirPath]?.slice(0, 500);
    const isLoading = loadingDirs[dirPath] === true;

    if (isLoading && !items) {
      return (
        <div
          className="py-1 text-[11px] text-slate-500 font-mono"
          style={{ paddingLeft: `${String(depth * 14 + 24)}px` }}
        >
          Loading…
        </div>
      );
    }
    if (!items || items.length === 0) {
      if (dirErrors[dirPath]) {
        return (
          <div className="py-1 text-[11px] text-rose-400" style={{ paddingLeft: `${String(depth * 14 + 24)}px` }}>
            {dirErrors[dirPath]} — tap refresh to retry
          </div>
        );
      }
      return depth > 0 ? (
        <div
          className="py-1 text-[11px] text-slate-600 italic"
          style={{ paddingLeft: `${String(depth * 14 + 24)}px` }}
        >
          Empty
        </div>
      ) : null;
    }

    return items.map((item) => {
      if (item.type === 'directory') {
        const isOpen = expandedDirs[item.path] === true;
        return (
          <div key={item.path}>
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => { handleToggleDir(item.path); }}
              className="w-full flex items-center gap-1.5 py-1.5 pr-2 text-left text-[12px] text-[#e3e3e3] hover:bg-[#23252a] rounded-md transition-colors cursor-pointer"
              style={{ paddingLeft: `${String(depth * 14 + 8)}px` }}
            >
              {isOpen ? (
                <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              )}
              {isOpen ? (
                <FolderOpen className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              ) : (
                <Folder className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              )}
              <span className="truncate font-normal">{item.name}</span>
            </button>
            {isOpen && <div>{renderTreeNodes(item.path, depth + 1, new Set([...visited, dirPath]))}</div>}
          </div>
        );
      }

      const isActive = normalizedSelected === item.path;
      const isModified = modifiedSet.has(item.path);
      return (
        <button
          key={item.path}
          type="button"
          aria-current={isActive ? 'true' : undefined}
          onClick={() => { handleOpenFile(item.path); }}
          title={item.path}
          className={cn(
            'w-full flex items-center justify-between gap-1.5 py-1.5 pr-2 text-left text-[12px] rounded-md transition-colors cursor-pointer',
            isActive
              ? 'bg-[#2c2f36] text-white font-medium'
              : 'text-[#c4c7c5] hover:bg-[#23252a] hover:text-white'
          )}
          style={{ paddingLeft: `${String(depth * 14 + 20)}px` }}
        >
          <span className="flex items-center gap-1.5 min-w-0">
            {isModified ? (
              <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            ) : (
              <FileIcon fileName={item.name} />
            )}
            <span className={cn('truncate', isModified && !isActive && 'text-amber-200')}>
              {item.name}
            </span>
          </span>
        </button>
      );
    });
  };

  // Pass3 C26-M4: no session = empty state only (no scope toggle,
  // search, export, or other projects' filenames).
  if (!currentSessionId) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center h-full bg-[#18191b] text-slate-300 px-6 text-center gap-2">
        <p className="text-sm font-semibold">এখনো কোনো সেশন নেই</p>
        <p className="text-xs text-slate-400 leading-relaxed">চ্যাটে ওয়েবসাইট বা অ্যাপ বানাতে বলুন — তারপর এখানে শুধু এই সেশনের ফাইল দেখা যাবে।</p>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col h-full bg-[#18191b] overflow-hidden text-slate-200">
      {/* Top IDE Bar matching Google AI Studio Code View */}
      <div className="h-11 border-b border-[#2a2b30] px-3 sm:px-4 bg-[#18191b] flex items-center justify-between gap-2 flex-shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <div role="tablist" aria-label="Artifacts view" className="flex items-center bg-[#111214] p-0.5 rounded-lg border border-[#2a2b30]">
            <button
              type="button"
              role="tab"
              aria-selected={subView === 'code'}
              onClick={() => { setSubView('code'); }}
              className={cn(
                'flex items-center gap-1.5 px-2.5 min-h-10 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0',
                subView === 'code'
                  ? 'bg-[#2b2d33] text-white'
                  : 'text-slate-400 hover:text-slate-200'
              )}
            >
              <Code2 className="w-3.5 h-3.5" />
              <span>কোড</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subView === 'history'}
              onClick={() => { setSubView('history'); }}
              className={cn(
                'flex items-center gap-1.5 px-2.5 min-h-10 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0',
                subView === 'history'
                  ? 'bg-[#2b2d33] text-white'
                  : 'text-slate-400 hover:text-slate-200'
              )}
            >
              <History className="w-3.5 h-3.5" />
              <span>ইতিহাস</span>
              {(versions.length + checkpointHistory.length) > 0 && (
                <span className="text-[11px] text-slate-400 tabular-nums">
                  · {versions.length + checkpointHistory.length}
                </span>
              )}
            </button>
          </div>
          {isReactProject && (
            <span className="hidden md:inline text-xs text-slate-400 whitespace-nowrap truncate">
              · React + TypeScript
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 relative shrink-0">
          <button
            type="button"
            onClick={handleRefreshAll}
            className="p-1.5 text-slate-400 hover:text-white hover:bg-[#26282d] rounded-lg transition-colors cursor-pointer"
            title="Refresh project files"
            aria-label="Refresh project files"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>

          <button
            ref={exportButtonRef}
            type="button"
            onClick={() => { setExportMenuOpen((v) => !v); }}
            aria-expanded={exportMenuOpen}
            aria-haspopup="menu"
            onKeyDown={(e) => { if (e.key === 'Escape') setExportMenuOpen(false); }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-200 hover:bg-[#26282d] border border-[#2a2b30] transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <span>রপ্তানি</span>
            <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
          </button>

          {exportMenuOpen && (
            <>
              <div
                aria-hidden="true"
                onClick={() => { setExportMenuOpen(false); exportButtonRef.current?.focus(); }}
                className="fixed inset-0 z-40 cursor-default"
              />
              <div role="menu" onKeyDown={(e) => { if (e.key === 'Escape') { setExportMenuOpen(false); exportButtonRef.current?.focus(); } }} className="absolute right-0 top-full mt-1.5 w-52 bg-[#1f2024] border border-[#32343a] rounded-xl p-1.5 shadow-2xl z-50">
                <button
                  type="button"
                  onClick={() => {
                    setExportMenuOpen(false);
                    onDownloadZip();
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs text-slate-200 hover:bg-[#2c2f36] text-left cursor-pointer"
                >
                  <FolderArchive className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                  <span>Download All (ZIP)</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadCurrentFile}
                  className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs text-slate-200 hover:bg-[#2c2f36] text-left cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span className="truncate">Download {selectedFileName}</span>
                </button>
                <button
                  type="button"
                  onClick={() => { void copyCurrentFile().then(() => { setExportMenuOpen(false); }); }}
                  className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs text-slate-200 hover:bg-[#2c2f36] text-left cursor-pointer"
                >
                  {fileCopied ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  ) : (
                    <Copy className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  )}
                  <span>{fileCopied ? 'Copied Code' : 'Copy Current File'}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Main Content Area */}
      {subView === 'code' ? (
        <div className="flex-1 flex min-h-0 overflow-hidden">
          {/* Left Column: File Explorer (collapsible, works cleanly on mobile & desktop) */}
          {explorerOpen && (
            <aside className="w-[44%] min-w-[148px] max-w-[230px] sm:w-64 sm:max-w-none lg:w-72 border-r border-[#2a2b30] bg-[#18191b] flex flex-col min-h-0 flex-shrink-0">
              {/* File explorer header matching screenshot */}
              <div className="h-10 px-3 flex items-center justify-between border-b border-[#24252a] flex-shrink-0">
                <span className="text-xs font-medium text-[#e3e3e3] truncate">
                  File explorer
                </span>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setSearchOpen((v) => {
                        if (v) setSearchQuery('');
                        return !v;
                      });
                    }}
                    aria-pressed={searchOpen}
                    className={cn(
                      'p-1.5 rounded-md transition-colors cursor-pointer',
                      searchOpen
                        ? 'bg-[#2b2d33] text-white'
                        : 'text-slate-400 hover:text-white hover:bg-[#24252a]'
                    )}
                    title="Search files"
                    aria-label="Search files"
                  >
                    <Search className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => { setExplorerOpen(false); }}
                    className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-[#24252a] transition-colors cursor-pointer"
                    title="Collapse file explorer"
                    aria-label="Collapse file explorer"
                  >
                    <ChevronsLeft className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Scope Toggle: Current Session (default) vs All Projects */}
              <div className="px-2 py-1.5 border-b border-[#24252a] flex items-center gap-1 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    // Pass2 B26-L5: leaving "সব ফাইল" with a foreign
                    // file selected reselects this session's index.
                    if (sessionDirPrefix && normalizedSelected
                      && !normalizedSelected.startsWith(`${sessionDirPrefix}/`)) {
                      if (onSelectArtifact(`${sessionDirPrefix}/index.html`) === false) return;
                    }
                    setExplorerScope('session');
                  }}
                  className={cn(
                    'flex-1 min-h-10 px-2 rounded-md text-[11px] font-medium transition-colors cursor-pointer truncate',
                    explorerScope === 'session'
                      ? 'bg-[#2b2d33] text-white'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-[#23252a]'
                  )}
                >
                  এই সেশন
                </button>
                <button
                  type="button"
                  onClick={() => { setExplorerScope('workspace'); }}
                  className={cn(
                    'flex-1 min-h-10 px-2 rounded-md text-[11px] font-medium transition-colors cursor-pointer truncate',
                    explorerScope === 'workspace'
                      ? 'bg-[#2b2d33] text-white'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-[#23252a]'
                  )}
                >
                  সব ফাইল
                </button>
              </div>

              {/* Search input */}
              {searchOpen && (
                <div className="p-2 border-b border-[#24252a] flex-shrink-0">
                  <div className="flex items-center gap-1.5 bg-[#111214] border border-[#2f3137] rounded-lg px-2 py-1">
                    <Search className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                    <input
                      type="text"
                      value={searchQuery}
                      maxLength={100}
                      onChange={(e) => { setSearchQuery(e.target.value); }}
                      placeholder="Filter files…"
                      autoFocus
                      className="w-full bg-transparent text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none min-w-0"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => { setSearchQuery(''); }}
                        className="p-1.5 text-slate-500 hover:text-slate-200 cursor-pointer"
                        aria-label="Clear search"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Explorer scrollable tree */}
              <div className="flex-1 overflow-y-auto px-1.5 py-2 space-y-0.5">
                {searchOpen && searchQuery.trim() ? (
                  <>
                  {searchError && <p className="px-2 py-1 text-[11px] text-amber-400">{searchError}</p>}
                  {searchLoading ? (
                    <p className="px-2 py-2 text-xs text-slate-500">Searching…</p>
                  ) : !globMatches || globMatches.length === 0 ? (
                    <p className="px-2 py-2 text-xs text-slate-500">মিলে যাওয়া ফাইল নেই</p>
                  ) : (
                    globMatches.map((fp) => {
                      const fileName = fp.split('/').pop() || fp;
                      const isActive = normalizedSelected === fp;
                      const isModified = modifiedSet.has(fp);
                      return (
                        <button
                          key={fp}
                          type="button"
                          onClick={() => { handleOpenFile(fp); }}
                          className={cn(
                            'w-full text-left px-2 py-1.5 rounded-md transition-colors cursor-pointer',
                            isActive
                              ? 'bg-[#2c2f36] text-white'
                              : 'text-[#c4c7c5] hover:bg-[#23252a]'
                          )}
                        >
                          <div className="flex items-center gap-1.5 text-xs">
                            {isModified ? (
                              <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                            ) : (
                              <FileIcon fileName={fileName} />
                            )}
                            <span className="truncate font-medium">{fileName}</span>
                          </div>
                          <div className="text-[10px] text-slate-500 truncate pl-5">{fp}</div>
                        </button>
                      );
                    })
                  )}
                  </>
                ) : explorerScope === 'session' ? (
                  <>
                    {/* Active Session Only (prevents cross-session / host workspace bleed) */}
                    {sessionFiles.length > 0 ? (
                      <>
                        <div className="pb-2 mb-1.5 border-b border-[#24252a]">
                          <div className="px-2 py-1 text-[11px] font-medium text-slate-400 flex items-center justify-between">
                            <span className="truncate">চলমান বিল্ড</span>
                            <span className="text-[10px] text-slate-500 tabular-nums">
                              {sessionFiles.length}
                            </span>
                          </div>
                          {sessionFiles.map((fp) => {
                            const fileName = fp.split('/').pop() || fp;
                            const isActive = normalizedSelected === fp;
                            const isModified = modifiedSet.has(fp);
                            const shortLabel = sessionDirPrefix && fp.startsWith(`${sessionDirPrefix}/`)
                              ? fp.slice(sessionDirPrefix.length + 1)
                              : fp;
                            return (
                              <button
                                key={`session-${fp}`}
                                type="button"
                                onClick={() => { handleOpenFile(fp); }}
                                title={fp}
                                className={cn(
                                  'w-full flex items-center gap-1.5 px-2 py-1.5 rounded-md text-left text-[12px] transition-colors cursor-pointer',
                                  isActive
                                    ? 'bg-[#2c2f36] text-white font-medium'
                                    : 'text-[#c4c7c5] hover:bg-[#23252a] hover:text-white'
                                )}
                              >
                                {isModified ? (
                                  <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                                ) : (
                                  <FileIcon fileName={fileName} />
                                )}
                                <span className="truncate">{shortLabel}</span>
                              </button>
                            );
                          })}
                        </div>
                        {sessionDirPrefix && dirCache[sessionDirPrefix] && (
                          <div className="pt-0.5">
                            <div className="px-2 py-1 text-[10px] uppercase tracking-wider text-slate-500">
                              Session Folder
                            </div>
                            {renderTreeNodes(sessionDirPrefix, 0)}
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="px-2 py-4 text-center space-y-2.5">
                        <p className="text-[11px] text-slate-400 leading-relaxed">
                          এই সেশনে এখনো কোনো প্রজেক্ট ফাইল তৈরি হয়নি।
                        </p>
                        <button
                          type="button"
                          onClick={() => { setExplorerScope('workspace'); }}
                          className="w-full py-1.5 px-2 rounded-lg bg-[#23252a] hover:bg-[#2c2f36] text-[11px] text-slate-300 transition-colors cursor-pointer"
                        >
                          সব প্রজেক্ট ফাইল দেখুন
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    {/* All Projects File Tree (explicit user toggle only) — projects/ only, never the site's own source */}
                    {treeError ? (
                      <div className="px-2 py-2 text-xs text-rose-400">{treeError}</div>
                    ) : (
                      renderTreeNodes(EXPLORER_PROJECTS_ROOT, 0)
                    )}
                  </>
                )}
              </div>
            </aside>
          )}

          {/* Right Column: File Tabs + Code Editor / Viewer */}
          <section role="tabpanel" id="artifact-panel" aria-label={normalizedSelected} className="flex-1 min-w-0 flex flex-col bg-[#131314] overflow-hidden">
            {/* Open File Tabs & Editor Controls */}
            <div className="h-10 border-b border-[#24252a] bg-[#18191b] px-2 flex items-center justify-between gap-2 flex-shrink-0">
              <div role="tablist" aria-label="Open files" className="flex items-center gap-1 min-w-0 overflow-x-auto [scrollbar-width:thin]">
                {!explorerOpen && (
                  <button
                    type="button"
                    onClick={() => { setExplorerOpen(true); }}
                    className="p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-[#24252a] transition-colors cursor-pointer shrink-0"
                    title="Show file explorer"
                    aria-label="Show file explorer"
                  >
                    <ChevronsRight className="w-4 h-4" />
                  </button>
                )}

                {openTabs.map((tabPath, tabIdx) => {
                  const tabName = tabPath.split('/').pop() || tabPath;
                  const isActive = normalizedSelected === tabPath;
                  return (
                    <div
                      key={tabPath}
                      className={cn(
                        'group inline-flex items-center gap-0.5 pl-2.5 pr-1 py-0.5 rounded-full text-xs transition-colors whitespace-nowrap shrink-0',
                        isActive ? 'bg-[#2b2d33] text-white font-medium' : 'text-slate-400 hover:text-slate-200 hover:bg-[#222428]'
                      )}
                    >
                      <button
                        type="button"
                        role="tab"
                        id={`artifact-tab-${tabIdx}`}
                        aria-controls="artifact-panel"
                        aria-selected={isActive}
                        tabIndex={isActive || (tabIdx === 0 && !openTabs.includes(normalizedSelected)) ? 0 : -1}
                        data-tab-path={tabPath}
                        onClick={() => { onSelectArtifact(tabPath); }}
                        onKeyDown={(e) => {
                          // R2-P2-S25-L15: arrow/Home/End tab keyboard nav.
                          let nextIdx: number | null = null;
                          if (e.key === 'ArrowRight') nextIdx = (tabIdx + 1) % openTabs.length;
                          else if (e.key === 'ArrowLeft') nextIdx = (tabIdx - 1 + openTabs.length) % openTabs.length;
                          else if (e.key === 'Home') nextIdx = 0;
                          else if (e.key === 'End') nextIdx = openTabs.length - 1;
                          if (nextIdx === null) return;
                          e.preventDefault();
                          const nextPath = openTabs[nextIdx];
                          if (onSelectArtifact(nextPath) === false) return;
                          requestAnimationFrame(() => {
                            document.querySelector<HTMLElement>(`[data-tab-path="${CSS.escape(nextPath)}"]`)?.focus();
                          });
                        }}
                        title={tabPath}
                        className="inline-flex items-center gap-1.5 py-0.5 cursor-pointer"
                      >
                        <FileIcon fileName={tabName} />
                        <span className="max-w-[140px] truncate">{tabName}</span>
                      </button>
                      {openTabs.length > 1 && (
                        <button
                          type="button"
                          onClick={(e) => { handleCloseTab(e, tabPath); }}
                          aria-label={`Close ${tabName}`}
                          className="p-1.5 rounded-full text-slate-500 hover:text-white hover:bg-slate-700/60 cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Editor action controls */}
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => { setWordWrap((w) => !w); }}
                  aria-pressed={wordWrap}
                  className={cn(
                    'p-1.5 rounded-md transition-colors cursor-pointer',
                    wordWrap
                      ? 'bg-[#2b2d33] text-white'
                      : 'text-slate-400 hover:text-white hover:bg-[#24252a]'
                  )}
                  title={wordWrap ? 'Disable word wrap' : 'Enable word wrap'}
                  aria-label="Toggle word wrap"
                >
                  <WrapText className="w-3.5 h-3.5" />
                </button>

                {isEditingArtifact ? (
                  <>
                    <button
                      type="button"
                      onClick={onCancelEditingArtifact}
                      disabled={artifactSaveStatus === 'saving'}
                      className="px-2.5 py-1 bg-[#26282d] hover:bg-[#32343b] disabled:opacity-50 text-slate-200 rounded-md text-xs font-medium transition-colors cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => { void onSaveArtifact(); }}
                      disabled={
                        artifactSaveStatus === 'saving' ||
                        fileOperationBusy ||
                        !artifactLoaded ||
                        !isArtifactDirty
                      }
                      className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-700 disabled:text-slate-500 text-white rounded-md text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer"
                    >
                      <Save className="w-3 h-3" />
                      <span>{artifactSaveStatus === 'saving' ? 'Saving…' : 'Save'}</span>
                    </button>
                  </>
                ) : (
                  <>
                    {isProtectedWritePath ? (
                      <span
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] text-slate-500"
                        title="Protected host configuration (read-only)"
                      >
                        <Lock className="w-3 h-3" />
                        <span className="hidden sm:inline">Read-only</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={onStartEditingArtifact}
                        disabled={!currentSessionId || !artifactLoaded || artifactBinary || isBinaryFileName(normalizedSelected) || artifactContent === 'Loading file...' || codeLines.length > 6000 || displayText.length > 1_000_000}
                        className="px-2.5 py-1 bg-[#26282d] hover:bg-[#32343b] disabled:opacity-50 disabled:cursor-not-allowed text-slate-200 rounded-md text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer"
                        title={!currentSessionId ? 'সেশন ছাড়া এডিট করা যাবে না' : codeLines.length > 6000 || displayText.length > 1_000_000 ? 'ফাইলটি অনেক বড় — ডাউনলোড করে এডিট করুন' : !artifactLoaded ? 'Waiting for file to load…' : 'Edit file'}
                        aria-label={!artifactLoaded ? 'Waiting for file to load…' : 'Edit file'}
                      >
                        <Pencil className="w-3 h-3" />
                        <span className="hidden sm:inline">সম্পাদনা</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => { void copyCurrentFile(); }}
                      className="p-1.5 bg-[#26282d] hover:bg-[#32343b] text-slate-200 rounded-md text-xs flex items-center gap-1 transition-colors cursor-pointer"
                      title="Copy file contents"
                      aria-label="Copy file contents"
                    >
                      {fileCopied ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Subtle Path & Save Status Sub-bar */}
            <div className="h-7 px-3 border-b border-[#202126] bg-[#151618] flex items-center justify-between gap-2 text-[11px] text-slate-400 flex-shrink-0">
              <span className="font-mono truncate" title={normalizedSelected}>
                {normalizedSelected.split('/').join(' / ')}
              </span>
              <div className="flex items-center gap-3 shrink-0">
                {artifactSaveStatus === 'saved' && (
                  <span className="text-emerald-400 flex items-center gap-1">
                    <Check className="w-3 h-3" />
                    <span>Saved</span>
                  </span>
                )}
                {artifactSaveStatus === 'error' && (
                  <span className="text-rose-400 flex items-center gap-1 truncate max-w-[180px]" title={artifactSaveError || undefined}>
                    <AlertTriangle className="w-3 h-3 shrink-0" />
                    <span className="truncate">{artifactSaveError || 'Save failed'}</span>
                  </span>
                )}
                {exportNotice && <span className="text-amber-400 truncate max-w-[220px]" title={exportNotice}>{exportNotice}</span>}
                <span className="font-mono tabular-nums text-slate-500">
                  {isEditingArtifact ? editLinesCount : codeLines.length} lines
                </span>
              </div>
            </div>

            {artifactConflict && (
              <div role="alert" className="px-3 py-2 bg-amber-500/10 border-b border-amber-500/30 text-[11px] text-amber-200 flex-shrink-0">
                ⚠ ফাইলটি ডিস্কে বদলে গেছে — সেভ করলে আপনার সংস্করণ ওভাররাইট করবে (সেভের সময় নিশ্চিত করতে বলা হবে)।
              </div>
            )}
            {artifactBinary && (
              <div className="px-3 py-2 bg-slate-800 border-b border-slate-700 text-[11px] text-slate-300 flex-shrink-0">
                বাইনারি ফাইল — এডিট/কপি বন্ধ, ডাউনলোড করে দেখুন।
              </div>
            )}
            {/* Code Canvas */}
            {isEditingArtifact ? (
              <div className="flex-1 flex min-h-0 overflow-hidden bg-[#18191b]">
                <div
                  ref={gutterRef}
                  aria-hidden="true"
                  className="w-10 sm:w-12 py-3 pr-2.5 text-right select-none font-mono text-xs leading-6 text-[#6e7681] bg-[#18191b] border-r border-[#24252a] overflow-hidden tabular-nums shrink-0"
                >
                  {/* R2-P2-S25-L15: one text node, not one div per line. */}
                  <div className="whitespace-pre">{Array.from({ length: editLinesCount }, (_, idx) => String(idx + 1)).join('\n')}</div>
                </div>
                <textarea
                  ref={textareaRef}
                  value={editedArtifactContent}
                  onChange={(e) => { onChangeEditedArtifactContent(e.target.value); }}
                  onScroll={(e) => {
                    if (gutterRef.current) {
                      gutterRef.current.scrollTop = e.currentTarget.scrollTop;
                    }
                  }}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                      e.preventDefault();
                      if (isArtifactDirty && artifactLoaded && artifactSaveStatus !== 'saving' && !fileOperationBusy) {
                        void onSaveArtifact();
                      }
                      return;
                    }
                    if (e.key === 'Tab') {
                      e.preventDefault();
                      const el = e.currentTarget;
                      const start = el.selectionStart;
                      const end = el.selectionEnd;
                      const value = editedArtifactContent;
                      const lineStart = value.lastIndexOf('\n', start - 1) + 1;
                      const selected = value.slice(lineStart, end);
                      let next: string;
                      let newStart = start;
                      let newEnd = end;
                      if (e.shiftKey) {
                        const dedented = selected.replace(/^ {1,2}/gm, '');
                        next = value.slice(0, lineStart) + dedented + value.slice(end);
                        newStart = Math.max(lineStart, start - (selected.length - dedented.length));
                        newEnd = lineStart + dedented.length;
                      } else if (selected.includes('\n')) {
                        const indented = selected.replace(/^/gm, '  ');
                        next = value.slice(0, lineStart) + indented + value.slice(end);
                        newStart = start + 2;
                        newEnd = lineStart + indented.length;
                      } else {
                        next = value.slice(0, start) + '  ' + value.slice(end);
                        newStart = start + 2;
                        newEnd = start + 2;
                      }
                      // execCommand preserves native undo where available.
                      el.focus();
                      el.setSelectionRange(lineStart, end);
                      if (!document.execCommand('insertText', false, next.slice(lineStart, next.length - (value.length - end)))) {
                        onChangeEditedArtifactContent(next);
                      }
                      requestAnimationFrame(() => {
                        el.selectionStart = newStart;
                        el.selectionEnd = newEnd;
                      });
                    }
                  }}
                  spellCheck={false}
                  aria-label={`Edit ${normalizedSelected}`}
                  className={cn(
                    // A26-M8/L4: no wrap in edit mode (gutter alignment),
                    // visible focus ring.
                    'flex-1 py-3 px-3 bg-[#18191b] text-slate-200 font-mono text-xs leading-6 focus:outline-none focus:ring-1 focus:ring-indigo-500/60 resize-none overflow-auto',
                    // Pass3 C26-L4: no wrap in edit (gutter alignment).
                    'whitespace-pre'
                  )}
                />
              </div>
            ) : (
              <div className="flex-1 overflow-auto bg-[#18191b] py-3 font-mono text-xs leading-6">
                <div className={cn('min-w-full', wordWrap ? 'w-full' : 'w-max')}>
                  {/* R2-P2-S25-L15: cap rendered rows so a huge file does
                      not freeze the phone; Show all is explicit. */}
                  {(showAllLines ? codeLines.slice(0, 6000) : codeLines.slice(0, 1500)).map((line, idx) => {
                    const useHighlight = idx < 2500 && line.length <= 600;
                    return (
                      <div
                        key={idx}
                        className="flex items-start px-2 hover:bg-[#1f2126]/60 transition-colors"
                      >
                        <span className="w-8 sm:w-11 shrink-0 select-none text-right pr-3 text-[#6e7681] tabular-nums">
                          {idx + 1}
                        </span>
                        <span
                          className={cn(
                            'flex-1 min-w-0 pr-4',
                            wordWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
                          )}
                        >
                          {useHighlight ? renderHighlightedLine(line, selectedExt) : line}
                        </span>
                      </div>
                    );
                  })}
                  {codeLines.length > 1500 && (
                    <div className="px-3 py-3 text-xs text-slate-400 flex flex-wrap items-center gap-2">
                      <span>Showing first {showAllLines ? Math.min(6000, codeLines.length) : 1500} of {codeLines.length} lines{showAllLines && codeLines.length > 6000 ? ' (capped for phone performance — download for the rest)' : ''}.</span>
                      {!showAllLines && <button type="button" onClick={() => { setShowAllLines(true); }} className="px-2.5 py-1 bg-[#26282d] hover:bg-[#32343b] text-slate-200 rounded-md font-medium cursor-pointer">Show more lines</button>}
                    </div>
                  )}
                </div>
              </div>
            )}
          </section>
        </div>
      ) : (
        /* History View (Versions + Checkpoint History) */
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-[#131314]">
          <div className="max-w-5xl mx-auto grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Project Turn Versions */}
            <div className="rounded-xl border border-[#2a2b30] bg-[#18191b] p-4 flex flex-col gap-3">
              <div className="flex items-center justify-between pb-2 border-b border-[#24252a]">
                <div className="flex items-center gap-2">
                  <History className="w-4 h-4 text-amber-400" />
                  <h3 className="text-xs font-semibold text-slate-200">ভার্সন ইতিহাস</h3>
                </div>
                <button
                  type="button"
                  onClick={onRefreshVersions}
                  className="text-xs text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer py-1"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>রিফ্রেশ</span>
                </button>
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                প্রতিটি টার্নের পর প্রজেক্টের একটি কপি সংরক্ষিত হয় (সর্বোচ্চ ২০টি)। যেকোনো ভার্সনে ফিরতে “ফেরান” চাপুন।
              </p>
              {versionNotice && (
                <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
                  {versionNotice}
                </p>
              )}
              {!currentSessionId ? (
                <p className="text-xs text-slate-500">এখনো কোনো প্রজেক্ট বানানো হয়নি।</p>
              ) : versionsLoading && versions.length === 0 ? (
                <p className="text-xs text-slate-500">ভার্সন লোড হচ্ছে…</p>
              ) : versions.length === 0 ? (
                <p className="text-xs text-slate-500">
                  এখনো কোনো ভার্সন নেই — প্রথম বিল্ড শেষ হলে এখানে দেখা যাবে।
                </p>
              ) : (
                <div className="space-y-2">
                  {versions.map((v, idx) => (
                    <div
                      key={v.id}
                      className="px-3 py-2.5 rounded-lg bg-[#131314] border border-[#26282d] flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold text-slate-200 truncate">
                          ভার্সন {versions.length - idx}
                          {idx === 0 && (
                            <span className="ml-2 text-[11px] font-medium text-emerald-400">
                              · সর্বশেষ
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-400 truncate" title={v.label}>
                          {v.label}
                        </div>
                        <div className="text-[11px] text-slate-500 tabular-nums">
                          {formatHistoryDate(v.createdAt)}
                          {' · '}
                          {v.files} ফাইল
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => { onRestoreVersion(v); }}
                        disabled={restoringVersionId !== null || fileOperationBusy}
                        className="flex-shrink-0 px-3 py-1.5 bg-amber-600 hover:bg-amber-500 disabled:bg-slate-700 disabled:text-slate-500 text-white rounded-lg text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>{restoringVersionId === v.id ? 'ফেরানো হচ্ছে…' : 'ফেরান'}</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Checkpoint History */}
            <div className="rounded-xl border border-[#2a2b30] bg-[#18191b] p-4 flex flex-col gap-3">
              <div className="flex items-center justify-between pb-2 border-b border-[#24252a]">
                <div className="flex items-center gap-2">
                  <Flag className="w-4 h-4 text-emerald-400" />
                  <h3 className="text-xs font-semibold text-slate-200">চেকপয়েন্ট ইতিহাস</h3>
                </div>
                <button
                  type="button"
                  onClick={onRefreshCheckpointHistory}
                  className="text-xs text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer py-1"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>রিফ্রেশ</span>
                </button>
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                চ্যাটে “Checkpoint” চাপলে প্রতিটি সংরক্ষণ এখানে জমা হয় (সর্বোচ্চ ১০টি)। যেকোনোটিতে ফিরতে “ফেরান” চাপুন।
              </p>
              {!currentSessionId ? (
                <p className="text-xs text-slate-500">এখনো কোনো প্রজেক্ট বানানো হয়নি।</p>
              ) : checkpointHistoryLoading && checkpointHistory.length === 0 ? (
                <p className="text-xs text-slate-500">ইতিহাস লোড হচ্ছে…</p>
              ) : checkpointHistory.length === 0 ? (
                <p className="text-xs text-slate-500">
                  এখনো কোনো চেকপয়েন্ট সংরক্ষিত হয়নি — চ্যাটে কাজ করে “Checkpoint” বোতাম চাপুন।
                </p>
              ) : (
                <div className="space-y-2">
                  {checkpointHistory.map((entry) => (
                    <div
                      key={entry.key}
                      className="px-3 py-2.5 rounded-lg bg-[#131314] border border-[#26282d] flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold text-slate-200 truncate" title={entry.label}>
                          {entry.label}
                        </div>
                        <div className="text-[11px] text-slate-500 tabular-nums">
                          {formatHistoryDate(entry.savedAt)}
                          {' · '}
                          {entry.messages.length} বার্তা
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => { onRestoreHistoryEntry(entry); }}
                        disabled={fileOperationBusy}
                        className="flex-shrink-0 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-700 disabled:text-slate-500 text-white rounded-lg text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>ফেরান</span>
                      </button>
                      <button
                        type="button"
                        disabled={fileOperationBusy}
                        onClick={() => { onDeleteHistoryEntry(entry); }}
                        className="flex-shrink-0 p-1.5 text-slate-500 hover:text-rose-300 rounded-lg transition-colors cursor-pointer"
                        title="এই চেকপয়েন্ট মুছুন"
                        aria-label="এই চেকপয়েন্ট মুছুন"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
