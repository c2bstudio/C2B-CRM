'use client';

import Link from 'next/link';
import { Plus, Workflow as WorkflowIcon } from 'lucide-react';
import { WORKFLOW_TEMPLATES, type WorkflowPage } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { Card } from '@c2b/ui/card';
import { useSession } from '@/lib/session';
import { usePages } from '@/lib/list';
import { LiveBadge } from './live-badge';
import { TRIGGER } from './words';
import { LoadingRows } from '../loading-parts';

export default function WorkflowsPage() {
  const { me } = useSession();
  return <Workflows key={me.workspace.id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function Workflows({ canManage }: { canManage: boolean }) {
  const { items, next, error, loading, retry, showMore } = usePages<WorkflowPage>('/v1/workflows');

  const add = <Button asChild><Link href="/workflows/new"><Plus /> New workflow</Link></Button>;
  return (
    <div className="grid grid-cols-1 gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Workflows</h1>
          <p className="text-sm text-muted-foreground">When something happens, the steps you set are taken for you.</p>
        </div>
        {canManage && add}
      </header>
      {error && (
        <Alert variant="destructive">
          <AlertTitle>{error}</AlertTitle>
          <Button size="sm" variant="outline" className="mt-2 w-fit" onClick={retry}>Try again</Button>
        </Alert>
      )}
      <Card className="gap-0 py-0">
        {items === null && !error && <LoadingRows label="Loading workflows…" />}
        {items?.length === 0 && (
          <div className="grid justify-items-center gap-3 p-10 text-center">
            <WorkflowIcon className="size-8 text-brand-strong" aria-hidden />
            <div>
              <p className="font-medium">No workflows yet</p>
              <p className="text-sm text-muted-foreground">Start with a task to call every new lead.</p>
            </div>
            {canManage && add}
          </div>
        )}
        {items && items.length > 0 && (
          <ul className="divide-y">
            {items.map((w) => (
              <li key={w.id} className="relative flex items-start justify-between gap-4 px-4 py-3 hover:bg-muted/40">
                <div className="min-w-0">
                  <Link href={`/workflows/${w.id}`} className="block truncate font-medium after:absolute after:inset-0 hover:underline">{w.name}</Link>
                  <p className="text-sm text-muted-foreground">{TRIGGER[w.trigger.kind]}</p>
                  {(w.waiting > 0 || w.failed > 0) && (
                    <p className="text-xs text-muted-foreground">{[w.waiting > 0 && `${w.waiting >= 1000 ? '1000+' : w.waiting} going`, w.failed > 0 && `${w.failed >= 1000 ? '1000+' : w.failed} failed`].filter(Boolean).join(' · ')}</p>
                  )}
                </div>
                <LiveBadge live={w.live} />
              </li>
            ))}
          </ul>
        )}
        {next && <div className="border-t p-3 text-center"><Button variant="outline" disabled={loading} onClick={showMore}>{loading ? 'Loading…' : 'Show more'}</Button></div>}
      </Card>
      {canManage && (
        <section className="grid gap-3" aria-labelledby="ready-made">
          <div>
            <h2 id="ready-made" className="text-lg font-semibold">Ready-made</h2>
            <p className="text-sm text-muted-foreground">Start from one of these and change what you like. Nothing runs until you turn it on.</p>
          </div>
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {WORKFLOW_TEMPLATES.map((t) => (
              <li key={t.key} className="flex flex-col gap-3 rounded-lg border bg-card p-4">
                <div className="grow">
                  <h3 className="font-medium">{t.name}</h3>
                  <p className="text-sm text-muted-foreground">{t.about}</p>
                </div>
                <Button size="sm" variant="outline" className="w-fit" asChild><Link href={`/workflows/new?template=${t.key}`} aria-label={`Use ${t.name}`}>Use this</Link></Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

