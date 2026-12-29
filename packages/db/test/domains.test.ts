import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { newId } from '../src/ids.js';
import { asJobRunner, withTenant, withoutTenant, type Db } from '../src/tenant.js';
import { checkDomains as check, cloudflareSetup, domainProof, type HttpCall, type TxtCall } from '../src/domains.js';
import { inkOn, sendEmails, type EmailPost } from '../src/email.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Migration 0064, and what the worker asks Cloudflare and Amazon SES, against stand-ins.

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: typeof a;
let manager = '';
let viewer = '';
let agency = '';
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2], actorId = w.ownerId) => withTenant(db, { workspaceId: w.workspaceId, actorId }, fn);
const all = async <T = Record<string, unknown>>(q: string, p: unknown[] = []) => (await pg.query<T>(q, p)).rows;
const failsWith = (work: Promise<unknown>) => work.then(() => 'none', (err: { cause?: { code?: string }; code?: string }) => err.cause?.code ?? err.code);
const one = (work: Promise<unknown>) => work.then((r) => (r as { rows: { r: unknown }[] }).rows[0]!.r);
const add = (kind: string, host: string, over: { id?: string; mailbox?: string | null; page?: string | null; w?: typeof a; actor?: string } = {}) =>
  one(as(over.w ?? a, (tx) => tx.execute(sql`select domain_add(${over.id ?? newId()}::uuid, ${kind}, ${host}, ${over.mailbox ?? null}, ${over.page ?? null}::uuid) as r`), over.actor));
const save = (revision: number, over: { w?: typeof a; actor?: string; color?: string } = {}) =>
  one(as(over.w ?? a, (tx) => tx.execute(sql`select brand_save('Nila', ${over.color ?? '#0f766e'}, null, ${revision}) as r`), over.actor));
const open = (host: string | null, page: string | null = null, of = 'portal') => one(withoutTenant(db, (tx) => tx.execute(sql`select host_open(${host}, ${page && of}, ${page}::uuid) as r`))) as Promise<{ kind: string; shows: boolean; brand: { name: string } | null; home: string | null } | null>;
const activate = (host: string) => pg.query("update domains set status = 'active' where host = $1", [host]);
const row = async (host: string) => (await all<{ status: string; provider_id: string | null; problem: string | null; records: { name: string; value: string }[] }>('select status, provider_id, problem, records from domains where host = $1', [host]))[0];

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'alpha');
  b = await seedWorkspaceWithOwner(db, 'beta');
  manager = newId();
  await pg.query("insert into users (id, email, name) values ($1, 'manager@dom.test', 'Mo')", [manager]);
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'admin')", [newId(), a.workspaceId, manager]);
  viewer = newId();
  await pg.query("insert into users (id, email, name) values ($1, 'viewer@dom.test', 'Vi')", [viewer]);
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')", [newId(), a.workspaceId, viewer]);
  agency = (await all<{ agency_id: string }>('select agency_id from workspaces where id = $1', [a.workspaceId]))[0]!.agency_id;
});
beforeEach(() => pg.exec('delete from domains; delete from brands; delete from emails; update billing_state set enforced_until = null'));

it('saves the brand of an agency for its owners only, one change at a time', async () => {
  expect(await save(0)).toBe(true);
  expect(await save(0)).toBe(false);
  const revision = async () => (await all<{ revision: number }>('select revision from brands'))[0]!.revision;
  const first = await revision();
  expect(await save(first)).toBe(true);
  expect(await save(first)).toBe(false);
  const second = await revision();
  for (const actor of [manager, viewer]) expect(await failsWith(save(second, { actor }))).toBe('42501');
  expect(await failsWith(save(second, { color: 'red' }))).toBe('23514');
  // Removed and made anew: what was opened before that no longer fits.
  const remove = (r: number) => one(as(a, (tx) => tx.execute(sql`select brand_remove(${r}) as r`)));
  expect([await remove(second), await save(0)]).toEqual([true, true]);
  expect([await save(first), await save(second), await remove(first), await remove(second)]).toEqual([false, false, null, null]);
  expect((await as(b, (tx) => tx.execute(sql`select * from brands`)) as unknown as { rows: unknown[] }).rows).toEqual([]);
  expect(await one(as(b, (tx) => tx.execute(sql`select my_brand() as r`)))).toBeNull();
  expect(await one(as(a, (tx) => tx.execute(sql`select my_brand() ->> 'name' as r`), manager))).toBe('Nila');
  expect(await failsWith(as(a, (tx) => tx.execute(sql`insert into brands (agency_id, name, color) values (${agency}::uuid, 'x', '#000000')`)))).toBe('42501');
});

