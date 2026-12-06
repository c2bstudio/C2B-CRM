import type { Metadata, Viewport } from 'next';
import { Montserrat } from 'next/font/google';
import './globals.css';

const montserrat = Montserrat({ subsets: ['latin'], variable: '--font-montserrat' });

export const metadata: Metadata = {
  title: { default: 'C2B CRM', template: '%s · C2B CRM' },
  description: 'CRM, inbox and client portal for small businesses and agencies',
  applicationName: 'C2B CRM',
};

export const viewport: Viewport = { themeColor: '#d93800' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={montserrat.variable}>
      <body className="min-h-dvh font-sans antialiased">{children}</body>
    </html>
  );
}
