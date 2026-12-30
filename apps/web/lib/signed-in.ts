/** Says that someone signed in on this device, so our address opens the app and not the website. It lets nobody in. */
export const SIGNED_IN = 'c2b_in';
export const noteSignedIn = (yes: boolean) => { document.cookie = `${SIGNED_IN}=1; Path=/; Max-Age=${yes ? 400 * 24 * 60 * 60 : 0}; SameSite=Lax${window.location.protocol === 'https:' ? '; Secure' : ''}`; };
