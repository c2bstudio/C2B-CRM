import type { HostPage } from '@c2b/schemas';

/** Our own address. Without it this build knows no other domains, and shows no brand but ours before sign-in. */
export const OWN_ORIGIN = process.env.NEXT_PUBLIC_WEB_ORIGIN ? new URL(process.env.NEXT_PUBLIC_WEB_ORIGIN).origin : null;
/** Where this server reaches the API: inside the same network, so the visitor's own IP address stays in the request. */
export const API_SERVER = (process.env.API_INTERNAL_URL || process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000').replace(/\/+$/, '');

/** A customer's domain, or null at our own address. */
export function customHost(header: string | null): string | null {
  const host = (header ?? '').toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  return !OWN_ORIGIN || host === new URL(OWN_ORIGIN).hostname ? null : host || 'none';
}

const FRESH = 60_000;
const known = new Map<string, { at: number; said: HostPage | null }>();
const asking = new Map<string, Promise<HostPage | null>>();

/** Whose page this is and whether it belongs at this address; null for a domain that is not connected. Remembered for a minute. */
export async function hostPage(host: string | null, page: string | null): Promise<HostPage | null> {
  if (host && !/^[a-z0-9.-]{3,190}$/.test(host)) return null;
  const key = `${host ?? ''} ${page ?? ''}`;
  const had = known.get(key);
  if (had && Date.now() - had.at < FRESH) return had.said;
  let work = asking.get(key);
  if (!work) {
    work = ask(host, page).then((said) => {
      known.delete(key);
      if (known.size >= 1000) known.delete(known.keys().next().value!);
      known.set(key, { at: Date.now(), said });
      return said;
    }).finally(() => asking.delete(key));
    asking.set(key, work);
  }
  // While the API restarts, what it said last still holds.
  return had ? work.catch(() => had.said) : work;
}

async function ask(host: string | null, page: string | null): Promise<HostPage | null> {
  const q = new URLSearchParams({ ...(host && { host }), ...(page && { page }) });
  const res = await fetch(`${API_SERVER}/v1/hosts/open?${q}`, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new Error(`The API answered ${res.status} about a domain`);
  return res.json() as Promise<HostPage>;
}
