'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { ThumbsDown, ThumbsUp } from 'lucide-react';
import type { SupportChat } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { ChatBox, ChatMessages } from '@/app/chat-parts';
import { api } from '@/lib/api';
import { useLive } from '@/lib/live';
import { errorMessage, useUnloadWarning } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';

const hours = (n: number) => (n === 1 ? '1 hour' : n % 24 ? `${n} hours` : n === 24 ? '1 day' : `${n / 24} days`);

/** Questions and ideas for the people who make the product, answered here. */
export default function HelpPage() {
  const [chat, setChat] = useState<SupportChat | null | undefined>();
  const [error, setError] = useState<string | null>(null);
  /** Of a message or rating; a refresh that goes well does not take it away. */
  const [failed, setFailed] = useState<string | null>(null);
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  useUnloadWarning(body.trim() !== '');
  const tried = useRef({ text: '', id: '' });
  const gen = useRef(0);

  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const next = await api<{ chat: SupportChat | null }>('/v1/support');
      if (g === gen.current) { setChat(next.chat); setError(null); }
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);
  useLive(chat?.started ? '/v1/support/events' : null, () => void load());

  async function save(work: () => Promise<unknown>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try {
      await work();
      await load();
    } catch (err) {
      setFailed(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  function send(e: FormEvent) {
    e.preventDefault();
    const text = body.trim();
    if (!text) return;
    if (tried.current.text !== text) tried.current = { text, id: uuidv7() }; // the same id again for a retry
    void save(async () => {
      await api('/v1/support/messages', { method: 'POST', body: { id: tried.current.id, body: text } });
      tried.current = { text: '', id: '' };
      setBody('');
    });
  }
  const rate = (rating: 'good' | 'bad') => void save(() => api('/v1/support/rating', { method: 'POST', body: { rating } }));
  const problem = (failed ?? error) && <p role="alert" className="text-sm text-destructive">{failed ?? error}</p>;
  const leave = (e: MouseEvent) => { if (body.trim() && !confirm('Leave without sending your message?')) e.preventDefault(); };

  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Help and feedback</h1>
        <p className="text-sm text-muted-foreground">Ask a question, report a problem or tell us what is missing. See also <Link href="/guide" onClick={leave} className="underline underline-offset-4">the guide</Link>, <Link href="/changelog" onClick={leave} className="underline underline-offset-4">what is new</Link> and <Link href="/developers" onClick={leave} className="underline underline-offset-4">the API</Link>.</p>
      </header>
      {chat === undefined && (error
        ? <div className="flex flex-wrap items-center gap-3">{problem}<Button size="sm" variant="outline" onClick={() => { setError(null); void load(); }}>Try again</Button></div>
        : <p role="status" className="text-sm text-muted-foreground">Loading…</p>)}
      {chat === null && <p className="rounded-lg border bg-card p-4 text-sm">There is no help chat for this workspace.</p>}
      {chat && (
        <section aria-label={`Chat with ${chat.businessName}`} className="flex h-[min(38rem,75dvh)] max-w-2xl min-w-0 flex-col rounded-lg border bg-card">
          <div className="border-b p-4">
            <h2 className="truncate font-semibold">{chat.businessName}</h2>
            <p className="text-sm text-muted-foreground">{chat.online ? 'We are here now.' : 'We are away.'} We answer within {hours(chat.replyWithinHours)}, and you get a notification.</p>
          </div>
          <ChatMessages first="Hi! What can we help with?" them={chat.businessName} messages={chat.messages} />
          {chat.messages.some((m) => !m.mine) && (
            <div role="group" aria-label="Rate the help" className="flex flex-wrap items-center gap-2 border-t px-4 py-2 text-sm">
              <span className="text-muted-foreground">{chat.rating ? 'Thank you.' : 'Did this help?'}</span>
              <Button size="sm" variant={chat.rating === 'good' ? 'secondary' : 'ghost'} aria-pressed={chat.rating === 'good'} disabled={busy} onClick={() => rate('good')}><ThumbsUp /> Yes</Button>
              <Button size="sm" variant={chat.rating === 'bad' ? 'secondary' : 'ghost'} aria-pressed={chat.rating === 'bad'} disabled={busy} onClick={() => rate('bad')}><ThumbsDown /> No</Button>
            </div>
          )}
          <form onSubmit={send} className="grid gap-3 border-t p-4">
            {problem}
            {error && !failed && <div><Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void load()}>Try again</Button></div>}
            <ChatBox value={body} onChange={setBody} busy={busy} />
          </form>
        </section>
      )}
    </div>
  );
}
