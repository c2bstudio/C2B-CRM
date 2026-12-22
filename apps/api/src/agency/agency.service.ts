import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { agencies, agencyMembers, and, asc, customFields, desc, eq, inArray, isNull, memberships, newId, pipelines, snapshots, sql, stages, tags, users, withTenant, workflows, workspaces, type Db, type Tx } from '@c2b/db';
import {
  allWorkflowSteps, type AddAgencyPersonInput, type Agency, type AgencyAccount, type CreateAccountInput, type CreateSnapshotInput, type SetupContent, type Snapshot, type SnapshotPushed, type SnapshotTaken,
  type WorkflowStepInput, type WorkflowTrigger,
} from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, pgConstraint, rows, slugify, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { SetupService } from '../setup/setup.service.js';

/** Until plans set it. */
const MAX_ACCOUNTS = 100;
const MAX_SNAPSHOTS = 50;
const forbidden = (message = 'Only the people of the agency can do this') => new ForbiddenException({ error: { code: 'forbidden', message } });
const notFound = (what: string) => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
const refused = (code: string, message: string) => new ConflictException({ error: { code, message } });

/** Names something only this workspace has, so a copy elsewhere would point at nothing. */
const tiedDown = (w: SetupContent['workflows'][number]) =>
  (w.trigger.match !== null && w.trigger.kind !== 'lead_status') || allWorkflowSteps(w.steps).some((s) => s.kind === 'add_tag' || s.kind === 'assign_owner');

interface AccountRow { id: string; name: string; created_at: string | Date; people: number; leads: number; last_active_at: string | Date | null; role: AgencyAccount['role'] }

/**
 * An agency and its clients' workspaces. The database functions of migration 0047
 * check who is asking; inside a client's workspace its own rules hold as ever.
 */
