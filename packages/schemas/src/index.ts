/**
 * Request and response shapes shared by the API, the web app and the mobile
 * app. One definition validates input on the server and forms on the client.
 *
 * Uses zod/mini: the same validation as full Zod, but tree-shakable, so the
 * web app ships about 4 KB of validation code instead of about 33 KB (gzip).
 */
import * as z from 'zod/mini';

/** An id, in small letters as the database writes it: the same one in capitals would look like another. */
const uuid = (as?: Parameters<typeof z.uuid>[0]) => z.uuid(as).check(z.toLowerCase());

export const email = z.string().check(z.trim(), z.toLowerCase(), z.email('Enter a valid email address'), z.maxLength(254));
export const password = z.string().check(z.minLength(10, 'Use at least 10 characters'), z.maxLength(200));

/** What Cloudflare Turnstile gave the browser, where it is set up. */
const turnstile = z.optional(z.string().check(z.maxLength(2048)));

/** A partner's code, from their link. */
export const PARTNER_CODE = /^[a-z0-9]{8}$/;
export const signUpInput = z.object({
  name: z.string().check(z.trim(), z.minLength(1, 'Enter your name'), z.maxLength(120)),
  email,
  password,
  workspaceName: z.string().check(z.trim(), z.minLength(1, 'Enter your business or agency name'), z.maxLength(120)),
  turnstile,
  /** The partner whose link brought them. A broken one never stops a sign-up. */
  ref: z.catch(z.optional(z.string().check(z.regex(PARTNER_CODE))), undefined),
});
export const verifyEmailInput = z.strictObject({ token: z.string().check(z.regex(/^[A-Za-z0-9_-]{43}$/, 'This link is incomplete. Copy the whole link and try again.')) });
export type VerifyEmailInput = z.infer<typeof verifyEmailInput>;
/** `done`: confirmed already. `wait`: three links are on their way. */
export interface VerifyEmailSent { status: 'sent' | 'done' | 'wait' }

export type SignUpInput = z.infer<typeof signUpInput>;

const inviteToken = z.string().check(z.trim(), z.minLength(20, 'This invitation link is incomplete'), z.maxLength(200));

export const signInInput = z.object({
  email,
  password: z.string().check(z.minLength(1, 'Enter your password'), z.maxLength(200)),
  /** An invitation to accept as part of signing in (also how a member with no workspace left rejoins). */
  invite: z.optional(inviteToken),
});
export type SignInInput = z.infer<typeof signInInput>;
export const forgotPasswordInput = z.strictObject({ email: signInInput.shape.email });
export type ForgotPasswordInput = z.infer<typeof forgotPasswordInput>;
export const resetPasswordInput = z.strictObject({ token: z.string().check(z.regex(/^[A-Za-z0-9_-]{43}$/, 'This link is incomplete. Copy the whole link and try again.')), password });
export type ResetPasswordInput = z.infer<typeof resetPasswordInput>;

// Email ------------------------------------------------------------------------------
/** What this server can do; asked before signing in too. */
export interface Features { email: boolean; files: boolean; payments: boolean; billing: boolean; google: boolean; mailIn: boolean; whatsapp: boolean; sms: boolean; ai: boolean; domains: boolean; pdf: boolean; /** Sign-in codes on WhatsApp. */ codes: boolean }
/** `<email id>.<signature>`, from the foot of an email. */
export const unsubscribeInput = z.strictObject({ token: z.string().check(z.regex(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/, 'This link is incomplete. Copy the whole link and try again.')) });
export type UnsubscribeInput = z.infer<typeof unsubscribeInput>;

export const role = z.enum(['owner', 'admin', 'member', 'viewer']);
export type Role = z.infer<typeof role>;
/** Roles an invitation can grant; ownership is given by an owner after joining. */
export const inviteRole = z.enum(['admin', 'member', 'viewer']);

export const me = z.object({
  user: z.object({ id: uuid(), email: z.string(), name: z.string() }),
  workspace: z.object({ id: uuid(), name: z.string(), slug: z.string() }),
  role,
  mfaEnabled: z.boolean(),
  /** The last four digits of the number their codes go to on WhatsApp; null with an authenticator app. */
  mfaPhone: z.nullable(z.string()),
  /** Owners and admins must use an authenticator app. */
  mfaSetupRequired: z.boolean(),
  /** So here too when they are one of those anywhere else: codes on WhatsApp are not for them. */
  needsApp: z.boolean(),
  /** They own a workspace here and have not confirmed their email yet: it writes to nobody until then. */
  confirmEmail: z.boolean(),
  /** The agency's own name and look, in place of ours. */
  brand: z.nullable(z.object({ name: z.string(), color: z.nullable(z.string()), /** There is one, at /brand/logo of the web app. */ logo: z.boolean() })),
  /** This workspace runs the product: its owners and admins see how it is used. */
  operator: z.boolean(),
  /** One of the people of the agency this workspace belongs to. */
  agency: z.boolean(),
  workspaces: z.array(z.object({ id: uuid(), name: z.string(), role })),
});
export type Me = z.infer<typeof me>;

export const switchWorkspaceInput = z.object({ workspaceId: uuid('Pick a workspace') });
export type SwitchWorkspaceInput = z.infer<typeof switchWorkspaceInput>;

// Members and invitations -----------------------------------------------------
export interface Member {
  userId: string; name: string; email: string; role: Role; joinedAt: string; mfaEnabled: boolean;
  jobTitle: string | null;
  /** Their last sign-in; null if they never signed in since this was recorded. */
  lastActiveAt: string | null;
}
export interface Invitation { id: string; email: string; role: Role; invitedBy: string | null; expiresAt: string; createdAt: string }

export const createInvitationInput = z.object({ email, role: inviteRole });
export type CreateInvitationInput = z.infer<typeof createInvitationInput>;
/** Returned once, when the invitation is created: email delivery comes with the email sprint. */
/** `emailed`: the link is also on its way to them by email. */
export interface CreatedInvitation { invitation: Invitation; inviteUrl: string; emailed: boolean }

export const updateMemberInput = z.object({ role });
/** Ids in URL paths. UUIDv7, like every id this app creates. */
export const idParam = uuid({ version: 'v7', error: 'Not found' });
export type UpdateMemberInput = z.infer<typeof updateMemberInput>;

export const invitationTokenInput = z.object({ token: inviteToken });
export type InvitationTokenInput = z.infer<typeof invitationTokenInput>;
export const acceptAsNewUserInput = z.object({
  token: inviteToken,
  name: z.string().check(z.trim(), z.minLength(1, 'Enter your name'), z.maxLength(120)),
  password,
});
export type AcceptAsNewUserInput = z.infer<typeof acceptAsNewUserInput>;
export interface InvitationPreview { workspaceName: string; inviterName: string | null; email: string; role: Role; expiresAt: string; accountExists: boolean }

// Two-factor sign-in ------------------------------------------------------------
/** A 6-digit code from an authenticator app or WhatsApp, or a recovery code such as abcde-fghij. */
export const mfaCode = z.string().check(
  z.trim(),
  z.toLowerCase(),
  z.regex(/^(\d{6}|[a-z2-7]{5}-?[a-z2-7]{5})$/, 'Enter the 6-digit code, or a recovery code'),
);
export const mfaCodeInput = z.strictObject({ code: mfaCode });
export type MfaCodeInput = z.infer<typeof mfaCodeInput>;
export const mfaVerifyInput = z.strictObject({ challenge: z.string().check(z.minLength(20), z.maxLength(500)), code: mfaCode });
export type MfaVerifyInput = z.infer<typeof mfaVerifyInput>;
export interface MfaSetup { otpauthUrl: string; qrSvg: string; secret: string }
/** What happened to an invitation sent with sign-in. */
export type InviteOutcome = 'joined' | 'already_member' | 'invalid' | 'email_mismatch';
export interface SessionIssued { token: string; expiresAt: string; invite?: InviteOutcome }
/** Sign-in either issues a session or asks for the second factor. */
export type SignInResult = SessionIssued | { mfaRequired: true; challenge: string; /** Codes come on WhatsApp: the end of the number, and whether one is on its way. */ whatsapp?: { to: string; sent: boolean } };
export const mfaResendInput = z.strictObject({ challenge: mfaVerifyInput.shape.challenge });
export type MfaResendInput = z.infer<typeof mfaResendInput>;

// Contacts ----------------------------------------------------------------------
/** E.164, after removing spaces, dashes, dots and brackets people type. */
export const phone = z.string().check(
  z.overwrite((v) => v.replace(/[\s().-]/g, '')),
  z.regex(/^\+[1-9]\d{6,14}$/, 'Enter the number with its country code, like +91 98000 00000'),
);
/** The number to turn sign-in codes on for; left out to get a code on the one in use. */
export const mfaPhoneInput = z.strictObject({ phone: z.optional(z.pipe(z.string().check(z.maxLength(40)), phone)) });
export type MfaPhoneInput = z.infer<typeof mfaPhoneInput>;

const contactName = z.string().check(z.trim(), z.minLength(1, 'Enter a name'), z.maxLength(200));
/** Optional text: blank means "none". */
const blankToNull = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v);
const optionalEmail = z.optional(z.nullable(z.pipe(z.transform(blankToNull), z.nullable(email))));
const optionalPhone = z.optional(z.nullable(z.pipe(z.transform(blankToNull), z.nullable(phone))));
const optionalRef = z.optional(z.nullable(uuid({ version: 'v7', error: 'Pick from the list' })));

/** Takes "@name" or a profile's address and keeps the user name. */
const instagramName = z.optional(z.nullable(z.pipe(z.transform((v) => (typeof v !== 'string' ? v : blankToNull(
  v.trim().replace(/^(https?:\/\/)?(www\.|m\.)?instagram\.com\//i, '').replace(/^@/, '').replace(/[/?#].*$/, '').toLowerCase()))),
z.nullable(z.string().check(z.regex(/^(?!(p|reel|reels|stories|explore)$)[a-z0-9._]{1,30}$/, 'Enter their Instagram user name, like @studio.name'))))));
/** Takes a profile's or company page's address, or the name at its end, and keeps "in/name" or "company/name". */
const linkedinPath = z.optional(z.nullable(z.pipe(z.transform((v) => {
  if (typeof v !== 'string' || v.trim() === '') return blankToNull(v);
  const path = v.trim().replace(/^(https?:\/\/)?([a-z]{2,3}\.)?linkedin\.com\//i, '').replace(/[?#].*$/, '').replace(/\/$/, '');
  return path.includes('/') ? path.split('/').slice(0, 2).join('/') : `in/${path}`;
}), z.nullable(z.string().check(z.regex(/^(in|company)\/[A-Za-z0-9%._~-]{1,200}$/, 'Paste the address of their LinkedIn profile'))))));

// Custom fields ------------------------------------------------------------------
export const CUSTOM_ENTITIES = ['contact', 'company', 'lead'] as const;
export const CUSTOM_TYPES = ['text', 'number', 'date', 'select', 'checkbox'] as const;
export type CustomEntity = (typeof CUSTOM_ENTITIES)[number];
export type CustomType = (typeof CUSTOM_TYPES)[number];
const customKey = z.string().check(z.regex(/^[a-z][a-z0-9_]{0,39}$/, 'Use lowercase letters, digits and _, starting with a letter'));
export type CustomValue = string | number | boolean;
/**
 * A record's custom values by field key. The API checks each against the
 * workspace's field definitions; null clears a value.
 */
export const customValues = z.optional(z.record(customKey, z.union([
  // Postgres text cannot hold U+0000.
  z.string().check(z.maxLength(1000), z.refine((v) => !v.includes('\u0000'), 'Remove the null character')),
  z.number(), z.boolean(), z.null(),
]))
  .check(z.refine((v) => Object.keys(v).length <= 60, 'Too many custom values')));

export const createCustomFieldInput = z.strictObject({
  id: z.optional(uuid({ version: 'v7', error: 'Invalid id' })),
  entity: z.enum(CUSTOM_ENTITIES),
  key: customKey,
  label: z.string().check(z.trim(), z.minLength(1, 'Enter a label'), z.maxLength(80)),
  type: z.enum(CUSTOM_TYPES),
  /** Dropdown choices; only for type select. */
  options: z.optional(z.array(z.string().check(z.trim(), z.minLength(1), z.maxLength(80))).check(z.maxLength(50, 'At most 50 options'))),
});
export type CreateCustomFieldInput = z.infer<typeof createCustomFieldInput>;
export const updateCustomFieldInput = z.strictObject({
  label: z.optional(z.string().check(z.trim(), z.minLength(1, 'Enter a label'), z.maxLength(80))),
  options: z.optional(z.array(z.string().check(z.trim(), z.minLength(1), z.maxLength(80))).check(z.maxLength(50, 'At most 50 options'))),
  position: z.optional(z.number().check(z.int(), z.minimum(0), z.maximum(1000))),
  archived: z.optional(z.boolean()),
});
export type UpdateCustomFieldInput = z.infer<typeof updateCustomFieldInput>;
export const listCustomFieldsQuery = z.object({ entity: z.optional(z.enum(CUSTOM_ENTITIES)) });
export type ListCustomFieldsQuery = z.infer<typeof listCustomFieldsQuery>;
export interface CustomField {
  id: string; entity: CustomEntity; key: string; label: string; type: CustomType;
  options: string[]; position: number; archived: boolean; createdAt: string;
}

export const createContactInput = z.object({
  /** Made by the client (UUIDv7) so a retried create returns the same contact instead of a second one. */
  id: z.optional(uuid({ version: 'v7', error: 'Invalid id' })),
  name: contactName,
  email: optionalEmail,
  phone: optionalPhone,
  instagram: instagramName,
  linkedin: linkedinPath,
  companyId: optionalRef,
  ownerId: optionalRef,
  source: z.optional(z.nullable(z.string().check(z.trim(), z.maxLength(100)))),
  custom: customValues,
});
export type CreateContactInput = z.infer<typeof createContactInput>;

export const updateContactInput = z.object({
  name: z.optional(contactName),
  email: optionalEmail,
  phone: optionalPhone,
  instagram: instagramName,
  linkedin: linkedinPath,
  companyId: optionalRef,
  ownerId: optionalRef,
  source: z.optional(z.nullable(z.string().check(z.trim(), z.maxLength(100)))),
  custom: customValues,
});
export type UpdateContactInput = z.infer<typeof updateContactInput>;

export const listContactsQuery = z.object({
  q: z.optional(z.string().check(z.trim(), z.maxLength(100))),
  /** Opaque, from the previous page's nextCursor. */
  cursor: z.optional(z.string().check(z.maxLength(200))),
  limit: z._default(z.coerce.number().check(z.int(), z.minimum(1), z.maximum(100)), 50),
  /** One custom-field filter: the field's key and the value to match (text matches from the start). */
  field: z.optional(customKey),
  value: z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(200))),
  /** A saved segment: only the contacts in it now. */
  segment: z.optional(uuid({ error: 'Invalid segment' })),
  /** Comma-separated tag ids (at most 20): records with any of them. */
  tags: z.optional(z.pipe(
    z.string().check(z.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(,[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}){0,19}$/i, 'Up to 20 tag ids, separated by commas')),
    z.transform((v) => v.toLowerCase().split(',')),
  )),
});
export type ListContactsQuery = z.infer<typeof listContactsQuery>;

/**
 * Where a client stands from first enquiry to payment: the newest record of each step,
 * null when there is none yet. Invoices are counted without drafts and voided ones.
 */
export interface Journey {
  lead: { id: string; createdAt: string } | null;
  quote: { id: string; title: string; status: QuoteStatus } | null;
  contract: { id: string; title: string; status: ContractStatus } | null;
  project: { id: string; name: string; status: ProjectStatus; progress: number } | null;
  portal: { invited: boolean; ready: boolean };
  invoices: { sent: number; paid: number; overdue: number; nextId: string | null };
}

export interface Contact {
  id: string; name: string; email: string | null; phone: string | null;
  /** A user name, and "in/name" or "company/name". */
  instagram: string | null; linkedin: string | null;
  companyId: string | null; ownerId: string | null; source: string | null;
  custom: Record<string, CustomValue>;
  /** Ids of the record's tags. */
  tags: string[];
  createdAt: string; updatedAt: string;
}
/**
 * The custom-field filter the API applied, echoed so the client can tell a filtered
 * page from one an older API sent without filtering.
 */
export interface CustomFilterApplied { field: string; value: string }
export interface ContactPage { items: Contact[]; nextCursor: string | null; filter?: CustomFilterApplied }

// Profile -----------------------------------------------------------------------
export const dateFormat = z.enum(['dd/mm/yyyy', 'mm/dd/yyyy', 'yyyy-mm-dd']);
export type DateFormat = z.infer<typeof dateFormat>;

/** True for an IANA zone the runtime knows, such as Asia/Kolkata. */
export function isTimeZone(v: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: v });
    return v.length <= 64;
  } catch {
    return false;
  }
}

export const updateProfileInput = z.object({
  name: z.optional(z.string().check(z.trim(), z.minLength(1, 'Enter your name'), z.maxLength(120))),
  jobTitle: z.optional(z.nullable(z.pipe(
    z.transform(blankToNull),
    z.nullable(z.string().check(z.trim(), z.maxLength(100, 'Keep the job title under 100 characters'))),
  ))),
  phone: z.optional(z.nullable(z.pipe(
    z.transform(blankToNull),
    z.nullable(phone),
  ))),
  /** null: use the workspace's time zone. */
  timezone: z.optional(z.nullable(z.string().check(z.refine(isTimeZone, 'Pick a time zone from the list')))),
  dateFormat: z.optional(dateFormat),
});
export type UpdateProfileInput = z.infer<typeof updateProfileInput>;

export const changePasswordInput = z.object({
  currentPassword: z.string().check(z.minLength(1, 'Enter your current password'), z.maxLength(200)),
  newPassword: password,
});
export type ChangePasswordInput = z.infer<typeof changePasswordInput>;

export interface Profile {
  id: string; email: string; name: string;
  jobTitle: string | null; phone: string | null; timezone: string | null; dateFormat: DateFormat;
  mfaEnabled: boolean; createdAt: string;
}

// Business profile -----------------------------------------------------------------
/** Optional text: blank or null clears it. */
const optionalText = (max: number, message: string) =>
  z.optional(z.nullable(z.pipe(z.transform(blankToNull), z.nullable(z.string().check(z.trim(), z.maxLength(max, message))))));

/** Currencies offered for invoices; ISO 4217 codes. */
export const CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD', 'AUD', 'CAD'] as const;
export const currency = z.enum(CURRENCIES, { error: 'Pick a currency from the list' });

/** Suggestions for the industry field; any short text is accepted. */
export const INDUSTRIES = [
  'Marketing agency', 'Design studio', 'Software & IT services', 'Consulting', 'Real estate', 'Education & coaching',
  'Healthcare & wellness', 'Retail & e-commerce', 'Manufacturing', 'Finance & accounting', 'Hospitality & travel', 'Other',
] as const;

/** Indian GST number, such as 29ABCDE1234F1Z5; lower case is accepted and raised. */
export const gstin = z.string().check(
  z.trim(), z.toUpperCase(),
  z.regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'Enter a valid 15-character GSTIN, like 29ABCDE1234F1Z5'),
);

/** A site address; "example.com" becomes "https://example.com". */
export const website = z.string().check(
  z.trim(),
  z.overwrite((v) => (/^https?:\/\//i.test(v) ? v : `https://${v}`)),
  z.regex(/^https?:\/\/[^\s/]+\.[^\s]+$/, 'Enter a website, like example.com'),
  // The pattern alone lets through what no browser can open, like a port of "abc".
  z.refine(isWebUrl, 'Enter a website, like example.com'),
  z.maxLength(200, 'Keep the website under 200 characters'),
);

function isWebUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.includes('.');
  } catch {
    return false;
  }
}

const addressPart = (max: number) => z.optional(z.string().check(z.trim(), z.maxLength(max, `Keep each address line under ${max} characters`)));
/** Postal address; empty parts are dropped, so {} means none. */
export const address = z.pipe(
  z.object({
    line1: addressPart(120), line2: addressPart(120), city: addressPart(80), state: addressPart(80),
    postalCode: addressPart(12), country: addressPart(80),
  }),
  z.transform((a): Record<string, string> => Object.fromEntries(Object.entries(a).filter(([, v]) => v))),
);

export const updateBusinessInput = z.object({
  name: z.optional(z.string().check(z.trim(), z.minLength(1, 'Enter the business name'), z.maxLength(120))),
  legalName: optionalText(200, 'Keep the legal name under 200 characters'),
  website: z.optional(z.nullable(z.pipe(z.transform(blankToNull), z.nullable(website)))),
  phone: z.optional(z.nullable(z.pipe(z.transform(blankToNull), z.nullable(phone)))),
  email: z.optional(z.nullable(z.pipe(z.transform(blankToNull), z.nullable(email)))),
  industry: optionalText(60, 'Keep the industry under 60 characters'),
  gstin: z.optional(z.nullable(z.pipe(z.transform(blankToNull), z.nullable(gstin)))),
  address: z.optional(address),
  timezone: z.optional(z.string().check(z.refine(isTimeZone, 'Pick a time zone from the list'))),
  currency: z.optional(currency),
  /** The revision the page was opened at; a save from an older one is refused. */
  expectedRevision: z.optional(z.number().check(z.int(), z.minimum(0))),
});
export type UpdateBusinessInput = z.infer<typeof updateBusinessInput>;

export interface BusinessProfile {
  id: string; name: string; legalName: string | null; website: string | null; phone: string | null;
  email: string | null; industry: string | null; gstin: string | null; address: Record<string, string>;
  timezone: string; currency: string; createdAt: string;
  /** Goes up by one on every save. */
  revision: number;
}

// Companies ---------------------------------------------------------------------
/** A web domain such as acme.in; a pasted address ("https://www.acme.in/about") is cut down to it. */
export const domain = z.string().check(
  z.trim(), z.toLowerCase(),
  z.overwrite((v) => v.replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '').replace(/:\d*$/, '')),
  z.regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'Enter a domain, like acme.in'),
);
const companyName = z.string().check(z.trim(), z.minLength(1, 'Enter the company name'), z.maxLength(200, 'Keep the name under 200 characters'));
const nullable = <T extends z.ZodMiniType>(t: T) => z.optional(z.nullable(z.pipe(z.transform(blankToNull), z.nullable(t))));

export const createCompanyInput = z.object({
  /** Made by the client (UUIDv7) so a retried create returns the same company. */
  id: z.optional(uuid({ version: 'v7', error: 'Invalid id' })),
  name: companyName,
  domain: nullable(domain),
  phone: nullable(phone),
  gstin: nullable(gstin),
  address: z.optional(address),
  ownerId: optionalRef,
  custom: customValues,
});
export type CreateCompanyInput = z.infer<typeof createCompanyInput>;

export const updateCompanyInput = z.object({
  name: z.optional(companyName),
  domain: nullable(domain),
  phone: nullable(phone),
  gstin: nullable(gstin),
  address: z.optional(address),
  ownerId: optionalRef,
  custom: customValues,
});
export type UpdateCompanyInput = z.infer<typeof updateCompanyInput>;

export const listCompaniesQuery = z.extend(listContactsQuery, {
  /** Comma-separated ids (at most 100): one request names every company a page of contacts links to. */
  ids: z.optional(z.pipe(
    z.string().check(z.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(,[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}){0,99}$/i, 'Up to 100 ids, separated by commas')),
    z.transform((v) => v.split(',')),
  )),
});
export type ListCompaniesQuery = z.infer<typeof listCompaniesQuery>;

export interface Company {
  id: string; name: string; domain: string | null; phone: string | null; gstin: string | null;
  address: Record<string, string>; ownerId: string | null;
  /** How many contacts work there. */
  contactCount: number;
  custom: Record<string, CustomValue>;
  /** Ids of the record's tags. */
  tags: string[];
  createdAt: string; updatedAt: string;
}
export interface CompanyPage { items: Company[]; nextCursor: string | null; filter?: CustomFilterApplied }

