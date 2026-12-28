import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  acceptAsNewUserInput, createInvitationInput, invitationTokenInput, updateMemberInput,
  type AcceptAsNewUserInput, type CreatedInvitation, type CreateInvitationInput, type Invitation, type InvitationPreview,
  type InvitationTokenInput, type Member, type SessionIssued, type UpdateMemberInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import { CONFIG } from '../tokens.js';
import type { Config } from '../config.js';
import { clientIp } from '../client-ip.js';
import type { AuthContext } from '../auth/auth.service.js';
import { limitAuth, limitInvites } from '../auth/rate-limit.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta, sendSession } from '../auth/session-cookie.js';
import { WebhooksService } from '../public-api/webhooks.service.js';
import { askedHost } from '../brand/host.js';
import { MembersService } from './members.service.js';

const uuid = new IdPipe();

@Controller('v1/members')
@UseGuards(SessionGuard)
export class MembersController {
  constructor(private readonly members: MembersService, private readonly webhooks: WebhooksService) {}

  @Get()
  list(@Auth() auth: AuthContext): Promise<Member[]> {
    return this.members.list(auth);
  }

  @Patch(':userId')
  @HttpCode(204)
  async changeRole(@Auth() auth: AuthContext, @Param('userId', uuid) userId: string,
    @Body(new ZodPipe(updateMemberInput)) body: UpdateMemberInput, @Req() req: FastifyRequest): Promise<void> {
    await this.webhooks.callsOver(auth, await this.members.changeRole(auth, userId, body.role, requestMeta(req)));
  }

  @Post(':userId/reset-2fa')
  @HttpCode(204)
  resetMfa(@Auth() auth: AuthContext, @Param('userId', uuid) userId: string, @Req() req: FastifyRequest): Promise<void> {
    return this.members.resetMfa(auth, userId, requestMeta(req));
  }

  @Delete(':userId')
  @HttpCode(204)
  async remove(@Auth() auth: AuthContext, @Param('userId', uuid) userId: string, @Req() req: FastifyRequest): Promise<void> {
    await this.webhooks.callsOver(auth, await this.members.remove(auth, userId, requestMeta(req)));
  }
}

@Controller('v1/invitations')
export class InvitationsController {
  constructor(
    private readonly members: MembersService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  @Get()
  @UseGuards(SessionGuard)
  list(@Auth() auth: AuthContext): Promise<Invitation[]> {
    return this.members.listInvitations(auth);
  }

  @Post()
  @UseGuards(SessionGuard)
  create(@Auth() auth: AuthContext, @Body(new ZodPipe(createInvitationInput)) body: CreateInvitationInput, @Req() req: FastifyRequest): Promise<CreatedInvitation> {
    return this.members.invite(auth, body.email, body.role, requestMeta(req));
  }

  @Delete(':id')
  @HttpCode(204)
  @UseGuards(SessionGuard)
  revoke(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.members.revokeInvitation(auth, id, requestMeta(req));
  }

  /** POST, not GET: the token stays out of URLs and therefore out of logs. */
  @Post('preview')
  @HttpCode(200)
  async preview(@Body(new ZodPipe(invitationTokenInput)) body: InvitationTokenInput, @Req() req: FastifyRequest): Promise<InvitationPreview> {
    await limitInvites(clientIp(req));
    return this.members.preview(body.token, askedHost(req));
  }

  @Post('accept')
  @HttpCode(204)
  @UseGuards(SessionGuard)
  async accept(@Auth() auth: AuthContext, @Body(new ZodPipe(invitationTokenInput)) body: InvitationTokenInput, @Req() req: FastifyRequest): Promise<void> {
    await limitInvites(clientIp(req));
    await this.members.accept(auth, body.token, requestMeta(req));
  }

  /** For invitees without an account: create it, join and sign in. */
  @Post('accept-new')
  async acceptNew(@Body(new ZodPipe(acceptAsNewUserInput)) body: AcceptAsNewUserInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<SessionIssued> {
    await limitInvites(clientIp(req));
    await limitAuth(clientIp(req));
    return sendSession(res, await this.members.acceptAsNewUser(body.token, body.name, body.password, requestMeta(req)), this.config);
  }
}
