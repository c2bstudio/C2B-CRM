'use client';

import { useEffect, useRef } from 'react';
import { follow } from './api';

/** Sent on the window when something was read or came in, so the bell and the menu count again. */
export const NOTICES_CHANGED = 'c2b-notices';

/**
 * Calls onChange whenever the server says something changed, and once on every
 * (re)connect, so nothing missed while away stays missed. Only while the tab is
 * on screen: a browser allows few open connections, and people keep many tabs.
 */
export function useLive(path: string | null, onChange: () => void, headers?: () => Record<string, string>): void {
  const latest = useRef({ onChange, headers });
  useEffect(() => { latest.current = { onChange, headers }; });
  useEffect(() => {
    if (!path) return;
    let stop: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wait = 1000;
    async function connect() {
      const mine = new AbortController();
      stop = mine;
      const opened = Date.now();
      await follow(path!, () => latest.current.onChange(), mine.signal, latest.current.headers?.()).catch(() => {});
      if (mine.signal.aborted) return;
      // A little longer after each quick failure, and never all pages at the same moment.
      wait = Date.now() - opened > 30_000 ? 1000 : Math.min(wait * 2, 30_000);
      timer = setTimeout(() => void connect(), wait * (0.5 + Math.random()));
    }
    const off = () => { stop?.abort(); clearTimeout(timer); };
    const onVisible = () => { off(); if (document.visibilityState === 'visible') { wait = 1000; void connect(); } };
    onVisible();
    document.addEventListener('visibilitychange', onVisible);
    return () => { document.removeEventListener('visibilitychange', onVisible); off(); };
  }, [path]);
}
