'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FolderKanban, Plus, Search } from 'lucide-react';
import { createProjectInput, projectStatus, type CreateProjectInput, type Project, type ProjectPage, type ProjectStatus } from '@c2b/schemas';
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
import { uuidv7 } from '@/lib/uuid';
import { useClientNames, usePages, useSearch } from '@/lib/list';
import { ContactPicker } from '../contacts/contact-picker';
import { day, Progress, STATUS_LABEL, StatusBadge } from './status';
import { LoadingRows } from '../loading-parts';

export default function ProjectsPage() {
  const { me } = useSession();
  return <Projects key={me.workspace.id} />;
}

function Projects() {
  const startFor = useStartFor();
  const { me } = useSession();
  const canWrite = me.role !== 'viewer';
  const { query, setQuery, q } = useSearch();
  const [status, setStatus] = useState<ProjectStatus | ''>('');
  const { items, next, error, loading, retry, showMore } = usePages<ProjectPage>(`/v1/projects?${new URLSearchParams({ limit: '50', ...(q && { q }), ...(status && { status }) })}`);
  const names = useClientNames(items);
  const [adding, setAdding] = useState<string | null>(() => (startFor && canWrite ? uuidv7() : null)); // the new project's id while the dialog is open
  const [client, setClient] = useState(startFor);
  const guard = useDirtyGuard(() => { guard.clean(); setAdding(null); setClient(''); });

  const filtered = q !== '' || status !== '';
  return (
    <div className="grid gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Projects</h1>
          <p className="text-sm text-muted-foreground">The work you deliver, milestone by milestone.</p>
        </div>
        {canWrite && <Button onClick={() => setAdding(uuidv7())}><Plus /> New project</Button>}
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle><Button size="sm" variant="outline" className="mt-2 w-fit" onClick={retry}>Try again</Button></Alert>}

      <Card className="gap-0 py-0">
        <div className="grid gap-3 border-b p-3">
          <div className="flex items-center gap-2">
            <Search className="size-4 text-muted-foreground" aria-hidden />
            <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name"
              aria-label="Search projects" className="h-8" />
          </div>
          <div role="group" aria-label="Filter by status" className="flex flex-wrap gap-1.5">
            {(['', ...projectStatus.options] as const).map((s) => (
              <Button key={s || 'all'} size="sm" variant={status === s ? 'default' : 'outline'} aria-pressed={status === s} onClick={() => setStatus(s)}>
                {s ? STATUS_LABEL[s] : 'All'}
              </Button>
            ))}
          </div>
        </div>

        {items === null && !error && <LoadingRows label="Loading projects…" />}

        {items?.length === 0 && (
          filtered
            ? <p className="p-8 text-center text-sm text-muted-foreground">No projects match{q && <> “{q}”</>}{status && <> in {STATUS_LABEL[status]}</>}.</p>
            : (
              <div className="grid justify-items-center gap-3 p-10 text-center">
                <span className="grid size-12 place-items-center rounded-full bg-brand/10 text-brand-strong"><FolderKanban className="size-6" aria-hidden /></span>
                <div>
                  <p className="font-medium">No projects yet</p>
                  <p className="text-sm text-muted-foreground">Start one when a client says yes, and track it to done.</p>
                </div>
                {canWrite && <Button onClick={() => setAdding(uuidv7())}><Plus /> Start your first project</Button>}
              </div>
            )
        )}

        {items && items.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Project</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="hidden w-40 md:table-cell">Progress</TableHead>
                <TableHead className="hidden sm:table-cell">Due</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((p) => (
                <TableRow key={p.id} className="relative">
                  <TableCell>
                    <div className="min-w-0">
                      <Link href={`/projects/${p.id}`} className="block truncate font-medium after:absolute after:inset-0 hover:underline">{p.name}</Link>
                      {p.contactId && <div className="truncate text-xs text-muted-foreground">{names.get(p.contactId) ?? 'Client'}</div>}
                    </div>
                  </TableCell>
                  <TableCell><StatusBadge status={p.status} /></TableCell>
                  <TableCell className="hidden md:table-cell"><Progress value={p.progress} /></TableCell>
                  <TableCell className="hidden text-sm text-muted-foreground sm:table-cell">{p.dueOn ? day(p.dueOn) : '—'}</TableCell>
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
            <DialogTitle>New project</DialogTitle>
            <DialogDescription>Name it and pick the client; plan the milestones on the next screen.</DialogDescription>
          </DialogHeader>
          {adding && <NewProject id={adding} client={client} guard={guard} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Makes the project and opens it. The same id on every try: a retry finds the project already made. */
function NewProject({ id, client, guard }: { id: string; client: string; guard: ReturnType<typeof useDirtyGuard> }) {
  const router = useRouter();
  const { error, busy, run } = useSave(createProjectInput);
  const [contactId, setContactId] = useState(client);
  /** False once the dialog closes: a create that finishes later must not open its project over what the user does next. */
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    void run({ id, name: f.get('name'), contactId: contactId || null, startOn: f.get('startOn') || null, dueOn: f.get('dueOn') || null },
      async (data: CreateProjectInput) => {
        await create<Project>('/v1/projects', data);
        if (open.current) guard.clean();
        if (open.current) router.push(`/projects/${id}`);
      });
  }

  return (
    <form method="post" onSubmit={submit} onChange={guard.touch} noValidate className="grid gap-4">
      <fieldset disabled={busy} className="grid gap-4">
        <Field label="Name" htmlFor="new-name">
          <Input id="new-name" name="name" required autoComplete="off" placeholder="Website build" />
        </Field>
        <Field label="Client" htmlFor="new-contact">
          <ContactPicker id="new-contact" value={contactId} onChange={(v) => { setContactId(v); guard.touch(); }} disabled={busy} emptyLabel="Choose later" />
        </Field>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Starts" htmlFor="new-start"><Input id="new-start" name="startOn" type="date" /></Field>
          <Field label="Due" htmlFor="new-due"><Input id="new-due" name="dueOn" type="date" /></Field>
        </div>
      </fieldset>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={guard.close}>Cancel</Button>
        <Button type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create project'}</Button>
      </div>
    </form>
  );
}
