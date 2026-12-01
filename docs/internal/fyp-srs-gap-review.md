# FYP SRS Gap Review

Reviewed against `PRISM-AI_FYP1_SRS.docx` (Version 4.0) and current repository contents on 2026-11-27.

## Verified

| SRS area | Evidence and result |
| --- | --- |
| REQ-01–07a: authentication, roles, and RLS | Admin and teacher sign-in worked. Teacher saw assigned-class students only. Parent database reads returned linked children only. |
| REQ-22, REQ-28, REQ-30: student record and parent links | Browser tests passed for no parent, new parent, and existing parent. Test records remained in isolated project `iwwhgbyivektupgqsrww`. |
| REQ-18–21: manual attendance | Teacher submitted Year 1 Bestari attendance: Student Four present; Students One, Two, and Three absent. Database rows, audit entries, and linked-recipient notifications were confirmed. |
| REQ-15: teacher report export | CSV and PDF exported for the test attendance period; both contained the four expected Bestari rows. |
| REQ-66: parent data isolation | Parent one saw Students One and Two only. Parent two’s portal showed Student Four only. Direct RLS requests hid unlinked students. |
| REQ-67: parent notifications | Parent-scoped notification query returned Student Four’s present notification and no other students’ attendance notifications. |
| REQ-L1, REQ-L5: policy versions and gate | Test database had privacy 1.0.0 effective after 1.1.0. Corrected ordering; the acceptance RPC then passed for the already-accepted admin. An unaccepted parent saw the policy dialog without protected portal content after the `LegalGate.jsx` change. |
| Database isolation | Original project `noyafradgbejnufoxdoy` stayed at 91 students. Isolated test project has five labeled students. |

## Not yet verified end to end

- REQ-08–21: live/Realtime updates, override precedence, and repeat-mark behavior. Manual attendance, audit entries, linked-recipient notifications, and one CSV/PDF report passed; camera-generated attendance remains untested.
- REQ-23–29 and REQ-L3–L4: face enrollment, biometric consent gate, consent grant/refusal, and revocation.
- REQ-31–43: full admin user operations, AI controls, audit view, school reports, and announcements.
- REQ-44–56: camera capture through recognition, attendance persistence, and notification flow. Camera hardware has not arrived.
- REQ-64–69: parent attendance history, notifications, progress charts, and consent actions. Parent visibility was tested; other interactions were not.
- Automated integration tests: web package defines build and lint scripts, but no automated test script.

## SRS corrections needed

1. Version 4.0 leaves NFR sections 5.1–5.5 without measurable requirements; section 4.2 Hardware Interfaces is also empty. Add approved, testable criteria. Do not invent camera FPS or latency targets before hardware testing.
2. Version 4.0 labels emotion and risk features as FYP2/not implemented, but repository contains `EmotionEngine`, engagement summaries, and risk dashboards. Mark each feature as implemented, partial, or planned after verifying its end-to-end behavior.
3. Two copies of the Version 4.0 DOCX are byte-identical. Keep one authoritative copy and identify the other as duplicate during document cleanup.
4. `ai-service/PRISM_AI_SRS_v3_FINAL.docx` is older and conflicts with Version 4.0: it specifies 128-dimensional embeddings and pgvector, while the current design uses 512-dimensional embeddings stored locally. Mark Version 3 superseded or archive it.
5. Complete traceability from every FYP1 requirement to an implementation location and a test case/result. The matrix above records only checks completed in this review.
6. Version 4.0 describes an assistant user role, but the current server accepts only admin, teacher, and parent; align role requirements and the use-case diagram with active roles.

## Test data and safety notes

The isolated database contains `FYP Test Student One` through `FYP Test Student Four` plus `FYP Access Control Student`. On 2026-11-27, Students One, Two, and Three were marked absent; Student Four was marked present. The Year 6 access-control student has no attendance row. Two test parents exist. No test records were deleted. The original database was read-only during these tests.

Automated login recorded Terms and Privacy acceptance for one test parent account. This affected only the isolated test account. No biometric consent was granted.

The working tree contains other pre-existing and generated changes. Review before cleanup; do not reset or delete them as part of this review.
