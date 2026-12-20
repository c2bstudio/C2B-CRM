import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, newId, sql, tags, withTenant, type Db, type Tx } from '@c2b/db';
import { MAX_TAGS, type ApplyTagsInput, type ApplyTagsResult, type CreateTagInput, type CustomEntity, type Tag, type TagColour, type UpdateTagInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { LINK_SQL, LINKS } from './tag-links.js';

/** Live records carrying the tag, for one record type (names spelled out: Drizzle leaves columns unqualified here). */
const uses = (entity: CustomEntity) => {
  const { records, links, recordId } = LINK_SQL[entity];
  return sql<number>`(select count(*)::int from ${sql.identifier(links)} l join ${sql.identifier(records)} r on r.workspace_id = l.workspace_id
    and r.id = l.${sql.identifier(recordId)} and r.deleted_at is null where l.workspace_id = tags.workspace_id and l.tag_id = tags.id)`;
};
const columns = {
  id: tags.id, name: tags.name, colour: tags.colour, createdAt: tags.createdAt, updatedAt: tags.updatedAt,
  contact: uses('contact'), company: uses('company'), lead: uses('lead'),
};
type Row = { id: string; name: string; colour: string; createdAt: Date; updatedAt: Date; contact: number; company: number; lead: number };
const toTag = ({ contact, company, lead, ...r }: Row): Tag => ({
  ...r, colour: r.colour as TagColour, uses: { contact, company, lead }, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
});
const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Tag not found' } });
const nameTaken = () => new ConflictException({ error: { code: 'name_taken', message: 'A tag with this name already exists' } });

/**
 * Tags shared by contacts, companies and leads. Everyone reads them; whoever
 * edits records creates tags and tags records; owners and admins rename,
 * merge and delete tags (migration 0030).
 */
@Injectable()
export class TagsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  /** Every tag, by name: at most MAX_TAGS, so one request fills a picker. */
  async list(ctx: AuthContext): Promise<Tag[]> {
    assertCan(ctx.role, 'contacts.read');
    const found = await this.inTenant(ctx, (tx) => tx.select(columns).from(tags).orderBy(asc(tags.name)));
    return found.map(toTag);
  }

  /**
   * Typing a name that exists (in any case) gives back that tag, so "Enter to
   * create" never makes a duplicate and a retried create returns the same tag.
   */
  async create(ctx: AuthContext, input: CreateTagInput, meta: RequestMeta): Promise<{ tag: Tag; created: boolean }> {
    assertCan(ctx.role, 'contacts.write');
    const id = newId();
    return this.inTenant(ctx, async (tx) => {
      // One create per workspace at a time, so the name check and the count below hold.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('tags:' || app_workspace_id()::text, 0))`);
      const [earlier] = await tx.select(columns).from(tags).where(sql`${tags.name} = ${input.name}::citext`);
      if (earlier) return { tag: toTag(earlier), created: false };
      const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(tags) as [{ n: number }];
      if (n >= MAX_TAGS) throw new ConflictException({ error: { code: 'too_many_tags', message: `A workspace has at most ${MAX_TAGS} tags; merge or delete some first` } });
      try {
        await tx.insert(tags).values({ id, workspaceId: ctx.workspaceId, name: input.name, colour: input.colour ?? 'gray' });
      } catch (err) {
        if (pgCode(err) === '23505') throw nameTaken();
        throw err;
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'tag.created', meta, { type: 'tag', id });
      return { tag: await this.read(tx, id), created: true };
    });
  }

  async update(ctx: AuthContext, id: string, input: UpdateTagInput, meta: RequestMeta): Promise<Tag> {
    assertCan(ctx.role, 'workspace.update');
    return this.inTenant(ctx, async (tx) => {
      const set: Partial<typeof tags.$inferInsert> = {};
      if (input.name !== undefined) set.name = input.name;
      if (input.colour !== undefined) set.colour = input.colour;
      if (!Object.keys(set).length) return this.read(tx, id);
      // The lock creates take, so a rename never races a create to the same name.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('tags:' || app_workspace_id()::text, 0))`);
      try {
        const [row] = await tx.update(tags).set(set).where(eq(tags.id, id)).returning({ id: tags.id });
        if (!row) throw notFound();
      } catch (err) {
        if (pgCode(err) === '23505') throw nameTaken();
        throw err;
      }
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'tag.updated', meta, { type: 'tag', id, diff: { fields: Object.keys(set) } });
      return this.read(tx, id);
    });
  }

  /** Removes the tag from every record; the records keep everything else. */
  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'workspace.update');
    await this.inTenant(ctx, async (tx) => {
      const [row] = await tx.delete(tags).where(eq(tags.id, id)).returning({ id: tags.id });
      if (!row) throw notFound();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'tag.deleted', meta, { type: 'tag', id });
    });
  }

  /** Moves every link of the tag to another, then deletes it. */
  async merge(ctx: AuthContext, rawId: string, rawInto: string, meta: RequestMeta): Promise<Tag> {
    assertCan(ctx.role, 'workspace.update');
    // Postgres reads a UUID in any case; compare them as it does.
    const id = rawId.toLowerCase();
    const into = rawInto.toLowerCase();
    if (id === into) throw new BadRequestException({ error: { code: 'invalid_input', message: 'into: Pick another tag to merge into' } });
    return this.inTenant(ctx, async (tx) => {
      // Row locks hold off new links to either tag (their key checks wait) until the merge commits.
      const found = await tx.select({ id: tags.id }).from(tags).where(inArray(tags.id, [id, into])).orderBy(asc(tags.id)).for('update');
      if (found.length !== 2) throw notFound();
      for (const { links } of Object.values(LINKS)) {
        await tx.execute(sql`insert into ${links} (workspace_id, ${sql.identifier(links.recordId.name)}, tag_id)
          select workspace_id, ${sql.identifier(links.recordId.name)}, ${into}::uuid from ${links} where ${links.tagId} = ${id}
          on conflict do nothing`);
      }
      // Nothing deleted (the role changed meanwhile, say): the copied links roll back with the error.
      const [gone] = await tx.delete(tags).where(eq(tags.id, id)).returning({ id: tags.id });
      if (!gone) throw notFound();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'tag.merged', meta, { type: 'tag', id: into, diff: { from: id } });
      return this.read(tx, into);
    });
  }

  /** Adds and removes tags on live records of one type, all or nothing. */
  async apply(ctx: AuthContext, input: ApplyTagsInput, meta: RequestMeta): Promise<ApplyTagsResult> {
    assertCan(ctx.role, 'contacts.write');
    // Lower case, as Postgres reads a UUID in any case: duplicates and overlaps are then found.
    const lower = (v: string[]) => [...new Set(v.map((x) => x.toLowerCase()))];
    const ids = lower(input.ids);
    const add = lower(input.add);
    const remove = lower(input.remove);
    if (add.some((t) => remove.includes(t))) throw new BadRequestException({ error: { code: 'invalid_input', message: 'A tag cannot be both added and removed' } });
    const { records, links } = LINKS[input.entity];
    return this.inTenant(ctx, async (tx) => {
      const live = await tx.select({ id: records.id }).from(records).where(and(inArray(records.id, ids), isNull(records.deletedAt)));
      if (live.length !== ids.length) throw new NotFoundException({ error: { code: 'not_found', message: 'Some of those records were not found' } });
      if (add.length) {
        const known = await tx.select({ id: tags.id }).from(tags).where(inArray(tags.id, add));
        if (known.length !== add.length) throw new BadRequestException({ error: { code: 'invalid_input', message: 'add: There is no such tag' } });
      }
      // Row security reads the role afresh in each statement, so write access can go mid-request.
      // Each write is checked to have done all it should; any shortfall rolls the whole apply back.
      const lostAccess = () => new ForbiddenException({ error: { code: 'forbidden', message: 'You can no longer change records here' } });
      let added: { tagId: string }[] = [];
      if (add.length) {
        try {
          added = await tx.insert(links).values(ids.flatMap((recordId) => add.map((tagId) => ({ workspaceId: ctx.workspaceId, recordId, tagId }))))
            .onConflictDoNothing().returning({ tagId: links.tagId });
        } catch (err) {
          if (pgCode(err) === '42501') throw lostAccess();
          throw err;
        }
      }
      let removed: { tagId: string }[] = [];
      if (remove.length) {
        const match = and(inArray(links.recordId, ids), inArray(links.tagId, remove));
        // Reading links needs no write role; deleting does, and a demoted caller's delete silently matches nothing.
        const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(links).where(match) as [{ n: number }];
        removed = await tx.delete(links).where(match).returning({ tagId: links.tagId });
        // Fewer: access went, or someone removed some meanwhile. Either way nothing is kept; a retry tells which.
        if (removed.length !== n) throw new ConflictException({ error: { code: 'changed', message: 'Those tags changed while saving, so nothing was changed. Try again' } });
      }
      const role = rows<{ role: string | null }>(await tx.execute(sql`select app_role() as role`))[0]?.role;
      if (role !== 'owner' && role !== 'admin' && role !== 'member') throw lostAccess();
      if (added.length || removed.length) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'tags.applied', meta,
          { type: input.entity, id: ids.length === 1 ? ids[0]! : null, diff: { records: ids.length, add, remove, added: added.length, removed: removed.length } });
      }
      return { added: added.length, removed: removed.length };
    });
  }

  private async read(tx: Tx, id: string): Promise<Tag> {
    const [row] = await tx.select(columns).from(tags).where(eq(tags.id, id));
    if (!row) throw notFound();
    return toTag(row);
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
