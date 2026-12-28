import { createHash } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { sql } from 'drizzle-orm';
import { readText } from './answer.js';
import { signAws, type AwsKey } from './aws.js';
import { asJobRunner, type Db } from './tenant.js';

/** A record to add at the domain's DNS. */
export interface DnsRecord { type: 'CNAME' | 'TXT'; name: string; value: string }
export interface CloudflareSetup { token: string; zone: string }

/** Cloudflare for SaaS, which answers for our customers' domains. Null, and web domains off, until it is set up. */
export function cloudflareSetup(env: NodeJS.ProcessEnv = process.env): CloudflareSetup | null {
  const token = env.CLOUDFLARE_API_TOKEN?.trim();
  const zone = env.CLOUDFLARE_ZONE_ID?.trim();
  if (!token && !zone) return null;
  if (!token || !zone || !/^[0-9a-f]{32}$/.test(zone)) throw new Error('Invalid environment: custom domains need CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID');
  return { token, zone };
}

export type HttpCall = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; body: string }>;
const call: HttpCall = async (url, init) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000), redirect: 'error' });
  return { status: res.status, body: await readText(res) };
};

/** What a provider said about a domain. `state` is null when it did not say: we ask again later. */
export interface DomainState { providerId: string | null; state: 'pending' | 'active' | 'failed' | null; records: DnsRecord[] | null; problem: string | null }
const noAnswer: DomainState = { providerId: null, state: null, records: null, problem: null };

interface CustomHostname { id: string; hostname: string; status: string; verification_errors?: string[]; ssl?: { status?: string; validation_errors?: { message?: string }[] } }
const REFUSED = new Set(['blocked', 'pending_blocked', 'moved', 'deleted', 'pending_deletion']);

/** Makes the domain at Cloudflare, or looks how it is doing. */
export async function checkWebDomain(setup: CloudflareSetup, d: { host: string; providerId: string | null }, go: HttpCall = call): Promise<DomainState> {
  const base = `https://api.cloudflare.com/client/v4/zones/${setup.zone}/custom_hostnames`;
  const ask = async (method: string, path: string, body?: object) => {
    const res = await go(`${base}${path}`, { method, headers: { authorization: `Bearer ${setup.token}`, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) });
    const said = JSON.parse(res.body) as { success?: boolean; errors?: { message?: string }[]; result?: unknown };
    return { status: res.status, ok: res.status < 300 && said.success === true, result: said.result, error: said.errors?.[0]?.message ?? null };
  };
  const ssl = { method: 'http', type: 'dv', settings: { min_tls_version: '1.2' } };
  try {
    let found: CustomHostname | undefined;
    if (d.providerId) {
      const got = await ask('GET', `/${encodeURIComponent(d.providerId)}`);
      if (got.ok) found = got.result as CustomHostname;
      else if (got.status !== 404) return noAnswer;
    }
    if (!found) {
      // Asked for by name first: an answer that was lost must not leave us refused as a second one.
      const list = await ask('GET', `?hostname=${encodeURIComponent(d.host)}`);
      if (!list.ok) return noAnswer;
      found = (list.result as CustomHostname[]).find((h) => h.hostname === d.host);
    }
    if (!found) {
      const made = await ask('POST', '', { hostname: d.host, ssl });
      if (!made.ok) return made.status === 400 || made.status === 409 ? { ...noAnswer, state: 'failed', problem: made.error ?? 'Cloudflare refused this domain' } : noAnswer;
      found = made.result as CustomHostname;
    }
    if (found.status === 'active' && found.ssl?.status === 'active') return { providerId: found.id, state: 'active', records: null, problem: null };
    const problem = found.verification_errors?.[0] ?? found.ssl?.validation_errors?.[0]?.message ?? null;
    // Asking for the same again makes Cloudflare look now rather than on its own, ever slower, rounds.
    if (d.providerId && !REFUSED.has(found.status)) await ask('PATCH', `/${encodeURIComponent(found.id)}`, { ssl });
    return { providerId: found.id, state: REFUSED.has(found.status) ? 'failed' : 'pending', records: null, problem };
  } catch {
    return noAnswer;
  }
}