// Leads -------------------------------------------------------------------------
/** Where a lead is in the team's follow-up. 'converted' is set only by converting. */
export const leadStatus = z.enum(['new', 'contacted', 'qualified', 'unqualified', 'converted']);
export type LeadStatus = z.infer<typeof leadStatus>;
/** The statuses a person can pick; converting is its own action. */
export const workingLeadStatus = z.enum(['new', 'contacted', 'qualified', 'unqualified']);
const leadText = (max: number) => nullable(z.string().check(z.trim(), z.maxLength(max, `Keep it under ${max} characters`)));
const leadFields = {
  email: optionalEmail,
  phone: optionalPhone,
  instagram: instagramName,
  linkedin: linkedinPath,
  companyName: leadText(200),
  source: leadText(100),
  notes: leadText(5000),
  score: z.optional(z.nullable(z.number().check(z.int(), z.minimum(0), z.maximum(100)))),
  ownerId: optionalRef,
};

export const createLeadInput = z.object({
  /** Made by the client (UUIDv7) so a retried create returns the same lead. */
  id: z.optional(uuid({ version: 'v7', error: 'Invalid id' })),
  name: contactName,
  status: z.optional(workingLeadStatus),
  ...leadFields,
  custom: customValues,
});
export type CreateLeadInput = z.infer<typeof createLeadInput>;

export const updateLeadInput = z.object({
  name: z.optional(contactName),
  status: z.optional(workingLeadStatus),
  ...leadFields,
  custom: customValues,
});
export type UpdateLeadInput = z.infer<typeof updateLeadInput>;

export const FOLLOW_UP_CHANNELS = ['whatsapp', 'instagram', 'linkedin', 'email', 'phone'] as const;
export type FollowUpChannel = (typeof FOLLOW_UP_CHANNELS)[number];
export const followUpInput = z.strictObject({ channel: z.enum(FOLLOW_UP_CHANNELS) });
export type FollowUpInput = z.infer<typeof followUpInput>;

export const listLeadsQuery = z.object({
  ...listContactsQuery.shape,
  status: z.optional(leadStatus),
});
export type ListLeadsQuery = z.infer<typeof listLeadsQuery>;

export interface Lead {
  id: string; name: string; email: string | null; phone: string | null; companyName: string | null;
  /** A user name, and "in/name" or "company/name". */
  instagram: string | null; linkedin: string | null;
  /** The last time someone on the team wrote to or called them, and how. */
  followedUpAt: string | null; followedUpVia: FollowUpChannel | null;
  source: string | null; status: LeadStatus; score: number | null; notes: string | null;
  ownerId: string | null;
  /** What the enquiry form asked (service, budget, message, a booked time), for leads sent in. */
  details: LeadDetails;
  /** Where the visitor came from: utm_source, utm_medium, utm_campaign, utm_term, referrer, landingPage. */
  utm: Record<string, string>;
  /** The contact this lead became, once converted (null if that contact was removed). */
  contactId: string | null;
  convertedAt: string | null;
  custom: Record<string, CustomValue>;
  /** Ids of the record's tags. */
  tags: string[];
  createdAt: string; updatedAt: string;
}
export interface LeadPage { items: Lead[]; nextCursor: string | null; filter?: CustomFilterApplied }
/**
 * What converting did. contactCreated describes the call that converted the
 * lead: true if it made a new contact, false if it linked an existing one.
 * Converting an already converted lead changes nothing and reports false.
 */
export interface LeadConversion { lead: Lead; contactCreated: boolean }

// Lead intake ----------------------------------------------------------------------
/** Form answers kept with a lead that came in through an intake key. Every field is optional. */
export interface LeadDetails {
  service?: string; budget?: string; timeline?: string; message?: string; websiteUrl?: string;
  /** The booked meeting, as the visitor saw it and as an ISO time. */
  scheduledSlot?: string; scheduledStart?: string;
  /** The phone as typed, when it could not be read as a full number. */
  phoneAsTyped?: string;
  /** The form's own rating: Hot, Warm or Nurture. */
  rating?: string;
  /** The Meet link made for a booked call (imported history). */
  meetLink?: string;
  /** The status as the old sheet had it, when it did not match a lead status. */
  sheetStatus?: string;
}

const formText = (max: number) => z.optional(z.pipe(
  // Cut by characters, not UTF-16 units, so an emoji is never split in half; lone surrogates
  // (half an emoji from a broken client) are dropped, since they are not valid text.
  z.transform((v: unknown) => (typeof v === 'string' ? Array.from(v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\p{Cs}/gu, '').trim()).slice(0, max).join('') : undefined)),
  z.optional(z.string()),
));

/**
 * What a website form sends to POST /v1/intake/leads, in the field names the
 * C2B website already uses. Long text is cut to size rather than refused, so a
 * real enquiry is never lost over its length; unknown fields are dropped.
 */
export const intakeLeadInput = z.object({
  /** The sender's own UUID for this enquiry, so a retried send returns the first lead. Not the lead's id. */
  id: z.optional(uuid({ error: 'Send a UUID, or no id' })),
  name: z.string().check(z.trim(), z.minLength(1, 'Enter a name'), z.maxLength(200)),
  email: optionalEmail,
  phone: formText(40),
  company: formText(200),
  source: formText(100),
  service: formText(100),
  budget: formText(60),
  timeline: formText(60),
  message: formText(3000),
  websiteUrl: formText(300),
  scheduledSlot: formText(160),
  scheduledStartIso: z.optional(z.iso.datetime({ offset: true, error: 'Invalid time slot' })),
  leadScore: z.optional(z.enum(['Hot', 'Warm', 'Nurture'])),
  attribution: z.optional(z.object({
    utm_source: formText(60), utm_medium: formText(60), utm_campaign: formText(60), utm_term: formText(60),
    referrer: formText(300), landingPage: formText(300),
  })),
});
export type IntakeLeadInput = z.infer<typeof intakeLeadInput>;
/** What the sender gets back: the lead's id (made by the CRM) and whether this send created it. */
export interface IntakeReceipt { id: string; created: boolean }

/** Rows sent in one import call; the screen sends a file in batches of this size. */
export const IMPORT_BATCH = 200;

/**
 * One spreadsheet row, as the import screen read it. Text is cut to size
 * rather than refused; the server reads status, rating and phone the same
 * way intake does. `ref` is a fingerprint of the row, so importing the same
 * file again skips rows already imported.
 */
const importCustomCells = z.optional(z.record(customKey, z.string().check(z.maxLength(4000)))
  .check(z.refine((v) => Object.keys(v).length <= 60, 'Too many custom values')));
export const importLeadRow = z.object({
  ref: uuid({ error: 'Invalid row reference' }),
  name: formText(200),
  email: formText(254),
  phone: formText(40),
  company: formText(200),
  source: formText(100),
  status: formText(40),
  leadScore: formText(20),
  createdAt: formText(40),
  service: formText(100), budget: formText(60), timeline: formText(60), message: formText(3000), websiteUrl: formText(300),
  scheduledSlot: formText(160), scheduledStartIso: formText(40), meetLink: formText(300),
  utm_source: formText(60), utm_medium: formText(60), utm_campaign: formText(60), utm_term: formText(60),
  /**
   * Custom field cells by key, as written in the sheet; the API reads each by the field's type
   * and refuses a value over 1,000 characters for that row only. This cap only bounds the request.
   */
  custom: importCustomCells,
});
export type ImportLeadRow = z.infer<typeof importLeadRow>;
export const importLeadsInput = z.object({
  rows: z.array(importLeadRow).check(z.minLength(1, 'Nothing to import'), z.maxLength(IMPORT_BATCH, `Send at most ${IMPORT_BATCH} rows at a time`)),
});
export type ImportLeadsInput = z.infer<typeof importLeadsInput>;
/** Per batch: rows added, rows already imported before, and rows refused (by their place in the batch). */
export interface ImportResult { created: number; skipped: number; failed: { index: number; reason: string }[] }

/** What an imported row that matches an existing record does: nothing, or fill the record's empty fields. */
export const IMPORT_MATCH = ['skip', 'fill'] as const;
/** A contact sheet row; an existing contact with the same email or phone is a match. */
export const importContactRow = z.object({
  ref: uuid({ error: 'Invalid row reference' }),
  name: formText(200), email: formText(254), phone: formText(40),
  /** A company's name: linked to the company with that name, made if there is none. */
  company: formText(200),
  source: formText(100),
  custom: importCustomCells,
});
export type ImportContactRow = z.infer<typeof importContactRow>;
export const importContactsInput = z.strictObject({
  rows: z.array(importContactRow).check(z.minLength(1, 'Nothing to import'), z.maxLength(IMPORT_BATCH, `Send at most ${IMPORT_BATCH} rows at a time`)),
  onMatch: z._default(z.enum(IMPORT_MATCH), 'skip'),
});
export type ImportContactsInput = z.infer<typeof importContactsInput>;
/** A company sheet row; an existing company with the same name (any case) or domain is a match. */
export const importCompanyRow = z.object({
  ref: uuid({ error: 'Invalid row reference' }),
  name: formText(200), domain: formText(253), phone: formText(40), gstin: formText(20),
  custom: importCustomCells,
});
export type ImportCompanyRow = z.infer<typeof importCompanyRow>;
export const importCompaniesInput = z.strictObject({
  rows: z.array(importCompanyRow).check(z.minLength(1, 'Nothing to import'), z.maxLength(IMPORT_BATCH, `Send at most ${IMPORT_BATCH} rows at a time`)),
  onMatch: z._default(z.enum(IMPORT_MATCH), 'skip'),
});
export type ImportCompaniesInput = z.infer<typeof importCompaniesInput>;
/** A contact or company import batch: as for leads, plus matches whose empty fields were filled. */
export interface RecordImportResult extends ImportResult { updated: number }

export const createIntakeKeyInput = z.object({
  name: z.string().check(z.trim(), z.minLength(1, 'Give the key a name, like Website'), z.maxLength(80, 'Keep it under 80 characters')),
});
export type CreateIntakeKeyInput = z.infer<typeof createIntakeKeyInput>;
export interface IntakeKey {
  id: string; name: string;
  /** The start of the secret, so people can tell keys apart. */
  prefix: string;
  createdAt: string; lastUsedAt: string | null; revokedAt: string | null;
}
/** Returned once, when the key is made: the secret is not stored and cannot be shown again. */
export interface IssuedIntakeKey { key: IntakeKey; secret: string }

// Google Sheet sync ------------------------------------------------------------------
/** An Apps Script web app's address, as Deploy › Manage deployments shows it. */
export const APPS_SCRIPT_URL = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{10,200}\/exec$/;
export const sheetConnectionInput = z.object({
  url: z.string().check(z.trim(), z.regex(APPS_SCRIPT_URL, 'Paste the Web app URL, ending in /exec')),
  secret: z.string().check(z.trim(), z.minLength(16, 'Use at least 16 characters'), z.maxLength(200, 'Keep it under 200 characters')),
});
export type SheetConnectionInput = z.infer<typeof sheetConnectionInput>;
/** A connected sheet. The secret is never sent back. */
export interface SheetConnection {
  url: string;
  connectedAt: string;
  lastSyncAt: string | null;
  /** Leads the last sync brought in. */
  lastCreated: number | null;
  /** Why the last sync stopped, or null when it worked. */
  lastError: string | null;
  /** Whoever connected it is no longer an owner or admin, so it is not read by itself any more. */
  stopped: boolean;
}
/** One sync: rows read, leads made, statuses written back, and rows that could not be read (by sheet row number). */
export interface SheetSyncResult { rows: number; created: number; pushed: number; failed: { row: number; reason: string }[] }

// Quotes (shown as Proposals) ----------------------------------------------------
export const quoteStatus = z.enum(['draft', 'sent', 'accepted', 'declined']);
export type QuoteStatus = z.infer<typeof quoteStatus>;

/** One line of a quote. Money is in paise (1/100 of the currency unit); tax in basis points (1800 = 18%). */
export const quoteItem = z.object({
  description: z.string().check(z.trim(), z.minLength(1, 'Describe the item'), z.maxLength(500, 'Keep it under 500 characters')),
  qty: z.number().check(z.positive('Quantity must be more than 0'), z.maximum(1_000_000),
    z.refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'Use at most 2 decimals'),
    // Stored exactly as the totals use it: in whole hundredths.
    z.overwrite((n) => Math.round(n * 100) / 100),
    z.minimum(0.01, 'Quantity must be at least 0.01')),
  unitPaise: z.number().check(z.int('Price must be whole paise'), z.minimum(0), z.maximum(100_000_000_000)),
  taxRateBp: z.number().check(z.int(), z.minimum(0), z.maximum(10_000)),
  /** GST's code for the goods (HSN) or service (SAC). */
  hsn: z.optional(z.string().check(z.trim(), z.regex(/^(\d{4}|\d{6}|\d{8})$/, 'An HSN or SAC code has 4, 6 or 8 digits'))),
});
export type QuoteItem = z.infer<typeof quoteItem>;
/** GST slabs offered in the form, in basis points; any rate from 0 to 100% is accepted. */
export const GST_RATES_BP = [0, 500, 1200, 1800, 2800] as const;

export interface QuoteTotals { subtotalPaise: number; taxPaise: number; totalPaise: number; lines: { amountPaise: number; taxPaise: number }[] }
/** The largest total a quote may have: ₹10 lakh crore, well inside exact JavaScript integers and Postgres bigint. */
export const MAX_QUOTE_TOTAL_PAISE = 1_000_000_000_000_000n;
/** Integer division rounding halves up (all values here are 0 or more). */
const divRound = (n: bigint, d: bigint) => (n * 2n + d) / (2n * d);
function exactTotals(items: readonly QuoteItem[]) {
  // Whole numbers only: quantity in hundredths, so 0.29 x 50 paise is 14.5, rounded to 15.
  const lines = items.map((i) => {
    const amount = divRound(BigInt(Math.round(i.qty * 100)) * BigInt(i.unitPaise), 100n);
    return { amount, tax: divRound(amount * BigInt(i.taxRateBp), 10_000n) };
  });
  const subtotal = lines.reduce((t, l) => t + l.amount, 0n);
  const tax = lines.reduce((t, l) => t + l.tax, 0n);
  return { lines, subtotal, tax, total: subtotal + tax };
}
/** Line amount = qty x price, tax per line, each rounded half up to the paisa. The API stores what this returns. */
export function quoteTotals(items: readonly QuoteItem[]): QuoteTotals {
  const t = exactTotals(items);
  return {
    subtotalPaise: Number(t.subtotal), taxPaise: Number(t.tax), totalPaise: Number(t.total),
    lines: t.lines.map((l) => ({ amountPaise: Number(l.amount), taxPaise: Number(l.tax) })),
  };
}

const quoteTitle = z.string().check(z.trim(), z.minLength(1, 'Give the proposal a title'), z.maxLength(200, 'Keep the title under 200 characters'));
const isoDate = z.string().check(z.regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date'), z.refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Pick a real date'));
/** Up to 100 items whose total fits; shared by quotes and invoices. */
const itemList = z.array(quoteItem).check(
  z.maxLength(100, 'Keep it under 100 items'),
  // Only once every item is valid (their own errors are reported anyway): a bad
  // quantity such as 1e307 must be a 400, not an exception in the sum.
  z.refine((items) => !items.every((i) => quoteItem.safeParse(i).success) || exactTotals(items).total <= MAX_QUOTE_TOTAL_PAISE,
    'The total is too large'),
);
const quoteFields = {
  contactId: optionalRef,
  currency: z.optional(currency),
  items: z.optional(itemList),
  notes: nullable(z.string().check(z.trim(), z.maxLength(5000, 'Keep notes under 5000 characters'))),
  validUntil: nullable(isoDate),
};

export const createQuoteInput = z.object({
  /** Made by the client (UUIDv7) so a retried create returns the same quote. */
  id: z.optional(uuid({ version: 'v7', error: 'Invalid id' })),
  title: quoteTitle,
  ...quoteFields,
});
export type CreateQuoteInput = z.infer<typeof createQuoteInput>;

/** Content (title, contact, currency, items, valid until) changes only in draft; status and notes any time. */
export const updateQuoteInput = z.object({
  /** The `revision` the page showed; refused as stale when the proposal changed since, such as by the client's answer. */
  expectedRevision: z.optional(z.number().check(z.int(), z.minimum(1))),
  title: z.optional(quoteTitle),
  status: z.optional(quoteStatus),
  ...quoteFields,
});
export type UpdateQuoteInput = z.infer<typeof updateQuoteInput>;
/** The `revision` the page showed. Needed to delete a proposal that a client has answered. */
export const removeQuoteQuery = z.strictObject({ expectedRevision: z.optional(z.coerce.number().check(z.int(), z.minimum(1))) });
export type RemoveQuoteQuery = z.infer<typeof removeQuoteQuery>;

export const listQuotesQuery = z.object({
  ...listContactsQuery.shape,
  status: z.optional(quoteStatus),
});
export type ListQuotesQuery = z.infer<typeof listQuotesQuery>;

export interface Quote {
  id: string;
  /** Runs 1, 2, 3... per workspace; shown as P-0001. */
  number: number;
  title: string; contactId: string | null; status: QuoteStatus; currency: string;
  items: QuoteItem[]; subtotalPaise: number; taxPaise: number; totalPaise: number;
  notes: string | null; validUntil: string | null;
  /** Its own layout, or null for the workspace's. */
  template: DocumentTemplate | null;
  sentAt: string | null; acceptedAt: string | null; declinedAt: string | null;
  revision: number; createdAt: string; updatedAt: string;
}
export interface QuotePage { items: Quote[]; nextCursor: string | null }

// Contracts ----------------------------------------------------------------------
export const MAX_CONTRACT = 30_000;
export const contractStatus = z.enum(['draft', 'sent', 'signed', 'declined']);
export type ContractStatus = z.infer<typeof contractStatus>;
const contractTitle = z.string().check(z.trim(), z.minLength(1, 'Give the contract a title'), z.maxLength(200, 'Keep the title under 200 characters'));
const contractBody = z.string().check(z.trim(), z.maxLength(MAX_CONTRACT, `Keep it under ${MAX_CONTRACT.toLocaleString('en')} characters`));
const signature = z.string().check(z.trim(), z.minLength(1, 'Type your full name'), z.maxLength(200, 'Keep it under 200 characters'));

export const createContractInput = z.strictObject({
  /** Made by the client, so a retried create returns the same contract. */
  id: uuid({ version: 'v7', error: 'Invalid id' }),
  /** Left out, it is the quote's title. */
  title: z.optional(contractTitle), contactId: optionalRef,
  /** The quote whose client, items and total fill the starting text. */
  quoteId: optionalRef,
  /** The quote's `revision` the page showed; refused as stale when it changed since. */
  quoteRevision: z.optional(z.int().check(z.minimum(1))),
}).check(z.refine((c) => !!c.title || !!c.quoteId, { message: 'Give the contract a title', path: ['title'] }));
export type CreateContractInput = z.infer<typeof createContractInput>;
export const updateContractInput = z.strictObject({
  expectedRevision: z.int().check(z.minimum(0)), title: z.optional(contractTitle), contactId: optionalRef, body: z.optional(contractBody),
});
export type UpdateContractInput = z.infer<typeof updateContractInput>;
/** The `revision` the page showed. Needed to delete a contract that was sent: the client may have declined it since. */
export const removeContractQuery = z.strictObject({ expectedRevision: z.optional(z.coerce.number().check(z.int(), z.minimum(0))) });
export type RemoveContractQuery = z.infer<typeof removeContractQuery>;
/** Sending fixes the text; the name is whoever signs for the business. */
export const sendContractInput = z.strictObject({ expectedRevision: z.int().check(z.minimum(0)), senderName: signature });
export type SendContractInput = z.infer<typeof sendContractInput>;
export const reopenContractInput = z.strictObject({ expectedRevision: z.int().check(z.minimum(0)) });
export type ReopenContractInput = z.infer<typeof reopenContractInput>;
export const listContractsQuery = z.strictObject({
  q: listContactsQuery.shape.q, cursor: listContactsQuery.shape.cursor, status: z.optional(contractStatus),
  limit: z._default(z.coerce.number().check(z.int(), z.minimum(1), z.maximum(100)), 30),
});
export type ListContractsQuery = z.infer<typeof listContractsQuery>;

export interface ContractParty { name: string; contact: string | null; gstin: string | null; address: Record<string, string>; email: string | null; phone: string | null }
/** What both sides see. */
export interface SharedContract {
  id: string; number: string; title: string; body: string; status: ContractStatus;
  parties: { seller: ContractParty; buyer: ContractParty } | null;
  senderName: string | null; sentAt: string | null;
  signed: { name: string; email: string; at: string; /** SHA-256 of the text and both sides as sent. */ digest: string } | null;
  declinedAt: string | null;
}
export interface Contract extends SharedContract {
  contactId: string | null; contactName: string | null; quoteId: string | null; declineReason: string | null;
  /** Kept with the signature, for the team only. */
  signedFrom: { ip: string | null; browser: string | null } | null;
  revision: number; createdAt: string; updatedAt: string;
}
export type ContractRow = Pick<Contract, 'id' | 'number' | 'title' | 'status' | 'contactId' | 'contactName' | 'createdAt'>;
export interface ContractPage { items: ContractRow[]; nextCursor: string | null }
/** `portal`: whether the client can sign in to sign it. */
export interface SentContract { contract: Contract; portal: boolean; emailed: boolean }

export const signContractInput = z.strictObject({
  version: z.string().check(z.length(40)), sign: z.boolean(),
  name: z.optional(signature), agreed: z.optional(z.literal(true)),
  reason: z.optional(z.nullable(z.string().check(z.trim(), z.minLength(1, 'Write a reason'), z.maxLength(2000, 'Keep it under 2,000 characters')))),
}).check(
  z.refine((s) => !s.sign || !!s.name, { message: 'Type your full name', path: ['name'] }),
  z.refine((s) => !s.sign || s.agreed === true, { message: 'Tick the box to agree', path: ['agreed'] }),
);
export type SignContractInput = z.infer<typeof signContractInput>;

/** Filled in when a contract is made. */
export const CONTRACT_FIELDS = ['business', 'client', 'title', 'work', 'total', 'date'] as const;
export const fillContract = (text: string, values: Record<(typeof CONTRACT_FIELDS)[number], string>): string =>
  text.replace(/\{\{(business|client|title|work|total|date)\}\}/g, (_, k: (typeof CONTRACT_FIELDS)[number]) => values[k]);
/** A place still to be filled in, such as [how many days]. */
export const contractGaps = (text: string): string[] => [...new Set(text.match(/\[[^\]\n]{1,80}\]/g) ?? [])];

/** A plain starting point, not legal advice: the settings page says to have it checked. */
export const CONTRACT_STARTER = `This agreement is between {{business}} ("we", "us") and {{client}} ("you"). It starts on the day you sign it.

# 1. The work
We will do the following for you:
{{work}}
Anything not listed here is extra work. We will agree its price with you in writing before we start on it.

# 2. Price and payment
The price is {{total}}. You pay it as follows: [for example, half before we start and half on delivery]. Each invoice is due within [number] days. If a payment is late, we may pause the work until it arrives.

# 3. Time
We expect to finish by [date]. This depends on you giving us what we need, such as text, pictures, access and answers, when we ask for it.

# 4. Changes and approval
The price includes [number] rounds of changes. Tell us within [number] days of a delivery if something is not as agreed. After that we take it as approved.

# 5. Who owns the work
Once you have paid in full, the finished work is yours. Tools, code libraries, fonts and pictures from others keep their own licences. We may show the finished work as an example of what we do, unless you tell us in writing not to.

# 6. Private information
Each of us keeps the other's private information private, and uses it only for this work.

# 7. Ending early
Either of us may end this agreement with [number] days' notice in writing. You pay for the work done until then.

# 8. If something goes wrong
We fix mistakes in our work that you report within [number] days of delivery, at no cost. The most either of us owes the other under this agreement is the price above, except where the law does not allow such a limit.

# 9. The law
This agreement follows the laws of India. The courts of [city] decide any dispute.

# 10. Signing
We both agree to sign this electronically. This text is the whole agreement, and changes to it are made in writing.`;

// Projects ----------------------------------------------------------------------
export const projectStatus = z.enum(['planning', 'active', 'on_hold', 'done']);
export type ProjectStatus = z.infer<typeof projectStatus>;
const projectName = z.string().check(z.trim(), z.minLength(1, 'Give it a name'), z.maxLength(200, 'Keep the name under 200 characters'));
const projectFields = {
  contactId: optionalRef,
  status: z.optional(projectStatus),
  startOn: nullable(isoDate),
  dueOn: nullable(isoDate),
  notes: nullable(z.string().check(z.trim(), z.maxLength(5000, 'Keep notes under 5000 characters'))),
};
/** ISO dates compare as text; both set means the due date may not come first. */
const datesInOrder = (v: { startOn?: string | null; dueOn?: string | null }) => !v.startOn || !v.dueOn || v.dueOn >= v.startOn;

