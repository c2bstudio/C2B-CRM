import { createHmac } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { credentialsKey, newId, readWhatsapp, sendWhatsapp, type Db } from '@c2b/db';
import type { Consents, Conversation, ConversationPage, MessagePage, NotificationList, WhatsappSettings, WhatsappTemplate } from '@c2b/schemas';
import { testApp } from './helpers.js';

// WhatsApp over HTTP. What the worker does is tested in packages/db/test/whatsapp.test.ts.

let app: NestFastifyApplication;
let pg: PGlite;
let db: Db;
let ip = 0;
let owner = '';
let member = '';
let viewer = '';
let other = '';
let contact = '';
let lead = '';
const PHONE = '+919800000001';
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.60.0.${(++ip % 250) + 1}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const PASSWORD = 'long enough pass';
const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@wa.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token as string;
const hook = (body: object, secret = 'app-secret') => {
  const payload = JSON.stringify(body);
  return app.inject({ method: 'POST', url: '/v1/webhooks/whatsapp', payload, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}` } });
};
const message = (id: string, body: string, from = PHONE.slice(1)) => ({ entry: [{ id: '2000001', changes: [{ field: 'messages', value: { metadata: { phone_number_id: '1000001' }, contacts: [{ wa_id: from, profile: { name: 'Asha R' } }], messages: [{ id, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body } }] } }] }] });
let trouble: Response | null = null;
const asked: string[] = [];
const go = async (input: string | URL, init: RequestInit = {}) => {
  const path = new URL(input).pathname.replace('/v27.0/', '');
  asked.push(`${init.method} ${path}`);
  if (trouble) return trouble.clone();
  const answer: Record<string, object> = {
    'oauth/access_token': { access_token: 'tok' },
    '2000001/phone_numbers': { data: [{ id: '1000001', display_phone_number: '+91 98765 43210', verified_name: 'Host Studio' }] },
    '2000001/message_templates': { id: String(asked.length + 100), status: 'PENDING', category: 'UTILITY' },
    '1000001/messages': { messages: [{ id: `out${asked.length}` }] },
  };
  return new Response(JSON.stringify(answer[path] ?? { success: true }));
};
const code = { code: 'c', wabaId: '2000001', numberId: '1000001' };
const template = { name: 'order_ready', language: 'en', category: 'utility', body: 'Hello {{1}}, your order is ready.', footer: 'Host Studio', examples: ['Asha'] };
let templateId = '';
const send = (over: object = {}) => ({ id: newId(), messageId: newId(), to: { contactId: contact }, templateId, params: ['Asha'], ...over });

beforeAll(async () => {
  for (const [k, v] of Object.entries({ META_APP_ID: '1', META_APP_SECRET: 'app-secret', WHATSAPP_CONFIG_ID: '9', WHATSAPP_VERIFY_TOKEN: 'verify-me' })) vi.stubEnv(k, v);
  vi.stubGlobal('fetch', go);
  ({ app, pg, db } = await testApp());
  owner = await signUp('host');
  other = await signUp('elsewhere');
  const join = async (role: string) => {
    const { inviteUrl } = (await call('POST', '/v1/invitations', { email: `${role}@wa.test`, role })).json();
    return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD }, '')).json().token as string;
  };
  await pg.query('update users set email_verified_at = now()');
  member = await join('member');
  viewer = await join('viewer');
  contact = (await call('POST', '/v1/contacts', { name: 'Asha', phone: PHONE })).json().id;
  lead = (await call('POST', '/v1/leads', { id: newId(), name: 'Lee', phone: '+14155550100' })).json().id;
});
beforeEach(() => { trouble = null; });
afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await app?.close(); });

it('connects a number: owners and admins only, one workspace each', async () => {
  expect((await call('GET', '/v1/whatsapp', undefined, '')).statusCode).toBe(401);
  expect((await call('GET', '/v1/features')).json()).toMatchObject({ whatsapp: true });
  expect((await call('GET', '/v1/whatsapp')).json()).toEqual({ signUp: { appId: '1', configId: '9' }, account: null });
  expect((await call('POST', '/v1/whatsapp', code, member)).statusCode).toBe(403);
  expect((await call('POST', '/v1/whatsapp', { ...code, wabaId: '../me' })).statusCode).toBe(400);
  expect((await call('POST', '/v1/whatsapp', { ...code, numberId: '1000009' })).json().error.code).toBe('whatsapp_code');
  trouble = new Response('oops', { status: 502 });
  expect((await call('POST', '/v1/whatsapp', code)).json().error.code).toBe('whatsapp_unreachable');
  trouble = null;
  const made = await call('POST', '/v1/whatsapp', code);
  expect(made.json() as WhatsappSettings).toMatchObject({ account: { phone: '+919876543210', name: 'Host Studio', broken: false, syncedAt: null } });
  expect(made.body).not.toContain('tok"');
  expect((await call('POST', '/v1/whatsapp', code, other)).json().error.code).toBe('number_taken');
  expect((await call('GET', '/v1/whatsapp', undefined, other)).json().account).toBeNull();
});

it('sends a template to Meta to be approved, and deletes it there', async () => {
  const make = (over: object = {}, token = owner) => call('POST', '/v1/whatsapp/templates', { ...template, ...over }, token);
  expect((await make({}, member)).statusCode).toBe(403);
  for (const bad of [{ name: 'Order Ready' }, { body: 'Hello {{2}}, hi.' }, { examples: [] }, { body: '{{1}} is ready.' }, { language: 'xx' }, { category: 'authentication' }, { extra: 1 }, { body: 'Hi {{name}}, there', examples: [] }]) expect((await make(bad)).statusCode).toBe(400);
  const made = await make();
  expect(made.statusCode).toBe(201);
  expect(made.json() as WhatsappTemplate).toMatchObject({ name: 'order_ready', status: 'pending', params: ['1'], usable: true });
  templateId = made.json().id;
  expect((await make()).json().error.code).toBe('name_taken');
  trouble = new Response(JSON.stringify({ error: { code: 100, error_user_msg: 'Too many blanks' } }), { status: 400 });
  expect((await make({ name: 'other' })).json().error).toMatchObject({ code: 'whatsapp_refused', message: expect.stringContaining('Too many blanks') });
  trouble = null;
  const second = (await make({ name: 'other' })).json().id;
  expect((await call('DELETE', `/v1/whatsapp/templates/${second}`, undefined, other)).statusCode).toBe(404);
  expect((await call('DELETE', `/v1/whatsapp/templates/${second}`, undefined, member)).statusCode).toBe(403);
  expect((await call('DELETE', `/v1/whatsapp/templates/${second}`)).statusCode).toBe(204);
  expect(asked.at(-1)).toBe('DELETE 2000001/message_templates');
  expect((await call('GET', '/v1/whatsapp/templates?again=true', undefined, viewer)).json()).toHaveLength(1);
  expect((await call('GET', '/v1/whatsapp/templates', undefined, other)).json()).toEqual([]);
});

it('sends a template only with consent, and once', async () => {
  const post = (body: object, token = owner) => call('POST', '/v1/whatsapp/messages', body, token);
  expect((await post(send({ agreed: true }))).json().error.code).toBe('template_not_ready');
  await pg.query("update whatsapp_templates set status = 'approved'");
  expect((await post(send(), viewer)).statusCode).toBe(403);
  expect((await post(send(), other)).statusCode).toBe(404);
  expect((await post(send({ to: { contactId: contact, leadId: lead } }))).statusCode).toBe(400);
  expect((await post(send({ params: [] }))).statusCode).toBe(400);
  expect((await post(send())).json().error.code).toBe('consent_needed');
  const first = send({ agreed: true });
  const [x, y] = await Promise.all([post(first, member), post(first, member)]);
  expect([x.statusCode, y.statusCode].toSorted()).toEqual([200, 201]);
  const c = x.json() as Conversation;
  expect(c).toMatchObject({ id: first.id, channel: 'whatsapp', phone: PHONE, reply: 'late', status: 'pending', contact: { id: contact }, preview: 'Hello Asha, your order is ready. Host Studio' });
  expect((await post({ ...first, params: ['Else'] }, member)).json().error.code).toBe('id_taken');
  // The second one goes into the same conversation.
  expect((await post(send())).json().id).toBe(c.id);
  expect(((await call('GET', `/v1/inbox/${c.id}/messages`)).json() as MessagePage).items).toHaveLength(2);
  expect((await call('GET', `/v1/consents/contact/${contact}`)).json() as Consents).toMatchObject({ phone: PHONE, whatsapp: { state: 'in', source: 'team' }, sms: null });
  // Free text has to wait for them.
  expect((await call('POST', `/v1/inbox/${c.id}/messages`, { id: newId(), kind: 'reply', body: 'Hi' })).json().error).toMatchObject({ code: 'cannot_reply', message: expect.stringContaining('24 hours') });
  expect((await call('POST', `/v1/inbox/${c.id}/messages`, { id: newId(), kind: 'note', body: 'Asked them' })).statusCode).toBe(201);
  const setup = { key: credentialsKey()!, storage: null, go: go as typeof fetch };
  await sendWhatsapp(db, setup);
  expect(((await call('GET', `/v1/inbox/${c.id}/messages`)).json() as MessagePage).items.map((m) => m.delivery)).toContain('sent');
});

it('takes what Meta tells, with its signature only, and lets the team answer', async () => {
  expect((await app.inject({ url: '/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=4711' })).body).toBe('4711');
  expect((await app.inject({ url: '/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=4711' })).statusCode).toBe(403);
  expect((await hook(message('in1', 'Hello'), 'wrong')).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: '/v1/webhooks/whatsapp', payload: message('in1', 'Hello') })).statusCode).toBe(403);
  expect((await hook({ entry: 'nonsense' })).statusCode).toBe(200);
  for (let i = 0; i < 2; i++) expect((await hook(message('in1', 'Hello'))).statusCode).toBe(200);
  expect((await hook(message('in2', 'Who are you?', '4915550100200'))).statusCode).toBe(200);
  const setup = { key: credentialsKey()!, storage: null, go: go as typeof fetch };
  expect(await readWhatsapp(db, setup)).toBe(2);
  const { items } = (await call('GET', '/v1/inbox?status=open')).json() as ConversationPage;
  const stranger = items.find((c) => c.phone === '+4915550100200')!;
  // The worker made this one, so its id is not one of ours: it opens all the same.
  expect((await call('GET', `/v1/inbox/${stranger.id}`)).json()).toMatchObject({ name: 'Asha R', contact: null, reply: 'yes', answerUntil: expect.any(String) });
  const [last] = ((await call('GET', `/v1/inbox/${stranger.id}/messages`)).json() as MessagePage).items;
  expect((await call('POST', `/v1/inbox/${stranger.id}/read`, { messageId: last!.id })).statusCode).toBe(204);
  expect((await call('GET', `/v1/inbox/${stranger.id}`, undefined, other)).statusCode).toBe(404);
  const answer = (over: object) => call('POST', `/v1/inbox/${stranger.id}/messages`, { id: newId(), kind: 'reply', body: 'We build sites', ...over });
  expect((await answer({})).json()).toMatchObject({ delivery: 'queued' });
  expect((await answer({ body: 'x'.repeat(4097) })).json().error.code).toBe('too_long');
  expect((await answer({ fileIds: [newId(), newId()] })).json().error.code).toBe('one_file');
  // A lead made from it is linked at once.
  expect((await call('POST', '/v1/leads', { id: stranger.id, name: 'Asha R', phone: stranger.phone })).statusCode).toBe(201);
  expect((await call('GET', `/v1/inbox/${stranger.id}`)).json().lead).toEqual({ id: stranger.id, name: 'Asha R' });
  expect(((await call('GET', '/v1/notifications')).json() as NotificationList).items.some((n) => n.kind === 'message_new')).toBe(true);
});

it('keeps to what people said about messages', async () => {
  const url = `/v1/consents/contact/${contact}`;
  expect((await call('PUT', url, { channel: 'whatsapp', state: 'out' }, viewer)).statusCode).toBe(403);
  expect((await call('PUT', url, { channel: 'whatsapp', state: 'out' }, other)).statusCode).toBe(404);
  expect((await call('PUT', url, { channel: 'fax', state: 'out' })).statusCode).toBe(400);
  expect((await call('GET', `/v1/consents/company/${contact}`)).statusCode).toBe(400);
  expect((await call('PUT', url, { channel: 'whatsapp', state: 'out' }, member)).json()).toMatchObject({ whatsapp: { state: 'out', source: 'team' } });
  expect((await call('POST', '/v1/whatsapp/messages', send({ agreed: true }))).json().error.code).toBe('opted_out');
  expect((await call('PUT', url, { channel: 'whatsapp', state: 'in' })).json()).toMatchObject({ whatsapp: { state: 'in' } });
  const bare = (await call('POST', '/v1/contacts', { name: 'No phone' })).json().id;
  expect((await call('GET', `/v1/consents/contact/${bare}`)).json()).toEqual({ phone: null, whatsapp: null, sms: null });
  expect((await call('PUT', `/v1/consents/contact/${bare}`, { channel: 'sms', state: 'in' })).json().error.code).toBe('no_phone');
  expect((await call('POST', '/v1/whatsapp/messages', send({ to: { leadId: lead }, agreed: true }))).statusCode).toBe(201);
});

it('disconnects', async () => {
  expect((await call('DELETE', '/v1/whatsapp', undefined, member)).statusCode).toBe(403);
  expect((await call('DELETE', '/v1/whatsapp')).statusCode).toBe(204);
  expect(asked.at(-1)).toBe('DELETE 2000001/subscribed_apps');
  expect((await call('GET', '/v1/whatsapp')).json().account).toBeNull();
  const { items } = (await call('GET', '/v1/inbox?status=all')).json() as ConversationPage;
  expect(items.every((c) => c.reply === 'gone')).toBe(true);
  expect((await call('POST', '/v1/whatsapp/messages', send())).json().error.code).toBe('whatsapp_off');
});
