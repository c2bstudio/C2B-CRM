'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Pause, Play, RotateCw, Square, Trash2 } from 'lucide-react';
import type { Campaign, CampaignActionInput, CampaignSkip, SegmentPreview, Segment } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { about, CHANNEL, PAUSED, people, SKIP, StatusBadge } from '../words';
import { Editor } from './editor';

const back = <Link href="/campaigns" className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Campaigns</Link>;

export default function CampaignScreen() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  const router = useRouter();
  const canManage = me.role === 'owner' || me.role === 'admin';
  if (id !== 'new') return <Existing key={`${me.workspace.id}:${id}`} id={id} canManage={canManage} />;
  return (
    <div className="grid grid-cols-1 gap-6">
      {back}
      <h1 className="text-2xl font-semibold">New campaign</h1>
      {canManage ? <Editor key={me.workspace.id} onSaved={(c) => router.replace(`/campaigns/${c.id}`)} /> : <p className="text-sm text-muted-foreground">Owners and admins make campaigns.</p>}
    </div>
  );
}

function Existing({ id, canManage }: { id: string; canManage: boolean }) {
  const router = useRouter();
  const [c, setC] = useState<Campaign | null>(null);
  const [error, setError] = useState<{ text: string; gone: boolean } | null>(null);
  /** Of a button; the numbers refreshing by themselves do not take it away. */
  const [refused, setRefused] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  /** The editor writes to the same campaign. */
  const [saving, setSaving] = useState(false);
  /** The latest is being fetched on request; what is typed until then would be lost. */
  const [reading, setReading] = useState(false);
  const reload = async () => { setReading(true); await load(); setReading(false); };
  const gen = useRef(0);
  /** A new editor each time: what is on screen is always what "saved" means. */
  const [version, setVersion] = useState(0);
  const show = useCallback((next: Campaign) => { gen.current++; setC(next); setVersion((v) => v + 1); setError(null); setDirty(false); }, []);
  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const next = await api<Campaign>(`/v1/campaigns/${id}`);
      if (g === gen.current) show(next);
    } catch (err) {
      if (g === gen.current) setError({ text: errorMessage(err), gone: err instanceof ApiFailure && err.status === 404 });
    }
  }, [id, show]);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);
  // The numbers move while it goes out.
  const moving = c?.status === 'scheduled' || c?.status === 'running';
  useEffect(() => {
    if (!moving || busy) return;
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 15_000);
    return () => clearInterval(t);
  }, [moving, busy, load]);

  if (!c) {
    return (
      <div className="grid gap-4">
        {back}
        {error ? <Alert variant="destructive"><AlertTitle>{error.gone ? 'This campaign was not found. It may have been deleted.' : error.text}</AlertTitle>{!error.gone && <Button size="sm" variant="outline" className="mt-2 w-fit" onClick={() => void load()}>Try again</Button>}</Alert>
          : <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
      </div>
    );
  }

  async function act(work: () => Promise<Campaign | null>) {
    if (busy) return;
    gen.current++;
    setBusy(true);
    setRefused(null);
    try {
      const next = await work();
      if (next) show(next);
    } catch (err) {
      setRefused(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const press = (action: Exclude<CampaignActionInput['action'], 'start'>) => act(() => api<Campaign>(`/v1/campaigns/${id}/status`, { method: 'POST', body: { action, expectedRevision: c.revision } }));
  const start = (startsAt?: string) => act(() => api<Campaign>(`/v1/campaigns/${id}/status`, { method: 'POST', body: { action: 'start', expectedRevision: c.revision, startsAt } }));
  const remove = () => {
    if (confirm(`Delete the campaign ${c.name}? What was sent stays sent.`)) void act(async () => { await api(`/v1/campaigns/${id}?expectedRevision=${c.revision}`, { method: 'DELETE' }); router.push('/campaigns'); return null; });
  };
  const why = c.pauseReason && PAUSED[c.pauseReason];
  return (
    <div className="grid grid-cols-1 gap-6">
      {back}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold break-words">{c.name}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted-foreground"><StatusBadge status={c.status} /> {about(c)}</div>
        </div>
        {canManage && (
          <div className="flex flex-wrap gap-2">
            {c.status === 'scheduled' && <Button variant="outline" disabled={busy} onClick={() => void press('draft')}>Back to draft</Button>}
            {c.status === 'running' && <Button variant="outline" disabled={busy} onClick={() => void press('pause')}><Pause /> Pause</Button>}
            {c.status === 'paused' && <Button disabled={busy} onClick={() => void press('resume')}><Play /> Go on</Button>}
            {(c.status === 'running' || c.status === 'paused') && <Button variant="outline" disabled={busy} onClick={() => { if (confirm('Stop this campaign for good? Messages that still wait are cancelled. One that is being sent right now still arrives.')) void press('stop'); }}><Square /> Stop</Button>}
          </div>
        )}
      </header>
      {(refused ?? error) && <Alert variant="destructive"><AlertTitle>{refused ?? error?.text}</AlertTitle><Button size="sm" variant="outline" className="mt-2 w-fit" disabled={busy || reading || saving} onClick={() => { if (dirty && !confirm('Load the latest without your changes?')) return; setRefused(null); void reload(); }}>Load the latest</Button></Alert>}
      {why && <Alert><AlertTitle className="line-clamp-none">{why.text} {why.href && <Link href={why.href} className="underline">{why.link}</Link>}</AlertTitle></Alert>}
      {c.status === 'draft' && canManage
        ? <><Editor key={version} campaign={c} locked={busy || reading} onBusy={setSaving} onDirty={() => setDirty(true)} onSaved={show} /><Start key={c.segment.id} campaign={c} busy={busy || reading || saving} dirty={dirty} onStart={(at) => void start(at)} /></>
        : <><Report campaign={c} /><Button variant="outline" size="sm" className="w-fit" disabled={busy || reading} onClick={() => void reload()}><RotateCw /> {reading ? 'Loading…' : 'Load the latest numbers'}</Button></>}
      {canManage && ['draft', 'done', 'stopped'].includes(c.status) && <Button variant="ghost" className="w-fit" disabled={busy || saving} onClick={remove}><Trash2 /> Delete campaign</Button>}
    </div>
  );
}

function Start({ campaign: c, busy, dirty, onStart }: { campaign: Campaign; busy: boolean; dirty: boolean; onStart: (at?: string) => void }) {
  const [later, setLater] = useState(false);
  const [at, setAt] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<{ count: number } | { failed: string } | null>(null);
  useEffect(() => {
    let live = true;
    api<Segment[]>('/v1/segments').then((all) => {
      const s = all.find((x) => x.id === c.segment.id);
      if (!s) throw new Error('gone');
      return api<SegmentPreview>('/v1/segments/preview', { method: 'POST', body: s.rules });
    }).then((p) => { if (live) setFound({ count: p.count }); }, (err: unknown) => { if (live) setFound({ failed: err instanceof ApiFailure ? err.message : 'We could not count the segment.' }); });
    return () => { live = false; };
  }, [c.segment.id]);
  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || dirty) return;
    setError(null);
    const time = later ? new Date(at) : null;
    if (time && (Number.isNaN(time.getTime()) || time.getTime() < Date.now())) return setError('Pick a time that is still to come');
    const who = found && 'count' in found ? people(found.count) : 'everyone';
    if (confirm(time ? `Start on ${time.toLocaleString()} for ${c.segment.name}? It goes to who is in the segment then.` : `Send to ${who} in ${c.segment.name} now?`)) onStart(time?.toISOString());
  }
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Start</CardTitle></CardHeader>
      <CardContent>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <p role="status" className="text-sm text-muted-foreground">{!found ? 'Counting…' : 'count' in found ? `${people(found.count)} in ${c.segment.name} now. Who is in it when the campaign starts gets it.` : found.failed}</p>
          <fieldset className="flex flex-wrap gap-4 text-sm" disabled={busy}>
            <legend className="sr-only">When</legend>
            <label className="flex items-center gap-2"><input type="radio" name="when" className="size-4 accent-primary" checked={!later} onChange={() => setLater(false)} /> Now</label>
            <label className="flex items-center gap-2"><input type="radio" name="when" className="size-4 accent-primary" checked={later} onChange={() => setLater(true)} /> At a set time</label>
          </fieldset>
          {later && <Field label="Day and time" htmlFor="c-at"><Input id="c-at" type="datetime-local" className="w-fit max-w-full" value={at} disabled={busy} onChange={(e) => setAt(e.target.value)} /></Field>}
          {c.steps.some((s) => s.channel === 'email') && <p className="text-xs text-muted-foreground">Campaign emails go out at most 500 a day on the free plan and 10,000 on a paid one. The rest follow the next day.</p>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex flex-wrap items-center gap-3"><Button type="submit" disabled={busy || dirty}><Play /> {later ? 'Schedule' : 'Send now'}</Button>{dirty && <p className="text-xs text-muted-foreground">Save your changes first.</p>}</div>
        </form>
      </CardContent>
    </Card>
  );
}

function Report({ campaign: c }: { campaign: Campaign }) {
  const began = c.people > 0 || c.report.some((r) => r.sent || r.waiting || r.failed);
  return (
    <>
      {began && (
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {([['In the segment', c.people], ['Still to get messages', c.now.active], ['Got to the end', c.now.done], ['Opted out', c.now.optedOut]] as const).map(([label, n]) => (
            <div key={label} className="rounded-lg border bg-card p-4"><dt className="text-sm text-muted-foreground">{label}</dt><dd className="text-2xl font-semibold tabular-nums">{n.toLocaleString()}</dd></div>
          ))}
        </dl>
      )}
      <Card>
        <CardHeader><CardTitle className="text-base">Messages</CardTitle></CardHeader>
        <CardContent>
          <ol className="grid gap-3">
            {c.steps.map((s, i) => {
              const r = c.report[i]!;
              return (
                <li key={i} className="grid gap-1 rounded-md border p-3 text-sm">
                  <p className="font-medium">{i + 1}. {CHANNEL[s.channel]}{s.channel === 'email' && <span className="font-normal break-words">: {s.subject}</span>}</p>
                  <p className="text-muted-foreground">{i === 0 ? 'When it starts' : s.waitDays === 0 ? 'Right after the one before' : `${s.waitDays} ${s.waitDays === 1 ? 'day' : 'days'} after the one before`}</p>
                  {s.channel === 'email' ? <p className="break-words whitespace-pre-wrap text-muted-foreground">{s.body}</p> : s.params.length > 0 && <p className="break-words text-muted-foreground">Blanks: {s.params.join(' · ')}</p>}
                  {began && <p className="tabular-nums">{[`${r.sent.toLocaleString()} sent`, r.waiting > 0 && `${r.waiting.toLocaleString()} on the way`, r.failed > 0 && `${r.failed.toLocaleString()} not delivered`].filter(Boolean).join(' · ')}</p>}
                  {Object.entries(r.skipped).map(([k, n]) => <p key={k} className="text-xs text-muted-foreground">Left out, {SKIP[k as CampaignSkip]}: {n.toLocaleString()}</p>)}
                </li>
              );
            })}
          </ol>
        </CardContent>
      </Card>
    </>
  );
}
