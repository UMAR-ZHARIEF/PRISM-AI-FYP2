-- =====================================================================
-- PRISM-AI - 0026_lock_user_roles.sql
-- Only the server may decide a user's role.
--
-- WHY:
--   (a) handle_new_user() (0001) took the role from raw_user_meta_data,
--       which the person signing up fills in. A sign-up asking for
--       "admin" became an admin.
--   (b) profiles_update_self (0001) lets users update their own row, and
--       nothing limited the columns, so anyone signed in could set their
--       own role to "admin".
--
-- CHANGES:
--   (a) New accounts always start as 'parent'. server.js sets the real
--       role with the service-role key when an admin adds a user.
--   (b) Signed-in users may update only full_name, phone and avatar_url
--       on profiles. The service-role key is unaffected.
--
-- DEPLOY ORDER: update server.js first. With an older server, users
-- added in the Admin Panel would all become parents.
--
-- Existing roles are not changed. Safe to run twice.
-- =====================================================================

begin;

-- (a) sign-up ---------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, full_name, role)
  values (
    new.id,
    coalesce(nullif(new.raw_user_meta_data ->> 'full_name', ''), new.email),
    'parent'
  )
  on conflict (id) do nothing;

  return new;
end;
$$;

-- (b) own profile -----------------------------------------------------
revoke update on public.profiles from anon, authenticated;
grant update (full_name, phone, avatar_url) on public.profiles to authenticated;

commit;
