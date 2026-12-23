import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  rebillingReportQuery, startRebillingInput, updateRebillingInput,
  type Rebilling, type RebillingReport, type RebillingReportQuery, type StartRebillingInput, type UpdateRebillingInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { RebillingService } from './rebilling.service.js';

/** To stop billing a client, its retainer is deleted: DELETE /v1/retainers/:id. */
@Controller('v1/agency/billing')
@UseGuards(SessionGuard)
export class RebillingController {
  constructor(private readonly rebilling: RebillingService) {}

  @Get()
  list(@Auth() auth: AuthContext): Promise<Rebilling[]> {
    return this.rebilling.list(auth);
  }

  @Get('report')
  report(@Auth() auth: AuthContext, @Query(new ZodPipe(rebillingReportQuery)) query: RebillingReportQuery): Promise<RebillingReport> {
    return this.rebilling.report(auth, query);
  }

  /** 201 when made; 200 when a retry finds it already there. */
  @Post()
  async start(@Auth() auth: AuthContext, @Body(new ZodPipe(startRebillingInput)) body: StartRebillingInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<{ id: string }> {
    const { created } = await this.rebilling.start(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return { id: body.retainer.id };
  }

  @Patch(':id')
  @HttpCode(204)
  setMarkup(@Auth() auth: AuthContext, @Param('id', new IdPipe()) id: string, @Body(new ZodPipe(updateRebillingInput)) body: UpdateRebillingInput, @Req() req: FastifyRequest): Promise<void> {
    return this.rebilling.setMarkup(auth, id, body.markupBp, requestMeta(req));
  }
}
