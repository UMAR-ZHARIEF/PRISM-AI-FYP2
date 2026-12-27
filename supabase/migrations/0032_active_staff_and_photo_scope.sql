-- =====================================================================
-- PRISM-AI - 0032_active_staff_and_photo_scope.sql
-- A deactivated account loses its access at once, and only admins read
-- pupil photos straight from the bucket.
--
-- WHY:
--   (a) 0024 blocks new sign-ins for a deactivated account, but a session
--       that was already open kept its full access until its token expired,
--       because the RLS helpers never looked at profiles.is_active.
--   (b) 0031 lets every teacher read every photo in the bucket, not only
--       those of their own pupils.
--
-- CHANGES:
--   (a) current_role(), is_admin() and teacher_class_ids() ignore a
--       deactivated account. is_staff() (0006) calls current_role(), so it
--       follows without being replaced. For a deactivated account
--       current_role() is null, as it already is for a user with no
--       profile row.
--   (b) Some policies only compare auth.uid() with a column (own notes,
--       own messages, a parent's children) and call no helper. A
--       restrictive "active_account_only" policy on those eight tables
--       is ANDed with the existing policies, which stay as they are.
--   (c) student_photos_read now requires is_admin().
--
-- STILL ALLOWED for a deactivated account:
--   - reading its own profile row: the web app reads is_active there to
--     sign the user out. Changing that row is blocked.
--   - years, subjects, school_events, policy_documents: the same for
--     everyone signed in, no personal data.
--   - its own policy_acceptances: its own consent record, no pupil data.
--
-- PARENTS: active parents see no change. Deactivating works for any role,
-- so a deactivated parent also loses access to the children's data.
--
-- PHOTOS: the Students page shows them through signed links from
-- POST /api/student-photos/links, made with the service-role key. Only
-- admins use the bucket directly (upload, replace, delete), and those
-- operations also need read access. Links already handed out keep working
-- until they expire (one hour).
--
-- NOT AFFECTED: the service-role key bypasses RLS. server.js calls
-- teacher_class_ids(uid) with that key, so the function checks the account
-- in uid, not the caller; a deactivated teacher gets no classes.
--
-- DEPLOY ORDER: before or after server.js, either works. This file does
-- not limit what server.js returns: its own checks must do that.
-- Needs 0024 and 0031. Re-running 0001, 0006, 0025 or 0031 undoes parts
-- of this file, so run it again after them.
--
-- Signatures are unchanged, so the policies that use the functions and
-- the 0030 grants stay in place. Safe to run twice.
-- =====================================================================

begin;

-- (a) helpers ---------------------------------------------------------
-- SECURITY DEFINER lets them read profiles without going through its
-- policies, which would otherwise recurse.
create or replace function public.current_role()
returns public.user_role
language sql
stable
security definer
set search_path = public
as $$
  select role from public.profiles where id = auth.uid() and is_active;
$$;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin' and is_active
  );
$$;

create or replace function public.teacher_class_ids(uid uuid)
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select cs.id
    from public.class_sections cs
   where cs.homeroom_teacher_id = uid
     and exists (select 1 from public.profiles p where p.id = uid and p.is_active)
  union
  select cs.id
    from public.subject_teachers st
    join public.class_sections cs on cs.year_num = st.year_num
   where st.teacher_id = uid
     and exists (select 1 from public.profiles p where p.id = uid and p.is_active);
$$;

-- (b) policies that call no helper ------------------------------------
-- current_role() is null only for a deactivated or missing profile, so
-- this passes for every active admin, teacher and parent.

-- Own row stays readable; the WITH CHECK blocks changing it.
drop policy if exists active_account_only on public.profiles;
create policy active_account_only on public.profiles
  as restrictive for all to authenticated
  using (id = auth.uid() or (select public.current_role()) is not null)
  with check ((select public.current_role()) is not null);

drop policy if exists active_account_only on public.students;
create policy active_account_only on public.students
  as restrictive for all to authenticated
  using ((select public.current_role()) is not null)
  with check ((select public.current_role()) is not null);

drop policy if exists active_account_only on public.parent_students;
create policy active_account_only on public.parent_students
  as restrictive for all to authenticated
  using ((select public.current_role()) is not null)
  with check ((select public.current_role()) is not null);

drop policy if exists active_account_only on public.class_sections;
create policy active_account_only on public.class_sections
  as restrictive for all to authenticated
  using ((select public.current_role()) is not null)
  with check ((select public.current_role()) is not null);

drop policy if exists active_account_only on public.attendance_records;
create policy active_account_only on public.attendance_records
  as restrictive for all to authenticated
  using ((select public.current_role()) is not null)
  with check ((select public.current_role()) is not null);

drop policy if exists active_account_only on public.teacher_notes;
create policy active_account_only on public.teacher_notes
  as restrictive for all to authenticated
  using ((select public.current_role()) is not null)
  with check ((select public.current_role()) is not null);

drop policy if exists active_account_only on public.notifications;
create policy active_account_only on public.notifications
  as restrictive for all to authenticated
  using ((select public.current_role()) is not null)
  with check ((select public.current_role()) is not null);

drop policy if exists active_account_only on public.biometric_consents;
create policy active_account_only on public.biometric_consents
  as restrictive for all to authenticated
  using ((select public.current_role()) is not null)
  with check ((select public.current_role()) is not null);

-- (c) photos ----------------------------------------------------------
drop policy if exists student_photos_read on storage.objects;
create policy student_photos_read on storage.objects
  for select to authenticated
  using (bucket_id = 'student-photos' and public.is_admin());

commit;
