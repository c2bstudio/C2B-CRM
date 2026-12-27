import { sql } from 'drizzle-orm';
import { beforeAll, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { contacts, leads } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withTenant, type Db } from '../src/tenant.js';
import { sealCredential } from '../src/razorpay.js';
import { googleOwner } from '../src/google.js';
import type { EmailSetup } from '../src/email.js';
import { inboundSetup, proveInbound, readInbound, readMailboxes, sendAnswers, type MailSetup } from '../src/mail.js';
import { readMail } from '../src/mime.js';
import { storageSetup } from '../src/storage.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0059, against a stand-in Gmail, SES and bucket.

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let account = '';
const KEY = Buffer.alloc(32, 3);
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2], actorId = w.ownerId) => withTenant(db, { workspaceId: w.workspaceId, actorId }, fn);
const json = (status: number, body?: object) => new Response(body && JSON.stringify(body), { status });
const all = async <T = Record<string, unknown>>(q: string, p: unknown[] = []) => (await pg.query<T>(q, p)).rows;
const b64 = (t: string) => Buffer.from(t).toString('base64url');
async function refused(work: Promise<unknown>, pattern: RegExp) {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(`${err?.message} ${err?.cause?.message}`).toMatch(pattern);
}

interface Kept { id: string; threadId: string; labelIds: string[]; internalDate: string; payload: object; at: number }
const box = new Map<string, Kept>();
let clock = 100;
let oldest = 0;
let trouble: 'revoked' | 'down' | 'busy' | 'silent' | null = null;
let fullReads = 0;
let onFullRead: (() => Promise<unknown>) | null = null;
const sent: { raw: Buffer; threadId?: string }[] = [];
const bucket = new Map<string, Buffer>();
const PDF = Buffer.from('%PDF-1.4 test');
const put = (id: string, over: { thread?: string; from?: string; to?: string; subject?: string; text?: string; html?: string; labels?: string[]; days?: number; file?: string; extra?: [string, string][] } = {}) => {
  const headers = [['From', over.from ?? 'Asha <asha@client.test>'], ['To', over.to ?? 'me@g.test'], ['Subject', over.subject ?? 'Hello'], ['Message-ID', `<${id}@mail.test>`], ...(over.extra ?? [])].map(([name, value]) => ({ name, value }));
  const words = over.html ? { mimeType: 'text/html', body: { data: b64(over.html) } } : { mimeType: 'text/plain', body: { data: b64(over.text ?? `Text of ${id}`) } };
  box.set(id, {
    id, threadId: over.thread ?? `t-${id}`, labelIds: over.labels ?? ['INBOX'], internalDate: String(Date.now() - (over.days ?? 0) * 86_400_000), at: ++clock,
    payload: over.file ? { headers, mimeType: 'multipart/mixed', parts: [words, { mimeType: 'application/octet-stream', filename: over.file, body: { attachmentId: 'att', size: PDF.length } }] } : { headers, ...words },
  });
};
const go = (async (input: string | URL, init: RequestInit = {}) => {
  const url = new URL(input);
  if (url.host === 's3.test' || url.host === 'in-bucket.s3.ap-south-1.amazonaws.com') {
    const key = url.host === 's3.test' ? url.pathname.replace('/crm-files/', '') : `raw${url.pathname}`;
    if (init.method === 'PUT') { bucket.set(key, Buffer.from(init.body as Uint8Array)); return new Response(null); }
    const had = bucket.get(key);
    return had ? new Response(new Uint8Array(had)) : new Response(null, { status: 404 });
  }
  if (url.host === 'oauth2.googleapis.com') return trouble === 'revoked' ? json(400, { error: 'invalid_grant' }) : json(200, { access_token: 'at', expires_in: 0 });
  if (trouble === 'down') return json(503, {});
  const path = url.pathname.replace('/gmail/v1/users/me/', '');
  if (path === 'profile') return json(200, { emailAddress: 'me@g.test', historyId: String(clock) });
  if (path === 'history') {
    const since = Number(url.searchParams.get('startHistoryId'));
    if (since < oldest) return json(404, {});
    const news = [...box.values()].filter((m) => m.at > since);
    return json(200, { historyId: String(clock), ...(news.length && { history: news.map((m) => ({ id: String(m.at), messagesAdded: [{ message: { id: m.id, threadId: m.threadId } }] })) }) });
  }
  if (path === '/uploadmessages/send' || path === 'messages/send') {
    if (trouble === 'busy') return json(403, { error: { message: 'slow down', errors: [{ reason: 'userRateLimitExceeded' }] } });
    let bytes: Buffer;
    let threadId: string | undefined;
    if (path === 'messages/send') {
      const j = JSON.parse(init.body as string) as { raw: string; threadId?: string };
      bytes = Buffer.from(j.raw, 'base64url');
      threadId = j.threadId;
    } else {
      expect(url.searchParams.get('uploadType')).toBe('multipart');
      const mark = /boundary=(\S+)$/.exec((init.headers as Record<string, string>)['content-type']!)![1]!;
      const [, meta, mail] = Buffer.from(init.body as Uint8Array).toString('latin1').split(new RegExp(`(?:^|\\r\\n)--${mark}(?:--)?\\r\\n`));
      threadId = (JSON.parse(meta!.split('\r\n\r\n')[1]!) as { threadId?: string }).threadId;
      bytes = Buffer.from(mail!.slice(mail!.indexOf('\r\n\r\n') + 4), 'latin1');
    }
    sent.push({ raw: bytes, threadId });
    const mail = readMail(bytes);
    const id = `s${sent.length}`;
    put(id, { thread: threadId ?? `t-${id}`, from: 'me@g.test', to: `<${mail.to[0]!.email}>`, subject: mail.subject, text: mail.text, labels: ['SENT'], extra: [['X-C2B-Message', mail.headers.get('x-c2b-message')!]] });
    if (trouble === 'silent') throw new TypeError('fetch failed');
    return json(200, { id, threadId: threadId ?? `t-${id}` });
  }
  if (path === 'messages') {
    const list = [...box.values()].toReversed();
    const from = Number(url.searchParams.get('pageToken') ?? 0);
    return json(200, { messages: list.slice(from, from + 2).map((m) => ({ id: m.id })), ...(from + 2 < list.length && { nextPageToken: String(from + 2) }) });
  }
  if (path.endsWith('/attachments/att')) return json(200, { data: PDF.toString('base64url') });
  if (url.searchParams.get('format') === 'full') { fullReads++; await onFullRead?.(); }
  const had = box.get(path.split('/')[1]!);
  return had ? json(200, had) : json(404, {});
}) as typeof fetch;

