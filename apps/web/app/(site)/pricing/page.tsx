import type { Metadata } from 'next';
import Link from 'next/link';
import { connection } from 'next/server';
import type { Plan } from '@c2b/schemas';
import { API_SERVER } from '@/lib/host-page';
import { Plans } from './plans';

export const metadata: Metadata = {
  title: 'Pricing', description: 'Free to start. Paid plans by the month or by the year, with GST included.', alternates: { canonical: '/pricing' },
};

/** The plans as the API sells them, looked up again every ten minutes. */
async function readPlans(): Promise<Plan[] | null> {
  await connection(); // not while the site is being built: there is no API then
  try {
    const res = await fetch(`${API_SERVER}/v1/plans`, { next: { revalidate: 600 }, signal: AbortSignal.timeout(5000) });
    return res.ok ? ((await res.json()) as Plan[]) : null;
  } catch { return null; }
}

const QUESTIONS: [string, string][] = [
  ['Do I need a card to start?', 'No. A new account tries the Growth plan for 14 days. After that it is on the Free plan until you choose another.'],
  ['What costs extra?', 'SMS and the assistant are paid for each use from a wallet you top up. You can set a limit for the month. WhatsApp messages are charged by Meta to your own account.'],
  ['Can I change or cancel later?', 'Yes, in the settings, at any time. A larger plan starts at once. If you cancel, you keep the plan until the end of the period you paid for.'],
  ['What happens to my data on the Free plan?', 'It stays. If you have more contacts than the plan allows, you can see and export them all, but not add new ones.'],
];

export default async function PricingPage() {
  const plans = await readPlans();
  return (
    <main className="mx-auto grid max-w-6xl gap-14 px-4 py-14">
      <header><h1 className="text-4xl font-bold tracking-tight sm:text-5xl">Pricing</h1><p className="mt-3 max-w-xl text-lg text-muted-foreground">Prices are for the whole workspace, not per person, and include GST.</p></header>
      {plans?.length ? <Plans plans={plans} /> : <p role="alert">The prices cannot be shown right now. Reload the page in a minute.</p>}
      <section aria-labelledby="questions" className="grid gap-8 border-t pt-12 lg:grid-cols-[1fr_2fr]">
        <h2 id="questions" className="text-2xl font-semibold">Before you choose</h2>
        <dl className="grid gap-6">{QUESTIONS.map(([q, a]) => <div key={q} className="max-w-2xl"><dt className="font-semibold">{q}</dt><dd className="mt-1 leading-relaxed text-muted-foreground">{a}</dd></div>)}
          <div><dt className="font-semibold">Something else?</dt><dd className="mt-1"><Link href="/guide" className="underline decoration-brand underline-offset-4">Read the help centre</Link></dd></div></dl>
      </section>
    </main>
  );
}
