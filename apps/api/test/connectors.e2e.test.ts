import { createRequire } from 'node:module';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId, sendWebhooks, webhookKey, type Db } from '@c2b/db';
import { API_SCOPES, CONNECTOR_SCOPES, WEBHOOK_EVENTS, type Webhook } from '@c2b/schemas';
import { testApp } from './helpers.js';

/* eslint-disable @typescript-eslint/no-explicit-any -- the connectors are plain JavaScript that Zapier and n8n load as it is. */
const load = createRequire(import.meta.url);
const zapier: any = load('../../../integrations/zapier/index.js');
const { C2bCrm }: any = load('../../../integrations/n8n/nodes/C2bCrm/C2bCrm.node.js');
const { C2bCrmTrigger, EVENTS: N8N_EVENTS }: any = load('../../../integrations/n8n/nodes/C2bCrm/C2bCrmTrigger.node.js');

const API = 'https://api.crm.test';
let app: NestFastifyApplication;
let pg: PGlite;
let db: Db;
let owner = '';
let key = '';
let ip = 0;
const inject = (method: string, url: string, headers: Record<string, string>, payload?: object, query?: any) =>
  app.inject({ method: method as 'GET', url: url.replace(API, ''), headers, payload, query, remoteAddress: `10.60.${Math.floor(++ip / 250)}.${ip % 250}` });
const mine = async (path: string) => (await inject('GET', path, { authorization: `Bearer ${owner}` })).json();

beforeAll(async () => {
  ({ app, pg, db } = await testApp());
  owner = (await inject('POST', '/v1/auth/sign-up', {}, { name: 'Ravi', email: 'ravi@connect.test', password: 'long enough pass', workspaceName: 'Ravi Studio' })).json().token;
  const made = await inject('POST', '/v1/api-keys', { authorization: `Bearer ${owner}` }, { id: newId(), name: 'Zapier', scopes: CONNECTOR_SCOPES });
  expect(made.statusCode, made.body).toBe(201);
  key = made.json().secret;
});
afterAll(() => app?.close());

/** What an event looks like when it reaches the address, headers and all. */
async function delivered(url: string): Promise<{ headers: Record<string, string>; body: string }[]> {
  const got: { headers: Record<string, string>; body: string }[] = [];
  await sendWebhooks(db, webhookKey(), async (to, headers, body) => { if (to === url) got.push({ headers, body }); return { status: 200, error: null }; });
  return got;
}

it('both know every event a key may hear, and no other', () => {
  const heard = Object.entries(WEBHOOK_EVENTS).filter(([, e]) => e.resource).map(([name]) => name).sort();
  expect(Object.keys(N8N_EVENTS).sort()).toEqual(heard);
  expect(Object.keys(zapier.triggers).filter((k) => k !== 'stage_choices').sort()).toEqual(heard.map((e) => e.replace('.', '_')).sort());
  expect(CONNECTOR_SCOPES.every((s) => API_SCOPES.includes(s))).toBe(true);
});

