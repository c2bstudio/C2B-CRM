import { NextResponse, type NextRequest } from 'next/server';
import { API_SERVER, customHost, hostPage, OWN_ORIGIN } from '@/lib/host-page';

/** Pages with the id of a workspace's own thing in their address. */
const WITH_ID = /^\/((?:p|f|f\/meet|f\/chat|portal|meeting)\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\/|$)/i;
/** All that a workspace's site domain shows: its public pages, and what those ask the API. */
const ON_SITE = /^\/(?:(?:p|f|meeting|brand)\/|manifest\.webmanifest$|api\/v1\/public-(?:pages|forms|bookings|chats)\/)/;

const nothing = (status: 404 | 503) => new NextResponse(status === 404 ? 'Nothing is connected at this address.' : 'Try again in a minute.',
  { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...(status === 503 && { 'retry-after': '30' }) } });
const goTo = (location: string) => new NextResponse(null, { status: 307, headers: { location, 'cache-control': 'no-store' } });

/** Decides what each domain shows: our own everything, an agency's the app in its name, a workspace's only its public pages. */
export async function proxy(req: NextRequest) {
  const headers = new Headers(req.headers);
  // Only ever ours to say.
  headers.delete('x-crm-host');
  headers.delete('x-crm-page');
  const pass = () => NextResponse.next({ request: { headers } });
  if (!OWN_ORIGIN) return pass();

  const { pathname, search } = req.nextUrl;
  const page = WITH_ID.exec(pathname)?.[1]?.toLowerCase() ?? null;
  const host = customHost(req.headers.get('host'));

  if (!host) {
    if (page) headers.set('x-crm-page', page);
    return pass();
  }

  let said;
  try { said = await hostPage(host, page); } catch { return nothing(503); }
  if (!said || !said.shows) return nothing(404);
  headers.set('x-crm-host', host);
  if (page) headers.set('x-crm-page', page);

  if (said.kind === 'site') {
    if (pathname === '/') {
      if (!said.home) return nothing(404);
      return NextResponse.rewrite(new URL(`/p/${said.home}${search}`, req.url), { request: { headers } });
    }
    if (!ON_SITE.test(pathname)) return nothing(404);
  }
  // Someone signing up there would get a workspace of ours, not of the agency.
  if (pathname === '/sign-up') return goTo(new URL('/sign-in', req.url).href);
  if (pathname === '/f/bot-check') return nothing(404);
  if (pathname.startsWith('/api/v1/')) return NextResponse.rewrite(new URL(pathname.slice(4) + search, API_SERVER), { request: { headers } });
  return pass();
}

export const config = { matcher: ['/((?!_next/|up$|(?:[^/]+)\\.(?:png|svg|js|html)$).*)'] };
