'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AtSign, Mail, MessagesSquare, PenLine } from 'lucide-react';
import type { Conversation, ConversationPage, ConversationStatus, Member } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { NOTICES_CHANGED, useLive } from '@/lib/live';
import { errorMessage } from '@/lib/save';
import { useSession } from '@/lib/session';
import { ComposeDialog, useMailSettings, type Draft } from './compose';
import { nameOf } from './names';
import { Thread } from './thread';

const VIEWS: Record<ConversationStatus | 'all', string> = { open: 'Open', pending: 'Pending', snoozed: 'Snoozed', closed: 'Closed', all: 'All' };
const WHO = { all: 'Everyone’s', me: 'Mine', nobody: 'Nobody’s yet', mentions: 'I am mentioned' } as const;

export default function InboxPage() {
  const { me } = useSession();
  return <Inbox key={me.workspace.id} />;
}

function Inbox() {
  const { me } = useSession();
  const router = useRouter();
  const openId = useSearchParams().get('c');
  const [status, setStatus] = useState<ConversationStatus | 'all'>('open');
  const [who, setWho] = useState<keyof typeof WHO>('all');
  const [items, setItems] = useState<Conversation[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  /** Bumped on every change, so the open conversation reloads too. */
  const [tick, setTick] = useState(0);
  const { settings: mail } = useMailSettings(tick); // asked again when the inbox next looks for mail
  const [draft, setDraft] = useState<Draft | null>(null);
  const gen = useRef(0);
  /** Goes up when another list is shown: a page being added outlives a refresh, but not that. */
  const view = useRef(0);
  const shown = useRef(30);
  /** Goes up when a page is added: a refresh that began before it is too short. */
  const pages = useRef(0);

  const load = useCallback(async (cursor?: string): Promise<void> => {
    const of = view.current;
    const p = pages.current;
    const g = cursor ? gen.current : ++gen.current;
    const old = () => (cursor ? of !== view.current : g !== gen.current);
    try {
      const get = (limit: number, from?: string) => api<ConversationPage>(`/v1/inbox?status=${status}&who=${who}&limit=${limit}${from ? `&cursor=${encodeURIComponent(from)}` : ''}`);
      const add = (had: Conversation[], more: Conversation[]) => [...had, ...more.filter((x) => !had.some((h) => h.id === x.id))];
      let page = await get(cursor ? 30 : Math.min(shown.current, 100), cursor);
      let fresh = page.items;
      // A refresh fetches as many as are on screen, so the list does not shrink under the reader.
      while (!cursor && !old() && page.nextCursor && fresh.length < shown.current) {
        page = await get(100, page.nextCursor);
        fresh = add(fresh, page.items);
      }
      if (old()) return;
      if (cursor) pages.current++;
      else if (p !== pages.current) return await load();
      setItems((had) => {
        const list = cursor ? add(had ?? [], fresh) : fresh;
        shown.current = Math.max(30, list.length);
        return list;
      });
      setNext(page.nextCursor);
      setError(null);
    } catch (err) {
      if (!old()) setError(errorMessage(err));
    }
  }, [status, who]);
  useEffect(() => {
    shown.current = 30;
    setItems(null);
    void load();
    return () => { gen.current++; view.current++; };
  }, [load]);
  useEffect(() => {
    let live = true;
    api<Member[]>('/v1/members').then((m) => { if (live) setMembers(m); }, () => {}); // names only; the inbox works without
    return () => { live = false; };
  }, []);
  const changed = useCallback(() => { void load(); setTick((t) => t + 1); window.dispatchEvent(new Event(NOTICES_CHANGED)); }, [load]);
  useLive('/v1/inbox/events', changed);
  // Nobody tells this page of a snooze that ran out, or of email, which another process brings in: look now and then.
  useEffect(() => {
    const timer = setInterval(() => { if (document.visibilityState === 'visible') changed(); }, 30_000);
    return () => clearInterval(timer);
  }, [changed]);
  const read = useCallback(() => {
    setItems((had) => had?.map((c) => (c.id === openId ? { ...c, unread: false, mentioned: false } : c)) ?? null);
    window.dispatchEvent(new Event(NOTICES_CHANGED));
    void load(); // a list asked for before this would show it unread again
  }, [openId, load]);

  return (
    <div className="grid grid-cols-1 gap-4">
      <header className={`flex flex-wrap items-start justify-between gap-3 ${openId ? 'max-lg:hidden' : ''}`}>
        <div>
          <h1 className="text-2xl font-semibold">Inbox</h1>
          <p className="text-sm text-muted-foreground">Everyone who writes to you, shared by the team.</p>
        </div>
        {me.role !== 'viewer' && (mail?.from.mine || mail?.from.team) && <Button onClick={() => setDraft({})}><PenLine /> New email</Button>}
      </header>
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
        <section aria-label="Conversations" className={`min-w-0 rounded-lg border bg-card ${openId ? 'max-lg:hidden' : ''}`}>
          <div className="grid grid-cols-2 gap-2 border-b p-3">
            <NativeSelect aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>{Object.entries(VIEWS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</NativeSelect>
            <NativeSelect aria-label="Whose" value={who} onChange={(e) => setWho(e.target.value as typeof who)}>{Object.entries(WHO).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</NativeSelect>
          </div>
          {error && <div role="alert" className="grid gap-2 p-4 text-sm text-destructive">{error}<Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Try again</Button></div>}
          {!items && !error && <p className="p-6 text-center text-sm text-muted-foreground">Loading…</p>}
          {items?.length === 0 && (
            <div className="grid justify-items-center gap-2 p-8 text-center text-sm text-muted-foreground">
              <MessagesSquare className="size-7 text-brand-strong" aria-hidden />
              <p>{status === 'open' && who === 'all' ? 'Nothing waiting for an answer.' : 'No conversations here.'}</p>
              {status === 'open' && who === 'all' && <><Link href="/settings/chat" className="underline">Put the chat on your website</Link><Link href="/settings/mail" className="underline">Bring in your email</Link><Link href="/settings/whatsapp" className="underline">Connect WhatsApp</Link></>}
            </div>
          )}
          <ul className="max-h-[70vh] divide-y overflow-y-auto">
            {items?.map((c) => (
              <li key={c.id}>
                <Link href={`/inbox?c=${c.id}`} aria-current={c.id === openId ? 'true' : undefined} className={`grid gap-0.5 px-4 py-3 hover:bg-muted/40 ${c.id === openId ? 'bg-muted/60' : ''}`}>
                  <span className="flex items-center justify-between gap-2">
                    <span className={`truncate ${c.unread ? 'font-semibold' : 'font-medium'}`}>{nameOf(c)}</span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {c.mentioned && <AtSign className="size-4 text-brand-strong" aria-label="You are mentioned" />}
                      {c.unread && <Badge variant="brand">New</Badge>}
                    </span>
                  </span>
                  {c.customerWorkspace && <span className="truncate text-xs text-muted-foreground">{c.customerWorkspace}</span>}
                  {c.subject !== null && <span className={`flex min-w-0 items-center gap-1.5 text-sm ${c.unread ? 'font-medium' : ''}`}><Mail className="size-3.5 shrink-0" aria-label="Email" /><span className="truncate">{c.subject || '(no subject)'}</span></span>}
                  <span className="truncate text-sm text-muted-foreground">{c.preview}</span>
                  <span className="text-xs text-muted-foreground">
                    {new Date(c.lastMessageAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                    {c.assigneeId && ` · ${c.assigneeId === me.user.id ? 'You' : members.find((m) => m.userId === c.assigneeId)?.name ?? ''}`}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
          {next && <div className="border-t p-3 text-center"><Button size="sm" variant="outline" onClick={() => void load(next)}>Show more</Button></div>}
        </section>
        {openId
          ? <Thread key={openId} id={openId} tick={tick} members={members} onChanged={changed} onRead={read} onBack={() => router.push('/inbox')} onForward={setDraft} />
          : <div className="hidden rounded-lg border border-dashed p-12 text-center text-sm text-muted-foreground lg:block">Pick a conversation to read it.</div>}
      </div>
      {draft && <ComposeDialog start={draft} onClose={() => setDraft(null)} onSent={(c) => { setDraft(null); changed(); router.push(`/inbox?c=${c.id}`); }} />}
    </div>
  );
}
