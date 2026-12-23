'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  CAMPAIGN_FIELDS, createCampaignInput, updateCampaignInput,
  type Campaign, type CampaignStep, type CreateCampaignInput, type Features, type Segment, type SmsTemplate, type UpdateCampaignInput, type WhatsappTemplate,
} from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@c2b/ui/card';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { Textarea } from '@c2b/ui/textarea';
import { api } from '@/lib/api';
import { errorMessage, SavedNote, useSave, useUnloadWarning } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';
import { CHANNEL } from '../words';

type Channel = CampaignStep['channel'];
interface Lists { segments: Segment[]; whatsapp: WhatsappTemplate[]; sms: SmsTemplate[]; features: Features }
/** A message as typed. It keeps what was written for the other channels too. */
interface Draft { key: number; channel: Channel; days: string; subject: string; body: string; templateId: string; params: string[] }
const blank = (key: number, days: string): Draft => ({ key, channel: 'email', days, subject: '', body: '', templateId: '', params: [] });
const toDraft = (s: CampaignStep, key: number): Draft => ({ ...blank(key, String(s.waitDays)), ...s });
const FIELDS = Object.keys(CAMPAIGN_FIELDS).map((k) => `{${k}}`).join(', ');

/** Makes a campaign, or changes a draft. */
export function Editor({ campaign: c, locked = false, onBusy, onDirty, onSaved }: { campaign?: Campaign; locked?: boolean; onBusy?: (busy: boolean) => void; onDirty?: () => void; onSaved: (c: Campaign) => void }) {
  const [newId] = useState(uuidv7); // the same on every try, so a retry never makes a second one
  const create = useSave(createCampaignInput);
  const update = useSave(updateCampaignInput);
  const { error, busy, done } = c ? update : create;
  useEffect(() => { onBusy?.(busy); return () => onBusy?.(false); }, [busy, onBusy]);
  const [name, setName] = useState(c?.name ?? '');
  const [segmentId, setSegmentId] = useState(c?.segment.id ?? '');
  const [steps, setSteps] = useState<Draft[]>(() => c?.steps.map(toDraft) ?? [blank(0, '0')]);
  const nextKey = useRef(steps.length);
  const [touched, setTouched] = useState(false);
  useUnloadWarning(touched);
  const [lists, setLists] = useState<Lists | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    Promise.all([api<Segment[]>('/v1/segments'), api<WhatsappTemplate[]>('/v1/whatsapp/templates'), api<SmsTemplate[]>('/v1/sms/templates'), api<Features>('/v1/features')]).then(
      ([segments, whatsapp, sms, features]) => { if (live) { setLists({ segments, whatsapp: whatsapp.filter((t) => t.status === 'approved' && t.usable), sms, features }); setFailed(null); } },
      (err: unknown) => { if (live) setFailed(errorMessage(err)); });
    return () => { live = false; };
  }, [again]);

  const touch = () => { setTouched(true); onDirty?.(); };
  const set = (key: number, change: Partial<Draft>) => { touch(); setSteps((all) => all.map((s) => (s.key === key ? { ...s, ...change } : s))); };
  const off = busy || locked;
  function save(e: FormEvent) {
    e.preventDefault();
    const body = {
      name, segmentId,
      steps: steps.map((s, i) => {
        const waitDays = i === 0 ? 0 : s.days.trim() ? Number(s.days) : NaN;
        return s.channel === 'email' ? { channel: s.channel, waitDays, subject: s.subject, body: s.body } : { channel: s.channel, waitDays, templateId: s.templateId, params: s.params };
      }),
    };
    const saved = (next: Campaign) => { setTouched(false); onSaved(next); };
    if (c) void update.run({ ...body, expectedRevision: c.revision }, async (data: UpdateCampaignInput) => saved(await api<Campaign>(`/v1/campaigns/${c.id}`, { method: 'PATCH', body: data })));
    else void create.run({ ...body, id: newId }, async (data: CreateCampaignInput) => saved(await api<Campaign>('/v1/campaigns', { method: 'POST', body: data })));
  }

  if (!lists) {
    return failed ? <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{failed}<Button size="sm" variant="outline" onClick={() => setAgain((n) => n + 1)}>Try again</Button></div>
      : <p role="status" className="text-sm text-muted-foreground">Loading…</p>;
  }
  return (
    <form onSubmit={save} noValidate>
      <fieldset disabled={off} className="grid min-w-0 gap-6">
        <Card>
          <CardHeader><CardTitle className="text-base">Who gets it</CardTitle></CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <Field label="Name, for your team" htmlFor="c-name"><Input id="c-name" value={name} maxLength={100} placeholder="Such as Diwali offer" onChange={(e) => { touch(); setName(e.target.value); }} /></Field>
            <Field label="Segment" htmlFor="c-segment">
              <NativeSelect id="c-segment" value={lists.segments.some((s) => s.id === segmentId) ? segmentId : ''} onChange={(e) => { touch(); setSegmentId(e.target.value); }}>
                <option value="" disabled>Pick a segment…</option>
                {lists.segments.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </NativeSelect>
            </Field>
            {lists.segments.length === 0 && <p className="text-sm sm:col-span-2">There are no segments yet. <Link href="/contacts/segments" className="underline">Make one first</Link></p>}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Messages</CardTitle><p className="text-sm text-muted-foreground">Write {FIELDS} where the person&rsquo;s own details go. Whoever opts out gets no more of them.</p></CardHeader>
          <CardContent className="grid gap-4">
            <ol className="grid gap-4">
              {steps.map((s, i) => <Step key={s.key} n={i} step={s} lists={lists} only={steps.length === 1} onChange={(change) => set(s.key, change)} onRemove={() => { touch(); setSteps((all) => all.filter((x) => x.key !== s.key)); }} />)}
            </ol>
            {steps.length < 10 && <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => { touch(); const added = blank(nextKey.current++, '3'); setSteps((all) => [...all, added]); }}><Plus /> Add a message</Button>}
          </CardContent>
        </Card>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex items-center gap-3"><Button type="submit" disabled={off || (!!c && !touched)}>{busy ? 'Saving…' : c ? 'Save changes' : 'Save draft'}</Button><SavedNote show={done} /></div>
      </fieldset>
    </form>
  );
}

