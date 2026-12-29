'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import type { Validator } from '@c2b/schemas';
import { api, ApiFailure } from './api';

export const errorMessage = (err: unknown) => (err instanceof ApiFailure ? err.message : 'Could not reach the server');

/** Save logic for one settings card: validate with the API's schema, send, report. */
export function useSave<T>(schema: Validator<T>) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function run(raw: unknown, send: (data: T) => Promise<void>) {
    setError(null);
    setDone(false);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the form');
    setBusy(true);
    try {
      await send(parsed.data);
      setDone(true);
      timer.current = setTimeout(() => setDone(false), 3000);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return { error, busy, done, run };
}

/** The time, moving while the screen stays open; catches up at once when the tab comes back into view. */
export function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const id = setInterval(tick, 60_000);
    const onShow = () => { if (document.visibilityState === 'visible') tick(); };
    document.addEventListener('visibilitychange', onShow);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onShow); };
  }, []);
  return now;
}

/** Asks before the page is left while something on it is not saved. */
export function useUnloadWarning(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
}

/** Whatever asks before a reload is asked here too. True when nothing is unsaved, or the person leaves it. */
const mayLeave = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true })) || confirm('Leave without saving your changes?');

/**
 * Links within the app load no new page, so the browser does not ask about unsaved work: this does, for every link.
 * shortcut: the browser's Back button is not caught, until Next.js offers a way to hold it.
 */
export function useLeaveQuestion() {
  useEffect(() => {
    const ask = (e: MouseEvent) => {
      const link = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!link || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || link.target === '_blank' || link.hasAttribute('download')) return;
      const to = new URL(link.href, location.href);
      if (to.origin !== location.origin || to.pathname === location.pathname) return; // the browser asks, or the page stays
      if (!mayLeave()) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener('click', ask, { capture: true }); // before the link's own handler
    return () => window.removeEventListener('click', ask, { capture: true });
  }, []);
}

/**
 * Moves the session to another workspace and starts over there. Asks about unsaved work first, as this page is of no
 * use afterwards, and takes no more of it while it waits. Does nothing when the person stays.
 */
export async function moveSession(workspaceId: string, to = '/') {
  if (!mayLeave()) return;
  document.body.inert = true;
  try {
    await api('/v1/auth/switch-workspace', { method: 'POST', body: { workspaceId } });
  } catch (err) {
    document.body.inert = false;
    throw err;
  }
  window.addEventListener('beforeunload', (e) => e.stopImmediatePropagation(), { capture: true, once: true });
  window.location.assign(to); // every page loads again for the other workspace
}

/** A field that follows the saved value until someone types in it. */
export function useDraft(saved: string) {
  const [base, setBase] = useState(saved);
  const [value, setValue] = useState(saved);
  if (base !== saved) {
    setBase(saved);
    if (value === base) setValue(saved);
  }
  return [value, setValue] as const;
}

/** Asks before a half-filled dialog, or the page under it, is closed. */
export function useDirtyGuard(onClose: () => void) {
  const dirty = useRef(false);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty.current) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);
  return {
    touch: () => { dirty.current = true; },
    clean: () => { dirty.current = false; },
    close: () => { if (!dirty.current || confirm('Close without saving your changes?')) onClose(); },
  };
}

export function SavedNote({ show, text = 'Saved' }: { show: boolean; text?: string }) {
  return (
    <span role="status" className="flex items-center gap-1 text-sm text-muted-foreground">
      {show && <><CheckCircle2 className="size-4 text-success" aria-hidden /> {text}</>}
    </span>
  );
}

/**
 * Time zones for a select. Browsers name some zones differently (Asia/Calcutta
 * vs Asia/Kolkata), so the saved one is kept in the list, otherwise the next
 * save would change it; Chromium leaves UTC out, so it is always offered.
 */
export function useTimeZones(saved: string | null): string[] {
  return useMemo(() => {
    const all = Intl.supportedValuesOf('timeZone');
    const options = all.includes('UTC') ? all : [...all, 'UTC'];
    return saved && !options.includes(saved) ? [saved, ...options] : options;
  }, [saved]);
}
