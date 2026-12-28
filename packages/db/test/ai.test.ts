import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { newId } from '../src/ids.js';
import { asJobRunner, withTenant, type Db } from '../src/tenant.js';
import { aiSetup, askAi } from '../src/ai.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0063, and what goes out to Claude, against a stand-in.

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let viewer = '';
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2], actorId = w.ownerId) => withTenant(db, { workspaceId: w.workspaceId, actorId }, fn);
const all = async <T = Record<string, unknown>>(q: string, p: unknown[] = []) => (await pg.query<T>(q, p)).rows;
const failsWith = (work: Promise<unknown>) => work.then(() => 'none', (err: { cause?: { code?: string }; code?: string }) => err.cause?.code ?? err.code);
const about = newId();
const begin = (id: string, over: { w?: typeof a; kind?: string; about?: string; actor?: string; asked?: number } = {}) =>
  as(over.w ?? a, async (tx) => ((await tx.execute(sql`select said as r from ai_begin(${id}::uuid, ${over.kind ?? 'draft'}, ${over.about ?? about}::uuid, 300, ${Buffer.alloc(32, over.asked ?? 1)})`)) as unknown as { rows: { r: string }[] }).rows[0]!.r, over.actor);
const charge = async (id: string) => (await all<{ charge: string }>('select charge from ai_uses where id = $1', [id]))[0]!.charge;
const end = async (id: string, ok: boolean, w = a, attempt = 1, paid?: string) => {
  const by = paid ?? (await charge(id));
  return as(w, async (tx) => ((await tx.execute(sql`select ai_end(${id}::uuid, ${by}::uuid, ${attempt}, ${ok}) as r`)) as unknown as { rows: { r: string }[] }).rows[0]!.r);
};
const balance = async () => Number((await all<{ b: string }>('select balance_paise as b from wallets w join workspaces x on x.agency_id = w.agency_id where x.id = $1', [a.workspaceId]))[0]!.b);
const status = async (id: string) => (await all<{ status: string }>('select status from ai_uses where id = $1', [id]))[0]?.status;

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'alpha');
  b = await seedWorkspaceWithOwner(db, 'beta');
  viewer = newId();
  await pg.query("insert into users (id, email, name) values ($1, 'viewer@ai.test', 'Vi')", [viewer]);
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')", [newId(), a.workspaceId, viewer]);
});
beforeEach(async () => {
  await pg.exec('delete from ai_uses; delete from ai_settings; delete from credit_ledger');
  await pg.query('insert into wallets (agency_id, balance_paise) select agency_id, 1000 from workspaces on conflict (agency_id) do update set balance_paise = 1000');
  await pg.query('insert into ai_settings (workspace_id, enabled, monthly_limit) values ($1, true, 3)', [a.workspaceId]);
});

it('is paid once, however often the answer is asked for again', async () => {
  const id = newId();
  expect(await begin(id)).toBe('ok');
  expect(await balance()).toBe(700);
  expect(await begin(id)).toBe('busy');
  expect(await end(id, true)).toBe('done');
  expect(await begin(id, { asked: 2 })).toBe('taken'); // another hint is another question
  expect(await begin(id)).toBe('ok');
  expect(await begin(id)).toBe('busy'); // a second try is one at a time too
  expect(await end(id, false, a, 1)).toBe('unknown'); // late, from the first try: the second goes on
  expect(await begin(id)).toBe('busy');
  expect(await end(id, false, a, 2)).toBe('kept'); // one answer was given, so it stays paid
  expect([await balance(), await status(id)]).toEqual([700, 'done']);
  expect(await begin(id)).toBe('ok');
  expect(await end(id, false, a, 3)).toBe('spent');
  expect(await begin(id)).toBe('taken');
  expect(await balance()).toBe(700);
  expect(await begin(id, { kind: 'summary' })).toBe('taken');
  expect(await begin(id, { about: newId() })).toBe('taken');
});

it('lets a try that was lost with its server be taken over, paid once', async () => {
  const id = newId();
  await begin(id);
  await pg.query("update ai_uses set started_at = now() - interval '4 minutes' where id = $1", [id]);
  expect(await begin(id)).toBe('ok');
  expect([await balance(), await status(id)]).toEqual([700, 'started']);
  expect(await end(id, false, a, 1)).toBe('unknown');
  expect([await balance(), await status(id)]).toEqual([700, 'started']);
  expect(await end(id, false, a, 2)).toBe('failed');
  expect([await balance(), await status(id)]).toEqual([1000, 'failed']);
});

