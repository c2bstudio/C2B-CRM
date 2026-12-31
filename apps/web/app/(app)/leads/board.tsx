'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRightLeft, Building2, Globe } from 'lucide-react';
import { leadStatus, type FollowUpChannel, type Lead, type LeadConversion, type LeadPage, type LeadStatus, type Member } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@c2b/ui/dropdown-menu';
import { api } from '@/lib/api';
import { initials } from '@/lib/initials';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { checkFilter } from '../custom-fields';
import { CHANNEL, firstMessage, FollowUpButton } from '../follow-up';
import { TagChips, useTags } from '../tags';
import { STATUS_LABEL } from './status';
import { LoadingBoard } from '../loading-parts';

const REFRESH_MS = 60_000;
const TINT: Record<LeadStatus, string> = {
  new: 'bg-brand/10 border-t-brand', contacted: 'bg-secondary border-t-foreground/40', qualified: 'bg-success/10 border-t-success',
  unqualified: 'bg-muted/40 border-t-border', converted: 'bg-success/20 border-t-success',
};
type Columns = Record<LeadStatus, { items: Lead[]; next: string | null }>;

/** Puts a lead at the top of the column of its status, once. */
const place = (cols: Columns, lead: Lead): Columns => Object.fromEntries(leadStatus.options.map((s) => [s, {
  ...cols[s], items: [...(lead.status === s ? [lead] : []), ...cols[s].items.filter((l) => l.id !== lead.id)],
}])) as Columns;
/** The same, without moving a lead that is already in the right column. */
const refresh = (cols: Columns, lead: Lead): Columns => (cols[lead.status].items.some((l) => l.id === lead.id)
  ? { ...cols, [lead.status]: { ...cols[lead.status], items: cols[lead.status].items.map((l) => (l.id === lead.id ? lead : l)) } } : place(cols, lead));

/**
 * Leads as cards in a column per status. Drag a card to another column, or use its
 * Move menu (keyboard and touch). Dropping one on Converted makes it a contact.
 */
