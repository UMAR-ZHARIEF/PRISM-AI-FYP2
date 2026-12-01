/**
 * PRISM-AI — AI attendance must never overwrite an existing record.
 *
 * Checks the fix in commit 5ccb7a8: the AI bridge inserts attendance with
 * ON CONFLICT DO NOTHING (supabase-js `ignoreDuplicates: true`) and treats an
 * empty `.select()` result as "already recorded", skipping the notification.
 * POST /api/attendance is stubbed on this branch, so this script runs the
 * same database call directly against the ISOLATED TEST project.
 *
 * Run:  node scripts/test-attendance-no-overwrite.mjs
 *
 * WORKFLOW
 *   0. Safety   load server/.env.manual-student-entry, run the server's own
 *               isolation guard, refuse unless the URL is the test project
 *   1. Source   confirm server.js still uses ignoreDuplicates on that insert
 *   2. Setup    pick one test student; refuse if they already have a record
 *               on the sentinel date (2099-01-01)
 *   3. Case A   teacher marks ABSENT, then an AI detection arrives
 *               → insert returns no row, record still ABSENT, teacher kept
 *   4. Case B   no record yet, AI detection arrives
 *               → insert returns 1 row (the normal path still works)
 *   5. Case C   a second AI detection later (e.g. after a server restart)
 *               → insert returns no row, first arrival time kept
 *   6. Cleanup  delete only this student's sentinel-date row, verify gone
 *
 * SAFETY
 *  - Credentials are read here and never printed.
 *  - Only one row is ever written: one student, date 2099-01-01. It is
 *    removed in a finally block even when a check fails.
 *  - Never touches biometric_consents, policy_acceptances or notifications.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(ROOT + 'server/package.json');
const { createClient } = require('@supabase/supabase-js');
const { assertManualStudentEntryEnvironment } = require('./manualStudentEntryGuard.js');

const TEST_REF = 'iwwhgbyivektupgqsrww';
const PROD_REF = 'noyafradgbejnufoxdoy';
const SENTINEL_DATE = '2099-01-01';
const MARKER = 'TEST attendance-no-overwrite';

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  -> ${detail}`}`);
}
function abort(msg) {
  console.error(`ABORT: ${msg}`);
  process.exit(2);
}

// ── 0. Safety ────────────────────────────────────────────────────────────
console.log('0. Safety checks');
const envFile = ROOT + 'server/.env.manual-student-entry';
if (!fs.existsSync(envFile)) abort('server/.env.manual-student-entry not found');
const env = Object.fromEntries(
  fs.readFileSync(envFile, 'utf8')
    .split(/\r?\n/).filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')]; }),
);
try { assertManualStudentEntryEnvironment(env); } catch (e) { abort(`isolation guard: ${e.message}`); }
const host = new URL(env.SUPABASE_URL).hostname;
if (host.includes(PROD_REF)) abort('pointed at PRODUCTION — refusing');
if (host !== `${TEST_REF}.supabase.co`) abort(`unexpected project ${host} — refusing`);
console.log(`  PASS  isolation guard passed; target is the test project (${TEST_REF})`);

const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// The exact insert the AI bridge performs (server.js step 7).
async function aiInsert(studentId, status, arrivalTime) {
  return supabase
    .from('attendance_records')
    .upsert({
      student_id: studentId,
      date: SENTINEL_DATE,
      status,
      arrival_time: arrivalTime,
      marked_by: null,
      marked_at: new Date().toISOString(),
      notes: `AI detection from ${MARKER}`,
    }, { onConflict: 'student_id,date', ignoreDuplicates: true })
    .select('id');
}
async function readRow(studentId) {
  const { data, error } = await supabase
    .from('attendance_records')
    .select('status, arrival_time, marked_by, notes')
    .eq('student_id', studentId).eq('date', SENTINEL_DATE)
    .maybeSingle();
  if (error) throw new Error(`read failed: ${error.message}`);
  return data;
}
async function clearRow(studentId) {
  const { error } = await supabase
    .from('attendance_records')
    .delete()
    .eq('student_id', studentId).eq('date', SENTINEL_DATE);
  if (error) throw new Error(`cleanup failed: ${error.message}`);
}

// ── 1. Source ────────────────────────────────────────────────────────────
console.log('1. Server code uses the same call');
const serverSrc = fs.readFileSync(ROOT + 'server/server.js', 'utf8');
check("server.js attendance insert has { onConflict: 'student_id,date', ignoreDuplicates: true }",
  serverSrc.includes("{ onConflict: 'student_id,date', ignoreDuplicates: true }"));
check('server.js skips the notification when nothing was inserted',
  /if \(!inserted \|\| inserted\.length === 0\)/.test(serverSrc));

// ── 2. Setup ─────────────────────────────────────────────────────────────
console.log('2. Setup');
const { data: students, error: stuErr } = await supabase
  .from('students').select('id').order('id').limit(1);
if (stuErr || !students?.length) abort(`no test student available (${stuErr?.message || 'empty table'})`);
const studentId = students[0].id;
const { data: staff, error: staffErr } = await supabase
  .from('profiles').select('id').in('role', ['admin', 'teacher']).order('id').limit(1);
if (staffErr || !staff?.length) abort(`no staff profile to act as the marking teacher (${staffErr?.message || 'none'})`);
const teacherId = staff[0].id;
if (await readRow(studentId)) abort(`student already has a ${SENTINEL_DATE} record — not touching it`);
console.log(`  PASS  using one test student and one staff profile; no existing ${SENTINEL_DATE} record`);

let wroteSomething = false;
try {
  // ── 3. Case A ──────────────────────────────────────────────────────────
  console.log('3. Case A: teacher marked ABSENT, then an AI detection arrives');
  const { error: manErr } = await supabase.from('attendance_records').insert({
    student_id: studentId, date: SENTINEL_DATE, status: 'absent',
    arrival_time: null, marked_by: teacherId, notes: `${MARKER} (manual MC)`,
  });
  if (manErr) abort(`could not create the manual record: ${manErr.message}`);
  wroteSomething = true;
  const a = await aiInsert(studentId, 'late', '08:15:00');
  check('AI insert raised no error', !a.error, a.error?.message);
  check('AI insert returned no row (server would skip the notification)', Array.isArray(a.data) && a.data.length === 0, JSON.stringify(a.data));
  const rowA = await readRow(studentId);
  check('record still ABSENT', rowA?.status === 'absent', rowA?.status);
  check("teacher's marked_by kept", rowA?.marked_by === teacherId);
  check('arrival_time still empty', rowA?.arrival_time === null, rowA?.arrival_time);
  await clearRow(studentId);

  // ── 4. Case B ──────────────────────────────────────────────────────────
  console.log('4. Case B: no record yet, AI detection arrives');
  const b = await aiInsert(studentId, 'present', '07:45:00');
  check('AI insert returned exactly 1 row', !b.error && b.data?.length === 1, b.error?.message || JSON.stringify(b.data));
  const rowB = await readRow(studentId);
  check('record is PRESENT at 07:45', rowB?.status === 'present' && rowB?.arrival_time === '07:45:00', JSON.stringify(rowB));

  // ── 5. Case C ──────────────────────────────────────────────────────────
  console.log('5. Case C: a later AI detection (e.g. after a server restart)');
  const c = await aiInsert(studentId, 'late', '10:02:00');
  check('AI insert returned no row', !c.error && c.data?.length === 0, c.error?.message || JSON.stringify(c.data));
  const rowC = await readRow(studentId);
  check('record still PRESENT at 07:45 (not flipped to late)', rowC?.status === 'present' && rowC?.arrival_time === '07:45:00', JSON.stringify(rowC));
} finally {
  // ── 6. Cleanup ─────────────────────────────────────────────────────────
  console.log('6. Cleanup');
  if (wroteSomething) {
    await clearRow(studentId);
    check(`sentinel ${SENTINEL_DATE} record removed`, (await readRow(studentId)) === null);
  } else {
    console.log('  nothing was written');
  }
}

console.log(failed ? `\n${failed} check(s) FAILED` : '\nall checks passed');
process.exitCode = failed ? 1 : 0;
