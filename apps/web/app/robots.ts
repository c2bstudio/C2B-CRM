import type { MetadataRoute } from 'next';
import { OWN_ORIGIN } from '@/lib/host-page';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: '*', allow: '/', disallow: ['/share', '/portal/', '/print/', '/r/', '/meeting/', '/invite', '/settings/'] },
    ...(OWN_ORIGIN && { sitemap: `${OWN_ORIGIN}/sitemap.xml` }),
  };
}
