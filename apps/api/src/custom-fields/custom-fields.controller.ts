import { Body, Controller, Get, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createCustomFieldInput, listCustomFieldsQuery, updateCustomFieldInput,
  type CreateCustomFieldInput, type CustomField, type ListCustomFieldsQuery, type UpdateCustomFieldInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { CustomFieldsService } from './custom-fields.service.js';

const uuid = new IdPipe();

/** Settings › Custom fields, and the field list every form reads. */
@Controller('v1/custom-fields')
@UseGuards(SessionGuard)
export class CustomFieldsController {
  constructor(private readonly fields: CustomFieldsService) {}

  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listCustomFieldsQuery)) query: ListCustomFieldsQuery): Promise<CustomField[]> {
    return this.fields.list(auth, query.entity);
  }

  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createCustomFieldInput)) body: CreateCustomFieldInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<CustomField> {
    const { field, created } = await this.fields.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return field;
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateCustomFieldInput)) body: UpdateCustomFieldInput, @Req() req: FastifyRequest): Promise<CustomField> {
    return this.fields.update(auth, id, body, requestMeta(req));
  }
}
