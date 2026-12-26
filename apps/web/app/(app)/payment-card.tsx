'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Copy, Link2, Plus, Trash2, Undo2, X } from 'lucide-react';
import {
  addPaymentInput, addRefundInput, createPaymentLinkInput, PAYMENT_METHODS,
  type AddPaymentInput, type AddRefundInput, type CreatePaymentLinkInput, type Invoice, type InvoicePayments, type Payment, type PaymentMethod,
} from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { formatMoney, parseMoney } from '@/lib/money';
import { errorMessage, useDirtyGuard, useSave } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';
import { day } from './projects/status';

export const METHOD: Record<PaymentMethod, string> = { razorpay: 'Razorpay', bank_transfer: 'Bank transfer', upi: 'UPI', cash: 'Cash', cheque: 'Cheque', card: 'Card', other: 'Other' };
const CHANNEL: Record<string, string> = { upi: 'UPI', card: 'card', netbanking: 'net banking', wallet: 'wallet', emi: 'EMI', bank_transfer: 'bank transfer' };
export const paidBy = (p: Pick<Payment, 'method' | 'channel'>) => (p.channel ? `${METHOD[p.method]}, ${CHANNEL[p.channel] ?? p.channel}` : METHOD[p.method]);
const today = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10); };
const typed = (paise: number) => (paise / 100).toFixed(2);

