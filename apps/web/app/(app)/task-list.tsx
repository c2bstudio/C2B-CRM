'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  createTaskInput, TASK_PRIORITIES, updateTaskInput,
  type CreateTaskInput, type Member, type Task, type TaskBucket, type TaskEntity, type TaskPage, type TaskPriority, type UpdateTaskInput,
} from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { cn } from '@c2b/ui/utils';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage, useDirtyGuard, useSave } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';

const PATHS: Record<TaskEntity, string> = {
  contact: '/contacts/', company: '/companies/', lead: '/leads/', deal: '/deals?deal=', project: '/projects/', quote: '/proposals/', invoice: '/invoices/',
};
export const taskHref = (t: Task) => (t.link ? `${PATHS[t.link.entity]}${t.link.id}` : '/tasks');

/** "Today, 10:30", "Fri, 25 Dec"… The API already gives the day and time on the reader's clock. */
export function dueText(t: Task): string | null {
  if (!t.dueOn) return null;
  // Written and read as UTC, so this browser's own clock changes never move it.
  const at = new Date(`${t.dueOn}T${t.dueTime ?? '00:00'}:00Z`);
  const day = t.bucket === 'today' ? 'Today'
    : at.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC', ...(at.getUTCFullYear() !== new Date().getFullYear() && { year: 'numeric' }) });
  return t.dueTime ? `${day}, ${at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })}` : day;
}

/** `group` is where the task was when loaded, so ticking one off does not move it from under the pointer. */
type Shown = Task & { group: TaskBucket };
const shown = (t: Task): Shown => ({ ...t, group: t.bucket });

