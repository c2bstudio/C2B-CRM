'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, Ban, Check, RotateCcw, Send, Trash2 } from 'lucide-react';
import { GST_PLACES,
  CURRENCIES, updateInvoiceInput,
  type Contact, type Invoice, type InvoiceStatus, type Project, type UpdateInvoiceInput,
} from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { errorMessage, SavedNote, useSave, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { ContactPicker } from '../../contacts/contact-picker';
import { ItemRows, ItemsTable, rowsToItems, startRows, type Row } from '../../line-items';
import { day, isOverdue, StatusBadge } from '../status';
import { PaymentCard } from '../../payment-card';
import { DocumentCard } from '../../document-card';
import { TaskPanel } from '../../record-parts';
import { LoadingRecord } from '../../loading-parts';

export default function InvoicePage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  return <InvoiceView key={`${me.workspace.id}/${id}`} id={id} />;
}

interface Move { to: InvoiceStatus; label: string; icon: typeof Send; variant: 'default' | 'outline'; confirm?: string }
/** The steps offered from each status; the API allows exactly these. */
const MOVES: Record<InvoiceStatus, Move[]> = {
  draft: [{
    to: 'sent', label: 'Issue invoice', icon: Send, variant: 'default',
    confirm: 'Issue this invoice? It gets the next invoice number, and its items, client and due date can no longer change.',
  }],
  sent: [
    { to: 'paid', label: 'Mark as paid', icon: Check, variant: 'default' },
    { to: 'void', label: 'Void', icon: Ban, variant: 'outline', confirm: 'Void this invoice? It keeps its number but no longer counts as owed. This cannot be undone.' },
  ],
  paid: [{ to: 'sent', label: 'Mark as unpaid', icon: RotateCcw, variant: 'outline' }],
  void: [],
};
const VOID = MOVES.sent[1]!;
/** Payments cover a paid invoice, so it cannot be owed again; once all of that went back, it can be voided. */
const movesOf = (i: Invoice): Move[] => (i.status !== 'paid' || !i.paidPaise ? MOVES[i.status] : i.paidPaise === i.refundedPaise ? [VOID] : i.paidPaise < i.totalPaise ? MOVES.paid : []);

const CHANGED_NOT_LOADED = 'This invoice changed since you opened it, and the latest copy did not load. Load it before making changes.';
const PAID_NOT_LOADED = 'The payments of this invoice changed, and the latest copy did not load. Load it before making changes.';

