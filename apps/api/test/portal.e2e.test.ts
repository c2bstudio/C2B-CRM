import type { PGlite } from '@electric-sql/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import type { ClientAnswer, IssuedPortalLink, Journey, MfaSetup, PortalHome, TaskPage } from '@c2b/schemas';
import { portalSignInCodeInput } from '@c2b/schemas';
import { currentStep, totpAt } from '../src/mfa/totp.js';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
const nextIp = () => `10.43.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({ method, url, payload: body, remoteAddress: nextIp(), headers: token ? { authorization: `Bearer ${token}` } : {} });
const client = (method: 'GET' | 'POST', url: string, cookie: string, body?: object, from = nextIp()) =>
  app.inject({ method, url: `/v1/portal${url}`, payload: body, remoteAddress: from, cookies: cookie ? { portal_session: cookie } : {} });
const PASSWORD = 'long enough pass';
let owner = '';
let viewer = '';
let other = '';
let ws = '';

const made = async (url: string, body: object, token = owner) => {
  const res = await call('POST', url, body, token);
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json();
};
const tokenIn = (r: IssuedPortalLink) => r.url.split('#')[1]!;
const invite = async (contactId: string) => {
  const { email } = (await call('GET', `/v1/contacts/${contactId}`, undefined, owner)).json();
  return tokenIn(await made(`/v1/contacts/${contactId}/portal`, { checkedEmail: email }));
};
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => res.cookies.find((c) => c.name === 'portal_session')!.value;
const join = async (contactId: string, password = PASSWORD) => {
  const res = await client('POST', '/link/use', '', { token: await invite(contactId), password });
  expect(res.statusCode, res.body).toBe(200);
  return cookieOf(res);
};
const home = async (cookie: string) => (await client('GET', '', cookie)).json() as PortalHome;
const answer = (cookie: string, over: object) => client('POST', '/answers', cookie, { id: newId(), ...over });
const contact = (name: string, email = `${newId()}@client.test`) => made('/v1/contacts', { name, email }) as Promise<{ id: string; email: string }>;
const items = [{ description: 'Work', qty: 1, unitPaise: 100_000, taxRateBp: 1800 }];
const sentQuote = async (contactId: string, over: object = {}) => {
  const q = await made('/v1/quotes', { title: 'Website', contactId, items, ...over });
  await call('PATCH', `/v1/quotes/${q.id}`, { status: 'sent' }, owner);
  return q as { id: string };
};

const journey = async (contactId: string, token = owner) => call('GET', `/v1/contacts/${contactId}/journey`, undefined, token);

beforeAll(async () => {
  ({ app, pg } = await testApp());
  const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@portal.test`, password: PASSWORD, workspaceName: `${name} Studio` })).json().token;
  owner = await signUp('ravi');
  other = await signUp('other');
  ws = (await call('GET', '/v1/auth/me', undefined, owner)).json().workspace.id;
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email: 'viewer@portal.test', role: 'viewer' }, owner)).json();
  viewer = (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: 'viewer', password: PASSWORD })).json().token;
});
afterAll(() => app?.close());

