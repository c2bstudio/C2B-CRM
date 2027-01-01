import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Check, Circle, MessageCircle } from 'lucide-react';
import { Button } from '@c2b/ui/button';
import { formatMoney } from '@/lib/money';

const inr = (paise: number) => formatMoney(paise, 'INR', 'en-IN').replace(/\.00$/, '');

export const metadata: Metadata = {
  title: { absolute: 'C2B CRM for agencies in India: from first enquiry to paid GST invoice' },
  description: 'Leads, WhatsApp follow-ups, proposals, signed contracts, projects, GST invoices and a client portal in one place. Free to start, no card needed.',
  alternates: { canonical: '/' },
  openGraph: { title: 'From first enquiry to paid invoice', description: 'The CRM for agencies and service businesses in India.', type: 'website', url: '/' },
};

const Tick = ({ children }: { children: ReactNode }) => <p className="mt-3 flex items-center gap-1.5 font-medium text-success"><Check className="size-4 shrink-0" aria-hidden /> {children}</p>;
/** A picture of a button inside a drawing: nothing to press here. */
const Pressed = ({ children }: { children: ReactNode }) => <span className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 font-medium text-primary-foreground">{children}</span>;
const Task = ({ done, children }: { done?: boolean; children: ReactNode }) => (
  <li className="flex items-center gap-2">{done ? <Check className="size-4 shrink-0 text-success" aria-hidden /> : <Circle className="size-4 shrink-0 text-muted-foreground" aria-hidden />}<span>{children}<span className="sr-only">{done ? ', done' : ', open'}</span></span></li>
);

/** One made-up client, the way the work goes through the CRM. The steps are those of the progress line on a client's page. */
const STEPS: { id: string; step: string; when: string; title: string; text: string; paper: ReactNode }[] = [
  { id: 'enquiry', step: 'Lead', when: 'Monday, 10:04', title: 'Priya asks for a website', text: 'Her enquiry lands on your leads board, whether it came from your website form, a booked call or a Google Sheet. Press Follow up and WhatsApp opens with the first message written. Instagram, LinkedIn, email and phone are one press further.', paper: <>
    <p className="font-semibold">Priya, Lotus Dental</p>
    <p className="mt-2 rounded-lg rounded-tl-none bg-secondary px-3 py-2">Hi, we need a new website before our second clinic opens. Can you help?</p>
    <Pressed><MessageCircle className="size-4" aria-hidden /> Follow up</Pressed></> },
  { id: 'quote', step: 'Quote', when: 'Monday, 15:30', title: 'She gets a price the same day', text: 'Describe the work in a sentence and the assistant drafts the items. It uses your prices and leaves a gap where it has none. You check it, send the link, and see when she says yes.', paper: <>
    <p className="font-semibold">Proposal P-0014</p>
    <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 tabular-nums">
      <dt>Design, 6 pages</dt><dd className="text-right">{inr(6_000_000)}</dd><dt>Appointment form</dt><dd className="text-right">{inr(1_200_000)}</dd><dt>Training, half a day</dt><dd className="text-right">{inr(800_000)}</dd>
      <dt className="border-t pt-1 font-semibold">Before tax</dt><dd className="border-t pt-1 text-right font-semibold">{inr(8_000_000)}</dd>
    </dl>
    <Tick>Accepted from her phone</Tick></> },
  { id: 'contract', step: 'Contract', when: 'Tuesday, 11:20', title: 'You agree on paper, without paper', text: 'The contract fills itself in from the accepted proposal, in your own wording. She reads it, types her name and signs. From then on nobody can change a word of it, you included.', paper: <>
    <p className="font-semibold">Contract C-0009</p>
    <p className="mt-2 text-muted-foreground">This agreement is between Studio Marigold and Lotus Dental.</p>
    <p className="mt-4 w-fit border-b border-foreground pr-8 pb-1 text-lg font-semibold">Priya Raman</p>
    <Tick>Signed Tuesday, 11:20</Tick></> },
  { id: 'project', step: 'Project', when: 'Three weeks', title: 'Everyone knows what is next', text: 'Milestones and tasks, each with one person and a date. What is late shows up on your home page in the morning, not in a call from the client.', paper: <>
    <p className="font-semibold">Lotus Dental website</p>
    <div className="mt-3 h-2 overflow-hidden rounded-sm bg-secondary"><div className="h-full w-2/3 bg-success" /></div>
    <ul className="mt-3 grid gap-1.5"><Task done>Design approved</Task><Task done>Six pages built</Task><Task>Appointment form, Arun, Friday</Task></ul></> },
  { id: 'portal', step: 'Portal', when: 'Any evening', title: 'Priya looks it up herself', text: 'Her own login shows the progress, the files and the papers you share with her. She approves a milestone or writes what should change, and you get a task about it.', paper: <>
    <p className="font-semibold">Hello, Priya</p>
    <p className="mt-2">Six pages built</p>
    <p className="text-muted-foreground">Please look at the new pages and tell us if they are right.</p>
    <Tick>Approved by Priya</Tick></> },
  { id: 'invoice', step: 'Invoice', when: 'Friday, 09:15', title: 'The invoice is right the first time', text: 'Made from the proposal, with the next number of the financial year, HSN codes, and CGST and SGST or IGST by state.', paper: <>
    <p className="font-semibold">Tax invoice INV/26-27/0031</p>
    <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 tabular-nums">
      <dt>Website</dt><dd className="text-right">₹80,000</dd><dt>CGST 9%</dt><dd className="text-right">₹7,200</dd><dt>SGST 9%</dt><dd className="text-right">₹7,200</dd>
      <dt className="border-t pt-1 font-semibold">Total</dt><dd className="border-t pt-1 text-right font-semibold">₹94,400</dd>
    </dl></> },
  { id: 'payment', step: 'Payment', when: 'Friday, 09:41', title: 'She pays, and you are done', text: 'The invoice carries a payment link from your own Razorpay account. When the money is in, the invoice marks itself as paid. If it is late, a workflow can remind her.', paper: <>
    <p className="text-2xl font-semibold tabular-nums">₹94,400</p>
    <Tick>Paid by UPI, 26 minutes after it was sent</Tick></> },
];

