import { ForbiddenException } from '@nestjs/common';
import type { Role } from '@c2b/schemas';

/**
 * Every role-gated action, in one place. Deny by default: an action not listed
 * for a role is refused. Row-level security enforces the same rules in the
 * database, so a mistake here is caught there too.
 */
const RULES = {
  'members.read': ['owner', 'admin', 'member', 'viewer'],
  'members.manage': ['owner', 'admin'],
  'members.grant_owner': ['owner'],
  'invitations.manage': ['owner', 'admin'],
  'workspace.update': ['owner', 'admin'],
  'intake.manage': ['owner', 'admin'],
  'reports.read': ['owner', 'admin', 'member', 'viewer'],
  'landing_pages.read': ['owner', 'admin', 'member', 'viewer'],
  'landing_pages.manage': ['owner', 'admin'],
  'segments.read': ['owner', 'admin', 'member', 'viewer'],
  'segments.write': ['owner', 'admin', 'member'],
  'bookings.read': ['owner', 'admin', 'member', 'viewer'],
  'bookings.write': ['owner', 'admin', 'member'],
  'booking_pages.manage': ['owner', 'admin'],
  // One's own Google account.
  'google.connect': ['owner', 'admin', 'member'],
  'forms.read': ['owner', 'admin', 'member', 'viewer'],
  'forms.manage': ['owner', 'admin'],
  'leads.import': ['owner', 'admin'],
  // Bringing whole lists in or taking them out.
  'records.import': ['owner', 'admin'],
  'records.export': ['owner', 'admin'],
  'sheet.manage': ['owner', 'admin'],
  // Contacts and companies (migration 0010 enforces the same in row-level security).
  'contacts.read': ['owner', 'admin', 'member', 'viewer'],
  'contacts.write': ['owner', 'admin', 'member'],
  'contacts.purge': ['owner', 'admin'],
  // Deal pipelines (migration 0033 enforces the same in row-level security).
  'deals.read': ['owner', 'admin', 'member', 'viewer'],
  'deals.write': ['owner', 'admin', 'member'],
  'tasks.read': ['owner', 'admin', 'member', 'viewer'],
  'tasks.write': ['owner', 'admin', 'member'],
  // Migration 0039 enforces the same in row-level security.
  'retainers.read': ['owner', 'admin', 'member', 'viewer'],
  'retainers.write': ['owner', 'admin', 'member'],
  // Migration 0040 enforces the same in row-level security.
  'workflows.read': ['owner', 'admin', 'member', 'viewer'],
  'workflows.manage': ['owner', 'admin'],
  // Migration 0041 enforces the same in row-level security.
  'inbox.read': ['owner', 'admin', 'member', 'viewer'],
  'inbox.write': ['owner', 'admin', 'member'],
  'chat_widget.manage': ['owner', 'admin'],
  // Help from the people who make the product, and what they may see of its use (migration 0046).
  'support.use': ['owner', 'admin', 'member', 'viewer'],
  'product.metrics': ['owner', 'admin'],
  'mail_address.create': ['owner', 'admin'],
  'whatsapp.manage': ['owner', 'admin'],
  // Migration 0061 enforces the same in row-level security.
  'sms.manage': ['owner', 'admin'],
  // Migration 0062 enforces the same in row-level security.
  'campaigns.read': ['owner', 'admin', 'member', 'viewer'],
  'campaigns.manage': ['owner', 'admin'],
  // Migration 0063 enforces the same.
  'ai.use': ['owner', 'admin', 'member'],
  'ai.manage': ['owner', 'admin'],
  // Migration 0064 enforces the same; the brand is for owners of the agency only.
  'brand.manage': ['owner', 'admin'],
  'site_domain.manage': ['owner', 'admin'],
  // Migration 0074 enforces the same: an owner of the agency, and the workspace that runs the product.
  'partner.use': ['owner'],
  'partners.manage': ['owner', 'admin'],
  // Migration 0055 enforces the same in row-level security.
  'payments.read': ['owner', 'admin', 'member', 'viewer'],
  'payments.write': ['owner', 'admin', 'member'],
  'payments.manage': ['owner', 'admin'],
  'expenses.read': ['owner', 'admin', 'member', 'viewer'],
  'expenses.write': ['owner', 'admin', 'member'],
  // Migration 0044 enforces the same in row-level security.
  'api.self': ['owner', 'admin', 'member', 'viewer'],
  'api.manage': ['owner', 'admin'],
  'pipelines.manage': ['owner', 'admin'],
} as const satisfies Record<string, readonly Role[]>;

export type Action = keyof typeof RULES;

export const can = (role: Role, action: Action): boolean => (RULES[action] as readonly Role[]).includes(role);

export function assertCan(role: Role, action: Action): void {
  if (!can(role, action)) {
    throw new ForbiddenException({ error: { code: 'forbidden', message: 'Your role does not allow this' } });
  }
}
