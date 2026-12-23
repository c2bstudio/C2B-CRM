import { createHash, createHmac } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, type MessageEvent } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { and, chatWidgets, conversationReads, conversations, desc, eq, memberships, messages, newId, sql, withoutTenant, withTenant, type Db, type SQL, type Tx } from '@c2b/db';
import type {
  ChatWidget, Conversation, ConversationPage, ListConversationsQuery, Message, MessagePage, PublicChat, SaveChatWidgetInput, SendMessageInput, UpdateConversationInput,
  VisitorMessage, VisitorMessageInput, VisitorReceipt,
} from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { limitChat, limitChatRead, limitChatSend, limitChatStart } from '../auth/rate-limit.js';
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
const columns = {
  id: conversations.id, channel: conversations.channel, name: conversations.name, email: conversations.email, status, snoozedUntil: conversations.snoozedUntil,
  assigneeId: conversations.assigneeId, preview: conversations.preview, customerWorkspace: conversations.customerWorkspace, rating: conversations.rating, lastMessageAt: conversations.lastMessageAt, createdAt: conversations.createdAt, revision: conversations.revision,
  unread: sql<boolean>`coalesce(conversations.last_inbound_at > ${lastRead}, false)`, mentioned: mentioned(lastRead), at: at(sql`conversations.last_message_at`),
};
const messageColumns = {
  id: messages.id, direction: messages.direction, authorId: messages.authorId, body: messages.body, mentions: messages.mentions, createdAt: messages.createdAt,
};
const widgetColumns = { id: chatWidgets.id, enabled: chatWidgets.enabled, greeting: chatWidgets.greeting, assign: chatWidgets.assign, revision: chatWidgets.revision };
const toMessage = (m: Omit<Message, 'createdAt'> & { createdAt: Date }): Message => ({ ...m, createdAt: m.createdAt.toISOString() });
/** Text without control characters, which Postgres or a screen could choke on. */
export const clean = (v: string) => v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\p{Cs}/gu, '').trim();
const sha = (token: string) => createHash('sha256').update(token).digest();
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const team = (workspaceId: string) => `team:${workspaceId}`;
export const visitor = (conversationId: string) => `visitor:${conversationId}`;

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

  async list(ctx: AuthContext, q: ListConversationsQuery): Promise<ConversationPage> {
    assertCan(ctx.role, 'inbox.read');
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    const found = await this.inTenant(ctx, (tx) => tx.select(columns).from(conversations).where(and(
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
      return { items: page.map(({ at: _at, ...m }) => toMessage(m)), nextCursor: found.length > limit && last ? encodeCursor(last.at, last.id) : null };
    });
  }

  async send(ctx: AuthContext, id: string, input: SendMessageInput, meta: RequestMeta): Promise<{ message: Message; created: boolean }> {
    assertCan(ctx.role, 'inbox.write');
    const direction = input.kind === 'note' ? 'note' as const : 'out' as const;
    const body = clean(input.body);
    if (!body) throw new BadRequestException({ error: { code: 'invalid_input', message: 'body: Write a message' } });
    const mentions = [...new Set(input.mentions.map((m) => m.toLowerCase()))];
    const saved = await this.inTenant(ctx, async (tx) => {
      const [conversation] = await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, id)).for('update');
      if (!conversation) throw notFound();
      if (mentions.length) await this.checkMembers(tx, mentions);
      const [made] = await tx.insert(messages).values({
        id: input.id, workspaceId: ctx.workspaceId, conversationId: id, direction, authorId: ctx.userId, body, mentions, createdAt: sql`clock_timestamp()`,
      }).onConflictDoNothing().returning(messageColumns);
      if (!made) {
        const [had] = await tx.select(messageColumns).from(messages).where(and(eq(messages.id, input.id), eq(messages.conversationId, id)));
        if (!had || had.direction !== direction || had.body !== body || had.authorId !== ctx.userId || had.mentions.toSorted().join() !== mentions.toSorted().join()) throw idTaken();
        return { message: toMessage(had), created: false };
      }
      await tx.update(conversations).set({ lastMessageAt: made.createdAt, ...(direction === 'out' && { preview: Array.from(body.replace(/\s+/g, ' ')).slice(0, 200).join('') }) }).where(eq(conversations.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, direction === 'out' ? 'conversation.replied' : 'conversation.noted', meta, { type: 'conversation', id });
      return { message: toMessage(made), created: true };
    });
    this.live.tell(team(ctx.workspaceId), { id });
    if (direction === 'out') this.live.tell(visitor(id));
    return saved;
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

  private readonly toConversation = ({ at: _at, ...c }: Omit<Conversation, 'snoozedUntil' | 'lastMessageAt' | 'createdAt'> & { at: string; snoozedUntil: Date | null; lastMessageAt: Date; createdAt: Date }): Conversation => ({
    ...c, snoozedUntil: c.status === 'snoozed' ? c.snoozedUntil?.toISOString() ?? null : null, lastMessageAt: c.lastMessageAt.toISOString(), createdAt: c.createdAt.toISOString(),
  });

  private async one(tx: Tx, id: string): Promise<Conversation> {
    const [row] = await tx.select(columns).from(conversations).where(eq(conversations.id, id));
    if (!row) throw notFound();
    return this.toConversation(row);
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
