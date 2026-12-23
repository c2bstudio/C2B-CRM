import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  and, channelConsents, contacts, eq, isNull, leads, newId, readSmsReport, smsBlanks, smsFill, smsMessages, smsParts, SmsRefused, smsRegister, smsSenders, smsSetup, smsTemplates, sql, withoutTenant, withTenant, type Db, type Tx,
} from '@c2b/db';
import type { CreateSmsTemplateInput, ListSmsQuery, SaveSmsSenderInput, SendSmsInput, SmsMessage, SmsPage, SmsSenderReadyInput, SmsSettings, SmsTemplate, WaitingSmsSender } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { clean } from '../inbox/inbox.service.js';
import { decodeCursor, encodeCursor } from '../paging.js';
import { assertCan } from '../permissions.js';

const refuse = (code: string, message: string) => new ConflictException({ error: { code, message } });
const invalid = (message: string) => new BadRequestException({ error: { code: 'invalid_input', message } });
const notFound = (what: string) => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
const templateColumns = { id: smsTemplates.id, name: smsTemplates.name, kind: smsTemplates.kind, dltId: smsTemplates.dltId, body: smsTemplates.body, blanks: smsTemplates.blanks };

interface Row { id: string; phone: string; body: string; parts: number; cost_paise: number | string; status: SmsMessage['status']; error: string | null; next_at: string | Date; created_at: string | Date; author: string | null; at_text: string }
const toMessage = (r: Row): SmsMessage => ({
  id: r.id, phone: r.phone, body: r.body, parts: r.parts, costPaise: Number(r.cost_paise), status: r.status, error: r.error,
  sendsAt: r.status === 'queued' ? new Date(r.next_at).toISOString() : null, author: r.author, createdAt: new Date(r.created_at).toISOString(),
});

