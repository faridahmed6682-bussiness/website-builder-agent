import React, { useEffect, useRef, useState } from 'react';
import { 
  X, 
  Settings, 
  Key, 
  Flame, 
  ChevronRight,
  Cpu,
  Lock
} from 'lucide-react';
import { useModalKeyboard } from '../lib/useModalKeyboard';
import { fetchPairings, adoptPairing, fetchOwnPairingStatus } from '../lib/serverAuth';
import type { PairingInfo } from '../lib/serverAuth';

/** Short "x minutes/hours/days ago" for a pairing's last-seen time. */
function relativeTime(ts: number): string {
  // L9 (r2p2-s26): a non-numeric / non-positive lastSeenAt used to
  // render "NaNd ago".
  if (!Number.isFinite(ts) || ts <= 0) return 'unknown';
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${String(Math.floor(diff / 60_000))}m ago`;
  if (diff < 86_400_000) return `${String(Math.floor(diff / 3_600_000))}h ago`;
  return `${String(Math.floor(diff / 86_400_000))}d ago`;
}

// Lucide deprecated its brand icons (`Github` included) with no drop-in
// replacement, so this file keeps the same mark as a local inline SVG —
// paths copied from lucide-react's `github` icon (ISC licence).
function GithubIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
      <path d="M9 18c-4.51 2-5-2-7-2" />
    </svg>
  );
}

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenSecrets: () => void;
  onOpenGitHub: () => void;
  onOpenFirebase: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  onOpenSecrets,
  onOpenGitHub,
  onOpenFirebase,
}) => {
  // R2 S05 M-B: Escape-to-close + focus into the dialog on open + focus
  // return on close. R2 S05 M-C: scroll containment on short viewports
  // (Secrets/Dashboard pattern) — the card used to clip with no way to
  // reach its bottom actions on a 360x640 phone.
  const { dialogRef } = useModalKeyboard(isOpen, onClose);
  // R3 S01 C-1/M-6: owner powers belong to a recorded owner pairing,
  // not to "no pairing cookie". A browser that was never paired — or
  // whose pairing was wiped by a redeploy — gets 403 on Verify/Lint/
  // Install until it pairs once.
  // SERVER LOCK REMOVED (2026-12-05, user order): pairing with the
  // server token is no longer possible — the token no longer exists.
  // The button below no-ops to 'no-token'; a fresh browser gains owner
  // access by adoption from an owner browser (Paired browsers list).
  // R4 S05 H1: pairing does NOT always grant ownership — a second
  // browser registers as a non-owner, and the old button still claimed
  // success while Verify/Lint/Install kept 403ing. The
  // button now reports the real outcome (see repairPairing), and the
  // owner adopts further browsers from the Paired browsers list below
  // (POST /api/auth/pairings/:id/adopt-owner). That also recovers the
  // R4 S01 F7 redeploy race: after a data wipe the owner re-pairs
  // first and re-claims, and a second browser that paired first by
  // accident is adopted from here instead of being stuck.
  // SERVER LOCK REMOVED (2026-12-05, user order): repairPairing can no
  // longer pair — there is no server token anymore. It no-ops to
  // 'no-token'; the states below stay so the button renders honestly.
  type PairingState = 'idle' | 'busy' | 'done-owner' | 'done-nonowner' | 'failed' | 'no-token';
  const [pairing, setPairing] = useState<PairingState>('idle');
  const repairPairing = async () => {
    if (pairing === 'busy') return;
    // SERVER LOCK REMOVED (2026-12-05, user order): there is no server
    // token anymore, so pairing is not possible — no-op to 'no-token'.
    setPairing('no-token');
  };

  // R4 S05 H1: the pairings list (owner-only on the server). Loaded
  // whenever Settings opens; a paired non-owner sees the plain
  // "not an owner yet" note instead of the list.
  type PairingsState =
    | { status: 'loading' }
    | { status: 'not-owner' }
    | { status: 'error' }
    | { status: 'ready'; pairings: PairingInfo[] };
  const [pairings, setPairings] = useState<PairingsState>({ status: 'loading' });
  const [ownPairingId, setOwnPairingId] = useState('');
  const [adoptingId, setAdoptingId] = useState<string | null>(null);
  // L6 (r2p1-s26): a failed adoption — shown under the Paired browsers
  // list so it cannot be mistaken for a success.
  const [adoptError, setAdoptError] = useState<string | null>(null);
  // L9 (r2p2-s26): generation guard — close/reopen (or an
  // adopt-triggered reload racing the open load) could apply a stale
  // list last. Only the latest load of the current open may apply.
  const loadSeqRef = useRef(0);
  const loadPairings = async (keepOnError = false): Promise<boolean> => {
    const seq = ++loadSeqRef.current;
    try {
      const list = await fetchPairings();
      if (seq !== loadSeqRef.current) return false;
      setPairings({ status: 'ready', pairings: list });
      return true;
    } catch (e) {
      if (seq !== loadSeqRef.current) return false;
      const notOwner = e instanceof Error && e.message === 'not-owner';
      // A failed reload after a successful adopt must not replace the
      // list (and hide the adoption) with a bare error state.
      setPairings((prev) => (keepOnError && !notOwner && prev.status === 'ready'
        ? prev
        : { status: notOwner ? 'not-owner' : 'error' }));
      return false;
    }
  };
  useEffect(() => {
    if (!isOpen) {
      loadSeqRef.current += 1; // invalidate any in-flight load
      return;
    }
    setPairings({ status: 'loading' });
    setAdoptError(null);
    void loadPairings();
    const seq = loadSeqRef.current;
    void fetchOwnPairingStatus().then((s) => {
      if (seq === loadSeqRef.current) setOwnPairingId(s.pairingId || '');
    });
    // loadPairings is re-created every render; reload on open only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);
  const adopt = async (id: string) => {
    if (adoptingId) return;
    // R2-P3-S26-L6: adoption grants full owner access and is not
    // undoable from this UI — confirm first, naming the browser.
    if (!window.confirm(`Adopt browser ${id.slice(0, 8)} as owner? It will get full owner access immediately. This cannot be undone here.`)) return;
    setAdoptingId(id);
    setAdoptError(null);
    try {
      if (await adoptPairing(id)) {
        const reloaded = await loadPairings(true);
        if (!reloaded) setAdoptError('Adopted as owner, but the list could not be refreshed — tap Refresh.');
      } else setAdoptError('Adoption failed — try again.');
    } catch {
      // L6 (r2p1-s26): adoptPairing only returns res.ok, so a network
      // throw used to escape this try/finally as an unhandled rejection
      // with no UI at all.
      setAdoptError('Adoption failed — try again.');
    } finally {
      setAdoptingId(null);
    }
  };
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in overflow-y-auto" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} onClick={(e) => { e.stopPropagation(); }} className="w-full max-w-md bg-[#0b1329] border border-slate-800 rounded-2xl shadow-2xl overflow-y-auto max-h-[90vh] my-auto flex flex-col">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-600/20 text-indigo-400 border border-indigo-500/30 flex items-center justify-center">
              <Settings className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Project Settings</h3>
              <p className="text-[11px] text-slate-400">Configure integrations, AI models, and deployment</p>
            </div>
          </div>
          <button 
            data-modal-autofocus
            onClick={onClose}
            className="w-8 h-8 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center transition-colors"
            aria-label="Close settings"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Settings Links */}
        <div className="p-5 space-y-2.5 text-xs">
          <button
            onClick={() => { onClose(); onOpenSecrets(); }}
            className="w-full p-3.5 rounded-xl bg-slate-900 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 flex items-center justify-between transition-all group text-left cursor-pointer"
          >
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-sky-500/20 text-sky-400 flex items-center justify-center">
                <Key className="w-4 h-4" />
              </div>
              <div>
                <div className="font-bold text-white group-hover:text-indigo-300 transition-colors">
                  API Keys & Rotation Pool
                </div>
                <div className="text-[11px] text-slate-400">
                  Manage Gemini, OpenRouter, and Groq API keys
                </div>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-slate-300 transition-transform group-hover:translate-x-0.5" />
          </button>

          <button
            onClick={() => { onClose(); onOpenGitHub(); }}
            className="w-full p-3.5 rounded-xl bg-slate-900 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 flex items-center justify-between transition-all group text-left cursor-pointer"
          >
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-slate-800 text-slate-200 flex items-center justify-center">
                <GithubIcon className="w-4 h-4" />
              </div>
              <div>
                <div className="font-bold text-white group-hover:text-indigo-300 transition-colors">
                  GitHub Synchronization
                </div>
                <div className="text-[11px] text-slate-400">
                  Auto-commit and push code to your GitHub repo
                </div>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-slate-300 transition-transform group-hover:translate-x-0.5" />
          </button>

          {/* Pair this browser — R3 S01 C-1/M-6: the one-tap re-pair
              for a browser that gets 403 on owner-only actions. R4 S05
              H1: the label reports the real outcome — a second browser
              pairs as a NON-owner, so it must never claim "Paired"
              while owner actions still 403. SERVER LOCK REMOVED
              (2026-12-05): the button now no-ops to 'no-token' — see
              repairPairing. */}
          <button
            onClick={() => { void repairPairing(); }}
            disabled={pairing === 'busy'}
            className="w-full p-3.5 rounded-xl bg-slate-900 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 flex items-center justify-between transition-all group text-left cursor-pointer disabled:opacity-50"
          >
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-emerald-500/20 text-emerald-400 flex items-center justify-center">
                <Lock className="w-4 h-4" />
              </div>
              <div>
                <div className="font-bold text-white group-hover:text-indigo-300 transition-colors">
                  {pairing === 'done-owner' ? 'Paired — owner access granted. Reloading…'
                    : pairing === 'done-nonowner' ? 'Paired — not an owner yet'
                    : pairing === 'failed' ? 'Pairing failed — try again'
                    : pairing === 'no-token' ? 'No server token saved'
                    : pairing === 'busy' ? 'Pairing…'
                    : 'Pair this browser'}
                </div>
                <div className="text-[11px] text-slate-400">
                  {pairing === 'done-nonowner'
                    ? 'This browser is paired, but owner access (Verify, Lint, Install) needs adopting from your owner browser — see Paired browsers below.'
                    : pairing === 'no-token'
                    ? 'The server lock was removed, so pairing with a token is no longer possible. Ask the owner browser to adopt this browser from Paired browsers below.'
                    : pairing === 'failed'
                    ? 'Could not pair — check the server is up, or ask the owner browser to adopt this browser.'
                    : 'Pairing with a token is no longer available (server lock removed 2026-12-05). A fresh browser gains owner access by adoption from an owner browser — see Paired browsers below.'}
                </div>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-slate-300 transition-transform group-hover:translate-x-0.5" />
          </button>

          {/* Paired browsers — R4 S05 H1: the list the R3 comment
              claimed existed but did not. Only the owner sees it (the
              server 403s anyone else); each row shows a truncated id,
              owner state and last-seen — never a token or secret. The
              owner adopts a second browser/phone here; the adopted
              browser gets owner access on its next request, no reload
              needed there. */}
          <div className="w-full p-3.5 rounded-xl bg-slate-900 border border-slate-800 text-left">
            <div className="flex items-center justify-between">
              <div className="font-bold text-white">Paired browsers</div>
              {(pairings.status === 'ready' || pairings.status === 'error') && (
                <button
                  onClick={() => { void loadPairings(); }}
                  // R2-P3-S26-L6: Refresh during adopt superseded the
                  // adopt's own reload and reported a false failure.
                  disabled={adoptingId !== null}
                  className="px-2 py-1 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 rounded-lg font-medium text-[11px] cursor-pointer"
                >
                  Refresh
                </button>
              )}
            </div>
            {pairings.status === 'loading' && (
              <div className="text-[11px] text-slate-400 mt-1">Loading paired browsers…</div>
            )}
            {pairings.status === 'not-owner' && (
              <div className="text-[11px] text-slate-400 mt-1">Only an owner browser can manage pairings. This browser is not an owner yet — ask the owner browser to adopt it from this list there.</div>
            )}
            {pairings.status === 'error' && (
              <div className="text-[11px] text-slate-400 mt-1">Could not load paired browsers — tap Refresh to try again.</div>
            )}
            {pairings.status === 'ready' && pairings.pairings.length === 0 && (
              <div className="text-[11px] text-slate-400 mt-1">No browsers paired yet.</div>
            )}
            {pairings.status === 'ready' && pairings.pairings.map((p) => (
              <div key={p.id} className="mt-2 flex items-center justify-between gap-2">
                <div className="text-[11px] text-slate-400 min-w-0">
                  <span className="font-mono text-slate-200">{p.id.slice(0, 8)}</span>
                  {p.id === ownPairingId && (
                    <span className="ml-1.5 px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 font-semibold">This browser</span>
                  )}
                  <span className="block sm:inline sm:ml-1.5">last seen {relativeTime(p.lastSeenAt)}</span>
                </div>
                {p.isOwner ? (
                  <span className="flex-shrink-0 px-2 py-1 rounded-lg bg-emerald-500/20 text-emerald-300 font-semibold text-[11px]">Owner</span>
                ) : (
                  <button
                    onClick={() => { void adopt(p.id); }}
                    disabled={adoptingId !== null}
                    className="flex-shrink-0 px-2 py-1 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg font-semibold text-[11px] cursor-pointer"
                  >
                    {adoptingId === p.id ? 'Adopting…' : 'Adopt as owner'}
                  </button>
                )}
              </div>
            ))}
            {pairings.status === 'ready' && pairings.pairings.length > 0 && (
              <div className="text-[11px] text-slate-500 mt-2">Adopted browsers get owner access immediately — no reload needed there.</div>
            )}
            {adoptError && (
              <div className="text-[11px] text-rose-400 mt-2">{adoptError}</div>
            )}
          </div>

          <button
            onClick={() => { onClose(); onOpenFirebase(); }}
            className="w-full p-3.5 rounded-xl bg-slate-900 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 flex items-center justify-between transition-all group text-left cursor-pointer"
          >
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-amber-500/20 text-amber-400 flex items-center justify-center">
                <Flame className="w-4 h-4" />
              </div>
              <div>
                <div className="font-bold text-white group-hover:text-amber-300 transition-colors">
                  Firebase & Firestore
                </div>
                <div className="text-[11px] text-slate-400">
                  Configure Firestore database and security rules
                </div>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-slate-300 transition-transform group-hover:translate-x-0.5" />
          </button>

          {/* Model info banner */}
          <div className="p-3 bg-indigo-950/30 border border-indigo-500/20 rounded-xl flex items-center gap-2.5 text-indigo-300 text-[11px]">
            <Cpu className="w-4 h-4 text-indigo-400 flex-shrink-0" />
            <span>Nexus AI runs on Google Gemini 3.8 Flash with multi-turn tool calling.</span>
          </div>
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
