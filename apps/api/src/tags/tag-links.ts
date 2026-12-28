import { companies, companyTags, contacts, contactTags, leads, leadTags, LINK_SQL, sql, type SQL } from '@c2b/db';
import type { CustomEntity } from '@c2b/schemas';

export { hasAnyTag, LINK_SQL } from '@c2b/db';

/** Each record type's table and the table linking its records to tags. */
export const LINKS = {
  contact: { records: contacts, links: contactTags },
  company: { records: companies, links: companyTags },
  lead: { records: leads, links: leadTags },
} as const;

/** A record's tag ids, oldest link first, as a select column of a query on the record's table. */
export function tagsColumn(entity: CustomEntity): SQL<string[]> {
  const { records, links, recordId } = LINK_SQL[entity];
  return sql<string[]>`coalesce((select array_agg(l.tag_id::text order by l.created_at, l.tag_id) from ${sql.identifier(links)} l
    where l.workspace_id = ${sql.identifier(records)}.workspace_id and l.${sql.identifier(recordId)} = ${sql.identifier(records)}.id), '{}')`;
}
