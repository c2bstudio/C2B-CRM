import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { memberships, snapshots, workspaces } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { ownedDb, seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0047: an agency's people reach its own workspaces only, and leave no way back in.

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let agency = '';
const as = <T>(workspaceId: string, actorId: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId, actorId }, fn);
const one = async <T>(workspaceId: string, actorId: string, query: ReturnType<typeof sql>) => ((await as(workspaceId, actorId, (tx) => tx.execute(query))) as unknown as { rows: T[] }).rows;
const person = async (name: string) => { const id = newId(); await pg.query(`insert into users (id, email, name) values ($1, $2, $3)`, [id, `${name}@agency.test`, name]); return id; };
const join = (workspaceId: string, userId: string, role: string) => pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, $4)`, [newId(), workspaceId, userId, role]);
const open = async (by = a.ownerId) => {
  const id = newId();
  await as(id, by, async (tx) => {
    await tx.insert(workspaces).values({ id, agencyId: agency, name: 'Client', slug: id });
    await tx.insert(memberships).values({ id: newId(), workspaceId: id, userId: by, role: 'owner' });
    await tx.execute(sql`select agency_fill_workspace()`);
  });
  return id;
};
const roles = async (workspaceId: string) => Object.fromEntries((await pg.query<{ user_id: string; role: string }>(`select user_id, role from memberships where workspace_id = $1`, [workspaceId])).rows.map((r) => [r.user_id, r.role]));
const add = async (by: string, user: string, role = 'admin') => (await one<{ ok: boolean }>(a.workspaceId, by, sql`select agency_add_person(${user}::uuid, ${role}) as ok`))[0]!.ok;
const remove = async (by: string, user: string) => (await one<{ ok: boolean }>(a.workspaceId, by, sql`select ok from agency_remove_person(${user}::uuid)`))[0]!.ok;
const release = async (by: string, workspace: string, to: string, from = a.workspaceId) => (await one<{ said: string }>(from, by, sql`select said from agency_release(${workspace}::uuid, ${to}::uuid)`))[0]!.said;

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  agency = (await pg.query<{ agency_id: string }>(`select agency_id from workspaces where id = $1`, [a.workspaceId])).rows[0]!.agency_id;
});

describe('an agency', () => {
  it('has its people in each of its workspaces, and nobody else', async () => {
    const [staff, client] = [await person('staff'), await person('client')];
    const first = await open();
    expect(await add(a.ownerId, staff)).toBe(false); // not in the workspace yet
    await join(a.workspaceId, staff, 'viewer');
    expect(await add(staff, staff)).toBe(false);
    expect(await add(b.ownerId, staff)).toBe(false);
    expect(await add(a.ownerId, staff)).toBe(true);
    // Where they are in already, the role they were given there stays.
    expect([(await roles(a.workspaceId))[staff], (await roles(first))[staff]]).toEqual(['viewer', 'admin']);
    const second = await open(staff);
    expect(await roles(second)).toEqual({ [staff]: 'owner', [a.ownerId]: 'owner' });
    await join(first, client, 'owner');

    const seen = async (workspace: string, who: string) => (await one(workspace, who, sql`select id from agency_accounts()`)).length;
    expect([await seen(a.workspaceId, a.ownerId), await seen(first, staff), await seen(first, client), await seen(b.workspaceId, b.ownerId), await seen(a.workspaceId, b.ownerId)]).toEqual([3, 3, 0, 1, 0]);
    expect(await add(client, client)).toBe(false);
    await expect(as(newId(), client, (tx) => tx.insert(workspaces).values({ id: newId(), agencyId: agency, name: 'X', slug: 'x' }))).rejects.toThrow();
  });

  it('leaves whoever the client invited to the client, accepted before or after the agency let them in', async () => {
    const theirs = await open();
    const client = await person('inviter');
    await join(theirs, client, 'owner');
    const accept = (who: string, token: string) => withoutTenant(db, (tx) => tx.execute(sql`select status from auth_accept_invitation(${token}, ${newId()})`), { actorId: who });
    const stay: Record<string, boolean> = {};
    for (const [name, by, first] of [['before', client, true], ['after', client, false], ['byagency', a.ownerId, false]] as const) {
      const who = await person(name);
      await join(a.workspaceId, who, 'member');
      await pg.query(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, $3, 'admin', $4, $5, now() + interval '1 day')`, [newId(), theirs, `${name}@agency.test`, name, by]);
      if (first) await accept(who, name);
      expect(await add(a.ownerId, who)).toBe(true);
      if (!first) expect((await accept(who, name)) as unknown as { rows: unknown[] }).toMatchObject({ rows: [{ status: 'already_member' }] });
      await pg.query(`update memberships set role = 'viewer' where workspace_id = $1 and user_id = $2`, [theirs, a.ownerId]);
      expect(await remove(a.ownerId, who)).toBe(true);
      stay[name] = who in (await roles(theirs));
      await pg.query(`update memberships set role = 'owner' where workspace_id = $1 and user_id = $2`, [theirs, a.ownerId]);
    }
    expect(stay).toEqual({ before: true, after: true, byagency: false });
  });

  it('gives someone the client invited the role the client chose, whoever sent it is by then', async () => {
    const theirs = await open();
    const [client, helper] = [await person('chooser'), await person('helper')];
    await join(theirs, client, 'owner');
    await join(theirs, helper, 'admin');
    await join(a.workspaceId, helper, 'member');
    const invite = async (name: string, by: string, where = theirs) => {
      const who = await person(name);
      await join(a.workspaceId, who, 'member');
      await pg.query(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, $3, 'viewer', $4, $5, now() + interval '1 day')`, [newId(), where, `${name}@agency.test`, name, by]);
      return who;
    };
    const accept = (who: string, token: string) => withoutTenant(db, (tx) => tx.execute(sql`select status from auth_accept_invitation(${token}, ${newId()})`), { actorId: who });
    const place = async (who: string, where = theirs) => (await pg.query(`select role, from_agency from memberships where workspace_id = $1 and user_id = $2`, [where, who])).rows[0];
    const [lower, joined, ours] = [await invite('chosen', client), await invite('joined', helper), await invite('ours', a.ownerId)];
    for (const who of [lower, joined, ours]) expect(await add(a.ownerId, who, 'owner')).toBe(true);
    expect(await add(a.ownerId, helper)).toBe(true); // after sending it: still the client's invitation
    for (const [who, token] of [[lower, 'chosen'], [joined, 'joined'], [ours, 'ours']] as const) await accept(who, token);
    expect([await place(lower), await place(joined), await place(ours)]).toEqual([{ role: 'viewer', from_agency: false }, { role: 'viewer', from_agency: false }, { role: 'owner', from_agency: true }]);
    // The only owner stays one, and the agency's.
    const alone = await open();
    await join(alone, client, 'admin');
    const only = await invite('only', client, alone);
    expect(await add(a.ownerId, only, 'owner')).toBe(true);
    await pg.query(`delete from memberships where workspace_id = $1 and user_id <> all ($2)`, [alone, [only, client]]);
    await accept(only, 'only');
    expect(await place(only, alone)).toEqual({ role: 'owner', from_agency: true });
    await pg.query(`update memberships set role = 'viewer' where workspace_id = $1 and user_id = $2`, [theirs, a.ownerId]);
    for (const who of [lower, joined, ours, helper, only]) expect(await remove(a.ownerId, who)).toBe(true);
    expect([await place(lower), await place(joined), await place(ours)]).toEqual([{ role: 'viewer', from_agency: false }, { role: 'viewer', from_agency: false }, undefined]);
  });

  it('writes who got in, who is out and what an invitation changed into the log of each workspace', async () => {
    const theirs = await open();
    const [client, staff] = [await person('logs'), await person('logged')];
    await join(theirs, client, 'owner');
    await join(a.workspaceId, staff, 'member');
    const said = async () => (await pg.query<{ s: string }>(`select action || ' ' || coalesce(diff::text, '') as s from audit_logs where workspace_id = $1 and entity_id = $2 order by created_at, id`, [theirs, staff])).rows.map((r) => r.s);
    expect(await add(a.ownerId, staff)).toBe(true);
    await pg.query(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, 'logged@agency.test', 'viewer', 'logged', $3, now() + interval '1 day')`, [newId(), theirs, client]);
    for (let i = 0; i < 2; i++) await withoutTenant(db, (tx) => tx.execute(sql`select status from auth_accept_invitation('logged', ${newId()})`), { actorId: staff });
    const role = '{"fields": ["role"]}';
    expect(await said()).toEqual([`member.added ${role}`, `member.role_changed ${role}`]);
    expect(await remove(a.ownerId, staff)).toBe(true);
    expect(await said()).toHaveLength(2); // the client invited them: they stay
    // A workspace made later has everyone who came with it in its log.
    await join(a.workspaceId, staff, 'member');
    expect(await add(a.ownerId, staff)).toBe(true);
    const later = await open();
    expect((await pg.query(`select action from audit_logs where workspace_id = $1 and entity_id = $2`, [later, staff])).rows).toEqual([{ action: 'member.added' }]);
    expect((await pg.query(`select action from audit_logs where workspace_id = $1 and entity_id = $2`, [later, a.ownerId])).rows).toEqual([]);
    expect(await remove(a.ownerId, staff)).toBe(true);
    expect((await pg.query<{ action: string }>(`select action from audit_logs where workspace_id = $1 and entity_id = $2 order by created_at, id`, [later, staff])).rows.map((r) => r.action).toSorted()).toEqual(['member.added', 'member.removed']);
  });

  it('puts out whoever the agency invited at a hand-over, unless they are named as the client’s', async () => {
    const id = await open();
    const people: Record<string, string> = {};
    const invited = async (name: string, by: string, role = 'admin') => {
      people[name] = await person(name);
      await pg.query(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, $3, $4, $5, $6, now() + interval '1 day')`, [newId(), id, `${name}@agency.test`, role, name, by]);
      await withoutTenant(db, (tx) => tx.execute(sql`select status from auth_accept_invitation(${name}, ${newId()})`), { actorId: people[name]! });
      return people[name]!;
    };
    const heir = await invited('i-heir', a.ownerId);
    const [works, helper] = [await invited('i-works', a.ownerId), await invited('i-helper', a.ownerId)];
    const own = await invited('i-own', heir);
    const raised = await invited('i-raised', a.ownerId, 'member');
    const give = (by: string, who: string, role: 'owner' | 'admin') => as(id, by, (tx) => tx.update(memberships).set({ role }).where(eq(memberships.userId, who)));
    await give(a.ownerId, heir, 'owner');
    await give(heir, raised, 'admin'); // the client's from then on
    const keyOf = async (by: string) => pg.query(`insert into intake_keys (id, workspace_id, name, prefix, key_hash, created_by) values ($1, $2, $3, 'c2bm_abcd', sha256($3::text::bytea), $4)`, [newId(), id, by, by]);
    for (const by of [helper, works]) await keyOf(by);
    const listed = async (who: string) => (await one<{ id: string; invited: { userId: string }[] }>(a.workspaceId, who, sql`select id, invited from agency_accounts()`)).find((w) => w.id === id)!.invited.map((p) => p.userId);
    expect((await listed(a.ownerId)).toSorted()).toEqual([heir, works, helper].toSorted());
    expect((await one<{ said: string }>(a.workspaceId, a.ownerId, sql`select said from agency_release(${id}::uuid, ${heir}::uuid, ${`{${works}}`}::uuid[])`))[0]!.said).toBe('done');
    expect(await roles(id)).toEqual({ [heir]: 'owner', [works]: 'admin', [own]: 'admin', [raised]: 'admin' });
    expect((await pg.query(`select count(*)::int as n from memberships where workspace_id = $1 and invited_by_agency`, [id])).rows).toEqual([{ n: 0 }]);
    expect((await pg.query(`select name from intake_keys where workspace_id = $1 and revoked_at is null`, [id])).rows).toEqual([{ name: works }]);
    const log = (await pg.query<{ action: string; entity_id: string }>(`select action, entity_id from audit_logs where workspace_id = $1 and action in ('member.removed', 'workspace.handed_over')`, [id])).rows;
    expect(log.filter((l) => l.action === 'workspace.handed_over').map((l) => l.entity_id)).toEqual([heir]);
    expect(log.filter((l) => l.action === 'member.removed').map((l) => l.entity_id)).toEqual(expect.arrayContaining([helper, a.ownerId]));
  });

  it('notes who saves a webhook, also when an older version of the app saves it', async () => {
    const other = await person('saver');
    await join(b.workspaceId, other, 'admin');
    const id = newId();
    await pg.query(`insert into webhooks (id, workspace_id, url, events, created_by, create_hash) values ($1, $2, 'https://x.example.com/x', array['lead.created'], $3, sha256('x'))`, [id, b.workspaceId, b.ownerId]);
    await as(b.workspaceId, other, (tx) => tx.execute(sql`update webhooks set url = 'https://y.example.com/y', revision = revision + 1 where id = ${id}`));
    expect((await pg.query(`select created_by from webhooks where id = $1`, [id])).rows).toEqual([{ created_by: other }]);
    await pg.query(`update memberships set role = 'member' where workspace_id = $1 and user_id = $2`, [b.workspaceId, other]);
    expect((await pg.query(`select active, created_by from webhooks where id = $1`, [id])).rows).toEqual([{ active: false, created_by: null }]);
    // Getting the role back does not make them answer for what nobody has looked at since.
    await pg.query(`update memberships set role = 'admin' where workspace_id = $1 and user_id = $2`, [b.workspaceId, other]);
    expect((await pg.query(`select active, created_by from webhooks where id = $1`, [id])).rows).toEqual([{ active: false, created_by: null }]);
  });

  it('lets nobody in where a client has given the agency less', async () => {
    const late = await person('late');
    const theirs = await open();
    await join(theirs, await person('strict'), 'owner');
    await pg.query(`update memberships set role = 'viewer' where workspace_id = $1 and user_id = $2`, [theirs, a.ownerId]);
    await join(a.workspaceId, late, 'viewer');
    expect(await add(a.ownerId, late, 'owner')).toBe(true);
    expect([(await roles(a.workspaceId))[late], (await roles(theirs))[late]]).toEqual(['viewer', undefined]);
    expect(await remove(a.ownerId, late)).toBe(true);
  });

  it('takes someone out everywhere at once, but not where they are the only owner', async () => {
    const staff = await person('leaver');
    await join(a.workspaceId, staff, 'member');
    await add(a.ownerId, staff);
    const theirs = await open(staff);
    await pg.query(`delete from memberships where workspace_id = $1 and user_id = $2`, [theirs, a.ownerId]);
    expect(await remove(staff, a.ownerId)).toBe(false);
    expect(await remove(a.ownerId, a.ownerId)).toBe(false);
    // Lowered or put out there, the agency's owner does not become the owner by removing the only one.
    const low = await open(staff);
    await pg.query(`update memberships set role = 'viewer' where workspace_id = $1 and user_id = $2`, [low, a.ownerId]);
    const shared = await open(staff);
    expect(await one(a.workspaceId, a.ownerId, sql`select ok, kept from agency_remove_person(${staff}::uuid)`)).toEqual([{ ok: true, kept: ['Client', 'Client'] }]);
    // The client let them in, and nobody else is an owner: named too.
    await join(a.workspaceId, staff, 'member');
    const own = await open();
    await join(own, staff, 'owner');
    await pg.query(`update memberships set role = 'viewer' where workspace_id = $1 and user_id = $2`, [own, a.ownerId]);
    expect(await add(a.ownerId, staff)).toBe(true);
    expect((await one<{ kept: string[] }>(a.workspaceId, a.ownerId, sql`select kept from agency_remove_person(${staff}::uuid)`))[0]!.kept).toHaveLength(3);
    expect([(await roles(theirs))[staff], (await roles(theirs))[a.ownerId]]).toEqual(['owner', undefined]);
    expect([(await roles(low))[staff], (await roles(low))[a.ownerId]]).toEqual(['owner', 'viewer']);
    expect([(await roles(shared))[staff], (await roles(a.workspaceId))[staff]]).toEqual([undefined, undefined]);
    expect(await remove(a.ownerId, staff)).toBe(false);
  });

  it('cannot put a client out, or take their workspace, by making them one of its people', async () => {
    const client = await person('target');
    const theirs = await open();
    await join(theirs, client, 'owner');
    await pg.query(`update memberships set role = 'viewer' where workspace_id = $1 and user_id = $2`, [theirs, a.ownerId]);
    const before = await roles(theirs);
    const from = async (query: ReturnType<typeof sql>) => (await one<{ ok: boolean }>(theirs, a.ownerId, query))[0]!.ok;
    expect(await from(sql`select agency_add_person(${client}::uuid, 'admin') as ok`)).toBe(true);
    // Asked again with another role, nothing changes.
    expect(await from(sql`select agency_add_person(${client}::uuid, 'owner') as ok`)).toBe(false);
    expect(await from(sql`select agency_add_person(${client}::uuid, 'admin') as ok`)).toBe(true);
    expect(await from(sql`select ok from agency_remove_person(${client}::uuid)`)).toBe(true);
    expect(await roles(theirs)).toEqual(before);
    expect((await roles(a.workspaceId))[client]).toBeUndefined();
  });

  it('leaves nothing of its own with someone the client let in', async () => {
    const who = await person('both');
    const theirs = await open();
    await join(theirs, await person('boss'), 'owner');
    await join(theirs, who, 'viewer');
    await join(a.workspaceId, who, 'member');
    expect(await add(a.ownerId, who)).toBe(true);
    // The client gives the agency less, and then it takes them out: they have what the client gave, no more.
    await pg.query(`update memberships set role = 'admin' where workspace_id = $1 and user_id = $2`, [theirs, a.ownerId]);
    expect(await remove(a.ownerId, who)).toBe(true);
    expect((await roles(theirs))[who]).toBe('viewer');
  });

  it('leaves an owner the client made alone, but not a role the client lowered', async () => {
    const [raised, lowered, boss] = [await person('raised'), await person('lowered'), await person('chief')];
    for (const who of [raised, lowered]) {
      await join(a.workspaceId, who, 'member');
      expect(await add(a.ownerId, who)).toBe(true);
    }
    const theirs = await open();
    await join(theirs, boss, 'owner');
    const give = (who: string, role: 'owner' | 'admin' | 'member') => as(theirs, boss, (tx) => tx.update(memberships).set({ role }).where(eq(memberships.userId, who)));
    await give(raised, 'owner');
    await give(lowered, 'member');
    await give(a.ownerId, 'admin');
    expect(await release(a.ownerId, theirs, boss)).toBe('not_owner');
    // The agency's page lists its people whichever workspace is open.
    await pg.query(`delete from memberships where workspace_id = $1 and user_id = $2`, [theirs, lowered]);
    const listed = await one<{ user_id: string }>(theirs, a.ownerId, sql`select user_id from agency_people()`);
    expect(listed.map((p) => p.user_id)).toEqual(expect.arrayContaining([raised, lowered]));
    expect(await one(theirs, boss, sql`select user_id from agency_people()`)).toEqual([]);
    await pg.query(`insert into memberships (id, workspace_id, user_id, role, from_agency) values ($1, $2, $3, 'member', true)`, [newId(), theirs, lowered]);
    expect([await remove(a.ownerId, raised), await remove(a.ownerId, lowered)]).toEqual([true, true]);
    expect(await roles(theirs)).toMatchObject({ [boss]: 'owner', [raised]: 'owner', [a.ownerId]: 'admin' });
    expect((await roles(theirs))[lowered]).toBeUndefined();
  });

  it('says which calls of someone who is taken out are still on their way', async () => {
    const staff = await person('keys');
    const theirs = await open();
    await join(a.workspaceId, staff, 'member');
    expect(await add(a.ownerId, staff)).toBe(true);
    const [key, hook, call] = [newId(), newId(), newId()];
    await pg.query(`insert into api_keys (id, workspace_id, name, prefix, key_hash, scopes, created_by) values ($1, $2, 'K', 'c2ba_abcd', $4, array['webhooks:write'], $3)`, [key, theirs, staff, key.replaceAll('-', '').repeat(2)]);
    await pg.query(`insert into webhooks (id, workspace_id, url, events, api_key_id, create_hash) values ($1, $2, 'https://x.example.com/x', array['lead.created'], $3, sha256('x'))`, [hook, theirs, key]);
    await pg.query(`insert into webhook_deliveries (id, workspace_id, webhook_id, event_id, event, data, claim, next_at) values ($1, $2, $3, $1, 'ping', '{}', $1, now() + interval '1 minute')`, [call, theirs, hook]);
    // One the client turned off is none of theirs, and not waited for.
    const [other, late] = [newId(), newId()];
    await pg.query(`insert into webhooks (id, workspace_id, url, events, active, created_by, create_hash, updated_at) values ($1, $2, 'https://y.example.com/y', array['lead.created'], false, $3, sha256('y'), now() - interval '1 hour')`, [other, theirs, a.ownerId]);
    await pg.query(`insert into webhook_deliveries (id, workspace_id, webhook_id, event_id, event, data, claim, next_at) values ($1, $2, $3, $1, 'ping', '{}', $1, now() + interval '1 minute')`, [late, theirs, other]);
    expect(await one(a.workspaceId, a.ownerId, sql`select ok, calls from agency_remove_person(${staff}::uuid)`)).toEqual([{ ok: true, calls: { [theirs]: [call] } }]);
  });

  it('stops the webhooks someone made by hand when they go, and only where they go', async () => {
    const staff = await person('byhand');
    const [theirs, kept] = [await open(), await open()];
    await join(a.workspaceId, staff, 'member');
    expect(await add(a.ownerId, staff)).toBe(true);
    await pg.query(`update memberships set role = 'owner', from_agency = true where workspace_id = $1 and user_id = $2`, [kept, staff]);
    await pg.query(`delete from memberships where workspace_id = $1 and user_id = $2`, [kept, a.ownerId]);
    const hook = async (workspace: string, by: string) => {
      const [id, call] = [newId(), newId()];
      await pg.query(`insert into webhooks (id, workspace_id, url, events, created_by, create_hash) values ($1, $2, 'https://x.example.com/x', array['lead.created'], $3, sha256('x'))`, [id, workspace, by]);
      await pg.query(`insert into webhook_deliveries (id, workspace_id, webhook_id, event_id, event, data, claim, next_at) values ($1, $2, $3, $1, 'ping', '{}', $1, now() + interval '1 minute')`, [call, workspace, id]);
      return { id, call };
    };
    const [gone, stays, ours] = [await hook(theirs, staff), await hook(kept, staff), await hook(theirs, a.ownerId)];
    expect(await one(a.workspaceId, a.ownerId, sql`select calls, kept from agency_remove_person(${staff}::uuid)`)).toEqual([{ calls: { [theirs]: [gone.call] }, kept: ['Client'] }]);
    const on = Object.fromEntries((await pg.query<{ id: string; active: boolean }>(`select id, active from webhooks where id = any ($1)`, [[gone.id, stays.id, ours.id]])).rows.map((r) => [r.id, r.active]));
    expect(on).toEqual({ [gone.id]: false, [stays.id]: true, [ours.id]: true });
  });

  it('clears only the pipelines of a workspace that is being made', async () => {
    const names = (id: string) => pg.query(`select name from pipelines where workspace_id = $1`, [id]).then((r) => r.rows.length);
    const id = await open();
    await one(id, a.ownerId, sql`select agency_clear_pipelines()`);
    expect(await names(id)).toBe(1);
  });

  it('does not let an invitation of the agency take the place of one the client has open, not even in an older version of the app', async () => {
    const theirs = await open();
    const client = await person('asker');
    await join(theirs, client, 'owner');
    // Delete and insert in one go, as every version does it.
    const invite = (by: string, email = 'Wanted@x.test') => as(theirs, by, async (tx) => {
      await tx.execute(sql`delete from invitations where email = ${email} and accepted_at is null`);
      await tx.execute(sql`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values (${newId()}, ${theirs}, ${email}, 'admin', ${newId()}, ${by}, now() + interval '1 day')`);
    });
    const left = async () => (await pg.query<{ invited_by: string }>(`select invited_by from invitations where workspace_id = $1`, [theirs])).rows.map((r) => r.invited_by);
    await invite(client);
    await expect(invite(a.ownerId, 'wanted@x.test')).rejects.toMatchObject({ cause: { code: 'C2B07' } });
    expect(await left()).toEqual([client]);
    await invite(client);
    await as(theirs, a.ownerId, (tx) => tx.execute(sql`delete from invitations`)); // cancelled first, on purpose
    await invite(a.ownerId);
    await invite(a.ownerId);
    expect(await left()).toEqual([a.ownerId]);
    await invite(client);
    await pg.query(`update invitations set expires_at = now() - interval '1 minute' where workspace_id = $1`, [theirs]);
    await invite(a.ownerId);
    expect(await left()).toEqual([a.ownerId]);
  });

  it('gives an owner the agency brought in no say over whom the client invited', async () => {
    const theirs = await open();
    const client = await person('says');
    await join(theirs, client, 'owner');
    const stay: Record<string, boolean> = {};
    for (const [name, by] of [['c-asked', client], ['a-asked', a.ownerId]] as const) {
      const who = await person(name);
      await pg.query(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, $3, 'admin', $4, $5, now() + interval '1 day')`, [newId(), theirs, `${name}@agency.test`, name, by]);
      await withoutTenant(db, (tx) => tx.execute(sql`select status from auth_accept_invitation(${name}, ${newId()})`), { actorId: who });
      await join(a.workspaceId, who, 'member');
      expect(await add(a.ownerId, who)).toBe(true);
      expect(await remove(a.ownerId, who)).toBe(true);
      stay[name] = who in (await roles(theirs));
      expect((await roles(a.workspaceId))[who]).toBeUndefined();
    }
    expect(stay).toEqual({ 'c-asked': true, 'a-asked': false });
  });

  it('closes the invitations of whoever is put out or may no longer invite', async () => {
    const [gone, lower, stays] = [await person('gone'), await person('lower'), await person('stays')];
    for (const who of [gone, lower, stays]) {
      await join(b.workspaceId, who, 'admin');
      await pg.query(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, $3, 'admin', $5, $4, now() + interval '1 day')`, [newId(), b.workspaceId, `by-${who}@x.test`, who, newId()]);
    }
    await pg.query(`update memberships set role = 'member' where user_id = $1`, [lower]);
    await pg.query(`update memberships set role = 'owner' where user_id = $1`, [stays]);
    await pg.query(`delete from memberships where user_id = $1`, [gone]);
    expect((await pg.query(`select invited_by from invitations where workspace_id = $1`, [b.workspaceId])).rows).toEqual([{ invited_by: stays }]);
    // Nor one that an older version of the app was still saving.
    await expect(pg.query(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, 'late@x.test', 'admin', 'late', $3, now() + interval '1 day')`, [newId(), b.workspaceId, lower])).rejects.toThrow('may no longer invite');
  });

  it('hands a workspace over to its client, data and all', async () => {
    const client = await person('newowner');
    const call = newId();
    const id = await open();
    await pg.query(`insert into leads (id, workspace_id, name) values ($1, $2, 'Kept')`, [newId(), id]);
    for (const to of [client, a.ownerId]) expect(await release(a.ownerId, id, to)).toBe('no_owner');
    await join(id, client, 'owner');
    for (const by of [a.ownerId, client]) {
      await pg.query(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, $3, 'admin', $5, $4, now() + interval '1 day')`, [newId(), id, `${by}@x.test`, by, newId()]);
      await pg.query(`insert into webhooks (id, workspace_id, url, events, created_by, create_hash) values ($1, $2, 'https://x.test/h', '{lead.created}', $3, sha256('x'))`, [newId(), id, by]);
    }
    // One was in the agency when they made theirs and works for the client now; one worked for the client and has left.
    // The last worked for the client, left, and joined the agency only then.
    const [turned, gone, later] = [await person('turned'), await person('clientleaver'), await person('joinedlater')];
    for (const p of [turned, gone, later]) await join(id, p, 'admin');
    await pg.query(`insert into agency_members (id, agency_id, user_id, role) values ($1, $2, $3, 'admin')`, [newId(), agency, turned]);
    for (const by of [a.ownerId, client, turned, gone, later]) {
      await pg.query(`insert into intake_keys (id, workspace_id, name, prefix, key_hash, created_by) values ($1, $2, $3, 'c2bk_abcd', sha256($3::text::bytea), $4)`, [newId(), id, by, by]);
    }
    await pg.query(`delete from agency_members where user_id = $1`, [turned]);
    await pg.query(`delete from memberships where workspace_id = $1 and user_id = any ($2)`, [id, [gone, later]]);
    await pg.query(`insert into agency_members (id, agency_id, user_id, role) values ($1, $2, $3, 'admin')`, [newId(), agency, later]);
    // One nobody noted the maker of.
    await pg.query(`insert into intake_keys (id, workspace_id, name, prefix, key_hash) values ($1, $2, 'unknown', 'c2bk_abcd', sha256('unknown'))`, [newId(), id]);
    // The agency connected the Google Sheet: it is gone with them.
    await pg.query(`insert into sheet_connections (workspace_id, url, secret_sealed, connected_by) values ($1, 'https://script.google.com/macros/s/abcdefghijkl/exec', $2, $3)`, [id, Buffer.alloc(40), a.ownerId]);
    // Someone booked a time with the agency's owner: the meeting is the client's now.
    const [page, meeting] = [newId(), newId()];
    await pg.query(`insert into booking_pages (id, workspace_id, name, owner_id, time_zone, hours) values ($1, $2, 'Call', $3, 'UTC', '[[],[],[],[],[],[],[]]')`, [page, id, a.ownerId]);
    await pg.query(`insert into bookings (id, workspace_id, page_id, owner_id, lead_id, starts_at, ends_at, name, email, time_zone, create_hash)
      select $1, $2, $3, $4, l.id, now() + interval '2 days', now() + interval '49 hours', 'Vera', 'v@x.test', 'UTC', sha256('x') from leads l where l.workspace_id = $2`, [meeting, id, page, a.ownerId]);
    expect(await release(b.ownerId, id, client, b.workspaceId)).toBe('not_found');
    expect(await release(client, id, client, id)).toBe('forbidden');
    expect(await release(a.ownerId, id, client, id)).toBe('open_now');
    await pg.query(`insert into webhook_deliveries (id, workspace_id, webhook_id, event_id, event, data, claim, next_at) select $1, workspace_id, id, $1, 'ping', '{}', $1, now() + interval '1 minute' from webhooks where workspace_id = $2 limit 1`, [call, id]);
    expect(await one(a.workspaceId, a.ownerId, sql`select said, calls from agency_release(${id}::uuid, ${client}::uuid)`)).toEqual([{ said: 'done', calls: [call] }]);
    expect(await roles(id)).toEqual({ [client]: 'owner', [turned]: 'admin' });
    expect((await pg.query(`select owner_id from bookings where id = $1`, [meeting])).rows).toEqual([{ owner_id: client }]);
    // What the agency's people left open is closed. Webhooks stay off until someone looks: the agency knows their secrets.
    expect((await pg.query(`select invited_by from invitations where workspace_id = $1`, [id])).rows).toEqual([{ invited_by: client }]);
    expect((await pg.query(`select active, handed_over, deleted_at from webhooks where workspace_id = $1`, [id])).rows).toEqual([1, 2].map(() => ({ active: false, handed_over: true, deleted_at: null })));
    await expect(as(id, client, (tx) => tx.execute(sql`update webhooks set active = true`))).rejects.toMatchObject({ cause: { code: '23514' } });
    // The client's intake keys go on, also one whose maker left; what the agency made does not.
    expect((await pg.query(`select name from intake_keys where workspace_id = $1 and revoked_at is null order by id`, [id])).rows).toEqual([{ name: client }, { name: gone }]);
    expect((await pg.query(`select 1 from sheet_connections where workspace_id = $1`, [id])).rows).toEqual([]);
    expect(await one(id, client, sql`select name from leads`)).toEqual([{ name: 'Kept' }]);
    expect(await one(id, client, sql`select id from agency_accounts()`)).toEqual([{ id }]);
    expect(await release(a.ownerId, id, client)).toBe('not_found');
  });

  it('never hands a workspace to someone it has let go, and puts them out then', async () => {
    const [former, client, second, colleague] = [await person('former'), await person('heir'), await person('second'), await person('colleague')];
    for (const [who, role] of [[former, 'owner'], [colleague, 'admin']] as const) {
      await join(a.workspaceId, who, 'member');
      expect(await add(a.ownerId, who, role)).toBe(true);
    }
    const id = await open(former);
    const give = (who: string, role: 'owner' | 'admin') => as(id, former, (tx) => tx.update(memberships).set({ role }).where(eq(memberships.userId, who)));
    await give(a.ownerId, 'admin');
    expect(await one(a.workspaceId, a.ownerId, sql`select ok, kept from agency_remove_person(${former}::uuid)`)).toEqual([{ ok: true, kept: ['Client'] }]);
    // What they give someone of the agency now is not from the client.
    await give(a.ownerId, 'owner');
    await give(colleague, 'owner');
    const owners = async () => (await one<{ id: string; owners: { userId: string }[] }>(a.workspaceId, a.ownerId, sql`select id, owners from agency_accounts()`)).find((w) => w.id === id)!.owners.map((o) => o.userId);
    expect(await owners()).toEqual([]);
    expect(await release(a.ownerId, id, former)).toBe('no_owner');
    await join(id, client, 'owner');
    await join(id, second, 'owner');
    // Keys of someone the agency has let go end too, the client's go on.
    const intake = async (by: string) => {
      const key = newId();
      await pg.query(`insert into intake_keys (id, workspace_id, name, prefix, key_hash, created_by) values ($1, $2, 'K', 'c2bl_abcd', $4, $3)`, [key, id, by, Buffer.from(key.replaceAll('-', '').repeat(2), 'hex')]);
      return key;
    };
    const [old, own] = [await intake(former), await intake(client)];
    expect(await owners()).toEqual([client, second]);
    expect((await one<{ id: string; owners: unknown[] }>(a.workspaceId, colleague, sql`select id, owners from agency_accounts()`)).find((w) => w.id === id)!.owners).toEqual([]);
    expect(await release(a.ownerId, id, former)).toBe('no_owner');
    expect(await remove(a.ownerId, colleague)).toBe(true);
    expect(await release(a.ownerId, id, second)).toBe('done');
    expect(await roles(id)).toEqual({ [client]: 'owner', [second]: 'owner' });
    expect((await pg.query(`select id from intake_keys where id = any ($1) and revoked_at is null`, [[old, own]])).rows).toEqual([{ id: own }]);
    expect((await pg.query(`select m.user_id from agency_members m join workspaces w on w.agency_id = m.agency_id where w.id = $1`, [id])).rows).toEqual([{ user_id: second }]);
  });
});

it('finds out who invited whom and who answers for the webhooks there were before', async () => {
  const { pg: old, up } = await ownedDb('0047_');
  try {
    const [agencyId, ws, owner, client] = [newId(), newId(), newId(), newId()];
    await old.query(`insert into agencies (id, name) values ($1, 'A')`, [agencyId]);
    await old.query(`insert into workspaces (id, agency_id, name, slug) values ($1, $2, 'W', 'w')`, [ws, agencyId]);
    for (const p of [owner, client]) await old.query(`insert into users (id, email, name) values ($1, $2, 'P')`, [p, `${p}@old.test`]);
    await old.query(`insert into agency_members (id, agency_id, user_id, role) values ($1, $2, $3, 'owner')`, [newId(), agencyId, owner]);
    // Two people are in: one who may manage webhooks, one who no longer may.
    const [admin, lower] = [newId(), newId()];
    for (const [p, role] of [[admin, 'admin'], [lower, 'viewer']] as const) {
      await old.query(`insert into users (id, email, name) values ($1, $2, 'P')`, [p, `${p}@old.test`]);
      await old.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, $4)`, [newId(), ws, p, role]);
    }
    for (const [name, by, savedBy] of [['made', admin, null], ['saved', null, admin], ['lower', lower, null], ['left', admin, owner], ['bykey', null, null]] as const) {
      const id = newId();
      await old.query(`insert into webhooks (id, workspace_id, url, events, created_by, create_hash) values ($1, $2, $3, '{lead.created}', $4, sha256('x'))`, [id, ws, `https://x.test/${name}`, by]);
      if (savedBy) await old.query(`insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id) values ($1, $2, 'user', $3, 'webhook.updated', 'webhook', $4)`, [newId(), ws, savedBy, id]);
    }
    const key = newId();
    await old.query(`insert into api_keys (id, workspace_id, name, prefix, key_hash, created_by, scopes) values ($1, $2, 'K', 'c2b_abcd', repeat('a', 64), $3, '{webhooks:write}')`, [key, ws, admin]);
    await old.query(`insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id) select $1, $2, 'api_key', $3, 'webhook.updated', 'webhook', id from webhooks where url like '%/bykey'`, [newId(), ws, key]);
    await old.query(`insert into agency_members (id, agency_id, user_id, role) values ($1, $2, $3, 'admin')`, [newId(), agencyId, lower]);
    for (const by of [admin, lower]) await old.query(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, $3, 'viewer', gen_random_uuid()::text, $4, now() + interval '1 day')`, [newId(), ws, `${by}@to.test`, by]);
    const chosen = newId();
    await old.query(`insert into users (id, email, name) values ($1, 'chosen@old.test', 'P')`, [chosen]);
    await old.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), ws, chosen]);
    await old.query(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at, accepted_at) values ($1, $2, 'chosen@old.test', 'member', 'chosen', $3, now(), now())`, [newId(), ws, admin]);
    // Came by the client's invitation once, left, and is in again since: that one says nothing about now.
    const back = newId();
    await old.query(`insert into users (id, email, name) values ($1, 'back@old.test', 'P')`, [back]);
    await old.query(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at, accepted_at) values ($1, $2, 'back@old.test', 'member', 'back', $3, now(), now() - interval '1 day')`, [newId(), ws, admin]);
    await old.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), ws, back]);
    // Open ones of someone who has left, who could walk back in with it, and of nobody known.
    for (const by of [client, null]) await old.query(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at) values ($1, $2, $3, 'admin', gen_random_uuid()::text, $4, now() + interval '1 day')`, [newId(), ws, `${by}@to.test`, by]);
    await up();
    // Known to be invited by the client, in the agency, and not known.
    expect(Object.fromEntries((await old.query<{ user_id: string; invited_by_agency: boolean }>(`select user_id, invited_by_agency from memberships`)).rows.map((r) => [r.user_id, r.invited_by_agency]))).toEqual({ [chosen]: false, [lower]: false, [admin]: true, [back]: true });
    expect(Object.fromEntries((await old.query<{ invited_by: string; by_agency: boolean }>(`select invited_by, by_agency from invitations where accepted_at is null`)).rows.map((r) => [r.invited_by, r.by_agency]))).toEqual({ [admin]: false });
    expect((await old.query(`select substring(url from '[a-z]+$') as name, active, created_by from webhooks order by 1`)).rows).toEqual(
      [['bykey', admin], ['left', null], ['lower', null], ['made', admin], ['saved', admin]].map(([name, by]) => ({ name, active: true, created_by: by })));
  } finally {
    await old.close();
  }
});

