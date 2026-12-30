import { NextResponse, type NextRequest } from 'next/server';
import { namedPage } from '@c2b/schemas';
import { SIGNED_IN } from '@/lib/signed-in';
import { API_SERVER, customHost, hostPage, OWN_ORIGIN } from '@/lib/host-page';

/** All that a workspace's site domain shows: its public pages, and what those ask the API. */
const ON_SITE = /^\/(?:(?:p|f|meeting|brand)\/|manifest\.webmanifest$|api\/v1\/public-(?:pages|forms|bookings|chats)\/)/;

const nothing = (status: 404 | 503) => new NextResponse(status === 404 ? 'Nothing is connected at this address.' : 'Try again in a minute.',
  { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...(status === 503 && { 'retry-after': '30' }) } });
/** Next.js wants a whole address here, and sends one on this server out as a bare path, so the visitor stays on the domain they asked. */
const goTo = (location: string) => new NextResponse(null, { status: 307, headers: { location, 'cache-control': 'no-store' } });

/** Pages that sell our own product. */
const OURS_ONLY = /^\/(?:welcome|pricing|r|sitemap\.xml)(?:\/|$)/;

/** Decides what each domain shows: our own everything, an agency's the app in its name, a workspace's only its public pages. */
export async function proxy(req: NextRequest) {
  const headers = new Headers(req.headers);
  // Only ever ours to say.
  headers.delete('x-crm-host');
  headers.delete('x-crm-page');
  const pass = () => NextResponse.next({ request: { headers } });
  const { pathname, search } = req.nextUrl;
  // Whoever has not signed in on this device meets the website; the app is at the same address.
  const atHome = () => (pathname === '/' && !req.cookies.has(SIGNED_IN) ? NextResponse.rewrite(new URL('/welcome', req.url), { request: { headers } }) : pass());
  if (!OWN_ORIGIN) return atHome();

  const page = namedPage(pathname);
  const host = customHost(req.headers.get('host'));

  if (!host) {
    if (page) headers.set('x-crm-page', page);
    return atHome();
  }

  if (page === undefined) return nothing(404);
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
  if (OURS_ONLY.test(pathname)) return nothing(404);
  if (pathname === '/f/bot-check') return nothing(404);
  if (pathname.startsWith('/api/v1/')) return NextResponse.rewrite(new URL(pathname.slice(4) + search, API_SERVER), { request: { headers } });
  return pass();
}

export const config = { matcher: ['/((?!_next/|up$|(?:[^/]+)\\.(?:png|svg|js|html)$).*)'] };
