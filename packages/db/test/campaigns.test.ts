import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { campaignFill, runCampaigns, type CampaignStep } from '../src/campaigns.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0062 and the sender in src/campaigns.ts.

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let segment = '';
let text = '';
let advert = '';
const setup = { email: true, sms: { authKey: 'k', pricePaise: 30 } };
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2], actorId = w.ownerId) => withTenant(db, { workspaceId: w.workspaceId, actorId }, fn);
const all = async <T = Record<string, unknown>>(q: string, p: unknown[] = []) => (await pg.query<T>(q, p)).rows;
const failsWith = (work: Promise<unknown>) => work.then(() => 'none', (err: { cause?: { code?: string }; code?: string }) => err.cause?.code ?? err.code);
const mail = (over: Partial<CampaignStep> = {}) => ({ waitDays: 0, channel: 'email', subject: 'Hello {first_name}', body: 'Dear {name},\n\nNews from {business}.', ...over }) as CampaignStep;

const person = async (name: string, over: { email?: string | null; phone?: string | null; source?: string; w?: typeof a } = {}) => {
  const id = newId();
  await all('insert into contacts (id, workspace_id, name, email, phone, source) values ($1, $2, $3, $4, $5, $6)',
    [id, (over.w ?? a).workspaceId, name, over.email === undefined ? `${name.split(' ')[0]!.toLowerCase()}@people.test` : over.email, over.phone ?? null, over.source ?? 'expo']);
  return id;
};
const campaign = async (steps: CampaignStep[], over: { startsIn?: string; by?: string } = {}) => {
  const id = newId();
  await as(a, (tx) => tx.execute(sql`insert into campaigns (id, workspace_id, name, segment_id, steps, status, starts_at, launched_by, created_by)
    values (${id}, ${a.workspaceId}, 'News', ${segment}, ${JSON.stringify(steps)}::jsonb, 'scheduled', now() + ${over.startsIn ?? '0 seconds'}::interval, ${over.by ?? a.ownerId}, ${a.ownerId})`));
  return id;
};
const run = () => runCampaigns(db, setup);
const state = async (id: string) => (await all<{ status: string; pause_reason: string | null; people: number }>('select status, pause_reason, people from campaigns where id = $1', [id]))[0]!;
const sends = (id: string) => all<{ name: string; step: number; address: string | null; skipped: string | null }>('select c.name, s.step, s.address, s.skipped from campaign_sends s join contacts c on c.id = s.contact_id where campaign_id = $1 order by s.step, c.name', [id]);
const people = async (id: string) => Object.fromEntries((await all<{ name: string; state: string }>('select c.name, p.state from campaign_people p join contacts c on c.id = p.contact_id where campaign_id = $1', [id])).map((r) => [r.name, r.state]));
/** Everything of it that waited went out, and the worker looks again. */
const settle = async (id: string) => {
  await pg.exec("update emails set status = 'sent', sent_at = now(), content = null where status = 'pending'; update sms_messages set status = 'sent' where status = 'queued'; update messages set delivery = 'sent' where delivery = 'queued'");
  await all('update campaigns set held_until = null where id = $1', [id]);
  await run();
};
const later = (id: string) => all(`update campaign_people set due_at = now() where campaign_id = $1`, [id]);

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'alpha');
  b = await seedWorkspaceWithOwner(db, 'beta');
  await pg.exec('update users set email_verified_at = now()');
  segment = newId();
  await all(`insert into segments (id, workspace_id, name, rules) values ($1, $2, 'From the expo', $3)`, [segment, a.workspaceId, JSON.stringify({ match: 'all', conditions: [{ kind: 'source', op: 'is', value: 'expo' }] })]);
  const sender = newId();
  await all(`insert into sms_senders (id, workspace_id, header, entity_id, ready_at) values ($1, $2, 'ALPHAA', '1201160000000000001', now())`, [sender, a.workspaceId]);
  const add = async (kind: string, dlt: string) => {
    const id = newId();
    await all(`insert into sms_templates (id, workspace_id, sender_id, name, kind, dlt_id, provider_id, body, blanks) values ($1, $2, $3, $4, $4, $5, 'p1', 'Hello {#var#}', 1)`, [id, a.workspaceId, sender, kind, dlt]);
    return id;
  };
  text = await add('service', '1207160000000000001');
  advert = await add('promotional', '1207160000000000002');
});
beforeEach(async () => {
  await pg.exec('delete from campaigns; delete from emails; delete from sms_messages; delete from messages; delete from conversations; delete from channel_consents; delete from email_suppressions; delete from notifications; delete from contacts; update segments set deleted_at = null');
  await pg.query('insert into wallets (agency_id, balance_paise) select agency_id, 10000 from workspaces on conflict (agency_id) do update set balance_paise = 10000');
});

