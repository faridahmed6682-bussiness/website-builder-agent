import React, { useState, useEffect, useRef } from 'react';
import { 
  X, 
  ScrollText, 
  RefreshCw, 
  Trash2, 
  Key, 
  AlertTriangle 
} from 'lucide-react';
import { useModalKeyboard } from '../lib/useModalKeyboard';
import { parseJsonSafe, SERVER_WAKING_MESSAGE } from './SecretsModal';

interface LogsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenSecrets?: () => void;
}

// Log entry shape, mirroring the server's SystemLogEntry
// (server/agent/apiOrchestrator.ts) as served by GET /api/system-logs.
// All fields optional: the payload arrives as unknown JSON and is narrowed
// through toLogEntry below, so a missing/malformed field degrades to
// undefined instead of an unsafe value flowing into state and the UI.
// `text` is not a server field — the UI renders `message || text`, so it
// is tolerated from other payloads.
type LogLevel = 'error' | 'warn' | 'info' | 'success';

interface LogEntry {
  id?: string;
  timestamp?: number;
  level?: LogLevel;
  message?: string;
  text?: string;
  details?: string;
  keyName?: string;
  model?: string;
}

// ---- Unknown-JSON narrowing helpers -------------------------------------
// fetch().json() returns `any`; every access below goes through these
// guards. (Same helpers as GitHubSyncModal.tsx / Dashboard.tsx.)
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function asLogLevel(value: unknown): LogLevel | undefined {
  return value === 'error' || value === 'warn' || value === 'info' || value === 'success'
    ? value
    : undefined;
}

function toLogEntry(value: unknown): LogEntry | null {
  if (!isRecord(value)) return null;
  return {
    id: asString(value.id),
    timestamp: asNumber(value.timestamp),
    level: asLogLevel(value.level),
    message: asString(value.message),
    text: asString(value.text),
    details: asString(value.details),
    keyName: asString(value.keyName),
    model: asString(value.model),
  };
}

