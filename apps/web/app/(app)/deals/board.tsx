'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRightLeft, CalendarDays, RefreshCw } from 'lucide-react';
import type { Board as BoardData, Deal, DealPage, Member, Pipeline, Stage } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@c2b/ui/dropdown-menu';
import { api, ApiFailure } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { errorMessage } from '@/lib/save';
import { day } from '../projects/status';
import { DealDialog, LostDialog } from './deal-dialog';
import { LoadingBoard } from '../loading-parts';

const REFRESH_MS = 30_000;

/** Puts a deal at the top of its stage's column (or takes it off the board), keeping counts and totals right. */
function place(board: BoardData, id: string, deal: Deal | null): BoardData {
  return {
    ...board,
    columns: board.columns.map((c) => {
      const old = c.deals.find((d) => d.id === id);
      const here = deal?.stageId === c.stage.id ? deal : null;
      if (!old && !here) return c;
      return {
        ...c,
        deals: [...(here ? [here] : []), ...c.deals.filter((d) => d.id !== id)],
        count: c.count - (old ? 1 : 0) + (here ? 1 : 0),
        totalPaise: c.totalPaise - (old?.valuePaise ?? 0) + (here?.valuePaise ?? 0),
      };
    }),
  };
}

/**
 * Deals as cards in a column per stage. Drag a card, or use its Move menu
 * (keyboard and touch). A move shows at once and is saved with the revision
 * it was based on: if someone else moved the card first, theirs is shown.
 */
