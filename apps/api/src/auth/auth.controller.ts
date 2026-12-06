import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { signInInput, signUpInput, type Me, type SignInInput, type SignUpInput } from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import { CONFIG } from '../tokens.js';
import { isLocal, type Config } from '../config.js';
import { clientIp } from '../client-ip.js';
import { AuthService, type AuthContext, type IssuedSession } from './auth.service.js';
import { clearAccountLimit, limitAuth } from './rate-limit.js';
import { Auth, SESSION_COOKIE, SessionGuard, sessionToken } from './session.guard.js';

const meta = (req: FastifyRequest) => ({ ip: clientIp(req), userAgent: req.headers['user-agent'] });

@Controller('v1/auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  @Post('sign-up')
  async signUp(
    @Body(new ZodPipe(signUpInput)) body: SignUpInput,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<{ token: string; expiresAt: string }> {
    await limitAuth(clientIp(req));
    return this.respond(res, await this.auth.signUp(body, meta(req)));
  }

  @Post('sign-in')
  @HttpCode(200)
  async signIn(
    @Body(new ZodPipe(signInInput)) body: SignInInput,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ): Promise<{ token: string; expiresAt: string }> {
    await limitAuth(clientIp(req), body.email);
    const session = await this.auth.signIn(body, meta(req));
    await clearAccountLimit(clientIp(req), body.email);
    return this.respond(res, session);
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

  /** Sets the httpOnly cookie for the web app and returns the token for the mobile app. */
  private respond(res: FastifyReply, s: IssuedSession) {
    res.setCookie(SESSION_COOKIE, s.token, {
      httpOnly: true,
      secure: !isLocal(this.config),
      sameSite: 'lax',
      path: '/',
      expires: s.expiresAt,
    });
    return { token: s.token, expiresAt: s.expiresAt.toISOString() };
  }
}
