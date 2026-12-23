'use client';

import { useCallback, useEffect, useState } from 'react';
import type { PushSetup } from '@c2b/schemas';
import { api, API_URL } from './api';
import { errorMessage } from './save';

/** The worker is a plain file, so it is told here where the API is. */
export const WORKER = `/sw.js?api=${encodeURIComponent(API_URL)}`;

export type PushState = 'loading' | 'unsupported' | 'unavailable' | 'blocked' | 'off' | 'on';

const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
/** Only real builds have the worker, and `ready` would wait for one for ever. */
const registration = async () => (await navigator.serviceWorker.getRegistration()) ?? null;

/** Who turned them on here: a browser keeps its subscription whoever signs in next. */
const OWNER = 'push-owner';
const isMine = (userId: string) => { try { return localStorage.getItem(OWNER) === userId; } catch { return false; } };
const setOwner = (userId: string | null) => { try { if (userId) localStorage.setItem(OWNER, userId); else localStorage.removeItem(OWNER); } catch { /* storage is blocked: it counts as nobody's */ } };

const subscription = async () => (supported() ? (await (await registration())?.pushManager.getSubscription()) ?? null : null);
const keyOf = (sub: PushSubscription) => btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey ?? new ArrayBuffer(0)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function check(userId: string): Promise<PushState> {
  if (!supported() || !(await registration())) return 'unsupported';
  const { publicKey } = await api<PushSetup>('/v1/push');
  if (!publicKey) return 'unavailable';
  if (Notification.permission === 'denied') return 'blocked';
  const sub = await subscription();
  if (!sub) return 'off';
  // Another person's, or made with an older key: nothing would come, or not what this person asked for.
  if (!isMine(userId) || keyOf(sub) !== publicKey) { await sub.unsubscribe(); return 'off'; }
  await api('/v1/push/subscriptions', { method: 'POST', body: { endpoint: sub.endpoint } });
  return 'on';
}

/** Said again whenever the app opens, for a workspace switched to since. */
export async function renewPush(userId: string): Promise<void> {
  if (await subscription()) await check(userId);
}

export async function turnOffPush(): Promise<void> {
  const sub = await subscription();
  setOwner(null);
  if (!sub) return;
  await api('/v1/push/subscriptions/remove', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {}); // the push service tells the server later
  await sub.unsubscribe();
}

/** Push on this browser or phone: whether it is on, and turning it on or off. */
export function usePush(userId: string) {
  const [state, setState] = useState<PushState>('loading');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    // Not reached: they may well still come, so it stays possible to turn them off.
    check(userId).then((s) => { if (live) setState(s); }, (err) => { if (live) { setState(isMine(userId) ? 'on' : 'off'); setError(errorMessage(err)); } });
    return () => { live = false; };
  }, [userId]);

  const turn = useCallback(async (on: boolean) => {
    setBusy(true);
    setError(null);
    try {
      if (!on) {
        await turnOffPush();
        return setState('off');
      }
      // Asked first: browsers want this straight from the click.
      if ((await Notification.requestPermission()) !== 'granted') return setState(Notification.permission === 'denied' ? 'blocked' : 'off');
      const { publicKey } = await api<PushSetup>('/v1/push');
      if (!publicKey) return setState('unavailable');
      const manager = (await registration())!.pushManager;
      await (await manager.getSubscription())?.unsubscribe(); // may be from an older key
      const sub = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
      try {
        await api('/v1/push/subscriptions', { method: 'POST', body: { endpoint: sub.endpoint } });
      } catch (err) {
        await sub.unsubscribe();
        throw err;
      }
      setOwner(userId);
      setState('on');
    } catch (err) {
      setError(err instanceof DOMException ? 'This browser could not turn them on. Try again later.' : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [userId]);
  return { state, busy, error, turn };
}
