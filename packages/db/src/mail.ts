import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { readBytes, readText } from './answer.js';
import { signAws, type AwsKey } from './aws.js';
import { sesId, type EmailPost, type EmailSetup } from './email.js';
import { Disconnected, stillConnected, whileConnected, type Still } from './connected.js';
import { googleCall, GoogleRefused, GoogleTrouble, type GoogleAccount, type GoogleSetup } from './google.js';
import { decodeWords, htmlToText, oneLine, readAddresses, readIds, readMail, tidyText, writeMail, type MailFile } from './mime.js';
import { FILE_KINDS, putIncoming, readStored, type StorageSetup } from './storage.js';
import { asJobRunner, type Db } from './tenant.js';

/** Email in the inbox: people's Gmail, the workspace's own address, and the answers to both. */

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
/** On what we send, so that it is known again when Gmail tells us of it. */
const MARK = 'X-C2B-Message';
const MAX_FILE = 25 * 1024 * 1024;
const MAX_FILES = 10;
/** After this many readings in a row that failed, the email that stops them comes in without its files, or not at all. */
const GIVE_UP_AFTER = 6;
/** How far back the first reading goes. */
const FIRST_DAYS = 90;

export interface MailSetup { google: GoogleSetup | null; key: Buffer | null; storage: StorageSetup | null; inbound: InboundSetup | null; go?: typeof fetch }

