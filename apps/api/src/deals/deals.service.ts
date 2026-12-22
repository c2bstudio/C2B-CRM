import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  and, asc, companies, contacts, deals, desc, eq, ilike, inArray, isNull, memberships, newId, pipelines, sql, stages, withTenant,
  type Db, type SQL, type Tx,
} from '@c2b/db';
import {
  CURRENCIES,
  type Board, type BoardColumn, type CreateDealInput, type CreatePipelineInput, type CreateStageInput,
  type Deal, type DealPage, type DealStatus, type ListDealsQuery, type ListPipelinesQuery, type Pipeline,
  type ProjectDetail, type Quote, type Stage, type StageKind, type UpdateDealInput, type UpdatePipelineInput, type UpdateStageInput,
} from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, pgConstraint, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { bodyHash, decodeCursor, encodeCursor, likeLiteral } from '../paging.js';
import { ProjectsService } from '../projects/projects.service.js';
import { QuotesService } from '../quotes/quotes.service.js';

type Currency = (typeof CURRENCIES)[number];

const notFound = (what: string) => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
const idTaken = (what: string) => new ConflictException({ error: { code: 'id_taken', message: `Use a new id for this ${what}` } });
const badStage = () => new BadRequestException({ error: { code: 'bad_stage', message: 'Pick a live stage in this pipeline' } });
const badContact = () => new BadRequestException({ error: { code: 'bad_contact', message: 'That contact is not in this workspace' } });
const badCompany = () => new BadRequestException({ error: { code: 'bad_company', message: 'That company is not in this workspace' } });
const badOwner = () => new BadRequestException({ error: { code: 'bad_owner', message: 'The owner must be a member of this workspace' } });
const reasonRequired = () => new BadRequestException({ error: { code: 'reason_required', message: 'Give a reason for marking the deal lost' } });
const nameTaken = () => new ConflictException({ error: { code: 'name_taken', message: 'A pipeline with this name already exists' } });
const pipelineArchived = () => new ConflictException({ error: { code: 'pipeline_archived', message: 'This pipeline is archived. Restore it before adding or moving deals.' } });
const notWon = () => new ConflictException({ error: { code: 'not_won', message: 'Only won deals can do this' } });

const pipelineColumns = {
  id: pipelines.id, name: pipelines.name, position: pipelines.position,
  archivedAt: pipelines.archivedAt, createdAt: pipelines.createdAt, updatedAt: pipelines.updatedAt,
};
const stageColumns = {
  id: stages.id, pipelineId: stages.pipelineId, name: stages.name, position: stages.position,
  probability: stages.probability, kind: stages.kind, archivedAt: stages.archivedAt,
  createdAt: stages.createdAt, updatedAt: stages.updatedAt,
};
const dealColumns = {
  id: deals.id, pipelineId: deals.pipelineId, stageId: deals.stageId, title: deals.title,
  contactId: deals.contactId, companyId: deals.companyId, valuePaise: deals.valuePaise,
  currency: deals.currency, ownerId: deals.ownerId, expectedClose: deals.expectedClose,
  status: deals.status, lostReason: deals.lostReason, wonAt: deals.wonAt, lostAt: deals.lostAt,
  projectId: deals.projectId, quoteId: deals.quoteId, revision: deals.revision,
  createdAt: deals.createdAt, updatedAt: deals.updatedAt,
  // Names spelled out: Drizzle leaves columns unqualified inside a subquery.
  contactName: sql<string | null>`(select c.name from contacts c where c.workspace_id = deals.workspace_id and c.id = deals.contact_id and c.deleted_at is null)`,
  companyName: sql<string | null>`(select c.name from companies c where c.workspace_id = deals.workspace_id and c.id = deals.company_id and c.deleted_at is null)`,
};

type PipelineRow = Pick<typeof pipelines.$inferSelect, keyof typeof pipelineColumns>;
type StageRow = Pick<typeof stages.$inferSelect, keyof typeof stageColumns>;
type DealRow = Pick<typeof deals.$inferSelect, Exclude<keyof typeof dealColumns, 'contactName' | 'companyName'>>
  & { contactName: string | null; companyName: string | null };

interface BoardDealRow {
  id: string; pipeline_id: string; stage_id: string; title: string;
  contact_id: string | null; company_id: string | null; value_paise: string;
  currency: string; owner_id: string | null; expected_close: string | null;
  status: DealStatus; lost_reason: string | null;
  won_at: Date | string | null; lost_at: Date | string | null;
  project_id: string | null; quote_id: string | null; revision: number;
  created_at: Date | string; updated_at: Date | string; at_text: string;
  contact_name: string | null; company_name: string | null;
}

