import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import type { ConversationPage, Me, NotificationList, ProductMetrics, SupportChat } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, body?: object, token?: string) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.46.0.${++ip}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
let us = '';
let asker = '';
const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@support.test`, password: 'long enough pass', workspaceName: `${name} Studio` })).json().token as string;
const chat = async (token = asker) => (await call('GET', '/v1/support', undefined, token)).json().chat as SupportChat | null;
const write = (body: string, id = newId(), token = asker) => call('POST', '/v1/support/messages', { id, body }, token);

beforeAll(async () => {
  ({ app, pg } = await testApp());
  us = await signUp('operator');
  asker = await signUp('asker');
});
afterAll(() => app?.close());

it('says so when nobody answers here', async () => {
  expect(await chat()).toBeNull();
  expect((await write('Hello')).statusCode).toBe(404);
  expect((await call('POST', '/v1/support/rating', { rating: 'good' }, asker)).statusCode).toBe(404);
  expect((await call('GET', '/v1/product-metrics', undefined, us)).statusCode).toBe(403);
});

it('carries a question to our inbox with the workspace on it, and the answer back', async () => {
  const me = async (token: string) => (await call('GET', '/v1/auth/me', undefined, token)).json() as Me;
  await pg.query('insert into product_operator (workspace_id) values ($1)', [(await me(us)).workspace.id]);
  expect((await call('PUT', '/v1/inbox/chat-widget', { enabled: true, greeting: 'Hi', assign: 'nobody', expectedRevision: null }, us)).statusCode).toBe(200);
  expect([(await me(us)).operator, (await me(asker)).operator]).toEqual([true, false]);
  expect(await chat()).toMatchObject({ businessName: 'operator Studio', started: false, online: false, replyWithinHours: 24 });

  // A first message with an id that is used elsewhere is refused, and leaves no empty conversation behind.
  const used = newId();
  const widget = (await pg.query<{ id: string; workspace_id: string }>('select id, workspace_id from chat_widgets')).rows[0]!;
  await pg.query(`insert into conversations (id, workspace_id, channel, widget_id, token_hash) values ($1, $2, 'chat', $3, sha256('x'))`, [used, widget.workspace_id, widget.id]);
  await pg.query(`insert into messages (id, workspace_id, conversation_id, direction, body) values ($1, $2, $1, 'in', 'Taken')`, [used, widget.workspace_id]);
  expect((await write('Mine', used)).statusCode).toBe(409);
  expect(await chat()).toMatchObject({ started: false });
  await pg.query('delete from messages where id = $1', [used]);
  await pg.query('delete from conversations where id = $1', [used]);

  const id = newId();
  for (let i = 0; i < 2; i++) expect((await write('How do I add a lead?', id)).statusCode).toBe(204);
  expect((await write('Something else', id)).statusCode).toBe(409);
  const { items } = (await call('GET', '/v1/inbox', undefined, us)).json() as ConversationPage;
  expect(items).toMatchObject([{ customerWorkspace: 'asker Studio', name: 'asker', email: 'asker@support.test', preview: 'How do I add a lead?', rating: null }]);
  expect((await call('POST', '/v1/support/rating', { rating: 'good' }, asker)).statusCode).toBe(404);

  expect((await call('POST', `/v1/inbox/${items[0]!.id}/messages`, { id: newId(), kind: 'reply', body: 'Press Add' }, us)).statusCode).toBe(201);
  expect(await chat()).toMatchObject({ started: true, messages: [{ mine: true }, { mine: false, author: 'operator', body: 'Press Add' }] });
  expect(((await call('GET', '/v1/notifications?all=1', undefined, asker)).json() as NotificationList)).toMatchObject({ unread: 1, items: [{ kind: 'support_reply' }] });
  // Off again: refused, and not kept.
  await pg.query('update chat_widgets set enabled = false');
  expect((await call('POST', '/v1/support/rating', { rating: 'bad' }, asker)).statusCode).toBe(404);
  expect((await pg.query('select 1 from conversations where rating is not null')).rows).toEqual([]);
  await pg.query('update chat_widgets set enabled = true');
  expect((await call('POST', '/v1/support/rating', { rating: 'good' }, asker)).statusCode).toBe(204);
  expect(((await call('GET', '/v1/inbox', undefined, us)).json() as ConversationPage).items[0]!.rating).toBe('good');
});

it('checks what is sent and who asks', async () => {
  for (const body of [{ id: newId(), body: ' ' }, { id: 'x', body: 'Hi' }, { id: newId(), body: 'Hi', name: 'Someone else' }]) {
    expect((await call('POST', '/v1/support/messages', body, asker)).statusCode).toBe(400);
  }
  expect((await call('POST', '/v1/support/rating', { rating: 'great' }, asker)).statusCode).toBe(400);
  for (const path of ['/v1/support', '/v1/support/events', '/v1/product-metrics']) expect((await call('GET', path)).statusCode, path).toBe(401);
});

it('shows metrics to us only', async () => {
  expect((await call('GET', '/v1/product-metrics', undefined, asker)).statusCode).toBe(403);
  const m = (await call('GET', '/v1/product-metrics', undefined, us)).json() as ProductMetrics;
  expect(m).toMatchObject({ workspaces: 1, latest: [{ name: 'asker Studio', people: 1, activated: false }] });
  expect(m.weeks).toHaveLength(12);
});
