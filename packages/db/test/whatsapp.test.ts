import { Disconnected } from '../src/connected.js';
import { keepFiles } from '../src/mail.js';
import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { contacts, whatsappAccounts, whatsappTemplates } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { asJobRunner, withTenant, type Db } from '../src/tenant.js';
import { sealCredential } from '../src/razorpay.js';
import { storageSetup } from '../src/storage.js';
import { asProvider, keepable, noteProviderSecrets } from '../src/provider-token.js';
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
  const { events, wabas } = splitWebhook(JSON.parse(JSON.stringify(body), keepable));
  await asProvider(db, 'app-secret', (tx, token) => tx.execute(sql`select whatsapp_received(${token}, ${JSON.stringify(events)}::jsonb, ${`{${wabas.join(',')}}`}::text[])`));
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
const connect = (w = a, over: { id?: string; number?: string; actor?: string; was?: string | null } = {}) => as(w, async (tx) => {
  const id = over.id ?? account;
  const { rows } = (await tx.execute(sql`select whatsapp_connect(${id}::uuid, ${WABA}, ${over.number ?? NUMBER}, '+919876543210', 'Alpha Studio', ${sealCredential(KEY, whatsappOwner(id), JSON.stringify({ token: 'tok', pin: '123456' }))}, ${over.was !== undefined ? over.was : sql`(select number_id from whatsapp_accounts)`}) as ok`)) as unknown as { rows: { ok: boolean }[] };
  return rows[0]!.ok;
}, over.actor ?? w.ownerId);
const viewer = newId();

beforeAll(async () => {
  ({ db, pg } = await testDb());
  await noteProviderSecrets(db, { meta: ['app-secret'], msg91: [] });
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
  const free = async () => true;
  expect(await whatsappConnect(meta, 'bad', WABA, NUMBER, free, go)).toBeNull();
  expect(await whatsappConnect(meta, 'good', WABA, '9999999', free, go)).toBeNull();
  expect(calls.some((c) => c.path.endsWith('/register'))).toBe(false);
  expect(await whatsappConnect(meta, 'good', WABA, NUMBER, free, go)).toMatchObject({ token: 'tok', phone: '+919876543210', name: 'Alpha Studio', pin: expect.stringMatching(/^\d{6}$/) });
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
  expect(((await whatsappConnect(meta, 'good', WABA, NUMBER, free, again)) as { pin: string }).pin).toBe(pinSet);
  // Someone else is at that account: nothing is changed there, and no one is asked before the ids are known to be theirs.
  const before = calls.length;
  let asked = 0;
  const taken = async () => { asked++; return false; };
  expect([await whatsappConnect(meta, 'good', WABA, '9999999', taken, go), asked]).toEqual([null, 0]);
  expect(await whatsappConnect(meta, 'good', WABA, NUMBER, taken, go)).toBe('busy');
  expect(calls.slice(before).some((c) => c.path.endsWith('/subscribed_apps') || c.path.endsWith('/register'))).toBe(false);

  expect(await connect(a, { actor: viewer })).toBe(false);
  expect(await connect()).toBe(true);
  expect(await connect(a, { id: newId() })).toBe(false); // one a workspace
  expect(await connect(a, { number: '1000002', was: null })).toBe(false); // someone connected one meanwhile
  expect(await connect(a, { was: null })).toBe(true); // the same one again: the answer was lost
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
  const asked = calls.length;
  expect(await sync()).toBe(1);
  expect(calls.slice(asked).map((c) => c.path)).toContain(`${WABA}/subscribed_apps`);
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
  // Three in the same second, told at once, stay in order. Nobody can tell whether the START and the last one came after the STOP, so they do not take it back.
  const second = String(Math.floor(Date.now() / 1000));
  await told(hook({ messages: ['stop', 'start', 'Ready?'].map((body, i) => ({ id: `row${i}`, from: '14155550100', timestamp: second, type: 'text', text: { body } })) }));
  await read();
  expect((await all<{ body: string }>("select body from messages where external_id like 'wa:row%' order by created_at, id")).map((m) => m.body)).toEqual(['stop', 'start', 'Ready?']);
  expect(await all('select state from channel_consents')).toEqual([{ state: 'out' }]);
  const theirs = () => all("select answer_until is null as closed from conversations where phone = '+14155550100'");
  expect(await theirs()).toEqual([{ closed: true }]);
  // A second later it is clear.
  await pg.query("update channel_consents set said_at = said_at - interval '1 second'");
  for (const [i, body] of ['Hello again', 'start'].entries()) {
    await told(hook({ messages: [{ id: `later${i}`, from: '14155550100', timestamp: second, type: 'text', text: { body } }] }));
    await read();
    expect([await theirs(), await all('select state from channel_consents')]).toEqual([[{ closed: false }], [{ state: i ? 'in' : 'out' }]]);
  }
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
  expect(calls.at(-1)!.body).toMatchObject({ to: ASHA, type: 'text', text: { body: 'Second' }, biz_opaque_callback_data: `${two}:1` });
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
  await status('late0', 'delivered', { biz_opaque_callback_data: `${lost}:0` }); // of another try
  expect((await message(lost)).delivery).toBe('failed');
  await status('late1', 'delivered', { biz_opaque_callback_data: `${lost}:1` });
  expect(await message(lost)).toMatchObject({ delivery: 'delivered', error: null, external_id: 'wa:late1' });
  // Nor when the worker itself was lost on the way.
  const cut = await answer('Cut off');
  await pg.query('update messages set sending = true where id = $1', [cut]);
  expect(await send()).toBe(0);
  expect(await message(cut)).toMatchObject({ delivery: 'failed', error: expect.stringContaining('do not know') });
  // Too much at once is tried again.
  trouble = 130429;
  const busy = await answer('Busy');
  await send();
  expect((await message(busy)).delivery).toBe('queued');
  trouble = null;
  await send();
  expect((await message(busy)).delivery).toBe('sent');
  // One nobody knows is not kept. One of a try we do not know is looked at twice, then given up on.
  await status('unknown', 'sent');
  expect(await all('select 1 from channel_events')).toHaveLength(0);
  await status('unknown', 'sent', { biz_opaque_callback_data: `${busy}:99` });
  expect(await all('select 1 from channel_events')).toHaveLength(1);
  await read();
  expect(await all('select 1 from channel_events')).toHaveLength(0);
});

