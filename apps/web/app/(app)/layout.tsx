'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import {
  IndianRupee, BarChart3, Bell, Building2, CalendarDays, Check, ChevronsUpDown, FileSignature, Signature, FolderKanban, LayoutDashboard, ListTodo, LogOut, Menu, Receipt,
  Repeat, ShieldAlert, ShieldCheck, SquareKanban, Target, UserRound, UsersRound, Wallet, X, type LucideProps, MessagesSquare, Workflow, Download, Gauge, Handshake,
  LifeBuoy, Network, Megaphone, ArrowLeft, Settings,
} from 'lucide-react';
import type { Me, Notification, NotificationList } from '@c2b/schemas';
import { Alert, AlertDescription, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@c2b/ui/dropdown-menu';
import { cn } from '@c2b/ui/utils';
import { useInstall } from '@/lib/install';
import { renewPush, turnOffPush } from '@/lib/push';
import { OfflineBar } from './offline-bar';
import { api, API_URL } from '@/lib/api';
import { EARLY_SCRIPT, earlyAsk } from '@/lib/early';
import { OWN_ORIGIN } from '@/lib/host-page';
import { NOTICES_CHANGED } from '@/lib/live';
import { initials } from '@/lib/initials';
import { moveSession, useLeaveQuestion } from '@/lib/save';
import { SessionProvider, useSession } from '@/lib/session';
import { noteSignedIn } from '@/lib/signed-in';
import { ApplyBrand } from './apply-brand';
import { ConfirmEmail, PlanNotice } from './notices';
import { EarlyScript } from '../early-script';
import { LoadingApp } from './loading-parts';
import { dueText, taskHref } from '@/lib/tasks';
import { LoadingLines } from './loading-parts';

interface NavItem { href: string; label: string; icon: ComponentType<LucideProps>; ready: boolean }
interface NavSection { label?: string; items: NavItem[] }

/**
 * The whole app's map. A section shows only its ready items, and a section
 * with none is left out: turn `ready` on as each module ships, so nobody
 * meets a page that does nothing yet.
 */
const SECTIONS: NavSection[] = [
  { items: [{ href: '/', label: 'Home', icon: LayoutDashboard, ready: true }, { href: '/tasks', label: 'Tasks', icon: ListTodo, ready: true }] },
  {
    label: 'Sales',
    items: [
      { href: '/inbox', label: 'Inbox', icon: MessagesSquare, ready: true },
      { href: '/leads', label: 'Leads', icon: Target, ready: true },
      { href: '/deals', label: 'Deals', icon: SquareKanban, ready: true },
      { href: '/contacts', label: 'Contacts', icon: UsersRound, ready: true },
      { href: '/companies', label: 'Companies', icon: Building2, ready: true },
      { href: '/proposals', label: 'Proposals', icon: FileSignature, ready: true },
      { href: '/contracts', label: 'Contracts', icon: Signature, ready: true },
    ],
  },
  {
    label: 'Work',
    items: [
      { href: '/projects', label: 'Projects', icon: FolderKanban, ready: true },
      { href: '/meetings', label: 'Meetings', icon: CalendarDays, ready: true },
    ],
  },
  {
    label: 'Money',
    items: [
      { href: '/invoices', label: 'Invoices', icon: Receipt, ready: true },
      { href: '/payments', label: 'Payments', icon: IndianRupee, ready: true },
      { href: '/expenses', label: 'Expenses', icon: Wallet, ready: true },
      { href: '/retainers', label: 'Retainers', icon: Repeat, ready: true },
    ],
  },
  { items: [{ href: '/campaigns', label: 'Campaigns', icon: Megaphone, ready: true }, { href: '/workflows', label: 'Workflows', icon: Workflow, ready: true }, { href: '/reports', label: 'Reports', icon: BarChart3, ready: true }] },
  { items: [{ href: '/settings', label: 'Settings', icon: Settings, ready: true }] },
];
const VISIBLE = SECTIONS
  .map((s) => ({ ...s, items: s.items.filter((i) => i.ready) }))
  .filter((s) => s.items.length > 0);

const isActive = (path: string, href: string) => (href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`));

const ASK = earlyAsk(API_URL, OWN_ORIGIN);

/** Keyed by workspace: a switch noticed without a reload must not leave the last one's data on screen. */
export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <EarlyScript src={EARLY_SCRIPT} ask={ASK} />
      <SessionProvider waiting={<LoadingApp />}>{(me) => <Shell key={me.workspace.id} me={me}>{children}</Shell>}</SessionProvider>
    </>
  );
}

function Shell({ me, children }: { me: Me; children: React.ReactNode }) {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const openButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const nav = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const wasOpen = useRef(false);
  const { chats, ...bell } = useNotifications(me.workspace.id);
  useLeaveQuestion();
  useEffect(() => { void renewPush(me.user.id).catch(() => {}); }, [me.user.id]); // the profile page tells when this goes wrong

  // The page changed some other way than a drawer link (Back, a link in the
  // page): close the drawer too. Adjusted during render, React's pattern for
  // state that follows a prop.
  const [shownPath, setShownPath] = useState(path);
  if (path !== shownPath) {
    setShownPath(path);
    setOpen(false);
  }

  /** Closes the phone drawer; focus goes back to the button that opened it unless a link took the user elsewhere. */
  const close = useCallback((back = true) => {
    refocus.current = back;
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) {
      // After the render that lifts `inert` from the header: an inert button cannot take focus.
      if (refocus.current) openButton.current?.focus();
      else if (wasOpen.current) {
        // A link or Back closed it. Focus may sit on a control in the now
        // hidden drawer, or on nothing (an account-menu link: the menu is
        // gone and its own restore lands on the hidden trigger). Checked
        // after that restore has run, then moved to the page.
        setTimeout(() => {
          const at = document.activeElement;
          const lost = !at || at === document.body || (nav.current?.contains(at) && getComputedStyle(nav.current).visibility === 'hidden');
          if (lost) mainRef.current?.focus();
        }, 0);
      }
      refocus.current = false;
      wasOpen.current = false;
      return;
    }
    wasOpen.current = true;
    closeButton.current?.focus();
    // Growing to desktop width while open would leave the page inert.
    const wide = window.matchMedia('(min-width: 768px)');
    const onWide = () => wide.matches && close(false);
    wide.addEventListener('change', onWide);
    return () => wide.removeEventListener('change', onWide);
  }, [open, close]);

  return (
    <div className="min-h-dvh md:grid md:grid-cols-[13.5rem_1fr]">
      <ApplyBrand me={me} />
      <OfflineBar />
      {/* Phone: a top bar, and the same sidebar as a drawer. While it is open
          the rest of the page is inert, so Tab stays inside the drawer. */}
      <header inert={open} className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b bg-card px-3 md:hidden">
        <Button ref={openButton} variant="ghost" size="icon" aria-label="Open menu" aria-expanded={open} aria-controls="main-nav" onClick={() => setOpen(true)}><Menu /></Button>
        <span className="truncate font-semibold">{me.workspace.name}</span>
        <NotificationBell {...bell} className="ml-auto" />
      </header>
      {open && <div className="fixed inset-0 z-40 bg-overlay md:hidden" aria-hidden onClick={() => close()} />}

      <aside
        ref={nav}
        id="main-nav"
        className={cn(
          'fixed inset-y-0 left-0 z-50 flex w-64 flex-col border-r bg-muted transition-transform md:sticky md:top-0 md:z-auto md:h-dvh md:w-auto md:translate-x-0',
          // Closed on a phone: off screen and invisible, so Tab cannot reach its links.
          open ? 'translate-x-0' : 'invisible -translate-x-full md:visible',
        )}
        aria-label="Main"
        // Any link, the current page's included, closes the drawer. Clicks in
        // the account menu arrive here too: React events cross its portal.
        onClick={(e) => { if (open && (e.target as Element).closest('a')) close(false); }}
        onKeyDown={(e) => {
          // Escape inside an open dropdown closes only that dropdown.
          if (open && e.key === 'Escape' && !(e.target as Element).closest('[role="menu"]')) close();
        }}
      >
        {me.brand?.logo && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={`/brand/logo?page=portal/${me.workspace.id}`} alt={me.brand.name} className="mx-4 mt-4 max-h-8 max-w-40 self-start object-contain" />
        )}
        <div className="flex items-center gap-1 p-3">
          <WorkspaceSwitcher />
          <NotificationBell {...bell} className="ml-auto hidden md:inline-flex" />
          <Button ref={closeButton} variant="ghost" size="icon" className="ml-auto md:hidden" aria-label="Close menu" onClick={() => close()}><X /></Button>
        </div>
        <nav className="flex-1 overflow-y-auto px-2 pb-2 [scrollbar-width:thin]">
          {VISIBLE.map((section, i) => (
            <div key={section.label ?? i} className="mt-3 first:mt-0">
              {section.label && <p className="px-2.5 text-[13px] text-muted-foreground">{section.label}</p>}
              <ul className="grid gap-px">
                {section.items.map(({ href, label, icon: Icon }) => {
                  const active = isActive(path, href);
                  return (
                    <li key={href}>
                      <Link href={href} aria-current={active ? 'page' : undefined}
                        className={cn(
                          'flex min-h-9 items-center gap-2.5 rounded-md px-2.5 text-sm hover:bg-accent md:min-h-7.5',
                          active && 'bg-brand font-semibold text-brand-foreground hover:bg-brand',
                        )}>
                        <Icon className="size-4" aria-hidden /> {label}
                        {href === '/inbox' && chats > 0 && <Badge variant="brand" className="ml-auto bg-card">{chats > 99 ? '99+' : chats}<span className="sr-only"> unread</span></Badge>}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>
        <div className="border-t p-3"><UserMenu /></div>
      </aside>

      <main ref={mainRef} tabIndex={-1} inert={open} className="min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
        <div className="page">
          {me.confirmEmail && <ConfirmEmail email={me.user.email} />}
          <PlanNotice key={me.workspace.id} path={path} />
          {me.mfaSetupRequired && path !== '/settings/security' && (
            <Alert variant="brand" className="mb-1">
              <ShieldAlert />
              <AlertTitle>{me.mfaPhone ? 'Switch to an authenticator app' : 'Turn on two-factor sign-in'}</AlertTitle>
              <AlertDescription>
                Owners and admins protect every client&apos;s data, so their accounts need {me.mfaPhone ? 'codes from an authenticator app, not WhatsApp' : 'a second step at sign-in'}.{' '}
                <Link href="/settings/security" className="font-medium text-foreground underline underline-offset-4">Set it up now</Link>
              </AlertDescription>
            </Alert>
          )}
          {/^\/settings\/[^/]+$/.test(path) && <Link href="/settings" className="mt-3 mb-1 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> All settings</Link>}
          {children}
        </div>
      </main>
    </div>
  );
}

/** My notices, asked for again every minute and on return to the tab. */
function useNotifications(workspaceId: string) {
  const [state, setState] = useState<{ ws: string; list: NotificationList } | null>(null);
  const gen = useRef(0);
  const list = state?.ws === workspaceId ? state.list : null;
  const load = useCallback(() => {
    const g = ++gen.current;
    api<NotificationList>('/v1/notifications?all=1').then((next) => { if (g === gen.current) setState({ ws: workspaceId, list: next }); }, () => {}); // tried again in a minute
  }, [workspaceId]);
  useEffect(() => {
    load();
    const refresh = () => { if (document.visibilityState === 'visible') load(); };
    const t = setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener(NOTICES_CHANGED, refresh);
    return () => { clearInterval(t); window.removeEventListener(NOTICES_CHANGED, refresh); document.removeEventListener('visibilitychange', refresh); };
  }, [load]);
  /** Opening the list reads what it shows; the marks stay until it is next loaded. */
  const markRead = () => {
    const ids = list?.items.filter((n) => !n.readAt).map((n) => n.id) ?? [];
    if (!ids.length) return;
    api('/v1/notifications/read', { method: 'POST', body: { ids, asOf: list!.asOf } }).then(load, () => {}); // still unread: opening it again retries
  };
  return { list, markRead, chats: list?.chats ?? 0 };
}

function notice(n: Notification): { title: string; text: string; href: string } {
  switch (n.kind) {
    // A kind that came with a later version than this open page.
    default: return { title: 'Something new', text: 'Reload the page to see what it is about.', href: '/' };
    case 'task_due': return { title: n.task.title, text: [dueText(n.task), n.task.link?.name].filter(Boolean).join(' · '), href: taskHref(n.task) };
    case 'lead_new': return { title: n.lead.name, text: 'New lead', href: `/leads/${n.lead.id}` };
    case 'booking_new': case 'booking_moved': case 'booking_cancelled': return {
      title: n.booking.name, href: '/meetings',
      text: `${{ booking_new: 'Booked a meeting', booking_moved: 'Moved the meeting', booking_cancelled: 'Meeting cancelled' }[n.kind]} · ${new Date(n.booking.startsAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`,
    };
    case 'client_unpaid': return { title: 'A client has not paid', text: 'The bill for their workspace is past its last day.', href: '/agency#billing' };
    case 'google_broken': return { title: 'Your Google account is disconnected', text: 'Your calendar and mail are no longer in step. Connect it again.', href: '/settings/google' };
    case 'whatsapp_alert': return { title: 'WhatsApp needs a look', text: 'Your number, its quality at Meta or a template changed.', href: '/settings/whatsapp' };
    case 'campaign_paused': return { title: 'A campaign is paused', text: 'It could not go on by itself. Open it to see why.', href: '/campaigns' };
    case 'support_reply': return { title: 'Your question was answered', text: 'Help and feedback', href: '/help' };
    case 'message_new': return { title: n.conversation.name ?? 'Website visitor', text: n.conversation.preview, href: `/inbox?c=${n.conversation.id}` };
  }
}

function NotificationBell({ list, markRead, className }: Omit<ReturnType<typeof useNotifications>, 'chats'> & { className?: string }) {
  const unread = list?.unread ?? 0;
  return (
    <DropdownMenu onOpenChange={(open) => { if (!open) markRead(); }}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className={cn('relative shrink-0', className)} aria-label={unread ? `Notifications, ${unread} new` : 'Notifications'}>
          <Bell />
          {unread > 0 && <span aria-hidden className="absolute top-0.5 right-0.5 grid h-4 min-w-4 place-items-center rounded-sm bg-destructive px-1 text-[10px] font-semibold text-white">{unread > 9 ? '9+' : unread}</span>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-96 w-72 overflow-y-auto">
        <DropdownMenuLabel>Notifications</DropdownMenuLabel>
        {!list && <LoadingLines />}
        {list?.items.length === 0 && <p className="px-2 pb-2 text-sm text-muted-foreground">None yet. You get one when a task of yours is due, a lead comes in, or a visitor writes or books a meeting.</p>}
        {list?.items.map((n) => (
          <DropdownMenuItem key={n.id} asChild>
            <Link href={notice(n).href} className="grid gap-0.5">
              <span className={cn('min-w-0 break-words', !n.readAt && 'font-semibold')}>{!n.readAt && <span className="sr-only">New: </span>}{notice(n).title}</span>
              <span className="line-clamp-2 text-xs text-muted-foreground">{notice(n).text}</span>
            </Link>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild><Link href="/tasks"><ListTodo /> All my tasks</Link></DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function WorkspaceBadge({ me }: { me: Me }) {
  return (
    <>
      <span className="grid size-8 shrink-0 place-items-center rounded-md bg-brand text-sm font-semibold text-brand-foreground">
        {me.workspace.name[0]?.toUpperCase()}
      </span>
      <span className="grid min-w-0 text-left leading-tight">
        <span className="truncate text-sm font-semibold">{me.workspace.name}</span>
        <span className="text-xs capitalize text-muted-foreground">{me.role}</span>
      </span>
    </>
  );
}

/** Someone in one workspace sees its name; the switcher appears only with a second one. */
function WorkspaceSwitcher() {
  const { me, refresh } = useSession();
  const [failed, setFailed] = useState(false);
  async function switchTo(workspaceId: string) {
    if (workspaceId === me.workspace.id) return;
    setFailed(false);
    try {
      await moveSession(workspaceId);
    } catch {
      // The switch may have committed even if the answer was lost: ask the
      // server where the session is now rather than trusting the label.
      await refresh();
      setFailed(true);
    }
  }
  if (me.workspaces.length < 2) return <div className="flex min-w-0 items-center gap-2 px-1"><WorkspaceBadge me={me} /></div>;
  return (
    <div className="min-w-0">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" className="h-auto w-full min-w-0 justify-start gap-2 px-1 py-1" aria-label={`Switch workspace, now ${me.workspace.name}`}>
            <WorkspaceBadge me={me} />
            <ChevronsUpDown className="ml-auto text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-60">
          <DropdownMenuLabel>Switch workspace</DropdownMenuLabel>
          {me.workspaces.map((w) => (
            <DropdownMenuItem key={w.id} onSelect={() => void switchTo(w.id)}>
              <span className="flex-1 truncate">{w.name}</span>
              <span className="text-xs capitalize text-muted-foreground">{w.role}</span>
              {w.id === me.workspace.id && <Check />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {failed && <p role="alert" className="mt-1 px-1 text-xs text-destructive">Could not switch workspace. Try again.</p>}
    </div>
  );
}

function UserMenu() {
  const { me } = useSession();
  const router = useRouter();
  const install = useInstall();
  async function signOut() {
    await turnOffPush(me.user.id).catch(() => {}); // this device is no longer mine
    await api('/v1/auth/sign-out', { method: 'POST' });
    noteSignedIn(false);
    router.replace('/sign-in');
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="h-auto w-full justify-start gap-2 px-1 py-1" aria-label="Account menu">
          <span className="grid size-8 shrink-0 place-items-center rounded-md bg-secondary text-xs font-semibold">{initials(me.user.name)}</span>
          <span className="grid min-w-0 text-left leading-tight">
            <span className="truncate text-sm font-medium">{me.user.name}</span>
            <span className="truncate text-xs text-muted-foreground">{me.user.email}</span>
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-56">
        <DropdownMenuItem asChild><Link href="/settings/profile"><UserRound /> Your profile</Link></DropdownMenuItem>
        <DropdownMenuItem asChild><Link href="/settings/security"><ShieldCheck /> Security</Link></DropdownMenuItem>
        <DropdownMenuItem asChild><Link href="/help"><LifeBuoy /> Help and feedback</Link></DropdownMenuItem>
        {me.agency && <DropdownMenuItem asChild><Link href="/agency"><Network /> Client workspaces</Link></DropdownMenuItem>}
        {me.agency && me.role === 'owner' && <DropdownMenuItem asChild><Link href="/partner"><Handshake /> Partner programme</Link></DropdownMenuItem>}
        {me.operator && (me.role === 'owner' || me.role === 'admin') && <DropdownMenuItem asChild><Link href="/product"><Gauge /> Product metrics</Link></DropdownMenuItem>}
        <DropdownMenuSeparator />
        {install && <DropdownMenuItem onSelect={install}><Download /> Install the app</DropdownMenuItem>}
        <DropdownMenuItem onSelect={() => void signOut()}><LogOut /> Sign out</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
