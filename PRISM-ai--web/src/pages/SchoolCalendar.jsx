import { useState, useEffect } from 'react';
import { Trash2 } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useToast } from '../components/Toast';
import { apiUrl } from '../lib/api';
import './SchoolCalendar.css';

// Holiday dates come back from the server as 'YYYY-MM-DD'; the tables show
// them in words ("Monday 17 August 2026"). The T00:00:00 suffix forces a
// LOCAL date parse so the weekday matches this school's timezone.
function formatDateWords(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

export default function SchoolCalendar() {
  const { session } = useAuth();
  const toast = useToast();

  // Holiday list state
  const [holidays, setHolidays] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  // Bumped after an add or a remove so the effect refetches the list
  // (same pattern as procRefreshTick in AdminPanel).
  const [refreshTick, setRefreshTick] = useState(0);

  // Add-a-holiday form
  const [formDate, setFormDate] = useState('');
  const [formName, setFormName] = useState('');
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Remove confirmation (one armed row at a time)
  const [toRemove, setToRemove] = useState(null);
  const [removing, setRemoving] = useState(false);

  // Load the holiday list through the back end with the session's token.
  useEffect(() => {
    const token = session?.access_token;
    if (!token) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(apiUrl('/api/school/holidays'), {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const rows = await res.json();
        if (cancelled) return;
        setHolidays(Array.isArray(rows) ? rows : []);
        setLoadError(false);
      } catch {
        if (cancelled) return;
        setLoadError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [session?.access_token, refreshTick]);

  // Today as a LOCAL YYYY-MM-DD string, used only to split upcoming from
  // past dates. Today itself stays in the upcoming table.
  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  // The server returns dates ascending, so upcoming stays soonest-first and
  // the past slice is reversed to most-recent-first.
  const upcoming = holidays.filter((h) => h.holiday_date >= todayStr);
  const past = holidays.filter((h) => h.holiday_date < todayStr).slice().reverse();

  const armRemove = (h) => {
    setFormError('');
    setToRemove(h);
  };
  const cancelRemove = () => {
    if (removing) return;
    setToRemove(null);
  };

  const handleAddHoliday = async () => {
    setFormError('');
    const name = formName.trim();
    if (!formDate) {
      setFormError('Please choose a date.');
      return;
    }
    if (name.length < 1 || name.length > 120) {
      setFormError('Name must be 1 to 120 characters.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch(apiUrl('/api/admin/holidays'), {
        method: 'POST',
        headers: { Authorization: `Bearer ${session?.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ holiday_date: formDate, name }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setFormError(body?.error || 'Could not add the holiday. Is the server running?');
        setSubmitting(false);
        return;
      }
      toast('Holiday added', 'success');
      setFormDate('');
      setFormName('');
      setSubmitting(false);
      setRefreshTick((t) => t + 1);
    } catch {
      setFormError('Could not reach the server. Is it running?');
      setSubmitting(false);
    }
  };

  const handleConfirmRemove = async () => {
    if (!toRemove) return;
    setRemoving(true);
    try {
      const res = await fetch(apiUrl(`/api/admin/holidays/${toRemove.id}`), {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${session?.access_token}` },
      });
      if (!res.ok) {
        toast('Could not remove the holiday.', 'error');
        setRemoving(false);
        return;
      }
      toast('Holiday removed', 'success');
      setToRemove(null);
      setRemoving(false);
      setRefreshTick((t) => t + 1);
    } catch {
      toast('Could not reach the server. Is it running?', 'error');
      setRemoving(false);
    }
  };

  const renderTable = (rows, isPast) => (
    <table className={`schoolcalendar-table${isPast ? ' schoolcalendar-table-past' : ''}`}>
      <thead>
        <tr>
          <th>Date</th>
          <th>Name</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map((h) => (
          <tr key={h.id}>
            <td>{formatDateWords(h.holiday_date)}</td>
            <td>{h.name}</td>
            <td className="schoolcalendar-row-actions">
              <button
                type="button"
                className="btn btn-danger schoolcalendar-remove-btn"
                onClick={() => armRemove(h)}
              >
                <Trash2 size={14} /> Remove
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <div className="schoolcalendar-page">
      <div className="page-header">
        <div>
          <h1>
            <span className="word k">School</span>{' '}
            <span className="word y">Calendar</span>
          </h1>
          <p className="page-subtitle">No absence email is sent on Saturdays, Sundays and the dates listed here.</p>
        </div>
      </div>

      <div className="card schoolcalendar-card">
        <div className="card-header"><h2>Add a holiday</h2></div>
        <div className="schoolcalendar-form">
          <div className="form-group schoolcalendar-form-date">
            <label htmlFor="holiday-date">Date</label>
            <input
              id="holiday-date"
              type="date"
              value={formDate}
              onChange={(e) => setFormDate(e.target.value)}
            />
          </div>
          <div className="form-group schoolcalendar-form-name">
            <label htmlFor="holiday-name">Name</label>
            <input
              id="holiday-name"
              type="text"
              placeholder="for example Hari Raya"
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="btn btn-primary schoolcalendar-add-btn"
            onClick={handleAddHoliday}
            disabled={submitting}
          >
            Add holiday
          </button>
        </div>
        {formError && <p className="field-error schoolcalendar-form-error">{formError}</p>}
      </div>

      <div className="card schoolcalendar-card">
        <div className="card-header"><h2>Holidays</h2></div>

        {toRemove && (
          <div className="schoolcalendar-confirm">
            <span className="schoolcalendar-confirm-text">
              Remove {toRemove.name} on {formatDateWords(toRemove.holiday_date)}?
            </span>
            <div className="schoolcalendar-confirm-actions">
              <button type="button" className="btn" onClick={cancelRemove} disabled={removing}>Cancel</button>
              <button type="button" className="btn btn-danger" onClick={handleConfirmRemove} disabled={removing}>Remove</button>
            </div>
          </div>
        )}

        {loading ? (
          <p className="schoolcalendar-note">Loading holidays...</p>
        ) : loadError ? (
          <p className="field-error">Could not load the holiday list. Is the server running?</p>
        ) : upcoming.length === 0 && past.length === 0 ? (
          <p className="schoolcalendar-note">No holidays yet.</p>
        ) : (
          <>
            {upcoming.length > 0 ? (
              renderTable(upcoming, false)
            ) : (
              <p className="schoolcalendar-note">No upcoming holidays.</p>
            )}
            {past.length > 0 && (
              <>
                <h3 className="schoolcalendar-past-heading">Past dates</h3>
                {renderTable(past, true)}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
