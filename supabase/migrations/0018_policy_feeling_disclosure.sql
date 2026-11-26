-- =====================================================================
-- PRISM-AI - 0018_policy_feeling_disclosure.sql
-- Three new policy_documents rows for the feeling-reading disclosure
-- added to the legal documents (privacy 1.3.0, terms 1.2.0, biometric
-- 1.1.0, effective 2026-11-24; plan:
-- .pi/plans/legal-emotion-disclosure.md) and matching the version
-- bumps in PRISM-ai--web/src/legal/version.js.
--
-- WHY: current_policy_version(kind) returns the latest effective row
-- per kind from policy_documents, and policyAcceptance.js
-- resolveDocumentId() looks rows up by (kind, version). Without these
-- rows the LegalGate re-consent modal could never be satisfied for the
-- new versions and acceptance recording fail-closes (the same failure
-- mode migrations 0014 and 0017 fixed for earlier versions). The
-- biometric row is also read by the server's consent-version check for
-- feeling readings.
--
-- SHAPE: mirrors the 0003 seeds exactly - same kind, title and summary
-- text for privacy and terms (neither mentions a version number, so
-- copied verbatim); the biometric summary is extended because the old
-- one names attendance only; metadata only (the document text lives in
-- PRISM-ai--web/src/legal/*.md bundled with the frontend) - with
-- effective_at set to the date the disclosure took effect.
--
-- Idempotent: the unique (kind, version) constraint declared in 0003
-- is the conflict target, so ON CONFLICT DO NOTHING makes re-running
-- this file safe.
-- =====================================================================

insert into public.policy_documents (kind, version, title, summary, effective_at)
values
  ('privacy', '1.3.0', 'PRISM-AI Privacy Policy',
   'How PRISM-AI collects, uses, stores, and protects personal data under Malaysian PDPA 2010 + Amendment 2024.',
   '2026-11-24T00:00:00Z'),
  ('terms', '1.2.0', 'PRISM-AI Terms of Service',
   'Rules for using the PRISM-AI school attendance system.',
   '2026-11-24T00:00:00Z'),
  ('biometric', '1.1.0', 'Biometric Data Consent Notice',
   'Parental consent for processing a child''s face data for automated attendance and engagement estimation.',
   '2026-11-24T00:00:00Z')
on conflict (kind, version) do nothing;
