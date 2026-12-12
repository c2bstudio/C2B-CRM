import { Body, Controller, Delete, Get, HttpCode, Post, Put, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { sheetConnectionInput, type SheetConnection, type SheetConnectionInput, type SheetSyncResult } from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { SheetSyncService } from './sheet-sync.service.js';

/** Owners and admins connect the workspace's Google Sheet, under Settings. */
@Controller('v1/sheet-sync')
@UseGuards(SessionGuard)
export class SheetSyncController {
  constructor(private readonly sheet: SheetSyncService) {}

  /** The connection, or null when no sheet is connected. */
  @Get()
  async get(@Auth() auth: AuthContext): Promise<{ connection: SheetConnection | null }> {
    return { connection: await this.sheet.get(auth) };
  }

  @Put()
  connect(@Auth() auth: AuthContext, @Body(new ZodPipe(sheetConnectionInput)) body: SheetConnectionInput, @Req() req: FastifyRequest): Promise<SheetConnection> {
    return this.sheet.connect(auth, body, requestMeta(req));
  }

  @Delete()
  @HttpCode(204)
  disconnect(@Auth() auth: AuthContext, @Req() req: FastifyRequest): Promise<void> {
    return this.sheet.disconnect(auth, requestMeta(req));
  }

  @Post('run')
  @HttpCode(200)
  run(@Auth() auth: AuthContext): Promise<SheetSyncResult> {
    return this.sheet.syncNow(auth);
  }
}
