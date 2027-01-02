import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';

// Package TA (feature A): the teacher's week at a glance. One row per class
// the signed-in teacher may see, with the week's present/late/absent mark
// counts from attendance_records (Monday to today). Reads run through
// Supabase from the browser, so RLS applies the teacher_class_ids rule
// (0006: homeroom class plus every class of each year the teacher teaches a
// subject in) and no server route is needed.

// ISO date (YYYY-MM-DD) in local time.
function isoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Monday of the week the given date sits in (Monday-start weeks): Monday
// counts itself back to zero, Sunday back to the Monday six days ago.
function mondayOf(d) {
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return monday;
}

// Fold the week's attendance rows into per-class counts. attendance_records
// holds one row per pupil per day (unique student_id + date), so the counts
// are straight row counts by status; every mark of the week counts,
// corrections included, because a correction rewrites the same row rather
// than adding one.
function buildWeekRows(sections, records, profileId) {
  const countsBySection = new Map();
  for (const r of records || []) {
    const sectionId = r.student?.class_section_id;
    if (!sectionId) continue;
    const bucket = countsBySection.get(sectionId) || { present: 0, late: 0, absent: 0 };
    if (r.status === 'present') bucket.present += 1;
    else if (r.status === 'late') bucket.late += 1;
    else if (r.status === 'absent') bucket.absent += 1;
    countsBySection.set(sectionId, bucket);
  }
  // Homeroom classes first, then the rest; both groups keep the query's
  // year-then-name order.
  const homeroom = [];
  const rest = [];
  for (const s of sections || []) {
    const row = {
      id: s.id,
      year: s.year_num,
      name: s.name || '',
      label: `Year ${s.year_num} ${s.name || ''}`.trim(),
      present: 0,
      late: 0,
      absent: 0,
      hasMarks: false,
      isHomeroom: profileId != null && s.homeroom_teacher_id === profileId,
    };
    const bucket = countsBySection.get(s.id);
    if (bucket) {
      row.present = bucket.present;
      row.late = bucket.late;
      row.absent = bucket.absent;
      row.hasMarks = bucket.present + bucket.late + bucket.absent > 0;
    }
    (row.isHomeroom ? homeroom : rest).push(row);
  }
  return [...homeroom, ...rest];
}

// useTeacherWeek({ profileId }): per-class attendance totals for the current
// week (Monday to today) across every class the teacher rule allows, rows
// ordered homeroom first. profileId only decides the homeroom-first order,
// never the scope (RLS does that). Returns { data, loading, error, refresh }.
function useTeacherWeek({ profileId } = {}) {
  const { loading: authLoading } = useAuth();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  // The week window anchors once per mount: today and its week's Monday.
  const weekWindow = useMemo(function weekWindow() {
    const now = new Date();
    return { fromDate: isoDate(mondayOf(now)), toDate: isoDate(now) };
  }, []);

  useEffect(function fetchTeacherWeek() {
    // The auth session is restored asynchronously on mount: a query fired
    // before it lands runs without the bearer token and reads an empty
    // school under RLS (the same false-empty trap useEngagement.js guards).
    // Hold loading until the session is known.
    if (authLoading) return undefined;

    let cancelled = false;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const [sectionsResult, recordsResult] = await Promise.all([
          // No year filter: the card always shows the full teacher rule,
          // never a top-bar narrowed slice. The orders give the row order.
          supabase
            .from('class_sections')
            .select('id, name, year_num, homeroom_teacher_id')
            .order('year_num')
            .order('name'),
          supabase
            .from('attendance_records')
            .select('status, date, student_id, student:students(class_section_id)')
            .gte('date', weekWindow.fromDate)
            .lte('date', weekWindow.toDate),
        ]);
        if (cancelled) return;
        if (sectionsResult.error) throw sectionsResult.error;
        if (recordsResult.error) throw recordsResult.error;
        setRows(buildWeekRows(sectionsResult.data || [], recordsResult.data || [], profileId));
        setError(null);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.error('useTeacherWeek: failed to load the week', err);
        setError(err);
        setRows([]);
        setLoading(false);
      }
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, profileId, refreshTick, weekWindow]);

  return { data: rows, loading, error, refresh };
}

export default useTeacherWeek;
