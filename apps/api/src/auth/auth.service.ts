import { createHash, randomBytes } from 'node:crypto';
import { ConflictException, ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import {
  agencies, agencyMembers, auditLogs, eq, memberships, newId, sessions, sql, users, workspaces,
  withoutTenant, withTenant, type Db, type Tx,
} from '@c2b/db';
import type { Me, Role, SignInInput, SignUpInput } from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { signChallenge } from '../mfa/totp.js';

/** Idle sessions expire after 14 days; activity slides that window. */
export const SESSION_TTL = '14 days';
/** No session lives longer than this, however active: a stolen token has a hard end. */
export const SESSION_MAX_AGE = '90 days';
/** Expiry is extended at most once an hour, so reads do not write on every request. */
const REFRESH_AFTER = '1 hour';
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** OWASP-recommended argon2id settings: 19 MiB, 2 passes. Runs off the event loop. */
export const ARGON = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };
/** Verified against when the email is unknown, so timing does not reveal accounts. */
const DUMMY_HASH = hash('not-a-real-password', ARGON);

export interface RequestMeta { ip?: string; userAgent?: string }
export interface AuthContext { userId: string; workspaceId: string; role: Role; sessionId: string }
export interface IssuedSession { token: string; expiresAt: Date }

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export const pgCode = (err: unknown): string | undefined =>
  (err as { code?: string }).code ?? (err as { cause?: { code?: string } }).cause?.code;
/** Both drivers (node-postgres, PGlite) return { rows } from execute(). */
export const rows = <T>(result: unknown): T[] => (result as { rows: T[] }).rows;

