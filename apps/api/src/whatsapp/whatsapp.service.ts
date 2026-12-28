import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  and, asProvider, channelConsents, contacts, conversations, credentialsKey, eq, fillTemplate, isNull, keepable, leads, messages, MetaRefused, MetaSaid, metaSecrets, metaSetup, newId, openCredential, queueWhatsapp, sealCredential, splitWebhook, sql, templateParams, whatsappAccounts,
  whatsappConnect, whatsappCreateTemplate, whatsappDeleteTemplate, whatsappForget, whatsappOwner, whatsappTemplates, withoutTenant, withTenant, type Db, type MetaSetup, type Tx,
} from '@c2b/db';
import type { ConnectWhatsappInput, ConsentEntity, Consents, Conversation, CreateWhatsappTemplateInput, RemoveWhatsappQuery, SendWhatsappInput, SetConsentInput, WhatsappSettings, WhatsappTemplate } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { clean, InboxService, team } from '../inbox/inbox.service.js';
import { LiveHub } from '../inbox/live.js';
import { callsOut, callsOver } from '../public-api/calls-out.js';
import { bodyHash } from '../paging.js';
import { assertCan } from '../permissions.js';

const refuse = (code: string, message: string) => new ConflictException({ error: { code, message } });
const notFound = (what: string) => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
const same = (x: string, y: string) => timingSafeEqual(createHash('sha256').update(x).digest(), createHash('sha256').update(y).digest());
const templateColumns = {
  id: whatsappTemplates.id, name: whatsappTemplates.name, language: whatsappTemplates.language, category: whatsappTemplates.category, status: whatsappTemplates.status, reason: whatsappTemplates.reason,
  body: whatsappTemplates.body, footer: whatsappTemplates.footer, params: whatsappTemplates.params, usable: whatsappTemplates.usable,
};

/** WhatsApp: the workspace's number, its templates, who agreed to messages, and what Meta tells us. */
const changed = () => refuse('stale', 'Another number was connected or disconnected since you opened this page. Reload to see it.');
const taken = () => refuse('number_taken', 'This number is connected to another workspace. Disconnect it there first, and wait a few seconds.');
const busy = () => refuse('whatsapp_busy', 'Something else is being changed in this WhatsApp account. Try again in a minute.');

