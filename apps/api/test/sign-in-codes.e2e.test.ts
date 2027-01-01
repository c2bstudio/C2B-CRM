import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { Features, Me, SignInResult } from '@c2b/schemas';
import { loadConfig } from '../src/config.js';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
let owner = '';
const PASSWORD = 'long enough pass';
const PHONE = '+919800000001';
const call = (method: 'GET' | 'POST', url: string, body?: object, token?: string) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.71.${Math.floor(++ip / 250)}.${ip % 250}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const member = async (email: string, role = 'member') => {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email, role }, owner)).json();
  return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'Member', password: PASSWORD })).json().token as string;
};
const signIn = async (email: string) => (await call('POST', '/v1/auth/sign-in', { email, password: PASSWORD })).json() as Extract<SignInResult, { mfaRequired: true }>;
const verify = (challenge: string, code: string) => call('POST', '/v1/auth/2fa/verify', { challenge, code });
const me = async (token: string) => (await call('GET', '/v1/auth/me', undefined, token)).json() as Me;
/** Lets a minute pass for the wait between two codes. */
const later = () => pg.query(`update mfa_phone_codes set sent_at = sent_at - interval '2 minutes'`);

const sent: { to: string; code: string; name: string }[] = [];
let answer: () => Response | Promise<never> = () => Response.json({ messages: [{ id: 'wamid.1' }] });
const last = () => sent.at(-1)!.code;
const turnOn = async (token: string, phone = PHONE) => {
  expect((await call('POST', '/v1/auth/2fa/phone', { phone }, token)).statusCode).toBe(204);
  const res = await call('POST', '/v1/auth/2fa/phone/enable', { code: last() }, token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().recoveryCodes as string[];
};

beforeAll(async () => {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(url).toBe('https://graph.facebook.com/v27.0/1234567/messages');
    expect(init.headers).toMatchObject({ authorization: 'Bearer a-lasting-token-for-tests' });
    const { to, template } = JSON.parse(String(init.body));
    expect(template.components.map((c: { parameters: { text: string }[] }) => c.parameters[0]!.text)).toEqual([expect.stringMatching(/^\d{6}$/), template.components[0].parameters[0].text]);
    sent.push({ to, code: template.components[0].parameters[0].text, name: template.name });
    return answer();
  });
  ({ app, pg } = await testApp({ config: { SIGNIN_WHATSAPP_NUMBER_ID: '1234567', SIGNIN_WHATSAPP_TOKEN: 'a-lasting-token-for-tests' } }));
  owner = (await call('POST', '/v1/auth/sign-up', { name: 'Owner', email: 'owner@codes.test', password: PASSWORD, workspaceName: 'Codes' })).json().token;
});
beforeEach(() => { answer = () => Response.json({ messages: [{ id: 'wamid.1' }] }); });
afterAll(async () => { vi.unstubAllGlobals(); await app?.close(); });

