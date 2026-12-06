/**
 * Error tracking and tracing with Sentry (OpenTelemetry underneath: HTTP,
 * Fastify and Postgres spans). Loaded before the app with `node --import`, as
 * Sentry requires for automatic instrumentation in ES modules. Does nothing
 * when SENTRY_DSN is unset.
 */
import * as Sentry from '@sentry/node';
import { scrubEvent } from '@c2b/log';

const dsn = process.env.SENTRY_DSN;
if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV,
    release: process.env.GIT_SHA,
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0.1),
    // Collect no personal data: no user details, cookies, bodies, query strings
    // or query values. scrubEvent() removes anything that slips through.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { allow: ['user-agent', 'content-type'] },
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,   // local variables can hold passwords and tokens
    },
    beforeSend: (event) => scrubEvent(event),
    beforeSendTransaction: (event) => scrubEvent(event),
  });
}
