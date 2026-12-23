import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import {
  anyUuidParam, billingListQuery, partnerCourseInput, partnerPayoutInput, partnerReferralInput, rebillingReportQuery, removePartnerReferralInput, updatePartnerInput,
  type BillingListQuery, type PartnerAccount, type PartnerCourse, type PartnerCourseInput, type PartnerCourseResult, type PartnerEntryPage, type PartnerHome, type PartnerPayout, type PartnerPayoutInput,
  type PartnerPayoutRow, type PartnerReferralInput, type PartnerRow, type RebillingReportQuery, type RemovePartnerReferralInput, type UpdatePartnerInput,
} from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { PartnersService } from './partners.service.js';

const uuid = new ZodPipe(anyUuidParam);

/** What an agency sees of the programme. */
@Controller('v1/partner')
@UseGuards(SessionGuard)
export class PartnerController {
  constructor(private readonly partners: PartnersService) {}

  @Get()
  home(@Auth() auth: AuthContext): Promise<PartnerHome> {
    return this.partners.home(auth);
  }

  /** Joining twice changes nothing. */
  @Post()
  @HttpCode(200)
  join(@Auth() auth: AuthContext, @Req() req: FastifyRequest): Promise<PartnerHome> {
    return this.partners.join(auth, requestMeta(req));
  }

  @Get('accounts')
  accounts(@Auth() auth: AuthContext): Promise<PartnerAccount[]> {
    return this.partners.accounts(auth);
  }

  @Get('entries')
  entries(@Auth() auth: AuthContext, @Query(new ZodPipe(billingListQuery)) query: BillingListQuery): Promise<PartnerEntryPage> {
    return this.partners.entries(auth, query);
  }

  @Get('payouts')
  payouts(@Auth() auth: AuthContext): Promise<PartnerPayout[]> {
    return this.partners.payouts(auth);
  }

  @Get('course')
  course(@Auth() auth: AuthContext): PartnerCourse {
    return this.partners.course(auth);
  }

  @Post('course')
  @HttpCode(200)
  answer(@Auth() auth: AuthContext, @Body(new ZodPipe(partnerCourseInput)) body: PartnerCourseInput, @Req() req: FastifyRequest): Promise<PartnerCourseResult> {
    return this.partners.answer(auth, body, requestMeta(req));
  }
}

/** For the workspace that runs the product only. */
@Controller('v1/partners')
@UseGuards(SessionGuard)
export class PartnersController {
  constructor(private readonly partners: PartnersService) {}

  @Get()
  list(@Auth() auth: AuthContext): Promise<PartnerRow[]> {
    return this.partners.list(auth);
  }

  @Get('payouts')
  report(@Auth() auth: AuthContext, @Query(new ZodPipe(rebillingReportQuery)) query: RebillingReportQuery): Promise<PartnerPayoutRow[]> {
    return this.partners.report(auth, query);
  }

  /** For a link that was lost: credits an account to a partner, with what it has paid so far. */
  @Post('referrals')
  @HttpCode(204)
  attribute(@Auth() auth: AuthContext, @Body(new ZodPipe(partnerReferralInput)) body: PartnerReferralInput, @Req() req: FastifyRequest): Promise<void> {
    return this.partners.attribute(auth, body, requestMeta(req));
  }

  @Post('referrals/remove')
  @HttpCode(204)
  detach(@Auth() auth: AuthContext, @Body(new ZodPipe(removePartnerReferralInput)) body: RemovePartnerReferralInput, @Req() req: FastifyRequest): Promise<void> {
    return this.partners.detach(auth, body.email, requestMeta(req));
  }

  /** Notes a transfer that was made at the bank. */
  @Post(':id/payouts')
  @HttpCode(204)
  pay(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(partnerPayoutInput)) body: PartnerPayoutInput, @Req() req: FastifyRequest): Promise<void> {
    return this.partners.pay(auth, id, body, requestMeta(req));
  }

  @Patch(':id')
  @HttpCode(204)
  stop(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(updatePartnerInput)) body: UpdatePartnerInput, @Req() req: FastifyRequest): Promise<void> {
    return this.partners.stop(auth, id, body.stopped, requestMeta(req));
  }
}
