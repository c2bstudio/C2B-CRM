'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Check, Plus, RotateCcw, Send, Trash2, X } from 'lucide-react';
import {
  CURRENCIES, GST_RATES_BP, quoteItem, quoteTotals, updateQuoteInput,
  type Contact, type Quote, type QuoteItem, type QuoteStatus, type UpdateQuoteInput,
} from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure } from '@/lib/api';
import { formatMoney, parseMoney, proposalNumber } from '@/lib/money';
import { errorMessage, SavedNote, useSave } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { ContactPicker } from '../../contacts/contact-picker';
import { StatusBadge } from '../status';

export default function ProposalPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  return <ProposalView key={`${me.workspace.id}/${id}`} id={id} />;
}

/** A line as typed: text until saved, so half-typed numbers are not lost. */
interface Row { key: string; description: string; qty: string; price: string; taxRateBp: number }
const toRow = (i: QuoteItem): Row => ({ key: uuidv7(), description: i.description, qty: String(i.qty), price: (i.unitPaise / 100).toFixed(2), taxRateBp: i.taxRateBp });
const emptyRow = (): Row => ({ key: uuidv7(), description: '', qty: '1', price: '', taxRateBp: 1800 });
/** The row as an item, or null while it is not a valid one (the same check the API makes). */
function toItem(r: Row): QuoteItem | null {
  const unitPaise = parseMoney(r.price);
  if (unitPaise === null) return null;
  const parsed = quoteItem.safeParse({ description: r.description, qty: Number(r.qty), unitPaise, taxRateBp: r.taxRateBp });
  return parsed.success ? parsed.data : null;
}

/** The steps offered from each status. */
const MOVES: Record<QuoteStatus, { to: QuoteStatus; label: string; icon: typeof Send; variant: 'default' | 'outline' }[]> = {
  draft: [{ to: 'sent', label: 'Mark as sent', icon: Send, variant: 'default' }],
  sent: [
    { to: 'accepted', label: 'Accepted', icon: Check, variant: 'default' },
    { to: 'declined', label: 'Declined', icon: X, variant: 'outline' },
    { to: 'draft', label: 'Back to draft', icon: RotateCcw, variant: 'outline' },
  ],
  accepted: [{ to: 'draft', label: 'Reopen as draft', icon: RotateCcw, variant: 'outline' }],
  declined: [{ to: 'draft', label: 'Reopen as draft', icon: RotateCcw, variant: 'outline' }],
};

