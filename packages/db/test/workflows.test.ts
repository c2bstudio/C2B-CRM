import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { contacts, contactTags, deals, invoices, leads, leadTags, pipelines, projects, quotes, stages, tags, tasks, workflowRuns, webhooks, workflowRunSteps, workflows, workflowVersions } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';
import { loadWorkflowRecord, previewWorkflow, runWorkflows, type WorkflowStep } from '../src/workflow-engine.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0040 and the engine: once per trigger, safe to restart, no endless loops.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
/** Alpha again, through an admin whose role the tests change. */
let admin: typeof a;
let tag = '';
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, fn);

let n = 0;
type Body = WorkflowStep extends infer S ? S extends { id: string } ? Omit<S, 'id'> : never : never;
const step = (s: Body) => ({ id: `s${++n}`, ...s }) as WorkflowStep;
const task = (title: string, over = {}) => step({ kind: 'create_task', title, dueInDays: 1, priority: 'normal', assign: 'owner', ...over } as Body);

async function publish(kind: string, match: string | null, steps: WorkflowStep[], w = a, id = newId()): Promise<string> {
  await as(w, async (tx) => {
    await tx.insert(workflows).values({ id, workspaceId: w.workspaceId, name: `Flow ${id.slice(-4)}`, trigger: { kind, match }, steps, createHash: Buffer.alloc(32) }).onConflictDoNothing();
    const [row] = await tx.select().from(workflows).where(eq(workflows.id, id));
    const version = row!.lastVersion + 1;
    await tx.insert(workflowVersions).values({ id: newId(), workspaceId: w.workspaceId, workflowId: id, version, triggerKind: kind, triggerMatch: match, steps, publishedBy: w.ownerId });
    await tx.update(workflows).set({ liveVersion: version, lastVersion: version }).where(eq(workflows.id, id));
  });
  return id;
}
const off = (id: string, w = a) => as(w, (tx) => tx.update(workflows).set({ liveVersion: null }).where(eq(workflows.id, id)));
const addLead = async (over: Partial<typeof leads.$inferInsert> = {}, w = a) => {
  const id = newId();
  await as(w, (tx) => tx.insert(leads).values({ id, workspaceId: w.workspaceId, name: 'Asha', ownerId: w.ownerId, ...over }));
  return id;
};
const runsOf = (id: string, w = a) => as(w, (tx) => tx.select().from(workflowRuns).where(eq(workflowRuns.workflowId, id)).orderBy(workflowRuns.id));
const logOf = (run: string) => as(a, (tx) => tx.select().from(workflowRunSteps).where(eq(workflowRunSteps.runId, run)).orderBy(workflowRunSteps.n));
const tasksFor = (lead: string, w = a) => as(w, (tx) => tx.select().from(tasks).where(eq(tasks.leadId, lead)));
/** Lets the waits of a workflow be over. */
const pass = (id: string) => pg.query(`update workflow_runs set due_at = now() where workflow_id = $1 and status = 'waiting'`, [id]);

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err!.message} ${err!.cause?.message ?? ''}`).toMatch(pattern);
}

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  admin = { ...a, ownerId: newId() };
  await pg.query(`insert into users (id, email, name) values ($1, 'admin@alpha.test', 'Admin')`, [admin.ownerId]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'admin')`, [newId(), a.workspaceId, admin.ownerId]);
  tag = newId();
  await as(a, (tx) => tx.insert(tags).values({ id: tag, workspaceId: a.workspaceId, name: 'Hot' }));
});

