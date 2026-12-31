import { PaymentsController, RazorpayWebhookController } from './payments/payments.controller.js';
import { PaymentsService } from './payments/payments.service.js';
import { BillingController, BillingWebhookController, PlansController } from './billing/billing.controller.js';
import { BillingService } from './billing/billing.service.js';
import { GoogleController } from './google/google.controller.js';
import { GoogleService } from './google/google.service.js';
import { Module, type DynamicModule } from '@nestjs/common';
import { createDb, type Db } from '@c2b/db';
import { AuthController } from './auth/auth.controller.js';
import { AuthService } from './auth/auth.service.js';
import { SessionGuard } from './auth/session.guard.js';
import { BusinessController } from './business/business.controller.js';
import { BusinessService } from './business/business.service.js';
import type { Config } from './config.js';
import { ContactsController } from './contacts/contacts.controller.js';
import { ContactsService } from './contacts/contacts.service.js';
import { CompaniesController } from './companies/companies.controller.js';
import { CompaniesService } from './companies/companies.service.js';
import { IntakeController, IntakeKeysController } from './intake/intake.controller.js';
import { IntakeService } from './intake/intake.service.js';
import { LeadsController } from './leads/leads.controller.js';
import { LeadsService } from './leads/leads.service.js';
import { SheetSyncController } from './sheet-sync/sheet-sync.controller.js';
import { CustomFieldsController } from './custom-fields/custom-fields.controller.js';
import { CustomFieldsService } from './custom-fields/custom-fields.service.js';
import { TagsController } from './tags/tags.controller.js';
import { TagsService } from './tags/tags.service.js';
import { NotesController } from './notes/notes.controller.js';
import { NotesService } from './notes/notes.service.js';
import { DealsController } from './deals/deals.controller.js';
import { DealsService } from './deals/deals.service.js';
import { SheetSyncService } from './sheet-sync/sheet-sync.service.js';
import { ContractsController } from './contracts/contracts.controller.js';
import { ContractsService } from './contracts/contracts.service.js';
import { QuotesController } from './quotes/quotes.controller.js';
import { QuotesService } from './quotes/quotes.service.js';
import { InvoicesController } from './invoices/invoices.controller.js';
import { InvoicesService } from './invoices/invoices.service.js';
import { ProjectsController } from './projects/projects.controller.js';
import { ProjectsService } from './projects/projects.service.js';
import { WorkflowsController } from './workflows/workflows.controller.js';
import { WorkflowsService } from './workflows/workflows.service.js';
import { InboxController, PublicChatsController } from './inbox/inbox.controller.js';
import { InboxService } from './inbox/inbox.service.js';
import { LiveHub } from './inbox/live.js';
import { WhatsappController, WhatsappWebhookController } from './whatsapp/whatsapp.controller.js';
import { WhatsappService } from './whatsapp/whatsapp.service.js';
import { SmsController, SmsWebhookController } from './sms/sms.controller.js';
import { SmsService } from './sms/sms.service.js';
import { MailController } from './inbox/mail.controller.js';
import { MailService } from './inbox/mail.service.js';
import { PortalAccessController, PortalController, PortalSignInController } from './portal/portal.controller.js';
import { PortalService } from './portal/portal.service.js';
import { SetupController } from './setup/setup.controller.js';
import { SetupService } from './setup/setup.service.js';
import { RetainersController } from './retainers/retainers.controller.js';
import { RetainersService } from './retainers/retainers.service.js';
import { ExpensesController } from './expenses/expenses.controller.js';
import { ExpensesService } from './expenses/expenses.service.js';
import { TasksController } from './tasks/tasks.controller.js';
import { TasksService } from './tasks/tasks.service.js';
import { DocumentsController, SharedDocumentsController } from './documents/documents.controller.js';
import { DocumentsService } from './documents/documents.service.js';
import { PdfService } from './documents/pdf.service.js';
import { FormsController, PublicFormsController } from './forms/forms.controller.js';
import { FormsService } from './forms/forms.service.js';
import { ReportsController } from './reports/reports.controller.js';
import { ReportsService } from './reports/reports.service.js';
import { EmailController } from './email/email.controller.js';
import { EmailService } from './email/email.service.js';
import { HealthController } from './health.controller.js';
import { InvitationsController, MembersController } from './members/members.controller.js';
import { MembersService } from './members/members.service.js';
import { MfaController } from './mfa/mfa.controller.js';
import { PhoneCodesService } from './mfa/phone-codes.service.js';
import { MfaService } from './mfa/mfa.service.js';
import { ProfileController } from './profile/profile.controller.js';
import { ProfileService } from './profile/profile.service.js';
import { LandingController, PublicLandingController } from './landing/landing.controller.js';
import { LandingService } from './landing/landing.service.js';
import { BrandController, HostsController } from './brand/brand.controller.js';
import { BrandService } from './brand/brand.service.js';
import { AiController } from './ai/ai.controller.js';
import { AiService } from './ai/ai.service.js';
import { CampaignsController } from './campaigns/campaigns.controller.js';
import { CampaignsService } from './campaigns/campaigns.service.js';
import { SegmentsController } from './segments/segments.controller.js';
import { SegmentsService } from './segments/segments.service.js';
import { BookingsController, PublicBookingsController } from './bookings/bookings.controller.js';
import { BookingsService } from './bookings/bookings.service.js';
import { AgencyController } from './agency/agency.controller.js';
import { AgencyService } from './agency/agency.service.js';
import { RebillingController } from './agency/rebilling.controller.js';
import { RebillingService } from './agency/rebilling.service.js';
import { PartnerController, PartnersController } from './partners/partners.controller.js';
import { PartnersService } from './partners/partners.service.js';
import { SupportController } from './support/support.controller.js';
import { SupportService } from './support/support.service.js';
import { PushController } from './push/push.controller.js';
import { PushService } from './push/push.service.js';
import { ApiKeysService } from './public-api/api-keys.service.js';
import { McpService } from './public-api/mcp.service.js';
import { OpenApiService } from './public-api/openapi.service.js';
import { ApiKeysController, KeyController, McpController, OpenApiController, WebhooksController } from './public-api/public-api.controller.js';
import { WebhooksService } from './public-api/webhooks.service.js';
import { DiscoveryModule } from '@nestjs/core';
import { FilesController } from './files/files.controller.js';
import { FilesService } from './files/files.service.js';
import { CONFIG, DB } from './tokens.js';

