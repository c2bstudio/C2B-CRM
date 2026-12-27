import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import * as Sentry from '@sentry/node';
import type { Logger } from '@c2b/log';

/**
 * Last line of defence for unexpected errors. Clients get a generic message
 * with a reference id, which is the request id, so support can find the
 * exact log lines. Logs get the error type, Postgres code and constraint,
 * but never the failing query's parameters: Drizzle puts them in the message,
 * and they can hold emails, password hashes or tokens.
 */
@Catch()
export class SafeErrorFilter implements ExceptionFilter {
  constructor(private readonly log: Logger) {}

  catch(err: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const reply = http.getResponse<FastifyReply>();
    const req = http.getRequest<FastifyRequest>();

    if (err instanceof HttpException) {
      const body = err.getResponse();
      reply.status(err.getStatus()).send(
        typeof body === 'object' && body !== null && 'error' in body
          ? body
          : { error: { code: 'http_error', message: err.message } },
      );
      return;
    }

    // Text Postgres cannot hold (a null character, half an emoji): the sender's to correct, whichever field it came in.
    const pg = (err as { cause?: { code?: string; message?: string } }).cause;
    if (pg?.code === '22021' || pg?.code === '22P05' || (pg?.code === '22P02' && /for type json/.test(pg.message ?? ''))) {
      reply.status(400).send({ error: { code: 'invalid_input', message: 'The text has a character that cannot be stored. Remove it and try again.' } });
      return;
    }

    // A plan's limit, an unconfirmed address, the emails of a day or someone else's mailbox, refused by the database (migrations 0056, 0057, 0059), whose words are written for the user.
    const limit = (err as { cause?: { code?: string; message?: string } }).cause;
    const said = limit?.code === 'CP001' ? 'plan_limit' : limit?.code === 'CP002' ? 'confirm_email' : limit?.code === 'CP003' ? 'email_limit' : limit?.code === 'CP004' ? 'not_your_mailbox' : null;
    if (said && limit?.message) {
      reply.status(403).send({ error: { code: said, message: limit.message } });
      return;
    }

    const ref = req.id;
    // No-op unless Sentry is configured. The event is scrubbed in instrument.ts.
    Sentry.captureException(err, { tags: { requestId: ref, route: req.routeOptions?.url ?? 'unmatched' } });
    this.log.error({ method: req.method, route: req.routeOptions?.url ?? 'unmatched', error: describe(err) }, 'unhandled error');
    reply.status(500).send({ error: { code: 'internal', message: `Something went wrong. Reference ${ref}` } });
  }
}

export function describe(err: unknown): string {
  const e = err as { name?: string; message?: string; cause?: { code?: string; constraint?: string; message?: string } };
  const cause = e.cause;
  if (cause?.code) {
    return `${e.name ?? 'Error'}: postgres ${cause.code}${cause.constraint ? ` (${cause.constraint})` : ''}`;
  }
  // Keep only the first line and drop anything after "params:".
  const msg = (e.message ?? String(err)).split('\n')[0]?.split('params:')[0]?.slice(0, 200);
  return `${e.name ?? 'Error'}: ${msg}`;
}
