import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { apiUrl } from '../lib/api';

// Attendance set against attention over a window (plan 7.6): school days
// with both rates, and one row per student with both rates. Data comes from
// the Express bridge: GET /api/engagement/attendance is staff-only, so every
// request waits for the sign-in and carries the user's JWT.

// First numeric-ish value among the alias keys. Tolerates strings like "78%".
function pickNum(row, keys) {
  for (const key of keys) {
    const raw = row ? row[key] : undefined;
    if (raw == null) continue;
    const n = Number(String(raw).replace('%', '').trim());
    if (!Number.isNaN(n)) return n;
  }
  return null;
}

// First non-empty string among the alias keys.
function pickStr(row, keys) {
  for (const key of keys) {
    const raw = row ? row[key] : undefined;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return null;
}

// The window length. The server clamps 1 to 90 too; the hook sends a clean
// value so a bad option can never turn into a 400.
function clampDays(days) {
  const n = Number(days);
  if (!Number.isFinite(n)) return null;
  return Math.max(1, Math.min(90, Math.round(n)));
}

// The year filter: whole number 1 to 6, or absent.
function validYear(year) {
  const n = Number(year);
  return Number.isInteger(n) && n >= 1 && n <= 6 ? Math.round(n) : null;
}

function buildQuery(params) {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    q.set(key, String(value));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
}

// Normalize one day row. A day without marks has no rate; it stays null,
// never a made-up zero, so the lines break there.
function normalizeDay(row, index) {
  return {
    date: row && row.date ? String(row.date).slice(0, 10) : '',
    students: pickNum(row, ['students']),
    attendance_pct: pickNum(row, ['attendance_pct', 'attendancePct']),
    attentive_pct: pickNum(row, ['attentive_pct', 'attentivePct']),
    id: row && (row.date ?? index),
  };
}

// Normalize one student row (the dot plot's payload).
function normalizeStudent(row, index) {
  return {
    student_id: row ? (row.student_id ?? row.studentId) ?? null : null,
    student_name: pickStr(row, ['student_name', 'studentName', 'full_name', 'name']),
    year_num: pickNum(row, ['year_num', 'yearNum', 'year']),
    class_name: pickStr(row, ['class_name', 'className', 'class']),
    attendance_pct: pickNum(row, ['attendance_pct', 'attendancePct']),
    attentive_pct: pickNum(row, ['attentive_pct', 'attentivePct']),
    days_with_data: pickNum(row, ['days_with_data', 'daysWithData']),
    id: row ? (row.student_id ?? row.studentId ?? index) : index,
  };
}

function normalizeAttendance(body) {
  const src = body && !Array.isArray(body) ? body : {};
  const days = Array.isArray(body) ? body : (src.days ?? src.data ?? src.rows);
  const students = Array.isArray(src.students) ? src.students : [];
  return {
    school_days: pickNum(src, ['school_days', 'schoolDays']),
    days: (Array.isArray(days) ? days : []).map(normalizeDay).filter(function dated(r) { return r.date; }),
    students: students.map(normalizeStudent),
  };
}

// useEngagementAttendance({ date, days, year, classSectionId }) — school
// days and students with both rates over the window ending on date
// (YYYY-MM-DD). Returns { data, loading, error, empty, refresh }; data is
// { school_days, days: [{ date, students, attendance_pct, attentive_pct },
// ...], students: [{ student_id, student_name, year_num, class_name,
// attendance_pct, attentive_pct, days_with_data }, ...] } with the route's
// snake_case keys so the chart components can walk the plan's shapes
// directly. classSectionId, when set, narrows the request to one class: it
// rides as class_section_id so the server scopes it the way it scopes
// everything else; a server that does not know the param returns the
// caller's whole allowed set instead. `empty` is true only when the API
// answered OK with neither days nor students, distinct from `error`
// (request failed).
function useEngagementAttendance({ date, days, year, classSectionId } = {}) {
  const { session, loading: authLoading } = useAuth();
  const token = session?.access_token;
  const [data, setData] = useState({ school_days: null, days: [], students: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  const dayCount = clampDays(days);
  const yearNum = validYear(year);

  useEffect(function fetchAttendance() {
    // The endpoint is staff-only (requireStaff). The auth session is restored
    // asynchronously on mount: fetching before it lands sends an auth-less
    // request, gets 401, and the card would show a false "couldn't load".
    if (authLoading) return undefined;

    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const query = buildQuery({
          date,
          days: dayCount,
          year: yearNum,
          class_section_id: classSectionId,
        });
        const res = await fetch(apiUrl(`/api/engagement/attendance${query}`), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) throw new Error(`GET /api/engagement/attendance responded ${res.status}`);
        const body = await res.json();
        if (cancelled) return;
        setData(normalizeAttendance(body));
        setError(null);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.warn('useEngagementAttendance: /api/engagement/attendance fetch failed', err);
        setError(err);
        setData({ school_days: null, days: [], students: [] });
        setLoading(false);
      }
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, date, dayCount, yearNum, classSectionId, token, refreshTick]);

  const empty = !loading && !error && data.days.length === 0 && data.students.length === 0;

  return { data, loading, error, empty, refresh };
}

export default useEngagementAttendance;
