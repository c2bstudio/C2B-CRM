'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Plus, Receipt, Trash2 } from 'lucide-react';
import {
  createExpenseInput, CURRENCIES, EXPENSE_CATEGORIES, updateExpenseInput,
  type CreateExpenseInput, type Expense, type ExpenseCategory, type ExpensePage, type ProjectPage, type UpdateExpenseInput,
} from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { Textarea } from '@c2b/ui/textarea';
import { FilesPanel } from '../files-panel';
import { api } from '@/lib/api';
import { formatMoney, parseMoney } from '@/lib/money';
import { errorMessage, useDirtyGuard, useSave } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { day } from '../projects/status';

const CATEGORY: Record<ExpenseCategory, string> = {
  software: 'Software', advertising: 'Advertising', contractors: 'Contractors', salaries: 'Salaries', travel: 'Travel', rent: 'Rent and office',
  equipment: 'Equipment', fees: 'Bank and legal fees', taxes: 'Taxes', other: 'Other',
};

export default function ExpensesPage() {
  const { me } = useSession();
  return <Expenses key={me.workspace.id} canWrite={me.role !== 'viewer'} />;
}

function Expenses({ canWrite }: { canWrite: boolean }) {
  const [filter, setFilter] = useState({ from: '', to: '', category: '' });
  const [items, setItems] = useState<Expense[] | null>(null);
  const [totals, setTotals] = useState<ExpensePage['totals']>(null);
  const [next, setNext] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Expense | 'new' | null>(null);
  /** Bumped by every new question; older answers are dropped. */
  const gen = useRef(0);
  const query = new URLSearchParams(Object.entries(filter).filter(([, x]) => x)).toString();

  const load = useCallback(async () => {
    const g = ++gen.current;
    setError(null);
    setMore(false);
    setNext(null); // its place in the list may be gone
    try {
      const page = await api<ExpensePage>(`/v1/expenses?${query}`);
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
      const page = await api<ExpensePage>(`/v1/expenses?${query}&cursor=${encodeURIComponent(next)}`);
      if (g === gen.current) { setItems((had) => [...(had ?? []), ...page.items]); setNext(page.nextCursor); }
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    } finally {
      if (g === gen.current) setMore(false);
    }
  }

  const add = <Button onClick={() => setOpen('new')}><Plus /> Add expense</Button>;
  return (
    <div className="grid grid-cols-1 gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Expenses</h1>
          <p className="text-sm text-muted-foreground">What you spend, and the GST you can claim back.</p>
        </div>
        {canWrite && add}
      </header>

      {error && (
        <Alert variant="destructive">
          <AlertTitle>{error}</AlertTitle>
          <Button size="sm" variant="outline" className="mt-2 w-fit" onClick={() => void load()}>Try again</Button>
        </Alert>
      )}

      <Card className="gap-0 py-0">
        <div className="grid gap-3 border-b p-3 sm:grid-cols-3">
          <Field label="From" htmlFor="x-from"><Input id="x-from" type="date" value={filter.from} onChange={(e) => setFilter({ ...filter, from: e.target.value })} /></Field>
          <Field label="To" htmlFor="x-to"><Input id="x-to" type="date" value={filter.to} onChange={(e) => setFilter({ ...filter, to: e.target.value })} /></Field>
          <Field label="Category" htmlFor="x-category">
            <NativeSelect id="x-category" value={filter.category} onChange={(e) => setFilter({ ...filter, category: e.target.value })}>
              <option value="">All</option>
              {EXPENSE_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY[c]}</option>)}
            </NativeSelect>
          </Field>
        </div>
        {totals && totals.length > 0 && (
          <ul aria-label="Totals" className="flex flex-wrap gap-x-6 gap-y-1 border-b px-4 py-3 text-sm">
            {totals.map((t) => (
              <li key={t.currency}><span className="font-semibold tabular-nums">{formatMoney(t.amountPaise, t.currency)}</span>{' '}
                <span className="text-muted-foreground">spent{t.gstPaise > 0 && `, of which ${formatMoney(t.gstPaise, t.currency)} GST`}</span></li>
            ))}
          </ul>
        )}
        {items === null && !error && <p className="p-8 text-center text-sm text-muted-foreground">Loading expenses…</p>}
        {items?.length === 0 && (query
          ? <p className="p-8 text-center text-sm text-muted-foreground">No expenses match.</p>
          : (
            <div className="grid justify-items-center gap-3 p-10 text-center">
              <Receipt className="size-8 text-brand-strong" aria-hidden />
              <div>
                <p className="font-medium">No expenses yet</p>
                <p className="text-sm text-muted-foreground">Add the first one, such as hosting or an ad bill.</p>
              </div>
              {canWrite && add}
            </div>
          ))}
        {items && items.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Expense</TableHead>
                <TableHead className="hidden sm:table-cell">Category</TableHead>
                <TableHead className="hidden md:table-cell">Project</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((e) => (
                <TableRow key={e.id} className="relative">
                  <TableCell className="w-full max-w-0">
                    <button type="button" className="block max-w-full truncate font-medium after:absolute after:inset-0 hover:underline" onClick={() => setOpen(e)}>{e.description}</button>
                    <span className="block truncate text-xs text-muted-foreground">{[day(e.spentOn), e.vendor].filter(Boolean).join(' · ')}</span>
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap sm:table-cell">{CATEGORY[e.category]}</TableCell>
                  <TableCell className="hidden max-w-40 truncate md:table-cell">{e.projectName ?? '—'}</TableCell>
                  <TableCell className="text-right whitespace-nowrap tabular-nums">
                    {formatMoney(e.amountPaise, e.currency)}
                    {e.gstPaise > 0 && <span className="block text-xs text-muted-foreground">GST {formatMoney(e.gstPaise, e.currency)}</span>}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {next && <div className="border-t p-3 text-center"><Button variant="outline" disabled={more} onClick={() => void loadMore()}>{more ? 'Loading…' : 'Show more'}</Button></div>}
      </Card>
      {open && <ExpenseDialog key={open === 'new' ? 'new' : open.id} canWrite={canWrite} expense={open === 'new' ? null : open} onClose={() => setOpen(null)} onChanged={() => { setOpen(null); void load(); }} />}
    </div>
  );
}

const today = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 10); };
const typed = (paise: number) => (paise / 100).toFixed(2);

