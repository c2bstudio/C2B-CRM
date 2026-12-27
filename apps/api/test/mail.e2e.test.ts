import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { newId } from '@c2b/db';
import type { Conversation, ConversationPage, GoogleConnection, MailSettings, MessagePage, SavedReply } from '@c2b/schemas';
import { EmailService } from '../src/email/email.service.js';
import { testApp } from './helpers.js';

// The inbox's email over HTTP. What the worker does with it is tested in packages/db/test/mail.test.ts.

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
let owner = '';
let member = '';
let viewer = '';
let other = '';
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.59.0.${(++ip % 250) + 1}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const PASSWORD = 'long enough pass';
const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@mail.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token as string;
const SCOPES = { c: 'https://www.googleapis.com/auth/calendar.freebusy https://www.googleapis.com/auth/calendar.events.owned', m: 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send' };
let scope = '';
const connect = async (uses: { calendar: boolean; mail: boolean }, token = owner) => {
  const url = new URL((await call('POST', '/v1/google/start', uses, token)).json().url);
  scope = `openid email ${uses.calendar ? SCOPES.c : ''} ${uses.mail ? SCOPES.m : ''}`;
  expect(url.searchParams.get('scope')!.includes('gmail')).toBe(uses.mail);
  return call('POST', '/v1/google/finish', { code: 'c', state: url.searchParams.get('state') }, token);
};
const email = (over: object = {}) => ({ id: newId(), messageId: newId(), from: 'team', to: 'vic@new.test', subject: 'Hello', body: 'First words', ...over });
let heard: string | null = null;

beforeAll(async () => {
  for (const [k, v] of Object.entries({ GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret' })) vi.stubEnv(k, v);
  vi.stubGlobal('fetch', async (input: string) => new Response(JSON.stringify(String(input).endsWith('/token')
    ? { access_token: 'at', refresh_token: 'rt', scope, id_token: `h.${Buffer.from(JSON.stringify({ aud: 'client', email: 'me@g.test' })).toString('base64url')}.s` } : {})));
  ({ app, pg } = await testApp({ config: { EMAIL_FROM: 'crm@us.test', INBOUND_EMAIL_DOMAIN: 'in.crm.test', SES_INBOUND_TOPIC_ARN: 'arn:aws:sns:ap-south-1:123456789012:in' } }));
  owner = await signUp('host');
  other = await signUp('elsewhere');
  const join = async (role: string) => {
    const { inviteUrl } = (await call('POST', '/v1/invitations', { email: `${role}@mail.test`, role })).json();
    return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD }, '')).json().token as string;
  };
  await pg.query('update users set email_verified_at = now()');
  member = await join('member');
  viewer = await join('viewer');
});
afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await app?.close(); });

it('connects mail apart from the calendar, and lets each be turned off', async () => {
  expect((await call('POST', '/v1/google/start', { calendar: false, mail: false })).statusCode).toBe(400);
  expect((await call('PATCH', '/v1/google', { mailAll: true })).statusCode).toBe(404);
  const mine = (r: { json(): unknown }) => (r.json() as { account: GoogleConnection }).account;
  expect(mine(await connect({ calendar: false, mail: true }))).toMatchObject({ email: 'me@g.test', calendar: false, mail: true, mailAll: false, mailAt: null, reading: true });
  expect((await call('PATCH', '/v1/google', { mail: false })).json().error.code).toBe('nothing_left');
  expect((await call('PATCH', '/v1/google', { calendar: true })).statusCode).toBe(400);
  expect(mine(await connect({ calendar: true, mail: true }))).toMatchObject({ calendar: true, mail: true });
  await pg.query("update google_accounts set mail_history = '5', mail_at = now()");
  expect(mine(await call('GET', '/v1/google'))).toMatchObject({ reading: false });
  expect(mine(await call('PATCH', '/v1/google', { calendar: false, mailAll: true }))).toMatchObject({ calendar: false, mail: true, mailAll: true });
  expect((await pg.query('select mail_history from google_accounts')).rows).toEqual([{ mail_history: null }]);
  expect((await call('PATCH', '/v1/google', { mailAll: true }, viewer)).statusCode).toBe(403);
  // One box left unticked: nothing is kept.
  const url = new URL((await call('POST', '/v1/google/start', { calendar: true, mail: true }, member)).json().url);
  scope = `openid email ${SCOPES.c}`;
  expect((await call('POST', '/v1/google/finish', { code: 'c', state: url.searchParams.get('state') }, member)).json().error.code).toBe('google_scopes');
});

