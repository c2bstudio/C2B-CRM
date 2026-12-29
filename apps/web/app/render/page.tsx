'use client';

import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import type { PrintDocument } from '@c2b/schemas';
import { DocumentView } from '../document-view';

declare global { interface Window { showDocument?: (doc: PrintDocument) => Promise<void> } }

/** Empty for a visitor. The API opens it in a browser of its own, hands over a document and prints it to a PDF. */
export default function RenderPage() {
  const [doc, setDoc] = useState<PrintDocument | null>(null);
  useEffect(() => {
    window.showDocument = async (next) => {
      flushSync(() => setDoc(next));
      document.title = `${next.number ?? 'Draft'} ${next.title}`;
      await Promise.all([...document.images].map((i) => i.decode().catch(() => {})));
      await document.fonts.ready;
    };
    return () => { delete window.showDocument; };
  }, []);
  return doc && <DocumentView doc={doc} />;
}
