import type { PGlite } from '@electric-sql/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId, type StorageSetup } from '@c2b/db';
import type { CreatedFile, PortalHome, StoredFile, TimelinePage } from '@c2b/schemas';
import { FilesService } from '../src/files/files.service.js';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
let [owner, member, viewer, other] = ['', '', '', ''];
let contact = '';
let project = '';
const PASSWORD = 'long enough pass';
const storage: StorageSetup = { endpoint: 'https://s3.test', region: 'auto', bucket: 'crm-files', key: { id: 'AK', secret: 'shh' } };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token = owner) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.53.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const input = (over: object = {}) => ({ id: newId(), entity: 'contact', recordId: contact, name: 'Brief.pdf', size: 1000, ...over });
const ready = (id: string) => pg.query(`update files set status = 'ready', attempts = 2 where id = $1`, [id]);
const add = async (over: object = {}, token = owner) => {
  const res = await call('POST', '/v1/files', input(over), token);
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as CreatedFile).file.id;
};

beforeAll(async () => {
  ({ app, pg } = await testApp());
  app.get(FilesService).storage = storage;
  const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@files.test`, password: PASSWORD, workspaceName: `${name} Studio` }, '')).json().token;
  owner = await signUp('mira');
  other = await signUp('other');
  const join = async (role: string) => {
    const { inviteUrl } = (await call('POST', '/v1/invitations', { email: `${role}@files.test`, role })).json();
    return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD }, '')).json().token;
  };
  member = await join('member');
  viewer = await join('viewer');
  contact = (await call('POST', '/v1/contacts', { id: newId(), name: 'Asha', email: 'asha@client.test' })).json().id;
  project = (await call('POST', '/v1/projects', { name: 'Site', contactId: contact })).json().id;
});
afterAll(() => app?.close());

it('gives a place to send a file, once', async () => {
  expect((await call('GET', '/v1/features', undefined, '')).json().files).toBe(true);
  const body = input();
  const res = await call('POST', '/v1/files', body, member);
  expect(res.statusCode).toBe(201);
  const { file, upload } = res.json() as CreatedFile;
  expect(file).toMatchObject({ id: body.id, name: 'Brief.pdf', size: 1000, status: 'uploading' });
  expect(upload!.contentType).toBe('application/pdf');
  expect(upload!.url).toMatch(/^https:\/\/s3\.test\/crm-files\/incoming\/[0-9a-f-]{36}\/[0-9a-f-]{36}\?.*X-Amz-Expires=900/);
  expect((await call('POST', '/v1/files', body, member)).statusCode).toBe(200);
  for (const [changed, token] of [[{ ...body, size: 5 }, member], [{ ...body, recordId: project, entity: 'project' }, member], [body, owner]] as const) {
    expect((await call('POST', '/v1/files', changed, token)).json().error.code).toBe('id_taken');
  }
  expect((await call('GET', `/v1/files/${body.id}/link`, undefined, member)).json().error.code).toBe('not_ready');
  for (let i = 0; i < 2; i++) expect((await call('POST', `/v1/files/${body.id}/uploaded`, undefined, member)).json().status).toBe('checking');
  expect((await call('POST', '/v1/files', body, member)).json().upload).toBeNull();
  await ready(body.id);
  const { url } = (await call('GET', `/v1/files/${body.id}/link`, undefined, viewer)).json();
  expect(url).toMatch(/\/crm-files\/files\/[0-9a-f-]+\/[0-9a-f-]{36}-2\?.*X-Amz-Expires=60/);
  expect(url).not.toContain('shh');
  const timeline = (await call('GET', `/v1/timeline?entity=contact&id=${contact}`)).json() as TimelinePage;
  expect(timeline.items.some((t) => t.kind === 'change' && t.action === 'contact.file_added')).toBe(true);
});

it('refuses what it does not keep', async () => {
  for (const over of [{ name: 'run.exe' }, { name: 'page.html' }, { name: 'pic.svg' }, { name: 'noending' }, { name: 'x/y.pdf' }, { name: 'a\nb.pdf' }, { size: 0 }, { size: 100 * 1024 * 1024 }, { entity: 'deal' }, { contentType: 'text/html' }, { clientVisible: true }]) {
    expect((await call('POST', '/v1/files', input(over))).statusCode, JSON.stringify(over)).toBe(400);
  }
  expect((await call('POST', '/v1/files', input({ recordId: newId() }))).statusCode).toBe(404);
});

it('keeps each workspace and role to its own', async () => {
  const id = await add();
  await ready(id);
  expect((await call('POST', '/v1/files', input(), viewer)).statusCode).toBe(403);
  expect((await call('DELETE', `/v1/files/${id}`, undefined, viewer)).statusCode).toBe(403);
  expect((await call('POST', '/v1/files', input(), other)).statusCode).toBe(404);
  expect((await call('GET', `/v1/files?entity=contact&id=${contact}`, undefined, other)).statusCode).toBe(404);
  for (const [method, path, body] of [['GET', '/link'], ['POST', '/uploaded'], ['PATCH', '', { clientVisible: true, clientId: contact }], ['DELETE', '']] as const) {
    expect((await call(method, `/v1/files/${id}${path}`, body, other)).statusCode, method + path).toBe(404);
    expect((await call(method, `/v1/files/${id}${path}`, body, '')).statusCode).toBe(401);
  }
  // Ids that are none answer as unknown ones do; a list needs a kind of record and an id.
  for (const [method, path, body] of [['GET', '/link'], ['POST', '/uploaded'], ['PATCH', '', { clientVisible: false }], ['DELETE', '']] as const) expect((await call(method, `/v1/files/nonsense${path}`, body)).statusCode, method + path).toBe(404);
  for (const q of ['entity=other&id=' + contact, 'entity=contact&id=nonsense', 'entity=contact', '']) expect((await call('GET', `/v1/files?${q}`)).statusCode, q).toBe(400);
  expect((await call('POST', '/v1/files', input({ id }), other)).statusCode).toBe(404);
  const theirs = (await call('POST', '/v1/contacts', { id: newId(), name: 'Bo' }, other)).json().id;
  expect((await call('POST', '/v1/files', input({ id, recordId: theirs }), other)).json().error.code).toBe('id_taken');
});

it('gives no new link for an upload that is about to be cleared', async () => {
  const body = input({ name: 'Slow.csv' });
  await call('POST', '/v1/files', body);
  await pg.query(`update files set created_at = now() - interval '22 hours' where id = $1`, [body.id]);
  expect((await call('POST', '/v1/files', body)).statusCode).toBe(200);
  await pg.query(`update files set created_at = now() - interval '23 hours 1 minute' where id = $1`, [body.id]);
  expect((await call('POST', '/v1/files', body)).statusCode).toBe(410);
  await pg.query('delete from files where id = $1', [body.id]);
  expect((await call('POST', '/v1/files', body)).json().error.code).toBe('id_taken');
});

it('deletes for good, even against a late retry', async () => {
  const body = input({ name: 'Old.csv' });
  await call('POST', '/v1/files', body);
  expect((await call('DELETE', `/v1/files/${body.id}`, undefined, member)).statusCode).toBe(204);
  expect((await call('DELETE', `/v1/files/${body.id}`)).statusCode).toBe(410);
  expect((await call('POST', '/v1/files', body)).statusCode).toBe(410);
  expect((await call('GET', `/v1/files/${body.id}/link`)).statusCode).toBe(410);
  const list = (await call('GET', `/v1/files?entity=contact&id=${contact}`, undefined, viewer)).json() as StoredFile[];
  expect(list.some((f) => f.id === body.id)).toBe(false);
  expect((await pg.query('select 1 from file_removals where file_id = $1', [body.id])).rows).toHaveLength(1);
});

it('stops at the space a workspace has, also with two uploads at once', async () => {
  const [{ ws }] = (await pg.query<{ ws: string }>('select workspace_id as ws from contacts where id = $1', [contact])).rows as [{ ws: string }];
  const make = async (n: number) => pg.query(`insert into files (id, workspace_id, project_id, name, content_type, size_bytes) select gen_random_uuid(), $1, $2, 'x.zip', 'application/zip', 26214400 from generate_series(1, $3)`, [ws, project, n]);
  await make(199);
  // The 200th fits; the one after does not.
  const both = await Promise.all([call('POST', '/v1/files', input({ entity: 'project', recordId: project })), call('POST', '/v1/files', input({ entity: 'project', recordId: project }))]);
  expect(both.map((r) => r.statusCode).sort()).toEqual([201, 400]);
  await make(6);
  expect((await call('POST', '/v1/files', input({ size: 26214400 }))).json().error.code).toBe('storage_full');
  // Deleting the record makes no room at once, or space could be filled again and again; a month later it does.
  await pg.query('update projects set deleted_at = now() where id = $1', [project]);
  expect((await call('POST', '/v1/files', input({ size: 26214400 }))).json().error.code).toBe('storage_full');
  await pg.query("update projects set deleted_at = now() - interval '31 days' where id = $1", [project]);
  await pg.query('select file_purge()');
  expect((await call('POST', '/v1/files', input({ size: 26214400 }))).statusCode).toBe(201);
  await pg.query('update projects set deleted_at = null where id = $1', [project]);
  await pg.query('delete from files where project_id = $1', [project]);
});

it('shows the files of a lead on the contact they became', async () => {
  const lead = (await call('POST', '/v1/leads', { id: newId(), name: 'Dev' })).json().id;
  const id = await add({ entity: 'lead', recordId: lead, name: 'Wishes.pdf' });
  const who = (await call('POST', '/v1/contacts', { id: newId(), name: 'Dev' })).json().id;
  const seen = async () => ((await call('GET', `/v1/files?entity=contact&id=${who}`)).json() as StoredFile[]).map((f) => f.id);
  expect(await seen()).toEqual([]);
  await pg.query('update leads set contact_id = $1 where id = $2', [who, lead]);
  expect(await seen()).toEqual([id]);
  await call('DELETE', `/v1/leads/${lead}`);
  expect(await seen()).toEqual([]);
});

describe('in the client portal', () => {
  it('shows what the team shared, once checked, to that client only', async () => {
    const enter = async (contactId: string, checkedEmail?: string) => {
      const { url } = (await call('POST', `/v1/contacts/${contactId}/portal`, checkedEmail ? { checkedEmail } : undefined)).json();
      const res = await call('POST', '/v1/portal/link/use', { token: url.split('#')[1], password: PASSWORD }, '');
      return `${res.cookies[0]!.name}=${res.cookies[0]!.value}`;
    };
    const visit = (url: string, cookie: string) => app.inject({ method: 'GET', url, headers: { cookie }, remoteAddress: `10.54.0.${(++ip % 250) + 1}` });
    const { email } = (await call('GET', `/v1/contacts/${contact}`)).json(); // has a project already, so the person is confirmed
    const client = await enter(contact, email);
    const stranger = await enter((await call('POST', '/v1/contacts', { id: newId(), name: 'Ravi', email: 'ravi@client.test' })).json().id);
    const id = await add({ entity: 'project', recordId: project, name: 'Design.pdf' });
    const seen = async () => ((await visit('/v1/portal', client)).json() as PortalHome).projects[0]!.files.map((f) => f.name);
    const open = async (cookie: string) => (await visit(`/v1/portal/files/${id}/link`, cookie)).statusCode;
    await ready(id);
    expect([await seen(), await open(client)]).toEqual([[], 404]);
    await pg.query(`update files set status = 'checking' where id = $1`, [id]);
    expect((await call('PATCH', `/v1/files/${id}`, { clientVisible: true, clientId: contact }, viewer)).statusCode).toBe(403);
    expect((await call('PATCH', `/v1/files/${id}`, { clientVisible: true, clientId: contact }, member)).json().clientVisible).toBe(true);
    expect([await seen(), await open(client)]).toEqual([[], 404]); // not checked yet
    await ready(id);
    expect([await seen(), await open(client), await open(stranger)]).toEqual([['Design.pdf'], 200, 404]);
    expect((await visit(`/v1/portal/files/${id}/link`, client)).json().url).toContain(`/${id}-2?`);
    await call('PATCH', `/v1/files/${id}`, { clientVisible: false });
    expect([await seen(), await open(client)]).toEqual([[], 404]);
    expect((await call('PATCH', `/v1/files/${await add()}`, { clientVisible: true, clientId: contact })).json().error.code).toBe('not_shareable');
    // The project goes to the other client: what the first one was shown stays between them and the team.
    await call('PATCH', `/v1/files/${id}`, { clientVisible: true, clientId: contact });
    const ravi = ((await call('GET', '/v1/contacts?q=Ravi')).json().items as { id: string }[])[0]!.id;
    expect((await call('PATCH', `/v1/projects/${project}`, { contactId: ravi })).statusCode).toBe(200);
    expect([await open(client), await open(stranger)]).toEqual([404, 404]);
    // A page still open from before names the first client: not shown to the next one.
    expect((await call('PATCH', `/v1/files/${id}`, { clientVisible: true, clientId: contact })).json().error.code).toBe('stale');
    expect((await call('PATCH', `/v1/files/${id}`, { clientVisible: true })).statusCode).toBe(400);
    expect(await open(stranger)).toBe(404);
    await call('PATCH', `/v1/files/${id}`, { clientVisible: true, clientId: ravi });
    expect([await open(client), await open(stranger)]).toEqual([404, 200]);
  });
});

it('says so when files are not set up', async () => {
  app.get(FilesService).storage = null;
  expect((await call('POST', '/v1/files', input())).json().error.code).toBe('files_off');
  expect((await call('GET', '/v1/features', undefined, '')).json().files).toBe(false);
  app.get(FilesService).storage = storage;
});
