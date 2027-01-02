import { useMemo, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { CalendarRange, Download, FileText, Users } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import useTeacherTermExport from '../hooks/useTeacherTermExport';
import { SkeletonCard } from '../components/Skeleton';
import './TermExport.css';

// Package TL (feature L): "One file for the term". The page previews what the
// file will hold before it is made (the term's first and last day with marks,
// the teacher's classes, the pupil count and the day-row count), then builds
// ONE CSV in the browser, one row per pupil per day with a mark. Teachers
// only: an administrator who opens the address is sent to the dashboard with
// the role notice, the way Attendance.jsx sends them.

// The notice run stamps rows it marks by itself with this prefix (see
// server/attendance-notices.js). Their marked_by is null, so without this
// check they would be read as camera check-ins, which they are not.
const AUTO_ABSENT_NOTE_PREFIX = 'Automatically marked absent';

// YYYY-MM-DD in local time (the same helper shape the other pages use).
function todayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// "Tue, 29 December 2026" from a YYYY-MM-DD string. Parsed piece by piece in
// local time so the spoken date never shifts a day (the same parsing as the
// History by day labels).
function dateWords(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const weekday = date.toLocaleDateString('en-GB', { weekday: 'short' });
  const month = date.toLocaleDateString('en-GB', { month: 'long' });
  return `${weekday}, ${d} ${month} ${y}`;
}

// One CSV field, quoted only when the value needs it (the Attendance page's
// same helper).
function csvCell(value) {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// Who made the mark: the marker's name when a person made it; a row with no
// marker is a camera check-in ("AI detection" note) or an automatic absent
// row, the same three-way read the admin export uses in server/server.js.
function markerLabel(record) {
  if (record.marker?.full_name) return record.marker.full_name;
  return (record.notes ?? '').startsWith(AUTO_ABSENT_NOTE_PREFIX) ? 'automatic' : 'camera';
}

export default function TermExport() {
  const { profile } = useAuth();
  const isTeacher = profile?.role === 'teacher';
  const { data, loading, error, refresh } = useTeacherTermExport();

  // Class filter: 'all' (All my classes) or one class_sections id.
  const [classFilter, setClassFilter] = useState('all');
  // Date range. The overrides start empty and fall back to the term bounds,
  // so the default range is always the whole term found; clearing a field
  // returns that side to the term bound.
  const [fromOverride, setFromOverride] = useState('');
  const [toOverride, setToOverride] = useState('');
  // The line the page shows after a download.
  const [madeMessage, setMadeMessage] = useState('');

  // The teacher's classes, homeroom first, then the rest in the hook's
  // year-then-name order. Labels follow the Students page: "Year 1 Bestari".
  const classes = useMemo(() => {
    const list = data?.classes || [];
    const isHomeroom = (s) => profile?.id != null && s.homeroom_teacher_id === profile.id;
    const homeroom = list.filter(isHomeroom);
    const rest = list.filter((s) => !isHomeroom(s));
    return [...homeroom, ...rest].map((s) => ({
      id: s.id,
      name: s.name || '',
      label: `Year ${s.year_num} ${s.name || ''}`.trim(),
      isHomeroom: isHomeroom(s),
    }));
  }, [data, profile]);

  // A stable records array: the memos below depend on it, and a bare
  // "data?.records || []" would hand them a fresh array every render.
  const records = useMemo(() => data?.records || [], [data]);

  // The term found: the first and the last day that carries a mark, across
  // every class in the teacher's scope (before any filter).
  const term = useMemo(() => {
    let first = null;
    let last = null;
    for (const r of records) {
      const d = r.date || '';
      if (!d) continue;
      if (first == null || d < first) first = d;
      if (last == null || d > last) last = d;
    }
    return { first, last };
  }, [records]);

  const from = fromOverride || term.first || '';
  const to = toOverride || term.last || '';

  // The records the file will hold with the current filters. One row per
  // pupil per day with a mark: an unmarked day has no row and makes none.
  const fileRecords = useMemo(() => (records || []).filter((r) => {
    const d = r.date || '';
    if (from && d < from) return false;
    if (to && d > to) return false;
    if (classFilter !== 'all' && r.student?.class_section?.id !== classFilter) return false;
    return true;
  }), [records, from, to, classFilter]);

  // File order: date, then year, class, pupil name (the admin export's order).
  const sortedFileRecords = useMemo(() => fileRecords.slice().sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    const yearA = a.student?.year_num ?? 0;
    const yearB = b.student?.year_num ?? 0;
    if (yearA !== yearB) return yearA - yearB;
    const classA = a.student?.class_section?.name ?? '';
    const classB = b.student?.class_section?.name ?? '';
    if (classA !== classB) return classA.localeCompare(classB);
    return (a.student?.full_name ?? '').localeCompare(b.student?.full_name ?? '');
  }), [fileRecords]);

  // Pupils in the file: distinct student ids of the filtered rows.
  const pupilCount = useMemo(() => {
    const ids = new Set();
    for (const r of fileRecords) {
      if (r.student?.id != null) ids.add(r.student.id);
    }
    return ids.size;
  }, [fileRecords]);

  // The class named in the file: the picked class, or the first class in the
  // teacher's order (the homeroom) when the file holds all the classes.
  const firstClassName = useMemo(() => {
    if (classFilter !== 'all') return classes.find((c) => c.id === classFilter)?.name || 'my-classes';
    return classes[0]?.name || 'my-classes';
  }, [classFilter, classes]);

  const fileName = `prism-ai-term-${firstClassName}-${from || 'start'}-${to || 'end'}.csv`;

  // Administrators are sent to the dashboard with the role notice, also when
  // the address is typed by hand. The return sits after every hook so the
  // hook order never changes between roles.
  if (!isTeacher) {
    return <Navigate to="/dashboard?denied=1" replace />;
  }

  // Download: ONE CSV built in the browser, the pages' existing pattern
  // (csvCell quoting, a UTF-8 BOM so Excel reads the names right, then a
  // click on a temporary link).
  const handleDownload = () => {
    if (sortedFileRecords.length === 0 || !from || !to) return;
    const header = ['pupil_name', 'year', 'class', 'date', 'status', 'arrival_time', 'marked_by', 'note'].join(',');
    const lines = sortedFileRecords.map((r) => [
      r.student?.full_name ?? '',
      r.student?.year_num ?? '',
      r.student?.class_section?.name ?? '',
      r.date,
      r.status,
      r.arrival_time ?? '',
      markerLabel(r),
      r.notes ?? '',
    ].map(csvCell).join(','));
    const csv = [header].concat(lines).join('\n') + '\n';
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    setMadeMessage(`File made: ${lines.length} rows.`);
  };

  const termSubtitle = term.first && term.last
    ? `Marks from ${dateWords(term.first)} to ${dateWords(term.last)}`
    : 'Finding the term with marks...';

  return (
    <div className="term-export-page">
      <div className="page-header term-export-header">
        <div>
          <h1>
            <span className="word b">One</span>{' '}
            <span className="word k">file</span>{' '}
            <span className="word g">for the term</span>
          </h1>
          <p className="page-subtitle">{termSubtitle}</p>
        </div>
        <div className="term-export-header-icon">
          <FileText size={32} />
        </div>
      </div>

      {loading && (
        <div className="card term-export-card">
          <span className="tape tl" />
          <SkeletonCard />
        </div>
      )}

      {!loading && error && (
        <div className="card term-export-card">
          <span className="tape tl" />
          <div className="term-export-state">
            <p className="term-export-state-text">Could not load the term. Please try again.</p>
            <button type="button" className="btn btn-outline" onClick={refresh}>Try again</button>
          </div>
        </div>
      )}

      {!loading && !error && records.length === 0 && (
        <div className="card term-export-card">
          <span className="tape tl" />
          <div className="term-export-state">
            <p className="term-export-state-text">
              No marks are kept for your classes yet. The file appears here once attendance is marked.
            </p>
          </div>
        </div>
      )}

      {!loading && !error && records.length > 0 && (
        <>
          <div className="term-export-grid">
            <section className="card term-export-card" aria-label="What the file will hold">
              <span className="tape tl" />
              <span className="eyebrow term-export-eyebrow">What the file will hold</span>
              <ul className="term-export-facts">
                <li className="term-export-fact">
                  <span className="term-export-fact-label">Term with marks</span>
                  <span className="term-export-fact-value">
                    {term.first && term.last ? `${dateWords(term.first)} to ${dateWords(term.last)}` : 'No marks yet'}
                  </span>
                </li>
                <li className="term-export-fact">
                  <span className="term-export-fact-label">Pupils in the file</span>
                  <span className="term-export-fact-value">{pupilCount}</span>
                </li>
                <li className="term-export-fact">
                  <span className="term-export-fact-label">Day rows in the file</span>
                  <span className="term-export-fact-value">{fileRecords.length}</span>
                </li>
              </ul>
              <div className="term-export-classes">
                <span className="term-export-fact-label">Your classes</span>
                <div className="term-export-class-chips">
                  {classes.map((c) => (
                    <span
                      key={c.id}
                      className={`term-export-class-chip${c.isHomeroom ? ' is-homeroom' : ''}`}
                    >
                      {c.label}{c.isHomeroom ? ' (homeroom)' : ''}
                    </span>
                  ))}
                </div>
              </div>
            </section>

            <section className="card term-export-card" aria-label="Choose what goes in">
              <span className="tape tl" />
              <span className="eyebrow term-export-eyebrow">Choose what goes in</span>
              <div className="term-export-controls">
                <label className="term-export-field">
                  <span className="term-export-label">Class</span>
                  <select
                    className="term-export-select"
                    value={classFilter}
                    onChange={(e) => { setClassFilter(e.target.value); setMadeMessage(''); }}
                  >
                    <option value="all">All my classes</option>
                    {classes.map((c) => (
                      <option key={c.id} value={c.id}>{c.label}</option>
                    ))}
                  </select>
                </label>
                <label className="term-export-field">
                  <span className="term-export-label">From</span>
                  <input
                    type="date"
                    className="term-export-date"
                    value={from}
                    max={todayISO()}
                    onChange={(e) => { setFromOverride(e.target.value); setMadeMessage(''); }}
                  />
                </label>
                <label className="term-export-field">
                  <span className="term-export-label">To</span>
                  <input
                    type="date"
                    className="term-export-date"
                    value={to}
                    max={todayISO()}
                    onChange={(e) => { setToOverride(e.target.value); setMadeMessage(''); }}
                  />
                </label>
              </div>
              <p className="term-export-hint">
                The dates start at the term found. Clear a field to return that side to the term.
              </p>
            </section>
          </div>

          <section className="card term-export-card term-export-download" aria-label="Make the file">
            <span className="tape tl" />
            <span className="eyebrow term-export-eyebrow">Make the file</span>
            <div className="term-export-download-row">
              <button
                type="button"
                className="btn btn-green term-export-button"
                onClick={handleDownload}
                disabled={fileRecords.length === 0 || !from || !to}
              >
                <Download size={16} /> Download the file
              </button>
              <div className="term-export-download-notes">
                <p className="term-export-file-name">
                  <CalendarRange size={16} /> {fileName}
                </p>
                <p className="term-export-file-detail">
                  <Users size={16} /> {fileRecords.length === 0
                    ? 'No marks in this range yet.'
                    : `${pupilCount} pupils, ${fileRecords.length} day rows: pupil name, year, class, date, status, arrival time when late, who marked it, note.`}
                </p>
                {madeMessage && <p className="term-export-made">{madeMessage}</p>}
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
