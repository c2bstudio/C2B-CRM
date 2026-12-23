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
const setup = { email: true, sms: { authKey: 'k', webhookKey: 'w'.repeat(24), pricePaise: 30 } };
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
  expect(await state(id)).toEqual({ status: 'done', pause_reason: null, people: 2 });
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
  const three = await campaign([mail()]);
  for (let i = 0; i < 3; i++) await runCampaigns(db, { ...setup, email: false });
  expect((await state(two)).status).toBe('done');
  expect(await state(three)).toMatchObject({ status: 'paused', pause_reason: 'channel' });
  const four = await campaign([mail()]);
  await all('update campaigns set launched_by = null where id = $1', [four]);
  await run();
  expect(await state(four)).toMatchObject({ status: 'paused', pause_reason: 'sender' });
});

it('holds back while hundreds wait to go out, and lets other emails go first', async () => {
  await all(`insert into emails (id, workspace_id, kind, to_email, subject, content, optional) select gen_random_uuid(), $1, 'campaign', 'x' || n || '@people.test', 'Old', '{}', true from generate_series(1, 500) n`, [a.workspaceId]);
  await person('Asha');
  const id = await campaign([mail()]);
  await run(); await run();
  expect(await sends(id)).toEqual([]);
  await all(`insert into emails (id, workspace_id, kind, to_email, subject, content) values ($1, $2, 'password_reset', 'me@people.test', 'Reset', '{}')`, [newId(), a.workspaceId]);
  await pg.exec('begin; set local role job_runner');
  const got = await all<{ kind: string }>('select kind from email_claim(3)');
  await pg.exec('commit');
  expect(got.map((r) => r.kind).sort()).toEqual(['campaign', 'campaign', 'password_reset']);
});

it('gets through a big segment in batches, nobody twice', async () => {
  await all(`insert into contacts (id, workspace_id, name, email, source) select gen_random_uuid(), $1, 'P' || n, 'p' || n || '@people.test', 'expo' from generate_series(1, 450) n`, [a.workspaceId]);
  const id = await campaign([mail()]);
  await run(); await run();
  expect((await all<{ n: number }>('select count(distinct address)::int as n from campaign_sends where campaign_id = $1', [id]))[0]!.n).toBe(450);
  expect(await all('select from emails')).toHaveLength(450);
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
