import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { newId, noteProviderSecrets, sendSms, smsSetup, type Db } from '@c2b/db';
import type { Consents, SmsMessage, SmsPage, SmsTemplate, WaitingSmsSender } from '@c2b/schemas';
import { testApp } from './helpers.js';

// SMS over HTTP. What the worker does is tested in packages/db/test/sms.test.ts.

let app: NestFastifyApplication;
let pg: PGlite;
let db: Db;
let ip = 0;
let owner = '';
let member = '';
let viewer = '';
let other = '';
let contact = '';
let abroad = '';
let service = '';
let advert = '';
let workspaceId = '';
const PHONE = '+919800000001';
const KEY = 'a webhook key of enough length';
const BEFORE = 'the webhook key before this one';
const PASSWORD = 'long enough pass';
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.61.0.${(++ip % 250) + 1}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@sms.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token as string;
let answer: object | null = null;
let meanwhile: (() => Promise<unknown>) | null = null;
let status = 200;
const asked: string[] = [];
const go = async (input: string | URL) => {
  const { host, pathname } = new URL(input);
  if (host !== 'control.msg91.com') throw new Error(`Asked ${host}`);
  asked.push(pathname);
  await meanwhile?.();
  return new Response(JSON.stringify(answer ?? (pathname.endsWith('/flow') ? { type: 'success', message: 'req1' } : { status: 'success', data: { template_id: `p${asked.length}` } })), { status });
};
const sender = { header: 'hostst', entityId: '1201160000000000001', seen: null };
const text = (over: object = {}) => ({ id: newId(), name: 'Order ready', kind: 'service', dltId: '1207160000000000001', body: 'Hello {#var#}, your order is ready. Host Studio', ...over });
const sms = (over: object = {}) => ({ id: newId(), to: { contactId: contact }, templateId: service, params: ['Asha'], ...over });
const report = (over: object) => call('POST', '/v1/webhooks/msg91', { key: KEY, telNum: PHONE.slice(1), ...over }, '');
const balance = async () => Number((await pg.query<{ b: string }>('select balance_paise as b from wallets w join workspaces x on x.agency_id = w.agency_id where x.id = $1', [workspaceId])).rows[0]!.b);

beforeAll(async () => {
  vi.stubEnv('MSG91_AUTH_KEY', 'k');
  vi.stubEnv('MSG91_WEBHOOK_KEY', `${KEY},${BEFORE}`);
  vi.stubGlobal('fetch', go);
  ({ app, pg, db } = await testApp());
  await noteProviderSecrets(db, { meta: [], msg91: [KEY, BEFORE] });
  owner = await signUp('host');
  other = await signUp('elsewhere');
  await pg.query('update users set email_verified_at = now()');
  const join = async (role: string) => {
    const { inviteUrl } = (await call('POST', '/v1/invitations', { email: `${role}@sms.test`, role })).json();
    return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD }, '')).json().token as string;
  };
  member = await join('member');
  viewer = await join('viewer');
  contact = (await call('POST', '/v1/contacts', { name: 'Asha', phone: PHONE })).json().id;
  abroad = (await call('POST', '/v1/contacts', { name: 'Lee', phone: '+14155550100' })).json().id;
  workspaceId = (await call('GET', '/v1/auth/me')).json().workspace.id;
  await pg.query('insert into product_operator (workspace_id) values ($1)', [(await call('GET', '/v1/auth/me', undefined, other)).json().workspace.id]);
});
beforeEach(() => { answer = null; status = 200; });
afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await app?.close(); });