describe('a run', () => {
  it('takes every step once, waits through a restart, and logs each one', async () => {
    const id = await publish('lead_created', null, [
      task('Call {name}'), step({ kind: 'wait', minutes: 1 }), step({ kind: 'set_status', status: 'contacted' }), step({ kind: 'add_tag', tagId: tag }),
    ]);
    const lead = await addLead();
    await addLead({ importRef: newId() }); // from a CSV file: starts nothing
    expect(await runsOf(id)).toHaveLength(1);
    await runWorkflows(db);
    await runWorkflows(db); // still waiting, whoever asks
    expect((await tasksFor(lead)).map((t) => [t.title, t.assigneeId === a.ownerId, t.dueOn !== null])).toEqual([['Call Asha', true, true]]);
    const [waiting] = await runsOf(id);
    expect(waiting).toMatchObject({ status: 'waiting', stepsDone: 2, lockedUntil: null });
    expect(waiting!.dueAt.getTime()).toBeGreaterThan(Date.now() + 50_000);

    // A worker takes it and dies: nobody else gets it until its hold runs out, then it goes on.
    await pass(id);
    await pg.query(`select * from claim_workflow_runs(10)`);
    await runWorkflows(db);
    expect((await runsOf(id))[0]!.stepsDone).toBe(2);
    await pg.query(`update workflow_runs set locked_until = now() - interval '1 second'`);
    await runWorkflows(db);
    const [run] = await runsOf(id);
    expect(run).toMatchObject({ status: 'done', stepsDone: 4, todo: [] });
    expect((await logOf(run!.id)).map((s) => [s.n, s.kind, s.outcome])).toEqual([[1, 'create_task', 'done'], [2, 'wait', 'done'], [3, 'set_status', 'done'], [4, 'add_tag', 'done']]);
    expect((await as(a, (tx) => tx.select().from(leads).where(eq(leads.id, lead))))[0]!.status).toBe('contacted');
    expect(await as(a, (tx) => tx.select().from(leadTags).where(eq(leadTags.recordId, lead)))).toHaveLength(1);
    expect(await tasksFor(lead)).toHaveLength(1);
    await off(id);
  });

  it('follows the right branch', async () => {
    const id = await publish('lead_created', null, [
      step({ kind: 'if', field: 'score', op: 'more', value: '50', then: [task('High'), step({ kind: 'if', field: 'source', op: 'is', value: 'WEB', then: [task('Web')], else: [] })], else: [task('Low')] }),
      task('Both'),
    ]);
    const [high, low, none] = [await addLead({ score: 90, source: 'web' }), await addLead({ score: 10 }), await addLead()];
    await runWorkflows(db);
    const titles = async (lead: string) => (await tasksFor(lead)).map((t) => t.title).sort();
    expect([await titles(high), await titles(low), await titles(none)]).toEqual([['Both', 'High', 'Web'], ['Both', 'Low'], ['Both', 'Low']]);
    await off(id);

    const [version] = await as(a, (tx) => tx.select().from(workflowVersions).where(eq(workflowVersions.workflowId, id)));
    const record = await as(a, (tx) => loadWorkflowRecord(tx, 'lead', high));
    const before = (await tasksFor(high)).length;
    expect(previewWorkflow(version!.steps as WorkflowStep[], record!).map((p) => p.detail)).toEqual(['Yes', 'Would add the task “High”', 'Yes', 'Would add the task “Web”', 'Would add the task “Both”']);
    const after = step({ kind: 'if', field: 'status', op: 'is', value: 'contacted', then: [task('Next')], else: [] });
    expect(previewWorkflow([step({ kind: 'set_status', status: 'contacted' }), after], record!).map((p) => p.detail)).toEqual(['Would set the status to contacted', 'Yes', 'Would add the task “Next”']);
    expect(previewWorkflow([after], record!).map((p) => p.detail)).toEqual(['No']);
    expect(previewWorkflow([step({ kind: 'set_status', status: 'contacted' }), after], { ...record!, fields: { ...record!.fields, status: 'converted' } }).map((p) => p.detail)).toEqual(['Would leave it as it is: the lead is converted', 'No']);
    expect(await tasksFor(high)).toHaveLength(before);
  });

  it('keeps runs with a newer kind of step from a worker that does not know it', async () => {
    const inner = step({ kind: 'if', field: 'email', op: 'set', value: '', then: [], else: [step({ kind: 'tell_webhooks' })] });
    const [newer, older] = [await publish('lead_created', null, [task('First'), inner]), await publish('lead_created', null, [task('Only')])];
    await addLead();
    const claimed = (await pg.query<{ workflow_id: string }>('select workflow_id from claim_workflow_runs(10)')).rows.map((r) => r.workflow_id);
    expect(claimed).toEqual([older]);
    await pg.query('update workflow_runs set locked_until = null');
    await runWorkflows(db);
    expect([(await runsOf(newer))[0]!.status, (await runsOf(older))[0]!.status]).toEqual(['done', 'done']);
    await off(newer);
    await off(older);
  });

  it('tells the webhooks that listen, in its own workspace only', async () => {
    const hook = async (events: string[], w = a, active = true) => {
      const id = newId();
      await as(w, (tx) => tx.insert(webhooks).values({ id, workspaceId: w.workspaceId, url: 'https://hooks.example.com/in', events, active, createdBy: w.ownerId, createHash: Buffer.alloc(32) }));
      return id;
    };
    const id = await publish('lead_created', null, [step({ kind: 'tell_webhooks' })]);
    await addLead();
    await runWorkflows(db);
    const listening = await hook(['workflow.step']);
    const others = [await hook(['lead.status_changed']), await hook(['workflow.step'], a, false), await hook(['workflow.step'], b)];
    const lead = await addLead({ email: 'asha@x.test' });
    await runWorkflows(db);
    const runs = await runsOf(id);
    expect((await Promise.all(runs.map((r) => logOf(r.id)))).flat().map((s) => [s.outcome, s.detail]).sort()).toEqual([['done', 'No webhook listens for workflows yet'], ['done', 'Told 1 webhook']]);
    const sent = (await pg.query<{ webhook_id: string; event: string; data: object }>('select webhook_id, event, data from webhook_deliveries')).rows;
    expect(sent).toMatchObject([{ webhook_id: listening, event: 'workflow.step', data: { workflow: { id }, record: { type: 'lead', id: lead, name: 'Asha', email: 'asha@x.test', status: 'new' } } }]);
    expect(others).not.toContain(sent[0]!.webhook_id);
    await expectDbError(as(a, (tx) => tx.execute(sql`select workflow_tell_webhooks(${runs[0]!.id}::uuid, 's', '{}'::jsonb)`)), /permission denied/);
    await off(id);
  });

  it('finishes on the version it started with, and stops when its workflow is deleted', async () => {
    const id = await publish('lead_created', null, [step({ kind: 'wait', minutes: 60 }), task('Old')]);
    const first = await addLead();
    await runWorkflows(db);
    await publish('lead_created', null, [task('New')], a, id);
    const second = await addLead();
    await pass(id);
    await runWorkflows(db);
    expect([(await tasksFor(first)).map((t) => t.title), (await tasksFor(second)).map((t) => t.title)]).toEqual([['Old'], ['New']]);

    await publish('lead_created', null, [step({ kind: 'wait', minutes: 60 }), task('Never')], a, id);
    const third = await addLead();
    await runWorkflows(db);
    await as(a, (tx) => tx.update(workflows).set({ deletedAt: new Date(), liveVersion: null }).where(eq(workflows.id, id)));
    await addLead();
    await pass(id);
    await runWorkflows(db);
    expect((await runsOf(id)).map((r) => r.status)).toEqual(expect.arrayContaining(['done', 'done', 'stopped']));
    expect(await runsOf(id)).toHaveLength(3);
    // As if one had been saved just after the delete looked: it never acts.
    await pg.query(`update workflow_runs set status = 'waiting', finished_at = null, due_at = now(), lease = 7 where workflow_id = $1 and status = 'stopped'`, [id]);
    const [late] = (await runsOf(id)).filter((r) => r.status === 'waiting');
    expect((await pg.query('select * from hold_workflow_run($1, 7)', [late!.id])).rows).toEqual([]);
    await runWorkflows(db);
    expect((await runsOf(id)).filter((r) => r.status === 'stopped')).toHaveLength(1);
    expect(await tasksFor(third)).toEqual([]);
  });

  it('cannot start itself again, nor go round through another', async () => {
    const ping = await publish('lead_status', 'contacted', [step({ kind: 'set_status', status: 'qualified' })]);
    const pong = await publish('lead_status', 'qualified', [step({ kind: 'set_status', status: 'contacted' })]);
    const lead = await addLead();
    await as(a, (tx) => tx.update(leads).set({ status: 'contacted' }).where(eq(leads.id, lead)));
    await runWorkflows(db);
    expect([(await runsOf(ping)).length, (await runsOf(pong)).length]).toEqual([1, 1]);
    // Someone changing it by hand starts it afresh.
    await as(a, (tx) => tx.update(leads).set({ status: 'new' }).where(eq(leads.id, lead)));
    await as(a, (tx) => tx.update(leads).set({ status: 'contacted' }).where(eq(leads.id, lead)));
    await runWorkflows(db);
    expect((await runsOf(ping)).length).toBe(2);
    await off(ping);
    await off(pong);
  });

  it('is marked failed when a step cannot work, and tried three times when it might', async () => {
    const gone = newId();
    await as(a, (tx) => tx.insert(tags).values({ id: gone, workspaceId: a.workspaceId, name: 'Gone' }));
    const id = await publish('lead_created', null, [step({ kind: 'add_tag', tagId: gone }), task('After')]);
    await as(a, (tx) => tx.delete(tags).where(eq(tags.id, gone)));
    const lead = await addLead();
    await runWorkflows(db);
    const [run] = await runsOf(id);
    expect(run).toMatchObject({ status: 'failed', error: 'The tag was deleted', attempts: 1 });
    expect((await logOf(run!.id)).map((s) => s.outcome)).toEqual(['failed']);
    expect(await tasksFor(lead)).toEqual([]);
    await off(id);

    // A status the table refuses: an error the engine does not know.
    const odd = await publish('lead_created', null, [step({ kind: 'set_status', status: 'nonsense' })]);
    await addLead();
    for (const left of ['waiting', 'waiting', 'failed']) {
      await runWorkflows(db);
      expect((await runsOf(odd))[0]).toMatchObject({ status: left, error: 'Something went wrong in this step' });
      await pass(odd);
    }
    await off(odd);

    const late = await publish('lead_created', null, [step({ kind: 'wait', minutes: 5 }), task('Late')]);
    const removed = await addLead();
    await runWorkflows(db);
    await as(a, (tx) => tx.update(leads).set({ deletedAt: new Date() }).where(eq(leads.id, removed)));
    await pass(late);
    await runWorkflows(db);
    expect((await runsOf(late))[0]).toMatchObject({ status: 'failed', error: 'The record was deleted' });
    await off(late);
  });

  it('stops acting for a publisher who may no longer write', async () => {
    const id = await publish('lead_created', null, [task('No')], admin);
    const lead = await addLead();
    await pg.query(`update memberships set role = 'viewer' where user_id = $1`, [admin.ownerId]);
    try {
      await runWorkflows(db);
    } finally {
      await pg.query(`update memberships set role = 'admin' where user_id = $1`, [admin.ownerId]);
    }
    expect((await runsOf(id))[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('can no longer change records') });
    expect(await tasksFor(lead)).toEqual([]);
    await off(id);
  });
});

