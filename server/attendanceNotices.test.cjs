const { test } = require('node:test');
const assert = require('node:assert/strict');
const an = require('./attendance-notices');

// Fake supabase-js client covering exactly what attendance-notices.js calls,
// plus a journal array that records every insert, update and upsert so the
// tests assert what was WRITTEN (recipients, payloads, matched rows), not
// just what came back. Reads resolve from the seeded state; writes mutate
// it, so a second run in the same test sees the first run's rows and the
// idempotence cases prove themselves.
//
// Seeded state (all optional):
//   settings              app_settings row or null (the maybeSingle read)
//   attendance            attendance_records rows: { student_id, date, status,
//                         arrival_time, marked_by, notes }
//   students              students rows with pre-shaped embeds:
//                         { id, full_name, year_num, class_section_id,
//                         class_section: { name, homeroom_teacher_id },
//                         parent_links: [{ parent_id }] }
//   notices               attendance_notices rows (with id)
//   notifications         existing notifications rows (bell dedupe reads)
//   profiles              profiles rows: { id, full_name } (parent names)
//   users                 auth.users rows: { id, email }
//   failWritesFor         table name whose writes return an error
// Reads are journalled in __reads (table + ops per read), so the tests can
// prove structural rules like ONE batch profiles read per run.
let autoId = 0;

function makeFakeClient(state = {}) {
  const s = {
    settings: null,
    attendance: [],
    students: [],
    notices: [],
    notifications: [],
    profiles: [],
    users: [],
    failWritesFor: null,
    ...state,
  };
  const journal = [];
  const reads = [];

  function tableRows(table) {
    if (table === 'attendance_records') return s.attendance;
    if (table === 'attendance_notices') return s.notices;
    if (table === 'notifications') return s.notifications;
    return [];
  }

  function applyOps(list, ops) {
    let out = list;
    for (const op of ops) {
      const [col, val] = op.args;
      if (op.fn === 'eq') out = out.filter((r) => r[col] === val);
      else if (op.fn === 'in') { const set = new Set(val); out = out.filter((r) => set.has(r[col])); }
      else if (op.fn === 'gte') out = out.filter((r) => String(r[col]) >= String(val));
    }
    return out;
  }

  // The module asks attendance rows with a student embed. The fake always
  // returns the full embed (extra fields are harmless; the module only
  // reads what it asked for): the classes-with-marks query reads
  // student.class_section_id, the notices query reads the rest.
  function shapeAttendance(r) {
    const st = s.students.find((x) => x.id === r.student_id) || null;
    return {
      student_id: r.student_id,
      status: r.status,
      arrival_time: r.arrival_time ?? null,
      student: st ? {
        full_name: st.full_name,
        year_num: st.year_num,
        class_section_id: st.class_section_id ?? null,
        class_section: st.class_section ?? null,
        parent_links: st.parent_links ?? [],
      } : null,
    };
  }

  function read(table, ops) {
    if (table === 'students') {
      // No is_active simulation: public.students has no active flag
      // (migration 0024 covers profiles/staff only), the module must not
      // filter pupils by one, and any such filter would fail this fake.
      return { data: applyOps(s.students, ops), error: null };
    }
    if (table === 'attendance_records') {
      return { data: applyOps(s.attendance, ops).map(shapeAttendance), error: null };
    }
    if (table === 'attendance_notices' || table === 'notifications') {
      return { data: applyOps(tableRows(table), ops).map((r) => ({ ...r })), error: null };
    }
    if (table === 'profiles') {
      return { data: applyOps(s.profiles, ops).map((r) => ({ ...r })), error: null };
    }
    return { data: null, error: { message: `fake client: unexpected read on ${table}` } };
  }

  function runWrite(table, ops, write, returning) {
    const rows = Array.isArray(write.payload) ? write.payload : [write.payload];
    if (s.failWritesFor === table) {
      journal.push({ table, type: write.type, payload: rows, opts: write.opts || null, error: 'forced failure' });
      return { data: null, error: { message: `forced failure for ${table}` } };
    }
    let landed = [];
    if (table === 'attendance_records' && write.type === 'upsert') {
      // ignoreDuplicates: rows whose (student_id,date) already exists are
      // dropped, so .select('id') returns only what actually landed, the
      // same behaviour the camera path in server.js relies on.
      const fresh = rows.filter((row) => !s.attendance.some((r) => r.student_id === row.student_id && r.date === row.date));
      landed = fresh.map((row) => { const r = { ...row, id: `ar-${++autoId}` }; s.attendance.push(r); return r; });
    } else if (write.type === 'update') {
      const matched = applyOps(tableRows(table), ops);
      for (const r of matched) Object.assign(r, write.payload);
      journal.push({ table, type: 'update', payload: write.payload, matched: matched.map((r) => r.id) });
      return { data: null, error: null };
    } else {
      landed = rows.map((row) => {
        const r = { ...row, id: row.id || `${table}-${++autoId}` };
        // The real notifications table stamps created_at (default now());
        // the fake stamps a far-future constant so the bell dedupe guard's
        // gte(created_at, dayStart) read always sees rows an earlier run of
        // the same test inserted: the fake day is the test day, so a
        // same-day bell must match the guard.
        if (table === 'notifications') r.created_at = '9999-12-31T23:59:59.999Z';
        tableRows(table).push(r);
        return r;
      });
    }
    journal.push({ table, type: write.type, payload: rows, opts: write.opts || null, returning: returning ? landed : null });
    return { data: returning ? landed : null, error: null };
  }

  const client = {
    __state: s,
    __journal: journal,
    __reads: reads,
    from(table) {
      const ops = [];
      const b = { write: null, returning: false };
      const builder = {
        select(cols) {
          if (b.write) b.returning = true; // upsert(...).select('id')
          else ops.push({ fn: 'select', args: [cols] });
          return builder;
        },
        eq(col, val) { ops.push({ fn: 'eq', args: [col, val] }); return builder; },
        in(col, val) { ops.push({ fn: 'in', args: [col, val] }); return builder; },
        gte(col, val) { ops.push({ fn: 'gte', args: [col, val] }); return builder; },
        update(payload) { b.write = { type: 'update', payload }; return builder; },
        upsert(payload, opts) { b.write = { type: 'upsert', payload, opts }; return builder; },
        insert(payload) { b.write = { type: 'insert', payload }; return builder; },
        maybeSingle() {
          // Only the app_settings read uses this.
          reads.push({ table, ops: ops.map((o) => ({ fn: o.fn, args: o.args })), single: true });
          return Promise.resolve({ data: s.settings ? { ...s.settings } : null, error: null });
        },
        then(resolve, reject) {
          if (!b.write) reads.push({ table, ops: ops.map((o) => ({ fn: o.fn, args: o.args })), single: false });
          Promise.resolve(b.write ? runWrite(table, ops, b.write, b.returning) : read(table, ops)).then(resolve, reject);
        },
      };
      return builder;
    },
    auth: {
      admin: {
        listUsers: ({ page = 1, perPage = 1000 } = {}) => {
          const start = (page - 1) * perPage;
          return Promise.resolve({ data: { users: s.users.slice(start, start + perPage) }, error: null });
        },
      },
    },
  };
  return client;
}

