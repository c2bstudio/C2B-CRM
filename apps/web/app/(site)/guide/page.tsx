import type { Metadata } from 'next';
import Link from 'next/link';
import { TOPICS } from '@/lib/guide';

export const metadata: Metadata = { title: 'Help centre', description: 'How to set up the CRM and do the everyday work in it.', alternates: { canonical: '/guide' } };

/** /guide, public, so people can read it before they sign up. */
export default function GuidePage() {
  return (
    <main className="mx-auto grid max-w-5xl gap-10 px-4 py-12">
      <header><h1 className="text-3xl font-semibold">Help centre</h1><p className="mt-2 text-muted-foreground">How to set up the CRM and do the everyday work in it.</p></header>
      <div className="grid gap-10 md:grid-cols-2">
        {[...new Set(TOPICS.map((t) => t.group))].map((group) => (
          <section key={group} aria-label={group} className="grid content-start gap-4">
            <h2 className="border-b pb-2 text-lg font-semibold">{group}</h2>
            <ul className="grid gap-4">
              {TOPICS.filter((t) => t.group === group).map((t) => (
                <li key={t.id}><Link href={`/guide/${t.id}`} className="font-medium underline decoration-brand underline-offset-4">{t.title}</Link><p className="mt-1 text-sm text-muted-foreground">{t.intro}</p></li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <p className="text-sm text-muted-foreground">Something missing? Signed in, choose Help and feedback from the account menu.</p>
    </main>
  );
}
