import { createHash, createHmac } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, type MessageEvent } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { and, chatWidgets, conversationReads, conversations, desc, eq, files, inArray, isNull, fillTemplate, memberships, messages, newId, sql, withoutTenant, withTenant, whatsappTemplates, type Db, type SQL, type Tx } from '@c2b/db';
import type {
  ChatWidget, Conversation, ConversationPage, ListConversationsQuery, Message, MessagePage, PublicChat, SaveChatWidgetInput, SendMessageInput, UpdateConversationInput,
  VisitorMessage, VisitorMessageInput, VisitorReceipt,
} from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { limitChat, limitChatRead, limitChatSend, limitChatStart, limitMail } from '../auth/rate-limit.js';
import { assertCan } from '../permissions.js';
import { decodeCursor, encodeCursor } from '../paging.js';
import { LiveHub } from './live.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Conversation not found' } });
const chatOff = () => new NotFoundException({ error: { code: 'chat_off', message: 'This chat is not available.' } });
const idTaken = () => new ConflictException({ error: { code: 'id_taken', message: 'This id is already used' } });
const stale = (what: string) => new ConflictException({ error: { code: 'stale', message: `${what} changed meanwhile. Reload to see it.` } });

const at = (column: SQL) => sql<string>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`;
/** A snooze that is over counts as open. */
const status = sql<Conversation['status']>`case when conversations.status = 'snoozed' and conversations.snoozed_until <= now() then 'open' else conversations.status end`;
const lastRead = sql`coalesce((select r.read_at from conversation_reads r where r.workspace_id = conversations.workspace_id and r.conversation_id = conversations.id and r.user_id = app_actor_id()), '-infinity')`;
const mentioned = (since: SQL) => sql<boolean>`exists (select from messages m where m.workspace_id = conversations.workspace_id and m.conversation_id = conversations.id
  and m.direction = 'note' and app_actor_id() = any (m.mentions) and m.created_at > ${since})`;
const about = (table: 'contacts' | 'leads', column: string) => sql<{ id: string; name: string } | null>`(select jsonb_build_object('id', r.id, 'name', r.name) from ${sql.identifier(table)} r
  where r.workspace_id = conversations.workspace_id and r.id = conversations.${sql.identifier(column)} and r.deleted_at is null)`;
/** Row-level security shows a person only their own Google account, so a colleague's reads as not theirs. */
const reply = (domain: string | undefined, on: boolean) => sql<Conversation['reply']>`case when conversations.channel = 'chat' then 'yes'
  when conversations.channel = 'whatsapp' then coalesce((select case when w.broken then 'broken' when conversations.answer_until > now() then 'yes' else 'late' end from whatsapp_accounts w where w.workspace_id = conversations.workspace_id), 'gone')
  when conversations.account_id is not null then coalesce((select case when g.broken then 'broken' when g.mail then 'yes' else 'gone' end from google_accounts g where g.workspace_id = conversations.workspace_id and g.id = conversations.account_id), 'not_yours')
  when conversations.mailbox::text = (select a.local || '@' || ${domain ?? null}::text from mail_addresses a where a.workspace_id = conversations.workspace_id) then ${on ? 'yes' : 'off'} else 'gone' end`;
const optedOut = sql<boolean>`exists (select from channel_consents o where o.workspace_id = conversations.workspace_id and o.channel = 'whatsapp' and o.phone = conversations.phone and o.state = 'out')`;
const baseColumns = {
  subject: conversations.subject, mailbox: conversations.mailbox, phone: conversations.phone, answerUntil: conversations.answerUntil, optedOut, contact: about('contacts', 'contact_id'), lead: about('leads', 'lead_id'),
  id: conversations.id, channel: conversations.channel, name: conversations.name, email: conversations.email, status, snoozedUntil: conversations.snoozedUntil,
  assigneeId: conversations.assigneeId, preview: conversations.preview, customerWorkspace: conversations.customerWorkspace, rating: conversations.rating, lastMessageAt: conversations.lastMessageAt, createdAt: conversations.createdAt, revision: conversations.revision,
  unread: sql<boolean>`coalesce(conversations.last_inbound_at > ${lastRead}, false)`, mentioned: mentioned(lastRead), at: at(sql`conversations.last_message_at`),
};
const messageColumns = {
  id: messages.id, direction: messages.direction, authorId: messages.authorId, body: messages.body, mentions: messages.mentions, createdAt: messages.createdAt,
  sender: messages.sender, template: sql<boolean>`messages.template is not null`, delivery: messages.delivery, error: messages.error, fileIds: messages.fileIds,
};
const widgetColumns = { id: chatWidgets.id, enabled: chatWidgets.enabled, greeting: chatWidgets.greeting, assign: chatWidgets.assign, revision: chatWidgets.revision };
type MessageRow = Omit<Message, 'createdAt' | 'files'> & { createdAt: Date; fileIds: string[] };
/** With the files each came or goes with; one deleted since is left out. */
async function toMessages(tx: Tx, found: MessageRow[]): Promise<Message[]> {
  const ids = found.flatMap((m) => m.fileIds);
  const kept = new Map(ids.length ? (await tx.select({ id: files.id, name: files.name, size: files.sizeBytes, status: files.status }).from(files).where(and(inArray(files.id, ids), isNull(files.deletedAt)))).map((f) => [f.id, { ...f, name: f.name ?? '' }]) : []);
  return found.map(({ fileIds, ...m }) => ({ ...m, createdAt: m.createdAt.toISOString(), files: fileIds.flatMap((id) => kept.get(id) ?? []) }));
}
/** Text without control characters, which Postgres or a screen could choke on. */
export const clean = (v: string) => v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\p{Cs}/gu, '').trim();
const sha = (token: string) => createHash('sha256').update(token).digest();
/** Gmail takes 25 MB, and files grow by a third on their way. */
const MAX_MAIL_BYTES = 18 * 1024 * 1024;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const team = (workspaceId: string) => `team:${workspaceId}`;
export const visitor = (conversationId: string) => `visitor:${conversationId}`;

const CANNOT: Record<Exclude<Conversation['reply'], 'yes'>, string> = {
  not_yours: 'This is in a colleague’s own mailbox, so only they can answer it.', broken: 'Google no longer lets us in. Connect it again in Settings.',
  gone: 'The mailbox this came to is no longer connected.', off: 'Sending email is not set up on this server yet.', late: 'More than 24 hours passed since they last wrote, so WhatsApp only takes a template.',
};
const CANNOT_WHATSAPP: Partial<typeof CANNOT> = { broken: 'Meta no longer lets us in. Connect the number again in Settings.', gone: 'No WhatsApp number is connected any more.' };
export function assertReply({ reply, channel }: Pick<Conversation, 'reply' | 'channel'>): void {
  if (reply !== 'yes') throw new ConflictException({ error: { code: 'cannot_reply', message: (channel === 'whatsapp' && CANNOT_WHATSAPP[reply]) || CANNOT[reply] } });
}
/** Only checked files of this workspace go out, and no receipts: not everyone may see those. */
export async function checkFiles(tx: Tx, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const found = await tx.select({ size: files.sizeBytes }).from(files).where(and(inArray(files.id, ids), isNull(files.deletedAt), isNull(files.expenseId), eq(files.status, 'ready')));
  if (found.length !== new Set(ids).size) throw new BadRequestException({ error: { code: 'file_not_ready', message: 'A file is missing or still being checked. Wait a moment, or take it out.' } });
  if (found.reduce((sum, f) => sum + f.size, 0) > MAX_MAIL_BYTES) throw new BadRequestException({ error: { code: 'files_too_big', message: 'The files are too big for one email. The most is 18 MB together.' } });
}

interface History { id: string; email: string | null; messages: VisitorMessage[] }

/** The team's shared inbox, and the chat visitors write to it from. */
@Injectable()
export class InboxService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    private readonly auth: AuthService,
    private readonly live: LiveHub,
  ) {}

  private get columns() {
    return { ...baseColumns, reply: reply(this.config.INBOUND_EMAIL_DOMAIN, this.config.EMAIL_FROM !== undefined) };
  }

  async list(ctx: AuthContext, q: ListConversationsQuery): Promise<ConversationPage> {
    assertCan(ctx.role, 'inbox.read');
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    const found = await this.inTenant(ctx, (tx) => tx.select(this.columns).from(conversations).where(and(
      q.contactId ? eq(conversations.contactId, q.contactId) : undefined,
      q.leadId ? eq(conversations.leadId, q.leadId) : undefined,
      q.status === 'all' ? undefined
        : q.status === 'open' ? sql`(${conversations.status} = 'open' or (${conversations.status} = 'snoozed' and ${conversations.snoozedUntil} <= now()))`
          : q.status === 'snoozed' ? sql`${conversations.status} = 'snoozed' and ${conversations.snoozedUntil} > now()`
            : eq(conversations.status, q.status),
      q.who === 'me' ? eq(conversations.assigneeId, ctx.userId) : q.who === 'nobody' ? sql`${conversations.assigneeId} is null` : q.who === 'mentions' ? mentioned(sql`'-infinity'`) : undefined,
      after ? sql`(${conversations.lastMessageAt}, ${conversations.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : undefined,
    )).orderBy(desc(conversations.lastMessageAt), desc(conversations.id)).limit(q.limit + 1));
    const page = found.slice(0, q.limit);
    const last = page.at(-1);
    return { items: page.map(this.toConversation), nextCursor: found.length > q.limit && last ? encodeCursor(last.at, last.id) : null };
  }

  async get(ctx: AuthContext, id: string): Promise<Conversation> {
    assertCan(ctx.role, 'inbox.read');
    return this.inTenant(ctx, (tx) => this.one(tx, id));
  }

  async messages(ctx: AuthContext, id: string, cursor: string | undefined, limit: number): Promise<MessagePage> {
    assertCan(ctx.role, 'inbox.read');
    const after = cursor ? decodeCursor(cursor) : null;
    return this.inTenant(ctx, async (tx) => {
      await this.one(tx, id);
      const found = await tx.select({ ...messageColumns, at: at(sql`messages.created_at`) }).from(messages)
        .where(and(eq(messages.conversationId, id), after ? sql`(${messages.createdAt}, ${messages.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : undefined))
        .orderBy(desc(messages.createdAt), desc(messages.id)).limit(limit + 1);
      const page = found.slice(0, limit);
      const last = page.at(-1);
      return { items: await toMessages(tx, page.map(({ at: _at, ...m }) => m)), nextCursor: found.length > limit && last ? encodeCursor(last.at, last.id) : null };
    });
  }

  async send(ctx: AuthContext, id: string, input: SendMessageInput, meta: RequestMeta): Promise<{ message: Message; created: boolean }> {
    assertCan(ctx.role, 'inbox.write');
    const direction = input.kind === 'note' ? 'note' as const : 'out' as const;
    const body = clean(input.body);
    if (!body) throw new BadRequestException({ error: { code: 'invalid_input', message: 'body: Write a message' } });
    const mentions = [...new Set(input.mentions.map((m) => m.toLowerCase()))];
    const saved = await this.inTenant(ctx, async (tx) => {
      const [conversation] = await tx.select({ channel: conversations.channel, email: conversations.email, reply: this.columns.reply }).from(conversations).where(eq(conversations.id, id)).for('update');
      if (!conversation) throw notFound();
      // The chat shows it at once; the others are sent by the worker.
      const queued = direction === 'out' && conversation.channel !== 'chat';
      if (input.fileIds.length && !queued) throw new BadRequestException({ error: { code: 'no_files_here', message: 'Files can only go with an email or a WhatsApp message' } });
      if (queued && conversation.channel === 'whatsapp') {
        if (input.fileIds.length > 1) throw new BadRequestException({ error: { code: 'one_file', message: 'WhatsApp takes one file with a message. Send them one by one.' } });
        const most = input.fileIds.length ? 1024 : 4096;
        if (body.length > most) throw new BadRequestException({ error: { code: 'too_long', message: `Keep it under ${most.toLocaleString('en')} characters for WhatsApp${input.fileIds.length ? ' when a file goes with it' : ''}.` } });
      }
      const [had] = await tx.select({ ...messageColumns, to: messages.toEmail }).from(messages).where(and(eq(messages.id, input.id), eq(messages.conversationId, id)));
      if (had) {
        if (had.direction !== direction || had.body !== body || had.authorId !== ctx.userId || had.fileIds.join() !== input.fileIds.join()
          || had.mentions.toSorted().join() !== mentions.toSorted().join() || (conversation.channel === 'email' && direction === 'out' && had.to?.toLowerCase() !== input.to?.toLowerCase())) throw idTaken();
        return { message: (await toMessages(tx, [had]))[0]!, created: false };
      }
      if (mentions.length) await this.checkMembers(tx, mentions);
      if (queued) {
        assertReply(conversation);
        await limitMail(ctx.userId); // website chats have no such limit
        await checkFiles(tx, input.fileIds);
        if (conversation.channel === 'email' && input.to?.toLowerCase() !== conversation.email?.toLowerCase())
          throw new ConflictException({ error: { code: 'stale', message: 'Someone else in this conversation wrote meanwhile, so your answer would go to them. Check the address, then send it again.' } });
      }
      const [made] = await tx.insert(messages).values({
        id: input.id, workspaceId: ctx.workspaceId, conversationId: id, direction, authorId: ctx.userId, body, mentions, createdAt: sql`clock_timestamp()`, ...(queued && { delivery: 'queued' as const, fileIds: input.fileIds }),
      }).onConflictDoNothing().returning(messageColumns);
      if (!made) throw idTaken(); // an id of another workspace
      await tx.update(conversations).set({ lastMessageAt: made.createdAt, ...(direction === 'out' && { preview: Array.from(body.replace(/\s+/g, ' ')).slice(0, 200).join('') }) }).where(eq(conversations.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, direction === 'out' ? 'conversation.replied' : 'conversation.noted', meta, { type: 'conversation', id });
      return { message: (await toMessages(tx, [made]))[0]!, created: true };
    });
    this.live.tell(team(ctx.workspaceId), { id });
    if (direction === 'out') this.live.tell(visitor(id));
    return saved;
  }

  /** Tries a failed answer again. One that is on its way already stays so. */
  async retry(ctx: AuthContext, id: string, messageId: string, meta: RequestMeta): Promise<Message> {
    assertCan(ctx.role, 'inbox.write');
    const message = await this.inTenant(ctx, async (tx) => {
      await this.one(tx, id);
      // Whoever may not run campaigns does not undo a stop. The campaign comes before the rest, as in the worker.
      const [stop] = rows<{ stopped: boolean }>(await tx.execute(sql`select campaign_stopped(${messageId}::uuid) as stopped`));
      if (stop!.stopped) assertCan(ctx.role, 'campaigns.manage');
      // Before the messages, as connecting another number does. It goes from the one that is connected now.
      await tx.execute(sql`select whatsapp_hold()`);
      const of = and(eq(messages.id, messageId), eq(messages.conversationId, id));
      const [had] = await tx.select({ delivery: messages.delivery, template: messages.template, body: messages.body }).from(messages).where(of).for('update');
      if (had?.delivery === 'failed') {
        // Held, as its mailbox may be disconnected right now. Whose it is by now is checked by the database (mail_needs_owner).
        const [c] = await tx.select({ channel: conversations.channel, reply: this.columns.reply }).from(conversations).where(eq(conversations.id, id)).for('update');
        // A template may go at any time; whether they want it is checked when it goes.
        if (c!.reply !== 'late' || !had.template) assertReply(c!);
        if (had.template) {
          const { name, language, params } = had.template;
          const [t] = await tx.select({ body: whatsappTemplates.body, footer: whatsappTemplates.footer }).from(whatsappTemplates)
            .where(and(eq(whatsappTemplates.name, name), eq(whatsappTemplates.language, language), eq(whatsappTemplates.status, 'approved'), eq(whatsappTemplates.usable, true)));
          // Approved for this number, and still the words that are on the screen.
          if (!t || fillTemplate(t.body, params) + (t.footer ? `\n\n${t.footer}` : '') !== had.body) throw new ConflictException({ error: { code: 'template_not_ready', message: 'Its template was changed or cannot be used any more. Send a new message instead.' } });
        }
      }
      const [failed] = await tx.update(messages).set({ delivery: 'queued', error: null, tries: 0, nextAt: new Date() }).where(and(of, eq(messages.delivery, 'failed'))).returning(messageColumns);
      if (failed) {
        if (stop!.stopped) await tx.execute(sql`select campaign_again(${messageId}::uuid)`);
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'conversation.retried', meta, { type: 'conversation', id });
      }
      const [found] = failed ? [failed] : await tx.select(messageColumns).from(messages).where(of);
      if (!found) throw notFound();
      return (await toMessages(tx, [found]))[0]!;
    });
    this.live.tell(team(ctx.workspaceId), { id });
    return message;
  }

  async update(ctx: AuthContext, id: string, input: UpdateConversationInput, meta: RequestMeta): Promise<Conversation> {
    assertCan(ctx.role, 'inbox.write');
    if (input.snoozedUntil && Date.parse(input.snoozedUntil) <= Date.now()) throw new BadRequestException({ error: { code: 'invalid_input', message: 'snoozedUntil: Pick a time to come' } });
    const saved = await this.inTenant(ctx, async (tx) => {
      // The person before the conversation, as removing them does. Checked again below: they may have left while this waited.
      if (input.assigneeId) {
        await this.checkMembers(tx, [input.assigneeId], true);
        await tx.execute(sql`select member_lock(${input.assigneeId}::uuid)`);
      }
      const [now] = await tx.select({ revision: conversations.revision }).from(conversations).where(eq(conversations.id, id)).for('update');
      if (!now) throw notFound();
      if (now.revision !== input.expectedRevision) throw stale('This conversation');
      if (input.assigneeId) await this.checkMembers(tx, [input.assigneeId], true);
      await tx.update(conversations).set({
        ...(input.status && { status: input.status, snoozedUntil: input.snoozedUntil ? new Date(input.snoozedUntil) : null }),
        ...(input.assigneeId !== undefined && { assigneeId: input.assigneeId, assignedAt: input.assigneeId ? new Date() : null }),
        revision: now.revision + 1,
      }).where(eq(conversations.id, id));
      const fields = [...(input.status ? ['status'] : []), ...(input.assigneeId !== undefined ? ['assigneeId'] : [])];
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'conversation.updated', meta, { type: 'conversation', id, diff: { fields } });
      return this.one(tx, id);
    });
    this.live.tell(team(ctx.workspaceId), { id });
    return saved;
  }

  /** Read up to a message the person has on screen, so one that arrives meanwhile stays unread. */
  async read(ctx: AuthContext, id: string, messageId: string): Promise<void> {
    assertCan(ctx.role, 'inbox.read');
    await this.inTenant(ctx, async (tx) => {
      const [seen] = await tx.select({ id: messages.id }).from(messages).where(and(eq(messages.id, messageId), eq(messages.conversationId, id)));
      if (!seen) throw notFound();
      // Copied inside the database: a Date would drop the microseconds and leave it unread.
      const readAt = sql`(select m.created_at from messages m where m.id = ${messageId})`;
      await tx.insert(conversationReads).values({ workspaceId: ctx.workspaceId, conversationId: id, userId: ctx.userId, readAt })
        .onConflictDoUpdate({ target: [conversationReads.workspaceId, conversationReads.conversationId, conversationReads.userId], set: { readAt: sql`greatest(conversation_reads.read_at, excluded.read_at)` } });
    });
  }

  /** `check` proves the session is still good, and still in this workspace. */
  events(ctx: AuthContext, token: string): Observable<MessageEvent> {
    assertCan(ctx.role, 'inbox.read');
    return this.live.stream(team(ctx.workspaceId), `user:${ctx.userId}`, 12, async () => {
      if ((await this.auth.resolve(token)).workspaceId !== ctx.workspaceId) throw new Error('The session moved');
    });
  }

  async widget(ctx: AuthContext): Promise<{ widget: ChatWidget | null }> {
    assertCan(ctx.role, 'inbox.read');
    return this.inTenant(ctx, async (tx) => ({ widget: (await tx.select(widgetColumns).from(chatWidgets))[0] ?? null }));
  }

  async saveWidget(ctx: AuthContext, { expectedRevision, ...input }: SaveChatWidgetInput, meta: RequestMeta): Promise<ChatWidget> {
    assertCan(ctx.role, 'chat_widget.manage');
    return this.inTenant(ctx, async (tx) => {
      const [now] = await tx.select(widgetColumns).from(chatWidgets).for('update');
      if ((now?.revision ?? null) !== expectedRevision) throw stale('The chat');
      const [saved] = now
        ? await tx.update(chatWidgets).set({ ...input, revision: now.revision + 1 }).where(eq(chatWidgets.id, now.id)).returning(widgetColumns)
        : await tx.insert(chatWidgets).values({ id: newId(), workspaceId: ctx.workspaceId, ...input }).onConflictDoNothing().returning(widgetColumns);
      if (!saved) throw stale('The chat'); // someone else made it at the same moment
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'chat_widget.saved', meta, { type: 'chat_widget', id: saved.id, diff: { fields: Object.keys(input) } });
      return saved;
    });
  }

  // Visitors ---------------------------------------------------------------------

  async open(widgetId: string, token: string | undefined, ip: string): Promise<PublicChat> {
    await limitChatRead(ip);
    const { chat, history } = await withoutTenant(this.db, async (tx) => ({
      chat: rows<{ c: { id: string; workspaceId: string; businessName: string; greeting: string } | null }>(await tx.execute(sql`select public_chat(${widgetId}::uuid) as c`))[0]!.c,
      history: await this.history(tx, widgetId, token),
    }));
    if (!chat) throw chatOff();
    return {
      id: chat.id, businessName: chat.businessName, greeting: chat.greeting, online: this.live.online(chat.workspaceId), started: history !== null, hasEmail: Boolean(history?.email),
      messages: (history?.messages ?? []).map((m) => ({ ...m, at: new Date(m.at).toISOString() })),
    };
  }

  async write(widgetId: string, input: VisitorMessageInput, token: string | undefined, ip: string): Promise<VisitorReceipt> {
    await limitChatSend(ip);
    // Only a token that opens a conversation counts: one made up would get round the limit on new ones.
    const known = token && await withoutTenant(this.db, (tx) => this.history(tx, widgetId, token)) ? token : null;
    // Made from what came with the first message, so sending that again finds the same conversation.
    const own = known ?? createHmac('sha256', this.config.SESSION_SECRET).update(`chat.${widgetId.toLowerCase()}.${input.id.toLowerCase()}.${input.key.toLowerCase()}`).digest('base64url');
    if (input.homepage) return { token: own }; // the bot hears that it worked
    const body = clean(input.body);
    if (!body) throw new BadRequestException({ error: { code: 'invalid_input', message: 'body: Write a message' } });
    if (known) await limitChat(sha(known).toString('hex'));
    else await limitChatStart(widgetId.toLowerCase());
    const saved = await withoutTenant(this.db, async (tx) => {
      const [made] = rows<{ conversation_id: string; workspace_id: string; saved: boolean }>(await tx.execute(sql`
      select * from chat_send(${widgetId}::uuid, ${sha(own)}, ${newId()}::uuid, ${input.id}::uuid, ${body}, ${(input.name && clean(input.name)) || null}, ${input.email ?? null})`));
      if (!made) throw chatOff();
      if (!made.saved) throw idTaken(); // in here, so a conversation made for it goes again
      return made;
    });
    this.live.tell(team(saved.workspace_id), { id: saved.conversation_id });
    this.live.tell(visitor(saved.conversation_id));
    return { token: own };
  }

  async visitorEvents(widgetId: string, token: string | undefined, ip: string): Promise<Observable<MessageEvent>> {
    await limitChatRead(ip);
    const history = await withoutTenant(this.db, (tx) => this.history(tx, widgetId, token));
    if (!history) throw notFound();
    return this.live.stream(visitor(history.id), `ip:${ip}`, 30);
  }

  private async history(tx: Tx, widgetId: string, token: string | undefined): Promise<History | null> {
    if (!token || !TOKEN.test(token)) return null;
    return rows<{ h: History | null }>(await tx.execute(sql`select chat_history(${widgetId}::uuid, ${sha(token)}) as h`))[0]!.h;
  }

  private async checkMembers(tx: Tx, ids: string[], canWrite = false): Promise<void> {
    const found = await tx.select({ id: memberships.userId }).from(memberships)
      .where(and(sql`${memberships.userId} in (${sql.join(ids.map((x) => sql`${x}::uuid`), sql`, `)})`, canWrite ? sql`${memberships.role} <> 'viewer'` : undefined));
    if (found.length !== ids.length) throw new BadRequestException({ error: { code: 'invalid_member', message: canWrite ? 'Pick someone in the team who can answer' : 'Someone mentioned is not in the team' } });
  }

  private readonly toConversation = ({ at: _at, ...c }: Omit<Conversation, 'snoozedUntil' | 'answerUntil' | 'lastMessageAt' | 'createdAt'> & { at: string; snoozedUntil: Date | null; answerUntil: Date | null; lastMessageAt: Date; createdAt: Date }): Conversation => ({
    ...c, snoozedUntil: c.status === 'snoozed' ? c.snoozedUntil?.toISOString() ?? null : null, answerUntil: c.answerUntil?.toISOString() ?? null, lastMessageAt: c.lastMessageAt.toISOString(), createdAt: c.createdAt.toISOString(),
  });

  private async one(tx: Tx, id: string): Promise<Conversation> {
    const [row] = await tx.select(this.columns).from(conversations).where(eq(conversations.id, id));
    if (!row) throw notFound();
    return this.toConversation(row);
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
