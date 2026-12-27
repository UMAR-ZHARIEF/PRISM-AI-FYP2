-- =====================================================================
-- PRISM-AI - 0033_hide_readings_after_withdrawal.sql
-- Staff no longer see a child's stored readings once the parent has
-- withdrawn biometric consent. Nothing is deleted.
--
-- WHY: withdrawing stops new feeling readings, but the old rows stayed
-- readable. The web app reads engagement_summaries directly (student
-- profile page), so a check in server.js alone does not hide them.
--
-- THE RULE: a child's readings are visible only if the newest
-- biometric_consents row with revoked_at IS NULL has granted = true.
--   - Any policy version counts: a yes to an older form stays visible.
--   - No such row (never asked, or withdrawn) or a "no": hidden.
--   - A new yes shows the old readings again.
--   - Rows with the same created_at: a "no" wins over a "yes".
-- server.js must use the same order: created_at desc, granted asc.
-- has_biometric_consent() (0003) is a different rule: any yes that is not
-- revoked, even with a newer "no". Do not use it here.
--
-- CHANGES:
--   (a) students_with_visible_readings() returns the children who pass.
--   (b) A restrictive SELECT policy "readings_need_consent" on
--       engagement_records, engagement_summaries and
--       engagement_risk_scores. It is ANDed with the existing policies,
--       so admins and teachers keep their scope, minus the hidden children.
--
-- WHO CAN CALL THE FUNCTION: signed-in users must have EXECUTE, or the
-- policies fail. It takes no student id and returns nothing unless the
-- caller is active staff, who can already read biometric_consents
-- (0003). A parent calling it learns nothing.
--
-- SPEED: the policies run the function once per query, not once per row.
-- idx_biometric_consents_student (0003) already covers its lookup, so no
-- index is added.
--
-- NOT AFFECTED: the service-role key bypasses RLS, so server.js still
-- reads and writes every row and must apply the rule itself.
--
-- NOT COVERED HERE: engagement notifications already sent to a
-- teacher contain the child's name and percentages. That table has no
-- student id to check, so 0034 removes those details instead.
--
-- DEPLOY ORDER: before or after server.js, either works. Needs 0003,
-- 0006, 0008 and 0011; run it after 0032, so that deactivated staff are
-- refused too. Safe to run twice.
-- =====================================================================

begin;

-- (a) helper ----------------------------------------------------------
-- SECURITY DEFINER: the result must not depend on which consent rows the
-- caller may read.
create or replace function public.students_with_visible_readings()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select latest.student_id
    from (
      select distinct on (bc.student_id) bc.student_id, bc.granted
        from public.biometric_consents bc
       where bc.revoked_at is null
       order by bc.student_id, bc.created_at desc, bc.granted asc
    ) latest
   where latest.granted
     and (select public.is_staff());
$$;

-- New functions are open to everyone by default, and Supabase can also
-- grant them to each API role by name.
revoke all on function public.students_with_visible_readings()
  from public, anon, service_role;
grant execute on function public.students_with_visible_readings()
  to authenticated;

-- (b) policies --------------------------------------------------------
drop policy if exists readings_need_consent on public.engagement_records;
create policy readings_need_consent on public.engagement_records
  as restrictive for select to authenticated
  using (student_id in (select public.students_with_visible_readings()));

drop policy if exists readings_need_consent on public.engagement_summaries;
create policy readings_need_consent on public.engagement_summaries
  as restrictive for select to authenticated
  using (student_id in (select public.students_with_visible_readings()));

drop policy if exists readings_need_consent on public.engagement_risk_scores;
create policy readings_need_consent on public.engagement_risk_scores
  as restrictive for select to authenticated
  using (student_id in (select public.students_with_visible_readings()));

commit;
