import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { readText } from './answer.js';
import { newId } from './ids.js';
import { asJobRunner, type Db } from './tenant.js';

const DEV_KEY = Buffer.alloc(32, 11).toString('base64');
/** Seals the keys workspaces give us for other services. Null, and those services off, until it is set in production. */
export function credentialsKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const local = env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
  const given = env.CREDENTIALS_KEY?.trim() || (local ? DEV_KEY : '');
  if (!given) return null;
  const key = Buffer.from(given, 'base64');
  if (key.length !== 32) throw new Error('Invalid environment: CREDENTIALS_KEY must be 32 bytes, base64');
  return key;
}

/** AES-256-GCM: iv (12) | tag (16) | ciphertext. `owner` is bound in, so a sealed value moved to another workspace does not open. */
export function sealCredential(key: Buffer, owner: string, text: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(owner));
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}
export function openCredential(key: Buffer, owner: string, sealed: Uint8Array): string {
  const b = Buffer.from(sealed);
  const decipher = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(owner)).setAuthTag(b.subarray(12, 28));
  return Buffer.concat([decipher.update(b.subarray(28)), decipher.final()]).toString('utf8');
}

/** What a workspace pastes into Razorpay as the webhook secret: worked out each time, so none is stored. */
export const razorpayWebhookSecret = (key: Buffer, accountId: string): string => createHmac('sha256', key).update(`razorpay.${accountId}`).digest('base64url');
/** Goes along with a link we make: only this server can write it, so one found by our reference in another account is known to be ours. */
const linkMark = (key: Buffer, linkId: string): string => createHmac('sha256', key).update(`razorpay.link.${linkId}`).digest('base64url');
export function razorpaySigned(secret: string, body: Buffer, signature: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(signature)) return false;
  return timingSafeEqual(createHmac('sha256', secret).update(body).digest(), Buffer.from(signature, 'hex'));
}

