import { BadRequestException, ConflictException, ForbiddenException, Injectable, Inject, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { and, apiKeys, desc, eq, isNull, memberships, newId, sql, webhookDeliveries, webhookKey, webhooks, webhookSecret, withTenant, type Db, type Tx } from '@c2b/db';
import {
  WEBHOOK_EVENTS, type CreateWebhookInput, type IssuedWebhook, type ListDeliveriesQuery, type UpdateWebhookInput, type Webhook, type WebhookDelivery, type WebhookDeliveryPage, type WebhookEvent,
} from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { bodyHash, decodeCursor, encodeCursor } from '../paging.js';

const MAX_WEBHOOKS = 20;
/** The most secrets that sign at once, however often a new one is made in a day. */
const MAX_SECRETS = 5;
const idTaken = () => new ConflictException({ error: { code: 'id_taken', message: 'This id is already used for something else' } });
const notFound = (what = 'Webhook') => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });

const columns = {
  id: webhooks.id, url: webhooks.url, events: webhooks.events, active: webhooks.active, revision: webhooks.revision,
  gaveUpAt: webhooks.gaveUpAt, failingSince: webhooks.failingSince, createdAt: webhooks.createdAt, handedOver: webhooks.handedOver,
  // Also someone who is still here, but may no longer manage webhooks.
  ownerless: sql<boolean>`not exists (select from memberships m where m.workspace_id = webhooks.workspace_id and m.user_id = webhooks.created_by and m.role in ('owner', 'admin'))`,
};
const toWebhook = (r: { id: string; url: string; events: string[]; active: boolean; revision: number; gaveUpAt: Date | null; failingSince: Date | null; createdAt: Date; handedOver: boolean; ownerless: boolean }): Webhook => ({
  ...r, events: r.events as WebhookEvent[], gaveUpAt: r.gaveUpAt?.toISOString() ?? null, failingSince: r.failingSince?.toISOString() ?? null, createdAt: r.createdAt.toISOString(),
});

const deliveryColumns = {
  id: webhookDeliveries.id, eventId: webhookDeliveries.eventId, event: webhookDeliveries.event, status: webhookDeliveries.status, attempts: webhookDeliveries.attempts,
  lastStatus: webhookDeliveries.lastStatus, lastError: webhookDeliveries.lastError, sentTo: webhookDeliveries.sentTo, data: webhookDeliveries.data, nextAt: webhookDeliveries.nextAt,
  sentAt: webhookDeliveries.sentAt, createdAt: webhookDeliveries.createdAt,
  at: sql<string>`to_char(${webhookDeliveries.createdAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`,
};

/**
 * The calls of webhooks that are off which are out right now. Asked before a change that turned some off is saved: a
 * moment later someone may turn one on again, and its last call to the old place would not be waited for.
 */
export const callsOut = async (tx: Tx): Promise<string[]> =>
  rows<{ claim: string }>(await tx.execute(sql`select c.claim from webhook_calls_out(null, null) c(claim)`)).map((c) => c.claim);

