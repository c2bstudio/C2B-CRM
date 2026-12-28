import { createHash, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { readText } from './answer.js';
import { oneLine } from './mime.js';
import { asJobRunner, type Db, type Tx } from './tenant.js';

/** SMS in India through MSG91, with texts registered on DLT. One account at MSG91 sends for every workspace. */

const HOST = 'https://control.msg91.com/api/v5';

export interface SmsSetup {
  authKey: string;
  /** What one part of an SMS takes from the wallet. */
  pricePaise: number;
}
/** Proves that a report comes from the webhook we made. By itself: reports and STOPs are still taken when sending is switched off. */
export function smsReportKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env.MSG91_WEBHOOK_KEY?.trim() ?? '';
  if (key ? key.length < 24 : env.MSG91_AUTH_KEY?.trim()) throw new Error('Invalid environment: MSG91_AUTH_KEY needs MSG91_WEBHOOK_KEY, a random text of at least 24 characters');
  return key || null;
}
/** Null, and SMS off, until MSG91_AUTH_KEY is set. */
export function smsSetup(env: NodeJS.ProcessEnv = process.env): SmsSetup | null {
  const authKey = env.MSG91_AUTH_KEY?.trim();
  if (!authKey) return null;
  smsReportKey(env); // never without it
  const pricePaise = Number(env.SMS_PRICE_PAISE?.trim() || 30);
  if (!Number.isInteger(pricePaise) || pricePaise < 1 || pricePaise > 1000) throw new Error('Invalid environment: SMS_PRICE_PAISE must be a whole number of paise');
  return { authKey, pricePaise };
}

/** MSG91 said no, and why. */
export class SmsRefused extends Error {}
/** Not reachable, or too busy. `unsure`: it may have gone out all the same. */
export class SmsTrouble extends Error {
  constructor(message: string, readonly unsure = false) { super(message); }
}

