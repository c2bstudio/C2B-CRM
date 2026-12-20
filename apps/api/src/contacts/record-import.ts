import { domain as domainSchema, email as emailSchema, gstin as gstinSchema, phone as phoneSchema, type ImportCompanyRow, type ImportContactRow } from '@c2b/schemas';
import { readPhone } from '../intake/intake.service.js';
import { unquote } from '../leads/lead-import.js';

export interface ReadyContact { ref: string; name: string; email: string | null; phone: string | null; company: string | null; source: string | null }
export interface ReadyCompany { ref: string; name: string; domain: string | null; phone: string | null; gstin: string | null }

/** A cell with a sheet's formula-guard apostrophe taken off, trimmed; empty is undefined. */
const cell = (v: string | undefined) => unquote(v)?.trim() || undefined;

function readEmail(v: string | undefined): { value: string | null } | { reason: string } {
  if (!v) return { value: null };
  const parsed = emailSchema.safeParse(v);
  return parsed.success ? { value: parsed.data } : { reason: `“${v}” is not an email address` };
}

function readPhoneCell(v: string | undefined): { value: string | null } | { reason: string } {
  if (!v) return { value: null };
  const { phone } = readPhone(v);
  return phone && phoneSchema.safeParse(phone).success ? { value: phone } : { reason: `“${v}” is not a phone number` };
}

/** Turns one sheet row into a contact, or says why it cannot be one. */
export function readContactRow(raw: ImportContactRow): ReadyContact | { reason: string } {
  const email = readEmail(cell(raw.email));
  if ('reason' in email) return email;
  const phone = readPhoneCell(cell(raw.phone));
  if ('reason' in phone) return phone;
  const name = cell(raw.name) || email.value || phone.value;
  if (!name) return { reason: 'No name, email or phone' };
  return { ref: raw.ref.toLowerCase(), name, email: email.value, phone: phone.value, company: cell(raw.company) ?? null, source: cell(raw.source) ?? null };
}

/** Turns one sheet row into a company, or says why it cannot be one. */
export function readCompanyRow(raw: ImportCompanyRow): ReadyCompany | { reason: string } {
  const name = cell(raw.name);
  if (!name) return { reason: 'No company name' };
  const typed = cell(raw.domain);
  const parsed = typed ? domainSchema.safeParse(typed) : undefined;
  if (parsed && !parsed.success) return { reason: `“${typed}” is not a web domain` };
  const d = parsed?.data;
  const g = cell(raw.gstin)?.toUpperCase();
  if (g && !gstinSchema.safeParse(g).success) return { reason: `“${raw.gstin}” is not a GSTIN` };
  const phone = readPhoneCell(cell(raw.phone));
  if ('reason' in phone) return phone;
  return { ref: raw.ref.toLowerCase(), name, domain: d ?? null, phone: phone.value, gstin: g ?? null };
}
