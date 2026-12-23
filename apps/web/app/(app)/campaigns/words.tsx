import type { CampaignPauseReason, CampaignSkip, CampaignStatus, CampaignStep, CampaignSummary } from '@c2b/schemas';
import { Badge } from '@c2b/ui/badge';

export const CHANNEL: Record<CampaignStep['channel'], string> = { email: 'Email', whatsapp: 'WhatsApp', sms: 'SMS' };
export const SKIP: Record<CampaignSkip, string> = {
  no_address: 'no address or number for it', no_consent: 'not agreed to it', same_address: 'the same address got it already', blank: 'nothing to put in a blank', bounced: 'the email address does not work',
};
export const PAUSED: Record<CampaignPauseReason, { text: string; href?: string; link?: string }> = {
  person: { text: 'Someone on your team paused it.' },
  wallet_empty: { text: 'The wallet is empty. Top it up, then go on.', href: '/settings/billing', link: 'Plan and billing' },
  wallet_capped: { text: 'The spending limit of this month is reached. Raise it or wait for next month.', href: '/settings/billing', link: 'Plan and billing' },
  segment: { text: 'The segment was deleted or uses something that no longer exists.', href: '/contacts/segments', link: 'Segments' },
  channel: { text: 'A message cannot be sent now: the channel is not set up, or its template is gone. Look in Settings.' },
  sender: { text: 'Whoever started it left the team or is no longer an admin. Go on, and it is sent in your name.' },
  confirm_email: { text: 'The owner has to confirm their own email address first.' },
};
const STATUS: Record<CampaignStatus, [string, 'success' | 'outline' | 'secondary']> = {
  draft: ['Draft', 'outline'], scheduled: ['Scheduled', 'secondary'], running: ['Going out', 'success'], paused: ['Paused', 'outline'], done: ['Done', 'secondary'], stopped: ['Stopped', 'outline'],
};
export const StatusBadge = ({ status }: { status: CampaignStatus }) => <Badge variant={STATUS[status][1]}>{STATUS[status][0]}</Badge>;
export const when = (at: string) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const people = (n: number) => (n === 1 ? '1 person' : `${n.toLocaleString()} people`);
/** What there is to say about it in one line. */
export const about = (c: CampaignSummary) => [
  c.segment.name, c.length === 1 ? '1 message' : `${c.length} messages`,
  c.status === 'scheduled' && c.startsAt && (new Date(c.startsAt).getTime() > Date.now() ? `starts ${when(c.startsAt)}` : 'starts within a minute'), c.people > 0 && people(c.people), c.finishedAt && `ended ${when(c.finishedAt)}`,
].filter(Boolean).join(' · ');
