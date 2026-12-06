import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { base32Encode, currentStep, totpAt } from '../src/mfa/totp.js';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;

beforeAll(async () => ({ app, pg } = await testApp()));
afterAll(() => app?.close());

/** Each call from its own private address, so sign-up limits do not interfere. */
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.7.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const signUp = async (name: string, email: string) =>
  (await call('POST', '/v1/auth/sign-up', { name, email, password: 'long enough pass', workspaceName: `${name} Co` })).json().token as string;
const tokenFrom = (inviteUrl: string) => inviteUrl.split('#')[1]!;

describe('invite a colleague (Phase 0 exit test)', () => {
  let owner = '';
  let inviteUrl = '';
  let colleague = '';

  it('owner invites by email and gets a one-time link with the token after #', async () => {
    owner = await signUp('Olive', 'olive@team.test');
    const res = await call('POST', '/v1/invitations', { email: 'Cole@Team.test', role: 'member' }, owner);
    expect(res.statusCode).toBe(201);
    inviteUrl = res.json().inviteUrl;
    expect(inviteUrl).toMatch(/^http:\/\/localhost:3000\/invite#[\w-]{40,}$/);
    const { rows } = await pg.query<{ token_hash: string }>('select token_hash from invitations');
    expect(rows[0]?.token_hash).not.toContain(tokenFrom(inviteUrl));
  });

  it('the invitee previews it, creates an account and lands in the workspace', async () => {
    const preview = await call('POST', '/v1/invitations/preview', { token: tokenFrom(inviteUrl) });
    expect(preview.json()).toMatchObject({ workspaceName: 'Olive Co', inviterName: 'Olive', email: 'cole@team.test', role: 'member', accountExists: false });
    const joined = await call('POST', '/v1/invitations/accept-new', { token: tokenFrom(inviteUrl), name: 'Cole', password: 'another long pass' });
    expect(joined.statusCode).toBe(201);
    colleague = joined.json().token;
    const me = (await call('GET', '/v1/auth/me', undefined, colleague)).json();
    expect(me).toMatchObject({ workspace: { name: 'Olive Co' }, role: 'member', mfaSetupRequired: false });
  });

  it('the link works once', async () => {
    const again = await call('POST', '/v1/invitations/preview', { token: tokenFrom(inviteUrl) });
    expect(again.statusCode).toBe(410);
  });

  it('both see each other in the member list', async () => {
    const list = (await call('GET', '/v1/members', undefined, colleague)).json();
    expect(list.map((m: { name: string; role: string }) => `${m.name}:${m.role}`)).toEqual(['Olive:owner', 'Cole:member']);
  });

  it('members cannot invite, see invitations or change roles', async () => {
    expect((await call('POST', '/v1/invitations', { email: 'x@team.test', role: 'admin' }, colleague)).statusCode).toBe(403);
    expect((await call('GET', '/v1/invitations', undefined, colleague)).statusCode).toBe(403);
    const ownerId = (await call('GET', '/v1/auth/me', undefined, owner)).json().user.id;
    expect((await call('PATCH', `/v1/members/${ownerId}`, { role: 'viewer' }, colleague)).statusCode).toBe(403);
  });

  it('the owner promotes, and cannot leave as the last owner', async () => {
    const list = (await call('GET', '/v1/members', undefined, owner)).json() as { userId: string; name: string }[];
    const cole = list.find((m) => m.name === 'Cole')!;
    const ownerId = list.find((m) => m.name === 'Olive')!.userId;
    expect((await call('PATCH', `/v1/members/${cole.userId}`, { role: 'admin' }, owner)).statusCode).toBe(204);
    expect((await call('GET', '/v1/auth/me', undefined, colleague)).json()).toMatchObject({ role: 'admin', mfaSetupRequired: true });
    // An admin cannot touch the owner.
    expect((await call('DELETE', `/v1/members/${ownerId}`, undefined, colleague)).statusCode).toBe(403);
    const leave = await call('DELETE', `/v1/members/${ownerId}`, undefined, owner);
    expect(leave.statusCode).toBe(400);
    expect(leave.json().error.code).toBe('last_owner');
  });

  it('an existing user accepts with their own session and can switch back', async () => {
    const other = await signUp('Ravi', 'ravi@team.test');
    const inv = (await call('POST', '/v1/invitations', { email: 'ravi@team.test', role: 'viewer' }, owner)).json();
    expect((await call('POST', '/v1/invitations/preview', { token: tokenFrom(inv.inviteUrl) })).json().accountExists).toBe(true);
    expect((await call('POST', '/v1/invitations/accept', { token: tokenFrom(inv.inviteUrl) }, colleague)).statusCode).toBe(403);
    expect((await call('POST', '/v1/invitations/accept', { token: tokenFrom(inv.inviteUrl) }, other)).statusCode).toBe(204);
    const me = (await call('GET', '/v1/auth/me', undefined, other)).json();
    expect(me).toMatchObject({ workspace: { name: 'Olive Co' }, role: 'viewer' });
    expect(me.workspaces.map((w: { name: string }) => w.name)).toEqual(['Ravi Co', 'Olive Co']);
    const home = me.workspaces[0].id;
    expect((await call('POST', '/v1/auth/switch-workspace', { workspaceId: home }, other)).statusCode).toBe(204);
    expect((await call('GET', '/v1/auth/me', undefined, other)).json().workspace.name).toBe('Ravi Co');
    // And never into a workspace they are not in.
    const stranger = await signUp('Stan', 'stan@team.test');
    const stanWs = (await call('GET', '/v1/auth/me', undefined, stranger)).json().workspace.id;
    expect((await call('POST', '/v1/auth/switch-workspace', { workspaceId: stanWs }, other)).statusCode).toBe(403);
  });

  it('removing a member signs them out of that workspace', async () => {
    const list = (await call('GET', '/v1/members', undefined, owner)).json() as { userId: string; name: string }[];
    const cole = list.find((m) => m.name === 'Cole')!;
    expect((await call('DELETE', `/v1/members/${cole.userId}`, undefined, owner)).statusCode).toBe(204);
    expect((await call('GET', '/v1/auth/me', undefined, colleague)).statusCode).toBe(401);
  });

  it('a revoked invitation stops working', async () => {
    const inv = (await call('POST', '/v1/invitations', { email: 'late@team.test', role: 'member' }, owner)).json();
    expect((await call('DELETE', `/v1/invitations/${inv.invitation.id}`, undefined, owner)).statusCode).toBe(204);
    expect((await call('POST', '/v1/invitations/preview', { token: tokenFrom(inv.inviteUrl) })).statusCode).toBe(410);
  });
});

describe('two-factor sign-in', () => {
  let session = '';
  let secret: Buffer;
  let recovery: string[] = [];
  const decode = (b32: string) => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0, value = 0; const out: number[] = [];
    for (const ch of b32) { value = (value << 5) | alphabet.indexOf(ch); bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
    return Buffer.from(out);
  };

  it('sets up with a QR code and turns on with a valid code', async () => {
    session = await signUp('Mia', 'mia@mfa.test');
    const setup = (await call('POST', '/v1/auth/2fa/setup', undefined, session)).json();
    expect(setup.otpauthUrl).toMatch(/^otpauth:\/\/totp\/C2B%20CRM%3Amia%40mfa\.test\?secret=/);
    expect(setup.qrSvg).toMatch(/^<svg/);
    secret = decode(setup.secret);
    expect(base32Encode(secret)).toBe(setup.secret);
    expect((await call('POST', '/v1/auth/2fa/enable', { code: '000000' }, session)).statusCode).toBe(401);
    const on = await call('POST', '/v1/auth/2fa/enable', { code: totpAt(secret, currentStep()) }, session);
    expect(on.statusCode).toBe(200);
    recovery = on.json().recoveryCodes;
    expect(recovery).toHaveLength(10);
    const { rows } = await pg.query<{ s: string }>(`select encode(mfa_secret, 'hex') as s from users where email = 'mia@mfa.test'`);
    expect(rows[0]?.s).not.toContain(secret.toString('hex'));     // stored encrypted
  });

  it('asks for a code after the password, and issues a session only after it', async () => {
    const step1 = await call('POST', '/v1/auth/sign-in', { email: 'mia@mfa.test', password: 'long enough pass' });
    expect(step1.json()).toMatchObject({ mfaRequired: true });
    expect(step1.headers['set-cookie']).toBeUndefined();
    const challenge = step1.json().challenge;
    expect((await call('POST', '/v1/auth/2fa/verify', { challenge: challenge + 'x', code: totpAt(secret, currentStep() + 1) })).statusCode).toBe(401);
    const ok = await call('POST', '/v1/auth/2fa/verify', { challenge, code: totpAt(secret, currentStep() + 1) });
    expect(ok.statusCode).toBe(200);
    expect(String(ok.headers['set-cookie'])).toMatch(/crm_session=/);
    // The same code cannot be used twice.
    expect((await call('POST', '/v1/auth/2fa/verify', { challenge, code: totpAt(secret, currentStep() + 1) })).statusCode).toBe(401);
  });

  it('accepts each recovery code once', async () => {
    const challenge = (await call('POST', '/v1/auth/sign-in', { email: 'mia@mfa.test', password: 'long enough pass' })).json().challenge;
    expect((await call('POST', '/v1/auth/2fa/verify', { challenge, code: recovery[0] })).statusCode).toBe(200);
    const again = (await call('POST', '/v1/auth/sign-in', { email: 'mia@mfa.test', password: 'long enough pass' })).json().challenge;
    expect((await call('POST', '/v1/auth/2fa/verify', { challenge: again, code: recovery[0] })).statusCode).toBe(401);
  });

  it('locks code guessing after five failures', async () => {
    // One failure is already counted from the reused recovery code above.
    const challenge = (await call('POST', '/v1/auth/sign-in', { email: 'mia@mfa.test', password: 'long enough pass' })).json().challenge;
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await call('POST', '/v1/auth/2fa/verify', { challenge, code: String(100000 + i) })).statusCode);
    expect(codes).toEqual([401, 401, 401, 401, 429, 429]);
  });
});
