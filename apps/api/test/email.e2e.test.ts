import { execFileSync } from 'node:child_process';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { newId, unsubscribeToken, webhookKey, type EmailContent } from '@c2b/db';
import type { Booking, BookingReceipt } from '@c2b/schemas';
import { EmailService } from '../src/email/email.service.js';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
let owner = '';
const PASSWORD = 'long enough pass';
const TOPIC = 'arn:aws:sns:ap-south-1:123456789012:ses-events';
const SECOND = 'arn:aws:sns:ap-southeast-1:123456789012:account-events';
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object | string, token = owner, headers = {}) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.52.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
interface Row { id: string; kind: string; to_email: string; subject: string; content: EmailContent | null; status: string }
const mails = async (kind: string) => (await pg.query<Row>(`select id, kind, to_email::text, subject, content, status from emails where kind = $1 order by created_at, id`, [kind])).rows;
const signIn = (email: string, password: string) => call('POST', '/v1/auth/sign-in', { email, password }, '');

beforeAll(async () => {
  // What is set on this computer does not change what is on here.
  for (const k of ['ANTHROPIC_API_KEY', 'MSG91_AUTH_KEY', 'META_APP_ID', 'META_APP_SECRET', 'WHATSAPP_CONFIG_ID', 'WHATSAPP_VERIFY_TOKEN']) vi.stubEnv(k, '');
  ({ app, pg } = await testApp({ config: { EMAIL_FROM: 'crm@mail.example.com', SES_TOPIC_ARN: `${TOPIC},${SECOND}` } }));
  owner = (await call('POST', '/v1/auth/sign-up', { name: 'Mira', email: 'mira@mail.test', password: PASSWORD, workspaceName: 'Mira Studio' }, '')).json().token;
  await pg.query('update users set email_verified_at = now()');
});
afterAll(async () => { vi.unstubAllEnvs(); await app?.close(); });

it('emails an invitation with the same link the inviter sees', async () => {
  expect((await call('GET', '/v1/features', undefined, '')).json()).toEqual({ email: true, files: false, payments: true, billing: false, google: false, mailIn: false, whatsapp: false, sms: false, ai: false, codes: false, domains: false, pdf: false });
  const res = (await call('POST', '/v1/invitations', { email: 'new@mail.test', role: 'member' })).json();
  expect(res.emailed).toBe(true);
  const [mail] = await mails('invitation');
  expect(mail).toMatchObject({ to_email: 'new@mail.test', subject: 'Mira invited you to Mira Studio', content: { button: { url: res.inviteUrl } } });
});

it('writes ten emails a day at most to one address by hand; the link is still made', async () => {
  const invite = async () => {
    const res = (await call('POST', '/v1/invitations', { email: 'often@mail.test', role: 'member' })).json();
    await call('DELETE', `/v1/invitations/${res.invitation.id}`);
    return [res.emailed, typeof res.inviteUrl];
  };
  for (let i = 0; i < 10; i++) expect(await invite()).toEqual([true, 'string']);
  expect(await invite()).toEqual([false, 'string']);
});

describe('a forgotten password', () => {
  const forgot = (email: string) => call('POST', '/v1/auth/forgot-password', { email }, '');
  const tokenOf = (m: Row) => m.content!.button!.url.split('#')[1]!;
  it('answers the same for every address, and the link works once', async () => {
    for (const email of ['mira@mail.test', 'nobody@mail.test']) expect([(await forgot(email)).statusCode, (await forgot(email)).body]).toEqual([204, '']);
    const sent = await mails('password_reset');
    expect(sent.map((m) => m.to_email)).toEqual(['mira@mail.test', 'mira@mail.test']);
    const reset = (token: string, password: string) => call('POST', '/v1/auth/reset-password', { token, password }, '');
    expect((await reset(tokenOf(sent[0]!), 'short')).statusCode).toBe(400);
    expect((await reset('A'.repeat(43), 'another good one')).statusCode).toBe(410);
    expect((await reset(tokenOf(sent[0]!), 'another good one')).statusCode).toBe(204);
    expect((await reset(tokenOf(sent[1]!), 'yet another one')).statusCode).toBe(410);
    expect((await call('GET', '/v1/auth/me')).statusCode).toBe(401);
    expect((await signIn('mira@mail.test', PASSWORD)).statusCode).toBe(401);
    owner = (await signIn('mira@mail.test', 'another good one')).json().token;
    expect(owner).toBeTruthy();
  });
  it('does not fill a mailbox', async () => {
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await forgot('victim@mail.test')).statusCode);
    expect(codes).toEqual([204, 204, 204, 429]);
    expect((await forgot('not an address')).statusCode).toBe(400);
  });
});

