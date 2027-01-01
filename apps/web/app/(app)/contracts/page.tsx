'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Signature, Plus, Search } from 'lucide-react';
import { contractStatus, createContractInput, type Contract, type ContractPage, type ContractStatus, type CreateContractInput } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api, create } from '@/lib/api';
import { useDirtyGuard, useSave } from '@/lib/save';
import { useSession } from '@/lib/session';
import { useStartFor } from '@/lib/start-for';
import { useCreateId, uuidv7 } from '@/lib/uuid';
import { usePages, useSearch } from '@/lib/list';
import { ContactPicker } from '../contacts/contact-picker';
import { STATUS_LABEL, StatusBadge } from './status';
import { LoadingRows } from '../loading-parts';

export default function ContractsPage() {
  const { me } = useSession();
  return <Contracts key={me.workspace.id} />;
}

function Contracts() {
  const startFor = useStartFor();
  const { me } = useSession();
  const canWrite = me.role !== 'viewer';
  const { query, setQuery, q } = useSearch();
  const [status, setStatus] = useState<ContractStatus | ''>('');
  const { items, next, error, loading, reload, retry, showMore } = usePages<ContractPage>(`/v1/contracts?${new URLSearchParams({ limit: '50', ...(q && { q }), ...(status && { status }) })}`);
  const createId = useCreateId();
  const [adding, setAdding] = useState<string | null>(() => (startFor && canWrite ? uuidv7() : null));
  const [client, setClient] = useState(startFor);
  const guard = useDirtyGuard(() => { guard.clean(); setAdding(null); setClient(''); });

  const filtered = q !== '' || status !== '';
  return (
    <div className="grid gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Contracts</h1>
          <p className="text-sm text-muted-foreground">Agreements your clients read and sign in their portal.</p>
        </div>
        {canWrite && <Button onClick={() => setAdding(createId.next())}><Plus /> New contract</Button>}
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle><Button size="sm" variant="outline" className="mt-2 w-fit" onClick={retry}>Try again</Button></Alert>}

      <Card className="gap-0 py-0">
        <div className="grid gap-3 border-b p-3">
          <div className="flex items-center gap-2">
            <Search className="size-4 text-muted-foreground" aria-hidden />
            <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by title or number, like C-0012"
              aria-label="Search contracts" className="h-8" />
          </div>
          <div role="group" aria-label="Filter by status" className="flex flex-wrap gap-1.5">
            {(['', ...contractStatus.options] as const).map((s) => (
              <Button key={s || 'all'} size="sm" variant={status === s ? 'default' : 'outline'} aria-pressed={status === s} onClick={() => setStatus(s)}>
                {s ? STATUS_LABEL[s] : 'All'}
              </Button>
            ))}
          </div>
        </div>

        {items === null && !error && <LoadingRows label="Loading contracts…" />}

        {items?.length === 0 && (
          filtered
            ? <p className="p-8 text-center text-sm text-muted-foreground">No contracts match{q && <> “{q}”</>}{status && <> in {STATUS_LABEL[status]}</>}.</p>
            : (
              <div className="grid justify-items-center gap-3 p-10 text-center">
                <span className="grid size-12 place-items-center rounded-full bg-brand/10 text-brand-strong"><Signature className="size-6" aria-hidden /></span>
                <div>
                  <p className="font-medium">No contracts yet</p>
                  <p className="text-sm text-muted-foreground">Start from our wording or your own, then send it to be signed online.</p>
                </div>
                {canWrite && <Button onClick={() => setAdding(createId.next())}><Plus /> Write your first contract</Button>}
              </div>
            )
        )}

        {items && items.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Contract</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="hidden md:table-cell">Client</TableHead>
                <TableHead className="hidden sm:table-cell">Created</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((p) => (
                <TableRow key={p.id} className="relative">
                  <TableCell>
                    <div className="min-w-0">
                      <Link href={`/contracts/${p.id}`} className="block truncate font-medium after:absolute after:inset-0 hover:underline">{p.title}</Link>
                      <div className="text-xs text-muted-foreground">{p.number}</div>
                    </div>
                  </TableCell>
                  <TableCell><StatusBadge status={p.status} /></TableCell>
                  <TableCell className="hidden text-sm md:table-cell">
                    {p.contactName ?? <span className="text-muted-foreground">None</span>}
                  </TableCell>
                  <TableCell className="hidden text-sm text-muted-foreground sm:table-cell">{new Date(p.createdAt).toLocaleDateString()}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

        {next && (
          <div className="border-t p-3 text-center">
            <Button variant="outline" onClick={showMore} disabled={loading}>{loading ? 'Loading…' : 'Show more'}</Button>
          </div>
        )}
      </Card>

      <Dialog open={adding !== null} onOpenChange={(open) => { if (!open) guard.close(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New contract</DialogTitle>
            <DialogDescription>Start with a title and the client. To fill in the work and price too, open an accepted proposal and choose Make a contract.</DialogDescription>
          </DialogHeader>
          {adding && <NewContract id={adding} createId={createId} client={client} guard={guard} onMadeAfterClose={reload} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Makes a draft and opens it. The same id on every try: a retry finds the draft already made. */
function NewContract({ id, client, createId, guard, onMadeAfterClose }: {
  id: string; client: string; createId: ReturnType<typeof useCreateId>; guard: ReturnType<typeof useDirtyGuard>; onMadeAfterClose: () => void;
}) {
  const router = useRouter();
  const { error, busy, run } = useSave(createContractInput);
  const [earlier, setEarlier] = useState<Contract | null>(null);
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
    void run({ id, title: f.get('title'), contactId: contactId || null }, async (data: CreateContractInput) => {
      createId.sending(id);
      const made = await create<Contract>('/v1/contracts', data);
      createId.made(id);
      // This id was used by an earlier try whose answer was lost: that draft exists, with its own details.
      if (open.current && (made.title !== data.title || made.contactId !== (data.contactId ?? null))) { setEarlier(made); return; }
      if (open.current) guard.clean(); // all of it is saved now
      if (open.current) router.push(`/contracts/${id}`);
      else onMadeAfterClose();
    });
  }

  return (
    <form method="post" onSubmit={submit} onChange={guard.touch} noValidate className="grid gap-4">
      <fieldset disabled={busy} className="grid gap-4">
        <Field label="Title" htmlFor="new-title">
          <Input id="new-title" name="title" required autoComplete="off" placeholder="Website redesign" />
        </Field>
        <Field label="Client" htmlFor="new-contact" hint="Who will sign it">
          <ContactPicker id="new-contact" value={contactId} onChange={(v) => { setContactId(v); guard.touch(); }} disabled={busy} emptyLabel="Choose later" />
        </Field>
      </fieldset>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {earlier && (
        <p role="status" className="text-sm">
          A draft contract from an earlier try, “{earlier.title}”, was already saved. <Link href={`/contracts/${earlier.id}`} className="font-medium underline">Open it</Link>, or cancel and start a new one.
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={guard.close}>Cancel</Button>
        <Button type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create draft'}</Button>
      </div>
    </form>
  );
}
