'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, Plus } from 'lucide-react';
import type { Pipeline, Stage } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@c2b/ui/card';
import { Input } from '@c2b/ui/input';
import { api } from '@/lib/api';
import { errorMessage, useDraft, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { LoadingRows } from '../../loading-parts';

type Run = (work: () => Promise<unknown>, done: string) => Promise<boolean>;

/** The same content tried again keeps its id, so a lost answer never adds it twice; anything else gets a new one. */
function useRetryId() {
  const tried = useRef({ key: '', id: '' });
  return (key: string) => {
    if (tried.current.key !== key) tried.current = { key, id: uuidv7() };
    return tried.current.id;
  };
}

/** Settings › Pipelines: everyone sees them; owners and admins change them. */
export default function PipelinesSettingsPage() {
  const { me } = useSession();
  return <Pipelines key={me.workspace.id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function Pipelines({ canManage }: { canManage: boolean }) {
  const [live, setLive] = useState<Pipeline[] | null>(null);
  const [archived, setArchived] = useState<Pipeline[]>([]);
  const [failed, setFailed] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  /** One change at a time across the page. */
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const idFor = useRetryId();
  const gen = useRef(0);
  useUnloadWarning(name.trim() !== '');

  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const [a, b] = await Promise.all([api<Pipeline[]>('/v1/pipelines'), api<Pipeline[]>('/v1/pipelines?archived=true')]);
      if (g !== gen.current) return;
      setLive(a);
      setArchived(b);
      setFailed(false);
    } catch {
      if (g === gen.current) setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run: Run = async (work, done) => {
    if (busy) return false;
    setBusy(true);
    setNote(null);
    let ok = false;
    try {
      await work();
      ok = true;
      setNote({ ok, text: done });
    } catch (err) {
      setNote({ ok, text: errorMessage(err) });
    }
    await load();
    setBusy(false);
    return ok;
  };

  async function add(e: FormEvent) {
    e.preventDefault();
    const clean = name.trim();
    if (!clean) return;
    const id = idFor(clean);
    if (await run(() => api('/v1/pipelines', { method: 'POST', body: { id, name: clean } }), `Added “${clean}”.`)) { setName(''); idFor(''); }
  }

  return (
    <div className="grid gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Pipelines</h1>
        <p className="text-sm text-muted-foreground">The stages a deal goes through. {canManage ? 'Won and Lost always come last.' : 'Owners and admins manage them here.'}</p>
      </header>
      {note && <Alert variant={note.ok ? 'brand' : 'destructive'}><AlertTitle>{note.text}</AlertTitle></Alert>}
      {failed && <Alert variant="destructive"><AlertTitle>Could not load the pipelines.</AlertTitle><Button size="sm" variant="outline" className="mt-2 w-fit" onClick={() => void load()}>Try again</Button></Alert>}
      {!live && !failed && <LoadingRows label="Loading pipelines…" />}
      {live?.map((p) => <PipelineCard key={p.id} pipeline={p} canManage={canManage} canArchive={live.length > 1} busy={busy} run={run} />)}
      {live && canManage && (
        <form onSubmit={add} className="flex flex-wrap items-center gap-2">
          <Input aria-label="New pipeline name" placeholder="New pipeline, such as Retainers" value={name} maxLength={60} disabled={busy} onChange={(e) => setName(e.target.value)} className="w-full sm:w-72" />
          <Button type="submit" variant="outline" disabled={busy || !name.trim()}><Plus /> Add pipeline</Button>
        </form>
      )}
      {archived.length > 0 && (
        <Card>
          <CardHeader><CardTitle>Archived pipelines</CardTitle></CardHeader>
          <CardContent>
            <ul className="divide-y">
              {archived.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-2 py-2">
                  <span className="min-w-0 truncate text-sm">{p.name}</span>
                  {canManage && <Button size="sm" variant="outline" disabled={busy}
                    onClick={() => void run(() => api(`/v1/pipelines/${p.id}`, { method: 'PATCH', body: { archived: false } }), `Restored “${p.name}”.`)}>Restore</Button>}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function PipelineCard({ pipeline, canManage, canArchive, busy, run }: { pipeline: Pipeline; canManage: boolean; canArchive: boolean; busy: boolean; run: Run }) {
  const [name, setName] = useDraft(pipeline.name);
  const [stageName, setStageName] = useState('');
  const [chance, setChance] = useState('50');
  useUnloadWarning(name.trim() !== pipeline.name || stageName.trim() !== '');
  const idFor = useRetryId();
  /** Every open stage, archived ones too: the API counts positions among all of them. */
  const open = pipeline.stages.filter((s) => s.kind === 'open');
  const live = open.filter((s) => !s.archivedAt);
  const gone = open.filter((s) => s.archivedAt);
  const ends = pipeline.stages.filter((s) => s.kind !== 'open');
  const patch = (s: Stage, body: object, done: string) => run(() => api(`/v1/stages/${s.id}`, { method: 'PATCH', body }), done);
  const swap = (s: Stage, other: Stage | undefined) => { if (other) void patch(s, { position: open.indexOf(other) }, `Moved “${s.name}”.`); };

  async function addStage(e: FormEvent) {
    e.preventDefault();
    const clean = stageName.trim();
    const probability = Number(chance);
    if (!clean || !validChance(chance)) return;
    const id = idFor(`${probability}:${clean}`);
    if (await run(() => api(`/v1/pipelines/${pipeline.id}/stages`, { method: 'POST', body: { id, name: clean, probability } }), `Added “${clean}”.`)) { setStageName(''); idFor(''); }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="break-words">{pipeline.name}</CardTitle>
        {canManage && (
          <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => {
            e.preventDefault();
            void run(() => api(`/v1/pipelines/${pipeline.id}`, { method: 'PATCH', body: { name: name.trim() } }), `Renamed to “${name.trim()}”.`);
          }}>
            <Input aria-label={`Name of ${pipeline.name}`} value={name} maxLength={60} disabled={busy} onChange={(e) => setName(e.target.value)} className="h-8 w-52" />
            <Button type="submit" size="sm" variant="outline" disabled={busy || !name.trim() || name.trim() === pipeline.name}>Rename</Button>
            {canArchive && <Button type="button" size="sm" variant="ghost" disabled={busy}
              onClick={() => void run(() => api(`/v1/pipelines/${pipeline.id}`, { method: 'PATCH', body: { archived: true } }), `Archived “${pipeline.name}”.`)}>Archive</Button>}
          </form>
        )}
      </CardHeader>
      <CardContent className="grid gap-4">
        <ul className="divide-y border-y">
          {live.map((s, i) => (
            <StageRow key={s.id} stage={s} canManage={canManage} busy={busy} patch={patch}
              up={i > 0 ? () => swap(s, live[i - 1]) : undefined} down={i < live.length - 1 ? () => swap(s, live[i + 1]) : undefined} canArchive={live.length > 1} />
          ))}
          {ends.map((s) => <StageRow key={s.id} stage={s} canManage={canManage} busy={busy} patch={patch} canArchive={false} />)}
        </ul>
        {canManage && (
          <form onSubmit={addStage} className="flex flex-wrap items-center gap-2">
            <Input aria-label={`New stage in ${pipeline.name}`} placeholder="New stage" value={stageName} maxLength={60} disabled={busy} onChange={(e) => setStageName(e.target.value)} className="h-8 w-44" />
            <Chance label="Chance of winning for the new stage" value={chance} onChange={setChance} disabled={busy} />
            <Button type="submit" size="sm" variant="outline" disabled={busy || !stageName.trim() || !validChance(chance)}><Plus /> Add stage</Button>
          </form>
        )}
        {gone.length > 0 && (
          <div className="grid gap-1">
            <p className="text-sm text-muted-foreground">Archived stages</p>
            <ul>
              {gone.map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-2 py-1 text-sm">
                  <span className="min-w-0 truncate">{s.name}</span>
                  {canManage && <Button size="sm" variant="outline" disabled={busy} onClick={() => void patch(s, { archived: false }, `Restored “${s.name}”.`)}>Restore</Button>}
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

const validChance = (t: string) => /^\d{1,3}$/.test(t) && Number(t) <= 100;

function Chance({ label, value, onChange, disabled }: { label: string; value: string; onChange: (v: string) => void; disabled: boolean }) {
  return (
    <span className="flex items-center gap-1 text-sm text-muted-foreground">
      <Input aria-label={label} inputMode="numeric" value={value} maxLength={3} disabled={disabled} onChange={(e) => onChange(e.target.value)} className="h-8 w-16 text-right" />%
    </span>
  );
}

function StageRow({ stage, canManage, busy, patch, up, down, canArchive }: {
  stage: Stage; canManage: boolean; busy: boolean; patch: (s: Stage, body: object, done: string) => Promise<boolean>;
  up?: () => void; down?: () => void; canArchive: boolean;
}) {
  const [name, setName] = useDraft(stage.name);
  const [chance, setChance] = useDraft(String(stage.probability));
  const clean = name.trim();
  const body = { ...(clean !== stage.name && { name: clean }), ...(Number(chance) !== stage.probability && { probability: Number(chance) }) };
  useUnloadWarning(canManage && Object.keys(body).length > 0);
  const badge = stage.kind !== 'open' && <Badge variant={stage.kind === 'won' ? 'success' : 'secondary'}>{stage.kind === 'won' ? 'Won' : 'Lost'}</Badge>;
  if (!canManage) {
    return <li className="flex items-center justify-between gap-2 py-2 text-sm"><span className="flex min-w-0 items-center gap-2"><span className="truncate">{stage.name}</span>{badge}</span><span className="text-muted-foreground">{stage.probability}%</span></li>;
  }
  return (
    <li className="py-2">
      <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); void patch(stage, body, `Saved “${clean}”.`); }}>
        <Input aria-label={`Name of ${stage.name}`} value={name} maxLength={60} disabled={busy} onChange={(e) => setName(e.target.value)} className="h-8 w-44" />
        <Chance label={`Chance of winning in ${stage.name}`} value={chance} onChange={setChance} disabled={busy} />
        <Button type="submit" size="sm" variant="outline" disabled={busy || !clean || !validChance(chance) || Object.keys(body).length === 0}>Save</Button>
        {badge}
        {stage.kind === 'open' && (
          <span className="flex items-center gap-1 sm:ml-auto">
            <Button type="button" size="icon" variant="ghost" className="size-8" aria-label={`Move ${stage.name} up`} disabled={busy || !up} onClick={up}><ArrowUp /></Button>
            <Button type="button" size="icon" variant="ghost" className="size-8" aria-label={`Move ${stage.name} down`} disabled={busy || !down} onClick={down}><ArrowDown /></Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy || !canArchive} onClick={() => void patch(stage, { archived: true }, `Archived “${stage.name}”.`)}>Archive</Button>
          </span>
        )}
      </form>
    </li>
  );
}