function ProposalView({ id }: { id: string }) {
  const { me } = useSession();
  const router = useRouter();
  const canWrite = me.role !== 'viewer';
  const [quote, setQuote] = useState<Quote | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clientName, setClientName] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  /** Bumps when the stored proposal changes, so the editors start again from it. */
  const [version, setVersion] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [notesDirty, setNotesDirty] = useState(false);
  /**
   * One write at a time: while a save or status change is in flight, the
   * other controls wait. Answers then arrive in the order the writes commit,
   * so the last one shown is the stored one.
   */
  const [saving, setSaving] = useState(false);
  const here = useRef(true);
  useEffect(() => {
    here.current = true; // again after React's dev-mode remount
    return () => { here.current = false; };
  }, []);

  useEffect(() => {
    let live = true;
    api<Quote>(`/v1/quotes/${id}`).then(
      (q) => { if (live) setQuote(q); },
      (err) => {
        if (!live) return;
        if (err instanceof ApiFailure && (err.status === 404 || err.status === 400)) setMissing(true);
        else setError(errorMessage(err));
      },
    );
    return () => { live = false; };
  }, [id]);

  const contactId = quote?.contactId ?? null;
  useEffect(() => {
    setClientName(null);
    if (!contactId) return;
    let live = true;
    api<Contact>(`/v1/contacts/${contactId}`).then((c) => { if (live) setClientName(c.name); }, () => {});
    return () => { live = false; };
  }, [contactId]);

  async function send(body: UpdateQuoteInput): Promise<Quote> {
    setSaving(true);
    try {
      return await api<Quote>(`/v1/quotes/${id}`, { method: 'PATCH', body });
    } finally {
      if (here.current) setSaving(false);
    }
  }
  function stored(q: Quote) {
    if (!here.current) return;
    setQuote(q);
    setVersion((n) => n + 1);
    setDirty(false);
  }

  async function move(to: QuoteStatus) {
    if (!quote) return;
    setMoving(true);
    setError(null);
    try {
      stored(await api<Quote>(`/v1/quotes/${quote.id}`, { method: 'PATCH', body: { status: to } }));
    } catch (err) {
      if (here.current) setError(errorMessage(err));
    } finally {
      if (here.current) setMoving(false);
    }
  }

  async function remove() {
    if (!quote || !confirm(`Delete ${proposalNumber(quote.number)}? You can't undo this from here.`)) return;
    setDeleting(true);
    try {
      await api(`/v1/quotes/${quote.id}`, { method: 'DELETE' });
      if (here.current) router.push('/proposals');
    } catch (err) {
      setError(errorMessage(err));
      setDeleting(false);
    }
  }

  const back = <Link href="/proposals" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Proposals</Link>;

  if (missing) {
    return (
      <div className="grid gap-4">
        {back}
        <Card><CardHeader><CardTitle>Proposal not found</CardTitle><CardDescription>It may have been deleted, or it belongs to another workspace.</CardDescription></CardHeader></Card>
      </div>
    );
  }
  if (!quote) {
    return <div className="grid gap-4">{back}{error ? <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert> : <p className="text-sm text-muted-foreground">Loading…</p>}</div>;
  }

  const editable = canWrite && quote.status === 'draft';
  const when = (label: string, at: string | null) => at && (
    <div className="flex justify-between gap-2"><dt className="text-muted-foreground">{label}</dt><dd>{new Date(at).toLocaleDateString()}</dd></div>
  );
  return (
    <div className="grid gap-6">
      {back}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm text-muted-foreground">{proposalNumber(quote.number)}</p>
          <h1 className="truncate text-2xl font-semibold">{quote.title}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
            <StatusBadge status={quote.status} />
            {quote.contactId && (
              <Link href={`/contacts/${quote.contactId}`} className="text-muted-foreground hover:underline">for {clientName ?? 'the client'}</Link>
            )}
          </div>
        </div>
        {canWrite && (
          <div className="grid justify-items-end gap-1">
            <div className="flex flex-wrap gap-2">
              {MOVES[quote.status].map(({ to, label, icon: Icon, variant }) => (
                <Button key={to} variant={variant} onClick={() => void move(to)} disabled={moving || saving || dirty || notesDirty}><Icon /> {label}</Button>
              ))}
            </div>
            {(dirty || notesDirty) && <p className="text-xs text-muted-foreground">Save your changes first.</p>}
          </div>
        )}
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}

      <div className="grid gap-6 lg:grid-cols-[1fr_18rem]">
        <div className="grid content-start gap-6">
          {editable
            ? <Editor key={version} quote={quote} disabled={moving || saving} send={send} onDirty={() => setDirty(true)} onSaved={stored} />
            : <Summary quote={quote} />}
          {/* Saving notes only refreshes the record: unsaved edits in the editor stay. */}
          <Notes quote={quote} canWrite={canWrite} locked={moving || saving} send={send} onDirty={setNotesDirty}
            onSaved={(q) => { if (here.current) setQuote(q); }} />
        </div>

        <div className="grid content-start gap-6">
          <Card>
            <CardHeader><CardTitle className="text-base">Record</CardTitle></CardHeader>
            <CardContent>
              <dl className="grid gap-2 text-sm">
                {when('Created', quote.createdAt)}
                {quote.validUntil && <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Valid until</dt><dd>{new Date(`${quote.validUntil}T00:00:00`).toLocaleDateString()}</dd></div>}
                {when('Sent', quote.sentAt)}
                {when('Accepted', quote.acceptedAt)}
                {when('Declined', quote.declinedAt)}
              </dl>
            </CardContent>
          </Card>
          {!editable && canWrite && (
            <p className="text-sm text-muted-foreground">To change the items or price, move the proposal back to draft.</p>
          )}
          {canWrite && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Delete proposal</CardTitle>
                <CardDescription>Removes it from this workspace. Its number is not used again.</CardDescription>
              </CardHeader>
              <CardContent>
                <Button variant="destructive" onClick={() => void remove()} disabled={deleting}><Trash2 /> {deleting ? 'Deleting…' : 'Delete'}</Button>
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

function Totals({ subtotal, tax, total, currency }: { subtotal: number; tax: number; total: number; currency: string }) {
  return (
    <dl className="ml-auto grid w-full max-w-xs gap-1 text-sm">
      <div className="flex justify-between"><dt className="text-muted-foreground">Subtotal</dt><dd className="tabular-nums">{formatMoney(subtotal, currency)}</dd></div>
      <div className="flex justify-between"><dt className="text-muted-foreground">Tax</dt><dd className="tabular-nums">{formatMoney(tax, currency)}</dd></div>
      <div className="flex justify-between border-t pt-1 text-base font-semibold"><dt>Total</dt><dd className="tabular-nums">{formatMoney(total, currency)}</dd></div>
    </dl>
  );
}

/** The items as sent: read only. */
function Summary({ quote }: { quote: Quote }) {
  const { lines } = quoteTotals(quote.items);
  return (
    <Card>
      <CardHeader><CardTitle>Items</CardTitle></CardHeader>
      <CardContent className="@container grid gap-4">
        {quote.items.length === 0
          ? <p className="text-sm text-muted-foreground">No items.</p>
          : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Item</TableHead>
                  <TableHead className="text-right">Qty</TableHead>
                  <TableHead className="hidden text-right @lg:table-cell">Price</TableHead>
                  <TableHead className="hidden text-right @lg:table-cell">Tax</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {quote.items.map((i, n) => (
                  <TableRow key={n}>
                    <TableCell className="whitespace-normal">{i.description}</TableCell>
                    <TableCell className="text-right tabular-nums">{i.qty}</TableCell>
                    <TableCell className="hidden text-right tabular-nums @lg:table-cell">{formatMoney(i.unitPaise, quote.currency)}</TableCell>
                    <TableCell className="hidden text-right tabular-nums @lg:table-cell">{i.taxRateBp / 100}%</TableCell>
                    <TableCell className="text-right tabular-nums">{formatMoney(lines[n]!.amountPaise, quote.currency)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        <Totals subtotal={quote.subtotalPaise} tax={quote.taxPaise} total={quote.totalPaise} currency={quote.currency} />
      </CardContent>
    </Card>
  );
}

/** Title, client, currency, valid-until and items, while the proposal is a draft. */
function Editor({ quote, disabled, send, onDirty, onSaved }: {
  quote: Quote; disabled: boolean; send: (body: UpdateQuoteInput) => Promise<Quote>; onDirty: () => void; onSaved: (q: Quote) => void;
}) {
  const { error, busy, done, run } = useSave(updateQuoteInput);
  const [rowError, setRowError] = useState<string | null>(null);
  const [title, setTitle] = useState(quote.title);
  const [contactId, setContactId] = useState(quote.contactId ?? '');
  const [currency, setCurrency] = useState(quote.currency);
  const [validUntil, setValidUntil] = useState(quote.validUntil ?? '');
  const [rows, setRows] = useState<Row[]>(() => (quote.items.length ? quote.items.map(toRow) : [emptyRow()]));
  const change = <T,>(set: (v: T) => void) => (v: T) => { set(v); onDirty(); };
  const setRow = (key: string, patch: Partial<Row>) => { setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r))); onDirty(); };

  const preview = useMemo(() => quoteTotals(rows.map(toItem).map((i) => i ?? { description: '', qty: 0, unitPaise: 0, taxRateBp: 0 })), [rows]);

  function save() {
    // Blank rows are dropped; a row that is filled in but not valid stops the save.
    const filled = rows.filter((r) => r.description.trim() || r.price.trim());
    const items = filled.map(toItem);
    const bad = items.findIndex((i) => i === null);
    setRowError(bad >= 0
      ? `Item ${rows.indexOf(filled[bad]!) + 1} needs a description, a quantity from 0.01 (2 decimals at most) and a price like 1499.50.`
      : null);
    if (bad >= 0) return;
    const body = { title, contactId: contactId || null, currency, validUntil: validUntil || null, items };
    void run(body, async (data: UpdateQuoteInput) => {
      onSaved(await send(data));
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Proposal</CardTitle>
        <CardDescription>A draft: change anything, then mark it as sent.</CardDescription>
      </CardHeader>
      <CardContent>
        <form method="post" onSubmit={(e) => { e.preventDefault(); save(); }} noValidate className="grid gap-5">
          <fieldset disabled={disabled || busy} className="@container grid gap-4">
            <Field label="Title" htmlFor="q-title">
              <Input id="q-title" value={title} onChange={(e) => change(setTitle)(e.target.value)} autoComplete="off" />
            </Field>
            <Field label="Client" htmlFor="q-contact">
              <ContactPicker id="q-contact" value={contactId} onChange={change(setContactId)} disabled={disabled || busy} emptyLabel="No client yet" />
            </Field>
            <div className="grid gap-4 @md:grid-cols-[6rem_minmax(0,1fr)]">
              <Field label="Currency" htmlFor="q-currency">
                <NativeSelect id="q-currency" value={currency} onChange={(e) => change(setCurrency)(e.target.value)}>
                  {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
                </NativeSelect>
              </Field>
              <Field label="Valid until" htmlFor="q-valid">
                <Input id="q-valid" type="date" value={validUntil} onChange={(e) => change(setValidUntil)(e.target.value)} />
              </Field>
            </div>
          </fieldset>

          {/* Rows lay out by the card's width (a container query), not the window's. */}
          <fieldset disabled={disabled || busy} className="@container grid gap-2">
            <legend className="mb-2 text-sm font-medium">Items</legend>
            <div className="hidden grid-cols-[1fr_4.5rem_7rem_6rem_6.5rem_2rem] gap-2 px-1 text-xs text-muted-foreground @2xl:grid">
              <span>Description</span><span>Qty</span><span>Price</span><span>Tax</span><span className="text-right">Amount</span><span />
            </div>
            {rows.map((r, n) => (
              <div key={r.key} className="grid grid-cols-[4.5rem_minmax(0,1fr)_5.5rem_2.25rem] items-center gap-2 rounded-md border p-2 @2xl:grid-cols-[minmax(0,1fr)_4.5rem_7rem_6rem_6.5rem_2rem] @2xl:border-0 @2xl:p-0">
                <Input aria-label={`Item ${n + 1} description`} className="col-span-4 @2xl:col-span-1" value={r.description}
                  onChange={(e) => setRow(r.key, { description: e.target.value })} placeholder="What you will deliver" />
                <Input aria-label={`Item ${n + 1} quantity`} inputMode="decimal" value={r.qty} onChange={(e) => setRow(r.key, { qty: e.target.value })} />
                <Input aria-label={`Item ${n + 1} price`} inputMode="decimal" value={r.price} onChange={(e) => setRow(r.key, { price: e.target.value })} placeholder="0.00" />
                <NativeSelect aria-label={`Item ${n + 1} tax`} value={r.taxRateBp} onChange={(e) => setRow(r.key, { taxRateBp: Number(e.target.value) })}>
                  {[...new Set([...GST_RATES_BP, r.taxRateBp])].map((bp) => <option key={bp} value={bp}>{bp / 100}%</option>)}
                </NativeSelect>
                <span className="order-last col-span-4 text-right text-sm tabular-nums @2xl:order-none @2xl:col-span-1">{formatMoney(preview.lines[n]!.amountPaise, currency)}</span>
                <Button type="button" variant="ghost" size="icon" aria-label={`Remove item ${n + 1}`}
                  onClick={() => { setRows((rs) => (rs.length > 1 ? rs.filter((x) => x.key !== r.key) : [emptyRow()])); onDirty(); }}>
                  <Trash2 />
                </Button>
              </div>
            ))}
            <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => setRows((rs) => [...rs, emptyRow()])}>
              <Plus /> Add item
            </Button>
          </fieldset>

          <Totals subtotal={preview.subtotalPaise} tax={preview.taxPaise} total={preview.totalPaise} currency={currency} />
          {(rowError ?? error) && <p role="alert" className="text-sm text-destructive">{rowError ?? error}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <SavedNote show={done} />
            <Button type="submit" disabled={disabled || busy}>{busy ? 'Saving…' : 'Save draft'}</Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

/** Notes for the team; they change at any status. */
function Notes({ quote, canWrite, locked, send, onDirty, onSaved }: {
  quote: Quote; canWrite: boolean; locked: boolean; send: (body: UpdateQuoteInput) => Promise<Quote>;
  onDirty: (dirty: boolean) => void; onSaved: (q: Quote) => void;
}) {
  const { error, busy, done, run } = useSave(updateQuoteInput);
  const [notes, setNotes] = useState(quote.notes ?? '');
  const changed = notes !== (quote.notes ?? '');
  useEffect(() => { onDirty(changed); }, [changed, onDirty]);
  const disabled = !canWrite;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Notes</CardTitle>
        <CardDescription>For your team: follow-ups, what the client said.</CardDescription>
      </CardHeader>
      <CardContent>
        <form method="post" noValidate className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void run({ notes }, async (data: UpdateQuoteInput) => onSaved(await send(data)));
          }}>
          <Textarea aria-label="Notes" value={notes} onChange={(e) => setNotes(e.target.value)} disabled={disabled || locked || busy} maxLength={5000} />
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {!disabled && (
            <div className="flex items-center justify-end gap-2">
              <SavedNote show={done} />
              <Button type="submit" variant="outline" disabled={locked || busy || !changed}>{busy ? 'Saving…' : 'Save notes'}</Button>
            </div>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
