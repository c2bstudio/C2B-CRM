'use client';

import { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { DEAL_STATUSES, type Deal, type DealPage, type DealStatus, type Member, type Pipeline } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { errorMessage } from '@/lib/save';
import { day } from '../projects/status';
import { DealDialog } from './deal-dialog';

const LABEL: Record<DealStatus, string> = { open: 'Open', won: 'Won', lost: 'Lost' };
const VARIANT = { open: 'brand', won: 'success', lost: 'secondary' } as const;

/** The pipeline's deals as a table, with filters. */
export function DealList({ pipeline, members, canWrite, reload }: { pipeline: Pipeline; members: Member[]; canWrite: boolean; reload: number }) {
  const [query, setQuery] = useState('');
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [stageId, setStageId] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [items, setItems] = useState<Deal[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openDeal, setOpenDeal] = useState<Deal | null>(null);
  /** Bumped when a changed deal's dialog closes: it may no longer match the filters. */
  const [version, setVersion] = useState(0);
  const changed = useRef(false);
  /** Bumped by every new search and filter; older answers are dropped. */
  const gen = useRef(0);

  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  const params = (cursor?: string) => new URLSearchParams({
    pipelineId: pipeline.id, limit: '50',
    ...(q && { q }), ...(status && { status }), ...(stageId && { stageId }), ...(ownerId && { ownerId }), ...(cursor && { cursor }),
  });

  useEffect(() => {
    const g = ++gen.current;
    setItems(null);
    setNext(null);
    setMore(false);
    setError(null);
    api<DealPage>(`/v1/deals?${params()}`).then(
      (p) => { if (g === gen.current) { setItems(p.items); setNext(p.nextCursor); } },
      (err) => { if (g === gen.current) setError(errorMessage(err)); },
    );
    // params() reads only what is listed here.
  }, [q, status, stageId, ownerId, pipeline.id, reload, version]);

  async function loadMore() {
    if (!next) return;
    const g = gen.current;
    setMore(true);
    try {
      const p = await api<DealPage>(`/v1/deals?${params(next)}`);
      if (g !== gen.current) return;
      setItems((list) => {
        const shown = new Set((list ?? []).map((d) => d.id));
        return [...(list ?? []), ...p.items.filter((d) => !shown.has(d.id))];
      });
      setNext(p.nextCursor);
      setError(null);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    } finally {
      if (g === gen.current) setMore(false);
    }
  }

  const stages = new Map(pipeline.stages.map((s) => [s.id, s]));
  const owners = new Map(members.map((m) => [m.userId, m.name]));
  const filtered = q || status || stageId || ownerId;
  return (
    <>
      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
      <Card className="gap-0 py-0">
        <div className="grid gap-2 border-b p-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" aria-hidden />
            <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} maxLength={100} placeholder="Search by title" aria-label="Search deals" className="pl-8" />
          </div>
          <NativeSelect aria-label="Filter by status" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Any status</option>
            {DEAL_STATUSES.map((s) => <option key={s} value={s}>{LABEL[s]}</option>)}
          </NativeSelect>
          <NativeSelect aria-label="Filter by stage" value={stageId} onChange={(e) => setStageId(e.target.value)}>
            <option value="">Any stage</option>
            {pipeline.stages.filter((s) => !s.archivedAt).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </NativeSelect>
          <NativeSelect aria-label="Filter by owner" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
            <option value="">Any owner</option>
            {members.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
          </NativeSelect>
        </div>
        {items === null && !error && <p className="p-8 text-center text-sm text-muted-foreground">Loading deals…</p>}
        {items?.length === 0 && <p className="p-8 text-center text-sm text-muted-foreground">{filtered ? 'No deals match these filters.' : 'No deals in this pipeline yet.'}</p>}
        {items && items.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Deal</TableHead>
                <TableHead>Value</TableHead>
                <TableHead className="hidden sm:table-cell">Stage</TableHead>
                <TableHead className="hidden md:table-cell">Status</TableHead>
                <TableHead className="hidden md:table-cell">Owner</TableHead>
                <TableHead className="hidden lg:table-cell">Expected close</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((d) => (
                <TableRow key={d.id}>
                  <TableCell className="max-w-56">
                    <button type="button" onClick={() => setOpenDeal(d)} className="block max-w-full truncate rounded-sm text-left font-medium hover:underline focus-visible:outline-2 focus-visible:outline-ring">{d.title}</button>
                    {(d.companyName ?? d.contactName) && <div className="truncate text-xs text-muted-foreground">{d.companyName ?? d.contactName}</div>}
                  </TableCell>
                  <TableCell className="tabular-nums">{formatMoney(d.valuePaise, d.currency)}</TableCell>
                  <TableCell className="hidden sm:table-cell">{stages.get(d.stageId)?.name ?? '—'}</TableCell>
                  <TableCell className="hidden md:table-cell"><Badge variant={VARIANT[d.status]}>{LABEL[d.status]}</Badge></TableCell>
                  <TableCell className="hidden md:table-cell">{(d.ownerId && owners.get(d.ownerId)) || '—'}</TableCell>
                  <TableCell className="hidden lg:table-cell">{d.expectedClose ? day(d.expectedClose) : '—'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {next && <div className="border-t p-3 text-center"><Button variant="outline" onClick={() => void loadMore()} disabled={more}>{more ? 'Loading…' : 'Show more'}</Button></div>}
      </Card>
      {openDeal && (
        <DealDialog key={openDeal.id} deal={openDeal} stage={stages.get(openDeal.stageId)} members={members} canWrite={canWrite}
          onSaved={(d) => { changed.current = true; setItems((list) => list && list.map((x) => (x.id === d.id ? d : x))); setOpenDeal(d); }}
          onDeleted={(id) => { changed.current = false; setItems((list) => list && list.filter((x) => x.id !== id)); setOpenDeal(null); }}
          onClose={() => { setOpenDeal(null); if (changed.current) { changed.current = false; setVersion((n) => n + 1); } }} />
      )}
    </>
  );
}
