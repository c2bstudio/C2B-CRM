import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { base32Encode, currentStep, totpAt } from '../src/mfa/totp.js';
import { assertMfaKey } from '../src/mfa/key-check.js';
import type { Db } from '@c2b/db';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let db: Db;
let ip = 0;

beforeAll(async () => ({ app, pg, db } = await testApp()));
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

  it('shows each job title and when each member was last active', async () => {
    expect((await call('PATCH', '/v1/profile', { jobTitle: 'Account manager' }, colleague)).statusCode).toBe(200);
    const list = (await call('GET', '/v1/members', undefined, owner)).json() as { name: string; jobTitle: string | null; lastActiveAt: string | null }[];
    const cole = list.find((m) => m.name === 'Cole')!;
    expect(cole.jobTitle).toBe('Account manager');
    expect(Date.now() - Date.parse(cole.lastActiveAt!)).toBeLessThan(60_000);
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

  it('someone removed from their only workspace rejoins by signing in from a new invitation', async () => {
    const creds = { email: 'cole@team.test', password: 'another long pass' };
    const stuck = await call('POST', '/v1/auth/sign-in', creds);
    expect(stuck.statusCode).toBe(403);
    expect(stuck.json().error.code).toBe('no_workspace');
    const inv = (await call('POST', '/v1/invitations', { email: 'cole@team.test', role: 'member' }, owner)).json();
    const back = await call('POST', '/v1/auth/sign-in', { ...creds, invite: tokenFrom(inv.inviteUrl) });
    expect(back.statusCode).toBe(200);
    expect(back.json().invite).toBe('joined');
    colleague = back.json().token;
    expect((await call('GET', '/v1/auth/me', undefined, colleague)).json()).toMatchObject({ workspace: { name: 'Olive Co' }, role: 'member' });
    const { rows } = await pg.query<{ n: number }>(`select count(*)::int as n from audit_logs where action = 'member.joined' and entity_id = (select id from users where email = 'cole@team.test')`);
    expect(rows[0]?.n).toBe(2);
  });

  it('nobody can leave their only workspace; with another one they can', async () => {
    const coleId = (await call('GET', '/v1/auth/me', undefined, colleague)).json().user.id;
    const stay = await call('DELETE', `/v1/members/${coleId}`, undefined, colleague);
    expect(stay.statusCode).toBe(400);
    expect(stay.json().error.code).toBe('last_workspace');
    const ravi = (await call('POST', '/v1/auth/sign-in', { email: 'ravi@team.test', password: 'long enough pass' })).json().token;
    await call('POST', '/v1/auth/switch-workspace', { workspaceId: (await call('GET', '/v1/auth/me', undefined, ravi)).json().workspaces[1].id }, ravi);
    const raviId = (await call('GET', '/v1/auth/me', undefined, ravi)).json().user.id;
    expect((await call('DELETE', `/v1/members/${raviId}`, undefined, ravi)).statusCode).toBe(204);
  });

  it('an invitation sent with sign-in for another email is left unused', async () => {
    const inv = (await call('POST', '/v1/invitations', { email: 'someone@team.test', role: 'member' }, owner)).json();
    const res = await call('POST', '/v1/auth/sign-in', { email: 'stan@team.test', password: 'long enough pass', invite: tokenFrom(inv.inviteUrl) });
    expect(res.statusCode).toBe(200);
    expect(res.json().invite).toBe('email_mismatch');
    expect((await call('GET', '/v1/auth/me', undefined, res.json().token)).json().workspace.name).toBe('Stan Co');
    expect((await call('POST', '/v1/invitations/preview', { token: tokenFrom(inv.inviteUrl) })).statusCode).toBe(200);
  });

  it('refuses a request from a tab showing another workspace', async () => {
    const me = (await call('GET', '/v1/auth/me', undefined, owner)).json();
    const stale = await app.inject({ method: 'GET', url: '/v1/members', remoteAddress: '10.9.0.1',
      headers: { authorization: `Bearer ${owner}`, 'x-workspace-id': '0193b5a2-7c3e-7d4f-8a9b-123456789abc' } });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('workspace_changed');
    const fresh = await app.inject({ method: 'GET', url: '/v1/members', remoteAddress: '10.9.0.1',
      headers: { authorization: `Bearer ${owner}`, 'x-workspace-id': me.workspace.id, 'x-user-id': me.user.id } });
    expect(fresh.statusCode).toBe(200);
    // A change of whoever used this tab before does not go out as the person signed in now.
    const someoneElse = await app.inject({ method: 'POST', url: '/v1/tags', payload: { name: 'Not mine' }, remoteAddress: '10.9.0.1',
      headers: { authorization: `Bearer ${owner}`, 'x-workspace-id': me.workspace.id, 'x-user-id': '0193b5a2-7c3e-7d4f-8a9b-123456789abc' } });
    expect([someoneElse.statusCode, someoneElse.json().error.code]).toEqual([409, 'workspace_changed']);
  });

  it('malformed ids in paths are 404s', async () => {
    expect((await call('DELETE', '/v1/members/not-a-uuid', undefined, owner)).statusCode).toBe(404);
    expect((await call('DELETE', '/v1/invitations/0193b5a2-7c3e-4d4f-8a9b-123456789abc', undefined, owner)).statusCode).toBe(404);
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
    // Generated once: a fresh code could fall in the next 30-second step and pass.
    const code = totpAt(secret, currentStep() + 1);
    const ok = await call('POST', '/v1/auth/2fa/verify', { challenge, code });
    expect(ok.statusCode).toBe(200);
    expect(String(ok.headers['set-cookie'])).toMatch(/crm_session=/);
    // The same code cannot be used twice.
    expect((await call('POST', '/v1/auth/2fa/verify', { challenge, code })).statusCode).toBe(401);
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

describe('retries and keys (third review)', () => {
  const b32 = (v: string) => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0, value = 0; const out: number[] = [];
    for (const ch of v) { value = (value << 5) | alphabet.indexOf(ch); bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
    return Buffer.from(out);
  };
  const pass = 'long enough pass';

  it('a retried sign-in from a used invitation opens that workspace', async () => {
    const host = await signUp('Hana', 'hana@retry.test');
    await signUp('Raj', 'raj@retry.test');
    const token = tokenFrom((await call('POST', '/v1/invitations', { email: 'raj@retry.test', role: 'member' }, host)).json().inviteUrl);
    expect((await call('POST', '/v1/auth/sign-in', { email: 'raj@retry.test', password: pass, invite: token })).json().invite).toBe('joined');
    // The first response was "lost"; the person signs in again from the same link.
    const again = await call('POST', '/v1/auth/sign-in', { email: 'raj@retry.test', password: pass, invite: token });
    expect(again.json().invite).toBe('already_member');
    expect((await call('GET', '/v1/auth/me', undefined, again.json().token)).json().workspace.name).toBe('Hana Co');
    // Someone else holding the used link learns nothing.
    expect((await call('POST', '/v1/auth/sign-in', { email: 'hana@retry.test', password: pass, invite: token })).json().invite).toBe('invalid');
  });

  it('turning 2FA off and on again within 30 seconds accepts the new code', async () => {
    const s = await signUp('Nia', 'nia@retry.test');
    const first = b32((await call('POST', '/v1/auth/2fa/setup', undefined, s)).json().secret);
    const step = currentStep();
    const codes = (await call('POST', '/v1/auth/2fa/enable', { code: totpAt(first, step) }, s)).json().recoveryCodes as string[];
    expect((await call('POST', '/v1/auth/2fa/disable', { code: codes[0] }, s)).statusCode).toBe(204);
    const second = b32((await call('POST', '/v1/auth/2fa/setup', undefined, s)).json().secret);
    expect((await call('POST', '/v1/auth/2fa/enable', { code: totpAt(second, step) }, s)).statusCode).toBe(200);
  });

  it('recovery codes still work when the stored secret cannot be opened', async () => {
    const s = await signUp('Omar', 'omar@retry.test');
    const secret = b32((await call('POST', '/v1/auth/2fa/setup', undefined, s)).json().secret);
    const codes = (await call('POST', '/v1/auth/2fa/enable', { code: totpAt(secret, currentStep()) }, s)).json().recoveryCodes as string[];
    // As if the server ran with the wrong MFA_ENCRYPTION_KEY.
    await pg.query(`update users set mfa_secret = decode(repeat('ab', 48), 'hex') where email = 'omar@retry.test'`);
    const challenge = (await call('POST', '/v1/auth/sign-in', { email: 'omar@retry.test', password: pass })).json().challenge;
    expect((await call('POST', '/v1/auth/2fa/verify', { challenge, code: totpAt(secret, currentStep() + 1) })).statusCode).toBe(401);
    expect((await call('POST', '/v1/auth/2fa/verify', { challenge, code: codes[1] })).statusCode).toBe(200);
  });

  it('regenerates recovery codes; owners reset a teammate 2FA only where they run every workspace', async () => {
    const owner = await signUp('Pia', 'pia@reset.test');
    const invite = (await call('POST', '/v1/invitations', { email: 'tom@reset.test', role: 'member' }, owner)).json().inviteUrl as string;
    let tom = (await call('POST', '/v1/invitations/accept-new', { token: tokenFrom(invite), name: 'Tom', password: pass })).json().token as string;
    const tomId = (await call('GET', '/v1/auth/me', undefined, tom)).json().user.id as string;
    const ownerId = (await call('GET', '/v1/auth/me', undefined, owner)).json().user.id as string;
    const secret = b32((await call('POST', '/v1/auth/2fa/setup', undefined, tom)).json().secret);
    const step = currentStep();
    const old = (await call('POST', '/v1/auth/2fa/enable', { code: totpAt(secret, step) }, tom)).json().recoveryCodes as string[];

    // New codes need a current code; the old ones stop working.
    expect((await call('POST', '/v1/auth/2fa/recovery-codes', { code: '000000' }, tom)).statusCode).toBe(401);
    const fresh = (await call('POST', '/v1/auth/2fa/recovery-codes', { code: totpAt(secret, step + 1) }, tom)).json().recoveryCodes as string[];
    expect(fresh).toHaveLength(old.length);
    let challenge = (await call('POST', '/v1/auth/sign-in', { email: 'tom@reset.test', password: pass })).json().challenge;
    expect((await call('POST', '/v1/auth/2fa/verify', { challenge, code: old[0] })).statusCode).toBe(401);

    // A member cannot reset anyone; nobody resets themselves.
    expect((await call('POST', `/v1/members/${ownerId}/reset-2fa`, undefined, tom)).statusCode).toBe(403);
    expect((await call('POST', `/v1/members/${ownerId}/reset-2fa`, undefined, owner)).statusCode).toBe(403);

    // Tom also joins a workspace Pia does not run: she may no longer reset him.
    const other = await signUp('Zed', 'zed@reset.test');
    const elsewhere = (await call('POST', '/v1/invitations', { email: 'tom@reset.test', role: 'viewer' }, other)).json().inviteUrl as string;
    challenge = (await call('POST', '/v1/auth/sign-in', { email: 'tom@reset.test', password: pass, invite: tokenFrom(elsewhere) })).json().challenge;
    expect((await call('POST', '/v1/auth/2fa/verify', { challenge, code: fresh[0] })).statusCode).toBe(200);
    expect((await call('POST', `/v1/members/${tomId}/reset-2fa`, undefined, owner)).statusCode).toBe(403);
    const zedTom = (await call('GET', '/v1/members', undefined, other)).json().find((m: { userId: string }) => m.userId === tomId);
    expect(zedTom).toBeTruthy();
    expect((await call('DELETE', `/v1/members/${tomId}`, undefined, other)).statusCode).toBe(204);

    // Now she can: his 2FA is off, his sessions end, and a challenge issued before is refused as expired.
    challenge = (await call('POST', '/v1/auth/sign-in', { email: 'tom@reset.test', password: pass })).json().challenge;
    expect((await call('POST', `/v1/members/${tomId}/reset-2fa`, undefined, owner)).statusCode).toBe(204);
    expect((await call('GET', '/v1/auth/me', undefined, tom)).statusCode).toBe(401);
    const late = await call('POST', '/v1/auth/2fa/verify', { challenge, code: fresh[1] });
    expect([late.statusCode, late.json().error.code]).toEqual([401, 'challenge_expired']);
    tom = (await call('POST', '/v1/auth/sign-in', { email: 'tom@reset.test', password: pass })).json().token;
    expect(tom).toBeTruthy();

    // A challenge from before the reset stays refused even once he sets up 2FA again.
    const anew = b32((await call('POST', '/v1/auth/2fa/setup', undefined, tom)).json().secret);
    const step2 = currentStep();
    expect((await call('POST', '/v1/auth/2fa/enable', { code: totpAt(anew, step2) }, tom)).statusCode).toBe(200);
    const stale = await call('POST', '/v1/auth/2fa/verify', { challenge, code: totpAt(anew, step2 + 1) });
    expect([stale.statusCode, stale.json().error.code]).toEqual([401, 'challenge_expired']);
    // Recovery codes are replaced only with an authenticator code, never a recovery code.
    const codes = (await call('POST', '/v1/auth/2fa/recovery-codes', { code: totpAt(anew, step2 + 1) }, tom)).json().recoveryCodes as string[];
    expect((await call('POST', '/v1/auth/2fa/recovery-codes', { code: codes[0] }, tom)).statusCode).toBe(401);
  });

  it('refuses a 2FA reset where the person outranks the caller in another shared workspace', async () => {
    const ann = await signUp('Ann', 'ann@rank.test');
    const ben = await signUp('Ben', 'ben@rank.test');
    const toBen = (await call('POST', '/v1/invitations', { email: 'ben@rank.test', role: 'member' }, ann)).json().inviteUrl as string;
    expect((await call('POST', '/v1/auth/sign-in', { email: 'ben@rank.test', password: pass, invite: tokenFrom(toBen) })).json().invite).toBe('joined');
    const toAnn = (await call('POST', '/v1/invitations', { email: 'ann@rank.test', role: 'admin' }, ben)).json().inviteUrl as string;
    expect((await call('POST', '/v1/auth/sign-in', { email: 'ann@rank.test', password: pass, invite: tokenFrom(toAnn) })).json().invite).toBe('joined');
    const benId = (await call('GET', '/v1/auth/me', undefined, ben)).json().user.id as string;
    // Ann owns her workspace, where Ben is a member, but Ben owns the one where she is only an admin.
    expect((await call('POST', `/v1/members/${benId}/reset-2fa`, undefined, ann)).statusCode).toBe(403);
  });

  it('records the key once, with confirmation if 2FA users already exist, then refuses any other', async () => {
    // A fresh database whose API (key 9, from testConfig) already has a 2FA user.
    const fresh = await testApp();
    try {
      const inject = (method: 'GET' | 'POST', url: string, body?: object, token?: string) => fresh.app.inject({
        method, url, payload: body, remoteAddress: '10.8.0.1', headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      const t = (await inject('POST', '/v1/auth/sign-up', { name: 'Kai', email: 'kai@key.test', password: pass, workspaceName: 'Kai Co' })).json().token;
      const secret = b32((await inject('POST', '/v1/auth/2fa/setup', undefined, t)).json().secret);
      expect((await inject('POST', '/v1/auth/2fa/enable', { code: totpAt(secret, currentStep()) }, t)).statusCode).toBe(200);
      const right = Buffer.alloc(32, 9).toString('base64');
      const wrong = Buffer.alloc(32, 7).toString('base64');
      // 2FA users and no key recorded: refused without the operator's confirmation, and nothing is recorded.
      await expect(assertMfaKey(fresh.db, right)).rejects.toThrow(/MFA_RECORD_KEY=true/);
      expect((await fresh.pg.query('select count(*)::int as n from mfa_key_check')).rows[0]).toEqual({ n: 0 });
      // The app role can no longer read anyone's sealed secret to sample it.
      expect((await fresh.pg.query(`select count(*)::int as n from pg_proc where proname = 'auth_mfa_key_sample'`)).rows[0]).toEqual({ n: 0 });
      await assertMfaKey(fresh.db, right, { recordWithUsers: true });
      await assertMfaKey(fresh.db, right);
      await expect(assertMfaKey(fresh.db, wrong)).rejects.toThrow(/not the key this database was set up with/);
    } finally {
      await fresh.app.close();
    }
  });
});