it('fills in what stands for the person', () => {
  expect(campaignFill('{first_name} {name} of {company} {other}, {business}', { name: 'Asha $& Rao', company: null, business: 'C2B' })).toBe('Asha Asha $& Rao of  {other}, C2B');
});

it('reaches exactly who is in the segment when it starts, each once', async () => {
  await person('Asha Rao');
  const id = await campaign([mail()], { startsIn: '1 hour' });
  expect(await run()).toBe(0);
  await person('Bina Shah');
  await person('Chand', { source: 'web' });
  await all(`update contacts set deleted_at = now() where id = $1`, [await person('Gone')]);
  await person('Other', { w: b });
  await all(`update campaigns set starts_at = now() where id = $1`, [id]);
  await run();
  await person('Late');
  await run();
  expect(await sends(id)).toEqual([{ name: 'Asha Rao', step: 0, address: 'asha@people.test', skipped: null }, { name: 'Bina Shah', step: 0, address: 'bina@people.test', skipped: null }]);
  expect(await state(id)).toEqual({ status: 'running', pause_reason: null, people: 2 }); // the emails still wait
  const [first] = await all('select kind, optional, subject, content, status from emails order by subject');
  expect(first).toEqual({ kind: 'campaign', optional: true, subject: 'Hello Asha', status: 'pending', content: { heading: 'Hello Asha', lines: ['Dear Asha Rao,', expect.stringMatching(/^News from /)] } });
});

it('writes once to a number two contacts share, and says why it left someone out', async () => {
  const one = await person('One', { phone: '+919800000001' });
  const two = await person('Two');
  await person('Back');
  await person('None', { email: null });
  await all(`insert into email_suppressions (id, workspace_id, email, reason) values ($1, $2, 'back@people.test', 'bounce')`, [newId(), a.workspaceId]);
  const id = await campaign([{ waitDays: 0, channel: 'sms', templateId: text, params: ['{name}'] }]);
  await run();
  expect((await sends(id)).map((s) => [s.name, s.skipped])).toEqual([['Back', 'no_address'], ['None', 'no_address'], ['One', null], ['Two', 'no_address']]);
  // The number moves to the other contact, whose turn is still to come.
  await all('update contacts set phone = null where id = $1', [one]);
  await all(`update contacts set phone = '+919800000001' where id = $1`, [two]);
  await all('delete from campaign_sends where contact_id = $1', [two]);
  await all(`update campaign_people set state = 'active', step = 0 where contact_id = $1`, [two]);
  await all(`update campaigns set status = 'running', finished_at = null where id = $1`, [id]);
  await run();
  expect((await sends(id)).at(-1)).toMatchObject({ name: 'Two', skipped: 'same_address' });
  expect(await all('select from sms_messages')).toHaveLength(1);
  const mails = await campaign([mail()]);
  await run();
  expect((await sends(mails)).map((s) => [s.name, s.skipped])).toEqual([['Back', 'bounced'], ['None', 'no_address'], ['One', null], ['Two', null]]);
});

it('waits between messages, and stops for someone who opts out half way', async () => {
  await person('Asha');
  await person('Bina');
  const id = await campaign([mail(), mail({ waitDays: 2 }), mail({ waitDays: 3 })]);
  await run();
  expect(await sends(id)).toHaveLength(2);
  expect(await run()).toBe(0);
  const [due] = await all<{ days: number }>(`select round(extract(epoch from due_at - now()) / 86400)::int as days from campaign_people limit 1`);
  expect(due!.days).toBe(2);
  await all(`insert into email_suppressions (id, workspace_id, email, reason) values ($1, $2, 'asha@people.test', 'unsubscribe')`, [newId(), a.workspaceId]);
  await later(id); await run();
  await later(id); await run();
  expect((await sends(id)).map((s) => `${s.step} ${s.name}`)).toEqual(['0 Asha', '0 Bina', '1 Bina', '2 Bina']);
  expect(await people(id)).toEqual({ Asha: 'opted_out', Bina: 'done' });
  await settle(id);
  expect((await state(id)).status).toBe('done');
});

it('pays for each SMS, sends advertising only to who agreed, and pauses when the wallet is empty', async () => {
  await person('Asha', { phone: '+919800000001' });
  await person('Bina', { phone: '+919800000002' });
  await person('Lee', { phone: '+14155550100' });
  await all(`insert into channel_consents (id, workspace_id, channel, phone, state, source) values ($1, $2, 'sms', '+919800000001', 'in', 'person')`, [newId(), a.workspaceId]);
  const id = await campaign([{ waitDays: 0, channel: 'sms', templateId: advert, params: ['{first_name}'] }, { waitDays: 0, channel: 'sms', templateId: text, params: ['{first_name}'] }]);
  await pg.exec('update wallets set balance_paise = 60');
  for (let i = 0; i < 3; i++) await run();
  expect((await sends(id)).filter((s) => s.step === 0).map((s) => [s.name, s.skipped])).toEqual([['Asha', null], ['Bina', 'no_consent'], ['Lee', 'no_address']]);
  // One advert and one service text were paid for; there is nothing left for the third.
  expect(await all('select from sms_messages')).toHaveLength(2);
  expect(await state(id)).toMatchObject({ status: 'paused', pause_reason: 'wallet_empty' });
  expect(await all('select kind from notifications')).toEqual([{ kind: 'campaign_paused' }]);
  await pg.exec('update wallets set balance_paise = 1000');
  await all(`update campaigns set status = 'running', pause_reason = null where id = $1`, [id]);
  await run(); await run();
  expect(await all('select from sms_messages')).toHaveLength(3);
  await settle(id);
  expect((await state(id)).status).toBe('done');
});

