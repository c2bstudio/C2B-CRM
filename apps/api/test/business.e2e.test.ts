import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;

const call = (method: 'GET' | 'POST' | 'PATCH', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.12.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const PASSWORD = 'long enough pass';
let owner = '';

async function join(role: 'admin' | 'member' | 'viewer', email: string): Promise<string> {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email, role }, owner)).json();
  return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD })).json().token;
}

beforeAll(async () => {
  ({ app, pg } = await testApp());
  owner = (await call('POST', '/v1/auth/sign-up', { name: 'Ravi', email: 'ravi@biz.test', password: PASSWORD, workspaceName: 'Ravi Studio' })).json().token;
});
afterAll(() => app?.close());

describe('business profile', () => {
  it('starts with the workspace name and Indian defaults', async () => {
    const b = (await call('GET', '/v1/business', undefined, owner)).json();
    expect(b).toMatchObject({
      name: 'Ravi Studio', legalName: null, website: null, phone: null, email: null, industry: null, gstin: null,
      address: {}, timezone: 'Asia/Kolkata', currency: 'INR',
    });
  });

  it('saves what an owner sends, cleaning up what people type', async () => {
    const res = await call('PATCH', '/v1/business', {
      legalName: ' Ravi Studio Pvt Ltd ', website: 'ravistudio.in', phone: '+91 80 4000 1234', email: 'Hello@RaviStudio.in',
      industry: 'Design studio', gstin: '29abcde1234f1z5', currency: 'USD', timezone: 'Asia/Dubai',
      address: { line1: '12 MG Road', line2: '', city: 'Bengaluru', state: 'Karnataka', postalCode: '560001', country: 'India' },
    }, owner);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      legalName: 'Ravi Studio Pvt Ltd', website: 'https://ravistudio.in', phone: '+918040001234', email: 'hello@ravistudio.in',
      industry: 'Design studio', gstin: '29ABCDE1234F1Z5', currency: 'USD', timezone: 'Asia/Dubai',
      address: { line1: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', postalCode: '560001', country: 'India' },
    });
    const cleared = (await call('PATCH', '/v1/business', { legalName: '', gstin: null, address: {} }, owner)).json();
    expect(cleared).toMatchObject({ legalName: null, gstin: null, address: {}, website: 'https://ravistudio.in' });
  });

  it('shows a new name in the session at once', async () => {
    await call('PATCH', '/v1/business', { name: 'Ravi Design Co' }, owner);
    expect((await call('GET', '/v1/auth/me', undefined, owner)).json().workspace.name).toBe('Ravi Design Co');
  });

  it('rejects a bad GSTIN, website, phone, email, time zone, currency and a blank name', async () => {
    for (const body of [
      { gstin: '29ABCDE1234F1Z' }, { website: 'not a site' }, { website: 'https://example.com:abc' }, { phone: '12345' }, { email: 'nope' },
      { timezone: 'Mars/Base' }, { currency: 'XYZ' }, { name: '  ' }, { address: { postalCode: '1'.repeat(13) } },
    ]) {
      const res = await call('PATCH', '/v1/business', body, owner);
      expect([JSON.stringify(body), res.statusCode]).toEqual([JSON.stringify(body), 400]);
    }
  });

  it('lets an admin edit, and members and viewers only read', async () => {
    const admin = await join('admin', 'admin@biz.test');
    expect((await call('PATCH', '/v1/business', { industry: 'Consulting' }, admin)).statusCode).toBe(200);
    for (const [role, email] of [['member', 'member@biz.test'], ['viewer', 'viewer@biz.test']] as const) {
      const token = await join(role, email);
      expect((await call('GET', '/v1/business', undefined, token)).json().industry).toBe('Consulting');
      const res = await call('PATCH', '/v1/business', { industry: 'Hacked' }, token);
      expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, 'forbidden']);
    }
    expect((await call('GET', '/v1/business', undefined, owner)).json().industry).toBe('Consulting');
  });

  it('audits which fields changed, never their values', async () => {
    const { rows } = await pg.query<{ diff: { fields: string[] } }>(
      `select diff from audit_logs where action = 'business.updated' order by created_at`);
    expect(rows[0]!.diff.fields.sort()).toEqual(['address', 'currency', 'email', 'gstin', 'industry', 'legalName', 'phone', 'timezone', 'website']);
    expect(JSON.stringify(rows)).not.toMatch(/ravistudio|29ABCDE|MG Road/i);
  });

  it('refuses a save from a stale page, so two tabs cannot overwrite each other', async () => {
    const opened = (await call('GET', '/v1/business', undefined, owner)).json().revision as number;
    const first = await call('PATCH', '/v1/business', { legalName: 'Tab One Pvt Ltd', address: { line1: '1 Main St', city: 'Pune' }, expectedRevision: opened }, owner);
    expect([first.statusCode, first.json().revision]).toEqual([200, opened + 1]);
    const second = await call('PATCH', '/v1/business', { legalName: 'Tab Two Pvt Ltd', expectedRevision: opened }, owner);
    expect([second.statusCode, second.json().error.code]).toEqual([409, 'business_changed']);
    expect((await call('GET', '/v1/business', undefined, owner)).json().legalName).toBe('Tab One Pvt Ltd');
    const empty = await call('PATCH', '/v1/business', { expectedRevision: opened }, owner);
    expect([empty.statusCode, empty.json().error.code]).toEqual([409, 'business_changed']);
    // A retry of the first save, whose answer was lost, is not a conflict.
    const retry = await call('PATCH', '/v1/business', { legalName: 'Tab One Pvt Ltd', address: { line1: '1 Main St', city: 'Pune' }, expectedRevision: opened }, owner);
    expect([retry.statusCode, retry.json().revision]).toEqual([200, opened + 1]);
  });

  it('needs a session', async () => {
    expect((await call('GET', '/v1/business')).statusCode).toBe(401);
  });
});
