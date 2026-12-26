import type { PGlite } from '@electric-sql/pglite';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { newId, type EmailContent } from '@c2b/db';
import type { PublicForm } from '@c2b/schemas';
import { AuthService } from '../src/auth/auth.service.js';
import { isDisposable } from '../src/auth/disposable.js';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let pg: PGlite;
let ip = 0;
let n = 0;
const honest = (body: Record<string, string>) => new Response(JSON.stringify(body.response ? { success: true } : { success: false, 'error-codes': ['missing-input-response'] }));
let answer: (body: Record<string, string>) => Response | Promise<Response> = honest;
const asked: { url: string; body: Record<string, string> }[] = [];
const call = (method: 'GET' | 'POST', url: string, body?: object, token = '') =>
  app.inject({ method, url, payload: body, remoteAddress: `10.57.0.${(++ip % 250) + 1}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
const signUp = (over: object = {}) => call('POST', '/v1/auth/sign-up', { name: 'Nila', email: `nila${++n}@studio.test`, password: 'long enough pass', workspaceName: 'Nila Studio', turnstile: 'token', ...over });
const links = async () => (await pg.query<{ content: EmailContent }>("select content from emails where kind = 'verify_email' order by created_at, id")).rows.map((r) => r.content.button!.url.split('#')[1]!);

beforeAll(async () => {
  ({ app, pg } = await testApp({ config: { EMAIL_FROM: 'crm@mail.example.com', TURNSTILE_SECRET_KEY: 'bot-secret' } }));
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => { const body = JSON.parse(String(init.body)) as Record<string, string>; asked.push({ url, body }); return answer(body); });
});
afterEach(() => { answer = honest; });
afterAll(async () => { vi.unstubAllGlobals(); await app?.close(); });

it('takes a person from sign-up to a confirmed address and an invitation', async () => {
  const token = (await signUp()).json().token as string;
  expect(asked.at(-1)).toMatchObject({ url: 'https://challenges.cloudflare.com/turnstile/v0/siteverify', body: { secret: 'bot-secret', response: 'token' } });
  expect((await call('GET', '/v1/auth/me', undefined, token)).json().confirmEmail).toBe(true);
  // The first lead needs no confirmed address; writing to others does.
  expect((await call('POST', '/v1/leads', { name: 'First lead' }, token)).statusCode).toBe(201);
  const invite = () => call('POST', '/v1/invitations', { email: 'mate@studio.test', role: 'member' }, token);
  const refused = await invite();
  expect([refused.statusCode, refused.json().error.code]).toEqual([403, 'confirm_email']);
  expect((await call('POST', '/v1/auth/verify-email/send', undefined, token)).json()).toEqual({ status: 'sent' });
  expect((await call('POST', '/v1/auth/verify-email/send')).statusCode).toBe(401);
  const [first, second] = await links();
  const confirm = (t: string) => call('POST', '/v1/auth/verify-email', { token: t });
  expect((await confirm('nope')).statusCode).toBe(400);
  expect((await confirm('A'.repeat(43))).json().error.code).toBe('link_closed');
  expect((await confirm(first!)).statusCode).toBe(204);
  expect((await confirm(second!)).statusCode).toBe(410);
  expect((await call('GET', '/v1/auth/me', undefined, token)).json().confirmEmail).toBe(false);
  expect((await call('POST', '/v1/auth/verify-email/send', undefined, token)).json()).toEqual({ status: 'done' });
  expect((await call('GET', '/v1/billing/plan', undefined, token)).json()).toMatchObject({ plan: 'growth', trialEndsAt: expect.any(String) });
  expect((await invite()).statusCode).toBe(201);
});

it('holds nobody to confirming while the web app has no page for it', async () => {
  const auth = app.get(AuthService);
  const had = auth.fetcher;
  const looked: string[] = [];
  const web = async (say: () => Response) => {
    Object.assign(auth, { webConfirms: false });
    auth.fetcher = (async (url: string) => { looked.push(url); return say(); }) as unknown as typeof fetch;
    const before = (await links()).length;
    const token = (await signUp()).json().token as string;
    const invited = await call('POST', '/v1/invitations', { email: 'mate@studio.test', role: 'member' }, token);
    return [(await links()).length - before, invited.statusCode, (await call('GET', '/v1/billing/plan', undefined, token)).json().plan];
  };
  expect(await web(() => new Response(null, { status: 404 }))).toEqual([0, 201, 'growth']);
  expect(looked).toEqual(['http://localhost:3000/verify-email']);
  // Only a plain "not found" lifts it.
  expect(await web(() => new Response(null, { status: 503 }))).toEqual([1, 403, 'free']);
  expect(await web(() => { throw new TypeError('fetch failed'); })).toEqual([1, 403, 'free']);
  expect(await web(() => new Response(null))).toEqual([1, 403, 'free']);
  // Once seen, it is not looked for again.
  auth.fetcher = async () => new Response(null, { status: 404 });
  const token = (await signUp()).json().token as string;
  expect((await call('GET', '/v1/auth/me', undefined, token)).json().confirmEmail).toBe(true);
  auth.fetcher = had;
});

it('turns away temporary mailboxes and bots', async () => {
  expect(['a@mailinator.com', 'a@x.mailinator.com', 'a@MAILINATOR.com', 'a@notmailinator.com', 'a@gmail.com'].map(isDisposable)).toEqual([true, true, true, false, false]);
  const code = async (over: object) => { const r = await signUp(over); return `${r.statusCode} ${r.json().error.code}`; };
  expect(await code({ email: 'x@yopmail.com' })).toBe('400 disposable_email');
  expect(await code({ turnstile: undefined })).toBe('400 bot_check');
  answer = () => new Response(JSON.stringify({ success: false, 'error-codes': ['timeout-or-duplicate'] }));
  expect(await code({})).toBe('400 bot_check');
  answer = () => { throw new TypeError('fetch failed'); };
  expect(await code({})).toBe('503 bot_check_down');
});

it('checks visitors of a form, but keeps the enquiry when the check is down', async () => {
  const token = (await signUp()).json().token as string;
  const form = (await call('POST', '/v1/forms', { id: newId(), name: 'Contact us' }, token)).json() as { id: string };
  const open = (await call('GET', `/v1/public-forms/${form.id}`)).json() as PublicForm;
  await new Promise((r) => setTimeout(r, 3100));
  const send = (turnstile?: string) => call('POST', `/v1/public-forms/${form.id}/submissions`, { id: newId(), started: open.started, values: { name: 'Visitor', email: 'v@site.test' }, ...(turnstile && { turnstile }) });
  expect((await send()).json().error.code).toBe('bot_check');
  expect((await send('token')).statusCode).toBe(200);
  // Nor is it lost when the key on our side is wrong.
  for (const down of [() => new Response('oops', { status: 502 }), () => new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-secret'] }))]) {
    answer = down;
    expect((await send('token')).statusCode).toBe(200);
    // The page could not get a proof either: Cloudflare is asked all the same, and does not answer.
    expect((await send()).statusCode).toBe(200);
  }
});
