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
