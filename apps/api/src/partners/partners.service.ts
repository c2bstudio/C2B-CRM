import { randomInt } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, inArray, partnerEntries, partnerPayouts, partners, partnerTiers, sql, withTenant, type Db, type Tx } from '@c2b/db';
import type {
  BillingListQuery, PartnerAccount, PartnerCourse, PartnerCourseInput, PartnerCourseResult, PartnerEntryPage, PartnerHome, PartnerPayout, PartnerPayoutInput, PartnerPayoutRow,
  PartnerReferralInput, PartnerRow, PartnerTierKey, RebillingReportQuery,
} from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { decodeCursor, encodeCursor } from '../paging.js';
import { LESSONS, PASS, QUESTIONS } from './course.js';

const PAGE = 30;
const LETTERS = 'abcdefghijkmnpqrstuvwxyz23456789';
const newCode = () => Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
const forbidden = () => new ForbiddenException({ error: { code: 'forbidden', message: 'Your role does not allow this' } });
const refused = (code: string, message: string) => new ConflictException({ error: { code, message } });
const missing = (what: string) => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
const iso = (at: string | Date) => new Date(at).toISOString();
const isoOrNull = (at: string | Date | null) => at && iso(at);

/** The partner programme: what an agency sees and does, and what we do who run it (migration 0066). */
@Injectable()
export class PartnersService {
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService) {}

  async home(ctx: AuthContext): Promise<PartnerHome> {
    return this.asOwner(ctx, async (tx) => {
      const tiers = await tx.select({ key: partnerTiers.key, minAccounts: partnerTiers.minAccounts, rateBp: partnerTiers.rateBp }).from(partnerTiers).orderBy(partnerTiers.position);
      const [p] = await tx.select().from(partners);
      if (!p) return { tiers, me: null };
      const [tier] = rows<{ key: PartnerTierKey; rate_bp: number; paying: number }>(await tx.execute(sql`select * from partner_tier_mine()`));
      const sum = (where: ReturnType<typeof sql>) => sql<number>`coalesce(sum(${partnerEntries.amountPaise}) filter (where ${where}), 0)`.mapWith(Number);
      const [money] = await tx.select({
        waitingPaise: sum(sql`payout_id is null and payable_at > now()`), duePaise: sum(sql`payout_id is null and payable_at <= now()`), paidPaise: sum(sql`payout_id is not null`),
      }).from(partnerEntries).where(eq(partnerEntries.partnerId, p.agencyId));
      return { tiers, me: {
        code: p.code, tier: tier!.key, rateBp: tier!.rate_bp, paying: tier!.paying, certifiedName: p.certifiedName, certifiedAt: isoOrNull(p.certifiedAt), stoppedAt: isoOrNull(p.stoppedAt), ...money!,
      } };
    });
  }

  async join(ctx: AuthContext, meta: RequestMeta): Promise<PartnerHome> {
    for (let left = 3; ; left--) {
      try {
        await this.asOwner(ctx, async (tx) => {
          if ((await tx.select({ code: partners.code }).from(partners)).length) return;
          const [row] = rows<{ ok: boolean }>(await tx.execute(sql`select partner_join(${newCode()}) as ok`));
          if (!row!.ok) throw forbidden();
          await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'partner.joined', meta, { type: 'workspace', id: ctx.workspaceId });
        });
        return await this.home(ctx);
      } catch (err) {
        // The code is another partner's: draw again.
        if (pgCode(err) !== '23505' || left <= 1) throw err;
      }
    }
  }

  async accounts(ctx: AuthContext): Promise<PartnerAccount[]> {
    return this.asOwner(ctx, async (tx) => (await this.accountRows(tx)).map((a) => ({
      id: a.id, name: a.name, source: a.source, since: iso(a.since), plan: a.plan, paying: a.paying, earnedPaise: Number(a.earned_paise),
    })));
  }

  async entries(ctx: AuthContext, query: BillingListQuery): Promise<PartnerEntryPage> {
    return this.asOwner(ctx, async (tx, agencyId) => {
      const after = query.cursor ? decodeCursor(query.cursor) : null;
      const at = sql<string>`to_char(${partnerEntries.createdAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`;
      const found = await tx.select({
        id: partnerEntries.id, agencyId: partnerEntries.agencyId, kind: partnerEntries.kind, basePaise: partnerEntries.basePaise, rateBp: partnerEntries.rateBp,
        amountPaise: partnerEntries.amountPaise, payableAt: partnerEntries.payableAt, payoutId: partnerEntries.payoutId, createdAt: partnerEntries.createdAt, at,
      }).from(partnerEntries).where(and(eq(partnerEntries.partnerId, agencyId), after ? sql`(${partnerEntries.createdAt}, ${partnerEntries.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : undefined))
        .orderBy(desc(partnerEntries.createdAt), desc(partnerEntries.id)).limit(PAGE + 1);
      const items = found.slice(0, PAGE);
      const names = new Map(items.length ? rows<{ id: string; name: string }>(await tx.execute(sql`select id, name from partner_accounts() where ${inArray(sql`id`, items.map((e) => e.agencyId))}`)).map((a) => [a.id, a.name]) : []);
      const last = found.length > PAGE ? items.at(-1)! : null;
      return {
        items: items.map(({ at: _, agencyId: account, payoutId, payableAt, createdAt, ...e }) => ({ ...e, account: names.get(account) ?? null, payableAt: iso(payableAt), paid: payoutId !== null, createdAt: iso(createdAt) })),
        nextCursor: last && encodeCursor(last.at, last.id),
      };
    });
  }

  async payouts(ctx: AuthContext): Promise<PartnerPayout[]> {
    return this.asOwner(ctx, async (tx, agencyId) => (await tx.select({ id: partnerPayouts.id, amountPaise: partnerPayouts.amountPaise, reference: partnerPayouts.reference, createdAt: partnerPayouts.createdAt })
      .from(partnerPayouts).where(eq(partnerPayouts.partnerId, agencyId)).orderBy(desc(partnerPayouts.createdAt), desc(partnerPayouts.id)).limit(100)).map((p) => ({ ...p, createdAt: iso(p.createdAt) })));
  }

  course(ctx: AuthContext): PartnerCourse {
    assertCan(ctx.role, 'partner.use');
    return { lessons: LESSONS, questions: QUESTIONS.map(({ text, choices }) => ({ text, choices })), pass: PASS };
  }

  async answer(ctx: AuthContext, { answers }: PartnerCourseInput, meta: RequestMeta): Promise<PartnerCourseResult> {
    if (answers.length !== QUESTIONS.length) throw new BadRequestException({ error: { code: 'invalid_input', message: 'Answer every question' } });
    const wrong = QUESTIONS.flatMap((q, i) => (q.answer === answers[i] ? [] : [i]));
    const passed = QUESTIONS.length - wrong.length >= PASS;
    await this.asOwner(ctx, async (tx) => {
      const [p] = await tx.select({ certifiedAt: partners.certifiedAt }).from(partners);
      if (!p) throw refused('not_a_partner', 'Join the partner programme first');
      if (!passed || p.certifiedAt) return;
      await tx.execute(sql`select partner_certify()`);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'partner.certified', meta, { type: 'workspace', id: ctx.workspaceId });
    });
    return { passed, wrong };
  }

  // For us --------------------------------------------------------------------

  async list(ctx: AuthContext): Promise<PartnerRow[]> {
    type Row = { id: string; name: string; code: string; email: string; gstin: string | null; tier: PartnerTierKey; rate_bp: number; accounts: number; paying: number;
      certified_at: string | null; stopped_at: string | null; earned_paise: string; due_paise: string; paid_paise: string; joined_at: string; as_of: string };
    return this.asUs(ctx, async (tx) => rows<Row>(await tx.execute(sql`select * from partner_list()`)).map((p) => ({
      id: p.id, name: p.name, code: p.code, email: p.email, gstin: p.gstin, tier: p.tier, rateBp: p.rate_bp, accounts: p.accounts, paying: p.paying, certifiedAt: isoOrNull(p.certified_at),
      stoppedAt: isoOrNull(p.stopped_at), earnedPaise: Number(p.earned_paise), duePaise: Number(p.due_paise), paidPaise: Number(p.paid_paise), joinedAt: iso(p.joined_at), asOf: iso(p.as_of),
    })));
  }

  async report(ctx: AuthContext, { from, to }: RebillingReportQuery): Promise<PartnerPayoutRow[]> {
    type Row = { id: string; partner: string; gstin: string | null; amount_paise: string; entries: number; reference: string; paid_at: string };
    return this.asUs(ctx, async (tx) => rows<Row>(await tx.execute(sql`select * from partner_payout_report(${from}::timestamp at time zone 'Asia/Kolkata', (${to}::date + 1)::timestamp at time zone 'Asia/Kolkata')`))
      .map((p) => ({ id: p.id, partner: p.partner, gstin: p.gstin, amountPaise: Number(p.amount_paise), entries: p.entries, reference: p.reference, paidAt: iso(p.paid_at) })));
  }

  async attribute(ctx: AuthContext, { code, email }: PartnerReferralInput, meta: RequestMeta): Promise<void> {
    await this.asUs(ctx, async (tx) => {
      const said = await this.said(tx, sql`select partner_attribute(${code}, ${email}) as said`);
      if (said === 'no_partner') throw missing('A partner with this code');
      if (said === 'no_account') throw missing('An account owned by this person');
      if (said === 'taken') throw refused('taken', 'This account belongs to another partner. Take it back from them first.');
      if (said === 'self') throw refused('self_referral', 'This account is the partner’s own');
      if (said !== 'done') throw forbidden();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'partner_referral.added', meta, { type: 'workspace', id: ctx.workspaceId, diff: { fields: ['code'] } });
    });
  }

  async detach(ctx: AuthContext, email: string, meta: RequestMeta): Promise<void> {
    await this.asUs(ctx, async (tx) => {
      const said = await this.said(tx, sql`select partner_detach(${email}) as said`);
      if (said === 'none') throw missing('A referred account owned by this person');
      if (said === 'paid') throw refused('paid_out', 'Commissions for this account were paid out already');
      if (said !== 'done') throw forbidden();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'partner_referral.removed', meta, { type: 'workspace', id: ctx.workspaceId });
    });
  }

  async pay(ctx: AuthContext, partnerId: string, input: PartnerPayoutInput, meta: RequestMeta): Promise<void> {
    await this.asUs(ctx, async (tx) => {
      const said = await this.said(tx, sql`select partner_pay(${input.id}::uuid, ${partnerId}::uuid, ${input.amountPaise}::bigint, ${input.reference}, ${input.asOf}::timestamptz) as said`);
      if (said === 'none') throw refused('nothing_due', 'Nothing is due to this partner');
      if (said === 'changed') throw refused('stale', 'This is not what was due. Reload to see the amount.');
      if (said === 'id_taken') throw refused('id_taken', 'This id is already used');
      if (said === 'again') return;
      if (said !== 'done') throw forbidden();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'partner_payout.recorded', meta, { type: 'partner_payout', id: input.id });
    });
  }

  async stop(ctx: AuthContext, partnerId: string, stopped: boolean, meta: RequestMeta): Promise<void> {
    await this.asUs(ctx, async (tx) => {
      const [row] = rows<{ ok: boolean }>(await tx.execute(sql`select partner_stop(${partnerId}::uuid, ${stopped}) as ok`));
      if (!row!.ok) throw missing('Partner');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, stopped ? 'partner.stopped' : 'partner.resumed', meta, { type: 'partner', id: partnerId });
    });
  }

  private accountRows(tx: Tx) {
    return tx.execute(sql`select * from partner_accounts()`).then((r) =>
      rows<{ id: string; name: string; source: 'link' | 'manual'; since: string; plan: PartnerAccount['plan']; paying: boolean; earned_paise: string }>(r));
  }

  private async said(tx: Tx, q: ReturnType<typeof sql>): Promise<string> {
    const { said } = rows<{ said: string }>(await tx.execute(q))[0]!;
    if (said === 'several') throw refused('several_accounts', 'This person owns more than one account. Use the email of another owner of the one you mean.');
    return said;
  }

  /** The people an agency's money belongs to. */
  private asOwner<T>(ctx: AuthContext, fn: (tx: Tx, agencyId: string) => Promise<T>): Promise<T> {
    assertCan(ctx.role, 'partner.use');
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, async (tx) => {
      const [a] = rows<{ id: string | null; ok: boolean | null }>(await tx.execute(sql`select my_agency() as id, pays_for(my_agency()) as ok`));
      if (!a?.id || !a.ok) throw forbidden();
      return fn(tx, a.id);
    });
  }

  private asUs<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    assertCan(ctx.role, 'partners.manage');
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, async (tx) => {
      if (!rows<{ ok: boolean }>(await tx.execute(sql`select runs_the_product() as ok`))[0]!.ok) throw forbidden();
      return fn(tx);
    });
  }
}