/** True once Cloudflare no longer has it. */
export async function removeWebDomain(setup: CloudflareSetup, providerId: string, go: HttpCall = call): Promise<boolean> {
  try {
    const { status } = await go(`https://api.cloudflare.com/client/v4/zones/${setup.zone}/custom_hostnames/${encodeURIComponent(providerId)}`, { method: 'DELETE', headers: { authorization: `Bearer ${setup.token}` } });
    return status < 300 || status === 404;
  } catch {
    return false;
  }
}

export interface MailDomainSetup { region: string; key: AwsKey }
const ses = async (setup: MailDomainSetup, go: HttpCall, method: string, path: string, body?: object) => {
  const url = `https://email.${setup.region}.amazonaws.com/v2/email/identities${path}`;
  const text = body ? JSON.stringify(body) : '';
  return go(url, { method, headers: signAws(setup.key, setup.region, 'ses', method, new URL(url), body ? { 'content-type': 'application/json' } : {}, text), ...(body && { body: text }) });
};

/**
 * The record that proves whose domain it is. A record that points at us can stay behind when a customer leaves,
 * and would then work for whoever adds the name next; this one only ever fits one agency or workspace.
 */
export const domainProof = (owner: string, host: string): DnsRecord => ({ type: 'TXT', name: `_c2b-crm.${host}`, value: `c2b-crm=${createHash('sha256').update(`${owner}:${host}`).digest('hex')}` });
export type TxtCall = (name: string) => Promise<string[][]>;
const lookUp: TxtCall = (name) => new Resolver({ timeout: 3000, tries: 2 }).resolveTxt(name);
/** Null when DNS did not answer. */
async function isProved(owner: string, host: string, txt: TxtCall): Promise<boolean | null> {
  const { name, value } = domainProof(owner, host);
  try {
    return (await txt(name)).some((parts) => parts.join('').trim() === value);
  } catch (err) {
    return ['ENOTFOUND', 'ENODATA'].includes((err as { code?: string }).code ?? '') ? false : null;
  }
}

/** Marks what we made: a domain that is in the account for another reason is nobody's to use or remove. */
const TAG = 'crm-domain';
const isOurs = (body: string, id: string) => !!(JSON.parse(body) as { Tags?: { Key: string; Value: string }[] }).Tags?.some((t) => t.Key === TAG && t.Value === id);

/** Makes the domain at Amazon SES, or looks how it is doing. SES signs its mail (DKIM), which the DNS records prove. */
export async function checkMailDomain(setup: MailDomainSetup, { id, host }: { id: string; host: string }, go: HttpCall = call): Promise<DomainState> {
  try {
    let res = await ses(setup, go, 'GET', `/${host}`);
    if (res.status === 404) res = await ses(setup, go, 'POST', '', { EmailIdentity: host, Tags: [{ Key: TAG, Value: id }] });
    else if (res.status === 200 && !isOurs(res.body, id)) return { ...noAnswer, state: 'failed', problem: 'This domain is already used for something else here. Write to support.' };
    if (res.status === 400) return { ...noAnswer, state: 'failed', problem: 'Amazon SES does not accept this domain' };
    if (res.status !== 200) return noAnswer;
    const { VerifiedForSendingStatus: ready, DkimAttributes: dkim } = JSON.parse(res.body) as { VerifiedForSendingStatus?: boolean; DkimAttributes?: { Status?: string; Tokens?: string[]; SigningHostedZone?: string } };
    const zone = dkim?.SigningHostedZone || 'dkim.amazonses.com';
    const records = (dkim?.Tokens ?? []).map((t): DnsRecord => ({ type: 'CNAME', name: `${t}._domainkey.${host}`, value: `${t}.${zone}` }));
    return { providerId: host, state: ready && dkim?.Status === 'SUCCESS' ? 'active' : 'pending', records, problem: dkim?.Status === 'FAILED' ? 'Amazon did not find the records in time. Add them, then check again.' : null };
  } catch {
    return noAnswer;
  }
}

