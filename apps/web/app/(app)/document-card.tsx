'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Copy, Link2, Mail, Printer, X } from 'lucide-react';
import { DOCUMENT_TEMPLATES, type DocumentLink, type DocumentTemplate, type IssuedDocumentLink } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api, ApiFailure } from '@/lib/api';
import { useFeatures } from '@/lib/features';
import { errorMessage } from '@/lib/save';

export const TEMPLATE_NAME: Record<DocumentTemplate, string> = { classic: 'Classic', modern: 'Modern', minimal: 'Minimal', bold: 'Bold', compact: 'Compact', detailed: 'Detailed' };

/** Prints an invoice or proposal, and makes the links a client opens. */
export function DocumentCard({ kind, id, sentAt, draft, template, canWrite, locked, onBusy, onLook }: { kind: 'invoices' | 'proposals'; id: string; /** Of a proposal: the sending on screen. */ sentAt?: string | null; draft: boolean; template: DocumentTemplate | null; canWrite: boolean; /** Another part of the page is saving this record. */ locked: boolean; onBusy: (busy: boolean) => void; onLook: (template: DocumentTemplate | null) => void }) {
  const record = `/v1/${kind === 'proposals' ? 'quotes' : 'invoices'}/${id}`;
  const base = `${record}/links`;
  const [links, setLinks] = useState<DocumentLink[] | null>(null);
  /** The list was asked for and answered, even if with an error. */
  const [settled, setSettled] = useState(false);
  const [days, setDays] = useState('30');
  const [made, setMade] = useState<IssuedDocumentLink | null>(null);
  /** An email was asked for with the link on the screen, and too many went out today. */
  const [unsent, setUnsent] = useState(false);
  const [copied, setCopied] = useState(false);
  const canEmail = useFeatures()?.email;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = useRef<HTMLInputElement>(null);
  /** Goes up with each sending, so an answer about an earlier one is not shown as this one's. */
  const sending = useRef(0);

  useEffect(() => {
    sending.current++;
    setLinks(null);
    setSettled(false);
    setMade(null); // back in draft, its links ended
    setError(null);
    if (draft) return;
    let live = true;
    api<DocumentLink[]>(base).then((l) => { if (live) setLinks(l); }, (err) => { if (live) setError(errorMessage(err)); }).finally(() => { if (live) setSettled(true); });
    return () => { live = false; };
  }, [base, draft, sentAt]);

  const wait = busy || locked;
  async function act(work: () => Promise<void>) {
    if (wait) return;
    setBusy(true);
    onBusy(true);
    setError(null);
    try { await work(); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); onBusy(false); }
  }
  const share = (email: boolean) => act(async () => {
    const now = sending.current;
    // Each question the server asks is about one thing, and the answer names it.
    const make = async (agreed: { checked?: true; emailTo?: unknown }): Promise<IssuedDocumentLink | null> => {
      try {
        return await api<IssuedDocumentLink>(base, { method: 'POST', body: { days: Number(days), ...(sentAt && { sentAt }), email, ...agreed } });
      } catch (err) {
        if (!(err instanceof ApiFailure && ['check_buyer', 'check_address'].includes(err.code))) throw err;
        if (!confirm(err.message)) return null;
        return make({ ...agreed, ...(err.code === 'check_buyer' ? { checked: true } : { emailTo: err.details.address }) });
      }
    };
    const next = await make({});
    if (!next) return;
    if (now !== sending.current) return; // that link ended when the proposal was opened again
    setMade(next);
    setUnsent(email && !next.emailed);
    setCopied(false);
    setLinks((had) => [next.link, ...(had ?? [])]);
  });
  const turnOff = (link: DocumentLink) => act(async () => {
    if (!confirm('Turn off this link? Anyone who has it can no longer open the document.')) return;
    await api(`${base}/${link.id}`, { method: 'DELETE' });
    setLinks((had) => had && had.filter((l) => l.id !== link.id));
    setMade((m) => (m?.link.id === link.id ? null : m));
  });
  const change = (next: DocumentTemplate | null) => act(async () => {
    await api(`${record}/look`, { method: 'PATCH', body: { template: next } });
    onLook(next);
  });
  async function copy() {
    url.current?.select();
    // Without clipboard access the address stays selected, ready to copy by hand.
    await navigator.clipboard?.writeText(made!.url).then(() => setCopied(true), () => {});
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Print and share</CardTitle>
        <CardDescription>{draft ? (kind === 'invoices' ? 'Issue it to share it with the client.' : 'Mark it as sent to share it with the client.') : 'A link opens it without signing in, until it ends.'}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        {canWrite && (
          <NativeSelect aria-label="Layout" value={template ?? ''} disabled={wait} onChange={(e) => void change((e.target.value || null) as DocumentTemplate | null)}>
            <option value="">Your usual layout</option>
            {DOCUMENT_TEMPLATES.map((t) => <option key={t} value={t}>{TEMPLATE_NAME[t]} layout</option>)}
          </NativeSelect>
        )}
        {/* Opened while something is saving, it would show what was there before. */}
        <Button asChild={!wait} variant="outline" disabled={wait}>{wait ? <><Printer /> {draft ? 'Preview' : 'Print or PDF'}</> : <Link href={`/print/${kind}/${id}`} target="_blank"><Printer /> {draft ? 'Preview' : 'Print or PDF'}</Link>}</Button>
        {!draft && canWrite && (
          <div className="flex flex-wrap gap-2">
            <NativeSelect aria-label="Link works for" value={days} disabled={wait} onChange={(e) => setDays(e.target.value)}>
              <option value="7">7 days</option><option value="30">30 days</option><option value="90">90 days</option>
            </NativeSelect>
            <Button variant="outline" disabled={wait || !settled} onClick={() => void share(false)}><Link2 /> Make link</Button>
            {canEmail && <Button disabled={wait || !settled} onClick={() => void share(true)}><Mail /> Email it</Button>}
          </div>
        )}
        {made && (
          <div className="grid gap-1">
            <div className="flex gap-2">
              <Input ref={url} readOnly aria-label="Link for the client" value={made.url} onFocus={(e) => e.target.select()} />
              <Button variant="outline" size="icon" aria-label="Copy the link" onClick={() => void copy()}><Copy /></Button>
            </div>
            <p role="status" className="text-xs text-muted-foreground">{made.emailed ? 'On its way to the client by email. ' : unsent ? 'Not emailed: too many emails went out today. Send them the link yourself. ' : ''}{copied ? 'Copied.' : 'Copy it now: it is not shown again.'}</p>
          </div>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {!!links?.length && (
          <ul aria-label="Links that work" className="grid gap-1 text-sm">
            {links.map((l) => (
              <li key={l.id} className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">Works until {new Date(l.expiresAt).toLocaleDateString()}</span>
                {canWrite && <Button variant="ghost" size="icon" disabled={wait} aria-label={`Turn off the link that works until ${new Date(l.expiresAt).toLocaleDateString()}`} onClick={() => void turnOff(l)}><X /></Button>}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