it('finds out who made the intake keys there were before', async () => {
  const { pg: old, up } = await ownedDb('0072_');
  try {
    const [agencyId, ws, owner, client] = [newId(), newId(), newId(), newId()];
    await old.query(`insert into agencies (id, name) values ($1, 'A')`, [agencyId]);
    await old.query(`insert into workspaces (id, agency_id, name, slug) values ($1, $2, 'W', 'w')`, [ws, agencyId]);
    for (const p of [owner, client]) await old.query(`insert into users (id, email, name) values ($1, $2, 'P')`, [p, `${p}@old.test`]);
    await old.query(`insert into agency_members (id, agency_id, user_id, role) values ($1, $2, $3, 'owner')`, [newId(), agencyId, owner]);
    // Both have left the workspace, so the keys no longer say whose they were; the log does.
    for (const [name, by] of [['agency', owner], ['client', client]] as const) {
      const id = newId();
      await old.query(`insert into intake_keys (id, workspace_id, name, prefix, key_hash) values ($1, $2, $3, 'c2bi_abcd', sha256($3::text::bytea))`, [id, ws, name]);
      await old.query(`insert into audit_logs (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id) values ($1, $2, 'user', $3, 'intake_key.created', 'intake_key', $4)`, [newId(), ws, by, id]);
    }
    await up();
    expect((await old.query(`select name, by_agency from intake_keys order by name`)).rows).toEqual([{ name: 'agency', by_agency: true }, { name: 'client', by_agency: false }]);
  } finally {
    await old.close();
  }
});

