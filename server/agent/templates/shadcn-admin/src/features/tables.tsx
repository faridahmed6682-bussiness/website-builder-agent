import { useMemo, useState } from 'react';
import { ArrowUpDown, Download, Search, Trash2 } from 'lucide-react';
import type { DashboardRecord } from '../lib/firebase';

interface TablesViewProps {
  records: DashboardRecord[];
  currency: string;
  canWrite: boolean;
  onDeleteRecord: (id: string) => Promise<void>;
}

function escapeCsvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export function TablesView({ records, currency, canWrite, onDeleteRecord }: TablesViewProps) {
  const [queryText, setQueryText] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | DashboardRecord['status']>('all');
  const [sortDesc, setSortDesc] = useState(true);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function handleDelete(id: string) {
    setDeleteError(null);
    try {
      await onDeleteRecord(id);
    } catch (err: unknown) {
      setDeleteError(err instanceof Error ? err.message : 'Could not delete record.');
    }
  }

  const visibleRows = useMemo(() => {
    const q = queryText.trim().toLowerCase();
    return records
      .filter((r) => (statusFilter === 'all' ? true : r.status === statusFilter))
      .filter((r) => (!q ? true : r.title.toLowerCase().includes(q) || r.category.toLowerCase().includes(q)))
      .sort((a, b) => (sortDesc ? b.createdAtMs - a.createdAtMs : a.createdAtMs - b.createdAtMs));
  }, [records, queryText, statusFilter, sortDesc]);

  function exportCsv() {
    const header = ['Title', 'Category', 'Status', 'Amount', 'Currency', 'CreatedAt'];
    const lines = [
      header.map(escapeCsvCell).join(','),
      ...visibleRows.map((r) =>
        [
          r.title,
          r.category,
          r.status,
          String(r.amount),
          currency,
          new Date(r.createdAtMs).toISOString(),
        ]
          .map(escapeCsvCell)
          .join(','),
      ),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'workspace-records.csv';
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <section className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/70 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-white">Records Table</h2>
        <button
          type="button"
          disabled={visibleRows.length === 0}
          onClick={exportCsv}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-40"
        >
          <Download className="h-3.5 w-3.5" />
          Export CSV
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
          <label htmlFor="table-search" className="sr-only">
            Search records
          </label>
          <input
            id="table-search"
            type="search"
            value={queryText}
            onChange={(e) => { setQueryText(e.target.value); }}
            placeholder="Filter by title or category..."
            className="w-full rounded-lg border border-slate-700 bg-slate-950 py-2 pl-9 pr-3 text-sm text-white placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
          />
        </div>

        <label htmlFor="table-status-filter" className="sr-only">
          Filter status
        </label>
        <select
          id="table-status-filter"
          value={statusFilter}
          onChange={(e) => {
            const val = e.target.value;
            if (val === 'all' || val === 'active' || val === 'pending' || val === 'archived') {
              setStatusFilter(val);
            }
          }}
          className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
        >
          <option value="all">All statuses</option>
          <option value="active">Active</option>
          <option value="pending">Pending</option>
          <option value="archived">Archived</option>
        </select>

        <button
          type="button"
          onClick={() => { setSortDesc((v) => !v); }}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-200 hover:bg-slate-800"
        >
          <ArrowUpDown className="h-4 w-4" />
          {sortDesc ? 'Newest' : 'Oldest'}
        </button>
      </div>

      {deleteError && <p className="text-xs text-rose-400">{deleteError}</p>}

      {visibleRows.length === 0 ? (
        <p className="py-8 text-center text-sm text-slate-400">No matching records found.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-800 text-xs text-slate-400">
                <th className="py-2 pr-4 font-medium">Title</th>
                <th className="py-2 pr-4 font-medium">Category</th>
                <th className="py-2 pr-4 font-medium">Status</th>
                <th className="py-2 pr-4 text-right font-medium">Amount</th>
                <th className="py-2 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {visibleRows.map((row) => (
                <tr key={row.id} className="hover:bg-slate-950/50">
                  <td className="py-2.5 pr-4 font-medium text-white">{row.title}</td>
                  <td className="py-2.5 pr-4 text-slate-300">{row.category}</td>
                  <td className="py-2.5 pr-4 text-slate-300">{row.status}</td>
                  <td className="py-2.5 pr-4 text-right text-slate-200">
                    {currency} {row.amount.toFixed(2)}
                  </td>
                  <td className="py-2.5 text-right">
                    <button
                      type="button"
                      aria-label={`Remove ${row.title}`}
                      disabled={!canWrite}
                      onClick={() => { void handleDelete(row.id); }}
                      className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-rose-400 disabled:opacity-40"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
