// After a parent withdraws consent, staff no longer see the child's stored
// feeling, engagement or risk data, and no new alert is written from it.
// server.js has no module.exports, so the routes and the alert code are taken
// from the source text (studentPhotoLinks.test.cjs pattern) and run with the
// real feelingConsent.js on a small in-memory database that filters, sorts and
// cuts answers at 1000 rows like Supabase.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const feelingConsent = require('./feelingConsent');

const serverJs = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
const between = (start, end) => {
  const from = serverJs.indexOf(start);
  const to = serverJs.indexOf(end, from);
  assert.ok(from !== -1 && to !== -1, `found "${start}" in server.js`);
  return serverJs.slice(from, to);
};
const source = [
  between('function localDateStr(d)', '// ── In-Memory Data Store'),
  between('const ENGAGEMENT_CLASS_GATE_PCT', 'const VALID_ROLES'),
  between("app.get('/api/engagement/summary'", '// ── Admin: User Management'),
  between('function csvCell(value)', '// GET /api/admin/export/students.csv'),
  between('const ENGAGEMENT_EXPORT_CAP', '// GET /api/admin/export/attendance.csv'),
  'return { aggregateEngagementForStudent, updateRiskScore };',
].join('\n');

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [A, B, C, NOBODY] = [uuid(1), uuid(2), uuid(3), uuid(4)];
const CLASS = uuid(801);
const TEACHER = { id: uuid(901), role: 'teacher' };
const ADMIN = { id: uuid(902), role: 'admin' };
const day = (back = 0) => {
  const d = new Date();
  d.setDate(d.getDate() - back);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
};
const TODAY = day();

let nextId = 10000;
const consent = (student_id, granted, minute, extra = {}) => ({
  id: uuid(nextId++), student_id, granted, policy_version: 'v2', revoked_at: null,
  created_at: `2026-12-01T00:${String(minute).padStart(2, '0')}:00+00:00`, ...extra,
});
const REVOKED = { revoked_at: '2026-12-02T00:00:00+00:00' };
const yes = (id) => [consent(id, true, 1)];
const withdrawn = (id) => [consent(id, true, 1, REVOKED), consent(id, false, 2)];

// name -> [consent rows of one student, may staff see the readings]
const CASES = {
  'yes on the current version': [yes, true],
  'yes on an old version': [(id) => [consent(id, true, 1, { policy_version: 'v1' })], true],
  'withdrawn (revoked yes plus a newer no)': [withdrawn, false],
  'an unrevoked yes with a newer no': [(id) => [consent(id, true, 1), consent(id, false, 2)], false],
  'a yes and a no at the same moment': [(id) => [consent(id, true, 1), consent(id, false, 1)], false],
  'only a revoked yes': [(id) => [consent(id, true, 1, REVOKED)], false],
  'a no': [(id) => [consent(id, false, 1)], false],
  'no row': [() => [], false],
  'agreed again after withdrawing': [(id) => [
    consent(id, true, 1, REVOKED), consent(id, false, 2, REVOKED), consent(id, true, 3),
  ], true],
};

