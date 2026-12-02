# SRS v4.0 — Correction List

Prepared 2026-12-01 against `PRISM-AI_FYP1_SRS.docx` (Version 4.0, 934 paragraphs),
verified line-by-line against the code and migrations. Paragraph numbers are
sequential body paragraphs as extracted from `word/document.xml`; use the quoted
text to locate each item in Word.

## Summary

| # | Issue | Severity | Status |
| --- | --- | --- | --- |
| 1 | Assistant role described as active in 9 places | **High** — factually wrong about behaviour | Fix before submission |
| 2 | RLS described without teacher class-scoping | **High** — understates the security model | Fix before submission |
| 3 | `PRISM_AI_SRS_v3_FINAL.docx` conflicts with v4 | Medium | Mark superseded |
| 4 | Duplicate byte-identical v4 `.docx` | Medium | Delete one copy |
| 5 | NFR sections 5.1–5.5 not measurable | Medium | Blocked on camera hardware |
| 6 | Emotion/risk FYP1 vs FYP2 tagging | Low | Confirm with team |
| 7 | Behaviour changed by the 2026-12-01 code review | Low | Check the SRS wording matches |

**Already correct — no action:** the 512-dimensional embedding figure is right
throughout v4 (13 occurrences, including REQ-24 and REQ-46). An earlier review
suggested v4 still claimed 128-D/pgvector; it does not. Only the v3 document does.

---

## 1. Assistant role (High)

### The actual situation

- `supabase/migrations/0001_initial_schema.sql:15` defines
  `create type public.user_role as enum ('admin','teacher','parent','assistant')`
  — the enum **does** still contain four values.
- `supabase/migrations/0006_remove_assistant_teacher_scoping.sql` deleted the sole
  assistant account, redefined `is_staff()` as admin-or-teacher only, and states in
  its own header: *"The 'assistant' value stays in the user_role enum."*
- `server/server.js:882` sets `VALID_ROLES = ['admin','teacher','parent']`, so the
  API refuses to create an assistant account.

So the SRS is **not** wrong about the enum. It is wrong about **behaviour**: it
describes an assistant who can sign in, is treated as staff by RLS, and can be
created by an administrator. None of that is true.

Recommended framing: keep one honest sentence acknowledging the legacy enum value,
and correct every behavioural claim to three active roles.

### Edits

| Para | Current text | Change to |
| --- | --- | --- |
| p31 (changelog) | "Established the four roles (administrator, teacher, parent, assistant)." | "Established the user roles (administrator, teacher, parent)." Add a following line: "Superseded by migration 0006, which withdrew the assistant role from all authorisation paths." **This entry matters:** v4 deliberately *established* four roles, so the mismatch is not a typo — the SRS was written against the pre-0006 design and the code later reversed it. Say so explicitly rather than quietly deleting the word. |
| p210 | "PRISM-AI recognises four human roles, defined by the user_role enum (admin, teacher, parent, assistant), plus one internal non-human actor." | "PRISM-AI recognises three active human roles — administrator, teacher and parent — plus one internal non-human actor. The `user_role` enum retains a fourth legacy value, `assistant`, which migration 0006 removed from every authorisation path; it is not assignable and satisfies no access check." |
| p226–p230 | Table row: "Assistant (teaching assistant)" / "As required, supporting a teacher" / "Low" / "Staff-level read access to classroom and attendance data… **Treated as staff by Row-Level Security**…" / "Secondary" | **Delete the whole row.** p229's claim is now false: `is_staff()` excludes assistant. If the role must stay visible for history, move it to a "Withdrawn during FYP1" note outside the active-roles table. |
| p297 | "Four user roles only: admin, teacher, parent, assistant. Defined by the user_role enum." | "Three assignable user roles: admin, teacher, parent. The `user_role` enum additionally retains the non-assignable legacy value `assistant`." |
| p387 (REQ-03) | "…role-based access control across the four roles: administrator, teacher, assistant and parent." | "…role-based access control across the three active roles: administrator, teacher and parent." |
| p392 (REQ-07a) | "…staff (administrator, teacher, assistant) may read classroom data…" | See item 2 below — this line needs both the assistant removal **and** the teacher-scoping correction. |
| p477 (REQ-31) | "…role (administrator, teacher, parent or assistant); the role must be one of the four valid roles." | "…role (administrator, teacher or parent); the role must be one of the three valid roles." Matches `VALID_ROLES` exactly. |
| p483 (REQ-37) | "…parents and assistants shall be blocked from these controls." | "…parents shall be blocked from these controls." |
| p703 | "…staff (administrator, teacher, assistant) able to read classroom data; parents limited to their own children." | See item 2. |

