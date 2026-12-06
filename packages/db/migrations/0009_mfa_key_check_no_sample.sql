-- 0009 · Fix from the sixth review of the Phase 0 PR (2026-12-06).
--
-- auth_mfa_key_sample() (0008) let the app role read another user's sealed
-- TOTP secret before the first start recorded the key: a definer function
-- acting on a user other than app_actor_id(). It is replaced by a yes/no
-- question that returns no secret. If 2FA users exist and no key is
-- recorded, the API now refuses to start unless the operator confirms, with
-- MFA_RECORD_KEY=true, that the configured key is the original one.

drop function auth_mfa_key_sample();

-- True only while no key is recorded and someone already uses 2FA.
create function auth_mfa_key_unrecorded_with_users() returns boolean
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select not exists (select 1 from mfa_key_check)
       and exists (select 1 from users u where u.mfa_enabled and u.deleted_at is null)
  $$;
alter function auth_mfa_key_unrecorded_with_users() owner to auth_definer;
revoke all on function auth_mfa_key_unrecorded_with_users() from public;
grant execute on function auth_mfa_key_unrecorded_with_users() to app_user;
