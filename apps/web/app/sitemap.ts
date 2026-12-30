import type { MetadataRoute } from 'next';
import { TOPICS } from '@/lib/guide';
import { OWN_ORIGIN } from '@/lib/host-page';

export default function sitemap(): MetadataRoute.Sitemap {
  return OWN_ORIGIN ? ['/', '/pricing', '/guide', ...TOPICS.map((t) => `/guide/${t.id}`), '/changelog', '/developers'].map((path) => ({ url: `${OWN_ORIGIN}${path}` })) : [];
}
