import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from '../src/migrate.js';
import * as schema from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';

/** A fresh, fully migrated in-process Postgres 17 for each test file. */
export async function testDb(): Promise<{ db: Db; pg: PGlite }> {
  const pg = new PGlite({ extensions: { citext, pg_trgm } });
  await migrate({ exec: (s) => pg.exec(s), query: (s, p) => pg.query(s, p) });
  const db = drizzle(pg, { schema }) as unknown as Db;
  return { db, pg };
}

/** Creates an owner, an agency and one workspace, the way sign-up does. */
export async function seedWorkspace(db: Db, name: string): Promise<string> {
  return (await seedWorkspaceWithOwner(db, name)).workspaceId;
}

export async function seedWorkspaceWithOwner(db: Db, name: string): Promise<{ workspaceId: string; ownerId: string; agencyId: string }> {
  const agencyId = newId();
  const workspaceId = newId();
  const ownerId = newId();
  await withTenant(db, { workspaceId, actorId: ownerId }, async (tx) => {
    await tx.insert(schema.agencies).values({ id: agencyId, name });
    await tx.insert(schema.users).values({ id: ownerId, email: `owner-${ownerId.slice(-8)}@${name.toLowerCase()}.test`, name: `${name} Owner` });
    await tx.insert(schema.agencyMembers).values({ id: newId(), agencyId, userId: ownerId, role: 'owner' });
    await tx.insert(schema.workspaces).values({
      id: workspaceId,
      agencyId,
      name,
      slug: `${name.toLowerCase()}-${workspaceId.slice(-6)}`,
    });
    await tx.insert(schema.memberships).values({ id: newId(), workspaceId, userId: ownerId, role: 'owner' });
  });
  return { workspaceId, ownerId, agencyId };
}