function InvoiceView({ id }: { id: string }) {
  const { me } = useSession();
  const router = useRouter();
  const canWrite = me.role !== 'viewer';
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clientName, setClientName] = useState<string | null>(null);
  const [projectName, setProjectName] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  /** Bumps when the stored invoice changes, so the editor starts again from it. */
  const [version, setVersion] = useState(0);
  const [notesVersion, setNotesVersion] = useState(0);
  /** The latest copy failed to load after a conflict: nothing is written until it does. */
  const [stale, setStale] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  /** The payments changed while something here was not saved: the latest is loaded after that. */
  const [behind, setBehind] = useState(false);
  /** The number of the refresh that is under way, 0 for none. */
  const refreshingNow = useRef(0);
  /** Bumped by every load of the invoice: an older answer, or an older failure, changes nothing. */
  const loads = useRef(0);
  const [dirty, setDirty] = useState(false);
  const [notesDirty, setNotesDirty] = useState(false);
  useUnloadWarning(dirty || notesDirty);
  /**
   * One write at a time: while a save or status change is in flight, the
   * other controls wait, so the last answer shown is the stored invoice.
   */
  const [saving, setSaving] = useState(false);
  const [sharing, setSharing] = useState(false);
  const here = useRef(true);
  /** Something here is not stored yet; read after a wait, when the values of that render are old. */
  const unsaved = useRef(false);
  unsaved.current = dirty || notesDirty || saving || moving;
  /** A reload that was asked before a save must not bring back what was there then. */
  const shownRevision = useRef(0);
  shownRevision.current = invoice?.revision ?? 0;
  useEffect(() => {
    here.current = true; // again after React's dev-mode remount
    return () => { here.current = false; };
  }, []);

  useEffect(() => {
    let live = true;
    api<Invoice>(`/v1/invoices/${id}`).then(
      (i) => { if (live) setInvoice(i); },
      (err) => {
        if (!live) return;
        if (err instanceof ApiFailure && (err.status === 404 || err.status === 400)) setMissing(true);
        else setError(errorMessage(err));
      },
    );
    return () => { live = false; };
  }, [id]);

  const contactId = invoice?.contactId ?? null;
  useEffect(() => {
    setClientName(null);
    if (!contactId) return;
    let live = true;
    api<Contact>(`/v1/contacts/${contactId}`).then((c) => { if (live) setClientName(c.name); }, () => {});
    return () => { live = false; };
  }, [contactId]);

  const projectId = invoice?.projectId ?? null;
  useEffect(() => {
    setProjectName(null);
    if (!projectId) return;
    let live = true;
    api<Project>(`/v1/projects/${projectId}`).then((p) => { if (live) setProjectName(p.name); }, () => {});
    return () => { live = false; };
  }, [projectId]);

  async function send(body: UpdateInvoiceInput): Promise<Invoice> {
    setSaving(true);
    try {
      return await api<Invoice>(`/v1/invoices/${id}`, { method: 'PATCH', body });
    } finally {
      if (here.current) setSaving(false);
    }
  }
  function stored(i: Invoice) {
    if (!here.current) return;
    setInvoice(i);
    setVersion((n) => n + 1);
    setDirty(false);
  }

  async function move({ to, confirm: question }: Move) {
    if (!invoice || (question && !confirm(question))) return;
    setMoving(true);
    setError(null);
    try {
      // Only for the version on screen: an Issue the user reviewed, not a draft changed since,
      // and a late retry never reads as another step (such as "mark unpaid").
      stored(await api<Invoice>(`/v1/invoices/${invoice.id}`, { method: 'PATCH', body: { status: to, expectedRevision: invoice.revision } }));
    } catch (err) {
      if (!here.current) return;
      if (err instanceof ApiFailure && err.code === 'invoice_changed') {
        // Show what is stored now, so the next choice is made on it.
        // Controls stay locked until it lands. A move needs clean notes, so they reload too.
        await refresh();
      } else {
        setError(errorMessage(err));
      }
    } finally {
      if (here.current) setMoving(false);
    }
  }

  /** Loads the stored invoice over a stale one; until it lands, writes stay locked. */
  async function refresh() {
    // One at a time, so a second answer never lands over edits made after the first.
    // Unless a reload has overtaken that one: then its answer no longer counts.
    if (!invoice || (refreshingNow.current && refreshingNow.current === loads.current)) return;
    setRefreshing(true);
    setStale(true);
    const n = ++loads.current;
    refreshingNow.current = n;
    try {
      const latest = await api<Invoice>(`/v1/invoices/${invoice.id}`);
      if (!here.current || n !== loads.current) return;
      setNotesVersion((n) => n + 1);
      stored(latest);
      setStale(false);
      setError('This invoice changed since you opened it. Here is the latest: check it, then try again.');
    } catch {
      if (here.current && n === loads.current) setError(CHANGED_NOT_LOADED);
    } finally {
      if (refreshingNow.current === n) {
        refreshingNow.current = 0;
        if (here.current) setRefreshing(false);
      }
    }
  }

  /** A payment came in: show what is stored now, or once what is typed here is saved. */
  async function reload() {
    if (unsaved.current) return setBehind(true);
    setBehind(false);
    const n = ++loads.current;
    try {
      const latest = await api<Invoice>(`/v1/invoices/${id}`);
      if (!here.current || n !== loads.current || latest.revision < shownRevision.current) return;
      if (unsaved.current) return setBehind(true); // typed while this loaded
      setNotesVersion((v) => v + 1);
      stored(latest);
      setStale(false);
      // What went wrong with a save stays on the screen.
      setError((e) => (e === CHANGED_NOT_LOADED || e === PAID_NOT_LOADED ? null : e));
    } catch {
      if (!here.current || n !== loads.current) return;
      setStale(true);
      setError(PAID_NOT_LOADED);
    }
  }
  const clean = !dirty && !notesDirty && !saving && !moving;
  useEffect(() => { if (behind && clean) void reload(); }, [behind, clean]); // eslint-disable-line react-hooks/exhaustive-deps -- reload is new each time

  async function remove() {
    if (!invoice || !confirm(`Delete the draft “${invoice.title}”? You can't undo this from here.`)) return;
    setDeleting(true);
    try {
      await api(`/v1/invoices/${invoice.id}`, { method: 'DELETE' });
      if (here.current) router.push('/invoices');
    } catch (err) {
      if (!here.current) return;
      setError(errorMessage(err));
      setDeleting(false);
    }
  }

  const back = <Link href="/invoices" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Invoices</Link>;

  if (missing) {
    return (
      <div className="grid gap-4">
        {back}
        <Card><CardHeader><CardTitle>Invoice not found</CardTitle><CardDescription>It may have been deleted, or it belongs to another workspace.</CardDescription></CardHeader></Card>
      </div>
    );
  }
  if (!invoice) {
    return <div className="grid gap-4">{back}{error ? <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert> : <LoadingRecord />}</div>;
  }

  const editable = canWrite && invoice.status === 'draft';
  const busy = moving || saving || deleting || sharing || stale;
  const row = (label: string, value: ReactNode) => (
    <div className="flex justify-between gap-2"><dt className="text-muted-foreground">{label}</dt><dd className="text-right">{value}</dd></div>
  );
  const when = (at: string | null) => (at ? new Date(at).toLocaleDateString() : null);
  return (
    <div className="grid gap-6">
      {back}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm text-muted-foreground">{invoice.number ?? 'Draft, numbered when issued'}</p>
          <h1 className="truncate text-2xl font-semibold">{invoice.title}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
            <StatusBadge invoice={invoice} />
            {invoice.contactId && (
              <Link href={`/contacts/${invoice.contactId}`} className="text-muted-foreground hover:underline">to {clientName ?? 'the client'}</Link>
            )}
            <span className="font-medium tabular-nums">{formatMoney(invoice.totalPaise, invoice.currency)}</span>
          </div>
        </div>
        {canWrite && movesOf(invoice).length > 0 && (
          <div className="grid justify-items-end gap-1">
            <div className="flex flex-wrap gap-2">
              {movesOf(invoice).map((m) => (
                <Button key={m.to} variant={m.variant} onClick={() => void move(m)} disabled={busy || dirty || notesDirty}><m.icon /> {m.label}</Button>
              ))}
            </div>
            {(dirty || notesDirty) && <p className="text-xs text-muted-foreground">Save your changes first.</p>}
          </div>
        )}
      </header>

      {error && (
        <Alert variant="destructive">
          <AlertTitle>{error}</AlertTitle>
          {stale && !moving && <Button size="sm" variant="outline" className="mt-2 w-fit" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? 'Loading…' : 'Load the latest'}</Button>}
        </Alert>
      )}
      {isOverdue(invoice) && (
        <Alert><AlertTitle>Payment was due on {day(invoice.dueOn!)}.</AlertTitle></Alert>
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_18rem]">
        <div className="grid content-start gap-6">
          {editable
            ? <Editor key={`editor-${version}`} invoice={invoice} disabled={busy} send={send} onDirty={() => setDirty(true)} onSaved={stored} />
            : (
              <Card>
                <CardHeader><CardTitle>Items</CardTitle></CardHeader>
                <CardContent className="@container grid gap-4">
                  <ItemsTable items={invoice.items} currency={invoice.currency} subtotalPaise={invoice.subtotalPaise} taxPaise={invoice.taxPaise} totalPaise={invoice.totalPaise} />
                </CardContent>
              </Card>
            )}
          <Notes key={`notes-${notesVersion}`} invoice={invoice} canWrite={canWrite} locked={busy} send={send} onDirty={setNotesDirty}
            onSaved={(i) => {
              if (!here.current) return;
              // A clean editor shows what Issue will send, so it reloads too; unsaved edits stay.
              if (dirty) setInvoice(i); else stored(i);
            }} />
        </div>

        <div className="grid content-start gap-6">
          {invoice.status !== 'draft' && <PaymentCard key={`payments-${invoice.id}`} invoice={invoice} canWrite={canWrite} onChanged={() => void reload()} />}
          <DocumentCard kind="invoices" id={invoice.id} template={invoice.template} draft={invoice.status === 'draft'} canWrite={canWrite}
            locked={busy} onBusy={(b) => { if (here.current) setSharing(b); }} onLook={(template) => { if (here.current) setInvoice((i) => i && { ...i, template }); }} />
          <Card>
            <CardHeader><CardTitle className="text-base">Record</CardTitle></CardHeader>
            <CardContent>
              <dl className="grid gap-2 text-sm">
                {row('Created', when(invoice.createdAt))}
                {invoice.issuedAt && row('Issued', when(invoice.issuedAt))}
                {invoice.dueOn && row('Due', day(invoice.dueOn))}
                {invoice.paidAt && row('Paid', when(invoice.paidAt))}
                {invoice.voidedAt && row('Voided', when(invoice.voidedAt))}
                {invoice.quoteId && row('From', <Link href={`/proposals/${invoice.quoteId}`} className="hover:underline">the proposal</Link>)}
                {invoice.retainerId && row('Made by', <Link href={`/retainers/${invoice.retainerId}`} className="hover:underline">the retainer</Link>)}
                {invoice.projectId && row('Project', <Link href={`/projects/${invoice.projectId}`} className="hover:underline">{projectName ?? 'Open'}</Link>)}
              </dl>
            </CardContent>
          </Card>
          {canWrite && (invoice.status === 'draft'
            ? (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Delete draft</CardTitle>
                  <CardDescription>Drafts have no number yet, so nothing is skipped.</CardDescription>
                </CardHeader>
                <CardContent>
                  <Button variant="destructive" onClick={() => void remove()} disabled={busy}><Trash2 /> {deleting ? 'Deleting…' : 'Delete'}</Button>
                </CardContent>
              </Card>
            )
            : <p className="text-sm text-muted-foreground">Issued invoices are kept for your records, as GST requires. To cancel one, void it.</p>)}
        </div>
      </div>

      <TaskPanel key={invoice.id} entity="invoice" recordId={invoice.id} canWrite={canWrite} />
    </div>
  );
}

