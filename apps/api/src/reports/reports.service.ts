import { Inject, Injectable } from '@nestjs/common';
import { sql, withTenant, type Db, type Tx } from '@c2b/db';
import type { HomeNumbers, ReportQuery, Reports } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { rows, type AuthContext } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';

const KEEP_MS = 60_000;
/** Answers kept at once, across workspaces. */
const MAX_KEPT = 500;

/** The workspace's clock: its own midnight decides which day something fell on. */
const clock = sql`select w.timezone as zone, (now() at time zone w.timezone)::date as today from workspaces w where w.id = app_workspace_id()`;

/**
 * Totals for Home and Reports, counted in SQL. Money is never added across
 * currencies. Answers are kept for a minute per workspace: every role reads
 * the same records, so one answer serves the whole team.
 * shortcut: kept in this process only, share it when a second API process runs.
 */
@Injectable()
export class ReportsService {
  private readonly kept = new Map<string, { until: number; answer: Promise<unknown> }>();

  constructor(@Inject(DB) private readonly db: Db) {}

  home(ctx: AuthContext): Promise<HomeNumbers> {
    assertCan(ctx.role, 'reports.read');
    return this.keep(`${ctx.workspaceId}:home`, () => this.inTenant(ctx, async (tx) => {
      const [totals] = rows<Omit<HomeNumbers, 'pipeline' | 'invoices'>>(await tx.execute(sql`
        with recent as (
          select l.id, l.workspace_id, l.created_at, l.created_at >= now() - interval '30 days' as current,
            (l.intake_key_id is not null or l.form_id is not null or l.sheet_ref is not null) as sent_in
          from leads l where l.workspace_id = app_workspace_id() and l.deleted_at is null and l.created_at >= now() - interval '60 days'
        ), answered as (
          -- The first thing anyone on the team did with a lead that came in by itself: a call when it was made, not when it was written down. One noted for later counts from the note.
          select extract(epoch from a.at - r.created_at) / 60 as minutes
          from recent r cross join lateral (
            select least(
              (select min(x.occurred_at) from activities x where x.workspace_id = r.workspace_id and x.lead_id = r.id and x.actor_type = 'user'),
              (select min(greatest(least(n.occurred_at, n.created_at), r.created_at)) from notes n where n.workspace_id = r.workspace_id and n.lead_id = r.id)) as at
            offset 0   -- looked up once per lead, not once per use
          ) a where r.current and r.sent_in and a.at is not null
        )
        select
          (select count(*)::int from recent where current) as "newLeads",
          (select count(*)::int from recent where not current) as "newLeadsBefore",
          (select round(percentile_cont(0.5) within group (order by minutes))::int from answered) as "responseMinutes",
          (select count(*)::int from quotes q where q.workspace_id = app_workspace_id() and q.deleted_at is null and q.sent_at >= now() - interval '30 days') as "proposalsSent",
          (select count(*)::int from quotes q where q.workspace_id = app_workspace_id() and q.deleted_at is null and q.accepted_at >= now() - interval '30 days') as "proposalsAccepted"`));
      const pipeline = rows<HomeNumbers['pipeline'][number]>(await tx.execute(sql`
        select p.id as "pipelineId", p.name as pipeline, s.id as "stageId", s.name as stage, d.currency, count(*)::int as deals, sum(d.value_paise)::float8 as "valuePaise"
        from deals d
        join stages s on s.workspace_id = d.workspace_id and s.id = d.stage_id
        join pipelines p on p.workspace_id = d.workspace_id and p.id = d.pipeline_id
        where d.workspace_id = app_workspace_id() and d.status = 'open' and d.deleted_at is null
        group by p.id, p.name, p."position", p.created_at, s.id, s.name, s."position", d.currency
        order by p."position", p.created_at, p.id, s."position", s.id, d.currency`));
      const invoices = rows<HomeNumbers['invoices'][number]>(await tx.execute(sql`
        with c as (${clock})
        select i.currency,
          count(*) filter (where i.due_on is null or i.due_on >= c.today)::int as due, coalesce(sum(i.total_paise) filter (where i.due_on is null or i.due_on >= c.today), 0)::float8 as "duePaise",
          count(*) filter (where i.due_on < c.today)::int as overdue, coalesce(sum(i.total_paise) filter (where i.due_on < c.today), 0)::float8 as "overduePaise"
        from invoices i cross join c
        where i.workspace_id = app_workspace_id() and i.status = 'sent' and i.deleted_at is null
        group by i.currency order by i.currency`));
      return { ...totals!, pipeline, invoices };
    }));
  }