it('keeps snapshots to the people of the agency', async () => {
  const client = await person('peek');
  const id = await open();
  await join(id, client, 'owner');
  const row = { id: newId(), agencyId: agency, name: 'Clinics', content: {} };
  await as(a.workspaceId, a.ownerId, (tx) => tx.insert(snapshots).values(row));
  const seen = async (w: string, who: string) => (await as(w, who, (tx) => tx.select().from(snapshots))).length;
  expect([await seen(a.workspaceId, a.ownerId), await seen(id, a.ownerId), await seen(id, client), await seen(b.workspaceId, b.ownerId)]).toEqual([1, 1, 0, 0]);
  await expect(as(b.workspaceId, b.ownerId, (tx) => tx.insert(snapshots).values({ ...row, id: newId(), name: 'Other' }))).rejects.toThrow();
  await expect(as(a.workspaceId, a.ownerId, (tx) => tx.insert(snapshots).values({ ...row, id: newId() }))).rejects.toThrow();
  await expect(as(a.workspaceId, a.ownerId, (tx) => tx.insert(snapshots).values({ ...row, id: newId(), name: ' ' }))).rejects.toThrow();
  for (const bad of [{ name: ' x' }, { name: 'x'.repeat(101) }, { name: 'List', content: [] }, { name: 'Large', content: { x: 'x'.repeat(1_000_000) } }]) {
    await expect(as(a.workspaceId, a.ownerId, (tx) => tx.insert(snapshots).values({ ...row, id: newId(), ...bad }))).rejects.toMatchObject({ cause: { code: '23514' } });
  }
  await as(id, client, (tx) => tx.delete(snapshots).where(eq(snapshots.id, row.id)));
  expect(await seen(a.workspaceId, a.ownerId)).toBe(1);
});