it('connects a domain once, and leaves everyone else’s alone', async () => {
  const id = newId();
  expect(await add('app', 'app.nila.in', { id })).toBe('ok');
  expect(await add('app', 'app.nila.in', { id })).toBe('again');
  // The same id for something else.
  expect(await add('app', 'other.nila.in', { id })).toBe('other');
  expect(await add('site', 'app.nila.in', { id, w: b })).toBe('other');
  expect(await add('app', 'other.nila.in')).toBe('have');
  expect(await add('site', 'app.nila.in', { w: b })).toBe('taken');
  // One that never worked is let go of when someone else asks for the name; one that works is not.
  const status = async () => (await pg.query<{ status: string }>(`select status from domains where host = 'app.nila.in'`)).rows[0]!.status;
  const before = await status();
  expect(before).not.toBe('removing');
  await pg.query(`update domains set status = 'failed' where host = 'app.nila.in'`);
  expect([await add('site', 'app.nila.in', { w: b }), await add('site', 'app.nila.in', { w: b })]).toEqual(['freed', 'taken']);
  expect(await status()).toBe('removing');
  // One that worked until lately stays, whatever is wrong with it now.
  for (const [days, then, said] of [[13, 'failed', 'taken'], [15, 'removing', 'freed']] as const) {
    await pg.query(`update domains set status = 'failed', worked_at = now() - make_interval(days => $1) where host = 'app.nila.in'`, [days]);
    expect([await add('site', 'app.nila.in', { w: b }), await status()]).toEqual([said, then]);
  }
  await pg.query("update domains set status = 'pending', worked_at = null where host = 'app.nila.in'");
  await asJobRunner(db, (tx) => tx.execute(sql`select domain_checked(${id}::uuid, 'cf', 'active', null, null)`));
  await asJobRunner(db, (tx) => tx.execute(sql`select domain_checked(${id}::uuid, 'cf', 'failed', null, 'It moved')`));
  expect(await all('select status, worked_at is not null as worked from domains where id = $1', [id])).toEqual([{ status: 'failed', worked: true }]);
  await pg.query(`update domains set status = $1 where host = 'app.nila.in'`, [before]);
  expect(await add('mail', 'app.nila.in', { w: b, mailbox: 'hello' })).toBe('ok');
  expect(await failsWith(add('mail', 'nila.in', { actor: manager, mailbox: 'hello' }))).toBe('42501');
  for (const kind of ['app', 'mail', 'site']) expect(await failsWith(add(kind, 'www.nila.in', { actor: viewer, mailbox: kind === 'mail' ? 'hello' : null }))).toBe('42501');
  // A page of another workspace.
  const [page, theirs] = [newId(), newId()];
  for (const [p, w] of [[page, a], [theirs, b]] as const) await pg.query("insert into landing_pages (id, workspace_id, title) values ($1, $2, 'Home')", [p, w.workspaceId]);
  const site = newId();
  expect(await failsWith(add('site', 'www.nila.in', { actor: manager, page: theirs }))).toBe('23503');
  expect(await add('site', 'www.nila.in', { id: site, actor: manager, page })).toBe('ok');
  expect(await add('site', 'www.nila.in', { id: site, actor: manager, page })).toBe('again');
  expect(await add('site', 'www.nila.in', { id: site, actor: manager })).toBe('other');
  expect(await failsWith(add('site', 'Not A Host', { w: b }))).toBe('23514');
  for (const change of [sql`select domain_remove(${id}::uuid) as r`, sql`select domain_recheck(${id}::uuid) as r`, sql`select domain_set(${id}::uuid, null, null, null) as r`]) {
    expect(await one(as(b, (tx) => tx.execute(change)))).toBe(false);
    for (const who of [manager, viewer]) expect(await one(as(a, (tx) => tx.execute(change), who))).toBe(false);
  }
  expect((await as(a, (tx) => tx.execute(sql`select kind from domains`), manager) as unknown as { rows: unknown[] }).rows).toEqual([{ kind: 'site' }]);
  expect((await as(a, (tx) => tx.execute(sql`select kind from domains`), viewer) as unknown as { rows: unknown[] }).rows).toEqual([]);
});

