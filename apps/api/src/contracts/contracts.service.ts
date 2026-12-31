import { BadRequestException, ConflictException, GoneException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, contacts, contracts, desc, documentSettings, eq, ilike, isNull, or, portalUsers, quotes, sql, withTenant, workspaces, type Db, type SQL, type Tx } from '@c2b/db';
import {
  CONTRACT_STARTER, fillContract, MAX_CONTRACT, type Contract, type ContractPage, type CreateContractInput, type ListContractsQuery, type QuoteItem, type RemoveContractQuery, type SendContractInput, type SentContract, type SharedContract, type UpdateContractInput,
} from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { webOrigin } from '../brand/host.js';
import { EmailService } from '../email/email.service.js';
import { assertCan } from '../permissions.js';
import { decodeCursor, encodeCursor, likeLiteral, lockContact, assertSameCreate, bodyHash } from '../paging.js';

const fail = (code: string, message: string) => new ConflictException({ error: { code, message } });
const notFound = (what = 'Contract') => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
const stale = () => fail('stale', 'This contract changed since you opened it. Reload to see the latest.');
const locked = () => fail('contract_locked', 'Move the contract back to draft to change it');
const signed = () => fail('contract_signed', 'A signed contract does not change. Write a new one instead.');
export const contractNumber = (n: number) => `C-${String(n).padStart(4, '0')}`;
const iso = (d: Date | null) => d?.toISOString() ?? null;
/** As in India, whatever the server's own language. */
const money = (paise: number, currency: string) => new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format(paise / 100);

const rowColumns = { id: contracts.id, number: contracts.number, title: contracts.title, status: contracts.status, contactId: contracts.contactId, contactName: contacts.name, createdAt: contracts.createdAt };
const columns = {
  ...rowColumns, quoteId: contracts.quoteId, body: contracts.body, parties: contracts.parties, senderName: contracts.senderName, sentAt: contracts.sentAt,
  signedAt: contracts.signedAt, signedName: contracts.signedName, signedEmail: contracts.signedEmail, signedDigest: contracts.signedDigest, signedIp: contracts.signedIp, signedAgent: contracts.signedAgent,
  declinedAt: contracts.declinedAt, declineReason: contracts.declineReason, revision: contracts.revision, updatedAt: contracts.updatedAt, deletedAt: contracts.deletedAt, createHash: contracts.createHash,
};
type Found = Awaited<ReturnType<ContractsService['find']>>;

const toContract = ({ signedAt, signedName, signedEmail, signedDigest, signedIp, signedAgent, deletedAt: _, createHash: _hash, ...k }: NonNullable<Found>): Contract => ({
  ...k, number: contractNumber(k.number), parties: k.parties as SharedContract['parties'],
  signed: signedAt ? { name: signedName!, email: signedEmail!, at: signedAt.toISOString(), digest: signedDigest! } : null,
  signedFrom: signedAt ? { ip: signedIp, browser: signedAgent } : null,
  sentAt: iso(k.sentAt), declinedAt: iso(k.declinedAt), createdAt: k.createdAt.toISOString(), updatedAt: k.updatedAt.toISOString(),
});

