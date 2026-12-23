import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { campaignActionInput, createCampaignInput, listCampaignsQuery, removeCampaignQuery, updateCampaignInput, type Campaign, type CampaignActionInput, type CampaignPage, type CreateCampaignInput, type ListCampaignsQuery, type RemoveCampaignQuery, type UpdateCampaignInput } from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { CampaignsService } from './campaigns.service.js';

const uuid = new IdPipe();

@Controller('v1/campaigns')
@UseGuards(SessionGuard)
export class CampaignsController {
  constructor(private readonly campaigns: CampaignsService) {}

  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listCampaignsQuery)) query: ListCampaignsQuery): Promise<CampaignPage> {
    return this.campaigns.list(auth, query);
  }

  @Get(':id')
  one(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Campaign> {
    return this.campaigns.one(auth, id);
  }

  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createCampaignInput)) body: CreateCampaignInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Campaign> {
    const { campaign, created } = await this.campaigns.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return campaign;
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(updateCampaignInput)) body: UpdateCampaignInput, @Req() req: FastifyRequest): Promise<Campaign> {
    return this.campaigns.update(auth, id, body, requestMeta(req));
  }

  /** Starts, pauses, resumes, stops, or takes it back to a draft. */
  @Post(':id/status')
  @HttpCode(200)
  act(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(campaignActionInput)) body: CampaignActionInput, @Req() req: FastifyRequest): Promise<Campaign> {
    return this.campaigns.act(auth, id, body, requestMeta(req));
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Query(new ZodPipe(removeCampaignQuery)) query: RemoveCampaignQuery, @Req() req: FastifyRequest): Promise<void> {
    return this.campaigns.remove(auth, id, query.expectedRevision, requestMeta(req));
  }
}