const inbound = inboundSetup({ INBOUND_EMAIL_DOMAIN: 'in.crm.test', INBOUND_EMAIL_BUCKET: 'in-bucket', AWS_ACCESS_KEY_ID: 'AK', AWS_SECRET_ACCESS_KEY: 'shh' })!;
const setup: MailSetup = {
  google: { clientId: 'client', clientSecret: 'secret' }, key: KEY, inbound, go,
  storage: storageSetup({ S3_BUCKET: 'crm-files', S3_ENDPOINT: 'https://s3.test', S3_ACCESS_KEY_ID: 'AK', S3_SECRET_ACCESS_KEY: 'shh' }),
};
const ses: EmailSetup = { from: 'crm@us.test', region: 'ap-south-1', accountRegion: 'ap-south-1', key: { id: 'AK', secret: 'shh' }, configurationSet: 'crm', accountConfigurationSet: null, webOrigin: 'https://w.test', apiOrigin: 'https://a.test', linkKey: KEY };
const posts: ReturnType<typeof readMail>[] = [];
let sesSays: { status: number; body: string } | null = null;
const post = async (_url: string, _h: Record<string, string>, body: string) => {
  expect(JSON.parse(body).EmailTags).toEqual([{ Name: 'email_id', Value: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
  posts.push(readMail(Buffer.from(JSON.parse(body).Content.Raw.Data, 'base64')));
  return sesSays ?? { status: 200, body: JSON.stringify({ MessageId: `ses-${posts.length}` }) };
};
/** Reads until there is nothing left to go on with. */
const sync = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) { await pg.query("update google_accounts set mail_next_at = now() - interval '1 second'"); await readMailboxes(db, setup); }
};
const send = async () => { await pg.query("update messages set next_at = now() - interval '1 second' where delivery = 'queued'"); return sendAnswers(db, setup, ses, post); };
const answer = async (conversation: string, body: string, over: { files?: string[] } = {}) => {
  const id = newId();
  await as(a, (tx) => tx.execute(sql`insert into messages (id, workspace_id, conversation_id, direction, author_id, body, delivery, file_ids) values (${id}, ${a.workspaceId}, ${conversation}, 'out', ${a.ownerId}, ${body}, 'queued', ${`{${(over.files ?? []).join(',')}}`}::uuid[])`));
  return id;
};
const message = async (id: string) => (await all<{ delivery: string; error: string | null; external_id: string | null; rfc_id: string | null }>('select delivery, error, external_id, rfc_id from messages where id = $1', [id]))[0]!;

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  await as(a, (tx) => tx.insert(contacts).values({ id: newId(), workspaceId: a.workspaceId, name: 'Asha', email: 'asha@client.test' }));
  await as(a, (tx) => tx.insert(leads).values({ id: newId(), workspaceId: a.workspaceId, name: 'Lee', email: 'lee@lead.test', source: 'web' }));
  account = newId();
  await as(a, (tx) => tx.execute(sql`insert into google_accounts (id, workspace_id, user_id, email, refresh_token, calendar, mail) values (${account}, ${a.workspaceId}, ${a.ownerId}, 'me@g.test', ${sealCredential(KEY, googleOwner(account), 'refresh-1')}, false, true)`));
});

it('reads the last months a page at a time, only mail with people we know, and quietly', async () => {
  put('m1', { days: 40, subject: 'Quote' });
  put('m2', { thread: 't-m1', from: 'me@g.test', to: 'Asha <asha@client.test>', subject: 'Re: Quote', labels: ['SENT'], days: 39 });
  put('m3', { from: 'Bank <no-reply@bank.test>', days: 3 });
  put('m4', { from: 'lee@lead.test', days: 2, html: '<p>Hi <b>there</b></p><script>steal()</script>' });
  put('m5', { labels: ['DRAFT'] });
  put('m6', { labels: ['SPAM'] });
  await sync();
  expect(await all('select c.subject, c.email::text, c.name, c.status, c.last_inbound_at, c.contact_id is not null as contact, c.lead_id is not null as lead, (select count(*)::int from messages m where m.conversation_id = c.id) as n from conversations c order by c.last_message_at')).toEqual([
    { subject: 'Quote', email: 'asha@client.test', name: 'Asha', status: 'closed', last_inbound_at: null, contact: true, lead: false, n: 2 },
    { subject: 'Hello', email: 'lee@lead.test', name: null, status: 'closed', last_inbound_at: null, contact: false, lead: true, n: 1 },
  ]);
  expect(await all("select body from messages where body like 'Hi%'")).toEqual([{ body: 'Hi there' }]);
  expect(await all('select id from notifications')).toEqual([]);
  expect(await all('select mail_page, broken from google_accounts')).toEqual([{ mail_page: null, broken: false }]);
  // A second look at the same mail fetches none of it again.
  const before = fullReads;
  await pg.query('update google_accounts set mail_history = null');
  await sync();
  expect(fullReads).toBe(before);
});

