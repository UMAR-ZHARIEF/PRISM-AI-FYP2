# PRISM-AI Supabase

This directory holds the SQL that turns the PRISM-AI primary school
management system from a mock-data prototype into a real Postgres-backed
application running on Supabase.

## What is in here

- `migrations/0001_initial_schema.sql` - Initial schema. Creates the
  `user_role` and `attendance_status` enums, all `public` tables
  (profiles, years, subjects, class_sections, subject_teachers,
  students, parent_students, attendance_records, teacher_notes,
  audit_logs, notifications, school_events, ai_models), indexes,
  triggers (auto-updated `updated_at`, auto-profile on signup),
  helper functions (`is_admin`, `is_staff`, `current_role`), and
  Row Level Security policies for every table.
- `seed.sql` - Reference data only: the 6 years, the 6 KSSR
  subjects, and the 30 class sections (5 classes per year) with their
  exact frontend colours. Safe to re-run; uses `on conflict` upserts.

## Migrations

Migrations live in `migrations/` and are intended to be applied **in
filename order**, up to the last file in the folder. The numbers `0003`
and `0005` are each used by two files; run both, in alphabetical order:

1. `0001_initial_schema.sql` - tables, enums, indexes, triggers, RLS.
2. `0002_notifications_scope.sql` - adds the Option B "bulletin board"
   `scope` column to `notifications` (direct user, role, or global
   targeting) with matching RLS visibility rules.
3. `0003_consent_and_policies.sql` - PDPA consent and policy
   infrastructure: the `policy_documents`, `policy_acceptances`, and
   `biometric_consents` tables with their RLS policies.
4. `0003_notifications_staff_insert.sql` - lets any authenticated user
   insert into `notifications` (needed by the client-side attendance
   fanout); touches only the INSERT policy. Replaced by the staff-only
   rule in `0006` and `0015`.
5. `0004_parent_read_homeroom_teacher.sql` - lets parents read the
   profile of their children's homeroom teacher (the Parent Portal
   contact card).
6. `0005_app_settings_and_checkout.sql` - adds
   `attendance_records.time_out` and the single-row `app_settings`
   table (school name, late cutoff, AI detection settings).
7. `0005_teacher_class_access_control.sql` - limits teachers to their
   homeroom class for classes, students and attendance. `0006` replaces
   these policies.
8. `0006_remove_assistant_teacher_scoping.sql` - removes the assistant
   role from every authorization path and scopes teacher read/write
   access to the classes they actually teach. Deletes the account
   `rina@prismai.edu`, if it exists.
9. `0007_med_low_fixes.sql` - removes parent access to teacher notes,
   stops the admin inbox over-collecting notifications, and lets a
   note be edited by its author alone.
10. `0008_engagement.sql` - engagement tracking schema: raw
    frame-batch records, per-student per-day summaries, RLS, emotion
    knobs in `app_settings`, and the `aggregate_engagement` rollup
    function.
11. `0009_emotion_check_alignment.sql` - widens the
    `engagement_records.emotion` CHECK constraint to the ten labels of
    the old 10-class emotion model. `0027` adds the current ones.
12. `0010_autorestart_setting.sql` - adds the `autorestart_ai`
    `app_settings` toggle behind the server's crash auto-restart,
    default on.
13. `0011_risk_scores.sql` - `engagement_risk_scores`: rolling
    two-week per-student risk scores, bands, and trigger reasons
    computed server-side from the engagement history.
14. `0012_classroom_label.sql` - adds the `classroom_label`
    `app_settings` column: the string the Python edge stamps on every
    detection as the payload's `classroom_id`, defaulting to
    `CLASS_1A`.
15. `0013_teacher_note_delete_own.sql` - lets a teacher delete their
    own notes: the `teacher_notes_delete_own` DELETE policy alongside
    the existing admin path, fixing the silent no-op delete (defect
    D8).
16. `0014_policy_privacy_v1_1_0.sql` - registers the privacy policy
    version 1.1.0 row in `policy_documents` (effective 2026-10-26) so
    re-consent and the login acceptance recorder can resolve it.
17. `0015_notifications_insert_staff_alignment.sql` - sets the
    `notifications` INSERT policy to staff only, matching the hosted
    database.
18. `0016_absence_email_settings.sql` - adds the `app_settings` columns
    for the daily absence email: on/off, cutoff time and last date sent.
19. `0017_policy_registration_sections.sql` - registers privacy 1.2.0
    and terms 1.1.0.
20. `0018_policy_feeling_disclosure.sql` - registers privacy 1.3.0,
    terms 1.2.0 and biometric 1.1.0.
21. `0019_policy_feeling_disclosure_effective_at.sql` - moves the start
    of the three `0018` versions to midnight Malaysian time.
22. `0020_engagement_emotion_nullable.sql` - lets a "looking away"
    sample be stored without an emotion, and leaves those samples out of
    the day's dominant emotion.
