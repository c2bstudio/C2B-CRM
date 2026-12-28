'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createSmsTemplateInput, saveSmsSenderInput, type CreateSmsTemplateInput, type SaveSmsSenderInput, type SmsSettings, type SmsTemplate } from '@c2b/schemas';
import { Alert, AlertTitle } from '@c2b/ui/alert';
import { Badge } from '@c2b/ui/badge';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { errorMessage, useDirtyGuard, useSave } from '@/lib/save';
import { useSession } from '@/lib/session';
import { uuidv7 } from '@/lib/uuid';
import { SmsList } from '../../record-sms';

const KIND = { service: 'About something they asked for', promotional: 'Advertising' };

/** Settings › SMS: the sender id, the registered texts and what was sent. */
export default function SmsSettingsPage() {
  const { me } = useSession();
  return <SmsSettingsView key={me.workspace.id} manage={me.role === 'owner' || me.role === 'admin'} />;
}

function SmsSettingsView({ manage }: { manage: boolean }) {
  const [settings, setSettings] = useState<SmsSettings | null>(null);
  const [templates, setTemplates] = useState<SmsTemplate[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<'sender' | 'text' | null>(null);
  const gen = useRef(0);
  const load = useCallback(async () => {
    const g = ++gen.current;
    setError(null);
    try {
      const [s, t] = await Promise.all([api<SmsSettings>('/v1/sms'), api<SmsTemplate[]>('/v1/sms/templates')]);
      if (g !== gen.current) return;
      setSettings(s);
      setTemplates(t);
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void load();
    return () => { gen.current++; };
  }, [load]);
  const [history, setHistory] = useState(0);
  async function remove(t: SmsTemplate) {
    if (!confirm(`Delete ${t.name}? SMS that still wait to go out with it are stopped. It stays registered on DLT.`)) return;
    setBusy(true);
    setError(null);
    try { await api(`/v1/sms/templates/${t.id}`, { method: 'DELETE' }); setHistory((n) => n + 1); await load(); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  const sender = settings?.sender;
  return (
    <div className="grid grid-cols-1 gap-6">
      <header>
        <h1 className="text-2xl font-semibold">SMS</h1>
        <p className="text-sm text-muted-foreground">To Indian mobile numbers, with texts that are registered on DLT.</p>
      </header>
      {error && <div role="alert" className="grid gap-2 text-sm text-destructive">{error}{!settings && <Button size="sm" variant="outline" className="w-fit" onClick={() => void load()}>Try again</Button>}</div>}
      {!settings && !error && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
      {settings && !settings.on && <Alert><AlertTitle>SMS is not set up on this server yet.</AlertTitle></Alert>}
      {settings && (settings.on || sender) && (
        <Card>
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2 text-base">{sender ? sender.header : 'Your sender id'}{sender && <Badge variant={sender.ready ? 'secondary' : 'outline'}>{sender.ready ? 'Ready' : 'Being added'}</Badge>}</CardTitle>
            <CardDescription>
              {!sender ? 'India wants every business registered with a telecom operator before it sends SMS. Register on a DLT portal such as Jio, Airtel or Vi, get a sender id approved there, and enter it here.'
                : sender.ready ? `Entity id ${sender.entityId}. Each SMS of up to 160 letters costs ${formatMoney(settings.pricePaise, 'INR')} from your wallet; longer ones, and Hindi or Tamil from 71 letters, count as more.`
                : `Entity id ${sender.entityId}. We are adding it at our SMS provider. That takes about a working day; then you can add your texts.`}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!manage ? <p className="text-sm text-muted-foreground">Only owners and admins can change this.</p> : settings.on && <Button variant={sender ? 'outline' : 'default'} disabled={busy} onClick={() => setOpen('sender')}>{sender ? 'Change the sender id' : 'Enter your sender id'}</Button>}
          </CardContent>
        </Card>
      )}
      {sender?.ready && (
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
            <div className="grid gap-1.5">
              <CardTitle className="text-base">Texts</CardTitle>
              <CardDescription>Only texts that are approved on DLT get through, word for word.</CardDescription>
            </div>
            {manage && settings?.on && <Button size="sm" disabled={busy} onClick={() => setOpen('text')}>Add a text</Button>}
          </CardHeader>
          <CardContent>
            {templates.length === 0 ? <p className="text-sm text-muted-foreground">No texts yet.</p> : (
              <ul className="divide-y rounded-lg border">
                {templates.map((t) => (
                  <li key={t.id} className="grid gap-2 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 text-sm font-medium break-words">{t.name} <span className="font-normal text-muted-foreground">{KIND[t.kind]}</span></span>
                      {manage && <Button size="sm" variant="ghost" disabled={busy} aria-label={`Delete ${t.name}`} onClick={() => void remove(t)}>Delete</Button>}
                    </div>
                    <p className="text-sm break-words whitespace-pre-wrap text-muted-foreground">{t.body}</p>
                    <p className="text-xs text-muted-foreground">DLT template id {t.dltId}</p>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}
      {sender && (
        <Card>
          <CardHeader><CardTitle className="text-base">Sent</CardTitle><CardDescription>What does not go out is paid back, within three days where MSG91 does not tell us, to the <Link href="/settings/billing" className="underline">wallet</Link>.</CardDescription></CardHeader>
          <CardContent><SmsList query="" version={history} /></CardContent>
        </Card>
      )}
      {open === 'sender' && <SenderDialog now={sender ?? null} texts={templates.length} onClose={() => setOpen(null)} onSaved={(s) => { setOpen(null); setSettings(s); void load(); }} />}
      {open === 'text' && <TextDialog onClose={() => setOpen(null)} onMade={() => { setOpen(null); void load(); }} />}
    </div>
  );
}

function SenderDialog({ now, texts, onClose, onSaved }: { now: SmsSettings['sender']; texts: number; onClose: () => void; onSaved: (s: SmsSettings) => void }) {
  const guard = useDirtyGuard(onClose);
  const { error, busy, run } = useSave(saveSmsSenderInput);
  const [v, setV] = useState({ header: now?.header ?? '', entityId: now?.entityId ?? '' });
  const set = (patch: Partial<typeof v>) => { guard.touch(); setV((x) => ({ ...x, ...patch })); };
  function submit(e: FormEvent) {
    e.preventDefault();
    void run({ ...v, seen: now && { header: now.header, entityId: now.entityId } }, async (data: SaveSmsSenderInput) => {
      const s = await api<SmsSettings>('/v1/sms/sender', { method: 'PUT', body: data });
      guard.clean();
      onSaved(s);
    });
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) guard.close(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Sender id</DialogTitle>
          <DialogDescription>{now && texts ? 'A new sender id starts without texts, and waits until we have added it.' : 'Both are in your account on the DLT portal.'}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <fieldset disabled={busy} className="grid min-w-0 gap-4">
            <Field label="Sender id (header)" htmlFor="s-header"><Input id="s-header" autoComplete="off" maxLength={6} placeholder="CODBLD" value={v.header} onChange={(e) => set({ header: e.target.value.toUpperCase() })} /></Field>
            <Field label="Entity id" htmlFor="s-entity"><Input id="s-entity" autoComplete="off" inputMode="numeric" maxLength={25} placeholder="1201…" value={v.entityId} onChange={(e) => set({ entityId: e.target.value })} /></Field>
          </fieldset>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={guard.close}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TextDialog({ onClose, onMade }: { onClose: () => void; onMade: () => void }) {
  const guard = useDirtyGuard(onClose);
  const { error, busy, run } = useSave(createSmsTemplateInput);
  const [id] = useState(uuidv7); // the same on every try, so it is added once
  const [v, setV] = useState({ name: '', kind: 'service', dltId: '', body: '' });
  const set = (patch: Partial<typeof v>) => { guard.touch(); setV((x) => ({ ...x, ...patch })); };
  function submit(e: FormEvent) {
    e.preventDefault();
    void run({ id, ...v }, async (data: CreateSmsTemplateInput) => {
      await api('/v1/sms/templates', { method: 'POST', body: data });
      guard.clean();
      onMade();
    });
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) guard.close(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Add a text</DialogTitle>
          <DialogDescription>One that is already approved on the DLT portal.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <fieldset disabled={busy} className="grid min-w-0 gap-4">
            <Field label="Name" htmlFor="s-name"><Input id="s-name" autoComplete="off" maxLength={100} placeholder="Order ready" value={v.name} onChange={(e) => set({ name: e.target.value })} /></Field>
            <Field label="What it is for" htmlFor="s-kind"><NativeSelect id="s-kind" value={v.kind} onChange={(e) => set({ kind: e.target.value })}><option value="service">Something they asked for or bought (service)</option><option value="promotional">Advertising (promotional)</option></NativeSelect></Field>
            {v.kind === 'promotional' && <p className="-mt-2 text-xs text-muted-foreground">Goes out from 10 in the morning to 9 in the evening, only to people who agreed.</p>}
            <Field label="DLT template id" htmlFor="s-dlt"><Input id="s-dlt" autoComplete="off" inputMode="numeric" maxLength={25} placeholder="1207…" value={v.dltId} onChange={(e) => set({ dltId: e.target.value })} /></Field>
            <Field label="Text" htmlFor="s-body"><Textarea id="s-body" rows={5} maxLength={1000} aria-describedby="s-body-help" value={v.body} onChange={(e) => set({ body: e.target.value })} /></Field>
            <p id="s-body-help" className="-mt-2 text-xs text-muted-foreground">Copy it from the portal exactly, with its blanks written as {'{#var#}'}. One wrong letter and operators block the SMS.</p>
          </fieldset>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={guard.close}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Adding…' : 'Add'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
