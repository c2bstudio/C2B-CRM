import type { Metadata } from 'next';

export const metadata: Metadata = { title: 'API and webhooks', description: 'How to connect your own tools to the CRM.' };

export default function DevelopersLayout({ children }: { children: React.ReactNode }) {
  return children;
}
