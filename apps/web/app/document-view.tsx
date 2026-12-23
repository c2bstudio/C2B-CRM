import { gstKind, gstSummary, GST_PLACES, quoteTotals, rupeesInWords, type DocumentParty, type PrintDocument } from '@c2b/schemas';

// The printed proposal or invoice, the same for the team and the client. Sizes are for A4.

const money = (paise: number, currency: string) => {
  try {
    // Lakhs and crores for rupees, whatever language the reader's browser uses.
    return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en', { style: 'currency', currency }).format(paise / 100);
  } catch {
    return `${currency} ${(paise / 100).toFixed(2)}`;
  }
};
const day = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
const place = (code: string) => `${GST_PLACES[code] ?? 'State'} (${code})`;

function Party({ label, party }: { label: string; party: DocumentParty }) {
  const a = party.address;
  const lines = [a.line1, a.line2, [a.city, a.postalCode].filter(Boolean).join(' '), [a.state, a.country].filter(Boolean).join(', ')].filter(Boolean);
  return (
    <section className="min-w-0 text-sm break-words">
      <h2 className="mb-1 text-xs font-semibold text-neutral-600">{label}</h2>
      <p className="font-semibold">{party.name}</p>
      {party.contact && <p>{party.contact}</p>}
      {lines.map((l, n) => <p key={n}>{l}</p>)}
      {party.gstin && <p>GSTIN: {party.gstin}</p>}
      {party.state && <p>State: {place(party.state)}</p>}
      {party.email && <p>{party.email}</p>}
      {party.phone && <p>{party.phone}</p>}
    </section>
  );
}

const TH = 'border-b border-neutral-800 px-2 py-2 text-left align-bottom font-semibold';
const TD = 'border-b border-neutral-300 px-2 py-2 align-top';
const NUM = 'text-right tabular-nums whitespace-nowrap';

export function DocumentView({ doc }: { doc: PrintDocument }) {
  const invoice = doc.kind === 'invoice';
  const heading = !invoice ? 'Proposal' : doc.seller.gstin ? 'Tax invoice' : 'Invoice';
  const split = gstKind(doc);
  const { lines } = quoteTotals(doc.items);
  const summary = gstSummary(doc.items);
  const cgst = summary.reduce((t, r) => t + r.cgstPaise, 0);
  const hsn = doc.items.some((i) => i.hsn);
  const total = (label: string, paise: number, strong = false) => (
    <div className={`flex justify-between gap-4 ${strong ? 'border-t border-neutral-800 pt-1 text-base font-semibold' : ''}`}><dt>{label}</dt><dd className={NUM}>{money(paise, doc.currency)}</dd></div>
  );
  return (
    <article className="mx-auto grid w-full max-w-[210mm] gap-6 bg-white p-4 text-neutral-900 sm:p-10 print:max-w-none print:p-0">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-neutral-800 pb-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">{heading}</h1>
          <p className="break-words">{doc.title}</p>
          {(doc.status === 'draft' || doc.status === 'void') && (
            <p className="mt-2 w-fit rounded-sm border-2 border-current px-2 py-0.5 font-semibold text-red-800">{doc.status === 'void' ? 'Void: do not pay' : 'Draft: not issued'}</p>
          )}
        </div>
        <dl className="grid grid-cols-[auto_auto] gap-x-4 gap-y-1 text-sm">
          <dt className="text-neutral-600">Number</dt><dd className="text-right font-medium">{doc.number && doc.status !== 'draft' ? doc.number : 'Not issued yet'}</dd>
          {doc.date && <><dt className="text-neutral-600">Date</dt><dd className="text-right">{day(doc.date)}</dd></>}
          {doc.until && <><dt className="text-neutral-600">{invoice ? 'Due' : 'Valid until'}</dt><dd className="text-right">{day(doc.until)}</dd></>}
          {invoice && doc.placeOfSupply && <><dt className="text-neutral-600">Place of supply</dt><dd className="text-right">{place(doc.placeOfSupply)}</dd></>}
        </dl>
      </header>

      <div className="grid gap-6 sm:grid-cols-2 print:grid-cols-2">
        <Party label="From" party={doc.seller} />
        {doc.buyer && <Party label={invoice ? 'Bill to' : 'For'} party={doc.buyer} />}
      </div>

      {/* A long list runs over pages: the head repeats and no row is cut in two. */}
      <div className="overflow-x-auto print:overflow-visible">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr>
              <th className={TH}>Item</th>
              {hsn && <th className={TH}>HSN/SAC</th>}
              <th className={`${TH} text-right`}>Qty</th>
              <th className={`${TH} text-right`}>Price</th>
              <th className={`${TH} text-right`}>Tax</th>
              <th className={`${TH} text-right`}>Amount</th>
            </tr>
          </thead>
          <tbody>
            {doc.items.map((i, n) => (
              <tr key={n} className="break-inside-avoid">
                <td className={`${TD} min-w-40 [overflow-wrap:anywhere] whitespace-pre-line`}>{i.description}</td>
                {hsn && <td className={TD}>{i.hsn}</td>}
                <td className={`${TD} ${NUM}`}>{i.qty}</td>
                <td className={`${TD} ${NUM}`}>{money(i.unitPaise, doc.currency)}</td>
                <td className={`${TD} ${NUM}`}>{i.taxRateBp / 100}%</td>
                <td className={`${TD} ${NUM}`}>{money(lines[n]!.amountPaise, doc.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="grid break-inside-avoid gap-6 sm:grid-cols-[1fr_18rem] print:grid-cols-[1fr_18rem]">
        <div className="text-sm">
          {doc.currency === 'INR' && <><p className="text-neutral-600">Amount in words</p><p className="font-medium">{rupeesInWords(doc.totalPaise)}</p></>}
        </div>
        <dl className="grid content-start gap-1 text-sm">
          {total(split ? 'Taxable value' : 'Subtotal', doc.subtotalPaise)}
          {split === 'intra' && <>{total('CGST', cgst)}{total('SGST/UTGST', doc.taxPaise - cgst)}</>}
          {split === 'inter' && total('IGST', doc.taxPaise)}
          {!split && doc.taxPaise > 0 && total('Tax', doc.taxPaise)}
          {total('Total', doc.totalPaise, true)}
        </dl>
      </div>

      {split && doc.taxPaise > 0 && (
        <section className="break-inside-avoid overflow-x-auto print:overflow-visible">
          <h2 className="mb-1 text-sm font-semibold">Tax by rate</h2>
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr>
                <th className={TH}>Rate</th><th className={`${TH} text-right`}>Taxable value</th>
                {split === 'intra' ? <><th className={`${TH} text-right`}>CGST</th><th className={`${TH} text-right`}>SGST/UTGST</th></> : <th className={`${TH} text-right`}>IGST</th>}
              </tr>
            </thead>
            <tbody>
              {summary.map((r) => (
                <tr key={r.taxRateBp}>
                  <td className={TD}>{r.taxRateBp / 100}%</td><td className={`${TD} ${NUM}`}>{money(r.taxablePaise, doc.currency)}</td>
                  {split === 'intra'
                    ? <><td className={`${TD} ${NUM}`}>{money(r.cgstPaise, doc.currency)} ({r.taxRateBp / 200}%)</td><td className={`${TD} ${NUM}`}>{money(r.sgstPaise, doc.currency)} ({r.taxRateBp / 200}%)</td></>
                    : <td className={`${TD} ${NUM}`}>{money(r.taxPaise, doc.currency)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </article>
  );
}
