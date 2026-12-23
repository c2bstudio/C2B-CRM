import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  anyUuidParam, createWorkflowInput, listWorkflowsQuery, testWorkflowInput, updateWorkflowInput, workflowStateInput,
  type CreateWorkflowInput, type ListWorkflowsQuery, type TestWorkflowInput, type UpdateWorkflowInput, type Workflow, type WorkflowPage, type WorkflowRunPage,
  type WorkflowRunStep, type WorkflowStateInput, type WorkflowTest,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { WorkflowsService } from './workflows.service.js';

const uuid = new IdPipe();
/** The database makes run ids, so they are not v7. */
const runUuid = new ZodPipe(anyUuidParam);

@Controller('v1/workflows')
@UseGuards(SessionGuard)
export class WorkflowsController {
  constructor(private readonly workflows: WorkflowsService) {}

  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listWorkflowsQuery)) query: ListWorkflowsQuery): Promise<WorkflowPage> {
    return this.workflows.list(auth, query);
  }

  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Workflow> {
    return this.workflows.get(auth, id);
  }

  /** 201 when made; 200 when a retry with the same id finds the workflow already there. */
  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createWorkflowInput)) body: CreateWorkflowInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Workflow> {
    const { workflow, created } = await this.workflows.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return workflow;
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateWorkflowInput)) body: UpdateWorkflowInput, @Req() req: FastifyRequest): Promise<Workflow> {
    return this.workflows.update(auth, id, body, requestMeta(req));
  }

  @Put(':id/live')
  setLive(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(workflowStateInput)) body: WorkflowStateInput, @Req() req: FastifyRequest): Promise<Workflow> {
    return this.workflows.setLive(auth, id, body.live, body.expectedRevision, requestMeta(req));
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.workflows.remove(auth, id, requestMeta(req));
  }

  @Post(':id/test')
  @HttpCode(200)
  test(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(testWorkflowInput)) body: TestWorkflowInput): Promise<WorkflowTest> {
    return this.workflows.test(auth, id, body.recordId);
  }

  @Get(':id/runs')
  runs(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Query(new ZodPipe(listWorkflowsQuery)) query: ListWorkflowsQuery): Promise<WorkflowRunPage> {
    return this.workflows.runs(auth, id, query);
  }

  @Get(':id/runs/:runId')
  runSteps(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Param('runId', runUuid) runId: string): Promise<WorkflowRunStep[]> {
    return this.workflows.runSteps(auth, id, runId);
  }

  @Post(':id/runs/:runId/stop')
  @HttpCode(204)
  stopRun(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Param('runId', runUuid) runId: string, @Req() req: FastifyRequest): Promise<void> {
    return this.workflows.stopRun(auth, id, runId, requestMeta(req));
  }
}
