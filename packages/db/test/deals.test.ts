import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS_DIR } from '../src/migrate.js';
import * as schema from '../src/schema.js';
import { deals, invitations, pipelines, stages, users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

let db: Db;
let pg: PGlite;
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let memberA: string;
let viewerA: string;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const rows = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));
const as = <T>(ws: string, actor: string, fn: Parameters<typeof withTenant<T>>[2]) =>
  withTenant(db, { workspaceId: ws, actorId: actor }, fn);

async function inviteRole(ws: string, ownerId: string, role: 'member' | 'viewer', email: string): Promise<string> {
  const userId = newId();
  await withoutTenant(db, (tx) => tx.insert(users).values({ id: userId, email, name: role }), { actorId: userId });
  const token = `tok-${newId()}`;
  await as(ws, ownerId, (tx) => tx.insert(invitations).values({
    id: newId(), workspaceId: ws, email, role, tokenHash: sha(token), invitedBy: ownerId, expiresAt: new Date(Date.now() + 86_400_000),
  }));
  await withoutTenant(db, async (tx) => rows(await tx.execute(sql`select status from auth_accept_invitation(${sha(token)}, ${newId()})`)), { actorId: userId });
  return userId;
}

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}

async function seedPipeline(ws: string, ownerId: string, name: string) {
  const pipelineId = newId();
  const openId = newId();
  const wonId = newId();
  const lostId = newId();
  await as(ws, ownerId, async (tx) => {
    await tx.insert(pipelines).values({ id: pipelineId, workspaceId: ws, name, position: 0 });
    await tx.insert(stages).values([
      { id: openId, workspaceId: ws, pipelineId, name: 'Lead in', position: 0, probability: 10, kind: 'open' },
      { id: wonId, workspaceId: ws, pipelineId, name: 'Won', position: 1, probability: 100, kind: 'won' },
      { id: lostId, workspaceId: ws, pipelineId, name: 'Lost', position: 2, probability: 0, kind: 'lost' },
    ]);
  });
  return { pipelineId, openId, wonId, lostId };
}

async function loadDefaultPipeline(ws: string, ownerId: string) {
  return as(ws, ownerId, async (tx) => {
    const [pipeline] = await tx.select().from(pipelines).where(eq(pipelines.name, 'Sales'));
    if (!pipeline) throw new Error('Expected default Sales pipeline to be seeded by trigger');
    const stageRows = await tx.select().from(stages).where(eq(stages.pipelineId, pipeline.id)).orderBy(asc(stages.position));
    const open = stageRows.find((s) => s.kind === 'open')!;
    const won = stageRows.find((s) => s.kind === 'won')!;
    const lost = stageRows.find((s) => s.kind === 'lost')!;
    return { pipelineId: pipeline.id, openId: open.id, wonId: won.id, lostId: lost.id, stages: stageRows };
  });
}

let pA: Awaited<ReturnType<typeof loadDefaultPipeline>>;
let pA2: Awaited<ReturnType<typeof seedPipeline>>;
let pB: Awaited<ReturnType<typeof loadDefaultPipeline>>;

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  memberA = await inviteRole(a.workspaceId, a.ownerId, 'member', 'member@deals.test');
  viewerA = await inviteRole(a.workspaceId, a.ownerId, 'viewer', 'viewer@deals.test');
  pA = await loadDefaultPipeline(a.workspaceId, a.ownerId);
  pA2 = await seedPipeline(a.workspaceId, a.ownerId, 'Partners');
  pB = await loadDefaultPipeline(b.workspaceId, b.ownerId);
});

