import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId, sendWebhooks, webhookKey, type Db, type WebhookPost } from '@c2b/db';
import { API_SCOPES, WEBHOOK_EVENTS, type ApiScope, type IssuedApiKey, type IssuedWebhook, type Webhook, type WebhookDelivery, type WebhookDeliveryPage } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let db: Db;
let ip = 0;
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const call = (method: Method, url: string, body?: object, token?: string, from?: string) =>
  app.inject({ method, url, payload: body, remoteAddress: from ?? `10.44.${Math.floor(++ip / 250)}.${ip % 250}`, headers: token ? { authorization: `Bearer ${token}` } : {} });

const PASSWORD = 'long enough pass';
let owner = '';
let admin = '';
let adminId = '';
let member = '';
let other = '';

const makeKey = async (scopes: readonly ApiScope[], token = owner): Promise<IssuedApiKey> => {
  const res = await call('POST', '/v1/api-keys', { id: newId(), name: 'Zapier', scopes }, token);
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
};
const makeHook = async (over: object = {}, token = owner): Promise<IssuedWebhook> => {
  const res = await call('POST', '/v1/webhooks', { id: newId(), url: 'https://hooks.example.com/in', events: ['lead.created'], ...over }, token);
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
};
const log = async (id: string) => ((await call('GET', `/v1/webhooks/${id}/deliveries`, undefined, owner)).json() as WebhookDeliveryPage).items;

beforeAll(async () => {
  ({ app, pg, db } = await testApp());
  owner = (await call('POST', '/v1/auth/sign-up', { name: 'Ravi', email: 'ravi@api.test', password: PASSWORD, workspaceName: 'Ravi Studio' })).json().token;
  other = (await call('POST', '/v1/auth/sign-up', { name: 'Other', email: 'other@api.test', password: PASSWORD, workspaceName: 'Other Co' })).json().token;
  const join = async (role: string, email: string) => {
    const { inviteUrl } = (await call('POST', '/v1/invitations', { email, role }, owner)).json();
    return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD })).json().token as string;
  };
  admin = await join('admin', 'admin@api.test');
  member = await join('member', 'member@api.test');
  adminId = (await call('GET', '/v1/profile', undefined, admin)).json().id;
});
afterAll(() => app?.close());

