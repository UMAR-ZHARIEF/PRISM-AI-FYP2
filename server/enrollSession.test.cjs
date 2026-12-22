// Tests for server/enrollSessionState.js: the pure staleness rule that
// dropStaleEnrollSession() in server.js uses to clean up abandoned
// browser-enrollment sessions. The rule is time only; dead helpers are
// handled where they already are (the frame and complete routes).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isEnrollSessionStale, ENROLL_SESSION_IDLE_MS, captureSilenceError } = require('./enrollSessionState');

const T0 = Date.parse('2026-01-01T10:00:00.000Z');

test('a fresh session is not stale', () => {
  const session = {
    startedAt: new Date(T0).toISOString(),
    lastActivityAt: new Date(T0).toISOString(),
  };
  assert.equal(isEnrollSessionStale(session, T0), false);
  assert.equal(isEnrollSessionStale(session, T0 + ENROLL_SESSION_IDLE_MS - 1), false);
});

test('a session idle for five minutes is stale', () => {
  const session = { startedAt: new Date(T0).toISOString() };
  assert.equal(isEnrollSessionStale(session, T0 + ENROLL_SESSION_IDLE_MS), true);
  assert.equal(isEnrollSessionStale(session, T0 + ENROLL_SESSION_IDLE_MS + 60000), true);
});

test('a refreshed lastActivityAt keeps the session fresh', () => {
  const session = { startedAt: new Date(T0).toISOString() };
  assert.equal(isEnrollSessionStale(session, T0 + ENROLL_SESSION_IDLE_MS), true);
  session.lastActivityAt = new Date(T0 + ENROLL_SESSION_IDLE_MS - 1000).toISOString();
  assert.equal(isEnrollSessionStale(session, T0 + ENROLL_SESSION_IDLE_MS), false);
});

test('the default idle window is 300000 ms (5 minutes)', () => {
  assert.equal(ENROLL_SESSION_IDLE_MS, 300000);
  const session = { startedAt: new Date(T0).toISOString() };
  assert.equal(isEnrollSessionStale(session, T0 + 300000), true);
  assert.equal(isEnrollSessionStale(session, T0 + 299999), false);
});

test('capture silence: null without a capture script or once it is gone', () => {
  const dead = { captureChild: { exitCode: 0 }, captureStartedAt: 0, lastProgressAt: null };
  assert.strictEqual(captureSilenceError(null, 1e12), null);
  assert.strictEqual(captureSilenceError({}, 1e12), null);
  assert.strictEqual(captureSilenceError(dead, 1e12), null);
});

test('capture silence: no first line within 45 seconds is an error', () => {
  const s = { captureChild: { exitCode: null }, captureStartedAt: 1000, lastProgressAt: null };
  assert.strictEqual(captureSilenceError(s, 1000 + 44999), null);
  assert.strictEqual(
    captureSilenceError(s, 1000 + 45000),
    'The classroom camera gave no picture within 45 seconds',
  );
});

test('capture silence: 20 seconds without a new line after the first is an error', () => {
  const s = { captureChild: { exitCode: null }, captureStartedAt: 0, lastProgressAt: 5000 };
  assert.strictEqual(captureSilenceError(s, 5000 + 19999), null);
  assert.strictEqual(
    captureSilenceError(s, 5000 + 20000),
    'The classroom camera stopped delivering pictures',
  );
});
