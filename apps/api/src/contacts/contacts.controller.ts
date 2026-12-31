import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createContactInput, listContactsQuery, updateContactInput,
  type Contact, type ContactPage, type CreateContactInput, type ListContactsQuery, type Journey, type UpdateContactInput,
  importContactsInput, type ImportContactsInput, type RecordImportResult,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { InApi } from '../public-api/api-scope.js';
import { requestMeta } from '../auth/session-cookie.js';
import { ContactsService } from './contacts.service.js';

const uuid = new IdPipe();

@Controller('v1/contacts')
@UseGuards(SessionGuard)
export class ContactsController {
  constructor(private readonly contacts: ContactsService) {}

  @InApi('contacts:read', 'List contacts')
  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listContactsQuery)) query: ListContactsQuery): Promise<ContactPage> {
    return this.contacts.list(auth, query);
  }

  /** A batch of up to 200 sheet rows; owners and admins only. */
  @Post('import')
  @HttpCode(200)
  import(@Auth() auth: AuthContext, @Body(new ZodPipe(importContactsInput)) body: ImportContactsInput, @Req() req: FastifyRequest): Promise<RecordImportResult> {
    return this.contacts.import(auth, body, requestMeta(req));
  }

  @Get(':id/journey')
  journey(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Journey> {
    return this.contacts.journey(auth, id);
  }

  @InApi('contacts:read', 'Get a contact')
  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Contact> {
    return this.contacts.get(auth, id);
  }

  /** 201 when created; 200 when a retry with the same id finds the contact already made. */
  @InApi('contacts:write', 'Add a contact')
  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createContactInput)) body: CreateContactInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Contact> {
    const { contact, created } = await this.contacts.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return contact;
  }

  @InApi('contacts:write', 'Change a contact')
  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateContactInput)) body: UpdateContactInput, @Req() req: FastifyRequest): Promise<Contact> {
    return this.contacts.update(auth, id, body, requestMeta(req));
  }

  @InApi('contacts:write', 'Delete a contact')
  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.contacts.remove(auth, id, requestMeta(req));
  }
}
