import { beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { newId } from '../src/ids.js';
import { contracts } from '../src/schema.js';
import { withTenant, type Db, type Tx } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let viewer: string;
let mine: string;
let theirs: string;
let far: string;
const clients: Record<string, string> = {};
let n = 0;

const as = <T,>(actorId: string, fn: (tx: Tx) => Promise<T>, workspaceId = a.workspaceId) => withTenant(db, { workspaceId, actorId }, fn);
const asClient = async (contact: string, query: ReturnType<typeof sql>, workspaceId = a.workspaceId) =>
  withTenant(db, { workspaceId, actorId: clients[contact]!, role: 'portal', portalSession: session(clients[contact]!) }, async (tx) => ((await tx.execute(query)) as unknown as { rows: Record<string, unknown>[] }).rows);
const draft = async (contact: string | null = mine, body = 'We do the work.') => {
  const id = newId();
  await as(a.ownerId, (tx) => tx.execute(sql`insert into contracts (id, workspace_id, number, title, contact_id, body, create_hash) values (${id}, ${a.workspaceId}, ${++n}, 'Site', ${contact}, ${body}, sha256('x'))`));
  return id;
};
const send = (id: string) => as(a.ownerId, (tx) => tx.update(contracts).set({ status: 'sent', senderName: 'Kiran' }).where(eq(contracts.id, id)));
const version = async (id: string, contact = mine) => (await asClient(contact, sql`select contract_version(contract_digest(number, title, body, parties, sender_name, sent_at), app_portal_who()) as v from contracts where id = ${id}`))[0]?.v as string;
const sign = async (id: string, v: string, contact = mine, name = 'Asha Rao') =>
  (await asClient(contact, sql`select portal_sign(${id}::uuid, ${v}, true, ${name}, null, '10.0.0.1'::inet, 'Browser') as said`))[0]!.said;
const row = async (id: string) => (await pg.query<Record<string, unknown>>('select * from contracts where id = $1', [id])).rows[0]!;
/** Everyone's session: its token hash is their id, twice. */
const session = (user: string) => user.replaceAll('-', '').repeat(2);
const join = async (contact: string, workspaceId: string) => {
  const user = clients[contact] = newId();
  await pg.query(`insert into portal_users (id, workspace_id, contact_id, email) values ($1, $2, $3, $4)`, [user, workspaceId, contact, `${contact}@x.test`]);
  await pg.query(`insert into portal_sessions (token_hash, workspace_id, portal_user_id, expires_at) values (decode($1, 'hex'), $2, $3, now() + interval '1 day')`, [session(user), workspaceId, user]);
};
/** The database's own words for a refusal. */
const refused = async (work: Promise<unknown>) => { try { await work; } catch (e) { const err = (e as { cause?: Error }).cause ?? (e as Error); return err.message; } return 'allowed'; };

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  viewer = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'v@x.test', 'V')`, [viewer]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')`, [newId(), a.workspaceId, viewer]);
  [mine, theirs, far] = [newId(), newId(), newId()];
  for (const [contact, w] of [[mine, a], [theirs, a], [far, b]] as const) {
    await pg.query(`insert into contacts (id, workspace_id, name, email) values ($1, $2, 'Asha', $3)`, [contact, w.workspaceId, `${contact}@x.test`]);
    await join(contact, w.workspaceId);
  }
});

