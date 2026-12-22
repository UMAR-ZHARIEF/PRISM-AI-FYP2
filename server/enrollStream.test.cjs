// Unit tests for the enrolment stream's pass-key (server/enrollStream.js).
// The card's <img> cannot send an Authorization header, so the ticket route
// signs a short HMAC ticket and the stream route verifies it. Run from
// server/ with: node --test enrollStream.test.cjs
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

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
