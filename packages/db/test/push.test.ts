import { createPublicKey, verify } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { chatWidgets, conversationReads, leads, notifications, pushSubscriptions } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';
import { pushAuthorization, pushKey, sendPushes } from '../src/push.js';
import type { WebhookPost } from '../src/webhooks.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0045: notices go to the right people, and each wakes their devices once.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let member = '';
let admin = '';
const as = <T>(actorId: string, fn: Parameters<typeof withTenant<T>>[2], w = a) => withTenant(db, { workspaceId: w.workspaceId, actorId }, fn);
const key = pushKey({ NODE_ENV: 'test', WEB_ORIGIN: 'https://crm.example.com' })!;
const mine = (who: string) => as(who, (tx) => tx.select().from(notifications).where(eq(notifications.userId, who)).orderBy(notifications.createdAt));
const addLead = (actor: string, over: Partial<typeof leads.$inferInsert> = {}) => as(actor, (tx) => tx.insert(leads).values({ id: newId(), workspaceId: a.workspaceId, name: 'Asha', ...over }));
const device = (who: string, endpoint: string, w = a) => as(who, (tx) => tx.insert(pushSubscriptions).values({ id: newId(), workspaceId: w.workspaceId, userId: who, endpoint }), w);
const push = async (status = 201) => {
  const got: string[] = [];
  const post: WebhookPost = async (url) => { got.push(url); return { status, error: null }; };
  await sendPushes(db, key, post);
  return got.sort();
};

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'alpha');
  b = await seedWorkspaceWithOwner(db, 'beta');
  const join = async (role: string) => {
    const id = newId();
    await pg.query(`insert into users (id, email, name) values ($1, $2, $3)`, [id, `${role}@alpha.test`, role]);
    await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, $4)`, [newId(), a.workspaceId, id, role]);
    return id;
  };
  member = await join('member');
  admin = await join('admin');
});

describe('notices', () => {
  it('of a new lead go to its owner, else to owners and admins, never to who added it, never for a list', async () => {
    await addLead(member);
    await addLead(a.ownerId, { ownerId: member });
    await addLead(member, { ownerId: member });
    await addLead(member, { importRef: newId() });
    expect([(await mine(a.ownerId)).length, (await mine(admin)).length, (await mine(member)).map((n) => n.kind)]).toEqual([1, 1, ['lead_new']]);
  });

  it('of a chat come once until read, and opening the chat reads them', async () => {
    const [widget, chat] = [newId(), newId()];
    await as(a.ownerId, (tx) => tx.insert(chatWidgets).values({ id: widget, workspaceId: a.workspaceId }));
    await pg.query(`insert into conversations (id, workspace_id, channel, widget_id, token_hash, assignee_id) values ($1, $2, 'chat', $3, $4, $5)`, [chat, a.workspaceId, widget, Buffer.alloc(32), member]);
    const say = () => pg.query(`insert into messages (id, workspace_id, conversation_id, direction, body) values ($1, $2, $3, 'in', 'Hello')`, [newId(), a.workspaceId, chat]);
    const about = async () => (await mine(member)).filter((n) => n.conversationId === chat).map((n) => n.readAt !== null);
    await say();
    await say();
    expect(await about()).toEqual([false]);
    await as(member, (tx) => tx.insert(conversationReads).values({ workspaceId: a.workspaceId, conversationId: chat, userId: member, readAt: new Date() }));
    expect(await about()).toEqual([true]);
    await say();
    expect(await about()).toEqual([true, false]);
    expect((await mine(admin)).filter((n) => n.conversationId)).toEqual([]);
  });

  it('keep their kind and record together', async () => {
    const [lead] = await as(a.ownerId, (tx) => tx.select({ id: leads.id }).from(leads).limit(1));
    for (const [kind, leadId] of [['task_due', lead!.id], ['lead_new', null], ['message_new', lead!.id], ['other', lead!.id]] as const) {
      await expect(pg.query(`insert into notifications (id, workspace_id, user_id, kind, lead_id) values ($1, $2, $3, $4, $5)`, [newId(), a.workspaceId, member, kind, leadId]), kind).rejects.toThrow();
    }
  });
});

describe('push', () => {
  it('wakes each device of the person once, not for what is read or old, and forgets one that is gone', async () => {
    await push(); // what the tests above left
    await device(member, 'https://fcm.googleapis.com/one');
    await device(member, 'https://fcm.googleapis.com/two');
    await device(b.ownerId, 'https://fcm.googleapis.com/theirs', b);
    await addLead(a.ownerId, { ownerId: member });
    await addLead(a.ownerId, { ownerId: member });
    expect(await push()).toEqual(['https://fcm.googleapis.com/one', 'https://fcm.googleapis.com/two']);
    expect(await push()).toEqual([]);
    await addLead(a.ownerId, { ownerId: member });
    await as(member, (tx) => tx.update(notifications).set({ readAt: new Date() }).where(eq(notifications.userId, member)));
    expect(await push()).toEqual([]);
    await addLead(a.ownerId, { ownerId: member });
    await pg.query(`update notifications set created_at = now() - interval '2 hours' where pushed_at is null`);
    expect(await push()).toEqual([]);
    await addLead(a.ownerId, { ownerId: member });
    expect(await push(410)).toHaveLength(2);
    expect(await as(member, (tx) => tx.select().from(pushSubscriptions))).toEqual([]);
  });

  it('keeps devices to their person', async () => {
    await device(member, 'https://fcm.googleapis.com/mine');
    expect(await as(a.ownerId, (tx) => tx.select().from(pushSubscriptions))).toEqual([]);
    expect(await as(b.ownerId, (tx) => tx.select({ e: pushSubscriptions.endpoint }).from(pushSubscriptions), b)).toEqual([{ e: 'https://fcm.googleapis.com/theirs' }]);
    await expect(as(a.ownerId, (tx) => tx.insert(pushSubscriptions).values({ id: newId(), workspaceId: a.workspaceId, userId: member, endpoint: 'https://fcm.googleapis.com/x' }))).rejects.toThrow();
    await expect(device(member, 'http://fcm.googleapis.com/x')).rejects.toThrow();
    await pg.query(`delete from memberships where user_id = $1`, [member]);
    expect((await pg.query(`select 1 from push_subscriptions where user_id = $1`, [member])).rows).toEqual([]);
  });

  it('is signed with the key the browser was given', () => {
    const [, token, pub] = /^vapid t=(\S+), k=(\S+)$/.exec(pushAuthorization(key, 'https://web.push.apple.com/abc?x=1'))!;
    expect(pub).toBe(key.publicKey);
    const [head, claims, sig] = token!.split('.') as [string, string, string];
    const raw = Buffer.from(pub!, 'base64url');
    const publicKey = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
    expect(verify('sha256', Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'))).toBe(true);
    const c = JSON.parse(Buffer.from(claims, 'base64url').toString()) as { aud: string; exp: number; sub: string };
    expect([c.aud, c.sub]).toEqual(['https://web.push.apple.com', 'https://crm.example.com']);
    expect(c.exp - Date.now() / 1000).toBeLessThan(24 * 3600);
    expect(pushKey({ NODE_ENV: 'production' })).toBeNull();
    expect(() => pushKey({ NODE_ENV: 'production', PUSH_PRIVATE_KEY: 'short' })).toThrow();
  });
});
