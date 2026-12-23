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

// The camera retry cycle truth (defect D7, walk 2026-12-22): during the back
// end's own retry cycle /api/ai/process answers running=false (the standby
// short-circuit), so the page flipped to "AI service is not running" with the
// Start button after 15 s while the cycle still ran. server.js has no module
// exports, so this pins the source text: the flag is declared beside the
// retry timer, set when a retry is scheduled, cleared at every cycle end
// (retries used up, camera open, cancelled retry) and reported as
// cameraRetrying in the process answer's baseState.
test('the camera retry cycle truth is set, cleared and reported (defect D7)', () => {
  const serverJs = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  // Declared beside the retry timer it mirrors.
  const decl = serverJs.indexOf('let aiCameraRetryTimer = null;');
  assert.notEqual(decl, -1, 'the retry timer declaration exists');
  assert.match(serverJs.slice(decl, decl + 700), /let aiCameraRetrying = false;/,
    'aiCameraRetrying is declared beside aiCameraRetryTimer');
  // Set when a retry is scheduled (the standby branch, before the timer).
  const sched = serverJs.indexOf('[AI] camera gave no picture (standby): trying again by itself');
  assert.notEqual(sched, -1, 'the standby retry log line exists');
  assert.match(serverJs.slice(sched, sched + 400), /aiCameraRetrying = true;/,
    'a scheduled retry sets aiCameraRetrying');
  // Cleared when the cycle ends without a picture.
  const usedUp = serverJs.indexOf('[AI] camera error in standby, retries used up');
  assert.notEqual(usedUp, -1, 'the retries-used-up log line exists');
  assert.match(serverJs.slice(usedUp, usedUp + 300), /aiCameraRetrying = false;/,
    'retries used up clear aiCameraRetrying');
  // Cleared when the cycle ends with a picture (the standby camera-open line).
  const open = serverJs.indexOf('if (events.open) {');
  assert.notEqual(open, -1, 'the standby camera-open handler exists');
  const openChunk = serverJs.slice(open, serverJs.indexOf('} else if (events.ready)', open));
  assert.match(openChunk, /aiCameraRetrying = false;/,
    'the camera open clears aiCameraRetrying');
  // Cleared with the timer by an explicit stop/force-kill/start.
  const cancel = serverJs.indexOf('function cancelPendingAutoRestart() {');
  assert.notEqual(cancel, -1, 'cancelPendingAutoRestart exists');
  const cancelChunk = serverJs.slice(cancel, serverJs.indexOf('if (aiCameraEndTimer)', cancel));
  assert.match(cancelChunk, /aiCameraRetrying = false;/,
    'a cancelled retry clears aiCameraRetrying');
  // Reported on /api/ai/process in the baseState every answer shape spreads.
  const route = serverJs.indexOf("app.get('/api/ai/process'");
  assert.notEqual(route, -1, 'the /api/ai/process route exists');
  const routeChunk = serverJs.slice(route, serverJs.indexOf('findPortPid(AI_PORT', route));
  assert.match(routeChunk, /cameraRetrying: aiCameraRetrying,/,
    'the process answer exposes cameraRetrying');
  // Defect D7 follow-up (W40): a retry own start (the timer oweStart call)
  // must not end the cycle it serves. Both retry timers pass isCameraRetry
  // and startAiProcess puts the truth back right after its entry cancel,
  // while the enrolment come-back and the reload keep the plain shape, so
  // their starts still clear the truth like any user start.
  const retryCalls = serverJs.split('startAiProcess(null, { oweStart: true, isCameraRetry: true })').length - 1;
  assert.equal(retryCalls, 2, 'both camera retry timers pass isCameraRetry to their start');
  const plainOweCalls = serverJs.split('startAiProcess(null, { oweStart: true })').length - 1;
  assert.equal(plainOweCalls, 2, 'the come-back and reload starts keep the plain shape that clears the truth');
  const startFn = serverJs.indexOf('async function startAiProcess(req, opts = {}) {');
  assert.notEqual(startFn, -1, 'startAiProcess exists');
  assert.match(serverJs.slice(startFn, startFn + 1200), /if \(opts\.isCameraRetry === true\) aiCameraRetrying = true;/,
    'the retry own start puts the cycle truth back after the entry cancel');
  // The exit path (the child died with a camera error) holds the same truth
  // as the standby branch: set when a retry is scheduled, cleared when the
  // retries are used up.
  const exitSched = serverJs.indexOf('[AI] camera gave no picture: trying again by itself');
  assert.notEqual(exitSched, -1, 'the exit-path retry log line exists');
  assert.match(serverJs.slice(exitSched, exitSched + 300), /aiCameraRetrying = true;/,
    'the exit-path retry scheduling sets aiCameraRetrying');
  const exitUsedUp = serverJs.indexOf('[AI] camera error, no auto-restart:');
  assert.notEqual(exitUsedUp, -1, 'the exit-path used-up log line exists');
  assert.match(serverJs.slice(exitUsedUp, exitUsedUp + 300), /aiCameraRetrying = false;/,
    'the exit-path used-up branch clears aiCameraRetrying');
  // W41 (the last part of D7): the opening truth begins when a standby start
  // is asked, not only at the first retry scheduling. Both camera ask sites
  // set it once the ask is accepted: the standby start branch (a start on a
  // live standby child) and the owed-start handler (the fresh spawn's
  // "[STANDBY] ready" line asks for the start it owes). A refused ask never
  // sets the truth: the branch throws above and the owed start reports
  // "The camera did not start by itself" instead.
  const standbyAsk = serverJs.indexOf('const answer = await startStandbyCamera();');
  assert.notEqual(standbyAsk, -1, 'the standby start branch asks the camera');
  assert.match(serverJs.slice(standbyAsk, standbyAsk + 1100), /aiCameraRetrying = true;/,
    'an accepted standby start sets the opening truth');
  const owedAsk = serverJs.indexOf('startStandbyCamera().then((answer) => {');
  assert.notEqual(owedAsk, -1, 'the owed-start handler asks the camera');
  assert.match(serverJs.slice(owedAsk, owedAsk + 700), /aiCameraRetrying = true;/,
    'an accepted owed camera start sets the opening truth');
});
