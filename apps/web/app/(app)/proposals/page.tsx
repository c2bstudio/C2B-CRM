'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FileSignature, Plus, Search } from 'lucide-react';
import { createQuoteInput, quoteStatus, type Contact, type CreateQuoteInput, type Quote, type QuotePage, type QuoteStatus } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api, create } from '@/lib/api';
import { formatMoney, proposalNumber } from '@/lib/money';
import { errorMessage, useSave } from '@/lib/save';
import { useSession } from '@/lib/session';
import { useCreateId, uuidv7 } from '@/lib/uuid';
import { ContactPicker } from '../contacts/contact-picker';
import { STATUS_LABEL, StatusBadge } from './status';

export default function ProposalsPage() {
  const { me } = useSession();
  // ?for=<contact>: start one for them, from the progress line on their page.
  return <Proposals key={me.workspace.id} startFor={useSearchParams().get('for') ?? ''} />;
}

function Proposals({ startFor }: { startFor: string }) {
  const { me } = useSession();
  const canWrite = me.role !== 'viewer';
  const [query, setQuery] = useState('');
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<QuoteStatus | ''>('');
  const [items, setItems] = useState<Quote[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Client names by contact id, fetched for the proposals shown. */
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const asked = useRef(new Set<string>());
  const createId = useCreateId();
  const [adding, setAdding] = useState<string | null>(() => (startFor && canWrite ? uuidv7() : null));
  const [client, setClient] = useState(startFor);
  const close = () => { setAdding(null); setClient(''); };
  /** Bumped when a draft is made after its dialog was closed, so the list shows it. */
  const [reload, setReload] = useState(0); // the new proposal's id while the dialog is open
  /** Bumped by every new search and filter; older answers are dropped. */
  const gen = useRef(0);

  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  const params = (cursor?: string) =>
    new URLSearchParams({ limit: '50', ...(q && { q }), ...(status && { status }), ...(cursor && { cursor }) });

  useEffect(() => {
    const g = ++gen.current;
    // The rows shown belong to the old search; never leave them under the new one.
    setItems(null);
    setNext(null);
    setMore(false);
    api<QuotePage>(`/v1/quotes?${params()}`).then(
      (page) => { if (g === gen.current) { setItems(page.items); setNext(page.nextCursor); setError(null); } },
      (err) => { if (g === gen.current) setError(errorMessage(err)); },
    );
    // params() reads q and status, both listed here; reload asks again.
  }, [q, status, reload]);

  // Each client is looked up once, by id, so any contact shows by name, not only recent ones.
  useEffect(() => {
    const ids = [...new Set((items ?? []).map((p) => p.contactId).filter((c): c is string => !!c && !asked.current.has(c)))];
    for (const id of ids) {
      asked.current.add(id);
      api<Contact>(`/v1/contacts/${id}`).then((c) => setNames((m) => new Map(m).set(id, c.name)), () => {});
    }
  }, [items]);

  async function loadMore() {
    if (!next) return;
    const g = gen.current;
    setMore(true);
    try {
      const page = await api<QuotePage>(`/v1/quotes?${params(next)}`);
      if (g !== gen.current) return;
      setItems((list) => [...(list ?? []), ...page.items]);
      setNext(page.nextCursor);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    } finally {
      if (g === gen.current) setMore(false);
    }
  }

  const filtered = q !== '' || status !== '';
  return (
    <div className="grid gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Proposals</h1>
          <p className="text-sm text-muted-foreground">Priced offers to your clients, from draft to accepted.</p>
        </div>
        {canWrite && <Button onClick={() => setAdding(createId.next())}><Plus /> New proposal</Button>}
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}

      <Card className="gap-0 py-0">
        <div className="grid gap-3 border-b p-3">
          <div className="flex items-center gap-2">
            <Search className="size-4 text-muted-foreground" aria-hidden />
            <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by title or number, like P-0012"
              aria-label="Search proposals" className="h-8" />
          </div>
          <div role="group" aria-label="Filter by status" className="flex flex-wrap gap-1.5">
            {(['', ...quoteStatus.options] as const).map((s) => (
              <Button key={s || 'all'} size="sm" variant={status === s ? 'default' : 'outline'} aria-pressed={status === s} onClick={() => setStatus(s)}>
                {s ? STATUS_LABEL[s] : 'All'}
              </Button>
            ))}
          </div>
        </div>

        {items === null && !error && <p className="p-8 text-center text-sm text-muted-foreground">Loading proposals…</p>}

        {items?.length === 0 && (
          filtered
            ? <p className="p-8 text-center text-sm text-muted-foreground">No proposals match{q && <> “{q}”</>}{status && <> in {STATUS_LABEL[status]}</>}.</p>
            : (
              <div className="grid justify-items-center gap-3 p-10 text-center">
                <span className="grid size-12 place-items-center rounded-full bg-brand/10 text-brand-strong"><FileSignature className="size-6" aria-hidden /></span>
                <div>
                  <p className="font-medium">No proposals yet</p>
                  <p className="text-sm text-muted-foreground">Price up the work, send it, and track the answer here.</p>
                </div>
                {canWrite && <Button onClick={() => setAdding(createId.next())}><Plus /> Write your first proposal</Button>}
              </div>
            )
        )}

        {items && items.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Proposal</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="hidden md:table-cell">Client</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead className="hidden sm:table-cell">Created</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((p) => (
                <TableRow key={p.id} className="relative">
                  <TableCell>
                    <div className="min-w-0">
                      <Link href={`/proposals/${p.id}`} className="block truncate font-medium after:absolute after:inset-0 hover:underline">{p.title}</Link>
                      <div className="text-xs text-muted-foreground">{proposalNumber(p.number)}</div>
                    </div>
                  </TableCell>
                  <TableCell><StatusBadge status={p.status} /></TableCell>
                  <TableCell className="hidden text-sm md:table-cell">
                    {p.contactId ? (names.get(p.contactId) ?? 'Client') : <span className="text-muted-foreground">—</span>}
                  </TableCell>
                  <TableCell className="text-right text-sm font-medium tabular-nums">{formatMoney(p.totalPaise, p.currency)}</TableCell>
                  <TableCell className="hidden text-sm text-muted-foreground sm:table-cell">{new Date(p.createdAt).toLocaleDateString()}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

        {next && (
          <div className="border-t p-3 text-center">
            <Button variant="outline" onClick={() => void loadMore()} disabled={more}>{more ? 'Loading…' : 'Show more'}</Button>
          </div>
        )}
      </Card>

      <Dialog open={adding !== null} onOpenChange={(open) => { if (!open) close(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New proposal</DialogTitle>
            <DialogDescription>Start with a title and the client; add the items on the next screen.</DialogDescription>
          </DialogHeader>
          {adding && <NewProposal id={adding} createId={createId} client={client} onCancel={close} onMadeAfterClose={() => setReload((r) => r + 1)} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Makes a draft and opens it. The same id on every try: a retry finds the draft already made. */
function NewProposal({ id, client, createId, onCancel, onMadeAfterClose }: {
  id: string; client: string; createId: ReturnType<typeof useCreateId>; onCancel: () => void; onMadeAfterClose: () => void;
}) {
  const router = useRouter();
  const { error, busy, run } = useSave(createQuoteInput);
  const [earlier, setEarlier] = useState<Quote | null>(null);
  const [contactId, setContactId] = useState(client);
  /** False once the dialog closes: a create that finishes later refreshes the list instead of opening the draft. */
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    void run({ id, title: f.get('title'), contactId: contactId || null }, async (data: CreateQuoteInput) => {
      createId.sending(id);
      const made = await create<Quote>('/v1/quotes', data);
      createId.made(id);
      // This id was used by an earlier try whose answer was lost: that draft exists, with its own details.
      if (open.current && (made.title !== data.title || made.contactId !== (data.contactId ?? null))) { setEarlier(made); return; }
      if (open.current) router.push(`/proposals/${id}`);
      else onMadeAfterClose();
    });
  }

  return (
    <form method="post" onSubmit={submit} noValidate className="grid gap-4">
      <fieldset disabled={busy} className="grid gap-4">
        <Field label="Title" htmlFor="new-title">
          <Input id="new-title" name="title" required autoComplete="off" placeholder="Website redesign" />
        </Field>
        <Field label="Client" htmlFor="new-contact" hint="Who the proposal is for">
          <ContactPicker id="new-contact" value={contactId} onChange={setContactId} disabled={busy} emptyLabel="Choose later" />
        </Field>
      </fieldset>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {earlier && (
        <p role="status" className="text-sm">
          A draft proposal from an earlier try, “{earlier.title}”, was already saved. <Link href={`/proposals/${earlier.id}`} className="font-medium underline">Open it</Link>, or cancel and start a new one.
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create draft'}</Button>
      </div>
    </form>
  );
}
