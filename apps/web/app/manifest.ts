import type { MetadataRoute } from 'next';
import { pageBrand } from '@/lib/page-brand';

/** Makes the web app installable as a PWA on phones and desktops. */
export default async function manifest(): Promise<MetadataRoute.Manifest> {
  const brand = await pageBrand();
  return {
    name: brand.name,
    short_name: brand.name,
    description: 'CRM, inbox and client portal',
    id: '/',
    start_url: '/',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: brand.color ?? '#1d3fbb',
    icons: brand.icon ? [192, 512].map((size) => ({ src: `${brand.icon}?size=${size}`, sizes: `${size}x${size}`, type: 'image/png' })) : [
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' },
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icon-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