export const createProjectInput = z.object({
  /** Made by the client (UUIDv7) so a retried create returns the same project. */
  id: z.optional(uuid({ version: 'v7', error: 'Invalid id' })),
  name: projectName,
  ...projectFields,
}).check(z.refine(datesInOrder, { message: 'The due date comes before the start', path: ['dueOn'] }));
export type CreateProjectInput = z.infer<typeof createProjectInput>;

export const updateProjectInput = z.object({
  name: z.optional(projectName),
  ...projectFields,
}).check(z.refine(datesInOrder, { message: 'The due date comes before the start', path: ['dueOn'] }));
export type UpdateProjectInput = z.infer<typeof updateProjectInput>;

export const listProjectsQuery = z.object({
  ...listContactsQuery.shape,
  status: z.optional(projectStatus),
});
export type ListProjectsQuery = z.infer<typeof listProjectsQuery>;

const milestoneName = z.string().check(z.trim(), z.minLength(1, 'Name the milestone'), z.maxLength(200, 'Keep the name under 200 characters'));
const milestoneWeight = z.number().check(z.int(), z.minimum(1, 'Weight is 1 to 100'), z.maximum(100, 'Weight is 1 to 100'));
export const createMilestoneInput = z.object({
  id: z.optional(uuid({ version: 'v7', error: 'Invalid id' })),
  name: milestoneName,
  weight: z.optional(milestoneWeight),
  dueOn: nullable(isoDate),
  clientVisible: z.optional(z.boolean()),
});
export type CreateMilestoneInput = z.infer<typeof createMilestoneInput>;
export const updateMilestoneInput = z.object({
  name: z.optional(milestoneName),
  weight: z.optional(milestoneWeight),
  dueOn: nullable(isoDate),
  clientVisible: z.optional(z.boolean()),
  /** Ticks the milestone off, or opens it again. */
  done: z.optional(z.boolean()),
  /** Where it goes in the list, from 0; the others shift to make room. */
  position: z.optional(z.number().check(z.int(), z.minimum(0), z.maximum(10_000))),
  /** The revision the editor opened; a save from an older one is refused (milestone_changed). */
  expectedRevision: z.optional(z.number().check(z.int(), z.minimum(0))),
});
export type UpdateMilestoneInput = z.infer<typeof updateMilestoneInput>;

export interface Milestone {
  id: string; name: string; position: number; weight: number; dueOn: string | null;
  doneAt: string | null; clientVisible: boolean;
  /** Goes up by one on every change to this milestone. */
  revision: number;
}
export interface Project {
  id: string; name: string; contactId: string | null; status: ProjectStatus;
  /** The done share of milestone weights, 0 to 100. */
  progress: number;
  startOn: string | null; dueOn: string | null; notes: string | null;
  createdAt: string; updatedAt: string;
}
/** One project with its milestones in order. */
export interface ProjectDetail extends Project {
  milestones: Milestone[];
  /** How many answers the client has given on it; only goes up. */
  answers: number;
}
/** The `answers` the page showed. Needed to delete a project, or a milestone of one, that a client has answered on. */
export const removeProjectQuery = z.strictObject({ answers: z.optional(z.coerce.number().check(z.int(), z.minimum(0))) });
export type RemoveProjectQuery = z.infer<typeof removeProjectQuery>;
export interface ProjectPage { items: Project[]; nextCursor: string | null }

export const apiError = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
export type ApiError = z.infer<typeof apiError>;

/** What the API pipe and web forms need from a schema; satisfied by every Zod schema. */
export interface Validator<T> {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> } };
}

// Invoices ----------------------------------------------------------------------
export const invoiceStatus = z.enum(['draft', 'sent', 'paid', 'void']);
export type InvoiceStatus = z.infer<typeof invoiceStatus>;
export type InvoiceItem = QuoteItem;

/**
 * GST-style number for financial year `fy` (2026 = April 2026 to March 2027):
 * INV/26-27/0001. At most 16 characters, as GST allows, up to 99,999 a year.
 */
export const invoiceNumber = (fy: number, seq: number) =>
  `INV/${String(fy % 100).padStart(2, '0')}-${String((fy + 1) % 100).padStart(2, '0')}/${String(seq).padStart(4, '0')}`;

/** Places of supply by GST code. */
export const GST_PLACES: Readonly<Record<string, string>> = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi',
  '08': 'Rajasthan', '09': 'Uttar Pradesh', 10: 'Bihar', 11: 'Sikkim', 12: 'Arunachal Pradesh', 13: 'Nagaland', 14: 'Manipur', 15: 'Mizoram',
  16: 'Tripura', 17: 'Meghalaya', 18: 'Assam', 19: 'West Bengal', 20: 'Jharkhand', 21: 'Odisha', 22: 'Chhattisgarh', 23: 'Madhya Pradesh',
  24: 'Gujarat', 26: 'Dadra and Nagar Haveli and Daman and Diu', 27: 'Maharashtra', 29: 'Karnataka', 30: 'Goa', 31: 'Lakshadweep', 32: 'Kerala',
  33: 'Tamil Nadu', 34: 'Puducherry', 35: 'Andaman and Nicobar Islands', 36: 'Telangana', 37: 'Andhra Pradesh', 38: 'Ladakh',
  96: 'Outside India', 97: 'Other Territory',
};

const invoiceTitle = z.string().check(z.trim(), z.minLength(1, 'Give the invoice a title'), z.maxLength(200, 'Keep the title under 200 characters'));
const invoiceFields = {
  /** GST state code; null lets the client's address decide. */
  placeOfSupply: nullable(z.string().check(z.refine((v) => Object.hasOwn(GST_PLACES, v), 'Pick a place of supply from the list'))),
  contactId: optionalRef,
  projectId: optionalRef,
  currency: z.optional(currency),
  items: z.optional(itemList),
  notes: nullable(z.string().check(z.trim(), z.maxLength(5000, 'Keep notes under 5000 characters'))),
  dueOn: nullable(isoDate),
};

/**
 * A draft. With quoteId it bills that accepted proposal: anything not given
 * (title, client, currency, items) is copied from it.
 */
export const createInvoiceInput = z.object({
  /** Made by the client (UUIDv7) so a retried create returns the same invoice. */
  id: z.optional(uuid({ version: 'v7', error: 'Invalid id' })),
  quoteId: z.optional(uuid({ error: 'Invalid proposal' })),
  /** The proposal's `revision` the page showed; refused as stale when it changed since. */
  quoteRevision: z.optional(z.number().check(z.int(), z.minimum(1))),
  title: z.optional(invoiceTitle),
  ...invoiceFields,
}).check(z.refine((v) => v.title !== undefined || v.quoteId !== undefined, { message: 'Give the invoice a title', path: ['title'] }));
export type CreateInvoiceInput = z.infer<typeof createInvoiceInput>;

/**
 * What the invoice says (title, client, currency, items, due date) changes
 * only in draft. Status moves draft -> sent (issues it and gives it a number),
 * sent -> paid, paid -> sent and sent -> void. Notes and project any time.
 */
export const updateInvoiceInput = z.object({
  title: z.optional(invoiceTitle),
  status: z.optional(invoiceStatus),
  ...invoiceFields,
  /**
   * The revision the user saw. When given, the change applies only to that
   * version: an Issue reviewed on an older draft, or a retry of Issue after
   * the invoice was paid, is refused instead of acting on what changed.
   */
  expectedRevision: z.optional(z.number().check(z.int(), z.minimum(0))),
  /** shortcut: the version token of pages loaded before revisions (0025); drop once no cached client sends it. */
  expectedUpdatedAt: z.optional(z.iso.datetime({ error: 'Invalid version' })),
});
export type UpdateInvoiceInput = z.infer<typeof updateInvoiceInput>;

export const listInvoicesQuery = z.object({
  ...listContactsQuery.shape,
  status: z.optional(invoiceStatus),
  contactId: z.optional(uuid({ error: 'Invalid contact' })),
  projectId: z.optional(uuid({ error: 'Invalid project' })),
  retainerId: z.optional(uuid({ error: 'Invalid retainer' })),
});
export type ListInvoicesQuery = z.infer<typeof listInvoicesQuery>;

export interface Invoice {
  id: string;
  /** INV/26-27/0001 once issued; null while a draft. */
  number: string | null;
  title: string; contactId: string | null; quoteId: string | null; projectId: string | null;
  /** The retainer that made it. */
  retainerId: string | null;
  status: InvoiceStatus; currency: string;
  items: InvoiceItem[]; subtotalPaise: number; taxPaise: number; totalPaise: number;
  notes: string | null; dueOn: string | null; placeOfSupply: string | null;
  /** Its own layout, or null for the workspace's. */
  template: DocumentTemplate | null;
  /** What came in, and what of it went back. */
  paidPaise: number; refundedPaise: number;
  issuedAt: string | null; paidAt: string | null; voidedAt: string | null;
  createdAt: string; updatedAt: string;
  /** Goes up by one on every save. */
  revision: number;
}
export interface InvoicePage { items: Invoice[]; nextCursor: string | null }

