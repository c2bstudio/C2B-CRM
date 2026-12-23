import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { contacts, whatsappAccounts, whatsappTemplates } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { asJobRunner, withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { sealCredential } from '../src/razorpay.js';
import { storageSetup } from '../src/storage.js';
import { fillTemplate, metaSetup, readWhatsapp, sendWhatsapp, splitWebhook, syncWhatsapp, templateParams, whatsappConnect, whatsappOwner, type WhatsappSetup } from '../src/whatsapp.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0060, against a stand-in Meta.

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
const KEY = Buffer.alloc(32, 3);
const NUMBER = '1000001';
const WABA = '2000001';
const ASHA = '919800000001';
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2], actorId = w.ownerId) => withTenant(db, { workspaceId: w.workspaceId, actorId }, fn);
const all = async <T = Record<string, unknown>>(q: string, p: unknown[] = []) => (await pg.query<T>(q, p)).rows;
const json = (status: number, body: object) => new Response(JSON.stringify(body), { status });
const no = (code: number, message = 'No') => json(400, { error: { code, message } });

let trouble: 'silent' | number | null = null;
let quality = 'GREEN';
const OK = Buffer.from('OggS voice');
const calls: { method: string; path: string; body: Record<string, unknown> | FormData | null }[] = [];
const bucket = new Map<string, Buffer>();
const remote = [
  { id: '11', name: 'order_ready', language: 'en', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hello {{1}}, order {{2}} is ready.' }, { type: 'FOOTER', text: 'Alpha' }] },
  { id: '12', name: 'with_picture', language: 'en_US', category: 'MARKETING', status: 'APPROVED', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Look' }] },
];
const go = (async (input: string | URL, init: RequestInit = {}) => {
  const url = new URL(input);
  if (url.host === 's3.test') {
    const key = url.pathname.replace('/crm-files/', '');
    if (init.method === 'PUT') { bucket.set(key, Buffer.from(init.body as Uint8Array)); return new Response(null); }
    return bucket.has(key) ? new Response(new Uint8Array(bucket.get(key)!)) : new Response(null, { status: 404 });
  }
  if (url.host === 'lookaside.fbsbx.com') return new Response(new Uint8Array(OK));
  if (url.host !== 'graph.facebook.com') throw new Error(`Asked ${url.host}`);
  const path = url.pathname.replace('/v27.0/', '');
  const body = init.body instanceof FormData ? init.body : init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null;
  calls.push({ method: init.method!, path, body });
  if (path === 'oauth/access_token') return (body as { code: string }).code === 'good' ? json(200, { access_token: 'tok' }) : no(100);
  if (trouble === 'silent') throw new TypeError('fetch failed');
  if (trouble) return no(trouble);
  if (path === `${WABA}/phone_numbers`) return json(200, { data: [{ id: NUMBER, display_phone_number: '+91 98765 43210', verified_name: 'Alpha Studio' }] });
  if (path === NUMBER) return json(200, { id: NUMBER, display_phone_number: '+91 98765 43210', verified_name: 'Alpha Studio', quality_rating: quality });
  if (path === `${WABA}/message_templates`) return json(200, { data: remote });
  if (path === `${NUMBER}/messages`) return json(200, { messages: [{ id: `out${calls.length}` }] });
  if (path === `${NUMBER}/media`) return json(200, { id: '555' });
  if (path === '777') return json(200, { url: 'https://lookaside.fbsbx.com/x', file_size: OK.length });
  if (path === '778') return json(200, { url: 'https://evil.test/x', file_size: 5 });
  return json(200, { success: true });
}) as typeof fetch;
const setup: WhatsappSetup = { key: KEY, go, storage: storageSetup({ S3_BUCKET: 'crm-files', S3_ENDPOINT: 'https://s3.test', S3_ACCESS_KEY_ID: 'AK', S3_SECRET_ACCESS_KEY: 'shh' }) };

const hook = (value: object) => ({ object: 'whatsapp_business_account', entry: [{ id: WABA, changes: [{ field: 'messages', value: { metadata: { phone_number_id: NUMBER }, contacts: [{ wa_id: ASHA, profile: { name: 'Asha R' } }], ...value } }] }] });
const told = async (body: object) => {
  const { events, wabas } = splitWebhook(body);
  await withoutTenant(db, (tx) => tx.execute(sql`select whatsapp_received(${JSON.stringify(events)}::jsonb, ${`{${wabas.join(',')}}`}::text[])`));
};
const read = async () => { await pg.query("update channel_events set next_at = now() - interval '1 second'"); return readWhatsapp(db, setup); };
let n = 0;
const wrote = async (over: object, from = ASHA) => { const id = `in${++n}`; await told(hook({ messages: [{ id, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', ...over }] })); await read(); return id; };
const status = async (id: string, s: string, over: object = {}) => { await told(hook({ statuses: [{ id, status: s, ...over }] })); await read(); };
const conv = async () => (await all<{ id: string; answer_until: Date | null; status: string; contact_id: string | null; preview: string }>('select * from conversations where phone = $1', [`+${ASHA}`]))[0]!;
const answer = async (body: string, over: { files?: string[]; template?: object } = {}) => {
  const id = newId();
  const { id: to } = await conv(); // before the transaction: there is one connection
  await as(a, (tx) => tx.execute(sql`insert into messages (id, workspace_id, conversation_id, direction, author_id, body, delivery, file_ids, template)
    values (${id}, ${a.workspaceId}, ${to}, 'out', ${a.ownerId}, ${body}, 'queued', ${`{${(over.files ?? []).join(',')}}`}::uuid[], ${over.template ? JSON.stringify(over.template) : null}::jsonb)`));
  return id;
};
const send = async () => { await pg.query("update messages set next_at = now() - interval '1 second' where delivery = 'queued'"); return sendWhatsapp(db, setup); };
const message = async (id: string) => (await all<{ delivery: string; error: string | null; external_id: string | null }>('select delivery, error, external_id from messages where id = $1', [id]))[0]!;
const account = newId();
const connect = (w = a, over: { id?: string; number?: string; actor?: string } = {}) => as(w, async (tx) => {
  const id = over.id ?? account;
  const { rows } = (await tx.execute(sql`select whatsapp_connect(${id}::uuid, ${WABA}, ${over.number ?? NUMBER}, '+919876543210', 'Alpha Studio', ${sealCredential(KEY, whatsappOwner(id), JSON.stringify({ token: 'tok', pin: '123456' }))}) as ok`)) as unknown as { rows: { ok: boolean }[] };
  return rows[0]!.ok;
}, over.actor ?? w.ownerId);
const viewer = newId();

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  await pg.query('insert into users (id, email, name) values ($1, $2, $3)', [viewer, 'viewer@alpha.test', 'V']);
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values (gen_random_uuid(), $1, $2, 'viewer')", [a.workspaceId, viewer]);
  await as(a, (tx) => tx.insert(contacts).values({ id: newId(), workspaceId: a.workspaceId, name: 'Asha', phone: `+${ASHA}` }));
});
beforeEach(() => { trouble = null; });

it('connects a number only with a code and ids that belong together', async () => {
  expect(metaSetup({})).toBeNull();
  expect(() => metaSetup({ META_APP_ID: '1' })).toThrow('META_APP_SECRET');
  const meta = metaSetup({ META_APP_ID: '1', META_APP_SECRET: 's', WHATSAPP_CONFIG_ID: 'c', WHATSAPP_VERIFY_TOKEN: 'v' })!;
  expect(await whatsappConnect(meta, 'bad', WABA, NUMBER, go)).toBeNull();
  expect(await whatsappConnect(meta, 'good', WABA, '9999999', go)).toBeNull();
  expect(calls.some((c) => c.path.endsWith('/register'))).toBe(false);
  expect(await whatsappConnect(meta, 'good', WABA, NUMBER, go)).toMatchObject({ token: 'tok', phone: '+919876543210', name: 'Alpha Studio', pin: expect.stringMatching(/^\d{6}$/) });
  expect(calls.map((c) => c.path)).toEqual(expect.arrayContaining([`${WABA}/subscribed_apps`, `${NUMBER}/register`]));

  // Connected again: Meta wants the old PIN, so a new one is set first.
  let pinSet = '';
  const again = (async (input: string | URL, init: RequestInit = {}) => {
    const path = new URL(input).pathname.replace('/v27.0/', '');
    const pin = init.body ? (JSON.parse(init.body as string) as { pin?: string }).pin : undefined;
    if (path === `${NUMBER}/register` && pin !== pinSet) return no(133005);
    if (path === NUMBER && pin) pinSet = pin;
    return go(input, init);
  }) as typeof fetch;
  expect((await whatsappConnect(meta, 'good', WABA, NUMBER, again))?.pin).toBe(pinSet);

  expect(await connect(a, { actor: viewer })).toBe(false);
  expect(await connect()).toBe(true);
  expect(await connect(a, { id: newId() })).toBe(false); // one a workspace
  await expect(connect(b, { id: newId() })).rejects.toThrow(); // and one workspace a number
  expect(await as(b, (tx) => tx.select({ id: whatsappAccounts.id }).from(whatsappAccounts))).toEqual([]);
  await expect(as(a, (tx) => tx.execute(sql`select secret from whatsapp_accounts`))).rejects.toThrow();
  const secret = async (actor: string) => (await as(a, (tx) => tx.execute(sql`select whatsapp_secret() as s`), actor) as unknown as { rows: { s: unknown }[] }).rows[0]!.s;
  expect(await secret(a.ownerId)).not.toBeNull();
  expect(await secret(viewer)).toBeNull();
});

it('keeps the templates as Meta has them, and warns when one is turned down or the quality drops', async () => {
  expect(templateParams('{{2}} {{1}} {{ 2 }}')).toEqual(['1', '2']);
  expect(templateParams('{{who}} {{what}}')).toEqual(['who', 'what']);
  expect(fillTemplate('Hi {{1}}, {{2}}', [{ name: '1', text: '{{2}}' }, { name: '2', text: 'x' }])).toBe('Hi {{2}}, x');
  const sync = async () => { await pg.query("update whatsapp_accounts set sync_next_at = now() - interval '1 second'"); return syncWhatsapp(db, setup); };
  expect(await sync()).toBe(1);
  expect(await all('select name, status, usable, params, footer from whatsapp_templates order by name')).toEqual([
    { name: 'order_ready', status: 'approved', usable: true, params: ['1', '2'], footer: 'Alpha' }, { name: 'with_picture', status: 'approved', usable: false, params: [], footer: null },
  ]);
  const alerts = () => all("select user_id from notifications where kind = 'whatsapp_alert' and read_at is null");
  expect(await alerts()).toHaveLength(0);
  Object.assign(remote[1]!, { status: 'REJECTED', rejected_reason: 'INVALID_FORMAT' });
  await sync();
  expect(await all("select status, reason from whatsapp_templates where name = 'with_picture'")).toEqual([{ status: 'rejected', reason: 'invalid format' }]);
  expect(await alerts()).toEqual([{ user_id: a.ownerId }]);
  quality = 'YELLOW';
  await sync(); // one unread notice is enough
  expect(await alerts()).toHaveLength(1);
  await pg.query('update notifications set read_at = now()');
  await sync();
  expect(await alerts()).toHaveLength(0);
  quality = 'RED';
  await sync();
  expect(await alerts()).toHaveLength(1);
  // Gone at Meta: gone here, unless it was made a moment ago.
  remote.pop();
  await sync();
  expect(await all('select 1 from whatsapp_templates')).toHaveLength(2);
  await pg.query("update whatsapp_templates set created_at = now() - interval '1 hour'");
  await sync();
  expect(await all('select 1 from whatsapp_templates')).toHaveLength(1);
  expect(await as(b, (tx) => tx.select().from(whatsappTemplates))).toEqual([]);
  // A change Meta tells us of is looked at soon.
  await told({ entry: [{ id: WABA, changes: [{ field: 'message_template_status_update', value: {} }] }] });
  expect(await all("select 1 from whatsapp_accounts where sync_next_at < now() + interval '1 minute'")).toHaveLength(1);
});

it('saves what comes in once, with its file, for the person it is from', async () => {
  const id = await wrote({ text: { body: 'Hello there' } });
  expect(await conv()).toMatchObject({ status: 'open', preview: 'Hello there', contact_id: expect.any(String) });
  expect((await conv()).id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab]/); // v7: people make a lead with it
  expect((await conv()).answer_until!.getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
  await told(hook({ messages: [{ id, from: ASHA, timestamp: '1', type: 'text', text: { body: 'Hello there' } }] })); // replayed
  await read();
  expect(await all("select 1 from messages where external_id = $1", [`wa:${id}`])).toHaveLength(1);

  const voice = await wrote({ type: 'audio', audio: { id: '777', mime_type: 'audio/ogg; codecs=opus' } });
  const [m] = await all<{ body: string; file_ids: string[] }>('select body, file_ids from messages where external_id = $1', [`wa:${voice}`]);
  expect(m!.body).toBe('Voice message');
  expect(await all('select name, content_type, status from files where id = $1', [m!.file_ids[0]])).toEqual([{ name: 'voice-message.ogg', content_type: 'audio/ogg', status: 'checking' }]);
  // An address that is not Meta's is never asked.
  const odd = await wrote({ type: 'image', image: { id: '778', mime_type: 'image/jpeg', caption: 'Look' } });
  expect((await all<{ body: string }>('select body from messages where external_id = $1', [`wa:${odd}`]))[0]!.body).toContain('Not kept: photo.jpg');
  await wrote({ type: 'location', location: { latitude: 12.9, longitude: 77.5, name: 'Office' } });
  expect((await conv()).preview).toContain('Location: Office');
  await wrote({ text: { body: 'New here' } }, '14155550100');
  expect(await all("select name, contact_id from conversations where phone = '+14155550100'")).toEqual([{ name: null, contact_id: null }]);
  // Three in the same second, told at once, stay in order; also STOP and then START.
  const second = String(Math.floor(Date.now() / 1000));
  await told(hook({ messages: ['stop', 'start', 'Ready?'].map((body, i) => ({ id: `row${i}`, from: '14155550100', timestamp: second, type: 'text', text: { body } })) }));
  await read();
  expect((await all<{ body: string }>("select body from messages where external_id like 'wa:row%' order by created_at, id")).map((m) => m.body)).toEqual(['stop', 'start', 'Ready?']);
  expect(await all('select state from channel_consents')).toEqual([{ state: 'in' }]);
  await pg.query('delete from channel_consents');
  await wrote({ text: { body: 'x' } }, 'not a number');
  expect(await all('select 1 from channel_events')).toHaveLength(0);
  expect(await as(b, (tx) => tx.execute(sql`select 1 from conversations`)) as unknown as { rows: unknown[] }).toMatchObject({ rows: [] });
});

it('answers in order, and follows how far each got', async () => {
  const [one, two] = [await answer('First'), await answer('Second')];
  await send();
  expect([(await message(one)).delivery, (await message(two)).delivery]).toEqual(['sent', 'queued']);
  await send();
  expect(calls.at(-1)!.body).toMatchObject({ to: ASHA, type: 'text', text: { body: 'Second' }, biz_opaque_callback_data: two });
  const id = (await message(one)).external_id!.slice(3);
  await status(id, 'read');
  await status(id, 'delivered'); // late news changes nothing
  expect((await message(one)).delivery).toBe('read');
  const second = (await message(two)).external_id!.slice(3);
  await status(second, 'failed', { errors: [{ code: 131026, title: 'Undeliverable' }] });
  expect(await message(two)).toMatchObject({ delivery: 'failed', error: expect.stringContaining('not on WhatsApp') });

  // No answer from Meta: not sent twice, and put right by Meta's own news.
  trouble = 'silent';
  const lost = await answer('Lost?');
  await send();
  expect(await message(lost)).toMatchObject({ delivery: 'failed', error: expect.stringContaining('do not know') });
  trouble = null;
  await status('late1', 'delivered', { biz_opaque_callback_data: lost });
  expect(await message(lost)).toMatchObject({ delivery: 'delivered', error: null, external_id: 'wa:late1' });
  // Too much at once is tried again.
  trouble = 130429;
  const busy = await answer('Busy');
  await send();
  expect((await message(busy)).delivery).toBe('queued');
  trouble = null;
  await send();
  expect((await message(busy)).delivery).toBe('sent');
  // One nobody knows is given up on.
  await status('unknown', 'sent');
  expect(await all('select 1 from channel_events')).toHaveLength(1);
  await read();
  expect(await all('select 1 from channel_events')).toHaveLength(0);
});

it('sends a file with its words', async () => {
  const file = newId();
  await pg.query("insert into files (id, workspace_id, conversation_id, name, content_type, size_bytes, status) values ($1, $2, $3, 'a.pdf', 'application/pdf', 4, 'ready')", [file, a.workspaceId, (await conv()).id]);
  bucket.set(`files/${a.workspaceId}/${file}`, Buffer.from('%PDF'));
  await answer('The plan', { files: [file] });
  await send();
  expect(calls.at(-1)!.body).toMatchObject({ type: 'document', document: { id: '555', caption: 'The plan', filename: 'a.pdf' } });
  expect((calls.at(-2)!.body as FormData).get('type')).toBe('application/pdf');
});

it('sends only templates after 24 hours, and nothing after STOP', async () => {
  await pg.query("update conversations set answer_until = now() - interval '1 minute'");
  const late = await answer('Too late');
  await send();
  expect(await message(late)).toMatchObject({ delivery: 'failed', error: expect.stringContaining('24 hours') });
  const template = { name: 'order_ready', language: 'en', params: [{ name: '1', text: 'Asha' }, { name: '2', text: '42' }] };
  const ok = await answer('Hello Asha, order 42 is ready.', { template });
  await send();
  expect((await message(ok)).delivery).toBe('sent');
  expect(calls.at(-1)!.body).toMatchObject({ type: 'template', template: { name: 'order_ready', language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Asha' }, { type: 'text', text: '42' }] }] } });

  await wrote({ text: { body: ' Stop. ' } });
  expect((await conv()).answer_until).toBeNull();
  expect(await all('select phone, state, source from channel_consents')).toEqual([{ phone: `+${ASHA}`, state: 'out', source: 'person' }]);
  const stopped = await answer('Again', { template });
  await send();
  expect(await message(stopped)).toMatchObject({ delivery: 'failed', error: expect.stringContaining('asked not to') });
  await wrote({ text: { body: 'START' } });
  expect(await all('select state from channel_consents')).toEqual([{ state: 'in' }]);
  // Meta says they opted out of marketing.
  const market = await answer('Offer', { template });
  await send();
  await status((await message(market)).external_id!.slice(3), 'failed', { errors: [{ code: 131050 }] });
  expect(await all('select state, source from channel_consents')).toEqual([{ state: 'out', source: 'provider' }]);
});

it('lets the team note consent, within its own workspace', async () => {
  const note = (w: typeof a, actor: string, source = 'team') => as(w, (tx) => tx.execute(sql`insert into channel_consents (id, workspace_id, channel, phone, state, source, noted_by) values (${newId()}, ${w.workspaceId}, 'whatsapp', '+14155550100', 'in', ${source}, ${actor})`), actor);
  await expect(note(a, viewer)).rejects.toThrow();
  await expect(note(a, a.ownerId, 'person')).rejects.toThrow();
  await note(a, a.ownerId);
  await note(b, b.ownerId);
  await expect(note(a, a.ownerId)).rejects.toThrow();
  await expect(pg.query("insert into channel_consents (id, workspace_id, channel, phone, state, source) values ($1, $2, 'fax', '+14155550101', 'in', 'team')", [newId(), a.workspaceId])).rejects.toThrow('channel_check');
  await expect(pg.query("insert into conversations (id, workspace_id, channel) values ($1, $2, 'whatsapp')", [newId(), a.workspaceId])).rejects.toThrow('ck_conversations_whatsapp');
});

it('stops when Meta no longer lets us in, and starts over with another number', async () => {
  await wrote({ text: { body: 'Hi' } });
  await pg.query('update notifications set read_at = now()');
  trouble = 190;
  const waiting = await answer('Waits');
  await send();
  expect(await all('select broken from whatsapp_accounts')).toEqual([{ broken: true }]);
  expect(await all("select 1 from notifications where kind = 'whatsapp_alert' and read_at is null")).toHaveLength(1);
  expect(await send()).toBe(0);
  trouble = null;
  await connect();
  // A late refusal of the old token does not touch the new one, and another workspace cannot take the account over by its id.
  await asJobRunner(db, (tx) => tx.execute(sql`select whatsapp_refused(${account}::uuid, ${Buffer.alloc(40)})`));
  expect(await connect(b, { id: account, number: '1000077' })).toBe(false);
  expect(await all('select broken, number_id from whatsapp_accounts')).toEqual([{ broken: false, number_id: NUMBER }]);
  await send();
  expect((await message(waiting)).delivery).toBe('sent');
  await connect(a, { number: '1000009' });
  expect((await conv()).answer_until).toBeNull();
  expect(await as(a, (tx) => tx.delete(whatsappAccounts).returning({ id: whatsappAccounts.id }), viewer)).toEqual([]);
  expect(await as(a, (tx) => tx.delete(whatsappAccounts).returning({ id: whatsappAccounts.id }))).toHaveLength(1);
  expect(await all('select 1 from whatsapp_templates')).toHaveLength(0);
});

it('keeps the words of a picture that came while no number could be used, and does not send twice after an unreadable yes', async () => {
  await connect();
  await wrote({ text: { body: 'Hi again' } });
  const garbled = await answer('Once only');
  await pg.query("update messages set next_at = now() - interval '1 second' where delivery = 'queued'");
  await sendWhatsapp(db, { ...setup, go: (async () => new Response('<html>')) as unknown as typeof fetch });
  expect(await message(garbled)).toMatchObject({ delivery: 'failed', error: expect.stringContaining('do not know whether') });
  await pg.query('update whatsapp_accounts set broken = true');
  await wrote({ type: 'image', text: undefined, image: { id: '777', mime_type: 'image/jpeg', caption: 'Our shop' } });
  expect((await conv()).preview).toBe('Our shop [Not kept: Photo]');
});
