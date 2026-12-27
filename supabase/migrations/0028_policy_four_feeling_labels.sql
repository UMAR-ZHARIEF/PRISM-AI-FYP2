-- =====================================================================
-- PRISM-AI - 0028_policy_four_feeling_labels.sql
-- Two new policy_documents rows for the corrected feeling labels in the
-- legal documents (privacy 1.4.0, biometric 1.2.0, effective
-- 2026-12-28), matching the version bumps in
-- PRISM-ai--web/src/legal/version.js. The documents said the system
-- uses ten feeling labels; the retrained model has four: focused, happy,
-- upset and worried. Terms did not change and stay at 1.2.0.
--
-- WHY: current_policy_version(kind) returns the latest effective row
-- per kind, and policyAcceptance.js resolveDocumentId() looks rows up by
-- (kind, version). Without the privacy row, acceptance of 1.4.0 cannot
-- be recorded. Without the biometric row, a consent given on 1.2.0 does
-- not match the current version and the server stores no feeling
-- readings for that child.
--
-- EFFECT: every user must accept the privacy policy again, and feeling
-- readings pause for each child until a parent answers Yes on biometric
-- 1.2.0. Face enrolment and attendance do not check the version.
--
-- TIME: effective_at is the start of 28 December in local time (UTC+8),
-- which is 16:00 UTC on 27 December. Midnight UTC would be 08:00 local
-- time, the mistake that 0019 had to correct for 0018.
--
-- SHAPE: same columns, titles and summaries as 0018; metadata only (one
-- row per version covers both the English and Malay text, which is
-- bundled with the frontend). Old rows are not changed.
--
-- Idempotent: ON CONFLICT DO NOTHING on the unique (kind, version)
-- constraint from 0003 makes re-running this file safe.
-- =====================================================================

insert into public.policy_documents (kind, version, title, summary, effective_at)
values
  ('privacy', '1.4.0', 'PRISM-AI Privacy Policy',
   'How PRISM-AI collects, uses, stores, and protects personal data under Malaysian PDPA 2010 + Amendment 2024.',
   '2026-12-27T16:00:00Z'),
  ('biometric', '1.2.0', 'Biometric Data Consent Notice',
   'Parental consent for processing a child''s face data for automated attendance and engagement estimation.',
   '2026-12-27T16:00:00Z')
on conflict (kind, version) do nothing;
