import { BadRequestException, ConflictException, GoneException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, clientAnswers, desc, eq, gt, ilike, isNull, milestones, newId, projects, sql, withTenant, type Db, type SQL, type Tx } from '@c2b/db';
import type {
  CreateMilestoneInput, CreateProjectInput, ListProjectsQuery, Milestone, Project, ProjectDetail, ProjectPage, ProjectStatus,
  RemoveProjectQuery, UpdateMilestoneInput, UpdateProjectInput,
} from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, pgConstraint, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { contactNotFound, decodeCursor, encodeCursor, likeLiteral, lockContact, assertSameCreate, bodyHash } from '../paging.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Project not found' } });
const milestoneNotFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Milestone not found' } });
const badDates = () => new BadRequestException({ error: { code: 'invalid_input', message: 'dueOn: The due date comes before the start' } });

const columns = {
  id: projects.id, name: projects.name, contactId: projects.contactId, status: projects.status, progress: projects.progress,
  startOn: projects.startOn, dueOn: projects.dueOn, notes: projects.notes, createdAt: projects.createdAt, updatedAt: projects.updatedAt,
};
type Row = Pick<typeof projects.$inferSelect, keyof typeof columns>;
const toProject = (r: Row): Project => ({ ...r, status: r.status as ProjectStatus, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() });

const mColumns = {
  id: milestones.id, name: milestones.name, position: milestones.position, weight: milestones.weight,
  dueOn: milestones.dueOn, doneAt: milestones.doneAt, clientVisible: milestones.clientVisible, revision: milestones.revision,
};
type MRow = Pick<typeof milestones.$inferSelect, keyof typeof mColumns>;
const toMilestone = (m: MRow): Milestone => ({ ...m, doneAt: m.doneAt?.toISOString() ?? null });

