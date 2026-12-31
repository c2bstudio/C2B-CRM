'use client';

import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, FlaskConical, Power, PowerOff, Trash2 } from 'lucide-react';
import {
  createWorkflowInput, leadStatus, updateWorkflowInput, WORKFLOW_TEMPLATES, WORKFLOW_TRIGGERS,
  type BookingPage, type CreateWorkflowInput, type Form, type Member, type Pipeline, type Tag, type UpdateWorkflowInput, type WhatsappTemplate, type Workflow, type WorkflowTemplate, type WorkflowTest, type WorkflowTriggerKind,
} from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage, SavedNote, useSave, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { STATUS_LABEL } from '../../leads/status';
import { LiveBadge } from '../live-badge';
import { STEP, SUBJECT, TRIGGER } from '../words';
import { Runs } from './runs';
import { StepList, toDraft, toInput } from './steps';
import { LoadingRecord } from '../../loading-parts';

const back = <Link href="/workflows" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Workflows</Link>;

export default function WorkflowEditPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useSession();
  const canManage = me.role === 'owner' || me.role === 'admin';
  const key = useSearchParams().get('template');
  const template = WORKFLOW_TEMPLATES.find((t) => t.key === key);
  if (id !== 'new') return <Existing key={id} id={id} canManage={canManage} />;
  return (
    <div className="grid grid-cols-1 gap-6">
      {back}
      <h1 className="text-2xl font-semibold">New workflow</h1>
      {canManage ? <Editor key={template?.key} template={template} /> : <p className="text-sm text-muted-foreground">Owners and admins build workflows.</p>}
    </div>
  );
}

function Existing({ id, canManage }: { id: string; canManage: boolean }) {
  const router = useRouter();
  const [workflow, setWorkflow] = useState<Workflow | null>(null);
  const [error, setError] = useState<{ text: string; gone?: boolean } | null>(null);
  const [version, setVersion] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);

  const show = useCallback((w: Workflow) => { setWorkflow(w); setVersion((v) => v + 1); setDirty(false); setError(null); }, []);
  const gen = useRef(0);
  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const latest = await api<Workflow>(`/v1/workflows/${id}`);
      if (live.current && g === gen.current) show(latest);
    } catch (err) {
      if (live.current && g === gen.current) setError({ text: errorMessage(err), gone: err instanceof ApiFailure && err.status === 404 });
    }
  }, [id, show]);
  useEffect(() => {
    live.current = true;
    void load();
    return () => { live.current = false; };
  }, [load]);

  if (!workflow) {
    return (
      <div className="grid gap-4">
        {back}
        {error
          ? <Alert variant="destructive"><AlertTitle>{error.gone ? 'This workflow was not found. It may have been deleted.' : error.text}</AlertTitle>
            {!error.gone && <Button size="sm" variant="outline" className="mt-2 w-fit" onClick={() => void load()}>Try again</Button>}</Alert>
          : <LoadingRecord />}
      </div>
    );
  }
  const w = workflow;

  async function act(work: () => Promise<Workflow | null>) {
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
  const setLive = (on: boolean) => act(() => api<Workflow>(`/v1/workflows/${id}/live`, { method: 'PUT', body: { live: on, expectedRevision: w.revision } }));
  const remove = () => {
    if (confirm(`Delete the workflow ${w.name}? Whatever is still going stops where it is.`)) {
      void act(async () => { await api(`/v1/workflows/${id}`, { method: 'DELETE' }); if (live.current) router.push('/workflows'); return null; });
    }
  };

  return (
    <div className="grid grid-cols-1 gap-6">
      {back}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="truncate text-2xl font-semibold">{w.name}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <LiveBadge live={w.live} />
            {w.unpublished && <Badge variant="outline">Changes not published</Badge>}
          </div>
        </div>
        {canManage && (
          <div className="grid justify-items-end gap-1">
            <div className="flex flex-wrap gap-2">
              {w.live && <Button variant="outline" disabled={busy || dirty} onClick={() => void setLive(false)}><PowerOff /> Turn off</Button>}
              {(!w.live || w.unpublished) && <Button disabled={busy || dirty} onClick={() => void setLive(true)}><Power /> {w.live ? 'Publish changes' : 'Turn on'}</Button>}
            </div>
            {dirty && <p className="text-xs text-muted-foreground">Save your changes first.</p>}
          </div>
        )}
      </header>
      {error && (
        <Alert variant="destructive">
          <AlertTitle>{error.text}</AlertTitle>
          <Button size="sm" variant="outline" className="mt-2 w-fit" disabled={busy} onClick={() => void load()}>Load the latest</Button>
        </Alert>
      )}
      <Editor key={version} workflow={w} canManage={canManage} locked={busy} onDirty={() => setDirty(true)} onSaved={show} />
      <TryIt workflow={w} dirty={dirty} />
      <Runs workflowId={id} canManage={canManage} />
      {canManage && <Button variant="ghost" className="w-fit" disabled={busy} onClick={remove}><Trash2 /> Delete workflow</Button>}
    </div>
  );
}

