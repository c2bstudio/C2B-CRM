import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createLandingPageInput, deleteSeenQuery, updateLandingPageInput,
  type CreateLandingPageInput, type DeleteSeenQuery, type LandingPage, type LandingPageSummary, type PublicLandingPage, type UpdateLandingPageInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { LandingService } from './landing.service.js';

const uuid = new IdPipe();

/** Everyone sees the workspace's landing pages; owners and admins build them. */
@Controller('v1/landing-pages')
@UseGuards(SessionGuard)
export class LandingController {
  constructor(private readonly pages: LandingService) {}

  @Get()
  list(@Auth() auth: AuthContext): Promise<LandingPageSummary[]> {
    return this.pages.list(auth);
  }

  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<LandingPage> {
    return this.pages.get(auth, id);
  }

  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createLandingPageInput)) body: CreateLandingPageInput, @Req() req: FastifyRequest,
    @Res({ passthrough: true }) res: FastifyReply): Promise<LandingPage> {
    const { page, created } = await this.pages.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return page;
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(updateLandingPageInput)) body: UpdateLandingPageInput, @Req() req: FastifyRequest): Promise<LandingPage> {
    return this.pages.update(auth, id, body, requestMeta(req));
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Query(new ZodPipe(deleteSeenQuery)) query: DeleteSeenQuery, @Req() req: FastifyRequest): Promise<void> {
    return this.pages.remove(auth, id, query.expectedRevision, requestMeta(req));
  }
}

/** Read by the web server for its visitors, and told of each visit by their browsers. */
@Controller('v1/public-pages')
export class PublicLandingController {
  constructor(private readonly pages: LandingService) {}

  @Get(':id')
  @Header('cache-control', 'no-store')
  open(@Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<PublicLandingPage> {
    return this.pages.open(id, req.ip);
  }

  @Post(':id/visits')
  @HttpCode(204)
  visit(@Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.pages.visit(id, req.ip);
  }
}
