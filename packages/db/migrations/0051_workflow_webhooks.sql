-- 0051 · Workflows start on a booked meeting, and can tell webhooks (the rest of ticket 22).

alter table workflow_versions drop constraint workflow_versions_trigger_kind_check;
alter table workflow_versions add constraint workflow_versions_trigger_kind_check check (trigger_kind = any (array['lead_created', 'form_submitted', 'lead_status', 'lead_tagged', 'lead_booked',
  'contact_tagged', 'contact_booked', 'deal_stage', 'deal_won', 'quote_sent', 'project_done', 'invoice_overdue']));

/** A meeting is with a lead or a contact; the workflow is then about that person. Moving it starts nothing. */
create function workflows_on_booking() returns trigger
  language plpgsql volatile security definer
  set search_path = public, pg_temp
  as $$
begin
  if new.lead_id is not null then
    perform start_workflow_runs(new.workspace_id, 'lead_booked', new.page_id::text, 'lead', new.lead_id, new.id::text);
  else
    perform start_workflow_runs(new.workspace_id, 'contact_booked', new.page_id::text, 'contact', new.contact_id, new.id::text);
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
