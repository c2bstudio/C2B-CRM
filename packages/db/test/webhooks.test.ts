import { createHmac } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { apiKeys, contacts, leads, memberships, tasks, webhookDeliveries, webhooks } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, withoutTenant, type Db } from '../src/tenant.js';
import { isPublicAddress, postWebhook, sendWebhooks, webhookKey, webhookSecret, type WebhookPost, type WebhookResult } from '../src/webhooks.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0044: keys act as their person, events reach only their workspace, failures are retried and then stop.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, fn);
const key = webhookKey({ NODE_ENV: 'test' });

const hook = async (events: string[], w = a, url = 'https://hooks.example.com/in') => {
  const id = newId();
  await as(w, (tx) => tx.insert(webhooks).values({ id, workspaceId: w.workspaceId, url, events, createdBy: w.ownerId, createHash: Buffer.alloc(32) }));
  return id;
};
const addLead = async (w = a, over: Partial<typeof leads.$inferInsert> = {}) => {
  const id = newId();
  await as(w, (tx) => tx.insert(leads).values({ id, workspaceId: w.workspaceId, name: 'Asha', ...over }));
  return id;
};
const log = (id: string, w = a) => as(w, (tx) => tx.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, id)).orderBy(webhookDeliveries.createdAt));
const drop = (id: string, w = a) => as(w, (tx) => tx.update(webhooks).set({ deletedAt: sql`now()` }).where(eq(webhooks.id, id)));
const answer = (result: WebhookResult) => {
  const got: { url: string; headers: Record<string, string>; body: string }[] = [];
  const post: WebhookPost = async (url, headers, body) => { got.push({ url, headers, body }); return result; };
  return { got, post };
};
const role = (r: string) => pg.query(`update memberships set role = $1 where workspace_id = $2 and user_id = $3`, [r, a.workspaceId, a.ownerId]);

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'alpha');
  b = await seedWorkspaceWithOwner(db, 'beta');
  // A second owner, so the first one's role can change.
  const second = newId();
  await pg.query(`insert into users (id, email, name) values ($1, 'second@alpha.test', 'Second')`, [second]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'owner')`, [newId(), a.workspaceId, second]);
});

describe('API keys', () => {
  const add = (over: object = {}, w = a) => as(w, (tx) => tx.insert(apiKeys).values({ id: newId(), workspaceId: w.workspaceId, name: 'Zapier', prefix: 'c2ba_abcd', keyHash: newId().replaceAll('-', '').repeat(2), scopes: ['leads:read'], createdBy: w.ownerId, ...over }));
  const open = (hash: string) => withoutTenant(db, async (tx) => ((await tx.execute(sql`select * from api_key_open(${hash})`)) as unknown as { rows: Record<string, unknown>[] }).rows);

  it('act as their person with the role of now, and stop when revoked or when the person leaves', async () => {
    const hash = 'ab'.repeat(32);
    await add({ keyHash: hash });
    expect(await open(hash)).toMatchObject([{ workspace_id: a.workspaceId, user_id: a.ownerId, role: 'owner', scopes: ['leads:read'] }]);
    await role('member');
    expect(await open(hash)).toMatchObject([{ role: 'member' }]);
    // A member neither sees keys nor makes them.
    expect(await as(a, (tx) => tx.select().from(apiKeys))).toEqual([]);
    await expect(add()).rejects.toThrow();
    await role('owner');
    await as(a, (tx) => tx.update(apiKeys).set({ revokedAt: sql`now()` }).where(eq(apiKeys.keyHash, hash)));
    expect(await open(hash)).toEqual([]);
    await expect(as(a, (tx) => tx.update(apiKeys).set({ revokedAt: null }).where(eq(apiKeys.keyHash, hash)))).rejects.toThrow();

    const gone = 'cd'.repeat(32);
    await add({ keyHash: gone, createdBy: b.ownerId, workspaceId: b.workspaceId }, b);
    expect(await as(a, (tx) => tx.select().from(apiKeys).where(eq(apiKeys.keyHash, gone)))).toEqual([]);
    await pg.query(`update api_keys set created_by = $1 where key_hash = $2`, [a.ownerId, gone]); // nobody of that workspace
    expect(await open(gone)).toEqual([]);
  });

  it('end when their person leaves, and stay ended when they come back', async () => {
    const who = newId();
    const hash = 'ef'.repeat(32);
    await pg.query(`insert into users (id, email, name) values ($1, 'leaver@alpha.test', 'Leaver')`, [who]);
    const join = () => pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'admin')`, [newId(), a.workspaceId, who]);
    await join();
    await withTenant(db, { workspaceId: a.workspaceId, actorId: who }, (tx) => tx.insert(apiKeys).values({ id: newId(), workspaceId: a.workspaceId, name: 'Mine', prefix: 'c2ba_abcd', keyHash: hash, scopes: ['leads:read'], createdBy: who }));
    expect(await open(hash)).toHaveLength(1);
    await as(a, (tx) => tx.delete(memberships).where(eq(memberships.userId, who)));
    await join();
    expect(await open(hash)).toEqual([]);
  });

  it('refuse bad values and a key made in someone else’s name or workspace', async () => {
    for (const bad of [{ name: ' ' }, { name: 'x'.repeat(61) }, { scopes: [] }, { keyHash: 'plain' }, { prefix: 'c' }, { createdBy: b.ownerId }, { workspaceId: b.workspaceId }]) await expect(add(bad), JSON.stringify(bad)).rejects.toThrow();
  });
});

