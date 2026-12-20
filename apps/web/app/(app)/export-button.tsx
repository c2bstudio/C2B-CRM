'use client';

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { Download } from 'lucide-react';
import type { CustomField, CustomFilterApplied, CustomValue } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { api } from '@/lib/api';
import { downloadCsv, toCsv } from '@/lib/csv';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { checkFilter, customCell } from './custom-fields';

/** Rows one export may hold; a filter narrows a bigger list. */
const MAX_ROWS = 10_000;
const NOT_LOADED = 'Export needs the custom fields and team list, which have not loaded. Wait a moment, or reload the page if this stays.';

/**
 * Downloads the list as it is filtered now, page by page, with a column per
 * custom field after the standard ones.
 */
export function ExportButton<T extends { custom: Record<string, CustomValue> }>({ path, params, header, rows, fields, ready, filename, onError }: {
  path: string; params: Record<string, string>; header: string[];
  /** The standard cells of one page of records, in header order. */
  rows: (items: T[]) => Promise<string[][]> | string[][];
  fields: CustomField[];
  /** False until everything the columns need (custom fields, member names) has loaded: an export never drops a column. */
  ready: boolean;
  filename: string;
  /** The page's error setter, shared with its other messages. */
  onError: Dispatch<SetStateAction<string | null>>;
}) {
  const { me } = useSession();
  const [busy, setBusy] = useState(false);
  // The "not loaded" message goes once everything has loaded.
  const waiting = useRef(false);
  useEffect(() => {
    // Only this message: an error the list reported meanwhile stays.
    if (ready && waiting.current) { waiting.current = false; onError((e) => (e === NOT_LOADED ? null : e)); }
  }, [ready, onError]);
  async function run() {
    if (busy) return;
    waiting.current = !ready;
    if (!ready) return onError(NOT_LOADED);
    setBusy(true);
    onError(null);
    try {
      const out = [[...header, ...fields.map((f) => f.label)]];
      let cursor: string | null = null;
      do {
        const query: URLSearchParams = new URLSearchParams({ ...params, limit: '100', ...(cursor && { cursor }) });
        const page: { items: T[]; nextCursor: string | null } = checkFilter(query)(await api<{ items: T[]; nextCursor: string | null; filter?: CustomFilterApplied }>(`${path}?${query}`));
        const cells = await rows(page.items);
        page.items.forEach((item, i) => out.push([...cells[i]!, ...fields.map((f) => customCell(f, item.custom[f.key]))]));
        cursor = page.nextCursor;
      } while (cursor && out.length <= MAX_ROWS);
      if (cursor) return onError(`There are more than ${MAX_ROWS.toLocaleString()} rows. Filter the list to export fewer.`);
      downloadCsv(`${filename}-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(out));
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  // Taking a whole list out is for owners and admins (#41).
  if (me.role !== 'owner' && me.role !== 'admin') return null;
  return <Button variant="outline" onClick={() => void run()} disabled={busy}><Download /> {busy ? 'Exporting…' : 'Export'}</Button>;
}