describe('the team', () => {
  it('keeps contracts in their workspace, and from viewers\' hands', async () => {
    const id = await draft();
    expect((await as(viewer, (tx) => tx.select().from(contracts).where(eq(contracts.id, id)))).length).toBe(1);
    expect((await as(b.ownerId, (tx) => tx.select().from(contracts), b.workspaceId)).length).toBe(0);
    expect((await as(viewer, (tx) => tx.update(contracts).set({ title: 'X' }).where(eq(contracts.id, id)).returning({ id: contracts.id }))).length).toBe(0);
    expect(await refused(as(viewer, (tx) => tx.execute(sql`insert into contracts (id, workspace_id, number, title, create_hash) values (${newId()}, ${a.workspaceId}, 900, 'X', sha256('x'))`)))).toMatch(/row-level security/);
    expect(await refused(draft(far))).toMatch(/fk_contracts_contact/);
    const quote = newId();
    await pg.query(`insert into quotes (id, workspace_id, number, title) values ($1, $2, 1, 'Theirs')`, [quote, b.workspaceId]);
    expect(await refused(as(a.ownerId, (tx) => tx.update(contracts).set({ quoteId: quote }).where(eq(contracts.id, id))))).toMatch(/fk_contracts_quote/);
  });

  it('keeps every rule about a contract in the table itself', async () => {
    const id = await draft();
    for (const [set, rule] of [
      ["title = ' '", 'title'], ["title = repeat('x', 201)", 'title'], ["body = repeat('x', 30001)", 'body'], ['number = 0', 'number'], ['revision = -1', 'revision'],
      ["status = 'lost'", 'status|sent before'], ["create_hash = 'x'", 'create_hash'], ["signed_name = 'A'", 'signed'], ["signed_email = 'a@b.c'", 'signed'], ["signed_digest = 'nope'", 'digest|signed'],
      ["signed_ip = '10.0.0.1'", 'signed'], ["signed_agent = 'x'", 'signed'], ['signed_at = now()', 'signed'],
    ] as const) expect(await refused(pg.query(`update contracts set ${set} where id = $1`, [id])), set).toMatch(new RegExp(rule));
    await send(id);
    for (const [set, rule] of [['declined_at = now()', 'declined'], ["decline_reason = 'No'", 'declined'], ["status = 'declined'", 'declined'], ["status = 'signed'", 'signed']] as const) {
      expect(await refused(pg.query(`update contracts set ${set} where id = $1`, [id])), set).toMatch(new RegExp(rule));
    }
  });

  it('cannot sign or answer for a client', async () => {
    const id = await draft();
    await send(id);
    for (const set of [sql`signed_at = now()`, sql`signed_name = 'Asha'`, sql`declined_at = now()`, sql`parties = '{}'`, sql`sent_at = now()`]) {
      expect(await refused(as(a.ownerId, (tx) => tx.execute(sql`update contracts set ${set} where id = ${id}`)))).toMatch(/permission denied/);
    }
    for (const status of ['signed', 'declined']) expect(await refused(as(a.ownerId, (tx) => tx.execute(sql`update contracts set status = ${status} where id = ${id}`)))).toMatch(/ck_contracts/);
  });

  it('sends a written contract to someone, and holds the text until it is a draft again', async () => {
    expect(await refused(send(await draft(null)))).toMatch(/sent to someone/);
    expect(await refused(send(await draft(mine, '  ')))).toMatch(/ck_contracts_text/);
    const id = await draft();
    // On their own: on a draft the rules about its status would answer first.
    for (const [column, value] of [['sender_name', ' '], ['sender_name', 'x'.repeat(201)], ['decline_reason', ' '], ['decline_reason', 'x'.repeat(2001)]] as const) {
      await pg.exec('begin; alter table contracts disable trigger user, drop constraint ck_contracts_sent, drop constraint ck_contracts_declined');
      const said = await refused(pg.query(`insert into contracts (id, workspace_id, number, title, body, create_hash, ${column}) select $1, workspace_id, 99999, title, body, create_hash, $3 from contracts where id = $2`, [newId(), id, value]));
      await pg.exec('rollback');
      expect(said, column).toMatch(new RegExp(`contracts_${column}_check`));
    }
    expect(await refused(as(a.ownerId, (tx) => tx.update(contracts).set({ status: 'sent' }).where(eq(contracts.id, id))))).toMatch(/ck_contracts_sent/);
    await send(id);
    expect(await row(id)).toMatchObject({ sender_name: 'Kiran', parties: { seller: { name: 'Alpha' }, buyer: { name: 'Asha' } } });
    for (const change of [{ body: 'Other' }, { title: 'Other' }, { contactId: theirs }, { senderName: 'Other' }]) {
      expect(await refused(as(a.ownerId, (tx) => tx.update(contracts).set(change).where(eq(contracts.id, id))))).toMatch(/back to draft/);
    }
    await as(a.ownerId, (tx) => tx.update(contracts).set({ status: 'draft', body: 'Other' }).where(eq(contracts.id, id)));
    expect(await row(id)).toMatchObject({ body: 'Other', parties: null, sent_at: null, sender_name: null });
  });
});

