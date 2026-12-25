'use client';

import { useEffect, useState } from 'react';
import { WORKER } from './push';

type InstallEvent = Event & { prompt: () => Promise<unknown> };
/** Browsers announce this once, often before the menu that uses it is on the page. */
let waiting: InstallEvent | null = null;
const CHANGED = 'c2b-install';

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // our own menu item instead of the browser's banner
    waiting = e as InstallEvent;
    window.dispatchEvent(new Event(CHANGED));
  });
  window.addEventListener('appinstalled', () => { waiting = null; window.dispatchEvent(new Event(CHANGED)); });
}

/** Registers the offline page, and gives a function that installs the app where the browser offers that. */
export function useInstall(): (() => void) | null {
  const [can, setCan] = useState(false);
  useEffect(() => {
    // Next's development server changes files under the worker, so only real builds use it.
    if (process.env.NODE_ENV === 'production') navigator.serviceWorker?.register(WORKER).catch(() => {}); // the app works without it
    const update = () => setCan(waiting !== null);
    update();
    window.addEventListener(CHANGED, update);
    return () => window.removeEventListener(CHANGED, update);
  }, []);
  if (!can) return null;
  return () => {
    const event = waiting;
    waiting = null; // a prompt can be shown once
    setCan(false);
    void event?.prompt().catch(() => {});
  };
}
