import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '@c2b/db';
import { DEFAULT_PIPELINE_NAME, DEFAULT_PIPELINE_STAGES, type Board, type Deal, type Pipeline, type Stage } from '@c2b/schemas';
import { testApp } from './helpers.js';

let app: NestFastifyApplication;
let ip = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: object, token?: string) =>
  app.inject({
    method, url, payload: body, remoteAddress: `10.33.${Math.floor(++ip / 250)}.${ip % 250}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

const PASSWORD = 'long enough pass';
let owner = '';
let member = '';
let viewer = '';
let other = '';

async function join(role: 'member' | 'viewer', email: string): Promise<string> {
  const { inviteUrl } = (await call('POST', '/v1/invitations', { email, role }, owner)).json();
  return (await call('POST', '/v1/invitations/accept-new', { token: inviteUrl.split('#')[1], name: role, password: PASSWORD })).json().token;
}

beforeAll(async () => {
  ({ app } = await testApp());
  owner = (await call('POST', '/v1/auth/sign-up', { name: 'Ravi', email: 'ravi@deals.test', password: PASSWORD, workspaceName: 'Ravi Studio' })).json().token;
  other = (await call('POST', '/v1/auth/sign-up', { name: 'Other', email: 'other@deals.test', password: PASSWORD, workspaceName: 'Other Co' })).json().token;
  member = await join('member', 'member@deals.test');
  viewer = await join('viewer', 'viewer@deals.test');
});
afterAll(() => app?.close());

describe('deal pipelines', () => {
  let sales: Pipeline;
  let stageByName: Record<string, Stage>;

  it('sign-up gives the default Sales pipeline with 6 stages', async () => {
    const res = await call('GET', '/v1/pipelines', undefined, viewer);
    expect(res.statusCode).toBe(200);
    const list = res.json() as Pipeline[];
    expect(list).toHaveLength(1);
    sales = list[0]!;
    expect(sales.name).toBe(DEFAULT_PIPELINE_NAME);
    expect(sales.stages.map((s) => ({ name: s.name, probability: s.probability, kind: s.kind }))).toEqual(DEFAULT_PIPELINE_STAGES);
    stageByName = Object.fromEntries(sales.stages.map((s) => [s.name, s]));
  });

  it('leaves the name of a deleted contact or company off its deals', async () => {
    const contact = (await call('POST', '/v1/contacts', { name: 'Gone Contact' }, member)).json();
    const company = (await call('POST', '/v1/companies', { name: 'Gone Company' }, member)).json();
    const id = newId();
    const made = await call('POST', '/v1/deals', { id, pipelineId: sales.id, title: 'Left behind', contactId: contact.id, companyId: company.id }, member);
    expect(made.json()).toMatchObject({ contactName: 'Gone Contact', companyName: 'Gone Company' });
    expect((await call('DELETE', `/v1/contacts/${contact.id}`, undefined, member)).statusCode).toBe(204);
    expect((await call('DELETE', `/v1/companies/${company.id}`, undefined, member)).statusCode).toBe(204);
    const board = (await call('GET', `/v1/deals/board?pipelineId=${sales.id}`, undefined, member)).json() as { columns: { deals: Deal[] }[] };
    for (const deal of [(await call('GET', `/v1/deals/${id}`, undefined, member)).json(), board.columns.flatMap((c) => c.deals).find((d) => d.id === id)]) {
      expect(deal).toMatchObject({ title: 'Left behind', contactName: null, companyName: null });
    }
    expect((await call('DELETE', `/v1/deals/${id}`, undefined, member)).statusCode).toBe(204);
  });

  it('creates a deal, moves it through stages, wins it and creates a project and proposal idempotently', async () => {
    const contact = (await call('POST', '/v1/contacts', { name: 'Asha Rao' }, member)).json();
    const dealId = newId();
    const createBody = { id: dealId, pipelineId: sales.id, title: 'Website Redesign', contactId: contact.id, valuePaise: 250_000_00 };

    const created = await call('POST', '/v1/deals', createBody, member);
    expect(created.statusCode).toBe(201);
    let deal = created.json() as Deal;
    expect(deal).toMatchObject({ stageId: stageByName['Lead in']!.id, status: 'open', valuePaise: 250_000_00, revision: 0, contactName: 'Asha Rao', companyName: null });

    // Retried create returns 200 with same deal; different content returns 409 id_taken.
    const retry = await call('POST', '/v1/deals', createBody, member);
    expect([retry.statusCode, retry.json().id]).toEqual([200, dealId]);
    const mismatch = await call('POST', '/v1/deals', { ...createBody, title: 'Other Title' }, member);
    expect([mismatch.statusCode, mismatch.json().error.code]).toEqual([409, 'id_taken']);

    // Cannot create project or proposal before won.
    expect((await call('POST', `/v1/deals/${dealId}/project`, undefined, member)).statusCode).toBe(409);
    expect((await call('POST', `/v1/deals/${dealId}/proposal`, undefined, member)).statusCode).toBe(409);

    // Move to Qualified then Won.
    deal = (await call('PATCH', `/v1/deals/${dealId}`, { expectedRevision: deal.revision, stageId: stageByName['Qualified']!.id }, member)).json();
    expect([deal.stageId, deal.status, deal.revision]).toEqual([stageByName['Qualified']!.id, 'open', 1]);

    deal = (await call('PATCH', `/v1/deals/${dealId}`, { expectedRevision: deal.revision, stageId: stageByName['Won']!.id }, member)).json();
    expect(deal.status).toBe('won');
    expect(deal.wonAt).toBeTruthy();

    // Create project twice: 201 then 200, same project.
    const p1 = await call('POST', `/v1/deals/${dealId}/project`, undefined, member);
    expect(p1.statusCode).toBe(201);
    expect(p1.json()).toMatchObject({ name: 'Website Redesign', contactId: contact.id });
    const p2 = await call('POST', `/v1/deals/${dealId}/project`, undefined, member);
    expect([p2.statusCode, p2.json().id]).toEqual([200, p1.json().id]);

    // Create proposal twice: 201 then 200, draft quote with one untaxed item at deal value.
    const q1 = await call('POST', `/v1/deals/${dealId}/proposal`, undefined, member);
    expect(q1.statusCode).toBe(201);
    expect(q1.json()).toMatchObject({
      title: 'Website Redesign',
      contactId: contact.id,
      status: 'draft',
      subtotalPaise: 250_000_00,
      taxPaise: 0,
      totalPaise: 250_000_00,
      items: [{ description: 'Website Redesign', qty: 1, unitPaise: 250_000_00, taxRateBp: 0 }],
    });
    const q2 = await call('POST', `/v1/deals/${dealId}/proposal`, undefined, member);
    expect([q2.statusCode, q2.json().id]).toEqual([200, q1.json().id]);
  });

  it('requires a non-blank reason when marking a deal lost and clears it on reopen', async () => {
    const dealId = newId();
    const created = (await call('POST', '/v1/deals', { id: dealId, pipelineId: sales.id, title: 'Lost Deal' }, member)).json() as Deal;

    const noReason = await call('PATCH', `/v1/deals/${dealId}`, { expectedRevision: created.revision, stageId: stageByName['Lost']!.id }, member);
    expect([noReason.statusCode, noReason.json().error.code]).toEqual([400, 'reason_required']);

    const blankReason = await call('PATCH', `/v1/deals/${dealId}`, { expectedRevision: created.revision, stageId: stageByName['Lost']!.id, lostReason: '   ' }, member);
    expect([blankReason.statusCode, blankReason.json().error.code]).toEqual([400, 'reason_required']);

    const lost = await call('PATCH', `/v1/deals/${dealId}`, { expectedRevision: created.revision, stageId: stageByName['Lost']!.id, lostReason: 'Too expensive' }, member);
    expect(lost.statusCode).toBe(200);
    expect(lost.json()).toMatchObject({ status: 'lost', lostReason: 'Too expensive' });
    expect(lost.json().lostAt).toBeTruthy();

    const reopened = await call('PATCH', `/v1/deals/${dealId}`, { expectedRevision: lost.json().revision, stageId: stageByName['Proposal']!.id }, member);
    expect(reopened.statusCode).toBe(200);
    expect(reopened.json()).toMatchObject({ status: 'open', lostReason: null, lostAt: null, wonAt: null });
  });

  it('returns 409 stale with the current deal when expectedRevision is out of date', async () => {
    const dealId = newId();
    const created = (await call('POST', '/v1/deals', { id: dealId, pipelineId: sales.id, title: 'Race Deal' }, member)).json() as Deal;
    const [first, second] = await Promise.all([
      call('PATCH', `/v1/deals/${dealId}`, { expectedRevision: created.revision, stageId: stageByName['Qualified']!.id }, member),
      call('PATCH', `/v1/deals/${dealId}`, { expectedRevision: created.revision, stageId: stageByName['Proposal']!.id }, member),
    ]);
    const codes = [first.statusCode, second.statusCode].sort();
    expect(codes).toEqual([200, 409]);
    const loser = first.statusCode === 409 ? first.json() : second.json();
    const winner = first.statusCode === 200 ? first.json() : second.json();
    expect(loser.error.code).toBe('stale');
    expect(loser.error.deal).toMatchObject({ id: dealId, revision: winner.revision, stageId: winner.stageId });
  });

  it('computes board totals over all deals, caps each column at 50 and pages the remaining 10', async () => {
    const pipeline = (await call('POST', '/v1/pipelines', { id: newId(), name: 'Bulk' }, owner)).json() as Pipeline;
    const openStage = pipeline.stages.find((s) => s.kind === 'open')!;

    // Retry create pipeline returns 200.
    const samePipeline = await call('POST', '/v1/pipelines', { id: pipeline.id, name: 'Bulk' }, owner);
    expect([samePipeline.statusCode, samePipeline.json().id]).toEqual([200, pipeline.id]);

    let expectedTotal = 0;
    for (let i = 1; i <= 60; i++) {
      const value = i * 1000;
      expectedTotal += value;
      const res = await call('POST', '/v1/deals', {
        id: newId(), pipelineId: pipeline.id, stageId: openStage.id, title: `Bulk ${i}`, valuePaise: value,
      }, member);
      expect(res.statusCode).toBe(201);
    }

    const boardRes = await call('GET', `/v1/deals/board?pipelineId=${pipeline.id}`, undefined, viewer);
    expect(boardRes.statusCode).toBe(200);
    const board = boardRes.json() as Board;
    const col = board.columns.find((c) => c.stage.id === openStage.id)!;
    expect(col.count).toBe(60);
    expect(col.totalPaise).toBe(expectedTotal);
    expect(col.deals).toHaveLength(50);
    expect(col.nextCursor).toBeTruthy();

    const restRes = await call('GET', `/v1/deals?stageId=${openStage.id}&cursor=${col.nextCursor}&limit=50`, undefined, viewer);
    expect(restRes.statusCode).toBe(200);
    const rest = restRes.json();
    expect(rest.items).toHaveLength(10);
    expect(rest.nextCursor).toBeNull();
    const allIds = new Set([...col.deals.map((d) => d.id), ...rest.items.map((d: Deal) => d.id)]);
    expect(allIds.size).toBe(60);
  });

  it('refuses archiving a stage with deals until moved, refuses archiving won/lost, and keeps won/lost last on reorder', async () => {
    const pipeline = (await call('POST', '/v1/pipelines', { name: 'Stage Rules' }, owner)).json() as Pipeline;
    const s1 = pipeline.stages.find((s) => s.kind === 'open')!;
    const s2 = (await call('POST', `/v1/pipelines/${pipeline.id}/stages`, { name: 'Demo', probability: 40 }, owner)).json() as Stage;
    const won = pipeline.stages.find((s) => s.kind === 'won')!;
    const lost = pipeline.stages.find((s) => s.kind === 'lost')!;

    // New stage is placed before Won.
    expect(s2.position).toBeLessThan(won.position + 1);

    // Reorder Demo to position 0; Won and Lost stay last.
    await call('PATCH', `/v1/stages/${s2.id}`, { position: 0 }, owner);
    const afterReorder = ((await call('GET', '/v1/pipelines', undefined, owner)).json() as Pipeline[]).find((p) => p.id === pipeline.id)!;
    expect(afterReorder.stages.map((s) => s.name)).toEqual(['Demo', s1.name, 'Won', 'Lost']);

    // Archive won/lost is refused.
    expect((await call('PATCH', `/v1/stages/${won.id}`, { archived: true }, owner)).json().error.code).toBe('stage_required');
    expect((await call('PATCH', `/v1/stages/${lost.id}`, { archived: true }, owner)).json().error.code).toBe('stage_required');

    // Archive stage with a deal fails with 409 stage_not_empty, then succeeds after move.
    const deal = (await call('POST', '/v1/deals', { id: newId(), pipelineId: pipeline.id, stageId: s2.id, title: 'Blocker' }, member)).json() as Deal;
    const blocked = await call('PATCH', `/v1/stages/${s2.id}`, { archived: true }, owner);
    expect([blocked.statusCode, blocked.json().error.code]).toEqual([409, 'stage_not_empty']);
    expect(blocked.json().error.message).toContain('1');

    // Archiving pipeline with open deal fails.
    const pipeBlocked = await call('PATCH', `/v1/pipelines/${pipeline.id}`, { archived: true }, owner);
    expect([pipeBlocked.statusCode, pipeBlocked.json().error.code]).toEqual([409, 'pipeline_not_empty']);

    await call('PATCH', `/v1/deals/${deal.id}`, { expectedRevision: deal.revision, stageId: s1.id }, member);
    const archived = await call('PATCH', `/v1/stages/${s2.id}`, { archived: true }, owner);
    expect(archived.statusCode).toBe(200);
    expect(archived.json().archivedAt).toBeTruthy();

    // Archived stage leaves the board.
    const board = (await call('GET', `/v1/deals/board?pipelineId=${pipeline.id}`, undefined, owner)).json() as Board;
    expect(board.columns.map((c) => c.stage.id)).not.toContain(s2.id);

    // The last open stage stays: new deals start there.
    const lastOpen = await call('PATCH', `/v1/stages/${s1.id}`, { archived: true }, owner);
    expect([lastOpen.statusCode, lastOpen.json().error.code]).toEqual([409, 'stage_required']);

    // Once the deal is won, the pipeline can be archived; creates and moves are then refused.
    const wonDeal = (await call('PATCH', `/v1/deals/${deal.id}`, { expectedRevision: deal.revision + 1, stageId: won.id }, member)).json() as Deal;
    expect(wonDeal.status).toBe('won');
    const pipeArchived = await call('PATCH', `/v1/pipelines/${pipeline.id}`, { archived: true }, owner);
    expect(pipeArchived.statusCode).toBe(200);
    expect(pipeArchived.json().archivedAt).toBeTruthy();

    const blockedCreate = await call('POST', '/v1/deals', { id: newId(), pipelineId: pipeline.id, title: 'After Archive' }, member);
    expect([blockedCreate.statusCode, blockedCreate.json().error.code]).toEqual([409, 'pipeline_archived']);

    const blockedMove = await call('PATCH', `/v1/deals/${wonDeal.id}`, { expectedRevision: wonDeal.revision, stageId: s1.id }, member);
    expect([blockedMove.statusCode, blockedMove.json().error.code]).toEqual([409, 'pipeline_archived']);
  });

  it('enforces role limits, workspace isolation and input validation', async () => {
    const dealId = newId();
    const created = (await call('POST', '/v1/deals', { id: dealId, pipelineId: sales.id, title: 'Scoped 50% Deal' }, member)).json() as Deal;

    // Viewer gets 403 on all writes; member gets 403 on pipeline/stage writes.
    expect((await call('POST', '/v1/deals', { id: newId(), pipelineId: sales.id, title: 'Nope' }, viewer)).statusCode).toBe(403);
    expect((await call('PATCH', `/v1/deals/${dealId}`, { expectedRevision: 0, title: 'Nope' }, viewer)).statusCode).toBe(403);
    expect((await call('DELETE', `/v1/deals/${dealId}`, undefined, viewer)).statusCode).toBe(403);
    expect((await call('POST', '/v1/pipelines', { name: 'Nope' }, member)).statusCode).toBe(403);
    expect((await call('POST', `/v1/pipelines/${sales.id}/stages`, { name: 'Nope', probability: 10 }, member)).statusCode).toBe(403);

    // Search escapes LIKE wildcards.
    const found = (await call('GET', `/v1/deals?q=${encodeURIComponent('50%')}`, undefined, viewer)).json();
    expect(found.items.map((d: Deal) => d.id)).toEqual([dealId]);

    // Another workspace gets 404.
    expect((await call('GET', `/v1/deals/${dealId}`, undefined, other)).statusCode).toBe(404);
    expect((await call('PATCH', `/v1/deals/${dealId}`, { expectedRevision: created.revision, title: 'Steal' }, other)).statusCode).toBe(404);
    expect((await call('DELETE', `/v1/deals/${dealId}`, undefined, other)).statusCode).toBe(404);

    // The actions on a won deal and stage edits follow the same rules.
    for (const action of ['project', 'proposal']) {
      expect((await call('POST', `/v1/deals/${dealId}/${action}`, undefined, viewer)).statusCode).toBe(403);
      expect((await call('POST', `/v1/deals/${dealId}/${action}`, undefined, other)).statusCode).toBe(404);
    }
    const leadIn = stageByName['Lead in']!.id;
    expect((await call('PATCH', `/v1/stages/${leadIn}`, { name: 'Nope' }, member)).statusCode).toBe(403);
    expect((await call('PATCH', `/v1/stages/${leadIn}`, { name: 'Steal' }, other)).statusCode).toBe(404);

    // An id already used, here or in another workspace, is refused rather than reused.
    const mine = (await call('POST', '/v1/pipelines', { id: newId(), name: 'Id check' }, owner)).json() as Pipeline;
    const wonStage = mine.stages.find((x) => x.kind === 'won')!;
    for (const [url, body, token] of [
      [`/v1/pipelines/${mine.id}/stages`, { id: wonStage.id, name: wonStage.name, probability: 100 }, owner],
      ['/v1/pipelines', { id: mine.id, name: 'Theirs' }, other],
    ] as const) {
      const used = await call('POST', url, body, token);
      expect([used.statusCode, used.json().error?.code]).toEqual([409, 'id_taken']);
    }
    expect((await call('GET', '/v1/deals?q=%00', undefined, member)).statusCode).toBe(400);

    // Validation 400s: unknown field, negative value, title too long.
    expect((await call('POST', '/v1/deals', { id: newId(), pipelineId: sales.id, title: 'Ok', extra: true }, member)).statusCode).toBe(400);
    expect((await call('POST', '/v1/deals', { id: newId(), pipelineId: sales.id, title: 'Neg', valuePaise: -100 }, member)).statusCode).toBe(400);
    expect((await call('POST', '/v1/deals', { id: newId(), pipelineId: sales.id, title: 'x'.repeat(201) }, member)).statusCode).toBe(400);
    expect((await call('PATCH', `/v1/stages/${stageByName['Lead in']!.id}`, { kind: 'won' }, owner)).statusCode).toBe(400);
  });
});
