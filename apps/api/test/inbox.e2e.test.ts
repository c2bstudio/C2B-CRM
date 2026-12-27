import type { AddressInfo } from 'node:net';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import type { ChatWidget, Conversation, ConversationPage, MessagePage, PublicChat, VisitorReceipt, NotificationList } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: Awaited<ReturnType<typeof testApp>>['pg'];
let base = '';
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: object, token?: string, from = `10.41.${Math.floor(++ip / 250)}.${ip % 250}`, chat?: string) =>
  app.inject({ method, url, payload: body, remoteAddress: from, headers: { ...(token && { authorization: `Bearer ${token}` }), ...(chat && { 'x-chat-token': chat }) } });

const PASSWORD = 'long enough pass';
let owner = '';
let member = '';
let viewer = '';
let other = '';
let memberId = '';
let viewerId = '';
let widget: ChatWidget;

const say = (body = 'Hello', chat?: string, over: object = {}) => call('POST', `/v1/public-chats/${widget.id}/messages`, { id: newId(), key: newId(), body, ...over }, undefined, undefined, chat);
const start = async (body = 'Hello', over: object = {}) => {
  const res = await say(body, undefined, over);
  expect(res.statusCode, res.body).toBe(200);
  const { token } = res.json() as VisitorReceipt;
  const { items } = (await call('GET', '/v1/inbox?status=all', undefined, owner)).json() as ConversationPage;
  return { token, conversation: items[0]! };
};
const get = async (id: string, token = owner) => (await call('GET', `/v1/inbox/${id}`, undefined, token)).json() as Conversation;
const thread = async (id: string, token = owner) => ((await call('GET', `/v1/inbox/${id}/messages`, undefined, token)).json() as MessagePage).items;
const reply = (id: string, body: string, over: object = {}, token = owner) => call('POST', `/v1/inbox/${id}/messages`, { id: newId(), kind: 'reply', body, ...over }, token);

/** Opens a live stream; next() gives the next event's data. */
async function stream(path: string, headers: Record<string, string>) {
  const stop = new AbortController();
  const res = await fetch(`${base}${path}`, { headers: { origin: 'http://localhost:3000', ...headers }, signal: stop.signal });
  const reader = res.body!.getReader();
  let text = '';
  const next = async (): Promise<unknown> => {
    for (;;) {
      const end = text.indexOf('\n\n');
      if (end >= 0) {
        const event = text.slice(0, end);
        text = text.slice(end + 2);
        const data = event.split('\n').find((l) => l.startsWith('data: '));
        if (data) return JSON.parse(data.slice(6));
        continue;
      }
      const { value, done } = await reader.read();
      if (done) return null;
      text += new TextDecoder().decode(value);
    }
  };
  return { res, next, close: () => stop.abort() };
}

