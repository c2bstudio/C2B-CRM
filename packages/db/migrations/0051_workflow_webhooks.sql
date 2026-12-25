-- 0051 · Workflows start on a booked meeting, and can tell webhooks (the rest of ticket 22).

alter table workflow_versions drop constraint workflow_versions_trigger_kind_check;
alter table workflow_versions add constraint workflow_versions_trigger_kind_check check (trigger_kind = any (array['lead_created', 'form_submitted', 'lead_status', 'lead_tagged', 'lead_booked',
  'contact_tagged', 'deal_stage', 'deal_won', 'quote_sent', 'project_done', 'invoice_overdue']));

/**
 * Only for the lead this booking made. Anyone can type the address of someone the workspace knows: such a meeting is
 * put with that person and the team told, but it changes nothing about them and sends nothing out. Moving it starts nothing.
 */
create function workflows_on_booking() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  -- now() is when the transaction began, so the same moment means made in this one.
  if exists (select from leads l where l.workspace_id = new.workspace_id and l.id = new.lead_id and l.created_at = now()) then
    perform start_workflow_runs(new.workspace_id, 'lead_booked', new.page_id::text, 'lead', new.lead_id, new.id::text);
  end if;
  return null;
end $$;
alter function workflows_on_booking() owner to auth_definer;
revoke all on function workflows_on_booking() from public;
create trigger trg_bookings_workflows after insert on bookings for each row execute function workflows_on_booking();

/** A step tells every webhook that listens for it. The worker calls this for a run it holds; answers how many will hear. */
create function workflow_tell_webhooks(p_run uuid, p_step text, p_record jsonb) returns integer
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
declare
  event uuid := gen_random_uuid();
  told integer;
begin
  insert into webhook_deliveries (id, workspace_id, webhook_id, event_id, event, data)
    select gen_random_uuid(), h.workspace_id, h.id, event, 'workflow.step',
      jsonb_build_object('workflow', jsonb_build_object('id', w.id, 'name', w.name), 'step', p_step, 'record', p_record)
    from workflow_runs r join workflows w on w.workspace_id = r.workspace_id and w.id = r.workflow_id
    join webhooks h on h.workspace_id = r.workspace_id and h.active and h.deleted_at is null and 'workflow.step' = any (h.events)
    where r.id = p_run and r.status = 'waiting' order by h.id for share of h;
  get diagnostics told = row_count;
  return told;
end $$;
alter function workflow_tell_webhooks(uuid, text, jsonb) owner to auth_definer;
revoke all on function workflow_tell_webhooks(uuid, text, jsonb) from public;
grant execute on function workflow_tell_webhooks(uuid, text, jsonb) to job_runner;

/**
 * Due runs for a worker that knows these kinds of step. While a deploy is under way the previous worker still runs: it
 * would fail a run for good over a step it has never heard of, so it is only given runs it can finish.
 */
create function claim_workflow_runs(p_limit integer, p_steps text[])
  returns table (id uuid, workspace_id uuid, workflow_id uuid, actor_id uuid, lease integer)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$
    -- A run that began while its workflow was being deleted was not there yet for the delete to stop.
    with orphans as (
      update workflow_runs r set status = 'stopped', finished_at = now(), locked_until = null
      from workflows w
      where w.workspace_id = r.workspace_id and w.id = r.workflow_id and w.deleted_at is not null and r.status = 'waiting' and r.due_at <= now()
    ), due as (
      select r.id, row_number() over (partition by r.workspace_id order by r.due_at, r.id) as nth, r.due_at
      from workflow_runs r join workflows w on w.workspace_id = r.workspace_id and w.id = r.workflow_id and w.deleted_at is null
      where r.status = 'waiting' and r.due_at <= now() and (r.locked_until is null or r.locked_until < now())
        -- Steps inside conditions as well.
        and not exists (select from jsonb_path_query(r.todo, '$.**.kind') k where not (k #>> '{}') = any (p_steps))
    ), taken as (
      select r.id from workflow_runs r
      where r.id in (select d.id from due d where d.nth <= 50 order by d.nth, d.due_at limit least(p_limit, 500))
        -- Looked at again under the lock: another worker may have taken it meanwhile.
        and r.status = 'waiting' and r.due_at <= now() and (r.locked_until is null or r.locked_until < now())
      for update skip locked
    )
    update workflow_runs r set locked_until = now() + interval '5 minutes', lease = r.lease + 1
    from taken, workflow_versions v
    where r.id = taken.id and v.workspace_id = r.workspace_id and v.workflow_id = r.workflow_id and v.version = r.version
    returning r.id, r.workspace_id, r.workflow_id, v.published_by, r.lease
  $$;
alter function claim_workflow_runs(integer, text[]) owner to auth_definer;
revoke all on function claim_workflow_runs(integer, text[]) from public;
grant execute on function claim_workflow_runs(integer, text[]) to job_runner;
/** How the worker from before this migration asks: these are the steps it knows. */
create or replace function claim_workflow_runs(p_limit integer)
  returns table (id uuid, workspace_id uuid, workflow_id uuid, actor_id uuid, lease integer)
  language sql volatile security definer
  set search_path = public, pg_temp
  as $$ select * from claim_workflow_runs(p_limit, array['wait', 'wait_until', 'if', 'create_task', 'set_status', 'add_tag', 'assign_owner']) $$;
