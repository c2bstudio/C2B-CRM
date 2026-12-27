import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { ForbiddenException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { emailLimit, newId, readText, sql, unsubscribeToken, webhookKey, withoutTenant, type Db, type EmailContent, type Tx } from '@c2b/db';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { rows, type AuthContext } from '../auth/auth.service.js';
import { openSns } from './sns.js';

export interface OutgoingEmail { kind: 'invitation' | 'portal_link' | 'document'; to: string; subject: string; content: EmailContent; aboutId: string }

/** One line, and short enough for the subject. */
export const subjectOf = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 200);
const linkClosed = () => new NotFoundException({ error: { code: 'link_closed', message: 'This link does not work. Copy the whole link and try again.' } });

/** Hands emails to the worker, and hears what became of them. */
@Injectable()
export class EmailService {
  private readonly linkKey = webhookKey();
  private readonly certs = new Map<string, string>();
  constructor(@Inject(DB) private readonly db: Db, @Inject(CONFIG) private readonly config: Config) {}

  /** Whether email is set up on this server. */
  get on(): boolean {
    return this.config.EMAIL_FROM !== undefined;
  }

  /** Queues it in the caller's transaction, so it goes out only if the rest was saved. False while email is not set up, or when too many went out today. */
  async queue(tx: Tx, ctx: AuthContext, e: OutgoingEmail): Promise<boolean> {
    if (!this.on || await emailLimit(tx, 'hand', e.to)) return false;
    // Named columns only: the role may not write the rest, not even as defaults.
    await tx.execute(sql`insert into emails (id, workspace_id, kind, to_email, subject, content, about_id, created_by)
      values (${newId()}, ${ctx.workspaceId}, ${e.kind}, ${e.to}, ${subjectOf(e.subject)}, ${JSON.stringify(e.content)}::jsonb, ${e.aboutId}, ${ctx.userId})`);
    return true;
  }

  /** Stops optional email to whoever got this one. Answers whose email it was. */
  async unsubscribe(token: string): Promise<{ business: string }> {
    const [id, given = ''] = token.split('.') as [string, string?];
    const want = Buffer.from(unsubscribeToken(this.linkKey, id));
    const have = Buffer.from(given);
    if (want.length !== have.length || !timingSafeEqual(want, have)) throw linkClosed();
    const [r] = await withoutTenant(this.db, async (tx) => rows<{ business: string | null }>(await tx.execute(sql`select email_unsubscribe(${id}::uuid) as business`)));
    if (!r?.business) throw linkClosed();
    return { business: r.business };
  }

  /** Bounces and complaints, as SES reports them through SNS. */
  async feedback(body: unknown): Promise<void> {
    const message = await this.hear(body, this.config.SES_TOPIC_ARN);
    if (message === null) return;
    let event: { eventType?: string; notificationType?: string; mail?: { messageId?: string; timestamp?: string; tags?: { email_id?: string[] } }; bounce?: { bounceType?: string; bouncedRecipients?: { emailAddress?: string }[] }; complaint?: { complainedRecipients?: { emailAddress?: string }[] } };
    try { event = JSON.parse(message); } catch { return; }
    const kind = event.eventType ?? event.notificationType;
    const provider = event.mail?.messageId;
    // Any uuid: the ids of booking emails are worked out, and carry no version.
    const ours = z.guid().safeParse(event.mail?.tags?.email_id?.[0]).data ?? null;
    // A full mailbox passes; only a bounce for good stops us writing again.
    const people = kind === 'Bounce' && event.bounce?.bounceType === 'Permanent' ? event.bounce.bouncedRecipients : kind === 'Complaint' ? event.complaint?.complainedRecipients : null;
    if (!provider || !people) return;
    const known = await withoutTenant(this.db, async (tx) => {
      let all = true;
      for (const { emailAddress } of people.slice(0, 50)) {
        // "Name <address>" in some reports.
        const address = emailAddress?.match(/<([^<>]+)>\s*$/)?.[1] ?? emailAddress;
        if (!address) continue;
        const [r] = rows<{ known: boolean }>(await tx.execute(sql`select email_feedback(${provider}, ${address}::citext, ${kind === 'Bounce' ? 'bounce' : 'complaint'}, ${ours}::uuid) as known`));
        all &&= r!.known;
      }
      return all;
    });
    // It can come before the worker has saved the email's id; Amazon says it again after an error.
    if (!known && Date.now() - Date.parse(event.mail!.timestamp ?? '') < 10 * 60_000) throw new ServiceUnavailableException({ error: { code: 'not_known_yet', message: 'Try again later' } });
  }

  /** What Amazon says on one of our topics; null once it only asked to be heard. Anything else is refused. */
  async hear(body: unknown, topic: string | undefined): Promise<string | null> {
    const m = topic ? await openSns(body, topic, (url) => this.cert(url)) : null;
    if (!m) throw new ForbiddenException({ error: { code: 'bad_signature', message: 'Not accepted' } });
    if (m.Type !== 'SubscriptionConfirmation') return m.Message;
    await this.fetchText(m.SubscribeURL!);
    return null;
  }

  private async cert(url: string): Promise<string> {
    const had = this.certs.get(url);
    if (had) return had;
    const pem = await this.fetchText(url);
    if (this.certs.size > 10) this.certs.clear();
    this.certs.set(url, pem);
    return pem;
  }

  /** Only ever called with Amazon's own addresses (see sns.ts). */
  fetchText = async (url: string): Promise<string> => {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
    if (!res.ok) throw new Error(`sns ${res.status}`);
    return readText(res, 100_000);
  };
}
