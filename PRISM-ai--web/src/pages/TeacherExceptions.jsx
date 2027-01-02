import { useState, useMemo } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { Download } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import useTeacherExceptions from '../hooks/useTeacherExceptions';
import './TeacherExceptions.css';

// Package TB (teacher feature B): the teacher's "Late and absent" list.
// One list of every LATE and ABSENT mark in a date range across every
// class the teacher rule allows (RLS scopes both queries, the page never
// widens it). An administrator who loads the page is sent to
// /dashboard?denied=1 the way Attendance.jsx does (an early return with
// Navigate, after all hooks).

// YYYY-MM-DD in local timezone.
function todayISODate() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// YYYY-MM-DD n days before today, in local time.
function isoDaysAgo(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// YYYY-MM-DD of the first day of the current month, in local time.
function firstOfMonthISO() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  return `${d.getFullYear()}-${m}-01`;
}

// "Tue, 29 December 2026" from a YYYY-MM-DD string. Parsed piece by piece
// in local time so the spoken date never shifts a day (the pages' helper
// style, as on History by day).
function dayLabel(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const weekday = date.toLocaleDateString('en-GB', { weekday: 'short' });
  const month = date.toLocaleDateString('en-GB', { month: 'long' });
  return `${weekday}, ${d} ${month} ${y}`;
}

