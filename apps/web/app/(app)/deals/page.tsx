'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { List, Plus, SquareKanban } from 'lucide-react';
import type { Deal, Member, Pipeline } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { useCreateId } from '@/lib/uuid';
import { Board } from './board';
import { DealDialog, NewDealDialog } from './deal-dialog';
import { DealList } from './list';
import { LoadingBoard } from '../loading-parts';

export default function DealsPage() {
  const { me } = useSession();
  return <><Deals key={me.workspace.id} /><Suspense><LinkedDeal key={`linked/${me.workspace.id}`} /></Suspense></>;
}

/** The deal a link names (/deals?deal=…), opened over the board. */
function LinkedDeal() {
  const { me } = useSession();
  const id = useSearchParams().get('deal');
  const router = useRouter();
  const [found, setFound] = useState<{ deal: Deal; pipelines: Pipeline[]; members: Member[] } | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
  useEffect(() => {
    if (!id) return;
    let live = true;
    Promise.all([
      api<Deal>(`/v1/deals/${encodeURIComponent(id)}`), api<Pipeline[]>('/v1/pipelines'), api<Member[]>('/v1/members').catch(() => []),
    ]).then(([deal, pipelines, members]) => { if (live) { setFound({ deal, pipelines, members }); setFailed(null); } },
      (err) => { if (live) setFailed({ id, message: errorMessage(err) }); });
    return () => { live = false; };
  }, [id]);
  if (!id) return null;
  if (failed?.id === id) return <Alert variant="destructive" className="mt-6"><AlertTitle>{failed.message}</AlertTitle></Alert>;
  if (found?.deal.id !== id) return null;
  const close = () => router.replace('/deals');
  return (
    <DealDialog key={id} deal={found.deal} members={found.members} canWrite={me.role !== 'viewer'}
      stage={found.pipelines.flatMap((p) => p.stages).find((s) => s.id === found.deal.stageId)}
      onSaved={(deal) => setFound({ ...found, deal })} onDeleted={close} onClose={close} />
  );
}

function Deals() {
  const { me } = useSession();
  const canWrite = me.role !== 'viewer';
  const [pipelines, setPipelines] = useState<Pipeline[] | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [chosen, setChosen] = useState('');
  const [view, setView] = useState<'board' | 'list'>('board');
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  /** Bumped when a deal is added, so the view shown loads it. */
  const [reload, setReload] = useState(0);
  const ids = useCreateId();

  const load = useCallback(() => {
    setError(null);
    api<Pipeline[]>('/v1/pipelines').then(setPipelines, (err) => setError(errorMessage(err)));
  }, []);
  useEffect(() => {
    load();
    api<Member[]>('/v1/members').then(setMembers, () => {}); // owners' names are extra
  }, [load]);

  const pipeline = pipelines?.find((p) => p.id === chosen) ?? pipelines?.[0];
  const firstStage = pipeline?.stages.find((s) => s.kind === 'open' && !s.archivedAt);
  return (
    <div className="grid min-w-0 gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Deals</h1>
          <p className="text-sm text-muted-foreground">Work you are trying to win, stage by stage.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pipelines && pipelines.length > 1 && (
            <NativeSelect aria-label="Pipeline" className="w-auto" value={pipeline?.id} onChange={(e) => setChosen(e.target.value)}>
              {pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </NativeSelect>
          )}
          <div role="group" aria-label="View" className="flex gap-1">
            <Button variant={view === 'board' ? 'default' : 'outline'} aria-pressed={view === 'board'} onClick={() => setView('board')}><SquareKanban /> Board</Button>
            <Button variant={view === 'list' ? 'default' : 'outline'} aria-pressed={view === 'list'} onClick={() => setView('list')}><List /> List</Button>
          </div>
          {canWrite && firstStage && <Button onClick={() => { load(); setAdding(ids.next()); /* the stages may have changed */ }}><Plus /> New deal</Button>}
        </div>
      </header>
      {error && <Alert variant="destructive"><AlertTitle>{error}</AlertTitle><Button size="sm" variant="outline" className="mt-2 w-fit" onClick={load}>Try again</Button></Alert>}
      {!pipelines && !error && <LoadingBoard label="Loading deals…" />}
      {pipelines && !pipeline && <p className="p-8 text-center text-sm text-muted-foreground">No pipeline yet. Owners and admins add one in Settings › Pipelines.</p>}
      {pipeline && (view === 'board'
        ? <Board key={pipeline.id} pipeline={pipeline} members={members} canWrite={canWrite} reload={reload} />
        : <DealList key={pipeline.id} pipeline={pipeline} members={members} canWrite={canWrite} reload={reload} />)}
      {adding && pipeline && firstStage && (
        <NewDealDialog id={adding} pipeline={pipeline} stageId={firstStage.id} members={members} onSending={ids.sending}
          onTaken={(id) => { ids.made(id); setReload((n) => n + 1); }}
          onMade={(d) => { ids.made(d.id); setAdding(null); setReload((n) => n + 1); }} onClose={() => setAdding(null)} />
      )}
    </div>
  );
}
