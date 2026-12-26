import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, newId, notInArray, pushKey, pushSubscriptions, sql, withTenant, type Db, type Tx } from '@c2b/db';
import type { PushSetup, RemovePushInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import type { AuthContext } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';

/** Devices of one person; an older one makes way. */
const MAX_DEVICES = 10;

/** Which of a person's own browsers and phones to wake: for whoever may read their notices, which is every role. */
@Injectable()
export class PushService {
  private readonly key = pushKey();
  constructor(@Inject(DB) private readonly db: Db) {}

  setup(ctx: AuthContext): PushSetup {
    assertCan(ctx.role, 'tasks.read');
    return { publicKey: this.key?.publicKey ?? null };
  }

  async add(ctx: AuthContext, endpoint: string): Promise<void> {
    assertCan(ctx.role, 'tasks.read');
    await this.inTenant(ctx, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('push_subscriptions:' || app_actor_id()::text, 0))`);
      await tx.insert(pushSubscriptions).values({ id: newId(), workspaceId: ctx.workspaceId, userId: ctx.userId, endpoint }).onConflictDoNothing();
      const keep = tx.select({ id: pushSubscriptions.id }).from(pushSubscriptions).where(eq(pushSubscriptions.userId, ctx.userId))
        .orderBy(desc(pushSubscriptions.createdAt), desc(pushSubscriptions.id)).limit(MAX_DEVICES);
      await tx.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, ctx.userId), notInArray(pushSubscriptions.id, keep)));
    });
  }

  async remove(ctx: AuthContext, { endpoint, userId }: RemovePushInput): Promise<void> {
    assertCan(ctx.role, 'tasks.read');
    if (userId && userId.toLowerCase() !== ctx.userId) return;
    await this.inTenant(ctx, (tx) => tx.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, ctx.userId), eq(pushSubscriptions.endpoint, endpoint))));
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