/** The same email always gives the same file ids, so reading it twice leaves nothing behind in the bucket. */
const fileId = (of: string): string => {
  const h = createHash('sha256').update(of).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const ENDINGS: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', zip: 'application/zip', txt: 'text/plain', csv: 'text/csv',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export interface KeptFile { id: string; name: string; type: string; size: number }
/** Keeps what may be kept, and names what was not. */
export async function keepFiles(setup: Pick<MailSetup, 'storage' | 'go'>, workspaceId: string, of: string, files: { name: string; size: number; type?: string; read: () => Promise<Buffer> }[], still?: Still): Promise<{ kept: KeptFile[]; left: string[] }> {
  const kept: KeptFile[] = [];
  const left: string[] = [];
  for (const [i, f] of files.entries()) {
    const name = oneLine(f.name.replace(/[/\\]/g, '_'), 200) || 'file';
    const end = /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toLowerCase() ?? '';
    const type = Object.hasOwn(ENDINGS, end) ? ENDINGS[end]! : f.type && Object.hasOwn(FILE_KINDS, f.type) ? f.type : null;
    if (!type || !setup.storage || f.size > MAX_FILE || kept.length >= MAX_FILES) { left.push(name); continue; }
    const body = await f.read();
    if (!body.length || body.length > MAX_FILE) { left.push(name); continue; }
    const id = fileId(`${workspaceId}.${of}.${i}`);
    const { storage, go } = setup;
    const put = (gone?: AbortSignal) => putIncoming(storage, workspaceId, id, body, type, go, gone);
    // From a connected account: storing stops with it too. What was stored all the same has no record, and goes with the rule for incoming/.
    await (still ? whileConnected(still, put) : put());
    kept.push({ id, name, type, size: body.length });
  }
  return { kept, left };
}
const leftOut = (text: string, left: string[]) => (left.length ? `${text}\n\n[Not kept: ${oneLine(left.join(', '), 500)}]` : text);

interface Email {
  external: string; thread: string; rfc: string | null; refs: string[]; mine: boolean; name: string | null; email: string | null; sender: string | null; subject: string; body: string; at: string;
  marker: string | null; files: KeptFile[]; box?: string; lease?: number;
}
const save = async (db: Db, workspaceId: string, accountId: string | null, mail: Email): Promise<void> => {
  await asJobRunner(db, (tx) => tx.execute(sql`select mail_in(${workspaceId}::uuid, ${accountId}::uuid, ${JSON.stringify(mail)}::jsonb)`));
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const markOf = (value: string | undefined) => (value && UUID.test(value.trim()) ? value.trim() : null);

// Gmail -----------------------------------------------------------------------------
interface Mailbox { id: string; workspace_id: string; user_id: string; email: string; refresh_token: Uint8Array; history: string | null; page: string | null; all_mail: boolean; lease: number; tries: number }
interface GmailPart { mimeType?: string; filename?: string; headers?: { name: string; value: string }[]; body?: { data?: string; attachmentId?: string; size?: number }; parts?: GmailPart[] }
interface GmailMessage { id: string; threadId: string; labelIds?: string[]; internalDate?: string; payload?: GmailPart }

const headersOf = (m: GmailMessage) => new Map((m.payload?.headers ?? []).toReversed().map((h) => [h.name.toLowerCase(), h.value]));

/** Only then is our mark ours: anyone can put it on what they send to us. */
const isSent = (m: GmailMessage) => m.labelIds?.includes('SENT') ?? false;

/** Runs over a list a few at a time. */
async function each<T, R>(list: T[], at: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < list.length; i += at) out.push(...(await Promise.all(list.slice(i, i + at).map(work))));
  return out;
}

async function readMailbox(db: Db, setup: MailSetup & { google: GoogleSetup; key: Buffer }, box: Mailbox & GoogleAccount): Promise<{ history: string; page: string | null; again: boolean }> {
  const go = setup.go ?? fetch;
  const ask = async (path: string, ms?: number) => {
    const a = await googleCall(setup.google, setup.key, box, 'GET', `${GMAIL}/${path}`, undefined, go, ms);
    if (a.status !== 200 && a.status !== 404) throw new GoogleTrouble(`Gmail answered ${a.status}`);
    return a;
  };
  /** Looks at who wrote each, and brings in the ones that belong here. */
  const bring = async (ids: string[]) => {
    const heads = (await each(ids, 10, async (id) => {
      const a = await ask(`messages/${id}?format=metadata&${['From', 'To', 'Cc', 'Reply-To', MARK].map((h) => `metadataHeaders=${h}`).join('&')}`);
      const m = a.body as unknown as GmailMessage;
      // Deleted since, or nothing anyone wrote to us.
      if (a.status === 404 || m.labelIds?.some((l) => ['DRAFT', 'SPAM', 'TRASH', 'CHAT'].includes(l))) return [];
      const h = headersOf(m);
      const named = (names: string[]) => [...new Set(names.flatMap((n) => readAddresses(h.get(n))).map((p) => p.email).filter((e) => e.toLowerCase() !== box.email.toLowerCase()))].slice(0, 100);
      return [{ id: m.id, thread: m.threadId, people: named(['from', 'to', 'cc', 'reply-to']), by: named(isSent(m) ? ['to', 'cc'] : ['from']), ours: isSent(m) && markOf(h.get(MARK.toLowerCase())) !== null }];
    })).flat();
    if (!heads.length) return;
    const { rows } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from mail_wanted(${box.id}::uuid, ${JSON.stringify(heads)}::jsonb)`))) as unknown as { rows: { id: string }[] };
    // Oldest first, and one at a time: files are held in memory. The list is newest first.
    const wanted = new Set(rows.map((r) => r.id));
    for (const { id } of heads.toReversed().filter((h) => wanted.has(h.id))) {
      const a = await ask(`messages/${id}?format=full`, 30_000);
      if (a.status !== 200) continue;
      const m = a.body as unknown as GmailMessage;
      try {
        await bringOne(m);
      } catch (err) {
        if (box.tries < GIVE_UP_AFTER || err instanceof GoogleRefused || err instanceof Disconnected) throw err;
        // It is still in Gmail; the ones after it matter more.
        await bringOne(m, true).catch(() => {});
      }
    }
  };
  const bringOne = async (m: GmailMessage, bare = false) => {
    const h = headersOf(m);
    const plain: string[] = [];
    const html: string[] = [];
    const files: { name: string; size: number; type?: string; read: () => Promise<Buffer> }[] = [];
    let seen = 0;
    const walk = (p: GmailPart): void => {
      if (++seen > 200) return;
      if (p.filename || p.body?.attachmentId) {
        const attachment = p.body?.attachmentId;
        files.push({ name: decodeWords(p.filename || 'file'), size: p.body?.size ?? 0, type: p.mimeType, read: async () => {
          const data = attachment ? ((await ask(`messages/${m.id}/attachments/${attachment}`, 60_000)).body.data as string | undefined) : p.body?.data;
          await stillConnected(box.still); // before a copy is kept
          return Buffer.from(data ?? '', 'base64url');
        } });
      } else if (p.body?.data && p.mimeType?.startsWith('text/')) (p.mimeType === 'text/html' ? html : plain).push(Buffer.from(p.body.data, 'base64url').toString('utf8'));
      p.parts?.forEach(walk);
    };
    if (m.payload) walk(m.payload);
    const mine = isSent(m);
    const from = readAddresses(h.get('from'))[0] ?? null;
    const other = mine ? readAddresses(h.get('to'))[0] ?? null : readAddresses(h.get('reply-to'))[0] ?? from;
    // The mailbox, not the connection: connected again, it is not all new.
    const external = `${box.email.toLowerCase()}:${m.id}`;
    const { kept, left } = bare ? { kept: [], left: files.map((f) => f.name) } : await keepFiles(setup, box.workspace_id, external, files, box.still);
    await save(db, box.workspace_id, box.id, {
      external, thread: m.threadId, rfc: readIds(h.get('message-id'))[0] ?? null, refs: [], mine, name: other && (other.name ?? (from?.email === other.email ? from.name : null)), email: other?.email ?? null,
      sender: from && (from.name ?? from.email), subject: oneLine(decodeWords(h.get('subject') ?? ''), 300), body: leftOut(tidyText(plain.join('\n').trim() ? plain.join('\n') : htmlToText(html.join('\n'))), left),
      at: new Date(Number(m.internalDate) || Date.now()).toISOString(), marker: mine ? markOf(h.get(MARK.toLowerCase())) : null, files: kept, lease: box.lease,
    });
  };

  let { history, page } = box;
  if (!history) {
    // Before the first page, so nothing that comes in meanwhile is missed.
    history = String((await ask('profile')).body.historyId ?? '');
    if (!/^\d{1,20}$/.test(history)) throw new GoogleTrouble('Gmail gave no place to go on from');
    page = '';
  }
  let more = false;
  const news = await ask(`history?startHistoryId=${history}&historyTypes=messageAdded&maxResults=100`);
  // Too long ago for Google: start over. What is here already is not saved twice.
  if (news.status === 404) return { history: String((await ask('profile')).body.historyId), page: '', again: true };
  const records = (news.body.history ?? []) as { id: string; messagesAdded?: { message: GmailMessage }[] }[];
  const ids = [...new Set(records.flatMap((r) => r.messagesAdded ?? []).map((x) => x.message.id))];
  if (ids.length) await bring(ids.toReversed());
  more = Boolean(news.body.nextPageToken) && records.length > 0;
  history = more ? records.at(-1)!.id : String(news.body.historyId ?? history);
  if (page !== null && !more) {
    const list = (await ask(`messages?maxResults=50&q=${encodeURIComponent(`newer_than:${FIRST_DAYS}d -in:chats`)}${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`)).body as { messages?: { id: string }[]; nextPageToken?: string };
    await bring((list.messages ?? []).map((m) => m.id));
    page = list.nextPageToken ?? null;
  }
  return { history, page, again: more || page !== null };
}

/** Reads the mailboxes that are due. Answers how many. */
export async function readMailboxes(db: Db, setup: MailSetup): Promise<number> {
  const { google, key } = setup;
  if (!google || !key) return 0;
  const { rows } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from mail_claim(3)`))) as unknown as { rows: Mailbox[] };
  await Promise.all(rows.map(async (box) => {
    const still = async () => ((await asJobRunner(db, (tx) => tx.execute(sql`select mail_read_still(${box.id}::uuid, ${box.lease}) as ok`))) as unknown as { rows: { ok: boolean }[] }).rows[0]!.ok;
    const r = await readMailbox(db, { ...setup, google, key }, { ...box, still }).catch(async (err: unknown) => {
      if (err instanceof GoogleRefused) await asJobRunner(db, (tx) => tx.execute(sql`select google_refused(${box.id}::uuid, ${box.refresh_token})`));
      return { history: null, page: null, again: false };
    });
    await asJobRunner(db, (tx) => tx.execute(sql`select mail_read(${box.id}::uuid, ${box.lease}, ${r.history}, ${r.page}, ${r.again})`));
  }));
  return rows.length;
}

