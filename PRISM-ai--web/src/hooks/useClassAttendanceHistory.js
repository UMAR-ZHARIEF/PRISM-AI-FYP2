import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '../lib/supabase';

// The attendance notices service writes "Automatically marked absent: no
// mark by HH:MM" with marked_by null (package E); the notes prefix is the
// signal the whole app already relies on to spot those rows.
const AUTO_ABSENT_NOTE_PREFIX = 'Automatically marked absent';

// Package H46: the teacher's day-by-day attendance history for one class.
// Reads attendance_records for the pupils of the class between fromDate and
// toDate in ONE query through the signed-in client: the inner join on the
// students table keeps only this class's pupils, and row-level security
// keeps the rows inside the teacher's own classes, the same trust every
// other page puts in this client. The rows are grouped by day:
// { date, marked, present, absent, late, automatic } where automatic counts
// the absent rows whose notes start with the automatic-absent prefix. A day
// with no mark never gets a row, because a day row is only created by a
// record. Returns { data, loading, error, refresh }, the pattern of the
// other hooks.
function useClassAttendanceHistory(classId, fromDate, toDate) {
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  useEffect(function fetchHistory() {
    // Nothing selected yet (the class list is still resolving, or a teacher
    // without a class): keep the empty state, do not query.
    if (classId == null || !fromDate || !toDate) {
      setRecords([]);
      setLoading(false);
      setError(null);
      return undefined;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    async function run() {
      try {
        const { data, error: queryError } = await supabase
          .from('attendance_records')
          .select('id, date, status, notes, students!inner(id, class_section_id)')
          .eq('students.class_section_id', classId)
          .gte('date', fromDate)
          .lte('date', toDate)
          .order('date', { ascending: false });

        if (cancelled) return;
        if (queryError) throw queryError;
        setRecords(data || []);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.error('useClassAttendanceHistory: failed to load attendance history', err);
        setError(err);
        setRecords([]);
        setLoading(false);
      }
    }

    run();

    return function cleanup() {
      cancelled = true;
    };
  }, [classId, fromDate, toDate, refreshTick]);

  const data = useMemo(
    function groupByDay() {
      const byDay = new Map();
      (records || []).forEach(function countRow(r) {
        const day = byDay.get(r.date)
          || { date: r.date, marked: 0, present: 0, absent: 0, late: 0, automatic: 0 };
        day.marked += 1;
        if (r.status === 'present') day.present += 1;
        else if (r.status === 'absent') day.absent += 1;
        else if (r.status === 'late') day.late += 1;
        if (
          r.status === 'absent'
          && String(r.notes || '').startsWith(AUTO_ABSENT_NOTE_PREFIX)
        ) day.automatic += 1;
        byDay.set(r.date, day);
      });
      return Array.from(byDay.values()).sort(function newestFirst(a, b) {
        return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
      });
    },
    [records]
  );

  return { data, loading, error, refresh };
}

export default useClassAttendanceHistory;