beforeAll(async () => {
  ({ app, pg } = await testApp());
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@inbox.test`, password: PASSWORD, workspaceName: `${name} Studio` })).json().token;
  owner = await signUp('ravi');
  other = await signUp('other');
  const join = async (role: string) => {
    const { inviteUrl } = (await call('POST', '/v1/invitations', { email: `${role}@inbox.test`, role }, owner)).json();
    return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD })).json().token;
  };
  member = await join('member');
  viewer = await join('viewer');
  const people = (await call('GET', '/v1/members', undefined, owner)).json() as { userId: string; role: string }[];
  memberId = people.find((p) => p.role === 'member')!.userId;
  viewerId = people.find((p) => p.role === 'viewer')!.userId;
});
afterAll(() => app?.close());

describe('the chat bubble', () => {
  it('is set up once by owners and admins, and refuses an old revision', async () => {
    const input = { enabled: true, greeting: 'Hi there', assign: 'nobody', expectedRevision: null };
    expect((await call('GET', '/v1/inbox/chat-widget', undefined, viewer)).json()).toEqual({ widget: null });
    expect((await call('PUT', '/v1/inbox/chat-widget', input, member)).statusCode).toBe(403);
    const both = await Promise.all([call('PUT', '/v1/inbox/chat-widget', input, owner), call('PUT', '/v1/inbox/chat-widget', input, owner)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    widget = both.find((r) => r.statusCode === 200)!.json();
    expect((await call('PUT', '/v1/inbox/chat-widget', { ...input, greeting: ' ', expectedRevision: 0 }, owner)).statusCode).toBe(400);
    expect((await call('PUT', '/v1/inbox/chat-widget', { ...input, enabled: false, expectedRevision: 0 }, owner)).json()).toMatchObject({ enabled: false, revision: 1 });
    expect((await call('GET', `/v1/public-chats/${widget.id}`)).json().error.code).toBe('chat_off');
    expect((await say()).json().error.code).toBe('chat_off');
    widget = (await call('PUT', '/v1/inbox/chat-widget', { ...input, expectedRevision: 1 }, owner)).json();
    expect((await call('GET', '/v1/inbox/chat-widget', undefined, other)).json()).toEqual({ widget: null });
  });

  it('brings a visitor back to the same conversation, by cookie or header, and hides notes', async () => {
    const id = newId();
    const key = newId();
    const first = await say('I need a site', undefined, { id, key, name: 'Asha', email: 'asha@client.test' });
    const { token } = first.json() as VisitorReceipt;
    expect(first.headers['set-cookie']).toMatch(/^chat_[0-9a-f]{32}=.*HttpOnly/);
    // The answer was lost, so the page sends the same again without a token.
    // Someone who knows the message but not the browser's own key gets no way in.
    const count = async () => ((await call('GET', '/v1/inbox?status=all', undefined, owner)).json() as ConversationPage).items.length;
    const before = await count();
    expect((await say('I need a site', undefined, { id })).json().error.code).toBe('id_taken');
    expect(await count()).toBe(before); // and leaves no empty conversation behind
    expect((await say('I need a site', undefined, { id, key })).json()).toEqual({ token });
    expect((await say('Changed', undefined, { id, key })).json().error.code).toBe('id_taken');
    await say('By next month', token);
    const [conversation] = ((await call('GET', '/v1/inbox', undefined, viewer)).json() as ConversationPage).items;
    expect(conversation).toMatchObject({ name: 'Asha', email: 'asha@client.test', status: 'open', unread: true, preview: 'By next month' });
    await reply(conversation!.id, 'Hi Asha');
    await reply(conversation!.id, 'Ask for the budget', { kind: 'note' });
    const chat = (await call('GET', `/v1/public-chats/${widget.id}`, undefined, undefined, undefined, token)).json() as PublicChat;
    expect(chat.messages.map((m) => [m.mine, m.body, m.author])).toEqual([[true, 'I need a site', null], [true, 'By next month', null], [false, 'Hi Asha', 'ravi']]);
    const cookie = await app.inject({ method: 'GET', url: `/v1/public-chats/${widget.id}`, headers: { cookie: String(first.headers['set-cookie']).split(';')[0]! } });
    expect(cookie.json()).toMatchObject({ started: true, hasEmail: true });
    expect((await call('GET', `/v1/public-chats/${widget.id}`, undefined, undefined, undefined, 'x'.repeat(43))).json()).toMatchObject({ started: false, messages: [] });
    expect((await thread(conversation!.id)).map((m) => m.direction)).toEqual(['note', 'out', 'in', 'in']);
  });

  it('lets the team answer as many chats as there are', async () => {
    const { token } = await start('Busy day');
    const c = ((await call('GET', '/v1/inbox?status=all', undefined, owner)).json() as ConversationPage).items[0]!;
    expect(token).toBeTruthy();
    const codes = new Set<number>();
    for (let i = 0; i < 105; i++) codes.add((await call('POST', `/v1/inbox/${c.id}/messages`, { id: newId(), kind: 'reply', body: `a${i}` }, owner)).statusCode);
    expect([...codes]).toEqual([201]);
  });

  it('keeps bots and floods out, with a made-up token too', async () => {
    const before = ((await call('GET', '/v1/inbox?status=all', undefined, owner)).json() as ConversationPage).items.length;
    expect((await say('Buy pills', undefined, { homepage: 'x' })).statusCode).toBe(200);
    expect(((await call('GET', '/v1/inbox?status=all', undefined, owner)).json() as ConversationPage).items).toHaveLength(before);
    for (const bad of [{ body: ' ' }, { body: 'x'.repeat(5001) }, { email: 'nope' }, { role: 'owner' }]) expect((await say('x', undefined, bad)).statusCode).toBe(400);
    const fake = 'A'.repeat(43);
    const made = (await say('x', fake)).json() as VisitorReceipt;
    expect(made.token).not.toBe(fake);
    const { token } = await start('Flood');
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await say(`n${i}`, token)).statusCode);
    expect([codes[0], codes.at(-1)]).toEqual([200, 429]);
  });
});

describe('the inbox', () => {
  it('assigns, snoozes, closes and opens again when the visitor writes', async () => {
    const { token, conversation: c } = await start();
    const patch = (body: object, by = owner) => call('PATCH', `/v1/inbox/${c.id}`, body, by);
    expect((await patch({ assigneeId: viewerId, expectedRevision: c.revision })).json().error.code).toBe('invalid_member');
    let now = (await patch({ assigneeId: memberId, expectedRevision: c.revision })).json() as Conversation;
    expect(now.assigneeId).toBe(memberId);
    expect((await patch({ status: 'closed', expectedRevision: c.revision })).json().error.code).toBe('stale');
    for (const bad of [{ status: 'snoozed' }, { status: 'open', snoozedUntil: new Date(Date.now() + 1e6).toISOString() }, {}, { status: 'snoozed', snoozedUntil: '2020-01-01T00:00:00Z' }]) {
      expect((await patch({ ...bad, expectedRevision: now.revision })).statusCode).toBe(400);
    }
    const ids = async (query: string, by = owner) => ((await call('GET', `/v1/inbox?${query}`, undefined, by)).json() as ConversationPage).items.map((x) => x.id);
    now = (await patch({ status: 'snoozed', snoozedUntil: new Date(Date.now() + 1200).toISOString(), expectedRevision: now.revision })).json();
    expect([(await ids('status=snoozed')).includes(c.id), (await ids('status=open')).includes(c.id)]).toEqual([true, false]);
    await new Promise((r) => setTimeout(r, 1300));
    expect([(await ids('status=snoozed')).includes(c.id), (await ids('status=open')).includes(c.id), (await get(c.id)).status]).toEqual([false, true, 'open']);
    const both = await Promise.all([patch({ status: 'closed', expectedRevision: now.revision }), patch({ status: 'closed', expectedRevision: now.revision }, member)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    now = both.find((r) => r.statusCode === 200)!.json();
    await say('One more thing', token);
    expect(await get(c.id)).toMatchObject({ status: 'open', assigneeId: memberId });
    expect((await patch({ status: 'closed', expectedRevision: now.revision })).json().error.code).toBe('stale'); // they have not seen the new message
    expect([await ids('who=me', member), (await ids('who=nobody')).includes(c.id)]).toEqual([[c.id], false]);
  });

  it('counts as read only up to what was seen, for each person, and shows mentions', async () => {
    const { token, conversation: c } = await start('First');
    const [first] = await thread(c.id);
    await say('Second', token);
    const read = (messageId: string, by = owner) => call('POST', `/v1/inbox/${c.id}/read`, { messageId }, by);
    await read(first!.id);
    expect((await get(c.id)).unread).toBe(true);
    await read((await thread(c.id))[0]!.id);
    await read(first!.id); // an older page does not turn it back
    expect([(await get(c.id)).unread, (await get(c.id, member)).unread]).toEqual([false, true]);
    const chats = async (by: string) => ((await call('GET', '/v1/notifications', undefined, by)).json() as NotificationList).chats;
    const [mine, theirs] = [await chats(owner), await chats(member)];
    await say('Third', token);
    expect([await chats(owner), await chats(member)]).toEqual([mine + 1, theirs]);
    await read((await thread(c.id))[0]!.id);
    expect(await chats(owner)).toBe(mine);
    expect((await read(newId())).statusCode).toBe(404);

    expect((await reply(c.id, 'x', { mentions: [memberId] })).statusCode).toBe(400);
    expect((await reply(c.id, 'x', { kind: 'note', mentions: [newId()] })).json().error.code).toBe('invalid_member');
    await reply(c.id, 'Can you take this?', { kind: 'note', mentions: [memberId] });
    expect([(await get(c.id, member)).mentioned, (await get(c.id)).mentioned]).toEqual([true, false]);
    expect(((await call('GET', '/v1/inbox?who=mentions', undefined, member)).json() as ConversationPage).items.map((x) => x.id)).toEqual([c.id]);
    await read((await thread(c.id))[0]!.id, member);
    expect((await get(c.id, member)).mentioned).toBe(false);
  });

  it('saves a retried answer once, and pages', async () => {
    const { conversation: c } = await start();
    const id = newId();
    const codes = [(await reply(c.id, 'Hi', { id })).statusCode, (await reply(c.id, 'Hi', { id })).statusCode, (await reply(c.id, 'Else', { id })).statusCode, (await reply(c.id, 'Hi', { id }, member)).statusCode];
    expect(codes).toEqual([201, 200, 409, 409]);
    const { conversation: d } = await start();
    const noted = { id: newId(), kind: 'note' };
    expect((await reply(d.id, 'See this', { ...noted, mentions: [memberId] })).statusCode).toBe(201);
    expect((await reply(d.id, 'See this', { ...noted, mentions: [] })).json().error.code).toBe('id_taken');
    expect((await reply(d.id, 'See this', { ...noted, mentions: [memberId] })).statusCode).toBe(200);
    // Also when they left the team in between: it was saved.
    const [leaver, last] = [newId(), { id: newId(), kind: 'note' }];
    await pg.query(`insert into users (id, name, email) values ($1, 'Leaver', 'leaver@inbox.test')`, [leaver]);
    await pg.query(`insert into memberships (id, workspace_id, user_id, role) select $1, workspace_id, $2, 'member' from memberships where user_id = $3`, [newId(), leaver, memberId]);
    expect((await reply(d.id, 'Bye', { ...last, mentions: [leaver] })).statusCode).toBe(201);
    await pg.query('delete from memberships where user_id = $1', [leaver]);
    expect((await reply(d.id, 'Bye', { ...last, mentions: [leaver] })).statusCode).toBe(200);
    const page = (await call('GET', `/v1/inbox/${c.id}/messages?limit=1`, undefined, owner)).json() as MessagePage;
    const rest = (await call('GET', `/v1/inbox/${c.id}/messages?limit=1&cursor=${encodeURIComponent(page.nextCursor!)}`, undefined, owner)).json() as MessagePage;
    expect([page.items[0]!.body, rest.items[0]!.body, rest.nextCursor]).toEqual(['Hi', 'Hello', null]);
    const list = (await call('GET', '/v1/inbox?status=all&limit=2', undefined, owner)).json() as ConversationPage;
    const more = (await call('GET', `/v1/inbox?status=all&limit=2&cursor=${encodeURIComponent(list.nextCursor!)}`, undefined, owner)).json() as ConversationPage;
    expect(more.items.some((x) => list.items.some((y) => y.id === x.id))).toBe(false);
  });

  it('is read-only for viewers, and closed to other workspaces', async () => {
    const { conversation: c } = await start();
    const [m] = await thread(c.id, viewer);
    expect([(await reply(c.id, 'x', {}, viewer)).statusCode, (await call('PATCH', `/v1/inbox/${c.id}`, { status: 'closed', expectedRevision: c.revision }, viewer)).statusCode]).toEqual([403, 403]);
    const outside = await Promise.all([
      call('GET', `/v1/inbox/${c.id}`, undefined, other), call('GET', `/v1/inbox/${c.id}/messages`, undefined, other), reply(c.id, 'x', {}, other),
      call('PATCH', `/v1/inbox/${c.id}`, { status: 'closed', expectedRevision: c.revision }, other), call('POST', `/v1/inbox/${c.id}/read`, { messageId: m!.id }, other),
    ]);
    expect(outside.map((r) => r.statusCode)).toEqual([404, 404, 404, 404, 404]);
    expect((await call('GET', '/v1/inbox')).statusCode).toBe(401);
  });
});

describe('live', () => {
  it('tells the team and the visitor within two seconds, and nobody else', async () => {
    const { token, conversation: c } = await start();
    expect((await call('GET', `/v1/public-chats/${widget.id}`)).json().online).toBe(false);
    const team = await stream('/v1/inbox/events', { authorization: `Bearer ${member}` });
    const outside = await stream('/v1/inbox/events', { authorization: `Bearer ${other}` });
    const visitor = await stream(`/v1/public-chats/${widget.id}/events`, { 'x-chat-token': token });
    expect(team.res.headers.get('content-type')).toContain('text/event-stream');
    expect(team.res.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
    await Promise.all([team.next(), outside.next(), visitor.next()]); // the greeting event
    expect((await call('GET', `/v1/public-chats/${widget.id}`)).json().online).toBe(true);

    let heard = false;
    void outside.next().then(() => { heard = true; }, () => {});
    const began = Date.now();
    const event = team.next();
    await say('Anyone there?', token);
    expect(await event).toEqual({ id: c.id });
    await visitor.next(); // their own message, for another tab
    const answer = visitor.next();
    await reply(c.id, 'Yes');
    await answer;
    expect(Date.now() - began).toBeLessThan(2000);
    expect(heard).toBe(false);
    for (const s of [team, outside, visitor]) s.close();
    expect((await fetch(`${base}/v1/inbox/events`)).status).toBe(401);
    expect((await fetch(`${base}/v1/public-chats/${widget.id}/events`)).status).toBe(404);
  });
});
