/** Says that someone signed in on this device, so our address opens the app and not the website. It lets nobody in. */
export const SIGNED_IN = 'c2b_in';
export const noteSignedIn = (yes: boolean) => {
  if (!yes) noteWorkspace(null);
  document.cookie = `${SIGNED_IN}=1; Path=/; Max-Age=${yes ? 400 * 24 * 60 * 60 : 0}; SameSite=Lax${window.location.protocol === 'https:' ? '; Secure' : ''}`;
};

/** The workspace this browser showed last, so its first screen can be asked for early (see early.ts). It lets nobody in either. */
export const WORKSPACE = 'c2b_ws';
export function noteWorkspace(id: string | null): void {
  try {
    if (id) localStorage.setItem(WORKSPACE, id);
    else localStorage.removeItem(WORKSPACE);
  } catch { /* storage is off: the first screen is asked for a moment later */ }
}
