import { Body, Controller, Get, HttpCode, Post, Req, Sse, UseGuards, type MessageEvent } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { Observable } from 'rxjs';
import { rateSupportInput, supportMessageInput, type ProductMetrics, type RateSupportInput, type SupportChat, type SupportMessageInput } from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard, sessionToken } from '../auth/session.guard.js';
import { SupportService } from './support.service.js';

@Controller('v1')
@UseGuards(SessionGuard)
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Get('support')
  open(@Auth() auth: AuthContext): Promise<{ chat: SupportChat | null }> {
    return this.support.open(auth);
  }

  @Post('support/messages')
  @HttpCode(204)
  write(@Auth() auth: AuthContext, @Body(new ZodPipe(supportMessageInput)) body: SupportMessageInput, @Req() req: FastifyRequest): Promise<void> {
    return this.support.write(auth, body, req.ip);
  }

  @Post('support/rating')
  @HttpCode(204)
  rate(@Auth() auth: AuthContext, @Body(new ZodPipe(rateSupportInput)) body: RateSupportInput): Promise<void> {
    return this.support.rate(auth, body);
  }

  @Sse('support/events')
  events(@Auth() auth: AuthContext, @Req() req: FastifyRequest): Promise<Observable<MessageEvent>> {
    return this.support.events(auth, sessionToken(req)!);
  }

  @Get('product-metrics')
  metrics(@Auth() auth: AuthContext): Promise<ProductMetrics> {
    return this.support.metrics(auth);
  }
}
