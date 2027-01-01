'use client';

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Search, X } from 'lucide-react';
import type { Company, CompanyPage, Contact, ContactPage, Project, ProjectPage } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Input } from '@c2b/ui/input';
import { api } from '@/lib/api';

interface Option { id: string; name: string; detail: string | null }
interface Kind { path: string; noun: string; plural: string; detail: (r: never) => string | null }
const KINDS = {
  contacts: { path: '/v1/contacts', noun: 'contact', plural: 'contacts', detail: (c: Contact) => c.email ?? c.phone },
  companies: { path: '/v1/companies', noun: 'company', plural: 'companies', detail: (c: Company) => c.domain },
  projects: { path: '/v1/projects', noun: 'project', plural: 'projects', detail: () => null },
} satisfies Record<string, Kind>;

interface Props {
  kind: keyof typeof KINDS;
  /** The input's id, for its label. */
  id: string;
  /** The chosen record's id, or '' for none. */
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  /** Shown when nothing is chosen. */
  emptyLabel?: string;
}

const PAGE = 8;

/**
 * Picks a contact, company or project by searching the server, so every record can be
 * found, not only a recent page. Arrow keys move through the matches, Enter
 * picks one (and never submits the form around it), Escape closes; "Show
 * more" pages through the rest. The chosen one shows by name, fetched if needed.
 */