describe('client sign-in', () => {
  it('starts with a link used once, then the email and password work', async () => {
    const asha = await contact('Asha', 'ravi@portal.test'); // the owner's own email: kept apart
    const link = await invite(asha.id);
    expect((await client('POST', '/link/open', '', { token: link })).json()).toEqual({ email: asha.email, business: 'ravi Studio' });
    expect((await client('POST', '/link/use', '', { token: link, password: 'short' })).statusCode).toBe(400);
    const both = await Promise.all([1, 2].map(() => client('POST', '/link/use', '', { token: link, password: 'client password 1' })));
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 404]);
    expect((await client('POST', '/link/open', '', { token: link })).statusCode).toBe(404);
    const first = cookieOf(both.find((r) => r.statusCode === 200)!);
    expect((await home(first)).name).toBe('Asha');

    const signIn = (over: object = {}) => client('POST', '/sign-in', '', { workspaceId: ws, email: asha.email, password: 'client password 1', ...over });
    const good = await signIn();
    expect(good.json()).toEqual({ workspaceId: ws });
    expect(good.cookies[0]).toMatchObject({ httpOnly: true, sameSite: 'Lax' });
    for (const bad of [{ password: PASSWORD }, { email: 'nobody@portal.test' }, { workspaceId: newId() }]) {
      const res = await signIn(bad);
      expect([res.statusCode, res.json().error.code]).toEqual([401, 'invalid_credentials']);
    }
    // Neither side's session opens the other.
    expect((await app.inject({ method: 'GET', url: '/v1/contacts', cookies: { crm_session: first } })).statusCode).toBe(401);
    expect((await client('GET', '', owner)).statusCode).toBe(401);

    // A reset ends the sessions there were.
    const again = await join(asha.id, 'client password 2');
    expect((await client('GET', '', first)).statusCode).toBe(401);
    expect((await signIn()).statusCode).toBe(401);
    expect((await client('POST', '/sign-out', again)).statusCode).toBe(204);
    expect((await client('GET', '', again)).statusCode).toBe(401);
  });

  it('ends at once when access, the contact or the time is gone', async () => {
    const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => contact(n)));
    const cookies = [await join(a!.id), await join(b!.id), await join(c!.id)];
    expect((await call('DELETE', `/v1/contacts/${a!.id}/portal`, undefined, owner)).statusCode).toBe(204);
    expect((await call('DELETE', `/v1/contacts/${b!.id}`, undefined, owner)).statusCode).toBe(204);
    await pg.query(`update portal_sessions s set last_seen_at = now() - interval '8 days' from portal_users u where u.id = s.portal_user_id and u.contact_id = $1`, [c!.id]);
    for (const k of cookies) expect((await client('GET', '', k)).statusCode).toBe(401);
    expect((await client('POST', '/sign-in', '', { workspaceId: ws, email: a!.email, password: PASSWORD })).statusCode).toBe(401);
    const old = await invite(c!.id);
    await invite(c!.id); // a newer link replaces it
    expect((await client('POST', '/link/open', '', { token: old })).statusCode).toBe(404);
  });

  it('takes a new link, not the old password, after access was taken away or moved to another address', async () => {
    const c = await contact('Moved');
    const signIn = (email: string, password: string) => client('POST', '/sign-in', '', { workspaceId: ws, email, password });
    await join(c.id, 'first password 1');
    expect((await call('DELETE', `/v1/contacts/${c.id}/portal`, undefined, owner)).statusCode).toBe(204);
    expect((await call('POST', `/v1/contacts/${c.id}/portal`, undefined, owner)).json().error.code).toBe('check_person');
    await invite(c.id);
    expect((await call('POST', `/v1/contacts/${c.id}/portal`, undefined, owner)).statusCode).toBe(200); // nobody has used it yet, so nothing to ask
    // The address went back to the stored one after another was confirmed: that is not the one confirmed.
    expect((await call('POST', `/v1/contacts/${c.id}/portal`, { checkedEmail: 'confirmed@client.test' }, owner)).json().error).toMatchObject({ code: 'check_person', email: c.email });
    expect((await signIn(c.email, 'first password 1')).statusCode).toBe(401);
    const cookie = await join(c.id, 'second password 2');
    expect((await call('POST', `/v1/contacts/${c.id}/portal`, undefined, owner)).json().error.code).toBe('check_person'); // a reset asks too: the mailbox may have changed hands
    const email = `${newId()}@client.test`;
    expect((await call('PATCH', `/v1/contacts/${c.id}`, { email }, owner)).statusCode).toBe(200);
    expect((await client('GET', '', cookie)).statusCode).toBe(401); // at once, before anyone makes a link
    expect((await call('GET', `/v1/contacts/${c.id}/portal`, undefined, owner)).json().access).toMatchObject({ active: false });
    const unsure = await call('POST', `/v1/contacts/${c.id}/portal`, undefined, owner);
    expect([unsure.statusCode, unsure.json().error.code]).toEqual([409, 'check_person']);
    expect(unsure.json().error.email).toBe(email);
    expect((await call('POST', `/v1/contacts/${c.id}/portal`, { checkedEmail: 'before@client.test' }, owner)).json().error.code).toBe('check_person'); // it moved again since
    const { access } = (await made(`/v1/contacts/${c.id}/portal`, { checkedEmail: email })) as IssuedPortalLink;
    expect(access).toMatchObject({ email, ready: false });
    expect(new Date(access.linkExpiresAt!).getTime()).toBeGreaterThan(Date.now() + 86_400_000);
    expect((await client('GET', '', cookie)).statusCode).toBe(401);
    expect((await signIn(email, 'second password 2')).statusCode).toBe(401);
  });

  it('asks about the person first when a contact without a login already has a project', async () => {
    const c = await contact('Reused');
    await made('/v1/projects', { name: 'Theirs', contactId: c.id });
    expect((await call('POST', `/v1/contacts/${c.id}/portal`, undefined, owner)).json().error.code).toBe('check_person');
    const fresh = await contact('Fresh');
    expect((await call('POST', `/v1/contacts/${fresh.id}/portal`, undefined, owner)).statusCode).toBe(200);
  });

  it('shows papers only at the address they were sent to', async () => {
    const c = await contact('Handed over');
    const old = await sentQuote(c.id);
    const first = await join(c.id);
    expect((await home(first)).quotes).toHaveLength(1);
    const { version } = (await home(first)).quotes[0]!;
    await call('PATCH', `/v1/contacts/${c.id}`, { email: `${newId()}@client.test` }, owner);
    const next = await join(c.id);
    expect((await home(next)).quotes).toEqual([]);
    expect((await client('GET', `/quotes/${old.id}`, next)).statusCode).toBe(404);
    expect((await answer(next, { kind: 'quote', recordId: old.id, version, answer: 'accepted' })).statusCode).toBe(404);
    for (const status of ['draft', 'sent']) expect((await call('PATCH', `/v1/quotes/${old.id}`, { status }, owner)).statusCode).toBe(200);
    expect((await home(next)).quotes.map((x) => x.id)).toEqual([old.id]); // sent again, to them
    // One sent before the contact had an address says nothing about it, and the team has checked who they are.
    const bare = (await made('/v1/contacts', { name: 'No address yet' })) as { id: string };
    await sentQuote(bare.id);
    await call('PATCH', `/v1/contacts/${bare.id}`, { email: `${newId()}@client.test` }, owner);
    expect((await home(await join(bare.id))).quotes).toHaveLength(1);
  });

  it('slows guessing', async () => {
    const codes = [];
    for (let n = 0; n < 11; n++) codes.push((await client('POST', '/sign-in', '', { workspaceId: ws, email: 'guess@portal.test', password: 'x' }, '10.99.0.1')).statusCode);
    expect(codes.at(-2)).toBe(401);
    expect(codes.at(-1)).toBe(429);
  });

  it('is given by people who may edit contacts, in their own workspace', async () => {
    const c = await contact('Rules', 'same@client.test');
    const bare = await made('/v1/contacts', { name: 'No email' });
    expect((await call('POST', `/v1/contacts/${c.id}/portal`, undefined, viewer)).statusCode).toBe(403);
    expect((await call('DELETE', `/v1/contacts/${c.id}/portal`, undefined, viewer)).statusCode).toBe(403);
    for (const m of ['GET', 'POST', 'DELETE'] as const) expect((await call(m, `/v1/contacts/${c.id}/portal`, undefined, other)).statusCode).toBe(404);
    expect((await call('POST', `/v1/contacts/${bare.id}/portal`, undefined, owner)).statusCode).toBe(400);
    expect((await call('GET', `/v1/contacts/${c.id}/portal`, undefined, viewer)).json()).toEqual({ access: null });
    await invite(c.id);
    expect((await call('GET', `/v1/contacts/${c.id}/portal`, undefined, viewer)).json().access).toMatchObject({ email: 'same@client.test', active: true, ready: false });
  });
});

