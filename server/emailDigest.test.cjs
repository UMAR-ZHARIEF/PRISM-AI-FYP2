const { test } = require('node:test');
const assert = require('node:assert/strict');
const ed = require('./email-digest');

// Fake supabase-js client covering only what email-digest.js calls:
// from('app_settings') for the idempotence-gate marker read (.maybeSingle)
// and the day-sent update, from('attendance_records') for the absence
// query, and auth.admin.listUsers for the parent id->email map. Every
// chain is a thenable so `await` resolves straight into the canned result.
function makeFakeClient({ records }) {
  return {
    from(table) {
      const builder = {
        select() { return builder; },
        eq() { return builder; },
        gte() { return builder; },
        update() { return builder; },
        maybeSingle() {
          // Marker read: the fake last send predates the mocked "today".
          return Promise.resolve({ data: { absence_email_last_sent: '2026-01-01' }, error: null });
        },
        then(resolve, reject) {
          const result = table === 'attendance_records'
            ? { data: records, error: null }
            : { data: null, error: null }; // app_settings update (markDaySent)
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return builder;
    },
    auth: {
      admin: {
        listUsers: () => Promise.resolve({
          data: { users: [{ id: 'p1', email: 'parent@example.com' }] },
          error: null,
        }),
      },
    },
  };
}

function makeRecords() {
  return [{
    student: {
      full_name: 'Test Child',
      year_num: 1,
      class_section: { name: 'Bestari' },
      parent_links: [{ parent_id: 'p1', relationship: 'father' }],
    },
  }];
}

// The digest keys everything off the LOCAL day (localDateStr). Mock Date
// (same timer pattern as feelingConsent.test.cjs) so the run's "today" is
// a fixed past date that can never collide with the fake marker
// '2026-01-01', whatever the machine clock says.
function mockDay(t) {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.tick(1_700_000_000_000); // 2023-11-14T22:13:20Z, a past day
}

const ENV_KEYS = ['GMAIL_APP_PASSWORD', 'BREVO_API_KEY', 'BREVO_SENDER_EMAIL'];

// Start each test from a clean env for the three send-mode keys and put
// the originals back afterwards.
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

// ── Dry mode: neither key set ────────────────────────────────────────────────
test('no GMAIL_APP_PASSWORD and no BREVO_API_KEY: dry run, nothing sends', async (t) => {
  mockDay(t);
  setEnv(t, {});
  ed.init(makeFakeClient({ records: makeRecords() }));

  const result = await ed.runAbsenceDigest({ force: true });

  assert.equal(result.mode, 'dry');
  assert.equal(result.dryRun, true);
  assert.equal(result.perEmail.length, 1);
  assert.equal(result.perEmail[0].dry, true);
});

// ── Brevo path: key set, API answers ok ─────────────────────────────────────
test('BREVO_API_KEY set: one POST per email to the Brevo API, sent 1 failed 0', async (t) => {
  mockDay(t);
  setEnv(t, { BREVO_API_KEY: 'brevo-test-key-123' });
  const calls = stubFetch(t, () => ({ ok: true, status: 201 }));
  ed.init(makeFakeClient({ records: makeRecords() }));

  const result = await ed.runAbsenceDigest({ force: true });

  assert.equal(result.mode, 'brevo');
  assert.equal(result.sent, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.dryRun, undefined);

  assert.equal(calls.length, 1, 'exactly one Brevo POST');
  const call = calls[0];
  assert.equal(call.url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers['api-key'], 'brevo-test-key-123');
  assert.equal(call.body.to[0].email, 'parent@example.com');
  assert.equal(call.body.subject, `PRISM-AI absence notice for ${result.day}`);
  assert.equal(call.body.sender.name, 'PRISM-AI School Attendance System');
  assert.equal(call.body.sender.email, 'forprojectdump@gmail.com', 'sender defaults to GMAIL_USER');
  assert.ok(call.body.textContent.includes('Test Child'));
});

// ── Brevo path: API answers not ok ──────────────────────────────────────────
test('Brevo answers ok:false: failure lands in perEmail as Brevo HTTP <status>', async (t) => {
  mockDay(t);
  setEnv(t, { BREVO_API_KEY: 'brevo-test-key-123' });
  stubFetch(t, () => ({ ok: false, status: 401 }));
  ed.init(makeFakeClient({ records: makeRecords() }));

  const result = await ed.runAbsenceDigest({ force: true });

  assert.equal(result.mode, 'brevo');
  assert.equal(result.sent, 0);
  assert.equal(result.failed, 1);
  assert.equal(result.perEmail[0].to, 'parent@example.com');
  assert.equal(result.perEmail[0].ok, false);
  assert.equal(result.perEmail[0].error, 'Brevo HTTP 401');
});
