import type { MetadataRoute } from 'next';
import { OWN_ORIGIN } from '@/lib/host-page';
import { pageBrand } from '@/lib/page-brand';

export default async function robots(): Promise<MetadataRoute.Robots> {
  // At a customer's own domain it says nothing of ours.
  const { custom } = await pageBrand();
  return {
    rules: { userAgent: '*', allow: '/', disallow: ['/share', '/portal/', '/print/', '/r/', '/meeting/', '/invite', '/settings/'] },
    ...(OWN_ORIGIN && !custom && { sitemap: `${OWN_ORIGIN}/sitemap.xml` }),
  };
}
