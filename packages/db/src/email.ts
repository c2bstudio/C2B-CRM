import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { readText } from './answer.js';
import { signAws, type AwsKey } from './aws.js';
import { asJobRunner, type Db, type Tx } from './tenant.js';

/** Why one more email may not go out today, or null when it may (migration 0052). `own` leaves out what others sent, for a preview. */
export async function emailLimit(tx: Tx, kind: 'workflow' | 'hand', to: string, own = false): Promise<'address' | 'day' | null> {
  const { rows: [r] } = (await tx.execute(sql`select email_limit(${kind === 'workflow'}, ${to}::citext, ${own}) as why`)) as unknown as { rows: { why: 'address' | 'day' | null }[] };
  return r!.why;
}

/** What an email says. The look is the same for all of them, so only the words are kept. */
export interface EmailContent {
  heading: string;
  /** Paragraphs; a line break inside one is kept. */
  lines: string[];
  button?: { label: string; url: string };
  /** Small print under the button. */
  note?: string;
  /** In our own name, whatever brand the workspace has. */
  ours?: true;
}

export interface EmailSetup {
  from: string; region: string; key: AwsKey;
  /** Mail about someone's own account goes through this one. SES counts each region's limits apart, so what workspaces send cannot use up the room for a password reset. */
  accountRegion: string;
  /** SES reports bounces and complaints through this configuration set. */
  configurationSet: string | null;
  /** The same for the account region: a configuration set belongs to one region. */
  accountConfigurationSet: string | null;
  webOrigin: string; apiOrigin: string; linkKey: Buffer;
}

/** How to send, or null while email is not set up. Half a setup stops the worker instead of losing mail quietly. */
export function emailSetup(linkKey: Buffer, env: NodeJS.ProcessEnv = process.env): EmailSetup | null {
  const get = (name: string) => env[name]?.trim() || null;
  const from = get('EMAIL_FROM');
  if (!from) return null;
  const id = get('AWS_ACCESS_KEY_ID');
  const secret = get('AWS_SECRET_ACCESS_KEY');
  const webOrigin = get('WEB_ORIGIN');
  const apiOrigin = get('API_ORIGIN');
  if (!id || !secret || !webOrigin || !apiOrigin) throw new Error('Invalid environment: EMAIL_FROM needs AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, WEB_ORIGIN and API_ORIGIN');
  if (!/^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/.test(from)) throw new Error('Invalid environment: EMAIL_FROM must be one email address');
  const region = get('AWS_REGION') ?? 'ap-south-1';
  const accountRegion = get('ACCOUNT_EMAIL_REGION') ?? region;
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(accountRegion)) throw new Error('Invalid environment: ACCOUNT_EMAIL_REGION must be an AWS region, such as ap-southeast-1');
  if (env.NODE_ENV === 'production' && accountRegion === region) throw new Error('Invalid environment: EMAIL_FROM needs ACCOUNT_EMAIL_REGION, another AWS region than AWS_REGION, so that password resets have a sending limit of their own');
  return { from, region, accountRegion, key: { id, secret }, configurationSet: get('SES_CONFIGURATION_SET'), accountConfigurationSet: get('ACCOUNT_SES_CONFIGURATION_SET'), webOrigin, apiOrigin, linkKey };
}

/** Proves an unsubscribe link came from us; worked out each time, so none is stored. */
export const unsubscribeToken = (linkKey: Buffer, emailId: string): string => createHmac('sha256', linkKey).update(`unsubscribe.${emailId.toLowerCase()}`).digest('base64url');

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Black or white, whichever reads better on this colour. */
export function inkOn(color: string): '#ffffff' | '#141414' | '#000000' {
  const light = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
  };
  const [white, ink] = [1.05 / light(color), light(color) / light('#141414')];
  return Math.max(white, ink) < 4.5 ? '#000000' : white >= ink ? '#ffffff' : '#141414'; // for the greys in between only black can be read
}