/** One list of tasks, loaded a page at a time; an answer to an older question is dropped. */
export function useTasks(query: string) {
  const [items, setItems] = useState<Shown[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const gen = useRef(0);
  const reading = useRef(false);

  const load = useCallback(async () => {
    const g = ++gen.current;
    reading.current = true;
    setLoadingMore(false);
    setError(null);
    try {
      const page = await api<TaskPage>(`/v1/tasks?${query}`);
      if (g !== gen.current) return;
      setItems(page.items.map(shown));
      setNext(page.nextCursor);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    } finally {
      if (g === gen.current) reading.current = false;
    }
  }, [query]);
  useEffect(() => {
    setItems(null);
    setNext(null);
    void load();
    return () => { gen.current++; };
  }, [load]);

  async function more() {
    if (!next || reading.current) return;
    const g = gen.current;
    reading.current = true;
    setError(null);
    setLoadingMore(true);
    try {
      const page = await api<TaskPage>(`/v1/tasks?${query}&cursor=${encodeURIComponent(next)}`);
      if (g !== gen.current) return;
      setItems((had) => {
        const seen = new Set(had?.map((t) => t.id));
        return [...(had ?? []), ...page.items.filter((t) => !seen.has(t.id)).map(shown)];
      });
      setNext(page.nextCursor);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    } finally {
      if (g === gen.current) { setLoadingMore(false); reading.current = false; }
    }
  }
  const replace = (t: Task) => {
    setItems((had) => had && had.map((x) => (x.id === t.id ? { ...t, group: x.group } : x)));
    if (reading.current) void load(); // that answer may be from before this change
  };
  return { items, next, error, loadingMore, load, more, replace };
}

const GROUPS: Record<TaskBucket, string> = { overdue: 'Overdue', today: 'Today', upcoming: 'Upcoming', none: 'No date', done: 'Done' };

export function TaskList({ tasks, canWrite, empty, grouped = false, about }: {
  tasks: ReturnType<typeof useTasks>; canWrite: boolean; empty: string; grouped?: boolean;
  /** The record whose page this is; its own name is left out of the rows. */
  about?: string;
}) {
  const { me } = useSession();
  const { items, next, error, loadingMore } = tasks;
  const [saving, setSaving] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [editing, setEditing] = useState<Task | null>(null);

  async function toggle(t: Task) {
    if (saving) return;
    setSaving(t.id);
    setFailed(null);
    try {
      tasks.replace(await api<Task>(`/v1/tasks/${t.id}`, { method: 'PATCH', body: { done: !t.doneAt, expectedRevision: t.revision } }));
    } catch (err) {
      if (err instanceof ApiFailure && err.code === 'stale') tasks.replace(err.details.task as Task);
      setFailed(errorMessage(err));
    } finally {
      setSaving(null);
    }
  }

  const row = (t: Shown) => {
    const due = dueText(t);
    const overdue = t.bucket === 'overdue';
    const about_ = t.link && t.link.id !== about ? t.link : null;
    return (
      <li key={t.id} className="flex items-start gap-3 py-2.5">
        <input type="checkbox" className="mt-1 size-4 shrink-0 accent-brand" checked={!!t.doneAt} disabled={!canWrite || saving !== null}
          aria-label={`Done: ${t.title}`} onChange={() => void toggle(t)} />
        <div className="grid min-w-0 flex-1 gap-0.5">
          {canWrite
            ? <button type="button" className={cn('w-fit max-w-full text-left text-sm break-words hover:underline', t.doneAt && 'text-muted-foreground line-through')} onClick={() => setEditing(t)}>{t.title}</button>
            : <span className={cn('text-sm break-words', t.doneAt && 'text-muted-foreground line-through')}>{t.title}</span>}
          <span className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
            {due && <span className={cn(overdue && 'font-medium text-destructive')}>{overdue && !grouped && 'Overdue: '}{due}</span>}
            {about_ && <Link href={taskHref(t)} className="underline underline-offset-2">{about_.name}</Link>}
            {t.assigneeId !== me.user.id && <span>{t.assigneeName ?? 'Nobody'}</span>}
          </span>
        </div>
        {t.priority === 'high' && !t.doneAt && <Badge variant="brand">High</Badge>}
      </li>
    );
  };

  return (
    <div className="grid gap-3">
      {(failed ?? error) && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
          {failed ?? error}
          {error && <Button size="sm" variant="outline" onClick={() => void tasks.load()}>Try again</Button>}
        </div>
      )}
      {!items && !error && <p className="text-sm text-muted-foreground">Loading tasks…</p>}
      {items?.length === 0 && <p className="text-sm text-muted-foreground">{empty}</p>}
      {items && items.length > 0 && (grouped
        ? (Object.keys(GROUPS) as TaskBucket[]).map((g) => {
          const mine = items.filter((t) => t.group === g);
          return mine.length > 0 && (
            <section key={g} aria-label={GROUPS[g]}>
              <h2 className={cn('text-sm font-semibold', g === 'overdue' && 'text-destructive')}>{GROUPS[g]}</h2>
              <ul className="divide-y">{mine.map(row)}</ul>
            </section>
          );
        })
        : <ul className="divide-y">{items.map(row)}</ul>)}
      {next && <Button variant="outline" className="w-fit" disabled={loadingMore} onClick={() => void tasks.more()}>{loadingMore ? 'Loading…' : 'Show more'}</Button>}
      {editing && (
        <TaskDialog key={editing.id} task={editing} onClose={() => { setEditing(null); void tasks.load(); }}
          onChanged={() => { setEditing(null); void tasks.load(); }} />
      )}
    </div>
  );
}

