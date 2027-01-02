-- =====================================================================
-- PRISM-AI - 0031_engagement_rollup_class_fix.sql
-- Corrects the class branch of engagement_summary_rollup written in
-- 0030 (0030 itself stays as applied; this file replaces the function).
--
-- WHY: GET /api/engagement/classes answered 500. The back end log said
-- "[engagement-analytics] class rollup failed: column
-- "ps.class_section_id" must appear in the GROUP BY clause or be used
-- in an aggregate function". The class branch of 0030 selects
-- ps.class_section_id while grouping only by cs.id, cs.year_num,
-- cs.name; Postgres carries no functional dependency from cs.id (the
-- class_sections key) to a column of the per_student CTE, so the query
-- is rejected at run time.
--
-- THE FIX (the smallest correct change): the class branch now selects
-- cs.id instead of ps.class_section_id. cs.id is already in the GROUP
-- BY list, and the join condition cs.id = ps.class_section_id makes
-- the two values identical in every row, so the returned
-- class_section_id column is unchanged. The GROUP BY list is not
-- touched (the rollup still makes exactly one row per class), and the
-- date branch is not touched.
--
-- The whole function body is otherwise copied verbatim from 0030.
-- Idempotent: CREATE OR REPLACE FUNCTION with the same signature, so
-- existing grants and callers keep working.
-- =====================================================================

create or replace function public.engagement_summary_rollup(
  p_from      date,
  p_to        date,
  p_class_ids uuid[] default null,
  p_group_by  text default 'date'
)
returns table (
  grp_date         date,
  class_section_id uuid,
  year_num         smallint,
  class_name       text,
  students         integer,
  attentive_pct    double precision,
  disengaged_pct   double precision,
  no_face_pct      double precision
)
language plpgsql
stable
set search_path = public
as $$
begin
  if p_group_by not in ('date', 'class') then
    raise exception using
      errcode = '22023',
      message = 'p_group_by must be ''date'' or ''class''';
  end if;

  if p_group_by = 'class' then
    return query
    with per_student as (
      select s.class_section_id,
             es.student_id,
             avg(es.attentive_pct)  as attentive_avg,
             avg(es.disengaged_pct) as disengaged_avg,
             avg(es.no_face_pct)    as no_face_avg
        from public.engagement_summaries es
        join public.students s on s.id = es.student_id
       where es.date between p_from and p_to
         and (p_class_ids is null or s.class_section_id = any (p_class_ids))
       group by s.class_section_id, es.student_id
    )
    select null::date,
           cs.id,
           cs.year_num,
           cs.name,
           count(*)::int,
           avg(ps.attentive_avg)::double precision * 100,
           avg(ps.disengaged_avg)::double precision * 100,
           avg(ps.no_face_avg)::double precision * 100
      from per_student ps
      join public.class_sections cs on cs.id = ps.class_section_id
     group by cs.id, cs.year_num, cs.name;
  else
    return query
    select es.date,
           null::uuid,
           null::smallint,
           null::text,
           count(distinct es.student_id)::int,
           avg(es.attentive_pct)::double precision * 100,
           avg(es.disengaged_pct)::double precision * 100,
           avg(es.no_face_pct)::double precision * 100
      from public.engagement_summaries es
      join public.students s on s.id = es.student_id
     where es.date between p_from and p_to
       and (p_class_ids is null or s.class_section_id = any (p_class_ids))
     group by es.date
     order by es.date;
  end if;
end;
$$;
