'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Send } from 'lucide-react';
import type { VisitorMessage } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Textarea } from '@c2b/ui/textarea';

/** A conversation as the person asking sees it, scrolled to its end. */
export function ChatMessages({ first, them, messages }: { first: ReactNode; them: string; messages: VisitorMessage[] }) {
  const box = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [messages.at(-1)?.id]);
  return (
    <ol ref={box} aria-label="Messages" aria-live="polite" tabIndex={0} className="grid min-h-0 flex-1 content-start gap-3 overflow-y-auto p-4 text-sm">
      <li className="max-w-[85%] justify-self-start rounded-md border bg-muted px-3 py-2 break-words whitespace-pre-wrap">{first}</li>
      {messages.map((m) => (
        <li key={m.id} className={`grid max-w-[85%] gap-1 ${m.mine ? 'justify-self-end' : 'justify-self-start'}`}>
          <span className="text-xs text-muted-foreground">{m.mine ? 'You' : m.author ?? them} · {when(m.at)}</span>
          <p className={`rounded-md border px-3 py-2 break-words whitespace-pre-wrap ${m.mine ? 'bg-brand/10' : 'bg-muted'}`}>{m.body}</p>
        </li>
      ))}
    </ol>
  );
}

const when = (at: string) => {
  const d = new Date(at);
  return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString(undefined, { timeStyle: 'short' }) : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};

/** The message box and its button. Enter sends, Shift+Enter makes a new line. */
export function ChatBox({ value, onChange, busy }: { value: string; onChange: (v: string) => void; busy: boolean }) {
  return (
    <div className="flex items-end gap-2">
      <Textarea aria-label="Your message" rows={2} maxLength={5000} placeholder="Write a message…" value={value} readOnly={busy} onChange={(e) => onChange(e.target.value)} className="min-w-0 flex-1"
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
      <Button type="submit" size="icon" aria-label="Send" disabled={busy || !value.trim()}><Send /></Button>
    </div>
  );
}
