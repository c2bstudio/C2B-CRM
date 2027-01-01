import { RequestMethod } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { newId } from '@c2b/db';
import { ZodPipe } from '../src/zod.pipe.js';
import { testApp } from './helpers.js';

// Every route there is, also ones added later, for everyone who can knock.

let app: NestFastifyApplication;
let ip = 0;
const PASSWORD = 'long enough pass';
const token: Record<string, string> = {};
interface Route { method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; path: string }
let routes: Route[] = [];
const call = (who: string, method: Route['method'], url: string, payload?: string | object, headers = {}) =>
  app.inject({ method, url, payload, remoteAddress: `10.${60 + Math.floor(++ip / 62500)}.${Math.floor(ip / 250) % 250}.${(ip % 250) + 1}`, headers: { ...(token[who] && { authorization: `Bearer ${token[who]}` }), ...headers } });

beforeAll(async () => {
  ({ app } = await testApp());
  const list = (v: unknown) => (Array.isArray(v) ? v : [v]) as string[];
  for (const module of app.get(ModulesContainer).values()) {
    for (const { metatype } of module.controllers.values()) {
      const proto = (metatype as { prototype: Record<string, object> }).prototype;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const verb = typeof proto[name] === 'function' && name !== 'constructor' ? Reflect.getMetadata('method', proto[name]) as RequestMethod | undefined : undefined;
        if (verb === undefined) continue;
        for (const a of list(Reflect.getMetadata('path', metatype as object))) for (const b of list(Reflect.getMetadata('path', proto[name]!))) {
          routes.push({ method: RequestMethod[verb] as Route['method'], path: `/${a}/${b}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1') });
        }
      }
    }
  }
  routes = [...new Map(routes.map((r) => [`${r.method} ${r.path}`, r])).values()];
  token.owner = (await call('', 'POST', '/v1/auth/sign-up', { name: 'Owner', email: 'owner@every.test', password: PASSWORD, workspaceName: 'Every' })).json().token;
  for (const role of ['viewer']) {
    const { inviteUrl } = (await call('owner', 'POST', '/v1/invitations', { email: `${role}@every.test`, role })).json();
    token[role] = (await call('', 'POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD })).json().token;
  }
});
afterAll(() => app?.close());

// What is open to everybody, on purpose: signing in, public pages, and what other services call (each checks its own key or signature).
const OPEN = [
  'GET /health',
  'GET /v1/features',
  'GET /v1/hosts/open',
  'GET /v1/mcp',
  'GET /v1/openapi.json',
  'GET /v1/plans',
  'GET /v1/public-bookings/pages/:id',
  'GET /v1/public-bookings/pages/:id/times',
  'GET /v1/public-chats/:id',
  'GET /v1/public-chats/:id/events',
  'GET /v1/public-forms/:id',
  'GET /v1/public-pages/:id',
  'GET /v1/webhooks/whatsapp',
  'POST /v1/auth/2fa/resend',
  'POST /v1/auth/2fa/verify',
  'POST /v1/auth/forgot-password',
  'POST /v1/auth/reset-password',
  'POST /v1/auth/sign-in',
  'POST /v1/auth/sign-out',
  'POST /v1/auth/sign-up',
  'POST /v1/auth/verify-email',
  'POST /v1/email/inbound',
  'POST /v1/email/ses',
  'POST /v1/email/unsubscribe',
  'POST /v1/email/unsubscribe/:token',
  'POST /v1/intake/leads',
  'POST /v1/invitations/accept-new',
  'POST /v1/invitations/preview',
  'POST /v1/portal/link/open',
  'POST /v1/portal/link/use',
  'POST /v1/portal/sign-in',
  'POST /v1/portal/sign-out',
  'POST /v1/public-bookings/cancel',
  'POST /v1/public-bookings/move',
  'POST /v1/public-bookings/open',
  'POST /v1/public-bookings/pages/:id',
  'POST /v1/public-chats/:id/messages',
  'POST /v1/public-forms/:id/submissions',
  'POST /v1/public-pages/:id/visits',
  'POST /v1/shared-documents/open',
  'POST /v1/shared-documents/pdf',
  'POST /v1/webhooks/billing/razorpay',
  'POST /v1/webhooks/msg91',
  'POST /v1/webhooks/razorpay/:id',
  'POST /v1/webhooks/whatsapp',
];

/**
 * Where a viewer gets past the role alone: their own account and notices, help, trying something out without saving it,
 * and routes that look at the record or at the agency first, which refuse a viewer after that.
 */
const THEIR_OWN = [
  'DELETE /v1/billing/subscription',
  'PATCH /v1/profile',
  'POST /v1/agency/accounts/:id/release',
  'POST /v1/auth/2fa/disable',
  'POST /v1/auth/2fa/enable',
  'POST /v1/auth/2fa/phone',
  'POST /v1/auth/2fa/phone/enable',
  'POST /v1/auth/2fa/recovery-codes',
  'POST /v1/auth/2fa/setup',
  'POST /v1/auth/switch-workspace',
  'POST /v1/auth/verify-email/send',
  'POST /v1/billing/subscription',
  'POST /v1/billing/top-ups',
  'POST /v1/domains',
  'POST /v1/files',
  'POST /v1/inbox/:id/read',
  'POST /v1/invitations/accept',
  'POST /v1/notifications/read',
  'POST /v1/partner/course',
  'POST /v1/portal/2fa/:to(enable|disable)',
  'POST /v1/portal/2fa/setup',
  'POST /v1/portal/answers',
  'POST /v1/portal/contracts/:id/sign',
  'POST /v1/profile/password',
  'POST /v1/push/subscriptions',
  'POST /v1/push/subscriptions/remove',
  'POST /v1/segments/preview',
  'POST /v1/support/messages',
  'POST /v1/support/rating',
  'POST /v1/workflows/:id/test',
];

/** Refused before anything else was looked at. A stream that stays open was let in. */
const refused = async (who: string, r: Route, code: number) => {
  const url = r.path.replace(/:\w+\((\w+)\|\w+\)/, '$1').replace(/:\w+/g, newId());
  const status = await Promise.race([call(who, r.method, url, r.method === 'GET' ? undefined : {}).then((x) => x.statusCode), new Promise<number>((ok) => { setTimeout(() => ok(0), 3000).unref(); })]);
  return status === code;
};

it('lets nobody in without signing in, but for what is public', async () => {
  expect(routes.length).toBeGreaterThan(300);
  const open: string[] = [];
  for (const r of routes) if (!await refused('nobody', r, 401)) open.push(`${r.method} ${r.path}`);
  expect(open.sort()).toEqual(OPEN);
}, 200_000);

it('lets a viewer change nothing but what is their own', async () => {
  // Any input goes: only the role may stand in the way.
  const input = vi.spyOn(ZodPipe.prototype, 'transform').mockImplementation((v: unknown) => v ?? {});
  const open: string[] = [];
  for (const r of routes) if (r.method !== 'GET' && !OPEN.includes(`${r.method} ${r.path}`) && !r.path.includes('sign-out') && !await refused('viewer', r, 403)) open.push(`${r.method} ${r.path}`);
  input.mockRestore();
  expect(open.sort()).toEqual(THEIR_OWN);
}, 200_000);
