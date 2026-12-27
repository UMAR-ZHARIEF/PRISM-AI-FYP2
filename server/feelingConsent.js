/**
 * PRISM-AI: Feeling-reading consent gate (decision A2, 2026-11-24).
 *
 * The server stores a feeling reading (engagement_records) for a child only
 * when that child's latest consent is a yes given under the CURRENT consent
 * form version (plan .pi/plans/legal-emotion-disclosure.md, section 7 part 3).
 * Enrolment and attendance marking stay untouched: a yes under any version
 * still allows enrolment, and attendance never checks consent here.
 *
 * Exported surface:
 *   init(client)         : server.js injects its service-role Supabase client
 *                           once, right after building it (same pattern as
 *                           email-digest.js). No client at import time, no side
 *                           effects on require.
 *   getCurrentBiometricVersion(): the consent form version now in force, from
 *                           the existing DB function current_policy_version
 *                           (p_kind 'biometric'). Cached for 60s.
 *   getLatestConsent(studentId): the newest non-revoked biometric_consents
 *                           row for the student (granted + policy_version).
 *                           Cached per student for 60s; "no row" is cached too.
 *   allowsFeelingReadings(consent, currentVersion): the pure rule: true only
 *                           for an existing yes whose policy_version equals the
 *                           current version. No DB, no cache.
 *   feelingsAllowedFor(detections, { timeoutMs }): the student_uuid values of
 *                           one attendance payload whose consent allows feeling
 *                           readings now, for the live picture. Never throws,
 *                           bounded in time, leaves out anything unconfirmed.
 *   visibleStudentIds(studentIds): which of these students' STORED readings
 *                           staff may see: a different, wider rule than
 *                           storing (see the function). Never cached.
 *   resetCaches()        : tests only: drop both caches.
 *
 * Result shape: both cached lookups return { version } / { consent } on
 * success and { error } on failure. A database failure is RETURNED to the
 * caller, never thrown, so the engagement pipeline can fail closed (store
 * nothing for that tick) with one warning line instead of crashing the
 * fire-and-forget chain.
 *
 * Caching follows the app_settings cache style in server.js: results (and
 * failures) are held for 60 seconds and the timestamp is bumped even on
 * failure, so a database outage costs at most one query per student (plus
 * one version query) per minute instead of one per 10-second tick. A new or
 * changed consent answer therefore takes effect within about a minute.
 */

const CONSENT_CACHE_TTL_MS = 60 * 1000;

// Injected once by server.js; env-based re-creation here would duplicate that
// setup. Null client -> every lookup returns an error (gate stays closed).
let supabase = null;
function init(client) {
  supabase = client;
}

// Single-value cache for the current biometric consent form version.
// error carries the last failure so callers can distinguish "database down"
// from "lookup succeeded" even while the failed answer is being reused.
let versionCache = { value: null, error: null, fetchedAt: 0 };

// Per-student cache. Value shape: { consent, error, fetchedAt } where consent
// is { granted, policy_version } or null for "no non-revoked row" (cached on
// purpose so a never-asked parent costs one query per TTL, not one per tick).
const consentCache = new Map();

async function getCurrentBiometricVersion() {
  if (Date.now() - versionCache.fetchedAt < CONSENT_CACHE_TTL_MS) {
    return versionCache.error ? { error: versionCache.error } : { version: versionCache.value };
  }
  if (!supabase) {
    const error = 'feelingConsent: Supabase client not set (init was never called)';
    versionCache = { value: null, error, fetchedAt: Date.now() };
    return { error };
  }
  try {
    const { data, error } = await supabase.rpc('current_policy_version', { p_kind: 'biometric' });
    if (error) throw error;
    versionCache = { value: typeof data === 'string' ? data : null, error: null, fetchedAt: Date.now() };
    return { version: versionCache.value };
  } catch (e) {
    const error = `current_policy_version lookup failed: ${e.message}`;
    versionCache = { value: null, error, fetchedAt: Date.now() };
    return { error };
  }
}

async function getLatestConsent(studentId) {
  const cached = consentCache.get(studentId);
  if (cached && Date.now() - cached.fetchedAt < CONSENT_CACHE_TTL_MS) {
    return cached.error ? { error: cached.error } : { consent: cached.consent };
  }
  if (!supabase) {
    const error = 'feelingConsent: Supabase client not set (init was never called)';
    consentCache.set(studentId, { consent: null, error, fetchedAt: Date.now() });
    return { error };
  }
  try {
    // Same "latest non-revoked row wins" query as the two enrolment gates in
    // server.js, but also selecting policy_version, which the gates
    // deliberately ignore (enrolment stays valid on any version).
    const { data, error } = await supabase
      .from('biometric_consents')
      .select('granted, policy_version')
      .eq('student_id', studentId)
      .is('revoked_at', null)
      .order('created_at', { ascending: false })
      .limit(1);
    if (error) throw error;
    const row = Array.isArray(data) && data.length > 0 ? data[0] : null;
    const consent = row ? { granted: row.granted === true, policy_version: row.policy_version ?? null } : null;
    consentCache.set(studentId, { consent, error: null, fetchedAt: Date.now() });
    return { consent };
  } catch (e) {
    const error = `biometric_consents lookup failed for ${studentId}: ${e.message}`;
    consentCache.set(studentId, { consent: null, error, fetchedAt: Date.now() });
    return { error };
  }
}

