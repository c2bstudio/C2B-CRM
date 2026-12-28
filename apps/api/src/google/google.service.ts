import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  and, credentialsKey, eq, googleAccounts, googleBusy, googleConsentUrl, googleExchange, googleOwner, GoogleRefused, googleSetup, newId, sealCredential, sql, withoutTenant, withTenant, type Db, type Tx,
} from '@c2b/db';
import type { FinishGoogleInput, GoogleConnection, StartGoogleInput, UpdateGoogleInput } from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { mac, sameMac } from '../forms/opened.js';
import { assertCan } from '../permissions.js';
import { callsOut, callsOver } from '../public-api/calls-out.js';

const STATE_MS = 10 * 60_000;

/** Connects a person's own Google account, and reads its busy times for their booking pages. */
@Injectable()
export class GoogleService {
  private readonly setup = googleSetup();
  private readonly key = credentialsKey();
  private readonly log = new Logger('google');
  constructor(@Inject(DB) private readonly db: Db, @Inject(CONFIG) private readonly config: Config, private readonly auth: AuthService) {}

  get on(): boolean {
    return this.setup !== null && this.key !== null;
  }
  private ready() {
    if (!this.setup || !this.key) throw new ConflictException({ error: { code: 'google_off', message: 'Google is not set up on this server yet.' } });
    return { setup: this.setup, key: this.key };
  }
  /** One address for every workspace, as Google wants it registered. */
  private get redirect(): string {
    return `${this.config.WEB_ORIGIN}/settings/google`;
  }

