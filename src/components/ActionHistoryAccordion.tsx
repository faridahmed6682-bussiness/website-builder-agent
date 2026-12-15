import React, { useEffect, useMemo, useRef, useState } from 'react';
import { 
  ChevronDown, 
  ChevronRight, 
  Terminal, 
  Sparkles, 
  CheckCircle2, 
  FileCode, 
  Loader2, 
  Wrench,
  Bot,
  AlertCircle,
  Check,
  RefreshCw
} from 'lucide-react';
import { ActionStep } from '../types/secrets';
import { cn } from '../lib/utils';
import { actionStepSignature, dedupeActionSteps, noProgressSeconds } from '../lib/actionEvents';

export const DEFAULT_STUDIO_STEPS: ActionStep[] = [];

export interface ActionHistoryAccordionProps {
  steps: ActionStep[];
  modifiedFiles: string[];
  isLoading: boolean;
  modelName: string;
  durationText: string;
  defaultExpanded?: boolean;
  activityLogs?: string[];
}

export const ActionHistoryAccordion: React.FC<ActionHistoryAccordionProps> = ({
  steps,
  modifiedFiles,
  isLoading,
  modelName,
  durationText,
  defaultExpanded,
  activityLogs,
}) => {
  const [isOpen, setIsOpen] = useState(defaultExpanded !== undefined ? defaultExpanded : isLoading);

  useEffect(() => {
    if (isLoading) {
      setIsOpen(true);
    }
  }, [isLoading]);

  // Audit5: replay/reattach re-delivers identical events — collapse
  // consecutive duplicates so history/counts stay honest.
  const dedupedSteps = useMemo(() => dedupeActionSteps(steps), [steps]);
  const dedupedFiles = useMemo(() => [...new Set(modifiedFiles)], [modifiedFiles]);
  // Audit5 no-progress banner: while loading, track when the visible
  // progress signature last changed; after a long silence say so
  // plainly instead of spinning as if work were visibly advancing.
  const progressSig = dedupedSteps.map(actionStepSignature).join('|')
    + `#${String(activityLogs?.length ?? 0)}:${activityLogs?.[activityLogs.length - 1] ?? ''}`;
  const lastProgressAtRef = useRef(Date.now());
  const lastProgressSigRef = useRef(progressSig);
  const [, setProgressTick] = useState(0);
  useEffect(() => {
    if (lastProgressSigRef.current !== progressSig) {
      lastProgressSigRef.current = progressSig;
      lastProgressAtRef.current = Date.now();
    }
  }, [progressSig]);
  useEffect(() => {
    if (!isLoading) return;
    lastProgressAtRef.current = Date.now();
    const t = setInterval(() => { setProgressTick((n) => n + 1); }, 5000);
    return () => { clearInterval(t); };
  }, [isLoading]);
  const stalledSec = isLoading ? noProgressSeconds(lastProgressAtRef.current, Date.now()) : null;

  // CLI-L2: the header used to show only the first running step — when
  // several run in parallel, name them all (truncated to two + count).
  const runningSteps = dedupedSteps.filter(s => s.status === 'running');

  const getStepIcon = (step: ActionStep) => {
    if (step.status === 'running') {
      return <Loader2 className="w-3.5 h-3.5 text-sky-400 animate-spin" />;
    }
    if (step.status === 'error' || step.isError) {
      return <AlertCircle className="w-3.5 h-3.5 text-rose-400" />;
    }
    switch (step.kind) {
      case 'command':
        return <Terminal className="w-3.5 h-3.5 text-indigo-400" />;
      case 'agent':
        return <Bot className="w-3.5 h-3.5 text-violet-400" />;
      case 'thought':
        return <Sparkles className="w-3.5 h-3.5 text-amber-400" />;
      case 'file':
      case 'read':
      case 'edit':
        return <FileCode className="w-3.5 h-3.5 text-emerald-400" />;
      case 'build':
      case 'qc':
        return <CheckCircle2 className="w-3.5 h-3.5 text-sky-400" />;
      // CLI-L2: 'tool' / 'respond' / 'restart' are valid ActionStep
      // kinds but had no icon case and fell to the generic wrench.
      case 'tool':
        return <Wrench className="w-3.5 h-3.5 text-slate-400" />;
      case 'respond':
        return <Bot className="w-3.5 h-3.5 text-teal-400" />;
      case 'restart':
        return <RefreshCw className="w-3.5 h-3.5 text-amber-400" />;
      default:
        return <Wrench className="w-3.5 h-3.5 text-slate-400" />;
    }
  };

  const [showDetails, setShowDetails] = useState(false);
  const [expandedStepIds, setExpandedStepIds] = useState<Set<string>>(new Set());

  const toggleStep = (stepKey: string) => {
    setExpandedStepIds((prev) => {
      const next = new Set(prev);
      if (next.has(stepKey)) {
        next.delete(stepKey);
      } else {
        next.add(stepKey);
      }
      return next;
    });
  };

  return (
    <div className="w-full rounded-2xl bg-slate-900/90 border border-slate-800 shadow-xl overflow-hidden text-xs transition-all">
      {/* Header bar */}
      <div className="w-full px-4 py-3 flex items-center justify-between hover:bg-slate-800/60 transition-colors text-left gap-2">
        <button
          onClick={() => { setIsOpen(!isOpen); }}
          aria-expanded={isOpen}
          className="flex-1 flex items-center gap-2.5 min-w-0 cursor-pointer text-left"
        >
          <div className="text-slate-200 font-semibold flex items-center gap-2 text-xs min-w-0">
            {isLoading ? (
              <Loader2 className="w-3.5 h-3.5 text-sky-400 animate-spin" />
            ) : (
              <span className="text-slate-400">📋</span>
            )}
            <span className="truncate" title={isLoading && runningSteps.length > 0 ? runningSteps.map(s => s.label).join(' • ') : undefined}>{isLoading ? (runningSteps.length > 0 ? runningSteps.slice(0, 2).map(s => s.label).join(' • ') + (runningSteps.length > 2 ? ` (+${String(runningSteps.length - 2)} more)` : '') : 'Working...') : 'Action history'}</span>
          </div>
          <span className="px-2 py-0.5 rounded-full bg-slate-800 text-[10px] text-slate-400 font-mono border border-slate-700/60 flex-shrink-0">
            {dedupedSteps.length} {dedupedSteps.length === 1 ? 'step' : 'steps'}
          </span>
          <span className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-500/10 text-[10px] text-indigo-300 font-mono border border-indigo-500/20 truncate max-w-[180px]">
            ⚡ {modelName.trim() || 'Auto chain'}
          </span>
        </button>

        <div className="flex items-center gap-2.5 flex-shrink-0">
          <button
            onClick={(e) => {
              e.stopPropagation();
              setShowDetails((prev) => {
                const next = !prev;
                if (next) setIsOpen(true);
                return next;
              });
            }}
            aria-expanded={showDetails}
            className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] font-medium border border-slate-700 transition-colors cursor-pointer"
          >
            {showDetails ? 'Hide details' : 'Show details'}
          </button>
          <div className="flex items-center gap-1 text-[11px] text-slate-400 font-mono">
            <span>{isLoading ? `Running ${durationText}` : durationText}</span>
          </div>
          <button
            onClick={() => { setIsOpen(!isOpen); }}
            aria-expanded={isOpen}
            aria-label={isOpen ? 'Collapse action history' : 'Expand action history'}
            className="cursor-pointer text-slate-400 p-1"
          >
            {isOpen ? (
              <ChevronDown className="w-4 h-4 text-slate-400" />
            ) : (
              <ChevronRight className="w-4 h-4 text-slate-400" />
            )}
          </button>
        </div>
      </div>

      {stalledSec !== null && (
        <div role="status" className="px-4 py-2 bg-amber-500/10 border-t border-amber-500/30 text-[11px] text-amber-200">
          ⏳ {stalledSec}s ধরে নতুন অগ্রগতি দেখা যাচ্ছে না — কাজ চলছে, অপেক্ষা করুন অথবা Stop চাপুন। (No new progress for {stalledSec}s — still waiting.)
        </div>
      )}

      {/* Expanded Accordion Body */}
      {isOpen && (
        <div className="px-4 py-3.5 border-t border-slate-800/80 space-y-3.5 bg-[#0b101d]">
          <div className="text-[11px] text-slate-300 font-medium flex items-center justify-between">
            <span>Here are key actions taken for the app:</span>
            {isLoading && (
              <span className="text-[10px] text-sky-400 font-mono animate-pulse">লাইভ চলছে</span>
            )}
          </div>

          {/* Real Modified Files Section with green checkmarks matching screenshot */}
          {dedupedFiles.length > 0 && (
            <div className="space-y-2 py-1">
              <div className="text-xs font-semibold text-slate-200 flex items-center gap-2">
                <span className="text-emerald-400">✎</span> Edited {dedupedFiles.length} {dedupedFiles.length === 1 ? 'file' : 'files'}
              </div>
              <div className="pl-4 space-y-1.5 font-mono text-[11px]">
                {dedupedFiles.map((file, idx) => (
                  <div key={idx} className="flex items-center justify-between py-1 px-2.5 rounded-lg bg-slate-950/70 border border-slate-800/80">
                    <span className="text-slate-300 truncate">{file}</span>
                    <span className="w-4 h-4 rounded-full bg-emerald-500/15 text-emerald-400 flex items-center justify-center flex-shrink-0">
                      <Check className="w-2.5 h-2.5" />
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Real-time Steps List */}
          {dedupedSteps.length > 0 ? (
            <div className="space-y-1.5 font-mono text-[11px] pt-1 border-t border-slate-800/60">
              {dedupedSteps.map((step, idx) => {
                const stepKey = step.id || `step-${String(idx)}`;
                const isManuallyExpanded = expandedStepIds.has(stepKey);
                // Show-details gating (standing rule): with Show details
                // OFF the step list is labels-only — no details of any
                // kind for ANY step, including running ones. A running
                // step used to auto-expand its details/output here; that
                // contradicted the rule, so only Show details or a
                // manual click expands a step now.
                const isExpanded = showDetails || isManuallyExpanded;
                const hasDetailsContent = Boolean(step.details || step.output || step.filePath);

                return (
                  <div
                    key={stepKey}
                    className={cn(
                      "flex flex-col py-1.5 px-2 rounded-lg transition-all",
                      step.status === 'running'
                        ? "bg-sky-500/10 border border-sky-500/20"
                        : step.status === 'error' || step.isError
                          ? "bg-rose-500/10 border border-rose-500/20"
                          : "hover:bg-slate-800/40"
                    )}
                  >
                    <button
                      type="button"
                      disabled={!hasDetailsContent || showDetails}
                      aria-expanded={hasDetailsContent ? isExpanded : undefined}
                      onClick={() => { toggleStep(stepKey); }}
                      className="flex items-start gap-2.5 w-full text-left cursor-pointer disabled:cursor-default"
                    >
                      <div className="mt-0.5 flex-shrink-0">
                        {getStepIcon(step)}
                      </div>
                      <div className="flex-1 min-w-0 overflow-hidden">
                        <div className="flex items-center gap-2">
                          <span className={cn(
                            "font-medium truncate",
                            step.status === 'running' ? "text-sky-200" : step.isError ? "text-rose-200" : "text-slate-200"
                          )}>
                            {step.label}
                          </span>
                          {step.toolName && (
                            <span className="px-1.5 py-0.2 rounded bg-slate-800/90 text-[9px] text-slate-400 border border-slate-700/60 flex-shrink-0">
                              {step.toolName}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 flex-shrink-0">
                        {step.durationSec !== undefined && (
                          <span className="text-[10px] text-slate-500">
                            {step.durationSec}s
                          </span>
                        )}
                        {/* CLI-L2: a step with no status (e.g. restored
                            from an old checkpoint) reads as done once the
                            turn has finished — neither running nor finished
                            before this. */}
                        {(step.status === 'done' || (!step.status && !isLoading)) && !step.isError && (
                          <span className="w-3.5 h-3.5 rounded-full bg-emerald-500/15 text-emerald-400 flex items-center justify-center">
                            <Check className="w-2.5 h-2.5" />
                          </span>
                        )}
                        {hasDetailsContent && !showDetails && (
                          <span className="text-slate-500">
                            {isManuallyExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5" />
                            )}
                          </span>
                        )}
                      </div>
                    </button>

                    {/* Step Details Body */}
                    {isExpanded && hasDetailsContent && (
                      <div className="mt-1.5 pl-6 space-y-1.5 w-full">
                        {(step.filePath || step.kind || typeof step.timestamp === 'number') && (
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-slate-500">
                            {step.kind && <span>type: {step.kind}</span>}
                            {step.filePath && (
                              <span className="text-emerald-400/90 break-all font-mono">
                                target: {step.filePath}
                              </span>
                            )}
                            {typeof step.timestamp === 'number' && (
                              <span>{new Date(step.timestamp).toLocaleTimeString()}</span>
                            )}
                          </div>
                        )}

                        {step.details && (
                          <div className={cn(
                            "text-[10px] p-2 rounded-lg border whitespace-pre-wrap break-words font-mono max-h-48 overflow-y-auto",
                            step.kind === 'thought'
                              ? "bg-amber-950/20 border-amber-500/30 text-amber-200"
                              : "bg-slate-950 border border-slate-800/90 text-slate-300"
                          )}>
                            <div className={cn(
                              "text-[9px] uppercase tracking-wider font-semibold mb-1",
                              step.kind === 'thought' ? "text-amber-400" : "text-slate-500"
                            )}>
                              {step.kind === 'thought'
                                ? 'Thinking Process & Plan'
                                : step.kind === 'read'
                                  ? 'File / Search Target'
                                  : step.kind === 'edit'
                                    ? 'Target File & Change Spec'
                                    : 'Input / Parameters'}
                            </div>
                            {step.details}
                          </div>
                        )}

                        {step.output && (
                          <div className={cn(
                            "text-[10px] p-2 rounded-lg border whitespace-pre-wrap break-words font-mono max-h-60 overflow-y-auto",
                            step.status === 'error' || step.isError
                              ? "bg-rose-950/40 border-rose-500/30 text-rose-200"
                              : step.kind === 'thought'
                                ? "bg-amber-950/25 border-amber-500/30 text-amber-100"
                                : step.kind === 'agent'
                                  ? "bg-violet-950/25 border-violet-500/30 text-violet-200"
                                  : step.kind === 'read'
                                    ? "bg-slate-950/90 border-emerald-500/25 text-emerald-100"
                                    : "bg-slate-950/90 border-indigo-500/25 text-slate-200"
                          )}>
                            <div className={cn(
                              "text-[9px] uppercase tracking-wider font-semibold mb-1",
                              step.status === 'error' || step.isError
                                ? "text-rose-400"
                                : step.kind === 'thought'
                                  ? "text-amber-300"
                                  : step.kind === 'agent'
                                    ? "text-violet-300"
                                    : step.kind === 'read'
                                      ? "text-emerald-400"
                                      : "text-indigo-300"
                            )}>
                              {step.status === 'error' || step.isError
                                ? 'Error Diagnostics'
                                : step.kind === 'thought'
                                  ? 'Reasoning Details & Instructions'
                                  : step.kind === 'agent'
                                    ? 'Multi-Agent Specification & Work Split'
                                    : step.kind === 'read'
                                      ? 'File Content & Matches'
                                      : 'Execution Result / Trace'}
                            </div>
                            {step.output}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="text-[11px] text-slate-500 font-mono py-2">
              Waiting for tool execution...
            </div>
          )}

          {/* Deep Live Execution Log Stream (visible when Show details is active) */}
          {showDetails && activityLogs && activityLogs.length > 0 && (
            <div className="pt-2 border-t border-slate-800/80 space-y-1.5">
              <div className="flex items-center justify-between text-[10px] font-mono text-slate-400">
                <span className="uppercase tracking-wider font-semibold text-slate-300">লাইভ কাজের লগ</span>
                <span>{activityLogs.length} entries</span>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800 max-h-48 overflow-y-auto space-y-1 font-mono text-[10px] text-slate-300">
                {activityLogs.filter((log, i) => i === 0 || log !== activityLogs[i - 1]).slice(-30).map((log, i) => (
                  <div key={i} className="leading-relaxed break-words border-b border-slate-900/80 last:border-none pb-0.5">
                    {log}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