describe('an assistant (Model Context Protocol)', () => {
  const V = '2026-07-28';
  afterAll(() => pg.query('update api_keys set revoked_at = now() where revoked_at is null')); // a workspace has 50 at most
  const rpc = (token: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, version: string | null = V) => app.inject({
    method: 'POST', url: '/v1/mcp', remoteAddress: `10.45.0.${++ip % 250}`,
    payload: { jsonrpc: '2.0', id: 7, method, params: { ...params, ...(version && { _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} } }) } },
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', ...(version && { 'mcp-protocol-version': version, 'mcp-method': method, ...(params.name ? { 'mcp-name': String(params.name) } : {}) }), ...headers },
  });
  const use = async (token: string, name: string, args: object) => {
    const res = await rpc(token, 'tools/call', { name, arguments: args });
    expect(res.statusCode, res.body).toBe(200);
    const { content, isError } = res.json().result as { content: { text: string }[]; isError: boolean };
    return { isError, text: content[0]!.text };
  };

  it('offers what the key allows, without deleting or webhooks', async () => {
    const names = async (scopes: readonly ApiScope[]) => {
      const res = await rpc((await makeKey(scopes)).secret, 'tools/list');
      expect(res.json().result).toMatchObject({ resultType: 'complete', cacheScope: 'private' });
      return res.json().result.tools as { name: string; inputSchema: { type: string; properties: object; required: string[] } }[];
    };
    expect((await names(['leads:read'])).map((t) => t.name)).toEqual(['list_leads', 'get_lead']);
    const all = await names(API_SCOPES);
    expect(new Set(all.map((t) => t.name)).size).toBe(all.length);
    // Every route is there under a name of its own, and none takes an id both in its address and its body, where one would hide the other.
    const { paths } = (await call('GET', '/v1/openapi.json')).json() as { paths: Record<string, Record<string, { requestBody?: { content: Record<string, { schema: { properties?: object } }> } }>> };
    const routes = Object.entries(paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({ path, method, op })));
    expect(all).toHaveLength(routes.filter((r) => r.method !== 'delete' && !/webhooks|\/v1\/key$/.test(r.path)).length);
    expect(routes.filter((r) => r.path.includes('{id}') && 'id' in (r.op.requestBody?.content['application/json']?.schema.properties ?? {})).map((r) => r.path)).toEqual([]);
    expect(paths['/v1/mcp']).toBeUndefined();
    expect(all.filter((t) => /delete|webhook/.test(t.name))).toEqual([]);
    for (const t of all) expect(Object.keys(t.inputSchema.properties).length, t.name).toBeGreaterThan(0);
    expect(all.find((t) => t.name === 'add_lead')!.inputSchema.required).toEqual(['requestKey', 'name']);
    expect(all.find((t) => t.name === 'add_lead')!.inputSchema.properties).not.toHaveProperty('id');
  });

  it('adds, changes and finds records as the key\'s person, and explains a refusal', async () => {
    const key = (await makeKey(['leads:read', 'leads:write'])).secret;
    const added = await use(key, 'add_lead', { requestKey: 'lead Meera 1', name: 'Meera', email: 'meera@lead.test' });
    expect(added.isError, added.text).toBe(false);
    const { id } = JSON.parse(added.text) as { id: string };
    expect(JSON.parse((await use(key, 'change_lead', { id, name: 'Meera K' })).text)).toMatchObject({ id, name: 'Meera K' });
    expect(JSON.parse((await use(key, 'list_leads', { q: 'Meera', limit: 5 })).text).items).toMatchObject([{ id }]);
    const again = { requestKey: 'lead Once 1', name: 'Once' };
    const twice = await Promise.all([1, 2].map(() => use(key, 'add_lead', again)));
    for (const r of [...twice, await use(key, 'add_lead', again)]) expect(JSON.parse(r.text), r.text).toMatchObject({ id: JSON.parse(twice[0]!.text).id, name: 'Once' });
    expect(JSON.parse((await use(key, 'list_leads', { q: 'Once' })).text).items).toHaveLength(1);
    // The same text in another workspace is another record; without one nothing is added.
    const elsewhere = JSON.parse((await use((await makeKey(['leads:read', 'leads:write'], other)).secret, 'add_lead', again)).text);
    expect(elsewhere).toMatchObject({ name: 'Once' });
    expect(elsewhere.id).not.toBe(JSON.parse(twice[0]!.text).id);
    for (const requestKey of [undefined, 'short', 7, 'x'.repeat(201)]) expect(await use(key, 'add_lead', { requestKey, name: 'No key' })).toMatchObject({ isError: true, text: expect.stringContaining('requestKey') });
    expect(await use(key, 'add_lead', { requestKey: 'lead empty 1', name: '' })).toMatchObject({ isError: true, text: expect.stringContaining('invalid_input') });
    expect(await use(key, 'add_lead', { requestKey: 'lead admin 1', name: 'A', role: 'admin' })).toMatchObject({ isError: true, text: expect.stringContaining('Unknown fields: role') });
    expect(await use(key, 'get_lead', { id: '..' })).toMatchObject({ isError: true, text: expect.stringContaining('not_found') });
    expect(await use(key, 'get_lead', { id: '../contacts' })).toMatchObject({ isError: true, text: expect.stringContaining('not_found') });
    expect(await use((await makeKey(['leads:read'], other)).secret, 'get_lead', { id })).toMatchObject({ isError: true, text: expect.stringContaining('not_found') });
    expect((await rpc(key, 'tools/call', { name: 'list_invoices', arguments: {} })).json().error.code).toBe(-32602);
    expect((await call('GET', `/v1/leads/${id}`, undefined, owner)).json().name).toBe('Meera K');
  });

  it('speaks with older and newer clients, and refuses the rest', async () => {
    const key = (await makeKey(['leads:read'])).secret;
    expect((await rpc(key, 'server/discover')).json().result).toMatchObject({ supportedVersions: expect.arrayContaining([V, '2025-11-25']), capabilities: { tools: {} } });
    expect((await rpc(key, 'initialize', { protocolVersion: '2025-06-18' }, {}, null)).json().result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'c2b-crm' } });
    expect((await rpc(key, 'tools/list', {}, { 'mcp-protocol-version': '2025-06-18' }, null)).json().result.tools).toHaveLength(2);
    expect((await app.inject({ method: 'POST', url: '/v1/mcp', headers: { authorization: `Bearer ${key}` }, payload: { jsonrpc: '2.0', method: 'notifications/initialized' } })).statusCode).toBe(202);
    const wrong = async (res: ReturnType<typeof rpc>) => { const r = await res; return [r.statusCode, r.json().error.code]; };
    expect(await wrong(rpc(key, 'tools/list', {}, {}, '1900-01-01'))).toEqual([400, -32022]);
    expect(await wrong(rpc(key, 'tools/list', {}, { 'mcp-method': 'ping' }))).toEqual([400, -32020]);
    const bare = { _meta: { 'io.modelcontextprotocol/protocolVersion': V } };
    expect(await wrong(app.inject({ method: 'POST', url: '/v1/mcp', headers: { authorization: `Bearer ${key}`, 'mcp-protocol-version': V, 'mcp-method': 'tools/list' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: bare } }))).toEqual([400, -32602]);
    for (const payload of [[], { id: 1, method: 'tools/list' }]) expect(await wrong(app.inject({ method: 'POST', url: '/v1/mcp', headers: { authorization: `Bearer ${key}` }, payload }))).toEqual([400, -32600]);
    expect(await wrong(rpc(key, 'resources/list'))).toEqual([404, -32601]);
    expect(await wrong(rpc(key, 'tools/list', {}, { origin: 'https://evil.test' }))).toEqual([403, 'bad_origin']);
    expect(await wrong(rpc(owner, 'tools/list'))).toEqual([403, 'not_a_key']); // a person's own session is not for this
    expect(await wrong(rpc(`c2ba_${'x'.repeat(43)}`, 'tools/list'))).toEqual([401, 'invalid_api_key']);
    expect((await call('GET', '/v1/mcp')).statusCode).toBe(405);
  });
});

