import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Button } from '@c2b/ui/button';

export const metadata: Metadata = {
  title: { absolute: 'C2B CRM for agencies in India: from first enquiry to paid GST invoice' },
  description: 'Leads, WhatsApp and chat, proposals, projects, GST invoices and a client portal in one place. Free to start, no card needed.',
  alternates: { canonical: '/' },
  openGraph: { title: 'From first enquiry to paid invoice', description: 'The CRM for agencies and service businesses in India.', type: 'website', url: '/' },
};

/** One made-up job, the way it goes through the CRM. */
const JOB: { when: string; what: string; paper: ReactNode }[] = [
  { when: 'Monday, 10:04', what: 'An enquiry arrives', paper: <>
    <p className="font-semibold">Priya, Lotus Dental</p>
    <p className="mt-2 rounded-lg rounded-tl-none bg-secondary px-3 py-2">Hi, we need a new website before our second clinic opens. Can you help?</p>
    <p className="mt-2 text-muted-foreground">Website chat, assigned to Arun</p></> },
  { when: 'Monday, 10:09', what: 'It becomes a deal', paper: <>
    <p className="font-semibold">Website for Lotus Dental</p>
    <p className="mt-1 text-lg font-semibold tabular-nums">₹80,000</p>
    <p className="mt-2 text-muted-foreground">Call booked for Tuesday, 11:30. A task reminds Arun to prepare.</p></> },
  { when: 'Wednesday, 16:20', what: 'Priya accepts the proposal', paper: <>
    <p className="font-semibold">Proposal 14</p>
    <p className="mt-2">Design, 6 pages, contact form and training.</p>
    <p className="mt-2 font-medium text-success">Accepted from her phone</p></> },
  { when: 'Friday, 09:15', what: 'The invoice is paid', paper: <>
    <p className="font-semibold">Tax invoice 2026-27/0031</p>
    <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 tabular-nums">
      <dt>Website</dt><dd className="text-right">₹80,000</dd><dt>CGST 9%</dt><dd className="text-right">₹7,200</dd><dt>SGST 9%</dt><dd className="text-right">₹7,200</dd>
      <dt className="border-t pt-1 font-semibold">Total</dt><dd className="border-t pt-1 text-right font-semibold">₹94,400</dd>
    </dl>
    <p className="mt-2 font-medium text-success">Paid by UPI</p></> },
];

const PARTS: [title: string, text: string][] = [
  ['One inbox', 'Website chat, WhatsApp, email and SMS arrive in one list. Each conversation has one person who answers it.'],
  ['Deals and proposals', 'Move work across a board with your own stages. Send a proposal as a link and see when it is accepted.'],
  ['GST invoices', 'Numbers by financial year, CGST, SGST or IGST by state, and HSN codes. Clients pay online and the invoice closes itself.'],
  ['Projects and client portal', 'Clients see the milestones, files and invoices you share and approve work on their phone.'],
  ['Workflows', 'Call a new lead, chase an unpaid invoice, move a deal. Start from a template and try it on a real record first.'],
  ['Forms, bookings and pages', 'Put a form on any website, let people book a call, or build a page for one offer.'],
];

export default function WelcomePage() {
  return (
    <main>
      <section className="bg-brand-strong text-brand-foreground">
        <div className="mx-auto max-w-6xl px-4 pt-14 pb-10 sm:pt-20">
          <h1 className="max-w-3xl text-4xl leading-[1.05] font-bold tracking-tight text-balance sm:text-6xl">From first enquiry to paid invoice</h1>
          <p className="mt-5 max-w-xl text-lg leading-relaxed">The CRM for agencies and service businesses in India. Every message, proposal, project and GST invoice of a client in one place.</p>
          <div className="mt-7 flex flex-wrap items-center gap-3">
            <Button asChild size="lg"><Link href="/sign-up">Start free</Link></Button>
            <Button asChild size="lg" variant="outline" className="border-transparent text-foreground"><Link href="/pricing">See prices</Link></Button>
          </div>
          <p className="mt-3 text-sm">14 days of the Growth plan, no card needed. Then a free plan for as long as you like.</p>
          <ol aria-label="One job, from Monday to Friday" className="mt-14 grid gap-4 sm:grid-cols-2 lg:grid-cols-4 lg:items-end">
            {JOB.map((j) => (
              <li key={j.when} className="grid gap-2">
                <p className="text-sm"><span className="block font-semibold">{j.what}</span>{j.when}</p>
                <div className="rounded-sm bg-card p-4 text-sm text-card-foreground">{j.paper}</div>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section aria-labelledby="parts" className="mx-auto grid max-w-6xl gap-8 px-4 py-16 lg:grid-cols-[1fr_2fr]">
        <h2 id="parts" className="text-3xl font-semibold tracking-tight text-balance">What you can stop keeping in five other tools</h2>
        <dl className="grid gap-x-10 gap-y-8 sm:grid-cols-2">
          {PARTS.map(([title, text]) => <div key={title}><dt className="text-lg font-semibold">{title}</dt><dd className="mt-1 leading-relaxed text-muted-foreground">{text}</dd></div>)}
        </dl>
      </section>

      <section aria-labelledby="agencies" className="border-y bg-card">
        <div className="mx-auto grid max-w-6xl gap-6 px-4 py-16 lg:grid-cols-[1fr_2fr]">
          <h2 id="agencies" className="text-3xl font-semibold tracking-tight text-balance">Run it for your clients too</h2>
          <div className="grid max-w-2xl gap-4 leading-relaxed">
            <p>With the Agency plan each client gets a workspace of their own, set up from a copy of yours. They see your name, logo and web address.</p>
            <p>Charge them a monthly price and their usage with your markup. You see the margin on each client.</p>
          </div>
        </div>
      </section>

      <section aria-labelledby="begin" className="mx-auto grid max-w-6xl justify-items-start gap-4 px-4 py-16">
        <h2 id="begin" className="text-3xl font-semibold tracking-tight">Bring your contacts and try it on real work</h2>
        <p className="max-w-xl leading-relaxed text-muted-foreground">Import a CSV file, connect your website form and invite your team. You can export everything again at any time.</p>
        <Button asChild size="lg"><Link href="/sign-up">Start free</Link></Button>
      </section>
    </main>
  );
}
