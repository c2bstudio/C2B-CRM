'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Pause, Play, SkipForward, Trash2 } from 'lucide-react';
import {
  createRetainerInput, CURRENCIES, GST_PLACES, updateRetainerInput,
  type CreateRetainerInput, type InvoicePage, type Retainer, type UpdateRetainerInput,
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
import { uuidv7 } from '@/lib/uuid';
import { ContactPicker } from '../../contacts/contact-picker';
import { ItemRows, ItemsTable, rowsToItems, startRows, type Row } from '../../line-items';
import { day } from '../../projects/status';
import { RetainerBadge } from '../retainer-badge';

const back = <Link href="/retainers" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Retainers</Link>;

export default function RetainerPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  const canWrite = me.role !== 'viewer';
  if (id !== 'new') return <Existing key={id} id={id} canWrite={canWrite} />;
  return (
    <div className="grid grid-cols-1 gap-6">
      {back}
      <h1 className="text-2xl font-semibold">New retainer</h1>
      {canWrite ? <Editor /> : <p className="text-sm text-muted-foreground">Your role can only look at retainers.</p>}
    </div>
  );
}

function Existing({ id, canWrite }: { id: string; canWrite: boolean }) {
  const router = useRouter();
  const [retainer, setRetainer] = useState<Retainer | null>(null);
  const [error, setError] = useState<{ text: string; gone?: boolean } | null>(null);
  const [version, setVersion] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);

  const gen = useRef(0);
  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const latest = await api<Retainer>(`/v1/retainers/${id}`);
      if (!live.current || g !== gen.current) return;
      setRetainer(latest);
      setVersion((v) => v + 1);
      setDirty(false);
      setError(null);
    } catch (err) {
      if (live.current && g === gen.current) setError({ text: errorMessage(err), gone: err instanceof ApiFailure && err.status === 404 });
    }
  }, [id]);
  useEffect(() => {
    live.current = true;
    void load();
    return () => { live.current = false; };
  }, [load]);

  if (!retainer) {
    return (
      <div className="grid gap-4">
        {back}
        {error
          ? <Alert variant="destructive"><AlertTitle>{error.gone ? 'This retainer was not found. It may have been deleted.' : error.text}</AlertTitle>
            {!error.gone && <Button size="sm" variant="outline" className="mt-2 w-fit" onClick={() => void load()}>Try again</Button>}</Alert>
          : <p className="text-sm text-muted-foreground">Loading…</p>}
      </div>
    );
  }
  const r = retainer;
  const show = (saved: Retainer) => { setRetainer(saved); setVersion((v) => v + 1); setDirty(false); };

  async function act(work: () => Promise<Retainer | null>) {
    setBusy(true);
    setError(null);
    try {
      const saved = await work();
      if (saved && live.current) show(saved);
    } catch (err) {
      if (live.current) setError({ text: errorMessage(err) });
    } finally {
      if (live.current) setBusy(false);
    }
  }
  const pause = (paused: boolean) => act(() => api<Retainer>(`/v1/retainers/${id}`, { method: 'PATCH', body: { paused, expectedRevision: r.revision } }));
  const skip = () => {
    if (confirm(`Skip the invoice of ${day(r.nextOn)}? It will not be made.`)) void act(() => api<Retainer>(`/v1/retainers/${id}/skip`, { method: 'POST', body: { expectedRevision: r.revision } }));
  };
  const remove = () => {
    if (confirm(`Delete the retainer ${r.title}? Its invoices stay, and no more are made.`)) {
      void act(async () => { await api(`/v1/retainers/${id}`, { method: 'DELETE' }); if (live.current) router.push('/retainers'); return null; });
    }
  };

  const every = r.everyMonths === 1 ? 'month' : 'quarter';
  return (
    <div className="grid grid-cols-1 gap-6">
      {back}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="truncate text-2xl font-semibold">{r.title}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
            <RetainerBadge retainer={r} />
            <Link href={`/contacts/${r.contactId}`} className="text-muted-foreground hover:underline">for {r.contactName}</Link>
            <span className="font-medium tabular-nums">{formatMoney(r.totalPaise, r.currency)} a {every}</span>
          </div>
          <p className="mt-2 text-sm text-muted-foreground">
            {r.status === 'active' ? `Next invoice on ${day(r.nextOn)}, ${r.autoIssue ? 'issued by itself' : 'as a draft for you to check'}.`
              : r.status === 'paused' ? 'Paused: no invoices are made. Days that pass meanwhile are not billed later.' : `Ended on ${day(r.endsOn!)}. Change the last day to go on.`}
          </p>
        </div>
        {canWrite && r.status !== 'ended' && (
          <div className="grid justify-items-end gap-1">
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" disabled={busy || dirty} onClick={() => void pause(r.status !== 'paused')}>{r.status === 'paused' ? <><Play /> Resume</> : <><Pause /> Pause</>}</Button>
              {r.status === 'active' && <Button variant="outline" disabled={busy || dirty} onClick={skip}><SkipForward /> Skip next</Button>}
            </div>
            {dirty && <p className="text-xs text-muted-foreground">Save your changes first.</p>}
          </div>
        )}
      </header>
      {r.failing && <Alert variant="destructive"><AlertTitle>The last invoice could not be made. It is tried again within the hour.</AlertTitle></Alert>}
      {error && (
        <Alert variant="destructive">
          <AlertTitle>{error.text}</AlertTitle>
          <Button size="sm" variant="outline" className="mt-2 w-fit" disabled={busy} onClick={() => void act(async () => { await load(); return null; })}>Load the latest</Button>
        </Alert>
      )}
      <Made retainerId={id} />
      {canWrite
        ? <Editor key={version} retainer={r} locked={busy} onDirty={() => setDirty(true)} onSaved={show} />
        : (
          <Card>
            <CardHeader><CardTitle>What each invoice says</CardTitle></CardHeader>
            <CardContent className="@container grid gap-4"><ItemsTable items={r.items} currency={r.currency} subtotalPaise={r.subtotalPaise} taxPaise={r.taxPaise} totalPaise={r.totalPaise} /></CardContent>
          </Card>
        )}
      {canWrite && <Button variant="ghost" className="w-fit" disabled={busy} onClick={remove}><Trash2 /> Delete retainer</Button>}
    </div>
  );
}