// The workspace's own address ---------------------------------------------------------
export interface InboundSetup { domain: string; bucket: string; region: string; key: AwsKey }
/** Mail that Amazon SES takes for us and leaves in a bucket; null until it is set up. */
export function inboundSetup(env: NodeJS.ProcessEnv = process.env): InboundSetup | null {
  const get = (n: string) => env[n]?.trim() || null;
  const domain = get('INBOUND_EMAIL_DOMAIN');
  if (!domain) return null;
  const [bucket, id, secret] = [get('INBOUND_EMAIL_BUCKET'), get('AWS_ACCESS_KEY_ID'), get('AWS_SECRET_ACCESS_KEY')];
  if (!bucket || !id || !secret) throw new Error('Invalid environment: INBOUND_EMAIL_DOMAIN needs INBOUND_EMAIL_BUCKET, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY');
  if (!/^[a-z0-9.-]{3,63}$/.test(bucket) || !/^[a-z0-9.-]{3,190}$/.test(domain)) throw new Error('Invalid environment: INBOUND_EMAIL_DOMAIN or INBOUND_EMAIL_BUCKET is not a name');
  return { domain, bucket, region: get('AWS_REGION') ?? 'ap-south-1', key: { id, secret } };
}

/** An email as Amazon left it in the bucket. */
async function readTaken(inbound: InboundSetup, object: string, go: typeof fetch): Promise<ReturnType<typeof readMail>> {
  const url = new URL(`https://${inbound.bucket}.s3.${inbound.region}.amazonaws.com/${object.split('/').map(encodeURIComponent).join('/')}`);
  const res = await go(url, { headers: signAws(inbound.key, inbound.region, 's3', 'GET', url, {}, ''), signal: AbortSignal.timeout(60_000), redirect: 'error' });
  if (!res.ok) throw new Error(`storage answered ${res.status}`);
  return readMail(await readBytes(res, 50_000_000)); // SES takes 40 MB at most
}

