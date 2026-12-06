import { getTableColumns, getTableName } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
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

it('finds every constraint and index named in Drizzle in the migrated database', async () => {
  const { pg } = await testDb();
  const { rows } = await pg.query<{ t: string; n: string }>(`
    select c.relname as t, k.conname as n from pg_constraint k join pg_class c on c.oid = k.conrelid
    join pg_namespace s on s.oid = c.relnamespace and s.nspname = 'public'
    union all
    select tablename, indexname from pg_indexes where schemaname = 'public'`);
  const inDb = new Set(rows.map((r) => `${r.t}.${r.n}`));
  const missing: string[] = [];
  for (const table of Object.values(tables)) {
    const cfg = getTableConfig(table);
    const names = [
      ...cfg.checks.map((c) => c.name),
      ...cfg.foreignKeys.map((f) => f.getName()),
      ...cfg.uniqueConstraints.map((u) => u.getName()),
      ...cfg.indexes.map((i) => i.config.name),
    ];
    for (const name of names) if (name && !inDb.has(`${cfg.name}.${name}`)) missing.push(`${cfg.name}.${name}`);
  }
  expect(missing).toEqual([]);
});
