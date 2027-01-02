import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { apiUrl } from '../lib/api';

// The feeling mix of one day (plan 7.2 as corrected). Data comes from the
// Express bridge: GET /api/engagement/emotions is staff-only, so every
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

// Normalize one feeling row. The route returns the feeling already lowercase
// and grouped (attentive side or disengaged side); the hook trims and
// lowercases again so one spelling survives whatever the bridge sends.
function normalizeFeeling(row, index) {
  const feeling = row && typeof row.feeling === 'string' ? row.feeling.trim().toLowerCase() : '';
  const group = row && typeof row.group === 'string' ? row.group.trim().toLowerCase() : '';
  return {
    feeling,
    group,
    readings: pickNum(row, ['readings', 'count']),
    id: `${feeling || 'feeling'}-${index}`,
  };
}

function normalizeEmotions(body) {
  const src = body && !Array.isArray(body) ? body : {};
  const list = Array.isArray(body)
    ? body
    : (src.emotions ?? src.data ?? src.rows) || [];
  return {
    emotions: (Array.isArray(list) ? list : []).map(normalizeFeeling),
    no_face_readings: pickNum(src, ['no_face_readings', 'noFaceReadings']) ?? 0,
    total_readings: pickNum(src, ['total_readings', 'totalReadings']),
    students: pickNum(src, ['students']),
  };
}

// useEngagementFeelings({ date, year }) — the feeling counts of one day
// (YYYY-MM-DD). Returns { data, loading, error, empty, refresh }; data is
// { emotions: [{ feeling, group, readings }, ...], no_face_readings,
// total_readings, students } with the route's snake_case keys so the chart
// components can walk the plan's shapes directly. The counts never mix
// no-face rows into a feeling: those arrive separately in no_face_readings,
// and the slice grouping itself lives in engagementChartRules.js
// (feelBuckets). `empty` is true only when the API answered OK with no
// readings at all, distinct from `error` (request failed).
function useEngagementFeelings({ date, year } = {}) {
  const { session, loading: authLoading } = useAuth();
  const token = session?.access_token;
  const [data, setData] = useState({ emotions: [], no_face_readings: 0, total_readings: null, students: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  const yearNum = validYear(year);

  useEffect(function fetchEmotions() {
    // The endpoint is staff-only (requireStaff). The auth session is restored
    // asynchronously on mount: fetching before it lands sends an auth-less
    // request, gets 401, and the card would show a false "couldn't load".
    if (authLoading) return undefined;

    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const query = buildQuery({ date, year: yearNum });
        const res = await fetch(apiUrl(`/api/engagement/emotions${query}`), {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) throw new Error(`GET /api/engagement/emotions responded ${res.status}`);
        const body = await res.json();
        if (cancelled) return;
        setData(normalizeEmotions(body));
        setError(null);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.warn('useEngagementFeelings: /api/engagement/emotions fetch failed', err);
        setError(err);
        setData({ emotions: [], no_face_readings: 0, total_readings: null, students: null });
        setLoading(false);
      }
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, date, yearNum, token, refreshTick]);

  const empty = !loading && !error && data.emotions.length === 0 && data.no_face_readings === 0;

  return { data, loading, error, empty, refresh };
}

export default useEngagementFeelings;
