import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import { and, eq, ne, sessions, sql, users, withTenant, type Db, type Tx } from '@c2b/db';
import type { ChangePasswordInput, Profile, UpdateProfileInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { ARGON, AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';

const columns = {
  id: users.id, email: users.email, name: users.name, jobTitle: users.jobTitle, phone: users.phone,
  timezone: users.timezone, dateFormat: users.dateFormat, mfaEnabled: users.mfaEnabled, createdAt: users.createdAt,
};
const toProfile = (r: Omit<Profile, 'createdAt'> & { createdAt: Date }): Profile => ({ ...r, createdAt: r.createdAt.toISOString() });

/**
 * The signed-in person's own details. Every role may read and change its own
 * profile; row-level security (users_update_self) limits writes to that row.
 */
@Injectable()
export class ProfileService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  async get(ctx: AuthContext): Promise<Profile> {
    return this.inTenant(ctx, async (tx) => toProfile(await this.read(tx, ctx.userId)));
  }

  /** Changes the fields sent; the audit record names the fields, never their values. */
  async update(ctx: AuthContext, input: UpdateProfileInput, meta: RequestMeta): Promise<Profile> {
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as UpdateProfileInput;
    if (!Object.keys(changes).length) return this.get(ctx);
    return this.inTenant(ctx, async (tx) => {
      const [row] = await tx.update(users).set(changes).where(eq(users.id, ctx.userId)).returning(columns);
      if (!row) throw this.gone();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'profile.updated', meta, { type: 'user', id: ctx.userId, diff: { fields: Object.keys(changes) } });
      return toProfile(row);
    });
  }

  /**
   * Checks the current password, stores the new one and signs out every other
   * session of this person (another device may be the reason for the change).
   * The user row is locked first, so two changes at once cannot both check
   * the same old password; the lock order puts the user row first.
   */
  async changePassword(ctx: AuthContext, input: ChangePasswordInput, meta: RequestMeta): Promise<void> {
    if (input.currentPassword === input.newPassword) {
      throw new BadRequestException({ error: { code: 'same_password', message: 'Choose a password you have not used here' } });
    }
    const newHash = await hash(input.newPassword, ARGON);
    await this.inTenant(ctx, async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, ctx.userId)).for('no key update');
      const [current] = rows<{ hash: string | null }>(await tx.execute(sql`select auth_my_password_hash() as hash`));
      if (!current?.hash || !(await verify(current.hash, input.currentPassword))) {
        throw new BadRequestException({ error: { code: 'wrong_password', message: 'Your current password is not right' } });
      }
      await tx.update(users).set({ passwordHash: newHash }).where(eq(users.id, ctx.userId));
      await tx.delete(sessions).where(and(eq(sessions.userId, ctx.userId), ne(sessions.id, ctx.sessionId)));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'password.changed', meta, { type: 'user', id: ctx.userId });
    });
  }

  private async read(tx: Tx, userId: string) {
    const [row] = await tx.select(columns).from(users).where(eq(users.id, userId));
    if (!row) throw this.gone();
    return row;
  }

  private gone(): NotFoundException {
    return new NotFoundException({ error: { code: 'not_found', message: 'Account not found' } });
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
