import { randomBytes } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { emailLimit, plainName } from './email.js';
import { newId } from './ids.js';
import { auditLogs, contactTags, leadTags, tasks } from './schema.js';
import { oneLine } from './mime.js';
import { asJobRunner, withTenant, type Db, type Tx } from './tenant.js';
import { fillTemplate, queueWhatsapp } from './whatsapp.js';

// Carries out the runs that migration 0040's triggers start. Every step is one
// transaction: hold the run, make the change as the member who published the
// workflow (so row-level security applies), write what was done and what is
// left. A worker that dies before the commit leaves nothing behind, and the
// step is taken again when its hold runs out; after the commit it is never
// taken twice.

export type WorkflowRecordType = 'lead' | 'contact' | 'deal' | 'quote' | 'project' | 'invoice';
/** The steps as stored; the API checks them before a workflow is published (workflowSteps in @c2b/schemas). */
export type WorkflowStep = { id: string } & (
  | { kind: 'wait'; minutes: number }
  | { kind: 'wait_until'; on: string }
  | { kind: 'if'; field: string; op: 'is' | 'is_not' | 'more' | 'less' | 'set' | 'not_set'; value: string; then: WorkflowStep[]; else: WorkflowStep[] }
  | { kind: 'create_task'; title: string; dueInDays: number | null; priority: 'low' | 'normal' | 'high'; assign: 'owner' | 'nobody' }
  | { kind: 'set_status'; status: string }
  | { kind: 'add_tag'; tagId: string }
  | { kind: 'assign_owner'; ownerId: string }
  | { kind: 'send_email'; subject: string; body: string }
  | { kind: 'send_whatsapp'; templateId: string; params: string[] }
  | { kind: 'tell_webhooks' });
/** What conditions and texts may use of a record. */
export interface WorkflowRecord { type: WorkflowRecordType; id: string; name: string; ownerId: string | null; fields: Record<string, string | number | null> }
export interface WorkflowPreview { stepId: string; kind: string; detail: string }

/** Every kind of step above. The queue keeps runs with any other from this worker, for a newer one during a deploy. */
const STEPS = Object.keys({ wait: 1, wait_until: 1, if: 1, create_task: 1, set_status: 1, add_tag: 1, assign_owner: 1, send_email: 1, send_whatsapp: 1, tell_webhooks: 1 } satisfies Record<WorkflowStep['kind'], 1>);

interface Claim { id: string; workspace_id: string; workflow_id: string; actor_id: string | null; lease: number }
interface Held { todo: WorkflowStep[]; subject_type: WorkflowRecordType; subject_id: string; chain: string[] }

/** A step that cannot work. `final`: trying again would not help. The message is shown to the workspace. */
class StepError extends Error {
  constructor(message: string, readonly final = true) { super(message); }
}

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

/** The columns each kind of record offers, named as conditions name them. */
export const WORKFLOW_RECORDS: Record<WorkflowRecordType, { table: string; name: string; owner: boolean; fields: Record<string, string> }> = {
  lead: { table: 'leads', name: 'name', owner: true, fields: { status: 'status', source: 'source', score: 'score', email: 'email', phone: 'phone' } },
  contact: { table: 'contacts', name: 'name', owner: true, fields: { source: 'source', email: 'email', phone: 'phone' } },
  deal: { table: 'deals', name: 'title', owner: true, fields: { status: 'status', value: 'value_paise', currency: 'currency' } },
  quote: { table: 'quotes', name: 'title', owner: false, fields: { status: 'status', total: 'total_paise', currency: 'currency' } },
  project: { table: 'projects', name: 'name', owner: false, fields: { status: 'status' } },
  invoice: { table: 'invoices', name: 'title', owner: false, fields: { status: 'status', total: 'total_paise', currency: 'currency' } },
};

/** The record as it is now; null once it is deleted. */
export async function loadWorkflowRecord(tx: Tx, type: WorkflowRecordType, id: string): Promise<WorkflowRecord | null> {
  const t = WORKFLOW_RECORDS[type];
  const fields = sql.join(Object.entries(t.fields).map(([k, c]) => sql`${k}::text, r.${sql.identifier(c)}`), sql`, `);
  const [r] = rows<{ name: string; owner_id: string | null; fields: Record<string, string | number | null> }>(await tx.execute(sql`
    select r.${sql.identifier(t.name)} as name, ${t.owner ? sql`r.owner_id` : sql`null::uuid`} as owner_id, jsonb_build_object(${fields}) as fields
    from ${sql.identifier(t.table)} r where r.id = ${id} and r.deleted_at is null`));
  if (!r) return null;
  const money = Object.entries(t.fields).filter(([, c]) => c.endsWith('_paise')).map(([k]) => [k, Number(r.fields[k]) / 100] as const);
  return { type, id, name: r.name, ownerId: r.owner_id, fields: { ...r.fields, ...Object.fromEntries(money) } };
}

