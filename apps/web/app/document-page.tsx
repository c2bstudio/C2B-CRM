'use client';

import { useEffect, type ReactNode } from 'react';
import { CreditCard, Printer } from 'lucide-react';
import type { PrintDocument } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { DocumentView } from './document-view';

/** The document on its own page; the bar above it does not print. */
export function DocumentPage({ doc, error, children }: { doc: PrintDocument | null; error: string | null; children?: ReactNode }) {
  // The browser offers the page title as the PDF's file name.
  const name = doc && `${(doc.number ?? 'Draft').replaceAll('/', '-')} ${doc.title}`;
  useEffect(() => { if (name) document.title = name; }, [name]);
  return (
    <main className="min-h-dvh pb-8 print:bg-white print:pb-0">
      <div className="mx-auto flex max-w-[210mm] flex-wrap items-center justify-between gap-3 px-4 py-4 print:hidden">
        <div className="text-sm text-muted-foreground">{children}</div>
        {doc && (
          <div className="flex flex-wrap gap-2">
            {doc.payUrl && <Button asChild><a href={doc.payUrl} target="_blank" rel="noopener noreferrer"><CreditCard /> Pay online</a></Button>}
            <Button variant={doc.payUrl ? 'outline' : 'default'} onClick={() => window.print()}><Printer /> Print or save as PDF</Button>
          </div>
        )}
      </div>
      {error && <p role="alert" className="mx-auto max-w-[210mm] px-4 text-destructive">{error}</p>}
      {!doc && !error && <p className="mx-auto max-w-[210mm] px-4 text-muted-foreground">Loading…</p>}
      {doc && <DocumentView doc={doc} />}
    </main>
  );
}
