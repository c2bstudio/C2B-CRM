import { isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';

/**
 * Proxies whose forwarding headers are believed: only hops on the same
 * machine or private network (cloudflared and kamal-proxy). A client on the
 * internet cannot set its own IP by sending X-Forwarded-For.
 */
export const TRUSTED_PROXIES = ['loopback', 'linklocal', 'uniquelocal'];

/**
 * The real client IP. Behind Cloudflare Tunnel, Cloudflare puts the visitor's
 * address in CF-Connecting-IP; it is used only when the request came through a
 * trusted proxy hop. Anything that is not a valid IP is ignored, so a forged
 * header can neither pick its own rate-limit bucket nor break the inet column.
 */
export function clientIp(req: FastifyRequest): string {
  const peer = req.socket?.remoteAddress ?? '';
  const viaTrustedProxy = isPrivate(peer);
  const cf = req.headers['cf-connecting-ip'];
  if (viaTrustedProxy && typeof cf === 'string' && isIP(cf.trim())) return cf.trim();
  if (isIP(req.ip)) return req.ip;
  return isIP(peer) ? peer : '0.0.0.0';
}

export function isPrivate(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/, '');
  return (
    v4 === '127.0.0.1' || ip === '::1' ||
    /^10\./.test(v4) || /^192\.168\./.test(v4) || /^172\.(1[6-9]|2\d|3[01])\./.test(v4) ||
    /^169\.254\./.test(v4) || /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip)
  );
}