it('goes with the plan', async () => {
  await save(0);
  await add('app', 'app.nila.in');
  const id = newId();
  await add('site', 'shop.nila.in', { id });
  await pg.exec("update domains set status = 'active'");
  expect(await open('shop.nila.in')).toMatchObject({ kind: 'site' });
  await pg.exec(`update billing_state set enforced_until = now() + interval '1 hour'`);
  expect(await open('shop.nila.in')).toBeNull();
  expect(await open('app.nila.in', a.workspaceId)).toMatchObject({ kind: 'app', shows: true, brand: null }); // clients still hold its links
  expect(await add('site', 'shop.nila.in', { id })).toBe('again'); // it was made while the plan had it
  await pg.exec("delete from domains where kind = 'site'");
  expect(await add('site', 'www.nila.in')).toBe('plan');
  expect(await one(as(a, (tx) => tx.execute(sql`select my_brand() as r`)))).toBeNull();
  expect(await one(as(a, (tx) => tx.execute(sql`select workspace_host(app_workspace_id()) as r`)))).toBeNull();
});

it('shows under a domain only what belongs to it', async () => {
  await save(0);
  await add('app', 'app.nila.in');
  expect(await open('app.nila.in')).toBeNull();
  await activate('app.nila.in');
  expect(await open('app.nila.in')).toMatchObject({ kind: 'app', shows: true, brand: { name: 'Nila' } });
  expect(await open('app.nila.in', a.workspaceId)).toMatchObject({ shows: true });
  expect(await open('app.nila.in', b.workspaceId)).toMatchObject({ shows: false });
  expect(await open('app.nila.in', newId())).toMatchObject({ shows: false });
  expect(await open(null, a.workspaceId)).toMatchObject({ kind: 'own', shows: true, brand: { name: 'Nila' } });
  expect(await open(null, b.workspaceId)).toMatchObject({ kind: 'own', brand: null });
  await add('site', 'www.beta.in', { w: b });
  await activate('www.beta.in');
  expect(await open('www.beta.in', a.workspaceId)).toMatchObject({ kind: 'site', shows: false });
  expect(await open('unknown.in')).toBeNull();
  // Someone gives their page the id of another's workspace: each address still leads to its own.
  await pg.query("insert into landing_pages (id, workspace_id, title) values ($1, $2, 'Look-alike')", [b.workspaceId, a.workspaceId]);
  expect([await open('www.beta.in', b.workspaceId), await open('www.beta.in', b.workspaceId, 'p'), await open('app.nila.in', b.workspaceId, 'p'), await open('app.nila.in', b.workspaceId)].map((r) => r!.shows)).toEqual([true, false, true, false]);
  expect((await open(null, b.workspaceId))!.brand).toBeNull();
  expect((await open('www.beta.in', b.workspaceId, 'other'))!.shows).toBe(false);
  await pg.query('delete from landing_pages where id = $1', [b.workspaceId]);

  const hash = createHash('sha256').update('secret').digest();
  await pg.query("insert into invitations (id, workspace_id, email, role, token_hash, expires_at, invited_by) values ($1, $2, 'x@dom.test', 'member', $3, now() + interval '1 day', $4)", [newId(), b.workspaceId, hash.toString('hex'), b.ownerId]);
  const speaks = (host: string) => one(withoutTenant(db, (tx) => tx.execute(sql`select host_speaks_for_link(${host}, ${hash}) as r`)));
  expect([await speaks('www.beta.in'), await speaks('app.nila.in'), await speaks('unknown.in')]).toEqual([true, false, false]);
});

