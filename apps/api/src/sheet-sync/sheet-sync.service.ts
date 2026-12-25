import { BadGatewayException, Inject, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { and, eq, inArray, isNull, leads, memberships, newId, readText, sheetConnections, sql, withTenant, withoutTenant, type Db, type Tx } from '@c2b/db';
import { newTraceId, runWithTrace } from '@c2b/log';
import { importLeadRow, type LeadStatus, type SheetConnection, type SheetConnectionInput, type SheetSyncResult } from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { openSecret, sealSecret } from '../mfa/totp.js';
import { readRow, type ReadyLead } from '../leads/lead-import.js';

/** How often every connected sheet is read. */
const EVERY_MS = 5 * 60_000;
/** The first background sync after the API starts. */
const FIRST_MS = 20_000;
/** How long the script may take to answer; reading a big sheet is slow. */
const TIMEOUT_MS = 60_000;
/** The largest answer accepted from the script. */
const MAX_ANSWER = 30 * 1024 * 1024;
/** Rows inserted per statement. */
const INSERT_BATCH = 200;
/** Leads read per round of write-back. */
const PUSH_BATCH = 500;
/** Rounds of write-back per sync, so leads changed during it cannot keep it going for ever. */
const PUSH_ROUNDS = 20;
/**
 * The longest request body sent to the script. Code.gs refuses bodies over
 * 20,000 characters before it reads the action; this leaves room to spare.
 */
const MAX_BODY = 18_000;

/** A lead status as the sheet shows it. Anything but New stops the script's follow-up email. */
export const SHEET_STATUS: Record<LeadStatus, string> = {
  new: 'New', contacted: 'Contacted', qualified: 'Qualified', unqualified: 'Unqualified', converted: 'Converted',
};

/** The sheet's column names, as the import reads them. */
const COLUMN: Record<string, string> = {
  utmSource: 'utm_source', utmMedium: 'utm_medium', utmCampaign: 'utm_campaign', utmTerm: 'utm_term',
};

interface Actor { workspaceId: string; actorId: string }
interface ExportedRow { row: number; values: Record<string, unknown> }

/** Throws when the sheet we are syncing is no longer the connected one. */
type Held = (tx: Tx) => Promise<void>;
const notConnected = () => new NotFoundException({ error: { code: 'not_found', message: 'No Google Sheet is connected' } });
const scriptFailed = (message: string) => new BadGatewayException({ error: { code: 'sheet_unreachable', message } });

const toConnection = (c: typeof sheetConnections.$inferSelect, role: string | null): SheetConnection => ({
  url: c.url,
  connectedAt: c.createdAt.toISOString(),
  lastSyncAt: c.lastSyncAt?.toISOString() ?? null,
  lastCreated: c.lastCreated,
  lastError: c.lastError,
  stopped: role !== 'owner' && role !== 'admin',
});

/** A sheet cell as text: dates as ISO times, numbers as typed, empty as nothing. */
function cellText(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined;
  return s?.trim() || undefined;
}

/** Turns one exported row into the import's row shape, keyed by the row's own id. */
export function sheetRow(values: Record<string, unknown>): ReturnType<typeof readRow> {
  const raw: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(values)) raw[COLUMN[k] ?? k] = cellText(v);
  // A sheet column named "custom" is not custom field cells: the sheet has no field mapping.
  const parsed = importLeadRow.safeParse({ ...raw, ref: raw.crmRef, custom: undefined });
  if (!parsed.success) return { reason: parsed.error.issues[0]?.path[0] === 'ref' ? 'The row has no crmRef id yet' : 'The row could not be read' };
  return readRow(parsed.data);
}

interface PendingStatus { id: string; ref: string | null; status: string }

/** Splits status updates into requests whose JSON body, secret included, stays under MAX_BODY characters. */
export function statusChunks<T extends PendingStatus>(pending: T[], secret: string, max = MAX_BODY): T[][] {
  const envelope = JSON.stringify({ action: 'crm.setStatuses', updates: [], secret }).length;
  const chunks: T[][] = [];
  let chunk: T[] = [];
  let size = envelope;
  for (const p of pending) {
    const item = JSON.stringify({ ref: p.ref, status: SHEET_STATUS[p.status as LeadStatus] ?? p.status }).length + 1;
    if (chunk.length && size + item > max) {
      chunks.push(chunk);
      chunk = [];
      size = envelope;
    }
    chunk.push(p);
    size += item;
  }
  if (chunk.length) chunks.push(chunk);
  return chunks;
}

