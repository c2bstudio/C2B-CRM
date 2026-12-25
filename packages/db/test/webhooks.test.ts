import { createHmac } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { apiKeys, contacts, leads, memberships, tasks, webhookDeliveries, webhooks } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { asJobRunner, withTenant, withoutTenant, type Db } from '../src/tenant.js';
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

  it('never go to an address changed since, and only the call that is out says how it went', async () => {
    const id = await hook(['lead.created']);
    await addLead();
    await addLead();
    await pg.query(`update webhook_deliveries set next_at = now() + interval '1 hour' where id = (select id from webhook_deliveries where webhook_id = $1 limit 1)`, [id]);
    const { got, post } = answer({ status: 200, error: null });
    const set = (values: Partial<typeof webhooks.$inferInsert>) => as(a, (tx) => tx.update(webhooks).set(values).where(eq(webhooks.id, id)));
    const states = async () => (await log(id)).map((d) => `${d.status} ${d.lastError}`).sort();
    // The address changes while one call is out and one waits.
    await sendWebhooks(db, key, async (...call) => {
      await set({ url: 'https://new.example.com/x' });
      expect(await states()).toEqual(['failed moved', 'failed unknown']);
      return post(...call);
    });
    expect(await states()).toEqual(['failed moved', 'sent null']);
    expect(await sendWebhooks(db, key, post)).toBe(0);
    expect(got).toHaveLength(1);
    // Turned off, on and sent again while the first call is still out: its late answer is not taken for the new call's.
    await pg.query(`delete from webhook_deliveries where webhook_id = $1`, [id]);
    await addLead();
    await sendWebhooks(db, key, async () => {
      await set({ active: false });
      await set({ active: true });
      await as(a, (tx) => tx.update(webhookDeliveries).set({ status: 'pending', attempts: 0, nextAt: new Date(0), claim: null }).where(eq(webhookDeliveries.webhookId, id)));
      await sendWebhooks(db, key, answer({ status: 503, error: 'http' }).post);
      return { status: 200, error: null };
    });
    expect(await log(id)).toMatchObject([{ status: 'pending', attempts: 1, lastStatus: 503 }]);
    await drop(id);
  });

  it('that were signed with an older secret say nothing about the new one', async () => {
    const id = await hook(['lead.created']);
    const clock = async () => (await as(a, (tx) => tx.select({ at: webhooks.failingSince }).from(webhooks).where(eq(webhooks.id, id))))[0]!.at;
    for (const [failing, result] of [[null, { status: 500, error: 'http' }], [new Date(), { status: 200, error: null }]] as const) {
      await addLead();
      await sendWebhooks(db, key, async () => {
        await as(a, (tx) => tx.update(webhooks).set({ secretVersion: sql`${webhooks.secretVersion} + 1`, failingSince: failing }).where(eq(webhooks.id, id)));
        return result;
      });
      expect(await clock()).toEqual(failing);
    }
    await drop(id);
  });

  it('are signed with the old secret too while the new one is put in place', async () => {
    const id = await hook(['lead.created']);
    const set = (values: Partial<typeof webhooks.$inferInsert>) => as(a, (tx) => tx.update(webhooks).set(values).where(eq(webhooks.id, id)));
    const signed = async () => {
      await addLead();
      const { got, post } = answer({ status: 200, error: null });
      await sendWebhooks(db, key, post);
      const { headers: h, body } = got[0]!;
      const by = (v: number) => `v1,${createHmac('sha256', Buffer.from(webhookSecret(key, id, v).slice(6), 'base64')).update(`${h['webhook-id']}.${h['webhook-timestamp']}.${body}`).digest('base64')}`;
      return h['webhook-signature']!.split(' ').map((s) => [1, 2, 3].find((v) => by(v) === s));
    };
    await set({ secretVersion: 3, oldSecretVersion: 1, oldSecretUntil: new Date(Date.now() + 60_000) });
    expect(await signed()).toEqual([3, 2, 1]);
    await set({ oldSecretUntil: new Date(Date.now() - 1000) });
    expect(await signed()).toEqual([3]);
    for (const bad of [{ oldSecretVersion: null }, { oldSecretVersion: 3 }, { oldSecretUntil: null }]) await expect(set(bad)).rejects.toThrow();
    await drop(id);
  });

  it('end at a set time, however long it took to get going', async () => {
    expect(await postWebhook('https://hooks.example.com/in', {}, '{}', Date.now() - 1)).toEqual({ status: null, error: 'timeout' });
    const id = await hook(['lead.created']);
    await addLead();
    const before = Date.now();
    let until = 0;
    await sendWebhooks(db, key, async (_url, _headers, _body, end) => { until = end!; return { status: 200, error: null }; });
    expect(until).toBeGreaterThanOrEqual(before + 10_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 10_000);
    await drop(id);
  });

  it('are asked about once more right before a call', async () => {
    const id = await hook(['lead.created']);
    const job = async (query: ReturnType<typeof sql>) => ((await asJobRunner(db, (tx) => tx.execute(query))) as unknown as { rows: Record<string, string>[] }).rows;
    const take = async () => { await addLead(); return (await job(sql`select * from webhook_claim(20)`))[0]!; };
    const call = (d: Record<string, string>) => job(sql`select * from webhook_call(${d.id}::uuid, ${d.claim}::uuid)`);
    const set = (values: Partial<typeof webhooks.$inferInsert>) => as(a, (tx) => tx.update(webhooks).set(values).where(eq(webhooks.id, id)));
    const first = await take();
    await set({ secretVersion: 2 });
    expect(await call(first)).toEqual([{ url: 'https://hooks.example.com/in', secret_version: 2, old_version: null }]);
    // The hold on it must outlast the call.
    await pg.query(`update webhook_deliveries set next_at = now() + interval '15 seconds' where id = $1`, [first.id]);
    expect(await call(first)).toEqual([]);
    await pg.query(`update webhook_deliveries set next_at = now() + interval '2 minutes' where id = $1`, [first.id]);
    expect(await call({ ...first, claim: newId() })).toEqual([]);
    await pg.query(`update workspaces set deleted_at = now() where id = $1`, [a.workspaceId]);
    expect(await call(first)).toEqual([]);
    await pg.query(`update workspaces set deleted_at = null where id = $1`, [a.workspaceId]);
    await set({ url: 'https://new.example.com/x' });
    expect(await call(first)).toEqual([]);
    const second = await take();
    await set({ active: false });
    expect(await call(second)).toEqual([]);
    expect((await log(id)).map((d) => [d.status, d.lastError, d.claim, d.sentTo])).toEqual([['failed', 'moved', null, 'https://hooks.example.com/in'], ['failed', 'turned_off', null, null]]);
    await drop(id);
  });

  it('stay in the log for 30 days, counted again from when one was sent again', async () => {
    const id = await hook(['lead.created']);
    for (let i = 0; i < 3; i++) await addLead();
    const [gone, again, fresh] = await log(id);
    await pg.query(`update webhook_deliveries set created_at = now() - interval '31 days', next_at = now() - interval '31 days', status = 'failed' where id = $1`, [gone!.id]);
    await pg.query(`update webhook_deliveries set created_at = now() - interval '31 days', next_at = now() where id = $1`, [again!.id]);
    await asJobRunner(db, (tx) => tx.execute(sql`select webhook_sweep()`));
    expect((await log(id)).map((d) => d.id).sort()).toEqual([again!.id, fresh!.id].sort());
    await drop(id);
  });

  it('that are out are told to their own workspace only, also to someone who just left', async () => {
    const id = await hook(['lead.created']);
    await addLead();
    const claim = newId();
    await pg.query(`update webhook_deliveries set claim = $2, next_at = now() + interval '1 minute' where webhook_id = $1`, [id, claim]);
    const out = (webhook: string | null, claims: string | null, w = a, actorId = newId()) => withTenant(db, { workspaceId: w.workspaceId, actorId }, async (tx) =>
      ((await tx.execute(sql`select c.claim from webhook_calls_out(${webhook}::uuid, ${claims}::uuid[]) c(claim)`)) as unknown as { rows: { claim: string }[] }).rows.map((r) => r.claim));
    expect(await out(id, null)).toEqual([claim]);
    expect(await out(null, `{${claim}}`)).toEqual([claim]);
    expect([await out(null, null), await out(id, null, b), await out(null, `{${claim}}`, b)]).toEqual([[], [], []]);
    // Stopped and turned on again before anyone asked: its last call is still out.
    await pg.query('update webhooks set active = false where id = $1', [id]);
    expect(await out(null, null)).toEqual([claim]);
    await pg.query('update webhooks set active = true where id = $1', [id]);
    expect([await out(null, null), await out(null, null, b)]).toEqual([[claim], []]);
    await drop(id);
  });

  it('are held while an event for them is being saved, so one moved meanwhile cancels it', async () => {
    const id = await hook(['lead.created']);
    const held = await as(a, async (tx) => {
      await tx.insert(leads).values({ id: newId(), workspaceId: a.workspaceId, name: 'Asha' });
      return (await tx.execute(sql`select xmax::text <> '0' as held from webhooks where id = ${id}`)) as unknown as { rows: unknown[] };
    });
    expect(held.rows).toEqual([{ held: true }]);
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
    expect((await log(id)).map((d) => [d.status, d.lastError])).toEqual([['failed', 'timeout'], ['failed', 'timeout']]);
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

  it('keep their rules in the database, and out of a viewer’s hands', async () => {
    const id = await hook(['lead.created']);
    await addLead();
    const refused = (query: string, values: unknown[], code: string) => expect(pg.query(query, values), query).rejects.toMatchObject({ code });
    for (const bad of ['attempts = -1', 'last_status = 99', 'last_status = 600', "last_error = repeat('x', 61)", 'secret_version = 0', "status = 'sent'", "data = '[]'"]) {
      await refused(`update webhook_deliveries set ${bad} where webhook_id = $1`, [id], '23514');
    }
    for (const bad of ['secret_version = 0', 'revision = -1', 'old_secret_version = 1', 'gave_up_at = now()', "events = '{}'", "url = 'http://example.com'"]) {
      await refused(`update webhooks set ${bad} where id = $1`, [id], '23514');
    }
    const theirs = newId();
    await as(b, (tx) => tx.insert(apiKeys).values({ id: theirs, workspaceId: b.workspaceId, name: 'Theirs', prefix: 'c2ba_abcd', keyHash: newId().replaceAll('-', '').repeat(2), scopes: ['webhooks:write'], createdBy: b.ownerId }));
    await refused('update webhooks set api_key_id = $2 where id = $1', [id, theirs], '23503');
    await refused('update webhooks set created_by = $2 where id = $1', [id, b.ownerId], '23503');
    await refused(`insert into webhook_deliveries (id, workspace_id, webhook_id, event_id, event, data) values ($1, $2, $3, $1, 'ping', '{}')`, [newId(), b.workspaceId, id], '23503');

    await role('viewer');
    await expect(hook(['lead.created'])).rejects.toThrow();
    // It stopped with the right of the one who answers for it, and they cannot turn it on again.
    await as(a, (tx) => tx.update(webhooks).set({ active: true }).where(eq(webhooks.id, id)));
    await as(a, (tx) => tx.update(webhookDeliveries).set({ attempts: 9 }).where(eq(webhookDeliveries.webhookId, id)));
    await role('owner');
    expect(await as(a, (tx) => tx.select({ active: webhooks.active }).from(webhooks).where(eq(webhooks.id, id)))).toEqual([{ active: false }]);
    expect((await log(id)).map((d) => d.attempts)).toEqual([0]);
    await drop(id);
  });

  it('never call an address inside a network', async () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::', '2001:db8::1', 'nonsense']) expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '2404:6800:4007::200e']) expect(isPublicAddress(ip), ip).toBe(true);
    for (const url of ['https://localhost/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'http://example.com/x', 'https://u:p@example.com/x', 'nonsense']) expect(await postWebhook(url, {}, '{}'), url).toEqual({ status: null, error: 'blocked' });
    expect(() => webhookKey({ NODE_ENV: 'production' })).toThrow();
  });
});