it('sends a code to a new number, then one at each sign-in', async () => {
  expect(((await call('GET', '/v1/features')).json() as Features).codes).toBe(true);
  const token = await member('asha@codes.test');
  expect((await call('POST', '/v1/auth/2fa/phone', { phone: '98000' }, token)).statusCode).toBe(400);
  expect((await call('POST', '/v1/auth/2fa/phone', { phone: PHONE, role: 'x' }, token)).statusCode).toBe(400);
  expect((await call('POST', '/v1/auth/2fa/phone', { phone: `+91${' '.repeat(100)}9800000001` }, token)).statusCode).toBe(400);
  for (const body of [{}, { code: 123456 }, { code: '123456', role: 'x' }]) expect((await call('POST', '/v1/auth/2fa/phone/enable', body, token)).statusCode).toBe(400);
  for (const body of [{}, { challenge: 1 }, { challenge: 'x.y', role: 'x' }]) expect((await call('POST', '/v1/auth/2fa/resend', body)).statusCode).toBe(400);
  expect(sent).toHaveLength(0);
  expect((await call('POST', '/v1/auth/2fa/phone', {}, token)).json().error.code).toBe('mfa_off');
  expect((await call('POST', '/v1/auth/2fa/phone', { phone: PHONE })).statusCode).toBe(401);

  expect((await call('POST', '/v1/auth/2fa/phone', { phone: '+91 98000 00001' }, token)).statusCode).toBe(204);
  expect(sent.at(-1)).toMatchObject({ to: '919800000001', name: 'sign_in_code' });
  const wrong = last() === '000000' ? '000001' : '000000';
  expect((await call('POST', '/v1/auth/2fa/phone/enable', { code: wrong }, token)).json().error.code).toBe('mfa_invalid');
  const on = await call('POST', '/v1/auth/2fa/phone/enable', { code: last() }, token);
  const { recoveryCodes } = on.json();
  expect(recoveryCodes).toHaveLength(10);
  expect(await me(token)).toMatchObject({ mfaEnabled: true, mfaPhone: '0001', mfaSetupRequired: false });
  expect((await call('POST', '/v1/auth/2fa/setup', {}, token)).statusCode).toBe(409);

  const step = await signIn('asha@codes.test');
  expect(step).toEqual({ mfaRequired: true, challenge: expect.any(String), whatsapp: { to: '0001', sent: true } });
  expect((await verify(step.challenge, wrong)).statusCode).toBe(401);
  const code = last();
  expect((await verify(step.challenge, code)).statusCode).toBe(200);
  expect((await verify(step.challenge, code)).statusCode).toBe(401);      // once
  expect((await verify(step.challenge, recoveryCodes[0])).statusCode).toBe(200);
});

it('sends another when asked, and says so when it cannot', async () => {
  const token = await member('ben@codes.test');
  const [spare] = await turnOn(token, '+919800000022');
  const step = await signIn('ben@codes.test');
  const first = last();
  const resend = () => call('POST', '/v1/auth/2fa/resend', { challenge: step.challenge });
  expect((await resend()).json().error.code).toBe('code_wait');
  await later();
  expect((await resend()).statusCode).toBe(204);
  expect((await verify(step.challenge, first)).statusCode).toBe(401);      // only the newest works
  await later();
  answer = () => Response.json({ error: { code: 131026, message: 'secret detail' } }, { status: 400 });
  const refused = await resend();
  expect([refused.statusCode, refused.json().error.code]).toEqual([502, 'whatsapp_failed']);
  expect(refused.body).not.toContain('secret detail');
  answer = () => Promise.reject(new Error('timeout'));                     // may have arrived all the same
  const unsure = await resend();
  expect(unsure.statusCode).toBe(204);
  await later();
  expect((await resend()).json().error.code).toBe('code_limit');           // five in an hour
  const again = await signIn('ben@codes.test');
  expect(again.whatsapp).toEqual({ to: '0022', sent: false });
  expect((await verify(again.challenge, spare!)).statusCode).toBe(200);
  expect((await call('POST', '/v1/auth/2fa/resend', { challenge: `${step.challenge}x` })).json().error.code).toBe('challenge_expired');
});

it('turns off with a code, after which an old challenge is worth nothing', async () => {
  const token = await member('chitra@codes.test');
  await turnOn(token, '+919800000033');
  const step = await signIn('chitra@codes.test');
  const off = await call('POST', '/v1/auth/2fa/disable', { code: last() }, token);
  expect(off.statusCode, off.body).toBe(204);
  expect(await me(token)).toMatchObject({ mfaEnabled: false, mfaPhone: null });
  await later();
  expect((await call('POST', '/v1/auth/2fa/resend', { challenge: step.challenge })).json().error.code).toBe('challenge_expired');
  expect((await verify(step.challenge, last())).json().error.code).toBe('challenge_expired');
  expect((await call('POST', '/v1/auth/sign-in', { email: 'chitra@codes.test', password: PASSWORD })).json().token).toBeTruthy();

  // Turned on again, asked twice at the same moment: once, and the recovery codes shown are the ones that work.
  expect((await call('POST', '/v1/auth/2fa/phone', { phone: '+919800000033' }, token)).statusCode).toBe(204);
  const both = await Promise.all([1, 2].map(() => call('POST', '/v1/auth/2fa/phone/enable', { code: last() }, token)));
  const won = both.filter((r) => r.statusCode < 300);
  const lost = both.filter((r) => r.statusCode >= 300);
  expect(won).toHaveLength(1);
  expect(lost).toHaveLength(1);
  expect([lost[0]!.statusCode, lost[0]!.json().error.code]).toEqual([409, 'mfa_enabled']);
  // The same number, set up again: a sign-in begun under the first setup stays worth nothing.
  await later();
  expect((await call('POST', '/v1/auth/2fa/resend', { challenge: step.challenge })).json().error.code).toBe('challenge_expired');
  const next = await signIn('chitra@codes.test');
  expect((await verify(next.challenge, won[0]!.json().recoveryCodes[0])).statusCode).toBe(200);
});