it('sends WhatsApp only to who agreed or wrote before, in a closed conversation', async () => {
  const account = newId();
  const template = newId();
  await all(`insert into whatsapp_accounts (id, workspace_id, waba_id, number_id, phone, name, secret) values ($1, $2, '10001', '20001', '+919811111111', 'Alpha', decode(repeat('00', 40), 'hex'))`, [account, a.workspaceId]);
  await all(`insert into whatsapp_templates (id, workspace_id, account_id, meta_id, name, language, category, status, body, params, usable) values ($1, $2, $3, '1', 'hello', 'en', 'marketing', 'approved', 'Hello {{1}}', array['1'], true)`, [template, a.workspaceId, account]);
  await person('Asha', { phone: '+919800000001' });
  await person('Bina', { phone: '+919800000002' });
  await person('Chand', { phone: '+919800000003' });
  for (const [phone, said] of [['+919800000001', 'in'], ['+919800000003', 'out']]) await all(`insert into channel_consents (id, workspace_id, channel, phone, state, source) values ($1, $2, 'whatsapp', $3, $4, 'person')`, [newId(), a.workspaceId, phone, said]);
  const id = await campaign([{ waitDays: 0, channel: 'whatsapp', templateId: template, params: ['{first_name}'] }]);
  await run();
  expect((await sends(id)).map((s) => [s.name, s.skipped])).toEqual([['Asha', null], ['Bina', 'no_consent']]);
  expect(await people(id)).toMatchObject({ Chand: 'opted_out' });
  expect(await all('select c.status, m.body, m.delivery from messages m join conversations c on c.id = m.conversation_id')).toEqual([{ status: 'closed', body: 'Hello Asha', delivery: 'queued' }]);
});

it('pauses when the segment, the channel or the person who started it is gone', async () => {
  await person('Asha');
  const one = await campaign([mail()]);
  await pg.exec('update segments set deleted_at = now()');
  await run();
  expect(await state(one)).toMatchObject({ status: 'paused', pause_reason: 'segment' });
  await pg.exec('update segments set deleted_at = null; delete from campaigns');
  const two = await campaign([mail()]);
  await run();
  await settle(two);
  const three = await campaign([mail()]);
  for (let i = 0; i < 3; i++) await runCampaigns(db, { ...setup, email: false });
  expect((await state(two)).status).toBe('done');
  expect(await state(three)).toMatchObject({ status: 'paused', pause_reason: 'channel' });
  const four = await campaign([mail()]);
  await all('update campaigns set launched_by = null where id = $1', [four]);
  await run();
  expect(await state(four)).toMatchObject({ status: 'paused', pause_reason: 'sender' });
  // Told too late: someone has let it go on since.
  const five = await campaign([mail()]);
  await all('update campaigns set revision = 2 where id = $1', [five]);
  await worker(`select campaign_halt('${five}', 'channel', 1)`);
  expect((await state(five)).status).toBe('scheduled');
  await worker(`select campaign_halt('${five}', 'channel', 2)`);
  expect(await state(five)).toMatchObject({ status: 'paused', pause_reason: 'channel' });
});

it('holds back while hundreds wait to go out, and lets other emails go first', async () => {
  await all(`insert into emails (id, workspace_id, kind, to_email, subject, content, optional) select gen_random_uuid(), $1, 'campaign', 'x' || n || '@people.test', 'Old', '{}', true from generate_series(1, 500) n`, [a.workspaceId]);
  await person('Asha');
  const id = await campaign([mail()]);
  await run(); await run();
  expect(await sends(id)).toEqual([]);
  await all(`insert into emails (id, workspace_id, kind, to_email, subject, content) values ($1, $2, 'password_reset', 'me@people.test', 'Reset', '{}')`, [newId(), a.workspaceId]);
  await all(`insert into emails (id, workspace_id, kind, to_email, subject, content, optional) values ($1, $2, 'campaign', 'late@people.test', 'New', '{}', true)`, [newId(), b.workspaceId]);
  await pg.exec('begin; set local role job_runner');
  // A worker from before campaigns gets none: it would not look at a stop.
  await pg.exec('savepoint old');
  expect(await all('select kind from email_claim(3)')).toEqual([{ kind: 'password_reset' }]);
  await pg.exec('rollback to old');
  const got = await all<{ kind: string; workspace_id: string }>('select kind, workspace_id from email_claim(3, true)');
  await pg.exec('commit');
  expect(got.map((r) => r.kind).sort()).toEqual(['campaign', 'campaign', 'password_reset']);
  expect(got.filter((r) => r.kind === 'campaign' && r.workspace_id === b.workspaceId)).toHaveLength(1); // five hundred of another do not hold it up
});

