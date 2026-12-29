import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import type { PublicLandingPage } from '@c2b/schemas';
import { API_SERVER } from '@/lib/host-page';
import { Blocks, CountVisit } from '../blocks';

type Props = { params: Promise<{ id: string }> };

/** One look at a page serves everyone for this long. The API sees all visitors as this server, so without it a crowd would use up the limit they share. */
const SHARED_MS = 5000;
const looks = new Map<string, Promise<PublicLandingPage | null>>();

async function look(id: string): Promise<PublicLandingPage | null> {
  const res = await fetch(`${API_SERVER}/v1/public-pages/${id}`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new Error(`Landing page answered ${res.status}`);
  return res.json() as Promise<PublicLandingPage>;
}

/** Read here, on the server, so the words are in the page at once and search engines see them. */
const load = cache(async (asked: string): Promise<PublicLandingPage> => {
  const id = asked.toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  let shared = looks.get(id);
  if (!shared) {
    shared = look(id);
    looks.set(id, shared);
    const forget = () => { looks.delete(id); };
    shared.then(() => setTimeout(forget, SHARED_MS).unref(), forget); // a failed look is not kept
  }
  return (await shared) ?? notFound();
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
