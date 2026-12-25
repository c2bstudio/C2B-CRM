import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate, MIGRATIONS_DIR } from '../src/migrate.js';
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

/**
 * A database as managed hosts give it: its owner is no superuser, so row security holds for them too. Has the
 * migrations before `before`; `up` runs the rest. Queries outside `asOwner` are a superuser's.
 */
export async function ownedDb(before = '~') {
  const pg = new PGlite({ extensions: { citext, pg_trgm } });
  await pg.exec(`create role plain_owner createrole; alter schema public owner to plain_owner;
    do $$ begin execute format('grant create on database %I to plain_owner', current_database()); end $$`);
  const asOwner = async <T>(work: () => Promise<T>): Promise<T> => {
    await pg.exec('set role plain_owner');
    try { return await work(); } finally { await pg.exec('reset role'); }
  };
  const up = (dir?: string) => asOwner(() => migrate({ exec: (s) => pg.exec(s), query: (s, p) => pg.query(s, p) }, dir));
  const dir = await mkdtemp(join(tmpdir(), 'c2b-owned-'));
  try {
    for (const f of await readdir(MIGRATIONS_DIR)) if (f.endsWith('.sql') && f < before) await copyFile(join(MIGRATIONS_DIR, f), join(dir, f));
    await up(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return { pg, up, asOwner };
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
