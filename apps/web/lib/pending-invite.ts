/**
 * The invitation token, kept in this tab's sessionStorage while the invitee
 * signs in. It never goes into a URL query (which servers log) and is gone
 * when the tab closes.
 */
const KEY = 'c2b.invite';

export const pendingInvite = {
  save(token: string): void {
    try { sessionStorage.setItem(KEY, token); } catch { /* storage disabled: the link still works in this page */ }
  },
  peek(): string | null {
    try { return sessionStorage.getItem(KEY); } catch { return null; }
  },
  clear(): void {
    try { sessionStorage.removeItem(KEY); } catch { /* nothing to clear */ }
  },
};
