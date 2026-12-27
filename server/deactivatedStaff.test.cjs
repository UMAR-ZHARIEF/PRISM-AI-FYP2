// A deactivated account (profiles.is_active false) must be refused by every
// staff guard, even while its token is still valid. server.js has no
// module.exports, so the guards are taken from the source text and run with
// fakes (attendanceFeelings.test.cjs pattern).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const serverJs = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const between = (start, end) => {
  const from = serverJs.indexOf(start);
  const to = serverJs.indexOf(end, from);
  assert.ok(from !== -1 && to !== -1, `found "${start}" in server.js`);
  return serverJs.slice(from, to);
};
const source = between('async function requireAdmin(', '// Machine-to-machine guard');

const ID = '00000000-0000-4000-8000-000000000001';
const GUARDS = {
  requireAdmin: { allowed: ['admin'], refused: ['teacher', 'parent'], message: 'Admin only' },
  requireAdminOrTeacher: { allowed: ['admin', 'teacher'], refused: ['parent'], message: 'Admin or teacher only' },
  requireStaff: { allowed: ['admin', 'teacher'], refused: ['parent'], message: 'Staff only' },
  requireTeacher: { allowed: ['teacher'], refused: ['admin', 'parent'], message: 'Teacher only' },
};

// Like PostgREST: '*' returns the whole row, a column list only those columns,
// and naming a column the table does not have is an error.
function pick(row, columns) {
  if (columns === '*') return { data: { ...row }, error: null };
  const names = columns.split(',').map((c) => c.trim());
  const absent = names.find((n) => !(n in row));
  if (absent) return { data: null, error: { message: `column profiles.${absent} does not exist` } };
  return { data: Object.fromEntries(names.map((n) => [n, row[n]])), error: null };
}

async function run(guard, { profile = null, authorization = 'Bearer good' } = {}) {
  const supabase = {
    auth: {
      getUser: async (token) => (token === 'good'
        ? { data: { user: { id: ID } }, error: null }
        : { data: null, error: { message: 'bad token' } }),
    },
    from(table) {
      assert.equal(table, 'profiles');
      let columns;
      const query = {
        select(c) { columns = c; return query; },
        eq(column, value) { assert.deepEqual([column, value], ['id', ID]); return query; },
        maybeSingle: async () => (profile ? pick(profile, columns) : { data: null, error: null }),
      };
      return query;
    },
  };
  const quiet = { log() {}, warn() {}, error() {} };
  const guards = new Function('supabase', 'console',
    `${source}\nreturn { ${Object.keys(GUARDS).join(', ')} };`)(supabase, quiet);
  const req = { headers: authorization ? { authorization } : {} };
  const result = { status: null, body: null, nextCalls: 0, req };
  const res = {
    status(code) { result.status = code; return res; },
    json(body) { result.body = body; return res; },
  };
  await guards[guard](req, res, () => { result.nextCalls += 1; });
  return result;
}

function assertRefused(result, status, error) {
  assert.equal(result.status, status);
  assert.deepEqual(result.body, { error });
  assert.equal(result.nextCalls, 0);
  assert.equal(result.req.actor, undefined);
}

for (const [guard, { allowed, refused, message }] of Object.entries(GUARDS)) {
  test(`${guard}: a deactivated account is refused, whatever its role`, async () => {
    for (const role of [...allowed, ...refused]) {
      const result = await run(guard, { profile: { id: ID, role, is_active: false } });
      assertRefused(result, 403, 'Account deactivated');
    }
  });

  test(`${guard}: an active account passes with only id and role as the actor`, async () => {
    for (const role of allowed) {
      const result = await run(guard, { profile: { id: ID, role, full_name: 'A', is_active: true } });
      assert.equal(result.nextCalls, 1);
      assert.equal(result.status, null);
      assert.deepEqual(result.req.actor, { id: ID, role });
    }
  });

  test(`${guard}: a profile without is_active (0024 not applied) still passes`, async () => {
    for (const role of allowed) {
      const result = await run(guard, { profile: { id: ID, role } });
      assert.equal(result.nextCalls, 1);
      assert.deepEqual(result.req.actor, { id: ID, role });
    }
  });

  test(`${guard}: a missing or invalid token gives 401, no profile gives 403`, async () => {
    assertRefused(await run(guard, { authorization: null }), 401, 'Missing token');
    assertRefused(await run(guard, { authorization: 'Bearer bad' }), 401, 'Invalid token');
    assertRefused(await run(guard), 403, 'No profile');
  });

  test(`${guard}: a wrong role gives 403`, async () => {
    for (const role of refused) {
      assertRefused(await run(guard, { profile: { id: ID, role, is_active: true } }), 403, message);
    }
  });
}

test('every /api route has a staff guard except the known exceptions', () => {
  const exceptions = [
    'get /api/health', // public
    'post /api/attendance', // requireBridgeKey (AI bridge key)
    'get /api/ai/enroll/stream', // signed ticket
  ];
  // Every registration, whatever its quoting, spacing or line breaks.
  const registrations = [...serverJs.matchAll(/^[ \t]*app\s*\.\s*(get|post|put|patch|delete|all|route)\s*\(/gm)];
  const routes = [...serverJs.matchAll(
    /^[ \t]*app\s*\.\s*(get|post|put|patch|delete|all|route)\s*\(\s*(['"`])([^'"`]+)\2\s*,\s*([A-Za-z_$][\w$]*)?/gm,
  )].map(([, method, , url, second]) => ({ key: `${method} ${url}`, url, second }));
  assert.equal(routes.length, registrations.length, 'every registration was understood');
  assert.ok(routes.length > 40, `found the routes (${routes.length})`);

  const unguarded = routes
    .filter(({ url, second }) => url.startsWith('/api') && !Object.hasOwn(GUARDS, second || ''))
    .map(({ key }) => key);
  assert.deepEqual(unguarded.sort(), exceptions.sort());

  const guardOf = (key) => routes.find((r) => r.key === key).second;
  assert.equal(guardOf('post /api/attendance'), 'requireBridgeKey');
  assert.match(between("app.get('/api/ai/enroll/stream'", '\n});'), /enrollStream\.verifyTicket\(/);
});
