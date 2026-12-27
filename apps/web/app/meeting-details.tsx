'use client';

import { useEffect, type Dispatch, type SetStateAction } from 'react';
import { CalendarPlus } from 'lucide-react';
import type { BookingReceipt } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { api } from '@/lib/api';
import { meetingTime } from './time-picker';

/** Text as a calendar file wants it. */
const ics = (v: string) => v.replace(/[\\;,]/g, '\\$&').replace(/\r?\n/g, '\\n');
const stamp = (at: string) => new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, '');

function calendarFile(m: BookingReceipt): string {
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//C2B CRM//Meetings//EN', 'BEGIN:VEVENT', `UID:${m.id}`, `DTSTAMP:${stamp(new Date().toISOString())}`,
    `DTSTART:${stamp(m.startsAt)}`, `DTEND:${stamp(m.endsAt)}`, `SUMMARY:${ics(`${m.pageName}, ${m.businessName}`)}`, ...(m.location ? [`LOCATION:${ics(m.location)}`] : []), 'END:VEVENT', 'END:VCALENDAR',
  ];
  return `data:text/calendar;charset=utf-8,${encodeURIComponent(lines.join('\r\n'))}`;
}

/** While a video link is being made, looks for it now and then. */
export function useMeetingLink(meeting: BookingReceipt | null, setMeeting: Dispatch<SetStateAction<BookingReceipt | null>>): void {
  useEffect(() => {
    if (!meeting?.meetSoon) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const look = () => {
      timer = setTimeout(() => {
        api<BookingReceipt>('/v1/public-bookings/open', { method: 'POST', body: { id: meeting.id, token: meeting.token } }).then((fresh) => {
          // Moved or cancelled on this page since: that answer is the newer one.
          if (live) setMeeting((now) => (now === meeting ? { ...fresh, token: meeting.token } : now));
        }, () => { if (live) look(); }); // the page works without
      }, 15_000);
    };
    look();
    return () => { live = false; clearTimeout(timer); };
  }, [meeting, setMeeting]);
}

/** What a visitor needs to know about their meeting. */
export function MeetingDetails({ meeting: m, zone }: { meeting: BookingReceipt; zone: string }) {
  const link = m.location && /^https:\/\/\S+$/.test(m.location) ? m.location : null;
  return (
    <div className="grid justify-items-start gap-3 rounded-md border p-4">
      <div>
        <p className="font-medium break-words">{m.pageName}</p>
        <p className="text-sm text-muted-foreground">{m.businessName}{m.host && ` · with ${m.host}`}</p>
      </div>
      <p>{meetingTime(m.startsAt, zone)}</p>
      {m.location && <p className="max-w-full text-sm break-words">Where: {link ? <a href={link} target="_blank" rel="noreferrer" className="underline">{link}</a> : m.location}</p>}
      {m.meetSoon && <p className="text-sm">Where: online. The Google Meet link comes in an invitation from Google Calendar, and shows here once it is made. If none comes, ask {m.host ?? m.businessName} where to meet.</p>}
      {!m.location && !m.meetSoon && m.status === 'booked' && <p className="text-sm">Where: not filled in. Ask {m.host ?? m.businessName} where to meet.</p>}
      {m.status === 'booked' && <Button asChild variant="outline" size="sm"><a href={calendarFile(m)} download="meeting.ics"><CalendarPlus /> Add to your calendar</a></Button>}
    </div>
  );
}