@Module({})
export class AppModule {
  /** `db` lets tests pass an in-process PGlite database instead of a pool. */
  static register(config: Config, db?: Db): DynamicModule {
    return {
      module: AppModule,
      imports: [DiscoveryModule],
      controllers: [HealthController, PartnerController, PartnersController, EmailController, FilesController, AuthController, MfaController, MembersController, InvitationsController, ContactsController, CompaniesController, LeadsController, IntakeController, IntakeKeysController, SheetSyncController, CustomFieldsController, TagsController, NotesController, DealsController, TasksController, RetainersController, WorkflowsController, InboxController, MailController, WhatsappController, WhatsappWebhookController, SmsController, SmsWebhookController, PublicChatsController, SetupController, PortalAccessController, PortalSignInController, PortalController, ExpensesController, QuotesController, ContractsController, InvoicesController, PaymentsController, RazorpayWebhookController, PlansController, BillingController, BillingWebhookController, DocumentsController, SharedDocumentsController, FormsController, PublicFormsController, ReportsController, ProjectsController, ProfileController, BusinessController, ApiKeysController, KeyController, McpController, WebhooksController, OpenApiController, PushController, SupportController, AgencyController, RebillingController, BookingsController, PublicBookingsController, GoogleController, SegmentsController, CampaignsController, AiController, BrandController, HostsController, LandingController, PublicLandingController],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: DB, useValue: db ?? createDb({ url: config.DATABASE_URL, applicationName: 'c2b-api' }).db },
        AuthService,
        PhoneCodesService,
        MfaService,
        MembersService,
        ContactsService,
        CompaniesService,
        LeadsService,
        IntakeService,
        SheetSyncService,
        CustomFieldsService,
        TagsService,
        NotesService,
        DealsService,
        TasksService,
        RetainersService, WorkflowsService, InboxService, MailService, WhatsappService, SmsService, CampaignsService, AiService, BrandService, LiveHub, SetupService, PortalService,
        ExpensesService,
        QuotesService,
        ContractsService,
        InvoicesService,
        PaymentsService, BillingService,
        DocumentsService, PdfService, EmailService, FilesService,
        FormsService,
        ReportsService,
        ProjectsService,
        ProfileService,
        BusinessService,
        PartnersService, ApiKeysService, WebhooksService, OpenApiService, McpService, PushService, SupportService, AgencyService, RebillingService, BookingsService, GoogleService, SegmentsService, LandingService,
        SessionGuard,
      ],
    };
  }
}
