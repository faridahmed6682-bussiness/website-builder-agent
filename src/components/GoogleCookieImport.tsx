import React, { useEffect, useRef, useState } from 'react';
import { Cookie, ChevronDown, Upload, Trash2, RefreshCw, CheckCircle2, AlertTriangle } from 'lucide-react';
import { cn } from '../lib/utils';
import { parseJsonSafe, SERVER_WAKING_MESSAGE } from './SecretsModal';

/**
 * Sign-in cookie import for the live browser — two sections sharing
 * one component:
 *
 * - Google (GoogleCookieImport): Google refuses to sign in inside the
 *   worker browser ("This browser or app may not be secure"), so the
 *   reliable path is: the user signs in to Google in his OWN Chrome,
 *   exports cookies.txt with the free "Get cookies.txt LOCALLY"
 *   extension, and imports it here. The site proxies to the worker
 *   (the worker key never reaches the client); the worker stores the
 *   cookies server-side and applies them to every new live session
 *   before navigation, so AI Studio opens already signed in.
 * - Any site (SiteCookieImport, Phase 4): the same flow for any other
 *   site — the worker keeps every domain, not just Google's.
 *
 * Privacy: cookie VALUES are never displayed, logged, or stored in the
 * browser. A chosen file's content is kept only in a ref (never
 * rendered) and only its name + line count are shown; the paste box is
 * cleared the moment an import finishes. Status shows counts and domain
 * NAMES only — the worker never returns values.
 */
interface GoogleCookiesStatus {
  stored: boolean;
  domains: string[];
  count: number;
  /** R3 L-4: the primary write landed but the backup-worker's mirror
   * did not — the failed mirror is recorded for retry, and the user
   * must be told the two workers disagree for now. */
  secondaryMirrorFailed?: boolean;
}

type Msg = { kind: 'ok' | 'err'; text: string } | null;

/** R4 L-1 / R5 L-1: the divergence warning refreshStatus shows while
 * a mirror is pending. Kept as one constant so refreshStatus can
 * recognise — and clear — exactly the banner it set, without wiping
 * an unrelated error (a failed file read, a write result) on a clean
 * refresh. */
const MIRROR_WARNING_TEXT = 'ব্যাকআপ worker-এ পৌঁছায়নি — সেখানে সাইন-ইন ভিন্ন হতে পারে; worker ফিরলে স্বয়ংক্রিয়ভাবে মিলিয়ে নেওয়া হবে।';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error) return err.message || fallback;
  if (isRecord(err) && typeof err.message === 'string') return err.message || fallback;
  return fallback;
}

async function callCookieStore(
  endpoint: string,
  method: 'GET' | 'POST' | 'DELETE',
  body?: { cookiesText: string },
): Promise<GoogleCookiesStatus> {
  const res = await fetch(endpoint, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    // Pass3 C07-L4: bounded — a hung import spun forever.
    signal: AbortSignal.timeout(60_000),
  });
  const json: unknown = await parseJsonSafe(res);
  // R2-P2-S25-M4: 2xx wake-up HTML is not "0 cookies / deleted" — it
  // never reached the worker. Throw so input is kept and no false
  // deletion is claimed.
  if (res.ok && !isRecord(json)) throw new Error(SERVER_WAKING_MESSAGE);
  if (!res.ok) {
    const message = isRecord(json) && typeof json.error === 'string'
      ? json.error
      : `Cookie ${method.toLowerCase()} failed (${String(res.status)})`;
    throw new Error(message);
  }
  const domains = isRecord(json) && Array.isArray(json.domains)
    ? json.domains.map((d) => String(d))
    : [];
  const count = isRecord(json) && typeof json.count === 'number' ? json.count : domains.length;
  return {
    stored: isRecord(json) ? Boolean(json.stored ?? count > 0) : count > 0,
    domains,
    count,
    ...(isRecord(json) && json.secondaryMirrorFailed === true ? { secondaryMirrorFailed: true as const } : {}),
  };
}

/**
 * One cookie-import section: a collapsed icon-only row (dot = state)
 * that expands into file-picker / paste / import / clear. The same
 * section serves the Google-only store and the all-sites store (Phase
 * 4) — only the endpoint and the Bengali copy differ.
 */
interface CookieImportSectionProps {
  endpoint: string;
  title: string;
  iconClassName: string;
  steps: string;
  successMessage: (count: number, domainCount: number) => string;
  emptyMessage: string;
  clearedMessage: string;
}

