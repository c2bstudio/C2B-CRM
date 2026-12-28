import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { drizzle } from 'drizzle-orm/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { agencyMembers, memberships, sessions, users, workspaces } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { migrate, MIGRATIONS_DIR, type SqlRunner } from '../src/migrate.js';
import { connectionProblems, inspectConnection } from '../src/safety.js';
import { testDb } from './helpers.js';

type Rows<T> = { rows: T[] };
const rows = <T>(r: unknown) => (r as Rows<T>).rows;

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}

let db: Db;
let pg: PGlite;
interface Tenant { workspaceId: string; agencyId: string; userId: string; sessionId: string }
let a: Tenant;
let b: Tenant;

/** Sign-up as the API does it: agency, user, workspace, memberships and a session. */
async function signUp(name: string): Promise<Tenant> {
  const t = { workspaceId: newId(), agencyId: newId(), userId: newId(), sessionId: `sess-${name}` };
  await withTenant(db, { workspaceId: t.workspaceId, actorId: t.userId }, async (tx) => {
    await tx.execute(sql`insert into agencies (id, name) values (${t.agencyId}, ${name})`);
    await tx.insert(users).values({ id: t.userId, email: `${name}@test.dev`, name, passwordHash: 'hash-' + name });
    await tx.insert(agencyMembers).values({ id: newId(), agencyId: t.agencyId, userId: t.userId, role: 'owner' });
    await tx.insert(workspaces).values({ id: t.workspaceId, agencyId: t.agencyId, name, slug: `${name}-${t.workspaceId.slice(-6)}` });
    await tx.insert(memberships).values({ id: newId(), workspaceId: t.workspaceId, userId: t.userId, role: 'owner' });
    await tx.insert(sessions).values({
      id: t.sessionId, userId: t.userId, workspaceId: t.workspaceId, expiresAt: new Date(Date.now() + 86_400_000),
    });
  });
  return t;
}

const session = (id: string, maxAge = '90 days') =>
  withoutTenant(db, async (tx) =>
    rows<{ user_id: string; role: string }>(
      await tx.execute(sql`select * from auth_session(${id}, interval '1 hour', interval '14 days', ${maxAge}::interval)`),
    ),
  );

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await signUp('alpha');
  b = await signUp('beta');
});

describe('users, agency members and sessions are tenant-scoped (audit findings 3, 4)', () => {
  it('shows only users of the current workspace', async () => {
    const seen = await withTenant(db, { workspaceId: b.workspaceId, actorId: b.userId }, (tx) =>
      tx.select({ email: users.email }).from(users));
    expect(seen.map((u) => u.email)).toEqual(['beta@test.dev']);
  });

  it('never lets the app role read password hashes', async () => {
    await expectDbError(
      withTenant(db, { workspaceId: a.workspaceId, actorId: a.userId }, (tx) => tx.execute(sql`select password_hash from users`)),
      /permission denied/,
    );
  });

  it('cannot change another user', async () => {
    await withTenant(db, { workspaceId: b.workspaceId, actorId: b.userId }, (tx) =>
      tx.execute(sql`update users set name = 'Hacked' where id = ${a.userId}`));
    const [row] = await withTenant(db, { workspaceId: a.workspaceId, actorId: a.userId }, (tx) =>
      tx.select({ name: users.name }).from(users));
    expect(row?.name).toBe('alpha');
  });

  it('hides other agencies’ members and blocks joining another agency', async () => {
    const seen = await withTenant(db, { workspaceId: b.workspaceId, actorId: b.userId }, (tx) => tx.select().from(agencyMembers));
    expect(seen.map((m) => m.agencyId)).toEqual([b.agencyId]);
    await expectDbError(
      withTenant(db, { workspaceId: b.workspaceId, actorId: b.userId }, (tx) =>
        tx.insert(agencyMembers).values({ id: newId(), agencyId: a.agencyId, userId: b.userId, role: 'owner' })),
      /row-level security/,
    );
  });

  it('shows a user only their own sessions', async () => {
    const seen = await withTenant(db, { workspaceId: b.workspaceId, actorId: b.userId }, (tx) => tx.select().from(sessions));
    expect(seen.map((s) => s.id)).toEqual([b.sessionId]);
    const none = await withoutTenant(db, (tx) => tx.select().from(sessions));
    expect(none).toHaveLength(0);
  });
});

