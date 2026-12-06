import { HttpException, HttpStatus } from '@nestjs/common';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';

/**
 * In-memory limits for the single API process (Doc 5 §07). Cloudflare's edge
 * rule sits in front; durable per-account lockout moves to the rate_limits
 * table when sign-in hardening lands.
 */
const perAccount = new RateLimiterMemory({ keyPrefix: 'signin_acct', points: 5, duration: 15 * 60 });
const perIp = new RateLimiterMemory({ keyPrefix: 'auth_ip', points: 30, duration: 15 * 60 });
/** Slows a spread-out attack on one account from many addresses. */
const perEmail = new RateLimiterMemory({ keyPrefix: 'signin_email', points: 20, duration: 60 * 60 });

export async function limitAuth(ip: string, email?: string): Promise<void> {
  try {
    await perIp.consume(ip);
    if (email) {
      await perAccount.consume(`${ip}:${email}`);
      await perEmail.consume(email);
    }
  } catch (res) {
    if (res instanceof RateLimiterRes) {
      throw new HttpException(
        { error: { code: 'rate_limited', message: `Too many attempts. Try again in ${Math.ceil(res.msBeforeNext / 60000)} minutes.` } },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    throw res;
  }
}

/** A successful sign-in clears that address's failures (not the per-email budget). */
export async function clearAccountLimit(ip: string, email: string): Promise<void> {
  await perAccount.delete(`${ip}:${email}`);
}