describe('what a client sees', () => {
  it('is only theirs, and never drafts, hidden steps or team notes', async () => {
    const [mine, theirs] = [await contact('Mine'), await contact('Theirs')];
    const project = await made('/v1/projects', { name: 'Site', contactId: mine.id, notes: 'secret note' });
    await made(`/v1/projects/${project.id}/milestones`, { id: newId(), name: 'Design', clientVisible: true });
    await made(`/v1/projects/${project.id}/milestones`, { id: newId(), name: 'Hidden step', clientVisible: false });
    const q = await sentQuote(mine.id, { notes: 'secret note' });
    const draft = await made('/v1/quotes', { title: 'Draft offer', contactId: mine.id, items });
    const inv = await made('/v1/invoices', { title: 'Advance', contactId: mine.id, items });
    expect((await call('POST', `/v1/contacts/${mine.id}/portal`, undefined, owner)).json().error.code).toBe('check_person'); // papers were sent before there was a login
    const [a, b] = [await join(mine.id), await join(theirs.id)];

    const seen = await client('GET', '', a);
    const page = seen.json() as PortalHome;
    expect(page.projects.map((p) => [p.name, p.milestones.map((m) => m.name)])).toEqual([['Site', ['Design']]]);
    expect(page.quotes.map((x) => x.title)).toEqual(['Website']);
    expect(page.invoices).toEqual([]);
    expect(seen.body).not.toMatch(/secret note|Hidden step|Draft offer/);
    expect((await client('GET', `/quotes/${q.id}`, a)).json()).toMatchObject({ kind: 'quote', title: 'Website' });
    for (const [url, cookie] of [[`/quotes/${draft.id}`, a], [`/invoices/${inv.id}`, a], [`/quotes/${q.id}`, b], [`/invoices/${q.id}`, a]] as const) {
      expect((await client('GET', url, cookie)).statusCode, url).toBe(404);
    }
    await call('PATCH', `/v1/invoices/${inv.id}`, { status: 'sent' }, owner);
    expect((await home(a)).invoices).toMatchObject([{ id: inv.id, status: 'sent' }]);
    expect((await client('GET', `/invoices/${inv.id}`, a)).json()).toMatchObject({ kind: 'invoice', title: 'Advance' });
    const away = (await call('POST', '/v1/contacts', { name: 'Away', email: 'away@client.test' }, other)).json();
    const link = tokenIn((await call('POST', `/v1/contacts/${away.id}/portal`, {}, other)).json());
    const abroad = cookieOf(await client('POST', '/link/use', '', { token: link, password: PASSWORD }));
    for (const url of [`/quotes/${q.id}`, `/invoices/${inv.id}`]) expect((await client('GET', url, abroad)).statusCode, url).toBe(404);
    // From before papers kept who they were for: the team checks those first.
    await pg.query('alter table quotes disable trigger user');
    await pg.query('alter table invoices disable trigger user');
    await pg.query('update quotes set parties = null where id = $1', [q.id]);
    await pg.query(`update invoices set parties = parties || '{"assumed": true}' where id = $1`, [inv.id]);
    await pg.query('alter table quotes enable trigger user');
    await pg.query('alter table invoices enable trigger user');
    expect([(await home(a)).quotes, (await home(a)).invoices]).toEqual([[], []]);
    for (const url of [`/quotes/${q.id}`, `/invoices/${inv.id}`]) expect((await client('GET', url, a)).statusCode, url).toBe(404);
    expect((await answer(a, { kind: 'quote', recordId: q.id, version: page.quotes[0]!.version, answer: 'accepted' })).statusCode).toBe(404);
    const none = await home(b);
    expect([none.projects, none.quotes, none.invoices]).toEqual([[], [], []]);
    // Moved to another client: gone for one, there for the other.
    await call('PATCH', `/v1/projects/${project.id}`, { contactId: theirs.id }, owner);
    expect((await home(a)).projects).toEqual([]);
    expect((await home(b)).projects).toHaveLength(1);
  });
});

