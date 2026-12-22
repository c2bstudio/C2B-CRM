import { createECDH, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { asJobRunner, type Db } from './tenant.js';
import { postWebhook, type WebhookPost } from './webhooks.js';

const DEV_KEY = Buffer.alloc(32, 5).toString('base64url');

export interface PushKey { publicKey: string; privateKey: KeyObject; contact: string }

/** The key pushes are signed with (VAPID, RFC 8292); null turns push off. Only local development has one of its own. */
export function pushKey(env: NodeJS.ProcessEnv = process.env): PushKey | null {
  const local = env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
  const given = env.PUSH_PRIVATE_KEY?.trim() || (local ? DEV_KEY : '');
  if (!given) return null;
  const d = Buffer.from(given, 'base64url');
  if (d.length !== 32) throw new Error('Invalid environment: PUSH_PRIVATE_KEY must be 32 bytes, base64url');
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  const part = (from: number) => pub.subarray(from, from + 32).toString('base64url');
  return {
    publicKey: pub.toString('base64url'),
    privateKey: createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: d.toString('base64url'), x: part(1), y: part(33) }, format: 'jwk' }),
    contact: env.WEB_ORIGIN?.startsWith('https://') ? env.WEB_ORIGIN : 'https://example.com',
  };
}

/** Tells the push service who is calling; it accepts pushes only from the key the browser subscribed with. */
export function pushAuthorization(key: PushKey, endpoint: string, now = Date.now()): string {
  const json = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const head = `${json({ typ: 'JWT', alg: 'ES256' })}.${json({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: key.contact })}`;
  return `vapid t=${head}.${sign('sha256', Buffer.from(head), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}, k=${key.publicKey}`;
}

/** Wakes the devices of everyone with a new notice. Answers how many. */
export async function sendPushes(db: Db, key: PushKey, post: WebhookPost = postWebhook): Promise<number> {
  const { rows } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from push_claim(200)`))) as unknown as { rows: { id: string; endpoint: string }[] };
  for (let i = 0; i < rows.length; i += 20) {
    await Promise.all(rows.slice(i, i + 20).map(async (s) => {
      const { status } = await post(s.endpoint, { authorization: pushAuthorization(key, s.endpoint), ttl: '86400', urgency: 'high' }, '');
      if (status === 404 || status === 410) await asJobRunner(db, (tx) => tx.execute(sql`select push_gone(${s.id}::uuid)`));
    }));
  }
  return rows.length;
}
