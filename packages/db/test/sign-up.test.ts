import { sql } from 'drizzle-orm';
import { beforeAll, expect, it } from 'vitest';
import { newId } from '../src/ids.js';
import { asJobRunner, withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { ownedDb, seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0057: a confirmed address, and one trial.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
const as = <T>(fn: Parameters<typeof withTenant<T>>[2], w = a) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, fn);
const rows = <T>(r: unknown) => (r as { rows: T[] }).rows;
const start = async (hash: string, w = a) => rows<{ s: string }>(await as((tx) => tx.execute(sql`select verify_email_start(${hash}, ${newId()}::uuid, ${newId()}::uuid, 'Confirm', '{"heading":"Confirm","lines":["x"]}'::jsonb) as s`), w))[0]!.s;
const confirm = async (hash: string) => rows<{ ok: boolean }>(await withoutTenant(db, (tx) => tx.execute(sql`select verify_email(${hash}, null) as ok`)))[0]!.ok;
const agency = async (w = a) => (await pg.query<{ trial_plan: string | null; trial_done: boolean; days: number | null }>("select trial_plan, trial_done, round(extract(epoch from trial_ends_at - now()) / 86400)::int as days from agencies where id = $1", [w.agencyId])).rows[0]!;
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { cause?: { code?: string } }) => e.cause?.code);

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Asha');
  b = await seedWorkspaceWithOwner(db, 'Bala');
});

it('confirms an address with a link that works once, and starts one trial', async () => {
  expect([await start('1'.repeat(64)), await start('2'.repeat(64)), await start('3'.repeat(64)), await start('4'.repeat(64))]).toEqual(['sent', 'sent', 'sent', 'wait']);
  expect(await confirm('9'.repeat(64))).toBe(false);
  await pg.query("update email_verifications set created_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute' where token_hash = $1", ['1'.repeat(64)]);
  expect(await confirm('1'.repeat(64))).toBe(false);
  expect(await confirm('2'.repeat(64))).toBe(true);
  expect(await confirm('3'.repeat(64))).toBe(false);
  expect(await start('5'.repeat(64))).toBe('done');
  expect(await agency()).toEqual({ trial_plan: 'growth', trial_done: false, days: 14 });
  expect((await agency(b)).trial_plan).toBeNull();
});

it('lets nobody confirm themselves or read a link', async () => {
  expect(await code(as((tx) => tx.execute(sql`update users set email_verified_at = now()`), b))).toBe('42501');
  expect(await code(as((tx) => tx.execute(sql`select token_hash from email_verifications`), b))).toBe('42501');
  const id = newId();
  expect(await code(withoutTenant(db, (tx) => tx.execute(sql`insert into users (id, email, name, email_verified_at) values (${id}, 'x@y.test', 'X', now())`), { actorId: id }))).toBe('42501');
  expect(await code(as((tx) => tx.execute(sql`update agencies set trial_ends_at = now() + interval '9 years'`)))).toBe('42501');
});

it('writes to nobody from a workspace without a confirmed owner', async () => {
  const queue = (by: string | null, w: typeof a) => {
    const text = `insert into emails (id, workspace_id, kind, to_email, subject, content, created_by) values (gen_random_uuid(), '${w.workspaceId}', 'document', 'c@client.test', 'Hi', '{}'::jsonb, ${by ? `'${by}'` : 'null'}) returning status`;
    return pg.query<{ status: string }>(text).then((r) => r.rows[0]!.status, (e: { code?: string }) => e.code);
  };
  expect(await queue(b.ownerId, b)).toBe('CP002');
  expect(await queue(null, b)).toBe('suppressed');
  expect(await queue(a.ownerId, a)).toBe('pending');
});

it('ends a trial once, when plans are enforced', async () => {
  const end = async () => rows<{ n: number }>(await asJobRunner(db, (tx) => tx.execute(sql`select trials_end() as n`)))[0]!.n;
  await pg.query("update agencies set trial_ends_at = now() - interval '1 minute' where id = $1", [a.agencyId]);
  expect(await end()).toBe(0);
  await asJobRunner(db, (tx) => tx.execute(sql`select billing_enforce(true)`));
  expect([await end(), await end()]).toEqual([1, 0]);
  expect((await pg.query("select subject from emails where kind = 'billing'")).rows).toEqual([{ subject: 'Your trial has ended' }]);
  await as((tx) => tx.execute(sql`select trial_begin()`));
  expect(await agency()).toMatchObject({ trial_done: true, days: 0 });
});

it('counts the address of everyone from before as confirmed', async () => {
  const { pg: old, up } = await ownedDb('0057_');
  try {
    await old.query(`insert into users (id, email, name) values ($1, 'before@old.test', 'P')`, [newId()]);
    await up();
    expect((await old.query('select email_verified_at = created_at as ok from users')).rows).toEqual([{ ok: true }]);
  } finally {
    await old.close();
  }
});
