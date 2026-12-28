import { createHash, createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { smsReportKey } from './sms.js';
import { asJobRunner, withoutTenant, type Db, type Tx } from './tenant.js';

/**
 * Only who knows the secret a provider signs with may tell the database what that provider says. The API's database login
 * alone is not enough: each such function wants this token, made from the secret, and the database has just its hash.
 * The worker, which has another login, puts that there.
 */
export type Provider = 'meta' | 'msg91';
const tokenOf = (secret: string): Buffer => createHmac('sha256', secret).update('c2b-crm: what the provider says').digest();

/** Runs what a provider said, once its signature or key was checked. */
export async function asProvider<T>(db: Db, secret: string, fn: (tx: Tx, token: Buffer) => Promise<T>): Promise<T> {
  return withoutTenant(db, (tx) => fn(tx, tokenOf(secret)));
}

export type ProviderSecrets = Record<Provider, string | null>;
export const providerSecrets = (env: NodeJS.ProcessEnv = process.env): ProviderSecrets => ({ meta: env.META_APP_SECRET?.trim() || null, msg91: smsReportKey(env) });

/** Says which secrets count. An earlier one counts for another day, as the API may still have it; one taken away without a new one ends at once. Answers how many there are. */
export async function noteProviderSecrets(db: Db, secrets: ProviderSecrets): Promise<number> {
  for (const [p, secret] of Object.entries(secrets)) {
    const hash = secret && createHash('sha256').update(tokenOf(secret)).digest();
    await asJobRunner(db, (tx) => tx.execute(sql`select provider_token_seen(${p}, ${hash || null}::bytea)`));
  }
  return Object.values(secrets).filter(Boolean).length;
}

/** The database keeps neither NUL nor half a character: for JSON.parse, before anything is read. */
export const keepable = (_: string, v: unknown): unknown => (typeof v === 'string' ? v.replace(/\0/g, '').replace(/\p{Cs}/gu, '') : v);
