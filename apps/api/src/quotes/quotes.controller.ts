import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createQuoteInput, listQuotesQuery, removeQuoteQuery, updateQuoteInput,
  type CreateQuoteInput, type ListQuotesQuery, type Quote, type QuotePage, type RemoveQuoteQuery, type UpdateQuoteInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { InApi } from '../public-api/api-scope.js';
import { requestMeta } from '../auth/session-cookie.js';
import { QuotesService } from './quotes.service.js';

const uuid = new IdPipe();

@Controller('v1/quotes')
@UseGuards(SessionGuard)
export class QuotesController {
  constructor(private readonly quotes: QuotesService) {}

  @InApi('proposals:read', 'List proposals')
  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listQuotesQuery)) query: ListQuotesQuery): Promise<QuotePage> {
    return this.quotes.list(auth, query);
  }

  @InApi('proposals:read', 'Get a proposal')
  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Quote> {
    return this.quotes.get(auth, id);
  }

  /** 201 when created; 200 when a retry with the same id finds the proposal already made. */
  @InApi('proposals:write', 'Add a proposal')
  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createQuoteInput)) body: CreateQuoteInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Quote> {
    const { quote, created } = await this.quotes.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return quote;
  }

  @InApi('proposals:write', 'Change a proposal')
  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateQuoteInput)) body: UpdateQuoteInput, @Req() req: FastifyRequest): Promise<Quote> {
    return this.quotes.update(auth, id, body, requestMeta(req));
  }

  @InApi('proposals:write', 'Delete a proposal')
  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Query(new ZodPipe(removeQuoteQuery)) query: RemoveQuoteQuery, @Req() req: FastifyRequest): Promise<void> {
    return this.quotes.remove(auth, id, query, requestMeta(req));
  }
}