/** A title and maybe a day and time: the new task is yours until you give it to someone. */
export function QuickAdd({ entity, recordId, onAdded }: { entity?: TaskEntity; recordId?: string; onAdded: () => void }) {
  const { error, busy, run } = useSave(createTaskInput);
  const [title, setTitle] = useState('');
  const [dueOn, setDueOn] = useState('');
  const [dueTime, setDueTime] = useState('');
  // Kept until the server answers, so a retry never adds a second task.
  const id = useRef<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  function submit(e: FormEvent) {
    e.preventDefault();
    id.current ??= uuidv7();
    void run({ id: id.current, title, dueOn, dueTime: dueOn ? dueTime : '', entity, recordId }, async (data: CreateTaskInput) => {
      try {
        await api<Task>('/v1/tasks', { method: 'POST', body: data });
      } catch (err) {
        if (!(err instanceof ApiFailure) || err.code !== 'id_taken') throw err;
        // An earlier try was saved but its answer was lost, and the form changed since.
        id.current = null;
        onAdded();
        throw new ApiFailure(409, 'id_taken', 'Your earlier try was saved. Add again only if this is another task.');
      }
      id.current = null;
      setTitle('');
      setDueOn('');
      setDueTime('');
      onAdded();
    }).then(() => input.current?.focus());
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-2">
      <fieldset disabled={busy} className="flex min-w-0 flex-wrap items-center gap-2">
        <Input ref={input} aria-label="New task" placeholder="Add a task" autoComplete="off" maxLength={200} className="min-w-48 flex-1" value={title} onChange={(e) => setTitle(e.target.value)} />
        <Input aria-label="Due date" type="date" className="w-40" value={dueOn} onChange={(e) => setDueOn(e.target.value)} />
        {dueOn && <Input aria-label="Due time (optional)" type="time" className="w-32" value={dueTime} onChange={(e) => setDueTime(e.target.value)} />}
        <Button type="submit" disabled={busy || !title.trim()}><Plus /> {busy ? 'Adding…' : 'Add'}</Button>
      </fieldset>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </form>
  );
}

const editable = (t: Task) => ({ title: t.title, dueOn: t.dueOn ?? '', dueTime: t.dueTime ?? '', priority: t.priority, assigneeId: t.assigneeId ?? '' });
const PRIORITY_NAMES: Record<TaskPriority, string> = { low: 'Low', normal: 'Normal', high: 'High' };

