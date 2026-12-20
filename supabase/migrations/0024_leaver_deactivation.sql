-- 0024_leaver_deactivation.sql
-- Leaver deactivation: profiles.is_active plus a database sign-in block, so a
-- deactivated user cannot start a new session. Deactivation keeps every
-- record: attendance, feelings, notes, links. Nothing is deleted.

-- 1. The flag itself. Every existing profile becomes active; the admin
--    screen (next wave) flips it to false for leavers.
alter table public.profiles
  add column if not exists is_active boolean not null default true;

-- 2. Sign-in block at the database. GoTrue inserts one auth.sessions row for
--    every new session; the BEFORE INSERT trigger rejects the insert when
--    the user's profile has is_active false. Open sessions are ended by the
--    admin signout route (server.js); this trigger is the backstop that also
--    stops a fresh sign-in once the old token expires.
--    SECURITY DEFINER is required: the insert runs as the auth service role,
--    which cannot read public.profiles on its own (same shape as the
--    handle_new_user trigger in 0001).
drop trigger if exists trg_block_inactive_signin on auth.sessions;
drop function if exists public.block_inactive_signin();

create or replace function public.block_inactive_signin()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (
    select 1
    from public.profiles
    where id = new.user_id
      and is_active = false
  ) then
    raise exception 'This account is deactivated. Ask the school administrator.';
  end if;
  return new;
end;
$$;

create trigger trg_block_inactive_signin
  before insert on auth.sessions
  for each row execute function public.block_inactive_signin();

-- 3. Guard (a deactivated profile may not stay the homeroom teacher of a
--    class) is intentionally NOT written in SQL: the deactivate screen asks
--    for the new homeroom teacher in the same step, and the PATCH status
--    route applies the reassignment before flipping is_active.
