'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Booking, BookingList } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { api } from '@/lib/api';
import { errorMessage, useNow } from '@/lib/save';
import { useSession } from '@/lib/session';

const time = (at: string) => new Date(at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });

/** Meetings visitors booked, to come and past. */
export default function MeetingsPage() {
  const { me } = useSession();
  const [when, setWhen] = useState<'upcoming' | 'past'>('upcoming');
  return (
    <div className="grid grid-cols-1 gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold">Meetings</h1><p className="text-sm text-muted-foreground">Times people booked with your team.</p></div>
        <Button asChild variant="outline"><Link href="/settings/booking">Booking pages</Link></Button>
      </header>
      <div role="group" aria-label="Show" className="flex gap-2">
        {(['upcoming', 'past'] as const).map((w) => <Button key={w} size="sm" variant={when === w ? 'default' : 'outline'} aria-pressed={when === w} onClick={() => setWhen(w)}>{w === 'upcoming' ? 'Upcoming' : 'Past and cancelled'}</Button>)}
      </div>
      <Meetings key={`${me.workspace.id}/${when}`} when={when} canWrite={me.role !== 'viewer'} />
    </div>
  );
}

function Meetings({ when, canWrite }: { when: 'upcoming' | 'past'; canWrite: boolean }) {
  const [items, setItems] = useState<Booking[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const now = useNow();
  const gen = useRef(0);
  /** After a cursor, or from the start: then on until as many are there as were on the screen. */
  const load = useCallback(async (after: string | null, atLeast = 0) => {
    const mine = ++gen.current;
    try {
      const read = (from: string | null) => api<BookingList>(`/v1/bookings?when=${when}${from ? `&cursor=${encodeURIComponent(from)}` : ''}`);
      let page = await read(after);
      const found = [...page.items];
      while (page.nextCursor && found.length < atLeast && mine === gen.current) {
        page = await read(page.nextCursor);
        found.push(...page.items);
      }
      if (mine !== gen.current) return;
      setItems((had) => (after ? [...(had ?? []), ...found] : found));
      setCursor(page.nextCursor);
      setError(null);
    } catch (err) {
      if (mine === gen.current) setError(errorMessage(err));
    }
  }, [when]);
  useEffect(() => { void load(null); return () => { gen.current++; }; }, [load]);

  async function set(b: Booking, status: 'cancelled' | 'no_show') {
    if (busy || (status === 'cancelled' && !confirm(`Cancel the meeting with ${b.name}? They get an email about it if email is set up for this CRM.`))) return;
    gen.current++; // a list still on its way is older than this
    setBusy(true);
    setError(null);
    try {
      const next = await api<Booking>(`/v1/bookings/${b.id}`, { method: 'PATCH', body: { status, expectedRevision: b.revision } });
      setItems((had) => had?.flatMap((x) => (x.id !== b.id ? [x] : when === 'upcoming' ? [] : [next])) ?? null);
      if (b.overlaps) await load(null, (items?.length ?? 1) - 1); // the other one may be the only one in that time now
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="gap-0 py-0">
      {error && <div role="alert" className="flex flex-wrap items-center gap-3 p-4 text-sm text-destructive">{error} <Button variant="outline" size="sm" onClick={() => void load(null)}>Reload</Button></div>}
      {!items && !error && <p role="status" className="p-8 text-center text-sm text-muted-foreground">Loading…</p>}
      {items?.length === 0 && <p className="p-8 text-center text-sm text-muted-foreground">{when === 'upcoming' ? 'Nothing booked. Share a booking page and it shows up here.' : 'Nothing here yet.'}</p>}
      {!!items?.length && (
        <ul className="divide-y">
          {items.map((b) => {
            const began = Date.parse(b.startsAt) <= now;
            return (
              <li key={b.id} className="flex flex-wrap items-start justify-between gap-3 p-4">
                <div className="grid min-w-0 gap-1">
                  <p className="flex flex-wrap items-center gap-2 font-medium">{time(b.startsAt)}
                    {b.status !== 'booked' && <Badge variant="outline">{b.status === 'no_show' ? 'Missed' : b.cancelledBy === 'visitor' ? 'Cancelled by them' : 'Cancelled'}</Badge>}
                    {b.overlaps && <Badge>At the same time as another</Badge>}</p>
                  <p className="text-sm break-words"><Link href={`/${b.link.entity}s/${b.link.id}`} className="font-medium hover:underline">{b.name}</Link> · {b.pageName}{b.ownerName ? ` · with ${b.ownerName}` : b.status === 'booked' && !began && ' · nobody to host it, as they left the team'}</p>
                  <p className="text-sm break-words text-muted-foreground">{[b.email, b.phone].filter(Boolean).join(' · ')}</p>
                  {b.answers.map((a, i) => <p key={i} className="text-sm break-words"><span className="text-muted-foreground">{a.question}{/[:?]$/.test(a.question) ? '' : ':'}</span> {a.answer}</p>)}
                </div>
                {canWrite && b.status === 'booked' && <Button size="sm" variant="outline" disabled={busy} aria-label={began ? `${b.name} did not come` : `Cancel the meeting with ${b.name}`} onClick={() => void set(b, began ? 'no_show' : 'cancelled')}>{began ? 'Did not come' : 'Cancel'}</Button>}
              </li>
            );
          })}
        </ul>
      )}
      {cursor && <Button variant="ghost" className="m-2" disabled={busy} onClick={() => void load(cursor)}>Show more</Button>}
    </Card>
  );
}
