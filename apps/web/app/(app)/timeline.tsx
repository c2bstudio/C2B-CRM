'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { History, MessageSquareText, PhoneCall, Pencil, Trash2 } from 'lucide-react';
import type { CustomEntity, Member, Note, NoteKind, TimelineItem, TimelinePage } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@c2b/ui/card';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api } from '@/lib/api';
import { errorMessage, useUnloadWarning } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';
import { LoadingLines } from './loading-parts';

const FILTERS: [string, string][] = [['', 'Everything'], ['note', 'Notes'], ['call', 'Calls'], ['change', 'Changes']];
const NOUN: Record<string, string> = { contact: 'contact', company: 'company', lead: 'lead', quote: 'quote', contract: 'contract', invoice: 'invoice', project: 'project' };
const VERB: Record<string, string> = { created: 'added', updated: 'edited', deleted: 'deleted', converted: 'converted' };
const FILE_VERB: Record<string, string> = { file_added: 'added a file to', file_deleted: 'deleted a file from', file_shared: 'showed the client a file on', file_hidden: 'hid a file from the client on' };
const HOW: Record<string, string> = { whatsapp: 'on WhatsApp', instagram: 'on Instagram', linkedin: 'on LinkedIn', email: 'by email', phone: 'by phone' };
const ago = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

