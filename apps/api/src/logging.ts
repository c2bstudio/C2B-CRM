import type { LoggerService } from '@nestjs/common';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { acceptTraceId, newTraceId, runWithTrace, type Logger, type Trace } from '@c2b/log';
import { isPrivate } from './client-ip.js';

export const REQUEST_ID_HEADER = 'x-request-id';

type TracedRequest = FastifyRequest & { trace?: Trace };

/**
 * The request id: the one the proxy (Cloudflare Tunnel / kamal-proxy) sent,
 * if the request came through a trusted private hop and the id is a plain
 * token; otherwise a new one. Internet clients cannot choose their own id.
 */
export function requestId(req: { headers: Record<string, unknown>; socket?: { remoteAddress?: string } }): string {
  const fromProxy = isPrivate(req.socket?.remoteAddress ?? '') ? acceptTraceId(req.headers[REQUEST_ID_HEADER]) : undefined;
  return fromProxy ?? newTraceId();
}

/** The trace for this request; the session guard adds the workspace and user to it. */
export const traceOf = (req: FastifyRequest): Trace | undefined => (req as TracedRequest).trace;

/**
 * Per request: returns the id as X-Request-Id, runs the handler inside the
 * trace context, and writes one access line when the response is sent. The
 * line has the route pattern, not the URL, so query strings never reach logs.
 */
export function registerRequestLogging(fastify: FastifyInstance, log: Logger): void {
  fastify.addHook('onRequest', (req, reply, done) => {
    (req as TracedRequest).trace = { requestId: req.id };
    reply.header(REQUEST_ID_HEADER, req.id);
    done();
  });
  // After the body is parsed: stream events would otherwise run outside the context.
  fastify.addHook('preValidation', (req, _reply, done) => {
    runWithTrace(traceOf(req)!, done);
  });
  fastify.addHook('onResponse', (req, reply, done) => {
    const trace = traceOf(req) ?? { requestId: req.id };
    const route = req.routeOptions?.url;
    const level = reply.statusCode >= 500 ? 'error' : route === '/health' ? 'debug' : 'info';
    runWithTrace(trace, () =>
      log[level]({ method: req.method, route: route ?? 'unmatched', status: reply.statusCode, ms: Math.round(reply.elapsedTime) }, 'request'),
    );
    done();
  });
}

/** Sends NestJS's own messages (startup, warnings) through the JSON logger. */
export class NestJsonLogger implements LoggerService {
  constructor(private readonly pino: Logger) {}
  log(message: unknown, context?: string) { this.pino.info({ context }, String(message)); }
  error(message: unknown, _trace?: string, context?: string) { this.pino.error({ context }, String(message)); }
  warn(message: unknown, context?: string) { this.pino.warn({ context }, String(message)); }
  debug(message: unknown, context?: string) { this.pino.debug({ context }, String(message)); }
  verbose(message: unknown, context?: string) { this.pino.trace({ context }, String(message)); }
}
