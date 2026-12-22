'use client';

import Link from 'next/link';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Send, StickyNote, Target } from 'lucide-react';
import type { Conversation, ConversationStatus, Lead, Member, Message, MessagePage } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { nameOf } from './names';

const SNOOZES: [string, number][] = [['For an hour', 1], ['For 4 hours', 4], ['Until tomorrow', 24], ['For 3 days', 72], ['For a week', 168]];

/** One conversation: what was said, an answer or a note, and who looks after it. */
export function Thread({ id, tick, members, onChanged, onRead, onBack }: { id: string; tick: number; members: Member[]; onChanged: () => void; onRead: () => void; onBack: () => void }) {
  const { me } = useSession();
  const canWrite = me.role !== 'viewer';
  const [conversation, setConversation] = useState<Conversation | null>(null);
  /** Oldest first. */
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [older, setOlder] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; gone?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [lead, setLead] = useState<Lead | null>(null);
  const [kind, setKind] = useState<'reply' | 'note'>('reply');
  const [body, setBody] = useState('');
  const [mentions, setMentions] = useState<string[]>([]);
  /** The same words sent again keep their id, so a lost answer never sends them twice. */
  const tried = useRef({ key: '', id: '' });
  const gen = useRef(0);
  const box = useRef<HTMLOListElement>(null);
  const atEnd = useRef(true);
  useUnloadWarning(body.trim() !== '');

  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const [c, page] = await Promise.all([api<Conversation>(`/v1/inbox/${id}`), api<MessagePage>(`/v1/inbox/${id}/messages?limit=50`)]);
      if (g !== gen.current) return;
      const fresh = page.items.toReversed();
      setConversation(c);
      setMessages((had) => {
        // Older pages already on screen stay, unless so much came in that there would be a gap.
        const from = had?.findIndex((m) => m.id === fresh[0]?.id) ?? -1;
        if (from > 0) return [...had!.slice(0, from), ...fresh];
        setOlder(page.nextCursor);
        return fresh;
      });
      setError(null);
      const last = page.items[0];
      if (last && (c.unread || c.mentioned) && document.visibilityState === 'visible') {
        await api(`/v1/inbox/${id}/read`, { method: 'POST', body: { messageId: last.id } });
        if (g !== gen.current) return;
        setConversation((now) => now && { ...now, unread: false, mentioned: false });
        onRead();
      }
    } catch (err) {
      if (g === gen.current) setError({ text: errorMessage(err), gone: err instanceof ApiFailure && err.status === 404 });
    }
  }, [id, onRead]);
  useEffect(() => {
    void load();
    return () => { gen.current++; };
  }, [load, tick]);
  // Follow new messages only for someone who is at the end already.
  useLayoutEffect(() => { if (atEnd.current && box.current) box.current.scrollTop = box.current.scrollHeight; }, [messages]);

  async function showOlder() {
    if (!older) return;
    setBusy(true);
    atEnd.current = false;
    try {
      const page = await api<MessagePage>(`/v1/inbox/${id}/messages?limit=50&cursor=${encodeURIComponent(older)}`);
      setMessages((had) => [...page.items.toReversed(), ...(had ?? [])]);
      setOlder(page.nextCursor);
    } catch (err) {
      setError({ text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  }

  async function send(e: FormEvent) {
    e.preventDefault();
    const text = body.trim();
    if (!text || busy) return;
    const named = kind === 'note' ? mentions.filter((m) => text.includes(`@${members.find((x) => x.userId === m)?.name}`)) : [];
    const key = `${kind}:${text}:${named.join()}`;
    if (tried.current.key !== key) tried.current = { key, id: uuidv7() };
    setBusy(true);
    setError(null);
    try {
      const message = await api<Message>(`/v1/inbox/${id}/messages`, { method: 'POST', body: { id: tried.current.id, kind, body: text, mentions: named } });
      tried.current = { key: '', id: '' };
      atEnd.current = true;
      setMessages((had) => (had?.some((m) => m.id === message.id) ? had : [...(had ?? []), message]));
      setBody('');
      setMentions([]);
      onChanged();
    } catch (err) {
      setError({ text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  }

  async function change(patch: { status?: ConversationStatus; snoozedUntil?: string; assigneeId?: string | null }) {
    if (!conversation) return;
    setBusy(true);
    setError(null);
    try {
      setConversation(await api<Conversation>(`/v1/inbox/${id}`, { method: 'PATCH', body: { ...patch, expectedRevision: conversation.revision } }));
      onChanged();
    } catch (err) {
      const text = errorMessage(err);
      await load(); // show what changed meanwhile, with the reason above it
      setError({ text });
    } finally {
      setBusy(false);
    }
  }

  /** The lead has the conversation's id: asked for again, by anyone, it is the same lead. */
  async function makeLead() {
    if (!conversation || busy) return;
    setBusy(true);
    setError(null);
    try {
      setLead(await api<Lead>('/v1/leads', { method: 'POST', body: {
        id: conversation.id, name: nameOf(conversation), source: 'Website chat', ...(conversation.email && { email: conversation.email }), ...(conversation.assigneeId && { ownerId: conversation.assigneeId }),
      } }));
    } catch (err) {
      setError({ text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  }

  const back = <Button variant="ghost" size="sm" className="w-fit lg:hidden" onClick={onBack}><ArrowLeft /> Inbox</Button>;
  if (!conversation || !messages) {
    return (
      <section className="grid gap-3 rounded-lg border bg-card p-4 text-sm">
        {back}
        {error
          ? <div role="alert" className="grid gap-2 text-destructive">{error.gone ? 'This conversation was not found.' : error.text}{!error.gone && <Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Try again</Button>}</div>
          : <p className="text-muted-foreground">Loading…</p>}
      </section>
    );
  }
  const c = conversation;
  const authorOf = (m: Message) => (m.direction === 'in' ? nameOf(c) : m.authorId === me.user.id ? 'You' : members.find((x) => x.userId === m.authorId)?.name ?? 'Someone who left');
  const snoozed = c.snoozedUntil && new Date(c.snoozedUntil).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <section aria-label={`Conversation with ${nameOf(c)}`} className="grid min-w-0 rounded-lg border bg-card">
      <header className="grid gap-3 border-b p-4">
        {back}
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate font-semibold">{nameOf(c)}</h2>
            <p className="truncate text-sm text-muted-foreground">{[c.customerWorkspace, c.email ?? 'No email yet', c.rating && (c.rating === 'good' ? 'rated helpful' : 'rated not helpful')].filter(Boolean).join(' · ')}{snoozed && ` · comes back ${snoozed}`}</p>
          </div>
          {lead ? <Button asChild size="sm" variant="outline"><Link href={`/leads/${lead.id}`}><Target /> Open the lead</Link></Button>
            : canWrite && <Button size="sm" variant="outline" disabled={busy} onClick={() => void makeLead()}><Target /> Make a lead</Button>}
        </div>
        {canWrite && (
          <div className="grid gap-2 sm:grid-cols-2">
            <NativeSelect aria-label="Status" value={c.status} disabled={busy} onChange={(e) => {
              const v = e.target.value;
              if (v.startsWith('snooze:')) void change({ status: 'snoozed', snoozedUntil: new Date(Date.now() + Number(v.slice(7)) * 3_600_000).toISOString() });
              else void change({ status: v as ConversationStatus });
            }}>
              <option value="open">Open</option>
              <option value="pending">Pending: waiting for them</option>
              <option value="closed">Closed</option>
              {c.status === 'snoozed' && <option value="snoozed" disabled>Snoozed</option>}
              <optgroup label="Snooze">{SNOOZES.map(([label, hours]) => <option key={hours} value={`snooze:${hours}`}>{label}</option>)}</optgroup>
            </NativeSelect>
            <NativeSelect aria-label="Looked after by" value={c.assigneeId ?? ''} disabled={busy} onChange={(e) => void change({ assigneeId: e.target.value || null })}>
              <option value="">Nobody yet</option>
              {c.assigneeId && !members.some((m) => m.userId === c.assigneeId) && <option value={c.assigneeId}>Someone else</option>}
              {members.filter((m) => m.role !== 'viewer').map((m) => <option key={m.userId} value={m.userId}>{m.userId === me.user.id ? `${m.name} (you)` : m.name}</option>)}
            </NativeSelect>
          </div>
        )}
      </header>
      <ol ref={box} aria-label="Messages" aria-live="polite" tabIndex={0} className="grid max-h-[55vh] min-h-48 content-start gap-3 overflow-y-auto p-4"
        onScroll={(e) => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60; }}>
        {older && <li className="text-center"><Button size="sm" variant="outline" disabled={busy} onClick={() => void showOlder()}>Show older</Button></li>}
        {messages.map((m) => (
          <li key={m.id} className={`grid max-w-[85%] gap-1 ${m.direction === 'in' ? 'justify-self-start' : 'justify-self-end'}`}>
            <span className="flex items-center gap-1 text-xs text-muted-foreground">
              {m.direction === 'note' && <><StickyNote className="size-3" aria-hidden /> Note ·</>}
              {authorOf(m)} · {new Date(m.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
            </span>
            <p className={`rounded-md border px-3 py-2 text-sm break-words whitespace-pre-wrap ${m.direction === 'in' ? 'bg-muted' : m.direction === 'note' ? 'border-dashed' : 'bg-brand/10'}`}>{m.body}</p>
          </li>
        ))}
      </ol>
      {error && <p role="alert" className="px-4 pb-2 text-sm text-destructive">{error.text}</p>}
      {canWrite && (
        <form onSubmit={(e) => void send(e)} className="grid gap-2 border-t p-4">
          <div className="grid gap-2 sm:grid-cols-2">
            <NativeSelect aria-label="What to write" value={kind} disabled={busy} onChange={(e) => setKind(e.target.value as typeof kind)}>
              <option value="reply">Answer</option>
              <option value="note">Team note</option>
            </NativeSelect>
            {kind === 'note' && (
              <NativeSelect aria-label="Mention someone" value="" disabled={busy} onChange={(e) => {
                const m = members.find((x) => x.userId === e.target.value);
                if (!m) return;
                setBody((b) => `${b}${b && !/\s$/.test(b) ? ' ' : ''}@${m.name} `);
                setMentions((had) => [...new Set([...had, m.userId])]);
              }}>
                <option value="" disabled>Mention someone…</option>
                {members.filter((m) => m.userId !== me.user.id).map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
              </NativeSelect>
            )}
          </div>
          <Textarea aria-label={kind === 'reply' ? 'Your answer' : 'Your note'} rows={3} maxLength={5000} value={body} readOnly={busy} onChange={(e) => setBody(e.target.value)}
            placeholder={kind === 'reply' ? 'Write an answer…' : 'Only the team sees this…'}
            onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground max-sm:hidden">Ctrl + Enter sends</span>
            <Button type="submit" className="ml-auto" disabled={busy || !body.trim()}><Send /> {busy ? 'Saving…' : kind === 'reply' ? 'Send' : 'Add note'}</Button>
          </div>
        </form>
      )}
    </section>
  );
}
