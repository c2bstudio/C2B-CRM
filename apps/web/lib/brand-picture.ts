import type { Brand } from '@c2b/schemas';
import { customHost, hostPage } from './host-page';

/** The brand a picture is asked for: of this domain, or at our own address of the page or workspace named. */
export async function askedBrand(req: Request): Promise<Brand | null> {
  const page = new URL(req.url).searchParams.get('page');
  const host = customHost(req.headers.get('host'));
  if (!host && !/^(?:p|f|f\/meet|f\/chat|portal|meeting)\/[0-9a-f-]{36}$/i.test(page ?? '')) return null;
  return (await hostPage(host, host ? null : page!.toLowerCase()).catch(() => null))?.brand ?? null;
}
export const notThere = () => new Response(null, { status: 404 });
/** Long enough to spare us, short enough for a new logo to show soon. */
export const PICTURE_CACHE = 'public, max-age=300';