// Fixed local school morning: 07:35 sits after a 07:30 late time and before
// an 08:00 absent time. 'T07:35:00' without a Z forces a LOCAL parse, so
// localDateStr() answers 2026-12-28 whatever the machine clock zone is.
const DAY = '2026-12-28';
const NOW = () => new Date('2026-12-28T07:35:00');
const NOW_0805 = () => new Date('2026-12-28T08:05:00');

function settings(overrides = {}) {
  return {
    late_notice_enabled: false,
    late_notice_time: '',
    absent_notice_enabled: false,
    absent_notice_time: '',
    ...overrides,
  };
}

function student(overrides = {}) {
  return {
    id: 's1',
    full_name: 'Aisyah Lim',
    year_num: 1,
    class_section_id: 'c1',
    class_section: { name: 'Bestari', homeroom_teacher_id: 't1' },
    parent_links: [{ parent_id: 'p1' }],
    ...overrides,
  };
}

function attendance(overrides = {}) {
  return {
    student_id: 's1',
    date: DAY,
    status: 'late',
    arrival_time: '07:41:00',
    marked_by: null,
    notes: 'AI detection from Year 1 Bestari',
    ...overrides,
  };
}

const PARENT_USER = { id: 'p1', email: 'parent@example.com' };

// Basic state for a late-notice run: one late row, one parent with an
// email and a profile name (the greeting uses it), late switch on and
// reached.
function lateCase(state = {}) {
  return {
    settings: settings({ late_notice_enabled: true, late_notice_time: '07:30' }),
    attendance: [attendance()],
    students: [student()],
    profiles: [{ id: 'p1', full_name: 'Encik Razak' }],
    users: [PARENT_USER],
    ...state,
  };
}

const ENV_KEYS = ['GMAIL_APP_PASSWORD', 'BREVO_API_KEY', 'BREVO_SENDER_EMAIL', 'SITE_URL'];

// Start each test from a clean env for the send-mode keys and SITE_URL (so
// portalUrl is deterministic) and put the originals back afterwards.
function setEnv(t, values) {
  const saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, values || {});
  t.after(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

// Replace global.fetch with a stub that records url, method, headers and
// the parsed JSON body of every call, then returns respond()'s answer.
function stubFetch(t, respond) {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: JSON.parse(opts.body) });
    return respond();
  };
  t.after(() => { global.fetch = original; });
  return calls;
}