/** "3 hours ago", "yesterday"; past a week, the date. */
function when(iso: string): string {
  const s = (Date.parse(iso) - Date.now()) / 1000;
  const abs = Math.abs(s);
  if (abs < 60) return 'just now';
  if (abs < 3600) return ago.format(Math.round(s / 60), 'minute');
  if (abs < 86_400) return ago.format(Math.round(s / 3600), 'hour');
  if (abs < 7 * 86_400) return ago.format(Math.round(s / 86_400), 'day');
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** "edited this contact: email, phone", "added a quote". */
function describe(item: TimelineItem, entity: CustomEntity, recordId: string): string {
  const [thing, verb = ''] = (item.action ?? '').split('.');
  if (thing === 'sms') return 'sent an SMS';
  if (thing === 'consent') return `noted that they ${verb === 'given' ? 'agreed to' : 'do not want'} ${item.fields?.[0] === 'sms' ? 'SMS' : 'WhatsApp messages'}`;
  if (thing === 'meeting') return verb === 'missed' ? 'marked a meeting as missed' : `${verb} a meeting`;
  const type = item.subject?.type ?? entity;
  const self = type === entity && item.subject?.id === recordId;
  const noun = NOUN[type] ?? type;
  const what = self ? `this ${noun}` : `${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun}`;
  // The channel ends the action's name; entries from before that had it as their first field.
  if (verb.startsWith('followed_up')) return `followed up ${what} ${HOW[verb.slice('followed_up_'.length) || (item.fields?.[0] ?? '')] ?? ''}`.trim();
  if (verb.startsWith('file_')) return `${FILE_VERB[verb] ?? 'changed a file on'} ${what}`;
  const done = VERB[verb] ?? verb.replace(/_/g, ' ');
  return `${done} ${what}${item.fields?.length ? `: ${item.fields.join(', ')}` : ''}`;
}

/** A record's notes, calls and history, newest first, with adding and editing your own notes. */
export function Timeline({ entity, recordId, members, canWrite, changes = 0 }: { entity: CustomEntity; recordId: string; members: Member[]; canWrite: boolean; /** Goes up when the record was changed on the page: the list is read again. */ changes?: number }) {
  const [filter, setFilter] = useState('');
  const [items, setItems] = useState<TimelineItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [kind, setKind] = useState<NoteKind>('note');
  const [body, setBody] = useState('');
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  /** One write at a time. */
  const [busy, setBusy] = useState(false);
  /** A sent add keeps its id until answered, so a retry never adds it twice. */
  const pendingId = useRef<string | null>(null);
  /** Bumped by every fresh load: an older answer never replaces a newer list. */
  const gen = useRef(0);

  /** The note being edited, while it is one of the rows: one that is not there is not looked for. */
  const edited = useRef<string | null>(null);
  useEffect(() => { edited.current = editing && items?.some((i) => i.id === editing.id) ? editing.id : null; }, [editing, items]);
  const load = useCallback(async (after: string | null, keep = false) => {
    const my = after ? gen.current : ++gen.current;
    if (!after && !keep) setItems(null);
    setLoading(true);
    setError(null);
    try {
      const read = (from: string | null) => api<TimelinePage>(`/v1/timeline?${new URLSearchParams({ entity, id: recordId, ...(filter && { kinds: filter }), ...(from && { cursor: from }) })}`);
      let page = await read(after);
      const found = page.items;
      // A note half written further down stays in view: read on until it is there, or is gone.
      while (keep && gen.current === my && page.nextCursor && edited.current && !found.some((i) => i.id === edited.current)) {
        page = await read(page.nextCursor);
        found.push(...page.items);
      }
      if (gen.current !== my) return;
      setItems((cur) => (after ? [...(cur ?? []), ...found] : found));
      setCursor(page.nextCursor);
    } catch (err) {
      if (gen.current === my) setError(errorMessage(err));
    } finally {
      if (gen.current === my) setLoading(false);
    }
  }, [entity, recordId, filter]);
  useEffect(() => { void load(null); }, [load]);
  /** The load for the filter shown now, so a write's refresh follows a filter changed meanwhile. */
  const latest = useRef(load);
  useEffect(() => { latest.current = load; }, [load]);
  /** The rows stay while it looks, and so does a note half written in one of them. */
  const seen = useRef(changes);
  useEffect(() => {
    if (seen.current === changes) return;
    seen.current = changes;
    void latest.current(null, true);
  }, [changes]);

  // A half-written note is not lost to a stray reload or tab close.
  const dirty = body.trim() !== '' || editing !== null;
  useUnloadWarning(dirty);

  async function write(work: () => Promise<unknown>, after: () => void) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
      after();
      await latest.current(null, true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function add(e: FormEvent) {
    e.preventDefault();
    const text = body.trim();
    if (!text) return;
    const id = pendingId.current ?? uuidv7();
    pendingId.current = id;
    void write(() => api<Note>('/v1/notes', { method: 'POST', body: { id, entity, recordId, kind, body: text } }), () => { pendingId.current = null; setBody(''); });
  }

  /** What was typed into a note that is not in the list any more. */
  const stray = editing && items && !loading && !items.some((i) => i.id === editing.id) ? editing : null;

  const name = (id: string | null) => (id ? members.find((m) => m.userId === id)?.name ?? 'A former member' : 'The system');

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle className="text-base">Timeline</CardTitle>
        <NativeSelect aria-label="Show" value={filter} onChange={(e) => setFilter(e.target.value)} className="h-8 w-auto">
          {FILTERS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </NativeSelect>
      </CardHeader>
      <CardContent className="grid gap-4">
        {canWrite && (
          <form onSubmit={add} className="grid gap-2">
            <label htmlFor={`note-${recordId}`} className="sr-only">{kind === 'call' ? 'What was said on the call' : 'Note'}</label>
            <Textarea id={`note-${recordId}`} value={body} onChange={(e) => { setBody(e.target.value); pendingId.current = null; }} maxLength={10000} rows={3} disabled={busy}
              placeholder={kind === 'call' ? 'What was said on the call…' : 'Add a note…'} />
            <div className="flex flex-wrap items-center gap-2">
              <NativeSelect aria-label="Kind" value={kind} onChange={(e) => setKind(e.target.value as NoteKind)} className="h-8 w-auto" disabled={busy}>
                <option value="note">Note</option>
                <option value="call">Call log</option>
              </NativeSelect>
              <Button type="submit" size="sm" disabled={busy || !body.trim()}>{busy ? 'Saving…' : kind === 'call' ? 'Log call' : 'Add note'}</Button>
            </div>
          </form>
        )}

        {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
        {stray && (
          <Alert role="status">
            <AlertTitle>The note you were editing is not in this list now</AlertTitle>
            <AlertDescription className="grid gap-2">
              <p>{cursor ? 'It may be further down (Show older), hidden by the filter, or deleted.' : filter ? 'It is hidden by the filter, or deleted.' : 'It was deleted.'} This is what you typed:</p>
              <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words">{stray.body}</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" disabled={busy || body.trim() !== ''} onClick={() => { setBody(stray.body); pendingId.current = null; setEditing(null); }}>Move to a new note</Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(null)}>Discard</Button>
              </div>
              {body.trim() !== '' && <p>Add or clear the note above first to move this one there.</p>}
            </AlertDescription>
          </Alert>
        )}
        {items === null && !error && <LoadingLines label="Loading the timeline…" />}
        {items?.length === 0 && <p className="text-sm text-muted-foreground">{filter ? 'Nothing of this kind yet.' : 'Nothing has happened here yet.'}</p>}

        {items && items.length > 0 && (
          <ol className="grid gap-3">
            {items.map((item) => {
              const Icon = item.kind === 'call' ? PhoneCall : item.kind === 'note' ? MessageSquareText : History;
              const mineEditing = editing?.id === item.id;
              return (
                <li key={item.id} className="flex gap-3">
                  <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground"><Icon className="size-4" aria-hidden /></span>
                  <div className="grid min-w-0 flex-1 gap-1">
                    <p className="text-sm">
                      <span className="font-medium">{name(item.actorId)}</span>{' '}
                      <span className="text-muted-foreground">
                        {item.kind === 'change' ? describe(item, entity, recordId) : item.kind === 'call' ? 'logged a call' : 'added a note'}
                        {' · '}<time dateTime={item.at} title={new Date(item.at).toLocaleString()}>{when(item.at)}</time>
                        {item.edited && ' · edited'}
                      </span>
                    </p>
                    {item.kind !== 'change' && !mineEditing && <p className="whitespace-pre-wrap break-words text-sm">{item.body}</p>}
                    {mineEditing && (
                      <form className="grid gap-2" onSubmit={(e) => {
                        e.preventDefault();
                        const text = editing.body.trim();
                        if (text) void write(() => api(`/v1/notes/${item.id}`, { method: 'PATCH', body: { body: text } }), () => {
                          // Also right when the list cannot be read again just now.
                          setItems((cur) => cur?.map((i) => (i.id === item.id ? { ...i, body: text, edited: true } : i)) ?? cur);
                          setEditing(null);
                        });
                      }}>
                        <label htmlFor={`edit-${item.id}`} className="sr-only">Edit note</label>
                        <Textarea id={`edit-${item.id}`} value={editing.body} onChange={(e) => setEditing({ id: item.id, body: e.target.value })} maxLength={10000} rows={3} disabled={busy} />
                        <div className="flex gap-2">
                          <Button type="submit" size="sm" disabled={busy || !editing.body.trim()}>Save</Button>
                          <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)} disabled={busy}>Cancel</Button>
                        </div>
                      </form>
                    )}
                    {item.mine && canWrite && !mineEditing && (
                      <div className="flex gap-1">
                        <Button size="sm" variant="ghost" className="h-7 px-2" disabled={busy} onClick={() => setEditing({ id: item.id, body: item.body ?? '' })}>
                          <Pencil className="size-3.5" aria-hidden /> Edit
                        </Button>
                        <Button size="sm" variant="ghost" className="h-7 px-2" disabled={busy}
                          onClick={() => { if (confirm('Delete this for everyone? You cannot undo this.')) void write(() => api(`/v1/notes/${item.id}`, { method: 'DELETE' }), () => setItems((cur) => cur?.filter((i) => i.id !== item.id) ?? cur)); }}>
                          <Trash2 className="size-3.5" aria-hidden /> Delete
                        </Button>
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
        {cursor && items && (
          <Button variant="outline" size="sm" className="w-fit" disabled={loading} onClick={() => void load(cursor)}>{loading ? 'Loading…' : 'Show older'}</Button>
        )}
      </CardContent>
    </Card>
  );
}

