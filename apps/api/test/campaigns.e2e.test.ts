import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { newId, runCampaigns, sql, withTenant, type Db } from '@c2b/db';
import type { Campaign, CampaignPage } from '@c2b/schemas';
import { testApp } from './helpers.js';

// Campaigns over HTTP. How the worker sends is tested in packages/db/test/campaigns.test.ts.

let app: NestFastifyApplication;
let pg: PGlite;
let db: Db;
let ip = 0;
let owner = '';
let member = '';
let viewer = '';
let other = '';
let segmentId = '';
const PASSWORD = 'long enough pass';
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.62.0.${(++ip % 250) + 1}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@camp.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token as string;
const mail = { channel: 'email', waitDays: 0, subject: 'Hello {first_name}', body: 'News' };
const input = (over: object = {}) => ({ id: newId(), name: 'October news', segmentId, steps: [mail, { ...mail, waitDays: 3 }], ...over });
const make = async (over: object = {}) => (await call('POST', '/v1/campaigns', input(over))).json() as Campaign;
const act = (c: Campaign, action: string, over: object = {}, token = owner) => call('POST', `/v1/campaigns/${c.id}/status`, { action, expectedRevision: c.revision, ...over }, token);
const send = () => runCampaigns(db, { email: true, sms: null });

beforeAll(async () => {
  ({ app, pg, db } = await testApp({ config: { EMAIL_FROM: 'crm@camp.test' } }));
  owner = await signUp('host');
  other = await signUp('elsewhere');
  await pg.query('update users set email_verified_at = now()');
  const join = async (role: string) => {
    const { inviteUrl } = (await call('POST', '/v1/invitations', { email: `${role}@camp.test`, role })).json();
    return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD }, '')).json().token as string;
  };
  member = await join('member');
  viewer = await join('viewer');
  await call('POST', '/v1/contacts', { name: 'Asha Rao', email: 'asha@people.test', source: 'expo' });
  await call('POST', '/v1/contacts', { name: 'Bina', phone: '+919800000002', source: 'expo' });
  segmentId = (await call('POST', '/v1/segments', { id: newId(), name: 'Expo', rules: { match: 'all', conditions: [{ kind: 'source', op: 'is', value: 'expo' }] } })).json().id;
});
afterAll(async () => { await app?.close(); });

it('saves a draft, once, and only what fits', async () => {
  const body = input();
  expect((await call('POST', '/v1/campaigns', body, '')).statusCode).toBe(401);
  expect((await call('POST', '/v1/campaigns', body, member)).statusCode).toBe(403);
  for (const bad of [{ steps: [] }, { steps: [{ ...mail, waitDays: 1 }] }, { steps: [{ ...mail, subject: 'a\nb' }] }, { steps: Array(11).fill(mail) }, { name: ' ' }, { status: 'running' }]) expect((await call('POST', '/v1/campaigns', input(bad))).statusCode).toBe(400);
  // Another workspace's segment is not there.
  expect((await call('POST', '/v1/campaigns', body, other)).statusCode).toBe(404);
  expect((await call('POST', '/v1/campaigns', input({ segmentId: newId() }))).statusCode).toBe(404);
  const made = await call('POST', '/v1/campaigns', body);
  expect(made.statusCode).toBe(201);
  expect(made.json()).toMatchObject({ status: 'draft', length: 2, people: 0, startsAt: null, segment: { name: 'Expo', deleted: false }, now: { active: 0 }, report: [{ sent: 0 }, { sent: 0 }] });
  expect((await call('POST', '/v1/campaigns', body)).statusCode).toBe(200);
  expect((await call('POST', '/v1/campaigns', { ...body, name: 'Else' })).json().error.code).toBe('id_taken');
});

