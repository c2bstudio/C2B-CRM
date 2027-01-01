import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, GoneException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import {
  agencies, agencyMembers, auditLogs, enterWorkspace, eq, memberships, newId, sessions, sql, users, workspaces,
  withoutTenant, withTenant, type Db, type EmailContent, type Tx,
} from '@c2b/db';
import type { InviteOutcome, Me, Role, SignInInput, SignUpInput, VerifyEmailSent } from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { botCheck } from '../bot-check.js';
import { mfaStampOf, signChallenge } from '../mfa/totp.js';
import { callsOut, callsOver } from '../public-api/calls-out.js';
import { PhoneCodesService } from '../mfa/phone-codes.service.js';
import { isDisposable } from './disposable.js';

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

export interface RequestMeta { ip?: string; userAgent?: string; apiKeyId?: string }
/** `scopes` is there when an API key acts for the user, not the user in person. */
export interface AuthContext { userId: string; workspaceId: string; role: Role; sessionId: string; scopes?: readonly string[]; keyId?: string }
export interface IssuedSession { token: string; expiresAt: Date; invite?: InviteOutcome }
/** Password-only sign-in found 2FA turned on under the lock; signIn answers with a challenge. */
class SecondFactorNowRequired extends Error {}

export interface AcceptedInvite { status: InviteOutcome; workspaceId?: string; role?: Role }
export interface SignInOptions {
  /** SHA-256 of an invitation token to accept once every factor has passed. */
  inviteHash?: string;
  /** The second factor, checked inside the sign-in transaction; throws if wrong. */
  verify?: (tx: Tx) => Promise<void>;
}

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export const pgCode = (err: unknown): string | undefined =>
  (err as { code?: string }).code ?? (err as { cause?: { code?: string } }).cause?.code;
/** The constraint a Postgres error names (unique or foreign key), from either driver. */
export const pgConstraint = (err: unknown): string | undefined =>
  (err as { constraint?: string }).constraint ?? (err as { cause?: { constraint?: string } }).cause?.constraint;
/** Both drivers (node-postgres, PGlite) return { rows } from execute(). */
export const rows = <T>(result: unknown): T[] => (result as { rows: T[] }).rows;