export function Board({ pipeline, members, canWrite, reload }: { pipeline: Pipeline; members: Member[]; canWrite: boolean; reload: number }) {
  const [board, setBoard] = useState<BoardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Of a change; a refresh that goes well does not take it away. */
  const [failed, setFailed] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dragging, setDragging] = useState<Deal | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [losing, setLosing] = useState<{ deal: Deal; stage: Stage } | null>(null);
  const [openDeal, setOpenDeal] = useState<Deal | null>(null);
  const [loadingMore, setLoadingMore] = useState<string | null>(null);
  /** Bumped by every load and every write, so an answer from before either is dropped. */
  const gen = useRef(0);
  /** Someone paged through a column: a refresh would fold it, so it waits for them to ask. */
  const [expanded, setExpanded] = useState(false);

  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const b = await api<BoardData>(`/v1/deals/board?pipelineId=${pipeline.id}`);
      if (g !== gen.current) return;
      setExpanded(false);
      setBoard(b);
      setError(null);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, [pipeline.id]);

  useEffect(() => { void load(); }, [load, reload]);

  // Teammates' moves show up on return to the tab and every half minute.
  const still = !expanded && !saving && !dragging && !losing && !openDeal && !loadingMore;
  useEffect(() => {
    if (!still) return;
    const refresh = () => { if (document.visibilityState === 'visible') void load(); };
    const t = setInterval(refresh, REFRESH_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', refresh); };
  }, [still, load]);

  const show = (id: string, deal: Deal | null) => { gen.current++; setBoard((b) => b && place(b, id, deal)); };

  function move(deal: Deal, stage: Stage) {
    if (saving || stage.id === deal.stageId) return;
    if (stage.kind === 'lost') setLosing({ deal, stage });
    else void save(deal, stage);
  }

  async function save(deal: Deal, stage: Stage, lostReason?: string) {
    setSaving(true);
    setNote(null);
    setFailed(null);
    show(deal.id, { ...deal, stageId: stage.id });
    try {
      const saved = await api<Deal>(`/v1/deals/${deal.id}`, {
        method: 'PATCH', body: { expectedRevision: deal.revision, stageId: stage.id, ...(lostReason && { lostReason }) },
      });
      show(deal.id, saved);
      setNote(stage.kind === 'won' ? `Won ${saved.title}. Open it to create the project and proposal.` : `Moved ${saved.title} to ${stage.name}.`);
    } catch (err) {
      const latest = err instanceof ApiFailure && err.code === 'stale' ? (err.details.deal as Deal | undefined) : undefined;
      show(deal.id, latest ?? deal);
      setFailed(latest ? `Someone else changed ${latest.title} first. This is the latest.` : errorMessage(err));
      // The answer may have been lost after the save, or the deal is gone: ask what is true now.
      if (!latest) await load();
    } finally {
      setSaving(false);
    }
  }

  async function more(stageId: string, cursor: string) {
    const g = ++gen.current; // a refresh still on its way would fold the column again
    setLoadingMore(stageId);
    setFailed(null);
    try {
      const page = await api<DealPage>(`/v1/deals?${new URLSearchParams({ stageId, cursor, limit: '50' })}`);
      if (g !== gen.current) return;
      setExpanded(true);
      setBoard((b) => b && {
        ...b,
        columns: b.columns.map((c) => {
          if (c.stage.id !== stageId) return c;
          const shown = new Set(c.deals.map((d) => d.id));
          return { ...c, deals: [...c.deals, ...page.items.filter((d) => !shown.has(d.id))], nextCursor: page.nextCursor };
        }),
      });
    } catch (err) {
      if (g === gen.current) setFailed(errorMessage(err));
    } finally {
      setLoadingMore(null);
    }
  }

  const owners = new Map(members.map((m) => [m.userId, m.name]));
  if (!board) {
    return error
      ? <Alert variant="destructive"><AlertTitle>{error}</AlertTitle><Button size="sm" variant="outline" className="mt-2 w-fit" onClick={() => void load()}>Try again</Button></Alert>
      : <LoadingBoard label="Loading the board…" />;
  }
  return (
    <div className="grid min-w-0 gap-3 -mt-3">
      {(failed ?? error) && <Alert variant="destructive"><AlertTitle>{failed ?? error}</AlertTitle></Alert>}
      <div className="flex min-h-5 flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-sm text-muted-foreground">{saving ? 'Saving…' : note}</p>
        {expanded && <Button size="sm" variant="outline" disabled={saving || loadingMore !== null} onClick={() => void load()}><RefreshCw /> Refresh board</Button>}
      </div>
      <div className="relative flex gap-3 overflow-x-auto pb-3">
        {board.columns.map((c) => (
          <section key={c.stage.id} aria-label={c.stage.name}
            onDragOver={(e) => { if (dragging && dragging.stageId !== c.stage.id) { e.preventDefault(); setOver(c.stage.id); } }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null); }}
            onDrop={(e) => { e.preventDefault(); setOver(null); if (dragging) move(dragging, c.stage); setDragging(null); }}
            className={`flex w-72 shrink-0 flex-col rounded-lg border bg-muted/40 ${over === c.stage.id ? 'ring-2 ring-ring/50' : ''}`}>
            <header className="border-b px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <h2 className="truncate text-sm font-semibold">{c.stage.name}</h2>
                <span className="text-xs tabular-nums text-muted-foreground">{c.count} {c.count === 1 ? 'deal' : 'deals'}</span>
              </div>
              <p className="text-sm tabular-nums text-muted-foreground">{formatMoney(c.totalPaise, 'INR')}</p>
            </header>
            <ul className="grid max-h-[60vh] min-h-24 content-start gap-2 overflow-y-auto p-2">
              {c.deals.map((d) => (
                <li key={d.id} draggable={canWrite && !saving}
                  onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', d.title); setDragging(d); }}
                  onDragEnd={() => { setDragging(null); setOver(null); }}
                  className={`relative grid gap-1.5 rounded-md border bg-card p-3 text-sm shadow-xs ${canWrite ? 'cursor-grab' : ''} ${dragging?.id === d.id ? 'opacity-50' : ''}`}>
                  <div className="flex items-start justify-between gap-2">
                    <button type="button" disabled={saving} onClick={() => { gen.current++; setOpenDeal(d); }}
                      className="min-w-0 rounded-sm text-left font-medium break-words hover:underline focus-visible:outline-2 focus-visible:outline-ring">{d.title}</button>
                    {canWrite && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button type="button" variant="ghost" size="icon" className="-mt-1 -mr-1 size-7" disabled={saving} aria-label={`Move ${d.title}`}><ArrowRightLeft /></Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuLabel>Move to</DropdownMenuLabel>
                          {board.columns.filter((o) => o.stage.id !== c.stage.id).map((o) => (
                            <DropdownMenuItem key={o.stage.id} onSelect={() => move(d, o.stage)}>{o.stage.name}</DropdownMenuItem>
                          ))}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </div>
                  {(d.companyName ?? d.contactName) && <p className="truncate text-xs text-muted-foreground">{d.companyName ?? d.contactName}</p>}
                  <p className="font-medium tabular-nums">{formatMoney(d.valuePaise, d.currency)}</p>
                  {(d.expectedClose || d.ownerId) && (
                    <p className="flex flex-wrap items-center justify-between gap-x-2 text-xs text-muted-foreground">
                      <span className="truncate">{d.ownerId ? owners.get(d.ownerId) ?? '' : ''}</span>
                      {d.expectedClose && <span className="flex items-center gap-1"><CalendarDays className="size-3" aria-hidden /><span className="sr-only">Expected close </span>{day(d.expectedClose)}</span>}
                    </p>
                  )}
                </li>
              ))}
              {c.deals.length === 0 && <li className="p-3 text-center text-xs text-muted-foreground">No deals here</li>}
              {c.nextCursor && (
                <li><Button variant="outline" size="sm" className="w-full" disabled={loadingMore !== null || saving} onClick={() => void more(c.stage.id, c.nextCursor!)}>
                  {loadingMore === c.stage.id ? 'Loading…' : 'Show more'}
                </Button></li>
              )}
            </ul>
          </section>
        ))}
      </div>

      {losing && (
        <LostDialog deal={losing.deal} onClose={() => setLosing(null)}
          onConfirm={(reason) => { const { deal, stage } = losing; setLosing(null); void save(deal, stage, reason); }} />
      )}
      {openDeal && (
        <DealDialog key={openDeal.id} deal={openDeal} members={members} canWrite={canWrite}
          stage={pipeline.stages.find((s) => s.id === openDeal.stageId)}
          onSaved={(d) => { show(d.id, d); setOpenDeal(d); }}
          onDeleted={(id) => { show(id, null); setOpenDeal(null); }}
          onClose={() => setOpenDeal(null)} />
      )}
    </div>
  );
}