it('gives an answer again for a day only', async () => {
  const id = newId();
  await begin(id);
  await end(id, true);
  await pg.query("update ai_uses set created_at = now() - interval '25 hours' where id = $1", [id]);
  expect([await begin(id), await balance()]).toEqual(['taken', 700]);
  // A repeat that fails near the end of the day does not promise another free one.
  await pg.query("update ai_uses set created_at = now() - interval '23 hours 30 minutes' where id = $1", [id]);
  expect([await begin(id), await end(id, false, a, 2)]).toEqual(['ok', 'spent']);
  // An earlier try that ends late does not end the question while the last one runs.
  expect([await begin(id), await end(id, false, a, 2), await end(id, true, a, 3), await end(id, false, a, 2)]).toEqual(['ok', 'unknown', 'done', 'spent']);
});

it('keeps an answer paid when the person left meanwhile, and gives none that was paid back', async () => {
  const [left, late] = [newId(), newId()];
  await begin(left);
  await pg.query('update ai_uses set user_id = null where id = $1', [left]); // what removing a member does
  expect([await end(left, true), await status(left)]).toEqual(['done', 'done']);
  await begin(late);
  await pg.query("update ai_uses set started_at = now() - interval '11 minutes' where id = $1", [late]);
  await asJobRunner(db, (tx) => tx.execute(sql`select ai_sweep()`));
  expect([await end(late, true), await balance()]).toEqual(['failed', 700]);
});

it('pays anew for an id whose record is gone, and gives back only that payment', async () => {
  const id = newId();
  await begin(id);
  await end(id, true);
  const before = await charge(id);
  await pg.query("update ai_uses set created_at = now() - interval '14 months' where id = $1", [id]);
  await asJobRunner(db, (tx) => tx.execute(sql`select ai_sweep()`));
  expect(await status(id)).toBeUndefined();
  expect([await begin(id), await balance()]).toEqual(['ok', 400]);
  // An end that comes late, of the use before it, does not close this one.
  expect([await end(id, true, a, 1, before), await status(id)]).toEqual(['unknown', 'started']);
  expect([await end(id, false), await balance()]).toEqual(['failed', 700]);
});

it('gives the money back when there is no answer, once', async () => {
  const id = newId();
  await begin(id);
  expect(await end(id, false, b)).toBe('unknown'); // not theirs: nothing happens
  expect(await status(id)).toBe('started');
  await end(id, false);
  await end(id, false);
  expect(await balance()).toBe(1000);
  expect(await status(id)).toBe('failed');
  expect(await begin(id)).toBe('taken');
});

it('stops at the limit, at an empty wallet, and where it is off', async () => {
  for (let i = 0; i < 3; i++) expect(await begin(newId())).toBe('ok');
  expect(await begin(newId())).toBe('limit');
  await pg.query('update ai_settings set monthly_limit = 10');
  expect(await begin(newId())).toBe('empty');
  await pg.query('update ai_settings set enabled = false');
  expect(await begin(newId())).toBe('off');
  expect(await begin(newId(), { w: b })).toBe('off');
});

it('does not count what failed or was last month', async () => {
  const id = newId();
  await begin(id);
  await end(id, false);
  await pg.query("insert into ai_uses (id, workspace_id, kind, about_id, status, created_at) values ($1, $2, 'draft', $3, 'done', now() - interval '32 days')", [newId(), a.workspaceId, about]);
  const used = await as(a, async (tx) => (await tx.execute(sql`select ai_used() as n`)) as unknown as { rows: { n: number }[] });
  expect(used.rows[0]!.n).toBe(0);
});

it('gives back what a stopped server left behind', async () => {
  const [lost, fresh] = [newId(), newId()];
  await begin(lost);
  await begin(fresh);
  await pg.query("update ai_uses set started_at = now() - interval '11 minutes' where id = $1", [lost]);
  await asJobRunner(db, (tx) => tx.execute(sql`select ai_sweep()`));
  expect([await status(lost), await status(fresh)]).toEqual(['failed', 'started']);
  expect(await balance()).toBe(700);
});

