'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createAccountInput, createSnapshotInput, type Agency, type AgencyAccount, type AgencyPersonRemoved, type Member, type Snapshot, type SnapshotPushed, type SnapshotTaken, type StarterResult } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { errorMessage, moveSession, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { ClientBilling } from './billing';
import { AgencyBranding } from './brand';

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const holds = (s: StarterResult) => [s.pipelines && count(s.pipelines, 'pipeline'), s.fields && count(s.fields, 'field'), s.tags && count(s.tags, 'tag'), s.workflows && count(s.workflows, 'workflow')].filter(Boolean).join(', ');
const day = (d: string) => new Date(d).toLocaleDateString(undefined, { dateStyle: 'medium' });

type Ask = { title: string; text: string; button: string; owners?: AgencyAccount['owners']; invited?: AgencyAccount['invited']; work: (ownerId: string, keepIds: string[]) => Promise<unknown> };

/** An agency's client workspaces, its people, and the setup it copies. Clients never see this page. */
export default function AgencyPage() {
  const { me, refresh } = useSession();
  const [agency, setAgency] = useState<Agency | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ at: string; text: string; bad?: boolean } | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [heir, setHeir] = useState('');
  const [keep, setKeep] = useState<string[]>([]);
  const [pushing, setPushing] = useState<Snapshot | null>(null);
  const gen = useRef(0);

  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const [next, team] = await Promise.all([api<Agency>('/v1/agency'), api<Member[]>('/v1/members')]);
      if (g === gen.current) { setAgency(next); setMembers(team); setError(null); }
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);

  /** One change at a time; `at` is the part of the page that says how it went. */
  async function act(at: string, work: () => Promise<string>): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setNote(null);
    try {
      setNote({ at, text: await work() });
      await load();
      return true;
    } catch (err) {
      setNote({ at, text: errorMessage(err), bad: true });
      await load(); // refused because something changed, or done with its answer lost
      return false;
    } finally {
      setBusy(false);
    }
  }
  function handOver(a: AgencyAccount) {
    if (!a.owners.length) {
      setNote({ at: 'accounts', bad: true, text: a.role === 'owner' ? `First make someone from the client an owner of ${a.name}, under Team there.` : `Only an owner of ${a.name} can hand it over. Ask the client to make you one again, under Team.` });
      return;
    }
    setHeir(a.owners.length === 1 ? a.owners[0]!.userId : '');
    setKeep([]);
    setAsk({
      title: `Hand over ${a.name}?`, button: 'Hand over', owners: a.owners, invited: a.invited,
      text: 'The workspace leaves your agency with all its data. You and everyone in your agency can no longer open it, nor use the invitations and API keys they made there. The same goes for someone you have let go who was its only owner. Lead intake keys your agency made stop working, and a Google Sheet your agency connected is disconnected. Every webhook is turned off until the client checks its address and puts a new signing secret in place. If you bill this client, that stops too. You cannot undo this.',
      work: (ownerId, keepIds) => act('accounts', async () => { await api(`/v1/agency/accounts/${a.id}/release`, { method: 'POST', body: { ownerId, keepIds } }); await refresh(); return `${a.name} is on its own now.`; }),
    });
  }
  const said = (at: string) => <p role={note?.at === at && note.bad ? 'alert' : 'status'} className={`text-sm ${note?.bad ? 'text-destructive' : 'text-muted-foreground'}`}>{note?.at === at && note.text}</p>;

  async function open(id: string) {
    setBusy(true);
    try {
      await moveSession(id);
      setBusy(false);
    } catch (err) {
      setNote({ at: 'accounts', text: errorMessage(err), bad: true });
      setBusy(false);
      await refresh();
    }
  }

  const header = (
    <header>
      <h1 className="text-2xl font-semibold">Client workspaces</h1>
      <p className="text-sm text-muted-foreground">One workspace for each client, set up your way. Clients see only their own.</p>
    </header>
  );
  if (!agency) {
    return (
      <div className="grid grid-cols-1 gap-6">
        {header}
        {error ? <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error} <Button variant="outline" size="sm" onClick={() => { setError(null); void load(); }}>Try again</Button></div>
          : <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
      </div>
    );
  }
  const isOwner = agency.role === 'owner';
  const outside = members.filter((m) => !agency.people.some((p) => p.userId === m.userId));

  return (
    <div className="grid grid-cols-1 gap-6">
      {header}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Card>
        <CardHeader><CardTitle>Workspaces</CardTitle><CardDescription>To give a client access, open their workspace and invite them under Team.</CardDescription></CardHeader>
        <CardContent className="grid gap-4">
          <ul className="grid divide-y rounded-md border">
            {agency.accounts.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 font-medium break-words">{a.name}{a.id === me.workspace.id && <Badge variant="outline">Open now</Badge>}</p>
                  <p className="text-sm text-muted-foreground">
                    {count(a.people, 'person').replace('persons', 'people')} · {count(a.leads, 'lead')} in 30 days · {a.lastActiveAt ? `last active ${day(a.lastActiveAt)}` : 'not used yet'}
                    {!a.role && ' · its owner took you out'}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {a.role && a.id !== me.workspace.id && <Button size="sm" variant="outline" disabled={busy} aria-label={`Open ${a.name}`} onClick={() => void open(a.id)}>Open</Button>}
                  {isOwner && a.id !== me.workspace.id && (
                    <Button size="sm" variant="ghost" disabled={busy} aria-label={`Hand over ${a.name}`} onClick={() => handOver(a)}>Hand over</Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
          <NewAccount snapshots={agency.snapshots} busy={busy} onCreate={(body) => act('accounts', async () => { await api('/v1/agency/accounts', { method: 'POST', body }); await refresh(); return `${body.name} is ready.`; })} />
          {said('accounts')}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Snapshots</CardTitle><CardDescription>A copy of how a workspace is set up: pipelines, custom fields, tags and workflows. Never its records.</CardDescription></CardHeader>
        <CardContent className="grid gap-4">
          {agency.snapshots.length === 0 ? <p className="text-sm text-muted-foreground">None yet. Set up this workspace the way you like it, then take one.</p> : (
            <ul className="grid divide-y rounded-md border">
              {agency.snapshots.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                  <div className="min-w-0">
                    <p className="font-medium break-words">{s.name}</p>
                    <p className="text-sm text-muted-foreground">{holds(s) || 'Empty'} · {day(s.createdAt)}</p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" disabled={busy} aria-label={`Add ${s.name} to workspaces`} onClick={() => setPushing(s)}>Add to workspaces</Button>
                    <Button size="sm" variant="ghost" disabled={busy} aria-label={`Delete ${s.name}`} onClick={() => setAsk({
                      title: `Delete ${s.name}?`, button: 'Delete', text: 'Workspaces that have it already keep what they got.',
                      work: () => act('snapshots', async () => { await api(`/v1/agency/snapshots/${s.id}`, { method: 'DELETE' }); return 'Deleted.'; }),
                    })}>Delete</Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <NewSnapshot workspace={me.workspace.name} busy={busy} onTake={(body) => act('snapshots', async () => {
            const { snapshot, skipped } = await api<SnapshotTaken>('/v1/agency/snapshots', { method: 'POST', body });
            return `Took ${snapshot.name}: ${holds(snapshot) || 'nothing to copy yet'}.${skipped.length ? ` Left out, because they use a tag, stage, form or person of this workspace: ${skipped.join(', ')}.` : ''}`;
          })} />
          {said('snapshots')}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>People in the agency</CardTitle><CardDescription>They can open every client workspace where you are an owner. Where someone is in already, they keep the role they have there. For someone who should see only one, invite them there under Team instead.</CardDescription></CardHeader>
        <CardContent className="grid gap-4">
          <ul className="grid divide-y rounded-md border">
            {agency.people.map((p) => (
              <li key={p.userId} className="flex flex-wrap items-center justify-between gap-3 p-3">
                <div className="min-w-0"><p className="truncate font-medium">{p.name}</p><p className="truncate text-sm text-muted-foreground">{p.email} · <span className="capitalize">{p.role}</span></p></div>
                {isOwner && p.userId !== me.user.id && (
                  <Button size="sm" variant="ghost" disabled={busy} aria-label={`Remove ${p.name}`} onClick={() => setAsk({
                    title: `Remove ${p.name}?`, button: 'Remove', text: `They lose every workspace the agency let them into, those you own where the agency invited them, and any that is your own and not a client’s. They stay where a client invited them, and where they are the only owner, until someone else is made an owner there. Where they go, API keys and webhooks they set up stop working.`,
                    work: () => act('people', async () => { const { keptIn } = await api<AgencyPersonRemoved>(`/v1/agency/people/${p.userId}`, { method: 'DELETE' }); return `${p.name} is out of the agency.${keptIn.length ? ` They are still the only owner of ${keptIn.join(', ')}. Ask them to make someone else an owner there, under Team.` : ''}`; }),
                  })}>Remove</Button>
                )}
              </li>
            ))}
          </ul>
          {isOwner && (outside.length === 0 ? <p className="text-sm text-muted-foreground">To add someone, invite them to this workspace under Team first.</p>
            : <AddPerson key={outside.map((m) => m.userId).join()} members={outside} busy={busy} onAdd={(body, name) => act('people', async () => { await api('/v1/agency/people', { method: 'POST', body }); return `${name} is in the agency now.`; })} />)}
          {said('people')}
        </CardContent>
      </Card>

      <ClientBilling key={agency.accounts.map((a) => a.id).join()} accounts={agency.accounts} home={me.workspace} />
      {isOwner && <AgencyBranding />}
      {ask && (
        <Dialog open onOpenChange={(o) => { if (!o && !busy) setAsk(null); }}>
          <DialogContent>
            <DialogHeader><DialogTitle>{ask.title}</DialogTitle><DialogDescription>{ask.text}</DialogDescription></DialogHeader>
            {ask.owners && (
              <Field label="It goes to" htmlFor="h-owner">
                <NativeSelect id="h-owner" disabled={busy} value={heir} onChange={(e) => setHeir(e.target.value)}>
                  <option value="" disabled>Choose an owner</option>
                  {ask.owners.map((o) => <option key={o.userId} value={o.userId}>{o.name} ({o.email})</option>)}
                </NativeSelect>
              </Field>
            )}
            {ask.invited?.some((p) => p.userId !== heir) && (
              <fieldset className="space-y-2" disabled={busy}>
                <legend className="text-sm font-medium">Who else works for the client?</legend>
                <p className="text-sm text-muted-foreground">Your agency invited these people. Tick the ones who stay. The others lose their access to this workspace.</p>
                <div className="grid max-h-48 gap-2 overflow-y-auto">{ask.invited.filter((p) => p.userId !== heir).map((p) => (
                  <label key={p.userId} className="flex items-start gap-2 text-sm">
                    <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={keep.includes(p.userId)} onChange={(e) => setKeep((had) => (e.target.checked ? [...had, p.userId] : had.filter((x) => x !== p.userId)))} />
                    <span className="min-w-0 break-words">{p.name} ({p.email})</span>
                  </label>
                ))}</div>
              </fieldset>
            )}
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setAsk(null)}>Cancel</Button>
              <Button variant="destructive" disabled={busy || (!!ask.owners && !heir)} onClick={() => void ask.work(heir, keep).then(() => setAsk(null))}>{busy ? 'Working…' : ask.button}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {pushing && <PushDialog snapshot={pushing} agency={agency} onClose={() => { setPushing(null); void load(); }} />}
    </div>
  );
}

function NewAccount({ snapshots, busy, onCreate }: { snapshots: Snapshot[]; busy: boolean; onCreate: (body: { id: string; name: string; snapshotId: string | null }) => Promise<boolean> }) {
  const [id, setId] = useState(uuidv7);
  const [name, setName] = useState('');
  const [chosen, setChosen] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const snapshotId = snapshots.some((s) => s.id === chosen) ? chosen : ''; // it may have been deleted since
  useUnloadWarning(name.trim() !== '');
  async function submit(e: FormEvent) {
    e.preventDefault();
    const checked = createAccountInput.safeParse({ id, name, snapshotId: snapshotId || null });
    setProblem(checked.success ? null : checked.error.issues[0]!.message);
    if (checked.success && await onCreate({ id, name: checked.data.name, snapshotId: snapshotId || null })) { setId(uuidv7()); setName(''); }
  }
  return (
    <form onSubmit={(e) => void submit(e)} noValidate><fieldset disabled={busy} className="grid min-w-0 items-start gap-3 sm:grid-cols-[1fr_1fr_auto]">
      <Field label="New client workspace" htmlFor="a-name"><Input id="a-name" placeholder="Client's business name" maxLength={120} value={name} onChange={(e) => { setName(e.target.value); setId(uuidv7()); }} /></Field>
      <Field label="Set up like" htmlFor="a-snapshot">
        <NativeSelect id="a-snapshot" value={snapshotId} onChange={(e) => { setChosen(e.target.value); setId(uuidv7()); }}>
          <option value="">An empty workspace</option>
          {snapshots.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </NativeSelect>
      </Field>
      <Button type="submit" className="sm:mt-5.5">Create</Button>
      {problem && <p role="alert" className="text-sm text-destructive sm:col-span-3">{problem}</p>}
    </fieldset></form>
  );
}

function NewSnapshot({ workspace, busy, onTake }: { workspace: string; busy: boolean; onTake: (body: { id: string; name: string }) => Promise<boolean> }) {
  const [id, setId] = useState(uuidv7);
  const [name, setName] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  useUnloadWarning(name.trim() !== '');
  async function submit(e: FormEvent) {
    e.preventDefault();
    const checked = createSnapshotInput.safeParse({ id, name });
    setProblem(checked.success ? null : checked.error.issues[0]!.message);
    if (checked.success && await onTake(checked.data)) { setId(uuidv7()); setName(''); }
  }
  return (
    <form onSubmit={(e) => void submit(e)} noValidate><fieldset disabled={busy} className="grid min-w-0 items-start gap-3 sm:grid-cols-[1fr_auto]">
      <Field label={`Snapshot of ${workspace}`} htmlFor="s-name"><Input id="s-name" placeholder="Name, such as Dental clinics" maxLength={100} value={name} onChange={(e) => { setName(e.target.value); setId(uuidv7()); }} /></Field>
      <Button type="submit" variant="outline" className="sm:mt-5.5">Take a snapshot</Button>
      {problem && <p role="alert" className="text-sm text-destructive sm:col-span-2">{problem}</p>}
    </fieldset></form>
  );
}

function AddPerson({ members, busy, onAdd }: { members: Member[]; busy: boolean; onAdd: (body: { userId: string; role: 'owner' | 'admin' }, name: string) => Promise<boolean> }) {
  const [userId, setUserId] = useState(members[0]!.userId);
  const [role, setRole] = useState<'owner' | 'admin'>('admin');
  return (
    <form onSubmit={(e) => { e.preventDefault(); void onAdd({ userId, role }, members.find((m) => m.userId === userId)!.name); }} className="grid items-start gap-3 sm:grid-cols-[1fr_1fr_auto]">
      <Field label="Add from this workspace" htmlFor="p-user"><NativeSelect id="p-user" value={userId} onChange={(e) => setUserId(e.target.value)}>{members.map((m) => <option key={m.userId} value={m.userId}>{m.name} ({m.email})</option>)}</NativeSelect></Field>
      <Field label="As" htmlFor="p-role"><NativeSelect id="p-role" value={role} onChange={(e) => setRole(e.target.value as 'owner' | 'admin')}><option value="admin">Admin: runs client workspaces</option><option value="owner">Owner: also adds and removes people</option></NativeSelect></Field>
      <Button type="submit" variant="outline" disabled={busy} className="sm:mt-5.5">Add</Button>
    </form>
  );
}

function PushDialog({ snapshot, agency, onClose }: { snapshot: Snapshot; agency: Agency; onClose: () => void }) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<SnapshotPushed['results'] | null>(null);
  const can = agency.accounts.filter((a) => a.role === 'owner' || a.role === 'admin');
  async function push() {
    setBusy(true);
    setError(null);
    try {
      setResults((await api<SnapshotPushed>(`/v1/agency/snapshots/${snapshot.id}/push`, { method: 'POST', body: { workspaceIds: chosen } })).results);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const line = (key: string, content: ReactNode) => <li key={key} className="py-1 text-sm break-words">{content}</li>;
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add {snapshot.name} to workspaces</DialogTitle>
          <DialogDescription>Adds what each one does not have yet, by name. Nothing they have is changed: a pipeline of the same name keeps the stages it has. Workflows arrive switched off.</DialogDescription>
        </DialogHeader>
        {results ? (
          <ul role="status" className="max-h-72 divide-y overflow-y-auto">
            {results.map((r) => line(r.id, <><span className="font-medium">{r.name}</span>: {r.added ? (holds(r.added) ? `added ${holds(r.added)}` : 'nothing added. It has all of it already, or as many as it can hold.') : <span className="text-destructive">could not be added. Try again.</span>}</>))}
          </ul>
        ) : (
          <fieldset disabled={busy} className="grid gap-2">
            <legend className="mb-2 text-sm font-medium">Workspaces</legend>
            <div className="grid max-h-72 gap-2 overflow-y-auto">
              {can.map((a) => (
                <label key={a.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={chosen.includes(a.id)} onChange={(e) => setChosen((c) => (e.target.checked ? [...c, a.id] : c.filter((x) => x !== a.id)))} /> {a.name}
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>{results ? 'Close' : 'Cancel'}</Button>
          {!results && <Button disabled={busy || chosen.length === 0} onClick={() => void push()}>{busy ? 'Adding…' : `Add to ${chosen.length || ''} ${chosen.length === 1 ? 'workspace' : 'workspaces'}`.replace('  ', ' ')}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
