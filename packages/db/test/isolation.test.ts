import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { contacts, workspaces } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import type { PGlite } from '@electric-sql/pglite';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

/** Drizzle wraps driver errors; the Postgres message is on `cause`. */
async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}

let db: Db;
let pg: PGlite;
let a: string;
let b: string;
let ownerA: string;
let ownerB: string;
let contactA: string;

/** Contacts are visible to members only (0010), so each workspace acts as its owner. */
const asA = () => ({ workspaceId: a, actorId: ownerA });
const asB = () => ({ workspaceId: b, actorId: ownerB });

beforeAll(async () => {
  ({ db, pg } = await testDb());
  ({ workspaceId: a, ownerId: ownerA } = await seedWorkspaceWithOwner(db, 'Alpha'));
  ({ workspaceId: b, ownerId: ownerB } = await seedWorkspaceWithOwner(db, 'Beta'));
  contactA = newId();
  await withTenant(db, asA(), (tx) =>
    tx.insert(contacts).values({ id: contactA, workspaceId: a, name: 'Asha', email: 'asha@alpha.test' }),
  );
  await withTenant(db, asB(), (tx) =>
    tx.insert(contacts).values({ id: newId(), workspaceId: b, name: 'Bala', email: 'bala@beta.test' }),
  );
});

describe('workspace isolation', () => {
  it('shows each workspace only its own contacts', async () => {
    const seenByA = await withTenant(db, asA(), (tx) => tx.select().from(contacts));
    const seenByB = await withTenant(db, asB(), (tx) => tx.select().from(contacts));
    expect(seenByA.map((c) => c.name)).toEqual(['Asha']);
    expect(seenByB.map((c) => c.name)).toEqual(['Bala']);
  });

  it('cannot read another workspace row even by id', async () => {
    const rows = await withTenant(db, asB(), (tx) =>
      tx.select().from(contacts).where(eq(contacts.id, contactA)),
    );
    expect(rows).toHaveLength(0);
  });

  it('cannot update or delete another workspace row', async () => {
    await withTenant(db, asB(), async (tx) => {
      await tx.update(contacts).set({ name: 'Hacked' }).where(eq(contacts.id, contactA));
    });
    await expectDbError(withTenant(db, asB(), (tx) => tx.delete(contacts).where(eq(contacts.id, contactA))), /permission denied/);
    const rows = await withTenant(db, asA(), (tx) =>
      tx.select().from(contacts).where(eq(contacts.id, contactA)),
    );
    expect(rows[0]?.name).toBe('Asha');
  });

  it('rejects writing a row into another workspace', async () => {
    await expectDbError(
      withTenant(db, asB(), (tx) =>
        tx.insert(contacts).values({ id: newId(), workspaceId: a, name: 'Planted' }),
      ),
      /row-level security/,
    );
  });

  it('sees only the current workspace in the workspaces table', async () => {
    const rows = await withTenant(db, asA(), (tx) => tx.select().from(workspaces));
    expect(rows.map((w) => w.id)).toEqual([a]);
  });

  it('shows nothing when no workspace is set', async () => {
    const rows = await withoutTenant(db, (tx) => tx.select().from(contacts));
    expect(rows).toHaveLength(0);
  });

  it('denies table access to the login role until a tenant role is set', async () => {
    await pg.exec(`do $$ begin
      if not exists (select from pg_roles where rolname = 'crm_app') then
        create role crm_app noinherit; grant app_user, portal_user to crm_app;
      end if; end $$;`);
    await expect(pg.exec('set role crm_app; select * from contacts;')).rejects.toThrow(/permission denied/);
    await pg.exec('reset role');
  });

  it('keeps audit logs append-only', async () => {
    await expectDbError(
      withTenant(db, asA(), (tx) => tx.execute(sql`delete from audit_logs`)),
      /permission denied/,
    );
  });
});

describe('schema guards', () => {
  it('enables and forces row-level security on every tenant table', async () => {
    const allowed = new Set<string>(); // no exceptions: sessions are protected too since 0003
    const { rows } = await pg.query<{ table: string; rls: boolean; forced: boolean; policies: number }>(`
      select c.relname as table, c.relrowsecurity as rls, c.relforcerowsecurity as forced,
             (select count(*)::int from pg_policies p where p.tablename = c.relname) as policies
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
      where c.relkind in ('r', 'p')
        and exists (select 1 from information_schema.columns col
                    where col.table_schema = 'public' and col.table_name = c.relname
                      and col.column_name = 'workspace_id')`);
    const unsafe = rows.filter((r) => !allowed.has(r.table) && !(r.rls && r.forced && r.policies > 0));
    expect(unsafe).toEqual([]);
    expect(rows.length).toBeGreaterThan(5);
  });
});
