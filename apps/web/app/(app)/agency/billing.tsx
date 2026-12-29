'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  GST_RATES_BP, rebillingReportQuery, startRebillingInput, updateRebillingInput,
  type AgencyAccount, type Rebilling, type RebillingReport, type StartRebillingInput, type UpdateRebillingInput,
} from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api } from '@/lib/api';
import { formatMoney, parseMoney } from '@/lib/money';
import { day, ranges } from '@/lib/periods';
import { errorMessage, useDirtyGuard, useSave } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';
import { ContactPicker } from '../contacts/contact-picker';
import { day as shown } from '../projects/status';

const rupees = (paise: number) => formatMoney(paise, 'INR');
const percent = (bp: number) => `${bp / 100}%`;
/** "12.5" as 1250; NaN, which the schema refuses, for anything that is not a plain number. */
const toBp = (text: string) => (/^\d{1,5}(\.\d{1,2})?$/.test(text.trim()) ? Math.round(Number(text) * 100) : NaN);

/** What the agency charges each client, and what is left of it after costs. */
export function ClientBilling({ accounts, home }: { accounts: AgencyAccount[]; home: { id: string; name: string } }) {
  const [items, setItems] = useState<Rebilling[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [changing, setChanging] = useState<Rebilling | null>(null);
  const gen = useRef(0);
  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const next = await api<Rebilling[]>('/v1/agency/billing');
      if (g === gen.current) { setItems(next); setError(null); }
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);
  const free = accounts.filter((a) => a.id !== home.id && !items?.some((i) => i.accountId === a.id));

  return (
    <Card id="billing" className="scroll-mt-20">
      <CardHeader>
        <CardTitle>Client billing</CardTitle>
        <CardDescription>Charge clients for their workspace and for the messages and assistant answers it uses, with your markup. The invoices are made in {home.name}, like any other retainer.</CardDescription>
      </CardHeader>
      <CardContent className="grid min-w-0 gap-4">
        {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error} <Button variant="outline" size="sm" onClick={() => void load()}>Try again</Button></div>}
        {!items && !error && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
        {items?.length === 0 && <p className="text-sm text-muted-foreground">You do not bill any client for their workspace from here yet.</p>}
        {items && items.length > 0 && <p className="text-sm text-muted-foreground">When you stop billing a client, what they used since the last bill is not charged any more.</p>}
        {items && items.length > 0 && (
          <ul className="grid divide-y rounded-md border">
            {items.map((r) => (
              <li key={r.retainerId} className="flex flex-wrap items-center justify-between gap-3 p-3">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 font-medium break-words">{r.accountName}
                    {r.status !== 'active' ? <Badge variant="outline">{r.status === 'paused' ? 'Paused' : 'Ended'}</Badge> : r.failing && <Badge variant="outline" className="border-destructive/40 text-destructive">Trying again</Badge>}</p>
                  <p className="text-sm text-muted-foreground">
                    {rupees(r.pricePaise)} a {r.everyMonths === 1 ? 'month' : 'quarter'} and usage plus {percent(r.markupBp)}{r.nextMarkupBp !== null && ` (${percent(r.nextMarkupBp)} after the next bill)`}, to {r.contactName}
                    {r.status === 'active' && ` · next bill ${shown(r.nextOn)}`}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {r.usage.pricePaise ? <>Used since the last bill: {r.usage.about}. Costs you {rupees(r.usage.costPaise)}, billed at {rupees(r.usage.pricePaise)}.</> : 'No paid usage since the last bill.'}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" aria-label={`Change the markup for ${r.accountName}`} onClick={() => setChanging(r)}>Markup</Button>
                  <Button asChild size="sm" variant="ghost"><Link href={`/retainers/${r.retainerId}`} aria-label={`Price, pause or stop the billing of ${r.accountName}`}>Price or stop</Link></Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {items && (free.length > 0 ? <Button variant="outline" className="w-fit" onClick={() => setAdding(true)}>Bill a client</Button>
          : <p className="text-sm text-muted-foreground">{accounts.some((a) => a.id !== home.id) ? 'Every other workspace is billed already.' : 'Add a client workspace to bill it from here.'}</p>)}
        {items && <Margin key={items.length} />}
      </CardContent>
      {adding && <StartDialog accounts={free} onClose={() => setAdding(false)} onDone={() => { setAdding(false); void load(); }} />}
      {changing && <MarkupDialog billing={changing} onClose={() => setChanging(null)} onDone={() => { setChanging(null); void load(); }} />}
    </Card>
  );
}

function StartDialog({ accounts, onClose, onDone }: { accounts: AgencyAccount[]; onClose: () => void; onDone: () => void }) {
  const [id] = useState(uuidv7);
  const [v, setV] = useState({ accountId: accounts[0]!.id, contactId: '', price: '', gst: '1800', markup: '20', nextOn: day(new Date()), autoIssue: true });
  const { error, busy, run } = useSave(startRebillingInput);
  const [problem, setProblem] = useState<string | null>(null);
  const guard = useDirtyGuard(onClose);
  const set = (change: Partial<typeof v>) => { guard.touch(); setV((old) => ({ ...old, ...change })); };
  const account = accounts.find((a) => a.id === v.accountId)!;

  function save() {
    const unitPaise = parseMoney(v.price);
    const missing = !v.contactId ? 'Pick who gets the bill' : unitPaise === null ? 'Enter a price, or 0 to charge for usage only' : null;
    setProblem(missing);
    if (missing) return;
    void run({
      accountId: v.accountId, markupBp: toBp(v.markup),
      retainer: {
        id, title: `CRM for ${account.name}`.slice(0, 200), contactId: v.contactId, everyMonths: 1, nextOn: v.nextOn, autoIssue: v.autoIssue,
        items: [{ description: 'CRM workspace, a month', qty: 1, unitPaise, taxRateBp: Number(v.gst) }],
      },
    }, async (data: StartRebillingInput) => {
      await api('/v1/agency/billing', { method: 'POST', body: data });
      guard.clean();
      onDone();
    });
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) guard.close(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader><DialogTitle>Bill a client</DialogTitle><DialogDescription>A monthly invoice, with what their workspace used since the one before. They pay it like your other invoices.</DialogDescription></DialogHeader>
        <form method="post" noValidate onSubmit={(e) => { e.preventDefault(); save(); }} className="grid gap-4">
          <fieldset disabled={busy} className="grid min-w-0 gap-4">
            <Field label="Client workspace" htmlFor="b-account">
              <NativeSelect id="b-account" value={v.accountId} onChange={(e) => set({ accountId: e.target.value })}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</NativeSelect>
            </Field>
            <Field label="Bill to" htmlFor="b-contact"><ContactPicker id="b-contact" value={v.contactId} onChange={(contactId) => set({ contactId })} disabled={busy} emptyLabel="Pick a contact" /></Field>
            <div className="grid grid-cols-2 gap-4">
              <Field label="Price a month (₹)" htmlFor="b-price"><Input id="b-price" inputMode="decimal" autoComplete="off" placeholder="2000" value={v.price} onChange={(e) => set({ price: e.target.value })} /></Field>
              <Field label="GST" htmlFor="b-gst"><NativeSelect id="b-gst" value={v.gst} onChange={(e) => set({ gst: e.target.value })}>{GST_RATES_BP.map((r) => <option key={r} value={r}>{percent(r)}</option>)}</NativeSelect></Field>
              <Field label="Markup on usage (%)" htmlFor="b-markup"><Input id="b-markup" inputMode="decimal" autoComplete="off" value={v.markup} onChange={(e) => set({ markup: e.target.value })} /></Field>
              <Field label="First bill on" htmlFor="b-next"><Input id="b-next" type="date" min={day(new Date())} value={v.nextOn} onChange={(e) => set({ nextOn: e.target.value })} /></Field>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-brand" checked={v.autoIssue} onChange={(e) => set({ autoIssue: e.target.checked })} />
              <span>Issue each bill by itself<span className="block text-muted-foreground">Left off, you get a draft to check first.</span></span>
            </label>
          </fieldset>
          {(problem ?? error) && <p role="alert" className="text-sm text-destructive">{problem ?? error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={guard.close}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Start billing'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MarkupDialog({ billing: r, onClose, onDone }: { billing: Rebilling; onClose: () => void; onDone: () => void }) {
  const [markup, setMarkup] = useState(String((r.nextMarkupBp ?? r.markupBp) / 100));
  const { error, busy, run } = useSave(updateRebillingInput);
  const guard = useDirtyGuard(onClose);
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) guard.close(); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Markup for {r.accountName}</DialogTitle><DialogDescription>Usage up to the next bill stays at {percent(r.markupBp)}. The new markup counts from then on.</DialogDescription></DialogHeader>
        <form method="post" noValidate className="grid gap-4" onSubmit={(e) => {
          e.preventDefault();
          void run({ markupBp: toBp(markup), wasBp: r.nextMarkupBp ?? r.markupBp }, async (body: UpdateRebillingInput) => { await api(`/v1/agency/billing/${r.retainerId}`, { method: 'PATCH', body }); guard.clean(); onDone(); });
        }}>
          <Field label="Markup on usage (%)" htmlFor="m-markup"><Input id="m-markup" inputMode="decimal" autoComplete="off" disabled={busy} value={markup} onChange={(e) => { guard.touch(); setMarkup(e.target.value); }} /></Field>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={guard.close}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Margin() {
  const [presets] = useState(() => ranges(new Date()));
  const [preset, setPreset] = useState<keyof typeof presets>('month');
  const [attempt, setAttempt] = useState(0);
  const [, from, to] = presets[preset];
  const asked = `${from}/${to}/${attempt}`;
  /** The answer and the question it belongs to, so an old one is never shown as the new. */
  const [state, setState] = useState<{ asked: string; data: RebillingReport | null; error: string | null }>({ asked: '', data: null, error: null });
  useEffect(() => {
    let live = true;
    api<RebillingReport>(`/v1/agency/billing/report?${new URLSearchParams(rebillingReportQuery.parse({ from, to }))}`).then(
      (data) => { if (live) setState({ asked, data, error: null }); }, (err) => { if (live) setState({ asked, data: null, error: errorMessage(err) }); });
    return () => { live = false; };
  }, [from, to, asked]);
  const now = state.asked === asked ? state : null;
  const rows = now?.data?.rows ?? [];
  const drafts = rows.reduce((n, r) => n + r.drafts, 0);
  const cell = 'text-right whitespace-nowrap tabular-nums';

  return (
    <section aria-labelledby="margin-title" className="grid min-w-0 gap-3 border-t pt-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h3 id="margin-title" className="font-medium">Your margin</h3><p className="text-sm text-muted-foreground">From the invoices themselves, without GST. Your plan with us is not taken off.</p></div>
        <Field label="Bills of" htmlFor="b-period"><NativeSelect id="b-period" value={preset} onChange={(e) => setPreset(e.target.value as typeof preset)}>{Object.entries(presets).map(([k, [label]]) => <option key={k} value={k}>{label}</option>)}</NativeSelect></Field>
      </div>
      {now?.error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{now.error} <Button variant="outline" size="sm" onClick={() => setAttempt((a) => a + 1)}>Try again</Button></div>}
      {!now && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
      {now?.data && rows.length === 0 && <p className="text-sm text-muted-foreground">No client bills in this period.</p>}
      {rows.length > 0 && (
        <Table>
          <TableHeader><TableRow><TableHead>Client</TableHead><TableHead className="text-right">Charged</TableHead><TableHead className="text-right">Refunded</TableHead><TableHead className="text-right">Usage cost</TableHead><TableHead className="text-right">Margin</TableHead><TableHead className="text-right">Still to pay</TableHead></TableRow></TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.accountId}>
                <TableCell className="min-w-32 whitespace-normal">{r.accountName ?? 'A client who left'}</TableCell>
                {[r.chargedPaise, r.refundedPaise, r.costPaise, r.marginPaise, r.duePaise].map((p, i) => <TableCell key={i} className={`${cell} ${i === 3 ? 'font-medium' : ''}`}>{rupees(p)}</TableCell>)}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {drafts > 0 && <p className="text-sm text-muted-foreground">{drafts === 1 ? 'One bill is' : `${drafts} bills are`} still a draft and not counted. Issue it under Invoices.</p>}
    </section>
  );
}