it('queues no more emails a day than the agency may, over all its workspaces, and goes on when there is room', async () => {
  const agency = async (w: typeof a) => (await all<{ id: string }>('select agency_id as id from workspaces where id = $1', [w.workspaceId]))[0]!.id;
  const [mine, other] = [await agency(a), await agency(b)];
  const old = (w: typeof a, n: number) => all(`insert into emails (id, workspace_id, kind, to_email, subject, optional, status, sent_at) select gen_random_uuid(), $1, 'campaign', 'o' || n || '@people.test', 'Old', true, 'sent', now() from generate_series(1, $2::int) n`, [w.workspaceId, n]);
  await all('update workspaces set agency_id = $1 where id = $2', [mine, b.workspaceId]);
  try {
    await old(a, 300);
    await old(b, 195);
    for (let i = 0; i < 8; i++) await person(`P${i}`);
    const id = await campaign([mail()]);
    const waiting = () => all(`select from campaign_people where campaign_id = $1 and state = 'active'`, [id]);
    await run(); await run();
    expect(await sends(id)).toHaveLength(5);
    expect(await waiting()).toHaveLength(3);
    expect(await state(id)).toMatchObject({ status: 'running', pause_reason: null });
    // The rest are looked at again in an hour, so that they do not keep the worker from the others.
    expect(await worker('select id from campaign_claim()')).toEqual([]);
    const again = async () => { await all('update campaigns set held_until = null where id = $1', [id]); await later(id); };
    // Trying a bigger plan is not paying for it.
    await all(`update agencies set trial_plan = 'agency', trial_ends_at = now() + interval '5 days' where id = $1`, [mine]);
    await again(); await run();
    expect(await sends(id)).toHaveLength(5);
    // A day later.
    await all(`update emails set created_at = created_at - interval '25 hours' where workspace_id = $1 and subject = 'Old'`, [a.workspaceId]);
    await again(); await run(); await run();
    expect(await sends(id)).toHaveLength(8);
    await settle(id);
    expect((await state(id)).status).toBe('done');
    await old(a, 400);
    await person('Paying');
    await all(`update agencies set plan = 'starter' where id = $1`, [mine]);
    const next = await campaign([mail()]);
    await run(); await run();
    expect(await sends(next)).toHaveLength(9);
  } finally {
    await all('update workspaces set agency_id = $1 where id = $2', [other, b.workspaceId]);
    await all(`update agencies set plan = 'free', trial_plan = null, trial_ends_at = null where id = $1`, [mine]);
  }
});

it('can be paused and stopped while something of it still waits to go out', async () => {
  await person('Asha', { phone: '+919800000001' });
  const id = await campaign([{ waitDays: 0, channel: 'sms', templateId: text, params: ['{first_name}'] }]);
  const again = async () => { await all('update campaigns set held_until = null where id = $1', [id]); await run(); };
  await run(); await again();
  expect(await people(id)).toEqual({ Asha: 'done' });
  expect((await state(id)).status).toBe('running');
  expect(await worker('select id from campaign_claim()')).toEqual([]); // once a minute is enough
  await all("update sms_messages set status = 'failed', error = 'No'");
  await again();
  expect((await state(id)).status).toBe('done');
});

it('lets those who need no email pass when the emails of today are used up', async () => {
  await all(`insert into emails (id, workspace_id, kind, to_email, subject, optional, status, sent_at) select gen_random_uuid(), $1, 'campaign', 'o' || n || '@people.test', 'Old', true, 'sent', now() from generate_series(1, 500) n`, [a.workspaceId]);
  await all(`insert into contacts (id, workspace_id, name, email, source) select gen_random_uuid(), $1, 'P' || n, 'p' || n || '@people.test', 'expo' from generate_series(1, 120) n`, [a.workspaceId]);
  await person('Phone', { email: null, phone: '+919800000001' });
  await person('Bounced');
  await all(`insert into email_suppressions (id, workspace_id, email, reason) values (gen_random_uuid(), $1, 'bounced@people.test', 'bounce')`, [a.workspaceId]);
  const id = await campaign([mail(), { waitDays: 0, channel: 'sms', templateId: text, params: ['{first_name}'] }]);
  await run(); await run();
  expect((await sends(id)).map((s) => [s.name, s.step, s.skipped]).sort()).toEqual([['Bounced', 0, 'bounced'], ['Bounced', 1, 'no_address'], ['Phone', 0, 'no_address'], ['Phone', 1, null]]);
  expect(await all(`select from campaign_people where campaign_id = $1 and state = 'active' and step = 0 and due_at > now() + interval '50 minutes'`, [id])).toHaveLength(120);
});

