// Firebase client SDK init — site sign-in (user order 2026-12-06 ~00:44:
// Firebase Auth replaces the GIS implementation).
//
// Env vars ONLY, read via import.meta.env — never hardcoded: the project
// id, auth domain, api key and app id live in the Render env vars
// (VITE_FIREBASE_*), set by the parallel browser task. When any of them
// is absent the client reports "not configured" (isFirebaseConfigured ===
// false) and the sign-in button shows the setup notice; nothing is
// invented and no Firebase call is attempted.
//
// This is the SITE's own Firebase init (Auth only). The generated-project
// snippets in server/agent/firebaseConnect.ts and the shadcn-admin
// template's src/lib/firebase.ts are separate code and are not used here.

import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import { getAuth, type Auth } from 'firebase/auth';

// Same defensive read as the repo's template init
// (server/agent/templates/shadcn-admin/src/lib/firebase.ts): import.meta
// may be unavailable in a non-Vite context, and a non-string value is
// treated as absent.
function readEnv(key: string): string {
  try {
    const env = (import.meta as unknown as { env?: Record<string, unknown> }).env;
    const val = env?.[key];
    return typeof val === 'string' ? val.trim() : '';
  } catch {
    return '';
  }
}

const firebaseConfig = {
  apiKey: readEnv('VITE_FIREBASE_API_KEY'),
  authDomain: readEnv('VITE_FIREBASE_AUTH_DOMAIN'),
  projectId: readEnv('VITE_FIREBASE_PROJECT_ID'),
  appId: readEnv('VITE_FIREBASE_APP_ID'),
};

/** True only when all four VITE_FIREBASE_* vars are present. */
// A27-L2: shape-validate, not just presence.
function isPlausibleFirebaseConfig(cfg: typeof firebaseConfig): boolean {
  if (!cfg.apiKey || cfg.apiKey.length < 10) return false;
  if (!cfg.authDomain || cfg.authDomain.includes('://') || cfg.authDomain.includes('/') || !cfg.authDomain.includes('.')) return false;
  if (!cfg.projectId || !/^[a-z0-9][a-z0-9-]*$/.test(cfg.projectId)) return false;
  if (!cfg.appId || !/^1:\d+:(web|ios|android):[A-Za-z0-9]+$/.test(cfg.appId)) return false;
  return true;
}
export const isFirebaseConfigured = isPlausibleFirebaseConfig(firebaseConfig);

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;
let initFailed = false;

/** B27-M8: true when config is present but init failed — the hook
 * surfaces this as not-configured instead of a generic failure on
 * every click. */
export function isFirebaseInitFailed(): boolean {
  return initFailed;
}

function configMatches(app: FirebaseApp): boolean {
  const o = app.options;
  return o.projectId === firebaseConfig.projectId
    && o.apiKey === firebaseConfig.apiKey
    && o.appId === firebaseConfig.appId
    && o.authDomain === firebaseConfig.authDomain;
}

/**
 * The Firebase Auth instance, or null when the client is not configured.
 * Never initialises with missing values and never throws for a missing
 * config — callers treat null as "sign-in unavailable".
 */
export function getFirebaseAuth(): Auth | null {
  if (!isFirebaseConfigured) return null;
  try {
    if (!cachedApp) {
      // B27-M8: adopt an existing app only on a FULL config match
      // (name alone / projectId alone could adopt another app's
      // credentials); otherwise initialise under a config-derived
      // name so a stale 'nexus-site' app cannot wedge init forever.
      const existing = getApps().find((app) => configMatches(app));
      if (existing) {
        cachedApp = existing;
      } else {
        // Keep the historical 'nexus-site' name when it is free
        // (Auth persistence is keyed by app name — renaming would
        // sign everyone out once); derive a name only when a
        // mismatched app already holds it.
        const holder = getApps().find((app) => app.name === 'nexus-site');
        if (!holder) {
          cachedApp = initializeApp(firebaseConfig, 'nexus-site');
        } else {
          let hash = 0;
          const seed = `${firebaseConfig.projectId}:${firebaseConfig.appId}`;
          for (let i = 0; i < seed.length; i += 1) hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
          const name = `nexus-site-${firebaseConfig.projectId}-${(hash >>> 0).toString(36)}`;
          const named = getApps().find((app) => app.name === name);
          cachedApp = named && configMatches(named) ? named : initializeApp(firebaseConfig, named ? `${name}-${String(getApps().length)}` : name);
        }
      }
    }
    if (!cachedAuth) cachedAuth = getAuth(cachedApp);
    initFailed = false;
    return cachedAuth;
  } catch {
    if (!initFailed) {
      initFailed = true;
      // Diagnostic only — no config values logged.
      console.error('[firebase] Auth initialisation failed — sign-in is unavailable on this page.');
    }
    return null;
  }
}