it('emails a proposal to its contact only', async () => {
  const contact = async (over: object) => (await call('POST', '/v1/contacts', { id: newId(), name: 'Asha', ...over })).json().id as string;
  const quote = async (contactId: string) => {
    const made = await call('POST', '/v1/quotes', { id: newId(), title: 'New site', contactId, items: [{ description: 'Design', qty: 1, unitPaise: 1000000, taxRateBp: 1800 }] });
    expect(made.statusCode, made.body).toBe(201);
    const sent = await call('PATCH', `/v1/quotes/${made.json().id}`, { status: 'sent' });
    expect(sent.statusCode, sent.body).toBeLessThan(300);
    return { id: made.json().id as string, sentAt: sent.json().sentAt as string };
  };
  const asha = await contact({ email: 'asha@client.test' });
  const { id, sentAt } = await quote(asha);
  const res = (await call('POST', `/v1/quotes/${id}/links`, { days: 7, sentAt, email: true })).json();
  expect(res.emailed).toBe(true);
  expect((await call('POST', `/v1/quotes/${id}/links`, { days: 7, sentAt })).json().emailed).toBe(false);
  const [mail, ...more] = await mails('document');
  expect(more).toEqual([]);
  expect(mail).toMatchObject({ to_email: 'asha@client.test', content: { heading: 'New site', button: { url: res.url } } });
  // Someone else has the contact now: they get nothing unless a person says so, for this very address.
  expect((await call('PATCH', `/v1/contacts/${asha}`, { email: 'Nila@client.test' })).statusCode).toBe(200);
  const again = (emailTo?: string) => call('POST', `/v1/quotes/${id}/links`, { days: 7, sentAt, email: true, emailTo });
  const linksBefore = (await call('GET', `/v1/quotes/${id}/links`)).json().length;
  expect((await again()).json().error).toMatchObject({ code: 'check_address', address: 'nila@client.test' });
  expect((await again('asha@client.test')).json().error.code).toBe('check_address');
  expect((await call('GET', `/v1/quotes/${id}/links`)).json()).toHaveLength(linksBefore);
  expect(await mails('document')).toHaveLength(1);
  expect((await again('Nila@client.test')).json().emailed).toBe(true);
  expect((await mails('document')).at(-1)!.to_email).toBe('nila@client.test');
  const bare = await quote(await contact({}));
  expect((await call('POST', `/v1/quotes/${bare.id}/links`, { days: 7, sentAt: bare.sentAt, email: true })).json().error.code).toBe('email_missing');
});

it('emails a portal link', async () => {
  const id = (await call('POST', '/v1/contacts', { id: newId(), name: 'Ravi', email: 'ravi@client.test' })).json().id;
  const res = (await call('POST', `/v1/contacts/${id}/portal`)).json();
  expect(res.emailed).toBe(true);
  expect(await mails('portal_link')).toMatchObject([{ to_email: 'ravi@client.test', content: { button: { url: res.url } } }]);
});

