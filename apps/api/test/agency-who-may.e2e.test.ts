import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import type { Agency, Me, Member } from '@c2b/schemas';
import { testApp } from './helpers.js';

// Everyone who can be in a client's workspace, against everything the agency and team pages can ask for.

let app: NestFastifyApplication;
let ip = 0;
const PASSWORD = 'long enough pass';
const WHO = ['agency owner', 'agency admin', 'client owner', 'client admin', 'client member', 'client viewer', 'other agency', 'nobody'] as const;
type Who = (typeof WHO)[number];
const token = {} as Record<Who, string>;
const id = {} as Record<Who, string>;
let home = '';
let clinic = '';
const call = (who: Who, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object) =>
  app.inject({ method, url, payload: body, remoteAddress: `10.48.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`, headers: token[who] ? { authorization: `Bearer ${token[who]}` } : {} });
const go = (who: Who, workspaceId: string) => call(who, 'POST', '/v1/auth/switch-workspace', { workspaceId });
const mail = (who: Who) => `${who.replace(' ', '.')}@may.test`;
const invite = async (by: Who, who: Who, role: string) => {
  const { inviteUrl } = (await call(by, 'POST', '/v1/invitations', { email: mail(who), role })).json();
  token[who] = (await call('nobody', 'POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: who, password: PASSWORD })).json().token;
};

beforeAll(async () => {
  ({ app } = await testApp());
  for (const who of ['agency owner', 'other agency'] as const) {
    token[who] = (await call('nobody', 'POST', '/v1/auth/sign-up', { name: who, email: mail(who), password: PASSWORD, workspaceName: who })).json().token;
  }
  home = ((await call('agency owner', 'GET', '/v1/auth/me')).json() as Me).workspace.id;
  await invite('agency owner', 'agency admin', 'member');
  clinic = newId();
  await call('agency owner', 'POST', '/v1/agency/accounts', { id: clinic, name: 'Clinic', snapshotId: null });
  await call('agency owner', 'POST', '/v1/agency/people', { userId: ((await call('agency admin', 'GET', '/v1/auth/me')).json() as Me).user.id, role: 'admin' });
  await go('agency owner', clinic);
  await go('agency admin', clinic);
  await invite('agency owner', 'client owner', 'admin');
  const me = (await call('client owner', 'GET', '/v1/auth/me')).json() as Me;
  await call('agency owner', 'PATCH', `/v1/members/${me.user.id}`, { role: 'owner' });
  await invite('client owner', 'client admin', 'admin');
  await invite('client owner', 'client member', 'member');
  await invite('client owner', 'client viewer', 'viewer');
  for (const who of WHO) if (token[who]) id[who] = ((await call(who, 'GET', '/v1/auth/me')).json() as Me).user.id;
});
afterAll(() => app?.close());

it('answers each of them as the roles say, on every route', async () => {
  const none = newId();
  // What gets past the role finds nothing there, or a bad request, so nothing changes. In the order of WHO.
  const table: [string, 'GET' | 'POST' | 'PATCH' | 'DELETE', string, object | undefined, number[]][] = [
    ['see the agency', 'GET', '/v1/agency', undefined, [200, 200, 403, 403, 403, 403, 200, 401]],
    ['add to the agency', 'POST', '/v1/agency/people', { userId: none, role: 'admin' }, [404, 403, 403, 403, 403, 403, 404, 401]],
    ['take out of the agency', 'DELETE', `/v1/agency/people/${none}`, undefined, [404, 403, 403, 403, 403, 403, 404, 401]],
    ['delete a snapshot', 'DELETE', `/v1/agency/snapshots/${none}`, undefined, [404, 404, 403, 403, 403, 403, 404, 401]],
    ['push a snapshot', 'POST', `/v1/agency/snapshots/${none}/push`, { workspaceIds: [clinic] }, [404, 404, 403, 403, 403, 403, 404, 401]],
    ['start from a snapshot', 'POST', '/v1/agency/accounts', { id: newId(), name: 'X', snapshotId: none }, [404, 404, 403, 403, 403, 403, 404, 401]],
    ['see the team', 'GET', '/v1/members', undefined, [200, 200, 200, 200, 200, 200, 200, 401]],
    ['see invitations', 'GET', '/v1/invitations', undefined, [200, 200, 200, 200, 403, 403, 200, 401]],
    ['change a role', 'PATCH', `/v1/members/${none}`, { role: 'viewer' }, [404, 404, 404, 404, 403, 403, 404, 401]],
    ['put someone out', 'DELETE', `/v1/members/${none}`, undefined, [404, 404, 404, 404, 403, 403, 404, 401]],
    ['cancel an invitation', 'DELETE', `/v1/invitations/${none}`, undefined, [404, 404, 404, 404, 403, 403, 404, 401]],
    ['invite', 'POST', '/v1/invitations', { email: 'not an address', role: 'viewer' }, [400, 400, 400, 400, 400, 400, 400, 401]],
    ['invite someone who is in', 'POST', '/v1/invitations', { email: mail('client viewer'), role: 'viewer' }, [409, 409, 409, 409, 403, 403, 201, 401]],
    ['put out the client’s owner', 'DELETE', `/v1/members/${id['client owner']}`, undefined, [-1, 403, -1, 403, 403, 403, 404, 401]],
    ['lower the client’s owner', 'PATCH', `/v1/members/${id['client owner']}`, { role: 'viewer' }, [-1, 403, -1, 403, 403, 403, 404, 401]],
    ['make themselves owner', 'PATCH', '/v1/members/SELF', { role: 'owner' }, [-1, 403, -1, 403, 403, 403, -1, 401]],
  ];
  const wrong: string[] = [];
  for (const [what, method, url, body, want] of table) {
    for (const [i, who] of WHO.entries()) {
      if (want[i] === -1) continue; // allowed, and tried on its own below
      const got = (await call(who, method, url.replace('SELF', id[who] ?? none), body)).statusCode;
      if (got !== want[i]) wrong.push(`${who} ${what}: ${got}, should be ${want[i]}`);
    }
  }
  expect(wrong).toEqual([]);
});

it('gives the agency only its own workspaces, and the client no names of its other clients', async () => {
  const second = newId();
  await call('agency owner', 'POST', '/v1/agency/accounts', { id: second, name: 'Rival clinic', snapshotId: null });
  expect(((await call('agency owner', 'GET', '/v1/agency')).json() as Agency).accounts.map((a) => a.id)).toEqual([home, clinic, second]);
  expect(((await call('other agency', 'GET', '/v1/agency')).json() as Agency).accounts).toHaveLength(1);
  // Someone else's creation, guessed right, is not confirmed to another agency.
  expect((await call('other agency', 'POST', '/v1/agency/accounts', { id: second, name: 'Rival clinic', snapshotId: null })).json().error.code).toBe('id_taken');
  expect((await call('agency owner', 'POST', '/v1/agency/accounts', { id: second, name: 'Rival clinic', snapshotId: null })).statusCode).toBe(200);
  for (const who of ['client owner', 'client admin', 'client member', 'client viewer', 'other agency'] as const) {
    // The same answer as for one that does not exist.
    const [theirs, none] = [await go(who, second), await go(who, newId())];
    expect([theirs.statusCode, theirs.json()], who).toEqual([403, none.json()]);
    expect(((await call(who, 'GET', '/v1/auth/me')).json() as Me).workspaces.map((w) => w.name).join(), who).not.toContain('Rival');
  }
});

it('lets the client take back its workspace from the agency, and keep it', async () => {
  // Their owner lowers the agency's owner, who can then neither bring people in nor change anyone.
  expect((await call('client owner', 'PATCH', `/v1/members/${id['agency owner']}`, { role: 'viewer' })).statusCode).toBeLessThan(300);
  expect((await call('agency owner', 'PATCH', `/v1/members/${id['client owner']}`, { role: 'viewer' })).statusCode).toBe(403);
  expect((await call('agency owner', 'POST', '/v1/invitations', { email: 'more@may.test', role: 'viewer' })).statusCode).toBe(403);
  // Then puts both out. The client's people all stay.
  for (const who of ['agency owner', 'agency admin'] as const) expect((await call('client owner', 'DELETE', `/v1/members/${id[who]}`)).statusCode).toBeLessThan(300);
  for (const who of ['agency owner', 'agency admin'] as const) expect((await go(who, clinic)).statusCode, who).not.toBeLessThan(300);
  const left = ((await call('client owner', 'GET', '/v1/members')).json() as Member[]).map((m) => m.userId).sort();
  expect(left).toEqual([id['client owner'], id['client admin'], id['client member'], id['client viewer']].sort());
});
