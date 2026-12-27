-- =====================================================================
-- PRISM-AI - 0035_drop_unused_functions.sql
-- Removes four old helper functions that nothing uses any more.
--
-- WHY: they run as their owner (SECURITY DEFINER), so they skip RLS, and
-- Postgres lets everyone run a new function unless a project turned that
-- off. Three of them do not check who may ask about the id they are given:
--   get_teacher_class_section_ids(uuid), get_teacher_student_ids(uuid)
--     (0005): return the class or student ids of any teacher id.
--   has_biometric_consent(uuid) (0003): answers for any student id, and
--     says yes when a newer "no" follows a yes that was not revoked.
-- The fourth, is_admin_or_assistant() (0005), only looks at the caller,
-- but still accepts the removed assistant role and, unlike the 0032
-- helpers, deactivated accounts.
--
-- NOT AFFECTED: tables, rows and policies. 0006 replaced all five 0005
-- policies that used these functions with is_admin(), current_role() and
-- teacher_class_ids(). No policy ever used has_biometric_consent(), and
-- the web app, server.js, scripts and ai-service call none of the four.
--
-- DEPLOY ORDER: before or after server.js, either works. Needs 0006.
--
-- SAFETY: no CASCADE, on purpose. If a policy, view, trigger or default
-- still uses one of them, Postgres refuses and the whole file rolls back.
-- It does NOT notice calls inside function bodies stored as text, or
-- calls from outside the database. Check for the first kind beforehand:
--
--   with f as (
--     select oid, proname from pg_proc
--      where pronamespace = 'public'::regnamespace
--        and proname in ('get_teacher_student_ids',
--                        'get_teacher_class_section_ids',
--                        'is_admin_or_assistant', 'has_biometric_consent')
--   )
--   select f.oid::regprocedure::text as function,
--          pg_describe_object(d.classid, d.objid, d.objsubid) as used_by
--     from f join pg_depend d
--       on d.refclassid = 'pg_proc'::regclass and d.refobjid = f.oid
--   union all
--   select f.oid::regprocedure::text,
--          'body of ' || p.oid::regprocedure::text
--     from f join pg_proc p
--       on p.oid <> f.oid and p.prosrc ~ ('\m' || f.proname || '\M');
--
-- Expected: one row, get_teacher_class_section_ids(uuid) used by the body
-- of get_teacher_student_ids(uuid). Both are dropped here. After this
-- file: no rows.
--
-- RE-RUNNING OLD FILES: 0003 creates has_biometric_consent() again. 0005
-- creates the other three again and also puts back its old policies, so
-- this file then fails until 0006 has run again. After re-running either,
-- run the later files again in order, as supabase/README.md says, ending
-- with this one.
--
-- Safe to run twice.
-- =====================================================================

begin;

-- The caller goes before the function it calls.
drop function if exists public.get_teacher_student_ids(uuid);
drop function if exists public.get_teacher_class_section_ids(uuid);
drop function if exists public.is_admin_or_assistant();
drop function if exists public.has_biometric_consent(uuid);

commit;
