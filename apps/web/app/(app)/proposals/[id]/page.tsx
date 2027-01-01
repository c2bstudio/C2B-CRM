'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, Receipt, RotateCcw, Send, Signature, Trash2, X } from 'lucide-react';
import {
  CURRENCIES, updateQuoteInput,
  type Contact, type Contract, type Invoice, type Quote, type QuoteStatus, type UpdateQuoteInput,
} from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure, create } from '@/lib/api';
import { proposalNumber } from '@/lib/money';
import { errorMessage, SavedNote, useSave, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { ContactPicker } from '../../contacts/contact-picker';
import { isBlank, ItemRows, ItemsTable, rowsToItems, startRows, type Row } from '../../line-items';
import { DraftItems } from '../draft-items';
import { StatusBadge } from '../status';
import { DocumentCard } from '../../document-card';
import { ClientAnswers } from '../../portal-access';
import { TaskPanel } from '../../record-parts';
import { LoadingRecord } from '../../loading-parts';

export default function ProposalPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  return <ProposalView key={`${me.workspace.id}/${id}`} id={id} />;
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
  const [sharing, setSharing] = useState(false);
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
      stored(await api<Quote>(`/v1/quotes/${quote.id}`, { method: 'PATCH', body: { status: to, expectedRevision: quote.revision } }));
    } catch (err) {
      if (err instanceof ApiFailure && err.code === 'stale') await api<Quote>(`/v1/quotes/${quote.id}`).then(stored, () => {});
      if (here.current) setError(errorMessage(err));
    } finally {
      if (here.current) setMoving(false);
    }
  }

  /** Items are being drafted: moving, deleting or saving would lose the answer still on its way. */
  const [drafting, setDrafting] = useState(false);
  useUnloadWarning(dirty || notesDirty || drafting);

  /** Bills the accepted proposal, or opens the invoice it already has. The same id on every try. */
  const invoiceId = useRef(uuidv7());
  async function invoice() {
    if (!quote) return;
    setMoving(true);
    setError(null);
    try {
      const inv = await create<Invoice>('/v1/invoices', { id: invoiceId.current, quoteId: quote.id, quoteRevision: quote.revision });
      if (here.current) router.push(`/invoices/${inv.id}`);
    } catch (err) {
      if (!here.current) return;
      if (err instanceof ApiFailure && err.code === 'stale') await api<Quote>(`/v1/quotes/${quote.id}`).then(stored, () => {});
      if (!here.current) return;
      const existing = err instanceof ApiFailure && err.code === 'quote_invoiced' ? err.details.invoiceId : undefined;
      if (typeof existing === 'string') router.push(`/invoices/${existing}`);
      else setError(errorMessage(err));
      setMoving(false);
    }
  }

  /** A contract filled in from this proposal. The same id on every try. */
  const contractId = useRef(uuidv7());
  async function contract() {
    if (!quote) return;
    setMoving(true);
    setError(null);
    try {
      const made = await create<Contract>('/v1/contracts', { id: contractId.current, quoteId: quote.id, quoteRevision: quote.revision });
      if (here.current) router.push(`/contracts/${made.id}`);
    } catch (err) {
      if (err instanceof ApiFailure && err.code === 'stale') await api<Quote>(`/v1/quotes/${quote.id}`).then(stored, () => {});
      if (!here.current) return;
      setError(errorMessage(err));
      setMoving(false);
    }
  }

  async function remove() {
    if (!quote || !confirm(`Delete ${proposalNumber(quote.number)}? You can't undo this from here.`)) return;
    setDeleting(true);
    try {
      await api(`/v1/quotes/${quote.id}?expectedRevision=${quote.revision}`, { method: 'DELETE' });
      if (here.current) router.push('/proposals');
    } catch (err) {
      // Text not saved yet stays; the message says what happened.
      if (err instanceof ApiFailure && err.code === 'stale' && !dirty && !notesDirty) await api<Quote>(`/v1/quotes/${quote.id}`).then(stored, () => {});
      if (!here.current) return;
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
    return <div className="grid gap-4">{back}{error ? <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert> : <LoadingRecord />}</div>;
  }

  const writing = moving || saving || deleting || sharing; // one at a time, so a late answer never covers a newer one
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
              {quote.status === 'accepted' && (
                <Button onClick={() => void invoice()} disabled={writing || dirty || notesDirty}><Receipt /> Create invoice</Button>
              )}
              {quote.status === 'accepted' && (
                <Button variant="outline" onClick={() => void contract()} disabled={writing || dirty || notesDirty}><Signature /> Make a contract</Button>
              )}
              {MOVES[quote.status].map(({ to, label, icon: Icon, variant }) => (
                <Button key={to} variant={variant} onClick={() => void move(to)} disabled={writing || drafting || dirty || notesDirty}><Icon /> {label}</Button>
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
            ? <Editor key={`editor-${version}`} quote={quote} disabled={writing} send={send} drafting={drafting} onDrafting={setDrafting} onDirty={() => setDirty(true)} onSaved={stored} />
            : <Summary quote={quote} />}
          {/* Saving notes only refreshes the record: unsaved edits in the editor stay. */}
          <Notes quote={quote} canWrite={canWrite} locked={writing} send={send} onDirty={setNotesDirty}
            onSaved={(q) => { if (here.current) setQuote(q); }} />
        </div>

        <div className="grid content-start gap-6">
          <DocumentCard kind="proposals" id={quote.id} sentAt={quote.sentAt} template={quote.template} draft={quote.status === 'draft'} canWrite={canWrite}
            locked={writing} onBusy={(b) => { if (here.current) setSharing(b); }} onLook={(template) => { if (here.current) setQuote((q) => q && { ...q, template }); }} />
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
                <Button variant="destructive" onClick={() => void remove()} disabled={writing || drafting}><Trash2 /> {deleting ? 'Deleting…' : 'Delete'}</Button>
              </CardContent>
            </Card>
          )}
        </div>
      </div>

      <ClientAnswers key={`answers/${quote.id}/${quote.status}`} kind="quotes" id={quote.id} />
      <TaskPanel key={quote.id} entity="quote" recordId={quote.id} canWrite={canWrite} />
    </div>
  );
}

