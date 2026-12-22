import type { FastifyReply, FastifyRequest } from 'fastify';
import type { SessionIssued } from '@c2b/schemas';
import { clientIp } from '../client-ip.js';
import { isLocal, type Config } from '../config.js';
import type { IssuedSession, RequestMeta } from './auth.service.js';
import { SESSION_COOKIE } from './session.guard.js';

export const requestMeta = (req: FastifyRequest & { apiKeyId?: string }): RequestMeta => ({ ip: clientIp(req), userAgent: req.headers['user-agent'], apiKeyId: req.apiKeyId });

/** Sets the httpOnly cookie for the web app and returns the token for the mobile app. */
export function sendSession(res: FastifyReply, s: IssuedSession, config: Config): SessionIssued {
  res.setCookie(SESSION_COOKIE, s.token, {
    httpOnly: true,
    secure: !isLocal(config),
    sameSite: 'lax',
    path: '/',
    expires: s.expiresAt,
  });
  return { token: s.token, expiresAt: s.expiresAt.toISOString(), ...(s.invite && { invite: s.invite }) };
}
