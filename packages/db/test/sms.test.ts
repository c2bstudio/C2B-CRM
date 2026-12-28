import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { smsSenders, smsTemplates } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { asJobRunner, withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { callProof, noteCall, readCalls } from '../src/provider-calls.js';
import { readSmsReport, smsReportBody, sendSms, settleSms, smsBlanks, smsFill, smsParts, smsRegister, smsReportKey, smsSetup, SmsRefused, SmsTrouble } from '../src/sms.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0061, against a stand-in MSG91.

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let text = '';
const setup = { authKey: 'k', pricePaise: 30 };
const reportKey = 'w'.repeat(24);
const ASHA = '+919800000001';
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2], actorId = w.ownerId) => withTenant(db, { workspaceId: w.workspaceId, actorId }, fn);
const all = async <T = Record<string, unknown>>(q: string, p: unknown[] = []) => (await pg.query<T>(q, p)).rows;
const code = (err: unknown) => (err as { cause?: { code?: string }; code?: string }).cause?.code ?? (err as { code?: string }).code;
const failsWith = (work: Promise<unknown>) => work.then(() => 'none', code);

const calls: Record<string, unknown>[] = [];
let answer: () => Response | Promise<Response>;
const ok = () => new Response(JSON.stringify({ type: 'success', message: 'req1' }));
const go = (async (_: string, init: RequestInit) => { calls.push(init.body instanceof FormData ? Object.fromEntries(init.body) : (JSON.parse(init.body as string) as Record<string, unknown>)); return answer(); }) as typeof fetch;

const queue = async (over: { phone?: string; w?: typeof a; template?: string | null } = {}) => {
  const id = newId();
  const w = over.w ?? a;
  await as(w, (tx) => tx.execute(sql`insert into sms_messages (id, workspace_id, template_id, author_id, phone, body, params, parts, cost_paise)
    values (${id}, ${w.workspaceId}, ${over.template === undefined ? text : over.template}, ${w.ownerId}, ${over.phone ?? ASHA}, 'Hello Asha', array['Asha'], 1, 30)`));
  await as(w, (tx) => tx.execute(sql`select wallet_spend(${w.workspaceId}::uuid, 'sms', 1, 30, ${`sms:${id}`})`));
  return id;
};
const state = async (id: string) => (await all<{ status: string; error: string | null; tries: number }>('select status, error, tries from sms_messages where id = $1', [id]))[0]!;
const balance = async () => Number((await all<{ b: string }>('select balance_paise as b from wallets w join workspaces x on x.agency_id = w.agency_id where x.id = $1', [a.workspaceId]))[0]!.b);
const told = (id: string, status: string, phone = ASHA, blocked = false) => asJobRunner(db, (tx) => tx.execute(sql`select sms_told(${id}::uuid, ${phone}, ${status}, null, ${blocked})`));

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'alpha');
  b = await seedWorkspaceWithOwner(db, 'beta');
  await pg.query('insert into wallets (agency_id, balance_paise) select agency_id, 10000 from workspaces on conflict (agency_id) do update set balance_paise = 10000');
});
beforeEach(async () => { calls.length = 0; answer = ok; await pg.exec('delete from sms_messages; delete from channel_consents'); });

it('counts, fills and reads texts', () => {
  expect(smsBlanks('Hi {#var#}, pay {#numeric#} at {#url#}. {#other#}')).toBe(3);
  expect(smsFill('Hi {#var#}, {#var#}', ['$&', '{#var#}'])).toBe('Hi $&, {#var#}');
  expect(['a'.repeat(160), 'a'.repeat(161), 'a'.repeat(306), 'a'.repeat(307), '€'.repeat(81), '€'.repeat(153), 'न'.repeat(70), 'न'.repeat(71), '😀'.repeat(67)].map(smsParts)).toEqual([1, 2, 2, 3, 2, 3, 1, 2, 3]);
});

it('is off without a key, and refuses half a setup', () => {
  expect([smsSetup({}), smsReportKey({})]).toEqual([null, null]);
  // Sending off, reports on.
  expect([smsSetup({ MSG91_WEBHOOK_KEY: reportKey }), smsReportKey({ MSG91_WEBHOOK_KEY: reportKey })]).toEqual([null, reportKey]);
  expect(() => smsSetup({ MSG91_AUTH_KEY: 'k', MSG91_WEBHOOK_KEY: 'short' })).toThrow();
  expect(() => smsSetup({ MSG91_AUTH_KEY: 'k', MSG91_WEBHOOK_KEY: reportKey, SMS_PRICE_PAISE: '0.5' })).toThrow();
  expect(smsSetup({ MSG91_AUTH_KEY: 'k', MSG91_WEBHOOK_KEY: reportKey })).toEqual(setup);
});