it('keeps owners and admins to an authenticator app', async () => {
  for (const token of [owner, await member('dev@codes.test', 'admin')]) {
    const res = await call('POST', '/v1/auth/2fa/phone', { phone: '+919800000044' }, token);
    expect([res.statusCode, res.json().error.code]).toEqual([403, 'app_required']);
  }
  // Became one between the code and typing it in.
  const raised = await member('fay@codes.test');
  expect(await me(raised)).toMatchObject({ needsApp: false });
  expect((await call('POST', '/v1/auth/2fa/phone', { phone: '+919800000045' }, raised)).statusCode).toBe(204);
  await pg.query(`update memberships set role = 'admin' where user_id = (select id from users where email = 'fay@codes.test')`);
  const late = await call('POST', '/v1/auth/2fa/phone/enable', { code: last() }, raised);
  expect([late.statusCode, late.json().error.code]).toEqual([403, 'app_required']);
  expect(await me(raised)).toMatchObject({ needsApp: true });
  const token = await member('esha@codes.test');
  await turnOn(token, '+919800000055');
  await pg.query(`update memberships set role = 'admin' where user_id = (select id from users where email = 'esha@codes.test')`);
  expect(await me(token)).toMatchObject({ mfaEnabled: true, mfaSetupRequired: true });
  expect((await signIn('esha@codes.test')).whatsapp?.sent).toBe(true);     // still asked for a code until they switch
});

it('sends one number at most five an hour, whoever asks', async () => {
  const people = [];
  for (let i = 0; i < 6; i++) people.push(await member(`p${i}@codes.test`));
  const got = [];
  for (const p of people) got.push((await call('POST', '/v1/auth/2fa/phone', { phone: '+919800000066' }, p)).statusCode);
  expect(got).toEqual([204, 204, 204, 204, 204, 429]);
});

it('strangers asking for codes to a number do not keep its owner out', async () => {
  const token = await member('gita@codes.test');
  await turnOn(token, '+919800000077');
  for (let i = 0; i < 6; i++) await call('POST', '/v1/auth/2fa/phone', { phone: '+919800000077' }, await member(`s${i}@codes.test`));
  expect((await signIn('gita@codes.test')).whatsapp).toEqual({ to: '0077', sent: true });
  // Two people who share a number share its five.
  const both = await member('hari@codes.test');
  await pg.query(`update users set mfa_enabled = true, mfa_phone = '+919800000077' where email = 'hari@codes.test'`);
  const got = [];
  for (let i = 0; i < 5; i++) { await later(); got.push((await signIn(i % 2 ? 'gita@codes.test' : 'hari@codes.test')).whatsapp!.sent); }
  expect(got).toEqual([true, true, true, true, false]);
  expect(both).toBeTruthy();
});

it('needs the number and the token together', () => {
  const env = { NODE_ENV: 'test', DATABASE_URL: 'postgres://x/y' };
  expect(() => loadConfig({ ...env, SIGNIN_WHATSAPP_NUMBER_ID: '1' })).toThrow(/together/);
  expect(loadConfig(env).SIGNIN_WHATSAPP_TOKEN).toBeUndefined();
});
