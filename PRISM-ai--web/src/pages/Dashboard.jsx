import { useState, useEffect, useMemo, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  Camera, AlertTriangle, Activity, UserCheck, X,
  CalendarDays, Server, Cpu, Power, Download, ScanFace, Settings, ChevronDown,
  Users, UserX, ClipboardCheck, GraduationCap, Clock3
} from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, LineChart, Line } from 'recharts';
import { classColors } from '../data/mockData';
import { useToast } from '../components/Toast';
import { useYear } from '../layouts/dashboardContexts';
import DashboardAttendance from './DashboardAttendance';
import TeacherWeekCard from '../components/teacher/TeacherWeekCard';
import { SkeletonCard, SkeletonTable, SkeletonChart } from '../components/Skeleton';
import useStudents from '../hooks/useStudents';
import useClassSections from '../hooks/useClassSections';
import useAttendance from '../hooks/useAttendance';
import useTeacherWeek from '../hooks/useTeacherWeek';
import useEngagementTrend from '../hooks/useEngagementTrend';
import useEnrolledFaces from '../hooks/useEnrolledFaces';
import Papa from 'papaparse';
import './Engagement.css';
import useNotifications from '../hooks/useNotifications';
import useSchoolEvents from '../hooks/useSchoolEvents';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { apiUrl, aiUrl } from '../lib/api';
import './Dashboard.css';
import './AlmanacDashboard.css';

// Package E: notes prefix of the automatic absent rows the attendance
// notices service writes (marked_by null, notes
// "Automatically marked absent: no mark by HH:MM"). It tells those rows
// apart from the camera's "AI detection from ..." rows, which are the only
// other marked_by null rows.
const AUTO_ABSENT_NOTE_PREFIX = 'Automatically marked absent';

// ISO date helper (YYYY-MM-DD) in local time.
function isoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Axis tick label for the small engagement trend line: "Tue 29".
function trendTickDate(iso) {
  const d = new Date(`${iso}T00:00:00`);
  return Number.isNaN(d.getTime())
    ? String(iso)
    : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' });
}

// Tooltip label for the small engagement trend line, the house date style:
// "Tue, 29 December 2026".
function trendLongDate(iso) {
  const d = new Date(`${iso}T00:00:00`);
  return Number.isNaN(d.getTime())
    ? String(iso)
    : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
}

// Bucket an arrival time string (HH:MM[:SS]) into a coarse half-hour label.
function bucketArrival(t) {
  if (!t || typeof t !== 'string') return null;
  const parts = t.split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1] || 0);
  if (Number.isNaN(h)) return null;
  const half = m >= 30 ? 30 : 0;
  return `${String(h).padStart(2, '0')}:${String(half).padStart(2, '0')}`;
}