it('lets texts in only once the sender id is ready, and only the operator says so', async () => {
  const add = (w = a, actor = w.ownerId, sender?: string) => as(w, async (tx) => {
    const [s] = await tx.select({ id: smsSenders.id }).from(smsSenders);
    const id = newId();
    await tx.insert(smsTemplates).values({ id, workspaceId: w.workspaceId, senderId: sender ?? s!.id, name: 'Order', kind: 'service', dltId: '1207160000000000001', providerId: 'p1', body: 'Hello {#var#}', blanks: 1 });
    return id;
  }, actor);
  const save = (header: string, seen: string | null = null) => as(a, (tx) => tx.execute(sql`select sms_sender_save(${newId()}::uuid, ${header}, '1201160000000000001', ${seen}, ${seen && '1201160000000000001'}) as ok`));
  await save('ALPHAA');
  expect(await failsWith(add())).toBe('42501');
  const ready = (w: typeof a, header: string, entity = '1201160000000000001') => as(w, async (tx) => ((await tx.execute(sql`select sms_sender_ready(${a.workspaceId}::uuid, ${header}, ${entity}) as ok`)) as unknown as { rows: { ok: boolean }[] }).rows[0]!.ok);
  expect(await ready(b, 'ALPHAA')).toBe(false);
  await pg.query('insert into product_operator (workspace_id) values ($1)', [b.workspaceId]);
  expect(((await as(b, (tx) => tx.execute(sql`select sms_senders_waiting() as w`))) as unknown as { rows: { w: { header: string }[] }[] }).rows[0]!.w).toMatchObject([{ header: 'ALPHAA', workspaceId: a.workspaceId }]);
  expect(await ready(b, 'OTHERS')).toBe(false);
  expect(await ready(b, 'ALPHAA', '1201160000000000002')).toBe(false);
  expect(await ready(b, 'ALPHAA')).toBe(true);
  text = await add();
  // The same again changes nothing; another one takes its texts along.
  await save('ALPHAA');
  expect(await as(a, (tx) => tx.select().from(smsTemplates))).toHaveLength(1);
  const [s] = await all<{ id: string }>('select id from sms_senders');
  expect(await as(b, (tx) => tx.select().from(smsSenders))).toHaveLength(0);
  expect(await failsWith(add(b, b.ownerId, s!.id))).toBe('42501');
  await save('ALPHAB');
  expect(await as(a, (tx) => tx.select().from(smsTemplates))).toHaveLength(1); // not the one they saw
  await save('ALPHAB', 'ALPHAA');
  expect(await as(a, (tx) => tx.select().from(smsTemplates))).toHaveLength(0);
  await ready(b, 'ALPHAB');
  text = await add();
});

it('keeps bad rows and other people out', async () => {
  const viewer = newId();
  await pg.query("insert into users (id, email, name) values ($1, 'v@sms.test', 'V')", [viewer]);
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')", [newId(), a.workspaceId, viewer]);
  const put = (author: string, actor: string) => as(a, (tx) => tx.execute(sql`insert into sms_messages (id, workspace_id, template_id, author_id, phone, body, parts, cost_paise) values (${newId()}, ${a.workspaceId}, ${text}, ${author}, ${ASHA}, 'x', 1, 30)`), actor);
  expect(await failsWith(put(viewer, viewer))).toBe('42501');
  expect(await failsWith(put(viewer, a.ownerId))).toBe('42501');
  expect(await failsWith(queue({ phone: '+14155550100' }))).toBe('23514');
  expect(await failsWith(queue({ w: b }))).toBe('23503');
  await queue();
  expect(((await as(b, (tx) => tx.execute(sql`select id from sms_messages`))) as unknown as { rows: unknown[] }).rows).toHaveLength(0);
  expect(await failsWith(as(a, (tx) => tx.execute(sql`update sms_messages set status = 'delivered'`)))).toBe('42501');
  expect(await failsWith(as(a, (tx) => tx.execute(sql`select sms_claim(1)`)))).toBe('42501');
});

