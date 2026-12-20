import { BadRequestException } from '@nestjs/common';
import { and, customFields, eq, isNull, sql, type SQL, type Tx } from '@c2b/db';
import type { CustomEntity, CustomValue } from '@c2b/schemas';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { likeLiteral } from '../paging.js';

const bad = (key: string, why: string) =>
  new BadRequestException({ error: { code: 'invalid_input', message: `custom.${key}: ${why}` } });

export const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))
  && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

/** The option a typed value means: an exact match first, else one that differs only in case. */
export const matchOption = (options: string[], v: string) =>
  options.includes(v) ? v : options.find((o) => o.toLowerCase() === v.toLowerCase());

export interface FieldDef { key: string; type: string; options: string[] }

/**
 * The entity's live (not archived) fields by key. Takes the shared lock that archiving
 * takes exclusively, held until the transaction commits, so a field cannot be archived
 * between this read and the write that relies on it.
 */
export async function liveFields(tx: Tx, entity: CustomEntity): Promise<Map<string, FieldDef>> {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended('custom_fields:' || app_workspace_id()::text, 0))`);
  const defs = await tx.select({ key: customFields.key, type: customFields.type, options: customFields.options })
    .from(customFields).where(and(eq(customFields.entity, entity), isNull(customFields.archivedAt)));
  return new Map(defs.map((d) => [d.key, { ...d, options: d.options as string[] }]));
}

/**
 * Checks custom values against the workspace's live field definitions (row-level
 * security scopes the read). Null clears a value. Unknown and archived fields are
 * refused, so a stale form cannot write to a field that was archived meanwhile.
 */
export async function checkCustom(tx: Tx, entity: CustomEntity, values: Record<string, CustomValue | null> | undefined) {
  if (!values || !Object.keys(values).length) return undefined;
  // Held until the record write commits: archiving a field takes the same lock exclusively, so it waits.
  const byKey = await liveFields(tx, entity);
  for (const [key, v] of Object.entries(values)) {
    const d = byKey.get(key);
    if (!d) throw bad(key, 'There is no such field');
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

const badFilter = (why: string) => new BadRequestException({ error: { code: 'invalid_input', message: `value: ${why}` } });

/**
 * The where clause for a list's custom-field filter. Text matches from the start,
 * ignoring case; other types match exactly, through the column's GIN index.
 * An unticked checkbox matches records where it is not ticked (never set counts).
 */
export async function customFilter(tx: Tx, entity: CustomEntity, column: AnyPgColumn, field?: string, value?: string): Promise<SQL | undefined> {
  if (field === undefined && value === undefined) return undefined;
  if (field === undefined || value === undefined) {
    throw new BadRequestException({ error: { code: 'invalid_input', message: 'Send both field and value to filter by a custom field' } });
  }
  const [d] = await tx.select({ type: customFields.type, options: customFields.options }).from(customFields)
    .where(and(eq(customFields.entity, entity), eq(customFields.key, field), isNull(customFields.archivedAt)));
  if (!d) throw new BadRequestException({ error: { code: 'invalid_input', message: 'field: There is no such field' } });
  const has = (v: CustomValue) => sql`${column} @> ${JSON.stringify({ [field]: v })}::jsonb`;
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