describe('Zapier', () => {
  class Failed extends Error { constructor(message: string, readonly code?: string, readonly status?: number) { super(message); } }
  const errors = { Error: Failed, ExpiredAuthError: class extends Failed {}, ThrottledError: class extends Failed {} };
  const bundle = (more: object = {}) => ({ authData: { apiUrl: `${API}/ `, apiKey: key }, inputData: {}, ...more });
  /** Stands in for Zapier: runs its middlewares around a real call to the API. */
  const z = (b: any): any => ({
    errors,
    request: async (options: any) => {
      let request = { headers: {}, ...options };
      for (const before of zapier.beforeRequest) request = await before(request, z(b), b);
      const res = await inject(request.method, request.url, request.headers, request.body, request.params);
      let response: any = { status: res.statusCode, content: res.body, data: res.body ? res.json() : undefined, request, getHeader: (h: string) => res.headers[h] };
      for (const after of zapier.afterResponse) response = await after(response, z(b), b);
      return response;
    },
  });
  const run = (fn: any, more: object = {}) => { const b = bundle(more); return fn(z(b), b); };

  it('says whose key it is, and why one does not work', async () => {
    expect(await run(zapier.authentication.test)).toMatchObject({ workspaceName: 'Ravi Studio', person: 'Ravi', scopes: CONNECTOR_SCOPES });
    await expect(run(zapier.authentication.test, { authData: { apiUrl: API, apiKey: `c2ba_${'x'.repeat(43)}` } })).rejects.toThrow('not valid or was revoked');
    await expect(run(zapier.authentication.test, { authData: { apiUrl: 'http://api.crm.test', apiKey: key } })).rejects.toThrow('https://');
  });

  it('sends the key to the CRM alone', () => {
    const b = bundle();
    expect(zapier.beforeRequest[0]({ url: 'https://api.crm.test.evil.example/v1/leads' }, z(b), b).headers).toBeUndefined();
  });

  it('adds and finds records', async () => {
    const { creates, searches, triggers } = zapier;
    const lead = await run(creates.create_lead.operation.perform, { inputData: { name: 'Asha Rao', email: 'asha@client.test', phone: '', notes: 'From an ad' } });
    expect(lead).toMatchObject({ name: 'Asha Rao', email: 'asha@client.test', phone: null });
    const contact = await run(creates.create_contact.operation.perform, { inputData: { name: 'Bala', email: 'bala@client.test' } });
    expect((await run(creates.create_company.operation.perform, { inputData: { name: 'Lotus Dental', domain: 'lotus.example' } })).name).toBe('Lotus Dental');
    const [stage] = await run(triggers.stage_choices.operation.perform);
    const deal = await run(creates.create_deal.operation.perform, { inputData: { title: 'Website', stage: stage.id, value: '50000.50', contactId: contact.id } });
    expect(deal).toMatchObject({ title: 'Website', valuePaise: 5000050, contactId: contact.id, stageId: stage.id.split('/')[1] });
    await expect(run(creates.create_deal.operation.perform, { inputData: { title: 'Website', stage: stage.id, value: '50,000' } })).rejects.toThrow('not a number');
    expect(await run(creates.create_task.operation.perform, { inputData: { title: 'Call Asha', dueOn: '2030-01-05', dueTime: '14:30' } })).toMatchObject({ title: 'Call Asha', dueOn: '2030-01-05' });
    expect((await run(searches.find_contact.operation.perform, { inputData: { q: 'bala@client.test' } })).map((c: any) => c.id)).toEqual([contact.id]);
    expect((await run(searches.find_lead.operation.perform, { inputData: { q: 'Asha' } })).map((l: any) => l.id)).toEqual([lead.id]);
    await expect(run(creates.create_contact.operation.perform, { inputData: { name: 'X', email: 'not an email' } })).rejects.toThrow();
  });

  it('adds a record once for the same unique value, and each time without one', async () => {
    const add = (step: string, inputData: object, more: object = {}) => run(zapier.creates[step].operation.perform, { inputData, meta: { zap: { id: '1' } }, ...more });
    const first = await add('create_company', { name: 'Kiran', unique: 'order-1' });
    expect((await add('create_company', { name: 'Kiran', unique: 'order-1' })).id).toBe(first.id);
    const others = [await add('create_company', { name: 'Kiran', unique: 'order-2' }), await add('create_contact', { name: 'Kiran', unique: 'order-1' }), await add('create_company', { name: 'Kiran', unique: '' }), await add('create_company', { name: 'Kiran' })];
    expect(new Set([first, ...others].map((r) => r.id)).size).toBe(5);
    for (const c of Object.values<any>(zapier.creates)) expect(c.operation.inputFields.at(-1)).toMatchObject({ key: 'unique' });
  });

  it('shows examples for every trigger, shaped like the real event', async () => {
    for (const [name, trigger] of Object.entries<any>(zapier.triggers)) {
      if (name === 'stage_choices') continue;
      for (const found of await run(trigger.operation.performList)) expect(Object.keys(found), name).toEqual(Object.keys(trigger.operation.sample));
    }
    const [lead] = await run(zapier.triggers.lead_created.operation.performList);
    expect(lead.name).toBe('Asha Rao');
  });

  it('subscribes, hears, and unsubscribes, twice if need be', async () => {
    const { performSubscribe, performUnsubscribe, perform, sample } = zapier.triggers.lead_created.operation;
    const targetUrl = 'https://hooks.zapier.example/abc';
    const subscribeData = await run(performSubscribe, { targetUrl });
    expect((await run(performSubscribe, { targetUrl })).id).toBe(subscribeData.id);
    await run(zapier.creates.create_lead.operation.perform, { inputData: { name: 'Heard' } });
    const [event] = await delivered(targetUrl);
    const [record] = perform(null, { cleanedRequest: JSON.parse(event!.body) });
    expect(record.name).toBe('Heard');
    expect(Object.keys(sample).filter((k) => !(k in record))).toEqual([]);
    expect(await run(performUnsubscribe, { targetUrl, subscribeData })).toMatchObject({ status: 204 });
    expect(await run(performUnsubscribe, { targetUrl, subscribeData })).toMatchObject({ status: 404 });
    expect(((await mine('/v1/webhooks')) as Webhook[]).map((w) => w.id)).not.toContain(subscribeData.id);
  });
});