it('refuses what the tables may not hold', async () => {
  const [mine] = (await pg.query<{ sender_id: string }>('select sender_id from sms_templates where id = $1', [text])).rows;
  const people = { contacts: newId(), leads: newId() };
  const [contact, lead] = [newId(), newId()];
  for (const [table, id, w] of [['contacts', people.contacts, b], ['leads', people.leads, b], ['contacts', contact, a], ['leads', lead, a]] as const) {
    await pg.query(`insert into ${table} (id, workspace_id, name) values ($1, $2, 'Asha')`, [id, w.workspaceId]);
  }
  const good = {
    sms_senders: { workspace_id: a.workspaceId, header: 'ALPHAC', entity_id: '1201160000000000009' },
    sms_templates: { workspace_id: a.workspaceId, sender_id: mine!.sender_id, name: 'T', kind: 'service', dlt_id: '1207160000000000099', provider_id: 'p', body: 'Hi', blanks: 0 },
    sms_messages: { workspace_id: a.workspaceId, phone: '+919800000001', body: 'Hi', parts: 1, cost_paise: 30 },
  };
  const put = (table: keyof typeof good, over: object) => {
    const row = { id: newId(), ...good[table], ...over };
    return failsWith(pg.query(`insert into ${table} (${Object.keys(row).join()}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join()})`, Object.values(row)));
  };
  for (const [table, bad] of [
    ['sms_senders', { header: 'Alpha1' }], ['sms_senders', { header: 'ABCDE' }], ['sms_senders', { entity_id: '12' }], ['sms_senders', { entity_id: 'x'.repeat(19) }],
    ['sms_templates', { name: ' ' }], ['sms_templates', { name: 'x'.repeat(101) }], ['sms_templates', { kind: 'other' }], ['sms_templates', { dlt_id: '12' }], ['sms_templates', { provider_id: ' ' }], ['sms_templates', { provider_id: 'x'.repeat(101) }],
    ['sms_templates', { body: ' ' }], ['sms_templates', { body: 'x'.repeat(1001) }], ['sms_templates', { blanks: -1 }], ['sms_templates', { blanks: 21 }],
    ['sms_messages', { phone: '+911234567890' }], ['sms_messages', { body: ' ' }], ['sms_messages', { body: 'x'.repeat(2001) }], ['sms_messages', { params: Array(21).fill('x') }], ['sms_messages', { parts: 0 }], ['sms_messages', { parts: 31 }],
    ['sms_messages', { cost_paise: 0 }], ['sms_messages', { status: 'lost' }], ['sms_messages', { status: 'failed' }], ['sms_messages', { error: 'x' }], ['sms_messages', { status: 'failed', error: ' ' }], ['sms_messages', { status: 'failed', error: 'x'.repeat(301) }],
    ['sms_messages', { request_id: 'x'.repeat(101) }], ['sms_messages', { tries: -1 }], ['sms_messages', { unsure: true }], ['sms_messages', { contact_id: contact, lead_id: lead }],
  ] as const) expect([table, bad, await put(table, bad)]).toEqual([table, bad, '23514']);
  for (const [table, bad] of [['sms_templates', { workspace_id: b.workspaceId }], ['sms_messages', { contact_id: people.contacts }], ['sms_messages', { lead_id: people.leads }], ['sms_messages', { template_id: text, workspace_id: b.workspaceId }]] as const) {
    expect([table, bad, await put(table, bad)]).toEqual([table, bad, '23503']);
  }
});

it('adds a text at the provider', async () => {
  answer = () => new Response(JSON.stringify({ status: 'success', hasError: false, data: { template_id: 'p9' } }));
  const t = { name: 'Order', header: 'ALPHAA', dltId: '1207160000000000001', body: 'Hi {#var#}, order {#var#} नमस्ते' };
  expect(await smsRegister(setup, t, go)).toBe('p9');
  expect(calls[0]).toEqual({ template: 'Hi ##VAR1##, order ##VAR2## नमस्ते', sender_id: 'ALPHAA', template_name: 'Order', dlt_template_id: t.dltId, smsType: 'UNICODE' });
  answer = () => new Response(JSON.stringify({ status: 'fail', hasError: true, errors: ['Bad sender'] }));
  await expect(smsRegister(setup, t, go)).rejects.toThrow(SmsRefused);
  answer = () => new Response(JSON.stringify({ status: 'fail', hasError: true, errors: 'Unauthorized' }), { status: 401 });
  await expect(smsRegister(setup, t, go)).rejects.toThrow(SmsTrouble);
});

