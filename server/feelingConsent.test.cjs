const { test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./feelingConsent');

// Fake supabase-js client covering only what feelingConsent.js calls:
// rpc('current_policy_version', ...) for the version lookup and the
// from('biometric_consents') select chain for the consent lookup. The chain
// is a thenable so `await` resolves straight into the canned result.
function makeFakeClient() {
  const state = {
    rpcCalls: 0,
    consentCalls: 0, // DB-touching consent reads (chain awaited, cache misses)
    rpcResult: { data: '1.1.0', error: null },
    consentByStudent: new Map(), // student_id -> { data, error }
  };
  const client = {
    rpc() {
      state.rpcCalls++;
      return Promise.resolve(state.rpcResult);
    },
    from() {
      let studentId = null;
      const builder = {
        select() { return builder; },
        eq(_col, value) { studentId = value; return builder; },
        is() { return builder; },
        order() { return builder; },
        limit() { return builder; },
        then(resolve, reject) {
          state.consentCalls++;
          const result = state.consentByStudent.get(studentId) || { data: [], error: null };
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return { client, state };
}

// ── The pure rule ─────────────────────────────────────────────────────────────
test('rule: no consent, a no, and a yes on an old version are all refused', () => {
  assert.equal(fc.allowsFeelingReadings(null, '1.1.0'), false, 'no consent row at all');
  assert.equal(fc.allowsFeelingReadings(undefined, '1.1.0'), false);
  assert.equal(fc.allowsFeelingReadings({ granted: false, policy_version: '1.1.0' }, '1.1.0'), false, 'a no');
  assert.equal(fc.allowsFeelingReadings({ granted: true, policy_version: '1.0.0' }, '1.1.0'), false, 'yes on an older form');
});

test('rule: only a yes on the current version is allowed', () => {
  assert.equal(fc.allowsFeelingReadings({ granted: true, policy_version: '1.1.0' }, '1.1.0'), true);
  assert.equal(fc.allowsFeelingReadings({ granted: true, policy_version: '2.0.0' }, '2.0.0'), true);
});

test('rule: a missing version on either side never counts as agreement', () => {
  assert.equal(fc.allowsFeelingReadings({ granted: true, policy_version: null }, '1.1.0'), false);
  assert.equal(fc.allowsFeelingReadings({ granted: true, policy_version: '1.1.0' }, null), false);
  assert.equal(fc.allowsFeelingReadings({ granted: true, policy_version: '1.1.0' }, undefined), false);
});

// ── Version lookup + its 60s cache ────────────────────────────────────────────
test('version lookup caches for its TTL, then re-reads the database', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  // The mocked clock starts at epoch 0, which would make the module see a
  // just-reset cache (fetchedAt 0) as fresh. Move the clock off epoch first.
  t.mock.timers.tick(86_400_000);
  const { client, state } = makeFakeClient();
  fc.init(client);
  fc.resetCaches();

  assert.deepEqual(await fc.getCurrentBiometricVersion(), { version: '1.1.0' });
  await fc.getCurrentBiometricVersion();
  assert.equal(state.rpcCalls, 1, 'within the TTL the cached answer is reused');

  t.mock.timers.tick(60_001);
  assert.deepEqual(await fc.getCurrentBiometricVersion(), { version: '1.1.0' });
  assert.equal(state.rpcCalls, 2, 'after the TTL the next call re-reads the DB');
});

// ── Consent lookup + its per-student 60s cache ("no row" cached too) ─────────
test('consent lookup caches per student for its TTL, including a no-row answer', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { client, state } = makeFakeClient();
  state.consentByStudent.set('s-yes', { data: [{ granted: true, policy_version: '1.1.0' }], error: null });
  fc.init(client);
  fc.resetCaches();

  assert.deepEqual(await fc.getLatestConsent('s-yes'), { consent: { granted: true, policy_version: '1.1.0' } });
  assert.deepEqual(await fc.getLatestConsent('s-none'), { consent: null }, 'a student with no rows caches null');
  assert.equal(state.consentCalls, 2);

  await fc.getLatestConsent('s-yes');
  await fc.getLatestConsent('s-none');
  assert.equal(state.consentCalls, 2, 'cached answers (including no row) avoid DB calls');

  t.mock.timers.tick(60_001);
  await fc.getLatestConsent('s-none');
  assert.equal(state.consentCalls, 3, 'after the TTL the next call re-reads the DB');
});

// ── Database failures come back as { error }, never thrown ───────────────────
test('a version lookup failure is returned as { error } and cached for the TTL', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  // Same epoch-0 collision as above: move the mocked clock off epoch first.
  t.mock.timers.tick(86_400_000);
  const { client, state } = makeFakeClient();
  state.rpcResult = { data: null, error: { message: 'database boom' } };
  fc.init(client);
  fc.resetCaches();

  const first = await fc.getCurrentBiometricVersion();
  assert.ok(first.error && first.error.includes('database boom'), 'failure is returned, not thrown');
  assert.equal(first.version, undefined);

  const again = await fc.getCurrentBiometricVersion();
  assert.equal(state.rpcCalls, 1, 'the failed answer is reused within the TTL');
  assert.equal(again.error, first.error);
});

test('a consent lookup failure is returned as { error }, never thrown', async () => {
  const { client, state } = makeFakeClient();
  state.consentByStudent.set('s-bad', { data: null, error: { message: 'database boom' } });
  fc.init(client);
  fc.resetCaches();

  const result = await fc.getLatestConsent('s-bad');
  assert.ok(result.error && result.error.includes('database boom'));
  assert.equal(result.consent, undefined, 'a failed lookup never looks like a consent answer');
});

test('with no client injected both lookups return errors, so the gate stays closed', async () => {
  fc.init(null);
  fc.resetCaches();
  const version = await fc.getCurrentBiometricVersion();
  const consent = await fc.getLatestConsent('s-any');
  assert.ok(version.error && version.error.includes('client not set'));
  assert.ok(consent.error && consent.error.includes('client not set'));
});

// ── feelingsAllowedFor: which ids the live picture may show feelings for ─────
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const YES = { granted: true, policy_version: '1.1.0' };

// Like makeFakeClient, but it applies the revoked_at filter, sort and limit
// itself, and one student's (or the version's) answer can be held back forever.
function makeConsentClient({ rows = [], version = { data: '1.1.0', error: null }, failFor = [], hangFor = [], hangVersion = false } = {}) {
  const calls = [];
  const never = new Promise(() => {});
  return {
    calls,
    rpc: () => (hangVersion ? never : Promise.resolve(version)),
    from() {
      let found = rows;
      let id = null;
      const builder = {
        select: () => builder,
        eq(col, value) { id = value; found = found.filter((r) => r[col] === value); return builder; },
        is(col, value) { found = found.filter((r) => (r[col] ?? null) === value); return builder; },
        order(col) { found = [...found].sort((a, b) => b[col] - a[col]); return builder; },
        limit(n) { found = found.slice(0, n); return builder; },
        then(resolve, reject) {
          calls.push(id);
          if (hangFor.includes(id)) return never.then(resolve, reject);
          const result = failFor.includes(id)
            ? { data: null, error: { message: 'database boom' } }
            : { data: found, error: null };
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return builder;
    },
  };
}
const row = (n, over = {}) => ({ student_id: uuid(n), created_at: 1, revoked_at: null, ...YES, ...over });
const det = (n) => ({ student_uuid: uuid(n), student_name: `Child ${n}` });
function useClient(options) {
  const client = makeConsentClient(options);
  fc.init(client);
  fc.resetCaches();
  return client;
}

test('feelings allowed: only a yes on the current version is listed', async () => {
  useClient({
    rows: [
      row(1),
      row(2, { policy_version: '1.0.0' }),
      row(3, { granted: false }),
      row(4, { revoked_at: '2026-12-01T00:00:00Z' }),
      // withdrawn: the yes is revoked and a later "no" is the latest answer
      row(5, { revoked_at: '2026-12-01T00:00:00Z' }),
      row(5, { granted: false, created_at: 2 }),
    ],
  });
  // 6 has no consent row at all (also what an unknown student looks like).
  assert.deepEqual(await fc.feelingsAllowedFor([1, 2, 3, 4, 5, 6].map(det)), [uuid(1)]);
});

test('feelings allowed: one failed lookup hides that child only', async () => {
  useClient({ rows: [row(1), row(2)], failFor: [uuid(2)] });
  assert.deepEqual(await fc.feelingsAllowedFor([det(1), det(2)]), [uuid(1)]);
});

test('feelings allowed: a failed or missing version, or no client, hides everyone', async () => {
  useClient({ rows: [row(1)], version: { data: null, error: { message: 'boom' } } });
  assert.deepEqual(await fc.feelingsAllowedFor([det(1)]), []);
  useClient({ rows: [row(1)], version: { data: null, error: null } });
  assert.deepEqual(await fc.feelingsAllowedFor([det(1)]), []);
  fc.init(null);
  fc.resetCaches();
  assert.deepEqual(await fc.feelingsAllowedFor([det(1)]), []);
});

test('feelings allowed: a slow lookup is cut off and the known answers are returned', async () => {
  useClient({ rows: [row(1), row(2)], hangFor: [uuid(2)] });
  const started = Date.now();
  assert.deepEqual(await fc.feelingsAllowedFor([det(2), det(1)], { timeoutMs: 50 }), [uuid(1)]);
  assert.ok(Date.now() - started < 1000, 'returned at the time limit');

  useClient({ rows: [row(1)], hangVersion: true });
  assert.deepEqual(await fc.feelingsAllowedFor([det(1)], { timeoutMs: 50 }), []);
});

test('feelings allowed: the default time limit is 2 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  useClient({ rows: [row(1)], hangFor: [uuid(1)] });
  let answer = null;
  const pending = fc.feelingsAllowedFor([det(1)]).then((ids) => { answer = ids; });
  t.mock.timers.tick(1999);
  await new Promise(setImmediate);
  assert.equal(answer, null, 'still waiting just before the limit');
  t.mock.timers.tick(1);
  await pending;
  assert.deepEqual(answer, []);
});

test('feelings allowed: malformed ids and empty payloads give an empty array without a lookup', async () => {
  const client = useClient({ rows: [row(1)] });
  const bad = [null, {}, 'x', { student_uuid: null }, { student_uuid: 7 }, { student_uuid: 'not-a-uuid' }, { student_uuid: `${uuid(1)}x` }];
  assert.deepEqual(await fc.feelingsAllowedFor(bad), []);
  assert.deepEqual(await fc.feelingsAllowedFor([]), []);
  assert.deepEqual(await fc.feelingsAllowedFor(undefined), []);
  assert.deepEqual(client.calls, []);
});

test('feelings allowed: ids come back exactly as sent, once each, with one lookup per child', async () => {
  const id = 'abcdef00-0000-4000-8000-000000000001';
  const client = useClient({ rows: [{ ...row(1), student_id: id }] });
  const upper = id.toUpperCase();
  assert.deepEqual(
    await fc.feelingsAllowedFor([{ student_uuid: upper }, { student_uuid: upper }, { student_uuid: id }]),
    [upper, id]
  );
  assert.deepEqual(client.calls, [id]);
});