it('takes a sender id, which the operator then makes ready', async () => {
  expect((await call('GET', '/v1/sms', undefined, '')).statusCode).toBe(401);
  expect((await call('GET', '/v1/features', undefined, '')).json()).toMatchObject({ sms: true });
  expect((await call('GET', '/v1/sms')).json()).toEqual({ on: true, pricePaise: 30, sender: null });
  expect((await call('PUT', '/v1/sms/sender', sender, member)).statusCode).toBe(403);
  expect((await call('PUT', '/v1/sms/sender', { ...sender, header: 'AB12' })).statusCode).toBe(400);
  expect((await call('PUT', '/v1/sms/sender', { ...sender, ready: true })).statusCode).toBe(400);
  expect((await call('PUT', '/v1/sms/sender', sender)).json().sender).toEqual({ header: 'HOSTST', entityId: sender.entityId, ready: false });
  // Someone who has not seen that one does not replace it; the same again is fine.
  expect((await call('PUT', '/v1/sms/sender', { ...sender, header: 'OTHERS' })).json().error.code).toBe('stale');
  expect((await call('PUT', '/v1/sms/sender', sender)).statusCode).toBe(200);
  expect((await call('POST', '/v1/sms/templates', text())).json().error.code).toBe('sender_not_ready');
  expect((await call('GET', '/v1/sms/senders')).statusCode).toBe(403);
  const [w] = (await call('GET', '/v1/sms/senders', undefined, other)).json<WaitingSmsSender[]>();
  expect(w).toMatchObject({ workspaceId, workspace: 'host Studio', header: 'HOSTST' });
  const ready = (token: string, header = 'HOSTST', entityId = w!.entityId) => call('POST', `/v1/sms/senders/${workspaceId}/ready`, { header, entityId }, token);
  expect((await ready(owner)).statusCode).toBe(403);
  expect((await ready(other, 'OLDONE')).statusCode).toBe(409);
  expect((await ready(other)).statusCode).toBe(204);
  expect((await call('GET', '/v1/sms')).json().sender.ready).toBe(true);
  expect((await call('GET', '/v1/sms', undefined, other)).json().sender).toBeNull();
});

it('adds approved texts', async () => {
  const t = text();
  expect((await call('POST', '/v1/sms/templates', t, member)).statusCode).toBe(403);
  expect((await call('POST', '/v1/sms/templates', { ...t, body: 'Hi {#name#}' })).statusCode).toBe(400);
  answer = { status: 'fail', hasError: true, errors: ['Sender not found'] };
  expect((await call('POST', '/v1/sms/templates', t)).json().error).toMatchObject({ code: 'sms_refused', message: expect.stringContaining('Sender not found') });
  answer = {}; status = 502;
  expect((await call('POST', '/v1/sms/templates', t)).statusCode).toBe(502);
  answer = null; status = 200;
  const made = await call('POST', '/v1/sms/templates', t);
  expect([made.statusCode, made.json<SmsTemplate>().blanks]).toEqual([201, 1]);
  expect((await call('POST', '/v1/sms/templates', t)).statusCode).toBe(200);
  expect((await call('POST', '/v1/sms/templates', { ...t, name: 'Else' })).json().error.code).toBe('id_taken');
  expect((await call('POST', '/v1/sms/templates', text())).json().error.code).toBe('dlt_id_taken');
  service = t.id;
  const ad = text({ name: 'Diwali', kind: 'promotional', dltId: '1207160000000000002', body: 'Diwali offers at Host Studio' });
  await call('POST', '/v1/sms/templates', ad);
  advert = ad.id;
  expect((await call('GET', '/v1/sms/templates', undefined, viewer)).json<SmsTemplate[]>().map((x) => x.name)).toEqual(['Diwali', 'Order ready']);
  expect((await call('GET', '/v1/sms/templates', undefined, other)).json()).toEqual([]);
});

it('sends for money that is there, once', async () => {
  const m = sms();
  expect((await call('POST', '/v1/sms/messages', m)).json().error.code).toBe('wallet_empty');
  expect((await call('GET', '/v1/sms/messages')).json<SmsPage>().items).toEqual([]);
  await pg.query('insert into wallets (agency_id, balance_paise) select agency_id, 1000 from workspaces on conflict (agency_id) do update set balance_paise = 1000');
  expect((await call('POST', '/v1/sms/messages', m, viewer)).statusCode).toBe(403);
  expect((await call('POST', '/v1/sms/messages', m, other)).statusCode).toBe(404);
  expect((await call('POST', '/v1/sms/messages', { ...m, params: ['x'.repeat(41)] })).statusCode).toBe(400);
  expect((await call('POST', '/v1/sms/messages', { ...m, params: [] })).statusCode).toBe(400);
  expect((await call('POST', '/v1/sms/messages', { ...m, to: { contactId: abroad } })).json().error.code).toBe('not_indian');
  const sent = await Promise.all([call('POST', '/v1/sms/messages', m), call('POST', '/v1/sms/messages', m)]);
  expect(sent.map((r) => r.statusCode).sort()).toEqual([200, 201]);
  expect(sent[0]!.json<SmsMessage>()).toMatchObject({ body: 'Hello Asha, your order is ready. Host Studio', parts: 1, costPaise: 30, status: 'queued', author: 'host' });
  expect(await balance()).toBe(970);
  expect((await call('POST', '/v1/sms/messages', { ...m, params: ['Lee'] })).json().error.code).toBe('id_taken');
  expect((await call('POST', '/v1/sms/messages', { ...m, templateId: advert, params: [] })).json().error.code).toBe('id_taken');
  await sendSms(db, smsSetup()!);
  expect((await report({ CRQID: m.id, status: '1', key: 'wrong' })).statusCode).toBe(403);
  expect((await report({ CRQID: m.id, status: '1' })).statusCode).toBe(200);
  expect((await call('GET', `/v1/sms/messages?contactId=${contact}`)).json<SmsPage>().items).toMatchObject([{ id: m.id, status: 'delivered', sendsAt: null }]);
  expect((await call('GET', '/v1/sms/messages', undefined, other)).json<SmsPage>().items).toEqual([]);
});

