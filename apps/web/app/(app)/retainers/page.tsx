'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Plus, Repeat } from 'lucide-react';
import { RetainerBadge } from './retainer-badge';
import type { Retainer, RetainerPage } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { api } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { day } from '../projects/status';

export default function RetainersPage() {
  const { me } = useSession();
  return <Retainers key={me.workspace.id} canWrite={me.role !== 'viewer'} />;
}

function Retainers({ canWrite }: { canWrite: boolean }) {
  const [items, setItems] = useState<Retainer[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const live = useRef(true);

  async function load(cursor?: string) {
    setLoading(true);
    setError(null);
    try {
      const page = await api<RetainerPage>(`/v1/retainers${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (!live.current) return;
      setItems((had) => (cursor ? [...(had ?? []), ...page.items] : page.items));
      setNext(page.nextCursor);
    } catch (err) {
      if (live.current) setError(errorMessage(err));
    } finally {
      if (live.current) setLoading(false);
    }
  }
  useEffect(() => {
    live.current = true;
    void load();
    return () => { live.current = false; };
  }, []);

  const make = <Button asChild><Link href="/retainers/new"><Plus /> New retainer</Link></Button>;
  return (
    <div className="grid grid-cols-1 gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Retainers</h1>
          <p className="text-sm text-muted-foreground">Clients you bill every month or quarter. Each invoice is made for you on its day.</p>
        </div>
        {canWrite && make}
      </header>
      {error && (
        <Alert variant="destructive">
          <AlertTitle>{error}</AlertTitle>
          <Button size="sm" variant="outline" className="mt-2 w-fit" onClick={() => void load(items ? next ?? undefined : undefined)}>Try again</Button>
        </Alert>
      )}
      <Card className="gap-0 py-0">
        {items === null && !error && <p className="p-8 text-center text-sm text-muted-foreground">Loading retainers…</p>}
        {items?.length === 0 && (
          <div className="grid justify-items-center gap-3 p-10 text-center">
            <Repeat className="size-8 text-brand-strong" aria-hidden />
            <div>
              <p className="font-medium">No retainers yet</p>
              <p className="text-sm text-muted-foreground">Set one up for work you bill again and again.</p>
            </div>
            {canWrite && make}
          </div>
        )}
        {items && items.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Retainer</TableHead>
                <TableHead className="hidden sm:table-cell">Status</TableHead>
                <TableHead className="hidden md:table-cell">Next invoice</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((r) => (
                <TableRow key={r.id} className="relative">
                  <TableCell className="max-w-0 w-full">
                    <Link href={`/retainers/${r.id}`} className="block truncate font-medium after:absolute after:inset-0 hover:underline">{r.title}</Link>
                    <span className="block truncate text-xs text-muted-foreground">{r.contactName}</span>
                    <span className="mt-1 block sm:hidden"><RetainerBadge retainer={r} /></span>
                  </TableCell>
                  <TableCell className="hidden sm:table-cell"><RetainerBadge retainer={r} /></TableCell>
                  <TableCell className="hidden whitespace-nowrap text-muted-foreground md:table-cell">{r.status === 'active' ? day(r.nextOn) : '—'}</TableCell>
                  <TableCell className="text-right whitespace-nowrap tabular-nums">
                    {formatMoney(r.totalPaise, r.currency)}
                    <span className="block text-xs text-muted-foreground">{r.everyMonths === 1 ? 'a month' : 'a quarter'}</span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {next && <div className="border-t p-3 text-center"><Button variant="outline" disabled={loading} onClick={() => void load(next)}>{loading ? 'Loading…' : 'Show more'}</Button></div>}
      </Card>
    </div>
  );
}