it('tells a visitor about their meeting, once a change, and reminds them only of the time that holds', async () => {
  const page = (await call('POST', '/v1/booking-pages', { id: newId(), name: 'Intro call' })).json();
  await call('PATCH', `/v1/booking-pages/${page.id}`, { location: 'Old Street 1', expectedRevision: page.revision });
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  const times = (await call('GET', `/v1/public-bookings/pages/${page.id}/times?from=${day(3)}&to=${day(12)}`, undefined, '')).json().times as string[];
  const { started } = (await call('GET', `/v1/public-bookings/pages/${page.id}`, undefined, '')).json();
  await new Promise((r) => setTimeout(r, 2600));
  const id = newId();
  const body = { id, started, startsAt: times[0], name: 'Vera', email: 'vera@client.test', phone: '+919876543210', answers: [], timeZone: 'Asia/Kolkata' };
  const made = (await call('POST', `/v1/public-bookings/pages/${page.id}`, body, '')).json() as BookingReceipt;
  await call('POST', `/v1/public-bookings/pages/${page.id}`, body, ''); // a retry
  expect(await mails('booking')).toMatchObject([{ to_email: 'vera@client.test', status: 'pending', content: { heading: 'Your meeting is booked', button: { url: `http://localhost:3000/meeting/${id}#${made.token}` } } }]);
  // The place can change before the day, so only the email of now names it.
  expect(JSON.stringify((await mails('booking'))[0]!.content)).toContain('Old Street 1');
  const reminders = await mails('booking_reminder');
  expect(reminders).toHaveLength(1);
  expect(JSON.stringify(reminders[0]!.content)).not.toContain('Old Street');
  await call('POST', '/v1/public-bookings/move', { id, token: made.token, startsAt: times[1] }, '');
  expect((await mails('booking')).map((m) => m.status)).toEqual(['cancelled', 'pending']);
  expect((await mails('booking_reminder')).map((m) => m.status)).toEqual(['cancelled', 'pending']);
  const [meeting] = (await call('GET', '/v1/bookings')).json().items as Booking[];
  expect((await call('PATCH', `/v1/bookings/${id}`, { status: 'cancelled', expectedRevision: meeting!.revision })).statusCode).toBeLessThan(300);
  expect((await mails('booking')).at(-1)).toMatchObject({ status: 'pending', content: { heading: 'Your meeting is cancelled' } });
  expect((await mails('booking_reminder')).map((m) => m.status)).toEqual(['cancelled', 'cancelled']);
  // The worker was away until the meeting had begun: no reminder of it.
  await pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, content, about_id) select $1, workspace_id, 'booking_reminder', 'vera@client.test', 'x', '{}', id from bookings where id = $2`, [newId(), id]);
  await pg.query('select email_expire()');
  expect((await mails('booking_reminder')).at(-1)!.status).toBe('pending');
  await pg.query(`update bookings set starts_at = starts_at - interval '30 days', ends_at = ends_at - interval '30 days' where id = $1`, [id]);
  await pg.query(`update emails set status = 'pending', content = '{}', next_at = now() where kind = 'booking_reminder'`);
  await pg.query('select email_expire()');
  expect(new Set((await mails('booking_reminder')).map((m) => m.status))).toEqual(new Set(['cancelled']));
});

it('sends ten emails a day at most to an address someone typed, and still reminds of the time that holds', async () => {
  const page = (await call('POST', '/v1/booking-pages', { id: newId(), name: 'To and fro' })).json();
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  const times = (await call('GET', `/v1/public-bookings/pages/${page.id}/times?from=${day(3)}&to=${day(12)}`, undefined, '')).json().times as string[];
  const { started } = (await call('GET', `/v1/public-bookings/pages/${page.id}`, undefined, '')).json();
  await new Promise((r) => setTimeout(r, 2600));
  const id = newId();
  const { token } = (await call('POST', `/v1/public-bookings/pages/${page.id}`, { id, started, startsAt: times[0], name: 'Not Me', email: 'victim@client.test', phone: '+919876543210', answers: [], timeZone: 'Asia/Kolkata' }, '')).json() as BookingReceipt;
  for (let n = 1; n <= 12; n++) expect((await call('POST', '/v1/public-bookings/move', { id, token, startsAt: times[n % 2] }, '')).statusCode).toBeLessThan(300);
  const { rows } = await pg.query<{ kind: string; n: number; waiting: number }>(`select kind, count(*)::int as n, count(*) filter (where status = 'pending')::int as waiting from emails where to_email = 'victim@client.test' group by kind order by kind`);
  expect(rows).toEqual([{ kind: 'booking', n: 10, waiting: 0 }, { kind: 'booking_reminder', n: 13, waiting: 1 }]);
  // Thirty from all workspaces together, whoever they are.
  const { token: theirs } = (await call('POST', '/v1/auth/sign-up', { name: 'Else', email: 'else@many.test', password: PASSWORD, workspaceName: 'Elsewhere' }, '')).json();
  const elsewhere = (await call('GET', '/v1/auth/me', undefined, theirs)).json().workspace.id as string;
  await pg.query(`update bookings set email = 'many@client.test' where id = $1`, [id]);
  await pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, content) select gen_random_uuid(), $1, 'booking', 'many@client.test', 'x', '{}' from generate_series(1, 29)`, [elsewhere]);
  for (let n = 1; n <= 3; n++) expect((await call('POST', '/v1/public-bookings/move', { id, token, startsAt: times[n % 2 ? 1 : 0] }, '')).statusCode).toBeLessThan(300);
  expect((await pg.query(`select 1 from emails where to_email = 'many@client.test' and kind = 'booking'`)).rows).toHaveLength(30);
});