/** The same words as HTML and as plain text. Styles are inline: many mail apps drop the rest. */
export function renderEmail(business: string, c: EmailContent, unsubscribe: string | null, color = '#1c1917'): { html: string; text: string } {
  const p = (style: string, text: string) => `<p style="margin:0 0 16px;${style}">${escape(text).replace(/\n/g, '<br>')}</p>`;
  const foot = unsubscribe ? `You get this because you are in touch with ${business}.` : `Sent for ${business}.`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light"></head>
<body style="margin:0;background:#f5f5f4;padding:24px 12px;font-family:-apple-system,'Segoe UI',Roboto,'Noto Sans',Arial,sans-serif;color:#1c1917">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e7e5e4;border-radius:8px"><tr><td style="padding:28px 24px;font-size:15px;line-height:1.6">
${p('font-size:13px;color:#57534e', business)}<h1 style="margin:0 0 16px;font-size:20px;line-height:1.35">${escape(c.heading)}</h1>
${c.lines.map((l) => p('', l)).join('\n')}
${c.button ? `<p style="margin:24px 0"><a href="${escape(c.button.url)}" style="display:inline-block;background:${color};color:${inkOn(color)};text-decoration:none;padding:11px 18px;border-radius:6px;font-weight:600">${escape(c.button.label)}</a></p>
${p('font-size:13px;color:#57534e;word-break:break-all', `Or open this address: ${c.button.url}`)}` : ''}
${c.note ? p('font-size:13px;color:#57534e', c.note) : ''}</td></tr></table>
<p style="margin:16px 0 0;font-size:12px;color:#57534e">${escape(foot)}${unsubscribe ? ` <a href="${escape(unsubscribe)}" style="color:#57534e">Stop these emails</a>` : ''}</p>
</td></tr></table></body></html>`;
  const text = [c.heading, ...c.lines, ...(c.button ? [`${c.button.label}: ${c.button.url}`] : []), ...(c.note ? [c.note] : []), `--\n${foot}${unsubscribe ? `\nStop these emails: ${unsubscribe}` : ''}`].join('\n\n');
  return { html, text };
}

/** A visitor can type any name and any address, so a name must not turn into a link in the email they cause. */
export const plainName = (name: string): string => name.replace(/:\/\//g, ': ').replace(/\.(?=\p{L}{2})/gu, '. ');

/** As much of a name as fits. An encoded word may be 75 characters at most. */
function headerName(name: string): string {
  let kept = '';
  for (const c of name) {
    if (Buffer.byteLength(kept + c) > 45) break;
    kept += c;
  }
  return kept;
}

/** How SES answered. `final`: this email can never go, so it is not tried again. */
export interface EmailResult { id: string | null; error: string | null; final: boolean }
export type EmailPost = (url: string, headers: Record<string, string>, body: string) => Promise<{ status: number; body: string; type?: string }>;

const postAws: EmailPost = async (url, headers, body) => {
  const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000), redirect: 'error' });
  return { status: res.status, body: await readText(res), type: res.headers.get('x-amzn-errortype') ?? undefined };
};

interface Due { id: string; workspace_id: string; kind: string; to_email: string; subject: string; content: EmailContent; optional: boolean; attempt: number; business: string; reply_to: string | null;
  /** The agency's own name, colour, sender and address, where it has them. */
  brand: string | null; brand_color: string | null; sender: string | null; host: string | null }

/** Account mail is from us, or the agency whose name the app carries; everything else reads as from the business, and answers go to it. */
const OURS = new Set(['invitation', 'password_reset', 'billing', 'verify_email']);
/** What someone needs to get into their own account. Some of these come with later migrations. */
const ACCOUNT = new Set(['password_reset', 'verify_email', 'billing']);

/** Our buttons all lead to our own app. One written for an agency's address that no longer works, or is someone else's by now, leads to ours. */
function hereNow(url: string, webOrigin: string, host: string | null): string {
  const at = new URL(url);
  return at.host === host || at.origin === new URL(webOrigin).origin ? url : new URL(at.pathname + at.search + at.hash, webOrigin).href;
}

export async function sendEmail(setup: EmailSetup, e: Due, post: EmailPost = postAws): Promise<EmailResult> {
  const unsubscribe = e.optional ? `${e.id}.${unsubscribeToken(setup.linkKey, e.id)}` : null;
  // An agency pays us, so what we write about that is always ours.
  const ours = e.content.ours || e.kind === 'billing' || (OURS.has(e.kind) && !e.brand);
  const by = ours ? 'C2B CRM' : OURS.has(e.kind) ? e.brand! : e.business;
  const content = e.content.button ? { ...e.content, button: { ...e.content.button, url: hereNow(e.content.button.url, setup.webOrigin, e.host) } } : e.content;
  const { html, text } = renderEmail(by, content, unsubscribe && `${e.host ? `https://${e.host}` : setup.webOrigin}/unsubscribe#${unsubscribe}`, (!ours && e.brand_color) || undefined);
  // An encoded word, so a name in any script or with odd marks is safe in the header.
  const name = headerName(by);
  const sender = ours ? null : e.sender;
  // An agency's own domain is only verified where its other mail goes from.
  const region = ACCOUNT.has(e.kind) && !sender ? setup.accountRegion : setup.region;
  const reports = region === setup.region ? setup.configurationSet : setup.accountConfigurationSet;
  const url = `https://email.${region}.amazonaws.com/v2/email/outbound-emails`;
  const body = JSON.stringify({
    FromEmailAddress: `=?UTF-8?B?${Buffer.from(name).toString('base64')}?= <${sender || setup.from}>`,
    Destination: { ToAddresses: [e.to_email] },
    ...(e.reply_to && !OURS.has(e.kind) && { ReplyToAddresses: [e.reply_to] }),
    ...(reports && { ConfigurationSetName: reports }),
    // Comes back in reports of bounces, also when the answer with SES's own id was lost.
    EmailTags: [{ Name: 'email_id', Value: e.id }],
    Content: { Simple: {
      Subject: { Data: e.subject, Charset: 'UTF-8' }, Body: { Html: { Data: html, Charset: 'UTF-8' }, Text: { Data: text, Charset: 'UTF-8' } },
      ...(unsubscribe && { Headers: [
        { Name: 'List-Unsubscribe', Value: `<${setup.apiOrigin}/v1/email/unsubscribe/${unsubscribe}>` }, { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' },
      ] }),
    } },
  });
  try {
    const res = await post(url, signAws(setup.key, region, 'ses', 'POST', new URL(url), { 'content-type': 'application/json' }, body), body);
    if (res.status === 200) return { id: sesId(res.body), error: null, final: false };
    // The agency's domain may have stopped working since it was last looked at: from us, then.
    // A way into someone's account does not wait for the shared limit either: from us, it has one of its own.
    if (sender && (res.status === 400 || ACCOUNT.has(e.kind))) return sendEmail(setup, { ...e, sender: null }, post);
    // These two are this email (a bad address); a paused account or a limit answers 400 as well, and passes.
    // So does a sender not verified yet, which is our setup and not this email.
    return { id: null, error: `ses ${res.status}`, final: res.status === 400 && /^(BadRequest|MessageRejected)/.test(res.type ?? '') && !/not verified/i.test(res.body) };
  } catch {
    if (sender && ACCOUNT.has(e.kind)) return sendEmail(setup, { ...e, sender: null }, post);
    // It may have gone and only the answer was lost. It is sent again all the same: a second copy does less harm than an invitation or password link that never comes.
    return { id: null, error: 'connection', final: false };
  }
}

/** SES's own id for a mail it took. Null when the answer cannot be read: the mail went all the same, and is not sent again for it. */
export const sesId = (body: string): string | null => {
  try { return String((JSON.parse(body) as { MessageId?: unknown } | null)?.MessageId ?? '') || null; } catch { return null; }
};

/** Sends what is due, a batch at a time. Answers how many it tried. */
export async function sendEmails(db: Db, setup: EmailSetup, post?: EmailPost): Promise<number> {
  await asJobRunner(db, (tx) => tx.execute(sql`select email_expire()`));
  const { rows: due } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from email_claim(10, true)`))) as unknown as { rows: Due[] };
  let slow = false;
  await Promise.all(due.map(async (e) => {
    // Someone may have paused or stopped its campaign since it was taken, or unsubscribed.
    if (e.kind === 'campaign' && !((await asJobRunner(db, (tx) => tx.execute(sql`select email_may(${e.id}::uuid, ${e.attempt}) as ok`))) as unknown as { rows: { ok: boolean }[] }).rows[0]!.ok) return;
    const { id, error, final } = await sendEmail(setup, e, post);
    await asJobRunner(db, (tx) => tx.execute(sql`select email_finish(${e.id}::uuid, ${e.attempt}, ${id}, ${error}, ${final})`));
    slow ||= error === 'ses 429';
  }));
  // Over our rate at SES, or over the day's limit: hold back a little.
  if (slow) await new Promise((r) => setTimeout(r, 1000));
  return due.length;
}
