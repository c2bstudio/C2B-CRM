import type { Metadata, Viewport } from 'next';
import { IBM_Plex_Sans } from 'next/font/google';
import { brandVars } from '@/lib/brand';
import { OWN_ORIGIN } from '@/lib/host-page';
import { pageBrand } from '@/lib/page-brand';
import { BrandProvider } from './brand-provider';
import './globals.css';

const plex = IBM_Plex_Sans({ subsets: ['latin'], variable: '--font-plex' });

export async function generateMetadata(): Promise<Metadata> {
  const { name, icon } = await pageBrand();
  return {
    ...(OWN_ORIGIN && { metadataBase: new URL(OWN_ORIGIN) }),
    title: { default: name, template: `%s · ${name}` },
    description: 'CRM, inbox and client portal for small businesses and agencies',
    applicationName: name,
    icons: icon ? { icon, apple: icon } : { icon: '/icon.svg', apple: '/apple-icon.png' },
  };
}

export async function generateViewport(): Promise<Viewport> {
  return { themeColor: (await pageBrand()).color ?? '#1d3fbb' };
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const brand = await pageBrand();
  return (
    <html lang="en" className={plex.variable} style={brandVars(brand.color)}>
      <body className="min-h-dvh font-sans antialiased"><BrandProvider brand={brand}>{children}</BrandProvider></body>
    </html>
  );
}
