import { useSyncExternalStore } from 'react';

/**
 * Changes made without a connection wait here, in the open page, and go out
 * when it is back. None was sent before, so none can count twice; none is kept
 * on the device, so a lost phone holds nothing.
 */
const waiting: (() => Promise<unknown>)[] = [];
let sending = false;
let again: ReturnType<typeof setInterval> | undefined;
const AGAIN_MS = 10_000;
/** One that hangs does not hold up the rest for ever. */
const LONGEST_MS = 30_000;
const watchers = new Set<() => void>();
function told() {
  watchers.forEach((w) => w());
  // Looks by itself too: a browser can be wrong about having no connection, and never say that it is back.
  if (waiting.length) again ??= setInterval(() => void sendWaiting(), AGAIN_MS);
  else { clearInterval(again); again = undefined; }
}

/** Whether the API can be reached. Asked first, so a change is only taken from the queue when it can go. */
let reach: () => Promise<unknown> = () => Promise.resolve();
export const setReach = (ask: () => Promise<unknown>) => { reach = ask; };

/** Sends everything that waits, each after the one before has its answer, in the order it was made. */
export async function sendWaiting(): Promise<void> {
  if (sending || !waiting.length) return;
  sending = true;
  try {
    while (waiting.length) {
      try { await reach(); } catch { return; }
      const send = waiting.shift();
      told();
      if (send) await Promise.race([send(), new Promise((r) => setTimeout(r, LONGEST_MS))]);
    }
  } finally {
    sending = false;
    told();
  }
}
if (typeof window !== 'undefined') window.addEventListener('online', () => { void sendWaiting(); });

/** Sends now, or in turn once there is a connection. Waits only where a screen says so: a public page has no such notice and shows its error at once. */
export function inTurn<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (watchers.size === 0 || (navigator.onLine && !waiting.length && !sending)) return send();
  const gone = () => signal?.reason ?? new DOMException('Aborted', 'AbortError');
  if (signal?.aborted) return Promise.reject(gone());
  return new Promise((resolve, reject) => {
    const go = () => { signal?.removeEventListener('abort', onAbort); return send().then(resolve, reject); };
    const onAbort = () => {
      const i = waiting.indexOf(go);
      if (i !== -1) { waiting.splice(i, 1); told(); }
      reject(gone());
    };
    waiting.push(go);
    signal?.addEventListener('abort', onAbort, { once: true });
    told();
  });
}

/** How many changes wait for the connection. */
export const useWaiting = (): number =>
  useSyncExternalStore((w) => { watchers.add(w); return () => watchers.delete(w); }, () => waiting.length, () => 0);
