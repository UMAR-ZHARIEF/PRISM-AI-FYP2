-- =====================================================================
-- PRISM-AI - 0030_engagement_analytics_functions.sql
-- Read-only analytics helpers for the Engagement page redesign, plus
-- the feeling-label CHECK re-codified for the four-label feeling model.
--
-- WHY (part 1, the CHECK): the edge AI switched on 2026-12-24 to a
-- four-class YOLOv8 model emitting focused, happy, upset, worried (all
-- lowercase, ai-service/edge/face_recognition.py). The CHECK from 0009
-- lists only the ten capitalised old labels plus both casings of
-- neutral, so it cannot accept the four new labels. This migration
-- replaces that CHECK with a case-insensitive list of the twelve
-- labels that exist across old and new model output: focused, happy,
-- upset, worried, neutral, excited, serious, thinking, sad, angry,
-- fear, disgust. NULL stays allowed (emotion was made nullable by
-- 0020 for looking-away samples). Every label stored in the live
-- project today lowercases into this list, so re-validating existing
-- rows cannot fail.
--
-- WHY (part 2, the helpers): the redesigned Engagement page answers
-- seven questions (day line, day timeline, feelings, class comparison,
-- attendance against attention). Supabase caps a request at 1000 rows,
-- and 14 days for a whole school is more than that, so the sums are
-- made in the database and each route reads one ready-made answer.
-- Six small read-only functions follow the pattern of
-- aggregate_engagement (0008): called by the server with its service
-- key, stable, no writes, no access-rule changes.
--
--   engagement_summary_rollup(p_from, p_to, p_class_ids, p_group_by)
--     -> one row per date ('date') or per class ('class'): students,
--        attentive_pct, disengaged_pct, no_face_pct.
--   engagement_intraday_buckets(p_date, p_minutes, p_class_ids)
--     -> one row per step of the day (steps cut in local time,
--        Asia/Kuala_Lumpur): start_time, end_time, students, readings,
--        attentive, disengaged, no_face (reading counts).
--   engagement_reading_counts(p_date, p_class_ids)
--     -> one row per student: readings (all rows counted).
--   engagement_emotion_counts(p_date, p_class_ids)
--     -> one row per feeling and state: readings. Feeling is the
--        stored label lowercased and trimmed; a row with emotion NULL
--        groups under feeling NULL.
--   attendance_daily_rollup(p_from, p_to, p_class_ids)
--     -> one row per school day (a day with at least one attendance
--        record in scope): enrolled, present, late, absent.
--   engagement_attendance_window(p_from, p_to, p_class_ids)
--     -> one row per student with attendance or engagement data in the
--        window: student_name, year_num, class_name, present, late,
--        absent, days_with_engagement, attentive_pct.
--
-- RULES shared by all six:
--   * p_class_ids NULL means no restriction; an empty array matches
--     nothing. The server passes the caller's allowed class list.
--   * Shares come back as 0-100 numbers (the stored *_pct columns are
--     0-1 fractions; the helpers multiply by 100).
--   * A group's share is the average across students of the student's
--     own average daily share, so each student counts once. For a
--     single day this is the plain average across that day's
--     summaries, the same number the Engagement page shows today.
--   * Steps are cut in local time (Asia/Kuala_Lumpur).
--   * Feeling labels are lowercased and trimmed.
--   * Only rows that have data come back: no empty days, no empty
--     steps, no zero-filled gaps. Blank means "no data", never zero.
--
-- Idempotent: DROP CONSTRAINT IF EXISTS before the ADD, and CREATE OR
-- REPLACE FUNCTION for all six (none of them existed before 0030).
-- =====================================================================

-- ---------------------------------------------------------------------
-- (a) Feeling-label CHECK re-codified (decision 2, option A).
-- Case-insensitive on purpose: the ten old labels were stored
-- capitalised, the four new ones are stored lowercase, and the feeling
-- helpers lowercase before counting anyway.
-- ---------------------------------------------------------------------
alter table public.engagement_records
  drop constraint if exists engagement_records_emotion_check;

