import { createHash, randomBytes } from 'node:crypto';
import { ConflictException, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, apiKeys, desc, eq, isNull, memberships, sql, users, withTenant, withoutTenant, workspaces, type Db, type Tx } from '@c2b/db';
import type { ApiKey, ApiScope, CreateApiKeyInput, IssuedApiKey, KeyAbout, Role } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { clientIp } from '../client-ip.js';
import { assertCan } from '../permissions.js';
import { idReused } from '../paging.js';
import { checkBadIntake, limitBadIntake, spendApiCall } from '../auth/rate-limit.js';
import type { ApiAccess } from './api-scope.js';
import { callsOut } from './calls-out.js';

/** c2ba_ then 43 base64url characters (32 random bytes). */
const SECRET = /^c2ba_[A-Za-z0-9_-]{43}$/;
/** Keys the list shows, live ones first. */
const MAX_KEYS = 100;
const MAX_LIVE = 50;

export const isApiKey = (token: string): boolean => token.startsWith('c2ba_');
const hashOf = (secret: string) => createHash('sha256').update(secret).digest('hex');
const badKey = () => new UnauthorizedException({ error: { code: 'invalid_api_key', message: 'This API key is not valid or was revoked' } });

const columns = {
  id: apiKeys.id, name: apiKeys.name, prefix: apiKeys.prefix, scopes: apiKeys.scopes, actsAs: users.name,
  createdAt: apiKeys.createdAt, lastUsedAt: apiKeys.lastUsedAt, revokedAt: apiKeys.revokedAt,
};

