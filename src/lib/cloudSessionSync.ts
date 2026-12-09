import { getFreshGoogleIdToken } from './useGoogleAuth';
import type { ChatSession, PersistedProjectFiles } from './db';

export interface CloudSessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  mode?: string;
  previewUrl?: string;
  hasHtml: boolean;
  hasProjectFiles: boolean;
  isReactProject: boolean;
}

const syncTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Sync a session (including projectFiles and code snapshots) to Firebase Firestore.
 * Automatically checks for signed-in Firebase Google Auth token.
 * Gracefully debounced to avoid flooding on rapid turns.
 */
export async function syncSessionToCloud(session: ChatSession, immediate = false): Promise<void> {
  if (!session?.id) return;
  const sessionId = session.id;

  const existingTimer = syncTimers.get(sessionId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    syncTimers.delete(sessionId);
  }

  const performSync = async () => {
    try {
      const idToken = await getFreshGoogleIdToken();
      if (!idToken) return; // User is not signed in; purely local persistence in IndexedDB

      await fetch(`/api/cloud/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify(session),
      });
    } catch (err) {
      console.warn('[cloudSessionSync] Background sync note:', err);
    }
  };

  if (immediate) {
    void performSync();
  } else {
    const timer = setTimeout(() => {
      syncTimers.delete(sessionId);
      void performSync();
    }, 1200);
    syncTimers.set(sessionId, timer);
  }
}

/**
 * Fetch all cloud sessions metadata for the signed-in user.
 */
export async function fetchCloudSessions(): Promise<CloudSessionSummary[]> {
  try {
    const idToken = await getFreshGoogleIdToken();
    if (!idToken) return [];

    const res = await fetch('/api/cloud/sessions', {
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    if (!res.ok) return [];

    const data: unknown = await res.json().catch(() => null);
    if (data && typeof data === 'object' && Array.isArray((data as { sessions?: unknown[] }).sessions)) {
      return (data as { sessions: CloudSessionSummary[] }).sessions;
    }
    return [];
  } catch {
    return [];
  }
}

/**
 * Fetch a single full cloud session (including full projectFiles & messages) from Firestore.
 */
export async function fetchCloudSession(sessionId: string): Promise<ChatSession | null> {
  try {
    const idToken = await getFreshGoogleIdToken();
    if (!idToken) return null;

    const res = await fetch(`/api/cloud/sessions/${encodeURIComponent(sessionId)}`, {
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    if (!res.ok) return null;

    const data: unknown = await res.json().catch(() => null);
    if (data && typeof data === 'object' && (data as { session?: ChatSession }).session) {
      return (data as { session: ChatSession }).session;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Delete a cloud session from Firestore.
 */
export async function deleteCloudSession(sessionId: string): Promise<boolean> {
  try {
    const idToken = await getFreshGoogleIdToken();
    if (!idToken) return false;

    const res = await fetch(`/api/cloud/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Restore project files to the server's projects/<sessionId>/ disk directory.
 * Useful on ephemeral Render container restart or when opening a cloud session.
 */
export async function restoreSessionFilesToDisk(
  sessionId: string,
  options: {
    files?: Record<string, string>;
    generatedHtml?: string;
  },
): Promise<{ success: boolean; restoredCount?: number }> {
  try {
    const idToken = await getFreshGoogleIdToken();
    const res = await fetch(`/api/projects/${encodeURIComponent(sessionId)}/restore-files`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
      },
      body: JSON.stringify(options),
    });
    if (!res.ok) return { success: false };
    const data: unknown = await res.json().catch(() => ({}));
    // A 200 with a JSON `null` body is a successful restore with no
    // count — reading `.restoredCount` off null would throw and
    // misreport it as failure, so guard the shape first.
    const restoredCount =
      data !== null && typeof data === 'object'
        ? (data as { restoredCount?: number }).restoredCount
        : undefined;
    return { success: true, restoredCount };
  } catch {
    return { success: false };
  }
}