it('brings in new mail with its files, once, and starts over when Google forgot where we were', async () => {
  put('m7', { thread: 't-m1', subject: 'Re: Quote', file: 'plan.pdf', text: 'See the plan' });
  put('m8', { file: 'run.exe', from: 'lee@lead.test', thread: 't-m4' });
  await sync(2);
  const [conversation] = await all<{ id: string; status: string; preview: string; fresh: boolean }>("select id, status, preview, last_inbound_at is not null as fresh from conversations where subject = 'Quote'");
  expect(conversation).toMatchObject({ status: 'open', preview: 'See the plan', fresh: true });
  expect(await all('select kind from notifications')).toHaveLength(2);
  const [file] = await all<{ id: string; name: string; status: string; conversation_id: string }>('select id, name, status, conversation_id from files');
  expect(file).toMatchObject({ name: 'plan.pdf', status: 'checking', conversation_id: conversation!.id });
  expect(await all("select file_ids from messages where body = 'See the plan'")).toEqual([{ file_ids: [file!.id] }]);
  expect(bucket.get(`incoming/${a.workspaceId}/${file!.id}`)!.equals(PDF)).toBe(true);
  expect(await all("select body from messages where body like '%run.exe%'")).toEqual([{ body: 'Text of m8\n\n[Not kept: run.exe]' }]);
  const count = await all('select count(*) as n from messages');
  oldest = clock + 1;
  put('m9', { from: 'Asha <asha@client.test>', subject: 'After the gap' });
  oldest = clock;
  await sync();
  expect(await all("select 1 as x from conversations where subject = 'After the gap'")).toHaveLength(1);
  expect(Number((await all<{ n: string }>('select count(*) as n from messages'))[0]!.n)).toBe(Number(count[0]!.n) + 1);
});

it('answers from the person’s own mailbox in the same thread, and never twice', async () => {
  const [{ id }] = await all<{ id: string }>("select id from conversations where subject = 'Quote'") as [{ id: string }];
  const [file] = await all<{ id: string }>('select id from files');
  await pg.query("update files set status = 'ready'");
  bucket.set(`files/${a.workspaceId}/${file!.id}-0`, PDF);
  const one = await answer(id, 'Dear Asha,\nyes ₹5', { files: [file!.id] });
  expect(await send()).toBe(1);
  expect(sent[0]!.threadId).toBe('t-m1');
  const mail = readMail(sent[0]!.raw);
  expect(mail).toMatchObject({ from: { name: 'Alpha Owner', email: 'me@g.test' }, subject: 'Re: Quote', text: 'Dear Asha,\nyes ₹5' });
  expect(mail.refs.at(-1)).toBe('<m7@mail.test>');
  expect(mail.files.map((f) => f.name)).toEqual(['plan.pdf']);
  expect(await message(one)).toMatchObject({ delivery: 'sent', external_id: 'me@g.test:s1', rfc_id: null });
  // Gmail tells of it; it is known, and its Message-ID is learnt.
  await sync(2);
  expect(await message(one)).toMatchObject({ delivery: 'sent', rfc_id: '<s1@mail.test>' });

  trouble = 'busy';
  const two = await answer(id, 'Second');
  await send();
  expect(await message(two)).toMatchObject({ delivery: 'queued' });
  trouble = 'silent';
  await send();
  expect(await message(two)).toMatchObject({ delivery: 'failed', error: expect.stringMatching(/do not know/) });
  trouble = null;
  expect(await send()).toBe(0);
  await sync(2); // it did go
  expect(await message(two)).toMatchObject({ delivery: 'sent', error: null, external_id: 'me@g.test:s2' });
  expect(sent).toHaveLength(2);

  await pg.query('update files set deleted_at = now(), name = null');
  const three = await answer(id, 'Third', { files: [file!.id] });
  await send();
  expect(await message(three)).toMatchObject({ delivery: 'failed', error: 'A file that goes with it was deleted.' });
  // Only a failed one may be tried again, by hand.
  await as(a, (tx) => tx.execute(sql`update messages set delivery = 'queued', error = null, tries = 0 where id = ${one}`)).then(() => null, () => null);
  expect(await message(one)).toMatchObject({ delivery: 'sent' });
});

it('sends to who it was written to, and never again when a worker was lost', async () => {
  const [{ id }] = await all<{ id: string }>("select id from conversations where subject = 'Quote'") as [{ id: string }];
  const before = sent.length;
  const one = await answer(id, 'For Asha only');
  await pg.query("update conversations set email = 'other@client.test' where id = $1", [id]);
  await send();
  expect(readMail(sent[before]!.raw).to.map((t) => t.email)).toEqual(['asha@client.test']);
  await pg.query("update conversations set email = 'asha@client.test' where id = $1", [id]);
  expect(await message(one)).toMatchObject({ delivery: 'sent' });

  const two = await answer(id, 'Cut off');
  await pg.query('update messages set sending = true where id = $1', [two]);
  expect(await send()).toBe(0);
  expect(await message(two)).toMatchObject({ delivery: 'failed', error: expect.stringMatching(/do not know/) });
  // Tried again by hand it is a new try.
  await as(a, (tx) => tx.execute(sql`update messages set delivery = 'queued', error = null, tries = 0 where id = ${two}`));
  expect(await send()).toBe(1);

  await pg.query('update google_accounts set broken = true');
  const three = await answer(id, 'Shut out');
  await send();
  expect(await message(three)).toMatchObject({ delivery: 'failed', error: expect.stringMatching(/Connect it again/) });
  await pg.query('update google_accounts set broken = false');
  await sync(2);
});

