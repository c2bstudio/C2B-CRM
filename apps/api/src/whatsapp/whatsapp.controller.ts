import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Req, Res, UseGuards, type RawBodyRequest } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  connectWhatsappInput, consentEntity, createWhatsappTemplateInput, removeWhatsappQuery, sendWhatsappInput, setConsentInput, whatsappTemplatesQuery,
  type ConnectWhatsappInput, type ConsentEntity, type Consents, type Conversation, type CreateWhatsappTemplateInput, type RemoveWhatsappQuery, type SendWhatsappInput, type SetConsentInput, type WhatsappSettings, type WhatsappTemplate, type WhatsappTemplatesQuery,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { limitGoogle, limitMail, limitWhatsappHook } from '../auth/rate-limit.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { WhatsappService } from './whatsapp.service.js';

const uuid = new IdPipe();

@Controller('v1')
@UseGuards(SessionGuard)
export class WhatsappController {
  constructor(private readonly whatsapp: WhatsappService) {}

  @Get('whatsapp')
  settings(@Auth() auth: AuthContext): Promise<WhatsappSettings> {
    return this.whatsapp.settings(auth);
  }

  @Post('whatsapp')
  @HttpCode(200)
  async connect(@Auth() auth: AuthContext, @Body(new ZodPipe(connectWhatsappInput)) body: ConnectWhatsappInput, @Req() req: FastifyRequest): Promise<WhatsappSettings> {
    await limitGoogle(auth.userId);
    return this.whatsapp.connect(auth, body, requestMeta(req));
  }

  @Delete('whatsapp')
  @HttpCode(204)
  disconnect(@Auth() auth: AuthContext, @Query(new ZodPipe(removeWhatsappQuery)) query: RemoveWhatsappQuery, @Req() req: FastifyRequest): Promise<void> {
    return this.whatsapp.disconnect(auth, query.numberId, requestMeta(req));
  }

  @Get('whatsapp/templates')
  templates(@Auth() auth: AuthContext, @Query(new ZodPipe(whatsappTemplatesQuery)) query: WhatsappTemplatesQuery): Promise<WhatsappTemplate[]> {
    return this.whatsapp.templates(auth, query.again === 'true');
  }

  @Post('whatsapp/templates')
  async createTemplate(@Auth() auth: AuthContext, @Body(new ZodPipe(createWhatsappTemplateInput)) body: CreateWhatsappTemplateInput, @Req() req: FastifyRequest): Promise<WhatsappTemplate> {
    await limitMail(auth.userId);
    return this.whatsapp.createTemplate(auth, body, requestMeta(req));
  }

  @Delete('whatsapp/templates/:id')
  @HttpCode(204)
  removeTemplate(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.whatsapp.removeTemplate(auth, id, requestMeta(req));
  }

  /** 201 when it is on its way; 200 when a retry finds it already there. */
  @Post('whatsapp/messages')
  async send(@Auth() auth: AuthContext, @Body(new ZodPipe(sendWhatsappInput)) body: SendWhatsappInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Conversation> {
    await limitMail(auth.userId);
    const { conversation, created } = await this.whatsapp.send(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return conversation;
  }

  @Get('consents/:entity/:id')
  consents(@Auth() auth: AuthContext, @Param('entity', new ZodPipe(consentEntity)) entity: ConsentEntity, @Param('id', uuid) id: string): Promise<Consents> {
    return this.whatsapp.consents(auth, entity, id);
  }

  @Put('consents/:entity/:id')
  setConsent(@Auth() auth: AuthContext, @Param('entity', new ZodPipe(consentEntity)) entity: ConsentEntity, @Param('id', uuid) id: string, @Body(new ZodPipe(setConsentInput)) body: SetConsentInput, @Req() req: FastifyRequest): Promise<Consents> {
    return this.whatsapp.setConsent(auth, entity, id, body, requestMeta(req));
  }
}

/** Where Meta tells us about messages. Its signature is the only proof of who calls. */
@Controller('v1/webhooks/whatsapp')
export class WhatsappWebhookController {
  constructor(private readonly whatsapp: WhatsappService) {}

  @Get()
  async verify(@Query() query: Record<string, unknown>, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<string> {
    await limitWhatsappHook(req.ip);
    const challenge = this.whatsapp.verify(query);
    res.type('text/plain');
    return challenge;
  }

  @Post()
  @HttpCode(200)
  async receive(@Req() req: RawBodyRequest<FastifyRequest>, @Body() body: unknown): Promise<void> {
    await limitWhatsappHook(req.ip);
    await this.whatsapp.receive(req.rawBody, req.headers['x-hub-signature-256'], body);
  }
}
