import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.9.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const signUp = async (name: string, email: string) =>
  (await call('POST', '/v1/auth/sign-up', { name, email, password: 'long enough pass', workspaceName: `${name} Co` })).json().token as string;

async function join(owner: string, email: string, role: 'member' | 'viewer'): Promise<string> {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email, role }, owner)).json();
  const res = await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: 'long enough pass' });
  return res.json().token as string;
}
const userId = async (token: string) => (await call('GET', '/v1/auth/me', undefined, token)).json().user.id as string;

let owner = '';
let member = '';
let viewer = '';
let other = '';

beforeAll(async () => {
  ({ app, pg } = await testApp());
  owner = await signUp('Olive', 'olive@contacts.test');
  member = await join(owner, 'mia@contacts.test', 'member');
  viewer = await join(owner, 'vic@contacts.test', 'viewer');
  other = await signUp('Otto', 'otto@elsewhere.test');
});
afterAll(() => app?.close());

describe('creating and reading', () => {
  it('creates a contact, cleaning up what people type', async () => {
    const res = await call('POST', '/v1/contacts', { name: '  Asha Rao ', email: 'Asha@Example.COM', phone: '+91 98000-00001', source: 'website' }, owner);
    expect(res.statusCode).toBe(201);
    const c = res.json();
    expect(c).toMatchObject({ name: 'Asha Rao', email: 'asha@example.com', phone: '+919800000001', source: 'website', companyId: null, ownerId: null });
    expect((await call('GET', `/v1/contacts/${c.id}`, undefined, member)).json()).toEqual(c);
  });

  it('treats a blank email or phone as none', async () => {
    const c = (await call('POST', '/v1/contacts', { name: 'Blank', email: '', phone: '  ' }, owner)).json();
    expect(c).toMatchObject({ email: null, phone: null });
  });

  it('returns the same contact when a create is retried with its id', async () => {
    const id = newId();
    const first = await call('POST', '/v1/contacts', { id, name: 'Retry' }, member);
    const again = await call('POST', '/v1/contacts', { id, name: 'Retry' }, member);
    expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
    expect(again.json()).toEqual(first.json());
    const { rows } = await pg.query<{ n: number }>('select count(*)::int as n from contacts where id = $1', [id]);
    expect(rows[0]!.n).toBe(1);
  });

  it('refuses a retried create whose body changed, instead of answering with the old contact', async () => {
    const id = newId();
    expect((await call('POST', '/v1/contacts', { id, name: 'Before' }, member)).statusCode).toBe(201);
    const again = await call('POST', '/v1/contacts', { id, name: 'After' }, member);
    expect([again.statusCode, again.json().error.code]).toEqual([409, 'id_reused']);
    expect(JSON.stringify(again.json())).not.toContain('Before');
  });

  it('answers a retried create with 410 if the contact was deleted in between', async () => {
    const id = newId();
    await call('POST', '/v1/contacts', { id, name: 'Short-lived' }, owner);
    await call('DELETE', `/v1/contacts/${id}`, undefined, owner);
    const again = await call('POST', '/v1/contacts', { id, name: 'Short-lived' }, owner);
    expect([again.statusCode, again.json().error.code]).toEqual([410, 'contact_deleted']);
    expect(JSON.stringify(again.json())).not.toContain('Short-lived');
  });

  it('refuses an id another workspace already used, without revealing anything about it', async () => {
    const id = newId();
    await call('POST', '/v1/contacts', { id, name: 'Theirs' }, other);
    const res = await call('POST', '/v1/contacts', { id, name: 'Mine' }, owner);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('id_taken');
    expect(JSON.stringify(res.json())).not.toContain('Theirs');
  });

  it('keeps email and phone unique in the workspace, and allows them in another', async () => {
    await call('POST', '/v1/contacts', { name: 'First', email: 'dup@x.test', phone: '+919811111111' }, owner);
    const byEmail = await call('POST', '/v1/contacts', { name: 'Second', email: 'DUP@x.test' }, owner);
    const byPhone = await call('POST', '/v1/contacts', { name: 'Third', phone: '+91 98111 11111' }, owner);
    expect([byEmail.statusCode, byEmail.json().error.code]).toEqual([409, 'email_taken']);
    expect([byPhone.statusCode, byPhone.json().error.code]).toEqual([409, 'phone_taken']);
    expect((await call('POST', '/v1/contacts', { name: 'Elsewhere', email: 'dup@x.test' }, other)).statusCode).toBe(201);
  });

  it('rejects invalid input with field messages', async () => {
    const res = await call('POST', '/v1/contacts', { name: '', phone: '98000', email: 'nope' }, owner);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/name: .*phone: .*|phone: .*name: /s);
  });
});

