import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { unsubscribeInput, type Features, type UnsubscribeInput } from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import { limitEmailFeedback, limitEmailLinks } from '../auth/rate-limit.js';
import { FilesService } from '../files/files.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { GoogleService } from '../google/google.service.js';
import { BillingService } from '../billing/billing.service.js';
import { MailService } from '../inbox/mail.service.js';
import { WhatsappService } from '../whatsapp/whatsapp.service.js';
import { BrandService } from '../brand/brand.service.js';
import { PdfService } from '../documents/pdf.service.js';
import { AiService } from '../ai/ai.service.js';
import { SmsService } from '../sms/sms.service.js';
import { PhoneCodesService } from '../mfa/phone-codes.service.js';
import { EmailService } from './email.service.js';

const linkToken = new ZodPipe(unsubscribeInput.shape.token);

@Controller('v1')
export class EmailController {
  constructor(private readonly email: EmailService, private readonly files: FilesService, private readonly payments: PaymentsService, private readonly billing: BillingService, private readonly google: GoogleService, private readonly mail: MailService, private readonly whatsapp: WhatsappService, private readonly sms: SmsService, private readonly ai: AiService, private readonly brand: BrandService, private readonly pdf: PdfService, private readonly codes: PhoneCodesService) {}

  /** What this server can do, for pages shown before signing in. */
  @Get('features')
  features(): Features {
    return { email: this.email.on, files: this.files.on, payments: this.payments.on, billing: this.billing.on, google: this.google.on, mailIn: this.mail.on, whatsapp: this.whatsapp.on, sms: this.sms.on, ai: this.ai.on, domains: this.brand.webOn, pdf: this.pdf.on, codes: this.codes.on };
  }

  @Post('email/unsubscribe')
  @HttpCode(200)
  async unsubscribe(@Body(new ZodPipe(unsubscribeInput)) body: UnsubscribeInput, @Req() req: FastifyRequest): Promise<{ business: string }> {
    await limitEmailLinks(req.ip);
    return this.email.unsubscribe(body.token);
  }

  /** The "Unsubscribe" button of a mail app (RFC 8058): the address alone says who. */
  @Post('email/unsubscribe/:token')
  @HttpCode(200)
  async oneClick(@Param('token', linkToken) token: string): Promise<Record<string, never>> {
    // Mail services call this for many people from few addresses, and the signature stops guessing: no limit per address.
    await this.email.unsubscribe(token);
    return {};
  }

  /** Called by Amazon SNS, which signs what it sends. */
  @Post('email/ses')
  @HttpCode(204)
  async feedback(@Body() body: unknown, @Req() req: FastifyRequest): Promise<void> {
    await limitEmailFeedback(req.ip);
    await this.email.feedback(body);
  }

  /** Amazon SES took an email for one of our workspaces. */
  @Post('email/inbound')
  @HttpCode(204)
  async inbound(@Body() body: unknown, @Req() req: FastifyRequest): Promise<void> {
    await limitEmailFeedback(req.ip);
    await this.mail.received(body);
  }
}
