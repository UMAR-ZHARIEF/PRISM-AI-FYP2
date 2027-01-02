import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';

// useMyTeacherNotes(): every teacher_notes row the signed-in teacher wrote,
// newest first. Rows carry the pupil's id, full_name, year_num and class
// name so MyNotes can show the "Year 1 Bestari" line and link each note to
// the pupil's profile.
//
// The read is direct Supabase, scoped with eq('teacher_id', user.id): the
// staff select policy would also return colleagues' notes, and the explicit
// filter is what keeps the page to "my notes". The auth-wait mirrors
// useEngagement.js: the session is restored asynchronously on mount, and a
// request fired before it lands would show a false empty state.
function useMyTeacherNotes() {
  const { user, loading: authLoading } = useAuth();
  const [notes, setNotes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  // The auth state this fetch depends on, flattened to one key. 'loading'
  // while the session is being restored, the user id once known, and
  // 'signed-out' when there is no session at all.
  const authKey = authLoading ? 'loading' : (user ? user.id : 'signed-out');

  // Reset the fetch state synchronously whenever authKey or refreshTick
  // changes, during render instead of inside the effect (per
  // react-hooks/set-state-in-effect). The signed-out branch resets to the
  // empty shape instead of leaving a spinner up forever.
  const [fetchKey, setFetchKey] = useState({ authKey, refreshTick });
  if (fetchKey.authKey !== authKey || fetchKey.refreshTick !== refreshTick) {
    setFetchKey({ authKey, refreshTick });
    if (authKey === 'signed-out') {
      setNotes([]);
      setLoading(false);
      setError(null);
    } else {
      setLoading(true);
      setError(null);
    }
  }

  useEffect(function fetchMyNotes() {
    if (authKey !== 'loading' && authKey !== 'signed-out') {
      let cancelled = false;

      supabase
        .from('teacher_notes')
        .select('id, body, created_at, student:students(id, full_name, year_num, class_section:class_sections(name))')
        .eq('teacher_id', authKey)
        .order('created_at', { ascending: false })
        .then(function handleResult({ data, error: queryError }) {
          if (cancelled) return;
          if (queryError) {
            console.error('useMyTeacherNotes: failed to load notes', queryError);
            setError(queryError);
            setNotes([]);
          } else {
            setNotes(data || []);
          }
          setLoading(false);
        });

      return function cleanup() {
        cancelled = true;
      };
    }

    return undefined;
  }, [authKey, refreshTick]);

  return { data: notes, loading, error, refresh };
}

export default useMyTeacherNotes;
