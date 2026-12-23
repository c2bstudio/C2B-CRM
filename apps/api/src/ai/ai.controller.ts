import { Body, Controller, Get, HttpCode, Post, Put, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { askAiInput, changeAiInput, type AiAnswer, type AiSettings, type AskAiInput, type ChangeAiInput } from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { limitAi } from '../auth/rate-limit.js';
import { AiService } from './ai.service.js';

@Controller('v1/ai')
@UseGuards(SessionGuard)
export class AiController {
  constructor(private readonly ai: AiService) {}

  @Get()
  settings(@Auth() auth: AuthContext): Promise<AiSettings> {
    return this.ai.settings(auth);
  }

  @Put()
  save(@Auth() auth: AuthContext, @Body(new ZodPipe(changeAiInput)) body: ChangeAiInput, @Req() req: FastifyRequest): Promise<AiSettings> {
    return this.ai.save(auth, body, requestMeta(req));
  }

  @Post('ask')
  @HttpCode(200)
  async ask(@Auth() auth: AuthContext, @Body(new ZodPipe(askAiInput)) body: AskAiInput): Promise<AiAnswer> {
    await limitAi(auth.userId);
    return this.ai.ask(auth, body);
  }
}
