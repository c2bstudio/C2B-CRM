import { createHmac, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { readSmsReport, smsReportKey } from './sms.js';
import { asJobRunner, withoutTenant, type Db } from './tenant.js';
import { splitWebhook } from './whatsapp.js';

/**
 * What Meta and MSG91 tell us. The API only writes it down, with its proof; the worker checks that proof itself before
 * anything comes of it. So whoever gets hold of the API's database login still cannot say what a provider says.
 */
export type Provider = 'meta' | 'msg91';
export type CallKeys = Record<Provider, string | null>;
export const callKeys = (env: NodeJS.ProcessEnv = process.env): CallKeys => ({ meta: env.META_APP_SECRET?.trim() || null, msg91: smsReportKey(env) });

/** Meta signs its calls this way. MSG91 sends our key along instead, so there we sign with it. */
export const callProof = (key: string, body: Uint8Array): string => createHmac('sha256', key).update(body).digest('hex');

/** `about`: what it is about, as far as the API can tell. It only finds who had the number, and holds back what goes to someone who says no. */
export async function noteCall(db: Db, provider: Provider, body: Uint8Array, proof: string, about: { numbers?: string[]; wabas?: string[]; stops: string[] }): Promise<void> {
  const list = (v: string[] = []) => `{${[...new Set(v)].join(',')}}`;
  await withoutTenant(db, (tx) => tx.execute(sql`select provider_told(${provider}, ${body}, ${proof}, ${list(about.numbers)}::text[], ${list(about.wabas)}::text[], ${list(about.stops)}::text[])`));
}

// The database keeps neither NUL nor half a character.
const kept = (_: string, v: unknown): unknown => (typeof v === 'string' ? v.replace(/\0/g, '').replace(/\p{Cs}/gu, '') : v);

/** Reads what came in, in the order it came. Answers how many it looked at. */
export async function readCalls(db: Db, keys: CallKeys): Promise<number> {
  const known = (Object.keys(keys) as Provider[]).filter((p) => keys[p]);
  if (!known.length) return 0;
  const { rows } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from provider_claim(${`{${known.join(',')}}`}::text[], 20)`))) as unknown as {
    rows: { id: string; provider: Provider; body: Uint8Array; proof: string; owners: Record<string, string>; at: string; lease: number }[];
  };
  let fault: unknown;
  for (const c of rows.sort((x, y) => (x.at < y.at ? -1 : 1))) {
    try {
      const proof = callProof(keys[c.provider]!, c.body);
      // The key may be on its way to the other process, so it is tried again for a month.
      if (c.proof.length !== proof.length || !timingSafeEqual(Buffer.from(c.proof), Buffer.from(proof))) throw new Error(`A call from ${c.provider} is not signed with our key`);
      const body: unknown = JSON.parse(Buffer.from(c.body).toString('utf8'), kept);
      await asJobRunner(db, async (tx) => {
        // In one go with what comes of it, so that it counts once.
        const { rows: [r] } = (await tx.execute(sql`select provider_done(${c.id}::uuid, ${c.lease}) as mine`)) as unknown as { rows: { mine: boolean }[] };
        if (!r?.mine) return;
        if (c.provider === 'meta') {
          const { events, wabas } = splitWebhook(body);
          await tx.execute(sql`select whatsapp_received(${JSON.stringify(events)}::jsonb, ${`{${wabas.join(',')}}`}::text[], ${c.at}::timestamptz, ${JSON.stringify(c.owners)}::jsonb)`);
          return;
        }
        for (const t of readSmsReport(body)) {
          await tx.execute(t.kind === 'stop' ? sql`select sms_stop(${t.phone})` : sql`select sms_told(${t.id}::uuid, ${t.phone}, ${t.status}, ${t.error}, ${t.blocked})`);
        }
      });
    } catch (err) {
      fault ??= err; // it is tried again later, and the others are read
    }
  }
  if (fault) throw fault;
  return rows.length;
}