describe('owners and companies', () => {
  it('assigns a member as owner, and clears it when they are removed', async () => {
    const mid = await userId(member);
    const c = (await call('POST', '/v1/contacts', { name: 'Owned', ownerId: mid }, owner)).json();
    expect(c.ownerId).toBe(mid);
    expect((await call('DELETE', `/v1/members/${mid}`, undefined, owner)).statusCode).toBe(204);
    expect((await call('GET', `/v1/contacts/${c.id}`, undefined, owner)).json().ownerId).toBeNull();
    member = await join(owner, `mia2-${newId().slice(-6)}@contacts.test`, 'member');
  });

  it('answers an unknown contact with 404 before looking at the owner', async () => {
    const res = await call('PATCH', `/v1/contacts/${newId()}`, { ownerId: await userId(other) }, owner);
    expect(res.statusCode).toBe(404);
  });

  it('refuses an owner from another workspace and an unknown company', async () => {
    const outsider = await userId(other);
    const byOwner = await call('POST', '/v1/contacts', { name: 'X', ownerId: outsider }, owner);
    expect([byOwner.statusCode, byOwner.json().error.code]).toEqual([400, 'owner_not_member']);
    const byCompany = await call('POST', '/v1/contacts', { name: 'Y', companyId: newId() }, owner);
    expect([byCompany.statusCode, byCompany.json().error.code]).toEqual([400, 'company_not_found']);
  });
});

describe('roles and workspaces', () => {
  it('lets a viewer read but not change anything', async () => {
    const c = (await call('POST', '/v1/contacts', { name: 'Viewed' }, owner)).json();
    expect((await call('GET', '/v1/contacts', undefined, viewer)).statusCode).toBe(200);
    expect((await call('GET', `/v1/contacts/${c.id}`, undefined, viewer)).statusCode).toBe(200);
    expect((await call('POST', '/v1/contacts', { name: 'No' }, viewer)).statusCode).toBe(403);
    expect((await call('PATCH', `/v1/contacts/${c.id}`, { name: 'No' }, viewer)).statusCode).toBe(403);
    expect((await call('DELETE', `/v1/contacts/${c.id}`, undefined, viewer)).statusCode).toBe(403);
  });

  it('hides contacts from other workspaces, as if they did not exist', async () => {
    const c = (await call('POST', '/v1/contacts', { name: 'Private' }, owner)).json();
    expect((await call('GET', `/v1/contacts/${c.id}`, undefined, other)).statusCode).toBe(404);
    expect((await call('PATCH', `/v1/contacts/${c.id}`, { name: 'Taken' }, other)).statusCode).toBe(404);
    expect((await call('DELETE', `/v1/contacts/${c.id}`, undefined, other)).statusCode).toBe(404);
    const names = (await call('GET', '/v1/contacts?limit=100', undefined, other)).json().items.map((x: { name: string }) => x.name);
    expect(names).not.toContain('Private');
  });

  it('needs a session', async () => {
    expect((await call('GET', '/v1/contacts')).statusCode).toBe(401);
  });
});

