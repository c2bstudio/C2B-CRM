import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  forgotPasswordInput, mfaResendInput, mfaVerifyInput, resetPasswordInput, signInInput, signUpInput, switchWorkspaceInput, verifyEmailInput,
  type ForgotPasswordInput, type Me, type MfaResendInput, type MfaVerifyInput, type ResetPasswordInput, type SessionIssued, type SignInInput, type SignInResult, type SignUpInput, type SwitchWorkspaceInput, type VerifyEmailInput, type VerifyEmailSent,
} from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import { CONFIG } from '../tokens.js';
import type { Config } from '../config.js';
import { clientIp } from '../client-ip.js';
import { MfaService } from '../mfa/mfa.service.js';
import { readChallenge } from '../mfa/totp.js';
import { AuthService, type AuthContext } from './auth.service.js';
import { clearAccountLimit, clearMfaLimit, limitAuth, limitCodeSends, limitForgot, limitMfa, limitVerifySend } from './rate-limit.js';
import { Auth, SESSION_COOKIE, SessionGuard, sessionToken } from './session.guard.js';
import { requestMeta, sendSession } from './session-cookie.js';

@Controller('v1/auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly mfa: MfaService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  @Post('sign-up')
  async signUp(
    @Body(new ZodPipe(signUpInput)) body: SignUpInput,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<SessionIssued> {
    await limitAuth(clientIp(req));
    return sendSession(res, await this.auth.signUp(body, requestMeta(req)), this.config);
  }

  /** Returns a session, or `{ mfaRequired, challenge }` for users with two-factor sign-in. */
  @Post('sign-in')
  @HttpCode(200)
  async signIn(
    @Body(new ZodPipe(signInInput)) body: SignInInput,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<SignInResult> {
    await limitAuth(clientIp(req), body.email);
    const result = await this.auth.signIn(body, requestMeta(req));
    await clearAccountLimit(clientIp(req), body.email);
    if ('challenge' in result) return { mfaRequired: true, ...result };
    return sendSession(res, result.session, this.config);
  }

  /** Sign-in step two: the authenticator code (or a recovery code) for a challenge. */
  @Post('2fa/verify')
  @HttpCode(200)
  async verify(
    @Body(new ZodPipe(mfaVerifyInput)) body: MfaVerifyInput,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<SessionIssued> {
    const challenge = readChallenge(body.challenge, this.config.SESSION_SECRET);
    if (!challenge) throw new UnauthorizedException({ error: { code: 'challenge_expired', message: 'Sign-in timed out. Enter your password again.' } });
    const { userId, invite, passwordStamp, mfaStamp } = challenge;
    await limitMfa(clientIp(req), userId);
    const session = await this.auth.completeSignIn(userId, passwordStamp, requestMeta(req), {
      inviteHash: invite,
      verify: (tx) => this.mfa.verifySignIn(tx, userId, body.code, mfaStamp),
    });
    await clearMfaLimit(userId);
    return sendSession(res, session, this.config);
  }

  /** Another code on WhatsApp for a sign-in that is under way. */
  @Post('2fa/resend')
  @HttpCode(204)
  async resend(@Body(new ZodPipe(mfaResendInput)) body: MfaResendInput, @Req() req: FastifyRequest): Promise<void> {
    await limitCodeSends(clientIp(req));
    const challenge = readChallenge(body.challenge, this.config.SESSION_SECRET);
    if (!challenge) throw new UnauthorizedException({ error: { code: 'challenge_expired', message: 'Sign-in timed out. Enter your password again.' } });
    await this.mfa.resend(challenge.userId, challenge.mfaStamp);
  }

  /** Always the same answer, whether the address has an account or not. */
  @Post('forgot-password')
  @HttpCode(204)
  async forgot(@Body(new ZodPipe(forgotPasswordInput)) body: ForgotPasswordInput, @Req() req: FastifyRequest): Promise<void> {
    await limitForgot(clientIp(req), body.email);
    await this.auth.forgotPassword(body.email);
  }

  /** The link's token comes in the body, so it is never logged. */
  @Post('reset-password')
  @HttpCode(204)
  async reset(@Body(new ZodPipe(resetPasswordInput)) body: ResetPasswordInput, @Req() req: FastifyRequest): Promise<void> {
    await limitAuth(clientIp(req));
    await this.auth.resetPassword(body.token, body.password, requestMeta(req));
  }

  /** Another link to confirm the signed-in person's address. */
  @Post('verify-email/send')
  @HttpCode(200)
  @UseGuards(SessionGuard)
  async sendVerification(@Auth() ctx: AuthContext): Promise<VerifyEmailSent> {
    await limitVerifySend(ctx.userId);
    return this.auth.sendVerification(ctx);
  }

  @Post('verify-email')
  @HttpCode(204)
  async verifyEmail(@Body(new ZodPipe(verifyEmailInput)) body: VerifyEmailInput, @Req() req: FastifyRequest): Promise<void> {
    await limitAuth(clientIp(req));
    await this.auth.verifyEmail(body.token, requestMeta(req));
  }

  @Post('sign-out')
  @HttpCode(204)
  async signOut(@Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<void> {
    const token = sessionToken(req);
    if (token) await this.auth.signOut(token);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  @Get('me')
  @UseGuards(SessionGuard)
  me(@Auth() auth: AuthContext): Promise<Me> {
    return this.auth.me(auth);
  }

  @Post('switch-workspace')
  @HttpCode(204)
  @UseGuards(SessionGuard)
  switchWorkspace(
    @Auth() auth: AuthContext,
    @Body(new ZodPipe(switchWorkspaceInput)) body: SwitchWorkspaceInput,
    @Req() req: FastifyRequest,
  ): Promise<void> {
    return this.auth.switchWorkspace(auth, body.workspaceId, requestMeta(req));
  }
}
