import { createHash, createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { secretList, smsReportKeys } from './sms.js';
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

/** The newest first. */
export type ProviderSecrets = Record<Provider, string[]>;
export const metaSecrets = (env: NodeJS.ProcessEnv = process.env): string[] => secretList(env.META_APP_SECRET);
export const providerSecrets = (env: NodeJS.ProcessEnv = process.env): ProviderSecrets => ({ meta: metaSecrets(env), msg91: smsReportKeys(env) });

/** Says which secrets count. An earlier one counts for another day, as the API may still have it; those of a provider that is switched off end within the hour. Answers how many there are. */
export async function noteProviderSecrets(db: Db, secrets: ProviderSecrets): Promise<number> {
  for (const [p, all] of Object.entries(secrets)) {
    const hashes = all.map((s) => createHash('sha256').update(tokenOf(s)).digest()).reverse();
    for (const hash of hashes.length ? hashes : [null]) await asJobRunner(db, (tx) => tx.execute(sql`select provider_token_seen(${p}, ${hash}::bytea)`));
  }
  return Object.values(secrets).flat().length;
}

/** The database keeps neither NUL nor half a character: for JSON.parse, before anything is read. */
export const keepable = (_: string, v: unknown): unknown => (typeof v === 'string' ? v.replace(/\0/g, '').replace(/\p{Cs}/gu, '') : v);