// arrival_time stored as 'HH:MM:SS' or 'HH:MM', rendered as 'HH:MM AM/PM'.
function formatArrivalTime(isoOrTimeString) {
  if (!isoOrTimeString) return null;
  const parts = String(isoOrTimeString).split(':');
  if (parts.length < 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  const ampm = h < 12 ? 'AM' : 'PM';
  const displayHour = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${String(displayHour).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`;
}

// The count line's range word: the quick ranges get their own words,
// anything else states its length.
function rangeLabel(fromDate, toDate) {
  const today = todayISODate();
  if (toDate === today && fromDate === isoDaysAgo(6)) return 'in 7 days';
  if (toDate === today && fromDate === isoDaysAgo(29)) return 'in 30 days';
  if (toDate === today && fromDate === firstOfMonthISO()) return 'this month';
  const [fy, fm, fd] = fromDate.split('-').map(Number);
  const [ty, tm, td] = toDate.split('-').map(Number);
  const days = Math.round(
    (new Date(ty, tm - 1, td) - new Date(fy, fm - 1, fd)) / 86400000
  ) + 1;
  return `in ${days} ${days === 1 ? 'day' : 'days'}`;
}

// Who marked the row, from the hook's source classification (the notes
// prefixes, then the marker). Camera and automatic rows carry no marker id.
function markedByText(row) {
  if (row.source === 'camera') return 'AI camera';
  if (row.source === 'auto') return 'System';
  if (row.source === 'teacher') return row.markedByName || 'Staff';
  return 'Not recorded';
}

// One CSV field, quoted only when the value needs it (the History by day
// export's helper).
function csvCell(value) {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export default function TeacherExceptions() {
  const { profile } = useAuth();
  const isTeacher = profile?.role === 'teacher';

  // The range: the last 7 days up to today by default (the brief's rule),
  // with the quick buttons of History by day.
  const [fromDate, setFromDate] = useState(() => isoDaysAgo(6));
  const [toDate, setToDate] = useState(() => todayISODate());
  // Filters: class (default All my classes) and status (late, absent, both).
  const [classFilter, setClassFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('both');

  const { data: rows, classes, loading, error } = useTeacherExceptions({ fromDate, toDate });

  // The rows shown: class and status narrow the fetched set in the browser;
  // the date range went into the query itself.
  const filteredRows = useMemo(function filterRows() {
    return (rows || []).filter(function keep(r) {
      const inClass = classFilter === 'all' || r.classId === classFilter;
      const inStatus = statusFilter === 'both' || r.status === statusFilter;
      return inClass && inStatus;
    });
  }, [rows, classFilter, statusFilter]);

  // The count line counts the filtered list, so it always matches the table.
  const counts = useMemo(function countRows() {
    return {
      late: filteredRows.filter(function isLate(r) { return r.status === 'late'; }).length,
      absent: filteredRows.filter(function isAbsent(r) { return r.status === 'absent'; }).length,
    };
  }, [filteredRows]);

  // All hooks sit above this line: the role redirect comes last, exactly
  // the way Attendance.jsx keeps its own Navigate after every hook.
  if (!isTeacher) {
    return <Navigate to="/dashboard?denied=1" replace />;
  }

  // No future dates (the Date box's own rule), and From never lands after To.
  const handleFromChange = (event) => {
    const next = event.target.value;
    if (!next) return;
    const clamped = next > toDate ? toDate : next;
    setFromDate(clamped);
  };
  const handleToChange = (event) => {
    const next = event.target.value;
    if (!next) return;
    const clamped = next > todayISODate() ? todayISODate() : next;
    setToDate(clamped);
    if (clamped < fromDate) setFromDate(clamped);
  };
  const setLastDays = (days) => {
    setFromDate(isoDaysAgo(days - 1));
    setToDate(todayISODate());
  };
  const setThisMonth = () => {
    setFromDate(firstOfMonthISO());
    setToDate(todayISODate());
  };

  // A class id can vanish from the rule list between loads; fall back to
  // all classes instead of showing a blank select.
  const activeClassFilter = classes.some(function known(c) { return c.id === classFilter; })
    ? classFilter
    : 'all';

  // The export: the page's CSV pattern (as on History by day), one row per
  // mark, the same filtered list the table shows. A UTF-8 BOM keeps Excel
  // happy.
  const exportCsv = () => {
    if (filteredRows.length === 0) return;
    const header = ['Date', 'Pupil', 'Class', 'Status', 'Arrival', 'Note', 'Marked by'].join(',');
    const lines = filteredRows.map(function toLine(r) {
      return [
        dayLabel(r.date),
        r.studentName,
        r.className,
        r.status === 'late' ? 'Late' : 'Absent',
        r.status === 'late' ? (formatArrivalTime(r.arrivalTime) || '') : '',
        r.notes,
        markedByText(r),
      ].map(csvCell).join(',');
    });
    const csv = [header].concat(lines).join('\n') + '\n';
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `prism-ai-late-absent-${fromDate}-to-${toDate}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="texc-page">
      <div className="page-header texc-header">
        <div>
          <h1>
            <span className="word r">Late</span>{' '}
            <span className="word k">and</span>{' '}
            <span className="word o">Absent</span>
          </h1>
          <p className="page-subtitle">
            Every late and absent mark in your classes, newest first.
          </p>
        </div>
        <div className="texc-count-line mono">
          {counts.late} late, {counts.absent} absent {rangeLabel(fromDate, toDate)}
        </div>
      </div>

      <section className="card texc-card" aria-label="Late and absent list">
        <span className="tape tl" />
        <div className="texc-head">
          <span className="eyebrow texc-eyebrow">Late and absent list</span>
          <button
            type="button"
            className="btn btn-outline texc-export"
            onClick={exportCsv}
            disabled={loading || Boolean(error) || filteredRows.length === 0}
          >
            <Download size={16} /> Export CSV
          </button>
        </div>

        <div className="texc-controls">
          <label className="texc-field">
            <span className="texc-label">Class</span>
            <select
              className="texc-select"
              value={activeClassFilter}
              onChange={(e) => setClassFilter(e.target.value)}
            >
              <option value="all">All my classes</option>
              {classes.map(c => (
                <option key={c.id} value={c.id}>{c.label}</option>
              ))}
            </select>
          </label>
          <label className="texc-field">
            <span className="texc-label">Status</span>
            <select
              className="texc-select"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="both">Late and absent</option>
              <option value="late">Late</option>
              <option value="absent">Absent</option>
            </select>
          </label>
          <label className="texc-field">
            <span className="texc-label">From</span>
            <input
              type="date"
              className="texc-date"
              max={todayISODate()}
              value={fromDate}
              onChange={handleFromChange}
            />
          </label>
          <label className="texc-field">
            <span className="texc-label">To</span>
            <input
              type="date"
              className="texc-date"
              max={todayISODate()}
              value={toDate}
              onChange={handleToChange}
            />
          </label>
          <div className="texc-quick" role="group" aria-label="Quick ranges">
            <button type="button" className="texc-quickbtn" onClick={() => setLastDays(7)}>7 days</button>
            <button type="button" className="texc-quickbtn" onClick={() => setLastDays(30)}>30 days</button>
            <button type="button" className="texc-quickbtn" onClick={setThisMonth}>This month</button>
          </div>
        </div>

        {loading && (
          <p className="texc-status">Loading the list...</p>
        )}
        {!loading && error && (
          <p className="texc-status">Could not load the marks. Please try again.</p>
        )}
        {!loading && !error && classes.length === 0 && (
          <div className="texc-empty">
            No class is assigned to you yet. Late and absent marks appear here once the administrator assigns you a homeroom class or a subject year.
          </div>
        )}
        {!loading && !error && classes.length > 0 && filteredRows.length === 0 && (
          <p className="texc-status">No late or absent marks in this range.</p>
        )}
        {!loading && !error && filteredRows.length > 0 && (
          <div className="texc-tablewrap">
            <table className="texc-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Pupil</th>
                  <th>Class</th>
                  <th>Status</th>
                  <th>Arrival</th>
                  <th>Note</th>
                  <th>Marked by</th>
                </tr>
              </thead>
              <tbody>
                {filteredRows.map(r => (
                  <tr key={r.id || `${r.studentId}-${r.date}-${r.status}`}>
                    <td>{dayLabel(r.date)}</td>
                    <td>
                      {r.studentId
                        ? <Link to={`/dashboard/students/${r.studentId}`} className="pencil-link">{r.studentName}</Link>
                        : r.studentName}
                    </td>
                    <td>{r.className}</td>
                    <td>
                      {r.status === 'late'
                        ? <span className="badge badge-late">Late</span>
                        : <span className="badge badge-absent">Absent</span>}
                    </td>
                    <td className="tnum">
                      {r.status === 'late' ? (formatArrivalTime(r.arrivalTime) || 'Not recorded') : ''}
                    </td>
                    <td className="texc-notecell">{r.notes || ''}</td>
                    <td>{markedByText(r)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
