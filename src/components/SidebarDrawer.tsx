import React, { useState, useEffect, useRef } from 'react';
import {
  X,
  Plus,
  MessageSquare,
  Trash2,
  Copy,
  Settings,
  Key,
  Flame,
  Wrench,
  ScrollText,
  Zap,
  Database,
  Bot,
  Cloud
} from 'lucide-react';
import { getAllSessions, getSession, saveSession, deleteSession, duplicateSession, ChatSession, StoredChatMessage } from '../lib/db';
import { newSessionId } from '../lib/sessionId';
import { deleteCloudSession } from '../lib/cloudSessionSync';
import { GoogleSignInButton } from './GoogleSignInButton';
import { useModalKeyboard } from '../lib/useModalKeyboard';
import type { GoogleAuthState } from '../lib/useGoogleAuth';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

const GithubIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
    <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
    <path d="M9 18c-4.51 2-5-2-7-2" />
  </svg>
);

interface SidebarDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  currentSessionId: string | null;
  onSelectSession: (id: string) => void;
  onNewChat: () => void;
  onOpenSettings: () => void;
  onOpenSecrets: () => void;
  onOpenGitHub: () => void;
  onOpenFirebase: () => void;
  onOpenTools: () => void;
  onOpenLogs: () => void;
  onTogglePreview: () => void;
  onOpenAgent?: () => void;
  activeKeysCount: number;
  /** Google sign-in session (user order 2026-12-06 ~00:02): the shared
      useGoogleAuth state from App — the drawer renders the account block
      from it and never fetches the session itself. */
  googleAuth: GoogleAuthState;
  /** R2 voice N1: while a live call runs, switching chats would split
      the record (server keeps recording into the old chat, the UI mirror
      lands in the new one) — the session-switch controls are disabled
      until the call ends. App passes liveCallActive. */
  sessionSwitchDisabled?: boolean;
  /** R2-P3-S27-M3: called (and awaited) before a session delete so
   * App can tombstone its ordered save queue — a queued captured-
   * object save landing after the delete resurrects the session. */
  onBeforeDeleteSession?: (id: string) => Promise<void>;
  /** R2-P3-S27-M3: the delete failed — lift the queue tombstone so
   * saves for the still-existing session flow again. */
  onDeleteSessionAborted?: (id: string) => void;
}