@Injectable()
export class AgencyService {
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService, private readonly setup: SetupService) {}

  async get(ctx: AuthContext): Promise<Agency> {
    return this.inTenant(ctx, async (tx) => {
      const { id, role } = await this.mine(tx, ctx.userId);
      return {
        role,
        accounts: await this.accounts(tx),
        people: await tx.select({ userId: agencyMembers.userId, name: users.name, email: users.email, role: agencyMembers.role }).from(agencyMembers)
          .innerJoin(users, eq(users.id, agencyMembers.userId)).where(eq(agencyMembers.agencyId, id)).orderBy(asc(agencyMembers.createdAt), asc(agencyMembers.id)),
        snapshots: (await tx.select().from(snapshots).orderBy(desc(snapshots.createdAt), desc(snapshots.id))).map(this.toSnapshot),
      };
    });
  }

  /** The client sends the id, so trying again finds the workspace already made. */
  async createAccount(ctx: AuthContext, input: CreateAccountInput, meta: RequestMeta): Promise<{ id: string; created: boolean }> {
    const { agencyId, content, had } = await this.inTenant(ctx, async (tx) => {
      const { id } = await this.mine(tx, ctx.userId);
      const accounts = await this.accounts(tx);
      const same = accounts.find((a) => a.id === input.id);
      if (same && same.name !== input.name) throw refused('id_taken', 'This id is already used');
      if (!same && accounts.length >= MAX_ACCOUNTS) throw refused('limit', `An agency can have up to ${MAX_ACCOUNTS} workspaces.`);
      return { agencyId: id, had: Boolean(same), content: input.snapshotId ? await this.content(tx, input.snapshotId) : null };
    });
    if (had) return { id: input.id, created: false };
    try {
      await withTenant(this.db, { workspaceId: input.id, actorId: ctx.userId }, async (tx) => {
        await tx.insert(workspaces).values({ id: input.id, agencyId, name: input.name, slug: slugify(input.name, input.id) });
        await tx.insert(memberships).values({ id: newId(), workspaceId: input.id, userId: ctx.userId, role: 'owner' });
        await tx.execute(sql`select agency_fill_workspace()`);
        if (content) await this.setup.addMissing(tx, input.id, content);
        await this.auth.audit(tx, input.id, ctx.userId, 'workspace.created', meta, { type: 'workspace', id: input.id });
      });
    } catch (err) {
      if (pgCode(err) === '23505') throw refused('id_taken', 'This workspace was just made. Reload to see it.');
      throw err;
    }
    return { id: input.id, created: true };
  }

  async release(ctx: AuthContext, workspaceId: string, meta: RequestMeta): Promise<void> {
    await this.inTenant(ctx, async (tx) => {
      const [row] = rows<{ said: string }>(await tx.execute(sql`select agency_release(${workspaceId}::uuid) as said`));
      if (row!.said === 'forbidden') throw forbidden('Only an owner of the agency can do this');
      if (row!.said === 'not_found') throw notFound('Workspace');
      if (row!.said === 'open_now') throw refused('open_now', 'You are in this workspace. Switch to another one first.');
      if (row!.said === 'no_owner') throw refused('no_owner', 'Make someone from the client an owner of the workspace first, under Team.');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'agency.workspace_released', meta, { type: 'workspace', id: workspaceId });
    });
  }

  async addPerson(ctx: AuthContext, input: AddAgencyPersonInput, meta: RequestMeta): Promise<void> {
    await this.inTenant(ctx, async (tx) => {
      const { id, role } = await this.mine(tx, ctx.userId);
      if (role !== 'owner') throw forbidden('Only an owner of the agency can do this');
      const [had] = await tx.select({ role: agencyMembers.role }).from(agencyMembers).where(and(eq(agencyMembers.agencyId, id), eq(agencyMembers.userId, input.userId)));
      if (had) {
        if (had.role === input.role) return;
        throw refused('already_added', 'This person is in the agency already. Remove them first to change their role.');
      }
      const [row] = rows<{ ok: boolean }>(await tx.execute(sql`select agency_add_person(${input.userId}::uuid, ${input.role}) as ok`));
      if (!row!.ok) throw notFound('Person');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'agency.person_added', meta, { type: 'user', id: input.userId, diff: { role: input.role } });
    });
  }

  async removePerson(ctx: AuthContext, userId: string, meta: RequestMeta): Promise<void> {
    if (userId === ctx.userId) throw new BadRequestException({ error: { code: 'yourself', message: 'You cannot remove yourself from the agency.' } });
    await this.inTenant(ctx, async (tx) => {
      const { role } = await this.mine(tx, ctx.userId);
      if (role !== 'owner') throw forbidden('Only an owner of the agency can do this');
      const [row] = rows<{ ok: boolean }>(await tx.execute(sql`select agency_remove_person(${userId}::uuid) as ok`));
      if (!row!.ok) throw notFound('Person');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'agency.person_removed', meta, { type: 'user', id: userId });
    });
  }

  /** Copies how the open workspace is set up. */
  async takeSnapshot(ctx: AuthContext, input: CreateSnapshotInput, meta: RequestMeta): Promise<SnapshotTaken & { created: boolean }> {
    return this.inTenant(ctx, async (tx) => {
      const { id: agencyId } = await this.mine(tx, ctx.userId);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('snapshots:' || ${agencyId}::text, 0))`);
      const all = await tx.select({ id: snapshots.id, name: snapshots.name }).from(snapshots);
      const { content, skipped } = await this.read(tx);
      if (all.some((s) => s.id === input.id && s.name === input.name)) {
        const [had] = await tx.select().from(snapshots).where(eq(snapshots.id, input.id));
        return { snapshot: this.toSnapshot(had!), skipped, created: false };
      }
      if (all.some((s) => s.name === input.name)) throw refused('name_taken', 'A snapshot with this name exists. Delete it first, or use another name.');
      if (all.length >= MAX_SNAPSHOTS) throw refused('limit', `Keep up to ${MAX_SNAPSHOTS} snapshots. Delete one first.`);
      const [made] = await tx.insert(snapshots).values({ id: input.id, agencyId, name: input.name, content }).returning().catch((err: unknown) => {
        if (pgCode(err) === '23505') throw refused('id_taken', 'This id is already used');
        if (pgConstraint(err) === 'snapshots_content_check') throw refused('too_large', 'This workspace has too much setup for one snapshot.');
        throw err;
      });
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'agency.snapshot_taken', meta, { type: 'snapshot', id: input.id });
      return { snapshot: this.toSnapshot(made!), skipped, created: true };
    });
  }

  async removeSnapshot(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    await this.inTenant(ctx, async (tx) => {
      await this.mine(tx, ctx.userId);
      if (!(await tx.delete(snapshots).where(eq(snapshots.id, id)).returning({ id: snapshots.id })).length) throw notFound('Snapshot');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'agency.snapshot_deleted', meta, { type: 'snapshot', id });
    });
  }

  /** Each workspace in its own transaction, as its own member: one that fails leaves the others done. */
  async push(ctx: AuthContext, id: string, workspaceIds: string[], meta: RequestMeta): Promise<SnapshotPushed> {
    const { content, accounts } = await this.inTenant(ctx, async (tx) => {
      await this.mine(tx, ctx.userId);
      return { content: await this.content(tx, id), accounts: await this.accounts(tx) };
    });
    const chosen = [...new Set(workspaceIds.map((w) => w.toLowerCase()))].map((w) => accounts.find((a) => a.id === w));
    if (chosen.some((a) => !a)) throw notFound('Workspace');
    const results: SnapshotPushed['results'] = [];
    for (const { id: workspaceId, name, role } of chosen as AgencyAccount[]) {
      const added = role !== 'owner' && role !== 'admin' ? null : await withTenant(this.db, { workspaceId, actorId: ctx.userId }, async (tx) => {
        const made = await this.setup.addMissing(tx, workspaceId, content);
        await this.auth.audit(tx, workspaceId, ctx.userId, 'setup.snapshot_applied', meta, { type: 'workspace', id: workspaceId });
        return made;
      }).catch(() => null);
      results.push({ id: workspaceId, name, added });
    }
    return { results };
  }

  private async read(tx: Tx): Promise<{ content: SetupContent; skipped: string[] }> {
    const lines = await tx.select({ id: pipelines.id, name: pipelines.name }).from(pipelines).where(isNull(pipelines.archivedAt)).orderBy(asc(pipelines.position), asc(pipelines.createdAt));
    const steps = lines.length ? await tx.select({ pipelineId: stages.pipelineId, name: stages.name, probability: stages.probability, kind: stages.kind }).from(stages)
      .where(and(isNull(stages.archivedAt), inArray(stages.pipelineId, lines.map((p) => p.id)))).orderBy(asc(stages.position)) : [];
    const flows = (await tx.select({ name: workflows.name, trigger: workflows.trigger, steps: workflows.steps }).from(workflows).where(isNull(workflows.deletedAt)).orderBy(asc(workflows.createdAt)))
      .map((w) => ({ name: w.name, trigger: w.trigger as WorkflowTrigger, steps: w.steps as WorkflowStepInput[] }));
    return {
      content: {
        pipelines: lines.map((p) => ({ name: p.name, stages: steps.filter((s) => s.pipelineId === p.id).map(({ name, probability, kind }) => ({ name, probability, kind })) })),
        fields: (await tx.select({ entity: customFields.entity, key: customFields.key, label: customFields.label, type: customFields.type, options: customFields.options }).from(customFields)
          .where(isNull(customFields.archivedAt)).orderBy(asc(customFields.entity), asc(customFields.position))).map((f) => ({ ...f, options: f.options as string[] })),
        tags: await tx.select({ name: tags.name, colour: tags.colour }).from(tags).orderBy(asc(tags.name)),
        workflows: flows.filter((w) => !tiedDown(w)),
      },
      skipped: flows.filter(tiedDown).map((w) => w.name),
    };
  }

  private async content(tx: Tx, id: string): Promise<SetupContent> {
    const [row] = await tx.select({ content: snapshots.content }).from(snapshots).where(eq(snapshots.id, id));
    if (!row) throw notFound('Snapshot');
    return row.content as SetupContent;
  }

  private readonly toSnapshot = (s: typeof snapshots.$inferSelect): Snapshot => {
    const c = s.content as SetupContent;
    return { id: s.id, name: s.name, createdAt: s.createdAt.toISOString(), pipelines: c.pipelines.length, fields: c.fields.length, tags: c.tags.length, workflows: c.workflows.length };
  };

  private async accounts(tx: Tx): Promise<AgencyAccount[]> {
    return rows<AccountRow>(await tx.execute(sql`select * from agency_accounts()`)).map((a) => ({
      id: a.id, name: a.name, people: a.people, leads: a.leads, role: a.role,
      createdAt: new Date(a.created_at).toISOString(), lastActiveAt: a.last_active_at && new Date(a.last_active_at).toISOString(),
    }));
  }

  /** The caller's place in the agency of the open workspace; clients have none. */
  private async mine(tx: Tx, userId: string): Promise<{ id: string; role: 'owner' | 'admin' }> {
    const [row] = await tx.select({ id: agencies.id, role: agencyMembers.role }).from(agencies)
      .innerJoin(agencyMembers, and(eq(agencyMembers.agencyId, agencies.id), eq(agencyMembers.userId, userId))).where(sql`${agencies.id} = my_agency()`);
    if (!row) throw forbidden();
    return row;
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
