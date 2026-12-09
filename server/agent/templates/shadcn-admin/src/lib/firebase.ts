import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  type Auth,
  type User,
} from 'firebase/auth';
import {
  getFirestore,
  collection,
  addDoc,
  deleteDoc,
  doc,
  query,
  where,
  orderBy,
  onSnapshot,
  setDoc,
  serverTimestamp,
  type Firestore,
} from 'firebase/firestore';

export interface DashboardRecord {
  id: string;
  title: string;
  category: string;
  amount: number;
  status: 'active' | 'pending' | 'archived';
  createdAtMs: number;
}

export interface WorkspaceSettings {
  workspaceName: string;
  currency: string;
  monthlyBudgetTarget: number;
  alertsEnabled: boolean;
}

export const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettings = {
  workspaceName: 'Operations Workspace',
  currency: 'USD',
  monthlyBudgetTarget: 0,
  alertsEnabled: true,
};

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
  storageBucket: readEnv('VITE_FIREBASE_STORAGE_BUCKET'),
  messagingSenderId: readEnv('VITE_FIREBASE_MESSAGING_SENDER_ID'),
  appId: readEnv('VITE_FIREBASE_APP_ID'),
};

export const isFirebaseConfigured = Boolean(
  firebaseConfig.apiKey && firebaseConfig.authDomain && firebaseConfig.projectId && firebaseConfig.appId,
);

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;
let cachedDb: Firestore | null = null;

function ensureFirebase(): { app: FirebaseApp; auth: Auth; db: Firestore } | null {
  if (!isFirebaseConfigured) return null;
  if (!cachedApp) {
    cachedApp = getApps()[0] ?? initializeApp(firebaseConfig);
  }
  if (!cachedAuth) cachedAuth = getAuth(cachedApp);
  if (!cachedDb) cachedDb = getFirestore(cachedApp);
  return { app: cachedApp, auth: cachedAuth, db: cachedDb };
}

export function subscribeAuthUser(cb: (user: User | null) => void): () => void {
  const fb = ensureFirebase();
  if (!fb) {
    cb(null);
    return () => {};
  }
  return onAuthStateChanged(fb.auth, cb);
}

export async function signInAccount(email: string, password: string): Promise<User> {
  const fb = ensureFirebase();
  if (!fb) throw new Error('Firebase is not configured.');
  const cred = await signInWithEmailAndPassword(fb.auth, email.trim(), password);
  return cred.user;
}

export async function signUpAccount(email: string, password: string): Promise<User> {
  const fb = ensureFirebase();
  if (!fb) throw new Error('Firebase is not configured.');
  const cred = await createUserWithEmailAndPassword(fb.auth, email.trim(), password);
  return cred.user;
}

export async function signOutAccount(): Promise<void> {
  const fb = ensureFirebase();
  if (!fb) return;
  await signOut(fb.auth);
}

export function subscribeDashboardRecords(
  userId: string,
  onRecords: (records: DashboardRecord[]) => void,
  onError: (message: string) => void,
): () => void {
  const fb = ensureFirebase();
  if (!fb) {
    onRecords([]);
    return () => {};
  }
  // The records query is an equality filter on `userId` plus an
  // `orderBy` on `createdAtMs`, which Firestore refuses without a
  // composite index. The template ships it in `firestore.indexes.json`
  // (admin_records: userId ASC, createdAtMs DESC) — deploy it with
  // `firebase deploy --only firestore` before first use.
  const q = query(
    collection(fb.db, 'admin_records'),
    where('userId', '==', userId),
    orderBy('createdAtMs', 'desc'),
  );
  return onSnapshot(
    q,
    (snap) => {
      const items: DashboardRecord[] = snap.docs.map((d) => {
        const data = d.data() as Record<string, unknown>;
        const rawStatus = data.status;
        const status: DashboardRecord['status'] =
          rawStatus === 'pending' || rawStatus === 'archived' ? rawStatus : 'active';
        return {
          id: d.id,
          title: typeof data.title === 'string' ? data.title : 'Untitled',
          category: typeof data.category === 'string' ? data.category : 'General',
          amount: typeof data.amount === 'number' && Number.isFinite(data.amount) ? data.amount : 0,
          status,
          createdAtMs:
            typeof data.createdAtMs === 'number' && Number.isFinite(data.createdAtMs)
              ? data.createdAtMs
              : Date.now(),
        };
      });
      onRecords(items);
    },
    (err) => {
      onError(err.message || 'Unable to load records from Firestore.');
    },
  );
}

