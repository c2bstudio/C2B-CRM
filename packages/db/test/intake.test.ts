import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { auditLogs, intakeKeys, invitations, leads, users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0020: owners and admins manage intake keys, and
// intake_create_lead() writes a lead only into a live key's own workspace.

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const hash = (secret: string) => createHash('sha256').update(secret).digest();
const rows = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
type Seed = Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let a: Seed;
let b: Seed;
let memberA: string;

const as = <T>(ws: string, actor: string, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: ws, actorId: actor }, fn);

async function join(ws: string, by: string, role: 'admin' | 'member' | 'viewer'): Promise<string> {
  const id = newId();
  const email = `${role}-${id.slice(-8)}@team.test`;
  await withoutTenant(db, (tx) => tx.insert(users).values({ id, email, name: role }), { actorId: id });
  const token = `tok-${newId()}`;
  await as(ws, by, (tx) => tx.insert(invitations).values({
    id: newId(), workspaceId: ws, email, role, tokenHash: sha(token), invitedBy: by, expiresAt: new Date(Date.now() + 86_400_000),
  }));
  const [r] = await withoutTenant(db, async (tx) =>
    rows<{ status: string }>(await tx.execute(sql`select status from auth_accept_invitation(${sha(token)}, ${newId()})`)), { actorId: id });
  expect(r?.status).toBe('joined');
  return id;
}

async function addKey(ws: string, actor: string): Promise<{ id: string; secret: string }> {
  const id = newId();
  const secret = `c2bi_${randomBytes(24).toString('base64url')}`;
  await as(ws, actor, (tx) => tx.insert(intakeKeys).values({ id, workspaceId: ws, name: 'Website', prefix: secret.slice(0, 9), keyHash: hash(secret), createdBy: actor }));
  return { id, secret };
}

const intake = (secret: string, ref: string | null, name = 'Ravi', id = newId()) => withoutTenant(db, async (tx) => rows<{ workspace_id: string; lead_id: string; created: boolean }>(await tx.execute(sql`
  select workspace_id, lead_id, created from intake_create_lead(${hash(secret)}, ${id}, ${ref}, ${name}, ${'ravi@example.test'}, ${null}, ${null},
    ${'website'}, ${80}::smallint, ${JSON.stringify({ utm_source: 'google' })}::jsonb, ${JSON.stringify({ service: 'Website' })}::jsonb, ${'203.0.113.9'}::inet)`)));

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  memberA = await join(a.workspaceId, a.ownerId, 'member');
});

describe('intake keys', () => {
  it('only owners and admins create or read them, inside their workspace', async () => {
    const { id } = await addKey(a.workspaceId, a.ownerId);
    await expectDbError(addKey(a.workspaceId, memberA), /row-level security/);
    expect(await as(a.workspaceId, memberA, (tx) => tx.select().from(intakeKeys))).toHaveLength(0);
    expect(await as(b.workspaceId, b.ownerId, (tx) => tx.select().from(intakeKeys).where(eq(intakeKeys.id, id)))).toHaveLength(0);
  });

  it('stays revoked: revoked_at can never be cleared or moved', async () => {
    const { id } = await addKey(a.workspaceId, a.ownerId);
    await as(a.workspaceId, a.ownerId, (tx) => tx.update(intakeKeys).set({ revokedAt: sql`now()` }).where(eq(intakeKeys.id, id)));
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.update(intakeKeys).set({ revokedAt: null }).where(eq(intakeKeys.id, id))), /un-revoked/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.update(intakeKeys).set({ revokedAt: new Date(0) }).where(eq(intakeKeys.id, id))), /un-revoked/);
  });

  it('cannot have the hash changed after creation', async () => {
    const { id } = await addKey(a.workspaceId, a.ownerId);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.update(intakeKeys).set({ keyHash: hash('other') }).where(eq(intakeKeys.id, id))), /permission denied/);
  });
});