it('never sends again what a stopped worker may have sent, and waits when our account is the trouble', async () => {
  const id = await queue();
  const before = await balance();
  await asJobRunner(db, (tx) => tx.execute(sql`select * from sms_claim(1)`));
  await asJobRunner(db, (tx) => tx.execute(sql`select sms_may(${id}::uuid, 1)`));
  await pg.query('update sms_messages set next_at = now()');
  await sendSms(db, setup, go);
  expect(calls).toEqual([]);
  expect(await state(id)).toMatchObject({ status: 'failed', error: expect.stringContaining('do not know') });
  // It may have gone out, so its price is not given back before the provider had time to tell.
  expect(await balance()).toBe(before);
  await pg.exec(`update sms_messages set next_at = now() - interval '4 days' where unsure`);
  await sendSms(db, setup, go);
  await sendSms(db, setup, go);
  expect(await balance()).toBe(before + 30);
  const other = await queue();
  for (const body of ['null', '{"type":"error","message":"Authentication failure"}']) {
    answer = () => new Response(body);
    if (body === 'null') await expect(smsRegister(setup, { name: 'x', header: 'ALPHAA', dltId: '1', body: 'x' }, go)).rejects.toThrow(SmsTrouble);
    else await sendSms(db, setup, go);
  }
  expect(await state(other)).toMatchObject({ status: 'queued', tries: 1 });
  answer = ok;
  await pg.query('update sms_messages set next_at = now()');
  await sendSms(db, setup, go);
  expect((await state(other)).status).toBe('sent');
});

it('ends what may have gone out also while SMS is switched off', async () => {
  const id = await queue();
  await asJobRunner(db, (tx) => tx.execute(sql`select * from sms_claim(1)`));
  await asJobRunner(db, (tx) => tx.execute(sql`select sms_may(${id}::uuid, 1)`));
  await settleSms(db);
  expect((await state(id)).status).toBe('queued'); // still being asked
  await pg.query('update sms_messages set next_at = now()');
  const paid = await balance();
  await settleSms(db);
  expect(await state(id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/do not know/) });
  expect(await balance()).toBe(paid);
  await pg.query("update sms_messages set next_at = now() - interval '4 days' where id = $1", [id]);
  await settleSms(db);
  await settleSms(db);
  expect(await balance()).toBeGreaterThan(paid);
});

it('sends what a worker took but stopped before it asked MSG91', async () => {
  const id = await queue();
  await asJobRunner(db, (tx) => tx.execute(sql`select * from sms_claim(1)`));
  await pg.query('update sms_messages set next_at = now()');
  await sendSms(db, setup, go);
  expect(await state(id)).toMatchObject({ status: 'sent', tries: 2 });
});

it('sends once, and follows the reports', async () => {
  const id = await queue();
  expect(await sendSms(db, setup, go)).toBe(1);
  expect(calls).toEqual([{ template_id: 'p1', short_url: '0', recipients: [{ mobiles: '919800000001', CRQID: id, VAR1: 'Asha' }] }]);
  expect(await state(id)).toMatchObject({ status: 'sent' });
  expect(await sendSms(db, setup, go)).toBe(0);
  const paid = await balance();
  await told(id, 'delivered', '+919800000002');
  expect((await state(id)).status).toBe('sent');
  await told(id, 'delivered');
  await told(id, 'sent');
  await told(id, 'rejected');
  expect((await state(id)).status).toBe('delivered');
  expect(await balance()).toBe(paid);
});

it('pays back what did not go out, once', async () => {
  const before = await balance();
  answer = () => new Response(JSON.stringify({ type: 'error', message: 'Template not found' }));
  const refused = await queue();
  await sendSms(db, setup, go);
  expect(await state(refused)).toMatchObject({ status: 'failed', error: 'MSG91 did not take it: Template not found' });
  answer = ok;
  const rejected = await queue();
  await sendSms(db, setup, go);
  await told(rejected, 'rejected');
  await told(rejected, 'rejected');
  expect((await state(rejected)).status).toBe('failed');
  expect(await balance()).toBe(before);
});

