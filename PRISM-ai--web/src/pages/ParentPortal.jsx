import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Bell, Calendar, Clock, CheckCircle, XCircle, AlertCircle, LogOut, Phone, ChevronLeft, ChevronRight, Megaphone, ShieldCheck, ShieldAlert } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import useStudent from '../hooks/useStudent';
import useAttendance from '../hooks/useAttendance';
import useNotifications from '../hooks/useNotifications';
import useSchoolEvents from '../hooks/useSchoolEvents';
import { supabase } from '../lib/supabase';
import { attendanceRate } from '../lib/attendanceRate';
import { POLICY_VERSIONS } from '../legal/version';
import './ParentPortal.css';

// App "today" anchor — the real current date.
const APP_TODAY = new Date();

// Format a Date as 'YYYY-MM-DD' (local, no timezone shift)
function toISODate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Parse a date-only 'YYYY-MM-DD' string as a local-time Date. new Date(string)
// treats date-only strings as UTC midnight, which shifts the calendar day in
// timezones behind UTC; building the Date from its parts never shifts.
function parseISODate(s) {
  if (!s) return null;
  const parts = s.split('-').map((p) => parseInt(p, 10));
  if (parts.length !== 3 || parts.some((p) => Number.isNaN(p))) return null;
  const d = new Date(parts[0], parts[1] - 1, parts[2]);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Format a 'HH:MM:SS' or 'HH:MM' SQL time to '07:45 AM' style.
function formatTime(t) {
  if (!t) return '-';
  const parts = t.split(':');
  if (parts.length < 2) return '-';
  let h = parseInt(parts[0], 10);
  const m = parts[1];
  if (Number.isNaN(h)) return '-';
  const period = h >= 12 ? 'PM' : 'AM';
  if (h === 0) h = 12;
  else if (h > 12) h -= 12;
  return `${String(h).padStart(2, '0')}:${m} ${period}`;
}

// Age in whole years from an ISO dob string (YYYY-MM-DD). Returns null if unknown.
function ageFromDob(dob) {
  if (!dob) return null;
  const d = parseISODate(dob);
  if (!d) return null;
  let age = APP_TODAY.getFullYear() - d.getFullYear();
  const m = APP_TODAY.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && APP_TODAY.getDate() < d.getDate())) age -= 1;
  return age;
}

const statusIcon = {
  present: <CheckCircle size={16} />,
  absent: <XCircle size={16} />,
  late: <AlertCircle size={16} />,
};

const statusWord = { present: 'Present', absent: 'Absent', late: 'Late' };

// Notification type → coloured paper dot
const notifDotClass = (msg) => {
  if (msg.toLowerCase().includes('absent')) return 'pp-dot-red';
  if (msg.toLowerCase().includes('late'))   return 'pp-dot-orange';
  if (msg.toLowerCase().includes('checked in')) return 'pp-dot-green';
  return 'pp-dot-blue';
};

