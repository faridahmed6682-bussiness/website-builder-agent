// GOOGLE-SIGNIN-MENU-UI — static assertions for the Firebase Auth
// Google sign-in + per-login key pools client change (user order
// 2026-12-06 ~00:02: "রেন্ডার থেকে কি সরাও আর গুগল সাইন ইন সিস্টেম করো",
// Firebase Auth implementation ordered 2026-12-06 ~00:44).
//
// Run: npx tsx server/agent/__tests__/test-google-signin-menu-ui.ts
// Exit 0 on pass, non-zero on failure. No server, no browser, no network:
// the test reads the source files and asserts the sign-in wiring, the
// per-account pool routing, the restore gate, and the role carried through
// the hook — the audit's focus points.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel: string): string => readFileSync(path.join(WORKTREE, rel), 'utf8');

const hookSrc = read('src/lib/useGoogleAuth.ts');
const firebaseClientSrc = read('src/lib/firebaseClient.ts');
const buttonSrc = read('src/components/GoogleSignInButton.tsx');
const sidebarSrc = read('src/components/SidebarDrawer.tsx');
const appSrc = read('src/App.tsx');
const secretsSrc = read('src/components/SecretsModal.tsx');
const dashboardSrc = read('src/components/Dashboard.tsx');
const managerSrc = read('src/lib/secretsManager.ts');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function mustContain(src: string, needle: string, what: string): void {
  assert.ok(src.includes(needle), `${what} — missing ${JSON.stringify(needle)}`);
}

function mustNotContain(src: string, needle: string, what: string): void {
  assert.ok(!src.includes(needle), `${what} — must not contain ${JSON.stringify(needle)}`);
}

// --- Hook: Firebase Auth (Google provider) against the server contract ---
check('hook: uses the Firebase Auth web SDK, no GIS script', () => {
  mustContain(hookSrc, 'firebase/auth', 'Firebase Auth SDK import');
  mustContain(hookSrc, 'GoogleAuthProvider', 'Google provider');
  mustContain(hookSrc, 'signInWithPopup', 'popup sign-in');
  mustContain(hookSrc, 'onAuthStateChanged', 'auth-state listener');
  mustContain(hookSrc, 'isFirebaseConfigured', 'configured comes from the Firebase client config');
  mustContain(firebaseClientSrc, 'VITE_FIREBASE_API_KEY', 'client config comes from VITE_FIREBASE_* env vars');
  mustNotContain(hookSrc, 'https://accounts.google.com/gsi/client', 'no GIS script URL in the hook');
  mustNotContain(read('index.html'), 'accounts.google.com/gsi/client', 'index.html must not carry the GIS tag');
  mustNotContain(hookSrc, 'GOOGLE_SIGNIN_CLIENT_ID', 'no GIS client id in the hook');
});
check('hook: calls the signin + connection + disconnect endpoints (no nonce, no config fetch)', () => {
  mustContain(hookSrc, "fetchAuthJson('/api/google/signin'", 'signin POST');
  mustContain(hookSrc, "'/api/google/connection'", 'connection probe');
  mustContain(hookSrc, "'/api/google/disconnect'", 'disconnect POST');
  mustNotContain(hookSrc, '/api/google/nonce', 'no nonce endpoint in the Firebase flow');
  mustNotContain(hookSrc, '/api/google/config', 'no server config fetch — the client config is VITE_FIREBASE_* env vars');
});
check('hook: the Firebase ID token rides as a Bearer header and is NEVER stored', () => {
  mustContain(hookSrc, 'getIdToken', 'Firebase ID token minted from the signed-in user');
  mustContain(hookSrc, 'Authorization: `Bearer ${idToken}`', 'ID token sent as a Bearer header');
  mustNotContain(hookSrc, 'JSON.stringify({ idToken', 'ID token never sent in a JSON body');
  mustNotContain(hookSrc, 'body: JSON.stringify({ credential })', 'no GIS credential POST');
  mustNotContain(hookSrc, 'localStorage.setItem', 'no localStorage write anywhere in the auth hook');
  mustNotContain(hookSrc, 'localStorage.getItem', 'no localStorage read anywhere in the auth hook');
  mustNotContain(hookSrc, 'sessionStorage', 'no sessionStorage use anywhere in the auth hook');
});
check('hook: exposes the session profile + role (admin/user) from the server only', () => {
  mustContain(hookSrc, "role: 'admin' | 'user'", 'GoogleUserProfile carries role');
  mustContain(hookSrc, "role: value.role === 'admin' ? 'admin' : 'user'", 'role defaults to user, only an explicit server admin counts');
  mustContain(hookSrc, 'export function useGoogleAuth', 'hook is exported');
  mustContain(hookSrc, 'signIn', 'signIn exposed');
  mustContain(hookSrc, 'signOut', 'signOut exposed');
  mustContain(hookSrc, 'refresh', 'refresh exposed');
});
check('hook: exposes the full auth state interface', () => {
  for (const field of ['user', 'loading', 'configured', 'signingIn', 'error'] as const) {
    assert.ok(hookSrc.includes(field), `GoogleAuthState must expose ${field}`);
  }
});
check('hook: no admin email is hardcoded in the client', () => {
  for (const [name, src] of [['hook', hookSrc], ['button', buttonSrc], ['drawer', sidebarSrc], ['app', appSrc], ['secrets', secretsSrc], ['dashboard', dashboardSrc]] as const) {
    mustNotContain(src, 'faridahmed6682', `${name} must not hardcode the admin email`);
    mustNotContain(src, 'foridahmed6682', `${name} must not hardcode the admin email`);
  }
});
check('hook: sign-out failure stays signed in (mirrors GitHub disconnect)', () => {
  mustContain(hookSrc, 'Google থেকে সাইন আউট হয়নি', 'sign-out error surfaced (Bengali, B27-L1)');
  mustContain(hookSrc, 'setUser(null)', 'user cleared only on a successful disconnect');
});