/** What was paid on an issued invoice, and its Razorpay link. `onChanged` loads the invoice again. */
export function PaymentCard({ invoice, canWrite, onChanged }: { invoice: Invoice; canWrite: boolean; onChanged: () => void }) {
  const [data, setData] = useState<InvoicePayments | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Of a change; a refresh that goes well does not take it away. */
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [open, setOpen] = useState<'payment' | 'link' | Payment | null>(null);
  const url = useRef<HTMLInputElement>(null);
  const gen = useRef(0);
  const base = `/v1/invoices/${invoice.id}`;
  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const next = await api<InvoicePayments>(`${base}/payments`);
      if (g === gen.current) { setData(next); setError(null); }
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, [base]);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load, invoice.revision]);

  // Razorpay takes a few seconds to answer: look again until it has.
  const state = data?.link?.state;
  const waiting = state === 'making' || state === 'cancelling';
  useEffect(() => {
    if (!waiting) return;
    // The next look starts after the last one ended: a slow answer would otherwise always be too late.
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const again = () => { timer = setTimeout(() => void load().then(() => { if (live) again(); }), 3000); };
    again();
    return () => { live = false; clearTimeout(timer); };
  }, [waiting, load]);
  const paidPaise = data?.payments.reduce((n, p) => n + p.amountPaise, 0);
  const refundedPaise = data?.payments.reduce((n, p) => n + p.refundedPaise, 0);
  useEffect(() => { if (data && (paidPaise !== invoice.paidPaise || refundedPaise !== invoice.refundedPaise)) onChanged(); }, [paidPaise, refundedPaise]); // eslint-disable-line react-hooks/exhaustive-deps

  async function act(work: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try { await work(); } catch (err) { setFailed(errorMessage(err)); }
    // After a refusal too: what changed is on the screen before the next try.
    await load();
    setBusy(false);
  }
  const remove = (p: Payment) => { if (confirm(`Remove this payment of ${formatMoney(p.amountPaise, p.currency)}? Do this only if it was added by mistake.`)) void act(() => api(`/v1/payments/${p.id}?refundedPaise=${p.refundedPaise}`, { method: 'DELETE' })); };
  async function copy() {
    const address = data!.link!.url!;
    url.current?.select();
    // Without clipboard access the address stays selected, ready to copy by hand.
    await navigator.clipboard?.writeText(address).then(() => setCopied(address), () => {});
  }

  const owed = Math.max(0, invoice.totalPaise - invoice.paidPaise);
  const link = data?.link;
  const live = state === 'making' || state === 'open';
  const saved = () => { setOpen(null); setFailed(null); void load(); };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Payments</CardTitle>
        <CardDescription>{invoice.status === 'void' ? 'This invoice is void.' : invoice.status === 'paid' ? 'Paid.' : `${formatMoney(owed, invoice.currency)} still owed.`}</CardDescription>
      </CardHeader>
      <CardContent className="grid grid-cols-1 gap-4">
        {!data && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
        {data && data.payments.length > 0 && (
          <ul className="grid gap-2">
            {data.payments.map((p) => (
              <li key={p.id} className="flex items-start justify-between gap-2 text-sm">
                <div className="min-w-0">
                  <p className="font-medium tabular-nums">{formatMoney(p.amountPaise, p.currency)}</p>
                  <p className="text-xs break-words text-muted-foreground">{[day(p.paidOn), paidBy(p), p.reference ?? p.providerId].filter(Boolean).join(' · ')}</p>
                  {p.refundedPaise > 0 && <p className="text-xs text-muted-foreground">{formatMoney(p.refundedPaise, p.currency)} refunded</p>}
                </div>
                {canWrite && p.refundByHand && (
                  <div className="flex shrink-0">
                    {p.refundedPaise < p.amountPaise && <Button size="icon" variant="ghost" disabled={busy} aria-label={`Record a refund of ${formatMoney(p.amountPaise, p.currency)}`} title="Record a refund" onClick={() => setOpen(p)}><Undo2 /></Button>}
                    {p.method !== 'razorpay' && <Button size="icon" variant="ghost" disabled={busy} aria-label={`Remove the payment of ${formatMoney(p.amountPaise, p.currency)}`} title="Remove" onClick={() => remove(p)}><Trash2 /></Button>}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {link && live && (
          <div className="grid gap-2 border-t pt-3">
            <p className="text-sm font-medium">Payment link for {formatMoney(link.amountPaise, link.currency)}</p>
            {link.url ? (
              <div className="flex gap-1">
                <Input ref={url} readOnly value={link.url} aria-label="Payment link" className="min-w-0 text-xs" onFocus={(e) => e.target.select()} />
                <Button size="icon" variant="outline" aria-label="Copy the payment link" onClick={() => void copy()}><Copy /></Button>
              </div>
            ) : <p role="status" className="text-sm text-muted-foreground">Asking Razorpay for it…</p>}
            <p role="status" className="text-xs text-muted-foreground">{link.url && copied === link.url ? 'Copied.' : link.url && 'The printed and shared invoice shows it too.'}</p>
            {canWrite && <Button size="sm" variant="ghost" className="w-fit" disabled={busy} onClick={() => { if (confirm('Cancel this payment link? The client can no longer pay with it.')) void act(() => api(`${base}/payment-link/${link.id}`, { method: 'DELETE' })); }}><X /> Cancel the link</Button>}
          </div>
        )}
        {state === 'cancelling' && <p role="status" className="text-sm text-muted-foreground">Cancelling the payment link…</p>}
        {state === 'closed' && invoice.status === 'sent' && owed > 0 && <p role="status" className="text-sm text-muted-foreground">The last payment link no longer works: it was cancelled or ran out. Make a new one if the client is to pay online.</p>}
        {state === 'stuck' && (
          <div className="grid gap-2">
            <p role="alert" className="text-sm text-destructive">Payment link for {formatMoney(link!.amountPaise, link!.currency)}: {link!.error} Until then the client can still pay with it.</p>
            {canWrite && <Button size="sm" variant="outline" className="w-fit" disabled={busy} onClick={() => { if (confirm('Did you cancel this link in Razorpay? We cannot check it.')) void act(() => api(`${base}/payment-link/${link!.id}?cancelledThere=true`, { method: 'DELETE' })); }}>I cancelled it in Razorpay</Button>}
          </div>
        )}
        {state === 'failed' && <p role="alert" className="text-sm text-destructive">Payment link: {link!.error}</p>}
        {(failed ?? error) && <div role="alert" className="grid gap-2 text-sm text-destructive">{failed ?? error}{!data && <Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Try again</Button>}</div>}
        {canWrite && data && invoice.status !== 'void' && owed > 0 && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setOpen('payment')}><Plus /> Record a payment</Button>
            {data.canLink && !live && invoice.status === 'sent' && <Button size="sm" variant="outline" disabled={busy || waiting} onClick={() => setOpen('link')}><Link2 /> Payment link</Button>}
          </div>
        )}
        {data && !data.canLink && !live && invoice.status === 'sent' && canWrite && <p className="text-xs text-muted-foreground">To take payments online, connect Razorpay in <Link href="/settings/payments" className="underline underline-offset-4">Settings</Link>.</p>}
      </CardContent>
      {open === 'payment' && <PaymentDialog invoice={invoice} owed={owed} onClose={() => setOpen(null)} onSaved={saved} />}
      {open === 'link' && <LinkDialog invoice={invoice} owed={owed} onClose={() => setOpen(null)} onSaved={saved} />}
      {open && typeof open === 'object' && <RefundDialog payment={open} onClose={() => setOpen(null)} onSaved={saved} />}
    </Card>
  );
}

interface Shown { onClose: () => void; onSaved: () => void }

function PaymentDialog({ invoice, owed, onClose, onSaved }: Shown & { invoice: Invoice; owed: number }) {
  const guard = useDirtyGuard(onClose);
  const [id] = useState(uuidv7); // the same on every try, so a retry never makes a second one
  const { error, busy, run } = useSave(addPaymentInput);
  const [v, setV] = useState({ amount: typed(owed), method: 'bank_transfer', paidOn: today(), reference: '' });
  const set = (patch: Partial<typeof v>) => { guard.touch(); setV((x) => ({ ...x, ...patch })); };
  function submit(e: FormEvent) {
    e.preventDefault();
    void run({ id, invoiceId: invoice.id, amountPaise: parseMoney(v.amount) ?? NaN, method: v.method, paidOn: v.paidOn, reference: v.reference.trim() || null }, async (data: AddPaymentInput) => {
      await api('/v1/payments', { method: 'POST', body: data });
      guard.clean();
      onSaved();
    });
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) guard.close(); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Record a payment</DialogTitle><DialogDescription>For {invoice.title}. Once all of it is paid, the invoice is marked as paid.</DialogDescription></DialogHeader>
        <form method="post" noValidate onSubmit={submit} className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={`Amount (${invoice.currency})`} htmlFor="pay-amount"><Input id="pay-amount" inputMode="decimal" value={v.amount} disabled={busy} onChange={(e) => set({ amount: e.target.value })} /></Field>
            <Field label="Day" htmlFor="pay-day"><Input id="pay-day" type="date" value={v.paidOn} disabled={busy} onChange={(e) => set({ paidOn: e.target.value })} /></Field>
          </div>
          <Field label="How" htmlFor="pay-method"><NativeSelect id="pay-method" value={v.method} disabled={busy} onChange={(e) => set({ method: e.target.value })}>{PAYMENT_METHODS.map((m) => <option key={m} value={m}>{METHOD[m]}</option>)}</NativeSelect></Field>
          <Field label="Reference (optional)" htmlFor="pay-reference"><Input id="pay-reference" maxLength={100} placeholder="Such as the bank's transaction number" value={v.reference} disabled={busy} onChange={(e) => set({ reference: e.target.value })} /></Field>
          <Foot error={error} busy={busy} label="Save payment" onCancel={guard.close} />
        </form>
      </DialogContent>
    </Dialog>
  );
}

function LinkDialog({ invoice, owed, onClose, onSaved }: Shown & { invoice: Invoice; owed: number }) {
  const guard = useDirtyGuard(onClose);
  const [id] = useState(uuidv7);
  const { error, busy, run } = useSave(createPaymentLinkInput);
  const [amount, setAmount] = useState(typed(owed));
  function submit(e: FormEvent) {
    e.preventDefault();
    void run({ id, amountPaise: parseMoney(amount) ?? NaN }, async (data: CreatePaymentLinkInput) => {
      await api(`/v1/invoices/${invoice.id}/payment-link`, { method: 'POST', body: data });
      guard.clean();
      onSaved();
    });
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) guard.close(); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Payment link</DialogTitle><DialogDescription>For all that is owed, or a part of it. Make the next link once this one is paid.</DialogDescription></DialogHeader>
        <form method="post" noValidate onSubmit={submit} className="grid gap-4">
          <Field label={`Amount (${invoice.currency})`} htmlFor="link-amount"><Input id="link-amount" inputMode="decimal" value={amount} disabled={busy} onChange={(e) => { guard.touch(); setAmount(e.target.value); }} /></Field>
          <Foot error={error} busy={busy} label="Make the link" onCancel={guard.close} />
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RefundDialog({ payment, onClose, onSaved }: Shown & { payment: Payment }) {
  const guard = useDirtyGuard(onClose);
  const [id] = useState(uuidv7);
  const { error, busy, run } = useSave(addRefundInput);
  const [amount, setAmount] = useState(typed(payment.amountPaise - payment.refundedPaise));
  const [refundedOn, setDay] = useState(today());
  const [providerId, setProviderId] = useState('');
  const online = payment.method === 'razorpay';
  function submit(e: FormEvent) {
    e.preventDefault();
    void run({ id, amountPaise: parseMoney(amount) ?? NaN, refundedOn, ...(online && { providerId }) }, async (data: AddRefundInput) => {
      await api(`/v1/payments/${payment.id}/refunds`, { method: 'POST', body: data });
      guard.clean();
      onSaved();
    });
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) guard.close(); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Record a refund</DialogTitle><DialogDescription>{online ? 'This was paid through an earlier Razorpay connection. Refund it in Razorpay first. If it does not show here by itself, write it down with its refund id.' : 'This only writes it down: give the money back yourself.'}</DialogDescription></DialogHeader>
        <form method="post" noValidate onSubmit={submit} className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={`Amount (${payment.currency})`} htmlFor="refund-amount"><Input id="refund-amount" inputMode="decimal" value={amount} disabled={busy} onChange={(e) => { guard.touch(); setAmount(e.target.value); }} /></Field>
            <Field label="Day" htmlFor="refund-day"><Input id="refund-day" type="date" value={refundedOn} disabled={busy} onChange={(e) => { guard.touch(); setDay(e.target.value); }} /></Field>
          </div>
          {online && <Field label="Refund id from Razorpay" htmlFor="refund-provider"><Input id="refund-provider" maxLength={45} placeholder="rfnd_…" value={providerId} disabled={busy} onChange={(e) => { guard.touch(); setProviderId(e.target.value); }} /></Field>}
          <Foot error={error} busy={busy} label="Save refund" onCancel={guard.close} />
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Foot({ error, busy, label, onCancel }: { error: string | null; busy: boolean; label: string; onCancel: () => void }) {
  return (
    <>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex justify-end gap-2"><Button type="button" variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button><Button type="submit" disabled={busy}>{busy ? 'Saving…' : label}</Button></div>
    </>
  );
}
