'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Award, Check, Copy } from 'lucide-react';
import type { PartnerAccount, PartnerEntry, PartnerEntryPage, PartnerHome, PartnerPayout } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Input } from '@c2b/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { partnerLink, percent, TIER_NAME } from '@/lib/partner';
import { PLAN_NAME } from '@/lib/plans';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { Course } from './course';

const rupees = (paise: number) => formatMoney(paise, 'INR');
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });

export default function PartnerPage() {
  const { me } = useSession();
  return <Partner key={me.workspace.id} />;
}

function Partner() {
  const [home, setHome] = useState<PartnerHome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const gen = useRef(0);
  const load = useCallback(async (join = false) => {
    const g = ++gen.current;
    setError(null);
    try {
      const next = await api<PartnerHome>('/v1/partner', { method: join ? 'POST' : 'GET' });
      if (g === gen.current) setHome(next);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);
  const mine = home?.me;

  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Partner programme</h1>
        <p className="text-sm text-muted-foreground">Recommend the CRM and earn a share of what each account pays for its plan, for twelve months from its first payment.</p>
      </header>
      {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error} <Button variant="outline" size="sm" onClick={() => void load()}>Try again</Button></div>}
      {!home && !error && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
      {home && !mine && (
        <Card>
          <CardHeader><CardTitle>Join</CardTitle><CardDescription>You get a link of your own. Whoever signs up within 60 days of opening it counts as yours.</CardDescription></CardHeader>
          <CardContent className="grid gap-4">
            <Rules home={home} />
            <Button className="w-fit" disabled={busy} onClick={() => { setBusy(true); void load(true).finally(() => setBusy(false)); }}>{busy ? 'Joining…' : 'Join the programme'}</Button>
          </CardContent>
        </Card>
      )}
      {home && mine && (
        <>
          {mine.stoppedAt && <Alert><AlertTitle>Your partnership has ended</AlertTitle><AlertDescription>New accounts and payments no longer count. What you earned before is still paid out.</AlertDescription></Alert>}
          <Card>
            <CardHeader><CardTitle className="flex flex-wrap items-center gap-2">Your link <Badge variant="outline">{TIER_NAME[mine.tier]}, {percent(mine.rateBp)}</Badge></CardTitle>
              <CardDescription>{mine.paying === 1 ? '1 account you brought pays now.' : `${mine.paying} accounts you brought pay now.`}</CardDescription></CardHeader>
            <CardContent className="grid gap-4">
              <CopyLink url={partnerLink(mine.code)} />
              <p className="text-sm text-muted-foreground">Your partner code is <code className="font-mono select-all">{mine.code}</code>. If someone signed up without the link, send us this code and their email address.</p>
              <Rules home={home} />
            </CardContent>
          </Card>
          <dl className="grid gap-4 sm:grid-cols-3">
            {([['Ready to pay out', mine.duePaise, mine.duePaise < 0 ? 'A refund came after a payout. The next commissions make up for it.' : 'We transfer it to you every month.'],
              ['Waiting', mine.waitingPaise, 'Within 30 days of the customer’s payment.'], ['Paid out', mine.paidPaise, 'All transfers so far.']] as const).map(([name, paise, text]) => (
              <div key={name} className="grid content-start gap-1 rounded-lg border bg-card p-4">
                <dt className="text-sm text-muted-foreground">{name}</dt><dd className="text-2xl font-semibold tabular-nums">{rupees(paise)}</dd><dd className="text-xs text-muted-foreground">{text}</dd>
              </div>
            ))}
          </dl>
          <Accounts />
          <Commissions />
          <Payouts />
          <Card>
            <CardHeader><CardTitle className="flex items-center gap-2"><Award className="size-4" aria-hidden /> Course and certificate</CardTitle>
              <CardDescription>{mine.certifiedAt ? `${mine.certifiedName} passed on ${day(mine.certifiedAt)}.` : 'Four short lessons and six questions. About ten minutes.'}</CardDescription></CardHeader>
            <CardContent className="grid gap-4">
              {mine.certifiedAt && <Button asChild variant="outline" className="w-fit"><Link href="/certificate">Open the certificate</Link></Button>}
              <Course passed={mine.certifiedAt !== null} onPassed={() => void load()} />
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}

function Rules({ home }: { home: PartnerHome }) {
  return (
    <ul className="grid list-disc gap-1 pl-5 text-sm">
      {home.tiers.map((t) => <li key={t.key}>{TIER_NAME[t.key]}: {percent(t.rateBp)}{t.minAccounts ? ` with ${t.minAccounts} or more accounts that pay` : ' from the first account'}</li>)}
      <li>It is worked out on the plan price without GST. Wallet top-ups and your own accounts do not count.</li>
      <li>A refund takes back its share of the commission.</li>
    </ul>
  );
}

function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <div className="grid gap-1">
      <div className="flex gap-2">
        <Input readOnly value={url} aria-label="Your partner link" onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" />
        <Button variant="outline" onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true), () => setCopied(false))}>{copied ? <Check /> : <Copy />}{copied ? 'Copied' : 'Copy'}</Button>
      </div>
      {copied === false && <p role="alert" className="text-sm text-destructive">Could not copy. Select it and copy it yourself.</p>}
    </div>
  );
}

