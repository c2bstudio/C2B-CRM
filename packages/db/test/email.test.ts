import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { signAws } from '../src/aws.js';
import { emailLimit, emailSetup, plainName, renderEmail, sendEmail, sendEmails, unsubscribeToken, type EmailPost } from '../src/email.js';
import { newId } from '../src/ids.js';
import { asJobRunner, withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { runWorkflows } from '../src/workflow-engine.js';
import { leads, passwordResets, quotes, workflows, workflowVersions } from '../src/schema.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0052: who may queue email, sending it once, and never again to who said no.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let viewer = '';
let member = '';
const key = Buffer.alloc(32, 9);
const env = { NODE_ENV: 'test', EMAIL_FROM: 'crm@mail.example.com', AWS_ACCESS_KEY_ID: 'AKID', AWS_SECRET_ACCESS_KEY: 'shh', WEB_ORIGIN: 'https://app.example.com', API_ORIGIN: 'https://api.example.com' };
const setup = emailSetup(key, env)!;
const as = <T>(actorId: string, fn: Parameters<typeof withTenant<T>>[2], w = a) => withTenant(db, { workspaceId: w.workspaceId, actorId }, fn);
const rows = <T>(r: unknown) => (r as { rows: T[] }).rows;

const queue = async (who = a.ownerId, over: { kind?: string; to?: string; subject?: string; optional?: boolean; ws?: string; by?: string } = {}) => {
  const id = newId();
  await as(who, (tx) => tx.execute(sql`insert into emails (id, workspace_id, kind, to_email, subject, content, optional, created_by)
    values (${id}, ${over.ws ?? a.workspaceId}, ${over.kind ?? 'document'}, ${over.to ?? 'c@client.test'}, ${over.subject ?? 'Hello'}, '{"heading":"Hello","lines":["Hi"]}'::jsonb, ${over.optional ?? false}, ${over.by ?? who})`));
  return id;
};
const state = async (id: string) => (await pg.query<{ status: string; attempts: number; content: unknown; last_error: string | null; provider_id: string | null }>('select status, attempts, let_go, content, last_error, provider_id from emails where id = $1', [id])).rows[0]!;
interface Sent { FromEmailAddress: string; EmailTags: { Name: string; Value: string }[]; ReplyToAddresses?: string[]; Destination: { ToAddresses: string[] }; Content: { Simple: { Subject: { Data: string }; Body: { Html: { Data: string }; Text: { Data: string } }; Headers?: { Name: string; Value: string }[] } } }
async function send(status = 200, answer: () => string = () => JSON.stringify({ MessageId: newId() }), type?: string) {
  const sent: Sent[] = [];
  const post: EmailPost = async (url, headers, body) => {
    expect(url).toBe('https://email.ap-south-1.amazonaws.com/v2/email/outbound-emails');
    expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/ap-south-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/);
    sent.push(JSON.parse(body) as Sent);
    return { status, body: answer(), type };
  };
  await sendEmails(db, setup, post);
  return sent;
}
async function refused(work: Promise<unknown>, pattern: RegExp) {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(`${err?.message} ${err?.cause?.message}`).toMatch(pattern);
}

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  const join = async (role: string) => {
    const id = newId();
    await pg.query('insert into users (id, email, name) values ($1, $2, $3)', [id, `${role}@alpha.test`, role]);
    await pg.query('insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, $4)', [newId(), a.workspaceId, id, role]);
    return id;
  };
  viewer = await join('viewer');
  member = await join('member');
  await pg.query('update users set email_verified_at = now()');
  await pg.query(`update workspaces set email = 'hello@alpha.test' where id = $1`, [a.workspaceId]);
});

