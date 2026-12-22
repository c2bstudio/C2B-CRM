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

export async function turnOffPush(): Promise<void> {
  if (!supported()) return;
  const sub = await (await registration())?.pushManager.getSubscription();
  if (!sub) return;
  await api('/v1/push/subscriptions/remove', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {}); // the push service tells the server later
  await sub.unsubscribe();
}

/** Push on this browser or phone: whether it is on, and turning it on or off. */
export function usePush() {
  const [state, setState] = useState<PushState>('loading');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (async (): Promise<PushState> => {
      const reg = supported() ? await registration() : null;
      if (!reg) return 'unsupported';
      if (!(await api<PushSetup>('/v1/push')).publicKey) return 'unavailable';
      if (Notification.permission === 'denied') return 'blocked';
      const sub = await reg.pushManager.getSubscription();
      if (!sub) return 'off';
      // Said again on each visit, for a workspace switched to since.
      await api('/v1/push/subscriptions', { method: 'POST', body: { endpoint: sub.endpoint } });
      return 'on';
    })().then((s) => { if (live) setState(s); }, (err) => { if (live) { setState('off'); setError(errorMessage(err)); } });
    return () => { live = false; };
  }, []);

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
      setState('on');
    } catch (err) {
      setError(err instanceof DOMException ? 'This browser could not turn them on. Try again later.' : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, []);
  return { state, busy, error, turn };
}
