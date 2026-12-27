import { randomInt } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, conversations, eq, googleAccounts, isNull, mailAddresses, messages, savedReplies, sql, withoutTenant, withTenant, type Db, type Tx } from '@c2b/db';
import { MAX_SAVED_REPLIES, type ComposeEmailInput, type Conversation, type CreateSavedReplyInput, type MailSettings, type SavedReply, type UpdateSavedReplyInput } from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, pgCode, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { EmailService } from '../email/email.service.js';
import { bodyHash } from '../paging.js';
import { assertCan } from '../permissions.js';
import { checkFiles, clean, InboxService, team } from './inbox.service.js';
import { LiveHub } from './live.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Saved answer not found' } });
const nameTaken = () => new ConflictException({ error: { code: 'name_taken', message: 'There is a saved answer with that name' } });
const idTaken = () => new ConflictException({ error: { code: 'id_taken', message: 'This id is already used' } });
const LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789';
const replyColumns = { id: savedReplies.id, name: savedReplies.name, body: savedReplies.body, revision: savedReplies.revision };
/** One that was not deleted. */
const kept = (id: string) => and(eq(savedReplies.id, id), isNull(savedReplies.deletedAt));
const stale = () => new ConflictException({ error: { code: 'stale', message: 'Someone changed this answer since you opened it' } });