describe('API keys', () => {
  it('open every documented route, and only with the scope it names', async () => {
    const doc = (await call('GET', '/v1/openapi.json')).json() as { paths: Record<string, Record<string, { summary: string; description: string; parameters: { name: string }[]; requestBody?: object }>>; webhooks: object };
    expect(Object.keys(doc.webhooks)).toEqual(Object.keys(WEBHOOK_EVENTS));
    expect(doc.webhooks).toMatchObject({ 'lead.created': { post: { security: [] } } });
    const all = (await makeKey(API_SCOPES)).secret;
    const seen = new Set<string>();
    for (const [path, methods] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (path === '/v1/key') continue;
        const scope = /scope (\S+)\.$/.exec(op.description)![1] as ApiScope;
        seen.add(scope);
        const url = path.replace(/\{\w+\}/g, newId());
        const send = (token: string) => call(method.toUpperCase() as Method, url, method === 'post' || method === 'patch' ? {} : undefined, token);
        const without = (await makeKey(API_SCOPES.filter((s) => s !== scope))).secret;
        const refused = await send(without);
        expect([refused.statusCode, refused.json().error.code], `${method} ${path}`).toEqual([403, 'missing_scope']);
        const allowed = await send(all);
        expect(method === 'get' && !path.includes('{') ? [200] : method === 'post' ? [400] : [400, 404], `${method} ${path} ${allowed.body}`).toContain(allowed.statusCode);
        if (['post', 'patch'].includes(method)) expect(op.requestBody, `${method} ${path}`).toBeDefined();
      }
    }
    expect([...seen].sort()).toEqual([...API_SCOPES].sort());
    expect(doc.paths['/v1/leads']!.get!.parameters.map((p) => p.name)).toContain('cursor');
  });

  it('do the work as their person, and the record says a key did it', async () => {
    const { key, secret } = await makeKey(['contacts:read', 'contacts:write'], admin);
    expect(key).toMatchObject({ name: 'Zapier', actsAs: 'admin', revokedAt: null, scopes: ['contacts:read', 'contacts:write'] });
    const made = await call('POST', '/v1/contacts', { name: 'From Zapier', email: 'z@client.test' }, secret);
    expect(made.statusCode, made.body).toBe(201);
    expect((await call('GET', `/v1/contacts/${made.json().id}`, undefined, secret)).json().name).toBe('From Zapier');
    const { rows } = await pg.query(`select actor_type, actor_id from audit_logs where entity_id = $1 and action = 'contact.created'`, [made.json().id]);
    expect(rows).toEqual([{ actor_type: 'api_key', actor_id: key.id }]);
    expect((await call('GET', '/v1/api-keys', undefined, owner)).json().find((k: { id: string }) => k.id === key.id).lastUsedAt).not.toBeNull();

    // Made less than an admin, its key does less too; gone, it does nothing.
    const webhooksKey = (await makeKey(['webhooks:read', 'webhooks:write', 'leads:read'], admin)).secret;
    const [hers, ours, byHand] = [await makeHook({}, webhooksKey), await makeHook(), await makeHook({}, admin)];
    expect((await call('GET', '/v1/webhooks', undefined, webhooksKey)).statusCode).toBe(200);
    expect((await call('PATCH', `/v1/members/${adminId}`, { role: 'viewer' }, owner)).statusCode).toBeLessThan(300);
    expect((await call('GET', '/v1/webhooks', undefined, webhooksKey)).statusCode).toBe(403);
    // Nobody answers any more for what that key set up, or they themselves, so it stops too.
    const on = Object.fromEntries(((await call('GET', '/v1/webhooks', undefined, owner)).json() as Webhook[]).map((w) => [w.id, w.active]));
    expect([on[hers.id], on[byHand.id], on[ours.id]]).toEqual([false, false, true]);
    for (const w of [hers, ours, byHand]) await call('DELETE', `/v1/webhooks/${w.id}`, undefined, owner);
    expect((await call('POST', '/v1/contacts', { name: 'No' }, secret)).statusCode).toBe(403);
    expect((await call('GET', '/v1/contacts', undefined, secret)).statusCode).toBe(200);
    // What they made signed in ends with them as well, unless someone else has saved it since.
    expect((await call('PATCH', `/v1/members/${adminId}`, { role: 'admin' }, owner)).statusCode).toBeLessThan(300);
    const [gone, taken] = [await makeHook({}, admin), await makeHook({}, admin)];
    expect((await call('PATCH', `/v1/webhooks/${taken.id}`, { events: ['deal.won'], expectedRevision: 0 }, owner)).statusCode).toBe(200);
    expect((await call('DELETE', `/v1/members/${adminId}`, undefined, owner)).statusCode).toBeLessThan(300);
    const left = Object.fromEntries(((await call('GET', '/v1/webhooks', undefined, owner)).json() as Webhook[]).map((w) => [w.id, w.active]));
    expect([left[gone.id], left[taken.id]]).toEqual([false, true]);
    for (const w of [gone, taken]) await call('DELETE', `/v1/webhooks/${w.id}`, undefined, owner);
    expect((await call('GET', '/v1/contacts', undefined, secret)).statusCode).toBe(401);
    expect((await call('GET', '/v1/api-keys', undefined, owner)).json().find((k: { id: string }) => k.id === key.id).actsAs).toBeNull();
  });

  it('that may write but not read learn only which record they changed', async () => {
    const key = await makeKey(['invoices:write', 'leads:write']);
    const invoice = (await call('POST', '/v1/invoices', { id: newId(), title: 'Private', notes: 'Between us' }, owner)).json();
    await pg.query(`update invoices set create_hash = null where id = $1`, [invoice.id]); // as from before keys
    for (const res of [
      await call('PATCH', `/v1/invoices/${invoice.id}`, {}, key.secret),
      await call('POST', '/v1/invoices', { id: invoice.id, title: 'Anything' }, key.secret),
    ]) {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().id).toBe(invoice.id);
      expect(Object.keys(res.json()).filter((k) => !['id', 'revision'].includes(k))).toEqual([]);
    }
    const refused = await call('PATCH', `/v1/invoices/${invoice.id}`, { status: 'paid' }, key.secret);
    expect([refused.statusCode, refused.json().error.message]).toEqual([409, 'This does not fit the record as it is now']);
    const lead = await call('POST', '/v1/leads', { name: 'Asha' }, key.secret);
    expect([lead.statusCode, Object.keys(lead.json())]).toEqual([201, ['id']]);
    await call('DELETE', `/v1/api-keys/${key.key.id}`, undefined, owner);
  });

  it('take the webhooks they set up along when revoked, unless a person made them theirs', async () => {
    const key = await makeKey(['webhooks:write', 'leads:read']);
    const second = await makeKey(['webhooks:write', 'leads:read']);
    const [mine, kept, theirs] = [await makeHook({}, key.secret), await makeHook({}, key.secret), await makeHook()];
    const edit = (id: string, over: object, token: string) => call('PATCH', `/v1/webhooks/${id}`, { expectedRevision: 0, ...over }, token);
    expect((await edit(kept.id, { events: ['lead.created', 'deal.won'] }, owner)).statusCode).toBe(200);
    // What another key or a person answers for it does not change, so revoking it leaves nothing of it behind.
    for (const [id, by] of [[mine.id, second], [theirs.id, key]] as const) {
      expect((await edit(id, { active: true }, by.secret)).json().error.code).toBe('not_yours');
      expect((await call('DELETE', `/v1/webhooks/${id}`, undefined, by.secret)).json().error.code).toBe('not_yours');
    }
    const same = { id: newId(), url: 'https://hooks.example.com/in', events: ['lead.created'] };
    const made = await call('POST', '/v1/webhooks', same, key.secret);
    expect([made.statusCode, (await call('POST', '/v1/webhooks', same, key.secret)).statusCode, (await call('POST', '/v1/webhooks', same, second.secret)).statusCode]).toEqual([201, 200, 409]);
    expect((await call('DELETE', `/v1/webhooks/${same.id}`, undefined, key.secret)).statusCode).toBe(204); // its own it may
    expect((await call('DELETE', `/v1/api-keys/${key.key.id}`, undefined, owner)).statusCode).toBe(200);
    const on = Object.fromEntries(((await call('GET', '/v1/webhooks', undefined, owner)).json() as Webhook[]).map((w) => [w.id, w.active]));
    expect([on[mine.id], on[kept.id], on[theirs.id]]).toEqual([false, true, true]);
    // One from before, that nobody answers for: saving it as it is makes it theirs.
    await pg.query('update webhooks set created_by = null where id = $1', [theirs.id]);
    const look = async () => ((await call('GET', '/v1/webhooks', undefined, owner)).json() as Webhook[]).find((w) => w.id === theirs.id);
    expect(await look()).toMatchObject({ active: true, ownerless: true });
    expect((await edit(theirs.id, { url: theirs.url }, owner)).json()).toMatchObject({ active: true, ownerless: false });
    // Someone who may no longer manage webhooks does not answer for it either.
    const { rows: [had] } = await pg.query<{ user_id: string; role: string }>('select m.user_id, m.role from memberships m join webhooks w on w.workspace_id = m.workspace_id and w.created_by = m.user_id where w.id = $1', [theirs.id]);
    await pg.query(`insert into users (id, email, name) values ($1, 'lower@hook.test', 'Lower')`, [key.key.id]);
    await pg.query(`insert into memberships (id, workspace_id, user_id, role) select $1, workspace_id, $1, 'member' from webhooks where id = $2`, [key.key.id, theirs.id]);
    await pg.query('update webhooks set created_by = $1 where id = $2', [key.key.id, theirs.id]);
    expect(await look()).toMatchObject({ ownerless: true });
    await pg.query('update webhooks set created_by = $1 where id = $2', [had!.user_id, theirs.id]);
    await pg.query('delete from memberships where id = $1', [key.key.id]);
    // A person may turn it on again.
    expect((await edit(mine.id, { expectedRevision: 1, active: true }, owner)).json()).toMatchObject({ active: true });
    for (const w of [mine, kept, theirs]) await call('DELETE', `/v1/webhooks/${w.id}`, undefined, owner);
    await call('DELETE', `/v1/api-keys/${second.key.id}`, undefined, owner);
  });

  it('bill a proposal only when they may read it', async () => {
    const quote = (await call('POST', '/v1/quotes', { title: 'Secret prices', items: [{ description: 'Design', qty: 1, unitPaise: 500_000, taxRateBp: 0 }] }, owner)).json();
    await pg.query(`update quotes set status = 'accepted', sent_at = now(), accepted_at = now() where id = $1`, [quote.id]);
    const blindKey = await makeKey(['invoices:read', 'invoices:write']);
    const blind = await call('POST', '/v1/invoices', { quoteId: quote.id }, blindKey.secret);
    expect([blind.statusCode, blind.json().error.code]).toEqual([403, 'missing_scope']);
    expect(blind.body).not.toContain('Secret prices');
    const key = await makeKey(['invoices:read', 'invoices:write', 'proposals:read']);
    expect((await call('POST', '/v1/invoices', { quoteId: quote.id }, key.secret)).json()).toMatchObject({ title: 'Secret prices', quoteId: quote.id });
    expect((await call('POST', '/v1/invoices', { title: 'Own words' }, blindKey.secret)).statusCode).toBe(201);
    for (const k of [blindKey, key]) await call('DELETE', `/v1/api-keys/${k.key.id}`, undefined, owner); // a workspace has room for 50
  });

  it('reach nothing else, and stop at once when revoked', async () => {
    const { key, secret } = await makeKey(API_SCOPES);
    for (const [method, url] of [['GET', '/v1/api-keys'], ['POST', '/v1/api-keys'], ['GET', '/v1/members'], ['GET', '/v1/profile'], ['GET', '/v1/auth/me'], ['POST', '/v1/leads/import'], ['GET', '/v1/reports/home']] as const) {
      const refused = await call(method, url, method === 'POST' ? {} : undefined, secret);
      expect([refused.statusCode, refused.json().error.code], url).toEqual([403, 'not_in_api']);
    }
    expect((await call('DELETE', `/v1/api-keys/${key.id}`, undefined, other)).statusCode).toBe(404);
    expect((await call('DELETE', `/v1/api-keys/${key.id}`, undefined, owner)).json().revokedAt).not.toBeNull();
    expect((await call('DELETE', `/v1/api-keys/${key.id}`, undefined, owner)).statusCode).toBe(200);
    const after = await call('GET', '/v1/leads', undefined, secret);
    expect([after.statusCode, after.json().error.code]).toEqual([401, 'invalid_api_key']);
  });

  it('are made by owners and admins with sensible values, and limited per key', async () => {
    expect((await call('POST', '/v1/api-keys', { id: newId(), name: 'x', scopes: ['leads:read'] }, member)).statusCode).toBe(403);
    expect((await call('GET', '/v1/api-keys', undefined, member)).statusCode).toBe(403);
    for (const bad of [{ name: '' }, { scopes: [] }, { scopes: ['everything'] }, { scopes: ['leads:read', 'leads:read'] }, { role: 'owner' }, { id: 'x' }]) {
      expect((await call('POST', '/v1/api-keys', { id: newId(), name: 'x', scopes: ['leads:read'], ...bad }, owner)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    // Asked for again, there is still one key, and its secret is not shown twice.
    const again = { id: newId(), name: 'Once', scopes: ['leads:read'] };
    expect((await call('POST', '/v1/api-keys', again, owner)).statusCode).toBe(201);
    const second = await call('POST', '/v1/api-keys', again, owner);
    expect([second.statusCode, second.json().error.code]).toEqual([409, 'already_made']);
    expect(second.body).not.toContain('c2ba_');
    expect((await call('POST', '/v1/api-keys', again, other)).json().error.code).toBe('id_reused');
    const busy = (await makeKey(['leads:read'])).secret;
    const quiet = (await makeKey(['leads:read'])).secret;
    for (let i = 0; i < 12; i++) await Promise.all(Array.from({ length: 10 }, () => call('GET', '/v1/leads?limit=1', undefined, busy)));
    const over = await call('GET', '/v1/leads', undefined, busy);
    expect([over.statusCode, Number(over.headers['retry-after']) > 0]).toEqual([429, true]);
    expect((await call('GET', '/v1/leads', undefined, quiet)).statusCode).toBe(200);
    // Guessing from one address is cut short.
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await call('GET', '/v1/leads', undefined, `c2ba_${String(i).padStart(43, 'x')}`, '10.99.0.1')).statusCode);
    expect([codes[0], codes.at(-1)]).toEqual([401, 429]);
  });
});