describe('intake_create_lead', () => {
  it('adds the lead to the key workspace, with its details and an audit record', async () => {
    const { id: keyId, secret } = await addKey(a.workspaceId, a.ownerId);
    const id = newId();
    expect(await intake(secret, null, 'Ravi', id)).toEqual([{ workspace_id: a.workspaceId, lead_id: id, created: true }]);
    const [lead] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(leads).where(eq(leads.id, id)));
    expect(lead).toMatchObject({ name: 'Ravi', source: 'website', score: 80, status: 'new', intakeRef: null, details: { service: 'Website' }, utm: { utm_source: 'google' } });
    const audit = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(auditLogs).where(eq(auditLogs.entityId, id)));
    expect(audit).toMatchObject([{ actorType: 'api_key', actorId: keyId, action: 'lead.received' }]);
    const [key] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(intakeKeys).where(eq(intakeKeys.id, keyId)));
    expect(key?.lastUsedAt).toBeInstanceOf(Date);
  });

  it('returns the first lead for a retried ref', async () => {
    const { secret } = await addKey(a.workspaceId, a.ownerId);
    const ref = randomUUID();
    const [first] = await intake(secret, ref);
    expect(await intake(secret, ref, 'Changed')).toEqual([{ workspace_id: a.workspaceId, lead_id: first!.lead_id, created: false }]);
    const [lead] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(leads).where(eq(leads.id, first!.lead_id)));
    expect(lead?.name).toBe('Ravi');
  });

  it('keeps refs per workspace: the same ref elsewhere makes its own lead', async () => {
    const { secret } = await addKey(a.workspaceId, a.ownerId);
    const { secret: other } = await addKey(b.workspaceId, b.ownerId);
    const ref = randomUUID();
    const [there] = await intake(other, ref);
    const [here] = await intake(secret, ref);
    expect(here).toMatchObject({ workspace_id: a.workspaceId, created: true });
    expect(here!.lead_id).not.toBe(there!.lead_id);
  });

  it('keeps refs per key: two keys in one workspace may send the same ref', async () => {
    const one = await addKey(a.workspaceId, a.ownerId);
    const two = await addKey(a.workspaceId, a.ownerId);
    const ref = randomUUID();
    const [first] = await intake(one.secret, ref, 'From one');
    const [second] = await intake(two.secret, ref, 'From two');
    expect([first?.created, second?.created]).toEqual([true, true]);
    expect(second?.lead_id).not.toBe(first?.lead_id);
    const [again] = await intake(two.secret, ref, 'From two');
    expect([again?.created, again?.lead_id]).toEqual([false, second?.lead_id]);
  });

  it('0024 gives leads from before it their key back, so a late retry still finds them', async () => {
    const { secret } = await addKey(a.workspaceId, a.ownerId);
    const ref = randomUUID();
    const [first] = await intake(secret, ref, 'Before 0024');
    await pg.query('update leads set intake_key_id = null where id = $1', [first!.lead_id]);
    const migration = readFileSync(new URL('../migrations/0024_intake_per_key.sql', import.meta.url), 'utf8');
    await pg.exec(migration.match(/update leads l set intake_key_id[^;]+;/)![0]);
    expect(await intake(secret, ref, 'Late retry')).toEqual([{ workspace_id: a.workspaceId, lead_id: first!.lead_id, created: false }]);
  });

  it('does nothing for an unknown or revoked key', async () => {
    const { id: keyId, secret } = await addKey(a.workspaceId, a.ownerId);
    expect(await intake(`${secret}x`, null)).toEqual([]);
    await as(a.workspaceId, a.ownerId, (tx) => tx.update(intakeKeys).set({ revokedAt: new Date() }).where(eq(intakeKeys.id, keyId)));
    const id = newId();
    expect(await intake(secret, null, 'Ravi', id)).toEqual([]);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(leads).where(eq(leads.id, id)))).toHaveLength(0);
  });

  it('keeps the lead rules: a blank name fails', async () => {
    const { secret } = await addKey(a.workspaceId, a.ownerId);
    await expectDbError(intake(secret, null, ' '), /leads_name_check/);
  });
});