export function LeadBoard({ search, members, canWrite, reload, onBusy }: { search: string; members: Member[]; canWrite: boolean; reload: number; onBusy: (busy: boolean) => void }) {
  const { me } = useSession();
  const { byId } = useTags();
  const [cols, setCols] = useState<{ search: string; data: Columns } | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Of a change; a refresh that goes well does not take it away. */
  const [failed, setFailed] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { onBusy(busy); return () => onBusy(false); }, [busy, onBusy]);
  const [dragging, setDragging] = useState<Lead | null>(null);
  const [over, setOver] = useState<LeadStatus | null>(null);
  /** Someone paged through a column: a refresh would fold it. */
  const [expanded, setExpanded] = useState(false);
  /** Bumped by every load and write, so an older answer is dropped. */
  const gen = useRef(0);

  const page = useCallback(async (status: LeadStatus, cursor?: string) => {
    const params = new URLSearchParams(search);
    params.set('status', status);
    params.set('limit', '30');
    if (cursor) params.set('cursor', cursor);
    const p = checkFilter(params)(await api<LeadPage>(`/v1/leads?${params}`));
    return { items: p.items, next: p.nextCursor };
  }, [search]);

  /** `unsure`: the cards shown may be wrong, so a failure takes them away. */
  const load = useCallback(async (unsure = false) => {
    const g = ++gen.current;
    try {
      const got = await Promise.all(leadStatus.options.map((s) => page(s)));
      if (g !== gen.current) return;
      setCols({ search, data: Object.fromEntries(leadStatus.options.map((s, i) => [s, got[i]])) as Columns });
      setExpanded(false);
      setError(null);
    } catch (err) {
      if (g !== gen.current) return;
      if (unsure) setCols(null);
      setError(errorMessage(err));
    }
  }, [page, search]);
  /** The load of the search on screen now, for a write that started under an earlier one. */
  const latest = useRef(load);
  useEffect(() => { latest.current = load; void load(); }, [load, reload]);

  // Teammates' moves show up on return to the tab and every minute.
  const still = !busy && !dragging && !expanded;
  useEffect(() => {
    if (!still) return;
    const again = () => { if (document.visibilityState === 'visible') void load(); };
    const t = setInterval(again, REFRESH_MS);
    document.addEventListener('visibilitychange', again);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', again); };
  }, [still, load]);

  const show = (change: (c: Columns) => Columns) => { gen.current++; setCols((c) => c && { ...c, data: change(c.data) }); };

  /** One write at a time. After a failure the board asks what is true now. */
  async function write(work: () => Promise<Lead>, said: (lead: Lead) => string, put = place) {
    setBusy(true);
    setFailed(null);
    setNote(null);
    try {
      const lead = await work();
      if (latest.current === load) show((c) => put(c, lead));
      else void latest.current();
      setNote(said(lead));
    } catch (err) {
      setFailed(errorMessage(err));
      await latest.current(true);
    } finally {
      setBusy(false);
    }
  }

  function move(lead: Lead, status: LeadStatus) {
    if (busy || lead.status === status || lead.status === 'converted') return;
    if (status === 'converted') {
      if (!confirm(`Make ${lead.name} a contact? A converted lead no longer changes status.`)) return;
      return void write(async () => (await api<LeadConversion>(`/v1/leads/${lead.id}/convert`, { method: 'POST' })).lead, (l) => `${l.name} is now a contact.`);
    }
    show((c) => place(c, { ...lead, status }));
    void write(() => api<Lead>(`/v1/leads/${lead.id}`, { method: 'PATCH', body: { status } }), (l) => `Moved ${l.name} to ${STATUS_LABEL[l.status]}.`);
  }

  const followUp = (lead: Lead, channel: FollowUpChannel, copying: Promise<boolean>) => {
    let copied = false;
    void write(async () => {
      copied = await copying;
      return api<Lead>(`/v1/leads/${lead.id}/follow-up`, { method: 'POST', body: { channel } });
    }, (l) => `${copied ? `The message is copied: paste it in ${CHANNEL[channel].label}. ` : ''}Noted a follow-up with ${l.name}.`, refresh);
  };

  async function more(status: LeadStatus, cursor: string) {
    const g = ++gen.current;
    setBusy(true);
    setFailed(null);
    try {
      const p = await page(status, cursor);
      if (g !== gen.current) return;
      setExpanded(true);
      setCols((c) => {
        if (!c) return c;
        const shown = new Set(Object.values(c.data).flatMap((col) => col.items.map((l) => l.id)));
        return { ...c, data: { ...c.data, [status]: { items: [...c.data[status].items, ...p.items.filter((l) => !shown.has(l.id))], next: p.next } } };
      });
    } catch (err) {
      if (g === gen.current) setFailed(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const owners = new Map(members.map((m) => [m.userId, m.name]));
  // Cards found by an earlier search never stand under a new one.
  const data = cols?.search === search ? cols.data : null;
  if (!data) {
    return error
      ? <Alert variant="destructive"><AlertTitle>{error}</AlertTitle><Button size="sm" variant="outline" className="mt-2 w-fit" onClick={() => void load()}>Try again</Button></Alert>
      : <LoadingBoard label="Loading the board…" />;
  }
  return (
    <div className="grid min-w-0 gap-2">
      {(failed ?? error) && <Alert variant="destructive"><AlertTitle>{failed ?? error}</AlertTitle></Alert>}
      <p role="status" className="min-h-5 text-sm text-muted-foreground">{busy ? 'Saving…' : note}</p>
      <div className="relative flex flex-col gap-3 pb-3 sm:flex-row sm:overflow-x-auto">
        {leadStatus.options.map((s) => (
          <section key={s} aria-label={STATUS_LABEL[s]}
            onDragOver={(e) => { if (dragging && dragging.status !== s) { e.preventDefault(); setOver(s); } }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null); }}
            onDrop={(e) => { e.preventDefault(); setOver(null); const l = dragging; setDragging(null); if (l) move(l, s); }}
            className={`flex flex-col sm:w-72 sm:shrink-0 rounded-lg border border-t-4 ${TINT[s]} ${over === s ? 'ring-2 ring-ring/50' : ''}`}>
            <header className="flex items-center justify-between gap-2 px-3 py-2">
              <h2 className="truncate text-sm font-semibold">{STATUS_LABEL[s]}</h2>
              <span className="text-xs tabular-nums text-muted-foreground">{data[s].items.length}{data[s].next && '+'}</span>
            </header>
            <ul className="grid content-start gap-2 p-2 pt-0 sm:max-h-[65vh] sm:min-h-24 sm:overflow-y-auto">
              {data[s].items.map((l) => {
                const movable = canWrite && !busy && s !== 'converted';
                const owner = l.ownerId ? owners.get(l.ownerId) : null;
                const from = l.source?.trim().toLowerCase() ?? '';
                return (
                  <li key={l.id} draggable={movable}
                    onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', l.name); setDragging(l); }}
                    onDragEnd={() => { setDragging(null); setOver(null); }}
                    className={`grid gap-2 rounded-md border bg-card p-3 text-sm shadow-xs ${movable ? 'cursor-grab' : ''} ${dragging?.id === l.id ? 'opacity-50' : ''}`}>
                    <div className="flex items-start justify-between gap-2">
                      <Link href={`/leads/${l.id}`} draggable={false} className="min-w-0 font-medium break-words hover:underline">{l.name}</Link>
                      {canWrite && s !== 'converted' && (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button type="button" variant="ghost" size="icon" className="-mt-1 -mr-1 size-7" disabled={busy} aria-label={`Move ${l.name}`}><ArrowRightLeft /></Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuLabel>Move to</DropdownMenuLabel>
                            {leadStatus.options.filter((o) => o !== s).map((o) => <DropdownMenuItem key={o} onSelect={() => move(l, o)}>{STATUS_LABEL[o]}</DropdownMenuItem>)}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                    </div>
                    {l.companyName && <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Building2 className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{l.companyName}</span></p>}
                    {l.source && <p className="flex items-center gap-1.5 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0">{Object.hasOwn(CHANNEL, from) ? CHANNEL[from as FollowUpChannel].icon : <Globe aria-hidden />}<span className="truncate">{[l.source, l.details?.service].filter(Boolean).join(': ')}</span></p>}
                    {l.tags.length > 0 && <TagChips ids={l.tags} byId={byId} max={3} />}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {canWrite && s !== 'converted'
                        ? <FollowUpButton who={l} name={l.name} message={firstMessage(l.name, me, l.details?.service)} disabled={busy} onFollowUp={(channel, copied) => followUp(l, channel, copied)} />
                        : <span />}
                      <span className="flex items-center gap-1.5">
                        {l.score !== null && <Badge variant="outline"><span className="sr-only">Score </span>{l.score}</Badge>}
                        {owner && <span title={owner} className="grid size-6 place-items-center rounded-full bg-muted text-[0.625rem] font-semibold"><span className="sr-only">Owner: {owner}</span><span aria-hidden>{initials(owner)}</span></span>}
                      </span>
                    </div>
                    {l.followedUpAt && <p className="text-xs text-muted-foreground">Last follow-up: {CHANNEL[l.followedUpVia!].label}, {new Date(l.followedUpAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</p>}
                  </li>
                );
              })}
              {data[s].items.length === 0 && <li className="p-3 text-center text-xs text-muted-foreground">No leads here</li>}
              {data[s].next && <li><Button variant="outline" size="sm" className="w-full" disabled={busy} onClick={() => void more(s, data[s].next!)}>Show more</Button></li>}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
