import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createRetainerInput, listRetainersQuery, skipRetainerInput, updateRetainerInput,
  type CreateRetainerInput, type ListRetainersQuery, type Retainer, type RetainerPage, type SkipRetainerInput, type UpdateRetainerInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { RetainersService } from './retainers.service.js';

const uuid = new IdPipe();

@Controller('v1/retainers')
@UseGuards(SessionGuard)
export class RetainersController {
  constructor(private readonly retainers: RetainersService) {}

  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listRetainersQuery)) query: ListRetainersQuery): Promise<RetainerPage> {
    return this.retainers.list(auth, query);
  }

  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Retainer> {
    return this.retainers.get(auth, id);
  }

  /** 201 when made; 200 when a retry with the same id finds the retainer already there. */
  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createRetainerInput)) body: CreateRetainerInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Retainer> {
    const { retainer, created } = await this.retainers.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return retainer;
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateRetainerInput)) body: UpdateRetainerInput, @Req() req: FastifyRequest): Promise<Retainer> {
    return this.retainers.update(auth, id, body, requestMeta(req));
  }

  @Post(':id/skip')
  @HttpCode(200)
  skip(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(skipRetainerInput)) body: SkipRetainerInput, @Req() req: FastifyRequest): Promise<Retainer> {
    return this.retainers.skip(auth, id, body.expectedRevision, requestMeta(req));
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.retainers.remove(auth, id, requestMeta(req));
  }
}
