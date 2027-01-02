import { useState, useEffect, useMemo } from 'react';
import { Trash2, Pencil } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useToast } from '../components/Toast';
import { apiUrl } from '../lib/api';
import { supabase } from '../lib/supabase';
import useClassSections from '../hooks/useClassSections';
import './SchoolCalendar.css';

// Holiday dates come back from the server as 'YYYY-MM-DD'; the tables show
// them in words ("Monday 17 August 2026"). The T00:00:00 suffix forces a
// LOCAL date parse so the weekday matches this school's timezone.
function formatDateWords(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

// "Year 1 Bestari": the Year-first label every page uses for a class.
function classLabel(section) {
  return section ? `Year ${section.year_num} ${section.name}` : '';
}

export default function SchoolCalendar() {
  const { session, profile } = useAuth();
  const toast = useToast();
  // A teacher reads this page without any add, edit or remove control; an
  // administrator keeps every control. The route guard and the sidebar both
  // admit teachers, so this flag is the only thing that makes the page
  // read-only for them.
  const isTeacher = profile?.role === 'teacher';
  // The classes for the "For" select (feature J): every class, Year first.
  // The hook reads class_sections through the signed-in session (RLS), so for
  // a teacher it returns only the classes the teacher owns or teaches.
  const { classSections } = useClassSections();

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

  // Announcements (school_events) state, feature J. The list is read straight
  // from Supabase with the signed-in token (RLS lets staff read every event);
  // writes go through the back end routes so the class check and the audit
  // trail stay server-side.
  const [announcements, setAnnouncements] = useState([]);
  const [announcementsLoading, setAnnouncementsLoading] = useState(true);
  const [announcementsLoadError, setAnnouncementsLoadError] = useState(false);
  // Bumped after an announcement save or remove so the list effect refetches.
  const [annRefreshTick, setAnnRefreshTick] = useState(0);
  // Add / edit form: one form does both, editingId null means "add".
  const [annFormTitle, setAnnFormTitle] = useState('');
  const [annFormDescription, setAnnFormDescription] = useState('');
  const [annFormDate, setAnnFormDate] = useState('');
  const [annFormType, setAnnFormType] = useState('event');
  const [annFormClassId, setAnnFormClassId] = useState('');
  const [annFormError, setAnnFormError] = useState('');
  const [annSaving, setAnnSaving] = useState(false);
  const [editingId, setEditingId] = useState(null);
  // Remove confirmation for announcements (same arm pattern as holidays).
  const [annToRemove, setAnnToRemove] = useState(null);
  const [annRemoving, setAnnRemoving] = useState(false);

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

  // Announcement list: every event, soonest date first. A separate tick from
  // the holidays one so an announcement save does not refetch the holidays.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data, error } = await supabase
          .from('school_events')
          .select('id, title, description, event_date, event_type, class_section_id')
          .order('event_date', { ascending: true });
        if (error) throw error;
        if (cancelled) return;
        setAnnouncements(Array.isArray(data) ? data : []);
        setAnnouncementsLoadError(false);
      } catch {
        if (cancelled) return;
        setAnnouncementsLoadError(true);
      } finally {
        if (!cancelled) setAnnouncementsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [annRefreshTick]);

  // class_sections rows by id, for the "For Year 1 Bestari" note in the list.
  const classById = useMemo(
    () => new Map(classSections.map((s) => [s.id, s])),
    [classSections]
  );

  // What the announcements list shows. An administrator sees every row. A
  // teacher sees the whole-school rows (no class) plus the rows aimed at a
  // class in their own class_sections list, which RLS already limits to the
  // classes they own or teach.
  const visibleAnnouncements = useMemo(() => {
    if (!isTeacher) return announcements;
    const mine = new Set((classSections || []).map((s) => s.id));
    return announcements.filter((a) => a.class_section_id == null || mine.has(a.class_section_id));
  }, [announcements, isTeacher, classSections]);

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

  // ── Announcements (school_events, feature J) ──
  const resetAnnForm = () => {
    setEditingId(null);
    setAnnFormTitle('');
    setAnnFormDescription('');
    setAnnFormDate('');
    setAnnFormType('event');
    setAnnFormClassId('');
    setAnnFormError('');
  };

  const startEditAnnouncement = (a) => {
    setAnnFormError('');
    setEditingId(a.id);
    setAnnFormTitle(a.title || '');
    setAnnFormDescription(a.description || '');
    setAnnFormDate(a.event_date || '');
    setAnnFormType(a.event_type || 'event');
    setAnnFormClassId(a.class_section_id || '');
  };

  const armAnnRemove = (a) => {
    setAnnFormError('');
    setAnnToRemove(a);
  };
  const cancelAnnRemove = () => {
    if (annRemoving) return;
    setAnnToRemove(null);
  };

  const handleSaveAnnouncement = async () => {
    setAnnFormError('');
    const title = annFormTitle.trim();
    if (title.length < 1) {
      setAnnFormError('Please write a title.');
      return;
    }
    if (!annFormDate) {
      setAnnFormError('Please choose a date.');
      return;
    }
    setAnnSaving(true);
    try {
      const res = await fetch(
        editingId ? apiUrl(`/api/admin/events/${editingId}`) : apiUrl('/api/admin/events'),
        {
          method: editingId ? 'PUT' : 'POST',
          headers: { Authorization: `Bearer ${session?.access_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title,
            description: annFormDescription.trim(),
            event_date: annFormDate,
            event_type: annFormType,
            class_section_id: annFormClassId || null,
          }),
        }
      );
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setAnnFormError(body?.error || 'Could not save the announcement. Is the server running?');
        setAnnSaving(false);
        return;
      }
      toast(editingId ? 'Announcement updated' : 'Announcement added', 'success');
      resetAnnForm();
      setAnnSaving(false);
      setAnnRefreshTick((t) => t + 1);
    } catch {
      setAnnFormError('Could not reach the server. Is it running?');
      setAnnSaving(false);
    }
  };

  const handleConfirmAnnRemove = async () => {
    if (!annToRemove) return;
    setAnnRemoving(true);
    try {
      const res = await fetch(apiUrl(`/api/admin/events/${annToRemove.id}`), {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${session?.access_token}` },
      });
      if (!res.ok) {
        toast('Could not remove the announcement.', 'error');
        setAnnRemoving(false);
        return;
      }
      toast('Announcement removed', 'success');
      if (editingId === annToRemove.id) resetAnnForm();
      setAnnToRemove(null);
      setAnnRemoving(false);
      setAnnRefreshTick((t) => t + 1);
    } catch {
      toast('Could not reach the server. Is it running?', 'error');
      setAnnRemoving(false);
    }
  };

  const renderTable = (rows, isPast) => (
    <div className="schoolcalendar-tablewrap">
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
                {!isTeacher && (
                  <button
                    type="button"
                    className="btn btn-danger schoolcalendar-remove-btn"
                    onClick={() => armRemove(h)}
                  >
                    <Trash2 size={14} /> Remove
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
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

      {!isTeacher && (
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
      )}

      <div className="card schoolcalendar-card">
        <div className="card-header"><h2>Holidays</h2></div>

        {!isTeacher && toRemove && (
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

      {/* Announcements (school_events, feature J): a new block BELOW the
          holidays block; every existing holidays control stays as it is. */}
      {!isTeacher && (
        <div className="card schoolcalendar-card">
          <div className="card-header"><h2>{editingId ? 'Edit announcement' : 'Add an announcement'}</h2></div>
          <div className="schoolcalendar-form">
            <div className="form-group schoolcalendar-form-title">
              <label htmlFor="event-title">Title</label>
              <input
                id="event-title"
                type="text"
                placeholder="for example Sports Day"
                value={annFormTitle}
                onChange={(e) => setAnnFormTitle(e.target.value)}
              />
            </div>
            <div className="form-group schoolcalendar-form-date">
              <label htmlFor="event-date">Date</label>
              <input
                id="event-date"
                type="date"
                value={annFormDate}
                onChange={(e) => setAnnFormDate(e.target.value)}
              />
            </div>
            <div className="form-group schoolcalendar-form-type">
              <label htmlFor="event-type">Type</label>
              <select
                id="event-type"
                value={annFormType}
                onChange={(e) => setAnnFormType(e.target.value)}
              >
                <option value="event">Event</option>
                <option value="meeting">Meeting</option>
                <option value="holiday">Holiday</option>
              </select>
            </div>
            <div className="form-group schoolcalendar-form-for">
              <label htmlFor="event-class">For</label>
              <select
                id="event-class"
                value={annFormClassId}
                onChange={(e) => setAnnFormClassId(e.target.value)}
              >
                <option value="">The whole school</option>
                {classSections.map((s) => (
                  <option key={s.id} value={s.id}>{classLabel(s)}</option>
                ))}
              </select>
            </div>
            <div className="form-group schoolcalendar-form-description">
              <label htmlFor="event-description">Details (optional)</label>
              <input
                id="event-description"
                type="text"
                placeholder="one line the parents will read"
                value={annFormDescription}
                onChange={(e) => setAnnFormDescription(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="btn btn-primary schoolcalendar-add-btn"
              onClick={handleSaveAnnouncement}
              disabled={annSaving}
            >
              {editingId ? 'Save changes' : 'Add announcement'}
            </button>
            {editingId && (
              <button
                type="button"
                className="btn schoolcalendar-cancel-btn"
                onClick={resetAnnForm}
                disabled={annSaving}
              >
                Cancel
              </button>
            )}
          </div>
          {annFormError && <p className="field-error schoolcalendar-form-error">{annFormError}</p>}
        </div>
      )}

      <div className="card schoolcalendar-card">
        <div className="card-header"><h2>Announcements</h2></div>

        {!isTeacher && annToRemove && (
          <div className="schoolcalendar-confirm">
            <span className="schoolcalendar-confirm-text">
              Remove {annToRemove.title} on {formatDateWords(annToRemove.event_date)}?
            </span>
            <div className="schoolcalendar-confirm-actions">
              <button type="button" className="btn" onClick={cancelAnnRemove} disabled={annRemoving}>Cancel</button>
              <button type="button" className="btn btn-danger" onClick={handleConfirmAnnRemove} disabled={annRemoving}>Remove</button>
            </div>
          </div>
        )}

        {announcementsLoading ? (
          <p className="schoolcalendar-note">Loading announcements...</p>
        ) : announcementsLoadError ? (
          <p className="field-error">Could not load the announcement list.</p>
        ) : visibleAnnouncements.length === 0 ? (
          <p className="schoolcalendar-note">No announcements yet.</p>
        ) : (
          <div className="schoolcalendar-tablewrap">
            <table className="schoolcalendar-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Announcement</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {visibleAnnouncements.map((a) => {
                  const cls = classById.get(a.class_section_id);
                  return (
                    <tr key={a.id}>
                      <td>{formatDateWords(a.event_date)}</td>
                      <td>
                        {a.title}
                        {cls && <small className="schoolcalendar-for-note"> For {classLabel(cls)}</small>}
                        {a.event_type && <small className="schoolcalendar-type-note"> {a.event_type}</small>}
                        {a.description && <p className="schoolcalendar-desc-note">{a.description}</p>}
                      </td>
                      <td className="schoolcalendar-row-actions">
                        {!isTeacher && (
                          <>
                            <button
                              type="button"
                              className="btn schoolcalendar-edit-btn"
                              onClick={() => startEditAnnouncement(a)}
                            >
                              <Pencil size={14} /> Edit
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger schoolcalendar-remove-btn"
                              onClick={() => armAnnRemove(a)}
                            >
                              <Trash2 size={14} /> Remove
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