it('sends from the workspace’s address and from a person’s own, once', async () => {
  expect((await call('GET', '/v1/mail', undefined, '')).statusCode).toBe(401);
  expect((await call('POST', '/v1/mail', email())).json().error.code).toBe('cannot_send');
  expect((await call('POST', '/v1/mail/address', {}, member)).statusCode).toBe(403);
  // Nothing shows yet that email gets here: no address that would lose what is sent to it.
  expect((await call('GET', '/v1/mail')).json()).toMatchObject({ address: null, receiving: false, waiting: 0 });
  expect((await call('POST', '/v1/mail/address', {})).json().error.code).toBe('mail_not_ready');
  await pg.query("update mail_intake set domain = 'in.crm.test', proven_until = now() + interval '1 day'");
  const made = (await call('POST', '/v1/mail/address', {})).json() as MailSettings;
  expect(made.receiving).toBe(true);
  expect(made.address).toMatch(/^[a-z0-9]{16}@in\.crm\.test$/);
  expect(made.from).toEqual({ mine: 'me@g.test', team: made.address });
  expect((await call('POST', '/v1/mail/address', {})).json()).toEqual(made);
  expect((await call('GET', '/v1/mail', undefined, member)).json().from.mine).toBeNull();

  const contact = (await call('POST', '/v1/contacts', { id: newId(), name: 'Vic', email: 'vic@new.test' })).json() as { id: string };
  const body = email();
  const both = await Promise.all([call('POST', '/v1/mail', body, member), call('POST', '/v1/mail', body, member)]);
  expect(both.map((r) => r.statusCode).sort()).toEqual([200, 201]);
  expect(both[0]!.json()).toMatchObject({ channel: 'email', subject: 'Hello', email: 'vic@new.test', mailbox: made.address, contact: { id: contact.id, name: 'Vic' }, reply: 'yes', status: 'pending' });
  expect((await call('POST', '/v1/mail', { ...body, body: 'Other words' }, member)).statusCode).toBe(409);
  expect((await call('POST', '/v1/mail', body, other)).statusCode).toBe(409);
  expect((await call('POST', '/v1/mail', email(), viewer)).statusCode).toBe(403);
  for (const bad of [{ to: 'x' }, { subject: ' ' }, { body: '' }, { from: 'anyone' }, { workspaceId: newId() }]) expect((await call('POST', '/v1/mail', email(bad))).statusCode, JSON.stringify(bad)).toBe(400);
  expect((await call('POST', '/v1/mail', email({ fileIds: [newId()] }))).json().error.code).toBe('file_not_ready');
  expect(((await call('GET', `/v1/inbox?status=all&contactId=${contact.id}`)).json() as ConversationPage).items.map((c) => c.id)).toEqual([body.id]);

  // Begun on someone's page it goes with them, also when others have that address; not with someone who has another one.
  const lead = async (address: string) => ((await call('POST', '/v1/leads', { id: newId(), name: 'L', email: address })).json() as { id: string }).id;
  const [first, latest] = [await lead('same@new.test'), await lead('same@new.test')];
  const about = async (over: object, token = owner) => (await call('POST', '/v1/mail', email({ to: 'same@new.test', ...over }), token)).json() as Conversation & { error?: { code: string } };
  expect([(await about({ leadId: first })).lead?.id, (await about({})).lead?.id]).toEqual([first, latest]);
  for (const over of [{ leadId: newId() }, { contactId: contact.id }, { leadId: first, to: 'else@new.test' }]) expect((await about(over)).error?.code, JSON.stringify(over)).toBe('not_found');
  expect((await call('POST', '/v1/mail', email({ leadId: first, contactId: contact.id }))).statusCode).toBe(400);
  // Asked again it is the same email only for the same person.
  const again = email({ to: 'same@new.test', leadId: first });
  for (const [over, code] of [[{}, 201], [{}, 200], [{ leadId: latest }, 409], [{ leadId: undefined, contactId: contact.id }, 409], [{ leadId: undefined }, 200]] as const)
    expect((await call('POST', '/v1/mail', { ...again, ...over })).statusCode, JSON.stringify(over)).toBe(code);

  // A colleague reads it, and cannot answer from someone else's mailbox.
  const own = email({ from: 'mine', subject: 'From me' });
  expect((await call('POST', '/v1/mail', own)).json()).toMatchObject({ mailbox: 'me@g.test', reply: 'yes' });
  const seen = (await call('GET', `/v1/inbox/${own.id}`, undefined, member)).json() as Conversation;
  expect(seen.reply).toBe('not_yours');
  const answer = (token: string, over = {}) => call('POST', `/v1/inbox/${own.id}/messages`, { id: newId(), kind: 'reply', body: 'More', ...((over as { kind?: string }).kind !== 'note' && { to: own.to }), ...over }, token);
  expect((await answer(member)).json().error.code).toBe('cannot_reply');
  expect((await answer(member, { kind: 'note' })).statusCode).toBe(201);
  expect((await answer(owner)).json()).toMatchObject({ delivery: 'queued', files: [] });
  // Someone who was copied in wrote while the answer was being typed: it does not go to them unseen.
  const sent = { id: newId(), to: own.to.toUpperCase() };
  expect((await answer(owner, sent)).statusCode).toBe(201);
  await pg.query("update conversations set email = 'copied@else.test' where id = $1", [own.id]);
  for (const to of [own.to, undefined]) expect((await answer(owner, { to })).json().error.code).toBe('stale');
  expect((await answer(owner, sent)).statusCode).toBe(200);
  expect((await answer(owner, { ...sent, to: 'copied@else.test' })).json().error.code).toBe('id_taken'); // the same id, for someone else
  expect((await answer(owner, { to: 'copied@else.test' })).statusCode).toBe(201);
  await pg.query('update conversations set email = $2 where id = $1', [own.id, own.to]);
  expect((await call('GET', `/v1/inbox/${own.id}`, undefined, other)).statusCode).toBe(404);

  // A failed one can be tried again by who may send it.
  await pg.query("update messages set delivery = 'failed', error = 'No.' where id = $1", [own.messageId]);
  const retry = (token = owner, id = own.messageId) => call('POST', `/v1/inbox/${own.id}/messages/${id}/retry`, {}, token);
  expect((await retry(member)).json().error.code).toBe('cannot_reply');
  expect((await retry(viewer)).statusCode).toBe(403);
  expect((await retry(other)).statusCode).toBe(404);
  expect((await retry(owner, newId())).statusCode).toBe(404);
  expect((await retry()).json()).toMatchObject({ delivery: 'queued', error: null });
  expect((await retry()).json()).toMatchObject({ delivery: 'queued' });

  await call('DELETE', '/v1/google');
  expect(((await call('GET', `/v1/inbox/${own.id}`)).json() as Conversation).reply).toBe('gone');
});