23. `0021_audit_actor_and_marked_by_self.sql` - staff can write audit
    and attendance rows only under their own name.
24. `0022_school_holidays.sql` - adds the `school_holidays` table; the
    absence email skips those dates.
25. `0023_audit_manual_actions.sql` - adds triggers that log manual
    attendance marks and student adds or edits in `audit_logs`.
26. `0024_leaver_deactivation.sql` - adds `profiles.is_active` and blocks
    new sign-ins for deactivated accounts. Nothing is deleted.
27. `0025_student_photos.sql` - creates the private `student-photos`
    storage bucket. Only administrators can add, replace or delete
    photos; any signed-in user can read them until `0031`.
28. `0026_lock_user_roles.sql` - new sign-ups always become `parent`, and
    users can change only their own name, phone and avatar. Update and
    restart the server **before** running it.
29. `0027_emotion_four_class_labels.sql` - adds the current model's four
    labels (focused, happy, upset, worried) and keeps the old ones.
30. `0028_policy_four_feeling_labels.sql` - registers privacy 1.4.0 and
    biometric 1.2.0. Every user must accept the privacy policy again, and
    feeling readings pause for each child until a parent agrees again.
31. `0029_policy_initial_dates.sql` - backdates terms 1.0.0 and biometric
    1.0.0, so a new database does not treat them as the current versions.
32. `0030_data_api_grants.sql` - explicitly grants the server and signed-in
    users the table access they need, instead of relying on the project's
    default grants.
33. `0031_student_photos_read_access.sql` - parents can no longer open
    student photos.
34. `0032_active_staff_and_photo_scope.sql` - deactivated accounts lose
    access at once, even while signed in, and only administrators can read
    the photo storage directly. Teachers get their own students' photos
    through the server. Needs `0024` and `0031`.
35. `0033_hide_readings_after_withdrawal.sql` - staff can no longer read a
    child's stored engagement data and risk scores unless the parent's
    latest answer is yes. Nothing is deleted, and a new yes shows them
    again.
36. `0034_remove_details_from_engagement_alerts.sql` - removes the child's
    name and readings from engagement alerts already sent. This cannot be
    undone. Update and restart the server **before** running it.
37. `0035_drop_unused_functions.sql` - drops four old helper functions that
    nothing uses any more. No data or access rules change. Needs `0006`.
38. `0036_limit_teacher_class_ids.sql` - signed-in users can no longer look
    up another teacher's classes. Teachers still get their own, and the
    server still gets any teacher's. Needs `0032`.
39. `0037_limit_policy_acceptance_check.sql` - signed-in users can no
    longer check whether someone else has accepted the policies.

`0029` to `0037` have not been run on a real database yet.

Running a file twice in a row is safe, but re-running an older file on
its own is not: it can undo a newer one. If you re-run a file, re-run
every later file too, in order. One exception: `0009` fails once readings
with the four new labels are stored; skip it then, because `0027`
includes its labels.

If requests fail with `42501 permission denied`, do not run a blanket
grant to `authenticated` after `0026`: it would let users change their
own role again.

## Applying to a hosted Supabase project

1. Open the Supabase dashboard for your project.
2. Go to **SQL Editor** in the left sidebar.
3. Click **New query**.
4. Paste the entire contents of `migrations/0001_initial_schema.sql`
   into the editor and click **Run**.
5. Do the same for every other file in `migrations/`, one at a time, in
   filename order.
6. Click **New query**, paste the entire contents of `seed.sql` and click **Run**.
7. In **Table Editor**, confirm that `years` has 6 rows, `subjects`
   has 6 rows, and `class_sections` has 30 rows.

The dashboard steps above are not the only option: migrations can also
be applied through the Supabase MCP server, whose
`supabase_apply_migration` tool runs the SQL and records it in the
project's migration history.

After this you can sign up users through the normal Supabase Auth flow.
The `on_auth_user_created` trigger will automatically create a matching
row in `public.profiles`, always with the role `parent` (since
`0026_lock_user_roles.sql`). The server sets any other role with the
service-role key when an admin adds or edits a user. Re-running `0001`
restores the old trigger and older, looser access policies, so run every
later file again after it (see the re-run rule under Migrations).

## Migration of students / teachers / attendance

The bulk import of the 90 mock students, 43 mock staff, and any
attendance history is **intentionally deferred** to a later phase.
Those rows require real `auth.users` entries (so that RLS works and
teachers / parents can log in), and creating `auth.users` rows safely
needs the Supabase admin API or `service_role` key, which cannot be
exercised from a plain SQL migration.

Migrations are numbered in sequence, so the bulk import will land as the
next free number, or as a Node script that
uses `@supabase/supabase-js` with the service role key, once auth
flows have been wired into the frontend.