// Tags --------------------------------------------------------------------------
export const TAG_COLOURS = ['gray', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink'] as const;
export type TagColour = (typeof TAG_COLOURS)[number];
/** Tags a workspace may have. */
export const MAX_TAGS = 500;
const tagName = z.string().check(
  z.trim(), z.minLength(1, 'Name the tag'), z.maxLength(40, 'Keep it under 40 characters'),
  z.refine((v) => !v.includes('\u0000'), 'Remove the null character'),
);
/**
 * The server picks the id, so a deleted tag's id never returns as another tag; a retried
 * create is still safe, since the same name gives back the same tag.
 */
export const createTagInput = z.strictObject({
  name: tagName,
  colour: z.optional(z.enum(TAG_COLOURS)),
});
export type CreateTagInput = z.infer<typeof createTagInput>;
export const updateTagInput = z.strictObject({
  name: z.optional(tagName),
  colour: z.optional(z.enum(TAG_COLOURS)),
});
export type UpdateTagInput = z.infer<typeof updateTagInput>;
export const mergeTagInput = z.strictObject({ into: uuid({ error: 'Invalid tag id' }) });
export type MergeTagInput = z.infer<typeof mergeTagInput>;
const tagIds = z.array(uuid({ error: 'Invalid tag id' })).check(z.maxLength(20, 'At most 20 tags at a time'));
/** Adds and removes tags on up to 100 records of one type: a form's save or a list's bulk action. */
export const applyTagsInput = z.strictObject({
  entity: z.enum(CUSTOM_ENTITIES),
  ids: z.array(uuid({ error: 'Invalid record id' })).check(z.minLength(1, 'Pick a record'), z.maxLength(100, 'At most 100 records at a time')),
  add: z._default(tagIds, []),
  remove: z._default(tagIds, []),
}).check(z.refine((v) => v.add.length + v.remove.length > 0, 'Add or remove a tag'));
export type ApplyTagsInput = z.infer<typeof applyTagsInput>;
export interface Tag {
  id: string; name: string; colour: TagColour;
  /** Live records carrying the tag, by type. */
  uses: Record<CustomEntity, number>;
  createdAt: string; updatedAt: string;
}
/** Links made and removed by an apply; links already as asked are not counted. */
export interface ApplyTagsResult { added: number; removed: number }

// Timeline: notes and calls, with each record's history (#42) ---------------
export const NOTE_KINDS = ['note', 'call'] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
/** What a timeline can show: notes, logged calls, and changes from the audit log. */
export const TIMELINE_KINDS = ['note', 'call', 'change'] as const;
export type TimelineKind = (typeof TIMELINE_KINDS)[number];
const noteBody = z.string().check(z.trim(), z.minLength(1, 'Write something first'), z.maxLength(10000, 'Keep it under 10,000 characters'));
const notTooFuture = (v: string) => Date.parse(v) <= Date.now() + 86_400_000;
const occurredAt = z.iso.datetime({ offset: true, error: 'Pick a date and time' }).check(z.refine(notTooFuture, 'That time is in the future'));
export const createNoteInput = z.strictObject({
  /** Made by the client (UUIDv7) so a retried add returns the same note instead of a second one. */
  id: uuid({ version: 'v7', error: 'Invalid id' }),
  entity: z.enum(CUSTOM_ENTITIES),
  recordId: uuid({ error: 'Invalid record' }),
  kind: z.enum(NOTE_KINDS),
  body: noteBody,
  /** When a call happened, if not now. */
  occurredAt: z.optional(occurredAt),
});
export type CreateNoteInput = z.infer<typeof createNoteInput>;
export const updateNoteInput = z.strictObject({
  kind: z.optional(z.enum(NOTE_KINDS)),
  body: z.optional(noteBody),
  occurredAt: z.optional(occurredAt),
}).check(z.refine((v) => Object.keys(v).length > 0, 'Nothing to change'));
export type UpdateNoteInput = z.infer<typeof updateNoteInput>;
export const timelineQuery = z.object({
  entity: z.enum(CUSTOM_ENTITIES),
  id: uuid({ error: 'Invalid record' }),
  /** Comma-separated; all kinds when left out. */
  kinds: z.optional(z.pipe(z.string().check(z.maxLength(40)), z.transform((v) => [...new Set(v.split(',').map((k) => k.trim()).filter(Boolean))]))
    .check(z.refine((v) => v.every((k) => (TIMELINE_KINDS as readonly string[]).includes(k)), 'Unknown kind'))),
  cursor: z.optional(z.string().check(z.maxLength(200))),
  limit: z._default(z.coerce.number().check(z.int(), z.minimum(1), z.maximum(100)), 30),
});
export type TimelineQuery = z.infer<typeof timelineQuery>;
/** One timeline entry, newest first. */
export interface TimelineItem {
  id: string;
  kind: TimelineKind;
  at: string;
  /** Who did it; null for the system or a removed member. */
  actorId: string | null;
  /** Notes and calls. */
  body?: string;
  /** Changes: the action, like "contact.updated" or "invoice.created", and what it was done to. */
  action?: string;
  subject?: { type: string; id: string | null };
  /** Changes: the fields an edit touched, when the log names them. */
  fields?: string[];
  /** A note or call the caller wrote, so may edit or delete. */
  mine?: boolean;
  edited?: boolean;
}
export interface TimelinePage { items: TimelineItem[]; nextCursor: string | null }
export interface Note { id: string; entity: CustomEntity; recordId: string; kind: NoteKind; body: string; authorId: string | null; occurredAt: string; createdAt: string; updatedAt: string }

// Deal pipelines (#43 part 1) -----------------------------------------------
export const STAGE_KINDS = ['open', 'won', 'lost'] as const;
export type StageKind = (typeof STAGE_KINDS)[number];
export const DEAL_STATUSES = ['open', 'won', 'lost'] as const;
export type DealStatus = (typeof DEAL_STATUSES)[number];

export const DEFAULT_PIPELINE_NAME = 'Sales';
export const DEFAULT_PIPELINE_STAGES: ReadonlyArray<{ name: string; probability: number; kind: StageKind }> = [
  { name: 'Lead in', probability: 10, kind: 'open' },
  { name: 'Qualified', probability: 25, kind: 'open' },
  { name: 'Proposal', probability: 50, kind: 'open' },
  { name: 'Negotiation', probability: 75, kind: 'open' },
  { name: 'Won', probability: 100, kind: 'won' },
  { name: 'Lost', probability: 0, kind: 'lost' },
];

const noNullChar = (v: string) => !v.includes('\u0000');
const pipelineName = z.string().check(
  z.trim(), z.minLength(1, 'Name the pipeline'), z.maxLength(60, 'Keep it under 60 characters'),
  z.refine(noNullChar, 'Remove the null character'),
);
const stageName = z.string().check(
  z.trim(), z.minLength(1, 'Name the stage'), z.maxLength(60, 'Keep it under 60 characters'),
  z.refine(noNullChar, 'Remove the null character'),
);
const stageProbability = z.number().check(z.int('Probability must be a whole number'), z.minimum(0, 'Probability is 0 to 100'), z.maximum(100, 'Probability is 0 to 100'));
const dealTitle = z.string().check(
  z.trim(), z.minLength(1, 'Give the deal a title'), z.maxLength(200, 'Keep the title under 200 characters'),
  z.refine(noNullChar, 'Remove the null character'),
);
const dealValuePaise = z.number().check(
  z.int('Value must be whole paise'), z.minimum(0, 'Value cannot be negative'), z.maximum(100_000_000_000, 'Value is too large'),
);
const lostReasonText = z.string().check(
  z.trim(), z.maxLength(500, 'Keep the reason under 500 characters'),
  z.refine(noNullChar, 'Remove the null character'),
);
const pipelineRef = uuid({ error: 'Pick a pipeline' });
const stageRef = uuid({ error: 'Pick a stage' });
/** Any UUID version: backfilled pipeline and stage ids use v4, app-created ids use v7. */
export const anyUuidParam = uuid({ error: 'Invalid id' });

export const listPipelinesQuery = z.strictObject({
  archived: z._default(z.pipe(z.enum(['true', 'false']), z.transform((v) => v === 'true')), false),
});
export type ListPipelinesQuery = z.infer<typeof listPipelinesQuery>;

export const createPipelineInput = z.strictObject({
  id: z.optional(uuid({ version: 'v7', error: 'Invalid id' })),
  name: pipelineName,
});
export type CreatePipelineInput = z.infer<typeof createPipelineInput>;

export const updatePipelineInput = z.strictObject({
  name: z.optional(pipelineName),
  archived: z.optional(z.boolean()),
});
export type UpdatePipelineInput = z.infer<typeof updatePipelineInput>;

export const createStageInput = z.strictObject({
  id: z.optional(uuid({ version: 'v7', error: 'Invalid id' })),
  name: stageName,
  probability: stageProbability,
});
export type CreateStageInput = z.infer<typeof createStageInput>;

export const updateStageInput = z.strictObject({
  name: z.optional(stageName),
  probability: z.optional(stageProbability),
  position: z.optional(z.number().check(z.int(), z.minimum(0), z.maximum(10_000))),
  archived: z.optional(z.boolean()),
});
export type UpdateStageInput = z.infer<typeof updateStageInput>;

export const createDealInput = z.strictObject({
  id: uuid({ version: 'v7', error: 'Invalid id' }),
  pipelineId: pipelineRef,
  stageId: z.optional(stageRef),
  title: dealTitle,
  contactId: optionalRef,
  companyId: optionalRef,
  valuePaise: z.optional(dealValuePaise),
  ownerId: optionalRef,
  expectedClose: nullable(isoDate),
});
export type CreateDealInput = z.infer<typeof createDealInput>;

export const updateDealInput = z.strictObject({
  expectedRevision: z.number().check(z.int(), z.minimum(0)),
  stageId: z.optional(stageRef),
  title: z.optional(dealTitle),
  contactId: optionalRef,
  companyId: optionalRef,
  valuePaise: z.optional(dealValuePaise),
  ownerId: optionalRef,
  expectedClose: nullable(isoDate),
  lostReason: nullable(lostReasonText),
});
export type UpdateDealInput = z.infer<typeof updateDealInput>;

export const listDealsQuery = z.strictObject({
  pipelineId: z.optional(pipelineRef),
  stageId: z.optional(stageRef),
  status: z.optional(z.enum(DEAL_STATUSES)),
  ownerId: z.optional(uuid({ version: 'v7', error: 'Invalid owner' })),
  contactId: z.optional(uuid({ version: 'v7', error: 'Invalid contact' })),
  q: z.optional(z.string().check(z.trim(), z.maxLength(100), z.refine(noNullChar, 'Remove the null character'))),
  cursor: z.optional(z.string().check(z.maxLength(200))),
  limit: z._default(z.coerce.number().check(z.int(), z.minimum(1), z.maximum(100)), 30),
});
export type ListDealsQuery = z.infer<typeof listDealsQuery>;

export const boardQuery = z.strictObject({
  pipelineId: pipelineRef,
});
export type BoardQuery = z.infer<typeof boardQuery>;

export interface Stage {
  id: string;
  pipelineId: string;
  name: string;
  position: number;
  probability: number;
  kind: StageKind;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Pipeline {
  id: string;
  name: string;
  position: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  stages: Stage[];
}

export interface Deal {
  id: string;
  pipelineId: string;
  stageId: string;
  title: string;
  contactId: string | null;
  contactName: string | null;
  companyId: string | null;
  companyName: string | null;
  valuePaise: number;
  currency: string;
  ownerId: string | null;
  expectedClose: string | null;
  status: DealStatus;
  lostReason: string | null;
  wonAt: string | null;
  lostAt: string | null;
  projectId: string | null;
  quoteId: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface DealPage {
  items: Deal[];
  nextCursor: string | null;
}

export interface BoardColumn {
  stage: Stage;
  count: number;
  totalPaise: number;
  deals: Deal[];
  nextCursor: string | null;
}

export interface Board {
  pipelineId: string;
  columns: BoardColumn[];
}

// Tasks ---------------------------------------------------------------------------
export const TASK_PRIORITIES = ['low', 'normal', 'high'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
/** The records a task can be about. */
export const TASK_ENTITIES = ['contact', 'company', 'lead', 'deal', 'project', 'quote', 'invoice'] as const;
export type TaskEntity = (typeof TASK_ENTITIES)[number];

const taskTitle = z.string().check(
  z.trim(), z.minLength(1, 'Say what needs doing'), z.maxLength(200, 'Keep it under 200 characters'),
  z.refine(noNullChar, 'Remove the null character'),
);
const dueTime = z.string().check(z.regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Pick a time'));
/** Date and time as the person's own clock shows them; the server turns them into a moment. */
const taskDay = isoDate.check(z.refine((v) => v >= '2000-01-01' && v < '2100-01-01', 'Pick a date in this century'));
const taskDue = { dueOn: nullable(taskDay), dueTime: nullable(dueTime) };
const timeNeedsDay = (v: { dueOn?: string | null; dueTime?: string | null }) => !v.dueTime || !!v.dueOn;
const TIME_NEEDS_DAY = { message: 'Pick a day for that time', path: ['dueOn'] };

export const createTaskInput = z.strictObject({
  /** Made by the client (UUIDv7) so a retried create returns the same task. */
  id: uuid({ version: 'v7', error: 'Invalid id' }),
  title: taskTitle,
  priority: z._default(z.enum(TASK_PRIORITIES), 'normal'),
  assigneeId: optionalRef,
  ...taskDue,
  entity: z.optional(z.enum(TASK_ENTITIES)),
  recordId: z.optional(uuid({ version: 'v7', error: 'Invalid record' })),
}).check(
  z.refine(timeNeedsDay, TIME_NEEDS_DAY),
  z.refine((v) => (v.entity === undefined) === (v.recordId === undefined), { message: 'Give both the record and its type', path: ['recordId'] }),
);
export type CreateTaskInput = z.infer<typeof createTaskInput>;

/** `dueOn` replaces the whole due time: without `dueTime` the task is due that day. */
export const updateTaskInput = z.strictObject({
  /** The version this change was made from; also for ticking it off or back on. */
  expectedRevision: z.number().check(z.int(), z.minimum(0)),
  title: z.optional(taskTitle),
  priority: z.optional(z.enum(TASK_PRIORITIES)),
  assigneeId: optionalRef,
  ...taskDue,
  done: z.optional(z.boolean()),
}).check(
  z.refine(timeNeedsDay, TIME_NEEDS_DAY),
  z.refine((v) => Object.keys(v).some((k) => k !== 'expectedRevision'), 'Nothing to change'),
);
export type UpdateTaskInput = z.infer<typeof updateTaskInput>;

export const listTasksQuery = z.strictObject({
  status: z._default(z.enum(['open', 'done']), 'open'),
  /** `now` leaves only what is overdue or due today. */
  due: z.optional(z.enum(['now'])),
  assignee: z._default(z.enum(['me', 'anyone']), 'anyone'),
  entity: z.optional(z.enum(TASK_ENTITIES)),
  recordId: z.optional(uuid({ version: 'v7', error: 'Invalid record' })),
  cursor: z.optional(z.string().check(z.maxLength(200))),
  limit: z._default(z.coerce.number().check(z.int(), z.minimum(1), z.maximum(100)), 30),
}).check(z.refine((v) => (v.entity === undefined) === (v.recordId === undefined), { message: 'Give both the record and its type', path: ['recordId'] }));
export type ListTasksQuery = z.infer<typeof listTasksQuery>;

export type TaskBucket = 'overdue' | 'today' | 'upcoming' | 'none' | 'done';
export interface Task {
  id: string; title: string; priority: TaskPriority;
  assigneeId: string | null; assigneeName: string | null;
  /** The due day and time on the reader's clock; no time means any time that day. */
  dueOn: string | null; dueTime: string | null;
  bucket: TaskBucket;
  /** What it is about; null when nothing, or when that record was deleted. */
  link: { entity: TaskEntity; id: string; name: string } | null;
  doneAt: string | null; createdAt: string;
  /** Goes up by one on every edit. */
  revision: number;
}
export interface TaskPage { items: Task[]; nextCursor: string | null }
export interface TaskCounts { overdue: number; today: number }

/** What a notice is about: a task that is due, a new lead, or a chat a visitor wrote in. */
export type Notification = { id: string; createdAt: string; readAt: string | null; /** When it woke the phones. */ pushedAt: string | null } & (
  | { kind: 'task_due'; task: Task }
  | { kind: 'lead_new'; lead: { id: string; name: string } }
  | { kind: 'message_new'; conversation: { id: string; name: string | null; preview: string } }
  | { kind: 'booking_new' | 'booking_moved' | 'booking_cancelled'; booking: { id: string; name: string; startsAt: string } }
  | { kind: 'support_reply' | 'google_broken' | 'whatsapp_alert' | 'campaign_paused' | 'client_unpaid' });
export interface NotificationList {
  unread: number; items: Notification[];
  /** Open conversations with something I have not read, counted up to 100. */
  chats: number;
  /** When this was looked up. */
  asOf: string;
}
/** `all` is said by a page that copes with kinds it does not know. One still open from before that gets the tasks only. */
export const listNotificationsQuery = z.strictObject({ all: z.optional(z.literal('1')) });
export type ListNotificationsQuery = z.infer<typeof listNotificationsQuery>;
export const readNotificationsInput = z.strictObject({
  ids: z.array(uuid({ error: 'Invalid id' })).check(z.minLength(1), z.maxLength(100)),
  /** The list's `asOf`: a chat with a message since then stays new. */
  asOf: z.optional(z.iso.datetime()),
});
export type ReadNotificationsInput = z.infer<typeof readNotificationsInput>;

/** The companies that carry pushes for Chrome, Edge, Firefox and Safari; nothing else is ever called. */
const PUSH_HOSTS = /^(fcm\.googleapis\.com|jmt17\.google\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;
export const pushSubscriptionInput = z.strictObject({
  endpoint: z.string().check(z.maxLength(1000), z.regex(/^https:\/\/[^\s]+$/, 'Not a push address'), z.refine((v) => {
    if (!URL.canParse(v)) return false;
    const u = new URL(v);
    return PUSH_HOSTS.test(u.hostname) && !u.port && !u.username && !u.password;
  }, 'Not a push address')),
});
export type PushSubscriptionInput = z.infer<typeof pushSubscriptionInput>;
/** userId: whose it was when this was asked. Someone else may have signed in on the same browser since; theirs stays. */
export const removePushInput = z.strictObject({ endpoint: pushSubscriptionInput.shape.endpoint, userId: z.optional(uuid({ error: 'Invalid id' })) });
export type RemovePushInput = z.infer<typeof removePushInput>;
/** The key a browser subscribes with; null when push is not set up on this server. */
export interface PushSetup { publicKey: string | null }

// Printed documents -----------------------------------------------------------------
export interface DocumentParty {
  name: string; contact: string | null; gstin: string | null; address: Record<string, string>;
  email: string | null; phone: string | null;
  /** GST state code, when known. */
  state: string | null;
}
/** A proposal or invoice as its client reads it. An issued invoice keeps the parties it was issued with. */
export interface PrintDocument {
  kind: 'invoice' | 'quote';
  number: string | null; title: string; status: InvoiceStatus | QuoteStatus; currency: string;
  items: QuoteItem[]; subtotalPaise: number; taxPaise: number; totalPaise: number;
  /** Issued or sent on, and due by or valid until, as the workspace's calendar has them. */
  date: string | null; until: string | null;
  seller: DocumentParty; buyer: DocumentParty | null; placeOfSupply: string | null;
  /** For the team only: issued before invoices kept their buyer, so these are the client's details from later. */
  buyerAssumed?: true;
  /** Kept from the day it was issued or sent; missing on documents from before there were any. */
  terms?: string | null; bank?: string | null;
  template: DocumentTemplate; color: string; logo: string | null;
  /** What came in so far, and where to pay the rest while a payment link is open. */
  paidPaise: number; payUrl: string | null;
}

export const DOCUMENT_TEMPLATES = ['classic', 'modern', 'minimal', 'bold', 'compact', 'detailed'] as const;
export type DocumentTemplate = (typeof DOCUMENT_TEMPLATES)[number];
export const MAX_LOGO_CHARS = 100_000;
/** A PNG no wider or taller than 1200 dots, by its own header. */
const isSmallPng = (url: string): boolean => {
  try {
    const head = Uint8Array.from(atob(url.slice(22, 22 + 32)), (c) => c.charCodeAt(0));
    if (![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => head[i] === b)) return false;
    const n = (at: number) => ((head[at]! << 24) | (head[at + 1]! << 16) | (head[at + 2]! << 8) | head[at + 3]!) >>> 0;
    return n(16) >= 1 && n(16) <= 1200 && n(20) >= 1 && n(20) <= 1200;
  } catch { return false; }
};
const logo = z.nullable(z.string().check(z.maxLength(MAX_LOGO_CHARS, 'This logo is too detailed. Use a simpler or smaller picture.'), z.regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/, 'Use a picture as the logo'), z.refine(isSmallPng, 'Use a picture as the logo')));
const blank = (max: number) => z.nullable(z.pipe(z.string().check(z.trim(), z.maxLength(max, `Keep it under ${max} characters`)), z.transform((v) => v || null)));
export const documentSettingsInput = z.strictObject({
  /** The revision being edited; 0 while nothing was saved yet. */
  expectedRevision: z.int().check(z.minimum(0)),
  template: z.enum(DOCUMENT_TEMPLATES),
  color: z.string().check(z.regex(/^#[0-9a-f]{6}$/, 'Pick a colour')),
  logo,
  invoiceTerms: blank(5000), proposalTerms: blank(5000), bankDetails: blank(1000),
  /** What new contracts start with; null for the wording that comes with the app. */
  contractText: z.optional(blank(MAX_CONTRACT)),
});
export type DocumentSettingsInput = z.infer<typeof documentSettingsInput>;
export type DocumentSettings = Omit<DocumentSettingsInput, 'expectedRevision' | 'contractText'> & { contractText: string | null; revision: number };
/** Null goes back to the workspace's own choice. */
export const documentLookInput = z.strictObject({ template: z.nullable(z.enum(DOCUMENT_TEMPLATES)) });
export type DocumentLookInput = z.infer<typeof documentLookInput>;

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => { const v = parseInt(hex.slice(i, i + 2), 16) / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** How far two colours stand apart, 1 to 21 (WCAG 2). */
export const contrast = (a: string, b: string): number => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
/** White or black, whichever reads on this colour; one of them always passes AA. */
export const textOn = (color: string): string => (contrast(color, '#ffffff') >= 4.5 ? '#ffffff' : '#000000');
/** The colour itself, darkened only as far as it takes to read as text on white. */
export const inkOf = (color: string): string => {
  let c = color;
  while (contrast(c, '#ffffff') < 4.5) c = `#${[1, 3, 5].map((i) => Math.floor(parseInt(c.slice(i, i + 2), 16) * 0.92).toString(16).padStart(2, '0')).join('')}`;
  return c;
};

/** CGST and SGST inside one state, IGST across; none for a seller without a GSTIN or a state on either side. */
export function gstKind(doc: Pick<PrintDocument, 'seller' | 'placeOfSupply'>): 'intra' | 'inter' | null {
  if (!doc.seller.gstin || !doc.seller.state || !doc.placeOfSupply) return null;
  return doc.seller.state === doc.placeOfSupply ? 'intra' : 'inter';
}

export interface GstRow { taxRateBp: number; taxablePaise: number; taxPaise: number; cgstPaise: number; sgstPaise: number }
/** Tax by rate, adding up to the document's own totals. An odd paisa goes to CGST, so the halves still add up. */
export function gstSummary(items: readonly QuoteItem[]): GstRow[] {
  const { lines } = quoteTotals(items);
  const byRate = new Map<number, GstRow>();
  items.forEach((item, n) => {
    const row = byRate.get(item.taxRateBp) ?? { taxRateBp: item.taxRateBp, taxablePaise: 0, taxPaise: 0, cgstPaise: 0, sgstPaise: 0 };
    row.taxablePaise += lines[n]!.amountPaise;
    row.taxPaise += lines[n]!.taxPaise;
    byRate.set(item.taxRateBp, row);
  });
  return [...byRate.values()].sort((a, b) => a.taxRateBp - b.taxRateBp)
    .map((r) => ({ ...r, cgstPaise: Math.ceil(r.taxPaise / 2), sgstPaise: Math.floor(r.taxPaise / 2) }));
}

const ONES = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
function words(n: number): string {
  if (n < 20) return ONES[n]!;
  if (n < 100) return [TENS[Math.floor(n / 10)], ONES[n % 10]].filter(Boolean).join('-');
  for (const [size, name] of [[10_000_000, 'crore'], [100_000, 'lakh'], [1000, 'thousand'], [100, 'hundred']] as const) {
    if (n >= size) return [words(Math.floor(n / size)), name, words(n % size)].filter(Boolean).join(' ');
  }
  return '';
}
/** ₹1,23,456.50 as "Rupees one lakh twenty-three thousand four hundred fifty-six and fifty paise only". */
export function rupeesInWords(paise: number): string {
  const rupees = Math.floor(paise / 100);
  const rest = paise % 100;
  return `Rupees ${words(rupees) || 'zero'}${rest ? ` and ${words(rest)} paise` : ''} only`;
}

export const createDocumentLinkInput = z.strictObject({
  days: z.number().check(z.int(), z.minimum(1), z.maximum(365)),
  /** For a proposal: its `sentAt` as the person sees it, so a link never opens one sent since to someone else. */
  sentAt: z.optional(z.iso.datetime()),
  /** The person has checked the buyer, on an invoice from before invoices kept who they were for. */
  checked: z.optional(z.boolean()),
  /** Also sends it to the contact it is for. */
  email: z.optional(z.boolean()),
  /** The person has agreed to send it here, where the contact has another address now than the one it was made out to. */
  emailTo: z.optional(email),
});
export type CreateDocumentLinkInput = z.infer<typeof createDocumentLinkInput>;
export interface DocumentLink { id: string; createdAt: string; expiresAt: string }
/** Returned once, when the link is made: the address is not stored and cannot be shown again. */
export interface IssuedDocumentLink { link: DocumentLink; url: string; emailed: boolean }
export const openDocumentInput = z.strictObject({ token: z.string().check(z.regex(/^[A-Za-z0-9_-]{43}$/, 'This link is incomplete. Copy the whole link and try again.')) });
export type OpenDocumentInput = z.infer<typeof openDocumentInput>;

// Forms ------------------------------------------------------------------------------
/** What a form can ask for, besides the workspace's own lead fields (`custom:<key>`). */
export const FORM_TARGETS = {
  name: { label: 'Name', type: 'text', max: 200 }, email: { label: 'Email', type: 'email', max: 254 }, phone: { label: 'Phone', type: 'phone', max: 40 },
  company: { label: 'Company', type: 'text', max: 200 }, service: { label: 'Service', type: 'text', max: 100 }, budget: { label: 'Budget', type: 'text', max: 60 },
  timeline: { label: 'Timeline', type: 'text', max: 60 }, message: { label: 'Message', type: 'long', max: 3000 }, websiteUrl: { label: 'Website', type: 'text', max: 300 },
} as const;
export type FormTarget = keyof typeof FORM_TARGETS;
export const isFormTarget = (t: string): t is FormTarget => Object.hasOwn(FORM_TARGETS, t);
/** These may offer choices instead of a blank box. */
export const FORM_CHOICE_TARGETS: readonly string[] = ['service', 'budget', 'timeline'];

const formField = z.strictObject({
  target: z.string().check(z.refine((t) => isFormTarget(t) || /^custom:[a-z][a-z0-9_]{0,39}$/.test(t), 'Pick a field from the list')),
  label: z.string().check(z.trim(), z.minLength(1, 'Give every field a label'), z.maxLength(120)),
  required: z.boolean(),
  options: z.optional(z.array(z.string().check(z.trim(), z.minLength(1), z.maxLength(60))).check(z.minLength(1), z.maxLength(30, 'At most 30 choices'))),
}).check(z.refine((f) => !f.options || FORM_CHOICE_TARGETS.includes(f.target), 'Only service, budget and timeline take choices here'));
export type FormField = z.infer<typeof formField>;
const formFields = z.array(formField).check(
  z.maxLength(30, 'At most 30 fields'),
  z.refine((f) => new Set(f.map((x) => x.target)).size === f.length, 'Each field can be on a form once'),
  z.refine((f) => f.some((x) => x.target === 'name' && x.required), 'A form always asks for a name'),
);
/** A link visitors follow. The parser also takes `https:shop.in`, which a browser reads as a page of ours, so the slashes are asked for. */
const webAddress = z.url({ protocol: /^https$/, error: 'Enter a full address starting with https://' }).check(z.regex(/^https:\/\//i, 'Enter a full address starting with https://'), z.maxLength(500));
const formShape = {
  name: z.string().check(z.trim(), z.minLength(1, 'Name the form'), z.maxLength(100)),
  fields: formFields,
  buttonLabel: z.string().check(z.trim(), z.minLength(1, 'Enter the button text'), z.maxLength(40)),
  thankYou: z.string().check(z.trim(), z.minLength(1, 'Enter a thank-you message'), z.maxLength(500)),
  /** Where a visitor goes after sending, instead of the message. */
  redirectUrl: nullable(webAddress),
};
export const createFormInput = z.strictObject({ id: z.optional(uuid({ version: 'v7', error: 'Invalid id' })), name: formShape.name });
export type CreateFormInput = z.infer<typeof createFormInput>;
export const updateFormInput = z.strictObject({
  expectedRevision: z.number().check(z.int(), z.minimum(0)),
  name: z.optional(formShape.name), fields: z.optional(formShape.fields), buttonLabel: z.optional(formShape.buttonLabel),
  thankYou: z.optional(formShape.thankYou), redirectUrl: formShape.redirectUrl, archived: z.optional(z.boolean()),
});
export type UpdateFormInput = z.infer<typeof updateFormInput>;
export interface Form {
  id: string; name: string; fields: FormField[]; buttonLabel: string; thankYou: string; redirectUrl: string | null;
  revision: number; archived: boolean; createdAt: string;
  submissions: number; lastSubmissionAt: string | null;
}

/** A form as its visitor sees it. */
export interface PublicFormField {
  target: string; label: string; required: boolean; max: number; options: string[];
  type: 'text' | 'long' | 'email' | 'phone' | 'number' | 'date' | 'select' | 'checkbox';
}
export interface PublicForm {
  id: string; name: string; businessName: string; buttonLabel: string; fields: PublicFormField[];
  /** Signed time the form was opened, sent back with the answers. */
  started: string;
}
export const submitFormInput = z.strictObject({
  /** Made by the page for this enquiry, so sending twice makes one lead. */
  id: uuid({ error: 'Invalid id' }),
  started: z.string().check(z.maxLength(100)),
  /** A box people never see. Whatever fills it in is a bot. */
  homepage: z.optional(z.string().check(z.maxLength(500))),
  /** Answers by field; a tick box sends "true". */
  values: z.record(z.string().check(z.maxLength(60)), z.string().check(z.maxLength(5000))).check(z.refine((v) => Object.keys(v).length <= 40, 'Too many answers')),
  attribution: intakeLeadInput.shape.attribution,
  turnstile,
});
export type SubmitFormInput = z.infer<typeof submitFormInput>;
export interface FormReceipt { thankYou: string; redirectUrl: string | null }

// Reports ------------------------------------------------------------------------------
/** Whole days, both included, five years at most. */
export const reportQuery = z.strictObject({ from: isoDate, to: isoDate }).check(
  z.refine((q) => q.from <= q.to, 'The first day must come before the last'),
  z.refine((q) => Date.parse(q.to) - Date.parse(q.from) <= 1826 * 86_400_000, 'Pick five years at most'),
);
export type ReportQuery = z.infer<typeof reportQuery>;
/** Home's numbers. Leads and proposals are for the last 30 days. Money comes per currency. */
export interface HomeNumbers {
  newLeads: number; newLeadsBefore: number;
  /** Someone on the team saw to half of the leads that came in by themselves faster than this; null when none has yet. */
  responseMinutes: number | null;
  proposalsSent: number; proposalsAccepted: number;
  pipeline: { pipelineId: string; pipeline: string; stageId: string; stage: string; currency: string; deals: number; valuePaise: number }[];
  invoices: { currency: string; due: number; duePaise: number; overdue: number; overduePaise: number }[];
}
export interface Reports {
  from: string; to: string;
  /** Leads that came in, and how many of them have become contacts since. */
  sources: { source: string | null; leads: number; converted: number }[];
  /** Invoices by the month they were issued; void ones are left out. */
  revenue: { month: string; currency: string; invoices: number; taxablePaise: number; taxPaise: number; totalPaise: number; paidPaise: number }[];
  /** Deals won. */
  owners: { ownerId: string | null; owner: string | null; currency: string; deals: number; valuePaise: number }[];
  /** Unpaid invoices today, by days past due. */
  receivables: { currency: string; invoices: number; notDuePaise: number; days30Paise: number; days60Paise: number; days90Paise: number; olderPaise: number; totalPaise: number }[];
}

// Retainers ---------------------------------------------------------------------
const place = invoiceFields.placeOfSupply;
const retainerFields = {
  title: z.string().check(z.trim(), z.minLength(1, 'Give the retainer a title'), z.maxLength(200, 'Keep the title under 200 characters')),
  contactId: uuid({ version: 'v7', error: 'Pick the client' }),
  items: itemList.check(z.minLength(1, 'Add at least one item')),
  /** 1 bills every month, 3 every quarter. */
  everyMonths: z.union([z.literal(1), z.literal(3)], { error: 'Pick monthly or quarterly' }),
  /** The day the next invoice is made; the ones after it are counted from here. */
  nextOn: isoDate,
  dueDays: z.number({ error: 'Enter the days to pay' }).check(z.int('Use whole days'), z.minimum(0, 'Use 0 days or more'), z.maximum(365, 'Use at most 365 days')),
  /** Issue each invoice when it is made, instead of leaving a draft to check. */
  autoIssue: z.boolean(),
};
const retainerOptions = {
  projectId: optionalRef,
  placeOfSupply: place,
  notes: invoiceFields.notes,
  /** No invoice is made after this day. */
  endsOn: nullable(isoDate),
};
export const createRetainerInput = z.strictObject({
  /** Made by the client (UUIDv7) so a retried create returns the same retainer. */
  id: uuid({ version: 'v7', error: 'Invalid id' }),
  ...retainerFields, ...retainerOptions,
  currency: z._default(currency, 'INR'),
  dueDays: z._default(retainerFields.dueDays, 15),
  autoIssue: z._default(retainerFields.autoIssue, false),
}).check(z.refine((v) => !v.endsOn || v.endsOn >= v.nextOn, { message: 'The last day must not be before the next invoice', path: ['endsOn'] }));
export type CreateRetainerInput = z.infer<typeof createRetainerInput>;

const expectedRevision = z.number().check(z.int(), z.minimum(0));
/** Applies only to the version the user saw: the retainer may have billed since. */
export const updateRetainerInput = z.extend(z.partial(z.strictObject({ ...retainerFields, ...retainerOptions, currency, paused: z.boolean() })), { expectedRevision });
export type UpdateRetainerInput = z.infer<typeof updateRetainerInput>;
/** Moves past the next invoice without making it. */
export const skipRetainerInput = z.strictObject({ expectedRevision });
export type SkipRetainerInput = z.infer<typeof skipRetainerInput>;

const pageQuery = {
  cursor: z.optional(z.string().check(z.maxLength(200))),
  limit: z._default(z.coerce.number().check(z.int(), z.minimum(1), z.maximum(100)), 30),
};
export const listRetainersQuery = z.strictObject(pageQuery);
export type ListRetainersQuery = z.infer<typeof listRetainersQuery>;
export interface Retainer {
  id: string; title: string; contactId: string; contactName: string; projectId: string | null;
  currency: string; items: InvoiceItem[]; subtotalPaise: number; taxPaise: number; totalPaise: number;
  placeOfSupply: string | null; notes: string | null;
  everyMonths: 1 | 3; nextOn: string; endsOn: string | null; dueDays: number; autoIssue: boolean;
  /** Ended: its next day would be after endsOn. */
  status: 'active' | 'paused' | 'ended';
  /** The last try to make its invoice failed; it is tried again within the hour. */
  failing: boolean;
  createdAt: string; revision: number;
}
export interface RetainerPage { items: Retainer[]; nextCursor: string | null }

// Expenses ----------------------------------------------------------------------
export const EXPENSE_CATEGORIES = ['software', 'advertising', 'contractors', 'salaries', 'travel', 'rent', 'equipment', 'fees', 'taxes', 'other'] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];
const expenseCategory = z.enum(EXPENSE_CATEGORIES, { error: 'Pick a category' });
const paise = z.number({ error: 'Enter an amount like 1499.50' }).check(z.int('Enter an amount like 1499.50'), z.minimum(0, 'Enter an amount like 1499.50'), z.maximum(100_000_000_000, 'That amount is too large'));
// Payments ------------------------------------------------------------------------------
/** How money can come in by hand; Razorpay's own payments write themselves down. */
export const PAYMENT_METHODS = ['bank_transfer', 'upi', 'cash', 'cheque', 'card', 'other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number] | 'razorpay';
const pastDay = isoDate.check(z.refine((v) => v >= '2000-01-01' && v < '2100-01-01', 'Pick a date after 2000'));
const someMoney = paise.check(z.minimum(1, 'Enter an amount like 1499.50'));
export const addPaymentInput = z.strictObject({
  id: uuid({ version: 'v7', error: 'Invalid id' }),
  invoiceId: uuid({ error: 'Pick an invoice' }),
  amountPaise: someMoney,
  method: z.enum(PAYMENT_METHODS, { error: 'Pick how it was paid' }),
  paidOn: pastDay,
  reference: nullable(z.string().check(z.trim(), z.minLength(1), z.maxLength(100, 'Keep it under 100 characters'))),
});
export type AddPaymentInput = z.infer<typeof addPaymentInput>;
export const addRefundInput = z.strictObject({
  id: uuid({ version: 'v7', error: 'Invalid id' }), amountPaise: someMoney, refundedOn: pastDay,
  /** Razorpay's id of the refund, for a payment made there. */
  providerId: z.optional(z.string().check(z.trim(), z.regex(/^rfnd_[A-Za-z0-9]{6,40}$/, 'A refund id looks like rfnd_ and then letters and digits'))),
});
export type AddRefundInput = z.infer<typeof addRefundInput>;
/** `refundedPaise` is what the screen showed as given back: a refund added since must be seen first. */
export const removePaymentQuery = z.strictObject({ refundedPaise: z.coerce.number().check(z.int(), z.minimum(0)) });
export type RemovePaymentQuery = z.infer<typeof removePaymentQuery>;
export const createPaymentLinkInput = z.strictObject({ id: uuid({ version: 'v7', error: 'Invalid id' }), amountPaise: paise.check(z.minimum(100, 'A payment link is for at least 1.00')) });
export type CreatePaymentLinkInput = z.infer<typeof createPaymentLinkInput>;
export const savePaymentAccountInput = z.strictObject({
  keyId: z.string().check(z.trim(), z.regex(/^rzp_(test|live)_[A-Za-z0-9]{6,40}$/, 'A key id looks like rzp_live_ and then letters and digits')),
  /** Left out to keep the one already saved. */
  keySecret: z.optional(z.string().check(z.trim(), z.regex(/^[A-Za-z0-9]{8,100}$/, 'Paste the key secret exactly as Razorpay shows it'))),
  autoLink: z.boolean(),
  /** Null when connecting for the first time. */
  expectedRevision: z.nullable(z.number().check(z.int(), z.minimum(1))),
});
export type SavePaymentAccountInput = z.infer<typeof savePaymentAccountInput>;
export const removePaymentAccountQuery = z.strictObject({ expectedRevision: z.coerce.number().check(z.int(), z.minimum(1)) });
export type RemovePaymentAccountQuery = z.infer<typeof removePaymentAccountQuery>;
export const listPaymentsQuery = z.strictObject({ ...pageQuery, from: z.optional(isoDate), to: z.optional(isoDate), method: z.optional(z.enum(['razorpay', ...PAYMENT_METHODS])) });
export type ListPaymentsQuery = z.infer<typeof listPaymentsQuery>;
/** The webhook secret is for owners and admins only. */
export interface PaymentAccount { id: string; keyId: string; mode: 'test' | 'live'; autoLink: boolean; refused: boolean; closing: boolean; revision: number; webhookSecret: string | null }
export interface PaymentLink { id: string; amountPaise: number; currency: string; state: 'making' | 'open' | 'paid' | 'cancelling' | 'stuck' | 'closed' | 'failed'; url: string | null; error: string | null; createdAt: string }
export interface Payment {
  id: string; invoiceId: string; invoiceTitle: string; invoiceNumber: string; amountPaise: number; refundedPaise: number; currency: string; method: PaymentMethod;
  /** How it was paid at Razorpay, and Razorpay's own id for it. */
  channel: string | null; providerId: string | null; paidOn: string; reference: string | null;
  /** Written down by hand; false when Razorpay tells us of it. */
  refundByHand: boolean;
}
export interface PaymentPage { items: Payment[]; nextCursor: string | null; totals: { currency: string; payments: number; amountPaise: number; refundedPaise: number }[] | null }
export interface InvoicePayments { payments: Payment[]; link: PaymentLink | null; canLink: boolean }

const expenseFields = {
  spentOn: isoDate.check(z.refine((v) => v >= '2000-01-01' && v < '2100-01-01', 'Pick a date after 2000')),
  category: expenseCategory,
  description: z.string().check(z.trim(), z.minLength(1, 'Say what it was for'), z.maxLength(200, 'Keep it under 200 characters')),
  /** What was paid, GST included. */
  amountPaise: paise.check(z.minimum(1, 'Enter an amount like 1499.50')),
};
const expenseOptions = {
  vendor: nullable(z.string().check(z.trim(), z.maxLength(200, 'Keep it under 200 characters'))),
  projectId: optionalRef,
  notes: nullable(z.string().check(z.trim(), z.maxLength(5000, 'Keep notes under 5000 characters'))),
};
export const createExpenseInput = z.strictObject({
  id: uuid({ version: 'v7', error: 'Invalid id' }),
  ...expenseFields, ...expenseOptions,
  currency: z._default(currency, 'INR'),
  /** The input GST within the amount. */
  gstPaise: z._default(paise, 0),
}).check(z.refine((v) => v.gstPaise <= v.amountPaise, { message: 'GST cannot be more than the amount paid', path: ['gstPaise'] }));
export type CreateExpenseInput = z.infer<typeof createExpenseInput>;
export const updateExpenseInput = z.extend(z.partial(z.strictObject({ ...expenseFields, ...expenseOptions, currency, gstPaise: paise })), { expectedRevision });
export type UpdateExpenseInput = z.infer<typeof updateExpenseInput>;
export const listExpensesQuery = z.strictObject({
  ...pageQuery,
  from: z.optional(isoDate), to: z.optional(isoDate),
  category: z.optional(expenseCategory),
  projectId: z.optional(uuid({ error: 'Invalid project' })),
});
export type ListExpensesQuery = z.infer<typeof listExpensesQuery>;
export interface Expense {
  id: string; spentOn: string; category: ExpenseCategory; description: string; vendor: string | null; currency: string;
  amountPaise: number; gstPaise: number; projectId: string | null; projectName: string | null; notes: string | null; revision: number;
}
/** Totals cover everything that matches, not only this page; null on later pages. */
export interface ExpensePage { items: Expense[]; nextCursor: string | null; totals: { currency: string; expenses: number; amountPaise: number; gstPaise: number }[] | null }

// Workflows ---------------------------------------------------------------------
/** What starts a workflow, and the kind of record it is then about. */
export const WORKFLOW_TRIGGERS = {
  lead_created: 'lead', form_submitted: 'lead', lead_status: 'lead', lead_tagged: 'lead', lead_booked: 'lead', lead_missed: 'lead',
  contact_tagged: 'contact', contact_missed: 'contact', deal_stage: 'deal', deal_won: 'deal',
  quote_sent: 'quote', project_done: 'project', invoice_overdue: 'invoice',
} as const;
export type WorkflowTriggerKind = keyof typeof WORKFLOW_TRIGGERS;
export type WorkflowSubject = (typeof WORKFLOW_TRIGGERS)[WorkflowTriggerKind];
/** What a condition may look at. Numbers compare with more and less. */
export const WORKFLOW_FIELDS: Record<WorkflowSubject, Record<string, 'text' | 'number'>> = {
  lead: { status: 'text', source: 'text', score: 'number', email: 'text', phone: 'text' },
  contact: { source: 'text', email: 'text', phone: 'text' },
  deal: { status: 'text', value: 'number' },
  quote: { status: 'text', total: 'number' },
  project: { status: 'text' },
  invoice: { status: 'text', total: 'number' },
};
/** The actions each kind of record can have done to it. Waits and conditions work for all. */
export const WORKFLOW_ACTIONS = {
  lead: ['send_email', 'send_whatsapp', 'create_task', 'set_status', 'add_tag', 'assign_owner', 'tell_webhooks'],
  contact: ['send_email', 'send_whatsapp', 'create_task', 'add_tag', 'assign_owner', 'tell_webhooks'],
  deal: ['send_email', 'send_whatsapp', 'create_task', 'assign_owner', 'tell_webhooks'],
  quote: ['send_email', 'send_whatsapp', 'create_task', 'tell_webhooks'],
  project: ['send_email', 'send_whatsapp', 'create_task', 'tell_webhooks'],
  invoice: ['send_email', 'send_whatsapp', 'create_task', 'tell_webhooks'],
} as const satisfies Record<WorkflowSubject, readonly string[]>;
export const MAX_WORKFLOW_STEPS = 30;

const stepId = z.string().check(z.regex(/^[A-Za-z0-9_-]{1,40}$/, 'Invalid step'));
const simpleSteps = [
  z.strictObject({ id: stepId, kind: z.literal('wait'), minutes: z.number({ error: 'Enter how long to wait' }).check(z.int('Use whole numbers for the wait'), z.minimum(1, 'Wait at least a minute'), z.maximum(525_600, 'Wait at most a year')) }),
  z.strictObject({ id: stepId, kind: z.literal('wait_until'), on: isoDate }),
  z.strictObject({
    id: stepId, kind: z.literal('create_task'),
    title: z.string().check(z.trim(), z.minLength(1, 'Give the task a title'), z.maxLength(200, 'Keep the title under 200 characters')),
    dueInDays: z.nullable(z.number({ error: 'Enter the days until it is due' }).check(z.int('Use whole days'), z.minimum(0, 'Use 0 days or more'), z.maximum(365, 'Use at most 365 days'))),
    priority: z.enum(['low', 'normal', 'high']), assign: z.enum(['owner', 'nobody']),
  }),
  z.strictObject({ id: stepId, kind: z.literal('set_status'), status: workingLeadStatus }),
  z.strictObject({ id: stepId, kind: z.literal('add_tag'), tagId: uuid({ version: 'v7', error: 'Pick a tag' }) }),
  z.strictObject({ id: stepId, kind: z.literal('assign_owner'), ownerId: uuid({ version: 'v7', error: 'Pick a person' }) }),
  z.strictObject({
    id: stepId, kind: z.literal('send_email'),
    subject: z.string().check(z.trim(), z.minLength(1, 'Write a subject'), z.maxLength(150, 'Keep the subject under 150 characters'), z.regex(/^[^\r\n]*$/, 'Keep the subject on one line')),
    body: z.string().check(z.trim(), z.minLength(1, 'Write the email'), z.maxLength(5000, 'Keep the email under 5000 characters')),
  }),
  z.strictObject({
    id: stepId, kind: z.literal('send_whatsapp'), templateId: uuid({ version: 'v7', error: 'Pick a WhatsApp template' }),
    params: z.array(z.string().check(z.trim(), z.minLength(1, 'Fill in every blank of the template'), z.maxLength(500))).check(z.maxLength(20)),
  }),
  z.strictObject({ id: stepId, kind: z.literal('tell_webhooks') }),
] as const;
type SimpleStep = z.infer<(typeof simpleSteps)[number]>;
interface Condition<T> { id: string; kind: 'if'; field: string; op: WorkflowOp; value: string; then: T[]; else: T[] }
export const WORKFLOW_OPS = ['is', 'is_not', 'more', 'less', 'set', 'not_set'] as const;
export type WorkflowOp = (typeof WORKFLOW_OPS)[number];
const condition = <T extends z.ZodMiniType>(step: T) => z.strictObject({
  id: stepId, kind: z.literal('if'), field: z.string().check(z.maxLength(40)), op: z.enum(WORKFLOW_OPS), value: z.string().check(z.maxLength(200)),
  then: z.array(step).check(z.maxLength(MAX_WORKFLOW_STEPS)), else: z.array(step).check(z.maxLength(MAX_WORKFLOW_STEPS)),
});
// Conditions go two deep. Spelled out instead of recursive, so no input can nest without end.
const innerStep = z.discriminatedUnion('kind', [...simpleSteps, condition(z.discriminatedUnion('kind', [...simpleSteps]))]);
const workflowStep = z.discriminatedUnion('kind', [...simpleSteps, condition(innerStep)]);
export type WorkflowStepInput = SimpleStep | Condition<SimpleStep | Condition<SimpleStep>>;

/** Every step, those inside conditions too, in the order they are read. */
export const allWorkflowSteps = (steps: readonly WorkflowStepInput[]): WorkflowStepInput[] =>
  steps.flatMap((s) => (s.kind === 'if' ? [s, ...allWorkflowSteps(s.then), ...allWorkflowSteps(s.else)] : [s]));

const workflowTrigger = z.strictObject({
  kind: z.enum(Object.keys(WORKFLOW_TRIGGERS) as [WorkflowTriggerKind, ...WorkflowTriggerKind[]]),
  /** Only this status, tag, stage, form or booking page; any when null. */
  match: z.nullable(z.string().check(z.minLength(1), z.maxLength(100))),
});
export type WorkflowTrigger = z.infer<typeof workflowTrigger>;

/** The first thing wrong with how trigger and steps go together, or null. */
export function workflowProblem(trigger: WorkflowTrigger, steps: readonly WorkflowStepInput[]): string | null {
  const subject = WORKFLOW_TRIGGERS[trigger.kind];
  const all = allWorkflowSteps(steps);
  if (all.length > MAX_WORKFLOW_STEPS) return `Use at most ${MAX_WORKFLOW_STEPS} steps`;
  if (new Set(all.map((s) => s.id)).size !== all.length) return 'Two steps have the same id';
  if (trigger.match !== null) {
    const byId: WorkflowTriggerKind[] = ['form_submitted', 'lead_tagged', 'contact_tagged', 'lead_booked', 'lead_missed', 'contact_missed', 'deal_stage'];
    if (trigger.kind === 'lead_status' ? !leadStatus.safeParse(trigger.match).success : !byId.includes(trigger.kind) || !uuid().safeParse(trigger.match).success) return 'Pick what starts it from the list';
  }
  for (const s of all) {
    if (s.kind === 'wait' || s.kind === 'wait_until') continue;
    if (s.kind !== 'if') {
      if (!(WORKFLOW_ACTIONS[subject] as readonly string[]).includes(s.kind)) return 'One of the actions does not fit what starts this workflow';
      continue;
    }
    const type = Object.hasOwn(WORKFLOW_FIELDS[subject], s.field) ? WORKFLOW_FIELDS[subject][s.field] : null;
    if (!type) return 'A condition looks at something this record does not have';
    const compares = s.op === 'more' || s.op === 'less';
    if (compares && type !== 'number') return 'Only numbers can be more or less';
    if (s.op !== 'set' && s.op !== 'not_set' && !s.value.trim()) return 'Say what the condition compares with';
    if (type === 'number' && s.op !== 'set' && s.op !== 'not_set' && !/^\d{1,12}(\.\d{1,2})?$/.test(s.value.trim())) return 'Compare with a number';
  }
  return null;
}

const workflowFields = {
  name: z.string().check(z.trim(), z.minLength(1, 'Give the workflow a name'), z.maxLength(100, 'Keep the name under 100 characters')),
  trigger: workflowTrigger,
  steps: z.array(workflowStep).check(z.maxLength(MAX_WORKFLOW_STEPS, `Use at most ${MAX_WORKFLOW_STEPS} steps`)),
};
const fits = z.superRefine((v: { trigger: WorkflowTrigger; steps: WorkflowStepInput[] }, ctx) => {
  const problem = workflowProblem(v.trigger, v.steps);
  if (problem) ctx.addIssue({ code: 'custom', message: problem, path: ['steps'], input: v.steps });
});
export const createWorkflowInput = z.strictObject({
  /** Made by the client (UUIDv7) so a retried create returns the same workflow. */
  id: uuid({ version: 'v7', error: 'Invalid id' }), ...workflowFields,
}).check(fits);
export type CreateWorkflowInput = z.infer<typeof createWorkflowInput>;
/** Saves the whole draft; runs and the published version stay as they are. */
export const updateWorkflowInput = z.strictObject({ ...workflowFields, expectedRevision }).check(fits);
export type UpdateWorkflowInput = z.infer<typeof updateWorkflowInput>;
/** Publishing puts the draft as it was seen live; turning off keeps it. */
export const workflowStateInput = z.strictObject({ live: z.boolean(), expectedRevision });
export type WorkflowStateInput = z.infer<typeof workflowStateInput>;
export const testWorkflowInput = z.strictObject({ recordId: uuid({ error: 'Pick a record' }) });
export type TestWorkflowInput = z.infer<typeof testWorkflowInput>;
export const listWorkflowsQuery = z.strictObject(pageQuery);
export type ListWorkflowsQuery = z.infer<typeof listWorkflowsQuery>;

export interface WorkflowTemplate {
  key: string; name: string; about: string;
  trigger: WorkflowTrigger; steps: WorkflowStepInput[];
}
const taskStep = (id: string, title: string, dueInDays: number, priority: 'normal' | 'high' = 'normal', assign: 'owner' | 'nobody' = 'nobody'): SimpleStep =>
  ({ id, kind: 'create_task', title, dueInDays, priority, assign });
const emailStep = (id: string, subject: string, body: string): SimpleStep => ({ id, kind: 'send_email', subject, body });
const waitDays = (id: string, days: number): SimpleStep => ({ id, kind: 'wait', minutes: days * 1440 });
/** Ready-made drafts for the gallery. */
export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [
  {
    key: 'speed-to-lead', name: 'Call new leads fast', about: 'A task to call each new lead today, and another if nobody has by the next day.',
    trigger: { kind: 'lead_created', match: null },
    steps: [taskStep('call', 'Call {name}', 0, 'high', 'owner'), waitDays('wait', 1),
      { id: 'check', kind: 'if', field: 'status', op: 'is', value: 'new', then: [taskStep('again', '{name} is still waiting for a call', 0, 'high', 'owner')], else: [] }],
  },
  {
    key: 'proposal-follow-up', name: 'Follow up on proposals', about: 'Three days after a proposal is sent, and again a week later, a task to follow up while there is no answer.',
    trigger: { kind: 'quote_sent', match: null },
    steps: [waitDays('wait', 3), {
      id: 'check', kind: 'if', field: 'status', op: 'is', value: 'sent', else: [],
      then: [taskStep('first', 'Follow up on the proposal {name}', 0), waitDays('wait2', 7),
        { id: 'check2', kind: 'if', field: 'status', op: 'is', value: 'sent', then: [taskStep('last', 'Last follow-up on the proposal {name}', 0, 'high')], else: [] }],
    }],
  },
  {
    key: 'invoice-overdue', name: 'Chase overdue invoices', about: 'The day after an invoice was due, a task to remind the client, and another a week later if it is still unpaid.',
    trigger: { kind: 'invoice_overdue', match: null },
    steps: [taskStep('remind', 'Remind the client about the invoice {name}', 0), waitDays('wait', 7),
      { id: 'check', kind: 'if', field: 'status', op: 'is', value: 'sent', then: [taskStep('call', 'Call about the unpaid invoice {name}', 0, 'high')], else: [] }],
  },
  {
    key: 'won-kickoff', name: 'Start the project after a win', about: 'When a deal is won, tasks to set up the project, send the first invoice and hold the kickoff call.',
    trigger: { kind: 'deal_won', match: null },
    steps: [taskStep('setup', 'Set up the project for {name}', 1, 'high', 'owner'), taskStep('invoice', 'Send the first invoice for {name}', 2, 'normal', 'owner'), taskStep('kickoff', 'Hold the kickoff call for {name}', 5, 'normal', 'owner')],
  },
  {
    key: 'review-request', name: 'Ask for a review', about: 'Three days after a project is done, a task to ask the client for a review.',
    trigger: { kind: 'project_done', match: null }, steps: [waitDays('wait', 3), taskStep('ask', 'Ask the client of {name} for a review', 1)],
  },
  {
    key: 'lead-reply', name: 'Reply to new leads', about: 'An email back to each new lead within a minute.',
    trigger: { kind: 'lead_created', match: null },
    steps: [emailStep('reply', 'We got your message', 'Hi {person},\n\nThank you for writing to us. Your message has reached the team and one of us will get back to you soon.\n\nIf it is urgent, reply to this email.')],
  },
  {
    key: 'no-show', name: 'Follow up on no-shows', about: 'When someone misses a meeting, an email to find another time and a task to call them the next day.',
    trigger: { kind: 'lead_missed', match: null },
    steps: [emailStep('sorry', 'Sorry we missed you', 'Hi {person},\n\nWe were expecting you for our meeting and could not reach you. Reply to this email with a time that suits you and we will set up another.'), waitDays('wait', 1),
      taskStep('call', 'Call {name} about the missed meeting', 0, 'normal', 'owner')],
  },
  {
    key: 'invoice-reminder', name: 'Remind clients of overdue invoices', about: 'An email the day after an invoice was due, and another a week later if it is still unpaid.',
    trigger: { kind: 'invoice_overdue', match: null },
    steps: [emailStep('first', 'A reminder about your invoice: {name}', 'Hi {person},\n\nThe invoice for {name} was due yesterday. If you have paid it already, thank you, and please ignore this email.\n\nIf you need another copy or have a question, just reply.'), waitDays('wait', 7),
      { id: 'check', kind: 'if', field: 'status', op: 'is', value: 'sent', else: [],
        then: [emailStep('second', 'Your invoice is still open: {name}', 'Hi {person},\n\nThe invoice for {name} is now more than a week past its due date. Please let us know when we can expect the payment.'), taskStep('call', 'Call about the unpaid invoice {name}', 1, 'high')] }],
  },
];

export type WorkflowRunStatus = 'waiting' | 'done' | 'failed' | 'stopped';
export interface Workflow {
  id: string; name: string; trigger: WorkflowTrigger; steps: WorkflowStepInput[];
  live: boolean;
  /** The draft differs from what is live. */
  unpublished: boolean;
  waiting: number; failed: number; createdAt: string; revision: number;
}
export interface WorkflowPage { items: Workflow[]; nextCursor: string | null }
export interface WorkflowRun {
  id: string; version: number; subjectType: WorkflowSubject; subjectId: string; subjectName: string | null;
  status: WorkflowRunStatus; dueAt: string; error: string | null; createdAt: string; finishedAt: string | null;
}
export interface WorkflowRunPage { items: WorkflowRun[]; nextCursor: string | null }
export interface WorkflowRunStep { n: number; stepId: string; kind: string; outcome: 'done' | 'failed'; detail: string | null; at: string }
export interface WorkflowTest { recordName: string; steps: { stepId: string; kind: string; detail: string }[] }

// Inbox and web chat --------------------------------------------------------------
export const CONVERSATION_STATUSES = ['open', 'pending', 'snoozed', 'closed'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];
const messageBody = z.string().check(z.trim(), z.minLength(1, 'Write a message'), z.maxLength(5000, 'Keep the message under 5000 characters'));
const v7Id = uuid({ version: 'v7', error: 'Invalid id' });

export const saveChatWidgetInput = z.strictObject({
  enabled: z.boolean(),
  greeting: z.string().check(z.trim(), z.minLength(1, 'Write a greeting'), z.maxLength(300, 'Keep the greeting under 300 characters')),
  assign: z.enum(['nobody', 'in_turn']),
  /** Null the first time, when there is none yet. */
  expectedRevision: z.nullable(expectedRevision),
});
export type SaveChatWidgetInput = z.infer<typeof saveChatWidgetInput>;
export interface ChatWidget { id: string; enabled: boolean; greeting: string; assign: 'nobody' | 'in_turn'; revision: number }

export const listConversationsQuery = z.strictObject({
  ...pageQuery,
  status: z._default(z.enum([...CONVERSATION_STATUSES, 'all']), 'open'),
  who: z._default(z.enum(['all', 'me', 'nobody', 'mentions']), 'all'),
  contactId: z.optional(v7Id),
  leadId: z.optional(v7Id),
});
export type ListConversationsQuery = z.infer<typeof listConversationsQuery>;
export const updateConversationInput = z.strictObject({
  status: z.optional(z.enum(CONVERSATION_STATUSES)),
  /** When it comes back; only with the status snoozed. */
  snoozedUntil: z.optional(z.iso.datetime({ error: 'Pick when it should come back' })),
  assigneeId: z.optional(z.nullable(v7Id)),
  expectedRevision,
}).check(z.refine((v) => (v.status === 'snoozed') === (v.snoozedUntil !== undefined), 'Pick when it should come back'),
  z.refine((v) => v.status !== undefined || v.assigneeId !== undefined, 'Nothing to change'));
export type UpdateConversationInput = z.infer<typeof updateConversationInput>;
const mailBody = z.string().check(z.trim(), z.minLength(1, 'Write a message'), z.maxLength(20_000, 'Keep a message under 20,000 characters'));
const mailFiles = z.array(uuid({ error: 'Invalid file' })).check(z.maxLength(10, 'Add at most 10 files'), z.refine((v) => new Set(v.map((id) => id.toLowerCase())).size === v.length, 'A file is in it twice'));
export const sendMessageInput = z.strictObject({
  /** Made by the client (UUIDv7) so a retried send is saved once. */
  id: v7Id,
  kind: z.enum(['reply', 'note']),
  body: mailBody,
  /** Files already added to this conversation; only for an email. */
  fileIds: z._default(mailFiles, []),
  /** An answer to an email names the address it was written to: someone else in the thread can write meanwhile. */
  to: z.optional(z.string().check(z.maxLength(254))),
  /** The people a note is for. */
  mentions: z._default(z.array(v7Id).check(z.maxLength(20, 'Mention at most 20 people')), []),
}).check(z.refine((v) => v.kind === 'note' || v.mentions.length === 0, 'Only notes can mention people'), z.refine((v) => v.kind === 'reply' || v.fileIds.length === 0, 'A note has no files'));
export type SendMessageInput = z.infer<typeof sendMessageInput>;
export const readConversationInput = z.strictObject({ messageId: anyUuidParam });
export type ReadConversationInput = z.infer<typeof readConversationInput>;

export interface Conversation {
  id: string; channel: 'chat' | 'email' | 'whatsapp'; name: string | null; email: string | null;
  /** Only an email has a subject and an address of ours. */
  subject: string | null; mailbox: string | null;
  /** WhatsApp only. */
  phone: string | null;
  /** WhatsApp takes free text until then, 24 hours after they last wrote. */
  answerUntil: string | null;
  /** WhatsApp only. They asked for no messages. What they write after that can be answered; nothing else goes. */
  optedOut: boolean;
  contact: { id: string; name: string } | null; lead: { id: string; name: string } | null;
  /** Whether you can answer: an email in a colleague's own mailbox only they can; `late`: only with a WhatsApp template. */
  reply: 'yes' | 'not_yours' | 'broken' | 'gone' | 'off' | 'late';
  status: ConversationStatus; snoozedUntil: string | null; assigneeId: string | null;
  preview: string; lastMessageAt: string; unread: boolean; mentioned: boolean; createdAt: string; revision: number;
  /** Set when someone asked from inside the app: the workspace they are in, and what they thought of the help. */
  customerWorkspace: string | null; rating: 'good' | 'bad' | null;
}
export interface ConversationPage { items: Conversation[]; nextCursor: string | null }
export type Delivery = 'queued' | 'sent' | 'delivered' | 'read' | 'failed';
export interface MessageFile { id: string; name: string; size: number; status: FileStatus }
export interface Message {
  id: string; direction: 'in' | 'out' | 'note'; authorId: string | null; body: string; mentions: string[]; createdAt: string;
  /** Who wrote it, by the email itself. */
  sender: string | null;
  /** A WhatsApp template, which may go at any time. */
  template: boolean;
  /** How far an answer got; null in the website chat. */
  delivery: Delivery | null; error: string | null;
  files: MessageFile[];
}
/** Newest first. */
export interface MessagePage { items: Message[]; nextCursor: string | null }

/** A new email. `mine`: from your own Gmail; `team`: from the workspace's address. */
export const composeEmailInput = z.strictObject({
  /** The conversation it starts, and its first message; both made by the client. */
  id: v7Id,
  messageId: v7Id,
  from: z.enum(['mine', 'team']),
  to: z.email('Enter an email address like name@example.com').check(z.maxLength(254)),
  subject: z.string().check(z.trim(), z.minLength(1, 'Enter a subject'), z.maxLength(200, 'Keep the subject under 200 characters')),
  body: mailBody,
  /** Files from other conversations, to pass on. */
  fileIds: z._default(mailFiles, []),
  /** Whose page it was begun on: it goes with that one, also when others have the same address. */
  contactId: z.optional(v7Id),
  leadId: z.optional(v7Id),
}).check(z.refine((v) => !(v.contactId && v.leadId), 'A contact or a lead, not both'));
export type ComposeEmailInput = z.infer<typeof composeEmailInput>;
/** The ways this workspace and you can use email here. */
export interface MailSettings {
  /** The address to forward mail to; null until an owner or admin makes one. */
  address: string | null;
  /** Whether email to workspaces reaches this server; tried once a day. */
  receiving: boolean;
  /** Emails to the address that came in and could not be read yet. */
  waiting: number;
  /** What you can send from now. */
  from: { mine: string | null; team: string | null };
}
export const savedReplyInput = z.strictObject({
  name: z.string().check(z.trim(), z.minLength(1, 'Give it a name'), z.maxLength(100, 'Keep the name under 100 characters')),
  body: z.string().check(z.trim(), z.minLength(1, 'Write the answer'), z.maxLength(5000, 'Keep it under 5,000 characters')),
});
export const createSavedReplyInput = z.extend(savedReplyInput, { id: v7Id });
export const updateSavedReplyInput = z.extend(savedReplyInput, { expectedRevision: z.number().check(z.int(), z.minimum(0)) });
export const removeSavedReplyQuery = z.strictObject({ expectedRevision: z.coerce.number().check(z.int(), z.minimum(0)) });
export type UpdateSavedReplyInput = z.infer<typeof updateSavedReplyInput>;
export type RemoveSavedReplyQuery = z.infer<typeof removeSavedReplyQuery>;
export type CreateSavedReplyInput = z.infer<typeof createSavedReplyInput>;
export interface SavedReply { id: string; name: string; body: string; revision: number }
export const MAX_SAVED_REPLIES = 200;

// WhatsApp ----------------------------------------------------------------------------
const metaId = z.string().check(z.regex(/^\d{5,30}$/, 'Invalid id'));
/** What Meta's sign-up window gives back. */
/** `replaces`: the number that was on the screen, null for none. Another one may be connected by now. */
export const connectWhatsappInput = z.strictObject({ replaces: z.nullable(metaId), code: z.string().check(z.minLength(1), z.maxLength(2000)), wabaId: metaId, numberId: metaId });
export type ConnectWhatsappInput = z.infer<typeof connectWhatsappInput>;
export interface WhatsappSettings {
  /** What the sign-up window needs; null while this server has no app at Meta. */
  signUp: { appId: string; configId: string } | null;
  account: { id: string; numberId: string; phone: string; name: string; quality: 'green' | 'yellow' | 'red' | null; broken: boolean; syncedAt: string | null } | null;
}
/** Names the number that was on the screen: another one may be connected by now. */
export const removeWhatsappQuery = z.strictObject({ id: uuid({ version: 'v7' }), numberId: metaId });
export type RemoveWhatsappQuery = z.infer<typeof removeWhatsappQuery>;
export const WHATSAPP_LANGUAGES: Readonly<Record<string, string>> = {
  en: 'English', en_US: 'English (US)', en_GB: 'English (UK)', hi: 'Hindi', bn: 'Bengali', gu: 'Gujarati', kn: 'Kannada', ml: 'Malayalam', mr: 'Marathi', pa: 'Punjabi', ta: 'Tamil', te: 'Telugu', ur: 'Urdu',
};
/** The numbered blanks of a text, {{1}} and so on, in order. */
export const templateBlanks = (body: string): number[] => [...new Set([...body.matchAll(/\{\{\s*(\d{1,3})\s*\}\}/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
/** What fills a blank: one line, as Meta wants it. */
const blankText = z.string().check(z.overwrite((v) => v.replace(/\s+/g, ' ')), z.trim(), z.minLength(1, 'Fill in every blank'), z.maxLength(500, 'Keep what goes in a blank under 500 characters'));
export const createWhatsappTemplateInput = z.strictObject({
  name: z.string().check(z.trim(), z.regex(/^[a-z0-9_]{1,100}$/, 'Use small letters, numbers and _ in the name, like order_ready')),
  language: z.string().check(z.refine((v) => Object.hasOwn(WHATSAPP_LANGUAGES, v), 'Pick a language')),
  category: z.enum(['marketing', 'utility']),
  body: z.string().check(z.trim(), z.minLength(1, 'Write the message'), z.maxLength(1024, 'Keep the message under 1,024 characters')),
  footer: z.optional(z.nullable(z.string().check(z.trim(), z.minLength(1), z.maxLength(60, 'Keep the last line under 60 characters'), z.refine((v) => !v.includes('{{'), 'The last line cannot have blanks')))),
  /** One for each blank, so that Meta sees what goes there. */
  examples: z._default(z.array(blankText).check(z.maxLength(20)), []),
}).check(
  z.refine((v) => templateBlanks(v.body).every((n, i) => n === i + 1) && !v.body.replace(/\{\{\s*\d{1,3}\s*\}\}/g, '').includes('{{'), 'Number the blanks {{1}}, {{2}} and so on'),
  z.refine((v) => templateBlanks(v.body).length === v.examples.length, 'Give an example for every blank'),
  z.refine((v) => !/^\{\{[^}]*\}\}|\{\{[^}]*\}\}[.!?]?$/.test(v.body), 'WhatsApp wants words before the first blank and after the last'),
);
export type CreateWhatsappTemplateInput = z.infer<typeof createWhatsappTemplateInput>;
export interface WhatsappTemplate {
  id: string; name: string; language: string; category: 'marketing' | 'utility' | 'authentication'; status: 'pending' | 'approved' | 'rejected' | 'paused' | 'disabled'; reason: string | null;
  body: string; footer: string | null; params: string[];
  /** False for one with parts we cannot fill, such as a picture on top. */
  usable: boolean;
}
export const whatsappTemplatesQuery = z.strictObject({ again: z.optional(z.enum(['true', 'false'])) });
export type WhatsappTemplatesQuery = z.infer<typeof whatsappTemplatesQuery>;
/** The number that was on the screen. Without it nobody can say that they agreed: it may be another one by now. */
const seenPhone = z.optional(phone);
export const sendWhatsappInput = z.strictObject({
  /** For a new conversation; one there already with this person is used instead. */
  id: v7Id,
  messageId: v7Id,
  to: z.union([z.strictObject({ contactId: anyUuidParam }), z.strictObject({ leadId: anyUuidParam }), z.strictObject({ conversationId: anyUuidParam })]),
  templateId: anyUuidParam,
  params: z._default(z.array(blankText).check(z.maxLength(20)), []),
  /** The sender says that this person agreed to get messages. Needed the first time. */
  agreed: z._default(z.boolean(), false),
  phone: seenPhone,
});
export type SendWhatsappInput = z.infer<typeof sendWhatsappInput>;
export const consentEntity = z.enum(['contact', 'lead']);
export type ConsentEntity = z.infer<typeof consentEntity>;
/** seen: the revision that was on the screen, if there was one. A STOP that came since is not undone by "they agreed". */
export const setConsentInput = z.strictObject({ channel: z.enum(['whatsapp', 'sms']), state: z.enum(['in', 'out']), seen: nullable(z.number().check(z.int(), z.minimum(0), z.maximum(2_147_483_647))), phone });
export type SetConsentInput = z.infer<typeof setConsentInput>;
export interface Consent { state: 'in' | 'out'; source: 'team' | 'person' | 'provider'; at: string; revision: number }
/** What someone said about messages to their phone; null: they never said. */
export interface Consents { phone: string | null; whatsapp: Consent | null; sms: Consent | null }

// SMS ---------------------------------------------------------------------------------
/** The kinds of blank a DLT register knows. `packages/db/src/sms.ts` fills the same ones. */
export const SMS_BLANK = /\{#(?:var|numeric|alphanumeric|url|urlott|cbn|email)#\}/g;
export const smsBlankCount = (body: string): number => body.match(SMS_BLANK)?.length ?? 0;
const dltNumber = (what: string) => z.string().check(z.trim(), z.regex(/^\d{10,25}$/, `Copy the ${what} from your DLT account: numbers only`));
export const saveSmsSenderInput = z.strictObject({
  header: z.string().check(z.trim(), z.toUpperCase(), z.regex(/^([A-Z]{6}|\d{6})$/, 'A sender id has 6 letters, like CODBLD, or 6 numbers for advertising')),
  entityId: dltNumber('entity id'),
  /** What was there on the screen: another one takes its texts along. */
  seen: z.nullable(z.strictObject({ header: z.string().check(z.maxLength(20)), entityId: z.string().check(z.maxLength(25)) })),
});
export type SaveSmsSenderInput = z.infer<typeof saveSmsSenderInput>;
export interface SmsSettings {
  /** False while this server has no account to send with. */
  on: boolean;
  /** What one part of an SMS takes from the wallet. */
  pricePaise: number;
  /** `ready`: it is added at the provider, so texts can be added and sent. */
  sender: { header: string; entityId: string; ready: boolean } | null;
}
export const createSmsTemplateInput = z.strictObject({
  id: v7Id,
  name: z.string().check(z.trim(), z.minLength(1, 'Give it a name'), z.maxLength(100)),
  kind: z.enum(['service', 'promotional']),
  dltId: dltNumber('template id'),
  /** Word for word as registered. */
  body: z.string().check(z.trim(), z.minLength(1, 'Paste the text as it was approved'), z.maxLength(1000)),
}).check(
  z.refine((v) => smsBlankCount(v.body) <= 20, 'At most 20 blanks'),
  z.refine((v) => !/\{#|#\}/.test(v.body.replace(SMS_BLANK, '')), 'Write each blank as {#var#}'),
);
export type CreateSmsTemplateInput = z.infer<typeof createSmsTemplateInput>;
export interface SmsTemplate { id: string; name: string; kind: 'service' | 'promotional'; dltId: string; body: string; blanks: number }
export const sendSmsInput = z.strictObject({
  id: v7Id,
  to: z.union([z.strictObject({ contactId: anyUuidParam }), z.strictObject({ leadId: anyUuidParam })]),
  templateId: anyUuidParam,
  params: z._default(z.array(z.string().check(z.overwrite((v) => v.replace(/\s+/g, ' ')), z.trim(), z.minLength(1, 'Fill in every blank'), z.maxLength(40, 'A blank takes at most 40 characters'))).check(z.maxLength(20)), []),
  /** The sender says that this person agreed to advertising by SMS. Needed the first time. */
  agreed: z._default(z.boolean(), false),
  phone: seenPhone,
});
export type SendSmsInput = z.infer<typeof sendSmsInput>;
export interface SmsMessage {
  id: string; phone: string; body: string; parts: number; costPaise: number; status: 'queued' | 'sent' | 'delivered' | 'failed'; error: string | null;
  /** When it goes out, while it waits. */
  sendsAt: string | null;
  author: string | null; createdAt: string;
}
export const listSmsQuery = z.strictObject({
  contactId: z.optional(anyUuidParam), leadId: z.optional(anyUuidParam),
  cursor: z.optional(z.string().check(z.maxLength(200))),
  limit: z._default(z.coerce.number().check(z.int(), z.minimum(1), z.maximum(100)), 30),
}).check(z.refine((v) => !(v.contactId && v.leadId), 'Pick a contact or a lead, not both'));
export type ListSmsQuery = z.infer<typeof listSmsQuery>;
export interface SmsPage { items: SmsMessage[]; nextCursor: string | null }
/** A sender id that whoever runs the server still has to add at the provider. */
export interface WaitingSmsSender { workspaceId: string; workspace: string; header: string; entityId: string; since: string }
export const smsSenderReadyInput = z.strictObject({ header: z.string().check(z.maxLength(6)), entityId: z.string().check(z.maxLength(30)) });
export type SmsSenderReadyInput = z.infer<typeof smsSenderReadyInput>;

/** What a visitor sends. The first message starts the conversation. */
export const visitorMessageInput = z.strictObject({
  id: v7Id,
  /** Known to this browser only: it makes the token, so a message's id, which the team sees, opens nothing. */
  key: v7Id,
  body: messageBody,
  name: z.optional(z.string().check(z.trim(), z.minLength(1, 'Enter your name'), z.maxLength(100, 'Keep your name under 100 characters'))),
  email: z.optional(z.email('Enter an email address like name@example.com').check(z.maxLength(254))),
  /** Hidden from people; a bot fills it in. */
  homepage: z.optional(z.string().check(z.maxLength(200))),
});
export type VisitorMessageInput = z.infer<typeof visitorMessageInput>;
export interface VisitorMessage { id: string; mine: boolean; author: string | null; body: string; at: string }
export interface PublicChat {
  id: string; businessName: string; greeting: string;
  /** Someone of the team has the inbox open. */
  online: boolean;
  /** The conversation this browser already has. */
  started: boolean; hasEmail: boolean; messages: VisitorMessage[];
}
/** The token opens the conversation where the browser keeps no cookie for a framed page. */
export interface VisitorReceipt { token: string }

// Help inside the app, and how the product is used ------------------------------------
export const supportMessageInput = z.strictObject({ id: v7Id, body: z.string().check(z.trim(), z.minLength(1, 'Write a message'), z.maxLength(5000)) });
export type SupportMessageInput = z.infer<typeof supportMessageInput>;
export const rateSupportInput = z.strictObject({ rating: z.enum(['good', 'bad']) });
export type RateSupportInput = z.infer<typeof rateSupportInput>;
export interface SupportChat {
  businessName: string; replyWithinHours: number; online: boolean; started: boolean; rating: 'good' | 'bad' | null; messages: VisitorMessage[];
}
/** Counts for the workspace that runs the product. Weeks start on Monday, India time. */
export interface ProductMetrics {
  workspaces: number; automated: number;
  /** Newest first; active: someone did something on three or more days of that week. */
  weeks: { starts: string; active: number; workspaces: number }[];
  /** By month of sign-up, newest first. */
  months: { starts: string; signedUp: number; activated: number; stillActive: number }[];
  actions: { action: string; times: number; workspaces: number }[];
  latest: { id: string; name: string; createdAt: string; people: number; activated: boolean; automated: boolean; lastActiveAt: string | null; activeDays: number }[];
}

// Setting up a new workspace ---------------------------------------------------------
type StarterField = Pick<CreateCustomFieldInput, 'entity' | 'key' | 'label' | 'type' | 'options'>;
export interface Starter {
  name: string; about: string;
  pipeline: { name: string; stages: [name: string, probability: number][] };
  fields: StarterField[]; tags: [name: string, colour: TagColour][];
  /** Keys of WORKFLOW_TEMPLATES, added switched off. */
  workflows: string[];
}
/** Ready-made sets for an industry. Adding one never changes what is already there. */
export const STARTERS = {
  agency: {
    name: 'Agency', about: 'Websites, marketing and design work sold as projects and retainers.',
    pipeline: { name: 'New business', stages: [['Enquiry', 10], ['Discovery call', 30], ['Proposal sent', 60], ['Negotiation', 80]] },
    fields: [{ entity: 'lead', key: 'service', label: 'Service', type: 'select', options: ['Website', 'SEO', 'Ads', 'Branding', 'Other'] }, { entity: 'lead', key: 'budget_range', label: 'Budget', type: 'select', options: ['Under ₹50,000', '₹50,000 to ₹2 lakh', 'Over ₹2 lakh'] }, { entity: 'company', key: 'current_website', label: 'Current website', type: 'text' }],
    tags: [['Retainer client', 'green'], ['Referral', 'violet'], ['Hot', 'red']], workflows: ['speed-to-lead', 'proposal-follow-up', 'invoice-overdue', 'won-kickoff', 'review-request'],
  },
  clinic: {
    name: 'Clinic', about: 'Patients, enquiries for treatments and follow-up visits.',
    pipeline: { name: 'Treatments', stages: [['Enquiry', 10], ['Consultation booked', 40], ['Consulted', 60], ['Treatment planned', 80]] },
    fields: [{ entity: 'lead', key: 'treatment', label: 'Treatment asked about', type: 'text' }, { entity: 'contact', key: 'next_visit', label: 'Next visit', type: 'date' }, { entity: 'contact', key: 'preferred_time', label: 'Preferred time', type: 'select', options: ['Morning', 'Afternoon', 'Evening'] }],
    tags: [['New patient', 'blue'], ['Follow-up due', 'amber'], ['Referral', 'violet']], workflows: ['speed-to-lead', 'invoice-overdue'],
  },
  real_estate: {
    name: 'Real estate', about: 'Buyers and tenants, site visits and bookings.',
    pipeline: { name: 'Property sales', stages: [['Enquiry', 5], ['Site visit planned', 25], ['Site visit done', 45], ['Negotiation', 70], ['Booking', 90]] },
    fields: [{ entity: 'lead', key: 'property_type', label: 'Looking for', type: 'select', options: ['Flat', 'Villa', 'Plot', 'Office', 'Shop'] }, { entity: 'lead', key: 'preferred_area', label: 'Area', type: 'text' }, { entity: 'lead', key: 'move_in', label: 'Wants to move by', type: 'date' }, { entity: 'lead', key: 'home_loan', label: 'Needs a home loan', type: 'checkbox' }],
    tags: [['Buyer', 'green'], ['Tenant', 'blue'], ['Investor', 'violet'], ['Site visit done', 'teal']], workflows: ['speed-to-lead', 'proposal-follow-up', 'invoice-overdue'],
  },
  coaching: {
    name: 'Coaching', about: 'Courses and coaching: enquiries, demo classes and enrolments.',
    pipeline: { name: 'Enrolments', stages: [['Enquiry', 10], ['Demo booked', 35], ['Demo done', 55], ['Fee discussed', 75]] },
    fields: [{ entity: 'lead', key: 'course', label: 'Course', type: 'text' }, { entity: 'lead', key: 'learning_mode', label: 'Mode', type: 'select', options: ['Online', 'In person'] }, { entity: 'contact', key: 'batch', label: 'Batch', type: 'text' }],
    tags: [['Student', 'green'], ['Parent', 'blue'], ['Alumni', 'gray']], workflows: ['speed-to-lead', 'invoice-overdue', 'review-request'],
  },
} as const satisfies Record<string, Starter>;
export type Industry = keyof typeof STARTERS;
export const applyStarterInput = z.strictObject({ industry: z.enum(Object.keys(STARTERS) as [Industry, ...Industry[]]) });
export type ApplyStarterInput = z.infer<typeof applyStarterInput>;
/** How much was new; what was there already is not counted. */
export interface StarterResult { pipelines: number; fields: number; tags: number; workflows: number }
export interface SetupState { business: boolean; leads: boolean; workflow: boolean; sample: boolean }

// Segments -------------------------------------------------------------------------------
const days = z.number({ error: 'Enter a number of days' }).check(z.int(), z.minimum(1, 'At least 1 day'), z.maximum(3650, 'At most 3650 days'));
const segmentCondition = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('tag'), op: z.enum(['is', 'is_not']), tagId: uuid({ error: 'Pick a tag' }) }),
  z.strictObject({ kind: z.literal('owner'), op: z.enum(['is', 'is_not']), ownerId: z.nullable(uuid({ error: 'Pick a person' })) }),
  z.strictObject({ kind: z.literal('filled'), op: z.enum(['is', 'is_not']), field: z.enum(['email', 'phone', 'company', 'source']) }),
  z.strictObject({ kind: z.literal('source'), op: z.enum(['is', 'is_not']), value: z.string().check(z.trim(), z.minLength(1, 'Enter a source'), z.maxLength(100)) }),
  z.strictObject({ kind: z.literal('custom'), op: z.enum(['is', 'is_not']), field: customKey, value: z.string().check(z.trim(), z.minLength(1, 'Enter a value'), z.maxLength(200)) }),
  /** Added, or with anything in their history, in the last so many days. */
  z.strictObject({ kind: z.enum(['added', 'active']), op: z.enum(['is', 'is_not']), days }),
]);
export type SegmentCondition = z.infer<typeof segmentCondition>;
export const segmentRules = z.strictObject({ match: z.enum(['all', 'any']), conditions: z.array(segmentCondition).check(z.minLength(1, 'Add a condition'), z.maxLength(10, 'At most 10 conditions')) });
export type SegmentRules = z.infer<typeof segmentRules>;
const segmentName = z.string().check(z.trim(), z.minLength(1, 'Name the segment'), z.maxLength(100));
export const createSegmentInput = z.strictObject({ id: v7Id, name: segmentName, rules: segmentRules });
export type CreateSegmentInput = z.infer<typeof createSegmentInput>;
export const updateSegmentInput = z.strictObject({ name: segmentName, rules: segmentRules, expectedRevision: z.number().check(z.int(), z.minimum(0)) });
export type UpdateSegmentInput = z.infer<typeof updateSegmentInput>;
/** Deleting names what was on the screen, so nobody's change since goes with it. */
export const deleteSeenQuery = z.strictObject({ expectedRevision: z.coerce.number().check(z.int(), z.minimum(0)) });
export type DeleteSeenQuery = z.infer<typeof deleteSeenQuery>;
export interface Segment { id: string; name: string; rules: SegmentRules; revision: number }
/** Who the rules match now: how many, and the newest few. */
export interface SegmentPreview { count: number; sample: { id: string; name: string }[] }

// AI assistant ---------------------------------------------------------------------------
export const AI_KINDS = ['draft', 'summary', 'score', 'quote'] as const;
export type AiKind = (typeof AI_KINDS)[number];
export const saveAiInput = z.strictObject({ enabled: z.boolean(), monthlyLimit: z.number('Enter a number').check(z.int('Use a whole number'), z.minimum(1, 'Allow at least 1 answer'), z.maximum(100_000, 'At most 100,000 answers')) });
/** `was`: what the screen showed, so that nobody undoes a change they have not seen. */
export const changeAiInput = z.extend(saveAiInput, { was: saveAiInput });
export type ChangeAiInput = z.infer<typeof changeAiInput>;
export interface AiSettings {
  /** False while this server has no key for it. */
  on: boolean;
  enabled: boolean;
  /** False for a while after it stopped answering: hide the buttons. */
  answering: boolean;
  /** What one answer takes from the wallet. */
  pricePaise: number;
  monthlyLimit: number; usedThisMonth: number;
}
const aiAbout = { id: v7Id, aboutId: anyUuidParam };
export const askAiInput = z.discriminatedUnion('kind', [
  z.strictObject({ ...aiAbout, kind: z.literal('draft'), about: z.literal('conversation'), hint: z.optional(z.string().check(z.trim(), z.maxLength(300, 'Keep it under 300 characters'))) }),
  z.strictObject({ ...aiAbout, kind: z.literal('summary'), about: z.enum(['conversation', 'lead', 'contact']) }),
  z.strictObject({ ...aiAbout, kind: z.literal('score'), about: z.literal('lead') }),
  z.strictObject({ ...aiAbout, kind: z.literal('quote'), about: z.literal('quote'), /** What the editor shows: prices in another one would be read wrong. */ currency: z.optional(z.string().check(z.length(3))), brief: z.string().check(z.trim(), z.minLength(10, 'Say in a sentence what the work is'), z.maxLength(2000, 'Keep it under 2,000 characters')) }),
]);
export type AskAiInput = z.infer<typeof askAiInput>;
/** What a score has to look like when it comes back. */
export const aiScore = z.object({ score: z.number().check(z.int(), z.minimum(0), z.maximum(100)), reasons: z.array(z.string().check(z.minLength(1), z.maxLength(500))).check(z.minLength(1), z.maxLength(8)) });
/** What the items of a proposal have to look like: prices in whole currency, null where the assistant was given none. */
export const aiQuote = z.object({
  items: z.array(z.object({
    description: quoteItem.shape.description, qty: quoteItem.shape.qty, taxPercent: z.number().check(z.minimum(0), z.maximum(100)),
    price: z.nullable(z.number().check(z.minimum(0), z.maximum(1_000_000_000))),
  })).check(z.minLength(1), z.maxLength(30)),
  check: z.array(z.string().check(z.minLength(1), z.maxLength(500))).check(z.maxLength(8)),
});
export interface AiQuoteItem { description: string; qty: number; unitPaise: number | null; taxRateBp: number }
export type AiAnswer = { text: string } | { score: number; reasons: string[] } | { items: AiQuoteItem[]; /** What the team should look at before sending. */ check: string[] };

// Campaigns ------------------------------------------------------------------------------
/** What stands for the person in a campaign. `packages/db/src/campaigns.ts` fills the same ones. */
export const CAMPAIGN_FIELDS = { name: 'Full name', first_name: 'First name', company: 'Company', business: 'Your business' } as const;
const campaignWait = z.number('Enter a number of days').check(z.int('Use whole days'), z.minimum(0, 'Use 0 days or more'), z.maximum(90, 'At most 90 days between messages'));
const campaignFillText = (what: string, max: number) => z.string().check(z.trim(), z.minLength(1, `Write the ${what}`), z.maxLength(max, `Keep the ${what} under ${max.toLocaleString('en')} characters`));
const campaignParams = z.array(blankText).check(z.maxLength(20));
export const campaignStep = z.discriminatedUnion('channel', [
  z.strictObject({ channel: z.literal('email'), waitDays: campaignWait, subject: campaignFillText('subject', 200).check(z.refine((v) => !/[\r\n]/.test(v), 'Keep the subject on one line')), body: campaignFillText('message', 5000) }),
  z.strictObject({ channel: z.literal('whatsapp'), waitDays: campaignWait, templateId: uuid({ error: 'Pick a template' }), params: campaignParams }),
  z.strictObject({ channel: z.literal('sms'), waitDays: campaignWait, templateId: uuid({ error: 'Pick a text' }), params: campaignParams }),
]);
export type CampaignStep = z.infer<typeof campaignStep>;
const campaignSteps = z.array(campaignStep).check(z.minLength(1, 'Add a message'), z.maxLength(10, 'At most 10 messages'), z.refine((s) => !s[0] || s[0].waitDays === 0, 'The first message goes out when the campaign starts'));
const campaignContent = { name: z.string().check(z.trim(), z.minLength(1, 'Name the campaign'), z.maxLength(100)), segmentId: uuid({ error: 'Pick a segment' }), steps: campaignSteps };
const campaignRevision = z.number().check(z.int(), z.minimum(0));
export const createCampaignInput = z.strictObject({ id: v7Id, ...campaignContent });
export type CreateCampaignInput = z.infer<typeof createCampaignInput>;
export const updateCampaignInput = z.strictObject({ ...campaignContent, expectedRevision: campaignRevision });
export type UpdateCampaignInput = z.infer<typeof updateCampaignInput>;
export const removeCampaignQuery = z.strictObject({ expectedRevision: z.coerce.number().check(z.int(), z.minimum(0)) });
export type RemoveCampaignQuery = z.infer<typeof removeCampaignQuery>;
/** draft: takes a scheduled one back. */
export const campaignActionInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), expectedRevision: campaignRevision, startsAt: z.optional(z.iso.datetime({ error: 'Pick a date and time' })) }),
  z.strictObject({ action: z.enum(['draft', 'pause', 'resume', 'stop']), expectedRevision: campaignRevision }),
]);
export type CampaignActionInput = z.infer<typeof campaignActionInput>;
export const listCampaignsQuery = z.strictObject({ cursor: z.optional(z.string().check(z.maxLength(200))), limit: z._default(z.coerce.number().check(z.int(), z.minimum(1), z.maximum(100)), 30) });
export type ListCampaignsQuery = z.infer<typeof listCampaignsQuery>;
export type CampaignStatus = 'draft' | 'scheduled' | 'running' | 'paused' | 'done' | 'stopped';
export type CampaignPauseReason = 'person' | 'wallet_empty' | 'wallet_capped' | 'segment' | 'channel' | 'sender' | 'confirm_email';
export type CampaignSkip = 'no_address' | 'no_consent' | 'same_address' | 'blank' | 'bounced';
export interface CampaignSummary {
  id: string; name: string; segment: { id: string; name: string; deleted: boolean }; status: CampaignStatus; pauseReason: CampaignPauseReason | null;
  /** How many messages it has. */
  length: number;
  /** Who was in the segment when it started; 0 before. */
  people: number;
  startsAt: string | null; finishedAt: string | null; createdAt: string;
}
export interface CampaignPage { items: CampaignSummary[]; nextCursor: string | null }
export interface CampaignStepReport { waiting: number; sent: number; failed: number; skipped: Partial<Record<CampaignSkip, number>> }
export interface Campaign extends CampaignSummary {
  steps: CampaignStep[]; revision: number;
  /** One for each message. */
  report: CampaignStepReport[];
  /** Where the people are. */
  now: { active: number; done: number; optedOut: number; deleted: number };
}

// Landing pages ------------------------------------------------------------------------
const blockText = (max: number, message: string) => z.string().check(z.trim(), z.minLength(1, message), z.maxLength(max));
const landingBlock = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('heading'), text: blockText(150, 'A heading is empty') }),
  z.strictObject({ kind: z.literal('text'), text: blockText(3000, 'A text block is empty') }),
  z.strictObject({ kind: z.literal('points'), items: z.array(blockText(200, 'A point is empty')).check(z.minLength(1, 'A list needs a point'), z.maxLength(12, 'At most 12 points in a list')) }),
  z.strictObject({ kind: z.literal('quote'), text: blockText(600, 'A quote is empty'), by: z.string().check(z.trim(), z.maxLength(100)) }),
  /** Goes to another landing page when `pageId` is set, else to `url`. */
  z.strictObject({
    kind: z.literal('button'), label: blockText(40, 'A button needs a label'), pageId: z.nullable(uuid({ error: 'Pick a page' })),
    url: z.nullable(webAddress),
  }).check(z.refine((b) => (b.pageId === null) !== (b.url === null), 'Say where the button goes')),
  /** After sending, the visitor goes to `nextPageId`, or sees the form's own thank-you. */
  z.strictObject({ kind: z.literal('form'), formId: uuid({ error: 'Pick a form' }), nextPageId: z.nullable(uuid({ error: 'Pick a page' })) }),
  z.strictObject({ kind: z.literal('booking'), bookingPageId: uuid({ error: 'Pick a booking page' }) }),
]);
export type LandingBlock = z.infer<typeof landingBlock>;
const landingTitle = blockText(100, 'Name the page');
export const createLandingPageInput = z.strictObject({ id: v7Id, title: landingTitle });
export type CreateLandingPageInput = z.infer<typeof createLandingPageInput>;
export const updateLandingPageInput = z.strictObject({
  expectedRevision: z.number().check(z.int(), z.minimum(0)),
  title: z.optional(landingTitle),
  description: z.optional(z.string().check(z.trim(), z.maxLength(200))),
  blocks: z.optional(z.array(landingBlock).check(z.maxLength(40, 'At most 40 blocks'))),
  /** true puts the saved page in front of visitors, false takes it away. */
  published: z.optional(z.boolean()),
});
export type UpdateLandingPageInput = z.infer<typeof updateLandingPageInput>;
export interface LandingPageSummary {
  id: string; title: string; publishedAt: string | null;
  /** In the last 30 days: visits, and leads that came from the page. */
  visits: number; leads: number;
}
export interface LandingPage extends LandingPageSummary {
  description: string; blocks: LandingBlock[]; revision: number;
  /** Published, but edited since. */
  changed: boolean;
}
export interface PublicLandingPage { id: string; businessName: string; title: string; description: string; blocks: LandingBlock[] }

// Booking pages and meetings -------------------------------------------------------------
const dayHours = z.array(z.tuple([z.number().check(z.int(), z.minimum(0), z.maximum(1440)), z.number().check(z.int(), z.minimum(0), z.maximum(1440))])).check(
  z.maxLength(5, 'At most 5 spells a day'),
  z.refine((d) => d.every(([from, to], i) => from < to && (i === 0 || from >= d[i - 1]![1])), 'Each spell must end after it starts, and start after the one before ends'),
);
const bookingQuestion = z.strictObject({ label: z.string().check(z.trim(), z.minLength(1, 'Enter the question'), z.maxLength(200)), required: z.boolean() });
export type BookingQuestion = z.infer<typeof bookingQuestion>;
const minutes = (min: number, max: number, what: string) => z.number({ error: what }).check(z.int(what), z.minimum(min, what), z.maximum(max, what));
const bookingPageName = z.string().check(z.trim(), z.minLength(1, 'Name the page'), z.maxLength(100));
export const createBookingPageInput = z.strictObject({ id: v7Id, name: bookingPageName });
export type CreateBookingPageInput = z.infer<typeof createBookingPageInput>;
export const updateBookingPageInput = z.strictObject({
  expectedRevision: z.number().check(z.int(), z.minimum(0)),
  name: z.optional(bookingPageName),
  description: nullable(z.string().check(z.maxLength(1000))),
  ownerId: z.optional(uuid({ error: 'Pick a person' })),
  durationMin: z.optional(minutes(5, 480, 'A meeting lasts 5 minutes to 8 hours')),
  bufferMin: z.optional(minutes(0, 240, 'The gap is at most 4 hours')),
  noticeMin: z.optional(minutes(0, 43200, 'Notice is at most 30 days')),
  daysAhead: z.optional(minutes(1, 180, 'Between 1 and 180 days ahead')),
  maxPerDay: z.optional(z.nullable(minutes(1, 50, 'Between 1 and 50 meetings a day'))),
  timeZone: z.optional(z.string().check(z.refine(isTimeZone, 'Pick a time zone from the list'))),
  /** Monday to Sunday, in minutes of the day. */
  hours: z.optional(z.array(dayHours).check(z.length(7))),
  questions: z.optional(z.array(bookingQuestion).check(z.maxLength(10, 'At most 10 questions'))),
  location: nullable(z.string().check(z.maxLength(500))),
  archived: z.optional(z.boolean()),
});
export type UpdateBookingPageInput = z.infer<typeof updateBookingPageInput>;
export interface BookingPage {
  id: string; name: string; description: string | null; ownerId: string | null; ownerName: string | null;
  durationMin: number; bufferMin: number; noticeMin: number; daysAhead: number; maxPerDay: number | null;
  timeZone: string; hours: [number, number][][]; questions: BookingQuestion[]; location: string | null;
  revision: number; archived: boolean; upcoming: number;
}
export type BookingStatus = 'booked' | 'cancelled' | 'no_show';
/** A meeting as the team sees it. */
export interface Booking {
  id: string; pageName: string; startsAt: string; endsAt: string; status: BookingStatus; cancelledBy: 'visitor' | 'team' | null;
  name: string; email: string; phone: string | null; answers: { question: string; answer: string }[]; timeZone: string;
  /** The same person has another meeting in this time, which can happen when someone left and theirs were passed on. */
  overlaps: boolean;
  ownerName: string | null; link: { entity: 'contact' | 'lead'; id: string }; revision: number;
}
export interface BookingList { items: Booking[]; nextCursor: string | null }
export const listBookingsQuery = z.strictObject({ when: z._default(z.enum(['upcoming', 'past']), 'upcoming'), cursor: z.optional(z.string().check(z.maxLength(200))) });
export type ListBookingsQuery = z.infer<typeof listBookingsQuery>;
export const setBookingStatusInput = z.strictObject({ status: z.enum(['cancelled', 'no_show']), expectedRevision: z.number().check(z.int(), z.minimum(0)) });
export type SetBookingStatusInput = z.infer<typeof setBookingStatusInput>;

/** A booking page as its visitor sees it. */
export interface PublicBookingPage {
  id: string; name: string; businessName: string; host: string | null; description: string | null;
  durationMin: number; daysAhead: number; timeZone: string; questions: BookingQuestion[]; started: string;
}
export const bookingTimesQuery = z.strictObject({ from: isoDate, to: isoDate });
export type BookingTimesQuery = z.infer<typeof bookingTimesQuery>;
export interface BookingTimes { times: string[] }
export const makeBookingInput = z.strictObject({
  /** Made by the page for this booking, so sending twice books once. */
  id: v7Id,
  started: z.string().check(z.maxLength(100)),
  homepage: z.optional(z.string().check(z.maxLength(500))),
  startsAt: z.iso.datetime({ error: 'Pick a time' }),
  name: intakeLeadInput.shape.name,
  email,
  phone: intakeLeadInput.shape.phone,
  answers: z.array(z.string().check(z.maxLength(1000, 'Keep each answer under 1000 characters'))).check(z.maxLength(10)),
  timeZone: z.string().check(z.refine(isTimeZone, 'Unknown time zone')),
  attribution: intakeLeadInput.shape.attribution,
});
export type MakeBookingInput = z.infer<typeof makeBookingInput>;
/** Whoever has the token may see, move and cancel the meeting. */
const bookingToken = { id: uuid({ error: 'Invalid id' }), token: z.string().check(z.maxLength(100)) };
export const openBookingInput = z.strictObject(bookingToken);
export type OpenBookingInput = z.infer<typeof openBookingInput>;
export const moveBookingInput = z.strictObject({ ...bookingToken, startsAt: z.iso.datetime({ error: 'Pick a time' }) });
export type MoveBookingInput = z.infer<typeof moveBookingInput>;
/** A meeting as its visitor sees it. */
export interface BookingReceipt {
  id: string; token: string; startsAt: string; endsAt: string; status: BookingStatus; name: string; timeZone: string;
  location: string | null;
  /** A video link is being made and is not here yet. */
  meetSoon: boolean;
  pageId: string; pageName: string; businessName: string; host: string | null;
}

// Google -------------------------------------------------------------------------------
/** My own Google account in this workspace. */
export interface GoogleConnection {
  email: string; broken: boolean; connectedAt: string; calendar: boolean; mail: boolean;
  /** Mail with anyone, instead of only contacts and leads. */
  mailAll: boolean;
  /** When the mailbox was last read; null before the first time. */
  mailAt: string | null;
  /** Older mail is still coming in. */
  reading: boolean;
}
/** What to connect Google for: all of it each time, as Google gives one permission for everything. */
export const startGoogleInput = z.strictObject({ calendar: z.boolean(), mail: z.boolean() }).check(z.refine((v) => v.calendar || v.mail, 'Pick what to connect'));
export type StartGoogleInput = z.infer<typeof startGoogleInput>;
/** Turning something on needs Google's page; turning it off does not. */
export const updateGoogleInput = z.strictObject({ calendar: z.optional(z.literal(false)), mail: z.optional(z.literal(false)), mailAll: z.optional(z.boolean()) })
  .check(z.refine((v) => Object.keys(v).length > 0, 'Nothing to change'));
export type UpdateGoogleInput = z.infer<typeof updateGoogleInput>;
/** What Google sends back in the address. */
export const finishGoogleInput = z.strictObject({ code: z.string().check(z.minLength(1), z.maxLength(2000)), state: z.string().check(z.regex(/^\d{13}\.(?:c|m|cm)\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?:\.[A-Za-z0-9_-]{4,260})?$/, 'This link is incomplete. Connect again.')) });
export type FinishGoogleInput = z.infer<typeof finishGoogleInput>;

// Agency mode --------------------------------------------------------------------------
/** What a snapshot holds: how a workspace is set up, never its records. */
export interface SetupContent {
  pipelines: { name: string; stages: { name: string; probability: number; kind: 'open' | 'won' | 'lost' }[] }[];
  fields: { entity: string; key: string; label: string; type: string; options: string[] }[];
  tags: { name: string; colour: string }[];
  workflows: { name: string; trigger: WorkflowTrigger; steps: WorkflowStepInput[] }[];
}
const workspaceTitle = z.string().check(z.trim(), z.minLength(1, 'Enter a name'), z.maxLength(120));
export const createAccountInput = z.strictObject({ id: v7Id, name: workspaceTitle, snapshotId: nullable(v7Id) });
export type CreateAccountInput = z.infer<typeof createAccountInput>;
export const addAgencyPersonInput = z.strictObject({ userId: uuid({ error: 'Invalid id' }), role: z.enum(['owner', 'admin']) });
export type AddAgencyPersonInput = z.infer<typeof addAgencyPersonInput>;
/** ownerId: whom it was handed to on the screen; refused when they are no owner there any more. keepIds: who of those the agency invited is the client's and stays. */
export const releaseAccountInput = z.strictObject({ ownerId: uuid({ error: 'Invalid id' }), keepIds: z.array(uuid({ error: 'Invalid id' })).check(z.maxLength(1000)) });
export type ReleaseAccountInput = z.infer<typeof releaseAccountInput>;
export const createSnapshotInput = z.strictObject({ id: v7Id, name: z.string().check(z.trim(), z.minLength(1, 'Enter a name'), z.maxLength(100)) });
export type CreateSnapshotInput = z.infer<typeof createSnapshotInput>;
export const pushSnapshotInput = z.strictObject({ workspaceIds: z.array(uuid({ error: 'Invalid id' })).check(z.minLength(1, 'Pick a workspace'), z.maxLength(100)) });
export type PushSnapshotInput = z.infer<typeof pushSnapshotInput>;
/** role: what you are there; null when its owner took you out. owners: whom you can hand it over to. invited: whom your agency invited, who lose their access then unless you say they stay. */
export interface AgencyAccount { id: string; name: string; createdAt: string; people: number; leads: number; lastActiveAt: string | null; role: Role | null; owners: { userId: string; name: string; email: string }[]; invited: { userId: string; name: string; email: string }[] }
export interface AgencyPerson { userId: string; name: string; email: string; role: 'owner' | 'admin' }
/** keptIn: workspaces they are the only owner of, which they stay in. */
export interface AgencyPersonRemoved { keptIn: string[] }
export interface Snapshot { id: string; name: string; createdAt: string; pipelines: number; fields: number; tags: number; workflows: number }
export interface Agency { role: 'owner' | 'admin'; accounts: AgencyAccount[]; people: AgencyPerson[]; snapshots: Snapshot[] }
/** skipped: workflows that name a tag, stage, form or person of this workspace, which another does not have. */
export interface SnapshotTaken { snapshot: Snapshot; skipped: string[] }
/** added is null where it could not be added. */
export interface SnapshotPushed { results: { id: string; name: string; added: StarterResult | null }[] }

// Rebilling: an agency charges its clients ----------------------------------------------
/** In hundredths of a percent, on top of what the usage costs the agency. */
const markupBp = z.number({ error: 'Enter a markup' }).check(z.int('Use at most 2 decimals'), z.minimum(0, 'Use 0% or more'), z.maximum(100_000, 'Use at most 1000%'));
export const startRebillingInput = z.strictObject({
  accountId: uuid({ version: 'v7', error: 'Pick a client workspace' }),
  markupBp,
  /** The monthly bill, made in the open workspace. */
  retainer: createRetainerInput,
}).check(z.refine((v) => v.retainer.currency === 'INR', { message: 'Clients are billed in rupees', path: ['retainer', 'currency'] }),
  z.refine((v) => v.retainer.items.length < 100, { message: 'Keep it under 100 items', path: ['retainer', 'items'] }));
export type StartRebillingInput = z.infer<typeof startRebillingInput>;
/** `wasBp`: the markup the screen showed, so that nobody undoes a change they have not seen. */
export const updateRebillingInput = z.strictObject({ markupBp, wasBp: markupBp });
export type UpdateRebillingInput = z.infer<typeof updateRebillingInput>;
/** nextMarkupBp takes over after the next bill. The usage is what the next bill will hold so far. */
export interface Rebilling {
  retainerId: string; accountId: string; accountName: string; contactName: string; currency: string; pricePaise: number; everyMonths: 1 | 3; nextOn: string;
  status: 'active' | 'paused' | 'ended'; failing: boolean; markupBp: number; nextMarkupBp: number | null; usage: { costPaise: number; pricePaise: number; about: string };
}
export const rebillingReportQuery = z.strictObject({ from: isoDate, to: isoDate }).check(
  z.refine((v) => v.from <= v.to, { message: 'The last day must not be before the first', path: ['to'] }));
export type RebillingReportQuery = z.infer<typeof rebillingReportQuery>;
/** Without GST, except due. Margin is what was charged, less refunds and what the usage cost. Drafts are not charged yet and only counted. */
export interface RebillingReportRow {
  accountId: string; accountName: string | null; bills: number; drafts: number;
  chargedPaise: number; refundedPaise: number; costPaise: number; marginPaise: number; duePaise: number;
}
export interface RebillingReport { rows: RebillingReportRow[] }

// Client portal ----------------------------------------------------------------------
const portalToken = z.string().check(z.minLength(20, 'This link is incomplete'), z.maxLength(200));
const totpCode = z.string().check(z.trim(), z.regex(/^\d{6}$/, 'Enter the 6-digit code from your app'));
export const portalSignInInput = z.strictObject({
  workspaceId: uuid({ error: 'This address is incomplete' }), email,
  password: z.string().check(z.minLength(1, 'Enter your password'), z.maxLength(200)),
  /** Asked for after the password, by those who turned two-factor sign-in on. */
  code: z.optional(totpCode),
});
export type PortalSignInInput = z.infer<typeof portalSignInInput>;
/** What the sign-in form asks for after the password: nobody is signed in yet, so it knows no `userId`. */
export const portalSignInCodeInput = z.strictObject({ code: totpCode });
/** `userId`: whose page it is. Another client may have signed in from a second tab since. */
export const portalSetupInput = z.strictObject({ userId: uuid() });
export type PortalSetupInput = z.infer<typeof portalSetupInput>;
export const portalCodeInput = z.strictObject({ userId: uuid(), code: totpCode });
export type PortalCodeInput = z.infer<typeof portalCodeInput>;
export const portalLinkInput = z.strictObject({ token: portalToken });
export type PortalLinkInput = z.infer<typeof portalLinkInput>;
export const portalPasswordInput = z.strictObject({ token: portalToken, password });
export type PortalPasswordInput = z.infer<typeof portalPasswordInput>;
/** `version` is the one shown to the client; an answer about an older one is refused. */
export const portalAnswerInput = z.strictObject({
  id: v7Id, kind: z.enum(['quote', 'milestone']), recordId: uuid({ error: 'Invalid id' }), version: z.string().check(z.minLength(1), z.maxLength(40)),
  answer: z.enum(['accepted', 'declined', 'approved', 'changes']),
  comment: z.optional(z.nullable(z.string().check(z.trim(), z.minLength(1, 'Write a comment'), z.maxLength(2000, 'Keep it under 2,000 characters')))),
}).check(
  z.refine((a) => (a.kind === 'quote') === (a.answer === 'accepted' || a.answer === 'declined'), 'That answer does not fit'),
  z.refine((a) => a.answer !== 'changes' || !!a.comment, 'Say what should change'),
);
export type PortalAnswerInput = z.infer<typeof portalAnswerInput>;
export type ClientAnswerKind = PortalAnswerInput['answer'];

/** `checkedEmail`: the login moves to this address of the contact, and that is the same client. */
export const portalInviteInput = z.nullish(z.strictObject({ checkedEmail: z.optional(z.string().check(z.maxLength(254))) }));
export type PortalInviteInput = z.infer<typeof portalInviteInput>;

export interface PortalLinkPreview { email: string; business: string }
/** Where to go after signing in with a link. */
export interface PortalEntry { workspaceId: string }
export interface PortalMilestone { id: string; name: string; dueOn: string | null; doneAt: string | null; version: string; answer: { answer: ClientAnswerKind; comment: string | null; at: string; current: boolean } | null }
export interface PortalFile { id: string; name: string; size: number; createdAt: string }
export interface PortalProject { id: string; name: string; status: ProjectStatus; progress: number; startOn: string | null; dueOn: string | null; milestones: PortalMilestone[]; files: PortalFile[] }
export interface PortalQuote { id: string; number: string; title: string; status: QuoteStatus; currency: string; totalPaise: number; validUntil: string | null; version: string }
export interface PortalInvoice { id: string; number: string; title: string; status: 'sent' | 'paid' | 'void'; currency: string; totalPaise: number; dueOn: string | null }
export interface PortalContract { id: string; number: string; title: string; status: Exclude<ContractStatus, 'draft'>; sentAt: string }
/** `version` goes back with the signature, so nobody signs a text they did not see. */
export interface PortalContractView { contract: SharedContract; version: string }
export interface PortalHome { contracts: PortalContract[]; workspaceId: string; userId: string; /** Whether signing in needs a code too. */ mfa: boolean; name: string; email: string; business: string; projects: PortalProject[]; quotes: PortalQuote[]; invoices: PortalInvoice[] }

/** Seen by the team: a contact's portal access, or null when never invited. */
export interface PortalAccess { email: string; active: boolean; ready: boolean; linkExpiresAt: string | null; lastSignInAt: string | null; mfa: boolean }
export interface IssuedPortalLink { access: PortalAccess; url: string; emailed: boolean }
export interface ClientAnswer { id: string; signedAs: string; subject: string; answer: ClientAnswerKind; comment: string | null; /** About the work as it is now, not an earlier version. */ current: boolean; createdAt: string }

// The public API and webhooks ----------------------------------------------------------
export const API_RESOURCES = ['leads', 'contacts', 'companies', 'deals', 'tasks', 'projects', 'proposals', 'invoices', 'webhooks'] as const;
export type ApiResource = (typeof API_RESOURCES)[number];
export type ApiScope = `${ApiResource}:${'read' | 'write'}`;
export const API_SCOPES = API_RESOURCES.flatMap((r) => [`${r}:read`, `${r}:write`]) as ApiScope[];

/** What the Zapier app and the n8n node use. */
export const CONNECTOR_SCOPES = API_SCOPES.filter((s) => s.endsWith(':read') || !/^(projects|proposals|invoices):/.test(s));

export const createApiKeyInput = z.strictObject({
  id: v7Id,
  name: z.string().check(z.trim(), z.minLength(1, 'Give the key a name, like Zapier'), z.maxLength(60, 'Keep it under 60 characters')),
  scopes: z.array(z.enum(API_SCOPES as [ApiScope, ...ApiScope[]])).check(
    z.minLength(1, 'Pick at least one thing the key may do'), z.maxLength(API_SCOPES.length), z.refine((v) => new Set(v).size === v.length, 'Pick each once')),
});
export type CreateApiKeyInput = z.infer<typeof createApiKeyInput>;
export interface ApiKey {
  id: string; name: string; prefix: string; scopes: ApiScope[];
  /** Who made it, and so who it acts as; null once they have left, which stops the key. */
  actsAs: string | null;
  createdAt: string; lastUsedAt: string | null; revokedAt: string | null;
}
/** Returned once, when the key is made: the secret is not stored and cannot be shown again. */
export interface IssuedApiKey { key: ApiKey; secret: string }
/** What a key says about itself. */
export interface KeyAbout { workspaceId: string; workspaceName: string; person: string; scopes: ApiScope[] }

/** What a webhook can be told about, and the part of the API it belongs to. */
export const WEBHOOK_EVENTS = {
  'lead.created': { label: 'New lead', resource: 'leads' },
  'lead.status_changed': { label: 'Lead status changed', resource: 'leads' },
  'contact.created': { label: 'New contact', resource: 'contacts' },
  'deal.created': { label: 'New deal', resource: 'deals' },
  'deal.stage_changed': { label: 'Deal moved to another stage', resource: 'deals' },
  'deal.won': { label: 'Deal won', resource: 'deals' },
  'deal.lost': { label: 'Deal lost', resource: 'deals' },
  'proposal.sent': { label: 'Proposal sent', resource: 'proposals' },
  'proposal.accepted': { label: 'Proposal accepted', resource: 'proposals' },
  'proposal.declined': { label: 'Proposal declined', resource: 'proposals' },
  'project.completed': { label: 'Project done', resource: 'projects' },
  'invoice.sent': { label: 'Invoice issued', resource: 'invoices' },
  'invoice.paid': { label: 'Invoice paid', resource: 'invoices' },
  'invoice.void': { label: 'Invoice voided', resource: 'invoices' },
  'task.created': { label: 'New task', resource: 'tasks' },
  'task.completed': { label: 'Task done', resource: 'tasks' },
  // Conversations and workflows are not in the API, so a key cannot ask for these.
  'message.received': { label: 'New chat message from a visitor', resource: null },
  'workflow.step': { label: 'A workflow tells your webhooks', resource: null },
} as const satisfies Record<string, { label: string; resource: ApiResource | null }>;
export type WebhookEvent = keyof typeof WEBHOOK_EVENTS;

function publicHttps(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const u = new URL(value);
  // A name, not an address: the worker checks where the name leads before each call.
  return u.protocol === 'https:' && !u.username && !u.password && /\.[a-z][a-z0-9-]*\.?$/i.test(u.hostname);
}
const webhookUrl = z.string().check(z.trim(), z.maxLength(500), z.regex(/^https:\/\/\S+$/, 'Start with https://'), z.refine(publicHttps, 'Give a public https address, like https://example.com/hook'));
const webhookEvents = z.array(z.enum(Object.keys(WEBHOOK_EVENTS) as [WebhookEvent, ...WebhookEvent[]])).check(
  z.minLength(1, 'Pick at least one event'), z.maxLength(40), z.refine((v) => new Set(v).size === v.length, 'Pick each once'));
export const createWebhookInput = z.strictObject({ id: v7Id, url: webhookUrl, events: webhookEvents });
export type CreateWebhookInput = z.infer<typeof createWebhookInput>;
export const updateWebhookInput = z.strictObject({
  expectedRevision: z.number().check(z.int(), z.minimum(0)),
  url: z.optional(webhookUrl),
  events: z.optional(webhookEvents),
  active: z.optional(z.boolean()),
  /** Makes a new signing secret; the old one signs too for one more day. */
  newSecret: z.optional(z.literal(true)),
}).check(z.refine((v) => Object.keys(v).length > 1, 'Nothing to change'));
export type UpdateWebhookInput = z.infer<typeof updateWebhookInput>;
export interface Webhook {
  id: string; url: string; events: WebhookEvent[]; active: boolean; revision: number;
  /** When it was turned off by itself, after a day of nothing but failures. */
  gaveUpAt: string | null;
  failingSince: string | null; createdAt: string;
  /** The workspace changed hands since: send `url` and `newSecret` together before it can be turned on. */
  handedOver: boolean;
  /** Whoever answered for it is gone or may no longer: it ends with nobody until someone saves it. */
  ownerless: boolean;
}
/** `secret` is there when the webhook is made or gets a new one, and not again. */
export type IssuedWebhook = Webhook & { secret?: string };
/** The webhook as the person saw it: a call is not sent again to an address they were not shown. */
export const sendAgainInput = z.strictObject({ expectedRevision: z.number().check(z.int(), z.minimum(0)) });
export type SendAgainInput = z.infer<typeof sendAgainInput>;
export const listDeliveriesQuery = z.strictObject({
  cursor: z.optional(z.string().check(z.maxLength(200))),
  limit: z._default(z.coerce.number().check(z.int(), z.minimum(1), z.maximum(100)), 30),
});
export type ListDeliveriesQuery = z.infer<typeof listDeliveriesQuery>;
export interface WebhookDelivery {
  id: string; eventId: string; event: WebhookEvent | 'ping'; status: 'pending' | 'sent' | 'failed'; attempts: number;
  lastStatus: number | null;
  /** http, timeout, dns, connection, certificate, blocked or turned_off. */
  lastError: string | null;
  /** Where the last call went; null before the first. */
  sentTo: string | null;
  data: Record<string, unknown>;
  /** When it is tried next; null when it is not waiting. */
  nextAt: string | null; sentAt: string | null; createdAt: string;
}
export interface WebhookDeliveryPage { items: WebhookDelivery[]; nextCursor: string | null }

// Files --------------------------------------------------------------------------------
export const FILE_ENTITIES = ['contact', 'company', 'lead', 'project', 'expense', 'conversation'] as const;
export type FileEntity = (typeof FILE_ENTITIES)[number];
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_RECORD_FILES = 200;
const OFFICE = 'application/vnd.openxmlformats-officedocument.';
/** What may be kept, by the ending of its name. The worker checks that the bytes agree. */
export const FILE_TYPES: Readonly<Record<string, string>> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  docx: `${OFFICE}wordprocessingml.document`, xlsx: `${OFFICE}spreadsheetml.sheet`, pptx: `${OFFICE}presentationml.presentation`,
  zip: 'application/zip', txt: 'text/plain', csv: 'text/csv',
};
export const fileType = (name: string): string | null => {
  const end = /\.([a-z0-9]{1,5})$/i.exec(name.trim())?.[1]?.toLowerCase();
  return end && Object.hasOwn(FILE_TYPES, end) ? FILE_TYPES[end]! : null;
};
export const createFileInput = z.strictObject({
  id: idParam,
  entity: z.enum(FILE_ENTITIES),
  recordId: idParam,
  name: z.string().check(
    z.trim(), z.minLength(1, 'The file needs a name'), z.maxLength(200, 'Give the file a shorter name, under 200 characters'),
    // eslint-disable-next-line no-control-regex
    z.regex(/^[^\u0000-\u001f\u007f/\\]*$/, 'The name of the file has characters that cannot be used'),
    z.refine((n) => fileType(n) !== null, 'This kind of file cannot be added. Use PDF, Word, Excel, PowerPoint, an image, CSV, text or ZIP.'),
  ),
  size: z.int().check(z.minimum(1, 'The file is empty'), z.maximum(MAX_FILE_BYTES, 'The file is too big. The most is 25 MB.')),
});
export type CreateFileInput = z.infer<typeof createFileInput>;
export const filesQuery = z.strictObject({ entity: z.enum(FILE_ENTITIES), id: idParam });
export type FilesQuery = z.infer<typeof filesQuery>;
/** Showing names the client on the screen, so a file never goes to one who took over since. */
export const updateFileInput = z.discriminatedUnion('clientVisible', [
  z.strictObject({ clientVisible: z.literal(true), clientId: uuid({ error: 'Invalid id' }) }),
  z.strictObject({ clientVisible: z.literal(false) }),
]);
export type UpdateFileInput = z.infer<typeof updateFileInput>;
export type FileStatus = 'uploading' | 'checking' | 'ready' | 'blocked';
export interface StoredFile {
  id: string; name: string; size: number; status: FileStatus; blockedFor: 'virus' | 'type' | 'size' | 'missing' | 'unchecked' | null;
  clientVisible: boolean; uploadedBy: string | null; createdAt: string;
}
/** Where to send the bytes, for 15 minutes; null when they were already received. */
export interface CreatedFile { file: StoredFile; upload: { url: string; contentType: string } | null }
/** Opens the file for one minute. */
export interface FileLink { url: string }