const CookieImportSection: React.FC<CookieImportSectionProps> = ({
  endpoint,
  title,
  iconClassName,
  steps,
  successMessage,
  emptyMessage,
  clearedMessage,
}) => {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<GoogleCookiesStatus | null>(null);
  const [statusUnavailable, setStatusUnavailable] = useState<string | null>(null);
  const [pasteText, setPasteText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileLines, setFileLines] = useState(0);
  const [importing, setImporting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  // The chosen file's content lives ONLY in this ref — it is never
  // rendered, logged, or stored anywhere in the browser.
  const fileContentRef = useRef('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const busy = importing || clearing || refreshing;
  const refreshStatus = async () => {
    if (busy) return;
    setRefreshing(true);
    try {
      const s = await callCookieStore(endpoint, 'GET');
      setStatus(s);
      setStatusUnavailable(null);
      // R4 L-1: the status read reports a pending mirror too, so the
      // divergence warning survives a reload — show it on refresh
      // instead of only on the write that recorded the mirror.
      if (s.secondaryMirrorFailed) {
        setMsg({ kind: 'err', text: MIRROR_WARNING_TEXT });
      } else {
        // R5 L-1: a clean refresh means the mirror has landed — clear
        // the divergence warning instead of leaving the stale
        // "backup worker unreachable" message on screen. Only the
        // banner refreshStatus itself set is cleared (matched by its
        // exact text, via the functional update so a message set by
        // a concurrent import/clear is never wiped by a stale
        // closure) — any other error stays put.
        setMsg((prev) => (prev?.kind === 'err' && prev.text === MIRROR_WARNING_TEXT ? null : prev));
      }
    } catch (err: unknown) {
      setStatus(null);
      setStatusUnavailable(errorMessage(err, 'Could not check stored cookies.'));
    } finally {
      setRefreshing(false);
    }
  };

  useEffect(() => { void refreshStatus(); }, []);

  const clearInputs = () => {
    setPasteText('');
    setFileName(null);
    setFileLines(0);
    fileContentRef.current = '';
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    // R2-P2-S25-L11: cap before reading the whole file into memory.
    if (file.size > 2 * 1024 * 1024) {
      setMsg({ kind: 'err', text: 'ফাইলটি অনেক বড় (2 MB-এর বেশি) — এটি cookies.txt ফাইল নয় বলে মনে হচ্ছে।' });
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    try {
      const text = await file.text();
      fileContentRef.current = text;
      // R2-P2-S25-L11: one explicit source — picking a file clears paste.
      setPasteText('');
      setFileName(file.name);
      setFileLines(text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).length);
      setMsg(null);
    } catch {
      setMsg({ kind: 'err', text: 'ফাইলটি পড়া যায়নি — আবার চেষ্টা করুন।' });
    }
  };

  const handleImport = async () => {
    if (busy) return;
    const cookiesText = fileContentRef.current || pasteText;
    if (cookiesText.length > 200_000) {
      setMsg({ kind: 'err', text: 'পেস্ট করা লেখা অনেক বড় — শুধু দরকারি সাইটের cookies export করে আবার চেষ্টা করুন।' });
      return;
    }
    if (!cookiesText.trim()) {
      setMsg({ kind: 'err', text: 'প্রথমে cookies.txt ফাইলটি বেছে নিন, অথবা নিচের বাক্সে তার বিষয়বস্তু পেস্ট করুন।' });
      return;
    }
    setImporting(true);
    setMsg(null);
    try {
      const s = await callCookieStore(endpoint, 'POST', { cookiesText });
      setStatus(s);
      if (s.count > 0) {
        // R2-P2-S08-L6: clear the chosen file/paste only after a
        // non-empty import lands — a zero-cookie import keeps the
        // inputs so the user can retry without re-picking the file.
        clearInputs();
        // R3 L-4: the import landed, but a failed backup-worker mirror
        // means a backup-worker tab may still open unsigned — say so
        // instead of reporting a clean success.
        setMsg({
          kind: s.secondaryMirrorFailed ? 'err' : 'ok',
          text: s.secondaryMirrorFailed
            ? `${successMessage(s.count, s.domains.length)} তবে ব্যাকআপ worker-এ পৌঁছায়নি — সেখানে সাইন-ইন নাও থাকতে পারে; worker ফিরলে আবার চেষ্টা হবে।`
            : successMessage(s.count, s.domains.length),
        });
      } else {
        setMsg({
          kind: 'err',
          text: emptyMessage,
        });
      }
    } catch (err: unknown) {
      setMsg({ kind: 'err', text: errorMessage(err, 'Import করা যায়নি — আবার চেষ্টা করুন।') });
    } finally {
      setImporting(false);
    }
  };

  const handleClear = async () => {
    if (busy) return;
    // R2-P2-S25-L11: destructive + only copy — confirm first.
    if (!window.confirm('সংরক্ষিত সাইন-ইন মুছে ফেলবেন? আবার import করতে cookies.txt ফাইলটি লাগবে।')) return;
    setClearing(true);
    setMsg(null);
    try {
      const s = await callCookieStore(endpoint, 'DELETE');
      setStatus({ stored: false, domains: [], count: 0 });
      // R3 L-4: the delete landed here, but a failed backup-worker
      // mirror means the deleted sign-in may still be there — the
      // user must hear that, not a clean "deleted".
      setMsg({
        kind: s.secondaryMirrorFailed ? 'err' : 'ok',
        text: s.secondaryMirrorFailed
          ? `${clearedMessage} তবে ব্যাকআপ worker-এ পৌঁছায়নি — মুছে ফেলা সাইন-ইনটি সেখানে থেকে যেতে পারে; worker ফিরলে স্বয়ংক্রিয়ভাবে মুছে ফেলা হবে।`
          : clearedMessage,
      });
    } catch (err: unknown) {
      setMsg({ kind: 'err', text: errorMessage(err, 'মুছে ফেলা যায়নি — আবার চেষ্টা করুন।') });
    } finally {
      setClearing(false);
    }
  };

  const hasInput = Boolean(fileContentRef.current || pasteText.trim());

  return (
    <div className="border-b border-slate-800 bg-[#0d1117] flex-shrink-0">
      {/* Collapsed header: icon only — the dot shows the state (amber =
          no cookies stored, green = stored, grey = checking). Details
          only on tap; no status sentence, so nothing can truncate. */}
      <button
        onClick={() => { setOpen((v) => !v); }}
        className="w-full flex items-center gap-2 px-3 py-1.5 text-left hover:bg-slate-800/40 transition-colors cursor-pointer"
        title={title}
        aria-label={title}
        aria-expanded={open}
      >
        <span className="relative flex-shrink-0">
          <Cookie className={cn('w-3.5 h-3.5', iconClassName)} />
          <span className={cn(
            'absolute -top-1 -right-1 w-2 h-2 rounded-full border border-[#0d1117]',
            statusUnavailable ? 'bg-slate-500' : status ? (status.stored ? 'bg-emerald-400' : 'bg-amber-400') : 'bg-slate-500',
          )} />
        </span>
        <ChevronDown className={cn('w-3.5 h-3.5 text-slate-400 transition-transform flex-shrink-0', open && 'rotate-180')} />
      </button>

      {open && (
        <div className="px-3 pb-3 pt-1 space-y-2">
          {/* The 4 steps — details on tap only, never driving chrome */}
          <p className="text-[11px] text-slate-400 leading-relaxed">
            {steps}
          </p>

          {/* File picker — content goes to a ref only, never rendered */}
          <div className="flex items-center gap-2 flex-wrap">
            <input
              ref={fileInputRef}
              type="file"
              accept=".txt,text/plain"
              className="hidden"
              onChange={(e) => void handleFile(e.target.files?.[0])}
            />
            <button
              onClick={() => fileInputRef.current?.click()}
              className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              cookies.txt বেছে নিন
            </button>
            {fileName && (
              <span className="text-[11px] text-slate-400">
                উৎস: {fileName} · {fileLines}টি cookie লাইন
              </span>
            )}
            {!fileName && pasteText.trim() && (
              <span className="text-[11px] text-slate-400">উৎস: পেস্ট করা লেখা</span>
            )}
            <button
              onClick={() => void refreshStatus()}
              disabled={busy}
              className="p-1.5 text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer disabled:opacity-50"
              title="অবস্থা আবার যাচাই করুন"
              aria-label="অবস্থা আবার যাচাই করুন"
            >
              <RefreshCw className={cn('w-3.5 h-3.5', refreshing && 'animate-spin')} />
            </button>
          </div>

          {/* Paste fallback */}
          <textarea
            value={pasteText}
            maxLength={200_000}
            onChange={(e) => {
              setPasteText(e.target.value);
              // R2-P2-S25-L11: typing/pasting makes paste the source —
              // drop any earlier-picked file so it cannot silently win.
              if (e.target.value && fileContentRef.current) {
                fileContentRef.current = '';
                setFileName(null);
                setFileLines(0);
                if (fileInputRef.current) fileInputRef.current.value = '';
              }
            }}
            placeholder="অথবা এখানে cookies.txt-এর বিষয়বস্তু পেস্ট করুন…"
            spellCheck={false}
            rows={3}
            className="w-full bg-[#131722] border border-slate-700 rounded-lg px-3 py-2 text-[11px] text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-indigo-400 font-mono resize-y"
          />

          {/* R4 S03-H1: deleting destroys the ONLY stored copy of the
              sign-in — re-import needs the cookies.txt export again, so
              the user must keep that file. The warning sits next to the
              Clear button, where the destructive action happens. */}
          {status?.stored && (
            <p className="text-[11px] text-amber-400 flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-px" />
              <span>সতর্কতা: মুছে ফেললে সংরক্ষিত সাইন-ইন চিরতরে যাবে — আবার import করতে cookies.txt ফাইলটি লাগবে, তাই ফাইলটি রেখে দিন। মুছে ফেলার আগে ফাইলটি আছে কি না যাচাই করুন।</span>
            </p>
          )}

          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={() => void handleImport()}
              disabled={busy || !hasInput}
              className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg text-xs font-semibold transition-colors cursor-pointer"
            >
              {importing ? 'Import হচ্ছে…' : 'Import করুন'}
            </button>
            {status?.stored && (
              <button
                onClick={() => void handleClear()}
                disabled={busy}
                className="px-3 py-1.5 bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {clearing ? 'মুছছে…' : 'মুছে ফেলুন'}
              </button>
            )}
            {status?.stored && status.domains.length > 0 && (
              <span className="text-[11px] text-slate-500 truncate">
                ডোমেইন: {status.domains.join(', ')}
              </span>
            )}
          </div>

          {statusUnavailable && (
            <p className="text-[11px] text-amber-400 flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-px" />
              <span>{statusUnavailable}</span>
            </p>
          )}
          {msg && (
            <p className={cn(
              'text-[11px] flex items-start gap-1.5',
              msg.kind === 'ok' ? 'text-emerald-400' : 'text-rose-400',
            )}>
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

/**
 * Google sign-in cookie import (unchanged behaviour — Google domains
 * only, kept by the worker). Amber icon.
 */
export const GoogleCookieImport: React.FC = () => (
  <CookieImportSection
    endpoint="/api/browser/live/google-cookies"
    title="Google cookie import"
    iconClassName="text-amber-400"
    steps="① নিজের Chrome-এ Google / AI Studio-তে সাইন ইন করুন ② “Get cookies.txt LOCALLY” দিয়ে google.com থেকে export করুন ③ নিচে সেই cookies.txt import করুন ④ এরপর AI Studio খুললেই সাইন-ইন করা থাকবে।"
    successMessage={(count, domainCount) => `সফল হয়েছে — ${String(count)}টি Google cookie সংরক্ষিত হয়েছে (${String(domainCount)}টি ডোমেইন)। এখন AI Studio খুললে সাইন-ইন করা থাকবে।`}
    emptyMessage="কোনো Google cookie পাওয়া যায়নি — google.com-এ গিয়ে সাইন-ইন করে সেখান থেকে export করেছেন তো? শুধু Google-এর cookie-ই রাখা হয়।"
    clearedMessage="সংরক্ষিত Google cookie মুছে ফেলা হয়েছে।"
  />
);

/**
 * All-sites cookie import (Phase 4) — the same flow for ANY site, not
 * just Google: sign in in his own Chrome, export cookies.txt, import
 * it here; the worker keeps every domain and applies it to new live
 * sessions. Sky icon, so the two collapsed rows stay distinguishable.
 */
export const SiteCookieImport: React.FC = () => (
  <CookieImportSection
    endpoint="/api/browser/live/site-cookies"
    title="Cookie import — any site"
    iconClassName="text-sky-400"
    steps="① নিজের Chrome-এ সাইটে সাইন ইন করুন ② “Get cookies.txt LOCALLY” দিয়ে সেই সাইট থেকে export করুন ③ নিচে সেই cookies.txt import করুন ④ এরপর সেই সাইট খুললেই সাইন-ইন করা থাকবে। যেকোনো সাইটের জন্য।"
    successMessage={(count, domainCount) => `সফল হয়েছে — ${String(count)}টি cookie সংরক্ষিত হয়েছে (${String(domainCount)}টি ডোমেইন)। এখন সেই সাইটগুলো খুললে সাইন-ইন করা থাকবে।`}
    emptyMessage="কোনো cookie পাওয়া যায়নি — সাইটে সাইন-ইন করে সেখান থেকে export করেছেন তো?"
    clearedMessage="সংরক্ষিত সাইটের cookie মুছে ফেলা হয়েছে।"
  />
);
