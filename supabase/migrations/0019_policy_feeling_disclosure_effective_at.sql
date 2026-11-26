-- =====================================================================
-- PRISM-AI - 0019_policy_feeling_disclosure_effective_at.sql
-- Fix the effective_at of the three policy_documents rows inserted by
-- 0018_policy_feeling_disclosure (privacy 1.3.0, terms 1.2.0,
-- biometric 1.1.0).
--
-- WHY: 0018 set effective_at to midnight UTC on 24 November 2026
-- ('2026-11-24T00:00:00Z'), which is 08:00 local time (UTC+8). For the
-- first hours of the local day current_policy_version(kind) still
-- answered the old versions (privacy 1.2.0, terms 1.1.0,
-- biometric 1.0.0), so the new documents were not yet treated as
-- current by the database. This update moves effective_at to
-- '2026-11-23T16:00:00Z', the start of 24 November in local time, so
-- the three rows are current for the whole local day.
--
-- Idempotent: a plain update of the same three (kind, version) rows to
-- the same value; running it again is safe and changes nothing.
-- =====================================================================

update public.policy_documents
set effective_at = '2026-11-23T16:00:00Z'
where (kind, version) in
  (('privacy', '1.3.0'), ('terms', '1.2.0'), ('biometric', '1.1.0'));
