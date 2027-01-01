import { getTableColumns, getTableName } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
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

it('declares every check in Drizzle with the same expression as the database', async () => {
  const { pg } = await testDb();
  const { rows } = await pg.query<{ t: string; n: string; def: string }>(`
    select c.relname as t, k.conname as n, pg_get_constraintdef(k.oid) as def
    from pg_constraint k join pg_class c on c.oid = k.conrelid
    join pg_namespace s on s.oid = c.relnamespace and s.nspname = 'public'
    where k.contype = 'c'`);
  // Postgres adds casts, brackets and spacing; remove those outside quoted
  // literals only, so a change inside a string or pattern still counts.
  const norm = (s: string) =>
    s.replace(/^CHECK\s*/i, '')
      .split(/('(?:[^']|'')*')/)
      .map((part, i) => (i % 2 ? part : part.replace(/::text/g, '').replace(/[()\s]/g, '').toLowerCase()))
      .join('');
  const inDb = new Map(rows.map((r) => [`${r.t}.${r.n}`, norm(r.def)]));
  const dialect = new PgDialect();
  const different: string[] = [];
  for (const table of Object.values(tables)) {
    const cfg = getTableConfig(table);
    for (const c of cfg.checks) {
      const declared = norm(dialect.sqlToQuery(c.value).sql);
      if (inDb.get(`${cfg.name}.${c.name}`) !== declared) different.push(`${cfg.name}.${c.name}: ${declared} vs ${inDb.get(`${cfg.name}.${c.name}`)}`);
    }
  }
  expect(different).toEqual([]);
});

it('has an index for every link between tables', async () => {
  const { pg } = await testDb();
  // The index begins with the link's columns, in any order; it may leave out rows where any of them is empty, and no others.
  const bare = async () => (await pg.query<{ fk: string }>(`
    select k.conrelid::regclass || '.' || k.conname as fk from pg_constraint k
    where k.contype = 'f' and k.connamespace = 'public'::regnamespace and not exists (
      select from pg_index i where i.indrelid = k.conrelid
        and (i.indpred is null or string_to_array(regexp_replace(pg_get_expr(i.indpred, i.indrelid), '[()]', '', 'g'), ' AND ')
          <@ array(select format('%I IS NOT NULL', a.attname) from pg_attribute a where a.attrelid = k.conrelid and a.attnum = any (k.conkey)))
        and i.indnkeyatts >= cardinality(k.conkey) -- what an index only carries along cannot be searched by
        and (select array_agg(x order by x) from unnest((string_to_array(i.indkey::text, ' ')::int2[])[1:cardinality(k.conkey)]) x)
          = (select array_agg(x order by x) from unnest(k.conkey) x))
    order by 1`)).rows.map((r) => r.fk);
  // Only a payout's own entries: idx_partner_entries_payout finds them by the payout.
  const known = ['partner_entries.fk_partner_entries_payout'];
  expect(await bare()).toEqual(known);
  // Three that look like one and do not help.
  await pg.exec(`create table zz_to (a int, b int, primary key (a, b));
    create table zz_from (a int, b int, other int, constraint fk_zz foreign key (a, b) references zz_to (a, b));
    create index on zz_from (a, b) where other is not null; create index on zz_from (a, b) where a is not null and other is not null; create index on zz_from (a) include (b);`);
  expect(await bare()).toEqual([...known, 'zz_from.fk_zz']);
  for (const where of ['a is not null', 'a is not null and b is not null']) {
    await pg.exec(`create index zz_good on zz_from (b, a) where ${where}`);
    expect(await bare()).toEqual(known);
    await pg.exec('drop index zz_good');
  }
});
