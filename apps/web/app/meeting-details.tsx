import { CalendarPlus } from 'lucide-react';
import type { BookingReceipt } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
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
      {m.meetSoon && <p className="text-sm">Where: a Google Meet call. The link is on its way in the invitation from Google Calendar, and shows here once it is made.</p>}
      {m.status === 'booked' && <Button asChild variant="outline" size="sm"><a href={calendarFile(m)} download="meeting.ics"><CalendarPlus /> Add to your calendar</a></Button>}
    </div>
  );
}
