'use client';

import Link from 'next/link';
import { useEffect, useState, type ComponentType } from 'react';
import { ArrowRight, CheckCircle2, Circle, MailPlus, ShieldCheck, UserRound, Users, type LucideProps } from 'lucide-react';
import type { Invitation, Member, Profile } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { cn } from '@c2b/ui/utils';
import { api } from '@/lib/api';
import { initials } from '@/lib/initials';
import { useSession } from '@/lib/session';

interface Data { profile: Profile | null; members: Member[] | null; invitations: Invitation[] | null }

const greeting = (h: number) => (h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening');

export default function Home() {
  const { me } = useSession();
  const manager = me.role === 'owner' || me.role === 'admin';
  const [data, setData] = useState<Data | null>(null);
  const [now] = useState(() => new Date());

  useEffect(() => {
    // Each part loads on its own: one failing leaves the others on screen.
    const soft = <T,>(p: Promise<T>) => p.catch(() => null);
    void Promise.all([
      soft(api<Profile>('/v1/profile')),
      soft(api<Member[]>('/v1/members')),
      manager ? soft(api<Invitation[]>('/v1/invitations')) : Promise.resolve(null),
    ]).then(([profile, members, invitations]) => setData({ profile, members, invitations }));
  }, [manager]);

  const members = data?.members;
  const secured = members?.filter((m) => m.mfaEnabled).length;
  const steps: Step[] = [
    {
      title: 'Complete your profile', text: 'Add your job title and phone so your team knows who to reach.',
      href: '/settings/profile', done: Boolean(data?.profile?.jobTitle && data.profile.phone),
    },
    {
      title: 'Turn on two-factor sign-in', text: 'A code from your phone keeps your clients’ data safe even if a password leaks.',
      href: '/settings/security', done: me.mfaEnabled,
    },
    ...(manager ? [{
      title: 'Invite your team', text: 'Bring in the people who work with your clients, each with the right role.',
      href: '/settings/members', done: Boolean((members && members.length > 1) || data?.invitations?.length),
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

      <section aria-label="At a glance" className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <Tile icon={Users} label="Team members" value={members?.length} href="/settings/members" />
        <Tile icon={ShieldCheck} label="Using two-factor" value={members ? `${secured} of ${members.length}` : undefined}
          note={members && secured !== undefined
            ? (secured === members.length ? 'Everyone is protected' : `${members.length - secured} without it yet`)
            : undefined} />
        {manager && <Tile icon={MailPlus} label="Pending invitations" value={data?.invitations?.length} href="/settings/members" />}
        <Tile icon={UserRound} label="Your role" value={<span className="capitalize">{me.role}</span>} />
      </section>

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <GettingStarted steps={steps} loading={!data} />
        <TeamCard members={members} loading={!data} />
      </div>
    </div>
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

interface Step { title: string; text: string; href: string; done: boolean }

function GettingStarted({ steps, loading }: { steps: Step[]; loading: boolean }) {
  const done = steps.filter((s) => s.done).length;
  const all = done === steps.length;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{all && !loading ? 'You’re all set' : 'Get started'}</CardTitle>
        <CardDescription>{loading ? 'Checking your setup…' : `${done} of ${steps.length} done`}</CardDescription>
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Setup progress"
          aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={loading ? 0 : done}>
          <div className="h-full rounded-full bg-brand transition-[width]" style={{ width: loading ? 0 : `${(done / steps.length) * 100}%` }} />
        </div>
      </CardHeader>
      <CardContent>
        <ol className="grid gap-1">
          {steps.map((s) => (
            <li key={s.href}>
              <Link href={s.href} className="group flex items-start gap-3 rounded-lg p-2 hover:bg-accent">
                {s.done && !loading
                  ? <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-success" aria-label="Done" />
                  : <Circle className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-label="To do" />}
                <span className="grid flex-1 gap-0.5">
                  <span className={cn('text-sm font-medium', s.done && !loading && 'text-muted-foreground line-through')}>{s.title}</span>
                  {!(s.done && !loading) && <span className="text-sm text-muted-foreground">{s.text}</span>}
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

function TeamCard({ members, loading }: { members: Member[] | null | undefined; loading: boolean }) {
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
