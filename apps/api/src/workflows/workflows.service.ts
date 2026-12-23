import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  and, desc, emailLimit, eq, isNull, loadWorkflowRecord, newId, previewWorkflow, sql, withTenant, workflowPerson, workflowRuns, workflowRunSteps, workflows, workflowVersions,
  type Db, type SQL, type Tx,
} from '@c2b/db';
import {
  allWorkflowSteps, WORKFLOW_TRIGGERS,
  type CreateWorkflowInput, type ListWorkflowsQuery, type UpdateWorkflowInput, type Workflow, type WorkflowPage, type WorkflowRunPage, type WorkflowRunStatus,
  type WorkflowRunStep, type WorkflowStepInput, type WorkflowSubject, type WorkflowTest, type WorkflowTrigger,
} from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { bodyHash, decodeCursor, encodeCursor } from '../paging.js';

const notFound = (what = 'Workflow') => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
const idTaken = () => new ConflictException({ error: { code: 'id_taken', message: 'This workflow was already saved. Reload to see it.' } });
const stale = () => new ConflictException({ error: { code: 'stale', message: 'This workflow changed since you opened it. Reload to see the latest.' } });
const cannotPublish = (message: string) => new BadRequestException({ error: { code: 'cannot_publish', message } });

const MAX_WORKFLOWS = 100;
const RUNS_COUNTED = 1000;
const at = (column: SQL) => sql<string>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`;
/** Counted up to a cap, so a long queue costs the list nothing. */
const count = (status: WorkflowRunStatus) => sql<number>`(select count(*)::int from (select from workflow_runs r
  where r.workspace_id = workflows.workspace_id and r.workflow_id = workflows.id and r.status = ${status} limit ${RUNS_COUNTED}) c)`;
const columns = {
  id: workflows.id, name: workflows.name, trigger: workflows.trigger, steps: workflows.steps, liveVersion: workflows.liveVersion,
  createdAt: workflows.createdAt, revision: workflows.revision, at: at(sql`workflows.created_at`),
  waiting: count('waiting'), failed: count('failed'),
  same: sql<boolean | null>`(select v.steps = workflows.steps and v.trigger_kind = workflows.trigger ->> 'kind' and v.trigger_match is not distinct from lower(workflows.trigger ->> 'match')
    from workflow_versions v where v.workspace_id = workflows.workspace_id and v.workflow_id = workflows.id and v.version = workflows.live_version)`,
};

/** Workflows and their runs. The worker carries the runs out (packages/db/src/workflow-engine.ts). */
@Injectable()
export class WorkflowsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    private readonly auth: AuthService,
  ) {}

  async list(ctx: AuthContext, q: ListWorkflowsQuery): Promise<WorkflowPage> {
    assertCan(ctx.role, 'workflows.read');
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    const found = await this.inTenant(ctx, (tx) => this.read(tx, after ? sql`(${workflows.createdAt}, ${workflows.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : undefined, q.limit + 1));
    const page = found.slice(0, q.limit);
    const last = page.at(-1);
    return { items: page.map((r) => r.workflow), nextCursor: found.length > q.limit && last ? encodeCursor(last.at, last.workflow.id) : null };
  }

  async get(ctx: AuthContext, id: string): Promise<Workflow> {
    assertCan(ctx.role, 'workflows.read');
    return this.inTenant(ctx, (tx) => this.one(tx, id));
  }

  async create(ctx: AuthContext, input: CreateWorkflowInput, meta: RequestMeta): Promise<{ workflow: Workflow; created: boolean }> {
    assertCan(ctx.role, 'workflows.manage');
    const hash = bodyHash(input);
    return this.inTenant(ctx, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('workflows:' || app_workspace_id()::text, 0))`);
      if (await this.earlier(tx, input.id, hash)) return { workflow: await this.one(tx, input.id), created: false };
      const [{ n }] = rows<{ n: number }>(await tx.execute(sql`select count(*)::int as n from workflows w where w.deleted_at is null`)) as [{ n: number }];
      if (n >= MAX_WORKFLOWS) throw new ConflictException({ error: { code: 'too_many', message: `A workspace can have ${MAX_WORKFLOWS} workflows. Delete one first.` } });
      const made = await tx.insert(workflows).values({ ...input, workspaceId: ctx.workspaceId, createHash: hash }).onConflictDoNothing({ target: workflows.id }).returning({ id: workflows.id });
      if (!made.length) throw idTaken(); // another workspace's id
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'workflow.created', meta, { type: 'workflow', id: input.id });
      return { workflow: await this.one(tx, input.id), created: true };
    });
  }

  async update(ctx: AuthContext, id: string, { expectedRevision, ...draft }: UpdateWorkflowInput, meta: RequestMeta): Promise<Workflow> {
    assertCan(ctx.role, 'workflows.manage');
    return this.inTenant(ctx, async (tx) => {
      const now = await this.lock(tx, id, expectedRevision);
      await tx.update(workflows).set({ ...draft, revision: now.revision + 1 }).where(eq(workflows.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'workflow.updated', meta, { type: 'workflow', id, diff: { fields: Object.keys(draft) } });
      return this.one(tx, id);
    });
  }

  /** Live: the draft becomes the next version, acting as the person who published it. Off: runs going on finish. */
  async setLive(ctx: AuthContext, id: string, live: boolean, expectedRevision: number, meta: RequestMeta): Promise<Workflow> {
    assertCan(ctx.role, 'workflows.manage');
    return this.inTenant(ctx, async (tx) => {
      const now = await this.lock(tx, id, expectedRevision);
      if (live) {
        const trigger = now.trigger as WorkflowTrigger;
        const steps = now.steps as WorkflowStepInput[];
        if (!steps.length) throw cannotPublish('Add at least one step first');
        await this.checkReferences(tx, trigger, steps);
        const version = now.lastVersion + 1;
        await tx.insert(workflowVersions).values({
          id: newId(), workspaceId: ctx.workspaceId, workflowId: id, version, triggerKind: trigger.kind, triggerMatch: trigger.match?.toLowerCase() ?? null, steps, publishedBy: ctx.userId,
        });
        await tx.update(workflows).set({ liveVersion: version, lastVersion: version, revision: now.revision + 1 }).where(eq(workflows.id, id));
      } else {
        await tx.update(workflows).set({ liveVersion: null, revision: now.revision + 1 }).where(eq(workflows.id, id));
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, live ? 'workflow.published' : 'workflow.turned_off', meta, { type: 'workflow', id });
      return this.one(tx, id);
    });
  }

  /** Its waiting runs stop with it (migration 0040). */
  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'workflows.manage');
    await this.inTenant(ctx, async (tx) => {
      const [gone] = await tx.update(workflows).set({ deletedAt: new Date(), liveVersion: null }).where(and(eq(workflows.id, id), isNull(workflows.deletedAt))).returning({ id: workflows.id });
      if (!gone) throw notFound();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'workflow.deleted', meta, { type: 'workflow', id });
    });
  }

  /** What the draft would do to a record as it is now. Changes nothing. */
  async test(ctx: AuthContext, id: string, recordId: string): Promise<WorkflowTest> {
    assertCan(ctx.role, 'workflows.read');
    return this.inTenant(ctx, async (tx) => {
      const workflow = await this.one(tx, id);
      const record = await loadWorkflowRecord(tx, WORKFLOW_TRIGGERS[workflow.trigger.kind], recordId);
      if (!record) throw notFound('Record');
      const person = await workflowPerson(tx, record);
      if (person?.email && !person.stopped) person.full = await emailLimit(tx, 'workflow', person.email, true);
      return { recordName: record.name, steps: previewWorkflow(workflow.steps, record, person) };
    });
  }

  async runs(ctx: AuthContext, id: string, q: ListWorkflowsQuery): Promise<WorkflowRunPage> {
    assertCan(ctx.role, 'workflows.read');
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    return this.inTenant(ctx, async (tx) => {
      await this.one(tx, id);
      const name = (table: string, column: string) => sql`(select s.${sql.identifier(column)} from ${sql.identifier(table)} s where s.workspace_id = workflow_runs.workspace_id and s.id = workflow_runs.subject_id and s.deleted_at is null)`;
      const found = await tx.select({
        id: workflowRuns.id, version: workflowRuns.version, subjectType: workflowRuns.subjectType, subjectId: workflowRuns.subjectId, status: workflowRuns.status,
        dueAt: workflowRuns.dueAt, error: workflowRuns.error, createdAt: workflowRuns.createdAt, finishedAt: workflowRuns.finishedAt, at: at(sql`workflow_runs.created_at`),
        subjectName: sql<string | null>`case workflow_runs.subject_type when 'lead' then ${name('leads', 'name')} when 'contact' then ${name('contacts', 'name')}
          when 'deal' then ${name('deals', 'title')}
          when 'quote' then ${name('quotes', 'title')} when 'project' then ${name('projects', 'name')} else ${name('invoices', 'title')} end`,
      }).from(workflowRuns)
        .where(and(eq(workflowRuns.workflowId, id), after ? sql`(${workflowRuns.createdAt}, ${workflowRuns.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : undefined))
        .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id)).limit(q.limit + 1);
      const page = found.slice(0, q.limit);
      const last = page.at(-1);
      return {
        items: page.map(({ at: _at, ...r }) => ({
          ...r, subjectType: r.subjectType as WorkflowSubject, status: r.status as WorkflowRunStatus,
          dueAt: r.dueAt.toISOString(), createdAt: r.createdAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null,
        })),
        nextCursor: found.length > q.limit && last ? encodeCursor(last.at, last.id) : null,
      };
    });
  }

  async runSteps(ctx: AuthContext, id: string, runId: string): Promise<WorkflowRunStep[]> {
    assertCan(ctx.role, 'workflows.read');
    return this.inTenant(ctx, async (tx) => {
      const [run] = await tx.select({ id: workflowRuns.id }).from(workflowRuns).where(and(eq(workflowRuns.id, runId), eq(workflowRuns.workflowId, id)));
      if (!run) throw notFound('Run');
      const found = await tx.select({
        n: workflowRunSteps.n, stepId: workflowRunSteps.stepId, kind: workflowRunSteps.kind, outcome: workflowRunSteps.outcome, detail: workflowRunSteps.detail, at: workflowRunSteps.at,
      }).from(workflowRunSteps).where(eq(workflowRunSteps.runId, runId)).orderBy(workflowRunSteps.n).limit(500);
      return found.map((s) => ({ ...s, at: s.at.toISOString() }));
    });
  }

  async stopRun(ctx: AuthContext, id: string, runId: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'workflows.manage');
    await this.inTenant(ctx, async (tx) => {
      const [run] = await tx.select({ id: workflowRuns.id }).from(workflowRuns).where(and(eq(workflowRuns.id, runId), eq(workflowRuns.workflowId, id)));
      if (!run) throw notFound('Run');
      const [res] = rows<{ ok: boolean }>(await tx.execute(sql`select stop_workflow_run(${runId}) as ok`));
      if (!res?.ok) throw new ConflictException({ error: { code: 'run_finished', message: 'This run has already finished' } });
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'workflow.run_stopped', meta, { type: 'workflow', id });
    });
  }

  /** Every tag, person, stage and form it names must be there, or its runs would only fail. */
  private async checkReferences(tx: Tx, trigger: WorkflowTrigger, steps: WorkflowStepInput[]): Promise<void> {
    const all = allWorkflowSteps(steps);
    const has = async (table: string, column: string, ids: string[], live?: SQL) => {
      const wanted = [...new Set(ids.map((x) => x.toLowerCase()))];
      if (!wanted.length) return true;
      const list = sql.join(wanted.map((x) => sql`${x}::uuid`), sql`, `);
      const [r] = rows<{ n: number }>(await tx.execute(sql`select count(*)::int as n from ${sql.identifier(table)} t where t.workspace_id = app_workspace_id() and t.${sql.identifier(column)} in (${list}) ${live ?? sql``}`));
      return r!.n === wanted.length;
    };
    if (!this.config.EMAIL_FROM && all.some((s) => s.kind === 'send_email')) throw cannotPublish('Email is not set up yet, so its emails could not go out.');
    const texts = all.flatMap((s) => (s.kind === 'send_whatsapp' ? [s] : []));
    if (texts.length) {
      const ready = new Map(rows<{ id: string; n: number }>(await tx.execute(sql`select t.id, cardinality(t.params) as n from whatsapp_templates t
        join whatsapp_accounts a on a.workspace_id = t.workspace_id and a.id = t.account_id where t.status = 'approved' and t.usable and not a.broken`)).map((t) => [t.id, t.n]));
      if (texts.some((s) => ready.get(s.templateId.toLowerCase()) !== s.params.length)) throw cannotPublish('WhatsApp is not connected, or a template it uses is not approved or has changed. Look in Settings, WhatsApp.');
    }
    const tagIds = all.flatMap((s) => (s.kind === 'add_tag' ? [s.tagId] : []));
    if (trigger.match && (trigger.kind === 'lead_tagged' || trigger.kind === 'contact_tagged')) tagIds.push(trigger.match);
    if (!await has('tags', 'id', tagIds)) throw cannotPublish('A tag it uses was deleted. Pick another.');
    if (!await has('memberships', 'user_id', all.flatMap((s) => (s.kind === 'assign_owner' ? [s.ownerId] : [])))) throw cannotPublish('A person it uses is no longer in the team. Pick another.');
    if (trigger.kind === 'deal_stage' && trigger.match && !await has('stages', 'id', [trigger.match], sql`and t.archived_at is null`)) throw cannotPublish('The stage it waits for was removed. Pick another.');
    if (trigger.kind === 'form_submitted' && trigger.match && !await has('forms', 'id', [trigger.match], sql`and t.archived_at is null`)) throw cannotPublish('The form it waits for was archived. Pick another.');
    if ((trigger.kind === 'lead_booked' || trigger.kind === 'lead_missed' || trigger.kind === 'contact_missed') && trigger.match && !await has('booking_pages', 'id', [trigger.match], sql`and t.archived_at is null`)) throw cannotPublish('The booking page it waits for was archived. Pick another.');
  }

  private async lock(tx: Tx, id: string, expectedRevision: number) {
    const [now] = await tx.select().from(workflows).where(and(eq(workflows.id, id), isNull(workflows.deletedAt))).for('update');
    if (!now) throw notFound();
    if (now.revision !== expectedRevision) throw stale();
    return now;
  }

  private async read(tx: Tx, where: SQL | undefined, limit: number): Promise<{ at: string; workflow: Workflow }[]> {
    const found = await tx.select(columns).from(workflows).where(and(isNull(workflows.deletedAt), where)).orderBy(desc(workflows.createdAt), desc(workflows.id)).limit(limit);
    return found.map(({ at: when, same, liveVersion, ...r }) => ({
      at: when,
      workflow: {
        ...r, trigger: r.trigger as WorkflowTrigger, steps: r.steps as WorkflowStepInput[], live: liveVersion !== null, unpublished: liveVersion !== null && !same, createdAt: r.createdAt.toISOString(),
      },
    }));
  }

  private async one(tx: Tx, id: string): Promise<Workflow> {
    const [row] = await this.read(tx, eq(workflows.id, id), 1);
    if (!row) throw notFound();
    return row.workflow;
  }

  /** True when this very request already made it; a different or deleted one is a conflict. */
  private async earlier(tx: Tx, id: string, hash: Buffer): Promise<boolean> {
    const [had] = await tx.select({ createHash: workflows.createHash, deletedAt: workflows.deletedAt }).from(workflows).where(eq(workflows.id, id));
    if (!had) return false;
    if (had.deletedAt || !hash.equals(had.createHash)) throw idTaken();
    return true;
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
