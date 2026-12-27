/**
 * PRISM-AI - Attendance notices to parents (late arrivals + absences)
 *
 * Exported entry point: runNotices({ now, settings }) - called by the 60s
 * scheduler in server/server.js (in-process timer, package C wiring). The
 * module replaces the daily absence email digest (email-digest.js), which
 * was removed on the user's order of 2026-12-27: instead of one late
 * morning summary, the parents now get the bell notification and the email
 * TOGETHER at the moment the mark happens.
 *
 * What one run does, in order:
 *   1. Auto-absent: when the ABSENCES switch is on, its time is valid and
 *      reached, every pupil with NO attendance row today, in a class that
 *      already has at least one attendance row today, gets an automatic
 *      absent row (unique on student_id,date, so the write is idempotent on
 *      every tick). The row has status 'absent', arrival_time null,
 *      marked_by null and notes starting with AUTO_ABSENT_NOTE_PREFIX; the
 *      camera rows carry notes starting with 'AI detection', which is how
 *      the two are told apart everywhere else.
 *   2. Late + absent notices: when a switch is on, its time valid and
 *      reached, every today row of that kind gets the notice: parents AND
 *      the homeroom teacher get the bell, each parent gets one email. The
 *      absent notices run after the auto-absent step, so pupils the module
 *      just marked absent are noticed in the same tick. A mark made after
 *      the scheduled time lands on the next 60s tick.
 *   3. Corrections: a notice that went out (bell_sent true, corrected_at
 *      null) whose student's CURRENT status today is no longer the notice's
 *      kind (present now, the other kind, or the row deleted) triggers a
 *      corrected bell + corrected email, and the notice row keeps
 *      corrected_at so a correction is sent exactly once. A teacher's later
 *      correction therefore wins within a minute. A notice that never went
 *      out (bell_sent false) is only marked corrected_at: the parent was
 *      never told anything, so a 'corrected' email would confuse them.
 *   4. Weekends and holidays are NOT skipped here (user decision): only
 *      classes that already have marks today are touched, so an empty day
 *      costs a couple of reads and sends nothing.
 *
 * Idempotence: the unique constraint on attendance_notices
 * (student_id, date, kind, parent_id) plus an in-memory check make every
 * notice fire once per parent per day, even across server restarts. Bell
 * rows for late, absent and corrected notices insert plainly (no dedupe
 * guard): the attendance_notices row is their once-only memory, and the
 * old every-bell guard (same type + title created today, reused from the
 * camera fanout in server.js) would wrongly suppress a second genuine bell
 * the same day (proven: a second correction of the same pupil rang
 * nothing). The guard (fail open on lookup errors) runs only for the bell
 * of a pupil with no parent links at all, where attendance_notices cannot
 * anchor a row because parent_id is NOT NULL: that homeroom bell must not
 * re-fire on every tick.
 *
 * Parent emails live ONLY in auth.users (profiles has no email column), so
 * they are resolved through the same paged supabase.auth.admin.listUsers
 * id->email map as email-digest.js and /api/admin/users/list. A parent
 * without an email gets the bell only and email_state 'none'.
 * PRIVACY HARD RULE: the selects pull only attendance identity data (name,
 * year, class, parent links), never engagement, risk or teacher-note data.
 *
 * Sending: nodemailer + Gmail SMTP (GMAIL_APP_PASSWORD) or Brevo HTTPS
 * (BREVO_API_KEY), the same transports email-digest.js used (moved here,
 * not rewritten). With neither key set the module runs in DRY mode: every
 * composed email is logged in full under the [notices] prefix and nothing
 * leaves the machine. Bell rows are database rows and are written in every
 * mode.
 *
 * Failure handling mirrors email-digest.js: every phase is guarded in its
 * own try/catch, per-email failures are logged and never crash the server,
 * and nothing here ever throws to the caller. Failures come back inside the
 * returned object (error) so the scheduler can log them and the next tick
 * simply retries: every step is idempotent.
 */

// Client is injected once by server.js (init) right after it builds the
// service-role Supabase client; env-based re-creation here would duplicate
// that setup. Null client -> every run returns a guarded error result.
let supabase = null;
function init(client) {
  supabase = client;
}

const GMAIL_USER = 'forprojectdump@gmail.com';
const GMAIL_FROM = `PRISM-AI School Attendance System <${GMAIL_USER}>`;
const BREVO_SENDER = process.env.BREVO_SENDER_EMAIL || GMAIL_USER;