it('does not send the email about a contract that was taken back, deleted or answered, or whose login ended', async () => {
  await pg.query('update users set email_verified_at = now() where id = $1', [a.ownerId]);
  const mailed = async (contact = mine) => {
    const id = await draft(contact);
    await send(id);
    const mail = newId();
    await as(a.ownerId, (tx) => tx.execute(sql`insert into emails (id, workspace_id, kind, to_email, subject, content, about_id, created_by)
      values (${mail}, ${a.workspaceId}, 'document', 'asha@x.test', 'Contract', '{}'::jsonb, ${id}, ${a.ownerId})`));
    return { id, state: async () => (await pg.query<{ status: string }>('select status from emails where id = $1', [mail])).rows[0]!.status };
  };
  const contact = newId();
  await pg.query(`insert into contacts (id, workspace_id, name, email) values ($1, $2, 'Ravi', $3)`, [contact, a.workspaceId, `${contact}@x.test`]);
  await join(contact, a.workspaceId);
  const [back, gone, signed, waits] = [await mailed(), await mailed(), await mailed(contact), await mailed()];
  await as(a.ownerId, (tx) => tx.update(contracts).set({ status: 'draft' }).where(eq(contracts.id, back.id)));
  await as(a.ownerId, (tx) => tx.update(contracts).set({ deletedAt: new Date() }).where(eq(contracts.id, gone.id)));
  await sign(signed.id, await version(signed.id, contact), contact);
  expect([await back.state(), await gone.state(), await signed.state(), await waits.state()]).toEqual(['cancelled', 'cancelled', 'cancelled', 'pending']);
  const ended = await mailed(contact);
  await pg.query('update portal_users set disabled_at = now() where contact_id = $1', [contact]);
  expect([await ended.state(), await waits.state()]).toEqual(['cancelled', 'pending']);
});

describe('the client', () => {
  it('sees only what was sent to them, without the team\'s record of a signature', async () => {
    const id = await draft();
    expect(await asClient(mine, sql`select id from contracts where id = ${id}`)).toEqual([]);
    await send(id);
    expect(await asClient(mine, sql`select id from contracts where id = ${id}`)).toEqual([{ id }]);
    expect(await asClient(theirs, sql`select id from contracts`)).toEqual([]);
    const gone = await draft();
    await send(gone);
    await as(a.ownerId, (tx) => tx.update(contracts).set({ deletedAt: new Date() }).where(eq(contracts.id, gone)));
    expect(await asClient(mine, sql`select id from contracts where id = ${gone}`)).toEqual([]);
    expect((await asClient(mine, sql`select portal_sign(${id}::uuid, null, true, 'Asha', null, null, null) as said`))[0]!.said).toBe('stale');
    expect(await asClient(far, sql`select id from contracts`, b.workspaceId)).toEqual([]);
    for (const q of [sql`select signed_ip from contracts`, sql`select quote_id from contracts`, sql`update contracts set status = 'signed'`]) expect(await refused(asClient(mine, q))).toMatch(/permission denied/);
  });

  it('signs once, and then nothing changes any more', async () => {
    const id = await draft();
    await send(id);
    const v = await version(id);
    expect([await sign(id, 'x'.repeat(40)), await sign(id, v, theirs)]).toEqual(['stale', 'not_found']);
    expect([await sign(id, v), await sign(id, v), await sign(id, v, mine, 'Someone Else')]).toEqual(['ok', 'ok', 'answered']);
    const k = await row(id);
    expect(k).toMatchObject({ status: 'signed', signed_name: 'Asha Rao', signed_email: `${mine}@x.test`, signed_ip: '10.0.0.1', signed_agent: 'Browser' });
    expect(k.signed_digest).toMatch(/^[0-9a-f]{64}$/);
    expect((await pg.query(`select 1 from tasks where contact_id = $1 and title = 'Asha signed: Site'`, [mine])).rows.length).toBe(1);

    for (const change of [{ status: 'draft' as const }, { body: 'Other' }, { deletedAt: new Date() }, { contactId: theirs }]) {
      expect(await refused(as(a.ownerId, (tx) => tx.update(contracts).set(change).where(eq(contracts.id, id))))).toMatch(/does not change/);
    }
    // Even with every right in the database.
    expect(await refused(pg.query(`update contracts set signed_name = 'X' where id = $1`, [id]))).toMatch(/does not change/);
  });

  it('outlives a contact who is removed', async () => {
    const [contact, id] = [newId(), newId()];
    await pg.query(`insert into contacts (id, workspace_id, name, email) values ($1, $2, 'Gone', $3)`, [contact, a.workspaceId, `${contact}@x.test`]);
    await join(contact, a.workspaceId);
    await as(a.ownerId, (tx) => tx.execute(sql`insert into contracts (id, workspace_id, number, title, contact_id, body, create_hash) values (${id}, ${a.workspaceId}, ${++n}, 'Site', ${contact}, 'Text', sha256('x'))`));
    await send(id);
    expect(await sign(id, await version(id, contact), contact, 'Gone')).toBe('ok');
    await pg.query('delete from contacts where id = $1', [contact]);
    expect(await row(id)).toMatchObject({ status: 'signed', contact_id: null, signed_name: 'Gone' });
  });
});