describe('auth functions (audit findings 2, 12)', () => {
  it('lists workspaces only for the acting user', async () => {
    const mine = await withoutTenant(db, async (tx) =>
      rows<{ workspace_id: string }>(await tx.execute(sql`select workspace_id from auth_user_workspaces()`)), { actorId: a.userId });
    expect(mine.map((r) => r.workspace_id)).toEqual([a.workspaceId]);
    const anonymous = await withoutTenant(db, async (tx) =>
      rows(await tx.execute(sql`select * from auth_user_workspaces()`)));
    expect(anonymous).toHaveLength(0);
  });

  it('resolves a live session with its role', async () => {
    expect(await session(a.sessionId)).toEqual([{ user_id: a.userId, workspace_id: a.workspaceId, role: 'owner' }]);
  });

  it('rejects sessions past the absolute lifetime', async () => {
    expect(await session(a.sessionId, '0 seconds')).toHaveLength(0);
  });

  it('ends every session when a user is soft-deleted', async () => {
    const c = await signUp('gamma');
    await withTenant(db, { workspaceId: c.workspaceId, actorId: c.userId }, (tx) =>
      tx.execute(sql`update users set deleted_at = now() where id = ${c.userId}`));
    expect(await session(c.sessionId)).toHaveLength(0);
    const left = await pg.query<{ n: number }>(`select count(*)::int as n from sessions where user_id = $1`, [c.userId]);
    expect(left.rows[0]?.n).toBe(0);
  });

  it('hides deleted users from sign-in', async () => {
    const found = await withoutTenant(db, async (tx) =>
      rows(await tx.execute(sql`select * from auth_find_user('gamma@test.dev')`)));
    expect(found).toHaveLength(0);
  });
});

describe('connection safety check (audit finding 6)', () => {
  it.each([['crm_app', 'api', 'worker'], ['crm_worker', 'worker', 'api']] as const)('flags a superuser login and passes %s for the %s only', async (login, own, other) => {
    expect(connectionProblems(await inspectConnection(db), own)).toContain('is a superuser');
    await pg.exec(`set role ${login}`);
    try {
      expect(connectionProblems(await inspectConnection(db), own)).toEqual([]);
      expect(connectionProblems(await inspectConnection(db), other)).toHaveLength(1);
      await expectDbError(db.execute(sql`select * from contacts`), /permission denied/);
    } finally {
      await pg.exec('reset role');
    }
  });
});

it('lets only the worker do work across workspaces', async () => {
  const { rows: [r] } = await pg.query(`select pg_has_role('crm_app', 'job_runner', 'member') as app, pg_has_role('crm_worker', 'job_runner', 'member') as worker,
    pg_has_role('crm_app', 'webhook_caller', 'member') as told, pg_has_role('app_user', 'webhook_caller', 'member') as request`);
  expect(r).toEqual({ app: false, worker: true, told: true, request: false });
});

it('gives the worker an empty queue of its own and leaves the old worker its own', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'c2b-queue-'));
  const old = new PGlite({ extensions: { citext, pg_trgm } });
  const as = async (role: string, work: () => Promise<unknown>) => {
    await old.exec(`set role ${role}`);
    try { return await work(); } finally { await old.exec('reset role'); }
  };
  const run: SqlRunner = { exec: (s) => old.exec(s), query: (s, p) => old.query(s, p) };
  try {
    for (const f of (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql') && f < '0035_')) await copyFile(join(MIGRATIONS_DIR, f), join(dir, f));
    await migrate(run, dir);
    await old.exec('create schema pgboss authorization crm_app');
    await as('crm_app', () => old.exec(`create table pgboss.job (id serial primary key, name text);
      create function pgboss.add() returns void language sql as 'insert into pgboss.job (name) values (''sweep'')'`));
    await migrate(run);
    const work = () => as('crm_app', () => old.exec(`select pgboss.add(); update pgboss.job set name = 'done'; delete from pgboss.job`));
    await work();
    await as('crm_worker', () => old.exec('create table jobs.job (id int)'));
    await expectDbError(as('crm_app', () => old.exec('insert into jobs.job values (1)')), /permission denied/);
    await expectDbError(as('crm_worker', () => old.exec('select * from pgboss.job')), /permission denied/);
  } finally {
    await old.close();
    await rm(dir, { recursive: true, force: true });
  }
});

describe('session sweep', () => {
  it('removes expired sessions through the narrow function', async () => {
    const c = await signUp('delta');
    await pg.query(`update sessions set expires_at = now() - interval '1 minute' where id = $1`, [c.sessionId]);
    const removed = await withoutTenant(db, async (tx) =>
      rows<{ n: number }>(await tx.execute(sql`select auth_sweep_sessions() as n`)));
    expect(removed[0]?.n).toBe(1);
  });
});
