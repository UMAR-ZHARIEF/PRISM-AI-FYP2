/**
 * PRISM-AI — an admin cannot change their own role.
 *
 * Checks the fix in commit f9d2a38: PATCH /api/admin/users/:id refuses a
 * role change when the target is the signed-in admin, so the last admin can
 * never lock everyone out of the Admin Panel.
 *
 * Run:  node scripts/test-self-demotion.mjs      (server must be up on :3002)
 *
 * WORKFLOW
 *   1. Sign in as the test admin; read their own role (must be admin)
 *   2. PATCH self → role teacher / parent   → expect 400, nothing changed
 *   3. Re-read own role                      → still admin
 *   4. Control: PATCH a non-existent user → role teacher
 *                                            → expect 404 (guard only blocks self)
 *   5. Control: teacher PATCHes their own role → expect 403 Admin only
 *
 * SAFETY
 *  - Credentials are read here and never printed.
 *  - If the guard were broken, step 2 would really demote the test admin, so
 *    the script restores role=admin immediately with the TEST project's
 *    service key (after checking the URL is the test project).
 *  - The control target is a random non-existent UUID: nothing is written.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const API = 'http://localhost:3002';
const TEST_REF = 'iwwhgbyivektupgqsrww';
const FAKE = '00000000-0000-4000-8000-000000000000';

function readEnv(file) {
  return Object.fromEntries(
    fs.readFileSync(ROOT + file, 'utf8')
      .split(/\r?\n/).filter((l) => l.includes('=') && !l.trim().startsWith('#'))
      .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')]; }));
}
const webEnv = readEnv('PRISM-ai--web/.env.manual-student-entry.local');
const srvEnv = readEnv('server/.env.manual-student-entry');
const SUPA = webEnv.VITE_SUPABASE_URL;
const ANON = webEnv.VITE_SUPABASE_ANON_KEY;
for (const u of [SUPA, srvEnv.SUPABASE_URL]) {
  if (new URL(u).hostname !== `${TEST_REF}.supabase.co`) {
    console.error('ABORT: not pointed at the test project');
    process.exit(2);
  }
}
const require = createRequire(ROOT + 'server/package.json');
const { createClient } = require('@supabase/supabase-js');
const service = createClient(srvEnv.SUPABASE_URL, srvEnv.SUPABASE_SECRET_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const logins = JSON.parse(fs.readFileSync(ROOT + '.manual-student-entry/staff-logins.local.json', 'utf8'));

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  -> ${detail}`}`);
}

async function signIn(role) {
  const u = logins.find((x) => x.role === role);
  if (!u) return null;
  const r = await fetch(`${SUPA}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: ANON, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: u.email, password: u.password }),
  });
  if (!r.ok) return null;
  const b = await r.json();
  return { token: b.access_token, id: b.user && b.user.id };
}
async function patchUser(id, token, body) {
  const r = await fetch(`${API}/api/admin/users/${id}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let msg = '';
  try { msg = (await r.json()).error || ''; } catch { /* not JSON */ }
  return { status: r.status, msg };
}
async function roleOf(id) {
  const { data, error } = await service.from('profiles').select('role').eq('id', id).maybeSingle();
  if (error) throw new Error(`role read failed: ${error.message}`);
  return data && data.role;
}
async function restoreAdmin(id) {
  const { error } = await service.from('profiles').update({ role: 'admin' }).eq('id', id);
  console.log(error ? `  !! RESTORE FAILED: ${error.message}` : '  !! guard let the change through; role restored to admin');
}

try { await fetch(`${API}/api/health`); } catch {
  console.error('ABORT: server not reachable on :3002 (cd server && npm run start)');
  process.exit(2);
}

console.log('1. Sign in as admin');
const admin = await signIn('admin');
if (!admin || !admin.id) { console.error('ABORT: admin sign-in failed'); process.exit(2); }
const before = await roleOf(admin.id);
if (before !== 'admin') { console.error(`ABORT: test admin's role is ${before}, expected admin`); process.exit(2); }
console.log('  PASS  signed in; own role is admin');

console.log('2. Admin tries to change their own role');
for (const role of ['teacher', 'parent']) {
  const r = await patchUser(admin.id, admin.token, { role });
  check(`PATCH self role=${role} → 400 "Can't change your own role"`,
    r.status === 400 && r.msg === "Can't change your own role", `${r.status} ${r.msg}`);
  if ((await roleOf(admin.id)) !== 'admin') await restoreAdmin(admin.id);
}

console.log('3. Own role afterwards');
check('still admin', (await roleOf(admin.id)) === 'admin');

console.log('4. Control: role change on another (non-existent) user');
const other = await patchUser(FAKE, admin.token, { role: 'teacher' });
check('not blocked by the self guard (404 User not found)', other.status === 404, `${other.status} ${other.msg}`);

console.log('5. Control: a teacher cannot use this endpoint at all');
const teacher = await signIn('teacher');
if (!teacher) {
  check('teacher sign-in', false, 'failed');
} else {
  const t = await patchUser(teacher.id, teacher.token, { role: 'admin' });
  check('teacher PATCH self role=admin → 403 Admin only', t.status === 403 && t.msg === 'Admin only', `${t.status} ${t.msg}`);
}

console.log(failed ? `\n${failed} check(s) FAILED` : '\nall checks passed');
process.exitCode = failed ? 1 : 0;
