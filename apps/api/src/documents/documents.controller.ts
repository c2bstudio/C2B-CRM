import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createDocumentLinkInput, documentLookInput, documentSettingsInput, openDocumentInput,
  type CreateDocumentLinkInput, type DocumentLink, type DocumentLookInput, type DocumentSettings, type DocumentSettingsInput, type IssuedDocumentLink, type OpenDocumentInput, type PrintDocument,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { limitDocuments, limitPdfs } from '../auth/rate-limit.js';
import { askedHost } from '../brand/host.js';
import { DocumentsService, type DocumentKind } from './documents.service.js';
import { PdfService, sendPdf } from './pdf.service.js';

const uuid = new IdPipe();
const PATH = ':kind(invoices|quotes)/:id';
const kindOf = (path: string): DocumentKind => (path === 'invoices' ? 'invoice' : 'quote');

/** The printed form of invoices and proposals, and the links that share it. */
@Controller('v1')
@UseGuards(SessionGuard)
export class DocumentsController {
  constructor(private readonly documents: DocumentsService, private readonly pdfs: PdfService) {}

  @Get('document-settings')
  settings(@Auth() auth: AuthContext): Promise<DocumentSettings> {
    return this.documents.settings(auth);
  }

  @Put('document-settings')
  saveSettings(@Auth() auth: AuthContext, @Body(new ZodPipe(documentSettingsInput)) body: DocumentSettingsInput, @Req() req: FastifyRequest): Promise<DocumentSettings> {
    return this.documents.saveSettings(auth, body, requestMeta(req));
  }

  @Patch(`${PATH}/look`)
  @HttpCode(204)
  look(@Auth() auth: AuthContext, @Param('kind') kind: string, @Param('id', uuid) id: string, @Body(new ZodPipe(documentLookInput)) body: DocumentLookInput, @Req() req: FastifyRequest): Promise<void> {
    return this.documents.look(auth, kindOf(kind), id, body, requestMeta(req));
  }

  @Get(`${PATH}/document`)
  get(@Auth() auth: AuthContext, @Param('kind') kind: string, @Param('id', uuid) id: string): Promise<PrintDocument> {
    return this.documents.get(auth, kindOf(kind), id);
  }

  @Get(`${PATH}/pdf`)
  async pdf(@Auth() auth: AuthContext, @Param('kind') kind: string, @Param('id', uuid) id: string, @Res({ passthrough: true }) res: FastifyReply): Promise<Buffer> {
    await limitPdfs(auth.userId);
    return sendPdf(res, await this.pdfs.make(await this.documents.get(auth, kindOf(kind), id)));
  }

  @Get(`${PATH}/links`)
  links(@Auth() auth: AuthContext, @Param('kind') kind: string, @Param('id', uuid) id: string): Promise<DocumentLink[]> {
    return this.documents.links(auth, kindOf(kind), id);
  }

  @Post(`${PATH}/links`)
  @Header('cache-control', 'no-store')
  share(@Auth() auth: AuthContext, @Param('kind') kind: string, @Param('id', uuid) id: string,
    @Body(new ZodPipe(createDocumentLinkInput)) body: CreateDocumentLinkInput, @Req() req: FastifyRequest): Promise<IssuedDocumentLink> {
    return this.documents.share(auth, kindOf(kind), id, body, requestMeta(req));
  }

  @Delete(`${PATH}/links/:linkId`)
  @HttpCode(204)
  unshare(@Auth() auth: AuthContext, @Param('kind') kind: string, @Param('id', uuid) id: string, @Param('linkId', uuid) linkId: string,
    @Req() req: FastifyRequest): Promise<void> {
    return this.documents.unshare(auth, kindOf(kind), id, linkId, requestMeta(req));
  }
}

/** Opened by a client with a link, without signing in. The secret comes in the body, so it is never logged. */
@Controller('v1/shared-documents')
export class SharedDocumentsController {
  constructor(private readonly documents: DocumentsService, private readonly pdfs: PdfService) {}

  @Post('open')
  @HttpCode(200)
  @Header('cache-control', 'no-store')
  async open(@Body(new ZodPipe(openDocumentInput)) body: OpenDocumentInput, @Req() req: FastifyRequest): Promise<PrintDocument> {
    await limitDocuments(req.ip);
    return this.documents.open(body.token, askedHost(req));
  }

  @Post('pdf')
  @HttpCode(200)
  async pdf(@Body(new ZodPipe(openDocumentInput)) body: OpenDocumentInput, @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<Buffer> {
    await limitPdfs(req.ip);
    return sendPdf(res, await this.pdfs.make(await this.documents.open(body.token, askedHost(req))));
  }
}
