import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createSegmentInput, deleteSeenQuery, segmentRules, updateSegmentInput, type CreateSegmentInput, type DeleteSeenQuery, type Segment, type SegmentPreview, type SegmentRules, type UpdateSegmentInput } from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { SegmentsService } from './segments.service.js';

const uuid = new IdPipe();

@Controller('v1/segments')
@UseGuards(SessionGuard)
export class SegmentsController {
  constructor(private readonly segments: SegmentsService) {}

  @Get()
  list(@Auth() auth: AuthContext): Promise<Segment[]> {
    return this.segments.list(auth);
  }

  /** Changes nothing; a POST because the rules do not fit an address. */
  @Post('preview')
  @HttpCode(200)
  preview(@Auth() auth: AuthContext, @Body(new ZodPipe(segmentRules)) body: SegmentRules): Promise<SegmentPreview> {
    return this.segments.preview(auth, body);
  }

  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createSegmentInput)) body: CreateSegmentInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Segment> {
    const { segment, created } = await this.segments.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return segment;
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(updateSegmentInput)) body: UpdateSegmentInput, @Req() req: FastifyRequest): Promise<Segment> {
    return this.segments.update(auth, id, body, requestMeta(req));
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Query(new ZodPipe(deleteSeenQuery)) query: DeleteSeenQuery, @Req() req: FastifyRequest): Promise<void> {
    return this.segments.remove(auth, id, query.expectedRevision, requestMeta(req));
  }
}
