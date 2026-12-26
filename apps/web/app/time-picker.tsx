'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { BookingTimes } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { errorMessage, useTimeZones } from '@/lib/save';

const WINDOW = 28;
const iso = (d: Date) => d.toISOString().slice(0, 10);
export const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
export const meetingTime = (at: string, timeZone: string) =>
  new Date(at).toLocaleString(undefined, { timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });

/** A page's free times, by day on the visitor's own clock. Change its key to look again. */
export function TimePicker({ pageId, daysAhead, zone, onZone, picked, onPick }: {
  pageId: string; daysAhead: number; zone: string; onZone: (z: string) => void; picked: string | null; onPick: (at: string | null) => void;
}) {
  const uid = useId();
  const zones = useTimeZones(zone);
  const [times, setTimes] = useState<string[]>([]);
  const [from, setFrom] = useState(-1); // a day early: the page's clock may be behind this one
  const [day, setDay] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const gen = useRef(0);
  const [today] = useState(Date.now); // counted from one day, so midnight passing leaves no gap between two looks

  /** Looks further ahead until something is free or the page offers no more. */
  const look = useCallback(async (start: number) => {
    const mine = ++gen.current;
    setBusy(true);
    setError(null);
    const plus = (n: number) => iso(new Date(today + n * 86_400_000));
    try {
      let next = start;
      let found: string[] = [];
      while (!found.length && next <= daysAhead + 1) {
        found = (await api<BookingTimes>(`/v1/public-bookings/pages/${pageId}/times?from=${plus(next)}&to=${plus(next + WINDOW - 1)}`)).times;
        next += WINDOW;
        if (mine !== gen.current) return;
      }
      setTimes((had) => (start < 0 ? found : [...had, ...found]));
      setFrom(next);
    } catch (err) {
      if (mine === gen.current) setError(errorMessage(err));
    } finally {
      if (mine === gen.current) setBusy(false);
    }
  }, [pageId, daysAhead, today]);
  useEffect(() => { void look(-1); return () => { gen.current++; }; }, [look]);

  const dayOf = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const days = new Map<string, string[]>();
  for (const t of times) { const d = dayOf.format(new Date(t)); days.set(d, [...(days.get(d) ?? []), t]); }
  const open = day && days.has(day) ? day : [...days.keys()][0];
  const more = from <= daysAhead + 1;

  return (
    <div className="grid grid-cols-1 gap-4">
      <Field label="Your time zone" htmlFor={`${uid}-zone`}><NativeSelect id={`${uid}-zone`} value={zone} onChange={(e) => onZone(e.target.value)}>{zones.map((z) => <option key={z} value={z}>{z.replaceAll('_', ' ')}</option>)}</NativeSelect></Field>
      {days.size > 0 && (
        <>
          <Field label="Day" htmlFor={`${uid}-day`}>
            <NativeSelect id={`${uid}-day`} value={open} onChange={(e) => { setDay(e.target.value); onPick(null); }}>
              {[...days].map(([d, list]) => <option key={d} value={d}>{new Date(`${d}T12:00:00Z`).toLocaleDateString(undefined, { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' })} ({list.length} free)</option>)}
            </NativeSelect>
          </Field>
          <div role="group" aria-label="Free times" className="grid max-h-64 grid-cols-3 gap-2 overflow-y-auto sm:grid-cols-4">
            {days.get(open!)!.map((t) => (
              <Button key={t} type="button" size="sm" variant={t === picked ? 'default' : 'outline'} aria-pressed={t === picked} onClick={() => onPick(t)}>
                {new Date(t).toLocaleTimeString(undefined, { timeZone: zone, hour: 'numeric', minute: '2-digit' })}
              </Button>
            ))}
          </div>
        </>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div role="status" className="text-sm text-muted-foreground">{busy ? 'Looking for free times…' : !error && !days.size && 'No times are free at the moment. Please check again later.'}</div>
      {!busy && (error || (more && days.size > 0)) && <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => void look(from)}>{error ? 'Try again' : 'Look further ahead'}</Button>}
    </div>
  );
}
