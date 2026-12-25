import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';
import { ownedDb, seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0046: help inside the app reaches the workspace that runs the product, and only it sees the metrics.

let db: Db;
let pg: PGlite;
let us: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let a: typeof us;
let b: typeof us;
const ask = async <T>(w: typeof us, query: ReturnType<typeof sql>) => ((await withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, (tx) => tx.execute(query))) as unknown as { rows: T[] }).rows;
const write = (w: typeof us, body = 'How do I add a lead?', id = newId()) => ask<{ conversation_id: string; workspace_id: string; saved: boolean }>(w, sql`select * from support_send(${newId()}, ${id}, ${body})`);
interface Chat { businessName: string; replyWithinHours: number; rating: string | null; history: { messages: { body: string; mine: boolean }[] } | null }
const chat = async (w: typeof us) => (await ask<{ c: Chat | null }>(w, sql`select support_chat() as c`))[0]!.c;
const reply = (conversation: string, direction = 'out') => pg.query(`insert into messages (id, workspace_id, conversation_id, direction, author_id, body) values ($1, $2, $3, $4, $5, 'Like this')`, [newId(), us.workspaceId, conversation, direction, us.ownerId]);

beforeAll(async () => {
  ({ db, pg } = await testDb());
  us = await seedWorkspaceWithOwner(db, 'Operator');
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
});

