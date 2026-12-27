import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId, runWorkflows, type Db } from '@c2b/db';
import { WORKFLOW_TEMPLATES, type Workflow, type WorkflowPage, type WorkflowRunPage, type WorkflowRunStep, type WorkflowTest } from '@c2b/schemas';
import { DB } from '../src/tokens.js';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let db: Db;
let pg: Awaited<ReturnType<typeof testApp>>['pg'];
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.40.${Math.floor(++ip / 250)}.${ip % 250}`, headers: token ? { authorization: `Bearer ${token}` } : {} });

const PASSWORD = 'long enough pass';
let owner = '';
let member = '';
let viewer = '';
let other = '';

const task = (id = 't1', title = 'Call {name}') => ({ id, kind: 'create_task', title, dueInDays: 1, priority: 'high', assign: 'owner' });
const body = (over: object = {}) => ({ id: newId(), name: 'Welcome', trigger: { kind: 'lead_created', match: null }, steps: [task()], ...over });
const add = async (over: object = {}, token = owner): Promise<Workflow> => {
  const res = await call('POST', '/v1/workflows', body(over), token);
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
};
const setLive = (w: Workflow, live: boolean, token = owner) => call('PUT', `/v1/workflows/${w.id}/live`, { live, expectedRevision: w.revision }, token);
const lead = async (over: object = {}, token = owner) => (await call('POST', '/v1/leads', { name: 'Asha', ...over }, token)).json() as { id: string };
const runs = async (w: Workflow) => ((await call('GET', `/v1/workflows/${w.id}/runs`, undefined, viewer)).json() as WorkflowRunPage).items;

beforeAll(async () => {
  ({ app, pg } = await testApp({ config: { EMAIL_FROM: 'crm@mail.example.com' } }));
  db = app.get<Db>(DB);
  const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@workflows.test`, password: PASSWORD, workspaceName: `${name} Studio` })).json().token;
  owner = await signUp('ravi');
  other = await signUp('other');
  await pg.query('update users set email_verified_at = now()');
  const join = async (role: string) => {
    const { inviteUrl } = (await call('POST', '/v1/invitations', { email: `${role}@workflows.test`, role }, owner)).json();
    return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD })).json().token;
  };
  member = await join('member');
  viewer = await join('viewer');
});
afterAll(() => app?.close());

