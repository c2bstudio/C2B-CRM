import { createHash, randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { hash, verify } from '@node-rs/argon2';
import QRCode from 'qrcode';
import { and, clientAnswers, contacts, contracts, desc, eq, invoices, isNull, ne, newId, portalUsers, projects, quotes, sql, withTenant, withoutTenant, workspaces, type Db, type Tx } from '@c2b/db';
import {
  invoiceNumber, MAX_RECORD_FILES, type ClientAnswer, type ClientAnswerKind, type FileLink, type IssuedPortalLink, type MfaSetup, type PortalAccess, type PortalAnswerInput, type PortalCodeInput, type PortalContract, type PortalContractView, type PortalHome, type PortalInvoice, type PortalLinkPreview,
  type PortalProject, type PortalQuote, type PortalSignInInput, type PrintDocument, type SharedContract, type SignContractInput,
} from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { ARGON, AuthService, pgCode, pgConstraint, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { toDocument, type DocumentKind, type StoredDocument } from '../documents/documents.service.js';
import { contractNumber } from '../contracts/contracts.service.js';
import { EmailService } from '../email/email.service.js';
import { FilesService } from '../files/files.service.js';
import { base32Encode, matchTotp, newTotpSecret, openSecret, otpauthUrl, sealSecret } from '../mfa/totp.js';
import { linkBelongs, webOrigin } from '../brand/host.js';
import { assertCan } from '../permissions.js';
import { TenantService } from '../tenant.service.js';
import { notFound } from '../errors.js';

export interface PortalContext { workspaceId: string; portalUserId: string; session: string }
/** No token: the password is set, but signing in still needs a code. */
export interface PortalSession { token: string | null; workspaceId: string }
/** Signing in checks a password even when nobody has this email, so both take as long. */
const DUMMY_HASH = hash('not-a-real-password', ARGON);
const sha = (token: string) => createHash('sha256').update(token).digest();
const newToken = () => randomBytes(32).toString('base64url');
const invalid = () => new UnauthorizedException({ error: { code: 'invalid_credentials', message: 'Email or password is incorrect' } });
const someoneElse = () => new ConflictException({ error: { code: 'other_client', message: 'Someone else signed in here since this page was opened. Reload it first.' } });
const wrongCode = () => new UnauthorizedException({ error: { code: 'mfa_invalid', message: 'That code is not valid. Check the time on your phone and try again.' } });
const linkClosed = () => new NotFoundException({ error: { code: 'link_closed', message: 'This link has expired or was already used. Ask for a new one.' } });
const proposalNumber = (n: number) => `P-${String(n).padStart(4, '0')}`;
const iso = (d: string | Date | null) => d && new Date(d).toISOString();
const LIST = 100;

const accessColumns = {
  email: portalUsers.email, passwordSetAt: portalUsers.passwordSetAt, linkExpiresAt: portalUsers.linkExpiresAt, disabledAt: portalUsers.disabledAt, lastSignInAt: portalUsers.lastSignInAt, mfaOnAt: portalUsers.mfaOnAt,
};
const toAccess = (u: { email: string; passwordSetAt: Date | null; linkExpiresAt: Date | null; disabledAt: Date | null; lastSignInAt: Date | null; mfaOnAt: Date | null }): PortalAccess => ({
  email: u.email, active: !u.disabledAt, ready: !!u.passwordSetAt, linkExpiresAt: iso(u.linkExpiresAt), lastSignInAt: iso(u.lastSignInAt), mfa: !!u.mfaOnAt,
});

/** Client sign-in, what a client sees, and the team's side of giving them access. */
@Injectable()
export class PortalService extends TenantService {
  constructor(
    @Inject(DB) db: Db,
    @Inject(CONFIG) private readonly config: Config,
    private readonly auth: AuthService,
    private readonly email: EmailService,
    private readonly files: FilesService,
  ) {
    super(db);
  }

  // For the client ------------------------------------------------------------
  async signIn(input: PortalSignInInput): Promise<PortalSession> {
    const [user] = await withoutTenant(this.db, async (tx) =>
      rows<{ id: string; password_hash: string; mfa_secret: Uint8Array | null }>(await tx.execute(sql`select id, password_hash, mfa_secret from portal_find_user(${input.workspaceId}::uuid, ${input.email}::citext)`)));
    const ok = await verify(user?.password_hash ?? (await DUMMY_HASH), input.password);
    if (!user || !ok) throw invalid();
    const sealed = user.mfa_secret && Buffer.from(user.mfa_secret);
    if (sealed && !input.code) throw new UnauthorizedException({ error: { code: 'mfa_needed', message: 'Enter the 6-digit code from your app' } });
    const step = sealed && this.stepOf(sealed, input.code!);
    if (sealed && step === null) throw wrongCode();
    const token = newToken();
    const [made] = await withoutTenant(this.db, async (tx) =>
      rows<{ ok: boolean }>(await tx.execute(sql`select portal_start_session(${user.id}::uuid, ${user.password_hash}, ${sha(token)}, ${sealed}, ${step}) as ok`)));
    if (!made?.ok) throw sealed ? wrongCode() : invalid(); // a used code, or changed or taken away meanwhile
    return { token, workspaceId: input.workspaceId };
  }

  async openLink(token: string, host: string | null): Promise<PortalLinkPreview> {
    const [found] = await withoutTenant(this.db, async (tx) => !(await linkBelongs(tx, host, sha(token))) ? [] : rows<PortalLinkPreview & Record<string, unknown>>(await tx.execute(sql`select email, business from portal_open_link(${sha(token)})`)));
    if (!found) throw linkClosed();
    return found;
  }

  /** Chooses the password a link is for, and signs in. */
  async useLink(link: string, password: string): Promise<PortalSession> {
    await this.openLink(link, null); // before the slow hash, so made-up links cost little
    const passwordHash = await hash(password, ARGON);
    const token = newToken();
    const [used] = await withoutTenant(this.db, async (tx) =>
      rows<{ workspace_id: string; signed_in: boolean }>(await tx.execute(sql`select workspace_id, signed_in from portal_spend_link(${sha(link)}, ${passwordHash}, ${sha(token)})`)));
    if (!used) throw linkClosed();
    return { token: used.signed_in ? token : null, workspaceId: used.workspace_id };
  }

  /** A new secret for the client's authenticator app, in use once a code from it comes back. */
  async startMfa(ctx: PortalContext, userId: string): Promise<MfaSetup> {
    if (userId !== ctx.portalUserId) throw someoneElse();
    const secret = newTotpSecret();
    const [me] = await this.asClient(ctx, async (tx) => {
      const [ok] = rows<{ ok: boolean }>(await tx.execute(sql`select portal_mfa_start(${sealSecret(secret, this.config.MFA_ENCRYPTION_KEY)}) as ok`));
      if (!ok?.ok) throw new ConflictException({ error: { code: 'mfa_enabled', message: 'Two-factor sign-in is already on' } });
      return rows<{ email: string; business: string }>(await tx.execute(sql`select email, business from portal_mfa()`));
    });
    const url = otpauthUrl(secret, me!.email, me!.business);
    return { otpauthUrl: url, qrSvg: await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }), secret: base32Encode(secret) };
  }

  async turnMfa(ctx: PortalContext, on: boolean, { userId, code }: PortalCodeInput): Promise<void> {
    if (userId !== ctx.portalUserId) throw someoneElse();
    await this.asClient(ctx, async (tx) => {
      const [had] = rows<{ secret: Uint8Array | null; on_at: unknown }>(await tx.execute(sql`select secret, on_at from portal_mfa()`));
      if (!!had?.on_at === on) return; // asked twice
      if (!had?.secret) throw new BadRequestException({ error: { code: 'mfa_not_started', message: 'Start two-factor setup first' } });
      const sealed = Buffer.from(had.secret);
      const step = this.stepOf(sealed, code);
      const [ok] = step === null ? [] : rows<{ ok: boolean }>(await tx.execute(sql`select portal_mfa_turn(${on}, ${sealed}, ${step}) as ok`));
      if (!ok?.ok) throw wrongCode();
    });
  }

  /** When the code was made, or null when it is not from this secret. The key itself is checked when the server starts. */
  private stepOf(sealed: Buffer, code: string): number | null {
    return matchTotp(openSecret(sealed, this.config.MFA_ENCRYPTION_KEY), code);
  }

  async signOut(token: string): Promise<void> {
    await withoutTenant(this.db, (tx) => tx.execute(sql`select portal_end_session(${sha(token)})`));
  }

  async resolve(token: string): Promise<PortalContext | null> {
    const session = sha(token);
    const [s] = await withoutTenant(this.db, async (tx) =>
      rows<{ portal_user_id: string; workspace_id: string }>(await tx.execute(sql`select portal_user_id, workspace_id from portal_session(${session})`)));
    return s ? { workspaceId: s.workspace_id, portalUserId: s.portal_user_id, session: session.toString('hex') } : null;
  }

  /** Everything on the client's page. Row-level security picks the rows; no query here names the client. */
  async home(ctx: PortalContext): Promise<PortalHome> {
    return this.asClient(ctx, async (tx) => {
      const [me] = rows<{ name: string; email: string; business: string; mfa: boolean }>(await tx.execute(sql`select name, email, business, (select m.on_at is not null from portal_mfa() m) as mfa from portal_me()`));
      if (!me) throw new UnauthorizedException({ error: { code: 'unauthorized', message: 'Sign in required' } });
      const list = rows<Omit<PortalProject, 'milestones' | 'files'> & Record<string, unknown>>(await tx.execute(sql`
        select id, name, status, progress, start_on::text as "startOn", due_on::text as "dueOn" from projects
        order by (status = 'done'), created_at desc, id desc limit ${LIST}`));
      const steps = list.length ? rows<{ id: string; projectId: string; name: string; dueOn: string | null; doneAt: string | Date | null; version: string; answer: ClientAnswerKind | null; comment: string | null; at: string | Date | null; answered: string | null }>(await tx.execute(sql`
        select m.id, m.project_id as "projectId", m.name, m.due_on::text as "dueOn", m.done_at as "doneAt", milestone_version(m.revision, app_portal_who(), m.created_at) as version,
          a.answer, a.comment, a.created_at as at, a.version as answered
        from milestones m left join lateral (select x.answer, x.comment, x.created_at, x.version from client_answers x
          where x.project_id = m.project_id and x.milestone_id = m.id order by x.created_at desc limit 1) a on true
        where m.project_id in (${sql.join(list.map((p) => sql`${p.id}::uuid`), sql`, `)}) order by m.project_id, m.position, m.id limit 2000`)) : [];
      const shared = list.length ? rows<{ id: string; projectId: string; name: string; size: string | number; at: string | Date }>(await tx.execute(sql`
        select id, project_id as "projectId", name, size_bytes as size, created_at as at from files
        where project_id in (${sql.join(list.map((p) => sql`${p.id}::uuid`), sql`, `)}) order by created_at desc, id desc limit ${LIST * MAX_RECORD_FILES}`)) : [];
      const offers = rows<{ id: string; number: number; title: string; status: PortalQuote['status']; currency: string; total: string | number; validUntil: string | null; version: string }>(await tx.execute(sql`
        select id, number, title, status, currency, total_paise as total, valid_until::text as "validUntil", quote_version(title, currency, items, valid_until, app_portal_who(), sent_at) as version from quotes
        order by sent_at desc, id desc limit ${LIST}`));
      const papers = rows<Omit<PortalContract, 'number' | 'sentAt'> & { number: number; sentAt: string | Date }>(await tx.execute(sql`
        select id, number, title, status, sent_at as "sentAt" from contracts order by sent_at desc, id desc limit ${LIST}`));
      const bills = rows<{ id: string; fy: number; seq: number; title: string; status: PortalInvoice['status']; currency: string; total: string | number; dueOn: string | null }>(await tx.execute(sql`
        select id, fy, seq, title, status, currency, total_paise as total, due_on::text as "dueOn" from invoices order by issued_at desc, id desc limit ${LIST}`));
      return {
        workspaceId: ctx.workspaceId, userId: ctx.portalUserId, ...me,
        projects: list.map((p) => ({
          ...p,
          files: shared.filter((f) => f.projectId === p.id).map((f) => ({ id: f.id, name: f.name, size: Number(f.size), createdAt: iso(f.at)! })),
          milestones: steps.filter((m) => m.projectId === p.id).map((m) => ({
            id: m.id, name: m.name, dueOn: m.dueOn, doneAt: iso(m.doneAt), version: m.version,
            answer: m.answer && { answer: m.answer, comment: m.comment, at: iso(m.at)!, current: m.answered === m.version },
          })),
        })),
        quotes: offers.map(({ total, number, ...q }) => ({ ...q, number: proposalNumber(number), totalPaise: Number(total) })),
        contracts: papers.map((k) => ({ ...k, number: contractNumber(k.number), sentAt: iso(k.sentAt)! })),
        invoices: bills.map(({ total, fy, seq, ...i }) => ({ ...i, number: invoiceNumber(fy, seq), totalPaise: Number(total) })),
      };
    });
  }

  async document(ctx: PortalContext, kind: DocumentKind, id: string): Promise<PrintDocument> {
    const [invoice, quote] = kind === 'invoice' ? [id, null] : [null, id];
    const [found] = await this.asClient(ctx, async (tx) => rows<{ doc: StoredDocument | null }>(await tx.execute(sql`select portal_document(${invoice}::uuid, ${quote}::uuid) as doc`)));
    if (!found?.doc) throw notFound('Document');
    return toDocument(found.doc);
  }

  /** A file the team shared; row-level security decides whether it is theirs to open. */
  async file(ctx: PortalContext, id: string): Promise<FileLink> {
    const [f] = await this.asClient(ctx, async (tx) => rows<{ id: string; attempts: number; name: string; contentType: string }>(await tx.execute(sql`select id, attempts, name, content_type as "contentType" from files where id = ${id}::uuid`)));
    if (!f) throw notFound('File');
    return this.files.open(ctx.workspaceId, f);
  }

  async contract(ctx: PortalContext, id: string): Promise<PortalContractView> {
    const [k] = await this.asClient(ctx, async (tx) => rows<{ number: number; title: string; body: string; status: SharedContract['status']; parties: SharedContract['parties']; senderName: string; sentAt: string | Date;
      signedAt: string | Date | null; name: string; email: string; digest: string; declinedAt: string | Date | null; version: string }>(await tx.execute(sql`
      select number, title, body, status, parties, sender_name as "senderName", sent_at as "sentAt", signed_at as "signedAt", signed_name as name, signed_email as email, signed_digest as digest, declined_at as "declinedAt",
        contract_version(contract_digest(number, title, body, parties, sender_name, sent_at), app_portal_who()) as version
      from contracts where id = ${id}::uuid`)));
    if (!k) throw notFound('Contract');
    const { signedAt, name, email, digest, version, ...rest } = k;
    return { version, contract: { ...rest, id, number: contractNumber(k.number), sentAt: iso(k.sentAt), declinedAt: iso(k.declinedAt), signed: signedAt ? { name, email, digest, at: iso(signedAt)! } : null } };
  }

  /** Signs or declines; row locks and the version decide, so of two answers only the first counts. */
  async sign(ctx: PortalContext, id: string, input: SignContractInput, meta: RequestMeta): Promise<void> {
    const [r] = await this.asClient(ctx, async (tx) => rows<{ said: string }>(await tx.execute(sql`
      select portal_sign(${id}::uuid, ${input.version}, ${input.sign}, ${input.sign ? input.name! : null}, ${input.sign ? null : input.reason ?? null}, ${meta.ip ?? null}::inet, ${meta.userAgent?.slice(0, 500) ?? null}) as said`)));
    switch (r?.said) {
      case 'ok': return;
      case 'stale': throw new ConflictException({ error: { code: 'stale', message: 'This contract changed since you opened it. Read the latest one before you sign.' } });
      case 'answered': throw new ConflictException({ error: { code: 'answered', message: 'This contract was already answered' } });
      default: throw notFound('Contract');
    }
  }

  async answer(ctx: PortalContext, input: PortalAnswerInput, meta: RequestMeta): Promise<void> {
    const [quote, milestone] = input.kind === 'quote' ? [input.recordId, null] : [null, input.recordId];
    const [r] = await this.asClient(ctx, async (tx) => rows<{ said: string }>(await tx.execute(sql`
      select portal_answer(${input.id}::uuid, ${quote}::uuid, ${milestone}::uuid, ${input.version}, ${input.answer}, ${input.comment ?? null}, ${meta.ip ?? null}::inet) as said`)));
    switch (r?.said) {
      case 'ok': return;
      case 'stale': throw new ConflictException({ error: { code: 'stale', message: 'This changed since you opened it. Look at the latest and answer again.' } });
      case 'answered': throw new ConflictException({ error: { code: 'answered', message: 'This proposal was already answered' } });
      case 'expired': throw new ConflictException({ error: { code: 'expired', message: 'This proposal has expired. Ask for a new one.' } });
      case 'id_taken': throw new ConflictException({ error: { code: 'id_taken', message: 'Use a new id for this answer' } });
      default: throw notFound(input.kind === 'quote' ? 'Proposal' : 'Milestone');
    }
  }

  // For the team --------------------------------------------------------------
  async access(ctx: AuthContext, contactId: string): Promise<{ access: PortalAccess | null }> {
    assertCan(ctx.role, 'contacts.read');
    return this.inTenant(ctx, async (tx) => {
      const [c] = await tx.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt)));
      if (!c) throw notFound('Contact');
      const [u] = await tx.select(accessColumns).from(portalUsers).where(eq(portalUsers.contactId, contactId));
      return { access: u ? toAccess(u) : null };
    });
  }

  /**
   * A link for the client to choose a password: 7 days for a first one, an hour
   * for a reset. It replaces any earlier link and turns access back on.
   */
  async invite(ctx: AuthContext, contactId: string, checkedEmail: string | undefined, meta: RequestMeta): Promise<IssuedPortalLink> {
    assertCan(ctx.role, 'contacts.write');
    const token = newToken();
    return this.inTenant(ctx, async (tx) => {
      const [c] = await tx.select({ email: contacts.email }).from(contacts).where(and(eq(contacts.id, contactId), isNull(contacts.deletedAt))).for('no key update');
      if (!c) throw notFound('Contact');
      if (!c.email) throw new BadRequestException({ error: { code: 'email_missing', message: 'Add an email to this contact first' } });
      const [had] = await tx.select(accessColumns).from(portalUsers).where(eq(portalUsers.contactId, contactId)).for('update'); // held, so a link used just now counts
      const moved = !!had && had.email.toLowerCase() !== c.email.toLowerCase();
      const reset = !!had?.passwordSetAt && !moved;
      // A login that ended, a password to replace, or no login so far with work already there: whoever has this address now may be someone else.
      const unsure = had ? moved || !!had.disabledAt || !!had.passwordSetAt : await this.hasWork(tx, contactId);
      if (checkedEmail === undefined ? unsure : checkedEmail.toLowerCase() !== c.email.toLowerCase()) { // not asked yet, or the address changed since
        throw new ConflictException({ error: { code: 'check_person', email: c.email, message: `${moved ? `This contact's portal login was for ${had.email}. ` : ''}With a new link, ${c.email} sees every project of this contact and the proposals, contracts and invoices sent to that address, and can answer the open ones. What was sent to another address stays hidden. Is it the same client?` } });
      }
      const link = { email: c.email, linkHash: sha(token), linkExpiresAt: sql`now() + make_interval(hours => ${reset ? 1 : 7 * 24})` };
      let row;
      try {
        [row] = had
          ? await tx.update(portalUsers).set({ ...link, disabledAt: null }).where(eq(portalUsers.contactId, contactId)).returning(accessColumns)
          // Named columns only: the role may not write the rest, not even as defaults.
          : await tx.execute(sql`insert into portal_users (id, workspace_id, contact_id, email, link_hash, link_expires_at)
              values (${newId()}, ${ctx.workspaceId}, ${contactId}, ${c.email}, ${link.linkHash}, ${link.linkExpiresAt})`)
            .then(() => tx.select(accessColumns).from(portalUsers).where(eq(portalUsers.contactId, contactId)));
      } catch (err) {
        if (pgCode(err) === '23505' && pgConstraint(err) === 'uq_portal_users_email') {
          throw new ConflictException({ error: { code: 'email_taken', message: 'Another contact with this email already has portal access' } });
        }
        throw err;
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, had ? 'contact.portal_link' : 'contact.portal_invited', meta, { type: 'contact', id: contactId, ...(unsure && { diff: { checked: true } }) });
      const url = `${await webOrigin(tx, this.config, ctx.workspaceId)}/portal/link#${token}`;
      const [ws] = await tx.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, ctx.workspaceId));
      const emailed = await this.email.queue(tx, ctx, {
        kind: 'portal_link', to: c.email, aboutId: contactId, subject: reset ? `Choose a new password for ${ws!.name}` : `Your client area at ${ws!.name}`,
        content: {
          heading: reset ? 'Choose a new password' : `Welcome to ${ws!.name}`,
          lines: [reset ? 'Use the link below to choose a new password for your client area.' : 'Follow your projects, answer proposals and see your invoices in one place. Choose a password to get in.'],
          button: { label: 'Choose a password', url }, note: `The link works once, for ${reset ? 'an hour' : '7 days'}.`,
        },
      });
      return { access: toAccess(row!), url, emailed };
    });
  }

  /** Anything a first login would show: whoever has this address now may not be who it was made for. */
  private async hasWork(tx: Tx, contactId: string): Promise<boolean> {
    const [quote] = await tx.select({ id: quotes.id }).from(quotes).where(and(eq(quotes.contactId, contactId), ne(quotes.status, 'draft'), isNull(quotes.deletedAt))).limit(1);
    if (quote) return true;
    const [invoice] = await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.contactId, contactId), ne(invoices.status, 'draft'), isNull(invoices.deletedAt))).limit(1);
    if (invoice) return true;
    const [project] = await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.contactId, contactId), isNull(projects.deletedAt))).limit(1);
    if (project) return true;
    const [contract] = await tx.select({ id: contracts.id }).from(contracts).where(and(eq(contracts.contactId, contactId), ne(contracts.status, 'draft'), isNull(contracts.deletedAt))).limit(1);
    return !!contract;
  }

  /** Ends access and every session at once. Repeating it changes nothing. */
  async revoke(ctx: AuthContext, contactId: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'contacts.write');
    await this.inTenant(ctx, async (tx) => {
      const ended = await tx.update(portalUsers).set({ disabledAt: new Date(), linkHash: null, linkExpiresAt: null })
        .where(and(eq(portalUsers.contactId, contactId), isNull(portalUsers.disabledAt))).returning({ id: portalUsers.id });
      if (ended.length) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'contact.portal_revoked', meta, { type: 'contact', id: contactId });
      else if (!(await tx.select({ id: contacts.id }).from(contacts).where(eq(contacts.id, contactId))).length) throw notFound('Contact');
    });
  }

  /** For a client who lost their phone. The team checks who is asking. */
  async clearMfa(ctx: AuthContext, contactId: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'contacts.write');
    await this.inTenant(ctx, async (tx) => {
      const [had] = await tx.select({ on: portalUsers.mfaOnAt }).from(portalUsers).where(eq(portalUsers.contactId, contactId)).for('update');
      if (!had) throw notFound('Contact');
      if (!had.on) return;
      await tx.update(portalUsers).set({ mfaSecret: null, mfaOnAt: null, mfaLastStep: null }).where(eq(portalUsers.contactId, contactId));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'contact.portal_mfa_off', meta, { type: 'contact', id: contactId });
    });
  }

  /** What clients said about a project's milestones or a proposal, newest first. */
  async answers(ctx: AuthContext, kind: 'projects' | 'quotes', id: string): Promise<ClientAnswer[]> {
    assertCan(ctx.role, 'contacts.read');
    const table = kind === 'projects' ? projects : quotes;
    return this.inTenant(ctx, async (tx) => {
      if (!(await tx.select({ id: table.id }).from(table).where(and(eq(table.id, id), isNull(table.deletedAt)))).length) throw notFound(kind === 'projects' ? 'Project' : 'Proposal');
      const list = await tx.select({
        id: clientAnswers.id, signedAs: clientAnswers.signedAs, subject: clientAnswers.subject, answer: clientAnswers.answer, comment: clientAnswers.comment, createdAt: clientAnswers.createdAt,
        current: kind === 'projects'
          ? sql<boolean>`exists (select from milestones m join projects p on p.workspace_id = m.workspace_id and p.id = m.project_id and p.contact_id = portal_users.contact_id
              where m.workspace_id = client_answers.workspace_id and m.id = client_answers.milestone_id
              and client_answers.version = milestone_version(m.revision, portal_who(portal_users.contact_id, portal_users.holder), m.created_at))`
          : sql<boolean>`exists (select from quotes q where q.workspace_id = client_answers.workspace_id and q.id = client_answers.quote_id and q.contact_id = portal_users.contact_id and q.status <> 'draft'
              and client_answers.version = quote_version(q.title, q.currency, q.items, q.valid_until, portal_who(portal_users.contact_id, portal_users.holder), q.sent_at))`,
      }).from(clientAnswers).innerJoin(portalUsers, eq(portalUsers.id, clientAnswers.portalUserId)).where(eq(kind === 'projects' ? clientAnswers.projectId : clientAnswers.quoteId, id)).orderBy(desc(clientAnswers.createdAt)).limit(LIST);
      return list.map((a) => ({ ...a, createdAt: a.createdAt.toISOString() }));
    });
  }

  private asClient<T>(ctx: PortalContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.portalUserId, role: 'portal', portalSession: ctx.session }, fn);
  }
}
