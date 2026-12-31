'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Copy } from 'lucide-react';
import type { ChatWidget } from '@c2b/schemas';
import { saveChatWidgetInput } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api } from '@/lib/api';
import { errorMessage, SavedNote, useSave, useUnloadWarning } from '@/lib/save';
import { useSession } from '@/lib/session';
import { LoadingLines } from '../../loading-parts';

/** Settings › Website chat: everyone sees it; owners and admins change it. */
export default function ChatSettingsPage() {
  const { me } = useSession();
  return <ChatSettings key={me.workspace.id} canManage={me.role === 'owner' || me.role === 'admin'} />;
}

function ChatSettings({ canManage }: { canManage: boolean }) {
  const [widget, setWidget] = useState<ChatWidget | null>();
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const gen = useRef(0);
  const load = useCallback(async () => {
    const g = ++gen.current;
    setError(null);
    try {
      const { widget: now } = await api<{ widget: ChatWidget | null }>('/v1/inbox/chat-widget');
      if (g !== gen.current) return;
      setWidget(now);
      setVersion((v) => v + 1);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => { void load(); return () => { gen.current++; }; }, [load]);
  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">Website chat</h1>
        <p className="text-sm text-muted-foreground">A chat bubble for your website. What visitors write comes to the inbox.</p>
      </header>
      {error && <div role="alert" className="grid gap-2 text-sm text-destructive">{error}<Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Load the latest</Button></div>}
      {widget === undefined && !error && <LoadingLines />}
      {widget !== undefined && <WidgetForm key={version} widget={widget} canManage={canManage} onSaved={setWidget} />}
      {widget && <PutOnSite id={widget.id} />}
    </div>
  );
}

function WidgetForm({ widget, canManage, onSaved }: { widget: ChatWidget | null; canManage: boolean; onSaved: (w: ChatWidget) => void }) {
  const { error, busy, done, run } = useSave(saveChatWidgetInput);
  const [enabled, setEnabled] = useState(widget?.enabled ?? true);
  const was = widget ?? { enabled: true, greeting: 'Hi! How can we help?', assign: 'nobody' as const };
  const [greeting, setGreeting] = useState(was.greeting);
  const [assign, setAssign] = useState<ChatWidget['assign']>(was.assign);
  const changed = enabled !== was.enabled || greeting !== was.greeting || assign !== was.assign;
  const dirty = !widget || changed;
  useUnloadWarning(changed);
  const off = busy || !canManage;
  function save(e: FormEvent) {
    e.preventDefault();
    void run({ enabled, greeting, assign, expectedRevision: widget?.revision ?? null }, async (data) => {
      const saved = await api<ChatWidget>('/v1/inbox/chat-widget', { method: 'PUT', body: data });
      setGreeting(saved.greeting);
      onSaved(saved);
    });
  }
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">The chat</CardTitle></CardHeader>
      <CardContent>
        <form method="post" noValidate onSubmit={save} className="grid gap-4">
          <Field label="Greeting" htmlFor="chat-greeting"><Textarea id="chat-greeting" rows={2} maxLength={300} value={greeting} disabled={off} onChange={(e) => setGreeting(e.target.value)} /></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Chat" htmlFor="chat-on"><NativeSelect id="chat-on" value={enabled ? 'on' : 'off'} disabled={off} onChange={(e) => setEnabled(e.target.value === 'on')}><option value="on">On</option><option value="off">Off</option></NativeSelect></Field>
            <Field label="New conversations go to" htmlFor="chat-assign"><NativeSelect id="chat-assign" value={assign} disabled={off} onChange={(e) => setAssign(e.target.value as typeof assign)}><option value="nobody">Nobody, until someone takes them</option><option value="in_turn">Each person in turn</option></NativeSelect></Field>
          </div>
          <p className="text-sm text-muted-foreground">Visitors are told you are there while someone has the inbox open. Otherwise they are asked for their email.</p>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {canManage && <div className="flex items-center justify-end gap-3"><SavedNote show={done && !dirty} /><Button type="submit" disabled={busy || !dirty}>{busy ? 'Saving…' : widget ? 'Save' : 'Set up the chat'}</Button></div>}
        </form>
      </CardContent>
    </Card>
  );
}

function PutOnSite({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const origin = window.location.origin;
  const code = `<script src="${origin}/chat.js" data-chat="${id}" async></script>`;
  async function copy() {
    (document.getElementById('chat-code') as HTMLInputElement | null)?.select();
    // Without clipboard access the text stays selected, ready to copy by hand.
    await navigator.clipboard?.writeText(code).then(() => setCopied(true), () => {});
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Put it on your website</CardTitle>
        <CardDescription>Paste the code before the end of every page. A site with a strict content policy must allow {origin} for scripts and frames.</CardDescription>
      </CardHeader>
      <CardContent className="flex items-end gap-2">
        <Field label="Code for your website" htmlFor="chat-code" className="min-w-0 flex-1"><Input id="chat-code" readOnly value={code} onFocus={(e) => e.target.select()} className="font-mono text-xs" /></Field>
        <Button variant="outline" size="icon" aria-label="Copy the code" onClick={() => void copy()}>{copied ? <Check /> : <Copy />}</Button>
      </CardContent>
    </Card>
  );
}