export default function ParentPortal() {
  const { user, profile, signOut } = useAuth();
  const navigate = useNavigate();
  const parentId = user ? user.id : null;

  // Really sign out (same pattern as DashboardLayout.handleSignOut): clear the
  // Supabase session first, only then leave for the landing page.
  const handleSignOut = async () => {
    await signOut();
    navigate('/');
  };

  // ── Resolve the children linked to this parent ──
  // The full list of linked children (sorted by is_primary desc) drives the
  // sibling switcher. `selectedChildId` defaults to the primary child but the
  // parent can toggle to a sibling at any time.
  const [children, setChildren] = useState([]);
  const [selectedChildId, setSelectedChildId] = useState(null);
  const [linkLoading, setLinkLoading] = useState(true);
  const [linkError, setLinkError] = useState(null);
  const [hasNoChildren, setHasNoChildren] = useState(false);

  useEffect(() => {
    if (!parentId) {
      setLinkLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLinkLoading(true);
    setLinkError(null);
    setHasNoChildren(false);

    supabase
      .from('parent_students')
      .select('student_id, is_primary, student:students(id, full_name, year_num, class_section:class_sections(name, homeroom_teacher:profiles(*)))')
      .eq('parent_id', parentId)
      .order('is_primary', { ascending: false })
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.error('ParentPortal: failed to load parent_students link', error);
          setLinkError(error);
          setChildren([]);
          setSelectedChildId(null);
        } else if (!data || data.length === 0) {
          setHasNoChildren(true);
          setChildren([]);
          setSelectedChildId(null);
        } else {
          // Keep only rows whose nested student fetch succeeded.
          const enriched = data.filter((row) => row.student);
          setChildren(enriched);
          // Default to the first row (primary child, since we ordered by is_primary desc).
          setSelectedChildId(enriched.length > 0 ? enriched[0].student_id : data[0].student_id);
        }
        setLinkLoading(false);
      });

    return () => { cancelled = true; };
  }, [parentId]);

  // The variable the rest of the page reads — switching children swaps this id
  // and every downstream hook re-fetches.
  const childId = selectedChildId;

  // ── Hooks fed by the resolved child ──
  const { student, loading: studentLoading, error: studentError } = useStudent(childId);
  const { records: attendanceRecords, loading: attendanceLoading } = useAttendance({ studentId: childId });
  const { notifications, loading: notifLoading } = useNotifications();

  // ── Biometric consent state for the resolved child ──
  // null = unknown / not loaded, undefined = no decision recorded yet
  const [biometricConsent, setBiometricConsent] = useState(null);
  useEffect(() => {
    if (!childId) return undefined;
    let cancelled = false;
    supabase
      .from('biometric_consents')
      .select('granted, revoked_at, granted_at, student_id, policy_version')
      .eq('student_id', childId)
      .is('revoked_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
      .then(({ data }) => {
        if (!cancelled) setBiometricConsent(data ?? undefined);
      });
    return () => { cancelled = true; };
  }, [childId]);

  // Decision A2: a yes recorded under an older consent form version must be
  // asked again, because the notice now also covers feeling estimates. A no
  // stands and is never re-asked, and attendance never depends on the version.
  // Legacy rows with no stored version count as older, so they are re-asked.
  const needsReview = Boolean(
    biometricConsent
    && biometricConsent.granted
    && biometricConsent.policy_version !== POLICY_VERSIONS.biometric,
  );

  // Upcoming school events: next 30 days from "today"
  const eventFromDate = useMemo(() => toISODate(APP_TODAY), []);
  const eventToDate = useMemo(() => {
    const end = new Date(APP_TODAY);
    end.setDate(end.getDate() + 30);
    return toISODate(end);
  }, []);
  const { events, loading: eventsLoading } = useSchoolEvents({ fromDate: eventFromDate, toDate: eventToDate });

  // Feature J: an announcement aimed at ONE class shows only for a parent of
  // a child in that class; a null class_section_id stays school-wide. An
  // aimed one that survives the filter is always the current child's class,
  // so its label comes from the child's own class row.
  const visibleEvents = useMemo(() => {
    const childClassId = student?.class_section_id || null;
    return events.filter((a) => !a.class_section_id || a.class_section_id === childClassId);
  }, [events, student]);
  const childClassFullLabel = student?.class_section
    ? `Year ${student.class_section.year_num} ${student.class_section.name}`
    : '';

  // ── Calendar state (preserved from original) ──
  const [calMonth, setCalMonth] = useState(APP_TODAY.getMonth());
  const [calYear, setCalYear] = useState(APP_TODAY.getFullYear());
  // Furthest back the calendar can go — two years of history is plenty.
  const MIN_CAL_YEAR = APP_TODAY.getFullYear() - 2;
  const monthNames = ['January','February','March','April','May','June','July','August','September','October','November','December'];

  // Build a UI-shaped attendance history from DB records.
  // DB: { date, status: 'present'|'absent'|'late', arrival_time, time_out }
  // UI: { date, status, timeIn, timeOut } ('-' = no time recorded)
  const attendanceHistory = useMemo(() => {
    return (attendanceRecords || []).map((r) => ({
      date: r.date,
      status: r.status,
      timeIn: r.status === 'absent' ? '-' : formatTime(r.arrival_time),
      timeOut: formatTime(r.time_out), // real checkout (migration 0005); '-' until the child checks out
    }));
  }, [attendanceRecords]);

  // Weekly stats — last 7 calendar days (relative to APP_TODAY) using DB records.
  // attendanceRate = shared utility ((present + late) / total), so a late mark
  // still counts as attended, consistent with every other page; null until records
  // exist (rendered as the same '—' no-data mark the Reports page uses).
  const weeklyStats = useMemo(() => {
    const weekAgo = new Date(APP_TODAY);
    weekAgo.setDate(weekAgo.getDate() - 7);
    const weekAgoStr = toISODate(weekAgo);
    const todayStr = toISODate(APP_TODAY);
    const weekRecords = (attendanceRecords || []).filter((r) => r.date >= weekAgoStr && r.date <= todayStr);
    let present = 0, absent = 0, late = 0;
    weekRecords.forEach((r) => {
      if (r.status === 'present') present++;
      else if (r.status === 'absent') absent++;
      else if (r.status === 'late') late++;
    });
    const { rate } = attendanceRate(weekRecords);
    return { present, absent, late, attendanceRate: rate != null ? Math.round(rate) : null };
  }, [attendanceRecords]);

  // Calendar grid
  const firstDay = new Date(calYear, calMonth, 1).getDay();
  const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();

  // Step one month in the given direction (-1 / +1). Crossing a year boundary
  // wraps the month and moves calYear with it; years before MIN_CAL_YEAR stop.
  const shiftCalMonth = (delta) => {
    let m = calMonth + delta;
    let y = calYear;
    if (m < 0) { m = 11; y -= 1; }
    if (m > 11) { m = 0; y += 1; }
    if (y < MIN_CAL_YEAR) return;
    setCalMonth(m);
    setCalYear(y);
  };

  const attendanceMap = useMemo(() => {
    const map = {};
    attendanceHistory.forEach((r) => {
      const d = parseISODate(r.date);
      if (!d) return;
      const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      map[key] = r.status;
    });
    return map;
  }, [attendanceHistory]);

  const calendarDays = [];
  for (let i = 0; i < firstDay; i++) calendarDays.push(null);
  for (let d = 1; d <= daysInMonth; d++) calendarDays.push(d);

  // ── Loading state (still resolving link or child profile) ──
  const isInitialLoading = !parentId || linkLoading || (childId && studentLoading);
  if (isInitialLoading) {
    return (
      <div className="parent-portal">
        <span className="tape page-tape-tl" />
        <span className="tape page-tape-tr" />
        <div className="pp-content">
          <div className="pp-state pp-state-loading">
            <p>Loading your child&apos;s information&hellip;</p>
          </div>
        </div>
      </div>
    );
  }

  // ── Empty state: no parent_students link ──
  if (hasNoChildren || (!childId && !linkError)) {
    return (
      <div className="parent-portal">
        <span className="tape page-tape-tl" />
        <span className="tape page-tape-tr" />
        <nav className="pp-nav">
          <div className="pp-nav-container">
            <Link to="/" className="pp-nav-logo">
              <img src="/logo.png" alt="PRISM-AI Logo" className="pp-nav-logo-img" />
              <span className="pp-nav-name">PRISM-AI</span>
            </Link>
            <div className="pp-nav-right">
              <button type="button" className="pp-logout" aria-label="sign out" onClick={handleSignOut}>
                <LogOut size={18} />
              </button>
            </div>
          </div>
        </nav>
        <div className="pp-content">
          <div className="pp-state pp-state-empty">
            <h2>No children linked to this account.</h2>
            <p>Contact the school administrator.</p>
          </div>
        </div>
      </div>
    );
  }

  // ── Error state ──
  if (linkError || studentError) {
    return (
      <div className="parent-portal">
        <span className="tape page-tape-tl" />
        <span className="tape page-tape-tr" />
        <div className="pp-content">
          <div className="pp-state pp-state-error">
            <p>We couldn&apos;t load your dashboard. Please try again later.</p>
          </div>
        </div>
      </div>
    );
  }

  // ── Derived display values ──
  const childName = (student && student.full_name) || '';
  const childClassName = (student && student.class_section && student.class_section.name) || '';
  // P1: the consent screen identifies the child by year + class, so the portal
  // banner leads with the same two identifiers (age stays portal-only).
  const childYearNum = student && student.year_num != null ? student.year_num : null;
  const childAge = student ? ageFromDob(student.dob) : null;
  const parentName = (profile && profile.full_name) || '';

  const childInitials = childName
    ? childName.split(' ').map((n) => n[0]).join('').slice(0, 2)
    : '??';
  const parentInitials = parentName
    ? parentName.split(' ').map((n) => n[0]).join('').slice(0, 2)
    : '';

  // Homeroom teacher rides in on the parent_students embed for the active child.
  // It can be null (vacant post, or the profile not readable), so the Contact
  // Teacher card has to cope without it — never show an invented name.
  const activeChildRow = children.find((row) => row.student_id === selectedChildId);
  const homeroomTeacher =
    (activeChildRow && activeChildRow.student && activeChildRow.student.class_section &&
      activeChildRow.student.class_section.homeroom_teacher) || null;
  const teacherName = (homeroomTeacher && homeroomTeacher.full_name) || '';
  // Profiles carry no email column — phone is the only direct contact channel.
  const teacherPhone = (homeroomTeacher && homeroomTeacher.phone) || '';
  const teacherInitials = teacherName
    ? teacherName.split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase()
    : '';

  // Today's record drives the banner. With no record for today yet we show an
  // honest neutral state instead of pretending the child is present; the real
  // banner appears the moment today's row lands.
  const todayStr = toISODate(APP_TODAY);
  const todayRecord = attendanceHistory.find((r) => r.date === todayStr) || null;
  const hasTodayRecord = todayRecord !== null;

  const isPresent = todayRecord && todayRecord.status === 'present';
  const isAbsent  = todayRecord && todayRecord.status === 'absent';

  return (
    <div className="parent-portal">
      <span className="tape page-tape-tl" />
      <span className="tape page-tape-tr" />

      {/* === NAV === */}
      <nav className="pp-nav">
        <div className="pp-nav-container">
          <Link to="/" className="pp-nav-logo">
            <img src="/logo.png" alt="PRISM-AI Logo" className="pp-nav-logo-img" />
            <span className="pp-nav-name">PRISM-AI</span>
          </Link>

          <div className="pp-nav-right">
            <div className="avatar k pp-nav-avatar">{parentInitials}</div>
            <button type="button" className="pp-logout" aria-label="sign out" onClick={handleSignOut}>
              <LogOut size={18} />
            </button>
          </div>
        </div>
      </nav>

      <div className="pp-content">
        {/* === SIBLING SWITCHER (only when 2+ linked children) === */}
        {children.length > 1 && (
          <section className="pp-sibling-switcher reveal reveal-1" aria-label="Switch child">
            <span className="pp-sibling-label">Viewing</span>
            <div className="pp-sibling-pills" role="tablist">
              {children.map((row) => {
                const s = row.student || {};
                const isActive = row.student_id === selectedChildId;
                const name = s.full_name || 'Unnamed child';
                const firstName = name.split(' ')[0];
                const initials = name.split(' ').map((n) => n[0]).join('').slice(0, 2) || '??';
                const classLabel = (s.class_section && s.class_section.name) || (s.year_num != null ? `Year ${s.year_num}` : '');
                return (
                  <button
                    key={row.student_id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className={`pp-sibling-pill ${isActive ? 'is-active' : ''}`}
                    onClick={() => setSelectedChildId(row.student_id)}
                  >
                    <span className="pp-sibling-avatar">{initials}</span>
                    <span className="pp-sibling-meta">
                      <span className="pp-sibling-name">{firstName}</span>
                      {classLabel && <span className="pp-sibling-class">{classLabel}</span>}
                    </span>
                    {row.is_primary && <span className="pp-sibling-tag">primary</span>}
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* === BIOMETRIC CONSENT NOTICE === */}
        {childId && biometricConsent === undefined && (
          <section className="pp-consent-banner pp-consent-banner-needed reveal reveal-1">
            <span className="tape tl" />
            <div className="pp-consent-icon"><ShieldAlert size={22} /></div>
            <div className="pp-consent-text">
              <strong>Action needed: biometric consent for {childName}</strong>
              <p>We need your decision before we can use face recognition for attendance. Either choice is fine — your child can still attend either way.</p>
            </div>
            <Link to={`/parent/consent/${childId}`} className="btn btn-primary">
              Review now
            </Link>
          </section>
        )}
        {childId && biometricConsent && needsReview && (
          <section className="pp-consent-banner pp-consent-banner-needed reveal reveal-1">
            <span className="tape tl" />
            <div className="pp-consent-icon"><ShieldAlert size={22} /></div>
            <div className="pp-consent-text">
              <strong>Action needed: consent notice updated for {childName}</strong>
              <p>The consent notice now also covers estimating your child&apos;s feelings and attention during lessons. Please read it and answer again. Until you do, attendance by camera continues, and feeling reading is paused.</p>
            </div>
            <Link to={`/parent/consent/${childId}`} className="btn btn-primary">
              Review now
            </Link>
          </section>
        )}
        {childId && biometricConsent && !needsReview && (
          <section className={`pp-consent-banner ${biometricConsent.granted ? 'pp-consent-banner-yes' : 'pp-consent-banner-no'} reveal reveal-1`}>
            <span className="tape tr" />
            <div className="pp-consent-icon">
              {biometricConsent.granted ? <ShieldCheck size={20} /> : <ShieldAlert size={20} />}
            </div>
            <div className="pp-consent-text">
              <strong>
                Biometric consent: {biometricConsent.granted ? 'Granted' : 'Manual attendance only'}
              </strong>
              <p>
                {biometricConsent.granted
                  ? `${childName}'s face data is being used for automated attendance, and to estimate attention and feelings during lessons. You can withdraw consent any time.`
                  : `${childName} is being marked present manually. You can change this any time.`}
              </p>
            </div>
            <Link to={`/parent/consent/${childId}`} className="btn btn-outline">
              {biometricConsent.granted ? 'Withdraw' : 'Change'}
            </Link>
          </section>
        )}

        {/* === STATUS BANNER (cut paper, green if present, red if absent, orange if late, paper if no record yet) === */}
        <section className={`pp-banner ${isPresent ? 'pp-banner-present' : isAbsent ? 'pp-banner-absent' : hasTodayRecord ? 'pp-banner-late' : 'pp-banner-neutral'} reveal reveal-2`}>
          <span className="tape tl" />
          <span className="tape br" />

          <div className="pp-banner-left">
            <div className={`avatar ${isPresent ? 'g' : isAbsent ? 'r' : hasTodayRecord ? 'o' : 'k'} pp-child-avatar`}>{childInitials}</div>
            <div className="pp-banner-text">
              <h1 className="pp-child-name">{childName}</h1>
              <p className="pp-child-meta">
                {/* P1: Year + Class in the same order as the consent screen,
                    so both surfaces describe the child identically. */}
                {childYearNum != null && <span>Year {childYearNum}</span>}
                {childYearNum != null && childClassName && <span className="pp-dot-sep">&bull;</span>}
                {childClassName && <span>Class {childClassName}</span>}
                {childAge != null && (
                  <>
                    <span className="pp-dot-sep">&bull;</span>
                    <span>Age {childAge}</span>
                  </>
                )}
              </p>
            </div>
          </div>

          <div className="pp-banner-right">
            {hasTodayRecord ? (
              <>
                <span className={`badge badge-${todayRecord.status} pp-banner-badge`}>
                  {statusIcon[todayRecord.status]} {statusWord[todayRecord.status]} Today
                </span>
                {todayRecord.timeIn !== '-' && (
                  <div className="pp-banner-time">
                    <small>Arrived at {todayRecord.timeIn}</small>
                  </div>
                )}
              </>
            ) : (
              <span className="pp-banner-pending">
                <Clock size={16} /> No attendance record yet today
              </span>
            )}
          </div>
        </section>

        {/* === STATS === */}
        {/* The four cards below count only this window (see weeklyStats), so the
            period is stated here; '—' shows on the rate card when it is empty. */}
        <p className="eyebrow pp-stats-caption">Last 7 days</p>
        <section className="pp-stats grid-4 reveal reveal-3">
          <div className="stat-card s-green pp-stat pp-stat-1">
            <div className="stat-info">
              <h3>{weeklyStats.present}</h3>
              <p>Days Present</p>
            </div>
          </div>
          <div className="stat-card s-red pp-stat pp-stat-2">
            <div className="stat-info">
              <h3>{weeklyStats.absent}</h3>
              <p>Days Absent</p>
            </div>
          </div>
          <div className="stat-card s-orange pp-stat pp-stat-3">
            <div className="stat-info">
              <h3>{weeklyStats.late}</h3>
              <p>Days Late</p>
            </div>
          </div>
          <div className="stat-card s-blue pp-stat pp-stat-4">
            <div className="stat-info">
              {/* No records in the window: same '—' no-data mark as Reports.jsx,
                  with the % hidden; otherwise the rounded percentage. */}
              <h3>
                {weeklyStats.attendanceRate == null ? '—' : (
                  <>
                    {weeklyStats.attendanceRate}
                    <span className="pp-pct">%</span>
                  </>
                )}
              </h3>
              <p>Attendance Rate</p>
            </div>
          </div>
        </section>

        {/* === CALENDAR + HISTORY === */}
        <section className="pp-grid reveal reveal-4">
          <div className="card pp-cal-card tilt-l">
            <span className="tape tl" />
            <span className="tape tr" />
            <header className="pp-card-head">
              <h2><Calendar size={18} /> Attendance Calendar</h2>
            </header>

            <div className="pp-cal-nav">
              <button className="pp-cal-arrow" onClick={() => shiftCalMonth(-1)} aria-label="previous month">
                <ChevronLeft size={18} />
              </button>
              <strong className="pp-cal-month">{monthNames[calMonth]} {calYear}</strong>
              <button className="pp-cal-arrow" onClick={() => shiftCalMonth(1)} aria-label="next month">
                <ChevronRight size={18} />
              </button>
            </div>

            <div className="pp-cal-grid">
              {['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map(d => (
                <div key={d} className="pp-cal-head">{d}</div>
              ))}
              {calendarDays.map((day, i) => {
                if (day === null) return <div key={`e${i}`} className="pp-cal-cell pp-cal-empty" />;
                const key = `${calYear}-${calMonth}-${day}`;
                const status = attendanceMap[key];
                const dow = new Date(calYear, calMonth, day).getDay();
                const isWeekend = dow === 0 || dow === 6;
                const cls = status ? `pp-cal-${status}` : (isWeekend ? 'pp-cal-weekend' : 'pp-cal-day');
                return (
                  <div key={i} className={`pp-cal-cell ${cls}`}>
                    <span className="pp-cal-num">{day}</span>
                  </div>
                );
              })}
            </div>

            <div className="pp-cal-legend">
              <span><span className="pp-legend-chip pp-legend-green" /> Present</span>
              <span><span className="pp-legend-chip pp-legend-red" /> Absent</span>
              <span><span className="pp-legend-chip pp-legend-orange" /> Late</span>
              <span><span className="pp-legend-chip pp-legend-paper" /> Weekend</span>
            </div>
          </div>

          <div className="card pp-history-card tilt-r">
            <span className="tape tl" />
            <header className="pp-card-head">
              <h2><Clock size={18} /> Attendance History</h2>
            </header>

            {attendanceLoading && attendanceHistory.length === 0 ? (
              <p className="pp-empty-hint">Loading attendance&hellip;</p>
            ) : attendanceHistory.length === 0 ? (
              <p className="pp-empty-hint">No attendance records yet.</p>
            ) : (
              <ol className="pp-history-list">
                {attendanceHistory.slice(0, 14).map((record, i) => {
                  const recordDate = parseISODate(record.date);
                  return (
                    <li key={i} className={`pp-history-item pp-history-${record.status}`}>
                      <div className="pp-history-date">
                        <strong>{recordDate ? recordDate.toLocaleDateString('en-MY', { weekday: 'short' }) : '—'}</strong>
                        <span>{recordDate ? recordDate.toLocaleDateString('en-MY', { day: 'numeric', month: 'short' }) : ''}</span>
                      </div>
                    <div className="pp-history-mid">
                      <span className={`badge badge-${record.status}`}>
                        {statusWord[record.status]}
                      </span>
                    </div>
                    <div className="pp-history-time">
                      {record.timeIn !== '-' ? (
                        <><Clock size={14} /> {record.timeIn} &mdash; {record.timeOut !== '-' ? record.timeOut : '—'}</>
                      ) : (
                        <span className="pp-history-empty">&mdash;</span>
                      )}
                    </div>
                  </li>
                  );
                })}
              </ol>
            )}
          </div>
        </section>

        {/* === NOTIFICATIONS + CONTACT + ANNOUNCEMENTS === */}
        <section className="pp-grid reveal reveal-5">
          <div className="card pp-notif-card tilt-l">
            <span className="tape tl" />
            <header className="pp-card-head">
              <h2><Bell size={18} /> Notifications</h2>
            </header>

            {notifLoading && notifications.length === 0 ? (
              <p className="pp-empty-hint">Loading notifications&hellip;</p>
            ) : notifications.length === 0 ? (
              <p className="pp-empty-hint">No notifications yet.</p>
            ) : (
              <ul className="pp-notif-list">
                {notifications.map(n => {
                  const body = n.body || n.message || '';
                  const created = n.created_at ? new Date(n.created_at) : null;
                  const dateStr = created
                    ? created.toLocaleDateString('en-MY', { day: 'numeric', month: 'short', year: 'numeric' })
                    : '';
                  const timeStr = created
                    ? created.toLocaleTimeString('en-MY', { hour: '2-digit', minute: '2-digit' })
                    : '';
                  return (
                    <li key={n.id} className="pp-notif-item">
                      <span className={`pp-notif-strip ${notifDotClass(body)}`} />
                      <div className="pp-notif-body">
                        <p><strong>{n.title}</strong> — {body}</p>
                        <small>{dateStr}{timeStr ? ` at ${timeStr}` : ''}</small>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="pp-side-col">
            <div className="card pp-contact-card">
              <span className="tape tr" />
              <header className="pp-card-head">
                <h2><Phone size={18} /> Contact Teacher</h2>
              </header>

              {teacherName ? (
                <>
                  <div className="pp-teacher">
                    <div className="avatar y pp-teacher-avatar">{teacherInitials}</div>
                    <div className="pp-teacher-info">
                      <strong>{teacherName}</strong>
                      <small>{childClassName ? `Class ${childClassName} Teacher` : 'Homeroom teacher'}</small>
                    </div>
                  </div>

                  {teacherPhone ? (
                    <p className="pp-teacher-email"><Phone size={12} /> {teacherPhone}</p>
                  ) : (
                    <p className="pp-empty-hint">Contact the school office.</p>
                  )}
                </>
              ) : (
                <div className="pp-teacher">
                  <div className="pp-teacher-info">
                    <strong>{childClassName ? `Class ${childClassName}` : 'Homeroom teacher'}</strong>
                    <small>No homeroom teacher listed yet.</small>
                  </div>
                </div>
              )}
            </div>

            <div className="card pp-announce-card">
              <span className="tape tl" />
              <header className="pp-card-head">
                <h2><Megaphone size={18} /> Announcements</h2>
              </header>

              {eventsLoading && events.length === 0 ? (
                <p className="pp-empty-hint">Loading announcements&hellip;</p>
              ) : visibleEvents.length === 0 ? (
                <p className="pp-empty-hint">No upcoming announcements.</p>
              ) : (
                <ul className="pp-announce-list">
                  {visibleEvents.map((a) => {
                    const eventDate = parseISODate(a.event_date);
                    return (
                      <li key={a.id} className="pp-announce-item">
                        <span className="pp-announce-date">
                          {eventDate ? eventDate.toLocaleDateString('en-MY', { day: 'numeric', month: 'short' }) : ''}
                        </span>
                        <div className="pp-announce-body">
                          <strong>{a.title}</strong>
                          {a.description && <p>{a.description}</p>}
                          {a.class_section_id && childClassFullLabel && (
                            <small style={{ display: 'block', marginTop: 4, fontFamily: 'var(--accent)', color: 'var(--ink-faint)' }}>
                              For {childClassFullLabel}
                            </small>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </section>
      </div>

      {/* === LEGAL FOOTER LINKS (same trio as Landing/Login) === */}
      <footer className="pp-legal-links">
        <Link to="/terms" className="pencil-link">Terms</Link>
        <span aria-hidden="true">•</span>
        <Link to="/privacy" className="pencil-link">Privacy</Link>
        <span aria-hidden="true">•</span>
        <Link to="/biometric-consent" className="pencil-link">Biometric Notice</Link>
      </footer>
    </div>
  );
}
