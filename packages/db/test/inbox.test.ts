import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { chatWidgets, conversationReads, conversations, messages } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let viewer: typeof a;
let member: typeof a;
let widget = '';
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, fn);
const hash = (t: string) => createHash('sha256').update(t).digest();
interface Sent { conversation_id: string; workspace_id: string; saved: boolean }
const send = async (token: string, body = 'Hello', over: { id?: string; widget?: string; name?: string } = {}) =>
  (await withoutTenant(db, (tx) => tx.execute(sql`select * from chat_send(${over.widget ?? widget}, ${hash(token)}, ${newId()}, ${over.id ?? newId()}, ${body}, ${over.name ?? null}, null)`)) as unknown as { rows: Sent[] }).rows[0];
const history = async (token: string) =>
  (await withoutTenant(db, (tx) => tx.execute(sql`select chat_history(${widget}, ${hash(token)}) as h`)) as unknown as { rows: { h: { messages: { body: string; mine: boolean; author: string | null }[] } | null }[] }).rows[0]!.h;

async function refused(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err!.message} ${err!.cause?.message ?? ''}`).toMatch(pattern);
}

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  const join = async (role: string) => {
    const id = newId();
    await pg.query(`insert into users (id, email, name) values ($1, $2, $3)`, [id, `${role}@inbox.test`, `${role} Person`]);
    await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, $4)`, [newId(), a.workspaceId, id, role]);
    return { ...a, ownerId: id };
  };
  viewer = await join('viewer');
  member = await join('member');
  widget = newId();
  await as(a, (tx) => tx.insert(chatWidgets).values({ id: widget, workspaceId: a.workspaceId }));
});

describe('visitors', () => {
  it('get one conversation per token, once per message id, and see answers but no notes', async () => {
    const id = newId();
    const first = await send('one', 'Hello', { id, name: 'Asha' });
    expect(first).toMatchObject({ workspace_id: a.workspaceId, saved: true });
    expect(await send('one', 'Hello', { id })).toEqual(first);
    expect(await send('one', 'Something else', { id })).toMatchObject({ saved: false });
    expect(await send('two', 'Hello', { id })).toMatchObject({ saved: false });
    const conversationId = first!.conversation_id;
    await as(a, (tx) => tx.insert(messages).values([
      { id: newId(), workspaceId: a.workspaceId, conversationId, direction: 'out', authorId: a.ownerId, body: 'Hi Asha', createdAt: sql`clock_timestamp()` },
      { id: newId(), workspaceId: a.workspaceId, conversationId, direction: 'note', authorId: a.ownerId, body: 'Big client', createdAt: sql`clock_timestamp()` },
    ]));
    expect((await history('one'))!.messages).toMatchObject([{ body: 'Hello', mine: true, author: null }, { body: 'Hi Asha', mine: false }]);
    expect(await history('nobody')).toBeNull();
  });

  it('open a closed or snoozed conversation again by writing', async () => {
    const { conversation_id: id } = (await send('back'))!;
    for (const set of [{ status: 'closed' as const }, { status: 'snoozed' as const, snoozedUntil: new Date(Date.now() + 1e7) }]) {
      await as(a, (tx) => tx.update(conversations).set(set).where(eq(conversations.id, id)));
      await send('back', 'Still   there?');
      expect((await as(a, (tx) => tx.select().from(conversations).where(eq(conversations.id, id))))[0]).toMatchObject({ status: 'open', snoozedUntil: null, preview: 'Still there?' });
    }
  });

  it('reach nothing once the bubble is off', async () => {
    await as(a, (tx) => tx.update(chatWidgets).set({ enabled: false }));
    expect(await send('one')).toBeUndefined();
    expect(await history('one')).toBeNull();
    await as(a, (tx) => tx.update(chatWidgets).set({ enabled: true }));
    expect(await send('one', 'x', { widget: newId() })).toBeUndefined();
  });

  it('are given to each person in turn, never to a viewer', async () => {
    await as(a, (tx) => tx.update(chatWidgets).set({ assign: 'in_turn' }));
    const people: (string | null)[] = [];
    for (const t of ['t1', 't2', 't3', 't4']) {
      const { conversation_id: id } = (await send(t))!;
      people.push((await as(a, (tx) => tx.select().from(conversations).where(eq(conversations.id, id))))[0]!.assigneeId);
    }
    expect(new Set(people)).toEqual(new Set([a.ownerId, member.ownerId]));
    expect(people[0]).not.toBe(people[1]);
    expect(people.slice(2)).toEqual(people.slice(0, 2));
    await as(a, (tx) => tx.update(chatWidgets).set({ assign: 'nobody' }));
  });
});

