// Unit tests for the device camera stream (server/deviceStream.js, package
// K2, 2026-12-28). The pure part (the session slot, the newest frame, the
// multipart part bytes, the silence rule) runs with no socket; the last test
// boots init() on port 0, checks the stream answers, and closes it. Run from
// server/ with: node --test deviceStream.test.cjs
const { test } = require('node:test');
const assert = require('node:assert');

const deviceStream = require('./deviceStream');
const {
  init, createReceiver, buildPart,
  ensureListening, streamUrl, openSession, acceptFrame, endSession, state, close,
} = deviceStream;

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]); // six JPEG-ish bytes

test('buildPart returns the exact multipart part bytes', () => {
  const part = buildPart(JPEG);
  const expected = Buffer.concat([
    Buffer.from(`Content-Type: image/jpeg\r\nContent-Length: ${JPEG.length}\r\n\r\n`),
    JPEG,
    Buffer.from('\r\n'),
  ]);
  assert.equal(Buffer.compare(part, expected), 0, 'the part bytes match the spec letter for letter');
  const headerEnd = part.indexOf('\r\n\r\n');
  assert.equal(part.slice(0, headerEnd).toString(), 'Content-Type: image/jpeg\r\nContent-Length: 6');
  // Content-Length counts bytes, not characters: a high byte is one byte.
  const raw = buildPart(Buffer.from([0x80, 0x81]));
  assert.ok(raw.toString('latin1').includes('Content-Length: 2\r\n\r\n'), 'two bytes are two bytes');
  // A string frame is coerced to the same bytes as its Buffer.
  assert.equal(Buffer.compare(buildPart('abc'), buildPart(Buffer.from('abc'))), 0);
});

test('openSession hands out distinct url-safe ids and null while a session is live', () => {
  const receiver = createReceiver();
  const first = receiver.openSession();
  const second = receiver.openSession(); // no frame yet, so no live session: a new id
  assert.equal(typeof first, 'string');
  assert.equal(typeof second, 'string');
  assert.notEqual(first, second, 'every call mints a fresh id');
  assert.match(first, /^[A-Za-z0-9_-]+$/, 'the id is url-safe');
  assert.match(second, /^[A-Za-z0-9_-]+$/, 'the id is url-safe');
  const taken = receiver.acceptFrame(first, JPEG);
  assert.equal(taken.ok, true);
  assert.equal(receiver.openSession(), null, 'null while a live session exists');
  receiver.endSession(first);
  assert.notEqual(receiver.openSession(), null, 'the slot is free again after the session ends');
});

test('acceptFrame accepts the live session and refuses unknown, ended and second sessions', () => {
  const receiver = createReceiver();
  assert.deepEqual(receiver.acceptFrame('ghost', JPEG), { ok: false, reason: 'session', frames: 0 },
    'an unknown session id is refused with reason session');
  const holder = receiver.openSession();
  const other = receiver.openSession(); // minted before the holder went live
  const first = receiver.acceptFrame(holder, JPEG);
  assert.deepEqual(first, { ok: true, frames: 1 });
  assert.equal(first.reason, undefined, 'an accepted frame carries no reason');
  assert.deepEqual(receiver.acceptFrame(holder, JPEG), { ok: true, frames: 2 },
    'the frame count grows with the live session');
  assert.deepEqual(receiver.acceptFrame(other, JPEG), { ok: false, reason: 'busy', frames: 2 },
    'a second session while another is live is refused with reason busy');
  assert.deepEqual(receiver.acceptFrame('ghost', JPEG), { ok: false, reason: 'session', frames: 2 });
  receiver.endSession(holder);
  assert.deepEqual(receiver.acceptFrame(holder, JPEG), { ok: false, reason: 'session', frames: 0 },
    'an ended session is refused with reason session');
});