/** Something read once, with a way to ask again. */
function useRead<T>(path: string) {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null });
  const load = useCallback(() => {
    let live = true;
    setState({ data: null, error: null });
    api<T>(path).then((data) => { if (live) setState({ data, error: null }); }, (err) => { if (live) setState({ data: null, error: errorMessage(err) }); });
    return () => { live = false; };
  }, [path]);
  useEffect(load, [load]);
  return { ...state, load };
}

function State({ read, empty }: { read: { data: unknown[] | null; error: string | null; load: () => void }; empty: string }) {
  if (read.error) return <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{read.error} <Button variant="outline" size="sm" onClick={read.load}>Try again</Button></div>;
  return !read.data ? <p role="status" className="text-sm text-muted-foreground">Loading…</p> : read.data.length ? null : <p className="text-sm text-muted-foreground">{empty}</p>;
}

function Accounts() {
  const read = useRead<PartnerAccount[]>('/v1/partner/accounts');
  return (
    <Card>
      <CardHeader><CardTitle>Accounts you brought</CardTitle></CardHeader>
      <CardContent>
        <State read={read} empty="None yet. Share your link to begin." />
        {!!read.data?.length && (
          <Table>
            <TableHeader><TableRow><TableHead>Account</TableHead><TableHead>Since</TableHead><TableHead>Plan</TableHead><TableHead className="text-right">Earned</TableHead></TableRow></TableHeader>
            <TableBody>{read.data.map((a) => (
              <TableRow key={a.id}>
                <TableCell className="min-w-32 whitespace-normal">{a.name}</TableCell><TableCell>{day(a.since)}</TableCell>
                <TableCell>{PLAN_NAME[a.plan]}{!a.paying && a.plan !== 'free' && ' (not paying)'}</TableCell><TableCell className="text-right tabular-nums">{rupees(a.earnedPaise)}</TableCell>
              </TableRow>
            ))}</TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

function Commissions() {
  const first = useRead<PartnerEntryPage>('/v1/partner/entries');
  const [more, setMore] = useState<{ items: PartnerEntry[]; next: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const items = first.data && [...first.data.items, ...(more?.items ?? [])];
  const next = more ? more.next : first.data?.nextCursor;
  async function older() {
    setBusy(true);
    setError(null);
    try {
      const page = await api<PartnerEntryPage>(`/v1/partner/entries?cursor=${encodeURIComponent(next!)}`);
      setMore((m) => ({ items: [...(m?.items ?? []), ...page.items], next: page.nextCursor }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card>
      <CardHeader><CardTitle>Commissions</CardTitle></CardHeader>
      <CardContent className="grid gap-3">
        <State read={{ data: items, error: first.error, load: first.load }} empty="Nothing earned yet." />
        {!!items?.length && (
          <Table>
            <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Account</TableHead><TableHead>For</TableHead><TableHead className="text-right">Amount</TableHead><TableHead>Status</TableHead></TableRow></TableHeader>
            <TableBody>{items.map((e) => (
              <TableRow key={e.id}>
                <TableCell>{day(e.createdAt)}</TableCell><TableCell className="min-w-32 whitespace-normal">{e.account ?? 'An account that was taken back'}</TableCell>
                <TableCell>{percent(e.rateBp)} of {rupees(e.basePaise)}{e.kind === 'reversal' && ' refunded'}</TableCell>
                <TableCell className="text-right tabular-nums">{rupees(e.amountPaise)}</TableCell>
                <TableCell>{e.paid ? 'Paid out' : new Date(e.payableAt) > new Date() ? `Ready on ${day(e.payableAt)}` : 'Ready'}</TableCell>
              </TableRow>
            ))}</TableBody>
          </Table>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {next && <Button variant="outline" size="sm" className="w-fit" disabled={busy} onClick={() => void older()}>{busy ? 'Loading…' : 'Show older'}</Button>}
      </CardContent>
    </Card>
  );
}

function Payouts() {
  const read = useRead<PartnerPayout[]>('/v1/partner/payouts');
  return (
    <Card>
      <CardHeader><CardTitle>Payouts</CardTitle></CardHeader>
      <CardContent>
        <State read={read} empty="No transfer yet." />
        {!!read.data?.length && (
          <Table>
            <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Bank reference</TableHead><TableHead className="text-right">Amount</TableHead></TableRow></TableHeader>
            <TableBody>{read.data.map((p) => <TableRow key={p.id}><TableCell>{day(p.createdAt)}</TableCell><TableCell className="whitespace-normal break-all">{p.reference}</TableCell><TableCell className="text-right tabular-nums">{rupees(p.amountPaise)}</TableCell></TableRow>)}</TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