/** Projects use the contact permissions: whoever may change contacts may run projects. */
@Injectable()
export class ProjectsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  async list(ctx: AuthContext, query: ListProjectsQuery): Promise<ProjectPage> {
    assertCan(ctx.role, 'contacts.read');
    const where: SQL[] = [isNull(projects.deletedAt)];
    if (query.status) where.push(eq(projects.status, query.status));
    if (query.q) where.push(ilike(projects.name, `%${likeLiteral(query.q)}%`));
    if (query.cursor) {
      const [at, id] = decodeCursor(query.cursor);
      where.push(sql`(${projects.createdAt}, ${projects.id}) < (${at}::timestamptz, ${id}::uuid)`);
    }
    const found = await this.inTenant(ctx, (tx) =>
      tx.select({ ...columns, at: sql<string>`to_char(${projects.createdAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'` })
        .from(projects).where(and(...where)).orderBy(desc(projects.createdAt), desc(projects.id)).limit(query.limit + 1));
    const page = found.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map(({ at: _at, ...r }) => toProject(r)),
      nextCursor: found.length > query.limit && last ? encodeCursor(last.at, last.id) : null,
    };
  }

  async get(ctx: AuthContext, id: string): Promise<ProjectDetail> {
    assertCan(ctx.role, 'contacts.read');
    return this.inTenant(ctx, (tx) => this.detail(tx, id));
  }

  /** A client-made id makes a retry return the first project, as with contacts. */
  async create(ctx: AuthContext, input: CreateProjectInput, meta: RequestMeta): Promise<{ project: ProjectDetail; created: boolean }> {
    assertCan(ctx.role, 'contacts.write');
    return this.inTenant(ctx, (tx) => this.createInTx(tx, ctx, input, meta));
  }

  /** Same as create, inside a caller's transaction so deal conversion stays atomic. */
  async createInTx(tx: Tx, ctx: AuthContext, input: CreateProjectInput, meta: RequestMeta): Promise<{ project: ProjectDetail; created: boolean }> {
    assertCan(ctx.role, 'contacts.write');
    const id = input.id ?? newId();
    const hash = bodyHash(input);
    if (input.id) {
      const earlier = await this.replay(tx, id, hash);
      if (earlier) return { project: earlier, created: false };
    }
    if (input.contactId) {
      try {
        await lockContact(tx, input.contactId);
      } catch (err) {
        if (input.id && err instanceof BadRequestException) {
          const earlier = await this.replay(tx, id, hash);
          if (earlier) return { project: earlier, created: false };
        }
        throw err;
      }
    }
    const [row] = await this.mapErrors(() => tx.insert(projects).values({
      id, workspaceId: ctx.workspaceId, createHash: hash, name: input.name, contactId: input.contactId ?? null, status: input.status ?? 'planning',
      startOn: input.startOn ?? null, dueOn: input.dueOn ?? null, notes: input.notes ?? null,
    }).onConflictDoNothing({ target: projects.id }).returning({ id: projects.id }));
    if (!row) {
      const earlier = await this.replay(tx, id, hash);
      if (!earlier) throw new ConflictException({ error: { code: 'id_taken', message: 'Use a new id for this project' } });
      return { project: earlier, created: false };
    }
    await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'project.created', meta, { type: 'project', id });
    return { project: await this.detail(tx, id), created: true };
  }

  /** Returns a live project inside a caller's transaction, or null if absent or deleted. */
  async findInTx(tx: Tx, id: string): Promise<ProjectDetail | null> {
    const rows = await tx.select({ p: columns, m: mColumns, answers: sql<number>`(select count(*)::int from client_answers a where a.project_id = projects.id)` }).from(projects)
      .leftJoin(milestones, eq(milestones.projectId, projects.id))
      .where(and(eq(projects.id, id), isNull(projects.deletedAt)))
      .orderBy(asc(milestones.position));
    const first = rows[0];
    if (!first) return null;
    const ms = rows.flatMap((r) => (r.m ? [toMilestone(r.m)] : []));
    return { ...toProject(first.p), milestones: ms, answers: first.answers };
  }

  async update(ctx: AuthContext, id: string, input: UpdateProjectInput, meta: RequestMeta): Promise<ProjectDetail> {
    assertCan(ctx.role, 'contacts.write');
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as UpdateProjectInput;
    if (!Object.keys(changes).length) return this.get(ctx, id);
    return this.inTenant(ctx, async (tx) => {
      if (changes.contactId) await lockContact(tx, changes.contactId);
      const [row] = await this.mapErrors(() => tx.update(projects).set(changes)
        .where(and(eq(projects.id, id), isNull(projects.deletedAt))).returning({ id: projects.id }));
      if (!row) throw notFound();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'project.updated', meta, { type: 'project', id, diff: { fields: Object.keys(changes) } });
      return this.detail(tx, id);
    });
  }

  /** Soft delete; its milestones stay with it for restoring. Deleting twice is not an error. */
  async remove(ctx: AuthContext, id: string, { answers }: RemoveProjectQuery, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'contacts.write');
    await this.inTenant(ctx, async (tx) => {
      const [had] = await tx.select({ deletedAt: projects.deletedAt }).from(projects).where(eq(projects.id, id)).for('update');
      if (!had) throw notFound();
      if (had.deletedAt) return;
      await this.assertSeen(tx, id, answers);
      await tx.update(projects).set({ deletedAt: sql`now()` }).where(eq(projects.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'project.deleted', meta, { type: 'project', id });
    });
  }

  /** Adds a milestone at the end. A retry with the same id returns the project unchanged. */
  async addMilestone(ctx: AuthContext, projectId: string, input: CreateMilestoneInput, meta: RequestMeta): Promise<ProjectDetail> {
    assertCan(ctx.role, 'contacts.write');
    return this.inTenant(ctx, async (tx) => {
      await this.lockProject(tx, projectId);
      const id = input.id ?? newId();
      const hash = bodyHash(input);
      const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(milestones).where(eq(milestones.projectId, projectId)) as [{ n: number }];
      const [row] = await tx.insert(milestones).values({
        id, workspaceId: ctx.workspaceId, projectId, name: input.name, position: n, weight: input.weight ?? 1,
        dueOn: input.dueOn ?? null, clientVisible: input.clientVisible ?? false, createHash: hash,
      }).onConflictDoNothing({ target: milestones.id }).returning({ id: milestones.id });
      if (!row) {
        const [mine] = await tx.select({ createHash: milestones.createHash }).from(milestones).where(and(eq(milestones.id, id), eq(milestones.projectId, projectId)));
        if (!mine) throw new ConflictException({ error: { code: 'id_taken', message: 'Use a new id for this milestone' } });
        assertSameCreate(mine.createHash, hash);
        return this.detail(tx, projectId);
      }
      await this.recompute(tx, projectId);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'milestone.created', meta, { type: 'project', id: projectId, diff: { milestoneId: id } });
      return this.detail(tx, projectId);
    });
  }

  async updateMilestone(ctx: AuthContext, projectId: string, id: string, input: UpdateMilestoneInput, meta: RequestMeta): Promise<ProjectDetail> {
    assertCan(ctx.role, 'contacts.write');
    return this.inTenant(ctx, async (tx) => {
      await this.lockProject(tx, projectId);
      const [m] = await tx.select(mColumns).from(milestones)
        .where(and(eq(milestones.id, id), eq(milestones.projectId, projectId)));
      if (!m) throw milestoneNotFound();
      const { done, position, expectedRevision, ...rest } = input;
      const set: Record<string, unknown> = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
      if (expectedRevision !== undefined && expectedRevision !== m.revision) {
        // Already holds every value sent: a retry of a save whose answer was lost.
        const same = Object.entries(set).every(([k, v]) => m[k as keyof typeof m] === v)
          && (done === undefined || done === !!m.doneAt) && (position === undefined || position === m.position);
        if (same) return this.detail(tx, projectId);
        throw new ConflictException({ error: { code: 'milestone_changed', message: 'This milestone changed since you opened it. Reload to see the latest.' } });
      }
      // Ticking a done milestone again keeps when it was first done.
      if (done === true && !m.doneAt) set.doneAt = sql`now()`;
      if (done === false) set.doneAt = null;
      if (position !== undefined && position !== m.position) {
        const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(milestones).where(eq(milestones.projectId, projectId)) as [{ n: number }];
        const to = Math.min(position, n - 1);
        if (to < m.position) {
          await tx.update(milestones).set({ position: sql`${milestones.position} + 1`, revision: sql`${milestones.revision} + 1` })
            .where(and(eq(milestones.projectId, projectId), sql`${milestones.position} >= ${to} and ${milestones.position} < ${m.position}`));
        } else if (to > m.position) {
          await tx.update(milestones).set({ position: sql`${milestones.position} - 1`, revision: sql`${milestones.revision} + 1` })
            .where(and(eq(milestones.projectId, projectId), sql`${milestones.position} > ${m.position} and ${milestones.position} <= ${to}`));
        }
        set.position = to;
      }
      if (Object.keys(set).length) {
        await tx.update(milestones).set({ ...set, revision: sql`${milestones.revision} + 1` } as unknown as Partial<typeof milestones.$inferInsert>).where(eq(milestones.id, id));
        if ('doneAt' in set || 'weight' in set) await this.recompute(tx, projectId);
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'milestone.updated', meta,
          { type: 'project', id: projectId, diff: { milestoneId: id, fields: Object.keys(input).filter((k) => k !== 'expectedRevision') } });
      }
      return this.detail(tx, projectId);
    });
  }

  /** Deletes a milestone outright and closes the gap in the order. Deleting twice is not an error. */
  async removeMilestone(ctx: AuthContext, projectId: string, id: string, { answers }: RemoveProjectQuery, meta: RequestMeta): Promise<ProjectDetail> {
    assertCan(ctx.role, 'contacts.write');
    return this.inTenant(ctx, async (tx) => {
      await this.lockProject(tx, projectId);
      const [gone] = await tx.delete(milestones).where(and(eq(milestones.id, id), eq(milestones.projectId, projectId)))
        .returning({ position: milestones.position });
      if (gone) {
        await this.assertSeen(tx, projectId, answers);
        await tx.update(milestones).set({ position: sql`${milestones.position} - 1`, revision: sql`${milestones.revision} + 1` })
          .where(and(eq(milestones.projectId, projectId), gt(milestones.position, gone.position)));
        await this.recompute(tx, projectId);
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'milestone.deleted', meta, { type: 'project', id: projectId, diff: { milestoneId: id } });
      }
      return this.detail(tx, projectId);
    });
  }

  /** Nothing a client answered on goes unless whoever deletes it saw the last answer. The project is locked, so none comes in meanwhile. */
  private async assertSeen(tx: Tx, projectId: string, seen: number | undefined): Promise<void> {
    const n = await tx.$count(clientAnswers, eq(clientAnswers.projectId, projectId));
    if (n && n !== seen) throw new ConflictException({ error: { code: 'stale', message: 'Your client answered on this project since you opened it. Look at the answer first.' } });
  }

  /** Milestone changes go one at a time per project, so positions and progress stay consistent. */
  private async lockProject(tx: Tx, id: string): Promise<void> {
    const [p] = await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.id, id), isNull(projects.deletedAt))).for('update');
    if (!p) throw notFound();
  }

  /** Progress = done weight / all weight, as a whole percent; 0 with no milestones. */
  private async recompute(tx: Tx, id: string): Promise<void> {
    await tx.update(projects).set({
      progress: sql`coalesce((select round(100.0 * coalesce(sum(m.weight) filter (where m.done_at is not null), 0) / nullif(sum(m.weight), 0))
        from milestones m where m.project_id = ${id}), 0)`,
    }).where(eq(projects.id, id));
  }

  /**
   * The project and its milestones in one statement, so both come from the
   * same snapshot: progress always matches the milestones shown, even while
   * another request ticks one off.
   */
  private async detail(tx: Tx, id: string): Promise<ProjectDetail> {
    const found = await this.findInTx(tx, id);
    if (!found) throw notFound();
    return found;
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }

  private async replay(tx: Tx, id: string, hash: Buffer): Promise<ProjectDetail | null> {
    const [existing] = await tx.select({ deletedAt: projects.deletedAt, createHash: projects.createHash }).from(projects).where(eq(projects.id, id));
    if (!existing) return null;
    if (existing.deletedAt) throw new GoneException({ error: { code: 'project_deleted', message: 'This project was created and has since been deleted' } });
    assertSameCreate(existing.createHash, hash);
    return this.detail(tx, id);
  }

  private async mapErrors<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      const constraint = pgConstraint(err);
      if (pgCode(err) === '23503' && constraint === 'fk_projects_contact') throw contactNotFound();
      if (pgCode(err) === '23514' && constraint === 'ck_projects_dates') throw badDates();
      throw err;
    }
  }
}
