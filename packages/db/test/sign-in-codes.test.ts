import { createHash } from 'node:crypto';
import { beforeAll, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

const rows = <T>(r: unknown) => (r as { rows: T[] }).rows;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const PHONE = '+919800000001';
let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let ws: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;

const as = <T>(actor: string, query: ReturnType<typeof sql>) => withoutTenant(db, async (tx) => rows<T>(await tx.execute(query))[0]!, { actorId: actor });
const put = async (actor: string, code: string, phone: string | null = PHONE) => (await as<{ outcome: string }>(actor, sql`select outcome from auth_phone_code_put(${phone}, ${sha(code)})`)).outcome;
const on = async (actor: string, code: string) => (await as<{ ok: boolean }>(actor, sql`select auth_phone_on(${sha(code)}) as ok`)).ok;
const use = async (actor: string, code: string) => (await as<{ ok: boolean }>(actor, sql`select auth_phone_code_use(${sha(code)}) as ok`)).ok;
const older = (actor: string, by: string) => pg.query(`update mfa_phone_codes set sent_at = sent_at - $2::interval, expires_at = expires_at - $2::interval, first_sent_at = first_sent_at - $2::interval where user_id = $1`, [actor, by]);
async function person(role: 'member' | 'admin' = 'member'): Promise<string> {
  const id = newId();
  await withoutTenant(db, (tx) => tx.insert(users).values({ id, email: `${id}@codes.test`, name: 'P' }), { actorId: id });
  await pg.query('insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, $4)', [newId(), ws.workspaceId, id, role]);
  return id;
}

beforeAll(async () => {
  ({ db, pg } = await testDb());
  ws = await seedWorkspaceWithOwner(db, 'codes');
});

it('turns on with the code that was sent, which works once and only for its person', async () => {
  const [p, q] = [await person(), await person()];
  expect(await put(p, '111111')).toBe('sent');
  expect(await on(p, '222222')).toBe(false);
  expect(await on(q, '111111')).toBe(false);
  expect(await on(p, '111111')).toBe(true);
  expect(await use(p, '111111')).toBe(false);
  expect(await as(p, sql`select enabled, secret, phone from auth_mfa_state()`)).toEqual({ enabled: true, secret: null, phone: PHONE });
  expect(await put(p, '333333', '+919800000002')).toBe('on');       // no other number while it is on
  expect(await put(p, '333333', null)).toBe('sent');
  expect(await use(q, '333333')).toBe(false);
  expect(await use(p, '333333')).toBe(true);
  expect(await use(p, '333333')).toBe(false);
});

it('waits a minute, allows five in an hour, and runs out after ten minutes', async () => {
  const p = await person();
  expect(await put(p, '1')).toBe('sent');
  expect(await put(p, '2')).toBe('wait');
  expect(await put(p, '2', '+919800000009')).toBe('sent');           // a mistyped number is put right at once
  await as(p, sql`select auth_phone_code_unsent(${sha('2')})`);
  expect(await on(p, '2')).toBe(false);
  expect(await put(p, '3')).toBe('sent');                            // it never went out, so there is nothing to wait for
  await older(p, '11 minutes');
  expect(await on(p, '3')).toBe(false);
  expect(await put(p, '4')).toBe('sent');
  await older(p, '2 minutes');
  expect(await put(p, '5')).toBe('sent');
  await older(p, '2 minutes');
  expect(await put(p, '6')).toBe('limit');
  await older(p, '1 hour');
  expect(await put(p, '6')).toBe('sent');
});

it('is not for owners and admins, not even when they became one in between', async () => {
  expect(await put(ws.ownerId, '1')).toBe('admin');
  expect(await put(await person('admin'), '1')).toBe('admin');
  const p = await person();
  expect(await put(p, '1')).toBe('sent');
  await pg.query(`update memberships set role = 'admin' where user_id = $1`, [p]);
  expect(await on(p, '1')).toBe(false);
  expect(await as(p, sql`select auth_phone_turn_on(${sha('1')}) as said`)).toEqual({ said: 'admin' });
});

it('keeps codes and numbers from the app role, and one kind of second step at a time', async () => {
  const p = await person();
  await put(p, '1');
  await on(p, '1');
  for (const q of [sql`select * from mfa_phone_codes`, sql`select mfa_phone from users`, sql`update users set mfa_phone = '+919800000003'`]) {
    await expect(as(p, q)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/permission denied/) } });
  }
  await expect(pg.query(`update users set mfa_secret = 'x' where id = $1`, [p])).rejects.toThrow(/ck_users_mfa_phone/);
  await expect(pg.query(`update users set mfa_enabled = false where id = $1`, [p])).rejects.toThrow(/ck_users_mfa_phone/);
  await expect(pg.query(`update mfa_phone_codes set phone = '98' where user_id = $1`, [p])).rejects.toThrow(/mfa_phone_codes_phone_check/);
  await expect(pg.query(`update mfa_phone_codes set code_hash = '123456' where user_id = $1`, [p])).rejects.toThrow(/mfa_phone_codes_code_hash_check/);
  await expect(pg.query(`update mfa_phone_codes set sends = 0 where user_id = $1`, [p])).rejects.toThrow(/mfa_phone_codes_sends_check/);
  await expect(pg.query(`update users set mfa_phone = '98' where id = $1`, [p])).rejects.toThrow(/users_mfa_phone_check/);
  expect(await as(p, sql`select auth_mfa_install_secret('\\x00') as ok`)).toEqual({ ok: false });
});

it('names every setup anew, also with the same number', async () => {
  const p = await person();
  const state = () => as<{ phone_setup: string | null }>(p, sql`select phone_setup from auth_mfa_state()`);
  expect((await state()).phone_setup).toBeNull();
  await put(p, '1');
  await on(p, '1');
  const first = (await state()).phone_setup;
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  await pg.query('update users set mfa_phone = mfa_phone where id = $1', [p]);
  expect((await state()).phone_setup).toBe(first);
  expect(await as(p, sql`select auth_phone_turn_on(${sha('1')}) as said`)).toEqual({ said: 'on' });
  await pg.query('update users set mfa_enabled = false, mfa_phone = null where id = $1', [p]);
  expect((await state()).phone_setup).toBeNull();
  await pg.query('update users set mfa_enabled = true, mfa_phone = $2 where id = $1', [p, PHONE]);
  expect((await state()).phone_setup).not.toBe(first);
  await expect(pg.query('update users set mfa_phone_setup = null where id = $1', [p])).rejects.toThrow(/ck_users_mfa_phone_setup/);
});

it('goes when an owner resets the person’s second step', async () => {
  const p = await person();
  await put(p, '1');
  await on(p, '1');
  await put(p, '2', null);
  const reset = await withTenant(db, { workspaceId: ws.workspaceId, actorId: ws.ownerId }, async (tx) => rows<{ ok: boolean }>(await tx.execute(sql`select member_reset_mfa(${p}) as ok`))[0]!.ok);
  expect(reset).toBe(true);
  expect(await as(p, sql`select enabled, phone from auth_mfa_state()`)).toEqual({ enabled: false, phone: null });
  expect(await use(p, '2')).toBe(false);
});
