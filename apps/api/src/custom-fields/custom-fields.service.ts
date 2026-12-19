import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { asc, customFields, eq, newId, sql, withTenant, type Db, type Tx } from '@c2b/db';
import type { CreateCustomFieldInput, CustomEntity, CustomField, CustomType, UpdateCustomFieldInput } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';

/** Per entity, archived ones included: enough for any real form, small enough to render. */
const MAX_FIELDS = 50;

const columns = {
  id: customFields.id, entity: customFields.entity, key: customFields.key, label: customFields.label, type: customFields.type,
  options: customFields.options, position: customFields.position, archivedAt: customFields.archivedAt, createdAt: customFields.createdAt,
};
type Row = Pick<typeof customFields.$inferSelect, keyof typeof columns>;
const toField = ({ archivedAt, ...r }: Row): CustomField => ({
  ...r, entity: r.entity as CustomEntity, type: r.type as CustomType, options: r.options as string[],
  archived: archivedAt !== null, createdAt: r.createdAt.toISOString(),
});
const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Field not found' } });
const badOptions = () => new BadRequestException({ error: { code: 'invalid_input', message: 'options: Only a dropdown has options, and it needs at least one' } });

/**
 * A workspace's own fields. Everyone reads them (forms need them); owners and
 * admins manage them. A field is archived, never deleted, so stored values
 * keep their meaning; its key and type never change.
 */
@Injectable()
export class CustomFieldsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  async list(ctx: AuthContext, entity?: CustomEntity): Promise<CustomField[]> {
    assertCan(ctx.role, 'contacts.read');
    const rows = await this.inTenant(ctx, (tx) => tx.select(columns).from(customFields)
      .where(entity ? eq(customFields.entity, entity) : undefined)
      .orderBy(asc(customFields.entity), asc(customFields.position), asc(customFields.createdAt)));
    return rows.map(toField);
  }

  /** A retry with the same id returns the field; the same key twice is a 409. */
  async create(ctx: AuthContext, input: CreateCustomFieldInput, meta: RequestMeta): Promise<{ field: CustomField; created: boolean }> {
    assertCan(ctx.role, 'workspace.update');
    const options = input.options ?? [];
    if ((input.type === 'select') !== (options.length > 0)) throw badOptions();
    const id = input.id ?? newId();
    return this.inTenant(ctx, async (tx) => {
      // One create per workspace at a time, so the count below holds.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('custom_fields:' || app_workspace_id()::text, 0))`);
      const [earlier] = await tx.select(columns).from(customFields).where(eq(customFields.id, id));
      if (earlier) return { field: toField(earlier), created: false };
      const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(customFields).where(eq(customFields.entity, input.entity)) as [{ n: number }];
      if (n >= MAX_FIELDS) throw new ConflictException({ error: { code: 'too_many_fields', message: `At most ${MAX_FIELDS} fields per record type` } });
      try {
        const [row] = await tx.insert(customFields).values({
          id, workspaceId: ctx.workspaceId, entity: input.entity, key: input.key, label: input.label, type: input.type,
          options: [...new Set(options)], position: n,
        }).returning(columns);
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'custom_field.created', meta, { type: 'custom_field', id });
        return { field: toField(row!), created: true };
      } catch (err) {
        if (pgCode(err) === '23505') throw new ConflictException({ error: { code: 'key_taken', message: 'A field with this key already exists' } });
        throw err;
      }
    });
  }

  /** Rename, reorder, change dropdown options, archive or restore. */
  async update(ctx: AuthContext, id: string, input: UpdateCustomFieldInput, meta: RequestMeta): Promise<CustomField> {
    assertCan(ctx.role, 'workspace.update');
    return this.inTenant(ctx, async (tx) => {
      // Waits for record saves checking values against the old definition (see checkCustom).
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('custom_fields:' || app_workspace_id()::text, 0))`);
      const [current] = await tx.select(columns).from(customFields).where(eq(customFields.id, id)).for('update');
      if (!current) throw notFound();
      const set: Partial<typeof customFields.$inferInsert> = {};
      if (input.label !== undefined) set.label = input.label;
      if (input.position !== undefined) set.position = input.position;
      if (input.archived !== undefined && input.archived !== (current.archivedAt !== null)) set.archivedAt = input.archived ? new Date() : null;
      if (input.options !== undefined) {
        // Removing an option leaves values already stored with it; the form shows them until changed.
        if (current.type !== 'select' || !input.options.length) throw badOptions();
        set.options = [...new Set(input.options)];
      }
      if (!Object.keys(set).length) return toField(current);
      const [row] = await tx.update(customFields).set(set).where(eq(customFields.id, id)).returning(columns);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'custom_field.updated', meta,
        { type: 'custom_field', id, diff: { fields: Object.keys(input) } });
      return toField(row!);
    });
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
