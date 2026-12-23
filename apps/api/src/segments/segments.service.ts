import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, campaigns, contacts, desc, eq, isNull, segments, sql, withTenant, type Db, type Tx } from '@c2b/db';
import type { CreateSegmentInput, Segment, SegmentPreview, SegmentRules, UpdateSegmentInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, pgConstraint, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { bodyHash } from '../paging.js';
import { assertCan } from '../permissions.js';
import { segmentWhere } from './segment-where.js';

const MAX_SEGMENTS = 100;
const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Segment not found' } });
const refused = (code: string, message: string) => new ConflictException({ error: { code, message } });
const columns = { id: segments.id, name: segments.name, rules: segments.rules, revision: segments.revision };
const toSegment = (r: { id: string; name: string; rules: unknown; revision: number }): Segment => ({ ...r, rules: r.rules as SegmentRules });
const nameTaken = (err: unknown): never => {
  if (pgCode(err) === '23505' && pgConstraint(err) === 'uq_segments_ws_name') throw refused('name_taken', 'A segment with this name already exists');
  throw err;
};

/** Saved groups of contacts, worked out each time they are used. */
@Injectable()
export class SegmentsService {
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService) {}

  async list(ctx: AuthContext): Promise<Segment[]> {
    assertCan(ctx.role, 'segments.read');
    return this.inTenant(ctx, async (tx) => (await tx.select(columns).from(segments).where(isNull(segments.deletedAt)).orderBy(asc(sql`lower(${segments.name})`)).limit(MAX_SEGMENTS)).map(toSegment));
  }

  /** Who the rules match, saved or not. */
  async preview(ctx: AuthContext, rules: SegmentRules): Promise<SegmentPreview> {
    assertCan(ctx.role, 'contacts.read');
    return this.inTenant(ctx, async (tx) => {
      const where = and(isNull(contacts.deletedAt), await segmentWhere(tx, rules));
      const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(contacts).where(where) as [{ n: number }];
      if (!n) await segmentWhere(tx, rules); // nobody, or a tag deleted just now
      return { count: n, sample: n ? await tx.select({ id: contacts.id, name: contacts.name }).from(contacts).where(where).orderBy(desc(contacts.createdAt), desc(contacts.id)).limit(5) : [] };
    });
  }

  async create(ctx: AuthContext, input: CreateSegmentInput, meta: RequestMeta): Promise<{ segment: Segment; created: boolean }> {
    assertCan(ctx.role, 'segments.write');
    return this.inTenant(ctx, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('segments:' || app_workspace_id()::text, 0))`);
      const hash = bodyHash(input);
      const [had] = await tx.select({ ...columns, deletedAt: segments.deletedAt, hash: segments.createHash }).from(segments).where(eq(segments.id, input.id));
      if (had) {
        if (had.deletedAt || !had.hash || !hash.equals(had.hash)) throw refused('id_taken', 'This id is already used');
        return { segment: toSegment({ id: had.id, name: had.name, rules: had.rules, revision: had.revision }), created: false };
      }
      const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(segments).where(isNull(segments.deletedAt)) as [{ n: number }];
      if (n >= MAX_SEGMENTS) throw refused('limit', `At most ${MAX_SEGMENTS} segments`);
      await segmentWhere(tx, input.rules); // refuses a tag, field or person that is not there
      const [made] = await tx.insert(segments).values({ ...input, workspaceId: ctx.workspaceId, createdBy: ctx.userId, createHash: hash }).onConflictDoNothing({ target: segments.id }).returning(columns).catch(nameTaken);
      if (!made) throw refused('id_taken', 'This id is already used');
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'segment.created', meta, { type: 'segment', id: input.id });
      return { segment: toSegment(made), created: true };
    });
  }

  async update(ctx: AuthContext, id: string, { expectedRevision, ...input }: UpdateSegmentInput, meta: RequestMeta): Promise<Segment> {
    assertCan(ctx.role, 'segments.write');
    return this.inTenant(ctx, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('segments:' || app_workspace_id()::text, 0))`);
      const current = await this.lock(tx, id);
      if (current.revision !== expectedRevision) throw refused('stale', 'Someone else changed this segment. Reload to see it.');
      await segmentWhere(tx, input.rules);
      const [row] = await tx.update(segments).set({ ...input, revision: sql`${segments.revision} + 1` }).where(eq(segments.id, id)).returning(columns).catch(nameTaken);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'segment.updated', meta, { type: 'segment', id, diff: { fields: ['name', 'rules'] } });
      return toSegment(row!);
    });
  }

  async remove(ctx: AuthContext, id: string, expectedRevision: number, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'segments.write');
    await this.inTenant(ctx, async (tx) => {
      if ((await this.lock(tx, id)).revision !== expectedRevision) throw refused('stale', 'Someone else changed this segment. Look at it again first.');
      const [used] = await tx.select({ name: campaigns.name }).from(campaigns).where(and(eq(campaigns.segmentId, id), eq(campaigns.status, 'scheduled'))).limit(1);
      if (used) throw refused('segment_in_use', `The campaign ${used.name} is about to go to this segment. Take it back to a draft first.`);
      await tx.update(segments).set({ deletedAt: new Date() }).where(eq(segments.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'segment.deleted', meta, { type: 'segment', id });
    });
  }

  private async lock(tx: Tx, id: string): Promise<{ revision: number }> {
    const [row] = await tx.select({ revision: segments.revision }).from(segments).where(and(eq(segments.id, id), isNull(segments.deletedAt))).for('update');
    if (!row) throw notFound();
    return row;
  }
  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
