import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { agencies, agencyMembers, invitations, memberships, sessions, users, workspaces } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

const rows = <T>(r: unknown) => (r as { rows: T[] }).rows;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}
const RLS = /row-level security|permission denied/;

let db: Db;
type Seed = Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let a: Seed;
let b: Seed;

const as = <T>(ws: string, actor: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: ws, actorId: actor }, fn);

async function newUser(email: string): Promise<string> {
  const id = newId();
  await withoutTenant(db, (tx) => tx.insert(users).values({ id, email, name: email.split('@')[0]! }), { actorId: id });
  return id;
}

async function invite(ws: string, by: string, email: string, role: 'admin' | 'member' | 'viewer', expiresIn = 86_400_000) {
  const token = `tok-${newId()}`;
  await as(ws, by, (tx) => tx.insert(invitations).values({
    id: newId(), workspaceId: ws, email, role, tokenHash: sha(token), invitedBy: by, expiresAt: new Date(Date.now() + expiresIn),
  }));
  return token;
}

const accept = (token: string, actor: string) =>
  withoutTenant(db, async (tx) =>
    rows<{ status: string; workspace_id: string | null; role: string | null }>(
      await tx.execute(sql`select * from auth_accept_invitation(${sha(token)}, ${newId()})`),
    )[0]!, { actorId: actor });

async function join(ws: string, by: string, role: 'admin' | 'member' | 'viewer'): Promise<string> {
  const email = `${role}-${newId().slice(-8)}@team.test`;
  const id = await newUser(email);
  expect((await accept(await invite(ws, by, email, role), id)).status).toBe('joined');
  return id;
}

beforeAll(async () => {
  ({ db } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
});

describe('agencies and workspaces (review finding 1)', () => {
  it('cannot attach a new workspace to someone else\'s agency', async () => {
    const ws = newId();
    await expectDbError(as(ws, a.ownerId, (tx) => tx.insert(workspaces).values({ id: ws, agencyId: b.agencyId, name: 'Sneaky', slug: `sneaky-${ws.slice(-6)}` })), RLS);
  });

  it('lets an agency owner create another workspace in their own agency, and become its owner', async () => {
    const ws = newId();
    await as(ws, a.ownerId, async (tx) => {
      await tx.insert(workspaces).values({ id: ws, agencyId: a.agencyId, name: 'Alpha Two', slug: `alpha-two-${ws.slice(-6)}` });
      await tx.insert(memberships).values({ id: newId(), workspaceId: ws, userId: a.ownerId, role: 'owner' });
    });
  });

  it('cannot add yourself to an agency that already has members', async () => {
    const intruder = await newUser('intruder@x.test');
    await expectDbError(as(a.workspaceId, intruder, (tx) => tx.insert(agencyMembers).values({ id: newId(), agencyId: a.agencyId, userId: intruder, role: 'owner' })), RLS);
  });

  it('cannot claim an existing agency that has no members', async () => {
    const claimer = await newUser('claimer@x.test');
    const orphan = newId();
    await withoutTenant(db, (tx) => tx.insert(agencies).values({ id: orphan, name: 'Orphan' }), { actorId: claimer });
    // A later transaction: the agency is no longer "new", so the founder rule does not apply.
    await expectDbError(withoutTenant(db, (tx) => tx.insert(agencyMembers).values({ id: newId(), agencyId: orphan, userId: claimer, role: 'owner' }), { actorId: claimer }), RLS);
  });

  it('an agency keeps its last owner', async () => {
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.delete(agencyMembers).where(eq(agencyMembers.userId, a.ownerId))), /agency needs at least one owner/);
  });

  it('lets only agency owners and admins rename the agency', async () => {
    const member = await join(a.workspaceId, a.ownerId, 'member');
    await as(a.workspaceId, member, (tx) => tx.update(agencies).set({ name: 'Renamed by member' }).where(eq(agencies.id, a.agencyId)));
    const [row] = await as(a.workspaceId, a.ownerId, (tx) => tx.select({ name: agencies.name }).from(agencies));
    expect(row?.name).toBe('Alpha');
  });

  it('lets only owners and admins change workspace settings', async () => {
    const viewer = await join(a.workspaceId, a.ownerId, 'viewer');
    await as(a.workspaceId, viewer, (tx) => tx.update(workspaces).set({ name: 'Viewer was here' }).where(eq(workspaces.id, a.workspaceId)));
    const [row] = await as(a.workspaceId, a.ownerId, (tx) => tx.select({ name: workspaces.name }).from(workspaces));
    expect(row?.name).toBe('Alpha');
  });

  it('lets no one move a workspace to another agency or change its slug (migration 0014)', async () => {
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.update(workspaces).set({ agencyId: b.agencyId }).where(eq(workspaces.id, a.workspaceId))), /permission denied/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.update(workspaces).set({ slug: 'taken-over' }).where(eq(workspaces.id, a.workspaceId))), /permission denied/);
    await as(a.workspaceId, a.ownerId, (tx) => tx.update(workspaces).set({ legalName: 'Alpha Pvt Ltd' }).where(eq(workspaces.id, a.workspaceId)));
    const [row] = await as(a.workspaceId, a.ownerId, (tx) => tx.select({ legalName: workspaces.legalName }).from(workspaces));
    expect(row?.legalName).toBe('Alpha Pvt Ltd');
  });
});