it('sends a file with its words', async () => {
  const file = newId();
  await pg.query("insert into files (id, workspace_id, conversation_id, name, content_type, size_bytes, status) values ($1, $2, $3, 'a.pdf', 'application/pdf', 4, 'ready')", [file, a.workspaceId, (await conv()).id]);
  bucket.set(`files/${a.workspaceId}/${file}-0`, Buffer.from('%PDF'));
  await answer('The plan', { files: [file] });
  await send();
  expect(calls.at(-1)!.body).toMatchObject({ type: 'document', document: { id: '555', caption: 'The plan', filename: 'a.pdf' } });
  expect((calls.at(-2)!.body as FormData).get('type')).toBe('application/pdf');
});

it('looks once more right before sending, as loading a file takes a while', async () => {
  const file = newId();
  await pg.query("insert into files (id, workspace_id, conversation_id, name, content_type, size_bytes, status) values ($1, $2, $3, 'b.pdf', 'application/pdf', 4, 'ready')", [file, a.workspaceId, (await conv()).id]);
  bucket.set(`files/${a.workspaceId}/${file}-0`, Buffer.from('%PDF'));
  const id = await answer('On its way', { files: [file] });
  const own = setup.go!;
  const texts = () => calls.filter((c) => (c.body as { to?: string } | undefined)?.to).length;
  const before = texts();
  const during = async (change: string) => {
    setup.go = (async (input: string | URL, init?: RequestInit) => { if (String(input).startsWith('https://s3.test')) await pg.query(change); return own(input, init); }) as typeof fetch;
    try { await send(); } finally { setup.go = own; }
  };
  await during('update whatsapp_accounts set broken = true');
  expect([texts(), await message(id)]).toEqual([before, expect.objectContaining({ delivery: 'queued' })]);
  await pg.query('update whatsapp_accounts set broken = false');
  // Their day to be answered ends meanwhile: the next look says so.
  const { id: chat } = await conv();
  const { rows: [had] } = await pg.query<{ u: string }>('select answer_until::text as u from conversations where id = $1', [chat]);
  await during("update conversations set answer_until = now() - interval '1 second' where channel = 'whatsapp'");
  await send();
  expect([texts(), await message(id)]).toEqual([before, expect.objectContaining({ delivery: 'failed', error: expect.stringMatching(/24 hours/) })]);
  await pg.query('update conversations set answer_until = $2 where id = $1', [chat, had!.u]);
  // Another number meanwhile: it was not written to go from that one.
  const moved = await answer('From the old number', { files: [file] });
  await during("update whatsapp_accounts set number_id = '7777777'");
  await pg.query('update whatsapp_accounts set number_id = $1', [NUMBER]);
  await send();
  expect([texts(), await message(moved)]).toEqual([before, expect.objectContaining({ delivery: 'failed', error: 'Another number was connected before this was sent.' })]);
  // The same number connected again meanwhile: not one more request with the old token, and it goes with the new one.
  const { rows: [old] } = await pg.query<{ s: string }>("select encode(secret, 'hex') as s from whatsapp_accounts");
  const again = await answer('With the new token', { files: [file] });
  const uploads = () => calls.filter((c) => c.path.endsWith('/media')).length;
  const up = uploads();
  await during("update whatsapp_accounts set secret = decode(repeat('ab', 60), 'hex')");
  expect([texts(), uploads(), await message(again)]).toEqual([before, up, expect.objectContaining({ delivery: 'queued' })]);
  expect(await all('select tries, sending from messages where id = $1', [again])).toEqual([{ tries: 0, sending: false }]);
  await pg.query("update whatsapp_accounts set secret = decode($1, 'hex')", [old!.s]);
  await send();
  expect([texts(), (await message(again)).delivery]).toEqual([before + 1, 'sent']);
  // The same while Meta has it already: its answer counts, and it does not go twice.
  const slow = await answer('Out with the old token');
  const sent = texts();
  setup.go = (async (input: string | URL, init?: RequestInit) => {
    if (!String(input).endsWith('/messages')) return own(input, init);
    const got = await own(input, init);
    await pg.query("update whatsapp_accounts set secret = decode(repeat('ab', 60), 'hex')");
    await new Promise((r) => setTimeout(r, 2600)); // longer than between two looks
    if (init?.signal?.aborted) throw new Error('cut off');
    return got;
  }) as typeof fetch;
  try { await send(); } finally { setup.go = own; }
  await pg.query("update whatsapp_accounts set secret = decode($1, 'hex')", [old!.s]);
  await send();
  expect([texts(), (await message(slow)).delivery]).toEqual([sent + 1, 'sent']);
  // While Meta has it, disconnecting can see that.
  const seen: number[] = [];
  const out = async () => (await pg.query('select 1 from account_calls')).rows.length;
  setup.go = (async (input: string | URL, init?: RequestInit) => { if (String(input).endsWith('/messages')) seen.push(await out()); return own(input, init); }) as typeof fetch;
  await answer('Out right now');
  try { await send(); } finally { setup.go = own; }
  expect([seen, await out()]).toEqual([[1], 0]);
});

