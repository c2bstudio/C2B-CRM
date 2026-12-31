import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createLeadInput, followUpInput, importLeadsInput, listLeadsQuery, updateLeadInput,
  type CreateLeadInput, type FollowUpInput, type ImportLeadsInput, type ImportResult, type Lead, type LeadConversion, type LeadPage, type ListLeadsQuery, type UpdateLeadInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { InApi } from '../public-api/api-scope.js';
import { requestMeta } from '../auth/session-cookie.js';
import { LeadsService } from './leads.service.js';

const uuid = new IdPipe();

@Controller('v1/leads')
@UseGuards(SessionGuard)
export class LeadsController {
  constructor(private readonly leads: LeadsService) {}

  @InApi('leads:read', 'List leads')
  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listLeadsQuery)) query: ListLeadsQuery): Promise<LeadPage> {
    return this.leads.list(auth, query);
  }

  @InApi('leads:read', 'Get a lead')
  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Lead> {
    return this.leads.get(auth, id);
  }

  /** 201 when created; 200 when a retry with the same id finds the lead already made. */
  @InApi('leads:write', 'Add a lead')
  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createLeadInput)) body: CreateLeadInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Lead> {
    const { lead, created } = await this.leads.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return lead;
  }

  /**
   * Owners and admins add spreadsheet rows in batches; rows imported before are skipped.
   * A client sending custom cells uses import/custom, so an API too old to store them
   * answers 404 instead of adding the leads without them.
   */
  @Post(['import', 'import/custom'])
  @HttpCode(200)
  import(@Auth() auth: AuthContext, @Body(new ZodPipe(importLeadsInput)) body: ImportLeadsInput, @Req() req: FastifyRequest): Promise<ImportResult> {
    return this.leads.import(auth, body, requestMeta(req));
  }

  @InApi('leads:write', 'Change a lead')
  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateLeadInput)) body: UpdateLeadInput, @Req() req: FastifyRequest): Promise<Lead> {
    return this.leads.update(auth, id, body, requestMeta(req));
  }

  @Post(':id/follow-up')
  @HttpCode(200)
  followUp(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(followUpInput)) body: FollowUpInput, @Req() req: FastifyRequest): Promise<Lead> {
    return this.leads.followUp(auth, id, body, requestMeta(req));
  }

  /** Makes the lead a contact, or links the contact that has its email or phone. Safe to repeat. */
  @Post(':id/convert')
  @HttpCode(200)
  convert(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<LeadConversion> {
    return this.leads.convert(auth, id, requestMeta(req));
  }

  @InApi('leads:write', 'Delete a lead')
  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.leads.remove(auth, id, requestMeta(req));
  }
}