  async mine(ctx: AuthContext): Promise<{ account: GoogleConnection | null }> {
    assertCan(ctx.role, 'google.connect');
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, async (tx) => {
      const [a] = await tx.select({
        email: googleAccounts.email, broken: googleAccounts.broken, createdAt: googleAccounts.createdAt, calendar: googleAccounts.calendar, mail: googleAccounts.mail, mailAll: googleAccounts.mailAll,
        mailAt: googleAccounts.mailAt, mailPage: googleAccounts.mailPage,
      }).from(googleAccounts);
      if (!a) return { account: null };
      const { createdAt, mailAt, mailPage, ...rest } = a;
      return { account: { ...rest, connectedAt: createdAt.toISOString(), mailAt: a.mail ? mailAt?.toISOString() ?? null : null, reading: a.mail && !a.broken && (!mailAt || mailPage !== null) } };
    });
  }

  /** Where to send the person. The state names this session, so nobody can finish it in another one. */
  async start(ctx: AuthContext, uses: StartGoogleInput): Promise<{ url: string }> {
    assertCan(ctx.role, 'google.connect');
    const { setup } = this.ready();
    const part = `${Date.now()}.${uses.calendar ? 'c' : ''}${uses.mail ? 'm' : ''}.${randomBytes(16).toString('base64url')}`;
    const state = `${part}.${this.sign(ctx, part)}`;
    return { url: googleConsentUrl(setup, this.redirect, state, this.verifier(state), (['calendar', 'mail'] as const).filter((u) => uses[u])) };
  }

  async finish(ctx: AuthContext, { code, state }: FinishGoogleInput, meta: RequestMeta): Promise<{ account: GoogleConnection | null }> {
    assertCan(ctx.role, 'google.connect');
    const { setup, key } = this.ready();
    const [at, uses, nonce, signed] = state.split('.');
    if (!at || !uses || !nonce || !signed || !sameMac(mac(this.config.SESSION_SECRET, this.stateText(ctx, `${at}.${uses}.${nonce}`)), signed) || Date.now() - Number(at) > STATE_MS)
      throw new BadRequestException({ error: { code: 'google_stale', message: 'That took too long, or was started somewhere else. Connect again.' } });
    const grant = await googleExchange(setup, code, this.verifier(state), this.redirect).catch(() => {
      throw new ServiceUnavailableException({ error: { code: 'google_down', message: 'Google is not answering. Try again in a minute.' } });
    });
    if (!grant) throw new BadRequestException({ error: { code: 'google_refused', message: 'Google did not accept this. Connect again.' } });
    const calendar = uses.includes('c');
    const mail = uses.includes('m');
    // Dropped, not revoked: Google would end everything this person allowed us, in their other workspaces too.
    if ((calendar && !grant.allowed.includes('calendar')) || (mail && !grant.allowed.includes('mail')))
      throw new BadRequestException({ error: { code: 'google_scopes', message: 'Tick every box on Google’s page: each is needed for what you picked.' } });
    const calls = await withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, async (tx) => {
      await this.hold(tx, ctx);
      const [had] = await tx.select({ id: googleAccounts.id, email: googleAccounts.email, mail: googleAccounts.mail }).from(googleAccounts).for('update');
      // The same account keeps its place, and with it what is linked to it.
      if (had && had.email.toLowerCase() === grant.email.toLowerCase()) {
        await tx.update(googleAccounts).set({
          refreshToken: sealCredential(key, googleOwner(had.id), grant.refreshToken), broken: false, calendar, mail, mailNextAt: new Date(),
          // Off for a while: what came in meanwhile is fetched too.
          ...(mail && !had.mail && { mailHistory: null, mailPage: null }),
        }).where(eq(googleAccounts.id, had.id));
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'google.connected', meta, { type: 'google_account', id: had.id, diff: { fields: ['refreshToken', 'calendar', 'mail'] } });
        return callsOut(tx);
      }
      if (had) await tx.delete(googleAccounts).where(eq(googleAccounts.id, had.id));
      const id = newId();
      // In plain SQL: only these columns may be set.
      await tx.execute(sql`insert into google_accounts (id, workspace_id, user_id, email, refresh_token, calendar, mail) values (${id}, ${ctx.workspaceId}, ${ctx.userId}, ${grant.email}, ${sealCredential(key, googleOwner(id), grant.refreshToken)}, ${calendar}, ${mail})`);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'google.connected', meta, { type: 'google_account', id });
      return callsOut(tx);
    });
    await callsOver(this.db, ctx, calls);
    return this.mine(ctx);
  }

  async update(ctx: AuthContext, input: UpdateGoogleInput, meta: RequestMeta): Promise<{ account: GoogleConnection | null }> {
    assertCan(ctx.role, 'google.connect');
    const calls = await withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, async (tx) => {
      const [had] = await tx.select({ id: googleAccounts.id, calendar: googleAccounts.calendar, mail: googleAccounts.mail, mailAll: googleAccounts.mailAll }).from(googleAccounts).for('update');
      if (!had) throw new NotFoundException({ error: { code: 'not_found', message: 'Google is not connected' } });
      if (!(input.calendar ?? had.calendar) && !(input.mail ?? had.mail)) throw new BadRequestException({ error: { code: 'nothing_left', message: 'Disconnect Google instead' } });
      await tx.update(googleAccounts).set({
        ...input,
        // Mail with people it left out before is looked for again.
        ...(input.mailAll && !had.mailAll && { mailHistory: null, mailPage: null, mailNextAt: new Date() }),
      }).where(eq(googleAccounts.id, had.id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'google.updated', meta, { type: 'google_account', id: had.id, diff: { fields: Object.keys(input) } });
      return callsOut(tx);
    });
    await callsOver(this.db, ctx, calls);
    return this.mine(ctx);
  }

  async disconnect(ctx: AuthContext, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'google.connect');
    const calls = await withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, async (tx) => {
      await this.hold(tx, ctx);
      const gone = await tx.delete(googleAccounts).where(and(eq(googleAccounts.workspaceId, ctx.workspaceId), eq(googleAccounts.userId, ctx.userId))).returning({ id: googleAccounts.id });
      if (gone.length) await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'google.disconnected', meta, { type: 'google_account', id: gone[0]!.id });
      return callsOut(tx);
    });
    // What was being asked of Google at that moment, so "disconnected" means it is over.
    await callsOver(this.db, ctx, calls);
  }

  /** Reads the calendar behind a page again when what we know is older than this. A failure is not the visitor's: old knowledge counts for a while, then there are no times. */
  async refreshBusy(pageId: string, seconds: number): Promise<void> {
    if (!this.setup || !this.key) return;
    const [due] = await withoutTenant(this.db, async (tx) => rows<{ id: string; refresh_token: Uint8Array; until: string | Date; claim: string }>(await tx.execute(sql`select * from calendar_due(${pageId}::uuid, ${seconds})`)));
    if (!due) return;
    try {
      const still = async () => rows<{ ok: boolean }>(await withoutTenant(this.db, (tx) => tx.execute(sql`select calendar_due_still(${due.id}::uuid, ${due.claim}) as ok`)))[0]!.ok;
      const busy = await googleBusy(this.setup, this.key, { ...due, still }, new Date(due.until));
      await withoutTenant(this.db, (tx) => tx.execute(sql`select calendar_read(${due.id}::uuid, ${due.claim}, ${new Date(due.until).toISOString()}::timestamptz, ${JSON.stringify(busy)}::jsonb)`));
    } catch (err) {
      if (err instanceof GoogleRefused) await withoutTenant(this.db, (tx) => tx.execute(sql`select google_refused(${due.id}::uuid, ${due.refresh_token})`));
      await withoutTenant(this.db, (tx) => tx.execute(sql`select calendar_read(${due.id}::uuid, ${due.claim}, ${new Date(due.until).toISOString()}::timestamptz, null)`)).catch(() => {}); // its note ends by itself
      this.log.warn(`calendar not read: ${err instanceof Error ? err.message.split('\n')[0] : 'unknown'}`);
    }
  }

  /** The person, then their diary: nobody books them while their calendar comes or goes, or one of the two would not hear of the other. The locks booking takes, in its order. */
  private async hold(tx: Tx, ctx: AuthContext): Promise<void> {
    await tx.execute(sql`select member_lock(${ctx.userId}::uuid)`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('booking:' || app_workspace_id()::text || ${ctx.userId}, 0))`);
  }

  private stateText(ctx: AuthContext, part: string): string {
    return `google.${ctx.sessionId}.${ctx.workspaceId}.${ctx.userId}.${part}`;
  }
  private sign(ctx: AuthContext, part: string): string {
    return mac(this.config.SESSION_SECRET, this.stateText(ctx, part)).toString('base64url');
  }
  /** Worked out from the state again when the code comes back, so nothing waits in between. */
  private verifier(state: string): string {
    return mac(this.config.SESSION_SECRET, `google-pkce.${state}`).toString('base64url');
  }
}
