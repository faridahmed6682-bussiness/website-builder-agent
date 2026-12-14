import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import './index.css';
import { installConsoleScrub } from './lib/consoleScrub.ts';

// C23-L1: scrub key-shaped material from frontend console output.
installConsoleScrub();

// A15-M2: registerType 'prompt' (vite.config.ts) — a new SW waits
// instead of force-reloading the tab mid-turn/mid-live-call. We
// surface it through the App banner ('nexus:sw-update' event) and
// only activate + reload when the user taps Reload there, which
// calls the update function stashed on window below.
const updateSW = registerSW({
  immediate: true,
  // B15-L2: an installed PWA/tab kept open for days never discovered
  // a new deploy (no periodic update check), so the update banner
  // simply never appeared. Check hourly + on visibility regain.
  onRegisteredSW(_swUrl, registration) {
    if (!registration) return;
    const check = () => { if (navigator.onLine) void registration.update().catch(() => undefined); };
    setInterval(check, 60 * 60 * 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') check();
    });
  },
  onNeedRefresh() {
    (window as unknown as { __nexusUpdateSW?: () => Promise<void> }).__nexusUpdateSW =
      () => updateSW(true);
    window.dispatchEvent(new Event('nexus:sw-update'));
  },
});

// SERVER LOCK REMOVED (2026-12-05, user order): no lock screen and
// no auth fetch wrapper — /api/* is public, no token is attached.

// Top-level error boundary (C-HIGH-2): a bad message render must never
// whitescreen the whole app again.
const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Root element #root not found');
createRoot(rootEl).render(<ErrorBoundary><App /></ErrorBoundary>);