describe('listing', () => {
  let ws = '';
  beforeAll(async () => {
    ws = await signUp('Pia', 'pia@paging.test');
    for (const name of ['Ravi Kumar', 'Rani Shah', 'Ken Ito', '50% Off Ltd', 'Zoe Park']) {
      await call('POST', '/v1/contacts', {
        name, email: `${name.split(' ')[0]!.toLowerCase().replace('%', '')}@paging.test`, phone: `+9197${String(++ip).padStart(8, '0')}`,
      }, ws);
    }
  });

  it('pages through every contact once, newest first', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const url: string = `/v1/contacts?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const page = (await call('GET', url, undefined, ws)).json();
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((c: { name: string }) => c.name));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(['Zoe Park', '50% Off Ltd', 'Ken Ito', 'Rani Shah', 'Ravi Kumar']);
  });

  it('searches names anywhere, and emails and phones from the start', async () => {
    const names = async (q: string) =>
      (await call('GET', `/v1/contacts?q=${encodeURIComponent(q)}`, undefined, ws)).json().items.map((c: { name: string }) => c.name).sort();
    expect(await names('ra')).toEqual(['Rani Shah', 'Ravi Kumar']);
    expect(await names('ken@')).toEqual(['Ken Ito']);
    expect(await names('%')).toEqual(['50% Off Ltd']);
    expect(await names('_')).toEqual([]);
    // Only separators: must not turn into "every phone number".
    expect(await names('.')).toEqual([]);
    expect(await names(' - ')).toEqual([]);
    expect(await names('+9197')).toHaveLength(5);
  });

  it('rejects a broken cursor and a limit over 100', async () => {
    const cursor = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    expect((await call('GET', '/v1/contacts?cursor=garbage', undefined, ws)).statusCode).toBe(400);
    expect((await call('GET', `/v1/contacts?cursor=${cursor(['2026-12-06 18:21:14.305123+00', '-'.repeat(36)])}`, undefined, ws)).statusCode).toBe(400);
    expect((await call('GET', `/v1/contacts?cursor=${cursor(['2026-13-40 18:21:14+00', newId()])}`, undefined, ws)).statusCode).toBe(400);
    expect((await call('GET', `/v1/contacts?cursor=${cursor(['2026-12-06T18:21:14Z', newId()])}`, undefined, ws)).statusCode).toBe(400);
    expect((await call('GET', '/v1/contacts?limit=500', undefined, ws)).statusCode).toBe(400);
  });
});

describe('changing and deleting', () => {
  it('changes only the fields sent, and audits field names without values', async () => {
    const c = (await call('POST', '/v1/contacts', { name: 'Before', email: 'before@x.test' }, owner)).json();
    const res = await call('PATCH', `/v1/contacts/${c.id}`, { name: 'After', phone: '+919822222222' }, member);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'After', email: 'before@x.test', phone: '+919822222222' });
    const { rows } = await pg.query<{ diff: unknown }>(`select diff from audit_logs where action = 'contact.updated' and entity_id = $1`, [c.id]);
    expect(rows[0]!.diff).toEqual({ fields: ['name', 'phone'] });
    expect(JSON.stringify(rows[0]!.diff)).not.toContain('9822222222');
  });

  it('soft-deletes; a repeat delete still succeeds; an unknown id is a 404', async () => {
    const c = (await call('POST', '/v1/contacts', { name: 'Gone', email: 'gone@x.test' }, owner)).json();
    expect((await call('DELETE', `/v1/contacts/${c.id}`, undefined, member)).statusCode).toBe(204);
    expect((await call('DELETE', `/v1/contacts/${c.id}`, undefined, member)).statusCode).toBe(204);
    expect((await call('GET', `/v1/contacts/${c.id}`, undefined, owner)).statusCode).toBe(404);
    expect((await call('PATCH', `/v1/contacts/${c.id}`, { name: 'Back' }, owner)).statusCode).toBe(404);
    expect((await call('DELETE', `/v1/contacts/${newId()}`, undefined, owner)).statusCode).toBe(404);
    // The email is free again for a new contact.
    expect((await call('POST', '/v1/contacts', { name: 'New', email: 'gone@x.test' }, owner)).statusCode).toBe(201);
  });

  it('answers 404 for malformed ids', async () => {
    expect((await call('GET', '/v1/contacts/not-an-id', undefined, owner)).statusCode).toBe(404);
  });
});
