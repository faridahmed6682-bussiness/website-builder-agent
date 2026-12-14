/** C20-L1: shared draft cleanup (App + SidebarDrawer). */
export const UNSENT_DRAFT_KEY = 'nexus_unsent_prompt_draft';
export function clearDraftsForSession(sessionId: string): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith(`${UNSENT_DRAFT_KEY}:`) && k.endsWith(`:${sessionId}`)) {
        localStorage.removeItem(k);
      }
    }
  } catch { /* blocked storage */ }
}