function makeDb(tables, { fail = {} } = {}) {
  const queries = [];
  const get = (row, column) => column.split('.').reduce((v, key) => v?.[key], row);
  const from = (table) => {
    const filters = [];
    const orders = [];
    let range = [0, Infinity];
    let single = false;
    let write = null;
    const run = () => {
      queries.push(table);
      if (fail[table]) return { data: null, error: { message: fail[table] } };
      const all = (tables[table] ||= []);
      if (write && write.kind !== 'update') {
        all.push({ id: uuid(nextId++), ...write.values });
        return { data: null, error: null };
      }
      const rows = all.filter((row) => filters.every((f) => f(row)));
      if (write) {
        rows.forEach((row) => Object.assign(row, write.values));
        return { data: null, error: null };
      }
      rows.sort((x, y) => {
        for (const [column, up] of orders) {
          const [a, b] = [get(x, column), get(y, column)];
          if (a !== b) return (a < b ? -1 : 1) * (up ? 1 : -1);
        }
        return 0;
      });
      const data = structuredClone(rows.slice(range[0], Math.min(range[1] + 1, range[0] + 1000)));
      return { data: single ? data[0] ?? null : data, error: null };
    };
    const where = (f) => { filters.push(f); return q; };
    const q = {
      select: () => q,
      eq: (c, v) => where((r) => get(r, c) === v),
      is: (c, v) => where((r) => (get(r, c) ?? null) === v),
      in: (c, list) => {
        assert.ok(list.length <= 200, 'an .in() list stays short enough for a URL');
        return where((r) => list.includes(get(r, c)));
      },
      gte: (c, v) => where((r) => get(r, c) >= v),
      lte: (c, v) => where((r) => get(r, c) <= v),
      lt: (c, v) => where((r) => get(r, c) < v),
      order: (c, { ascending = true } = {}) => { orders.push([c, ascending]); return q; },
      range: (a, b) => { range = [a, b]; return q; },
      limit: (n) => { range = [0, n - 1]; return q; },
      maybeSingle: () => { single = true; return q; },
      insert: (values) => { write = { kind: 'insert', values }; return q; },
      upsert: (values) => { write = { kind: 'upsert', values }; return q; },
      update: (values) => { write = { kind: 'update', values }; return q; },
      then: (ok, bad) => Promise.resolve().then(run).then(ok, bad),
    };
    return q;
  };
  const rpc = async (name) => {
    if (name === 'teacher_class_ids') return { data: [CLASS], error: null };
    // The real function rebuilds the summary; here it only raises the flag.
    assert.equal(name, 'aggregate_engagement');
    tables.engagement_summaries.forEach((r) => { if (r.becomesAtRisk) r.at_risk = true; });
    return { data: null, error: null };
  };
  return { client: { from, rpc }, queries };
}

const nameOf = (id) => `Child ${Number(id.slice(-12))}`;
const studentOf = (id) => ({
  full_name: nameOf(id), class_section_id: CLASS,
  class_section: { name: 'Amanah', homeroom_teacher_id: TEACHER.id },
});
const summary = (student_id, date = TODAY) => ({
  id: uuid(nextId++), student_id, date, attentive_pct: 0.3, disengaged_pct: 0.5, no_face_pct: 0.2,
  at_risk: true, dominant_emotion: 'sad', student: studentOf(student_id), students: studentOf(student_id),
});
const risk = (student_id) => ({
  id: uuid(nextId++), student_id, date: TODAY, risk_score: 77, risk_band: 'high', trigger_reason: 'stored reason',
  rolling_disengaged: 0.7, recent_disengaged: 0.7, trend_slope: 0.01, student: studentOf(student_id),
});
const record = (student_id, time = '01') => ({
  id: uuid(nextId++), student_id, date: TODAY, detected_at: `${TODAY}T${time}:00:00+00:00`, emotion: 'sad',
  engagement_state: 'disengaged', confidence: 0.9, student: studentOf(student_id),
});
const stored = (students, consents) => ({
  biometric_consents: consents,
  students: [...students, NOBODY].map((id) => ({ id, ...studentOf(id) })),
  class_sections: [{ id: CLASS, homeroom_teacher_id: TEACHER.id }],
  engagement_summaries: students.flatMap((id) => [0, 1, 2].map((back) => summary(id, day(back)))),
  engagement_risk_scores: students.map(risk),
  engagement_records: students.map((id) => record(id)),
  notifications: [],
});

function makeServer(tables, options) {
  const db = makeDb(tables, options);
  feelingConsent.resetCaches();
  feelingConsent.init(db.client);
  const audits = [];
  const routes = {};
  const deps = {
    app: { get: (url, _guard, handler) => { routes[url] = handler; } },
    supabase: db.client,
    feelingConsent,
    requireStaff: null,
    requireAdmin: null,
    logAudit: (...args) => audits.push(args),
    console: { log() {}, warn() {}, error() {} },
  };
  const pipeline = new Function(...Object.keys(deps), source)(...Object.values(deps));
  const get = async (url, query = {}, actor = ADMIN) => {
    const answer = { status: 200, body: undefined };
    const res = {
      status(code) { answer.status = code; return res; },
      setHeader() {},
      json(body) { answer.body = body; return res; },
      send(body) { answer.body = body; return res; },
    };
    await routes[url]({ actor, query }, res);
    return answer;
  };
  return { ...pipeline, get, audits, queries: db.queries };
}