// Notes prefix of an auto-absent row. The camera rows start with
// 'AI detection' (see the POST /api/attendance fanout in server.js); this
// prefix is the other half of the pair, and the pages read it to show the
// 'marked absent automatically' line (package E).
const AUTO_ABSENT_NOTE_PREFIX = 'Automatically marked absent';

// YYYY-MM-DD in LOCAL time, same logic as localDateStr() in server.js and
// email-digest.js (toISOString would give the UTC date, wrong before 8 AM
// MYT).
function localDateStr(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// parseTime('07:30') -> { h: 7, m: 30 }, anything else -> null. The time is
// typed by the administrator in System Settings, so nothing is fixed in
// code: an unparsable or out-of-range value just means "never reached".
function parseTime(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return { h, m: min };
}

// timeReached('HH:MM', now): true when the local wall clock is at or after
// the given time. An invalid time is never reached (false), so a switch
// that is on with a broken time silently (well, with one warning line)
// sends nothing instead of throwing.
function timeReached(hhmm, now) {
  const t = parseTime(hhmm);
  if (!t) return false;
  const d = now || new Date();
  const minutes = d.getHours() * 60 + d.getMinutes();
  return minutes >= t.h * 60 + t.m;
}

// Arrival times are stored as 'HH:MM:SS' by the camera path (and possibly
// 'HH:MM' by hand): keep the leading HH:MM for the bell/email text, null
// when the row has no usable time.
function formatHHMM(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^(\d{1,2}:\d{2})/);
  return m ? m[1] : null;
}

// Fresh read of the four notice columns from the single app_settings row
// (migration 0027). Nulls read as off/empty: an added-but-unset column must
// not look like a switch someone turned on.
async function readSettings() {
  const { data, error } = await supabase
    .from('app_settings')
    .select('late_notice_enabled, late_notice_time, absent_notice_enabled, absent_notice_time')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw new Error(`settings read failed: ${error.message}`);
  return {
    late_notice_enabled: data?.late_notice_enabled === true,
    late_notice_time: typeof data?.late_notice_time === 'string' ? data.late_notice_time : '',
    absent_notice_enabled: data?.absent_notice_enabled === true,
    absent_notice_time: typeof data?.absent_notice_time === 'string' ? data.absent_notice_time : '',
  };
}

// Paged auth.users -> id->email map, byte-for-byte the pattern of
// email-digest.js and /api/admin/users/list.
async function loadParentEmailMap() {
  const emailById = new Map();
  const perPage = 1000;
  let page = 1;
  while (true) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage });
    if (error) throw new Error(`auth.admin.listUsers failed: ${error.message}`);
    for (const u of data.users) emailById.set(u.id, u.email);
    if (data.users.length < perPage) break;
    page += 1;
    if (page > 50) break; // safety: 50,000 users max (same cap as the list endpoint)
  }
  return emailById;
}

// Send-mode detection, the exact rule of email-digest.js: no key at all is
// dry (log everything, send nothing), Brevo's key wins over Gmail SMTP.
function buildSender() {
  const dry = !process.env.GMAIL_APP_PASSWORD && !process.env.BREVO_API_KEY;
  const mode = dry ? 'dry' : process.env.BREVO_API_KEY ? 'brevo' : 'smtp';
  // Gmail SMTP path: lazy require, so a password-less install never loads
  // nodemailer (same as email-digest.js). One transporter per run.
  const transporter = mode === 'smtp'
    ? require('nodemailer').createTransport({
        service: 'gmail',
        auth: { user: GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD },
      })
    : null;
  return { dry, mode, transporter };
}

