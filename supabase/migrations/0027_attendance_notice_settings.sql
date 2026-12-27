-- =====================================================================
-- PRISM-AI - 0027_attendance_notice_settings.sql
-- Four new app_settings columns for the attendance notices to parents
-- (server/attendance-notices.js, run by the 60 s scheduler in
-- server/server.js) and the Admin Panel "Attendance notices to
-- parents" card:
--   late_notice_enabled   boolean default false: the LATE arrivals
--                         switch; when false no late notice is sent.
--   late_notice_time      text, nullable: local HH:MM typed by the
--                         administrator; no time is fixed in code.
--   absent_notice_enabled boolean default false: the ABSENCES switch.
--   absent_notice_time    text, nullable: local HH:MM; when it is
--                         reached, pupils with no mark in classes
--                         that already have a mark that day are
--                         marked absent automatically, and their
--                         notices go out in the same tick.
--
-- WHY: the two switches and their times replace the old daily absence
-- email digest. The digest was REMOVED on the user's order of
-- 2026-12-27 (code, route, settings, columns), so its three columns
-- absence_email_enabled, absence_email_cutoff and
-- absence_email_last_sent (added by 0016) go, and its idempotence
-- marker goes with them. The new notice module keeps idempotence in
-- the attendance_notices table (0026) instead.
--
-- Text (not `time`) for the two notice times because the server only
-- parses 'HH:MM' and the Admin Panel edits them as plain text (same
-- reasoning as 0016's cutoff). Both times are typed by the
-- administrator; nothing is hardcoded.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS, DROP COLUMN IF EXISTS and the
-- INSERT-if-missing seed of the single row (id=1, same seed as 0005
-- and 0016) are all safe to re-run against fresh and already-migrated
-- databases.
-- =====================================================================

alter table public.app_settings
  add column if not exists late_notice_enabled   boolean default false,
  add column if not exists late_notice_time      text,
  add column if not exists absent_notice_enabled boolean default false,
  add column if not exists absent_notice_time    text;

-- The digest is gone: drop its three columns (0016) in order.
alter table public.app_settings
  drop column if exists absence_email_enabled,
  drop column if exists absence_email_cutoff,
  drop column if exists absence_email_last_sent;

-- Guarantee the single settings row exists so the notice scheduler
-- and the Admin Panel always have a row to read/update (same seed as
-- 0016).
insert into public.app_settings (id) values (1)
on conflict (id) do nothing;
