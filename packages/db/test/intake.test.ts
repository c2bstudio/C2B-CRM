import { createHash, randomBytes } from 'node:crypto';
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

const intake = (secret: string, id: string, name = 'Ravi', spare = newId()) => withoutTenant(db, async (tx) => rows<{ workspace_id: string; lead_id: string; created: boolean }>(await tx.execute(sql`
  select workspace_id, lead_id, created from intake_create_lead(${hash(secret)}, ${id}, ${spare}, ${name}, ${'ravi@example.test'}, ${null}, ${null},
    ${'website'}, ${80}::smallint, ${JSON.stringify({ utm_source: 'google' })}::jsonb, ${JSON.stringify({ service: 'Website' })}::jsonb, ${'203.0.113.9'}::inet)`)));

beforeAll(async () => {
  ({ db } = await testDb());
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

  it('cannot have the hash changed after creation', async () => {
    const { id } = await addKey(a.workspaceId, a.ownerId);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.update(intakeKeys).set({ keyHash: hash('other') }).where(eq(intakeKeys.id, id))), /permission denied/);
  });
});

describe('intake_create_lead', () => {
  it('adds the lead to the key workspace, with its details and an audit record', async () => {
    const { id: keyId, secret } = await addKey(a.workspaceId, a.ownerId);
    const id = newId();
    expect(await intake(secret, id)).toEqual([{ workspace_id: a.workspaceId, lead_id: id, created: true }]);
    const [lead] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(leads).where(eq(leads.id, id)));
    expect(lead).toMatchObject({ name: 'Ravi', source: 'website', score: 80, status: 'new', details: { service: 'Website' }, utm: { utm_source: 'google' } });
    const audit = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(auditLogs).where(eq(auditLogs.entityId, id)));
    expect(audit).toMatchObject([{ actorType: 'api_key', actorId: keyId, action: 'lead.received' }]);
    const [key] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(intakeKeys).where(eq(intakeKeys.id, keyId)));
    expect(key?.lastUsedAt).toBeInstanceOf(Date);
  });

  it('returns the stored lead again for a retried id', async () => {
    const { secret } = await addKey(a.workspaceId, a.ownerId);
    const id = newId();
    await intake(secret, id);
    expect(await intake(secret, id, 'Changed')).toEqual([{ workspace_id: a.workspaceId, lead_id: id, created: false }]);
    const [lead] = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(leads).where(eq(leads.id, id)));
    expect(lead?.name).toBe('Ravi');
  });

  it('makes the lead under the spare id when another workspace has the id, saying nothing about it', async () => {
    const { secret } = await addKey(a.workspaceId, a.ownerId);
    const { secret: other } = await addKey(b.workspaceId, b.ownerId);
    const id = newId();
    const spare = newId();
    await intake(other, id);
    expect(await intake(secret, id, 'Ravi', spare)).toEqual([{ workspace_id: a.workspaceId, lead_id: spare, created: true }]);
    expect(await as(b.workspaceId, b.ownerId, (tx) => tx.select({ name: leads.name }).from(leads).where(eq(leads.id, id)))).toEqual([{ name: 'Ravi' }]);
  });

  it('does nothing for an unknown or revoked key', async () => {
    const { id: keyId, secret } = await addKey(a.workspaceId, a.ownerId);
    expect(await intake(`${secret}x`, newId())).toEqual([]);
    await as(a.workspaceId, a.ownerId, (tx) => tx.update(intakeKeys).set({ revokedAt: new Date() }).where(eq(intakeKeys.id, keyId)));
    const id = newId();
    expect(await intake(secret, id)).toEqual([]);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(leads).where(eq(leads.id, id)))).toHaveLength(0);
  });

  it('keeps the lead rules: a blank name fails', async () => {
    const { secret } = await addKey(a.workspaceId, a.ownerId);
    await expectDbError(intake(secret, newId(), ' '), /leads_name_check/);
  });
});
