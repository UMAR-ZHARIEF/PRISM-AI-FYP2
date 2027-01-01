-- =====================================================================
-- PRISM-AI - 0029_audit_delete_and_notes.sql
-- Log two more kinds of browser-made changes in audit_logs, closing
-- the gap found by clicks on 2026-12-29: deleting a pupil's one-day
-- attendance record ("Delete record" on the pupil page) and writing,
-- editing or deleting a teacher note produced no audit row, although
-- the Audit Trail page says it covers every pupil change.
--
-- WHY: migration 0023 logs manual attendance marks and student adds
-- or edits with AFTER triggers. It never touched attendance_records
-- DELETE or the teacher_notes table, so the four writes this file
-- covers were invisible to the trail.
--
-- ACTIONS (all with target_type 'student' and target_id = the pupil's
-- id, matching 0023's student.add / student.edit rows):
--   attendance.delete on attendance_records DELETE: metadata keeps
--     the deleted day's date, status and marked_by.
--   note.create / note.update / note.delete on teacher_notes
--     INSERT / UPDATE / DELETE: metadata keeps the note id and body.
-- The Audit Trail renders actions verbatim and metadata as raw JSON,
-- so no front-end change is needed. Rows with target_type 'student'
-- appear under the All tab with the Student badge, exactly like
-- 0023's student rows.
--
-- RLS: the trigger functions are SECURITY INVOKER (as in 0023), so
-- the insert into audit_logs runs as the signed-in browser user and
-- passes audit_logs_insert_auth (0021: public.is_staff() and actor_id
-- = auth.uid()) because the trigger writes actor_id = auth.uid().
-- Service-role writes (the AI camera bridge, server.js) bypass RLS
-- and have auth.uid() null, so the guard below skips them, matching
-- 0023.
--
-- Both functions never raise: a logging failure must never block the
-- delete or the note, so every insert into audit_logs is wrapped in
-- an exception handler that swallows the error.
--
-- Idempotent: create or replace function plus drop trigger if exists,
-- safe to re-run, in the style of 0023.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- teacher_notes: 'note.create' on INSERT, 'note.update' on UPDATE,
-- 'note.delete' on DELETE, by a signed-in person (auth.uid() not null).
-- target_id is the pupil; metadata keeps the note id and its body.
-- OLD is referenced only on the DELETE branch (unassigned on INSERT).
-- ---------------------------------------------------------------------
create or replace function public.audit_note_change()
returns trigger
language plpgsql
as $$
begin
  if auth.uid() is not null then
    begin
      if tg_op = 'DELETE' then
        insert into public.audit_logs (actor_id, action, target_type, target_id, metadata)
        values (
          auth.uid(),
          'note.delete',
          'student',
          old.student_id::text,
          jsonb_build_object('note_id', old.id, 'body', old.body)
        );
      else
        insert into public.audit_logs (actor_id, action, target_type, target_id, metadata)
        values (
          auth.uid(),
          case when tg_op = 'INSERT' then 'note.create' else 'note.update' end,
          'student',
          new.student_id::text,
          jsonb_build_object('note_id', new.id, 'body', new.body)
        );
      end if;
    exception when others then
      -- never block the note because logging failed
      null;
    end;
  end if;
  -- AFTER trigger: the return value is ignored, logging never alters the row
  return null;
end;
$$;

-- ---------------------------------------------------------------------
-- attendance_records: 'attendance.delete' on DELETE by a signed-in
-- person. target_id is the pupil; metadata keeps the deleted day's
-- date, status and marked_by (mirroring 0023's manual_mark metadata).
-- ---------------------------------------------------------------------
create or replace function public.audit_attendance_delete()
returns trigger
language plpgsql
as $$
begin
  if auth.uid() is not null then
    begin
      insert into public.audit_logs (actor_id, action, target_type, target_id, metadata)
      values (
        auth.uid(),
        'attendance.delete',
        'student',
        old.student_id::text,
        jsonb_build_object(
          'date',      old.date,
          'status',    old.status,
          'marked_by', old.marked_by
        )
      );
    exception when others then
      -- never block the delete because logging failed
      null;
    end;
  end if;
  return null;
end;
$$;

-- ---------------------------------------------------------------------
-- Triggers. AFTER so logging can never change the outcome; the UPDATE
-- trigger only fires when the row really changed. No WHEN on the
-- DELETE triggers (there is no new row to compare).
-- ---------------------------------------------------------------------
drop trigger if exists trg_audit_note_ins on public.teacher_notes;
create trigger trg_audit_note_ins
  after insert on public.teacher_notes
  for each row execute function public.audit_note_change();

drop trigger if exists trg_audit_note_upd on public.teacher_notes;
create trigger trg_audit_note_upd
  after update on public.teacher_notes
  for each row
  when (old.* is distinct from new.*)
  execute function public.audit_note_change();

drop trigger if exists trg_audit_note_del on public.teacher_notes;
create trigger trg_audit_note_del
  after delete on public.teacher_notes
  for each row execute function public.audit_note_change();

drop trigger if exists trg_audit_attendance_del on public.attendance_records;
create trigger trg_audit_attendance_del
  after delete on public.attendance_records
  for each row execute function public.audit_attendance_delete();

commit;