export async function createDashboardRecord(
  userId: string,
  input: Omit<DashboardRecord, 'id' | 'createdAtMs'>,
): Promise<void> {
  const fb = ensureFirebase();
  if (!fb) throw new Error('Firebase is not configured.');
  const title = input.title.trim();
  const category = input.category.trim() || 'General';
  if (!title) throw new Error('Record title is required.');
  if (!Number.isFinite(input.amount) || input.amount < 0) {
    throw new Error('Amount must be a non-negative number.');
  }
  await addDoc(collection(fb.db, 'admin_records'), {
    userId,
    title,
    category,
    amount: input.amount,
    status: input.status,
    createdAtMs: Date.now(),
    createdAt: serverTimestamp(),
  });
}

export async function removeDashboardRecord(recordId: string): Promise<void> {
  const fb = ensureFirebase();
  if (!fb) throw new Error('Firebase is not configured.');
  await deleteDoc(doc(fb.db, 'admin_records', recordId));
}

export function subscribeWorkspaceSettings(
  userId: string,
  onSettings: (settings: WorkspaceSettings) => void,
  onError?: (message: string) => void,
): () => void {
  const fb = ensureFirebase();
  if (!fb) {
    onSettings(DEFAULT_WORKSPACE_SETTINGS);
    return () => {};
  }
  return onSnapshot(
    doc(fb.db, 'admin_settings', userId),
    (snap) => {
      if (!snap.exists()) {
        onSettings(DEFAULT_WORKSPACE_SETTINGS);
        return;
      }
      const data = snap.data() as Record<string, unknown>;
      onSettings({
        workspaceName:
          typeof data.workspaceName === 'string' && data.workspaceName.trim()
            ? data.workspaceName.trim()
            : DEFAULT_WORKSPACE_SETTINGS.workspaceName,
        currency:
          typeof data.currency === 'string' && data.currency.trim()
            ? data.currency.trim().toUpperCase()
            : DEFAULT_WORKSPACE_SETTINGS.currency,
        monthlyBudgetTarget:
          typeof data.monthlyBudgetTarget === 'number' && Number.isFinite(data.monthlyBudgetTarget)
            ? data.monthlyBudgetTarget
            : 0,
        alertsEnabled: typeof data.alertsEnabled === 'boolean' ? data.alertsEnabled : true,
      });
    },
    (err) => {
      // Mirror subscribeDashboardRecords: a permission-denied or missing
      // rules/index failure must surface instead of silently leaving the
      // defaults in place.
      onError?.(err.message || 'Unable to load workspace settings from Firestore.');
    },
  );
}

export async function saveWorkspaceSettings(userId: string, settings: WorkspaceSettings): Promise<void> {
  const fb = ensureFirebase();
  if (!fb) throw new Error('Firebase is not configured.');
  await setDoc(
    doc(fb.db, 'admin_settings', userId),
    {
      workspaceName: settings.workspaceName.trim() || DEFAULT_WORKSPACE_SETTINGS.workspaceName,
      currency: settings.currency.trim().toUpperCase() || DEFAULT_WORKSPACE_SETTINGS.currency,
      monthlyBudgetTarget: Number.isFinite(settings.monthlyBudgetTarget) ? Math.max(0, settings.monthlyBudgetTarget) : 0,
      alertsEnabled: settings.alertsEnabled,
      updatedAt: serverTimestamp(),
    },
    { merge: true },
  );
}
