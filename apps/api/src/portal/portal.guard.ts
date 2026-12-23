import { createParamDecorator, Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { currentTrace } from '@c2b/log';
import { PortalService, type PortalContext } from './portal.service.js';

/** Not the staff cookie: the same person can be signed in to both. */
export const PORTAL_COOKIE = 'portal_session';
type PortalRequest = FastifyRequest & { portal?: PortalContext };
const signInRequired = () => new UnauthorizedException({ error: { code: 'unauthorized', message: 'Sign in required' } });

@Injectable()
export class PortalGuard implements CanActivate {
  constructor(private readonly portal: PortalService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<PortalRequest>();
    const token = req.cookies?.[PORTAL_COOKIE];
    const found = token ? await this.portal.resolve(token) : null;
    if (!found) throw signInRequired();
    req.portal = found;
    const trace = currentTrace();
    if (trace) Object.assign(trace, { workspaceId: found.workspaceId });
    return true;
  }
}

/** The signed-in client, set by PortalGuard. */
export const Portal = createParamDecorator((_: unknown, ctx: ExecutionContext): PortalContext => {
  const req = ctx.switchToHttp().getRequest<PortalRequest>();
  if (!req.portal) throw signInRequired();
  return req.portal;
});
