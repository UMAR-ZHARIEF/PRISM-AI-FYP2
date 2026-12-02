# FYP SRS Gap Review

Reviewed against `PRISM-AI_FYP1_SRS.docx` (Version 4.0) and current repository contents on 2026-11-27. Direct-API authorization results added 2026-12-01. Code-review fixes and their checks added 2026-12-02.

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
| REQ-31–43 (partial): direct-API role enforcement | `scripts/test-auth-matrix.mjs`, 2026-12-01, 59 checks against the running API. All six `/api/admin/*` endpoints refused unauthenticated calls (401 `Missing token`), forged tokens (401 `Invalid token`), and an authenticated teacher (403 `Admin only`) — including the mutating POST/PATCH/DELETE user endpoints. All six staff endpoints refused unauthenticated calls and served a teacher. Admin positive control returned 200. 52 passed, 0 failed. Account count was 45 before and after, with no probe records created. |
| REQ-08–21 (partial): AI attendance never overwrites an existing record | `scripts/test-attendance-no-overwrite.mjs`, 2026-12-01, 14 checks against the isolated test database. A teacher's manual `absent` stayed `absent` with its `marked_by` after an AI detection; an earlier AI check-in (present 07:45) was not changed to `late` by a later detection; with no record, the AI insert still created one. All passed. Uses one test student on 2099-01-01 and removes the row afterwards. The AI request path itself (`POST /api/attendance`) is stubbed on this branch, so the database call was run directly. |
| REQ-23–29 (partial): students who share a name stay enrolled separately | Offline run of the real `enroll/complete` and `DELETE /api/ai/enrolled` route code from `server/server.js` against a temporary `enrolled_students.json`, 2026-12-01. Before the fix, enrolling a second "Ahmad bin Ali" overwrote the first. After the fix, 10 checks passed: both kept, re-enrolment replaces only the right student, removal removes only the right student, legacy name-only entries are linked on re-enrolment, and a concurrent removal and enrolment both persist. Not end to end: camera and biometric consent were not involved. |
| REQ-31–43 (partial): an admin cannot change their own role | `scripts/test-self-demotion.mjs`, 2026-12-01, 6 checks against the running API. Admin changing own role to teacher or parent returned 400 and the role stayed admin; changing another user's role was not blocked; a teacher still received 403. All passed. |
| Engagement endpoints: date validation | `scripts/test-date-validation.mjs`, 2026-12-01, 17 checks. `/api/engagement/summary` and `/api/engagement/risk` returned 400 for impossible or malformed dates (2026-02-31, 2025-02-29, 2026-13-45, abc) and 200 for real ones. Before the fix the impossible dates returned 500. All passed. |
| Database isolation | Original project `noyafradgbejnufoxdoy` stayed at 91 students. Isolated test project has five labeled students. |

## Not yet verified end to end

- REQ-08–21: live/Realtime updates, override precedence, and repeat-mark behavior. Manual attendance, audit entries, linked-recipient notifications, and one CSV/PDF report passed; camera-generated attendance remains untested.
- REQ-23–29 and REQ-L3–L4: face enrollment, biometric consent gate, consent grant/refusal, and revocation.
- REQ-31–43: full admin user operations, AI controls, audit view, school reports, and announcements.
- REQ-44–56: camera capture through recognition, attendance persistence, and notification flow. Camera hardware has not arrived.
- REQ-64–69: parent attendance history, notifications, progress charts, and consent actions. Parent visibility was tested; other interactions were not.
- Role enforcement on the seven admin-only `/api/ai/*` endpoints is **masked on this branch**. `app.use('/api/ai', requireStaff, ...)` at `server/server.js:945` returns 409 for any non-GET request before the route's own `requireAdmin` runs, so a teacher is refused by the kill-switch rather than by the role guard. The requests are blocked, but `requireAdmin` is never exercised. Re-run `scripts/test-auth-matrix.mjs` on the camera branch, where the kill-switch is absent and those guards become load-bearing.
- Parent-token tests against staff and admin HTTP endpoints could not be run. Both test parent accounts exist in the isolated database, but their generated passwords were displayed once and are not stored, so no parent JWT could be obtained. Parent isolation remains verified at the database/RLS layer only, not at the HTTP layer.
- Automated integration tests: web package defines build and lint scripts, but no automated test script.

## Fixes from code review (2026-12-01)

A code review of this branch found the issues below. Each was fixed, checked as recorded in the table above where a check was possible, and pushed to `test/manual-student-entry`.

| Commit | Fix |
| --- | --- |
| `3a3ce4b` | Face enrolment, removal, daily attendance de-duplication and the enrolled-status display identify students by `student_uuid` instead of name, so two students with the same name no longer overwrite each other. Two simultaneous enrolment starts can no longer leave an untracked Python helper running. |
| `5ccb7a8` | AI detections insert attendance with `ON CONFLICT DO NOTHING`: the first record of the day wins, a teacher's manual mark is never overwritten, and no notification is sent when nothing was inserted. Manual marking can still change a record. |
| `f9d2a38` | Engagement endpoints reject impossible dates with 400. Large selects page past the 1000-row limit (risk window, user list, parent search). An admin cannot change their own role, so at least one admin always remains. |
| `9342f72` | At-risk uses one definition everywhere: disengaged + off-camera time above the threshold (default 60%), the same rule as `aggregate_engagement`. The teacher alert shows both figures, the class-average check and the rolling risk score use the same total, and the Engagement page has an Off Camera column. |
| `d0cb337` | On startup the server stops a leftover AI process only if it is the PID it recorded, so a reused Windows PID can no longer cause an unrelated program to be killed. Linux/macOS port detection now reads `lsof` output correctly. Not tested: needs a crashed AI process. |

Deferred: a parent changed to teacher keeps their parent–student links (needs a decision); end-to-end camera checks wait for the hardware.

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