/** Title, client, currency, due date and items, while the invoice is a draft. */
function Editor({ invoice, disabled, send, onDirty, onSaved }: {
  invoice: Invoice; disabled: boolean; send: (body: UpdateInvoiceInput) => Promise<Invoice>; onDirty: () => void; onSaved: (i: Invoice) => void;
}) {
  const { error, busy, done, run } = useSave(updateInvoiceInput);
  const [rowError, setRowError] = useState<string | null>(null);
  const [title, setTitle] = useState(invoice.title);
  const [contactId, setContactId] = useState(invoice.contactId ?? '');
  const [currency, setCurrency] = useState(invoice.currency);
  const [dueOn, setDueOn] = useState(invoice.dueOn ?? '');
  const [placeOfSupply, setPlaceOfSupply] = useState(invoice.placeOfSupply ?? '');
  const [rows, setRows] = useState<Row[]>(() => startRows(invoice.items));
  const change = <T,>(set: (v: T) => void) => (v: T) => { set(v); onDirty(); };

  function save() {
    const { items, error: bad } = rowsToItems(rows);
    setRowError(bad);
    if (!items) return;
    const body = { title, contactId: contactId || null, currency, dueOn: dueOn || null, placeOfSupply: placeOfSupply || null, items };
    void run(body, async (data: UpdateInvoiceInput) => {
      onSaved(await send(data));
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Invoice</CardTitle>
        <CardDescription>A draft: change anything, then issue it. Issuing needs a client and at least one item.</CardDescription>
      </CardHeader>
      <CardContent>
        <form method="post" onSubmit={(e) => { e.preventDefault(); save(); }} noValidate className="grid gap-5">
          <fieldset disabled={disabled || busy} className="@container grid gap-4">
            <Field label="Title" htmlFor="i-title">
              <Input id="i-title" value={title} onChange={(e) => change(setTitle)(e.target.value)} autoComplete="off" />
            </Field>
            <Field label="Client" htmlFor="i-contact">
              <ContactPicker id="i-contact" value={contactId} onChange={change(setContactId)} disabled={disabled || busy} emptyLabel="No client yet" />
            </Field>
            <div className="grid gap-4 @md:grid-cols-[6rem_minmax(0,1fr)]">
              <Field label="Currency" htmlFor="i-currency">
                <NativeSelect id="i-currency" value={currency} onChange={(e) => change(setCurrency)(e.target.value)}>
                  {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
                </NativeSelect>
              </Field>
              <Field label="Due" htmlFor="i-due">
                <Input id="i-due" type="date" value={dueOn} onChange={(e) => change(setDueOn)(e.target.value)} />
              </Field>
            </div>
            <Field label="Place of supply" htmlFor="i-place" hint="Decides CGST and SGST, or IGST. Left automatic, it is where the client's GSTIN or address says.">
              <NativeSelect id="i-place" value={placeOfSupply} onChange={(e) => change(setPlaceOfSupply)(e.target.value)}>
                <option value="">Automatic</option>
                {Object.entries(GST_PLACES).sort((a, b) => a[1].localeCompare(b[1])).map(([code, name]) => <option key={code} value={code}>{name}</option>)}
              </NativeSelect>
            </Field>
          </fieldset>

          <ItemRows rows={rows} setRows={setRows} currency={currency} disabled={disabled || busy} onDirty={onDirty} />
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

/** Notes for the team; they change at any status and are not printed. */
function Notes({ invoice, canWrite, locked, send, onDirty, onSaved }: {
  invoice: Invoice; canWrite: boolean; locked: boolean; send: (body: UpdateInvoiceInput) => Promise<Invoice>;
  onDirty: (dirty: boolean) => void; onSaved: (i: Invoice) => void;
}) {
  const { error, busy, done, run } = useSave(updateInvoiceInput);
  const [notes, setNotes] = useState(invoice.notes ?? '');
  const changed = notes !== (invoice.notes ?? '');
  useEffect(() => { onDirty(changed); }, [changed, onDirty]);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Notes</CardTitle>
        <CardDescription>For your team: reminders sent, what the client said.</CardDescription>
      </CardHeader>
      <CardContent>
        <form method="post" noValidate className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void run({ notes }, async (data: UpdateInvoiceInput) => {
              const saved = await send(data);
              // The server trims notes: show what it stored, so the box is not left "unsaved".
              setNotes(saved.notes ?? '');
              onSaved(saved);
            });
          }}>
          <Textarea aria-label="Notes" value={notes} onChange={(e) => setNotes(e.target.value)} disabled={!canWrite || locked || busy} maxLength={5000} />
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {canWrite && (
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