describe('answers', () => {
  it('accepts a proposal once, as the version read, and tells the team', async () => {
    const [mine, theirs] = [await contact('Buyer'), await contact('Someone')];
    const [a, b] = [await join(mine.id), await join(theirs.id)];
    const q = await sentQuote(mine.id);
    const old = (await home(a)).quotes[0]!.version;
    await call('PATCH', `/v1/quotes/${q.id}`, { status: 'draft' }, owner);
    await call('PATCH', `/v1/quotes/${q.id}`, { title: 'Website and shop' }, owner);
    await call('PATCH', `/v1/quotes/${q.id}`, { status: 'sent' }, owner);
    const seen = (await call('GET', `/v1/quotes/${q.id}`, undefined, owner)).json();
    const say = { kind: 'quote', recordId: q.id, answer: 'accepted' };
    expect((await answer(a, { ...say, version: old })).json().error.code).toBe('stale');
    const { version } = (await home(a)).quotes[0]!;
    expect((await answer(b, { ...say, version })).statusCode).toBe(404);
    const id = newId();
    expect((await answer(a, { ...say, version, id })).statusCode).toBe(204);
    expect((await answer(a, { ...say, version, id })).statusCode).toBe(204); // a retry
    expect((await answer(a, { ...say, version, id, answer: 'declined' })).json().error.code).toBe('id_taken');
    expect((await answer(a, { ...say, version, answer: 'declined' })).json().error.code).toBe('answered');
    expect((await call('GET', `/v1/quotes/${q.id}`, undefined, owner)).json().status).toBe('accepted');
    // The team's page from before the answer does not replace it; a fresh one may.
    expect((await call('PATCH', `/v1/quotes/${q.id}`, { title: 'Late edit', expectedRevision: seen.revision }, owner)).json().error.code).toBe('stale');
    expect((await call('PATCH', `/v1/quotes/${q.id}`, { status: 'declined', expectedRevision: seen.revision }, owner)).json().error.code).toBe('stale');
    expect((await call('PATCH', `/v1/quotes/${q.id}`, { status: 'declined' }, owner)).json().error.code).toBe('stale');
    expect((await call('PATCH', `/v1/quotes/${q.id}`, { status: 'accepted', expectedRevision: seen.revision }, owner)).statusCode).toBe(200);
    const now = (await call('GET', `/v1/quotes/${q.id}`, undefined, owner)).json();
    expect((await call('PATCH', `/v1/quotes/${q.id}`, { notes: 'Called', expectedRevision: now.revision }, owner)).statusCode).toBe(200);
    const said = (await call('GET', `/v1/quotes/${q.id}/answers`, undefined, viewer)).json() as ClientAnswer[];
    expect(said).toMatchObject([{ signedAs: 'Buyer', subject: 'Website and shop', answer: 'accepted', current: true }]);
    const todo = ((await call('GET', '/v1/tasks', undefined, owner)).json() as TaskPage).items;
    expect(todo.filter((t) => t.title.startsWith('Buyer accepted')).map((t) => t.title)).toEqual(['Buyer accepted: Website and shop']);
    expect((await call('GET', `/v1/quotes/${q.id}/answers`, undefined, other)).statusCode).toBe(404);

    // Nor is it deleted by a page from before the answer.
    const latest = (await call('GET', `/v1/quotes/${q.id}`, undefined, owner)).json().revision;
    for (const query of ['', `?expectedRevision=${seen.revision}`]) expect((await call('DELETE', `/v1/quotes/${q.id}${query}`, undefined, owner)).json().error.code).toBe('stale');
    expect((await call('DELETE', `/v1/quotes/${q.id}?expectedRevision=x`, undefined, owner)).statusCode).toBe(400);
    for (let i = 0; i < 2; i++) expect((await call('DELETE', `/v1/quotes/${q.id}?expectedRevision=${latest}`, undefined, owner)).statusCode).toBe(204);

    const late = await sentQuote(mine.id, { validUntil: '2020-01-01' });
    const lateVersion = (await home(a)).quotes.find((x) => x.id === late.id)!.version;
    expect((await answer(a, { kind: 'quote', recordId: late.id, version: lateVersion, answer: 'accepted' })).json().error.code).toBe('expired');
  });

  it('counts one of two answers at once, and none from a page opened for whoever had it before', async () => {
    const [mine, next] = [await contact('First'), await contact('Next')];
    const [a, b] = [await join(mine.id), await join(next.id)];
    const q = await sentQuote(mine.id);
    const { version } = (await home(a)).quotes[0]!;
    const say = { kind: 'quote', recordId: q.id, answer: 'accepted' };
    for (const change of [{ status: 'draft' }, { contactId: next.id }, { status: 'sent' }]) expect((await call('PATCH', `/v1/quotes/${q.id}`, change, owner)).statusCode).toBe(200);
    const late = await answer(b, { ...say, version });
    expect([late.statusCode, late.json().error.code]).toEqual([409, 'stale']);
    const before = (await home(b)).quotes[0]!.version;
    for (const status of ['draft', 'sent']) await call('PATCH', `/v1/quotes/${q.id}`, { status }, owner);
    expect((await answer(b, { ...say, version: before })).json().error.code).toBe('stale'); // sent again, word for word the same
    const now = (await home(b)).quotes[0]!.version;
    // The test database takes one transaction at a time, so this shows the answers given, not the lock.
    const both = await Promise.all(['accepted', 'declined'].map((x) => answer(b, { ...say, answer: x, version: now })));
    expect(both.map((r) => r.statusCode).sort()).toEqual([204, 409]);
    expect((await call('GET', `/v1/quotes/${q.id}/answers`, undefined, owner)).json()).toHaveLength(1);
  });

  it('approves a milestone or asks for changes, and an edit asks again', async () => {
    const c = await contact('Approver');
    let a = await join(c.id);
    const p = await made('/v1/projects', { name: 'App', contactId: c.id });
    const step = newId();
    await made(`/v1/projects/${p.id}/milestones`, { id: step, name: 'Design', clientVisible: true });
    const now = async () => (await home(a)).projects[0]!.milestones[0];
    const say = { kind: 'milestone', recordId: step, version: (await now())!.version };
    expect((await answer(a, { ...say, answer: 'changes' })).statusCode).toBe(400);
    expect((await answer(a, { ...say, answer: 'accepted' })).statusCode).toBe(400);
    expect((await answer(a, { ...say, answer: 'changes', comment: 'Bigger logo' })).statusCode).toBe(204);
    expect((await answer(a, { ...say, answer: 'approved' })).statusCode).toBe(204);
    expect((await now())!.answer).toMatchObject({ answer: 'approved', current: true });
    await call('PATCH', `/v1/projects/${p.id}/milestones/${step}`, { name: 'Design v2' }, owner);
    expect((await now())!.answer).toMatchObject({ current: false });
    expect((await answer(a, { ...say, answer: 'approved' })).json().error.code).toBe('stale');
    expect(((await call('GET', `/v1/projects/${p.id}/answers`, undefined, owner)).json() as ClientAnswer[]).map((x) => [x.answer, x.comment, x.current])).toEqual([['approved', null, false], ['changes', 'Bigger logo', false]]);
    // Another person behind the same contact starts afresh, also from a page the first one left open.
    const approved = (await now())!.version;
    const first = newId();
    expect((await answer(a, { ...say, version: approved, answer: 'approved', id: first })).statusCode).toBe(204);
    expect(((await call('GET', `/v1/projects/${p.id}/answers`, undefined, owner)).json() as ClientAnswer[]).map((x) => x.current)).toEqual([true, false, false]);
    await call('PATCH', `/v1/contacts/${c.id}`, { email: 'successor@client.test' }, owner);
    const { url } = (await made(`/v1/contacts/${c.id}/portal`, { checkedEmail: 'successor@client.test' })) as IssuedPortalLink;
    a = cookieOf(await client('POST', '/link/use', '', { token: url.split('#')[1], password: PASSWORD }));
    expect((await now())!.answer).toBeNull();
    expect((await answer(a, { ...say, version: approved, answer: 'approved' })).json().error.code).toBe('stale');
    expect((await answer(a, { ...say, version: approved, answer: 'approved', id: first })).json().error.code).toBe('id_taken'); // not theirs to repeat
    expect((await answer(a, { ...say, version: (await now())!.version, answer: 'approved' })).statusCode).toBe(204);
    // So does whoever is let in again at the same address: the mailbox may have changed hands.
    const left = (await now())!.version;
    expect((await call('DELETE', `/v1/contacts/${c.id}/portal`, undefined, owner)).statusCode).toBe(204);
    a = await join(c.id);
    expect((await now())!.answer).toBeNull();
    expect((await answer(a, { ...say, version: left, answer: 'approved' })).json().error.code).toBe('stale');
    expect((await answer(a, { ...say, version: (await now())!.version, answer: 'approved' })).statusCode).toBe(204);
    // The next client's milestone, and one made anew with the old id, are not what was read.
    const next = await contact('Took over');
    const b = await join(next.id);
    const { version } = (await now())!;
    const latest = async () => ((await call('GET', `/v1/projects/${p.id}/answers`, undefined, owner)).json() as ClientAnswer[])[0]!.current;
    expect(await latest()).toBe(true);
    await call('PATCH', `/v1/projects/${p.id}`, { contactId: next.id }, owner);
    expect(await latest()).toBe(false); // the client it is for now has not said so
    expect((await answer(b, { ...say, version, answer: 'approved' })).json().error.code).toBe('stale');
    await call('PATCH', `/v1/projects/${p.id}`, { contactId: c.id }, owner);
    expect((await now())!.version).toBe(version);
    const seen = (await call('GET', `/v1/projects/${p.id}`, undefined, owner)).json().answers as number;
    expect(seen).toBeGreaterThan(1);
    for (const url of [`/v1/projects/${p.id}`, `/v1/projects/${p.id}/milestones/${step}`]) {
      for (const query of ['', `?answers=${seen - 1}`]) expect((await call('DELETE', url + query, undefined, owner)).json().error.code).toBe('stale');
      expect((await call('DELETE', `${url}?answers=x`, undefined, owner)).statusCode).toBe(400);
    }
    const kept = (await call('GET', `/v1/projects/${p.id}`, undefined, owner)).json();
    expect(kept.milestones).toHaveLength(1);
    for (let i = 0; i < 2; i++) expect((await call('DELETE', `/v1/projects/${p.id}/milestones/${step}?answers=${seen}`, undefined, owner)).statusCode).toBe(200);
    await made(`/v1/projects/${p.id}/milestones`, { id: step, name: 'Design', clientVisible: true });
    expect((await now())!.answer).toMatchObject({ current: false });
    expect((await answer(a, { ...say, answer: 'approved' })).json().error.code).toBe('stale');
    await call('PATCH', `/v1/projects/${p.id}/milestones/${step}`, { clientVisible: false }, owner);
    expect(await now()).toBeUndefined();
    expect((await answer(a, { ...say, version: '2', answer: 'approved' })).statusCode).toBe(404);
    for (let i = 0; i < 2; i++) expect((await call('DELETE', `/v1/projects/${p.id}?answers=${seen}`, undefined, owner)).statusCode).toBe(204);
  });
});