function writesFor(client, table) {
  return client.__journal.filter((j) => j.table === table);
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

test('parseTime: valid HH:MM values parse to { h, m }', () => {
  assert.deepEqual(an.parseTime('07:30'), { h: 7, m: 30 });
  assert.deepEqual(an.parseTime('23:59'), { h: 23, m: 59 });
  assert.deepEqual(an.parseTime('00:00'), { h: 0, m: 0 });
  assert.deepEqual(an.parseTime(' 7:05 '), { h: 7, m: 5 });
});

test('parseTime: invalid values return null', () => {
  assert.equal(an.parseTime('24:00'), null);
  assert.equal(an.parseTime('07:5'), null);
  assert.equal(an.parseTime('7:5'), null);
  assert.equal(an.parseTime('0730'), null);
  assert.equal(an.parseTime('abc'), null);
  assert.equal(an.parseTime(''), null);
  assert.equal(an.parseTime(null), null);
  assert.equal(an.parseTime(undefined), null);
});

test('timeReached: at the time and after it is reached, before it is not', () => {
  assert.equal(an.timeReached('07:30', new Date('2026-12-28T07:30:00')), true);
  assert.equal(an.timeReached('07:30', new Date('2026-12-28T07:31:00')), true);
  assert.equal(an.timeReached('07:30', new Date('2026-12-28T07:29:59')), false);
  assert.equal(an.timeReached('08:00', new Date('2026-12-28T07:59:59')), false);
});

test('timeReached: an invalid time is never reached', () => {
  assert.equal(an.timeReached('9am', new Date('2026-12-28T09:00:00')), false);
  assert.equal(an.timeReached('', new Date('2026-12-28T09:00:00')), false);
});

test('localDateStr: a local morning timestamp lands on its own day', () => {
  assert.equal(an.localDateStr(new Date('2026-12-28T07:35:00')), '2026-12-28');
});

test('AUTO_ABSENT_NOTE_PREFIX is the auto row marker the pages look for', () => {
  assert.equal(an.AUTO_ABSENT_NOTE_PREFIX, 'Automatically marked absent');
});

// Facts for the composer unit tests (the same facts as the SAMPLES block
// in the round's notes file).
const SAMPLE_INFO = {
  parentName: 'Encik Razak',
  schoolName: 'PRISM-AI Primary School',
  childName: 'Ahmad Irfan',
  yearNum: 1,
  className: 'Bestari',
  dateText: '28 December 2026',
  timeText: '8:45 AM',
  portalUrl: 'https://prismaiapp.dpdns.org/parent',
};

// ── Email content: composers, greeting, HTML part ────────────────────────────

test('composers: the three subjects carry the child and the date in local words', () => {
  assert.equal(an.composeLateEmail(SAMPLE_INFO).subject, 'Ahmad Irfan arrived late on 28 December 2026');
  assert.equal(an.composeAbsentEmail(SAMPLE_INFO).subject, 'Ahmad Irfan was marked absent on 28 December 2026');
  assert.equal(
    an.composeCorrectedEmail({ ...SAMPLE_INFO, earlierKind: 'late', nowStatus: 'present' }).subject,
    "Correction: Ahmad Irfan's attendance on 28 December 2026"
  );
});

test('composers: each returns a plain text twin and a styled HTML part', () => {
  for (const email of [
    an.composeLateEmail(SAMPLE_INFO),
    an.composeAbsentEmail(SAMPLE_INFO),
    an.composeCorrectedEmail({ ...SAMPLE_INFO, earlierKind: 'absent', nowStatus: 'present' }),
  ]) {
    assert.equal(typeof email.text, 'string');
    assert.equal(typeof email.html, 'string');
    assert.ok(email.text.length > 0 && email.html.length > 0);
    assert.ok(email.html.includes('<table'), 'the HTML part is a table layout');
    assert.ok(!email.html.includes('<style'), 'no style block: inline styles only');
    assert.ok(!email.html.includes('<script'), 'no scripts');
  }
});

test('greeting: the parent\'s own name, and the fallback when the name is missing', () => {
  const late = an.composeLateEmail(SAMPLE_INFO);
  assert.ok(late.text.startsWith('Dear Encik Razak,'));
  assert.ok(late.html.includes('Dear Encik Razak,'));
  const anon = an.composeLateEmail({ ...SAMPLE_INFO, parentName: null });
  assert.ok(anon.text.startsWith('Dear Parent or Guardian,'));
  assert.ok(anon.html.includes('Dear Parent or Guardian,'));
});

test('late email wording: local words for the date, 12-hour clock for the time', () => {
  const late = an.composeLateEmail(SAMPLE_INFO);
  assert.ok(late.text.includes('Ahmad Irfan arrived late today, 28 December 2026, at 8:45 AM.'));
  assert.ok(late.text.includes('The teacher has recorded the arrival and your child is now in class.'));
  assert.ok(late.html.includes('Ahmad Irfan arrived late today, 28 December 2026, at 8:45 AM.'));
});

test('absent email keeps the sentence asking the parent to tell the class teacher the reason', () => {
  const absent = an.composeAbsentEmail(SAMPLE_INFO);
  assert.ok(absent.text.includes('If your child is at home because of illness or another reason, please let the class teacher know.'));
  assert.ok(absent.html.includes('please let the class teacher know.'));
});

test('HTML part: portal link, logo URL, chip text, portal button, no raw ampersand from a name like A & B', () => {
  const html = an.composeLateEmail({ ...SAMPLE_INFO, childName: 'A & B', parentName: 'Puan Siti <siti@example.com>' }).html;
  assert.ok(html.includes('https://prismaiapp.dpdns.org/parent'), 'the portal link');
  assert.ok(html.includes('https://prismaiapp.dpdns.org/logo.png'), 'the logo URL');
  assert.ok(html.includes('alt="PRISM-AI"'), 'the logo alt text');
  assert.ok(html.includes('Arrived late'), 'the late chip text');
  assert.ok(html.includes('Open the parent portal'), 'the button text');
  assert.ok(html.includes('A &amp; B'), 'the child name is escaped');
  assert.ok(html.includes('Puan Siti &lt;siti@example.com&gt;'), 'the parent name is escaped');
  assert.ok(!html.includes('A & B'), 'no raw ampersand pair from the name');
  const corrected = an.composeCorrectedEmail({ ...SAMPLE_INFO, earlierKind: 'late', nowStatus: 'absent' }).html;
  assert.ok(corrected.includes('Record corrected'), 'the corrected chip text');
  const absent = an.composeAbsentEmail(SAMPLE_INFO).html;
  assert.ok(absent.includes('Marked absent'), 'the absent chip text');
});

test('greeting fallback through the run: a parent with no profile name gets the generic greeting', async (t) => {
  setEnv(t, {});
  const logs = t.mock.method(console, 'log');
  const client = makeFakeClient(lateCase({ profiles: [] }));
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.deepEqual(result.late, { bells: 2, emails: 1 });
  const joined = logs.mock.calls.map((c) => c.arguments.join('\n')).join('\n');
  assert.ok(joined.includes('Dear Parent or Guardian,'), 'the generic greeting');
  assert.ok(!joined.includes('Dear Parent/Guardian,'), 'the old generic greeting is gone');
});

test('schoolName: fallback when app_settings has no school_name, the real name when it does', async (t) => {
  setEnv(t, {});
  // Fallback: the fake app_settings row has no school_name.
  const logs = t.mock.method(console, 'log');
  const client = makeFakeClient(lateCase());
  an.init(client);
  await an.runNotices({ now: NOW() }); // no settings param: fresh read
  let joined = logs.mock.calls.map((c) => c.arguments.join('\n')).join('\n');
  assert.ok(joined.includes('This is a message from PRISM-AI Primary School about your child'), 'the fallback name');

  // Real name: the fresh app_settings read carries school_name.
  const logs2 = t.mock.method(console, 'log');
  const client2 = makeFakeClient(lateCase({
    settings: settings({ late_notice_enabled: true, late_notice_time: '07:30', school_name: 'Sekolah Kebangsaan PRISM-AI' }),
  }));
  an.init(client2);
  await an.runNotices({ now: NOW() });
  joined = logs2.mock.calls.map((c) => c.arguments.join('\n')).join('\n');
  assert.ok(joined.includes('This is a message from Sekolah Kebangsaan PRISM-AI about your child'), 'the school\'s own name');
});

test('parent names: exactly ONE batch profiles read per run, with every parent id in it', async (t) => {
  setEnv(t, {});
  const client = makeFakeClient(lateCase({
    students: [student(), student({ id: 's2', class_section_id: 'c1', parent_links: [{ parent_id: 'p2' }] })],
    attendance: [attendance(), attendance({ student_id: 's2' })],
    users: [PARENT_USER, { id: 'p2', email: 'parent2@example.com' }],
    profiles: [{ id: 'p1', full_name: 'Encik Razak' }, { id: 'p2', full_name: 'Puan Aminah' }],
  }));
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.late, { bells: 4, emails: 2 }, 'teacher + parent per pupil, one email each');
  const profileReads = client.__reads.filter((r) => r.table === 'profiles');
  assert.equal(profileReads.length, 1, 'one batch read for all parent names');
  const inOp = profileReads[0].ops.find((o) => o.fn === 'in');
  assert.deepEqual(inOp.args, ['id', ['p1', 'p2']], 'both parents in one .in() call');
});

