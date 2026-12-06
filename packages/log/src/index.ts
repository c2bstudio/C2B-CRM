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
