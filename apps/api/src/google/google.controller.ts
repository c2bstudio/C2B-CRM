import { Body, Controller, Delete, Get, HttpCode, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { finishGoogleInput, startGoogleInput, updateGoogleInput, type FinishGoogleInput, type GoogleConnection, type StartGoogleInput, type UpdateGoogleInput } from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { limitGoogle } from '../auth/rate-limit.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { GoogleService } from './google.service.js';

@Controller('v1/google')
@UseGuards(SessionGuard)
export class GoogleController {
  constructor(private readonly google: GoogleService) {}

  @Get()
  mine(@Auth() ctx: AuthContext): Promise<{ account: GoogleConnection | null }> {
    return this.google.mine(ctx);
  }

  @Post('start')
  @HttpCode(200)
  async start(@Auth() ctx: AuthContext, @Body(new ZodPipe(startGoogleInput)) body: StartGoogleInput): Promise<{ url: string }> {
    await limitGoogle(ctx.userId);
    return this.google.start(ctx, body);
  }

  @Post('finish')
  @HttpCode(200)
  async finish(@Auth() ctx: AuthContext, @Body(new ZodPipe(finishGoogleInput)) body: FinishGoogleInput, @Req() req: FastifyRequest): Promise<{ account: GoogleConnection | null }> {
    await limitGoogle(ctx.userId);
    return this.google.finish(ctx, body, requestMeta(req));
  }

  @Patch()
  update(@Auth() ctx: AuthContext, @Body(new ZodPipe(updateGoogleInput)) body: UpdateGoogleInput, @Req() req: FastifyRequest): Promise<{ account: GoogleConnection | null }> {
    return this.google.update(ctx, body, requestMeta(req));
  }

  @Delete()
  @HttpCode(204)
  disconnect(@Auth() ctx: AuthContext, @Req() req: FastifyRequest): Promise<void> {
    return this.google.disconnect(ctx, requestMeta(req));
  }
}