/** Makes a workflow, or changes its draft. */
function Editor({ workflow: w, template, canManage = true, locked = false, onDirty, onSaved }: { workflow?: Workflow; template?: WorkflowTemplate; canManage?: boolean; locked?: boolean; onDirty?: () => void; onSaved?: (w: Workflow) => void }) {
  const router = useRouter();
  const [newId] = useState(uuidv7); // the same on every try, so a retry never makes a second one
  const create = useSave(createWorkflowInput);
  const update = useSave(updateWorkflowInput);
  const { error, busy, done } = w ? update : create;
  const from = w ?? template;
  const [name, setName] = useState(from?.name ?? '');
  const [kind, setKind] = useState<WorkflowTriggerKind>(from?.trigger.kind ?? 'lead_created');
  const [match, setMatch] = useState(from?.trigger.match ?? '');
  const [steps, setSteps] = useState(() => (from?.steps ?? []).map((s) => toDraft(s, WORKFLOW_TRIGGERS[from!.trigger.kind])));
  const [touched, setTouched] = useState(false);
  useUnloadWarning(touched);
  const lists = useLists();
  const touch = () => { setTouched(true); onDirty?.(); };
  const off = busy || locked || !canManage;

  function save() {
    const body = { name, trigger: { kind, match: match || null }, steps: steps.map(toInput) };
    if (w) {
      void update.run({ ...body, expectedRevision: w.revision }, async (data: UpdateWorkflowInput) => {
        const saved = await api<Workflow>(`/v1/workflows/${w.id}`, { method: 'PATCH', body: data });
        setTouched(false);
        onSaved?.(saved);
      });
    } else {
      void create.run({ ...body, id: newId }, async (data: CreateWorkflowInput) => {
        await api<Workflow>('/v1/workflows', { method: 'POST', body: data });
        setTouched(false);
        router.replace(`/workflows/${data.id}`);
      });
    }
  }

  const choices: { label: string; any: string; options: [string, string][] } | null =
    kind === 'lead_status' ? { label: 'Which status', any: 'Any status', options: leadStatus.options.map((s) => [s, STATUS_LABEL[s]]) }
      : kind === 'lead_tagged' || kind === 'contact_tagged' ? { label: 'Which tag', any: 'Any tag', options: lists.tags.map((t) => [t.id, t.name]) }
        : kind === 'deal_stage' ? { label: 'Which stage', any: 'Any stage', options: lists.pipelines.flatMap((p) => p.stages.filter((s) => !s.archivedAt).map((s): [string, string] => [s.id, lists.pipelines.length > 1 ? `${p.name}: ${s.name}` : s.name])) }
          : kind === 'form_submitted' ? { label: 'Which form', any: 'Any form', options: lists.forms.filter((f) => !f.archived).map((f) => [f.id, f.name]) }
            : kind === 'lead_booked' || kind === 'lead_missed' || kind === 'contact_missed' ? { label: 'Which booking page', any: 'Any booking page', options: lists.bookings.filter((b) => !b.archived).map((b) => [b.id, b.name]) }
              : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>What it does</CardTitle>
        <CardDescription>{w?.live ? 'Whatever is going now finishes the way it started. Changes count once you publish them.' : 'Nothing happens until you turn it on.'}</CardDescription>
      </CardHeader>
      <CardContent>
        <form method="post" noValidate onSubmit={(e) => { e.preventDefault(); if (!off) save(); }} className="grid min-w-0 gap-5">
          {lists.failed && <Alert variant="destructive"><AlertTitle>Some of your tags, people, stages, forms, booking pages or WhatsApp templates did not load, so they cannot be picked. Reload the page to try again.</AlertTitle></Alert>}
          <Field label="Name" htmlFor="w-name"><Input id="w-name" autoComplete="off" maxLength={100} placeholder="Call new leads" disabled={off} value={name} onChange={(e) => { setName(e.target.value); touch(); }} /></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Starts when" htmlFor="w-kind">
              <NativeSelect id="w-kind" value={kind} disabled={off} onChange={(e) => { setKind(e.target.value as WorkflowTriggerKind); setMatch(''); touch(); }}>
                {(Object.keys(WORKFLOW_TRIGGERS) as WorkflowTriggerKind[]).map((k) => <option key={k} value={k}>{TRIGGER[k]}</option>)}
              </NativeSelect>
            </Field>
            {choices && (
              <Field label={choices.label} htmlFor="w-match">
                <NativeSelect id="w-match" value={match} disabled={off} onChange={(e) => { setMatch(e.target.value); touch(); }}>
                  <option value="">{choices.any}</option>
                  {match && !choices.options.some(([v]) => v === match) && <option value={match}>{lists.loading ? 'Loading…' : 'No longer there'}</option>}
                  {choices.options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
                </NativeSelect>
              </Field>
            )}
          </div>
          <div className="grid min-w-0 gap-2">
            <h2 className="text-sm font-medium">Then, in this order</h2>
            <StepList label="steps" subject={WORKFLOW_TRIGGERS[kind]} tags={lists.tags} members={lists.members} templates={lists.templates} disabled={off} steps={steps} onChange={(next) => { setSteps(next); touch(); }} />
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {canManage && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <SavedNote show={done} />
              <Button type="submit" disabled={off}>{busy ? 'Saving…' : w ? 'Save draft' : 'Create workflow'}</Button>
            </div>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

/** What the pickers offer. One that fails leaves the others usable. */
function useLists() {
  const [lists, setLists] = useState({ tags: [] as Tag[], members: [] as Member[], pipelines: [] as Pipeline[], forms: [] as Form[], bookings: [] as BookingPage[], templates: [] as WhatsappTemplate[], failed: false, loading: true });
  useEffect(() => {
    let live = true;
    void Promise.allSettled([api<Tag[]>('/v1/tags'), api<Member[]>('/v1/members'), api<Pipeline[]>('/v1/pipelines'), api<Form[]>('/v1/forms'), api<BookingPage[]>('/v1/booking-pages'), api<WhatsappTemplate[]>('/v1/whatsapp/templates')]).then(([t, m, p, f, b, w]) => {
      if (!live) return;
      const value = <T,>(r: PromiseSettledResult<T[]>) => (r.status === 'fulfilled' ? r.value : []);
      setLists({ tags: value(t), members: value(m), pipelines: value(p), forms: value(f), bookings: value(b), templates: value(w).filter((x) => x.status === 'approved' && x.usable), failed: [t, m, p, f, b, w].some((r) => r.status === 'rejected'), loading: false });
    });
    return () => { live = false; };
  }, []);
  return lists;
}

/** Shows what the saved draft would do to a real record, changing nothing. */
function TryIt({ workflow: w, dirty }: { workflow: Workflow; dirty: boolean }) {
  const subject = SUBJECT[WORKFLOW_TRIGGERS[w.trigger.kind]];
  const [records, setRecords] = useState<{ id: string; name: string }[] | null>(null);
  const [recordId, setRecordId] = useState('');
  const [result, setResult] = useState<WorkflowTest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Goes up with each saved draft: an answer about an earlier one is not shown. */
  const draft = useRef(0);
  useEffect(() => {
    let live = true;
    setRecords(null);
    setRecordId('');
    setResult(null);
    api<{ items: { id: string; name?: string; title?: string }[] }>(`${subject.list}?limit=20`).then(
      (p) => { if (live) setRecords(p.items.map((r) => ({ id: r.id, name: r.name ?? r.title ?? '' }))); },
      (err) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, [subject.list]);
  useEffect(() => { draft.current++; setResult(null); }, [w.revision]);

  async function run() {
    const asked = draft.current;
    setBusy(true);
    setError(null);
    try {
      const next = await api<WorkflowTest>(`/v1/workflows/${w.id}/test`, { method: 'POST', body: { recordId } });
      if (asked === draft.current) setResult(next);
    } catch (err) {
      if (asked !== draft.current) return;
      setResult(null);
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Try it</CardTitle><CardDescription>See what the saved draft would do to one of your records. Nothing is changed.</CardDescription></CardHeader>
      <CardContent className="grid gap-3 text-sm">
        {records?.length === 0
          ? <p className="text-muted-foreground">Add a {subject.one} first.</p>
          : (
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-full sm:w-64">
                <NativeSelect aria-label={`Which ${subject.one}`} disabled={!records || busy} value={recordId} onChange={(e) => { setRecordId(e.target.value); setResult(null); }}>
                  <option value="" disabled>{records ? `Pick a ${subject.one}` : 'Loading…'}</option>
                  {records?.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </NativeSelect>
              </div>
              <Button variant="outline" disabled={!recordId || busy || dirty} onClick={() => void run()}><FlaskConical /> {busy ? 'Trying…' : 'Try'}</Button>
              {dirty && <span className="text-xs text-muted-foreground">Save your changes first.</span>}
            </div>
          )}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div role="status">
          {result && (result.steps.length === 0
            ? <p className="text-muted-foreground">Nothing: it has no steps yet.</p>
            : <ol className="grid gap-1">{result.steps.map((s, i) => <li key={`${s.stepId}-${i}`}><span className="text-muted-foreground">{STEP[s.kind as keyof typeof STEP]}:</span> {s.detail}</li>)}</ol>)}
        </div>
      </CardContent>
    </Card>
  );
}
