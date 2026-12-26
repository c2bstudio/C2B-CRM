'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Plus } from 'lucide-react';
import type { BookingPage } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Input } from '@c2b/ui/input';
import { api } from '@/lib/api';
import { errorMessage, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';

/** Settings › Booking pages: everyone sees them; owners and admins set them up. */
export default function BookingPagesPage() {
  const { me } = useSession();
  return <Pages key={me.workspace.id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function Pages({ canManage }: { canManage: boolean }) {
  const router = useRouter();
  const [pages, setPages] = useState<BookingPage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  useUnloadWarning(!!name.trim() && !busy);
  /** The same name tried again keeps its id, so a lost answer never makes a second page. */
  const tried = useRef({ name: '', id: '' });

  useEffect(() => {
    let live = true;
    api<BookingPage[]>('/v1/booking-pages').then((p) => { if (live) setPages(p); }, (err) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, []);

  async function add(e: FormEvent) {
    e.preventDefault();
    const clean = name.trim();
    if (!clean || busy) return;
    setBusy(true);
    setError(null);
    if (tried.current.name !== clean) tried.current = { name: clean, id: uuidv7() };
    try {
      const made = await api<BookingPage>('/v1/booking-pages', { method: 'POST', body: { id: tried.current.id, name: clean } });
      router.push(`/settings/booking/${made.id}`);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Booking pages</h1>
        <p className="text-sm text-muted-foreground">Let people pick a free time with you. Each meeting goes to its lead or contact, with a task on the day.</p>
      </header>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {canManage && (
        <form onSubmit={add} className="flex flex-wrap items-center gap-2">
          <Input aria-label="New page name" placeholder="New page, such as Intro call" value={name} maxLength={100} disabled={busy} onChange={(e) => setName(e.target.value)} className="w-full sm:w-72" />
          <Button type="submit" disabled={busy || !name.trim()}><Plus /> Add page</Button>
        </form>
      )}
      <Card className="gap-0 py-0">
        {!pages && !error && <p className="p-8 text-center text-sm text-muted-foreground">Loading…</p>}
        {pages?.length === 0 && <p className="p-8 text-center text-sm text-muted-foreground">No booking pages yet.{canManage && ' Name the first one above.'}</p>}
        {!!pages?.length && (
          <ul className="divide-y">
            {pages.map((f) => (
              <li key={f.id}>
                <Link href={`/settings/booking/${f.id}`} className="flex flex-wrap items-center justify-between gap-2 p-4 hover:bg-muted/50">
                  <span className="flex min-w-0 items-center gap-2 font-medium"><span className="truncate">{f.name}</span>{f.archived && <Badge variant="outline">Archived</Badge>}</span>
                  <span className="text-sm text-muted-foreground">
                    {f.durationMin} min · {f.ownerName ?? 'nobody'} · {f.upcoming} to come
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