/** The latest invoices it made. */
function Made({ retainerId }: { retainerId: string }) {
  const [page, setPage] = useState<InvoicePage | null | 'failed'>(null);
  useEffect(() => {
    let live = true;
    api<InvoicePage>(`/v1/invoices?retainerId=${retainerId}&limit=12`).then((p) => { if (live) setPage(p); }, () => { if (live) setPage('failed'); });
    return () => { live = false; };
  }, [retainerId]);
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Invoices made</CardTitle></CardHeader>
      <CardContent className="text-sm">
        {page === null && <p className="text-muted-foreground">Loading…</p>}
        {page === 'failed' && <p role="alert" className="text-destructive">Could not load its invoices. Reload the page to try again.</p>}
        {page && page !== 'failed' && (page.items.length === 0
          ? <p className="text-muted-foreground">None yet.</p>
          : (
            <ul className="divide-y">
              {page.items.map((i) => (
                <li key={i.id} className="flex items-baseline justify-between gap-4 py-2">
                  <Link href={`/invoices/${i.id}`} className="min-w-0 truncate hover:underline">{i.number ?? 'Draft'} <span className="text-muted-foreground">{new Date(i.createdAt).toLocaleDateString()}</span></Link>
                  <span className="shrink-0 capitalize text-muted-foreground">{i.status === 'sent' ? 'issued' : i.status}</span>
                </li>
              ))}
            </ul>
          ))}
        {page && page !== 'failed' && page.nextCursor && <p className="pt-2 text-muted-foreground">The latest 12. Older ones are in <Link href="/invoices" className="underline underline-offset-2">Invoices</Link>.</p>}
      </CardContent>
    </Card>
  );
}

