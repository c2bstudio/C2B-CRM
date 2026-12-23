import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NotificationList } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.45.0.${++ip}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const PASSWORD = 'long enough pass';
let owner = '';
let viewer = '';

beforeAll(async () => {
  ({ app, pg } = await testApp());
  owner = (await call('POST', '/v1/auth/sign-up', { name: 'Ravi', email: 'ravi@push.test', password: PASSWORD, workspaceName: 'Ravi Studio' })).json().token;
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'viewer@push.test', role: 'viewer' }, owner)).json();
  viewer = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'Viewer', password: PASSWORD })).json().token;
});
afterAll(() => app?.close());

describe('push', () => {
  const at = (n: number | string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}` });
  const count = async () => Number((await pg.query<{ n: string }>('select count(*) as n from push_subscriptions')).rows[0]!.n);

  it('turns on and off for one’s own devices, ten at most', async () => {
    expect((await call('GET', '/v1/push', undefined, viewer)).json().publicKey).toMatch(/^[\w-]{87}$/);
    for (const token of [owner, viewer]) for (let i = 0; i < 2; i++) expect((await call('POST', '/v1/push/subscriptions', at('a'), token)).statusCode).toBe(204);
    expect(await count()).toBe(2);
    expect((await call('POST', '/v1/push/subscriptions/remove', at('a'), viewer)).statusCode).toBe(204);
    expect((await pg.query('select u.email from push_subscriptions s join users u on u.id = s.user_id')).rows).toEqual([{ email: 'ravi@push.test' }]);
    await Promise.all([20, 21, 22].map((i) => call('POST', '/v1/push/subscriptions', at(i), owner)));
    for (let i = 0; i < 11; i++) await call('POST', '/v1/push/subscriptions', at(i), owner);
    expect(await count()).toBe(10);
    expect((await pg.query(`select 1 from push_subscriptions where endpoint = $1`, [at(10).endpoint])).rows).toHaveLength(1);
  });

  it('takes only the push services’ own addresses, from someone signed in', async () => {
    for (const endpoint of ['https://example.com/x', 'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.com/x', 'https://fcm.googleapis.com:8080/x', 'https://u@fcm.googleapis.com/x', 'https://evilpush.apple.com/x', 'x']) {
      expect((await call('POST', '/v1/push/subscriptions', { endpoint }, owner)).statusCode, endpoint).toBe(400);
    }
    for (const endpoint of ['https://web.push.apple.com/x', 'https://jmt17.google.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-pn1p.notify.windows.com/w/?token=x']) {
      expect((await call('POST', '/v1/push/subscriptions', { endpoint }, owner)).statusCode, endpoint).toBe(204);
    }
    expect((await call('POST', '/v1/push/subscriptions', at('x'))).statusCode).toBe(401);
    expect((await call('GET', '/v1/push')).statusCode).toBe(401);
    expect((await call('POST', '/v1/push/subscriptions/remove', at('x'))).statusCode).toBe(401);
    expect((await call('POST', '/v1/push/subscriptions/remove', {}, owner)).statusCode).toBe(400);
  });
});

it('lists notices of leads and drops one whose lead was deleted', async () => {
  const { secret } = (await call('POST', '/v1/intake-keys', { name: 'Website' }, owner)).json();
  const { id } = (await call('POST', '/v1/intake/leads', { name: 'Asha' }, secret)).json();
  const mine = async () => (await call('GET', '/v1/notifications', undefined, owner)).json() as NotificationList;
  expect(await mine()).toMatchObject({ unread: 1, items: [{ kind: 'lead_new', readAt: null, lead: { id, name: 'Asha' } }] });
  await call('DELETE', `/v1/leads/${id}`, undefined, owner);
  expect(await mine()).toEqual({ unread: 0, items: [] });
});
