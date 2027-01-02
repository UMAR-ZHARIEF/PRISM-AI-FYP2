import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { apiUrl } from '../lib/api';

// One row per day for the attentive-share trend line (plan 7.3). Data comes
// from the Express bridge: GET /api/engagement/daily is staff-only, so every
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

// Normalize one day row. Keys are read permissively (snake and camel), the
// way useEngagement.js reads its rows; a missing share stays null, never a
// made-up zero.
function normalizeDay(row, index) {
  return {
    date: row && row.date ? String(row.date).slice(0, 10) : '',
    students: pickNum(row, ['students']),
    attentive_pct: pickNum(row, ['attentive_pct', 'attentivePct']),
    disengaged_pct: pickNum(row, ['disengaged_pct', 'disengagedPct']),
    no_face_pct: pickNum(row, ['no_face_pct', 'noFacePct']),
    id: row && (row.date ?? index),
  };
}

function normalizeDays(body) {
  let list = [];
  if (Array.isArray(body)) list = body;
  else if (body && Array.isArray(body.days)) list = body.days;
  else if (body && Array.isArray(body.data)) list = body.data;
  else if (body && Array.isArray(body.rows)) list = body.rows;
  return list.map(normalizeDay).filter(function dated(r) { return r.date; });
}

// useEngagementTrend({ date, days, year }) — one row per day of the window
// ending on date (YYYY-MM-DD). Returns { data, loading, error, empty,
// refresh }; data is { days: [{ date, students, attentive_pct,
// disengaged_pct, no_face_pct }, ...] } with the route's snake_case keys so
// the chart components can walk the plan's shapes directly. `empty` is true
// only when the API answered OK with no days for the window, distinct from
// `error` (request failed).
function useEngagementTrend({ date, days, year } = {}) {
  const { session, loading: authLoading } = useAuth();
  const token = session?.access_token;
  const [data, setData] = useState({ days: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  const dayCount = clampDays(days);
  const yearNum = validYear(year);

  useEffect(function fetchDaily() {
    // The endpoint is staff-only (requireStaff). The auth session is restored
    // asynchronously on mount: fetching before it lands sends an auth-less
    // request, gets 401, and the card would show a false "couldn't load".
    if (authLoading) return undefined;

    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const query = buildQuery({ date, days: dayCount, year: yearNum });
        const res = await fetch(apiUrl(`/api/engagement/daily${query}`), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) throw new Error(`GET /api/engagement/daily responded ${res.status}`);
        const body = await res.json();
        if (cancelled) return;
        setData({ days: normalizeDays(body) });
        setError(null);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.warn('useEngagementTrend: /api/engagement/daily fetch failed', err);
        setError(err);
        setData({ days: [] });
        setLoading(false);
      }
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, date, dayCount, yearNum, token, refreshTick]);

  const empty = !loading && !error && data.days.length === 0;

  return { data, loading, error, empty, refresh };
}

export default useEngagementTrend;