it('tries again while MSG91 is down, but never when it may have gone out', async () => {
  const before = await balance();
  answer = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  const id = await queue();
  for (let n = 1; n <= 5; n++) {
    await sendSms(db, setup, go);
    expect(await state(id)).toMatchObject({ status: n < 5 ? 'queued' : 'failed', tries: n });
    await pg.exec('update sms_messages set next_at = now()');
  }
  expect(await balance()).toBe(before);
  answer = () => { throw new DOMException('Too slow', 'TimeoutError'); };
  const unsure = await queue();
  await sendSms(db, setup, go);
  expect((await state(unsure)).status).toBe('failed');
  // It did go out after all.
  await told(unsure, 'delivered');
  expect(await state(unsure)).toMatchObject({ status: 'delivered', error: null });
  expect(await balance()).toBe(before - 30);
  // This one never left: the provider says so.
  const back = await queue();
  await sendSms(db, setup, go);
  await told(back, 'rejected');
  await told(back, 'rejected');
  expect((await state(back)).status).toBe('failed');
  expect(await balance()).toBe(before - 30);
});

it('stops for people who said STOP, and for a text that was deleted', async () => {
  await queue();
  await sendSms(db, setup, go);
  // Nothing a workspace's own request runs as may say what MSG91 says.
  await expect(withoutTenant(db, (tx) => tx.execute(sql`select sms_stop(${ASHA})`))).rejects.toThrow();
  await asJobRunner(db, (tx) => tx.execute(sql`select sms_stop(${ASHA})`));
  calls.length = 0;
  const id = await queue();
  const gone = await queue({ phone: '+919800000003', template: null });
  await sendSms(db, setup, go);
  expect(calls).toHaveLength(0);
  expect((await state(id)).error).toContain('asked not to');
  expect((await state(gone)).error).toContain('deleted');
  expect(await all('select workspace_id, state, source from channel_consents')).toEqual([{ workspace_id: a.workspaceId, state: 'out', source: 'person' }]);
  await pg.query("update channel_consents set state = 'in', source = 'team'");
  // Nothing more goes out for a workspace that was deleted.
  const closed = await queue();
  await pg.query('update workspaces set deleted_at = now() where id = $1', [a.workspaceId]);
  await sendSms(db, setup, go);
  await pg.query('update workspaces set deleted_at = null where id = $1', [a.workspaceId]);
  expect([calls.length, (await state(closed)).status]).toEqual([0, 'failed']);
  const again = await queue();
  await sendSms(db, setup, go);
  await told(again, 'rejected', ASHA, true);
  expect(await all('select state, source from channel_consents')).toEqual([{ state: 'out', source: 'provider' }]);
});

it('keeps advertising to the daytime', async () => {
  const [r] = await all<{ service: boolean; hour: string; soon: boolean }>(`select sms_time('service') = now() as service, extract(hour from sms_time('promotional') at time zone 'Asia/Kolkata') as hour,
    sms_time('promotional') >= now() and sms_time('promotional') < now() + interval '1 day' as soon`);
  expect(r!.service && r!.soon && Number(r!.hour) >= 10 && Number(r!.hour) < 21).toBe(true);
});

it('believes only what is signed with our key, in the worker, once', async () => {
  const id = await queue();
  await pg.query("update sms_messages set status = 'sent', sent_at = now() where id = $1", [id]);
  const body = Buffer.from(JSON.stringify({ telNum: '919800000001', text: 'STOP' }));
  const keys = { meta: null, msg91: reportKey };
  const outs = async () => (await all("select from channel_consents where channel = 'sms' and state = 'out'")).length;
  // What anyone with the API's login could write down.
  await noteCall(db, 'msg91', body, callProof('another key', body), { stops: [] });
  await pg.query("insert into provider_calls (id, provider, body, proof) values ($1, 'meta', $2, $3)", [newId(), body, callProof(reportKey, body)]);
  await noteCall(db, 'msg91', body, callProof(reportKey, body), { stops: [ASHA] });
  await expect(withoutTenant(db, (tx) => tx.execute(sql`select * from provider_calls`))).rejects.toThrow();
  await expect(withoutTenant(db, (tx) => tx.execute(sql`select provider_done(${newId()}::uuid, 1)`))).rejects.toThrow();
  await expect(readCalls(db, { meta: null, msg91: 'another key too' })).rejects.toThrow('not signed');
  expect(await outs()).toBe(0);
  // It waits for the next try, also when the key had not reached the worker yet.
  expect(await readCalls(db, keys)).toBe(0);
  await pg.exec("update provider_calls set next_at = now() - interval '1 second'");
  await expect(readCalls(db, keys)).rejects.toThrow('not signed');
  expect(await outs()).toBe(1);
  expect(await all('select provider, lease from provider_calls order by provider')).toEqual([{ provider: 'meta', lease: 0 }, { provider: 'msg91', lease: 2 }]);
  // Late alone drops nothing; failed again and again for days does.
  await pg.exec("update provider_calls set next_at = now(), created_at = now() - interval '31 days', lease = case provider when 'msg91' then 8 else 0 end");
  await readCalls(db, keys);
  expect(await all('select provider from provider_calls')).toEqual([{ provider: 'meta' }]);
  await pg.exec('delete from provider_calls');
});