// Send one composed email with the run's transport. Dry mode logs the whole
// email under the [notices] prefix; the two real transports keep the same
// per-email result shape and log lines as email-digest.js. Never throws.
async function sendOneEmail(m, sender) {
  if (sender.dry) {
    console.log(`[notices] DRY email → ${m.to} (parent ${m.parentId})\n[notices] DRY subject: ${m.subject}\n[notices] DRY body:\n${m.body}`);
    return { ok: true, dry: true };
  }
  if (sender.mode === 'brevo') {
    // Brevo HTTPS API path: one POST per email.
    try {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': process.env.BREVO_API_KEY,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          sender: { name: 'PRISM-AI School Attendance System', email: BREVO_SENDER },
          to: [{ email: m.to }],
          subject: m.subject,
          textContent: m.body,
        }),
      });
      if (!res.ok) throw new Error(`Brevo HTTP ${res.status}`);
      console.log(`[notices] sent to ${m.to}`);
      return { ok: true };
    } catch (e) {
      console.warn(`[notices] send FAILED to ${m.to}:`, e.message);
      return { ok: false, error: e.message };
    }
  }
  // Gmail SMTP path.
  try {
    await sender.transporter.sendMail({ from: GMAIL_FROM, to: m.to, subject: m.subject, text: m.body });
    console.log(`[notices] sent to ${m.to}`);
    return { ok: true };
  } catch (e) {
    console.warn(`[notices] send FAILED to ${m.to}:`, e.message);
    return { ok: false, error: e.message };
  }
}

// Bell rows (notifications): { recipient_id, scope 'user', type 'attendance',
// title, body }, one row per recipient, parents and the homeroom teacher.
// dedupe (default false) decides whether the once-per-day guard runs. With
// dedupe false the rows insert plainly: for late, absent and corrected
// bells the attendance_notices row is the once-only memory, and the guard
// would wrongly suppress a second genuine bell the same day. With dedupe
// true the camera fanout's guard (server.js) stays: recipients who already
// have an identical row (same type + title) created today are skipped, and
// a lookup failure fails OPEN (a rare duplicate is the lesser failure). It
// is passed true ONLY for the bell of a pupil with no parent links at all,
// whose homeroom bell has no attendance_notices row to anchor it
// (parent_id is NOT NULL). Plain insert, never chained with .select(): a
// representation return re-reads the row under notifications_select_for_me
// and can surface a misleading RLS error for staff-context inserts (see the
// camera fanout comment in server.js). Returns the number of rows actually
// inserted.
async function insertBellRows(ctx, recipients, title, body, dedupe = false) {
  const ids = [...new Set(recipients)].filter(Boolean);
  if (ids.length === 0) return 0;
  let rows = ids.map((rid) => ({
    recipient_id: rid,
    scope: 'user',
    type: 'attendance',
    title,
    body,
  }));
  if (dedupe) {
    try {
      const { data: existing, error } = await supabase
        .from('notifications')
        .select('recipient_id')
        .in('recipient_id', ids)
        .eq('type', 'attendance')
        .eq('title', title)
        .gte('created_at', ctx.dayStartIso);
      if (error) {
        console.warn('[notices] bell dedupe lookup failed, inserting anyway:', error.message);
      } else if (existing && existing.length > 0) {
        const already = new Set(existing.map((r) => r.recipient_id));
        rows = rows.filter((r) => !already.has(r.recipient_id));
      }
    } catch (e) {
      console.warn('[notices] bell dedupe check threw, inserting anyway:', e);
    }
  }
  if (rows.length === 0) return 0;
  const { error: nErr } = await supabase.from('notifications').insert(rows);
  if (nErr) {
    console.warn('[notices] bell insert failed:', nErr.message);
    return 0;
  }
  return rows.length;
}

// Email body of a late/absent notice, plain lines in the style of
// composeBody in email-digest.js.
function composeNoticeBody(kind, info) {
  const lines = [];
  lines.push('Dear Parent/Guardian,', '');
  if (kind === 'late') {
    lines.push(`${info.name} (Year ${info.yearNum} ${info.className}) was marked late at ${info.arrival} on ${info.date}.`, '');
  } else {
    lines.push(`${info.name} (Year ${info.yearNum} ${info.className}) was marked absent on ${info.date}.`, '');
  }
  lines.push('Details are available in the PRISM-AI parent portal.', '');
  lines.push('PRISM-AI School Attendance System');
  return lines.join('\n');
}

// Email body of a corrected notice, same plain-line style.
function composeCorrectedBody(info) {
  const lines = [];
  lines.push('Dear Parent/Guardian,', '');
  lines.push(info.correctedLine, '');
  lines.push('Details are available in the PRISM-AI parent portal.', '');
  lines.push('PRISM-AI School Attendance System');
  return lines.join('\n');
}