alter table public.engagement_records
  add constraint engagement_records_emotion_check
  check (emotion is null or lower(emotion) in (
    'focused', 'happy', 'upset', 'worried', 'neutral', 'excited',
    'serious', 'thinking', 'sad', 'angry', 'fear', 'disgust'
  ));

-- ---------------------------------------------------------------------
-- (b) engagement_summary_rollup: per-date or per-class shares from
-- engagement_summaries. p_group_by 'date' gives the daily line and the
-- attendance route its attentive side; 'class' gives the class
-- comparison. Each student counts once (per-student averages first,
-- then averaged across students; identical to the plain per-day
-- average when the window is one day).
-- ---------------------------------------------------------------------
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
           ps.class_section_id,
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

-- ---------------------------------------------------------------------
-- (c) engagement_intraday_buckets: reading counts per step of one day,
-- steps cut in local time (Asia/Kuala_Lumpur). start_time and end_time
-- come back as local wall-clock "HH:MM" strings. Only steps with at
-- least one reading come back; a gap in capture is the caller's blank,
-- never a zero.
-- ---------------------------------------------------------------------
create or replace function public.engagement_intraday_buckets(
  p_date      date,
  p_minutes   integer,
  p_class_ids uuid[] default null
)
returns table (
  start_time text,
  end_time   text,
  students   integer,
  readings   integer,
  attentive  integer,
  disengaged integer,
  no_face    integer
)
language plpgsql
stable
set search_path = public
as $$
begin
  return query
  with scoped as (
    select er.student_id,
           er.engagement_state,
           (date_trunc('hour', er.detected_at at time zone 'Asia/Kuala_Lumpur')
            + floor(extract(minute from er.detected_at at time zone 'Asia/Kuala_Lumpur') / p_minutes)
              * p_minutes * interval '1 minute') as step_start
      from public.engagement_records er
      join public.students s on s.id = er.student_id
     where er.date = p_date
       and (p_class_ids is null or s.class_section_id = any (p_class_ids))
  )
  select to_char(step_start, 'HH24:MI'),
         to_char(step_start + p_minutes * interval '1 minute', 'HH24:MI'),
         count(distinct student_id)::int,
         count(*)::int,
         count(*) filter (where engagement_state = 'attentive')::int,
         count(*) filter (where engagement_state = 'disengaged')::int,
         count(*) filter (where engagement_state = 'no_face')::int
    from scoped
   group by step_start
   order by step_start;
end;
$$;

-- ---------------------------------------------------------------------
-- (d) engagement_reading_counts: total readings per student for one
-- day, all rows counted (attentive, disengaged and no_face alike).
-- ---------------------------------------------------------------------
create or replace function public.engagement_reading_counts(
  p_date      date,
  p_class_ids uuid[] default null
)
returns table (
  student_id uuid,
  readings   integer
)
language plpgsql
stable
set search_path = public
as $$
begin
  return query
  select er.student_id,
         count(*)::int
    from public.engagement_records er
    join public.students s on s.id = er.student_id
   where er.date = p_date
     and (p_class_ids is null or s.class_section_id = any (p_class_ids))
   group by er.student_id
   order by er.student_id;
end;
$$;

-- ---------------------------------------------------------------------
-- (e) engagement_emotion_counts: readings per feeling and state for
-- one day. The feeling is the stored label lowercased and trimmed, so
-- 'Happy' and 'happy' are one bucket; a row with emotion NULL groups
-- under feeling NULL (looking-away samples, 0020). No_face rows keep
-- the label they carry, but the caller must never add them to a
-- feeling: their emotion is the last label shown, not one measured.
-- ---------------------------------------------------------------------
create or replace function public.engagement_emotion_counts(
  p_date      date,
  p_class_ids uuid[] default null
)
returns table (
  feeling  text,
  state    text,
  readings integer
)
language plpgsql
stable
set search_path = public
as $$
begin
  return query
  select lower(btrim(er.emotion)),
         er.engagement_state,
         count(*)::int
    from public.engagement_records er
    join public.students s on s.id = er.student_id
   where er.date = p_date
     and (p_class_ids is null or s.class_section_id = any (p_class_ids))
   group by lower(btrim(er.emotion)), er.engagement_state
   order by count(*) desc;
