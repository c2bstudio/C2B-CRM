'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Plus, Trash2 } from 'lucide-react';
import { createSegmentInput, segmentRules, type CustomField, type Member, type Segment, type SegmentCondition, type SegmentPreview, type SegmentRules, type Tag } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { errorMessage, useDirtyGuard } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';

interface Lists { tags: Tag[]; members: Member[]; fields: CustomField[] }
type Kind = SegmentCondition['kind'];
const KINDS: Record<Kind, string> = { tag: 'Tag', owner: 'Owner', filled: 'Has details', source: 'Source', custom: 'Custom field', added: 'Date added', active: 'Activity' };
const OPS: Record<Kind, [is: string, not: string]> = {
  tag: ['has', 'does not have'], owner: ['is', 'is not'], filled: ['has', 'does not have'], source: ['is', 'is not'], custom: ['is', 'is not'],
  added: ['added in the last', 'added more than'], active: ['something happened in the last', 'nothing happened in the last'],
};

/** Contacts › Segments: groups kept as rules, always up to date. */
export default function SegmentsPage() {
  const { me } = useSession();
  return <Segments key={me.workspace.id} canWrite={me.role !== 'viewer'} />;
}

function Segments({ canWrite }: { canWrite: boolean }) {
  const [segments, setSegments] = useState<Segment[] | null>(null);
  const [lists, setLists] = useState<Lists | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Segment | null>(null);
  const [busy, setBusy] = useState(false);
  const gen = useRef(0);
  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const [found, tags, members, fields] = await Promise.all([api<Segment[]>('/v1/segments'), api<Tag[]>('/v1/tags'), api<Member[]>('/v1/members'), api<CustomField[]>('/v1/custom-fields?entity=contact')]);
      if (g !== gen.current) return;
      setSegments(found);
      setLists({ tags, members, fields: fields.filter((f) => !f.archived) });
      setError(null);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);

  async function remove(s: Segment) {
    if (busy || !confirm(`Delete the segment ${s.name}? Its contacts stay.`)) return;
    setBusy(true);
    try {
      await api(`/v1/segments/${s.id}?expectedRevision=${s.revision}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      await load(); // what it is now, before anyone confirms again
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid grid-cols-1 gap-6">
      <Link href="/contacts" className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Contacts</Link>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold">Segments</h1><p className="text-sm text-muted-foreground">Groups of contacts that keep themselves up to date.</p></div>
        {canWrite && lists && !editing && <Button disabled={busy} onClick={() => setEditing({ id: uuidv7(), name: '', rules: { match: 'all', conditions: [] }, revision: -1 })}><Plus /> New segment</Button>}
      </header>
      {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error} <Button variant="outline" size="sm" onClick={() => void load()}>Try again</Button></div>}
      {!segments && !error && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
      {editing && lists && <Editor key={editing.id} segment={editing} lists={lists} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load(); }} />}
      {segments && lists && (
        <Card className="gap-0 py-0">
          {segments.length === 0 && <p className="p-8 text-center text-sm text-muted-foreground">No segments yet.{canWrite && ' Make one to find the same group again with one click.'}</p>}
          {segments.length > 0 && (
            <ul className="divide-y">
              {segments.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <div className="min-w-0"><p className="font-medium break-words">{s.name}</p><p className="text-sm break-words text-muted-foreground">{s.rules.conditions.map((c) => describe(c, lists)).join(s.rules.match === 'all' ? ' and ' : ' or ')}</p></div>
                  <div className="flex flex-wrap gap-2">
                    <Button asChild size="sm" variant="outline"><Link href={`/contacts?segment=${s.id}`} aria-label={`See contacts in ${s.name}`}>See contacts</Link></Button>
                    {canWrite && <Button size="sm" variant="ghost" disabled={busy || !!editing} aria-label={`Edit ${s.name}`} onClick={() => setEditing(s)}>Edit</Button>}
                    {canWrite && <Button size="sm" variant="ghost" disabled={busy || !!editing} aria-label={`Delete ${s.name}`} onClick={() => void remove(s)}>Delete</Button>}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </div>
  );
}

function describe(c: SegmentCondition, l: Lists): string {
  const op = OPS[c.kind][c.op === 'is' ? 0 : 1];
  switch (c.kind) {
    case 'tag': return `${op} the tag ${l.tags.find((t) => t.id === c.tagId)?.name ?? '(deleted)'}`;
    case 'owner': return `owner ${op} ${c.ownerId ? l.members.find((m) => m.userId === c.ownerId)?.name ?? '(left the team)' : 'nobody'}`;
    case 'filled': return `${op} ${c.field === 'email' ? 'an' : 'a'} ${c.field}`;
    case 'source': return `source ${op} ${c.value}`;
    case 'custom': return `${l.fields.find((f) => f.key === c.field)?.label ?? c.field} ${op} ${c.value === 'true' ? 'ticked' : c.value === 'false' ? 'not ticked' : c.value}`;
    default: return `${op} ${c.days} days${c.kind === 'added' && c.op === 'is_not' ? ' ago' : ''}`;
  }
}

function starting(kind: Kind, l: Lists): SegmentCondition {
  switch (kind) {
    case 'tag': return { kind, op: 'is', tagId: l.tags[0]?.id ?? '' };
    case 'owner': return { kind, op: 'is', ownerId: null };
    case 'filled': return { kind, op: 'is', field: 'email' };
    case 'source': return { kind, op: 'is', value: '' };
    case 'custom': return { kind, op: 'is', field: l.fields[0]?.key ?? '', value: l.fields[0]?.type === 'checkbox' ? 'true' : '' };
    default: return { kind, op: 'is', days: 30 };
  }
}

function Editor({ segment, lists, onClose, onSaved }: { segment: Segment; lists: Lists; onClose: () => void; onSaved: () => void }) {
  const isNew = segment.revision < 0;
  const [name, setName] = useState(segment.name);
  const [match, setMatch] = useState<SegmentRules['match']>(segment.rules.match);
  // Each keeps a number, so removing one never moves what is typed into another.
  const nextKey = useRef(segment.rules.conditions.length);
  const [rows, setRows] = useState(() => segment.rules.conditions.map((c, key) => ({ key, c })));
  const [preview, setPreview] = useState<{ of: string; found: SegmentPreview | null; error: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const guard = useDirtyGuard(onClose);
  const kinds = (Object.keys(KINDS) as Kind[]).filter((k) => (k !== 'tag' || lists.tags.length) && (k !== 'custom' || lists.fields.length));
  const set = (key: number, c: SegmentCondition) => { guard.touch(); setRows((r) => r.map((x) => (x.key === key ? { key, c } : x))); };

  const checked = segmentRules.safeParse({ match, conditions: rows.map((r) => r.c) });
  const ready = checked.success ? JSON.stringify(checked.data) : null;
  useEffect(() => {
    if (!ready) return;
    let live = true;
    const t = setTimeout(() => {
      api<SegmentPreview>('/v1/segments/preview', { method: 'POST', body: JSON.parse(ready) as object }).then(
        (found) => { if (live) setPreview({ of: ready, found, error: null }); }, (err) => { if (live) setPreview({ of: ready, found: null, error: errorMessage(err) }); });
    }, 400);
    return () => { live = false; clearTimeout(t); };
  }, [ready]);
  const shown = preview?.of === ready ? preview : null;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const parsed = createSegmentInput.safeParse({ id: segment.id, name, rules: { match, conditions: rows.map((r) => r.c) } });
    if (!parsed.success) return setError(parsed.error.issues[0]?.message ?? 'Check the segment');
    setBusy(true);
    setError(null);
    const { id, ...body } = parsed.data;
    try {
      await (isNew ? api('/v1/segments', { method: 'POST', body: { id, ...body } }) : api(`/v1/segments/${id}`, { method: 'PATCH', body: { ...body, expectedRevision: segment.revision } }));
      guard.clean();
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle className="text-base">{isNew ? 'New segment' : `Edit ${segment.name}`}</CardTitle></CardHeader>
      <CardContent>
        <form onSubmit={(e) => void save(e)} noValidate className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" htmlFor="s-name"><Input id="s-name" value={name} maxLength={100} disabled={busy} placeholder="Such as Clients gone quiet" onChange={(e) => { guard.touch(); setName(e.target.value); }} /></Field>
            <Field label="A contact is in it when" htmlFor="s-match"><NativeSelect id="s-match" value={match} disabled={busy} onChange={(e) => { guard.touch(); setMatch(e.target.value as SegmentRules['match']); }}><option value="all">All of these are true</option><option value="any">Any of these is true</option></NativeSelect></Field>
          </div>
          <ul className="grid gap-3">
            {rows.map(({ key, c }, n) => (
              <li key={key} className="flex flex-wrap items-center gap-2 rounded-md border p-3">
                <NativeSelect aria-label={`Condition ${n + 1}`} className="w-auto" value={c.kind} disabled={busy} onChange={(e) => set(key, starting(e.target.value as Kind, lists))}>{kinds.map((k) => <option key={k} value={k}>{KINDS[k]}</option>)}</NativeSelect>
                {c.kind === 'custom' && (
                  <NativeSelect aria-label={`Field ${n + 1}`} className="w-auto" value={c.field} disabled={busy}
                    onChange={(e) => set(key, { ...c, field: e.target.value, value: lists.fields.find((f) => f.key === e.target.value)?.type === 'checkbox' ? 'true' : '' })}>
                    {!lists.fields.some((f) => f.key === c.field) && <option value={c.field}>(deleted)</option>}
                    {lists.fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
                  </NativeSelect>
                )}
                <NativeSelect aria-label={`How ${n + 1}`} className="w-auto max-w-full" value={c.op} disabled={busy} onChange={(e) => set(key, { ...c, op: e.target.value as 'is' })}><option value="is">{OPS[c.kind][0]}</option><option value="is_not">{OPS[c.kind][1]}</option></NativeSelect>
                <Value c={c} n={n} lists={lists} busy={busy} onChange={(next) => set(key, next)} />
                <Button type="button" variant="ghost" size="icon" className="ml-auto" aria-label={`Remove condition ${n + 1}`} disabled={busy} onClick={() => { guard.touch(); setRows((r) => r.filter((x) => x.key !== key)); }}><Trash2 /></Button>
              </li>
            ))}
          </ul>
          {rows.length < 10 && <Button type="button" variant="outline" size="sm" className="w-fit" disabled={busy} onClick={() => { guard.touch(); setRows((r) => [...r, { key: nextKey.current++, c: starting(kinds[0]!, lists) }]); }}><Plus /> Add a condition</Button>}
          <div role="status" className="text-sm text-muted-foreground">
            {!rows.length ? 'Add a condition to see who matches.' : !ready ? 'Finish the conditions to see who matches.' : !shown ? 'Counting…' : shown.error ? <span className="text-destructive">{shown.error}</span>
              : `${shown.found!.count === 1 ? '1 contact' : `${shown.found!.count} contacts`} now${shown.found!.count ? `: ${shown.found!.sample.map((s) => s.name).join(', ')}${shown.found!.count > shown.found!.sample.length ? '…' : ''}` : '.'}`}
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save segment'}</Button><Button type="button" variant="outline" disabled={busy} onClick={guard.close}>Cancel</Button></div>
        </form>
      </CardContent>
    </Card>
  );
}

function Value({ c, n, lists, busy, onChange }: { c: SegmentCondition; n: number; lists: Lists; busy: boolean; onChange: (c: SegmentCondition) => void }) {
  const same = { 'aria-label': `Value ${n + 1}`, disabled: busy, className: 'w-auto min-w-0 max-w-full' };
  switch (c.kind) {
    case 'tag': return <NativeSelect {...same} value={c.tagId} onChange={(e) => onChange({ ...c, tagId: e.target.value })}>{!lists.tags.some((t) => t.id === c.tagId) && <option value={c.tagId}>(deleted)</option>}{lists.tags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</NativeSelect>;
    case 'owner': return (
      <NativeSelect {...same} value={c.ownerId ?? ''} onChange={(e) => onChange({ ...c, ownerId: e.target.value || null })}>
        <option value="">nobody</option>{c.ownerId && !lists.members.some((m) => m.userId === c.ownerId) && <option value={c.ownerId}>(left the team)</option>}{lists.members.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
      </NativeSelect>
    );
    case 'filled': return <NativeSelect {...same} value={c.field} onChange={(e) => onChange({ ...c, field: e.target.value as 'email' })}>{(['email', 'phone', 'company', 'source'] as const).map((f) => <option key={f} value={f}>{f === 'email' ? 'an' : 'a'} {f}</option>)}</NativeSelect>;
    case 'source': return <Input {...same} value={c.value} maxLength={100} onChange={(e) => onChange({ ...c, value: e.target.value })} />;
    case 'custom': {
      const field = lists.fields.find((f) => f.key === c.field);
      if (field?.type === 'checkbox') return <NativeSelect {...same} value={c.value} onChange={(e) => onChange({ ...c, value: e.target.value })}><option value="true">ticked</option><option value="false">not ticked</option></NativeSelect>;
      if (field?.type === 'select') return <NativeSelect {...same} value={c.value} onChange={(e) => onChange({ ...c, value: e.target.value })}><option value="">Choose…</option>{field.options.map((o) => <option key={o} value={o}>{o}</option>)}</NativeSelect>;
      return <Input {...same} type={field?.type === 'date' ? 'date' : 'text'} inputMode={field?.type === 'number' ? 'decimal' : undefined} value={c.value} maxLength={200} onChange={(e) => onChange({ ...c, value: e.target.value })} />;
    }
    default: return <span className="flex items-center gap-2 text-sm"><Input {...same} type="number" min={1} max={3650} className="w-24" value={Number.isNaN(c.days) ? '' : c.days} onChange={(e) => onChange({ ...c, days: e.target.valueAsNumber })} /> days{c.kind === 'added' && c.op === 'is_not' && ' ago'}</span>;
  }
}
