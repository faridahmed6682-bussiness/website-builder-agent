import React, { useCallback, useEffect, useRef, useState } from 'react';
import { KeyRound, ChevronDown, Upload, Trash2, RefreshCw, AlertTriangle, CheckCircle2, Save } from 'lucide-react';
import { cn } from '../lib/utils';

/**
 * Saved browser logins (login persistence) — view / import / delete the
 * per-user encrypted cookie profile. The server returns domains, counts
 * and expiry ONLY; cookie values are never displayed or stored here.
 * Import accepts a cookies.txt export for ANY site (not just Google);
 * saved cookies are restored automatically when a live tab opens.
 */
interface DomainStatus {
  domain: string;
  count: number;
  sessionCount: number;
  expiredCount: number;
  expiringSoonCount: number;
  earliestExpiry: string | null;
  latestExpiry: string | null;
}

interface ProfileStatus {
  stored: boolean;
  total: number;
  sessionCount: number;
  expiredCount: number;
  expiringSoonCount: number;
  earliestExpiry: string | null;
  latestExpiry: string | null;
  updatedAt: string | null;
  durableKey: boolean;
  storage: string;
  cloudSynced: boolean | null;
  domains: DomainStatus[];
  imported?: number;
  skippedExpired?: number;
  skippedInvalid?: number;
  capturedCookies?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function num(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseStatus(json: unknown): ProfileStatus {
  const domains: DomainStatus[] = isRecord(json) && Array.isArray(json.domains)
    ? json.domains.filter(isRecord).map((d) => ({
        domain: typeof d.domain === 'string' ? d.domain : '',
        count: num(d.count),
        sessionCount: num(d.sessionCount),
        expiredCount: num(d.expiredCount),
        expiringSoonCount: num(d.expiringSoonCount),
        earliestExpiry: strOrNull(d.earliestExpiry),
        latestExpiry: strOrNull(d.latestExpiry),
      }))
    : [];
  return {
    stored: isRecord(json) ? Boolean(json.stored) : false,
    total: isRecord(json) ? num(json.total) : 0,
    sessionCount: isRecord(json) ? num(json.sessionCount) : 0,
    expiredCount: isRecord(json) ? num(json.expiredCount) : 0,
    expiringSoonCount: isRecord(json) ? num(json.expiringSoonCount) : 0,
    earliestExpiry: isRecord(json) ? strOrNull(json.earliestExpiry) : null,
    latestExpiry: isRecord(json) ? strOrNull(json.latestExpiry) : null,
    updatedAt: isRecord(json) ? strOrNull(json.updatedAt) : null,
    durableKey: isRecord(json) ? Boolean(json.durableKey) : false,
    storage: isRecord(json) && typeof json.storage === 'string' ? json.storage : 'file',
    cloudSynced: isRecord(json) && typeof json.cloudSynced === 'boolean' ? json.cloudSynced : null,
    domains,
    imported: isRecord(json) && typeof json.imported === 'number' ? json.imported : undefined,
    skippedExpired: isRecord(json) && typeof json.skippedExpired === 'number' ? json.skippedExpired : undefined,
    skippedInvalid: isRecord(json) && typeof json.skippedInvalid === 'number' ? json.skippedInvalid : undefined,
    capturedCookies: isRecord(json) && typeof json.capturedCookies === 'number' ? json.capturedCookies : undefined,
  };
}

async function callProfile(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: Record<string, unknown>,
): Promise<ProfileStatus> {
  const res = await fetch(`/api/browser/live/profile${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(isRecord(json) && typeof json.error === 'string'
      ? json.error
      : `Saved logins ${method.toLowerCase()} failed (${String(res.status)})`);
  }
  return parseStatus(json);
}

/** "মেয়াদ: ১২ জানু ২০২৭" / expired / session-only label for one domain. */
function expiryLabel(d: DomainStatus): string {
  if (d.expiredCount > 0 && d.expiredCount === d.count) return 'মেয়াদ শেষ — আবার import করুন';
  if (!d.earliestExpiry) return 'session cookie (ব্রাউজার বন্ধ হলে শেষ)';
  const date = new Date(d.earliestExpiry).toLocaleDateString('bn-BD', { day: 'numeric', month: 'short', year: 'numeric' });
  return d.expiringSoonCount > 0 ? `মেয়াদ শীঘ্রই শেষ: ${date}` : `সবচেয়ে আগের মেয়াদ: ${date}`;
}

export const BrowserProfilePanel: React.FC<{ activeSessionId: string | null }> = ({ activeSessionId }) => {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<ProfileStatus | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [pasteText, setPasteText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const fileContentRef = useRef('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await callProfile('GET', ''));
      setUnavailable(null);
    } catch (err: unknown) {
      setStatus(null);
      setUnavailable(err instanceof Error ? err.message : 'Saved logins দেখা যাচ্ছে না।');
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (fn: () => Promise<ProfileStatus>, okText: (s: ProfileStatus) => string): Promise<boolean> => {
    setBusy(true);
    setMsg(null);
    try {
      const s = await fn();
      setStatus(s);
      setUnavailable(null);
      setMsg({ kind: 'ok', text: okText(s) });
      return true;
    } catch (err: unknown) {
      setMsg({ kind: 'err', text: err instanceof Error ? err.message : 'কাজটি করা যায়নি — আবার চেষ্টা করুন।' });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleImport = () => {
    const cookiesText = fileContentRef.current || pasteText;
    if (!cookiesText.trim()) {
      setMsg({ kind: 'err', text: 'প্রথমে cookies.txt ফাইল বেছে নিন অথবা পেস্ট করুন।' });
      return;
    }
    void run(
      () => callProfile('POST', '/import', { cookiesText }),
      (s) => `সংরক্ষিত হয়েছে — ${String(s.imported ?? 0)}টি cookie (${String(s.domains.length)}টি ডোমেইন)${s.skippedExpired ? `, মেয়াদ-শেষ ${String(s.skippedExpired)}টি বাদ` : ''}। নতুন ট্যাব খুললে সাইন-ইন করা থাকবে।`,
    ).then((ok) => {
      // Clear the secret-bearing paste/file only after a successful
      // import — on failure the user keeps it for a retry.
      if (!ok) return;
      setPasteText('');
      setFileName(null);
      fileContentRef.current = '';
      if (fileInputRef.current) fileInputRef.current.value = '';
    });
  };

  const summary = unavailable
    ? 'অবস্থা দেখা যাচ্ছে না'
    : status
      ? status.stored
        ? `${String(status.domains.length)}টি সাইট · ${String(status.total)}টি cookie${status.expiredCount ? ` · ${String(status.expiredCount)}টির মেয়াদ শেষ` : ''}${status.expiringSoonCount ? ` · ${String(status.expiringSoonCount)}টি শীঘ্রই শেষ হবে` : ''}`
        : 'কোনো সাইন-ইন সংরক্ষিত নেই — import করলে প্রতিবার সাইন-ইন করা থাকবে'
      : 'যাচাই করা হচ্ছে…';

  return (
    <div className="border-b border-slate-800 bg-[#0d1117] flex-shrink-0">
      <button
        onClick={() => { setOpen((v) => !v); }}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-left hover:bg-slate-800/40 transition-colors cursor-pointer"
        title="Saved browser logins — encrypted cookie profile, restored on open"
      >
        <KeyRound className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0" />
        <span className="text-xs font-semibold text-slate-200">সংরক্ষিত সাইন-ইন</span>
        <span className="text-[11px] text-slate-500 truncate flex-1">{summary}</span>
        <ChevronDown className={cn('w-3.5 h-3.5 text-slate-400 transition-transform flex-shrink-0', open && 'rotate-180')} />
      </button>

      {open && (
        <div className="px-3 pb-3 pt-1 space-y-2">
          <p className="text-[11px] text-slate-400 leading-relaxed">
            যেকোনো সাইটের cookies.txt import করুন — encrypted অবস্থায় সংরক্ষিত থাকবে এবং নতুন live ট্যাব
            খুললেই সাইন-ইন ফিরে আসবে। Cookie-র মান কখনো দেখানো হয় না; শুধু ডোমেইন, সংখ্যা আর মেয়াদ দেখা যায়।
            উপরের Google/সাইট cookie import আলাদা সংরক্ষণ — এখানে মুছলে সেগুলো মুছবে না, সেগুলো নিজ নিজ প্যানেল থেকে মুছতে হবে।
          </p>

          {status && status.domains.length > 0 && (
            <ul className="space-y-1">
              {status.domains.map((d) => (
                <li key={d.domain} className="flex items-center gap-2 text-[11px] bg-[#131722] border border-slate-800 rounded-lg px-2 py-1">
                  <span className="text-slate-200 font-medium truncate">{d.domain}</span>
                  <span className="text-slate-500 flex-shrink-0">{String(d.count)}টি cookie</span>
                  <span className={cn('truncate flex-1', d.expiredCount === d.count ? 'text-rose-400' : d.expiringSoonCount > 0 ? 'text-amber-400' : 'text-slate-500')}>
                    {expiryLabel(d)}
                  </span>
                  <button
                    onClick={() => void run(
                      () => callProfile('DELETE', `?domain=${encodeURIComponent(d.domain)}`),
                      () => `${d.domain}-এর সংরক্ষিত সাইন-ইন মুছে ফেলা হয়েছে।`,
                    )}
                    disabled={busy}
                    className="p-1 text-slate-500 hover:text-rose-400 disabled:opacity-50 transition-colors cursor-pointer flex-shrink-0"
                    title={`${d.domain} মুছুন`}
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {status && status.stored && status.storage !== 'firestore' && (
            <p className="text-[11px] text-amber-400 flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-px" />
              <span>সংরক্ষিত সাইন-ইন এখন শুধু সার্ভারের ফাইলে আছে — redeploy হলে মুছে যেতে পারে। Firestore চালু থাকলে এটি স্থায়ীভাবে সংরক্ষিত থাকে।</span>
            </p>
          )}
          {status && !status.durableKey && status.stored && (
            <p className="text-[11px] text-amber-400 flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-px" />
              <span>স্থায়ী encryption key সেট করা নেই — সার্ভার redeploy হলে সংরক্ষিত সাইন-ইন পড়া যাবে না।</span>
            </p>
          )}
          {unavailable && (
            <p className="text-[11px] text-amber-400 flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-px" />
              <span>{unavailable}</span>
            </p>
          )}

          <div className="flex items-center gap-2 flex-wrap">
            <input
              ref={fileInputRef}
              type="file"
              accept=".txt,.json,text/plain,application/json"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                void file.text().then((text) => {
                  fileContentRef.current = text;
                  setFileName(file.name);
                  setMsg(null);
                }).catch(() => { setMsg({ kind: 'err', text: 'ফাইলটি পড়া যায়নি — আবার চেষ্টা করুন।' }); });
              }}
            />
            <button
              onClick={() => fileInputRef.current?.click()}
              className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              cookies.txt বেছে নিন
            </button>
            {fileName && <span className="text-[11px] text-slate-400">{fileName}</span>}
            {activeSessionId && (
              <button
                onClick={() => void run(
                  () => callProfile('POST', '/capture', { sessionId: activeSessionId }),
                  (s) => `বর্তমান ট্যাবের সাইন-ইন সংরক্ষিত হয়েছে (${String(s.capturedCookies ?? 0)}টি cookie)।`,
                )}
                disabled={busy}
                className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                title="Save this tab's current logins into the encrypted profile"
              >
                <Save className="w-3.5 h-3.5" />
                এই ট্যাবের সাইন-ইন সংরক্ষণ
              </button>
            )}
            <button
              onClick={() => void refresh()}
              disabled={busy}
              className="p-1.5 text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer disabled:opacity-50"
              title="অবস্থা আবার যাচাই করুন"
            >
              <RefreshCw className={cn('w-3.5 h-3.5', busy && 'animate-spin')} />
            </button>
          </div>

          <textarea
            value={pasteText}
            onChange={(e) => { setPasteText(e.target.value); }}
            placeholder="অথবা এখানে cookies.txt / storageState JSON পেস্ট করুন…"
            spellCheck={false}
            rows={3}
            className="w-full bg-[#131722] border border-slate-700 rounded-lg px-3 py-2 text-[11px] text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-indigo-400 font-mono resize-y"
          />

          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={handleImport}
              disabled={busy || !(fileName || pasteText.trim())}
              className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg text-xs font-semibold transition-colors cursor-pointer"
            >
              {busy ? 'কাজ চলছে…' : 'Import করুন'}
            </button>
            {status?.stored && (
              <button
                onClick={() => void run(
                  () => callProfile('DELETE', ''),
                  () => 'সব সংরক্ষিত সাইন-ইন মুছে ফেলা হয়েছে।',
                )}
                disabled={busy}
                className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                সব মুছে ফেলুন
              </button>
            )}
          </div>

          {msg && (
            <p className={cn('text-[11px] flex items-start gap-1.5', msg.kind === 'ok' ? 'text-emerald-400' : 'text-rose-400')}>
              {msg.kind === 'ok'
                ? <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0 mt-px" />
                : <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-px" />}
              <span>{msg.text}</span>
            </p>
          )}
        </div>
      )}
    </div>
  );
};
