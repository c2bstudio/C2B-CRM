import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { newId } from '@c2b/db';
import type { HomeNumbers, Reports } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: Awaited<ReturnType<typeof testApp>>['pg'];
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, body?: object, token?: string) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.38.${Math.floor(++ip / 250)}.${ip % 250}`, headers: token ? { authorization: `Bearer ${token}` } : {} });

const PASSWORD = 'long enough pass';
let owner = '';
let viewer = '';
let other = '';
let ws = '';
let me = '';
let contactId = '';

const report = async (from: string, to: string, token = viewer) => (await call('GET', `/v1/reports?from=${from}&to=${to}`, undefined, token)).json() as Reports;
const lead = async (created: string, over: { source?: string | null; status?: string; key?: boolean; deleted?: boolean } = {}) => {
  const id = newId();
  await pg.query(`insert into leads (id, workspace_id, name, source, status, created_at, intake_key_id, intake_ref, converted_at, deleted_at)
    values ($1, $2, 'L', $3, $4, ${created}, $5, $5, case when $4 = 'converted' then now() end, case when $6 then now() end)`,
  [id, ws, over.source ?? null, over.status ?? 'new', over.key ? newId() : null, over.deleted ?? false]);
  return id;
};
async function invoice(issued: string, paise: number, over: { currency?: string; status?: 'sent' | 'paid' | 'void'; due?: string } = {}) {
  const id = newId();
  const made = await call('POST', '/v1/invoices', { id, title: 'I', contactId, currency: over.currency ?? 'INR', items: [{ description: 'x', qty: 1, unitPaise: paise, taxRateBp: 1800 }] }, owner);
  expect(made.statusCode, made.body).toBe(201);
  expect((await call('PATCH', `/v1/invoices/${id}`, { status: 'sent' }, owner)).statusCode).toBe(200);
  if (over.status && over.status !== 'sent') expect((await call('PATCH', `/v1/invoices/${id}`, { status: over.status }, owner)).statusCode).toBe(200);
  // Only the clock is moved: issued invoices refuse it, so the guard is off for this one statement.
  await pg.exec(`alter table invoices disable trigger user; update invoices set issued_at = ${issued}, due_on = ${over.due ?? 'null'} where id = '${id}'; alter table invoices enable trigger user;`);
}

beforeAll(async () => {
  ({ app, pg } = await testApp());
  const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@reports.test`, password: PASSWORD, workspaceName: `${name} Studio` })).json().token;
  owner = await signUp('ravi');
  other = await signUp('other');
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'viewer@reports.test', role: 'viewer' }, owner)).json();
  viewer = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'viewer', password: PASSWORD })).json().token;
  const session = (await call('GET', '/v1/auth/me', undefined, owner)).json();
  ws = session.workspace.id;
  me = session.user.id;
  contactId = (await call('POST', '/v1/contacts', { name: 'Asha' }, owner)).json().id;
});
afterAll(() => app?.close());

