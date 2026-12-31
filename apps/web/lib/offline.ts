import { useSyncExternalStore } from 'react';

/**
 * Changes made without a connection wait here, in the open page, and go out
 * when it is back. None was sent before, so none can count twice; none is kept
 * on the device, so a lost phone holds nothing.
 */
let waiting: (() => void)[] = [];
let flushing = false;
const watchers = new Set<() => void>();
const told = () => watchers.forEach((w) => w());

/** Sends everything that waits, one at a time, in the order it was made. */
export async function sendWaiting(): Promise<void> {
  if (flushing || !waiting.length) return;
  flushing = true;
  try {
    while (waiting.length) {
      const go = waiting.shift()!;
      told();
      go();
      await new Promise((r) => setTimeout(r, 0));
    }
  } finally {
    flushing = false;
    told();
  }
}
if (typeof window !== 'undefined') window.addEventListener('online', () => { void sendWaiting(); });

/** Waits only where a screen says so: a public page has no such notice and shows its error at once. */
export function online(signal?: AbortSignal): Promise<void> {
  if (navigator.onLine || watchers.size === 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const go = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
    const onAbort = () => {
      const idx = waiting.indexOf(go);
      if (idx !== -1) { waiting.splice(idx, 1); told(); }
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    waiting.push(go);
    signal?.addEventListener('abort', onAbort, { once: true });
    told();
  });
}

/** How many changes wait for the connection. */
export const useWaiting = (): number =>
  useSyncExternalStore((w) => { watchers.add(w); return () => watchers.delete(w); }, () => waiting.length, () => 0);