it('leaves a campaign alone that someone planned anew after it was taken', async () => {
  await person('Asha');
  const id = await campaign([mail()]);
  // The person acts between the claim and the work.
  const real = db.transaction.bind(db);
  let first = true;
  const between = new Proxy(db, { get: (t, k) => (k === 'transaction' ? async (...args: Parameters<typeof real>) => {
    const done = await real(...args);
    if (first) { first = false; await all(`update campaigns set starts_at = now() + interval '1 day', revision = revision + 2 where id = $1`, [id]); }
    return done;
  } : Reflect.get(t, k, t)) });
  await runCampaigns(between as typeof db, setup);
  expect(first).toBe(false);
  expect((await state(id)).status).toBe('scheduled');
  expect(await sends(id)).toEqual([]);
});

it('gets through a big segment in batches, nobody twice', async () => {
  await all(`insert into contacts (id, workspace_id, name, email, source) select gen_random_uuid(), $1, 'P' || n, 'p' || n || '@people.test', 'expo' from generate_series(1, 450) n`, [a.workspaceId]);
  const id = await campaign([mail()]);
  await run(); await run();
  expect((await all<{ n: number }>('select count(distinct address)::int as n from campaign_sends where campaign_id = $1', [id]))[0]!.n).toBe(450);
  expect(await all('select from emails')).toHaveLength(450);
  await settle(id);
  expect((await state(id)).status).toBe('done');
});

it('keeps workspaces and roles apart, and the worker functions to the worker', async () => {
  const id = await campaign([mail()], { startsIn: '1 day' });
  const seen = (w: typeof a) => as(w, async (tx) => ((await tx.execute(sql`select id from campaigns`)) as unknown as { rows: unknown[] }).rows.length);
  expect([await seen(a), await seen(b)]).toEqual([1, 0]);
  const member = newId();
  await all(`insert into users (id, email, name) values ($1, $2, 'M')`, [member, `${member}@m.test`]);
  await all(`insert into memberships (id, workspace_id, user_id, role) values (gen_random_uuid(), $1, $2, 'member')`, [a.workspaceId, member]);
  expect(await failsWith(as(a, (tx) => tx.execute(sql`insert into campaigns (id, workspace_id, name, segment_id, steps) values (${newId()}, ${a.workspaceId}, 'X', ${segment}, '[{}]')`), member))).toBe('42501');
  expect(await failsWith(as(b, (tx) => tx.execute(sql`insert into campaigns (id, workspace_id, name, segment_id, steps) values (${newId()}, ${b.workspaceId}, 'X', ${segment}, '[{}]')`)))).toBe('23503');
  expect(await failsWith(as(a, (tx) => tx.execute(sql`update campaigns set status = 'draft' where id = ${id}`)))).toBe('23514');
  expect(await failsWith(as(a, (tx) => tx.execute(sql`update campaigns set held_until = now() where id = ${id}`)))).toBe('42501');
  expect(await failsWith(withoutTenant(db, (tx) => tx.execute(sql`select * from campaign_claim()`)))).toBe('42501');
});

const worker = async <T>(q: string) => { await pg.exec('begin; set local role job_runner'); try { return await all<T>(q); } finally { await pg.exec('commit'); } };

