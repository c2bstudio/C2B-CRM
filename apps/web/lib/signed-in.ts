/** Says that someone signed in on this device, so our address opens the app and not the website. It lets nobody in. */
export const SIGNED_IN = 'c2b_in';
export const noteSignedIn = (yes: boolean) => {
  noteShown(null); // out, or in as maybe someone else: nobody was shown in this session yet
  document.cookie = `${SIGNED_IN}=1; Path=/; Max-Age=${yes ? 400 * 24 * 60 * 60 : 0}; SameSite=Lax${window.location.protocol === 'https:' ? '; Secure' : ''}`;
};

/** The ids of the workspace and the person this browser showed last, so the first screen can be asked for early (see early.ts). They let nobody in either. */
export const LAST_SHOWN = 'c2b_last';
export function noteShown(last: { workspaceId: string; userId: string } | null): void {
  try {
    if (last) localStorage.setItem(LAST_SHOWN, `${last.workspaceId} ${last.userId}`);
    else localStorage.removeItem(LAST_SHOWN);
  } catch { /* storage is off: the first screen is asked for a moment later */ }
}
export function lastShown(): string | null {
  try { return localStorage.getItem(LAST_SHOWN); } catch { return null; }
}
