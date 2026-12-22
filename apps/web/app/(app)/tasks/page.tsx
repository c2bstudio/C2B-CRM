'use client';

import { useState } from 'react';
import { Button } from '@c2b/ui/button';
import { Card, CardContent } from '@c2b/ui/card';
import { useSession } from '@/lib/session';
import { QuickAdd, TaskList, useTasks } from '../task-list';

export default function TasksPage() {
  const { me } = useSession();
  return <Tasks key={me.workspace.id} />;
}

function Tasks() {
  const { me } = useSession();
  const canWrite = me.role !== 'viewer';
  const [assignee, setAssignee] = useState<'me' | 'anyone'>('me');
  const [status, setStatus] = useState<'open' | 'done'>('open');
  const tasks = useTasks(`assignee=${assignee}&status=${status}`);
  const choice = <T extends string>(now: T, set: (v: T) => void, options: [T, string][]) => options.map(([value, label]) => (
    <Button key={value} size="sm" variant={now === value ? 'default' : 'outline'} aria-pressed={now === value} onClick={() => set(value)}>{label}</Button>
  ));
  return (
    <div className="grid min-w-0 gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Tasks</h1>
          <p className="text-sm text-muted-foreground">What needs doing, soonest first. You get a reminder when one of yours is due.</p>
        </div>
        <div className="flex flex-wrap gap-4">
          <div role="group" aria-label="Whose tasks" className="flex gap-1">{choice(assignee, setAssignee, [['me', 'Mine'], ['anyone', 'Everyone']])}</div>
          <div role="group" aria-label="Which tasks" className="flex gap-1">{choice(status, setStatus, [['open', 'Open'], ['done', 'Done']])}</div>
        </div>
      </header>
      <Card>
        <CardContent className="grid gap-5">
          {canWrite && <QuickAdd onAdded={() => void tasks.load()} />}
          <TaskList tasks={tasks} canWrite={canWrite} grouped empty={status === 'done' ? 'Nothing done yet.' : 'Nothing to do.'} />
        </CardContent>
      </Card>
    </div>
  );
}