/** Reads emails to the workspaces' own addresses. The ones that failed are tried again later. */
export async function readInbound(db: Db, setup: MailSetup): Promise<{ read: number; failed: number }> {
  const { inbound } = setup;
  if (!inbound) return { read: 0, failed: 0 };
  let failed = 0;
  const go = setup.go ?? fetch;
  const { rows } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from channel_event_claim('ses', 3)`))) as unknown as { rows: { id: string; workspace_id: string; lease: number; payload: { object: string; local: string; at: string } }[] };
  for (const e of rows) {
    try {
      const m = await readTaken(inbound, e.payload.object, go);
      const who = m.replyTo ?? m.from;
      // Amazon's name for this delivery. The Message-ID is the sender's to choose: one used twice would hide the second email.
      const external = `ses-in:${createHash('sha256').update(e.payload.object).digest('hex')}`;
      const { kept, left } = await keepFiles(setup, e.workspace_id, external, m.files.map((f) => ({ name: f.name, size: f.body.length, type: f.type, read: async () => f.body })));
      await save(db, e.workspace_id, null, {
        external, thread: external, rfc: m.messageId, refs: m.refs, mine: false, name: m.replyTo?.name ?? m.from?.name ?? null, email: who?.email ?? null, sender: m.from && (m.from.name ?? m.from.email),
        subject: m.subject, body: leftOut(m.text, left), at: e.payload.at, marker: null, files: kept, box: `${e.payload.local}@${inbound.domain}`,
      });
      await asJobRunner(db, (tx) => tx.execute(sql`select channel_event_done(${e.id}::uuid, ${e.lease})`));
    } catch { failed++; /* it stays queued and is read again later */ }
  }
  return { read: rows.length - failed, failed };
}

/**
 * Sends ourselves an email once a day and reads it back the way any other comes in: only then are addresses given out.
 * Answers whether one was sent or read.
 */
export async function proveInbound(db: Db, setup: MailSetup, email: EmailSetup | null, post: EmailPost = postAws): Promise<boolean> {
  const { inbound } = setup;
  if (!inbound || !email) return false;
  const what = `${inbound.domain}/${inbound.bucket}/${inbound.region}`;
  const [there] = ((await asJobRunner(db, (tx) => tx.execute(sql`select * from mail_trial_there(${what})`))) as unknown as { rows: { local: string; object: string }[] }).rows;
  if (there) {
    const m = await readTaken(inbound, there.object, setup.go ?? fetch);
    if (m.subject !== there.local) return false;
    await asJobRunner(db, (tx) => tx.execute(sql`select mail_trial_done(${there.local})`));
    return true;
  }
  const [due] = ((await asJobRunner(db, (tx) => tx.execute(sql`select mail_trial_due(${what}, ${inbound.domain}) as local`))) as unknown as { rows: { local: string | null }[] }).rows;
  if (!due?.local) return false;
  const to = `${due.local}@${inbound.domain}`;
  const raw = writeMail({ from: { name: null, email: email.from }, to: { name: null, email: to }, subject: due.local, refs: [], text: 'A check that email arrives.', files: [], headers: {}, messageId: `<${due.local}@${email.from.split('@')[1]}>` });
  const res = await postMail(email, to, raw, null, post);
  if (res.status !== 200) throw new Error(`The trial mail was not taken: ${res.status}`);
  return true;
}

// Answers -----------------------------------------------------------------------------
interface Out {
  id: string; workspace_id: string; conversation_id: string; lease: number; body: string; author: string | null; business: string; account_id: string | null; refresh_token: Uint8Array | null; mailbox: string; thread: string | null;
  subject: string; to_email: string | null; to_name: string | null; refs: string[]; stopped: boolean; wanted: number; files: { id: string; copy: number; name: string; type: string; size: string | number }[];
}
interface Sent { result: 'sent' | 'retry' | 'failed'; external?: string; rfc?: string; thread?: string; error?: string }
const UNSURE = 'We do not know whether this was sent. Look in your sent mail before trying again.';
/** The mailbox was disconnected since this was taken in hand: the next look says so to the person. */
const GONE: Sent = { result: 'retry', error: 'That mailbox is no longer connected.' };
const ASK = 'We do not know whether this was sent. Ask before sending it again.';

async function sendOne(setup: MailSetup, email: EmailSetup | null, m: Out, post: EmailPost, still: () => Promise<boolean>): Promise<Sent> {
  if (!m.to_email) return { result: 'failed', error: 'There is no address to answer to.' };
  if (m.stopped) return { result: 'failed', error: 'Mail to this address came back before, so it was not sent.' };
  if (m.files.length !== m.wanted) return { result: 'failed', error: 'A file that goes with it was deleted.' };
  // Answers to it would not come here.
  if (!m.account_id && setup.inbound && !m.mailbox.toLowerCase().endsWith(`@${setup.inbound.domain}`)) return { result: 'failed', error: 'That mailbox is no longer connected.' };
  const files: MailFile[] = [];
  if (m.files.length) {
    if (!setup.storage) return { result: 'retry', error: 'Files are not set up on this server.' };
    for (const f of m.files) files.push({ name: f.name, type: f.type, body: await readStored(setup.storage, m.workspace_id, f.id, f.copy, setup.go) });
  }
  const subject = m.refs.length && !/^re:/i.test(m.subject) ? `Re: ${m.subject}` : m.subject || '(no subject)';
  const common = { to: { name: m.to_name, email: m.to_email }, subject, refs: m.refs.toReversed(), text: m.body, files, headers: { [MARK]: m.id } };
  if (m.account_id && m.refresh_token && setup.google && setup.key) {
    const account: GoogleAccount = { id: m.account_id, refresh_token: m.refresh_token, still };
    const raw = writeMail({ ...common, from: { name: m.author, email: m.mailbox }, messageId: `<${m.id}@${m.mailbox.split('@')[1]}>` });
    const thread = m.thread ? { threadId: m.thread } : {};
    // Files go by the way that takes 35 MB; the plain one takes far less.
    const a = await googleCall(setup.google, setup.key, account, 'POST', files.length ? `${GMAIL.replace('/gmail/', '/upload/gmail/')}/messages/send?uploadType=multipart` : `${GMAIL}/messages/send`,
      files.length ? { type: `multipart/related; boundary=${m.id}`, bytes: Buffer.concat([
        Buffer.from(`--${m.id}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(thread)}\r\n--${m.id}\r\nContent-Type: message/rfc822\r\n\r\n`), raw, Buffer.from(`\r\n--${m.id}--\r\n`),
      ]) } : { raw: raw.toString('base64url'), ...thread }, setup.go ?? fetch, 90_000);
    // Without its id it went all the same: reading the mailbox finds it by our mark.
    if (a.status === 200) return { result: 'sent', external: typeof a.body.id === 'string' ? `${m.mailbox.toLowerCase()}:${a.body.id}` : undefined, thread: typeof a.body.threadId === 'string' ? a.body.threadId : undefined };
    const said = a.body.error as { message?: unknown; errors?: { reason?: string }[] } | undefined;
    if (a.status === 403 && said?.errors?.some((e) => /rateLimitExceeded/i.test(e.reason ?? ''))) return { result: 'retry', error: 'Gmail takes no more mail right now.' };
    return { result: 'failed', error: `Gmail did not take it: ${oneLine(String(said?.message ?? a.status), 200)}` };
  }
  if (m.account_id || !email || !setup.inbound) return { result: 'retry', error: 'Email is not set up on this server.' };
  const raw = writeMail({ ...common, from: { name: m.author ? `${m.author}, ${m.business}` : m.business, email: email.from }, replyTo: m.mailbox, messageId: `<${m.id}@${email.from.split('@')[1]}>` });
  if (!(await still())) return GONE;
  let res: { status: number; body: string };
  try {
    res = await postMail(email, m.to_email, raw, m.id, post);
  } catch {
    return { result: 'failed', error: ASK };
  }
  if (res.status === 200) {
    const id = sesId(res.body);
    if (!id) return { result: 'sent', thread: m.conversation_id };
    // SES puts its own Message-ID on the mail; answers will name that one.
    return { result: 'sent', external: `ses:${id}`, rfc: `<${id}@${email.region === 'us-east-1' ? 'email' : email.region}.amazonses.com>`, thread: m.conversation_id };
  }
  // It may have gone before the trouble began.
  if (res.status >= 500) return { result: 'failed', error: ASK };
  return res.status === 400 ? { result: 'failed', error: 'The mail service did not take this email.' } : { result: 'retry', error: 'The mail service is not taking mail right now.' };
}

const postAws: EmailPost = async (url, headers, body) => {
  const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(90_000), redirect: 'error' });
  return { status: res.status, body: await readText(res) };
};

/** Has SES send a mail as it is. With its id its bounces are told to us. */
async function postMail(email: EmailSetup, to: string, raw: Buffer, id: string | null, post: EmailPost): Promise<{ status: number; body: string }> {
  const url = `https://email.${email.region}.amazonaws.com/v2/email/outbound-emails`;
  const body = JSON.stringify({ Destination: { ToAddresses: [to] }, ...(id && { ...(email.configurationSet && { ConfigurationSetName: email.configurationSet }), EmailTags: [{ Name: 'email_id', Value: id }] }), Content: { Raw: { Data: raw.toString('base64') } } });
  return post(url, signAws(email.key, email.region, 'ses', 'POST', new URL(url), { 'content-type': 'application/json' }, body), body);
}

