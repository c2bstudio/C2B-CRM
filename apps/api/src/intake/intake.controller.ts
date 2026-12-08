import { Body, Controller, Delete, Get, Headers, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  createIntakeKeyInput, intakeLeadInput,
  type CreateIntakeKeyInput, type IntakeKey, type IntakeLeadInput, type IntakeReceipt, type IssuedIntakeKey,
} from '@c2b/schemas';
import { IdPipe, ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { IntakeService } from './intake.service.js';

const uuid = new IdPipe();

/**
 * Where websites and tools send leads, server to server, with
 * `Authorization: Bearer <intake key>`. No session and no browser CORS.
 */
@Controller('v1/intake')
export class IntakeController {
  constructor(private readonly intake: IntakeService) {}

  /** 201 when the lead is new; 200 when a retry with the same id finds it already made. */
  @Post('leads')
  async lead(@Headers('authorization') authorization: string | undefined, @Body(new ZodPipe(intakeLeadInput)) body: IntakeLeadInput,
    @Req() req: FastifyRequest, @Res({ passthrough: true }) res: FastifyReply): Promise<IntakeReceipt> {
    const secret = /^Bearer\s+(\S+)$/i.exec(authorization ?? '')?.[1];
    const { receipt } = await this.intake.receive(secret, body, requestMeta(req));
    res.status(receipt.created ? 201 : 200);
    return receipt;
  }
}

/** Owners and admins make and revoke the keys, under Settings. */
@Controller('v1/intake-keys')
@UseGuards(SessionGuard)
export class IntakeKeysController {
  constructor(private readonly intake: IntakeService) {}

  @Get()
  list(@Auth() auth: AuthContext): Promise<IntakeKey[]> {
    return this.intake.listKeys(auth);
  }

  @Post()
  issue(@Auth() auth: AuthContext, @Body(new ZodPipe(createIntakeKeyInput)) body: CreateIntakeKeyInput, @Req() req: FastifyRequest): Promise<IssuedIntakeKey> {
    return this.intake.issueKey(auth, body, requestMeta(req));
  }

  /** Revokes rather than deletes, so the audit trail keeps what the key sent. */
  @Delete(':id')
  revoke(@Auth() auth: AuthContext, @Param('id', uuid) id: string, @Req() req: FastifyRequest): Promise<IntakeKey> {
    return this.intake.revokeKey(auth, id, requestMeta(req));
  }
}