it('never sends a password link to an agency that is only one of several', async () => {
  await save(0);
  await add('app', 'app.nila.in');
  await activate('app.nila.in');
  const of = (email: string) => one(withoutTenant(db, (tx) => tx.execute(sql`select person_brand(${email}::citext) as r`)));
  expect(await of('viewer@dom.test')).toEqual({ name: 'Nila', host: 'app.nila.in', agency });
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')", [newId(), b.workspaceId, viewer]);
  expect(await of('viewer@dom.test')).toBeNull();
  await pg.query('delete from memberships where workspace_id = $1 and user_id = $2', [b.workspaceId, viewer]);
  expect(await of('nobody@dom.test')).toBeNull();
});

/** Everyone's DNS has the record that fits whoever added the domain, unless a test says otherwise. */
const proved: TxtCall = async (name) => {
  const host = name.replace('_c2b-crm.', '');
  return (await all<{ o: string }>('select coalesce(agency_id, workspace_id) as o from domains where host = $1', [host])).map(({ o }) => [domainProof(o, host).value]);
};
const checkDomains = (d: Db, setup: Parameters<typeof check>[1], go: HttpCall, txt = proved) => check(d, setup, go, txt);
const web = { token: 't', zone: 'z' };
const mail = { region: 'ap-south-1', key: { id: 'AKIA', secret: 's' } } as unknown as NonNullable<Parameters<typeof checkDomains>[1]['mail']>;

it('makes a web domain at Cloudflare, follows it and removes it', async () => {
  await add('app', 'app.nila.in');
  const made = new Map<string, { id: string; hostname: string; status: string; ssl: { status: string } }>();
  const calls: string[] = [];
  let down = false;
  const go: HttpCall = async (url, { method, body, headers }) => {
    expect(headers.authorization).toBe('Bearer t');
    const at = new URL(url);
    const id = at.pathname.split('/custom_hostnames/')[1];
    calls.push(`${method} ${id ?? ''}`.trim());
    if (down) return { status: 503, body: 'no' };
    const reply = (status: number, result: unknown) => ({ status, body: JSON.stringify({ success: status < 300, errors: status < 300 ? [] : [{ message: 'Refused' }], result }) });
    if (method === 'POST') { const { hostname } = JSON.parse(body!) as { hostname: string }; made.set('h1', { id: 'h1', hostname, status: 'pending', ssl: { status: 'initializing' } }); return reply(201, made.get('h1')); }
    if (!id) return reply(200, [...made.values()].filter((h) => h.hostname === at.searchParams.get('hostname')));
    if (method === 'DELETE') return made.delete(id) ? reply(200, { id }) : reply(404, null);
    return made.has(id) ? reply(200, made.get(id)) : reply(404, null);
  };
  const run = async () => { await pg.exec('update domains set next_at = now()'); return checkDomains(db, { web, mail: null }, go); };
  down = true;
  await run();
  expect(await row('app.nila.in')).toMatchObject({ status: 'pending', provider_id: null });
  down = false;
  calls.length = 0;
  expect(await run()).toBe(1);
  expect(calls).toEqual(['GET', 'POST']);
  expect(await row('app.nila.in')).toMatchObject({ status: 'pending', provider_id: 'h1' });
  expect(await checkDomains(db, { web, mail: null }, go)).toBe(0);
  made.set('h1', { id: 'h1', hostname: 'app.nila.in', status: 'active', ssl: { status: 'active' } });
  await run();
  expect((await row('app.nila.in'))!.status).toBe('active');
  down = true;
  await run();
  expect((await row('app.nila.in'))!.status).toBe('active');
  down = false;
  made.get('h1')!.status = 'moved';
  await run();
  expect((await row('app.nila.in'))!.status).toBe('failed');

  await pg.query("update domains set status = 'removing'");
  down = true;
  await run();
  expect(await row('app.nila.in')).toBeDefined();
  down = false;
  await run();
  expect([await row('app.nila.in'), made.size]).toEqual([undefined, 0]);
});

