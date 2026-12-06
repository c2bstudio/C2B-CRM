import { Body, Controller, Get, HttpCode, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  changePasswordInput, updateProfileInput, type ChangePasswordInput, type Profile, type UpdateProfileInput,
} from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import { clientIp } from '../client-ip.js';
import type { AuthContext } from '../auth/auth.service.js';
import { limitAuth } from '../auth/rate-limit.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { ProfileService } from './profile.service.js';

@Controller('v1/profile')
@UseGuards(SessionGuard)
export class ProfileController {
  constructor(private readonly profile: ProfileService) {}

  @Get()
  get(@Auth() auth: AuthContext): Promise<Profile> {
    return this.profile.get(auth);
  }

  @Patch()
  update(@Auth() auth: AuthContext, @Body(new ZodPipe(updateProfileInput)) body: UpdateProfileInput, @Req() req: FastifyRequest): Promise<Profile> {
    return this.profile.update(auth, body, requestMeta(req));
  }

  /** Rate-limited like sign-in: it checks a password. */
  @Post('password')
  @HttpCode(204)
  async changePassword(@Auth() auth: AuthContext, @Body(new ZodPipe(changePasswordInput)) body: ChangePasswordInput, @Req() req: FastifyRequest): Promise<void> {
    await limitAuth(clientIp(req));
    await this.profile.changePassword(auth, body, requestMeta(req));
  }
}