test('corrected email when the record was removed: the email says the record was removed', async (t) => {
  setEnv(t, {});
  const logs = t.mock.method(console, 'log');
  const client = makeFakeClient({
    settings: settings(),
    attendance: [], // the record was removed entirely
    students: [student()],
    notices: [{
      id: 'n3',
      student_id: 's1',
      date: DAY,
      kind: 'late',
      parent_id: 'p1',
      email: 'parent@example.com',
      bell_sent: true,
      email_state: 'dry',
      corrected_at: null,
    }],
    users: [PARENT_USER],
  });
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, undefined);
  assert.equal(result.corrected, 1);
  const joined = logs.mock.calls.map((c) => c.arguments.join('\n')).join('\n');
  assert.ok(joined.includes('The school has checked the record and removed the attendance record for 28 December 2026.'), 'the removal sentence, never "now marked null"');
});

test('escaping: a name with an ampersand is escaped in the HTML and raw in the plain text', () => {
  const email = an.composeLateEmail({ ...SAMPLE_INFO, childName: 'A & B' });
  assert.ok(email.text.includes('A & B'), 'the plain text twin stays raw');
  assert.ok(email.html.includes('A &amp; B'), 'the HTML part escapes it');
});

// ── Gates: off / not reached / invalid ───────────────────────────────────────

test('switches off: a late row produces no bell, no email and no notice row', async (t) => {
  setEnv(t, {});
  const client = makeFakeClient({
    settings: settings(),
    attendance: [attendance()],
    students: [student()],
    users: [PARENT_USER],
  });
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.late, { bells: 0, emails: 0 });
  assert.deepEqual(result.absent, { bells: 0, emails: 0 });
  assert.equal(result.autoAbsent, 0);
  assert.equal(result.corrected, 0);
  assert.equal(writesFor(client, 'notifications').length, 0);
  assert.equal(writesFor(client, 'attendance_notices').length, 0);
  assert.equal(writesFor(client, 'attendance_records').length, 0);
});