it('uses a domain only once its DNS says whose it is', async () => {
  await add('app', 'app.nila.in');
  const go: HttpCall = async () => ({ status: 200, body: JSON.stringify({ success: true, result: [{ id: 'h', hostname: 'app.nila.in', status: 'active', ssl: { status: 'active' } }] }) });
  const run = async (txt: TxtCall) => { await pg.exec("update domains set next_at = now(), provider_id = null"); await checkDomains(db, { web, mail: null }, go, txt); return (await row('app.nila.in'))!; };
  const fails = (code: string): TxtCall => () => Promise.reject(Object.assign(new Error(code), { code }));
  expect(await run(fails('ENODATA'))).toMatchObject({ status: 'pending', provider_id: 'h', problem: expect.stringContaining('TXT') });
  // Left behind by who had it before: it still points at us, but is not theirs.
  expect((await run(async () => [[domainProof(b.workspaceId, 'app.nila.in').value]])).status).toBe('pending');
  expect((await run(fails('ETIMEOUT'))).status).toBe('pending');
  const { value } = domainProof(agency, 'app.nila.in');
  expect(await run(async () => [['v=spf1 -all'], [value.slice(0, 20), value.slice(20)]])).toMatchObject({ status: 'active', problem: null });
  // It is looked at every time. No answer changes nothing; a record that is gone, or someone else's, ends it, however long ago it was asked for.
  await pg.exec("update domains set asked_at = now() - interval '60 days'");
  expect((await run(fails('ETIMEOUT'))).status).toBe('active');
  expect(await run(fails('ENODATA'))).toMatchObject({ status: 'pending', problem: expect.stringContaining('TXT') });
  expect((await run(async () => [[value]])).status).toBe('active');
  expect((await run(async () => [[domainProof(b.workspaceId, 'app.nila.in').value]])).status).toBe('pending');
  // Also while Cloudflare does not answer, or is switched off here.
  for (const w of [web, null]) {
    for (const [txt, then] of [[fails('ETIMEOUT'), 'active'], [async () => [[value]], 'active'], [fails('ENOTFOUND'), 'pending']] as const) {
      await pg.exec("update domains set status = 'active', next_at = now()");
      await checkDomains(db, { web: w, mail: null }, () => Promise.reject(new Error('down')), txt);
      expect((await row('app.nila.in'))!.status).toBe(then);
    }
  }
});

it('gives up on a domain nobody points at us, after two weeks', async () => {
  await add('app', 'app.nila.in');
  await pg.exec("update domains set asked_at = now() - interval '15 days'");
  const go: HttpCall = async (_, { method }) => ({ status: 200, body: JSON.stringify({ success: true, result: method === 'GET' ? [] : { id: 'h', hostname: 'app.nila.in', status: 'pending' } }) });
  await checkDomains(db, { web, mail: null }, go);
  expect((await row('app.nila.in'))!.status).toBe('failed');
  // Also when Cloudflare does not answer, but never one that worked lately.
  const silent: HttpCall = () => Promise.reject(new Error('down'));
  for (const [worked, then] of [['null', 'failed'], ["now() - interval '3 days'", 'pending']] as const) {
    await pg.exec(`update domains set status = 'pending', next_at = now(), worked_at = ${worked}`);
    await checkDomains(db, { web, mail: null }, silent);
    expect((await row('app.nila.in'))!.status).toBe(then);
  }
  await pg.exec("update domains set status = 'active', next_at = now(), worked_at = now() - interval '30 days'");
  await checkDomains(db, { web, mail: null }, silent);
  expect((await row('app.nila.in'))!.status).toBe('active');
  // No answer is no sign that it works.
  expect(await all("select 1 from domains where worked_at > now() - interval '29 days'")).toEqual([]);
});

it('forgets a removed domain only once the provider said it is gone', async () => {
  const go: HttpCall = async () => { throw new Error('Nobody is asked'); };
  for (const [kind, host] of [['app', 'app.nila.in'], ['mail', 'nila.in']] as const) {
    await add(kind, host, { mailbox: kind === 'mail' ? 'hello' : null });
    // Its making was asked for, and the answer lost.
    await pg.exec("update domains set status = 'removing', next_at = now(), provider_id = null");
    await checkDomains(db, { web: null, mail: null }, go);
    expect((await row(host))!.status).toBe('removing');
    await pg.exec('delete from domains');
  }
});