@Injectable()
export class WhatsappService {
  private readonly setup = metaSetup();
  private readonly secrets = metaSecrets();
  private readonly key = credentialsKey();
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService, private readonly inbox: InboxService, private readonly live: LiveHub) {}

  get on(): boolean {
    return this.setup !== null && this.key !== null;
  }
  private ready() {
    if (!this.setup || !this.key) throw refuse('whatsapp_off', 'WhatsApp is not set up on this server yet.');
    return { setup: this.setup, key: this.key };
  }

  // The number ------------------------------------------------------------------------
  async settings(ctx: AuthContext): Promise<WhatsappSettings> {
    assertCan(ctx.role, 'inbox.read');
    return this.inTenant(ctx, async (tx) => {
      const [a] = await tx.select({ id: whatsappAccounts.id, numberId: whatsappAccounts.numberId, phone: whatsappAccounts.phone, name: whatsappAccounts.name, quality: whatsappAccounts.quality, broken: whatsappAccounts.broken, syncedAt: whatsappAccounts.syncedAt }).from(whatsappAccounts);
      return { signUp: this.on ? { appId: this.setup!.appId, configId: this.setup!.configId } : null, account: a ? { ...a, syncedAt: a.syncedAt?.toISOString() ?? null } : null };
    });
  }

  async connect(ctx: AuthContext, input: ConnectWhatsappInput, meta: RequestMeta): Promise<WhatsappSettings> {
    assertCan(ctx.role, 'whatsapp.manage');
    const { setup, key } = this.ready();
    // Before Meta's code is spent: it works once.
    const [had] = await this.inTenant(ctx, (tx) => tx.select({ id: whatsappAccounts.id, numberId: whatsappAccounts.numberId }).from(whatsappAccounts));
    if ((had?.numberId ?? null) !== input.replaces && had?.numberId !== input.numberId) throw changed();
    const id = had?.id ?? newId();
    const hold: { free?: (() => Promise<unknown>) | null } = {};
    try {
      return await this.connected(ctx, input, id, setup, key, meta, async () => {
        hold.free = await this.alone(ctx, input.wabaId);
        if (!hold.free) return false;
        // Nothing is changed at Meta for what could not be saved here. No one else connects this number meanwhile.
        await this.inTenant(ctx, async (tx) => {
          const [now] = await tx.select({ id: whatsappAccounts.id, numberId: whatsappAccounts.numberId }).from(whatsappAccounts);
          // Disconnected and connected again since is another connection, which this would not be saved over.
          if (now?.id !== had?.id || ((now?.numberId ?? null) !== input.replaces && now?.numberId !== input.numberId)) throw changed();
          const [r] = rows<{ free: boolean }>(await tx.execute(sql`select whatsapp_number_free(${input.numberId}) as free`));
          if (!r!.free) throw taken();
        });
        return true;
      });
    } finally {
      await hold.free?.();
    }
  }

  private async connected(ctx: AuthContext, input: ConnectWhatsappInput, id: string, setup: MetaSetup, key: Buffer, meta: RequestMeta, alone: () => Promise<boolean>): Promise<WhatsappSettings> {
    const grant = await this.asking(() => whatsappConnect(setup, input.code, input.wabaId, input.numberId, alone), (err) => (err.code === 133005 || err.code === 133006 || err.code === 136025
      ? 'This number has two-step verification on. Turn it off in WhatsApp Manager, then connect again.' : `Meta did not connect the number: ${err.message}`));
    if (grant === 'busy') throw busy();
    if (!grant) throw new BadRequestException({ error: { code: 'whatsapp_code', message: 'Meta did not confirm this. Start again.' } });
    const secret = sealCredential(key, whatsappOwner(id), JSON.stringify({ token: grant.token, pin: grant.pin }));
    let calls: string[];
    try {
      calls = await this.inTenant(ctx, async (tx) => {
        const [r] = rows<{ ok: boolean }>(await tx.execute(sql`select whatsapp_connect(${id}::uuid, ${input.wabaId}, ${input.numberId}, ${grant.phone}, ${grant.name}, ${secret}, ${input.replaces}) as ok`));
        if (!r?.ok) throw refuse('stale', 'Someone else connected a number at the same time. Reload to see it.');
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'whatsapp.connected', meta, { type: 'whatsapp_account', id });
        return rows<{ claim: string }>(await tx.execute(sql`select c.claim from whatsapp_calls_out() c(claim)`)).map((c) => c.claim);
      });
    } catch (err) {
      if (pgCode(err) === '23505') throw taken();
      throw err;
    }
    // What was going out from the number before.
    await callsOver(this.db, ctx, calls);
    return this.settings(ctx);
  }

  async disconnect(ctx: AuthContext, { id, numberId }: RemoveWhatsappQuery, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'whatsapp.manage');
    const [now] = await this.inTenant(ctx, (tx) => tx.select({ id: whatsappAccounts.id, numberId: whatsappAccounts.numberId, wabaId: whatsappAccounts.wabaId }).from(whatsappAccounts));
    if (!now) return callsOver(this.db, ctx, await this.inTenant(ctx, callsOut)); // asked for twice
    // Another number in its place keeps the id; the same number connected anew has another one.
    if (now.id !== id || now.numberId !== numberId) throw changed();
    // Not while it is being connected again: Meta would be changed for a number that is gone, or go on telling us of it.
    const free = await this.alone(ctx, now.wabaId);
    if (!free) throw busy();
    try {
      const access = await this.access(ctx).catch(() => null);
      const calls = await this.inTenant(ctx, async (tx) => {
        const [gone] = await tx.delete(whatsappAccounts).where(and(eq(whatsappAccounts.id, id), eq(whatsappAccounts.numberId, numberId), eq(whatsappAccounts.wabaId, now.wabaId))).returning({ id: whatsappAccounts.id });
        if (!gone && (await tx.$count(whatsappAccounts))) throw changed();
        if (gone) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'whatsapp.disconnected', meta, { type: 'whatsapp_account', id: gone.id });
        return callsOut(tx);
      });
      await callsOver(this.db, ctx, calls);
      if (access?.wabaId !== now.wabaId) return;
      // Not by any workspace: someone else at this account goes on being told, and what Meta tells of a number nobody has is dropped.
      const [r] = await withoutTenant(this.db, async (tx) => rows<{ free: boolean }>(await tx.execute(sql`select whatsapp_waba_free(${now.wabaId}) as free`)));
      if (r?.free) await whatsappForget(access.token, now.wabaId);
    } finally {
      await free();
    }
  }

  /** Holds an account at Meta, which other workspaces may use too, while we change something there. Answers how to let go, or null while someone else has it. */
  private async alone(ctx: AuthContext, wabaId: string): Promise<(() => Promise<unknown>) | null> {
    const [r] = await this.inTenant(ctx, async (tx) => rows<{ id: string | null }>(await tx.execute(sql`select whatsapp_waba_take(${wabaId}) as id`)));
    if (!r?.id) return null;
    const { id } = r;
    // It runs out by itself.
    return () => this.inTenant(ctx, (tx) => tx.execute(sql`select whatsapp_waba_give(${id}::uuid)`)).catch(() => {});
  }

  // Templates -------------------------------------------------------------------------
  async templates(ctx: AuthContext, again: boolean): Promise<WhatsappTemplate[]> {
    assertCan(ctx.role, 'inbox.read');
    return this.inTenant(ctx, async (tx) => {
      if (again) await tx.execute(sql`select whatsapp_sync_soon()`);
      return tx.select(templateColumns).from(whatsappTemplates).orderBy(whatsappTemplates.name, whatsappTemplates.language).limit(2000);
    });
  }

  /** Changes the templates of the account at Meta that is connected, while nobody connects another one or changes them too. */
  private async withTemplates<T>(ctx: AuthContext, fn: (access: { id: string; wabaId: string; token: string }) => Promise<T>): Promise<T> {
    const { wabaId } = await this.access(ctx);
    const free = await this.alone(ctx, wabaId);
    if (!free) throw busy();
    try {
      const access = await this.access(ctx);
      if (access.wabaId !== wabaId) throw changed();
      return await fn(access);
    } finally {
      await free();
    }
  }

  async createTemplate(ctx: AuthContext, input: CreateWhatsappTemplateInput, meta: RequestMeta): Promise<WhatsappTemplate> {
    assertCan(ctx.role, 'whatsapp.manage');
    const taken = () => refuse('name_taken', 'There is a template with this name and language. Pick another name.');
    const [had] = await this.inTenant(ctx, (tx) => tx.select({ id: whatsappTemplates.id }).from(whatsappTemplates).where(and(eq(whatsappTemplates.name, input.name), eq(whatsappTemplates.language, input.language))));
    if (had) throw taken();
    const footer = input.footer ?? null;
    return this.withTemplates(ctx, async (access) => {
      const made = await this.asking(() => whatsappCreateTemplate(access.token, access.wabaId, { ...input, footer }), (err) => {
        // An answer that got lost: Meta has it, and the next look there brings it here.
        if (err.sub === 2388024) throw taken();
        return `Meta did not take this template: ${err.message}`;
      });
      return this.inTenant(ctx, async (tx) => {
        // Made in the account of a moment ago: it does not go under another one connected since.
        await tx.execute(sql`select whatsapp_hold()`);
        const [now] = await tx.select({ wabaId: whatsappAccounts.wabaId }).from(whatsappAccounts).where(eq(whatsappAccounts.id, access.id));
        if (now?.wabaId !== access.wabaId) throw refuse('stale', 'Another number was connected meanwhile. Reload to see it.');
        const [t] = await tx.insert(whatsappTemplates).values({
          id: newId(), workspaceId: ctx.workspaceId, accountId: access.id, metaId: made.metaId, name: input.name, language: input.language, category: made.category as WhatsappTemplate['category'], status: made.status as WhatsappTemplate['status'],
          body: input.body, footer, params: templateParams(input.body), usable: true,
        }).onConflictDoNothing().returning(templateColumns);
        if (!t) throw taken();
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'whatsapp_template.created', meta, { type: 'whatsapp_template', id: t.id });
        return t;
      });
    });
  }

  async removeTemplate(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'whatsapp.manage');
    const [t] = await this.inTenant(ctx, (tx) => tx.select({ metaId: whatsappTemplates.metaId, name: whatsappTemplates.name }).from(whatsappTemplates).where(eq(whatsappTemplates.id, id)));
    if (!t) throw notFound('Template');
    await this.withTemplates(ctx, async (access) => {
      const [r] = await this.inTenant(ctx, async (tx) => rows<{ free: boolean }>(await tx.execute(sql`select whatsapp_waba_free(${access.wabaId}) as free`)));
      if (!r?.free) throw refuse('template_shared', 'Another workspace uses this WhatsApp account too and would lose the template. Delete it in WhatsApp Manager if nobody needs it.');
      // 100: Meta does not have it any more, which is what was asked for.
      await this.asking(() => whatsappDeleteTemplate(access.token, access.wabaId, t.metaId, t.name).catch((err: unknown) => { if (!(err instanceof MetaSaid && err.code === 100)) throw err; }), (err) => `Meta did not delete it: ${err.message}`);
    });
    await this.inTenant(ctx, async (tx) => {
      await tx.delete(whatsappTemplates).where(eq(whatsappTemplates.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'whatsapp_template.deleted', meta, { type: 'whatsapp_template', id });
    });
  }

  // Sending ---------------------------------------------------------------------------
  /** Sends a template to a contact, a lead, or into a conversation. Free text goes through the inbox. */
  async send(ctx: AuthContext, input: SendWhatsappInput, meta: RequestMeta): Promise<{ conversation: Conversation; created: boolean }> {
    assertCan(ctx.role, 'inbox.write');
    const hash = bodyHash(input);
    const done = await this.inTenant(ctx, async (tx) => {
      // The same message asked for twice, also at the same moment, is one message, whatever became of its template or the number since.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('whatsapp_message:' || ${input.messageId}, 0))`);
      const [had] = await tx.select({ conversationId: messages.conversationId, authorId: messages.authorId, hash: messages.createHash }).from(messages).where(eq(messages.id, input.messageId));
      if (had) {
        if (had.authorId !== ctx.userId || !had.hash || !hash.equals(had.hash)) throw refuse('id_taken', 'This id is already used');
        return { id: had.conversationId, created: false };
      }
      // Whoever sends, before the rest, as removing them does.
      await tx.execute(sql`select member_lock(${ctx.userId}::uuid)`);
      const who = await this.person(tx, input.to);
      if ((input.phone ?? (input.agreed ? null : who.phone)) !== who.phone) throw refuse('stale', 'Their number has changed. Reload to see it.');
      // Written for the number that is connected now, so no other takes its place meanwhile.
      await tx.execute(sql`select whatsapp_hold()`);
      // The worker's lock for incoming ones.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('whatsapp:' || ${ctx.workspaceId} || ${who.phone}, 0))`);
      const [account] = await tx.select({ broken: whatsappAccounts.broken }).from(whatsappAccounts);
      if (!account) throw refuse('whatsapp_off', 'Connect a WhatsApp number first, in Settings.');
      if (account.broken) throw refuse('cannot_reply', 'Meta no longer lets us in. Connect the number again in Settings.');
      const [t] = await tx.select(templateColumns).from(whatsappTemplates).where(eq(whatsappTemplates.id, input.templateId));
      if (!t) throw notFound('Template');
      if (t.status !== 'approved' || !t.usable) throw refuse('template_not_ready', 'This template cannot be sent. Pick one that Meta approved.');
      if (t.params.length !== input.params.length) throw new BadRequestException({ error: { code: 'invalid_input', message: 'Fill in every blank of the template' } });
      const params = t.params.map((name, i) => ({ name, text: clean(input.params[i]!) }));
      if (params.some((p) => !p.text)) throw new BadRequestException({ error: { code: 'invalid_input', message: 'Fill in every blank of the template' } });
      const template = { name: t.name, language: t.language, params };
      const [found] = await tx.select({ id: conversations.id, lastInboundAt: conversations.lastInboundAt }).from(conversations).where(eq(conversations.phone, who.phone)).for('update');
      const [consent] = await tx.select({ state: channelConsents.state }).from(channelConsents).where(and(eq(channelConsents.channel, 'whatsapp'), eq(channelConsents.phone, who.phone)));
      if (consent?.state === 'out') throw refuse('opted_out', 'They asked not to get WhatsApp messages from you.');
      if (!consent && !found?.lastInboundAt) {
        if (!input.agreed) throw refuse('consent_needed', 'WhatsApp allows this only to people who agreed to get messages from you.');
        const [noted] = await tx.insert(channelConsents).values({ id: newId(), workspaceId: ctx.workspaceId, channel: 'whatsapp', phone: who.phone, state: 'in', source: 'team', notedBy: ctx.userId }).onConflictDoNothing().returning({ id: channelConsents.id });
        // Someone noted something this very moment: it may be a no.
        if (!noted) throw refuse('stale', 'What they said about messages has just changed. Try again.');
        const [type, id] = 'contactId' in input.to ? ['contact', input.to.contactId] : 'leadId' in input.to ? ['lead', input.to.leadId] : ['conversation', input.to.conversationId];
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'consent.given', meta, { type, id, diff: { fields: ['whatsapp'] } });
      }
      const body = fillTemplate(t.body, params) + (t.footer ? `\n\n${t.footer}` : '');
      let id: string;
      try {
        id = await tx.transaction((sp) => queueWhatsapp(sp, { ...who, found: found?.id ?? null, id: input.id, status: 'pending', assigneeId: ctx.userId, messageId: input.messageId, workspaceId: ctx.workspaceId, authorId: ctx.userId, template, body, createHash: hash }));
      } catch (err) {
        if (pgCode(err) === '23505') throw refuse('id_taken', 'This id is already used');
        throw err;
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, found ? 'conversation.replied' : 'conversation.started', meta, { type: 'conversation', id });
      return { id, created: true };
    });
    if (done.created) this.live.tell(team(ctx.workspaceId), { id: done.id });
    return { conversation: await this.inbox.get(ctx, done.id), created: done.created };
  }

  // Who agreed ------------------------------------------------------------------------
  async consents(ctx: AuthContext, entity: ConsentEntity, id: string): Promise<Consents> {
    assertCan(ctx.role, 'inbox.read');
    return this.inTenant(ctx, async (tx) => this.consentsOf(tx, (await this.record(tx, entity, id)).phone));
  }

  async setConsent(ctx: AuthContext, entity: ConsentEntity, id: string, input: SetConsentInput, meta: RequestMeta): Promise<Consents> {
    assertCan(ctx.role, 'inbox.write');
    return this.inTenant(ctx, async (tx) => {
      // Before the person written about, as removing a member does.
      await tx.execute(sql`select member_lock(${ctx.userId}::uuid)`);
      const { phone } = await this.record(tx, entity, id, true);
      if (!phone) throw refuse('no_phone', 'There is no phone number on this record.');
      if (phone !== input.phone) throw refuse('stale', 'Their number has changed. Reload to see it.');
      // What they write themself is noted under the same lock.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('whatsapp:' || app_workspace_id()::text || ${phone}, 0))`);
      const noted = { state: input.state, source: 'team' as const, notedBy: ctx.userId, saidAt: sql`clock_timestamp()` };
      const [done] = await tx.insert(channelConsents).values({ id: newId(), workspaceId: ctx.workspaceId, channel: input.channel, phone, ...noted })
        .onConflictDoUpdate({ target: [channelConsents.workspaceId, channelConsents.channel, channelConsents.phone], set: { ...noted, revision: sql`channel_consents.revision + 1` },
          ...(input.state === 'in' && { setWhere: sql`channel_consents.state = 'in' or channel_consents.revision = ${input.seen ?? null}::integer` }) })
        .returning({ id: channelConsents.id });
      if (!done) throw refuse('stale', 'They have since said that they do not want messages.');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, `consent.${input.state === 'in' ? 'given' : 'withdrawn'}`, meta, { type: entity, id, diff: { fields: [input.channel] } });
      return this.consentsOf(tx, phone);
    });
  }

  // Meta ------------------------------------------------------------------------------
  /** Meta asks once whether this address is ours. */
  verify(query: Record<string, unknown>): string {
    const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = query;
    if (!this.setup || mode !== 'subscribe' || typeof token !== 'string' || typeof challenge !== 'string' || !/^[\w-]{1,200}$/.test(challenge) || !same(token, this.setup.verifyToken)) {
      throw new ForbiddenException({ error: { code: 'forbidden', message: 'Not accepted' } });
    }
    return challenge;
  }

  /** Meta told us something. It is only written down here; the worker reads it. */
  async receive(raw: Buffer | undefined, signature: unknown): Promise<void> {
    // Also when connecting is switched off: numbers that are connected go on, and so do the STOPs.
    const secret = raw && typeof signature === 'string' && this.secrets.find((s) => same(signature, `sha256=${createHmac('sha256', s).update(raw).digest('hex')}`));
    if (!secret) throw new ForbiddenException({ error: { code: 'bad_signature', message: 'Not accepted' } });
    const { events, wabas } = splitWebhook(JSON.parse(raw!.toString('utf8'), keepable));
    if (events.length || wabas.length) await asProvider(this.db, secret, (tx, token) => tx.execute(sql`select whatsapp_received(${token}, ${JSON.stringify(events)}::jsonb, ${`{${wabas.join(',')}}`}::text[])`));
  }

  /** Runs a call to Meta, and puts what went wrong in words. */
  private async asking<T>(work: () => Promise<T>, said: (err: MetaSaid) => string): Promise<T> {
    try { return await work(); } catch (err) {
      if (err instanceof MetaSaid) throw new BadRequestException({ error: { code: 'whatsapp_refused', message: said(err).slice(0, 400) } });
      if (err instanceof ConflictException) throw err; // our own no
      if (err instanceof MetaRefused) throw refuse('cannot_reply', 'Meta no longer lets us in. Connect the number again in Settings.');
      throw new BadGatewayException({ error: { code: 'whatsapp_unreachable', message: 'Meta did not answer. Try again in a minute.' } });
    }
  }
  private async access(ctx: AuthContext): Promise<{ id: string; wabaId: string; token: string }> {
    const { key } = this.ready();
    const [a] = await this.inTenant(ctx, async (tx) => {
      const [found] = await tx.select({ id: whatsappAccounts.id, wabaId: whatsappAccounts.wabaId }).from(whatsappAccounts);
      const [s] = rows<{ secret: Uint8Array | null }>(await tx.execute(sql`select whatsapp_secret() as secret`));
      return found && s?.secret ? [{ ...found, secret: s.secret }] : [];
    });
    if (!a) throw refuse('whatsapp_off', 'Connect a WhatsApp number first.');
    return { id: a.id, wabaId: a.wabaId, token: await this.asking(async () => {
      try { return (JSON.parse(openCredential(key, whatsappOwner(a.id), a.secret)) as { token: string }).token; } catch { throw new MetaRefused('This token cannot be read any more'); }
    }, () => '') };
  }
  private async consentsOf(tx: Tx, phone: string | null): Promise<Consents> {
    const found = phone ? await tx.select({ channel: channelConsents.channel, state: channelConsents.state, source: channelConsents.source, updatedAt: channelConsents.updatedAt, revision: channelConsents.revision }).from(channelConsents).where(eq(channelConsents.phone, phone)) : [];
    const of = (channel: 'whatsapp' | 'sms') => {
      const c = found.find((x) => x.channel === channel);
      return c ? { state: c.state, source: c.source, at: c.updatedAt.toISOString(), revision: c.revision } : null;
    };
    return { phone, whatsapp: of('whatsapp'), sms: of('sms') };
  }
  /** `hold`: their number stays as it is until the caller is done. */
  private async record(tx: Tx, entity: ConsentEntity, id: string, hold = false): Promise<{ phone: string | null; name: string }> {
    const t = entity === 'contact' ? contacts : leads;
    const found = tx.select({ phone: t.phone, name: t.name }).from(t).where(and(eq(t.id, id), isNull(t.deletedAt)));
    const [r] = await (hold ? found.for('share') : found);
    if (!r) throw notFound(entity === 'contact' ? 'Contact' : 'Lead');
    return r;
  }
  private async person(tx: Tx, to: SendWhatsappInput['to']): Promise<{ phone: string; name: string | null; contactId: string | null; leadId: string | null }> {
    if ('conversationId' in to) {
      const [c] = await tx.select({ phone: conversations.phone, name: conversations.name }).from(conversations).where(eq(conversations.id, to.conversationId));
      if (!c?.phone) throw notFound('Conversation');
      return { phone: c.phone, name: c.name, contactId: null, leadId: null };
    }
    const contact = 'contactId' in to;
    const r = await this.record(tx, contact ? 'contact' : 'lead', contact ? to.contactId : to.leadId, true);
    if (!r.phone) throw refuse('no_phone', 'There is no phone number on this record.');
    return { phone: r.phone, name: r.name, contactId: contact ? to.contactId : null, leadId: contact ? null : to.leadId };
  }
  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
