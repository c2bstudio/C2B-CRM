-- 0013 · Settings → Profile: details people add after sign-up.
--
-- Sign-up asks only for what an account needs (name, email, password). The
-- profile page collects the rest later, as HubSpot and Pipedrive do:
-- job title, phone, a personal time zone (null = the workspace's) and a date
-- format. Colleagues in the same workspace can see these (users_visible,
-- 0003), like a team directory; only the person can change them
-- (users_update_self).
--
-- auth_my_password_hash() lets the API check the current password before a
-- change. The app role cannot read password_hash, and the function returns
-- only the acting user's own hash.

alter table users
  add column job_title   text check (char_length(job_title) <= 100),
  add column phone       text check (phone ~ '^\+[1-9][0-9]{6,14}$'),
  add column timezone    text check (char_length(timezone) <= 64),
  add column date_format text not null default 'dd/mm/yyyy'
    check (date_format in ('dd/mm/yyyy', 'mm/dd/yyyy', 'yyyy-mm-dd'));

grant select (job_title, phone, timezone, date_format) on users to app_user;
grant update (job_title, phone, timezone, date_format) on users to app_user;

create function auth_my_password_hash() returns text
  language sql stable security definer
  set search_path = public, pg_temp
  as $$ select u.password_hash from users u where u.id = app_actor_id() and u.deleted_at is null $$;
alter function auth_my_password_hash() owner to auth_definer;
revoke all on function auth_my_password_hash() from public;
grant execute on function auth_my_password_hash() to app_user;