describe('webhooks', () => {
  it('hear only what they asked for, in their own workspace, and not about imports', async () => {
    const id = await hook(['lead.created', 'lead.status_changed']);
    const theirs = await hook(['lead.created'], b);
    const lead = await addLead();
    await addLead(a, { importRef: newId() });
    await as(a, (tx) => tx.insert(contacts).values({ id: newId(), workspaceId: a.workspaceId, name: 'Not asked for' }));
    await as(a, (tx) => tx.update(leads).set({ status: 'contacted' }).where(eq(leads.id, lead)));
    await as(a, (tx) => tx.update(leads).set({ name: 'Asha K' }).where(eq(leads.id, lead)));
    expect((await log(id)).map((d) => [d.event, (d.data as { status: string }).status])).toEqual([['lead.created', 'new'], ['lead.status_changed', 'contacted']]);
    expect(await log(theirs, b)).toEqual([]);
    expect(await log(id, b)).toEqual([]);
    await role('member');
    expect([await log(id), await as(a, (tx) => tx.select().from(webhooks))]).toEqual([[], []]);
    await role('owner');
    await Promise.all([drop(id), drop(theirs, b)]);
  });

  it('are signed so the receiver can check them, and sent once', async () => {
    const id = await hook(['lead.created']);
    const lead = await addLead();
    const { got, post } = answer({ status: 200, error: null });
    const tried = await Promise.all([sendWebhooks(db, key, post), sendWebhooks(db, key, post)]);
    expect(tried.reduce((x, y) => x + y)).toBe(1);
    expect(await sendWebhooks(db, key, post)).toBe(0);
    const [{ headers, body }] = got as [(typeof got)[number]];
    expect(JSON.parse(body)).toMatchObject({ id: headers['webhook-id'], type: 'lead.created', data: { id: lead, name: 'Asha' } });
    const secret = Buffer.from(webhookSecret(key, id, 1).slice(6), 'base64');
    expect(headers['webhook-signature']).toBe(`v1,${createHmac('sha256', secret).update(`${headers['webhook-id']}.${headers['webhook-timestamp']}.${body}`).digest('base64')}`);
    expect(webhookSecret(key, id, 2)).not.toBe(webhookSecret(key, id, 1));
    expect(await log(id)).toMatchObject([{ status: 'sent', attempts: 1, lastStatus: 200, lastError: null }]);
    await drop(id);
  });

  it('try again after a failure, give up on one after eight tries, and recover', async () => {
    const id = await hook(['lead.created']);
    await addLead();
    const down = answer({ status: 503, error: 'http' });
    for (let i = 1; i <= 8; i++) {
      expect(await sendWebhooks(db, key, down.post)).toBe(1);
      expect(await sendWebhooks(db, key, down.post)).toBe(0); // it waits first
      await pg.query(`update webhook_deliveries set next_at = now() where webhook_id = $1`, [id]);
    }
    expect(await sendWebhooks(db, key, down.post)).toBe(0);
    expect(await log(id)).toMatchObject([{ status: 'failed', attempts: 8, lastStatus: 503, lastError: 'http' }]);
    expect(new Set(down.got.map((g) => g.headers['webhook-id'])).size).toBe(1);
    await addLead();
    await sendWebhooks(db, key, answer({ status: 204, error: null }).post);
    const [now] = await as(a, (tx) => tx.select().from(webhooks).where(eq(webhooks.id, id)));
    expect(now).toMatchObject({ active: true, failingSince: null });
    await drop(id);
  });

  it('are turned off after a day of nothing but failures, with a task for their person', async () => {
    const id = await hook(['lead.created'], a, 'https://gone.example.com/x');
    await addLead();
    await addLead();
    const down = answer({ status: null, error: 'timeout' });
    await sendWebhooks(db, key, down.post);
    await pg.query(`update webhooks set failing_since = now() - interval '25 hours' where id = $1`, [id]);
    await pg.query(`update webhook_deliveries set next_at = now() where id = (select id from webhook_deliveries where webhook_id = $1 limit 1)`, [id]);
    await sendWebhooks(db, key, down.post);
    const [now] = await as(a, (tx) => tx.select().from(webhooks).where(eq(webhooks.id, id)));
    expect(now).toMatchObject({ active: false, revision: 1 });
    expect(now!.gaveUpAt).not.toBeNull();
    expect((await log(id)).map((d) => [d.status, d.lastError])).toEqual([['failed', 'turned_off'], ['failed', 'turned_off']]);
    expect(await as(a, (tx) => tx.select({ title: tasks.title, who: tasks.assigneeId }).from(tasks))).toEqual([{ title: 'Webhook turned off after a day of failures: gone.example.com', who: a.ownerId }]);
    await addLead(); // nothing is queued for one that is off
    expect(await log(id)).toHaveLength(2);
  });

  it('are not sent for a workspace that was deleted meanwhile', async () => {
    const id = await hook(['lead.created'], b);
    await addLead(b);
    const { got, post } = answer({ status: 200, error: null });
    await pg.query(`update workspaces set deleted_at = now() where id = $1`, [b.workspaceId]);
    await sendWebhooks(db, key, post);
    expect(got).toEqual([]);
    await pg.query(`update workspaces set deleted_at = null where id = $1`, [b.workspaceId]);
    await sendWebhooks(db, key, post);
    expect(got).toHaveLength(1);
    await drop(id, b);
  });

  it('take no real event made by hand, and refuse bad values', async () => {
    const id = await hook(['lead.created']);
    const put = (over: object) => as(a, (tx) => tx.insert(webhookDeliveries).values({ id: newId(), workspaceId: a.workspaceId, webhookId: id, eventId: newId(), event: 'ping', data: {}, ...over }));
    await put({});
    const elsewhere = await hook(['lead.created'], b);
    for (const bad of [{ event: 'lead.created' }, { data: [] }, { status: 'sent' }, { workspaceId: b.workspaceId }, { webhookId: elsewhere }]) await expect(put(bad), JSON.stringify(bad)).rejects.toThrow();
    for (const [url, events] of [['http://example.com', ['x']], ['https://a b', ['x']], ['https://example.com', []]] as const) await expect(hook([...events], a, url)).rejects.toThrow();
    await Promise.all([drop(id), drop(elsewhere, b)]);
  });

  it('never call an address inside a network', async () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::', '2001:db8::1', 'nonsense']) expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '2404:6800:4007::200e']) expect(isPublicAddress(ip), ip).toBe(true);
    for (const url of ['https://localhost/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'http://example.com/x', 'https://u:p@example.com/x', 'nonsense']) expect(await postWebhook(url, {}, '{}'), url).toEqual({ status: null, error: 'blocked' });
    expect(() => webhookKey({ NODE_ENV: 'production' })).toThrow();
  });
});
