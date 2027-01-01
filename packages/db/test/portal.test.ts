import { beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';
import { sql } from 'drizzle-orm';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
const made: Record<string, { contact: string; user: string }> = {};
/** Everyone's session: its token hash is their id, twice. */
const session = (user: string) => user.replaceAll('-', '').repeat(2);

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  for (const [name, w] of [['mine', a], ['theirs', a], ['far', b]] as const) {
    const [contact, user, project] = [newId(), newId(), newId()];
    await pg.query(`insert into contacts (id, workspace_id, name) values ($1, $2, $3)`, [contact, w.workspaceId, name]);
    await pg.query(`insert into portal_users (id, workspace_id, contact_id, email) values ($1, $2, $3, $4)`, [user, w.workspaceId, contact, `${name}@x.test`]);
    await pg.query(`insert into portal_sessions (token_hash, workspace_id, portal_user_id, expires_at) values (decode($1, 'hex'), $2, $3, now() + interval '1 day')`, [session(user), w.workspaceId, user]);
    await pg.query(`insert into projects (id, workspace_id, name, contact_id, notes) values ($1, $2, $3, $4, 'secret')`, [project, w.workspaceId, name, contact]);
    for (const seen of [true, false]) await pg.query(`insert into milestones (id, workspace_id, project_id, name, position, client_visible) values ($1, $2, $3, $4, 0, $5)`, [newId(), w.workspaceId, project, `${name} ${seen}`, seen]);
    made[name] = { contact, user };
  }
});
const portal = (query: string, user = made.mine!.user, workspaceId = a.workspaceId, portalSession: string | undefined = session(user)) =>
  withTenant(db, { workspaceId, actorId: user, role: 'portal', portalSession }, async (tx) => ((await tx.execute(sql.raw(query))) as unknown as { rows: Record<string, unknown>[] }).rows);

