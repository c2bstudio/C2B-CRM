import type { CSSProperties } from 'react';
import { gstKind, gstSummary, GST_PLACES, inkOf, quoteTotals, rupeesInWords, textOn, type DocumentParty, type DocumentTemplate, type PrintDocument } from '@c2b/schemas';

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

interface Look {
  /** The band around the title, the title, and the labels above blocks. */
  head: string; title: string; label: string; party: string;
  th: string; td: string; total: string;
  /** Around the whole page. */
  page: string;
  /** Row numbers, and tax per line in money. */
  full?: boolean;
}
// --brand is the chosen colour, --on the text that reads on it, --ink the same colour dark enough to read on white.
const PLAIN = { head: 'border-b border-neutral-800 pb-4', title: 'text-2xl font-semibold', label: 'mb-1 text-xs font-semibold text-neutral-600', party: '',
  th: 'border-b border-neutral-800 px-2 py-2 font-semibold', td: 'border-b border-neutral-300 px-2 py-2', total: 'border-t border-neutral-800 pt-1 text-base font-semibold', page: 'gap-6' };
const LOOKS: Record<DocumentTemplate, Look> = {
  classic: { ...PLAIN, title: 'text-2xl font-semibold text-(--ink)' },
  modern: { ...PLAIN, head: 'rounded-md bg-(--brand) p-5 text-(--on)', label: 'mb-1 text-xs font-semibold text-(--ink)', th: 'border-b-2 border-(--ink) px-2 py-2 font-semibold text-(--ink)', total: 'border-t-2 border-(--ink) pt-1 text-base font-semibold text-(--ink)' },
  minimal: { ...PLAIN, head: 'pb-2', title: 'text-xl font-normal', label: 'mb-1 text-xs text-neutral-600', th: 'border-b border-neutral-300 px-2 py-2 font-normal text-neutral-600', td: 'px-2 py-2', total: 'pt-1 text-base font-semibold', page: 'gap-8' },
  bold: { ...PLAIN, head: 'border-b-4 border-(--ink) pb-4', title: 'text-4xl font-bold tracking-tight text-(--ink)', label: 'mb-1 text-sm font-bold text-(--ink)', th: 'bg-(--brand) px-2 py-2.5 font-bold text-(--on)', total: 'mt-1 bg-(--brand) px-2 py-2 text-lg font-bold text-(--on)' },
  compact: { ...PLAIN, head: 'border-b border-neutral-800 pb-2', title: 'text-lg font-semibold text-(--ink)', th: 'border-b border-neutral-800 px-1.5 py-1 font-semibold', td: 'border-b border-neutral-200 px-1.5 py-1', page: 'gap-3 text-xs [&_.text-sm]:text-xs' },
  detailed: { ...PLAIN, title: 'text-2xl font-semibold text-(--ink)', party: 'border border-neutral-400 p-3', th: 'border border-neutral-400 bg-neutral-100 px-2 py-2 font-semibold', td: 'border border-neutral-400 px-2 py-2', full: true },
};

