'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { PortalHome, PortalQuote, PrintDocument } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { uuidv7 } from '@/lib/uuid';
import { DocumentPage } from '../../../../document-page';

/** A client's proposal or invoice; a proposal still waiting can be answered here. */
export default function PortalDocumentPage() {
  const { ws, kind, id } = useParams<{ ws: string; kind: string; id: string }>();
  return <PortalDocument key={`${kind}/${id}`} ws={ws.toLowerCase()} back={`/portal/${ws}`} kind={kind === 'invoices' ? 'invoices' : 'quotes'} id={id} />;
}

function PortalDocument({ ws, back, kind, id }: { ws: string; back: string; kind: 'invoices' | 'quotes'; id: string }) {
  const router = useRouter();
  const [doc, setDoc] = useState<PrintDocument | null>(null);
  const [quote, setQuote] = useState<PortalQuote | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const sent = useRef<{ id: string; what: string } | null>(null);
  useEffect(() => {
    let live = true;
    const fail = (err: unknown) => {
      if (!live) return;
      if (err instanceof ApiFailure && err.status === 401) router.replace(back); else setError(errorMessage(err));
    };
    // The version first: if the proposal changes in between, an answer is refused instead of counted for text not read.
    void (async () => {
      const home = await api<PortalHome>('/v1/portal');
      // Signed in to another business: that page asks for this one's sign-in.
      if (home.workspaceId !== ws) { if (live) router.replace(back); return; }
      const found = kind === 'quotes' ? home.quotes.find((q) => q.id === id) ?? null : null;
      const next = await api<PrintDocument>(`/v1/portal/${kind}/${id}`);
      if (live) { setQuote(found); setDoc(next); setError(null); }
    })().catch(fail);
    return () => { live = false; };
  }, [ws, kind, id, back, router, attempt]);

  async function answer(a: 'accepted' | 'declined') {
    if (!quote || !confirm(a === 'accepted' ? 'Accept this proposal?' : 'Decline this proposal?')) return;
    const what = `${a}/${quote.version}`;
    if (sent.current?.what !== what) sent.current = { id: uuidv7(), what };
    setBusy(true);
    setFailed(null);
    try {
      await api('/v1/portal/answers', { method: 'POST', body: { id: sent.current.id, kind: 'quote', recordId: id, version: quote.version, answer: a } });
    } catch (err) {
      setFailed(errorMessage(err));
    }
    setBusy(false);
    setAttempt((n) => n + 1);
  }

  return (
    <DocumentPage pdf={{ path: `/v1/portal/${kind}/${id}/pdf` }} doc={doc} error={error}>
      <Link href={back} className="inline-flex items-center gap-1 hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Your page</Link>
      {quote?.status === 'sent' && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button disabled={busy} onClick={() => void answer('accepted')}>{busy ? 'Sending…' : 'Accept'}</Button>
          <Button variant="outline" disabled={busy} onClick={() => void answer('declined')}>Decline</Button>
        </div>
      )}
      {(quote?.status === 'accepted' || quote?.status === 'declined') && <p role="status" className="mt-2 font-medium text-foreground">This proposal is {quote.status}.</p>}
      {failed && <p role="alert" className="mt-2 text-destructive">{failed}</p>}
    </DocumentPage>
  );
}