it('keeps workspaces and roles apart', async () => {
  const id = newId();
  await begin(id);
  const see = (w: typeof a, t: string) => as(w, async (tx) => ((await tx.execute(sql`select 1 from ${sql.identifier(t)}`)) as unknown as { rows: unknown[] }).rows.length);
  expect([await see(a, 'ai_uses'), await see(a, 'ai_settings'), await see(b, 'ai_uses'), await see(b, 'ai_settings')]).toEqual([1, 1, 0, 0]);
  expect(await begin(newId(), { actor: viewer })).toBe('off');
  expect(await failsWith(as(a, (tx) => tx.execute(sql`insert into ai_uses (id, workspace_id, kind, about_id) values (${newId()}, ${a.workspaceId}, 'draft', ${about})`)))).toBe('42501');
  expect(await failsWith(as(b, (tx) => tx.execute(sql`insert into ai_settings (workspace_id, enabled) values (${a.workspaceId}, true)`)))).toBe('42501');
  await as(a, (tx) => tx.execute(sql`update ai_settings set monthly_limit = 9`), viewer);
  expect((await all<{ m: number }>('select monthly_limit as m from ai_settings'))[0]!.m).toBe(3);
  expect(await failsWith(as(a, (tx) => tx.execute(sql`select ai_sweep()`)))).toBe('42501');
});

it('refuses settings and uses that make no sense', async () => {
  for (const bad of ['0', '100001']) expect(await failsWith(pg.query(`update ai_settings set monthly_limit = ${bad}`))).toBe('23514');
  await pg.query('update ai_settings set monthly_limit = 100000');
  const use = (columns: string, values: string) => failsWith(pg.query(`insert into ai_uses (id, workspace_id, kind, about_id${columns}) values ($1, $2, 'draft', $3${values})`, [newId(), a.workspaceId, about]));
  for (const [c, v] of [['status', "'gone'"], ['tries', '0'], ['tries', '4'], ['asked', "'\\x00'"]] as const) expect([c, v, await use(`, ${c}`, `, ${v}`)]).toEqual([c, v, '23514']);
  for (const [c, v] of [['tries', '3'], ['asked', 'null']] as const) expect(await use(`, ${c}`, `, ${v}`)).toBe('none');
  expect(await failsWith(pg.query("insert into ai_uses (id, workspace_id, kind, about_id) values ($1, $2, 'send', $3)", [newId(), a.workspaceId, about]))).toBe('23514');
  expect(await failsWith(pg.query("insert into ai_uses (id, workspace_id, user_id, kind, about_id) values ($1, $2, $3, 'draft', $4)", [newId(), a.workspaceId, b.ownerId, about]))).toBe('23503');
});

it('asks Claude without tools, and takes only a whole answer', async () => {
  expect(aiSetup({})).toBeNull();
  expect(() => aiSetup({ ANTHROPIC_API_KEY: 'k', AI_PRICE_PAISE: '1.5' })).toThrow();
  const setup = aiSetup({ ANTHROPIC_API_KEY: 'k' })!;
  expect(setup).toEqual({ key: 'k', pricePaise: 500 });
  let sent: Record<string, unknown> = {};
  const reply = (body: object, code = 200) => (async (_: string, init: RequestInit) => { sent = JSON.parse(init.body as string) as typeof sent; return new Response(JSON.stringify(body), { status: code }); }) as typeof fetch;
  const good = { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: ' Hello ' }] };
  expect(await askAi(setup, { task: 'Say hello', data: { a: 1 } }, reply(good))).toBe('Hello');
  expect(sent).toMatchObject({ system: 'Say hello', messages: [{ role: 'user', content: '{"a":1}' }] });
  expect(sent).not.toHaveProperty('tools');
  const fails = (go: typeof fetch) => askAi(setup, { task: 't', data: {} }, go).then(() => null, (err: { down: boolean }) => err.down);
  for (const stop of ['refusal', 'max_tokens', 'schema_enforcement_failed']) expect(await fails(reply({ ...good, stop_reason: stop }))).toBe(false);
  expect(await fails(reply({ stop_reason: 'end_turn', content: [] }))).toBe(false);
  expect(await fails(reply({}, 400))).toBe(false);
  expect(await fails(reply({}, 529))).toBe(true);
  expect(await fails(async () => { throw new Error('no network'); })).toBe(true);
});
