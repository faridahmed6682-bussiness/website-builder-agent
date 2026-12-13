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

/**
 * The Firebase Auth instance, or null when the client is not configured.
 * Never initialises with missing values and never throws for a missing
 * config — callers treat null as "sign-in unavailable".
 */
export function getFirebaseAuth(): Auth | null {
  if (!isFirebaseConfigured) return null;
  try {
    if (!cachedApp) {
      const existing = getApps().find((app) => app.options.projectId === firebaseConfig.projectId);
      cachedApp = existing ?? initializeApp(firebaseConfig, 'nexus-site');
    }
    if (!cachedAuth) cachedAuth = getAuth(cachedApp);
    return cachedAuth;
  } catch {
    return null;
  }
}