/** Makes a retainer, or changes one. */
function Editor({ retainer: r, locked = false, onDirty, onSaved }: { retainer?: Retainer; locked?: boolean; onDirty?: () => void; onSaved?: (r: Retainer) => void }) {
  const router = useRouter();
  const [createId] = useState(uuidv7); // the same on every try, so a retry never makes a second one
  const create = useSave(createRetainerInput);
  const update = useSave(updateRetainerInput);
  const { error, busy, done } = r ? update : create;
  const [rowError, setRowError] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[]>(() => startRows(r?.items ?? []));
  const [v, setV] = useState({
    title: r?.title ?? '', contactId: r?.contactId ?? '', currency: r?.currency ?? 'INR', everyMonths: String(r?.everyMonths ?? 1), nextOn: r?.nextOn ?? '', endsOn: r?.endsOn ?? '',
    dueDays: String(r?.dueDays ?? 15), autoIssue: r?.autoIssue ?? false, placeOfSupply: r?.placeOfSupply ?? '', notes: r?.notes ?? '',
  });
  const [touched, setTouched] = useState(false);
  const touch = () => { setTouched(true); onDirty?.(); };
  const set = (patch: Partial<typeof v>) => { setV((x) => ({ ...x, ...patch })); touch(); };
  useUnloadWarning(touched);
  const off = busy || locked;

  function save() {
    const { items, error: bad } = rowsToItems(rows);
    setRowError(bad);
    if (!items) return;
    const body = {
      ...v, items, everyMonths: Number(v.everyMonths), dueDays: v.dueDays.trim() === '' ? NaN : Number(v.dueDays),
      endsOn: v.endsOn || null, placeOfSupply: v.placeOfSupply || null, notes: v.notes || null,
    };
    if (r) {
      void update.run({ ...body, expectedRevision: r.revision }, async (data: UpdateRetainerInput) => {
        const saved = await api<Retainer>(`/v1/retainers/${r.id}`, { method: 'PATCH', body: data });
        setTouched(false);
        onSaved?.(saved);
      });
    } else {
      void create.run({ ...body, id: createId }, async (data: CreateRetainerInput) => {
        await api<Retainer>('/v1/retainers', { method: 'POST', body: data });
        setTouched(false);
        router.replace(`/retainers/${data.id}`);
      });
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>What each invoice says</CardTitle>
        <CardDescription>Changes apply to the invoices still to be made.</CardDescription>
      </CardHeader>
      <CardContent>
        <form method="post" noValidate onSubmit={(e) => { e.preventDefault(); save(); }} className="grid gap-5">
          <fieldset disabled={off} className="grid min-w-0 gap-4">
            <Field label="Title" htmlFor="r-title"><Input id="r-title" autoComplete="off" value={v.title} placeholder="Website care plan" onChange={(e) => set({ title: e.target.value })} /></Field>
            <Field label="Client" htmlFor="r-contact"><ContactPicker id="r-contact" value={v.contactId} onChange={(contactId: string) => set({ contactId })} disabled={off} emptyLabel="Pick the client" /></Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Bill every" htmlFor="r-every">
                <NativeSelect id="r-every" value={v.everyMonths} onChange={(e) => set({ everyMonths: e.target.value })}><option value="1">Month</option><option value="3">Quarter</option></NativeSelect>
              </Field>
              <Field label="Next invoice on" htmlFor="r-next"><Input id="r-next" type="date" value={v.nextOn} onChange={(e) => set({ nextOn: e.target.value })} /></Field>
              <Field label="Last day (optional)" htmlFor="r-end"><Input id="r-end" type="date" value={v.endsOn} onChange={(e) => set({ endsOn: e.target.value })} /></Field>
              <Field label="Days to pay" htmlFor="r-due"><Input id="r-due" inputMode="numeric" value={v.dueDays} onChange={(e) => set({ dueDays: e.target.value })} /></Field>
              <Field label="Currency" htmlFor="r-currency">
                <NativeSelect id="r-currency" value={v.currency} onChange={(e) => set({ currency: e.target.value })}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</NativeSelect>
              </Field>
              <Field label="Place of supply" htmlFor="r-place">
                <NativeSelect id="r-place" value={v.placeOfSupply} onChange={(e) => set({ placeOfSupply: e.target.value })}>
                  <option value="">Automatic</option>
                  {Object.entries(GST_PLACES).sort((a, b) => a[1].localeCompare(b[1])).map(([code, name]) => <option key={code} value={code}>{name}</option>)}
                </NativeSelect>
              </Field>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-brand" checked={v.autoIssue} onChange={(e) => set({ autoIssue: e.target.checked })} />
              <span>Issue each invoice by itself<span className="block text-muted-foreground">It gets its number at once and can no longer be changed. Left off, you get a draft to check.</span></span>
            </label>
          </fieldset>
          <ItemRows rows={rows} setRows={setRows} currency={v.currency} disabled={off} onDirty={touch} />
          <Field label="Notes for your team" htmlFor="r-notes"><Textarea id="r-notes" maxLength={5000} disabled={off} value={v.notes} onChange={(e) => set({ notes: e.target.value })} /></Field>
          {(rowError ?? error) && <p role="alert" className="text-sm text-destructive">{rowError ?? error}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <SavedNote show={done} />
            <Button type="submit" disabled={off}>{busy ? 'Saving…' : r ? 'Save changes' : 'Create retainer'}</Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