const PARTS: [title: string, text: string][] = [
  ['One inbox', 'Website chat, WhatsApp, email and SMS arrive in one list. Each conversation has one person who answers it.'],
  ['Workflows', 'Call a new lead, chase an unpaid invoice, move a deal. Start from a template and try it on a real record first.'],
  ['Forms, bookings and pages', 'Put a form on any website, let people book a call, or build a page for one offer.'],
  ['Campaigns', 'Write to a group of contacts by email, WhatsApp or SMS. Everyone can opt out, and a report shows what was sent, skipped or failed.'],
];

export default function WelcomePage() {
  return (
    <main>
      <section className="bg-brand-strong text-brand-foreground">
        <div className="mx-auto max-w-6xl px-4 pt-14 pb-10 sm:pt-20">
          <h1 className="max-w-3xl text-4xl leading-[1.05] font-bold tracking-tight text-balance sm:text-6xl">From first enquiry to paid invoice</h1>
          <p className="mt-5 max-w-xl text-lg leading-relaxed">The CRM for agencies and service businesses in India. Every message, proposal, contract, project and GST invoice of a client in one place.</p>
          <div className="mt-7 flex flex-wrap items-center gap-3">
            <Button asChild size="lg" variant="outline" className="border-transparent text-foreground"><Link href="/sign-up">Start free</Link></Button>
            <Button asChild size="lg" variant="outline" className="border-brand-foreground/60 bg-transparent text-brand-foreground hover:bg-brand-foreground/10 hover:text-brand-foreground"><Link href="/pricing">See prices</Link></Button>
          </div>
          <p className="mt-3 text-sm">14 days of the Growth plan, no card needed. Then a free plan for as long as you like.</p>
          <nav aria-label="One client, step by step" className="mt-14">
            <ol className="grid grid-cols-2 gap-x-4 gap-y-3 sm:flex">
              {STEPS.map((x, i) => (
                <li key={x.id} className="relative sm:flex-1">
                  {i < STEPS.length - 1 && <span aria-hidden className="absolute top-3.5 left-7 hidden h-0.5 w-[calc(100%-1.75rem)] bg-brand-foreground/50 sm:block" />}
                  <a href={`#${x.id}`} className="flex items-center gap-2 font-semibold underline-offset-4 hover:underline sm:grid sm:justify-items-start">
                    <span aria-hidden className="relative grid size-7 shrink-0 place-items-center rounded-md bg-brand-foreground text-sm text-brand-strong">{i + 1}</span>{x.step}
                  </a>
                </li>
              ))}
            </ol>
          </nav>
        </div>
      </section>

      <section aria-labelledby="story" className="mx-auto max-w-6xl px-4 py-16">
        <h2 id="story" className="text-3xl font-semibold tracking-tight text-balance">Follow one client through it</h2>
        <p className="mt-3 max-w-xl leading-relaxed text-muted-foreground">Priya runs a dental clinic, you run a studio. Both are made up for this page; the steps are the ones you get.</p>
        <ol className="mt-12">
          {STEPS.map((x, i) => (
            <li key={x.id} id={x.id} className="relative grid scroll-mt-20 gap-x-8 gap-y-5 pb-14 pl-12 last:pb-0 md:grid-cols-[minmax(0,1fr)_minmax(0,24rem)] md:pl-16">
              {i < STEPS.length - 1 && <span aria-hidden className="absolute top-8 bottom-0 left-4 w-0.5 -translate-x-1/2 bg-success" />}
              <span aria-hidden className="absolute top-0 left-0 grid size-8 place-items-center rounded-md bg-success text-white"><Check className="size-4" /></span>
              <div className="min-w-0">
                <p className="text-sm text-muted-foreground">{x.when}</p>
                <h3 className="mt-1 text-xl font-semibold text-balance sm:text-2xl">{x.title}</h3>
                <p className="mt-2 max-w-prose leading-relaxed text-muted-foreground">{x.text}</p>
              </div>
              <div className="h-fit min-w-0 rounded-sm border bg-card p-5 text-sm text-card-foreground">{x.paper}</div>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="parts" className="border-t"><div className="mx-auto grid max-w-6xl gap-8 px-4 py-16 lg:grid-cols-[1fr_2fr]">
        <h2 id="parts" className="text-3xl font-semibold tracking-tight text-balance">And around it</h2>
        <dl className="grid gap-x-10 gap-y-8 sm:grid-cols-2">
          {PARTS.map(([title, text]) => <div key={title}><dt className="text-lg font-semibold">{title}</dt><dd className="mt-1 leading-relaxed text-muted-foreground">{text}</dd></div>)}
        </dl></div>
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
