import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { contacts, invitations, memberships, milestones, projects, users } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { createHash } from 'node:crypto';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0017: projects follow the contact rules; milestones
// stay in their project's workspace, go with it, and members may delete them.

async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const rows = <T>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
type Seed = Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let a: Seed;
let b: Seed;
let viewerA: string;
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

const addContact = (ws: string, actor: string, values: Partial<typeof contacts.$inferInsert> = {}) => {
  const id = newId();
  return as(ws, actor, (tx) => tx.insert(contacts).values({ id, workspaceId: ws, name: 'Asha', ...values })).then(() => id);
};

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  viewerA = await join(a.workspaceId, a.ownerId, 'viewer');
  memberA = await join(a.workspaceId, a.ownerId, 'member');
});

const addProject = (ws: string, actor: string, values: Partial<typeof projects.$inferInsert> = {}) => {
  const id = newId();
  return as(ws, actor, (tx) => tx.insert(projects).values({ id, workspaceId: ws, name: 'Website', ...values })).then(() => id);
};
const addMilestone = (ws: string, actor: string, projectId: string, values: Partial<typeof milestones.$inferInsert> = {}) => {
  const id = newId();
  return as(ws, actor, (tx) => tx.insert(milestones).values({ id, workspaceId: ws, projectId, name: 'Design', position: 0, ...values })).then(() => id);
};

describe('roles', () => {
  it('lets a member work projects and milestones, a viewer only read, and only owners delete projects outright', async () => {
    const project = await addProject(a.workspaceId, memberA);
    const milestone = await addMilestone(a.workspaceId, memberA, project);
    expect(await as(a.workspaceId, viewerA, (tx) => tx.select().from(milestones).where(eq(milestones.id, milestone)))).toHaveLength(1);
    await expectDbError(addProject(a.workspaceId, viewerA), /row-level security/);
    await expectDbError(addMilestone(a.workspaceId, viewerA, project), /row-level security/);
    expect(await as(a.workspaceId, memberA, (tx) => tx.delete(milestones).where(eq(milestones.id, milestone)).returning({ id: milestones.id }))).toHaveLength(1);
    await expectDbError(as(a.workspaceId, memberA, (tx) => tx.delete(projects).where(eq(projects.id, project)).returning({ id: projects.id })), /permission denied/);
  });
});

describe('links stay inside one workspace', () => {
  it('rejects a contact or a project from another workspace', async () => {
    const contactB = await addContact(b.workspaceId, b.ownerId);
    await expectDbError(addProject(a.workspaceId, a.ownerId, { contactId: contactB }), /fk_projects_contact/);
    const projectB = await addProject(b.workspaceId, b.ownerId);
    await expectDbError(addMilestone(a.workspaceId, a.ownerId, projectB), /fk_milestones_project/);
  });

  it('removes milestones with their project, and keeps a contact that has projects', async () => {
    const contact = await addContact(a.workspaceId, a.ownerId);
    const project = await addProject(a.workspaceId, a.ownerId, { contactId: contact });
    const milestone = await addMilestone(a.workspaceId, a.ownerId, project);
    await expectDbError(pg.query('delete from contacts where id = $1', [contact]), /fk_projects_contact/);
    await pg.query('delete from projects where id = $1', [project]);
    expect(await as(a.workspaceId, a.ownerId, (tx) => tx.select().from(milestones).where(eq(milestones.id, milestone)))).toHaveLength(0);
  });
});

describe('values', () => {
  it('accepts only known statuses, progress 0 to 100, weights 1 to 100 and a due date after the start', async () => {
    await expectDbError(addProject(a.workspaceId, a.ownerId, { status: 'paused' }), /projects_status_check/);
    await expectDbError(addProject(a.workspaceId, a.ownerId, { progress: 101 }), /projects_progress_check/);
    await expectDbError(addProject(a.workspaceId, a.ownerId, { startOn: '2027-02-01', dueOn: '2027-01-01' }), /ck_projects_dates/);
    const project = await addProject(a.workspaceId, a.ownerId);
    await expectDbError(addMilestone(a.workspaceId, a.ownerId, project, { weight: 0 }), /milestones_weight_check/);
  });
});
