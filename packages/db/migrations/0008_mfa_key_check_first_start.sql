-- 0008 · Fixes from the fifth review of the Phase 0 PR (2026-12-06).
--
-- 1. The first API start after 0007 recorded whatever MFA_ENCRYPTION_KEY it
--    was given. On a database that already has 2FA users, a wrong key would
--    be recorded, and the right one refused afterwards. The API now tests
--    the key against one stored secret before recording it, read through
--    auth_mfa_key_sample(). That function answers only while nothing is
--    recorded yet (the first start), and returns ciphertext only, which is
--    useless without the key the API already holds.
-- 2. The key_check policy names the singleton row instead of `true`.

create function auth_mfa_key_sample() returns bytea
  language sql stable security definer
  set search_path = public, pg_temp
  as $$
    select u.mfa_secret from users u
    where u.mfa_secret is not null and u.mfa_enabled and u.deleted_at is null
      and not exists (select 1 from mfa_key_check)
    limit 1
  $$;
grant select on mfa_key_check to auth_definer;
create policy auth_definer_read on mfa_key_check for select to auth_definer using (true);
alter function auth_mfa_key_sample() owner to auth_definer;
revoke all on function auth_mfa_key_sample() from public;
grant execute on function auth_mfa_key_sample() to app_user;

drop policy key_check on mfa_key_check;
create policy key_check on mfa_key_check to app_user using (id = 1) with check (id = 1);
