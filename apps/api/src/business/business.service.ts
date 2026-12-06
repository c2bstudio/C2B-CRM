import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { eq, withTenant, workspaces, type Db, type Tx } from '@c2b/db';
import type { BusinessProfile, UpdateBusinessInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';

const columns = {
  id: workspaces.id, name: workspaces.name, legalName: workspaces.legalName, website: workspaces.website,
  phone: workspaces.phone, email: workspaces.email, industry: workspaces.industry, gstin: workspaces.gstin,
  address: workspaces.address, timezone: workspaces.timezone, currency: workspaces.currency, createdAt: workspaces.createdAt,
};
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
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as UpdateBusinessInput;
    if (!Object.keys(changes).length) return this.get(ctx);
    return this.inTenant(ctx, async (tx) => {
      const [row] = await tx.update(workspaces).set({ ...changes, updatedAt: new Date() })
        .where(eq(workspaces.id, ctx.workspaceId)).returning(columns);
      // No row: the role changed since the session was checked, and row-level security hid the workspace.
      if (!row) throw this.gone();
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