function ExpenseDialog({ expense: e, canWrite, onClose, onChanged }: { expense: Expense | null; /** Without it the dialog only shows. */ canWrite: boolean; onClose: () => void; onChanged: () => void }) {
  const guard = useDirtyGuard(onClose);
  const [createId] = useState(uuidv7); // the same on every try, so a retry never makes a second one
  const create = useSave(createExpenseInput);
  const update = useSave(updateExpenseInput);
  const { error, busy } = e ? update : create;
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [sending, setSending] = useState(false);
  const [v, setV] = useState({
    spentOn: e?.spentOn ?? today(), category: (e?.category ?? '') as string, description: e?.description ?? '', vendor: e?.vendor ?? '', currency: e?.currency ?? 'INR',
    amount: e ? typed(e.amountPaise) : '', gst: e?.gstPaise ? typed(e.gstPaise) : '', projectId: e?.projectId ?? '', notes: e?.notes ?? '',
  });
  const set = (patch: Partial<typeof v>) => { guard.touch(); setV((x) => ({ ...x, ...patch })); };
  const locked = busy || deleting || sending;

  useEffect(() => {
    let live = true;
    // shortcut: the latest 100 projects, make it a search box when a workspace has more.
    api<ProjectPage>('/v1/projects?limit=100').then((p) => { if (live) setProjects(p.items); }, () => { if (live) setNote('Could not load your projects, so one cannot be picked now.'); });
    return () => { live = false; };
  }, []);

  function submit(ev: FormEvent) {
    ev.preventDefault();
    const { amount, gst, ...rest } = v;
    // An amount that is not one goes on as NaN, so the schema says what is wrong.
    const body = { ...rest, amountPaise: parseMoney(amount) ?? NaN, gstPaise: gst.trim() ? parseMoney(gst) ?? NaN : 0, projectId: v.projectId || null };
    if (e) {
      void update.run({ ...body, expectedRevision: e.revision }, async (data: UpdateExpenseInput) => {
        await api(`/v1/expenses/${e.id}`, { method: 'PATCH', body: data });
        guard.clean();
        onChanged();
      });
    } else {
      void create.run({ ...body, id: createId }, async (data: CreateExpenseInput) => {
        await api('/v1/expenses', { method: 'POST', body: data });
        guard.clean();
        onChanged();
      });
    }
  }

  async function remove() {
    if (!e || !confirm(`Delete the expense ${e.description}?`)) return;
    setDeleting(true);
    setNote(null);
    try {
      await api(`/v1/expenses/${e.id}`, { method: 'DELETE' });
      guard.clean();
      onChanged();
    } catch (err) {
      setNote(errorMessage(err));
      setDeleting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !locked) guard.close(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{!canWrite ? 'Expense' : e ? 'Edit expense' : 'Add expense'}</DialogTitle>
          <DialogDescription>{canWrite ? 'Enter what you paid in full, then how much of it was GST.' : 'You can look at it and open its receipts.'}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <fieldset disabled={locked || !canWrite} className="grid min-w-0 gap-4">
            <Field label="What it was for" htmlFor="e-what"><Input id="e-what" autoComplete="off" maxLength={200} value={v.description} onChange={(x) => set({ description: x.target.value })} /></Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Date" htmlFor="e-date"><Input id="e-date" type="date" value={v.spentOn} onChange={(x) => set({ spentOn: x.target.value })} /></Field>
              <Field label="Category" htmlFor="e-category">
                <NativeSelect id="e-category" value={v.category} onChange={(x) => set({ category: x.target.value })}>
                  <option value="" disabled>Pick one</option>
                  {EXPENSE_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY[c]}</option>)}
                </NativeSelect>
              </Field>
              <Field label="Amount paid" htmlFor="e-amount"><Input id="e-amount" inputMode="decimal" placeholder="0.00" value={v.amount} onChange={(x) => set({ amount: x.target.value })} /></Field>
              <Field label="GST in it (optional)" htmlFor="e-gst"><Input id="e-gst" inputMode="decimal" placeholder="0.00" value={v.gst} onChange={(x) => set({ gst: x.target.value })} /></Field>
              <Field label="Currency" htmlFor="e-currency">
                <NativeSelect id="e-currency" value={v.currency} onChange={(x) => set({ currency: x.target.value })}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</NativeSelect>
              </Field>
              <Field label="Paid to (optional)" htmlFor="e-vendor"><Input id="e-vendor" autoComplete="off" maxLength={200} value={v.vendor} onChange={(x) => set({ vendor: x.target.value })} /></Field>
            </div>
            <Field label="Project (optional)" htmlFor="e-project">
              <NativeSelect id="e-project" value={v.projectId} onChange={(x) => set({ projectId: x.target.value })}>
                <option value="">None</option>
                {e?.projectId && !projects.some((p) => p.id === e.projectId) && <option value={e.projectId}>{e.projectName ?? 'Current project'}</option>}
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </NativeSelect>
            </Field>
            <Field label="Notes (optional)" htmlFor="e-notes"><Textarea id="e-notes" maxLength={5000} value={v.notes} onChange={(x) => set({ notes: x.target.value })} /></Field>
          </fieldset>
          {e && <FilesPanel entity="expense" recordId={e.id} canWrite={canWrite} waiting={busy || deleting} onSending={setSending} />}
          {(error ?? note) && <p role="alert" className="text-sm text-destructive">{error ?? note}</p>}
          <div className="flex flex-wrap justify-between gap-2">
            {e && canWrite ? <Button type="button" variant="ghost" disabled={locked} onClick={() => void remove()}><Trash2 /> {deleting ? 'Deleting…' : 'Delete'}</Button> : <span />}
            <div className="flex gap-2">
              <Button type="button" variant="ghost" disabled={locked} onClick={guard.close}>{canWrite ? 'Cancel' : 'Close'}</Button>
              {canWrite && <Button type="submit" disabled={locked}>{busy ? 'Saving…' : 'Save'}</Button>}
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