/** Text compares without regard to case; a number that is not there is neither more nor less. */
function matches(record: WorkflowRecord, step: Extract<WorkflowStep, { kind: 'if' }>): boolean {
  const have = record.fields[step.field] ?? null;
  const text = have === null ? '' : String(have).trim().toLowerCase();
  const want = step.value.trim().toLowerCase();
  // 50 and 50.00 are the same amount.
  const same = text === want || (typeof have === 'number' && want !== '' && have === Number(want));
  switch (step.op) {
    case 'is': return same;
    case 'is_not': return !same;
    case 'more': return have !== null && Number(have) > Number(step.value);
    case 'less': return have !== null && Number(have) < Number(step.value);
    case 'set': return text !== '';
    case 'not_set': return text === '';
  }
}

const span = (minutes: number) => {
  const [n, unit] = minutes % 1440 === 0 ? [minutes / 1440, 'day'] : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
};
const taskTitle = (title: string, record: WorkflowRecord) => title.replaceAll('{name}', () => record.name).slice(0, 200).trim();

export interface WorkflowPerson { id: string; name: string; email: string | null; phone: string | null; contactId: string | null; /** Asked for no more email, or the address does not work. */ stopped: boolean; /** No more email today (emailLimit). */ full?: 'address' | 'day' | null }
/** Who a message about this record goes to: the lead or contact itself, or the contact it is for. */
export async function workflowPerson(tx: Tx, record: Pick<WorkflowRecord, 'type' | 'id'>): Promise<WorkflowPerson | null> {
  const own = record.type === 'lead' || record.type === 'contact';
  const table = sql.identifier(WORKFLOW_RECORDS[record.type].table);
  const stopped = (r: string) => sql`exists (select 1 from email_suppressions s where s.email = ${sql.identifier(r)}.email) as stopped`;
  const [p] = rows<WorkflowPerson>(await tx.execute(own
    ? sql`select r.id, r.name, r.email::text as email, r.phone, ${record.type === 'contact' ? sql`r.id` : sql`null::uuid`} as "contactId", ${stopped('r')} from ${table} r where r.id = ${record.id} and r.deleted_at is null`
    : sql`select c.id, c.name, c.email::text as email, c.phone, c.id as "contactId", ${stopped('c')} from ${table} r join contacts c on c.workspace_id = r.workspace_id and c.id = r.contact_id and c.deleted_at is null where r.id = ${record.id}`));
  return p ?? null;
}
/** Why nothing would be sent, or null. */
const unsendable = (person: WorkflowPerson | null): string | null =>
  !person?.email ? 'there is no email address' : person.stopped ? 'this address asked for no more email, or does not work'
    // Not which limit: the one for the address counts other workspaces too, whose mail is not theirs to know about.
    : person.full ? 'a limit on emails in a day was reached' : null;
/** {person} is who it goes to, {name} the record. */
const fill = (text: string, record: WorkflowRecord, person: string) => text.replace(/\{(name|person)\}/g, (_, k: string) => plainName(k === 'name' ? record.name : person));

/** What the steps would do to this record as it is now. Changes nothing, and does not wait. */
export const previewWorkflow = (steps: WorkflowStep[], record: WorkflowRecord, person: WorkflowPerson | null = null): WorkflowPreview[] =>
  preview(steps, { ...record, fields: { ...record.fields } }, person);
