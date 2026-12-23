import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, customFields, desc, eq, forms, isNull, newId, sql, withTenant, withoutTenant, type Db, type Tx } from '@c2b/db';
import {
  FORM_TARGETS, intakeLeadInput, isFormTarget,
  type CreateFormInput, type CustomValue, type Form, type FormField, type FormReceipt, type PublicForm, type PublicFormField, type SubmitFormInput, type UpdateFormInput,
} from '@c2b/schemas';
import { CONFIG, DB } from '../tokens.js';
import type { Config } from '../config.js';
import { AuthService, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { limitForm, limitFormRead, limitFormSend } from '../auth/rate-limit.js';
import { isDay, type FieldDef } from '../custom-fields/custom-values.js';
import { leadParts } from '../intake/intake.service.js';
import { assertCan } from '../permissions.js';

/** Archived ones included. */
const MAX_FORMS = 100;
/** Nobody reads and fills in a form faster than this. */
const MIN_FILL_MS = 2000;
const STARTER: FormField[] = [
  { target: 'name', label: 'Your name', required: true },
  { target: 'email', label: 'Email', required: true },
  { target: 'phone', label: 'Phone', required: false },
  { target: 'message', label: 'How can we help?', required: false },
];

const notFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Form not found' } });
const closed = () => new NotFoundException({ error: { code: 'form_closed', message: 'This form is closed.' } });
const badAnswer = (field: string, message: string) => new BadRequestException({ error: { code: 'invalid_answer', message, field } });

const columns = {
  id: forms.id, name: forms.name, fields: forms.fields, buttonLabel: forms.buttonLabel, thankYou: forms.thankYou, redirectUrl: forms.redirectUrl,
  revision: forms.revision, archivedAt: forms.archivedAt, createdAt: forms.createdAt,
};
/** Counted through uq_leads_ws_form_ref; deleted leads are left out. */
const counts = {
  submissions: sql<number>`(select count(*)::int from leads l where l.workspace_id = "forms"."workspace_id" and l.form_id = "forms"."id" and l.deleted_at is null)`,
  lastSubmissionAt: sql<string | Date | null>`(select max(l.created_at) from leads l where l.workspace_id = "forms"."workspace_id" and l.form_id = "forms"."id" and l.deleted_at is null)`,
};
type Row = Pick<typeof forms.$inferSelect, keyof typeof columns> & { submissions: number; lastSubmissionAt: string | Date | null };
const toForm = ({ archivedAt, ...r }: Row): Form => ({
  ...r, fields: r.fields as FormField[], archived: archivedAt !== null, createdAt: r.createdAt.toISOString(),
  lastSubmissionAt: r.lastSubmissionAt && new Date(r.lastSubmissionAt).toISOString(),
});

interface Stored { id: string; name: string; businessName: string; fields: FormField[]; buttonLabel: string; thankYou: string; redirectUrl: string | null; custom: FieldDef[] }

/** The form's fields as asked today: one whose custom field was archived meanwhile is left out. */
function asked(form: Stored): PublicFormField[] {
  const custom = new Map(form.custom.map((c) => [`custom:${c.key}`, c]));
  return form.fields.flatMap(({ target, label, required, options }): PublicFormField[] => {
    if (isFormTarget(target)) {
      const t = FORM_TARGETS[target];
      return [{ target, label, required, max: t.max, type: options ? 'select' : t.type, options: options ?? [] }];
    }
    const c = custom.get(target);
    return c ? [{ target, label, required, max: 1000, type: c.type as PublicFormField['type'], options: c.options }] : [];
  });
}

/** Stands for the questions as shown, so a send after they changed is noticed. */
const version = (fields: PublicFormField[]): string => createHash('sha256').update(JSON.stringify(fields)).digest('base64url');

/** Text without control characters, which Postgres or a screen could choke on. */
const clean = (v: string) => v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\p{Cs}/gu, '').trim();

/** One answer as a custom field stores it. */
function customValue(f: PublicFormField, v: string): CustomValue {
  switch (f.type) {
    case 'number': {
      const n = Number(v);
      if (!/^-?\d{1,15}(\.\d{1,10})?$/.test(v) || !Number.isFinite(n)) throw badAnswer(f.target, `${f.label}: enter a number`);
      return n;
    }
    case 'checkbox': return v === 'true';
    case 'date':
      if (!isDay(v)) throw badAnswer(f.target, `${f.label}: enter a date`);
      return v;
    default: return Array.from(v).slice(0, f.max).join('');
  }
}

