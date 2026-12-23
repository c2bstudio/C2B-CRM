'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Mail, MessageSquareText } from 'lucide-react';
import type { Consents, ConversationPage, WhatsappSettings } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@c2b/ui/card';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { ComposeDialog, useMailSettings } from './inbox/compose';
import { TemplateDialog } from './inbox/template-dialog';

const SAID = { team: 'your team noted it', person: 'they said so', provider: 'WhatsApp told us' };

/** Emails and WhatsApp messages with this person. Shows nothing while there are none and no way to write one. */
export function RecordMail({ entity, recordId, name, email, phone, canWrite }: { entity: 'contact' | 'lead'; recordId: string; name: string; email: string | null; phone: string | null; canWrite: boolean }) {
  const router = useRouter();
  const { settings, error: noSettings, retry } = useMailSettings();
  const [page, setPage] = useState<ConversationPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [writing, setWriting] = useState<'email' | 'whatsapp' | null>(null);
  const [consents, setConsents] = useState<Consents | null>(null);
  const [busy, setBusy] = useState(false);
  const gen = useRef(0);
  const load = useCallback(async (cursor?: string) => {
    const g = ++gen.current;
    setError(null);
    try {
      const next = await api<ConversationPage>(`/v1/inbox?status=all&limit=10&${entity}Id=${recordId}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (g === gen.current) setPage((had) => (cursor && had ? { ...next, items: [...had.items, ...next.items] } : next));
    } catch (err) {
      if (g === gen.current) setError(errorMessage(err));
    }
  }, [entity, recordId]);
  useEffect(() => {
    void load();
    return () => { gen.current++; };
  }, [load]);
  useEffect(() => {
    if (!phone) { setConsents(null); return; }
    let live = true;
    api<WhatsappSettings>('/v1/whatsapp').then((s) => (s.account ? api<Consents>(`/v1/consents/${entity}/${recordId}`) : null)).then((c) => { if (live) setConsents(c); }, () => {}); // WhatsApp is then not offered
    return () => { live = false; };
  }, [entity, recordId, phone]);
  async function note(state: 'in' | 'out') {
    setBusy(true);
    setNoteError(null);
    const url = `/v1/consents/${entity}/${recordId}`;
    try { setConsents(await api<Consents>(url, { method: 'PUT', body: { channel: 'whatsapp', state, seen: consents?.whatsapp?.state, phone: consents?.phone } })); } catch (err) {
      setNoteError(errorMessage(err));
      await api<Consents>(url).then(setConsents, () => {}); // they may have said something since
    } finally { setBusy(false); }
  }
  const canSend = canWrite && email !== null && Boolean(settings?.from.mine || settings?.from.team);
  const unknown = canWrite && email !== null && !settings ? noSettings : null; // whether they can write is not known
  if (!error && !page?.items.length && !canSend && !unknown && !consents) return null;
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle className="text-base">Conversations</CardTitle>
        <div className="flex flex-wrap gap-2">
          {canSend && <Button size="sm" variant="outline" onClick={() => setWriting('email')}><Mail /> Write an email</Button>}
          {canWrite && consents && consents.whatsapp?.state !== 'out' && <Button size="sm" variant="outline" onClick={() => setWriting('whatsapp')}><MessageSquareText /> WhatsApp</Button>}
        </div>
      </CardHeader>
      <CardContent className="grid gap-3">
        {unknown && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">We could not check whether you can write an email here: {unknown}<Button size="sm" variant="outline" onClick={retry}>Try again</Button></div>}
        {consents && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>WhatsApp messages: {consents.whatsapp ? `${consents.whatsapp.state === 'in' ? 'agreed' : 'does not want them'} (${SAID[consents.whatsapp.source]}, ${new Date(consents.whatsapp.at).toLocaleDateString(undefined, { dateStyle: 'medium' })})` : 'not asked yet'}</span>
            {canWrite && consents.whatsapp?.state !== 'in' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => { if (!consents.whatsapp || confirm('They said they do not want messages. Did they agree again?')) void note('in'); }}>They agreed</Button>}
            {canWrite && consents.whatsapp?.state !== 'out' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void note('out')}>They do not want them</Button>}
            {noteError && <p role="alert" className="w-full text-destructive">Not noted: {noteError}</p>}
          </div>
        )}
        {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">{error}<Button size="sm" variant="outline" onClick={() => void load()}>Try again</Button></div>}
        {!page ? !error && <p className="text-sm text-muted-foreground">Loading…</p> : page.items.length === 0 ? <p className="text-sm text-muted-foreground">Nothing here yet.</p> : (
          <ul className="divide-y rounded-lg border">
            {page.items.map((c) => (
              <li key={c.id}>
                <Link href={`/inbox?c=${c.id}`} className="grid gap-0.5 p-3 hover:bg-muted/40">
                  <span className="truncate text-sm font-medium">{c.subject || 'Conversation'}</span>
                  <span className="truncate text-sm text-muted-foreground">{c.preview}</span>
                  <span className="text-xs text-muted-foreground">{new Date(c.lastMessageAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {page?.nextCursor && <Button size="sm" variant="outline" className="w-fit" onClick={() => void load(page.nextCursor!)}>Show more</Button>}
      </CardContent>
      {writing === 'whatsapp' && <TemplateDialog to={entity === 'contact' ? { contactId: recordId } : { leadId: recordId }} name={name} phone={consents?.phone ?? undefined} askConsent={!consents?.whatsapp} onClose={() => setWriting(null)} onSent={(c) => router.push(`/inbox?c=${c.id}`)} />}
      {writing === 'email' && <ComposeDialog start={{ to: email ?? '', about: entity === 'contact' ? { contactId: recordId } : { leadId: recordId } }} onClose={() => setWriting(null)} onSent={(c) => router.push(`/inbox?c=${c.id}`)} />}
    </Card>
  );
}
