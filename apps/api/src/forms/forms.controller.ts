import { Body, Controller, Get, Header, HttpCode, Param, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createFormInput, submitFormInput, updateFormInput,
  type CreateFormInput, type Form, type FormReceipt, type PublicForm, type SubmitFormInput, type UpdateFormInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { FormsService } from './forms.service.js';

const uuid = new IdPipe();

/** Everyone sees the workspace's forms; owners and admins build them. */
@Controller('v1/forms')
@UseGuards(SessionGuard)
export class FormsController {
  constructor(private readonly forms: FormsService) {}

  @Get()
  list(@Auth() auth: AuthContext): Promise<Form[]> {
    return this.forms.list(auth);
  }

  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Form> {
    return this.forms.get(auth, id);
  }

  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createFormInput)) body: CreateFormInput, @Req() req: FastifyRequest,
    @Res({ passthrough: true }) res: FastifyReply): Promise<Form> {
    const { form, created } = await this.forms.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return form;
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(updateFormInput)) body: UpdateFormInput, @Req() req: FastifyRequest): Promise<Form> {
    return this.forms.update(auth, id, body, requestMeta(req));
  }
}

/** Opened and sent by visitors, without signing in. */
@Controller('v1/public-forms')
export class PublicFormsController {
  constructor(private readonly forms: FormsService) {}

  @Get(':id')
  @Header('cache-control', 'no-store')
  open(@Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<PublicForm> {
    return this.forms.open(id, req.ip);
  }

  @Post(':id/submissions')
  @HttpCode(200)
  submit(@Param('id', uuid) id: string, @Body(new ZodPipe(submitFormInput)) body: SubmitFormInput, @Req() req: FastifyRequest): Promise<FormReceipt> {
    return this.forms.submit(id, body, requestMeta(req));
  }
}