@Injectable()
export class ApiKeysService {
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService) {}

  /** Lets a request with a key in: as the key's person, with their role, only where the key's scopes reach. */
  /** Who and what a key works for: tools show it to say that they are connected. */
  async about(ctx: AuthContext): Promise<KeyAbout> {
    assertCan(ctx.role, 'api.self');
    if (!ctx.scopes) throw new ForbiddenException({ error: { code: 'not_a_key', message: 'Send an API key' } });
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, async (tx) => {
      const [row] = await tx.select({ workspaceId: workspaces.id, workspaceName: workspaces.name, person: users.name }).from(workspaces)
        .innerJoin(users, eq(users.id, ctx.userId)).where(eq(workspaces.id, ctx.workspaceId));
      return { ...row!, scopes: ctx.scopes as ApiScope[] };
    });
  }

  async enter(secret: string, access: ApiAccess | undefined, req: FastifyRequest, res: FastifyReply): Promise<{ keyId: string; auth: AuthContext }> {
    const ip = clientIp(req) ?? 'unknown';
    // An address that keeps sending unknown keys stops before the database.
    await checkBadIntake(ip);
    const [key] = SECRET.test(secret) ? await withoutTenant(this.db, async (tx) =>
      rows<{ key_id: string; workspace_id: string; user_id: string; role: Role; scopes: string[] }>(await tx.execute(sql`select * from api_key_open(${hashOf(secret)})`))) : [];
    if (!key) {
      await limitBadIntake(ip);
      throw badKey();
    }
    const wait = await spendApiCall(key.key_id);
    if (wait) {
      res.header('retry-after', String(wait));
      throw new HttpException({ error: { code: 'rate_limited', message: `Too many calls. Try again in ${wait} seconds.` } }, HttpStatus.TOO_MANY_REQUESTS);
    }
    if (!access) throw new ForbiddenException({ error: { code: 'not_in_api', message: 'API keys cannot be used here' } });
    if (access.scope && !key.scopes.includes(access.scope)) throw new ForbiddenException({ error: { code: 'missing_scope', message: `This key needs the scope ${access.scope}` } });
    return { keyId: key.key_id, auth: { userId: key.user_id, workspaceId: key.workspace_id, role: key.role, sessionId: '', scopes: key.scopes, keyId: key.key_id } };
  }

  /** Live keys first, so every key that still works can be revoked from the list. */
  async list(ctx: AuthContext): Promise<ApiKey[]> {
    assertCan(ctx.role, 'api.manage');
    return this.inTenant(ctx, async (tx) => (await this.read(tx)
      .orderBy(sql`${apiKeys.revokedAt} is not null`, desc(apiKeys.createdAt), desc(apiKeys.id)).limit(MAX_KEYS)).map(toKey));
  }

  /** The secret is in this answer only; the database keeps its hash. So a retry cannot show it again, and is told the key is there. */
  async issue(ctx: AuthContext, input: CreateApiKeyInput, meta: RequestMeta): Promise<IssuedApiKey> {
    assertCan(ctx.role, 'api.manage');
    const secret = `c2ba_${randomBytes(32).toString('base64url')}`;
    const { id } = input;
    return this.inTenant(ctx, async (tx) => {
      // Held until this is saved, so someone being put out does not leave with a key made in the same moment.
      const [me] = await tx.select({ role: memberships.role }).from(memberships).where(eq(memberships.userId, ctx.userId)).for('share');
      if (!me) throw new ForbiddenException({ error: { code: 'forbidden', message: 'You are no longer in this workspace' } });
      assertCan(me.role as Role, 'api.manage');
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('api_keys:' || app_workspace_id()::text, 0))`);
      const [earlier] = await tx.select({ createdBy: apiKeys.createdBy }).from(apiKeys).where(eq(apiKeys.id, id));
      if (earlier?.createdBy === ctx.userId) {
        throw new ConflictException({ error: { code: 'already_made', message: 'An earlier try made this key, but its secret cannot be shown again. Revoke it, then make a new one.' } });
      }
      const live = await tx.select({ id: apiKeys.id }).from(apiKeys).where(isNull(apiKeys.revokedAt)).limit(MAX_LIVE);
      if (live.length >= MAX_LIVE) throw new ConflictException({ error: { code: 'too_many', message: `A workspace can have ${MAX_LIVE} live API keys. Revoke one first.` } });
      const made = await tx.insert(apiKeys).values({ id, workspaceId: ctx.workspaceId, name: input.name, prefix: secret.slice(0, 9), keyHash: hashOf(secret), scopes: input.scopes, createdBy: ctx.userId })
        .onConflictDoNothing({ target: apiKeys.id }).returning({ id: apiKeys.id });
      if (!made.length) throw idReused();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'api_key.created', meta, { type: 'api_key', id });
      return { key: await this.one(tx, id), secret };
    });
  }

  /** Stops the key at once. Revoking a revoked key changes nothing. */
  async revoke(ctx: AuthContext, id: string, meta: RequestMeta): Promise<{ key: ApiKey; calls: string[] }> {
    assertCan(ctx.role, 'api.manage');
    return this.inTenant(ctx, async (tx) => {
      const [done] = await tx.update(apiKeys).set({ revokedAt: sql`now()` }).where(and(eq(apiKeys.id, id), isNull(apiKeys.revokedAt))).returning({ id: apiKeys.id });
      if (done) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'api_key.revoked', meta, { type: 'api_key', id });
      return { key: await this.one(tx, id), calls: await callsOut(tx) };
    });
  }

  private read(tx: Tx) {
    // Through the membership: a person who has left is not named, and their key no longer works.
    return tx.select(columns).from(apiKeys).leftJoin(memberships, eq(memberships.userId, apiKeys.createdBy)).leftJoin(users, eq(users.id, memberships.userId)).$dynamic();
  }

  private async one(tx: Tx, id: string): Promise<ApiKey> {
    const [row] = await this.read(tx).where(eq(apiKeys.id, id));
    if (!row) throw new NotFoundException({ error: { code: 'not_found', message: 'API key not found' } });
    return toKey(row);
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}

const toKey = (r: { id: string; name: string; prefix: string; scopes: string[]; actsAs: string | null; createdAt: Date; lastUsedAt: Date | null; revokedAt: Date | null }): ApiKey => ({
  ...r, scopes: r.scopes as ApiScope[], createdAt: r.createdAt.toISOString(), lastUsedAt: r.lastUsedAt?.toISOString() ?? null, revokedAt: r.revokedAt?.toISOString() ?? null,
});