  /** `from` and `to` are whole days on the workspace's clock, both included. Aged receivables are as of today. */
  reports(ctx: AuthContext, { from, to }: ReportQuery): Promise<Reports> {
    assertCan(ctx.role, 'reports.read');
    return this.keep(`${ctx.workspaceId}:${from}:${to}`, () => this.inTenant(ctx, async (tx) => {
      const span = sql`c as (${clock}), span as (select c.zone, c.today,
        (${from}::date)::timestamp at time zone c.zone as start, (${to}::date + 1)::timestamp at time zone c.zone as stop from c)`;
      const sources = rows<Reports['sources'][number]>(await tx.execute(sql`
        with ${span}
        select nullif(btrim(l.source), '') as source, count(*)::int as leads, count(*) filter (where l.status = 'converted')::int as converted
        from leads l cross join span
        where l.workspace_id = app_workspace_id() and l.deleted_at is null and l.created_at >= span.start and l.created_at < span.stop
        group by 1 order by 2 desc, 1 limit 1000`));
      const revenue = rows<Reports['revenue'][number]>(await tx.execute(sql`
        with ${span}
        select to_char(i.issued_at at time zone span.zone, 'YYYY-MM') as month, i.currency, count(*)::int as invoices,
          sum(i.subtotal_paise)::float8 as "taxablePaise", sum(i.tax_paise)::float8 as "taxPaise", sum(i.total_paise)::float8 as "totalPaise",
          coalesce(sum(i.total_paise) filter (where i.status = 'paid'), 0)::float8 as "paidPaise"
        from invoices i cross join span
        where i.workspace_id = app_workspace_id() and i.status = any (array['sent', 'paid']) and i.issued_at >= span.start and i.issued_at < span.stop
        group by 1, 2 order by 1, 2`));
      const owners = rows<Reports['owners'][number]>(await tx.execute(sql`
        with ${span}
        select d.owner_id as "ownerId", u.name as owner, d.currency, count(*)::int as deals, sum(d.value_paise)::float8 as "valuePaise"
        from deals d cross join span left join users u on u.id = d.owner_id
        where d.workspace_id = app_workspace_id() and d.status = 'won' and d.deleted_at is null and d.won_at >= span.start and d.won_at < span.stop
        group by d.owner_id, u.name, d.currency order by "valuePaise" desc, u.name, d.owner_id limit 1000`));
      const receivables = rows<Reports['receivables'][number]>(await tx.execute(sql`
        with c as (${clock}), owed as (
          select i.currency, i.total_paise as paise, coalesce(c.today - i.due_on, 0) as late from invoices i cross join c
          where i.workspace_id = app_workspace_id() and i.status = 'sent' and i.deleted_at is null)
        select currency, count(*)::int as invoices, coalesce(sum(paise) filter (where late <= 0), 0)::float8 as "notDuePaise",
          coalesce(sum(paise) filter (where late between 1 and 30), 0)::float8 as "days30Paise", coalesce(sum(paise) filter (where late between 31 and 60), 0)::float8 as "days60Paise",
          coalesce(sum(paise) filter (where late between 61 and 90), 0)::float8 as "days90Paise", coalesce(sum(paise) filter (where late > 90), 0)::float8 as "olderPaise",
          sum(paise)::float8 as "totalPaise"
        from owed group by currency order by currency`));
      return { from, to, sources, revenue, owners, receivables };
    }));
  }

  /** The kept answer, or a new one that everyone asking meanwhile shares. */
  private keep<T>(key: string, work: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const had = this.kept.get(key);
    if (had && had.until > now) return had.answer as Promise<T>;
    for (const [k, v] of this.kept) if (v.until <= now) this.kept.delete(k);
    // Oldest first, so one busy workspace cannot grow this without end.
    if (this.kept.size >= MAX_KEPT) this.kept.delete(this.kept.keys().next().value!);
    const answer = work();
    const entry = { until: now + KEEP_MS, answer };
    this.kept.set(key, entry);
    answer.catch(() => { if (this.kept.get(key) === entry) this.kept.delete(key); });
    return answer;
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
