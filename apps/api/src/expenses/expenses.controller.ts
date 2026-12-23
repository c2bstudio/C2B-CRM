import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createExpenseInput, listExpensesQuery, updateExpenseInput,
  type CreateExpenseInput, type Expense, type ExpensePage, type ListExpensesQuery, type UpdateExpenseInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { ExpensesService } from './expenses.service.js';

const uuid = new IdPipe();

@Controller('v1/expenses')
@UseGuards(SessionGuard)
export class ExpensesController {
  constructor(private readonly expenses: ExpensesService) {}

  @Get()
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listExpensesQuery)) query: ListExpensesQuery): Promise<ExpensePage> {
    return this.expenses.list(auth, query);
  }

  /** 201 when added; 200 when a retry with the same id finds the expense already there. */
  @Post()
  async create(@Auth() auth: AuthContext, @Body(new ZodPipe(createExpenseInput)) body: CreateExpenseInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Expense> {
    const { expense, created } = await this.expenses.create(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return expense;
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id', uuid) id: string,
    @Body(new ZodPipe(updateExpenseInput)) body: UpdateExpenseInput, @Req() req: FastifyRequest): Promise<Expense> {
    return this.expenses.update(auth, id, body, requestMeta(req));
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.expenses.remove(auth, id, requestMeta(req));
  }
}
