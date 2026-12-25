import { Body, Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { pushSubscriptionInput, type PushSetup, type PushSubscriptionInput } from '@c2b/schemas';
import { ZodPipe } from '../zod.pipe.js';
import type { AuthContext } from '../auth/auth.service.js';
import { Auth, SessionGuard } from '../auth/session.guard.js';
import { PushService } from './push.service.js';

@Controller('v1/push')
@UseGuards(SessionGuard)
export class PushController {
  constructor(private readonly push: PushService) {}

  @Get()
  setup(@Auth() auth: AuthContext): PushSetup {
    return this.push.setup(auth);
  }

  @Post('subscriptions')
  @HttpCode(204)
  add(@Auth() auth: AuthContext, @Body(new ZodPipe(pushSubscriptionInput)) body: PushSubscriptionInput): Promise<void> {
    return this.push.add(auth, body.endpoint);
  }

  @Post('subscriptions/remove')
  @HttpCode(204)
  remove(@Auth() auth: AuthContext, @Body(new ZodPipe(pushSubscriptionInput)) body: PushSubscriptionInput): Promise<void> {
    return this.push.remove(auth, body.endpoint);
  }
}
