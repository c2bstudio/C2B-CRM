import { asJobRunner, checkFiles, clamScan, billingKeys, credentialsKey, emailSetup, googleSetup, inboundSetup, metaSecrets, newId, noteProviderSecrets, proveInbound, providerSecrets, pushKey, readInbound, readMailboxes, readWhatsapp, removeFiles, runBilling, runBillingRefunds, runCalendar, runPaymentLinks, runWorkflows, scannerSetup, sendAnswers, sendEmails, sendWhatsapp, syncWhatsapp, runCampaigns, sendSms, settleSms, smsSetup, sendPushes, sendWebhooks, sql, storageSetup, webhookKey, withoutTenant, type Db, type MailSetup, checkDomains, cloudflareSetup } from '@c2b/db';

/** A scheduled job: a queue name, a cron schedule and the work it does. */
export interface ScheduledJob {
  name: string;
  cron: string;
  run(db: Db): Promise<string>;
}

const REMINDER_BATCH = 500;

/** Looks for work every three seconds until the next minute's run takes over, so what is new goes out within seconds. */
async function forMostOfAMinute(work: () => Promise<number>): Promise<number> {
  const until = Date.now() + 50_000;
  let done = 0;
  let trouble: unknown;
  while (Date.now() < until) {
    // Trouble with one address or workspace does not hold up the others; the job still says so at the end.
    const n = await work().catch((err: unknown) => { trouble ??= err ?? new Error('failed'); return 0; });
    done += n;
    if (!n) await new Promise((r) => setTimeout(r, 3000));
  }
  if (trouble) throw trouble;
  return done;
}