test('state() reports the listening flag, the live session, the frame count, the frame age and the readers', () => {
  let nowMs = 5000;
  const receiver = createReceiver({ now: () => nowMs });
  assert.deepEqual(receiver.state(), { listening: false, live: false, sessionId: null, frames: 0, lastFrameAgoMs: null, readers: 0 });
  const id = receiver.openSession();
  assert.equal(receiver.state().live, false, 'a session is live only at its first accepted frame');
  receiver.acceptFrame(id, JPEG);
  assert.deepEqual(receiver.state(), { listening: false, live: true, sessionId: id, frames: 1, lastFrameAgoMs: 0, readers: 0 });
  nowMs = 8000;
  assert.equal(receiver.state().lastFrameAgoMs, 3000, 'the age is measured with the injected clock');
  // At most one reader: the slot is claimed once and freed once.
  const res = { ended: false, end() { this.ended = true; } };
  assert.equal(receiver.claimReader(res), true);
  assert.equal(receiver.state().readers, 1);
  assert.equal(receiver.claimReader({ ended: false, end() {} }), false, 'a second reader is refused');
  assert.equal(receiver.state().readers, 1);
  receiver.releaseReader(res);
  assert.equal(receiver.state().readers, 0);
  // endSession clears the session and ends the held reader response.
  const held = { ended: false, end() { this.ended = true; } };
  receiver.claimReader(held);
  receiver.endSession(id);
  assert.equal(held.ended, true, 'endSession ends the readers responses');
  assert.deepEqual(receiver.state(), { listening: false, live: false, sessionId: null, frames: 0, lastFrameAgoMs: null, readers: 0 });
  receiver.endSession('no-such-session');
  assert.equal(receiver.state().live, false, 'ending an unknown session changes nothing');
});

test('the silence watch ends a silent live session once, with injected timers', () => {
  let nowMs = 0;
  const alarms = [];
  const setIntervalFn = (fn, ms) => { const handle = { fn, ms }; alarms.push(handle); return handle; };
  const clearIntervalFn = (handle) => { const at = alarms.indexOf(handle); if (at !== -1) alarms.splice(at, 1); };
  const receiver = createReceiver({ silenceMs: 15000, now: () => nowMs, setIntervalFn, clearIntervalFn });
  const ended = [];
  receiver.onSessionEnd = (sessionId) => ended.push(sessionId);

  const id = receiver.openSession();
  assert.equal(alarms.length, 0, 'the watch runs only when a live session exists');
  receiver.acceptFrame(id, JPEG);
  assert.equal(alarms.length, 1, 'the watch starts at the first accepted frame');
  assert.equal(alarms[0].ms, 1000, 'the watch ticks every second');
  const watchFn = alarms[0].fn;
  receiver.acceptFrame(id, JPEG);
  assert.equal(alarms.length, 1, 'the watch is armed exactly once while the session stays live');

  nowMs = 14000; // 14 s of silence: still inside the limit
  watchFn();
  assert.equal(receiver.state().live, true, 'a session inside the silence limit stays live');
  assert.deepEqual(ended, []);

  nowMs = 14000 + 200; // a new frame resets the clock: the newest frame is what counts
  receiver.acceptFrame(id, JPEG);
  nowMs = 14000 + 200 + 14000; // 14 s after the newest frame: still inside
  watchFn();
  assert.equal(receiver.state().live, true, 'only the newest frame drives the silence rule');

  nowMs = 14000 + 200 + 14000 + 15001; // past silenceMs after the newest frame
  watchFn();
  assert.deepEqual(ended, [id], 'onSessionEnd is called exactly once with the session id');
  assert.deepEqual(receiver.state(), { listening: false, live: false, sessionId: null, frames: 0, lastFrameAgoMs: null, readers: 0 },
    'the session slot is cleared');
  assert.deepEqual(receiver.acceptFrame(id, JPEG), { ok: false, reason: 'session', frames: 0 },
    'a late frame is refused');
  assert.equal(alarms.length, 0, 'the watch stops when the session ends');
  watchFn();
  assert.deepEqual(ended, [id], 'a second tick ends nothing and calls the hook no more');

  const next = receiver.openSession();
  receiver.acceptFrame(next, JPEG);
  assert.equal(alarms.length, 1, 'the watch restarts for the next live session');
  assert.deepEqual(ended, [id], 'the first session is still the only one announced');
});

test('the module exports the init shape server.js builds on', () => {
  assert.equal(typeof init, 'function');
  assert.equal(typeof createReceiver, 'function');
  assert.equal(typeof buildPart, 'function');
  // The delegates SPEC K3's glue calls on the module (deviceStream.ensureListening()).
  for (const name of ['ensureListening', 'streamUrl', 'openSession', 'acceptFrame', 'endSession', 'state', 'close']) {
    assert.equal(typeof deviceStream[name], 'function', `deviceStream.${name} is a function`);
  }
  assert.throws(() => state(), /needs deviceStream\.init/, 'the delegates refuse to run before init');
});

