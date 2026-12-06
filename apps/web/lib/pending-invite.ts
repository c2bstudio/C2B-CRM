/**
 * The invitation token, kept in this tab's sessionStorage while the invitee
 * signs in. It never goes into a URL query (which servers log) and is gone
 * when the tab closes. If storage is blocked, a copy in memory still carries
 * it through in-app navigation (the sign-in link is a client-side link).
 */
const KEY = 'c2b.invite';
let inMemory: string | null = null;

export const pendingInvite = {
  /** False if only the in-memory copy could be kept (a full reload would lose it). */
  save(token: string): boolean {
    inMemory = token;
    try {
      sessionStorage.setItem(KEY, token);
      return true;
    } catch {
      return false;
    }
  },
  peek(): string | null {
    try {
      return sessionStorage.getItem(KEY) ?? inMemory;
    } catch {
      return inMemory;
    }
  },
  clear(): void {
    inMemory = null;
    try { sessionStorage.removeItem(KEY); } catch { /* nothing stored */ }
  },
};