// Texts -------------------------------------------------------------------------------
/** The kinds of blank a DLT register knows. */
const BLANK = /\{#(?:var|numeric|alphanumeric|url|urlott|cbn|email)#\}/g;
export const smsBlanks = (body: string): number => body.match(BLANK)?.length ?? 0;
export const smsFill = (body: string, params: string[]): string => {
  let i = 0;
  return body.replace(BLANK, () => params[i++] ?? '');
};
const GSM = new Set('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà');
const TWICE = new Set('^{}\\[~]|€');
const isGsm = (text: string) => [...text].every((c) => GSM.has(c) || TWICE.has(c));
/** How many SMS a text counts as. */
export function smsParts(text: string): number {
  const gsm = isGsm(text);
  const size = gsm ? [...text].reduce((n, c) => n + (TWICE.has(c) ? 2 : 1), 0) : text.length;
  const [one, more] = gsm ? [160, 153] : [70, 67];
  if (size <= one) return 1;
  // A letter that takes two places never spans two parts.
  let [parts, left] = [1, more];
  for (const c of text) {
    const takes = gsm ? (TWICE.has(c) ? 2 : 1) : c.length;
    if (takes > left) { parts++; left = more; }
    left -= takes;
  }
  return parts;
}

// MSG91 -------------------------------------------------------------------------------
async function ask(setup: SmsSetup, path: string, body: object | FormData, go: typeof fetch): Promise<Record<string, unknown>> {
  let res: Response;
  let text: string;
  try {
    res = await go(`${HOST}/${path}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000), headers: { authkey: setup.authKey, accept: 'application/json', ...(!(body instanceof FormData) && { 'content-type': 'application/json' }) },
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
    text = await readText(res);
  } catch (err) {
    // No connection at all means that nothing was asked.
    const code = (err as { cause?: { code?: string } }).cause?.code ?? '';
    throw new SmsTrouble('MSG91 could not be reached', !['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code));
  }
  // Our own key is wrong, or MSG91 is too busy: nothing went out, so it waits.
  if (res.status === 401 || res.status === 403 || res.status === 429 || res.status === 503) throw new SmsTrouble(`MSG91 answered ${res.status}`);
  if (res.status >= 500) throw new SmsTrouble(`MSG91 answered ${res.status}`, true);
  let said: Record<string, unknown> | null = null;
  try { said = JSON.parse(text) as Record<string, unknown> | null; } catch { /* no JSON: see below */ }
  if (typeof said !== 'object' || said === null) throw new SmsTrouble('MSG91 answered something else', true);
  if (!res.ok || said.type === 'error' || said.hasError === true || said.status === 'error' || said.status === 'fail') {
    const why = Array.isArray(said.errors) ? said.errors.join('; ') : typeof said.errors === 'string' ? said.errors : typeof said.message === 'string' ? said.message : `It answered ${res.status}`;
    // About our account, not about this message: it is tried again for a few hours, so that the operator can put it right.
    if (/authenticat|auth ?key|unauthori[sz]ed|\bip\b|balance|credits?\b/i.test(why)) throw new SmsTrouble(`MSG91 has trouble with our account: ${oneLine(why, 100)}`);
    throw new SmsRefused(oneLine(why, 250) || 'It gave no reason');
  }
  return said;
}

export interface SmsRegistration { name: string; header: string; dltId: string; body: string }
/** Adds a text that is registered on DLT. Answers its id at MSG91. */
export async function smsRegister(setup: SmsSetup, t: SmsRegistration, go: typeof fetch = fetch): Promise<string> {
  let i = 0;
  const form = new FormData();
  form.set('template', t.body.replace(BLANK, () => `##VAR${++i}##`));
  form.set('sender_id', t.header);
  form.set('template_name', t.name);
  form.set('dlt_template_id', t.dltId);
  form.set('smsType', isGsm(t.body) ? 'NORMAL' : 'UNICODE');
  const id = ((await ask(setup, 'sms/addTemplate', form, go)).data as { template_id?: unknown } | undefined)?.template_id;
  if (typeof id !== 'string' || !id || id.length > 100) throw new SmsTrouble('MSG91 answered something else', true);
  return id;
}

export interface NewSms { id: string; workspaceId: string; templateId: string; kind: string; contactId: string | null; leadId: string | null; authorId: string; phone: string; body: string; params: string[] }
/** Pays for a message and writes it down; `sendSms` sends it. Nothing is written when the wallet says no. */
export async function queueSms(tx: Tx, setup: SmsSetup, m: NewSms): Promise<'ok' | 'empty' | 'capped'> {
  const parts = smsParts(m.body);
  const cost = parts * setup.pricePaise;
  const paid = ((await tx.execute(sql`select wallet_spend(${m.workspaceId}::uuid, 'sms', ${parts}, ${cost}, ${`sms:${m.id}`}) as r`)) as unknown as { rows: { r: 'ok' | 'empty' | 'capped' }[] }).rows[0]!.r;
  // Named columns only: the role may not write the rest, not even as defaults.
  if (paid === 'ok') await tx.execute(sql`insert into sms_messages (id, workspace_id, template_id, contact_id, lead_id, author_id, phone, body, params, parts, cost_paise, next_at)
    values (${m.id}, ${m.workspaceId}, ${m.templateId}, ${m.contactId}, ${m.leadId}, ${m.authorId}, ${m.phone}, ${m.body}, array(select jsonb_array_elements_text(${JSON.stringify(m.params)}::jsonb)), ${parts}, ${cost}, sms_time(${m.kind}))`);
  return paid;
}

interface Due { id: string; lease: number; phone: string; params: string[]; template: string | null }
const UNSURE = 'We do not know whether this was sent. Wait a few minutes before trying again.';
const MAY = { stopped: 'They asked not to get SMS from you.', gone: 'The text it was made from was deleted.', halted: 'Its campaign was stopped, or the contact was deleted.' };

/** Ends what may have gone out, and pays back what is owed. Needs no MSG91, so it also runs while that is switched off. */
export const settleSms = (db: Db): Promise<unknown> => asJobRunner(db, (tx) => tx.execute(sql`select sms_settle(${UNSURE}, ${MAY.halted})`));

/** Sends what waits. Answers how many it tried. */
export async function sendSms(db: Db, setup: SmsSetup, go: typeof fetch = fetch): Promise<number> {
  await settleSms(db);
  const { rows } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from sms_claim(20)`))) as unknown as { rows: Due[] };
  await Promise.all(rows.map(async (m) => {
    let [result, request, error]: ['sent' | 'retry' | 'failed' | 'unsure', string | null, string | null] = ['sent', null, null];
    try {
      // Someone may have stopped it since it was taken.
      const { may } = ((await asJobRunner(db, (tx) => tx.execute(sql`select sms_may(${m.id}::uuid, ${m.lease}) as may`))) as unknown as { rows: { may: 'yes' | 'wait' | keyof typeof MAY }[] }).rows[0]!;
      if (may === 'wait') return;
      if (may !== 'yes') [result, error] = ['failed', MAY[may]];
      else {
        const said = await ask(setup, 'flow', { template_id: m.template, short_url: '0', recipients: [{ mobiles: m.phone.slice(1), CRQID: m.id, ...Object.fromEntries(m.params.map((p, i) => [`VAR${i + 1}`, p])) }] }, go);
        // Anything but a plain yes may be either: the report, or three days without one, decides.
        if (said.type !== 'success') throw new SmsTrouble('MSG91 answered something else', true);
        request = typeof said.message === 'string' ? said.message.slice(0, 100) : null;
      }
    } catch (err) {
      if (err instanceof SmsRefused) [result, error] = ['failed', `MSG91 did not take it: ${err.message}`];
      // Never twice. If it did go out, the report puts this right.
      else if (err instanceof SmsTrouble && err.unsure) [result, error] = ['unsure', UNSURE];
      else if (err instanceof SmsTrouble) [result, error] = ['retry', 'The SMS service could not be used.'];
      else throw err;
    }
    await asJobRunner(db, (tx) => tx.execute(sql`select sms_done(${m.id}::uuid, ${m.lease}, ${result}, ${request}, ${error})`));
  }));
  return rows.length;
}

// Reports -----------------------------------------------------------------------------
export type SmsReport =
  | { kind: 'status'; id: string; phone: string; status: 'sent' | 'delivered' | 'failed' | 'rejected'; error: string | null; blocked: boolean }
  | { kind: 'stop'; phone: string };

const same = (x: string, y: string) => timingSafeEqual(createHash('sha256').update(x).digest(), createHash('sha256').update(y).digest());
const indian = (v: unknown): string | null => {
  const digits = typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\D/g, '') : '';
  return /^(91)?[6-9]\d{9}$/.test(digits) ? `+91${digits.slice(-10)}` : null;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS: Record<string, 'sent' | 'delivered' | 'failed' | 'rejected'> = { 0: 'sent', 1: 'delivered', 2: 'failed', 9: 'rejected', 16: 'rejected', 17: 'rejected', 20: 'rejected', 25: 'rejected' };

/** What our webhook at MSG91 sends, without our key. We wrote its body there ourselves (README, SMS), so the key is in it. Null when that is wrong. */
export function smsReportBody(key: string, body: unknown): Buffer | null {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof b.key !== 'string' || !same(b.key, key)) return null;
  return Buffer.from(JSON.stringify({ CRQID: b.CRQID, telNum: b.telNum, status: b.status, failureReason: b.failureReason, text: b.text }));
}
/** Reads it. An empty list when there is nothing in it for us. */
export function readSmsReport(body: unknown): SmsReport[] {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const phone = indian(b.telNum);
  if (!phone) return [];
  if (typeof b.text === 'string' && b.text) {
    const words = b.text.trim().toUpperCase().split(/\s+/).map((w) => w.replace(/\W+$/, ''));
    // It counts with words after it. A START does nothing: MSG91 does not say when it was written, so it could be older than a STOP.
    return words[0] === 'STOP' || words[0] === 'UNSUBSCRIBE' ? [{ kind: 'stop', phone }] : [];
  }
  const status = STATUS[String(b.status)];
  if (!status || typeof b.CRQID !== 'string' || !UUID.test(b.CRQID)) return [];
  const said = typeof b.failureReason === 'string' ? oneLine(b.failureReason, 200) : '';
  const bad = status === 'failed' || status === 'rejected';
  const error = String(b.status) === '9' ? 'This number is on the do-not-disturb list, so it gets no advertising.' : String(b.status) === '17' ? 'This number blocked SMS from businesses.' : said ? `It was not delivered: ${said}` : null;
  return [{ kind: 'status', id: b.CRQID, phone, status, error: bad ? error : null, blocked: String(b.status) === '17' }];
}
