import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import type { Notification, NotificationList, Task, TaskPage } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.34.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const PASSWORD = 'long enough pass';
let owner = '';
let member = '';
let viewer = '';
let other = '';
let memberId = '';
let ownerId = '';

async function join(role: 'member' | 'viewer', email: string): Promise<string> {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email, role }, owner)).json();
  return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD })).json().token;
}

beforeAll(async () => {
  ({ app, pg } = await testApp());
  owner = (await call('POST', '/v1/auth/sign-up', { name: 'Ravi', email: 'ravi@tasks.test', password: PASSWORD, workspaceName: 'Ravi Studio' })).json().token;
  other = (await call('POST', '/v1/auth/sign-up', { name: 'Other', email: 'other@tasks.test', password: PASSWORD, workspaceName: 'Other Co' })).json().token;
  member = await join('member', 'member@tasks.test');
  viewer = await join('viewer', 'viewer@tasks.test');
  ownerId = (await call('GET', '/v1/profile', undefined, owner)).json().id;
  memberId = (await call('GET', '/v1/profile', undefined, member)).json().id;
});
afterAll(() => app?.close());

const add = async (over: Record<string, unknown> = {}, token = owner): Promise<Task> => {
  const res = await call('POST', '/v1/tasks', { id: newId(), title: 'Send the draft', ...over }, token);
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
};
const list = async (query: string, token = owner) => (await call('GET', `/v1/tasks?${query}`, undefined, token)).json() as TaskPage;
/** The date in a zone, `days` from now. */
const day = (days: number, zone = 'Asia/Kolkata') => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(Date.now() + days * 86_400_000);
const remind = () => pg.query('select send_task_reminders(100)');

