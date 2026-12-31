'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowLeft, ArrowUp, ExternalLink, Trash2 } from 'lucide-react';
import { updateLandingPageInput, type BookingPage, type Form, type LandingBlock, type LandingPage, type LandingPageSummary } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api } from '@/lib/api';
import { errorMessage, SavedNote, useDirtyGuard } from '@/lib/save';
import { useSession } from '@/lib/session';
import { Blocks } from '../../../../p/blocks';
import { LoadingLines } from '../../../loading-parts';

interface Lists { forms: Form[]; bookings: BookingPage[]; pages: LandingPageSummary[] }
type Kind = LandingBlock['kind'];
const KINDS: Record<Kind, string> = { heading: 'Heading', text: 'Text', points: 'List', quote: 'Quote', button: 'Button', form: 'Form', booking: 'Booking page' };

export default function LandingPagePage() {
  const { me } = useSession();
  const { id } = useParams<{ id: string }>();
  return <PageView key={`${me.workspace.id}/${id}`} id={id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function PageView({ id, canManage }: { id: string; canManage: boolean }) {
  const [page, setPage] = useState<LandingPage | null>(null);
  const [lists, setLists] = useState<Lists | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    Promise.all([api<LandingPage>(`/v1/landing-pages/${encodeURIComponent(id)}`), api<Form[]>('/v1/forms'), api<BookingPage[]>('/v1/booking-pages'), api<LandingPageSummary[]>('/v1/landing-pages')]).then(
      ([p, forms, bookings, pages]) => { if (live) { setPage(p); setLists({ forms, bookings, pages: pages.filter((x) => x.id !== p.id) }); } },
      (err) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, [id]);
  return (
    <div className="grid grid-cols-1 gap-6">
      <Link href="/settings/pages" className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Landing pages</Link>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {!page && !error && <LoadingLines />}
      {page && lists && <Builder page={page} lists={lists} canManage={canManage} onSaved={setPage} />}
    </div>
  );
}

function starting(kind: Kind, l: Lists): LandingBlock {
  switch (kind) {
    case 'points': return { kind, items: [''] };
    case 'quote': return { kind, text: '', by: '' };
    case 'button': return { kind, label: '', url: '', pageId: null };
    case 'form': return { kind, formId: l.forms.find((f) => !f.archived)?.id ?? '', nextPageId: null };
    case 'booking': return { kind, bookingPageId: l.bookings.find((b) => !b.archived)?.id ?? '' };
    default: return { kind, text: '' };
  }
}

function Builder({ page, lists, canManage, onSaved }: { page: LandingPage; lists: Lists; canManage: boolean; onSaved: (p: LandingPage) => void }) {
  const router = useRouter();
  const [title, setTitle] = useState(page.title);
  const [description, setDescription] = useState(page.description);
  // Each keeps a number, so moving one never moves what is typed into another.
  const nextKey = useRef(page.blocks.length);
  const [rows, setRows] = useState(() => page.blocks.map((b, key) => ({ key, b })));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState('');
  const { touch, clean } = useDirtyGuard(() => {});
  const locked = busy || !canManage;
  const change = <T,>(set: (v: T) => void) => (v: T) => { set(v); setDirty(true); setSaved(''); touch(); };
  const setBlock = (key: number, b: LandingBlock) => change(setRows)(rows.map((r) => (r.key === key ? { key, b } : r)));
  const move = (n: number, by: number) => {
    const next = [...rows];
    next.splice(n + by, 0, ...next.splice(n, 1));
    change(setRows)(next);
  };
  const kinds = (Object.keys(KINDS) as Kind[]).filter((k) => (k !== 'form' || lists.forms.some((f) => !f.archived)) && (k !== 'booking' || lists.bookings.some((b) => !b.archived)));

  async function save(published?: boolean) {
    if (busy) return;
    const body = { expectedRevision: page.revision, title, description, blocks: rows.map((r) => (r.b.kind === 'points' ? { ...r.b, items: r.b.items.map((i) => i.trim()).filter(Boolean) } : r.b)), ...(published !== undefined && { published }) };
    const parsed = updateLandingPageInput.safeParse(body);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      const n = issue?.path[0] === 'blocks' && typeof issue.path[1] === 'number' ? `Block ${issue.path[1] + 1}: ` : '';
      return setError(n + (issue?.message ?? 'Check the page'));
    }
    setBusy(true);
    setError(null);
    setSaved('');
    try {
      const p = await api<LandingPage>(`/v1/landing-pages/${page.id}`, { method: 'PATCH', body: parsed.data });
      onSaved(p);
      // Shown as it was stored: trimmed, and without the empty points.
      setTitle(p.title);
      setDescription(p.description);
      setRows(p.blocks.map((b, n) => ({ key: rows[n]?.key ?? nextKey.current++, b })));
      setDirty(false);
      clean();
      setSaved(published ? 'Published' : 'Saved');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  async function takeDown(remove: boolean) {
    if (busy || !confirm(remove ? `Delete the page ${page.title}? Its address stops working.` : 'Take this page down? Visitors will see that it is not available.')) return;
    setBusy(true);
    setError(null);
    setSaved('');
    try {
      if (remove) {
        await api(`/v1/landing-pages/${page.id}?expectedRevision=${page.revision}`, { method: 'DELETE' });
        clean();
        return router.push('/settings/pages');
      }
      onSaved(await api<LandingPage>(`/v1/landing-pages/${page.id}`, { method: 'PATCH', body: { expectedRevision: page.revision, published: false } }));
    } catch (err) {
      setError(errorMessage(err));
    }
    setBusy(false);
  }
  const link = `${window.location.origin}/p/${page.id}`;

  return (
    <form onSubmit={(e: FormEvent) => { e.preventDefault(); void save(); }} noValidate className="grid grid-cols-1 gap-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2"><h1 className="min-w-0 text-2xl font-semibold break-words">{page.title}</h1><Badge variant="outline">{!page.publishedAt ? 'Draft' : page.changed ? 'Published, with changes not out yet' : 'Published'}</Badge></div>
        <p className="text-sm text-muted-foreground">{page.visits === 1 ? '1 visit' : `${page.visits} visits`} · {page.leads === 1 ? '1 lead' : `${page.leads} leads`} in 30 days</p>
      </header>
      {page.publishedAt && (
        <Card><CardContent className="flex flex-wrap items-end gap-2">
          <Field label="Address to share" htmlFor="p-link" className="min-w-0 flex-1 basis-60"><Input id="p-link" readOnly value={link} onFocus={(e) => e.target.select()} className="font-mono text-xs" /></Field>
          <Button asChild variant="outline"><a href={link} target="_blank" rel="noreferrer"><ExternalLink /> Open</a></Button>
          {canManage && <Button type="button" variant="outline" disabled={busy} onClick={() => void takeDown(false)}>Take down</Button>}
        </CardContent></Card>
      )}
      <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-2">
        <div className="grid grid-cols-1 gap-6">
          <Card>
            <CardContent className="grid gap-4">
              <Field label="Page name" htmlFor="p-title" hint="Shown in the browser tab and in search results."><Input id="p-title" value={title} maxLength={100} disabled={locked} onChange={(e) => change(setTitle)(e.target.value)} /></Field>
              <Field label="Short description (optional)" htmlFor="p-description" hint="Shown under the name when the page is shared or found."><Textarea id="p-description" rows={2} value={description} maxLength={200} disabled={locked} onChange={(e) => change(setDescription)(e.target.value)} /></Field>
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle className="text-base">Blocks</CardTitle><CardDescription>What visitors read, from top to bottom.</CardDescription></CardHeader>
            <CardContent className="grid gap-3">
              <ol className="grid gap-3">
                {rows.map(({ key, b }, n) => {
                  const what = `block ${n + 1}, ${KINDS[b.kind].toLowerCase()}`;
                  return (
                    <li key={key} className="grid gap-2 rounded-md border p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm text-muted-foreground">{KINDS[b.kind]}</span>
                        {canManage && (
                          <span className="flex shrink-0">
                            <Button type="button" variant="ghost" size="icon" aria-label={`Move ${what} up`} disabled={locked || n === 0} onClick={() => move(n, -1)}><ArrowUp /></Button>
                            <Button type="button" variant="ghost" size="icon" aria-label={`Move ${what} down`} disabled={locked || n === rows.length - 1} onClick={() => move(n, 1)}><ArrowDown /></Button>
                            <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${what}`} disabled={locked} onClick={() => change(setRows)(rows.filter((r) => r.key !== key))}><Trash2 /></Button>
                          </span>
                        )}
                      </div>
                      <BlockFields b={b} what={what} lists={lists} locked={locked} onChange={(next) => setBlock(key, next)} />
                    </li>
                  );
                })}
              </ol>
              {canManage && rows.length < 40 && (
                <NativeSelect aria-label="Add a block" value="" disabled={locked} onChange={(e) => { const k = e.target.value as Kind | ''; if (k) change(setRows)([...rows, { key: nextKey.current++, b: starting(k, lists) }]); }}>
                  <option value="">Add a block…</option>
                  {kinds.map((k) => <option key={k} value={k}>{KINDS[k]}</option>)}
                </NativeSelect>
              )}
            </CardContent>
          </Card>
        </div>
        <Card>
          <CardHeader><CardTitle className="text-base">Preview</CardTitle></CardHeader>
          <CardContent>{rows.length ? <Blocks blocks={rows.map((r) => r.b)} preview /> : <p className="text-sm text-muted-foreground">Add a block to start.</p>}</CardContent>
        </Card>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {canManage && (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void takeDown(true)}>Delete</Button>
          <span className="ml-auto"><SavedNote show={!!saved} text={saved} /></span>
          <Button type="submit" variant="outline" disabled={busy || !dirty}>{busy ? 'Saving…' : 'Save draft'}</Button>
          <Button type="button" disabled={busy || (!dirty && !!page.publishedAt && !page.changed)} onClick={() => void save(true)}>Publish</Button>
        </div>
      )}
    </form>
  );
}

function BlockFields({ b, what, lists, locked, onChange }: { b: LandingBlock; what: string; lists: Lists; locked: boolean; onChange: (b: LandingBlock) => void }) {
  const pages = (selected: string | null) => (
    <>{selected && !lists.pages.some((p) => p.id === selected) && <option value={selected}>(deleted page)</option>}{lists.pages.map((p) => <option key={p.id} value={p.id}>{p.title}{!p.publishedAt && ' (not published)'}</option>)}</>
  );
  switch (b.kind) {
    case 'heading': return <Input aria-label={`Words of ${what}`} value={b.text} maxLength={150} disabled={locked} onChange={(e) => onChange({ ...b, text: e.target.value })} />;
    case 'text': return <Textarea aria-label={`Words of ${what}`} rows={4} value={b.text} maxLength={3000} disabled={locked} onChange={(e) => onChange({ ...b, text: e.target.value })} />;
    case 'points': return <Textarea aria-label={`Points of ${what}, one per line`} placeholder="One point per line" rows={4} value={b.items.join('\n')} disabled={locked} onChange={(e) => onChange({ ...b, items: e.target.value.split('\n') })} />;
    case 'quote': return <><Textarea aria-label={`Words of ${what}`} rows={3} value={b.text} maxLength={600} disabled={locked} onChange={(e) => onChange({ ...b, text: e.target.value })} /><Input aria-label={`Who said ${what}`} placeholder="Who said it" value={b.by} maxLength={100} disabled={locked} onChange={(e) => onChange({ ...b, by: e.target.value })} /></>;
    case 'button': return (
      <div className="grid gap-2 sm:grid-cols-2">
        <Input aria-label={`Label of ${what}`} placeholder="Label" value={b.label} maxLength={40} disabled={locked} onChange={(e) => onChange({ ...b, label: e.target.value })} />
        <NativeSelect aria-label={`Where ${what} goes`} value={b.pageId ?? ''} disabled={locked} onChange={(e) => onChange({ ...b, pageId: e.target.value || null, url: e.target.value ? null : '' })}><option value="">An address on the web</option>{pages(b.pageId)}</NativeSelect>
        {b.pageId === null && <Input aria-label={`Address for ${what}`} type="url" inputMode="url" placeholder="https://" className="sm:col-span-2" value={b.url ?? ''} maxLength={500} disabled={locked} onChange={(e) => onChange({ ...b, url: e.target.value })} />}
      </div>
    );
    case 'form': return (
      <div className="grid gap-2 sm:grid-cols-2">
        <NativeSelect aria-label={`Form for ${what}`} value={b.formId} disabled={locked} onChange={(e) => onChange({ ...b, formId: e.target.value })}>{lists.forms.filter((f) => !f.archived || f.id === b.formId).map((f) => <option key={f.id} value={f.id}>{f.name}{f.archived && ' (archived)'}</option>)}</NativeSelect>
        <NativeSelect aria-label={`After sending ${what}`} value={b.nextPageId ?? ''} disabled={locked} onChange={(e) => onChange({ ...b, nextPageId: e.target.value || null })}><option value="">Then: thank them here</option>{pages(b.nextPageId)}</NativeSelect>
      </div>
    );
    case 'booking': return <NativeSelect aria-label={`Booking page for ${what}`} value={b.bookingPageId} disabled={locked} onChange={(e) => onChange({ kind: 'booking', bookingPageId: e.target.value })}>{lists.bookings.filter((p) => !p.archived || p.id === b.bookingPageId).map((p) => <option key={p.id} value={p.id}>{p.name}{p.archived && ' (archived)'}</option>)}</NativeSelect>;
  }
}