it('changes a draft, but not over someone else, and not from outside', async () => {
  const c = await make();
  const change = { name: 'New', segmentId, steps: [mail], expectedRevision: 0 };
  for (const [method, url, body] of [['GET', '', undefined], ['PATCH', '', change], ['DELETE', '?expectedRevision=0', undefined], ['POST', '/status', { action: 'start', expectedRevision: 0 }]] as const) {
    expect((await call(method, `/v1/campaigns/${c.id}${url}`, body, other)).statusCode).toBe(404);
    if (method !== 'GET') expect((await call(method, `/v1/campaigns/${c.id}${url}`, body, viewer)).statusCode).toBe(403);
  }
  expect((await call('PATCH', `/v1/campaigns/${c.id}`, change)).json()).toMatchObject({ name: 'New', length: 1, revision: 1 });
  expect((await call('PATCH', `/v1/campaigns/${c.id}`, change)).json().error.code).toBe('stale');
  expect((await call('DELETE', `/v1/campaigns/${c.id}`)).statusCode).toBe(400);
  expect((await call('DELETE', `/v1/campaigns/${c.id}?expectedRevision=0`)).json().error.code).toBe('stale');
  expect((await call('DELETE', `/v1/campaigns/${c.id}?expectedRevision=1`)).statusCode).toBe(204);
  expect((await call('GET', `/v1/campaigns/${c.id}`)).statusCode).toBe(404);
});

it('schedules, takes back, sends, pauses, resumes and stops', async () => {
  let c = await make();
  const go = async (action: string, over: object = {}) => { const r = await act(c, action, over); expect(r.statusCode).toBe(200); c = r.json(); };
  await go('start', { startsAt: new Date(Date.now() + 86_400_000).toISOString() });
  expect(c.status).toBe('scheduled');
  expect((await call('DELETE', `/v1/segments/${segmentId}?expectedRevision=0`)).json().error.code).toBe('segment_in_use');
  expect((await call('PATCH', `/v1/campaigns/${c.id}`, { name: 'X', segmentId, steps: [mail], expectedRevision: c.revision })).json().error.code).toBe('campaign_not_draft');
  await go('draft');
  expect(c).toMatchObject({ status: 'draft', startsAt: null });
  await go('start');
  await send();
  c = (await call('GET', `/v1/campaigns/${c.id}`, undefined, viewer)).json();
  expect(c).toMatchObject({ status: 'running', people: 2, now: { active: 2 }, report: [{ waiting: 1, sent: 0, skipped: { no_address: 1 } }, { waiting: 0 }] });
  expect((await call('DELETE', `/v1/campaigns/${c.id}?expectedRevision=${c.revision}`)).json().error.code).toBe('campaign_state');
  await go('pause');
  expect(c).toMatchObject({ status: 'paused', pauseReason: 'person' });
  expect((await act(c, 'pause')).json().error.code).toBe('campaign_state');
  await go('resume');
  await go('stop');
  expect(c.status).toBe('stopped');
  expect(await send()).toBe(0);
  expect((await call('DELETE', `/v1/campaigns/${c.id}?expectedRevision=${c.revision}`)).statusCode).toBe(204);
});

it('refuses to start what could not be sent', async () => {
  const start = async (steps: object[]) => (await act(await make({ steps }), 'start')).json().error?.code;
  expect(await start([{ channel: 'sms', waitDays: 0, templateId: newId(), params: [] }])).toBe('sms_off');
  expect(await start([{ channel: 'whatsapp', waitDays: 0, templateId: newId(), params: [] }])).toBe('template_gone');
  expect((await act(await make(), 'start', { startsAt: '2099-01-01T00:00:00Z' })).statusCode).toBe(400);
  // Two people press Start at the same moment.
  const c = await make();
  expect((await Promise.all([act(c, 'start'), act(c, 'start')])).map((r) => r.statusCode).sort()).toEqual([200, 409]);
});

