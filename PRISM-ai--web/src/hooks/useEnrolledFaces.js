import { useCallback, useEffect, useRef, useState } from 'react';

function normName(name) {
  return (name || '').toLowerCase().trim();
}
import { supabase } from '../lib/supabase';
import { aiUrl } from '../lib/api';

// Real face-enrollment status from the Express bridge:
// GET /api/ai/enrolled → { enrolled: [{ name, class, enrolled_at, student_uuid }] }.
// Use isEnrolled(student) to check one student: it matches on the Supabase
// UUID, and falls back to the (lowercased, trimmed) name only for legacy
// entries enrolled before UUID linking — so a namesake never shows as
// enrolled because another child with the same name is. enrolledNames is
// kept for callers that only need the raw name set. Polls every 30s so freshly enrolled students appear
// without a manual reload; call refresh() to refetch immediately (e.g. right
// after a successful enrollment).
function useEnrolledFaces() {
  const [enrolledNames, setEnrolledNames] = useState(() => new Set());
  const [enrolledUuids, setEnrolledUuids] = useState(() => new Set());
  const [legacyNames, setLegacyNames] = useState(() => new Set());
  const [enrolled, setEnrolled] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);
  // Warn once per outage instead of on every 30s poll while the server is down.
  const warnedRef = useRef(false);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  useEffect(function fetchEnrolledFaces() {
    let cancelled = false;

    function load() {
      // GET /api/ai/enrolled is staff-only now — send the signed-in user's
      // JWT so the server's requireStaff check passes.
      supabase.auth.getSession()
        .then(function resolveSession({ data }) {
          const token = data?.session?.access_token || '';
          return fetch(aiUrl('/api/ai/enrolled'), {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
          });
        })
        .then(function parseResponse(res) {
          if (!res.ok) throw new Error(`GET /api/ai/enrolled responded ${res.status}`);
          return res.json();
        })
        .then(function handleBody(body) {
          if (cancelled) return;
          const list = (body && body.enrolled) || [];
          const names = list
            .map(function toKey(e) { return normName(e && e.name); })
            .filter(Boolean);
          const uuids = list
            .map(function toUuid(e) { return (e && e.student_uuid) || ''; })
            .filter(Boolean);
          const legacy = list
            .filter(function isLegacy(e) { return e && !e.student_uuid; })
            .map(function toKey(e) { return normName(e.name); })
            .filter(Boolean);
          setEnrolled(list);
          setEnrolledNames(new Set(names));
          setEnrolledUuids(new Set(uuids));
          setLegacyNames(new Set(legacy));
          setError(null);
          setLoading(false);
          warnedRef.current = false;
        })
        .catch(function handleError(err) {
          if (cancelled) return;
          // Server may be down — keep the previous snapshot in place.
          if (!warnedRef.current) {
            console.warn('useEnrolledFaces: /api/ai/enrolled fetch failed', err);
            warnedRef.current = true;
          }
          setError(err);
          setLoading(false);
        });
    }

    load();
    const id = setInterval(load, 30000);

    return function cleanup() {
      cancelled = true;
      clearInterval(id);
    };
  }, [refreshTick]);

  const isEnrolled = useCallback(function isEnrolled(student) {
    if (!student) return false;
    if (student.id && enrolledUuids.has(student.id)) return true;
    const key = normName(student.full_name);
    return key ? legacyNames.has(key) : false;
  }, [enrolledUuids, legacyNames]);

  return { enrolledNames, enrolled, isEnrolled, loading, error, refresh };
}

export default useEnrolledFaces;
