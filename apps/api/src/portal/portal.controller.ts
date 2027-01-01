import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  signContractInput, type PortalContractView, type SignContractInput,
  portalAnswerInput, portalCodeInput, portalInviteInput, portalLinkInput, portalPasswordInput, portalSetupInput, portalSignInInput,
  type ClientAnswer, type FileLink, type IssuedPortalLink, type MfaSetup, type PortalAccess, type PortalAnswerInput, type PortalCodeInput, type PortalEntry, type PortalHome, type PortalInviteInput, type PortalLinkInput, type PortalLinkPreview,
  type PortalPasswordInput, type PortalSetupInput, type PortalSignInInput, type PrintDocument,
} from '@c2b/schemas';
import { askedHost } from '../brand/host.js';
import { CONFIG } from '../tokens.js';
import { isLocal, type Config } from '../config.js';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { limitPdfs, limitPortalAnswers, limitPortalLinks, limitPortalSignIn } from '../auth/rate-limit.js';
import { PdfService, sendPdf } from '../documents/pdf.service.js';
import { Portal, PORTAL_COOKIE, PortalGuard } from './portal.guard.js';
import { PortalService, type PortalContext, type PortalSession } from './portal.service.js';

const uuid = new IdPipe();

/** The team's side: giving a contact access, and reading what clients answered. */
@Controller('v1')
@UseGuards(SessionGuard)
export class PortalAccessController {
  constructor(private readonly portal: PortalService) {}

  @Get('contacts/:id/portal')
  access(@Auth() auth: AuthContext, @Param('id', uuid) id: string): Promise<{ access: PortalAccess | null }> {
    return this.portal.access(auth, id);
  }

  @Post('contacts/:id/portal')
  @HttpCode(200)
  @Header('cache-control', 'no-store')
  invite(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Body(new ZodPipe(portalInviteInput)) body: PortalInviteInput, @Req() req: FastifyRequest): Promise<IssuedPortalLink> {
    return this.portal.invite(auth, id, body?.checkedEmail, requestMeta(req));
  }

  @Delete('contacts/:id/portal')
  @HttpCode(204)
  revoke(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.portal.revoke(auth, id, requestMeta(req));
  }

  @Delete('contacts/:id/portal/2fa')
  @HttpCode(204)
  clearMfa(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<void> {
    return this.portal.clearMfa(auth, id, requestMeta(req));
  }

  @Get(':kind(projects|quotes)/:id/answers')
  answers(@Auth() auth: AuthContext, @Param('kind') kind: 'projects' | 'quotes', @Param('id', uuid) id: string): Promise<ClientAnswer[]> {
    return this.portal.answers(auth, kind, id);
  }
}

/** Signing in to the portal. Links come in the body, so they are never logged. */
@Controller('v1/portal')
export class PortalSignInController {
  constructor(private readonly portal: PortalService, @Inject(CONFIG) private readonly config: Config) {}