/** Contracts use the contact permissions, as proposals do. Signing them is the portal's part. */
@Injectable()
export class ContractsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    private readonly auth: AuthService,
    private readonly email: EmailService,
  ) {}

  async list(ctx: AuthContext, query: ListContractsQuery): Promise<ContractPage> {
    assertCan(ctx.role, 'contacts.read');
    const where: SQL[] = [isNull(contracts.deletedAt)];
    if (query.status) where.push(eq(contracts.status, query.status));
    if (query.q) {
      const match: SQL[] = [ilike(contracts.title, `%${likeLiteral(query.q)}%`)];
      // "C-0012", "c12" or "12" finds contract 12.
      const n = /^(?:c-?)?0*(\d{1,9})$/i.exec(query.q.trim());
      if (n) match.push(eq(contracts.number, Number(n[1])));
      where.push(or(...match)!);
    }
    if (query.cursor) {
      const [at, id] = decodeCursor(query.cursor);
      where.push(sql`(${contracts.createdAt}, ${contracts.id}) < (${at}::timestamptz, ${id}::uuid)`);
    }
    const found = await this.inTenant(ctx, (tx) =>
      tx.select({ ...rowColumns, at: sql<string>`to_char(${contracts.createdAt} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'` })
        .from(contracts).leftJoin(contacts, eq(contacts.id, contracts.contactId))
        .where(and(...where)).orderBy(desc(contracts.createdAt), desc(contracts.id)).limit(query.limit + 1));
    const page = found.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map(({ at: _at, ...r }) => ({ ...r, number: contractNumber(r.number), createdAt: r.createdAt.toISOString() })),
      nextCursor: found.length > query.limit && last ? encodeCursor(last.at, last.id) : null,
    };
  }

  async get(ctx: AuthContext, id: string): Promise<Contract> {
    assertCan(ctx.role, 'contacts.read');
    return this.inTenant(ctx, (tx) => this.read(tx, id));
  }

  /** A draft with the workspace's starting text, filled in from the client and the quote. */
  async create(ctx: AuthContext, input: CreateContractInput, meta: RequestMeta): Promise<{ contract: Contract; created: boolean }> {
    assertCan(ctx.role, 'contacts.write');
    const hash = bodyHash(input);
    return this.inTenant(ctx, async (tx) => {
      // One number at a time per workspace; a second try of the same create waits here for the first.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('contract_number:' || ${ctx.workspaceId}, 0))`);
      const had = await this.find(tx, input.id);
      if (had?.deletedAt) throw new GoneException({ error: { code: 'contract_deleted', message: 'This contract was created and has since been deleted' } });
      if (had) { // before the proposal is read: it may be changed or gone by the time of a retry
        assertSameCreate(had.createHash, hash);
        return { contract: toContract(had), created: false };
      }
      const [quote] = input.quoteId ? await tx.select().from(quotes).where(and(eq(quotes.id, input.quoteId), isNull(quotes.deletedAt))) : [];
      if (input.quoteId && !quote) throw notFound('Proposal');
      if (quote && input.quoteRevision !== undefined && input.quoteRevision !== quote.revision) throw fail('stale', 'This proposal changed since you opened it. Look at the latest first.');
      const title = input.title ?? quote!.title;
      const contactId = input.contactId ?? quote?.contactId ?? null;
      if (contactId) await lockContact(tx, contactId);
      const [client] = contactId ? await tx.select({ name: contacts.name }).from(contacts).where(eq(contacts.id, contactId)) : [];
      const [ws] = await tx.select({ name: workspaces.name, legalName: workspaces.legalName, timezone: workspaces.timezone }).from(workspaces).where(eq(workspaces.id, ctx.workspaceId));
      const [own] = await tx.select({ text: documentSettings.contractText }).from(documentSettings).where(eq(documentSettings.workspaceId, ctx.workspaceId));
      const items = (quote?.items ?? []) as QuoteItem[];
      const body = fillContract(own?.text ?? CONTRACT_STARTER, {
        business: ws!.legalName?.trim() || ws!.name, client: client?.name ?? '[client]', title,
        work: items.length ? items.map((i) => `- ${i.description}${i.qty === 1 ? '' : ` (${i.qty})`}`).join('\n') : '- [what you will deliver]',
        total: quote ? `${money(quote.totalPaise, quote.currency)}${quote.taxPaise ? ', taxes included' : ''}` : '[price]',
        date: new Intl.DateTimeFormat('en-IN', { dateStyle: 'long', timeZone: ws!.timezone }).format(new Date()),
      });
      // Never cut: what is missing from a contract would not be noticed.
      if (body.length > MAX_CONTRACT) throw new BadRequestException({ error: { code: 'text_too_long', message: 'With this proposal filled in, your contract text is too long. Shorten it in Settings, Documents, or make the contract without the proposal.' } });
      const [{ next }] = await tx.select({ next: sql<number>`coalesce(max(${contracts.number}), 0) + 1` }).from(contracts) as [{ next: number }];
      // Named columns only: the role may not write the rest, not even as defaults.
      const made = await tx.execute(sql`insert into contracts (id, workspace_id, number, title, contact_id, quote_id, body, create_hash)
        values (${input.id}, ${ctx.workspaceId}, ${Number(next)}, ${title}, ${contactId}, ${input.quoteId ?? null}, ${body}, ${hash}) on conflict (id) do nothing returning id`);
      if (!(made as unknown as { rows: unknown[] }).rows.length) throw fail('id_taken', 'Use a new id for this contract');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'contract.created', meta, { type: 'contract', id: input.id });
      return { contract: await this.read(tx, input.id), created: true };
    });
  }

  /** The text, title and client, while it is a draft. */
  async update(ctx: AuthContext, id: string, { expectedRevision, ...input }: UpdateContractInput, meta: RequestMeta): Promise<Contract> {
    assertCan(ctx.role, 'contacts.write');
    const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
    return this.inTenant(ctx, async (tx) => {
      if (input.contactId) await lockContact(tx, input.contactId);
      const had = await this.lock(tx, id);
      if (had.status === 'signed') throw signed();
      if (had.status !== 'draft') throw locked();
      const fields = (Object.keys(changes) as (keyof typeof input)[]).filter((k) => had[k] !== changes[k]);
      if (!fields.length) return toContract(had); // also a retry of a save whose answer was lost
      if (had.revision !== expectedRevision) throw stale();
      await tx.update(contracts).set({ ...changes, revision: had.revision + 1 }).where(eq(contracts.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'contract.updated', meta, { type: 'contract', id, diff: { fields } });
      return this.read(tx, id);
    });
  }

  /** Fixes the text and shows it to the client, who is emailed when they can sign in. */
  async send(ctx: AuthContext, id: string, { expectedRevision, senderName }: SendContractInput, meta: RequestMeta): Promise<SentContract> {
    assertCan(ctx.role, 'contacts.write');
    return this.inTenant(ctx, async (tx) => {
      // The client and its login before the contract, in the order signing takes them. A change of address ends the login, so it stays the right one too.
      const [seen] = await tx.select({ contactId: contracts.contactId }).from(contracts).where(eq(contracts.id, id));
      if (seen?.contactId) {
        await tx.select({ id: contacts.id }).from(contacts).where(eq(contacts.id, seen.contactId)).for('share');
        await tx.select({ id: portalUsers.id }).from(portalUsers).where(eq(portalUsers.contactId, seen.contactId)).for('share');
      }
      const had = await this.lock(tx, id);
      if (had.status === 'signed') throw signed();
      if (had.contactId !== seen?.contactId) throw stale();
      const [login] = had.contactId ? await tx.select({ email: portalUsers.email, passwordSetAt: portalUsers.passwordSetAt, disabledAt: portalUsers.disabledAt })
        .from(portalUsers).where(eq(portalUsers.contactId, had.contactId)) : [];
      const portal = !!login?.passwordSetAt && !login.disabledAt;
      if (had.status === 'sent' && had.senderName === senderName && had.revision === expectedRevision + 1) return { contract: toContract(had), portal, emailed: false }; // sent twice
      if (had.revision !== expectedRevision) throw stale();
      if (had.status !== 'draft') throw locked();
      if (!had.body.trim()) throw new BadRequestException({ error: { code: 'text_missing', message: 'Write the contract first' } });
      if (!had.contactId || !had.contactName) throw new BadRequestException({ error: { code: 'client_missing', message: 'Choose who the contract is for' } });
      await lockContact(tx, had.contactId);
      await tx.update(contracts).set({ status: 'sent', senderName, revision: had.revision + 1 }).where(eq(contracts.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'contract.sent', meta, { type: 'contract', id });
      const contract = await this.read(tx, id);
      const from = contract.parties!.seller.name;
      const emailed = portal && await this.email.queue(tx, ctx, {
        kind: 'document', to: login!.email, aboutId: id, subject: `Contract to sign from ${from}: ${contract.title}`,
        content: {
          heading: `A contract from ${from}`,
          lines: [`${from} sent you the contract “${contract.title}”. Read it in your client area, then sign it there or say what is not right.`],
          button: { label: 'Read the contract', url: `${await webOrigin(tx, this.config, ctx.workspaceId)}/portal/${ctx.workspaceId}/contracts/${id}` },
        },
      });
      return { contract, portal, emailed };
    });
  }

  /** Back to a draft: the client no longer sees it. Not once it is signed. */
  async reopen(ctx: AuthContext, id: string, expectedRevision: number, meta: RequestMeta): Promise<Contract> {
    assertCan(ctx.role, 'contacts.write');
    return this.inTenant(ctx, async (tx) => {
      const had = await this.lock(tx, id);
      if (had.status === 'signed') throw signed();
      if (had.status === 'draft') return toContract(had);
      if (had.revision !== expectedRevision) throw stale();
      await tx.update(contracts).set({ status: 'draft', revision: had.revision + 1 }).where(eq(contracts.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'contract.reopened', meta, { type: 'contract', id });
      return this.read(tx, id);
    });
  }

  /** Soft delete; again is not an error. Signed ones stay. */
  async remove(ctx: AuthContext, id: string, { expectedRevision }: RemoveContractQuery, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'contacts.write');
    await this.inTenant(ctx, async (tx) => {
      const [had] = await tx.select({ status: contracts.status, revision: contracts.revision, deletedAt: contracts.deletedAt }).from(contracts).where(eq(contracts.id, id)).for('update');
      if (!had) throw notFound();
      if (had.status === 'signed') throw signed();
      if (had.deletedAt) return;
      if (expectedRevision === undefined ? had.status !== 'draft' : expectedRevision !== had.revision) throw stale();
      await tx.update(contracts).set({ deletedAt: sql`now()` }).where(eq(contracts.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'contract.deleted', meta, { type: 'contract', id });
    });
  }

  private async find(tx: Tx, id: string) {
    const [row] = await tx.select(columns).from(contracts).leftJoin(contacts, eq(contacts.id, contracts.contactId)).where(eq(contracts.id, id));
    return row;
  }

  private async read(tx: Tx, id: string): Promise<Contract> {
    const row = await this.find(tx, id);
    if (!row || row.deletedAt) throw notFound();
    return toContract(row);
  }

  private async lock(tx: Tx, id: string): Promise<NonNullable<Found>> {
    await tx.select({ id: contracts.id }).from(contracts).where(eq(contracts.id, id)).for('update');
    const row = await this.find(tx, id);
    if (!row || row.deletedAt) throw notFound();
    return row;
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
