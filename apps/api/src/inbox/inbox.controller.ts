import { Body, Controller, Get, Header, HttpCode, Inject, Param, Patch, Post, Put, Query, Req, Res, Sse, UseGuards, type MessageEvent } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Observable } from 'rxjs';
import {
  listConversationsQuery, listRetainersQuery, readConversationInput, saveChatWidgetInput, sendMessageInput, updateConversationInput, visitorMessageInput,
  type ChatWidget, type Conversation, type ConversationPage, type ListConversationsQuery, type ListRetainersQuery, type Message, type MessagePage, type PublicChat, type ReadConversationInput,
  type SaveChatWidgetInput, type SendMessageInput, type UpdateConversationInput, type VisitorMessageInput, type VisitorReceipt,
} from '@c2b/schemas';
import { CONFIG } from '../tokens.js';
import { isLocal, type Config } from '../config.js';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard, sessionToken } from '../auth/session.guard.js';
import { limitMail } from '../auth/rate-limit.js';
import { requestMeta } from '../auth/session-cookie.js';
import { InboxService } from './inbox.service.js';

const uuid = new IdPipe();

@Controller('v1/inbox')
@UseGuards(SessionGuard)
export class InboxController {
  constructor(private readonly inbox: InboxService) {}

  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listConversationsQuery)) query: ListConversationsQuery): Promise<ConversationPage> {
    return this.inbox.list(auth, query);
  }

  @Sse('events')
  events(@Auth() auth: AuthContext, @Req() req: FastifyRequest): Observable<MessageEvent> {
    return this.inbox.events(auth, sessionToken(req)!);
  }

  @Get('chat-widget')
  widget(@Auth() auth: AuthContext): Promise<{ widget: ChatWidget | null }> {
    return this.inbox.widget(auth);
  }

  @Put('chat-widget')
  saveWidget(@Auth() auth: AuthContext, @Body(new ZodPipe(saveChatWidgetInput)) body: SaveChatWidgetInput, @Req() req: FastifyRequest): Promise<ChatWidget> {
    return this.inbox.saveWidget(auth, body, requestMeta(req));
  }

  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Conversation> {
    return this.inbox.get(auth, id);
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(updateConversationInput)) body: UpdateConversationInput, @Req() req: FastifyRequest): Promise<Conversation> {
    return this.inbox.update(auth, id, body, requestMeta(req));
  }

  @Get(':id/messages')
  messages(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Query(new ZodPipe(listRetainersQuery)) query: ListRetainersQuery): Promise<MessagePage> {
    return this.inbox.messages(auth, id, query.cursor, query.limit);
  }

  /** 201 when saved; 200 when a retry finds it already there. */
  @Post(':id/messages')
  async send(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(sendMessageInput)) body: SendMessageInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Message> {
    if (body.kind === 'reply') await limitMail(auth.userId);
    const { message, created } = await this.inbox.send(auth, id, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return message;
  }

  @Post(':id/messages/:messageId/retry')
  @HttpCode(200)
  async retry(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Param('messageId', uuid) messageId: string, @Req() req: FastifyRequest): Promise<Message> {
    await limitMail(auth.userId);
    return this.inbox.retry(auth, id, messageId, requestMeta(req));
  }

  @Post(':id/read')
  @HttpCode(204)
  read(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(readConversationInput)) body: ReadConversationInput): Promise<void> {
    return this.inbox.read(auth, id, body.messageId);
  }
}

export const CHAT_TOKEN_HEADER = 'x-chat-token';

/** Opened and written to by visitors, without signing in. */
@Controller('v1/public-chats')
export class PublicChatsController {
  constructor(private readonly inbox: InboxService, @Inject(CONFIG) private readonly config: Config) {}

  @Get(':id')
  @Header('cache-control', 'no-store')
  open(@Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<PublicChat> {
    return this.inbox.open(id, this.token(id, req), req.ip);
  }

  @Post(':id/messages')
  @HttpCode(200)
  @Header('cache-control', 'no-store')
  async write(@Param('id', uuid) id: string, @Body(new ZodPipe(visitorMessageInput)) body: VisitorMessageInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<VisitorReceipt> {
    const receipt = await this.inbox.write(id, body, this.token(id, req), req.ip);
    // The chat runs in a frame on another site: the cookie is kept apart for each such site.
    const framed = isLocal(this.config) ? { sameSite: 'lax' as const } : { sameSite: 'none' as const, secure: true, partitioned: true };
    res.setCookie(this.cookie(id), receipt.token, { httpOnly: true, path: '/', maxAge: 180 * 24 * 3600, ...framed });
    return receipt;
  }

  @Sse(':id/events')
  events(@Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<Observable<MessageEvent>> {
    return this.inbox.visitorEvents(id, this.token(id, req), req.ip);
  }

  private cookie(id: string): string {
    return `${isLocal(this.config) ? '' : '__Host-'}chat_${id.toLowerCase().replaceAll('-', '')}`;
  }
  private token(id: string, req: FastifyRequest): string | undefined {
    const header = req.headers[CHAT_TOKEN_HEADER];
    return typeof header === 'string' ? header : req.cookies?.[this.cookie(id)];
  }
}
