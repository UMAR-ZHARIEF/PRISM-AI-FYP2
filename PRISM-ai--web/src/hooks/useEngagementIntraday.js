import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { apiUrl } from '../lib/api';

// The day timeline buckets (plan 7.4): steps of 5, 10, 15 or 30 minutes
// across one day. Data comes from the Express bridge: GET
// /api/engagement/intraday is staff-only, so every request waits for the
// sign-in and carries the user's JWT.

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

// Step width: one of 5, 10, 15, 30, or absent for the server default
// (5 minutes, the user's choice). Anything else is omitted so the server's
// validation never has to answer a 400 for a client bug.
function validMinutes(minutes) {
  const n = Number(minutes);
  return n === 5 || n === 10 || n === 15 || n === 30 ? Math.round(n) : null;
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

// Normalize one bucket row. Keys are read permissively (snake and camel),
// the way useEngagement.js reads its rows; a missing share stays null,
// never a made-up zero.
function normalizeBucket(row, index) {
  return {
    start: row && row.start ? String(row.start).slice(0, 5) : '',
    end: row && row.end ? String(row.end).slice(0, 5) : '',
    students: pickNum(row, ['students']),
    readings: pickNum(row, ['readings']),
    attentive_pct: pickNum(row, ['attentive_pct', 'attentivePct']),
    disengaged_pct: pickNum(row, ['disengaged_pct', 'disengagedPct']),
    no_face_pct: pickNum(row, ['no_face_pct', 'noFacePct']),
    id: row ? (row.start ?? index) : index,
  };
}

// Normalize the per-student reading counts that ride along for captions.
function normalizeStudentReadings(row, index) {
  return {
    student_id: row ? (row.student_id ?? row.studentId) ?? null : null,
    readings: pickNum(row, ['readings']),
    id: row ? (row.student_id ?? row.studentId ?? index) : index,
  };
}

function normalizeIntraday(body) {
  if (Array.isArray(body)) return { buckets: body.map(normalizeBucket), students: [] };
  const src = body || {};
  const buckets = src.buckets ?? src.data ?? src.rows;
  const students = Array.isArray(src.students) ? src.students : [];
  return {
    buckets: (Array.isArray(buckets) ? buckets : []).map(normalizeBucket),
    students: students.map(normalizeStudentReadings),
  };
}

// useEngagementIntraday({ date, minutes, year }) — the timeline of one day
// (YYYY-MM-DD) cut into steps of `minutes`. Returns { data, loading, error,
// empty, refresh }; data is { buckets: [{ start, end, students, readings,
// attentive_pct, disengaged_pct, no_face_pct }, ...], students: [{
// student_id, readings }, ...] } with the route's snake_case keys so the
// chart components can walk the plan's shapes directly. Only the steps that
// have readings come back; the chart fills the gaps with nulls (never
// zeros) through fillGaps in engagementChartRules.js. `empty` is true only
// when the API answered OK with no buckets for the day, distinct from
// `error` (request failed).
function useEngagementIntraday({ date, minutes, year } = {}) {
  const { session, loading: authLoading } = useAuth();
  const token = session?.access_token;
  const [data, setData] = useState({ buckets: [], students: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  const step = validMinutes(minutes);
  const yearNum = validYear(year);

  useEffect(function fetchIntraday() {
    // The endpoint is staff-only (requireStaff). The auth session is restored
    // asynchronously on mount: fetching before it lands sends an auth-less
    // request, gets 401, and the card would show a false "couldn't load".
    if (authLoading) return undefined;

    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const query = buildQuery({ date, minutes: step, year: yearNum });
        const res = await fetch(apiUrl(`/api/engagement/intraday${query}`), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) throw new Error(`GET /api/engagement/intraday responded ${res.status}`);
        const body = await res.json();
        if (cancelled) return;
        setData(normalizeIntraday(body));
        setError(null);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.warn('useEngagementIntraday: /api/engagement/intraday fetch failed', err);
        setError(err);
        setData({ buckets: [], students: [] });
        setLoading(false);
      }
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, date, step, yearNum, token, refreshTick]);

  const empty = !loading && !error && data.buckets.length === 0;

  return { data, loading, error, empty, refresh };
}

export default useEngagementIntraday;