it('does not trust our mark on mail from outside, and goes on past an email that cannot be kept', async () => {
  put('x1', { from: 'spy@else.test', subject: 'Forged', extra: [['X-C2B-Message', newId()]] });
  put('x2', { from: 'asha@client.test', subject: 'Stuck', file: 'broken.pdf' });
  put('x3', { from: 'asha@client.test', subject: 'After it' });
  const own = setup.go!;
  setup.go = (async (input: string | URL, init?: RequestInit) => (String(input).includes('/messages/x2/attachments/') ? json(500, {}) : own(input, init))) as typeof fetch;
  await sync(1);
  expect(await all("select 1 as x from conversations where subject in ('Forged', 'After it')")).toEqual([]);
  await sync(7);
  setup.go = own;
  expect(await all("select c.subject, m.body from conversations c join messages m on m.conversation_id = c.id where c.subject in ('Forged', 'Stuck', 'After it') order by 1")).toEqual([
    { subject: 'After it', body: 'Text of x3' }, { subject: 'Stuck', body: 'Text of x2\n\n[Not kept: broken.pdf]' }]);
});

it('does not bring everything in twice when a mailbox is connected again', async () => {
  const count = async () => all('select (select count(*)::int from conversations) as c, (select count(*)::int from messages) as m, (select count(*)::int from conversations where account_id is null) as loose');
  const before = await count();
  await as(a, (tx) => tx.execute(sql`delete from google_accounts where id = ${account}`));
  account = newId();
  await as(a, (tx) => tx.execute(sql`insert into google_accounts (id, workspace_id, user_id, email, refresh_token, calendar, mail) values (${account}, ${a.workspaceId}, ${a.ownerId}, 'me@g.test', ${sealCredential(KEY, googleOwner(account), 'refresh-1')}, false, true)`));
  await sync();
  expect(await count()).toEqual(before);
});

it('tells the person when Google shuts us out, and waits', async () => {
  trouble = 'down';
  await sync(1);
  expect(await all('select broken, mail_tries from google_accounts')).toEqual([{ broken: false, mail_tries: 1 }]);
  trouble = 'revoked';
  await sync(2);
  trouble = null;
  expect(await all('select broken from google_accounts')).toEqual([{ broken: true }]);
  expect(await all("select 1 as x from notifications where kind = 'google_broken'")).toHaveLength(1);
  await pg.query('update google_accounts set broken = false, mail_tries = 0');
});

it('takes mail for the workspace’s own address and answers from it', async () => {
  await as(a, (tx) => tx.execute(sql`insert into mail_addresses (workspace_id, local) values (${a.workspaceId}, 'alpha123456789')`));
  const arrive = async (object: string, headers: string[], text: string) => {
    bucket.set(`raw/${object}`, Buffer.from([...headers, '', text].join('\r\n')));
    const n = await as(b, (tx) => tx.execute(sql`select ses_received(array['alpha123456789', 'nobody'], ${object}, ${JSON.stringify({ object, at: new Date().toISOString() })}::jsonb) as n`)) as unknown as { rows: { n: number }[] };
    return n.rows[0]!.n;
  };
  const head = ['From: Vic <vic@new.test>', 'Subject: Price?', 'Message-ID: <v1@new.test>'];
  expect(await arrive('o1', head, 'How much?')).toBe(1);
  expect(await arrive('o1', head, 'How much?')).toBe(0);
  expect(await readInbound(db, setup)).toEqual({ read: 1, failed: 0 });
  expect(await all('select id from channel_events')).toEqual([]);
  const [conversation] = await all<{ id: string }>("select id, mailbox::text, email::text, status from conversations where subject = 'Price?'");
  expect(conversation).toMatchObject({ mailbox: 'alpha123456789@in.crm.test', email: 'vic@new.test', status: 'open' });

  await pg.query('update users set must_confirm = true'); // signed up with a link to confirm
  await refused(answer(conversation!.id, 'Not yet'), /Confirm your own email/);
  await pg.query('update users set email_verified_at = now()');
  const id = await answer(conversation!.id, 'Ten');
  await send();
  expect(posts[0]).toMatchObject({ from: { name: 'Alpha Owner, Alpha', email: 'crm@us.test' }, replyTo: { email: 'alpha123456789@in.crm.test' }, subject: 'Re: Price?', refs: ['<v1@new.test>'], text: 'Ten' });
  expect(await message(id)).toMatchObject({ delivery: 'sent', rfc_id: '<ses-1@ap-south-1.amazonses.com>' });

  // Their answer names ours; the subject may be anything.
  await arrive('o2', ['From: vic@new.test', 'Subject: Sv: other', 'Message-ID: <v2@new.test>', 'In-Reply-To: <ses-1@ap-south-1.amazonses.com>'], 'OK');
  await readInbound(db, setup);
  expect(await all('select direction, body from messages where conversation_id = $1 order by created_at', [conversation!.id])).toEqual([{ direction: 'in', body: 'How much?' }, { direction: 'out', body: 'Ten' }, { direction: 'in', body: 'OK' }]);

  // No names at all, but the same person about the same thing.
  await arrive('o4', ['From: vic@new.test', 'Subject: RE: Fwd: price?', 'Message-ID: <v4@new.test>'], 'And now?');
  await readInbound(db, setup);
  expect(await all('select 1 as x from messages where conversation_id = $1', [conversation!.id])).toHaveLength(4);

  // One that is not in the bucket yet waits.
  bucket.delete('raw/o3');
  await as(b, (tx) => tx.execute(sql`select ses_received(array['alpha123456789'], 'o3', '{"object":"o3","at":"2026-12-01T00:00:00Z"}'::jsonb)`));
  expect(await readInbound(db, setup)).toEqual({ read: 0, failed: 1 });
  expect(await all('select lease from channel_events')).toEqual([{ lease: 1 }]);
  // The team is told, and it stays for as long as the bucket keeps it.
  const waiting = async (w: typeof a) => ((await as(w, (tx) => tx.execute(sql`select mail_waiting() as n`))) as unknown as { rows: { n: number }[] }).rows[0]!.n;
  expect(await waiting(a)).toBe(0);
  await pg.query("update channel_events set created_at = now() - interval '31 days'");
  await pg.query('select channel_event_sweep()');
  expect([await waiting(a), await waiting(b)]).toEqual([1, 0]);
  await pg.query("update channel_events set created_at = now() - interval '33 days'");
  await pg.query('select channel_event_sweep()');
  expect(await waiting(a)).toBe(0);
  // The Message-ID is the sender's to choose: another email with one we had is another email.
  await arrive('o5', ['From: eve@new.test', 'Subject: Same id', 'Message-ID: <v1@new.test>'], 'Not the first');
  await readInbound(db, setup);
  expect(await all("select body from messages where body = 'Not the first'")).toHaveLength(1);

  // Taken, but the answer cannot be read; and trouble after it may have been taken. Neither goes out twice.
  for (const [says, went] of [[{ status: 200, body: 'not json' }, 'sent'], [{ status: 200, body: '{}' }, 'sent'], [{ status: 500, body: '' }, 'failed']] as const) {
    sesSays = says;
    const once = await answer(conversation!.id, 'Once');
    const before = posts.length;
    await send();
    await send();
    expect(posts).toHaveLength(before + 1);
    expect(await message(once)).toMatchObject({ delivery: went, external_id: null, rfc_id: null });
  }
  sesSays = null;
  const sentSoFar = posts.length;

  await as(a, (tx) => tx.execute(sql`select email_feedback('ses-1', 'vic@new.test'::citext, 'bounce')`));
  expect(await message(id)).toMatchObject({ delivery: 'failed', error: expect.stringMatching(/came back/) });
  // Also when the answer with Amazon's id was lost: ours goes along with the mail.
  await all(`update messages set external_id = null, error = 'We do not know' where id = $1`, [id]);
  await as(a, (tx) => tx.execute(sql`select email_feedback('never-saved', 'vic@new.test'::citext, 'bounce', ${id}::uuid)`));
  expect(await message(id)).toMatchObject({ delivery: 'failed', error: expect.stringMatching(/came back/) });
  const next = await answer(conversation!.id, 'Again');
  await send();
  expect(posts).toHaveLength(sentSoFar);
  expect(await message(next)).toMatchObject({ delivery: 'failed', error: expect.stringMatching(/came back before/) });
});

