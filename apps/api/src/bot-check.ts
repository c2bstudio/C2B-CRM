import { BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { readText } from '@c2b/db';
import type { Config } from './config.js';

/**
 * Asks Cloudflare Turnstile whether a person passed its check; nothing to ask
 * while no key is set. When Cloudflare does not answer, or does not know our
 * key (our fault, not the visitor's), `ifDown` decides: a
 * client's enquiry is let through (its other guards remain), a new account is not.
 * Without a token Cloudflare is asked all the same where 'allow' is given: when it is down, the page could not get one.
 */
export async function botCheck(config: Config, token: string | undefined, ip: string | undefined, ifDown: 'allow' | 'refuse'): Promise<void> {
  if (!config.TURNSTILE_SECRET_KEY) return;
  const failed = () => new BadRequestException({ error: { code: 'bot_check', message: 'We could not tell that you are a person. Wait for the check to finish, or reload the page if you see none, then try again.' } });
  if (!token && ifDown === 'refuse') throw failed();
  let ok: boolean;
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: config.TURNSTILE_SECRET_KEY, response: token ?? '', ...(ip && { remoteip: ip }) }),
    });
    const said = JSON.parse(await readText(res, 100_000)) as { success?: unknown; 'error-codes'?: unknown };
    const codes: unknown[] = Array.isArray(said['error-codes']) ? said['error-codes'] : [];
    const badKey = codes.includes('invalid-input-secret') || codes.includes('missing-input-secret');
    if (badKey) new Logger('BotCheck').error('Cloudflare does not accept TURNSTILE_SECRET_KEY, so visitors are not checked');
    if (typeof said.success !== 'boolean' || res.status >= 500 || badKey || codes.includes('internal-error')) throw new Error('no answer');
    ok = said.success;
  } catch {
    if (ifDown === 'allow') return;
    throw new ServiceUnavailableException({ error: { code: 'bot_check_down', message: 'The check that you are a person is not answering. Try again in a minute.' } });
  }
  if (!ok) throw failed();
}