it('stops reading with a number that was disconnected or connected again', async () => {
  const { rows: [had] } = await pg.query<{ id: string; workspace_id: string; secret: Uint8Array }>('select id, workspace_id, secret from whatsapp_accounts');
  const [one, two] = [newId(), newId()];
  const asking = async (claim: string, secret = had!.secret) => (await pg.query<{ ok: boolean }>('select whatsapp_asking($1, $2, $3) as ok', [had!.id, secret, claim])).rows[0]!.ok;
  const out = async () => (await pg.query<{ claim: string }>('select claim from account_calls order by created_at')).rows.map((r) => r.claim);
  expect([await asking(one), await asking(one), await asking(two), await out()]).toEqual([true, true, true, [one, two]]);
  await pg.query('select whatsapp_asked($1, $2)', [had!.id, one]);
  expect(await out()).toEqual([two]);
  await pg.query('select whatsapp_asked($1, $2)', [had!.id, two]);
  expect(await asking(one, new Uint8Array(40))).toBe(false);
  // Gone between two of its requests: no other is made, and that is no fault to report.
  const asked: string[] = [];
  const own = setup.go!;
  setup.go = (async (input: string | URL, init?: RequestInit) => {
    asked.push(String(input));
    await pg.query('update whatsapp_accounts set broken = true');
    return own(input, init);
  }) as typeof fetch;
  await pg.query('update whatsapp_accounts set sync_next_at = now()');
  try { await syncWhatsapp(db, setup); } finally { setup.go = own; }
  await pg.query('update whatsapp_accounts set broken = false');
  expect([asked.length, await out()]).toEqual([1, []]);
});

