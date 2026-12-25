'use client';

import { useParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import type { PublicChat, VisitorReceipt } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { ChatBox, ChatMessages } from '@/app/chat-parts';
import { api, ApiFailure } from '@/lib/api';
import { useLive } from '@/lib/live';
import { errorMessage, useUnloadWarning } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';

/** /f/chat/:id, a visitor's chat with a workspace, in the frame chat.js opens on its website. */
export default function ChatPage() {
  const { id } = useParams<{ id: string }>();
  return <Chat key={id} id={id} />;
}

function Chat({ id }: { id: string }) {
  const [chat, setChat] = useState<PublicChat | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Of a message; a refresh that goes well does not take it away. */
  const [failed, setFailed] = useState<string | null>(null);
  const [off, setOff] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [homepage, setHomepage] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  /** For browsers that keep no cookie in a frame: lasts until the page is left. Never stored. */
  const token = useRef<string | null>(null);
  const tried = useRef({ text: '', id: '', key: '' });
  const gen = useRef(0);
  const [framed, setFramed] = useState(false);
  useEffect(() => { setFramed(window.parent !== window); }, []);
  const headers = useCallback((): Record<string, string> => (token.current ? { 'x-chat-token': token.current } : {}), []);
  const path = `/v1/public-chats/${encodeURIComponent(id)}`;

  const load = useCallback(async () => {
    const g = ++gen.current;
    try {
      const next = await api<PublicChat>(path, { headers: headers() });
      if (g !== gen.current) return;
      setChat(next);
      setError(null);
    } catch (err) {
      if (g !== gen.current) return;
      if (err instanceof ApiFailure && err.status === 404) { setOff(true); setChat(null); }
      else setError(errorMessage(err));
    }
  }, [path, headers]);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);
  useLive(chat?.started ? `${path}/events` : null, () => void load(), headers);
  useEffect(() => {
    const back = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [load]);
  useUnloadWarning(body.trim() !== '');

  async function send(e: FormEvent) {
    e.preventDefault();
    const text = body.trim();
    if (!text || busy || !chat) return;
    if (tried.current.text !== text) tried.current = { text, id: uuidv7(), key: uuidv7() };
    setBusy(true);
    setFailed(null);
    try {
      const receipt = await api<VisitorReceipt>(`${path}/messages`, {
        method: 'POST', headers: headers(),
        body: { id: tried.current.id, key: tried.current.key, body: text, ...(name.trim() && { name: name.trim() }), ...(email.trim() && { email: email.trim() }), ...(homepage && { homepage }) },
      });
      token.current = receipt.token;
      tried.current = { text: '', id: '', key: '' };
      setBody('');
      await load();
    } catch (err) {
      if (err instanceof ApiFailure && err.code === 'chat_off') { setOff(true); setChat(null); }
      else setFailed(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const close = framed && <Button variant="ghost" size="icon" aria-label="Close the chat" onClick={() => window.parent.postMessage({ c2bChat: 'close' }, '*')}><X /></Button>;
  if (!chat) {
    return (
      <main className="grid h-dvh content-start bg-card p-4 text-sm">
        <div className="justify-self-end">{close}</div>
        {off ? <p>This chat is not available.</p>
          : error ? <div role="alert" className="grid gap-2 text-destructive">{error}<Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Try again</Button></div>
            : <p className="text-muted-foreground">Loading…</p>}
      </main>
    );
  }
  const askEmail = !chat.started || (!chat.online && !chat.hasEmail);
  return (
    <main className="mx-auto flex h-dvh w-full max-w-xl flex-col bg-card">
      <header className="flex items-start justify-between gap-2 border-b p-4">
        <div className="min-w-0">
          <h1 className="truncate font-semibold">{chat.businessName}</h1>
          <p className="text-sm text-muted-foreground">{chat.online ? 'We are here.' : 'We are away. Leave a message and your email.'}</p>
        </div>
        {close}
      </header>
      <ChatMessages first={chat.greeting} them={chat.businessName} messages={chat.messages} />
      <form onSubmit={(e) => void send(e)} className="grid gap-3 border-t p-4">
        {(failed ?? error) && <p role="alert" className="text-sm text-destructive">{failed ?? error}</p>}
        {askEmail && (
          <div className="grid grid-cols-2 gap-3">
            {!chat.started && <Field label="Your name" htmlFor="v-name"><Input id="v-name" autoComplete="name" maxLength={100} value={name} disabled={busy} onChange={(e) => setName(e.target.value)} /></Field>}
            <Field label="Email" htmlFor="v-email"><Input id="v-email" type="email" autoComplete="email" maxLength={254} required={!chat.online} value={email} disabled={busy} onChange={(e) => setEmail(e.target.value)} /></Field>
          </div>
        )}
        <input name="homepage" tabIndex={-1} autoComplete="off" aria-hidden value={homepage} onChange={(e) => setHomepage(e.target.value)} className="absolute -left-[9999px] size-px" />
        <ChatBox value={body} onChange={setBody} busy={busy} />
      </form>
    </main>
  );
}
