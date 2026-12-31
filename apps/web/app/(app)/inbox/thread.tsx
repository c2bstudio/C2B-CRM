'use client';

import Link from 'next/link';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Forward, ListCollapse, Loader2, Paperclip, RotateCcw, Send, Sparkles, StickyNote, Target, X } from 'lucide-react';
import type { Conversation, ConversationStatus, Delivery, Lead, Member, Message, MessageFile, MessagePage, SavedReply, StoredFile } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { useAssistant } from '@/lib/ai';
import { AssistantNote } from '../assistant-note';
import { api, ApiFailure, create } from '@/lib/api';
import { useFeatures } from '@/lib/features';
import { errorMessage, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { ACCEPT, BLOCKED, fileSize, openFile, uploadError, uploadFile } from '../files-panel';
import type { Draft } from './compose';
import { nameOf } from './names';
import { TemplateDialog } from './template-dialog';
import { LoadingLines } from '../loading-parts';

const SNOOZES: [string, number][] = [['For an hour', 1], ['For 4 hours', 4], ['Until tomorrow', 24], ['For 3 days', 72], ['For a week', 168]];

const DELIVERY: Record<Delivery, string> = { queued: 'Sending…', sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Not sent' };
const CANNOT: Record<Exclude<Conversation['reply'], 'yes'>, string> = {
  not_yours: 'This came to a colleague’s own mailbox, so only they can answer it. You can leave a note.', broken: 'Google no longer lets us in, so this cannot be answered. Connect it again in Settings.',
  gone: 'The mailbox this came to is no longer connected, so it cannot be answered here.', off: 'Sending email is not set up on this server yet.', late: 'More than 24 hours passed since they last wrote. WhatsApp only takes a template now; once they answer, you can write freely again.',
};
const CANNOT_WHATSAPP: Partial<typeof CANNOT> = { broken: 'Meta no longer lets us in, so this cannot be answered. Connect the number again in Settings.', gone: 'No WhatsApp number is connected any more, so it cannot be answered here.' };
const SOURCE: Record<Conversation['channel'], string> = { chat: 'Website chat', email: 'Email', whatsapp: 'WhatsApp' };

/** One conversation: what was said, an answer or a note, and who looks after it. */
export function Thread({ id, tick, members, onChanged, onRead, onBack, onForward }: { id: string; tick: number; members: Member[]; onChanged: () => void; onRead: () => void; onBack: () => void; onForward: (draft: Draft) => void }) {
  const { me } = useSession();
  const canWrite = me.role !== 'viewer';
  const [conversation, setConversation] = useState<Conversation | null>(null);
  /** Oldest first. */
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [older, setOlder] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; gone?: boolean } | null>(null);
  /** Of a change; a refresh that goes well does not take it away. */
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [lead, setLead] = useState<Lead | null>(null);
  const [kind, setKind] = useState<'reply' | 'note'>('reply');
  const [body, setBody] = useState('');
  const [mentions, setMentions] = useState<string[]>([]);
  const features = useFeatures();
  const assistant = useAssistant(canWrite);
  const drafting = assistant.asking === 'draft';
  const [summary, setSummary] = useState<string | null>(null);
  /** What was written before a draft took its place. */
  const [replaced, setReplaced] = useState<string | null>(null);
  const drafted = useRef<string | null>(null);
  const [saved, setSaved] = useState<SavedReply[]>([]);
  /** Files added to the answer being written. */
  const [attached, setAttached] = useState<StoredFile[]>([]);
  const [sending, setSending] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  /** The same words sent again keep their id, so a lost answer never sends them twice. */
  const tried = useRef({ key: '', id: '' });
  /** Files of replies we got no good answer for: any of those may have been saved, also when something else was sent since. */
  const maybeSent = useRef(new Set<string>());
  /** Who the answer is for: the address on screen when it was begun, until the person was told it changed. Files and an earlier text are part of it, too. */
  const writtenTo = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if ((!body.trim() && replaced === null && attached.length === 0) || writtenTo.current === undefined) writtenTo.current = conversation?.email;
  }, [body, replaced, attached, conversation]);
  const gen = useRef(0);
  const box = useRef<HTMLOListElement>(null);
  const atEnd = useRef(true);
  useUnloadWarning(body.trim() !== '' || sending !== null || attached.length > 0);
  useEffect(() => {
    let live = true;
    api<SavedReply[]>('/v1/saved-replies').then((r) => { if (live) setSaved(r); }, () => {}); // answering works without
    return () => { live = false; };
  }, []);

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
    setFailed(null);
    atEnd.current = false;
    try {
      const page = await api<MessagePage>(`/v1/inbox/${id}/messages?limit=50&cursor=${encodeURIComponent(older)}`);
      setMessages((had) => [...page.items.toReversed(), ...(had ?? [])]);
      setOlder(page.nextCursor);
    } catch (err) {
      setFailed(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  // The virus check takes a few seconds; look again until every file has been through it.
  const checking = attached.some((f) => f.status === 'checking' || f.status === 'uploading');
  useEffect(() => {
    if (!checking) return;
    let live = true;
    let asking = false; // one question at a time, so slow answers are not thrown away for ever
    const timer = setInterval(() => {
      if (asking || document.visibilityState !== 'visible') return;
      asking = true;
      api<StoredFile[]>(`/v1/files?entity=conversation&id=${id}`).then((all) => { if (live) setAttached((had) => had.map((f) => all.find((x) => x.id === f.id) ?? f)); }, () => {}).finally(() => { asking = false; });
    }, 3000);
    return () => { live = false; clearInterval(timer); };
  }, [checking, id]);

  async function attach(chosen: File[]) {
    setFailed(null);
    for (const file of chosen.slice(0, (conversation?.channel === 'whatsapp' ? 1 : 10) - attached.length)) {
      setSending(file.name);
      try {
        const fileId = await uploadFile('conversation', id, file);
        setAttached((had) => [...had, { id: fileId, name: file.name, size: file.size, status: 'checking', blockedFor: null, clientVisible: false, uploadedBy: me.user.id, createdAt: new Date().toISOString() }]);
      } catch (err) {
        setFailed(`${file.name}: ${uploadError(err)}`);
      }
    }
    setSending(null);
    if (chosen.length > 10 - attached.length) setFailed('An answer takes 10 files. The others were not added.');
  }
  async function act(work: () => Promise<unknown>) {
    setBusy(true);
    setFailed(null);
    try { await work(); } catch (err) { setFailed(errorMessage(err)); } finally { setBusy(false); }
  }
  /** Uploaded for this answer only, so it goes from the workspace's space as well. Not after a try that failed: the answer may have gone with it. */
  const takeOut = (f: StoredFile) => act(async () => {
    if (!maybeSent.current.has(f.id)) await api(`/v1/files/${f.id}`, { method: 'DELETE' }).catch((err: unknown) => { if (!(err instanceof ApiFailure && err.status === 404)) throw err; });
    setAttached((had) => had.filter((x) => x.id !== f.id));
  });
  const retry = (m: Message) => act(async () => {
    const now = await api<Message>(`/v1/inbox/${id}/messages/${m.id}/retry`, { method: 'POST' });
    gen.current++; // what was asked before this still says it failed
    setMessages((had) => had?.map((x) => (x.id === now.id ? now : x)) ?? null);
  });

  /** What is written so far tells the assistant what to say, and can be brought back. */
  async function draft(max: number) {
    const hint = body.trim();
    const to = writtenTo.current;
    const a = await assistant.ask({ kind: 'draft', about: 'conversation', aboutId: id, ...(hint && { hint }) });
    if (!a || !('text' in a)) return;
    const text = a.text.slice(0, max);
    // A second draft over an unchanged first one still leads back to the person's own words.
    setReplaced((had) => (body === drafted.current ? had : hint || null));
    drafted.current = text;
    // Meant for whoever it was asked for, also when someone else wrote while it was being drafted.
    writtenTo.current = to;
    setBody(text);
  }
  async function sumUp() {
    const a = await assistant.ask({ kind: 'summary', about: 'conversation', aboutId: id });
    if (a && 'text' in a) setSummary(a.text);
  }

  async function send(e: FormEvent) {
    e.preventDefault();
    const text = body.trim();
    // Ctrl + Enter comes here also while the button is off.
    if (!text || busy || sending || drafting || (kind === 'reply' && (conversation?.reply !== 'yes' || attached.some((f) => f.status !== 'ready')))) return;
    const named = kind === 'note' ? mentions.filter((m) => text.includes(`@${members.find((x) => x.userId === m)?.name}`)) : [];
    const fileIds = kind === 'reply' ? attached.map((f) => f.id) : [];
    const key = `${kind}:${text}:${named.join()}:${fileIds.join()}`;
    if (tried.current.key !== key) tried.current = { key, id: uuidv7() };
    for (const f of fileIds) maybeSent.current.add(f);
    setBusy(true);
    setFailed(null);
    try {
      const message = await api<Message>(`/v1/inbox/${id}/messages`, { method: 'POST', body: { id: tried.current.id, kind, body: text, mentions: named, fileIds, ...(kind === 'reply' && conversation?.channel === 'email' && writtenTo.current && { to: writtenTo.current }) } });
      if (kind === 'reply') {
        setAttached([]);
        maybeSent.current.clear();
      }
      tried.current = { key: '', id: '' };
      atEnd.current = true;
      setMessages((had) => (had?.some((m) => m.id === message.id) ? had : [...(had ?? []), message]));
      setBody('');
      setReplaced(null);
      drafted.current = null;
      setMentions([]);
      onChanged();
    } catch (err) {
      setFailed(errorMessage(err));
      if (err instanceof ApiFailure && err.code === 'stale') {
        writtenTo.current = undefined;
        await load(); // the new address, with the reason above it
      }
    } finally {
      setBusy(false);
    }
  }

  async function change(patch: { status?: ConversationStatus; snoozedUntil?: string; assigneeId?: string | null }) {
    if (!conversation) return;
    setBusy(true);
    setFailed(null);
    try {
      setConversation(await api<Conversation>(`/v1/inbox/${id}`, { method: 'PATCH', body: { ...patch, expectedRevision: conversation.revision } }));
      onChanged();
    } catch (err) {
      setFailed(errorMessage(err));
      await load(); // show what changed meanwhile, with the reason above it
    } finally {
      setBusy(false);
    }
  }

  /** The lead has the conversation's id: asked for again, by anyone, it is the same lead. */
  async function makeLead() {
    if (!conversation || busy) return;
    setBusy(true);
    setFailed(null);
    try {
      setLead(await create<Lead>('/v1/leads', {
        id: conversation.id, name: nameOf(conversation).slice(0, 200), source: SOURCE[conversation.channel], ...(conversation.email && { email: conversation.email }), ...(conversation.phone && { phone: conversation.phone }), ...(conversation.assigneeId && { ownerId: conversation.assigneeId }),
      }));
    } catch (err) {
      setFailed(errorMessage(err));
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
          : <LoadingLines />}
      </section>
    );
  }
  const c = conversation;
  const most = c.channel === 'whatsapp' ? 1 : 10;
  const longest = kind === 'reply' && c.channel === 'whatsapp' ? (attached.length ? 1024 : 4096) : 20_000;
  const authorOf = (m: Message) => (m.direction === 'in' ? m.sender ?? nameOf(c) : m.authorId === me.user.id ? 'You' : members.find((x) => x.userId === m.authorId)?.name ?? 'Someone who left');
  const snoozed = c.snoozedUntil && new Date(c.snoozedUntil).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <section aria-label={`Conversation with ${nameOf(c)}`} className="grid min-w-0 grid-cols-1 rounded-lg border bg-card">
      <header className="grid min-w-0 grid-cols-1 gap-3 border-b p-4">
        {back}
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="font-semibold break-words">{c.channel === 'email' ? c.subject || '(no subject)' : nameOf(c)}</h2>
            <p className="truncate text-sm text-muted-foreground">{[c.customerWorkspace, c.channel === 'email' && c.name, c.email ?? c.phone ?? 'No email yet', c.reply === 'yes' && c.answerUntil && `write freely until ${new Date(c.answerUntil).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`, c.rating && (c.rating === 'good' ? 'rated helpful' : 'rated not helpful')].filter(Boolean).join(' · ')}{snoozed && ` · comes back ${snoozed}`}</p>
            {c.mailbox && <p className="truncate text-xs text-muted-foreground">To {c.mailbox}</p>}
          </div>
          {c.contact ? <Button asChild size="sm" variant="outline"><Link href={`/contacts/${c.contact.id}`}>{c.contact.name}</Link></Button>
            : c.lead ? <Button asChild size="sm" variant="outline"><Link href={`/leads/${c.lead.id}`}><Target /> {c.lead.name}</Link></Button>
            : lead ? <Button asChild size="sm" variant="outline"><Link href={`/leads/${lead.id}`}><Target /> Open the lead</Link></Button>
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
      {assistant.on && (
        <div className="grid gap-2 border-b px-4 py-3">
          <Button type="button" size="sm" variant="outline" className="w-fit" disabled={!assistant.ready || assistant.asking !== null || messages.length === 0} onClick={() => void sumUp()}><ListCollapse /> {assistant.asking === 'summary' ? 'Reading…' : 'Sum up'}</Button>
          <AssistantNote ready={assistant.ready} />
          <div role="status">{summary && <p className="max-h-60 overflow-y-auto rounded-md border bg-muted px-3 py-2 text-sm break-words whitespace-pre-wrap">{summary}</p>}</div>
        </div>
      )}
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
            {m.files.length > 0 && (
              <ul className="flex flex-wrap gap-2">
                {m.files.map((f) => (
                  <li key={f.id}>
                    <Button type="button" size="sm" variant="outline" className="h-auto max-w-full py-1 whitespace-normal" disabled={busy || f.status !== 'ready'} onClick={() => void act(() => openFile(`/v1/files/${f.id}/link`))}>
                      <Paperclip /> <span className="min-w-0 text-left break-words">{f.name} <span className="text-xs text-muted-foreground">{f.status === 'ready' ? fileSize(f.size) : f.status === 'blocked' ? 'blocked: not safe to open' : 'being checked'}</span></span>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {c.channel !== 'chat' && m.direction !== 'note' && (c.channel === 'email' || m.delivery) && (
              <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {m.delivery && <span className={m.delivery === 'failed' ? 'text-destructive' : ''}>{DELIVERY[m.delivery]}{m.error && `: ${m.error}`}</span>}
                {canWrite && m.delivery === 'failed' && (m.template ? !c.optedOut && (c.reply === 'yes' || c.reply === 'late') : c.reply === 'yes') && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void retry(m)}><RotateCcw /> Try again</Button>}
                {canWrite && c.channel === 'email' && <Button type="button" size="sm" variant="ghost" onClick={() => onForward(forward(c, m, authorOf(m)))}><Forward /> Forward</Button>}
              </span>
            )}
          </li>
        ))}
      </ol>
      {assistant.error && <p role="alert" className="px-4 pb-2 text-sm text-destructive">{assistant.error}</p>}
      {(failed ?? error) && <p role="alert" className="px-4 pb-2 text-sm text-destructive">{failed ?? error?.text}</p>}
      {canWrite && c.optedOut && kind === 'reply' && <p className="border-t px-4 pt-3 text-sm">{c.reply === 'yes' ? 'They asked for no more messages, and wrote to you after that. Answer what they wrote, and nothing else.' : 'They asked for no more messages. You can answer once they write to you again.'}</p>}
      {canWrite && !(c.optedOut && c.reply === 'late') && c.reply !== 'yes' && kind === 'reply' && <p className="border-t px-4 pt-3 text-sm text-muted-foreground">{(c.channel === 'whatsapp' && CANNOT_WHATSAPP[c.reply]) || CANNOT[c.reply]}</p>}
      {canWrite && (
        <form onSubmit={(e) => void send(e)} className="grid min-w-0 grid-cols-1 gap-2 border-t p-4">
          <div className="grid gap-2 sm:grid-cols-2">
            <NativeSelect aria-label="What to write" value={kind} disabled={busy || drafting} onChange={(e) => setKind(e.target.value as typeof kind)}>
              <option value="reply">Answer</option>
              <option value="note">Team note</option>
            </NativeSelect>
            {kind === 'reply' && saved.length > 0 && (
              <NativeSelect aria-label="Use a saved answer" value="" disabled={busy || drafting || c.reply !== 'yes'} onChange={(e) => {
                const r = saved.find((x) => x.id === e.target.value);
                if (!r) return;
                const text = body.trim() ? `${body.trimEnd()}\n\n${r.body}` : r.body;
                if (text.length > 20_000) setFailed('With that saved answer the text gets too long.');
                else setBody(text);
              }}>
                <option value="" disabled>Use a saved answer…</option>
                {saved.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </NativeSelect>
            )}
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
          <Textarea aria-label={kind === 'reply' ? 'Your answer' : 'Your note'} rows={c.channel === 'email' ? 6 : 3} maxLength={longest} value={body} readOnly={busy || drafting} disabled={kind === 'reply' && c.reply !== 'yes'} onChange={(e) => setBody(e.target.value)}
            placeholder={kind === 'reply' ? 'Write an answer…' : 'Only the team sees this…'}
            onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
          {kind === 'reply' && attached.length > 0 && (
            <ul aria-label="Files to send" className="grid gap-1 text-sm">
              {attached.map((f) => (
                <li key={f.id} className="flex items-center gap-2">
                  {f.status === 'ready' ? <Paperclip className="size-4 shrink-0" aria-hidden /> : f.status !== 'blocked' && <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden />}
                  <span className="min-w-0 break-words">{f.name} <span className={`text-xs ${f.status === 'blocked' ? 'text-destructive' : 'text-muted-foreground'}`}>{f.status === 'ready' ? fileSize(f.size) : f.status === 'blocked' ? BLOCKED[f.blockedFor!] : 'Checking for viruses…'}</span></span>
                  <Button type="button" size="icon" variant="ghost" disabled={busy} aria-label={`Take out ${f.name}`} onClick={() => void takeOut(f)}><X /></Button>
                </li>
              ))}
            </ul>
          )}
          {sending && <p role="status" className="text-sm break-words text-muted-foreground">Sending {sending}…</p>}
          <div className="flex flex-wrap items-center gap-2">
            {kind === 'reply' && c.channel !== 'chat' && features?.files && (
              <>
                <input ref={picker} type="file" multiple={most > 1} accept={ACCEPT} className="sr-only" tabIndex={-1} aria-hidden onChange={(e) => { const chosen = [...(e.target.files ?? [])]; e.target.value = ''; void attach(chosen); }} />
                <Button type="button" variant="outline" disabled={busy || drafting || sending !== null || c.reply !== 'yes' || attached.length >= most} onClick={() => picker.current?.click()}><Paperclip /> {most > 1 ? 'Add files' : 'Add a file'}</Button>
              </>
            )}
            {kind === 'reply' && c.channel === 'whatsapp' && !c.optedOut && (c.reply === 'yes' || c.reply === 'late') && <Button type="button" variant="outline" disabled={busy} onClick={() => setPicking(true)}>Send a template</Button>}
            {kind === 'reply' && assistant.on && messages.length > 0 && (
              <Button type="button" variant="outline" title="What you have written so far tells it what to say" disabled={busy || sending !== null || !assistant.ready || assistant.asking !== null || c.reply !== 'yes' || body.trim().length > 300} onClick={() => void draft(longest)}><Sparkles /> {assistant.asking === 'draft' ? 'Drafting…' : 'Draft an answer'}</Button>
            )}
            {kind === 'reply' && replaced !== null && assistant.asking === null && <Button type="button" variant="ghost" disabled={busy || replaced.length > longest} onClick={() => { setReplaced(body); setBody(replaced); }}>Switch to the other text</Button>}
            {kind === 'reply' && replaced !== null && replaced.length > longest && <p className="basis-full text-sm text-muted-foreground">The other text is too long for this message, which takes {longest.toLocaleString('en-IN')} characters.</p>}
            <span className="text-xs text-muted-foreground max-sm:hidden">Ctrl + Enter sends</span>
            <Button type="submit" className="ml-auto" disabled={busy || sending !== null || drafting || !body.trim() || (kind === 'reply' && (c.reply !== 'yes' || attached.some((f) => f.status !== 'ready')))}><Send /> {busy ? 'Saving…' : kind === 'reply' ? 'Send' : 'Add note'}</Button>
          </div>
        </form>
      )}
      {picking && <TemplateDialog to={{ conversationId: c.id }} name={nameOf(c)} askConsent={false} onClose={() => setPicking(false)} onSent={() => { setPicking(false); atEnd.current = true; void load(); onChanged(); }} />}
    </section>
  );
}

/** The email as it was, under a line saying whose it is. */
function forward(c: Conversation, m: Message, from: string): Draft {
  const subject = c.subject ?? '';
  const files: MessageFile[] = m.files.filter((f) => f.status === 'ready');
  return {
    subject: (/^fwd?:/i.test(subject) ? subject : `Fwd: ${subject}`).slice(0, 200), files,
    body: `\n\n---------- Forwarded message ----------\nFrom: ${from}\nDate: ${new Date(m.createdAt).toLocaleString()}\nSubject: ${subject}\n\n${m.body}`.slice(0, 20_000),
  };
}
