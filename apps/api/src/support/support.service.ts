import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, type MessageEvent } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { newId, sql, withTenant, type Db, type Tx } from '@c2b/db';
import type { ProductMetrics, RateSupportInput, SupportChat, SupportMessageInput, VisitorMessage } from '@c2b/schemas';
import { assertCan } from '../permissions.js';
import { DB } from '../tokens.js';
import { AuthService, rows, type AuthContext } from '../auth/auth.service.js';
import { limitChat, limitChatSend } from '../auth/rate-limit.js';
import { clean, team, visitor } from '../inbox/inbox.service.js';
import { LiveHub } from '../inbox/live.js';

const none = () => new NotFoundException({ error: { code: 'chat_off', message: 'There is no help chat here.' } });

interface Found { workspaceId: string; businessName: string; replyWithinHours: number; rating: SupportChat['rating']; history: { id: string; messages: VisitorMessage[] } | null }

/**
 * Help inside the app: a chat with the workspace that runs the product, and what
 * that workspace may see about how the product is used. The database functions
 * take the person and workspace from the session (migration 0046).
 */
@Injectable()
export class SupportService {
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService, private readonly live: LiveHub) {}

  /** Every role may ask for help. */
  async open(ctx: AuthContext): Promise<{ chat: SupportChat | null }> {
    assertCan(ctx.role, 'support.use');
    const found = await this.find(ctx);
    if (!found) return { chat: null };
    return {
      chat: {
        businessName: found.businessName, replyWithinHours: found.replyWithinHours, rating: found.rating, online: this.live.online(found.workspaceId), started: found.history !== null,
        messages: (found.history?.messages ?? []).map((m) => ({ ...m, at: new Date(m.at).toISOString() })),
      },
    };
  }

  async write(ctx: AuthContext, input: SupportMessageInput, ip: string): Promise<void> {
    assertCan(ctx.role, 'support.use');
    await limitChatSend(ip);
    await limitChat(`support:${ctx.workspaceId}:${ctx.userId}`);
    const body = clean(input.body);
    if (!body) throw new BadRequestException({ error: { code: 'invalid_input', message: 'body: Write a message' } });
    const saved = await this.inTenant(ctx, async (tx) => {
      const [row] = rows<{ conversation_id: string; workspace_id: string; saved: boolean }>(await tx.execute(sql`
        select * from support_send(${newId()}::uuid, ${input.id}::uuid, ${body})`));
      if (!row) throw none();
      // Refused in here, so the conversation it opened goes too.
      if (!row.saved) throw new ConflictException({ error: { code: 'id_taken', message: 'This id is already used' } });
      return row;
    });
    this.live.tell(team(saved.workspace_id), { id: saved.conversation_id });
    this.live.tell(visitor(saved.conversation_id));
  }

  async rate(ctx: AuthContext, { rating }: RateSupportInput): Promise<void> {
    assertCan(ctx.role, 'support.use');
    const rated = await this.inTenant(ctx, async (tx) => {
      const [row] = rows<{ c: Found | null; id: string | null }>(await tx.execute(sql`select support_chat() as c, support_rate(${rating}) as id`));
      if (!row?.c || !row.id) throw none(); // in here, so a rating given to a chat that is off is not kept
      return { workspaceId: row.c.workspaceId, id: row.id };
    });
    this.live.tell(team(rated.workspaceId), { id: rated.id });
  }

  async events(ctx: AuthContext, token: string): Promise<Observable<MessageEvent>> {
    assertCan(ctx.role, 'support.use');
    const found = await this.find(ctx);
    if (!found?.history) throw none();
    return this.live.stream(visitor(found.history.id), `user:${ctx.userId}`, 12, async () => {
      if ((await this.auth.resolve(token)).workspaceId !== ctx.workspaceId) throw new Error('The session moved');
    });
  }

  async metrics(ctx: AuthContext): Promise<ProductMetrics> {
    assertCan(ctx.role, 'product.metrics');
    const [row] = await this.inTenant(ctx, async (tx) => rows<{ m: ProductMetrics | null }>(await tx.execute(sql`select product_metrics() as m`)));
    if (!row?.m) throw new ForbiddenException({ error: { code: 'forbidden', message: 'Your role does not allow this' } });
    return row.m;
  }

  private async find(ctx: AuthContext): Promise<Found | null> {
    return this.inTenant(ctx, async (tx) => rows<{ c: Found | null }>(await tx.execute(sql`select support_chat() as c`))[0]!.c);
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