/** `record` is a copy that takes on each new status, as later conditions would find it. */
function preview(steps: WorkflowStep[], record: WorkflowRecord, person: WorkflowPerson | null): WorkflowPreview[] {
  return steps.flatMap((s): WorkflowPreview[] => {
    const line = (detail: string) => ({ stepId: s.id, kind: s.kind, detail });
    switch (s.kind) {
      case 'wait': return [line(`Would wait ${span(s.minutes)}`)];
      case 'wait_until': return [line(`Would wait until ${s.on}`)];
      case 'if': {
        const yes = matches(record, s);
        return [line(yes ? 'Yes' : 'No'), ...preview(yes ? s.then : s.else, record, person)];
      }
      case 'create_task': return [line(`Would add the task “${taskTitle(s.title, record)}”`)];
      case 'set_status':
        if (record.fields.status === 'converted') return [line('Would leave it as it is: the lead is converted')];
        record.fields.status = s.status;
        return [line(`Would set the status to ${s.status}`)];
      case 'add_tag': return [line('Would add the tag')];
      case 'assign_owner': return [line('Would set the owner')];
      case 'send_email': {
        const not = unsendable(person);
        return [line(not ? `Would send nothing: ${not}` : `Would email “${fill(s.subject, record, person!.name)}”`)];
      }
      case 'send_whatsapp': return [line('Would send the WhatsApp message, if they wrote to you there or agreed to it')];
      case 'tell_webhooks': return [line('Would tell your webhooks')];
    }
  });
}

