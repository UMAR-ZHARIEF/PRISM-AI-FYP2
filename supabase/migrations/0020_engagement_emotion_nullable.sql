-- =====================================================================
-- PRISM-AI - 0016_engagement_emotion_nullable.sql
-- Let a "looking away" engagement sample be stored without an emotion.
--
-- WHY: the edge AI (face_recognition.py) now sends a student who has
-- been turned away from the camera as engagement_state 'disengaged'
-- with emotion NULL, instead of re-using their last emotion or
-- 'neutral'. That old value was never actually measured, so it skewed
-- the day's dominant emotion. engagement_records.emotion was
-- NOT NULL (0008), so those rows could not be stored, and the
-- disengaged time would silently drop out of the at-risk check.
--
-- CHANGES:
--   (a) engagement_records.emotion drops NOT NULL. The CHECK from 0009
--       stays: a CHECK passes when the value is NULL.
--   (b) aggregate_engagement ignores NULL emotions when picking the
--       dominant emotion. The state shares still count every row, so
--       looking-away samples still count toward disengaged_pct and
--       the at-risk flag. A day with only NULL emotions gets a NULL
--       dominant_emotion (the column is already nullable).
--
-- Everything else in aggregate_engagement is copied unchanged from 0008.
-- =====================================================================

alter table public.engagement_records
  alter column emotion drop not null;

create or replace function public.aggregate_engagement(p_student_id uuid, p_date date)
returns void
language plpgsql
set search_path = public
as $$
declare
  v_total     int;
  v_attentive int;
  v_disengaged int;
  v_no_face   int;
  v_dominant  text;
  v_threshold real;
begin
  select count(*),
         count(*) filter (where engagement_state = 'attentive'),
         count(*) filter (where engagement_state = 'disengaged'),
         count(*) filter (where engagement_state = 'no_face')
    into v_total, v_attentive, v_disengaged, v_no_face
    from public.engagement_records
   where student_id = p_student_id
     and date = p_date;

  -- Nothing recorded for this day: leave any existing summary as-is.
  if v_total = 0 then
    return;
  end if;

  -- Looking-away samples carry no emotion; leave them out of the vote.
  select emotion
    into v_dominant
    from public.engagement_records
   where student_id = p_student_id
     and date = p_date
     and emotion is not null
   group by emotion
   order by count(*) desc, emotion asc
   limit 1;

  select coalesce((
    select engagement_at_risk_threshold
      from public.app_settings
     where id = 1
  ), 0.60)
    into v_threshold;

  insert into public.engagement_summaries (
    student_id, date,
    attentive_pct, disengaged_pct, no_face_pct,
    dominant_emotion, at_risk, updated_at
  )
  values (
    p_student_id, p_date,
    round(v_attentive::numeric  / v_total, 4),
    round(v_disengaged::numeric / v_total, 4),
    round(v_no_face::numeric    / v_total, 4),
    v_dominant,
    (v_disengaged + v_no_face)::real / v_total > v_threshold,
    now()
  )
  on conflict (student_id, date) do update
    set attentive_pct     = excluded.attentive_pct,
        disengaged_pct    = excluded.disengaged_pct,
        no_face_pct       = excluded.no_face_pct,
        dominant_emotion  = excluded.dominant_emotion,
        at_risk           = excluded.at_risk,
        updated_at        = now();
end;
$$;
