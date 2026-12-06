import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';
import type { Db } from './tenant.js';

export interface ClientOptions {
  url: string;
  /** Small pool: Supavisor multiplexes, and one server runs at launch. */
  max?: number;
  /** Shown in pg_stat_activity and the Postgres log (%a), e.g. 'c2b-api'. */
  applicationName?: string;
}

export function createDb({ url, max = 10, applicationName = 'c2b' }: ClientOptions): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000, application_name: applicationName });
  const db = drizzle(pool, { schema }) as unknown as Db;
  return { db, pool };
}