it('stops optional email with the link at its foot', async () => {
  const id = newId();
  await pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, content, optional) select $1, id, 'workflow', 'out@client.test', 'x', '{}', true from workspaces limit 1`, [id]);
  const token = `${id}.${unsubscribeToken(webhookKey(), id)}`;
  expect((await call('POST', '/v1/email/unsubscribe', { token: `${id}.${'A'.repeat(43)}` }, '')).statusCode).toBe(404);
  expect((await call('POST', '/v1/email/unsubscribe', { token }, '')).json()).toEqual({ business: 'Mira Studio' });
  const oneClick = await call('POST', `/v1/email/unsubscribe/${token}`, 'List-Unsubscribe=One-Click', '', { 'content-type': 'application/x-www-form-urlencoded' });
  expect(oneClick.statusCode).toBe(200);
  const form = '--x\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--x--\r\n';
  const multipart = { 'content-type': 'multipart/form-data; boundary=x' };
  expect((await call('POST', `/v1/email/unsubscribe/${token}`, form, '', multipart)).statusCode).toBe(200);
  expect((await call('POST', '/v1/contacts', form, owner, multipart)).statusCode).toBe(415);
  expect((await call('POST', '/v1/email/unsubscribe', { token: 'x' }, '')).statusCode).toBe(400);
  expect((await call('POST', '/v1/email/unsubscribe/x', '', '')).statusCode).toBe(400);
  expect((await pg.query(`select reason from email_suppressions where email = 'out@client.test'`)).rows).toEqual([{ reason: 'unsubscribe' }]);
});

describe('reports from SES', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const openssl = [process.env.OPENSSL, 'C:/Program Files/Git/usr/bin/openssl.exe', '/usr/bin/openssl'].find((p) => p && existsSync(p));
  const url = 'https://sns.ap-south-1.amazonaws.com/SimpleNotificationService-abc123.pem';
  const sign = (m: Record<string, string>) => {
    const text = ['Message', 'MessageId', 'Subject', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'].filter((k) => k in m).map((k) => `${k}\n${m[k]}\n`).join('');
    return { ...m, SignatureVersion: '2', SigningCertURL: url, Signature: createSign('RSA-SHA256').update(text).sign(privateKey, 'base64') };
  };
  const note = (over = {}, message: object = {}) => sign({ Type: 'Notification', MessageId: 'm', TopicArn: TOPIC, Message: JSON.stringify(message), Timestamp: new Date().toISOString(), ...over });
  const post = (m: object) => call('POST', '/v1/email/ses', JSON.stringify(m), '', { 'content-type': 'text/plain; charset=UTF-8' });
  const fetched: string[] = [];
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), 'sns-'));
    let cert = '';
    try {
      writeFileSync(join(dir, 'key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
      cert = execFileSync(openssl!, ['req', '-x509', '-new', '-key', join(dir, 'key.pem'), '-subj', '/CN=sns.amazonaws.com', '-days', '1'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } finally {
      rmSync(dir, { recursive: true });
    }
    app.get(EmailService).fetchText = async (u) => { fetched.push(u); return cert; };
  });

  it('are taken only when Amazon signed them, for our topic, just now', async () => {
    expect((await post(note())).statusCode).toBe(204);
    for (const bad of [
      { ...note(), Message: '{"changed":1}' }, note({ TopicArn: `${TOPIC}x` }), note({ TopicArn: `${TOPIC},${SECOND}` }), note({ TopicArn: SECOND }), note({ Timestamp: new Date(Date.now() - 2 * 3_600_000).toISOString() }),
      { ...note(), SignatureVersion: '1' }, { ...note(), SigningCertURL: 'https://evil.example.com/SimpleNotificationService-abc123.pem' },
      { ...note(), SigningCertURL: 'https://sns.ap-south-1.amazonaws.com.evil.com/SimpleNotificationService-a.pem' }, { ...note(), SigningCertURL: 'https://sns.s3-us-west-2.amazonaws.com/SimpleNotificationService-abc123.pem' }, { Type: 'Notification' }, { Type: { toString: 1 } }, [], 'x' as unknown as object,
      sign({ Type: 'SubscriptionConfirmation', MessageId: 'm', TopicArn: TOPIC, Message: 'x', Timestamp: new Date().toISOString(), Token: 't', SubscribeURL: 'https://evil.example.com/?Action=ConfirmSubscription&x' }),
    ]) expect((await post(bad)).statusCode, JSON.stringify(bad).slice(0, 80)).toBe(403);
    expect(fetched).toEqual([url]);
    const confirm = 'https://sns.ap-south-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=x&Token=t';
    expect((await post(sign({ Type: 'SubscriptionConfirmation', MessageId: 'm', TopicArn: TOPIC, Message: 'x', Timestamp: new Date().toISOString(), Token: 't', SubscribeURL: confirm }))).statusCode).toBe(204);
    expect(fetched).toEqual([url, confirm]);
    // The second region's topic, with the certificate of its own region.
    expect((await post({ ...note({ TopicArn: SECOND }), SigningCertURL: url.replace('ap-south-1', 'ap-southeast-1') })).statusCode).toBe(204);
  });

  it('stop email to an address that bounced for good', async () => {
    const add = async (provider: string, to: string) => pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, status, sent_at, provider_id) select $1, id, 'document', $2, 'x', 'sent', now(), $3 from workspaces limit 1`, [newId(), to, provider]);
    await add('p1', 'gone@client.test');
    await add('p2', 'full@client.test');
    await add('p3', 'angry@client.test');
    await post(note({}, { eventType: 'Bounce', mail: { messageId: 'p1' }, bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'gone@client.test' }] } }));
    // The answer with Amazon's id was lost; ours comes back with the report.
    const lost = 'e728c511-2cf2-9e68-7e03-68780eeb7fae'; // as a booking's email has: worked out, without a version
    await pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, content) select $1, id, 'document', 'lost@client.test', 'x', '{}' from workspaces limit 1`, [lost]);
    expect((await post(note({}, { eventType: 'Bounce', mail: { messageId: 'never-saved', timestamp: new Date().toISOString(), tags: { email_id: [lost] } }, bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'lost@client.test' }] } }))).statusCode).toBe(204);
    await post(note({}, { eventType: 'Bounce', mail: { messageId: 'p2' }, bounce: { bounceType: 'Transient', bouncedRecipients: [{ emailAddress: 'full@client.test' }] } }));
    await post(note({}, { eventType: 'Complaint', mail: { messageId: 'p3' }, complaint: { complainedRecipients: [{ emailAddress: 'Angry <angry@client.test>' }] } }));
    expect((await pg.query(`select email::text, reason from email_suppressions where reason <> 'unsubscribe' order by email`)).rows).toEqual([{ email: 'angry@client.test', reason: 'complaint' }, { email: 'gone@client.test', reason: 'bounce' }, { email: 'lost@client.test', reason: 'bounce' }]);
  });

  it('are asked for again while the email they are about is not saved yet', async () => {
    const early = (sentAgo: number) => post(note({}, { eventType: 'Bounce', mail: { messageId: 'p4', timestamp: new Date(Date.now() - sentAgo).toISOString() }, bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'early@client.test' }] } }));
    expect((await early(1000)).statusCode).toBe(503);
    expect((await early(3_600_000)).statusCode).toBe(204); // not one of ours
    await pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, status, sent_at, provider_id) select $1, id, 'document', 'early@client.test', 'x', 'sent', now(), 'p4' from workspaces limit 1`, [newId()]);
    expect((await early(1000)).statusCode).toBe(204);
    expect((await pg.query(`select 1 from email_suppressions where email = 'early@client.test'`)).rows).toHaveLength(1);
  });
});

