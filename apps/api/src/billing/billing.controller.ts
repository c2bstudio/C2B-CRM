import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Req, Res, UseGuards, type RawBodyRequest } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  billingListQuery, cancelSubscriptionQuery, refreshBillingInput, subscribeInput, saveWalletLimitsInput, topUpInput, type BillingChargePage, type BillingListQuery, type BillingOverview, type CancelSubscriptionQuery, type LedgerPage, type Plan, type PlanStatus, type PrintDocument,
  type RefreshBillingInput, type SubscribeInput, type TopUpInput, type SaveWalletLimitsInput,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { limitBilling, limitBillingHook, limitPdfs } from '../auth/rate-limit.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { PdfService, sendPdf } from '../documents/pdf.service.js';
import { BillingService } from './billing.service.js';

@Controller('v1/plans')
export class PlansController {
  constructor(private readonly billing: BillingService) {}

  /** Open to all: the pricing page shows them. */
  @Get()
  list(): Promise<Plan[]> {
    return this.billing.plans();
  }
}

@Controller('v1/billing')
@UseGuards(SessionGuard)
export class BillingController {
  constructor(private readonly billing: BillingService, private readonly pdfs: PdfService) {}

  /** The plan and what is used of it, for everyone in the workspace. The rest is for the account's owners. */
  @Get('plan')
  plan(@Auth() auth: AuthContext): Promise<PlanStatus> {
    return this.billing.status(auth);
  }

  @Get()
  overview(@Auth() auth: AuthContext): Promise<BillingOverview> {
    return this.billing.overview(auth);
  }

  @Post('subscription')
  @HttpCode(200)
  async subscribe(@Auth() auth: AuthContext, @Body(new ZodPipe(subscribeInput)) body: SubscribeInput, @Req() req: FastifyRequest): Promise<{ payUrl: string | null }> {
    await limitBilling(auth.userId);
    return this.billing.subscribe(auth, body, requestMeta(req));
  }

  @Delete('subscription')
  @HttpCode(204)
  async cancel(@Auth() auth: AuthContext, @Query(new ZodPipe(cancelSubscriptionQuery)) query: CancelSubscriptionQuery, @Req() req: FastifyRequest): Promise<void> {
    await limitBilling(auth.userId);
    await this.billing.cancel(auth, query, requestMeta(req));
  }

  @Post('refresh')
  @HttpCode(200)
  async refresh(@Auth() auth: AuthContext, @Body(new ZodPipe(refreshBillingInput)) body: RefreshBillingInput): Promise<BillingOverview> {
    await limitBilling(auth.userId);
    return this.billing.refresh(auth, body);
  }

  @Post('top-ups')
  @HttpCode(200)
  async topUp(@Auth() auth: AuthContext, @Body(new ZodPipe(topUpInput)) body: TopUpInput, @Req() req: FastifyRequest): Promise<{ payUrl: string }> {
    await limitBilling(auth.userId);
    return this.billing.topUp(auth, body, requestMeta(req));
  }

  @Put('wallet')
  wallet(@Auth() auth: AuthContext, @Body(new ZodPipe(saveWalletLimitsInput)) body: SaveWalletLimitsInput, @Req() req: FastifyRequest): Promise<BillingOverview> {
    return this.billing.walletLimits(auth, body, requestMeta(req));
  }

  @Get('ledger')
  ledger(@Auth() auth: AuthContext, @Query(new ZodPipe(billingListQuery)) query: BillingListQuery): Promise<LedgerPage> {
    return this.billing.ledger(auth, query);
  }

  @Get('charges')
  charges(@Auth() auth: AuthContext, @Query(new ZodPipe(billingListQuery)) query: BillingListQuery): Promise<BillingChargePage> {
    return this.billing.charges(auth, query);
  }

  @Get('charges/:id/document')
  document(@Auth() auth: AuthContext, @Param('id', new IdPipe()) id: string): Promise<PrintDocument> {
    return this.billing.chargeDocument(auth, id);
  }

  @Get('charges/:id/pdf')
  async pdf(@Auth() auth: AuthContext, @Param('id', new IdPipe()) id: string, @Res({ passthrough: true }) res: FastifyReply): Promise<Buffer> {
    await limitPdfs(auth.userId);
    return sendPdf(res, await this.pdfs.make(await this.billing.chargeDocument(auth, id)));
  }
}

/** Called by Razorpay, which signs what it sends. */
@Controller('v1/webhooks/billing')
export class BillingWebhookController {
  constructor(private readonly billing: BillingService) {}

  @Post('razorpay')
  @HttpCode(204)
  async receive(@Req() req: RawBodyRequest<FastifyRequest>): Promise<void> {
    await limitBillingHook(req.ip);
    await this.billing.webhook(req.rawBody, req.headers['x-razorpay-signature']);
  }
}
