import { ImageResponse } from 'next/og';
import { textOn } from '@/lib/brand';
import { askedBrand, notThere, PICTURE_CACHE } from '@/lib/brand-picture';

/** A square icon for tabs and home screens: the first letter on the brand's colour, as logos are rarely square. */
export async function GET(req: Request) {
  const brand = await askedBrand(req);
  if (!brand) return notThere();
  const size = new URL(req.url).searchParams.get('size') === '512' ? 512 : 192;
  const color = brand.color ?? '#141414';
  // Only letters and digits the built-in font has; anything else gets a plain tile.
  const letter = /[A-Za-z0-9]/.exec(brand.name.normalize('NFD'))?.[0].toUpperCase() ?? '';
  return new ImageResponse(
    <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', background: color, color: textOn(color), fontSize: size * 0.6 }}>{letter}</div>,
    { width: size, height: size, headers: { 'cache-control': PICTURE_CACHE } },
  );
}
