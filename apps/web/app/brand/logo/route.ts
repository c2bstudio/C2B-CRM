import { askedBrand, notThere, PICTURE_CACHE } from '@/lib/brand-picture';

/** An agency's logo, as it was uploaded. */
export async function GET(req: Request) {
  const logo = (await askedBrand(req))?.logo;
  if (!logo) return notThere();
  return new Response(Buffer.from(logo.slice(logo.indexOf(',') + 1), 'base64'), { headers: { 'content-type': 'image/png', 'cache-control': PICTURE_CACHE } });
}
