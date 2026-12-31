import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, HttpException, Inject, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import QRCode from 'qrcode';
import { eq, mfaRecoveryCodes, newId, sql, users, withoutTenant, withTenant, type Db, type Tx } from '@c2b/db';
import type { MfaSetup } from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import {
  base32Encode, hashRecoveryCode, matchTotp, mfaStampOf, newRecoveryCodes, newTotpSecret, openSecret, otpauthUrl, sealSecret,
} from './totp.js';
import { PhoneCodesService } from './phone-codes.service.js';

interface MfaState { secret: Buffer | null; enabled: boolean; phone: string | null }

@Injectable()
export class MfaService {
  private readonly log = new Logger('MfaService');
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    private readonly auth: AuthService,
    private readonly codes: PhoneCodesService,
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
      await tx.update(users).set({ mfaEnabled: true }).where(eq(users.id, ctx.userId));
      const codes = await this.newCodes(tx, ctx.userId);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'auth.mfa_enabled', meta);
      return { recoveryCodes: codes };
    });
  }

  /** A code on WhatsApp to the number in use, or to `phone` to turn this on. Throws when none is on its way. */
  async sendCode(userId: string, phone?: string): Promise<void> {
    if (!this.codes.on) throw new BadRequestException({ error: { code: 'codes_off', message: 'Codes on WhatsApp are not set up on this server' } });
    switch (await this.codes.send(userId, phone ?? null)) {
      case 'sent': return;
      case 'wait': throw new HttpException({ error: { code: 'code_wait', message: 'A code is on its way. Wait a minute before you ask for another.' } }, 429);
      case 'limit': throw new HttpException({ error: { code: 'code_limit', message: 'That is a lot of codes. Try again in an hour, or use a recovery code if you have one.' } }, 429);
      case 'admin': throw new ForbiddenException({ error: { code: 'app_required', message: 'Owners and admins need an authenticator app' } });
      case 'on': throw new ConflictException({ error: { code: 'mfa_enabled', message: 'Two-factor sign-in is already on' } });
      case 'off': throw new BadRequestException({ error: { code: 'mfa_off', message: 'Codes on WhatsApp are not on' } });
      case 'failed': throw new BadGatewayException({ error: { code: 'whatsapp_failed', message: 'WhatsApp did not take the message. Check that the number is on WhatsApp, or try again shortly.' } });
    }
  }

  /** Another code for a half-finished sign-in, while its number is still the one in use. */
  async resend(userId: string, mfaStamp?: string): Promise<void> {
    const state = await withoutTenant(this.db, (tx) => this.state(tx), { actorId: userId });
    if (!state?.phone || mfaStamp !== this.codes.stamp(state.phone)) throw this.startAgain();
    await this.sendCode(userId);
  }

  /** Turns codes on WhatsApp on, with the code sent to the new number. */
  async enablePhone(ctx: AuthContext, code: string, meta: RequestMeta): Promise<{ recoveryCodes: string[] }> {
    return this.inTenant(ctx, async (tx) => {
      const [ok] = rows<{ ok: boolean }>(await tx.execute(sql`select auth_phone_on(${this.codes.hash(ctx.userId, code)}) as ok`));
      if (!ok?.ok) throw this.wrongCode(true);
      const codes = await this.newCodes(tx, ctx.userId);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'auth.mfa_enabled', meta);
      return { recoveryCodes: codes };
    });
  }

  /** Turning 2FA off needs a current code (or a recovery code), not just a session. */
  async disable(ctx: AuthContext, code: string, meta: RequestMeta): Promise<void> {
    await this.inTenant(ctx, async (tx) => {
      await this.lockUser(tx, ctx.userId);
      const state = await this.state(tx);
      if (!state?.enabled) throw new BadRequestException({ error: { code: 'mfa_off', message: 'Two-factor sign-in is not on' } });
      if (!(await this.checkCode(tx, ctx.userId, state, code))) throw this.wrongCode(!!state.phone);
      if (state.phone) await tx.execute(sql`select auth_phone_off()`);
      else await tx.update(users).set({ mfaEnabled: false, mfaSecret: null }).where(eq(users.id, ctx.userId));
      await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, ctx.userId));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'auth.mfa_disabled', meta);
    });
  }

  /**
   * Replaces the recovery codes. Only a 6-digit code proves it: if the
   * answer is lost, the phone still works to try again, whereas a
   * spent recovery code could leave the person with no usable code at all.
   */
  async regenerateRecoveryCodes(ctx: AuthContext, code: string, meta: RequestMeta): Promise<{ recoveryCodes: string[] }> {
    return this.inTenant(ctx, async (tx) => {
      await this.lockUser(tx, ctx.userId);
      const state = await this.state(tx);
      if (!state?.enabled) throw new BadRequestException({ error: { code: 'mfa_off', message: 'Two-factor sign-in is not on' } });
      if (!(await this.checkDigits(tx, ctx.userId, state, code))) throw this.wrongCode(!!state.phone);
      const codes = await this.newCodes(tx, ctx.userId);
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
  async verifySignIn(tx: Tx, userId: string, code: string, mfaStamp?: string): Promise<void> {
    const state = await this.state(tx);
    // 2FA was turned off, reset or set up anew since the challenge was issued: start sign-in again.
    // shortcut: challenges from before stamps existed (none outlive 5 minutes) carry no stamp and skip this check.
    const stamp = state?.phone ? this.codes.stamp(state.phone) : state?.secret ? mfaStampOf(state.secret) : null;
    if (!state?.enabled || !stamp || (mfaStamp !== undefined && mfaStamp !== stamp)) throw this.startAgain();
    if (!(await this.checkCode(tx, userId, state, code))) throw this.wrongCode(!!state.phone);
  }

  /** Ten new recovery codes in place of the old ones. */
  private async newCodes(tx: Tx, userId: string): Promise<string[]> {
    const codes = newRecoveryCodes();
    await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, userId));
    await tx.insert(mfaRecoveryCodes).values(codes.map((c) => ({ id: newId(), userId, codeHash: hashRecoveryCode(c) })));
    return codes;
  }

  private async lockUser(tx: Tx, userId: string): Promise<void> {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update');
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }

  /** The stored secret stays sealed until an authenticator code needs it: recovery codes never depend on the key. */
  private async state(tx: Tx): Promise<MfaState | undefined> {
    const [s] = rows<{ secret: Buffer | Uint8Array | null; enabled: boolean; phone: string | null }>(await tx.execute(sql`select secret, enabled, phone from auth_mfa_state()`));
    if (!s) return undefined;
    return { enabled: s.enabled, phone: s.phone, secret: s.secret ? Buffer.from(s.secret) : null };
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

  /** The 6 digits from WhatsApp or the authenticator app, whichever this person uses. */
  private async checkDigits(tx: Tx, userId: string, state: MfaState, code: string): Promise<boolean> {
    if (state.phone) return rows<{ ok: boolean }>(await tx.execute(sql`select auth_phone_code_use(${this.codes.hash(userId, code)}) as ok`))[0]?.ok === true;
    return !!state.secret && this.checkTotp(tx, state.secret, code);
  }

  private async checkCode(tx: Tx, userId: string, state: MfaState, code: string): Promise<boolean> {
    if (/^\d{6}$/.test(code)) return this.checkDigits(tx, userId, state, code);
    return rows<{ ok: boolean }>(await tx.execute(sql`select auth_mfa_use_recovery_code(${hashRecoveryCode(code)}) as ok`))[0]?.ok === true;
  }

  private startAgain(): UnauthorizedException {
    return new UnauthorizedException({ error: { code: 'challenge_expired', message: 'Sign-in timed out. Enter your password again.' } });
  }

  private wrongCode(phone = false): UnauthorizedException {
    return new UnauthorizedException({ error: { code: 'mfa_invalid', message: phone ? 'That code is not valid, or it ran out. Use the newest one, or ask for another.' : 'That code is not valid. Check the time on your phone and try again.' } });
  }
}
