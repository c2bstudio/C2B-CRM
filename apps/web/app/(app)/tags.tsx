'use client';

import { useCallback, useEffect, useId, useMemo, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import type { ApplyTagsResult, CustomEntity, Tag, TagColour } from '@c2b/schemas';
import { cn } from '@c2b/ui/utils';
import { Button } from '@c2b/ui/button';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';

// One request per person and workspace per page load; a change anywhere reloads it.
const cache = new Map<string, Promise<Tag[]>>();
const listeners = new Set<() => void>();
/** Drops the cached tags and tells every screen using them to load again. */
export function forgetTags() {
  cache.clear();
  listeners.forEach((l) => l());
}

function fetchTags(scope: string): Promise<Tag[]> {
  let p = cache.get(scope);
  if (!p) {
    p = api<Tag[]>('/v1/tags');
    p.catch(() => cache.delete(scope));
    cache.set(scope, p);
  }
  return p;
}

/** The workspace's tags by name, a lookup by id, and whether they have loaded. */
export function useTags(): { tags: Tag[]; byId: Map<string, Tag>; status: 'loading' | 'ready' | 'failed' } {
  const { me } = useSession();
  const scope = `${me.user.id}:${me.workspace.id}`;
  const [tags, setTags] = useState<Tag[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [version, setVersion] = useState(0);
  // Another person or workspace: nothing of the last one shows while this one loads.
  const [shownScope, setShownScope] = useState(scope);
  if (shownScope !== scope) {
    setShownScope(scope);
    setTags([]);
    setStatus('loading');
  }
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    listeners.add(bump);
    return () => { listeners.delete(bump); };
  }, []);
  useEffect(() => {
    let here = true;
    fetchTags(scope).then((all) => { if (here) { setTags(all); setStatus('ready'); } }, () => { if (here) setStatus('failed'); });
    return () => { here = false; };
  }, [scope, version]);
  const byId = useMemo(() => new Map(tags.map((t) => [t.id, t])), [tags]);
  return { tags, byId, status };
}

// Whole class names, so the stylesheet build finds them.
const COLOUR: Record<TagColour, string> = {
  gray: 'bg-zinc-500/15 text-zinc-700 dark:text-zinc-300',
  red: 'bg-red-500/15 text-red-700 dark:text-red-300',
  orange: 'bg-orange-500/15 text-orange-700 dark:text-orange-300',
  amber: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
  green: 'bg-green-500/15 text-green-700 dark:text-green-300',
  teal: 'bg-teal-500/15 text-teal-700 dark:text-teal-300',
  blue: 'bg-blue-500/15 text-blue-700 dark:text-blue-300',
  violet: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
  pink: 'bg-pink-500/15 text-pink-700 dark:text-pink-300',
};

/** A tag as a small coloured label; with onRemove it has its own remove button. */
export function TagChip({ tag, onRemove, disabled }: { tag: Pick<Tag, 'name' | 'colour'>; onRemove?: () => void; disabled?: boolean }) {
  return (
    <span className={cn('inline-flex max-w-48 items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium', COLOUR[tag.colour])}>
      <span className="truncate">{tag.name}</span>
      {onRemove && (
        <Button type="button" variant="ghost" size="icon" onClick={onRemove} disabled={disabled} aria-label={`Remove tag ${tag.name}`}
          className="-mr-1 size-4 rounded-sm p-0 hover:bg-black/10 dark:hover:bg-white/10">
          <X className="size-3" aria-hidden />
        </Button>
      )}
    </span>
  );
}

/** The record's tags as chips, in the order they were added; ids not (yet) loaded are skipped. */
export function TagChips({ ids, byId, max }: { ids: string[]; byId: Map<string, Tag>; max?: number }) {
  const shown = ids.map((id) => byId.get(id)).filter((t): t is Tag => !!t);
  const extra = max !== undefined ? shown.length - max : 0;
  return (
    <span className="flex flex-wrap gap-1">
      {shown.slice(0, max).map((t) => <TagChip key={t.id} tag={t} />)}
      {extra > 0 && <span className="text-xs text-muted-foreground">+{extra}</span>}
    </span>
  );
}