export const SidebarDrawer: React.FC<SidebarDrawerProps> = ({
  isOpen,
  onClose,
  currentSessionId,
  onSelectSession,
  onNewChat,
  onOpenSettings,
  onOpenSecrets,
  onOpenGitHub,
  onOpenFirebase,
  onOpenTools,
  onOpenLogs,
  onOpenAgent,
  activeKeysCount,
  googleAuth,
  sessionSwitchDisabled,
  onBeforeDeleteSession,
  onDeleteSessionAborted,
}) => {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  // Cloud conversations from the app (via Firestore) — merged with the
  // local IndexedDB list below. Empty when the handoff routes are not
  // mounted yet or cloud is not configured; the local list still works.
  const [cloudConvs, setCloudConvs] = useState<Array<{ id: string; title: string; updatedAtMs: number; source?: string }>>([]);
  const [continuingId, setContinuingId] = useState<string | null>(null);
  const [continueError, setContinueError] = useState<string | null>(null);
  // M6 (r2p2-s26): one in-flight drawer action at a time — clone /
  // continue / delete used to race each other (double-tap clone made
  // two copies; two continues raced onSelectSession). The ref flips
  // synchronously so a same-render double-tap is also stopped.
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const actionBusyRef = useRef<string | null>(null);
  const beginAction = (id: string): boolean => {
    if (actionBusyRef.current) return false;
    actionBusyRef.current = id;
    setActionBusyId(id);
    setContinueError(null);
    return true;
  };
  const endAction = () => {
    actionBusyRef.current = null;
    setActionBusyId(null);
  };
  // M9 (r2p2-s26): dialog semantics + Escape + focus trap/return,
  // mirroring the modals.
  const { dialogRef } = useModalKeyboard(isOpen, onClose);

  const loadSessions = () => {
    getAllSessions()
      .then(res => { setSessions(res); })
      .catch(() => {});
  };

  const loadCloudConversations = () => {
    fetch('/api/handoff/conversations')
      .then(async (res) => {
        // 404 = routes not mounted yet; any other non-OK is the same
        // story for the drawer — local sessions still render.
        if (!res.ok) return;
        const d: unknown = await res.json().catch(() => ({}));
        if (isRecord(d) && Array.isArray(d.conversations)) {
          const valid = d.conversations
            .filter(isRecord)
            .filter((c): c is { id: string; title: string; updatedAtMs: number; source?: string } =>
              typeof c.id === 'string' && typeof c.title === 'string' && typeof c.updatedAtMs === 'number',
            );
          setCloudConvs(valid);
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (isOpen) {
      loadSessions();
      loadCloudConversations();
      setContinueError(null);
    }
  }, [isOpen, currentSessionId]);

  // Merged list, deduped by id: a conversation known both locally and in
  // the cloud is one row (opens locally); a cloud-only row shows a
  // Continue button. Newest first.
  const localIds = new Set(sessions.map((s) => s.id));
  const rows: Array<{
    id: string;
    title: string;
    updatedAt: number;
    source: 'local' | 'cloud' | 'both';
    localSession: ChatSession | null;
  }> = [
    ...sessions.map((s) => ({
      id: s.id,
      title: s.title || 'Untitled Project',
      updatedAt: s.updatedAt || s.createdAt || 0,
      source: cloudConvs.some((c) => c.id === s.id) ? ('both' as const) : ('local' as const),
      localSession: s,
    })),
    ...cloudConvs
      .filter((c) => !localIds.has(c.id))
      .map((c) => ({
        id: c.id,
        title: c.title || 'Untitled Project',
        updatedAt: c.updatedAtMs || 0,
        source: 'cloud' as const,
        localSession: null,
      })),
  ].sort((a, b) => b.updatedAt - a.updatedAt);

  // Continue a cloud-only conversation on this site: the server copies it
  // into a local site session (data/chats/<session>.json), then the chat
  // is pulled down into IndexedDB so the app can open it like any local
  // session. If the pull-down fails, an empty local copy under the same
  // id is still saved — the server-side history stays, and the next turn
  // continues from it.
  const handleContinueCloud = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    if (!beginAction(id)) return;
    setContinuingId(id);
    try {
      const res = await fetch(`/api/handoff/${encodeURIComponent(id)}/continue`, { method: 'POST' });
      const d: unknown = await res.json().catch(() => ({}));
      if (!res.ok || !isRecord(d) || typeof d.sessionId !== 'string' || !d.sessionId) {
        throw new Error('continue failed');
      }
      const sessionId = d.sessionId;
      let messages: StoredChatMessage[] = [];
      let chatTitle: string | undefined;
      try {
        const chatRes = await fetch(`/api/chats/${encodeURIComponent(sessionId)}`);
        if (chatRes.ok) {
          const chat: unknown = await chatRes.json().catch(() => null);
          if (isRecord(chat) && Array.isArray(chat.messages)) {
            chatTitle = typeof chat.title === 'string' ? chat.title : undefined;
            messages = chat.messages.filter(isRecord).map((m) => ({
              role: m.role === 'user' ? 'user' : 'model',
              parts: [{ text: typeof m.text === 'string' ? m.text : '' }],
              ...(m.role === 'model' ? { isFinished: true } : {}),
            }));
          }
        }
      } catch {
        // Keep the empty local copy below.
      }
      // M6 (r2p2-s26): never overwrite an existing local session under
      // the returned id — least of all with the empty-messages copy
      // when the pull-down failed.
      const existing = await getSession(sessionId).catch(() => null);
      if (existing) {
        await saveSession({
          ...existing,
          title: chatTitle || existing.title,
          updatedAt: Date.now(),
          messages: messages.length > 0 ? messages : existing.messages,
        });
      } else {
        await saveSession({
          id: sessionId,
          title: chatTitle || (typeof d.title === 'string' && d.title ? d.title : 'Untitled Project'),
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messages,
          mode: 'general',
        });
      }
      loadSessions();
      onSelectSession(sessionId);
      onClose();
    } catch {
      setContinueError('চালিয়ে যাওয়া যায়নি — আবার চেষ্টা করুন।');
    } finally {
      setContinuingId(null);
      endAction();
    }
  };

  const handleDeleteSession = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    if (actionBusyRef.current) return;
    // C-LOW-17: confirm before a destructive delete — one stray tap used
    // to wipe the whole session (chat + saved history) silently.
    const title = sessions.find((s) => s.id === id)?.title || 'Untitled Project';
    if (!window.confirm(`Delete "${title}"? Its chat history will be lost. This cannot be undone.`)) return;
    if (!beginAction(id)) return;
    try {
      // R2-P3-S27-M3: drop + block queued saves for this session and
      // let any running save land BEFORE deleting, or it resurrects.
      await onBeforeDeleteSession?.(id);
      await deleteSession(id);
    } catch {
      onDeleteSessionAborted?.(id);
      // M6 (r2p2-s26): an IndexedDB failure used to be an unhandled
      // rejection with no message and no cloud delete attempted.
      setContinueError('মুছে ফেলা যায়নি — আবার চেষ্টা করুন।');
      endAction();
      return;
    }
    // deleteCloudSession resolves false on failure (never throws) —
    // surface it, or the "deleted" chat quietly reappears from sync.
    const cloudDeleted = await deleteCloudSession(id).catch(() => false);
    loadSessions();
    if (currentSessionId === id) {
      onNewChat();
    }
    // deleteCloudSession also resolves false when signed out (no cloud
    // copy exists) — only warn a signed-in user whose cloud delete
    // actually failed.
    if (!cloudDeleted && googleAuth.user) {
      setContinueError('এই ডিভাইস থেকে মুছে গেছে, কিন্তু ক্লাউড থেকে মোছা যায়নি — চ্যাটটি আবার ফিরে আসতে পারে।');
    }
    endAction();
  };

  // Clone / remix (Step 14): server copies projects/<id>/ + the stored
  // chat, then the IndexedDB session is duplicated under the new id. If
  // the server has nothing for this session yet (chat-only, no turn saved
  // server-side), fall back to a local-only duplicate.
  const handleCloneSession = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    if (!beginAction(id)) return;
    try {
      let serverCloneId: string | null = null;
      let serverCloneTitle: string | undefined;
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(id)}/clone`, { method: 'POST' });
        const d: unknown = await res.json().catch(() => ({}));
        if (res.ok && isRecord(d) && typeof d.sessionId === 'string' && d.sessionId) {
          serverCloneId = d.sessionId;
          serverCloneTitle = typeof d.title === 'string' ? d.title : undefined;
        }
      } catch {
        // Server unreachable — fall through to the local-only duplicate.
      }
      if (serverCloneId) {
        // M6 (r2p2-s26): the server clone EXISTS now. Never fall back
        // to a second local-only clone under a different id (that
        // orphaned the server copy) and never select an id with no
        // local session saved.
        const src = await getSession(id).catch(() => null);
        if (!src) {
          setContinueError('সার্ভারে কপি তৈরি হয়েছে, কিন্তু এই ডিভাইসে মূল চ্যাটটি পাওয়া যায়নি — পেজ রিলোড করে আবার দেখুন।');
          loadSessions();
          return;
        }
        try {
          await duplicateSession(src, serverCloneId, serverCloneTitle);
        } catch {
          setContinueError('সার্ভারে কপি তৈরি হয়েছে, কিন্তু এই ডিভাইসে সেভ করা যায়নি — পেজ রিলোড করে আবার চেষ্টা করুন।');
          loadSessions();
          return;
        }
        loadSessions();
        onSelectSession(serverCloneId);
        onClose();
        return;
      }
      const src = await getSession(id).catch(() => null);
      if (!src) {
        setContinueError('কপি করা যায়নি — মূল চ্যাটটি পাওয়া যায়নি।');
        return;
      }
      const copy = await duplicateSession(src, newSessionId());
      loadSessions();
      onSelectSession(copy.id);
      onClose();
    } catch {
      setContinueError('কপি করা যায়নি — আবার চেষ্টা করুন।');
    } finally {
      endAction();
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[110] flex">
      {/* Backdrop */}
      <div 
        className="fixed inset-0 bg-black/60 backdrop-blur-xs transition-opacity"
        onClick={onClose}
      />

      {/* Drawer */}
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Menu — chats and settings" tabIndex={-1} className="relative w-80 max-w-[85vw] bg-[#0b1329] border-r border-slate-800 flex flex-col h-full shadow-2xl z-10 animate-slide-right">
        {/* Top Header */}
        <div className="p-4 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-indigo-600 flex items-center justify-center shadow-lg shadow-indigo-600/30">
              <Zap className="w-4 h-4 text-white" />
            </div>
            <div>
              <h2 className="font-bold text-white text-sm leading-tight">Nexus AI</h2>
              <span className="text-[10px] text-slate-400 font-mono">Build Orchestrator</span>
            </div>
          </div>
          <button
            data-modal-autofocus
            onClick={onClose}
            aria-label="Close menu"
            className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Google sign-in account block (2026-12-06): directly under the
            drawer header, above New Chat — the only place visible without
            scrolling in a 272px-wide drawer at 360px. NOTHING goes in
            either header row — both are already at their 360px budget. */}
        <GoogleSignInButton auth={googleAuth} variant="drawer" />

        {/* New Chat Button */}
        <div className="p-3">
          <button
            onClick={() => {
              onNewChat();
              onClose();
            }}
            disabled={sessionSwitchDisabled}
            title={sessionSwitchDisabled ? 'End the live call to start a new chat' : undefined}
            className="w-full py-2.5 px-3.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl font-semibold text-xs flex items-center justify-center gap-2 transition-all shadow-lg shadow-indigo-600/20 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>New Chat Canvas</span>
          </button>
        </div>

        {/* Sessions List */}
        <div className="flex-1 overflow-y-auto px-3 py-2 space-y-1 text-xs">
          <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider px-2 py-1 flex items-center gap-1.5">
            <Database className="w-3 h-3" />
            <span>Recent Projects & Chats</span>
          </div>

          {continueError && (
            <div role="alert" className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-[11px] leading-relaxed">
              {continueError}
            </div>
          )}

          {rows.length === 0 ? (
            <div className="p-4 text-center text-slate-500 text-[11px]">
              No past sessions saved. Start building!
            </div>
          ) : (
            rows.map((row) => {
              const isSelected = row.localSession !== null && row.id === currentSessionId;
              const isCloudOnly = row.source === 'cloud';
              return (
                <div
                  key={row.id}
                  // M9 (r2p2-s26): session rows were mouse/touch-only —
                  // keyboard users could not open a chat at all.
                  role={isCloudOnly ? undefined : 'button'}
                  tabIndex={isCloudOnly || sessionSwitchDisabled ? undefined : 0}
                  aria-label={isCloudOnly ? undefined : `Open chat: ${row.title}`}
                  aria-current={isSelected ? 'true' : undefined}
                  onKeyDown={(e) => {
                    // Nested Clone/Delete/Continue buttons keep their own
                    // Enter/Space — never open the chat from their keypress.
                    if (e.target !== e.currentTarget) return;
                    if (isCloudOnly || sessionSwitchDisabled || actionBusyId) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectSession(row.id);
                      onClose();
                    }
                  }}
                  onClick={() => {
                    if (isCloudOnly || sessionSwitchDisabled || actionBusyId) return;
                    onSelectSession(row.id);
                    onClose();
                  }}
                  title={sessionSwitchDisabled ? 'End the live call to switch chats' : undefined}
                  className={`group flex items-center justify-between p-2.5 rounded-xl transition-all ${
                    sessionSwitchDisabled
                      ? 'opacity-50 cursor-not-allowed'
                      : isCloudOnly
                      ? 'text-slate-300 hover:bg-slate-800/80 hover:text-white cursor-default'
                      : isSelected
                        ? 'bg-indigo-600/20 text-indigo-300 border border-indigo-500/30 cursor-pointer'
                        : 'text-slate-300 hover:bg-slate-800/80 hover:text-white cursor-pointer'
                  }`}
                >
                  <div className="flex items-center gap-2.5 overflow-hidden">
                    {isCloudOnly ? (
                      <Cloud className="w-3.5 h-3.5 flex-shrink-0 text-sky-400" />
                    ) : (
                      <MessageSquare className="w-3.5 h-3.5 flex-shrink-0 text-slate-400 group-hover:text-indigo-400" />
                    )}
                    <span className="truncate text-xs font-medium">
                      {row.title}
                    </span>
                    {row.source === 'both' && (
                      <span className="flex-shrink-0 text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/30" title="অ্যাপেও আছে">
                        অ্যাপ
                      </span>
                    )}
                  </div>

                  {isCloudOnly ? (
                    <button
                      onClick={(e) => { void handleContinueCloud(e, row.id); }}
                      disabled={continuingId === row.id || sessionSwitchDisabled || actionBusyId !== null}
                      className="flex-shrink-0 px-2 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-[11px] font-semibold transition-colors cursor-pointer"
                      title={sessionSwitchDisabled ? 'End the live call to switch chats' : 'অ্যাপের এই কথোপকথনটি এখানে চালিয়ে যান'}
                    >
                      {continuingId === row.id ? 'খোলা হচ্ছে…' : 'চালিয়ে যান'}
                    </button>
                  ) : (
                    <div className={`flex items-center gap-0.5 transition-opacity ${
                      isSelected
                        ? 'opacity-100'
                        : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100'
                    }`}>
                      {/* R3 N3/N5: p-1.5 (24px targets, were 22px) +
                          aria-labels matching the titles. */}
                      <button
                        onClick={(e) => { void handleCloneSession(e, row.id); }}
                        disabled={sessionSwitchDisabled || actionBusyId !== null}
                        className="p-1.5 text-slate-500 hover:text-indigo-400 disabled:opacity-50 rounded transition-opacity"
                        title={sessionSwitchDisabled ? 'End the live call to switch chats' : 'Clone / remix this project'}
                        aria-label={sessionSwitchDisabled ? 'End the live call to switch chats' : 'Clone / remix this project'}
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={(e) => { void handleDeleteSession(e, row.id); }}
                        disabled={sessionSwitchDisabled || actionBusyId !== null}
                        className="p-1.5 text-slate-500 hover:text-rose-400 rounded transition-opacity"
                        title="Delete session"
                        aria-label="Delete session"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Bottom Menu Items */}
        <div className="p-3 border-t border-slate-800 space-y-1 text-xs">
          {onOpenAgent && (
            <button
              onClick={() => { onClose(); onOpenAgent(); }}
              className="w-full flex items-center gap-2.5 p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
            >
              <Bot className="w-4 h-4 text-indigo-400" />
              <span>অ্যাসিস্ট্যান্ট</span>
            </button>
          )}

          <button
            onClick={() => { onClose(); onOpenSecrets(); }}
            className="w-full flex items-center justify-between p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
          >
            <div className="flex items-center gap-2.5">
              <Key className="w-4 h-4 text-sky-400" />
              <span>API Secrets & Keys</span>
            </div>
            {activeKeysCount > 0 && (
              <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-emerald-500/20 text-emerald-300 font-mono border border-emerald-500/30">
                {activeKeysCount}
              </span>
            )}
          </button>

          <button
            onClick={() => { onClose(); onOpenGitHub(); }}
            className="w-full flex items-center gap-2.5 p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
          >
            <GithubIcon className="w-4 h-4 text-slate-400" />
            <span>GitHub Sync</span>
          </button>

          <button
            onClick={() => { onClose(); onOpenFirebase(); }}
            className="w-full flex items-center gap-2.5 p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
          >
            <Flame className="w-4 h-4 text-amber-400" />
            <span>Firebase & Rules</span>
          </button>

          <button
            onClick={() => { onClose(); onOpenTools(); }}
            className="w-full flex items-center gap-2.5 p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
          >
            <Wrench className="w-4 h-4 text-indigo-400" />
            <span>System Tools</span>
          </button>

          <button
            onClick={() => { onClose(); onOpenLogs(); }}
            className="w-full flex items-center gap-2.5 p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
          >
            <ScrollText className="w-4 h-4 text-rose-400" />
            <span>System Logs</span>
          </button>

          <button
            onClick={() => { onClose(); onOpenSettings(); }}
            className="w-full flex items-center gap-2.5 p-2 rounded-xl text-slate-300 hover:bg-slate-800/80 hover:text-white transition-colors"
          >
            <Settings className="w-4 h-4 text-slate-400" />
            <span>Settings</span>
          </button>
        </div>
      </div>
    </div>
  );
};