describe('memberships and roles (review finding 2)', () => {
  it('cannot insert yourself into an existing workspace', async () => {
    const outsider = await newUser('outsider@x.test');
    await expectDbError(as(a.workspaceId, outsider, (tx) => tx.insert(memberships).values({ id: newId(), workspaceId: a.workspaceId, userId: outsider, role: 'owner' })), RLS);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(memberships).values({ id: newId(), workspaceId: a.workspaceId, userId: outsider, role: 'member' })), RLS);
  });

  it('stops members from changing roles', async () => {
    const member = await join(a.workspaceId, a.ownerId, 'member');
    await as(a.workspaceId, member, (tx) => tx.update(memberships).set({ role: 'admin' }).where(eq(memberships.userId, member)));
    const [m] = await as(a.workspaceId, a.ownerId, (tx) => tx.select({ role: memberships.role }).from(memberships).where(eq(memberships.userId, member)));
    expect(m?.role).toBe('member');
  });

  it('lets admins manage members but never owners', async () => {
    const admin = await join(a.workspaceId, a.ownerId, 'admin');
    const member = await join(a.workspaceId, a.ownerId, 'member');
    await as(a.workspaceId, admin, (tx) => tx.update(memberships).set({ role: 'viewer' }).where(eq(memberships.userId, member)));
    await expectDbError(as(a.workspaceId, admin, (tx) => tx.update(memberships).set({ role: 'owner' }).where(eq(memberships.userId, member))), RLS);
    await as(a.workspaceId, admin, (tx) => tx.update(memberships).set({ role: 'viewer' }).where(eq(memberships.userId, a.ownerId)));
    await as(a.workspaceId, admin, (tx) => tx.delete(memberships).where(eq(memberships.userId, a.ownerId)));
    const roles = await as(a.workspaceId, a.ownerId, (tx) => tx.select({ userId: memberships.userId, role: memberships.role }).from(memberships));
    expect(roles.find((r) => r.userId === a.ownerId)?.role).toBe('owner');
    expect(roles.find((r) => r.userId === member)?.role).toBe('viewer');
  });

  it('keeps at least one owner', async () => {
    await expectDbError(as(b.workspaceId, b.ownerId, (tx) => tx.update(memberships).set({ role: 'admin' }).where(eq(memberships.userId, b.ownerId))), /at least one owner/);
    await expectDbError(as(b.workspaceId, b.ownerId, (tx) => tx.delete(memberships).where(eq(memberships.userId, b.ownerId))), /at least one owner/);
  });

  it('signs a removed member out of that workspace', async () => {
    const member = await join(b.workspaceId, b.ownerId, 'member');
    await withoutTenant(db, (tx) => tx.insert(sessions).values({ id: `s-${member}`, userId: member, workspaceId: b.workspaceId, expiresAt: new Date(Date.now() + 60_000) }), { actorId: member });
    await as(b.workspaceId, b.ownerId, (tx) => tx.delete(memberships).where(eq(memberships.userId, member)));
    const left = await withoutTenant(db, (tx) => tx.select().from(sessions), { actorId: member });
    expect(left).toHaveLength(0);
  });
});

