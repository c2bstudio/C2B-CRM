'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { WorkflowRun, WorkflowRunPage, WorkflowRunStep } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@c2b/ui/card';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { RUN, STEP, SUBJECT } from '../words';

const VARIANT = { waiting: 'brand', done: 'success', failed: 'outline', stopped: 'secondary' } as const;
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** Every time the workflow ran, newest first. */
export function Runs({ workflowId, canManage }: { workflowId: string; canManage: boolean }) {
  const [items, setItems] = useState<WorkflowRun[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  /** Bumped by every load; older answers are dropped. */
  const gen = useRef(0);

  const load = useCallback(async (cursor?: string) => {
    const g = ++gen.current;
    setBusy(true);
    setError(null);
    try {
      const page = await api<WorkflowRunPage>(`/v1/workflows/${workflowId}/runs?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (g !== gen.current) return;
      setItems((had) => (cursor ? [...(had ?? []), ...page.items] : page.items));
      setNext(page.nextCursor);
      if (!cursor) setOpen(null);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    } finally {
      if (g === gen.current) setBusy(false);
    }
  }, [workflowId]);
  useEffect(() => {
    void load();
    return () => { gen.current++; };
  }, [load]);

  async function stop(run: WorkflowRun) {
    if (!confirm(`Stop this for ${run.subjectName ?? 'the deleted record'}? The steps still to come are not taken.`)) return;
    setBusy(true);
    try {
      await api(`/v1/workflows/${workflowId}/runs/${run.id}/stop`, { method: 'POST' });
      await load();
    } catch (err) {
      const message = errorMessage(err);
      await load(); // it may have finished meanwhile
      setError(message);
    }
  }

  return (
    <Card>
      <CardHeader className="flex items-center justify-between gap-2">
        <CardTitle className="text-base">History</CardTitle>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void load()}><RefreshCw /> Refresh</Button>
      </CardHeader>
      <CardContent className="grid gap-3 text-sm">
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {!items && !error && <p className="text-muted-foreground">Loading…</p>}
        {items?.length === 0 && <p className="text-muted-foreground">It has not run yet.</p>}
        {items && items.length > 0 && (
          <ul className="divide-y">
            {items.map((r) => (
              <li key={r.id} className="grid gap-2 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    {r.subjectName === null
                      ? <span className="text-muted-foreground">Deleted {SUBJECT[r.subjectType].one}</span>
                      : <Link href={SUBJECT[r.subjectType].path(r.subjectId)} className="block truncate font-medium hover:underline">{r.subjectName}</Link>}
                    <span className="text-xs text-muted-foreground">
                      {when(r.createdAt)}{r.status === 'waiting' && new Date(r.dueAt) > new Date() && ` · goes on ${when(r.dueAt)}`}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant={VARIANT[r.status]} className={r.status === 'failed' ? 'border-destructive/40 text-destructive' : ''}>{RUN[r.status]}</Badge>
                    {canManage && r.status === 'waiting' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void stop(r)}>Stop</Button>}
                    <Button size="sm" variant="ghost" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>Steps</Button>
                  </div>
                </div>
                {r.error && <p className="text-destructive">{r.error}{r.status === 'waiting' && '. It is tried again soon.'}</p>}
                {open === r.id && <Steps path={`/v1/workflows/${workflowId}/runs/${r.id}`} />}
              </li>
            ))}
          </ul>
        )}
        {next && <Button variant="outline" className="justify-self-center" disabled={busy} onClick={() => void load(next)}>{busy ? 'Loading…' : 'Show more'}</Button>}
      </CardContent>
    </Card>
  );
}

function Steps({ path }: { path: string }) {
  const [steps, setSteps] = useState<WorkflowRunStep[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api<WorkflowRunStep[]>(path).then((s) => { if (live) setSteps(s); }, (err) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, [path]);
  if (error) return <p role="alert" className="text-destructive">{error}</p>;
  if (!steps) return <p className="text-muted-foreground">Loading…</p>;
  if (!steps.length) return <p className="text-muted-foreground">No step taken yet. The first is taken within a minute.</p>;
  return (
    <ol className="grid gap-1 border-l-2 pl-3">
      {steps.map((s) => (
        <li key={s.n}><span className="text-muted-foreground">{when(s.at)} · {STEP[s.kind as keyof typeof STEP] ?? s.kind}:</span> <span className={s.outcome === 'failed' ? 'text-destructive' : ''}>{s.detail}</span></li>
      ))}
    </ol>
  );
}