// What the product costs -------------------------------------------------------

export const PLANS = ['free', 'starter', 'growth', 'pro', 'agency'] as const;
export type PlanKey = (typeof PLANS)[number];
export type BillingPeriod = 'monthly' | 'yearly';
/** Null is no limit. All are for each workspace, but `workspaces`. */
export interface PlanLimits { people: number; contacts: number; workflows: number | null; clientLogins: number | null; workspaces: number }
export interface Plan { key: PlanKey; monthlyPaise: number; yearlyPaise: number; limits: PlanLimits }
/** `enforced` is false while billing is not set up on the server: nothing is limited then. */
export interface PlanStatus { plan: PlanKey; enforced: boolean; trialEndsAt: string | null; limits: PlanLimits; used: Record<keyof PlanLimits, number> }
export interface Subscription {
  id: string; plan: PlanKey; period: BillingPeriod; status: 'made' | 'active' | 'past_due' | 'ended'; payUrl: string | null; currentEnd: string | null;
  /** It stops at the end of this period. */
  ends: boolean;
  nextPlan: PlanKey | null; nextPeriod: BillingPeriod | null;
}
export interface Wallet { balancePaise: number; capPaise: number | null; lowPaise: number; spentPaise: number }
/** `subscription` is the one that counts; `waiting` was started and not paid yet; `topUp` is the one that was asked about. */
export interface BillingOverview { subscription: Subscription | null; waiting: Subscription | null; wallet: Wallet; topUp: { id: string; paid: boolean } | null; testMode: boolean }
export interface LedgerLine {
  id: string; reason: 'top_up' | 'whatsapp' | 'sms' | 'email' | 'ai' | 'returned' | 'refund'; quantity: number; deltaPaise: number; balanceAfterPaise: number; workspace: string | null; createdAt: string;
}
export interface LedgerPage { items: LedgerLine[]; nextCursor: string | null }
export interface BillingCharge { id: string; number: string; about: string; currency: string; amountPaise: number; refundedPaise: number; paidAt: string }
export interface BillingChargePage { items: BillingCharge[]; nextCursor: string | null }