describe('reports', () => {
  it('an empty workspace has zeros, not errors', async () => {
    expect((await call('GET', '/v1/reports/home', undefined, other)).json()).toEqual(
      { newLeads: 0, newLeadsBefore: 0, responseMinutes: null, proposalsSent: 0, proposalsAccepted: 0, pipeline: [], invoices: [] });
    expect(await report('2026-04-01', '2027-03-31', other)).toEqual({ from: '2026-04-01', to: '2027-03-31', sources: [], revenue: [], owners: [], receivables: [] });
  });

  it('counts by the workspace\'s days, with the financial year\'s edges in the right year', async () => {
    // Midnight in Kolkata is 18:30 UTC the day before.
    await lead(`'2025-03-31 18:29:59+00'`, { source: 'Google' });
    await lead(`'2025-03-31 18:30:00+00'`, { source: 'Google', status: 'converted' });
    await lead(`'2026-03-31 18:29:59+00'`, { source: ' Google ' });
    await lead(`'2026-03-31 18:30:00+00'`, { source: 'Google' });
    await lead(`'2025-06-01 00:00:00+00'`);
    await lead(`'2025-06-01 00:00:00+00'`, { source: 'Google', deleted: true });

    await invoice(`'2025-03-31 18:29:59+00'`, 99_00);
    await invoice(`'2025-03-31 18:30:00+00'`, 1000_00, { status: 'paid' });
    await invoice(`'2025-04-10 00:00:00+00'`, 500_00);
    await invoice(`'2025-04-11 00:00:00+00'`, 100_00, { currency: 'USD' });
    await invoice(`'2025-04-12 00:00:00+00'`, 700_00, { status: 'void' });
    await invoice(`'2026-03-31 18:29:59+00'`, 200_00);
    const year = await report('2025-04-01', '2026-03-31');
    expect(year.sources).toEqual([{ source: 'Google', leads: 2, converted: 1 }, { source: null, leads: 1, converted: 0 }]);
    expect(year.revenue).toEqual([
      { month: '2025-04', currency: 'INR', invoices: 2, taxablePaise: 1500_00, taxPaise: 270_00, totalPaise: 1770_00, paidPaise: 1180_00 },
      { month: '2025-04', currency: 'USD', invoices: 1, taxablePaise: 100_00, taxPaise: 18_00, totalPaise: 118_00, paidPaise: 0 },
      { month: '2026-03', currency: 'INR', invoices: 1, taxablePaise: 200_00, taxPaise: 36_00, totalPaise: 236_00, paidPaise: 0 },
    ]);
  });

  it('sorts what is owed by how late it is', async () => {
    const today = `(now() at time zone 'Asia/Kolkata')::date`;
    for (const [late, paise] of [[-1, 1_00], [0, 2_00], [1, 4_00], [30, 8_00], [31, 16_00], [60, 32_00], [61, 64_00], [90, 128_00], [91, 256_00]] as const) {
      await invoice('now()', paise * 100, { currency: 'EUR', due: `${today} - (${late})` });
    }
    const t = (n: number) => n * 100 * 1.18;
    expect((await report('2000-01-01', '2000-01-02')).receivables.find((r) => r.currency === 'EUR')).toEqual({
      currency: 'EUR', invoices: 9, notDuePaise: t(3_00), days30Paise: t(12_00), days60Paise: t(48_00), days90Paise: t(192_00), olderPaise: t(256_00), totalPaise: t(511_00) });
    const home = (await call('GET', '/v1/reports/home', undefined, viewer)).json() as HomeNumbers;
    expect(home.invoices.find((i) => i.currency === 'EUR')).toEqual({ currency: 'EUR', due: 2, duePaise: t(3_00), overdue: 7, overduePaise: t(508_00) });
  });

  it('home counts new leads, replies, proposals and the open pipeline', async () => {
    await lead(`now() - interval '40 days'`);
    const waits = [10, 30, 100];
    for (const [n, minutes] of waits.entries()) {
      const id = await lead(`now() - interval '2 days'`, { key: true });
      if (n === 0) await pg.query(`insert into notes (id, workspace_id, lead_id, kind, body, author_id, occurred_at) values ($1, $2, $3, 'call', 'x', $4, now() - interval '2 days' + make_interval(mins => $5))`, [newId(), ws, id, me, minutes]);
      else await pg.query(`insert into activities (id, workspace_id, lead_id, subject_type, subject_id, action, actor_type, actor_id, occurred_at) values ($1, $2, $3, 'lead', $3, 'lead.updated', 'user', $4, now() - interval '2 days' + make_interval(mins => $5))`, [newId(), ws, id, me, minutes]);
    }
    await lead(`now() - interval '1 day'`, { key: true });     // not answered yet
    for (const status of ['sent', 'accepted']) {
      const q = (await call('POST', '/v1/quotes', { id: newId(), title: 'P', contactId, items: [{ description: 'x', qty: 1, unitPaise: 100, taxRateBp: 0 }] }, owner)).json();
      await call('PATCH', `/v1/quotes/${q.id}`, { status: 'sent' }, owner);
      if (status === 'accepted') expect((await call('PATCH', `/v1/quotes/${q.id}`, { status }, owner)).statusCode).toBe(200);
    }
    const [pipeline] = (await call('GET', '/v1/pipelines', undefined, owner)).json();
    const [first, second] = pipeline.stages.filter((s: { kind: string }) => s.kind === 'open');
    const won = pipeline.stages.find((s: { kind: string }) => s.kind === 'won');
    const insert = (stage: string, paise: number, wonAt: string | null) => pg.query(`insert into deals (id, workspace_id, pipeline_id, stage_id, title, value_paise, owner_id, status, won_at)
      values ($1, $2, $3, $4, 'D', $5, $6, $7, $8)`, [newId(), ws, pipeline.id, stage, paise, me, wonAt ? 'won' : 'open', wonAt]);
    await insert(first.id, 100_00, null);
    await insert(first.id, 50_00, null);
    await insert(second.id, 7_00, null);
    await insert(won.id, 900_00, '2025-05-05T00:00:00Z');
    await insert(won.id, 1_00, '2024-05-05T00:00:00Z');

    // Past the minute an answer is kept.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      const home = (await call('GET', '/v1/reports/home', undefined, viewer)).json() as HomeNumbers;
      expect(home).toMatchObject({ newLeads: 4, newLeadsBefore: 1, responseMinutes: 30, proposalsSent: 2, proposalsAccepted: 1 });
      expect(home.pipeline.map((p) => [p.stageId, p.deals, p.valuePaise])).toEqual([[first.id, 2, 150_00], [second.id, 1, 7_00]]);
      expect((await report('2025-04-01', '2026-03-31')).owners).toEqual([{ ownerId: me, owner: 'ravi', currency: 'INR', deals: 1, valuePaise: 900_00 }]);
    } finally { clock.mockRestore(); }
  });

  it('keeps an answer for a minute, never for another workspace', async () => {
    const range = ['2023-01-01', '2023-01-31'] as const;
    expect((await report(...range)).sources).toEqual([]);
    await lead(`'2023-01-10 00:00:00+00'`, { source: 'Late' });
    expect((await report(...range)).sources).toEqual([]);
    expect((await report(...range, other)).sources).toEqual([]);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    try { expect((await report(...range)).sources).toHaveLength(1); } finally { clock.mockRestore(); }
  });

  it('refuses strangers and bad spans', async () => {
    expect((await call('GET', '/v1/reports/home')).statusCode).toBe(401);
    for (const q of ['', '?from=2026-01-01', '?from=2026-02-01&to=2026-01-01', '?from=2026-02-30&to=2026-03-01', '?from=2000-01-01&to=2026-01-01', '?from=2026-01-01&to=2026-01-02&x=1']) {
      expect((await call('GET', `/v1/reports${q}`, undefined, owner)).statusCode, q).toBe(400);
    }
  });
});
