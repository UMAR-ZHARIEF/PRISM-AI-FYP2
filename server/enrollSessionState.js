// Pure staleness rule for browser-enrollment sessions (the EnrollmentCamera
// flow). Kept in its own CommonJS module so node:test can exercise it
// without booting server.js.
//
// A session is stale when it has been idle for ENROLL_SESSION_IDLE_MS (5
// minutes): the helper is spawned with --idle-timeout 300, so the server
// drops its bookkeeping at the same pace even when the helper never
// answers. Dead helpers are handled where they already are (the frame and
// complete routes), so this rule is about time only.
const ENROLL_SESSION_IDLE_MS = 300000;

function isEnrollSessionStale(session, now, idleMs = ENROLL_SESSION_IDLE_MS) {
  if (!session) return false;
  const last = Date.parse(session.lastActivityAt || session.startedAt || '');
  if (Number.isNaN(last)) return false; // unparseable clock: never kill on bad data
  return now - last >= idleMs;
}

// A classroom capture script prints one progress line per loop (about every
// 0.7 s). Its silence means a stuck camera read: no first line this long
// after the script started, or no new line this long after the first one.
const ENROLL_CAPTURE_FIRST_LINE_MS = 45000;
const ENROLL_CAPTURE_SILENCE_MS = 20000;

// The error text for a silent classroom capture, or null while it is
// healthy (no capture script, the script already gone, or inside its limits).
function captureSilenceError(session, now, limits = {}) {
  if (!session || !session.captureChild || session.captureChild.exitCode !== null) return null;
  const firstLineMs = limits.firstLineMs ?? ENROLL_CAPTURE_FIRST_LINE_MS;
  const silenceMs = limits.silenceMs ?? ENROLL_CAPTURE_SILENCE_MS;
  if (session.lastProgressAt) {
    return now - session.lastProgressAt >= silenceMs
      ? 'The classroom camera stopped delivering pictures'
      : null;
  }
  if (!session.captureStartedAt) return null;
  return now - session.captureStartedAt >= firstLineMs
    ? `The classroom camera gave no picture within ${Math.round(firstLineMs / 1000)} seconds`
    : null;
}

module.exports = {
  ENROLL_SESSION_IDLE_MS,
  isEnrollSessionStale,
  ENROLL_CAPTURE_FIRST_LINE_MS,
  ENROLL_CAPTURE_SILENCE_MS,
  captureSilenceError,
};
