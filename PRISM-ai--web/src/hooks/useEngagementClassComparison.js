import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { apiUrl } from '../lib/api';

// One bucket per class for the class comparison bars (plan 7.5). Data comes
// from the Express bridge: GET /api/engagement/classes is staff-only, so
// every request waits for the sign-in and carries the user's JWT.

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

// The window: "day" or "14d", or absent for the server default.
function validWindow(window) {
  return window === 'day' || window === '14d' ? window : null;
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

// Normalize one class row. Keys are read permissively (snake and camel), the
// way useEngagement.js reads its rows. class_section_id is kept as-is (ids
// are opaque); a missing share stays null, never a made-up zero.
function normalizeClass(row, index) {
  return {
    class_section_id: row ? (row.class_section_id ?? row.classSectionId) ?? null : null,
    year_num: pickNum(row, ['year_num', 'yearNum', 'year']),
    name: pickStr(row, ['name', 'class_name', 'className']),
    students: pickNum(row, ['students']),
    attentive_pct: pickNum(row, ['attentive_pct', 'attentivePct']),
    disengaged_pct: pickNum(row, ['disengaged_pct', 'disengagedPct']),
    no_face_pct: pickNum(row, ['no_face_pct', 'noFacePct']),
    id: row ? (row.class_section_id ?? row.classSectionId ?? index) : index,
  };
}

function normalizeClasses(body) {
  let list = [];
  if (Array.isArray(body)) list = body;
  else if (body && Array.isArray(body.classes)) list = body.classes;
  else if (body && Array.isArray(body.data)) list = body.data;
  else if (body && Array.isArray(body.rows)) list = body.rows;
  return list.map(normalizeClass);
}

// useEngagementClassComparison({ date, window, year }) — one row per class
// the caller may see, for date (YYYY-MM-DD) and window ("day" or "14d").
// Returns { data, loading, error, empty, refresh }; data is { classes: [{
// class_section_id, year_num, name, students, attentive_pct, disengaged_pct,
// no_face_pct }, ...] } with the route's snake_case keys so the chart
// components can walk the plan's shapes directly. `empty` is true only when
// the API answered OK with no classes for the window, distinct from `error`
// (request failed).
function useEngagementClassComparison({ date, window, year } = {}) {
  const { session, loading: authLoading } = useAuth();
  const token = session?.access_token;
  const [data, setData] = useState({ classes: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  const windowValue = validWindow(window);
  const yearNum = validYear(year);

  useEffect(function fetchClasses() {
    // The endpoint is staff-only (requireStaff). The auth session is restored
    // asynchronously on mount: fetching before it lands sends an auth-less
    // request, gets 401, and the card would show a false "couldn't load".
    if (authLoading) return undefined;

    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const query = buildQuery({ date, window: windowValue, year: yearNum });
        const res = await fetch(apiUrl(`/api/engagement/classes${query}`), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) throw new Error(`GET /api/engagement/classes responded ${res.status}`);
        const body = await res.json();
        if (cancelled) return;
        setData({ classes: normalizeClasses(body) });
        setError(null);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.warn('useEngagementClassComparison: /api/engagement/classes fetch failed', err);
        setError(err);
        setData({ classes: [] });
        setLoading(false);
      }
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, date, windowValue, yearNum, token, refreshTick]);

  const empty = !loading && !error && data.classes.length === 0;

  return { data, loading, error, empty, refresh };
}

export default useEngagementClassComparison;
