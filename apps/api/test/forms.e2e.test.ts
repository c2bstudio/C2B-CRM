import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { newId } from '@c2b/db';
import type { Form, Lead, PublicForm } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, body?: object, token?: string, from = `10.37.${Math.floor(++ip / 250)}.${ip % 250}`) =>
  app.inject({ method, url, payload: body, remoteAddress: from, headers: token ? { authorization: `Bearer ${token}` } : {} });

const PASSWORD = 'long enough pass';
let owner = '';
let member = '';
let other = '';

beforeAll(async () => {
  ({ app } = await testApp());
  const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@forms.test`, password: PASSWORD, workspaceName: `${name} Studio` })).json().token;
  owner = await signUp('ravi');
  other = await signUp('other');
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'member@forms.test', role: 'member' }, owner)).json();
  member = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'member', password: PASSWORD })).json().token;
  for (const f of [
    { key: 'budget_max', label: 'Most', type: 'number' }, { key: 'start', label: 'Start', type: 'date' }, { key: 'city', label: 'City', type: 'select', options: ['Chennai', 'Madurai'] },
    { key: 'agree', label: 'Agree', type: 'checkbox' }, { key: 'nick', label: 'Nick', type: 'text' },
  ]) expect((await call('POST', '/v1/custom-fields', { entity: 'lead', ...f }, owner)).statusCode).toBeLessThan(300);
});
afterAll(() => app?.close());

async function make(over: Record<string, unknown> = {}): Promise<Form> {
  const form = (await call('POST', '/v1/forms', { id: newId(), name: 'Contact us' }, owner)).json() as Form;
  if (!Object.keys(over).length) return form;
  const res = await call('PATCH', `/v1/forms/${form.id}`, { expectedRevision: form.revision, ...over }, owner);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}
const open = async (id: string) => (await call('GET', `/v1/public-forms/${id}`)).json() as PublicForm;
/** Sends as a visitor who opened the form ten seconds ago. */
async function send(id: string, values: Record<string, string>, over: Record<string, unknown> = {}, wait = 10_000) {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now - wait);
  let started = '';
  try { ({ started } = await open(id)); } finally { clock.mockRestore(); }
  return call('POST', `/v1/public-forms/${id}/submissions`, { id: newId(), started, values, ...over });
}
const leadsNamed = async (name: string) => ((await call('GET', `/v1/leads?q=${encodeURIComponent(name)}`, undefined, owner)).json().items) as Lead[];

const ALL = [
  { target: 'name', label: 'Name', required: true }, { target: 'email', label: 'Email', required: true }, { target: 'phone', label: 'Phone', required: false },
  { target: 'company', label: 'Company', required: false }, { target: 'service', label: 'Service', required: false, options: ['Website', 'App'] },
  { target: 'message', label: 'Message', required: false }, { target: 'custom:budget_max', label: 'Budget', required: false }, { target: 'custom:start', label: 'Start', required: false },
  { target: 'custom:city', label: 'City', required: false }, { target: 'custom:agree', label: 'I agree', required: true }, { target: 'custom:nick', label: 'Nick', required: false },
];

describe('building forms', () => {
  it('makes, edits and archives, with safe retries and no lost edits', async () => {
    const id = newId();
    const made = await call('POST', '/v1/forms', { id, name: 'Quote' }, owner);
    expect([made.statusCode, made.json().fields[0].target]).toEqual([201, 'name']);
    expect((await call('POST', '/v1/forms', { id, name: 'Quote' }, owner)).statusCode).toBe(200);
    const taken = await call('POST', '/v1/forms', { id, name: 'Other' }, owner);
    expect([taken.statusCode, taken.json().error.code]).toEqual([409, 'id_taken']);
    expect((await call('POST', '/v1/forms', { id, name: 'Quote' }, other)).statusCode).toBe(409);

    expect((await call('POST', '/v1/forms', { id: newId(), name: '' }, owner)).statusCode).toBe(400);
    const names = async (token: string) => ((await call('GET', '/v1/forms', undefined, token)).json() as { id: string }[]).map((f) => f.id);
    expect([(await names(member)).includes(id), await names(other)]).toEqual([true, []]);

    const edits = await Promise.all(['A', 'B'].map((name) => call('PATCH', `/v1/forms/${id}`, { expectedRevision: 0, name }, owner)));
    expect(edits.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const { revision } = (await call('GET', `/v1/forms/${id}`, undefined, member)).json();
    expect((await call('PATCH', `/v1/forms/${id}`, { expectedRevision: revision, archived: true }, owner)).json().archived).toBe(true);
    const gone = await call('GET', `/v1/public-forms/${id}`);
    expect([gone.statusCode, gone.json().error.code]).toEqual([404, 'form_closed']);
  });

  it('refuses bad forms, members and other workspaces', async () => {
    const form = await make();
    const patch = (body: object, token = owner) => call('PATCH', `/v1/forms/${form.id}`, { expectedRevision: form.revision, ...body }, token);
    const name = { target: 'name', label: 'Name', required: true };
    for (const fields of [[], [{ ...name, required: false }], [name, name], [name, { target: 'role', label: 'x', required: false }], [name, { target: 'custom:nope', label: 'x', required: false }],
      [name, { target: 'email', label: 'x', required: false, options: ['a'] }], [{ ...name, extra: 1 }]]) expect((await patch({ fields })).statusCode, JSON.stringify(fields)).toBe(400);
    for (const redirectUrl of ['http://a.test', 'javascript:alert(1)', 'nope']) expect((await patch({ redirectUrl })).statusCode).toBe(400);
    expect((await patch({ workspaceId: newId() })).statusCode).toBe(400);
    expect((await patch({ name: 'x' }, member)).statusCode).toBe(403);
    expect((await call('POST', '/v1/forms', { name: 'x' }, member)).statusCode).toBe(403);
    expect((await patch({ name: 'x' }, other)).statusCode).toBe(404);
    expect((await call('GET', `/v1/forms/${form.id}`, undefined, other)).statusCode).toBe(404);
    expect((await call('GET', '/v1/forms')).statusCode).toBe(401);
  });
});

describe('sending a form', () => {
  it('makes one lead with every mapped field and where the visitor came from', async () => {
    const form = await make({ fields: ALL, thankYou: 'Got it', redirectUrl: 'https://ravi.test/thanks' });
    const shown = await open(form.id);
    expect(shown).toMatchObject({ businessName: 'ravi Studio', name: 'Contact us' });
    expect(shown.fields.map((f) => f.type)).toEqual(['text', 'email', 'phone', 'text', 'select', 'long', 'number', 'date', 'select', 'checkbox', 'text']);
    const id = newId();
    const values = {
      name: 'தமிழ் Asha', email: 'Asha@Client.test', phone: '98400 12345', company: 'Acme', service: 'App', message: 'Hi\u0000 there',
      'custom:budget_max': '2500.5', 'custom:start': '2027-01-15', 'custom:city': 'Madurai', 'custom:agree': 'true', 'custom:nick': 'A', unknown: 'dropped',
    };
    const attribution = { utm_source: 'google', utm_campaign: 'diwali', landingPage: 'https://ravi.test/' };
    for (let i = 0; i < 2; i++) {
      const res = await send(form.id, values, { id, attribution });
      expect([res.statusCode, res.json()]).toEqual([200, { thankYou: 'Got it', redirectUrl: 'https://ravi.test/thanks' }]);
    }
    const found = await leadsNamed('Asha');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      name: 'தமிழ் Asha', phone: '+919840012345', companyName: 'Acme', source: 'Contact us', status: 'new', utm: attribution,
      details: { service: 'App', message: 'Hi there' }, custom: { budget_max: 2500.5, start: '2027-01-15', city: 'Madurai', agree: true, nick: 'A' },
    });
    expect((await call('GET', `/v1/forms/${form.id}`, undefined, owner)).json()).toMatchObject({ submissions: 1, lastSubmissionAt: expect.any(String) });
  });

  it('asks again when the questions changed since the visitor opened it', async () => {
    const form = await make({ fields: ALL });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 10_000);
    const { started } = await open(form.id).finally(() => clock.mockRestore());
    const edit = async (body: object) => expect((await call('PATCH', `/v1/forms/${form.id}`, { expectedRevision: (await call('GET', `/v1/forms/${form.id}`, undefined, owner)).json().revision, ...body }, owner)).statusCode).toBe(200);
    const values = { name: 'Dropped Answer', email: 'd@b.test', message: 'Call me', 'custom:agree': 'true' };
    const sent = (id = newId(), over = {}) => call('POST', `/v1/public-forms/${form.id}/submissions`, { id, started, values: { ...values, ...over } });
    const first = newId();
    expect((await sent(first, { name: 'Lost Reply' })).statusCode).toBe(200);
    await edit({ fields: ALL.filter((f) => f.target !== 'message') });
    const late = await sent();
    expect([late.statusCode, late.json().error.code]).toEqual([400, 'form_stale']);
    expect(await leadsNamed('Dropped Answer')).toEqual([]);
    // Its answer got lost, and the form changed before the next try.
    expect((await sent(first, { name: 'Lost Reply' })).statusCode).toBe(200);
    expect(await leadsNamed('Lost Reply')).toHaveLength(1);
    // Another thank-you text is no reason to ask again.
    await edit({ fields: ALL, thankYou: 'Cheers' });
    expect((await sent()).statusCode).toBe(200);
  });

  it('names the answer that is wrong', async () => {
    const form = await make({ fields: ALL });
    const good = { name: 'Bad Answers', email: 'a@b.test', 'custom:agree': 'true' };
    for (const [field, value] of [['name', '  '], ['email', 'nope'], ['email', ''], ['service', 'Other'], ['custom:budget_max', 'lots'], ['custom:start', '2027-02-31'], ['custom:city', 'Delhi'], ['custom:agree', 'false']] as const) {
      const res = await send(form.id, { ...good, [field]: value });
      expect([res.statusCode, res.json().error.field], `${field}=${value}`).toEqual([400, field]);
    }
    expect(await leadsNamed('Bad Answers')).toEqual([]);
  });

  it('an archived custom field drops off the form', async () => {
    const made = (await call('POST', '/v1/custom-fields', { entity: 'lead', key: 'temp', label: 'Temp', type: 'text' }, owner)).json();
    const form = await make({ fields: [ALL[0], { target: 'custom:temp', label: 'Temp', required: true }] });
    expect((await call('PATCH', `/v1/custom-fields/${made.id}`, { archived: true }, owner)).statusCode).toBe(200);
    expect((await open(form.id)).fields.map((f) => f.target)).toEqual(['name']);
    expect((await send(form.id, { name: 'No Temp' })).statusCode).toBe(200);
  });

  it('stops bots: instant sends, the hidden box and unsigned times', async () => {
    const form = await make();
    const values = { name: 'Robot', email: 'r@b.test' };
    const fast = await send(form.id, values, {}, 0);
    expect([fast.statusCode, fast.json().error.code]).toEqual([400, 'too_fast']);
    expect((await send(form.id, values, { homepage: 'http://spam.test' })).statusCode).toBe(200);
    const { started } = await open((await make()).id);
    for (const s of ['', '1700000000000.AAAA', started]) {
      const res = await send(form.id, values, { started: s });
      expect([res.statusCode, res.json().error.code]).toEqual([400, 'form_stale']);
    }
    expect((await send(form.id, values, { extra: 1 })).statusCode).toBe(400);
    expect(await leadsNamed('Robot')).toEqual([]);
  });

  it('limits a flood on one form and from one address', async () => {
    const form = await make();
    const codes: number[] = [];
    for (let i = 0; i < 62; i++) codes.push((await send(form.id, { name: 'Flood', email: 'f@b.test' })).statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(60);
    expect(codes.at(-1)).toBe(429);
    expect((await send(form.id.toUpperCase(), { name: 'Flood', email: 'f@b.test' })).statusCode).toBe(429); // the same form, spelled otherwise
    const from = await Promise.all(Array.from({ length: 21 }, () => call('POST', `/v1/public-forms/${newId()}/submissions`, { id: newId(), started: 'x', values: {} }, undefined, '10.99.0.2')));
    expect(from.filter((r) => r.statusCode === 429)).toHaveLength(1);
  });
});