it('is set up by the owner of the database, also one who is not a superuser, and old notices are not pushed', async () => {
  const { pg: owned, up, asOwner } = await ownedDb('0045_');
  try {
    const [agency, ws, person, task] = [newId(), newId(), newId(), newId()];
    await owned.query(`insert into agencies (id, name) values ($1, 'A')`, [agency]);
    await owned.query(`insert into workspaces (id, agency_id, name, slug) values ($1, $2, 'W', 'w')`, [ws, agency]);
    await owned.query(`insert into users (id, email, name) values ($1, 'p@old.test', 'P')`, [person]);
    await owned.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'owner')`, [newId(), ws, person]);
    await owned.query(`insert into tasks (id, workspace_id, title, create_hash) values ($1, $2, 'Call', sha256('x'))`, [task, ws]);
    await owned.query(`insert into notifications (id, workspace_id, user_id, kind, task_id) values ($1, $2, $3, 'task_due', $4)`, [newId(), ws, person, task]);
    await up();
    expect((await owned.query(`select pushed_at = created_at as old from notifications`)).rows).toEqual([{ old: true }]);
    await asOwner(() => owned.query(`insert into product_operator (workspace_id) values ($1)`, [ws]));
    expect((await owned.query(`select workspace_id from product_operator`)).rows).toEqual([{ workspace_id: ws }]);
  } finally {
    await owned.close();
  }
});

describe('help', () => {
  it('needs a workspace that answers, and cannot be set up through the app', async () => {
    expect(await chat(a)).toBeNull();
    expect(await write(a)).toEqual([]);
    await expect(ask(a, sql`insert into product_operator (workspace_id) values (${a.workspaceId})`)).rejects.toThrow();
    await expect(ask(a, sql`select * from product_operator`)).rejects.toThrow();
    await pg.query(`insert into product_operator (workspace_id) values ($1)`, [us.workspaceId]);
    await pg.query(`insert into chat_widgets (id, workspace_id) values ($1, $2)`, [newId(), us.workspaceId]);
    await expect(pg.query(`insert into product_operator (workspace_id) values ($1)`, [a.workspaceId])).rejects.toThrow();
    expect(await chat(a)).toMatchObject({ replyWithinHours: 24, rating: null, history: null });
    expect(await chat(us)).toBeNull();
  });

  it('keeps one conversation per person, with who they are from their session', async () => {
    const id = newId();
    const [first] = await write(a, 'Hello', id);
    expect(first).toMatchObject({ workspace_id: us.workspaceId, saved: true });
    expect((await write(a, 'Hello', id))[0]).toEqual(first);
    expect((await write(a, 'Other', id))[0]!.saved).toBe(false);
    expect((await write(b, 'Hello', id))[0]!.saved).toBe(false);
    await write(a, 'Anyone?');
    await write(b, 'Mine');
    const seen = await ask<{ customer_workspace_id: string; customer_user_id: string; email: string }>(us, sql`select customer_workspace_id, customer_user_id, email from conversations order by created_at`);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ customer_workspace_id: a.workspaceId, customer_user_id: a.ownerId });
    expect((await chat(a))!.history!.messages.map((m) => m.body)).toEqual(['Hello', 'Anyone?']);
    expect((await chat(b))!.history!.messages.map((m) => m.body)).toEqual(['Mine']);
    expect(await ask(a, sql`select 1 from conversations`)).toEqual([]);
    for (const [table, set, check] of [['conversations', 'customer_user_id = null', 'ck_conversations_customer'], ['conversations', "customer_workspace = ' '", 'customer_workspace_check'], ['conversations', "rating = 'fine'", 'rating_check'],
      ['product_operator', 'reply_within_hours = 0', 'reply_within_hours_check'], ['product_operator', 'reply_within_hours = 169', 'reply_within_hours_check']]) {
      await expect(pg.query(`update ${table} set ${set}`)).rejects.toThrow(check);
    }
  });

  it('sends no question on to a webhook, only what website visitors write', async () => {
    await pg.query(`insert into webhooks (id, workspace_id, url, events, create_hash) values ($1, $2, 'https://x.example.com/x', array['message.received'], sha256('x'))`, [newId(), us.workspaceId]);
    const sent = async () => (await pg.query(`select 1 from webhook_deliveries`)).rows.length;
    const c = await seedWorkspaceWithOwner(db, 'Gamma');
    await write(c, 'Private');
    await write(c, 'More');
    expect(await sent()).toBe(0);
    const [widget] = (await pg.query<{ id: string }>(`select id from chat_widgets`)).rows;
    await pg.query(`select * from chat_send($1, sha256('visitor'), $2, $3, 'Hi', null, null)`, [widget!.id, newId(), newId()]);
    expect(await sent()).toBe(1);
    await pg.query(`delete from messages where conversation_id in (select id from conversations where customer_workspace_id is null)`);
    await pg.query(`delete from conversations where customer_workspace_id is null`);
    await pg.query(`update workspaces set deleted_at = now() where id = $1`, [c.workspaceId]); // not counted below
  });

  it('tells the asker once about answers, never about notes, and takes a rating only after one', async () => {
    const rate = async (w: typeof us) => (await ask<{ id: string | null }>(w, sql`select support_rate('good') as id`))[0]!.id;
    const notices = async (w: typeof us) => (await ask<{ kind: string }>(w, sql`select kind from notifications where kind = 'support_reply'`)).length;
    const id = (await write(a))[0]!.conversation_id;
    await reply(id, 'note');
    expect([await rate(a), await notices(a)]).toEqual([null, 0]);
    await reply(id);
    await reply(id);
    expect([await rate(a), await rate(b), await notices(a), await notices(b), await notices(us)]).toEqual([id, null, 1, 0, 0]);
    expect((await chat(a))!.rating).toBe('good');
    expect((await chat(a))!.history!.messages.some((m) => m.body === 'Like this' && !m.mine)).toBe(true);
  });
});

describe('metrics', () => {
  interface Metrics { workspaces: number; weeks: { active: number; workspaces: number }[]; months: { signedUp: number; activated: number; stillActive: number }[]; actions: { action: string; times: number; workspaces: number }[]; latest: { id: string; activated: boolean; activeDays: number; lastActiveAt: string | null }[] }
  const metrics = async (w: typeof us) => (await ask<{ m: Metrics | null }>(w, sql`select product_metrics() as m`))[0]!.m;
  const act = (w: typeof us, daysAgo: number, actor = 'user') => pg.query(`insert into audit_logs (id, workspace_id, actor_type, actor_id, action, created_at)
    values ($1, $2, $3, $4, 'lead.created', date_trunc('week', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata' + interval '12 hours' - make_interval(days => $5))`, [newId(), w.workspaceId, actor, w.ownerId, daysAgo]);

  it('are for owners and admins of the workspace that runs the product', async () => {
    expect(await metrics(a)).toBeNull();
    expect(await metrics(us)).not.toBeNull();
    const id = newId();
    await pg.query(`insert into users (id, email, name) values ($1, 'member@op.test', 'M')`, [id]);
    await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), us.workspaceId, id]);
    expect(await metrics({ ...us, ownerId: id })).toBeNull();
  });

  it('count a week as active from three days of one person, not two, not twice a day, not a key', async () => {
    await pg.query(`delete from audit_logs`);
    for (const d of [7, 7, 6, 5]) await act(a, d); // three days of last week
    for (const d of [7, 7, 6]) await act(b, d);
    await act(b, 5, 'api_key');
    for (const d of [7, 6, 5]) await act(us, d); // ours does not count
    const m = (await metrics(us))!;
    expect([m.workspaces, m.weeks.length, m.weeks[1]!.active]).toEqual([2, 12, 1]);
    expect(m.actions).toEqual([{ action: 'lead.created', times: 7, workspaces: 2 }]);
  });

  it('count a workspace as activated when a channel came within a day of signing up', async () => {
    await pg.query(`update workspaces set created_at = now() - interval '2 days' where id = any ($1)`, [[a.workspaceId, b.workspaceId]]);
    await pg.query(`insert into chat_widgets (id, workspace_id, created_at) values ($1, $2, now() - interval '47 hours'), ($3, $4, now())`, [newId(), a.workspaceId, newId(), b.workspaceId]);
    const { latest, months } = (await metrics(us))!;
    expect(latest.map((w) => [w.id === a.workspaceId, w.activated]).sort()).toEqual([[false, false], [true, true]]);
    expect(months.reduce((n, x) => n + x.activated, 0)).toBe(1);
    expect(months.reduce((n, x) => n + x.signedUp, 0)).toBe(2);
  });
});
