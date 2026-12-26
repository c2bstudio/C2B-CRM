'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowLeft, ArrowUp, Check, Eye, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  createMilestoneInput, projectStatus, updateMilestoneInput, updateProjectInput,
  type Contact, type CreateMilestoneInput, type Milestone, type ProjectDetail, type UpdateMilestoneInput, type UpdateProjectInput,
} from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage, SavedNote, useSave } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { ContactPicker } from '../../contacts/contact-picker';
import { day, Progress, STATUS_LABEL, StatusBadge } from '../status';
import { FilesPanel } from '../../files-panel';
import { TaskPanel } from '../../task-list';
import { ClientAnswers } from '../../portal-access';

export default function ProjectPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  return <ProjectView key={`${me.workspace.id}/${id}`} id={id} />;
}

type Write = (path: string, method: 'PATCH' | 'POST' | 'DELETE', body?: unknown) => Promise<ProjectDetail>;

function ProjectView({ id }: { id: string }) {
  const { me } = useSession();
  const router = useRouter();
  const canWrite = me.role !== 'viewer';
  const [project, setProject] = useState<ProjectDetail | null>(null);
  /** The project as it was when the client's answers now on the screen were read. */
  const [shown, setShown] = useState<object>();
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clientName, setClientName] = useState<string | null>(null);
  /** Bumps when the details are saved, so that form starts again from what was stored. */
  const [version, setVersion] = useState(0);
  /**
   * One write at a time (details or milestones). Every answer is the whole
   * project, so with writes in sequence the last one shown is the stored one.
   */
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [filing, setFiling] = useState(false);
  const here = useRef(true);
  useEffect(() => {
    here.current = true; // again after React's dev-mode remount
    return () => { here.current = false; };
  }, []);

  useEffect(() => {
    let live = true;
    api<ProjectDetail>(`/v1/projects/${id}`).then(
      (p) => { if (live) setProject(p); },
      (err) => {
        if (!live) return;
        if (err instanceof ApiFailure && (err.status === 404 || err.status === 400)) setMissing(true);
        else setError(errorMessage(err));
      },
    );
    return () => { live = false; };
  }, [id]);

  const contactId = project?.contactId ?? null;
  useEffect(() => {
    setClientName(null);
    if (!contactId) return;
    let live = true;
    api<Contact>(`/v1/contacts/${contactId}`).then((c) => { if (live) setClientName(c.name); }, () => {});
    return () => { live = false; };
  }, [contactId]);

  const write: Write = async (path, method, body) => {
    setSaving(true);
    try {
      const p = await api<ProjectDetail>(`/v1/projects/${id}${path}`, { method, body });
      if (here.current) setProject(p);
      return p;
    } catch (err) {
      await answered(err);
      throw err;
    } finally {
      if (here.current) setSaving(false);
    }
  };

  async function remove() {
    if (!project || !confirm(`Delete the project ${project.name}? You can't undo this from here.`)) return;
    setDeleting(true);
    try {
      await api(`/v1/projects/${project.id}?answers=${project.answers}`, { method: 'DELETE' });
      if (here.current) router.push('/projects');
    } catch (err) {
      await answered(err);
      if (!here.current) return;
      setError(errorMessage(err));
      setDeleting(false);
    }
  }
  /** A delete refused for an answer not seen yet: once that answer is on the screen, the next press counts as having seen it. */
  async function answered(err: unknown) {
    if (err instanceof ApiFailure && err.code === 'stale') await api<ProjectDetail>(`/v1/projects/${id}`).then((p) => { if (here.current) setProject(p); }, () => {});
  }

  // Any answer to a write may count one more: no delete until the client's answers were read again.
  const unread = !!project?.answers && shown !== project;

  const back = <Link href="/projects" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Projects</Link>;

  if (missing) {
    return (
      <div className="grid gap-4">
        {back}
        <Card><CardHeader><CardTitle>Project not found</CardTitle><CardDescription>It may have been deleted, or it belongs to another workspace.</CardDescription></CardHeader></Card>
      </div>
    );
  }
  if (!project) {
    return <div className="grid gap-4">{back}{error ? <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert> : <p className="text-sm text-muted-foreground">Loading…</p>}</div>;
  }

  return (
    <div className="grid gap-6">
      {back}
      <header className="grid gap-3">
        <div className="min-w-0">
          <h1 className="truncate text-2xl font-semibold">{project.name}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
            <StatusBadge status={project.status} />
            {project.contactId && <Link href={`/contacts/${project.contactId}`} className="text-muted-foreground hover:underline">for {clientName ?? 'the client'}</Link>}
            {project.dueOn && <span className="text-muted-foreground">· due {day(project.dueOn)}</span>}
          </div>
        </div>
        <Progress value={project.progress} className="max-w-md" />
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}

      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <Milestones project={project} canWrite={canWrite} saving={saving || deleting || filing} unread={unread} write={write} />

        <div className="grid content-start gap-6">
          <Details key={version} project={project} canWrite={canWrite} saving={saving || deleting || filing} write={write} onSaved={() => setVersion((n) => n + 1)} />
          {canWrite && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Delete project</CardTitle>
                <CardDescription>Removes it, its milestones and its files from this workspace.</CardDescription>
              </CardHeader>
              <CardContent>
                <Button variant="destructive" onClick={() => void remove()} disabled={deleting || saving || filing || unread}><Trash2 /> {deleting ? 'Deleting…' : 'Delete'}</Button>
              </CardContent>
            </Card>
          )}
        </div>
      </div>

      <ClientAnswers key={`answers/${project.id}`} kind="projects" id={project.id} about={project} onShown={setShown} />
      <TaskPanel key={project.id} entity="project" recordId={project.id} canWrite={canWrite} />
      <FilesPanel key={`files/${project.id}`} entity="project" recordId={project.id} canWrite={canWrite} clientId={project.contactId} waiting={saving || deleting} onSending={setFiling} />
    </div>
  );
}

