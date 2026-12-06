import { Body, Controller, Get, Patch, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { updateBusinessInput, type BusinessProfile, type UpdateBusinessInput } from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { requestMeta } from '../auth/session-cookie.js';
import { BusinessService } from './business.service.js';

@Controller('v1/business')
@UseGuards(SessionGuard)
export class BusinessController {
  constructor(private readonly business: BusinessService) {}

  @Get()
  get(@Auth() auth: AuthContext): Promise<BusinessProfile> {
    return this.business.get(auth);
  }

  @Patch()
  update(@Auth() auth: AuthContext, @Body(new ZodPipe(updateBusinessInput)) body: UpdateBusinessInput, @Req() req: FastifyRequest): Promise<BusinessProfile> {
    return this.business.update(auth, body, requestMeta(req));
  }
}
