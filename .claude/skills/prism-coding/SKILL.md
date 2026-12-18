---
name: prism-coding
description: PRISM-AI engineering conventions and hard safety rules. Load before editing server/, supabase/migrations/, PRISM-ai--web/src hooks or pages, ai-service/edge/, or before running/testing anything against the database. Covers the two-database isolation rule, the RLS-first security model, auth guards and their status codes, migration conventions, and Windows shell gotchas.
---

# PRISM-AI Engineering Conventions

UniKL MIIT final-year project. Malaysian primary school, Years 1–6.
Path: `Tapo IP camera → Python AI (laptop) → Express API → Supabase → React`.

## Hard rules — violating these is a real incident

1. **Two databases. Production is read-only, always.**
   - `noyafradgbejnufoxdoy` — **PRODUCTION. 91 real students. NEVER write.**
   - `iwwhgbyivektupgqsrww` — isolated test project. All work happens here.
   Before any DB operation, confirm which ref you are pointed at.

2. **Never read, print, commit, or paste these files:**
   `server/.env` · `server/.env.manual-student-entry` ·
   `PRISM-ai--web/.env.local` · `PRISM-ai--web/.env.manual-student-entry.local` ·
   `.manual-student-entry/setup.local.json` · `.manual-student-entry/staff-logins.local.json`
   They hold Supabase service keys and 43 staff passwords. All are git-ignored;
   `.claude/settings.json` additionally denies the Read tool on them. When a
   script needs a credential, have the *script* read the file — never surface
   the value.

3. **Never fabricate consent.** This system handles biometric data of minors.
   Do not insert `policy_acceptances` or `biometric_consents` rows to make a
   flow pass, and never grant consent on another person's behalf. If a consent
   gate blocks a test, fix the gate's logic or use a consenting adult subject.

4. **Don't `git reset --hard` or `git clean`.** `git status` reports ~133
   modified files whose content diffs are empty (unresolved Windows
   CRLF/mtime issue), and real untracked work is mixed in. Inspect, never
   bulk-discard.

5. **No commits or pushes without explicit approval.** Remote `origin` is
   `UMAR-ZHARIEF/PRISM-AI-FYP2`; `fyp1` is a *different* repo
   (`UMAR-ZHARIEF/PRISM-AI`) — never push there by accident.

## Security model: RLS first, UI second

Access control lives in the **database**, not the interface. ~87 RLS policies
across 17 migrations. Hiding a button is not security — the test that matters
is whether a parent authenticated directly against Supabase, bypassing React,
can read another family's child. Any new table needs RLS policies in the same
migration that creates it.

**Exactly three roles.** `server/server.js` → `VALID_ROLES = ['admin','teacher','parent']`.
The SRS v4 still describes an "assistant" role; the code removed it in
`0006_remove_assistant_teacher_scoping.sql`. The code is correct — fix the SRS,
don't re-add the role.

## Backend — `server/server.js` (CommonJS, Express 5)

Four guards, each with distinct status codes. Match these exactly when testing:

| Guard | Allows | Rejections |
|---|---|---|
| `requireAdmin` | `admin` | 401 `Missing token` / 401 `Invalid token` / 403 `No profile` / 403 `Admin only` |
| `requireAdminOrTeacher` | `admin`,`teacher` | … / 403 `Admin or teacher only` |
| `requireStaff` | `admin`,`teacher` | … / 403 `Staff only` |
| `requireBridgeKey` | valid `X-API-Key` | 401 `Invalid or missing API key` |

All 25 routes are guarded; `/api/health` is the only public one. Mutating admin
endpoints write an `audit_logs` row via `logAudit(...)` — keep that for any new
mutating endpoint.

**Isolation guard:** `server/manualStudentEntryGuard.js` runs at
`server.js:19` and throws on startup unless `MANUAL_STUDENT_ENTRY_TEST=true`,
the source/test refs differ, `SUPABASE_URL` is exactly
`https://<TEST_REF>.supabase.co/`, and `PORT=3002`. Do not weaken it.

**AI kill-switch:** on this branch a stub `POST /api/attendance` is registered
*before* the real AI-bridge handler, so detections always 409. That ordering is
the safety mechanism — do not reorder those blocks.

## Migrations — `supabase/migrations/`

Idempotent SQL (`IF NOT EXISTS`, conditional updates) so re-running is safe.
Numbered `NNNN_description.sql`. **Note:** `0003_` and `0005_` each have two
files; ordering is filename-alphabetical and already applied — don't renumber.
New work continues from `0016_`.

## Frontend — `PRISM-ai--web/`

React 19 + Vite 8 + React Router 7. Data access goes through the 17 hooks in
`src/hooks/` (`useStudents`, `useMarkAttendance`, …) — don't call Supabase
directly from a page. Route protection is `<ProtectedRoute requireRole={…}>`;
policy gating is `<LegalGate>`, which must return `null` while checking and
render only the gate until accepted (it previously leaked children — don't
regress that).

## Running it

```powershell
# PRISM-ai--web
npm run dev     # http://localhost:5176
npm run lint
npm run build

# server
npm run start   # http://localhost:3002

# repo root
node --check server/server.js
```

`node scripts/setup-manual-student-entry.mjs --verify-only` expects empty
tables and now fails by design — test records exist. Don't "fix" it by rerunning
setup or cleanup.

**There is no real test suite.** No `npm test` on the frontend; the server's is
a failing placeholder. The only test file is `src/pages/cameraStreamState.test.js`.
Verification is manual — record results rather than assuming.

## Windows shell

PowerShell 5.1 has no `&&`, no ternary, no `??`. Use `;` or `if ($?) { … }`.
Prefer the Bash tool for POSIX scripting. In Git Bash, `PATH` entries must be
POSIX-form (`/c/Users/...`), not `C:/Users/...`.

## Camera work — blocked

Exact Tapo model/revision/firmware and official RTSP support are unverified.
Current input is a camera index, not an RTSP URL. Embeddings are **512-D**
(`ai-service/edge/face_recognition.py`), cosine match threshold 0.4, MJPEG
preview on port 5174. The old v3 SRS claiming 128-D/pgvector is stale.
**Do not invent FPS or latency NFRs — measure on real hardware first.**
