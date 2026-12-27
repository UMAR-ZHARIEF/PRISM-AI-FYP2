-- =====================================================================
-- PRISM-AI - 0026_attendance_notices.sql
-- New table public.attendance_notices: the durable marker for the
-- attendance notices to parents (late arrivals and absences). The
-- notice module (server/attendance-notices.js, run by the 60 s
-- scheduler in server/server.js) reads it to know what has already
-- gone out today and inserts one row when a bell and its email have
-- been sent to one parent about one pupil:
--   id           uuid pk, default gen_random_uuid().
--   student_id   uuid, not null, the pupil; cascade on pupil delete.
--   date         date, not null, the local school day of the notice.
--   kind         text, not null: 'late' or 'absent'.
--   parent_id    uuid, not null, the parent the notice went to;
--                cascade on profile delete.
--   email        text, nullable, the parent email address used.
--   bell_sent    boolean, not null, default false: the bell row was
--                written to notifications.
--   email_state  text, not null: 'none' (parent has no email, bell
--                only), 'dry' (no transport configured, logged only),
--                'sent', 'failed'.
--   corrected_at timestamptz, nullable: set when the pupil's status
--                changed after the notice and the correction was
--                handled (sent, or marked corrected without sending
--                because the notice itself was never sent).
--   created_at   timestamptz, not null, default now().
--
-- WHY: the scheduler tick fires every 60 s, so "notice each parent
-- once per pupil per day per kind, and handle a correction once"
-- needs a durable marker; without one a server restart would re-send
-- the whole day. The unique constraint (student_id, date, kind,
-- parent_id) makes that rule database-level, not just code-level. A
-- correction reuses the same row (corrected_at) instead of a second
-- row, so one notice can only ever be corrected once.
--
-- No row level security policies: only the server, holding the
-- service role key, reads and writes this table, and the service role
-- bypasses RLS. Clients never query it directly (parents see the bell
-- rows in notifications and the emails instead). RLS is still enabled
-- so the table stays closed to every authenticated role by default.
--
-- Idempotent: CREATE TABLE IF NOT EXISTS, CREATE INDEX IF NOT EXISTS
-- and ENABLE ROW LEVEL SECURITY are all safe to re-run against fresh
-- and already-migrated databases.
-- =====================================================================

create table if not exists public.attendance_notices (
  id           uuid primary key default gen_random_uuid(),
  student_id   uuid not null references public.students(id) on delete cascade,
  date         date not null,
  kind         text not null check (kind in ('late', 'absent')),
  parent_id    uuid not null references public.profiles(id) on delete cascade,
  email        text,
  bell_sent    boolean not null default false,
  email_state  text not null check (email_state in ('none', 'dry', 'sent', 'failed')),
  corrected_at timestamptz,
  created_at   timestamptz not null default now(),
  unique (student_id, date, kind, parent_id)
);

create index if not exists attendance_notices_date_idx
  on public.attendance_notices (date);

alter table public.attendance_notices enable row level security;
