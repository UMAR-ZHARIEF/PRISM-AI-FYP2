/**
 * PRISM-AI — engagement endpoints reject impossible dates with 400.
 *
 * Checks the fix in commit f9d2a38: ?date= on /api/engagement/summary and
 * /api/engagement/risk must be a real calendar day. Before the fix the
 * format-only regex let 2026-02-31 through and the request failed with 500.
 *
 * Run:  node scripts/test-date-validation.mjs      (server must be up on :3002)
 *
 * WORKFLOW
 *   1. Sign in as a teacher (requireStaff) with the test staff logins
 *   2. Impossible or malformed dates → expect 400 on both endpoints
 *   3. Real dates → expect 200 (validation lets them through)
 *
 * SAFETY
 *  - Credentials are read here and never printed.
 *  - GET only. Valid-date probes on /risk use 2099-01-01, a day with no
 *    engagement data, so the endpoint has nothing to compute or store.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const API = 'http://localhost:3002';

const env = Object.fromEntries(
  fs.readFileSync(ROOT + '/PRISM-ai--web/.env.manual-student-entry.local', 'utf8')
    .split(/\r?\n/).filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
const SUPA = env.VITE_SUPABASE_URL;
const ANON = env.VITE_SUPABASE_ANON_KEY;
if (!new URL(SUPA).hostname.startsWith('iwwhgbyivektupgqsrww.')) {
  console.error('ABORT: frontend env is not the test project');
  process.exit(2);
}
const logins = JSON.parse(fs.readFileSync(ROOT + '/.manual-student-entry/staff-logins.local.json', 'utf8'));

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
  return r.ok ? (await r.json()).access_token : null;
}

async function get(path, token) {
  const r = await fetch(API + path, { headers: { Authorization: `Bearer ${token}` } });
  let msg = '';
  try { const b = await r.json(); msg = (b && b.error) || ''; } catch { /* not JSON */ }
  return { status: r.status, msg };
}

try { await fetch(`${API}/api/health`); } catch {
  console.error('ABORT: server not reachable on :3002 (cd server && npm run start)');
  process.exit(2);
}

console.log('1. Sign in');
const token = await signIn('teacher');
if (!token) { console.error('ABORT: teacher sign-in failed'); process.exit(2); }
console.log('  PASS  signed in as a test teacher');

const BAD = ['2026-02-31', '2026-13-45', '2025-02-29', '2026-00-10', '2026-2-3', 'abc'];
const GOOD_SUMMARY = ['2026-12-01', '2024-02-29', '2099-01-01'];
const GOOD_RISK = ['2099-01-01'];

console.log('2. Impossible or malformed dates → 400');
for (const ep of ['/api/engagement/summary', '/api/engagement/risk']) {
  for (const d of BAD) {
    const r = await get(`${ep}?date=${encodeURIComponent(d)}`, token);
    check(`${ep}?date=${d} → 400`, r.status === 400, `${r.status} ${r.msg}`);
  }
}

console.log('3. Real dates → 200');
for (const d of GOOD_SUMMARY) {
  const r = await get(`/api/engagement/summary?date=${d}`, token);
  check(`/api/engagement/summary?date=${d} → 200`, r.status === 200, `${r.status} ${r.msg}`);
}
for (const d of GOOD_RISK) {
  const r = await get(`/api/engagement/risk?date=${d}`, token);
  check(`/api/engagement/risk?date=${d} → 200`, r.status === 200, `${r.status} ${r.msg}`);
}

console.log(failed ? `\n${failed} check(s) FAILED` : '\nall checks passed');
process.exitCode = failed ? 1 : 0;