it('holds what is queued while paused, and cancels it once stopped', async () => {
  const mails = () => worker<{ to_email: string }>('select to_email from email_claim(10, true)');
  const texts = () => worker<{ id: string; lease: number }>('select id, lease from sms_claim(10)');
  const chats = () => worker<{ body: string; may: string }>('select body, may from whatsapp_out_claim(10)');
  const set = (id: string, status: 'paused' | 'running' | 'stopped') =>
    all(`update campaigns set status = $2, pause_reason = case when $2 = 'paused' then 'person' end, finished_at = case when $2 = 'stopped' then now() end where id = $1`, [id, status]);
  await pg.exec('delete from whatsapp_templates; delete from whatsapp_accounts');
  const [account, template] = [newId(), newId()];
  await all(`insert into whatsapp_accounts (id, workspace_id, waba_id, number_id, phone, name, secret) values ($1, $2, '10001', '20001', '+919811111111', 'Alpha', decode(repeat('00', 40), 'hex'))`, [account, a.workspaceId]);
  await all(`insert into whatsapp_templates (id, workspace_id, account_id, meta_id, name, language, category, status, body, params, usable) values ($1, $2, $3, '1', 'hello', 'en', 'marketing', 'approved', 'Hello {{1}}', array['1'], true)`, [template, a.workspaceId, account]);
  await all(`insert into channel_consents (id, workspace_id, channel, phone, state, source) values ($1, $2, 'whatsapp', '+919800000001', 'in', 'person')`, [newId(), a.workspaceId]);
  await person('Asha', { phone: '+919800000001' });
  const balance = async () => (await all<{ b: number }>('select balance_paise::int as b from wallets where agency_id = (select agency_id from workspaces where id = $1)', [a.workspaceId]))[0]!.b;
  const full = await balance();
  const mine = await campaign([mail(), { waitDays: 0, channel: 'sms', templateId: text, params: ['{name}'] }, { waitDays: 0, channel: 'whatsapp', templateId: template, params: ['{name}'] }, mail({ waitDays: 5 })]);
  for (let i = 0; i < 4; i++) await run();
  expect(await sends(mine)).toHaveLength(3);
  expect(await balance()).toBe(full - 30);

  await set(mine, 'paused');
  expect([await mails(), await texts(), await chats()]).toEqual([[], [], []]);
  // A pause of a week loses nothing, and an answer from the inbox does not wait behind it.
  await pg.exec(`update emails set next_at = now() - interval '7 days'; update messages set next_at = now() - interval '7 days'`);
  await worker('select email_expire()');
  expect(await all('select status from emails')).toEqual([{ status: 'pending' }]);
  await pg.exec(`update conversations set answer_until = now() + interval '1 hour'`);
  await all(`insert into messages (id, workspace_id, conversation_id, direction, author_id, body, delivery) select $1, workspace_id, id, 'out', $2, 'By hand', 'queued' from conversations`, [newId(), a.ownerId]);
  expect(await chats()).toEqual([{ body: 'By hand', may: 'yes' }]);
  await pg.exec(`update messages set delivery = 'sent', sending = false where body = 'By hand'`);
  expect(await all('select delivery from messages where body = $1', ['Hello Asha'])).toEqual([{ delivery: 'queued' }]);

  await set(mine, 'running');
  await worker('select email_expire()');
  expect(await mails()).toEqual([{ to_email: 'asha@people.test' }]);
  await pg.exec('update emails set next_at = now()');
  // Asked once more right before Meta is: a file may have taken a while to load.
  const still = async (out = false) => {
    const [m] = await all<{ id: string; lease: number; account: string }>(`select m.id, m.lease, a.id as account from messages m join whatsapp_accounts a on a.workspace_id = m.workspace_id where m.body = 'Hello Asha'`);
    return (await worker<{ s: string }>(`select whatsapp_out_still('${m!.id}', ${m!.lease}, '${m!.account}', '20001', decode(repeat('00', 40), 'hex'), ${out}) as s`))[0]!.s;
  };
  expect([await chats(), await still()]).toEqual([[{ body: 'Hello Asha', may: 'yes' }], 'yes']);
  await set(mine, 'paused');
  // One that is out already is left alone: only its answer says how it ended.
  expect([await still(), await still(true)]).toEqual(['later', 'yes']);
  await set(mine, 'running');
  expect(await still()).toBe('yes');
  await set(mine, 'stopped');
  expect(await still()).toBe('no');
  await pg.exec(`update messages m set sending = false, next_at = k.finished_at from campaigns k where m.body = 'Hello Asha' and k.id = '${mine}'`);
  expect(await mails()).toEqual([]);
  expect(await all('select status from emails')).toEqual([{ status: 'cancelled' }]);
  const [sms] = await texts();
  // Asked right before MSG91 and Amazon are: it may have been taken before the stop.
  const may = async (lease = sms!.lease) => (await worker<{ may: string }>(`select sms_may('${sms!.id}', ${lease}) as may`))[0]!.may;
  expect(await may()).toBe('halted');
  await set(mine, 'paused');
  // Let go of, and that was no try.
  expect([await may(99), await may(), await all('select tries, held from sms_messages where id = $1', [sms!.id])]).toEqual(['wait', 'wait', [{ tries: 0, held: false }]]);
  await set(mine, 'running');
  // Taken by another worker since: the first one, back late, neither sends nor ends it.
  const [next] = await texts();
  expect([next!.lease, await may()]).toEqual([sms!.lease + 1, 'wait']);
  await worker(`select sms_done('${sms!.id}', ${sms!.lease}, 'failed', null, 'Late')`);
  expect(await all('select status, tries from sms_messages where id = $1', [sms!.id])).toEqual([{ status: 'queued', tries: 1 }]);
  // Held for less time than it took: let go of, not given up.
  await pg.query('update sms_messages set next_at = now() where id = $1', [sms!.id]);
  expect(await may(next!.lease)).toBe('wait');
  await pg.query("update sms_messages set next_at = now() + interval '5 minutes' where id = $1", [sms!.id]);
  await set(mine, 'stopped');
  // A stop pays back what no worker has, without MSG91.
  const settle = () => worker("select sms_settle('Unsure', 'Stopped')");
  await settle();
  expect(await balance()).toBe(full - 30);
  await pg.query('update sms_messages set next_at = now() where id = $1', [sms!.id]);
  await settle();
  await settle();
  expect(await all('select status, error from sms_messages where id = $1', [sms!.id])).toEqual([{ status: 'failed', error: 'Stopped' }]);
  expect(await balance()).toBe(full);
  expect(await chats()).toEqual([{ body: 'Hello Asha', may: 'halted' }]);
  // Asked for again before the stop, however late it was saved: the stop counts.
  const ready = () => pg.exec("update messages set sending = false, tries = 0, next_at = clock_timestamp() where body = 'Hello Asha'; select pg_sleep(0.01)");
  await ready();
  expect(await chats()).toEqual([{ body: 'Hello Asha', may: 'halted' }]);
  // Someone who runs campaigns and tries it again after the stop means it, also when it takes several tries.
  await pg.exec('update campaign_sends set again = true');
  const [had] = await all<{ phone: string }>('select phone from contacts');
  await ready();
  await pg.exec('update messages set tries = 1');
  expect(await chats()).toEqual([{ body: 'Hello Asha', may: 'yes' }]);
  expect(await still()).toBe('yes');
  // Nobody means the number they had before: it may be someone else's.
  await pg.exec("update contacts set phone = '+919800000099'");
  expect(await still()).toBe('no');
  await ready();
  expect(await chats()).toEqual([{ body: 'Hello Asha', may: 'halted' }]);
  await pg.query('update contacts set phone = $1', [had!.phone]);
  await ready();
  expect(await chats()).toEqual([{ body: 'Hello Asha', may: 'yes' }]);
  // Nor someone who was deleted.
  await pg.exec(`update contacts set deleted_at = now(); update messages set sending = false, tries = 0, next_at = clock_timestamp() where body = 'Hello Asha'; select pg_sleep(0.01)`);
  expect(await chats()).toEqual([{ body: 'Hello Asha', may: 'halted' }]);
});

