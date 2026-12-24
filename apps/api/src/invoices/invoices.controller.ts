import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createInvoiceInput, listInvoicesQuery, updateInvoiceInput,
  type CreateInvoiceInput, type Invoice, type InvoicePage, type ListInvoicesQuery, type UpdateInvoiceInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { InApi } from '../public-api/api-scope.js';
import { requestMeta } from '../auth/session-cookie.js';
import { InvoicesService } from './invoices.service.js';

const uuid = new IdPipe();

@Controller('v1/invoices')
@UseGuards(SessionGuard)
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @InApi('invoices:read', 'List invoices')
  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listInvoicesQuery)) query: ListInvoicesQuery): Promise<InvoicePage> {
    return this.invoices.list(auth, query);
  }

  @InApi('invoices:read', 'Get an invoice')
  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Invoice> {
    return this.invoices.get(auth, id);
  }

  /** 201 when created; 200 when a retry with the same id finds the invoice already made. */
  @InApi('invoices:write', 'Add an invoice')
  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createInvoiceInput)) body: CreateInvoiceInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Invoice> {
    const { invoice, created } = await this.invoices.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return invoice;
  }

  @InApi('invoices:write', 'Change an invoice')
  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateInvoiceInput)) body: UpdateInvoiceInput, @Req() req: FastifyRequest): Promise<Invoice> {
    return this.invoices.update(auth, id, body, requestMeta(req));
  }

  @InApi('invoices:write', 'Delete an invoice')
  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.invoices.remove(auth, id, requestMeta(req));
  }
}
