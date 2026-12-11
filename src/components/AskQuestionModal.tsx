import React, { useState, useEffect } from 'react';
import { HelpCircle, Check, SkipForward, Send, X } from 'lucide-react';
import { cn } from '../lib/utils';
import { useModalKeyboard } from '../lib/useModalKeyboard';

export interface AskQuestionItem {
  question: string;
  options: string[];
  is_multi_select?: boolean;
}

export interface PendingQuestionPrompt {
  questionId: string;
  questions: AskQuestionItem[];
}

interface AskQuestionModalProps {
  pendingQuestion: PendingQuestionPrompt | null;
  isSubmitting?: boolean;
  /** C-LOW-19: submit/skip failure — shown inside the still-open modal. */
  submitError?: string | null;
  onSubmit: (answers: Record<string, string[]>, notes: string) => void;
  onSkip: () => void;
}

export const AskQuestionModal: React.FC<AskQuestionModalProps> = ({
  pendingQuestion,
  isSubmitting = false,
  submitError = null,
  onSubmit,
  onSkip: onSkipProp,
}) => {
  const [selectedMap, setSelectedMap] = useState<Record<number, string[] | undefined>>({});
  const [customMap, setCustomMap] = useState<Record<number, string | undefined>>({});
  const [notes, setNotes] = useState('');

  // C-LOW-21(d): reset answers whenever a question arrives — even when
  // the new question carries the SAME id as the previous one (depend on
  // the prompt object itself, not just its id).
  useEffect(() => {
    if (pendingQuestion) {
      setSelectedMap({});
      setCustomMap({});
      setNotes('');
    }
  }, [pendingQuestion]);

  // L5 (slice 26): the local `onSkip` IS the guarded skip — it wraps the
  // prop so EVERY skip path (Escape via the hook, backdrop, X, Skip
  // button) is blocked while isSubmitting, exactly like the Skip button's
  // `disabled`. A skip mid-submit used to double-submit or discard
  // in-flight answers. Call sites keep the plain `onSkip` name.
  const onSkip = () => {
    if (isSubmitting) return;
    onSkipProp();
  };

  // R3 S05 F2: Escape-to-close (skips with defaults) + focus trap +
  // focus into the dialog on open + focus return on close, like the
  // other dialogs. There is no single trigger button — the agent asks —
  // so focus returns to whatever had focus when the question arrived
  // (the chat input), and no fallback selector is needed.
  const { dialogRef } = useModalKeyboard(pendingQuestion !== null, onSkip);

  if (!pendingQuestion) return null;

  const toggleOption = (qIndex: number, option: string, isMulti?: boolean) => {
    setSelectedMap((prev) => {
      const current = prev[qIndex] || [];
      if (isMulti) {
        const exists = current.includes(option);
        return {
          ...prev,
          [qIndex]: exists ? current.filter((o) => o !== option) : [...current, option],
        };
      }
      return {
        ...prev,
        [qIndex]: current.includes(option) ? [] : [option],
      };
    });
  };

  const handleSubmit = (e: React.SyntheticEvent) => {
    e.preventDefault();
    const formatted: Record<string, string[]> = {};
    // L4 (slice 26): answers are keyed by question TEXT, which the
    // server hands back to the model — so the key must stay the text,
    // not an index. But identical texts used to collapse into one key
    // and silently drop the second answer: disambiguate repeats with
    // a numbered suffix instead (first keeps the bare text).
    const seen = new Map<string, number>();
    pendingQuestion.questions.forEach((q, idx) => {
      const chosen = [...(selectedMap[idx] || [])];
      const custom = (customMap[idx] || '').trim();
      if (custom) chosen.push(custom);
      const count = (seen.get(q.question) ?? 0) + 1;
      seen.set(q.question, count);
      formatted[count === 1 ? q.question : `${q.question} (${String(count)})`] = chosen;
    });
    onSubmit(formatted, notes.trim());
  };

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4" onClick={onSkip}>
      <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} onClick={(e) => { e.stopPropagation(); }} className="w-full max-w-xl bg-[#18191d] border border-slate-700/80 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[88vh]">
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between bg-[#1c1d22]">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-indigo-500/20 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
              <HelpCircle className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Nexus Clarifying Questions</h3>
              <p className="text-[11px] text-slate-400">সঠিক ডিজাইন ও ফিচার নির্ধারণের জন্য উত্তর দিন অথবা Skip করুন</p>
            </div>
          </div>
          <button
            type="button"
            data-modal-autofocus
            onClick={onSkip}
            disabled={isSubmitting}
            className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
            title="Skip with defaults"
            aria-label="Skip with defaults"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 flex flex-col min-h-0">
          <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {pendingQuestion.questions.map((q, qIdx) => {
            const selected = selectedMap[qIdx] || [];
            return (
              <div key={qIdx} className="bg-[#131314] border border-slate-800 rounded-xl p-4 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-sm font-semibold text-slate-100 leading-snug">
                    {qIdx + 1}. {q.question}
                  </p>
                  {q.is_multi_select && (
                    <span className="text-[10px] px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/25 flex-shrink-0">
                      Multi-select
                    </span>
                  )}
                </div>

                <div role={q.is_multi_select ? 'group' : 'radiogroup'} aria-label={q.question} className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {q.options.map((opt, oIdx) => {
                    const isActive = selected.includes(opt);
                    return (
                      <button
                        key={oIdx}
                        type="button"
                        {...(q.is_multi_select
                          ? { 'aria-pressed': isActive }
                          : { role: 'radio', 'aria-checked': isActive })}
                        onClick={() => { toggleOption(qIdx, opt, q.is_multi_select); }}
                        className={cn(
                          "text-left px-3 py-2.5 rounded-xl border text-xs font-medium transition-all flex items-center justify-between gap-2 cursor-pointer",
                          isActive
                            ? "bg-indigo-600/20 border-indigo-500 text-indigo-200 shadow-sm"
                            : "bg-[#1c1d22] border-slate-800 text-slate-300 hover:border-slate-600 hover:text-white"
                        )}
                      >
                        <span className="leading-snug">{opt}</span>
                        <span
                          className={cn(
                            "w-4 h-4 flex items-center justify-center border flex-shrink-0",
                            q.is_multi_select ? "rounded" : "rounded-full",
                            isActive
                              ? "bg-indigo-500 border-indigo-400 text-white"
                              : "border-slate-600 bg-transparent"
                          )}
                        >
                          {isActive && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <label htmlFor={`ask-custom-${String(qIdx)}`} className="sr-only">অন্য পছন্দ (প্রশ্ন {qIdx + 1})</label>
                <input
                  id={`ask-custom-${String(qIdx)}`}
                  type="text"
                  value={customMap[qIdx] || ''}
                  onChange={(e) => { setCustomMap((prev) => ({ ...prev, [qIdx]: e.target.value })); }}
                  placeholder="অন্য কোনো পছন্দ থাকলে লিখুন (ঐচ্ছিক)..."
                  className="w-full bg-[#1c1d22] border border-slate-800 focus:border-indigo-500 rounded-xl px-3 py-2 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none"
                />
              </div>
            );
          })}

          <div className="space-y-1.5">
            <label htmlFor="ask-notes" className="text-[11px] font-medium text-slate-400 block">
              অতিরিক্ত নির্দেশনা (ঐচ্ছিক)
            </label>
            <textarea
              id="ask-notes"
              rows={2}
              value={notes}
              onChange={(e) => { setNotes(e.target.value); }}
              placeholder="কোনো অতিরিক্ত ডিজাইন বা টেকনিক্যাল নির্দেশনা..."
              className="w-full bg-[#131314] border border-slate-800 focus:border-indigo-500 rounded-xl px-3 py-2 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none resize-none"
            />
          </div>

          </div>
          <div className="flex flex-wrap items-center justify-end gap-2.5 px-5 py-3 border-t border-slate-800 flex-shrink-0">
            {pendingQuestion.questions.every((_, i) => !(selectedMap[i]?.length) && !(customMap[i] || '').trim()) && !notes.trim() && (
              <span className="flex-1 text-left text-[11px] text-slate-500">কোনো উত্তর বেছে নেওয়া হয়নি — Submit করলে ডিফল্ট ধরে এগিয়ে যাবে।</span>
            )}
            {submitError && (
              <p className="flex-1 text-left text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg px-3 py-2 mr-auto">
                {submitError}
              </p>
            )}
            <button
              type="button"
              onClick={onSkip}
              disabled={isSubmitting}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
            >
              <SkipForward className="w-3.5 h-3.5" />
              <span>Skip (Defaults)</span>
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold flex items-center gap-1.5 transition-colors shadow-lg shadow-indigo-600/20 cursor-pointer disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              <span>{isSubmitting ? 'Sending...' : 'Submit & Continue'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