describe('deals migration backfill', () => {
  it('gives an existing workspace the default Sales pipeline with 6 stages after migration', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'c2b-mig-'));
    const pg = new PGlite({ extensions: { citext, pg_trgm } });
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql') && f < '0033_').sort();
      for (const file of files) await copyFile(join(MIGRATIONS_DIR, file), join(tempDir, file));
      await migrate({ exec: (s) => pg.exec(s), query: (s, p) => pg.query(s, p) }, tempDir);

      const preDb = drizzle(pg, { schema }) as unknown as Db;
      // In plain SQL: Drizzle names every column of today, and most came later.
      const legacy = { workspaceId: newId(), ownerId: newId() };
      const agencyId = newId();
      await pg.query("insert into agencies (id, name) values ($1, 'Legacy')", [agencyId]);
      await pg.query("insert into users (id, email, name) values ($1, 'owner@legacy.test', 'Owner')", [legacy.ownerId]);
      await pg.query("insert into workspaces (id, agency_id, name, slug) values ($1, $2, 'Legacy', 'legacy')", [legacy.workspaceId, agencyId]);
      await pg.query("insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, 'owner')", [newId(), legacy.workspaceId, legacy.ownerId]);

      await migrate({ exec: (s) => pg.exec(s), query: (s, p) => pg.query(s, p) });

      const foundPipelines = await withTenant(preDb, { workspaceId: legacy.workspaceId, actorId: legacy.ownerId }, (tx) =>
        tx.select().from(pipelines));
      expect(foundPipelines).toHaveLength(1);
      expect(foundPipelines[0]).toMatchObject({ name: 'Sales', position: 0, archivedAt: null });

      const foundStages = await withTenant(preDb, { workspaceId: legacy.workspaceId, actorId: legacy.ownerId }, (tx) =>
        tx.select().from(stages).where(eq(stages.pipelineId, foundPipelines[0]!.id)).orderBy(asc(stages.position)));
      expect(foundStages.map((s) => ({ name: s.name, probability: s.probability, kind: s.kind, position: s.position }))).toEqual([
        { name: 'Lead in', probability: 10, kind: 'open', position: 0 },
        { name: 'Qualified', probability: 25, kind: 'open', position: 1 },
        { name: 'Proposal', probability: 50, kind: 'open', position: 2 },
        { name: 'Negotiation', probability: 75, kind: 'open', position: 3 },
        { name: 'Won', probability: 100, kind: 'won', position: 4 },
        { name: 'Lost', probability: 0, kind: 'lost', position: 5 },
      ]);
    } finally {
      await pg.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('deals, pipelines and stages', () => {
  it('seeds one default Sales pipeline when an owner joins, and skips duplicates for a second owner', async () => {
    expect(pA.stages.map((s) => ({ name: s.name, probability: s.probability, kind: s.kind, position: s.position }))).toEqual([
      { name: 'Lead in', probability: 10, kind: 'open', position: 0 },
      { name: 'Qualified', probability: 25, kind: 'open', position: 1 },
      { name: 'Proposal', probability: 50, kind: 'open', position: 2 },
      { name: 'Negotiation', probability: 75, kind: 'open', position: 3 },
      { name: 'Won', probability: 100, kind: 'won', position: 4 },
      { name: 'Lost', probability: 0, kind: 'lost', position: 5 },
    ]);
    const secondOwner = newId();
    await withoutTenant(db, (tx) => tx.insert(users).values({ id: secondOwner, email: 'owner2@deals.test', name: 'Owner 2' }), { actorId: secondOwner });
    await pg.query('insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, $4)', [newId(), a.workspaceId, secondOwner, 'owner']);
    const afterPipelines = await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(pipelines));
    expect(afterPipelines.filter((p) => p.name === 'Sales')).toHaveLength(1);
    expect(afterPipelines).toHaveLength(2);
  });

  it('isolates pipelines, stages and deals between two workspaces', async () => {
    const dealId = newId();
    await as(a.workspaceId, a.ownerId, (tx) => tx.insert(deals).values({
      id: dealId, workspaceId: a.workspaceId, pipelineId: pA.pipelineId, stageId: pA.openId, title: 'Alpha Deal',
    }));
    expect(await as(b.workspaceId, b.ownerId, (tx) => tx.select().from(deals).where(eq(deals.id, dealId)))).toHaveLength(0);
    expect((await as(b.workspaceId, b.ownerId, (tx) => tx.select().from(pipelines))).map((p) => p.id)).toEqual([pB.pipelineId]);
    expect(await as(b.workspaceId, b.ownerId, (tx) => tx.select().from(stages).where(eq(stages.pipelineId, pA.pipelineId)))).toHaveLength(0);
    // Cross-workspace foreign key is refused.
    await expectDbError(as(b.workspaceId, b.ownerId, (tx) => tx.insert(deals).values({
      id: newId(), workspaceId: b.workspaceId, pipelineId: pA.pipelineId, stageId: pA.openId, title: 'Cross',
    })), /fk_deals_stage|foreign key/);
  });

  it('prevents viewers from inserting or updating deals, and members from creating pipelines or stages', async () => {
    const dealId = newId();
    await expectDbError(as(a.workspaceId, viewerA, (tx) => tx.insert(deals).values({
      id: newId(), workspaceId: a.workspaceId, pipelineId: pA.pipelineId, stageId: pA.openId, title: 'Viewer Deal',
    })), /row-level security/);

    await as(a.workspaceId, memberA, (tx) => tx.insert(deals).values({
      id: dealId, workspaceId: a.workspaceId, pipelineId: pA.pipelineId, stageId: pA.openId, title: 'Member Deal',
    }));
    expect(await as(a.workspaceId, viewerA, (tx) =>
      tx.update(deals).set({ title: 'Edited' }).where(eq(deals.id, dealId)).returning())).toHaveLength(0);
    await expectDbError(as(a.workspaceId, memberA, (tx) => tx.delete(deals).where(eq(deals.id, dealId))), /permission denied/);

    await expectDbError(as(a.workspaceId, memberA, (tx) => tx.insert(pipelines).values({
      id: newId(), workspaceId: a.workspaceId, name: 'Blocked', position: 1,
    })), /row-level security/);
    await expectDbError(as(a.workspaceId, memberA, (tx) => tx.insert(stages).values({
      id: newId(), workspaceId: a.workspaceId, pipelineId: pA.pipelineId, name: 'Blocked', position: 3, probability: 30, kind: 'open',
    })), /row-level security/);
  });

  it('refuses a stage from another pipeline via the composite key', async () => {
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(deals).values({
      id: newId(), workspaceId: a.workspaceId, pipelineId: pA.pipelineId, stageId: pA2.openId, title: 'Mismatch',
    })), /fk_deals_stage|foreign key/);
  });

  it('enforces status, timestamp and lost reason checks', async () => {
    const base = { workspaceId: a.workspaceId, pipelineId: pA.pipelineId, stageId: pA.openId, title: 'Checked' };
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(deals).values({
      ...base, id: newId(), status: 'won', wonAt: null,
    })), /ck_deals_won/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(deals).values({
      ...base, id: newId(), status: 'open', wonAt: new Date(),
    })), /ck_deals_won/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(deals).values({
      ...base, id: newId(), status: 'lost', lostAt: null, lostReason: 'Budget',
    })), /ck_deals_lost/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(deals).values({
      ...base, id: newId(), status: 'open', lostAt: new Date(),
    })), /ck_deals_lost/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(deals).values({
      ...base, id: newId(), status: 'open', lostReason: 'Should be null',
    })), /ck_deals_lost_reason_only/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(deals).values({
      ...base, id: newId(), status: 'lost', lostAt: new Date(), lostReason: '   ',
    })), /ck_deals_lost_reason_required/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(deals).values({
      ...base, id: newId(), valuePaise: -1,
    })), /deals_value_paise_check/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(deals).values({
      ...base, id: newId(), title: ' padded',
    })), /deals_title_check/);
  });

  it('allows only one won and one lost stage per pipeline, and neither can be archived', async () => {
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(stages).values({
      id: newId(), workspaceId: a.workspaceId, pipelineId: pA.pipelineId, name: 'Won 2', position: 3, probability: 100, kind: 'won',
    })), /uq_stages_ws_pipeline_terminal|duplicate/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) => tx.insert(stages).values({
      id: newId(), workspaceId: a.workspaceId, pipelineId: pA.pipelineId, name: 'Lost 2', position: 3, probability: 0, kind: 'lost',
    })), /uq_stages_ws_pipeline_terminal|duplicate/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) =>
      tx.update(stages).set({ archivedAt: new Date() }).where(eq(stages.id, pA.wonId))), /ck_stages_kind_archived/);
    await expectDbError(as(a.workspaceId, a.ownerId, (tx) =>
      tx.update(stages).set({ archivedAt: new Date() }).where(eq(stages.id, pA.lostId))), /ck_stages_kind_archived/);
  });
});
