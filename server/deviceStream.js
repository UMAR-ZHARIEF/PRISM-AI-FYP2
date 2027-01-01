// deviceStream.js: "This device's camera" (2026-12-28, package K2). When the
// camera line holds the literal 'browser', the recognition program cannot
// open a camera itself: the operator's browser sends this device's camera
// frames here, and this module re-serves them as a local multipart stream
// that the recognition program reads from
// http://127.0.0.1:<port>/device-stream. The server binds 127.0.0.1 only,
// so the stream never leaves this machine.
//
// Three layers (SPEC, "The receiver"):
//   createReceiver({...})  the pure session bookkeeping: the one live
//                          session, the one newest frame, the one reader
//                          slot and the silence rule. No io and no real
//                          timers unless the injectable ones are given, so
//                          node:test can pin the contract without a socket.
//   buildPart(jpegBuffer)  the exact multipart part bytes for one frame.
//   init({...})            the io layer: the http.Server on 127.0.0.1, the
//                          GET /device-stream route and the real timers.
//
// server.js (package K3) calls init once and then drives the module-level
// delegates: openSession, acceptFrame, endSession, state, ensureListening,
// streamUrl and close.
const http = require('http');
const crypto = require('crypto');

const DEFAULT_PORT = 5175;
const DEFAULT_SILENCE_MS = 15000;
const BOUNDARY = 'FRAME';
const STREAM_PATH = '/device-stream';
const WATCH_INTERVAL_MS = 1000; // the silence watch ticks every second
const PUMP_INTERVAL_MS = 100;   // how often a connected reader checks for a newer frame
const MAX_OUTSTANDING_TICKETS = 32;
const STREAM_BUSY_ERROR = "This device's camera stream already has a reader.";

// The exact bytes of one multipart part: the two header lines, a blank line,
// the JPEG bytes, one blank line. Content-Length counts bytes, not
// characters, so a high byte is one byte.
function buildPart(jpegBuffer) {
  const jpeg = Buffer.isBuffer(jpegBuffer) ? jpegBuffer : Buffer.from(jpegBuffer);
  return Buffer.concat([
    Buffer.from(`Content-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`),
    jpeg,
    Buffer.from('\r\n'),
  ]);
}

