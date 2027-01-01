'use client';

import Link from 'next/link';
import { Plus, Repeat } from 'lucide-react';
import { RetainerBadge } from './retainer-badge';
import type { RetainerPage } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@c2b/ui/table';
import { formatMoney } from '@/lib/money';
import { useSession } from '@/lib/session';
import { usePages } from '@/lib/list';
import { day } from '../projects/status';
import { LoadingRows } from '../loading-parts';

export default function RetainersPage() {
  const { me } = useSession();
  return <Retainers key={me.workspace.id} canWrite={me.role !== 'viewer'} />;
}

function Retainers({ canWrite }: { canWrite: boolean }) {
  const { items, next, error, loading, retry, showMore } = usePages<RetainerPage>('/v1/retainers');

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
          <Button size="sm" variant="outline" className="mt-2 w-fit" onClick={retry}>Try again</Button>
        </Alert>
      )}
      <Card className="gap-0 py-0">
        {items === null && !error && <LoadingRows label="Loading retainers…" />}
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
        {next && <div className="border-t p-3 text-center"><Button variant="outline" disabled={loading} onClick={showMore}>{loading ? 'Loading…' : 'Show more'}</Button></div>}
      </Card>
    </div>
  );
}
