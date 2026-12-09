import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import { BarChart3, LayoutDashboard, Lock, Menu, Settings, Table, X } from 'lucide-react';
import {
  DEFAULT_WORKSPACE_SETTINGS,
  createDashboardRecord,
  isFirebaseConfigured,
  removeDashboardRecord,
  saveWorkspaceSettings,
  subscribeAuthUser,
  subscribeDashboardRecords,
  subscribeWorkspaceSettings,
  type DashboardRecord,
  type WorkspaceSettings,
} from './lib/firebase';
import { OverviewView } from './features/overview';
import { AnalyticsView } from './features/analytics';
import { TablesView } from './features/tables';
import { SettingsView } from './features/settings';
import { AuthView } from './features/auth';

type NavTab = 'overview' | 'analytics' | 'tables' | 'settings' | 'auth';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'analytics', label: 'Analytics', icon: BarChart3 },
  { id: 'tables', label: 'Tables', icon: Table },
  { id: 'settings', label: 'Settings', icon: Settings },
  { id: 'auth', label: 'Auth', icon: Lock },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [records, setRecords] = useState<DashboardRecord[]>([]);
  const [settings, setSettings] = useState<WorkspaceSettings>(DEFAULT_WORKSPACE_SETTINGS);
  const [loadingRecords, setLoadingRecords] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);

  useEffect(() => {
    return subscribeAuthUser((nextUser) => {
      setUser(nextUser);
    });
  }, []);

  useEffect(() => {
    if (!user) {
      setRecords([]);
      setSettings(DEFAULT_WORKSPACE_SETTINGS);
      setLoadingRecords(false);
      return;
    }
    setLoadingRecords(true);
    setDataError(null);
    const unsubRecords = subscribeDashboardRecords(
      user.uid,
      (nextRecords) => {
        setRecords(nextRecords);
        setLoadingRecords(false);
      },
      (errMsg) => {
        setDataError(errMsg);
        setLoadingRecords(false);
      },
    );
    const unsubSettings = subscribeWorkspaceSettings(
      user.uid,
      setSettings,
      (errMsg) => {
        setDataError(errMsg);
      },
    );
    return () => {
      unsubRecords();
      unsubSettings();
    };
  }, [user]);

  const canWrite = Boolean(isFirebaseConfigured && user);

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 md:flex">
      <aside
        className={`${
          mobileMenuOpen ? 'block' : 'hidden'
        } border-b border-slate-800 bg-slate-900/95 p-4 md:block md:w-60 md:shrink-0 md:border-b-0 md:border-r`}
      >
        <div className="flex items-center justify-between pb-4 md:pb-6">
          <span className="text-sm font-semibold tracking-tight text-white">
            {settings.workspaceName}
          </span>
          <button
            type="button"
            aria-label="Close navigation menu"
            onClick={() => { setMobileMenuOpen(false); }}
            className="rounded p-1 text-slate-400 hover:bg-slate-800 md:hidden"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <nav aria-label="Dashboard sections" className="space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveTab(item.id);
                  setMobileMenuOpen(false);
                }}
                className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition ${
                  active
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {item.label}
              </button>
            );
          })}
        </nav>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-slate-800 bg-slate-950/90 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              aria-label="Open navigation menu"
              onClick={() => { setMobileMenuOpen(true); }}
              className="rounded-lg border border-slate-800 p-1.5 text-slate-300 hover:bg-slate-900 md:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
            <h1 className="text-lg font-semibold capitalize text-white">{activeTab}</h1>
          </div>

          <button
            type="button"
            onClick={() => { setActiveTab('auth'); }}
            className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-700"
          >
            {user ? (user.email ?? 'Account') : isFirebaseConfigured ? 'Sign In' : 'Connect Firebase'}
          </button>
        </header>

        <main className="flex-1 p-4 sm:p-6">
          {dataError && (
            <div className="mb-4 rounded-lg border border-rose-500/40 bg-rose-950/40 px-4 py-2.5 text-xs text-rose-200">
              {dataError}
            </div>
          )}

          {activeTab === 'overview' && (
            <OverviewView
              records={records}
              currency={settings.currency}
              monthlyBudgetTarget={settings.monthlyBudgetTarget}
              loading={loadingRecords}
              canWrite={canWrite}
              onCreateRecord={async (input) => {
                if (!user) throw new Error('Sign in required.');
                await createDashboardRecord(user.uid, input);
              }}
              onDeleteRecord={async (id) => {
                await removeDashboardRecord(id);
              }}
            />
          )}

          {activeTab === 'analytics' && (
            <AnalyticsView records={records} currency={settings.currency} />
          )}

          {activeTab === 'tables' && (
            <TablesView
              records={records}
              currency={settings.currency}
              canWrite={canWrite}
              onDeleteRecord={async (id) => {
                await removeDashboardRecord(id);
              }}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsView
              settings={settings}
              canWrite={canWrite}
              onSaveSettings={async (next) => {
                if (!user) throw new Error('Sign in required.');
                await saveWorkspaceSettings(user.uid, next);
              }}
            />
          )}

          {activeTab === 'auth' && <AuthView user={user} />}
        </main>
      </div>
    </div>
  );
}