// The pure receiver. The methods are the SPEC contract minus the server:
// openSession, acceptFrame, state, endSession, newestFrame, plus the reader
// slot the io layer drives (claimReader, releaseReader, dropReaders), the
// listening flag the io layer wires (setListening), and the settable hooks
// (onSessionEnd, onReaderAdded, onReaderRemoved).
function createReceiver({ silenceMs = DEFAULT_SILENCE_MS, now = Date.now, setIntervalFn, clearIntervalFn } = {}) {
  let receiver = null;      // the object built below; the hooks are read off it live
  const readerSlot = new Set();
  const tickets = new Set(); // ids handed out by openSession that took no frame yet
  let liveId = null;         // the live session id; a session is live at its first accepted frame
  let frames = 0;            // accepted frames of the live session
  let lastFrame = null;      // { buffer, time, seq }: the newest JPEG, never more than one
  let frameSeq = 0;          // receiver-lifetime counter; the stream pump's freshness test
  let listening = false;     // wired by init(); the pure receiver never listens
  let watchTimer = null;     // the silence watch, armed only while a session is live

  function emitHook(name, arg) {
    const hook = receiver ? receiver[name] : null;
    if (typeof hook !== 'function') return;
    try { hook(arg); } catch (_) { /* a hook must never break the receiver */ }
  }

  // The silence rule: once the newest frame is silenceMs old (the same
  // staleness convention as enrollSessionState.js), the live session ends.
  // The watch ticks every second and runs only while a session is live: it
  // is armed by the first accepted frame and disarmed by every session end.
  function silenceTick() {
    if (liveId === null || !lastFrame) return;
    if (now() - lastFrame.time >= silenceMs) endLiveSession(true);
  }

  function ensureWatch() {
    if (watchTimer !== null || typeof setIntervalFn !== 'function') return;
    watchTimer = setIntervalFn(silenceTick, WATCH_INTERVAL_MS);
  }

  function stopWatch() {
    if (watchTimer === null) return;
    if (typeof clearIntervalFn === 'function') clearIntervalFn(watchTimer);
    watchTimer = null;
  }

  // Ends every held reader response (the session ended, or the server is
  // closing). The res objects belong to the io layer; end() is all we touch.
  function dropReaders() {
    const held = Array.from(readerSlot);
    readerSlot.clear();
    for (const res of held) {
      try { res.end(); } catch (_) { /* a gone reader is already done */ }
      emitHook('onReaderRemoved', res);
    }
  }

  // Clears the live session and, when notify is true, announces
  // onSessionEnd exactly once. Only the silence watch passes true: a manual
  // endSession is the caller's own decision, so it does not announce the
  // end it just made.
  function endLiveSession(notify) {
    if (liveId === null) return false;
    const id = liveId;
    liveId = null;
    frames = 0;
    lastFrame = null;
    tickets.clear();
    dropReaders();
    stopWatch();
    if (notify) emitHook('onSessionEnd', id);
    return true;
  }

  function openSession() {
    if (liveId !== null) return null;
    // Slot hygiene: tickets that never took a frame are dropped oldest
    // first, so a looping caller cannot grow this set without end.
    while (tickets.size >= MAX_OUTSTANDING_TICKETS) {
      tickets.delete(tickets.values().next().value);
    }
    const id = crypto.randomBytes(16).toString('base64url');
    tickets.add(id);
    return id;
  }

  function acceptFrame(sessionId, jpegBuffer) {
    if (typeof sessionId === 'string' && sessionId === liveId) {
      frames += 1;
      frameSeq += 1;
      lastFrame = { buffer: jpegBuffer, time: now(), seq: frameSeq };
      return { ok: true, frames };
    }
    const known = typeof sessionId === 'string' && tickets.has(sessionId);
    if (!known) return { ok: false, reason: 'session', frames };
    if (liveId !== null) return { ok: false, reason: 'busy', frames };
    liveId = sessionId;
    tickets.delete(sessionId);
    frames = 1;
    frameSeq += 1;
    lastFrame = { buffer: jpegBuffer, time: now(), seq: frameSeq };
    ensureWatch();
    return { ok: true, frames };
  }

  function endSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId !== liveId) return false;
    return endLiveSession(false);
  }

  function newestFrame() {
    if (!lastFrame) return null;
    return { buffer: lastFrame.buffer, time: lastFrame.time, seq: lastFrame.seq };
  }

  function state() {
    return {
      listening,
      live: liveId !== null,
      sessionId: liveId,
      frames,
      lastFrameAgoMs: lastFrame ? Math.max(0, now() - lastFrame.time) : null,
      readers: readerSlot.size,
    };
  }

  function claimReader(res) {
    if (readerSlot.size > 0) return false;
    readerSlot.add(res);
    emitHook('onReaderAdded', res);
    return true;
  }

  function releaseReader(res) {
    if (!readerSlot.delete(res)) return;
    emitHook('onReaderRemoved', res);
  }

  function setListening(value) {
    listening = value === true;
  }

  receiver = {
    openSession,
    acceptFrame,
    state,
    endSession,
    newestFrame,
    claimReader,
    releaseReader,
    dropReaders,
    setListening,
    onSessionEnd: null,
    onReaderAdded: null,
    onReaderRemoved: null,
  };
  return receiver;
}

// The one api server.js drives. init() replaces it, so a test can boot and
// close its own stream without touching any running server.
let singleton = null;

