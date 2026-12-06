import { ConflictException, createParamDecorator, Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { currentTrace } from '@c2b/log';
import { AuthService, type AuthContext } from './auth.service.js';

export const SESSION_COOKIE = 'crm_session';
/**
 * The workspace a browser tab is showing. If another tab has since moved the
 * session to a different workspace, the request is refused rather than
 * applied to a workspace the person is not looking at.
 */
export const WORKSPACE_HEADER = 'x-workspace-id';

type AuthedRequest = FastifyRequest & { auth?: AuthContext };

/** Web sends the session cookie; the mobile app sends the same token as a bearer header. */
export function sessionToken(req: FastifyRequest): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7).trim() || undefined;
  return req.cookies?.[SESSION_COOKIE];
}

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const token = sessionToken(req);
    if (!token) throw new UnauthorizedException({ error: { code: 'unauthorized', message: 'Sign in required' } });
    req.auth = await this.auth.resolve(token);
    const shown = req.headers[WORKSPACE_HEADER];
    if (typeof shown === 'string' && shown !== req.auth.workspaceId) {
      throw new ConflictException({ error: { code: 'workspace_changed', message: 'You switched workspace in another tab. Reloading this one.' } });
    }
    // From here on, every log line for this request names the workspace and user.
    const trace = currentTrace();
    if (trace) Object.assign(trace, { workspaceId: req.auth.workspaceId, userId: req.auth.userId });
    return true;
  }
}

/** The signed-in user, workspace and role, set by SessionGuard. */
export const Auth = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthContext => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  if (!req.auth) throw new UnauthorizedException({ error: { code: 'unauthorized', message: 'Sign in required' } });
  return req.auth;
});
