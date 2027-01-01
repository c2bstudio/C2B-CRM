'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Download } from 'lucide-react';
import { partnerPayoutInput, partnerReferralInput, removePartnerReferralInput, type PartnerPayoutRow, type PartnerRow } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api } from '@/lib/api';
import { downloadCsv, toCsv } from '@/lib/csv';
import { formatMoney } from '@/lib/money';
import { percent, TIER_NAME } from '@/lib/partner';
import { ranges } from '@/lib/periods';
import { errorMessage, SavedNote, useSave, useUnloadWarning } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';

const rupees = (paise: number) => formatMoney(paise, 'INR');
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });
const csvDay = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso));

/** For the workspace that runs the product: who brings customers, and what they are owed. */
export default function PartnersPage() {
  const [partners, setPartners] = useState<PartnerRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paying, setPaying] = useState<PartnerRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  /** Goes up with each payout, so the report reads again. */
  const [version, setVersion] = useState(0);
  const gen = useRef(0);
  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const next = await api<PartnerRow[]>('/v1/partners');
      if (g === gen.current) { setPartners(next); setError(null); setRefreshing(false); setVersion((v) => v + 1); }
    } catch (err) {
      if (g === gen.current) { setError(errorMessage(err)); setRefreshing(true); }
    }
  }, []);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);

  async function stop(p: PartnerRow) {
    const stopped = !p.stoppedAt;
    if (!confirm(stopped ? `End the partnership with ${p.name}? New accounts and payments stop counting. What they earned stays due.` : `Let ${p.name} earn again?`)) return;
    setBusy(true);
    try { await api(`/v1/partners/${p.id}`, { method: 'PATCH', body: { stopped } }); await load(); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <Link href="/product" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Product metrics</Link>
        <h1 className="mt-1 text-2xl font-semibold">Partners</h1>
        <p className="text-sm text-muted-foreground">Agencies that bring customers. Commissions are ready 30 days after the payment they are for.</p>
      </header>
      {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error} <Button variant="outline" size="sm" onClick={() => void load()}>Try again</Button></div>}
      {!partners && !error && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
      {partners && (
        <Card>
          <CardHeader><CardTitle>Who is owed what</CardTitle><CardDescription>Ask the partner for bank details by email. Make the transfer at your bank, then note it here.</CardDescription></CardHeader>
          <CardContent>
            {partners.length === 0 ? <p className="text-sm text-muted-foreground">Nobody has joined yet.</p> : (
              <ul className="divide-y rounded-lg border">
                {partners.map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                    <div className="min-w-0 text-sm">
                      <p className="flex flex-wrap items-center gap-2 font-medium break-words">{p.name} <Badge variant="outline">{TIER_NAME[p.tier]}, {percent(p.rateBp)}</Badge>{p.certifiedAt && <Badge variant="outline">Certified</Badge>}{p.stoppedAt && <Badge variant="outline">Ended</Badge>}</p>
                      <p className="break-all text-muted-foreground">{p.email} · code <code className="font-mono">{p.code}</code>{p.gstin && ` · GSTIN ${p.gstin}`}</p>
                      <p className="text-muted-foreground">{p.accounts === 1 ? '1 account' : `${p.accounts} accounts`}, {p.paying} paying · earned {rupees(p.earnedPaise)} · paid out {rupees(p.paidPaise)} · <span className="font-medium text-foreground">due {rupees(p.duePaise)}</span></p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {p.duePaise > 0 && <Button size="sm" disabled={busy || refreshing} aria-label={`Note a payout to ${p.name}`} onClick={() => setPaying(p)}>Note a payout</Button>}
                      <Button size="sm" variant="ghost" disabled={busy || refreshing} aria-label={`${p.stoppedAt ? 'Resume' : 'End'} the partnership with ${p.name}`} onClick={() => void stop(p)}>{p.stoppedAt ? 'Resume' : 'End'}</Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}
      {partners && <ByHand writing={busy} onWriting={setBusy} onDone={load} />}
      {partners && <Report version={version} />}
      {paying && <PayDialog partner={paying} onClose={() => setPaying(null)} onDone={() => { setPaying(null); setRefreshing(true); void load(); }} />}
    </div>
  );
}

function ByHand({ writing, onWriting, onDone }: { writing: boolean; onWriting: (v: boolean) => void; onDone: () => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [lastAction, setLastAction] = useState<'add' | 'remove' | null>(null);
  const add = useSave(partnerReferralInput);
  const remove = useSave(removePartnerReferralInput);
  const busy = writing || add.busy || remove.busy;
  const shownError = lastAction === 'remove' ? remove.error : lastAction === 'add' ? add.error : null;
  function credit(e: FormEvent) {
    e.preventDefault();
    setLastAction('add');
    onWriting(true);
    void add.run({ email, code }, async (body) => { await api('/v1/partners/referrals', { method: 'POST', body }); setEmail(''); setCode(''); await onDone(); }).finally(() => onWriting(false));
  }
  return (
    <Card>
      <CardHeader><CardTitle>Credit an account by hand</CardTitle><CardDescription>For someone who signed up without the partner’s link. Payments they made already count too.</CardDescription></CardHeader>
      <CardContent>
        <form method="post" noValidate onSubmit={credit} className="grid gap-3">
          <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
            <Field label="Email of the account’s owner" htmlFor="p-email"><Input id="p-email" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
            <Field label="Partner code" htmlFor="p-code"><Input id="p-code" autoComplete="off" maxLength={8} className="font-mono" value={code} onChange={(e) => setCode(e.target.value)} /></Field>
          </fieldset>
          {shownError && <p role="alert" className="text-sm text-destructive">{shownError}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={busy}>{add.busy ? 'Saving…' : 'Credit the partner'}</Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => {
              if (email && !confirm(`Take the account of ${email} back from its partner? Commissions that are not paid out go too.`)) return;
              setLastAction('remove');
              onWriting(true);
              void remove.run({ email }, async (body) => { await api('/v1/partners/referrals/remove', { method: 'POST', body }); setEmail(''); await onDone(); }).finally(() => onWriting(false));
            }}>Take it back</Button>
            <SavedNote show={add.done || remove.done} />
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function Report({ version }: { version: number }) {
  const [presets] = useState(() => ranges(new Date()));
  const [preset, setPreset] = useState<keyof typeof presets>('fy');
  const [attempt, setAttempt] = useState(0);
  const [, from, to] = presets[preset];
  const asked = `${from}/${to}/${attempt}/${version}`;
  const [state, setState] = useState<{ asked: string; rows: PartnerPayoutRow[] | null; error: string | null }>({ asked: '', rows: null, error: null });
  useEffect(() => {
    let live = true;
    api<PartnerPayoutRow[]>(`/v1/partners/payouts?${new URLSearchParams({ from, to })}`).then(
      (rows) => { if (live) setState({ asked, rows, error: null }); }, (err) => { if (live) setState({ asked, rows: null, error: errorMessage(err) }); });
    return () => { live = false; };
  }, [from, to, asked]);
  const now = state.asked === asked ? state : null;
  const rows = now?.rows ?? [];
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-end justify-between gap-3">
        <div><CardTitle>Payouts</CardTitle><CardDescription>{rows.length > 0 ? `${rupees(rows.reduce((n, r) => n + r.amountPaise, 0))} in all.` : 'Transfers noted here.'}</CardDescription></div>
        <Field label="Period" htmlFor="p-period"><NativeSelect id="p-period" value={preset} onChange={(e) => setPreset(e.target.value as typeof preset)}>{Object.entries(presets).map(([k, [label]]) => <option key={k} value={k}>{label}</option>)}</NativeSelect></Field>
      </CardHeader>
      <CardContent className="grid gap-3">
        {now?.error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{now.error} <Button variant="outline" size="sm" onClick={() => setAttempt((a) => a + 1)}>Try again</Button></div>}
        {!now && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
        {now?.rows && !rows.length && <p className="text-sm text-muted-foreground">No payouts in this period.</p>}
        {rows.length > 0 && (
          <>
            <Table>
              <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Partner</TableHead><TableHead>GSTIN</TableHead><TableHead>Bank reference</TableHead><TableHead className="text-right">Amount</TableHead></TableRow></TableHeader>
              <TableBody>{rows.map((r) => <TableRow key={r.id}><TableCell>{day(r.paidAt)}</TableCell><TableCell className="min-w-32 whitespace-normal">{r.partner}</TableCell><TableCell>{r.gstin ?? ''}</TableCell><TableCell className="whitespace-normal break-all">{r.reference}</TableCell><TableCell className="text-right tabular-nums">{rupees(r.amountPaise)}</TableCell></TableRow>)}</TableBody>
            </Table>
            <Button size="sm" variant="outline" className="w-fit" onClick={() => downloadCsv(`partner-payouts-${from}-${to}.csv`, toCsv([['Date', 'Partner', 'GSTIN', 'Bank reference', 'Commissions', 'Amount (INR)'],
              ...rows.map((r) => [csvDay(r.paidAt), r.partner, r.gstin ?? '', r.reference, String(r.entries), (r.amountPaise / 100).toFixed(2)])]))}><Download /> Export</Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function PayDialog({ partner: p, onClose, onDone }: { partner: PartnerRow; onClose: () => void; onDone: () => void }) {
  const [id] = useState(uuidv7);
  const [reference, setReference] = useState('');
  const { error, busy, run } = useSave(partnerPayoutInput);
  const dirty = reference.trim() !== '';
  useUnloadWarning(dirty && !busy);
  const close = () => {
    if (busy) return;
    if (dirty && !confirm('Discard the bank reference you typed?')) return;
    onClose();
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) close(); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Payout to {p.name}</DialogTitle><DialogDescription>Transfer {rupees(p.duePaise)} at your bank first. This only notes it, and the partner sees it.</DialogDescription></DialogHeader>
        <form method="post" noValidate className="grid gap-4" onSubmit={(e) => {
          e.preventDefault();
          void run({ id, amountPaise: p.duePaise, asOf: p.asOf, through: p.through, reference }, async (body) => { await api(`/v1/partners/${p.id}/payouts`, { method: 'POST', body }); onDone(); });
        }}>
          <Field label="Bank reference (UTR)" htmlFor="p-ref"><Input id="p-ref" autoComplete="off" maxLength={100} disabled={busy} value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Saving…' : `Note ${rupees(p.duePaise)} as paid`}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
