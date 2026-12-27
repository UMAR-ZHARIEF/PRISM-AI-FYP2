-- =====================================================================
-- PRISM-AI - 0029_policy_initial_dates.sql
-- Fix the effective_at of the terms 1.0.0 and biometric 1.0.0 rows in
-- policy_documents on databases created after their later versions.
--
-- WHY (defect): the 1.0.0 seeds in 0003 use DEFAULT now(), so they get
-- the install date, while every later version has a fixed date. On a
-- database created today 1.0.0 is therefore the newest row, and
-- current_policy_version(kind) answers 1.0.0 instead of terms 1.2.0
-- and biometric 1.2.0. Users are then asked to accept the terms again
-- and again, and the server's consent-version check never matches, so
-- no feeling readings are stored. 0014 fixed this for privacy only.
--
-- DATES: the first later versions are terms 1.1.0 (0017, effective
-- '2026-11-19T00:00:00Z') and biometric 1.1.0 (0018, moved by 0019 to
-- '2026-11-23T16:00:00Z'). A 1.0.0 row dated at or after its successor
-- is too late and moves to '2026-10-25T23:59:59Z', the value 0014 uses
-- for privacy 1.0.0, which is before every later version.
--
-- EFFECT: only effective_at changes. Acceptances point to the row id
-- and consents store the version text, so none are changed. Staff
-- 1.0.0 is left alone: it is the only staff version.
--
-- Idempotent: rows already dated before their successor do not match,
-- so this changes nothing on databases where the dates are right, and
-- running it again changes nothing.
-- =====================================================================

update public.policy_documents
set effective_at = '2026-10-25T23:59:59Z'
where version = '1.0.0'
  and (
    (kind = 'terms' and effective_at >= '2026-11-19T00:00:00Z')
    or (kind = 'biometric' and effective_at >= '2026-11-23T16:00:00Z')
  );
