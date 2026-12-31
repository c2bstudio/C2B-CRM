import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { newId } from '../src/ids.js';
import { leads, workflows, workflowVersions } from '../src/schema.js';
import { withTenant } from '../src/tenant.js';
import { runWorkflows } from '../src/workflow-engine.js';
import { seedWorkspaceWithOwner, testDb } from './helpers.js';

it('sends WhatsApp from a workflow, only to who agreed or wrote before', async () => {
  const { db, pg } = await testDb();
  const a = await seedWorkspaceWithOwner(db, 'alpha');
  const [account, template, id] = [newId(), newId(), newId()];
  await pg.query(`insert into whatsapp_accounts (id, workspace_id, waba_id, number_id, phone, name, secret) values ($1, $2, '10001', '20001', '+919811111111', 'Alpha', decode(repeat('00', 40), 'hex'))`, [account, a.workspaceId]);
  await pg.query(`insert into whatsapp_templates (id, workspace_id, account_id, meta_id, name, language, category, status, body, params, usable) values ($1, $2, $3, '1', 'hello', 'en', 'marketing', 'approved', 'Hello {{1}}', array['1'], true)`, [template, a.workspaceId, account]);
  for (const [phone, said] of [['+919800000001', 'in'], ['+919800000003', 'out'], ['+919800000005', 'out']]) {
    await pg.query(`insert into channel_consents (id, workspace_id, channel, phone, state, source) values ($1, $2, 'whatsapp', $3, $4, 'person')`, [newId(), a.workspaceId, phone, said]);
  }
  for (const phone of ['+919800000004', '+919800000005']) {
    await pg.query(`insert into conversations (id, workspace_id, channel, phone, last_inbound_at) values ($1, $2, 'whatsapp', $3, now() - interval '1 hour')`, [newId(), a.workspaceId, phone]);
  }
  const steps = [{ id: 's', kind: 'send_whatsapp', templateId: template, params: ['{person}'] }];
  const as = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { workspaceId: a.workspaceId, actorId: a.ownerId }, fn);
  await as(async (tx) => {
    await tx.insert(workflows).values({ id, workspaceId: a.workspaceId, name: 'Hello', trigger: { kind: 'lead_created', match: null }, steps, createHash: Buffer.alloc(32) });
    await tx.insert(workflowVersions).values({ id: newId(), workspaceId: a.workspaceId, workflowId: id, version: 1, triggerKind: 'lead_created', triggerMatch: null, steps, publishedBy: a.ownerId });
    await tx.update(workflows).set({ liveVersion: 1, lastVersion: 1 }).where(sql`id = ${id}`);
  });
  const add = (name: string, phone: string | null) => as((tx) => tx.insert(leads).values({ id: newId(), workspaceId: a.workspaceId, name, phone }));
  const said = async () => Object.fromEntries((await pg.query<{ name: string; detail: string }>('select l.name, s.detail from workflow_run_steps s join workflow_runs r on r.id = s.run_id join leads l on l.id = r.subject_id')).rows.map((r) => [r.name, r.detail]));
  await add('Asha', '+919800000001');
  await add('Bina', '+919800000002');
  await add('Chand', '+919800000003');
  await add('Dev', null);
  await add('Esha', '+919800000004');
  await add('Farid', '+919800000005');
  await runWorkflows(db, 5000);
  expect(await said()).toEqual({
    Asha: 'Queued the WhatsApp message “hello”', Bina: 'Sent nothing: they never wrote to you on WhatsApp or agreed to it',
    Chand: 'Sent nothing: they asked for no WhatsApp messages', Dev: 'Sent nothing: there is no phone number',
    Esha: 'Queued the WhatsApp message “hello”', Farid: 'Sent nothing: they asked for no WhatsApp messages',
  });
  expect((await pg.query('select c.status, l.name, m.body, m.delivery from messages m join conversations c on c.id = m.conversation_id join leads l on l.id = c.lead_id')).rows)
    .toEqual([{ status: 'closed', name: 'Asha', body: 'Hello Asha', delivery: 'queued' }]);

  await pg.query(`update whatsapp_templates set status = 'paused'`);
  await add('Esha', '+919800000001');
  await runWorkflows(db, 5000);
  expect((await said()).Esha).toContain('cannot be used now');
});