// The rule in one pure function: a feeling reading may be stored only when a
// consent row exists, it is a yes, and that yes was given under the consent
// form version currently in force. Anything else (no answer yet, a no, a yes
// on an older form) withholds new readings. The strict string checks also
// keep a missing version on one side from matching a missing version on the
// other: an unknown form version never counts as agreement.
function allowsFeelingReadings(consent, currentVersion) {
  if (!consent || consent.granted !== true) return false;
  if (typeof currentVersion !== 'string' || currentVersion.length === 0) return false;
  if (typeof consent.policy_version !== 'string' || consent.policy_version.length === 0) return false;
  return consent.policy_version === currentVersion;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FEELINGS_ALLOWED_TIMEOUT_MS = 2000;

// Which student_uuid values in this payload may have a feeling shown on the
// live picture. The camera service matches the answer against what it sent, so
// ids are returned exactly as received; the lookup uses the trimmed lower-case
// form, which is students.id (a payload UUID is authoritative everywhere in
// server.js, never re-matched by name). Detections without a valid UUID are
// left out: they have no id to answer with. When the time limit passes, only
// the ids already confirmed are returned; late lookups still fill the caches.
async function feelingsAllowedFor(detections, { timeoutMs = FEELINGS_ALLOWED_TIMEOUT_MS } = {}) {
  let timer;
  try {
    const sentIds = new Map(); // id exactly as sent -> students.id
    for (const det of Array.isArray(detections) ? detections : []) {
      const sent = det?.student_uuid;
      if (typeof sent !== 'string') continue;
      const studentId = sent.trim().toLowerCase();
      if (UUID_RE.test(studentId)) sentIds.set(sent, studentId);
    }
    if (sentIds.size === 0) return [];

    const allowed = new Set(); // students.id values confirmed so far
    let failure = null;
    const versionLookup = getCurrentBiometricVersion();
    const lookups = [...new Set(sentIds.values())].map(async (studentId) => {
      const [version, consent] = await Promise.all([versionLookup, getLatestConsent(studentId)]);
      if (version.error || consent.error) {
        failure = version.error || consent.error;
      } else if (allowsFeelingReadings(consent.consent, version.version)) {
        allowed.add(studentId);
      }
    });
    const timeLimit = new Promise((resolve) => {
      timer = setTimeout(() => {
        failure = `no answer within ${timeoutMs} ms`;
        resolve();
      }, timeoutMs);
    });
    await Promise.race([Promise.all(lookups), timeLimit]);
    if (failure) {
      console.warn('[feelings] consent not confirmed for every child, feelings stay hidden for the rest:', failure);
    }
    return [...sentIds.keys()].filter((sent) => allowed.has(sentIds.get(sent)));
  } catch (e) {
    console.warn('[feelings] consent check failed, feelings stay hidden:', e?.message || e);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

const VISIBLE_IDS_PER_QUERY = 100; // keeps the .in() list inside a safe URL length
const VISIBLE_PAGE_SIZE = 1000; // Supabase returns at most 1000 rows per request

// Which of these students' stored feeling, engagement and risk data staff may
// see: those whose newest non-revoked consent row is a yes, on ANY form
// version. A parent who agreed to an older form has not withdrawn, so the old
// readings stay visible; storing new ones still needs the current version
// (allowsFeelingReadings). No row, or a no, hides the child. Nothing is
// deleted, so a new yes shows the old readings again. The database policies
// for direct reads follow the same rule: change both together.
//
// Returns { visible: Set of students.id } or { error }, never throws. Callers
// must treat an error as "show nothing". Not cached on purpose: a withdrawal
// has to hide the data on the very next load.
async function visibleStudentIds(studentIds) {
  const ids = [...new Set(studentIds)].filter(Boolean);
  if (ids.length === 0) return { visible: new Set() };
  if (!supabase) return { error: 'feelingConsent: Supabase client not set (init was never called)' };
  const newest = new Map(); // student_id -> granted of the newest non-revoked row
  const readChunk = async (chunk) => {
    for (let from = 0; ; from += VISIBLE_PAGE_SIZE) {
      // Newest first within each student, so the first row seen decides. Two
      // rows with the same time count as a no if either is one; id only makes
      // the order unique for paging.
      const { data, error } = await supabase
        .from('biometric_consents')
        .select('student_id, granted')
        .in('student_id', chunk)
        .is('revoked_at', null)
        .order('student_id')
        .order('created_at', { ascending: false })
        .order('granted', { ascending: true })
        .order('id')
        .range(from, from + VISIBLE_PAGE_SIZE - 1);
      if (error) throw error;
      if (!Array.isArray(data)) throw new Error('no rows returned');
      for (const row of data) {
        if (!newest.has(row.student_id)) newest.set(row.student_id, row.granted === true);
      }
      if (data.length < VISIBLE_PAGE_SIZE) return;
    }
  };
  try {
    const chunks = [];
    for (let i = 0; i < ids.length; i += VISIBLE_IDS_PER_QUERY) {
      chunks.push(ids.slice(i, i + VISIBLE_IDS_PER_QUERY));
    }
    await Promise.all(chunks.map(readChunk));
    return { visible: new Set(ids.filter((id) => newest.get(id) === true)) };
  } catch (e) {
    return { error: `biometric_consents visibility lookup failed: ${e?.message || e}` };
  }
}

// Tests only: drop both caches so a test always starts from the database.
function resetCaches() {
  versionCache = { value: null, error: null, fetchedAt: 0 };
  consentCache.clear();
}

module.exports = { init, getCurrentBiometricVersion, getLatestConsent, allowsFeelingReadings, feelingsAllowedFor, visibleStudentIds, resetCaches };
