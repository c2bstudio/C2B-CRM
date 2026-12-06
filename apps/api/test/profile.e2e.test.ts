import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentStep, totpAt } from '../src/mfa/totp.js';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;

const call = (method: 'GET' | 'POST' | 'PATCH', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.11.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const PASSWORD = 'long enough pass';
const signIn = async (email: string, password = PASSWORD) => call('POST', '/v1/auth/sign-in', { email, password });

let owner = '';

beforeAll(async () => {
  ({ app, pg } = await testApp());
  owner = (await call('POST', '/v1/auth/sign-up', { name: 'Priya', email: 'priya@profile.test', password: PASSWORD, workspaceName: 'Priya Co' })).json().token;
});
afterAll(() => app?.close());

describe('profile details', () => {
  it('starts with the sign-up details and sensible defaults', async () => {
    const p = (await call('GET', '/v1/profile', undefined, owner)).json();
    expect(p).toMatchObject({ name: 'Priya', email: 'priya@profile.test', jobTitle: null, phone: null, timezone: null, dateFormat: 'dd/mm/yyyy', mfaEnabled: false });
    expect(JSON.stringify(p)).not.toMatch(/hash|argon/i);
  });

  it('saves what was sent, cleaning up what people type', async () => {
    const res = await call('PATCH', '/v1/profile', { jobTitle: ' Founder ', phone: '+91 98000-00002', timezone: 'Asia/Kolkata', dateFormat: 'yyyy-mm-dd' }, owner);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Priya', jobTitle: 'Founder', phone: '+919800000002', timezone: 'Asia/Kolkata', dateFormat: 'yyyy-mm-dd' });
    const cleared = (await call('PATCH', '/v1/profile', { jobTitle: '', timezone: null }, owner)).json();
    expect(cleared).toMatchObject({ jobTitle: null, timezone: null, phone: '+919800000002' });
    expect((await call('GET', '/v1/auth/me', undefined, owner)).json().user.name).toBe('Priya');
  });

  it('shows the new name everywhere at once', async () => {
    await call('PATCH', '/v1/profile', { name: 'Priya Nair' }, owner);
    expect((await call('GET', '/v1/auth/me', undefined, owner)).json().user.name).toBe('Priya Nair');
  });

  it('rejects an unknown time zone, a bad phone, a blank name and an unknown date format', async () => {
    for (const body of [{ timezone: 'Mars/Base' }, { phone: '12345' }, { name: '  ' }, { dateFormat: 'dd.mm.yy' }]) {
      expect((await call('PATCH', '/v1/profile', body, owner)).statusCode).toBe(400);
    }
  });

  it('audits which fields changed, never their values', async () => {
    const { rows } = await pg.query<{ diff: { fields: string[] } }>(
      `select diff from audit_logs where action = 'profile.updated' order by created_at`);
    expect(rows[0]!.diff.fields.sort()).toEqual(['dateFormat', 'jobTitle', 'phone', 'timezone']);
    expect(JSON.stringify(rows)).not.toContain('9800000002');
  });

  it('lets a viewer edit their own profile', async () => {
    const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'vee@profile.test', role: 'viewer' }, owner)).json();
    const viewer = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'Vee', password: PASSWORD })).json().token;
    const res = await call('PATCH', '/v1/profile', { jobTitle: 'Accountant' }, viewer);
    expect([res.statusCode, res.json().jobTitle]).toEqual([200, 'Accountant']);
  });

  it('lets the web app send PATCH and DELETE across origins', async () => {
    for (const method of ['PATCH', 'DELETE']) {
      const res = await app.inject({
        method: 'OPTIONS', url: '/v1/profile',
        headers: { origin: 'http://localhost:3000', 'access-control-request-method': method },
      });
      expect(res.headers['access-control-allow-methods']).toContain(method);
    }
  });

  it('needs a session', async () => {
    expect((await call('GET', '/v1/profile')).statusCode).toBe(401);
  });
});

describe('changing the password', () => {
  const email = 'pass@profile.test';
  let here = '';
  let elsewhere = '';

  beforeAll(async () => {
    here = (await call('POST', '/v1/auth/sign-up', { name: 'Pass', email, password: PASSWORD, workspaceName: 'Pass Co' })).json().token;
    elsewhere = (await signIn(email)).json().token;
  });

  it('refuses a wrong current password and the same password again', async () => {
    const wrong = await call('POST', '/v1/profile/password', { currentPassword: 'not my password', newPassword: 'a brand new password' }, here);
    expect([wrong.statusCode, wrong.json().error.code]).toEqual([400, 'wrong_password']);
    const same = await call('POST', '/v1/profile/password', { currentPassword: PASSWORD, newPassword: PASSWORD }, here);
    expect([same.statusCode, same.json().error.code]).toEqual([400, 'same_password']);
    const short = await call('POST', '/v1/profile/password', { currentPassword: PASSWORD, newPassword: 'short' }, here);
    expect(short.statusCode).toBe(400);
  });

  it('changes it, keeps this session and signs out the others', async () => {
    expect((await call('POST', '/v1/profile/password', { currentPassword: PASSWORD, newPassword: 'a brand new password' }, here)).statusCode).toBe(204);
    expect((await call('GET', '/v1/auth/me', undefined, here)).statusCode).toBe(200);
    expect((await call('GET', '/v1/auth/me', undefined, elsewhere)).statusCode).toBe(401);
    expect((await signIn(email)).statusCode).toBe(401);
    expect((await signIn(email, 'a brand new password')).statusCode).toBe(200);
  });

  it('limits attempts per account, not per address', async () => {
    const who = (await call('POST', '/v1/auth/sign-up', { name: 'Lim', email: 'lim@profile.test', password: PASSWORD, workspaceName: 'Lim Co' })).json().token;
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) {
      codes.push((await call('POST', '/v1/profile/password', { currentPassword: `guess ${i} wrong`, newPassword: 'a brand new password' }, who)).statusCode);
    }
    expect(codes).toEqual([400, 400, 400, 400, 400, 429]);    // each call came from a different address
  });
});

describe('a password change during a two-factor sign-in', () => {
  const email = 'race@profile.test';
  const decode = (b32: string) => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0, value = 0; const out: number[] = [];
    for (const ch of b32) { value = (value << 5) | alphabet.indexOf(ch); bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
    return Buffer.from(out);
  };

  it('makes a challenge from the old password useless, without spending the code', async () => {
    const here = (await call('POST', '/v1/auth/sign-up', { name: 'Race', email, password: PASSWORD, workspaceName: 'Race Co' })).json().token;
    const secret = decode((await call('POST', '/v1/auth/2fa/setup', undefined, here)).json().secret);
    const { recoveryCodes } = (await call('POST', '/v1/auth/2fa/enable', { code: totpAt(secret, currentStep()) }, here)).json();

    const { challenge } = (await signIn(email)).json();            // step one passed with the old password
    expect((await call('POST', '/v1/profile/password', { currentPassword: PASSWORD, newPassword: 'a brand new password' }, here)).statusCode).toBe(204);

    const stale = await call('POST', '/v1/auth/2fa/verify', { challenge, code: recoveryCodes[0] });
    expect([stale.statusCode, stale.json().error.code]).toEqual([401, 'password_changed']);

    const fresh = (await signIn(email, 'a brand new password')).json().challenge;
    expect((await call('POST', '/v1/auth/2fa/verify', { challenge: fresh, code: recoveryCodes[0] })).statusCode).toBe(200);
  });
});
