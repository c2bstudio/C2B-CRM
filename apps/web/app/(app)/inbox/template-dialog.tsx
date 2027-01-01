'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { sendWhatsappInput, WHATSAPP_LANGUAGES, type Conversation, type SendWhatsappInput, type WhatsappTemplate } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@c2b/ui/dialog';
import { Field } from '@c2b/ui/field';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { errorMessage, useDirtyGuard, useSave } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';
import { LoadingLines } from '../loading-parts';

/** Sends an approved WhatsApp template. `askConsent`: nothing says yet that this person wants messages. */
export function TemplateDialog({ to, name, phone, askConsent, onClose, onSent }: { to: SendWhatsappInput['to']; name: string; phone?: string; askConsent: boolean; onClose: () => void; onSent: (c: Conversation) => void }) {
  const guard = useDirtyGuard(onClose);
  const { error, busy, run } = useSave(sendWhatsappInput);
  const [ids] = useState(() => ({ id: uuidv7(), messageId: uuidv7() })); // the same on every try, so it is sent once
  const [templates, setTemplates] = useState<WhatsappTemplate[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [picked, setPicked] = useState('');
  const [values, setValues] = useState<string[]>([]);
  const [agreed, setAgreed] = useState(false);
  useEffect(() => {
    let live = true;
    api<WhatsappTemplate[]>('/v1/whatsapp/templates').then((all) => { if (live) setTemplates(all.filter((t) => t.status === 'approved' && t.usable)); }, (err: unknown) => { if (live) setFailed(errorMessage(err)); });
    return () => { live = false; };
  }, []);
  const t = templates?.find((x) => x.id === picked);
  function submit(e: FormEvent) {
    e.preventDefault();
    void run({ ...ids, to, templateId: picked, params: t?.params.map((_, i) => values[i] ?? '') ?? [], agreed, phone }, async (data: SendWhatsappInput) => {
      const c = await api<Conversation>('/v1/whatsapp/messages', { method: 'POST', body: data });
      guard.clean();
      onSent(c);
    });
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) guard.close(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>WhatsApp to {name}{phone && `, ${phone}`}</DialogTitle>
          <DialogDescription>A template Meta approved. Once they answer, you can write freely for 24 hours.</DialogDescription>
        </DialogHeader>
        {failed && <p role="alert" className="text-sm text-destructive">{failed}</p>}
        {!templates && !failed && <LoadingLines />}
        {templates?.length === 0 && <p className="text-sm">There is no approved template yet. <Link href="/settings/whatsapp" className="underline">Go to the templates</Link></p>}
        {templates && templates.length > 0 && (
          <form onSubmit={submit} noValidate className="grid gap-4">
            <fieldset disabled={busy} className="grid min-w-0 gap-4">
              <Field label="Template" htmlFor="t-template">
                <NativeSelect id="t-template" value={picked} onChange={(e) => { guard.touch(); setPicked(e.target.value); setValues([]); }}>
                  <option value="" disabled>Pick a template…</option>
                  {templates.map((x) => <option key={x.id} value={x.id}>{x.name} ({WHATSAPP_LANGUAGES[x.language] ?? x.language})</option>)}
                </NativeSelect>
              </Field>
              {t && <p className="rounded-md border bg-muted px-3 py-2 text-sm break-words whitespace-pre-wrap">{t.body.replace(/\{\{\s*(\w+)\s*\}\}/g, (all, n: string) => values[t.params.indexOf(n)] || all)}{t.footer && `\n\n${t.footer}`}</p>}
              {t?.params.map((p, i) => <Field key={p} label={`What goes in {{${p}}}`} htmlFor={`t-${i}`}><Input id={`t-${i}`} autoComplete="off" maxLength={500} value={values[i] ?? ''} onChange={(e) => { guard.touch(); const next = e.target.value; setValues((had) => t.params.map((_, j) => (j === i ? next : had[j] ?? ''))); }} /></Field>)}
              {askConsent && (
                <label className="flex items-start gap-3 text-sm"><input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={agreed} onChange={(e) => { guard.touch(); setAgreed(e.target.checked); }} />
                  <span>They agreed to get WhatsApp messages from us. <span className="text-muted-foreground">We keep a note of this, with your name.</span></span></label>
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
