# PRISM-AI — Complete Handoff for Claude

Prepared 2026-11-27. Use repository and branch below as source of truth.

> **Full source/config/scripts:** this repository contains the complete project; duplicating every source file inside a handoff document would create a stale second copy. Clone/open the branch and use the actual files listed here. Never copy secrets from local environment/test files into chat, commits, or generated docs.

## 1. PROJECT OVERVIEW

### Purpose

**PRISM-AI** = **Primary School Intelligent Student Management and Predictive Analytics Ecosystem**. It is a UniKL MIIT final-year project for Malaysian primary schools, Years 1–6. It combines role-based student/class management, attendance, parent access, notifications, reporting, consent controls, and local edge AI.

Intended camera path:

```text
Tapo IP camera → laptop running Python AI → Express API → Supabase → React dashboards/parent portal
```

The user bought a camera and explicitly wants to wait until it arrives before camera integration. The discussed model was Tapo C260, but exact model/revision/firmware and model-specific RTSP support remain unverified. Earlier answer: microSD is unnecessary for live streaming/AI; optional for camera-side recordings (C260 product spec said up to 512 GB, sold separately). Do not assume C260 RTSP compatibility from a generic TP-Link RTSP article.

### Audience / actors

- **Administrator:** manage students, classes, parent links, users, reports, events, audit and AI controls.
- **Teacher:** access assigned classes, attendance, student information, reports, notifications.
- **Parent/guardian:** access only linked children, attendance, notifications, trends, biometric consent.
- **AI service:** capture/analyze video and send recognition/attendance events.

The v4 SRS describes an assistant role. Current server `VALID_ROLES` accepts only `admin`, `teacher`, and `parent`. Migration `0006_remove_assistant_teacher_scoping.sql` de-scopes the assistant. Align the SRS/diagram with actual supported roles before final submission.

### Status

**Implemented and pushed:** student registration with optional parent linking; parent search/create/link endpoints; retry-safe linking; one-time generated parent password display; test-only policy ordering fix; policy gate protection fix; SRS gap review; PDF review; editable draw.io use-case diagram.

**Verified on isolated test data:** admin/teacher login, no-parent/new-parent/existing-parent registration, teacher class scoping, parent RLS isolation, manual attendance, audit rows, notifications, parent-scoped notification visibility, CSV/PDF report export, policy gate behavior. Frontend build/lint, server syntax and diff checks passed.

**Not complete:** live camera/AI attendance; biometric consent grant/refusal/withdrawal and enrollment-block tests; attendance correction/override precedence/realtime/repeat-mark tests; full admin/report flows; complete SRS traceability/NFRs; final report/presentation/rubric review.

## 2. FULL HISTORY OF WHAT WE DID

This conversation began with a prior assistant’s summary. Early work below is inherited history; later items were verified directly where stated.

1. Created isolated branch `test/manual-student-entry` and hosted Supabase project `iwwhgbyivektupgqsrww`. Copied staff/classes/year/subject assignments. Test DB initially had no students. Original project `noyafradgbejnufoxdoy` had 91 students and was to remain read-only.
2. Built student registration options: link later; link existing parent; create a parent account. New parent gets a generated temporary password displayed once. If student is created but link fails, retry with stored student ID, avoiding a duplicate. Backend endpoints are listed in Technical Details.
3. Legal popup blocked the registration UI. Initial hypothesis that `public.policy_versions` was missing was wrong; actual registry table is `public.policy_documents`.
4. Migration `0003_consent_and_policies.sql` seeds privacy 1.0.0 with `DEFAULT now()`. Migration `0014_policy_privacy_v1_1_0.sql` inserts privacy 1.1.0 effective `2026-10-26T00:00:00Z`. On test DB, v1.0.0 had a later timestamp, so it appeared current despite prior v1.1.0 acceptance.
5. Chose effective-date correction instead of inserting an acceptance for superseded privacy 1.0.0. Added an idempotent update to `0014` that dates privacy 1.0.0 before v1.1.0 only when needed. Applied to isolated test project only. Verified policy RPC true for already-accepted test admin. Do not apply ad hoc write to original database.
6. Corrected `LegalGate.jsx`: previously children remained rendered beneath policy modal and while policy status was checking. It now returns `null` during the check and renders only the gate until accepted. Verified with unaccepted test parent: policy dialog present, portal unmounted, student data absent from DOM.
7. Tested registration in isolated DB:

   | Student | Class | Parent selection | Outcome |
   | --- | --- | --- | --- |
   | `FYP Test Student One` | Year 1 Bestari | Create `FYP Test Parent` | Created and linked |
   | `FYP Test Student Two` | Year 1 Bestari | Link existing `FYP Test Parent` | Created and linked |
   | `FYP Test Student Three` | Year 1 Bestari | Link later | Created without parent |
   | `FYP Access Control Student` | Year 6 Bestari | No parent | Created for teacher-scope test |
   | `FYP Test Student Four` | Year 1 Bestari | Create `FYP Portal Test Parent` | Created and linked |

