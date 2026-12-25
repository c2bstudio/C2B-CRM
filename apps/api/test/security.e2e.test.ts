import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { drizzle } from 'drizzle-orm/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, newId, schema, sql, withTenant, type Db } from '@c2b/db';
import { createApp } from '../src/app.js';
import { testConfig } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { describe as describeError } from '../src/error.filter.js';

let app: NestFastifyApplication;
let pg: PGlite;
let db: Db;

beforeAll(async () => {
  pg = new PGlite({ extensions: { citext, pg_trgm } });
  await migrate({ exec: (s) => pg.exec(s), query: (s, p) => pg.query(s, p) });
  db = drizzle(pg, { schema }) as unknown as Db;
  app = await createApp(testConfig({ LOG_LEVEL: 'silent' }), { db });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});
afterAll(() => app?.close());

const PUBLIC_PEER = '203.0.113.9';   // a client on the internet
const PROXY_PEER = '172.18.0.5';     // kamal-proxy / cloudflared on the private network

const req = (method: 'GET' | 'POST', url: string, body?: object, headers: Record<string, string> = {}, peer = PUBLIC_PEER) =>
  app.inject({ method, url, payload: body, headers, remoteAddress: peer });

describe('client IP and brute force (finding 1, 9)', () => {
  it('ignores X-Forwarded-For from internet clients, so lockout still applies', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) {
      const res = await req('POST', '/v1/auth/sign-in', { email: 'victim@x.test', password: `guess-${i}` },
        { 'x-forwarded-for': `198.51.100.${i}`, 'cf-connecting-ip': `198.51.100.${i}` });
      codes.push(res.statusCode);
    }
    expect(codes.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(codes[5]).toBe(429);
  });

  it('limits one email across many addresses', async () => {
    let last = 0;
    for (let i = 0; i < 21; i++) {
      last = (await req('POST', '/v1/auth/sign-in', { email: 'target@x.test', password: `guess-${i}` },
        { 'cf-connecting-ip': `192.0.2.${i + 1}` }, PROXY_PEER)).statusCode;
    }
    expect(last).toBe(429);
  });
});

describe('malformed IP headers (finding 5)', () => {
  it('signs up normally and records the real peer address', async () => {
    const res = await req('POST', '/v1/auth/sign-up',
      { name: 'Ip', email: 'ip@x.test', password: 'long enough pass', workspaceName: 'Ip Co' },
      { 'x-forwarded-for': 'not-an-ip', 'cf-connecting-ip': 'also-bad' }, PROXY_PEER);
    expect(res.statusCode).toBe(201);
    const { rows } = await pg.query<{ ip: string }>(`select host(ip) as ip from audit_logs where action = 'auth.sign_up'`);
    expect(rows.map((r) => r.ip)).toContain(PROXY_PEER);
  });
});

describe('deleted users (finding 2)', () => {
  it('ends access immediately when a user is soft-deleted', async () => {
    const up = await req('POST', '/v1/auth/sign-up',
      { name: 'Gone', email: 'gone@x.test', password: 'long enough pass', workspaceName: 'Gone Co' }, {}, '10.9.9.9');
    const auth = { authorization: `Bearer ${up.json().token}` };
    const me = (await req('GET', '/v1/auth/me', undefined, auth)).json();
    await withTenant(db, { workspaceId: me.workspace.id, actorId: me.user.id }, (tx) =>
      tx.execute(sql`update users set deleted_at = now() where id = ${me.user.id}`));
    expect((await req('GET', '/v1/auth/me', undefined, auth)).statusCode).toBe(401);
    const signIn = await req('POST', '/v1/auth/sign-in', { email: 'gone@x.test', password: 'long enough pass' }, {}, '10.9.9.10');
    expect(signIn.statusCode).toBe(401);
  });
});

describe('headers and errors (findings 6, 7, 8)', () => {
  it('sends security headers', async () => {
    const res = await req('GET', '/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(String(res.headers['content-security-policy'])).toContain("default-src 'none'");
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('answers text that cannot be stored with a 400', async () => {
    const up = async (name: string) => (await req('POST', '/v1/auth/sign-up', { name, email: 'nul@x.test', password: 'long enough pass', workspaceName: 'Nul' }, {}, '203.0.113.77'));
    expect((await up('A\u0000B')).statusCode).toBe(400);
    const { token } = (await up('Asha')).json();
    for (const text of ['a\u0000b', 'a\ud800b']) {
      const res = await req('POST', '/v1/quotes', { id: newId(), title: 'T', items: [{ description: text, qty: 1, unitPaise: 1, taxRateBp: 0 }] }, { authorization: `Bearer ${token}` }, '203.0.113.77');
      expect([res.statusCode, res.json().error.code], JSON.stringify(text)).toEqual([400, 'invalid_input']);
    }
  });

  it('keeps query parameters out of error logs', () => {
    const err = Object.assign(new Error('Failed query: insert into users values ($1, $2)\nparams: a@b.c,$argon2id$secret'), {
      cause: { code: '23514', constraint: 'users_check' },
    });
    expect(describeError(err)).toBe('Error: postgres 23514 (users_check)');
    expect(describeError(new Error('Failed query: select 1\nparams: secret@x.test'))).not.toContain('secret');
  });

  it('requires NODE_ENV so production protections cannot be switched off by omission', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x/y' })).toThrow(/NODE_ENV/);
    // `KEY=` lines from .env.example mean "unset": development defaults apply, production refuses.
    const blank = { DATABASE_URL: 'postgres://x/y', SESSION_SECRET: '', MFA_ENCRYPTION_KEY: '', SENTRY_DSN: '' };
    expect(loadConfig({ ...blank, NODE_ENV: 'development' }).SESSION_SECRET.length).toBeGreaterThanOrEqual(32);
    expect(() => loadConfig({ ...blank, NODE_ENV: 'production' })).toThrow(/SESSION_SECRET, MFA_ENCRYPTION_KEY required/);
  });
});
