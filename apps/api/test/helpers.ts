import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { drizzle } from 'drizzle-orm/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { migrate, schema, type Db } from '@c2b/db';
import type { Logger } from '@c2b/log';
import { createApp } from '../src/app.js';
import { AuthService } from '../src/auth/auth.service.js';
import type { Config } from '../src/config.js';

export const testConfig = (over: Partial<Config> = {}): Config => ({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://unused',
  API_PORT: 0,
  WEB_ORIGIN: 'http://localhost:3000',
  LOG_LEVEL: 'silent',
  SESSION_SECRET: 'test-session-secret-at-least-32-characters',
  MFA_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
  MFA_RECORD_KEY: false,
  SIGNIN_WHATSAPP_TEMPLATE: 'sign_in_code',
  ...over,
});

/** A migrated in-process Postgres and an app on top of it. */
export async function testApp(opts: { config?: Partial<Config>; log?: Logger } = {}): Promise<{ app: NestFastifyApplication; db: Db; pg: PGlite }> {
  const pg = new PGlite({ extensions: { citext, pg_trgm } });
  await migrate({ exec: (s) => pg.exec(s), query: (s, p) => pg.query(s, p) });
  const db = drizzle(pg, { schema }) as unknown as Db;
  const app = await createApp(testConfig(opts.config), { db, log: opts.log });
  app.get(AuthService).fetcher = async () => new Response(null);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return { app, db, pg };
}