describe('tasks', () => {
  it('sorts into overdue, today, upcoming and no day, and pages in that order', async () => {
    const record = (await call('POST', '/v1/contacts', { name: 'Paged' }, owner)).json();
    const link = { entity: 'contact', recordId: record.id };
    const none = await add({ ...link, dueOn: null });
    const upcoming = await add({ ...link, dueOn: day(3), dueTime: '10:30' });
    const today = await add({ ...link, dueOn: day(0) });
    const overdue = await add({ ...link, dueOn: day(-1) });
    expect([none, upcoming, today, overdue].map((t) => t.bucket)).toEqual(['none', 'upcoming', 'today', 'overdue']);
    expect(upcoming).toMatchObject({ dueOn: day(3), dueTime: '10:30', assigneeId: ownerId, assigneeName: 'Ravi', priority: 'normal', link: { entity: 'contact', id: record.id, name: 'Paged' } });
    const seen: string[] = [];
    let cursor = '';
    for (let i = 0; i < 4; i++) {
      const page = await list(`entity=contact&recordId=${record.id}&limit=1${cursor && `&cursor=${cursor}`}`);
      seen.push(...page.items.map((t) => t.id));
      cursor = page.nextCursor ?? '';
    }
    expect([seen, cursor]).toEqual([[overdue.id, today.id, upcoming.id, none.id], '']);
    expect((await list(`entity=contact&recordId=${record.id}&due=now`)).items.map((t) => t.id)).toEqual([overdue.id, today.id]);
  });

  it('counts my overdue and today tasks for Home', async () => {
    const counts = async () => (await call('GET', '/v1/tasks/counts', undefined, member)).json();
    expect(await counts()).toEqual({ overdue: 0, today: 0 });
    await add({ dueOn: day(-2) }, member);
    await add({ dueOn: day(0) }, member);
    await add({ dueOn: day(0), assigneeId: ownerId }, member);
    expect(await counts()).toEqual({ overdue: 1, today: 1 });
  });

  it('shows each reader the due time on their own clock', async () => {
    const task = await add({ dueOn: '2030-06-15', dueTime: '09:30' });   // 04:00 UTC
    await call('PATCH', '/v1/profile', { timezone: 'America/New_York' }, member);
    const theirs = (await list('limit=100', member)).items.find((t) => t.id === task.id);
    expect(theirs).toMatchObject({ dueOn: '2030-06-15', dueTime: '00:00' });
    // The same wall-clock time on both sides of New York's clock change on 10 March 2030.
    const before = await add({ dueOn: '2030-03-09', dueTime: '09:00' }, member);
    const after = await add({ dueOn: '2030-03-10', dueTime: '09:00' }, member);
    expect([before.dueTime, after.dueTime]).toEqual(['09:00', '09:00']);
    const { rows } = await pg.query<{ gap: string }>(`select ((select due_at from tasks where id = $1) - (select due_at from tasks where id = $2))::text as gap`, [after.id, before.id]);
    expect(rows[0]!.gap).toBe('23:00:00');
    await call('PATCH', '/v1/profile', { timezone: null }, member);
  });

  it('completes, reopens, reassigns, reschedules and deletes', async () => {
    const task = await add({ dueOn: day(1), dueTime: '08:00' });
    let revision = 0;
    const patch = async (body: object) => {
      const res = await call('PATCH', `/v1/tasks/${task.id}`, { ...body, expectedRevision: revision }, member);
      expect(res.statusCode, res.body).toBe(200);
      revision = (res.json() as Task).revision;
      return res.json() as Task;
    };
    const done = await patch({ done: true });
    expect([done.bucket, (await patch({ done: true })).doneAt]).toEqual(['done', done.doneAt]);
    expect((await list('status=done')).items.map((t) => t.id)).toContain(task.id);
    expect(await patch({ done: false })).toMatchObject({ bucket: 'upcoming', doneAt: null, dueTime: '08:00' });
    expect(await patch({ assigneeId: memberId, title: 'Send it' })).toMatchObject({ assigneeId: memberId, title: 'Send it', dueTime: '08:00' });
    expect(await patch({ dueOn: day(2) })).toMatchObject({ dueOn: day(2), dueTime: null });
    expect(await patch({ dueOn: null })).toMatchObject({ dueOn: null, bucket: 'none' });
    expect((await call('DELETE', `/v1/tasks/${task.id}`, undefined, member)).statusCode).toBe(204);
    expect((await call('PATCH', `/v1/tasks/${task.id}`, { done: true, expectedRevision: revision }, member)).statusCode).toBe(404);
    expect((await call('DELETE', `/v1/tasks/${task.id}`, undefined, member)).statusCode).toBe(404);
  });

  it('two edits of the same version: one is saved, the other is refused with the newer task', async () => {
    const task = await add({});
    const edit = (body: object) => call('PATCH', `/v1/tasks/${task.id}`, body, member);
    const both = await Promise.all(['Mine', 'Theirs'].map((title) => edit({ title, expectedRevision: task.revision })));
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const saved = both.find((r) => r.statusCode === 200)!.json() as Task;
    expect(both.find((r) => r.statusCode === 409)!.json().error).toMatchObject({ code: 'stale', task: { title: saved.title, revision: 1 } });
    expect((await edit({ title: 'No version' })).statusCode).toBe(400);
    expect((await edit({ done: true })).statusCode).toBe(400);
    // Ticking off counts as a change. Sent twice it is done once; sent again after someone reopened it, it is refused.
    const tick = () => edit({ done: true, expectedRevision: 1 });
    expect([(await tick()).json().revision, (await tick()).json().revision]).toEqual([2, 2]);
    expect((await edit({ done: false, expectedRevision: 2 })).json()).toMatchObject({ doneAt: null, revision: 3 });
    expect((await tick()).statusCode).toBe(409);
    expect((await edit({ title: 'Older', expectedRevision: 1 })).statusCode).toBe(409);
  });

  it('a retried create returns the same task; a reused id is refused', async () => {
    const body = { id: newId(), title: 'Once', dueOn: day(1) };
    const both = await Promise.all([call('POST', '/v1/tasks', body, member), call('POST', '/v1/tasks', body, member)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 201]);
    const conflict = await call('POST', '/v1/tasks', { ...body, title: 'Twice' }, member);
    expect([conflict.statusCode, conflict.json().error.code]).toEqual([409, 'id_taken']);
    expect((await call('POST', '/v1/tasks', body, other)).statusCode).toBe(409);
  });

  it('links to every kind of record, and shows none once that record is deleted', async () => {
    const contact = (await call('POST', '/v1/contacts', { name: 'Linked' }, owner)).json();
    const company = (await call('POST', '/v1/companies', { name: 'Linked Co' }, owner)).json();
    const lead = (await call('POST', '/v1/leads', { name: 'Linked lead' }, owner)).json();
    for (const [entity, record] of [['contact', contact], ['company', company], ['lead', lead]] as const) {
      expect((await add({ entity, recordId: record.id })).link).toEqual({ entity, id: record.id, name: record.name });
    }
    await call('DELETE', `/v1/contacts/${contact.id}`, undefined, owner);
    expect((await list(`entity=contact&recordId=${contact.id}`)).items.map((t) => t.link)).toEqual([null]);
    expect((await call('POST', '/v1/tasks', { id: newId(), title: 'x', entity: 'contact', recordId: contact.id }, owner)).statusCode).toBe(404);
  });

  it('refuses viewers, other workspaces and bad input', async () => {
    const task = await add();
    const contact = (await call('POST', '/v1/contacts', { name: 'Ours' }, owner)).json();
    expect((await call('GET', '/v1/tasks', undefined, viewer)).statusCode).toBe(200);
    expect((await call('GET', '/v1/tasks')).statusCode).toBe(401);
    expect((await call('POST', '/v1/tasks', { id: newId(), title: 'x' }, viewer)).statusCode).toBe(403);
    expect((await call('PATCH', `/v1/tasks/${task.id}`, { done: true, expectedRevision: 0 }, viewer)).statusCode).toBe(403);
    expect((await call('DELETE', `/v1/tasks/${task.id}`, undefined, viewer)).statusCode).toBe(403);
    expect((await call('PATCH', `/v1/tasks/${task.id}`, { done: true, expectedRevision: 0 }, other)).statusCode).toBe(404);
    expect((await call('DELETE', `/v1/tasks/${task.id}`, undefined, other)).statusCode).toBe(404);
    expect((await list('limit=100', other)).items).toEqual([]);
    expect((await call('POST', '/v1/tasks', { id: newId(), title: 'x', entity: 'contact', recordId: contact.id }, other)).statusCode).toBe(404);
    for (const body of [
      { title: ' ' }, { title: 'x', dueTime: '10:00' }, { title: 'x', dueOn: '2026-02-30' }, { title: 'x', dueOn: day(1), dueTime: '25:00' },
      { title: 'x', entity: 'contact' }, { title: 'x', priority: 'urgent' }, { title: 'x', workspaceId: newId() }, { title: 'x', assigneeId: newId() }, { title: 'x', dueOn: '0001-01-01' },
    ]) expect((await call('POST', '/v1/tasks', { id: newId(), ...body }, owner)).statusCode, JSON.stringify(body)).toBe(400);
    expect((await call('PATCH', `/v1/tasks/${task.id}`, {}, owner)).statusCode).toBe(400);
    expect((await call('GET', '/v1/tasks?cursor=nope', undefined, owner)).statusCode).toBe(400);
  });
});

