import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createMilestoneInput, createProjectInput, listProjectsQuery, removeProjectQuery, updateMilestoneInput, updateProjectInput,
  type CreateMilestoneInput, type CreateProjectInput, type ListProjectsQuery, type ProjectDetail, type ProjectPage,
  type RemoveProjectQuery, type UpdateMilestoneInput, type UpdateProjectInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { InApi } from '../public-api/api-scope.js';
import { requestMeta } from '../auth/session-cookie.js';
import { ProjectsService } from './projects.service.js';

const uuid = new IdPipe();

@Controller('v1/projects')
@UseGuards(SessionGuard)
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @InApi('projects:read', 'List projects')
  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listProjectsQuery)) query: ListProjectsQuery): Promise<ProjectPage> {
    return this.projects.list(auth, query);
  }

  @InApi('projects:read', 'Get a project')
  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<ProjectDetail> {
    return this.projects.get(auth, id);
  }

  /** 201 when created; 200 when a retry with the same id finds the project already made. */
  @InApi('projects:write', 'Add a project')
  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createProjectInput)) body: CreateProjectInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<ProjectDetail> {
    const { project, created } = await this.projects.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return project;
  }

  @InApi('projects:write', 'Change a project')
  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateProjectInput)) body: UpdateProjectInput, @Req() req: FastifyRequest): Promise<ProjectDetail> {
    return this.projects.update(auth, id, body, requestMeta(req));
  }

  @InApi('projects:write', 'Delete a project')
  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Query(new ZodPipe(removeProjectQuery)) query: RemoveProjectQuery, @Req() req: FastifyRequest): Promise<void> {
    return this.projects.remove(auth, id, query, requestMeta(req));
  }

  /** Milestone calls answer with the whole project, so progress and order come back with them. */
  @Post(':id/milestones')
  @HttpCode(200)
  addMilestone(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(createMilestoneInput)) body: CreateMilestoneInput, @Req() req: FastifyRequest): Promise<ProjectDetail> {
    return this.projects.addMilestone(auth, id, body, requestMeta(req));
  }

  @Patch(':id/milestones/:milestoneId')
  updateMilestone(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Param('milestoneId', uuid) milestoneId: string,
    @Body(new ZodPipe(updateMilestoneInput)) body: UpdateMilestoneInput, @Req() req: FastifyRequest): Promise<ProjectDetail> {
    return this.projects.updateMilestone(auth, id, milestoneId, body, requestMeta(req));
  }

  @Delete(':id/milestones/:milestoneId')
  removeMilestone(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Param('milestoneId', uuid) milestoneId: string,
    @Query(new ZodPipe(removeProjectQuery)) query: RemoveProjectQuery, @Req() req: FastifyRequest): Promise<ProjectDetail> {
    return this.projects.removeMilestone(auth, id, milestoneId, query, requestMeta(req));
  }
}
