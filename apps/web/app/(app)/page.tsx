'use client';

import Link from 'next/link';
import { useEffect, useState, type ComponentType } from 'react';
import { ArrowRight, CheckCircle2, Circle, FilePen, ListTodo, Receipt, SquareKanban, Target, Timer, type LucideProps } from 'lucide-react';
import type { HomeNumbers, Invitation, Member, Profile, SetupState, TaskCounts } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { cn } from '@c2b/ui/utils';
import { api } from '@/lib/api';
import { initials } from '@/lib/initials';
import { formatMoney } from '@/lib/money';
import { useNow } from '@/lib/save';
import { useSession } from '@/lib/session';
import { TaskList, useTasks } from './task-list';

/** Each part: undefined while loading, null if it could not load. */
interface Data { profile?: Profile | null; members?: Member[] | null; invitations?: Invitation[] | null; tasks?: TaskCounts | null; numbers?: HomeNumbers | null; setup?: SetupState | null }

const greeting = (h: number) => (h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening');

/**
 * Invited anyone yet? Known as soon as either answer shows it. "No" needs
 * both answers: undefined while one is still loading, null once one failed.
 */
function teamInvited(members: Data['members'], invitations: Data['invitations']): boolean | null | undefined {
  if ((members && members.length > 1) || (invitations && invitations.length > 0)) return true;
  if (members === null || invitations === null) return null;
  return members && invitations ? false : undefined;
}

export default function Home() {
  const { me } = useSession();
  const ws = me.workspace.id;
  const manager = me.role === 'owner' || me.role === 'admin';
  // Data is kept with the workspace it came from. A switch can change the
  // workspace without reloading this page; another workspace's data is
  // then never shown, and late answers for it are dropped.
  const [state, setState] = useState<{ ws: string; data: Data }>({ ws, data: {} });
  const data = state.ws === ws ? state.data : {};
  const now = new Date(useNow());
  const [attempt, setAttempt] = useState(0);
  /** Asks again for everything; what failed shows as loading meanwhile. */
  const retry = () => { setState({ ws, data: {} }); setAttempt((a) => a + 1); };

  useEffect(() => {
    let live = true;
    // Each part shows as soon as it arrives: one slow or failing request holds up nothing else.
    const put = <K extends keyof Data>(key: K) => (value: Data[K]) => {
      if (live) setState((s) => ({ ws, data: { ...(s.ws === ws ? s.data : {}), [key]: value } }));
    };
    api<Profile>('/v1/profile').then(put('profile'), () => put('profile')(null));
    api<Member[]>('/v1/members').then(put('members'), () => put('members')(null));
    api<TaskCounts>('/v1/tasks/counts').then(put('tasks'), () => put('tasks')(null));
    api<HomeNumbers>('/v1/reports/home').then(put('numbers'), () => put('numbers')(null));
    if (manager) api<SetupState>('/v1/setup').then(put('setup'), () => put('setup')(null));
    if (manager) api<Invitation[]>('/v1/invitations').then(put('invitations'), () => put('invitations')(null));
    return () => { live = false; };
  }, [ws, manager, attempt]);

  const members = data.members;
  const n = data.numbers;
  const overdue = n?.invoices.reduce((t, i) => t + i.overdue, 0) ?? 0;
  const steps: Step[] = [
    {
      title: 'Complete your profile', text: 'Add your job title and phone so your team knows who to reach.',
      href: '/settings/profile', done: data.profile === undefined || data.profile === null ? data.profile : Boolean(data.profile.jobTitle && data.profile.phone),
    },
    {
      title: 'Turn on two-factor sign-in', text: 'A code from your phone keeps your clients’ data safe even if a password leaks.',
      href: '/settings/security', done: me.mfaEnabled,
    },
    ...(manager ? [{
      title: 'Invite your team', text: 'Bring in the people who work with your clients, each with the right role.',
      href: '/settings/members', done: teamInvited(members, data.invitations),
    }, {
      title: 'Fill in your business', text: 'Its legal name and address go on your proposals and invoices.', href: '/settings/business', done: data.setup && data.setup.business,
    }, {
      title: 'Add your first leads', text: 'Type one in, import a file, or start from a set made for your kind of work.', href: '/leads', done: data.setup && data.setup.leads,
    }, {
      title: 'Turn on a workflow', text: 'For example, a task to call every new lead the same day.', href: '/workflows', done: data.setup && data.setup.workflow,
    }] : []),
  ];

  return (
    <div className="grid gap-6">
      <header>
        <p className="text-sm text-muted-foreground">
          {now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })} · {me.workspace.name}
        </p>
        <h1 className="mt-1 text-3xl font-semibold tracking-tight">{greeting(now.getHours())}, {me.user.name.split(' ')[0]}</h1>
      </header>

      <section aria-label="At a glance" className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3">
        <Tile icon={ListTodo} label="Tasks due" value={data.tasks ? data.tasks.overdue + data.tasks.today : undefined} href="/tasks"
          note={data.tasks ? (data.tasks.overdue ? `${data.tasks.overdue} overdue` : 'Nothing overdue') : undefined} />
        <Tile icon={Target} label="New leads" value={n?.newLeads} href="/leads" note={n ? `Last 30 days, ${n.newLeadsBefore} in the 30 before` : undefined} />
        <Tile icon={Timer} label="First follow-up" value={n ? (n.responseMinutes === null ? 'None yet' : waitText(n.responseMinutes)) : undefined} note="Typical wait until someone calls, notes or changes a lead that came in, last 30 days" />
        <Tile icon={FilePen} label="Proposals sent" value={n?.proposalsSent} href="/proposals" note={n ? `${n.proposalsAccepted} accepted, last 30 days` : undefined} />
        <Tile icon={SquareKanban} label="Open deals" value={n?.pipeline.reduce((t, p) => t + p.deals, 0)} href="/deals" note={n ? moneyByCurrency(n.pipeline.map((p) => [p.currency, p.valuePaise])) : undefined} />
        <Tile icon={Receipt} label="Unpaid invoices" value={n?.invoices.reduce((t, i) => t + i.due + i.overdue, 0)} href="/invoices"
          note={n ? (overdue ? `${overdue} overdue: ${moneyByCurrency(n.invoices.map((i) => [i.currency, i.overduePaise]))}` : 'Nothing overdue') : undefined} />
      </section>

      {n === null && <p role="alert" className="text-sm text-destructive">Could not load this workspace&apos;s numbers. <Button type="button" variant="link" className="h-auto p-0 underline" onClick={retry}>Try again</Button></p>}
      {!!n?.pipeline.length && <PipelineCard rows={n.pipeline} />}
      <DueNow key={`${ws}/${attempt}`} canWrite={me.role !== 'viewer'} />

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <GettingStarted steps={steps} onRetry={retry} />
        <TeamCard members={members} />
      </div>
    </div>
  );
}

