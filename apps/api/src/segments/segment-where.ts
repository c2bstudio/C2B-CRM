import { BadRequestException, NotFoundException } from '@nestjs/common';
import { and, contacts, customFields, eq, inArray, isNull, memberships, or, segments, sql, tags, type SQL, type Tx } from '@c2b/db';
import type { SegmentCondition, SegmentRules } from '@c2b/schemas';
import { customFilter } from '../custom-fields/custom-values.js';
import { likeLiteral } from '../paging.js';
import { hasAnyTag } from '../tags/tag-links.js';

const gone = (what: string) => new BadRequestException({ error: { code: 'segment_broken', message: `This segment uses a ${what} that no longer exists. Change its conditions.` } });
const FILLED = { email: contacts.email, phone: contacts.phone, company: contacts.companyId, source: contacts.source } as const;

/** The where clause of a query on contacts. Made once more after the query, it refuses what went missing meanwhile, which finds nobody. Each condition is true or false, never null, so "is not" is its exact opposite. */
export async function segmentWhere(tx: Tx, rules: SegmentRules): Promise<SQL> {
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

/** The where clause of a saved segment. */
export async function inSegment(tx: Tx, id: string): Promise<SQL> {
  const [found] = await tx.select({ rules: segments.rules }).from(segments).where(and(eq(segments.id, id), isNull(segments.deletedAt)));
  if (!found) throw new NotFoundException({ error: { code: 'not_found', message: 'Segment not found' } });
  return segmentWhere(tx, found.rules as SegmentRules);
}
