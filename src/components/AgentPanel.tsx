import React, { useState, useEffect, useRef } from 'react';
import { X, Bot, Save, Cloud, HardDrive, RefreshCw, History } from 'lucide-react';
import { useModalKeyboard } from '../lib/useModalKeyboard';
import { parseJsonSafe, SERVER_WAKING_MESSAGE } from './SecretsModal';

// Assistant panel — name, personality and durable memory, shared with the
// app (see docs/CHAT_AGENT_SITE.md). Talks to the persona + memory-status
// endpoints; when those routes are not mounted yet (server work in
// progress) every fetch fails soft: a plain note, never a crash, and the
// form stays disabled until the server answers.

type Personality = 'warm' | 'playful' | 'concise';

interface PersonaSnapshot {
  assistantName: string;
  personality: Personality;
  memoryText: string;
  characterText: string;
  identityText: string;
  updatedAtMs: number | null;
  source: 'local' | 'cloud';
}

interface MemoryStatus {
  mode: 'local' | 'cloud';
  configured: boolean;
  uidLinked: boolean;
  uid: string | null;
  counts: { facts: number; conversations: number };
  lastSyncAtMs: number | null;
}

// R1 F6: per-chat memory status (GET /api/chat-memory/status) + the
// current chat's stored memory (GET /api/chat-memory/:conversationId).
// The server has no clear/delete endpoint for per-chat memory, so the
// panel shows state only — no clear action until the server supports one.
interface ChatMemoryStatus {
  mode: 'local' | 'cloud';
  configured: boolean;
  uidLinked: boolean;
  counts: { chatsWithMemory: number };
}

interface ChatMemorySnapshot {
  summary: string;
  summarizedTurnCount: number;
  decisions: number;
  workDone: number;
  openItems: number;
  updatedAtMs: number | null;
}

interface AgentPanelProps {
  isOpen: boolean;
  onClose: () => void;
  /** Current chat/session id — per-chat memory is keyed by it. When
      absent only the global per-chat status is shown. */
  conversationId?: string | null;
}

const PERSONALITY_LABELS: Array<{ value: Personality; label: string }> = [
  { value: 'warm', label: 'উষ্ণ ও মার্জিত (Warm)' },
  { value: 'playful', label: 'প্রাণবন্ত ও বন্ধুসুলভ (Playful)' },
  { value: 'concise', label: 'সংক্ষিপ্ত ও সরাসরি (Concise)' },
];

const EMPTY_PERSONA: PersonaSnapshot = {
  assistantName: '',
  personality: 'warm',
  memoryText: '',
  characterText: '',
  identityText: '',
  updatedAtMs: null,
  source: 'local',
};