function TaskDialog({ task, onChanged, onClose }: { task: Task; onChanged: () => void; onClose: () => void }) {
  const guard = useDirtyGuard(onClose);
  const { error, busy, run } = useSave(updateTaskInput);
  const [members, setMembers] = useState<Member[]>([]);
  /** The version these edits are to: a teammate's newer one replaces it. */
  const [base, setBase] = useState(task);
  const start = editable(base);
  const [v, setV] = useState(() => editable(task));
  const [deleting, setDeleting] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const locked = busy || deleting;
  const set = (patch: Partial<typeof v>) => { guard.touch(); setV((x) => ({ ...x, ...patch })); };

  useEffect(() => {
    let live = true;
    api<Member[]>('/v1/members').then((m) => { if (live) setMembers(m); }, () => { if (live) setNote('Could not load the team, so the task cannot be given to someone else now.'); });
    return () => { live = false; };
  }, []);

  /** Shows a teammate's newer version: fields not touched here take it, and one changed by both says what it is now. */
  function adopt(latest: Task) {
    const theirs = editable(latest);
    const keys = Object.keys(theirs) as (keyof typeof theirs)[];
    // A day and its time are one answer: changing either makes both ours.
    const dueMine = v.dueOn !== start.dueOn || v.dueTime !== start.dueTime;
    const mine = (k: keyof typeof theirs) => (k === 'dueOn' || k === 'dueTime' ? dueMine : v[k] !== start[k]);
    const both = keys.filter((k) => mine(k) && theirs[k] !== start[k] && theirs[k] !== v[k]);
    const due = `it is due ${dueText(latest) ?? 'on no date'}`;
    const named = { title: `the task is “${theirs.title}”`, dueOn: due, dueTime: due, priority: `the priority is ${PRIORITY_NAMES[theirs.priority]}`, assigneeId: `it is for ${latest.assigneeName ?? 'nobody'}` };
    setBase(latest);
    setV((x) => ({ ...x, ...Object.fromEntries(keys.filter((k) => !mine(k)).map((k) => [k, theirs[k]])) }));
    setNote(both.length ? `They changed the same thing: ${[...new Set(both.map((k) => named[k]))].join(', and ')}. Save again to replace that with yours, or cancel to keep theirs.`
      : 'Your changes are still here. Check them and save again.');
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    // Only what changed is sent, so a teammate's change to something else stays.
    const body = {
      ...(v.title !== start.title && { title: v.title }),
      ...((v.dueOn !== start.dueOn || v.dueTime !== start.dueTime) && { dueOn: v.dueOn, dueTime: v.dueOn ? v.dueTime : '' }),
      ...(v.priority !== start.priority && { priority: v.priority }),
      ...(v.assigneeId !== start.assigneeId && { assigneeId: v.assigneeId || null }),
    };
    if (!Object.keys(body).length) return onClose();
    setNote(null);
    void run({ ...body, expectedRevision: base.revision }, async (data: UpdateTaskInput) => {
      try {
        await api(`/v1/tasks/${task.id}`, { method: 'PATCH', body: data });
      } catch (err) {
        if (err instanceof ApiFailure && err.code === 'stale') adopt(err.details.task as Task);
        throw err;
      }
      guard.clean();
      onChanged();
    });
  }

  async function remove() {
    if (!confirm(`Delete the task ${task.title}?`)) return;
    setDeleting(true);
    setNote(null);
    try {
      await api(`/v1/tasks/${task.id}`, { method: 'DELETE' });
      guard.clean();
      onChanged();
    } catch (err) {
      setNote(errorMessage(err));
      setDeleting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !locked) guard.close(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Edit task</DialogTitle>
          <DialogDescription>{task.link ? `About ${task.link.name}.` : 'Its person gets a reminder when it is due.'}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <fieldset disabled={locked} className="grid min-w-0 gap-4">
            <Field label="Task" htmlFor="task-title">
              <Input id="task-title" required maxLength={200} autoComplete="off" value={v.title} onChange={(e) => set({ title: e.target.value })} />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Due date" htmlFor="task-day"><Input id="task-day" type="date" value={v.dueOn} onChange={(e) => set({ dueOn: e.target.value })} /></Field>
              <Field label="Time (optional)" htmlFor="task-time"><Input id="task-time" type="time" disabled={!v.dueOn} value={v.dueOn ? v.dueTime : ''} onChange={(e) => set({ dueTime: e.target.value })} /></Field>
              <Field label="Priority" htmlFor="task-priority">
                <NativeSelect id="task-priority" value={v.priority} onChange={(e) => set({ priority: e.target.value as TaskPriority })}>
                  {TASK_PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_NAMES[p]}</option>)}
                </NativeSelect>
              </Field>
              <Field label="For" htmlFor="task-assignee">
                <NativeSelect id="task-assignee" value={v.assigneeId} onChange={(e) => set({ assigneeId: e.target.value })}>
                  <option value="">Nobody</option>
                  {task.assigneeId && !members.some((m) => m.userId === task.assigneeId) && <option value={task.assigneeId}>{task.assigneeName ?? 'Current person'}</option>}
                  {members.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
                </NativeSelect>
              </Field>
            </div>
          </fieldset>
          {(error ?? note) && <p role="alert" className="text-sm text-destructive">{[error, note].filter(Boolean).join('. ')}</p>}
          <div className="flex flex-wrap justify-between gap-2">
            <Button type="button" variant="ghost" disabled={locked} onClick={() => void remove()}><Trash2 /> {deleting ? 'Deleting…' : 'Delete'}</Button>
            <div className="flex gap-2">
              <Button type="button" variant="ghost" disabled={locked} onClick={guard.close}>Cancel</Button>
              <Button type="submit" disabled={locked}>{busy ? 'Saving…' : 'Save'}</Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The open tasks about one record, with quick add. */
export function TaskPanel({ entity, recordId, canWrite }: { entity: TaskEntity; recordId: string; canWrite: boolean }) {
  const tasks = useTasks(`entity=${entity}&recordId=${recordId}`);
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Tasks</CardTitle></CardHeader>
      <CardContent className="grid gap-4">
        {canWrite && <QuickAdd entity={entity} recordId={recordId} onAdded={() => void tasks.load()} />}
        <TaskList tasks={tasks} canWrite={canWrite} empty="No open tasks here." about={recordId} />
      </CardContent>
    </Card>
  );
}
