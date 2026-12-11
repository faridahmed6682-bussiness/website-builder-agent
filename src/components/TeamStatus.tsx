// Multi-agent team status strip — Planner → Coder → Reviewer → Tester.
// The server emits `agent_status` SSE events (role + working/done/failed);
// this strip shows each agent's live status while a build runs.
import React from 'react';

export interface AgentStatus {
  // C-LOW-21(g): the server also emits parallel-coder and vision agents
  // (server/agent/usage.ts AgentName) — render them instead of dropping
  // their status updates on the floor.
  role: 'planner' | 'coder' | 'reviewer' | 'tester' | 'parallel-coder' | 'vision';
  status: 'working' | 'done' | 'failed';
  detail?: string;
}

const ROLES: Array<{ role: AgentStatus['role']; label: string }> = [
  { role: 'planner', label: 'Planner' },
  { role: 'coder', label: 'Coder' },
  { role: 'reviewer', label: 'Reviewer' },
  { role: 'tester', label: 'Tester' },
  { role: 'parallel-coder', label: 'Parallel Coder' },
  { role: 'vision', label: 'Vision' },
];

export const TeamStatus: React.FC<{ statuses: AgentStatus[] }> = ({ statuses }) => {
  // No early return on empty: the panel shows all agents with grey
  // (idle) dots when no run is active — the Multi-Agent button opens this
  // panel even before the first build (live QA 2026-11-27: the button
  // showed no panel at all). Roles with no status yet render idle, so
  // Parallel Coder / Vision only light up when the server reports them.
  const byRole = new Map(statuses.map((s) => [s.role, s]));
  return (
    <div className="flex flex-wrap items-center gap-2 max-w-4xl mx-auto w-full px-1 py-1" aria-live="polite">
      {ROLES.map(({ role, label }) => {
        const s = byRole.get(role);
        const dot = !s
          ? 'bg-slate-600'
          : s.status === 'working'
            ? 'bg-sky-400 animate-pulse'
            : s.status === 'done'
              ? 'bg-emerald-400'
              : 'bg-rose-400';
        const text = !s ? 'text-slate-500' : s.status === 'working' ? 'text-sky-300' : s.status === 'done' ? 'text-emerald-300' : 'text-rose-300';
        const statusText = !s ? 'idle' : s.status;
        return (
          <span
            key={role}
            className={`inline-flex items-center gap-1.5 text-[11px] font-medium ${text}`}
            title={s?.detail || label}
            aria-label={`${label}: ${statusText}${s?.detail ? ` — ${s.detail}` : ''}`}
          >
            <span className={`w-2 h-2 rounded-full ${dot}`} aria-hidden="true" />
            {label}
            <span aria-hidden="true">{s?.status === 'working' ? '…' : s?.status === 'done' ? ' ✓' : s?.status === 'failed' ? ' ✕' : ''}</span>
            <span className="sr-only">({statusText})</span>
            {s?.detail && (s.status === 'failed' || s.status === 'working') && (
              <span className="max-w-[150px] truncate font-normal text-slate-400" aria-hidden="true">{s.detail}</span>
            )}
          </span>
        );
      })}
    </div>
  );
};