function slugify(name: string, id: string): string {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return `${base || 'workspace'}-${id.slice(-6)}`;
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Creates the agency, its first workspace, the owner and a session in one transaction. */
  async signUp(input: SignUpInput, meta: RequestMeta): Promise<IssuedSession> {
    const userId = newId();
    const agencyId = newId();
    const workspaceId = newId();
    const passwordHash = await hash(input.password, ARGON);
    try {
      return await withTenant(this.db, { workspaceId, actorId: userId }, async (tx) => {
        await tx.insert(agencies).values({ id: agencyId, name: input.workspaceName });
        await tx.insert(users).values({ id: userId, email: input.email, name: input.name, passwordHash });
        // Order matters for row-level security: the founder joins the new
        // agency, which then allows creating a workspace in it and becoming
        // that workspace's first owner.
        await tx.insert(agencyMembers).values({ id: newId(), agencyId, userId, role: 'owner' });
        await tx.insert(workspaces).values({
          id: workspaceId, agencyId, name: input.workspaceName, slug: slugify(input.workspaceName, workspaceId),
        });
        await tx.insert(memberships).values({ id: newId(), workspaceId, userId, role: 'owner' });
        await this.audit(tx, workspaceId, userId, 'auth.sign_up', meta);
        return this.issueSession(tx, userId, workspaceId, meta);
      });
    } catch (err) {
      if (pgCode(err) === '23505') throw this.emailTaken();
      throw err;
    }
  }

  /** Step one. Users with two-factor sign-in get a challenge instead of a session. */
  async signIn(input: SignInInput, meta: RequestMeta): Promise<{ session: IssuedSession } | { challenge: string }> {
    const [user] = await withoutTenant(this.db, async (tx) =>
      rows<{ id: string; password_hash: string | null; mfa_enabled: boolean }>(
        await tx.execute(sql`select id, password_hash, mfa_enabled from auth_find_user(${input.email})`),
      ),
    );
    const ok = await verify(user?.password_hash ?? (await DUMMY_HASH), input.password);
    if (!user || !user.password_hash || !ok) throw this.invalid();
    if (user.mfa_enabled) return { challenge: signChallenge(user.id, this.config.SESSION_SECRET) };
    return { session: await this.completeSignIn(user.id, meta) };
  }

  /** Issues the session once every factor has passed. */
  async completeSignIn(userId: string, meta: RequestMeta): Promise<IssuedSession> {
    const target = await this.firstWorkspace(userId);
    if (!target) throw this.invalid();
    return withTenant(this.db, { workspaceId: target, actorId: userId }, async (tx) => {
      await tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, userId));
      await this.audit(tx, target, userId, 'auth.sign_in', meta);
      return this.issueSession(tx, userId, target, meta);
    });
  }

  async signOut(token: string): Promise<void> {
    await withoutTenant(this.db, (tx) => tx.execute(sql`select auth_end_session(${sha256(token)})`));
  }

  /**
   * Resolves a cookie or bearer token in one database round trip. Returns
   * nothing (401) for expired sessions, sessions past their absolute lifetime,
   * deleted users, removed members and deleted workspaces.
   */
  async resolve(token: string): Promise<AuthContext> {
    const id = sha256(token);
    const [row] = await withoutTenant(this.db, async (tx) =>
      rows<{ user_id: string; workspace_id: string; role: Role }>(
        await tx.execute(sql`select * from auth_session(${id}, ${REFRESH_AFTER}::interval, ${SESSION_TTL}::interval, ${SESSION_MAX_AGE}::interval)`),
      ),
    );
    if (!row) throw this.invalid('Session expired. Please sign in again.');
    return { userId: row.user_id, workspaceId: row.workspace_id, role: row.role, sessionId: id };
  }

  async me(auth: AuthContext): Promise<Me> {
    return withTenant(this.db, { workspaceId: auth.workspaceId, actorId: auth.userId }, async (tx) => {
      // Row-level security already limits workspaces to the current one.
      const [row] = await tx
        .select({
          user: { id: users.id, email: users.email, name: users.name },
          workspace: { id: workspaces.id, name: workspaces.name, slug: workspaces.slug },
          mfaEnabled: users.mfaEnabled,
        })
        .from(users)
        .innerJoin(workspaces, sql`true`)
        .where(eq(users.id, auth.userId));
      if (!row) throw this.invalid();
      const list = rows<{ workspace_id: string; name: string; role: Role }>(
        await tx.execute(sql`select workspace_id, name, role from auth_user_workspaces()`),
      );
      return {
        user: row.user,
        workspace: row.workspace,
        role: auth.role,
        mfaEnabled: row.mfaEnabled,
        mfaSetupRequired: !row.mfaEnabled && (auth.role === 'owner' || auth.role === 'admin'),
        workspaces: list.map((w) => ({ id: w.workspace_id, name: w.name, role: w.role })),
      };
    });
  }

  /** Moves the current session to another workspace the user belongs to. */
  async switchWorkspace(auth: AuthContext, workspaceId: string, meta: RequestMeta): Promise<void> {
    const moved = await withoutTenant(
      this.db,
      async (tx) => rows<{ ok: boolean }>(await tx.execute(sql`select auth_switch_workspace(${auth.sessionId}, ${workspaceId}) as ok`))[0]?.ok,
      { actorId: auth.userId },
    );
    if (!moved) throw new ForbiddenException({ error: { code: 'forbidden', message: 'You are not a member of that workspace' } });
    await withTenant(this.db, { workspaceId, actorId: auth.userId }, (tx) => this.audit(tx, workspaceId, auth.userId, 'auth.switch_workspace', meta));
  }

  async issueSession(tx: Tx, userId: string, workspaceId: string, meta: RequestMeta): Promise<IssuedSession> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await tx.insert(sessions).values({
      id: sha256(token), userId, workspaceId, expiresAt, ip: meta.ip ?? null, userAgent: meta.userAgent?.slice(0, 400) ?? null,
    });
    return { token, expiresAt };
  }

  /** Appends to the audit log; `entity` defaults to the acting user. */
  async audit(tx: Tx, workspaceId: string, actorId: string, action: string, meta: RequestMeta,
    entity?: { type: string; id: string | null; diff?: unknown }): Promise<void> {
    await tx.insert(auditLogs).values({
      id: newId(), workspaceId, actorType: 'user', actorId, action,
      entityType: entity?.type ?? 'user', entityId: entity ? entity.id : actorId, diff: entity?.diff ?? null, ip: meta.ip ?? null,
    });
  }

  private async firstWorkspace(userId: string): Promise<string | undefined> {
    const [first] = await withoutTenant(
      this.db,
      async (tx) => rows<{ workspace_id: string }>(await tx.execute(sql`select workspace_id from auth_user_workspaces() limit 1`)),
      { actorId: userId },
    );
    return first?.workspace_id;
  }

  emailTaken(): ConflictException {
    return new ConflictException({ error: { code: 'email_taken', message: 'An account with this email already exists' } });
  }

  invalid(message = 'Email or password is incorrect'): UnauthorizedException {
    return new UnauthorizedException({ error: { code: 'unauthorized', message } });
  }
}
