# Isolated manual-student-entry test

Branch: `test/manual-student-entry`.

This environment uses an independent Supabase project. It does **not** erase
students from the original database and does not run the demo-data seeder.

## Kept in the test project

- Copies of administrator and teacher accounts (same names, email addresses and roles).
- Years, subjects and classes.
- Homeroom and subject-teacher assignments, remapped to the copied test accounts.
- Basic school settings and the policy registry required for login.

The copies receive separate test passwords. The setup never changes source
passwords or accounts. Test logins are written to the gitignored
`.manual-student-entry/staff-logins.local.json`; do not share or commit that file.

## Initially empty

Students, attendance, parent links, teacher notes, biometric consent,
engagement samples/summaries/risk scores, notifications, events, public audit
logs and the demo AI model registry. Parent accounts are not copied.

## One-time setup

The machine needs Node.js, installed backend dependencies, and the Supabase CLI.
Sign in locally using `supabase login` with an account that can create projects
in an accessible organization. It may be your own test organization; ownership
of the original organization is not required to read the source configuration.
A token scoped only to the existing
project is insufficient; `supabase orgs list` must show an accessible organization.
Do not paste tokens or database passwords into chat.

From the repository root:

```powershell
git switch test/manual-student-entry
node scripts/setup-manual-student-entry.mjs
```

The script:

1. Reads only staff/reference rows and student counts from the source connection
   in `server/.env`. It does not modify that file.
2. Creates `PRISM-AI Manual Student Entry` in an accessible organization,
   preferring the original organization when available, and the source region
   (Singapore when source management metadata is unavailable). With multiple
   organizations, use `--organization-id` to select the test organization.
3. Verifies the target reference differs from the source.
4. Links a private CLI working directory to **the target only** and applies the
   repository migrations there, in filename order.
5. Copies staff and class structure, without importing any students.
6. Writes separate ignored frontend/backend test environment files and verifies
   empty target tables and the preserved source student count.

Private setup state is saved under `.manual-student-entry/` so provisioning can
resume. If the target has any student-related records, rerunning setup stops
instead of deleting them.

Read-only source inspection is available without provisioning:

```powershell
node scripts/setup-manual-student-entry.mjs --inspect-source
```

After initialization, recheck the empty target and exact teacher assignments
without provisioning or copying any data again:

```powershell
node scripts/setup-manual-student-entry.mjs --verify-only
```

## Run after setup succeeds

Terminal 1:

```powershell
cd "D:\AG folder\Projects\PRISM-AI\server"
npm start
```

Terminal 2:

```powershell
cd "D:\AG folder\Projects\PRISM-AI\PRISM-ai--web"
npm run dev
```

- Test frontend: `http://localhost:5176`
- Test backend: `http://localhost:3002`
- Dashboard displays a **Manual-entry test** marker.

Both entry points refuse missing/mismatched test configuration, rather than
falling back to the original database. AI enrollment, recognition, face removal
and incoming AI detections are disabled, and the test server never reconciles
or deletes another environment's AI PID/enrollment file.

## Verification before entering the first student

- Sign in with a copied admin and confirm the Students page is empty.
- Sign in as a copied teacher and confirm the original class assignments appear.
- Check `.manual-student-entry/verification.json` for source/target references,
  staff/class counts and zero student-table counts.
- Add the first student through **Students → Add Student** only after those checks.
- No test records should ever be entered into the source database.

## If provisioning returns 403 Forbidden

The current CLI identity cannot create a project in that organization. Log out
and sign in through the browser with an organization account permitted to create
projects, then rerun the setup. Do not reset, clear or migrate the original
project as a workaround.

## Checks

```powershell
node --test server/manualStudentEntryGuard.test.cjs server/streamReadiness.test.cjs PRISM-ai--web/src/pages/cameraStreamState.test.js
```

After the private test configuration has been generated, `npm run build` and
`npm run lint` can be run in `PRISM-ai--web`. Missing test configuration is an
intentional startup/build error, not permission to use the original env.
