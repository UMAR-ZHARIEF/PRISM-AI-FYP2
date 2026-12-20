import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useProfiles from '../hooks/useProfiles';
import { useAuth } from '../contexts/AuthContext.jsx';
import { apiUrl } from '../lib/api';
import { SkeletonTable } from '../components/Skeleton';
import './SchoolSetup.css';

// F11: the green "Saved" line stays fully visible for 3 seconds and only
// then fades; the fade fills the last 600 ms of this lifetime (the CSS
// keyframes in SchoolSetup.css match it) and the timer that removes the
// line fires after the fade has finished.
const SAVED_VISIBLE_MS = 3600;

export default function SchoolSetup() {
  const { session } = useAuth();
  const { profiles: teachers, loading: teachersLoading } = useProfiles({ role: 'teacher' });

  const [setup, setSetup] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  // Per-year card status: { kind: 'saved' | 'error' | 'hint', text }.
  const [statuses, setStatuses] = useState({});
  // Per-year add-row selections: { [yearNum]: { subjectId, teacherId } }.
  const [addRows, setAddRows] = useState({});
  // Pending homeroom replacement after a 409: { classId, yearNum, newTeacherId, newTeacherName, currentName }.
  const [confirmState, setConfirmState] = useState(null);
  const [busyClassId, setBusyClassId] = useState(null);
  const [busyYearNum, setBusyYearNum] = useState(null);

  // One auto-clear timer per year card so a newer status cancels the
  // previous fade-out instead of wiping the newer message.
  const statusTimersRef = useRef(new Map());

  const authHeaders = useCallback(() => {
    const token = session?.access_token;
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }, [session]);

  const parseApiError = async (res) => {
    try {
      const body = await res.json();
      return body?.error || `Request failed (${res.status})`;
    } catch {
      return `Request failed (${res.status})`;
    }
  };

  const setYearStatus = useCallback((yearNum, status) => {
    const timers = statusTimersRef.current;
    const old = timers.get(yearNum);
    if (old) {
      clearTimeout(old);
      timers.delete(yearNum);
    }
    setStatuses(prev => {
      const next = { ...prev };
      if (status) next[yearNum] = status;
      else delete next[yearNum];
      return next;
    });
    if (status && status.kind === 'saved') {
      timers.set(yearNum, setTimeout(() => {
        timers.delete(yearNum);
        setStatuses(prev => {
          const next = { ...prev };
          delete next[yearNum];
          return next;
        });
      }, SAVED_VISIBLE_MS));
    }
  }, []);

  useEffect(() => function clearStatusTimers() {
    for (const timer of statusTimersRef.current.values()) clearTimeout(timer);
    statusTimersRef.current.clear();
  }, []);

  const loadSetup = useCallback(async function loadSetup() {
    try {
      const res = await fetch(apiUrl('/api/admin/school-setup'), { headers: authHeaders() });
      if (!res.ok) {
        setLoadError(await parseApiError(res));
        return;
      }
      const data = await res.json();
      setSetup(data);
      setLoadError('');
    } catch {
      setLoadError('Request failed');
    } finally {
      setLoading(false);
    }
  }, [authHeaders]);

  useEffect(() => {
    loadSetup();
  }, [loadSetup]);

  const teacherNameById = useMemo(() => {
    const map = new Map();
    for (const t of teachers) map.set(t.id, t.full_name);
    return map;
  }, [teachers]);

  // Under each homeroom select: warn when the assigned teacher is already
  // the homeroom teacher of another class. Saving is still allowed.
  const homeroomHints = useMemo(() => {
    const hints = {};
    if (!setup) return hints;
    for (const c of setup.classes) {
      if (!c.homeroom_teacher_id) continue;
      const other = setup.classes.find(
        o => o.id !== c.id && o.homeroom_teacher_id === c.homeroom_teacher_id
      );
      if (other) {
        const name = teacherNameById.get(c.homeroom_teacher_id)
          || c.homeroom_teacher_name
          || other.homeroom_teacher_name
          || 'This teacher';
        hints[c.id] = `${name} is also homeroom teacher of ${other.year_name}, ${other.class_name}.`;
      }
    }
    return hints;
  }, [setup, teacherNameById]);

  const handleHomeroomChange = useCallback(async function handleHomeroomChange(classRow, selectValue) {
    const newTeacherId = selectValue === '' ? null : selectValue;
    setBusyClassId(classRow.id);
    try {
      const res = await fetch(apiUrl(`/api/admin/classes/${classRow.id}`), {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ homeroom_teacher_id: newTeacherId }),
      });
      if (res.status === 409) {
        const body = await res.json().catch(() => null);
        setConfirmState({
          classId: classRow.id,
          yearNum: classRow.year_id,
          newTeacherId,
          newTeacherName: newTeacherId
            ? (teacherNameById.get(newTeacherId) || 'the selected teacher')
            : 'None',
          currentName: body?.current?.full_name || 'the current teacher',
        });
        return;
      }
      if (!res.ok) {
        setYearStatus(classRow.year_id, { kind: 'error', text: await parseApiError(res) });
        return;
      }
      setYearStatus(classRow.year_id, { kind: 'saved', text: 'Saved' });
      await loadSetup();
    } catch {
      setYearStatus(classRow.year_id, { kind: 'error', text: 'Request failed' });
    } finally {
      setBusyClassId(null);
    }
  }, [authHeaders, loadSetup, setYearStatus, teacherNameById]);

  const handleReplace = useCallback(async function handleReplace() {
    if (!confirmState) return;
    const { classId, yearNum, newTeacherId } = confirmState;
    setBusyClassId(classId);
    try {
      const res = await fetch(apiUrl(`/api/admin/classes/${classId}`), {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ homeroom_teacher_id: newTeacherId, force: true }),
      });
      if (!res.ok) {
        setYearStatus(yearNum, { kind: 'error', text: await parseApiError(res) });
        return;
      }
      setYearStatus(yearNum, { kind: 'saved', text: 'Saved' });
      await loadSetup();
    } catch {
      setYearStatus(yearNum, { kind: 'error', text: 'Request failed' });
    } finally {
      setBusyClassId(null);
      setConfirmState(null);
    }
  }, [authHeaders, confirmState, loadSetup, setYearStatus]);

  const handleAddSubject = useCallback(async function handleAddSubject(yearNum) {
    const row = addRows[yearNum] || {};
    if (!row.subjectId || !row.teacherId) return;
    setBusyYearNum(yearNum);
    try {
      const res = await fetch(apiUrl(`/api/admin/years/${yearNum}/subjects`), {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ subject_id: Number(row.subjectId), teacher_id: row.teacherId }),
      });
      if (!res.ok) {
        setYearStatus(yearNum, { kind: 'error', text: await parseApiError(res) });
        return;
      }
      const body = await res.json().catch(() => null);
      if (body?.exists) {
        setYearStatus(yearNum, { kind: 'hint', text: 'Already added.' });
      } else {
        setYearStatus(yearNum, { kind: 'saved', text: 'Saved' });
      }
      setAddRows(prev => ({ ...prev, [yearNum]: { subjectId: '', teacherId: '' } }));
      await loadSetup();
    } catch {
      setYearStatus(yearNum, { kind: 'error', text: 'Request failed' });
    } finally {
      setBusyYearNum(null);
    }
  }, [addRows, authHeaders, loadSetup, setYearStatus]);

  const handleRemoveSubject = useCallback(async function handleRemoveSubject(yearNum, subjectId, teacherId) {
    setBusyYearNum(yearNum);
    try {
      const res = await fetch(apiUrl(`/api/admin/years/${yearNum}/subjects/${subjectId}/${teacherId}`), {
        method: 'DELETE',
        headers: authHeaders(),
      });
      if (!res.ok) {
        setYearStatus(yearNum, { kind: 'error', text: await parseApiError(res) });
        return;
      }
      setYearStatus(yearNum, { kind: 'saved', text: 'Saved' });
      await loadSetup();
    } catch {
      setYearStatus(yearNum, { kind: 'error', text: 'Request failed' });
    } finally {
      setBusyYearNum(null);
    }
  }, [authHeaders, loadSetup, setYearStatus]);

  const setAddRow = useCallback(function setAddRow(yearNum, field, value) {
    setAddRows(prev => ({
      ...prev,
      [yearNum]: { subjectId: '', teacherId: '', ...prev[yearNum], [field]: value },
    }));
  }, []);

  const subjectName = useCallback(function subjectName(subjectId) {
    return setup?.subjects?.find(s => s.id === subjectId)?.name || 'Unknown subject';
  }, [setup]);

  if (loading) {
    return (
      <div className="schoolsetup-page">
        <div className="page-header">
          <div>
            <h1><span className="word k">School</span> <span className="word b">Setup</span></h1>
          </div>
        </div>
        <SkeletonTable rows={4} cols={3} />
      </div>
    );
  }

  return (
    <div className="schoolsetup-page">
      <div className="page-header">
        <div>
          <h1><span className="word k">School</span> <span className="word b">Setup</span></h1>
          <p className="page-subtitle">
            Give each class its homeroom teacher and subject teachers. A homeroom teacher
            takes attendance for that class; a subject teacher sees every class of that year.
          </p>
        </div>
      </div>

      {loadError && <p className="schoolsetup-error">{loadError}</p>}

      {(setup?.years || []).map(year => {
        const classesOfYear = (setup.classes || []).filter(c => c.year_id === year.id);
        const subjectTeachersOfYear = (setup.subject_teachers || []).filter(st => st.year_num === year.id);
        const addRow = addRows[year.id] || { subjectId: '', teacherId: '' };
        const status = statuses[year.id];

        return (
          <section key={year.id} className="schoolsetup-card">
            <h2 className="schoolsetup-year-title">Year {year.id}</h2>

            {teachers.length === 0 && !teachersLoading && (
              <p className="schoolsetup-hint">Add teachers first under User Management.</p>
            )}

            <div className="schoolsetup-table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Class</th>
                    <th>Homeroom teacher</th>
                  </tr>
                </thead>
                <tbody>
                  {classesOfYear.map(c => (
                    <tr key={c.id}>
                      <td className="schoolsetup-class-name">{c.class_name}</td>
                      <td>
                        <select
                          className="schoolsetup-select"
                          value={c.homeroom_teacher_id || ''}
                          disabled={busyClassId === c.id || teachersLoading}
                          onChange={e => handleHomeroomChange(c, e.target.value)}
                        >
                          <option value="">None</option>
                          {teachers.map(t => (
                            <option key={t.id} value={t.id}>{t.full_name}</option>
                          ))}
                        </select>
                        {homeroomHints[c.id] && (
                          <p className="schoolsetup-hint">{homeroomHints[c.id]}</p>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="schoolsetup-subjects">
              <h3 className="schoolsetup-subjects-title">Subject teachers for Year {year.id}</h3>

              {(setup.subjects || []).length === 0 && (
                <p className="schoolsetup-hint">No subjects in the list.</p>
              )}

              {(setup.subjects || []).length > 0 && subjectTeachersOfYear.length === 0 && (
                <p className="schoolsetup-hint">No subject teachers yet.</p>
              )}

              {subjectTeachersOfYear.length > 0 && (
                <ul className="schoolsetup-chip-list">
                  {subjectTeachersOfYear.map(st => (
                    <li key={`${st.subject_id}-${st.teacher_id}`} className="schoolsetup-chip-row">
                      <span className="schoolsetup-chip">
                        {subjectName(st.subject_id)}: {teacherNameById.get(st.teacher_id) || 'Unknown teacher'}
                      </span>
                      <button
                        className="schoolsetup-chip-remove"
                        onClick={() => handleRemoveSubject(year.id, st.subject_id, st.teacher_id)}
                        disabled={busyYearNum === year.id}
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <div className="schoolsetup-add-row">
                <select
                  className="schoolsetup-select"
                  value={addRow.subjectId}
                  onChange={e => setAddRow(year.id, 'subjectId', e.target.value)}
                >
                  <option value="">Subject</option>
                  {(setup.subjects || []).map(s => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
                <select
                  className="schoolsetup-select"
                  value={addRow.teacherId}
                  onChange={e => setAddRow(year.id, 'teacherId', e.target.value)}
                >
                  <option value="">Teacher</option>
                  {teachers.map(t => (
                    <option key={t.id} value={t.id}>{t.full_name}</option>
                  ))}
                </select>
                <button
                  className="btn btn-primary schoolsetup-add-btn"
                  disabled={busyYearNum === year.id || !addRow.subjectId || !addRow.teacherId}
                  onClick={() => handleAddSubject(year.id)}
                >
                  Add subject teacher
                </button>
              </div>
            </div>

            {status && (
              <p
                className={
                  status.kind === 'error'
                    ? 'schoolsetup-error'
                    : status.kind === 'saved'
                      ? 'schoolsetup-saved'
                      : 'schoolsetup-hint'
                }
              >
                {status.text}
              </p>
            )}
          </section>
        );
      })}

      {confirmState && (
        <div className="modal-overlay" onClick={() => setConfirmState(null)}>
          <div className="modal schoolsetup-confirm" onClick={e => e.stopPropagation()}>
            <p className="schoolsetup-confirm-text">
              This class already has {confirmState.currentName} as its homeroom teacher.{' '}
              Replace {confirmState.currentName} with {confirmState.newTeacherName}?
            </p>
            <div className="schoolsetup-confirm-actions">
              <button
                className="btn btn-outline"
                onClick={() => setConfirmState(null)}
                disabled={busyClassId === confirmState.classId}
              >
                Cancel
              </button>
              <button
                className="btn btn-primary"
                onClick={handleReplace}
                disabled={busyClassId === confirmState.classId}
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