describe('webhooks', () => {
  const answer = (status: number) => {
    const got: { headers: Record<string, string>; body: string }[] = [];
    const post: WebhookPost = async (_url, headers, body) => { got.push({ headers, body }); return { status, error: status < 300 ? null : 'http' }; };
    return { got, send: () => sendWebhooks(db, webhookKey(), post) };
  };

  it('tell of a new lead, keep a log, and send a failed one again under the same id', async () => {
    const hook = await makeHook();
    expect(hook.secret).toMatch(/^whsec_/);
    const lead = (await call('POST', '/v1/leads', { name: 'Asha' }, owner)).json();
    const down = answer(500);
    expect(await down.send()).toBe(1);
    const [failed] = await log(hook.id);
    expect(failed).toMatchObject({ event: 'lead.created', status: 'pending', attempts: 1, lastStatus: 500, lastError: 'http', data: { id: lead.id, name: 'Asha' } });
    await pg.query(`update webhook_deliveries set status = 'failed' where id = $1`, [failed!.id]);
    const again = `/v1/webhooks/${hook.id}/deliveries/${failed!.id}/again`;
    const seen = { expectedRevision: 0 };
    expect((await call('POST', again, undefined, owner)).statusCode).toBe(400);
    expect((await call('POST', again, seen, member)).statusCode).toBe(403);
    expect((await call('POST', again, seen, other)).statusCode).toBe(404);
    // Not to an address they were not shown, and not while the last try may still answer.
    expect((await call('POST', again, { expectedRevision: 1 }, owner)).json().error.code).toBe('stale');
    await pg.query(`update webhook_deliveries set claim = $2, next_at = now() + interval '1 minute' where id = $1`, [failed!.id, newId()]);
    expect((await call('POST', again, seen, owner)).json().error.code).toBe('still_out');
    await pg.query(`update webhook_deliveries set next_at = now() where id = $1`, [failed!.id]);
    expect((await call('POST', again, seen, owner)).json()).toMatchObject({ status: 'pending', attempts: 0 });
    expect((await call('POST', again, seen, owner)).statusCode).toBe(200); // pressed twice, sent once
    const up = answer(200);
    expect(await up.send()).toBe(1);
    expect(up.got[0]!.headers['webhook-id']).toBe(down.got[0]!.headers['webhook-id']);
    expect((await log(hook.id))[0]).toMatchObject({ status: 'sent', nextAt: null });

    for (const [token, status] of [[member, 403], [other, 404]] as const) expect((await call('POST', `/v1/webhooks/${hook.id}/test`, undefined, token)).statusCode).toBe(status);
    for (const bad of ['limit=0', 'limit=101', 'cursor=x', 'page=2']) expect((await call('GET', `/v1/webhooks/${hook.id}/deliveries?${bad}`, undefined, owner)).statusCode, bad).toBe(400);
    expect((await call('POST', `/v1/webhooks/${hook.id}/test`, undefined, owner)).json()).toMatchObject({ event: 'ping', status: 'pending' } satisfies Partial<WebhookDelivery>);
    expect(await up.send()).toBe(1);
    const first = (await call('GET', `/v1/webhooks/${hook.id}/deliveries?limit=1`, undefined, owner)).json() as WebhookDeliveryPage;
    const second = (await call('GET', `/v1/webhooks/${hook.id}/deliveries?limit=1&cursor=${first.nextCursor}`, undefined, owner)).json() as WebhookDeliveryPage;
    expect([first.items[0]!.event, second.items[0]!.event, second.nextCursor]).toEqual(['ping', 'lead.created', null]);
    expect((await call('DELETE', `/v1/webhooks/${hook.id}`, undefined, owner)).statusCode).toBe(204);
  });

  it('are over once a change is saved: a call that was out is waited for', async () => {
    for (const change of ['delete', { url: 'https://new.example.com/x' }, { active: false }] as const) {
      const hook = await makeHook();
      await call('POST', '/v1/leads', { name: 'Asha' }, owner);
      let saved = false;
      let saving!: Promise<{ statusCode: number }>;
      await sendWebhooks(db, webhookKey(), async () => {
        saving = (change === 'delete' ? call('DELETE', `/v1/webhooks/${hook.id}`, undefined, owner) : call('PATCH', `/v1/webhooks/${hook.id}`, { expectedRevision: 0, ...change }, owner))
          .then((r) => { saved = true; return r; });
        await new Promise((done) => setTimeout(done, 1500));
        expect(saved, JSON.stringify(change)).toBe(false);
        return { status: 200, error: null };
      });
      expect((await saving).statusCode).toBeLessThan(300);
      await call('DELETE', `/v1/webhooks/${hook.id}`, undefined, owner);
    }
  });

  it('are waited for too when an admin steps down or leaves by themselves', async () => {
    const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'stepdown@api.test', role: 'admin' }, owner)).json();
    const token = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'Kim', password: PASSWORD })).json().token as string;
    const { id } = (await call('GET', '/v1/profile', undefined, token)).json();
    const key = await makeKey(['webhooks:write', 'leads:read'], token);
    const hook = await makeHook({}, key.secret);
    await call('POST', '/v1/leads', { name: 'Asha' }, owner);
    let saved = false;
    let saving!: Promise<{ statusCode: number }>;
    await sendWebhooks(db, webhookKey(), async () => {
      saving = call('PATCH', `/v1/members/${id}`, { role: 'viewer' }, token).then((r) => { saved = true; return r; });
      await new Promise((done) => setTimeout(done, 1500));
      expect(saved).toBe(false);
      return { status: 200, error: null };
    });
    expect((await saving).statusCode).toBe(204);
    await call('DELETE', `/v1/webhooks/${hook.id}`, undefined, owner);
    await call('DELETE', `/v1/api-keys/${key.key.id}`, undefined, owner);
  });

  it('are changed one edit at a time; a retried create gives the same one', async () => {
    const body = { id: newId(), url: 'https://hooks.example.com/a', events: ['deal.won'] };
    const both = await Promise.all([call('POST', '/v1/webhooks', body, owner), call('POST', '/v1/webhooks', body, owner)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 201]);
    expect(both[0]!.json().secret).toBe(both[1]!.json().secret);
    expect((await call('POST', '/v1/webhooks', { ...body, events: ['deal.lost'] }, owner)).json().error.code).toBe('id_taken');
    expect((await call('POST', '/v1/webhooks', body, other)).json().error.code).toBe('id_taken');
    const edit = (over: object, token = owner) => call('PATCH', `/v1/webhooks/${body.id}`, over, token);
    const race = await Promise.all([edit({ expectedRevision: 0, active: false }), edit({ expectedRevision: 0, newSecret: true })]);
    expect(race.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const { revision } = ((await call('GET', '/v1/webhooks', undefined, owner)).json() as Webhook[]).find((w) => w.id === body.id)!;
    const renewed = (await edit({ expectedRevision: revision, active: false, newSecret: true })).json() as IssuedWebhook;
    expect(renewed.secret).toMatch(/^whsec_/);
    expect(renewed.secret).not.toBe(both[0]!.json().secret);
    expect((await call('POST', `/v1/webhooks/${body.id}/test`, undefined, owner)).json().error.code).toBe('webhook_off');
    // The clock of failures runs per address.
    const failing = () => pg.query(`update webhooks set failing_since = now() - interval '23 hours' where id = $1`, [body.id]);
    await failing();
    const same = (await edit({ expectedRevision: revision + 1, url: 'https://hooks.example.com/a' })).json() as Webhook;
    expect(same.failingSince).not.toBeNull();
    expect((await edit({ expectedRevision: revision + 2, url: 'https://hooks.example.com/b' })).json()).toMatchObject({ failingSince: null });
    await failing();
    expect((await edit({ expectedRevision: revision + 3, newSecret: true })).json()).toMatchObject({ failingSince: null });
    // Made again because the answer was lost: the one the receiver has still signs.
    const old = async () => (await pg.query<{ n: number }>(`select old_secret_version n from webhooks where id = $1 and old_secret_until > now()`, [body.id])).rows[0]!.n;
    const first = await old();
    expect((await edit({ expectedRevision: revision + 4, newSecret: true })).statusCode).toBe(200);
    expect(await old()).toBe(first);
    for (const [token, status] of [[member, 403], [other, 404]] as const) {
      expect((await edit({ expectedRevision: 2, active: true }, token)).statusCode).toBe(status);
      expect((await call('DELETE', `/v1/webhooks/${body.id}`, undefined, token)).statusCode).toBe(status);
      expect((await call('GET', `/v1/webhooks/${body.id}/deliveries`, undefined, token)).statusCode).toBe(status);
    }
    expect((await call('GET', '/v1/webhooks', undefined, member)).statusCode).toBe(403);
  });

  it('refuse addresses that are not public https, and events a key may not read', async () => {
    const put = (over: object, token = owner) => call('POST', '/v1/webhooks', { id: newId(), url: 'https://hooks.example.com/in', events: ['lead.created'], ...over }, token);
    for (const url of ['http://example.com', 'https://localhost', 'https://127.0.0.1/x', 'https://2130706433/', 'https://[::1]/', 'https://u:p@example.com', 'ftp://example.com', 'nonsense']) expect((await put({ url })).statusCode, url).toBe(400);
    for (const bad of [{ events: [] }, { events: ['nope'] }, { active: false }]) expect((await put(bad)).statusCode).toBe(400);
    const key = (await makeKey(['webhooks:write', 'leads:read'])).secret;
    const first = { id: newId(), events: ['lead.created'] };
    expect((await put(first, key)).statusCode).toBe(201);
    expect((await put(first, key)).statusCode).toBe(200);
    // A person made it theirs, so a replay with this key must not hand out its secret.
    expect((await call('PATCH', `/v1/webhooks/${first.id}`, { expectedRevision: 0, events: ['deal.lost'] }, owner)).statusCode).toBe(200);
    expect((await put(first, key)).statusCode).toBe(409);
    expect((await put({}, key)).statusCode).toBe(201);
    for (const event of ['invoice.paid', 'message.received']) expect((await put({ events: [event] }, key)).json().error.code).toBe('missing_scope');
    const theirs = await makeHook({ events: ['invoice.paid'] });
    for (const change of [{ url: 'https://elsewhere.example.com/in' }, { events: ['lead.created'] }, { newSecret: true }]) {
      expect((await call('PATCH', `/v1/webhooks/${theirs.id}`, { expectedRevision: 0, ...change }, key)).json().error.code).toBe('missing_scope');
    }
    expect((await call('DELETE', `/v1/webhooks/${theirs.id}`, undefined, key)).json().error.code).toBe('missing_scope');
    for (let i = ((await call('GET', '/v1/webhooks', undefined, owner)).json() as Webhook[]).length; i < 100; i++) await makeHook();
    expect((await put({})).json().error.code).toBe('too_many');
  });
});
