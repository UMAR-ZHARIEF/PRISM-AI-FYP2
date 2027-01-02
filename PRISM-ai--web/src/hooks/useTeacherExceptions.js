import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';

// Package TB (teacher feature B): every LATE and ABSENT mark in a date
// range across every class the signed-in teacher may see. Reads run through
// Supabase from the browser, so RLS applies the teacher_class_ids rule
// (0006: homeroom class plus every class of each year the teacher teaches
// a subject in) and no server route is needed. The page never widens the
// rule: both queries below are scoped by RLS alone.

// Package E: the camera's notes prefix is the only camera signal. The
// camera write stores notes "AI detection from ..." with marked_by null
// (server.js); the attendance notices service stores "Automatically marked
// absent: no mark by HH:MM". Both rows have marked_by null, so the notes
// prefix is the signal that tells them apart (the same constants and rule
// Attendance.jsx uses).
const CAMERA_NOTE_PREFIX = 'AI detection';
const AUTO_ABSENT_NOTE_PREFIX = 'Automatically marked absent';

// Where one mark came from, from the notes prefixes first, then the
// marker. teacher = a staff user id on the row; unknown = no marker and
// no known prefix (not expected, kept honest for the display).
function classifySource(record) {
  const notes = String(record?.notes || '');
  if (notes.startsWith(CAMERA_NOTE_PREFIX)) return 'camera';
  if (notes.startsWith(AUTO_ABSENT_NOTE_PREFIX)) return 'auto';
  if (record?.marked_by) return 'teacher';
  return 'unknown';
}

// "Year 1 Bestari" from a class_sections row.
function classLabel(section) {
  if (!section) return '';
  return `Year ${section.year_num} ${section.name || ''}`.trim();
}

// Fold one attendance row into the shape the page renders. RLS has already
// narrowed the rows, so nothing here filters by class ownership.
function buildRow(record, sectionById) {
  const student = record?.student || null;
  const section = student ? sectionById.get(student.class_section_id) : null;
  return {
    id: record?.id,
    date: record?.date || '',
    status: record?.status || '',
    arrivalTime: record?.arrival_time || null,
    notes: record?.notes || '',
    markedByName: record?.marked_by_user?.full_name || null,
    source: classifySource(record),
    studentId: student?.id || null,
    studentName: student?.full_name || 'Unknown pupil',
    classId: student?.class_section_id || null,
    className: classLabel(section),
  };
}

// Newest first (date desc); within one day, by class then pupil name so
// the list reads in a stable order.
function compareRows(a, b) {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  const byClass = String(a.className).localeCompare(String(b.className), undefined, { sensitivity: 'base' });
  if (byClass !== 0) return byClass;
  return String(a.studentName).localeCompare(String(b.studentName), undefined, { sensitivity: 'base' });
}

// useTeacherExceptions({ fromDate, toDate }): the teacher's late and
// absent marks for the range, plus the class list (the same RLS scope) the
// page filters with. Returns { data, classes, loading, error, refresh }.
function useTeacherExceptions({ fromDate, toDate } = {}) {
  const { loading: authLoading } = useAuth();
  const [rows, setRows] = useState([]);
  const [classes, setClasses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  useEffect(function fetchTeacherExceptions() {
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
          // No year filter: the filter list is the full teacher rule, never
          // a top-bar narrowed slice. The orders give the dropdown order.
          supabase
            .from('class_sections')
            .select('id, name, year_num, homeroom_teacher_id')
            .order('year_num')
            .order('name'),
          supabase
            .from('attendance_records')
            .select(
              'id, date, status, arrival_time, notes, marked_by, ' +
              'student:students(id, full_name, class_section_id), ' +
              'marked_by_user:profiles(full_name)'
            )
            .in('status', ['late', 'absent'])
            .gte('date', fromDate)
            .lte('date', toDate)
            .order('date', { ascending: false }),
        ]);
        if (cancelled) return;
        if (sectionsResult.error) throw sectionsResult.error;
        if (recordsResult.error) throw recordsResult.error;

        const sections = sectionsResult.data || [];
        const sectionById = new Map(sections.map(function byId(s) { return [s.id, s]; }));
        const built = (recordsResult.data || [])
          .map(function toRow(r) { return buildRow(r, sectionById); })
          .sort(compareRows);

        setClasses(sections.map(function toLabel(s) {
          return { id: s.id, label: classLabel(s) };
        }));
        setRows(built);
        setError(null);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.error('useTeacherExceptions: failed to load the marks', err);
        setError(err);
        setRows([]);
        setClasses([]);
        setLoading(false);
      }
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, fromDate, toDate, refreshTick]);

  return { data: rows, classes, loading, error, refresh };
}

export default useTeacherExceptions;
