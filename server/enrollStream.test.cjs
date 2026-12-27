// Unit tests for the enrolment stream's pass-key (server/enrollStream.js).
// The card's <img> cannot send an Authorization header, so the ticket route
// signs a short HMAC ticket and the stream route verifies it. Run from
// server/ with: node --test enrollStream.test.cjs
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { TICKET_TTL_SECONDS, ticketMessage, signTicket, verifyTicket } = require('./enrollStream');

test('a signed ticket verifies before it expires', () => {
  const secret = 'test-secret';
  const now = 1700000000;
  const exp = now + TICKET_TTL_SECONDS;
  assert.equal(verifyTicket(secret, exp, signTicket(secret, exp), now), true);
});

test('an expired ticket is refused', () => {
  const secret = 'test-secret';
  const now = 1700000000;
  const exp = now - 1; // one second in the past
  assert.equal(verifyTicket(secret, exp, signTicket(secret, exp), now), false);
});

test('a tampered signature is refused', () => {
  const secret = 'test-secret';
  const now = 1700000000;
  const exp = now + TICKET_TTL_SECONDS;
  const sig = signTicket(secret, exp);
  const flipped = (sig[0] === '0' ? '1' : '0') + sig.slice(1);
  assert.equal(verifyTicket(secret, exp, flipped, now), false);
});

test('a ticket signed with another secret is refused', () => {
  const now = 1700000000;
  const exp = now + TICKET_TTL_SECONDS;
  assert.equal(verifyTicket('right-secret', exp, signTicket('wrong-secret', exp), now), false);
});

test('a camera-stream ticket (plain exp message) does not open this stream', () => {
  // GET /api/camera-ticket signs exp=<n>; this stream signs
  // enroll-stream:<n>. The same secret and expiry must not interchange.
  const secret = 'shared-secret';
  const now = 1700000000;
  const exp = now + TICKET_TTL_SECONDS;
  const cameraSig = crypto.createHmac('sha256', secret).update(`exp=${exp}`).digest('hex');
  assert.notEqual(ticketMessage(exp), `exp=${exp}`);
  assert.equal(verifyTicket(secret, exp, cameraSig, now), false);
});

test('malformed input fails closed (no throw)', () => {
  const secret = 'test-secret';
  const now = 1700000000;
  const exp = now + TICKET_TTL_SECONDS;
  const sig = signTicket(secret, exp);
  assert.equal(verifyTicket('', exp, sig, now), false);       // no secret
  assert.equal(verifyTicket(secret, 'abc', sig, now), false); // exp not a number
  assert.equal(verifyTicket(secret, exp, '', now), false);    // empty sig
  assert.equal(verifyTicket(secret, exp, undefined, now), false);
  assert.equal(verifyTicket(secret, exp, sig.slice(0, 20), now), false); // short sig
});

// The ticket route's role gate (decision 2026-12-27: enrolment is an
// administrator feature only). The ticket is the only key to the enrolment
// stream (an <img> cannot send an Authorization header, so the stream route
// itself is gated by this signed ticket), so the ticket route must refuse a
// teacher and admit an administrator. server.js has no module.exports, so
// this pins the route source text (the cameraSource.test.cjs pattern):
// requireAdmin admits an administrator and answers a teacher 403 { error:
// 'Admin only' }, the same role-refusal shape as the other enrolment routes.
test('the enrolment ticket route is administrator-only (a teacher is refused)', () => {
  const serverJs = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const at = serverJs.indexOf("app.get('/api/ai/enroll/ticket'");
  assert.notEqual(at, -1, 'the enrolment ticket route exists in server.js');
  const chunk = serverJs.slice(at, serverJs.indexOf('});', at));
  assert.match(chunk, /app\.get\('\/api\/ai\/enroll\/ticket', requireAdmin, \(req, res\) => \{/,
    'the ticket route is registered with requireAdmin (administrator only)');
  assert.doesNotMatch(chunk, /requireAdminOrTeacher/,
    'the ticket route no longer allows a teacher');
  // Every enrolment-flow route is administrator-only now. The stream route
  // has no role middleware on purpose: it is reached only through a signed
  // ticket, and only an administrator can get one now.
  const enrolFlow = serverJs.match(/^app\.(get|post|put|delete)\('\/api\/ai\/enroll(?!ed)[^']*', (\w+),/gm) || [];
  assert.equal(enrolFlow.length, 7, 'seven enrolment-flow routes are registered');
  for (const line of enrolFlow) {
    assert.match(line, /, requireAdmin,/, `an enrolment route is administrator-only: ${line}`);
    assert.doesNotMatch(line, /requireAdminOrTeacher/, `no enrolment route allows a teacher: ${line}`);
  }
  // requireAdminOrTeacher stays only on POST /api/ai/restart (AI restart is
  // not enrolment): no other route registration keeps it.
  const teacherAllowed = serverJs.match(/^app\.(get|post|put|delete)\('[^']*', requireAdminOrTeacher,/gm) || [];
  assert.deepEqual(teacherAllowed, ["app.post('/api/ai/restart', requireAdminOrTeacher,"],
    'only the AI restart route still allows a teacher');
});

// The stream route keeps its ticket gate: it must verify the signature and
// must never grow a role middleware (an <img> cannot send one), so the
// teacher refusal happens at the ticket route above.
test('the enrolment stream route stays ticket-gated with no role middleware', () => {
  const serverJs = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const at = serverJs.indexOf("app.get('/api/ai/enroll/stream'");
  assert.notEqual(at, -1, 'the enrolment stream route exists in server.js');
  const chunk = serverJs.slice(at, at + 800);
  assert.match(chunk, /enrollStream\.verifyTicket\(secret, req\.query\.exp, String\(req\.query\.sig \|\| ''\)\)/,
    'the stream verifies the signed ticket');
  assert.doesNotMatch(chunk, /requireAdmin|requireTeacher|requireAdminOrTeacher|requireStaff/,
    'the stream carries no role middleware (an img cannot send a header)');
});