describe('notifications', () => {
  const taskOf = (n: Notification) => (n.kind === 'task_due' ? n.task : undefined);
  const mine = async (token: string) => (await call('GET', '/v1/notifications', undefined, token)).json() as NotificationList;

  it('arrive once when a task is due, again for a new time or person, and go with their task', async () => {
    await remind();                                      // what earlier tests left due
    const base = (await mine(member)).unread;
    const task = await add({ title: 'Ring the client', assigneeId: memberId, dueOn: day(-1), dueTime: '10:00' });
    await remind();
    await remind();
    let got = await mine(member);
    expect([got.unread, taskOf(got.items[0]!)?.title, got.items[0]!.readAt]).toEqual([base + 1, 'Ring the client', null]);

    // Another person cannot mark it read.
    const ids = [got.items[0]!.id];
    expect((await call('POST', '/v1/notifications/read', { ids }, owner)).statusCode).toBe(204);
    expect((await mine(member)).unread).toBe(base + 1);
    expect((await call('POST', '/v1/notifications/read', { ids }, member)).statusCode).toBe(204);
    expect((await mine(member)).unread).toBe(base);

    // Saving the same time again is not a new reminder; a different one is.
    await call('PATCH', `/v1/tasks/${task.id}`, { dueOn: day(-1), dueTime: '10:00', expectedRevision: 0 }, member);
    await remind();
    expect((await mine(member)).unread).toBe(base);
    await call('PATCH', `/v1/tasks/${task.id}`, { dueOn: day(-1), dueTime: '11:00', expectedRevision: 1 }, member);
    await remind();
    expect((await mine(member)).unread).toBe(base + 1);

    await call('PATCH', `/v1/tasks/${task.id}`, { assigneeId: ownerId, expectedRevision: 2 }, member);
    await remind();
    expect(taskOf((await mine(owner)).items[0]!)?.id).toBe(task.id);
    // It is no longer the member's: what they were told of it is gone.
    expect((await mine(member)).unread).toBe(base);

    await call('DELETE', `/v1/tasks/${task.id}`, undefined, owner);
    got = await mine(member);
    expect([got.unread, got.items.some((n) => taskOf(n)?.id === task.id)]).toEqual([base, false]);
  });

  it('show older unread ones once the newer are read', async () => {
    for (let i = 0; i < 25; i++) await add({ title: `Pile ${i}`, assigneeId: memberId, dueOn: day(-1) });
    await remind();
    const before = await mine(member);
    expect([before.unread >= 25, before.items.length]).toEqual([true, 20]);
    await call('POST', '/v1/notifications/read', { ids: before.items.map((n) => n.id) }, member);
    const after = await mine(member);
    expect(after.unread).toBe(before.unread - 20);
    const unread = after.items.filter((n) => !n.readAt);
    expect(after.items.slice(0, unread.length)).toEqual(unread);
    expect(unread).toHaveLength(after.unread);
  });

  it('refuse bad input and strangers', async () => {
    expect((await call('GET', '/v1/notifications')).statusCode).toBe(401);
    expect((await call('POST', '/v1/notifications/read', { ids: [] }, owner)).statusCode).toBe(400);
    expect((await call('POST', '/v1/notifications/read', { ids: ['x'] }, owner)).statusCode).toBe(400);
  });
});