const iso = (d: Date | string | null): string | null =>
  d == null ? null : (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

const toStage = (s: StageRow): Stage => ({
  id: s.id, pipelineId: s.pipelineId, name: s.name, position: s.position,
  probability: s.probability, kind: s.kind as StageKind,
  archivedAt: s.archivedAt?.toISOString() ?? null,
  createdAt: s.createdAt.toISOString(), updatedAt: s.updatedAt.toISOString(),
});

const toPipeline = (p: PipelineRow, stageRows: StageRow[]): Pipeline => ({
  id: p.id, name: p.name, position: p.position,
  archivedAt: p.archivedAt?.toISOString() ?? null,
  createdAt: p.createdAt.toISOString(), updatedAt: p.updatedAt.toISOString(),
  stages: stageRows.map(toStage),
});

const toDeal = (d: DealRow): Deal => ({
  id: d.id, pipelineId: d.pipelineId, stageId: d.stageId, title: d.title,
  contactId: d.contactId, contactName: d.contactName, companyId: d.companyId, companyName: d.companyName, valuePaise: d.valuePaise,
  currency: d.currency, ownerId: d.ownerId, expectedClose: d.expectedClose,
  status: d.status as DealStatus, lostReason: d.lostReason,
  wonAt: d.wonAt?.toISOString() ?? null, lostAt: d.lostAt?.toISOString() ?? null,
  projectId: d.projectId, quoteId: d.quoteId, revision: d.revision,
  createdAt: d.createdAt.toISOString(), updatedAt: d.updatedAt.toISOString(),
});

const toBoardDeal = (r: BoardDealRow): Deal => ({
  id: r.id, pipelineId: r.pipeline_id, stageId: r.stage_id, title: r.title,
  contactId: r.contact_id, contactName: r.contact_name, companyId: r.company_id, companyName: r.company_name, valuePaise: Number(r.value_paise),
  currency: r.currency, ownerId: r.owner_id, expectedClose: r.expected_close,
  status: r.status, lostReason: r.lost_reason,
  wonAt: iso(r.won_at), lostAt: iso(r.lost_at),
  projectId: r.project_id, quoteId: r.quote_id, revision: r.revision,
  createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!,
});

const BOARD_PAGE_SIZE = 50;

/** Deal pipelines, stages and deals (migration 0033). */
@Injectable()
export class DealsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
    private readonly projects: ProjectsService,
    private readonly quotes: QuotesService,
  ) {}

  // Pipelines -----------------------------------------------------------------

  async listPipelines(ctx: AuthContext, query: ListPipelinesQuery): Promise<Pipeline[]> {
    assertCan(ctx.role, 'deals.read');
    return this.inTenant(ctx, async (tx) => {
      const pRows = await tx.select(pipelineColumns).from(pipelines)
        .where(query.archived ? sql`${pipelines.archivedAt} is not null` : isNull(pipelines.archivedAt))
        .orderBy(asc(pipelines.position), asc(pipelines.createdAt));
      if (!pRows.length) return [];
      const sRows = await tx.select(stageColumns).from(stages)
        .where(inArray(stages.pipelineId, pRows.map((p) => p.id)))
        .orderBy(asc(stages.position), asc(stages.id));
      const byPipeline = new Map<string, StageRow[]>();
      for (const s of sRows) {
        const list = byPipeline.get(s.pipelineId) ?? [];
        list.push(s);
        byPipeline.set(s.pipelineId, list);
      }
      return pRows.map((p) => toPipeline(p, byPipeline.get(p.id) ?? []));
    });
  }

  async createPipeline(ctx: AuthContext, input: CreatePipelineInput, meta: RequestMeta): Promise<{ pipeline: Pipeline; created: boolean }> {
    assertCan(ctx.role, 'pipelines.manage');
    const id = input.id ?? newId();
    return this.inTenant(ctx, async (tx) => {
      // One create or archive per workspace at a time so name uniqueness and position stay consistent.
      await this.lockPipelines(tx);
      if (input.id) {
        const [existing] = await tx.select(pipelineColumns).from(pipelines).where(eq(pipelines.id, id));
        if (existing) {
          if (existing.name.toLowerCase() !== input.name.toLowerCase()) throw idTaken('pipeline');
          return { pipeline: await this.readPipeline(tx, id), created: false };
        }
      }
      const [{ nextPos }] = await tx.select({
        nextPos: sql<number>`coalesce(max(${pipelines.position}), -1) + 1`,
      }).from(pipelines) as [{ nextPos: number }];
      try {
        const made = await tx.insert(pipelines).values({ id, workspaceId: ctx.workspaceId, name: input.name, position: Number(nextPos) })
          .onConflictDoNothing({ target: pipelines.id }).returning({ id: pipelines.id });
        if (!made.length) throw idTaken('pipeline');
      } catch (err) {
        if (pgCode(err) === '23505') throw nameTaken();
        throw err;
      }
      await tx.insert(stages).values([
        { id: newId(), workspaceId: ctx.workspaceId, pipelineId: id, name: 'New', position: 0, probability: 10, kind: 'open' as const },
        { id: newId(), workspaceId: ctx.workspaceId, pipelineId: id, name: 'Won', position: 1, probability: 100, kind: 'won' as const },
        { id: newId(), workspaceId: ctx.workspaceId, pipelineId: id, name: 'Lost', position: 2, probability: 0, kind: 'lost' as const },
      ]);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'pipeline.created', meta, { type: 'pipeline', id });
      return { pipeline: await this.readPipeline(tx, id), created: true };
    });
  }

  async updatePipeline(ctx: AuthContext, id: string, input: UpdatePipelineInput, meta: RequestMeta): Promise<Pipeline> {
    assertCan(ctx.role, 'pipelines.manage');
    return this.inTenant(ctx, async (tx) => {
      await this.lockPipelines(tx);
      const [current] = await tx.select(pipelineColumns).from(pipelines).where(eq(pipelines.id, id)).for('update');
      if (!current) throw notFound('Pipeline');
      const set: Partial<typeof pipelines.$inferInsert> = {};
      const fields: string[] = [];
      if (input.name !== undefined && input.name !== current.name) {
        set.name = input.name;
        fields.push('name');
      }
      if (input.archived === true && !current.archivedAt) {
        const [{ openCount }] = await tx.select({ openCount: sql<number>`count(*)::int` }).from(deals)
          .where(and(eq(deals.pipelineId, id), eq(deals.status, 'open'), isNull(deals.deletedAt))) as [{ openCount: number }];
        if (openCount > 0) {
          throw new ConflictException({
            error: {
              code: 'pipeline_not_empty',
              message: `Close or delete the ${openCount} open deal${openCount === 1 ? '' : 's'} in this pipeline before archiving it`,
            },
          });
        }
        const [{ liveCount }] = await tx.select({ liveCount: sql<number>`count(*)::int` }).from(pipelines)
          .where(isNull(pipelines.archivedAt)) as [{ liveCount: number }];
        if (liveCount <= 1) {
          throw new ConflictException({ error: { code: 'last_pipeline', message: 'You cannot archive the last live pipeline' } });
        }
        set.archivedAt = new Date();
        fields.push('archived_at');
      } else if (input.archived === false && current.archivedAt) {
        set.archivedAt = null;
        fields.push('archived_at');
      }
      if (fields.length) {
        try {
          await tx.update(pipelines).set(set).where(eq(pipelines.id, id));
        } catch (err) {
          if (pgCode(err) === '23505') throw nameTaken();
          throw err;
        }
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'pipeline.updated', meta, { type: 'pipeline', id, diff: { fields } });
      }
      return this.readPipeline(tx, id);
    });
  }

  // Stages --------------------------------------------------------------------

  async createStage(ctx: AuthContext, pipelineId: string, input: CreateStageInput, meta: RequestMeta): Promise<{ stage: Stage; created: boolean }> {
    assertCan(ctx.role, 'pipelines.manage');
    const id = input.id ?? newId();
    return this.inTenant(ctx, async (tx) => {
      await this.lockPipelines(tx);
      const [pipeline] = await tx.select({ id: pipelines.id }).from(pipelines).where(eq(pipelines.id, pipelineId)).for('update');
      if (!pipeline) throw notFound('Pipeline');
      if (input.id) {
        const [existing] = await tx.select(stageColumns).from(stages).where(eq(stages.id, id));
        if (existing) {
          if (existing.kind !== 'open' || existing.pipelineId !== pipelineId || existing.name !== input.name || existing.probability !== input.probability) {
            throw idTaken('stage');
          }
          return { stage: toStage(existing), created: false };
        }
      }
      // Insert right before the won stage so won and lost stay last.
      const existingStages = await tx.select({ id: stages.id, position: stages.position, kind: stages.kind })
        .from(stages).where(eq(stages.pipelineId, pipelineId)).orderBy(asc(stages.position));
      const won = existingStages.find((s) => s.kind === 'won');
      const insertPos = won ? won.position : existingStages.length;
      if (won) {
        await tx.update(stages).set({ position: sql`${stages.position} + 1` })
          .where(and(eq(stages.pipelineId, pipelineId), sql`${stages.position} >= ${insertPos}`));
      }
      const [created] = await tx.insert(stages).values({
        id, workspaceId: ctx.workspaceId, pipelineId, name: input.name,
        position: insertPos, probability: input.probability, kind: 'open',
      }).onConflictDoNothing({ target: stages.id }).returning(stageColumns);
      if (!created) throw idTaken('stage');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'stage.created', meta,
        { type: 'stage', id, diff: { fields: ['name', 'probability', 'position'] } });
      return { stage: toStage(created), created: true };
    });
  }

  async updateStage(ctx: AuthContext, id: string, input: UpdateStageInput, meta: RequestMeta): Promise<Stage> {
    assertCan(ctx.role, 'pipelines.manage');
    return this.inTenant(ctx, async (tx) => {
      await this.lockPipelines(tx);
      const [found] = await tx.select({ pipelineId: stages.pipelineId }).from(stages).where(eq(stages.id, id));
      if (!found) throw notFound('Stage');
      await tx.select({ id: pipelines.id }).from(pipelines).where(eq(pipelines.id, found.pipelineId)).for('update');
      const allStages = await tx.select(stageColumns).from(stages)
        .where(eq(stages.pipelineId, found.pipelineId)).orderBy(asc(stages.position), asc(stages.id));
      const current = allStages.find((s) => s.id === id);
      if (!current) throw notFound('Stage');

      if (input.archived === true) {
        if (current.kind !== 'open') {
          throw new ConflictException({ error: { code: 'stage_required', message: 'Won and lost stages cannot be archived' } });
        }
        if (!current.archivedAt) {
          // New deals start in an open stage, so one always stays.
          if (!allStages.some((s) => s.kind === 'open' && !s.archivedAt && s.id !== id)) {
            throw new ConflictException({ error: { code: 'stage_required', message: 'A pipeline needs at least one open stage' } });
          }
          const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(deals)
            .where(and(eq(deals.stageId, id), isNull(deals.deletedAt))) as [{ n: number }];
          if (n > 0) {
            throw new ConflictException({
              error: {
                code: 'stage_not_empty',
                message: `Move the ${n} deal${n === 1 ? '' : 's'} in this stage before archiving it`,
              },
            });
          }
        }
      }

      const set: Partial<typeof stages.$inferInsert> = {};
      const fields: string[] = [];
      if (input.name !== undefined && input.name !== current.name) {
        set.name = input.name;
        fields.push('name');
      }
      if (input.probability !== undefined && input.probability !== current.probability) {
        set.probability = input.probability;
        fields.push('probability');
      }
      if (input.archived === true && !current.archivedAt) {
        set.archivedAt = new Date();
        fields.push('archived_at');
      } else if (input.archived === false && current.archivedAt) {
        set.archivedAt = null;
        fields.push('archived_at');
      }

      if (input.position !== undefined) {
        if (current.kind !== 'open') {
          if (input.position !== current.position) {
            throw new BadRequestException({ error: { code: 'invalid_input', message: 'position: Won and lost stages stay last' } });
          }
        } else {
          const openStages = allStages.filter((s) => s.kind === 'open');
          const wonStages = allStages.filter((s) => s.kind === 'won');
          const lostStages = allStages.filter((s) => s.kind === 'lost');
          const from = openStages.findIndex((s) => s.id === id);
          const to = Math.max(0, Math.min(input.position, openStages.length - 1));
          if (from !== to) {
            const [moved] = openStages.splice(from, 1);
            openStages.splice(to, 0, moved!);
            const ordered = [...openStages, ...wonStages, ...lostStages];
            for (let i = 0; i < ordered.length; i++) {
              const s = ordered[i]!;
              if (s.position !== i) {
                await tx.update(stages).set({ position: i }).where(eq(stages.id, s.id));
              }
            }
            fields.push('position');
          }
        }
      }

      if (Object.keys(set).length) {
        await tx.update(stages).set(set).where(eq(stages.id, id));
      }
      if (fields.length) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'stage.updated', meta, { type: 'stage', id, diff: { fields } });
      }
      const [updated] = await tx.select(stageColumns).from(stages).where(eq(stages.id, id));
      if (!updated) throw notFound('Stage');
      return toStage(updated);
    });
  }

  // Deals ---------------------------------------------------------------------

  async create(ctx: AuthContext, input: CreateDealInput, meta: RequestMeta): Promise<{ deal: Deal; created: boolean }> {
    assertCan(ctx.role, 'deals.write');
    const hash = bodyHash(input);
    return this.inTenant(ctx, async (tx) => {
      const [earlier] = await tx.select({ ...dealColumns, createHash: deals.createHash, deletedAt: deals.deletedAt })
        .from(deals).where(eq(deals.id, input.id));
      if (earlier) {
        if (earlier.deletedAt || !earlier.createHash || !hash.equals(earlier.createHash)) throw idTaken('deal');
        const { createHash: _h, deletedAt: _d, ...row } = earlier;
        return { deal: toDeal(row), created: false };
      }

      // Shared advisory lock lets members check live pipelines/stages without row-locking
      // tables they cannot update, while serializing against archive/reorder.
      await this.lockPipelinesShared(tx);

      const [pipeline] = await tx.select({ id: pipelines.id, archivedAt: pipelines.archivedAt }).from(pipelines)
        .where(eq(pipelines.id, input.pipelineId));
      if (!pipeline) throw notFound('Pipeline');
      if (pipeline.archivedAt) throw pipelineArchived();

      const [stage] = input.stageId
        ? await tx.select({ id: stages.id }).from(stages)
          .where(and(eq(stages.id, input.stageId), eq(stages.pipelineId, input.pipelineId), eq(stages.kind, 'open'), isNull(stages.archivedAt)))
        : await tx.select({ id: stages.id }).from(stages)
          .where(and(eq(stages.pipelineId, input.pipelineId), eq(stages.kind, 'open'), isNull(stages.archivedAt)))
          .orderBy(asc(stages.position)).limit(1);
      if (!stage) throw badStage();

      // Owner, company, contact: the order removing a member and deleting a company take them in, so none deadlock.
      if (input.ownerId) await this.lockOwner(tx, input.ownerId);
      if (input.companyId) await this.lockCompany(tx, input.companyId);
      if (input.contactId) await this.lockContact(tx, input.contactId);

      const [inserted] = await this.mapDealErrors(() => tx.insert(deals).values({
        id: input.id, workspaceId: ctx.workspaceId, pipelineId: input.pipelineId, stageId: stage.id,
        title: input.title, contactId: input.contactId ?? null, companyId: input.companyId ?? null,
        valuePaise: input.valuePaise ?? 0, ownerId: input.ownerId ?? null,
        expectedClose: input.expectedClose ?? null, status: 'open', createHash: hash,
      }).onConflictDoNothing({ target: deals.id }).returning(dealColumns));
      if (!inserted) {
        const [raced] = await tx.select({ ...dealColumns, createHash: deals.createHash, deletedAt: deals.deletedAt })
          .from(deals).where(eq(deals.id, input.id));
        if (!raced || raced.deletedAt || !raced.createHash || !hash.equals(raced.createHash)) throw idTaken('deal');
        const { createHash: _h, deletedAt: _d, ...row } = raced;
        return { deal: toDeal(row), created: false };
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'deal.created', meta, { type: 'deal', id: input.id });
      return { deal: toDeal(inserted), created: true };
    });
  }

  async list(ctx: AuthContext, query: ListDealsQuery): Promise<DealPage> {
    assertCan(ctx.role, 'deals.read');
    const where: SQL[] = [isNull(deals.deletedAt)];
    if (query.pipelineId) where.push(eq(deals.pipelineId, query.pipelineId));
    if (query.stageId) where.push(eq(deals.stageId, query.stageId));
    if (query.status) where.push(eq(deals.status, query.status));
    if (query.ownerId) where.push(eq(deals.ownerId, query.ownerId));
    if (query.contactId) where.push(eq(deals.contactId, query.contactId));
    if (query.q) where.push(ilike(deals.title, `%${likeLiteral(query.q)}%`));
    if (query.cursor) {
      const [at, id] = decodeCursor(query.cursor);
      where.push(sql`(${deals.updatedAt}, ${deals.id}) < (${at}::timestamptz, ${id}::uuid)`);
    }
    const found = await this.inTenant(ctx, (tx) =>
      tx.select({
        ...dealColumns,
        at: sql<string>`to_char(${deals.updatedAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`,
      }).from(deals)
        .where(and(...where))
        .orderBy(desc(deals.updatedAt), desc(deals.id))
        .limit(query.limit + 1));
    const page = found.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map(({ at: _at, ...r }) => toDeal(r)),
      nextCursor: found.length > query.limit && last ? encodeCursor(last.at, last.id) : null,
    };
  }

  /** Three queries total regardless of stage count: stages, group-by totals, and top 50 deals per stage. */
  async board(ctx: AuthContext, pipelineId: string): Promise<Board> {
    assertCan(ctx.role, 'deals.read');
    return this.inTenant(ctx, async (tx) => {
      const joined = await tx.select({ pId: pipelines.id, s: stageColumns }).from(pipelines)
        .leftJoin(stages, and(eq(stages.pipelineId, pipelines.id), isNull(stages.archivedAt)))
        .where(eq(pipelines.id, pipelineId))
        .orderBy(asc(stages.position), asc(stages.id));
      if (!joined.length) throw notFound('Pipeline');
      const liveStages = joined.flatMap((r) => (r.s ? [toStage(r.s)] : []));

      const totals = await tx.select({
        stageId: deals.stageId,
        count: sql<number>`count(*)::int`,
        totalPaise: sql<string>`coalesce(sum(${deals.valuePaise}), 0)::text`,
      }).from(deals)
        .where(and(eq(deals.pipelineId, pipelineId), isNull(deals.deletedAt)))
        .groupBy(deals.stageId);
      const totalsByStage = new Map(totals.map((t) => [t.stageId, { count: t.count, totalPaise: Number(t.totalPaise) }]));

      const ranked = rows<BoardDealRow>(await tx.execute(sql`
        select d.id, d.pipeline_id, d.stage_id, d.title, d.contact_id, d.company_id,
               d.value_paise::text as value_paise, d.currency, d.owner_id, d.expected_close::text as expected_close,
               d.status, d.lost_reason, d.won_at, d.lost_at, d.project_id, d.quote_id,
               d.revision, d.created_at, d.updated_at, c.name as contact_name, co.name as company_name,
               to_char(d.updated_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' as at_text
        from (
          select deals.*,
                 row_number() over (partition by deals.stage_id order by deals.updated_at desc, deals.id desc) as rn
          from deals
          where deals.pipeline_id = ${pipelineId} and deals.deleted_at is null
        ) d
        left join contacts c on c.workspace_id = d.workspace_id and c.id = d.contact_id and c.deleted_at is null
        left join companies co on co.workspace_id = d.workspace_id and co.id = d.company_id and co.deleted_at is null
        where d.rn <= ${BOARD_PAGE_SIZE + 1}
        order by d.stage_id, d.rn
      `));
      const dealsByStage = new Map<string, BoardDealRow[]>();
      for (const r of ranked) {
        const list = dealsByStage.get(r.stage_id) ?? [];
        list.push(r);
        dealsByStage.set(r.stage_id, list);
      }

      const columns: BoardColumn[] = liveStages.map((stage) => {
        const found = dealsByStage.get(stage.id) ?? [];
        const page = found.slice(0, BOARD_PAGE_SIZE);
        const last = page.at(-1);
        const stats = totalsByStage.get(stage.id) ?? { count: 0, totalPaise: 0 };
        return {
          stage,
          count: stats.count,
          totalPaise: stats.totalPaise,
          deals: page.map(toBoardDeal),
          nextCursor: found.length > BOARD_PAGE_SIZE && last ? encodeCursor(last.at_text, last.id) : null,
        };
      });
      return { pipelineId, columns };
    });
  }

  async get(ctx: AuthContext, id: string): Promise<Deal> {
    assertCan(ctx.role, 'deals.read');
    const [row] = await this.inTenant(ctx, (tx) =>
      tx.select(dealColumns).from(deals).where(and(eq(deals.id, id), isNull(deals.deletedAt))));
    if (!row) throw notFound('Deal');
    return toDeal(row);
  }

  async update(ctx: AuthContext, id: string, input: UpdateDealInput, meta: RequestMeta): Promise<Deal> {
    assertCan(ctx.role, 'deals.write');
    return this.inTenant(ctx, async (tx) => {
      // Owner, company, contact: the order removing a member and deleting a company take them in, before their deals, so none deadlock.
      if (input.ownerId) await this.lockOwner(tx, input.ownerId);
      if (input.companyId) await this.lockCompany(tx, input.companyId);
      if (input.contactId) await this.lockContact(tx, input.contactId);

      const [current] = await tx.select(dealColumns).from(deals)
        .where(and(eq(deals.id, id), isNull(deals.deletedAt))).for('update');
      if (!current) throw notFound('Deal');
      if (current.revision !== input.expectedRevision) {
        throw new ConflictException({
          error: {
            code: 'stale',
            message: 'This deal changed since you loaded it. Refresh to see the latest.',
            deal: toDeal(current),
          },
        });
      }

      const set: Record<string, unknown> = {};
      const otherFields: string[] = [];
      let moveAction: 'deal.moved' | 'deal.won' | 'deal.lost' | null = null;

      if (input.title !== undefined) { set.title = input.title; otherFields.push('title'); }
      if (input.contactId !== undefined) { set.contactId = input.contactId; otherFields.push('contact_id'); }
      if (input.companyId !== undefined) { set.companyId = input.companyId; otherFields.push('company_id'); }
      if (input.valuePaise !== undefined) { set.valuePaise = input.valuePaise; otherFields.push('value_paise'); }
      if (input.ownerId !== undefined) { set.ownerId = input.ownerId; otherFields.push('owner_id'); }
      if (input.expectedClose !== undefined) { set.expectedClose = input.expectedClose; otherFields.push('expected_close'); }

      if (input.stageId !== undefined && input.stageId !== current.stageId) {
        await this.lockPipelinesShared(tx);
        const [pipeline] = await tx.select({ archivedAt: pipelines.archivedAt }).from(pipelines)
          .where(eq(pipelines.id, current.pipelineId));
        if (!pipeline) throw notFound('Pipeline');
        if (pipeline.archivedAt) throw pipelineArchived();
        const [target] = await tx.select({ id: stages.id, kind: stages.kind }).from(stages)
          .where(and(eq(stages.id, input.stageId), eq(stages.pipelineId, current.pipelineId), isNull(stages.archivedAt)));
        if (!target) throw badStage();
        set.stageId = target.id;
        if (target.kind === 'won') {
          set.status = 'won';
          set.wonAt = sql`now()`;
          set.lostAt = null;
          set.lostReason = null;
          moveAction = 'deal.won';
        } else if (target.kind === 'lost') {
          const reason = input.lostReason !== undefined ? input.lostReason : current.lostReason;
          if (!reason || !reason.trim()) throw reasonRequired();
          set.status = 'lost';
          set.lostAt = sql`now()`;
          set.lostReason = reason;
          set.wonAt = null;
          moveAction = 'deal.lost';
        } else {
          set.status = 'open';
          set.wonAt = null;
          set.lostAt = null;
          set.lostReason = null;
          moveAction = 'deal.moved';
        }
      } else if (input.lostReason !== undefined) {
        if (current.status === 'lost') {
          if (!input.lostReason || !input.lostReason.trim()) throw reasonRequired();
          set.lostReason = input.lostReason;
          otherFields.push('lost_reason');
        } else if (input.lostReason !== null) {
          throw new BadRequestException({ error: { code: 'invalid_input', message: 'lostReason: Only a lost deal can have a lost reason' } });
        }
      }

      if (!Object.keys(set).length) return toDeal(current);

      const [updated] = await this.mapDealErrors(() => tx.update(deals).set({
        ...set,
        revision: sql`${deals.revision} + 1`,
        updatedAt: sql`now()`,
      } as unknown as Partial<typeof deals.$inferInsert>).where(eq(deals.id, id)).returning(dealColumns));

      if (moveAction) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, moveAction, meta,
          moveAction === 'deal.moved' ? { type: 'deal', id, diff: { fields: ['stage_id'] } } : { type: 'deal', id });
      }
      if (otherFields.length) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'deal.updated', meta, { type: 'deal', id, diff: { fields: otherFields } });
      }
      return toDeal(updated!);
    });
  }

  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'deals.write');
    await this.inTenant(ctx, async (tx) => {
      const deleted = await tx.update(deals).set({ deletedAt: sql`now()` })
        .where(and(eq(deals.id, id), isNull(deals.deletedAt))).returning({ id: deals.id });
      if (deleted.length) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'deal.deleted', meta, { type: 'deal', id });
        return;
      }
      const [exists] = await tx.select({ id: deals.id }).from(deals).where(eq(deals.id, id));
      if (!exists) throw notFound('Deal');
    });
  }

  // Won deal actions ----------------------------------------------------------

  async createProject(ctx: AuthContext, id: string, meta: RequestMeta): Promise<{ project: ProjectDetail; created: boolean }> {
    assertCan(ctx.role, 'deals.write');
    return this.inTenant(ctx, async (tx) => {
      const [deal] = await tx.select(dealColumns).from(deals)
        .where(and(eq(deals.id, id), isNull(deals.deletedAt))).for('update');
      if (!deal) throw notFound('Deal');
      if (deal.status !== 'won') throw notWon();
      if (deal.projectId) {
        const existing = await this.projects.findInTx(tx, deal.projectId);
        if (existing) return { project: existing, created: false };
      }
      const { project } = await this.projects.createInTx(tx, ctx, {
        name: deal.title,
        ...(deal.contactId ? { contactId: deal.contactId } : {}),
      }, meta);
      await tx.update(deals).set({ projectId: project.id, revision: sql`${deals.revision} + 1`, updatedAt: sql`now()` })
        .where(eq(deals.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'deal.updated', meta, { type: 'deal', id, diff: { fields: ['project_id'] } });
      return { project, created: true };
    });
  }

  async createProposal(ctx: AuthContext, id: string, meta: RequestMeta): Promise<{ quote: Quote; created: boolean }> {
    assertCan(ctx.role, 'deals.write');
    return this.inTenant(ctx, async (tx) => {
      const [deal] = await tx.select(dealColumns).from(deals)
        .where(and(eq(deals.id, id), isNull(deals.deletedAt))).for('update');
      if (!deal) throw notFound('Deal');
      if (deal.status !== 'won') throw notWon();
      if (deal.quoteId) {
        const existing = await this.quotes.findInTx(tx, deal.quoteId);
        if (existing) return { quote: existing, created: false };
      }
      const currency = (CURRENCIES as readonly string[]).includes(deal.currency)
        ? (deal.currency as Currency)
        : undefined;
      const { quote } = await this.quotes.createInTx(tx, ctx, {
        title: deal.title,
        ...(deal.contactId ? { contactId: deal.contactId } : {}),
        ...(currency ? { currency } : {}),
        items: [{ description: deal.title, qty: 1, unitPaise: deal.valuePaise, taxRateBp: 0 }],
      }, meta);
      await tx.update(deals).set({ quoteId: quote.id, revision: sql`${deals.revision} + 1`, updatedAt: sql`now()` })
        .where(eq(deals.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'deal.updated', meta, { type: 'deal', id, diff: { fields: ['quote_id'] } });
      return { quote, created: true };
    });
  }

  // Helpers -------------------------------------------------------------------

  private async lockPipelines(tx: Tx): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('pipelines:' || app_workspace_id()::text, 0))`);
  }

  private async lockPipelinesShared(tx: Tx): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended('pipelines:' || app_workspace_id()::text, 0))`);
  }

  private async readPipeline(tx: Tx, id: string): Promise<Pipeline> {
    const [p] = await tx.select(pipelineColumns).from(pipelines).where(eq(pipelines.id, id));
    if (!p) throw notFound('Pipeline');
    const sRows = await tx.select(stageColumns).from(stages)
      .where(eq(stages.pipelineId, id)).orderBy(asc(stages.position), asc(stages.id));
    return toPipeline(p, sRows);
  }

  private async lockContact(tx: Tx, contactId: string): Promise<void> {
    const [live] = await tx.select({ id: contacts.id }).from(contacts)
      .where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt))).for('share');
    if (!live) throw badContact();
  }

  private async lockCompany(tx: Tx, companyId: string): Promise<void> {
    const [live] = await tx.select({ id: companies.id }).from(companies)
      .where(and(eq(companies.id, companyId), isNull(companies.deletedAt))).for('share');
    if (!live) throw badCompany();
  }

  private async lockOwner(tx: Tx, ownerId: string): Promise<void> {
    const [member] = await tx.select({ id: memberships.id }).from(memberships).where(eq(memberships.userId, ownerId));
    if (!member) throw badOwner();
    await tx.execute(sql`select member_lock(${ownerId})`);
  }

  private async mapDealErrors<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      const code = pgCode(err);
      const constraint = pgConstraint(err);
      if (code === '23503') {
        if (constraint === 'fk_deals_stage') throw badStage();
        if (constraint === 'fk_deals_contact') throw badContact();
        if (constraint === 'fk_deals_company') throw badCompany();
        if (constraint === 'fk_deals_owner') throw badOwner();
      }
      if (code === '23514' && (constraint === 'ck_deals_lost_reason_required' || constraint === 'ck_deals_lost_reason_only')) {
        throw reasonRequired();
      }
      throw err;
    }
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