test('switch on but time not reached: nothing is sent', async (t) => {
  setEnv(t, {});
  const client = makeFakeClient(lateCase({ settings: settings({ late_notice_enabled: true, late_notice_time: '09:00' }) }));
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.late, { bells: 0, emails: 0 });
  assert.equal(client.__journal.length, 0, 'nothing written at all');
});

test('invalid time with the switch on: skipped without throwing', async (t) => {
  setEnv(t, {});
  const client = makeFakeClient(lateCase({ settings: settings({ late_notice_enabled: true, late_notice_time: '9am' }) }));
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.late, { bells: 0, emails: 0 });
  assert.equal(writesFor(client, 'notifications').length, 0);
  assert.equal(writesFor(client, 'attendance_notices').length, 0);
});

test('silent tick: a run that does nothing prints no log and no warn line', async (t) => {
  setEnv(t, {});
  const logs = t.mock.method(console, 'log');
  const warns = t.mock.method(console, 'warn');
  // The every-minute drumbeat case: both switches on, both times already
  // reached, but no mark anywhere yet. This tick used to print "run
  // start", the auto-absent "no class has a mark yet" line and "run done"
  // every minute; a tick that does nothing must print NOTHING
  // (user decision 2026-12-27).
  const client = makeFakeClient({
    settings: settings({
      late_notice_enabled: true,
      late_notice_time: '07:30',
      absent_notice_enabled: true,
      absent_notice_time: '07:30',
    }),
    attendance: [],
    students: [student()],
    users: [PARENT_USER],
  });
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, undefined);
  assert.equal(result.autoAbsent, 0);
  assert.deepEqual(result.late, { bells: 0, emails: 0 });
  assert.deepEqual(result.absent, { bells: 0, emails: 0 });
  assert.equal(result.corrected, 0);
  assert.equal(client.__journal.length, 0, 'nothing written at all');
  const printed = logs.mock.calls.map((c) => c.arguments.join(' '))
    .concat(warns.mock.calls.map((c) => c.arguments.join(' ')));
  assert.deepEqual(printed, [], `a silent tick must print nothing, got: ${JSON.stringify(printed)}`);
});

// ── Late notices ─────────────────────────────────────────────────────────────

test('late time reached: bell + email once, second run writes nothing', async (t) => {
  setEnv(t, {});
  const client = makeFakeClient(lateCase());
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.late, { bells: 2, emails: 1 }, 'parent + homeroom teacher belled, one email');

  const bell = writesFor(client, 'notifications')[0];
  assert.equal(bell.payload.length, 2);
  assert.deepEqual(bell.payload.map((r) => r.recipient_id).sort(), ['p1', 't1']);
  for (const row of bell.payload) {
    assert.equal(row.scope, 'user');
    assert.equal(row.type, 'attendance');
    assert.equal(row.title, 'Aisyah Lim arrived late');
    assert.equal(row.body, 'Marked late at 07:41 on 2026-12-28 (Year 1 Bestari).');
  }

  const notice = writesFor(client, 'attendance_notices')[0];
  assert.equal(notice.payload.length, 1);
  assert.deepEqual(notice.payload[0], {
    student_id: 's1',
    date: DAY,
    kind: 'late',
    parent_id: 'p1',
    email: 'parent@example.com',
    bell_sent: true,
    email_state: 'dry',
  });
  assert.equal(client.__state.notices.length, 1, 'the notice row anchors the idempotence');

  const before = client.__journal.length;
  const again = await an.runNotices({ now: NOW() });
  assert.equal(again.error, undefined);
  assert.deepEqual(again.late, { bells: 0, emails: 0 });
  assert.equal(client.__journal.length, before, 'second run writes nothing');
});

test('parent without an email: bell only, notice row with email_state none', async (t) => {
  setEnv(t, {});
  const client = makeFakeClient(lateCase({ users: [] }));
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.late, { bells: 2, emails: 0 }, 'teacher + parent belled, no email possible');
  const notice = writesFor(client, 'attendance_notices')[0];
  assert.equal(notice.payload[0].email, null);
  assert.equal(notice.payload[0].email_state, 'none');
  assert.equal(notice.payload[0].bell_sent, true);
});

test('settings omitted: the four columns are read fresh from app_settings id=1', async (t) => {
  setEnv(t, {});
  const client = makeFakeClient(lateCase()); // the fake holds the app_settings row
  an.init(client);
  const result = await an.runNotices({ now: NOW() }); // no settings param: fresh read
  assert.equal(result.error, undefined);
  assert.deepEqual(result.late, { bells: 2, emails: 1 });
});

test('a change before the notice time: a present row never becomes a late notice', async (t) => {
  setEnv(t, {});
  // The pupil arrived late before 07:30 but the teacher corrected the row
  // to present before any notice row existed: nothing to send, nothing to
  // correct.
  const client = makeFakeClient(lateCase({
    attendance: [attendance({ status: 'present', arrival_time: '07:12:00', notes: 'AI detection from Year 1 Bestari' })],
  }));
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.late, { bells: 0, emails: 0 });
  assert.equal(result.corrected, 0);
  assert.equal(client.__journal.length, 0, 'no writes at all');
});

