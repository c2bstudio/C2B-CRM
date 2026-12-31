'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Plus } from 'lucide-react';
import type { LandingPage, LandingPageSummary } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Input } from '@c2b/ui/input';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { SiteDomainCard } from './site-domain';
import { uuidv7 } from '@/lib/uuid';
import { LoadingRows } from '../../loading-parts';

/** Settings › Landing pages: everyone sees them; owners and admins build them. */
export default function LandingPagesPage() {
  const { me } = useSession();
  return <Pages key={me.workspace.id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function Pages({ canManage }: { canManage: boolean }) {
  const router = useRouter();
  const [pages, setPages] = useState<LandingPageSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  /** The same name tried again keeps its id, so a lost answer never makes a second page. */
  const tried = useRef({ title: '', id: '' });
  const here = useRef(true);

  useEffect(() => {
    let live = true;
    here.current = true; // again after React's dev-mode remount
    api<LandingPageSummary[]>('/v1/landing-pages').then((p) => { if (live) setPages(p); }, (err) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; here.current = false; };
  }, []);

  async function add(e: FormEvent) {
    e.preventDefault();
    const clean = title.trim();
    if (!clean || busy) return;
    setBusy(true);
    setError(null);
    if (tried.current.title !== clean) tried.current = { title: clean, id: uuidv7() };
    try {
      const made = await api<LandingPage>('/v1/landing-pages', { method: 'POST', body: { id: tried.current.id, title: clean } });
      if (here.current) router.push(`/settings/pages/${made.id}`);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Landing pages</h1>
        <p className="text-sm text-muted-foreground">One page for one offer, ending in your form or a booking.</p>
      </header>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {canManage && (
        <form onSubmit={(e) => void add(e)} className="flex flex-wrap items-center gap-2">
          <Input aria-label="New page name" placeholder="New page, such as Free website check" value={title} maxLength={100} disabled={busy} onChange={(e) => setTitle(e.target.value)} className="w-full sm:w-80" />
          <Button type="submit" disabled={busy || !title.trim()}><Plus /> Add page</Button>
        </form>
      )}
      <Card className="gap-0 py-0">
        {!pages && !error && <LoadingRows label="Loading pages…" />}
        {pages?.length === 0 && <p className="p-8 text-center text-sm text-muted-foreground">No landing pages yet.{canManage && ' Name the first one above.'}</p>}
        {!!pages?.length && (
          <ul className="divide-y">
            {pages.map((p) => (
              <li key={p.id}>
                <Link href={`/settings/pages/${p.id}`} className="flex flex-wrap items-center justify-between gap-2 p-4 hover:bg-muted/50">
                  <span className="flex min-w-0 items-center gap-2 font-medium"><span className="truncate">{p.title}</span><Badge variant="outline">{p.publishedAt ? 'Published' : 'Draft'}</Badge></span>
                  <span className="text-sm text-muted-foreground">{p.visits === 1 ? '1 visit' : `${p.visits} visits`} · {p.leads === 1 ? '1 lead' : `${p.leads} leads`} in 30 days</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {canManage && pages && <SiteDomainCard pages={pages} />}
    </div>
  );
}