describe('n8n', () => {
  const saved: Record<string, any> = {};
  const URL = 'https://n8n.example/webhook/1';
  const node: Record<string, any> = {};
  const context = (params: Record<string, any>, more: object = {}): any => ({
    getContext: () => node,
    getInputData: () => [{ json: {} }],
    getNodeParameter: (name: string, _i?: number, fallback?: unknown) => params[name] ?? fallback,
    getCredentials: async () => ({ apiUrl: `${API}/`, apiKey: key }),
    continueOnFail: () => false,
    getExecutionId: () => 'e1',
    runIndex: 0,
    getWorkflowStaticData: () => saved,
    getNodeWebhookUrl: () => URL,
    helpers: {
      httpRequestWithAuthentication: async (_name: string, o: any) => {
        const res = await inject(o.method, o.url, { authorization: `Bearer ${key}` }, o.body, o.qs);
        const data = res.body ? res.json() : '';
        if (res.statusCode >= 400) throw Object.assign(new Error(`Request failed with ${res.statusCode}`), { httpCode: String(res.statusCode), context: { data } });
        return data;
      },
    },
    ...more,
  });
  const run = async (params: Record<string, any>, more?: object) => (await new C2bCrm().execute.call(context(params, more)))[0].map((o: any) => o.json);

  it('adds, changes, reads and removes records', async () => {
    const [made] = await run({ resource: 'contact', operation: 'create', name: 'Chitra', fields: { email: 'chitra@client.test', phone: '' } });
    expect(made).toMatchObject({ name: 'Chitra', email: 'chitra@client.test', phone: null });
    expect((await run({ resource: 'contact', operation: 'update', recordId: made.id, fields: { name: 'Chitra S' } }))[0].name).toBe('Chitra S');
    expect((await run({ resource: 'contact', operation: 'get', recordId: made.id }))[0].name).toBe('Chitra S');
    expect((await run({ resource: 'contact', operation: 'getAll', q: 'chitra', limit: 5 })).map((c: any) => c.id)).toEqual([made.id]);
    expect(await run({ resource: 'contact', operation: 'delete', recordId: made.id })).toEqual([{ deleted: true }]);
    await expect(run({ resource: 'contact', operation: 'get', recordId: made.id })).rejects.toThrow(/not found/i);
    expect((await run({ resource: 'contact', operation: 'get', recordId: made.id }, { continueOnFail: () => true }))[0].error).toMatch(/not found/i);

    const [stage] = await new C2bCrm().methods.loadOptions.getStages.call(context({}));
    const [deal] = await run({ resource: 'deal', operation: 'create', title: 'App', stage: stage.value, fields: { value: 1000 } });
    expect(deal).toMatchObject({ title: 'App', valuePaise: 100000 });
    await expect(run({ resource: 'deal', operation: 'create', title: 'App', stage: stage.value, fields: { value: '50,000' } })).rejects.toThrow('not a number');
    expect((await run({ resource: 'task', operation: 'create', title: 'Ring back', fields: { priority: 'high' } }))[0]).toMatchObject({ title: 'Ring back', priority: 'high' });
  });

  it('adds a record once when the node is run again after a failure, and again in the next round of a loop', async () => {
    const twice = { getInputData: () => [{ json: {} }, { json: {} }] };
    let fail = true;
    const params = { resource: 'company', operation: 'create', name: 'Once', fields: { phone: '' } };
    const c = context(params, twice);
    const real = c.helpers.httpRequestWithAuthentication;
    let calls = 0;
    c.helpers.httpRequestWithAuthentication = (name: string, o: any) => { if (++calls === 2 && fail) throw new Error('cut off'); return real(name, o); };
    await expect(new C2bCrm().execute.call(c)).rejects.toThrow('cut off');
    fail = false;
    const count = async () => (await run({ resource: 'company', operation: 'getAll', q: 'Once', limit: 50 })).length;
    await new C2bCrm().execute.call(c);
    expect(await count()).toBe(2);
    await run(params, { runIndex: 1 });
    expect(await count()).toBe(3);
  });

  it('a round that went on past an error does not lend its ids to the next one', async () => {
    const go = { continueOnFail: () => true };
    const params = { resource: 'company', operation: 'create', name: 'Round one', fields: {} };
    const first = context(params, { ...go, runIndex: 5 });
    const real = first.helpers.httpRequestWithAuthentication;
    first.helpers.httpRequestWithAuthentication = async (name: string, o: any) => { await real(name, o); throw new Error('no answer'); };
    expect((await new C2bCrm().execute.call(first))[0][0].json.error).toBe('no answer');
    expect(await run({ ...params, name: 'Round two' }, { ...go, runIndex: 6 })).toMatchObject([{ name: 'Round two' }]);
    expect(await run({ ...params, name: 'Round three' }, { ...go, getExecutionId: () => 'e2', runIndex: 6 })).toMatchObject([{ name: 'Round three' }]);
  });

  it('sends the key over https only', async () => {
    await expect(run({ resource: 'lead', operation: 'getAll' }, { getCredentials: async () => ({ apiUrl: 'http://api.crm.test', apiKey: key }) })).rejects.toThrow('https://');
  });

  it('reads past the first page', async () => {
    for (let i = 0; i < 3; i++) await run({ resource: 'company', operation: 'create', name: `Paged ${i}` });
    const page = (limit: number) => run({ resource: 'company', operation: 'getAll', q: 'Paged', limit });
    expect(await page(2)).toHaveLength(2);
    let calls = 0;
    const one = context({ resource: 'company', operation: 'getAll', q: 'Paged', returnAll: true });
    const real = one.helpers.httpRequestWithAuthentication;
    one.helpers.httpRequestWithAuthentication = (name: string, o: any) => { calls++; return real(name, { ...o, qs: { ...o.qs, limit: 1 } }); };
    expect((await new C2bCrm().execute.call(one))[0].map((o: any) => o.json.name).sort()).toEqual(['Paged 0', 'Paged 1', 'Paged 2']);
    expect(calls).toBeGreaterThan(2);
  });

  it('hears only what the CRM signed', async () => {
    const trigger = new C2bCrmTrigger();
    const { checkExists, create, delete: remove } = trigger.webhookMethods.default;
    const at = (more: object = {}) => context({ events: ['task.completed', 'lead.created'] }, more);
    expect(await checkExists.call(at())).toBe(false);
    expect(await create.call(at())).toBe(true);
    expect(await checkExists.call(at())).toBe(true);
    expect(await checkExists.call(context({ events: ['lead.created'] }))).toBe(false);
    const first = saved.webhookId;
    expect(await create.call(at())).toBe(true);
    expect(((await mine('/v1/webhooks')) as Webhook[]).filter((w) => w.url === URL).map((w) => w.id)).toEqual([saved.webhookId]);
    expect(saved.webhookId).not.toBe(first);

    await run({ resource: 'lead', operation: 'create', name: 'Signed for' });
    const [event] = await delivered(URL);
    let status = 0;
    const arrive = (headers: object, body: string) => trigger.webhook.call(at({
      getHeaderData: () => headers, getBodyData: () => JSON.parse(body), getRequestObject: () => ({ rawBody: Buffer.from(body) }),
      getResponseObject: () => ({ status: (s: number) => { status = s; return { send: () => ({ end: () => undefined }) }; } }),
    }));
    expect((await arrive(event!.headers, event!.body)).workflowData[0][0].json).toMatchObject({ event: 'lead.created', name: 'Signed for' });
    expect(await arrive(event!.headers, event!.body.replace('Signed for', 'Forged'))).toEqual({ noWebhookResponse: true });
    expect(status).toBe(401);
    expect(await arrive({ ...event!.headers, 'webhook-timestamp': '1' }, event!.body)).toEqual({ noWebhookResponse: true });

    // Removed by hand in the CRM first: still fine.
    await inject('DELETE', `/v1/webhooks/${saved.webhookId}`, { authorization: `Bearer ${owner}` });
    expect(await remove.call(at())).toBe(true);
    expect(saved).toEqual({});
  });
});

it('a person is not a key', async () => {
  const res = await inject('GET', '/v1/key', { authorization: `Bearer ${owner}` });
  expect([res.statusCode, res.json().error.code]).toEqual([403, 'not_a_key']);
  expect((await pg.query('select 1 from api_keys')).rows).toHaveLength(1);
});
