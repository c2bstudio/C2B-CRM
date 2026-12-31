'use client';

import Link from 'next/link';
import { Megaphone, Plus } from 'lucide-react';
import type { CampaignPage } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { useSession } from '@/lib/session';
import { usePages } from '@/lib/list';
import { about, StatusBadge } from './words';

export default function CampaignsPage() {
  const { me } = useSession();
  return <Campaigns key={me.workspace.id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function Campaigns({ canManage }: { canManage: boolean }) {
  const { items, next, error, loading, retry, showMore } = usePages<CampaignPage>('/v1/campaigns');

  const add = <Button asChild><Link href="/campaigns/new"><Plus /> New campaign</Link></Button>;
  return (
    <div className="grid grid-cols-1 gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Campaigns</h1>
          <p className="text-sm text-muted-foreground">Messages to a whole segment by email, WhatsApp or SMS, one at a time or days apart.</p>
        </div>
        {canManage && add}
      </header>
      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle><Button size="sm" variant="outline" className="mt-2 w-fit" onClick={retry}>Try again</Button></Alert>}
      <Card className="gap-0 py-0">
        {!items && !error && <p role="status" className="p-8 text-center text-sm text-muted-foreground">Loading campaigns…</p>}
        {items?.length === 0 && (
          <div className="grid justify-items-center gap-3 p-10 text-center">
            <Megaphone className="size-8 text-brand-strong" aria-hidden />
            <div><p className="font-medium">No campaigns yet</p><p className="text-sm text-muted-foreground">Write to everyone in a segment, and let the next messages follow by themselves.</p></div>
            {canManage && add}
          </div>
        )}
        {items && items.length > 0 && (
          <ul className="divide-y">
            {items.map((c) => (
              <li key={c.id} className="relative flex items-start justify-between gap-4 px-4 py-3 hover:bg-muted/40">
                <div className="min-w-0"><Link href={`/campaigns/${c.id}`} className="block truncate font-medium after:absolute after:inset-0 hover:underline">{c.name}</Link><p className="text-sm break-words text-muted-foreground">{about(c)}</p></div>
                <StatusBadge status={c.status} />
              </li>
            ))}
          </ul>
        )}
        {next && <div className="border-t p-3 text-center"><Button variant="outline" disabled={loading} onClick={showMore}>{loading ? 'Loading…' : 'Show more'}</Button></div>}
      </Card>
    </div>
  );
}