const SUMMARY = '/api/engagement/summary';
const RISK = '/api/engagement/risk';
const TRENDS = '/api/engagement/trends';
const CSV = '/api/admin/export/engagement.csv';
const RANGE = { from: day(40), to: TODAY };
const idsIn = (r) => r.body.map((row) => row.student_id);
const csvLines = (r) => r.body.split('\r\n').slice(1);

for (const [name, [rows, seen]] of Object.entries(CASES)) {
  // A is the child under test; B always has a yes.
  const expected = seen ? [A, B] : [B];
  const setup = () => makeServer(stored([A, B], [...rows(A), ...yes(B)]));
  const word = seen ? 'shown' : 'hidden';

  test(`lookup, ${name}: ${word}`, async () => {
    setup();
    assert.deepEqual(await feelingConsent.visibleStudentIds([A, B]), { visible: new Set(expected) });
  });
  for (const [route, url] of [['summary', SUMMARY], ['risk', RISK]]) {
    test(`${route}, ${name}: ${word}`, async () => {
      for (const actor of [TEACHER, ADMIN]) {
        const r = await setup().get(url, {}, actor);
        assert.equal(r.status, 200);
        assert.deepEqual(idsIn(r), expected);
      }
    });
  }
  test(`trends, ${name}: ${word}`, async () => {
    for (const actor of [TEACHER, ADMIN]) {
      const r = await setup().get(TRENDS, { student_id: A }, actor);
      assert.equal(r.status, 200);
      assert.equal(r.body.days.length, seen ? 3 : 0);
      assert.equal(r.body.latest.risk_score, seen ? 77 : null);
    }
  });
  test(`csv, ${name}: ${word}`, async () => {
    const server = setup();
    const r = await server.get(CSV, RANGE);
    assert.equal(r.status, 200);
    assert.deepEqual(csvLines(r).map((line) => line.slice(1, 37)), expected);
    assert.deepEqual(server.audits, [[ADMIN.id, 'export.run', null, { what: 'engagement', rows: expected.length }]]);
  });
}

test('trends: a hidden student gets exactly the answer of a student with no data, and nothing is stored', async () => {
  const tables = stored([A], [...withdrawn(A), ...yes(NOBODY)]);
  const before = structuredClone(tables);
  const server = makeServer(tables);
  const hidden = await server.get(TRENDS, { student_id: A }, TEACHER);
  assert.deepEqual(tables, before);
  const empty = await server.get(TRENDS, { student_id: NOBODY }, TEACHER);
  assert.equal(empty.body.latest.trigger_reason, 'Not enough history yet (0 day(s))');
  assert.deepEqual(hidden, empty);
});

test('trends: risk_date is the date of the newest stored row, however old', async () => {
  const tables = stored([A], yes(A));
  tables.engagement_risk_scores = [60, 75].map((back) => ({ ...risk(A), date: day(back) }));
  const { body } = await makeServer(tables).get(TRENDS, { student_id: A }, TEACHER);
  assert.deepEqual(body.latest, {
    risk_score: 77, risk_band: 'high', trigger_reason: 'stored reason', risk_date: day(60),
  });
});

test('trends: a newer row without a score is sent with its own date, not the older score', async () => {
  const tables = stored([A], yes(A));
  const short = { risk_score: null, risk_band: 'low', trigger_reason: 'Not enough history yet (1 day(s))' };
  tables.engagement_risk_scores = [{ ...risk(A), date: day(40) }, { ...risk(A), ...short, date: day(20) }];
  const { body } = await makeServer(tables).get(TRENDS, { student_id: A });
  assert.deepEqual(body.latest, { ...short, risk_date: day(20) });
});