end;
$$;

-- ---------------------------------------------------------------------
-- (f) attendance_daily_rollup: per school day, one row per day with at
-- least one attendance record in scope. enrolled counts every student
-- in the scoped classes, so (present + late) / enrolled is the day's
-- attendance rate and a student who was not marked counts as absent
-- (the project rate rule).
-- ---------------------------------------------------------------------
create or replace function public.attendance_daily_rollup(
  p_from      date,
  p_to        date,
  p_class_ids uuid[] default null
)
returns table (
  grp_date date,
  enrolled integer,
  present  integer,
  late     integer,
  absent   integer
)
language plpgsql
stable
set search_path = public
as $$
begin
  return query
  with scoped_students as (
    select s.id
      from public.students s
     where p_class_ids is null
        or s.class_section_id = any (p_class_ids)
  )
  select ar.date,
         (select count(*) from scoped_students)::int,
         count(*) filter (where ar.status = 'present')::int,
         count(*) filter (where ar.status = 'late')::int,
         count(*) filter (where ar.status = 'absent')::int
    from public.attendance_records ar
   where ar.date between p_from and p_to
     and ar.student_id in (select ss.id from scoped_students ss)
   group by ar.date
   order by ar.date;
end;
$$;

-- ---------------------------------------------------------------------
-- (g) engagement_attendance_window: per student, attendance and
-- attention side by side for one window. A student appears when they
-- have at least one attendance record or one engagement summary in the
-- window; days_with_engagement 0 and attentive_pct NULL mean the
-- camera never saw them (a dot without a share, never a fake zero).
-- The caller divides (present + late) by the school days of
-- attendance_daily_rollup for the student's attendance rate.
-- ---------------------------------------------------------------------
create or replace function public.engagement_attendance_window(
  p_from      date,
  p_to        date,
  p_class_ids uuid[] default null
)
returns table (
  student_id           uuid,
  student_name         text,
  year_num             smallint,
  class_name           text,
  present              integer,
  late                 integer,
  absent               integer,
  days_with_engagement integer,
  attentive_pct        double precision
)
language plpgsql
stable
set search_path = public
as $$
begin
  return query
  with att as (
    select ar.student_id,
           count(*) filter (where ar.status = 'present') as marked_present,
           count(*) filter (where ar.status = 'late')    as marked_late,
           count(*) filter (where ar.status = 'absent')  as marked_absent
      from public.attendance_records ar
      join public.students s on s.id = ar.student_id
     where ar.date between p_from and p_to
       and (p_class_ids is null or s.class_section_id = any (p_class_ids))
     group by ar.student_id
  ),
  eng as (
    select es.student_id,
           count(*)              as days_seen,
           avg(es.attentive_pct) as attentive_avg
      from public.engagement_summaries es
      join public.students s on s.id = es.student_id
     where es.date between p_from and p_to
       and (p_class_ids is null or s.class_section_id = any (p_class_ids))
     group by es.student_id
  )
  select s.id,
         s.full_name,
         cs.year_num,
         cs.name,
         coalesce(att.marked_present, 0)::int,
         coalesce(att.marked_late, 0)::int,
         coalesce(att.marked_absent, 0)::int,
         coalesce(eng.days_seen, 0)::int,
         eng.attentive_avg::double precision * 100
    from public.students s
    join public.class_sections cs on cs.id = s.class_section_id
    left join att on att.student_id = s.id
    left join eng on eng.student_id = s.id
   where (p_class_ids is null or s.class_section_id = any (p_class_ids))
     and (att.student_id is not null or eng.student_id is not null)
   order by s.full_name, s.id;
end;
$$;
