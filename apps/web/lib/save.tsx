'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import type { Validator } from '@c2b/schemas';
import { ApiFailure } from './api';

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