describe('invitations', () => {
  it('are visible and writable only to owners and admins of the workspace', async () => {
    const member = await join(a.workspaceId, a.ownerId, 'member');
    await invite(a.workspaceId, a.ownerId, 'pending@x.test', 'viewer');
    expect(await as(a.workspaceId, member, (tx) => tx.select().from(invitations))).toHaveLength(0);
    expect(await as(b.workspaceId, b.ownerId, (tx) => tx.select().from(invitations).where(eq(invitations.workspaceId, a.workspaceId)))).toHaveLength(0);
    await expectDbError(invite(a.workspaceId, member, 'more@x.test', 'admin'), RLS);
  });

  it('can be accepted only by the invited email, once, before expiry', async () => {
    const token = await invite(a.workspaceId, a.ownerId, 'right@x.test', 'member');
    const wrong = await newUser('wrong@x.test');
    const right = await newUser('right@x.test');
    expect((await accept(token, wrong)).status).toBe('email_mismatch');
    expect(await accept(token, right)).toMatchObject({ status: 'joined', workspace_id: a.workspaceId, role: 'member' });
    // Used: the same person retrying is told they are in (no second join); anyone else, invalid.
    expect(await accept(token, right)).toMatchObject({ status: 'already_member', workspace_id: a.workspaceId, role: 'member' });
    expect((await accept(token, wrong)).status).toBe('invalid');
    const joins = rows<{ n: number }>(await withoutTenant(db, (tx) => tx.execute(sql`select count(*)::int as n from auth_user_workspaces()`), { actorId: right }));
    expect(joins[0]?.n).toBe(1);

    const late = await newUser('late@x.test');
    const expired = await invite(a.workspaceId, a.ownerId, 'late@x.test', 'member', -1000);
    expect((await accept(expired, late)).status).toBe('invalid');
  });

  it('previews only pending invitations', async () => {
    const token = await invite(b.workspaceId, b.ownerId, 'preview@x.test', 'admin');
    const preview = (t: string) => withoutTenant(db, async (tx) => rows<{ workspace_name: string; account_exists: boolean }>(
      await tx.execute(sql`select * from auth_invitation_preview(${sha(t)})`)));
    expect(await preview(token)).toMatchObject([{ workspace_name: 'Beta', account_exists: false }]);
    expect(await preview('not-a-token')).toHaveLength(0);
  });
});

describe('workspace switching', () => {
  it('moves a session only to a workspace the user belongs to', async () => {
    const sid = `switch-${newId()}`;
    await withoutTenant(db, (tx) => tx.insert(sessions).values({ id: sid, userId: a.ownerId, workspaceId: a.workspaceId, expiresAt: new Date(Date.now() + 60_000) }), { actorId: a.ownerId });
    const sw = (ws: string) => withoutTenant(db, async (tx) => rows<{ ok: boolean }>(await tx.execute(sql`select auth_switch_workspace(${sid}, ${ws}) as ok`))[0]!.ok, { actorId: a.ownerId });
    expect(await sw(b.workspaceId)).toBe(false);
    const list = await withoutTenant(db, async (tx) => rows<{ name: string }>(await tx.execute(sql`select name from auth_user_workspaces()`)), { actorId: a.ownerId });
    expect(list.map((w) => w.name)).toEqual(['Alpha', 'Alpha Two']);
  });
});

describe('two-factor state', () => {
  it('never lets the app role read TOTP secrets', async () => {
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.execute(sql`select mfa_secret from users`)), /permission denied/);
  });

  it('accepts each time step once', async () => {
    const step = (n: number) => withoutTenant(db, async (tx) => rows<{ ok: boolean }>(await tx.execute(sql`select auth_mfa_consume_step(${n}) as ok`))[0]!.ok, { actorId: b.ownerId });
    expect(await step(1000)).toBe(true);
    expect(await step(1000)).toBe(false);
    expect(await step(999)).toBe(false);
    expect(await step(1001)).toBe(true);
  });

  it('spends a recovery code once, and only the owner\'s', async () => {
    await withoutTenant(db, (tx) => tx.execute(sql`insert into mfa_recovery_codes (id, user_id, code_hash) values (${newId()}, ${b.ownerId}, ${sha('code-1')})`), { actorId: b.ownerId });
    const use = (actor: string) => withoutTenant(db, async (tx) => rows<{ ok: boolean }>(await tx.execute(sql`select auth_mfa_use_recovery_code(${sha('code-1')}) as ok`))[0]!.ok, { actorId: actor });
    expect(await use(a.ownerId)).toBe(false);
    expect(await use(b.ownerId)).toBe(true);
    expect(await use(b.ownerId)).toBe(false);
  });
});
