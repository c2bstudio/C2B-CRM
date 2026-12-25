import { Writable } from 'node:stream';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { drizzle } from 'drizzle-orm/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate, schema, type Db } from '@c2b/db';
import { createLogger } from '@c2b/log';
import { createApp } from '../src/app.js';
import { testConfig } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
const raw: string[] = [];
const lines = () => raw.map((l) => JSON.parse(l) as Record<string, unknown>);

beforeAll(async () => {
  pg = new PGlite({ extensions: { citext, pg_trgm } });
  await migrate({ exec: (s) => pg.exec(s), query: (s, p) => pg.query(s, p) });
  const db = drizzle(pg, { schema }) as unknown as Db;
  const destination = new Writable({
    write(chunk, _e, done) { raw.push(...String(chunk).split('\n').filter(Boolean)); done(); },
  });
  const log = createLogger({ service: 'api', level: 'debug', destination });
  app = await createApp(testConfig({ LOG_LEVEL: 'debug' }),
    { db, log },
  );
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
});
afterAll(() => app?.close());
beforeEach(() => { raw.length = 0; });

const PUBLIC = '203.0.113.20';
const PROXY = '172.18.0.5';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const send = (method: 'GET' | 'POST', url: string, body?: object, headers: Record<string, string> = {}, peer = PUBLIC) =>
  app.inject({ method, url, payload: body, headers, remoteAddress: peer });

describe('request ids', () => {
  it('gives every response an X-Request-Id', async () => {
    const res = await send('GET', '/health');
    expect(String(res.headers['x-request-id'])).toMatch(UUID);
  });

  it('ignores ids sent by internet clients', async () => {
    const res = await send('GET', '/health', undefined, { 'x-request-id': 'attacker-chosen-id' });
    expect(res.headers['x-request-id']).not.toBe('attacker-chosen-id');
  });

  it('keeps a well-formed id from the trusted proxy, and replaces a malformed one', async () => {
    const ok = await send('GET', '/health', undefined, { 'x-request-id': 'cf-ray-8f3a2b1c9d' }, PROXY);
    expect(ok.headers['x-request-id']).toBe('cf-ray-8f3a2b1c9d');
    const bad = await send('GET', '/health', undefined, { 'x-request-id': 'bad id\n{"level":"error"}' }, PROXY);
    expect(String(bad.headers['x-request-id'])).toMatch(UUID);
  });
});

describe('access log', () => {
  const user = { name: 'Trace', email: 'trace.owner@x.test', password: 'secret trace pass', workspaceName: 'Trace Co' };
  let token = '';

  it('writes one line per request with the route pattern, never the query string', async () => {
    const res = await send('GET', '/health?token=leak-me');
    const [line] = lines().filter((l) => l.msg === 'request');
    expect(line).toMatchObject({ service: 'api', method: 'GET', route: '/health', status: 200, requestId: res.headers['x-request-id'] });
    expect(typeof line?.ms).toBe('number');
    expect(raw.join('\n')).not.toContain('leak-me');
  });

  it('never logs passwords, emails or session tokens', async () => {
    const up = await send('POST', '/v1/auth/sign-up', user, {}, '10.3.0.1');
    token = up.json().token;
    await send('POST', '/v1/auth/sign-in', { email: user.email, password: user.password }, {}, '10.3.0.2');
    await send('GET', '/v1/auth/me', undefined, { authorization: `Bearer ${token}`, cookie: `crm_session=${token}` });
    const text = raw.join('\n');
    expect(lines().filter((l) => l.msg === 'request')).toHaveLength(3);
    for (const secret of [user.password, user.email, token]) expect(text).not.toContain(secret);
  });

  it('names the workspace and user once the session is known', async () => {
    const res = await send('GET', '/v1/auth/me', undefined, { authorization: `Bearer ${token}` });
    const me = res.json();
    const [line] = lines().filter((l) => l.msg === 'request');
    expect(line).toMatchObject({ route: '/v1/auth/me', status: 200, workspaceId: me.workspace.id, userId: me.user.id });
  });

  it('logs unmatched routes without their URL', async () => {
    await send('GET', '/nope/secret-path-123');
    const [line] = lines().filter((l) => l.msg === 'request');
    expect(line).toMatchObject({ route: 'unmatched', status: 404 });
    expect(raw.join('\n')).not.toContain('secret-path-123');
  });
});

describe('errors', () => {
  it('uses the request id as the error reference, and logs it once with the same id', async () => {
    // Passes validation, but the database refuses it: an unexpected 500, with the values in the error's own text.
    await pg.exec(`alter table users add constraint only_here check (name <> 'Broken') not valid`);
    const res = await send('POST', '/v1/auth/sign-up',
      { name: 'Broken', email: 'nul.user@x.test', password: 'long enough pass', workspaceName: 'Nul Co' }, {}, '10.3.0.9');
    expect(res.statusCode).toBe(500);
    const id = String(res.headers['x-request-id']);
    expect(res.json().error.message).toContain(id);
    const errors = lines().filter((l) => l.msg === 'unhandled error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ requestId: id, route: '/v1/auth/sign-up' });
    expect(raw.join('\n')).not.toContain('nul.user@x.test');
  });
});
