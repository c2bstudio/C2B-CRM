import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, sql, withTenant, workspaces, type Db, type Tx } from '@c2b/db';
import type { BusinessProfile, UpdateBusinessInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { bodyHash } from '../paging.js';

const columns = {
  id: workspaces.id, name: workspaces.name, legalName: workspaces.legalName, website: workspaces.website,
  phone: workspaces.phone, email: workspaces.email, industry: workspaces.industry, gstin: workspaces.gstin,
  address: workspaces.address, timezone: workspaces.timezone, currency: workspaces.currency, createdAt: workspaces.createdAt, revision: workspaces.revision,
};
const changed = () => new ConflictException({ error: { code: 'business_changed', message: 'These details changed since you opened them. Reload to see the latest.' } });
const toBusiness = (r: Omit<BusinessProfile, 'createdAt'> & { createdAt: Date }): BusinessProfile => ({ ...r, createdAt: r.createdAt.toISOString() });

/**
 * The current workspace's business details. Everyone in the workspace may
 * read them; owners and admins change them (row-level security, policy
 * workspace_update, enforces the same).
 */
@Injectable()
export class BusinessService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  get(ctx: AuthContext): Promise<BusinessProfile> {
    return this.inTenant(ctx, async (tx) => toBusiness(await this.read(tx, ctx.workspaceId)));
  }

  /** Changes the fields sent; the audit record names the fields, never their values. */
  async update(ctx: AuthContext, input: UpdateBusinessInput, meta: RequestMeta): Promise<BusinessProfile> {
    assertCan(ctx.role, 'workspace.update');
    const { expectedRevision, ...sent } = input;
    const changes = Object.fromEntries(Object.entries(sent).filter(([, v]) => v !== undefined)) as Omit<UpdateBusinessInput, 'expectedRevision'>;
    if (!Object.keys(changes).length) {
      const current = await this.get(ctx);
      if (expectedRevision !== undefined && expectedRevision !== current.revision) throw changed();
      return current;
    }
    return this.inTenant(ctx, async (tx) => {
      const where = [eq(workspaces.id, ctx.workspaceId)];
      if (expectedRevision !== undefined) where.push(eq(workspaces.revision, expectedRevision));
      const [row] = await tx.update(workspaces).set({ ...changes, revision: sql`${workspaces.revision} + 1`, updatedAt: new Date() })
        .where(and(...where)).returning(columns);
      if (!row) {
        // Not visible: the role changed and row-level security hid it (read throws).
        const current = await this.read(tx, ctx.workspaceId);
        // Already holds every value sent: a retry of a save whose answer was lost, so it succeeded.
        const stored = Object.fromEntries(Object.keys(changes).map((k) => [k, current[k as keyof typeof current]]));
        if (bodyHash(stored).equals(bodyHash(changes))) return toBusiness(current);
        throw changed();
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'business.updated', meta,
        { type: 'workspace', id: ctx.workspaceId, diff: { fields: Object.keys(changes) } });
      return toBusiness(row);
    });
  }

  private async read(tx: Tx, workspaceId: string) {
    const [row] = await tx.select(columns).from(workspaces).where(eq(workspaces.id, workspaceId));
    if (!row) throw this.gone();
    return row;
  }

  private gone(): NotFoundException {
    return new NotFoundException({ error: { code: 'not_found', message: 'Workspace not found' } });
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
