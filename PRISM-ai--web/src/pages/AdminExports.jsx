import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext.jsx';
import { apiUrl } from '../lib/api';
import './AdminExports.css';

// The Sending-status light reads /api/notices/mode, whose real answer values
// are 'smtp' and 'brevo' (a mail transport is configured, so emails really
// send) and 'dry' (no mail transport, emails are only logged). 'live' is
// accepted as well so the light stays green if the server wording ever gains
// that mode.
const LIVE_MODES = new Set(['smtp', 'brevo', 'live']);

export default function AdminExports() {
  const { session, loading: authLoading } = useAuth();
  const token = session?.access_token;

  // Feeling data export window (both YYYY-MM-DD from the date inputs).
  const [engagementFrom, setEngagementFrom] = useState('');
  const [engagementTo, setEngagementTo] = useState('');
  // Attendance export window: both dates optional, an empty date is filled
  // by the back end (To to today, From to 30 days back).
  const [attendanceFrom, setAttendanceFrom] = useState('');
  const [attendanceTo, setAttendanceTo] = useState('');
  // Which export is running ('', 'students', 'engagement', 'attendance' or
  // 'faces').
  const [busyExport, setBusyExport] = useState('');
  const [exportError, setExportError] = useState('');
  // Sending-status fetch: 'loading' | 'ok' | 'failed'.
  const [noticeStatus, setNoticeStatus] = useState('loading');
  const [noticeMode, setNoticeMode] = useState(null);

  // GET /api/notices/mode once the session is known. All setStates run inside
  // the async load (never synchronously in the effect body) so the react-hooks
  // rules stay happy, and the cancelled flag stops a late response from
  // landing after unmount.
  useEffect(function fetchNoticeMode() {
    if (authLoading) return undefined;

    let cancelled = false;

    async function load() {
      if (!token) {
        setNoticeStatus('failed');
        return;
      }
      try {
        const res = await fetch(apiUrl('/api/notices/mode'), {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`GET /api/notices/mode responded ${res.status}`);
        const body = await res.json();
        if (cancelled) return;
        setNoticeMode(typeof body?.mode === 'string' ? body.mode : null);
        setNoticeStatus('ok');
      } catch (err) {
        if (cancelled) return;
        console.warn('AdminExports: /api/notices/mode fetch failed', err);
        setNoticeMode(null);
        setNoticeStatus('failed');
      }
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, token]);

  // One admin export: fetch the route with the session's access token and
  // hand the response body to the browser as a file download. A failure
  // leaves the red line set; every path clears the busy flag when done (no
  // setState inside finally, which the React Compiler lint disallows).
  const runExport = useCallback(async function runExport(key, requestPath, filename) {
    if (!token) {
      setExportError('You must be signed in as an admin to download an export.');
      return;
    }
    setBusyExport(key);
    setExportError('');
    try {
      const res = await fetch(apiUrl(requestPath), {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        setExportError(body?.error || `The server refused the export (code ${res.status}).`);
      } else {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      console.warn(`AdminExports: export ${key} failed`, err);
      setExportError('Could not reach the server. Try again.');
    }
    setBusyExport('');
  }, [token]);

  // Feeling data needs both ends of the range before the route is called.
  const runEngagementExport = useCallback(function runEngagementExport() {
    if (!engagementFrom || !engagementTo) {
      setExportError('Choose both a From and a To date first.');
      return;
    }
    runExport(
      'engagement',
      `/api/admin/export/engagement.csv?from=${encodeURIComponent(engagementFrom)}&to=${encodeURIComponent(engagementTo)}`,
      'engagement.csv',
    );
  }, [engagementFrom, engagementTo, runExport]);

  // The attendance download goes out with empty dates allowed: the back end
  // answers with the last 30 days up to today when a date is missing, so no
  // client-side check is needed here.
  const runAttendanceExport = useCallback(function runAttendanceExport() {
    const params = [];
    if (attendanceFrom) params.push(`from=${encodeURIComponent(attendanceFrom)}`);
    if (attendanceTo) params.push(`to=${encodeURIComponent(attendanceTo)}`);
    const query = params.length > 0 ? `?${params.join('&')}` : '';
    runExport('attendance', `/api/admin/export/attendance.csv${query}`, 'attendance.csv');
  }, [attendanceFrom, attendanceTo, runExport]);

  // The light: green only for the real sending modes, yellow for practice
  // mode, red when the status could not be read at all.
  let lightKind = 'yellow';
  let lightText = 'Practice mode: emails are only logged';
  if (noticeStatus === 'loading') {
    lightText = 'Checking the sending status';
  } else if (noticeStatus === 'failed') {
    lightKind = 'red';
    lightText = 'Could not read the sending status.';
  } else if (LIVE_MODES.has(noticeMode)) {
    lightKind = 'green';
    lightText = 'Emails are really sending';
  }

  return (
    <div className="adminexports-page">
      <div className="page-header">
        <div>
          <h1><span className="word k">Exports</span></h1>
          <p className="page-subtitle">
            Download the school&apos;s data and check whether the absence emails are really sending.
          </p>
        </div>
      </div>

      <div className="adminexports-card">
        <h2 className="adminexports-card-title">Exports</h2>

        <div className="adminexports-row">
          <div className="adminexports-row-text">
            <h3 className="adminexports-row-title">Pupil list (CSV)</h3>
            <p className="adminexports-row-desc">
              Every pupil with their number, class and their parent&apos;s name and phone.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-primary adminexports-btn"
            onClick={() => runExport('students', '/api/admin/export/students.csv', 'pupils.csv')}
            disabled={busyExport !== ''}
          >
            Download
          </button>
        </div>

        <div className="adminexports-row">
          <div className="adminexports-row-text">
            <h3 className="adminexports-row-title">Feeling data (CSV)</h3>
            <p className="adminexports-row-desc">
              Every stored feeling reading between two dates, with each pupil&apos;s name and class.
            </p>
          </div>
          <div className="adminexports-row-actions">
            <div className="adminexports-dates">
              <label className="adminexports-date-label" htmlFor="adminexports-from">From</label>
              <input
                id="adminexports-from"
                type="date"
                className="adminexports-date-input"
                value={engagementFrom}
                onChange={e => setEngagementFrom(e.target.value)}
              />
              <label className="adminexports-date-label" htmlFor="adminexports-to">To</label>
              <input
                id="adminexports-to"
                type="date"
                className="adminexports-date-input"
                value={engagementTo}
                onChange={e => setEngagementTo(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="btn btn-primary adminexports-btn"
              onClick={runEngagementExport}
              disabled={busyExport !== ''}
            >
              Download
            </button>
          </div>
        </div>

        <div className="adminexports-row">
          <div className="adminexports-row-text">
            <h3 className="adminexports-row-title">Attendance records (CSV)</h3>
            <p className="adminexports-row-desc">
              Every attendance mark between two dates, for every class, in one file.
            </p>
          </div>
          <div className="adminexports-row-actions">
            <div className="adminexports-dates">
              <label className="adminexports-date-label" htmlFor="adminexports-att-from">From</label>
              <input
                id="adminexports-att-from"
                type="date"
                className="adminexports-date-input"
                value={attendanceFrom}
                onChange={e => setAttendanceFrom(e.target.value)}
              />
              <label className="adminexports-date-label" htmlFor="adminexports-att-to">To</label>
              <input
                id="adminexports-att-to"
                type="date"
                className="adminexports-date-input"
                value={attendanceTo}
                onChange={e => setAttendanceTo(e.target.value)}
              />
              <p className="adminexports-hint">Leave both dates empty for the last 30 days.</p>
            </div>
            <button
              type="button"
              className="btn btn-primary adminexports-btn"
              onClick={runAttendanceExport}
              disabled={busyExport !== ''}
            >
              Download
            </button>
          </div>
        </div>

        <div className="adminexports-row">
          <div className="adminexports-row-text">
            <h3 className="adminexports-row-title">Registered faces (JSON)</h3>
            <p className="adminexports-row-desc">
              A copy of the face file the camera uses to recognise pupils.
            </p>
            <p className="adminexports-warning">
              This file contains the face data of every enrolled pupil. Keep it safe.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-primary adminexports-btn"
            onClick={() => runExport('faces', '/api/admin/export/faces', 'enrolled-students.json')}
            disabled={busyExport !== ''}
          >
            Download
          </button>
        </div>

        {exportError && <p className="adminexports-error" role="alert">{exportError}</p>}
      </div>

      <div className="adminexports-card">
        <h2 className="adminexports-card-title">Sending status</h2>
        <p className="adminexports-light-line" role="status">
          <span className={`adminexports-dot is-${lightKind}`} aria-hidden="true" />
          {lightText}
        </p>
      </div>
    </div>
  );
}
