import { NotFoundException } from '@nestjs/common';
import { and, eq, isNull, segments, segmentWhere as segmentSql, type SQL, type Tx } from '@c2b/db';
import type { SegmentRules } from '@c2b/schemas';
import { filtering } from '../custom-fields/custom-values.js';

/** The where clause of a query on contacts. Made once more after the query, it refuses what went missing meanwhile, which finds nobody. */
export const segmentWhere = (tx: Tx, rules: SegmentRules): Promise<SQL> => filtering(segmentSql(tx, rules));

/** The rules of a saved segment. */
export async function savedRules(tx: Tx, id: string): Promise<SegmentRules> {
  const [found] = await tx.select({ rules: segments.rules }).from(segments).where(and(eq(segments.id, id), isNull(segments.deletedAt)));
  if (!found) throw new NotFoundException({ error: { code: 'not_found', message: 'Segment not found' } });
  return found.rules as SegmentRules;
}