export const subscribeInput = z.strictObject({
  id: uuid({ version: 'v7', error: 'Invalid id' }),
  plan: z.enum(['starter', 'growth', 'pro', 'agency'], 'Pick a plan'),
  period: z.enum(['monthly', 'yearly'], 'Pick monthly or yearly'),
  /** The running plan as it stood on the screen: a change is charged at once, so it is refused when that is another one by now. */
  seen: z.nullable(z.strictObject({
    id: uuid({ version: 'v7', error: 'Invalid id' }), plan: z.enum(['starter', 'growth', 'pro', 'agency'], 'Unknown plan'), period: z.enum(['monthly', 'yearly'], 'Unknown period'),
    ends: z.boolean(), nextPlan: z.nullable(z.enum(['starter', 'growth', 'pro', 'agency'], 'Unknown plan')), nextPeriod: z.nullable(z.enum(['monthly', 'yearly'], 'Unknown period')),
  })),
});
export type SubscribeInput = z.infer<typeof subscribeInput>;
/** Names the subscription and how it stood on the screen. One that waits to be paid is not cancelled: it runs out. */
export const cancelSubscriptionQuery = z.strictObject({
  id: uuid({ version: 'v7', error: 'Invalid id' }),
  status: z.enum(['active', 'past_due'], 'Unknown status'),
});
export type CancelSubscriptionQuery = z.infer<typeof cancelSubscriptionQuery>;
/** Names the top-up someone is waiting for, so its answer is not taken from another one. */
export const refreshBillingInput = z.strictObject({ topUpId: z.optional(uuid({ version: 'v7', error: 'Invalid id' })) });
export type RefreshBillingInput = z.infer<typeof refreshBillingInput>;
export const topUpInput = z.strictObject({
  id: uuid({ version: 'v7', error: 'Invalid id' }),
  amountPaise: paise.check(z.minimum(10_000, 'Top up at least \u20B9100'), z.maximum(10_000_000, 'Top up at most \u20B91,00,000 at a time')),
});
export type TopUpInput = z.infer<typeof topUpInput>;
export const walletLimitsInput = z.strictObject({
  /** The most to spend in a calendar month; null is no cap. */
  capPaise: z.nullable(paise.check(z.minimum(0), z.maximum(100_000_000, 'Keep the cap under \u20B910,00,000'))),
  lowPaise: paise.check(z.minimum(0), z.maximum(100_000_000, 'Keep it under \u20B910,00,000')),
});
/** `was`: what the screen showed, so that nobody undoes a change they have not seen. */
export const saveWalletLimitsInput = z.extend(walletLimitsInput, { was: walletLimitsInput });
export type SaveWalletLimitsInput = z.infer<typeof saveWalletLimitsInput>;
export type WalletLimitsInput = z.infer<typeof walletLimitsInput>;
export const billingListQuery = z.strictObject({ cursor: z.optional(z.string().check(z.maxLength(200))) });
export type BillingListQuery = z.infer<typeof billingListQuery>;

