'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ProductMetrics, WaitingSmsSender } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';

const share = (part: number, whole: number) => (whole ? `${part} of ${whole} (${Math.round((part / whole) * 100)}%)` : '0');
const day = (d: string) => new Date(d.length === 10 ? `${d}T00:00:00` : d).toLocaleDateString(undefined, { dateStyle: 'medium' });
const month = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

/** How workspaces use the product. Only the workspace that runs it gets an answer. */
export default function ProductPage() {
  const [data, setData] = useState<ProductMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const gen = useRef(0);
  const load = useCallback(() => {
    const g = ++gen.current;
    setError(null);
    api<ProductMetrics>('/v1/product-metrics').then((m) => { if (g === gen.current) setData(m); }, (err) => { if (g === gen.current) setError(errorMessage(err)); });
  }, []);
  useEffect(() => { load(); return () => { gen.current++; }; }, [load]);
  // This week has only begun: the last full one is the number to judge by.
  const week = data?.weeks[1];
  const recent = data?.months.slice(0, 3).reduce((sum, m) => ({ signedUp: sum.signedUp + m.signedUp, activated: sum.activated + m.activated }), { signedUp: 0, activated: 0 });

  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Product metrics</h1>
        <p className="text-sm text-muted-foreground">Every workspace except yours, from what people did in the app. No client records are read.</p>
        <Button asChild variant="outline" size="sm" className="mt-3"><Link href="/product/partners">Partners and payouts</Link></Button>
      </header>
      {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error} <Button variant="outline" size="sm" onClick={load}>Try again</Button></div>}
      {!data && !error && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
      <SmsSenders />
      {data && week && recent && (
        <>
          <dl className="grid gap-4 sm:grid-cols-3">
            <Tile name="Active last week" value={share(week.active, week.workspaces)} text="Someone did something on 3 or more days. Target: 70% of paying accounts." />
            <Tile name="Activated" value={share(recent.activated, recent.signedUp)} text="Connected a form, website chat or lead intake within 24 hours. Sign-ups of this month and the two before. Target: 60%." />
            <Tile name="Using workflows" value={share(data.automated, data.workspaces)} text="At least one workflow switched on. Target: 50% by day 30." />
          </dl>
          <Block title="Sign-ups that stay" text="By month of sign-up. Still active: someone did something in the last 7 days." empty="" head={['Month', 'Signed up', 'Activated', 'Still active']}
            rows={data.months.map((m) => ({ key: m.starts, cells: [month(m.starts), m.signedUp, share(m.activated, m.signedUp), share(m.stillActive, m.signedUp)] }))} />
          <Block title="Active workspaces by week" text="Weeks start on Monday. The first row is this week so far." empty="" head={['Week from', 'Active', 'Workspaces']}
            rows={data.weeks.map((w) => ({ key: w.starts, cells: [day(w.starts), w.active, w.workspaces] }))} />
          <Block title="Workspaces" text="The 100 last active." empty="No other workspace yet." head={['Name', 'Last active', 'Days active, last 7', 'People', 'Activated', 'Workflows', 'Joined']}
            rows={data.latest.map((w) => ({ key: w.id, cells: [w.name, w.lastActiveAt ? day(w.lastActiveAt) : 'Not in 13 weeks', w.activeDays, w.people, w.activated ? 'Yes' : 'No', w.automated ? 'Yes' : 'No', day(w.createdAt)] }))} />
          <Block title="What people do" text="The 20 most frequent actions of the last 30 days." empty="Nothing in the last 30 days." head={['Action', 'Times', 'Workspaces']}
            rows={data.actions.map((a) => ({ key: a.action, cells: [a.action.replace(/[._]/g, ' '), a.times, a.workspaces] }))} />
        </>
      )}
    </div>
  );
}

/** Sender ids to add at the SMS provider by hand. Shows nothing while none wait. */
function SmsSenders() {
  const [waiting, setWaiting] = useState<WaitingSmsSender[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const gen = useRef(0);
  const load = useCallback(() => {
    const g = ++gen.current;
    return api<WaitingSmsSender[]>('/v1/sms/senders').then((all) => { if (g === gen.current) setWaiting(all); }, (err) => { if (g === gen.current) setError(errorMessage(err)); });
  }, []);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);
  async function ready(w: WaitingSmsSender) {
    if (!confirm(`Is ${w.header} added at the SMS provider, with entity id ${w.entityId}? ${w.workspace} can send from it at once.`)) return;
    setBusy(true);
    setError(null);
    try { await api(`/v1/sms/senders/${w.workspaceId}/ready`, { method: 'POST', body: { header: w.header, entityId: w.entityId } }); } catch (err) { setError(errorMessage(err)); }
    await load();
    setBusy(false);
  }
  if (!waiting.length && !error) return null;
  return (
    <Card>
      <CardHeader><CardTitle>SMS sender ids to add</CardTitle><CardDescription>Add each one at the SMS provider first, then say so here.</CardDescription></CardHeader>
      <CardContent className="grid gap-3">
        {error && <div role="alert" className="grid gap-2 text-sm text-destructive">{error}<Button size="sm" variant="outline" className="w-fit" disabled={busy} onClick={() => { setError(null); void load(); }}>Try again</Button></div>}
        {waiting.length > 0 && (
          <ul className="divide-y rounded-lg border">
            {waiting.map((w) => (
              <li key={w.workspaceId} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                <span className="grid min-w-0"><span className="font-medium break-words">{w.header} · {w.workspace}</span><span className="text-muted-foreground">Entity id {w.entityId}, since {day(w.since)}</span></span>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void ready(w)}>It is added</Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function Tile({ name, value, text }: { name: string; value: string; text: string }) {
  return (
    <div className="grid content-start gap-1 rounded-lg border bg-card p-4">
      <dt className="text-sm text-muted-foreground">{name}</dt>
      <dd className="text-2xl font-semibold tabular-nums">{value}</dd>
      <dd className="text-xs text-muted-foreground">{text}</dd>
    </div>
  );
}

function Block({ title, text, head, rows, empty }: { title: string; text: string; head: string[]; rows: { key: string; cells: ReactNode[] }[]; empty: string }) {
  return (
    <Card>
      <CardHeader><CardTitle>{title}</CardTitle><CardDescription>{text}</CardDescription></CardHeader>
      <CardContent>
        {rows.length === 0 ? <p className="text-sm text-muted-foreground">{empty}</p> : (
          <Table>
            <TableHeader><TableRow>{head.map((h) => <TableHead key={h}>{h}</TableHead>)}</TableRow></TableHeader>
            <TableBody>{rows.map((r) => <TableRow key={r.key}>{r.cells.map((c, i) => <TableCell key={i} className="tabular-nums">{c}</TableCell>)}</TableRow>)}</TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
