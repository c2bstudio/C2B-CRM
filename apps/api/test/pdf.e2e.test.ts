import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { newId } from '@c2b/db';
import type { PrintDocument } from '@c2b/schemas';
import { PdfService } from '../src/documents/pdf.service.js';
import { testApp, testConfig } from './helpers.js';

/** Stands in for the browser. */
class FakePrinter extends PdfService {
  printed: PrintDocument[] = [];
  most = 0;
  now = 0;
  fail = false;
  protected override async print(doc: PrintDocument): Promise<Buffer> {
    this.most = Math.max(this.most, ++this.now);
    await new Promise((r) => setTimeout(r, 20));
    this.now--;
    if (this.fail) throw new Error('no browser');
    this.printed.push(doc);
    return Buffer.from(`%PDF ${doc.title}`);
  }
}
const doc = (title: string) => ({ kind: 'invoice', number: '2026-27/0001', title }) as PrintDocument;

describe('PDFs', () => {
  const printer = () => new FakePrinter(testConfig({ CHROMIUM_PATH: 'chromium' }));

  it('are printed once for the same document, two at a time, and refused when too many wait', async () => {
    const p = printer();
    const [a, b] = await Promise.all([p.make(doc('A')), p.make(doc('A'))]);
    expect([a.name, a.body.toString(), b.body.toString(), p.printed.length]).toEqual(['2026-27-0001.pdf', '%PDF A', '%PDF A', 1]);
    await p.make(doc('B'));
    expect(p.printed.length).toBe(2);
    const many = await Promise.allSettled(Array.from({ length: 14 }, (_, i) => p.make(doc(`${i}`))));
    expect(many.filter((m) => m.status === 'rejected').length).toBe(2);
    expect([p.most, p.now]).toEqual([2, 0]);
  });

  it('are tried again after a failure', async () => {
    const p = printer();
    p.fail = true;
    await expect(p.make(doc('A'))).rejects.toThrow();
    p.fail = false;
    expect((await p.make(doc('A'))).body.toString()).toBe('%PDF A');
  });
});

describe('PDF downloads', () => {
  let app: NestFastifyApplication;
  let ip = 0;
  const call = (method: 'GET' | 'POST' | 'PATCH', url: string, body?: object, token?: string) =>
    app.inject({ method, url, payload: body, remoteAddress: `10.37.0.${++ip}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
  const signUp = async (name: string) => (await call('POST', '/v1/auth/sign-up', { name, email: `${name}@pdf.test`, password: 'long enough pass', workspaceName: `${name} Studio` })).json().token as string;

  beforeAll(async () => {
    ({ app } = await testApp({ config: { CHROMIUM_PATH: 'chromium' } }));
    vi.spyOn(PdfService.prototype as unknown as { print(d: PrintDocument): Promise<Buffer> }, 'print').mockImplementation(async (d) => Buffer.from(`%PDF ${d.title}`));
  });
  afterAll(async () => { vi.restoreAllMocks(); await app?.close(); });

  it('go to the team and to whoever holds a link, and to nobody else', async () => {
    const [owner, other] = [await signUp('ravi'), await signUp('other')];
    const contactId = (await call('POST', '/v1/contacts', { name: 'Asha' }, owner)).json().id;
    const id = newId();
    await call('POST', '/v1/invoices', { id, title: 'Website', contactId, items: [{ description: 'x', qty: 1, unitPaise: 100, taxRateBp: 0 }] }, owner);
    await call('PATCH', `/v1/invoices/${id}`, { status: 'sent' }, owner);
    const got = await call('GET', `/v1/invoices/${id}/pdf`, undefined, owner);
    expect([got.statusCode, got.headers['content-type'], got.body]).toEqual([200, 'application/pdf', '%PDF Website']);
    expect(got.headers['content-disposition']).toMatch(/^attachment; filename="[\w-]+\.pdf"$/);
    expect((await call('GET', `/v1/invoices/${id}/pdf`, undefined, other)).statusCode).toBe(404);
    expect((await call('GET', `/v1/invoices/${id}/pdf`)).statusCode).toBe(401);
    expect((await call('GET', `/v1/portal/invoices/${id}/pdf`, undefined, owner)).statusCode).toBe(401);
    expect((await call('GET', `/v1/billing/charges/${id}/pdf`, undefined, owner)).statusCode).toBe(404);
    const { url } = (await call('POST', `/v1/invoices/${id}/links`, { days: 7 }, owner)).json();
    const shared = await call('POST', '/v1/shared-documents/pdf', { token: url.split('#')[1] });
    expect([shared.statusCode, shared.body]).toEqual([200, '%PDF Website']);
    expect((await call('POST', '/v1/shared-documents/pdf', { token: 'A'.repeat(43) })).statusCode).toBe(404);
    const [link] = (await call('GET', `/v1/invoices/${id}/links`, undefined, owner)).json();
    await app.inject({ method: 'DELETE', url: `/v1/invoices/${id}/links/${link.id}`, headers: { authorization: `Bearer ${owner}` } });
    expect((await call('POST', '/v1/shared-documents/pdf', { token: url.split('#')[1] })).statusCode).toBe(404);
  });

  it('go to the client in their own portal, and to no other client', async () => {
    const owner = await signUp('mira');
    const join = async (name: string) => {
      const c = (await call('POST', '/v1/contacts', { name, email: `${name}@client.test` }, owner)).json();
      const { url } = (await call('POST', `/v1/contacts/${c.id}/portal`, { checkedEmail: c.email }, owner)).json();
      const used = await call('POST', '/v1/portal/link/use', { token: url.split('#')[1], password: 'long enough pass' });
      return { id: c.id as string, cookie: used.cookies.find((k) => k.name === 'portal_session')!.value };
    };
    const [asha, bala] = [await join('asha'), await join('bala')];
    const items = [{ description: 'x', qty: 1, unitPaise: 100, taxRateBp: 0 }];
    for (const kind of ['invoices', 'quotes']) {
      const { id } = (await call('POST', `/v1/${kind}`, { title: `Site ${kind}`, contactId: asha.id, items }, owner)).json();
      const pdf = (cookie: string) => app.inject({ method: 'GET', url: `/v1/portal/${kind}/${id}/pdf`, remoteAddress: `10.37.0.${++ip}`, cookies: { portal_session: cookie } });
      expect((await pdf(asha.cookie)).statusCode, kind).toBe(404); // a draft
      await call('PATCH', `/v1/${kind}/${id}`, { status: 'sent' }, owner);
      const got = await pdf(asha.cookie);
      expect([got.statusCode, got.headers['content-type'], got.body]).toEqual([200, 'application/pdf', `%PDF Site ${kind}`]);
      expect((await pdf(bala.cookie)).statusCode, kind).toBe(404);
    }
  });
});
