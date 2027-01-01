import type { Metadata } from 'next';
import Link from 'next/link';
import type { ComponentType } from 'react';
import {
  BadgeIndianRupee, Blocks, Briefcase, CalendarClock, CalendarSync, CreditCard, FileText, ListPlus, Mail, MessageCircle, MessageSquareText, PanelsTopLeft, PlugZap, Sheet, ShieldCheck,
  Smartphone, Sparkles, SquareKanban, Tags, TextCursorInput, UserRound, Users, Webhook, type LucideProps,
} from 'lucide-react';
import { Card, CardHeader, CardTitle } from '@c2b/ui/card';

export const metadata: Metadata = { title: 'Settings' };

type Item = [page: string, label: string, what: string, icon: ComponentType<LucideProps>];
const GROUPS: [string, Item[]][] = [
  ['You and your business', [
    ['profile', 'Profile', 'Your name, job title and phone', UserRound],
    ['security', 'Security', 'Password, passkeys and two-factor sign-in', ShieldCheck],
    ['business', 'Business', 'Legal name, address and GST', Briefcase],
    ['members', 'Team', 'Who can sign in, and what they may do', Users],
    ['billing', 'Plan and billing', 'Your plan and what you pay', BadgeIndianRupee],
  ]],
  ['Sales set-up', [
    ['setup', 'Starter sets', 'Ready-made set-ups for your kind of work', Blocks],
    ['pipelines', 'Pipelines', 'The stages your deals go through', SquareKanban],
    ['fields', 'Custom fields', 'More to fill in on your records', ListPlus],
    ['tags', 'Tags', 'Group contacts, companies and leads', Tags],
  ]],
  ['Money and papers', [
    ['documents', 'Documents', 'How proposals and invoices look', FileText],
    ['payments', 'Online payments', 'Let clients pay by link', CreditCard],
  ]],
  ['Your website', [
    ['forms', 'Forms', 'Turn visitors into leads', TextCursorInput],
    ['pages', 'Landing pages', 'Simple pages for an offer', PanelsTopLeft],
    ['booking', 'Booking pages', 'Let people pick a time', CalendarClock],
    ['chat', 'Website chat', 'Talk to visitors on your site', MessageCircle],
  ]],
  ['Messages', [
    ['mail', 'Inbox email', 'Email in and out of the inbox', Mail],
    ['whatsapp', 'WhatsApp', 'Your number and templates', MessageSquareText],
    ['sms', 'SMS', 'Text messages', Smartphone],
    ['ai', 'Assistant', 'Help with writing and answers', Sparkles],
  ]],
  ['Connections', [
    ['google', 'Google account', 'Your calendar and mail', CalendarSync],
    ['intake', 'Lead intake', 'Leads from other tools', PlugZap],
    ['sheet', 'Google Sheet', 'Leads from a sheet', Sheet],
    ['api', 'API and webhooks', 'Keys for other software', Webhook],
  ]],
];

export default function SettingsPage() {
  return (
    <div className="grid gap-4">
      <header><h1>Settings</h1></header>
      <div className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
        {GROUPS.map(([group, items]) => (
          <Card key={group} className="gap-0 pb-0">
            <CardHeader><CardTitle>{group}</CardTitle></CardHeader>
            <ul className="divide-y">
              {items.map(([page, label, what, Icon]) => (
                <li key={page}>
                  <Link href={`/settings/${page}`} className="flex items-center gap-3 px-4 py-2.5 hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                    <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="grid min-w-0 text-sm"><span className="font-semibold">{label}</span><span className="text-muted-foreground">{what}</span></span>
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
        ))}
      </div>
    </div>
  );
}