it.each(["deleted_at = now()", "phone = '+919800000003'", 'phone = null'])('sends no SMS to someone changed while it waited, also when the campaign is paused: %s', async (change) => {
  await person('Asha', { phone: '+919800000001' });
  await person('Bina', { phone: '+919800000002' });
  const id = await campaign([{ waitDays: 0, channel: 'sms', templateId: text, params: ['{name}'] }, mail({ waitDays: 5 })]);
  await run();
  await all(`update campaigns set status = 'paused', pause_reason = 'person' where id = $1`, [id]);
  await pg.exec(`update contacts set ${change} where name = 'Bina'`);
  const [due, ...rest] = await worker<{ id: string; lease: number; phone: string }>('select id, lease, phone from sms_claim(10)');
  expect([due!.phone, rest]).toEqual(['+919800000002', []]);
  expect(await worker(`select sms_may('${due!.id}', ${due!.lease}) as may`)).toEqual([{ may: 'halted' }]);
});

it('does not send an email whose campaign was stopped since it was taken, nor lets go of what another worker holds', async () => {
  await person('Asha', { email: 'asha@people.test' });
  const id = await campaign([mail()]);
  await run();
  const [e] = await all<{ id: string }>("select id from emails where kind = 'campaign'");
  const take = () => all("update emails set attempts = 5, let_go = 0, next_at = now() + interval '2 minutes'");
  const may = async (attempt = 5) => (await worker<{ ok: boolean }>(`select email_may('${e!.id}', ${attempt}) as ok`))[0]!.ok;
  const tries = async () => (await all<{ n: number }>('select attempts - let_go as n from emails'))[0]!.n;
  await take();
  expect([await may(4), await may(), await tries()]).toEqual([false, true, 5]);
  await all("insert into email_suppressions (id, workspace_id, email, reason) values (gen_random_uuid(), $1, 'asha@people.test', 'unsubscribe')", [a.workspaceId]);
  expect([await may(), await tries()]).toEqual([false, 4]);
  await pg.exec('delete from email_suppressions');
  for (const [status, ok] of [['paused', false], ['stopped', false], ['running', true]] as const) {
    await all(`update campaigns set status = $2, pause_reason = case when $2 = 'paused' then 'person' end, finished_at = case when $2 = 'stopped' then now() end where id = $1`, [id, status]);
    await take();
    expect([await may(), await tries()]).toEqual([ok, ok ? 5 : 4]);
  }
  // Nor one to an address that is no longer theirs. Written in other letters it is the same one.
  for (const [email, ok] of [['new@people.test', false], ['Asha@People.test', true]] as const) {
    await pg.query('update contacts set email = $1', [email]);
    await take();
    expect(await may()).toBe(ok);
  }
  await all("update campaigns set held_until = '2030-01-01 00:00:00.123456+00' where id = $1", [id]);
  const held = async () => (await all<{ h: string }>('select held_until::text as h from campaigns where id = $1', [id]))[0]!.h;
  const mine = await held();
  await worker(`select campaign_release('${id}', '2029-01-01 00:00:00+00', 0)`);
  expect(await held()).toBe(mine);
  await worker(`select campaign_release('${id}', '${mine}', 0)`);
  expect(await held()).not.toBe(mine);
});

