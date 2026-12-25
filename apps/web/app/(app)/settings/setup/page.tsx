'use client';

import { useEffect, useState } from 'react';
import { STARTERS, WORKFLOW_TEMPLATES, type Industry, type SetupState, type StarterResult } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const said = (r: StarterResult) => {
  const parts = [r.pipelines && count(r.pipelines, 'pipeline'), r.fields && count(r.fields, 'field'), r.tags && count(r.tags, 'tag'), r.workflows && `${count(r.workflows, 'workflow')} (switched off)`].filter(Boolean);
  return parts.length ? `Added ${parts.join(', ')}.` : 'Nothing was added. You have all of this already, or as many as a workspace can hold.';
};

/** Settings › Starter sets: ready-made setups for an industry, and sample data to look around with. */
export default function SetupPage() {
  const { me } = useSession();
  return <Setup key={me.workspace.id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function Setup({ canManage }: { canManage: boolean }) {
  const [sample, setSample] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<{ at: string; text: string } | null>(null);
  const [error, setError] = useState<{ at: string; text: string } | null>(null);
  const [unread, setUnread] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    api<SetupState>('/v1/setup').then((s) => { if (live) { setSample(s.sample); setUnread(null); } }, (err) => { if (live) setUnread(errorMessage(err)); });
    return () => { live = false; };
  }, [attempt]);

  async function act(at: string, work: () => Promise<string>) {
    setBusy(at);
    setDone(null);
    setError(null);
    try {
      setDone({ at, text: await work() });
    } catch (err) {
      setError({ at, text: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  }
  const note = (at: string) => (
    <div className="text-sm">
      <p role="status" className="text-muted-foreground">{done?.at === at && done.text}</p>
      {error?.at === at && <p role="alert" className="text-destructive">{error.text}</p>}
    </div>
  );

  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Starter sets</h1>
        <p className="text-sm text-muted-foreground">Pipelines, fields, tags and workflows for your kind of work. What you have already is never changed.</p>
      </header>
      <ul className="grid gap-4 md:grid-cols-2">
        {(Object.keys(STARTERS) as Industry[]).map((key) => {
          const s = STARTERS[key];
          return (
            <li key={key}>
              <Card className="h-full">
                <CardHeader><CardTitle className="text-base">{s.name}</CardTitle><CardDescription>{s.about}</CardDescription></CardHeader>
                <CardContent className="flex grow flex-col gap-4">
                  <dl className="grid grow content-start gap-1 text-sm">
                    <div><dt className="inline text-muted-foreground">Pipeline: </dt><dd className="inline">{s.pipeline.stages.map(([name]) => name).join(', ')}</dd></div>
                    <div><dt className="inline text-muted-foreground">Fields: </dt><dd className="inline">{s.fields.map((f) => f.label).join(', ')}</dd></div>
                    <div><dt className="inline text-muted-foreground">Tags: </dt><dd className="inline">{s.tags.map(([name]) => name).join(', ')}</dd></div>
                    <div><dt className="inline text-muted-foreground">Workflows: </dt><dd className="inline">{WORKFLOW_TEMPLATES.filter((t) => (s.workflows as readonly string[]).includes(t.key)).map((t) => t.name).join(', ')}</dd></div>
                  </dl>
                  {note(key)}
                  {canManage && <Button variant="outline" className="w-fit" disabled={busy !== null} aria-label={`Add the ${s.name} set`}
                    onClick={() => void act(key, async () => said(await api<StarterResult>('/v1/setup/starter', { method: 'POST', body: { industry: key } })))}>{busy === key ? 'Adding…' : 'Add this set'}</Button>}
                </CardContent>
              </Card>
            </li>
          );
        })}
      </ul>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Sample data</CardTitle>
          <CardDescription>Made-up leads, contacts, deals, a project and tasks to look around with. Each is marked “sample”, and removing them leaves your own records alone.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          {note('sample')}
          {unread && <p role="alert" className="text-sm text-destructive">{unread}</p>}
          {unread && <Button size="sm" variant="outline" className="w-fit" onClick={() => setAttempt((a) => a + 1)}>Try again</Button>}
          {canManage && sample !== null && (
            <Button variant="outline" className="w-fit" disabled={busy !== null} onClick={() => {
              if (sample && !confirm('Remove the sample records? Changes you made to them go too.')) return;
              void act('sample', async () => {
                await api('/v1/setup/sample', { method: sample ? 'DELETE' : 'POST' });
                setSample(!sample);
                return sample ? 'The sample records are gone.' : 'The sample records are in. Look at Leads and Deals.';
              });
            }}>{busy === 'sample' ? 'Working…' : sample ? 'Remove the sample data' : 'Add sample data'}</Button>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
