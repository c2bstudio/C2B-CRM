import { email as emailSchema, type ImportLeadRow, type LeadDetails, type LeadStatus } from '@c2b/schemas';
import { compact, readPhone, SCORE } from '../intake/intake.service.js';
import { isDay, matchOption, type FieldDef } from '../custom-fields/custom-values.js';

/** The old sheet's statuses, and the words people use, as lead statuses. */
const STATUS: Record<string, Exclude<LeadStatus, 'converted'>> = {
  new: 'new', open: 'new',
  contacted: 'contacted', 'call booked': 'contacted', 'follow up': 'contacted', 'followed up': 'contacted', 'in progress': 'contacted',
  qualified: 'qualified', won: 'qualified', converted: 'qualified',
  unqualified: 'unqualified', lost: 'unqualified', junk: 'unqualified', spam: 'unqualified', closed: 'unqualified',
};
/** Earliest date an imported lead may carry; anything older is a misread cell. */
const EARLIEST = Date.UTC(2000, 0, 1);

/** Google Sheets keeps a leading apostrophe that stops formulas; the value is what follows. */
export const unquote = (v: string | undefined) => (v && /^'[=+\-@\t\r]/.test(v) ? v.slice(1) : v);

export interface ReadyLead {
  ref: string; name: string; email: string | null; phone: string | null; companyName: string | null; source: string | null;
  status: Exclude<LeadStatus, 'converted'>; score: number | null; createdAt: Date | null;
  utm: Record<string, string>; details: LeadDetails;
}

/** Turns one sheet row into a lead, or says why it cannot be one. */
export function readRow(raw: ImportLeadRow, now = Date.now()): ReadyLead | { reason: string } {
  const r = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === 'string' ? unquote(v) : v])) as ImportLeadRow;
  let email: string | null = null;
  if (r.email) {
    const parsed = emailSchema.safeParse(r.email);
    if (!parsed.success) return { reason: `“${r.email}” is not an email address` };
    email = parsed.data;
  }
  const { phone, asTyped } = readPhone(r.phone);
  const name = r.name || email || phone;
  if (!name) return { reason: 'No name, email or phone' };

  const said = r.status?.toLowerCase().replace(/\s+/g, ' ');
  const status = said && Object.hasOwn(STATUS, said) ? STATUS[said] : undefined;
  const rating = r.leadScore && Object.keys(SCORE).find((k) => k.toLowerCase() === r.leadScore!.toLowerCase()) as keyof typeof SCORE | undefined;
  const numeric = r.leadScore && /^\d{1,3}$/.test(r.leadScore) && Number(r.leadScore) <= 100 ? Number(r.leadScore) : null;

  let createdAt: Date | null = null;
  if (r.createdAt) {
    const at = Date.parse(r.createdAt);
    if (Number.isNaN(at) || at < EARLIEST || at > now + 86_400_000) return { reason: `“${r.createdAt}” is not a date this lead could have come in` };
    createdAt = new Date(at);
  }

  return {
    ref: r.ref, name, email, phone, companyName: r.company ?? null, source: r.source ?? null,
    status: status ?? 'new',
    score: rating ? SCORE[rating] : numeric,
    createdAt,
    utm: compact({ utm_source: r.utm_source, utm_medium: r.utm_medium, utm_campaign: r.utm_campaign, utm_term: r.utm_term }) as Record<string, string>,
    details: compact({
      service: r.service, budget: r.budget, timeline: r.timeline, message: r.message, websiteUrl: r.websiteUrl,
      scheduledSlot: r.scheduledSlot, scheduledStart: r.scheduledStartIso && !Number.isNaN(Date.parse(r.scheduledStartIso)) ? new Date(r.scheduledStartIso).toISOString() : undefined,
      meetLink: r.meetLink, phoneAsTyped: asTyped, rating: rating || (r.leadScore && numeric === null ? r.leadScore : undefined),
      sheetStatus: said && !status ? r.status : undefined,
    }),
  };
}

const YES = new Set(['true', 'yes', 'y', '1', 'x', '✓']);
const NO = new Set(['false', 'no', 'n', '0']);

/** Reads a row's custom cells by each field's type; blank cells are left out. */
export function readCells(fields: Map<string, FieldDef>, cells: Record<string, string> | undefined): { values: Record<string, string | number | boolean> } | { reason: string } {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, raw] of Object.entries(cells ?? {})) {
    const v = unquote(raw)!.trim();
    if (!v) continue;
    const d = fields.get(key);
    if (!d) return { reason: `There is no custom field “${key}”` };
    if (d.type === 'text') {
      // Checked per row, so one bad cell never fails the whole batch insert.
      if (v.includes('\u0000')) return { reason: `“${d.key}” has a null character` };
      if (v.length > 1000) return { reason: `“${d.key}” is over 1,000 characters` };
      out[key] = v;
    }
    else if (d.type === 'number') {
      const plain = v.replace(/[,\s]/g, '');
      if (!/^-?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(plain) || !Number.isFinite(Number(plain))) return { reason: `“${v}” is not a number` };
      out[key] = Number(plain);
    } else if (d.type === 'checkbox') {
      const said = v.toLowerCase();
      if (!YES.has(said) && !NO.has(said)) return { reason: `“${v}” is not yes or no` };
      out[key] = YES.has(said);
    } else if (d.type === 'date') {
      if (!isDay(v)) return { reason: `“${v}” is not a date as YYYY-MM-DD` };
      out[key] = v;
    } else {
      const option = matchOption(d.options, v);
      if (option === undefined) return { reason: `“${v}” is not one of the options` };
      out[key] = option;
    }
  }
  return { values: out };
}
