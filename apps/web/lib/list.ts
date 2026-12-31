'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Contact } from '@c2b/schemas';
import { api } from './api';
import { errorMessage } from './save';

/**
 * A list read one page at a time. A new path starts over with nothing shown; an answer to an older
 * question never lands. A reload keeps the rows on screen until the new ones are here, even if it fails.
 */
export function usePages<P extends { items: unknown[]; nextCursor: string | null }>(path: string) {
  const [page, setPage] = useState<P | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  /** Bumped by every question; answers to older ones are dropped. */
  const gen = useRef(0);
  const asked = useRef<string>(undefined);
  /** Read when a load starts, so a reload asked for by a dialog that closed long ago uses the search shown now. */
  const now = useRef(path);

  const load = useCallback(async (cursor?: string) => {
    const g = ++gen.current;
    asked.current = cursor;
    setLoading(true);
    setError(null);
    try {
      const at = now.current;
      const got = await api<P>(cursor ? `${at}${at.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}` : at);
      if (g !== gen.current) return;
      // Totals and the like come with the first page and stay.
      setPage((had) => (cursor && had ? { ...had, items: [...had.items, ...got.items], nextCursor: got.nextCursor } : got));
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    } finally {
      if (g === gen.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    now.current = path;
    setPage(null);
    void load();
    return () => { gen.current++; };
  }, [path, load]);

  const next = page?.nextCursor ?? null;
  return {
    page, items: (page?.items ?? null) as P['items'] | null, next, error, loading,
    reload: () => void load(),
    /** The same question again: the first page, or the one that failed. */
    retry: () => void load(asked.current),
    showMore: () => { if (next && !loading) void load(next); },
  };
}

/** A search box: what is typed, and the search itself once the typing pauses. */
export function useSearch() {
  const [query, setQuery] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);
  return { query, setQuery, q };
}

/** Client names by contact id. Each is looked up once, so any contact shows by name, not only recent ones. */
export function useClientNames(rows: { contactId: string | null }[] | null): Map<string, string> {
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const asked = useRef(new Set<string>());
  useEffect(() => {
    for (const { contactId: id } of rows ?? []) {
      if (!id || asked.current.has(id)) continue;
      asked.current.add(id);
      api<Contact>(`/v1/contacts/${id}`).then((c) => setNames((m) => new Map(m).set(id, c.name)), () => {});
    }
  }, [rows]);
  return names;
}