// Pupils of the given classes. Resolved with the parent orchestrator
// (2026-12-27): migration 0024 adds is_active to public.profiles for STAFF
// leavers only, public.students has NO active flag, so no filtering happens
// here: every pupil of a class that has at least one attendance row today
// and no row of their own today gets the automatic absent row.
async function loadClassPupils(classIds) {
  const { data, error } = await supabase
    .from('students')
    .select('id, class_section_id')
    .in('class_section_id', Array.from(classIds));
  if (error) throw new Error(`pupils read failed: ${error.message}`);
  return data || [];
}

// Phase 1, auto-absent. Classes with at least one attendance row today (any
// status counts as a mark), pupils of those classes with no row
// today: insert the auto row. Upsert with ignoreDuplicates is this
// codebase's spelling of "on conflict do nothing" (same as the camera
// path); .select('id') after it returns only the rows that actually landed,
// which is the inserted count. Returns the count.
async function runAutoAbsent(ctx) {
  const { day, absentTime } = ctx;
  const { data: todayRows, error: tErr } = await supabase
    .from('attendance_records')
    .select('student_id, student:students(class_section_id)')
    .eq('date', day);
  if (tErr) throw new Error(`attendance read failed: ${tErr.message}`);

  const markedStudents = new Set();
  const classIds = new Set();
  for (const r of todayRows || []) {
    if (r.student_id) markedStudents.add(r.student_id);
    if (r.student?.class_section_id) classIds.add(r.student.class_section_id);
  }
  // Silent when no class has a mark yet: a tick that does nothing prints
  // NOTHING (user decision 2026-12-27), so a quiet early morning before
  // the first mark must not log every minute.
  if (classIds.size === 0) return 0;

  const pupils = await loadClassPupils(classIds);
  const missing = (pupils || []).filter((p) => p.id && !markedStudents.has(p.id));
  if (missing.length === 0) return 0;

  const rows = missing.map((p) => ({
    student_id: p.id,
    date: day,
    status: 'absent',
    arrival_time: null,
    marked_by: null,
    notes: `${AUTO_ABSENT_NOTE_PREFIX}: no mark by ${absentTime}`,
  }));
  const { data: inserted, error: iErr } = await supabase
    .from('attendance_records')
    .upsert(rows, { onConflict: 'student_id,date', ignoreDuplicates: true })
    .select('id');
  if (iErr) throw new Error(`auto-absent insert failed: ${iErr.message}`);
  const count = (inserted || []).length;
  console.log(`[notices] auto-absent: inserted ${count} absent row(s) in ${classIds.size} class(es) with marks (no mark by ${absentTime})`);
  return count;
}

// Phase 2, one student's late/absent notice: bell to the homeroom teacher
// and to every parent still missing a notice row, one email per such
// parent, then the notice rows that anchor the idempotence. The notice row
// is written last on purpose: a crash mid-way re-sends next tick (safe,
// every piece is deduped) instead of never sending.
//
// bell_sent is always true in these rows: the row means "the notice was
// issued", and re-issuing because one bell insert failed would duplicate
// the email, the worse failure. A row with bell_sent false can only come
// from outside this happy path; the corrections phase handles those.
//
// A pupil with no parent links at all cannot get a notice row (parent_id is
// NOT NULL), so the homeroom bell fires anchored only by the bell dedupe
// guard: once per title per day, no spam.
async function noticeStudent(ctx, rec, kind) {
  const st = rec.student;
  if (!st) return;
  const linkedParents = [...new Set((st.parent_links || []).map((l) => l.parent_id).filter(Boolean))];
  const needing = linkedParents.filter((pid) => !ctx.existingNotices.has(`${rec.student_id}|${kind}|${pid}`));
  const hasNoParents = linkedParents.length === 0;
  if (needing.length === 0 && !hasNoParents) return; // already noticed, teacher bell rode along

  const name = st.full_name;
  const className = st.class_section?.name || 'Unknown class';
  const yearNum = st.year_num;
  const teacherId = st.class_section?.homeroom_teacher_id || null;
  const arrival = formatHHMM(rec.arrival_time) || ctx.hhmm;

  const title = kind === 'late' ? `${name} arrived late` : `${name} was marked absent`;
  const body = kind === 'late'
    ? `Marked late at ${arrival} on ${ctx.day} (Year ${yearNum} ${className}).`
    : `Marked absent on ${ctx.day} (Year ${yearNum} ${className}).`;

  const recipients = [];
  if (teacherId) recipients.push(teacherId);
  for (const pid of needing) if (!recipients.includes(pid)) recipients.push(pid);
  // dedupe true only here: with no parent links no notice row can anchor
  // this bell, so the once-per-title-per-day guard is its only memory.
  const bells = await insertBellRows(ctx, recipients, title, body, hasNoParents);
  ctx.counters[kind].bells += bells;

  const emailById = await ctx.getEmailMap();
  const noticeRows = [];
  for (const pid of needing) {
    const to = emailById.get(pid) || null;
    let emailState;
    let emailAddr = null;
    if (!to) {
      emailState = 'none';
      console.warn(`[notices] parent ${pid} has no email in auth.users: bell only for ${name} (${kind})`);
    } else {
      emailAddr = to;
      const r = await sendOneEmail({
        to,
        parentId: pid,
        subject: `PRISM-AI ${kind} notice for ${ctx.day}`,
        body: composeNoticeBody(kind, { name, yearNum, className, arrival, date: ctx.day }),
      }, ctx.sender);
      emailState = r.ok ? (r.dry ? 'dry' : 'sent') : 'failed';
      if (r.ok) ctx.counters[kind].emails += 1;
    }
    noticeRows.push({
      student_id: rec.student_id,
      date: ctx.day,
      kind,
      parent_id: pid,
      email: emailAddr,
      bell_sent: true,
      email_state: emailState,
    });
  }
  if (noticeRows.length > 0) {
    const { error: insErr } = await supabase.from('attendance_notices').insert(noticeRows);
    if (insErr) throw new Error(`notice row insert failed: ${insErr.message}`);
    for (const row of noticeRows) {
      ctx.existingNotices.add(`${row.student_id}|${row.kind}|${row.parent_id}`);
    }
  }
}

