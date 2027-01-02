import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';

// useSchoolHolidays: the school's holiday calendar. Two sources are read
// together and merged into one list of { date, name }.
//
// 1. school_holidays (migration 0022: holiday_date date, name text, one row
//    per closed day). This is the "Add a holiday" list and stays the
//    primary source: every row is kept and its name wins on a shared date.
// 2. school_events (feature J, the Announcements block): rows whose
//    event_type is 'holiday' and whose class_section_id is null, meaning a
//    whole-school Holiday announcement. Its title is the holiday name, and
//    it is added only when its date has no school_holidays row.
//
// Read path: the browser supabase client, the same way the page's other
// hooks (useAttendance, useClassSections) read their tables. The RLS policy
// school_holidays_select_staff admits signed-in staff (public.is_staff()),
// and school_events_select_auth admits any signed-in user to SELECT, so no
// Express detour is needed; GET /api/school/holidays covers the same
// school_holidays table for the server side.
//
// Auth-wait (the useEngagement pattern): the session is restored
// asynchronously on mount, and the table is staff-only under RLS, so the
// query never fires before the session is known; signed-out stays an
// honest empty list instead of a doomed anon request.
//
// data: an array of { date, name } sorted by date (YYYY-MM-DD strings).
// The calendar is small (one school year of holidays), so the whole list
// is read once and every date lookup on the page runs against it locally.
function useSchoolHolidays() {
  const { session, loading: authLoading } = useAuth();

  const [holidays, setHolidays] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  useEffect(function fetchHolidays() {
    // Hold loading while the auth session is still unknown (useEngagement).
    if (authLoading) return undefined;

    let cancelled = false;

    async function load() {
      // Signed out (or the session not held): RLS would answer with an
      // empty list anyway; keep that state without firing a request.
      if (!session) {
        setHolidays([]);
        setError(null);
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const { data, error: queryError } = await supabase
          .from('school_holidays')
          .select('holiday_date, name')
          .order('holiday_date', { ascending: true });
        if (cancelled) return;
        if (queryError) throw queryError;
        const primary = (data || []).map(function toHoliday(row) {
          return { date: row.holiday_date, name: row.name };
        });
        const knownDates = new Set(primary.map(function dateOf(h) { return h.date; }));

        // Whole-school Holiday announcements. A failure here never fails the
        // hook: the school_holidays rows still stand on their own.
        let fromEvents = [];
        try {
          const { data: eventRows, error: eventError } = await supabase
            .from('school_events')
            .select('title, event_date')
            .eq('event_type', 'holiday')
            .is('class_section_id', null);
          if (cancelled) return;
          if (eventError) throw eventError;
          fromEvents = (eventRows || [])
            .filter(function notPrimary(h) { return !knownDates.has(h.event_date); })
            .map(function toHoliday(h) { return { date: h.event_date, name: h.title }; });
        } catch (eventErr) {
          if (cancelled) return;
          console.warn('useSchoolHolidays: failed to load school_events holidays', eventErr);
        }

        setHolidays(primary.concat(fromEvents).sort(function byDate(a, b) {
          return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
        }));
        setError(null);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.warn('useSchoolHolidays: failed to load school_holidays', err);
        setError(err);
        setHolidays([]);
        setLoading(false);
      }
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, session, refreshTick]);

  return { data: holidays, loading, error, refresh };
}

export default useSchoolHolidays;