test('dry mode: the whole email is logged under the [notices] prefix', async (t) => {
  setEnv(t, {});
  const logs = t.mock.method(console, 'log');
  const client = makeFakeClient(lateCase());
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.deepEqual(result.late, { bells: 2, emails: 1 }, 'a dry send still counts as done');
  const joined = logs.mock.calls.map((c) => c.arguments.join('\n')).join('\n');
  assert.ok(joined.includes('[notices] DRY subject: Aisyah Lim arrived late on 28 December 2026'));
  assert.ok(joined.includes('Dear Encik Razak,'), 'the greeting uses the parent\'s own name');
  assert.ok(joined.includes('This is a message from PRISM-AI Primary School about your child, Aisyah Lim (Year 1 Bestari).'));
  assert.ok(joined.includes('Aisyah Lim arrived late today, 28 December 2026, at 7:41 AM.'), 'the arrival time is on the 12-hour clock');
  assert.ok(joined.includes("If this is not correct, please contact the class teacher. You can also see your child's attendance record at any time in the parent portal:"));
  assert.ok(joined.includes('https://prismaiapp.dpdns.org/parent'), 'the live portal link');
  assert.ok(joined.includes('Thank you,\nPRISM-AI Primary School'), 'the school name signs off');
  assert.ok(joined.includes("This is an automated message sent by the school's attendance system. Please do not reply to this email."));
  assert.ok(/an HTML part of \d+ characters is attached/.test(joined), 'the HTML part size line');
  assert.ok(!joined.includes('PRISM-AI late notice for'), 'the old subject is gone');
  assert.ok(!joined.includes('Dear Parent/Guardian,'), 'the old generic greeting is gone');
});

test('BREVO_API_KEY set: the notice email goes through the Brevo HTTPS API', async (t) => {
  setEnv(t, { BREVO_API_KEY: 'brevo-test-key-123' });
  const calls = stubFetch(t, () => ({ ok: true, status: 201 }));
  const client = makeFakeClient(lateCase());
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.late, { bells: 2, emails: 1 });
  assert.equal(calls.length, 1, 'one parent, one POST');
  const call = calls[0];
  assert.equal(call.url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers['api-key'], 'brevo-test-key-123');
  assert.equal(call.body.to[0].email, 'parent@example.com');
  assert.equal(call.body.subject, 'Aisyah Lim arrived late on 28 December 2026');
  assert.equal(call.body.sender.name, 'PRISM-AI School Attendance System');
  assert.ok(call.body.textContent.includes('Aisyah Lim arrived late today, 28 December 2026, at 7:41 AM.'));
  assert.ok(call.body.htmlContent.includes('https://prismaiapp.dpdns.org/parent'), 'the HTML part carries the portal link');
  assert.ok(call.body.htmlContent.includes('https://prismaiapp.dpdns.org/logo.png'), 'the HTML part carries the logo URL');
  const notice = writesFor(client, 'attendance_notices')[0];
  assert.equal(notice.payload[0].email_state, 'sent', 'a real send records sent, not dry');
});

// ── Auto-absent ──────────────────────────────────────────────────────────────

test('auto-absent: only classes with a mark, only once, and the auto row is noticed in the same run', async (t) => {
  setEnv(t, {});
  const client = makeFakeClient({
    settings: settings({ absent_notice_enabled: true, absent_notice_time: '08:00' }),
    attendance: [attendance({ student_id: 'a1', status: 'present', arrival_time: '07:10:00' })],
    students: [
      student({ id: 'a1', class_section_id: 'c1', parent_links: [] }),
      student({ id: 'a2', class_section_id: 'c1' }),
      student({ id: 'b1', class_section_id: 'c2' }), // class c2 has NO mark today
    ],
    users: [PARENT_USER],
  });
  an.init(client);
  const result = await an.runNotices({ now: NOW_0805() });
  assert.equal(result.error, undefined);
  assert.equal(result.autoAbsent, 1, 'only a2 (no row, class with a mark)');

  const up = writesFor(client, 'attendance_records')[0];
  assert.equal(up.type, 'upsert');
  assert.equal(up.opts.onConflict, 'student_id,date');
  assert.equal(up.payload.length, 1);
  assert.deepEqual(up.payload[0], {
    student_id: 'a2',
    date: DAY,
    status: 'absent',
    arrival_time: null,
    marked_by: null,
    notes: 'Automatically marked absent: no mark by 08:00',
  });
  assert.ok(!client.__state.attendance.some((r) => r.student_id === 'b1'), 'class without marks untouched');

  assert.deepEqual(result.absent, { bells: 2, emails: 1 }, 'the automatic row is noticed in the same tick');
  const notice = writesFor(client, 'attendance_notices')[0];
  assert.equal(notice.payload[0].kind, 'absent');
  assert.equal(notice.payload[0].student_id, 'a2');
  assert.equal(notice.payload[0].email_state, 'dry');

  const before = client.__journal.length;
  const again = await an.runNotices({ now: new Date('2026-12-28T08:06:00') });
  assert.equal(again.autoAbsent, 0, 'second run inserts nothing');
  assert.equal(client.__journal.length, before, 'and writes nothing');
});