// --- Drawer: account block under the header, above New Chat --------------
check('drawer: account block sits under the header, above New Chat', () => {
  mustContain(sidebarSrc, 'googleAuth: GoogleAuthState', 'drawer takes the shared auth state');
  mustContain(sidebarSrc, '<GoogleSignInButton auth={googleAuth} variant="drawer" disabled={actionBusyId !== null} />', 'drawer renders the account row (disabled during drawer action, r2p3-s26-M7)');
  const headerEnd = sidebarSrc.indexOf('GoogleSignInButton auth={googleAuth}');
  const newChat = sidebarSrc.indexOf('New Chat Canvas');
  assert.ok(headerEnd > 0 && newChat > headerEnd, 'account block must sit above New Chat Canvas');
  mustContain(sidebarSrc, 'Google sign-in account block (2026-12-06)', 'placement comment records the decision');
});
check('drawer: nothing new in either header row (360px budget)', () => {
  mustNotContain(sidebarSrc, 'Google দিয়ে সাইন ইন', 'no sign-in text in the drawer header itself — it lives in the account block');
});

// --- Button: signed-out / signed-in states + Admin label only ------------
check('button: signed-out row, signed-in avatar + truncated email + sign-out', () => {
  mustContain(buttonSrc, 'Google দিয়ে সাইন ইন', 'Bengali sign-in label');
  mustContain(buttonSrc, 'aria-label="Sign out of Google"', 'sign-out button labelled');
  mustContain(buttonSrc, 'truncate', 'name/email truncate in the 272px drawer');
  mustContain(buttonSrc, "min-h-[40px]", 'sign-in row is at least 40px tall');
});
check('button: at most a small Admin label — no admin panel UI here', () => {
  mustContain(buttonSrc, ">Admin</span>", 'small Admin label next to the account name');
  mustNotContain(buttonSrc, 'AdminPanel', 'no admin panel component is built in this change');
  mustNotContain(buttonSrc, 'admin-panel', 'no admin panel route is built in this change');
});