8. Teacher Cikgu Fatimah was assigned Year 1 Bestari and Pandai. She saw Students One–Three in Bestari. An initial concern that this violated scope was false: all three were in her assigned class. A Year 6 control student was created; teacher UI and direct teacher-authenticated Supabase query both hid it. “Add Student” was hidden from teacher UI; direct calls to all admin endpoints were not comprehensively tested.
9. Parent RLS checks: `FYP Test Parent` could read only linked Students One and Two; no unlinked control student. `FYP Portal Test Parent` portal showed only Student Four. Parent-scoped notification query returned only Student Four’s notification.
10. Important consent note: browser automation checked the login-page Terms/Privacy checkbox for `FYP Portal Test Parent`, creating acceptance rows for that isolated test account. `FYP Test Parent` remained unaccepted (zero policy acceptance rows; policy RPC false). No biometric consent was granted. Do not imply real parental consent.
11. Tested teacher manual attendance for Year 1 Bestari on `2026-11-27`. UI required all four roster students to receive a status before Submit enabled. Submitted: Student Four present; Students One, Two, Three absent. Verified four database attendance rows with teacher as `marked_by`, four audit entries, and notification fanout to teacher and linked parents. Student Three had no parent notification.
12. Tested parent-scoped notification read: `FYP Portal Test Parent` saw Student Four’s present notification only.
13. Tested teacher reports: UI showed 4 students, 25% attendance, one present and three absent. Downloaded CSV and PDF for `2026-11-21`–`2026-11-27`; verified both contained the four correct rows. Deleted only the two export artifacts created by this test.
14. SRS review: root `PRISM-AI_FYP1_SRS.docx` says Version 4.0; root `PRISM-AI_FYP1_SRS copy.docx` was byte-identical. `ai-service/PRISM_AI_SRS_v3_FINAL.docx` conflicts with v4: old v3 says 128-D/pgvector; v4/current design says 512-D local embeddings. v4 leaves measurable NFRs and hardware-interface detail incomplete. Code includes EmotionEngine/engagement/risk features while v4 labels them FYP2/not implemented; reconcile status after actual end-to-end validation.
15. Created `docs/internal/fyp-srs-gap-review.md` and formatted PDF. Added details about role mismatch: SRS assistant role vs server’s active 3-role allowlist.
16. Created/expanded `docs/internal/prism-ai-use-case.drawio`. Actors Admin, Teacher, Parent/Guardian, AI Service; UML boundary; registration, optional parent link, class/attendance, consent, reports, admin controls, camera/recognition, notifications, engagement/risk note. It notes assistant role discrepancy and FYP phase ambiguity. XML parsed and references checked; 59 cells, 28 edges, no broken edges. Not visually reviewed in the diagrams.net UI.
17. User asked which branch to push. Chose `origin` repository `PRISM-AI-FYP2`, branch `test/manual-student-entry`; not `main`, `umar`, `syed`, or `premain`. Two commits were pushed and remote verified:
    - `94da339` — `feat(test): add parent linking and review results`
    - `6c99190` — `docs(fyp): add use-case diagram and updated review`
18. Later user asked to visualize use case with draw.io; the expanded diagram and updated review/PDF are in the `6c99190` push.
19. Build/lint/server syntax/diff checks passed. Vite warns the main JS chunk is ~1.8 MB (>500 KB advisory). Source DB remained 91; test DB had five students.

### Failed attempts and corrections

- `&&` failed under Windows PowerShell 5.1; use separate commands or semicolon/exit-code handling.
- The old CLI suggestion `npx supabase db remote commit ...` was not verified as the right inspect command; do not reuse blindly.
- The first parent search automation selected a native `<option>` instead of the result button and timed out; corrected to `.student-parent-result`.
- One registration assertion expected an intermediate status message; the page had already completed registration. Database confirmed success.
- Browser sign-out/login automations had transient route/checkbox detachment races. Explicit logout followed by a separate login worked.
- `git diff --check` initially flagged PDF bytes as trailing whitespace because Git treated PDF as text. Added `.gitattributes` `*.pdf binary`; staged check then passed.
- `git status` flags many more files modified than content diff shows. Sampled `git hash-object` values matched `HEAD`, yet `git update-index --refresh` said “needs update.” Cause not fully determined; do not reset/clean blindly.

