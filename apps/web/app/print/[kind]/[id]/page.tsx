'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { PrintDocument } from '@c2b/schemas';
import { api, ApiFailure } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { DocumentPage } from '../../../document-page';

/** /print/invoices/:id and /print/proposals/:id, for the team; clients use /share. */
export default function PrintPage() {
  const { kind, id } = useParams<{ kind: string; id: string }>();
  const router = useRouter();
  const [state, setState] = useState<{ id: string; doc: PrintDocument | null; error: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    api<PrintDocument>(`/v1/${kind === 'proposals' ? 'quotes' : 'invoices'}/${encodeURIComponent(id)}/document`).then(
      (doc) => { if (live) setState({ id, doc, error: null }); },
      (err) => {
        if (!live) return;
        if (err instanceof ApiFailure && err.status === 401) router.replace(`/sign-in?next=${encodeURIComponent(window.location.pathname)}`);
        else setState({ id, doc: null, error: errorMessage(err) });
      },
    );
    return () => { live = false; };
  }, [kind, id, router]);
  const now = state?.id === id ? state : null;
  return (
    <DocumentPage doc={now?.doc ?? null} error={now?.error ?? null}>
      <Link href={`/${kind === 'proposals' ? 'proposals' : 'invoices'}/${id}`} className="inline-flex items-center gap-1 hover:text-foreground"><ArrowLeft className="size-4" aria-hidden /> Back</Link>
    </DocumentPage>
  );
}
