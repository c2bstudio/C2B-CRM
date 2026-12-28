import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, GoneException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { hash } from '@node-rs/argon2';
import {
  and, asc, enterWorkspace, eq, invitations, isNull, memberships, newId, plainName, sql, users, workspaces, withoutTenant, withTenant, type Db, type Tx,
} from '@c2b/db';
import type { CreatedInvitation, Invitation, InvitationPreview, Member, Role } from '@c2b/schemas';
import { linkBelongs, webOrigin } from '../brand/host.js';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { ARGON, AuthService, pgCode, rows, sha256, type AuthContext, type IssuedSession, type RequestMeta } from '../auth/auth.service.js';
import { EmailService } from '../email/email.service.js';
import { assertCan, can } from '../permissions.js';
import { callsOut, callsOver } from '../public-api/calls-out.js';

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const forbidden = (message = 'Your role does not allow this') => new ForbiddenException({ error: { code: 'forbidden', message } });

@Injectable()
export class MembersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    private readonly auth: AuthService,
    private readonly email: EmailService,
  ) {}

  // Members -------------------------------------------------------------------

  async list(ctx: AuthContext): Promise<Member[]> {
    assertCan(ctx.role, 'members.read');
    return this.inTenant(ctx, async (tx) => {
      const list = await tx
        .select({
          userId: memberships.userId, role: memberships.role, joinedAt: memberships.createdAt,
          name: users.name, email: users.email, mfaEnabled: users.mfaEnabled,
          jobTitle: users.jobTitle, lastActiveAt: users.lastLoginAt,
        })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .orderBy(asc(memberships.createdAt));
      return list.map((m) => ({ ...m, joinedAt: m.joinedAt.toISOString(), lastActiveAt: m.lastActiveAt?.toISOString() ?? null }));
    });
  }

  /**
   * Owners and admins change roles; only owners grant or take away ownership.
   * The database refuses the same changes (row-level security) and keeps at
   * least one owner (trigger). Answers the webhook calls still out, as remove() does.
   */
  async changeRole(ctx: AuthContext, userId: string, role: Role, meta: RequestMeta): Promise<string[]> {
    assertCan(ctx.role, 'members.manage');
    return this.inTenant(ctx, async (tx) => {
      await this.lockMember(tx, userId);
      const current = await this.memberRole(tx, userId);
      if ((current === 'owner' || role === 'owner') && !can(ctx.role, 'members.grant_owner')) throw forbidden('Only an owner can change ownership');
      if (current === role) return callsOut(tx);
      let changed = 0;
      await this.ownerGuard(async () => {
        changed = (await tx.update(memberships).set({ role }).where(eq(memberships.userId, userId)).returning({ id: memberships.id })).length;
      });
      if (!changed) throw this.memberNotFound();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'member.role_changed', meta, { type: 'user', id: userId, diff: { from: current, to: role } });
      return callsOut(tx);
    });
  }

  /**
   * Turns off a teammate's two-factor sign-in and ends their sessions, for a
   * lost phone. The database decides who may (migration 0026): admins reset
   * members and viewers, owners anyone but themselves, and only if the caller
   * runs every workspace the person is in.
   */
  async resetMfa(ctx: AuthContext, userId: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'members.manage');
    await this.inTenant(ctx, async (tx) => {
      // The function takes its own locks, in the order the accept path uses.
      const [r] = rows<{ ok: boolean }>(await tx.execute(sql`select member_reset_mfa(${userId}) as ok`));
      if (!r?.ok) throw forbidden('You cannot reset this person\'s two-factor sign-in');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'member.mfa_reset', meta, { type: 'user', id: userId });
    });
  }

  /** Removes someone (owners and admins), or leaves the workspace (anyone, for themselves). */
  async remove(ctx: AuthContext, userId: string, meta: RequestMeta): Promise<string[]> {
    const self = userId === ctx.userId;
    if (!self) assertCan(ctx.role, 'members.manage');
    return this.inTenant(ctx, async (tx) => {
      // One membership change per person at a time (same lock as the database's
      // session move), so two "leave" requests cannot both pass the check below.
      await this.lockMember(tx, userId);
      const current = await this.memberRole(tx, userId);
      if (!self && current === 'owner' && !can(ctx.role, 'members.grant_owner')) throw forbidden('Only an owner can remove an owner');
      let removed = 0;
      await this.ownerGuard(async () => {
        removed = (await tx.delete(memberships).where(eq(memberships.userId, userId)).returning({ id: memberships.id })).length;
      });
      if (!removed) throw this.memberNotFound();
      // Leaving your last workspace would leave an account that cannot sign in;
      // throwing here rolls the delete back. (Someone removed by an admin can
      // rejoin by signing in from a new invitation.)
      if (self && (await this.auth.workspaceCount(tx)) === 0) {
        throw new BadRequestException({ error: { code: 'last_workspace', message: 'This is your only workspace, so you cannot leave it.' } });
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, self ? 'member.left' : 'member.removed', meta, { type: 'user', id: userId, diff: { role: current } });
      return callsOut(tx);
    });
  }

  // Invitations -------------------------------------------------------------

  async listInvitations(ctx: AuthContext): Promise<Invitation[]> {
    assertCan(ctx.role, 'invitations.manage');
    return this.inTenant(ctx, async (tx) => {
      const list = await tx
        .select({ id: invitations.id, email: invitations.email, role: invitations.role, invitedBy: users.name, expiresAt: invitations.expiresAt, createdAt: invitations.createdAt })
        .from(invitations)
        .leftJoin(users, eq(users.id, invitations.invitedBy))
        .where(and(isNull(invitations.acceptedAt), sql`${invitations.expiresAt} > now()`))
        .orderBy(asc(invitations.createdAt));
      return list.map((i) => ({ ...i, expiresAt: i.expiresAt.toISOString(), createdAt: i.createdAt.toISOString() }));
    });
  }

  /**
   * Creates (or replaces) a pending invitation. The link is returned once and
   * only its SHA-256 is stored. The token sits in the URL fragment (#), which
   * browsers never send to a server, so it stays out of every access log.
   */
  async invite(ctx: AuthContext, email: string, role: Exclude<Role, 'owner'>, meta: RequestMeta): Promise<CreatedInvitation> {
    assertCan(ctx.role, 'invitations.manage');
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    return this.inTenant(ctx, async (tx) => {
      // Held to the end: whoever is being put out right now leaves no invitation behind.
      const [me] = await tx.select({ role: memberships.role }).from(memberships).where(eq(memberships.userId, ctx.userId)).for('share');
      if (!me) throw this.memberNotFound();
      assertCan(me.role, 'invitations.manage');
      const already = await tx
        .select({ id: memberships.id })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(eq(users.email, email));
      if (already.length) throw new ConflictException({ error: { code: 'already_member', message: 'This person is already a member' } });
      // One after another for one address, so that neither replaces the other unseen.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('invitation:' || app_workspace_id()::text || ${email.toLowerCase()}, 0))`);
      await tx.delete(invitations).where(and(eq(invitations.email, email), isNull(invitations.acceptedAt)));
      const id = newId();
      const [created] = await tx
        .insert(invitations)
        .values({ id, workspaceId: ctx.workspaceId, email, role, tokenHash: sha256(token), invitedBy: ctx.userId, expiresAt })
        .returning({ createdAt: invitations.createdAt })
        .catch((err: unknown) => {
          // The database keeps the agency from replacing one the client has open.
          if (pgCode(err) !== 'C2B07') throw err;
          throw new ConflictException({ error: { code: 'already_invited', message: 'Someone who is not in your agency has invited this person already. Cancel that invitation first if yours should count.' } });
        });
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'member.invited', meta, { type: 'invitation', id, diff: { role } });
      const inviteUrl = `${await webOrigin(tx, this.config, ctx.workspaceId)}/invite#${token}`;
      const emailed = this.email.on && await this.email.queue(tx, ctx, {
        kind: 'invitation', to: email, aboutId: id, ...await this.invitationText(tx, ctx, inviteUrl),
      });
      return {
        invitation: { id, email, role, invitedBy: null, expiresAt: expiresAt.toISOString(), createdAt: created!.createdAt.toISOString() },
        inviteUrl, emailed,
      };
    });
  }

  private async invitationText(tx: Tx, ctx: AuthContext, url: string) {
    const [who] = await tx.select({ person: users.name, workspace: workspaces.name, brand: sql<string | null>`my_brand() ->> 'name'` }).from(users).innerJoin(workspaces, eq(workspaces.id, ctx.workspaceId)).where(eq(users.id, ctx.userId));
    // It goes out in our name, to an address anyone may type: a name must not turn into a link.
    const [person, workspace, brand] = [who!.person, who!.workspace, who!.brand ?? 'C2B CRM'].map(plainName) as [string, string, string];
    return {
      subject: `${person} invited you to ${workspace}`,
      content: {
        heading: `Join ${workspace}`, lines: [`${person} invited you to work together in ${workspace}${brand === workspace ? '' : ` on ${brand}`}.`],
        button: { label: 'Accept the invitation', url }, note: 'The link works once, for 7 days. If you did not expect this, you can ignore it.',
      },
    };
  }

  async revokeInvitation(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'invitations.manage');
    await this.inTenant(ctx, async (tx) => {
      const gone = await tx.delete(invitations).where(and(eq(invitations.id, id), isNull(invitations.acceptedAt))).returning({ id: invitations.id });
      if (!gone.length) throw new NotFoundException({ error: { code: 'not_found', message: 'Invitation not found' } });
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'invitation.revoked', meta, { type: 'invitation', id });
    });
  }

  /** What the invitation page shows: anyone holding the link may see it. */
  async preview(token: string, host: string | null): Promise<InvitationPreview> {
    const [p] = await withoutTenant(this.db, async (tx) =>
      !(await linkBelongs(tx, host, Buffer.from(sha256(token), 'hex'))) ? [] : rows<{ workspace_name: string; inviter_name: string | null; email: string; role: Role; expires_at: Date; account_exists: boolean }>(
        await tx.execute(sql`select * from auth_invitation_preview(${sha256(token)})`),
      ),
    );
    if (!p) throw this.expired();
    return {
      workspaceName: p.workspace_name, inviterName: p.inviter_name, email: p.email, role: p.role,
      expiresAt: new Date(p.expires_at).toISOString(), accountExists: p.account_exists,
    };
  }

  /** A signed-in user accepts; their session moves to the new workspace. */
  async accept(ctx: AuthContext, token: string, meta: RequestMeta): Promise<void> {
    // One transaction: joining, spending the invitation, moving the session and
    // the audit record all commit together, so a failure leaves the invitation usable.
    const { workspaceId, calls } = await withoutTenant(this.db, async (tx) => {
      const joined = await this.acceptIn(tx, token);
      if (!(await this.auth.moveSession(tx, ctx.sessionId, joined.workspaceId))) throw this.auth.invitationGone();
      await enterWorkspace(tx, joined.workspaceId);
      if (joined.status === 'joined') await this.auth.joinedAudit(tx, joined.workspaceId, ctx.userId, joined.role, meta);
      return { workspaceId: joined.workspaceId, calls: joined.status === 'already_member' ? await callsOut(tx) : [] };
    }, { actorId: ctx.userId });
    // The client may have invited them with less than the agency gave them, which stops their webhooks.
    await callsOver(this.db, { workspaceId, userId: ctx.userId }, calls);
  }

  /** Someone without an account: creates it with the invited email, joins and signs in, in one transaction. */
  async acceptAsNewUser(token: string, name: string, password: string, meta: RequestMeta): Promise<IssuedSession> {
    const preview = await this.preview(token, null);
    if (preview.accountExists) throw this.auth.emailTaken();
    const userId = newId();
    const passwordHash = await hash(password, ARGON);
    try {
      return await withoutTenant(this.db, async (tx) => {
        await tx.insert(users).values({ id: userId, email: preview.email, name, passwordHash });
        const joined = await this.acceptIn(tx, token);
        await enterWorkspace(tx, joined.workspaceId);
        await this.auth.joinedAudit(tx, joined.workspaceId, userId, joined.role, meta);
        return this.auth.issueSession(tx, userId, joined.workspaceId, meta);
      }, { actorId: userId });
    } catch (err) {
      if (pgCode(err) === '23505') throw this.auth.emailTaken();
      throw err;
    }
  }

  /** Accepts for the transaction's actor, or throws the matching error. */
  private async acceptIn(tx: Tx, token: string): Promise<{ status: string; workspaceId: string; role: Role }> {
    const r = await this.auth.acceptInvitation(tx, sha256(token));
    if (r.status === 'email_mismatch') throw this.auth.emailMismatch();
    if (!r.workspaceId || !r.role) throw this.auth.invitationGone();
    return { status: r.status, workspaceId: r.workspaceId, role: r.role };
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }

  private async memberRole(tx: Tx, userId: string): Promise<Role> {
    const [m] = await tx.select({ role: memberships.role }).from(memberships).where(eq(memberships.userId, userId));
    if (!m) throw this.memberNotFound();
    return m.role;
  }

  /** Waits for any other change to this person's memberships, until the transaction ends. */
  private async lockMember(tx: Tx, userId: string): Promise<void> {
    await tx.execute(sql`select member_lock(${userId})`);
  }

  private memberNotFound(): NotFoundException {
    return new NotFoundException({ error: { code: 'not_found', message: 'Member not found' } });
  }

  /** Turns the database's "keep an owner" refusal into a clear 400. */
  private async ownerGuard(work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (err) {
      if (pgCode(err) === 'C2B01') {
        throw new BadRequestException({ error: { code: 'last_owner', message: 'A workspace needs at least one owner. Make someone else an owner first.' } });
      }
      throw err;
    }
  }

  private expired(): GoneException {
    return this.auth.invitationGone();
  }
}
