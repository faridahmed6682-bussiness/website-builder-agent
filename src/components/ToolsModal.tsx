import React, { useState, useEffect, useRef } from 'react';
import { 
  X, 
  Terminal, 
  Search, 
  Database, 
  ShieldAlert, 
  GitBranch, 
  Play, 
  Loader2, 
  Copy,
  Check,
  Sparkles,
  FileSearch,
  Hammer,
  Code2,
  Braces,
  Bug,
  Cpu,
  Activity,
  Layers,
  Network,
  Bot,
  Palette
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { DesignTools } from './DesignTools';
import { useModalKeyboard } from '../lib/useModalKeyboard';

interface ToolsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const SANDBOX_STARTERS: Record<'python' | 'javascript' | 'typescript' | 'bash', string> = {
  python: 'import sys, math\nprint("Python:", sys.version.split()[0])\nprint("Primes up to 20:", [n for n in range(2, 21) if all(n % d != 0 for d in range(2, int(math.sqrt(n)) + 1))])',
  javascript: 'const nums = [1, 2, 3, 4, 5];\nconsole.log("Node:", process.version);\nconsole.log("Squares:", nums.map(n => n * n));',
  typescript: 'interface Task { id: number; title: string; done: boolean }\nconst tasks: Task[] = [{ id: 1, title: "Sandbox Check", done: true }];\nconsole.log("TS Output:", JSON.stringify(tasks));',
  bash: 'echo "Workspace files:" && ls -la | head -n 10',
};


type ToolsTab = 'pipeline' | 'skills' | 'claw' | 'sandbox' | 'functions' | 'debug' | 'code' | 'build' | 'terminal' | 'git' | 'security' | 'search' | 'sql' | 'design';

interface ToolsTabEntry {
  id: ToolsTab;
  label: string;
  icon: LucideIcon;
}

// ---- /api/skills + /api/tools/* response shapes --------------------------
// fetch().json() returns `any`; every access below goes through these
// guards so a malformed payload degrades to a fallback instead of an
// unsafe value flowing into state and the UI.
interface SkillItem {
  name: string;
  category?: string;
  description?: string;
  instructions?: string;
}

interface RegisteredTool {
  name: string;
  description?: string;
  /** JSON Schema for the tool's parameters (rendered verbatim). */
  parameters?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  // The every-check proves every element is a string, so the array is a
  // string array (Array.isArray narrowed `unknown` to `any[]` already).
  if (!value.every((v) => typeof v === 'string')) return undefined;
  return value;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'Unknown error';
}

// H2 (slice 26): check res.ok / content-type BEFORE parsing. A server
// error reply (HTTP 403 owner-only / 500, or Render's HTML wake-up page)
// carries no stdout/stderr/output, so the old code reported an empty
// success ("Command finished with no output." / "No matches found.").
// Returns the parsed body plus an error string when the call failed.
async function parseToolResponse(res: Response): Promise<{ body: Record<string, unknown>; error: string | null }> {
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) {
    return { body: {}, error: `Request failed (HTTP ${String(res.status)}) — the server did not answer JSON (it may be waking up; retry in a few seconds).` };
  }
  const data: unknown = await res.json().catch(() => null);
  const body = isRecord(data) ? data : {};
  if (!res.ok) {
    return { body, error: asString(body.error) || `Request failed (HTTP ${String(res.status)})` };
  }
  return { body, error: null };
}

function isSkillItem(value: unknown): value is SkillItem {
  return isRecord(value) && typeof value.name === 'string';
}

function asSkillItems(value: unknown): SkillItem[] {
  return Array.isArray(value) ? value.filter(isSkillItem) : [];
}

function isRegisteredTool(value: unknown): value is RegisteredTool {
  return isRecord(value) && typeof value.name === 'string';
}

function asRegisteredTools(value: unknown): RegisteredTool[] {
  return Array.isArray(value) ? value.filter(isRegisteredTool) : [];
}

/** R2-P3-S26-L7: a 200 body without array `skills`/`tools` (partial
 * deploy, route change, `{}`) is a LOAD ERROR, not a confident
 * "0 skills" — returns null so the caller keeps the previous list.
 * Genuinely empty arrays are valid. Exported for tests. */
export function parseSkillsPayload(body: Record<string, unknown>): { skills: SkillItem[]; tools: RegisteredTool[] } | null {
  if (!Array.isArray(body.skills) || !Array.isArray(body.tools)) return null;
  const dedupe = <T extends { name: string }>(items: T[]): T[] => {
    const seen = new Set<string>();
    return items.filter((it) => (seen.has(it.name) ? false : (seen.add(it.name), true)));
  };
  return {
    skills: dedupe(asSkillItems(body.skills)),
    tools: dedupe(asRegisteredTools(body.tools)),
  };
}