test('trends: a verdict computed on demand is dated today', async () => {
  const tables = stored([A], yes(A));
  tables.engagement_risk_scores = [];
  const { body } = await makeServer(tables).get(TRENDS, { student_id: A });
  assert.equal(typeof body.latest.risk_score, 'number');
  assert.equal(body.latest.risk_date, TODAY);
  assert.equal(tables.engagement_risk_scores[0].date, TODAY);
});

test('trends: a stored no-data row from an earlier day does not give a hidden student away', async () => {
  const tables = stored([A], [...withdrawn(A), ...yes(NOBODY)]);
  const server = makeServer(tables);
  // The first load stores a row for the student with no data; age that row.
  await server.get(TRENDS, { student_id: NOBODY });
  const row = tables.engagement_risk_scores.find((r) => r.student_id === NOBODY);
  row.date = day(30);
  const hidden = await server.get(TRENDS, { student_id: A });
  assert.deepEqual(hidden, await server.get(TRENDS, { student_id: NOBODY }));
  assert.deepEqual(Object.keys(hidden.body.latest), ['risk_score', 'risk_band', 'trigger_reason', 'risk_date']);
  assert.equal(hidden.body.latest.risk_date, TODAY);
});

test('trends: an id typed in upper case still finds the consent', async () => {
  const id = 'abcdefab-0000-4000-8000-000000000001';
  const server = makeServer(stored([id], yes(id)));
  // Postgres ignores case in a uuid but this fake does not, so the check is
  // only that the route went past the consent gate and read the tables.
  await server.get(TRENDS, { student_id: id.toUpperCase() });
  assert.ok(server.queries.includes('engagement_summaries'));
});

test('a withdrawal hides the readings on the very next load, a new yes shows them again', async () => {
  const tables = stored([A], yes(A));
  const server = makeServer(tables);
  assert.deepEqual(idsIn(await server.get(SUMMARY)), [A]);
  tables.biometric_consents = withdrawn(A);
  assert.deepEqual(idsIn(await server.get(SUMMARY)), []);
  tables.biometric_consents.push(consent(A, true, 5));
  assert.deepEqual(idsIn(await server.get(SUMMARY)), [A]);
});

test('a failed consent lookup gives the normal 500 and no data on every route', async () => {
  const server = makeServer(stored([A], yes(A)), { fail: { biometric_consents: 'consents down' } });
  const failed = (error) => ({ status: 500, body: { error } });
  assert.deepEqual(await server.get(SUMMARY), failed('Failed to load engagement summaries'));
  assert.deepEqual(await server.get(RISK), failed('Failed to load risk scores'));
  assert.deepEqual(await server.get(TRENDS, { student_id: A }), failed('Failed to load engagement summaries'));
  assert.deepEqual(await server.get(CSV, RANGE), failed('Server error'));
  assert.deepEqual(server.audits, [], 'a refused export is not recorded as done');
});

test('the lookup returns an error for a missing client, a thrown error and an answer without rows', async () => {
  const noRows = new Proxy({}, {
    get: (_t, key, self) => (key === 'then' ? (ok) => ok({ data: null, error: null }) : () => self),
  });
  for (const client of [null, { from() { throw new Error('network down'); } }, { from: () => noRows }]) {
    feelingConsent.init(client);
    const r = await feelingConsent.visibleStudentIds([A]);
    assert.ok(r.error);
    assert.equal(r.visible, undefined);
  }
});

test('more than 1000 consent rows and a long student list are read completely, in batches', async () => {
  // 250 students with 45 active rows each, so 4500 rows for one group of 100.
  // Every third student's newest row is a no.
  const many = Array.from({ length: 250 }, (_, i) => uuid(5000 + i));
  const consents = many.flatMap((id, i) => Array.from({ length: 45 }, (_, n) => (
    consent(id, n === 44 ? i % 3 !== 0 : n % 2 === 0, n))));
  const server = makeServer(stored(many, consents));
  const expected = many.filter((_, i) => i % 3 !== 0);
  assert.deepEqual(await feelingConsent.visibleStudentIds(many), { visible: new Set(expected) });
  assert.ok(server.queries.length < 20, `${server.queries.length} queries, not one per child`);
  assert.deepEqual(idsIn(await server.get(RISK)), expected);
});