/** "₹1,000.00 + $50.00": amounts in different currencies are never added up. */
function moneyByCurrency(amounts: [string, number][]): string {
  const totals = new Map<string, number>();
  for (const [c, paise] of amounts) totals.set(c, (totals.get(c) ?? 0) + paise);
  return [...totals].filter(([, paise]) => paise > 0).map(([c, paise]) => formatMoney(paise, c)).join(' + ');
}
const waitText = (minutes: number) => (minutes < 60 ? `${minutes} min` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 1440)} days`);

/** What open deals are worth, stage by stage. */
function PipelineCard({ rows }: { rows: HomeNumbers['pipeline'] }) {
  const several = new Set(rows.map((r) => r.pipelineId)).size > 1;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Pipeline by stage</CardTitle>
        <CardDescription>What your open deals are worth. <Link href="/reports" className="font-medium text-foreground underline underline-offset-4">All reports</Link></CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y">
          {rows.map((r) => (
            <li key={`${r.stageId}/${r.currency}`} className="flex items-baseline justify-between gap-4 py-2 text-sm">
              <span className="min-w-0 truncate">{several && <span className="text-muted-foreground">{r.pipeline}: </span>}{r.stage} <span className="text-muted-foreground">({r.deals})</span></span>
              <span className="shrink-0 font-medium tabular-nums">{formatMoney(r.valuePaise, r.currency)}</span>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

/** My overdue tasks and today's. */
function DueNow({ canWrite }: { canWrite: boolean }) {
  const tasks = useTasks('due=now&assignee=me&limit=5');
  return (
    <Card>
      <CardHeader>
        <CardTitle>Due now</CardTitle>
        <CardDescription>Your overdue tasks and today&apos;s. <Link href="/tasks" className="font-medium text-foreground underline underline-offset-4">All tasks</Link></CardDescription>
      </CardHeader>
      <CardContent><TaskList tasks={tasks} canWrite={canWrite} empty="Nothing due today." /></CardContent>
    </Card>
  );
}

function Tile({ icon: Icon, label, value, note, href }: {
  icon: ComponentType<LucideProps>; label: string; value: React.ReactNode; note?: string; href?: string;
}) {
  const body = (
    <Card className={cn('h-full gap-2 py-4', href && 'transition-colors hover:border-brand/40')}>
      <CardContent className="grid gap-2 px-4">
        <span className="flex items-center gap-2 text-sm text-muted-foreground">
          <span className="grid size-7 place-items-center rounded-md bg-brand/10 text-brand-strong"><Icon className="size-4" aria-hidden /></span>
          {label}
        </span>
        <span className="text-2xl font-semibold">{value ?? '—'}</span>
        {note && value !== undefined && <span className="text-xs text-muted-foreground">{note}</span>}
      </CardContent>
    </Card>
  );
  return href ? <Link href={href} className="rounded-xl focus-visible:outline-2 focus-visible:outline-brand">{body}</Link> : body;
}

/** `done` is undefined while that step's data is still loading, null if it could not be checked. */
interface Step { title: string; text: string; href: string; done: boolean | null | undefined }

function GettingStarted({ steps, onRetry }: { steps: Step[]; onRetry: () => void }) {
  const done = steps.filter((s) => s.done === true).length;
  const failed = steps.some((s) => s.done === null);
  const known = steps.every((s) => s.done !== undefined && s.done !== null);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{known && done === steps.length ? 'You’re all set' : 'Get started'}</CardTitle>
        <CardDescription>
          {failed
            ? <>Some steps could not be checked. <Button type="button" variant="link" className="h-auto p-0 font-medium text-brand-strong underline" onClick={onRetry}>Try again</Button></>
            : known ? `${done} of ${steps.length} done` : 'Checking your setup…'}
        </CardDescription>
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Setup progress"
          aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={done}>
          <div className="h-full rounded-full bg-brand transition-[width]" style={{ width: `${(done / steps.length) * 100}%` }} />
        </div>
      </CardHeader>
      <CardContent>
        <ol className="grid gap-1">
          {steps.map((s) => (
            <li key={s.href}>
              <Link href={s.href} className="group flex items-start gap-3 rounded-lg p-2 hover:bg-accent">
                {s.done
                  ? <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-success" aria-label="Done" />
                  : <Circle className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-label={s.done === undefined ? 'Checking' : s.done === null ? 'Could not check' : 'To do'} />}
                <span className="grid flex-1 gap-0.5">
                  <span className={cn('text-sm font-medium', s.done && 'text-muted-foreground line-through')}>{s.title}</span>
                  {!s.done && <span className="text-sm text-muted-foreground">{s.text}</span>}
                </span>
                <ArrowRight className="mt-0.5 size-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" aria-hidden />
              </Link>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}

function TeamCard({ members }: { members: Member[] | null | undefined }) {
  const loading = members === undefined;
  const shown = members?.slice(0, 5) ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Your team</CardTitle>
        <CardDescription>
          {loading ? 'Loading…' : members ? `${members.length} ${members.length === 1 ? 'person' : 'people'} in this workspace` : 'Could not load the team'}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        <ul className="grid gap-3">
          {shown.map((m) => (
            <li key={m.userId} className="flex items-center gap-3">
              <span className="grid size-8 shrink-0 place-items-center rounded-full bg-secondary text-xs font-semibold" aria-hidden>{initials(m.name)}</span>
              <span className="grid min-w-0 flex-1 leading-tight">
                <span className="truncate text-sm font-medium">{m.name}</span>
                <span className="truncate text-xs text-muted-foreground">{m.email}</span>
              </span>
              <Badge variant="outline" className="capitalize">{m.role}</Badge>
            </li>
          ))}
        </ul>
        {members && (
          <Link href="/settings/members" className="flex items-center gap-1 text-sm font-medium text-brand-strong hover:underline">
            {members.length > shown.length ? `See all ${members.length}` : 'Manage team'} <ArrowRight className="size-4" aria-hidden />
          </Link>
        )}
      </CardContent>
    </Card>
  );
}
