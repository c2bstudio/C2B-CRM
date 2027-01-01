'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { List, Plus, Search, SquareKanban, Target, Upload } from 'lucide-react';
import { leadStatus, type Lead, type LeadPage, type LeadStatus, type Member } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Input } from '@c2b/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api, create } from '@/lib/api';
import { initials } from '@/lib/initials';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { useSearch } from '@/lib/list';
import { LeadBoard } from './board';
import { LeadForm } from './lead-form';
import { SheetSyncButton } from './sheet-sync';
import { STATUS_LABEL, StatusBadge } from './status';
import { checkFilter, CustomFilter, useCustomFields, type CustomFilterValue } from '../custom-fields';
import { ExportButton } from '../export-button';
import { BulkTagBar, TagChips, TagFilter, useTags } from '../tags';
import { LoadingRows } from '../loading-parts';

export default function LeadsPage() {
  const { me } = useSession();
  return <Leads key={me.workspace.id} />;
}

function Leads() {
  const { me } = useSession();
  const canWrite = me.role !== 'viewer';
  const [view, setView] = useState<'board' | 'list'>('board');
  const { query, setQuery, q } = useSearch();
  const [status, setStatus] = useState<LeadStatus | ''>('');
  const [custom, setCustom] = useState<CustomFilterValue | null>(null);
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  /** Rows ticked for a bulk tag change; cleared when the search changes. */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState<{ ok: boolean; text: string } | null>(null);
  const { byId: tagsById } = useTags();
  const { fields: customFields, status: fieldsStatus } = useCustomFields('lead');
  const [membersLoaded, setMembersLoaded] = useState(false);
  const [items, setItems] = useState<Lead[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Of the export; the list reading well again does not take it away. */
  const [exportError, setExportError] = useState<string | null>(null);
  /** The board is moving a lead: leaving it now would hide how that ended. */
  const [boardBusy, setBoardBusy] = useState(false);
  const [members, setMembers] = useState<Member[]>([]);
  const [adding, setAdding] = useState<string | null>(null); // the new lead's id while the dialog is open
  const [reload, setReload] = useState(0);
  /** Bumped by every new search, filter and reload; older answers are dropped. */
  const gen = useRef(0);
  /** Add dialogs that have sent at least once: a retry never changes what was stored, it says so. */
  const tried = useRef(new Set<string>());
  const [notice, setNotice] = useState<{ id: string; name: string } | null>(null);
  const [synced, setSynced] = useState<{ ok: boolean; text: string } | null>(null);

  const filters = { ...(q && { q }), ...(status && { status }), ...(custom && { field: custom.field, value: custom.value }), ...(tagFilter.length > 0 && { tags: tagFilter.join(',') }) };
  const { status: _status, ...boardFilters } = filters;
  const params = (cursor?: string) => new URLSearchParams({ limit: '50', ...filters, ...(cursor && { cursor }) });

  const shownSearch = useRef<string | null>(null);
  useEffect(() => {
    if (view === 'board') { gen.current++; setError(null); setMore(false); return; } // it loads its own cards, and what the list still waited for is not shown over them
    const g = ++gen.current;
    // The rows shown belong to the old search; never leave them under the new one.
    // A plain reload keeps them, so a failed background refresh shows its error over the list, not instead of it.
    const search = JSON.stringify([q, status, custom, tagFilter]);
    if (shownSearch.current !== search) {
      shownSearch.current = search;
      setItems(null);
      setSelected(new Set());
      setNext(null);
      setMore(false);
    } else {
      setMore(true);   // "Show more" waits: this refresh replaces the first page, and would drop rows appended meanwhile
    }
    api<LeadPage>(`/v1/leads?${params()}`).then(checkFilter(params())).then(
      (page) => { if (g === gen.current) { setItems(page.items); setNext(page.nextCursor); setError(null); setMore(false); } },
      (err) => { if (g === gen.current) { setError(errorMessage(err)); setMore(false); } },
    );
    // params() reads q, status and custom, all listed here.
  }, [q, status, custom, tagFilter, reload, view]);

  useEffect(() => {
    api<Member[]>('/v1/members').then((m) => { setMembers(m); setMembersLoaded(true); }, () => setMembers([]));
  }, []);
  const owners = useMemo(() => new Map(members.map((m) => [m.userId, m.name])), [members]);

  async function loadMore() {
    if (!next) return;
    const g = gen.current;
    setMore(true);
    try {
      const page = checkFilter(params(next))(await api<LeadPage>(`/v1/leads?${params(next)}`));
      if (g !== gen.current) return;
      setItems((list) => [...(list ?? []), ...page.items]);
      setNext(page.nextCursor);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    } finally {
      if (g === gen.current) setMore(false);
    }
  }

  const filtered = q !== '' || status !== '' || custom !== null || tagFilter.length > 0;
  return (
    <div className="grid gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Leads</h1>
          <p className="text-sm text-muted-foreground">Enquiries to follow up; convert the good ones into contacts.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <div role="group" aria-label="View" className="flex gap-1">
            <Button variant={view === 'board' ? 'default' : 'outline'} aria-pressed={view === 'board'} disabled={boardBusy} onClick={() => { setView('board'); setStatus(''); setSelected(new Set()); }}><SquareKanban /> Board</Button>
            <Button variant={view === 'list' ? 'default' : 'outline'} aria-pressed={view === 'list'} disabled={boardBusy} onClick={() => setView('list')}><List /> List</Button>
          </div>
          {(me.role === 'owner' || me.role === 'admin') && <SheetSyncButton onDone={(note) => { setSynced(note); if (note.ok) setReload((r) => r + 1); }} />}
          {(me.role === 'owner' || me.role === 'admin') && <Button variant="outline" asChild><Link href="/leads/import"><Upload /> Import</Link></Button>}
          <ExportButton<Lead> path="/v1/leads" params={filters} fields={customFields} ready={fieldsStatus === 'ready' && membersLoaded} filename="leads" onError={setExportError}
            header={['Name', 'Email', 'Phone', 'Instagram', 'LinkedIn', 'Company', 'Source', 'Status', 'Score', 'Owner', 'Added']}
            rows={(page) => page.map((l) => [l.name, l.email ?? '', l.phone ?? '', l.instagram ?? '', l.linkedin ?? '', l.companyName ?? '', l.source ?? '', STATUS_LABEL[l.status],
              l.score === null ? '' : String(l.score), (l.ownerId && owners.get(l.ownerId)) || '', l.createdAt.slice(0, 10)])} />
          {canWrite && <Button onClick={() => setAdding(uuidv7())}><Plus /> Add lead</Button>}
        </div>
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
      {exportError && <Alert variant="destructive"><AlertTitle>{exportError}</AlertTitle></Alert>}
      {bulk && <Alert variant={bulk.ok ? 'brand' : 'destructive'}><AlertTitle>{bulk.text}</AlertTitle></Alert>}
      {synced && <Alert variant={synced.ok ? 'default' : 'destructive'}><AlertTitle>{synced.text}</AlertTitle></Alert>}
      {notice && (
        <Alert>
          <AlertTitle>“{notice.name}” was saved before your last changes reached us</AlertTitle>
          <AlertDescription>
            Those changes were not applied. <Link href={`/leads/${notice.id}`} className="font-medium underline">Open it</Link> to check its details.
          </AlertDescription>
        </Alert>
      )}

      <Card className="gap-0 py-0">
        <div className="grid gap-3 border-b p-3">
          <div className="flex items-center gap-2">
            <Search className="size-4 text-muted-foreground" aria-hidden />
            <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name, email or phone"
              aria-label="Search leads" className="h-8" />
          </div>
          {view === 'list' && <div role="group" aria-label="Filter by status" className="flex flex-wrap gap-1.5">
            {(['', ...leadStatus.options] as const).map((s) => (
              <Button key={s || 'all'} size="sm" variant={status === s ? 'default' : 'outline'} aria-pressed={status === s}
                onClick={() => setStatus(s)}>
                {s ? STATUS_LABEL[s] : 'All'}
              </Button>
            ))}
          </div>}
          <CustomFilter entity="lead" onChange={setCustom} />
          <TagFilter value={tagFilter} onChange={setTagFilter} />
        </div>

        {view === 'list' && canWrite && selected.size > 0 && (
          <BulkTagBar entity="lead" ids={[...selected]}
            onDone={(note, err, done) => {
              setBulk(note ? { ok: true, text: note } : { ok: false, text: err ?? '' });
              setSelected((cur) => new Set([...cur].filter((id) => !done.includes(id))));
              setReload((r) => r + 1);
            }} />
        )}

        {view === 'list' && items === null && !error && <LoadingRows label="Loading leads…" />}

        {view === 'list' && items?.length === 0 && (
          filtered
            ? <p className="p-8 text-center text-sm text-muted-foreground">No leads match{q && <> “{q}”</>}{status && <> in {STATUS_LABEL[status]}</>}{custom && <> that custom filter</>}.</p>
            : (
              <div className="grid justify-items-center gap-3 p-10 text-center">
                <span className="grid size-12 place-items-center rounded-full bg-brand/10 text-brand-strong"><Target className="size-6" aria-hidden /></span>
                <div>
                  <p className="font-medium">No leads yet</p>
                  <p className="text-sm text-muted-foreground">Add enquiries as they come in, then follow them up from here.</p>
                </div>
                {canWrite && <Button onClick={() => setAdding(uuidv7())}><Plus /> Add your first lead</Button>}
              </div>
            )
        )}

        {view === 'list' && items && items.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                {canWrite && (
                  <TableHead className="w-10">
                    <input type="checkbox" aria-label="Select every row shown" className="size-4 accent-primary"
                      checked={items.every((r) => selected.has(r.id))}
                      onChange={(e) => setSelected(e.target.checked ? new Set(items.map((r) => r.id)) : new Set())} />
                  </TableHead>
                )}
                <TableHead>Name</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="hidden md:table-cell">Source</TableHead>
                <TableHead className="hidden lg:table-cell">Owner</TableHead>
                <TableHead className="hidden sm:table-cell">Added</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((l) => (
                <TableRow key={l.id} className="relative">
                  {canWrite && (
                    // Above the row-wide link, so ticking never opens the record.
                    <TableCell className="relative z-10 w-10">
                      <input type="checkbox" aria-label={`Select ${l.name}`} className="size-4 accent-primary" checked={selected.has(l.id)}
                        onChange={(e) => setSelected((cur) => { const next = new Set(cur); if (e.target.checked) next.add(l.id); else next.delete(l.id); return next; })} />
                    </TableCell>
                  )}
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-full bg-muted text-sm font-semibold">{initials(l.name)}</span>
                      <div className="min-w-0">
                        <Link href={`/leads/${l.id}`} className="block truncate font-medium after:absolute after:inset-0 hover:underline">{l.name}</Link>
                        {l.tags.length > 0 && <div className="mt-1"><TagChips ids={l.tags} byId={tagsById} max={3} /></div>}
                        {(l.companyName || l.email || l.phone) && (
                          <div className="truncate text-xs text-muted-foreground">{[l.companyName, l.email ?? l.phone].filter(Boolean).join(' · ')}</div>
                        )}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell><StatusBadge status={l.status} /></TableCell>
                  <TableCell className="hidden text-sm md:table-cell">{l.source ?? <span className="text-muted-foreground">—</span>}</TableCell>
                  <TableCell className="hidden text-sm lg:table-cell">{(l.ownerId && owners.get(l.ownerId)) ?? <span className="text-muted-foreground">—</span>}</TableCell>
                  <TableCell className="hidden text-sm text-muted-foreground sm:table-cell">{new Date(l.createdAt).toLocaleDateString()}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

        {view === 'list' && next && (
          <div className="border-t p-3 text-center">
            <Button variant="outline" onClick={() => void loadMore()} disabled={more}>{more ? 'Loading…' : 'Show more'}</Button>
          </div>
        )}
      </Card>
      {view === 'board' && <LeadBoard search={String(new URLSearchParams(boardFilters))} members={members} canWrite={canWrite} reload={reload} onBusy={setBoardBusy} />}

      <Dialog open={adding !== null} onOpenChange={(open) => { if (!open) setAdding(null); }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Add a lead</DialogTitle>
            <DialogDescription>Only the name is needed; add the rest as you learn it.</DialogDescription>
          </DialogHeader>
          {adding && (
            <LeadForm
              members={members}
              defaultOwner={me.user.id}
              submitLabel="Add lead"
              onSubmit={async (data) => {
                const id = adding;
                const retry = tried.current.has(id);
                tried.current.add(id);
                const created = await create<Lead>('/v1/leads', { ...data, id });
                tried.current.delete(id);
                const fields = ['name', 'email', 'phone', 'instagram', 'linkedin', 'companyName', 'source', 'status', 'score', 'ownerId', 'notes'] as const;
                if (retry && fields.some((k) => (data[k] ?? (k === 'status' ? 'new' : null)) !== created[k])) setNotice({ id, name: created.name });
                setReload((r) => r + 1);
                setAdding((open) => (open === id ? null : open));
              }}
            >
              <Button type="button" variant="ghost" onClick={() => setAdding(null)}>Cancel</Button>
            </LeadForm>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