export function RecordPicker({ kind, id, value, onChange, disabled, emptyLabel = 'None' }: Props) {
  const k = KINDS[kind];
  const listId = useId();
  const [name, setName] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState<Option[] | null>(null);
  /** The next page's cursor, with the search it belongs to: "Show more" always continues that search. */
  const [next, setNext] = useState<{ cursor: string; q: string } | null>(null);
  const [active, setActive] = useState(-1);
  const [failed, setFailed] = useState(false);
  /** A "Show more" request is in flight; a second click waits for it. */
  const [loadingMore, setLoadingMore] = useState(false);
  const gen = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  /** Set by Change: the search box appears on the next render, then takes focus. */
  const focusSearch = useRef(false);
  useEffect(() => {
    if (open && focusSearch.current) {
      focusSearch.current = false;
      input.current?.focus();
    }
  }, [open]);

  const toOption = (r: Contact | Company | Project): Option => ({ id: r.id, name: r.name, detail: (k.detail as (x: typeof r) => string | null)(r) });

  useEffect(() => {
    if (!value) { setName(null); return; }
    let live = true;
    api<Contact | Company | Project>(`${k.path}/${value}`).then((r) => { if (live) setName(r.name); }, () => { if (live) setName(`Chosen ${k.noun}`); });
    return () => { live = false; };
  }, [value, k.path, k.noun]);

  // Search after a pause in typing; an answer to an older search is dropped.
  useEffect(() => {
    if (!open) return;
    const g = ++gen.current;
    const t = setTimeout(() => {
      const q = query.trim();
      const params = new URLSearchParams({ limit: String(PAGE), ...(q && { q }) });
      api<ContactPage | CompanyPage | ProjectPage>(`${k.path}?${params}`).then(
        (p) => { if (g === gen.current) { setResults(p.items.map(toOption)); setNext(p.nextCursor ? { cursor: p.nextCursor, q } : null); setActive(p.items.length ? 0 : -1); setFailed(false); } },
        () => { if (g === gen.current) setFailed(true); },
      );
    }, 200);
    return () => clearTimeout(t);
    // toOption depends only on kind, covered by k.path.
  }, [query, open, k.path]);

  async function more() {
    if (!next || loadingMore) return;
    const g = gen.current;
    setLoadingMore(true);
    try {
      const params = new URLSearchParams({ limit: String(PAGE), cursor: next.cursor, ...(next.q && { q: next.q }) });
      const p = await api<ContactPage | CompanyPage | ProjectPage>(`${k.path}?${params}`);
      if (g !== gen.current) return;
      setResults((rs) => [...(rs ?? []), ...p.items.map(toOption)]);
      setNext(p.nextCursor ? { cursor: p.nextCursor, q: next.q } : null);
    } catch {
      if (g === gen.current) setFailed(true);
    } finally {
      setLoadingMore(false);
    }
  }

  function close() {
    setOpen(false);
    setQuery('');
    setActive(-1);
    // The matches were for the old text; reopening searches afresh, and late answers are dropped.
    gen.current++;
    setResults(null);
    setNext(null);
  }
  function choose(o: Option | null) {
    if ((o?.id ?? '') !== value) onChange(o?.id ?? '');
    setName(o?.name ?? null);
    close();
  }

  function keys(e: KeyboardEvent<HTMLInputElement>) {
    const n = results?.length ?? 0;
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); if (n) setActive((a) => (a + 1) % n); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (n) setActive((a) => (a <= 0 ? n - 1 : a - 1)); }
    else if (e.key === 'Enter') {
      // Enter belongs to the search, never to the form around it.
      e.preventDefault();
      const pick = results?.[active];
      if (open && pick) choose(pick);
    } else if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); close(); }
  }

  if (value && !open) {
    return (
      <div className="flex h-9 min-w-0 items-center gap-2 rounded-md border border-input bg-card px-3 text-sm">
        <span className="min-w-0 flex-1 truncate">{name ?? 'Loading…'}</span>
        {!disabled && (
          <>
            <Button id={id} type="button" variant="link" size="sm" className="h-auto shrink-0 px-0" onClick={() => { focusSearch.current = true; setOpen(true); }}>Change</Button>
            <Button type="button" variant="ghost" size="icon" className="size-6 shrink-0" aria-label={`Remove ${k.noun}`} onClick={() => choose(null)}><X /></Button>
          </>
        )}
      </div>
    );
  }

  const optionId = (i: number) => `${listId}-o${i}`;
  return (
    <div className="grid gap-1">
      <div className="relative">
        <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" aria-hidden />
        <Input ref={input} id={id} value={query} disabled={disabled} autoComplete="off" className="pl-8"
          role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
          placeholder={value ? `Search for another ${k.noun}` : `${emptyLabel} — search ${k.plural}`}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            e.stopPropagation(); // searching changes nothing in the form around it
            setQuery(e.target.value);
            setOpen(true);
            // The matches shown were for the old text: never pick one of them with Enter.
            setResults(null);
            setNext(null);
            setActive(-1);
          }}
          onKeyDown={keys} />
      </div>
      {open && (
        <div className="grid gap-1 rounded-md border bg-card p-1 text-sm">
          <div id={listId} role="listbox" aria-label={k.plural} className="grid max-h-56 overflow-y-auto">
            {results?.map((o, i) => (
              <Button key={o.id} id={optionId(i)} type="button" role="option" aria-selected={i === active} tabIndex={-1}
                variant="ghost" size="sm" className={`h-auto w-full justify-start py-1.5 font-normal ${i === active ? 'bg-muted' : ''}`}
                onMouseEnter={() => setActive(i)} onClick={() => choose(o)}>
                <span className="truncate font-medium">{o.name}</span>
                {o.detail && <span className="truncate text-xs text-muted-foreground">{o.detail}</span>}
              </Button>
            ))}
          </div>
          {failed && <p role="status" className="px-2 py-1.5 text-destructive">Could not search {k.plural}. Try again.</p>}
          {!failed && results === null && <p role="status" className="px-2 py-1.5 text-muted-foreground">Searching…</p>}
          {!failed && results?.length === 0 && <p role="status" className="px-2 py-1.5 text-muted-foreground">No {k.plural} match.</p>}
          <div className="flex justify-between gap-2 border-t pt-1">
            {next
              ? <Button type="button" variant="ghost" size="sm" disabled={loadingMore} onClick={() => void more()}>{loadingMore ? 'Loading…' : 'Show more'}</Button>
              : <span />}
            <Button type="button" variant="ghost" size="sm" onClick={close}>Close</Button>
          </div>
        </div>
      )}
    </div>
  );
}
