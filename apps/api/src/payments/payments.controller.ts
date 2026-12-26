import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Req, Res, UseGuards, type RawBodyRequest } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  addPaymentInput, addRefundInput, cancelPaymentLinkQuery, createPaymentLinkInput, listPaymentsQuery, removePaymentAccountQuery, removePaymentQuery, savePaymentAccountInput,
  type AddPaymentInput, type AddRefundInput, type CancelPaymentLinkQuery, type CreatePaymentLinkInput, type InvoicePayments, type ListPaymentsQuery, type Payment, type PaymentAccount, type PaymentLink, type PaymentPage, type RemovePaymentAccountQuery, type RemovePaymentQuery, type SavePaymentAccountInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { limitPaymentCalls, limitPaymentKeys } from '../auth/rate-limit.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { PaymentsService } from './payments.service.js';

const uuid = new IdPipe();

@Controller('v1')
@UseGuards(SessionGuard)
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get('payment-account')
  account(@Auth() auth: AuthContext): Promise<{ account: PaymentAccount | null }> {
    return this.payments.account(auth);
  }

  @Put('payment-account')
  async saveAccount(@Auth() auth: AuthContext, @Body(new ZodPipe(savePaymentAccountInput)) body: SavePaymentAccountInput, @Req() req: FastifyRequest): Promise<PaymentAccount> {
    await limitPaymentKeys(auth.userId);
    return this.payments.saveAccount(auth, body, requestMeta(req));
  }

  @Delete('payment-account')
  @HttpCode(204)
  disconnect(@Auth() auth: AuthContext, @Query(new ZodPipe(removePaymentAccountQuery)) query: RemovePaymentAccountQuery, @Req() req: FastifyRequest): Promise<void> {
    return this.payments.disconnect(auth, query.expectedRevision, requestMeta(req));
  }

  @Get('payments')
  list(@Auth() auth: AuthContext, @Query(new ZodPipe(listPaymentsQuery)) query: ListPaymentsQuery): Promise<PaymentPage> {
    return this.payments.list(auth, query);
  }

  /** 201 when added; 200 when a retry with the same id finds it already there. */
  @Post('payments')
  async add(@Auth() auth: AuthContext, @Body(new ZodPipe(addPaymentInput)) body: AddPaymentInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Payment> {
    const { payment, created } = await this.payments.add(auth, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return payment;
  }

  @Delete('payments/:id')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Query(new ZodPipe(removePaymentQuery)) query: RemovePaymentQuery, @Req() req: FastifyRequest): Promise<void> {
    return this.payments.remove(auth, id, query.refundedPaise, requestMeta(req));
  }

  @Post('payments/:id/refunds')
  @HttpCode(200)
  refund(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(addRefundInput)) body: AddRefundInput, @Req() req: FastifyRequest): Promise<Payment> {
    return this.payments.refund(auth, id, body, requestMeta(req));
  }

  @Get('invoices/:id/payments')
  ofInvoice(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<InvoicePayments> {
    return this.payments.ofInvoice(auth, id);
  }

  @Post('invoices/:id/payment-link')
  async createLink(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(createPaymentLinkInput)) body: CreatePaymentLinkInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<PaymentLink> {
    const { link, created } = await this.payments.createLink(auth, id, body, requestMeta(req));
    res.status(created ? 201 : 200);
    return link;
  }

  /** Names the link that was on the screen: someone may have made another one since. */
  @Delete('invoices/:id/payment-link/:linkId')
  @HttpCode(204)
  cancelLink(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Param('linkId', uuid) linkId: string,
    @Query(new ZodPipe(cancelPaymentLinkQuery)) query: CancelPaymentLinkQuery, @Req() req: FastifyRequest): Promise<void> {
    return this.payments.cancelLink(auth, id, linkId, !!query.cancelledThere, requestMeta(req));
  }
}

/** Called by Razorpay, which signs what it sends. */
@Controller('v1/webhooks/razorpay')
export class RazorpayWebhookController {
  constructor(private readonly payments: PaymentsService) {}

  @Post(':id')
  @HttpCode(204)
  async receive(@Param('id', uuid) id: string, @Req() req: RawBodyRequest<FastifyRequest>): Promise<void> {
    await limitPaymentCalls(id, req.ip);
    await this.payments.webhook(id, req.rawBody, req.headers['x-razorpay-signature']);
  }
}
