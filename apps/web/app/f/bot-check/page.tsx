import { notFound } from 'next/navigation';
import { hostPage, OWN_ORIGIN } from '@/lib/host-page';
import { Relay } from './relay';

/** Cloudflare's check only runs on our own domain, so a page at a customer's domain shows it from here, in a frame. */
export default async function BotCheckPage({ searchParams }: { searchParams: Promise<{ at?: string | string[] }> }) {
  const { at } = await searchParams;
  const url = typeof at === 'string' && URL.canParse(at) ? new URL(at) : null;
  // Only a computer someone develops on goes without https, and then our own address does too.
  if (!url || (url.protocol !== 'https:' && url.protocol !== (OWN_ORIGIN && new URL(OWN_ORIGIN).protocol))) notFound();
  if (!(await hostPage(url.hostname, null).catch(() => null))) notFound();
  return <Relay to={url.origin} />;
}
