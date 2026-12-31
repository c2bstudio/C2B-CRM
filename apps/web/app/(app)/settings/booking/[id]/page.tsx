'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { ArrowLeft, Plus, Trash2 } from 'lucide-react';
import { updateBookingPageInput, type BookingPage, type BookingQuestion, type Member } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api } from '@/lib/api';
import { errorMessage, SavedNote, useDirtyGuard, useTimeZones } from '@/lib/save';
import { useSession } from '@/lib/session';
import { PutOnSite } from '../../put-on-site';
import { LoadingLines } from '../../../loading-parts';

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const NOTICE: [number, string][] = [[0, 'None'], [60, '1 hour'], [240, '4 hours'], [1440, '1 day'], [2880, '2 days'], [10080, '1 week']];
const clock = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const minutes = (v: string) => { const [h, m] = v.split(':'); return Number(h) * 60 + Number(m); };

export default function BookingPageSettings() {
  const { me } = useSession();
  const { id } = useParams<{ id: string }>();
  return <View key={`${me.workspace.id}/${id}`} id={id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function View({ id, canManage }: { id: string; canManage: boolean }) {
  const [page, setPage] = useState<BookingPage | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    Promise.all([api<BookingPage>(`/v1/booking-pages/${encodeURIComponent(id)}`), api<Member[]>('/v1/members')]).then(
      ([p, m]) => { if (live) { setPage(p); setMembers(m); } }, (err) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, [id]);
  return (
    <div className="grid grid-cols-1 gap-6">
      <Link href="/settings/booking" className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Booking pages</Link>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {!page && !error && <LoadingLines />}
      {page && <Editor page={page} members={members} canManage={canManage} onSaved={setPage} />}
    </div>
  );
}

/** As typed: numbers and times are text until saved. */
const toDraft = (p: BookingPage) => ({
  name: p.name, description: p.description ?? '', ownerId: p.ownerId ?? '', durationMin: String(p.durationMin), bufferMin: String(p.bufferMin), noticeMin: p.noticeMin,
  daysAhead: String(p.daysAhead), maxPerDay: p.maxPerDay === null ? '' : String(p.maxPerDay), timeZone: p.timeZone, location: p.location ?? '',
  hours: p.hours.map((d) => d.map(([from, to]) => [clock(from), clock(to)] as [string, string])), questions: p.questions,
});
type Draft = ReturnType<typeof toDraft>;

function Editor({ page, members, canManage, onSaved }: { page: BookingPage; members: Member[]; canManage: boolean; onSaved: (p: BookingPage) => void }) {
  const [d, setD] = useState(() => toDraft(page));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const zones = useTimeZones(d.timeZone);
  const { touch, clean } = useDirtyGuard(() => {});
  const locked = busy || !canManage;
  const set = (part: Partial<Draft>) => { setD((had) => ({ ...had, ...part })); setDirty(true); setSaved(false); touch(); };
  const setDay = (n: number, spells: [string, string][]) => set({ hours: d.hours.map((x, i) => (i === n ? spells : x)) });
  const setQuestion = (n: number, part: Partial<BookingQuestion>) => set({ questions: d.questions.map((q, i) => (i === n ? { ...q, ...part } : q)) });
  const notices = NOTICE.some(([m]) => m === d.noticeMin) ? NOTICE : [...NOTICE, [d.noticeMin, `${d.noticeMin} minutes`] as [number, string]];

  async function send(body: object, settled: () => void) {
    if (busy) return;
    const parsed = updateBookingPageInput.safeParse({ expectedRevision: page.revision, ...body });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the page');
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      onSaved(await api<BookingPage>(`/v1/booking-pages/${page.id}`, { method: 'PATCH', body: parsed.data }));
      settled();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  function save(e: FormEvent) {
    e.preventDefault();
    if (d.hours.flat(2).some((t) => !t)) return setError('Fill in both times of every spell');
    const { ownerId, ...rest } = d;
    void send({
      ...rest, ...(ownerId && { ownerId }), durationMin: Number(d.durationMin || NaN), bufferMin: Number(d.bufferMin || 0), daysAhead: Number(d.daysAhead || NaN), maxPerDay: d.maxPerDay ? Number(d.maxPerDay) : null,
      // Midnight as an end is the end of the day.
      hours: d.hours.map((day) => day.map(([from, to]) => [minutes(from), minutes(to) || 1440]).sort((a, b) => a[0]! - b[0]!)),
    }, () => { setDirty(false); clean(); setSaved(true); });
  }
  const archive = () => {
    if (!page.archived && !confirm('Archive this page? Nobody can book on it; meetings already booked stay.')) return;
    void send({ archived: !page.archived }, () => {});
  };

  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2"><h1 className="min-w-0 text-2xl font-semibold break-words">{page.name}</h1>{page.archived && <Badge variant="outline">Archived</Badge>}</div>
        {canManage && <Button variant="outline" disabled={busy} onClick={archive}>{page.archived ? 'Open again' : 'Archive'}</Button>}
      </header>
      {!page.ownerId && <p role="alert" className="text-sm text-destructive">Nobody is chosen for these meetings, so visitors see no free times.</p>}
      {!page.archived && <PutOnSite what="booking page" name={page.name} link={`/f/meet/${page.id}`} code={`data-booking="${page.id}"`} />}
      <form onSubmit={save} noValidate className="grid grid-cols-1 gap-6">
        <Card>
          <CardHeader><CardTitle className="text-base">The meeting</CardTitle></CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" htmlFor="p-name"><Input id="p-name" value={d.name} maxLength={100} disabled={locked} onChange={(e) => set({ name: e.target.value })} /></Field>
            <Field label="With" htmlFor="p-owner"><NativeSelect id="p-owner" value={d.ownerId} disabled={locked} onChange={(e) => set({ ownerId: e.target.value })}>{!d.ownerId && <option value="">Choose a person</option>}{members.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}</NativeSelect></Field>
            <Field label="Minutes" htmlFor="p-duration"><Input id="p-duration" type="number" min={5} max={480} value={d.durationMin} disabled={locked} onChange={(e) => set({ durationMin: e.target.value })} /></Field>
            <Field label="Where" htmlFor="p-location" hint="A meeting link, an address, or how you will call. Shown once booked."><Input id="p-location" value={d.location} maxLength={500} disabled={locked} onChange={(e) => set({ location: e.target.value })} /></Field>
            <Field label="Description" htmlFor="p-description" className="sm:col-span-2"><Textarea id="p-description" rows={3} value={d.description} maxLength={1000} disabled={locked} onChange={(e) => set({ description: e.target.value })} /></Field>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Free times</CardTitle><CardDescription>Times already booked with the same person are never offered. Calendars outside the CRM are not checked.</CardDescription></CardHeader>
          <CardContent className="grid gap-4">
            <Field label="Time zone" htmlFor="p-zone"><NativeSelect id="p-zone" value={d.timeZone} disabled={locked} onChange={(e) => set({ timeZone: e.target.value })}>{zones.map((z) => <option key={z} value={z}>{z.replaceAll('_', ' ')}</option>)}</NativeSelect></Field>
            <ul className="grid divide-y rounded-md border">
              {DAYS.map((name, n) => {
                const spells = d.hours[n]!;
                return (
                  <li key={name} className="flex flex-wrap items-start gap-3 p-3">
                    <label className="flex w-32 items-center gap-2 pt-2 text-sm font-medium"><input type="checkbox" className="size-4 accent-primary" checked={spells.length > 0} disabled={locked} onChange={(e) => setDay(n, e.target.checked ? [['10:00', '18:00']] : [])} /> {name}</label>
                    <div className="grid gap-2">
                      {spells.map(([from, to], i) => (
                        <div key={i} className="flex items-center gap-2">
                          <Input type="time" aria-label={`${name} from`} className="w-auto" value={from} disabled={locked} onChange={(e) => setDay(n, spells.map((s, j) => (j === i ? [e.target.value, s[1]] : s)))} />
                          <span className="text-sm text-muted-foreground">to</span>
                          <Input type="time" aria-label={`${name} to`} className="w-auto" value={to} disabled={locked} onChange={(e) => setDay(n, spells.map((s, j) => (j === i ? [s[0], e.target.value] : s)))} />
                          {spells.length > 1 && canManage && <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${name} ${from} to ${to}`} disabled={locked} onClick={() => setDay(n, spells.filter((_, j) => j !== i))}><Trash2 /></Button>}
                        </div>
                      ))}
                      {canManage && spells.length > 0 && spells.length < 5 && <Button type="button" variant="ghost" size="sm" className="w-fit" disabled={locked} aria-label={`Add more hours on ${name}`} onClick={() => setDay(n, [...spells, ['', '']])}><Plus /> More hours</Button>}
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Gap around meetings, in minutes" htmlFor="p-buffer"><Input id="p-buffer" type="number" min={0} max={240} value={d.bufferMin} disabled={locked} onChange={(e) => set({ bufferMin: e.target.value })} /></Field>
              <Field label="Shortest notice" htmlFor="p-notice"><NativeSelect id="p-notice" value={d.noticeMin} disabled={locked} onChange={(e) => set({ noticeMin: Number(e.target.value) })}>{notices.map(([m, label]) => <option key={m} value={m}>{label}</option>)}</NativeSelect></Field>
              <Field label="Days ahead people can book" htmlFor="p-ahead"><Input id="p-ahead" type="number" min={1} max={180} value={d.daysAhead} disabled={locked} onChange={(e) => set({ daysAhead: e.target.value })} /></Field>
              <Field label="Most meetings a day" htmlFor="p-max" hint="Empty for no limit."><Input id="p-max" type="number" min={1} max={50} value={d.maxPerDay} disabled={locked} onChange={(e) => set({ maxPerDay: e.target.value })} /></Field>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Questions</CardTitle><CardDescription>Name, email and phone are always asked.</CardDescription></CardHeader>
          <CardContent className="grid gap-3">
            {d.questions.map((q, n) => (
              <div key={n} className="flex flex-wrap items-center gap-3">
                <Input aria-label={`Question ${n + 1}`} className="min-w-0 flex-1 basis-48" value={q.label} maxLength={200} disabled={locked} onChange={(e) => setQuestion(n, { label: e.target.value })} />
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-primary" checked={q.required} disabled={locked} onChange={(e) => setQuestion(n, { required: e.target.checked })} /> Required</label>
                {canManage && <Button type="button" variant="ghost" size="icon" aria-label={`Remove question ${n + 1}`} disabled={locked} onClick={() => set({ questions: d.questions.filter((_, i) => i !== n) })}><Trash2 /></Button>}
              </div>
            ))}
            {canManage && d.questions.length < 10 && <Button type="button" variant="outline" size="sm" className="w-fit" disabled={locked} onClick={() => set({ questions: [...d.questions, { label: '', required: false }] })}><Plus /> Add a question</Button>}
          </CardContent>
        </Card>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {canManage && <div className="flex items-center justify-end gap-3"><SavedNote show={saved} /><Button type="submit" disabled={busy || !dirty}>{busy ? 'Saving…' : 'Save page'}</Button></div>}
      </form>
    </>
  );
}
