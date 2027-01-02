import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';

// Package TL (feature L): the data behind the "One file for the term" page.
// One load gathers everything the page needs to preview and build the file:
// every attendance record the signed-in teacher may see, plus the teacher's
// class list (the homeroom class plus every class of each year the teacher
// teaches a subject in, the teacher_class_ids rule).

// Both reads run through Supabase from the browser, so RLS applies the
// teacher rule (0005: attendance rows for pupils the teacher may see) and no
// server route is needed. The scope is never widened here: the page filters
// the loaded records, it never asks the database for more than the rule gives.

// PostgREST answers at most 1000 rows per request, and a term of marks can
// pass that cap, so the records read pages with .range() until a short page
// ends the loop. The order (date, then student_id) is unique per row
// (attendance_records is unique on student_id + date), so pages neither
// overlap nor skip rows. This mirrors the server's own selectAllRows.
const PAGE_SIZE = 1000;

async function fetchAllRecords() {
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('attendance_records')
      .select('date, status, arrival_time, notes, student:students(id, full_name, year_num, class_section:class_sections(id, name)), marker:profiles(full_name)')
      .order('date')
      .order('student_id')
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) return rows;
  }
}

// The teacher's class list, exactly the slice RLS hands back, in the hook's
// year-then-name order. The page orders it homeroom first for display.
async function fetchClasses() {
  const { data, error } = await supabase
    .from('class_sections')
    .select('id, name, year_num, homeroom_teacher_id')
    .order('year_num')
    .order('name');
  if (error) throw error;
  return data || [];
}

// useTeacherTermExport(): the whole term in the teacher's scope, loaded once.
// No options object: the page needs the unfiltered term first (its first and
// last day with marks set the default date range), and the class and date
// filters then run on the loaded records, so changing a filter never refetches.
// Returns { data, loading, error, refresh } with data = { records, classes }.
function useTeacherTermExport() {
  const { loading: authLoading } = useAuth();
  const [data, setData] = useState({ records: [], classes: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  useEffect(function fetchTermExportData() {
    // The auth session is restored asynchronously on mount: a query fired
    // before it lands runs without the bearer token and reads an empty
    // school under RLS (the same false-empty trap useTeacherWeek.js guards).
    // Hold loading until the session is known.
    if (authLoading) return undefined;

    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const [records, classes] = await Promise.all([fetchAllRecords(), fetchClasses()]);
        if (cancelled) return;
        setData({ records, classes });
        setError(null);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.error('useTeacherTermExport: failed to load the term', err);
        setError(err);
        setData({ records: [], classes: [] });
        setLoading(false);
      }
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, refreshTick]);

  return { data, loading, error, refresh };
}

export default useTeacherTermExport;
