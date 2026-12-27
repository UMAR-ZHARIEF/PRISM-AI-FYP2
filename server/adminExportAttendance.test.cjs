const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The admin attendance export (GET /api/admin/export/attendance.csv): the
// administrator's whole-term download, so the range has no row cap and the
// route must stay administrator-only with the same invalid-date answer as
// the engagement export. server.js has no module.exports, so this pins the
// route source text (the cameraSource.test.cjs pattern). The chunk runs from
// the route registration to the comment of the next export route, so the
// assertions also prove the route sits beside the other exports.
function attendanceRouteChunk() {
  const serverJs = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const at = serverJs.indexOf("app.get('/api/admin/export/attendance.csv'");
  assert.notEqual(at, -1, 'the attendance export route exists in server.js');
  const end = serverJs.indexOf('// GET /api/admin/export/faces', at);
  assert.notEqual(end, -1, 'the faces export follows it (the route sits beside the others)');
  return serverJs.slice(at, end);
}

test('the attendance export route is administrator-only', () => {
  const chunk = attendanceRouteChunk();
  assert.match(chunk,
    /app\.get\('\/api\/admin\/export\/attendance\.csv', requireAdmin, (?:async )?\(req, res\) => \{/,
    'the route is registered with requireAdmin (administrator only)');
  assert.doesNotMatch(chunk, /requireAdminOrTeacher|requireStaff|requireTeacher/,
    'no teacher or generic staff gate on the export');
});

test('an invalid date is refused with the same plain sentence as the engagement export', () => {
  const chunk = attendanceRouteChunk();
  assert.match(chunk, /isValidDateStr\(from\)/, 'from is validated when present');
  assert.match(chunk, /isValidDateStr\(to\)/, 'to is validated when present');
  assert.match(chunk, /status\(400\)\.json\(\{ error: 'from and to must be YYYY-MM-DD dates' \}\)/,
    'the invalid-date answer is one plain sentence');
});

test('an inverted range (From after To) is refused with one plain sentence', () => {
  const chunk = attendanceRouteChunk();
  assert.match(chunk, /if \(from && to && from > to\) \{/, 'both dates must be given for the order check');
  assert.match(chunk, /status\(400\)\.json\(\{ error: 'The from date must be on or before the to date\.' \}\)/,
    'the inverted-range answer is one plain sentence');
});

test('empty dates default to the last 30 days up to today', () => {
  const chunk = attendanceRouteChunk();
  assert.match(chunk, /if \(!to\) to = localDateStr\(now\);/,
    'a missing To defaults to today (a local date)');
  assert.match(chunk, /now\.getDate\(\) - 30/,
    'a missing From defaults to 30 days back (local date parts, no UTC round-trip)');
});

test('the range has no row cap and the marker falls back to camera', () => {
  const chunk = attendanceRouteChunk();
  assert.match(chunk, /selectAllRows/, 'the range is fetched with selectAllRows (no row cap)');
  assert.doesNotMatch(chunk, /slice\(0,/, 'no row cap is applied to the rows');
  assert.match(chunk, /marker:profiles\(full_name\)/,
    'the marker name comes through the profiles link (marked_by)');
  assert.match(chunk, /r\.marker\?\.full_name\s*\|\| \(\(r\.notes \?\? ''\)\.startsWith\(attendanceNotices\.AUTO_ABSENT_NOTE_PREFIX\) \? 'automatic' : 'camera'\)/,
    'a record with no marker exports as camera, or automatic when the notes start the auto prefix');
  assert.match(chunk, /csvBody\(/, 'the body goes through the shared BOM/CRLF CSV helper');
});

test('an automatic absent row (no marker, auto prefix notes) exports as automatic', () => {
  const chunk = attendanceRouteChunk();
  assert.match(chunk, /attendanceNotices\.AUTO_ABSENT_NOTE_PREFIX/,
    'the auto prefix comes from the notices module (one source of truth)');
  assert.match(chunk, /\? 'automatic' : 'camera'/,
    'notes starting with the auto prefix export as automatic; other no-marker rows stay camera');
});