it('keeps workspaces and roles apart', async () => {
  const seen = async (table: string, w: typeof a, who = w.ownerId) => ((await as(w, (tx) => tx.execute(sql`select count(*)::int as n from ${sql.identifier(table)}`), who)) as unknown as { rows: { n: number }[] }).rows[0]!.n;
  for (const table of ['conversations', 'messages', 'mail_addresses']) { expect(await seen(table, a)).toBeGreaterThan(0); expect(await seen(table, b)).toBe(0); }
  await refused(seen('channel_events', a), /permission denied/);
  const viewer = newId();
  await pg.query("insert into users (id, email, name) values ($1, 'viewer@x.test', 'V')", [viewer]);
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')", [newId(), a.workspaceId, viewer]);
  const reply = (w: typeof a, by: string) => as(w, (tx) => tx.execute(sql`insert into saved_replies (id, workspace_id, name, body, create_hash, created_by) values (${newId()}, ${a.workspaceId}, ${`R${by}`}, 'x', sha256('x'), ${by})`), by);
  await reply(a, a.ownerId);
  await refused(reply(a, viewer), /row-level security/);
  await refused(reply(b, b.ownerId), /row-level security/);
  // Nobody starts an email from a colleague's mailbox.
  const member = newId();
  await pg.query("insert into users (id, email, name) values ($1, 'member@x.test', 'M')", [member]);
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')", [newId(), a.workspaceId, member]);
  const start = (by: string, from: string | null, w = a) => as(w, (tx) => tx.execute(sql`insert into conversations (id, workspace_id, channel, account_id, mailbox, subject, email) values (${newId()}, ${w.workspaceId}, 'email', ${from}, 'me@g.test', 'x', 'y@z.test')`), by);
  await start(a.ownerId, account);
  await start(member, null);
  await refused(start(member, account), /row-level security/);
  await refused(start(viewer, null), /row-level security/);
  await refused(start(b.ownerId, account, b), /row-level security|foreign key/);
  await refused(pg.query("insert into conversations (id, workspace_id, channel) values ($1, $2, 'email')", [newId(), a.workspaceId]), /ck_conversations_mail/);
  await refused(pg.query("update messages set delivery = 'sent' where direction = 'in'"), /ck_messages_delivery/);
  // Erasing the person erases the mail, and its files leave the bucket.
  await pg.query('delete from contacts');
  expect(await all("select 1 as x from conversations where subject = 'Quote'")).toEqual([]);
  expect((await all('select 1 as x from file_removals')).length).toBe(1);
});