/** The items as sent: read only. */
function Summary({ quote }: { quote: Quote }) {
  return (
    <Card>
      <CardHeader><CardTitle>Items</CardTitle></CardHeader>
      <CardContent className="@container grid gap-4">
        <ItemsTable items={quote.items} currency={quote.currency} subtotalPaise={quote.subtotalPaise} taxPaise={quote.taxPaise} totalPaise={quote.totalPaise} />
      </CardContent>
    </Card>
  );
}

/** Title, client, currency, valid-until and items, while the proposal is a draft. */
function Editor({ quote, disabled, send, drafting, onDrafting, onDirty, onSaved }: {
  quote: Quote; disabled: boolean; send: (body: UpdateQuoteInput) => Promise<Quote>; drafting: boolean; onDrafting: (drafting: boolean) => void; onDirty: () => void; onSaved: (q: Quote) => void;
}) {
  const { error, busy, done, run } = useSave(updateQuoteInput);
  const [rowError, setRowError] = useState<string | null>(null);
  const [title, setTitle] = useState(quote.title);
  const [contactId, setContactId] = useState(quote.contactId ?? '');
  const [currency, setCurrency] = useState(quote.currency);
  const [validUntil, setValidUntil] = useState(quote.validUntil ?? '');
  const [rows, setRows] = useState<Row[]>(() => startRows(quote.items));
  const change = <T,>(set: (v: T) => void) => (v: T) => { set(v); onDirty(); };

  function save() {
    const { items, error: bad } = rowsToItems(rows);
    setRowError(bad);
    if (!items) return;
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
        <form method="post" onSubmit={(e) => { e.preventDefault(); if (!drafting) save(); }} noValidate className="grid gap-5">
          <fieldset disabled={disabled || busy} className="@container grid gap-4">
            <Field label="Title" htmlFor="q-title">
              <Input id="q-title" value={title} onChange={(e) => change(setTitle)(e.target.value)} autoComplete="off" />
            </Field>
            <Field label="Client" htmlFor="q-contact">
              <ContactPicker id="q-contact" value={contactId} onChange={change(setContactId)} disabled={disabled || busy} emptyLabel="No client yet" />
            </Field>
            <div className="grid gap-4 @md:grid-cols-[6rem_minmax(0,1fr)]">
              <Field label="Currency" htmlFor="q-currency">
                <NativeSelect id="q-currency" value={currency} disabled={disabled || busy || drafting} onChange={(e) => change(setCurrency)(e.target.value)}>
                  {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
                </NativeSelect>
              </Field>
              <Field label="Valid until" htmlFor="q-valid">
                <Input id="q-valid" type="date" value={validUntil} onChange={(e) => change(setValidUntil)(e.target.value)} />
              </Field>
            </div>
          </fieldset>

          <DraftItems quoteId={quote.id} currency={quote.currency} disabled={disabled || busy} otherCurrency={currency !== quote.currency} onAsking={onDrafting}
            onItems={(items) => { setRows((rs) => [...rs.filter((r) => !isBlank(r)), ...items]); onDirty(); }} />
          <ItemRows rows={rows} setRows={setRows} currency={currency} disabled={disabled || busy} onDirty={onDirty} />
          {(rowError ?? error) && <p role="alert" className="text-sm text-destructive">{rowError ?? error}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <SavedNote show={done} />
            <Button type="submit" disabled={disabled || busy || drafting}>{busy ? 'Saving…' : 'Save draft'}</Button>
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
  const stored = quote.notes ?? '';
  const [notes, setNotes] = useState(stored);
  const [base, setBase] = useState(stored);
  if (stored !== base) { // someone else's change shows, unless this person has typed
    setBase(stored);
    if (notes === base) setNotes(stored);
  }
  const changed = notes !== stored;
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
            void run({ notes }, async (data: UpdateQuoteInput) => {
              const saved = await send(data);
              // The server trims notes: show what it stored, so the box is not left "unsaved".
              setNotes(saved.notes ?? '');
              onSaved(saved);
            });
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
