import { useState, useMemo, useContext } from 'react';
import { useParams, Link, useSearchParams, Navigate } from 'react-router-dom';
import { ArrowLeft, Check, X, Clock, ClipboardCheck, Users, ChevronRight, UserX, Download, UserCheck } from 'lucide-react';
import { classColors } from '../data/mockData';
import { YearContext } from '../layouts/dashboardContexts';
import { useToast } from '../components/Toast';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';
import { SkeletonCard } from '../components/Skeleton';
import useYears from '../hooks/useYears';
import useClassSections from '../hooks/useClassSections';
import useStudents from '../hooks/useStudents';
import useAttendance from '../hooks/useAttendance';
import useMarkAttendance from '../hooks/useMarkAttendance';
import useClassAttendanceHistory from '../hooks/useClassAttendanceHistory';
import useSchoolHolidays from '../hooks/useSchoolHolidays';
import './Attendance.css';

// Package E: the camera's notes prefix is the only camera signal. The
// camera write stores notes "AI detection from ..." with marked_by null
// (server.js); the attendance notices service stores "Automatically marked
// absent: no mark by HH:MM". Both rows have marked_by null, so the notes
// prefix is the signal that tells them apart.
const CAMERA_NOTE_PREFIX = 'AI detection';
const AUTO_ABSENT_NOTE_PREFIX = 'Automatically marked absent';

// The HH:MM inside an automatic absent note, for the line under the row.
function autoAbsentTime(notes) {
  const m = String(notes || '').match(/no mark by (\d{1,2}:\d{2})/);
  return m ? m[1] : '';
}

const classWordColor = {
  Bestari: 'b',
  Bijak: 'r',
  Cerdik: 'g',
  Cerdas: 'o',
  Pandai: 'y',
};