test('auto-absent: every unmarked pupil of a marked class is marked, pupils of a class with no marks are not', async (t) => {
  setEnv(t, {});
  const client = makeFakeClient({
    settings: settings({ absent_notice_enabled: true, absent_notice_time: '08:00' }),
    attendance: [attendance({ student_id: 'a1', status: 'present', arrival_time: '07:10:00' })],
    students: [
      student({ id: 'a1', class_section_id: 'c1', full_name: 'Ada One', parent_links: [] }),
      student({ id: 'a2', class_section_id: 'c1', full_name: 'Ada Two' }),
      student({ id: 'a3', class_section_id: 'c1', full_name: 'Ada Three' }),
      student({ id: 'b1', class_section_id: 'c2', full_name: 'Ben One' }),
      student({ id: 'b2', class_section_id: 'c2', full_name: 'Ben Two' }),
    ],
    users: [PARENT_USER],
  });
  an.init(client);
  const result = await an.runNotices({ now: NOW_0805() });
  assert.equal(result.error, undefined);
  assert.equal(result.autoAbsent, 2, 'a2 and a3: unmarked pupils of marked class c1');
  const up = writesFor(client, 'attendance_records')[0];
  assert.deepEqual(up.payload.map((r) => r.student_id).sort(), ['a2', 'a3']);
  assert.ok(!client.__state.attendance.some((r) => r.student_id === 'b1' || r.student_id === 'b2'), 'class c2 has no marks: untouched');
  const before = client.__journal.length;
  const again = await an.runNotices({ now: new Date('2026-12-28T08:06:00') });
  assert.equal(again.autoAbsent, 0, 'second run inserts nothing');
  assert.equal(client.__journal.length, before, 'and writes nothing');
});

test('manual absent after the time: noticed within the same run', async (t) => {
  setEnv(t, {});
  const client = makeFakeClient({
    settings: settings({ absent_notice_enabled: true, absent_notice_time: '08:00' }),
    attendance: [
      attendance({ student_id: 'm0', status: 'present', arrival_time: '07:20:00' }),
      attendance({ student_id: 'm1', status: 'absent', arrival_time: null, marked_by: 't9', notes: 'MC absence' }),
    ],
    students: [
      student({ id: 'm0', class_section_id: 'c1', parent_links: [] }),
      student({ id: 'm1', class_section_id: 'c1', full_name: 'Ben Ali' }),
    ],
    users: [PARENT_USER],
  });
  an.init(client);
  const result = await an.runNotices({ now: new Date('2026-12-28T08:10:00') });
  assert.equal(result.error, undefined);
  assert.equal(result.autoAbsent, 0, 'both pupils already have rows');
  assert.deepEqual(result.absent, { bells: 2, emails: 1 });
  const notice = writesFor(client, 'attendance_notices')[0];
  assert.equal(notice.payload[0].student_id, 'm1');
  assert.equal(notice.payload[0].kind, 'absent');
  const bell = writesFor(client, 'notifications')[0];
  assert.equal(bell.payload[0].title, 'Ben Ali was marked absent');
  assert.equal(bell.payload[0].body, 'Marked absent on 2026-12-28 (Year 1 Bestari).');
});

// ── Corrections ──────────────────────────────────────────────────────────────

test('correction: a sent notice whose status changed sends the corrected bell + email once', async (t) => {
  setEnv(t, {});
  // Switches are OFF on purpose: a correction must not depend on them.
  const logs = t.mock.method(console, 'log');
  const client = makeFakeClient({
    settings: settings(),
    attendance: [attendance({ status: 'present', arrival_time: '07:12:00' })],
    students: [student()],
    notices: [{
      id: 'n1',
      student_id: 's1',
      date: DAY,
      kind: 'late',
      parent_id: 'p1',
      email: 'parent@example.com',
      bell_sent: true,
      email_state: 'dry',
      corrected_at: null,
    }],
    users: [PARENT_USER],
  });
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, undefined);
  assert.equal(result.corrected, 1);
  assert.deepEqual(result.late, { bells: 0, emails: 0 }, 'no NEW late notice: the row is present now');

  const bell = writesFor(client, 'notifications')[0];
  assert.equal(bell.payload.length, 2, 'teacher + parent');
  assert.equal(bell.payload[0].title, 'Aisyah Lim attendance corrected');
  assert.equal(bell.payload[0].body, 'Earlier today you were told Aisyah Lim was marked late. The school corrected the record: now marked present.');

  // The corrected EMAIL (plain text part, dry logged): the new wording,
  // and the profile-less state means the generic greeting.
  const joined = logs.mock.calls.map((c) => c.arguments.join('\n')).join('\n');
  assert.ok(joined.includes(`[notices] DRY subject: Correction: Aisyah Lim's attendance on 28 December 2026`));
  assert.ok(joined.includes('Earlier today we sent you a message saying that Aisyah Lim was marked late. The school has checked the record and corrected it: Aisyah Lim is now marked present.'));
  assert.ok(joined.includes('Dear Parent or Guardian,'), 'no profile name: the generic greeting');
  assert.equal(client.__reads.filter((r) => r.table === 'profiles').length, 1, 'one batch profiles read for the run');

  const upd = writesFor(client, 'attendance_notices').find((j) => j.type === 'update');
  assert.ok(upd, 'corrected_at is set');
  assert.deepEqual(upd.matched, ['n1']);
  assert.equal(typeof upd.payload.corrected_at, 'string');

  const before = client.__journal.length;
  const again = await an.runNotices({ now: NOW() });
  assert.equal(again.corrected, 0, 'second run corrects nothing');
  assert.equal(client.__journal.length, before, 'second run writes nothing');
});

