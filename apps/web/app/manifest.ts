import type { MetadataRoute } from 'next';

/** Makes the web app installable as a PWA on phones and desktops. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'C2B CRM',
    short_name: 'C2B CRM',
    description: 'CRM, inbox and client portal',
    id: '/',
    start_url: '/',
    display: 'standalone',
    background_color: '#f6f4ef',
    theme_color: '#d93800',
    icons: [
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' },
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icon-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