it('sends nothing to someone whose STOP is still to be read', async () => {
  const id = await queue();
  const other = await queue({ phone: '+919800000002' });
  const body = Buffer.from(JSON.stringify({ telNum: '919800000001', text: 'STOP' }));
  const { rows: [m] } = await pg.query<{ lease: number }>("update sms_messages set lease = 7, tries = 1, next_at = now() + interval '5 minutes' where id = $1 returning lease", [id]);
  // It comes in after this one was taken, behind more reports than are read in one go.
  for (let i = 0; i < 25; i++) { const b = Buffer.from(JSON.stringify({ telNum: '919800000003', CRQID: newId(), status: '1' })); await noteCall(db, 'msg91', b, callProof(reportKey, b), { stops: [] }); }
  await noteCall(db, 'msg91', body, callProof(reportKey, body), { stops: [ASHA] });
  const may = async () => (await asJobRunner(db, async (tx) => (await tx.execute(sql`select sms_may(${id}::uuid, ${m!.lease}) as may`)) as unknown as { rows: { may: string }[] })).rows[0]!.may;
  expect(await may()).toBe('wait');
  expect(await state(id)).toMatchObject({ status: 'queued', tries: 0 });
  await readCalls(db, { meta: null, msg91: reportKey });
  expect(await sendSms(db, setup, go)).toBe(1);
  expect([(await state(id)).status, (await state(other)).status]).toEqual(['queued', 'sent']);
  // Taken by a reader, and not done yet, is still to be read.
  await pg.exec("update provider_calls set lease = 1, next_at = now() + interval '2 minutes'");
  expect(await sendSms(db, setup, go)).toBe(0);
  await pg.exec('update provider_calls set next_at = now()');
  await readCalls(db, { meta: null, msg91: reportKey });
  // Someone we never wrote to is not noted as out: this one was waiting only, so it counts all the same.
  await sendSms(db, setup, go);
  expect(await state(id)).toMatchObject({ status: 'failed' });
  expect(calls).toHaveLength(1);
});

it('reads reports only with our key', () => {
  const id = newId();
  const report = (over: object) => { const told = smsReportBody(reportKey, { key: reportKey, telNum: '919800000001', CRQID: id, status: '1', ...over }); expect(String(told)).not.toContain(reportKey); return told && readSmsReport(JSON.parse(String(told))); };
  expect(report({ key: 'x' })).toBeNull();
  expect(smsReportBody(reportKey, null)).toBeNull();
  expect(readSmsReport(null)).toEqual([]);
  expect(report({})).toEqual([{ kind: 'status', id, phone: ASHA, status: 'delivered', error: null, blocked: false }]);
  expect(report({ status: '2', failureReason: 'Absent' })).toMatchObject([{ status: 'failed', error: 'It was not delivered: Absent' }]);
  expect(report({ status: '17' })).toMatchObject([{ status: 'rejected', blocked: true }]);
  expect(report({ status: '99' })).toEqual([]);
  expect(report({ CRQID: '0' })).toEqual([]);
  expect(report({ telNum: '1' })).toEqual([]);
  expect(report({ text: ' stop. please' })).toEqual([{ kind: 'stop', phone: ASHA }]);
  // Nobody tells when it was written, so it could be older than a STOP.
  expect(report({ text: 'Start' })).toEqual([]);
  expect(report({ text: 'Start date please' })).toEqual([]);
  expect(report({ text: 'Stop it now' })).toEqual([{ kind: 'stop', phone: ASHA }]);
  expect(report({ text: 'When do you stop?' })).toEqual([]);
});

it('takes nothing but a plain yes as sent', async () => {
  for (const body of ['{}', '[]', '{"ok":true}', '{"type":"queued"}']) {
    const id = await queue();
    answer = () => new Response(body);
    await sendSms(db, setup, go);
    expect((await pg.query('select status, unsure from sms_messages where id = $1', [id])).rows).toEqual([{ status: 'failed', unsure: true }]);
  }
});
