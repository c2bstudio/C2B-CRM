import { createHmac } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { sql } from 'drizzle-orm';
import { asJobRunner, type Db } from './tenant.js';

const DEV_KEY = Buffer.alloc(32, 9).toString('base64');
const TIMEOUT_MS = 10_000;

/** The server key that webhook secrets are made from; only local development may go without. */
export function webhookKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const local = env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
  const key = Buffer.from(env.WEBHOOK_SIGNING_KEY?.trim() || (local ? DEV_KEY : ''), 'base64');
  if (key.length !== 32) throw new Error('Invalid environment: WEBHOOK_SIGNING_KEY must be 32 bytes, base64');
  return key;
}

/** A webhook's signing secret: worked out each time, so a copy of the database holds none. */
export const webhookSecret = (key: Buffer, id: string, version: number): string =>
  `whsec_${createHmac('sha256', key).update(`webhook.${id}.${version}`).digest('base64')}`;

/** The signature receivers check, as standardwebhooks.com describes it. */
export const signWebhook = (secret: string, id: string, seconds: number, body: string): string =>
  `v1,${createHmac('sha256', Buffer.from(secret.slice('whsec_'.length), 'base64')).update(`${id}.${seconds}.${body}`).digest('base64')}`;

// Everything that is not the public internet, so nobody can reach into our network.
const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) PRIVATE.addSubnet(net, bits, 'ipv6');
const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !PRIVATE.check(address, 'ipv4');
  return kind === 6 && PUBLIC_V6.check(address, 'ipv6') && !PRIVATE.check(address, 'ipv6');
}

class Blocked extends Error {}

/** Looks the name up and connects to that very answer, so it cannot change between the check and the call. */
const publicLookup: LookupFunction = (host, options, done) => {
  dnsLookup(host, { ...options, all: true }, (err, found) => {
    const list = found as LookupAddress[] | undefined;
    if (err || !list?.length) return done(err ?? new Error('not found'), '', 4);
    if (!list.every((a) => isPublicAddress(a.address))) return done(new Blocked(), '', 4);
    if (options.all) return (done as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
    done(null, list[0]!.address, list[0]!.family);
  });
};

export interface WebhookResult { status: number | null; error: string | null }
/** `until` is when the call must be over, in milliseconds since 1970. */
export type WebhookPost = (url: string, headers: Record<string, string>, body: string, until?: number) => Promise<WebhookResult>;

/** Posts to a public https address. A redirect is not followed: it could lead anywhere. */
export const postWebhook: WebhookPost = (url, headers, body, until = Date.now() + TIMEOUT_MS) => new Promise((resolve) => {
  const fail = (error: string) => resolve({ status: null, error });
  const to = URL.canParse(url) ? new URL(url) : null;
  if (!to || to.protocol !== 'https:' || to.username || to.password || isIP(to.hostname.replace(/^\[|\]$/g, ''))) return fail('blocked');
  const left = until - Date.now();
  if (left <= 0) return fail('timeout');
  const signal = AbortSignal.timeout(left);
  const req = request(to, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) }, lookup: publicLookup, agent: false, signal }, (res) => {
    const status = res.statusCode!;
    res.on('error', () => {}).destroy(); // only the status matters
    resolve({ status, error: status >= 200 && status < 300 ? null : 'http' });
  });
  req.on('error', (err: NodeJS.ErrnoException) => fail(signal.aborted ? 'timeout' : err instanceof Blocked ? 'blocked'
    : err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN' ? 'dns' : /CERT|SSL|TLS|SIGNATURE/.test(err.code ?? '') ? 'certificate' : 'connection'));
  req.end(body);
});

interface Due { id: string; webhook_id: string; event_id: string; event: string; data: object; created_at: string | Date; claim: string }

/** Sends what is due, a batch at a time. Answers how many it tried. */
export async function sendWebhooks(db: Db, key: Buffer, post: WebhookPost = postWebhook): Promise<number> {
  const { rows: due } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from webhook_claim(20)`))) as unknown as { rows: Due[] };
  await Promise.all(due.map(async (d) => {
    // Stopped, moved or given a new secret since it was taken: this call goes by what holds now. The time runs from
    // before the question, so whoever changes the webhook knows when every call with the old answer is over.
    const until = Date.now() + TIMEOUT_MS;
    const { rows: [to] } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from webhook_call(${d.id}::uuid, ${d.claim}::uuid)`))) as unknown as { rows: { url: string; secret_version: number; old_version: number | null }[] };
    if (!to) return;
    const body = JSON.stringify({ id: d.event_id, type: d.event, createdAt: new Date(d.created_at).toISOString(), data: d.data });
    const seconds = Math.floor(Date.now() / 1000);
    // While a new secret is being put in place, the ones before it sign too.
    const versions = Array.from({ length: to.secret_version - (to.old_version ?? to.secret_version) + 1 }, (_, i) => to.secret_version - i);
    const result = await post(to.url, {
      'content-type': 'application/json', 'user-agent': 'C2B-CRM-Webhooks/1', 'webhook-id': d.event_id, 'webhook-timestamp': String(seconds),
      'webhook-signature': versions.map((v) => signWebhook(webhookSecret(key, d.webhook_id, v), d.event_id, seconds, body)).join(' '),
    }, body, until);
    await asJobRunner(db, (tx) => tx.execute(sql`select webhook_finish(${d.id}::uuid, ${d.claim}::uuid, ${result.status}, ${result.error})`));
  }));
  return due.length;
}
