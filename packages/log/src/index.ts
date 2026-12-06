import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { pino, type DestinationStream, type Logger } from 'pino';

export type { Logger } from 'pino';

/**
 * Who and what a log line belongs to. Set once per HTTP request or job and
 * added to every log line written while it runs, so one id follows a request
 * through the API, the database and any job it queues. IDs only: never emails
 * or names, which are personal data.
 */
export interface Trace {
  requestId: string;
  workspaceId?: string;
  userId?: string;
  job?: string;
}

const store = new AsyncLocalStorage<Trace>();

/** Runs `fn` with `trace` as the current context, including everything it awaits. */
export const runWithTrace = <T>(trace: Trace, fn: () => T): T => store.run(trace, fn);

/** The current request or job context; mutable so the session guard can add the user. */
export const currentTrace = (): Trace | undefined => store.getStore();

export const newTraceId = (): string => randomUUID();

const TRACE_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/** A trace id from outside (proxy header, job data), or undefined if it is not a plain token. */
export function acceptTraceId(value: unknown): string | undefined {
  return typeof value === 'string' && TRACE_ID.test(value) ? value : undefined;
}

/** Adds the current trace id to job data, so the worker's logs link back to the request. */
export function traced<T extends object>(data: T): T & { traceId?: string } {
  const id = currentTrace()?.requestId;
  return id ? { ...data, traceId: id } : data;
}

/**
 * Keys whose values never reach a log, at the top level and one level down.
 * Code should not log these at all; this catches mistakes.
 */
const SENSITIVE = [
  'password', 'passwordHash', 'password_hash', 'token', 'accessToken', 'refreshToken', 'secret',
  'mfaSecret', 'mfa_secret', 'apiKey', 'authorization', 'cookie', 'set-cookie', 'email',
];
export const REDACT_PATHS = [...SENSITIVE, ...SENSITIVE.map((k) => `*["${k}"]`)];

export interface LoggerOptions {
  service: 'api' | 'worker' | 'migrate';
  level?: string;
  /** Tests pass a stream to capture output; defaults to stdout. */
  destination?: DestinationStream;
}

/**
 * Structured JSON logs (one object per line) for the log collector. pino is
 * the fastest Node logger; the trace mixin adds one context lookup per line.
 */
export function createLogger({ service, level = 'info', destination }: LoggerOptions): Logger {
  return pino(
    {
      level,
      base: { service },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
      mixin() {
        const t = store.getStore();
        return t ? { requestId: t.requestId, workspaceId: t.workspaceId, userId: t.userId, job: t.job } : {};
      },
    },
    destination,
  );
}

/**
 * Strips personal data and secrets from an error-tracking event before it
 * leaves the server: cookies, auth headers, request bodies and query strings,
 * and every user field except the id. Shaped for Sentry events but typed
 * loosely so this package stays dependency-free.
 */
export function scrubEvent<E extends Record<string, any>>(event: E): E {
  const req = event.request;
  if (req) {
    delete req.cookies;
    delete req.data;
    delete req.query_string;
    if (typeof req.url === 'string') req.url = req.url.split('?')[0];
    if (req.headers) {
      for (const h of Object.keys(req.headers)) {
        if (/^(authorization|cookie|x-api-key|cf-connecting-ip|x-forwarded-for)$/i.test(h)) delete req.headers[h];
      }
    }
  }
  // Drizzle puts query parameters (emails, password hashes) in error messages.
  for (const ex of event.exception?.values ?? []) {
    if (typeof ex.value === 'string') ex.value = ex.value.split('params:')[0]!.slice(0, 500);
  }
  if (typeof event.message === 'string') (event as Record<string, unknown>).message = event.message.split('params:')[0];
  if (event.user) (event as Record<string, unknown>).user = event.user.id ? { id: event.user.id } : undefined;
  const trace = currentTrace();
  if (trace) {
    (event as Record<string, any>).tags = { ...event.tags, requestId: trace.requestId, ...(trace.workspaceId && { workspaceId: trace.workspaceId }), ...(trace.job && { job: trace.job }) };
  }
  return event;
}
