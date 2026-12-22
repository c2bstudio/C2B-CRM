import { createHash, randomBytes } from 'node:crypto';
import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, documentLinks, eq, gt, isNull, newId, quotes, sql, withTenant, withoutTenant, type Db, type Tx } from '@c2b/db';
import { invoiceNumber, type CreateDocumentLinkInput, type DocumentLink, type IssuedDocumentLink, type PrintDocument } from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';

export type DocumentKind = PrintDocument['kind'];
/** Live links one document may have at a time. */
const MAX_LINKS = 20;

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Document not found' } });
const linkNotFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Link not found' } });
const linkClosed = () => new NotFoundException({ error: { code: 'link_closed', message: 'This link has expired or was turned off. Ask the sender for a new one.' } });

/** `assumed`: issued before invoices kept their parties, so these are the client's details as of the upgrade. */
export type StoredDocument = Omit<PrintDocument, 'number'> & { fy: number | null; seq: number | null; assumed?: boolean };
export const toDocument = ({ fy, seq, assumed: _, ...d }: StoredDocument): PrintDocument => ({
  ...d,
  number: seq === null ? null : d.kind === 'quote' ? `P-${String(seq).padStart(4, '0')}` : invoiceNumber(fy!, seq),
});

const hashOf = (token: string) => createHash('sha256').update(token).digest();
const column = (kind: DocumentKind) => (kind === 'invoice' ? documentLinks.invoiceId : documentLinks.quoteId);
const live = and(isNull(documentLinks.revokedAt), gt(documentLinks.expiresAt, sql`now()`));
const linkColumns = { id: documentLinks.id, createdAt: documentLinks.createdAt, expiresAt: documentLinks.expiresAt };
const toLink = (l: { id: string; createdAt: Date; expiresAt: Date }): DocumentLink =>
  ({ id: l.id, createdAt: l.createdAt.toISOString(), expiresAt: l.expiresAt.toISOString() });

/** What a proposal or invoice prints, and the expiring links that show it to a client. */
@Injectable()
export class DocumentsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    private readonly auth: AuthService,
  ) {}

  async get(ctx: AuthContext, kind: DocumentKind, id: string): Promise<PrintDocument> {
    assertCan(ctx.role, 'contacts.read');
    return this.inTenant(ctx, async (tx) => {
      const doc = await this.read(tx, ctx, kind, id);
      return { ...toDocument(doc), ...(doc.assumed && { buyerAssumed: true as const }) };
    });
  }

  /** The links that still open, newest first. */
  async links(ctx: AuthContext, kind: DocumentKind, id: string): Promise<DocumentLink[]> {
    assertCan(ctx.role, 'contacts.read');
    return this.inTenant(ctx, async (tx) => {
      await this.read(tx, ctx, kind, id);
      return (await tx.select(linkColumns).from(documentLinks).where(and(eq(column(kind), id), live)).orderBy(desc(documentLinks.createdAt)).limit(MAX_LINKS)).map(toLink);
    });
  }

  async share(ctx: AuthContext, kind: DocumentKind, id: string, { days, sentAt, checked }: CreateDocumentLinkInput, meta: RequestMeta): Promise<IssuedDocumentLink> {
    assertCan(ctx.role, 'contacts.write');
    const token = randomBytes(32).toString('base64url');
    return this.inTenant(ctx, async (tx) => {
      // Held, so it cannot go back to draft between this look and the new link.
      const [quote] = kind === 'quote' ? await tx.select({ sentAt: quotes.sentAt, old: sql<boolean>`${quotes.parties} is null` }).from(quotes).where(eq(quotes.id, id)).for('update') : [];
      const doc = await this.read(tx, ctx, kind, id);
      if (doc.status === 'draft') {
        throw new ConflictException({ error: { code: 'still_draft', message: kind === 'invoice' ? 'Issue the invoice before sharing it' : 'Mark the proposal as sent before sharing it' } });
      }
      if (kind === 'quote' && quote?.sentAt?.toISOString() !== sentAt) {
        throw new ConflictException({ error: { code: 'stale', message: 'This proposal was sent again since you opened it. Reload to see it before sharing.' } });
      }
      if (quote?.old) {
        throw new ConflictException({ error: { code: 'send_again', message: 'This proposal was sent before links could be made, so it does not say who it was for then. Move it back to draft, check the client, and mark it as sent again.' } });
      }
      if (doc.assumed && !checked) {
        const buyer = doc.buyer ? `“${doc.buyer.name}”${doc.buyer.gstin ? `, GSTIN ${doc.buyer.gstin}` : ''}` : 'nobody';
        throw new ConflictException({ error: { code: 'check_buyer', message: `This invoice was issued before invoices kept their client's details, so it shows them as they were recorded later. It names ${buyer} as the buyer. Is that who it was issued to?` } });
      }
      // One at a time per document, so the cap holds.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('document_links:' || ${id}, 0))`);
      const open = await tx.select({ id: documentLinks.id }).from(documentLinks).where(and(eq(column(kind), id), live)).limit(MAX_LINKS);
      if (open.length >= MAX_LINKS) throw new ConflictException({ error: { code: 'too_many_links', message: `Turn off one of the ${MAX_LINKS} links first` } });
      const [made] = await tx.insert(documentLinks).values({
        id: newId(), workspaceId: ctx.workspaceId, ...(kind === 'invoice' ? { invoiceId: id } : { quoteId: id }),
        tokenHash: hashOf(token), createdBy: ctx.userId, expiresAt: sql`now() + make_interval(days => ${days})`,
      }).returning(linkColumns);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, `${kind}.shared`, meta, { type: kind, id, diff: { linkId: made!.id, days, ...(doc.assumed && { checked: true }) } });
      // In the fragment, which browsers never send to a server or put in a referrer.
      return { link: toLink(made!), url: `${this.config.WEB_ORIGIN}/share#${token}` };
    });
  }

  /** Turning off a link that is already off changes nothing. */
  async unshare(ctx: AuthContext, kind: DocumentKind, id: string, linkId: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'contacts.write');
    await this.inTenant(ctx, async (tx) => {
      const [link] = await tx.select({ revokedAt: documentLinks.revokedAt }).from(documentLinks)
        .where(and(eq(documentLinks.id, linkId), eq(column(kind), id))).for('update');
      if (!link) throw linkNotFound();
      if (link.revokedAt) return;
      await tx.update(documentLinks).set({ revokedAt: new Date() }).where(eq(documentLinks.id, linkId));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, `${kind}.unshared`, meta, { type: kind, id, diff: { linkId } });
    });
  }

  /** For whoever holds the link. Unknown, expired and turned-off links read the same. */
  async open(token: string): Promise<PrintDocument> {
    const [found] = await withoutTenant(this.db, async (tx) =>
      rows<{ doc: StoredDocument | null }>(await tx.execute(sql`select shared_document(${hashOf(token)}) as doc`)));
    if (!found?.doc) throw linkClosed();
    return toDocument(found.doc);
  }

  private async read(tx: Tx, ctx: AuthContext, kind: DocumentKind, id: string): Promise<StoredDocument> {
    const [invoice, quote] = kind === 'invoice' ? [id, null] : [null, id];
    const [found] = rows<{ doc: StoredDocument | null }>(await tx.execute(sql`select document_json(${ctx.workspaceId}::uuid, ${invoice}::uuid, ${quote}::uuid) as doc`));
    if (!found?.doc) throw notFound();
    return found.doc;
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
