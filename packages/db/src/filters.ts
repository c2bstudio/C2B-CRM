import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { contacts, customFields, memberships, tags } from './schema.js';
import type { Tx } from './tenant.js';

// The filters of lists and segments. Here, not in the API, because the worker
// works out who is in a segment too.

type Entity = 'contact' | 'company' | 'lead';
/** As the API checks them before they are saved (segmentRules in @c2b/schemas). */
type SegmentCondition = { op: 'is' | 'is_not' } & (
  | { kind: 'tag'; tagId: string }
  | { kind: 'owner'; ownerId: string | null }
  | { kind: 'filled'; field: 'email' | 'phone' | 'company' | 'source' }
  | { kind: 'source'; value: string }
  | { kind: 'custom'; field: string; value: string }
  | { kind: 'added' | 'active'; days: number });
export interface SegmentWhereRules { match: 'all' | 'any'; conditions: SegmentCondition[] }

/** A filter that cannot be used, and why, in words for the person. */
export class FilterError extends Error {
  constructor(readonly code: 'invalid_input' | 'segment_broken', message: string) { super(message); }
}

/** Escapes LIKE wildcards, so a search for "50%" means those characters. */
export const likeLiteral = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))
  && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

/** The option a typed value means: an exact match first, else one that differs only in case. */
export const matchOption = (options: string[], v: string) =>
  options.includes(v) ? v : options.find((o) => o.toLowerCase() === v.toLowerCase());

/**
 * The same tables by SQL name, for subqueries that correlate with the outer record:
 * Drizzle writes columns there without their table, which would be ambiguous.
 */
export const LINK_SQL = {
  contact: { records: 'contacts', links: 'contact_tags', recordId: 'contact_id' },
  company: { records: 'companies', links: 'company_tags', recordId: 'company_id' },
  lead: { records: 'leads', links: 'lead_tags', recordId: 'lead_id' },
} as const;

/** Records carrying any of the tags, in a query on the record's table. */
export function hasAnyTag(entity: Entity, tagIds: string[]): SQL {
  const { records, links, recordId } = LINK_SQL[entity];
  return sql`exists (select 1 from ${sql.identifier(links)} l where l.workspace_id = ${sql.identifier(records)}.workspace_id
    and l.${sql.identifier(recordId)} = ${sql.identifier(records)}.id and l.tag_id in (${sql.join(tagIds.map((t) => sql`${t}::uuid`), sql`, `)}))`;
}

const badFilter = (why: string) => new FilterError('invalid_input', `value: ${why}`);

/**
 * The where clause for a list's custom-field filter. Text matches from the start,
 * ignoring case; other types match exactly, through the column's GIN index.
 * An unticked checkbox matches records where it is not ticked (never set counts).
 */
export async function customFilter(tx: Tx, entity: Entity, column: AnyPgColumn, field?: string, value?: string): Promise<SQL | undefined> {
  if (field === undefined && value === undefined) return undefined;
  if (field === undefined || value === undefined) {
    throw new FilterError('invalid_input', 'Send both field and value to filter by a custom field');
  }
  const [d] = await tx.select({ type: customFields.type, options: customFields.options }).from(customFields)
    .where(and(eq(customFields.entity, entity), eq(customFields.key, field), isNull(customFields.archivedAt)));
  if (!d) throw new FilterError('invalid_input', 'field: There is no such field');
  const has = (v: string | number | boolean) => sql`${column} @> ${JSON.stringify({ [field]: v })}::jsonb`;
  switch (d.type) {
    case 'text':
      return sql`${column} ->> ${field} ilike ${`${likeLiteral(value)}%`}`;
    case 'number': {
      const n = Number(value);
      if (!/^-?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(value) || !Number.isFinite(n)) throw badFilter('Enter a number');
      return has(n);
    }
    case 'checkbox':
      if (value !== 'true' && value !== 'false') throw badFilter('Use true or false');
      return value === 'true' ? has(true) : sql`not ${has(true)}`;
    case 'date':
      if (!isDay(value)) throw badFilter('Enter a date as YYYY-MM-DD');
      return has(value);
    default: {
      const option = matchOption(d.options as string[], value);
      if (option === undefined) throw badFilter('Pick one of the options');
      return has(option);
    }
  }
}

const gone = (what: string) => new FilterError('segment_broken', `This segment uses a ${what} that no longer exists. Change its conditions.`);
const FILLED = { email: contacts.email, phone: contacts.phone, company: contacts.companyId, source: contacts.source } as const;

/** The where clause of a query on contacts. Each condition is true or false, never null, so "is not" is its exact opposite. */
export async function segmentWhere(tx: Tx, rules: SegmentWhereRules): Promise<SQL> {
  const tagIds = [...new Set(rules.conditions.flatMap((c) => (c.kind === 'tag' ? c.tagId.toLowerCase() : [])))];
  if (tagIds.length && (await tx.select({ id: tags.id }).from(tags).where(inArray(tags.id, tagIds))).length < tagIds.length) throw gone('tag');
  const people = [...new Set(rules.conditions.flatMap((c) => (c.kind === 'owner' && c.ownerId ? c.ownerId.toLowerCase() : [])))];
  if (people.length && (await tx.select({ id: memberships.userId }).from(memberships).where(inArray(memberships.userId, people))).length < people.length) throw gone('person');
  const fields = [...new Set(rules.conditions.flatMap((c) => (c.kind === 'custom' ? c.field : [])))];
  if (fields.length && (await tx.select({ key: customFields.key }).from(customFields)
    .where(and(eq(customFields.entity, 'contact'), inArray(customFields.key, fields), isNull(customFields.archivedAt)))).length < fields.length) throw gone('field');
  // Looked at again within the query itself: a tag deleted since the look above would turn "is not" into everyone.
  const still = rules.conditions.flatMap((c) => (c.kind === 'tag' ? sql`exists (select from tags t where t.id = ${c.tagId})`
    : c.kind === 'owner' && c.ownerId ? sql`exists (select from memberships m where m.user_id = ${c.ownerId})`
      : c.kind === 'custom' ? sql`exists (select from custom_fields f where f.entity = 'contact' and f.key = ${c.field} and f.archived_at is null)` : []));
  const parts: SQL[] = [];
  for (const c of rules.conditions) {
    const is = await condition(tx, c);
    parts.push(c.op === 'is' ? sql`coalesce(${is}, false)` : sql`not coalesce(${is}, false)`);
  }
  return and(...still, rules.match === 'all' ? and(...parts) : or(...parts))!;
}

async function condition(tx: Tx, c: SegmentCondition): Promise<SQL> {
  switch (c.kind) {
    case 'tag': return hasAnyTag('contact', [c.tagId]);
    case 'owner': return c.ownerId ? sql`${contacts.ownerId} = ${c.ownerId}` : sql`${contacts.ownerId} is null`;
    case 'filled': return sql`${FILLED[c.field]} is not null`;
    case 'source': return sql`${contacts.source} ilike ${likeLiteral(c.value)}`;
    case 'custom': return sql`(${(await customFilter(tx, 'contact', contacts.custom, c.field, c.value))!})`;
    case 'added': return sql`${contacts.createdAt} >= now() - make_interval(days => ${c.days}::int)`;
    case 'active': return sql`exists (select 1 from activities a where a.workspace_id = "contacts"."workspace_id" and a.contact_id = "contacts"."id" and a.occurred_at >= now() - make_interval(days => ${c.days}::int))`;
  }
}
