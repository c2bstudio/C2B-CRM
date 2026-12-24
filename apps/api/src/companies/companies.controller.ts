import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createCompanyInput, listCompaniesQuery, updateCompanyInput,
  type Company, type CompanyPage, type CreateCompanyInput, type ListCompaniesQuery, type UpdateCompanyInput,
  importCompaniesInput, type ImportCompaniesInput, type RecordImportResult,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { InApi } from '../public-api/api-scope.js';
import { requestMeta } from '../auth/session-cookie.js';
import { CompaniesService } from './companies.service.js';

const uuid = new IdPipe();

@Controller('v1/companies')
@UseGuards(SessionGuard)
export class CompaniesController {
  constructor(private readonly companies: CompaniesService) {}

  @InApi('companies:read', 'List companies')
  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listCompaniesQuery)) query: ListCompaniesQuery): Promise<CompanyPage> {
    return this.companies.list(auth, query);
  }

  /** A batch of up to 200 sheet rows; owners and admins only. */
  @Post('import')
  @HttpCode(200)
  import(@Auth() auth: AuthContext, @Body(new ZodPipe(importCompaniesInput)) body: ImportCompaniesInput, @Req() req: FastifyRequest): Promise<RecordImportResult> {
    return this.companies.import(auth, body, requestMeta(req));
  }

  @InApi('companies:read', 'Get a company')
  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Company> {
    return this.companies.get(auth, id);
  }

  /** 201 when created; 200 when a retry with the same id finds the company already made. */
  @InApi('companies:write', 'Add a company')
  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createCompanyInput)) body: CreateCompanyInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Company> {
    const { company, created } = await this.companies.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return company;
  }

  @InApi('companies:write', 'Change a company')
  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateCompanyInput)) body: UpdateCompanyInput, @Req() req: FastifyRequest): Promise<Company> {
    return this.companies.update(auth, id, body, requestMeta(req));
  }

  @InApi('companies:write', 'Delete a company')
  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.companies.remove(auth, id, requestMeta(req));
  }
}
