import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { campaigns, eq, sql, withTenant, type Db, type Tx } from '@c2b/db';
import type { Campaign, CampaignActionInput, CampaignPage, CampaignStep, CampaignStepReport, CampaignSummary, CreateCampaignInput, ListCampaignsQuery, SegmentRules, UpdateCampaignInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { EmailService } from '../email/email.service.js';
import { bodyHash, decodeCursor, encodeCursor } from '../paging.js';
import { assertCan } from '../permissions.js';
import { segmentWhere } from '../segments/segment-where.js';
import { SmsService } from '../sms/sms.service.js';

const MAX_OPEN = 20;
const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Campaign not found' } });
const refused = (code: string, message: string) => new ConflictException({ error: { code, message } });
const invalid = (message: string) => new BadRequestException({ error: { code: 'invalid_input', message } });

interface Row {
  id: string; name: string; segment_id: string; segment: string; segment_gone: boolean; rules: SegmentRules; steps: CampaignStep[]; status: CampaignSummary['status']; pause_reason: CampaignSummary['pauseReason'];
  people: number; revision: number; starts_at: string | Date | null; started_at: string | Date | null; finished_at: string | Date | null; created_at: string | Date; deleted: boolean; at_text: string;
}
const iso = (at: string | Date | null) => at && new Date(at).toISOString();
const toSummary = (r: Row): CampaignSummary => ({
  id: r.id, name: r.name, segment: { id: r.segment_id, name: r.segment, deleted: r.segment_gone }, status: r.status, pauseReason: r.pause_reason, length: r.steps.length, people: r.people,
  startsAt: iso(r.starts_at), finishedAt: iso(r.finished_at), createdAt: iso(r.created_at)!,
});

/** Messages to a whole segment, days apart (migration 0062). The worker sends them: packages/db/src/campaigns.ts. */
@Injectable()
export class CampaignsService {
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService, private readonly email: EmailService, private readonly sms: SmsService) {}

  async list(ctx: AuthContext, q: ListCampaignsQuery): Promise<CampaignPage> {
    assertCan(ctx.role, 'campaigns.read');
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    return this.inTenant(ctx, async (tx) => {
      const found = await this.find(tx, sql`and c.deleted_at is null ${after ? sql`and (c.created_at, c.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}`, q.limit + 1);
      const page = found.slice(0, q.limit);
      const last = page.at(-1);
      return { items: page.map(toSummary), nextCursor: found.length > q.limit && last ? encodeCursor(last.at_text, last.id) : null };
    });
  }

  async one(ctx: AuthContext, id: string): Promise<Campaign> {
    assertCan(ctx.role, 'campaigns.read');
    return this.inTenant(ctx, (tx) => this.read(tx, id));
  }

  async create(ctx: AuthContext, input: CreateCampaignInput, meta: RequestMeta): Promise<{ campaign: Campaign; created: boolean }> {
    assertCan(ctx.role, 'campaigns.manage');
    return this.inTenant(ctx, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('campaign:' || ${input.id}, 0))`);
      const hash = bodyHash(input);
      const [had] = await tx.select({ hash: campaigns.createHash, deletedAt: campaigns.deletedAt }).from(campaigns).where(eq(campaigns.id, input.id));
      if (had) {
        if (had.deletedAt || !had.hash || !hash.equals(had.hash)) throw refused('id_taken', 'This id is already used');
        return { campaign: await this.read(tx, input.id), created: false };
      }
      await this.segment(tx, input.segmentId);
      const [made] = await tx.insert(campaigns).values({ ...input, workspaceId: ctx.workspaceId, createdBy: ctx.userId, createHash: hash }).onConflictDoNothing({ target: campaigns.id }).returning({ id: campaigns.id });
      if (!made) throw refused('id_taken', 'This id is already used');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'campaign.created', meta, { type: 'campaign', id: input.id });
      return { campaign: await this.read(tx, input.id), created: true };
    });
  }

  async update(ctx: AuthContext, id: string, { expectedRevision, ...input }: UpdateCampaignInput, meta: RequestMeta): Promise<Campaign> {
    assertCan(ctx.role, 'campaigns.manage');
    return this.inTenant(ctx, async (tx) => {
      const c = await this.lock(tx, id, expectedRevision);
      if (c.status !== 'draft') throw refused('campaign_not_draft', 'Only a draft can be changed.');
      await this.segment(tx, input.segmentId);
      await tx.update(campaigns).set({ ...input, revision: sql`${campaigns.revision} + 1` }).where(eq(campaigns.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'campaign.updated', meta, { type: 'campaign', id, diff: { fields: ['name', 'segmentId', 'steps'] } });
      return this.read(tx, id);
    });
  }

  async act(ctx: AuthContext, id: string, input: CampaignActionInput, meta: RequestMeta): Promise<Campaign> {
    assertCan(ctx.role, 'campaigns.manage');
    return this.inTenant(ctx, async (tx) => {
      // One after another, so that the count of open campaigns holds.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('campaigns:' || app_workspace_id()::text, 0))`);
      const c = await this.lock(tx, id, input.expectedRevision);
      const from = (...allowed: Row['status'][]) => { if (!allowed.includes(c.status)) throw refused('campaign_state', 'The campaign is past that point. Reload to see it.'); };
      const next = { revision: sql`${campaigns.revision} + 1` };
      if (input.action === 'start') {
        from('draft');
        const at = input.startsAt ? new Date(input.startsAt) : new Date();
        if (at.getTime() > Date.now() + 366 * 86_400_000) throw invalid('startsAt: Pick a day within a year');
        await this.canSend(tx, c);
        const [open] = rows<{ n: number }>(await tx.execute(sql`select count(*)::int as n from campaigns where status in ('scheduled', 'running', 'paused')`));
        if (open!.n >= MAX_OPEN) throw refused('limit', `At most ${MAX_OPEN} campaigns at the same time`);
        await tx.update(campaigns).set({ ...next, status: 'scheduled', startsAt: at, launchedBy: ctx.userId }).where(eq(campaigns.id, id));
      } else if (input.action === 'resume') {
        from('paused');
        await this.canSend(tx, c);
        await tx.update(campaigns).set({ ...next, status: c.started_at ? 'running' : 'scheduled', pauseReason: null, launchedBy: ctx.userId }).where(eq(campaigns.id, id));
      } else if (input.action === 'draft') {
        from('scheduled');
        await tx.update(campaigns).set({ ...next, status: 'draft', startsAt: null, launchedBy: null }).where(eq(campaigns.id, id));
      } else if (input.action === 'pause') {
        from('running');
        await tx.update(campaigns).set({ ...next, status: 'paused', pauseReason: 'person' }).where(eq(campaigns.id, id));
      } else {
        from('scheduled', 'running', 'paused');
        await tx.update(campaigns).set({ ...next, status: 'stopped', pauseReason: null, finishedAt: sql`now()` }).where(eq(campaigns.id, id));
      }
      const word = { start: 'started', resume: 'resumed', draft: 'unscheduled', pause: 'paused', stop: 'stopped' }[input.action];
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, `campaign.${word}`, meta, { type: 'campaign', id });
      return this.read(tx, id);
    });
  }

  async remove(ctx: AuthContext, id: string, expectedRevision: number, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'campaigns.manage');
    await this.inTenant(ctx, async (tx) => {
      const c = await this.lock(tx, id, expectedRevision);
      if (!['draft', 'done', 'stopped'].includes(c.status)) throw refused('campaign_state', 'Stop the campaign first.');
      await tx.update(campaigns).set({ deletedAt: new Date() }).where(eq(campaigns.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'campaign.deleted', meta, { type: 'campaign', id });
    });
  }

  /** Says now what the worker would stop at. */
  private async canSend(tx: Tx, c: Row): Promise<void> {
    if (!c.started_at) {
      // Held, so that it is not deleted while this is being started.
      const [s] = rows<{ rules: SegmentRules }>(await tx.execute(sql`select rules from segments where id = ${c.segment_id} and deleted_at is null for key share`));
      if (!s) throw refused('segment_gone', 'The segment was deleted. Pick another one.');
      await segmentWhere(tx, s.rules);
    }
    // Of one that began, only what someone still has to get.
    const [next] = c.started_at ? rows<{ step: number | null }>(await tx.execute(sql`select min(step) as step from campaign_people where campaign_id = ${c.id} and state = 'active'`)) : [{ step: 0 }];
    const steps = c.steps.slice(next!.step ?? c.steps.length);
    const of = (channel: string) => steps.flatMap((s) => (s.channel === channel && 'templateId' in s ? [s] : []));
    if (steps.some((s) => s.channel === 'email') && !this.email.on) throw refused('email_off', 'Email is not set up on this server yet.');
    const texts = of('sms');
    if (texts.length) {
      if (!this.sms.on) throw refused('sms_off', 'SMS is not set up on this server yet.');
      const found = new Map(rows<{ id: string; n: number }>(await tx.execute(sql`select t.id, t.blanks as n from sms_templates t join sms_senders s on s.workspace_id = t.workspace_id and s.id = t.sender_id where s.ready_at is not null`)).map((t) => [t.id, t.n]));
      if (texts.some((s) => found.get(s.templateId) !== s.params.length)) throw refused('text_gone', 'An SMS text of this campaign is not there any more. Pick another one.');
    }
    const templates = of('whatsapp');
    if (templates.length) {
      const found = new Map(rows<{ id: string; n: number }>(await tx.execute(sql`select t.id, cardinality(t.params) as n from whatsapp_templates t
        join whatsapp_accounts a on a.workspace_id = t.workspace_id and a.id = t.account_id where t.status = 'approved' and t.usable and not a.broken`)).map((t) => [t.id, t.n]));
      if (templates.some((s) => found.get(s.templateId) !== s.params.length)) throw refused('template_gone', 'A WhatsApp template of this campaign cannot be used now. Look at WhatsApp in Settings, or pick another one.');
    }
  }

  private async segment(tx: Tx, id: string): Promise<void> {
    const [s] = rows(await tx.execute(sql`select 1 from segments where id = ${id} and deleted_at is null for key share`));
    if (!s) throw new NotFoundException({ error: { code: 'not_found', message: 'Segment not found' } });
  }

  private async lock(tx: Tx, id: string, expectedRevision?: number): Promise<Row> {
    await tx.execute(sql`select 1 from campaigns where id = ${id} for update`);
    const [c] = await this.find(tx, sql`and c.id = ${id} and c.deleted_at is null`, 1);
    if (!c) throw notFound();
    if (expectedRevision !== undefined && c.revision !== expectedRevision) throw refused('stale', 'The campaign has changed. Reload to see it.');
    return c;
  }

  private async read(tx: Tx, id: string): Promise<Campaign> {
    const [c] = await this.find(tx, sql`and c.id = ${id} and c.deleted_at is null`, 1);
    if (!c) throw notFound();
    const now = { active: 0, done: 0, opted_out: 0, deleted: 0 };
    const report: CampaignStepReport[] = c.steps.map(() => ({ waiting: 0, sent: 0, failed: 0, skipped: {} }));
    if (c.started_at) {
      for (const r of rows<{ state: keyof typeof now; n: number }>(await tx.execute(sql`select state, count(*)::int as n from campaign_people where workspace_id = app_workspace_id() and campaign_id = ${id} group by state`))) now[r.state] = r.n;
      // Emails are kept for a year; after that all we know is that they went.
      const counts = rows<{ step: number; what: string; skipped: boolean; n: number }>(await tx.execute(sql`select s.step, s.skipped is not null as skipped, count(*)::int as n,
          case when s.skipped is not null then s.skipped when e.status = 'pending' or m.delivery = 'queued' or t.status = 'queued' then 'waiting'
            when e.status in ('failed', 'suppressed', 'cancelled') or m.delivery = 'failed' or t.status = 'failed' then 'failed' else 'sent' end as what
        from campaign_sends s left join emails e on e.workspace_id = s.workspace_id and e.id = s.email_id left join messages m on m.workspace_id = s.workspace_id and m.id = s.message_id
          left join sms_messages t on t.workspace_id = s.workspace_id and t.id = s.sms_id
        where s.workspace_id = app_workspace_id() and s.campaign_id = ${id} group by 1, 2, 4`));
      for (const r of counts) {
        const at = report[r.step];
        if (!at) continue;
        if (r.skipped) at.skipped[r.what as keyof typeof at.skipped] = r.n;
        else at[r.what as 'waiting' | 'sent' | 'failed'] = r.n;
      }
    }
    return { ...toSummary(c), steps: c.steps, revision: c.revision, report, now: { active: now.active, done: now.done, optedOut: now.opted_out, deleted: now.deleted } };
  }

  private async find(tx: Tx, where: ReturnType<typeof sql>, limit: number): Promise<Row[]> {
    return rows<Row>(await tx.execute(sql`select c.id, c.name, c.segment_id, s.name as segment, s.deleted_at is not null as segment_gone, s.rules, c.steps, c.status, c.pause_reason, c.people, c.revision, c.starts_at, c.started_at,
        c.finished_at, c.created_at, c.deleted_at is not null as deleted, to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' as at_text
      from campaigns c join segments s on s.workspace_id = c.workspace_id and s.id = c.segment_id where c.workspace_id = app_workspace_id() ${where} order by c.created_at desc, c.id desc limit ${limit}`));
  }
  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