describe('the portal role', () => {
  it('reads one client, in one workspace', async () => {
    expect(await portal('select name from projects')).toEqual([{ name: 'mine' }]);
    expect(await portal('select name from milestones')).toEqual([{ name: 'mine true' }]);
    expect(await portal('select name from projects', made.far!.user)).toEqual([]);      // another workspace's client
    expect(await portal('select name from projects', a.ownerId)).toEqual([]);           // staff are not clients
    expect(await portal('select name from projects', made.mine!.user, b.workspaceId)).toEqual([]);
  });

  it('reads no team columns or tables, and writes nothing itself', async () => {
    for (const q of [
      'select notes from projects', 'select weight from milestones', 'select notes from quotes', 'select * from contacts', 'select * from users', 'select * from leads', 'select * from tasks',
      'select * from portal_users', 'select * from portal_sessions', 'select * from audit_logs', 'select ip from client_answers',
      `update projects set name = 'x'`, `update quotes set status = 'accepted'`, 'delete from projects', `insert into client_answers (id) values (gen_random_uuid())`,
    ]) await expect(portal(q), q).rejects.toThrow();
  });

  it('shows nothing to a session that ended, or is another login\'s', async () => {
    for (const s of ['', session(newId()), session(made.theirs!.user)]) {
      expect(await portal('select name from projects', made.mine!.user, a.workspaceId, s)).toEqual([]);
      expect(await portal('select * from portal_me()', made.mine!.user, a.workspaceId, s)).toEqual([]);
    }
  });

  it('holds an address for one live login only', async () => {
    const contact = newId();
    await pg.query(`insert into contacts (id, workspace_id, name) values ($1, $2, 'Next')`, [contact, a.workspaceId]);
    const add = () => pg.query(`insert into portal_users (id, workspace_id, contact_id, email) values ($1, $2, $3, 'theirs@x.test')`, [newId(), a.workspaceId, contact]);
    await expect(add()).rejects.toThrow(/uq_portal_users_email/);
    await pg.query(`update portal_users set disabled_at = now() where id = $1`, [made.theirs!.user]);
    await add();
    await expect(pg.query(`update portal_users set disabled_at = null where id = $1`, [made.theirs!.user])).rejects.toThrow(/uq_portal_users_email/);
  });

  it('stops when access is taken away', async () => {
    await pg.query(`update portal_users set disabled_at = now() where id = $1`, [made.theirs!.user]);
    expect(await portal('select name from projects', made.theirs!.user)).toEqual([]);
  });

  it('hides what the last person said, even an answer timed after their access ended', async () => {
    const { user } = made.mine!;
    const [project] = (await pg.query<{ id: string }>(`select id from projects where name = 'mine'`)).rows;
    const say = (at: string) => pg.query(`insert into client_answers (id, workspace_id, portal_user_id, holder, signed_as, project_id, subject, version, answer, created_at)
      select $1, workspace_id, id, holder, 'Mine', $2, 'Design', 'v', 'approved', now() + $3::interval from portal_users where id = $4`, [newId(), project!.id, at, user]);
    await say('1 minute');
    expect(await portal('select answer from client_answers')).toHaveLength(1);
    await pg.query(`update portal_users set disabled_at = now() where id = $1`, [user]);
    await pg.query(`update portal_users set disabled_at = null where id = $1`, [user]);
    await pg.query(`insert into portal_sessions (token_hash, workspace_id, portal_user_id, expires_at) values (decode($1, 'hex'), $2, $3, now() + interval '1 day')`, [session(user), a.workspaceId, user]);
    expect(await portal('select answer from client_answers')).toEqual([]);
    await say('0');
    expect(await portal('select answer from client_answers')).toHaveLength(1);
    await expect(pg.query('update portal_users set holder = 0 where id = $1', [user])).rejects.toThrow(/portal_users_holder_check/);
    await expect(pg.query('update client_answers set holder = 0')).rejects.toThrow(/client_answers_holder_check/);
  });

  it('counts every change of a proposal, whatever the writer says', async () => {
    const id = newId();
    await pg.query(`insert into quotes (id, workspace_id, number, title) values ($1, $2, 900, 'Q')`, [id, a.workspaceId]);
    await pg.query(`update quotes set notes = 'x', revision = 1 where id = $1`, [id]);
    expect((await pg.query('select revision from quotes where id = $1', [id])).rows).toEqual([{ revision: 2 }]);
  });

  it('keeps what a client decided from a writer that does not know of it, such as an older version of the app', async () => {
    const id = newId();
    const app = (q: string) => withTenant(db, { workspaceId: a.workspaceId, actorId: a.ownerId }, (tx) => tx.execute(sql.raw(q)));
    await pg.query(`insert into quotes (id, workspace_id, number, title, status, sent_at) values ($1, $2, 901, 'Q', 'sent', now())`, [id, a.workspaceId]);
    await app(`update quotes set status = 'accepted', accepted_at = now() where id = '${id}'`); // nobody answered yet
    await pg.query(`insert into client_answers (id, workspace_id, portal_user_id, holder, signed_as, quote_id, subject, version, answer)
      select $1, workspace_id, id, holder, 'Mine', $2, 'Q', 'v', 'accepted' from portal_users where id = $3`, [newId(), id, made.mine!.user]);
    const refused = (q: string) => app(q).then(() => null, (e: { cause?: { code?: string }; code?: string }) => e.cause?.code ?? e.code);
    expect(await refused(`update quotes set status = 'declined', accepted_at = null, declined_at = now() where id = '${id}'`)).toBe('C2B06');
    expect(await refused(`update quotes set deleted_at = now() where id = '${id}'`)).toBe('C2B06');
    await app(`update quotes set notes = 'still fine' where id = '${id}'`);
    await withTenant(db, { workspaceId: a.workspaceId, actorId: a.ownerId }, async (tx) => {
      await tx.execute(sql`select set_config('app.seen_quote', ${id}, true)`);
      await tx.execute(sql`update quotes set deleted_at = now() where id = ${id}`);
    });
  });

  it('keeps password and link hashes, and sessions, from the app', async () => {
    const app = (q: string) => withTenant(db, { workspaceId: a.workspaceId, actorId: a.ownerId }, (tx) => tx.execute(sql.raw(q)));
    for (const q of ['select password_hash from portal_users', 'select link_hash from portal_users', 'select * from portal_sessions', `update portal_users set password_hash = 'x'`, 'select mfa_secret from portal_users', `update portal_users set mfa_secret = decode(repeat('00', 40), 'hex')`, 'delete from client_answers']) {
      await expect(app(q), q).rejects.toThrow();
    }
  });

  it('opens no session without a fresh code once two-factor sign-in is on', async () => {
    const user = made.mine!.user;
    const sealed = `decode(repeat('01', 40), 'hex')`;
    const app = async (q: string) => ((await withTenant(db, { workspaceId: a.workspaceId, actorId: a.ownerId }, (tx) => tx.execute(sql.raw(q)))) as unknown as { rows: Record<string, unknown>[] }).rows;
    let n = 0;
    const start = async (secret: string, step: number | null) => (await app(`select portal_start_session('${user}', 'h', decode(lpad('${++n}', 64, '0'), 'hex'), ${secret}, ${step}) as ok`))[0]!.ok;
    const signedIn = () => pg.query(`insert into portal_sessions (token_hash, workspace_id, portal_user_id, expires_at) values (decode($1, 'hex'), $2, $3, now() + interval '1 day')`, [session(user), a.workspaceId, user]);
    await pg.query(`update portal_users set password_hash = 'h', password_set_at = now() where id = $1`, [user]);
    await signedIn(); // a new password ended the one before
    expect(await start('null', null)).toBe(true);
    expect(await portal(`select portal_mfa_turn(true, ${sealed}, 5) as ok`)).toEqual([{ ok: false }]);
    expect(await portal(`select portal_mfa_start(${sealed}) as ok`)).toEqual([{ ok: true }]);
    expect(await start('null', null)).toBe(true); // started is not on
    expect(await app(`select portal_start_session('${user}', 'h', decode(repeat('0c', 32), 'hex')) as ok`)).toEqual([{ ok: true }]);
    expect(await portal(`select portal_mfa_turn(true, ${sealed}, 5) as ok`)).toEqual([{ ok: true }]);
    expect(await portal(`select portal_mfa_start(${sealed}) as ok`)).toEqual([{ ok: false }]);
    expect((await pg.query(`select action from audit_logs where actor_id = $1 and action like 'contact.portal_mfa%'`, [user])).rows).toEqual([{ action: 'contact.portal_mfa_on' }]);
    // As the API from before asks it: the same rule.
    const asBefore = () => app(`select portal_start_session('${user}', 'h', decode(lpad('${++n}', 64, '0'), 'hex')) as ok`);
    expect(await asBefore()).toEqual([{ ok: false }]);
    expect([await start('null', null), await start(sealed, 5), await start(`decode(repeat('02', 40), 'hex')`, 6), await start(sealed, 6), await start(sealed, 6)]).toEqual([false, false, false, true, false]);
    await pg.query(`update portal_users set link_hash = decode(repeat('0a', 32), 'hex'), link_expires_at = now() + interval '1 hour' where id = $1`, [user]);
    expect(await app(`select signed_in from portal_spend_link(decode(repeat('0a', 32), 'hex'), 'h2', decode(repeat('0b', 32), 'hex'))`)).toEqual([{ signed_in: false }]);
    expect((await pg.query('select 1 from portal_sessions where portal_user_id = $1', [user])).rows).toEqual([]);
    const left = async () => (await pg.query('select password_hash, mfa_on_at is not null as code from portal_users where id = $1', [user])).rows;
    expect(await left()).toEqual([{ password_hash: 'h2', code: true }]);
    await app(`update portal_users set disabled_at = now() where id = '${user}'`);
    await app(`update portal_users set disabled_at = null where id = '${user}'`);
    expect(await left()).toEqual([{ password_hash: null, code: true }]); // the same person, so the code app stays
    await app(`update portal_users set email = 'someone-else@client.test' where id = '${user}'`);
    expect(await left()).toEqual([{ password_hash: null, code: false }]);
    expect((await pg.query('select mfa_secret, mfa_on_at, mfa_last_step from portal_users where id = $1', [user])).rows).toEqual([{ mfa_secret: null, mfa_on_at: null, mfa_last_step: null }]);
    await app(`update portal_users set mfa_secret = null, mfa_on_at = null, mfa_last_step = null where id = '${user}'`);
    await signedIn();
    expect(await portal('select on_at from portal_mfa()')).toEqual([{ on_at: null }]);
  });
});
