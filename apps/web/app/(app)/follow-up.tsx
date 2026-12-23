'use client';

import type { ReactNode, SVGProps } from 'react';
import { ChevronDown, Mail, Phone } from 'lucide-react';
import type { FollowUpChannel } from '@c2b/schemas';
import { Button } from '@c2b/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@c2b/ui/dropdown-menu';

const Line = (p: SVGProps<SVGSVGElement>) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden className="size-4" {...p} />;
// Lucide has no icons for these three.
const WhatsApp = () => <Line><path d="M3 21l1.6-4.8A9 9 0 1 1 8 19.6L3 21z" /><path d="M9 8.5c0 3.5 3 6.5 6.5 6.5l1-2-2.2-1-1 1a5 5 0 0 1-2.3-2.3l1-1-1-2.2-2 1z" /></Line>;
const Instagram = () => <Line><rect x="3" y="3" width="18" height="18" rx="5" /><circle cx="12" cy="12" r="4" /><path d="M17.5 6.5h.01" /></Line>;
const LinkedIn = () => <Line><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M8 11v5M8 8h.01M12 16v-5M12 13.5a2.5 2.5 0 0 1 5 0V16" /></Line>;

export const CHANNEL: Record<FollowUpChannel, { label: string; icon: ReactNode }> = {
  whatsapp: { label: 'WhatsApp', icon: <WhatsApp /> },
  instagram: { label: 'Instagram', icon: <Instagram /> },
  linkedin: { label: 'LinkedIn', icon: <LinkedIn /> },
  email: { label: 'Email', icon: <Mail /> },
  phone: { label: 'Call', icon: <Phone /> },
};

interface Reachable { phone: string | null; instagram: string | null; linkedin: string | null; email: string | null; source: string | null }

/** Every way to reach them that we have details for, the one they came from first. */
export function waysToReach(who: Reachable, message: string): { channel: FollowUpChannel; href: string }[] {
  const ways: [FollowUpChannel, string | null][] = [
    ['whatsapp', who.phone && `https://wa.me/${who.phone.replace(/\D/g, '')}?text=${encodeURIComponent(message)}`],
    ['instagram', who.instagram && `https://www.instagram.com/${who.instagram}/`],
    ['linkedin', who.linkedin && `https://www.linkedin.com/${who.linkedin}/`],
    ['email', who.email && `mailto:${encodeURIComponent(who.email)}?body=${encodeURIComponent(message)}`],
    ['phone', who.phone && `tel:${who.phone}`],
  ];
  const from = who.source?.trim().toLowerCase();
  return ways.flatMap(([channel, href]) => (href ? [{ channel, href }] : [])).sort((a, b) => Number(b.channel === from) - Number(a.channel === from));
}

/**
 * Opens their chat, profile, email or a call, and says so through onFollowUp.
 * Instagram and LinkedIn take no message in a link, so it is copied to paste there.
 */
export function FollowUpButton({ who, name, message, disabled, onFollowUp }: {
  who: Reachable; name: string; message: string; disabled?: boolean; onFollowUp: (channel: FollowUpChannel, copied: Promise<boolean>) => void;
}) {
  const ways = waysToReach(who, message);
  const [first] = ways;
  if (!first) return null;
  const open = ({ channel }: { channel: FollowUpChannel }) => {
    const paste = channel === 'instagram' || channel === 'linkedin';
    // Told at once, so the page can lock its form before the copy is done.
    onFollowUp(channel, paste && navigator.clipboard ? navigator.clipboard.writeText(message).then(() => true, () => false) : Promise.resolve(false));
  };
  const link = (w: (typeof ways)[number]) => ({ href: w.href, ...(w.href.startsWith('https:') && { target: '_blank', rel: 'noopener noreferrer' }) });
  if (disabled) return <Button size="sm" variant="outline" disabled>{CHANNEL[first.channel].icon} Follow up</Button>;
  return (
    <span className="inline-flex">
      <Button size="sm" variant="outline" asChild className={ways.length > 1 ? 'rounded-r-none' : ''}>
        <a {...link(first)} onClick={() => open(first)} aria-label={`Follow up with ${name}: ${CHANNEL[first.channel].label}`}>{CHANNEL[first.channel].icon} Follow up</a>
      </Button>
      {ways.length > 1 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" className="rounded-l-none border-l-0 px-1.5" aria-label={`Other ways to follow up with ${name}`}><ChevronDown /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>Follow up on</DropdownMenuLabel>
            {ways.map((w) => (
              <DropdownMenuItem key={w.channel} asChild onSelect={() => open(w)}><a {...link(w)}>{CHANNEL[w.channel].icon} {CHANNEL[w.channel].label}</a></DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </span>
  );
}

/** What a first message says; the person sending it can change it before it goes. */
export function firstMessage(name: string, me: { user: { name: string }; workspace: { name: string } }, about?: string): string {
  return `Hi ${name.split(/\s+/)[0]}, this is ${me.user.name} from ${me.workspace.name}. Thank you for your enquiry${about ? ` about ${about.slice(0, 200)}` : ''}. When is a good time to talk?`;
}
