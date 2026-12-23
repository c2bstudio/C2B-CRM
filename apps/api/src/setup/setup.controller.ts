import { Body, Controller, Delete, Get, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { applyStarterInput, type ApplyStarterInput, type SetupState, type StarterResult } from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { SetupService } from './setup.service.js';

@Controller('v1/setup')
@UseGuards(SessionGuard)
export class SetupController {
  constructor(private readonly setup: SetupService) {}

  @Get()
  state(@Auth() auth: AuthContext): Promise<SetupState> {
    return this.setup.state(auth);
  }

  @Post('starter')
  @HttpCode(200)
  applyStarter(@Auth() auth: AuthContext, @Body(new ZodPipe(applyStarterInput)) body: ApplyStarterInput, @Req() req: FastifyRequest): Promise<StarterResult> {
    return this.setup.applyStarter(auth, body.industry, requestMeta(req));
  }

  @Post('sample')
  @HttpCode(204)
  addSample(@Auth() auth: AuthContext, @Req() req: FastifyRequest): Promise<void> {
    return this.setup.addSample(auth, requestMeta(req));
  }

  @Delete('sample')
  @HttpCode(204)
  removeSample(@Auth() auth: AuthContext, @Req() req: FastifyRequest): Promise<void> {
    return this.setup.removeSample(auth, requestMeta(req));
  }
}
