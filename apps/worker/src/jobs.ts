import { asJobRunner, newId, runWorkflows, sendWebhooks, sql, webhookKey, withoutTenant, type Db } from '@c2b/db';

/** A scheduled job: a queue name, a cron schedule and the work it does. */
export interface ScheduledJob {
  name: string;
  cron: string;
  run(db: Db): Promise<string>;
}

const REMINDER_BATCH = 500;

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
  {
    // Runs again until fewer than a full batch are due, so a backlog clears within the minute.
    name: 'tasks.remind',
    cron: '* * * * *',
    async run(db) {
      let sent = 0;
      for (let round = 0; round < 20; round++) {
        const res = (await asJobRunner(db, (tx) =>
          tx.execute(sql`select send_task_reminders(${REMINDER_BATCH}) as sent`),
        )) as unknown as { rows: { sent: number }[] };
        const n = res.rows[0]?.sent ?? 0;
        sent += n;
        if (n < REMINDER_BATCH) break;
      }
      return `sent ${sent} reminders`;
    },
  },
  {
    // One retainer a transaction; what is left after 500 waits for the next run.
    name: 'retainers.bill',
    cron: '*/5 * * * *',
    async run(db) {
      let billed = 0;
      while (billed < 500) {
        const res = (await asJobRunner(db, (tx) => tx.execute(sql`select bill_next_retainer(${newId()}) as id`))) as unknown as { rows: { id: string | null }[] };
        if (!res.rows[0]?.id) break;
        billed++;
      }
      return `went through ${billed} retainers`;
    },
  },
  {
    // Stops after 50 seconds; the next minute's run goes on from there.
    name: 'workflows.run',
    cron: '* * * * *',
    async run(db) {
      const { started, steps } = await runWorkflows(db);
      return `started ${started} for overdue invoices, took ${steps} steps`;
    },
  },
  {
    // Looks every three seconds for most of the minute, so an event is on its way within seconds.
    name: 'webhooks.send',
    cron: '* * * * *',
    async run(db) {
      const key = webhookKey();
      const until = Date.now() + 50_000;
      let sent = 0;
      while (Date.now() < until) {
        const n = await sendWebhooks(db, key);
        sent += n;
        if (!n) await new Promise((r) => setTimeout(r, 3000));
      }
      return `tried ${sent} webhook deliveries`;
    },
  },
  {
    name: 'webhooks.sweep',
    cron: '23 3 * * *',
    async run(db) {
      const res = (await asJobRunner(db, (tx) => tx.execute(sql`select webhook_sweep() as removed`))) as unknown as { rows: { removed: number }[] };
      return `removed ${res.rows[0]?.removed ?? 0} old webhook deliveries`;
    },
  },
];
