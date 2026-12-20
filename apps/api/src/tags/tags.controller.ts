import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  applyTagsInput, createTagInput, mergeTagInput, updateTagInput,
  type ApplyTagsInput, type ApplyTagsResult, type CreateTagInput, type MergeTagInput, type Tag, type UpdateTagInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { TagsService } from './tags.service.js';

const uuid = new IdPipe();

/** Tags for contacts, companies and leads; Settings › Tags manages them. */
@Controller('v1/tags')
@UseGuards(SessionGuard)
export class TagsController {
  constructor(private readonly tags: TagsService) {}

  @Get()
  list(@Auth() auth: AuthContext): Promise<Tag[]> {
    return this.tags.list(auth);
  }

  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createTagInput)) body: CreateTagInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Tag> {
    const { tag, created } = await this.tags.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return tag;
  }

  /** Adds and removes tags on records: a form's save or a list's bulk action. */
  @Post('apply')
  @HttpCode(200)
  apply(@Auth() auth: AuthContext, @Body(new ZodPipe(applyTagsInput)) body: ApplyTagsInput, @Req() req: FastifyRequest): Promise<ApplyTagsResult> {
    return this.tags.apply(auth, body, requestMeta(req));
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(updateTagInput)) body: UpdateTagInput, @Req() req: FastifyRequest): Promise<Tag> {
    return this.tags.update(auth, id, body, requestMeta(req));
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    await this.tags.remove(auth, id, requestMeta(req));
  }

  /** Moves every record of this tag to another tag, then deletes this one. */
  @Post(':id/merge')
  @HttpCode(200)
  merge(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(mergeTagInput)) body: MergeTagInput, @Req() req: FastifyRequest): Promise<Tag> {
    return this.tags.merge(auth, id, body.into, requestMeta(req));
  }
}