test('correction: a notice that never went out (bell_sent false) is only marked corrected', async (t) => {
  setEnv(t, {});
  const client = makeFakeClient({
    settings: settings(),
    attendance: [], // the record was removed entirely
    students: [student()],
    notices: [{
      id: 'n2',
      student_id: 's1',
      date: DAY,
      kind: 'absent',
      parent_id: 'p1',
      email: null,
      bell_sent: false,
      email_state: 'none',
      corrected_at: null,
    }],
    users: [PARENT_USER],
  });
  an.init(client);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, undefined);
  assert.equal(result.corrected, 1);
  assert.equal(writesFor(client, 'notifications').length, 0, 'no bell: the parent was never told');
  const upd = writesFor(client, 'attendance_notices').find((j) => j.type === 'update');
  assert.ok(upd, 'corrected_at is still set');
  assert.deepEqual(upd.matched, ['n2']);
});

test('correction: a second correction of the same pupil the same day still writes its bell rows', async (t) => {
  setEnv(t, {});
  // Two sent notice rows for one pupil, both uncorrected. Run 1 corrects
  // the late notice (the pupil is marked absent). Before run 2 the teacher
  // corrects the pupil to present, so the absent notice is corrected now.
  // Both corrected bells share type + title, so the old every-bell dedupe
  // guard swallowed the second one and the parent never heard it; without
  // the guard each notice row is its bell's once-only memory.
  const client = makeFakeClient({
    settings: settings(), // switches off: corrections do not depend on them
    attendance: [attendance({ status: 'absent', arrival_time: null, marked_by: 't9', notes: 'MC absence' })],
    students: [student()],
    notices: [
      { id: 'n1', student_id: 's1', date: DAY, kind: 'late', parent_id: 'p1', email: 'parent@example.com', bell_sent: true, email_state: 'dry', corrected_at: null },
      { id: 'n2', student_id: 's1', date: DAY, kind: 'absent', parent_id: 'p1', email: 'parent@example.com', bell_sent: true, email_state: 'dry', corrected_at: null },
    ],
    users: [PARENT_USER],
  });
  an.init(client);

  // Run 1: status absent, so the late notice is corrected.
  const first = await an.runNotices({ now: NOW() });
  assert.equal(first.error, undefined);
  assert.equal(first.corrected, 1);
  const bells = writesFor(client, 'notifications');
  assert.equal(bells.length, 1);
  assert.equal(bells[0].payload.length, 2, 'teacher + parent belled');
  assert.equal(bells[0].payload[0].title, 'Aisyah Lim attendance corrected');
  assert.ok(bells[0].payload[0].body.includes('was marked late'), 'first correction speaks about the late notice');

  // Status change before the second run: the pupil is present now.
  client.__state.attendance[0].status = 'present';

  // Run 2: the second correction of the same pupil, same day. Its bell has
  // the same type + title as the first one and must still be written.
  const second = await an.runNotices({ now: NOW() });
  assert.equal(second.error, undefined);
  assert.equal(second.corrected, 1, 'the absent notice is corrected now');
  const allBells = writesFor(client, 'notifications');
  assert.equal(allBells.length, 2, 'the second correction writes its own bell rows');
  assert.equal(allBells[1].payload.length, 2, 'teacher + parent belled again');
  assert.ok(allBells[1].payload[0].body.includes('was marked absent'), 'second correction speaks about the absent notice');

  const updates = writesFor(client, 'attendance_notices').filter((j) => j.type === 'update');
  assert.equal(updates.length, 2, 'each notice row marked corrected exactly once');
  assert.deepEqual(updates[0].matched, ['n1']);
  assert.deepEqual(updates[1].matched, ['n2']);
});

test('no parent links: the homeroom bell still fires only once across two runs', async (t) => {
  setEnv(t, {});
  // The one corner case the bell dedupe guard must keep: a pupil with no
  // parent links cannot get an attendance_notices row (parent_id NOT NULL),
  // so the homeroom bell has no notice row to anchor it. dedupe true keeps
  // the once-per-title-per-day guard for exactly this bell.
  const client = makeFakeClient({
    settings: settings({ late_notice_enabled: true, late_notice_time: '07:30' }),
    attendance: [attendance()],
    students: [student({ parent_links: [] })],
    users: [],
  });
  an.init(client);
  const first = await an.runNotices({ now: NOW() });
  assert.equal(first.error, undefined);
  assert.deepEqual(first.late, { bells: 1, emails: 0 }, 'homeroom teacher only, no parents to email');
  assert.equal(writesFor(client, 'attendance_notices').length, 0, 'no notice row can anchor this bell');

  const again = await an.runNotices({ now: NOW() });
  assert.equal(again.error, undefined);
  assert.deepEqual(again.late, { bells: 0, emails: 0 }, 'the dedupe guard holds: no second bell');
  assert.equal(writesFor(client, 'notifications').length, 1, 'still exactly one bell insert across both runs');
});

// ── Guards ───────────────────────────────────────────────────────────────────

test('no Supabase client configured: guarded error result, no throw', async (t) => {
  setEnv(t, {});
  an.init(null);
  const result = await an.runNotices({ now: NOW() });
  assert.equal(result.error, 'Supabase not configured');
  assert.deepEqual(result.late, { bells: 0, emails: 0 });
  assert.equal(result.autoAbsent, 0);
  an.init(makeFakeClient()); // restore a client for later tests, if any
});
