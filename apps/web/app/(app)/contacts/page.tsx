'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Search, UsersRound, Upload } from 'lucide-react';
import type { CompanyPage, Contact, ContactPage, Member, Segment } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api, ApiFailure } from '@/lib/api';
import { initials } from '@/lib/initials';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { ContactForm } from './contact-form';
import { checkFilter, CustomFilter, useCustomFields, type CustomFilterValue } from '../custom-fields';
import { ExportButton } from '../export-button';
import { BulkTagBar, TagChips, TagFilter, useTags } from '../tags';

export default function ContactsPage() {
  const { me } = useSession();
  // A new workspace starts the page afresh: nothing from the last one shows.
  return <Suspense><FromAddress key={me.workspace.id} /></Suspense>;
}

/** See contacts on a segment opens the list with it picked. */
function FromAddress() {
  return <Contacts asked={useSearchParams().get('segment') ?? ''} />;
}

function Contacts({ asked }: { asked: string }) {
  const { me } = useSession();
  const canWrite = me.role !== 'viewer';
  const [query, setQuery] = useState('');
  const [q, setQ] = useState('');
  const [custom, setCustom] = useState<CustomFilterValue | null>(null);
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [segments, setSegments] = useState<Segment[]>([]);
  const [segment, setSegment] = useState(asked);
  /** Rows ticked for a bulk tag change; cleared when the search changes. */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState<{ ok: boolean; text: string } | null>(null);
  const { byId: tagsById } = useTags();
  const { fields: customFields, status: fieldsStatus } = useCustomFields('contact');
  const [membersLoaded, setMembersLoaded] = useState(false);
  const filters = { ...(q && { q }), ...(custom && { field: custom.field, value: custom.value }), ...(tagFilter.length > 0 && { tags: tagFilter.join(',') }), ...(segment && { segment }) };
  const [items, setItems] = useState<Contact[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [adding, setAdding] = useState<string | null>(null); // the new contact's id while the dialog is open
  const [reload, setReload] = useState(0);
  /**
   * Bumped by every new search and every reload. An answer checks it on
   * arrival and is dropped if anything newer started meanwhile, so one
   * search's pages and cursor never mix with another's.
   */
  const gen = useRef(0);
  const shownSearch = useRef<string | null>(null);
  /**
   * Add dialogs (by the new contact's id) that have sent at least once. A retry
   * after a lost answer gets back what is stored and never changes it: the
   * stored contact may already hold a teammate's edits. If what the user sees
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
    const search = JSON.stringify([q, custom, tagFilter, segment]);
    if (shownSearch.current !== search) { shownSearch.current = search; setItems(null); setSelected(new Set()); }
    setNext(null);
    setMore(false);
    const params = new URLSearchParams({ limit: '50', ...filters });
    api<ContactPage>(`/v1/contacts?${params}`).then(checkFilter(params)).then(
      (page) => { if (g === gen.current) { setItems(page.items); setNext(page.nextCursor); setError(null); } },
      (err) => { if (g === gen.current) setError(errorMessage(err)); },
    );
    // filters is made from these, all listed here.
  }, [q, custom, tagFilter, segment, reload]);

  /** Company names by id, looked up for the contacts shown. */
  const [companyNames, setCompanyNames] = useState<Map<string, string>>(new Map());
  const askedCompanies = useRef(new Set<string>());
  useEffect(() => {
    api<Segment[]>('/v1/segments').then(setSegments, () => {}); // the list works without them
    api<Member[]>('/v1/members').then((m) => { setMembers(m); setMembersLoaded(true); }, () => setMembers([]));
  }, []);

  const owners = useMemo(() => new Map(members.map((m) => [m.userId, m.name])), [members]);
  // Each company is looked up once, by id, in one batch per page, so any company shows by name, not only recent ones.
  useEffect(() => {
    const ids = [...new Set((items ?? []).map((c) => c.companyId).filter((c): c is string => !!c && !askedCompanies.current.has(c)))];
    if (!ids.length) return;
    ids.forEach((cid) => askedCompanies.current.add(cid));
    // One request per 100 ids (the API's limit); on failure the ids may be asked again with the next page.
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      api<CompanyPage>(`/v1/companies?${new URLSearchParams({ ids: batch.join(','), limit: '100' })}`).then(
        (page) => setCompanyNames((m) => new Map([...m, ...page.items.map((c) => [c.id, c.name] as const)])),
        () => batch.forEach((cid) => askedCompanies.current.delete(cid)),
      );
    }
  }, [items]);

  async function loadMore() {
    if (!next) return;
    const g = gen.current;
    setMore(true);
    try {
      const params = new URLSearchParams({ limit: '50', cursor: next, ...filters });
      const page = checkFilter(params)(await api<ContactPage>(`/v1/contacts?${params}`));
      if (g !== gen.current) return;
      setItems((list) => [...(list ?? []), ...page.items]);
      setNext(page.nextCursor);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    } finally {
      if (g === gen.current) setMore(false);
    }
  }

  const searching = q !== '' || custom !== null || tagFilter.length > 0 || segment !== '';
  return (
    <div className="grid gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Contacts</h1>
          <p className="text-sm text-muted-foreground">The people you sell to and work with.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {(me.role === 'owner' || me.role === 'admin') && <Button variant="outline" asChild><Link href="/contacts/import"><Upload /> Import</Link></Button>}
          <ExportButton<Contact> path="/v1/contacts" params={filters} fields={customFields} ready={fieldsStatus === 'ready' && membersLoaded} filename="contacts" onError={setError}
            header={['Name', 'Email', 'Phone', 'Company', 'Source', 'Owner', 'Added']}
            rows={async (page) => {
              const ids = [...new Set(page.map((c) => c.companyId).filter((c): c is string => !!c))];
              const names = new Map(ids.length
                ? (await api<CompanyPage>(`/v1/companies?${new URLSearchParams({ ids: ids.join(','), limit: '100' })}`)).items.map((c) => [c.id, c.name])
                : []);
              return page.map((c) => [c.name, c.email ?? '', c.phone ?? '', (c.companyId && names.get(c.companyId)) || '', c.source ?? '',
                (c.ownerId && owners.get(c.ownerId)) || '', c.createdAt.slice(0, 10)]);
            }} />
          {canWrite && <Button onClick={() => setAdding(uuidv7())}><Plus /> Add contact</Button>}
        </div>
      </header>

      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle></Alert>}
      {bulk && <Alert variant={bulk.ok ? 'brand' : 'destructive'}><AlertTitle>{bulk.text}</AlertTitle></Alert>}
      {notice && (
        <Alert>
          <AlertTitle>“{notice.name}” was saved before your last changes reached us</AlertTitle>
          <AlertDescription>
            Those changes were not applied. <Link href={`/contacts/${notice.id}`} className="font-medium underline">Open it</Link> to check its details.
          </AlertDescription>
        </Alert>
      )}

      <Card className="gap-0 py-0">
        <div className="grid gap-3 border-b p-3">
          <div className="flex items-center gap-2">
            <Search className="size-4 text-muted-foreground" aria-hidden />
            <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name, email or phone"
              aria-label="Search contacts" className="h-8" />
          </div>
          <CustomFilter entity="contact" onChange={setCustom} />
          <TagFilter value={tagFilter} onChange={setTagFilter} />
          <div className="flex flex-wrap items-center gap-2">
            {(segments.length > 0 || segment) && (
              <NativeSelect aria-label="Segment" className="h-8 w-auto max-w-full" value={segment} onChange={(e) => setSegment(e.target.value)}>
                <option value="">Any segment</option>
                {segments.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </NativeSelect>
            )}
            <Link href="/contacts/segments" className="text-sm text-muted-foreground underline hover:text-foreground">{segments.length ? 'Manage segments' : 'Save groups of contacts as segments'}</Link>
          </div>
        </div>

        {canWrite && selected.size > 0 && (
          <BulkTagBar entity="contact" ids={[...selected]}
            onDone={(note, err, done) => {
              setBulk(note ? { ok: true, text: note } : { ok: false, text: err ?? '' });
              setSelected((cur) => new Set([...cur].filter((id) => !done.includes(id))));
              setReload((r) => r + 1);
            }} />
        )}

        {items === null && !error && <p className="p-8 text-center text-sm text-muted-foreground">Loading contacts…</p>}

        {items?.length === 0 && (
          searching
            ? <p className="p-8 text-center text-sm text-muted-foreground">No contacts match{q && <> “{q}”</>}{custom && <> that custom filter</>}.</p>
            : (
              <div className="grid justify-items-center gap-3 p-10 text-center">
                <span className="grid size-12 place-items-center rounded-full bg-brand/10 text-brand-strong"><UsersRound className="size-6" aria-hidden /></span>
                <div>
                  <p className="font-medium">No contacts yet</p>
                  <p className="text-sm text-muted-foreground">Add the people you work with to keep their details in one place.</p>
                </div>
                {canWrite && <Button onClick={() => setAdding(uuidv7())}><Plus /> Add your first contact</Button>}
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
                <TableHead className="hidden md:table-cell">Phone</TableHead>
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
                      <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-full bg-muted text-sm font-semibold">{initials(c.name)}</span>
                      <div className="min-w-0">
                        {/* The link covers the whole row. */}
                        <Link href={`/contacts/${c.id}`} className="block truncate font-medium after:absolute after:inset-0 hover:underline">{c.name}</Link>
                        {c.tags.length > 0 && <div className="mt-1"><TagChips ids={c.tags} byId={tagsById} max={3} /></div>}
                        {(c.email || c.companyId) && (
                          <div className="truncate text-xs text-muted-foreground">
                            {[c.email, c.companyId && companyNames.get(c.companyId)].filter(Boolean).join(' · ')}
                          </div>
                        )}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="hidden text-sm md:table-cell">{c.phone ?? <span className="text-muted-foreground">—</span>}</TableCell>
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
            <DialogTitle>Add a contact</DialogTitle>
            <DialogDescription>Only the name is needed; add the rest when you have it.</DialogDescription>
          </DialogHeader>
          {adding && (
            <ContactForm
              members={members}
              defaultOwner={me.user.id}
              submitLabel="Add contact"
              onSubmit={async (data) => {
                // The same id on every try: a retry after a lost answer finds the contact already made.
                const id = adding;
                const retry = tried.current.has(id);
                tried.current.add(id);
                const created = await api<Contact>('/v1/contacts', { method: 'POST', body: { ...data, id } }).catch((err: unknown) => {
                  // The first try was saved with other values: show what was saved, as for any edited retry.
                  if (err instanceof ApiFailure && err.code === 'id_reused') return api<Contact>(`/v1/contacts/${id}`);
                  throw err;
                });
                tried.current.delete(id);
                const fields = ['name', 'email', 'phone', 'companyId', 'ownerId', 'source'] as const;
                if (retry && (fields.some((k) => (data[k] ?? null) !== created[k]))) setNotice({ id, name: created.name });
                // Show it at once in the full list; a search asks the server again,
                // which also outdates any list request that started before the save.
                // The list shown now, not when the dialog opened, must be the unfiltered one.
                if (shownSearch.current === JSON.stringify(['', null, [], ''])) setItems((list) => list && [created, ...list.filter((c) => c.id !== created.id)]);
                setReload((r) => r + 1);
                // Close only this dialog: the user may have cancelled and opened another meanwhile.
                setAdding((open) => (open === id ? null : open));
              }}
            >
              <Button type="button" variant="ghost" onClick={() => setAdding(null)}>Cancel</Button>
            </ContactForm>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
