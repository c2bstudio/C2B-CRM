import { sql, withoutTenant, type Db } from '@c2b/db';

/** A scheduled job: a queue name, a cron schedule and the work it does. */
export interface ScheduledJob {
  name: string;
  cron: string;
  run(db: Db): Promise<string>;
}

export const scheduledJobs: ScheduledJob[] = [
  {
    // Sessions live in Postgres instead of Redis; expired rows are removed hourly.
    name: 'sessions.sweep',
    cron: '7 * * * *',
    async run(db) {
      // Sessions are protected by row-level security; the sweep goes through
      // the narrow auth_sweep_sessions() function instead of a broad delete.
      const res = (await withoutTenant(db, (tx) =>
        tx.execute(sql`select auth_sweep_sessions() as removed`),
      )) as unknown as { rows: { removed: number }[] };
      return `removed ${res.rows[0]?.removed ?? 0} expired sessions`;
    },
  },
];