function Party({ label, party, look }: { label: string; party: DocumentParty; look: Look }) {
  const a = party.address;
  const lines = [a.line1, a.line2, [a.city, a.postalCode].filter(Boolean).join(' '), [a.state, a.country].filter(Boolean).join(', ')].filter(Boolean);
  return (
    <section className={`min-w-0 text-sm break-words ${look.party}`}>
      <h2 className={look.label}>{label}</h2>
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

const NUM = 'text-right tabular-nums whitespace-nowrap';

function Words({ label, text, look }: { label: string; text: string; look: Look }) {
  return <section className="text-sm"><h2 className={look.label}>{label}</h2><p className="break-words whitespace-pre-line">{text}</p></section>;
}

export function DocumentView({ doc }: { doc: PrintDocument }) {
  const look = LOOKS[doc.template];
  const [TH, TD] = [`${look.th} text-left align-bottom`, `${look.td} align-top`];
  // Inside a coloured band, quieter text would not read.
  const quiet = doc.template === 'modern' ? '' : 'text-neutral-600';
  const colors = { '--brand': doc.color, '--on': textOn(doc.color), '--ink': inkOf(doc.color) } as CSSProperties;
  const invoice = doc.kind === 'invoice';
  const heading = !invoice ? 'Proposal' : doc.seller.gstin ? 'Tax invoice' : 'Invoice';
  const split = gstKind(doc);
  const { lines } = quoteTotals(doc.items);
  const summary = gstSummary(doc.items);
  const cgst = summary.reduce((t, r) => t + r.cgstPaise, 0);
  const hsn = doc.items.some((i) => i.hsn);
  const total = (label: string, paise: number, strong = false) => (
    <div className={`flex justify-between gap-4 ${strong ? look.total : ''}`}><dt>{label}</dt><dd className={NUM}>{money(paise, doc.currency)}</dd></div>
  );
  return (
    <article style={colors} className={`mx-auto grid w-full max-w-[210mm] grid-cols-1 bg-white p-4 text-neutral-900 [print-color-adjust:exact] sm:p-10 print:max-w-none print:p-0 ${look.page}`}>
      <header className={`flex flex-wrap items-start justify-between gap-4 ${look.head}`}>
        <div className="min-w-0">
          {doc.logo && (
            // On white, so a dark logo shows on a dark band too.
            // eslint-disable-next-line @next/next/no-img-element
            <img src={doc.logo} alt={doc.seller.name} className="mb-3 max-h-16 max-w-56 bg-white object-contain object-left" />
          )}
          <h1 className={look.title}>{heading}</h1>
          <p className="break-words">{doc.title}</p>
          {(doc.status === 'draft' || doc.status === 'void') && (
            <p className={`mt-2 w-fit rounded-sm border-2 border-current px-2 py-0.5 font-semibold ${quiet ? 'text-red-800' : ''}`}>{doc.status === 'void' ? 'Void: do not pay' : 'Draft: not issued'}</p>
          )}
        </div>
        <dl className="grid grid-cols-[auto_auto] gap-x-4 gap-y-1 text-sm">
          <dt className={quiet}>Number</dt><dd className="text-right font-medium">{doc.number && doc.status !== 'draft' ? doc.number : 'Not issued yet'}</dd>
          {doc.date && <><dt className={quiet}>Date</dt><dd className="text-right">{day(doc.date)}</dd></>}
          {doc.until && <><dt className={quiet}>{invoice ? 'Due' : 'Valid until'}</dt><dd className="text-right">{day(doc.until)}</dd></>}
          {invoice && doc.placeOfSupply && <><dt className={quiet}>Place of supply</dt><dd className="text-right">{place(doc.placeOfSupply)}</dd></>}
        </dl>
      </header>

      <div className="grid gap-6 sm:grid-cols-2 print:grid-cols-2">
        <Party label="From" party={doc.seller} look={look} />
        {doc.buyer && <Party label={invoice ? 'Bill to' : 'For'} party={doc.buyer} look={look} />}
      </div>

      {/* A long list runs over pages: the head repeats and no row is cut in two. */}
      <div className="overflow-x-auto print:overflow-visible">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr>
              {look.full && <th className={TH}>No.</th>}
              <th className={TH}>Item</th>
              {hsn && <th className={TH}>HSN/SAC</th>}
              <th className={`${TH} text-right`}>Qty</th>
              <th className={`${TH} text-right`}>Price</th>
              <th className={`${TH} text-right`}>Tax</th>
              {look.full && <th className={`${TH} text-right`}>Tax amount</th>}
              <th className={`${TH} text-right`}>Amount</th>
            </tr>
          </thead>
          <tbody>
            {doc.items.map((i, n) => (
              <tr key={n} className="break-inside-avoid">
                {look.full && <td className={`${TD} ${NUM}`}>{n + 1}</td>}
                <td className={`${TD} min-w-40 [overflow-wrap:anywhere] whitespace-pre-line`}>{i.description}</td>
                {hsn && <td className={TD}>{i.hsn}</td>}
                <td className={`${TD} ${NUM}`}>{i.qty}</td>
                <td className={`${TD} ${NUM}`}>{money(i.unitPaise, doc.currency)}</td>
                <td className={`${TD} ${NUM}`}>{i.taxRateBp / 100}%</td>
                {look.full && <td className={`${TD} ${NUM}`}>{money(lines[n]!.taxPaise, doc.currency)}</td>}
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
          {doc.paidPaise > 0 && doc.paidPaise < doc.totalPaise && <>{total('Paid', doc.paidPaise)}{total('Still to pay', doc.totalPaise - doc.paidPaise)}</>}
        </dl>
      </div>

      {split && doc.taxPaise > 0 && (
        <section className="break-inside-avoid overflow-x-auto print:overflow-visible">
          <h2 className={look.label}>Tax by rate</h2>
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

      {doc.payUrl && (
        <p className="text-sm"><span className={look.label}>Pay online: </span><a href={doc.payUrl} target="_blank" rel="noopener noreferrer" className="break-all underline underline-offset-4">{doc.payUrl}</a></p>
      )}

      {(doc.bank || doc.terms) && (
        <div className="grid gap-4">
          {doc.bank && <Words label="Pay to" text={doc.bank} look={look} />}
          {doc.terms && <Words label="Terms" text={doc.terms} look={look} />}
        </div>
      )}
    </article>
  );
}
