import { ConflictException, ForbiddenException, GoneException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, isNull, notes, sql, withTenant, type Db, type SQL, type Tx } from '@c2b/db';
import type { CreateNoteInput, CustomEntity, Note, TimelineItem, TimelineKind, TimelinePage, TimelineQuery, UpdateNoteInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { decodeCursor, encodeCursor } from '../paging.js';
import { LINK_SQL } from '../tags/tag-links.js';

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Note not found' } });
const recordNotFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Record not found' } });
const gone = () => new GoneException({ error: { code: 'gone', message: 'That note was deleted' } });
const notYours = () => new ForbiddenException({ error: { code: 'forbidden', message: 'Only the person who wrote it can change or delete it' } });

type NoteRow = typeof notes.$inferSelect;
const toNote = (n: NoteRow): Note => ({
  id: n.id, ...(n.contactId ? { entity: 'contact' as const, recordId: n.contactId } : n.companyId ? { entity: 'company' as const, recordId: n.companyId } : { entity: 'lead' as const, recordId: n.leadId! }),
  kind: n.kind, body: n.body ?? '', authorId: n.authorId,
  occurredAt: n.occurredAt.toISOString(), createdAt: n.createdAt.toISOString(), updatedAt: n.updatedAt.toISOString(),
});

/** The column that ties a note or activity to each kind of record. */
const RECORD_COLUMN = { contact: 'contact_id', company: 'company_id', lead: 'lead_id' } as const;
const RECORD_KEY = { contact: 'contactId', company: 'companyId', lead: 'leadId' } as const;

/**
 * The record's own entries, and for a contact also those of the leads, quotes,
 * invoices and projects linked to it now, so a record moved to this contact
 * brings its history along. Table names are written out: Drizzle leaves columns
 * unqualified inside subqueries.
 */
function scope(alias: 'a' | 'n', entity: CustomEntity, id: string): SQL {
  const own = sql`${sql.identifier(alias)}.${sql.identifier(RECORD_COLUMN[entity])} = ${id}`;
  if (entity !== 'contact') return own;
  const leadsOf = sql`${sql.identifier(alias)}.lead_id in (select x.id from leads x where x.contact_id = ${id})`;
  if (alias === 'n') return sql`(${own} or ${leadsOf})`;
  return sql`(${own} or ${leadsOf}
    or (a.subject_type = 'quote' and a.subject_id in (select x.id from quotes x where x.contact_id = ${id}))
    or (a.subject_type = 'contract' and a.subject_id in (select x.id from contracts x where x.contact_id = ${id}))
    or (a.subject_type = 'invoice' and a.subject_id in (select x.id from invoices x where x.contact_id = ${id}))
    or (a.subject_type = 'project' and a.subject_id in (select x.id from projects x where x.contact_id = ${id})))`;
}

interface Row { id: string; kind: TimelineKind; at: Date | string; actor_id: string | null; body: string | null; action: string | null;
  subject_type: string | null; subject_id: string | null; diff: unknown; edited: boolean }

/** Notes and logged calls on contacts, companies and leads, and the timeline that shows them with each record's history. */
@Injectable()
export class NotesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  /** A record's notes, calls and changes, newest first, a page at a time. */
  async timeline(ctx: AuthContext, q: TimelineQuery): Promise<TimelinePage> {
    assertCan(ctx.role, 'contacts.read');
    const kinds = new Set<TimelineKind>(q.kinds?.length ? (q.kinds as TimelineKind[]) : ['note', 'call', 'change']);
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    return this.inTenant(ctx, async (tx) => {
      await this.liveRecord(tx, q.entity, q.id);
      const parts: SQL[] = [];
      const noteKinds = (['note', 'call'] as const).filter((k) => kinds.has(k));
      if (noteKinds.length) {
        parts.push(sql`select n.id, n.kind, n.occurred_at as at, n.author_id as actor_id, n.body, null::text as action,
          null::text as subject_type, null::uuid as subject_id, null::jsonb as diff, n.updated_at > n.created_at as edited
          from notes n where n.deleted_at is null and ${scope('n', q.entity, q.id)} and n.kind in (${sql.join(noteKinds.map((k) => sql`${k}`), sql`, `)})`);
      }
      if (kinds.has('change')) {
        parts.push(sql`select a.id, 'change' as kind, a.occurred_at as at, a.actor_id, null::text as body, a.action,
          a.subject_type, a.subject_id, a.fields as diff, false as edited
          from activities a where ${scope('a', q.entity, q.id)}`);
      }
      // The cursor carries the time to the microsecond (as the other lists do), so paging never skips or repeats an entry.
      const found = rows<Row & { at_text: string }>(await tx.execute(sql`select t.*, to_char(t.at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' as at_text
        from (${sql.join(parts, sql` union all `)}) t ${after ? sql`where (t.at, t.id) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : sql``}
        order by t.at desc, t.id desc limit ${q.limit + 1}`));
      const page = found.slice(0, q.limit);
      const items = page.map((r): TimelineItem => {
        const at = new Date(r.at).toISOString();
        if (r.kind !== 'change') return { id: r.id, kind: r.kind, at, actorId: r.actor_id, body: r.body ?? '', mine: r.actor_id === ctx.userId, edited: r.edited };
        const fields = r.diff;
        return {
          id: r.id, kind: 'change', at, actorId: r.actor_id, action: r.action ?? '', subject: { type: r.subject_type ?? q.entity, id: r.subject_id },
          // Only the names of fields an edit touched; values are never kept.
          ...(Array.isArray(fields) && fields.every((f) => typeof f === 'string') && { fields: fields as string[] }),
        };
      });
      const last = page.at(-1);
      return { items, nextCursor: found.length > q.limit && last ? encodeCursor(last.at_text, last.id) : null };
    });
  }

  /** Adds a note or call; a retry with the same id returns the note already added (created false). */
  async create(ctx: AuthContext, input: CreateNoteInput, meta: RequestMeta): Promise<{ note: Note; created: boolean }> {
    assertCan(ctx.role, 'contacts.write');
    return this.inTenant(ctx, async (tx) => {
      await this.liveRecord(tx, input.entity, input.recordId);
      try {
        const [made] = await tx.transaction((sp) => sp.insert(notes).values({
          id: input.id, workspaceId: ctx.workspaceId, [RECORD_KEY[input.entity]]: input.recordId, kind: input.kind, body: input.body,
          authorId: ctx.userId, ...(input.occurredAt && { occurredAt: new Date(input.occurredAt) }),
        }).returning());
        // The text stays out of the audit log; the timeline shows the note itself.
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'note.created', meta, { type: 'note', id: input.id, diff: { entity: input.entity, recordId: input.recordId, kind: input.kind } });
        return { note: toNote(made!), created: true };
      } catch (err) {
        if (pgCode(err) !== '23505') throw err;
        const [had] = await tx.select().from(notes).where(eq(notes.id, input.id));
        // A late retry of an add whose note was deleted since must not bring it back.
        if (had?.deletedAt && had.authorId === ctx.userId) throw gone();
        const same = had && had.authorId === ctx.userId && had[RECORD_KEY[input.entity]] === input.recordId
          && had.kind === input.kind && had.body === input.body;
        if (!same) throw new ConflictException({ error: { code: 'id_taken', message: 'That note id is already used. Reload and try again.' } });
        return { note: toNote(had), created: false };
      }
    });
  }

  async update(ctx: AuthContext, id: string, input: UpdateNoteInput, meta: RequestMeta): Promise<Note> {
    assertCan(ctx.role, 'contacts.write');
    return this.inTenant(ctx, async (tx) => {
      const [changed] = await tx.update(notes).set({
        ...(input.kind && { kind: input.kind }), ...(input.body && { body: input.body }),
        ...(input.occurredAt && { occurredAt: new Date(input.occurredAt) }),
      }).where(and(eq(notes.id, id), eq(notes.authorId, ctx.userId), isNull(notes.deletedAt))).returning();
      if (!changed) throw await this.whyNot(tx, id, ctx.userId);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'note.updated', meta, { type: 'note', id, diff: { fields: Object.keys(input) } });
      return toNote(changed);
    });
  }

  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    assertCan(ctx.role, 'contacts.write');
    await this.inTenant(ctx, async (tx) => {
      // The id stays taken with the text cleared, so a late retry of an earlier request cannot revive it.
      const [cleared] = await tx.update(notes).set({ body: null, deletedAt: new Date() })
        .where(and(eq(notes.id, id), eq(notes.authorId, ctx.userId), isNull(notes.deletedAt))).returning({ id: notes.id });
      if (!cleared) throw await this.whyNot(tx, id, ctx.userId);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'note.deleted', meta, { type: 'note', id });
    });
  }

  /** Someone else's note is 403; a deleted one 410; one not there (or in another workspace) 404. */
  private async whyNot(tx: Tx, id: string, me: string): Promise<Error> {
    const [there] = await tx.select({ authorId: notes.authorId, deletedAt: notes.deletedAt }).from(notes).where(eq(notes.id, id));
    if (!there) return notFound();
    return there.authorId !== me ? notYours() : there.deletedAt ? gone() : notFound();
  }

  private async liveRecord(tx: Tx, entity: CustomEntity, id: string): Promise<void> {
    const table = sql.identifier(LINK_SQL[entity].records);
    const [live] = rows<{ id: string }>(await tx.execute(sql`select r.id from ${table} r where r.id = ${id} and r.deleted_at is null`));
    if (!live) throw recordNotFound();
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
