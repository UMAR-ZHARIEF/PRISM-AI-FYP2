// Unit tests for the standby bookkeeping of the AI camera child
// (server/standbyState.js, extracted from server.js per finding 9 of review
// W9b). Pins the three moments the brief names: the ready line consumes an
// owed start exactly once, an exit clears the flags, and a stop supersedes a
// pending start. Run from server/ with: node --test standbyState.test.cjs
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createStandbyState } = require('./standbyState');

test('the ready line consumes an owed start exactly once', () => {
  const state = createStandbyState();
  state.spawned(true); // a user start or restart spawn: the camera start is owed
  assert.equal(state.startOwed, true);
  const events = state.noteLine('ready');
  assert.equal(events.ready, true);
  assert.equal(state.consumeOwedStart(), true, 'the ready line is the one consumption');
  assert.equal(state.consumeOwedStart(), false, 'a second call must not consume again');
  // A later ready line after an open/close cycle consumes nothing: the start
  // was already asked for.
  state.noteLine('camera open');
  state.noteLine('camera closed');
  assert.equal(state.noteLine('ready').ready, true);
  assert.equal(state.consumeOwedStart(), false);
});

test('a spawn that owes nothing is never consumed', () => {
  const state = createStandbyState();
  state.spawned(false); // a crash auto-restart spawn owes nothing
  assert.equal(state.startOwed, false);
  state.noteLine('ready');
  assert.equal(state.consumeOwedStart(), false);
});

test('an exit clears the flags: nothing leaks into the next child', () => {
  const state = createStandbyState();
  state.spawned(true);
  state.noteLine('ready');
  state.noteLine('camera open');
  assert.equal(state.standby, true);
  assert.equal(state.cameraOpen, true);
  state.exited();
  assert.deepEqual({ standby: state.standby, cameraOpen: state.cameraOpen, startOwed: state.startOwed },
                   { standby: false, cameraOpen: false, startOwed: false });
});

test('a stop supersedes a pending start (the newest intent wins)', () => {
  const state = createStandbyState();
  state.spawned(true); // the start is pending: the child has not reached ready
  assert.equal(state.startOwed, true);
  state.stopAsked();
  assert.equal(state.startOwed, false);
  assert.equal(state.consumeOwedStart(), false, 'the cancelled start must never be consumed');
  // The ready line after the cancelled start arms nothing: the loop waits.
  assert.equal(state.noteLine('ready').ready, true);
  assert.equal(state.consumeOwedStart(), false);
});

test('the line events and camera tracking match the standby lines', () => {
  const state = createStandbyState();
  // The first "[STANDBY] " line of a child is "ready": both events fire.
  const first = state.noteLine('ready');
  assert.equal(first.firstStandby, true);
  assert.equal(first.ready, true);
  assert.equal(first.open, false);
  assert.equal(state.cameraOpen, false);
  const open = state.noteLine('camera open');
  assert.equal(open.open, true);
  assert.equal(state.cameraOpen, true);
  const closed = state.noteLine('camera closed');
  assert.equal(closed.closed, true);
  assert.equal(state.cameraOpen, false);
  assert.equal(state.noteLine('camera silent').closed, true);
  // A second child: spawned resets the standby flag, so firstStandby fires
  // again on its own first line.
  state.spawned(false);
  assert.equal(state.standby, false);
  assert.equal(state.noteLine('ready').firstStandby, true);
});

test('a non-standby line body changes nothing beyond the first line', () => {
  const state = createStandbyState();
  const events = state.noteLine('something else');
  assert.equal(events.firstStandby, true, 'any line marks the child as standby');
  assert.equal(events.ready, false);
  assert.equal(events.open, false);
  assert.equal(events.closed, false);
  assert.equal(state.cameraOpen, false);
});

// The dashboard badge truth (fix round 2026-12-22): /api/health must carry
// the standby fact (standbyState.standby) so the front end may say "AI
// Standby" only while a ready standby camera program really exists, never on
// a stale or default aiStatus. server.js has no module.exports, so this pins
// the route source text (the cameraSource.test.cjs pattern).
test('the /api/health answer carries the standby truth for the dashboard badge', () => {
  const serverJs = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const at = serverJs.indexOf("app.get('/api/health'");
  assert.notEqual(at, -1, 'the /api/health route exists in server.js');
  const chunk = serverJs.slice(at, serverJs.indexOf('});', at));
  assert.match(chunk, /aiStandby:\s*standbyState\.standby,/,
    'the health answer exposes standbyState.standby as aiStandby');
});
