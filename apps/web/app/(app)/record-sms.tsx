'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Smartphone } from 'lucide-react';
import { SMS_BLANK, sendSmsInput, type Consents, type SendSmsInput, type SmsMessage, type SmsPage, type SmsSettings, type SmsTemplate } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@c2b/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { errorMessage, useDirtyGuard, useSave } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';

const STATUS = { queued: 'Waiting', sent: 'Sent', delivered: 'Delivered', failed: 'Not delivered' };
const SAID = { team: 'your team noted it', person: 'they said so', provider: 'their operator told us' };
const when = (at: string) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const statusOf = (m: SmsMessage) => (m.sendsAt && new Date(m.sendsAt).getTime() > Date.now() + 60_000 ? `Goes out ${when(m.sendsAt)}` : STATUS[m.status]);

/** SMS, newest first. A new `version` loads them again. */
export function SmsList({ query, version }: { query: string; version: number }) {
  const [page, setPage] = useState<SmsPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const gen = useRef(0);
  const load = useCallback(async (cursor?: string) => {
    const g = ++gen.current;
    setError(null);
    setBusy(true);
    try {
      const next = await api<SmsPage>(`/v1/sms/messages?limit=10${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (g === gen.current) setPage((had) => (cursor && had ? { ...next, items: [...had.items, ...next.items] } : next));
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    } finally {
      if (g === gen.current) setBusy(false);
    }
  }, [query]);
  useEffect(() => {
    void load();
    return () => { gen.current++; };
  }, [load, version]);
  return (
    <div className="grid gap-3">
      {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error}<Button size="sm" variant="outline" onClick={() => void load()}>Try again</Button></div>}
      {!page ? !error && <p role="status" className="text-sm text-muted-foreground">Loading…</p> : page.items.length === 0 ? <p className="text-sm text-muted-foreground">No SMS yet.</p> : (
        <ul className="divide-y rounded-lg border">
          {page.items.map((m) => (
            <li key={m.id} className="grid gap-1 p-3 text-sm">
              <p className="break-words whitespace-pre-wrap">{m.body}</p>
              <p className="text-xs text-muted-foreground">{[statusOf(m), m.phone, when(m.createdAt), m.author, m.parts > 1 && `${m.parts} SMS`, m.status !== 'failed' && formatMoney(m.costPaise, 'INR')].filter(Boolean).join(' · ')}</p>
              {m.error && <p className="text-xs text-destructive">{m.error}</p>}
            </li>
          ))}
        </ul>
      )}
      {page?.nextCursor && <Button size="sm" variant="outline" className="w-fit" disabled={busy} onClick={() => void load(page.nextCursor!)}>Show more</Button>}
    </div>
  );
}

/** SMS with this person. Shows nothing until the workspace can send them. */
export function RecordSms({ entity, recordId, name, phone, canWrite }: { entity: 'contact' | 'lead'; recordId: string; name: string; phone: string | null; canWrite: boolean }) {
  const [consents, setConsents] = useState<Consents | null>(null);
  const [price, setPrice] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [writing, setWriting] = useState(false);
  const [version, setVersion] = useState(0);
  const noted = useRef(0);
  const mobile = /^\+91[6-9]\d{9}$/.test(phone ?? '');
  useEffect(() => {
    if (!mobile) { setConsents(null); return; }
    let live = true;
    const n = noted.current;
    api<SmsSettings>('/v1/sms').then((s) => { if (live) setPrice(s.pricePaise); return s.on && s.sender?.ready ? api<Consents>(`/v1/consents/${entity}/${recordId}`) : null; })
      .then((c) => { if (live && n === noted.current) setConsents(c); }, () => {}); // SMS is then not offered
    return () => { live = false; };
  }, [entity, recordId, mobile, phone, version]);
  async function note(state: 'in' | 'out') {
    noted.current++; // what is being read now is older than this
    setBusy(true);
    setError(null);
    const url = `/v1/consents/${entity}/${recordId}`;
    try { setConsents(await api<Consents>(url, { method: 'PUT', body: { channel: 'sms', state, seen: consents?.sms?.state, phone: consents?.phone } })); } catch (err) {
      setError(errorMessage(err));
      await api<Consents>(url).then(setConsents, () => {}); // they may have said something since
    } finally { setBusy(false); }
  }
  if (!consents) return null;
  const { sms } = consents;
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle className="text-base">SMS</CardTitle>
        {canWrite && sms?.state !== 'out' && <Button size="sm" variant="outline" onClick={() => setWriting(true)}><Smartphone /> Send an SMS</Button>}
      </CardHeader>
      <CardContent className="grid gap-3">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>Advertising by SMS: {sms ? `${sms.state === 'in' ? 'agreed' : 'wants no SMS at all'} (${SAID[sms.source]}, ${new Date(sms.at).toLocaleDateString(undefined, { dateStyle: 'medium' })})` : 'not asked yet'}</span>
          {canWrite && sms?.state !== 'in' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { if (!sms || confirm('They said they do not want SMS. Did they agree again?')) void note('in'); }}>They agreed</Button>}
          {canWrite && sms?.state !== 'out' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void note('out')}>They want no SMS</Button>}
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <SmsList query={`&${entity}Id=${recordId}`} version={version} />
      </CardContent>
      {writing && <SmsDialog to={entity === 'contact' ? { contactId: recordId } : { leadId: recordId }} name={name} phone={consents.phone ?? undefined} asked={sms !== null} pricePaise={price} onClose={() => setWriting(false)} onSent={() => { setWriting(false); setVersion((v) => v + 1); }} />}
    </Card>
  );
}

function SmsDialog({ to, name, phone, asked, pricePaise, onClose, onSent }: { to: SendSmsInput['to']; name: string; phone?: string; asked: boolean; pricePaise: number; onClose: () => void; onSent: () => void }) {
  const guard = useDirtyGuard(onClose);
  const { error, busy, run } = useSave(sendSmsInput);
  const [id] = useState(uuidv7); // the same on every try, so it is sent once
  const [templates, setTemplates] = useState<SmsTemplate[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [picked, setPicked] = useState('');
  const [values, setValues] = useState<string[]>([]);
  const [agreed, setAgreed] = useState(false);
  useEffect(() => {
    let live = true;
    api<SmsTemplate[]>('/v1/sms/templates').then((all) => { if (live) setTemplates(all); }, (err: unknown) => { if (live) setFailed(errorMessage(err)); });
    return () => { live = false; };
  }, []);
  const t = templates?.find((x) => x.id === picked);
  const params = Array.from({ length: t?.blanks ?? 0 }, (_, i) => values[i] ?? '');
  let at = 0;
  const preview = t?.body.replace(SMS_BLANK, () => params[at++] || '____');
  function submit(e: FormEvent) {
    e.preventDefault();
    void run({ id, to, templateId: picked, params, agreed, phone }, async (data: SendSmsInput) => {
      await api('/v1/sms/messages', { method: 'POST', body: data });
      guard.clean();
      onSent();
    });
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) guard.close(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>SMS to {name}{phone && `, ${phone}`}</DialogTitle>
          <DialogDescription>{formatMoney(pricePaise, 'INR')} from the wallet for each SMS of up to 160 letters, 70 in Hindi, Tamil and the like.</DialogDescription>
        </DialogHeader>
        {failed && <p role="alert" className="text-sm text-destructive">{failed}</p>}
        {!templates && !failed && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
        {templates?.length === 0 && <p className="text-sm">There are no texts yet. <Link href="/settings/sms" className="underline">Go to the SMS settings</Link></p>}
        {templates && templates.length > 0 && (
          <form onSubmit={submit} noValidate className="grid gap-4">
            <fieldset disabled={busy} className="grid min-w-0 gap-4">
              <Field label="Text" htmlFor="m-template">
                <NativeSelect id="m-template" value={picked} onChange={(e) => { guard.touch(); setPicked(e.target.value); setValues([]); }}>
                  <option value="" disabled>Pick a text…</option>
                  {templates.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </NativeSelect>
              </Field>
              {preview && <p className="rounded-md border bg-muted px-3 py-2 text-sm break-words whitespace-pre-wrap">{preview}</p>}
              {params.map((p, i) => <Field key={i} label={`Blank ${i + 1}`} htmlFor={`m-${i}`}><Input id={`m-${i}`} autoComplete="off" maxLength={40} value={p} onChange={(e) => { guard.touch(); const next = e.target.value; setValues(params.map((x, j) => (j === i ? next : x))); }} /></Field>)}
              {t?.kind === 'promotional' && <p className="text-xs text-muted-foreground">Advertising goes out from 10 in the morning to 9 in the evening.</p>}
              {t?.kind === 'promotional' && !asked && (
                <label className="flex items-start gap-3 text-sm"><input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={agreed} onChange={(e) => { guard.touch(); setAgreed(e.target.checked); }} />
                  <span>They agreed to get advertising by SMS from us. <span className="text-muted-foreground">We keep a note of this, with your name.</span></span></label>
              )}
            </fieldset>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={guard.close}>Cancel</Button>
              <Button type="submit" disabled={busy || !t}>{busy ? 'Sending…' : 'Send'}</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