// Phase 3, corrections. A notice row with corrected_at null whose student's
// CURRENT status today differs from the row's kind:
//   - bell_sent true: one corrected bell fanout per (student, kind) group
//     (two parents share one fanout, each keeps their own email) and one
//     corrected email per notice row, then corrected_at = now on the rows.
//   - bell_sent false: corrected_at = now only, nothing is sent.
// The current status comes from the all-status rows of the day (present
// counts); no row at all reads as "the record was removed", which gets its
// own honest sentence instead of "now marked none".
async function runCorrections(ctx, notices, statusByStudent) {
  const nowIso = ctx.now.toISOString();
  // Each pending entry keeps the notice row and the student's current
  // status today (null = no row: the record was removed).
  const pending = [];
  for (const n of notices || []) {
    if (n.corrected_at != null) continue;
    const cur = statusByStudent.get(n.student_id) ?? null;
    if (cur === n.kind) continue; // the notice still matches the record: stays
    pending.push({ row: n, cur });
  }
  if (pending.length === 0) return;

  // Student context for the corrected bells (name, class, teacher, current
  // parent links). A notice row only carries ids, so one batch read.
  const ids = [...new Set(pending.map((p) => p.row.student_id))];
  const { data: stRows, error: sErr } = await supabase
    .from('students')
    .select('id, full_name, year_num, class_section:class_sections(name, homeroom_teacher_id), parent_links:parent_students(parent_id)')
    .in('id', ids);
  if (sErr) throw new Error(`students read failed: ${sErr.message}`);
  const stById = new Map((stRows || []).map((s) => [s.id, s]));

  // Never-sent rows: mark corrected, send nothing (the parent was never told).
  const neverSent = pending.filter((p) => p.row.bell_sent !== true);
  if (neverSent.length > 0) {
    const { error } = await supabase
      .from('attendance_notices')
      .update({ corrected_at: nowIso })
      .in('id', neverSent.map((p) => p.row.id));
    if (error) throw new Error(`corrected_at update failed: ${error.message}`);
    ctx.result.corrected += neverSent.length;
    console.log(`[notices] corrections: ${neverSent.length} never-sent notice(s) marked corrected, nothing sent`);
  }

  // Sent rows, grouped per (student, kind) so the bell fans out once.
  const sent = pending.filter((p) => p.row.bell_sent === true);
  const groups = new Map();
  for (const p of sent) {
    const key = `${p.row.student_id}|${p.row.kind}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  for (const [key, entries] of groups) {
    const studentId = key.slice(0, key.lastIndexOf('|'));
    const kind = key.slice(key.lastIndexOf('|') + 1);
    const st = stById.get(studentId);
    const name = st?.full_name || 'A student';
    const teacherId = st?.class_section?.homeroom_teacher_id || null;
    const cur = entries[0].cur ?? null;
    const correctedLine = cur
      ? `Earlier today you were told ${name} was marked ${kind}. The school corrected the record: now marked ${cur}.`
      : `Earlier today you were told ${name} was marked ${kind}. The school removed the attendance record for ${ctx.day}.`;

    const recipients = [];
    if (teacherId) recipients.push(teacherId);
    for (const link of st?.parent_links || []) {
      if (link.parent_id && !recipients.includes(link.parent_id)) recipients.push(link.parent_id);
    }
    // dedupe false: the notice row (unique on student_id, date, kind,
    // parent_id) is this bell's once-only memory, so a second genuine
    // correction the same day must still ring.
    await insertBellRows(ctx, recipients, `${name} attendance corrected`, correctedLine, false);

    const emailById = await ctx.getEmailMap();
    for (const p of entries) {
      const to = p.row.email || emailById.get(p.row.parent_id) || null;
      if (!to) {
        console.warn(`[notices] parent ${p.row.parent_id} has no email: corrected bell only for ${name}`);
        continue;
      }
      const r = await sendOneEmail({
        to,
        parentId: p.row.parent_id,
        subject: `PRISM-AI corrected attendance notice for ${ctx.day}`,
        body: composeCorrectedBody({ correctedLine }),
      }, ctx.sender);
      if (r.ok) ctx.correctedEmails += 1;
    }

    const { error } = await supabase
      .from('attendance_notices')
      .update({ corrected_at: nowIso })
      .in('id', entries.map((p) => p.row.id));
    if (error) throw new Error(`corrected_at update failed: ${error.message}`);
    ctx.result.corrected += entries.length;
  }
  if (ctx.correctedEmails > 0) {
    console.log(`[notices] corrections: ${ctx.correctedEmails} corrected email(s) sent, ${ctx.result.corrected} notice row(s) marked corrected`);
  }
}

// The run. settings (optional) short-circuits the app_settings read so
// tests and callers can inject the four columns; production passes nothing
// and the values are read fresh every tick (the admin can flip a switch and
// it applies on the next minute, no restart).
//
// Return shape (SPEC): { day, autoAbsent, late: { bells, emails },
// absent: { bells, emails }, corrected, error? }. late/absent bells count
// bell ROWS inserted (parents + teacher), emails count successful sends
// (dry runs count, failed sends do not), corrected counts notice rows
// marked corrected (their bells and emails are reported in the logs, the
// shape keeps the correction as one number).
async function runNotices({ now = new Date(), settings = null } = {}) {
  const day = localDateStr(now);
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const dayStartIso = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  const result = { day, autoAbsent: 0, late: { bells: 0, emails: 0 }, absent: { bells: 0, emails: 0 }, corrected: 0 };
  const errors = [];

  try {
    if (!supabase) {
      console.warn('[notices] run aborted: Supabase not configured');
      return { ...result, error: 'Supabase not configured' };
    }

    // ── 0. Settings + send mode for the whole run ────────────────────────
    // No "run start" line: a tick that does nothing must print NOTHING
    // (user decision 2026-12-27), so the run stays silent until it has
    // something to report.
    const cfg = settings || await readSettings();
    const sender = buildSender();

    // Lazily loaded once per run: the paged auth.users id->email map.
    let emailMapCache = null;
    const getEmailMap = async () => {
      if (!emailMapCache) emailMapCache = await loadParentEmailMap();
      return emailMapCache;
    };
    const ctx = {
      now, day, hhmm, dayStartIso, sender, result,
      absentTime: (cfg.absent_notice_time || '').trim(),
      counters: { late: result.late, absent: result.absent },
      correctedEmails: 0,
      getEmailMap,
      existingNotices: new Set(),
    };

    // ── 1. Auto-absent (absent switch on, valid time, reached) ───────────
    try {
      const absentOn = cfg.absent_notice_enabled === true;
      const absentAt = absentOn ? parseTime(cfg.absent_notice_time) : null;
      if (absentOn && !absentAt) {
        console.warn(`[notices] absent_notice_time "${cfg.absent_notice_time}" is not a valid HH:MM: auto-absent skipped`);
      } else if (absentAt && timeReached(cfg.absent_notice_time, now)) {
        result.autoAbsent = await runAutoAbsent(ctx);
      }
    } catch (e) {
      errors.push(`auto-absent: ${e.message}`);
      console.warn('[notices] auto-absent phase failed:', e.message);
    }

    // ── 2. Load the day: rows of ANY status (late/absent drive the
    //       notices, present is a correction target, a missing row reads as
    //       removed) + the notice rows already written today ──────────────
    let rows = [];
    let notices = [];
    let dayLoaded = false;
    try {
      const { data, error } = await supabase
        .from('attendance_records')
        .select(`
          student_id, status, arrival_time,
          student:students(
            full_name, year_num,
            class_section:class_sections(name, homeroom_teacher_id),
            parent_links:parent_students(parent_id)
          )
        `)
        .eq('date', day);
      if (error) throw new Error(`attendance read failed: ${error.message}`);
      rows = data || [];

      const { data: noticeData, error: noticeErr } = await supabase
        .from('attendance_notices')
        .select('*')
        .eq('date', day);
      if (noticeErr) throw new Error(`attendance_notices read failed: ${noticeErr.message}`);
      notices = noticeData || [];
      dayLoaded = true;
    } catch (e) {
      errors.push(`day load: ${e.message}`);
      console.warn('[notices] day load failed:', e.message);
    }

    if (dayLoaded) {
      const statusByStudent = new Map();
      for (const r of rows) {
        if (r.student_id) statusByStudent.set(r.student_id, r.status);
      }
      for (const n of notices) {
        ctx.existingNotices.add(`${n.student_id}|${n.kind}|${n.parent_id}`);
      }

      // ── 3. Late notices, then absent notices (after auto-absent, so the
      //       rows the module just wrote are noticed in the same tick) ────
      for (const kind of ['late', 'absent']) {
        const enabledKey = kind === 'late' ? 'late_notice_enabled' : 'absent_notice_enabled';
        const timeKey = kind === 'late' ? 'late_notice_time' : 'absent_notice_time';
        try {
          const on = cfg[enabledKey] === true;
          const at = on ? parseTime(cfg[timeKey]) : null;
          if (on && !at) {
            console.warn(`[notices] ${timeKey} "${cfg[timeKey]}" is not a valid HH:MM: ${kind} notices skipped`);
            continue;
          }
          if (!at || !timeReached(cfg[timeKey], now)) continue;
          for (const rec of rows) {
            if (rec.status !== kind) continue; // present rows keep the instant bell, no email here
            await noticeStudent(ctx, rec, kind);
          }
        } catch (e) {
          errors.push(`${kind} notices: ${e.message}`);
          console.warn(`[notices] ${kind} notices phase failed:`, e.message);
        }
      }

      // ── 4. Corrections (no switch gate: a wrong notice must be fixed
      //       even if the admin turned the feature off afterwards) ─────────
      try {
        await runCorrections(ctx, notices, statusByStudent);
      } catch (e) {
        errors.push(`corrections: ${e.message}`);
        console.warn('[notices] corrections phase failed:', e.message);
      }
    }

    // One line per tick, and only when the run actually did something:
    // rows auto-marked, a correction, any bell or email sent, or an error
    // occurred (user decision 2026-12-27: a tick that does nothing prints
    // NOTHING, so the every-minute drumbeat stays silent).
    const didSomething = result.autoAbsent > 0 || result.corrected > 0
      || result.late.bells + result.late.emails + result.absent.bells + result.absent.emails > 0
      || errors.length > 0;
    if (didSomething) {
      console.log(`[notices] run done: day=${day} autoAbsent=${result.autoAbsent} late.bells=${result.late.bells} late.emails=${result.late.emails} absent.bells=${result.absent.bells} absent.emails=${result.absent.emails} corrected=${result.corrected}`);
    }
    if (errors.length > 0) result.error = errors.join('; ');
    return result;
  } catch (e) {
    // Never throw to the caller (scheduler tick): report inside the result.
    console.warn('[notices] run FAILED for day', day, ':', e.message);
    return { ...result, error: e.message };
  }
}

module.exports = { init, runNotices, localDateStr, parseTime, timeReached, AUTO_ABSENT_NOTE_PREFIX };