/**
 * Keeps leads in step with the Google Sheet the website fills, through the
 * C2B Apps Script web app: new rows come in as leads (once each, by the row's
 * crmRef id), and status changes made here are written back to the sheet.
 * Every connected workspace is synced every five minutes, as the member who
 * connected it; owners and admins can also sync at once.
 */
@Injectable()
export class SheetSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('SheetSync');
  /** One run per workspace at a time; a second ask waits for the same run. */
  private readonly running = new Map<string, Promise<SheetSyncResult>>();
  private readonly soonTimers = new Map<string, NodeJS.Timeout>();
  private timer?: NodeJS.Timeout;
  private first?: NodeJS.Timeout;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    private readonly auth: AuthService,
  ) {}

  onModuleInit(): void {
    if (this.config.NODE_ENV === 'test') return;
    this.first = setTimeout(() => void this.syncAll(), FIRST_MS);
    this.timer = setInterval(() => void this.syncAll(), EVERY_MS);
    this.first.unref();
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearTimeout(this.first);
    clearInterval(this.timer);
    for (const t of this.soonTimers.values()) clearTimeout(t);
  }

  async get(ctx: AuthContext): Promise<SheetConnection | null> {
    assertCan(ctx.role, 'sheet.manage');
    return this.read(ctx);
  }

  private async read(ctx: AuthContext): Promise<SheetConnection | null> {
    const [c] = await this.inTenant(ctx, (tx) => tx.select({ c: sheetConnections, role: memberships.role }).from(sheetConnections)
      .leftJoin(memberships, and(eq(memberships.workspaceId, sheetConnections.workspaceId), eq(memberships.userId, sheetConnections.connectedBy)))
      .where(eq(sheetConnections.workspaceId, ctx.workspaceId)));
    return c ? toConnection(c.c, c.role) : null;
  }

  /** Checks the script answers with this secret, then saves the connection and syncs. */
  async connect(ctx: AuthContext, input: SheetConnectionInput, meta: RequestMeta): Promise<SheetConnection> {
    assertCan(ctx.role, 'sheet.manage');
    await this.call(input.url, input.secret, { action: 'crm.ping' });
    const sealed = sealSecret(Buffer.from(input.secret), this.config.MFA_ENCRYPTION_KEY);
    await this.inTenant(ctx, async (tx) => {
      await tx.insert(sheetConnections).values({ workspaceId: ctx.workspaceId, url: input.url, secretSealed: sealed, connectedBy: ctx.userId })
        .onConflictDoUpdate({
          target: sheetConnections.workspaceId,
          set: { url: input.url, secretSealed: sealed, connectedBy: ctx.userId, lastError: null },
        });
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'sheet.connected', meta, { type: 'sheet_connection', id: null });
    });
    await this.run({ workspaceId: ctx.workspaceId, actorId: ctx.userId }).catch(() => undefined);
    const saved = await this.read(ctx);
    if (!saved) throw notConnected(); // taken away again meanwhile
    return saved;
  }

  /** Stops syncing. Leads already in stay, and keep their row ids, so connecting again makes no copies. */
  async disconnect(ctx: AuthContext, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'sheet.manage');
    await this.inTenant(ctx, async (tx) => {
      const gone = await tx.delete(sheetConnections).where(eq(sheetConnections.workspaceId, ctx.workspaceId)).returning({ id: sheetConnections.workspaceId });
      if (!gone.length) throw notConnected();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'sheet.disconnected', meta, { type: 'sheet_connection', id: null });
    });
  }

  /** Sync now, for the Sync button. */
  async syncNow(ctx: AuthContext): Promise<SheetSyncResult> {
    assertCan(ctx.role, 'sheet.manage');
    return this.run({ workspaceId: ctx.workspaceId, actorId: ctx.userId });
  }

  /** After a lead's status changes: write it to the sheet in a few seconds, in the background. */
  soon(workspaceId: string): void {
    if (this.config.NODE_ENV === 'test') return;
    clearTimeout(this.soonTimers.get(workspaceId));
    const t = setTimeout(() => {
      this.soonTimers.delete(workspaceId);
      void this.syncAll(workspaceId);
    }, 3_000);
    t.unref();
    this.soonTimers.set(workspaceId, t);
  }

  /** The background sync: every connected workspace (or one), each as the member who connected it. */
  async syncAll(only?: string): Promise<void> {
    await runWithTrace({ requestId: newTraceId(), job: 'sheet.sync' }, async () => {
      let targets: { workspace_id: string; connected_by: string }[];
      try {
        targets = rows(await withoutTenant(this.db, (tx) => tx.execute(sql`select workspace_id, connected_by from sheet_sync_targets()`)));
      } catch (err) {
        this.log.error(`Could not list connected sheets: ${(err as Error).message.split('\n')[0]}`);
        return;
      }
      for (const t of targets) {
        if (only && t.workspace_id !== only) continue;
        await this.run({ workspaceId: t.workspace_id, actorId: t.connected_by }).then(
          (r) => { if (r.created || r.pushed || r.failed.length) this.log.log(`workspace ${t.workspace_id}: ${r.created} new, ${r.pushed} written back, ${r.failed.length} unreadable`); },
          (err) => this.log.warn(`workspace ${t.workspace_id}: ${(err as Error).message}`),
        );
      }
    });
  }

  private run(actor: Actor): Promise<SheetSyncResult> {
    const busy = this.running.get(actor.workspaceId);
    if (busy) return busy;
    const p = this.runOnce(actor).finally(() => this.running.delete(actor.workspaceId));
    this.running.set(actor.workspaceId, p);
    return p;
  }

  private async runOnce(actor: Actor): Promise<SheetSyncResult> {
    const [c] = await this.inTenant(actor, (tx) => tx.select().from(sheetConnections).where(eq(sheetConnections.workspaceId, actor.workspaceId)));
    // Not connected, or the member who connected it is no longer an owner or admin.
    if (!c) throw notConnected();
    const secret = openSecret(c.secretSealed, this.config.MFA_ENCRYPTION_KEY).toString();
    // Sealed anew at every connect, so this is the connection we began with. It can go, or be another one, while we work.
    const same = and(eq(sheetConnections.workspaceId, actor.workspaceId), eq(sheetConnections.secretSealed, c.secretSealed));
    const held: Held = async (tx) => {
      if (!(await tx.select({ id: sheetConnections.workspaceId }).from(sheetConnections).where(same).for('share')).length) throw notConnected();
    };
    try {
      const result = await this.pull(actor, c.url, secret, held);
      result.pushed = await this.push(actor, c.url, secret, held);
      await this.inTenant(actor, (tx) => tx.update(sheetConnections)
        .set({ lastSyncAt: sql`now()`, lastCreated: result.created, lastError: null }).where(same));
      return result;
    } catch (err) {
      if (err instanceof NotFoundException) throw err;
      const message = err instanceof BadGatewayException ? (err.getResponse() as { error: { message: string } }).error.message : 'The sync stopped on an unexpected error';
      await this.inTenant(actor, (tx) => tx.update(sheetConnections).set({ lastSyncAt: sql`now()`, lastError: message.slice(0, 300) }).where(same)).catch(() => undefined);
      if (!(err instanceof BadGatewayException)) this.log.error(`sync failed: ${(err as Error).message.split('\n')[0]}`);
      throw err instanceof BadGatewayException ? err : scriptFailed(message);
    }
  }

  /** Reads every row and makes a lead of each one not seen before. */
  private async pull(actor: Actor, url: string, secret: string, held: Held): Promise<SheetSyncResult> {
    const answer = await this.call(url, secret, { action: 'crm.export' }) as { rows?: unknown };
    if (!Array.isArray(answer.rows)) throw scriptFailed('The sheet answered without rows. Paste the latest Code.gs and deploy a new version.');
    const exported = answer.rows as ExportedRow[];
    const failed: SheetSyncResult['failed'] = [];
    const ready: ReadyLead[] = [];
    for (const r of exported) {
      const read = r && typeof r.values === 'object' && r.values ? sheetRow(r.values) : { reason: 'The row could not be read' };
      if ('reason' in read) failed.push({ row: Number(r?.row) || 0, reason: read.reason });
      else ready.push(read);
    }
    let created = 0;
    if (ready.length) {
      created = await this.inTenant(actor, async (tx) => {
        let made = 0;
        for (let i = 0; i < ready.length; i += INSERT_BATCH) {
          const batch = ready.slice(i, i + INSERT_BATCH);
          const ids = await tx.insert(leads).values(batch.map((r) => ({
            id: newId(), workspaceId: actor.workspaceId, sheetRef: r.ref, sheetStatus: r.status,
            name: r.name, email: r.email, phone: r.phone, companyName: r.companyName, source: r.source ?? 'Website',
            status: r.status, score: r.score, utm: r.utm, details: r.details,
            ...(r.createdAt ? { createdAt: r.createdAt } : {}),
          }))).onConflictDoNothing({ target: [leads.workspaceId, leads.sheetRef], where: sql`sheet_ref is not null` }).returning({ id: leads.id });
          made += ids.length;
        }
        if (made) await this.auth.audit(tx, actor.workspaceId, actor.actorId, 'leads.synced', {}, { type: 'lead', id: null, diff: { created: made } });
        await held(tx); // last: whoever hands the workspace over locks that first
        return made;
      });
    }
    return { rows: exported.length, created, pushed: 0, failed };
  }

  /**
   * Writes back the status of every lead whose status the sheet does not have
   * yet, in requests small enough for the script. Each lead is marked with
   * the status that was sent, not its status now: one changed again while
   * the request was out stays pending and goes in the next round.
   */
  private async push(actor: Actor, url: string, secret: string, held: Held): Promise<number> {
    let pushed = 0;
    for (let round = 0; round < PUSH_ROUNDS; round++) {
      const pending = await this.inTenant(actor, (tx) => tx.select({ id: leads.id, ref: leads.sheetRef, status: leads.status }).from(leads)
        .where(and(sql`${leads.sheetRef} is not null`, isNull(leads.deletedAt), sql`${leads.sheetStatus} is distinct from ${leads.status}`))
        .limit(PUSH_BATCH));
      if (!pending.length) return pushed;
      for (const chunk of statusChunks(pending, secret)) {
        await this.inTenant(actor, held);
        await this.call(url, secret, { action: 'crm.setStatuses', updates: chunk.map((p) => ({ ref: p.ref, status: SHEET_STATUS[p.status as LeadStatus] ?? p.status })) });
        // Only the chunks the script took are marked. A row deleted from the sheet is marked too, so it is not sent again and again.
        await this.inTenant(actor, async (tx) => {
          for (const status of new Set(chunk.map((p) => p.status))) {
            await tx.update(leads).set({ sheetStatus: status })
              .where(inArray(leads.id, chunk.filter((p) => p.status === status).map((p) => p.id)));
          }
          await held(tx);
        });
        pushed += chunk.length;
      }
    }
    return pushed;
  }

  /** One call to the Apps Script web app. The secret goes in the body, never the address. */
  private async call(url: string, secret: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      // Apps Script answers a POST with a redirect to the result, which fetch follows as a GET.
      res = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'follow',
        body: JSON.stringify({ ...body, secret }), signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw scriptFailed((err as Error).name === 'TimeoutError' ? 'The sheet took too long to answer' : 'Could not reach the Apps Script web app');
    }
    const text = await readText(res, MAX_ANSWER).catch((err: Error) => {
      throw scriptFailed(err.name === 'TimeoutError' ? 'The sheet took too long to answer' : 'The sheet sent too much data at once, or stopped half way');
    });
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      throw scriptFailed(res.status === 404
        ? 'That Web app URL was not found. Copy it again from Deploy › Manage deployments.'
        : 'The script did not answer with data. Check it is deployed as a Web app that Anyone can open.');
    }
    const a = answer as { ok?: unknown; error?: unknown };
    if (a?.ok !== true) {
      throw scriptFailed(a?.error === 'Unauthorized'
        ? 'The script refused the secret. Check CRM_SYNC_SECRET in its Script Properties, and that the latest Code.gs is deployed.'
        : `The script answered: ${String(a?.error ?? 'an error').slice(0, 200)}`);
    }
    return a as Record<string, unknown>;
  }

  private inTenant<T>(actor: Actor | AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const actorId = 'actorId' in actor ? actor.actorId : actor.userId;
    return withTenant(this.db, { workspaceId: actor.workspaceId, actorId }, fn);
  }
}