test('csv: a full page of hidden rows does not end the export early', async () => {
  const tables = stored([], [...withdrawn(A), ...yes(B)]);
  tables.engagement_records = [...Array.from({ length: 1000 }, () => record(A)), record(B, '02')];
  const r = await makeServer(tables).get(CSV, RANGE);
  assert.deepEqual(csvLines(r).map((line) => line.slice(1, 37)), [B]);
});

test('risk: the backfill still scores a hidden student but does not show them', async () => {
  const tables = stored([A], withdrawn(A));
  tables.engagement_risk_scores = [];
  assert.deepEqual(await makeServer(tables).get(RISK), { status: 200, body: [] });
  assert.deepEqual(tables.engagement_risk_scores.map((row) => row.student_id), [A]);
});

// Both alerts for A: the day alert (at_risk goes from false to true) and the
// two-week trend. B and C keep the class average under the 60% gate.
async function alertsFor(consents, { options, disengagedB = 0.1 } = {}) {
  const tables = stored([A, B, C], consents);
  tables.engagement_risk_scores = [];
  for (const r of tables.engagement_summaries) {
    if (r.student_id === A) Object.assign(r, { becomesAtRisk: true, at_risk: false, disengaged_pct: 0.7 });
    else Object.assign(r, { disengaged_pct: r.student_id === B ? disengagedB : 0.1, no_face_pct: 0, at_risk: false });
  }
  const server = makeServer(tables, options);
  await server.aggregateEngagementForStudent(A, TODAY);
  await server.updateRiskScore(A, TODAY);
  return tables;
}
const others = () => [...yes(B), ...yes(C)];

test('both alerts go to the homeroom teacher without any detail of the child', async () => {
  const { notifications, engagement_risk_scores: [score] } = await alertsFor([...yes(A), ...others()]);
  assert.deepEqual(notifications.map(({ id, ...rest }) => rest), [
    {
      recipient_id: TEACHER.id, scope: 'user', type: 'engagement', title: 'Engagement alert',
      body: `A student in your class had low engagement on ${TODAY}. Open the Engagement page, choose that date and check the Disengaged and Off Camera columns.`,
    },
    {
      recipient_id: TEACHER.id, scope: 'user', type: 'engagement', title: 'Engagement trend alert',
      body: `A student in your class moved to high risk on ${TODAY}. Open the Engagement page and choose that date to see who.`,
    },
  ]);
  assert.match(score.trigger_reason, /two-week average/);
  for (const { title, body } of notifications) {
    for (const detail of [nameOf(A), '%', score.trigger_reason]) {
      assert.ok(!`${title} ${body}`.includes(detail), `no "${detail}" in the alert`);
    }
  }
});

test('no alert is written without visible consent or when the lookup fails', async () => {
  const count = async (...args) => (await alertsFor(...args)).notifications.length;
  assert.equal(await count([...withdrawn(A), ...others()]), 0);
  assert.equal(await count(others()), 0);
  assert.equal(await count([...yes(A), ...others()], { options: { fail: { biometric_consents: 'down' } } }), 0);
});

test('a hidden child does not count in the class average that holds an alert back', async () => {
  // A is at 90%, B at 100%, C at 10%: 67% with B (held back), 50% without.
  const titles = async (consentsOfB) => (
    await alertsFor([...yes(A), ...consentsOfB, ...yes(C)], { disengagedB: 1 })
  ).notifications.map((n) => n.title);
  assert.ok(!(await titles(yes(B))).includes('Engagement alert'));
  assert.ok((await titles(withdrawn(B))).includes('Engagement alert'));
});