/** Suggestions shown at once: enough to pick from, few enough to stay quick with hundreds of tags. */
const SUGGEST = 8;

/**
 * A record's tags, changed one at a time and saved at once. Type to search;
 * Enter picks the highlighted tag, or makes a new one with the typed name.
 */
export function TagPicker({ entity, recordId, value, onChange, disabled }: {
  entity: CustomEntity; recordId: string; value: string[];
  /** The record's tag ids after a saved change. */
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}) {
  const { tags, byId, status } = useTags();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listId = useId();
  const q = query.trim().toLowerCase();
  const matches = useMemo(
    () => tags.filter((t) => !value.includes(t.id) && t.name.toLowerCase().includes(q)).slice(0, SUGGEST),
    [tags, value, q],
  );
  const exact = tags.find((t) => t.name.toLowerCase() === q);
  // The last option makes a new tag, unless one already has that name.
  const options: ({ tag: Tag } | { create: string })[] = [...matches.map((tag) => ({ tag })), ...(q && !exact ? [{ create: query.trim() }] : [])];

  const apply = useCallback(async (body: { add?: string[]; remove?: string[] }, next: string[]) => {
    setBusy(true);
    setError(null);
    try {
      await api('/v1/tags/apply', { method: 'POST', body: { entity, ids: [recordId], ...body } });
      onChange(next);
      // Use counts on Settings › Tags change with every apply.
      forgetTags();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [entity, recordId, onChange]);

  async function pick(option: { tag: Tag } | { create: string }) {
    if (busy) return;
    let tag: Tag;
    if ('tag' in option) tag = option.tag;
    else {
      setBusy(true);
      try {
        tag = await api<Tag>('/v1/tags', { method: 'POST', body: { name: option.create } });
        // Listed at once, so it can be picked again even if tagging the record fails below.
        forgetTags();
      } catch (err) {
        setError(errorMessage(err));
        setBusy(false);
        return;
      }
    }
    setQuery('');
    setActive(0);
    if (!value.includes(tag.id)) await apply({ add: [tag.id] }, [...value, tag.id]);
    else setBusy(false);
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive((i) => Math.min(i + 1, options.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      // Only a suggestion on screen is picked.
      const option = open ? options[active] : undefined;
      if (option) void pick(option);
    } else if (e.key === 'Escape') setOpen(false);
  }

  const shown = open && !disabled && options.length > 0;
  return (
    <div className="grid gap-2">
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {value.map((id) => {
            const tag = byId.get(id);
            return tag && <TagChip key={id} tag={tag} disabled={busy} onRemove={disabled ? undefined : () => void apply({ remove: [id] }, value.filter((v) => v !== id))} />;
          })}
        </div>
      )}
      {!value.length && <p className="text-sm text-muted-foreground">No tags yet.</p>}
      {!disabled && (
        <div className="relative">
          <Input role="combobox" aria-expanded={shown} aria-controls={listId} aria-autocomplete="list" aria-label="Add a tag"
            aria-activedescendant={shown ? `${listId}-${active}` : undefined}
            placeholder={status === 'loading' ? 'Loading tags…' : 'Add a tag…'} value={query} maxLength={40} disabled={busy || status !== 'ready'}
            onChange={(e) => { setQuery(e.target.value); setOpen(true); setActive(0); }}
            onFocus={() => setOpen(true)} onBlur={() => setOpen(false)} onKeyDown={onKey} />
          {shown && (
            <ul id={listId} role="listbox" className="absolute z-20 mt-1 max-h-64 w-full overflow-y-auto rounded-md border bg-popover p-1 shadow-md">
              {options.map((o, i) => (
                <li key={'tag' in o ? o.tag.id : 'new'} id={`${listId}-${i}`} role="option" aria-selected={i === active}
                  // mousedown, before the input's blur closes the list.
                  onMouseDown={(e) => { e.preventDefault(); void pick(o); }}
                  className={cn('cursor-pointer rounded-sm px-2 py-1.5 text-sm', i === active && 'bg-accent text-accent-foreground')}>
                  {'tag' in o ? <TagChip tag={o.tag} /> : <>Create tag “{o.create}”</>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {status === 'failed' && <p className="text-sm text-destructive">Could not load the tags. Reload the page to try again.</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
  );
}

/** Filter a list by tags: records with any of the picked ones. */
export function TagFilter({ value, onChange }: { value: string[]; onChange: (ids: string[]) => void }) {
  const { tags, byId } = useTags();
  if (!tags.length && !value.length) return null;
  const left = tags.filter((t) => !value.includes(t.id));
  return (
    <div className="flex flex-wrap items-center gap-2">
      {left.length > 0 && value.length < 20 && (
        <NativeSelect aria-label="Filter by tag" className="h-8 w-auto" value=""
          onChange={(e) => { if (e.target.value) onChange([...value, e.target.value]); }}>
          <option value="">{value.length ? 'Or tag…' : 'Any tag'}</option>
          {left.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </NativeSelect>
      )}
      {value.map((id) => (
        // A tag deleted meanwhile still shows, so its filter can be taken off.
        <TagChip key={id} tag={byId.get(id) ?? { name: 'Deleted tag', colour: 'gray' }} onRemove={() => onChange(value.filter((v) => v !== id))} />
      ))}
    </div>
  );
}

/**
 * Adds or removes one tag on the selected records, 100 per request (the API's
 * limit). Records done before a failure keep the change; the message says so.
 */
export function BulkTagBar({ entity, ids, onDone }: {
  entity: CustomEntity; ids: string[];
  /** With the ids this run handled, so a selection made meanwhile is kept. */
  onDone: (note: string | null, error: string | null, ids: string[]) => void;
}) {
  const { tags } = useTags();
  const [tagId, setTagId] = useState('');
  const [busy, setBusy] = useState(false);
  async function run(how: 'add' | 'remove') {
    if (!tagId || busy) return;
    setBusy(true);
    const these = ids;
    let done = 0;
    let changed = 0;
    try {
      for (let i = 0; i < these.length; i += 100) {
        const res = await api<ApplyTagsResult>('/v1/tags/apply', { method: 'POST', body: { entity, ids: these.slice(i, i + 100), [how]: [tagId] } });
        done = Math.min(i + 100, these.length);
        changed += how === 'add' ? res.added : res.removed;
      }
      forgetTags();
      const already = these.length - changed;
      onDone(`${how === 'add' ? 'Tagged' : 'Untagged'} ${changed} record${changed === 1 ? '' : 's'}${already ? `; ${already} already ${how === 'add' ? 'had' : 'lacked'} it` : ''}.`, null, these);
    } catch (err) {
      if (done) forgetTags();
      // Only the rows handled leave the selection, so the rest can be tried again.
      onDone(null, `${errorMessage(err)}.${done ? ` ${changed} of the first ${done} records were changed.` : ''}`, these.slice(0, done));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div role="region" aria-label="Selected records" className="flex flex-wrap items-center gap-2 border-b bg-muted/40 p-3 text-sm">
      <span className="font-medium">{ids.length} selected</span>
      <NativeSelect aria-label="Tag to add or remove" className="h-8 w-auto" value={tagId} onChange={(e) => setTagId(e.target.value)} disabled={busy}>
        <option value="">Pick a tag</option>
        {tags.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
      </NativeSelect>
      <Button size="sm" variant="outline" onClick={() => void run('add')} disabled={!tagId || busy}>Add tag</Button>
      <Button size="sm" variant="outline" onClick={() => void run('remove')} disabled={!tagId || busy}>Remove tag</Button>
      {busy && <span className="text-muted-foreground">Saving…</span>}
    </div>
  );
}