  @Post('sign-in')
  @HttpCode(200)
  async signIn(@Body(new ZodPipe(portalSignInInput)) body: PortalSignInInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<PortalEntry> {
    await limitPortalSignIn(req.ip, `${body.workspaceId.toLowerCase()}:${body.email}`);
    return this.send(res, await this.portal.signIn(body));
  }

  @Post('link/open')
  @HttpCode(200)
  @Header('cache-control', 'no-store')
  async openLink(@Body(new ZodPipe(portalLinkInput)) body: PortalLinkInput, @Req() req: FastifyRequest): Promise<PortalLinkPreview> {
    await limitPortalLinks(req.ip);
    return this.portal.openLink(body.token, askedHost(req));
  }

  @Post('link/use')
  @HttpCode(200)
  async useLink(@Body(new ZodPipe(portalPasswordInput)) body: PortalPasswordInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<PortalEntry> {
    await limitPortalLinks(req.ip);
    return this.send(res, await this.portal.useLink(body.token, body.password));
  }

  @Post('sign-out')
  @HttpCode(204)
  async signOut(@Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<void> {
    const token = req.cookies?.[PORTAL_COOKIE];
    if (token) await this.portal.signOut(token);
    res.clearCookie(PORTAL_COOKIE, { path: '/' });
  }

  private send(res: FastifyReply, s: PortalSession): PortalEntry {
    if (s.token) res.setCookie(PORTAL_COOKIE, s.token, { httpOnly: true, secure: !isLocal(this.config), sameSite: 'lax', path: '/', maxAge: 30 * 86_400 });
    else res.clearCookie(PORTAL_COOKIE, { path: '/' });
    return { workspaceId: s.workspaceId };
  }
}

/** What a signed-in client sees and answers. */
@Controller('v1/portal')
@UseGuards(PortalGuard)
export class PortalController {
  constructor(private readonly portal: PortalService, private readonly pdfs: PdfService) {}

  @Get()
  @Header('cache-control', 'no-store')
  home(@Portal() client: PortalContext): Promise<PortalHome> {
    return this.portal.home(client);
  }

  @Get(':kind(invoices|quotes)/:id')
  @Header('cache-control', 'no-store')
  document(@Portal() client: PortalContext, @Param('kind') kind: string, @Param('id', uuid) id: string): Promise<PrintDocument> {
    return this.portal.document(client, kind === 'invoices' ? 'invoice' : 'quote', id);
  }

  @Get(':kind(invoices|quotes)/:id/pdf')
  async pdf(@Portal() client: PortalContext, @Param('kind') kind: string, @Param('id', uuid) id: string, @Res({ passthrough: true }) res: FastifyReply): Promise<Buffer> {
    await limitPdfs(client.portalUserId);
    return sendPdf(res, await this.pdfs.make(await this.portal.document(client, kind === 'invoices' ? 'invoice' : 'quote', id)));
  }

  @Get('contracts/:id')
  @Header('cache-control', 'no-store')
  contract(@Portal() client: PortalContext, @Param('id', uuid) id: string): Promise<PortalContractView> {
    return this.portal.contract(client, id);
  }

  @Post('contracts/:id/sign')
  @HttpCode(204)
  async sign(@Portal() client: PortalContext, @Param('id', uuid) id: string, @Body(new ZodPipe(signContractInput)) body: SignContractInput, @Req() req: FastifyRequest): Promise<void> {
    await limitPortalAnswers(client.portalUserId);
    await this.portal.sign(client, id, body, requestMeta(req));
  }

  @Get('files/:id/link')
  @Header('cache-control', 'no-store')
  file(@Portal() client: PortalContext, @Param('id', uuid) id: string): Promise<FileLink> {
    return this.portal.file(client, id);
  }

  @Post('2fa/setup')
  @HttpCode(200)
  @Header('cache-control', 'no-store')
  async startMfa(@Portal() client: PortalContext, @Body(new ZodPipe(portalSetupInput)) body: PortalSetupInput, @Req() req: FastifyRequest): Promise<MfaSetup> {
    await limitPortalSignIn(req.ip, `2fa:${client.portalUserId}`);
    return this.portal.startMfa(client, body.userId);
  }

  /** Both ways need a code, so a stolen session cannot turn it off. */
  @Post('2fa/:to(enable|disable)')
  @HttpCode(204)
  async turnMfa(@Portal() client: PortalContext, @Param('to') to: string, @Body(new ZodPipe(portalCodeInput)) body: PortalCodeInput, @Req() req: FastifyRequest): Promise<void> {
    await limitPortalSignIn(req.ip, `2fa:${client.portalUserId}`);
    await this.portal.turnMfa(client, to === 'enable', body);
  }

  @Post('answers')
  @HttpCode(204)
  async answer(@Portal() client: PortalContext, @Body(new ZodPipe(portalAnswerInput)) body: PortalAnswerInput, @Req() req: FastifyRequest): Promise<void> {
    await limitPortalAnswers(client.portalUserId);
    await this.portal.answer(client, body, requestMeta(req));
  }
}
