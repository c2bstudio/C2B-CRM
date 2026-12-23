import { eq, sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { forms, leads } from '../src/schema.js';
import { newId } from '../src/ids.js';
import { withoutTenant, withTenant, type Db } from '../src/tenant.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

// Rules from migration 0037: forms stay in their workspace, and visitors reach
// only an open form, through its functions.

let db: Db;
let pg: Awaited<ReturnType<typeof testDb>>['pg'];
let a: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let b: Awaited<ReturnType<typeof seedWorkspaceWithOwner>>;
let formId = '';
const FIELDS = [{ target: 'name', label: 'Name', required: true }];
const as = <T>(w: typeof a, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: w.workspaceId, actorId: w.ownerId }, fn);
const form = (over: Partial<typeof forms.$inferInsert> = {}) => ({ id: newId(), workspaceId: a.workspaceId, name: 'Contact', fields: FIELDS, createdBy: a.ownerId, ...over });
async function expectDbError(work: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await work.then(() => null, (e: unknown) => e as Error & { cause?: Error });
  expect(err, 'expected the query to fail').not.toBeNull();
  expect(`${err?.message} ${err?.cause?.message ?? ''}`).toMatch(pattern);
}
const send = async (id: string, ref: string) => ((await withoutTenant(db, (tx) => tx.execute(sql`
  select lead_id, created from form_create_lead(${id}::uuid, ${newId()}::uuid, ${ref}::uuid, 'Asha', null, null, null, 'Contact', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, null)`))) as unknown as { rows: { lead_id: string; created: boolean }[] }).rows;

beforeAll(async () => {
  ({ db, pg } = await testDb());
  a = await seedWorkspaceWithOwner(db, 'Alpha');
  b = await seedWorkspaceWithOwner(db, 'Beta');
  const f = form();
  formId = f.id;
  await as(a, (tx) => tx.insert(forms).values(f));
});

describe('forms', () => {
  it('hold every rule, and never cross workspaces', async () => {
    const add = (over: Partial<typeof forms.$inferInsert>, w = a) => as(w, (tx) => tx.insert(forms).values(form(over)));
    await expectDbError(add({ name: '  ' }), /forms_name_check/);
    await expectDbError(add({ fields: [] }), /forms_fields_check/);
    await expectDbError(add({ fields: {} }), /forms_fields_check|cannot get array length/);
    await expectDbError(add({ buttonLabel: ' ' }), /forms_button_label_check/);
    await expectDbError(add({ thankYou: '' }), /forms_thank_you_check/);
    await expectDbError(add({ redirectUrl: 'http://a.test' }), /forms_redirect_url_check/);
    await expectDbError(add({ revision: -1 }), /forms_revision_check/);
    await expectDbError(add({}, b), /row-level security/);
    expect(await as(b, (tx) => tx.select({ id: forms.id }).from(forms))).toEqual([]);
    await expectDbError(as(b, (tx) => tx.insert(leads).values({ id: newId(), workspaceId: b.workspaceId, name: 'x', formId, formRef: newId() })), /fk_leads_form/);
    await expectDbError(as(a, (tx) => tx.insert(leads).values({ id: newId(), workspaceId: a.workspaceId, name: 'x', formId })), /ck_leads_form_ref/);
  });

  it('only owners and admins change them', async () => {
    for (const role of ['member', 'viewer']) {
      // One more owner first: a workspace never loses its last.
      const id = newId();
      await pg.query(`insert into users (id, email, name) values ($1, $2, 'M')`, [id, `${role}-${id}@forms.test`]);
      await pg.query(`insert into memberships (id, workspace_id, user_id, role) values ($1, $2, $3, $4)`, [newId(), a.workspaceId, id, role]);
      const act = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: a.workspaceId, actorId: id }, fn);
      expect(await act((tx) => tx.select({ id: forms.id }).from(forms))).toHaveLength(1);
      expect(await act((tx) => tx.update(forms).set({ name: 'x' }).where(eq(forms.id, formId)).returning({ id: forms.id }))).toEqual([]);
      await expectDbError(act((tx) => tx.insert(forms).values(form({ createdBy: id }))), /row-level security/);
    }
  });

  it('a send makes one lead per id, and none once archived', async () => {
    const ref = newId();
    const [first] = await send(formId, ref);
    expect(first!.created).toBe(true);
    expect(await send(formId, ref)).toEqual([{ lead_id: first!.lead_id, created: false }]);
    expect(await as(a, (tx) => tx.select({ id: leads.id }).from(leads).where(eq(leads.formId, formId)))).toEqual([{ id: first!.lead_id }]);
    await as(a, (tx) => tx.update(forms).set({ archivedAt: new Date() }).where(eq(forms.id, formId)));
    expect(await send(formId, newId())).toEqual([]);
    expect(await send(newId(), newId())).toEqual([]);
  });
});
