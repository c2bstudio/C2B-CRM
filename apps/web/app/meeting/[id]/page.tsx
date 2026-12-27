'use client';

import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { BookingReceipt, PublicBookingPage } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage, useNow } from '@/lib/save';
import { MeetingDetails, useMeetingLink } from '../../meeting-details';
import { browserZone, meetingTime, TimePicker } from '../../time-picker';

/** /meeting/:id#token, where a visitor moves or cancels what they booked. The token stays out of requests' addresses. */
export default function MeetingPage() {
  const { id } = useParams<{ id: string }>();
  return <main className="mx-auto w-full max-w-xl p-4 sm:p-6"><Meeting key={id} id={id} /></main>;
}

function Meeting({ id }: { id: string }) {
  const [meeting, setMeeting] = useState<BookingReceipt | null>(null);
  const [page, setPage] = useState<PublicBookingPage | null>(null);
  const [zone, setZone] = useState(browserZone);
  const [picked, setPicked] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const now = useNow();
  useMeetingLink(meeting, setMeeting);

  useEffect(() => {
    let live = true;
    api<BookingReceipt>('/v1/public-bookings/open', { method: 'POST', body: { id, token: window.location.hash.slice(1) } }).then(
      (m) => { if (live) setMeeting(m); }, (err) => { if (live) setFailed(err instanceof ApiFailure && err.status < 500 ? 'This link does not work. Check that you copied all of it.' : errorMessage(err)); });
    return () => { live = false; };
  }, [id]);

  async function act(work: () => Promise<string>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      setNote(await work());
    } catch (err) {
      setError(errorMessage(err));
      if (err instanceof ApiFailure && err.code === 'time_taken') { setPicked(null); setRound((n) => n + 1); }
    } finally {
      setBusy(false);
    }
  }
  if (failed) return <p role="alert" className="text-center text-muted-foreground">{failed}</p>;
  if (!meeting) return <p className="text-center text-muted-foreground">Loading…</p>;
  const { token } = meeting;
  const open = meeting.status === 'booked' && Date.parse(meeting.startsAt) > now;
  const cancel = () => {
    if (!confirm('Cancel this meeting?')) return;
    void act(async () => { setMeeting(await api<BookingReceipt>('/v1/public-bookings/cancel', { method: 'POST', body: { id, token } })); setPage(null); return 'Your meeting is cancelled.'; });
  };
  const move = () => act(async () => {
    setMeeting(await api<BookingReceipt>('/v1/public-bookings/move', { method: 'POST', body: { id, token, startsAt: picked } }));
    setPage(null);
    setPicked(null);
    return 'Your meeting has moved.';
  });

  return (
    <div className="grid gap-6">
      <h1 className="text-xl font-semibold">{meeting.status === 'cancelled' ? 'This meeting is cancelled' : open ? 'Your meeting' : 'This meeting is over'}</h1>
      <MeetingDetails meeting={meeting} zone={zone} />
      <p role="status" className={note ? 'text-sm font-medium' : 'sr-only'}>{note}</p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {open && !page && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={busy} onClick={() => void act(async () => { setPage(await api<PublicBookingPage>(`/v1/public-bookings/pages/${meeting.pageId}`)); return ''; })}>Pick another time</Button>
          <Button variant="ghost" disabled={busy} onClick={cancel}>Cancel the meeting</Button>
        </div>
      )}
      {open && page && (
        <div className="grid gap-4">
          <fieldset disabled={busy} className="min-w-0"><TimePicker key={round} pageId={page.id} daysAhead={page.daysAhead} zone={zone} onZone={setZone} picked={picked} onPick={setPicked} /></fieldset>
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy || !picked} onClick={() => void move()}>{busy ? 'Moving…' : picked ? `Move to ${meetingTime(picked, zone)}` : 'Pick a time'}</Button>
            <Button variant="outline" disabled={busy} onClick={() => { setPage(null); setPicked(null); }}>Keep my time</Button>
          </div>
        </div>
      )}
    </div>
  );
}
