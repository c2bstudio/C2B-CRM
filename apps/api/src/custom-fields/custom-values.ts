import { BadRequestException } from '@nestjs/common';
import { customFields, eq, sql, type SQL, type Tx } from '@c2b/db';
import type { CustomEntity, CustomValue } from '@c2b/schemas';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

const bad = (key: string, why: string) =>
  new BadRequestException({ error: { code: 'invalid_input', message: `custom.${key}: ${why}` } });

const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))
  && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

/**
 * Checks custom values against the workspace's live field definitions (row-level
 * security scopes the read). Null clears a value. Unknown and archived fields are
 * refused, so a stale form cannot write to a field that was archived meanwhile.
 */
export async function checkCustom(tx: Tx, entity: CustomEntity, values: Record<string, CustomValue | null> | undefined) {
  if (!values || !Object.keys(values).length) return undefined;
  // Held until the record write commits: archiving a field takes the same lock exclusively, so it waits.
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended('custom_fields:' || app_workspace_id()::text, 0))`);
  const defs = await tx.select({ key: customFields.key, type: customFields.type, options: customFields.options, archivedAt: customFields.archivedAt })
    .from(customFields).where(eq(customFields.entity, entity));
  const byKey = new Map(defs.map((d) => [d.key, d]));
  for (const [key, v] of Object.entries(values)) {
    const d = byKey.get(key);
    if (!d || d.archivedAt) throw bad(key, 'There is no such field');
    if (v === null) continue;
    if (d.type === 'text' && typeof v !== 'string') throw bad(key, 'Enter text');
    if (d.type === 'number' && !(typeof v === 'number' && Number.isFinite(v))) throw bad(key, 'Enter a number');
    if (d.type === 'checkbox' && typeof v !== 'boolean') throw bad(key, 'Tick or untick it');
    if (d.type === 'date' && !(typeof v === 'string' && isDay(v))) throw bad(key, 'Enter a date as YYYY-MM-DD');
    if (d.type === 'select' && !(typeof v === 'string' && (d.options as string[]).includes(v))) throw bad(key, 'Pick one of the options');
  }
  return values;
}

/** The values to store on create: cleared ones are simply left out. */
export const customOnCreate = (values: Record<string, CustomValue | null> | undefined) =>
  Object.fromEntries(Object.entries(values ?? {}).filter(([, v]) => v !== null));

/** Merges sent values into the stored ones; null removes a key. Archived fields keep their values. */
export const customOnUpdate = (column: AnyPgColumn, values: Record<string, CustomValue | null>): SQL =>
  sql`jsonb_strip_nulls(${column} || ${JSON.stringify(values)}::jsonb)`;
