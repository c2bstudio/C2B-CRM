'use client';

import { useParams } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { makeBookingInput, type BookingReceipt, type PublicBookingPage } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';
import { MeetingDetails } from '../../../meeting-details';
import { browserZone, meetingTime, TimePicker } from '../../../time-picker';
import { attribution, useFrame } from '../../visitor';

/** /f/meet/:id, where visitors book a time: on its own, or in a frame on a website. */
export default function MeetPage() {
  const { id } = useParams<{ id: string }>();
  const root = useFrame();
  return <main ref={root} className="mx-auto w-full max-w-xl p-4 sm:p-6"><Booker key={id} id={id} /></main>;
}

function Booker({ id }: { id: string }) {
  const [page, setPage] = useState<PublicBookingPage | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [zone, setZone] = useState(browserZone);
  const [picked, setPicked] = useState<string | null>(null);
  /** Once a time was picked the form stays, hidden or not, with what they typed. */
  const [begun, setBegun] = useState(false);
  const [round, setRound] = useState(0);
  const [error, setError] = useState<{ field: string | null; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [booked, setBooked] = useState<BookingReceipt | null>(null);
  /** One id for a time, kept across tries, so a lost answer never books twice. */
  const sent = useRef({ at: '', id: '' });
  const done = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    api<PublicBookingPage>(`/v1/public-bookings/pages/${encodeURIComponent(id)}`).then((p) => { if (live) setPage(p); }, (err) => { if (live) setFailed(errorMessage(err)); });
    return () => { live = false; };
  }, [id]);
  useEffect(() => { if (booked) done.current?.focus(); }, [booked]);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !page || !picked) return;
    const data = new FormData(e.currentTarget);
    const text = (name: string) => String(data.get(name) ?? '');
    const about = `${picked}/${text('email').trim().toLowerCase()}`;
    if (sent.current.at !== about) sent.current = { at: about, id: uuidv7() };
    const homepage = text('homepage');
    const parsed = makeBookingInput.safeParse({
      id: sent.current.id, started: page.started, startsAt: picked, name: text('name'), email: text('email'), phone: text('phone'),
      answers: page.questions.map((_, i) => text(`q${i}`)), timeZone: zone, attribution: attribution(), ...(homepage && { homepage }),
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      const field = issue.path[0] === 'answers' ? `q${String(issue.path[1])}` : String(issue.path[0]);
      setError({ field, text: issue.message });
      document.getElementById(`b-${field}`)?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setBooked(await api<BookingReceipt>(`/v1/public-bookings/pages/${page.id}`, { method: 'POST', body: parsed.data }));
    } catch (err) {
      const field = err instanceof ApiFailure && typeof err.details.field === 'string' ? err.details.field : null;
      setError({ field, text: errorMessage(err) });
      if (field) document.getElementById(`b-${field}`)?.focus();
      if (err instanceof ApiFailure && err.code === 'time_taken') { setPicked(null); setRound((n) => n + 1); }
    } finally {
      setBusy(false);
    }
  }

  if (failed) return <p role="alert" className="text-center text-muted-foreground">{failed}</p>;
  if (!page) return <p className="text-center text-muted-foreground">Loading…</p>;
  if (booked) {
    return (
      <div ref={done} tabIndex={-1} className="grid gap-4 outline-none">
        <h1 className="text-xl font-semibold">Your meeting is booked</h1>
        <MeetingDetails meeting={booked} zone={zone} />
        <p className="text-sm text-muted-foreground">Keep this link to move or cancel it: <a className="font-medium text-foreground underline" href={`/meeting/${booked.id}#${booked.token}`} target="_blank" rel="noreferrer">Change your meeting</a></p>
      </div>
    );
  }
  const errorFor = (field: string) => (error?.field === field ? error.text : null);
  const known = error?.field && ['name', 'email', 'phone', ...page.questions.map((_, i) => `q${i}`)].includes(error.field);
  return (
    <div className="grid gap-6">
      <header>
        <p className="text-sm text-muted-foreground">{page.businessName}</p>
        <h1 className="text-xl font-semibold break-words">{page.name}</h1>
        <p className="text-sm text-muted-foreground">{page.durationMin} minutes{page.host && ` with ${page.host}`}</p>
        {page.description && <p className="mt-2 whitespace-pre-line break-words">{page.description}</p>}
      </header>
      <TimePicker key={round} pageId={page.id} daysAhead={page.daysAhead} zone={zone} onZone={setZone} picked={picked} onPick={(t) => { setPicked(t); setError(null); if (t) setBegun(true); }} />
      {error && !known && <p role="alert" className="text-sm text-destructive">{error.text}</p>}
      {begun && (
        <form hidden={!picked} onSubmit={(e) => void onSubmit(e)} noValidate className="grid gap-4 border-t pt-4">
          <p className="font-medium">{picked && meetingTime(picked, zone)}</p>
          <Field label="Your name *" htmlFor="b-name" error={errorFor('name')}><Input id="b-name" name="name" autoComplete="name" maxLength={200} aria-required /></Field>
          <Field label="Email *" htmlFor="b-email" error={errorFor('email')}><Input id="b-email" name="email" type="email" autoComplete="email" maxLength={254} aria-required /></Field>
          <Field label="Phone" htmlFor="b-phone" error={errorFor('phone')}><Input id="b-phone" name="phone" type="tel" autoComplete="tel" maxLength={40} /></Field>
          {page.questions.map((q, i) => (
            <Field key={i} label={q.required ? `${q.label} *` : q.label} htmlFor={`b-q${i}`} error={errorFor(`q${i}`)}><Textarea id={`b-q${i}`} name={`q${i}`} rows={2} maxLength={1000} aria-required={q.required} /></Field>
          ))}
          {/* Hidden from people and screen readers; bots fill it in. */}
          <div aria-hidden className="absolute -left-[9999px]"><label>Homepage<input name="homepage" tabIndex={-1} autoComplete="off" maxLength={500} /></label></div>
          <Button type="submit" disabled={busy} className="w-full sm:w-fit">{busy ? 'Booking…' : 'Book this time'}</Button>
        </form>
      )}
    </div>
  );
}