---

## 2. RLS description omits teacher class-scoping (High)

p392 (REQ-07a) and p703 both describe staff as able to "read classroom data"
without qualification. That was true before migration 0006; it is not true now.

`0006` added `teacher_class_ids(uid)` and rewrote `students_select_staff`,
`class_sections_select_staff` and `attendance_select_staff` so that **an
administrator sees all rows, but a teacher sees only rows belonging to the class
sections they actually teach.** The same scoping applies to
`attendance_insert_staff` and `attendance_update_staff`.

This understates your own security model, which is the strongest part of the
system — worth correcting for credit, not just accuracy.

Suggested replacement for both paragraphs:

> The database shall enforce Row-Level Security independently of the client:
> administrators have unrestricted access; teachers may read and write only data
> belonging to the class sections they teach, resolved by `teacher_class_ids()`
> (homeroom sections plus all sections of year groups in which they teach a
> subject); parents may access only their own linked children.

Evidence available: direct-API authorisation matrix, 59 checks, 0 failures —
`scripts/test-auth-matrix.mjs`, recorded in `fyp-srs-gap-review.md`.

---

## 3. Superseded v3 document (Medium)

`ai-service/PRISM_AI_SRS_v3_FINAL.docx` specifies 128-dimensional embeddings with
pgvector. The implemented system uses 512-dimensional embeddings compared by
cosine similarity at a 0.40 threshold, stored locally
(`ai-service/edge/face_recognition.py`). Mark the file superseded or move it to an
archive folder so it cannot be graded as current.

## 4. Duplicate v4 document (Medium)

`PRISM-AI_FYP1_SRS.docx` and `PRISM-AI_FYP1_SRS copy.docx` are **byte-identical**
(8,964,399 bytes each, verified with `cmp`). Keep one authoritative copy. Decide
deliberately which filename is the submission artefact before deleting the other.

## 5. Non-functional requirements (Medium — blocked)

Sections 5.1–5.5 contain no measurable criteria and section 4.2 Hardware
Interfaces is empty. **Do not write FPS or latency targets yet.** The Tapo camera
has not arrived and its exact model, revision, firmware and RTSP support are
unverified. Measure on the real camera and laptop, then state the figures with the
measurement method beside them.

## 6. FYP1 / FYP2 tagging (Low)

v4 uses a deliberate per-feature phase tag and marks the emotion-analytics engine
and predictive at-risk model as "designed; FYP2" (33 references). The repository,
however, contains `EmotionEngine`, engagement summaries, risk scores, and three
live `/api/engagement/*` endpoints. The tags are not obviously wrong — partial
implementation ahead of schedule is normal — but confirm with the team whether any
feature should be re-tagged, and do so only after it has been validated
end-to-end. Claiming an unvalidated feature as delivered is worse than a
conservative tag.

## 7. Behaviour changed by the 2026-12-01 code review (Low)

The fixes listed in `fyp-srs-gap-review.md` ("Fixes from code review") change
behaviour the SRS may describe. Check the current v4 wording for each and align it
only where it differs; this list has not been compared against the document text.

- **At-risk rule.** A student is at risk when disengaged time plus off-camera time
  exceeds the threshold (`app_settings.engagement_at_risk_threshold`, default 0.60).
  The teacher alert reports both figures. If the SRS defines at-risk on
  disengagement alone, update it.
- **Attendance precedence.** The first record of the day wins. An AI detection never
  overwrites an existing record, including a teacher's manual mark; a teacher can
  still change any record by hand.
- **Student identity in face recognition.** Enrolments are matched to students by
  their database ID, not by name. If the SRS says recognition matches on the
  student's name, update it.
