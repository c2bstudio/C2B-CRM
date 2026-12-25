import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  asc, companies, contacts, customFields, deals, eq, leads, newId, pipelines, projects, sampleRecords, sql, stages, tags, tasks, withTenant, workflows, type Db, type Tx,
} from '@c2b/db';
import { MAX_TAGS, STARTERS, WORKFLOW_TEMPLATES, type Industry, type SetupContent, type SetupState, type Starter, type StarterResult } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { bodyHash } from '../paging.js';
import { assertCan } from '../permissions.js';

/** As the custom fields, workflows and pipelines screens allow. */
const MAX_FIELDS = 50;
const MAX_WORKFLOWS = 100;
type Entity = typeof sampleRecords.$inferInsert['entity'];
const TABLES: Record<Entity, string> = { company: 'companies', contact: 'contacts', lead: 'leads', deal: 'deals', project: 'projects', task: 'tasks' };

/** A new workspace's first steps: what is set up, starter sets, and sample data. */
@Injectable()
export class SetupService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  async state(ctx: AuthContext): Promise<SetupState> {
    assertCan(ctx.role, 'contacts.read');
    return this.inTenant(ctx, async (tx) => rows<SetupState & Record<string, unknown>>(await tx.execute(sql`
      select exists (select from workspaces w where w.id = app_workspace_id() and w.legal_name is not null and w.address <> '{}') as business,
        exists (select from leads l where l.workspace_id = app_workspace_id() and l.deleted_at is null
          and not exists (select from sample_records s where s.workspace_id = l.workspace_id and s.entity = 'lead' and s.record_id = l.id)) as leads,
        exists (select from workflows f where f.workspace_id = app_workspace_id() and f.deleted_at is null and f.live_version is not null) as workflow,
        exists (select from sample_records s where s.workspace_id = app_workspace_id()) as sample`))[0]!);
  }

  /** Adds what is missing, matched by name. Nothing already there is changed, so it can be applied twice. */
  async applyStarter(ctx: AuthContext, industry: Industry, meta: RequestMeta): Promise<StarterResult> {
    assertCan(ctx.role, 'workspace.update');
    const set: Starter = STARTERS[industry];
    return this.inTenant(ctx, async (tx) => {
      const added = await this.addMissing(tx, ctx.workspaceId, {
        pipelines: [{
          name: set.pipeline.name,
          stages: [...set.pipeline.stages.map(([name, probability]) => ({ name, probability, kind: 'open' as const })), { name: 'Won', probability: 100, kind: 'won' }, { name: 'Lost', probability: 0, kind: 'lost' }],
        }],
        fields: set.fields.map((f) => ({ ...f, options: f.options ?? [] })),
        tags: set.tags.map(([name, colour]) => ({ name, colour })),
        workflows: WORKFLOW_TEMPLATES.filter((t) => set.workflows.includes(t.key) && !t.needs),
      });
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'setup.starter_applied', meta, { type: 'workspace', id: ctx.workspaceId, diff: { industry } });
      return added;
    });
  }

  /** Adds what the workspace does not have yet, matched by name, up to the limits its screens keep. A pipeline that is there keeps its own stages: one missing may be one they took out. */
  async addMissing(tx: Tx, workspaceId: string, set: SetupContent): Promise<StarterResult> {
    // The locks the screens for each of these take, so a name or a limit holds against them too.
    for (const what of ['setup', 'pipelines', 'custom_fields', 'tags', 'workflows']) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${what}:`} || app_workspace_id()::text, 0))`);
    const added: StarterResult = { pipelines: 0, fields: 0, tags: 0, workflows: 0 };

    const had = await tx.select({ name: pipelines.name, position: pipelines.position }).from(pipelines);
    const names = new Set(had.map((p) => p.name.toLowerCase()));
    const newPipelines = set.pipelines.filter((p) => !names.has(p.name.toLowerCase())).map((p) => ({ ...p, id: newId() }));
    if (newPipelines.length) {
      const first = Math.max(-1, ...had.map((p) => p.position)) + 1;
      await tx.insert(pipelines).values(newPipelines.map((p, i) => ({ id: p.id, workspaceId, name: p.name, position: first + i })));
      await tx.insert(stages).values(newPipelines.flatMap((p) => p.stages.map((s, position) => ({ ...s, id: newId(), workspaceId, pipelineId: p.id, position }))));
      added.pipelines = newPipelines.length;
    }

    const hadFields = await tx.select({ entity: customFields.entity, key: customFields.key }).from(customFields);
    const counts = new Map<string, number>();
    for (const f of hadFields) counts.set(f.entity, (counts.get(f.entity) ?? 0) + 1);
    const fields = set.fields.filter((f) => !hadFields.some((h) => h.entity === f.entity && h.key === f.key)).flatMap((f) => {
      const position = counts.get(f.entity) ?? 0;
      if (position >= MAX_FIELDS) return [];
      counts.set(f.entity, position + 1);
      return [{ ...f, id: newId(), workspaceId, position }];
    });
    if (fields.length) added.fields = (await tx.insert(customFields).values(fields).onConflictDoNothing().returning({ id: customFields.id })).length;

    const hadTags = (await tx.select({ name: tags.name }).from(tags)).map((t) => t.name.toLowerCase());
    const newTags = set.tags.filter((t) => !hadTags.includes(t.name.toLowerCase())).slice(0, Math.max(0, MAX_TAGS - hadTags.length)).map((t) => ({ ...t, id: newId(), workspaceId }));
    if (newTags.length) added.tags = (await tx.insert(tags).values(newTags).onConflictDoNothing().returning({ id: tags.id })).length;

    const flows = (await tx.select({ name: workflows.name }).from(workflows).where(sql`${workflows.deletedAt} is null`)).map((w) => w.name.toLowerCase());
    const drafts = set.workflows.filter((w) => !flows.includes(w.name.toLowerCase())).slice(0, Math.max(0, MAX_WORKFLOWS - flows.length))
      .map(({ name, trigger, steps }) => { const id = newId(); return { id, workspaceId, name, trigger, steps, createHash: bodyHash({ id, name }) }; });
    if (drafts.length) await tx.insert(workflows).values(drafts);
    added.workflows = drafts.length;
    return added;
  }

  /** A few made-up records to look around with. Adding them twice changes nothing. */
  async addSample(ctx: AuthContext, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'workspace.update');
    await this.inTenant(ctx, async (tx) => {
      for (const what of ['setup', 'pipelines']) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${what}:`} || app_workspace_id()::text, 0))`);
      if ((await tx.select({ id: sampleRecords.recordId }).from(sampleRecords).limit(1)).length) return;
      const [workspaceId, ownerId] = [ctx.workspaceId, ctx.userId];
      const base = () => ({ id: newId(), workspaceId, ownerId });
      const company = [{ ...base(), name: 'Lotus Dental (sample)' }, { ...base(), name: 'Greenfield Homes (sample)' }];
      const contact = [
        { ...base(), name: 'Meera Nair (sample)', companyId: company[0]!.id, source: 'Sample' },
        { ...base(), name: 'Arjun Shetty (sample)', companyId: company[1]!.id, source: 'Sample' },
      ];
      // The import reference keeps "a lead comes in" workflows from starting for them.
      const lead = (['new', 'contacted', 'qualified'] as const).map((status, i) => ({
        ...base(), name: `${['Divya Rao', 'Karthik Iyer', 'Farah Khan'][i]} (sample)`, companyName: ['Bloom Bakery', 'Iyer & Sons', 'Studio Farah'][i]!, source: 'Sample', status, importRef: newId(),
      }));
      const project = [{ id: newId(), workspaceId, name: 'Clinic website (sample)', contactId: contact[0]!.id, status: 'active' as const, progress: 40 }];
      await tx.insert(companies).values(company);
      await tx.insert(contacts).values(contact);
      await tx.insert(leads).values(lead);
      await tx.insert(projects).values(project);
      const [stage] = await tx.select({ id: stages.id, pipelineId: stages.pipelineId }).from(stages).innerJoin(pipelines, eq(pipelines.id, stages.pipelineId))
        .where(sql`${stages.kind} = 'open' and ${stages.archivedAt} is null and ${pipelines.archivedAt} is null`).orderBy(asc(pipelines.position), asc(stages.position)).limit(1);
      const deal = stage ? [
        { ...base(), pipelineId: stage.pipelineId, stageId: stage.id, title: 'Clinic website (sample)', contactId: contact[0]!.id, companyId: company[0]!.id, valuePaise: 8_500_000 },
        { ...base(), pipelineId: stage.pipelineId, stageId: stage.id, title: 'Property portal (sample)', contactId: contact[1]!.id, companyId: company[1]!.id, valuePaise: 24_000_000 },
      ] : [];
      if (deal.length) await tx.insert(deals).values(deal);
      const task = [
        { id: newId(), workspaceId, title: 'Call Divya Rao (sample)', leadId: lead[0]!.id, assigneeId: ownerId, createHash: randomBytes(32) },
        { id: newId(), workspaceId, title: 'Send the clinic home page (sample)', projectId: project[0]!.id, assigneeId: ownerId, createHash: randomBytes(32) },
      ];
      await tx.insert(tasks).values(task);
      const made: Record<Entity, { id: string }[]> = { company, contact, lead, deal, project, task };
      await tx.insert(sampleRecords).values((Object.keys(made) as Entity[]).flatMap((entity) => made[entity].map((r) => ({ workspaceId, entity, recordId: r.id }))));
      await this.auth.audit(tx, workspaceId, ownerId, 'setup.sample_added', meta, { type: 'workspace', id: workspaceId });
    });
  }

  async removeSample(ctx: AuthContext, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'workspace.update');
    await this.inTenant(ctx, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('setup:' || app_workspace_id()::text, 0))`);
      if (!(await tx.select({ id: sampleRecords.recordId }).from(sampleRecords).limit(1)).length) return;
      for (const [entity, table] of Object.entries(TABLES)) {
        await tx.execute(sql`update ${sql.identifier(table)} t set deleted_at = now() from sample_records s
          where s.workspace_id = app_workspace_id() and s.entity = ${entity} and t.workspace_id = s.workspace_id and t.id = s.record_id and t.deleted_at is null`);
      }
      await tx.delete(sampleRecords).where(eq(sampleRecords.workspaceId, ctx.workspaceId));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'setup.sample_removed', meta, { type: 'workspace', id: ctx.workspaceId });
    });
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