export interface RazorpayAnswer { status: number; body: Record<string, unknown> }
/** One call to Razorpay. Throws when it cannot be reached or answers something that is not JSON. */
export async function razorpayCall(keyId: string, secret: string, method: 'GET' | 'POST' | 'PATCH', path: string, body?: object, go: typeof fetch = fetch): Promise<RazorpayAnswer> {
  const res = await go(`https://api.razorpay.com/v1/${path}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Basic ${Buffer.from(`${keyId}:${secret}`).toString('base64')}`, ...(body && { 'content-type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: JSON.parse(await readText(res)) as Record<string, unknown> };
}

interface Due {
  id: string; account_id: string; state: 'making' | 'open' | 'cancelling'; amount_paise: string | number; currency: string; provider_id: string | null; key_id: string; key_secret: Uint8Array;
  workspace_id: string; lease: number; title: string; fy: number; seq: number; business: string; client: string | null; email: string | null;
  /** The keys are of the connection it was made with. */
  own: boolean;
  /** It brought its keys along from an earlier connection. */
  kept: boolean;
}
interface Link { id: string; reference_id?: string; notes?: { mark?: unknown } | null; short_url?: string; status?: string; payments?: { payment_id?: string; amount?: number | string; method?: string; status?: string; created_at?: number }[] | null }
interface Result { result: 'made' | 'open' | 'closed' | 'failed' | 'lost' | 'refused' | 'retry'; provider?: string; url?: string; error?: string }

export const razorpaySays = (a: RazorpayAnswer) => String((a.body.error as { description?: unknown } | undefined)?.description ?? '');

/** No link is asked for later than this after it was taken in hand: another worker may be giving it up by then (payment_link_claim leaves two minutes). */
const MAKE_WITHIN = 60_000;

async function work(db: Db, due: Due, key: Buffer, go: typeof fetch, taken: number): Promise<Result> {
  let secret: string;
  // Sealed with a server key we no longer have: as good as refused, so the keys connected now get their turn.
  try { secret = openCredential(key, due.workspace_id, due.key_secret); } catch { return { result: due.kept ? 'refused' : 'retry' }; }
  const call = (method: 'GET' | 'POST', path: string, body?: object) => razorpayCall(due.key_id, secret, method, path, body, go);
  /** Answers that say nothing about the link itself. */
  const trouble = (a: RazorpayAnswer): Result | null => (a.status === 401 ? { result: 'refused' } : a.status === 429 || a.status >= 500 ? { result: 'retry' } : null);
  /** What Razorpay holds, with its payments counted in case the call to us was lost. */
  const settle = async (link: Link): Promise<Result> => {
    for (const p of link.payments ?? []) {
      if (p.status !== 'captured' || !p.payment_id) continue;
      await asJobRunner(db, (tx) => tx.execute(sql`select payment_received(${newId()}::uuid, ${due.account_id}::uuid, ${due.id}::uuid, ${link.id}, ${p.payment_id}, ${Number(p.amount)}, ${due.currency}, ${p.method ?? null},
        ${new Date((p.created_at ?? Date.now() / 1000) * 1000).toISOString()}::timestamptz)`));
    }
    if (link.status === 'expired' || link.status === 'cancelled') return { result: 'closed' };
    return { result: 'open', provider: link.id, url: link.short_url };
  };
  /** The link by our own reference: there when an earlier answer was lost. */
  const lookUp = async (): Promise<Link | Result | null> => {
    const a = await call('GET', `payment_links/?reference_id=${due.id}`);
    if (a.status !== 200) return trouble(a) ?? { result: 'retry' };
    const ours = ((a.body.payment_links as Link[] | undefined) ?? []).filter((l) => l.reference_id === due.id);
    const found = ours.find((l) => l.status !== 'cancelled' && l.status !== 'expired') ?? ours[0];
    if (!found) return null;
    // A list leaves out the payments; the link itself has them.
    const whole = await call('GET', `payment_links/${encodeURIComponent(found.id)}`);
    if (whole.status !== 200) return trouble(whole) ?? { result: 'retry' };
    const link = whole.body as unknown as Link;
    // Anyone can use our reference in an account of their own.
    return due.own || link.notes?.mark === linkMark(key, due.id) ? link : null;
  };

  let link: Link | null = null;
  if (due.provider_id) {
    const a = await call('GET', `payment_links/${encodeURIComponent(due.provider_id)}`);
    // Not there with these keys: they belong to another account, where it may still be paid.
    if (a.status !== 200) return trouble(a) ?? { result: 'lost' };
    link = a.body as unknown as Link;
  } else if (due.state === 'cancelling' || due.lease > 1) {
    const found = await lookUp();
    if (found && 'result' in found) return found;
    if (!found && !due.own) return { result: 'lost' };
    link = found;
  }
  // Nothing there, but a worker that stands still may yet ask for it, even after these keys are forgotten.
  // Making it here uses up its reference, so Razorpay refuses that one; this one is cancelled below.
  if (!link && (due.state === 'making' || due.lease > 1)) {
    if (Date.now() - taken > MAKE_WITHIN) return { result: 'retry' };
    const a = await call('POST', 'payment_links/', {
      // To use up the reference any amount does: the smallest is never too much for the account.
      amount: due.state === 'making' ? Number(due.amount_paise) : 100, currency: due.currency, reference_id: due.id, accept_partial: false, notes: { mark: linkMark(key, due.id) },
      // Razorpay lets a link live for six months at most.
      expire_by: Math.floor(Date.now() / 1000) + 175 * 86_400,
      description: `${due.title} (invoice ${due.fy % 100}-${(due.fy + 1) % 100}/${due.seq}), ${due.business}`.slice(0, 2048),
      ...(due.client && { customer: { name: due.client.slice(0, 100), ...(due.email && { email: due.email }) } }),
      // The agency sends the invoice; the client gets nothing more from Razorpay.
      notify: { sms: false, email: false }, reminder_enable: false,
    });
    if (a.status !== 200) {
      if (/reference/i.test(razorpaySays(a))) return { result: 'retry' }; // made after all: the next look finds it
      return trouble(a) ?? { result: 'failed', error: razorpaySays(a) };
    }
    link = a.body as unknown as Link;
    if (!link.id || !link.short_url?.startsWith('https://')) return { result: 'retry' };
    if (due.state === 'making') return { result: 'made', provider: link.id, url: link.short_url };
  }
  if (!link) return { result: 'closed' };
  const now = await settle(link);
  if (due.state !== 'cancelling' || now.result !== 'open') return now;
  const a = await call('POST', `payment_links/${encodeURIComponent(link.id)}/cancel`);
  // Refused means it was paid a moment ago: the next look counts it.
  return a.status === 200 ? { result: 'closed' } : trouble(a) ?? { result: 'retry' };
}

/** Makes, cancels and checks links, a batch at a time. Answers how many it went through. */
export async function runPaymentLinks(db: Db, key: Buffer, go: typeof fetch = fetch): Promise<number> {
  await asJobRunner(db, (tx) => tx.execute(sql`select payment_accounts_sweep()`));
  const taken = Date.now();
  const { rows: due } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from payment_link_claim(10)`))) as unknown as { rows: Due[] };
  await Promise.all(due.map(async (d) => {
    const r = await work(db, d, key, go, taken).catch((): Result => ({ result: 'retry' }));
    await asJobRunner(db, (tx) => tx.execute(sql`select payment_link_done(${d.id}::uuid, ${d.lease}, ${d.key_id}, ${d.key_secret}, ${r.result}, ${r.provider ?? null}, ${r.url ?? null}, ${r.error ?? null})`));
  }));
  return due.length;
}
