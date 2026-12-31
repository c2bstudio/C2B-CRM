import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createContractInput, listContractsQuery, removeContractQuery, reopenContractInput, sendContractInput, updateContractInput,
  type Contract, type ContractPage, type CreateContractInput, type ListContractsQuery, type RemoveContractQuery, type ReopenContractInput, type SendContractInput, type SentContract, type UpdateContractInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { ContractsService } from './contracts.service.js';

const uuid = new IdPipe();

@Controller('v1/contracts')
@UseGuards(SessionGuard)
export class ContractsController {
  constructor(private readonly contracts: ContractsService) {}

  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listContractsQuery)) query: ListContractsQuery): Promise<ContractPage> {
    return this.contracts.list(auth, query);
  }

  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<Contract> {
    return this.contracts.get(auth, id);
  }

  /** 201 when created; 200 when a retry with the same id finds the contract already made. */
  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createContractInput)) body: CreateContractInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Contract> {
    const { contract, created } = await this.contracts.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return contract;
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(updateContractInput)) body: UpdateContractInput, @Req() req: FastifyRequest): Promise<Contract> {
    return this.contracts.update(auth, id, body, requestMeta(req));
  }

  @Post(':id/send')
  @HttpCode(200)
  send(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(sendContractInput)) body: SendContractInput, @Req() req: FastifyRequest): Promise<SentContract> {
    return this.contracts.send(auth, id, body, requestMeta(req));
  }

  @Post(':id/reopen')
  @HttpCode(200)
  reopen(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(reopenContractInput)) body: ReopenContractInput, @Req() req: FastifyRequest): Promise<Contract> {
    return this.contracts.reopen(auth, id, body.expectedRevision, requestMeta(req));
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Query(new ZodPipe(removeContractQuery)) query: RemoveContractQuery, @Req() req: FastifyRequest): Promise<void> {
    return this.contracts.remove(auth, id, query, requestMeta(req));
  }
}