function Step({ n, step: s, lists, only, onChange, onRemove }: { n: number; step: Draft; lists: Lists; only: boolean; onChange: (change: Partial<Draft>) => void; onRemove: () => void }) {
  const id = `c-${s.key}`;
  const templates = s.channel === 'whatsapp' ? lists.whatsapp.map((t) => ({ ...t, label: `${t.name} (${t.language})`, blanks: t.params.length }))
    : s.channel === 'sms' ? lists.sms.map((t) => ({ ...t, label: `${t.name}${t.kind === 'promotional' ? ' (advertising)' : ''}` })) : [];
  const picked = templates.find((t) => t.id === s.templateId);
  return (
    <li className="grid gap-4 rounded-md border p-4">
      <div className="flex flex-wrap items-end gap-3">
        <span className="pb-2 font-medium" aria-hidden>{n + 1}.</span>
        <Field label="Send by" htmlFor={`${id}-channel`}>
          <NativeSelect id={`${id}-channel`} className="w-auto" value={s.channel} aria-label={`Message ${n + 1}: send by`} onChange={(e) => onChange({ channel: e.target.value as Channel, templateId: '', params: [] })}>
            {(Object.keys(CHANNEL) as Channel[]).map((k) => <option key={k} value={k}>{CHANNEL[k]}</option>)}
          </NativeSelect>
        </Field>
        {n > 0 && <Field label="Days after the one before" htmlFor={`${id}-days`}><Input id={`${id}-days`} type="number" inputMode="numeric" min={0} max={90} className="w-28" value={s.days} onChange={(e) => onChange({ days: e.target.value })} /></Field>}
        {!only && <Button type="button" variant="ghost" size="icon" className="ml-auto" aria-label={`Remove message ${n + 1}`} onClick={onRemove}><Trash2 /></Button>}
      </div>
      {!lists.features[s.channel] && <p className="text-sm text-muted-foreground">{CHANNEL[s.channel]} is not set up on this server yet. You can write the message, but the campaign cannot start.</p>}
      {s.channel === 'email' ? (
        <>
          <Field label="Subject" htmlFor={`${id}-subject`}><Input id={`${id}-subject`} value={s.subject} maxLength={200} onChange={(e) => onChange({ subject: e.target.value })} /></Field>
          <Field label="Message" htmlFor={`${id}-body`}><Textarea id={`${id}-body`} rows={8} value={s.body} maxLength={5000} onChange={(e) => onChange({ body: e.target.value })} /></Field>
          <p className="text-xs text-muted-foreground">Your business name and a link to unsubscribe are added at the end.</p>
        </>
      ) : (
        <>
          <Field label={s.channel === 'sms' ? 'Text' : 'Template'} htmlFor={`${id}-template`}>
            <NativeSelect id={`${id}-template`} value={picked ? s.templateId : ''} onChange={(e) => { const t = templates.find((x) => x.id === e.target.value); onChange({ templateId: e.target.value, params: Array.from({ length: t?.blanks ?? 0 }, () => '') }); }}>
              <option value="" disabled>{templates.length ? 'Pick one…' : 'There are none yet'}</option>
              {templates.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </NativeSelect>
          </Field>
          {templates.length === 0 && <p className="text-sm"><Link href={`/settings/${s.channel}`} className="underline">Go to the {CHANNEL[s.channel]} settings</Link></p>}
          {picked && <p className="rounded-md border bg-muted px-3 py-2 text-sm break-words whitespace-pre-wrap">{picked.body}</p>}
          {picked && s.params.map((p, i) => <Field key={i} label={`Blank ${i + 1}`} htmlFor={`${id}-${i}`}><Input id={`${id}-${i}`} autoComplete="off" value={p} maxLength={500} placeholder="Such as {first_name}" onChange={(e) => onChange({ params: s.params.map((x, j) => (j === i ? e.target.value : x)) })} /></Field>)}
          <p className="text-xs text-muted-foreground">{s.channel === 'whatsapp' ? 'Only to people who agreed to WhatsApp messages or wrote to you before. Meta charges you for each.' : 'Each SMS is paid from the wallet. Advertising goes only to people who agreed, from 10 in the morning to 9 in the evening. A blank takes at most 40 characters.'}</p>
        </>
      )}
    </li>
  );
}