it('asks for consent before advertising, and stops after STOP', async () => {
  const ad = sms({ templateId: advert, params: [] });
  expect((await call('POST', '/v1/sms/messages', ad, member)).json().error.code).toBe('consent_needed');
  for (const phone of ['+919800000099', undefined]) expect((await call('POST', '/v1/sms/messages', { ...ad, agreed: true, phone }, member)).json().error.code).toBe('stale');
  expect((await call('POST', '/v1/sms/messages', { ...ad, agreed: true, phone: PHONE }, member)).statusCode).toBe(201);
  expect((await call('GET', `/v1/consents/contact/${contact}`)).json<Consents>().sms).toMatchObject({ state: 'in', source: 'team' });
  // With the key of before, which MSG91 may still send while it is being changed.
  expect((await report({ text: '\u0000STOP', key: BEFORE })).statusCode).toBe(200);
  expect((await call('GET', `/v1/consents/contact/${contact}`)).json<Consents>().sms).toMatchObject({ state: 'out', source: 'person' });
  expect((await call('POST', '/v1/sms/messages', sms())).json().error.code).toBe('opted_out');
  expect((await call('PUT', `/v1/consents/contact/${contact}`, { channel: 'sms', state: 'in', phone: PHONE })).json().error.code).toBe('stale');
  // They say STOP once more while that is on someone's screen.
  const { revision } = (await call('GET', `/v1/consents/contact/${contact}`)).json<Consents>().sms!;
  await report({ text: 'STOP' });
  const again = (seen: number) => call('PUT', `/v1/consents/contact/${contact}`, { channel: 'sms', state: 'in', phone: PHONE, seen });
  expect((await again(revision)).json().error.code).toBe('stale');
  expect((await again(revision + 1)).json<Consents>().sms).toMatchObject({ state: 'in', revision: revision + 2 });
  expect((await call('POST', '/v1/sms/messages', sms())).statusCode).toBe(201);
});

it('pages, keeps to the monthly limit, and deletes texts', async () => {
  const first = (await call('GET', '/v1/sms/messages?limit=2')).json<SmsPage>();
  const rest = (await call('GET', `/v1/sms/messages?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`)).json<SmsPage>();
  expect(new Set([...first.items, ...rest.items].map((m) => m.id)).size).toBe(3);
  expect(rest.nextCursor).toBeNull();
  await pg.exec('update wallets set cap_paise = 1');
  expect((await call('POST', '/v1/sms/messages', sms())).json().error.code).toBe('wallet_capped');
  expect((await call('DELETE', `/v1/sms/templates/${service}`, undefined, member)).statusCode).toBe(403);
  expect((await call('DELETE', `/v1/sms/templates/${service}`, undefined, other)).statusCode).toBe(404);
  expect((await call('DELETE', `/v1/sms/templates/${newId()}`)).statusCode).toBe(404);
  expect((await call('DELETE', `/v1/sms/templates/${service}`)).statusCode).toBe(204);
  expect((await call('POST', '/v1/sms/messages', sms())).statusCode).toBe(404);
});

it('keeps no text for a sender id that changed while it was being registered', async () => {
  meanwhile = async () => {
    meanwhile = null;
    expect((await call('PUT', '/v1/sms/sender', { ...sender, header: 'newone', seen: { header: 'HOSTST', entityId: sender.entityId } })).statusCode).toBe(200);
    await pg.query('update sms_senders set ready_at = now() where workspace_id = $1', [workspaceId]);
  };
  const t = text({ dltId: '1207160000000000009' });
  expect((await call('POST', '/v1/sms/templates', t)).json().error.code).toBe('stale');
  expect((await call('GET', '/v1/sms/templates')).json()).toEqual([]);
  expect((await call('POST', '/v1/sms/templates', t)).statusCode).toBe(201);
});
