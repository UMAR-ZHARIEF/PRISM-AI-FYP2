-- =====================================================================
-- PRISM-AI - 0036_limit_teacher_class_ids.sql
-- teacher_class_ids(uid) answers only for the caller's own account, or
-- for the server.
--
-- WHY: the function runs as its owner (SECURITY DEFINER), so it skips
-- RLS, and it never checked who was asking. Any signed-in user, parents
-- included, could call it with another teacher's id and get the ids of
-- that teacher's classes.
--
-- CHANGES:
--   (a) It returns rows only when uid is the caller's own auth.uid(), or
--       when the request runs as service_role. Anyone else gets an empty
--       result, not an error. The 0032 active-account checks stay.
--   (b) EXECUTE is taken away from public and anon, and granted again to
--       authenticated (RLS policies need it) and service_role.
--
-- HOW THE SERVER IS RECOGNISED: current_setting('role'), the role the
-- Data API switched to for this request. current_user cannot be used: in
-- a SECURITY DEFINER function it is the owner. A secret key (sb_secret_)
-- and the old service_role key both run as service_role. A signed-in
-- user's request runs as authenticated, and the role comes from a signed
-- token, so the user cannot change it.
--
-- NOT AFFECTED: every policy that uses the function passes auth.uid() and
-- is for authenticated only. server.js passes the teacher's id with its
-- secret key.
--
-- SQL EDITOR: a plain call there returns no rows, because it runs as
-- postgres with no signed-in user. To check the server's path, put in a
-- teacher's id and run this; it changes nothing and should list that
-- teacher's classes:
--
--   begin;
--   set local role service_role;
--   select * from public.teacher_class_ids('<teacher id>');
--   rollback;
--
-- DEPLOY ORDER: after 0032. Before or after server.js, either works.
-- Re-running 0006 or 0032 removes the caller check again (0006 also
-- removes the active-account checks), so run this file again after them.
--
-- The signature is unchanged, so the policies stay in place.
-- Safe to run twice.
-- =====================================================================

begin;

-- A null on either side of a comparison is not true, so it gives no rows.
create or replace function public.teacher_class_ids(uid uuid)
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select cs.id
    from public.class_sections cs
   where (uid = auth.uid() or current_setting('role', true) = 'service_role')
     and cs.homeroom_teacher_id = uid
     and exists (select 1 from public.profiles p where p.id = uid and p.is_active)
  union
  select cs.id
    from public.subject_teachers st
    join public.class_sections cs on cs.year_num = st.year_num
   where (uid = auth.uid() or current_setting('role', true) = 'service_role')
     and st.teacher_id = uid
     and exists (select 1 from public.profiles p where p.id = uid and p.is_active);
$$;

revoke execute on function public.teacher_class_ids(uuid) from public, anon;
grant execute on function public.teacher_class_ids(uuid) to authenticated, service_role;

commit;