it('signs as the AWS documentation does', () => {
  const headers = signAws({ id: 'AKIDEXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }, 'us-east-1', 'iam', 'GET', new URL('https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08'),
    { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' }, '', new Date('2015-08-30T12:36:00Z'));
  expect(headers.authorization).toContain('Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7');
});

it('gives up an invitation that was cancelled, a document that was deleted or whose link was turned off, and a workflow to someone who was deleted, before it went out', async () => {
  const waiting = async (kind: string, about: string) => {
    const id = await queue(a.ownerId, { kind });
    await pg.query('update emails set about_id = $2 where id = $1', [id, about]);
    return id;
  };
  const invited = newId();
  await pg.query(`insert into invitations (id, workspace_id, email, role, token_hash, expires_at) values ($1, $2, 'new@alpha.test', 'member', $3, now() + interval '1 day')`, [invited, a.workspaceId, 'f'.repeat(64)]);
  const contact = newId();
  await pg.query(`insert into contacts (id, workspace_id, name) values ($1, $2, 'Asha')`, [contact, a.workspaceId]);
  const quote = newId();
  await as(a.ownerId, (tx) => tx.insert(quotes).values({ id: quote, workspaceId: a.workspaceId, contactId: contact, number: 1, title: 'Site' }));
  const [link, off] = [newId(), newId()];
  for (const [i, l] of [link, off].entries()) await pg.query(`insert into document_links (id, workspace_id, quote_id, token_hash, expires_at) values ($1, $2, $3, sha256(convert_to($4, 'UTF8')), now() + interval '1 day')`, [l, a.workspaceId, quote, `link ${i}`]);
  const [invitation, paper, step, turnedOff] = [await waiting('invitation', invited), await waiting('document', link), await waiting('workflow', contact), await waiting('document', off)];
  await pg.query('update document_links set revoked_at = now() where id = $1', [off]);
  await pg.query('select email_expire()');
  expect([(await state(invitation)).status, (await state(paper)).status, (await state(step)).status]).toEqual(['pending', 'pending', 'pending']);
  expect((await state(turnedOff)).status).toBe('cancelled');
  await pg.query('delete from invitations where id = $1', [invited]);
  await pg.query('update quotes set deleted_at = now() where id = $1', [quote]);
  await pg.query('update contacts set deleted_at = now() where id = $1', [contact]);
  await pg.query('select email_expire()');
  expect([(await state(invitation)).status, (await state(paper)).status, (await state(step)).status]).toEqual(['cancelled', 'cancelled', 'cancelled']);
});

it('gives up a client link that was replaced, used or ended before it went out', async () => {
  const contact = newId();
  await pg.query(`insert into contacts (id, workspace_id, name, email) values ($1, $2, 'Asha', 'asha@client.test')`, [contact, a.workspaceId]);
  await pg.query(`insert into portal_users (id, workspace_id, contact_id, email, link_hash, link_expires_at) values ($1, $2, $3, 'asha@client.test', decode($4, 'hex'), now() + interval '7 days')`, [newId(), a.workspaceId, contact, 'e'.repeat(64)]);
  const waiting = async (minutes: number, to = 'asha@client.test') => {
    const id = await queue(a.ownerId, { kind: 'portal_link', to });
    await pg.query('update emails set about_id = $2, created_at = now() - make_interval(mins => $3) where id = $1', [id, contact, minutes]);
    return id;
  };
  const [elsewhere, older, newest] = [await waiting(30, 'old@client.test'), await waiting(20), await waiting(10)];
  await pg.query('select email_expire()');
  expect([(await state(elsewhere)).status, (await state(older)).status, (await state(newest)).status]).toEqual(['cancelled', 'cancelled', 'pending']);
  await pg.query('update portal_users set link_hash = null, link_expires_at = null where contact_id = $1', [contact]);
  await pg.query('select email_expire()');
  expect((await state(newest)).status).toBe('cancelled');
});

it('is off without a sender and refuses half a setup', () => {
  expect(emailSetup(key, {})).toBeNull();
  expect(() => emailSetup(key, { ...env, API_ORIGIN: '' })).toThrow(/API_ORIGIN/);
  expect(() => emailSetup(key, { ...env, EMAIL_FROM: 'A <a@b.test>' })).toThrow(/EMAIL_FROM/);
  const live = { ...env, NODE_ENV: 'production', AWS_REGION: 'ap-southeast-1' };
  for (const region of [undefined, 'ap-southeast-1', 'nowhere.example.com/']) expect(() => emailSetup(key, { ...live, ACCOUNT_EMAIL_REGION: region })).toThrow(/ACCOUNT_EMAIL_REGION/);
  expect(emailSetup(key, { ...live, ACCOUNT_EMAIL_REGION: 'ap-south-1' })).toMatchObject({ region: 'ap-southeast-1', accountRegion: 'ap-south-1' });
});

it('sends account mail through a region of its own, which nothing else can use up', async () => {
  const two = emailSetup(key, { ...env, ACCOUNT_EMAIL_REGION: 'ap-southeast-1', SES_CONFIGURATION_SET: 'reports', ACCOUNT_SES_CONFIGURATION_SET: 'account-reports' })!;
  const went = async (kind: string) => {
    let said = '';
    await sendEmail(two, { id: newId(), workspace_id: a.workspaceId, kind, to_email: 'c@client.test', subject: 'x', content: { heading: 'x', lines: [] }, optional: false, attempt: 1, business: 'Alpha', reply_to: null, brand: null, brand_color: null, sender: null, host: null },
      async (url, headers, body) => {
        const signedFor = /\/(ap-[a-z]+-\d)\/ses\//.exec(headers.authorization ?? headers.Authorization ?? '')?.[1];
        said = `${new URL(url).host.split('.')[1]} ${signedFor} ${(JSON.parse(body) as { ConfigurationSetName?: string }).ConfigurationSetName}`;
        return { status: 200, body: '{"MessageId":"m"}' };
      });
    return said;
  };
  for (const kind of ['password_reset', 'verify_email', 'billing']) expect(await went(kind), kind).toBe('ap-southeast-1 ap-southeast-1 account-reports');
  for (const kind of ['workflow', 'document', 'invitation', 'booking']) expect(await went(kind), kind).toBe('ap-south-1 ap-south-1 reports');
  // An agency's clients hear from its own domain; when that cannot send now, from us through the region that can.
  let answers: number[] = [];
  const branded = { id: newId(), workspace_id: a.workspaceId, to_email: 'c@client.test', subject: 'x', content: { heading: 'x', lines: [] }, optional: false, attempt: 1, business: 'Alpha', reply_to: null, brand: 'North', brand_color: null, sender: 'hi@north.test', host: null };
  const tried = async (kind: string, ...said: number[]) => {
    const from: string[] = [];
    answers = said;
    const { error } = await sendEmail(two, { ...branded, kind }, async (url, _headers, body) => { from.push(`${new URL(url).host.split('.')[1]} ${(JSON.parse(body) as { FromEmailAddress: string }).FromEmailAddress.split(/[<>]/)[1]}`); return { status: answers.shift()!, body: '{}' }; });
    return [...from, error];
  };
  expect(await tried('password_reset', 200)).toEqual(['ap-south-1 hi@north.test', null]);
  for (const no of [400, 403, 429, 503]) expect(await tried('password_reset', no, 200)).toEqual(['ap-south-1 hi@north.test', 'ap-southeast-1 crm@mail.example.com', null]);
  expect(await tried('invitation', 429)).toEqual(['ap-south-1 hi@north.test', 'ses 429']);
});

it('writes safe HTML and the same words as text', () => {
  const { html, text } = renderEmail('A & B <x>', { heading: '<script>', lines: ['வணக்கம்\nनमस्ते', '"q"'], button: { label: 'Go', url: 'https://x.test/?a="1"&b' } }, 'https://x.test/stop');
  expect(html).not.toMatch(/<script>|<x>|="1"/);
  expect(html).toContain('வணக்கம்<br>नमस्ते');
  expect(text).toContain('Go: https://x.test/?a="1"&b');
  expect(text).toContain('Stop these emails: https://x.test/stop');
});

describe('the queue', () => {
  it('takes email from the team, not from viewers or for someone else', async () => {
    await refused(queue(viewer), /row-level security/);
    await refused(queue(member, { kind: 'invitation' }), /row-level security/);
    await refused(queue(member, { kind: 'password_reset' }), /row-level security/);
    await refused(queue(member, { by: a.ownerId }), /row-level security/);
    await refused(queue(a.ownerId, { ws: b.workspaceId }), /row-level security/);
    await refused(queue(a.ownerId, { subject: 'a\r\nBcc: x@y.z' }), /emails_subject_check/);
    await refused(queue(a.ownerId, { to: 'a@b.test,c@d.test@' }), /emails_to_email_check/);
  });

  it('never shows the text to an app role, nor anything to another workspace', async () => {
    const id = await queue(member);
    await refused(as(a.ownerId, (tx) => tx.execute(sql`select content from emails`)), /permission denied/);
    expect(rows(await as(viewer, (tx) => tx.execute(sql`select id from emails where id = ${id}`)))).toHaveLength(1);
    expect(rows(await as(b.ownerId, (tx) => tx.execute(sql`select id from emails`), b))).toHaveLength(0);
    await refused(as(a.ownerId, (tx) => tx.execute(sql`select * from email_claim(1)`)), /permission denied/);
    await send();
  });

  it('sends once, from the business, and wipes the text', async () => {
    const id = await queue();
    const [first, ...more] = await send();
    expect(more).toEqual([]);
    expect(first!.Destination.ToAddresses).toEqual(['c@client.test']);
    expect(first!.ReplyToAddresses).toEqual(['hello@alpha.test']);
    const { rows: [ws] } = await pg.query<{ name: string }>('select name from workspaces where id = $1', [a.workspaceId]);
    expect(first!.FromEmailAddress).toBe(`=?UTF-8?B?${Buffer.from(ws!.name).toString('base64')}?= <crm@mail.example.com>`);
    expect(first!.Content.Simple.Headers).toBeUndefined();
    expect(await state(id)).toMatchObject({ status: 'sent', attempts: 1, content: null });
    expect(await send()).toEqual([]);
  });

  it('tries again when SES is busy, and gives up on a refusal or after six tries', async () => {
    const busy = await queue();
    await send(429);
    expect(await state(busy)).toMatchObject({ status: 'pending', last_error: 'ses 429', attempts: 1, let_go: 1 }); // our rate, not a try of this email
    expect(await send()).toEqual([]); // not yet
    for (let i = 0; i < 6; i++) {
      await pg.query('update emails set next_at = now() where id = $1', [busy]);
      await send(503);
    }
    expect(await state(busy)).toMatchObject({ status: 'failed', attempts: 7, content: null });
    const bad = await queue();
    await send(400, undefined, 'SendingPausedException');
    expect(await state(bad)).toMatchObject({ status: 'pending', attempts: 1 });
    await pg.query('update emails set next_at = now() where id = $1', [bad]);
    await send(400, () => '{"message":"Email address is not verified."}', 'MessageRejected'); // our sender, not this email
    expect(await state(bad)).toMatchObject({ status: 'pending', attempts: 2 });
    await pg.query('update emails set next_at = now() where id = $1', [bad]);
    await send(400, undefined, 'MessageRejected');
    expect(await state(bad)).toMatchObject({ status: 'failed', attempts: 3, content: null });
  });

  it('gives up what waited too long while email was off', async () => {
    const [old, fresh] = [await queue(), await queue()];
    await pg.query("update emails set next_at = now() - interval '4 days' where id = $1", [old]);
    expect(await send()).toHaveLength(1);
    expect(await state(old)).toMatchObject({ status: 'cancelled', attempts: 0, content: null });
    expect(await state(fresh)).toMatchObject({ status: 'sent' });
  });

  it('sends a forgotten password first, then takes the workspaces in turn', async () => {
    const mine = [await queue(), await queue(), await queue()];
    const [theirs, reset] = [newId(), newId()];
    await pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, content) values ($1, $2, 'document', 'c@client.test', 'x', '{"heading":"x","lines":[]}')`, [theirs, b.workspaceId]);
    await pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, content) values ($1, $2, 'password_reset', 'me@client.test', 'Reset', '{"heading":"x","lines":[]}')`, [reset, a.workspaceId]);
    const claim = (n: number) => asJobRunner(db, async (tx) => rows<{ id: string }>(await tx.execute(sql`select id from email_claim(${n}::int)`)).map((r) => r.id));
    expect(await claim(1)).toEqual([reset]);
    expect((await claim(2)).sort()).toEqual([mine[0]!, theirs].sort());
    await pg.query(`update emails set status = 'cancelled', content = null where status = 'pending'`);
  });

  it('keeps every rule of its rows', async () => {
    const put = (set: string) => pg.query(`with x as (insert into emails (id, workspace_id, kind, to_email, subject, content) values (gen_random_uuid(), '${a.workspaceId}', 'document', 'r@client.test', 'x', '{}') returning id) select id from x`)
      .then(({ rows: [r] }) => pg.query(`update emails set ${set} where id = '${(r as { id: string }).id}'`));
    for (const [set, rule] of [["status = 'sent', content = null", 'ck_emails_sent'], ['sent_at = now()', 'ck_emails_sent'], ['content = null', 'ck_emails_content'], ["status = 'failed'", 'ck_emails_content'],
      ["kind = 'other'", 'emails_kind_check'], ["status = 'other', content = null", 'emails_status_check'], ["content = '[]'", 'emails_content_check'], ['attempts = -1', 'emails_attempts_check'],
      ["provider_id = repeat('x', 201)", 'emails_provider_id_check'], ["last_error = repeat('x', 61)", 'emails_last_error_check']] as const) await refused(put(set), new RegExp(rule));
    await pg.query(`update emails set status = 'cancelled', content = null where to_email = 'r@client.test'`);
    const link = (hash: string, until: string) => pg.query(`insert into password_resets (id, workspace_id, user_id, token_hash, expires_at) values (gen_random_uuid(), $1, $2, $3, now() + $4::interval)`, [a.workspaceId, a.ownerId, hash, until]);
    await refused(link('short', '10 minutes'), /password_resets_token_hash_check/);
    await refused(link('a'.repeat(64), '61 minutes'), /ck_password_resets_expiry/);
    await refused(link('a'.repeat(64), '-1 minute'), /ck_password_resets_expiry/);
    await refused(pg.query(`insert into email_suppressions (id, workspace_id, email, reason) values (gen_random_uuid(), $1, 'r@client.test', 'other')`, [a.workspaceId]), /email_suppressions_reason_check/);
  });

  it('keeps a name a visitor typed from turning into a link', () => {
    expect(plainName('Win at https://evil.example/x')).toBe('Win at https: evil. example/x');
    expect(plainName('Dr. A.R. Rao, v1.2')).toBe('Dr. A.R. Rao, v1.2');
  });
});

it('stops everything after a bounce, and only optional email after an unsubscribe', async () => {
  const feedback = (provider: string, to: string, reason = 'bounce') => withoutTenant(db, async (tx) => rows<{ ok: boolean }>(await tx.execute(sql`select email_feedback(${provider}, ${to}::citext, ${reason}) as ok`))[0]!.ok);
  const optional = await queue(a.ownerId, { to: 'no@client.test', optional: true, kind: 'workflow' });
  const [sent] = await send();
  const token = `${optional}.${unsubscribeToken(key, optional)}`;
  expect(sent!.Content.Simple.Headers).toEqual([{ Name: 'List-Unsubscribe', Value: `<https://api.example.com/v1/email/unsubscribe/${token}>` }, { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' }]);
  expect(sent!.Content.Simple.Body.Html.Data).toContain(`https://app.example.com/unsubscribe#${token}`);
  const stop = (id: string) => withoutTenant(db, async (tx) => rows<{ b: string | null }>(await tx.execute(sql`select email_unsubscribe(${id}::uuid) as b`))[0]!.b);
  expect(await stop(await queue())).toBeNull(); // an invoice has no such link
  await send();
  expect([await stop(optional), await stop(optional)].every((x) => typeof x === 'string')).toBe(true);
  const [again, invoice] = [await queue(a.ownerId, { to: 'NO@client.test', optional: true, kind: 'workflow' }), await queue(a.ownerId, { to: 'no@client.test' })];
  await send();
  expect([(await state(again)).status, (await state(invoice)).status]).toEqual(['suppressed', 'sent']);

  const { provider_id: provider } = await state(invoice);
  expect(await feedback(provider!, 'stranger@client.test')).toBe(false);
  expect(await feedback('made-up', 'no@client.test')).toBe(false);
  expect(await feedback(provider!, 'no@client.test', 'unsubscribe')).toBe(false);
  expect(await feedback(provider!, 'no@client.test')).toBe(true);
  // SES took it and its answer was lost: the report finds it by our own id, which went along.
  const lost = await queue(a.ownerId, { to: 'lost@client.test' });
  const [went] = await send(200, () => { throw new Error('cut off'); });
  expect(went!.EmailTags).toEqual([{ Name: 'email_id', Value: lost }]);
  const byId = (to: string) => withoutTenant(db, async (tx) => rows<{ ok: boolean }>(await tx.execute(sql`select email_feedback('never-saved', ${to}::citext, 'bounce', ${lost}::uuid) as ok`))[0]!.ok);
  expect([await byId('stranger@client.test'), await byId('lost@client.test')]).toEqual([false, true]);
  await pg.query('update emails set next_at = now() where id = $1', [lost]);
  expect(await send()).toEqual([]);
  expect((await state(lost)).status).toBe('suppressed');
  const after = await queue(a.ownerId, { to: 'no@client.test' });
  expect(await send()).toEqual([]);
  expect((await state(after)).status).toBe('suppressed');
  // Their own way back into their account does not hang on what this workspace's mail met.
  const reset = newId();
  await pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, content) values ($1, $2, 'password_reset', 'no@client.test', 'Reset', '{"heading":"Reset","lines":[]}')`, [reset, a.workspaceId]);
  // So do the link that confirms an address and word about their plan.
  const ours = [newId(), newId()];
  for (const [i, kind] of ['verify_email', 'billing'].entries()) await pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, content) values ($1, $2, $3, 'no@client.test', 'Yours', '{"heading":"Yours","lines":[]}')`, [ours[i], a.workspaceId, kind]);
  expect(await send()).toHaveLength(3);
  for (const id of [reset, ...ours]) expect((await state(id)).status).toBe('sent');
  // One workspace's list is not another's.
  expect(rows(await as(b.ownerId, (tx) => tx.execute(sql`select id from email_suppressions`), b))).toEqual([]);
  const other = newId();
  await as(b.ownerId, (tx) => tx.execute(sql`insert into emails (id, workspace_id, kind, to_email, subject, content, created_by) values (${other}, ${b.workspaceId}, 'document', 'no@client.test', 'Hi', '{"heading":"Hi","lines":[]}'::jsonb, ${b.ownerId})`), b);
  await send();
  expect((await state(other)).status).toBe('sent');
});

it('holds what it takes, so two workers do not send the same', async () => {
  const ids = [await queue(), await queue(), await queue()];
  const claim = () => asJobRunner(db, async (tx) => rows<{ id: string }>(await tx.execute(sql`select id from email_claim(2)`)).map((r) => r.id));
  const [one, two, three] = [await claim(), await claim(), await claim()];
  expect([...one, ...two].sort()).toEqual(ids.sort());
  expect(three).toEqual([]);
});

describe('a forgotten password', () => {
  const forgot = (email: string, hash: string) => withoutTenant(db, (tx) => tx.execute(sql`select auth_forgot_password(${email}::citext, ${hash}, ${newId()}::uuid, ${newId()}::uuid, 'Choose', '{"heading":"x","lines":[]}'::jsonb)`));
  const reset = (hash: string, pw = 'new-hash') => withoutTenant(db, async (tx) => rows<{ ok: boolean }>(await tx.execute(sql`select auth_reset_password(${hash}, ${pw}, null) as ok`))[0]!.ok);
  const h = (c: string) => c.repeat(64);
  it('sends a link only to someone with an account, three at most, and works once', async () => {
    await pg.query(`update users set password_hash = 'old' where id = $1`, [member]);
    const count = async () => Number((await pg.query<{ n: string }>('select count(*) as n from password_resets')).rows[0]!.n);
    await forgot('nobody@alpha.test', h('0'));
    expect(await count()).toBe(0);
    for (const c of ['1', '2', '3', '4']) await forgot('member@alpha.test', h(c));
    expect(await count()).toBe(3);
    await pg.query(`insert into sessions (id, user_id, workspace_id, expires_at) values ('s', $1, $2, now() + interval '1 day')`, [member, a.workspaceId]);
    await refused(as(a.ownerId, (tx) => tx.select().from(passwordResets)), /permission denied/);
    expect(await reset(h('9'))).toBe(false);
    expect(await reset(h('2'))).toBe(true);
    expect([await reset(h('2')), await reset(h('1'))]).toEqual([false, false]);
    expect((await pg.query(`select 1 from emails where kind = 'password_reset' and status = 'pending' and to_email = 'member@alpha.test'`)).rows).toEqual([]); // the other links are spent too
    const { rows: [u] } = await pg.query('select password_hash, (select count(*)::int from sessions where user_id = u.id) as sessions from users u where id = $1', [member]);
    expect(u).toEqual({ password_hash: 'new-hash', sessions: 0 });
  });
  it('refuses a link that is too old', async () => {
    await forgot('member@alpha.test', h('5'));
    await pg.query(`update password_resets set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour'`);
    expect(await reset(h('5'))).toBe(false);
  });
});

it('is a step of a workflow, to the lead or the contact behind a record', async () => {
  const publish = async (kind: string) => {
    const id = newId();
    const steps = [{ id: 's', kind: 'send_email', subject: 'Hi {person}', body: 'About {name}\n\nBye' }];
    await as(a.ownerId, async (tx) => {
      await tx.insert(workflows).values({ id, workspaceId: a.workspaceId, name: kind, trigger: { kind, match: null }, steps, createHash: Buffer.alloc(32) });
      await tx.insert(workflowVersions).values({ id: newId(), workspaceId: a.workspaceId, workflowId: id, version: 1, triggerKind: kind, triggerMatch: null, steps, publishedBy: a.ownerId });
      await tx.update(workflows).set({ liveVersion: 1, lastVersion: 1 }).where(sql`id = ${id}`);
    });
    return async () => (await pg.query<{ detail: string }>(`select s.detail from workflow_run_steps s join workflow_runs r on r.id = s.run_id where r.workflow_id = $1 order by s.detail`, [id])).rows.map((r) => r.detail);
  };
  const said = await publish('lead_created');
  for (const [name, email] of [['Asha', 'asha@client.test'], ['Nobody', null], ['Stopped', 'no@client.test']] as const) {
    await as(a.ownerId, (tx) => tx.insert(leads).values({ id: newId(), workspaceId: a.workspaceId, name, email }));
  }
  await runWorkflows(db, 5000);
  expect(await said()).toEqual(['Sent nothing: there is no email address', 'Sent nothing: this address asked for no more email, or does not work'].concat('Queued the email “Hi Asha”').sort());
  await pg.query(`update emails set next_at = now() + interval '1 day' where kind <> 'workflow' and status = 'pending'`);
  const [mail] = await send();
  expect(mail!.Content.Simple.Body.Text.Data).toContain('About Asha\n\nBye');
  expect(mail!.Content.Simple.Subject.Data).toBe('Hi Asha');
});

it('stops at ten a day to one address, and at a number a day for the workspace, by hand and by workflow apart', async () => {
  const c = await seedWorkspaceWithOwner(db, 'Gamma');
  await pg.query('update users set email_verified_at = now()');
  const limit = (kind: 'workflow' | 'hand', to: string, w = c) => as(w.ownerId, (tx) => emailLimit(tx, kind, to), w);
  const fill = (kind: string, n: number, to: string, age = '1 hour') => pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, content, created_by, created_at)
    select gen_random_uuid(), $1, $2, replace($3, '#', n::text), 'x', '{}', $4, now() - $5::interval from generate_series(1, $6::int) n`, [c.workspaceId, kind, to, c.ownerId, age, n]);
  await fill('workflow', 9, 'v@client.test');
  await fill('workflow', 5, 'v@client.test', '25 hours');
  expect(await limit('workflow', 'v@client.test')).toBeNull();
  await fill('workflow', 1, 'V@client.test');
  expect([await limit('workflow', 'v@client.test'), await limit('workflow', 'w@client.test'), await limit('hand', 'v@client.test'), await limit('workflow', 'v@client.test', b)]).toEqual(['address', null, null, null]);
  await fill('workflow', 500 - 10, 'n#@client.test');
  await fill('document', 200 - 1, 'n#@client.test');
  expect([await limit('workflow', 'w@client.test'), await limit('hand', 'w@client.test')]).toEqual(['day', null]);
  await fill('invitation', 1, 'x@client.test');
  expect([await limit('hand', 'w@client.test'), await limit('hand', 'w@client.test', b)]).toEqual(['day', null]);
  // Someone with a second workspace starts no new count there; a teammate of that one does.
  const [d, mate] = [await seedWorkspaceWithOwner(db, 'Delta'), newId()];
  await pg.query(`insert into users (id, email, name) values ($1, 'mate@delta.test', 'Mate')`, [mate]);
  for (const who of [c.ownerId, mate]) await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), d.workspaceId, who]);
  const there = (who: string, kind: 'workflow' | 'hand', to: string) => as(who, (tx) => emailLimit(tx, kind, to), d);
  expect([await there(c.ownerId, 'workflow', 'v@client.test'), await there(c.ownerId, 'hand', 'w@client.test'), await there(mate, 'workflow', 'v@client.test'), await there(mate, 'hand', 'w@client.test')]).toEqual(['address', 'day', null, null]);
  // Leaving does not start the count again, for the person or for the workspace.
  await pg.query('delete from memberships where workspace_id = $1 and user_id = $2', [d.workspaceId, mate]);
  await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'member')`, [newId(), c.workspaceId, mate]);
  await pg.query('update emails set created_by = null where workspace_id = $1', [c.workspaceId]); // what leaving does
  expect([await there(c.ownerId, 'hand', 'w@client.test'), await there(c.ownerId, 'workflow', 'v@client.test'), await as(mate, (tx) => emailLimit(tx, 'hand', 'w@client.test'), c)]).toEqual(['day', 'address', 'day']);
  // Many workspaces and people together: thirty.
  for (let i = 0; i < 3; i++) {
    const w = await seedWorkspaceWithOwner(db, `Many ${i}`);
    await pg.query('update users set email_verified_at = now() where id = $1', [w.ownerId]);
    expect(await limit('hand', 'all@client.test', w)).toBeNull();
    await pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, content, created_by) select gen_random_uuid(), $1, 'document', 'all@client.test', 'x', '{}', $2 from generate_series(1, 10)`, [w.workspaceId, w.ownerId]);
  }
  expect([await limit('hand', 'All@client.test', b), await limit('workflow', 'all@client.test', b)]).toEqual(['address', null]);
  // A preview says nothing of what others sent.
  expect(await as(b.ownerId, (tx) => emailLimit(tx, 'hand', 'all@client.test', true), b)).toBeNull();
  await pg.query(`update emails set status = 'cancelled', content = null where status = 'pending'`);
});

it('lets a workflow write ten a day to one address, and nobody who was deleted meanwhile', async () => {
  const who = newId();
  await pg.query(`insert into contacts (id, workspace_id, name, email) values ($1, $2, 'Gone', 'gone@client.test')`, [who, a.workspaceId]);
  const project = newId();
  const waiting = newId();
  await pg.query(`insert into emails (id, workspace_id, kind, to_email, subject, content, about_id, person_id, optional) values ($1, $2, 'workflow', 'gone@client.test', 'x', '{}', $3, $4, true)`, [waiting, a.workspaceId, project, who]);
  await pg.query('select email_expire()');
  expect((await state(waiting)).status).toBe('pending');
  await pg.query('update contacts set deleted_at = now() where id = $1', [who]);
  await pg.query('select email_expire()');
  expect((await state(waiting)).status).toBe('cancelled');
  for (let i = 0; i < 11; i++) await as(a.ownerId, (tx) => tx.insert(leads).values({ id: newId(), workspaceId: a.workspaceId, name: `Flood ${i}`, email: 'victim@client.test' }));
  await runWorkflows(db, 20_000);
  expect((await pg.query(`select 1 from emails where to_email = 'victim@client.test'`)).rows).toHaveLength(10);
  expect((await pg.query(`select 1 from workflow_run_steps where detail = 'Sent nothing: a limit on emails in a day was reached'`)).rows).toHaveLength(1);
});
