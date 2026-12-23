import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, bookingPages, desc, eq, forms, inArray, isNull, landingPages, sql, withTenant, withoutTenant, type Db, type Tx } from '@c2b/db';
import type { CreateLandingPageInput, LandingBlock, LandingPage, LandingPageSummary, PublicLandingPage, UpdateLandingPageInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { limitLandingRead, limitVisit } from '../auth/rate-limit.js';
import { bodyHash } from '../paging.js';
import { assertCan } from '../permissions.js';

const MAX_PAGES = 100;
const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Page not found' } });
const refused = (code: string, message: string) => new ConflictException({ error: { code, message } });

const columns = {
  id: landingPages.id, title: landingPages.title, publishedAt: landingPages.publishedAt,
  visits: sql<number>`(select coalesce(sum(v.visits), 0)::int from landing_visits v where v.workspace_id = "landing_pages"."workspace_id" and v.page_id = "landing_pages"."id"
    and v.day > (now() at time zone 'UTC')::date - 30)`,
};
const draft = sql`jsonb_build_object('title', ${landingPages.title}, 'description', ${landingPages.description}, 'blocks', ${landingPages.blocks})`;
const full = {
  ...columns, description: landingPages.description, blocks: landingPages.blocks, revision: landingPages.revision,
  changed: sql<boolean>`${landingPages.live} is not null and ${landingPages.live} <> ${draft}`,
};
const iso = (d: Date | null) => d && d.toISOString();

/** Pages built from blocks, and what their visitors see. */
@Injectable()
export class LandingService {
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService) {}

  async list(ctx: AuthContext): Promise<LandingPageSummary[]> {
    assertCan(ctx.role, 'landing_pages.read');
    return this.inTenant(ctx, async (tx) => {
      const found = await tx.select(columns).from(landingPages).where(isNull(landingPages.deletedAt)).orderBy(desc(landingPages.createdAt), desc(landingPages.id)).limit(MAX_PAGES);
      const leads = await this.leads(tx);
      return found.map((p) => ({ ...p, publishedAt: iso(p.publishedAt), leads: leads.get(p.id) ?? 0 }));
    });
  }

  async get(ctx: AuthContext, id: string): Promise<LandingPage> {
    assertCan(ctx.role, 'landing_pages.read');
    return this.inTenant(ctx, (tx) => this.read(tx, id));
  }

  async create(ctx: AuthContext, input: CreateLandingPageInput, meta: RequestMeta): Promise<{ page: LandingPage; created: boolean }> {
    assertCan(ctx.role, 'landing_pages.manage');
    return this.inTenant(ctx, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('landing_pages:' || app_workspace_id()::text, 0))`);
      const hash = bodyHash(input);
      const [had] = await tx.select({ hash: landingPages.createHash, deletedAt: landingPages.deletedAt }).from(landingPages).where(eq(landingPages.id, input.id));
      if (had) {
        if (had.deletedAt || !had.hash || !hash.equals(had.hash)) throw refused('id_taken', 'This id is already used');
        return { page: await this.read(tx, input.id), created: false };
      }
      const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(landingPages).where(isNull(landingPages.deletedAt)) as [{ n: number }];
      if (n >= MAX_PAGES) throw refused('limit', `At most ${MAX_PAGES} landing pages`);
      const [made] = await tx.insert(landingPages).values({ ...input, blocks: [{ kind: 'heading', text: input.title }], workspaceId: ctx.workspaceId, createdBy: ctx.userId, createHash: hash })
        .onConflictDoNothing({ target: landingPages.id }).returning({ id: landingPages.id });
      if (!made) throw refused('id_taken', 'This id is already used');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'landing_page.created', meta, { type: 'landing_page', id: input.id });
      return { page: await this.read(tx, input.id), created: true };
    });
  }

  /** Saves the draft, and with `published` puts it in front of visitors or takes the page away. */
  async update(ctx: AuthContext, id: string, { expectedRevision, published, ...input }: UpdateLandingPageInput, meta: RequestMeta): Promise<LandingPage> {
    assertCan(ctx.role, 'landing_pages.manage');
    return this.inTenant(ctx, async (tx) => {
      const current = await this.lock(tx, id);
      if (current.revision !== expectedRevision) throw refused('stale', 'Someone else changed this page. Reload to see it.');
      const blocks = input.blocks ?? (current.blocks as LandingBlock[]);
      if (input.blocks || published) await this.checkLinks(tx, blocks, published ?? false);
      if (published && !blocks.length) throw new BadRequestException({ error: { code: 'invalid_input', message: 'Add a block before publishing' } });
      const next = { title: input.title ?? current.title, description: input.description ?? current.description, blocks };
      await tx.update(landingPages).set({
        ...next, revision: sql`${landingPages.revision} + 1`,
        ...(published !== undefined && { live: published ? next : null, publishedAt: published ? new Date() : null }),
      }).where(eq(landingPages.id, id));
      const action = published === undefined ? 'landing_page.updated' : published ? 'landing_page.published' : 'landing_page.unpublished';
      const fields = Object.entries(input).filter(([, v]) => v !== undefined).map(([k]) => k);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, action, meta, { type: 'landing_page', id, diff: { fields } });
      return this.read(tx, id);
    });
  }

  async remove(ctx: AuthContext, id: string, expectedRevision: number, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'landing_pages.manage');
    await this.inTenant(ctx, async (tx) => {
      if ((await this.lock(tx, id)).revision !== expectedRevision) throw refused('stale', 'Someone else changed this page. Reload to see it.');
      await tx.update(landingPages).set({ deletedAt: new Date(), live: null, publishedAt: null }).where(eq(landingPages.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'landing_page.deleted', meta, { type: 'landing_page', id });
    });
  }

  async open(id: string, ip: string): Promise<PublicLandingPage> {
    await limitLandingRead(id.toLowerCase(), ip);
    const [found] = await withoutTenant(this.db, async (tx) => rows<{ page: PublicLandingPage | null }>(await tx.execute(sql`select public_landing_page(${id}::uuid) as page`)));
    if (!found?.page) throw notFound();
    return found.page;
  }

  async visit(id: string, ip: string): Promise<void> {
    await limitVisit(ip);
    await withoutTenant(this.db, (tx) => tx.execute(sql`select landing_visit(${id}::uuid)`));
  }

  /** Leads of the last 30 days by the landing page they name (the visitor's page sends its own address). */
  private async leads(tx: Tx): Promise<Map<string, number>> {
    const found = rows<{ id: string; n: number }>(await tx.execute(sql`
      select right(l.utm->>'landingPage', 36) as id, count(*)::int as n from leads l
      where l.workspace_id = app_workspace_id() and l.deleted_at is null and l.created_at > now() - interval '30 days' and l.utm->>'landingPage' ~ '/p/[0-9a-f-]{36}$'
      group by 1`));
    return new Map(found.map((r) => [r.id, r.n]));
  }

  /** Every form, booking page and page the blocks lead to must be this workspace's, and open when visitors get to see it. */
  private async checkLinks(tx: Tx, blocks: LandingBlock[], open: boolean): Promise<void> {
    const ids = (pick: (b: LandingBlock) => string | null) => [...new Set(blocks.map(pick).filter((v): v is string => !!v).map((v) => v.toLowerCase()))];
    const missing = (what: string) => new BadRequestException({ error: { code: 'invalid_input', message: `This page uses a ${what} that is no longer there or is closed. Pick another.` } });
    const formIds = ids((b) => (b.kind === 'form' ? b.formId : null));
    if (formIds.length && (await tx.select({ id: forms.id }).from(forms).where(and(inArray(forms.id, formIds), open ? isNull(forms.archivedAt) : undefined))).length < formIds.length) throw missing('form');
    const bookingIds = ids((b) => (b.kind === 'booking' ? b.bookingPageId : null));
    if (bookingIds.length && (await tx.select({ id: bookingPages.id }).from(bookingPages).where(and(inArray(bookingPages.id, bookingIds), open ? isNull(bookingPages.archivedAt) : undefined))).length < bookingIds.length) throw missing('booking page');
    const pageIds = ids((b) => (b.kind === 'button' ? b.pageId : b.kind === 'form' ? b.nextPageId : null));
    if (pageIds.length && (await tx.select({ id: landingPages.id }).from(landingPages).where(and(inArray(landingPages.id, pageIds), isNull(landingPages.deletedAt)))).length < pageIds.length) throw missing('landing page');
  }

  private async lock(tx: Tx, id: string) {
    const [row] = await tx.select({ revision: landingPages.revision, title: landingPages.title, description: landingPages.description, blocks: landingPages.blocks }).from(landingPages)
      .where(and(eq(landingPages.id, id), isNull(landingPages.deletedAt))).for('update');
    if (!row) throw notFound();
    return row;
  }

  private async read(tx: Tx, id: string): Promise<LandingPage> {
    const [row] = await tx.select(full).from(landingPages).where(and(eq(landingPages.id, id), isNull(landingPages.deletedAt)));
    if (!row) throw notFound();
    return { ...row, blocks: row.blocks as LandingBlock[], publishedAt: iso(row.publishedAt), leads: (await this.leads(tx)).get(row.id) ?? 0 };
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