it('a reading begun before a change does not undo it, and a deleted workspace is not read', async () => {
  const id = newId();
  await as(b, (tx) => tx.execute(sql`insert into google_accounts (id, workspace_id, user_id, email, refresh_token, calendar, mail) values (${id}, ${b.workspaceId}, ${b.ownerId}, 'b@g.test', ${sealCredential(KEY, googleOwner(id), 'rt')}, false, true)`));
  const claim = async () => { await pg.query(`update google_accounts set mail_next_at = now() - interval '1 second'`); return (await all<{ id: string; lease: number }>('select id, lease from mail_claim(20)')).find((c) => c.id === id); };
  const history = async () => (await all<{ h: string | null }>('select mail_history as h from google_accounts where id = $1', [id]))[0]!.h;
  const first = (await claim())!;
  await pg.query('select mail_read($1, $2, $3, null, false)', [id, first.lease, '70']);
  expect(await history()).toBe('70');
  const old = (await claim())!;
  await as(b, (tx) => tx.execute(sql`update google_accounts set mail_all = true, mail_history = null, mail_page = null where id = ${id}`));
  await pg.query('select mail_read($1, $2, $3, null, false)', [id, old.lease, '80']);
  expect(await history()).toBeNull();
  await pg.query('update workspaces set deleted_at = now() where id = $1', [b.workspaceId]);
  expect(await claim()).toBeUndefined();
  await pg.query('update workspaces set deleted_at = null where id = $1', [b.workspaceId]);
  expect(await claim()).toBeDefined();
});

it('tells webhooks nothing of email: they were set up for the chat', async () => {
  await pg.query(`insert into webhooks (id, workspace_id, url, events, create_hash) values (gen_random_uuid(), $1, 'https://x.example.com/mail', array['message.received'], sha256('mail'))`, [a.workspaceId]);
  const mail = { external: 'ses:quiet', thread: 'ses:quiet', rfc: '<quiet@out.test>', refs: [], mine: false, name: 'Q', email: 'q@out.test', sender: 'Q', subject: 'Private', body: 'Private words', at: new Date().toISOString(), marker: null, files: [], box: 'x@in.crm.test' };
  const before = (await all('select 1 from webhook_deliveries')).length;
  expect(await all('select mail_in($1, null, $2) as r', [a.workspaceId, JSON.stringify(mail)])).toEqual([{ r: 'saved' }]);
  expect(await all('select 1 from webhook_deliveries')).toHaveLength(before);
});

it('brings in nobody a person has just left out, though a worker was reading', async () => {
  const at = (await all<{ id: string }>("select id from google_accounts where workspace_id = $1 and mail and not broken", [a.workspaceId]))[0]!.id;
  await pg.query('delete from google_accounts where id <> $1', [at]); // so that the first full read is this one's
  await sync();
  await pg.query('update google_accounts set mail_all = true where id = $1', [at]);
  put('late1', { from: 'Bank <no-reply@bank.test>', subject: 'Statement' });
  await as(a, (tx) => tx.insert(contacts).values({ id: newId(), workspaceId: a.workspaceId, name: 'Nila', email: 'nila@client.test' }));
  put('late2', { from: 'Nila <nila@client.test>', subject: 'After the statement' });
  onFullRead = async () => { onFullRead = null; await pg.query('update google_accounts set mail_all = false where id = $1', [at]); };
  await sync(1);
  const there = () => all("select subject from conversations where workspace_id = $1 and subject in ('Statement', 'After the statement')", [a.workspaceId]);
  expect(await there()).toEqual([]);
  await sync();
  expect(await there()).toEqual([{ subject: 'After the statement' }]);
});

it('brings in answers from people we wrote to, and not the rest of their thread', async () => {
  const at = (await all<{ id: string }>('select id from google_accounts where workspace_id = $1 and mail', [a.workspaceId]))[0]!.id;
  await sync();
  const id = newId();
  await as(a, (tx) => tx.execute(sql`insert into conversations (id, workspace_id, channel, account_id, mailbox, subject, email) values (${id}, ${a.workspaceId}, 'email', ${at}, 'me@g.test', 'Hello Nina', 'nina@else.test')`));
  await answer(id, 'Are you there?');
  await send();
  const thread = (await all<{ t: string }>('select thread_key as t from conversations where id = $1', [id]))[0]!.t;
  put('n1', { thread, from: 'Nina <NINA@else.test>', subject: 'Re: Hello Nina' });
  put('n2', { thread, from: 'Her lawyer <law@else.test>', subject: 'Re: Hello Nina' });
  put('n3', { from: 'nina@else.test', subject: 'Another matter' });
  put('n4', { thread, from: 'Her lawyer <law@else.test>', extra: [['Cc', 'nina@else.test']], subject: 'Re: Hello Nina' });
  await sync(4);
  expect(await all("select external_id from messages where external_id = any (array['me@g.test:n1', 'me@g.test:n2', 'me@g.test:n3', 'me@g.test:n4'])")).toEqual([{ external_id: 'me@g.test:n1' }]);
});

it('does not send what was in hand when the mailbox was turned off', async () => {
  const [{ id }] = await all<{ id: string }>("select id from conversations where subject = 'Hello Nina'") as [{ id: string }];
  const still = async (m: string, lease: number, account: string | null) => (await all<{ ok: boolean }>('select mail_out_still($1, $2, $3) as ok', [m, lease, account]))[0]!.ok;
  const m = await answer(id, 'Just in time');
  await pg.query("update messages set next_at = now() - interval '1 second' where id = $1", [m]);
  const [taken] = (await all<{ id: string; lease: number; account_id: string }>('select id, lease, account_id from mail_out_claim(3)')).filter((x) => x.id === m);
  expect(await still(m, taken!.lease, taken!.account_id)).toBe(true);
  expect(await still(m, taken!.lease - 1, taken!.account_id)).toBe(false);
  await pg.query('update google_accounts set calendar = true, mail = false');
  expect(await still(m, taken!.lease, taken!.account_id)).toBe(false);
  await pg.query('update google_accounts set mail = true');
  await pg.query('delete from google_accounts');
  expect(await still(m, taken!.lease, taken!.account_id)).toBe(false);
  // Put back, it says why it did not go.
  await pg.query("select message_out_done($1, $2, 'retry', null, null, null, 'x')", [m, taken!.lease]);
  const before = sent.length;
  await send();
  expect(await message(m)).toMatchObject({ delivery: 'failed', error: 'That mailbox is no longer connected.' });
  expect(sent).toHaveLength(before);
});

