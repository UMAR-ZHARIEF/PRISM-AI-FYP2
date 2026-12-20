-- 0023_audit_manual_actions.sql
-- Log manual actions done straight from the browser in audit_logs: manual
-- attendance marks and student (pupil) adds or edits by a signed-in person.
-- Service-role writes (the AI camera bridge, server.js) are never logged.

-- Both trigger functions never raise: a logging failure must never block the
-- mark or the edit, so every insert into audit_logs is wrapped in an
-- exception handler that swallows the error.

begin;

-- ---------------------------------------------------------------------
-- attendance_records: action 'attendance.manual_mark' for INSERT or UPDATE
-- by a person (auth.uid() not null). The camera bridge and server.js write
-- with the service-role key, so auth.uid() is null there and nothing is
-- logged. target_id is the student, metadata keeps the mark's date, status
-- and marked_at (attendance_records has marked_at and no created_at).
-- ---------------------------------------------------------------------
create or replace function public.audit_manual_mark()
returns trigger
language plpgsql
as $$
begin
  if auth.uid() is not null then
    begin
      insert into public.audit_logs (actor_id, action, target_type, target_id, metadata)
      values (
        auth.uid(),
        'attendance.manual_mark',
        'attendance',
        new.student_id::text,
        jsonb_build_object(
          'date', new.date,
          'status', new.status,
          'marked_at', new.marked_at
        )
      );
    exception when others then
      -- never block the mark because logging failed
      null;
    end;
  end if;
  -- AFTER trigger: the return value is ignored, logging never alters the row
  return null;
end;
$$;

-- ---------------------------------------------------------------------
-- students: 'student.add' on INSERT, 'student.edit' on UPDATE, by a signed-in
-- person. metadata.changed lists the column names that changed (on INSERT,
-- every column of the new row).
-- ---------------------------------------------------------------------
create or replace function public.audit_student_edit()
returns trigger
language plpgsql
as $$
declare
  changed text[];
begin
  if auth.uid() is not null then
    if tg_op = 'INSERT' then
      select coalesce(array_agg(k order by k), '{}'::text[])
        into changed
        from jsonb_object_keys(to_jsonb(new)) as k;
    else
      select coalesce(array_agg(n.key order by n.key), '{}'::text[])
        into changed
        from jsonb_each(to_jsonb(new)) as n
        join jsonb_each(to_jsonb(old)) as o on o.key = n.key
       where n.value is distinct from o.value;
    end if;

    begin
      insert into public.audit_logs (actor_id, action, target_type, target_id, metadata)
      values (
        auth.uid(),
        case when tg_op = 'INSERT' then 'student.add' else 'student.edit' end,
        'student',
        new.id::text,
        jsonb_build_object('changed', changed)
      );
    exception when others then
      -- never block the edit because logging failed
      null;
    end;
  end if;
  -- AFTER trigger: the return value is ignored, logging never alters the row
  return null;
end;
$$;

-- ---------------------------------------------------------------------
-- Triggers. AFTER so logging can never change the outcome; the UPDATE
-- triggers only fire when the row really changed.
-- ---------------------------------------------------------------------
drop trigger if exists trg_audit_manual_mark_ins on public.attendance_records;
create trigger trg_audit_manual_mark_ins
  after insert on public.attendance_records
  for each row execute function public.audit_manual_mark();

drop trigger if exists trg_audit_manual_mark_upd on public.attendance_records;
create trigger trg_audit_manual_mark_upd
  after update on public.attendance_records
  for each row
  when (old.* is distinct from new.*)
  execute function public.audit_manual_mark();

drop trigger if exists trg_audit_student_edit_ins on public.students;
create trigger trg_audit_student_edit_ins
  after insert on public.students
  for each row execute function public.audit_student_edit();

drop trigger if exists trg_audit_student_edit_upd on public.students;
create trigger trg_audit_student_edit_upd
  after update on public.students
  for each row
  when (old.* is distinct from new.*)
  execute function public.audit_student_edit();

commit;