const mailSetup = (): MailSetup => ({ google: googleSetup(), key: credentialsKey(), storage: storageSetup(), inbound: inboundSetup() });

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
    name: 'clients.unpaid',
    cron: '10 * * * *',
    async run(db) {
      const res = (await asJobRunner(db, (tx) => tx.execute(sql`select rebill_unpaid() as n`))) as unknown as { rows: { n: number }[] };
      return `told about ${res.rows[0]?.n ?? 0} unpaid client bills`;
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
    name: 'webhooks.send',
    cron: '* * * * *',
    async run(db) {
      const key = webhookKey();
      return `tried ${await forMostOfAMinute(() => sendWebhooks(db, key))} webhook deliveries`;
    },
  },
  {
    // Makes, cancels and checks Razorpay links.
    name: 'payments.links',
    cron: '* * * * *',
    async run(db) {
      const key = credentialsKey();
      return key ? `went through ${await forMostOfAMinute(() => runPaymentLinks(db, key))} payment links` : 'payments are not set up';
    },
  },
  {
    // Writes booked, moved and cancelled meetings to Google calendars.
    name: 'calendar.write',
    cron: '* * * * *',
    async run(db) {
      const key = credentialsKey();
      const google = googleSetup();
      return key && google ? `went through ${await forMostOfAMinute(() => runCalendar(db, google, key))} calendar changes` : 'Google is not set up';
    },
  },
  {
    // Brings in new mail from connected mailboxes and from the workspaces' own addresses.
    name: 'mail.read',
    cron: '* * * * *',
    async run(db) {
      const setup = mailSetup();
      if (!setup.google && !setup.inbound) return 'mail is not set up';
      let failed = 0;
      const read = await forMostOfAMinute(async () => {
        const [boxes, mail] = [await readMailboxes(db, setup), await readInbound(db, setup)];
        failed += mail.failed;
        return boxes + mail.read;
      });
      // Amazon took these for us: nobody else will tell that they are not in the inbox.
      if (failed) throw new Error(`${failed} times an email to a workspace could not be read; it is tried again for as long as the bucket keeps it`);
      return `read ${read} mailboxes and emails`;
    },
  },
  {
    // Once a day an email to ourselves, read back: addresses are given out only while that works.
    name: 'mail.prove',
    cron: '* * * * *',
    async run(db) {
      return (await proveInbound(db, mailSetup(), emailSetup(webhookKey()))) ? 'tried whether mail gets here' : 'nothing to do';
    },
  },
  {
    name: 'mail.send',
    cron: '* * * * *',
    async run(db) {
      const setup = mailSetup();
      const email = emailSetup(webhookKey());
      return setup.google || email ? `tried ${await forMostOfAMinute(() => sendAnswers(db, setup, email))} answers` : 'mail is not set up';
    },
  },
  {
    // Until it has run, the database takes nothing from Meta or MSG91, and they are told to try again.
    name: 'providers.note',
    cron: '* * * * *',
    async run(db) {
      return `noted ${await noteProviderSecrets(db, providerSecrets())} secrets`;
    },
  },
  {
    // Reads what Meta told us. Sending is a job of its own, so neither waits for the other.
    name: 'whatsapp.read',
    cron: '* * * * *',
    async run(db) {
      const key = credentialsKey();
      if (!key) return 'credentials are not set up';
      const setup = { key, storage: storageSetup() };
      return `read ${await forMostOfAMinute(async () => (await readWhatsapp(db, setup)) + (await syncWhatsapp(db, setup)))} events and numbers`;
    },
  },
  {
    name: 'whatsapp.send',
    cron: '* * * * *',
    async run(db) {
      const key = credentialsKey();
      // Without the secret no STOP could come in, so nothing goes out either. Known to the database first, for the same reason.
      if (!metaSecrets().length) return 'WhatsApp is not set up';
      await noteProviderSecrets(db, providerSecrets());
      return key ? `tried ${await forMostOfAMinute(() => sendWhatsapp(db, { key, storage: storageSetup() }))} messages` : 'credentials are not set up';
    },
  },
  {
    // Customers' own domains, at Cloudflare and Amazon SES.
    name: 'domains.check',
    cron: '* * * * *',
    async run(db) {
      return `looked at ${await checkDomains(db, { web: cloudflareSetup(), mail: emailSetup(Buffer.alloc(0)) })} domains`;
    },
  },
  {
    // Gives back what was paid for answers that never came.
    name: 'ai.sweep',
    cron: '*/10 * * * *',
    async run(db) {
      const res = (await asJobRunner(db, (tx) => tx.execute(sql`select ai_sweep() as n`))) as unknown as { rows: { n: number }[] };
      return `gave back ${res.rows[0]?.n ?? 0} answers`;
    },
  },
  {
    name: 'campaigns.run',
    cron: '* * * * *',
    async run(db) {
      const setup = { email: Boolean(process.env.EMAIL_FROM?.trim()), sms: smsSetup() };
      return `dealt with ${await forMostOfAMinute(() => runCampaigns(db, setup))} people`;
    },
  },
  {
    name: 'sms.send',
    cron: '* * * * *',
    async run(db) {
      const setup = smsSetup();
      if (!setup) await settleSms(db); // what was paid is still owed back
      if (setup) await noteProviderSecrets(db, providerSecrets()); // as above
      return setup ? `tried ${await forMostOfAMinute(() => sendSms(db, setup))} SMS` : 'SMS is not set up';
    },
  },
  {
    // Every hour: it also ends the keys kept for cleaning up a calendar, when Google is no longer set up here.
    name: 'mail.sweep',
    cron: '11 * * * *',
    async run(db) {
      const res = (await asJobRunner(db, (tx) => tx.execute(sql`select channel_event_sweep() as removed`))) as unknown as { rows: { removed: number }[] };
      return `gave up on ${res.rows[0]?.removed ?? 0} emails and events that could not be read`;
    },
  },
  {
    // Reads subscriptions and top-ups back when news of them may have been lost, and turns plan limits on.
    name: 'billing.check',
    cron: '*/5 * * * *',
    async run(db) {
      return `looked at ${await runBilling(db, billingKeys())} subscriptions and top-ups`;
    },
  },
  {
    name: 'billing.refunds',
    cron: '17 * * * *',
    async run(db) {
      const keys = billingKeys();
      return keys ? `looked at ${await runBillingRefunds(db, keys)} refunded payments` : 'billing is not set up';
    },
  },
  {
    name: 'emails.send',
    cron: '* * * * *',
    async run(db) {
      const setup = emailSetup(webhookKey());
      // Turned off: what waits is still let go of when it is too old, with its text.
      if (!setup) await asJobRunner(db, (tx) => tx.execute(sql`select email_expire()`));
      await asJobRunner(db, (tx) => tx.execute(sql`select emails_catch_up()`));
      return setup ? `tried ${await forMostOfAMinute(() => sendEmails(db, setup))} emails` : 'email is not set up';
    },
  },
  {
    name: 'emails.sweep',
    cron: '41 3 * * *',
    async run(db) {
      const res = (await asJobRunner(db, (tx) => tx.execute(sql`select email_sweep() as removed`))) as unknown as { rows: { removed: number }[] };
      return `removed ${res.rows[0]?.removed ?? 0} old emails`;
    },
  },
  {
    // Uploads wait here until their size, type and a virus scan are fine.
    name: 'files.check',
    cron: '* * * * *',
    async run(db) {
      const storage = storageSetup();
      if (!storage) return 'files are not set up';
      const scanner = scannerSetup();
      return `checked ${await forMostOfAMinute(() => checkFiles(db, storage, scanner && clamScan(scanner)))} files`;
    },
  },
  {
    name: 'files.sweep',
    cron: '*/5 * * * *',
    async run(db) {
      const storage = storageSetup();
      if (!storage) return 'files are not set up';
      const res = (await asJobRunner(db, (tx) => tx.execute(sql`select file_sweep() as removed`))) as unknown as { rows: { removed: number }[] };
      let taken = 0;
      for (let round = 0; round < 50; round++) {
        const n = await removeFiles(db, storage);
        taken += n;
        if (!n) break;
      }
      return `dropped ${res.rows[0]?.removed ?? 0} unfinished uploads, tried to take ${taken} files out of the bucket`;
    },
  },
  {
    name: 'files.purge',
    cron: '23 4 * * *',
    async run(db) {
      const res = (await asJobRunner(db, (tx) => tx.execute(sql`select file_purge() as gone`))) as unknown as { rows: { gone: number }[] };
      return `let go of ${res.rows[0]?.gone ?? 0} files of records deleted a month ago`;
    },
  },
  {
    name: 'push.send',
    cron: '* * * * *',
    async run(db) {
      const key = pushKey();
      return key ? `woke ${await forMostOfAMinute(() => sendPushes(db, key))} devices` : 'push is not set up';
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