export const ToolsModal: React.FC<ToolsModalProps> = ({ isOpen, onClose }) => {
  const [activeTab, setActiveTab] = useState<ToolsTab>('pipeline');
  const [command, setCommand] = useState('git status');
  const [clawTaskInput, setClawTaskInput] = useState('Build a real-time collaborative workspace with persistent local database');
  const [sandboxLang, setSandboxLang] = useState<'python' | 'javascript' | 'typescript' | 'bash'>('python');
  const [sandboxCode, setSandboxCode] = useState(SANDBOX_STARTERS.python);
  const [debugErrorLog, setDebugErrorLog] = useState('');
  const [debugFilePath, setDebugFilePath] = useState('');
  const [grepPattern, setGrepPattern] = useState('handleSend|chatWithAI');
  const [globPattern, setGlobPattern] = useState('*.tsx');
  const [searchQuery, setSearchQuery] = useState('React 19 motion');
  const [sqlQuery, setSqlQuery] = useState('SELECT * FROM users LIMIT 10;');
  // M7 (r2p2-s26): output is tagged with the tab + tool that produced
  // it — a result can no longer render unlabelled under another tab.
  const [output, setOutput] = useState<{ tab: ToolsTab; label: string; text: string; input?: string } | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [runningLabel, setRunningLabel] = useState<string | null>(null);
  const runControllerRef = useRef<AbortController | null>(null);
  const runSeqRef = useRef(0);
  const runCancelledRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skillDetailRef = useRef<HTMLDivElement | null>(null);
  const toolDetailRef = useRef<HTMLDivElement | null>(null);
  const [skillFilter, setSkillFilter] = useState('');
  const [toolFilter, setToolFilter] = useState('');
  // L4 (r2p2-s26): loading/error for the skills list — a failed load
  // used to render a confident "0 skills".
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // L8 (r2p1-s26): the copy can fail (denied clipboard permission,
  // non-secure context) — the button must not claim "Copied" then.
  const [copyFailed, setCopyFailed] = useState(false);
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [registeredTools, setRegisteredTools] = useState<RegisteredTool[]>([]);
  const [selectedSkill, setSelectedSkill] = useState<SkillItem | null>(null);
  const [selectedTool, setSelectedTool] = useState<RegisteredTool | null>(null);

  useEffect(() => {
    if (!isOpen) {
      // M7 (r2p2-s26): closing cancels any in-flight run and clears
      // the shared slot — reopening never inherits a wedged spinner
      // or a stale result.
      runSeqRef.current += 1;
      try { runControllerRef.current?.abort(); } catch { /* settled */ }
      runControllerRef.current = null;
      setIsRunning(false);
      setRunningLabel(null);
      setOutput(null);
      return;
    }
    let cancelled = false;
    const loadSkills = async () => {
      setSkillsLoading(true);
      try {
        // R2-P3-S26-L7: deadline — a hung connection left
        // skillsLoading true for as long as the modal stayed open.
        const res = await fetch('/api/skills', { signal: AbortSignal.timeout(20_000) });
        // L4 (r2p2-s26): same ok/content-type guard as the runners —
        // a sleeping server's HTML page used to wipe the list to a
        // confident "0 skills" via a raw res.json() throw.
        const { body, error } = await parseToolResponse(res);
        if (cancelled) return;
        if (error) throw new Error(error);
        const parsed = parseSkillsPayload(body);
        if (!parsed) throw new Error('Skills payload had the wrong shape');
        const { skills: loadedSkills, tools: loadedTools } = parsed;
        setSkills(loadedSkills);
        setRegisteredTools(loadedTools);
        setSkillsError(null);
        // Refresh the selection to the freshly loaded object (or the
        // first entry when it vanished) — never keep a stale playbook.
        setSelectedSkill((prev) => loadedSkills.find((sk) => sk.name === prev?.name) ?? loadedSkills[0] ?? null);
        setSelectedTool((prev) => loadedTools.find((t) => t.name === prev?.name) ?? loadedTools[0] ?? null);
      } catch {
        // Keep any previously loaded list; say the refresh failed.
        if (!cancelled) setSkillsError('Skills list could not be loaded — the server may be waking up. Reopen Tools to retry.');
      } finally {
        if (!cancelled) setSkillsLoading(false);
      }
    };
    void loadSkills();
    return () => { cancelled = true; };
  }, [isOpen]);

  // Pass1 A21-M1: list is slim; fetch the full skill text on select.
  useEffect(() => {
    if (!isOpen || !selectedSkill || selectedSkill.instructions) return;
    let cancelled = false;
    const name = selectedSkill.name;
    void (async () => {
      // C21-L2: follow nextOffset — long skills were silently cut.
      let instructions = '';
      let offset: number | undefined;
      for (let page = 0; page < 10; page++) {
        const url = `/api/skills/${encodeURIComponent(name)}${offset !== undefined ? `?offset=${String(offset)}` : ''}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
        const { body, error } = await parseToolResponse(res);
        if (cancelled || error) return;
        const text = asString(body.instructions);
        if (text) instructions += (instructions ? '\n' : '') + text;
        offset = typeof body.nextOffset === 'number' ? body.nextOffset : undefined;
        if (offset === undefined) break;
      }
      if (!cancelled && instructions) {
        setSelectedSkill((prev) => (prev?.name === name ? { ...prev, instructions } : prev));
      }
    })()
      .catch(() => { /* detail stays description-only */ });
    return () => { cancelled = true; };
  }, [isOpen, selectedSkill]);

  // Abort an in-flight run on unmount; clear the copy-feedback timer.
  useEffect(() => () => {
    runSeqRef.current += 1;
    try { runControllerRef.current?.abort(); } catch { /* settled */ }
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  // R3 S05 F2: Escape-to-close + focus trap + focus into the dialog on
  // open + focus return on close, like the other dialogs. The trigger
  // is the input-row tools button, which stays visible, so no fallback
  // selector is needed.
  const { dialogRef } = useModalKeyboard(isOpen, onClose);

  if (!isOpen) return null;

  // M7 (r2p2-s26): every runner goes through execute() — an owned
  // AbortController with a timeout, a Cancel affordance, and output
  // tagged with its tab/tool. A hung call can no longer wedge every
  // tool button until the fetch settles on its own.
  const execute = async (
    label: string,
    task: (signal: AbortSignal) => Promise<string>,
    timeoutMs = 120_000,
    // R2-P3-S26-L8: the exact input captured at tap time, echoed
    // above the output — inputs stay editable mid-run, so a result
    // must never be read against a different command/snippet.
    inputEcho?: string,
  ): Promise<void> => {
    if (runControllerRef.current) return;
    const tab = activeTab;
    const seq = ++runSeqRef.current;
    const controller = new AbortController();
    runControllerRef.current = controller;
    runCancelledRef.current = false;
    setIsRunning(true);
    setRunningLabel(label);
    setOutput(null);
    const timer = setTimeout(() => {
      try { controller.abort(new DOMException('Timed out', 'TimeoutError')); } catch { controller.abort(); }
    }, timeoutMs);
    try {
      const text = await task(controller.signal);
      if (seq === runSeqRef.current) setOutput({ tab, label, text, input: inputEcho });
    } catch (err: unknown) {
      if (seq !== runSeqRef.current) return;
      const name = isRecord(err) && typeof err.name === 'string' ? err.name : '';
      const text = runCancelledRef.current
        ? `${label} cancelled.`
        : name === 'TimeoutError'
          ? `Error: ${label} timed out after ${String(Math.round(timeoutMs / 1000))}s — the server may be waking up or wedged. Try again.`
          : `Error: ${errorMessage(err)}`;
      setOutput({ tab, label, text, input: inputEcho });
    } finally {
      clearTimeout(timer);
      if (seq === runSeqRef.current) {
        runControllerRef.current = null;
        setIsRunning(false);
        setRunningLabel(null);
      }
    }
  };

  const cancelRun = () => {
    runCancelledRef.current = true;
    try { runControllerRef.current?.abort(); } catch { /* settled */ }
  };

  const postTool = async (url: string, body: Record<string, unknown> | undefined, signal: AbortSignal): Promise<Record<string, unknown>> => {
    const res = await fetch(url, {
      method: 'POST',
      // No JSON content-type on a bodyless POST (express json parser
      // rejects an empty JSON body on some versions).
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      signal,
    });
    const parsed = await parseToolResponse(res);
    if (parsed.error) throw new Error(parsed.error);
    return parsed.body;
  };

  const getTool = async (url: string, signal: AbortSignal): Promise<Record<string, unknown>> => {
    const res = await fetch(url, { signal });
    const parsed = await parseToolResponse(res);
    if (parsed.error) throw new Error(parsed.error);
    return parsed.body;
  };

  const runBash = async () => {
    if (!command.trim()) return;
    await execute('Bash Shell', async (signal) => {
      const body = await postTool('/api/tools/bash', { command }, signal);
      // L14 (r2p2-s26): stdout + stderr + exit code — a failing
      // command that printed to both used to lose stderr and look
      // like a success.
      const stdout = asString(body.stdout);
      const stderr = asString(body.stderr);
      const exitCode = asNumber(body.exitCode);
      const parts = [
        exitCode !== undefined ? `[exit code ${String(exitCode)}]` : '',
        stdout ?? '',
        stderr ? `--- STDERR ---
${stderr}` : '',
        !stdout && !stderr ? (asString(body.output) ?? '') : '',
      ].filter(Boolean);
      return parts.join('\n') || 'Command finished with no output.';
    }, 180_000, command);
  };

  const runGrep = async () => {
    if (!grepPattern.trim()) return;
    await execute('Grep Search', async (signal) => {
      const body = await postTool('/api/tools/grep', { pattern: grepPattern }, signal);
      const matches = asStringArray(body.matches);
      return matches && matches.length > 0 ? matches.join('\n') : 'No matches found.';
    }, 120_000, grepPattern);
  };

  const runGlob = async () => {
    if (!globPattern.trim()) return;
    await execute('Find Files', async (signal) => {
      const body = await postTool('/api/tools/glob', { pattern: globPattern }, signal);
      const files = asStringArray(body.files);
      return files && files.length > 0 ? files.join('\n') : 'No matching files found.';
    }, 120_000, globPattern);
  };

  const runVerifyBuild = async () => {
    await execute('Build Verification', async (signal) => {
      const body = await postTool('/api/tools/verify-build', undefined, signal);
      return asBoolean(body.success)
        ? `✓ TypeScript & Vite Build Passed!\n\n${asString(body.buildOutput) ?? ''}`
        : `✗ Verification Failed:\n${asString(body.error) ?? ''}\n${asString(body.output) ?? ''}`;
    }, 240_000);
  };

  const runGitStatus = async () => {
    await execute('Git Status', async (signal) => {
      const body = await postTool('/api/tools/git-status', undefined, signal);
      return `Branch: ${asString(body.branch) ?? ''}\nStatus:\n${asString(body.status) ?? ''}`;
    });
  };

  const runGitDiff = async () => {
    await execute('Git Diff', async (signal) => {
      const body = await postTool('/api/tools/git-diff', undefined, signal);
      return asString(body.diff) || 'No uncommitted changes detected.';
    });
  };

  const runSecurityScan = async () => {
    await execute('Security Scan', async (signal) => {
      const body = await postTool('/api/tools/detect-secrets', undefined, signal);
      return JSON.stringify(body, null, 2);
    });
  };

  const runWebSearch = async () => {
    if (!searchQuery.trim()) return;
    await execute('Web Search', async (signal) => {
      const body = await postTool('/api/tools/web-search', { query: searchQuery }, signal);
      return JSON.stringify(body, null, 2);
    }, 120_000, searchQuery);
  };

  const runSql = async () => {
    if (!sqlQuery.trim()) return;
    await execute('SQL Query', async (signal) => {
      const body = await postTool('/api/tools/execute-sql-query', { query: sqlQuery }, signal);
      return JSON.stringify(body, null, 2);
    }, 120_000, sqlQuery);
  };

  const runSandbox = async () => {
    if (!sandboxCode.trim()) return;
    await execute('Code Sandbox', async (signal) => {
      const body = await postTool('/api/tools/sandbox', { language: sandboxLang, code: sandboxCode }, signal);
      const stdout = asString(body.stdout);
      const stderr = asString(body.stderr);
      const runError = asString(body.error);
      const summary = [
        `[${asString(body.language)?.toUpperCase() ?? sandboxLang.toUpperCase()} Sandbox] exitCode=${String(asNumber(body.exitCode) ?? (asBoolean(body.success) ? 0 : 1))} (${String(asNumber(body.durationMs) ?? 0)}ms)`,
        stdout ? `\n--- STDOUT ---\n${stdout}` : '',
        stderr ? `\n--- STDERR ---\n${stderr}` : '',
        runError ? `\n--- ERROR ---\n${runError}` : '',
      ].filter(Boolean).join('\n');
      return summary || 'Execution completed with empty output.';
    }, 180_000, `${sandboxLang}:\n${sandboxCode}`);
  };

  const runDebugAnalyze = async () => {
    if (!debugErrorLog.trim()) return;
    await execute('Debug Analyze', async (signal) => {
      const body = await postTool('/api/tools/debug-analyze', {
        errorLog: debugErrorLog,
        filePath: debugFilePath.trim() || undefined,
        runTypeCheck: true,
      }, signal);
      return JSON.stringify(body, null, 2);
    }, 180_000, debugFilePath.trim() ? `${debugFilePath.trim()}\n${debugErrorLog}` : debugErrorLog);
  };

  const runClawDoctor = async () => {
    await execute('Claw Doctor', async (signal) => {
      const body = await postTool('/api/tools/claw-doctor', { runNetworkCheck: true }, signal);
      return JSON.stringify(body, null, 2);
    });
  };

  const runClawStatus = async () => {
    await execute('Claw Status', async (signal) => {
      const body = await getTool('/api/tools/claw-status', signal);
      return JSON.stringify(body, null, 2);
    });
  };

  const runClawAcp = async () => {
    await execute('Claw ACP', async (signal) => {
      const body = await postTool('/api/tools/claw-acp', { action: 'capabilities' }, signal);
      return JSON.stringify(body, null, 2);
    });
  };

  const runOmo = async () => {
    if (!clawTaskInput.trim()) return;
    await execute('OmO Multi-Agent', async (signal) => {
      const body = await postTool('/api/tools/omo-coordinate', { task: clawTaskInput }, signal);
      return JSON.stringify(body, null, 2);
    }, 180_000, clawTaskInput);
  };

  const runOmx = async () => {
    if (!clawTaskInput.trim()) return;
    await execute('OmX Protocol', async (signal) => {
      const body = await postTool('/api/tools/omx-protocol', { goal: clawTaskInput }, signal);
      return JSON.stringify(body, null, 2);
    }, 180_000, clawTaskInput);
  };

  const runClawhip = async () => {
    await execute('ClawHip Events', async (signal) => {
      const body = await getTool('/api/tools/clawhip?action=list', signal);
      return JSON.stringify(body, null, 2);
    });
  };

  const runLazyCodex = async () => {
    if (!clawTaskInput.trim()) return;
    await execute('LazyCodex Runner', async (signal) => {
      const body = await postTool('/api/tools/lazycodex', { task: clawTaskInput }, signal);
      return JSON.stringify(body, null, 2);
    }, 180_000, clawTaskInput);
  };

  const copyOutput = async () => {
    if (!output) return;
    // L14 (r2p2-s26): clear the previous feedback timer — a second
    // copy within 2 s used to have its "Copied" cleared early.
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    try {
      await navigator.clipboard.writeText(output.text);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      // L8 (r2p1-s26): the old `void writeText` + unconditional
      // setCopied(true) claimed "Copied" while nothing was copied, and
      // the rejection was unhandled. Show the failure instead.
      setCopyFailed(true);
      setCopied(false);
    }
    copyTimerRef.current = setTimeout(() => { setCopied(false); setCopyFailed(false); }, 2000);
  };

  // L5 (r2p2-s26): on mobile the detail pane sits below the list —
  // scroll it into view on select so the tap visibly does something.
  const scrollDetailIntoView = (ref: React.RefObject<HTMLDivElement | null>) => {
    if (window.innerWidth < 768) {
      requestAnimationFrame(() => { ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
    }
  };
  const filteredSkills = skills.filter((sk) => {
    const q = skillFilter.trim().toLowerCase();
    return !q || sk.name.toLowerCase().includes(q) || (sk.category ?? '').toLowerCase().includes(q) || (sk.description ?? '').toLowerCase().includes(q);
  });
  // L4: tab/pipeline counts must not claim "0" while loading or after
  // a failed load with no saved list.
  const skillsCountLabel = skills.length > 0 ? String(skills.length) : skillsLoading ? '…' : skillsError ? '—' : '0';
  const toolsCountLabel = registeredTools.length > 0 ? String(registeredTools.length) : skillsLoading ? '…' : skillsError ? '—' : '0';
  const filteredTools = registeredTools.filter((t) => {
    const q = toolFilter.trim().toLowerCase();
    return !q || t.name.toLowerCase().includes(q) || (t.description ?? '').toLowerCase().includes(q);
  });

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} onClick={(e) => { e.stopPropagation(); }} className="w-full max-w-4xl bg-[#0b1329] border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[88vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-600/20 text-indigo-400 border border-indigo-500/30 flex items-center justify-center">
              <Terminal className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Nexus Coding Mode — Skills & Tools</h3>
              <p className="text-[11px] text-slate-400">
                {skillsLoading && skills.length === 0
                  ? 'Loading skills & tools…'
                  : skillsError && skills.length === 0
                    ? 'Skills list unavailable — server may be waking up'
                    : `${String(skills.length)} Coding Skills & ${String(registeredTools.length)} Engineering Tools active in Nexus AI${skillsError ? ' (saved list — refresh failed)' : ''}`}
              </p>
            </div>
          </div>
          <button 
            data-modal-autofocus
            onClick={onClose}
            aria-label="Close tools"
            className="w-8 h-8 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tab Navigation */}
        <div className="px-5 pt-3 border-b border-slate-800 flex gap-2 overflow-x-auto text-xs">
          {([
            { id: 'pipeline', label: 'ওয়ার্কফ্লো পাইপলাইন (Pipeline)', icon: Network },
            { id: 'skills', label: `Skills (${skillsCountLabel})`, icon: Sparkles },
            { id: 'claw', label: 'Claw & OmO', icon: Cpu },
            { id: 'sandbox', label: 'Code Sandbox', icon: Code2 },
            { id: 'functions', label: `Functions (${toolsCountLabel})`, icon: Braces },
            { id: 'debug', label: 'Debug & Diff', icon: Bug },
            { id: 'code', label: 'Grep & Find', icon: FileSearch },
            { id: 'build', label: 'Build & Lint', icon: Hammer },
            { id: 'terminal', label: 'Bash Shell', icon: Terminal },
            { id: 'git', label: 'Git Ops', icon: GitBranch },
            { id: 'security', label: 'Security', icon: ShieldAlert },
            { id: 'search', label: 'Web Search', icon: Search },
            { id: 'sql', label: 'SQL', icon: Database },
            { id: 'design', label: 'Design Utilities', icon: Palette },
          ] as ToolsTabEntry[]).map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                onClick={() => { setActiveTab(tab.id); }}
                className={`pb-2.5 px-3 font-semibold border-b-2 transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
                  activeTab === tab.id ? 'border-indigo-500 text-indigo-400' : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Tab Content */}
        <div className="p-5 flex-1 overflow-y-auto space-y-4 text-xs">
          {activeTab === 'pipeline' && (
            <div className="space-y-4">
              <div className="p-4 rounded-2xl bg-gradient-to-r from-indigo-950/60 via-slate-900 to-purple-950/40 border border-indigo-500/30">
                <div className="flex items-center gap-2 mb-1.5">
                  <div className="w-6 h-6 rounded-lg bg-indigo-600/30 text-indigo-400 flex items-center justify-center font-bold text-xs">
                    6
                  </div>
                  <h4 className="text-sm font-bold text-white">Google AI Studio Build আর্কিটেকচার ও ৬-ধাপের এক্সিকিউশন পাইপলাইন</h4>
                </div>
                <p className="text-slate-300 text-xs leading-relaxed">
                  ইউজারের যেকোনো প্রম্পট পাওয়ার সাথে সাথে Nexus AI নিচের ৬টি ধাপে স্বয়ংক্রিয়ভাবে রিকোয়ারমেন্ট বিশ্লেষণ, কোডবেস পরীক্ষা, নিখুঁত কোড জেনারেশন, টাইপচেকিং এবং লাইভ প্রিভিউ নিশ্চিত করে:
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
                {/* Phase 1 */}
                <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2 hover:border-indigo-500/40 transition-colors">
                  <div className="flex items-center justify-between">
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-500/20 text-indigo-300">ধাপ ১</span>
                    <Sparkles className="w-4 h-4 text-indigo-400" />
                  </div>
                  <h5 className="font-bold text-white text-xs">ইনটেন্ট ট্রায়াজ ও স্কিল নির্বাচন (Triage & Skill Check)</h5>
                  <p className="text-slate-400 text-[11px] leading-relaxed">
                    প্রম্পটের বিষয়বস্তু শনাক্ত করে {skillsCountLabel}টি ডোমেন স্কিলের মধ্য থেকে প্রযোজ্য স্কিলগুলো (যেমন: frontend-design, pwa, firebase, cloudsql) সক্রিয় করে কাজের নিয়ম লোড করা।
                  </p>
                  <div className="pt-1.5 border-t border-slate-800/80 flex flex-wrap gap-1 text-[10px] text-slate-500 font-mono">
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">read_skill</span>
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">ask_question</span>
                  </div>
                </div>

                {/* Phase 2 */}
                <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2 hover:border-sky-500/40 transition-colors">
                  <div className="flex items-center justify-between">
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-sky-500/20 text-sky-300">ধাপ ২</span>
                    <FileSearch className="w-4 h-4 text-sky-400" />
                  </div>
                  <h5 className="font-bold text-white text-xs">কনটেক্সট সংগ্রহ ও কোডবেস ইনসপেকশন (Inspection)</h5>
                  <p className="text-slate-400 text-[11px] leading-relaxed">
                    কোড লেখার পূর্বে পুরো ডিরেক্টরি কাঠামো, প্যাকেজ ও বিদ্যমান ফাইলগুলো পড়া। সিম্বল ও টেক্সট খোঁজার জন্য গ্রিপ (grep) ও গ্লোব (glob) সার্চ ব্যবহার।
                  </p>
                  <div className="pt-1.5 border-t border-slate-800/80 flex flex-wrap gap-1 text-[10px] text-slate-500 font-mono">
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">view_file</span>
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">grep_search</span>
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">list_dir</span>
                  </div>
                </div>

                {/* Phase 3 */}
                <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2 hover:border-emerald-500/40 transition-colors">
                  <div className="flex items-center justify-between">
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-300">ধাপ ৩</span>
                    <Code2 className="w-4 h-4 text-emerald-400" />
                  </div>
                  <h5 className="font-bold text-white text-xs">সার্জিক্যাল কোড এক্সিকিউশন (Surgical Execution)</h5>
                  <p className="text-slate-400 text-[11px] leading-relaxed">
                    কোনো ফাঁকা বা প্লেসহোল্ডার কোড ছাড়া সম্পূর্ণ প্রিমিয়াম কোড লেখা। নতুন লাইব্রেরি ব্যবহারের পূর্বে প্যাকেজ ইনস্টল করা এবং সুনির্দিষ্ট লাইনে এডিট করা।
                  </p>
                  <div className="pt-1.5 border-t border-slate-800/80 flex flex-wrap gap-1 text-[10px] text-slate-500 font-mono">
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">write_to_file</span>
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">replace_file_content</span>
                  </div>
                </div>

                {/* Phase 4 */}
                <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2 hover:border-amber-500/40 transition-colors">
                  <div className="flex items-center justify-between">
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-300">ধাপ ৪</span>
                    <Hammer className="w-4 h-4 text-amber-400" />
                  </div>
                  <h5 className="font-bold text-white text-xs">ডুয়াল ভেরিফিকেশন লুপ (Dual Verification)</h5>
                  <p className="text-slate-400 text-[11px] leading-relaxed">
                    কোড তৈরির পর সাথে সাথে TypeScript চেকার (tsc --noEmit) এবং প্রোডাকশন বিল্ড চালিয়ে যাচাই করা। কোনো এরর থাকলে সাথে সাথে সেলফ-হিলিং করা।
                  </p>
                  <div className="pt-1.5 border-t border-slate-800/80 flex flex-wrap gap-1 text-[10px] text-slate-500 font-mono">
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">compile_applet</span>
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">lint_applet</span>
                  </div>
                </div>

                {/* Phase 5 */}
                <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2 hover:border-purple-500/40 transition-colors">
                  <div className="flex items-center justify-between">
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-purple-500/20 text-purple-300">ধাপ ৫</span>
                    <Activity className="w-4 h-4 text-purple-400" />
                  </div>
                  <h5 className="font-bold text-white text-xs">লাইভ রানটাইম ও ডেভ সার্ভার (Runtime Validation)</h5>
                  <p className="text-slate-400 text-[11px] leading-relaxed">
                    পোর্ট 3000-এ এক্সপ্রেস ও ভাইট সার্ভার লাইভ রাখা। Service Worker ও Manifest ইনজেকশন নিশ্চিত করে লাইভ প্রিভিউ আইফ্রেমে রেন্ডার করা।
                  </p>
                  <div className="pt-1.5 border-t border-slate-800/80 flex flex-wrap gap-1 text-[10px] text-slate-500 font-mono">
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">restart_dev_server</span>
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">0.0.0.0:3000</span>
                  </div>
                </div>

                {/* Phase 6 */}
                <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2 hover:border-rose-500/40 transition-colors">
                  <div className="flex items-center justify-between">
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-500/20 text-rose-300">ধাপ ৬</span>
                    <Terminal className="w-4 h-4 text-rose-400" />
                  </div>
                  <h5 className="font-bold text-white text-xs">অ্যাকশন হিস্ট্রি ও সামারি রিপোর্ট (Structured Summary)</h5>
                  <p className="text-slate-400 text-[11px] leading-relaxed">
                    কোন কোন ফাইল তৈরি বা এডিট হয়েছে এবং কী কী কমান্ড চলেছে তার ধাপে ধাপে অ্যাকর্ডিয়ন ও সংক্ষিপ্ত, তথ্যবহুল সারাংশ ব্যবহারকারীর সামনে উপস্থাপন।
                  </p>
                  <div className="pt-1.5 border-t border-slate-800/80 flex flex-wrap gap-1 text-[10px] text-slate-500 font-mono">
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">ActionSteps</span>
                    <span className="bg-slate-950 px-1.5 py-0.5 rounded">ModifiedFiles</span>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'skills' && (
            <div className="space-y-2">
              {skillsError && (
                <div role="alert" className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-[11px]">{skillsError}</div>
              )}
              {skillsLoading && skills.length === 0 && (
                <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800 text-slate-400 text-[11px]">Loading skills…</div>
              )}
              <input
                type="text"
                value={skillFilter}
                onChange={(e) => { setSkillFilter(e.target.value); }}
                placeholder="Filter skills by name, category or description…"
                aria-label="Filter skills"
                className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white text-xs focus:outline-none focus:border-indigo-500"
              />
              <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
                <div className="md:col-span-5 space-y-1.5 max-h-[420px] overflow-y-auto pr-1">
                  {filteredSkills.slice(0, 100).map((skill) => (
                    <button
                      key={skill.name}
                      onClick={() => { setSelectedSkill(skill); scrollDetailIntoView(skillDetailRef); }}
                      className={`w-full text-left p-2.5 rounded-xl border transition-all cursor-pointer ${
                        selectedSkill?.name === skill.name
                          ? 'bg-indigo-600/20 border-indigo-500/40 text-white'
                          : 'bg-slate-900/60 border-slate-800 text-slate-300 hover:bg-slate-900'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-bold text-xs text-indigo-300 break-all">{skill.name}</span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 uppercase flex-shrink-0">{skill.category}</span>
                      </div>
                      <p className="text-[11px] text-slate-400 mt-1 line-clamp-2">{skill.description}</p>
                    </button>
                  ))}
                  {filteredSkills.length > 100 && (
                    <p className="text-[11px] text-slate-500 px-1 py-1">Showing 100 of {filteredSkills.length} — refine the filter to see more.</p>
                  )}
                  {filteredSkills.length === 0 && !skillsLoading && (
                    <p className="text-[11px] text-slate-500 px-1 py-1">{skillsError ? 'No saved skills list to show.' : 'No skills match the filter.'}</p>
                  )}
                </div>
                <div ref={skillDetailRef} className="md:col-span-7 bg-slate-950/80 border border-slate-800 rounded-xl p-4 flex flex-col justify-between max-h-[420px] overflow-y-auto scroll-mt-2">
                  {selectedSkill ? (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2">
                        <h4 className="font-mono font-bold text-sm text-white break-all">{selectedSkill.name}</h4>
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/25 flex-shrink-0">Active in Nexus AI</span>
                      </div>
                      <p className="text-slate-300 leading-relaxed">{selectedSkill.description}</p>
                      <pre className="whitespace-pre-wrap break-all font-mono text-[11px] text-slate-300 bg-slate-900/90 p-3 rounded-xl border border-slate-800 leading-relaxed">
                        {selectedSkill.instructions || 'Loading full skill text…'}
                      </pre>
                      <div className="pt-2 border-t border-slate-800/80">
                        <div className="text-[10px] font-bold text-slate-400 uppercase mb-1.5">Registered Server Tools ({registeredTools.length}):</div>
                        <div className="flex flex-wrap gap-1.5">
                          {registeredTools.map((t) => (
                            <span key={t.name} className="px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-[10px] font-mono text-sky-300">
                              {t.name}
                            </span>
                          ))}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="text-slate-500 text-center py-8">Select a skill to inspect its playbook.</div>
                  )}
                </div>
              </div>
            </div>
          )}

          {activeTab === 'claw' && (
            <div className="space-y-4">
              <div className="p-3.5 bg-slate-900/90 border border-slate-800 rounded-xl space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Cpu className="w-4 h-4 text-sky-400" />
                    <span className="font-bold text-white text-xs">UltraWorkers / Claw Code Harness & Multi-Agent Layer</span>
                  </div>
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/25">
                    Harness Active
                  </span>
                </div>
                <p className="text-slate-400 text-[11px] leading-relaxed">
                  The Claw CLI engine harness directly manages file operations, search/grep, shell execution, health checks (claw doctor), agent client protocol (claw acp), OmO multi-agent coordination (Architect/Executor/Reviewer), OmX execution protocols, and ClawHip event routing.
                </p>
              </div>

              {/* Quick Diagnostic & Status Buttons */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <button
                  onClick={() => void runClawDoctor()}
                  disabled={isRunning}
                  className="p-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-left transition-all cursor-pointer group"
                >
                  <div className="flex items-center gap-1.5 text-emerald-400 font-bold text-xs mb-1">
                    <Activity className="w-3.5 h-3.5" />
                    <span>Claw Doctor</span>
                  </div>
                  <p className="text-[10px] text-slate-400">Environment, port, memory & API health check</p>
                </button>

                <button
                  onClick={() => void runClawStatus()}
                  disabled={isRunning}
                  className="p-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-left transition-all cursor-pointer group"
                >
                  <div className="flex items-center gap-1.5 text-indigo-400 font-bold text-xs mb-1">
                    <Cpu className="w-3.5 h-3.5" />
                    <span>Claw Status</span>
                  </div>
                  <p className="text-[10px] text-slate-400">Inspect harness runtime, uptime & tasks</p>
                </button>

                <button
                  onClick={() => void runClawAcp()}
                  disabled={isRunning}
                  className="p-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-left transition-all cursor-pointer group"
                >
                  <div className="flex items-center gap-1.5 text-amber-400 font-bold text-xs mb-1">
                    <Network className="w-3.5 h-3.5" />
                    <span>Claw ACP</span>
                  </div>
                  <p className="text-[10px] text-slate-400">Agent Client Protocol capabilities & handshake</p>
                </button>

                <button
                  onClick={() => void runClawhip()}
                  disabled={isRunning}
                  className="p-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-left transition-all cursor-pointer group"
                >
                  <div className="flex items-center gap-1.5 text-purple-400 font-bold text-xs mb-1">
                    <Layers className="w-3.5 h-3.5" />
                    <span>ClawHip Events</span>
                  </div>
                  <p className="text-[10px] text-slate-400">Out-of-band commits, PRs & milestones</p>
                </button>
              </div>

              {/* Multi-Agent & Protocol Dispatch Box */}
              <div className="space-y-2.5 p-3.5 bg-slate-950/80 border border-slate-800 rounded-xl">
                <label className="text-[11px] font-bold text-slate-300 block">
                  Task / Directive for Multi-Agent & Workflow Engines:
                </label>
                <textarea
                  rows={2}
                  value={clawTaskInput}
                  onChange={(e) => { setClawTaskInput(e.target.value); }}
                  placeholder="Describe project feature or goal to coordinate across agents..."
                  className="w-full bg-slate-900 border border-slate-700 rounded-xl p-2.5 text-white text-xs focus:outline-none focus:border-indigo-500 resize-none"
                />

                <div className="flex flex-wrap gap-2 justify-end">
                  <button
                    onClick={() => void runOmo()}
                    disabled={isRunning || !clawTaskInput.trim()}
                    className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl font-semibold flex items-center gap-1.5 text-xs cursor-pointer"
                    title="Orchestrate Architect -> Executor -> Reviewer"
                  >
                    {isRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Bot className="w-3.5 h-3.5" />}
                    <span>OmO (Multi-Agent)</span>
                  </button>

                  <button
                    onClick={() => void runOmx()}
                    disabled={isRunning || !clawTaskInput.trim()}
                    className="px-3.5 py-2 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white rounded-xl font-semibold flex items-center gap-1.5 text-xs cursor-pointer"
                    title="Generate 3-phase structured execution protocol"
                  >
                    {isRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Layers className="w-3.5 h-3.5" />}
                    <span>OmX (Execution Protocol)</span>
                  </button>

                  <button
                    onClick={() => void runLazyCodex()}
                    disabled={isRunning || !clawTaskInput.trim()}
                    className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-xl font-semibold flex items-center gap-1.5 text-xs cursor-pointer"
                    title="Run Gajae-Code / LazyCodex self-healing engine"
                  >
                    {isRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                    <span>LazyCodex Runner</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'sandbox' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-slate-400">Execute isolated Python, JavaScript, TypeScript, or Bash snippets inside the Nexus Code Execution Sandbox.</p>
                <div className="flex items-center gap-1.5">
                  {(['python', 'javascript', 'typescript', 'bash'] as const).map((lang) => (
                    <button
                      key={lang}
                      onClick={() => {
                        // L6 (r2p2-s26): tapping the already-active
                        // language used to wipe edits with no confirm.
                        if (lang === sandboxLang) return;
                        // C-LOW-21(h): warn before discarding user edits —
                        // switching language resets the snippet to the
                        // starter, so confirm first when the user has
                        // changed the current one.
                        if (lang !== sandboxLang && sandboxCode !== SANDBOX_STARTERS[sandboxLang]) {
                          if (!window.confirm('Switching language will discard your edits in the current snippet. Continue?')) return;
                        }
                        setSandboxLang(lang);
                        setSandboxCode(SANDBOX_STARTERS[lang]);
                      }}
                      className={`px-2.5 py-1 rounded-lg font-mono text-[11px] uppercase border cursor-pointer transition-colors ${
                        sandboxLang === lang
                          ? 'bg-indigo-600/25 border-indigo-500 text-indigo-300 font-bold'
                          : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {lang}
                    </button>
                  ))}
                </div>
              </div>
              <textarea
                rows={8}
                value={sandboxCode}
                onChange={(e) => { setSandboxCode(e.target.value); }}
                spellCheck={false}
                className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-slate-100 font-mono text-xs focus:outline-none focus:border-indigo-500 resize-y leading-relaxed"
              />
              <div className="flex justify-end">
                <button
                  onClick={() => void runSandbox()}
                  disabled={isRunning}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  {isRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                  <span>Run in Sandbox</span>
                </button>
              </div>
            </div>
          )}

          {activeTab === 'functions' && (
            <div className="space-y-2">
              {skillsError && (
                <div role="alert" className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-[11px]">{skillsError}</div>
              )}
              <input
                type="text"
                value={toolFilter}
                onChange={(e) => { setToolFilter(e.target.value); }}
                placeholder="Filter functions by name or description…"
                aria-label="Filter functions"
                className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white text-xs focus:outline-none focus:border-indigo-500"
              />
              <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
                <div className="md:col-span-5 space-y-1.5 max-h-[420px] overflow-y-auto pr-1">
                  {filteredTools.slice(0, 100).map((tool) => (
                    <button
                      key={tool.name}
                      onClick={() => { setSelectedTool(tool); scrollDetailIntoView(toolDetailRef); }}
                      className={`w-full text-left p-2.5 rounded-xl border transition-all cursor-pointer ${
                        selectedTool?.name === tool.name
                          ? 'bg-indigo-600/20 border-indigo-500/40 text-white'
                          : 'bg-slate-900/60 border-slate-800 text-slate-300 hover:bg-slate-900'
                      }`}
                    >
                      <div className="font-mono font-bold text-xs text-sky-300 break-all">{tool.name}</div>
                      <p className="text-[11px] text-slate-400 mt-1 line-clamp-2">{tool.description}</p>
                    </button>
                  ))}
                  {filteredTools.length > 100 && (
                    <p className="text-[11px] text-slate-500 px-1 py-1">Showing 100 of {filteredTools.length} — refine the filter to see more.</p>
                  )}
                  {filteredTools.length === 0 && !skillsLoading && (
                    <p className="text-[11px] text-slate-500 px-1 py-1">{skillsError ? 'No saved functions list to show.' : 'No functions match the filter.'}</p>
                  )}
                </div>
                <div ref={toolDetailRef} className="md:col-span-7 bg-slate-950/80 border border-slate-800 rounded-xl p-4 max-h-[420px] overflow-y-auto scroll-mt-2">
                  {selectedTool ? (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2">
                        <h4 className="font-mono font-bold text-sm text-white break-all">{selectedTool.name}</h4>
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/25 flex-shrink-0">Function Calling Schema</span>
                      </div>
                      <p className="text-slate-300 leading-relaxed">{selectedTool.description}</p>
                      <div>
                        <div className="text-[10px] font-bold text-slate-400 uppercase mb-1.5">JSON Parameters Schema:</div>
                        <pre className="whitespace-pre-wrap break-all font-mono text-[11px] text-emerald-300 bg-slate-900/90 p-3 rounded-xl border border-slate-800 leading-relaxed">
                          {JSON.stringify(selectedTool.parameters || {}, null, 2)}
                        </pre>
                      </div>
                    </div>
                  ) : (
                    <div className="text-slate-500 text-center py-8">Select a registered function to inspect its Gemini Function Calling schema.</div>
                  )}
                </div>
              </div>
            </div>
          )}

          {activeTab === 'debug' && (
            <div className="space-y-3">
              <p className="text-slate-400">Paste stack traces, TypeScript diagnostics, or runtime logs to inspect referenced source lines, run type checks, or view uncommitted diffs.</p>
              <textarea
                rows={4}
                value={debugErrorLog}
                onChange={(e) => { setDebugErrorLog(e.target.value); }}
                placeholder="Paste error log or stack trace (e.g. TypeError at src/App.tsx:120:5)..."
                className="w-full bg-slate-950 border border-slate-800 rounded-xl p-3 text-slate-100 font-mono text-xs focus:outline-none focus:border-indigo-500 resize-y"
              />
              <div className="flex flex-wrap gap-2 items-center">
                <input
                  type="text"
                  value={debugFilePath}
                  onChange={(e) => { setDebugFilePath(e.target.value); }}
                  placeholder="Optional target file path (e.g. src/App.tsx)"
                  className="flex-1 min-w-[200px] bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                />
                <button
                  onClick={() => void runDebugAnalyze()}
                  disabled={isRunning || !debugErrorLog.trim()}
                  className="px-4 py-2 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white rounded-xl font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  {isRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Bug className="w-3.5 h-3.5" />}
                  <span>Analyze Error & Diagnostics</span>
                </button>
                <button
                  onClick={() => void runGitDiff()}
                  disabled={isRunning}
                  className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 rounded-xl font-medium flex items-center gap-1.5 cursor-pointer"
                >
                  <GitBranch className="w-3.5 h-3.5 text-indigo-400" />
                  <span>Inspect Git Diff</span>
                </button>
              </div>
            </div>
          )}

          {activeTab === 'code' && (
            <div className="space-y-4">
              <div className="space-y-2">
                <label className="text-slate-300 font-medium block">Grep Search (Regex / Text across workspace):</label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={grepPattern}
                    onChange={(e) => { setGrepPattern(e.target.value); }}
                    onKeyDown={(e) => { if (e.key === 'Enter') void runGrep(); }}
                    className="flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    onClick={() => void runGrep()}
                    disabled={isRunning}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    {isRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                    <span>Grep</span>
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                <label className="text-slate-300 font-medium block">Find Files by Name / Glob:</label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={globPattern}
                    onChange={(e) => { setGlobPattern(e.target.value); }}
                    onKeyDown={(e) => { if (e.key === 'Enter') void runGlob(); }}
                    className="flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    onClick={() => void runGlob()}
                    disabled={isRunning}
                    className="px-4 py-2 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white rounded-xl font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileSearch className="w-3.5 h-3.5" />
                    <span>Find Files</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'build' && (
            <div className="space-y-3">
              <p className="text-slate-400">Run dual verification: TypeScript type check (<code className="text-indigo-300">tsc --noEmit</code>) + production Vite build (<code className="text-indigo-300">npm run build</code>).</p>
              <button
                onClick={() => void runVerifyBuild()}
                disabled={isRunning}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-xl font-semibold flex items-center gap-2 cursor-pointer"
              >
                {isRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Hammer className="w-3.5 h-3.5" />}
                <span>Run Compile & Lint Verification</span>
              </button>
            </div>
          )}

          {activeTab === 'terminal' && (
            <div className="space-y-3">
              <label className="text-slate-300 font-medium block">Command to execute:</label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={command}
                  onChange={(e) => { setCommand(e.target.value); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') void runBash(); }}
                  placeholder="e.g. ls -la, git status, npm run build"
                  className="flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                />
                <button
                  onClick={() => void runBash()}
                  disabled={isRunning}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  {isRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                  <span>Run</span>
                </button>
              </div>
            </div>
          )}

          {activeTab === 'git' && (
            <div className="flex gap-2.5 flex-wrap">
              <button
                onClick={() => void runGitStatus()}
                disabled={isRunning}
                className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 rounded-xl font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <GitBranch className="w-3.5 h-3.5 text-indigo-400" />
                <span>Git Status</span>
              </button>
              <button
                onClick={() => void runGitDiff()}
                disabled={isRunning}
                className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 rounded-xl font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <GitBranch className="w-3.5 h-3.5 text-amber-400" />
                <span>Git Diff</span>
              </button>
            </div>
          )}

          {activeTab === 'security' && (
            <div className="space-y-2">
              <p className="text-slate-400">Scan project source tree for exposed secrets, API keys, or hardcoded credentials.</p>
              <button
                onClick={() => void runSecurityScan()}
                disabled={isRunning}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-500 text-white rounded-xl font-semibold flex items-center gap-2 cursor-pointer"
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                <span>Scan for Hardcoded Secrets</span>
              </button>
            </div>
          )}

          {activeTab === 'search' && (
            <div className="space-y-3">
              <label className="text-slate-300 font-medium block">Search Query:</label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => { setSearchQuery(e.target.value); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') void runWebSearch(); }}
                  className="flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white text-xs focus:outline-none focus:border-indigo-500"
                />
                <button
                  onClick={() => void runWebSearch()}
                  disabled={isRunning}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  <Search className="w-3.5 h-3.5" />
                  <span>Search</span>
                </button>
              </div>
            </div>
          )}

          {activeTab === 'sql' && (
            <div className="space-y-3">
              <label className="text-slate-300 font-medium block">SQL Query:</label>
              <div className="flex gap-2">
                <textarea
                  rows={2}
                  value={sqlQuery}
                  onChange={(e) => { setSqlQuery(e.target.value); }}
                  className="flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500 resize-none"
                />
                <button
                  onClick={() => void runSql()}
                  disabled={isRunning}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl font-semibold flex items-center gap-1.5 self-end cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>Execute</span>
                </button>
              </div>
            </div>
          )}

          {activeTab === 'design' && (
            <DesignTools />
          )}

          {/* M7 (r2p2-s26): running indicator + Cancel, visible on
              every tab while a tool runs. */}
          {isRunning && (
            <div className="mt-4 rounded-xl bg-slate-900 border border-slate-800 px-3 py-2 flex items-center justify-between gap-2" role="status" aria-live="polite">
              <span className="flex items-center gap-2 text-slate-300 min-w-0">
                <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
                <span className="truncate">Running {runningLabel ?? 'tool'}…</span>
              </span>
              <button
                type="button"
                onClick={cancelRun}
                className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold flex-shrink-0 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          )}

          {/* Terminal / Output Display — only under its own tab (M7). */}
          {output !== null && output.tab === activeTab && (
            <div className="mt-4 rounded-xl bg-black/60 border border-slate-800 p-3 font-mono text-[11px] relative">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-800/80 mb-2 text-slate-500">
                <span className="truncate">Output Console — {output.label}</span>
                <button
                  onClick={() => { void copyOutput(); }}
                  className="flex items-center gap-1 hover:text-slate-200 transition-colors cursor-pointer py-1 flex-shrink-0"
                >
                  {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  <span>{copied ? 'Copied' : copyFailed ? 'Copy failed' : 'Copy'}</span>
                </button>
              </div>
              {output.input && (
                <pre className="whitespace-pre-wrap break-all max-h-24 overflow-y-auto text-sky-300/90 leading-relaxed pb-2 mb-2 border-b border-slate-800/80">
                  {`$ ${output.input}`}
                </pre>
              )}
              <pre className="whitespace-pre-wrap break-all max-h-60 overflow-y-auto text-slate-300 leading-relaxed">
                {output.text}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