@Injectable()
export class WebhooksService {
  /** Read at the start, so a missing key stops the API then and not at someone's first webhook. */
  private readonly key = webhookKey();
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService) {}

  async list(ctx: AuthContext): Promise<Webhook[]> {
    assertCan(ctx.role, 'api.manage');
    return this.inTenant(ctx, async (tx) =>
      (await tx.select(columns).from(webhooks).where(isNull(webhooks.deletedAt)).orderBy(desc(webhooks.createdAt), desc(webhooks.id)).limit(MAX_WEBHOOKS)).map(toWebhook));
  }

  /** A retry with the same id gives the same webhook and secret again. */
  async create(ctx: AuthContext, input: CreateWebhookInput, meta: RequestMeta): Promise<{ webhook: IssuedWebhook; created: boolean }> {
    assertCan(ctx.role, 'api.manage');
    this.mayHear(ctx, input.events);
    const hash = bodyHash(input);
    return this.inTenant(ctx, async (tx) => {
      // First, as when an agency hands the workspace over, which turns every webhook off.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('webhooks:' || app_workspace_id()::text, 0))`);
      await this.hold(tx, ctx);
      const had = await tx.select({ id: webhooks.id }).from(webhooks).where(isNull(webhooks.deletedAt));
      if (had.length >= MAX_WEBHOOKS && !had.some((w) => w.id === input.id)) {
        throw new ConflictException({ error: { code: 'too_many', message: `A workspace can have ${MAX_WEBHOOKS} webhooks. Remove one first.` } });
      }
      const [made] = await tx.insert(webhooks).values({ id: input.id, workspaceId: ctx.workspaceId, url: input.url, events: input.events, createdBy: ctx.userId, apiKeyId: ctx.keyId ?? null, createHash: hash })
        .onConflictDoNothing({ target: webhooks.id }).returning({ id: webhooks.id });
      if (made) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'webhook.created', meta, { type: 'webhook', id: input.id });
      const [row] = await tx.select({ ...columns, hash: webhooks.createHash, version: webhooks.secretVersion, apiKeyId: webhooks.apiKeyId }).from(webhooks).where(and(eq(webhooks.id, input.id), isNull(webhooks.deletedAt)));
      // The answer holds the secret, so another key does not get it by asking for the same.
      if (!row || !hash.equals(row.hash) || (ctx.keyId && row.apiKeyId !== ctx.keyId)) throw idTaken();
      // It may hear more by now than when it was made.
      this.mayHear(ctx, row.events as WebhookEvent[]);
      const { hash: _, apiKeyId: __, version, ...webhook } = row;
      return { webhook: { ...toWebhook(webhook), secret: webhookSecret(this.key, row.id, version) }, created: Boolean(made) };
    });
  }

  async update(ctx: AuthContext, id: string, input: UpdateWebhookInput, meta: RequestMeta): Promise<IssuedWebhook> {
    assertCan(ctx.role, 'api.manage');
    const saved = await this.inTenant(ctx, async (tx) => {
      await this.hold(tx, ctx);
      const [now] = await tx.select({ ...columns, version: webhooks.secretVersion, apiKeyId: webhooks.apiKeyId, oldest: sql<number | null>`case when ${webhooks.oldSecretUntil} > now() then ${webhooks.oldSecretVersion} end` }).from(webhooks).where(and(eq(webhooks.id, id), isNull(webhooks.deletedAt))).for('update');
      if (!now) throw notFound();
      // What it hears now counts too: a new address would send that to someone who may not read it.
      this.mayHear(ctx, [...(now.events as WebhookEvent[]), ...(input.events ?? [])]);
      // Revoking a key must end everything it set in motion, so it does not touch what another key or a person answers for.
      this.mustOwn(ctx, now.apiKeyId);
      if (now.revision !== input.expectedRevision) {
        throw new ConflictException({ error: { code: 'stale', message: 'Someone changed this webhook since you opened it' } });
      }
      // Whoever handed the workspace over knows the secret, and may be the one the address belongs to.
      const checked = input.newSecret && input.url !== undefined;
      if (now.handedOver && input.active) {
        throw new ConflictException({ error: { code: 'handed_over', message: 'This webhook is from before the workspace was handed over. Save its address with a new signing secret first, and turn it on once your side has that secret.' } });
      }
      const version = now.version + (input.newSecret ? 1 : 0);
      const [row] = await tx.update(webhooks).set({
        ...(input.url !== undefined && { url: input.url }),
        // Failures of the old address or secret do not count against the new one.
        ...(((input.url !== undefined && input.url !== now.url) || input.newSecret) && { failingSince: null }),
        ...(input.events && { events: input.events }),
        // Turned on again it starts with a clean slate, and a day to prove itself.
        ...(input.active !== undefined && { active: input.active, gaveUpAt: null, failingSince: null }),
        apiKeyId: ctx.keyId ?? null, // who saves it answers for it, and it ends with them: the database notes the person
        // The secret the receiver still has signs too for a day, also when the answer with the new one was lost and another is made.
        ...(now.handedOver && checked && { handedOver: false }),
        ...(input.newSecret && now.handedOver && { oldSecretVersion: null, oldSecretUntil: null }),
        ...(input.newSecret && !now.handedOver && { oldSecretVersion: Math.max(now.oldest ?? now.version, version - MAX_SECRETS + 1), oldSecretUntil: sql`now() + interval '1 day'` }),
        secretVersion: version, revision: now.revision + 1,
      }).where(eq(webhooks.id, id)).returning(columns);
      const { expectedRevision: _, ...changes } = input;
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'webhook.updated', meta, { type: 'webhook', id, diff: { fields: Object.keys(changes) } });
      return { ...toWebhook(row!), ...(input.newSecret && { secret: webhookSecret(this.key, id, version) }) };
    });
    if (input.url !== undefined || input.active === false || input.newSecret) await this.callsOver(ctx, { id });
    return saved;
  }

  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'api.manage');
    await this.inTenant(ctx, async (tx) => {
      await this.hold(tx, ctx);
      const [now] = await tx.select({ events: webhooks.events, apiKeyId: webhooks.apiKeyId }).from(webhooks).where(and(eq(webhooks.id, id), isNull(webhooks.deletedAt))).for('update');
      if (!now) throw notFound();
      // What a key may not change it may not end either.
      this.mayHear(ctx, now.events as WebhookEvent[]);
      this.mustOwn(ctx, now.apiKeyId);
      await tx.update(webhooks).set({ deletedAt: sql`now()` }).where(eq(webhooks.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'webhook.deleted', meta, { type: 'webhook', id });
    });
    await this.callsOver(ctx, { id });
  }

  /**
   * Waits for the calls that went out before a change was saved, so nothing goes to the old address, or signed with
   * only the old secret, once the person is told it is done. Takes one webhook, or what callsOut() found. Every call ends within ten seconds of asking where it goes, so after twelve none is left,
   * even one whose worker died before it could say so. Asked through a function of its own: whoever just left, or
   * gave up their own role, may not read the log any more.
   */
  async callsOver(ctx: AuthContext, of: { id: string } | string[]): Promise<void> {
    let out = Array.isArray(of) ? of : null;
    const id = Array.isArray(of) ? null : of.id;
    for (let i = 0; i < 24 && (!out || out.length); i++) {
      const still: { claim: string }[] = await this.inTenant(ctx, async (tx) => rows<{ claim: string }>(await tx.execute(
        sql`select c.claim from webhook_calls_out(${id}::uuid, ${out && `{${out.join(',')}}`}::uuid[]) c(claim)`)));
      if (!still.length) return;
      out = still.map((d) => d.claim);
      await new Promise((done) => setTimeout(done, 500));
    }
  }

  /** Puts a made-up event in the queue, to see whether the other side answers. */
  async test(ctx: AuthContext, id: string, meta: RequestMeta): Promise<WebhookDelivery> {
    assertCan(ctx.role, 'api.manage');
    return this.inTenant(ctx, async (tx) => {
      await this.live(tx, id);
      const [row] = await tx.insert(webhookDeliveries).values({
        id: newId(), workspaceId: ctx.workspaceId, webhookId: id, eventId: newId(), event: 'ping', data: { message: 'A test from your CRM' },
      }).returning(deliveryColumns);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'webhook.tested', meta, { type: 'webhook', id });
      return this.toDelivery(row!);
    });
  }

  async deliveries(ctx: AuthContext, id: string, q: ListDeliveriesQuery): Promise<WebhookDeliveryPage> {
    assertCan(ctx.role, 'api.manage');
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    return this.inTenant(ctx, async (tx) => {
      const [hook] = await tx.select({ id: webhooks.id }).from(webhooks).where(and(eq(webhooks.id, id), isNull(webhooks.deletedAt)));
      if (!hook) throw notFound();
      const found = await tx.select(deliveryColumns).from(webhookDeliveries)
        .where(and(eq(webhookDeliveries.webhookId, id), after ? sql`(${webhookDeliveries.createdAt}, ${webhookDeliveries.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : undefined))
        .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id)).limit(q.limit + 1);
      const page = found.slice(0, q.limit);
      const last = page.at(-1);
      return { items: page.map((d) => this.toDelivery(d)), nextCursor: found.length > q.limit && last ? encodeCursor(last.at, last.id) : null };
    });
  }

  /** Sends one again now, under the same event id, so a receiver that has it already can tell. */
  async again(ctx: AuthContext, id: string, deliveryId: string, expectedRevision: number, meta: RequestMeta): Promise<WebhookDelivery> {
    assertCan(ctx.role, 'api.manage');
    return this.inTenant(ctx, async (tx) => {
      if (await this.live(tx, id) !== expectedRevision) {
        throw new ConflictException({ error: { code: 'stale', message: 'This webhook was changed since you opened its calls. Close them and open them again to see where it goes now.' } });
      }
      // A call that is still out reports within its two minutes; sending again before that would lose what came of it.
      const [row] = await tx.update(webhookDeliveries).set({ status: 'pending', attempts: 0, nextAt: sql`now()`, sentAt: null, claim: null })
        .where(and(eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.webhookId, id), sql`${webhookDeliveries.status} <> 'pending' and (${webhookDeliveries.claim} is null or ${webhookDeliveries.nextAt} <= now())`)).returning(deliveryColumns);
      if (row) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'webhook.sent_again', meta, { type: 'webhook', id });
        return this.toDelivery(row);
      }
      const [waiting] = await tx.select(deliveryColumns).from(webhookDeliveries).where(and(eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.webhookId, id)));
      if (!waiting) throw notFound('Delivery');
      if (waiting.status !== 'pending') throw new ConflictException({ error: { code: 'still_out', message: 'The last try has not answered yet. Try again in two minutes.' } });
      return this.toDelivery(waiting);
    });
  }

  /** Who answers for it is held until this is saved, so a webhook set up in the moment they leave, or their key is revoked, is found and turned off with it. */
  private async hold(tx: Tx, ctx: AuthContext): Promise<void> {
    // The membership first, as when its person is removed.
    const [me] = await tx.select({ role: memberships.role }).from(memberships).where(eq(memberships.userId, ctx.userId)).for('share');
    const [key] = ctx.keyId ? await tx.select({ id: apiKeys.id }).from(apiKeys).where(and(eq(apiKeys.id, ctx.keyId), isNull(apiKeys.revokedAt))).for('share') : [];
    if (ctx.keyId && !key) throw new UnauthorizedException({ error: { code: 'invalid_api_key', message: 'This API key is not valid or was revoked' } });
    if (!me) throw new UnauthorizedException({ error: { code: 'not_a_member', message: 'You are no longer in this workspace' } });
    assertCan(me.role as AuthContext['role'], 'api.manage'); // they may have lost it while we waited
  }

  /** For a key: only what it set up itself. */
  private mustOwn(ctx: AuthContext, apiKeyId: string | null): void {
    if (ctx.keyId && apiKeyId !== ctx.keyId) {
      throw new ForbiddenException({ error: { code: 'not_yours', message: 'A key can change or remove only the webhooks it set up itself. Sign in to change this one.' } });
    }
  }

  /** A key may only hear about what it may read. */
  private mayHear(ctx: AuthContext, events: WebhookEvent[]): void {
    if (!ctx.scopes) return;
    const closed = events.find((e) => { const r = WEBHOOK_EVENTS[e].resource; return !r || !ctx.scopes!.includes(`${r}:read`); });
    if (closed) throw new ForbiddenException({ error: { code: 'missing_scope', message: `This key may not hear about ${closed}` } });
  }

  /** Locks it; answers its revision. */
  private async live(tx: Tx, id: string): Promise<number> {
    const [hook] = await tx.select({ active: webhooks.active, revision: webhooks.revision }).from(webhooks).where(and(eq(webhooks.id, id), isNull(webhooks.deletedAt))).for('update');
    if (!hook) throw notFound();
    if (!hook.active) throw new BadRequestException({ error: { code: 'webhook_off', message: 'Turn the webhook on first' } });
    return hook.revision;
  }

  private toDelivery({ at: _, ...d }: Omit<WebhookDelivery, 'event' | 'data' | 'nextAt' | 'sentAt' | 'createdAt'> & { at: string; event: string; data: unknown; nextAt: Date; sentAt: Date | null; createdAt: Date }): WebhookDelivery {
    return {
      ...d, event: d.event as WebhookDelivery['event'], data: d.data as Record<string, unknown>,
      nextAt: d.status === 'pending' ? d.nextAt.toISOString() : null, sentAt: d.sentAt?.toISOString() ?? null, createdAt: d.createdAt.toISOString(),
    };
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
