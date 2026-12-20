import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.31.${Math.floor(++ip / 250)}.${ip % 250}`,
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
  owner = (await call('POST', '/v1/auth/sign-up', { name: 'Ravi', email: 'ravi@notes.test', password: PASSWORD, workspaceName: 'Ravi Studio' })).json().token;
  other = (await call('POST', '/v1/auth/sign-up', { name: 'Other', email: 'other@notes.test', password: PASSWORD, workspaceName: 'Other Co' })).json().token;
  member = await join('member', 'member@notes.test');
  viewer = await join('viewer', 'viewer@notes.test');
});
afterAll(() => app?.close());

const note = (recordId: string, over: Record<string, unknown> = {}) => ({ id: newId(), entity: 'contact', recordId, kind: 'note', body: 'Keen on a retainer', ...over });
const timeline = async (entity: string, id: string, token: string, extra = '') =>
  (await call('GET', `/v1/timeline?entity=${entity}&id=${id}${extra}`, undefined, token)).json();

describe('timeline and notes', () => {
  it('a converted lead\'s history, and the contact\'s own, show on the contact in order, with who did it', async () => {
    const lead = (await call('POST', '/v1/leads', { name: 'Kiran Rao', email: 'kiran@notes-client.in' }, member)).json();
    const { lead: converted } = (await call('POST', `/v1/leads/${lead.id}/convert`, undefined, owner)).json();
    const contactId = converted.contactId as string;
    await call('PATCH', `/v1/contacts/${contactId}`, { source: 'expo' }, owner);
    const { items } = await timeline('contact', contactId, viewer);
    const changes = items.filter((i: { kind: string }) => i.kind === 'change').map((i: { action: string }) => i.action);
    expect(changes).toEqual(expect.arrayContaining(['lead.created', 'lead.converted', 'contact.updated']));
    expect(changes.indexOf('contact.updated')).toBeLessThan(changes.indexOf('lead.created'));
    expect(items.find((i: { action?: string }) => i.action === 'contact.updated')).toMatchObject({ fields: ['source'] });
    expect(items.find((i: { action?: string }) => i.action === 'lead.created').actorId).toBeTruthy();
    expect(items.every((i: { ip?: string; diff?: unknown }) => i.ip === undefined && i.diff === undefined)).toBe(true);
    expect((await call('GET', `/v1/timeline?entity=contact&id=${contactId}`, undefined, other)).statusCode).toBe(404);
  });

  it('adds, edits and deletes your own note; nobody else can; a retry adds it once', async () => {
    const contact = (await call('POST', '/v1/contacts', { name: 'Noted Person' }, owner)).json();
    const body = note(contact.id);
    const first = await call('POST', '/v1/notes', body, member);
    expect([first.statusCode, first.json()]).toMatchObject([201, { body: 'Keen on a retainer', kind: 'note' }]);
    expect((await call('POST', '/v1/notes', body, member)).statusCode).toBe(200);
    expect((await call('POST', '/v1/notes', { ...body, body: 'Different' }, member)).statusCode).toBe(409);
    expect((await call('POST', '/v1/notes', note(contact.id), viewer)).statusCode).toBe(403);

    const shown = (await timeline('contact', contact.id, owner, '&kinds=note')).items;
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ id: body.id, kind: 'note', mine: false, edited: false });
    expect((await timeline('contact', contact.id, member, '&kinds=note')).items[0].mine).toBe(true);

    expect((await call('PATCH', `/v1/notes/${body.id}`, { body: 'Mine now' }, owner)).statusCode).toBe(403);
    expect((await call('DELETE', `/v1/notes/${body.id}`, undefined, owner)).statusCode).toBe(403);
    expect((await call('PATCH', `/v1/notes/${body.id}`, { body: 'Wants a call Friday', kind: 'call' }, member)).json()).toMatchObject({ body: 'Wants a call Friday', kind: 'call' });
    expect((await timeline('contact', contact.id, owner, '&kinds=call')).items).toMatchObject([{ kind: 'call', edited: true }]);
    expect((await call('DELETE', `/v1/notes/${body.id}`, undefined, member)).statusCode).toBe(204);
    expect((await timeline('contact', contact.id, owner, '&kinds=note,call')).items).toHaveLength(0);
    expect((await call('DELETE', `/v1/notes/${body.id}`, undefined, member)).statusCode).toBe(410);
    // A late retry of the original add does not bring the deleted note back.
    expect((await call('POST', '/v1/notes', body, member)).statusCode).toBe(410);
    expect((await call('PATCH', `/v1/notes/${body.id}`, { body: 'Back' }, member)).statusCode).toBe(410);
    expect((await call('PATCH', `/v1/notes/${newId()}`, { body: 'x' }, other)).statusCode).toBe(404);
  });

  it('pages newest first without skipping or repeating, and checks its input', async () => {
    const contact = (await call('POST', '/v1/contacts', { name: 'Paged Person' }, owner)).json();
    for (let i = 0; i < 5; i++) await call('POST', '/v1/notes', note(contact.id, { body: `Note ${i}` }), owner);
    const seen: string[] = [];
    let cursor = '';
    do {
      const page = await timeline('contact', contact.id, owner, `&kinds=note&limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...page.items.map((i: { body: string }) => i.body));
      cursor = page.nextCursor ?? '';
    } while (cursor);
    expect(seen).toEqual(['Note 4', 'Note 3', 'Note 2', 'Note 1', 'Note 0']);
    expect((await call('GET', `/v1/timeline?entity=contact&id=${contact.id}&kinds=gossip`, undefined, owner)).statusCode).toBe(400);
    expect((await call('POST', '/v1/notes', note(contact.id, { body: '   ' }), owner)).statusCode).toBe(400);
    expect((await call('POST', '/v1/notes', note(contact.id, { authorId: newId() }), owner)).statusCode).toBe(400);
    expect((await call('POST', '/v1/notes', note(newId()), owner)).statusCode).toBe(404);
  });
});
