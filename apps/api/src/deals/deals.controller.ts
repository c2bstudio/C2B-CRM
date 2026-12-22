import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  anyUuidParam, boardQuery, createDealInput, createPipelineInput, createStageInput, listDealsQuery, listPipelinesQuery,
  updateDealInput, updatePipelineInput, updateStageInput,
  type Board, type BoardQuery, type CreateDealInput, type CreatePipelineInput, type CreateStageInput,
  type Deal, type DealPage, type ListDealsQuery, type ListPipelinesQuery, type Pipeline, type ProjectDetail,
  type Quote, type Stage, type UpdateDealInput, type UpdatePipelineInput, type UpdateStageInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { InApi } from '../public-api/api-scope.js';
import { requestMeta } from '../auth/session-cookie.js';
import { DealsService } from './deals.service.js';

const uuid = new IdPipe();
const anyUuid = new ZodPipe(anyUuidParam);

@Controller('v1')
@UseGuards(SessionGuard)
export class DealsController {
  constructor(private readonly deals: DealsService) {}

  @InApi('deals:read', 'List pipelines and their stages')
  @Get('pipelines')
  listPipelines(@Auth() auth: AuthContext, @Query(new ZodPipe(listPipelinesQuery)) query: ListPipelinesQuery): Promise<Pipeline[]> {
    return this.deals.listPipelines(auth, query);
  }

  /** 201 when created; 200 when a retry with the same id and name returns the existing pipeline. */
  @Post('pipelines')
  async createPipeline(@Auth() auth: AuthContext, @Body(new ZodPipe(createPipelineInput)) body: CreatePipelineInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Pipeline> {
    const { pipeline, created } = await this.deals.createPipeline(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return pipeline;
  }

  @Patch('pipelines/:id')
  updatePipeline(@Auth() auth: AuthContext, @Param('id', anyUuid) id: string,
    @Body(new ZodPipe(updatePipelineInput)) body: UpdatePipelineInput, @Req() req: FastifyRequest): Promise<Pipeline> {
    return this.deals.updatePipeline(auth, id, body, requestMeta(req));
  }

  @Post('pipelines/:id/stages')
  async createStage(@Auth() auth: AuthContext, @Param('id', anyUuid) id: string,
    @Body(new ZodPipe(createStageInput)) body: CreateStageInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Stage> {
    const { stage, created } = await this.deals.createStage(auth, id, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return stage;
  }

  @Patch('stages/:id')
  updateStage(@Auth() auth: AuthContext, @Param('id', anyUuid) id: string,
    @Body(new ZodPipe(updateStageInput)) body: UpdateStageInput, @Req() req: FastifyRequest): Promise<Stage> {
    return this.deals.updateStage(auth, id, body, requestMeta(req));
  }

  // Declared before deals/:id so "board" is never parsed as a deal id.
  @Get('deals/board')
  board(@Auth() auth: AuthContext, @Query(new ZodPipe(boardQuery)) query: BoardQuery): Promise<Board> {
    return this.deals.board(auth, query.pipelineId);
  }

  @InApi('deals:read', 'List deals')
  @Get('deals')
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listDealsQuery)) query: ListDealsQuery): Promise<DealPage> {
    return this.deals.list(auth, query);
  }

  /** 201 when created; 200 when a retry with the same id and content returns the existing deal. */
  @InApi('deals:write', 'Add a deal')
  @Post('deals')
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createDealInput)) body: CreateDealInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Deal> {
    const { deal, created } = await this.deals.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return deal;
  }

  @InApi('deals:read', 'Get a deal')
  @Get('deals/:id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Deal> {
    return this.deals.get(auth, id);
  }

  @InApi('deals:write', 'Change a deal')
  @Patch('deals/:id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateDealInput)) body: UpdateDealInput, @Req() req: FastifyRequest): Promise<Deal> {
    return this.deals.update(auth, id, body, requestMeta(req));
  }

  @InApi('deals:write', 'Delete a deal')
  @Delete('deals/:id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.deals.remove(auth, id, requestMeta(req));
  }

  /** 201 when created; 200 when the won deal already has a live project. */
  @Post('deals/:id/project')
  async createProject(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<ProjectDetail> {
    const { project, created } = await this.deals.createProject(auth, id, requestMeta(req));
    res.status(created ? 201 : 200);
    return project;
  }

  /** 201 when created; 200 when the won deal already has a live proposal. */
  @Post('deals/:id/proposal')
  async createProposal(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Quote> {
    const { quote, created } = await this.deals.createProposal(auth, id, requestMeta(req));
    res.status(created ? 201 : 200);
    return quote;
  }
}