/** Does one step. Returns what to log, steps to put in front of the rest, and when to go on if not now. */
async function act(tx: Tx, claim: Claim, record: WorkflowRecord, step: WorkflowStep): Promise<{ detail: string; first?: WorkflowStep[]; due?: SQL }> {
  const { workspace_id: workspaceId } = claim;
  switch (step.kind) {
    case 'wait': return { detail: `Wait of ${span(step.minutes)}`, due: sql`now() + make_interval(mins => ${step.minutes}::int)` };
    case 'wait_until': return {
      detail: `Wait until ${step.on}`,
      due: sql`(select greatest(now(), (${step.on}::date + time '09:00') at time zone known_time_zone(w.timezone)) from workspaces w where w.id = ${workspaceId})`,
    };
    case 'if': {
      const yes = matches(record, step);
      return { detail: yes ? 'Yes' : 'No', first: yes ? step.then : step.else };
    }
  }

  // The rest change records, so the publisher must still be allowed to.
  const [me] = rows<{ role: string | null }>(await tx.execute(sql`select app_role() as role`));
  if (me?.role !== 'owner' && me?.role !== 'admin' && me?.role !== 'member') {
    throw new StepError('The person who published this workflow can no longer change records here. Publish it again.');
  }
  const table = sql.identifier(WORKFLOW_RECORDS[record.type].table);
  const log = (action: string, type: string, id: string, fields?: string[]) => tx.insert(auditLogs).values({
    id: newId(), workspaceId, actorType: 'system', actorId: null, action, entityType: type, entityId: id, diff: { workflow: claim.workflow_id, ...(fields && { fields }) },
  });
  switch (step.kind) {
    case 'create_task': {
      const id = newId();
      const title = taskTitle(step.title, record);
      // Its owner may have left since; the task is then for nobody.
      const assigneeId = step.assign === 'owner' && record.ownerId && await memberLocked(tx, record.ownerId) ? record.ownerId : null;
      await tx.insert(tasks).values({
        id, workspaceId, title, priority: step.priority, assigneeId, createHash: randomBytes(32), [`${record.type}Id`]: record.id,
        dueOn: step.dueInDays === null ? null
          : sql`(select (now() at time zone known_time_zone(w.timezone))::date + ${step.dueInDays}::int from workspaces w where w.id = ${workspaceId})`,
      });
      await log('task.created', 'task', id);
      return { detail: `Added the task “${title}”` };
    }
    case 'set_status': {
      if (record.type !== 'lead') throw new StepError('Only a lead has a status to set');
      if (record.fields.status === step.status) return { detail: `The status was ${step.status} already` };
      const done = rows(await tx.execute(sql`update leads set status = ${step.status} where id = ${record.id} and deleted_at is null and status <> 'converted' returning id`));
      if (!done.length) return { detail: 'Left as it was: the lead is converted' };
      await log('lead.updated', 'lead', record.id, ['status']);
      return { detail: `Set the status to ${step.status}` };
    }
    case 'add_tag': {
      const links = record.type === 'lead' ? leadTags : record.type === 'contact' ? contactTags : null;
      if (!links) throw new StepError('Only a lead or contact can have tags');
      const [tag] = rows<{ name: string }>(await tx.execute(sql`select name from tags where id = ${step.tagId} for key share`));
      if (!tag) throw new StepError('The tag was deleted');
      const added = await tx.insert(links).values({ workspaceId, recordId: record.id, tagId: step.tagId }).onConflictDoNothing().returning({ tagId: links.tagId });
      if (added.length) await log('tags.applied', record.type, record.id);
      return { detail: added.length ? `Added the tag ${tag.name}` : `Had the tag ${tag.name} already` };
    }
    case 'assign_owner': {
      if (!WORKFLOW_RECORDS[record.type].owner) throw new StepError('This kind of record has no owner');
      if (!await memberLocked(tx, step.ownerId)) throw new StepError('The new owner is no longer in the team');
      if (record.ownerId === step.ownerId) return { detail: 'Had that owner already' };
      // A deal's open dialogs find out through its revision.
      await tx.execute(sql`update ${table} set owner_id = ${step.ownerId}${record.type === 'deal' ? sql`, revision = revision + 1` : sql``} where id = ${record.id} and deleted_at is null`);
      await log(`${record.type}.updated`, record.type, record.id, ['ownerId']);
      return { detail: 'Set the owner' };
    }
    case 'send_email': {
      const person = await workflowPerson(tx, record);
      // Anyone can fill in a form with someone else's address, again and again.
      if (person?.email && !person.stopped) person.full = await emailLimit(tx, 'workflow', person.email);
      const not = unsendable(person);
      if (not || !person?.email) return { detail: `Sent nothing: ${not}` };
      const subject = fill(step.subject, record, person.name).replace(/\s+/g, ' ').trim().slice(0, 200);
      const id = newId();
      // Named columns only: the role may not write the rest, not even as defaults.
      await tx.execute(sql`insert into emails (id, workspace_id, kind, to_email, subject, content, about_id, person_id, optional, created_by) values (${id}, ${workspaceId}, 'workflow', ${person.email}, ${subject},
        ${JSON.stringify({ heading: subject, lines: fill(step.body, record, person.name).split(/\n{2,}/) })}::jsonb, ${record.id}, ${person.id}, true, ${claim.actor_id})`);
      await log('email.queued', record.type, record.id);
      return { detail: `Queued the email “${subject}”` };
    }
    case 'send_whatsapp': {
      const person = await workflowPerson(tx, record);
      const phone = person?.phone;
      if (!phone || !/^\+[1-9]\d{6,14}$/.test(phone)) return { detail: 'Sent nothing: there is no phone number' };
      // Written for the number that is connected now, so no other takes its place meanwhile.
      await tx.execute(sql`select whatsapp_hold()`);
      const [t] = rows<{ name: string; language: string; body: string; footer: string | null; params: string[] }>(await tx.execute(sql`select t.name, t.language, t.body, t.footer, t.params
        from whatsapp_templates t join whatsapp_accounts a on a.workspace_id = t.workspace_id and a.id = t.account_id
        where t.id = ${step.templateId} and t.status = 'approved' and t.usable and not a.broken`));
      if (!t || t.params.length !== step.params.length) throw new StepError('Its WhatsApp template cannot be used now. Look at it in Settings, WhatsApp.');
      const params = t.params.map((name, i) => ({ name, text: oneLine(fill(step.params[i]!, record, person.name), 500) }));
      if (params.some((x) => !x.text)) return { detail: 'Sent nothing: a blank of the template would stay empty' };
      // An incoming message takes the same lock.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('whatsapp:' || ${workspaceId} || ${phone}, 0))`);
      const [found] = rows<{ id: string; wrote: boolean }>(await tx.execute(sql`select id, last_inbound_at is not null as wrote from conversations where phone = ${phone} for update`));
      const [said] = rows<{ state: 'in' | 'out' }>(await tx.execute(sql`select state from channel_consents where channel = 'whatsapp' and phone = ${phone}`));
      if (said?.state === 'out') return { detail: 'Sent nothing: they asked for no WhatsApp messages' };
      if (!said && !found?.wrote) return { detail: 'Sent nothing: they never wrote to you on WhatsApp or agreed to it' };
      // Closed, so that it does not bury the inbox. An answer opens it.
      await queueWhatsapp(tx, {
        found: found?.id ?? null, id: newId(), status: 'closed', assigneeId: null, messageId: newId(), workspaceId, authorId: claim.actor_id!, phone, name: person.name, contactId: person.contactId, leadId: record.type === 'lead' ? record.id : null,
        template: { name: t.name, language: t.language, params }, body: fillTemplate(t.body, params) + (t.footer ? `\n\n${t.footer}` : ''),
      });
      await log('whatsapp.queued', record.type, record.id);
      return { detail: `Queued the WhatsApp message “${t.name}”` };
    }
    case 'tell_webhooks': {
      // Named and counted as in the other webhooks: a proposal, and money in paise.
      const { value, total, ...rest } = record.fields;
      const paise = (v: string | number) => Math.round(Number(v) * 100);
      const about = { type: record.type === 'quote' ? 'proposal' : record.type, id: record.id, name: record.name, ownerId: record.ownerId, ...rest,
        ...(value != null && { valuePaise: paise(value) }), ...(total != null && { totalPaise: paise(total) }) };
      await become(tx, 'job_runner');
      const [told] = rows<{ n: number }>(await tx.execute(sql`select workflow_tell_webhooks(${claim.id}, ${step.id}, ${JSON.stringify(about)}::jsonb) as n`));
      return { detail: told!.n ? `Told ${told!.n} webhook${told!.n === 1 ? '' : 's'}` : 'No webhook listens for workflows yet' };
    }
  }
}