## 3. TECHNICAL DETAILS

### Stack / observed versions

- Frontend: React `^19.2.4`, Vite `^8.0.1` (runtime build output showed Vite 8.0.3), React Router `^7.13.2`, plain CSS.
- Frontend packages: Supabase JS `^2.105.4`, `lucide-react ^1.7.0`, `recharts ^3.8.1`, `jspdf ^4.2.1`, `jspdf-autotable ^5.0.8`, `papaparse ^5.5.3`, `react-markdown ^10.1.0`, `remark-gfm ^4.0.1`.
- Backend: Node.js CommonJS, Express `^5.2.1`, Supabase JS `^2.105.4`, dotenv `^17.2.3`, cors `^2.8.6`.
- Python edge: Python 3.12 observed, OpenCV, InsightFace, ONNX Runtime. See `ai-service/edge/requirements.txt` for exact dependency list.
- Environment: Windows, PowerShell 5.1, Node v24.19.0 observed.

### Core paths

```text
PRISM-ai--web/src/App.jsx                     Routes and application shell
PRISM-ai--web/src/pages/Students.jsx          Student list/add/edit, optional parent link
PRISM-ai--web/src/pages/Students.css          Registration/parent form styles
PRISM-ai--web/src/components/LegalGate.jsx    Policy gate; hides protected children until verified/accepted
PRISM-ai--web/src/lib/policyAcceptance.js     Policy DB lookup/acceptance recording
PRISM-ai--web/src/legal/version.js            Current frontend policy versions
PRISM-ai--web/src/pages/ParentPortal.jsx       Linked child attendance/notifications/consent prompt
PRISM-ai--web/src/pages/ParentConsent.jsx       Parent biometric consent UI
PRISM-ai--web/src/pages/Attendance.jsx          Teacher manual attendance
PRISM-ai--web/src/hooks/useMarkAttendance.js    Attendance upsert + audit + async notification fanout
PRISM-ai--web/src/pages/Reports.jsx             Attendance filters and PDF/CSV exports
PRISM-ai--web/src/pages/AdminPanel.jsx           Admin account/AI/consent controls
server/server.js                               Express APIs, auth/roles, admin endpoints
server/manualStudentEntryGuard.js              Test-branch isolation guard
supabase/migrations/0001_initial_schema.sql     Base schema and RLS
supabase/migrations/0003_consent_and_policies.sql Policy/acceptance/biometric consent schema/RPCs
supabase/migrations/0006_remove_assistant_teacher_scoping.sql Teacher-only class scoping
supabase/migrations/0014_policy_privacy_v1_1_0.sql Privacy v1.1 registry and ordering fix
scripts/setup-manual-student-entry.mjs           Isolated test project setup/verify-only
scripts/test_ai_camera.py                       Legacy/local camera-index AI runner
ai-service/edge/face_recognition.py              InsightFace + emotion/engagement processing
docs/internal/fyp-srs-gap-review.md              SRS/test gap report
docs/internal/fyp-srs-gap-review.pdf             PDF rendering of the report
docs/internal/prism-ai-use-case.drawio            Editable diagrams.net UML use-case diagram
```

The full versions of all code/config/scripts are in the Git repository. The latest pushed code is on the branch/commit identified above. This handoff deliberately references source files rather than duplicating full source and creating a stale copy.

### API additions in pushed code

- `GET /api/admin/parents/search?q=...`: admin-only; requires at least two query characters; joins parent profiles to Supabase Auth emails; returns at most 20 matches.
- `POST /api/admin/students/:studentId/parents`: admin-only; validates student/parent UUID and relationship; verifies parent role; idempotent upsert by `(parent_id, student_id)`; preserves primary status; audit logs link action.
- New parent creation uses existing `POST /api/admin/users`; temporary password returned once when server generates it.

### Supabase/test setup

```text
Original project ref: noyafradgbejnufoxdoy (READ ONLY; 91 students at last verification)
Isolated test project ref: iwwhgbyivektupgqsrww
Frontend: http://localhost:5176
Backend: http://localhost:3002
```

Relevant commands (run only after confirming cwd and private test env):