export function slugify(name: string, id: string): string {
  const base = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  return `${base || 'workspace'}-${id.slice(-6)}`;
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    private readonly codes: PhoneCodesService,
  ) {}

  /** Tests answer for the web app. */
  fetcher: typeof fetch = (...args) => fetch(...args);

  /** Creates the agency, its first workspace, the owner and a session in one transaction. */
  async signUp(input: SignUpInput, meta: RequestMeta): Promise<IssuedSession> {
    if (isDisposable(input.email)) throw new BadRequestException({ error: { code: 'disposable_email', message: 'Temporary mailboxes do not work here. Use the address you read every day.' } });
    await botCheck(this.config, input.turnstile, meta.ip, 'refuse');
    const userId = newId();
    const agencyId = newId();
    const workspaceId = newId();
    const [passwordHash, confirms] = await Promise.all([hash(input.password, ARGON), this.canConfirm()]);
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
        if (input.ref) await tx.execute(sql`select partner_came_by(${input.ref})`);
        await this.audit(tx, workspaceId, userId, 'auth.sign_up', meta);
        // The trial starts once the address is confirmed; without email, or a page for its link, there is nothing to confirm it with.
        if (confirms) await this.queueVerification(tx);
        else await tx.execute(sql`select trial_begin()`);
        return this.issueSession(tx, userId, workspaceId, meta);
      });
    } catch (err) {
      if (pgCode(err) === '23505') throw this.emailTaken();
      throw err;
    }
  }

  /** Step one. Users with two-factor sign-in get a challenge instead of a session. */
  async signIn(input: SignInInput, meta: RequestMeta): Promise<{ session: IssuedSession } | { challenge: string; whatsapp?: { to: string; sent: boolean } }> {
    const [user] = await withoutTenant(this.db, async (tx) =>
      rows<{ id: string; password_hash: string | null; mfa_enabled: boolean }>(
        await tx.execute(sql`select id, password_hash, mfa_enabled from auth_find_user(${input.email})`),
      ),
    );
    const ok = await verify(user?.password_hash ?? (await DUMMY_HASH), input.password);
    if (!user || !user.password_hash || !ok) throw this.invalid();
    const inviteHash = input.invite ? sha256(input.invite) : undefined;
    const passwordStamp = this.passwordStamp(user.password_hash);
    const challenge = async () => {
      // Ties the challenge to this 2FA setup: after a reset or a new setup it is refused.
      const [mfa] = await withoutTenant(this.db, async (tx) =>
        rows<{ secret: Buffer | Uint8Array | null; phone: string | null; phone_setup: string | null }>(await tx.execute(sql`select secret, phone, phone_setup from auth_mfa_state()`)), { actorId: user.id });
      if (mfa?.phone) {
        const outcome = await this.codes.send(user.id);
        return {
          // As long as the code lasts: a message can take a while.
          challenge: signChallenge({ userId: user.id, invite: inviteHash, passwordStamp, mfaStamp: this.codes.stamp(mfa.phone_setup!) }, this.config.SESSION_SECRET, 10 * 60_000),
          whatsapp: { to: mfa.phone.slice(-4), sent: outcome === 'sent' || outcome === 'wait' },
        };
      }
      // No secret (2FA turned off in between): a stamp no setup can match.
      const mfaStamp = mfa?.secret ? mfaStampOf(mfa.secret) : 'none';
      return { challenge: signChallenge({ userId: user.id, invite: inviteHash, passwordStamp, mfaStamp }, this.config.SESSION_SECRET) };
    };
    if (user.mfa_enabled) return challenge();
    try {
      return { session: await this.completeSignIn(user.id, passwordStamp, meta, { inviteHash }) };
    } catch (err) {
      // 2FA was turned on between the password check and the session.
      if (err instanceof SecondFactorNowRequired) return await challenge();
      throw err;
    }
  }

  /**
   * Issues the session once every factor has passed, in one transaction with
   * the second-factor check, the invitation (if any) and the audit records:
   * a failure anywhere spends no recovery code and no invitation.
   * With an invitation the session opens in that workspace.
   * `passwordStamp` names the stored hash the password was checked against;
   * if the password changed since, no session is issued.
   */
  async completeSignIn(userId: string, passwordStamp: string, meta: RequestMeta, opts: SignInOptions = {}): Promise<IssuedSession> {
    const { session, target, calls } = await withoutTenant(this.db, async (tx) => {
      // Row lock held until the session is issued: sign-in serializes with
      // 2FA setup, turn-on and turn-off (MfaService takes the same lock) and
      // with password changes (ProfileService), so the check below is current.
      // NO KEY UPDATE, not UPDATE: inserts that reference this user (a
      // membership from an invitation accepted in another tab) still proceed.
      await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update');
      const [current] = rows<{ hash: string | null }>(await tx.execute(sql`select auth_my_password_hash() as hash`));
      if (!current?.hash || !this.samePassword(current.hash, passwordStamp)) {
        throw new UnauthorizedException({ error: { code: 'password_changed', message: 'Your password was just changed. Sign in with the new one.' } });
      }
      if (opts.verify) await opts.verify(tx);
      else if (rows<{ enabled: boolean }>(await tx.execute(sql`select enabled from auth_mfa_state()`))[0]?.enabled) {
        throw new SecondFactorNowRequired();
      }
      const accepted = opts.inviteHash ? await this.acceptInvitation(tx, opts.inviteHash) : undefined;
      // Wait for any membership removal in progress, then pick the workspace
      // with a fresh read: a session is never created after its membership's
      // removal has already cleared that workspace's sessions.
      await tx.execute(sql`select member_lock(${userId})`);
      const target = accepted?.workspaceId ?? (await this.firstWorkspace(tx));
      if (!target) {
        throw new ForbiddenException({ error: { code: 'no_workspace', message: 'Your account is not in any workspace. Open an invitation link to join one.' } });
      }
      await enterWorkspace(tx, target);
      if (accepted?.status === 'joined') await this.joinedAudit(tx, target, userId, accepted.role!, meta);
      await this.audit(tx, target, userId, 'auth.sign_in', meta);
      const session = await this.issueSession(tx, userId, target, meta);
      return { target, calls: accepted?.status === 'already_member' ? await callsOut(tx) : [], session: accepted ? { ...session, invite: accepted.status } : session };
    }, { actorId: userId });
    // The client may have invited them with less than the agency gave them, which stops their webhooks.
    await callsOver(this.db, { workspaceId: target, userId }, calls);
    return session;
  }

  /**
   * Names a stored password hash without revealing it (it travels inside
   * two-factor challenges). Every new hash has a fresh salt, so any password
   * change gives a different stamp.
   */
  private passwordStamp(passwordHash: string): string {
    return createHmac('sha256', this.config.SESSION_SECRET).update(`pw.${passwordHash}`).digest('base64url');
  }

  private samePassword(passwordHash: string, stamp: string): boolean {
    const a = Buffer.from(this.passwordStamp(passwordHash));
    const b = Buffer.from(stamp);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * Accepts an invitation for the transaction's actor. Never throws for a bad
   * invitation: callers decide. Joining, and spending the invitation, commit
   * with the caller's transaction.
   */
  async acceptInvitation(tx: Tx, tokenHash: string): Promise<AcceptedInvite> {
    // The person before the invitation, as when someone is put out, or each could wait for the other.
    await tx.execute(sql`select id from users where id = app_actor_id() for no key update`);
    await tx.execute(sql`select member_lock(app_actor_id())`);
    const [r] = rows<{ status: InviteOutcome; workspace_id: string | null; role: Role | null }>(
      await tx.execute(sql`select * from auth_accept_invitation(${tokenHash}, ${newId()})`),
    );
    if (!r?.workspace_id || !r.role) return { status: r?.status === 'email_mismatch' ? 'email_mismatch' : 'invalid' };
    return { status: r.status, workspaceId: r.workspace_id, role: r.role };
  }

  joinedAudit(tx: Tx, workspaceId: string, userId: string, role: Role, meta: RequestMeta): Promise<void> {
    return this.audit(tx, workspaceId, userId, 'member.joined', meta, { type: 'user', id: userId, diff: { role } });
  }

  /** Moves a session inside the caller's transaction; false if the user is not a member there. */
  async moveSession(tx: Tx, sessionId: string, workspaceId: string): Promise<boolean> {
    const [r] = rows<{ ok: boolean }>(await tx.execute(sql`select auth_switch_workspace(${sessionId}, ${workspaceId}) as ok`));
    return r?.ok === true;
  }

  /** How many workspaces the transaction's actor belongs to. */
  async workspaceCount(tx: Tx): Promise<number> {
    const [r] = rows<{ n: number | string }>(await tx.execute(sql`select count(*) as n from auth_user_workspaces()`));
    return Number(r?.n ?? 0);
  }

  invitationGone(): GoneException {
    return new GoneException({ error: { code: 'invitation_invalid', message: 'This invitation has expired or was already used. Ask for a new one.' } });
  }

  emailMismatch(): ForbiddenException {
    return new ForbiddenException({ error: { code: 'email_mismatch', message: 'This invitation was sent to a different email. Sign in with that email to accept it.' } });
  }

  // Account mail does not name the app in its text: who it is from is settled when it goes out, and stands at its top.
  /** The answer never says whether the address has an account. */
  async forgotPassword(email: string): Promise<void> {
    if (!this.config.EMAIL_FROM) throw new ConflictException({ error: { code: 'email_off', message: 'Email is not set up here. Ask an owner of your workspace for help.' } });
    const token = randomBytes(32).toString('base64url');
    const [{ by }] = await withoutTenant(this.db, async (tx) => rows<{ by: { name: string; host: string | null } | null }>(await tx.execute(sql`select person_brand(${email}::citext) as by`))) as [{ by: { name: string; host: string | null } | null }];
    const content: EmailContent = {
      heading: 'Choose a new password', lines: ['Someone, we hope you, asked for a new password for your account.'],
      button: { label: 'Choose a password', url: `${by?.host ? `https://${by.host}` : this.config.WEB_ORIGIN}/reset-password#${token}` },
      ...(!by && { ours: true }),
      note: 'The link works once, for 30 minutes. If it was not you, ignore this email: your password stays as it is.',
    };
    await withoutTenant(this.db, (tx) => tx.execute(sql`select auth_forgot_password(${email}::citext, ${sha256(token)}, ${newId()}::uuid, ${newId()}::uuid, 'Choose a new password', ${JSON.stringify(content)}::jsonb)`));
  }

  /**
   * Whether a link to confirm an address can be opened. The API is deployed before the web app, and nobody is held to a page that is not there yet.
   * Only a plain "not found" says so; without an answer the page counts as there.
   */
  private async canConfirm(): Promise<boolean> {
    if (!this.config.EMAIL_FROM) return false;
    const said = await this.fetcher(`${this.config.WEB_ORIGIN}/verify-email`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(2000) }).catch(() => null);
    return said?.status !== 404;
  }

  sendVerification(ctx: AuthContext): Promise<VerifyEmailSent> {
    if (!this.config.EMAIL_FROM) throw new ConflictException({ error: { code: 'email_off', message: 'Email is not set up here, so there is nothing to confirm.' } });
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, (tx) => this.queueVerification(tx));
  }

  private async queueVerification(tx: Tx): Promise<VerifyEmailSent> {
    const token = randomBytes(32).toString('base64url');
    // As with a new password: another agency they also work with does not get this link.
    const [w] = rows<{ name: string | null; host: string | null }>(await tx.execute(sql`select b.by ->> 'name' as name, b.by ->> 'host' as host from users u, person_brand(u.email) b(by) where u.id = app_actor_id()`));
    const content: EmailContent = {
      heading: 'Confirm your email address', lines: [`Confirm this address to start your trial and to write to clients from your workspace.`],
      button: { label: 'Confirm my email', url: `${w?.host ? `https://${w.host}` : this.config.WEB_ORIGIN}/verify-email#${token}` },
      ...(!w?.name && { ours: true }),
      note: 'The link works for one hour; the app can send you a new one. If you did not sign up, ignore this email.',
    };
    const [r] = rows<VerifyEmailSent>(await tx.execute(sql`select verify_email_start(${sha256(token)}, ${newId()}::uuid, ${newId()}::uuid, 'Confirm your email address', ${JSON.stringify(content)}::jsonb) as status`));
    return { status: r!.status };
  }

  async verifyEmail(token: string, meta: RequestMeta): Promise<void> {
    const [done] = await withoutTenant(this.db, async (tx) => rows<{ ok: boolean }>(await tx.execute(sql`select verify_email(${sha256(token)}, ${meta.ip ?? null}::inet) as ok`)));
    if (!done?.ok) throw new GoneException({ error: { code: 'link_closed', message: 'This link has expired or was already used. The app can send you a new one.' } });
  }

  /** Sets the password a link is for and ends every session. Signing in again keeps two-factor in place. */
  async resetPassword(token: string, password: string, meta: RequestMeta): Promise<void> {
    const gone = () => new GoneException({ error: { code: 'link_closed', message: 'This link has expired or was already used. Ask for a new one.' } });
    const tokenHash = sha256(token);
    const [open] = await withoutTenant(this.db, async (tx) => rows<{ ok: boolean }>(await tx.execute(sql`select auth_reset_open(${tokenHash}) as ok`)));
    if (!open?.ok) throw gone(); // before the slow hash, so made-up links cost little
    const passwordHash = await hash(password, ARGON);
    const [done] = await withoutTenant(this.db, async (tx) => rows<{ ok: boolean }>(await tx.execute(sql`select auth_reset_password(${tokenHash}, ${passwordHash}, ${meta.ip ?? null}::inet) as ok`)));
    if (!done?.ok) throw gone();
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
          mfaPhone: sql<string | null>`(select right(phone, 4) from auth_mfa_state())`,
          needsApp: sql<boolean>`auth_needs_app()`,
          emailVerifiedAt: users.emailVerifiedAt,
          mustConfirm: users.mustConfirm,
          operator: sql<boolean>`is_operator()`,
          agency: sql<boolean>`my_agency() is not null`,
          brand: sql<Me['brand']>`my_brand() || jsonb_build_object('logo', my_brand() ->> 'logo' is not null)`,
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
        operator: row.operator,
        agency: row.agency,
        brand: row.brand,
        mfaEnabled: row.mfaEnabled,
        mfaPhone: row.mfaPhone,
        mfaSetupRequired: (!row.mfaEnabled || row.mfaPhone !== null) && (auth.role === 'owner' || auth.role === 'admin'),
        needsApp: row.needsApp,
        confirmEmail: !!this.config.EMAIL_FROM && row.mustConfirm && !row.emailVerifiedAt && auth.role === 'owner',
        workspaces: list.map((w) => ({ id: w.workspace_id, name: w.name, role: w.role })),
      };
    });
  }

  /** Moves the current session to another workspace the user belongs to. */
  async switchWorkspace(auth: AuthContext, workspaceId: string, meta: RequestMeta): Promise<void> {
    await withoutTenant(this.db, async (tx) => {
      if (!(await this.moveSession(tx, auth.sessionId, workspaceId))) {
        throw new ForbiddenException({ error: { code: 'forbidden', message: 'You are not a member of that workspace' } });
      }
      await enterWorkspace(tx, workspaceId);
      await this.audit(tx, workspaceId, auth.userId, 'auth.switch_workspace', meta);
    }, { actorId: auth.userId });
  }

  async issueSession(tx: Tx, userId: string, workspaceId: string, meta: RequestMeta): Promise<IssuedSession> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await tx.insert(sessions).values({
      id: sha256(token), userId, workspaceId, expiresAt, ip: meta.ip ?? null, userAgent: meta.userAgent?.slice(0, 400) ?? null,
    });
    // Every way in (sign-up, sign-in, joining by invitation) counts as being active.
    await tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, userId));
    return { token, expiresAt };
  }

  /** Appends to the audit log; `entity` defaults to the acting user. */
  async audit(tx: Tx, workspaceId: string, actorId: string, action: string, meta: RequestMeta,
    entity?: { type: string; id: string | null; diff?: unknown }): Promise<void> {
    await tx.insert(auditLogs).values({
      id: newId(), workspaceId, action,
      ...(meta.apiKeyId ? { actorType: 'api_key' as const, actorId: meta.apiKeyId } : { actorType: 'user' as const, actorId }),
      entityType: entity?.type ?? 'user', entityId: entity ? entity.id : actorId, diff: entity?.diff ?? null, ip: meta.ip ?? null,
    });
  }

  private async firstWorkspace(tx: Tx): Promise<string | undefined> {
    const [first] = rows<{ workspace_id: string }>(await tx.execute(sql`select workspace_id from auth_user_workspaces() limit 1`));
    return first?.workspace_id;
  }

  emailTaken(): ConflictException {
    return new ConflictException({ error: { code: 'email_taken', message: 'An account with this email already exists' } });
  }

  invalid(message = 'Email or password is incorrect'): UnauthorizedException {
    return new UnauthorizedException({ error: { code: 'unauthorized', message } });
  }
}