export async function removeMailDomain(setup: MailDomainSetup, { id, host }: { id: string; host: string }, go: HttpCall = call): Promise<boolean> {
  try {
    const had = await ses(setup, go, 'GET', `/${host}`);
    if (had.status === 404) return true;
    if (had.status !== 200) return false;
    if (!isOurs(had.body, id)) return true;
    const { status } = await ses(setup, go, 'DELETE', `/${host}`);
    return status === 200 || status === 404;
  } catch {
    return false;
  }
}

/** Brings what is due in step with Cloudflare and SES. Answers how many it looked at. */
export async function checkDomains(db: Db, setup: { web: CloudflareSetup | null; mail: MailDomainSetup | null }, go: HttpCall = call, txt: TxtCall = lookUp): Promise<number> {
  const { rows: due } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from domain_claim(20)`))) as unknown as {
    rows: { id: string; kind: 'app' | 'site' | 'mail'; host: string; status: string; provider_id: string | null; owner: string }[] };
  // All at once: one after the other could take longer than they are held for.
  const done = await Promise.allSettled(due.map(async (d) => {
    if (d.status === 'removing') {
      // One the provider never heard of only leaves our list. A web domain made in a lost answer is found by name first.
      let gone = false;
      // Switched off here says nothing about what is still there: it waits until we can ask.
      if (d.kind === 'mail') gone = !!setup.mail && await removeMailDomain(setup.mail, d, go);
      else if (setup.web) {
        const id = d.provider_id ?? (await findWebDomain(setup.web, d.host, go));
        gone = id === null || (id !== undefined && await removeWebDomain(setup.web, id, go));
      }
      if (gone) await asJobRunner(db, (tx) => tx.execute(sql`select domain_removed(${d.id}::uuid)`));
      return;
    }
    let said = d.kind === 'mail' ? (setup.mail ? await checkMailDomain(setup.mail, d, go) : noAnswer)
      : setup.web ? await checkWebDomain(setup.web, { host: d.host, providerId: d.provider_id }, go) : noAnswer;
    // Asked every time: a name can pass to someone else while it still points at us. DNS that does not answer changes nothing.
    // A provider that is silent or switched off does not keep a domain in use either.
    if (said.state === 'active' || (said.state === null && d.status === 'active')) {
      const proved = await isProved(d.owner, d.host, txt);
      if (!proved) said = { ...said, state: proved === null ? null : 'pending', problem: 'The TXT record is not there. It shows that the domain is yours, so add it and leave it in place.' };
    }
    const { rows: [kept] } = (await asJobRunner(db, (tx) => tx.execute(sql`select domain_checked(${d.id}::uuid, ${said.providerId}, ${said.state}, ${said.records && JSON.stringify(said.records)}::jsonb, ${said.problem}) as ok`))) as unknown as { rows: { ok: boolean }[] };
    // Taken away while this was being made, perhaps after another worker found nothing to remove: ours to undo.
    if (kept!.ok || !said.providerId) return;
    if (d.kind === 'mail') await removeMailDomain(setup.mail!, d, go);
    else await removeWebDomain(setup.web!, said.providerId, go);
  }));
  const bad = done.find((r) => r.status === 'rejected');
  if (bad) throw bad.reason;
  return due.length;
}

/** Its id at Cloudflare; null when there is none, undefined when Cloudflare did not say. */
async function findWebDomain(setup: CloudflareSetup, host: string, go: HttpCall): Promise<string | null | undefined> {
  try {
    const res = await go(`https://api.cloudflare.com/client/v4/zones/${setup.zone}/custom_hostnames?hostname=${encodeURIComponent(host)}`, { method: 'GET', headers: { authorization: `Bearer ${setup.token}` } });
    if (res.status !== 200) return undefined;
    return (JSON.parse(res.body) as { result: CustomHostname[] }).result.find((h) => h.hostname === host)?.id ?? null;
  } catch {
    return undefined;
  }
}