describe('the team', () => {
  it('sees its own workspace only, and viewers change nothing', async () => {
    const { conversation_id: conversationId } = (await send('mine'))!;
    for (const t of [chatWidgets, conversations, messages, conversationReads]) expect(await as(b, (tx) => tx.select().from(t))).toEqual([]);
    expect(await as(b, (tx) => tx.update(conversations).set({ status: 'closed' }).returning())).toEqual([]);
    const reply = (w: typeof a, over = {}) => as(w, (tx) => tx.insert(messages).values({ id: newId(), workspaceId: a.workspaceId, conversationId, direction: 'out', authorId: w.ownerId, body: 'x', ...over }));
    await reply(member);
    await refused(reply(viewer), /row-level security/);
    await refused(reply(member, { authorId: a.ownerId }), /row-level security/);
    await refused(reply(member, { direction: 'in', authorId: null }), /row-level security/);
    await refused(reply(member, { mentions: [a.ownerId] }), /ck_messages_mentions/);
    await refused(reply(member, { body: ' ' }), /messages_body_check/);
    expect(await as(viewer, (tx) => tx.update(conversations).set({ status: 'closed' }).returning())).toEqual([]);
    expect(await as(member, (tx) => tx.update(chatWidgets).set({ enabled: false }).returning())).toEqual([]);
    await refused(as(member, (tx) => tx.update(conversations).set({ status: 'snoozed' }).where(eq(conversations.id, conversationId))), /ck_conversations_snoozed/);
    await refused(as(b, (tx) => tx.insert(messages).values({ id: newId(), workspaceId: b.workspaceId, conversationId, direction: 'out', authorId: b.ownerId, body: 'x' })), /fk_messages_conversation/);
  });

  it('keeps what is stored within its limits', async () => {
    const { conversation_id: conversationId } = (await send('limits'))!;
    const bad: [string, string, unknown][] = [
      ['chat_widgets', 'greeting', ' '], ['chat_widgets', 'greeting', 'x'.repeat(301)], ['chat_widgets', 'assign', 'someone'], ['chat_widgets', 'revision', -1],
      ['conversations', 'name', ' '], ['conversations', 'name', 'x'.repeat(101)], ['conversations', 'email', 'x'.repeat(255)], ['conversations', 'preview', 'x'.repeat(201)],
      ['conversations', 'status', 'gone'], ['conversations', 'revision', -1],
    ];
    for (const [table, column, value] of bad) {
      await refused(pg.query(`update ${table} set ${column} = $1 where workspace_id = $2`, [value, a.workspaceId]), new RegExp(`${table}_${column}_check`));
    }
    await pg.query('update conversations set name = $1, preview = $2 where id = $3', ['x'.repeat(100), 'x'.repeat(200), conversationId]);
  });

  it('keeps each person\'s reading to themselves', async () => {
    const { conversation_id: conversationId } = (await send('read'))!;
    const read = (w: typeof a, userId = w.ownerId) => as(w, (tx) => tx.insert(conversationReads).values({ workspaceId: a.workspaceId, conversationId, userId, readAt: new Date() }));
    await read(viewer);
    await refused(read(viewer, a.ownerId), /row-level security/);
    expect(await as(a, (tx) => tx.select().from(conversationReads))).toEqual([]);
  });
});
