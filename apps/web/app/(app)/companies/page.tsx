'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Building2, Plus, Search, Upload } from 'lucide-react';
import type { Company, CompanyPage, Member } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Input } from '@c2b/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api, ApiFailure } from '@/lib/api';
import { initials } from '@/lib/initials';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { CompanyForm } from './company-form';
import { checkFilter, CustomFilter, useCustomFields, type CustomFilterValue } from '../custom-fields';
import { ExportButton } from '../export-button';
import { BulkTagBar, TagChips, TagFilter, useTags } from '../tags';

export default function CompaniesPage() {
  const { me } = useSession();
  // A new workspace starts the page afresh: nothing from the last one shows.
  return <Companies key={me.workspace.id} />;
}

function Companies() {
  const { me } = useSession();
  const canWrite = me.role !== 'viewer';
  const [query, setQuery] = useState('');
  const [q, setQ] = useState('');
  const [custom, setCustom] = useState<CustomFilterValue | null>(null);
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  /** Rows ticked for a bulk tag change; cleared when the search changes. */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState<{ ok: boolean; text: string } | null>(null);
  const { byId: tagsById } = useTags();
  const { fields: customFields, status: fieldsStatus } = useCustomFields('company');
  const [membersLoaded, setMembersLoaded] = useState(false);
  const filters = { ...(q && { q }), ...(custom && { field: custom.field, value: custom.value }), ...(tagFilter.length > 0 && { tags: tagFilter.join(',') }) };
  const [items, setItems] = useState<Company[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [adding, setAdding] = useState<string | null>(null); // the new company's id while the dialog is open
  const [reload, setReload] = useState(0);
  /**
   * Bumped by every new search and every reload. An answer checks it on
   * arrival and is dropped if anything newer started meanwhile, so one
   * search's pages and cursor never mix with another's.
   */
  const gen = useRef(0);
  const shownSearch = useRef<string | null>(null);
  /**
   * Add dialogs (by the new company's id) that have sent at least once. A retry
   * after a lost answer gets back what is stored and never changes it: the
   * stored company may already hold a teammate's edits. If what the user sees
   * differs, they are told instead, with a link to check it.
   */
  const tried = useRef(new Set<string>());
  const [notice, setNotice] = useState<{ id: string; name: string } | null>(null);

  // Wait for a pause in typing before searching.
  useEffect(() => {
    const t = setTimeout(() => setQ(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    const g = ++gen.current;
    // The old search's cursor would skip matches in the new one: no paging until this page arrives.
    // Its rows go too, so a failed new search never shows them under the new filter; a reload keeps them.
    const search = JSON.stringify([q, custom, tagFilter]);
    if (shownSearch.current !== search) { shownSearch.current = search; setItems(null); setSelected(new Set()); }
    setNext(null);
    setMore(false);
    const params = new URLSearchParams({ limit: '50', ...filters });
    api<CompanyPage>(`/v1/companies?${params}`).then(checkFilter(params)).then(
      (page) => { if (g === gen.current) { setItems(page.items); setNext(page.nextCursor); setError(null); } },
      (err) => { if (g === gen.current) setError(errorMessage(err)); },
    );
    // filters is made from q and custom, both listed here.
  }, [q, custom, tagFilter, reload]);

  useEffect(() => {
    api<Member[]>('/v1/members').then((m) => { setMembers(m); setMembersLoaded(true); }, () => setMembers([]));
  }, []);

  const owners = useMemo(() => new Map(members.map((m) => [m.userId, m.name])), [members]);

  async function loadMore() {
    if (!next) return;
    const g = gen.current;
    setMore(true);
    try {
      const params = new URLSearchParams({ limit: '50', cursor: next, ...filters });
      const page = checkFilter(params)(await api<CompanyPage>(`/v1/companies?${params}`));
      if (g !== gen.current) return;
      setItems((list) => [...(list ?? []), ...page.items]);
      setNext(page.nextCursor);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    } finally {
      if (g === gen.current) setMore(false);
    }
  }

  const searching = q !== '' || custom !== null || tagFilter.length > 0;
  return (
    <div className="grid gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Companies</h1>
          <p className="text-sm text-muted-foreground">The businesses your contacts work for.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {(me.role === 'owner' || me.role === 'admin') && <Button variant="outline" asChild><Link href="/companies/import"><Upload /> Import</Link></Button>}
          <ExportButton<Company> path="/v1/companies" params={filters} fields={customFields} ready={fieldsStatus === 'ready' && membersLoaded} filename="companies" onError={setError}
            header={['Name', 'Domain', 'Phone', 'GSTIN', 'Address', 'Contacts', 'Owner', 'Added']}
            rows={(page) => page.map((c) => [c.name, c.domain ?? '', c.phone ?? '', c.gstin ?? '', Object.values(c.address).filter(Boolean).join(', '),
              String(c.contactCount), (c.ownerId && owners.get(c.ownerId)) || '', c.createdAt.slice(0, 10)])} />
          {canWrite && <Button onClick={() => setAdding(uuidv7())}><Plus /> Add company</Button>}
        </div>
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
      {bulk && <Alert variant={bulk.ok ? 'brand' : 'destructive'}><AlertTitle>{bulk.text}</AlertTitle></Alert>}
      {notice && (
        <Alert>
          <AlertTitle>“{notice.name}” was saved before your last changes reached us</AlertTitle>
          <AlertDescription>
            Those changes were not applied. <Link href={`/companies/${notice.id}`} className="font-medium underline">Open it</Link> to check its details.
          </AlertDescription>
        </Alert>
      )}

      <Card className="gap-0 py-0">
        <div className="grid gap-3 border-b p-3">
          <div className="flex items-center gap-2">
            <Search className="size-4 text-muted-foreground" aria-hidden />
            <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name or domain"
              aria-label="Search companies" className="h-8" />
          </div>
          <CustomFilter entity="company" onChange={setCustom} />
          <TagFilter value={tagFilter} onChange={setTagFilter} />
        </div>

        {canWrite && selected.size > 0 && (
          <BulkTagBar entity="company" ids={[...selected]}
            onDone={(note, err, done) => {
              setBulk(note ? { ok: true, text: note } : { ok: false, text: err ?? '' });
              setSelected((cur) => new Set([...cur].filter((id) => !done.includes(id))));
              setReload((r) => r + 1);
            }} />
        )}

        {items === null && !error && <p className="p-8 text-center text-sm text-muted-foreground">Loading companies…</p>}

        {items?.length === 0 && (
          searching
            ? <p className="p-8 text-center text-sm text-muted-foreground">No companies match{q && <> “{q}”</>}{custom && <> that custom filter</>}.</p>
            : (
              <div className="grid justify-items-center gap-3 p-10 text-center">
                <span className="grid size-12 place-items-center rounded-full bg-brand/10 text-brand-strong"><Building2 className="size-6" aria-hidden /></span>
                <div>
                  <p className="font-medium">No companies yet</p>
                  <p className="text-sm text-muted-foreground">Add the businesses you work with, then link their people to them.</p>
                </div>
                {canWrite && <Button onClick={() => setAdding(uuidv7())}><Plus /> Add your first company</Button>}
              </div>
            )
        )}

        {items && items.length > 0 && (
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
                <TableHead className="hidden md:table-cell">Contacts</TableHead>
                <TableHead className="hidden lg:table-cell">Owner</TableHead>
                <TableHead className="hidden sm:table-cell">Added</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((c) => (
                <TableRow key={c.id} className="relative">
                  {canWrite && (
                    // Above the row-wide link, so ticking never opens the record.
                    <TableCell className="relative z-10 w-10">
                      <input type="checkbox" aria-label={`Select ${c.name}`} className="size-4 accent-primary" checked={selected.has(c.id)}
                        onChange={(e) => setSelected((cur) => { const next = new Set(cur); if (e.target.checked) next.add(c.id); else next.delete(c.id); return next; })} />
                    </TableCell>
                  )}
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-md bg-muted text-sm font-semibold">{initials(c.name)}</span>
                      <div className="min-w-0">
                        {/* The link covers the whole row. */}
                        <Link href={`/companies/${c.id}`} className="block truncate font-medium after:absolute after:inset-0 hover:underline">{c.name}</Link>
                        {c.tags.length > 0 && <div className="mt-1"><TagChips ids={c.tags} byId={tagsById} max={3} /></div>}
                        {c.domain && <div className="truncate text-xs text-muted-foreground">{c.domain}</div>}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="hidden text-sm tabular-nums md:table-cell">{c.contactCount}</TableCell>
                  <TableCell className="hidden text-sm lg:table-cell">{(c.ownerId && owners.get(c.ownerId)) ?? <span className="text-muted-foreground">—</span>}</TableCell>
                  <TableCell className="hidden text-sm text-muted-foreground sm:table-cell">{new Date(c.createdAt).toLocaleDateString()}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

        {next && (
          <div className="border-t p-3 text-center">
            <Button variant="outline" onClick={() => void loadMore()} disabled={more}>{more ? 'Loading…' : 'Show more'}</Button>
          </div>
        )}
      </Card>

      <Dialog open={adding !== null} onOpenChange={(open) => { if (!open) setAdding(null); }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Add a company</DialogTitle>
            <DialogDescription>Only the name is needed; add the rest when you have it.</DialogDescription>
          </DialogHeader>
          {adding && (
            <CompanyForm
              members={members}
              defaultOwner={me.user.id}
              submitLabel="Add company"
              onSubmit={async (data) => {
                // The same id on every try: a retry after a lost answer finds the company already made.
                const id = adding;
                const retry = tried.current.has(id);
                tried.current.add(id);
                const created = await api<Company>('/v1/companies', { method: 'POST', body: { ...data, id } }).catch((err: unknown) => {
                  // The first try was saved with other values: show what was saved, as for any edited retry.
                  if (err instanceof ApiFailure && err.code === 'id_reused') return api<Company>(`/v1/companies/${id}`);
                  throw err;
                });
                tried.current.delete(id);
                const fields = ['name', 'domain', 'phone', 'gstin', 'ownerId'] as const;
                if (retry && (fields.some((k) => (data[k] ?? null) !== created[k]) || JSON.stringify(data.address ?? {}) !== JSON.stringify(created.address))) setNotice({ id, name: created.name });
                // Show it at once in the full list; a search asks the server again,
                // which also outdates any list request that started before the save.
                // The list shown now, not when the dialog opened, must be the unfiltered one.
                if (shownSearch.current === JSON.stringify(['', null, []])) setItems((list) => list && [created, ...list.filter((c) => c.id !== created.id)]);
                setReload((r) => r + 1);
                // Close only this dialog: the user may have cancelled and opened another meanwhile.
                setAdding((open) => (open === id ? null : open));
              }}
            >
              <Button type="button" variant="ghost" onClick={() => setAdding(null)}>Cancel</Button>
            </CompanyForm>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
