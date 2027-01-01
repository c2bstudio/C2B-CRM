import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 3000;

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
  owner = await signUp('Olive', 'olive@leads.test');
  member = await join(owner, 'mia@leads.test', 'member');
  viewer = await join(owner, 'vic@leads.test', 'viewer');
  other = await signUp('Otto', 'otto@elsewhere.test');
});
afterAll(() => app?.close());

describe('leads', () => {
  let ravi = '';

  it('adds a lead as new, cleaning up what people type', async () => {
    const res = await call('POST', '/v1/leads', {
      name: ' Ravi Kumar ', email: 'Ravi@Example.in', phone: '+91 98000 11111', companyName: ' Kumar Exports ',
      source: 'Website', score: 70, notes: '', ownerId: await userId(member),
    }, member);
    expect(res.statusCode).toBe(201);
    const lead = res.json();
    expect(lead).toMatchObject({ name: 'Ravi Kumar', phone: '+919800011111', companyName: 'Kumar Exports', status: 'new', score: 70, notes: null, contactId: null, convertedAt: null });
    ravi = lead.id;
  });

  it('keeps Instagram and LinkedIn however they are typed, and carries them to the contact', async () => {
    const made = await call('POST', '/v1/leads', { name: 'Social', instagram: ' https://www.instagram.com/Lotus.Dental/?hl=en ', linkedin: 'https://in.linkedin.com/in/priya-s-1a2/details/' }, member);
    expect(made.json()).toMatchObject({ instagram: 'lotus.dental', linkedin: 'in/priya-s-1a2', followedUpAt: null });
    const id = made.json().id as string;
    expect((await call('PATCH', `/v1/leads/${id}`, { instagram: '@lotus_2', linkedin: 'lotus-dental' }, member)).json()).toMatchObject({ instagram: 'lotus_2', linkedin: 'in/lotus-dental' });
    for (const bad of [{ instagram: 'two words' }, { instagram: 'https://instagram.com/reel/abc' }, { instagram: 'javascript:alert(1)' }, { linkedin: 'https://evil.test/in/x' }, { linkedin: 'school/x' }]) {
      expect((await call('PATCH', `/v1/leads/${id}`, bad, member)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    const { lead } = (await call('POST', `/v1/leads/${id}/convert`, undefined, member)).json();
    expect((await call('GET', `/v1/contacts/${lead.contactId}`, undefined, member)).json()).toMatchObject({ instagram: 'lotus_2', linkedin: 'in/lotus-dental' });
    expect((await call('PATCH', `/v1/contacts/${lead.contactId}`, { instagram: '' }, member)).json().instagram).toBeNull();
  });

  it('notes a follow-up once, moves a new lead to contacted and shows it in the timeline', async () => {
    const id = (await call('POST', '/v1/leads', { name: 'Chase' }, member)).json().id as string;
    const url = `/v1/leads/${id}/follow-up`;
    const first = await call('POST', url, { channel: 'linkedin' }, member);
    expect([first.statusCode, first.json().status, first.json().followedUpVia]).toEqual([200, 'contacted', 'linkedin']);
    expect((await call('POST', url, { channel: 'linkedin' }, member)).json().followedUpAt).toBe(first.json().followedUpAt); // sent again
    await call('PATCH', `/v1/leads/${id}`, { status: 'qualified' }, member);
    expect((await call('POST', url, { channel: 'whatsapp' }, member)).json()).toMatchObject({ status: 'qualified', followedUpVia: 'whatsapp' });
    const { items } = (await call('GET', `/v1/timeline?entity=lead&id=${id}`, undefined, member)).json() as { items: { action?: string; fields?: string[] }[] };
    expect(items.filter((i) => i.action?.startsWith('lead.followed_up')).map((i) => [i.action, i.fields])).toEqual([['lead.followed_up_whatsapp', ['followedUpAt', 'followedUpVia']], ['lead.followed_up_linkedin', ['followedUpAt', 'followedUpVia', 'status']]]);
    expect((await call('POST', url, { channel: 'fax' }, member)).statusCode).toBe(400);
    expect((await call('POST', url, { channel: 'email' }, viewer)).statusCode).toBe(403);
    expect((await call('POST', url, { channel: 'email' }, other)).statusCode).toBe(404);
    expect((await call('DELETE', `/v1/leads/${id}`, undefined, member)).statusCode).toBe(204);
    expect((await call('POST', url, { channel: 'email' }, member)).statusCode).toBe(404);
  });

  it('a retry with the same id returns the same lead', async () => {
    const id = newId();
    expect((await call('POST', '/v1/leads', { id, name: 'Retry' }, owner)).statusCode).toBe(201);
    const again = await call('POST', '/v1/leads', { id, name: 'Retry' }, owner);
    const other = await call('POST', '/v1/leads', { id, name: 'Other' }, owner);
    expect([other.statusCode, other.json().error.code]).toEqual([409, 'id_reused']);
    expect([again.statusCode, again.json().id]).toEqual([200, id]);
  });

  it('lists newest first, filters by status and searches', async () => {
    await call('POST', '/v1/leads', { name: 'Sana', status: 'qualified' }, owner);
    const all = (await call('GET', '/v1/leads', undefined, viewer)).json();
    expect(all.items[0].name).toBe('Sana');
    const qualified = (await call('GET', '/v1/leads?status=qualified', undefined, viewer)).json();
    expect(qualified.items.map((l: { name: string }) => l.name)).toEqual(['Sana']);
    const found = (await call('GET', '/v1/leads?q=%2B91%2098000%2011', undefined, viewer)).json();
    expect(found.items.map((l: { id: string }) => l.id)).toEqual([ravi]);
    const page = (await call('GET', '/v1/leads?limit=1', undefined, owner)).json();
    const next = (await call('GET', `/v1/leads?limit=1&cursor=${page.nextCursor}`, undefined, owner)).json();
    expect(next.items[0].id).not.toBe(page.items[0].id);
  });

  it('lets a viewer read but not add, and hides leads from other workspaces', async () => {
    expect((await call('POST', '/v1/leads', { name: 'No' }, viewer)).statusCode).toBe(403);
    expect((await call('GET', `/v1/leads/${ravi}`, undefined, other)).statusCode).toBe(404);
    expect((await call('PATCH', `/v1/leads/${ravi}`, { name: 'Taken' }, other)).statusCode).toBe(404);
  });

  it('moves a lead through statuses but never to converted by hand', async () => {
    const res = await call('PATCH', `/v1/leads/${ravi}`, { status: 'contacted', notes: 'Called, wants a quote' }, member);
    expect(res.json()).toMatchObject({ status: 'contacted', notes: 'Called, wants a quote' });
    expect((await call('PATCH', `/v1/leads/${ravi}`, { status: 'converted' }, member)).statusCode).toBe(400);
  });

  it('converts a lead into a new contact, once', async () => {
    const res = await call('POST', `/v1/leads/${ravi}/convert`, undefined, member);
    expect(res.statusCode).toBe(200);
    const { lead, contactCreated } = res.json();
    expect(contactCreated).toBe(true);
    expect(lead).toMatchObject({ status: 'converted', contactId: expect.any(String), convertedAt: expect.any(String) });
    const contact = (await call('GET', `/v1/contacts/${lead.contactId}`, undefined, owner)).json();
    expect(contact).toMatchObject({ name: 'Ravi Kumar', email: 'ravi@example.in', phone: '+919800011111', source: 'Website', ownerId: await userId(member) });

    const again = await call('POST', `/v1/leads/${ravi}/convert`, undefined, member);
    expect(again.json()).toMatchObject({ lead: { contactId: lead.contactId }, contactCreated: false });
    expect((await call('PATCH', `/v1/leads/${ravi}`, { status: 'new' }, member)).json().error.code).toBe('lead_converted');
    expect((await call('PATCH', `/v1/leads/${ravi}`, { notes: 'Still editable' }, member)).statusCode).toBe(200);
  });

  it('links an existing contact with the same email instead of adding a duplicate', async () => {
    const contact = (await call('POST', '/v1/contacts', { name: 'Meera', email: 'meera@example.in' }, owner)).json();
    const lead = (await call('POST', '/v1/leads', { name: 'Meera N', email: 'MEERA@example.in', phone: '+919800022222' }, owner)).json();
    const res = (await call('POST', `/v1/leads/${lead.id}/convert`, undefined, owner)).json();
    expect(res).toMatchObject({ contactCreated: false, lead: { contactId: contact.id, status: 'converted' } });
  });

  it('a viewer cannot convert, and a deleted lead is gone', async () => {
    const lead = (await call('POST', '/v1/leads', { name: 'Short lived' }, owner)).json();
    expect((await call('POST', `/v1/leads/${lead.id}/convert`, undefined, viewer)).statusCode).toBe(403);
    expect((await call('DELETE', `/v1/leads/${lead.id}`, undefined, member)).statusCode).toBe(204);
    expect((await call('DELETE', `/v1/leads/${lead.id}`, undefined, member)).statusCode).toBe(204);
    expect((await call('GET', `/v1/leads/${lead.id}`, undefined, owner)).statusCode).toBe(404);
    expect((await call('POST', `/v1/leads/${lead.id}/convert`, undefined, owner)).statusCode).toBe(404);
    const audit = await pg.query<{ action: string }>(`select action from audit_logs where entity_id = $1 order by created_at`, [lead.id]);
    expect(audit.rows.map((r) => r.action)).toEqual(['lead.created', 'lead.deleted']);
  });
});
