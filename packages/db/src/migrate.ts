import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The two calls the migrator needs; satisfied by node-postgres and PGlite. */
export interface SqlRunner {
  exec(sql: string): Promise<unknown>;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));

/** First line of a migration that must run outside a transaction, such as `create index concurrently`. */
const NO_TRANSACTION = '-- migrate: no-transaction';

/**
 * Applies migrations/*.sql in name order, each in its own transaction, once.
 * A file starting with NO_TRANSACTION runs statement by statement instead (split
 * at a semicolon ending a line), so each statement must be safe to run again.
 */
export async function migrate(runner: SqlRunner, dir = MIGRATIONS_DIR): Promise<string[]> {
  await runner.exec(`create table if not exists _migrations (
    name text primary key,
    applied_at timestamptz not null default now()
  )`);
  const done = new Set(
    (await runner.query<{ name: string }>('select name from _migrations')).rows.map((r) => r.name),
  );
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const body = await readFile(join(dir, file), 'utf8');
    if (body.startsWith(NO_TRANSACTION)) {
      try {
        for (const statement of body.split(/;\s*$/m).map((s) => s.trim()).filter((s) => s.replace(/^--.*$/gm, '').trim())) {
          await runner.exec(statement);
        }
        await runner.query('insert into _migrations (name) values ($1)', [file]);
      } catch (err) {
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
      applied.push(file);
      continue;
    }
    await runner.exec('begin');
    try {
      await runner.exec(body);
      await runner.query('insert into _migrations (name) values ($1)', [file]);
      await runner.exec('commit');
    } catch (err) {
      await runner.exec('rollback');
      throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
    }
    applied.push(file);
  }
  return applied;
}