it('lets only those who run campaigns send again what a stop held back', async () => {
  const c = await make({ steps: [mail] });
  const [conversation, message] = [newId(), newId()];
  const ws = (await pg.query<{ w: string }>('select workspace_id as w from campaigns where id = $1', [c.id])).rows[0]!.w;
  await pg.query(`insert into conversations (id, workspace_id, channel, phone, status, answer_until) values ($1, $2, 'whatsapp', '+919800000071', 'pending', now() + interval '1 hour')`, [conversation, ws]);
  await pg.query(`insert into messages (id, workspace_id, conversation_id, direction, body, delivery, error) values ($1, $2, $3, 'out', 'Hello', 'failed', 'Its campaign was stopped, or the contact was deleted.')`, [message, ws, conversation]);
  await pg.query(`insert into campaign_sends (id, workspace_id, campaign_id, contact_id, step, address, message_id) select gen_random_uuid(), $1, $2, id, 0, '+919800000071', $3 from contacts where workspace_id = $1 limit 1`, [ws, c.id, message]);
  await pg.query("update campaigns set status = 'stopped', starts_at = now(), started_at = now(), finished_at = now() where id = $1", [c.id]);
  const again = (token?: string) => call('POST', `/v1/inbox/${conversation}/messages/${message}/retry`, undefined, token);
  expect((await again(member)).statusCode).toBe(403);
  // The database does not take it from a member either, and a refused retry leaves no mark.
  const { rows: [m] } = await pg.query<{ id: string }>("select user_id as id from memberships where workspace_id = $1 and role = 'member'", [ws]);
  await withTenant(db, { workspaceId: ws, actorId: m!.id }, (tx) => tx.execute(sql`select campaign_again(${message}::uuid)`));
  const marked = async () => (await pg.query<{ again: boolean }>('select again from campaign_sends where message_id = $1', [message])).rows[0]!.again;
  expect(await marked()).toBe(false);
  // No number is connected here, which is the next thing an owner hears.
  expect((await again()).json().error.code).toBe('cannot_reply');
  // One that waits already is no retry: the stop still counts for it.
  await pg.query("update messages set delivery = 'queued', error = null where id = $1", [message]);
  expect((await again()).statusCode).toBe(200);
  expect(await marked()).toBe(false);
});

it('goes on after a pause when only what is queued is left, whatever became of its texts', async () => {
  const c = await make({ steps: [mail] });
  await act(c, 'start');
  for (let i = 0; i < 20 && !(await pg.query(`select from campaign_people where campaign_id = $1 and state = 'done'`, [c.id])).rows.length; i++) await send();
  const step = { channel: 'whatsapp', waitDays: 0, templateId: newId(), params: [] };
  await pg.query('update campaigns set steps = $2 where id = $1', [c.id, JSON.stringify([step])]);
  const now = async () => (await call('GET', `/v1/campaigns/${c.id}`)).json() as Campaign;
  expect((await act(await now(), 'pause')).statusCode).toBe(200);
  expect((await act(await now(), 'resume')).statusCode).toBe(200);
  // Someone still has to get it.
  await act(await now(), 'pause');
  await pg.query(`update campaign_people set state = 'active', step = 0 where campaign_id = $1`, [c.id]);
  expect((await act(await now(), 'resume')).json().error.code).toBe('template_gone');
  await act(await now(), 'stop');
});

it('tells the owners in the bell when the worker had to pause', async () => {
  const c = await make();
  await act(c, 'start');
  await runCampaigns(db, { email: false, sms: null });
  for (let i = 0; i < 6; i++) await runCampaigns(db, { email: false, sms: null });
  expect((await call('GET', `/v1/campaigns/${c.id}`)).json()).toMatchObject({ status: 'paused', pauseReason: 'channel' });
  expect((await call('GET', '/v1/notifications?all=1')).json().items).toContainEqual(expect.objectContaining({ kind: 'campaign_paused' }));
});

it('lists them page by page, and keeps workspaces apart', async () => {
  const first = (await call('GET', '/v1/campaigns?limit=2', undefined, viewer)).json() as CampaignPage;
  expect(first.items).toHaveLength(2);
  const second = (await call('GET', `/v1/campaigns?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`)).json() as CampaignPage;
  expect(second.items.length).toBeGreaterThan(0);
  expect(new Set([...first.items, ...second.items].map((c) => c.id)).size).toBe(first.items.length + second.items.length);
  expect((await call('GET', '/v1/campaigns', undefined, other)).json()).toEqual({ items: [], nextCursor: null });
  expect((await call('GET', '/v1/campaigns?limit=101')).statusCode).toBe(400);
});
