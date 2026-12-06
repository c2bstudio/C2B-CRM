import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from '../src/migrate.js';
import * as schema from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';

/** A fresh, fully migrated in-process Postgres 17 for each test file. */
export async function testDb(): Promise<{ db: Db; pg: PGlite }> {
  const pg = new PGlite({ extensions: { citext } });
  await migrate({ exec: (s) => pg.exec(s), query: (s, p) => pg.query(s, p) });
  const db = drizzle(pg, { schema }) as unknown as Db;
  return { db, pg };
}

/** Creates an agency and one workspace, the way sign-up does. */
export async function seedWorkspace(db: Db, name: string): Promise<string> {
  const agencyId = newId();
  const workspaceId = newId();
  await withTenant(db, { workspaceId }, async (tx) => {
    await tx.insert(schema.agencies).values({ id: agencyId, name });
    await tx.insert(schema.workspaces).values({
      id: workspaceId,
      agencyId,
      name,
      slug: `${name.toLowerCase()}-${workspaceId.slice(-6)}`,
    });
  });
  return workspaceId;
}
