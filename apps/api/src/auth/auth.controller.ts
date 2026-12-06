import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  mfaVerifyInput, signInInput, signUpInput, switchWorkspaceInput,
  type Me, type MfaVerifyInput, type SessionIssued, type SignInInput, type SignInResult, type SignUpInput, type SwitchWorkspaceInput,
} from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import { CONFIG } from '../tokens.js';
import type { Config } from '../config.js';
import { clientIp } from '../client-ip.js';
import { MfaService } from '../mfa/mfa.service.js';
import { readChallenge } from '../mfa/totp.js';
import { AuthService, type AuthContext } from './auth.service.js';
import { clearAccountLimit, clearMfaLimit, limitAuth, limitMfa } from './rate-limit.js';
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
    if ('challenge' in result) return { mfaRequired: true, challenge: result.challenge };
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
    const userId = readChallenge(body.challenge, this.config.SESSION_SECRET);
    if (!userId) throw new UnauthorizedException({ error: { code: 'challenge_expired', message: 'Sign-in timed out. Enter your password again.' } });
    await limitMfa(clientIp(req), userId);
    if (!(await this.mfa.verifySignIn(userId, body.code))) {
      throw new UnauthorizedException({ error: { code: 'mfa_invalid', message: 'That code is not valid. Check the time on your phone and try again.' } });
    }
    await clearMfaLimit(userId);
    return sendSession(res, await this.auth.completeSignIn(userId, requestMeta(req)), this.config);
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