/** Sends the answers that wait. Answers how many it tried. */
export async function sendAnswers(db: Db, setup: MailSetup, email: EmailSetup | null, post: EmailPost = postAws): Promise<number> {
  const { rows } = (await asJobRunner(db, (tx) => tx.execute(sql`select * from mail_out_claim(3)`))) as unknown as { rows: Out[] };
  await Promise.all(rows.map(async (m) => {
    const still = async () => ((await asJobRunner(db, (tx) => tx.execute(sql`select mail_out_still(${m.id}::uuid, ${m.lease}, ${m.account_id}::uuid) as ok`))) as unknown as { rows: { ok: boolean }[] }).rows[0]!.ok;
    const r = await sendOne(setup, email, m, post, still).catch(async (err: unknown): Promise<Sent> => {
      if (err instanceof GoogleRefused) await asJobRunner(db, (tx) => tx.execute(sql`select google_refused(${m.account_id}::uuid, ${m.refresh_token})`));
      if (err instanceof Disconnected) return GONE;
      // Never twice: when it may have gone, a person decides. If it did, Gmail tells us and it turns to sent by itself.
      if (err instanceof GoogleTrouble && err.unsure) return { result: 'failed', error: UNSURE };
      return { result: 'retry', error: err instanceof GoogleRefused ? 'Google no longer lets us in. Connect it again in Settings.' : 'It could not be sent right now.' };
    });
    await asJobRunner(db, (tx) => tx.execute(sql`select message_out_done(${m.id}::uuid, ${m.lease}, ${r.result}, ${r.external ?? null}, ${r.rfc ?? null}, ${r.thread ?? null}, ${r.error ?? null})`));
  }));
  return rows.length;
}
