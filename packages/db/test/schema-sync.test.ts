import { getTableColumns, getTableName } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { tables } from '../src/schema.js';
import { testDb } from './helpers.js';

it('matches every Drizzle column to a column in the migrated database', async () => {
  const { pg } = await testDb();
  const { rows } = await pg.query<{ t: string; c: string }>(
    `select table_name as t, column_name as c from information_schema.columns where table_schema = 'public'`,
  );
  const inDb = new Set(rows.map((r) => `${r.t}.${r.c}`));
  const missing: string[] = [];
  for (const table of Object.values(tables)) {
    for (const col of Object.values(getTableColumns(table))) {
      const key = `${getTableName(table)}.${col.name}`;
      if (!inDb.has(key)) missing.push(key);
    }
  }
  expect(missing).toEqual([]);
});
