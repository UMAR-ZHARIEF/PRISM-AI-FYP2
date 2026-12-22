// The enrolment stream's short-lived pass-key (2026-12-21): the enrolment
// card's <img> cannot send the Authorization header, so the ticket route
// signs a short HMAC ticket and the stream route verifies it. Same secret
// and algorithm as GET /api/camera-ticket (STREAM_TICKET_SECRET, HMAC-SHA256
// over an expiry), but the signed message names this stream's purpose, so a
// camera-stream ticket can never open the enrolment stream, or the other way
// round. Fails closed: an expired, tampered, or foreign ticket is refused.
const crypto = require('crypto');

// Same lifetime as the camera-stream pass-key: long enough for the img to
// mount (and one retry), short enough that a leaked URL expires on its own.
const TICKET_TTL_SECONDS = 120;

// The exact bytes the HMAC covers: the purpose prefix keeps the two
// streams' tickets non-interchangeable.
function ticketMessage(exp) {
  return `enroll-stream:${exp}`;
}

function signTicket(secret, exp) {
  return crypto.createHmac('sha256', secret).update(ticketMessage(exp)).digest('hex');
}

// True when exp+sig is a fresh ticket minted for this stream by `secret`.
// Anything malformed, expired, or signed for another purpose is false.
function verifyTicket(secret, exp, sig, nowSeconds = Math.floor(Date.now() / 1000)) {
  const expNum = Number(exp);
  if (!secret || !Number.isFinite(expNum) || typeof sig !== 'string' || !sig) return false;
  if (expNum < nowSeconds) return false;
  const expected = signTicket(secret, expNum);
  const given = Buffer.from(sig);
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, Buffer.from(expected));
}

module.exports = { TICKET_TTL_SECONDS, ticketMessage, signTicket, verifyTicket };