// --- App: one hook, wired at BOTH drawer + SecretsModal mount sites -----
check('app: single useGoogleAuth instance passed to both drawers and both SecretsModals', () => {
  mustContain(appSrc, 'const googleAuth = useGoogleAuth();', 'one hook instance in App');
  const drawerWires = appSrc.split('googleAuth={googleAuth}').length - 1;
  assert.ok(drawerWires >= 5, `expected >= 5 googleAuth wirings (2 drawer + 2 SecretsModal + Dashboard), got ${String(drawerWires)}`);
});
check('app: restore is gated off once the session probe settles signed-in', () => {
  mustContain(appSrc, 'if (googleAuth.loading || restoreAttemptedRef.current) return;', 'restore waits for the session probe');
  mustContain(appSrc, 'if (!googleAuth.user) {', 'restore runs only when signed out');
  mustContain(appSrc, 'restoreServerKeysFromLocal({ isSignedIn: () => googleAuthUserRef.current !== null }).catch(() => {});', 'signed-out restore call kept with live sign-in re-probe (P3-M4)');
});
check('app: activeKeysCount counts the signed-in account keys, not the local pool', () => {
  mustContain(appSrc, 'fetchServerAccountKeysCount', 'signed-in badge count comes from the server pool');
  mustContain(appSrc, 'refreshActiveKeysCount', 'badge refresh is shared by both modals');
});

// --- secretsManager: per-account pool + gated restore --------------------
check('secretsManager: per-account helpers exist alongside the local path', () => {
  mustContain(managerSrc, 'export function getAccountKeys', 'per-account read');
  mustContain(managerSrc, 'export function saveAccountKeys', 'per-account save');
  mustContain(managerSrc, 'saveAccountKeysAndSync(', 'per-account save+sync');
  mustContain(managerSrc, 'export function addAccountKey', 'per-account add');
  mustContain(managerSrc, 'export function removeAccountKey', 'per-account delete');
  mustContain(managerSrc, 'export function toggleAccountKeyActive', 'per-account toggle');
  mustContain(managerSrc, ':google:${accountId}', 'per-account storage key is namespaced by account');
  mustContain(managerSrc, 'export function getLocalKeys', 'signed-out local path kept');
});
check('secretsManager: restoreServerKeysFromLocal early-returns when signed in', () => {
  mustContain(managerSrc, 'if (opts?.signedIn) return false;', 'signed-in early return is the second lock');
});
check('secretsManager: signed-in badge count never counts env keys', () => {
  mustContain(managerSrc, 'export async function fetchServerAccountKeysCount', 'server count helper');
  mustContain(managerSrc, "!id.startsWith('env-')", 'env keys excluded from the count');
});

// --- SecretsModal: account pool routing, import offered never auto-merged -
check('secretsModal: signed-in pool routing + account line + import offer', () => {
  mustContain(secretsSrc, 'googleAuth?: GoogleAuthState', 'modal takes the shared auth state');
  mustContain(secretsSrc, 'getAccountKeys(accountId)', 'signed-in reads use the account pool');
  mustContain(secretsSrc, 'saveAccountKeysAndSync(accountId', 'signed-in writes use the account pool');
  mustContain(secretsSrc, '<GoogleSignInButton auth={googleAuth} variant="inline" disabled={poolBusy || bulkBusy || importBusy} />', 'account line in the modal (disabled during pool mutation, r2p3-s26-M3)');
  mustContain(secretsSrc, 'অ্যাকাউন্টে নিন', 'one-time import button');
  mustContain(secretsSrc, 'NEVER auto-merged', 'no auto-merge rule stated in code');
  mustContain(secretsSrc, 'এই অ্যাকাউন্টের (', 'signed-in empty state names the account');
});

// --- Dashboard: Keys tab account line + signed-out prompt -----------------
check('dashboard: Keys tab shows the account line and the signed-out prompt', () => {
  mustContain(dashboardSrc, 'googleAuth?: GoogleAuthState', 'dashboard takes the shared auth state');
  mustContain(dashboardSrc, '<GoogleSignInButton auth={googleAuth} variant="inline" disabled={addingKey || bulkBusy || keyMutationBusy} />', 'account line in the Keys tab (disabled during key mutation, B13-H3)');
  mustContain(dashboardSrc, 'Google দিয়ে সাইন ইন করুন — আপনার key pool দেখতে', 'signed-out prompt');
  mustContain(dashboardSrc, 'আপনার অ্যাকাউন্টের key pool', 'signed-in intro names the account pool');
});

if (failures.length > 0) {
  console.error(`\ntest-google-signin-menu-ui: ${String(failures.length)} of ${String(checks)} checks FAILED`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-google-signin-menu-ui: ALL ${String(checks)} checks passed`);
process.exit(0);