it('stays out of the way while it is not set up', async () => {
  const { app: plain } = await testApp();
  try {
    const go = (url: string, payload: object, token = '') => plain.inject({ method: 'POST', url, payload, remoteAddress: '10.52.200.1', headers: token ? { authorization: `Bearer ${token}` } : {} });
    const { token } = (await go('/v1/auth/sign-up', { name: 'O', email: 'o@plain.test', password: PASSWORD, workspaceName: 'Plain' })).json();
    expect((await go('/v1/invitations', { email: 'x@plain.test', role: 'member' }, token)).json().emailed).toBe(false);
    expect((await go('/v1/auth/forgot-password', { email: 'o@plain.test' })).json().error.code).toBe('email_off');
    expect((await go('/v1/email/ses', {})).statusCode).toBe(403);
    const flow = (await go('/v1/workflows', { id: newId(), name: 'Reply', trigger: { kind: 'lead_created', match: null }, steps: [{ id: 's', kind: 'send_email', subject: 'Hi', body: 'Hello' }] }, token)).json();
    const live = await plain.inject({ method: 'PUT', url: `/v1/workflows/${flow.id}/live`, payload: { live: true, expectedRevision: flow.revision }, headers: { authorization: `Bearer ${token}` } });
    expect([live.statusCode, live.json().error.message]).toEqual([400, 'Email is not set up yet, so its emails could not go out.']);
  } finally {
    await plain.close();
  }
});