// The io layer. server.js calls init once; the module-level delegates below
// then drive this api (SPEC, "The back end glue"). The server binds
// 127.0.0.1 only, so the stream is local by construction.
function init({ port = DEFAULT_PORT, silenceMs = DEFAULT_SILENCE_MS, onSessionEnd } = {}) {
  const receiver = createReceiver({
    silenceMs,
    setIntervalFn: (fn, ms) => setInterval(fn, ms),
    clearIntervalFn: (timer) => clearInterval(timer),
  });
  if (typeof onSessionEnd === 'function') receiver.onSessionEnd = onSessionEnd;

  const server = http.createServer((req, res) => serveStream(req, res));
  let listenWait = null;
  let closed = false;

  server.on('error', () => {
    // A late socket error must not crash the process; a failed bind is
    // answered by the rejection in ensureListening, and the close event
    // rewires the listening flag.
  });
  server.on('close', () => receiver.setListening(false));

  // Idempotent: every call resolves when the server is listening, and a
  // failed bind clears itself so the next call can retry.
  function ensureListening() {
    if (closed) return Promise.reject(new Error('The device stream server is closed.'));
    if (server.listening) return Promise.resolve();
    if (listenWait === null) {
      listenWait = new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          receiver.setListening(true);
          resolve();
        });
      });
      listenWait.catch(() => { listenWait = null; }); // a failed bind may be retried
      listenWait.then(() => {}, () => {});            // and never crashes unawaited
    }
    return listenWait;
  }

  function streamUrl() {
    const address = server.address();
    const bound = address && typeof address === 'object' ? address.port : null;
    return `http://127.0.0.1:${bound || port}${STREAM_PATH}`;
  }

  function close() {
    closed = true;
    const live = receiver.state();
    if (live.live) receiver.endSession(live.sessionId);
    else receiver.dropReaders();
    if (!server.listening) return Promise.resolve();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    return new Promise((resolve) => {
      server.close(() => { receiver.setListening(false); resolve(); });
    });
  }

  function serveStream(req, res) {
    const path = String(req.url || '').split('?')[0];
    if (req.method !== 'GET' || path !== STREAM_PATH) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    // At most one reader: the recognition program is the one consumer, and
    // a second one gets 409.
    if (!receiver.claimReader(res)) {
      res.statusCode = 409;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: STREAM_BUSY_ERROR }));
      return;
    }
    // Headers at once: status and the multipart content type reach the wire
    // immediately (writeHead alone buffers until the first body write, which
    // a reader with no frame yet would wait for forever).
    res.writeHead(200, { 'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}` });
    res.flushHeaders();
    let writtenSeq = 0;
    const pump = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(pump);
        return;
      }
      // A reader with no frame yet waits here; afterwards only a newer frame
      // is written, each part delimited by the boundary line.
      const frame = receiver.newestFrame();
      if (!frame || frame.seq <= writtenSeq) return;
      writtenSeq = frame.seq;
      res.write(`--${BOUNDARY}\r\n`);
      res.write(buildPart(frame.buffer));
    }, PUMP_INTERVAL_MS);
    console.log(`[DEVICE-STREAM] reader connected (readers=${receiver.state ? receiver.state().readers : 'n/a'})`);
    res.on('close', () => {
      clearInterval(pump);
      receiver.releaseReader(res);
      console.log('[DEVICE-STREAM] reader connection closed');
    });
    res.on('error', (err) => {
      clearInterval(pump);
      receiver.releaseReader(res);
      console.log(`[DEVICE-STREAM] reader socket error: ${err && err.code ? err.code : err}`);
      try { res.destroy(); } catch (_) { /* already gone */ }
    });
  }

  const api = {
    ensureListening,
    streamUrl,
    close,
    openSession: receiver.openSession,
    acceptFrame: receiver.acceptFrame,
    endSession: receiver.endSession,
    state: receiver.state,
  };

  // Publish the api for the module-level delegates: server.js calls
  // deviceStream.openSession() and friends, which read this variable. A
  // second init never leaves two servers: a previous stream that still
  // listens is closed first, inside a try/catch (close() is a no-op for a
  // stream that is already closed).
  const previous = singleton;
  if (previous && typeof previous.state === 'function' && previous.state().listening) {
    try { previous.close(); } catch (_) { /* the old stream is already gone */ }
  }
  singleton = api;
  return api;
}

function delegate(name) {
  const api = singleton;
  if (!api) throw new Error(`deviceStream.${name} needs deviceStream.init(...) to run first.`);
  return api;
}

function ensureListening() { return delegate('ensureListening').ensureListening(); }
function streamUrl() { return delegate('streamUrl').streamUrl(); }
function openSession() { return delegate('openSession').openSession(); }
function acceptFrame(sessionId, jpegBuffer) { return delegate('acceptFrame').acceptFrame(sessionId, jpegBuffer); }
function endSession(sessionId) { return delegate('endSession').endSession(sessionId); }
function state() { return delegate('state').state(); }
function close() { return delegate('close').close(); }

module.exports = {
  init,
  createReceiver,
  buildPart,
  ensureListening,
  streamUrl,
  openSession,
  acceptFrame,
  endSession,
  state,
  close,
};
