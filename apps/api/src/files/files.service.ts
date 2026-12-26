import { BadRequestException, ConflictException, GoneException, Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { and, desc, downloadLink, eq, files, isNull, or, sql, storageSetup, uploadLink, withTenant, type Db, type StorageSetup, type Tx } from '@c2b/db';
import { fileType, MAX_RECORD_FILES, type CreatedFile, type CreateFileInput, type FileEntity, type FileLink, type FilesQuery, type StoredFile, type UpdateFileInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan, type Action } from '../permissions.js';

/** What one workspace may keep. */
export const WORKSPACE_BYTES = 5 * 1024 ** 3;

const notFound = (what = 'File') => new NotFoundException({ error: { code: 'not_found', message: `${what} not found` } });
const gone = () => new GoneException({ error: { code: 'gone', message: 'That file was deleted' } });
const off = () => new ServiceUnavailableException({ error: { code: 'files_off', message: 'Files are not set up on this server yet' } });
export const notReady = () => new ConflictException({ error: { code: 'not_ready', message: 'This file cannot be opened' } });

const RECORD = {
  contact: { key: 'contactId', table: 'contacts', read: 'contacts.read', write: 'contacts.write' },
  company: { key: 'companyId', table: 'companies', read: 'contacts.read', write: 'contacts.write' },
  lead: { key: 'leadId', table: 'leads', read: 'contacts.read', write: 'contacts.write' },
  project: { key: 'projectId', table: 'projects', read: 'contacts.read', write: 'contacts.write' },
  expense: { key: 'expenseId', table: 'expenses', read: 'expenses.read', write: 'expenses.write' },
} as const satisfies Record<FileEntity, { key: string; table: string; read: Action; write: Action }>;

type Row = typeof files.$inferSelect;
const toFile = (f: Row): StoredFile => ({
  id: f.id, name: f.name ?? '', size: f.sizeBytes, status: f.status, blockedFor: f.blockedFor, clientVisible: f.clientVisible, uploadedBy: f.uploadedBy, createdAt: f.createdAt.toISOString(),
});
const about = (f: Row): { entity: FileEntity; id: string } => {
  const entity = (Object.keys(RECORD) as FileEntity[]).find((e) => f[RECORD[e].key])!;
  return { entity, id: f[RECORD[entity].key]! };
};

/** Files on records. The bytes never pass through here: the browser and the bucket speak through short-lived links. */
@Injectable()
export class FilesService {
  /** Replaced in tests. */
  storage: StorageSetup | null = storageSetup();
  constructor(@Inject(DB) private readonly db: Db, private readonly auth: AuthService) {}

  get on(): boolean {
    return this.storage !== null;
  }

  async list(ctx: AuthContext, q: FilesQuery): Promise<StoredFile[]> {
    assertCan(ctx.role, RECORD[q.entity].read);
    return this.inTenant(ctx, async (tx) => {
      await this.liveRecord(tx, q.entity, q.id);
      // A contact also shows the files of the leads they were, as their notes do. Each lead holds MAX_RECORD_FILES at most.
      const own = eq(files[RECORD[q.entity].key], q.id);
      const of = q.entity === 'contact' ? or(own, sql`${files.leadId} in (select l.id from leads l where l.contact_id = ${q.id} and l.deleted_at is null)`) : own;
      const found = await tx.select().from(files).where(and(of, isNull(files.deletedAt)))
        .orderBy(desc(files.createdAt), desc(files.id)).limit(5 * MAX_RECORD_FILES);
      return found.map(toFile);
    });
  }

  /** Makes room for a file and says where to send it. The same id again gives a new link while the file has not arrived. */
  async create(ctx: AuthContext, input: CreateFileInput, meta: RequestMeta): Promise<{ made: CreatedFile; created: boolean }> {
    const { key, write } = RECORD[input.entity];
    assertCan(ctx.role, write);
    const storage = this.setup();
    const contentType = fileType(input.name)!;
    const answer = (f: Row): CreatedFile => ({
      file: toFile(f), upload: f.status === 'uploading' ? { url: uploadLink(storage, ctx.workspaceId, f.id, f.contentType, f.sizeBytes), contentType: f.contentType } : null,
    });
    return this.inTenant(ctx, async (tx) => {
      // Held, so the record is not deleted while a file is being added to it.
      await tx.execute(sql`select 1 from ${sql.identifier(RECORD[input.entity].table)} r where r.id = ${input.recordId} for share`);
      // Two uploads at once must not both take the last of the space.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('files:' || app_workspace_id()::text, 0))`);
      const [had] = await tx.select().from(files).where(eq(files.id, input.id));
      if (had) {
        if (had.uploadedBy !== ctx.userId || had[key] !== input.recordId) throw this.taken();
        if (had.deletedAt) throw gone();
        if (had.name !== input.name || had.sizeBytes !== input.size) throw this.taken();
        return { made: answer(had), created: false };
      }
      await this.liveRecord(tx, input.entity, input.recordId);
      const [used] = rows<{ bytes: string | number; here: string | number }>(await tx.execute(sql`select coalesce(sum(size_bytes), 0) as bytes,
        count(*) filter (where ${sql.identifier(`${input.entity}_id`)} = ${input.recordId}) as here from files f where workspace_id = ${ctx.workspaceId} and deleted_at is null
          -- Nobody can delete the files of a deleted record, so they take no space.
          and coalesce((select r.deleted_at from contacts r where r.id = f.contact_id), (select r.deleted_at from companies r where r.id = f.company_id), (select r.deleted_at from leads r where r.id = f.lead_id),
            (select r.deleted_at from projects r where r.id = f.project_id), (select r.deleted_at from expenses r where r.id = f.expense_id)) is null`));
      if (Number(used!.here) >= MAX_RECORD_FILES) throw new BadRequestException({ error: { code: 'too_many_files', message: `One record can hold ${MAX_RECORD_FILES} files. Delete some first.` } });
      if (Number(used!.bytes) + input.size > WORKSPACE_BYTES) throw new BadRequestException({ error: { code: 'storage_full', message: 'Your workspace has used all its space for files. Delete some first.' } });
      try {
        // Named columns only: the role may not write the rest, not even as defaults.
        await tx.transaction((sp) => sp.execute(sql`insert into files (id, workspace_id, ${sql.identifier(`${input.entity}_id`)}, name, content_type, size_bytes, uploaded_by)
          values (${input.id}, ${ctx.workspaceId}, ${input.recordId}, ${input.name}, ${contentType}, ${input.size}, ${ctx.userId})`));
      } catch (err) {
        if (pgCode(err) === '23505') throw this.taken(); // an id of another workspace
        throw err;
      }
      const [f] = await tx.select().from(files).where(eq(files.id, input.id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, `${input.entity}.file_added`, meta, { type: input.entity, id: input.recordId });
      return { made: answer(f!), created: true };
    });
  }

  /** The upload is done: the worker may check it. Saying so twice changes nothing. */
  async uploaded(ctx: AuthContext, id: string): Promise<StoredFile> {
    return this.inTenant(ctx, async (tx) => {
      const f = await this.one(tx, ctx, id, 'write');
      await tx.execute(sql`select file_uploaded(${id}::uuid)`);
      return toFile((await tx.select().from(files).where(eq(files.id, f.id)))[0]!);
    });
  }

  async update(ctx: AuthContext, id: string, input: UpdateFileInput, meta: RequestMeta): Promise<StoredFile> {
    assertCan(ctx.role, 'contacts.write');
    return this.inTenant(ctx, async (tx) => {
      // The project before the file, as moving it to another client does: that hides its files, and must not miss one shown at that moment.
      await tx.execute(sql`select 1 from projects p where p.id = (select f.project_id from files f where f.id = ${id}) for share`);
      const f = await this.one(tx, ctx, id, 'write');
      const on = about(f);
      if (on.entity !== 'project') throw new BadRequestException({ error: { code: 'not_shareable', message: 'Only a file on a project can be shown to the client' } });
      if (input.clientVisible) {
        const [p] = rows<{ client: string | null }>(await tx.execute(sql`select contact_id as client from projects where id = ${on.id}`));
        if (p!.client !== (input.clientId?.toLowerCase() ?? null)) throw new ConflictException({ error: { code: 'stale', message: 'This project has another client now. Reload to see who it is before you share.' } });
      }
      if (f.clientVisible === input.clientVisible) return toFile(f);
      const [now] = await tx.update(files).set({ clientVisible: input.clientVisible }).where(eq(files.id, id)).returning();
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, input.clientVisible ? 'project.file_shared' : 'project.file_hidden', meta, { type: 'project', id: on.id, diff: { fields: ['clientVisible'] } });
      return toFile(now!);
    });
  }

  async link(ctx: AuthContext, id: string): Promise<FileLink> {
    const f = await this.inTenant(ctx, (tx) => this.one(tx, ctx, id, 'read'));
    if (f.status !== 'ready') throw notReady();
    return this.open(ctx.workspaceId, f);
  }

  /** A link to a file the caller has shown may be opened. */
  open(workspaceId: string, f: { id: string; name: string | null; contentType: string }): FileLink {
    return { url: downloadLink(this.setup(), workspaceId, f.id, f.name ?? 'file', f.contentType) };
  }

  async remove(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    await this.inTenant(ctx, async (tx) => {
      const f = await this.one(tx, ctx, id, 'write');
      await tx.update(files).set({ name: null, deletedAt: new Date() }).where(eq(files.id, id));
      const on = about(f);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, `${on.entity}.file_deleted`, meta, { type: on.entity, id: on.id });
    });
  }

  private async one(tx: Tx, ctx: AuthContext, id: string, act: 'read' | 'write'): Promise<Row> {
    // Refused before looking, so the answer never tells a viewer whether a file exists.
    if (act === 'write') assertCan(ctx.role, 'contacts.write');
    // Row-level security hides a deleted file from the lock, so it is read apart, to say it is gone.
    if (act === 'write') await tx.select({ id: files.id }).from(files).where(eq(files.id, id)).for('update');
    const [f] = await tx.select().from(files).where(eq(files.id, id));
    if (!f) throw notFound();
    if (f.deletedAt) throw gone();
    const on = about(f);
    assertCan(ctx.role, RECORD[on.entity][act]);
    await this.liveRecord(tx, on.entity, on.id);
    return f;
  }

  private setup(): StorageSetup {
    if (!this.storage) throw off();
    return this.storage;
  }

  private taken(): ConflictException {
    return new ConflictException({ error: { code: 'id_taken', message: 'That file id is already used. Reload and try again.' } });
  }

  private async liveRecord(tx: Tx, entity: FileEntity, id: string): Promise<void> {
    const [live] = rows<{ id: string }>(await tx.execute(sql`select r.id from ${sql.identifier(RECORD[entity].table)} r where r.id = ${id} and r.deleted_at is null`));
    if (!live) throw notFound('Record');
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