test('init serves the stream on 127.0.0.1 with one reader and closes cleanly', { timeout: 20000 }, async () => {
  const api = init({ port: 0, silenceMs: 15000 });
  let body = null;
  try {
    await api.ensureListening();
    assert.equal(api.state().listening, true);
    assert.match(api.streamUrl(), /^http:\/\/127\.0\.0\.1:\d+\/device-stream$/, 'the stream url names the bound port');

    const first = await fetch(api.streamUrl());
    assert.equal(first.status, 200, 'the first reader gets the stream');
    assert.match(first.headers.get('content-type') || '', /multipart\/x-mixed-replace;\s*boundary=FRAME/);
    assert.equal(api.state().readers, 1, 'the stream reader holds the one slot');

    const second = await fetch(api.streamUrl());
    assert.equal(second.status, 409, 'a second reader is refused');
    assert.ok((await second.json()).error, 'the refusal carries an error sentence');

    // One frame flows through the socket in the exact multipart framing.
    const id = api.openSession();
    const frame = Buffer.from([0xff, 0xd8, 0x41, 0x42]);
    assert.deepEqual(api.acceptFrame(id, frame), { ok: true, frames: 1 });
    body = first.body.getReader();
    const want = 'Content-Length: 4\r\n\r\n';
    let acc = Buffer.alloc(0);
    for (;;) {
      const latinNow = acc.toString('latin1');
      const at = latinNow.indexOf(want);
      if (at !== -1 && acc.length >= at + want.length + frame.length + 2) break;
      const next = await body.read();
      if (next.done) break;
      acc = Buffer.concat([acc, Buffer.from(next.value)]);
    }
    const latin = acc.toString('latin1');
    const headerEnd = latin.indexOf('\r\n\r\n');
    assert.notEqual(headerEnd, -1, 'the part headers arrived');
    assert.equal(latin.slice(0, headerEnd), '--FRAME\r\nContent-Type: image/jpeg\r\nContent-Length: 4',
      'the part is delimited by the FRAME boundary and carries the exact headers');
    assert.deepEqual(Array.from(acc.subarray(headerEnd + 4)), [0xff, 0xd8, 0x41, 0x42, 0x0d, 0x0a],
      'the JPEG bytes and the trailing blank line follow the headers');
  } finally {
    // A failed assertion must still shut this test's own server down.
    if (body) { try { await body.cancel(); } catch (_) { /* already gone */ } }
    await api.close();
  }
  assert.equal(api.state().listening, false, 'close() shuts the server down');
  assert.equal(api.state().readers, 0, 'the reader slot is free after close');
});

test('the module-level delegates drive init() exactly the way server.js does', { timeout: 20000 }, async () => {
  const ds = require('./deviceStream');
  const api = ds.init({ port: 0, silenceMs: 15000 });
  try {
    // Every call below goes through the module-level delegate, the path
    // server.js uses (deviceStream.openSession() and friends). Before the
    // singleton fix each one threw "needs deviceStream.init(...) to run
    // first" even though init had run.
    await ds.ensureListening();
    assert.equal(ds.state().listening, true, 'the delegate state() sees the listening server');
    assert.match(ds.streamUrl(), /^http:\/\/127\.0\.0\.1:\d+\/device-stream$/, 'the delegate streamUrl() names the stream');

    const id = ds.openSession();
    assert.equal(typeof id, 'string', 'the delegate openSession() mints an id');
    assert.deepEqual(ds.acceptFrame(id, JPEG), { ok: true, frames: 1 }, 'the delegate acceptFrame() takes the frame');
    const live = ds.state();
    assert.equal(live.live, true, 'the delegate state() reports the live session');
    assert.equal(live.sessionId, id, 'the delegate state() carries the session id');
    assert.equal(live.frames, 1, 'the delegate state() counts the frame');
    assert.equal(ds.endSession(id), true, 'the delegate endSession() ends the session');
    assert.equal(ds.state().live, false, 'the session is over');
    assert.deepEqual(api.state(), ds.state(), 'the api object and the delegates share one state');
  } finally {
    await ds.close();
  }
  assert.equal(ds.state().listening, false, 'the delegate close() shuts the server down');
});
