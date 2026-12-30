import type { PGlite } from '@electric-sql/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import type { PartnerAccount, PartnerCourse, PartnerEntryPage, PartnerHome, PartnerPayoutRow, PartnerRow } from '@c2b/schemas';
import { testApp } from './helpers.js';
import { QUESTIONS } from '../src/partners/course.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
let [us, partner, member, shop] = ['', '', '', ''];
const PASSWORD = 'long enough pass';
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, body?: object, token = partner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.66.0.${++ip}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const code = async (res: ReturnType<typeof call>) => { const r = await res; return `${r.statusCode} ${r.body ? r.json().error?.code : ''}`.trim(); };
const signUp = async (name: string, ref?: string) => {
  const res = await call('POST', '/v1/auth/sign-up', { name, email: `${name}@partners.test`, password: PASSWORD, workspaceName: `${name} Studio`, ...(ref !== undefined && { ref }) }, '');
  expect(res.statusCode, res.body).toBe(201);
  return res.json().token as string;
};
const agencyOf = async (token: string) => (await pg.query<{ a: string }>('select agency_id as a from workspaces where id = $1', [(await call('GET', '/v1/auth/me', undefined, token)).json().workspace.id])).rows[0]!.a;
const home = async () => (await call('GET', '/v1/partner')).json() as PartnerHome;

beforeAll(async () => {
  ({ app, pg } = await testApp());
  us = await signUp('us');
  partner = await signUp('partner');
  await pg.query('insert into product_operator (workspace_id) values ($1)', [(await call('GET', '/v1/auth/me', undefined, us)).json().workspace.id]);
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'member@partners.test', role: 'admin' })).json();
  member = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'member', password: PASSWORD }, '')).json().token;
});
afterAll(() => app?.close());

it('an owner joins once and gets a code', async () => {
  expect(await home()).toMatchObject({ me: null, tiers: [{ key: 'registered', minAccounts: 0, rateBp: 1000 }, { key: 'silver' }, { key: 'gold' }] });
  expect(await code(call('POST', '/v1/partner', undefined, member))).toBe('403 forbidden');
  expect(await code(call('GET', '/v1/partner', undefined, member))).toBe('403 forbidden');
  const joined = (await call('POST', '/v1/partner')).json() as PartnerHome;
  expect(joined.me).toMatchObject({ code: expect.stringMatching(/^[a-z0-9]{8}$/), tier: 'registered', rateBp: 1000, paying: 0, waitingPaise: 0, duePaise: 0, paidPaise: 0, certifiedAt: null });
  expect(((await call('POST', '/v1/partner')).json() as PartnerHome).me!.code).toBe(joined.me!.code);
});

it('the course certifies whoever passes, and keeps the answers to itself', async () => {
  expect(await code(call('GET', '/v1/partner/course', undefined, member))).toBe('403 forbidden');
  const res = await call('GET', '/v1/partner/course');
  const course = res.json() as PartnerCourse;
  expect(res.body).not.toContain('answer"');
  const right = QUESTIONS.map((q) => q.answer);
  expect(course.questions).toHaveLength(right.length);
  expect(await code(call('POST', '/v1/partner/course', { answers: [0] }))).toBe('400 invalid_input');
  expect(await code(call('POST', '/v1/partner/course', { answers: right }, us))).toBe('409 not_a_partner');
  const off = right.map((a, i) => (i < 2 ? (a + 1) % 3 : a));
  expect((await call('POST', '/v1/partner/course', { answers: off })).json()).toEqual({ passed: false, wrong: [0, 1] });
  expect((await home()).me!.certifiedAt).toBeNull();
  expect((await call('POST', '/v1/partner/course', { answers: right })).json()).toEqual({ passed: true, wrong: [] });
  expect((await home()).me).toMatchObject({ certifiedName: 'partner', certifiedAt: expect.any(String) });
});

it('a sign-up by the link earns once it pays, and a refund takes it back', async () => {
  const { me } = await home();
  shop = await signUp('shop', me!.code);
  // A link that is broken or unknown stops nobody.
  await signUp('lost', '<script>');
  await signUp('stray', 'zzzzzzzz');
  expect((await call('GET', '/v1/partner/accounts')).json()).toMatchObject([{ name: 'shop Studio', source: 'link', paying: false, earnedPaise: 0 }]);
  const sub = newId();
  await pg.query(`insert into subscriptions (id, agency_id, plan, period, gateway, gateway_id, status, started_at, created_by) select $1, $2, 'growth', 'monthly', 'razorpay', 'sub_1', 'active', now(), id from users where email = 'shop@partners.test'`, [sub, await agencyOf(shop)]);
  await pg.query(`select billing_paid($1, 'plan', $2, 'pay_1', 'INR', 124900, now() - interval '31 days')`, [newId(), sub]);
  await pg.query(`select billing_paid($1, 'plan', $2, 'pay_2', 'INR', 124900, now())`, [newId(), sub]);
  expect((await home()).me).toMatchObject({ paying: 1, waitingPaise: 10585, duePaise: 10585, paidPaise: 0 });
  await pg.query(`select billing_refunded('razorpay', 'pay_2', 124900)`);
  expect((await home()).me).toMatchObject({ waitingPaise: 0, duePaise: 10585 });
  const page = (await call('GET', '/v1/partner/entries')).json() as PartnerEntryPage;
  expect(page).toMatchObject({ nextCursor: null, items: [{ kind: 'reversal', amountPaise: -10585, account: 'shop Studio' }, { kind: 'commission' }, { kind: 'commission', amountPaise: 10585, basePaise: 105847, paid: false }] });
  expect(await code(call('GET', '/v1/partner/entries?cursor=nope'))).toBe('400 invalid_input');
  expect(((await call('GET', '/v1/partner/accounts')).json() as PartnerAccount[])[0]!.earnedPaise).toBe(10585);
  expect(await code(call('GET', '/v1/partner/entries', undefined, member))).toBe('403 forbidden');
});

