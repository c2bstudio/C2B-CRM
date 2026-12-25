import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createTaskInput, listNotificationsQuery, listTasksQuery, readNotificationsInput, updateTaskInput,
  type CreateTaskInput, type ListNotificationsQuery, type ListTasksQuery, type NotificationList, type ReadNotificationsInput,
  type Task, type TaskCounts, type TaskPage, type UpdateTaskInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { InApi } from '../public-api/api-scope.js';
import { requestMeta } from '../auth/session-cookie.js';
import { TasksService } from './tasks.service.js';

const uuid = new IdPipe();

/** Tasks, and the notifications their reminders make. */
@Controller('v1')
@UseGuards(SessionGuard)
export class TasksController {
  constructor(private readonly tasks: TasksService) {}

  @InApi('tasks:read', 'List tasks')
  @Get('tasks')
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listTasksQuery)) query: ListTasksQuery): Promise<TaskPage> {
    return this.tasks.list(auth, query);
  }

  @Get('tasks/counts')
  counts(@Auth() auth: AuthContext): Promise<TaskCounts> {
    return this.tasks.counts(auth);
  }

  /** 201 when added; 200 when a retry with the same id finds the task already there. */
  @InApi('tasks:write', 'Add a task')
  @Post('tasks')
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createTaskInput)) body: CreateTaskInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Task> {
    const { task, created } = await this.tasks.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return task;
  }

  @InApi('tasks:write', 'Change a task')
  @Patch('tasks/:id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateTaskInput)) body: UpdateTaskInput, @Req() req: FastifyRequest): Promise<Task> {
    return this.tasks.update(auth, id, body, requestMeta(req));
  }

  @InApi('tasks:write', 'Delete a task')
  @Delete('tasks/:id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.tasks.remove(auth, id, requestMeta(req));
  }

  @Get('notifications')
  notifications(@Auth() auth: AuthContext, @Query(new ZodPipe(listNotificationsQuery)) query: ListNotificationsQuery): Promise<NotificationList> {
    return this.tasks.notifications(auth, query.all !== undefined);
  }

  @Post('notifications/read')
  @HttpCode(204)
  markRead(@Auth() auth: AuthContext, @Body(new ZodPipe(readNotificationsInput)) body: ReadNotificationsInput): Promise<void> {
    return this.tasks.markRead(auth, body);
  }
}