it('sends an address twenty emails a day at most from the workspace, whoever writes them', async () => {
  const say = (to: string, token = owner) => call('POST', '/v1/mail', email({ to }), token);
  for (let n = 0; n < 20; n++) expect((await say('many@new.test', n % 2 ? owner : member)).statusCode).toBe(201);
  const over = await say('MANY@new.test');
  expect([over.statusCode, over.json().error.code]).toEqual([403, 'email_limit']);
  expect((await say('someone@new.test')).statusCode).toBe(201);
  // A row that is refused leaves no empty conversation behind.
  expect((await pg.query("select 1 from conversations where email = 'many@new.test'")).rows).toHaveLength(20);
});

it('sends files of the conversation, once they are checked', async () => {
  const mail = email();
  await call('POST', '/v1/mail', mail);
  const { rows: [who] } = await pg.query<{ workspace_id: string }>('select workspace_id from conversations where id = $1', [mail.id]);
  const file = newId();
  await pg.query("insert into files (id, workspace_id, conversation_id, name, content_type, size_bytes, status) values ($1, $2, $3, 'a.pdf', 'application/pdf', 10, 'checking')", [file, who!.workspace_id, mail.id]);
  const body = { id: newId(), kind: 'reply', body: 'With it', fileIds: [file], to: mail.to };
  const url = `/v1/inbox/${mail.id}/messages`;
  expect((await call('POST', url, body)).json().error.code).toBe('file_not_ready');
  expect((await call('POST', url, { ...body, kind: 'note' })).statusCode).toBe(400);
  await pg.query("update files set status = 'ready' where id = $1", [file]);
  expect((await call('POST', url, { ...body, fileIds: [file, file.toUpperCase()] })).statusCode).toBe(400);
  expect((await call('POST', '/v1/mail', email({ fileIds: [file, file] }))).statusCode).toBe(400);
  expect((await call('POST', url, body)).json().files).toEqual([{ id: file, name: 'a.pdf', size: 10, status: 'ready' }]);
  expect(((await call('GET', url)).json() as MessagePage).items[0]!.files).toHaveLength(1);
  expect((await call('GET', `/v1/files?entity=conversation&id=${mail.id}`, undefined, viewer)).json()).toHaveLength(1);
  expect((await call('GET', `/v1/files?entity=conversation&id=${mail.id}`, undefined, other)).statusCode).toBe(404);
  // Not one of another workspace.
  await pg.query("insert into mail_addresses (workspace_id, local) select id, 'elsewhere12345' from workspaces where name = 'elsewhere Studio'");
  expect((await call('POST', '/v1/mail', email({ fileIds: [file] }), other)).json().error.code).toBe('file_not_ready');
});

