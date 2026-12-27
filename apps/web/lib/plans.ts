import type { LedgerLine, PlanKey, PlanLimits } from '@c2b/schemas';

export const PLAN_NAME: Record<PlanKey, string> = { free: 'Free', starter: 'Starter', growth: 'Growth', pro: 'Pro', agency: 'Agency' };
const n = (v: number) => v.toLocaleString('en-IN');
/** What a plan has room for, in words. */
export function planLines(l: PlanLimits): string[] {
  const upTo = (v: number | null, one: string, many: string) => (v === null ? `Unlimited ${many}` : v === 0 ? null : `${n(v)} ${v === 1 ? one : many}`);
  return [
    upTo(l.people, 'person', 'people'), upTo(l.contacts, 'contact', 'contacts'), upTo(l.workflows, 'live workflow', 'live workflows'), upTo(l.clientLogins, 'client login', 'client logins'),
    l.workspaces > 1 ? `${l.workspaces} client workspaces` : null,
  ].filter((x): x is string => x !== null);
}
export const LIMIT_NAME: Record<keyof PlanLimits, string> = { people: 'People', contacts: 'Contacts', workflows: 'Live workflows', clientLogins: 'Client logins', workspaces: 'Workspaces' };
export const LEDGER_REASON: Record<LedgerLine['reason'], string> = { top_up: 'Top-up', whatsapp: 'WhatsApp', sms: 'SMS', email: 'Email', ai: 'Writing help', returned: 'Returned, not used', refund: 'Refunded to you' };
