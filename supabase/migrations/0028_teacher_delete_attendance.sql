-- =====================================================================
-- PRISM-AI - 0028_teacher_delete_attendance.sql
-- New RLS DELETE policy attendance_delete_teacher on
-- public.attendance_records: a teacher may delete one day's
-- attendance record of a pupil in their own classes (the user's
-- decision "option 1" of 2026-12-28).
--
-- WHY: on a pupil's page the red "Delete record" button did nothing
-- for a teacher. The DELETE to attendance_records answered 204 but
-- removed no row, because the only DELETE policy on the table was
-- attendance_delete_admin (0001, using (public.is_admin())). For a
-- teacher that predicate is false, so no row matched: RLS filters
-- rows silently, the API still answers success, and the page behaved
-- as if the delete had worked.
--
-- Scoping follows the teacher pattern of 0006, the same expression
-- the attendance_select_staff, attendance_insert_staff and
-- attendance_update_staff policies use: the record's pupil must be a
-- student whose class_section_id is in
-- public.teacher_class_ids(auth.uid()) (homeroom sections UNION the
-- sections of the year groups the teacher teaches a subject in).
-- The guard public.is_admin() is not true keeps this policy as the
-- teacher path only. The administrator path stays
-- attendance_delete_admin (0001), which is not touched here. A
-- parent or other non staff user satisfies nothing:
-- teacher_class_ids() returns no rows for them, so the IN list is
-- empty and the policy is false.
--
-- Idempotent: DROP POLICY IF EXISTS before CREATE POLICY is safe to
-- re-run against fresh and already-migrated databases.
-- =====================================================================

drop policy if exists attendance_delete_teacher on public.attendance_records;
create policy attendance_delete_teacher on public.attendance_records
  for delete to authenticated
  using (
    public.is_admin() is not true
    and student_id in (
      select s.id from public.students s
       where s.class_section_id in (select public.teacher_class_ids(auth.uid()))
    )
  );
