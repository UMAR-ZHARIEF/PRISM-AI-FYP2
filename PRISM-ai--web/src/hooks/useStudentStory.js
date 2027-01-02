import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { supabase } from '../lib/supabase';

// useStudentStory(studentId, { days }) builds the daily timeline behind
// "The last 14 days" on the pupil profile (StudentStory.jsx). It reads the
// pupil's attendance_records, engagement_summaries and teacher_notes through
// the browser Supabase client, so RLS decides what the signed-in staff
// member may see; the hook adds no scoping of its own. Default export,
// contract { data, loading, error, refresh } per the data-hook rules.
//
// data is { days }: days is one entry per day that has a mark,
// a reading or a note, newest first. Measurements only, never a judgement,
// so each day carries facts (attendance status, attentive and off-camera
// shares, quoted notes) and nothing else.

// ISO date (YYYY-MM-DD) in local time, same rule as the profile page.
function isoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Local YYYY-MM-DD key for a timestamp value, null when unparseable. Notes
// carry created_at (timestamptz) and no date column, so a note's day is its
// local calendar day in the viewer's timezone; that lines it up with the
// date-only attendance and summary rows.
function localDayKey(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return isoDate(d);
}

// The *_pct columns hold 0-1 fractions (migration 0008), so scale to a whole
// percent for display. Anything non-numeric becomes null and is not shown.
function toPercent(fraction) {
  const n = Number(fraction);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

function useStudentStory(studentId, { days = 14 } = {}) {
  const { loading: authLoading } = useAuth();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(Boolean(studentId));
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(function refresh() {
    setRefreshTick(function bump(n) { return n + 1; });
  }, []);

  // Reset the fetch state synchronously whenever an input changes, during
  // render instead of inside the effect (per react-hooks/set-state-in-effect,
  // same pattern useTeacherNotes.js uses).
  const [fetchKey, setFetchKey] = useState({ studentId, days, refreshTick });
  if (
    fetchKey.studentId !== studentId ||
    fetchKey.days !== days ||
    fetchKey.refreshTick !== refreshTick
  ) {
    setFetchKey({ studentId, days, refreshTick });
    if (!studentId) {
      setData(null);
      setLoading(false);
      setError(null);
    } else {
      setLoading(true);
      setError(null);
    }
  }

  useEffect(function fetchStory() {
    // Auth-wait pattern (useEngagement.js): the session restore is async, so
    // hold loading until the session is known. After that the Supabase client
    // attaches the bearer token itself and RLS scopes every read; firing
    // earlier would race the restore and read as a signed-out user.
    if (authLoading) return undefined;
    if (!studentId) return undefined;

    let cancelled = false;

    async function load() {
      const windowDays = Number.isFinite(days) && days > 0 ? Math.floor(days) : 14;
      const start = new Date();
      start.setDate(start.getDate() - (windowDays - 1));
      const windowStart = isoDate(start);

      // Notes have no date column, so fetch them all for the pupil (the same
      // read useTeacherNotes does) and window them by local day in the
      // browser; a created_at filter here would compare UTC against the
      // local window start and drop notes written after local midnight.
      const [attendanceRes, summariesRes, notesRes] = await Promise.all([
        supabase
          .from('attendance_records')
          .select('date, status')
          .eq('student_id', studentId)
          .gte('date', windowStart)
          .order('date', { ascending: false }),
        supabase
          .from('engagement_summaries')
          .select('date, attentive_pct, no_face_pct')
          .eq('student_id', studentId)
          .gte('date', windowStart)
          .order('date', { ascending: false }),
        supabase
          .from('teacher_notes')
          .select('id, body, created_at, teacher:profiles(full_name)')
          .eq('student_id', studentId)
          .order('created_at', { ascending: false }),
      ]);

      if (cancelled) return;

      // engagement_summaries stays optional (the profile page already
      // degrades quietly when the table is missing or RLS-hidden);
      // attendance and notes failures are real errors and surface.
      if (summariesRes.error) {
        console.warn('useStudentStory: engagement_summaries unavailable', summariesRes.error.message);
      }
      const firstError = attendanceRes.error || notesRes.error;
      if (firstError) {
        setError(firstError);
        setData(null);
        setLoading(false);
        return;
      }

      const attendanceByDate = new Map();
      (attendanceRes.data || []).forEach(function keyAttendance(row) {
        if (row && row.date) attendanceByDate.set(String(row.date).slice(0, 10), row);
      });

      const summariesByDate = new Map();
      (summariesRes.error ? [] : (summariesRes.data || [])).forEach(function keySummary(row) {
        if (row && row.date) summariesByDate.set(String(row.date).slice(0, 10), row);
      });

      const notesByDate = new Map();
      (notesRes.data || []).forEach(function keyNote(note) {
        if (!note) return;
        const key = localDayKey(note.created_at);
        if (!key) return;
        const list = notesByDate.get(key) || [];
        list.push({
          id: note.id,
          body: note.body,
          author: (note.teacher && note.teacher.full_name) || 'Staff',
        });
        notesByDate.set(key, list);
      });

      // Newest first, one entry per day with something to show. A day with
      // no mark, no reading and no note is left out; the card says so.
      const storyDays = [];
      for (let i = 0; i < windowDays; i++) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const key = isoDate(d);
        const attendance = attendanceByDate.get(key) || null;
        const summary = summariesByDate.get(key) || null;
        const dayNotes = notesByDate.get(key) || [];
        if (!attendance && !summary && dayNotes.length === 0) continue;
        storyDays.push({
          date: key,
          attendance: attendance
            ? { status: attendance.status || null }
            : null,
          engagement: summary
            ? {
                attentivePct: toPercent(summary.attentive_pct),
                offCameraPct: toPercent(summary.no_face_pct),
              }
            : null,
          notes: dayNotes,
        });
      }

      setData({ days: storyDays });
      setError(null);
      setLoading(false);
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, studentId, days, refreshTick]);

  return { data, loading, error, refresh };
}

export default useStudentStory;
