'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { Paperclip } from 'lucide-react';
import { composeEmailInput, type ComposeEmailInput, type Conversation, type MailSettings, type MessageFile } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api } from '@/lib/api';
import { errorMessage, useDirtyGuard, useSave } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';
import { LoadingLines } from '../loading-parts';

/** `about`: the contact or lead whose page it was begun on. */
export interface Draft { to?: string; subject?: string; body?: string; files?: MessageFile[]; about?: { contactId: string } | { leadId: string } }

/** What the workspace and this person can send from; settings are null until known. */
export function useMailSettings(again = 0): { settings: MailSettings | null; error: string | null; retry: () => void } {
  const [settings, setSettings] = useState<MailSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const known = settings !== null;
  useEffect(() => {
    if (known) return;
    let live = true;
    api<MailSettings>('/v1/mail').then((s) => { if (live) { setSettings(s); setError(null); } }, (err: unknown) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, [known, again, round]);
  return { settings, error, retry: () => setRound((n) => n + 1) };
}

/** A new email, or one passed on. */
export function ComposeDialog({ start = {}, onClose, onSent }: { start?: Draft; onClose: () => void; onSent: (c: Conversation) => void }) {
  const guard = useDirtyGuard(onClose);
  const { error, busy, run } = useSave(composeEmailInput);
  const [ids] = useState(() => ({ id: uuidv7(), messageId: uuidv7() })); // the same on every try, so it is sent once
  const { settings, error: failed, retry } = useMailSettings();
  const [picked, setFrom] = useState<'mine' | 'team' | null>(null);
  const from = picked ?? (settings?.from.mine ? 'mine' : 'team');
  const [v, setV] = useState({ to: start.to ?? '', subject: start.subject ?? '', body: start.body ?? '' });
  const [files, setFiles] = useState(start.files ?? []);
  const set = (patch: Partial<typeof v>) => { guard.touch(); setV((x) => ({ ...x, ...patch })); };
  const none = settings && !settings.from.mine && !settings.from.team;

  function submit(e: FormEvent) {
    e.preventDefault();
    void run({ ...ids, from, ...v, fileIds: files.map((f) => f.id), ...(v.to.trim().toLowerCase() === start.to?.toLowerCase() && start.about) }, async (data: ComposeEmailInput) => {
      const c = await api<Conversation>('/v1/mail', { method: 'POST', body: data });
      guard.clean();
      onSent(c);
    });
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) guard.close(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{start.files || start.body ? 'Forward' : 'New email'}</DialogTitle>
          <DialogDescription>The answer comes back to this inbox, where the whole team reads it.</DialogDescription>
        </DialogHeader>
        {!settings && failed && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{failed}<Button type="button" size="sm" variant="outline" onClick={retry}>Try again</Button></div>}
        {!settings && !failed && <LoadingLines />}
        {none && <p className="text-sm">There is no mailbox to send from yet. <Link href="/settings/mail" className="underline">Set up email</Link></p>}
        {settings && !none && (
          <form onSubmit={submit} noValidate className="grid gap-4">
            <fieldset disabled={busy} className="grid min-w-0 gap-4">
              <Field label="From" htmlFor="m-from">
                <NativeSelect id="m-from" value={from} onChange={(e) => { guard.touch(); setFrom(e.target.value as typeof from); }}>
                  {settings.from.mine && <option value="mine">{settings.from.mine} (your Gmail)</option>}
                  {settings.from.team && <option value="team">The workspace</option>}
                </NativeSelect>
              </Field>
              <Field label="To" htmlFor="m-to"><Input id="m-to" type="email" autoComplete="off" maxLength={254} value={v.to} onChange={(e) => set({ to: e.target.value })} /></Field>
              <Field label="Subject" htmlFor="m-subject"><Input id="m-subject" autoComplete="off" maxLength={200} value={v.subject} onChange={(e) => set({ subject: e.target.value })} /></Field>
              <Field label="Message" htmlFor="m-body"><Textarea id="m-body" rows={8} maxLength={20_000} value={v.body} onChange={(e) => set({ body: e.target.value })} /></Field>
              {files.length > 0 && (
                <ul aria-label="Files" className="grid gap-1 text-sm">
                  {files.map((f) => (
                    <li key={f.id} className="flex items-center justify-between gap-2"><span className="flex min-w-0 items-center gap-1.5"><Paperclip className="size-4 shrink-0" aria-hidden /><span className="truncate">{f.name}</span></span>
                      <Button type="button" size="sm" variant="ghost" aria-label={`Take out ${f.name}`} onClick={() => { guard.touch(); setFiles((had) => had.filter((x) => x.id !== f.id)); }}>Take out</Button></li>
                  ))}
                </ul>
              )}
            </fieldset>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={guard.close}>Cancel</Button>
              <Button type="submit" disabled={busy}>{busy ? 'Sending…' : 'Send'}</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