it('sends nothing that waited in a mailbox someone else connects', async () => {
  const [conv] = await all<{ id: string }>("select id from conversations where subject = 'Hello Nina'");
  const connect = (id: string) => as(a, (tx) => tx.execute(sql`insert into google_accounts (id, workspace_id, user_id, email, refresh_token, calendar, mail) values (${id}, ${a.workspaceId}, ${a.ownerId}, 'me@g.test', ${sealCredential(KEY, googleOwner(id), 'refresh-1')}, false, true)`));
  await connect(newId());
  const [waits, out] = [await answer(conv!.id, 'Still waiting'), await answer(conv!.id, 'On its way')];
  await pg.query('update messages set sending = true where id = $1', [out]);
  await pg.query('delete from google_accounts');
  await connect(newId());
  expect(await message(waits)).toMatchObject({ delivery: 'failed', error: 'The mailbox was disconnected before this was sent.' });
  expect((await message(out)).error).toMatch(/do not know whether/);
  const before = sent.length;
  await send();
  expect(sent).toHaveLength(before);
  await pg.query('delete from google_accounts');
});

it('leaves the note of the next try alone when an old one ends late', async () => {
  const at = newId();
  const mine = (id: string) => as(a, (tx) => tx.execute(sql`insert into google_accounts (id, workspace_id, user_id, email, refresh_token, calendar, mail) values (${id}, ${a.workspaceId}, ${a.ownerId}, 'me@g.test', ${sealCredential(KEY, googleOwner(id), 'refresh-1')}, false, true)`));
  await mine(at);
  const [conv] = await all<{ id: string }>("select id from conversations where subject = 'Hello Nina'");
  const m = await answer(conv!.id, 'Twice in hand');
  const take = async () => {
    await pg.query("update messages set next_at = now() - interval '1 second' where id = $1", [m]);
    const l = (await all<{ id: string; lease: number }>('select id, lease from mail_out_claim(3)')).find((x) => x.id === m)!.lease;
    expect(await all('select mail_out_still($1, $2, $3) as ok', [m, l, at])).toEqual([{ ok: true }]);
    return l;
  };
  const old = await take();
  await pg.query("update messages set delivery = 'failed', sending = false where id = $1", [m]);
  await as(a, (tx) => tx.execute(sql`update messages set delivery = 'queued', error = null where id = ${m}`));
  const next = await take();
  const out = async () => (await all<{ claim: string }>("select claim from account_calls where kind = 'mail'")).map((r) => r.claim);
  expect((await out()).toSorted()).toEqual([String(old), String(next)].toSorted());
  await pg.query("select message_out_done($1, $2, 'failed', null, null, null, 'x')", [m, old]);
  expect([await out(), (await message(m)).delivery]).toEqual([[String(next)], 'queued']);
  await pg.query("select message_out_done($1, $2, 'failed', null, null, null, 'x')", [m, next]);
  expect([await out(), (await message(m)).delivery]).toEqual([[], 'failed']);

  // Someone else has the mailbox by now: whoever had it before no longer sends from it.
  const who = newId();
  await pg.query("insert into users (id, email, name) values ($1, 'heir@alpha.test', 'H')", [who]);
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')", [newId(), a.workspaceId, who]);
  await pg.query('delete from google_accounts');
  const theirs = newId();
  await as({ ...a, ownerId: who }, (tx) => tx.execute(sql`insert into google_accounts (id, workspace_id, user_id, email, refresh_token, calendar, mail) values (${theirs}, ${a.workspaceId}, ${who}, 'me@g.test', ${sealCredential(KEY, googleOwner(theirs), 'refresh-1')}, false, true)`));
  expect(await all('select account_id from conversations where id = $1', [conv!.id])).toEqual([{ account_id: theirs }]);
  const again = (w: typeof a) => as(w, (tx) => tx.execute(sql`update messages set delivery = 'queued', error = null where id = ${m}`));
  await refused(again(a), /connected by someone else/);
  await refused(answer(conv!.id, 'From the one before'), /connected by someone else/);
  await again({ ...a, ownerId: who });
  await pg.query('delete from google_accounts');
  await pg.query('delete from memberships where user_id = $1', [who]);
});

it('stops reading a mailbox that was disconnected, and keeps no copy of its files', async () => {
  const id = newId();
  await as(a, (tx) => tx.execute(sql`insert into google_accounts (id, workspace_id, user_id, email, refresh_token, calendar, mail) values (${id}, ${a.workspaceId}, ${a.ownerId}, 'me@g.test', ${sealCredential(KEY, googleOwner(id), 'refresh-1')}, false, true)`));
  await sync();
  put('gone1', { from: 'lee@lead.test', subject: 'With a file', file: 'plan.pdf' });
  put('gone2', { from: 'lee@lead.test', subject: 'After it' });
  const kept = bucket.size;
  const paths: string[] = [];
  setup.go = (async (input: string | URL, init?: RequestInit) => {
    paths.push(String(input));
    if (String(input).includes('/attachments/')) await pg.query('delete from google_accounts');
    return go(input, init);
  }) as typeof fetch;
  await sync(1);
  setup.go = go;
  expect(paths.at(-1)).toContain('/attachments/');
  expect(bucket.size).toBe(kept);
  expect(await all("select 1 from messages where external_id like '%:gone_'")).toEqual([]);
  expect(await all("select 1 from account_calls where kind = 'read'")).toEqual([]);
});

