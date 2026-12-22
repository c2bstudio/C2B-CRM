import * as Sentry from '@sentry/node';
import { PgBoss } from 'pg-boss';
import { assertSafeConnection, createDb, takeOverQueue } from '@c2b/db';
import { acceptTraceId, createLogger, newTraceId, runWithTrace } from '@c2b/log';
import { scheduledJobs } from './jobs.js';

const log = createLogger({ service: 'worker', level: process.env.LOG_LEVEL ?? 'info' });
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is not set');

const { db, pool } = createDb({ url, max: 4, applicationName: 'c2b-worker' });
await assertSafeConnection(db, 'worker', { strict: process.env.NODE_ENV === 'production' });
// pg-boss keeps its queue tables in the "pgboss" schema of the same database, which migration 0035 makes and gives to this login.
const boss = new PgBoss({ connectionString: url, schema: 'pgboss', createSchema: false, max: 4, application_name: 'c2b-worker-queue' });
// First line only: driver errors can carry query text.
boss.on('error', (err) => log.error({ error: `${err.name}: ${String(err.message).split('\n')[0]?.slice(0, 200)}` }, 'pg-boss error'));

await boss.start();
for (const job of scheduledJobs) {
  await boss.createQueue(job.name);
  await boss.schedule(job.name, job.cron, undefined, { tz: 'UTC' });
  await boss.work<{ traceId?: unknown }>(job.name, async (batch) => {
    for (const item of batch) {
      // Jobs queued by an API request carry its id (see traced() in @c2b/log).
      const trace = { requestId: acceptTraceId(item.data?.traceId) ?? newTraceId(), job: job.name };
      await runWithTrace(trace, async () => {
        const started = performance.now();
        const ms = () => Math.round(performance.now() - started);
        try {
          const result = await job.run(db);
          log.info({ jobId: item.id, ms: ms(), result }, 'job done');
        } catch (err) {
          const e = err as Error & { cause?: { code?: string } };
          // Postgres code or first line only; never query parameters. pg-boss retries the job.
          log.error({ jobId: item.id, ms: ms(), error: e.cause?.code ? `postgres ${e.cause.code}` : `${e.name}: ${String(e.message).split('\n')[0]?.split('params:')[0]?.slice(0, 200)}` }, 'job failed');
          Sentry.captureException(err, { tags: { job: job.name, requestId: trace.requestId } });
          throw err;
        }
      });
    }
  });
}
// Only now: until here a worker from before migration 0035 could still be needed.
await takeOverQueue(db);
log.info({ jobs: scheduledJobs.map((j) => j.name) }, 'worker running');

const stop = async () => {
  await boss.stop({ graceful: true, timeout: 20_000 });
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
