const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assertProjectIsolation, assertManualStudentEntryEnvironment } = require('./manualStudentEntryGuard');

const sourceRef = 'aaaaaaaaaaaaaaaaaaaa';
const testRef = 'bbbbbbbbbbbbbbbbbbbb';
const testUrl = `https://${testRef}.supabase.co`;
const valid = { MANUAL_STUDENT_ENTRY_TEST: 'true', SOURCE_PROJECT_REF: sourceRef,
  TEST_PROJECT_REF: testRef, SUPABASE_URL: testUrl, SUPABASE_SECRET_KEY: 'test-placeholder', PORT: '3002' };

test('test startup rejects a missing setup rather than falling back to the original env', () => {
  assert.throws(() => assertManualStudentEntryEnvironment({}), /test-only/);
});
test('the original project is rejected even when the environment claims to be a test', () => {
  assert.throws(() => assertManualStudentEntryEnvironment({ ...valid, TEST_PROJECT_REF: sourceRef, SUPABASE_URL: `https://${sourceRef}.supabase.co` }), /original/);
});
test('mismatched hosts, ports and project references are rejected', () => {
  for (const url of [`https://${sourceRef}.supabase.co`, `${testUrl}:3002`, `${testUrl}/rest/v1`, 'http://localhost:54321']) {
    assert.throws(() => assertProjectIsolation({ sourceRef, testRef, testUrl: url }));
  }
  assert.throws(() => assertManualStudentEntryEnvironment({ ...valid, PORT: '3001' }), /3002/);
  assert.throws(() => assertManualStudentEntryEnvironment({ ...valid, SUPABASE_SECRET_KEY: '' }), /key/);
});
test('an explicitly configured independent project on the separate backend port is accepted', () => {
  assert.doesNotThrow(() => assertManualStudentEntryEnvironment(valid));
});