it('counts trying again as another email of that day', async () => {
  await pg.query('update users set email_verified_at = now()');
  await pg.query('delete from email_suppressions');
  const id = newId();
  await as(a, (tx) => tx.execute(sql`insert into conversations (id, workspace_id, channel, mailbox, subject, email) values (${id}, ${a.workspaceId}, 'email', 'alpha123456789@in.crm.test', 'Often', 'often@else.test')`));
  const m = await answer(id, 'Once more');
  const again = async () => {
    await pg.query("update messages set delivery = 'failed' where id = $1", [m]);
    await as(a, (tx) => tx.execute(sql`update messages set delivery = 'queued', error = null where id = ${m}`));
  };
  for (let i = 1; i < 20; i++) await again();
  await refused(again(), /limit on emails/);
  await refused(answer(id, 'A new one'), /limit on emails/);
  await pg.query("update messages set asked_at = now() - interval '25 hours' where id = $1", [m]);
  await again();
  expect(await all('select asked, to_email::text from messages where id = $1', [m])).toEqual([{ asked: 1, to_email: 'often@else.test' }]);
});

it('gives out addresses only while an email to ourselves arrives', async () => {
  const works = async (domain = 'in.crm.test') => ((await as(a, (tx) => tx.execute(sql`select mail_intake_works(${domain}) as ok`))) as unknown as { rows: { ok: boolean }[] }).rows[0]!.ok;
  const trials: ReturnType<typeof readMail>[] = [];
  const take = async (_u: string, _h: Record<string, string>, body: string) => { trials.push(readMail(Buffer.from(JSON.parse(body).Content.Raw.Data, 'base64'))); return { status: 200, body: '{}' }; };
  const prove = () => proveInbound(db, setup, ses, take);
  const local = () => trials.at(-1)!.to[0]!.email.split('@')[0]!;
  const told = (l: string, object: string) => as(b, (tx) => tx.execute(sql`select ses_received(array[${l}]::text[], ${object}, ${JSON.stringify({ object })}::jsonb)`));
  expect(await proveInbound(db, setup, null, take)).toBe(false);
  expect(await prove()).toBe(true);
  expect(trials[0]!.to[0]!.email).toMatch(/^[0-9a-f]{32}@in\.crm\.test$/);
  expect([await works(), await prove(), trials.length]).toEqual([false, false, 1]); // on its way
  // Told of it, but it cannot be read: no proof. Nor is somebody else's mail.
  await told(local(), 'trial');
  await expect(prove()).rejects.toThrow(/storage/);
  bucket.set('raw/trial', Buffer.from('Subject: something else\r\n\r\nx'));
  expect([await prove(), await works()]).toEqual([false, false]);
  bucket.set('raw/trial', Buffer.from(`Subject: ${local()}\r\n\r\nx`));
  expect([await prove(), await works(), await works('other.test')]).toEqual([true, true, false]);
  expect(await all('select 1 from channel_events')).toEqual([]);
  // Renewed after a day, and an older one that comes late proves nothing.
  expect(await prove()).toBe(false);
  await pg.query("update mail_intake set asked_at = now() - interval '25 hours', proven_until = now() + interval '23 hours'");
  await prove();
  const first = local();
  expect([trials.length, await works()]).toEqual([2, true]);
  await pg.query("update mail_intake set asked_at = now() - interval '16 minutes', proven_until = now() - interval '1 minute'");
  await prove();
  await told(first, 'late');
  expect([trials.length, await works(), await prove()]).toEqual([3, false, false]);
  // One that Amazon told of but that cannot be read is not waited for longer than an hour.
  await told(local(), 'lost');
  await expect(prove()).rejects.toThrow(/storage/);
  await pg.query("update mail_intake set asked_at = now() - interval '61 minutes'");
  expect([await prove(), trials.length]).toEqual([true, 4]);
  // Another bucket has to show it for itself.
  await pg.query("update mail_intake set proven_until = now() + interval '2 days'");
  await proveInbound(db, { ...setup, inbound: { ...inbound, bucket: 'other-bucket' } }, ses, take);
  expect(await works()).toBe(false);
  await refused(as(a, (tx) => tx.execute(sql`select 1 from mail_intake`)), /permission denied/);
});

it('refuses saved answers and messages that cannot be right', async () => {
  const good: Record<string, unknown> = { id: newId(), workspace_id: a.workspaceId, name: 'Good', body: 'Words', create_hash: Buffer.alloc(32), revision: 0 };
  const add = (over: object = {}) => { const r = { ...good, id: newId(), name: `N${newId()}`, ...over }; return pg.query(`insert into saved_replies (${Object.keys(r).join()}) values ($1, $2, $3, $4, $5, $6)`, Object.values(r)); };
  const no = (over: object, constraint: string) => expect(add(over), JSON.stringify(over)).rejects.toMatchObject({ constraint });
  for (const name of ['', ' x', 'x ', 'x'.repeat(101)]) await no({ name }, 'saved_replies_name_check');
  for (const body of ['', '  ', 'x'.repeat(5001)]) await no({ body }, 'saved_replies_body_check');
  for (const n of [31, 33]) await no({ create_hash: Buffer.alloc(n) }, 'saved_replies_create_hash_check');
  await no({ revision: -1 }, 'saved_replies_revision_check');
  await add({ name: 'x'.repeat(100), body: 'x'.repeat(5000) });
  await add({ name: 'Prices' });
  await no({ name: 'PRICES' }, 'uq_saved_replies_name');
  await pg.query("update saved_replies set deleted_at = now() where name = 'Prices'");
  await add({ name: 'PRICES' });
  await refused(as(a, (tx) => tx.execute(sql`delete from saved_replies`)), /permission denied/);
  // An error belongs to one that failed, also when nothing is known of its delivery.
  await expect(pg.query("update messages set error = 'x' where direction = 'in'")).rejects.toMatchObject({ constraint: 'ck_messages_error' });
  await expect(pg.query("update messages set asked = 0")).rejects.toMatchObject({ constraint: 'messages_asked_check' });
});