describe('triggers', () => {
  it('start on a tag, a deal\'s stage and an overdue invoice, once each', async () => {
    const [contact, pipeline, from, to, deal] = [newId(), newId(), newId(), newId(), newId()];
    const invoice = async (due: number) => {
      const id = newId();
      await as(a, (tx) => tx.insert(invoices).values({ id, workspaceId: a.workspaceId, title: 'Site', contactId: contact, items: [{ description: 'x', qty: 1, unitPaise: 100, taxRateBp: 0 }], subtotalPaise: 100, totalPaise: 100, dueOn: sql`(now() at time zone 'Asia/Kolkata')::date + ${due}::int` }));
      await pg.query(`update invoices set status = 'sent', issued_at = now(), seq = (select coalesce(max(seq), 0) + 1 from invoices where workspace_id = $2),
        fy = extract(year from (now() at time zone 'Asia/Kolkata') - interval '3 months') where id = $1`, [id, a.workspaceId]);
      return id;
    };
    await as(a, async (tx) => {
      await tx.insert(contacts).values({ id: contact, workspaceId: a.workspaceId, name: 'Client' });
      await tx.insert(pipelines).values({ id: pipeline, workspaceId: a.workspaceId, name: 'Projects', position: 9 });
      await tx.insert(stages).values([
        { id: from, workspaceId: a.workspaceId, pipelineId: pipeline, name: 'Lead in', position: 0, probability: 10, kind: 'open' },
        { id: to, workspaceId: a.workspaceId, pipelineId: pipeline, name: 'Proposal', position: 1, probability: 50, kind: 'open' },
      ]);
      await tx.insert(deals).values({ id: deal, workspaceId: a.workspaceId, pipelineId: pipeline, stageId: from, title: 'Big' });
    });
    const tagged = await publish('contact_tagged', tag, [task('Tagged')]);
    const leadTagged = await publish('lead_tagged', newId(), [task('Another tag')]);
    const moved = await publish('deal_stage', to, [step({ kind: 'assign_owner', ownerId: a.ownerId }), task('Moved')]);
    const overdue = await publish('invoice_overdue', null, [task('Chase {name}')]);
    const [late] = [await invoice(-1), await invoice(0), await invoice(-30)];
    const lead = await addLead();
    await as(a, async (tx) => {
      await tx.insert(contactTags).values({ workspaceId: a.workspaceId, recordId: contact, tagId: tag });
      await tx.insert(leadTags).values({ workspaceId: a.workspaceId, recordId: lead, tagId: tag });
      await tx.update(deals).set({ title: 'Bigger' }).where(eq(deals.id, deal));
      await tx.update(deals).set({ stageId: to }).where(eq(deals.id, deal));
    });
    await runWorkflows(db);
    await runWorkflows(db);
    for (const [id, subject] of [[tagged, contact], [moved, deal], [overdue, late]] as const) {
      expect((await runsOf(id)).map((r) => [r.subjectId, r.status, r.error])).toEqual([[subject, 'done', null]]);
    }
    expect(await runsOf(leadTagged)).toEqual([]);
    expect((await as(a, (tx) => tx.select().from(deals).where(eq(deals.id, deal))))[0]).toMatchObject({ ownerId: a.ownerId, revision: 1 });
    expect((await as(a, (tx) => tx.select().from(tasks).where(eq(tasks.invoiceId, late)))).map((t) => t.title)).toEqual(['Chase Site']);
    for (const id of [tagged, leadTagged, moved, overdue]) await off(id);
  });

  it('start when a deal is won, a proposal is sent and a project is done, and not on other changes', async () => {
    const [won, sent, done] = [await publish('deal_won', null, [task('Kick off {name}')]), await publish('quote_sent', null, [task('Follow up {name}')]), await publish('project_done', null, [task('Review {name}')])];
    const [deal, quote, project] = [newId(), newId(), newId()];
    await as(a, async (tx) => {
      const [open] = await tx.select().from(stages).where(sql`${stages.kind} = 'open' and exists (select from stages w where w.pipeline_id = ${stages.pipelineId} and w.kind = 'won')`).limit(1);
      const [win] = await tx.select().from(stages).where(sql`${stages.pipelineId} = ${open!.pipelineId} and ${stages.kind} = 'won'`);
      await tx.insert(deals).values({ id: deal, workspaceId: a.workspaceId, pipelineId: open!.pipelineId, stageId: open!.id, title: 'Shop' });
      await tx.insert(quotes).values({ id: quote, workspaceId: a.workspaceId, number: 900, title: 'Offer' });
      await tx.insert(projects).values({ id: project, workspaceId: a.workspaceId, name: 'Site' });
      await tx.update(projects).set({ status: 'active' }).where(eq(projects.id, project));
      await tx.update(quotes).set({ title: 'Our offer' }).where(eq(quotes.id, quote));
      await tx.update(deals).set({ status: 'won', wonAt: new Date(), stageId: win!.id }).where(eq(deals.id, deal));
      await tx.update(quotes).set({ status: 'sent', sentAt: new Date() }).where(eq(quotes.id, quote));
      await tx.update(projects).set({ status: 'done' }).where(eq(projects.id, project));
      await tx.update(quotes).set({ status: 'accepted', acceptedAt: new Date() }).where(eq(quotes.id, quote));
    });
    await runWorkflows(db);
    for (const [id, subject] of [[won, deal], [sent, quote], [done, project]] as const) {
      expect((await runsOf(id)).map((r) => [r.subjectId, r.status, r.error])).toEqual([[subject, 'done', null]]);
    }
    const titles = await as(a, (tx) => tx.select({ title: tasks.title }).from(tasks).where(sql`${tasks.dealId} = ${deal} or ${tasks.quoteId} = ${quote} or ${tasks.projectId} = ${project}`));
    expect(titles.map((t) => t.title).sort()).toEqual(['Follow up Our offer', 'Kick off Shop', 'Review Site']);
    for (const id of [won, sent, done]) await off(id);
  });
});