it('asks for a code too once the client turned that on', async () => {
  const meera = await contact('Meera');
  const cookie = await join(meera.id);
  const { userId } = await home(cookie);
  const setup = (await client('POST', '/2fa/setup', cookie, { userId })).json() as MfaSetup;
  expect(setup.qrSvg).toContain('<svg');
  const bits = [...setup.secret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const secret = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  // A code works once, so each use takes the next one. The clock is read once: it may move on halfway, and a step early or late still counts.
  const start = currentStep();
  const code = (ahead = 0) => totpAt(secret, start + ahead);
  const turn = (to: string, value: string, by = cookie) => client('POST', `/2fa/${to}`, by, { userId, code: value });
  const signIn = (over: object = {}) => client('POST', '/sign-in', '', { workspaceId: ws, email: meera.email, password: PASSWORD, ...over });
  const bad = code() === '000000' ? '000001' : '000000';
  expect([(await turn('enable', 'abc')).statusCode, (await turn('enable', bad)).statusCode, (await turn('enable', code(), '')).statusCode]).toEqual([400, 401, 401]);
  expect((await signIn()).statusCode).toBe(200);
  expect((await turn('enable', code())).statusCode).toBe(204);
  expect((await home(cookie)).mfa).toBe(true);
  expect((await client('POST', '/2fa/setup', cookie, { userId })).json().error.code).toBe('mfa_enabled');
  // Someone else signed in from a second tab: the page of the first changes nothing for them.
  const second = await join((await contact('Second')).id);
  expect((await client('POST', '/2fa/setup', second, { userId })).json().error.code).toBe('other_client');
  for (const to of ['enable', 'disable']) expect((await turn(to, code(), second)).json().error.code).toBe('other_client');
  expect((await client('POST', '/2fa/setup', cookie)).statusCode).toBe(400);
  expect((await call('GET', `/v1/contacts/${meera.id}/portal`, undefined, viewer)).json().access.mfa).toBe(true);

  expect((await signIn({ password: 'wrong password', code: code(1) })).json().error.code).toBe('invalid_credentials');
  expect((await signIn()).json().error.code).toBe('mfa_needed');
  expect(portalSignInCodeInput.parse({ code: code() })).toEqual({ code: code() }); // all the sign-in form has
  expect((await signIn({ code: bad })).json().error.code).toBe('mfa_invalid');
  expect((await signIn({ code: code() })).json().error.code).toBe('mfa_invalid'); // spent
  const now = code(1);
  expect((await Promise.all([signIn({ code: now }), signIn({ code: now })])).map((r) => r.statusCode).sort()).toEqual([200, 401]);
  // The client can turn it off too, with a code that was not used yet. Before the reset below: that ends this session.
  for (const value of [bad, now]) {
    const said = await turn('disable', value);
    expect([said.statusCode, said.json().error.code]).toEqual([401, 'mfa_invalid']);
  }
  // A reset link sets a password but does not sign in.
  const reset = await client('POST', '/link/use', '', { token: await invite(meera.id), password: PASSWORD });
  expect([reset.statusCode, reset.json()]).toEqual([200, { workspaceId: ws }]);
  expect(reset.cookies).toMatchObject([{ name: 'portal_session', value: '', maxAge: 0, path: '/' }]);

  const clear = (token: string) => call('DELETE', `/v1/contacts/${meera.id}/portal/2fa`, undefined, token);
  expect([(await clear(viewer)).statusCode, (await clear(other)).statusCode, (await clear(owner)).statusCode, (await clear(owner)).statusCode]).toEqual([403, 404, 204, 204]);
  expect((await signIn()).statusCode).toBe(200);
});

it('the progress line shows the newest record of each step, and only to their workspace', async () => {
  const c = await contact('Farah');
  const at = async () => (await journey(c.id, viewer)).json() as Journey;
  expect(await at()).toEqual({ lead: null, quote: null, contract: null, project: null, portal: { invited: false, ready: false }, invoices: { sent: 0, paid: 0, overdue: 0, nextId: null } });

  const q = await sentQuote(c.id);
  const p = await made('/v1/projects', { name: 'Shop', contactId: c.id });
  await invite(c.id);
  const bill = async () => {
    const i = await made('/v1/invoices', { title: 'Shop', contactId: c.id, items });
    await pg.query(`update invoices set status = 'sent', issued_at = now(), fy = 2026, seq = (select coalesce(max(seq), 0) + 1 from invoices where workspace_id = $1), due_on = '2026-01-01' where id = $2`, [ws, i.id]);
    return i.id as string;
  };
  const first = await bill();
  expect(await at()).toMatchObject({
    quote: { id: q.id, status: 'sent' }, project: { id: p.id, status: 'planning', progress: 0 },
    portal: { invited: true, ready: false }, invoices: { sent: 1, paid: 0, overdue: 1, nextId: first },
  });
  await made('/v1/invoices', { title: 'A draft does not count', contactId: c.id, items });
  await join(c.id);
  await pg.query(`update invoices set status = 'paid', paid_at = now() where id = $1`, [first]);
  expect(await at()).toMatchObject({ portal: { invited: true, ready: true }, invoices: { sent: 1, paid: 1, overdue: 0, nextId: null } });
  const second = await made('/v1/quotes', { title: 'Second', contactId: c.id, items });
  const later = await made('/v1/projects', { name: 'Second', contactId: c.id });
  const paper = await made('/v1/contracts', { id: newId(), title: 'Second', contactId: c.id });
  expect(await at()).toMatchObject({ quote: { id: second.id }, project: { id: later.id }, contract: { id: paper.id, status: 'draft' } });
  expect((await call('DELETE', `/v1/quotes/${second.id}`, undefined, owner)).statusCode).toBe(204);
  expect((await at()).quote!.id).toBe(q.id);

  expect((await journey(c.id, other)).statusCode).toBe(404);
  expect((await journey('nope')).statusCode).toBe(404);
});
