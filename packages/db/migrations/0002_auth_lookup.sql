-- 0002 · Workspace lookup for sign-in.
-- At sign-in no workspace is known yet, so memberships (protected by RLS)
-- read as empty. This narrow function returns only the signed-in user's own
-- workspaces and roles. SECURITY DEFINER runs it as the table owner; the
-- fixed search_path stops a caller from shadowing objects.
create or replace function auth_user_workspaces(p_user_id uuid)
  returns table (workspace_id uuid, role text, joined_at timestamptz)
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select m.workspace_id, m.role, m.created_at
    from memberships m
    join workspaces w on w.id = m.workspace_id and w.deleted_at is null
    where m.user_id = p_user_id
    order by m.created_at
  $$;

revoke all on function auth_user_workspaces(uuid) from public;
grant execute on function auth_user_workspaces(uuid) to app_user;
