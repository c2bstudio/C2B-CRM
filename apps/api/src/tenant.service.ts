import { withTenant, type Db, type Tx } from '@c2b/db';
import type { AuthContext } from './auth/auth.service.js';

/** A service whose work happens inside the workspace of the person asking, under the database's row rules. */
export abstract class TenantService {
  constructor(protected readonly db: Db) {}

  protected inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