/** True while the person is a member, who then stays one until this step is written. */
async function memberLocked(tx: Tx, userId: string): Promise<boolean> {
  if (!rows(await tx.execute(sql`select id from memberships where user_id = ${userId}`)).length) return false;
  await tx.execute(sql`select member_lock(${userId})`);
  return true;
}

const become = (tx: Tx, role: 'app_user' | 'job_runner') => tx.execute(sql`select set_config('role', ${role}, true)`);

/** The next step of a run. True when there is another to take now. */
async function takeStep(db: Db, claim: Claim): Promise<boolean> {
  let step: WorkflowStep | undefined;
  try {
    return await withTenant(db, { workspaceId: claim.workspace_id, actorId: claim.actor_id }, async (tx) => {
      await become(tx, 'job_runner');
      const [run] = rows<Held>(await tx.execute(sql`select todo, subject_type, subject_id, chain from hold_workflow_run(${claim.id}, ${claim.lease})`));
      step = run?.todo[0];
      if (!run || !step) return false;
      await become(tx, 'app_user');
      // Whatever this changes must not start a workflow that led here.
      await tx.execute(sql`select set_config('app.workflow_chain', ${`{${run.chain.join(',')}}`}, true)`);
      const record = await loadWorkflowRecord(tx, run.subject_type, run.subject_id);
      if (!record) throw new StepError('The record was deleted');
      const { detail, first = [], due } = await act(tx, claim, record, step);
      const todo = [...first, ...run.todo.slice(1)];
      await become(tx, 'job_runner');
      // The time comes from tables the job role cannot read, so it is worked out before.
      await tx.execute(sql`select advance_workflow_run(${claim.id}, ${step.id}, ${step.kind}, ${detail}, ${JSON.stringify(todo)}::jsonb, ${due ? sql`${await at(tx, due)}::timestamptz` : sql`null`})`);
      return todo.length > 0 && !due;
    });
  } catch (err) {
    const known = err instanceof StepError;
    const message = known ? err.message : 'Something went wrong in this step';
    await asJobRunner(db, (tx) => tx.execute(sql`select fail_workflow_run(${claim.id}, ${claim.lease}, ${step?.id ?? '-'}, ${step?.kind ?? 'unknown'}, ${message}, ${known && err.final})`));
    return false;
  }
}

async function at(tx: Tx, when: SQL): Promise<string> {
  await become(tx, 'app_user');
  const [row] = rows<{ at: string }>(await tx.execute(sql`select (${when})::text as at`));
  await become(tx, 'job_runner');
  return row!.at;
}

/** Runs what is due until nothing is, or the time is up. Several workers may do so at once. */
export async function runWorkflows(db: Db, ms = 50_000): Promise<{ started: number; steps: number }> {
  const until = Date.now() + ms;
  const [o] = rows<{ n: number }>(await asJobRunner(db, (tx) => tx.execute(sql`select start_overdue_workflow_runs() as n`)));
  let steps = 0;
  while (Date.now() < until) {
    const claims = rows<Claim>(await asJobRunner(db, (tx) => tx.execute(sql`select id, workspace_id, workflow_id, actor_id, lease from claim_workflow_runs(60, ${`{${STEPS.join(',')}}`}::text[])`)));
    if (!claims.length) break;
    const queue = [...claims];
    // Three at a time: the worker keeps a connection free for its other jobs.
    await Promise.all([1, 2, 3].map(async () => {
      for (let claim = queue.shift(); claim; claim = queue.shift()) {
        do { steps++; } while (await takeStep(db, claim));
      }
    }));
  }
  return { started: o?.n ?? 0, steps };
}
