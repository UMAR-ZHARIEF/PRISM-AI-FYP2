-- =====================================================================
-- PRISM-AI - 0030_data_api_grants.sql
-- State the table access of the server and of signed-in users.
--
-- WHY: Supabase used to grant every new public table to the Data API
-- roles automatically. Newer projects do not, so a database built from
-- these migrations could answer "42501 permission denied" to the web
-- app and to server.js.
-- https://supabase.com/changelog/45329-breaking-change-tables-not-exposed-to-data-and-graphql-api-automatically
--
-- CHANGES:
--   (a) service_role (server.js, scripts): read and write on every app
--       table, plus the functions the server calls.
--   (b) authenticated (the web app): per table, only what an RLS policy
--       allows and the browser code uses. RLS still picks the rows.
--   (c) anon gets nothing: no page reads the database before sign-in.
--
-- PROFILES: never grant UPDATE on the whole table to authenticated.
-- 0026 limits it to three columns so users cannot change their own role.
--
-- LEFT OUT for authenticated, because only server.js uses them:
-- subject_teachers, school_holidays, engagement_records and
-- engagement_risk_scores. Browser code that starts to use one of them,
-- or a new operation on another table, needs a grant in a new migration.
--
-- Run after 0001-0026. Only adds access and removes none, so databases
-- that already have the old automatic grants do not change.
-- Safe to run twice.
-- =====================================================================

begin;

grant usage on schema public to authenticated, service_role;

-- (a) server ----------------------------------------------------------
grant select, insert, update, delete on
  public.profiles,
  public.years,
  public.subjects,
  public.class_sections,
  public.subject_teachers,
  public.students,
  public.parent_students,
  public.attendance_records,
  public.teacher_notes,
  public.audit_logs,
  public.notifications,
  public.school_events,
  public.ai_models,
  public.policy_documents,
  public.policy_acceptances,
  public.biometric_consents,
  public.app_settings,
  public.school_holidays,
  public.engagement_records,
  public.engagement_summaries,
  public.engagement_risk_scores
to service_role;

-- The only sequence: subjects.id. All other ids are uuids or typed in.
grant usage, select on sequence public.subjects_id_seq to service_role;

-- (b) signed-in users -------------------------------------------------
-- Read only
grant select on public.years                to authenticated;
grant select on public.subjects             to authenticated;
grant select on public.class_sections       to authenticated;
grant select on public.parent_students      to authenticated;
grant select on public.school_events        to authenticated;
grant select on public.ai_models            to authenticated;
grant select on public.policy_documents     to authenticated;
grant select on public.engagement_summaries to authenticated;

-- Read and write
grant select, insert, update, delete on public.students           to authenticated;
grant select, insert, update, delete on public.attendance_records to authenticated;
grant select, insert, update, delete on public.teacher_notes      to authenticated;
grant select, insert, update         on public.notifications      to authenticated;
grant select, insert, update         on public.biometric_consents to authenticated;
grant select, update                 on public.app_settings       to authenticated;

-- Browser code and the 0023 audit triggers both insert as the user.
grant select, insert on public.audit_logs to authenticated;

-- Read back only through has_accepted_current_policies().
grant insert on public.policy_acceptances to authenticated;

-- Same three columns as 0026, never the whole table.
grant select on public.profiles to authenticated;
grant update (full_name, phone, avatar_url) on public.profiles to authenticated;

-- Functions -----------------------------------------------------------
-- Postgres lets everyone run new functions unless a project turned that
-- off. RLS policies fail when the user may not run their helpers.
grant execute on function public.current_role()          to authenticated;
grant execute on function public.is_admin()              to authenticated;
grant execute on function public.is_staff()              to authenticated;
grant execute on function public.teacher_class_ids(uuid) to authenticated, service_role;

-- Called through rpc()
grant execute on function public.has_accepted_current_policies(uuid) to authenticated;
grant execute on function public.current_policy_version(text)        to service_role;
grant execute on function public.aggregate_engagement(uuid, date)    to service_role;

commit;
