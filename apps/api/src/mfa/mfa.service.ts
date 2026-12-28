import { BadRequestException, ConflictException, Inject, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import QRCode from 'qrcode';
import { eq, mfaRecoveryCodes, newId, sql, users, withTenant, type Db, type Tx } from '@c2b/db';
import type { MfaSetup } from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import {
  base32Encode, hashRecoveryCode, matchTotp, mfaStampOf, newRecoveryCodes, newTotpSecret, openSecret, otpauthUrl, sealSecret,
} from './totp.js';

@Injectable()
export class MfaService {
  private readonly log = new Logger('MfaService');
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    private readonly auth: AuthService,
  ) {}

  /** Step 1 of turning 2FA on: a new secret, stored encrypted but not yet active. */
  async setup(ctx: AuthContext): Promise<MfaSetup> {
    return this.inTenant(ctx, async (tx) => {
      // Row lock: setup and enable for one user run one at a time, so enable
      // never activates a secret other than the one its code was checked against.
      const [u] = await tx.select({ email: users.email, enabled: users.mfaEnabled }).from(users).where(eq(users.id, ctx.userId)).for('no key update');
      if (!u) throw this.auth.invalid();
      if (u.enabled) throw new ConflictException({ error: { code: 'mfa_enabled', message: 'Two-factor sign-in is already on' } });
      const secret = newTotpSecret();
      // Also resets the replay step, so a quick re-enrolment's first code works.
      const [ok] = rows<{ ok: boolean }>(await tx.execute(sql`select auth_mfa_install_secret(${sealSecret(secret, this.config.MFA_ENCRYPTION_KEY)}) as ok`));
      if (!ok?.ok) throw new ConflictException({ error: { code: 'mfa_enabled', message: 'Two-factor sign-in is already on' } });
      const [by] = rows<{ name: string | null }>(await tx.execute(sql`select my_brand() ->> 'name' as name`));
      const url = otpauthUrl(secret, u.email, by?.name ?? undefined);
      return { otpauthUrl: url, qrSvg: await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }), secret: base32Encode(secret) };
    });
  }

  /** Step 2: the first valid code turns 2FA on. Returns recovery codes, shown once. */
  async enable(ctx: AuthContext, code: string, meta: RequestMeta): Promise<{ recoveryCodes: string[] }> {
    return this.inTenant(ctx, async (tx) => {
      await this.lockUser(tx, ctx.userId);
      const state = await this.state(tx);
      if (state?.enabled) throw new ConflictException({ error: { code: 'mfa_enabled', message: 'Two-factor sign-in is already on' } });
      if (!state?.secret) throw new BadRequestException({ error: { code: 'mfa_not_started', message: 'Start two-factor setup first' } });
      if (!(await this.checkTotp(tx, state.secret, code))) throw this.wrongCode();
      const codes = newRecoveryCodes();
      await tx.update(users).set({ mfaEnabled: true }).where(eq(users.id, ctx.userId));
      await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, ctx.userId));
      await tx.insert(mfaRecoveryCodes).values(codes.map((c) => ({ id: newId(), userId: ctx.userId, codeHash: hashRecoveryCode(c) })));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'auth.mfa_enabled', meta);
      return { recoveryCodes: codes };
    });
  }

  /** Turning 2FA off needs a current code (or a recovery code), not just a session. */
  async disable(ctx: AuthContext, code: string, meta: RequestMeta): Promise<void> {
    await this.inTenant(ctx, async (tx) => {
      await this.lockUser(tx, ctx.userId);
      const state = await this.state(tx);
      if (!state?.enabled || !state.secret) throw new BadRequestException({ error: { code: 'mfa_off', message: 'Two-factor sign-in is not on' } });
      if (!(await this.checkCode(tx, state.secret, code))) throw this.wrongCode();
      await tx.update(users).set({ mfaEnabled: false, mfaSecret: null }).where(eq(users.id, ctx.userId));
      await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, ctx.userId));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'auth.mfa_disabled', meta);
    });
  }

  /**
   * Replaces the recovery codes. Only an authenticator code proves it: if the
   * answer is lost, the authenticator still works to try again, whereas a
   * spent recovery code could leave the person with no usable code at all.
   */
  async regenerateRecoveryCodes(ctx: AuthContext, code: string, meta: RequestMeta): Promise<{ recoveryCodes: string[] }> {
    return this.inTenant(ctx, async (tx) => {
      await this.lockUser(tx, ctx.userId);
      const state = await this.state(tx);
      if (!state?.enabled || !state.secret) throw new BadRequestException({ error: { code: 'mfa_off', message: 'Two-factor sign-in is not on' } });
      if (!(await this.checkTotp(tx, state.secret, code))) throw this.wrongCode();
      const codes = newRecoveryCodes();
      await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, ctx.userId));
      await tx.insert(mfaRecoveryCodes).values(codes.map((c) => ({ id: newId(), userId: ctx.userId, codeHash: hashRecoveryCode(c) })));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'auth.mfa_recovery_regenerated', meta);
      return { recoveryCodes: codes };
    });
  }

  /**
   * Sign-in step two, inside the sign-in transaction (actor set to the user
   * who passed the password check). Throws on a wrong code. A recovery code
   * or time step is spent only if the session is then created: both commit
   * together or not at all.
   */
  async verifySignIn(tx: Tx, code: string, mfaStamp?: string): Promise<void> {
    const state = await this.state(tx);
    // 2FA was turned off, reset or set up anew since the challenge was issued: start sign-in again.
    // shortcut: challenges from before stamps existed (none outlive 5 minutes) carry no stamp and skip this check.
    if (!state?.enabled || !state.secret || (mfaStamp !== undefined && mfaStamp !== mfaStampOf(state.secret))) {
      throw new UnauthorizedException({ error: { code: 'challenge_expired', message: 'Sign-in timed out. Enter your password again.' } });
    }
    if (!(await this.checkCode(tx, state.secret, code))) throw this.wrongCode();
  }

  private async lockUser(tx: Tx, userId: string): Promise<void> {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update');
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }

  /** The stored secret stays sealed until an authenticator code needs it: recovery codes never depend on the key. */
  private async state(tx: Tx): Promise<{ secret: Buffer | null; enabled: boolean } | undefined> {
    const [s] = rows<{ secret: Buffer | Uint8Array | null; enabled: boolean }>(await tx.execute(sql`select secret, enabled from auth_mfa_state()`));
    if (!s) return undefined;
    return { enabled: s.enabled, secret: s.secret ? Buffer.from(s.secret) : null };
  }

  /** Fails closed (the code is refused) if the key cannot open the secret, and says so in the log. */
  private unseal(sealed: Buffer): Buffer | null {
    try {
      return openSecret(sealed, this.config.MFA_ENCRYPTION_KEY);
    } catch {
      this.log.error('MFA_ENCRYPTION_KEY cannot open a stored TOTP secret; authenticator codes are refused, recovery codes still work');
      return null;
    }
  }

  /** A TOTP code, accepted once: the time step is recorded so the same code cannot be replayed. */
  private async checkTotp(tx: Tx, sealed: Buffer, code: string): Promise<boolean> {
    if (!/^\d{6}$/.test(code)) return false;
    const secret = this.unseal(sealed);
    if (!secret) return false;
    const step = matchTotp(secret, code);
    if (step === null) return false;
    return rows<{ ok: boolean }>(await tx.execute(sql`select auth_mfa_consume_step(${step}) as ok`))[0]?.ok === true;
  }

  private async checkCode(tx: Tx, sealed: Buffer, code: string): Promise<boolean> {
    if (/^\d{6}$/.test(code)) return this.checkTotp(tx, sealed, code);
    return rows<{ ok: boolean }>(await tx.execute(sql`select auth_mfa_use_recovery_code(${hashRecoveryCode(code)}) as ok`))[0]?.ok === true;
  }

  private wrongCode(): UnauthorizedException {
    return new UnauthorizedException({ error: { code: 'mfa_invalid', message: 'That code is not valid. Check the time on your phone and try again.' } });
  }
}
