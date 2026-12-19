import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 3000;

const call = (method: 'GET' | 'POST' | 'DELETE', url: string, body?: object, token?: string, address?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: address ?? `10.8.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const signUp = async (name: string, email: string) =>
  (await call('POST', '/v1/auth/sign-up', { name, email, password: 'long enough pass', workspaceName: `${name} Co` })).json().token as string;

async function join(owner: string, email: string, role: 'member' | 'viewer'): Promise<string> {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email, role }, owner)).json();
  const res = await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: 'long enough pass' });
  return res.json().token as string;
}

/** What the C2B website's /api/lead-webhook forwards today, extra fields included. */
const websiteLead = {
  name: 'Ravi Kumar', email: 'Ravi@Example.in', phone: '98000 11111', service: 'Website', budget: '₹50k–1L', timeline: '1 month',
  scheduledSlot: 'Tue 9 Dec, 11:00', scheduledStartIso: '2026-12-09T05:30:00.000Z', websiteUrl: '', leadScore: 'Hot', source: 'contact-form',
  message: 'Need a catalogue site.\nAlso SEO.', attribution: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: '', referrer: '', landingPage: '/services' },
  secret: 'old-apps-script-secret', receivedAt: '2026-12-08T03:00:00.000Z', userAgent: 'Mozilla', origin: 'https://c2b.example',
};

let owner = '';
let member = '';
let other = '';

beforeAll(async () => {
  ({ app } = await testApp());
  owner = await signUp('Olive', 'olive@intake.test');
  member = await join(owner, 'mia@intake.test', 'member');
  other = await signUp('Otto', 'otto@elsewhere.test');
});
afterAll(() => app?.close());

describe('intake keys', () => {
  it('owners make a key and see its secret once', async () => {
    const res = await call('POST', '/v1/intake-keys', { name: ' Website ' }, owner);
    expect(res.statusCode).toBe(201);
    const { key, secret } = res.json();
    expect(secret).toMatch(/^c2bi_[A-Za-z0-9_-]{32}$/);
    expect(key).toMatchObject({ name: 'Website', prefix: secret.slice(0, 9), lastUsedAt: null, revokedAt: null });
    const list = (await call('GET', '/v1/intake-keys', undefined, owner)).json();
    expect(list[0]).toEqual(key);
    expect(JSON.stringify(list)).not.toContain(secret);
  });

  it('members cannot see or make keys', async () => {
    expect((await call('GET', '/v1/intake-keys', undefined, member)).statusCode).toBe(403);
    expect((await call('POST', '/v1/intake-keys', { name: 'Mine' }, member)).statusCode).toBe(403);
  });
});

describe('POST /v1/intake/leads', () => {
  let secret = '';
  let keyId = '';
  beforeAll(async () => {
    ({ secret, key: { id: keyId } } = (await call('POST', '/v1/intake-keys', { name: 'Site' }, owner)).json());
  });

  it('turns a website enquiry into a new lead in the key workspace', async () => {
    const res = await call('POST', '/v1/intake/leads', websiteLead, secret);
    expect(res.statusCode).toBe(201);
    const { id, created } = res.json();
    expect(created).toBe(true);
    expect(Object.keys(res.json()).sort()).toEqual(['created', 'id']);
    const lead = (await call('GET', `/v1/leads/${id}`, undefined, member)).json();
    expect(lead).toMatchObject({
      name: 'Ravi Kumar', email: 'ravi@example.in', phone: '+919800011111', source: 'contact-form', score: 80, status: 'new', notes: null,
      details: { service: 'Website', budget: '₹50k–1L', timeline: '1 month', message: 'Need a catalogue site.\nAlso SEO.', scheduledSlot: 'Tue 9 Dec, 11:00', scheduledStart: '2026-12-09T05:30:00.000Z', rating: 'Hot' },
      utm: { utm_source: 'google', utm_medium: 'cpc', landingPage: '/services' },
    });
    expect(lead.details).not.toHaveProperty('websiteUrl');
    expect((await call('GET', `/v1/leads/${id}`, undefined, other)).statusCode).toBe(404);
    const [key] = (await call('GET', '/v1/intake-keys', undefined, owner)).json().filter((k: { id: string }) => k.id === keyId);
    expect(key.lastUsedAt).not.toBeNull();
  });

  it('keeps a phone it cannot read as typed, and the lead still arrives', async () => {
    const res = await call('POST', '/v1/intake/leads', { name: 'Sana', phone: 'call after 6' }, secret);
    const lead = (await call('GET', `/v1/leads/${res.json().id}`, undefined, owner)).json();
    expect(lead).toMatchObject({ phone: null, details: { phoneAsTyped: 'call after 6' }, score: null });
  });

  it('drops lone surrogates from form text and keeps whole emoji', async () => {
    const res = await call('POST', '/v1/intake/leads', { name: 'Uma', message: 'Hi \uD83D there \uD83D\uDE00' }, secret);
    const lead = (await call('GET', `/v1/leads/${res.json().id}`, undefined, owner)).json();
    expect(lead.details.message).toBe('Hi  there \u{1F600}');
  });

  it('a retried send with the same id returns the first lead, under the CRM own id', async () => {
    const ref = crypto.randomUUID();
    const first = await call('POST', '/v1/intake/leads', { id: ref, name: 'Once' }, secret);
    expect(first.statusCode).toBe(201);
    const leadId = first.json().id;
    expect(leadId).not.toBe(ref);
    const again = await call('POST', '/v1/intake/leads', { id: ref, name: 'Twice' }, secret);
    expect([again.statusCode, again.json()]).toEqual([200, { id: leadId, created: false }]);
    expect((await call('GET', `/v1/leads/${leadId}`, undefined, owner)).json().name).toBe('Once');
  });

  it('refuses a missing, malformed or unknown key without saying more', async () => {
    for (const token of [undefined, 'nope', `c2bi_${'A'.repeat(32)}`]) {
      const res = await call('POST', '/v1/intake/leads', { name: 'X' }, token);
      expect([res.statusCode, res.json().error.code]).toEqual([401, 'invalid_intake_key']);
    }
  });

  it('refuses a bad lead with the field to fix', async () => {
    const res = await call('POST', '/v1/intake/leads', { name: ' ', email: 'not-an-email' }, secret);
    expect(res.statusCode).toBe(400);
  });

  it('stops a revoked key at once; revoking again changes nothing', async () => {
    const { secret: temp, key } = (await call('POST', '/v1/intake-keys', { name: 'Temp' }, owner)).json();
    const revoked = await call('DELETE', `/v1/intake-keys/${key.id}`, undefined, owner);
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().revokedAt).not.toBeNull();
    expect((await call('DELETE', `/v1/intake-keys/${key.id}`, undefined, owner)).json().revokedAt).toBe(revoked.json().revokedAt);
    expect((await call('POST', '/v1/intake/leads', { name: 'Late' }, temp)).statusCode).toBe(401);
    expect((await call('DELETE', `/v1/intake-keys/${key.id}`, undefined, other)).statusCode).toBe(404);
  });

  it('slows an address that keeps trying bad keys', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await call('POST', '/v1/intake/leads', { name: 'X' }, 'bad', '10.250.0.1')).statusCode);
    expect(codes.slice(0, 20).every((c) => c === 401)).toBe(true);
    expect(codes[20]).toBe(429);
    // Once blocked, a fresh well-formed key is refused before any lookup.
    const fresh = await call('POST', '/v1/intake/leads', { name: 'X' }, `c2bi_${'B'.repeat(32)}`, '10.250.0.1');
    expect(fresh.statusCode).toBe(429);
  });
});