/** Forms a workspace puts on its websites, and what visitors send through them. */
@Injectable()
export class FormsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
    private readonly auth: AuthService,
  ) {}

  /** Open forms first, newest first. */
  async list(ctx: AuthContext): Promise<Form[]> {
    assertCan(ctx.role, 'forms.read');
    return this.inTenant(ctx, async (tx) => (await tx.select({ ...columns, ...counts }).from(forms)
      .orderBy(sql`${forms.archivedAt} is not null`, desc(forms.createdAt), desc(forms.id)).limit(MAX_FORMS)).map(toForm));
  }

  async get(ctx: AuthContext, id: string): Promise<Form> {
    assertCan(ctx.role, 'forms.read');
    return this.inTenant(ctx, (tx) => this.read(tx, id));
  }

  /** Starts with the usual questions. A retry with the same id and name returns the form. */
  async create(ctx: AuthContext, input: CreateFormInput, meta: RequestMeta): Promise<{ form: Form; created: boolean }> {
    assertCan(ctx.role, 'forms.manage');
    const id = input.id ?? newId();
    return this.inTenant(ctx, async (tx) => {
      // One create per workspace at a time, so the cap holds.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('forms:' || app_workspace_id()::text, 0))`);
      const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(forms) as [{ n: number }];
      const [made] = n >= MAX_FORMS ? [] : await tx.insert(forms)
        .values({ id, workspaceId: ctx.workspaceId, name: input.name, fields: STARTER, createdBy: ctx.userId }).onConflictDoNothing().returning({ id: forms.id });
      if (made) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'form.created', meta, { type: 'form', id });
        return { form: await this.read(tx, id), created: true };
      }
      const [earlier] = await tx.select({ name: forms.name }).from(forms).where(eq(forms.id, id));
      if (earlier?.name === input.name) return { form: await this.read(tx, id), created: false };
      if (!earlier && n >= MAX_FORMS) throw new ConflictException({ error: { code: 'too_many_forms', message: `At most ${MAX_FORMS} forms` } });
      throw new ConflictException({ error: { code: 'id_taken', message: 'This id is already used' } });
    });
  }

  async update(ctx: AuthContext, id: string, { expectedRevision, archived, ...input }: UpdateFormInput, meta: RequestMeta): Promise<Form> {
    assertCan(ctx.role, 'forms.manage');
    return this.inTenant(ctx, async (tx) => {
      const [current] = await tx.select({ revision: forms.revision, fields: forms.fields, archivedAt: forms.archivedAt }).from(forms).where(eq(forms.id, id)).for('update');
      if (!current) throw notFound();
      if (current.revision !== expectedRevision) throw new ConflictException({ error: { code: 'stale', message: 'Someone else changed this form. Reload to see it.' } });
      if (input.fields) await this.checkFields(tx, input.fields, current.fields as FormField[]);
      const set = {
        ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
        ...(archived !== undefined && archived !== (current.archivedAt !== null) && { archivedAt: archived ? new Date() : null }),
      };
      if (!Object.keys(set).length) return this.read(tx, id);
      await tx.update(forms).set({ ...set, revision: sql`${forms.revision} + 1` }).where(eq(forms.id, id));
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'form.updated', meta, { type: 'form', id, diff: { fields: Object.keys(set) } });
      return this.read(tx, id);
    });
  }

  /** What the visitor's page shows. */
  async open(id: string, ip: string): Promise<PublicForm> {
    await limitFormRead(ip);
    const form = await this.stored(id);
    const fields = asked(form);
    return { id: form.id, name: form.name, businessName: form.businessName, buttonLabel: form.buttonLabel, fields, started: this.sign(`${id.toLowerCase()}.${version(fields)}`, Date.now()) };
  }

  /** Makes a lead from the answers, as website intake does. */
  async submit(id: string, input: SubmitFormInput, meta: RequestMeta): Promise<FormReceipt> {
    await limitFormSend(meta.ip ?? 'unknown');
    const form = await this.stored(id);
    const fields = asked(form);
    const startedAt = this.startedAt(`${id.toLowerCase()}.${version(fields)}`, input.started);
    if (startedAt === null) {
      const [had] = await withoutTenant(this.db, async (tx) => rows<{ sent: boolean }>(await tx.execute(sql`select form_sent(${id}::uuid, ${input.id}::uuid) as sent`)));
      if (had?.sent) return { thankYou: form.thankYou, redirectUrl: form.redirectUrl };
      throw new BadRequestException({ error: { code: 'form_stale', message: 'This form changed since you opened it. Check your answers, then send it again.' } });
    }
    const receipt: FormReceipt = { thankYou: form.thankYou, redirectUrl: form.redirectUrl };
    // The bot hears that it worked, so it does not try another way.
    if (input.homepage) return receipt;
    if (Date.now() - startedAt < MIN_FILL_MS) throw new BadRequestException({ error: { code: 'too_fast', message: 'Wait a moment, then send it again.' } });

    const lead: Record<string, unknown> = { source: form.name, attribution: input.attribution };
    const custom: Record<string, CustomValue> = {};
    for (const f of fields) {
      const v = clean((Object.hasOwn(input.values, f.target) && input.values[f.target]) || '');
      if (!v || (f.type === 'checkbox' && v !== 'true')) {
        if (f.required) throw badAnswer(f.target, f.type === 'checkbox' ? `Tick “${f.label}” to continue` : `Fill in “${f.label}”`);
        continue;
      }
      if (f.type === 'select' && !f.options.includes(v)) throw badAnswer(f.target, `${f.label}: pick one of the choices`);
      if (isFormTarget(f.target)) lead[f.target] = f.target === 'name' ? Array.from(v).slice(0, f.max).join('') : v;
      else custom[f.target.slice('custom:'.length)] = customValue(f, v);
    }
    const parsed = intakeLeadInput.safeParse(lead);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw badAnswer(String(issue?.path[0] ?? ''), issue?.message ?? 'Check your answers');
    }
    await limitForm(form.id); // as stored: the address may spell it in capitals
    const d = parsed.data;
    const { number, details, utm } = leadParts(d);
    const [saved] = await withoutTenant(this.db, async (tx) => rows<{ lead_id: string }>(await tx.execute(sql`
      select lead_id from form_create_lead(${id}::uuid, ${newId()}::uuid, ${input.id}::uuid, ${d.name}, ${d.email ?? null}, ${number}, ${d.company ?? null}, ${d.source ?? null},
        ${JSON.stringify(utm)}::jsonb, ${JSON.stringify(details)}::jsonb, ${JSON.stringify(custom)}::jsonb, ${meta.ip ?? null}::inet)`)));
    if (!saved) throw closed();
    return receipt;
  }

  private async stored(id: string): Promise<Stored> {
    const [found] = await withoutTenant(this.db, async (tx) => rows<{ form: Stored | null }>(await tx.execute(sql`select public_form(${id}::uuid) as form`)));
    if (!found?.form) throw closed();
    return found.form;
  }

  private mac(what: string, at: string): Buffer {
    return createHmac('sha256', this.config.SESSION_SECRET).update(`form.${what}.${at}`).digest();
  }
  private sign(what: string, at: number): string {
    return `${at}.${this.mac(what, String(at)).toString('base64url')}`;
  }
  /** When the visitor opened this form, or null when the API did not sign it for these questions. */
  private startedAt(what: string, token: string): number | null {
    const [at, mac] = token.split('.');
    if (!at || !mac || !/^\d{13}$/.test(at)) return null;
    const given = Buffer.from(mac, 'base64url');
    const expected = this.mac(what, at);
    return given.length === expected.length && timingSafeEqual(given, expected) ? Number(at) : null;
  }

  /** A newly added custom field must exist and be live; one already on the form may have been archived since. */
  private async checkFields(tx: Tx, next: FormField[], had: FormField[]): Promise<void> {
    const before = new Set(had.map((f) => f.target));
    const added = next.filter((f) => !isFormTarget(f.target) && !before.has(f.target));
    if (!added.length) return;
    const live = await tx.select({ key: customFields.key }).from(customFields).where(and(eq(customFields.entity, 'lead'), isNull(customFields.archivedAt)));
    const keys = new Set(live.map((c) => `custom:${c.key}`));
    const missing = added.find((f) => !keys.has(f.target));
    if (missing) throw new BadRequestException({ error: { code: 'invalid_input', message: `fields: “${missing.label}” is not one of your lead fields` } });
  }

  private async read(tx: Tx, id: string): Promise<Form> {
    const [row] = await tx.select({ ...columns, ...counts }).from(forms).where(eq(forms.id, id));
    if (!row) throw notFound();
    return toForm(row);
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