it('hears of new mail from Amazon only', async () => {
  const local = ((await call('GET', '/v1/mail')).json() as MailSettings).address!.split('@')[0]!;
  expect((await call('POST', '/v1/email/inbound', { Type: 'Notification' }, '')).statusCode).toBe(403);
  const service = app.get(EmailService);
  const spy = vi.spyOn(service, 'hear').mockImplementation(async () => heard);
  const events = async () => (await pg.query<{ key: string; payload: { local: string } }>('select key, payload from channel_events order by key')).rows;
  const say = async (receipt: object) => { heard = JSON.stringify({ mail: { timestamp: '2026-12-01T00:00:00Z' }, receipt: { action: { objectKey: 'k1' }, recipients: [`${local.toUpperCase()}@in.crm.test`, 'x@elsewhere.test'], ...receipt } }); return (await call('POST', '/v1/email/inbound', {}, '')).statusCode; };
  expect(await say({ virusVerdict: { status: 'FAIL' } })).toBe(204);
  expect(await say({ recipients: ['aaaaaaaaaaaaaaaa@in.crm.test', 7] })).toBe(204);
  heard = 'not json';
  expect((await call('POST', '/v1/email/inbound', {}, '')).statusCode).toBe(204);
  expect(await events()).toEqual([]);
  await say({});
  await say({});
  expect(await events()).toMatchObject([{ key: 'k1', payload: { local, object: 'k1', at: '2026-12-01T00:00:00.000Z' } }]);
  spy.mockRestore();
});

it('keeps saved answers for the team', async () => {
  const input = { id: newId(), name: 'Prices', body: 'From ₹5.' };
  expect((await call('POST', '/v1/saved-replies', input, member)).statusCode).toBe(201);
  expect((await call('POST', '/v1/saved-replies', input, member)).statusCode).toBe(200);
  expect((await call('POST', '/v1/saved-replies', { ...input, body: 'x' })).statusCode).toBe(409);
  expect((await call('POST', '/v1/saved-replies', { ...input, id: newId(), name: 'prices' })).json().error.code).toBe('name_taken');
  expect((await call('POST', '/v1/saved-replies', { ...input, id: newId() }, viewer)).statusCode).toBe(403);
  expect((await call('POST', '/v1/saved-replies', { ...input, name: '' })).statusCode).toBe(400);
  const change = { name: 'Price', body: 'B', expectedRevision: 0 };
  // Two at once: one wins, the other is told.
  const both = await Promise.all([change, change].map((x) => call('PATCH', `/v1/saved-replies/${input.id}`, x)));
  expect(both.map((r) => r.statusCode).toSorted()).toEqual([200, 409]);
  expect(both.find((r) => r.statusCode === 200)!.json()).toEqual({ id: input.id, name: 'Price', body: 'B', revision: 1 });
  expect(both.find((r) => r.statusCode === 409)!.json().error.code).toBe('stale');
  expect((await call('PATCH', `/v1/saved-replies/${input.id}`, { ...change, expectedRevision: 1 }, other)).statusCode).toBe(404);
  expect((await call('PATCH', `/v1/saved-replies/${input.id}`, { ...change, expectedRevision: 1 }, viewer)).statusCode).toBe(403);
  for (const bad of [{ name: ' ' }, { body: '' }, { expectedRevision: -1 }, { id: newId() }]) expect((await call('PATCH', `/v1/saved-replies/${input.id}`, { ...change, ...bad })).statusCode, JSON.stringify(bad)).toBe(400);
  expect((await call('DELETE', `/v1/saved-replies/${input.id}?expectedRevision=1`, undefined, viewer)).statusCode).toBe(403);
  // Sent again after someone changed it, it is still the one that was made.
  expect((await call('POST', '/v1/saved-replies', input, member)).json()).toMatchObject({ name: 'Price', revision: 1 });
  expect(((await call('GET', '/v1/saved-replies', undefined, viewer)).json() as SavedReply[])).toHaveLength(1);
  expect((await call('GET', '/v1/saved-replies', undefined, other)).json()).toEqual([]);
  expect((await call('DELETE', `/v1/saved-replies/${input.id}?expectedRevision=1`, undefined, other)).statusCode).toBe(404);
  expect((await call('DELETE', `/v1/saved-replies/${input.id}`)).statusCode).toBe(400);
  expect((await call('DELETE', `/v1/saved-replies/${input.id}?expectedRevision=0`)).statusCode).toBe(409);
  expect((await call('DELETE', `/v1/saved-replies/${input.id}?expectedRevision=1`)).statusCode).toBe(204);
  // Gone for everyone, its name is free, and sending it again does not bring it back.
  expect((await call('GET', '/v1/saved-replies')).json()).toEqual([]);
  expect((await call('PATCH', `/v1/saved-replies/${input.id}`, { ...change, expectedRevision: 2 })).statusCode).toBe(404);
  expect((await call('DELETE', `/v1/saved-replies/${input.id}?expectedRevision=2`)).statusCode).toBe(404);
  expect((await call('POST', '/v1/saved-replies', input, member)).json().error.code).toBe('deleted');
  expect((await call('POST', '/v1/saved-replies', { ...input, id: newId(), name: 'Price' })).statusCode).toBe(201);
});
