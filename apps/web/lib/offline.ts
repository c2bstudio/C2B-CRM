import { useSyncExternalStore } from 'react';

/**
 * Changes made without a connection wait here, in the open page, and go out
 * when it is back. None was sent before, so none can count twice; none is kept
 * on the device, so a lost phone holds nothing.
 */
let waiting: (() => void)[] = [];
const watchers = new Set<() => void>();
const told = () => watchers.forEach((w) => w());

/** Sends everything that waits, in the order it was made. */
export function sendWaiting(): void {
  const all = waiting;
  waiting = [];
  told();
  all.forEach((go) => go());
}
if (typeof window !== 'undefined') window.addEventListener('online', sendWaiting);

/** Waits only where a screen says so: a public page has no such notice and shows its error at once. */
export function online(): Promise<void> {
  if (navigator.onLine || watchers.size === 0) return Promise.resolve();
  return new Promise((go) => { waiting.push(go); told(); });
}

/** How many changes wait for the connection. */
export const useWaiting = (): number =>
  useSyncExternalStore((w) => { watchers.add(w); return () => watchers.delete(w); }, () => waiting.length, () => 0);
