import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { mfaCodeInput, mfaPhoneInput, type MfaCodeInput, type MfaPhoneInput, type MfaSetup } from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import { clientIp } from '../client-ip.js';
import type { AuthContext } from '../auth/auth.service.js';
import { clearMfaLimit, limitCodeSends, limitMfa } from '../auth/rate-limit.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { MfaService } from './mfa.service.js';

/** Turning two-factor sign-in on and off, for the signed-in user. */
@Controller('v1/auth/2fa')
@UseGuards(SessionGuard)
export class MfaController {
  constructor(private readonly mfa: MfaService) {}

  @Post('setup')
  @HttpCode(200)
  setup(@Auth() auth: AuthContext): Promise<MfaSetup> {
    return this.mfa.setup(auth);
  }

  @Post('enable')
  @HttpCode(200)
  async enable(@Auth() auth: AuthContext, @Body(new ZodPipe(mfaCodeInput)) body: MfaCodeInput, @Req() req: FastifyRequest): Promise<{ recoveryCodes: string[] }> {
    await limitMfa(clientIp(req), auth.userId);
    const result = await this.mfa.enable(auth, body.code, requestMeta(req));
    await clearMfaLimit(auth.userId);
    return result;
  }

  /** A code on WhatsApp: to a new number, to turn this on for it, or to the one in use. */
  @Post('phone')
  @HttpCode(204)
  async phone(@Auth() auth: AuthContext, @Body(new ZodPipe(mfaPhoneInput)) body: MfaPhoneInput, @Req() req: FastifyRequest): Promise<void> {
    await limitCodeSends(clientIp(req), body.phone);
    await this.mfa.sendCode(auth.userId, body.phone);
  }

  @Post('phone/enable')
  @HttpCode(200)
  async enablePhone(@Auth() auth: AuthContext, @Body(new ZodPipe(mfaCodeInput)) body: MfaCodeInput, @Req() req: FastifyRequest): Promise<{ recoveryCodes: string[] }> {
    await limitMfa(clientIp(req), auth.userId);
    const result = await this.mfa.enablePhone(auth, body.code, requestMeta(req));
    await clearMfaLimit(auth.userId);
    return result;
  }

  @Post('disable')
  @HttpCode(204)
  async disable(@Auth() auth: AuthContext, @Body(new ZodPipe(mfaCodeInput)) body: MfaCodeInput, @Req() req: FastifyRequest): Promise<void> {
    await limitMfa(clientIp(req), auth.userId);
    await this.mfa.disable(auth, body.code, requestMeta(req));
    await clearMfaLimit(auth.userId);
  }

  /** New recovery codes for the signed-in user; the old ones stop working. Needs a current code. */
  @Post('recovery-codes')
  @HttpCode(200)
  async regenerate(@Auth() auth: AuthContext, @Body(new ZodPipe(mfaCodeInput)) body: MfaCodeInput, @Req() req: FastifyRequest): Promise<{ recoveryCodes: string[] }> {
    await limitMfa(clientIp(req), auth.userId);
    const result = await this.mfa.regenerateRecoveryCodes(auth, body.code, requestMeta(req));
    await clearMfaLimit(auth.userId);
    return result;
  }
}
