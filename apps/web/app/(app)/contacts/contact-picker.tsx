'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import type { Contact, ContactPage } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Input } from '@c2b/ui/input';
import { api } from '@/lib/api';

interface Props {
  /** The input's id, for its label. */
  id: string;
  /** The chosen contact's id, or '' for none. */
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  /** Shown when nothing is chosen. */
  emptyLabel?: string;
}

/**
 * Picks a contact by searching the server, so every contact can be found,
 * not only the newest page. Shows the chosen one by name, fetched if needed.
 */
export function ContactPicker({ id, value, onChange, disabled, emptyLabel = 'No client' }: Props) {
  const listId = useId();
  const [name, setName] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState<Contact[] | null>(null);
  const [failed, setFailed] = useState(false);
  const gen = useRef(0);

  // The chosen contact's name. One deleted or from elsewhere still shows as chosen.
  useEffect(() => {
    if (!value) { setName(null); return; }
    let live = true;
    api<Contact>(`/v1/contacts/${value}`).then((c) => { if (live) setName(c.name); }, () => { if (live) setName('Chosen contact'); });
    return () => { live = false; };
  }, [value]);

  // Search after a pause in typing; an answer to an older search is dropped.
  useEffect(() => {
    if (!open) return;
    const g = ++gen.current;
    const t = setTimeout(() => {
      const params = new URLSearchParams({ limit: '8', ...(query.trim() && { q: query.trim() }) });
      api<ContactPage>(`/v1/contacts?${params}`).then(
        (p) => { if (g === gen.current) { setResults(p.items); setFailed(false); } },
        () => { if (g === gen.current) setFailed(true); },
      );
    }, 200);
    return () => clearTimeout(t);
  }, [query, open]);

  function choose(c: Contact | null) {
    onChange(c?.id ?? '');
    setName(c?.name ?? null);
    setOpen(false);
    setQuery('');
  }

  if (value && !open) {
    return (
      <div className="flex h-9 items-center gap-2 rounded-md border border-input bg-card px-3 text-sm">
        <span className="min-w-0 flex-1 truncate">{name ?? 'Loading…'}</span>
        {!disabled && (
          <>
            <Button type="button" variant="link" size="sm" className="h-auto px-0" onClick={() => setOpen(true)}>Change</Button>
            <Button type="button" variant="ghost" size="icon" className="size-6" aria-label="Remove client" onClick={() => choose(null)}><X /></Button>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="grid gap-1">
      <div className="relative">
        <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" aria-hidden />
        <Input id={id} value={query} disabled={disabled} autoComplete="off" className="pl-8"
          role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
          placeholder={value ? 'Search for another contact' : `${emptyLabel} — search contacts`}
          onFocus={() => setOpen(true)}
          onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
          onKeyDown={(e) => { if (e.key === 'Escape') { setOpen(false); setQuery(''); } }} />
      </div>
      {open && (
        <div id={listId} role="listbox" aria-label="Contacts" className="grid max-h-56 overflow-y-auto rounded-md border bg-card p-1 text-sm">
          {failed && <p className="px-2 py-1.5 text-destructive">Could not search contacts. Try again.</p>}
          {!failed && results === null && <p className="px-2 py-1.5 text-muted-foreground">Searching…</p>}
          {!failed && results?.length === 0 && <p className="px-2 py-1.5 text-muted-foreground">No contacts match.</p>}
          {results?.map((c) => (
            <button key={c.id} type="button" role="option" aria-selected={c.id === value}
              className="rounded-sm px-2 py-1.5 text-left hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
              onClick={() => choose(c)}>
              <span className="font-medium">{c.name}</span>
              {(c.email || c.phone) && <span className="ml-2 text-xs text-muted-foreground">{c.email ?? c.phone}</span>}
            </button>
          ))}
          <div className="mt-1 flex justify-end border-t pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={() => { setOpen(false); setQuery(''); }}>Close</Button>
          </div>
        </div>
      )}
    </div>
  );
}
