'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { IndianRupee } from 'lucide-react';
import { PAYMENT_METHODS, type Payment, type PaymentMethod, type PaymentPage } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { day } from '../projects/status';
import { METHOD, paidBy } from '../payment-card';

export default function PaymentsPage() {
  const { me } = useSession();
  return <Payments key={me.workspace.id} />;
}

function Payments() {
  const [filter, setFilter] = useState({ from: '', to: '', method: '' });
  const [items, setItems] = useState<Payment[] | null>(null);
  const [totals, setTotals] = useState<PaymentPage['totals']>(null);
  const [next, setNext] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Bumped by every new question; older answers are dropped. */
  const gen = useRef(0);
  const query = new URLSearchParams(Object.entries(filter).filter(([, x]) => x)).toString();

  const load = useCallback(async () => {
    const g = ++gen.current;
    setError(null);
    setMore(false);
    try {
      const page = await api<PaymentPage>(`/v1/payments?${query}`);
      if (g === gen.current) { setItems(page.items); setTotals(page.totals); setNext(page.nextCursor); }
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, [query]);
  useEffect(() => {
    setItems(null);
    setTotals(null);
    setNext(null);
    void load();
    return () => { gen.current++; };
  }, [load]);

  async function loadMore() {
    if (!next) return;
    const g = gen.current;
    setMore(true);
    setError(null);
    try {
      const page = await api<PaymentPage>(`/v1/payments?${query}&cursor=${encodeURIComponent(next)}`);
      if (g === gen.current) { setItems((had) => [...(had ?? []), ...page.items]); setNext(page.nextCursor); }
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    } finally {
      if (g === gen.current) setMore(false);
    }
  }

  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Payments</h1>
        <p className="text-sm text-muted-foreground">What came in for your invoices. Add one from the invoice it is for.</p>
      </header>
      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle><Button size="sm" variant="outline" className="mt-2 w-fit" onClick={() => void load()}>Try again</Button></Alert>}
      <Card className="gap-0 py-0">
        <div className="grid gap-3 border-b p-3 sm:grid-cols-3">
          <Field label="From" htmlFor="p-from"><Input id="p-from" type="date" value={filter.from} onChange={(e) => setFilter({ ...filter, from: e.target.value })} /></Field>
          <Field label="To" htmlFor="p-to"><Input id="p-to" type="date" value={filter.to} onChange={(e) => setFilter({ ...filter, to: e.target.value })} /></Field>
          <Field label="How" htmlFor="p-method">
            <NativeSelect id="p-method" value={filter.method} onChange={(e) => setFilter({ ...filter, method: e.target.value })}>
              <option value="">All</option>
              {(['razorpay', ...PAYMENT_METHODS] as PaymentMethod[]).map((m) => <option key={m} value={m}>{METHOD[m]}</option>)}
            </NativeSelect>
          </Field>
        </div>
        {totals && totals.length > 0 && (
          <ul aria-label="Totals" className="flex flex-wrap gap-x-6 gap-y-1 border-b px-4 py-3 text-sm">
            {totals.map((t) => (
              <li key={t.currency}><span className="font-semibold tabular-nums">{formatMoney(t.amountPaise, t.currency)}</span>{' '}
                <span className="text-muted-foreground">received{t.refundedPaise > 0 && `, of which ${formatMoney(t.refundedPaise, t.currency)} refunded`}</span></li>
            ))}
          </ul>
        )}
        {items === null && !error && <p className="p-8 text-center text-sm text-muted-foreground">Loading payments…</p>}
        {items?.length === 0 && (query
          ? <p className="p-8 text-center text-sm text-muted-foreground">No payments match.</p>
          : (
            <div className="grid justify-items-center gap-3 p-10 text-center">
              <IndianRupee className="size-8 text-brand-strong" aria-hidden />
              <div>
                <p className="font-medium">No payments yet</p>
                <p className="text-sm text-muted-foreground">Open an issued invoice to record one, or share its payment link.</p>
              </div>
              <Button asChild variant="outline"><Link href="/invoices">See invoices</Link></Button>
            </div>
          ))}
        {items && items.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Invoice</TableHead>
                <TableHead className="hidden sm:table-cell">How</TableHead>
                <TableHead className="hidden md:table-cell">Reference</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((p) => (
                <TableRow key={p.id} className="relative">
                  <TableCell className="w-full max-w-0">
                    <Link href={`/invoices/${p.invoiceId}`} className="block truncate font-medium after:absolute after:inset-0 hover:underline">{p.invoiceTitle}</Link>
                    <span className="block truncate text-xs text-muted-foreground">{day(p.paidOn)} · {p.invoiceNumber}</span>
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap sm:table-cell">{paidBy(p)}</TableCell>
                  <TableCell className="hidden max-w-48 truncate md:table-cell">{p.reference ?? p.providerId ?? '—'}</TableCell>
                  <TableCell className="text-right whitespace-nowrap tabular-nums">
                    {formatMoney(p.amountPaise, p.currency)}
                    {p.refundedPaise > 0 && <span className="block text-xs text-muted-foreground">{formatMoney(p.refundedPaise, p.currency)} refunded</span>}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {next && <div className="border-t p-3 text-center"><Button variant="outline" disabled={more} onClick={() => void loadMore()}>{more ? 'Loading…' : 'Show more'}</Button></div>}
      </Card>
    </div>
  );
}