// Partner programme -----------------------------------------------------------

export const PARTNER_TIER_KEYS = ['registered', 'silver', 'gold'] as const;
export type PartnerTierKey = (typeof PARTNER_TIER_KEYS)[number];
export interface PartnerTier { key: PartnerTierKey; minAccounts: number; rateBp: number }
export interface PartnerHome {
  tiers: PartnerTier[];
  /** Null until they join. */
  me: null | {
    code: string; tier: PartnerTierKey; rateBp: number;
    /** Accounts they brought that pay now. */
    paying: number;
    certifiedName: string | null; certifiedAt: string | null; stoppedAt: string | null;
    /** In its thirty days; can be paid out; paid out. A refund after a payout makes `due` go below zero. */
    waitingPaise: number; duePaise: number; paidPaise: number;
  };
}
export interface PartnerAccount { id: string; name: string; source: 'link' | 'manual'; since: string; plan: PlanKey; paying: boolean; earnedPaise: number }
export interface PartnerEntry { id: string; account: string | null; kind: 'commission' | 'reversal'; basePaise: number; rateBp: number; amountPaise: number; payableAt: string; paid: boolean; createdAt: string }
export interface PartnerEntryPage { items: PartnerEntry[]; nextCursor: string | null }
export interface PartnerPayout { id: string; amountPaise: number; reference: string; createdAt: string }
export interface PartnerCourse { lessons: { title: string; text: string[] }[]; questions: { text: string; choices: string[] }[]; pass: number }
export const partnerCourseInput = z.strictObject({ answers: z.array(z.number().check(z.int(), z.minimum(0), z.maximum(9))).check(z.minLength(1), z.maxLength(50)) });
export type PartnerCourseInput = z.infer<typeof partnerCourseInput>;
/** `wrong`: places of the questions to look at again. */
export interface PartnerCourseResult { passed: boolean; wrong: number[] }

