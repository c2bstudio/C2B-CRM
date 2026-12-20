import { companies, companyTags, contacts, contactTags, leads, leadTags, sql, type SQL } from '@c2b/db';
import type { CustomEntity } from '@c2b/schemas';

/** Each record type's table and the table linking its records to tags. */
export const LINKS = {
  contact: { records: contacts, links: contactTags },
  company: { records: companies, links: companyTags },
  lead: { records: leads, links: leadTags },
} as const;

/**
 * The same tables by SQL name, for subqueries that correlate with the outer record:
 * Drizzle writes columns there without their table, which would be ambiguous.
 */
export const LINK_SQL = {
  contact: { records: 'contacts', links: 'contact_tags', recordId: 'contact_id' },
  company: { records: 'companies', links: 'company_tags', recordId: 'company_id' },
  lead: { records: 'leads', links: 'lead_tags', recordId: 'lead_id' },
} as const;

/** A record's tag ids, oldest link first, as a select column of a query on the record's table. */
export function tagsColumn(entity: CustomEntity): SQL<string[]> {
  const { records, links, recordId } = LINK_SQL[entity];
  return sql<string[]>`coalesce((select array_agg(l.tag_id::text order by l.created_at, l.tag_id) from ${sql.identifier(links)} l
    where l.workspace_id = ${sql.identifier(records)}.workspace_id and l.${sql.identifier(recordId)} = ${sql.identifier(records)}.id), '{}')`;
}

/** Records carrying any of the tags, in a query on the record's table. */
export function hasAnyTag(entity: CustomEntity, tagIds: string[]): SQL {
  const { records, links, recordId } = LINK_SQL[entity];
  return sql`exists (select 1 from ${sql.identifier(links)} l where l.workspace_id = ${sql.identifier(records)}.workspace_id
    and l.${sql.identifier(recordId)} = ${sql.identifier(records)}.id and l.tag_id in (${sql.join(tagIds.map((t) => sql`${t}::uuid`), sql`, `)}))`;
}
