import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import type { PublicLandingPage } from '@c2b/schemas';
import { API_URL } from '@/lib/api';
import { Blocks, CountVisit } from '../blocks';

type Props = { params: Promise<{ id: string }> };

/** Read here, on the server, so the words are in the page at once and search engines see them. */
const load = cache(async (id: string): Promise<PublicLandingPage> => {
  const res = await fetch(`${API_URL}/v1/public-pages/${encodeURIComponent(id)}`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
  if (res.status === 404 || res.status === 400) notFound();
  if (!res.ok) throw new Error(`Landing page answered ${res.status}`);
  return res.json() as Promise<PublicLandingPage>;
});

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const page = await load((await params).id);
  return { title: { absolute: page.title }, description: page.description || undefined, openGraph: { title: page.title, description: page.description || undefined, siteName: page.businessName } };
}

/** /p/:id, a workspace's published landing page. */
export default async function LandingPage({ params }: Props) {
  const page = await load((await params).id);
  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-10 sm:py-16">
      <p className="mb-6 text-sm font-medium text-muted-foreground">{page.businessName}</p>
      <Blocks blocks={page.blocks} />
      <CountVisit id={page.id} />
    </main>
  );
}
