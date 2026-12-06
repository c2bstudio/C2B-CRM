'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useState } from 'react';
import { Check, ChevronsUpDown, LogOut, ShieldAlert } from 'lucide-react';
import type { Me } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Button } from '@c2b/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@c2b/ui/dropdown-menu';
import { cn } from '@c2b/ui/utils';
import { api } from '@/lib/api';
import { SessionProvider, useSession } from '@/lib/session';

const NAV = [
  { href: '/', label: 'Home' },
  { href: '/settings/profile', label: 'Profile' },
  { href: '/settings/members', label: 'Members' },
  { href: '/settings/security', label: 'Security' },
];

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return <SessionProvider>{(me) => <Shell me={me}>{children}</Shell>}</SessionProvider>;
}

function Shell({ me, children }: { me: Me; children: React.ReactNode }) {
  const path = usePathname();
  return (
    <div className="min-h-dvh">
      <header className="border-b bg-card">
        <div className="mx-auto flex min-h-14 max-w-5xl flex-wrap items-center gap-x-6 gap-y-1 px-4 py-2">
          <WorkspaceSwitcher />
          <nav className="order-last flex w-full gap-1 overflow-x-auto text-sm sm:order-none sm:w-auto">
            {NAV.map((n) => (
              <Link key={n.href} href={n.href}
                className={cn('rounded-md px-3 py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground', path === n.href && 'bg-accent text-foreground')}>
                {n.label}
              </Link>
            ))}
          </nav>
          <UserMenu />
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-8">
        {me.mfaSetupRequired && path !== '/settings/security' && (
          <Alert variant="brand" className="mb-6">
            <ShieldAlert />
            <AlertTitle>Turn on two-factor sign-in</AlertTitle>
            <AlertDescription>
              Owners and admins protect every client&apos;s data, so their accounts need a second step at sign-in.{' '}
              <Link href="/settings/security" className="font-medium text-foreground underline underline-offset-4">Set it up now</Link>
            </AlertDescription>
          </Alert>
        )}
        {children}
      </main>
    </div>
  );
}

function WorkspaceSwitcher() {
  const { me, refresh } = useSession();
  const [failed, setFailed] = useState(false);
  async function switchTo(workspaceId: string) {
    if (workspaceId === me.workspace.id) return;
    setFailed(false);
    try {
      await api('/v1/auth/switch-workspace', { method: 'POST', body: { workspaceId } });
    } catch {
      // The switch may have committed even if the answer was lost: ask the
      // server where the session is now rather than trusting the label.
      await refresh();
      setFailed(true);
      return;
    }
    window.location.assign('/');      // full reload: every page reloads its data for the new workspace
  }
  return (
    <>
    {failed && <p role="alert" className="text-sm text-destructive">Could not switch workspace. Try again.</p>}
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="-ml-2 gap-2 px-2 font-semibold">
          <span className="grid size-6 place-items-center rounded bg-brand text-xs text-brand-foreground">{me.workspace.name[0]?.toUpperCase()}</span>
          {me.workspace.name}
          <ChevronsUpDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
        {me.workspaces.map((w) => (
          <DropdownMenuItem key={w.id} onSelect={() => void switchTo(w.id)}>
            <span className="flex-1">{w.name}</span>
            <span className="text-xs capitalize text-muted-foreground">{w.role}</span>
            {w.id === me.workspace.id && <Check />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
    </>
  );
}

function UserMenu() {
  const { me } = useSession();
  const router = useRouter();
  async function signOut() {
    await api('/v1/auth/sign-out', { method: 'POST' });
    router.replace('/sign-in');
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="ml-auto rounded-full bg-secondary" aria-label="Account menu">
          {me.user.name[0]?.toUpperCase()}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>
          <span className="block font-medium text-foreground">{me.user.name}</span>
          {me.user.email}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void signOut()}><LogOut /> Sign out</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