describe('workspaces and roles', () => {
  it('never see, start or steer another\'s', async () => {
    const mine = await publish('lead_created', null, [step({ kind: 'wait', minutes: 60 })]);
    const theirs = await publish('lead_created', null, [task('Theirs')], b);
    await addLead({}, b);
    expect(await runsOf(mine)).toEqual([]);
    expect(await runsOf(theirs)).toEqual([]);           // read as Alpha
    expect(await runsOf(theirs, b)).toHaveLength(1);
    await addLead();
    const [run] = await runsOf(mine);
    const stop = async (w: typeof a) => ((await as(w, (tx) => tx.execute(sql`select stop_workflow_run(${run!.id}) as ok`))) as unknown as { rows: { ok: boolean }[] }).rows[0]!.ok;
    expect([await stop(b), await stop(a), await stop(a)]).toEqual([false, true, false]);
    await expectDbError(as(a, (tx) => tx.update(workflowRuns).set({ status: 'done' })), /permission denied/);
    await expectDbError(as(a, (tx) => tx.execute(sql`select * from claim_workflow_runs(1)`)), /permission denied/);
    await expectDbError(as(a, (tx) => tx.execute(sql`select start_workflow_runs(${b.workspaceId}, 'lead_created', null, 'lead', ${newId()}, 'x')`)), /permission denied/);
    await expectDbError(as(a, (tx) => tx.update(workflowVersions).set({ steps: [] })), /permission denied/);
    await off(mine);
    await off(theirs, b);

    await pg.query(`update memberships set role = 'member' where user_id = $1`, [admin.ownerId]);
    try {
      await expectDbError(publish('lead_created', null, [task('x')], admin), /row-level security/);
    } finally {
      await pg.query(`update memberships set role = 'admin' where user_id = $1`, [admin.ownerId]);
    }
  });

  it('share the worker fairly when one has 10,000 runs queued', async () => {
    await runWorkflows(db); // nothing left over from above
    const busy = await publish('lead_created', null, [step({ kind: 'if', field: 'email', op: 'set', value: '', then: [], else: [] })]);
    const quiet = await publish('lead_created', null, [task('Quick')], b);
    const subject = await addLead();
    await pg.query(`insert into workflow_runs (id, workspace_id, workflow_id, version, subject_type, subject_id, event_key, todo)
      select gen_random_uuid(), v.workspace_id, v.workflow_id, v.version, 'lead', $2, g::text, v.steps
      from workflow_versions v cross join generate_series(1, 9999) g where v.workflow_id = $1`, [busy, subject]);
    const lead = await addLead({}, b);
    expect((await pg.query<{ n: number }>(`select count(*)::int as n from workflow_runs where workflow_id = $1`, [busy])).rows[0]!.n).toBe(10_000);
    const started = performance.now();
    const claimed = (await pg.query<{ workspace_id: string }>('select workspace_id from claim_workflow_runs(60)')).rows;
    expect(performance.now() - started).toBeLessThan(2000);
    expect(claimed.filter((r) => r.workspace_id === b.workspaceId)).toHaveLength(1);
    await pg.query('update workflow_runs set locked_until = null');
    await runWorkflows(db, 1500);
    expect(await tasksFor(lead, b)).toHaveLength(1);
    await off(quiet, b);
  });
});