// The server answers `{ logs: [...] }`; a bare array is also accepted.
function toLogEntries(value: unknown): LogEntry[] {
  const rawList: unknown = isUnknownArray(value) ? value : isRecord(value) ? value.logs : undefined;
  if (!isUnknownArray(rawList)) return [];
  const entries: LogEntry[] = [];
  for (const item of rawList) {
    const entry = toLogEntry(item);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

export const LogsModal: React.FC<LogsModalProps> = ({ isOpen, onClose, onOpenSecrets }) => {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  // C-LOW-18: fetch failure message — shown instead of "No logs recorded
  // for this filter" when the fetch itself failed.
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'error' | 'warn' | 'info' | 'success'>('all');
  // R2-P2-S25-L12: serialize fetch/clear so they cannot resurrect logs.
  const busyRef = useRef(false);

  const fetchLogs = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setIsLoading(true);
    try {
      const res = await fetch('/api/system-logs');
      // C-LOW-18: check res.ok BEFORE touching logs — a failed fetch must
      // never wipe the list to [] and masquerade as "no logs".
      if (!res.ok) throw new Error(`Logs request failed (HTTP ${String(res.status)})`);
      // R2-P1-S25-L13: a 200 HTML wake-up body used to throw a raw
      // SyntaxError from res.json() into the error box. parseJsonSafe
      // returns null for non-JSON, so say plainly the server is waking.
      const data: unknown = await parseJsonSafe(res);
      if (data === null) throw new Error('The server is waking up — please try again in a few seconds.');
      setLogs(toLogEntries(data));
      setFetchError(null);
    } catch (err: unknown) {
      console.warn("Failed to fetch logs:", err);
      const message = err instanceof Error ? err.message : undefined;
      setFetchError(message || 'Could not load logs — check the server and retry.');
    } finally {
      busyRef.current = false;
      setIsLoading(false);
    }
  };

  const clearLogs = async () => {
    if (busyRef.current) return;
    if (!window.confirm('Clear all system logs? This cannot be undone.')) return;
    busyRef.current = true;
    try {
      const res = await fetch('/api/system-logs', { method: 'DELETE' });
      const data: unknown = await parseJsonSafe(res);
      // R2-P2-S25-L12: 200 wake-up HTML is not a confirmed clear.
      if (res.ok && data === null) {
        setFetchError(SERVER_WAKING_MESSAGE);
        return;
      }
      // M3 (slice 26): only wipe the list when the server confirms the
      // delete — the same rule fetchLogs already follows. On HTTP
      // 403/500 the old code showed an empty list as if the logs were
      // cleared, and the next refresh restored them.
      if (!res.ok) {
        setFetchError(`Could not clear logs (HTTP ${String(res.status)}) — the logs are still on the server.`);
        return;
      }
      setLogs([]);
      setFetchError(null);
    } catch (err) {
      console.warn("Failed to clear logs:", err);
      setFetchError('Could not clear logs — check the server and retry.');
    } finally {
      busyRef.current = false;
    }
  };

  useEffect(() => {
    if (isOpen) {
      void fetchLogs();
    }
  }, [isOpen]);

  // R3 S05 F2: Escape-to-close + focus trap + focus into the dialog on
  // open + focus return on close, like the other dialogs. The CoderView
  // trigger lives inside the phone More menu, so on close focus returns
  // to the More button when the trigger is hidden by then.
  const { dialogRef } = useModalKeyboard(isOpen, onClose, {
    fallbackFocusSelector: '[aria-label="More actions"]',
  });

  if (!isOpen) return null;

  const filteredLogs = logs.filter(log => {
    if (filter === 'all') return true;
    return log.level === filter;
  });

  const getLevelBadge = (level: LogLevel | undefined) => {
    switch (level) {
      case 'error':
        return <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-400 font-bold text-[9px]">ERR</span>;
      case 'warn':
        return <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-400 font-bold text-[9px]">WARN</span>;
      case 'success':
        return <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400 font-bold text-[9px]">OK</span>;
      default:
        return <span className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-400 font-bold text-[9px]">INFO</span>;
    }
  };

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} onClick={(e) => { e.stopPropagation(); }} className="w-full max-w-2xl bg-[#0b1329] border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-rose-500/20 text-rose-400 border border-rose-500/30 flex items-center justify-center">
              <ScrollText className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">System Diagnostics & Logs</h3>
              <p className="text-[11px] text-slate-400">View real-time API rate limits, tool executions, and server logs</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => void fetchLogs()}
              disabled={isLoading}
              className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors"
              title="Refresh logs"
              aria-label="Refresh logs"
            >
              <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
            </button>
            <button
              onClick={() => void clearLogs()}
              className="p-1.5 text-slate-400 hover:text-rose-400 rounded-lg hover:bg-slate-800 transition-colors"
              title="Clear all logs"
              aria-label="Clear all logs"
            >
              <Trash2 className="w-4 h-4" />
            </button>
            <button 
              data-modal-autofocus
              onClick={onClose}
              aria-label="Close logs"
              className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Filters */}
        <div className="px-5 py-2.5 border-b border-slate-800/80 flex items-center justify-between gap-2 text-xs bg-slate-900/50">
          <div className="flex gap-1.5">
            {(['all', 'error', 'warn', 'info', 'success'] as const).map(f => (
              <button
                key={f}
                onClick={() => { setFilter(f); }}
                className={`px-2.5 py-1 rounded-lg capitalize font-medium text-[11px] transition-colors ${
                  filter === f ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:bg-slate-800'
                }`}
              >
                {f}
              </button>
            ))}
          </div>

          {onOpenSecrets && (
            <button
              onClick={() => { onClose(); onOpenSecrets(); }}
              // R4 N2: py-1 (24.5px) — was unpadded ~17px.
              className="flex items-center gap-1.5 text-sky-400 hover:text-sky-300 font-semibold text-[11px] py-1"
            >
              <Key className="w-3.5 h-3.5" />
              <span>Manage API Keys</span>
            </button>
          )}
        </div>

        {/* Log Entries */}
        <div className="p-4 overflow-y-auto space-y-2 flex-1 font-mono text-[11px]">
          {fetchError && (
            <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 flex flex-wrap items-center gap-2">
              <p className="flex-1 min-w-[180px] text-rose-300 font-sans text-xs flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" /> {fetchError}
              </p>
              <button
                onClick={() => void fetchLogs()}
                disabled={isLoading}
                className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg font-sans text-xs cursor-pointer disabled:opacity-50"
              >
                Retry
              </button>
            </div>
          )}
          {filteredLogs.length === 0 && !fetchError ? (
            <div className="p-8 text-center text-slate-500 font-sans text-xs">
              No logs recorded for this filter.
            </div>
          ) : (
            filteredLogs.map((log, idx) => (
              <div 
                key={log.id || idx}
                className="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 flex items-start gap-2.5 hover:border-slate-700 transition-colors"
              >
                <div className="mt-0.5">{getLevelBadge(log.level)}</div>
                <div className="flex-1 overflow-hidden">
                  <div className="flex items-center justify-between gap-2 mb-0.5">
                    <span className="font-bold text-slate-300 break-words min-w-0" title={log.message || log.text}>
                      {log.message || log.text}
                    </span>
                    <span className="text-[10px] text-slate-500 flex-shrink-0">
                      {log.timestamp ? new Date(log.timestamp).toLocaleTimeString() : ''}
                    </span>
                  </div>
                  {log.details && (
                    <div className="text-[10px] text-slate-400 whitespace-pre-wrap break-all bg-black/40 p-2 rounded-lg mt-1 border border-slate-800/80 font-mono">
                      {log.details}
                    </div>
                  )}
                  {log.keyName && (
                    <div className="text-[9px] text-slate-500 mt-1">
                      Key: <span className="text-slate-400">{log.keyName}</span> | Model: <span className="text-slate-400">{log.model}</span>
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-800 flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl font-medium text-xs cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
