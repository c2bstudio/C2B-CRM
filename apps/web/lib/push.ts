'use client';

import { useCallback, useEffect, useState } from 'react';
import type { PushSetup } from '@c2b/schemas';
import { api, API_BASE } from './api';
import { errorMessage } from './save';

/** The worker is a plain file, so it is told here where the API is. */
export const WORKER = `/sw.js?api=${encodeURIComponent(API_BASE)}`;

export type PushState = 'loading' | 'unsupported' | 'unavailable' | 'blocked' | 'off' | 'on';

const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
/** What a promise gives, or null when it takes longer than this. */
const within = <T,>(ms: number, p: Promise<T>) => Promise.race([p, new Promise<null>((done) => { setTimeout(() => done(null), ms); })]);
/** Only real builds have the worker. On a first visit it is still starting, and if it cannot, `ready` waits for ever. */
const registration = async () => (process.env.NODE_ENV === 'production' ? within(5000, navigator.serviceWorker.ready) : null);

/** Who turned them on here: a browser keeps its subscription whoever signs in next. */
const OWNER = 'push-owner';
const isMine = (userId: string) => { try { return localStorage.getItem(OWNER) === userId; } catch { return false; } };
const hasOwner = () => { try { return localStorage.getItem(OWNER) !== null; } catch { return false; } };
const setOwner = (userId: string | null) => { try { if (userId) localStorage.setItem(OWNER, userId); else localStorage.removeItem(OWNER); } catch { /* storage is blocked: it counts as nobody's */ } };

/** New with every turning on or off, in any tab: what was still under way from before stops there. */
const TURN = 'push-turn';
const turnNow = () => { try { return localStorage.getItem(TURN) ?? ''; } catch { return ''; } };
const newTurn = () => { const turn = crypto.randomUUID(); try { localStorage.setItem(TURN, turn); } catch { /* storage is blocked: turning on is refused */ } return turn; };

const subscription = async () => (supported() ? (await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription()) ?? null : null);
const keyOf = (sub: PushSubscription) => btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey ?? new ArrayBuffer(0)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function check(userId: string, turn = turnNow()): Promise<PushState> {
  if (!supported() || process.env.NODE_ENV !== 'production') return 'unsupported';
  const { publicKey } = await api<PushSetup>('/v1/push');
  // The server's key is gone, but this device is still on: it can be turned off.
  if (!publicKey) return (await subscription()) && isMine(userId) ? 'on' : 'unavailable';
  if (Notification.permission === 'denied') return 'blocked';
  const sub = await subscription();
  if (!sub) return 'off';
  // Turned on or off meanwhile, perhaps by someone else in another tab: theirs to deal with.
  if (turnNow() !== turn) return isMine(userId) && keyOf(sub) === publicKey ? 'on' : 'off';
  // Another person's, or made with an older key: nothing would come, or not what this person asked for.
  if (!isMine(userId) || keyOf(sub) !== publicKey) { await sub.unsubscribe(); return 'off'; }
  await api('/v1/push/subscriptions', { method: 'POST', body: { endpoint: sub.endpoint } });
  return 'on';
}

/** Said again whenever the app opens, for a workspace switched to since. */
export async function renewPush(userId: string): Promise<void> {
  const turn = turnNow(); // before looking: someone else may sign in and turn it on meanwhile
  if (await subscription()) await check(userId, turn);
}

/** The server sends nothing more to this person here. */
const forget = (sub: PushSubscription, userId?: string) => api('/v1/push/subscriptions/remove', { method: 'POST', body: { endpoint: sub.endpoint, ...(userId && { userId }) } }).catch(() => {});

/** `leaving`: who signs out here; nothing of theirs stays on, also when another tab just turned it on. Answers whether it stayed on after all. */
export async function turnOffPush(leaving?: string): Promise<boolean> {
  const mine = newTurn();
  setOwner(null);
  try {
    const sub = await subscription();
    // Turned on again in another tab meanwhile: that one stays.
    if (mine !== turnNow() && hasOwner() && !(leaving && isMine(leaving))) {
      // Whoever leaves gets nothing more here, also when that other tab closes before it made its own.
      if (leaving && sub) await within(3000, forget(sub, leaving));
      return true;
    }
    if (leaving) { newTurn(); setOwner(null); } // a turning on still under way in another tab stops there
    if (!sub) return false;
    await sub.unsubscribe();
    // Signing out waits for this, so not for long; if it fails, the push service tells the server later.
    await within(3000, forget(sub, leaving));
    return false;
  } finally {
    // Those still on the screen are for someone who is leaving.
    if (supported()) for (const n of (await (await navigator.serviceWorker.getRegistration())?.getNotifications()) ?? []) n.close();
  }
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

  // Allowed in the browser's settings meanwhile: seen when they come back.
  useEffect(() => {
    if (state !== 'blocked') return;
    const again = () => { if (Notification.permission !== 'denied') setState('off'); };
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [state]);

  const turn = useCallback(async (on: boolean) => {
    setBusy(true);
    setError(null);
    const mine = on ? newTurn() : '';
    try {
      if (!on) {
        // Another tab turned it on meanwhile: only look at that one, which '' as the turn sees to.
        return setState((await turnOffPush()) ? await check(userId, '') : 'off');
      }
      // Asked first: browsers want this straight from the click.
      if ((await Notification.requestPermission()) !== 'granted') return setState(Notification.permission === 'denied' ? 'blocked' : 'off');
      const { publicKey } = await api<PushSetup>('/v1/push');
      if (!publicKey) return setState('unavailable');
      const manager = (await registration())?.pushManager;
      if (!manager) {
        setError('This browser is still getting ready. Try again in a moment.');
        return;
      }
      if (!turnNow()) return setError('This browser does not let us remember that these are yours. Allow site data and try again.');
      if (mine !== turnNow()) return;
      setOwner(userId); // first, or a check already under way takes the new one for somebody else's
      await (await manager.getSubscription())?.unsubscribe(); // may be from an older key
      const sub = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
      try {
        if (mine === turnNow()) await api('/v1/push/subscriptions', { method: 'POST', body: { endpoint: sub.endpoint } });
        if (mine !== turnNow()) throw new Error('Turned off meanwhile');
      } catch (err) {
        // Not when it was turned on again meanwhile: the browser may have given that one the same subscription.
        if (mine === turnNow() || !hasOwner()) await sub.unsubscribe();
        throw err;
      }
      setState('on');
    } catch (err) {
      if (on && mine === turnNow()) setOwner(null);
      setError(err instanceof DOMException ? 'This browser could not turn them on. Try again later.' : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [userId]);
  return { state, busy, error, turn };
}
