import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable, NotFoundException, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { and, desc, eq, intakeKeys, isNull, newId, sql, withTenant, withoutTenant, type Db, type Tx } from '@c2b/db';
import { phone, type CreateIntakeKeyInput, type IntakeKey, type IntakeLeadInput, type IntakeReceipt, type IssuedIntakeKey, type LeadDetails } from '@c2b/schemas';
import { DB } from '../tokens.js';
import { AuthService, pgCode, rows, type AuthContext, type RequestMeta } from '../auth/auth.service.js';
import { assertCan } from '../permissions.js';
import { checkBadIntake, limitBadIntake, limitIntake } from '../auth/rate-limit.js';

/** c2bi_ then 32 base64url characters (24 random bytes). */
const SECRET = /^c2bi_[A-Za-z0-9_-]{32}$/;
/** The website form's rating, as a lead score. */
export const SCORE = { Hot: 80, Warm: 50, Nurture: 20 } as const;
/** Keys a workspace lists at once; far more than anyone keeps live. */
const MAX_KEYS = 100;

const badKey = () => new UnauthorizedException({ error: { code: 'invalid_intake_key', message: 'This intake key is not valid or was revoked' } });
const keyNotFound = () => new NotFoundException({ error: { code: 'not_found', message: 'Intake key not found' } });

const keyColumns = {
  id: intakeKeys.id, name: intakeKeys.name, prefix: intakeKeys.prefix,
  createdAt: intakeKeys.createdAt, lastUsedAt: intakeKeys.lastUsedAt, revokedAt: intakeKeys.revokedAt,
};
type KeyRow = Pick<typeof intakeKeys.$inferSelect, keyof typeof keyColumns>;
const toKey = (r: KeyRow): IntakeKey => ({
  ...r,
  createdAt: r.createdAt.toISOString(),
  lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
  revokedAt: r.revokedAt?.toISOString() ?? null,
});

const hashOf = (secret: string) => createHash('sha256').update(secret).digest();

/** A full number when it can be read as one; 10-digit Indian mobiles get +91. */
export function readPhone(typed: string | undefined): { phone: string | null; asTyped?: string } {
  if (!typed) return { phone: null };
  const digits = typed.replace(/[\s().-]/g, '');
  const candidate = /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : /^0[6-9]\d{9}$/.test(digits) ? `+91${digits.slice(1)}` : digits;
  const parsed = phone.safeParse(candidate);
  return parsed.success ? { phone: parsed.data } : { phone: null, asTyped: typed };
}

export const compact = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '')) as Partial<T>;

/** How an enquiry is stored on a lead, whichever way it came in. */
export function leadParts(input: IntakeLeadInput) {
  const { phone: number, asTyped } = readPhone(input.phone);
  const details: LeadDetails = compact({
    service: input.service, budget: input.budget, timeline: input.timeline, message: input.message,
    websiteUrl: input.websiteUrl, scheduledSlot: input.scheduledSlot, scheduledStart: input.scheduledStartIso,
    phoneAsTyped: asTyped, rating: input.leadScore,
  });
  return { number, details, utm: compact(input.attribution ?? {}) };
}

@Injectable()
export class IntakeService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly auth: AuthService,
  ) {}

  /** Writes the lead into the key's workspace. The request never names a workspace. */
  async receive(secret: string | undefined, input: IntakeLeadInput, meta: RequestMeta): Promise<{ receipt: IntakeReceipt }> {
    const ip = meta.ip ?? 'unknown';
    if (!secret || !SECRET.test(secret)) {
      await limitBadIntake(ip);
      throw badKey();
    }
    // An address that keeps sending unknown keys stops before the database.
    await checkBadIntake(ip);
    const hash = hashOf(secret);
    await limitIntake(hash.toString('hex'));
    const { number, details, utm } = leadParts(input);
    let found: { lead_id: string; created: boolean }[];
    try {
      found = await withoutTenant(this.db, async (tx) => rows<{ lead_id: string; created: boolean }>(await tx.execute(sql`
        select lead_id, created from intake_create_lead(${hash}, ${newId()}, ${input.id ?? null}, ${input.name}, ${input.email ?? null}, ${number}, ${input.company ?? null},
          ${input.source ?? null}, ${input.leadScore ? SCORE[input.leadScore] : null}::smallint,
          ${JSON.stringify(utm)}::jsonb, ${JSON.stringify(details)}::jsonb, ${meta.ip ?? null}::inet)`)));
    } catch (err) {
      if (pgCode(err) === '23514') throw new BadRequestException({ error: { code: 'invalid_lead', message: 'This lead could not be saved; check its fields' } });
      throw err;
    }
    const [row] = found;
    if (!row) {
      await limitBadIntake(ip);
      throw badKey();
    }
    return { receipt: { id: row.lead_id, created: row.created } };
  }

  /** Live keys first, so every key that still works can be revoked from the list. */
  async listKeys(ctx: AuthContext): Promise<IntakeKey[]> {
    assertCan(ctx.role, 'intake.manage');
    const found = await this.inTenant(ctx, (tx) =>
      tx.select(keyColumns).from(intakeKeys).orderBy(sql`${intakeKeys.revokedAt} is not null`, desc(intakeKeys.createdAt), desc(intakeKeys.id)).limit(MAX_KEYS));
    return found.map(toKey);
  }

  /** The secret is in this answer only; the database keeps its hash. */
  async issueKey(ctx: AuthContext, input: CreateIntakeKeyInput, meta: RequestMeta): Promise<IssuedIntakeKey> {
    assertCan(ctx.role, 'intake.manage');
    const secret = `c2bi_${randomBytes(24).toString('base64url')}`;
    const id = newId();
    return this.inTenant(ctx, async (tx) => {
      const [row] = await tx.insert(intakeKeys).values({
        id, workspaceId: ctx.workspaceId, name: input.name, prefix: secret.slice(0, 9), keyHash: hashOf(secret), createdBy: ctx.userId,
      }).returning(keyColumns);
      await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'intake_key.created', meta, { type: 'intake_key', id });
      return { key: toKey(row!), secret };
    });
  }

  /** Stops the key at once. Revoking a revoked key changes nothing. */
  async revokeKey(ctx: AuthContext, id: string, meta: RequestMeta): Promise<IntakeKey> {
    assertCan(ctx.role, 'intake.manage');
    return this.inTenant(ctx, async (tx) => {
      const [row] = await tx.update(intakeKeys).set({ revokedAt: sql`now()` })
        .where(and(eq(intakeKeys.id, id), isNull(intakeKeys.revokedAt))).returning(keyColumns);
      if (row) {
        await this.auth.audit(tx, ctx.workspaceId, ctx.userId, 'intake_key.revoked', meta, { type: 'intake_key', id });
        return toKey(row);
      }
      const [earlier] = await tx.select(keyColumns).from(intakeKeys).where(eq(intakeKeys.id, id));
      if (!earlier) throw keyNotFound();
      return toKey(earlier);
    });
  }

  private inTenant<T>(ctx: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, { workspaceId: ctx.workspaceId, actorId: ctx.userId }, fn);
  }
}
