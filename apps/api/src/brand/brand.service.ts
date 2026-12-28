import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, brands, domainProof, domains, eq, isNull, landingPages, sql, withTenant, withoutTenant, type Db, type Tx } from '@c2b/db';
import type { AddDomainInput, AgencyBrand, Domain, HostPage, SaveBrandInput, SetDomainInput, SiteDomain } from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';

const notFound = (what = 'Domain') => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
const refused = (code: string, message: string) => new ConflictException({ error: { code, message } });
const ACTION = { app: 'brand.manage', mail: 'brand.manage', site: 'site_domain.manage' } as const;
const PLAN = { app: 'Your own brand and domain come with the Agency plan.', mail: 'Your own brand and domain come with the Agency plan.', site: 'A domain of your own comes with every paid plan.' };

const columns = {
  id: domains.id, kind: domains.kind, host: domains.host, mailbox: domains.mailbox, pageId: domains.pageId, status: domains.status, records: domains.records, problem: domains.problem,
  owner: sql<string>`coalesce(${domains.agencyId}, ${domains.workspaceId})`,
};

/** An agency's own look, and customers' own domains (migration 0064, whose functions check who is asking). */
@Injectable()
export class BrandService {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CONFIG) private readonly config: Config, private readonly auth: AuthService) {}

  get webOn(): boolean {
    return this.config.CUSTOM_DOMAIN_TARGET !== undefined;
  }

  async mine(ctx: AuthContext): Promise<AgencyBrand> {
    assertCan(ctx.role, 'brand.manage');
    return this.inTenant(ctx, async (tx) => {
      const agency = await this.agency(tx);
      const [brand] = await tx.select({ name: brands.name, color: brands.color, logo: brands.logo, revision: brands.revision }).from(brands).where(eq(brands.agencyId, agency));
      const list = await tx.select(columns).from(domains).where(eq(domains.agencyId, agency));
      const one = (kind: 'app' | 'mail') => { const d = list.find((x) => x.kind === kind); return d ? this.view(d) : null; };
      return { brand: brand ?? null, allowed: await this.allowed(tx, 'app'), webOn: this.webOn, mailOn: this.config.EMAIL_FROM !== undefined, app: one('app'), mail: one('mail') };
    });
  }

  async save(ctx: AuthContext, { expectedRevision, ...input }: SaveBrandInput, meta: RequestMeta): Promise<AgencyBrand> {
    assertCan(ctx.role, 'brand.manage');
    await this.inTenant(ctx, async (tx) => {
      const agency = await this.agency(tx);
      if (!(await this.allowed(tx, 'app'))) throw refused('plan_limit', PLAN.app);
      const [saved] = rows<{ ok: boolean }>(await tx.execute(sql`select brand_save(${input.name}, ${input.color}, ${input.logo}, ${expectedRevision}) as ok`));
      if (!saved!.ok) throw refused('stale', 'Someone else changed the brand. Reload to see it.');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'brand.saved', meta, { type: 'agency', id: agency, diff: { fields: Object.keys(input) } });
    });
    return this.mine(ctx);
  }

  async clear(ctx: AuthContext, expectedRevision: number, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'brand.manage');
    await this.inTenant(ctx, async (tx) => {
      const agency = await this.agency(tx);
      const [gone] = rows<{ ok: boolean | null }>(await tx.execute(sql`select brand_remove(${expectedRevision}) as ok`));
      if (gone!.ok === null) throw refused('stale', 'Someone else changed the brand. Reload to see it.');
      if (gone!.ok) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'brand.removed', meta, { type: 'agency', id: agency });
    });
  }

  async site(ctx: AuthContext): Promise<SiteDomain> {
    assertCan(ctx.role, 'site_domain.manage');
    return this.inTenant(ctx, async (tx) => {
      const [d] = await tx.select(columns).from(domains).where(eq(domains.workspaceId, ctx.workspaceId));
      return { on: this.webOn, allowed: await this.allowed(tx, 'site'), domain: d ? this.view(d) : null };
    });
  }

  async add(ctx: AuthContext, input: AddDomainInput, meta: RequestMeta): Promise<{ domain: Domain; created: boolean }> {
    assertCan(ctx.role, ACTION[input.kind]);
    if (input.kind === 'mail' ? !this.config.EMAIL_FROM : !this.webOn) throw refused('domains_off', 'Domains of your own are not set up on this server yet.');
    if (this.isOurs(input.host)) throw new BadRequestException({ error: { code: 'invalid_input', message: 'Use a domain of your own, not one of ours' } });
    const done = await this.inTenant(ctx, async (tx) => {
      if (input.kind !== 'site') await this.agency(tx);
      // One sent again gets its domain back, also when the page has gone since.
      const [had] = await tx.select({ id: domains.id }).from(domains).where(eq(domains.id, input.id));
      if (input.pageId && !had) await this.page(tx, input.pageId);
      const [r] = rows<{ said: string }>(await tx.execute(sql`select domain_add(${input.id}::uuid, ${input.kind}, ${input.host}, ${input.mailbox ?? null}, ${input.pageId ?? null}::uuid) as said`));
      if (r!.said === 'plan') throw refused('plan_limit', PLAN[input.kind]);
      if (r!.said === 'have') throw refused('have_one', 'There is a domain already. Remove it first.');
      if (r!.said === 'other') throw refused('id_taken', 'This id is already used for another domain');
      if (r!.said === 'freed') await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'domain.reclaimed', meta, { type: 'domain', id: input.id });
      if (r!.said === 'taken' || r!.said === 'freed') return null;
      if (r!.said === 'ok') await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'domain.added', meta, { type: 'domain', id: input.id, diff: { fields: ['host'] } });
      return { domain: await this.read(tx, input.id), created: r!.said === 'ok' };
    });
    // Only now: an error inside would also undo that someone's unused claim to the name was let go.
    if (!done) throw refused('host_taken', 'This domain is already connected here. If it is yours, try again in ten minutes, or write to support.');
    return done;
  }

  async set(ctx: AuthContext, id: string, { was, ...input }: SetDomainInput, meta: RequestMeta): Promise<Domain> {
    return this.change(ctx, id, async (tx, had) => {
      if (had.kind === 'app' || (had.kind === 'mail') !== (input.mailbox !== undefined)) throw new BadRequestException({ error: { code: 'invalid_input', message: 'This cannot be set for this domain' } });
      if (input.pageId && input.pageId !== had.pageId) await this.page(tx, input.pageId);
      const said = await tx.execute(sql`select domain_set(${id}::uuid, ${input.mailbox ?? null}, ${input.pageId ?? null}::uuid, ${was}) as ok`);
      if (had.status !== 'removing' && !rows<{ ok: boolean }>(said)[0]!.ok) throw refused('stale', 'Someone changed this since you opened it. Reload to see the latest.');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'domain.updated', meta, { type: 'domain', id, diff: { fields: Object.keys(input) } });
      return said;
    });
  }

  async check(ctx: AuthContext, id: string, meta: RequestMeta): Promise<Domain> {
    return this.change(ctx, id, async (tx) => {
      const said = await tx.execute(sql`select domain_recheck(${id}::uuid) as ok`);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'domain.rechecked', meta, { type: 'domain', id });
      return said;
    });
  }

  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    await this.change(ctx, id, async (tx) => {
      const said = await tx.execute(sql`select domain_remove(${id}::uuid) as ok`);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'domain.removed', meta, { type: 'domain', id });
      return said;
    });
  }

  /** For the web server: whose page this is, and whether it belongs at this address. */
  async open(host: string | null, page: string | null): Promise<HostPage> {
    const at = page?.lastIndexOf('/') ?? 0;
    const [r] = await withoutTenant(this.db, async (tx) => rows<{ said: HostPage | null }>(await tx.execute(sql`select host_open(${host}, ${page?.slice(0, at) ?? null}, ${page?.slice(at + 1) ?? null}::uuid) as said`)));
    if (!r?.said) throw notFound();
    return r.said;
  }

  private async change(ctx: AuthContext, id: string, work: (tx: Tx, had: Domain) => Promise<unknown>): Promise<Domain> {
    assertCan(ctx.role, 'site_domain.manage'); // the least any kind asks for
    return this.inTenant(ctx, async (tx) => {
      const had = await this.read(tx, id); // row-level security shows only those they manage
      assertCan(ctx.role, ACTION[had.kind]);
      const [done] = rows<{ ok: boolean }>(await work(tx, had) as never);
      if (!done!.ok) throw notFound();
      return this.read(tx, id);
    });
  }

  private async read(tx: Tx, id: string): Promise<Domain> {
    const [d] = await tx.select(columns).from(domains).where(eq(domains.id, id));
    if (!d) throw notFound();
    return this.view(d);
  }

  private view({ owner, ...d }: Domain & { owner: string }): Domain {
    const records = d.kind === 'mail' ? d.records : this.config.CUSTOM_DOMAIN_TARGET ? [{ type: 'CNAME' as const, name: d.host, value: this.config.CUSTOM_DOMAIN_TARGET }] : [];
    return { ...d, records: [...records, domainProof(owner, d.host)] };
  }

  private async page(tx: Tx, id: string): Promise<void> {
    const [p] = await tx.select({ id: landingPages.id }).from(landingPages).where(and(eq(landingPages.id, id), isNull(landingPages.deletedAt)));
    if (!p) throw notFound('Page');
  }

  /** Our own addresses, and anything under the same name, are nobody else's. */
  private isOurs(host: string): boolean {
    const mail = this.config.EMAIL_FROM?.split('@')[1];
    return [new URL(this.config.WEB_ORIGIN).hostname, this.config.CUSTOM_DOMAIN_TARGET, mail, this.config.INBOUND_EMAIL_DOMAIN].some((ours) => {
      if (!ours) return false;
      // "app.ours.in" also keeps "ours.in" and everything else under it.
      // shortcut: knows endings like "co.in" by shape, not from the public suffix list; add to it if ours ever sits under a rarer one.
      const above = ours.slice(ours.indexOf('.') + 1);
      const parent = above.includes('.') && !/^(?:ac|co|com|edu|firm|gen|gov|ind|net|org|res)\.[a-z]{2}$/.test(above) ? above : ours;
      return host === parent || host.endsWith(`.${parent}`);
    });
  }

  private async agency(tx: Tx): Promise<string> {
    const [r] = rows<{ id: string | null }>(await tx.execute(sql`select case when pays_for(my_agency()) then my_agency() end as id`));
    if (!r?.id) throw new ForbiddenException({ error: { code: 'forbidden', message: 'Only an owner of the agency can do this' } });
    return r.id;
  }

  private async allowed(tx: Tx, kind: 'app' | 'site'): Promise<boolean> {
    const [r] = rows<{ ok: boolean }>(await tx.execute(sql`select domain_allowed(w.agency_id, ${kind}) as ok from workspaces w where w.id = app_workspace_id()`));
    return r!.ok;
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
