-- =====================================================================
-- PRISM-AI - 0017_audit_actor_and_marked_by_self.sql
-- Stop staff from writing audit or attendance rows in someone else's
-- name.
--
-- WHY: the browser inserts audit_logs rows directly (attendance.mark,
-- attendance.bulk_present, attendance.edit) and writes
-- attendance_records.marked_by itself. The policies from 0006 only
-- check who the caller is (is_staff / teacher scoping) and never tie
-- actor_id or marked_by to auth.uid(), so any teacher could log an
-- action as another user or mark attendance on someone else's behalf.
--
-- CHANGES (all other conditions copied unchanged from 0006):
--   (a) audit_logs_insert_auth: WITH CHECK adds actor_id = auth.uid().
--       server.js logAudit uses the service-role key, which bypasses
--       RLS, so server-side audit rows are unaffected.
--   (b) attendance_insert_staff / attendance_update_staff: WITH CHECK
--       adds marked_by = auth.uid(). Browser writes must carry the
--       caller's own id; NULL (which the Dashboard reads as an AI camera
--       check-in) is reserved for the AI bridge, which writes with the
--       service-role key and bypasses RLS. USING on update is unchanged,
--       so a teacher can still correct a row first marked by someone
--       else (or by the AI), and the row then records them as marker.
--
-- Idempotent: each policy is dropped if present and re-created.
-- =====================================================================

begin;

-- (a) audit_logs ------------------------------------------------------
drop policy if exists audit_logs_insert_auth on public.audit_logs;
create policy audit_logs_insert_auth on public.audit_logs
  for insert to authenticated
  with check (
    public.is_staff()
    and actor_id = auth.uid()
  );

-- (b) attendance_records ----------------------------------------------
drop policy if exists attendance_insert_staff on public.attendance_records;
create policy attendance_insert_staff on public.attendance_records
  for insert to authenticated
  with check (
    (
      public.is_admin()
      or (
        public.current_role() = 'teacher'
        and student_id in (
          select s.id from public.students s
           where s.class_section_id in (select public.teacher_class_ids(auth.uid()))
        )
      )
    )
    and marked_by = auth.uid()
  );

drop policy if exists attendance_update_staff on public.attendance_records;
create policy attendance_update_staff on public.attendance_records
  for update to authenticated
  using (
    public.is_admin()
    or (
      public.current_role() = 'teacher'
      and student_id in (
        select s.id from public.students s
         where s.class_section_id in (select public.teacher_class_ids(auth.uid()))
      )
    )
  )
  with check (
    (
      public.is_admin()
      or (
        public.current_role() = 'teacher'
        and student_id in (
          select s.id from public.students s
           where s.class_section_id in (select public.teacher_class_ids(auth.uid()))
        )
      )
    )
    and marked_by = auth.uid()
  );

commit;
