import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.27.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const PASSWORD = 'long enough pass';
let owner = '';
let member = '';
let viewer = '';
let other = '';

async function join(role: 'member' | 'viewer', email: string): Promise<string> {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email, role }, owner)).json();
  return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD })).json().token;
}

beforeAll(async () => {
  ({ app } = await testApp());
  owner = (await call('POST', '/v1/auth/sign-up', { name: 'Ravi', email: 'ravi@cf.test', password: PASSWORD, workspaceName: 'Ravi Studio' })).json().token;
  other = (await call('POST', '/v1/auth/sign-up', { name: 'Other', email: 'other@cf.test', password: PASSWORD, workspaceName: 'Other Co' })).json().token;
  member = await join('member', 'member@cf.test');
  viewer = await join('viewer', 'viewer@cf.test');
});
afterAll(() => app?.close());

describe('custom fields', () => {
  it('owners define fields of every type; members and viewers only read them', async () => {
    for (const [key, type, options] of [['budget', 'number'], ['industry', 'select', ['SaaS', 'Retail']], ['met_on', 'date'], ['vip', 'checkbox'], ['notes_x', 'text']] as const) {
      const res = await call('POST', '/v1/custom-fields', { entity: 'contact', key, label: key, type, ...(options && { options }) }, owner);
      expect([key, res.statusCode]).toEqual([key, 201]);
    }
    expect((await call('POST', '/v1/custom-fields', { entity: 'contact', key: 'nope', label: 'Nope', type: 'text' }, member)).statusCode).toBe(403);
    const list = (await call('GET', '/v1/custom-fields?entity=contact', undefined, viewer)).json();
    expect(list.map((f: { key: string }) => f.key)).toEqual(['budget', 'industry', 'met_on', 'vip', 'notes_x']);
    expect((await call('GET', '/v1/custom-fields', undefined, other)).json()).toEqual([]);
  });

  it('refuses a taken key, options on a non-dropdown, a dropdown without options, and unknown fields', async () => {
    const taken = await call('POST', '/v1/custom-fields', { entity: 'contact', key: 'budget', label: 'Again', type: 'text' }, owner);
    expect([taken.statusCode, taken.json().error.code]).toEqual([409, 'key_taken']);
    expect((await call('POST', '/v1/custom-fields', { entity: 'contact', key: 'x', label: 'X', type: 'text', options: ['a'] }, owner)).statusCode).toBe(400);
    expect((await call('POST', '/v1/custom-fields', { entity: 'contact', key: 'y', label: 'Y', type: 'select' }, owner)).statusCode).toBe(400);
    expect((await call('POST', '/v1/custom-fields', { entity: 'contact', key: 'z', label: 'Z', type: 'text', role: 'admin' }, owner)).statusCode).toBe(400);
    expect((await call('POST', '/v1/custom-fields', { entity: 'contact', key: 'Bad Key', label: 'Z', type: 'text' }, owner)).statusCode).toBe(400);
  });

  it('checks values by type on contacts, merges updates, and null clears one', async () => {
    const bad = [{ budget: 'lots' }, { industry: 'Mining' }, { met_on: '2026-02-30' }, { vip: 'yes' }, { unknown: 'x' }];
    for (const custom of bad) {
      const res = await call('POST', '/v1/contacts', { name: 'Bad', custom }, member);
      expect([JSON.stringify(custom), res.statusCode]).toEqual([JSON.stringify(custom), 400]);
    }
    const c = (await call('POST', '/v1/contacts', { name: 'Asha', custom: { budget: 50000, industry: 'SaaS', met_on: '2026-03-01', vip: true } }, member)).json();
    expect(c.custom).toEqual({ budget: 50000, industry: 'SaaS', met_on: '2026-03-01', vip: true });
    const u = (await call('PATCH', `/v1/contacts/${c.id}`, { custom: { notes_x: 'Prefers calls', vip: null } }, member)).json();
    expect(u.custom).toEqual({ budget: 50000, industry: 'SaaS', met_on: '2026-03-01', notes_x: 'Prefers calls' });
    expect((await call('PATCH', `/v1/contacts/${c.id}`, { custom: { budget: 1 } }, viewer)).statusCode).toBe(403);
  });

  it('an archived field hides from writes but keeps its values; restoring brings it back', async () => {
    const fields = (await call('GET', '/v1/custom-fields?entity=contact', undefined, owner)).json() as { id: string; key: string }[];
    const budget = fields.find((f) => f.key === 'budget')!;
    expect((await call('PATCH', `/v1/custom-fields/${budget.id}`, { archived: true, label: 'Budget (INR)' }, owner)).json())
      .toMatchObject({ archived: true, label: 'Budget (INR)', key: 'budget', type: 'number' });
    const c = (await call('GET', '/v1/contacts?q=Asha', undefined, owner)).json().items[0];
    expect(c.custom.budget).toBe(50000);
    expect((await call('PATCH', `/v1/contacts/${c.id}`, { custom: { budget: 1 } }, owner)).statusCode).toBe(400);
    expect((await call('PATCH', `/v1/custom-fields/${budget.id}`, { archived: false }, owner)).json().archived).toBe(false);
    expect((await call('PATCH', `/v1/contacts/${c.id}`, { custom: { budget: 1 } }, owner)).json().custom.budget).toBe(1);
    expect((await call('PATCH', `/v1/custom-fields/${budget.id}`, { label: 'Hacked' }, member)).statusCode).toBe(403);
    expect((await call('PATCH', `/v1/custom-fields/${budget.id}`, { label: 'Hacked' }, other)).statusCode).toBe(404);
  });

  it('works the same on companies and leads', async () => {
    await call('POST', '/v1/custom-fields', { entity: 'company', key: 'tier', label: 'Tier', type: 'select', options: ['Gold', 'Silver'] }, owner);
    await call('POST', '/v1/custom-fields', { entity: 'lead', key: 'urgent', label: 'Urgent', type: 'checkbox' }, owner);
    const co = await call('POST', '/v1/companies', { name: 'Acme', custom: { tier: 'Gold' } }, member);
    expect([co.statusCode, co.json().custom]).toEqual([201, { tier: 'Gold' }]);
    expect((await call('POST', '/v1/companies', { name: 'Bad', custom: { tier: 'Bronze' } }, member)).statusCode).toBe(400);
    const lead = await call('POST', '/v1/leads', { name: 'Lead', custom: { urgent: true } }, member);
    expect([lead.statusCode, lead.json().custom]).toEqual([201, { urgent: true }]);
    // A contact field is not a lead field.
    expect((await call('POST', '/v1/leads', { name: 'Lead', custom: { vip: true } }, member)).statusCode).toBe(400);
  });

  it('lists filter by one custom field, by its type', async () => {
    await call('POST', '/v1/contacts', { name: 'Bina', custom: { budget: 900, industry: 'Retail', vip: true } }, member);
    const names = async (url: string, token = viewer) => (await call('GET', url, undefined, token)).json().items.map((c: { name: string }) => c.name).sort();
    expect(await names('/v1/contacts?field=industry&value=saas')).toEqual(['Asha']);
    expect((await call('GET', '/v1/contacts?field=industry&value=%20saas', undefined, viewer)).json().filter).toEqual({ field: 'industry', value: 'saas' });
    expect((await call('GET', '/v1/contacts', undefined, viewer)).json().filter).toBeUndefined();
    expect(await names('/v1/contacts?field=budget&value=900')).toEqual(['Bina']);
    expect(await names('/v1/contacts?field=vip&value=true')).toEqual(['Bina']);
    expect(await names('/v1/contacts?field=vip&value=false')).toEqual(['Asha']);
    expect(await names('/v1/contacts?field=met_on&value=2026-03-01')).toEqual(['Asha']);
    expect(await names('/v1/contacts?field=notes_x&value=PREF')).toEqual(['Asha']);
    // A % in a text filter is a literal, not a wildcard.
    expect(await names('/v1/contacts?field=notes_x&value=%25')).toEqual([]);
    expect(await names('/v1/companies?field=tier&value=Gold')).toEqual(['Acme']);
    expect(await names('/v1/leads?field=urgent&value=true')).toEqual(['Lead']);
    for (const q of ['field=budget', 'value=1', 'field=budget&value=lots', 'field=vip&value=yes', 'field=met_on&value=2026-02-30', 'field=industry&value=Mining', 'field=nope&value=1', 'field=tier&value=Gold']) {
      expect([q, (await call('GET', `/v1/contacts?${q}`, undefined, viewer)).statusCode]).toEqual([q, 400]);
    }
    // Another workspace has no such field.
    expect((await call('GET', '/v1/contacts?field=industry&value=SaaS', undefined, other)).statusCode).toBe(400);
  });

  it('lead import reads custom cells by type and refuses rows it cannot read', async () => {
    await call('POST', '/v1/custom-fields', { entity: 'lead', key: 'deal', label: 'Deal', type: 'number' }, owner);
    await call('POST', '/v1/custom-fields', { entity: 'lead', key: 'plan', label: 'Plan', type: 'select', options: ['Basic', 'Pro'] }, owner);
    await call('POST', '/v1/custom-fields', { entity: 'lead', key: 'note', label: 'Note', type: 'text' }, owner);
    const ref = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const res = await call('POST', '/v1/leads/import', { rows: [
      { ref: ref(1), name: 'Imp One', custom: { deal: '1,20,000', plan: 'pro', urgent: 'Yes' } },
      { ref: ref(2), name: 'Imp Two', custom: { deal: '', plan: '' } },
      { ref: ref(3), name: 'Imp Bad', custom: { deal: 'lots' } },
      { ref: ref(4), name: 'Imp Bad', custom: { plan: 'Gold' } },
      { ref: ref(5), name: 'Imp Bad', custom: { vip: 'x' } },
    ] }, owner);
    expect(res.json()).toMatchObject({ created: 2, skipped: 0, failed: [{ index: 2 }, { index: 3 }, { index: 4 }] });
    const items = (await call('GET', '/v1/leads?q=Imp', undefined, owner)).json().items as { name: string; custom: object }[];
    expect(Object.fromEntries(items.map((l) => [l.name, l.custom]))).toEqual({ 'Imp One': { deal: 120000, plan: 'Pro', urgent: true }, 'Imp Two': {} });
    // An exact option wins over one that differs only in case.
    const plan = ((await call('GET', '/v1/custom-fields?entity=lead', undefined, owner)).json() as { id: string; key: string }[]).find((f) => f.key === 'plan')!;
    await call('PATCH', `/v1/custom-fields/${plan.id}`, { options: ['Basic', 'Pro', 'pro'] }, owner);
    await call('POST', '/v1/leads/import', { rows: [{ ref: ref(6), name: 'Imp Low', custom: { plan: 'pro' } }] }, owner);
    expect((await call('GET', '/v1/leads?field=plan&value=pro', undefined, owner)).json().items.map((l: { name: string }) => l.name)).toEqual(['Imp Low']);
    // A null character fails its row only; exponent numbers (as an export writes them) are read; the custom path is the same import.
    const more = await call('POST', '/v1/leads/import/custom', { rows: [
      { ref: ref(7), name: 'Imp Nul', custom: { note: 'a\u0000b' } },
      { ref: ref(8), name: 'Imp Exp', custom: { deal: '1e-7' } },
      { ref: ref(9), name: 'Imp Long', custom: { note: 'x'.repeat(1500) } },
    ] }, owner);
    expect(more.json()).toMatchObject({ created: 1, failed: [{ index: 0 }, { index: 2 }] });
    expect((await call('GET', '/v1/leads?field=deal&value=1E-7', undefined, owner)).json().items.map((l: { name: string }) => l.name)).toEqual(['Imp Exp']);
    // A record write with a null character is a 400, not a database error.
    expect((await call('POST', '/v1/leads', { name: 'Nul', custom: { note: 'a\u0000b' } }, owner)).statusCode).toBe(400);
  });
});