it('refuses what a campaign may not hold, and viewers', async () => {
  const contact = await person('Asha');
  const make = (over: Record<string, unknown> = {}) => {
    const row = { id: newId(), workspace_id: a.workspaceId, name: 'News', segment_id: segment, steps: '[{}]', ...over };
    return all(`insert into campaigns (${Object.keys(row).join()}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join()})`, Object.values(row)).then(() => row.id);
  };
  const now = new Date();
  for (const bad of [
    { name: '' }, { name: ' x' }, { name: 'x'.repeat(101) }, { steps: '{}' }, { steps: '[]' }, { steps: JSON.stringify(Array(11).fill({})) }, { steps: JSON.stringify(['x'.repeat(200_001)]) }, { status: 'gone' }, { people: -1 }, { revision: -1 },
    { create_hash: Buffer.from('x') }, { pause_reason: 'person' }, { status: 'paused', starts_at: now }, { status: 'paused', starts_at: now, pause_reason: 'mood' }, { starts_at: now }, { status: 'scheduled' },
    { status: 'scheduled', starts_at: now, started_at: now }, { status: 'running', starts_at: now }, { finished_at: now }, { status: 'done', starts_at: now, started_at: now }, { status: 'scheduled', starts_at: now, deleted_at: now },
  ]) expect([bad, await failsWith(make(bad))]).toEqual([bad, '23514']);
  const id = await make();
  const at = (table: string, over: Record<string, unknown>) => {
    const row = { id: newId(), workspace_id: a.workspaceId, campaign_id: id, contact_id: contact, ...over };
    return all(`insert into ${table} (${Object.keys(row).join()}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join()})`, Object.values(row));
  };
  for (const bad of [{ step: -1 }, { step: 11 }, { state: 'lost' }]) expect([bad, await failsWith(at('campaign_people', bad))]).toEqual([bad, '23514']);
  for (const bad of [{ step: -1, address: 'x' }, { step: 10, address: 'x' }, { step: 0, address: '' }, { step: 0, address: 'x'.repeat(255) }, { step: 0, skipped: 'mood' }, { step: 0 }, { step: 0, address: 'x', skipped: 'blank' },
    { step: 0, skipped: 'blank', email_id: newId() }, { step: 0, address: 'x', email_id: newId(), sms_id: newId() }]) expect([bad, await failsWith(at('campaign_sends', bad))]).toEqual([bad, '23514']);
  // Nor anything of another workspace.
  const theirs = await person('Bina', { w: b });
  for (const [table, bad] of [['campaign_people', { contact_id: theirs }], ['campaign_people', { campaign_id: newId() }], ['campaign_sends', { step: 0, address: 'x', contact_id: theirs }], ['campaign_sends', { step: 0, address: 'x', campaign_id: newId() }],
    ['campaign_sends', { step: 0, address: 'x', email_id: newId() }], ['campaign_sends', { step: 0, address: 'x', message_id: newId() }], ['campaign_sends', { step: 0, address: 'x', sms_id: newId() }]] as const) {
    expect([table, bad, await failsWith(at(table, bad))]).toEqual([table, bad, '23503']);
  }

  await at('campaign_people', {});
  const viewer = newId();
  await all(`insert into users (id, email, name) values ($1, $2, 'V')`, [viewer, `${viewer}@v.test`]);
  await all(`insert into memberships (id, workspace_id, user_id, role) values (gen_random_uuid(), $1, $2, 'viewer')`, [a.workspaceId, viewer]);
  const put = (q: ReturnType<typeof sql>) => failsWith(as(a, (tx) => tx.execute(q), viewer));
  expect(await put(sql`insert into campaigns (id, workspace_id, name, segment_id, steps) values (${newId()}, ${a.workspaceId}, 'X', ${segment}, '[{}]')`)).toBe('42501');
  expect(await put(sql`insert into campaign_people (id, workspace_id, campaign_id, contact_id) values (${newId()}, ${a.workspaceId}, ${id}, ${contact})`)).toBe('42501');
  expect(await put(sql`insert into campaign_sends (id, workspace_id, campaign_id, contact_id, step, address) values (${newId()}, ${a.workspaceId}, ${id}, ${contact}, 0, 'x')`)).toBe('42501');
  await put(sql`update campaigns set name = 'Mine'`);
  await put(sql`update campaign_people set state = 'done'`);
  expect(await all('select name from campaigns where id = $1', [id])).toEqual([{ name: 'News' }]);
  expect(await people(id)).toEqual({ Asha: 'active' });
});
