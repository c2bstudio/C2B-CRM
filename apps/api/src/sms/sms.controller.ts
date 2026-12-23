import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createSmsTemplateInput, listSmsQuery, saveSmsSenderInput, sendSmsInput, smsSenderReadyInput,
  type CreateSmsTemplateInput, type ListSmsQuery, type SaveSmsSenderInput, type SendSmsInput, type SmsMessage, type SmsPage, type SmsSenderReadyInput, type SmsSettings, type SmsTemplate, type WaitingSmsSender,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { limitMail, limitSmsHook } from '../auth/rate-limit.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { SmsService } from './sms.service.js';

const uuid = new IdPipe();

@Controller('v1/sms')
@UseGuards(SessionGuard)
export class SmsController {
  constructor(private readonly sms: SmsService) {}

  @Get()
  settings(@Auth() auth: AuthContext): Promise<SmsSettings> {
    return this.sms.settings(auth);
  }

  @Put('sender')
  saveSender(@Auth() auth: AuthContext, @Body(new ZodPipe(saveSmsSenderInput)) body: SaveSmsSenderInput, @Req() req: FastifyRequest): Promise<SmsSettings> {
    return this.sms.saveSender(auth, body, requestMeta(req));
  }

  /** For the workspace that runs the product. */
  @Get('senders')
  waiting(@Auth() auth: AuthContext): Promise<WaitingSmsSender[]> {
    return this.sms.waiting(auth);
  }

  @Post('senders/:workspaceId/ready')
  @HttpCode(204)
  senderReady(@Auth() auth: AuthContext, @Param('workspaceId', uuid) workspaceId: string, @Body(new ZodPipe(smsSenderReadyInput)) body: SmsSenderReadyInput, @Req() req: FastifyRequest): Promise<void> {
    return this.sms.senderReady(auth, workspaceId, body.header, requestMeta(req));
  }

  @Get('templates')
  templates(@Auth() auth: AuthContext): Promise<SmsTemplate[]> {
    return this.sms.templates(auth);
  }

  /** 201 when it is new; 200 when a retry finds it already there. */
  @Post('templates')
  async createTemplate(@Auth() auth: AuthContext, @Body(new ZodPipe(createSmsTemplateInput)) body: CreateSmsTemplateInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<SmsTemplate> {
    await limitMail(auth.userId);
    const { template, created } = await this.sms.createTemplate(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return template;
  }

  @Delete('templates/:id')
  @HttpCode(204)
  removeTemplate(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.sms.removeTemplate(auth, id, requestMeta(req));
  }

  @Get('messages')
  messages(@Auth() auth: AuthContext, @Query(new ZodPipe(listSmsQuery)) query: ListSmsQuery): Promise<SmsPage> {
    return this.sms.messages(auth, query);
  }

  /** 201 when it is on its way; 200 when a retry finds it already there. */
  @Post('messages')
  async send(@Auth() auth: AuthContext, @Body(new ZodPipe(sendSmsInput)) body: SendSmsInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<SmsMessage> {
    await limitMail(auth.userId);
    const { message, created } = await this.sms.send(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return message;
  }
}

/** Where MSG91 tells how far a message got. Our own key in the body is the proof of who calls. */
@Controller('v1/webhooks/msg91')
export class SmsWebhookController {
  constructor(private readonly sms: SmsService) {}

  @Post()
  @HttpCode(200)
  async receive(@Req() req: FastifyRequest, @Body() body: unknown): Promise<void> {
    await limitSmsHook(req.ip);
    await this.sms.receive(body);
  }
}
