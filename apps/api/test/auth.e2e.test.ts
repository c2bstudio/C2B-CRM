import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { drizzle } from 'drizzle-orm/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, schema, type Db } from '@c2b/db';
import { createApp } from '../src/app.js';
import { testConfig } from './helpers.js';

let app: NestFastifyApplication;

beforeAll(async () => {
  const pg = new PGlite({ extensions: { citext, pg_trgm } });
  await migrate({ exec: (s) => pg.exec(s), query: (s, p) => pg.query(s, p) });
  const db = drizzle(pg, { schema }) as unknown as Db;
  app = await createApp(testConfig({ LOG_LEVEL: 'silent' }), { db });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});

afterAll(() => app?.close());

const call = (method: 'GET' | 'POST', url: string, body?: object, headers: Record<string, string> = {}) =>
  app.inject({ method, url, payload: body, headers, remoteAddress: '10.0.0.1' });

describe('auth', () => {
  const owner = { name: 'Prathap', email: 'Owner@Alpha.test', password: 'correct horse battery', workspaceName: 'Alpha Studio' };
  let token = '';

  it('reports health', async () => {
    const res = await call('GET', '/health');
    expect(res.statusCode).toBe(200);
  });

  it('signs up, creating a workspace and an httpOnly session cookie', async () => {
    const res = await call('POST', '/v1/auth/sign-up', owner);
    expect(res.statusCode).toBe(201);
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/crm_session=.+HttpOnly/i);
    token = res.json().token;
  });

  it('returns the user, workspace and owner role', async () => {
    const res = await call('GET', '/v1/auth/me', undefined, { authorization: `Bearer ${token}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      user: { email: 'owner@alpha.test', name: 'Prathap' },
      workspace: { name: 'Alpha Studio' },
      role: 'owner',
    });
    expect(res.json().workspace.slug).toMatch(/^alpha-studio-/);
  });

  it('rejects a second account with the same email', async () => {
    const res = await call('POST', '/v1/auth/sign-up', { ...owner, email: 'owner@alpha.test' });
    expect(res.statusCode).toBe(409);
  });

  it('rejects invalid input with a clear message', async () => {
    const res = await call('POST', '/v1/auth/sign-up', { ...owner, email: 'not-an-email', password: 'short' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_input');
  });

  it('signs in with the right password and rejects the wrong one', async () => {
    const good = await call('POST', '/v1/auth/sign-in', { email: 'owner@alpha.test', password: owner.password });
    expect(good.statusCode).toBe(200);
    const bad = await call('POST', '/v1/auth/sign-in', { email: 'owner@alpha.test', password: 'wrong password' });
    expect(bad.statusCode).toBe(401);
    const unknown = await call('POST', '/v1/auth/sign-in', { email: 'nobody@alpha.test', password: 'whatever123' });
    expect(unknown.statusCode).toBe(401);
  });

  it('signs out and the token stops working', async () => {
    const out = await call('POST', '/v1/auth/sign-out', undefined, { authorization: `Bearer ${token}` });
    expect(out.statusCode).toBe(204);
    const me = await call('GET', '/v1/auth/me', undefined, { authorization: `Bearer ${token}` });
    expect(me.statusCode).toBe(401);
  });

  it('requires a session for /me', async () => {
    const res = await call('GET', '/v1/auth/me');
    expect(res.statusCode).toBe(401);
  });

  it('locks an account after repeated failures from one address', async () => {
    let last = 0;
    for (let i = 0; i < 7; i++) {
      last = (await call('POST', '/v1/auth/sign-in', { email: 'victim@alpha.test', password: 'guess-' + i })).statusCode;
    }
    expect(last).toBe(429);
  });
});
