'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Copy, Link2, Mail, Printer, X } from 'lucide-react';
import { DOCUMENT_TEMPLATES, type DocumentLink, type DocumentTemplate, type IssuedDocumentLink } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@c2b/ui/card';
import { Input } from '@c2b/ui/input';
import { NativeSelect } from '@c2b/ui/native-select';
import { api } from '@/lib/api';
import { useFeatures } from '@/lib/features';
import { errorMessage } from '@/lib/save';

export const TEMPLATE_NAME: Record<DocumentTemplate, string> = { classic: 'Classic', modern: 'Modern', minimal: 'Minimal', bold: 'Bold', compact: 'Compact', detailed: 'Detailed' };

/** Prints an invoice or proposal, and makes the links a client opens. */
export function DocumentCard({ kind, id, draft, template, canWrite }: { kind: 'invoices' | 'proposals'; id: string; draft: boolean; template: DocumentTemplate | null; canWrite: boolean }) {
  const record = `/v1/${kind === 'proposals' ? 'quotes' : 'invoices'}/${id}`;
  const base = `${record}/links`;
  const [look, setLook] = useState(template);
  const [links, setLinks] = useState<DocumentLink[] | null>(null);
  const [days, setDays] = useState('30');
  const [made, setMade] = useState<IssuedDocumentLink | null>(null);
  const [copied, setCopied] = useState(false);
  const canEmail = useFeatures()?.email;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setLinks(null);
    setMade(null); // back in draft, its links ended
    if (draft) return;
    let live = true;
    api<DocumentLink[]>(base).then((l) => { if (live) setLinks(l); }, (err) => { if (live) setError(errorMessage(err)); });
    return () => { live = false; };
  }, [base, draft]);

  async function act(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try { await work(); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  const share = (email: boolean) => act(async () => {
    const next = await api<IssuedDocumentLink>(base, { method: 'POST', body: { days: Number(days), email } });
    setMade(next);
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
    setLook(next);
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
          <NativeSelect aria-label="Layout" value={look ?? ''} disabled={busy} onChange={(e) => void change((e.target.value || null) as DocumentTemplate | null)}>
            <option value="">Your usual layout</option>
            {DOCUMENT_TEMPLATES.map((t) => <option key={t} value={t}>{TEMPLATE_NAME[t]} layout</option>)}
          </NativeSelect>
        )}
        <Button asChild variant="outline"><Link href={`/print/${kind}/${id}`} target="_blank"><Printer /> {draft ? 'Preview' : 'Print or PDF'}</Link></Button>
        {!draft && canWrite && (
          <div className="flex flex-wrap gap-2">
            <NativeSelect aria-label="Link works for" value={days} disabled={busy} onChange={(e) => setDays(e.target.value)}>
              <option value="7">7 days</option><option value="30">30 days</option><option value="90">90 days</option>
            </NativeSelect>
            <Button variant="outline" disabled={busy || (!links && !error)} onClick={() => void share(false)}><Link2 /> Make link</Button>
            {canEmail && <Button disabled={busy || (!links && !error)} onClick={() => void share(true)}><Mail /> Email it</Button>}
          </div>
        )}
        {made && (
          <div className="grid gap-1">
            <div className="flex gap-2">
              <Input ref={url} readOnly aria-label="Link for the client" value={made.url} onFocus={(e) => e.target.select()} />
              <Button variant="outline" size="icon" aria-label="Copy the link" onClick={() => void copy()}><Copy /></Button>
            </div>
            <p role="status" className="text-xs text-muted-foreground">{made.emailed ? 'On its way to the client by email. ' : ''}{copied ? 'Copied.' : 'Copy it now: it is not shown again.'}</p>
          </div>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {!!links?.length && (
          <ul aria-label="Links that work" className="grid gap-1 text-sm">
            {links.map((l) => (
              <li key={l.id} className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">Works until {new Date(l.expiresAt).toLocaleDateString()}</span>
                {canWrite && <Button variant="ghost" size="icon" disabled={busy} aria-label={`Turn off the link that works until ${new Date(l.expiresAt).toLocaleDateString()}`} onClick={() => void turnOff(l)}><X /></Button>}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