/** SMS in India: the workspace's sender id, its registered texts, sending them, and what MSG91 tells us (migration 0061). */
@Injectable()
export class SmsService {
  private readonly setup = smsSetup();
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService) {}

  get on(): boolean {
    return this.setup !== null;
  }
  private ready() {
    if (!this.setup) throw refuse('sms_off', 'SMS is not set up on this server yet.');
    return this.setup;
  }

  // The sender id ---------------------------------------------------------------------
  async settings(ctx: AuthContext): Promise<SmsSettings> {
    assertCan(ctx.role, 'inbox.read');
    return this.inTenant(ctx, async (tx) => {
      const [s] = await tx.select({ header: smsSenders.header, entityId: smsSenders.entityId, readyAt: smsSenders.readyAt }).from(smsSenders);
      return { on: this.on, pricePaise: this.setup?.pricePaise ?? 0, sender: s ? { header: s.header, entityId: s.entityId, ready: s.readyAt !== null } : null };
    });
  }

  async saveSender(ctx: AuthContext, input: SaveSmsSenderInput, meta: RequestMeta): Promise<SmsSettings> {
    assertCan(ctx.role, 'sms.manage');
    this.ready();
    await this.inTenant(ctx, async (tx) => {
      const [r] = rows<{ ok: boolean | null }>(await tx.execute(sql`select sms_sender_save(${newId()}::uuid, ${input.header}, ${input.entityId}, ${input.seen?.header ?? null}, ${input.seen?.entityId ?? null}) as ok`));
      if (r?.ok === false) throw refuse('stale', 'Someone else changed the sender id. Reload to see it.');
      if (!r?.ok) throw new ForbiddenException({ error: { code: 'forbidden', message: 'Your role does not allow this' } });
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'sms_sender.saved', meta, { type: 'workspace', id: ctx.workspaceId, diff: { fields: ['header', 'entity_id'] } });
    });
    return this.settings(ctx);
  }

  /** For whoever runs the server. */
  async waiting(ctx: AuthContext): Promise<WaitingSmsSender[]> {
    assertCan(ctx.role, 'sms.manage');
    const [r] = await this.inTenant(ctx, async (tx) => rows<{ w: WaitingSmsSender[] | null }>(await tx.execute(sql`select sms_senders_waiting() as w`)));
    if (!r?.w) throw new ForbiddenException({ error: { code: 'forbidden', message: 'Your role does not allow this' } });
    return r.w;
  }

  async senderReady(ctx: AuthContext, workspaceId: string, { header, entityId }: SmsSenderReadyInput, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'sms.manage');
    await this.waiting(ctx);
    await this.inTenant(ctx, async (tx) => {
      const [r] = rows<{ ok: boolean }>(await tx.execute(sql`select sms_sender_ready(${workspaceId}::uuid, ${header}, ${entityId}) as ok`));
      if (!r?.ok) throw refuse('stale', 'This sender id has changed or is added already. Reload to see it.');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'sms_sender.ready', meta, { type: 'workspace', id: workspaceId });
    });
  }

  // Texts -----------------------------------------------------------------------------
  async templates(ctx: AuthContext): Promise<SmsTemplate[]> {
    assertCan(ctx.role, 'inbox.read');
    return this.inTenant(ctx, (tx) => tx.select(templateColumns).from(smsTemplates).orderBy(sql`lower(${smsTemplates.name})`, smsTemplates.id).limit(500));
  }

  async createTemplate(ctx: AuthContext, input: CreateSmsTemplateInput, meta: RequestMeta): Promise<{ template: SmsTemplate; created: boolean }> {
    assertCan(ctx.role, 'sms.manage');
    const setup = this.ready();
    const same = (t: SmsTemplate) => t.name === input.name && t.kind === input.kind && t.dltId === input.dltId && t.body === input.body;
    const changed = () => new ConflictException({ error: { code: 'stale', message: 'Your sender id changed meanwhile. Register this text for the new one.' } });
    const taken = () => refuse('dlt_id_taken', 'A text with this template id is here already.');
    const { sender, had } = await this.inTenant(ctx, async (tx) => ({
      sender: (await tx.select({ id: smsSenders.id, header: smsSenders.header, entityId: smsSenders.entityId, readyAt: smsSenders.readyAt }).from(smsSenders))[0],
      had: await tx.select(templateColumns).from(smsTemplates).where(sql`${smsTemplates.id} = ${input.id} or ${smsTemplates.dltId} = ${input.dltId}`),
    }));
    const again = had.find((t) => t.id === input.id);
    if (again) { if (same(again)) return { template: again, created: false }; throw refuse('id_taken', 'This id is already used'); }
    if (had.length) throw taken();
    if (!sender?.readyAt) throw refuse('sender_not_ready', 'Your sender id has to be ready first.');
    let providerId: string;
    try {
      // The provider has no key for a retry, so a lost answer leaves a spare copy there that nobody uses.
      providerId = await smsRegister(setup, { name: input.name, header: sender.header, dltId: input.dltId, body: input.body });
    } catch (err) {
      if (err instanceof SmsRefused) throw new BadRequestException({ error: { code: 'sms_refused', message: `The SMS provider did not take this text: ${err.message}` } });
      throw new BadGatewayException({ error: { code: 'sms_unreachable', message: 'The SMS provider did not answer. Try again in a minute.' } });
    }
    try {
      return await this.inTenant(ctx, async (tx) => {
        // Registered under the sender id of a moment ago: it does not go to another one named since.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('sms_sender:' || app_workspace_id()::text, 0))`);
        const [now] = await tx.select({ header: smsSenders.header, entityId: smsSenders.entityId }).from(smsSenders);
        if (now?.header !== sender.header || now.entityId !== sender.entityId) throw changed();
        const [template] = await tx.insert(smsTemplates).values({ ...input, workspaceId: ctx.workspaceId, senderId: sender.id, providerId, blanks: smsBlanks(input.body) }).returning(templateColumns);
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'sms_template.created', meta, { type: 'sms_template', id: input.id });
        return { template: template!, created: true };
      });
    } catch (err) {
      if (pgCode(err) === '23505') {
        // The same request, sent twice at once: the other one was first.
        const [first] = await this.inTenant(ctx, (tx) => tx.select(templateColumns).from(smsTemplates).where(eq(smsTemplates.id, input.id)));
        if (first && same(first)) return { template: first, created: false };
        throw first ? refuse('id_taken', 'This id is already used') : taken();
      }
      // The sender id was changed or taken away meanwhile.
      if (pgCode(err) === '23503' || pgCode(err) === '42501') throw refuse('sender_not_ready', 'Your sender id has to be ready first.');
      throw err;
    }
  }

  async removeTemplate(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'sms.manage');
    await this.inTenant(ctx, async (tx) => {
      const [gone] = await tx.delete(smsTemplates).where(eq(smsTemplates.id, id)).returning({ id: smsTemplates.id });
      if (!gone) throw notFound('Text');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'sms_template.deleted', meta, { type: 'sms_template', id });
    });
  }

  // Sending ---------------------------------------------------------------------------
  async send(ctx: AuthContext, input: SendSmsInput, meta: RequestMeta): Promise<{ message: SmsMessage; created: boolean }> {
    assertCan(ctx.role, 'inbox.write');
    const setup = this.ready();
    const params = input.params.map(clean);
    return this.inTenant(ctx, async (tx) => {
      const contact = 'contactId' in input.to;
      const recordId = 'contactId' in input.to ? input.to.contactId : input.to.leadId;
      const table = contact ? contacts : leads;
      // The same message asked for twice at the same moment is one message.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('sms:' || ${input.id}, 0))`);
      const [had] = await tx.select({ templateId: smsMessages.templateId, params: smsMessages.params, contactId: smsMessages.contactId, leadId: smsMessages.leadId, authorId: smsMessages.authorId }).from(smsMessages).where(eq(smsMessages.id, input.id));
      if (had) {
        // Null: the text it was made from was deleted since.
        if ((had.templateId !== null && had.templateId !== input.templateId) || had.authorId !== ctx.userId || (contact ? had.contactId : had.leadId) !== recordId || JSON.stringify(had.params) !== JSON.stringify(params)) throw refuse('id_taken', 'This id is already used');
        return { message: await this.one(tx, input.id), created: false };
      }
      const [person] = await tx.select({ phone: table.phone }).from(table).where(and(eq(table.id, recordId), isNull(table.deletedAt)));
      if (!person) throw notFound(contact ? 'Contact' : 'Lead');
      if (!person.phone) throw refuse('no_phone', 'There is no phone number on this record.');
      if ((input.phone ?? (input.agreed ? null : person.phone)) !== person.phone) throw refuse('stale', 'Their number has changed. Reload to see it.');
      if (!/^\+91[6-9]\d{9}$/.test(person.phone)) throw refuse('not_indian', 'SMS go to Indian mobile numbers only.');
      const [t] = await tx.select(templateColumns).from(smsTemplates).where(eq(smsTemplates.id, input.templateId));
      if (!t) throw notFound('Text');
      if (t.blanks !== params.length || params.some((p) => !p)) throw invalid('Fill in every blank');
      const [consent] = await tx.select({ state: channelConsents.state }).from(channelConsents).where(and(eq(channelConsents.channel, 'sms'), eq(channelConsents.phone, person.phone)));
      if (consent?.state === 'out') throw refuse('opted_out', 'They asked not to get SMS from you.');
      if (t.kind === 'promotional' && !consent) {
        if (!input.agreed) throw refuse('consent_needed', 'Advertising by SMS may only go to people who agreed to it.');
        const [noted] = await tx.insert(channelConsents).values({ id: newId(), workspaceId: ctx.workspaceId, channel: 'sms', phone: person.phone, state: 'in', source: 'team', notedBy: ctx.userId }).onConflictDoNothing().returning({ id: channelConsents.id });
        if (noted) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'consent.given', meta, { type: contact ? 'contact' : 'lead', id: recordId, diff: { fields: ['sms'] } });
      }
      const body = smsFill(t.body, params);
      const parts = smsParts(body);
      const costPaise = parts * setup.pricePaise;
      try {
        // Named columns only: the role may not write the rest, not even as defaults.
        await tx.transaction((sp) => sp.execute(sql`insert into sms_messages (id, workspace_id, template_id, contact_id, lead_id, author_id, phone, body, params, parts, cost_paise, next_at)
          values (${input.id}, ${ctx.workspaceId}, ${t.id}, ${contact ? recordId : null}, ${contact ? null : recordId}, ${ctx.userId}, ${person.phone}, ${body},
            array(select jsonb_array_elements_text(${JSON.stringify(params)}::jsonb)), ${parts}, ${costPaise}, sms_time(${t.kind}))`));
      } catch (err) {
        if (pgCode(err) === '23505') throw refuse('id_taken', 'This id is already used');
        throw err;
      }
      const [paid] = rows<{ r: string }>(await tx.execute(sql`select wallet_spend(${ctx.workspaceId}::uuid, 'sms', ${parts}, ${costPaise}, ${`sms:${input.id}`}) as r`));
      if (paid?.r === 'capped') throw refuse('wallet_capped', 'This month’s limit on the wallet is reached. An owner can raise it under Plan and billing.');
      if (paid?.r !== 'ok') throw refuse('wallet_empty', 'There is not enough in the wallet for this SMS. An owner can top it up under Plan and billing.');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'sms.sent', meta, { type: contact ? 'contact' : 'lead', id: recordId });
      return { message: await this.one(tx, input.id), created: true };
    });
  }

  async messages(ctx: AuthContext, q: ListSmsQuery): Promise<SmsPage> {
    assertCan(ctx.role, 'inbox.read');
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    return this.inTenant(ctx, async (tx) => {
      const found = await this.find(tx, sql`${q.contactId ? sql`and m.contact_id = ${q.contactId}` : sql``} ${q.leadId ? sql`and m.lead_id = ${q.leadId}` : sql``}
        ${after ? sql`and (m.created_at, m.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}`, q.limit + 1);
      const page = found.slice(0, q.limit);
      const last = page.at(-1);
      return { items: page.map(toMessage), nextCursor: found.length > q.limit && last ? encodeCursor(last.at_text, last.id) : null };
    });
  }

  // MSG91 -----------------------------------------------------------------------------
  /** What MSG91 tells about one message, or that someone wrote STOP. */
  async receive(body: unknown): Promise<void> {
    const told = this.setup && readSmsReport(this.setup, body);
    if (!told) throw new ForbiddenException({ error: { code: 'bad_signature', message: 'Not accepted' } });
    for (const t of told) {
      await withoutTenant(this.db, (tx) => tx.execute(t.kind === 'word'
        ? sql`select sms_word(${t.phone}, ${t.state})`
        : sql`select sms_told(${t.id}::uuid, ${t.phone}, ${t.status}, ${t.error}, ${t.blocked})`));
    }
  }

  private async one(tx: Tx, id: string): Promise<SmsMessage> {
    return toMessage((await this.find(tx, sql`and m.id = ${id}`, 1))[0]!);
  }
  private async find(tx: Tx, where: ReturnType<typeof sql>, limit: number): Promise<Row[]> {
    return rows<Row>(await tx.execute(sql`select m.id, m.phone, m.body, m.parts, m.cost_paise, m.status, m.error, m.next_at, m.created_at, u.name as author,
        to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' as at_text
      from sms_messages m left join users u on u.id = m.author_id where m.workspace_id = app_workspace_id() ${where} order by m.created_at desc, m.id desc limit ${limit}`));
  }
  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
