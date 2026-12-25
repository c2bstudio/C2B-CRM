import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  addAgencyPersonInput, createAccountInput, createSnapshotInput, pushSnapshotInput, releaseAccountInput,
  type AddAgencyPersonInput, type Agency, type AgencyPersonRemoved, type CreateAccountInput, type CreateSnapshotInput, type PushSnapshotInput, type ReleaseAccountInput, type SnapshotPushed, type SnapshotTaken,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { WebhooksService } from '../public-api/webhooks.service.js';
import { AgencyService } from './agency.service.js';

const uuid = new IdPipe();

@Controller('v1/agency')
@UseGuards(SessionGuard)
export class AgencyController {
  constructor(private readonly agency: AgencyService, private readonly webhooks: WebhooksService) {}

  @Get()
  get(@Auth() auth: AuthContext): Promise<Agency> {
    return this.agency.get(auth);
  }

  /** 201 when made; 200 when a retry finds it already there. */
  @Post('accounts')
  async createAccount(@Auth() auth: AuthContext, @Body(new ZodPipe(createAccountInput)) body: CreateAccountInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<{ id: string }> {
    const { id, created } = await this.agency.createAccount(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return { id };
  }

  @Post('accounts/:id/release')
  @HttpCode(204)
  async release(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(releaseAccountInput)) body: ReleaseAccountInput, @Req() req: FastifyRequest): Promise<void> {
    await this.webhooks.callsOver({ ...auth, workspaceId: id }, await this.agency.release(auth, id, body, requestMeta(req)));
  }

  @Post('people')
  @HttpCode(204)
  addPerson(@Auth() auth: AuthContext, @Body(new ZodPipe(addAgencyPersonInput)) body: AddAgencyPersonInput, @Req() req: FastifyRequest): Promise<void> {
    return this.agency.addPerson(auth, body, requestMeta(req));
  }

  @Delete('people/:id')
  async removePerson(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<AgencyPersonRemoved> {
    const { calls, keptIn } = await this.agency.removePerson(auth, id, requestMeta(req));
    await Promise.all(Object.entries(calls).map(([workspaceId, claims]) => this.webhooks.callsOver({ ...auth, workspaceId }, claims)));
    return { keptIn };
  }

  @Post('snapshots')
  async takeSnapshot(@Auth() auth: AuthContext, @Body(new ZodPipe(createSnapshotInput)) body: CreateSnapshotInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<SnapshotTaken> {
    const { created, ...taken } = await this.agency.takeSnapshot(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return taken;
  }

  @Delete('snapshots/:id')
  @HttpCode(204)
  removeSnapshot(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.agency.removeSnapshot(auth, id, requestMeta(req));
  }

  @Post('snapshots/:id/push')
  @HttpCode(200)
  push(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(pushSnapshotInput)) body: PushSnapshotInput, @Req() req: FastifyRequest): Promise<SnapshotPushed> {
    return this.agency.push(auth, id, body.workspaceIds, requestMeta(req));
  }
}