function Details({ project, canWrite, saving, write, onSaved }: {
  project: ProjectDetail; canWrite: boolean; saving: boolean; write: Write; onSaved: () => void;
}) {
  const { error, busy, done, run } = useSave(updateProjectInput);
  const [contactId, setContactId] = useState(project.contactId ?? '');

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const raw = {
      name: f.get('name'), status: f.get('status'), contactId: contactId || null,
      startOn: f.get('startOn') || null, dueOn: f.get('dueOn') || null, notes: f.get('notes'),
    };
    void run(raw, async (data: UpdateProjectInput) => { await write('', 'PATCH', data); onSaved(); });
  }

  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Details</CardTitle></CardHeader>
      <CardContent>
        <form method="post" onSubmit={submit} noValidate className="grid gap-4">
          <fieldset disabled={!canWrite || saving || busy} className="grid gap-4">
            <Field label="Name" htmlFor="p-name"><Input id="p-name" name="name" defaultValue={project.name} autoComplete="off" /></Field>
            <Field label="Status" htmlFor="p-status">
              <NativeSelect id="p-status" name="status" defaultValue={project.status}>
                {projectStatus.options.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
              </NativeSelect>
            </Field>
            <Field label="Client" htmlFor="p-contact">
              <ContactPicker id="p-contact" value={contactId} onChange={setContactId} disabled={!canWrite || saving || busy} emptyLabel="No client" />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Starts" htmlFor="p-start"><Input id="p-start" name="startOn" type="date" defaultValue={project.startOn ?? ''} /></Field>
              <Field label="Due" htmlFor="p-due"><Input id="p-due" name="dueOn" type="date" defaultValue={project.dueOn ?? ''} /></Field>
            </div>
            <Field label="Notes" htmlFor="p-notes"><Textarea id="p-notes" name="notes" defaultValue={project.notes ?? ''} maxLength={5000} /></Field>
          </fieldset>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {canWrite && (
            <div className="flex items-center justify-end gap-2">
              <SavedNote show={done} />
              <Button type="submit" disabled={saving || busy}>{busy ? 'Saving…' : 'Save'}</Button>
            </div>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

function Milestones({ project, canWrite, saving, unread, write }: { project: ProjectDetail; canWrite: boolean; saving: boolean; unread: boolean; write: Write }) {
  const [error, setError] = useState<string | null>(null);
  // The revision is the one the form opened with: a refresh while it is open must not vouch for its older values.
  const [editing, setEditing] = useState<{ id: string; revision: number } | null>(null);
  const ms = project.milestones;

  async function act(path: string, method: 'PATCH' | 'DELETE', body?: UpdateMilestoneInput) {
    setError(null);
    try {
      await write(`/milestones/${path}`, method, body);
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  const total = ms.reduce((t, m) => t + m.weight, 0);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Milestones</CardTitle>
        <CardDescription>
          {ms.length
            ? `${ms.filter((m) => m.doneAt).length} of ${ms.length} done. Progress counts each by its weight.`
            : 'Break the work into steps; ticking them off moves the progress bar.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {ms.length > 0 && (
          <ol className="grid divide-y rounded-md border">
            {ms.map((m, i) => (
              <li key={m.id} className="p-2">
                {editing?.id === m.id
                  ? <MilestoneForm milestone={m} disabled={saving} onCancel={() => setEditing(null)}
                      onSubmit={async (data) => { await write(`/milestones/${m.id}`, 'PATCH', { ...data, expectedRevision: editing.revision }); setEditing(null); }} />
                  : (
                    <div className="flex items-center gap-2">
                      <Button type="button" variant={m.doneAt ? 'default' : 'outline'} size="icon" className="size-7 shrink-0 rounded-md"
                        aria-label={m.doneAt ? `Mark ${m.name} not done` : `Mark ${m.name} done`} aria-pressed={!!m.doneAt}
                        disabled={!canWrite || saving} onClick={() => void act(m.id, 'PATCH', { done: !m.doneAt })}>
                        {m.doneAt && <Check />}
                      </Button>
                      <div className="min-w-0 flex-1">
                        <p className={`truncate text-sm font-medium ${m.doneAt ? 'text-muted-foreground line-through' : ''}`}>{m.name}</p>
                        <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                          <span>Weight {m.weight}{total ? ` · ${Math.round((100 * m.weight) / total)}%` : ''}</span>
                          {m.dueOn && <span>Due {day(m.dueOn)}</span>}
                        </p>
                      </div>
                      {m.clientVisible && <Badge variant="outline" className="hidden sm:inline-flex"><Eye aria-hidden /> Client sees</Badge>}
                      {canWrite && (
                        <div className="flex shrink-0">
                          <Button type="button" variant="ghost" size="icon" className="size-7" aria-label={`Move ${m.name} up`} disabled={saving || i === 0}
                            onClick={() => void act(m.id, 'PATCH', { position: i - 1 })}><ArrowUp /></Button>
                          <Button type="button" variant="ghost" size="icon" className="size-7" aria-label={`Move ${m.name} down`} disabled={saving || i === ms.length - 1}
                            onClick={() => void act(m.id, 'PATCH', { position: i + 1 })}><ArrowDown /></Button>
                          <Button type="button" variant="ghost" size="icon" className="size-7" aria-label={`Edit ${m.name}`} disabled={saving}
                            onClick={() => setEditing({ id: m.id, revision: m.revision })}><Pencil /></Button>
                          <Button type="button" variant="ghost" size="icon" className="size-7" aria-label={`Delete ${m.name}`} disabled={saving || unread}
                            onClick={() => { if (confirm(`Delete the milestone ${m.name}?`)) void act(`${m.id}?answers=${project.answers}`, 'DELETE'); }}><Trash2 /></Button>
                        </div>
                      )}
                    </div>
                  )}
              </li>
            ))}
          </ol>
        )}
        {canWrite && <AddMilestone disabled={saving} write={write} />}
      </CardContent>
    </Card>
  );
}

/** Edits one milestone in place. */
function MilestoneForm({ milestone, disabled, onCancel, onSubmit }: {
  milestone: Milestone; disabled: boolean; onCancel: () => void; onSubmit: (data: UpdateMilestoneInput) => Promise<void>;
}) {
  const { error, busy, run } = useSave(updateMilestoneInput);
  const fid = `m-${milestone.id}`;
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    void run({ name: f.get('name'), weight: Number(f.get('weight')), dueOn: f.get('dueOn') || null, clientVisible: f.get('clientVisible') === 'on' }, onSubmit);
  }
  return (
    <form method="post" onSubmit={submit} noValidate className="@container grid gap-3">
      <fieldset disabled={disabled || busy} className="grid gap-3 @md:grid-cols-[1fr_5rem_9rem]">
        <Field label="Milestone" htmlFor={`${fid}-name`}><Input id={`${fid}-name`} name="name" defaultValue={milestone.name} autoComplete="off" /></Field>
        <Field label="Weight" htmlFor={`${fid}-weight`}><Input id={`${fid}-weight`} name="weight" type="number" min={1} max={100} defaultValue={milestone.weight} /></Field>
        <Field label="Due" htmlFor={`${fid}-due`}><Input id={`${fid}-due`} name="dueOn" type="date" defaultValue={milestone.dueOn ?? ''} /></Field>
        <label className="flex items-center gap-2 text-sm @md:col-span-3">
          <input type="checkbox" name="clientVisible" defaultChecked={milestone.clientVisible} className="size-4 accent-brand" /> The client can see this
        </label>
      </fieldset>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
        <Button type="submit" size="sm" disabled={disabled || busy}>{busy ? 'Saving…' : 'Save'}</Button>
      </div>
    </form>
  );
}

/**
 * Adds a milestone at the end. A retry of the same entry (after an error or a
 * lost answer) keeps its id, so it is not added twice; anything else typed
 * gets a new id, so it is never mistaken for that earlier one.
 */
function AddMilestone({ disabled, write }: { disabled: boolean; write: Write }) {
  const { error, busy, run } = useSave(createMilestoneInput);
  /** The last entry sent that has not been confirmed, and the id it went with. */
  const attempt = useRef<{ id: string; entry: string } | null>(null);
  const [open, setOpen] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  /** The fieldset is disabled while a write runs, so focus waits until it is enabled again. */
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current || disabled || busy) return;
    refocus.current = false;
    form.current?.querySelector<HTMLInputElement>('input[name="name"]')?.focus();
  }, [disabled, busy]);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const fields = { name: f.get('name'), weight: Number(f.get('weight') || 1), dueOn: f.get('dueOn') || null, clientVisible: f.get('clientVisible') === 'on' };
    const entry = JSON.stringify(fields);
    const id = attempt.current?.entry === entry ? attempt.current.id : uuidv7();
    void run({ id, ...fields }, async (data: CreateMilestoneInput) => {
      // Remembered only once valid and sent: an entry the form refuses never replaces it.
      attempt.current = { id, entry };
      await write('/milestones', 'POST', data);
      if (attempt.current?.id === id) attempt.current = null;
      form.current?.reset();
      refocus.current = true;
    });
  }

  if (!open) return <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => setOpen(true)}><Plus /> Add milestone</Button>;
  return (
    <form ref={form} method="post" onSubmit={submit} noValidate className="@container grid gap-3 rounded-md border border-dashed p-3">
      <fieldset disabled={disabled || busy} className="grid gap-3 @md:grid-cols-[1fr_5rem_9rem]">
        <Field label="Milestone" htmlFor="new-m-name"><Input id="new-m-name" name="name" autoComplete="off" placeholder="Design approved" autoFocus /></Field>
        <Field label="Weight" htmlFor="new-m-weight"><Input id="new-m-weight" name="weight" type="number" min={1} max={100} defaultValue={1} /></Field>
        <Field label="Due" htmlFor="new-m-due"><Input id="new-m-due" name="dueOn" type="date" /></Field>
        <label className="flex items-center gap-2 text-sm @md:col-span-3">
          <input type="checkbox" name="clientVisible" className="size-4 accent-brand" /> The client can see this
        </label>
      </fieldset>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>Done</Button>
        <Button type="submit" size="sm" disabled={disabled || busy}>{busy ? 'Adding…' : 'Add'}</Button>
      </div>
    </form>
  );
}