it('makes a mail domain at Amazon, never touching one it did not make', async () => {
  const id = newId();
  await add('mail', 'nila.in', { id, mailbox: 'hello' });
  let found: { Tags: object[]; ok: boolean } | null = null;
  let deleted = 0;
  const go: HttpCall = async (url, { method, body }) => {
    expect(new URL(url).host).toBe('email.ap-south-1.amazonaws.com');
    if (method === 'POST') found = { Tags: (JSON.parse(body!) as { Tags: object[] }).Tags, ok: false };
    if (method === 'DELETE') { deleted++; found = null; return { status: 200, body: '{}' }; }
    if (!found) return { status: 404, body: '{}' };
    return { status: 200, body: JSON.stringify({ Tags: found.Tags, VerifiedForSendingStatus: found.ok, DkimAttributes: { Status: found.ok ? 'SUCCESS' : 'PENDING', Tokens: ['k1', 'k2', 'k3'] } }) };
  };
  const run = async () => { await pg.exec('update domains set next_at = now()'); await checkDomains(db, { web: null, mail }, go); };
  await run();
  expect(await row('nila.in')).toMatchObject({ status: 'pending', records: [{ name: 'k1._domainkey.nila.in', value: 'k1.dkim.amazonses.com' }, {}, {}] });
  (found as unknown as { ok: boolean }).ok = true;
  await run();
  expect((await row('nila.in'))!.status).toBe('active');
  await pg.exec("update domains set status = 'removing'");
  await run();
  expect([await row('nila.in'), deleted]).toEqual([undefined, 1]);

  found = { Tags: [], ok: true };
  await add('mail', 'nila.in', { mailbox: 'hello' });
  await run();
  expect((await row('nila.in'))!.status).toBe('failed');
  await pg.exec("update domains set status = 'removing'");
  await run();
  expect([await row('nila.in'), deleted]).toEqual([undefined, 1]);
});

it('takes back a domain that a worker made after it was removed', async () => {
  for (const kind of ['app', 'mail'] as const) {
    const id = newId();
    const host = `${kind}.late.in`;
    await pg.query("insert into domains (id, agency_id, kind, host, mailbox) values ($1, $2, $3, $4, $5)", [id, agency, kind, host, kind === 'mail' ? 'hello' : null]);
    await pg.query("update domains set next_at = case when id = $1 then now() else now() + interval '1 day' end", [id]);
    let made = false;
    let still = true;
    const go: HttpCall = async (_, { method }) => {
      const say = (status: number, result: unknown) => ({ status, body: JSON.stringify(kind === 'mail' ? result ?? {} : { success: status < 300, result: result ?? null }) });
      if (method === 'POST') {
        if (still) {
          // It stands still here; the domain is removed, and another worker finds nothing at the provider.
          still = false;
          await pg.query("update domains set status = 'removing', next_at = now() where id = $1", [id]);
          await checkDomains(db, { web, mail }, go);
          expect(await all('select 1 as x from domains where id = $1', [id])).toEqual([]);
        }
        made = true;
        return say(200, { id: 'late', hostname: host, status: 'pending', DkimAttributes: {} });
      }
      if (method === 'DELETE') { made = false; return say(200, {}); }
      return kind === 'mail' ? say(made ? 200 : 404, { Tags: [{ Key: 'crm-domain', Value: id }] }) : say(200, made ? [{ id: 'late', hostname: host, status: 'pending' }] : []);
    };
    await checkDomains(db, { web, mail }, go);
    expect([kind, still, made]).toEqual([kind, false, false]);
  }
});

