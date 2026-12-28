import { notFound } from 'next/navigation';
import { hostPage } from '@/lib/host-page';
import { Relay } from './relay';

/** Cloudflare's check only runs on our own domain, so a page at a customer's domain shows it from here, in a frame. */
export default async function BotCheckPage({ searchParams }: { searchParams: Promise<{ host?: string | string[] }> }) {
  const { host } = await searchParams;
  if (typeof host !== 'string' || !(await hostPage(host, null).catch(() => null))) notFound();
  return <Relay to={`https://${host}`} />;
}
