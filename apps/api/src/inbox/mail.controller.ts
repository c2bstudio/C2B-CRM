import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  composeEmailInput, createSavedReplyInput, removeSavedReplyQuery, updateSavedReplyInput,
  type ComposeEmailInput, type Conversation, type CreateSavedReplyInput, type MailSettings, type RemoveSavedReplyQuery, type SavedReply, type UpdateSavedReplyInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { limitMail } from '../auth/rate-limit.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { MailService } from './mail.service.js';

const uuid = new IdPipe();

@Controller('v1')
@UseGuards(SessionGuard)
export class MailController {
  constructor(private readonly mail: MailService) {}

  @Get('mail')
  settings(@Auth() auth: AuthContext): Promise<MailSettings> {
    return this.mail.settings(auth);
  }

  @Post('mail/address')
  @HttpCode(200)
  createAddress(@Auth() auth: AuthContext, @Req() req: FastifyRequest): Promise<MailSettings> {
    return this.mail.createAddress(auth, requestMeta(req));
  }

  /** 201 when it is on its way; 200 when a retry finds it already there. */
  @Post('mail')
  async compose(@Auth() auth: AuthContext, @Body(new ZodPipe(composeEmailInput)) body: ComposeEmailInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Conversation> {
    await limitMail(auth.userId);
    const { conversation, created } = await this.mail.compose(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return conversation;
  }

  @Get('saved-replies')
  replies(@Auth() auth: AuthContext): Promise<SavedReply[]> {
    return this.mail.replies(auth);
  }

  @Post('saved-replies')
  async createReply(@Auth() auth: AuthContext, @Body(new ZodPipe(createSavedReplyInput)) body: CreateSavedReplyInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<SavedReply> {
    const { reply, created } = await this.mail.createReply(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return reply;
  }

  @Patch('saved-replies/:id')
  updateReply(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(updateSavedReplyInput)) body: UpdateSavedReplyInput, @Req() req: FastifyRequest): Promise<SavedReply> {
    return this.mail.updateReply(auth, id, body, requestMeta(req));
  }

  @Delete('saved-replies/:id')
  @HttpCode(204)
  removeReply(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Query(new ZodPipe(removeSavedReplyQuery)) query: RemoveSavedReplyQuery, @Req() req: FastifyRequest): Promise<void> {
    return this.mail.removeReply(auth, id, query.expectedRevision, requestMeta(req));
  }
}