/** What we, who run the product, see and do. */
export interface PartnerRow {
  id: string; name: string; code: string; email: string; gstin: string | null; tier: PartnerTierKey; rateBp: number; accounts: number; paying: number;
  certifiedAt: string | null; stoppedAt: string | null; earnedPaise: number; duePaise: number; paidPaise: number; joinedAt: string;
  /** When these amounts were read, and the last entry among them. */
  asOf: string; through: number;
}
export const partnerReferralInput = z.strictObject({ email, code: z.string().check(z.trim(), z.toLowerCase(), z.regex(PARTNER_CODE, 'A partner code has 8 letters and digits')) });
export type PartnerReferralInput = z.infer<typeof partnerReferralInput>;
export const removePartnerReferralInput = z.strictObject({ email });
export type RemovePartnerReferralInput = z.infer<typeof removePartnerReferralInput>;
export const partnerPayoutInput = z.strictObject({
  id: uuid({ version: 'v7', error: 'Invalid id' }),
  /** What the screen showed and when it was read. Later refunds and commissions go into the next payout. */
  amountPaise: z.number().check(z.int(), z.minimum(1)),
  asOf: z.iso.datetime(),
  /** Optional for a page opened before this was sent. */
  through: z.optional(z.number().check(z.int(), z.minimum(0))),
  reference: z.string().check(z.trim(), z.minLength(1, 'Enter the bank’s reference for the transfer'), z.maxLength(100), z.refine(noNullChar, 'Remove the null character')),
});
export type PartnerPayoutInput = z.infer<typeof partnerPayoutInput>;
export const updatePartnerInput = z.strictObject({ stopped: z.boolean() });
export type UpdatePartnerInput = z.infer<typeof updatePartnerInput>;
export interface PartnerPayoutRow { id: string; partner: string; gstin: string | null; amountPaise: number; entries: number; reference: string; paidAt: string }

// White-label and custom domains ----------------------------------------------

/** What a page shows in place of our own name and look. No colour or logo: only the name changes. */
export interface Brand { name: string; color: string | null; logo: string | null }
export const saveBrandInput = z.strictObject({
  /** The revision being edited; 0 while nothing was saved yet. */
  expectedRevision: z.int().check(z.minimum(0)),
  name: z.string().check(z.trim(), z.minLength(1, 'Enter a name'), z.maxLength(60, 'Keep the name under 60 characters'), z.regex(/^[^\p{Cc}]*$/u, 'Keep the name on one line')),
  color: z.string().check(z.regex(/^#[0-9a-f]{6}$/, 'Pick a colour')),
  logo,
});
export type SaveBrandInput = z.infer<typeof saveBrandInput>;
export const removeBrandQuery = z.strictObject({ expectedRevision: z.coerce.number().check(z.int(), z.minimum(1)) });
export type RemoveBrandQuery = z.infer<typeof removeBrandQuery>;

/** `shop.example.in`: no https, path or port. People paste whole addresses, so those are cut off. */
const host = z.pipe(
  z.string().check(z.maxLength(500)),
  z.pipe(z.transform((v: string) => v.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '')),
    z.string().check(z.maxLength(190, 'This domain is too long'), z.regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/, 'Enter a domain like app.example.com'))),
);
const mailbox = z.string().check(z.trim(), z.toLowerCase(), z.regex(/^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/, 'Enter the part before the @, like hello'));
/** `app`: the agency's address for the app; `mail`: where its email comes from; `site`: a workspace's landing pages. */
export const addDomainInput = z.strictObject({ id: v7Id, kind: z.enum(['app', 'mail', 'site']), host, mailbox: z.optional(mailbox), pageId: z.optional(z.nullable(v7Id)) }).check(
  z.refine((v) => (v.kind === 'mail') === (v.mailbox !== undefined), { error: 'Enter the part before the @', path: ['mailbox'] }),
  z.refine((v) => v.kind === 'site' || !v.pageId, { error: 'Only a site has a first page', path: ['pageId'] }));
export type AddDomainInput = z.infer<typeof addDomainInput>;
export const setDomainInput = z.strictObject({ mailbox: z.optional(mailbox), pageId: z.optional(z.nullable(v7Id)), /** What the screen showed. */ was: z.nullable(z.string().check(z.maxLength(64))) })
  .check(z.refine((v) => (v.mailbox === undefined) !== (v.pageId === undefined), 'Nothing to change'));
export type SetDomainInput = z.infer<typeof setDomainInput>;
export interface Domain {
  id: string; kind: 'app' | 'mail' | 'site'; host: string; mailbox: string | null; pageId: string | null;
  /** `failed`: given up or refused; `removing`: out of use, its name is free in a minute. */
  status: 'pending' | 'active' | 'failed' | 'removing';
  /** To add at the domain's DNS; for mail, Amazon's follow once it has said which. */
  records: { type: 'CNAME' | 'TXT'; name: string; value: string }[];
  problem: string | null;
}
export interface SiteDomain { on: boolean; allowed: boolean; domain: Domain | null }
export interface AgencyBrand {
  brand: (Brand & { color: string; revision: number }) | null;
  /** Their plan has it. */
  allowed: boolean; webOn: boolean; mailOn: boolean; app: Domain | null; mail: Domain | null;
}

/** Asked by our web server: the customer's domain (none at our own address), and the id in the page's address. */
export const hostQuery = z.strictObject({
  host: z.optional(z.string().check(z.regex(/^[a-z0-9.-]{3,190}$/))),
  /** The start of the page's address, as in "f/meet/<id>". */
  page: z.optional(z.string().check(z.regex(/^(?:p|f|f\/meet|f\/chat|portal|meeting)\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/))),
});
export type HostQuery = z.infer<typeof hostQuery>;
const NAMED = /^\/(?:(p|f\/meet|f\/chat|f|meeting|portal)|api\/v1\/public-(pages|forms|chats|bookings\/pages))\/([^/]+)/;
const ASKED = { pages: 'p', forms: 'f', chats: 'f/chat', 'bookings/pages': 'f/meet' } as const;
/**
 * Whose thing an address on our web server names, as hostQuery takes it; null when it names none.
 * undefined when that cannot be told, so nobody may be shown it: Next.js and the API decode an address before they read it.
 */
export function namedPage(pathname: string): string | null | undefined {
  if (pathname.includes('%')) return undefined;
  const [, page, asked, id] = NAMED.exec(pathname) ?? [];
  if (!id || pathname === '/f/bot-check' || pathname === '/portal/link') return null;
  const named = `${page ?? ASKED[asked as keyof typeof ASKED]}/${id.toLowerCase()}`;
  return hostQuery.safeParse({ page: named }).success ? named : undefined;
}
export interface HostPage { kind: 'own' | 'app' | 'site'; home: string | null; shows: boolean; brand: Brand | null }