// First non-empty string among the alias keys (watchlist rows).
function pickFirstStr(row, keys) {
  for (const key of keys) {
    const raw = row[key];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return null;
}

// First numeric-ish value among the alias keys (watchlist rows); tolerates
// "78%"-style strings the same way useEngagement's row reading does.
function pickFirstNum(row, keys) {
  for (const key of keys) {
    const raw = row[key];
    if (raw == null) continue;
    const n = Number(String(raw).replace('%', '').trim());
    if (!Number.isNaN(n)) return n;
  }
  return null;
}

// One /api/engagement/risk row -> { id, name, className, score, band },
// snake/camel tolerant like useEngagement. Rows without a student id are
// dropped: the card links to the profile by id, so an id-less row can only
// render a dead link.
// Package TA: the row also carries the risk window's own figures, the raw
// material of the watchlist reason line. rolling/recent are the concern
// share (disengaged + no face) over the 14-day window and its last 3 days,
// so the attentive share is their complement; days_of_data is the count of
// summary days inside that window.
function normalizeWatchRow(row) {
  if (!row || typeof row !== 'object') return null;
  const id = row.student_id ?? row.studentId ?? row.id;
  if (id == null) return null;
  return {
    id: String(id),
    name: pickFirstStr(row, ['full_name', 'name', 'student_name', 'studentName']) || 'Unknown student',
    className: pickFirstStr(row, ['class', 'class_name', 'className', 'class_section']),
    score: pickFirstNum(row, ['risk_score', 'riskScore', 'score']),
    band: String(pickFirstStr(row, ['risk_band', 'riskBand', 'band']) || '').toLowerCase(),
    rollingConcernPct: pickFirstNum(row, ['rolling_disengaged', 'rollingDisengaged']),
    recentConcernPct: pickFirstNum(row, ['recent_disengaged', 'recentDisengaged']),
    daysOfData: pickFirstNum(row, ['days_of_data', 'daysOfData']),
  };
}

// ---- Package TA: watchlist reason line (measurements only) ----------------
// Denominator of the attendance phrase: the last 5 school days that carry
// any attendance mark. The three figures below mirror the risk model the
// route serves (server.js RISK_MIN_DAYS = 3, RISK_WINDOW_DAYS = 14), and 10
// percentage points is the shift that separates "fell"/"rose" from steady.
const WATCH_MARKED_DAYS = 5;
const WATCH_READING_MIN_DAYS = 3;
const WATCH_ATTENTION_STEP = 10;

// Attendance phrase from the pupil's own rows inside the last 5 marked
// days. Only counts, never a judgement word. A pupil whose marks do not
// cover the marked days gets no phrase: nothing measurable to claim.
function buildAttendancePhrase(watchId, recordsByStudent, markedDays) {
  if (!markedDays.length) return null;
  const mine = (recordsByStudent.get(watchId) || [])
    .filter(r => markedDays.includes(r.date));
  const absentCount = mine.filter(r => r.status === 'absent').length;
  const lateCount = mine.filter(r => r.status === 'late').length;
  const dayWord = `of ${markedDays.length} day${markedDays.length === 1 ? '' : 's'}`;
  const bits = [];
  if (absentCount > 0) bits.push(`absent ${absentCount} ${dayWord}`);
  if (lateCount > 0) bits.push(`late ${lateCount} ${dayWord}`);
  if (bits.length) return bits.join(' and ');
  if (mine.length === markedDays.length) {
    return `present all ${markedDays.length} day${markedDays.length === 1 ? '' : 's'}`;
  }
  return null;
}

// Attention phrase from the risk row the watchlist already holds: the
// attentive share is 100 minus the concern share, compared between the
// 14-day window and its last 3 days with readings. daysOfData gates the
// whole phrase: the route reads a null column as 0, so a short history
// would otherwise read as a perfect 100 percent attentive.
function buildAttentionPhrase(watch) {
  const days = watch.daysOfData;
  if (days == null || days < WATCH_READING_MIN_DAYS) return null;
  if (watch.rollingConcernPct == null || watch.recentConcernPct == null) return null;
  const base = 100 - watch.rollingConcernPct;
  const recent = 100 - watch.recentConcernPct;
  const shift = recent - base;
  if (shift <= -WATCH_ATTENTION_STEP) {
    return `attention fell from ${base} to ${recent} percent (last 3 days with data)`;
  }
  if (shift >= WATCH_ATTENTION_STEP) {
    return `attention rose from ${base} to ${recent} percent (last 3 days with data)`;
  }
  return `attention steady (last 3 days with data at ${recent} percent)`;
}

// One plain reason line under a watchlist row: attendance counts first,
// then the attentive-share comparison. With neither phrase measurable the
// line says there is too little data yet. Measurements only throughout.
function buildWatchReason(watch, recordsByStudent, markedDays) {
  const parts = [];
  const attendance = buildAttendancePhrase(watch.id, recordsByStudent, markedDays);
  if (attendance) parts.push(attendance);
  const attention = buildAttentionPhrase(watch);
  if (attention) parts.push(attention);
  return parts.length ? parts.join(', ') : 'too little data yet';
}

export default function Dashboard() {
  const [search, setSearch] = useState('');
  const [filterClass, setFilterClass] = useState('all');
  const [page, setPage] = useState(1);
  const [sortCol, setSortCol] = useState(null);
  const [sortDir, setSortDir] = useState('asc');
  const toast = useToast();
  const navigate = useNavigate();
  const PER_PAGE = 8;

  // Bulk "Mark All Present" progress (null total = idle).
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkProgress, setBulkProgress] = useState({ done: 0, total: 0 });

  // Per-row Edit modal state — holds the raw attendance record being edited.
  const [editRecord, setEditRecord] = useState(null);
  const [editStatus, setEditStatus] = useState('present');
  const [editTimeOut, setEditTimeOut] = useState('');
  const [editSaving, setEditSaving] = useState(false);

  // Year context (safe fallback if context not yet available). The hook call
  // is unconditional: outside the layout provider useYear() returns undefined
  // (createContext default), never throws, so the fallback is a value check.
  // setSelectedYear is the same setter the top bar's Year dropdown uses, so
  // the attendance card's own Year select (see handleCardYearChange) and the
  // top bar stay in step both ways.
  // yearChoices, allYearsLabel and yearChoicesShown are the top bar's own
  // Year choices, shared by the layout: the attendance card's Year select
  // offers exactly those (for a teacher: only the years the teacher teaches).
  const {
    selectedYear = null,
    setSelectedYear,
    yearChoices = [],
    allYearsLabel = 'All Years',
    yearChoicesShown = true,
  } = useYear() || {};

  // Today and the 7-day window ending today (anchored to local-time date math).
  const today = useMemo(() => isoDate(new Date()), []);
  const weekAgo = useMemo(() => {
    const d = new Date();
    d.setDate(d.getDate() - 6); // 7-day window inclusive of today
    return isoDate(d);
  }, []);

  // AI status polling — Hazwan's Express bridge tells us if the
  // face_recognition.py edge service is online and pushing detections.
  // This is independent of the Supabase data layer below; it only powers
  // the AI status badges on the dashboard cards.
  const [aiStatus, setAiStatus] = useState('offline');
  // The standby truth from /api/health: true only while the back end really
  // has a ready standby camera program (standbyState.standby). The badge may
  // say "AI Standby" only when this is true, never on a default value.
  const [aiStandby, setAiStandby] = useState(false);
  const [liveAiCount, setLiveAiCount] = useState(0);
  const [serverOnline, setServerOnline] = useState(null);
  const fetchAiStatus = useCallback(async () => {
    try {
      const res = await fetch(apiUrl('/api/health'));
      if (res.ok) {
        const data = await res.json();
        setServerOnline(true);
        setAiStatus(data.aiStatus || 'offline');
        setAiStandby(data.aiStandby === true);
        setLiveAiCount(data.studentsTracked || 0);
      } else {
        setServerOnline(false);
        setAiStatus('offline');
        setAiStandby(false);
      }
    } catch {
      // Express bridge not running — AI is offline as far as the UI is concerned.
      setServerOnline(false);
      setAiStatus('offline');
      setAiStandby(false);
    }
  }, []);
  useEffect(() => {
    fetchAiStatus();
    const interval = setInterval(fetchAiStatus, 5000);
    return () => clearInterval(interval);
  }, [fetchAiStatus]);

  // Data hooks. Year filter only matters for student/section enumeration;
  // attendance is filtered to year client-side via student.year_num.
  const hookYear = selectedYear || undefined;
  const { students: dbStudents, loading: studentsLoading } = useStudents({ year: hookYear });
  const { classSections, loading: sectionsLoading } = useClassSections({ year: hookYear });
  const { records: weekRecords, loading: attendanceLoading, refresh: refreshAttendance } = useAttendance({ fromDate: weekAgo, toDate: today });
  // The home engagement box (plan 7.7): a small 14-day attentive-share line
  // fed by the shared trend hook, in the page's chosen year. The hook waits
  // for sign-in and carries the bearer token like the other engagement hooks;
  // no new polling, the line refreshes when the page loads.
  const {
    data: engTrendData, loading: engTrendLoading, error: engTrendError,
  } = useEngagementTrend({ date: today, days: 14, year: hookYear });

  // One slot per calendar day of the 14-day window ending today (oldest
  // first). The route returns only days that have data, so the missing days
  // are built here: a day without data gets attentive null and the line
  // breaks there, never a zero (plan honesty rule 1).
  const engTrendDays = useMemo(function buildEngTrendDays() {
    const rows = engTrendData && Array.isArray(engTrendData.days) ? engTrendData.days : [];
    const byDate = new Map();
    rows.forEach(function indexRow(r) {
      if (r && r.date) byDate.set(String(r.date).slice(0, 10), r);
    });
    const end = new Date(`${today}T00:00:00`);
    const out = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date(end);
      d.setDate(d.getDate() - i);
      const iso = isoDate(d);
      const row = byDate.get(iso) || null;
      const students = row ? row.students : null;
      const attentive = row ? row.attentive_pct : null;
      const hasData = row != null && students != null && students > 0 && attentive != null;
      out.push({
        date: iso,
        students: hasData ? students : null,
        attentive: hasData ? attentive : null,
      });
    }
    return out;
  }, [engTrendData, today]);

  // Days that carry a point (students with a computable share).
  const engTrendDaysWithData = engTrendDays.filter(function hasPoint(d) { return d.attentive != null; });
  // Caption base: the student count of the latest day with data.
  const engTrendCaptionCount = engTrendDaysWithData.length > 0
    ? engTrendDaysWithData[engTrendDaysWithData.length - 1].students
    : null;
  // ── Engagement watchlist state (GET /api/engagement/risk, today) ──
  // Local fetch + state on purpose: the shared risk hook belongs to the
  // Engagement page (sibling package), and this card needs one unscoped read
  // for today. Failure is silent: the card shows a quiet note, never an error
  // banner on the dashboard.
  const [watchlistRows, setWatchlistRows] = useState([]);
  const [watchlistLoading, setWatchlistLoading] = useState(true);
  const [watchlistError, setWatchlistError] = useState(null);

  // Notifications for the panel at the bottom — same rows the topbar bell reads
  // (RLS already scopes them to the signed-in user). Loads independently, so it
  // never blocks the page skeleton below.
  const { notifications, unreadCount, loading: notifLoading } = useNotifications();

  // Upcoming school events (school_events table): today through the next 30
  // days, trimmed to the next few for the compact card beside Recent Activity.
  // Loads independently, like the notifications above.
  const eventsToDate = useMemo(() => {
    const d = new Date();
    d.setDate(d.getDate() + 30);
    return isoDate(d);
  }, []);
  const { events: schoolEvents, loading: eventsLoading } = useSchoolEvents({ fromDate: today, toDate: eventsToDate });

  const loading = studentsLoading || sectionsLoading || attendanceLoading;

  // Year-scoped attendance: when a year is selected, drop records whose
  // joined student is in a different year.
  const yearRecords = useMemo(() => {
    if (!selectedYear) return weekRecords;
    return weekRecords.filter(r => r.student?.year_num === selectedYear);
  }, [weekRecords, selectedYear]);

  // Admins see the selected school scope; teachers stay within assigned classes.
  const { profile, user, session, loading: authLoading } = useAuth();
  const watchToken = session?.access_token;
  const role = profile?.role;
  const isAdmin = role === 'admin';
  const isTeacher = role === 'teacher';

  // Package TA (feature A): the teacher's week at a glance. The hook reads
  // class_sections and attendance_records through Supabase from the browser
  // (RLS applies the teacher_class_ids rule; no new server route), so the
  // card renders for teachers only, above Attendance by Class. Admins keep
  // today's dashboard unchanged. The card fetches independently of the
  // page's loading gate, exactly like the notifications and events hooks.
  const {
    data: teacherWeekRows,
    loading: teacherWeekLoading,
    error: teacherWeekError,
    refresh: refreshTeacherWeek,
  } = useTeacherWeek({ profileId: profile?.id });

  // Realtime: when any attendance_records row changes (AI camera insert, manual
  // mark, edit, delete), pull a fresh copy through the hooks so the dashboard
  // updates without waiting for a poll. The week card (useTeacherWeek above)
  // refreshes with the attendance hook so its counts stay in step. This is
  // data-layer only; the AI online/offline badge keeps its own /api/health
  // polling. Declared after the hooks it refreshes so the deps read real
  // bindings.
  useEffect(() => {
    const channel = supabase
      .channel('dashboard-attendance')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'attendance_records' },
        () => {
          if (refreshAttendance) refreshAttendance();
          if (refreshTeacherWeek) refreshTeacherWeek();
        }
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [refreshAttendance, refreshTeacherWeek]);

  // Watchlist fetch: held until the auth session is known so the card never
  // renders a false "unavailable" from a pre-session 401 (same rule the
  // engagement hooks follow).
  useEffect(function fetchWatchlist() {
    if (authLoading) return undefined;

    let cancelled = false;

    async function load() {
      setWatchlistLoading(true);
      setWatchlistError(null);
      try {
        const res = await fetch(apiUrl(`/api/engagement/risk?date=${encodeURIComponent(today)}`), {
          headers: watchToken ? { Authorization: `Bearer ${watchToken}` } : {},
        });
        if (!res.ok) throw new Error(`GET /api/engagement/risk responded ${res.status}`);
        const body = await res.json();
        if (cancelled) return;
        const list = Array.isArray(body)
          ? body
          : ((body && (body.rows || body.data || body.summaries || body.students)) || []);
        setWatchlistRows(list.map(normalizeWatchRow).filter(Boolean));
        setWatchlistError(null);
        setWatchlistLoading(false);
      } catch (err) {
        if (cancelled) return;
        console.warn('Dashboard: /api/engagement/risk fetch failed', err);
        setWatchlistRows([]);
        setWatchlistError(err);
        setWatchlistLoading(false);
      }
    }

    load();

    return function cleanup() {
      cancelled = true;
    };
  }, [authLoading, today, watchToken]);

  // Up to five watch/high students, worst score first (null scores sort last).
  const watchlist = useMemo(function rankWatchlist() {
    const visibleStudents = new Set(dbStudents.map(student => String(student.id)));
    return watchlistRows
      .filter(row => (!isTeacher && !selectedYear) || visibleStudents.has(row.id))
      .filter(function flagged(r) { return r.band === 'watch' || r.band === 'high'; })
      .sort(function byScoreDesc(a, b) { return (b.score ?? -1) - (a.score ?? -1); })
      .slice(0, 5);
  }, [watchlistRows, dbStudents, isTeacher, selectedYear]);

  // Package TA (feature D): the reason line's attendance source. The marked
  // days are the last 5 distinct dates that carry any attendance mark in the
  // week window the page already loads (most recent first); each pupil's own
  // rows inside those days give the counts. No extra query: weekRecords is
  // the same read the page already made, scoped by RLS like the risk rows.
  const watchMarkedDays = useMemo(function findMarkedDays() {
    const dates = new Set();
    for (const r of weekRecords) {
      if (r.date) dates.add(r.date);
    }
    return Array.from(dates).sort().reverse().slice(0, WATCH_MARKED_DAYS);
  }, [weekRecords]);

  const watchRecordsByStudent = useMemo(function groupWatchRecords() {
    const map = new Map();
    const allow = new Set(watchMarkedDays);
    for (const r of weekRecords) {
      if (!allow.has(r.date)) continue;
      const key = String(r.student_id);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(r);
    }
    return map;
  }, [weekRecords, watchMarkedDays]);

  // Students by id (string keys, matching watchlist row ids): resolves a risk
  // row to the student's class_section_id for the at-risk scope filter below.
  const studentById = useMemo(() => {
    const map = new Map();
    for (const s of dbStudents) map.set(String(s.id), s);
    return map;
  }, [dbStudents]);

  // ONE at-risk rule (decisions.md): a pupil is at risk when the two-week
  // score's band is High. Same source the Engagement page reads
  // (/api/engagement/risk, rows already fetched above for the watchlist),
  // never the same-day at_risk flag the class-average gate can clear.
  // Scope: teacher classes come from the route itself, the year from the
  // year-scoped students hook (the same gate the watchlist applies), and the
  // class filter (a section id) from the student's class_section_id.
  const atRiskHighCount = useMemo(() => {
    const visible = (!isTeacher && !selectedYear) ? null : studentById;
    return watchlistRows
      .filter(row => row.band === 'high')
      .filter(row => !visible || visible.has(row.id))
      .filter(row => filterClass === 'all'
        || studentById.get(row.id)?.class_section_id === filterClass)
      .length;
  }, [watchlistRows, studentById, isTeacher, selectedYear, filterClass]);

  // null == "no client-side filter" (admin / non-teacher).
  // For a teacher the ids are EVERY class_sections row this page holds. The
  // browser fetch of classSections already arrives narrowed by the database
  // (RLS) to the teacher rule, the homeroom class plus every class of each
  // year the teacher teaches a subject in, so the page must not narrow it
  // again to homerooms only. [] (empty array) == teacher with no classes
  // under that rule.
  const myClassSectionIds = useMemo(() => {
    if (!isTeacher) return null;
    return classSections.map(s => s.id);
  }, [classSections, isTeacher]);

  // Feature J: an announcement aimed at ONE class shows only to staff who may
  // see that class: an administrator sees all (myClassSectionIds is null), a
  // teacher sees the classes the page already holds from the teacher rule
  // (myClassSectionIds above). A null class_section_id stays school-wide.
  const visibleEvents = useMemo(() => {
    const allow = isTeacher ? myClassSectionIds : null;
    return schoolEvents.filter((ev) => !ev.class_section_id || !allow || allow.includes(ev.class_section_id));
  }, [schoolEvents, isTeacher, myClassSectionIds]);
  const upcomingEvents = useMemo(() => visibleEvents.slice(0, 5), [visibleEvents]);

  // class_sections rows by id, for the "For Year 1 Bestari" small print. The
  // list is year-filtered when a year is chosen, so a class outside it falls
  // back to the plain words "one class".
  const classById = useMemo(
    () => new Map(classSections.map((s) => [s.id, s])),
    [classSections]
  );
  const eventClassLabel = (classSectionId) => {
    const s = classById.get(classSectionId);
    return s ? `Year ${s.year_num} ${s.name}` : 'one class';
  };

  const scopeToMine = isTeacher;
  const myClasses = useMemo(() => {
    if (!profile?.id) return [];
    return classSections.filter(s => s.homeroom_teacher_id === profile.id);
  }, [classSections, profile?.id]);
  const hasHomeroomClass = myClasses.length > 0;
  const assignedClassLabel = myClasses.map(c => `Year ${c.year_num} ${c.name}`).join(', ');

  // Class sections narrowed to the teacher's classes under the rule (see
  // myClassSectionIds) while "My Classes" is
  // active; pass-through otherwise. Drives the class-breakdown panel AND the
  // Today's Attendance class filter, so the dropdown never offers classes
  // outside the current view scope.
  const scopedSections = useMemo(() => (
    scopeToMine
      ? classSections.filter(s => myClassSectionIds.includes(s.id))
      : classSections
  ), [classSections, myClassSectionIds, scopeToMine]);


  // Scoped students + records. When not scoping, these are pass-throughs.
  const scopedStudents = useMemo(() => {
    if (!scopeToMine) return dbStudents;
    const allow = new Set(myClassSectionIds);
    return dbStudents.filter(s => allow.has(s.class_section_id));
  }, [dbStudents, myClassSectionIds, scopeToMine]);

  const scopedRecords = useMemo(() => {
    if (!scopeToMine) return yearRecords;
    const allow = new Set(myClassSectionIds);
    return yearRecords.filter(r => allow.has(r.student?.class_section_id));
  }, [yearRecords, myClassSectionIds, scopeToMine]);

  // Today's records only.
  const todayRecords = useMemo(
    () => scopedRecords.filter(r => r.date === today),
    [scopedRecords, today]
  );

  // D1: attendance rows embed `student:students(*)` (useAttendance), which
  // does not include the nested class_section row, so
  // r.student.class_section is always undefined on this page and the
  // Today's Attendance table fell back to the dash placeholder even for
  // students whose class is known. Resolve the class name from the students
  // hook instead (same query the Students page uses, embeds intact). The
  // placeholder in the table stays reserved for students that genuinely
  // have no class assignment in the data.
  const classByStudentId = useMemo(() => {
    const map = new Map();
    for (const s of dbStudents) {
      const sectionName = s.class_section?.name;
      if (s.id && sectionName) map.set(s.id, sectionName);
    }
    return map;
  }, [dbStudents]);

  // Today's counts straight off the records.
  const present = useMemo(() => todayRecords.filter(r => r.status === 'present').length, [todayRecords]);
  const absent = useMemo(() => todayRecords.filter(r => r.status === 'absent').length, [todayRecords]);
  const late = useMemo(() => todayRecords.filter(r => r.status === 'late').length, [todayRecords]);

  // Total students for the selected year / scope.
  const totalStudents = scopedStudents.length;
  const attendanceRate = totalStudents > 0 ? Math.round((present / totalStudents) * 100) : 0;

  // Active teachers count for admin executive KPI: unique homeroom teachers assigned across class sections
  const activeTeacherCount = useMemo(() => {
    const teacherIds = new Set(classSections.map(s => s.homeroom_teacher_id).filter(Boolean));
    return teacherIds.size;
  }, [classSections]);

  // Biometric enrolment status & coverage rate
  const { isEnrolled, enrolled: enrolledList, loading: enrollmentLoading, error: enrollmentError } = useEnrolledFaces();
  const enrolledStudentsCount = useMemo(() => {
    if (!scopedStudents || scopedStudents.length === 0) return enrolledList?.length || 0;
    return scopedStudents.filter(s => isEnrolled(s)).length;
  }, [scopedStudents, isEnrolled, enrolledList]);

  const unenrolledCount = Math.max(0, (scopedStudents?.length || 0) - enrolledStudentsCount);
  const biometricCoverageRate = scopedStudents?.length > 0
    ? Math.round((enrolledStudentsCount / scopedStudents.length) * 100)
    : 0;

  // Biometric parental consent tracking
  const [pendingConsentCount, setPendingConsentCount] = useState(0);
  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    supabase
      .from('biometric_consents')
      .select('student_id, granted, revoked_at')
      .is('revoked_at', null)
      .then(({ data, error }) => {
        if (cancelled || error) return;
        const grantedSet = new Set((data || []).filter(r => r.granted).map(r => r.student_id));
        const pending = (scopedStudents || []).filter(s => !grantedSet.has(s.id)).length;
        setPendingConsentCount(pending);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [isAdmin, scopedStudents]);

  // Restart AI engine handler for admin
  const [restartingAi, setRestartingAi] = useState(false);
  const handleRestartAi = async () => {
    if (restartingAi) return;
    setRestartingAi(true);
    try {
      const token = session?.access_token;
      const res = await fetch(aiUrl('/api/ai/restart'), {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (res.ok) {
        toast('AI Edge recognition service restarted', 'success');
        fetchAiStatus();
      } else {
        toast('Could not restart AI engine', 'error');
      }
    } catch {
      toast('Network error connecting to bridge server', 'error');
    } finally {
      setRestartingAi(false);
    }
  };

  // Class-by-class stats — single attendance pass, grouped client-side by class_section_id.
  const filteredClassAttendance = useMemo(() => {
    const byClass = new Map();
    for (const r of todayRecords) {
      const id = r.student?.class_section_id;
      if (!id) continue;
      if (!byClass.has(id)) byClass.set(id, { present: 0, absent: 0, late: 0 });
      const bucket = byClass.get(id);
      if (r.status === 'present') bucket.present += 1;
      else if (r.status === 'absent') bucket.absent += 1;
      else if (r.status === 'late') bucket.late += 1;
    }
    // Total students per section, scoped to current year + view scope.
    const totalsBySection = new Map();
    for (const s of scopedStudents) {
      const id = s.class_section_id;
      if (!id) continue;
      totalsBySection.set(id, (totalsBySection.get(id) || 0) + 1);
    }
    // Rendered sections follow the current view scope (teacher's classes
    // under the rule while "My Classes" is active).
    return scopedSections.map(section => {
      const counts = byClass.get(section.id) || { present: 0, absent: 0, late: 0 };
      const totalForSection = totalsBySection.get(section.id) || (counts.present + counts.absent + counts.late);
      return {
        id: section.id,
        class: section.name,
        year: section.year_num,
        present: counts.present,
        absent: counts.absent,
        late: counts.late,
        total: totalForSection,
      };
    });
  }, [todayRecords, scopedStudents, scopedSections]);

  // Weekly chart data: last 7 days, present/absent/late counts per day.
  const weeklyAttendance = useMemo(() => {
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const iso = isoDate(d);
      const label = d.toLocaleDateString('en-GB', { weekday: 'short' });
      days.push({ iso, day: label, present: 0, absent: 0, late: 0 });
    }
    const byIso = new Map(days.map(d => [d.iso, d]));
    for (const r of scopedRecords) {
      const bucket = byIso.get(r.date);
      if (!bucket) continue;
      if (r.status === 'present') bucket.present += 1;
      else if (r.status === 'absent') bucket.absent += 1;
      else if (r.status === 'late') bucket.late += 1;
    }
    return days;
  }, [scopedRecords]);

  // Arrival time distribution for today (half-hour buckets, sorted by time).
  const dailyArrivalTimes = useMemo(() => {
    const buckets = new Map();
    for (const r of todayRecords) {
      const key = bucketArrival(r.arrival_time);
      if (!key) continue;
      buckets.set(key, (buckets.get(key) || 0) + 1);
    }
    return Array.from(buckets.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([time, count]) => ({ time, count }));
  }, [todayRecords]);

  // Recent activity: today's records replayed newest-first. Rows with no human
  // marker are AI camera check-ins (the edge service writes marked_by = null);
  // everything else was marked manually — we don't join the marker's profile,
  // so those lines are phrased without an actor.
  // Package E: an automatic absent row (marked_by null, notes prefix) is the
  // notices service, not the camera: its line says the pupil was marked
  // absent automatically instead of claiming a face-recognition check-in.
  const recentActivity = useMemo(() => {
    return todayRecords.map(r => {
      const name = r.student?.full_name || 'Unknown student';
      // D1: resolve through the students hook — the attendance embed does
      // not carry the class_section row (see classByStudentId above).
      const cls = r.student?.class_section?.name || classByStudentId.get(r.student_id) || '';
      const where = r.student?.year_num
        ? ` (Year ${r.student.year_num}${cls ? ` ${cls}` : ''})`
        : (cls ? ` (${cls})` : '');
      const time = (r.arrival_time || '').slice(0, 5) || (r.marked_at ? new Date(r.marked_at).toTimeString().slice(0, 5) : '');
      const isAuto = (r.notes || '').startsWith(AUTO_ABSENT_NOTE_PREFIX);
      const isAI = !r.marked_by && !isAuto;
      return {
        id: r.id || r.student_id,
        user: isAI || isAuto ? 'System' : null,
        action: isAuto
          ? `Marked ${name}${where} as ${r.status} automatically`
          : isAI
            ? `${name}${where} checked in via face recognition`
            : `Marked ${name}${where} as ${r.status}`,
        time,
        type: r.status === 'present' ? 'success' : r.status === 'late' ? 'warning' : 'danger',
      };
    })
      .sort((a, b) => b.time.localeCompare(a.time))
      .slice(0, 12);
  }, [todayRecords, classByStudentId]);

  // Map class_section_id to section name as an instant fallback
  const classSectionNameById = useMemo(() => {
    const map = {};
    for (const cs of classSections || []) {
      if (cs.id && cs.name) map[cs.id] = cs.name;
    }
    return map;
  }, [classSections]);

  // Flatten today's records into the legacy row shape so the table renders unchanged.
  // `record` keeps the raw Supabase row so the per-row Edit modal can update by id.
  // Time Out reads time_out (added by migration 0005_app_settings_and_checkout.sql).
  const todayRows = useMemo(() => todayRecords.map(r => ({
    studentId: r.student_id,
    name: r.student?.full_name || '',
    class: r.student?.class_section?.name || classByStudentId.get(r.student_id) || classSectionNameById[r.student?.class_section_id] || '',
    year: r.student?.year_num,
    // Section id for the class filter: the filter value is the id because
    // class names repeat in every year, so matching must go by id.
    sectionId: r.student?.class_section_id || null,
    status: r.status,
    // HH:MM (24h) everywhere — Postgres returns time columns as HH:MM:SS.
    timeIn: (r.arrival_time || '').slice(0, 5),
    timeOut: (r.time_out || '').slice(0, 5),
    record: r,
  })), [todayRecords, classByStudentId, classSectionNameById]);

  // Export the current attendance scope as a CSV (not an official MOE template).
  const handleExportSchoolReport = () => {
    if (todayRows.length === 0) {
      toast('No attendance records available for today', 'info');
      return;
    }
    const csvRows = todayRows.map(r => ({
      'Date': today,
      'Student Name': r.name,
      'Class': r.class || 'N/A',
      'Year': r.year != null ? `Year ${r.year}` : 'N/A',
      'Status': (r.status || 'absent').toUpperCase(),
      'Arrival Time': r.timeIn || '—',
      'Departure Time': r.timeOut || '—',
    }));
    const csv = Papa.unparse(csvRows);
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `PRISM-AI_Attendance_${today}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast(`Exported attendance CSV (${todayRows.length} records)`, 'success');
  };

  // Class filter options come from the real class_sections table (P7),
  // narrowed to the current view scope (see scopedSections). The filter value
  // is the class SECTION id, not the name: every year repeats the same five
  // names, so under All Years a name would stand for six classes at once.
  // With a year selected only that year's sections are offered (and the
  // sections hook fetches year-scoped); with All Years the full list is
  // grouped by year in the select (see DashboardAttendance). Search by name
  // is independent of this and keeps working.
  const classFilterSections = useMemo(() => (
    selectedYear
      ? scopedSections.filter(s => s.year_num === selectedYear)
      : scopedSections
  ), [scopedSections, selectedYear]);

  // The active class-filter id resolved back to its section, for labels that
  // need the human-readable class (Mark All Present confirm text).
  const filterClassSection = useMemo(
    () => classFilterSections.find(s => s.id === filterClass) || null,
    [classFilterSections, filterClass]
  );

  const filtered = todayRows.filter(a => {
    const matchSearch = a.name.toLowerCase().includes(search.toLowerCase());
    const matchClass = filterClass === 'all' || a.sectionId === filterClass;
    return matchSearch && matchClass;
  }).sort((a, b) => {
    if (!sortCol) return 0;
    const av = a[sortCol] || '';
    const bv = b[sortCol] || '';
    const cmp = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
    return sortDir === 'asc' ? cmp : -cmp;
  });

  const totalPages = Math.ceil(filtered.length / PER_PAGE);
  const paged = filtered.slice((page - 1) * PER_PAGE, page * PER_PAGE);

  // Reset to page 1 when filters change.
  useEffect(() => {
    setPage(1);
  }, [search, filterClass]);

  // If the active class filter (a section id) falls outside the visible
  // options (the year changed, or scope switched to "mine" and the class
  // isn't one of the teacher's classes), fall back to All Classes so the
  // select never holds a phantom value.
  useEffect(() => {
    if (filterClass !== 'all' && !classFilterSections.some(s => s.id === filterClass)) {
      setFilterClass('all');
    }
  }, [classFilterSections, filterClass]);

  const handleSort = (col) => {
    if (sortCol === col) {
      setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    } else {
      setSortCol(col);
      setSortDir('asc');
    }
    setPage(1);
  };


  const teacherStatCards = [
    { label: 'Your students', value: totalStudents, tone: 's-blue', icon: Users, change: `${scopedSections.length} assigned classes` },
    { label: 'Marked present', value: present, tone: 's-green', icon: ClipboardCheck, change: `${attendanceRate}% marked present` },
    { label: 'Marked absent', value: absent, tone: 's-red', icon: UserX, change: 'Recorded absences today' },
    { label: 'Late arrivals', value: late, tone: 's-orange', icon: Clock3, change: 'Recorded late check-ins' },
  ];

  const adminStatCards = [
    {
      label: 'School attendance',
      value: todayRecords.length === 0 ? '—' : `${attendanceRate}%`,
      icon: ClipboardCheck,
      tone: attendanceRate >= 90 ? 's-green' : attendanceRate >= 75 ? 's-orange' : 's-red',
      change: todayRecords.length === 0 ? 'Awaiting today’s first check-in' : `${present} marked present / ${totalStudents} students`,
    },
    {
      label: 'Enrolled students',
      value: totalStudents,
      icon: Users,
      tone: 's-blue',
      // E6: count matches the year view: "30 classes" under All Years,
      // "5 classes in Year 3" with a year selected (classSections is
      // fetched year-scoped, so the number is that year's real classes).
      change: selectedYear
        ? `${classSections.length} classes in Year ${selectedYear}`
        : `${classSections.length} classes`,
    },
    {
      label: 'Homeroom teachers',
      value: activeTeacherCount,
      icon: GraduationCap,
      tone: 's-yellow',
      change: 'Assigned to the selected classes',
    },
    {
      label: 'Face registration',
      icon: ScanFace,
      value: enrollmentLoading ? '…' : enrollmentError ? '—' : `${biometricCoverageRate}%`,
      tone: biometricCoverageRate >= 80 ? 's-green' : 's-orange',
      change: enrollmentLoading ? 'Checking enrollment' : enrollmentError ? 'Enrollment service unavailable' : `${enrolledStudentsCount}/${totalStudents} enrolled · ${unenrolledCount} pending`,
    },
  ];

  const statCards = isAdmin ? adminStatCards : teacherStatCards;

  if (loading) {
    return (
      <div className="dashboard-page">
        <div className="page-header">
          <div>
            <h1><span className="word k">Dashboard</span></h1>
            <p className="page-subtitle">Loading...</p>
          </div>
        </div>
        <div className="grid-4 section-gap">{[1,2,3,4].map(i => <SkeletonCard key={i} />)}</div>
        <div className="dashboard-grid section-gap"><SkeletonChart /><SkeletonChart /></div>
        <SkeletonTable rows={5} cols={6} />
      </div>
    );
  }

  const noAttendanceToday = todayRecords.length === 0;

  // ---------- Bulk: Mark All Present (P1) ---------------------------------
  // Marks the FULL roster in the current view scope (not just students who
  // already have a record today — the whole point on a quiet morning) plus
  // the class filter; the search box is a table-local nicety and does not
  // narrow the bulk write. Same row shape as hooks/useMarkAttendance.js;
  // RLS naturally limits teachers to their own classes' records.
  const handleMarkAllPresent = async () => {
    if (bulkBusy) return;
    // The class filter value is a section id (names repeat across years), so
    // the roster narrows by the student's class_section_id, not the name.
    const roster = scopedStudents.filter(
      s => filterClass === 'all' || s.class_section_id === filterClass
    );
    if (roster.length === 0) {
      toast('No students in this view yet — nothing to mark', 'info');
      return;
    }
    const scopeLabel = !filterClassSection
      ? 'all students in this view'
      : selectedYear
        ? `all students in ${filterClassSection.name}`
        : `all students in Year ${filterClassSection.year_num} ${filterClassSection.name}`;
    // D3: a today's record with no marker (marked_by empty) is a camera
    // check-in, the same signal recentActivity uses for isAI above. The
    // bulk write must not overwrite it, so those students are left out of
    // the rows below and both messages say so.
    // Package E: an automatic absent row (notes "Automatically marked
    // absent") is NOT camera work: the teacher's correction wins, so it is
    // not skipped and Mark All Present overwrites it like any teacher row.
    const cameraMarkedIds = new Set(
      todayRecords
        .filter(r => !r.marked_by && !(r.notes || '').startsWith(AUTO_ABSENT_NOTE_PREFIX))
        .map(r => r.student_id)
    );
    const skippedCount = roster.filter(s => cameraMarkedIds.has(s.id)).length;
    const confirmed = window.confirm(
      skippedCount > 0
        ? `Mark ${scopeLabel} present for today (${roster.length} student${roster.length === 1 ? '' : 's'})? ${skippedCount} ${skippedCount === 1 ? 'student was' : 'students were'} already marked by the camera today and will be skipped. This overwrites any other existing status.`
        : `Mark ${scopeLabel} present for today (${roster.length} student${roster.length === 1 ? '' : 's'})? This overwrites any existing status.`
    );
    if (!confirmed) return;

    setBulkBusy(true);
    setBulkProgress({ done: 0, total: roster.length });

    // Keep any existing arrival time (e.g. an earlier AI check-in) when the
    // record already exists; new rows start with no arrival time.
    const arrivalByStudent = new Map(
      todayRecords.map(r => [r.student_id, r.arrival_time ?? null])
    );

    // Intentional: everyone is stamped 'present' regardless of arrival time —
    // that is the button's contract. Late status is only derived on the AI
    // camera path (checked against app_settings.late_cutoff); per-row fixes
    // go through the Edit modal instead.
    // No client marked_at (defect L8, same rule as useMarkAttendance): the
    // browser clock is not trustworthy, so the column's DB default (now())
    // stamps server time on insert; an existing row keeps its original
    // server timestamp.
    // Camera check-ins are not in rows (see cameraMarkedIds above): their
    // row is not sent at all, so the camera's mark for today stays as is.
    const rows = roster
      .filter(s => !cameraMarkedIds.has(s.id))
      .map(s => ({
        student_id: s.id,
        date: today,
        status: 'present',
        arrival_time: arrivalByStudent.get(s.id) ?? null, // keep any AI check-in time
        notes: 'Marked all present (bulk)',
        marked_by: user ? user.id : null,
      }));

    // Chunked upsert so one oversized payload can't fail the whole batch.
    // savedIds tracks exactly which students were persisted, so notifications
    // below only go out for real successes.
    const CHUNK = 50;
    const savedIds = [];
    let ok = 0;
    let failed = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      const { error: upsertError } = await supabase
        .from('attendance_records')
        .upsert(chunk, { onConflict: 'student_id,date' });
      if (upsertError) {
        failed += chunk.length;
        console.error('Mark All Present: chunk failed', upsertError);
      } else {
        ok += chunk.length;
        chunk.forEach(r => savedIds.push(r.student_id));
      }
      setBulkProgress({ done: Math.min(i + CHUNK, rows.length), total: rows.length });
    }

    // One audit row for the whole action. RLS (0017) only accepts it when
    // actor_id is the signed-in staff user; a failure is logged, never shown.
    const { error: auditError } = await supabase.from('audit_logs').insert({
      actor_id: user ? user.id : null,
      action: 'attendance.bulk_present',
      metadata: { count: ok, classFilter: filterClass },
    });
    if (auditError) console.warn('Mark All Present: audit log insert failed:', auditError.message);

    // Fire-and-forget notification fanout: one row per recipient per saved
    // student (homeroom teacher + every linked parent). Single batched pass —
    // one parent_students lookup for the whole roster, then one insert —
    // mirroring the per-recipient pattern in useMarkAttendance. Failures are
    // logged, never surfaced to the caller. homeroom_teacher_id rides in on
    // useStudents' class_section embed.
    if (savedIds.length > 0) {
      (async () => {
        try {
          const { data: links, error: linkError } = await supabase
            .from('parent_students')
            .select('student_id, parent_id')
            .in('student_id', savedIds);
          if (linkError) throw linkError;

          const parentsByStudent = new Map();
          (links || []).forEach((l) => {
            if (!l.parent_id) return;
            if (!parentsByStudent.has(l.student_id)) parentsByStudent.set(l.student_id, []);
            parentsByStudent.get(l.student_id).push(l.parent_id);
          });

          const actorName = profile?.full_name || user?.email || 'Staff';
          const rosterById = new Map(roster.map(s => [s.id, s]));
          const notifRows = [];
          for (const sid of savedIds) {
            const s = rosterById.get(sid);
            if (!s) continue;
            const recipients = new Set();
            if (s.class_section?.homeroom_teacher_id) recipients.add(s.class_section.homeroom_teacher_id);
            (parentsByStudent.get(sid) || []).forEach((pid) => recipients.add(pid));
            recipients.forEach((rid) => notifRows.push({
              recipient_id: rid,
              scope: 'user',
              type: 'attendance',
              title: `${s.full_name} marked present`,
              body: `Marked all present (bulk) by ${actorName} on ${today}.`,
            }));
          }
          if (notifRows.length === 0) return;
          const { error: nErr } = await supabase.from('notifications').insert(notifRows);
          if (nErr) console.warn('[Mark All Present notification fanout] insert failed:', nErr.message);
        } catch (e) {
          console.warn('[Mark All Present notification fanout] failed:', e);
        }
      })();
    }

    setBulkBusy(false);
    setBulkProgress({ done: 0, total: 0 });

    if (failed === 0) {
      toast(
        skippedCount > 0
          ? `Marked ${ok} student${ok === 1 ? '' : 's'} present. ${skippedCount} ${skippedCount === 1 ? 'was' : 'were'} skipped: the camera marked them today.`
          : `Marked ${ok} student${ok === 1 ? '' : 's'} present`,
        'success'
      );
    } else if (ok > 0) {
      toast(`Marked ${ok} present, but ${failed} could not be saved — please try again`, 'warning');
    } else {
      toast('Could not mark anyone present — please try again', 'error');
    }
    if (ok > 0 && refreshAttendance) refreshAttendance();
  };

  // ---------- Per-row Edit (P1) --------------------------------------------
  const openEditModal = (record) => {
    setEditRecord(record);
    setEditStatus(record.status);
    // time inputs want HH:MM; Postgres returns HH:MM:SS.
    setEditTimeOut((record.time_out || '').slice(0, 5));
  };

  const closeEditModal = () => {
    if (editSaving) return;
    setEditRecord(null);
    setEditStatus('present');
    setEditTimeOut('');
  };

  const handleSaveEdit = async () => {
    if (!editRecord || editSaving) return;
    setEditSaving(true);
    const prevStatus = editRecord.status;
    // No client marked_at (defect L8, same rule as useMarkAttendance): the
    // browser clock is not trusted, so the update leaves the row's existing
    // server timestamp in place.
    const payload = {
      status: editStatus,
      marked_by: user ? user.id : null,
    };
    // Departure is optional: only write time_out when a value was provided,
    // so editing just the status never disturbs an existing checkout.
    if (editTimeOut) payload.time_out = editTimeOut;

    const { error: updateError } = await supabase
      .from('attendance_records')
      .update(payload)
      .eq('id', editRecord.id);

    setEditSaving(false);
    if (updateError) {
      console.error('Edit attendance: update failed', updateError);
      toast('Could not save that change — please try again', 'error');
      return;
    }

    // Audit trail row for this edit (same shape as the bulk action's audit
    // above; RLS requires actor_id to be the signed-in staff user).
    const { error: auditError } = await supabase.from('audit_logs').insert({
      actor_id: user ? user.id : null,
      action: 'attendance.edit',
      metadata: {
        student: editRecord.student?.full_name || 'Unknown student',
        status: editStatus,
        time_out: editTimeOut || null,
      },
    });
    if (auditError) console.warn('Edit attendance: audit log insert failed:', auditError.message);

    // Notify the student's homeroom teacher + linked parents only when the
    // status actually changed — a checkout-time-only edit is not fanout-worthy.
    // Same fire-and-forget fanout pattern as useMarkAttendance.
    if (editStatus !== prevStatus) {
      (async () => {
        try {
          const { data: ctx } = await supabase
            .from('students')
            .select('full_name, class_section:class_sections(homeroom_teacher_id), parent_links:parent_students(parent_id)')
            .eq('id', editRecord.student_id)
            .maybeSingle();
          if (!ctx) return;

          const recipients = new Set();
          if (ctx.class_section?.homeroom_teacher_id) {
            recipients.add(ctx.class_section.homeroom_teacher_id);
          }
          // User decision 2026-12-27: a change to late or absent rings the
          // bell of the homeroom teacher ONLY. The parents get their bell
          // and their email together, at the time the administrator set
          // (the attendance notices module does that). A change to present
          // keeps today's instant bell to the homeroom teacher and the
          // parents.
          if (editStatus === 'present') {
            (ctx.parent_links || []).forEach((l) => {
              if (l.parent_id) recipients.add(l.parent_id);
            });
          }
          if (recipients.size === 0) return;

          const notifRows = Array.from(recipients).map((rid) => ({
            recipient_id: rid,
            scope: 'user',
            type: 'attendance',
            title: `${ctx.full_name} attendance updated`,
            body: `Status changed from ${prevStatus} to ${editStatus} on ${editRecord.date}.`,
          }));
          const { error: nErr } = await supabase.from('notifications').insert(notifRows);
          if (nErr) console.warn('[Edit attendance notification fanout] insert failed:', nErr.message);
        } catch (e) {
          console.warn('[Edit attendance notification fanout] failed:', e);
        }
      })();
    }

    toast('Attendance updated', 'success');
    setEditRecord(null);
    setEditStatus('present');
    setEditTimeOut('');
    if (refreshAttendance) refreshAttendance();
  };

  // The attendance card's Year select writes straight to the layout's
  // YearContext (same state as the top bar), so changing it in the card
  // updates the top bar and every year-scoped card, and the reverse. The
  // guard covers the no-provider fallback destructured above.
  const handleCardYearChange = (year) => {
    if (setSelectedYear) setSelectedYear(year);
  };

  const attendancePanel = (
    <DashboardAttendance
      rows={paged} total={filtered.length} page={page} totalPages={totalPages}
      pageSize={PER_PAGE} onPageChange={setPage} search={search} onSearchChange={setSearch}
      filterClass={filterClass} onClassChange={setFilterClass} classSections={classFilterSections}
      selectedYear={selectedYear} onYearChange={handleCardYearChange}
      yearChoices={yearChoices} allYearsLabel={allYearsLabel} yearChoicesShown={yearChoicesShown}
      sortCol={sortCol} sortDir={sortDir} onSort={handleSort}
      onEdit={openEditModal}
    />
  );

  const registerDate = new Date(`${today}T12:00:00`);

  return (
    <div className={`dashboard-page ${isAdmin ? 'dashboard-admin' : 'dashboard-teacher'}`}>
      <div className="page-header">
        <div>
          <p className="dashboard-eyebrow"><span aria-hidden="true" /> PRISM-AI / {isAdmin ? 'The school office' : 'The classroom journal'}</p>
          <h1><span className="word k">{isAdmin ? <>School <em>Overview</em></> : <>Class <em>Overview</em></>}</span>{selectedYear
            ? <span className="year-badge">Year {selectedYear}</span>
            : scopeToMine
              ? <span className="year-badge">My Classes</span>
              : <span className="year-badge year-badge-all">All Years</span>}</h1>
          <p className="page-subtitle">
            {isAdmin ? 'A little clarity for the whole school day.' : 'Your students. Their attendance. A good start to the day.'}
          </p>
          {isTeacher && hasHomeroomClass && (
            <div className="scope-toggle" role="region" aria-label="Assigned Class">
              <span className="tape tl" />
              <span className="scope-pill is-active" style={{ cursor: 'default' }}>
                {myClasses.length > 1 ? `Classes (${myClasses.length}): ${assignedClassLabel}` : `Class: ${assignedClassLabel}`}
              </span>
            </div>
          )}
          {isTeacher && !hasHomeroomClass && (
            <p className="scope-note">You are not assigned to any class in the database. Please contact an administrator.</p>
          )}
        </div>
        <div className="page-header-actions">
          {isAdmin ? (
            <>
              <button className="btn btn-primary" onClick={() => navigate('/dashboard/admin?tab=faces')}>
                <ScanFace size={16} /> Quick Face Enroll
              </button>
              <details className="dashboard-actions-menu"
                onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}
                onKeyDown={event => { if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary').focus(); } }}>
                <summary className="btn btn-outline">More actions <ChevronDown size={16} /></summary>
                <div className="dashboard-actions-popover">
                  <button className="btn btn-outline" onClick={(event) => { handleExportSchoolReport(); event.currentTarget.closest('details').open = false; }}>
                    <Download size={16} /> Export Attendance CSV
                  </button>
                  <button className="btn btn-outline" onClick={() => navigate('/dashboard/admin?tab=settings')}>
                    <Settings size={16} /> System Controls
                  </button>
                </div>
              </details>
            </>
          ) : (
            <>
              <button className="btn btn-outline" onClick={handleMarkAllPresent} disabled={bulkBusy}>
                <UserCheck size={16} /> {bulkBusy ? `Marking ${bulkProgress.done}/${bulkProgress.total}...` : 'Mark All Present'}
              </button>
              <button className="btn btn-primary" onClick={() => navigate('/dashboard/attendance')}><UserCheck size={16} /> Manual Attendance</button>
            </>
          )}
        </div>
      </div>

      {/* STAT CARDS */}
      <div className="grid-4 section-gap dashboard-metrics" aria-label="Daily overview">
        {statCards.map((s, i) => (
          <div key={s.label} className={`stat-card dashboard-metric ${s.tone} ${i === 0 ? 'dashboard-metric-lead' : ''}`}>
            <div className="dashboard-metric-heading">
              <span className="dashboard-metric-index" aria-hidden="true">0{i + 1}</span>
              <s.icon size={19} strokeWidth={1.6} aria-hidden="true" />
            </div>
            <div className="stat-info">
              <h3>{s.value}</h3>
              <p>{s.label}</p>
              <small className="stat-change">{s.change}</small>
            </div>
          </div>
        ))}
      </div>

      <div className="dashboard-register-note section-gap">
        <div className="dashboard-register-date">
          <CalendarDays size={17} aria-hidden="true" />
          <time dateTime={today}>{registerDate.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</time>
        </div>
        <p><span className={`register-status-dot ${noAttendanceToday ? '' : 'has-records'}`} aria-hidden="true" />{noAttendanceToday ? 'Register open · no check-ins yet' : `${todayRecords.length} attendance records today`}</p>
      </div>

      {/* CAMERA / INFRASTRUCTURE + CLASS BREAKDOWN */}
      {isTeacher && attendancePanel}
        <div className="dashboard-grid section-gap">
        {isAdmin ? (
          <div className="card tilt-l admin-system-card">
            <span className="tape tr" />
            <div className="card-header">
              <div>
                <h2>System & Enrollment</h2>
                <p className="card-subtitle-small">Camera service and face registration</p>
              </div>
              <span className={`live-badge ${aiStatus === 'online' ? '' : 'live-badge-off'}`}>
                <span className="live-dot" /> {aiStatus === 'online' ? 'AI Online' : aiStandby ? 'AI Standby' : 'Not running'}
              </span>
            </div>

            <div className="admin-infra-grid">
              <div className="infra-node">
                <div className="infra-icon-wrap"><Server size={20} className="node-icon server-icon" /></div>
                <div className="infra-info">
                  <span className="infra-label">Express Bridge</span>
                  <strong className="infra-val mono">{serverOnline == null ? 'Checking…' : serverOnline ? 'Connected' : 'Unavailable'}</strong>
                </div>
              </div>

              <div className="infra-node">
                <div className="infra-icon-wrap"><Cpu size={20} className="node-icon gpu-icon" /></div>
                <div className="infra-info">
                  <span className="infra-label">AI Engine</span>
                  <strong className="infra-val mono">{aiStatus === 'online' ? 'Recognition online' : 'Not running'}</strong>
                </div>
              </div>

              <div className="infra-node">
                <div className="infra-icon-wrap"><ScanFace size={20} className="node-icon face-icon" /></div>
                <div className="infra-info">
                  <span className="infra-label">Face Database</span>
                  <strong className="infra-val mono">{enrollmentLoading ? 'Checking…' : enrollmentError ? 'Unavailable' : `${enrolledStudentsCount} enrolled students`}</strong>
                </div>
              </div>

              <div className="infra-node">
                <div className="infra-icon-wrap"><Activity size={20} className="node-icon speed-icon" /></div>
                <div className="infra-info">
                  <span className="infra-label">Live Detections</span>
                  <strong className="infra-val mono">{serverOnline ? `${liveAiCount} students tracked` : 'Unavailable'}</strong>
                </div>
              </div>
            </div>

            {!enrollmentLoading && !enrollmentError && (unenrolledCount > 0 || pendingConsentCount > 0) && (
              <div className="admin-enroll-alert">
                <div className="alert-content">
                  <AlertTriangle size={18} className="alert-icon" />
                  <span>
                    <strong>{unenrolledCount} student{unenrolledCount === 1 ? '' : 's'}</strong> need face registration
                    {pendingConsentCount > 0 ? ` (${pendingConsentCount} pending parental consent)` : ''}.
                  </span>
                </div>
                <button
                  className="btn btn-sm btn-yellow"
                  onClick={() => navigate('/dashboard/admin?tab=faces')}
                >
                  Enroll Faces
                </button>
              </div>
            )}

            <div className="admin-infra-footer">
              <button
                className="btn btn-outline btn-sm"
                onClick={handleRestartAi}
                disabled={restartingAi}
              >
                <Power size={14} /> {restartingAi ? 'Restarting AI...' : 'Restart AI Engine'}
              </button>
              <Link to="/dashboard/admin?tab=ai" className="infra-diag-link">
                View Full Diagnostics &rarr;
              </Link>
            </div>
          </div>
        ) : (
          <div className="card tilt-l">
            <span className="tape tr" />
            <div className="card-header">
              <h2>Take Attendance (Camera)</h2>
              <span className={`live-badge ${aiStatus === 'online' ? '' : 'live-badge-off'}`}><span className="live-dot" /> {aiStatus === 'online' ? 'AI Online' : 'AI Offline'}</span>
            </div>
            <div className="camera-feed">
              <Camera size={56} />
              <p>{aiStatus === 'online' ? 'Face recognition is online' : 'Ready for your next class'}</p>
              <small>{aiStatus === 'online' ? `${liveAiCount} student(s) tracked by the bridge` : 'Open Take Attendance to start the camera.'}</small>
              <Link className="btn btn-primary btn-sm" to="/dashboard/camera">Open Take Attendance</Link>
            </div>
          </div>
        )}

        {/* PACKAGE TA (feature A): the teacher's week at a glance, Monday to
            today, one row per class the teacher rule allows, homeroom first.
            Sits above Attendance by Class; an administrator keeps today's
            dashboard unchanged. */}
        {isTeacher && (
          <TeacherWeekCard
            rows={teacherWeekRows}
            loading={teacherWeekLoading}
            error={teacherWeekError}
          />
        )}

        <div className="card class-breakdown-card">
          <span className="tape tl" />
          <div className="card-header">
            <h2>Attendance by Class</h2>
            {isAdmin && (
              <Link to="/dashboard/comparison" className="class-compare-link">
                Compare Classes &rarr;
              </Link>
            )}
          </div>
          <div className="class-breakdown">
            {filteredClassAttendance.length === 0 ? (
              <div className="empty-state">No classes to display.</div>
            ) : filteredClassAttendance.map((c, i) => {
              const rate = c.total > 0 ? Math.round((c.present / c.total) * 100) : 0;
              // D3: a rate computed off a handful of students reads as
              // "perfect" when it is really a tiny sample (evidence:
              // 1-3-student classes showing 100%). Flag any class smaller
              // than ten students so the rate is read with its sample size.
              const smallSample = c.total > 0 && c.total < 10;
              const linkYear = selectedYear || c.year || 1;
              return (
                <div key={c.id || i} className={`class-card class-card-${i % 4}`} style={{ '--cc': classColors[c.class] }}>
                  <div className="class-card-header">
                    {/* R5 (same family as the table below): only link when a
                        real class name exists; an empty name would produce a
                        /dashboard/class/N/ URL with an empty slug. */}
                    {c.class ? (
                      <Link to={`/dashboard/class/${linkYear}/${c.class}`} className="class-link" style={{ color: classColors[c.class] }}>
                        <strong>{!selectedYear && c.year ? `Y${c.year} ` : ''}{c.class}</strong>
                      </Link>
                    ) : (
                      <strong>&mdash;</strong>
                    )}
                    <span className="class-rate-wrap">
                      <span
                        className="class-rate mono"
                        title={smallSample ? `Small sample — only ${c.total} student${c.total === 1 ? '' : 's'} in this class` : undefined}
                      >
                        {rate}%
                      </span>
                      {smallSample && (
                        <span className="class-rate-sample mono">of {c.total}</span>
                      )}
                    </span>
                  </div>
                  <div className="class-counts">
                    <span className="cc-present">{c.present} present</span>
                    <span className="cc-absent">{c.absent} absent</span>
                    <span className="cc-late">{c.late} late</span>
                  </div>
                  <div className="class-progress">
                    <div className="class-progress-fill" style={{ width: `${rate}%`, background: classColors[c.class] }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* ENGAGEMENT OVERVIEW: the doorway to the Engagement page. The old
            big percentage and its bar are replaced by a small 14-day
            attentive-share line (plan 7.7); the at-risk badge and the
            "View details" link stay below it in every state. */}
        <div className="card engagement-card">
          <span className="tape tr" />
          <div className="card-header">
            <h2>Class Engagement</h2>
            <Activity size={18} aria-hidden="true" />
          </div>
          {engTrendLoading ? (
            <p className="eng-overview-empty">Loading engagement…</p>
          ) : engTrendError ? (
            <p className="eng-overview-empty">Engagement trend unavailable.</p>
          ) : (
            <div className="dash-eng-trend">
              {engTrendDaysWithData.length >= 2 ? (
                <div className="dash-eng-trend-chart">
                  <ResponsiveContainer width="100%" height={120}>
                    <LineChart data={engTrendDays} margin={{ top: 10, right: 8, bottom: 0, left: 8 }}>
                      <CartesianGrid
                        vertical={false}
                        stroke="var(--ink)"
                        strokeOpacity={0.15}
                        strokeDasharray="4 4"
                      />
                      <XAxis
                        dataKey="date"
                        ticks={[engTrendDays[0].date, engTrendDays[6].date, engTrendDays[13].date]}
                        interval={0}
                        tick={{ fontSize: 11, fill: 'var(--ink-faint)' }}
                        axisLine={{ stroke: 'var(--ink)', strokeOpacity: 0.3 }}
                        tickLine={false}
                        tickFormatter={trendTickDate}
                      />
                      {/* Fixed 0 to 100 keeps small changes honest; the axis
                          itself stays hidden to keep the box small. */}
                      <YAxis hide domain={[0, 100]} />
                      <Tooltip
                        cursor={{ stroke: 'var(--ink)', strokeOpacity: 0.25, strokeDasharray: '4 4' }}
                        contentStyle={{
                          background: 'var(--paper)',
                          border: '2px solid var(--ink)',
                          borderRadius: 8,
                          fontFamily: 'var(--body)',
                          fontSize: 13,
                        }}
                        formatter={function engTrendTip(value, name, item) {
                          const row = (item && item.payload) || {};
                          const n = row.students;
                          const base = n == null ? '' : ` of ${n} ${n === 1 ? 'student' : 'students'}`;
                          return [`${value}%${base}`, 'Attentive'];
                        }}
                        labelFormatter={function engTrendTipDate(date) { return trendLongDate(date); }}
                      />
                      <Line
                        type="monotone"
                        dataKey="attentive"
                        stroke="var(--blue)"
                        strokeWidth={2.5}
                        connectNulls={false}
                        dot={{ fill: 'var(--yellow)', stroke: 'var(--ink)', strokeWidth: 1.5, r: 3 }}
                        activeDot={{ r: 5, fill: 'var(--blue)', stroke: 'var(--ink)', strokeWidth: 2 }}
                        isAnimationActive={false}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <p className="eng-overview-empty">
                  {engTrendDaysWithData.length === 0
                    ? 'No engagement data in the last 14 days.'
                    : 'Not enough days recorded yet.'}
                </p>
              )}
              {engTrendCaptionCount != null && (
                <p className="dash-eng-trend-caption">
                  Attentive share, last 14 days
                  <br />
                  of {engTrendCaptionCount} {engTrendCaptionCount === 1 ? 'student' : 'students'} with data
                </p>
              )}
            </div>
          )}
          <div className="eng-overview-foot">
            {/* At-risk badge: the High-band count for the current view
                scope (year + class filter), from /api/engagement/risk,
                the same source the Engagement page reads. Dash while the
                risk rows or the scope students are still loading, or when
                the risk fetch failed: an unknown state must never read as
                a count. */}
            {watchlistLoading || watchlistError || studentsLoading ? (
              <span className="mono">—</span>
            ) : atRiskHighCount > 0 ? (
              <span className="badge badge-absent">{atRiskHighCount} at risk</span>
            ) : null}
            <Link to="/dashboard/engagement" className="eng-overview-link">View details</Link>
          </div>
        </div>
        {/* ENGAGEMENT WATCHLIST: today's risk model output, worst first.
            Rows link straight to the student profile. */}
        <div className="card watchlist-card">
          <span className="tape bl" />
          <div className="card-header">
            <h2>{isAdmin ? 'School Watchlist' : 'Class Watchlist'}</h2>
            <AlertTriangle size={18} aria-hidden="true" />
          </div>
          {watchlistLoading ? (
            <div className="watchlist-skeleton">
              <div className="skeleton-line w-60" />
              <div className="skeleton-line w-40" />
              <div className="skeleton-line w-60" />
            </div>
          ) : watchlistError ? (
            <p className="eng-overview-empty">Watchlist unavailable.</p>
          ) : watchlist.length === 0 ? (
            <p className="eng-overview-empty">No students at risk.</p>
          ) : (
            <div className="watchlist">
              {watchlist.map((w) => (
                <Link key={w.id} to={`/dashboard/students/${w.id}`} className="watchlist-row">
                  <span className="watchlist-main">
                    <span className="watchlist-name">{w.name}</span>
                    {w.className && <span className="watchlist-class mono">{w.className}</span>}
                    {w.score != null && <span className="watchlist-score mono">{w.score}</span>}
                    <span className={`badge ${w.band === 'high' ? 'badge-absent' : 'badge-yellow'}`}>
                      {w.band === 'high' ? 'High' : 'Watch'}
                    </span>
                  </span>
                  {/* Package TA: one plain reason line under the pupil.
                      Measurements only: attendance over the last 5 marked
                      days plus the attentive-share comparison; no judgement
                      words anywhere in it. */}
                  <span className="watchlist-reason">{buildWatchReason(w, watchRecordsByStudent, watchMarkedDays)}</span>
                </Link>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* CHARTS */}
      <div className="dashboard-grid dashboard-charts section-gap">
        <div className="card tilt-r">
          <span className="tape bl" />
          <div className="card-header"><h2>Arrival Time Distribution</h2></div>
          {dailyArrivalTimes.length === 0 ? (
            <div className="empty-state">No arrival data yet.</div>
          ) : (
            <ResponsiveContainer width="100%" height={250}>
              <BarChart data={dailyArrivalTimes}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1F1A12" strokeOpacity={0.18} />
                <XAxis dataKey="time" fontSize={11} stroke="#1F1A12" />
                <YAxis fontSize={11} stroke="#1F1A12" />
                <Tooltip />
                <Bar dataKey="count" fill="#EA8534" radius={[2, 2, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>

        <div className="card tilt-l">
          <span className="tape br" />
          <div className="card-header"><h2>Weekly Trend</h2></div>
          {scopedRecords.length === 0 ? (
            <div className="empty-state">No attendance recorded this week.</div>
          ) : <ResponsiveContainer width="100%" height={250}>
            <LineChart data={weeklyAttendance}>
              <CartesianGrid strokeDasharray="3 3" stroke="#1F1A12" strokeOpacity={0.18} />
              <XAxis dataKey="day" fontSize={11} stroke="#1F1A12" />
              <YAxis fontSize={11} stroke="#1F1A12" />
              <Tooltip />
              <Line type="monotone" dataKey="present" stroke="#4FA764" strokeWidth={3} dot={{ fill: '#4FA764', r: 5 }} />
              <Line type="monotone" dataKey="absent"  stroke="#E04A3F" strokeWidth={3} dot={{ fill: '#E04A3F', r: 5 }} />
              <Line type="monotone" dataKey="late"    stroke="#EA8534" strokeWidth={3} dot={{ fill: '#EA8534', r: 5 }} />
            </LineChart>
          </ResponsiveContainer>}
        </div>
      </div>

      {!isTeacher && attendancePanel}

      {/* ACTIVITY + NOTIFICATIONS + SCHOOL EVENTS */}
      <div className="dashboard-grid">
        <div className="card tilt-l">
          <span className="tape tr" />
          <div className="card-header">
            <h2><Activity size={20} /> Recent Activity</h2>
          </div>
          <div className="activity-timeline">
            {recentActivity.length === 0 ? (
              <div className="empty-state">No activity yet today.</div>
            ) : recentActivity.map(a => (
              <div key={a.id} className="timeline-item">
                <div className={`timeline-dot dot-${a.type}`} />
                <div className="timeline-content">
                  <p>{a.user ? <><strong>{a.user}</strong> &mdash; </> : null}{a.action}</p>
                  <small className="mono">{a.time ? a.time.slice(0, 5) : '—'}</small>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="card tilt-r">
          <span className="tape bl" />
          <div className="card-header">
            <h2>Notifications</h2>
            {unreadCount > 0 && <span className="badge badge-absent">{unreadCount}</span>}
          </div>
          <div className="notif-list">
            {notifLoading ? (
              <div className="empty-state">Loading notifications...</div>
            ) : notifications.length === 0 ? (
              <div className="empty-state">No notifications yet.</div>
            ) : notifications.slice(0, 10).map(n => (
              <div key={n.id} className={`notif-item notif-${n.type}`}>
                <AlertTriangle size={18} />
                <div>
                  <p>{n.title && <strong>{n.title}</strong>}{n.title && n.body ? ' — ' : ''}{n.body}</p>
                  {/* D2: format exactly like the topbar bell
                      (DashboardLayout) so the same notification does not
                      read as "5:41 PM" in one surface and "115d ago" in
                      the other. */}
                  <small className="mono">
                    {n.created_at
                      ? new Date(n.created_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
                      : ''}
                  </small>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="card tilt-l">
          <span className="tape bl" />
          <div className="card-header">
            <h2><CalendarDays size={20} /> School Events</h2>
          </div>
          <div className="activity-timeline">
            {eventsLoading ? (
              <div className="empty-state">Loading events...</div>
            ) : upcomingEvents.length === 0 ? (
              <div className="empty-state">No upcoming events on the school calendar.</div>
            ) : upcomingEvents.map(ev => {
              const when = ev.event_date
                ? new Date(ev.event_date).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
                : '';
              return (
                <div key={ev.id} className="timeline-item">
                  <div className="timeline-dot dot-info" />
                  <div className="timeline-content">
                    <p>{ev.title}</p>
                    {ev.class_section_id && (
                      <small className="mono" style={{ display: 'block', color: 'var(--ink-faint)' }}>
                        For {eventClassLabel(ev.class_section_id)}
                      </small>
                    )}
                    <small className="mono">{when}</small>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* EDIT ATTENDANCE MODAL (P1) */}
      {editRecord && (
        <div className="modal-overlay" onClick={closeEditModal}>
          <div className="modal attendance-edit-modal" onClick={e => e.stopPropagation()}>
            <div className="attendance-edit-header">
              <h2>Edit Attendance</h2>
              <button type="button" className="attendance-edit-close" onClick={closeEditModal} disabled={editSaving} aria-label="Close">
                <X size={20} />
              </button>
            </div>
            <p className="attendance-edit-sub">
              {editRecord.student?.full_name || 'Student'}
              {editRecord.student?.class_section?.name ? ` — ${editRecord.student.class_section.name}` : ''}
            </p>
            <p className="attendance-edit-readonly mono">
              Arrival: {editRecord.arrival_time ? editRecord.arrival_time.slice(0, 5) : 'not recorded'}
            </p>
            <div className="form-group">
              <label>Status</label>
              <select value={editStatus} onChange={e => setEditStatus(e.target.value)} disabled={editSaving}>
                <option value="present">Present</option>
                <option value="absent">Absent</option>
                <option value="late">Late</option>
              </select>
            </div>
            <div className="form-group">
              <label>Departure time (optional)</label>
              <input
                type="time"
                value={editTimeOut}
                onChange={e => setEditTimeOut(e.target.value)}
                disabled={editSaving}
              />
            </div>
            <div className="attendance-edit-actions">
              <button type="button" className="btn btn-outline" onClick={closeEditModal} disabled={editSaving}>Cancel</button>
              <button type="button" className="btn btn-primary" onClick={handleSaveEdit} disabled={editSaving}>
                {editSaving ? 'Saving...' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
