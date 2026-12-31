'use client';

import { useState, type FormEvent } from 'react';
import { Tags as TagsIcon } from 'lucide-react';
import { TAG_COLOURS, type Tag, type TagColour } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { forgetTags, TagChip, useTags } from '../../tags';
import { LoadingRows } from '../../loading-parts';

const uses = (t: Tag) => t.uses.contact + t.uses.company + t.uses.lead;

/** Settings › Tags: everyone sees them; owners and admins rename, recolour, merge and delete. */
export default function TagsSettingsPage() {
  const { me } = useSession();
  const canManage = me.role === 'owner' || me.role === 'admin';
  const { tags, status } = useTags();
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  /** One change at a time across the page. */
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<unknown>, done: string) {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      await work();
      setNote({ ok: true, text: done });
    } catch (err) {
      setNote({ ok: false, text: errorMessage(err) });
    } finally {
      forgetTags();
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Tags</h1>
        <p className="text-sm text-muted-foreground">
          Group contacts, companies and leads. Add tags from any record; {canManage ? 'rename, merge or delete them here.' : 'owners and admins manage them here.'}
        </p>
      </header>
      {note && <Alert variant={note.ok ? 'brand' : 'destructive'}><AlertTitle>{note.text}</AlertTitle></Alert>}
      <Card className="gap-0 py-0">
        {status === 'loading' && <LoadingRows label="Loading tags…" />}
        {status === 'failed' && <p className="p-8 text-center text-sm text-destructive">Could not load the tags. Reload the page to try again.</p>}
        {status === 'ready' && !tags.length && (
          <div className="grid justify-items-center gap-3 p-10 text-center">
            <span className="grid size-12 place-items-center rounded-full bg-brand/10 text-brand-strong"><TagsIcon className="size-6" aria-hidden /></span>
            <div>
              <p className="font-medium">No tags yet</p>
              <p className="text-sm text-muted-foreground">Open a contact, company or lead and type a tag name to make the first one.</p>
            </div>
          </div>
        )}
        {status === 'ready' && tags.length > 0 && (
          <ul className="divide-y">
            {tags.map((t) => <TagRow key={`${t.id}:${t.name}:${t.colour}`} tag={t} all={tags} canManage={canManage} busy={busy} run={run} />)}
          </ul>
        )}
      </Card>
    </div>
  );
}

function TagRow({ tag, all, canManage, busy, run }: {
  tag: Tag; all: Tag[]; canManage: boolean; busy: boolean;
  run: (work: () => Promise<unknown>, done: string) => Promise<void>;
}) {
  const [name, setName] = useState(tag.name);
  const [colour, setColour] = useState<TagColour>(tag.colour);
  const [into, setInto] = useState('');
  /** The merge choices render only while merging: hundreds of tags times hundreds of rows otherwise. */
  const [merging, setMerging] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const others = merging ? all.filter((o) => o.id !== tag.id) : all.length > 1 ? all : [];
  const dirty = name.trim() !== tag.name || colour !== tag.colour;
  const count = uses(tag);

  function save(e: FormEvent) {
    e.preventDefault();
    if (!dirty || !name.trim()) return;
    // Only what changed, so a teammate's change to the other one is not undone.
    const body = { ...(name.trim() !== tag.name && { name: name.trim() }), ...(colour !== tag.colour && { colour }) };
    void run(() => api(`/v1/tags/${tag.id}`, { method: 'PATCH', body }), `Saved “${name.trim()}”.`);
  }

  return (
    <li className="grid gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TagChip tag={{ name: tag.name, colour: tag.colour }} />
        <span className="text-sm text-muted-foreground">
          {count === 0 ? 'Not used yet' : `${tag.uses.contact} contacts · ${tag.uses.company} companies · ${tag.uses.lead} leads`}
        </span>
      </div>
      {canManage && (
        <div className="grid gap-3 lg:grid-cols-2">
          <form onSubmit={save} className="flex flex-wrap items-center gap-2">
            <Input aria-label={`Name of ${tag.name}`} value={name} onChange={(e) => setName(e.target.value)} maxLength={40} className="h-8 w-44" disabled={busy} />
            <NativeSelect aria-label={`Colour of ${tag.name}`} value={colour} onChange={(e) => setColour(e.target.value as TagColour)} className="h-8 w-auto" disabled={busy}>
              {TAG_COLOURS.map((c) => <option key={c} value={c}>{c[0]!.toUpperCase() + c.slice(1)}</option>)}
            </NativeSelect>
            <Button type="submit" size="sm" variant="outline" disabled={busy || !dirty || !name.trim()}>Save</Button>
          </form>
          <div className="flex flex-wrap items-center gap-2 lg:justify-end">
            {others.length > 0 && !merging && <Button size="sm" variant="outline" onClick={() => setMerging(true)} disabled={busy}>Merge…</Button>}
            {others.length > 0 && merging && (
              <>
                <NativeSelect aria-label={`Merge ${tag.name} into`} value={into} onChange={(e) => setInto(e.target.value)} className="h-8 w-auto" disabled={busy}>
                  <option value="">Merge into…</option>
                  {others.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </NativeSelect>
                <Button size="sm" variant="outline" disabled={busy || !into}
                  onClick={() => void run(() => api(`/v1/tags/${tag.id}/merge`, { method: 'POST', body: { into } }),
                    `Merged “${tag.name}” into “${others.find((o) => o.id === into)?.name ?? 'the other tag'}”.`)}>
                  Merge
                </Button>
                <Button size="sm" variant="ghost" onClick={() => { setMerging(false); setInto(''); }} disabled={busy}>Cancel</Button>
              </>
            )}
            {confirming ? (
              <>
                <Button size="sm" variant="destructive" disabled={busy}
                  onClick={() => void run(() => api(`/v1/tags/${tag.id}`, { method: 'DELETE' }), `Deleted “${tag.name}”. The records keep everything else.`)}>
                  {/* No count here: records tagged meanwhile lose the tag too. */}
                  Delete from every record
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirming(false)} disabled={busy}>Cancel</Button>
              </>
            ) : (
              <Button size="sm" variant="outline" onClick={() => setConfirming(true)} disabled={busy}>Delete</Button>
            )}
          </div>
        </div>
      )}
    </li>
  );
}