describe('workflows', () => {
  it('are made once, published, run for a new lead, and keep running the published version', async () => {
    const input = body();
    const first = await call('POST', '/v1/workflows', input, owner);
    expect(first.statusCode, first.body).toBe(201);
    expect((await call('POST', '/v1/workflows', input, owner)).statusCode).toBe(200);
    expect((await call('POST', '/v1/workflows', { ...input, name: 'Else' }, owner)).json().error.code).toBe('id_taken');
    expect((await call('POST', '/v1/workflows', input, other)).json().error.code).toBe('id_taken');
    let w = first.json() as Workflow;
    expect(w).toMatchObject({ name: 'Welcome', live: false, unpublished: false, waiting: 0, failed: 0, revision: 0 });

    await lead(); // not live yet
    w = (await setLive(w, true)).json();
    expect(w).toMatchObject({ live: true, unpublished: false, revision: 1 });
    const made = await lead({ name: 'Kavya' });
    expect((await runs(w)).map((r) => [r.subjectId, r.subjectName, r.status])).toEqual([[made.id, 'Kavya', 'waiting']]);

    const changed = await call('PATCH', `/v1/workflows/${w.id}`, { name: 'Welcome', trigger: w.trigger, steps: [task('t1', 'Changed')], expectedRevision: 1 }, owner);
    expect(changed.json()).toMatchObject({ live: true, unpublished: true, waiting: 1, revision: 2 });
    await runWorkflows(db);
    const [run] = await runs(w);
    expect(run).toMatchObject({ status: 'done', error: null, version: 1 });
    const log = (await call('GET', `/v1/workflows/${w.id}/runs/${run!.id}`, undefined, viewer)).json() as WorkflowRunStep[];
    expect(log).toMatchObject([{ n: 1, kind: 'create_task', outcome: 'done', detail: 'Added the task “Call Kavya”' }]);
    const tasks = (await call('GET', `/v1/tasks?entity=lead&recordId=${made.id}`, undefined, owner)).json().items;
    expect(tasks).toMatchObject([{ title: 'Call Kavya', priority: 'high' }]);

    w = (await setLive(changed.json(), false)).json();
    expect(w.live).toBe(false);
    await lead();
    expect(await runs(w)).toHaveLength(1);
  });

  it('refuse a draft that makes no sense, and publishing what is not there', async () => {
    const wrong: [object, RegExp][] = [
      [{ name: ' ' }, /name/], [{ extra: 1 }, /./], [{ trigger: { kind: 'lead_created', match: 'x' } }, /starts it/], [{ trigger: { kind: 'lead_status', match: 'odd' } }, /starts it/],
      [{ trigger: { kind: 'deal_stage', match: null }, steps: [{ id: 'a', kind: 'set_status', status: 'new' }] }, /does not fit/],
      [{ steps: [task('a'), task('a')] }, /same id/], [{ steps: [{ id: 'a', kind: 'wait', minutes: 0 }] }, /minute/], [{ steps: [{ id: 'a', kind: 'set_status', status: 'converted' }] }, /./],
      [{ steps: [{ id: 'a', kind: 'if', field: 'constructor', op: 'is', value: 'x', then: [], else: [] }] }, /does not have/],
      [{ steps: [{ id: 'a', kind: 'if', field: 'score', op: 'more', value: 'lots', then: [], else: [] }] }, /number/],
      [{ steps: [{ id: 'a', kind: 'if', field: 'source', op: 'more', value: '1', then: [], else: [] }] }, /Only numbers/],
      [{ steps: Array.from({ length: 31 }, (_, i) => task(`t${i}`)) }, /at most 30/],
    ];
    for (const [over, message] of wrong) {
      const res = await call('POST', '/v1/workflows', body(over), owner);
      expect([res.statusCode, JSON.stringify(over)]).toEqual([400, JSON.stringify(over)]);
      expect(res.json().error.message).toMatch(message);
    }
    const nested = (depth: number): object => ({ id: `d${depth}`, kind: 'if', field: 'email', op: 'set', value: '', then: depth ? [nested(depth - 1)] : [], else: [] });
    expect((await call('POST', '/v1/workflows', body({ steps: [nested(1)] }), owner)).statusCode).toBe(201);
    expect((await call('POST', '/v1/workflows', body({ steps: [nested(2)] }), owner)).statusCode).toBe(400);

    const theirTag = (await call('POST', '/v1/tags', { name: 'Theirs' }, other)).json().id;
    const cases: [object, RegExp][] = [
      [{ steps: [] }, /at least one step/], [{ steps: [{ id: 'a', kind: 'add_tag', tagId: theirTag }] }, /tag/], [{ steps: [{ id: 'a', kind: 'assign_owner', ownerId: newId() }] }, /team/],
      [{ trigger: { kind: 'form_submitted', match: newId() } }, /form/], [{ trigger: { kind: 'deal_stage', match: newId() } }, /stage/], [{ trigger: { kind: 'lead_tagged', match: theirTag } }, /tag/],
    ];
    for (const [over, message] of cases) {
      const res = await setLive(await add(over), true);
      expect([res.statusCode, res.json().error.code]).toEqual([400, 'cannot_publish']);
      expect(res.json().error.message).toMatch(message);
    }
  });

  it('show what a draft would do, without doing it', async () => {
    const w = await add({ steps: [{ id: 'a', kind: 'if', field: 'email', op: 'set', value: '', then: [task()], else: [{ id: 'b', kind: 'wait', minutes: 60 }] }] });
    const made = await lead({ name: 'Meera', email: 'meera@client.test' });
    const res = await call('POST', `/v1/workflows/${w.id}/test`, { recordId: made.id }, viewer);
    expect(res.json() as WorkflowTest).toEqual({ recordName: 'Meera', steps: [{ stepId: 'a', kind: 'if', detail: 'Yes' }, { stepId: 't1', kind: 'create_task', detail: 'Would add the task “Call Meera”' }] });
    expect((await call('GET', `/v1/tasks?entity=lead&recordId=${made.id}`, undefined, owner)).json().items).toEqual([]);
    // An address that got its emails for today: it says so, as the run would.
    const mail = await add({ steps: [{ id: 'm', kind: 'send_email', subject: 'Hi {person}', body: 'Hello' }] });
    const says = async () => ((await call('POST', `/v1/workflows/${mail.id}/test`, { recordId: made.id }, viewer)).json() as WorkflowTest).steps[0]!.detail;
    expect(await says()).toBe('Would email “Hi Meera”');
    await pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, content, created_by) select gen_random_uuid(), m.workspace_id, 'workflow', 'meera@client.test', 'x', '{}', m.user_id
      from leads l join memberships m on m.workspace_id = l.workspace_id and m.role = 'owner', generate_series(1, 10) where l.id = $1`, [made.id]);
    expect(await says()).toBe('Would send nothing: a limit on emails in a day was reached');
    await pg.query(`delete from emails where to_email = 'meera@client.test'`);
    const theirs = await lead({}, other);
    expect((await call('POST', `/v1/workflows/${w.id}/test`, { recordId: theirs.id }, owner)).statusCode).toBe(404);
  });

  it('page, refuse old revisions, and stop a run', async () => {
    let w = await add({ steps: [{ id: 'a', kind: 'wait', minutes: 60 }] });
    const old = w;
    w = (await setLive(w, true)).json();
    expect((await setLive(old, false)).json().error.code).toBe('stale');
    expect((await call('PATCH', `/v1/workflows/${w.id}`, { name: 'x', trigger: w.trigger, steps: w.steps, expectedRevision: 0 }, owner)).json().error.code).toBe('stale');
    const both = await Promise.all([setLive(w, false), setLive(w, true)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    w = both.find((r) => r.statusCode === 200)!.json();
    if (!w.live) w = (await setLive(w, true)).json();
    await lead();
    await lead();
    const page = (await call('GET', `/v1/workflows/${w.id}/runs?limit=1`, undefined, viewer)).json() as WorkflowRunPage;
    const rest = (await call('GET', `/v1/workflows/${w.id}/runs?limit=1&cursor=${encodeURIComponent(page.nextCursor!)}`, undefined, viewer)).json() as WorkflowRunPage;
    expect(new Set([page.items[0]!.id, rest.items[0]!.id]).size).toBe(2);
    expect(rest.nextCursor).toBeNull();
    const stop = `/v1/workflows/${w.id}/runs/${page.items[0]!.id}/stop`;
    expect([(await call('POST', stop, undefined, member)).statusCode, (await call('POST', stop, undefined, other)).statusCode]).toEqual([403, 404]);
    expect((await call('POST', stop, undefined, owner)).statusCode).toBe(204);
    expect((await call('POST', stop, undefined, owner)).json().error.code).toBe('run_finished');
    const list = (await call('GET', '/v1/workflows?limit=2', undefined, viewer)).json() as WorkflowPage;
    expect(list.items[0]).toMatchObject({ id: w.id, waiting: 1 });
    const second = (await call('GET', `/v1/workflows?limit=2&cursor=${encodeURIComponent(list.nextCursor!)}`, undefined, viewer)).json() as WorkflowPage;
    expect(second.items.some((x) => list.items.some((y) => y.id === x.id))).toBe(false);
    expect((await call('DELETE', `/v1/workflows/${w.id}`, undefined, owner)).statusCode).toBe(204);
    expect((await call('DELETE', `/v1/workflows/${w.id}`, undefined, owner)).statusCode).toBe(404);
  });

  it('come ready-made: each template installs, publishes and starts', async () => {
    const live = new Map<string, Workflow>();
    for (const { name, trigger, steps, key } of WORKFLOW_TEMPLATES) {
      const res = await setLive(await add({ name, trigger, steps }), true);
      expect([key, res.statusCode]).toEqual([key, 200]);
      live.set(key, res.json());
    }
    const made = await lead({ name: 'Template lead' });
    await runWorkflows(db);
    const run = live.get('speed-to-lead')!;
    expect(await runs(run)).toMatchObject([{ subjectId: made.id, status: 'waiting', error: null }]);
    expect((await call('GET', `/v1/tasks?entity=lead&recordId=${made.id}`, undefined, owner)).json().items).toMatchObject([{ title: 'Call Template lead', priority: 'high' }]);
    for (const w of live.values()) await setLive(w, false);
  });

  it('are managed by owners and admins only, and never seen from another workspace', async () => {
    const w = await add();
    const draft = { name: 'x', trigger: w.trigger, steps: w.steps, expectedRevision: 0 };
    for (const token of [member, viewer]) {
      const codes = [await call('POST', '/v1/workflows', body(), token), await call('PATCH', `/v1/workflows/${w.id}`, draft, token), await setLive(w, true, token), await call('DELETE', `/v1/workflows/${w.id}`, undefined, token)];
      expect(codes.map((r) => r.statusCode)).toEqual([403, 403, 403, 403]);
      expect((await call('GET', `/v1/workflows/${w.id}`, undefined, token)).statusCode).toBe(200);
    }
    const [run] = [newId()];
    const outside = await Promise.all([
      call('GET', `/v1/workflows/${w.id}`, undefined, other), call('PATCH', `/v1/workflows/${w.id}`, draft, other), setLive(w, true, other), call('DELETE', `/v1/workflows/${w.id}`, undefined, other),
      call('GET', `/v1/workflows/${w.id}/runs`, undefined, other), call('GET', `/v1/workflows/${w.id}/runs/${run}`, undefined, other), call('POST', `/v1/workflows/${w.id}/test`, { recordId: newId() }, other),
    ]);
    expect(outside.map((r) => r.statusCode)).toEqual(outside.map(() => 404));
    expect((await call('GET', '/v1/workflows')).statusCode).toBe(401);
  });
});
