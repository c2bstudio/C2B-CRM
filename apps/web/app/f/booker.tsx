'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { makeBookingInput, type BookingReceipt, type MakeBookingInput, type PublicBookingPage } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';
import { MeetingDetails, useMeetingLink } from '../meeting-details';
import { browserZone, meetingTime, TimePicker } from '../time-picker';
import { attribution } from './visitor';

/** `onPage`: shown inside a landing page, under its own heading. */
export function Booker({ id, onPage }: { id: string; onPage?: boolean }) {
  const Heading = onPage ? 'h2' : 'h1';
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
  /** One id for all tries from this form, so whatever happens they make one meeting at most. */
  const bookingId = useRef('');
  /** What was sent and never answered: one of these may have been booked. */
  const unsure = useRef<MakeBookingInput[]>([]);
  const [earlier, setEarlier] = useState(false);
  /** A page can hold this form twice. */
  const uid = useId();
  const done = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    api<PublicBookingPage>(`/v1/public-bookings/pages/${encodeURIComponent(id)}`).then((p) => { if (live) setPage(p); }, (err) => { if (live) setFailed(errorMessage(err)); });
    return () => { live = false; };
  }, [id]);
  useMeetingLink(booked, setBooked);
  const isBooked = booked !== null;
  useEffect(() => { if (isBooked) done.current?.focus(); }, [isBooked]);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !page || !picked) return;
    const data = new FormData(e.currentTarget);
    const text = (name: string) => String(data.get(name) ?? '');
    bookingId.current ||= uuidv7();
    const homepage = text('homepage');
    const parsed = makeBookingInput.safeParse({
      id: bookingId.current, started: page.started, startsAt: picked, name: text('name'), email: text('email'), phone: text('phone'),
      answers: page.questions.map((_, i) => text(`q${i}`)), timeZone: zone, attribution: attribution(), ...(homepage && { homepage }),
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      const field = issue.path[0] === 'answers' ? `q${String(issue.path[1])}` : String(issue.path[0]);
      setError({ field, text: issue.message });
      document.getElementById(`${uid}-${field}`)?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    const book = (body: MakeBookingInput) => api<BookingReceipt>(`/v1/public-bookings/pages/${page.id}`, { method: 'POST', body });
    try {
      setBooked(await book(parsed.data));
    } catch (err) {
      if (!(err instanceof ApiFailure) || err.status >= 500) unsure.current.push(parsed.data);
      // The id is in use, so an earlier try did get through. Sent again word for word it answers with its meeting, and never makes one.
      if (err instanceof ApiFailure && err.code === 'id_taken') {
        for (const body of unsure.current) {
          const found = await book(body).catch(() => null);
          if (found) { setEarlier(true); return setBooked(found); }
        }
      }
      const field = err instanceof ApiFailure && typeof err.details.field === 'string' ? err.details.field : null;
      setError({ field, text: errorMessage(err) });
      if (field) document.getElementById(`${uid}-${field}`)?.focus();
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
        <Heading className="text-xl font-semibold">Your meeting is booked</Heading>
        <MeetingDetails meeting={booked} zone={zone} />
        {earlier && <p className="text-sm">Your first try had gone through, so this is the meeting you asked for then. What you changed after it is not included.</p>}
        <p className="text-sm text-muted-foreground">Keep this link to move or cancel it: <a className="font-medium text-foreground underline" href={`/meeting/${booked.id}#${booked.token}`} target="_blank" rel="noreferrer">Change your meeting</a></p>
      </div>
    );
  }
  const errorFor = (field: string) => (error?.field === field ? error.text : null);
  const known = error?.field && ['name', 'email', 'phone', ...page.questions.map((_, i) => `q${i}`)].includes(error.field);
  return (
    <div className="grid gap-6">
      <header>
        {!onPage && <p className="text-sm text-muted-foreground">{page.businessName}</p>}
        <Heading className="text-xl font-semibold break-words">{page.name}</Heading>
        <p className="text-sm text-muted-foreground">{page.durationMin} minutes{page.host && ` with ${page.host}`}</p>
        {page.description && <p className="mt-2 whitespace-pre-line break-words">{page.description}</p>}
      </header>
      <fieldset disabled={busy} className="min-w-0"><TimePicker key={round} pageId={page.id} daysAhead={page.daysAhead} zone={zone} onZone={setZone} picked={picked} onPick={(t) => { setPicked(t); setError(null); if (t) setBegun(true); }} /></fieldset>
      {error && !known && <p role="alert" className="text-sm text-destructive">{error.text}</p>}
      {begun && (
        <form hidden={!picked} onSubmit={(e) => void onSubmit(e)} noValidate className="grid gap-4 border-t pt-4">
          <p className="font-medium">{picked && meetingTime(picked, zone)}</p>
          <Field label="Your name *" htmlFor={`${uid}-name`} error={errorFor('name')}><Input id={`${uid}-name`} name="name" autoComplete="name" maxLength={200} aria-required /></Field>
          <Field label="Email *" htmlFor={`${uid}-email`} error={errorFor('email')}><Input id={`${uid}-email`} name="email" type="email" autoComplete="email" maxLength={254} aria-required /></Field>
          <Field label="Phone" htmlFor={`${uid}-phone`} error={errorFor('phone')}><Input id={`${uid}-phone`} name="phone" type="tel" autoComplete="tel" maxLength={40} /></Field>
          {page.questions.map((q, i) => (
            <Field key={i} label={q.required ? `${q.label} *` : q.label} htmlFor={`${uid}-q${i}`} error={errorFor(`q${i}`)}><Textarea id={`${uid}-q${i}`} name={`q${i}`} rows={2} maxLength={1000} aria-required={q.required} /></Field>
          ))}
          {/* Hidden from people and screen readers; bots fill it in. */}
          <div aria-hidden className="absolute -left-[9999px]"><label>Homepage<input name="homepage" tabIndex={-1} autoComplete="off" maxLength={500} /></label></div>
          <Button type="submit" disabled={busy} className="w-full sm:w-fit">{busy ? 'Booking…' : 'Book this time'}</Button>
        </form>
      )}
    </div>
  );
}
