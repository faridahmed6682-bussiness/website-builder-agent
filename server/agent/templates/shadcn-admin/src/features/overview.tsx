import { useState, type SyntheticEvent } from 'react';
import { Activity, DollarSign, FolderKanban, Plus, Trash2 } from 'lucide-react';
import type { DashboardRecord } from '../lib/firebase';

interface OverviewViewProps {
  records: DashboardRecord[];
  currency: string;
  monthlyBudgetTarget: number;
  loading: boolean;
  canWrite: boolean;
  onCreateRecord: (input: Omit<DashboardRecord, 'id' | 'createdAtMs'>) => Promise<void>;
  onDeleteRecord: (id: string) => Promise<void>;
}

function formatMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}

export function OverviewView({
  records,
  currency,
  monthlyBudgetTarget,
  loading,
  canWrite,
  onCreateRecord,
  onDeleteRecord,
}: OverviewViewProps) {
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('Operations');
  const [amountText, setAmountText] = useState('');
  const [status, setStatus] = useState<DashboardRecord['status']>('active');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function handleDelete(id: string) {
    setDeleteError(null);
    try {
      await onDeleteRecord(id);
    } catch (err: unknown) {
      setDeleteError(err instanceof Error ? err.message : 'Could not delete record.');
    }
  }

  const totalAmount = records.reduce((sum, r) => sum + r.amount, 0);
  const activeCount = records.filter((r) => r.status === 'active').length;
  const pendingCount = records.filter((r) => r.status === 'pending').length;
  const targetRatio = monthlyBudgetTarget > 0 ? Math.min(100, Math.round((totalAmount / monthlyBudgetTarget) * 100)) : null;

  async function handleSubmit(e: SyntheticEvent<HTMLFormElement>) {
    e.preventDefault();
    setFormError(null);
    const parsed = Number(amountText);
    if (!title.trim()) {
      setFormError('Enter a record title.');
      return;
    }
    if (!Number.isFinite(parsed) || parsed < 0) {
      setFormError('Enter a valid non-negative amount.');
      return;
    }
    setSubmitting(true);
    try {
      await onCreateRecord({ title: title.trim(), category: category.trim() || 'General', amount: parsed, status });
      setTitle('');
      setAmountText('');
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : 'Could not save record.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-400">
            <span>Total Tracked Volume</span>
            <DollarSign className="h-4 w-4 text-emerald-400" />
          </div>
          <p className="mt-2 text-2xl font-semibold text-white">{formatMoney(totalAmount, currency)}</p>
          <p className="mt-1 text-xs text-slate-400">
            {targetRatio !== null ? `${String(targetRatio)}% of monthly target` : 'Set a monthly target in Settings'}
          </p>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-400">
            <span>Total Records</span>
            <FolderKanban className="h-4 w-4 text-sky-400" />
          </div>
          <p className="mt-2 text-2xl font-semibold text-white">{String(records.length)}</p>
          <p className="mt-1 text-xs text-slate-400">Stored directly in your workspace</p>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-400">
            <span>Active Items</span>
            <Activity className="h-4 w-4 text-emerald-400" />
          </div>
          <p className="mt-2 text-2xl font-semibold text-white">{String(activeCount)}</p>
          <p className="mt-1 text-xs text-slate-400">Live operational records</p>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-400">
            <span>Pending Review</span>
            <Activity className="h-4 w-4 text-amber-400" />
          </div>
          <p className="mt-2 text-2xl font-semibold text-white">{String(pendingCount)}</p>
          <p className="mt-1 text-xs text-slate-400">Awaiting completion</p>
        </div>
      </div>

      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
        <h2 className="text-base font-semibold text-white">Add Record</h2>
        <p className="mt-1 text-xs text-slate-400">
          {canWrite
            ? 'New entries persist to Firestore under your authenticated account.'
            : 'Configure Firebase and sign in from the Auth view to persist entries.'}
        </p>

        <form onSubmit={(e) => { void handleSubmit(e); }} className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-5">
          <div className="sm:col-span-2">
            <label htmlFor="overview-title" className="mb-1 block text-xs text-slate-300">
              Title
            </label>
            <input
              id="overview-title"
              type="text"
              value={title}
              onChange={(e) => { setTitle(e.target.value); }}
              placeholder="Invoice or project name"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="overview-category" className="mb-1 block text-xs text-slate-300">
              Category
            </label>
            <input
              id="overview-category"
              type="text"
              value={category}
              onChange={(e) => { setCategory(e.target.value); }}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="overview-amount" className="mb-1 block text-xs text-slate-300">
              Amount ({currency})
            </label>
            <input
              id="overview-amount"
              type="number"
              min="0"
              step="0.01"
              value={amountText}
              onChange={(e) => { setAmountText(e.target.value); }}
              placeholder="0.00"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div className="flex items-end gap-2">
            <div className="flex-1">
              <label htmlFor="overview-status" className="mb-1 block text-xs text-slate-300">
                Status
              </label>
              <select
                id="overview-status"
                value={status}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === 'active' || val === 'pending' || val === 'archived') setStatus(val);
                }}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
              >
                <option value="active">Active</option>
                <option value="pending">Pending</option>
                <option value="archived">Archived</option>
              </select>
            </div>
            <button
              type="submit"
              disabled={submitting || !canWrite}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Plus className="h-4 w-4" />
              Save
            </button>
          </div>
        </form>

        {formError && <p className="mt-2 text-xs text-rose-400">{formError}</p>}
      </section>

      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
        <h2 className="text-base font-semibold text-white">Recent Activity</h2>
        {loading ? (
          <p className="mt-3 text-sm text-slate-400">Loading workspace records...</p>
        ) : records.length === 0 ? (
          <p className="mt-3 text-sm text-slate-400">
            No records yet. Add your first record above once connected.
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-slate-800">
            {records.slice(0, 6).map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-white">{item.title}</p>
                  <p className="text-xs text-slate-400">
                    {item.category} · {item.status}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-sm font-semibold text-slate-200">
                    {formatMoney(item.amount, currency)}
                  </span>
                  <button
                    type="button"
                    aria-label={`Delete ${item.title}`}
                    disabled={!canWrite}
                    onClick={() => { void handleDelete(item.id); }}
                    className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-rose-400 disabled:opacity-40"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {deleteError && <p className="mt-3 text-xs text-rose-400">{deleteError}</p>}
      </section>
    </div>
  );
}