/** Email in the inbox: the workspace's address, new emails, and saved answers. */
@Injectable()
export class MailService {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CONFIG) private readonly config: Config, private readonly auth: AuthService, private readonly email: EmailService,
    private readonly inbox: InboxService, private readonly live: LiveHub) {}

  /** Whether this server takes mail for workspaces. */
  get on(): boolean {
    return this.config.INBOUND_EMAIL_DOMAIN !== undefined && this.config.SES_INBOUND_TOPIC_ARN !== undefined;
  }

  async settings(ctx: AuthContext): Promise<MailSettings> {
    assertCan(ctx.role, 'inbox.read');
    return this.inTenant(ctx, async (tx) => {
      const address = await this.address(tx);
      const [state] = rows<{ waiting: number }>(await tx.execute(sql`select mail_waiting() as waiting`));
      return { address, receiving: await this.receiving(tx), waiting: state!.waiting, from: { mine: (await this.mailbox(tx))?.email ?? null, team: this.email.on ? address : null } };
    });
  }

  /** Makes the workspace's address; asked again, it is the same one. */
  async createAddress(ctx: AuthContext, meta: RequestMeta): Promise<MailSettings> {
    assertCan(ctx.role, 'mail_address.create');
    if (!this.on) throw new ConflictException({ error: { code: 'mail_off', message: 'Receiving email is not set up on this server yet.' } });
    // Nobody can guess it, so only those it was given to write to it.
    const local = Array.from({ length: 16 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
    await this.inTenant(ctx, async (tx) => {
      // Mail to an address that nothing reads would be lost, and the sender not told.
      if (!(await this.address(tx)) && !(await this.receiving(tx)))
        throw new ConflictException({ error: { code: 'mail_not_ready', message: 'This server is still checking that email reaches it. Try again in a few minutes.' } });
      const made = rows(await tx.execute(sql`insert into mail_addresses (workspace_id, local) values (${ctx.workspaceId}, ${local}) on conflict (workspace_id) do nothing returning workspace_id`));
      if (made.length) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'mail_address.created', meta);
    });
    return this.settings(ctx);
  }

  /** Starts a conversation with an email. */
  async compose(ctx: AuthContext, input: ComposeEmailInput, meta: RequestMeta): Promise<{ conversation: Conversation; created: boolean }> {
    assertCan(ctx.role, 'inbox.write');
    const body = clean(input.body);
    const subject = clean(input.subject).replace(/\s+/g, ' ');
    if (!body || !subject) throw new BadRequestException({ error: { code: 'invalid_input', message: 'Write a subject and a message' } });
    const created = await this.inTenant(ctx, async (tx) => {
      // The same email sent again, also at the same moment, is one email.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('compose:' || ${input.id.toLowerCase()}, 0))`);
      const [had] = await tx.select({ subject: conversations.subject, contactId: conversations.contactId, leadId: conversations.leadId, account: conversations.accountId, to: messages.toEmail, fileIds: messages.fileIds, body: messages.body, authorId: messages.authorId }).from(conversations)
        .leftJoin(messages, and(eq(messages.conversationId, conversations.id), eq(messages.id, input.messageId))).where(eq(conversations.id, input.id));
      if (had) {
        if (had.subject !== subject || had.body !== body || had.authorId !== ctx.userId || had.to?.toLowerCase() !== input.to.toLowerCase()
          || (had.account !== null) !== (input.from === 'mine') || had.fileIds?.join() !== input.fileIds.join()
          || (input.contactId && input.contactId !== had.contactId) || (input.leadId && input.leadId !== had.leadId)) throw idTaken();
        return false;
      }
      const account = input.from === 'mine' ? await this.mailbox(tx) : null;
      const mailbox = input.from === 'mine' ? account?.email : this.email.on ? await this.address(tx) : null;
      if (!mailbox) throw new ConflictException({ error: { code: 'cannot_send', message: input.from === 'mine' ? 'Connect your Gmail first, in Settings.' : 'The workspace cannot send email yet.' } });
      await checkFiles(tx, input.fileIds);
      // The one it was begun from, when it is to them: several leads can have the same address.
      const [contact] = input.leadId ? [] : rows<{ id: string }>(await tx.execute(sql`select id from contacts where email = ${input.to}::citext and deleted_at is null and (${input.contactId ?? null}::uuid is null or id = ${input.contactId ?? null}) limit 1`));
      const [lead] = contact || input.contactId ? [] : rows<{ id: string }>(await tx.execute(sql`select id from leads where email = ${input.to}::citext and deleted_at is null and (${input.leadId ?? null}::uuid is null or id = ${input.leadId ?? null}) order by created_at desc, id desc limit 1`));
      if ((input.contactId && !contact) || (input.leadId && !lead)) throw new NotFoundException({ error: { code: 'not_found', message: 'This person was deleted or has another email address now. Reload the page.' } });
      const preview = Array.from(body.replace(/\s+/g, ' ')).slice(0, 200).join('');
      try {
        // Named columns only: the role may not write the rest, not even as defaults.
        await tx.transaction((sp) => sp.execute(sql`insert into conversations (id, workspace_id, channel, account_id, mailbox, subject, email, contact_id, lead_id, assignee_id, assigned_at, status, preview)
          values (${input.id}, ${ctx.workspaceId}, 'email', ${account?.id ?? null}, ${mailbox}, ${subject}, ${input.to}, ${contact?.id ?? null}, ${lead?.id ?? null}, ${ctx.userId}, now(), 'pending', ${preview})`));
        await tx.insert(messages).values({ id: input.messageId, workspaceId: ctx.workspaceId, conversationId: input.id, direction: 'out', authorId: ctx.userId, body, delivery: 'queued', fileIds: input.fileIds });
      } catch (err) {
        if (pgCode(err) === '23505') throw idTaken();
        throw err;
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'conversation.started', meta, { type: 'conversation', id: input.id });
      return true;
    });
    if (created) this.live.tell(team(ctx.workspaceId), { id: input.id });
    return { conversation: await this.inbox.get(ctx, input.id), created };
  }

  /** SES has put an email in the bucket. The worker reads it there. */
  async received(body: unknown): Promise<void> {
    const message = await this.email.hear(body, this.on ? this.config.SES_INBOUND_TOPIC_ARN : undefined);
    if (message === null) return;
    let m: { mail?: { timestamp?: unknown }; receipt?: { recipients?: unknown; spamVerdict?: { status?: string }; virusVerdict?: { status?: string }; action?: { objectKey?: unknown } } };
    try { m = JSON.parse(message); } catch { return; }
    const r = m?.receipt;
    if (!r || typeof r.action?.objectKey !== 'string' || !Array.isArray(r.recipients) || r.spamVerdict?.status === 'FAIL' || r.virusVerdict?.status === 'FAIL') return;
    const domain = `@${this.config.INBOUND_EMAIL_DOMAIN}`;
    const locals = r.recipients.slice(0, 50).flatMap((to) => (typeof to === 'string' && to.toLowerCase().endsWith(domain) ? [to.toLowerCase().slice(0, -domain.length)] : [])).filter((l) => /^[a-z0-9]{12,32}$/.test(l));
    if (!locals.length) return;
    const time = typeof m.mail?.timestamp === 'string' ? Date.parse(m.mail.timestamp) : NaN;
    const payload = { object: r.action.objectKey, at: new Date(Number.isNaN(time) ? Date.now() : time).toISOString() };
    await withoutTenant(this.db, (tx) => tx.execute(sql`select ses_received(${`{${locals.join(',')}}`}::text[], ${payload.object}, ${JSON.stringify(payload)}::jsonb)`));
  }

  // Saved answers ------------------------------------------------------------------
  async replies(ctx: AuthContext): Promise<SavedReply[]> {
    assertCan(ctx.role, 'inbox.read');
    return this.inTenant(ctx, (tx) => tx.select(replyColumns).from(savedReplies).where(isNull(savedReplies.deletedAt)).orderBy(sql`lower(${savedReplies.name})`).limit(MAX_SAVED_REPLIES));
  }

  async createReply(ctx: AuthContext, input: CreateSavedReplyInput, meta: RequestMeta): Promise<{ reply: SavedReply; created: boolean }> {
    assertCan(ctx.role, 'inbox.write');
    return this.inTenant(ctx, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('saved_replies:' || app_workspace_id()::text, 0))`);
      const createHash = bodyHash(input);
      const [had] = await tx.select({ ...replyColumns, hash: savedReplies.createHash, deletedAt: savedReplies.deletedAt }).from(savedReplies).where(eq(savedReplies.id, input.id));
      if (had) {
        const { hash, deletedAt, ...reply } = had;
        if (!createHash.equals(hash)) throw idTaken();
        if (deletedAt) throw new ConflictException({ error: { code: 'deleted', message: 'This saved answer was deleted meanwhile' } });
        return { reply, created: false };
      }
      if ((await tx.$count(savedReplies, isNull(savedReplies.deletedAt))) >= MAX_SAVED_REPLIES) throw new ConflictException({ error: { code: 'too_many', message: `You can keep ${MAX_SAVED_REPLIES} saved answers. Delete some first.` } });
      const [made] = await this.unique(() => tx.transaction((sp) => sp.insert(savedReplies).values({ ...input, createHash, workspaceId: ctx.workspaceId, createdBy: ctx.userId }).returning(replyColumns)));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'saved_reply.created', meta, { type: 'saved_reply', id: input.id });
      return { reply: made!, created: true };
    });
  }

  async updateReply(ctx: AuthContext, id: string, { expectedRevision, ...input }: UpdateSavedReplyInput, meta: RequestMeta): Promise<SavedReply> {
    assertCan(ctx.role, 'inbox.write');
    return this.inTenant(ctx, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('saved_replies:' || app_workspace_id()::text, 0))`);
      const [now] = await tx.select({ revision: savedReplies.revision }).from(savedReplies).where(kept(id)).for('update');
      if (!now) throw notFound();
      if (now.revision !== expectedRevision) throw stale();
      const [saved] = await this.unique(() => tx.transaction((sp) => sp.update(savedReplies).set({ ...input, revision: expectedRevision + 1 }).where(eq(savedReplies.id, id)).returning(replyColumns)));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'saved_reply.updated', meta, { type: 'saved_reply', id, diff: { fields: Object.keys(input) } });
      return saved!;
    });
  }

  async removeReply(ctx: AuthContext, id: string, expectedRevision: number, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'inbox.write');
    await this.inTenant(ctx, async (tx) => {
      const [now] = await tx.select({ revision: savedReplies.revision }).from(savedReplies).where(kept(id)).for('update');
      if (!now) throw notFound();
      if (now.revision !== expectedRevision) throw stale();
      await tx.update(savedReplies).set({ deletedAt: new Date(), revision: expectedRevision + 1 }).where(eq(savedReplies.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'saved_reply.deleted', meta, { type: 'saved_reply', id });
    });
  }

  private async unique<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); } catch (err) { if (pgCode(err) === '23505') throw nameTaken(); throw err; }
  }
  private async address(tx: Tx): Promise<string | null> {
    if (!this.on) return null;
    const [a] = await tx.select({ local: mailAddresses.local }).from(mailAddresses);
    return a ? `${a.local}@${this.config.INBOUND_EMAIL_DOMAIN}` : null;
  }
  private async receiving(tx: Tx): Promise<boolean> {
    return this.on && rows<{ ok: boolean }>(await tx.execute(sql`select mail_intake_works(${this.config.INBOUND_EMAIL_DOMAIN}) as ok`))[0]!.ok;
  }
  /** The person's own, if we may use it: row-level security shows them no other. */
  private async mailbox(tx: Tx): Promise<{ id: string; email: string } | undefined> {
    return (await tx.select({ id: googleAccounts.id, email: googleAccounts.email }).from(googleAccounts).where(and(eq(googleAccounts.mail, true), eq(googleAccounts.broken, false))))[0];
  }
  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
