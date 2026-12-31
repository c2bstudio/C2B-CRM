'use client';

import type { ReactNode } from 'react';
import { Printer } from 'lucide-react';
import type { ContractParty, SharedContract } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';

const at = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' });

function Party({ label, party }: { label: string; party: ContractParty }) {
  const { line1, line2, city, state, postalCode } = party.address ?? {};
  return (
    <div className="min-w-0 text-sm break-words">
      <p className="text-neutral-600">{label}</p>
      <p className="font-semibold">{party.name}</p>
      {[party.contact, line1, line2, [city, state, postalCode].filter(Boolean).join(', '), party.gstin && `GSTIN ${party.gstin}`, party.email].filter(Boolean).map((l, i) => <p key={i}>{l}</p>)}
    </div>
  );
}

/** A line that starts with "# " is a heading; all else is shown as typed. */
export function ContractText({ body }: { body: string }) {
  return (
    <div className="grid gap-1 text-[0.95rem] leading-relaxed break-words">
      {body.split('\n').map((line, i) => (line.startsWith('# ')
        ? <h2 key={i} className="mt-3 break-after-avoid text-base font-semibold">{line.slice(2)}</h2>
        : <p key={i} className="min-h-3 whitespace-pre-wrap">{line}</p>))}
    </div>
  );
}

/** The contract as both sides see it, with who signed and when. */
export function ContractView({ contract: k }: { contract: SharedContract }) {
  return (
    <article className="mx-auto grid w-full max-w-[210mm] grid-cols-1 gap-8 bg-white p-5 text-neutral-900 sm:p-10 print:p-0">
      <header className="grid gap-1">
        <p className="text-sm text-neutral-600">{k.number}{k.status === 'draft' && ', draft'}</p>
        <h1 className="text-2xl font-semibold break-words">{k.title}</h1>
        {k.sentAt && <p className="text-sm text-neutral-600">Sent {at(k.sentAt)}</p>}
      </header>
      {k.parties && <div className="grid gap-6 sm:grid-cols-2 print:grid-cols-2"><Party label="From" party={k.parties.seller} /><Party label="For" party={k.parties.buyer} /></div>}
      <ContractText body={k.body} />
      {k.senderName && k.sentAt && (
        <section aria-label="Signatures" className="grid break-inside-avoid gap-6 border-t border-neutral-300 pt-6 sm:grid-cols-2 print:grid-cols-2">
          <div className="min-w-0 text-sm break-words">
            <p className="text-neutral-600">For {k.parties?.seller.name}</p>
            <p className="text-lg font-semibold">{k.senderName}</p>
            <p>{at(k.sentAt)}</p>
          </div>
          <div className="min-w-0 text-sm break-words">
            <p className="text-neutral-600">For {k.parties?.buyer.name}</p>
            {k.signed ? <><p className="text-lg font-semibold">{k.signed.name}</p><p>{at(k.signed.at)}</p><p>Signed in as {k.signed.email}</p></> : <p className="text-lg text-neutral-500">{k.declinedAt ? 'Declined' : 'Not signed yet'}</p>}
          </div>
          {k.signed && <p className="text-xs break-all text-neutral-600 sm:col-span-2 print:col-span-2">Fingerprint of the signed text (SHA-256): {k.signed.digest}</p>}
        </section>
      )}
    </article>
  );
}

/** The contract on its own page; the bar above it does not print. */
export function ContractPageView({ contract, error, bar, children }: { contract: SharedContract | null; error: string | null; bar: ReactNode; children?: ReactNode }) {
  return (
    <main className="min-h-dvh pb-8 print:bg-white print:pb-0">
      <div className="mx-auto flex max-w-[210mm] flex-wrap items-center justify-between gap-3 px-4 py-4 text-sm text-muted-foreground print:hidden">
        {bar}
        {contract && <Button variant="outline" onClick={() => window.print()}><Printer /> Print or save as PDF</Button>}
      </div>
      {error && <p role="alert" className="mx-auto max-w-[210mm] px-4 text-destructive">{error}</p>}
      {!contract && !error && <p className="mx-auto max-w-[210mm] px-4 text-muted-foreground">Loading…</p>}
      {contract && <ContractView contract={contract} />}
      {contract && children}
    </main>
  );
}