it('only we credit by hand, pay and stop', async () => {
  const { me } = await home();
  const id = await agencyOf(partner);
  const payout = { id: newId(), amountPaise: 10585, reference: 'UTR 123', asOf: new Date().toISOString() };
  for (const work of [() => call('GET', '/v1/partners'), () => call('GET', '/v1/partners/payouts?from=2026-01-01&to=2026-12-31'), () => call('POST', '/v1/partners/referrals', { code: me!.code, email: 'lost@partners.test' }),
    () => call('POST', '/v1/partners/referrals/remove', { email: 'shop@partners.test' }), () => call('POST', `/v1/partners/${id}/payouts`, payout), () => call('PATCH', `/v1/partners/${id}`, { stopped: false })]) {
    expect(await code(work())).toBe('403 forbidden');
  }
  expect(((await call('GET', '/v1/partners', undefined, us)).json() as PartnerRow[])).toMatchObject([{ id, name: 'partner Studio', email: 'partner@partners.test', accounts: 1, paying: 1, duePaise: 10585 }]);

  const credit = (email: string, c = me!.code) => code(call('POST', '/v1/partners/referrals', { code: c, email }, us));
  expect(await credit('lost@partners.test', 'zzzzzzzz')).toBe('404 not_found');
  expect(await credit('nobody@partners.test')).toBe('404 not_found');
  expect(await credit('partner@partners.test')).toBe('409 self_referral');
  expect(await credit('lost@partners.test', 'x')).toMatch(/^400/);
  expect(await credit('LOST@partners.test', ` ${me!.code.toUpperCase()} `)).toBe('204');
  expect(await code(call('POST', '/v1/partners/referrals/remove', { email: 'lost@partners.test' }, us))).toBe('204');
  expect(await code(call('POST', '/v1/partners/referrals/remove', { email: 'lost@partners.test' }, us))).toBe('404 not_found');

  const pay = (over: object = {}, to = id) => code(call('POST', `/v1/partners/${to}/payouts`, { ...payout, ...over }, us));
  expect(await pay({ amountPaise: 5 })).toBe('409 stale');
  expect(await pay({ asOf: '2020-01-01T00:00:00Z' })).toBe('409 nothing_due');
  expect(await pay({ reference: ' ' })).toMatch(/^400/);
  expect(await pay({}, newId())).toBe('409 nothing_due');
  expect(await Promise.all([pay(), pay()])).toEqual(['204', '204']);
  expect(await pay({ reference: 'other' })).toBe('409 id_taken');
  expect(await pay({ id: newId() })).toBe('409 nothing_due');
  expect((await home()).me).toMatchObject({ duePaise: 0, paidPaise: 10585 });
  expect((await call('GET', '/v1/partner/payouts')).json()).toMatchObject([{ amountPaise: 10585, reference: 'UTR 123' }]);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(Date.now());
  expect((await call('GET', `/v1/partners/payouts?from=${today}&to=${today}`, undefined, us)).json() as PartnerPayoutRow[]).toMatchObject([{ partner: 'partner Studio', amountPaise: 10585, entries: 1 }]);
  expect((await pg.query("select 1 from audit_logs where action = 'partner_payout.recorded'")).rows).toHaveLength(1);
  expect(await code(call('POST', '/v1/partners/referrals/remove', { email: 'shop@partners.test' }, us))).toBe('409 paid_out');

  expect(await code(call('PATCH', `/v1/partners/${id}`, { stopped: true }, us))).toBe('204');
  expect(await code(call('PATCH', `/v1/partners/${newId()}`, { stopped: true }, us))).toBe('404 not_found');
  expect(await code(call('PATCH', '/v1/partners/not-a-uuid', { stopped: true }, us))).toBe('404 not_found');
  expect(await code(call('POST', '/v1/partners/not-a-uuid/payouts', payout, us))).toBe('404 not_found');
  expect((await home()).me!.stoppedAt).not.toBeNull();
  await signUp('late', me!.code);
  expect((await call('GET', '/v1/partner/accounts')).json()).toHaveLength(1);
});