it('sends mail in the agency’s name, from its domain, and account mail for nobody in ours', async () => {
  await save(0, { color: '#ffe600' });
  await add('app', 'app.nila.in');
  await add('mail', 'nila.in', { mailbox: 'hello' });
  const out: Parameters<EmailPost>[] = [];
  const setup = { from: 'crm@ours.test', webOrigin: 'https://ours.test', apiOrigin: 'https://api.ours.test', linkKey: Buffer.alloc(32), region: 'r', accountRegion: 'r2', key: {} } as unknown as Parameters<typeof sendEmails>[1];
  const queue = (kind: string, content: object = {}) => pg.query('insert into emails (id, workspace_id, kind, to_email, subject, content) values ($1, $2, $3, $4, $5, $6)',
    [newId(), a.workspaceId, kind, 'viewer@dom.test', kind, JSON.stringify({ heading: 'Hi', lines: ['There'], button: { label: 'Go', url: 'https://x.test' }, ...content })]);
  let refuse = '';
  const sent = async () => { out.length = 0; await sendEmails(db, setup, (async (...args: Parameters<EmailPost>) => { out.push(args); return { status: refuse && args[2].includes(refuse) ? 400 : 200, body: JSON.stringify({ MessageId: newId() }) }; }) as EmailPost); return JSON.stringify(out); };
  await queue('password_reset');
  let said = await sent();
  expect(said).toContain('crm@ours.test');
  expect(said).toContain('#ffe600');
  expect(said).toContain('#141414');
  await activate('nila.in');
  await queue('password_reset');
  said = await sent();
  expect(said).toContain('hello@nila.in');
  expect(said).not.toContain('C2B CRM');
  // SES no longer knows the agency's domain: the email still goes, from us.
  await queue('password_reset');
  refuse = 'hello@nila.in';
  said = await sent();
  refuse = '';
  expect([out.length, out[1]![2].includes('crm@ours.test')]).toEqual([2, true]);
  expect((await pg.query("select 1 from emails where status <> 'sent'")).rows).toEqual([]);
  // The same when Amazon's region for the agency's mail cannot be reached.
  await queue('password_reset');
  const regions: string[] = [];
  await sendEmails(db, setup, async (url) => { regions.push(new URL(url).host.split('.')[1]!); if (regions.length === 1) throw new Error('unreachable'); return { status: 200, body: JSON.stringify({ MessageId: 'm' }) }; });
  expect(regions).toEqual(['r', 'r2']);
  expect((await pg.query("select 1 from emails where status <> 'sent'")).rows).toEqual([]);
  // A link written for the agency's address leads to ours once that address no longer works.
  const url = 'https://app.nila.in/reset-password#secret';
  await activate('app.nila.in');
  await queue('password_reset', { button: { label: 'Go', url } });
  expect(await sent()).toContain(url);
  await pg.exec("update domains set status = 'pending' where kind = 'app'");
  await queue('password_reset', { button: { label: 'Go', url } });
  said = await sent();
  expect(said).toContain('https://ours.test/reset-password#secret');
  expect(said).not.toContain('app.nila.in');
  // Someone who came to work with another agency before it went out gets it from us.
  await activate('app.nila.in');
  await queue('password_reset', { button: { label: 'Go', url } });
  await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'viewer')", [newId(), b.workspaceId, viewer]);
  said = await sent();
  expect([said.includes('crm@ours.test'), said.includes('https://ours.test/reset-password#secret'), said.includes('nila.in')]).toEqual([true, true, false]);
  // Other mail of the workspace is still the agency's.
  await queue('invitation', { button: { label: 'Go', url } });
  said = await sent();
  expect([said.includes('hello@nila.in'), said.includes(url)]).toEqual([true, true]);
  await pg.query('delete from memberships where workspace_id = $1 and user_id = $2', [b.workspaceId, viewer]);
  await queue('password_reset', { ours: true });
  said = await sent();
  expect(said).toContain('crm@ours.test');
  expect(said).toContain('C2B CRM');
});

it('reads its own settings and colours', () => {
  expect(cloudflareSetup({})).toBeNull();
  expect(() => cloudflareSetup({ CLOUDFLARE_API_TOKEN: 'x' })).toThrow();
  expect([inkOn('#ffffff'), inkOn('#000000'), inkOn('#ffe600'), inkOn('#1d4ed8'), inkOn('#767676'), inkOn('#797979')]).toEqual(['#141414', '#ffffff', '#141414', '#ffffff', '#ffffff', '#000000']);
});