```powershell
# from PRISM-ai--web
npm run dev
npm run build
npm run lint

# from server
npm run start

# repo root
node --check server/server.js
node scripts/setup-manual-student-entry.mjs --verify-only
```

`--verify-only` expects empty target tables and will fail after test records exist. Do not rerun setup/cleanup blindly. Frontend has build/lint scripts but no `npm test` script; server test script is a placeholder that exits with failure.

### Sensitive files — never print or commit

```text
.manual-student-entry/setup.local.json
.manual-student-entry/staff-logins.local.json
server/.env
server/.env.manual-student-entry
PRISM-ai--web/.env.manual-student-entry.local
```

These contain service keys, test passwords, and other credentials. Do not paste them into Claude chats or this handoff. Use local access only as needed and redact output.

## 4. CONTENT & DESIGN

- Name: **PRISM-AI**; full expansion above.
- Existing interface style: classroom journal / school almanac, cut-paper visual language.
- CSS colors found in `PRISM-ai--web/src/index.css`: paper `#F1E4C8`, paper-light `#FAF1DA`, ink `#1F1A12`, red `#E04A3F`, yellow `#F2C744`, blue `#2F75C9`, green `#4FA764`.
- Registration copy: “Parent / guardian”; parent link optional, may be done later. Face enrollment is separate and requires parent consent.
- Test rows and outcomes are in section 2 and in `docs/internal/fyp-srs-gap-review.md`.
- Draw.io shows assistant de-scoping note; this is intentional because current server supports only three active roles.

## 5. USER PREFERENCES

- English is current requested language. User briefly requested Malay, then explicitly switched back to English.
- User asked for low-token mode and clear simple wording; keep progress updates concise.
- User wants a step-by-step plan and wants the next step stated after each completed step.
- User says continue autonomously rather than repeatedly asking them to say “go” when scope is clear.
- User wants exact reports of test data, passed/failed items, and what remains.
- Preserve all unrelated changes and test records. Ask before deleting test data or performing destructive cleanup.
- Original database is never to be modified.
- User asked to push to `test/manual-student-entry`; it is already pushed. Do not push/merge further changes without explicit approval.
- Wait for camera before camera-dependent tests.

## 6. OPEN ITEMS / NEXT STEPS

### Before camera arrives

1. Review the draw.io diagram visually in diagrams.net; XML was validated but visual layout not checked in the app.
2. Review SRS tables as well as paragraphs; confirm assistant-role and emotion/risk delivery status with the team.
3. Add approved measurable NFRs. Do not invent latency/FPS targets before testing the target camera/laptop.
4. Test manual attendance corrections/overrides, realtime propagation, idempotent repeat marks, admin direct API restrictions, consent grant/refusal/withdrawal, and enrollment blocked without consent. Do not grant consent on a real person’s behalf.
5. Review leftover working-tree changes before cleanup. Do not reset/delete files; generated Playwright artifacts and modified vendor files are present.
6. Finish report/presentation/rubric review if user provides the actual marking rubric.

### When camera arrives

1. Confirm exact Tapo model/revision/firmware and official RTSP support.
2. Connect camera/laptop and verify live stream.
3. Adapt the current camera-index input if RTSP needs a URL source.
4. With properly consented test data, test face enrollment/recognition, unknown faces, automatic attendance, parent/teacher notifications, reconnect, and duplicate detections.
5. Record observed FPS/latency and update SRS with evidence.

## 7. ANYTHING ELSE

- Current pushed branch and exact head:

```text
origin: https://github.com/UMAR-ZHARIEF/PRISM-AI-FYP2.git
branch: test/manual-student-entry
commit: 6c9919016c92f5398b78272f4861c7bdca64536f
```

- No PR has been created. GitHub offered: `https://github.com/UMAR-ZHARIEF/PRISM-AI-FYP2/pull/new/test/manual-student-entry`.
- Second remote `fyp1` points to `https://github.com/UMAR-ZHARIEF/PRISM-AI.git`; do not confuse it with `origin`.
- Last observed Git status still contained many modified/untracked paths, including Playwright artifacts, local docs, InsightFace vendor tree, scripts, README/SRS files. Two pushed commits contain only the reviewed files. Check `git status`, `git diff`, and `git diff --cached` before any further commit.
- Last build/lint/server syntax/diff checks passed. Vite warns the main bundle is ~1.8 MB, above its 500 KB advisory threshold.
- Original database count last rechecked as 91; isolated test DB count last rechecked as five.