function isPersonality(v: unknown): v is Personality {
  return v === 'warm' || v === 'playful' || v === 'concise';
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

export const AgentPanel: React.FC<AgentPanelProps> = ({ isOpen, onClose, conversationId = null }) => {
  const [persona, setPersona] = useState<PersonaSnapshot>(EMPTY_PERSONA);
  const [personaAvailable, setPersonaAvailable] = useState(false);
  const [personaLoading, setPersonaLoading] = useState(false);
  const [personaError, setPersonaError] = useState<string | null>(null);
  const [memoryStatus, setMemoryStatus] = useState<MemoryStatus | null>(null);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [chatMemoryStatus, setChatMemoryStatus] = useState<ChatMemoryStatus | null>(null);
  const [chatMemoryError, setChatMemoryError] = useState<string | null>(null);
  const [chatMemory, setChatMemory] = useState<ChatMemorySnapshot | null>(null);
  const [chatMemoryLoading, setChatMemoryLoading] = useState(false);
  const [chatMemoryNotFound, setChatMemoryNotFound] = useState(false);
  // R2-P2-S25-L5: a failed chat-memory fetch is "unknown", not "none yet".
  const [chatMemoryLoadError, setChatMemoryLoadError] = useState<string | null>(null);
  // R2-P2-S25-L5: last loaded/saved persona — unsaved edits are dirty
  // against this and must not be silently discarded on close/reopen.
  const loadedPersonaRef = useRef<PersonaSnapshot | null>(null);
  const personaRef = useRef<PersonaSnapshot>(EMPTY_PERSONA);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => { personaRef.current = persona; }, [persona]);
  const isPersonaDirty = (): boolean => {
    const loaded = loadedPersonaRef.current;
    if (!loaded) return false;
    const p = personaRef.current;
    return p.assistantName !== loaded.assistantName || p.personality !== loaded.personality
      || p.memoryText !== loaded.memoryText || p.characterText !== loaded.characterText
      || p.identityText !== loaded.identityText;
  };
  const requestClose = (): void => {
    if (isPersonaDirty() && !window.confirm('সংরক্ষণ না করা পরিবর্তন আছে — বন্ধ করলে সেগুলো হারিয়ে যাবে। তবু বন্ধ করবেন?')) return;
    onClose();
  };
  const { dialogRef } = useModalKeyboard(isOpen, requestClose);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    // R2-P2-S25-L5: reset stale status so previous counts never show on
    // reopen (and never linger forever after a failed refetch).
    setMemoryStatus(null);
    setChatMemory(null);
    setChatMemoryLoadError(null);
    setPersonaLoading(true);
    setPersonaError(null);
    setMemoryError(null);
    setChatMemoryError(null);
    setChatMemoryStatus(null);
    setChatMemoryNotFound(false);
    setSaveMessage(null);
    setSaveError(null);

    // Persona snapshot — 404 means the route is not mounted yet; any other
    // failure means the server could not be reached. Both are plain notes.
    fetch('/api/persona')
      .then(async (res) => {
        // R2-P2-S25-M2: 200 HTML wake-up body must NOT load as an empty
        // persona — Save would then overwrite the real one with blanks.
        const raw: unknown = await parseJsonSafe(res);
        if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
        if (!isRecord(raw) || typeof raw.assistantName !== 'string') throw new Error(SERVER_WAKING_MESSAGE);
        if (cancelled) return;
        const d = raw;
        const loaded: PersonaSnapshot = {
          assistantName: typeof d.assistantName === 'string' ? d.assistantName : '',
          personality: isPersonality(d.personality) ? d.personality : 'warm',
          memoryText: typeof d.memoryText === 'string' ? d.memoryText : '',
          characterText: typeof d.characterText === 'string' ? d.characterText : '',
          identityText: typeof d.identityText === 'string' ? d.identityText : '',
          updatedAtMs: typeof d.updatedAtMs === 'number' ? d.updatedAtMs : null,
          source: d.source === 'cloud' ? 'cloud' : 'local',
        };
        const wasDirty = isPersonaDirty();
        loadedPersonaRef.current = loaded;
        // Keep unsaved edits from a previous open instead of discarding.
        if (!wasDirty) setPersona(loaded);
        setPersonaAvailable(true);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setPersonaAvailable(false);
        setPersonaError(err instanceof Error && err.message === SERVER_WAKING_MESSAGE
          ? SERVER_WAKING_MESSAGE
          : 'সহকারীর তথ্য এখনো লোড করা যায়নি — সার্ভার আপডেটের অপেক্ষায় আছে।');
      })
      .finally(() => {
        if (!cancelled) setPersonaLoading(false);
      });

    // Memory status — independent of the persona fetch, so one failing
    // endpoint never hides the other.
    fetch('/api/memory/status')
      .then(async (res) => {
        const raw: unknown = await parseJsonSafe(res);
        if (!res.ok || !isRecord(raw)) throw new Error(`HTTP ${String(res.status)}`);
        if (cancelled) return;
        const d = raw;
        const counts = isRecord(d.counts) ? d.counts : null;
        setMemoryStatus({
          mode: d.mode === 'cloud' ? 'cloud' : 'local',
          configured: d.configured === true,
          uidLinked: d.uidLinked === true,
          uid: typeof d.uid === 'string' ? d.uid : null,
          counts: {
            facts: counts && typeof counts.facts === 'number' ? counts.facts : 0,
            conversations: counts && typeof counts.conversations === 'number' ? counts.conversations : 0,
          },
          lastSyncAtMs: typeof d.lastSyncAtMs === 'number' ? d.lastSyncAtMs : null,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setMemoryError('মেমোরির অবস্থা জানা যায়নি।');
      });

    // Per-chat memory status — independent of the other fetches, so one
    // failing endpoint never hides the others (R1 F6).
    fetch('/api/chat-memory/status')
      .then(async (res) => {
        const raw: unknown = await parseJsonSafe(res);
        if (!res.ok || !isRecord(raw)) throw new Error(`HTTP ${String(res.status)}`);
        if (cancelled) return;
        const d = raw;
        const counts = isRecord(d.counts) ? d.counts : null;
        setChatMemoryStatus({
          mode: d.mode === 'cloud' ? 'cloud' : 'local',
          configured: d.configured === true,
          uidLinked: d.uidLinked === true,
          counts: {
            chatsWithMemory: counts && typeof counts.chatsWithMemory === 'number' ? counts.chatsWithMemory : 0,
          },
        });
      })
      .catch(() => {
        if (cancelled) return;
        setChatMemoryError('প্রতি-চ্যাট মেমোরির অবস্থা জানা যায়নি।');
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  // Per-chat memory for the current chat — refetches when the panel opens
  // or the chat changes. A null memory means this chat has stored nothing
  // yet (not an error).
  useEffect(() => {
    if (!isOpen || !conversationId) {
      setChatMemory(null);
      setChatMemoryNotFound(false);
      setChatMemoryLoading(false);
      return;
    }
    let cancelled = false;
    setChatMemoryLoading(true);
    setChatMemoryNotFound(false);
    setChatMemoryLoadError(null);
    fetch(`/api/chat-memory/${encodeURIComponent(conversationId)}`)
      .then(async (res) => {
        const raw: unknown = await parseJsonSafe(res);
        if (!res.ok || !isRecord(raw)) throw new Error(`HTTP ${String(res.status)}`);
        if (cancelled) return;
        const mem = isRecord(raw.memory) ? raw.memory : null;
        if (!mem) {
          setChatMemory(null);
          setChatMemoryNotFound(true);
          return;
        }
        setChatMemory({
          summary: typeof mem.summary === 'string' ? mem.summary : '',
          summarizedTurnCount: typeof mem.summarizedTurnCount === 'number' ? mem.summarizedTurnCount : 0,
          decisions: Array.isArray(mem.decisions) ? mem.decisions.length : 0,
          workDone: Array.isArray(mem.workDone) ? mem.workDone.length : 0,
          openItems: Array.isArray(mem.openItems) ? mem.openItems.length : 0,
          updatedAtMs: typeof mem.updatedAtMs === 'number' ? mem.updatedAtMs : null,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setChatMemory(null);
        setChatMemoryNotFound(false);
        setChatMemoryLoadError('এই চ্যাটের মেমোরি এখন জানা যায়নি — সার্ভার থেকে উত্তর আসেনি।');
      })
      .finally(() => {
        if (!cancelled) setChatMemoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, conversationId]);

  const handleSave = async () => {
    setSaving(true);
    setSaveMessage(null);
    setSaveError(null);
    try {
      const res = await fetch('/api/persona', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assistantName: persona.assistantName,
          personality: persona.personality,
          memoryText: persona.memoryText,
          characterText: persona.characterText,
          identityText: persona.identityText,
        }),
      });
      // R2-P2-S25-M2: only claim success on a JSON body confirming the
      // save — a 200 wake-up page stored nothing.
      const d: unknown = await parseJsonSafe(res);
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
      if (!isRecord(d) || typeof d.assistantName !== 'string') throw new Error(SERVER_WAKING_MESSAGE);
      {
        const nextName = d.assistantName;
        setPersona((prev) => ({
          ...prev,
          assistantName: nextName,
          personality: isPersonality(d.personality) ? d.personality : prev.personality,
          memoryText: typeof d.memoryText === 'string' ? d.memoryText : prev.memoryText,
          characterText: typeof d.characterText === 'string' ? d.characterText : prev.characterText,
          identityText: typeof d.identityText === 'string' ? d.identityText : prev.identityText,
          updatedAtMs: typeof d.updatedAtMs === 'number' ? d.updatedAtMs : prev.updatedAtMs,
          source: d.source === 'cloud' ? 'cloud' : prev.source,
        }));
      }
      loadedPersonaRef.current = { ...personaRef.current, assistantName: d.assistantName };
      setSaveMessage('সংরক্ষিত হয়েছে ✓ — অ্যাপ ও সাইটে একই থাকবে।');
    } catch (err: unknown) {
      setSaveError(err instanceof Error && err.message === SERVER_WAKING_MESSAGE
        ? SERVER_WAKING_MESSAGE
        : 'সংরক্ষণ করা যায়নি — আবার চেষ্টা করুন।');
    } finally {
      setSaving(false);
    }
  };

  if (!isOpen) return null;

  const memoryLine = (() => {
    if (memoryError) return memoryError;
    if (!memoryStatus) return 'মেমোরির অবস্থা লোড হচ্ছে…';
    if (memoryStatus.mode === 'cloud') {
      const sync = memoryStatus.lastSyncAtMs
        ? ` · শেষ সিঙ্ক: ${new Date(memoryStatus.lastSyncAtMs).toLocaleString('bn-BD')}`
        : ' · এখনো সিঙ্ক হয়নি';
      return `ক্লাউড সংযুক্ত — ${String(memoryStatus.counts.facts)}টি তথ্য, ${String(memoryStatus.counts.conversations)}টি কথোপকথন${sync}`;
    }
    return 'শুধু এই সাইটে সংরক্ষিত (Local only) — ক্লাউড সংযুক্ত হয়নি।';
  })();

  const chatMemoryLine = (() => {
    if (chatMemoryError) return chatMemoryError;
    if (!chatMemoryStatus) return 'প্রতি-চ্যাট মেমোরির অবস্থা লোড হচ্ছে…';
    const total = chatMemoryStatus.counts.chatsWithMemory;
    const where = chatMemoryStatus.mode === 'cloud' ? 'ক্লাউডে' : 'এই সাইটে';
    return total > 0
      ? `${String(total)}টি চ্যাটে মেমোরি আছে (${where})`
      : `কোনো চ্যাটে এখনো মেমোরি জমা হয়নি (${where})`;
  })();

  const currentChatMemoryLine = (() => {
    if (!conversationId) return null;
    if (chatMemoryLoadError) return chatMemoryLoadError;
    if (chatMemoryLoading) return 'এই চ্যাটের মেমোরি লোড হচ্ছে…';
    if (chatMemoryNotFound || !chatMemory) return 'এই চ্যাটে এখনো কোনো মেমোরি জমা হয়নি।';
    const parts = [
      `সারাংশে ${String(chatMemory.summarizedTurnCount)}টি টার্ন`,
      `${String(chatMemory.decisions)}টি সিদ্ধান্ত`,
      `${String(chatMemory.workDone)}টি কাজের বিবরণ`,
      `${String(chatMemory.openItems)}টি খোলা বিষয়`,
    ];
    const updated = chatMemory.updatedAtMs
      ? ` · শেষ আপডেট: ${new Date(chatMemory.updatedAtMs).toLocaleString('bn-BD')}`
      : '';
    return `এই চ্যাট: ${parts.join(' · ')}${updated}`;
  })();

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in" onClick={requestClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="অ্যাসিস্ট্যান্ট" tabIndex={-1} onClick={(e) => { e.stopPropagation(); }} className="w-full max-w-lg bg-[#0b1329] border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between flex-shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-600/20 text-indigo-400 border border-indigo-500/30 flex items-center justify-center">
              <Bot className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">অ্যাসিস্ট্যান্ট</h3>
              <p className="text-[11px] text-slate-400">নাম, ধরন ও মনে রাখার বিষয় — অ্যাপ ও সাইটে একই থাকবে</p>
            </div>
          </div>
          <button
            data-modal-autofocus
            onClick={requestClose}
            aria-label="Close assistant"
            className="w-8 h-8 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 text-xs overflow-y-auto">
          {/* Memory status */}
          <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 flex items-start gap-2.5">
            {memoryStatus?.mode === 'cloud' ? (
              <Cloud className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" />
            ) : (
              <HardDrive className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
            )}
            <div>
              <div className="font-bold text-slate-200 mb-0.5">মেমোরি</div>
              <div className="text-slate-400 leading-relaxed">{memoryLine}</div>
            </div>
          </div>

          {/* Per-chat memory status (R1 F6) — what this chat remembers is
              otherwise invisible behaviour. No clear action here: the
              server exposes no per-chat clear endpoint. */}
          <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 flex items-start gap-2.5">
            <History className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
            <div>
              <div className="font-bold text-slate-200 mb-0.5">প্রতি-চ্যাট মেমোরি</div>
              <div className="text-slate-400 leading-relaxed">{chatMemoryLine}</div>
              {currentChatMemoryLine && (
                <div className="text-slate-400 leading-relaxed mt-1">{currentChatMemoryLine}</div>
              )}
            </div>
          </div>

          {personaLoading ? (
            <div className="p-4 text-center text-slate-400 flex items-center justify-center gap-2">
              <RefreshCw className="w-4 h-4 animate-spin" />
              <span>লোড হচ্ছে…</span>
            </div>
          ) : (
            <>
              {personaError && (
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 leading-relaxed">
                  {personaError}
                </div>
              )}

              {/* Name */}
              <div>
                <label htmlFor="agent-name" className="block font-bold text-slate-200 mb-1.5">সহকারীর নাম</label>
                <input
                  id="agent-name"
                  value={persona.assistantName}
                  disabled={!personaAvailable}
                  onChange={(e) => { setPersona((p) => ({ ...p, assistantName: e.target.value.slice(0, 30) })); }}
                  placeholder="Nexus"
                  className="w-full px-3 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 disabled:opacity-50"
                />
              </div>

              {/* Personality */}
              <div>
                <label htmlFor="agent-personality" className="block font-bold text-slate-200 mb-1.5">কথা বলার ধরন</label>
                <select
                  id="agent-personality"
                  value={persona.personality}
                  disabled={!personaAvailable}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (isPersonality(v)) setPersona((p) => ({ ...p, personality: v }));
                  }}
                  className="w-full px-3 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-white text-sm focus:outline-none focus:border-indigo-500 disabled:opacity-50"
                >
                  {PERSONALITY_LABELS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              {/* Memory */}
              <div>
                <label htmlFor="agent-memory" className="block font-bold text-slate-200 mb-1.5">আমার সম্পর্কে (মেমোরি)</label>
                <textarea
                  id="agent-memory"
                  value={persona.memoryText}
                  disabled={!personaAvailable}
                  onChange={(e) => { setPersona((p) => ({ ...p, memoryText: e.target.value })); }}
                  placeholder="যেমন: আমার দোকানের নাম, পছন্দ, গুরুত্বপূর্ণ তথ্য…"
                  rows={3}
                  className="w-full px-3 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 disabled:opacity-50 resize-y"
                />
              </div>

              {/* Character */}
              <div>
                <label htmlFor="agent-character" className="block font-bold text-slate-200 mb-1.5">চরিত্র</label>
                <textarea
                  id="agent-character"
                  value={persona.characterText}
                  disabled={!personaAvailable}
                  onChange={(e) => { setPersona((p) => ({ ...p, characterText: e.target.value })); }}
                  placeholder="সহকারী কেমনভাবে কথা বলবে…"
                  rows={3}
                  className="w-full px-3 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 disabled:opacity-50 resize-y"
                />
              </div>

              {/* Identity */}
              <div>
                <label htmlFor="agent-identity" className="block font-bold text-slate-200 mb-1.5">পরিচয়</label>
                <textarea
                  id="agent-identity"
                  value={persona.identityText}
                  disabled={!personaAvailable}
                  onChange={(e) => { setPersona((p) => ({ ...p, identityText: e.target.value })); }}
                  placeholder="সহকারীর পরিচয়…"
                  rows={3}
                  className="w-full px-3 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-white text-sm placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 disabled:opacity-50 resize-y"
                />
              </div>

              {saveMessage && (
                <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">
                  {saveMessage}
                </div>
              )}
              {saveError && (
                <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300">
                  {saveError}
                </div>
              )}

              <button
                onClick={() => { void handleSave(); }}
                disabled={!personaAvailable || saving}
                className="w-full py-2.5 px-3.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl font-semibold text-xs flex items-center justify-center gap-2 transition-all shadow-lg shadow-indigo-600/20 cursor-pointer"
              >
                <Save className="w-4 h-4" />
                <span>{saving ? 'সংরক্ষণ হচ্ছে…' : 'সংরক্ষণ করুন'}</span>
              </button>

              {persona.updatedAtMs !== null && (
                <p className="text-center text-[11px] text-slate-500">
                  শেষ আপডেট: {new Date(persona.updatedAtMs).toLocaleString('bn-BD')}
                  {persona.source === 'cloud' ? ' · ক্লাউড থেকে' : ' · এই সাইট থেকে'}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