it('stops storing a file once its account is gone', async () => {
  let put = 0;
  const storing = { storage: setup.storage, go: ((_: URL, init: RequestInit) => new Promise((_done, stop) => { put++; init.signal!.addEventListener('abort', () => stop(new Error('cut off'))); })) as unknown as typeof fetch };
  const file = [{ name: 'a.pdf', size: 3, read: async () => Buffer.from('abc') }];
  await expect(keepFiles(storing, a.workspaceId, 'gone', file, async () => false)).rejects.toThrow(Disconnected);
  expect(put).toBe(0);
  let asked = 0;
  await expect(keepFiles(storing, a.workspaceId, 'going', file, async () => ++asked < 2)).rejects.toThrow('cut off');
  expect([put, asked]).toEqual([1, 2]);
  // Asking never waits long for a lock, or the request would hang on it.
  const { rows } = await pg.query<{ proname: string }>("select proname from pg_proc where proname ~ '^(calendar(_due)?|mail_(read|out)|whatsapp_out)_still$|^whatsapp_asking$' and not 'lock_timeout=5s' = any (proconfig)");
  expect(rows).toEqual([]);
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
  // Written before the STOP and read after it: the answer window stays shut, and an old START is no consent.
  const before = String(Math.floor(Date.now() / 1000) - 600);
  for (const [i, body] of ['Before that', 'START'].entries()) {
    await told(hook({ messages: [{ id: `old${i}`, from: ASHA, timestamp: before, type: 'text', text: { body } }] }));
    await read();
  }
  expect((await conv()).answer_until).toBeNull();
  expect(await all('select state from channel_consents')).toEqual([{ state: 'out' }]);
  // They write again: that can be answered by hand, and nothing else goes.
  await pg.query("update channel_consents set said_at = said_at - interval '2 seconds'");
  await wrote({ text: { body: 'Is my order ready?' } });
  const reply = await answer('Yes, it is.');
  await send();
  expect((await message(reply)).delivery).toBe('sent');
  // The team notes a no: from then on not even an answer that waits already.
  const waits = await answer('One more thing');
  await pg.query("update channel_consents set state = 'out', source = 'team', said_at = clock_timestamp() - interval '2 seconds'");
  // Written before that no and read only now, words or a START: it does not count as writing again.
  const early = String(Math.floor(Date.now() / 1000) - 5);
  await pg.query("update conversations set last_inbound_at = now() - interval '1 minute'");
  for (const [i, body] of ['On my way', 'START'].entries()) {
    await told(hook({ messages: [{ id: `early${i}`, from: ASHA, timestamp: early, type: 'text', text: { body } }] }));
    await read();
  }
  expect(await all('select state, source from channel_consents')).toEqual([{ state: 'out', source: 'team' }]);
  expect((await conv()).answer_until).toBeNull();
  await send();
  expect((await message(waits)).delivery).toBe('failed');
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

it('stops when the token was sealed with a server key we no longer have', async () => {
  await pg.query("update whatsapp_accounts set broken = false, sync_next_at = now() - interval '1 second'");
  const before = await all('select secret from whatsapp_accounts');
  await syncWhatsapp(db, { ...setup, key: Buffer.alloc(32, 9) });
  expect(await all('select broken from whatsapp_accounts')).toEqual([{ broken: true }]);
  expect(await all('select secret from whatsapp_accounts')).toEqual(before);
  await pg.query('update whatsapp_accounts set broken = false');
});

it('stops when Meta no longer lets us in, and starts over with another number', async () => {
  await pg.query("update channel_consents set said_at = said_at - interval '2 seconds'");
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
  // Nothing more goes out for a workspace that was deleted.
  const closed = await answer('Too late');
  await pg.query('update workspaces set deleted_at = now() where id = $1', [a.workspaceId]);
  await send();
  await pg.query('update workspaces set deleted_at = null where id = $1', [a.workspaceId]);
  expect((await message(closed)).delivery).toBe('failed');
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

it('sends nothing that waited for more than a day, or was written for the number before', async () => {
  await connect();
  await wrote({ text: { body: 'Still there?' } });
  const template = { name: 'hello', language: 'en', params: [] };
  const [old, recent] = [await answer('Sale ends today', { template }), await answer('See you', { template })];
  await pg.query('update whatsapp_accounts set broken = true');
  await pg.query("update messages set next_at = now() - interval '25 hours' where id = $1", [old]);
  await pg.query("update messages set next_at = now() - interval '23 hours' where id = $1", [recent]);
  await sendWhatsapp(db, setup);
  expect(await message(old)).toMatchObject({ delivery: 'failed', error: 'It waited for more than a day, so it was not sent.' });
  expect((await message(recent)).delivery).toBe('queued');
  const before = calls.length;
  await connect(a, { number: '1000010' });
  expect(await message(recent)).toMatchObject({ delivery: 'failed', error: 'Another number was connected before this was sent.' });
  await send();
  expect(calls.length).toBe(before);
  // The same number connected again keeps what waits.
  const kept = await answer('Hello', { template });
  await connect(a, { number: '1000010' });
  expect((await message(kept)).delivery).toBe('queued');
});

it('never sends from another number than it was written for, also when that one was being tried', async () => {
  await connect();
  await wrote({ text: { body: 'Hello?' } });
  const id = await answer('Hi', { template: { name: 'hello', language: 'en', params: [] } });
  // Taken by the worker, so connecting does not sweep it; then Meta is out of reach, and it waits again.
  await pg.query('update messages set sending = true where id = $1', [id]);
  await connect(a, { number: '1000012' });
  await pg.query('update messages set sending = false where id = $1', [id]);
  const before = calls.length;
  await send();
  expect([await message(id), calls.length]).toMatchObject([{ delivery: 'failed', error: 'Another number was connected before this was sent.' }, before]);
  // Someone who tries it again sends it from the present one.
  await pg.query("update messages set delivery = 'queued', error = null where id = $1", [id]);
  expect(await all('select sent_from from messages where id = $1', [id])).toEqual([{ sent_from: '1000012' }]);
  await pg.query("delete from channel_consents where channel = 'whatsapp'");
  await send();
  expect([(await message(id)).error, calls.at(-1)!.path]).toEqual(['We do not know whether this was sent. Wait a minute before trying again.', '1000012/messages']);
});

it('asks no other number for a file that came to the one before', async () => {
  await connect();
  await told(hook({ messages: [{ id: 'pic9', from: ASHA, timestamp: String(Math.floor(Date.now() / 1000)), type: 'image', image: { id: '777', mime_type: 'image/jpeg', caption: 'Look' } }] }));
  await connect(a, { number: '1000013' });
  const before = calls.length;
  await read();
  expect(calls.length).toBe(before);
  expect((await all<{ body: string }>("select body from messages where external_id = 'wa:pic9'"))[0]!.body).toBe('Look\n\n[Not kept: Photo]');
  await connect();
});

it('lets one at a time change an account at Meta that several workspaces use', async () => {
  const take = (w = a, actor = w.ownerId) => as(w, async (tx) => ((await tx.execute(sql`select whatsapp_waba_take(${WABA}) as id`)) as unknown as { rows: { id: string | null }[] }).rows[0]!.id, actor);
  const give = (id: string, w = a) => as(w, (tx) => tx.execute(sql`select whatsapp_waba_give(${id}::uuid)`));
  const mine = await take();
  // Nor two different accounts from one workspace: it has one number.
  const { rows: [second] } = await as(a, (tx) => tx.execute(sql`select whatsapp_waba_take('99') as id`)) as unknown as { rows: { id: string | null }[] };
  expect(second!.id).toBeNull();
  expect([await take(a, viewer), typeof mine, await take(), await take(b)]).toEqual([null, 'string', null, null]);
  await give(mine!, b); // not theirs
  expect(await take(b)).toBeNull();
  // A server that stopped half way holds it for minutes only, and does not let go of the next one's.
  await pg.query("update account_calls set until = now() where kind = 'waba'");
  const theirs = await take(b);
  expect(theirs).not.toBeNull();
  await give(mine!);
  expect(await take()).toBeNull();
  await give(theirs!, b);
  await give((await take())!);
  expect(await all("select from account_calls where kind = 'waba'")).toEqual([]);
});

it('takes a message with characters the database cannot keep', async () => {
  await connect();
  await wrote({ text: { body: 'Hi\u0000 there\ud83d' } });
  expect((await conv()).preview).toBe('Hi there');
});

it('gives what was told to whoever had the number then, and sends nothing past a STOP that waits', async () => {
  await connect();
  await wrote({ text: { body: 'Hello' } });
  const mine = await answer('Hi Asha');
  await sendWhatsapp(db, setup);
  const id = await answer('One more');
  const text = (key: string, body: string, ago = 0) => hook({ messages: [{ id: key, from: ASHA, timestamp: String(Math.floor(Date.now() / 1000) - ago), type: 'text', text: { body } }] });
  const [stop, late] = [text('held1', 'STOP', 8), text('held2', 'Just before', 9)];
  await pg.exec("update whatsapp_holders set since = since - interval '20 seconds'");
  await told(stop);
  const sent = () => calls.filter((c) => c.path === `${NUMBER}/messages`).length;
  const before = sent();
  expect(await sendWhatsapp(db, setup)).toBe(0);
  expect(sent()).toBe(before);
  // Meanwhile the number went to someone else.
  await pg.exec('delete from whatsapp_accounts');
  // Not within the seconds in which a message could be of either.
  await expect(connect(b)).rejects.toMatchObject({ cause: { code: '23505' } });
  await pg.exec("update whatsapp_holders set until = until - interval '6 seconds' where until is not null");
  expect(await connect(b)).toBe(true);
  await read();
  // Told once more, told only now, and news of what went out before.
  await told(stop);
  await told(late);
  await told(hook({ statuses: [{ id: 'x1', status: 'read', biz_opaque_callback_data: `${mine}:1` }, { id: (await message(mine)).external_id!.slice(3), status: 'delivered' }, { id: 'nobodys', status: 'read' }] }));
  expect(await all('select from channel_events where workspace_id = $1', [b.workspaceId])).toEqual([]);
  expect(await all('select from channel_events')).toHaveLength(4);
  await read();
  expect(await all('select distinct workspace_id from messages where external_id = any ($1)', [['wa:held1', 'wa:held2']])).toEqual([{ workspace_id: a.workspaceId }]);
  expect((await message(mine)).delivery).toBe('delivered');
  expect(await all('select workspace_id, state from channel_consents')).toEqual([{ workspace_id: a.workspaceId, state: 'out' }]);
  await sendWhatsapp(db, setup);
  expect((await message(id)).delivery).toBe('failed');
  // An API from before WhatsApp cannot say it saved an answer that nobody sends.
  await expect(pg.query("insert into messages (id, workspace_id, conversation_id, direction, author_id, body) select $1, workspace_id, id, 'out', $2, 'Hi' from conversations where workspace_id = $3 and channel = 'whatsapp' limit 1", [newId(), a.ownerId, a.workspaceId])).rejects.toMatchObject({ code: '23514' });
  // What is written now is theirs.
  await told(text('held3', 'Hello Beta'));
  await read();
  expect(await all('select workspace_id from messages where external_id = $1', ['wa:held3'])).toEqual([{ workspace_id: b.workspaceId }]);
  await pg.exec('delete from whatsapp_accounts; delete from whatsapp_holders; delete from channel_consents; delete from channel_events');
});

it('does not let a message to the number before open the 24 hours for the new one', async () => {
  await connect();
  const seconds = String(Math.floor(Date.now() / 1000));
  await told(hook({ messages: [{ id: 'before1', from: ASHA, timestamp: seconds, type: 'text', text: { body: 'To the old one' } }] }));
  await connect(a, { number: '1000011' });
  await read();
  expect(await conv()).toMatchObject({ preview: 'To the old one', answer_until: null });
  await connect();
  await wrote({ text: { body: 'To this one' } });
  expect((await conv()).answer_until).not.toBeNull();
  // Nor does a START to it take back a no, while a STOP to it counts.
  const consent = async (id: string, state: string, body: string) => {
    await pg.query('delete from channel_consents');
    await pg.query(`insert into channel_consents (id, workspace_id, channel, phone, state, source, said_at) values ($1, $2, 'whatsapp', $3, $4, 'team', now() - interval '1 minute')`, [newId(), a.workspaceId, `+${ASHA}`, state]);
    await told(hook({ messages: [{ id, from: ASHA, timestamp: String(Math.floor(Date.now() / 1000) + 1), type: 'text', text: { body } }] }));
    await connect(a, { number: '1000011' });
    await read();
    await connect();
    return (await all<{ state: string }>('select state from channel_consents'))[0]!.state;
  };
  expect(await consent('before2', 'out', 'START')).toBe('out');
  expect(await consent('before3', 'in', 'STOP')).toBe('out');
});
