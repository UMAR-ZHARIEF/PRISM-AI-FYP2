/**
 * PRISM-AI — direct-API authorization matrix.
 *
 * Verifies that every guarded Express endpoint enforces its role, when called
 * DIRECTLY (bypassing the React UI). Hiding a button is not access control.
 *
 * Run:  node scripts/test-auth-matrix.mjs      (server must be up on :3002)
 *
 * SAFETY
 *  - Credentials are read by this script and never printed; only status codes.
 *  - The admin token is used on GET endpoints only, never on mutating ones.
 *  - Every :id parameter is a non-existent UUID and the user-creation probe
 *    uses the reserved .invalid TLD, so even a BROKEN guard cannot damage data.
 *
 * RESULT CODES
 *  PASS  guard behaved as expected
 *  MASK  refused by the manual-entry kill-switch (409) before the role guard
 *        could run — blocked, but the role guard itself is NOT proven here
 *  FAIL  guard did not refuse as expected — investigate immediately
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const API = 'http://localhost:3002';
const FAKE = '00000000-0000-4000-8000-000000000000';

const env = Object.fromEntries(
  fs.readFileSync(ROOT + '/PRISM-ai--web/.env.manual-student-entry.local', 'utf8')
    .split(/\r?\n/).filter(l => l.includes('=') && !l.trim().startsWith('#'))
    .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
const SUPA = env.VITE_SUPABASE_URL, ANON = env.VITE_SUPABASE_ANON_KEY;

const logins = JSON.parse(fs.readFileSync(ROOT + '/.manual-student-entry/staff-logins.local.json', 'utf8'));

async function signIn(role) {
  const u = logins.find(x => x.role === role);
  if (!u) return null;
  const r = await fetch(`${SUPA}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: ANON, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: u.email, password: u.password }),
  });
  if (!r.ok) { console.log(`  !! sign-in failed for ${role}: HTTP ${r.status}`); return null; }
  return (await r.json()).access_token;
}

const ADMIN_ONLY = [
  ['GET',    '/api/admin/parents/search?q=ab'],
  ['GET',    '/api/admin/users/list'],
  ['POST',   '/api/admin/users',                    { email: `zz-authprobe-${Date.now()}@example.invalid`, role: 'teacher', fullName: 'AUTH PROBE' }],
  ['PATCH',  `/api/admin/users/${FAKE}`,            { fullName: 'AUTH PROBE' }],
  ['DELETE', `/api/admin/users/${FAKE}`],
  ['POST',   `/api/admin/students/${FAKE}/parents`, { parentId: FAKE, relationship: 'guardian' }],
  ['DELETE', '/api/ai/enrolled/zz-authprobe-nonexistent'],
  ['DELETE', '/api/ai/process'],
  ['POST',   '/api/ai/enroll',                      { name: 'AUTH PROBE' }],
  ['POST',   '/api/ai/enroll/session',              { studentId: FAKE }],
  ['POST',   '/api/ai/enroll/frame',                { frame: '' }],
  ['POST',   '/api/ai/enroll/complete',             {}],
  ['DELETE', '/api/ai/enroll/session'],
];
const STAFF_ONLY = [
  ['GET', '/api/attendance'], ['GET', '/api/engagement/summary'],
  ['GET', '/api/engagement/risk'], ['GET', '/api/engagement/trends'],
  ['GET', '/api/ai/process'], ['GET', '/api/ai/enrolled'],
];
const ADMIN_OR_TEACHER = [
  ['POST', '/api/ai/start'], ['POST', '/api/ai/restart'], ['POST', '/api/ai/stop'],
];

async function call(method, path, token, body) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  try {
    const r = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let msg = '';
    try { msg = (await r.json()).error || ''; } catch { /* no JSON body */ }
    return { status: r.status, msg };
  } catch (e) { return { status: 0, msg: e.message }; }
}

const rows = [];
function record(group, method, path, who, expect, got) {
  const masked = got.status === 409 && /AI controls are disabled/.test(got.msg || '');
  const ok = expect === 'ALLOW' ? ![401, 403].includes(got.status) : got.status === expect;
  rows.push({ group, ep: `${method} ${path.split('?')[0]}`, who, expect,
              got: got.status, msg: got.msg, ok: ok || masked, masked: masked && !ok });
}

const teacher = await signIn('teacher');
const admin = await signIn('admin');
console.log(`teacher token: ${teacher ? 'acquired' : 'FAILED'}`);
console.log(`admin token  : ${admin ? 'acquired' : 'FAILED'}`);
if (!teacher) { console.log('Cannot continue without a teacher token.'); process.exit(1); }

for (const [m, p, b] of ADMIN_ONLY) {
  record('admin-only', m, p, 'no-token',  401, await call(m, p, null, b));
  record('admin-only', m, p, 'bad-token', 401, await call(m, p, 'garbage.jwt.value', b));
  record('admin-only', m, p, 'TEACHER',   403, await call(m, p, teacher, b));
}
for (const [m, p] of STAFF_ONLY) {
  record('staff-only', m, p, 'no-token', 401, await call(m, p, null));
  record('staff-only', m, p, 'TEACHER', 'ALLOW', await call(m, p, teacher));
}
for (const [m, p] of ADMIN_OR_TEACHER) {
  record('admin+teacher', m, p, 'no-token', 401, await call(m, p, null));
  record('admin+teacher', m, p, 'TEACHER', 'ALLOW', await call(m, p, teacher));
}
if (admin) for (const p of ['/api/admin/users/list', '/api/admin/parents/search?q=ab'])
  record('positive-control', 'GET', p, 'ADMIN', 'ALLOW', await call('GET', p, admin));

const w = Math.max(...rows.map(r => r.ep.length));
let pass = 0, fail = 0, mask = 0, group = '';
for (const r of rows) {
  if (r.group !== group) { group = r.group; console.log(`\n=== ${group.toUpperCase()} ===`); }
  if (r.masked) mask++; else if (r.ok) pass++; else fail++;
  const tag = r.masked ? 'MASK' : r.ok ? 'PASS' : 'FAIL';
  console.log(`${tag}  ${r.ep.padEnd(w)}  ${r.who.padEnd(9)} expect=${String(r.expect).padEnd(5)} got=${String(r.got).padEnd(4)} ${r.msg}`);
}
console.log(`\n==========  ${pass} passed · ${mask} masked by kill-switch · ${fail} failed · ${rows.length} total  ==========`);
if (fail) { console.log('\nFAILURES:'); rows.filter(r => !r.ok).forEach(r => console.log(`  ${r.ep} as ${r.who}: expected ${r.expect}, got ${r.got} ${r.msg}`)); }
