'use client';

import { useEffect, useState } from 'react';
import type { PrintDocument } from '@c2b/schemas';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/save';
import { DocumentPage } from '../document-page';

/** /share#<token>, for a client. The token stays in the fragment, which browsers never send to a server. */
export default function SharePage() {
  const [doc, setDoc] = useState<PrintDocument | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let latest = 0;
    function load() {
      const mine = ++latest;
      setDoc(null);
      setError(null);
      api<PrintDocument>('/v1/shared-documents/open', { method: 'POST', body: { token: window.location.hash.slice(1) } }).then(
        (d) => { if (mine === latest) setDoc(d); }, (err) => { if (mine === latest) setError(errorMessage(err)); });
    }
    load();
    // Another link pasted into this tab.
    window.addEventListener('hashchange', load);
    return () => { latest = -1; window.removeEventListener('hashchange', load); };
  }, []);
  return <DocumentPage doc={doc} error={error} pdf={{ path: '/v1/shared-documents/pdf', body: () => ({ token: window.location.hash.slice(1) }) }}>{doc && `Shared by ${doc.seller.name}`}</DocumentPage>;
}