function formatArrivalTime(isoOrTimeString) {
  if (!isoOrTimeString) return null;
  // arrival_time stored as 'HH:MM:SS' or 'HH:MM' — render as 'HH:MM AM/PM'.
  const parts = String(isoOrTimeString).split(':');
  if (parts.length < 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  const ampm = h < 12 ? 'AM' : 'PM';
  const displayHour = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${String(displayHour).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`;
}

function nowAsHHMMSS() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function todayISODate() {
  // YYYY-MM-DD in local timezone.
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dateInWords(isoDate) {
  // "Friday, 18 December 2026" from a YYYY-MM-DD string. Parsed piece by
  // piece in local time so the spoken date never shifts a day.
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

// H46: YYYY-MM-DD n days before today, in local time.
function isoDaysAgo(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// H46: YYYY-MM-DD of the first day of the current month, in local time.
function firstOfMonthISO() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${d.getFullYear()}-${m}-01`;
}

// H46: a strict YYYY-MM-DD check (a value like 2026-02-30 is rejected) for
// the optional ?date= the History by day table links with.
function isValidISODate(value) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
}

// H46: "Mon, 22 December 2026" from a YYYY-MM-DD string. Parsed piece by
// piece in local time and assembled here so the comma after the weekday is
// always there (same parsing as dateInWords).
function historyDayLabel(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const weekday = date.toLocaleDateString('en-GB', { weekday: 'short' });
  const month = date.toLocaleDateString('en-GB', { month: 'long' });
  return `${weekday}, ${d} ${month} ${y}`;
}

// H46: one CSV field, quoted only when the value needs it.
function csvCell(value) {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export default function Attendance() {
  const { year, className } = useParams();
  const toast = useToast();

  // Year context with fallback to the first real year from the DB
  const { years: dbYears, loading: yearsLoading } = useYears();
  const yearCtx = useContext(YearContext) || { selectedYear: null };
  const yearNum = year ? Number(year) : null;

  // Chosen date for the whole page (item 26): today by default, and the
  // teacher can pick any date up to today on the class picker to correct a
  // past day. PickerView and MarkingView both receive this date.
  const todayISO = todayISODate();
  // H46: the Date box stays the source on the hub. An optional ?date=YYYY-MM-DD
  // on the class page address (the History by day table's "Open day" links)
  // opens that class on that day when it is a valid date not in the future
  // (the Date box's own rule); anything else keeps today's behaviour unchanged.
  const [pickedDateISO, setPickedDateISO] = useState(() => todayISODate());
  const [searchParams] = useSearchParams();
  const urlDateISO = searchParams.get('date');
  const dateISO = className && isValidISODate(urlDateISO) && urlDateISO <= todayISO
    ? urlDateISO
    : pickedDateISO;
  const dateString = dateInWords(dateISO);

  // TK: the school's holiday calendar (school_holidays, migration 0022),
  // read once here and indexed by date for the three places that need it:
  // the line under the picker's Date box, the class page's holiday warning
  // above the roster, and the History by day rows.
  const { data: schoolHolidays, loading: holidaysLoading, error: holidaysError } = useSchoolHolidays();
  const holidaysByDate = useMemo(
    function indexHolidaysByDate() {
      return new Map((schoolHolidays || []).map(function toPair(h) { return [h.date, h.name]; }));
    },
    [schoolHolidays]
  );
  const holidaysReady = !holidaysLoading && !holidaysError;

  // Future dates are not allowed: the input's max hides them and this guard
  // falls back to today if one slips through anyway.
  const handleDateChange = (event) => {
    const next = event.target.value;
    if (!next) return;
    setPickedDateISO(next > todayISO ? todayISO : next);
  };

  // Picker mode renders one branch; marking mode renders another. Render both
  // branches from this single component so all hook calls stay top-level.
  const { profile } = useAuth();
  const isTeacher = profile?.role === 'teacher';
  // Manual Attendance is the teacher's: an administrator is sent to the
  // dashboard with the role notice, also when the address is typed by hand.
  if (!isTeacher) {
    return <Navigate to="/dashboard?denied=1" replace />;
  }

  if (!className) {
    const targetYear = isTeacher
      ? (yearCtx.selectedYear || undefined)
      : (yearCtx.selectedYear || dbYears[0]?.year_num || null);

    // Years not resolvable yet: show the picker skeleton while they load...
    if (!isTeacher && targetYear == null && yearsLoading) {
      return (
        <div className="attendance-page">
          <div className="page-header attendance-header">
            <div>
              <h1>
                <span className="word b">Manual</span>{' '}
                <span className="word k">Attendance</span>
              </h1>
              <p className="page-subtitle">{dateString}</p>
            </div>
            <div className="attendance-header-icon">
              <ClipboardCheck size={32} />
            </div>
          </div>
          <div className="class-picker-grid">
            {[0, 1, 2, 3, 4].map(i => (
              <div key={i} className={`class-picker-card reveal reveal-${i + 1}`}>
                <SkeletonCard />
              </div>
            ))}
          </div>
        </div>
      );
    }

    // ...and an honest empty state if the years never arrive.
    if (!isTeacher && targetYear == null) {
      return (
        <div className="attendance-page">
          <div className="page-header attendance-header">
            <div>
              <h1>
                <span className="word b">Manual</span>{' '}
                <span className="word k">Attendance</span>
              </h1>
              <p className="page-subtitle">{dateString}</p>
            </div>
            <div className="attendance-header-icon">
              <ClipboardCheck size={32} />
            </div>
          </div>
          <div className="card not-found-card">
            <span className="tape tl" />
            <p className="not-found-message">Could not load school years. Please try again.</p>
          </div>
        </div>
      );
    }

    return (
      <PickerView
        selectedYear={targetYear}
        dateString={dateString}
        dateISO={dateISO}
        onDateChange={handleDateChange}
        holidaysByDate={holidaysByDate}
        holidaysReady={holidaysReady}
      />
    );
  }

  return (
    <MarkingView
      year={year}
      yearNum={yearNum}
      className={className}
      dateString={dateString}
      dateISO={dateISO}
      toast={toast}
      holidaysByDate={holidaysByDate}
    />
  );
}


/* ============================================================
   PICKER VIEW — list all class sections for the current year
   ============================================================ */
function PickerView({ selectedYear, dateString, dateISO, onDateChange, holidaysByDate, holidaysReady }) {
  const { profile } = useAuth();
  const isTeacher = profile?.role === 'teacher';
  const todayISO = todayISODate();
  const { classSections, loading: sectionsLoading, error: sectionsError } = useClassSections({ year: selectedYear });
  const { students: yearStudents, loading: studentsLoading } = useStudents({ year: selectedYear });
  const { records: todayRecords, loading: attendanceLoading } = useAttendance({ fromDate: dateISO, toDate: dateISO });

  // View scope (My Classes vs All Classes): same pattern as the Dashboard —
  // teachers default to their homeroom sections and can opt in to all;
  // admins get no toggle and always see every class.

  // null == no client-side filter (admin / non-teacher);
  // [] == teacher with no homeroom assignment.
  const myClassSectionIds = useMemo(() => {
    if (!isTeacher || !profile?.id) return null;
    return (classSections || [])
      .filter(s => s.homeroom_teacher_id === profile.id)
      .map(s => s.id);
  }, [classSections, isTeacher, profile]);
  const hasHomeroom = Array.isArray(myClassSectionIds) && myClassSectionIds.length > 0;

  // Default scope: teachers with a homeroom see "mine"; everyone else "all".
  // A teacher without a homeroom resolves to "all" by derivation, no effect
  // needed to snap the toggle.
  const [viewScope, setViewScope] = useState(() => (isTeacher ? 'mine' : 'all'));
  const activeScope = viewScope === 'mine' && !hasHomeroom ? 'all' : viewScope;
  const scopeToMine = activeScope === 'mine' && hasHomeroom;

  // Sections currently listed, narrowed to the homeroom when scoped.
  const visibleSections = useMemo(() => {
    if (!scopeToMine) return classSections;
    const allow = new Set(myClassSectionIds);
    return (classSections || []).filter(s => allow.has(s.id));
  }, [classSections, myClassSectionIds, scopeToMine]);

  const loading = sectionsLoading || studentsLoading || attendanceLoading;

  // Group students and today's marks by class_section_id so each card can show
  // its student count and how many have been marked.
  const sectionStats = useMemo(() => {
    const studentsBySection = new Map();
    (yearStudents || []).forEach(s => {
      const sid = s.class_section_id;
      if (!sid) return;
      const list = studentsBySection.get(sid) || [];
      list.push(s);
      studentsBySection.set(sid, list);
    });

    const markedStudentIds = new Set();
    (todayRecords || []).forEach(r => {
      if (r.student_id) markedStudentIds.add(r.student_id);
    });

    return (visibleSections || []).map(sec => {
      const sectionStudents = studentsBySection.get(sec.id) || [];
      const total = sectionStudents.length;
      const marked = sectionStudents.filter(s => markedStudentIds.has(s.id)).length;
      return {
        id: sec.id,
        name: sec.name,
        yearNum: sec.year_num,
        teacher: sec.homeroom_teacher?.full_name || 'Unknown',
        color: sec.color || classColors[sec.name],
        wordColor: classWordColor[sec.name] || 'k',
        total,
        marked,
        allMarked: total > 0 && marked === total,
      };
    });
  }, [visibleSections, yearStudents, todayRecords]);

  // H46: the History by day select lists the teacher's own classes, the same
  // sections list the cards use (My Classes scope). The section only renders
  // for teachers, so myClassSectionIds is an array here.
  const historyClasses = useMemo(() => {
    const allow = new Set(myClassSectionIds || []);
    return sectionStats.filter(s => allow.has(s.id));
  }, [sectionStats, myClassSectionIds]);

  return (
    <div className="attendance-page">
      <div className="page-header attendance-header">
        <div>
          <h1>
            <span className="word b">Manual</span>{' '}
            <span className="word k">Attendance</span>
          </h1>
          <p className="page-subtitle">
            {isTeacher
              ? (activeScope === 'mine'
                  ? (selectedYear ? `Your Assigned Classes (Year ${selectedYear})` : `Your Assigned Classes (${sectionStats.length})`)
                  : (selectedYear ? `All Classes (Year ${selectedYear})` : 'All Classes'))
              : (selectedYear ? `Year ${selectedYear}` : 'All Years')} &middot; {dateString}
          </p>
          <div className="attendance-date-pick">
            <label className="attendance-date-label" htmlFor="attendance-date-input">Date</label>
            <input
              id="attendance-date-input"
              type="date"
              className="attendance-date-input"
              max={todayISO}
              value={dateISO}
              onChange={onDateChange}
            />
            {/* TK: one always-true line under the Date box. The native date
                input cannot mark days inside its calendar, so the page says
                it here instead: a quiet "School day", or the holiday's name
                with its date. Hidden only while the holiday list is unknown
                (loading or failed), so the line is never false. */}
            {holidaysReady && (
              holidaysByDate.get(dateISO)
                ? (
                  <p className="attendance-date-day attendance-date-day-holiday">
                    Holiday: {holidaysByDate.get(dateISO)} ({historyDayLabel(dateISO)})
                  </p>
                )
                : <p className="attendance-date-day">School day</p>
            )}
            {dateISO !== todayISO && (
              <p className="attendance-date-hint">
                You are correcting {dateString}. Changes are saved for that day.
              </p>
            )}
          </div>
          {isTeacher && hasHomeroom && (
            <div className="scope-toggle" role="tablist" aria-label="View scope">
              <span className="tape tl" />
              <button
                type="button"
                role="tab"
                aria-selected={activeScope === 'mine'}
                className={`scope-pill ${activeScope === 'mine' ? 'is-active' : ''}`}
                onClick={() => setViewScope('mine')}
              >
                My Classes
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeScope === 'all'}
                className={`scope-pill ${activeScope === 'all' ? 'is-active' : ''}`}
                onClick={() => setViewScope('all')}
              >
                All Classes
              </button>
            </div>
          )}
          {isTeacher && !hasHomeroom && (
            <p className="scope-note">You are not assigned a homeroom — showing all classes</p>
          )}
        </div>
        <div className="attendance-header-icon">
          <ClipboardCheck size={32} />
        </div>
      </div>

      {sectionsError && (
        <div className="card not-found-card">
          <span className="tape tl" />
          <p className="not-found-message">Could not load classes. Please try again.</p>
        </div>
      )}

      {loading && !sectionsError && (
        <div className="class-picker-grid">
          {[0, 1, 2, 3, 4].map(i => (
            <div key={i} className={`class-picker-card reveal reveal-${i + 1}`}>
              <SkeletonCard />
            </div>
          ))}
        </div>
      )}

      {!loading && !sectionsError && sectionStats.length === 0 && (
        <div className="card not-found-card">
          <span className="tape tl" />
          <p className="not-found-message">
            {isTeacher ? 'No assigned class found for your account.' : `No classes found for Year ${selectedYear}.`}
          </p>
        </div>
      )}

      {!loading && !sectionsError && sectionStats.length > 0 && (
        <div className="class-picker-grid">
          {sectionStats.map((cls, i) => (
            <Link
              key={cls.id}
              to={`/dashboard/attendance/${cls.yearNum || selectedYear}/${cls.name}`}
              className={`class-picker-card reveal reveal-${i + 1}`}
              style={{ '--cls-color': cls.color }}
            >
              <span className={`tape ${['tl', 'tr', 'bl', 'br', 'tl'][i % 5]}`} />
              <div className="picker-card-accent" />
              <div className="picker-card-body">
                <h2 className="picker-class-name">
                  <span className={`word ${cls.wordColor}`}>
                    {!selectedYear ? `Year ${cls.yearNum} ` : ''}{cls.name}
                  </span>
                </h2>
                <p className="picker-teacher">{cls.teacher}</p>
                <div className="picker-stats-row">
                  <span className="picker-stat">
                    <Users size={15} />
                    {cls.total} students
                  </span>
                </div>
                {/* Zero-student classes: neutral text, not the 'Not marked'
                    pending badge, which implies a chore still to do. */}
                <div
                  className={
                    cls.total === 0
                      ? 'picker-status'
                      : `picker-status ${cls.allMarked ? 'picker-status-done' : 'picker-status-pending'}`
                  }
                >
                  {cls.total === 0
                    ? 'No students'
                    : cls.marked > 0
                      ? `${cls.marked}/${cls.total} marked`
                      : 'Not marked'}
                </div>
              </div>
              <div className="picker-card-arrow">
                <ChevronRight size={24} />
              </div>
            </Link>
          ))}
        </div>
      )}

      {/* H46: the teacher's day-by-day history, one row per marked day, under
          the class cards. Rendered once the class list has resolved and the
          cards show at least one class; a teacher without a homeroom gets
          the no-class sentence inside instead of the controls. */}
      {isTeacher && !loading && !sectionsError && sectionStats.length > 0 && (
        <HistoryByDay
          classes={historyClasses}
          noHomeroom={!hasHomeroom}
          selectedYear={selectedYear}
          holidaysByDate={holidaysByDate}
        />
      )}
    </div>
  );
}

/* ============================================================
   HISTORY BY DAY (package H46): the teacher's day-by-day list
   ============================================================ */
function HistoryByDay({ classes, noHomeroom, selectedYear, holidaysByDate }) {
  const todayISO = todayISODate();

  // The picked class: defaults to the first one and falls back to it when a
  // year change takes the picked id out of the list. A teacher with a single
  // class never sees the select (classes.length > 1 guard below).
  const [pickedClassId, setPickedClassId] = useState(null);
  const pickedClass = classes.find(c => c.id === pickedClassId) || classes[0] || null;
  const classId = pickedClass ? pickedClass.id : null;

  // The range: the last 30 days up to today by default.
  const [fromDate, setFromDate] = useState(() => isoDaysAgo(29));
  const [toDate, setToDate] = useState(() => todayISODate());

  const { data, loading, error } = useClassAttendanceHistory(classId, fromDate, toDate);

  const handleClassChange = (event) => {
    setPickedClassId(event.target.value);
  };

  // No future dates (the Date box's own rule), and From never lands after To.
  const handleFromChange = (event) => {
    const next = event.target.value;
    if (!next) return;
    const clamped = next > todayISO ? todayISO : next;
    setFromDate(clamped);
    if (clamped > toDate) setToDate(clamped);
  };
  const handleToChange = (event) => {
    const next = event.target.value;
    if (!next) return;
    setToDate(next > todayISO ? todayISO : next);
  };

  const setLastDays = (days) => {
    setFromDate(isoDaysAgo(days - 1));
    setToDate(todayISO);
  };
  const setThisMonth = () => {
    setFromDate(firstOfMonthISO());
    setToDate(todayISO);
  };

  // "Open day" links straight to the class page of that day, the same shape
  // the class cards link with plus the ?date= the class page reads.
  const openDayHref = (date) => (
    `/dashboard/attendance/${pickedClass.yearNum || selectedYear}/${pickedClass.name}?date=${date}`
  );

  // The rows shown, built in the browser; a UTF-8 BOM keeps Excel happy,
  // the same as the Reports export.
  const exportCsv = () => {
    if (!pickedClass || data.length === 0) return;
    const header = ['Date', 'Marked', 'Present', 'Absent', 'Late'].join(',');
    const lines = data.map(day => [
      historyDayLabel(day.date),
      `${day.marked} of ${pickedClass.total} pupils`,
      day.present,
      day.absent,
      day.late,
    ].map(csvCell).join(','));
    const csv = [header].concat(lines).join('\n') + '\n';
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `prism-ai-class-history-${selectedYear || pickedClass.yearNum}-${pickedClass.name}-${fromDate}-to-${toDate}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // A teacher without a homeroom class: the Reports page's no-class sentence.
  if (noHomeroom) {
    return (
      <div className="card attendance-hist">
        <span className="tape tl" />
        <div className="attendance-hist-empty">
          No class is assigned to you yet. Attendance reports appear here once the administrator assigns you a homeroom class.
          <br />
          You can still mark attendance for a class from Manual Attendance.
        </div>
      </div>
    );
  }

  // The option label follows the cards: the year prefix only when the year
  // is not already fixed by the year picker.
  const classOptionLabel = (c) => (selectedYear ? c.name : `Year ${c.yearNum} ${c.name}`);

  return (
    <section className="card attendance-hist" aria-label="History by day">
      <span className="tape tl" />
      <div className="attendance-hist-head">
        <span className="eyebrow attendance-hist-eyebrow">History by day</span>
        <button
          type="button"
          className="btn btn-outline attendance-hist-export"
          onClick={exportCsv}
          disabled={loading || Boolean(error) || data.length === 0}
        >
          <Download size={16} /> Export CSV
        </button>
      </div>
      <div className="attendance-hist-controls">
        {classes.length > 1 && (
          <label className="attendance-hist-field">
            <span className="attendance-hist-label">Class</span>
            <select
              className="attendance-hist-select"
              value={classId || ''}
              onChange={handleClassChange}
            >
              {classes.map(c => (
                <option key={c.id} value={c.id}>{classOptionLabel(c)}</option>
              ))}
            </select>
          </label>
        )}
        <label className="attendance-hist-field">
          <span className="attendance-hist-label">From</span>
          <input
            type="date"
            className="attendance-hist-date"
            max={todayISO}
            value={fromDate}
            onChange={handleFromChange}
          />
        </label>
        <label className="attendance-hist-field">
          <span className="attendance-hist-label">To</span>
          <input
            type="date"
            className="attendance-hist-date"
            max={todayISO}
            value={toDate}
            onChange={handleToChange}
          />
        </label>
        <div className="attendance-hist-quick" role="group" aria-label="Quick ranges">
          <button type="button" className="attendance-hist-quickbtn" onClick={() => setLastDays(7)}>7 days</button>
          <button type="button" className="attendance-hist-quickbtn" onClick={() => setLastDays(30)}>30 days</button>
          <button type="button" className="attendance-hist-quickbtn" onClick={setThisMonth}>This month</button>
        </div>
      </div>

      {loading && (
        <p className="attendance-hist-status">Loading the history...</p>
      )}
      {!loading && error && (
        <p className="attendance-hist-status">Could not load the history. Please try again.</p>
      )}
      {!loading && !error && data.length === 0 && (
        <p className="attendance-hist-status">No marks in this range.</p>
      )}
      {!loading && !error && data.length > 0 && (
        <div className="attendance-hist-tablewrap">
          <table className="attendance-hist-table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Marked</th>
                <th>Present</th>
                <th>Absent</th>
                <th>Late</th>
                <th aria-label="Open day" />
              </tr>
            </thead>
            <tbody>
              {data.map(day => (
                <tr key={day.date}>
                  <td>
                    {historyDayLabel(day.date)}
                    {/* TK: a holiday that carries marks still lists here;
                        its name rides under the date in small print. */}
                    {holidaysByDate.get(day.date) && (
                      <span className="attendance-hist-holiday">
                        {holidaysByDate.get(day.date)}
                      </span>
                    )}
                  </td>
                  <td className="tnum">{day.marked} of {pickedClass.total} pupils</td>
                  <td className="tnum">{day.present}</td>
                  <td className="tnum">
                    {day.absent}
                    {day.automatic > 0 && (
                      <span className="attendance-hist-auto">{' '}({day.automatic} automatic)</span>
                    )}
                  </td>
                  <td className="tnum">{day.late}</td>
                  <td className="attendance-hist-opencell">
                    <Link className="btn btn-outline attendance-hist-open" to={openDayHref(day.date)}>
                      Open day
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="attendance-hist-note">Days without any mark are not listed.</p>
    </section>
  );
}

/* ============================================================
   MARKING VIEW — mark attendance for one class section
   ============================================================ */
function MarkingView({ year, yearNum, className, dateString, dateISO, toast, holidaysByDate }) {
  const { profile, user } = useAuth();
  const isTeacher = profile?.role === 'teacher';

  // Resolve :year + :className -> class section row (we need its id).
  // Validated against the loaded sections, not static constants: while they
  // load the marking skeleton renders below, and only a real match passes.
  const { classSections, loading: sectionsLoading, error: sectionsError } =
    useClassSections({ year: Number.isFinite(yearNum) ? yearNum : undefined });
  const section = useMemo(() => (
    (classSections || []).find(s => s.name === className && s.year_num === yearNum) || null
  ), [classSections, className, yearNum]);
  const classSectionId = section?.id;

  const { students, loading: studentsLoading } = useStudents({ classSectionId });
  const { records: existingRecords, loading: attendanceLoading, refresh: refreshAttendance } = useAttendance({
    date: dateISO,
    classSectionId,
  });
  const { markAttendance, loading: saving } = useMarkAttendance();

  // Derive maps from DB so we don't have to seed via setState in an effect.
  const dbStatuses = useMemo(() => {
    const map = {};
    (existingRecords || []).forEach(r => {
      if (r.student_id) map[r.student_id] = r.status;
    });
    return map;
  }, [existingRecords]);
  const dbRecords = useMemo(() => {
    const map = {};
    (existingRecords || []).forEach(r => {
      if (r.student_id) map[r.student_id] = r;
    });
    return map;
  }, [existingRecords]);
  const dbArrivalTimes = useMemo(() => {
    const map = {};
    (existingRecords || []).forEach(r => {
      if (r.student_id && r.arrival_time) map[r.student_id] = r.arrival_time;
    });
    return map;
  }, [existingRecords]);

  // Local user overrides layered on top of the DB maps.
  const [statusOverrides, setStatusOverrides] = useState({});
  const [arrivalOverrides, setArrivalOverrides] = useState({});
  const [submitted, setSubmitted] = useState(false);
  const [saveProgress, setSaveProgress] = useState({ done: 0, total: 0 });
  // Item 27: set before a second save over records that already exist.
  const [replaceConfirmOpen, setReplaceConfirmOpen] = useState(false);
  // Bulk "Mark All Present" progress (0 total = idle): the same pair the
  // Dashboard's bulk button keeps.
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkProgress, setBulkProgress] = useState({ done: 0, total: 0 });

  // A date change can only come from the picker view (the Date control lives
  // there), which unmounts this view, so a fresh mount always starts from
  // the records loaded for the chosen date: the DB maps below are the
  // starting values and the local overrides begin empty (item 26).

  const statuses = useMemo(
    function mergeStatuses() { return { ...dbStatuses, ...statusOverrides }; },
    [dbStatuses, statusOverrides]
  );
  const arrivalTimes = useMemo(
    function mergeArrivalTimes() { return { ...dbArrivalTimes, ...arrivalOverrides }; },
    [dbArrivalTimes, arrivalOverrides]
  );

  const chosenDateIsPast = dateISO !== todayISODate();
  // TK: the picked date's holiday name, or null on a school day. It drives
  // the warning above the roster; marking a holiday is allowed, never
  // blocked, and marks made on a holiday are kept.
  const holidayName = holidaysByDate.get(dateISO) || null;
  // FX1b: the bulk button shows for any date the page can hold (today or a
  // past day from the picker); a future date never shows it. The page's own
  // guards already keep dateISO at today or earlier, this mirrors that rule
  // at the button.
  const dateIsFuture = dateISO > todayISODate();

  // D3: recognise records written by the camera. The camera write stores
  // marked_by null (server.js, notes "AI detection from ...") while every
  // teacher write stores the user id (useMarkAttendance), the same signal
  // the Dashboard already relies on. Such a row is locked today: its mark
  // came from the camera and must not be overwritten from this page. Past
  // days stay correctable through the replace confirm (items 26/27), so
  // the map only applies to the chosen day when it is today.
  // Package E: marked_by null alone is no longer the camera signal, because
  // the notices service also writes marked_by null rows. The camera is told
  // apart by its notes prefix, and automatic rows get their own map below:
  // they are NOT locked, the teacher corrects them right here.
  const cameraMarked = useMemo(() => {
    if (chosenDateIsPast) return {};
    const map = {};
    (existingRecords || []).forEach(r => {
      if (
        r.student_id &&
        !r.marked_by &&
        (r.notes || '').startsWith(CAMERA_NOTE_PREFIX)
      ) map[r.student_id] = r;
    });
    return map;
  }, [existingRecords, chosenDateIsPast]);

  // Package E: the automatic absent row (marked_by null, notes starting
  // with AUTO_ABSENT_NOTE_PREFIX) is NOT locked: nobody submitted it and
  // the teacher corrects it right here, so it gets its own map and none of
  // the camera restrictions.
  const autoMarked = useMemo(() => {
    if (chosenDateIsPast) return {};
    const map = {};
    (existingRecords || []).forEach(r => {
      if (
        r.student_id &&
        !r.marked_by &&
        (r.notes || '').startsWith(AUTO_ABSENT_NOTE_PREFIX)
      ) map[r.student_id] = r;
    });
    return map;
  }, [existingRecords, chosenDateIsPast]);

  // D-J1-1: the local `submitted` flag below is client-only state, so a page
  // reload silently unlocked a submitted class-day (marks persisted, Submit
  // re-enabled). Submit is only reachable once every student is marked, and
  // it persists every marked student, so "every student in the class has a
  // DB record for this date" is exactly the persisted submitted state. The
  // page already fetches those records, so derive the lock from them.
  // Package E: an automatic absent row (notes "Automatically marked absent",
  // written by the notices service with marked_by null) does not count toward
  // this lock: nobody submitted it, and when automatic rows are the only
  // marks of the day the class must stay correctable. A camera-marked
  // class-day still locks exactly as before. There is one row per student
  // and date, so "has a record and it is not automatic" is safe.
  const dbSubmitted = useMemo(
    function deriveSubmittedFromDb() {
      return students.length > 0 && students.every(s => {
        const record = dbRecords[s.id];
        return Boolean(record) && autoMarked[s.id] == null;
      });
    },
    [students, dbRecords, autoMarked]
  );
  // Locked either because the teacher just submitted this visit or, for
  // TODAY only, because this class-day was already submitted earlier (DB
  // state). Supervisor decision, package A2: the D-J1-1 hard lock is lifted
  // for a PAST date so a fully marked past day can be corrected (item 26);
  // the replace confirm below then guards every re-save over existing
  // records, so nothing is overwritten silently (item 27). Today is
  // unchanged: locked = submitted || dbSubmitted.
  const locked = submitted || (!chosenDateIsPast && dbSubmitted);

  const setStudentStatus = (studentId, status) => {
    setStatusOverrides(prev => ({ ...prev, [studentId]: status }));
    setArrivalOverrides(prev => {
      if (status === 'absent') {
        return { ...prev, [studentId]: null };
      }
      if (arrivalTimes[studentId]) return prev;
      return { ...prev, [studentId]: nowAsHHMMSS() };
    });
    if (submitted) setSubmitted(false);
  };

  if (sectionsError && !section) {
    return (
      <div className="attendance-page">
        <div className="page-header attendance-header">
          <div>
            <Link to="/dashboard/attendance" className="back-link">
              <ArrowLeft size={20} />
            </Link>
            <h1>
              <span className="word k">Attendance</span>{' '}
              <span className="dash-sep">&mdash;</span>{' '}
              <span className={`word ${classWordColor[className] || 'k'}`}>{className}</span>
            </h1>
            <p className="page-subtitle">Year {yearNum} &middot; {dateString}</p>
          </div>
        </div>
        <div className="card not-found-card">
          <span className="tape tl" />
          <p className="not-found-message">
            Could not load classes. Please try again.
          </p>
          <Link to="/dashboard/attendance" className="btn btn-primary">
            <ArrowLeft size={16} /> Back to Classes
          </Link>
        </div>
      </div>
    );
  }

  if (!sectionsLoading && !section) {
    if (isTeacher) {
      return (
        <div className="attendance-page">
          <div className="page-header attendance-header">
            <div>
              <Link to="/dashboard/attendance" className="back-link">
                <ArrowLeft size={20} />
              </Link>
              <h1>
                <span className="word r">Access</span>{' '}
                <span className="word k">Restricted</span>
              </h1>
              <p className="page-subtitle">Year {yearNum || year} &middot; {className}</p>
            </div>
          </div>
          <div className="card not-found-card">
            <span className="tape tl" />
            <UserX size={48} style={{ margin: '0 auto 12px', opacity: 0.6, display: 'block' }} />
            <h3>Attendance Access Restricted</h3>
            <p className="not-found-message">
              You are not assigned to Year {yearNum || year} {className}. Teachers can only record and view attendance for their assigned class.
            </p>
            <Link to="/dashboard/attendance" className="btn btn-primary" style={{ marginTop: '16px' }}>
              <ArrowLeft size={16} /> Back to My Class
            </Link>
          </div>
        </div>
      );
    }

    return (
      <div className="attendance-page">
        <div className="page-header attendance-header">
          <div>
            <Link to="/dashboard/attendance" className="back-link">
              <ArrowLeft size={20} />
            </Link>
            <h1>
              <span className="word r">Class</span>{' '}
              <span className="word k">Not Found</span>
            </h1>
            <p className="page-subtitle">The class "{className}" (Year {year}) does not exist.</p>
          </div>
        </div>
        <div className="card not-found-card">
          <span className="tape tl" />
          <p className="not-found-message">
            Please go back and select a valid class from the list.
          </p>
          <Link to="/dashboard/attendance" className="btn btn-primary">
            <ArrowLeft size={16} /> Back to Classes
          </Link>
        </div>
      </div>
    );
  }

  const totalStudents = students.length;
  const markedCount = students.filter(s => statuses[s.id]).length;
  const allMarked = totalStudents > 0 && markedCount === totalStudents;

  const wordColor = classWordColor[className] || 'k';
  const clsColor = section?.color || classColors[className];

  const saveMarks = async (rows) => {
    setSaveProgress({ done: 0, total: rows.length });

    let failed = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const s = rows[i];
      const status = statuses[s.id];
      const payload = {
        studentId: s.id,
        date: dateISO,
        status,
        arrivalTime: status === 'absent' ? null : (arrivalTimes[s.id] || null),
      };
      const { error: saveError } = await markAttendance(payload);
      if (saveError) failed += 1;
      setSaveProgress({ done: i + 1, total: rows.length });
    }

    if (failed > 0) {
      toast(
        `Saved ${rows.length - failed} of ${rows.length} — ${failed} failed. Please retry.`,
        'error'
      );
    } else {
      // Package E: an untouched automatic row skipped by the toSave filter
      // (handleSubmit) stays in the class after this save and the records
      // refresh, and dbSubmitted does not count it, so the saved truth stays
      // correctable. The page must match it: it locks only when no pupil
      // still has an automatic row whose own status equals the status this
      // save would have written for them (the same two values the toSave
      // filter compares), otherwise Submitted and disabled buttons would
      // contradict the unlocked DB state until a reload.
      const untouchedAutoRemains = students.some(s => {
        const autoRecord = autoMarked[s.id];
        return Boolean(autoRecord) && statuses[s.id] === autoRecord.status;
      });
      if (!untouchedAutoRemains) setSubmitted(true);
      // Item 28: pupils without a student id are skipped, never counted as
      // failures; the success message names them when there were any.
      const skippedCount = students.filter(s => statuses[s.id] && !s.id).length;
      if (skippedCount > 0) {
        toast(
          `Saved for ${rows.length} pupils. ${skippedCount} pupils without an id were skipped.`,
          'success'
        );
      } else {
        toast(
          `Attendance for ${className} saved — ${markedCount}/${totalStudents} marked`,
          'success'
        );
      }
      setStatusOverrides({});
      setArrivalOverrides({});
      refreshAttendance();
    }
  };

  const handleSubmit = async () => {
    if (saving) return;

    // Item 28: a row without a student id cannot be saved; it is skipped and
    // every row that can be saved still goes through, so the save never
    // fails as a whole because of one pupil.
    // D3: rows already marked by the camera are skipped here too, so the
    // submit never overwrites a camera mark even though the row counts as
    // marked in the summary above.
    // Package E: an untouched automatic row is the system's record; saving
    // it would turn it into a teacher mark nobody made. It is skipped only
    // while the status the save would write (statuses[s.id], the same source
    // saveMarks uses) is still the automatic row's own status; a row the
    // teacher changed (status differs) is saved as today. Skipping it here
    // also keeps its note and its non-locking role after the refresh below.
    const toSave = students.filter(s => {
      if (!statuses[s.id] || !s.id || cameraMarked[s.id]) return false;
      const autoRecord = autoMarked[s.id];
      if (autoRecord && statuses[s.id] === autoRecord.status) return false;
      return true;
    });
    if (toSave.length === 0) return;

    // Item 27: a second save over an already saved class-day is never
    // silent. For a past date, any record for this class and date asks
    // first; only Replace reaches the save. Today stays one save: the
    // camera may already have written rows for today, so the normal first
    // manual save of today must not open this dialog.
    if (chosenDateIsPast && (existingRecords || []).length > 0) {
      setReplaceConfirmOpen(true);
      return;
    }

    await saveMarks(toSave);
  };

  // FX1b: bulk "Mark All Present" for this class, copied from the
  // Dashboard's handleMarkAllPresent (P1). Only the scope differs: the
  // roster is this class's students, the write date is the page's dateISO
  // (today or a past day from the picker), and the audit metadata keeps the
  // Dashboard's classFilter key with this page's classSectionId as value.
  const handleMarkAllPresent = async () => {
    if (bulkBusy) return;
    const roster = students;
    if (roster.length === 0) {
      toast('No students in this view yet — nothing to mark', 'info');
      return;
    }
    // The Dashboard's wording for a fully named class, filled from this
    // page's own props.
    const scopeLabel = `all students in Year ${yearNum} ${className}`;
    // D3: a record with no marker (marked_by empty) is a camera check-in,
    // the same signal the Dashboard's bulk write skips. Package E: an
    // automatic absent row is NOT camera work, so it is not skipped and
    // this write overwrites it like any teacher row.
    const cameraMarkedIds = new Set(
      (existingRecords || [])
        .filter(r => !r.marked_by && !(r.notes || '').startsWith(AUTO_ABSENT_NOTE_PREFIX))
        .map(r => r.student_id)
    );
    const skippedCount = roster.filter(s => cameraMarkedIds.has(s.id)).length;
    // The date word follows the acted-on date: "today" only when the page
    // holds today, the chosen date in words for a past day.
    const dateWord = dateISO === todayISODate() ? 'today' : dateString;
    const confirmed = window.confirm(
      skippedCount > 0
        ? `Mark ${scopeLabel} present for ${dateWord} (${roster.length} student${roster.length === 1 ? '' : 's'})? ${skippedCount} ${skippedCount === 1 ? 'student was' : 'students were'} already marked by the camera today and will be skipped. This overwrites any other existing status.`
        : `Mark ${scopeLabel} present for ${dateWord} (${roster.length} student${roster.length === 1 ? '' : 's'})? This overwrites any existing status.`
    );
    if (!confirmed) return;

    setBulkBusy(true);
    setBulkProgress({ done: 0, total: roster.length });

    // Keep any existing arrival time (e.g. an earlier AI check-in) when the
    // record already exists; new rows start with no arrival time.
    const arrivalByStudent = new Map(
      (existingRecords || []).map(r => [r.student_id, r.arrival_time ?? null])
    );

    // Intentional: everyone is stamped 'present' regardless of arrival time;
    // late status is only derived on the AI camera path. No client marked_at
    // (defect L8, same rule as useMarkAttendance): the column's DB default
    // stamps server time on insert. Camera check-ins are not in rows, so
    // their mark for this date stays as is.
    const rows = roster
      .filter(s => !cameraMarkedIds.has(s.id))
      .map(s => ({
        student_id: s.id,
        date: dateISO,
        status: 'present',
        arrival_time: arrivalByStudent.get(s.id) ?? null, // keep any AI check-in time
        notes: 'Marked all present (bulk)',
        marked_by: user ? user.id : null,
      }));

    // Chunked upsert so one oversized payload can't fail the whole batch;
    // savedIds lets the notifications below go out for real successes only.
    const CHUNK = 50;
    const savedIds = [];
    let ok = 0;
    let failed = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      const { error: upsertError } = await supabase
        .from('attendance_records')
        .upsert(chunk, { onConflict: 'student_id,date' });
      if (upsertError) {
        failed += chunk.length;
        console.error('Mark All Present: chunk failed', upsertError);
      } else {
        ok += chunk.length;
        chunk.forEach(r => savedIds.push(r.student_id));
      }
      setBulkProgress({ done: Math.min(i + CHUNK, rows.length), total: rows.length });
    }

    // One audit row for the whole action. classFilter keeps the Dashboard's
    // metadata key; the value here is this page's classSectionId.
    const { error: auditError } = await supabase.from('audit_logs').insert({
      actor_id: user ? user.id : null,
      action: 'attendance.bulk_present',
      metadata: { count: ok, classFilter: classSectionId },
    });
    if (auditError) console.warn('Mark All Present: audit log insert failed:', auditError.message);

    // Fire-and-forget notification fanout: one row per recipient per saved
    // student (homeroom teacher + every linked parent). Failures are
    // logged, never surfaced to the caller. homeroom_teacher_id rides in
    // on useStudents' class_section embed.
    if (savedIds.length > 0) {
      (async () => {
        try {
          const { data: links, error: linkError } = await supabase
            .from('parent_students')
            .select('student_id, parent_id')
            .in('student_id', savedIds);
          if (linkError) throw linkError;

          const parentsByStudent = new Map();
          (links || []).forEach((l) => {
            if (!l.parent_id) return;
            if (!parentsByStudent.has(l.student_id)) parentsByStudent.set(l.student_id, []);
            parentsByStudent.get(l.student_id).push(l.parent_id);
          });

          const actorName = profile?.full_name || user?.email || 'Staff';
          const rosterById = new Map(roster.map(s => [s.id, s]));
          const notifRows = [];
          for (const sid of savedIds) {
            const s = rosterById.get(sid);
            if (!s) continue;
            const recipients = new Set();
            if (s.class_section?.homeroom_teacher_id) recipients.add(s.class_section.homeroom_teacher_id);
            (parentsByStudent.get(sid) || []).forEach((pid) => recipients.add(pid));
            recipients.forEach((rid) => notifRows.push({
              recipient_id: rid,
              scope: 'user',
              type: 'attendance',
              title: `${s.full_name} marked present`,
              body: `Marked all present (bulk) by ${actorName} on ${dateISO}.`,
            }));
          }
          if (notifRows.length === 0) return;
          const { error: nErr } = await supabase.from('notifications').insert(notifRows);
          if (nErr) console.warn('[Mark All Present notification fanout] insert failed:', nErr.message);
        } catch (e) {
          console.warn('[Mark All Present notification fanout] failed:', e);
        }
      })();
    }

    setBulkBusy(false);
    setBulkProgress({ done: 0, total: 0 });

    if (failed === 0) {
      toast(
        skippedCount > 0
          ? `Marked ${ok} student${ok === 1 ? '' : 's'} present. ${skippedCount} ${skippedCount === 1 ? 'was' : 'were'} skipped: the camera marked them today.`
          : `Marked ${ok} student${ok === 1 ? '' : 's'} present`,
        'success'
      );
    } else if (ok > 0) {
      toast(`Marked ${ok} present, but ${failed} could not be saved — please try again`, 'warning');
    } else {
      toast('Could not mark anyone present — please try again', 'error');
    }
    if (ok > 0 && refreshAttendance) refreshAttendance();
  };

  const initialLoading = sectionsLoading || studentsLoading || attendanceLoading;

  return (
    <div className="attendance-page">
      <div className="page-header attendance-header marking-header">
        <div className="marking-header-left">
          <Link to="/dashboard/attendance" className="back-link">
            <ArrowLeft size={22} />
          </Link>
          <div>
            <h1>
              <span className="word k">Attendance</span>{' '}
              <span className="dash-sep">&mdash;</span>{' '}
              <span className={`word ${wordColor}`}>{className}</span>
            </h1>
            <p className="page-subtitle">Manual Attendance &middot; Year {yearNum} &middot; {dateString}</p>
          </div>
        </div>
        <div className="marking-header-right">
          <span className="marking-summary mono">
            {saving
              ? `Saving ${saveProgress.done}/${saveProgress.total}`
              : `${markedCount} of ${totalStudents} marked`}
          </span>
          {/* FX1b: bulk button beside Submit; the page's guards keep dateISO
              at today or earlier, so only a future date hides it. */}
          {!dateIsFuture && (
            <button className="btn btn-outline" onClick={handleMarkAllPresent} disabled={bulkBusy}>
              <UserCheck size={16} /> {bulkBusy ? `Marking ${bulkProgress.done}/${bulkProgress.total}...` : 'Mark All Present'}
            </button>
          )}
          <button
            className={`btn ${locked ? 'btn-outline' : 'btn-green'} btn-submit`}
            disabled={!allMarked || locked || saving}
            onClick={handleSubmit}
          >
            {locked ? (
              <><Check size={16} /> Submitted</>
            ) : saving ? (
              <><Clock size={16} /> Saving&hellip;</>
            ) : (
              <><ClipboardCheck size={16} /> Submit</>
            )}
          </button>
        </div>
      </div>

      <div className="marking-progress-wrap">
        <div className="marking-progress-track">
          <div
            className="marking-progress-fill"
            style={{
              width: `${totalStudents > 0 ? (markedCount / totalStudents) * 100 : 0}%`,
              background: clsColor,
            }}
          />
        </div>
        <span className="marking-progress-label mono">
          {totalStudents > 0 ? Math.round((markedCount / totalStudents) * 100) : 0}%
        </span>
      </div>

      {initialLoading && (
        <div className="student-list">
          {[0, 1, 2, 3, 4].map(i => (
            <div key={i} className={`student-slip reveal reveal-${i + 1}`}>
              <SkeletonCard />
            </div>
          ))}
        </div>
      )}

      {!initialLoading && totalStudents === 0 && (
        <div className="card not-found-card">
          <span className="tape tl" />
          <p className="not-found-message">No students are enrolled in this class yet.</p>
        </div>
      )}

      {/* TK: the holiday warning sits above the roster, shown once the
          marking controls for the date are showing. It warns only: the
          teacher may still mark a holiday, so there is no confirm dialog
          and no refusal here. */}
      {!initialLoading && totalStudents > 0 && holidayName && (
        <p className="attendance-holiday-warning">
          This date is a holiday ({holidayName}). Marks made here are kept.
        </p>
      )}

      {!initialLoading && totalStudents > 0 && (
        <div className="student-list">
          {students.map((student, idx) => {
            const status = statuses[student.id] || null;
            const fullName = student.full_name || '';
            const initials = fullName.split(' ').map(n => n[0]).filter(Boolean).join('').slice(0, 2).toUpperCase();
            const genderLabel = (student.gender || '').toLowerCase().startsWith('f') ? 'Female' : 'Male';
            const time = status && status !== 'absent' ? formatArrivalTime(arrivalTimes[student.id]) : null;
            // D3: provenance of today's mark when it came from the camera.
            const cameraRecord = cameraMarked[student.id] || null;
            const cameraTime = cameraRecord && cameraRecord.arrival_time
              ? formatArrivalTime(cameraRecord.arrival_time)
              : null;
            // Package E: provenance of an automatic absent row. Its buttons
            // stay enabled (the teacher corrects it here); the note below
            // shows only while the displayed status is still the automatic
            // one, so it never contradicts a mark the teacher just changed.
            const autoRecord = autoMarked[student.id] || null;
            const autoNoteVisible = Boolean(autoRecord) && status === autoRecord.status;
            const autoTime = autoRecord ? autoAbsentTime(autoRecord.notes) : '';
            const avatarColors = ['r', 'y', 'b', 'g', 'o'];
            const avatarColor = avatarColors[idx % avatarColors.length];
            const tapeSpots = ['tl', 'tr', 'br', 'bl'];

            return (
              <div
                key={student.id}
                className={`student-slip reveal reveal-${Math.min(idx + 1, 6)} ${status ? `slip-marked slip-${status}` : ''}`}
              >
                <span className={`tape ${tapeSpots[idx % tapeSpots.length]}`} />
                <div className="slip-left">
                  <div className={`avatar ${avatarColor} slip-avatar`}>
                    {initials || '?'}
                  </div>
                  <div className="slip-info">
                    <h3 className="slip-name">{fullName}</h3>
                    <p className="slip-meta mono">
                      {genderLabel}
                    </p>
                    {time && (
                      <span className="slip-time mono">
                        <Clock size={12} /> {time}
                      </span>
                    )}
                  </div>
                </div>
                <div className="slip-right">
                  <div className="toggle-group">
                    {/* D3: a camera-written row keeps its buttons visible but
                        disabled; the note below says where the mark is from.
                        Package E: an automatic absent row is not disabled, its
                        buttons work so the teacher can correct it. */}
                    <button
                      className={`toggle-btn toggle-present ${status === 'present' ? 'active' : ''}`}
                      onClick={() => !locked && !saving && !cameraRecord && setStudentStatus(student.id, 'present')}
                      disabled={locked || saving || Boolean(cameraRecord)}
                      aria-label="Mark present"
                    >
                      <Check size={16} />
                      <span>Present</span>
                    </button>
                    <button
                      className={`toggle-btn toggle-absent ${status === 'absent' ? 'active' : ''}`}
                      onClick={() => !locked && !saving && !cameraRecord && setStudentStatus(student.id, 'absent')}
                      disabled={locked || saving || Boolean(cameraRecord)}
                      aria-label="Mark absent"
                    >
                      <X size={16} />
                      <span>Absent</span>
                    </button>
                    <button
                      className={`toggle-btn toggle-late ${status === 'late' ? 'active' : ''}`}
                      onClick={() => !locked && !saving && !cameraRecord && setStudentStatus(student.id, 'late')}
                      disabled={locked || saving || Boolean(cameraRecord)}
                      aria-label="Mark late"
                    >
                      <Clock size={16} />
                      <span>Late</span>
                    </button>
                  </div>
                </div>
                {cameraRecord && (
                  <div className="slip-camera-note">
                    <p className="slip-camera-line">
                      {`Marked ${status} by the camera${cameraTime ? ` at ${cameraTime}` : ''}`}
                    </p>
                    <p className="slip-camera-line">
                      {"To change it, use Edit today's record on the pupil's page."}
                    </p>
                  </div>
                )}
                {autoNoteVisible && (
                  <div className="slip-auto-note">
                    <p className="slip-camera-line">
                      {`Marked absent automatically${autoTime ? ` (no mark by ${autoTime})` : ''}. Change it here if the pupil is in school.`}
                    </p>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Item 27: nothing is overwritten without this confirm. */}
      {replaceConfirmOpen && (
        <div className="attendance-confirm-backdrop" role="presentation">
          <div
            className="attendance-confirm-card"
            role="dialog"
            aria-modal="true"
            aria-label="Replace saved marks"
          >
            <span className="tape tl" />
            <p className="attendance-confirm-message">
              This class was already saved for {dateString}. Save again and replace the earlier marks?
            </p>
            <div className="attendance-confirm-actions">
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => setReplaceConfirmOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-green"
                onClick={() => {
                  setReplaceConfirmOpen(false);
                  saveMarks(students.filter(s => statuses[s.id] && s.id));
                }}
              >
                Replace
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
