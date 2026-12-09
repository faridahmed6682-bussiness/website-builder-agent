import { useEffect, useState, type SyntheticEvent } from 'react';
import { Save } from 'lucide-react';
import type { WorkspaceSettings } from '../lib/firebase';

interface SettingsViewProps {
  settings: WorkspaceSettings;
  canWrite: boolean;
  onSaveSettings: (next: WorkspaceSettings) => Promise<void>;
}

export function SettingsView({ settings, canWrite, onSaveSettings }: SettingsViewProps) {
  const [draft, setDraft] = useState<WorkspaceSettings>(settings);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  // Only adopt remote settings while the user has no unsaved edits: a
  // snapshot arriving from another tab/device (or the initial load landing
  // late) must not clobber text the user is still typing.
  useEffect(() => {
    if (!dirty) setDraft(settings);
  }, [settings, dirty]);

  function updateDraft(next: WorkspaceSettings) {
    setDraft(next);
    setDirty(true);
  }

  async function handleSubmit(e: SyntheticEvent<HTMLFormElement>) {
    e.preventDefault();
    setMessage(null);
    setSaving(true);
    try {
      await onSaveSettings(draft);
      setDirty(false);
      setMessage('Workspace settings saved.');
    } catch (err: unknown) {
      setMessage(err instanceof Error ? err.message : 'Could not save settings.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="max-w-xl rounded-xl border border-slate-800 bg-slate-900/70 p-5">
      <h2 className="text-base font-semibold text-white">Workspace Settings</h2>
      <p className="mt-1 text-xs text-slate-400">
        {canWrite
          ? 'Settings sync to Firestore under your account.'
          : 'Sign in with Firebase configured to persist settings remotely.'}
      </p>

      <form onSubmit={(e) => { void handleSubmit(e); }} className="mt-4 space-y-4">
        <div>
          <label htmlFor="settings-name" className="mb-1 block text-xs text-slate-300">
            Workspace Name
          </label>
          <input
            id="settings-name"
            type="text"
            value={draft.workspaceName}
            onChange={(e) => { updateDraft({ ...draft, workspaceName: e.target.value }); }}
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="settings-currency" className="mb-1 block text-xs text-slate-300">
              Currency Code
            </label>
            <input
              id="settings-currency"
              type="text"
              maxLength={6}
              value={draft.currency}
              onChange={(e) => { updateDraft({ ...draft, currency: e.target.value.toUpperCase() }); }}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="settings-target" className="mb-1 block text-xs text-slate-300">
              Monthly Budget Target
            </label>
            <input
              id="settings-target"
              type="number"
              min="0"
              step="1"
              value={draft.monthlyBudgetTarget}
              onChange={(e) => { updateDraft({ ...draft, monthlyBudgetTarget: Number(e.target.value) || 0 }); }}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
          </div>
        </div>

        <label className="flex items-center gap-2 text-sm text-slate-200">
          <input
            type="checkbox"
            checked={draft.alertsEnabled}
            onChange={(e) => { updateDraft({ ...draft, alertsEnabled: e.target.checked }); }}
            className="h-4 w-4 rounded border-slate-600 bg-slate-950 text-emerald-500"
          />
          Enable threshold notifications
        </label>

        <button
          type="submit"
          disabled={saving || !canWrite}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Save className="h-4 w-4" />
          {saving ? 'Saving...' : 'Save Settings'}
        </button>

        {message && <p className="text-xs text-slate-300">{message}</p>}
      </form>
    </section>
  );
}
