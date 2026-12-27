import { useState, useMemo, useContext } from 'react';
import { Download, Calendar, TrendingUp, Users, UserX, Printer, ArrowUp, ArrowDown } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, LineChart, Line, Legend, PieChart, Pie, Cell } from 'recharts';
import Papa from 'papaparse';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import useAttendance from '../hooks/useAttendance';
import useStudents from '../hooks/useStudents';
import useClassSections from '../hooks/useClassSections';
import { useToast } from '../components/Toast';
import { YearContext, ScopeContext } from '../layouts/dashboardContexts';
import { useAuth } from '../contexts/AuthContext';
import Pagination from '../components/Pagination';
import { attendanceRate } from '../lib/attendanceRate';
import './Reports.css';

// M palette: Present=green, Late=orange, Absent=red
const PIE_COLORS = ['#4FA764', '#E04A3F', '#EA8534'];
const CLASS_COLOR_BY_NAME = { Bestari: '#2F75C9', Bijak: '#E04A3F', Cerdik: '#4FA764', Cerdas: '#EA8534', Pandai: '#F2C744' };
const classColorByName = (name) => { const key = Object.keys(CLASS_COLOR_BY_NAME).find(k => String(name || '').toLowerCase().includes(k.toLowerCase())); return key ? CLASS_COLOR_BY_NAME[key] : 'var(--ink-faint)'; };
const formatLongDate = (iso) => { const d = new Date(`${iso}T00:00:00`); return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }); };
// Avatar colour rotation for table rows
const AVA_COLORS = ['r', 'y', 'g', 'o', 'k'];

// Session-storage key for the teacher's picked class on this page. The pick
// survives reloads within the tab; a fresh sign-in starts from the homeroom.
const PICKED_CLASS_KEY = 'prism-ai-reports-class-pick';
// Session-storage key for the top-bar year counter value at that pick (the
// initial value of ownPickCount below, read beside the stored pick).
const OWN_PICK_COUNT_KEY = 'prism-ai-reports-class-pick-count';

// Resolve the class-section row behind a student or record: the hook-loaded
// section list first, then the section joined onto the student/record, then
// the id -> name map. Null when nothing resolves.
function resolveClassSection(sectionById, classNameById, csid, joinedSection) {
  return sectionById[csid] || joinedSection || (classNameById[csid] ? { name: classNameById[csid] } : null);
}

// Label for a class section: bare name when one year is selected (or the
// section's year is unknown); "Year N Name" when all years are shown, so
// same-named classes in different years stay apart.
function classSectionLabel(section, selectedYear) {
  const name = section?.name;
  if (!name) return '';
  if (selectedYear != null || section.year_num == null) return name;
  return `Year ${section.year_num} ${name}`;
}

export default function Reports() {
  const [dateRange, setDateRange] = useState('week');
  const [filterClass, setFilterClass] = useState('all');
  const [page, setPage] = useState(1);
  const [sortCol, setSortCol] = useState(null);
  const [sortDir, setSortDir] = useState('asc');
  const toast = useToast();
  const PER_PAGE = 8;

  // Year context (safe fallback if context not yet available)
  const yearCtx = useContext(YearContext) || { selectedYear: null };
  const { selectedYear } = yearCtx;
  // The layout's top-bar year counter (0 when the context is not there yet).
  const yearChangeCount = yearCtx?.yearChangeCount ?? 0;

  // Derive date range bounds from the active tab. Format: YYYY-MM-DD.
  const { fromDate, toDate, todayStr } = useMemo(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const t = today;
    const toIso = (d) => {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${dd}`;
    };
    let from = new Date(t);
    if (dateRange === 'week') from.setDate(t.getDate() - 6);
    else if (dateRange === 'month') from.setDate(t.getDate() - 29);
    else from.setDate(t.getDate() - 89); // 'term' ~ last 90 days
    return { fromDate: toIso(from), toDate: toIso(t), todayStr: toIso(t) };
  }, [dateRange]);

  // Signed-in staff profile and role. Hoisted above the data hooks because
  // the teacher's picked class (below) decides the year the students hook
  // loads for.
  const { profile } = useAuth();
  const role = profile?.role;
  const isTeacher = role === 'teacher';

  // Hooks: load real attendance, then students and class sections for the
  // view year (teachers: the picked class's year; admins: the top-bar year).
  const { records, loading: attLoading, error: attError } = useAttendance({ fromDate, toDate });

  // ---------- Class picker (teacher) --------------------------------------
  // Wider class list, straight from the same source the Students page uses:
  // useClassSections with no year. For a teacher the database returns the
  // wider rule (the homeroom class plus every class of each year the teacher
  // teaches a subject in, the teacher_class_ids rule); admins get every
  // class. Never filtered or rewritten here.
  const [storedPick, setStoredPick] = useState(() => {
    try {
      return window.sessionStorage.getItem(PICKED_CLASS_KEY) || null;
    } catch {
      // Storage unavailable (private mode): the default pick applies.
      return null;
    }
  });
  const { classSections: widerSections, loading: widerLoading, error: widerError } = useClassSections();

  // Homeroom sections from the wider list (year-independent): drives the
  // default pick and the first picker entry.
  const homeroomWide = useMemo(() => {
    if (!isTeacher || !profile?.id) return [];
    return (widerSections || []).filter(s => s.homeroom_teacher_id === profile.id);
  }, [widerSections, isTeacher, profile]);

  // Picker options: the homeroom class first, then every other class of the
  // wider rule, each in the hook's year-then-name order. Labels follow the
  // Students page: "Year N Name". The options narrow to a year only when the
  // top bar changed the year after this page last picked a class, so picking
  // a class here never traps the picker in one year.
  // Snapshot of the top-bar year counter at this page's last pick: a year
  // this page wrote itself carries the counter value of that moment, so it
  // is not narrowed; any later change in the top bar raises the counter and
  // the options narrow to that year, even when it is the same year as
  // before. Declared before the memos and handlePickClass that read it.
  // The number survives leaving and re-entering the page, so a year this
  // page picked itself is still recognised as its own on return; a fresh
  // sign-in starts at -1. Read beside the stored pick: storage unavailable
  // or a value that is not a finite number falls back to -1.
  const [ownPickCount, setOwnPickCount] = useState(() => {
    try {
      const v = window.sessionStorage.getItem(OWN_PICK_COUNT_KEY);
      if (v == null) return -1;
      const n = Number(v);
      return Number.isFinite(n) ? n : -1;
    } catch {
      // Storage unavailable (private mode): the default applies.
      return -1;
    }
  });
  const pickerSections = useMemo(() => {
    if (!isTeacher) return [];
    const mine = (widerSections || []).filter(s => s.homeroom_teacher_id === profile?.id);
    const rest = (widerSections || []).filter(s => s.homeroom_teacher_id !== profile?.id);
    const ordered = [...mine, ...rest];
    return (selectedYear != null && yearChangeCount > ownPickCount)
      ? ordered.filter(s => s.year_num === selectedYear)
      : ordered;
  }, [widerSections, isTeacher, profile, selectedYear, yearChangeCount, ownPickCount]);

  // The picked class: the stored choice while it is still in the list, else
  // the first option (the homeroom on a fresh sign-in; under a top-bar year
  // that is not the homeroom's, the first class of that year, never a class
  // of another year). This fallback stores nothing in session storage; the
  // write happens only in handlePickClass. Teachers with no homeroom never
  // resolve a pick: the no-class state owns their page.
  const pickedClassId = useMemo(() => {
    if (!isTeacher || homeroomWide.length === 0) return null;
    if (storedPick && pickerSections.some(s => s.id === storedPick)) return storedPick;
    return pickerSections[0]?.id || null;
  }, [isTeacher, homeroomWide, storedPick, pickerSections]);

  const pickedSection = useMemo(() => (
    pickedClassId ? (widerSections || []).find(s => s.id === pickedClassId) || null : null
  ), [widerSections, pickedClassId]);
  const pickedLabel = pickedSection ? `Year ${pickedSection.year_num} ${pickedSection.name}` : '';

  const handlePickClass = (id) => {
    setStoredPick(id);
    setPage(1);
    try {
      window.sessionStorage.setItem(PICKED_CLASS_KEY, id);
      window.sessionStorage.setItem(OWN_PICK_COUNT_KEY, String(yearChangeCount));
    } catch {
      // Private-mode storage: the pick still holds for this session in memory.
    }
    // Picking a class here also shows its year in the top bar when the top
    // bar lists that year (the layout keeps a teacher year only while it is
    // one of the homeroom years).
    const pickedYear = (widerSections || []).find(s => s.id === id)?.year_num;
    // Every pick records the counter snapshot, also when the year equals the
    // current one, so this page's own year write never narrows the options.
    setOwnPickCount(yearChangeCount);
    if (pickedYear != null && yearCtx.setSelectedYear && pickedYear !== selectedYear) {
      yearCtx.setSelectedYear(pickedYear);
    }
  };

  // Teachers: the picked class pins the year the students list loads for, so
  // a taught-year class outside the top-bar year still gets its roster.
  // Admins keep the top-bar year.
  const hookYear = isTeacher && pickedSection ? pickedSection.year_num : selectedYear;

  const { students: yearStudents, loading: stuLoading } = useStudents({ year: hookYear });
  const { classSections, loading: sectionsLoading } = useClassSections({ year: selectedYear });

  // class_section_id -> name lookup (used to label records and filter dropdown).
  const classNameById = useMemo(() => {
    const m = {};
    (classSections || []).forEach(cs => { if (cs && cs.id) m[cs.id] = cs.name; });
    return m;
  }, [classSections]);

  // class_section_id -> full section row (name + year), for grouping and
  // labelling per SECTION: same-named classes in different years (e.g.
  // Year 1 Bestari vs Year 6 Bestari) are different classes.
  const sectionById = useMemo(() => {
    const m = {};
    (classSections || []).forEach(cs => { if (cs && cs.id) m[cs.id] = cs; });
    return m;
  }, [classSections]);

  // student_id -> student lookup (covers the hook's year only: the top-bar
  // year, or the picked class's year for a teacher).
  const studentsById = useMemo(() => {
    const m = {};
    (yearStudents || []).forEach(s => { if (s && s.id) m[s.id] = s; });
    return m;
  }, [yearStudents]);

  // Year-filtered records: keep records whose student belongs to selected year.
  // When selectedYear is null, every record passes through.
  const yearRecords = useMemo(() => {
    if (!selectedYear) return records || [];
    return (records || []).filter(r => {
      const yn = r.student?.year_num;
      return yn === selectedYear;
    });
  }, [records, selectedYear]);

  // ---------- View scope (My Classes vs All School) -----------------------
  // A teacher is scoped to one picked class (homeroom by default, see the
  // picker beside the range tabs); without a homeroom, the page shows the
  // no-class message. profile/isTeacher are hoisted above the data hooks.

  // Homeroom probe (no-class-state logic, unchanged): the class-section list
  // for the top-bar year, filtered to the signed-in teacher's homeroom rows.
  // This decides hasHomeroom and the no-class state only; the data itself
  // follows the picked class (see scopedRecords below).
  // null == "no client-side filter" (admin / non-teacher).
  // [] (empty array) == teacher with no homeroom assignment.
  const homeroomSectionIds = useMemo(() => {
    if (!isTeacher || !profile?.id) return null;
    return (classSections || [])
      .filter(s => s.homeroom_teacher_id === profile.id)
      .map(s => s.id);
  }, [classSections, isTeacher, profile]);

  const hasHomeroom = Array.isArray(homeroomSectionIds) && homeroomSectionIds.length > 0;

  // Strict teacher scoping: teachers can only view reports for their picked
  // class. While either section list (top-bar year, or the wider no-year list
  // behind the picker) has not resolved yet, the empty lists must not drop a
  // homeroom teacher back to whole-school data, so pending counts as scoped.
  // Once the lists have loaded, a teacher with no homeroom gets the no-class
  // message instead of any attendance data.
  const scopeToMine = isTeacher && (hasHomeroom || sectionsLoading || widerLoading);

  // Teacher with no homeroom class once the section list has loaded: there is
  // nothing to report on, so the page shows the no-class message and none of
  // the stats, charts, table, lists or export buttons.
  const noHomeroom = isTeacher && !sectionsLoading && !hasHomeroom;

  // Page loading gate. For teachers it also waits on both class-section
  // queries that decide their scope and pick: while they run, every panel
  // below keeps its loading state (dashes/skeletons) instead of flashing
  // whole-school or wrong-class numbers, and the export buttons stay
  // blocked. A failed wider-list query keeps the same hold, so the teacher
  // never sees zero-filled panels for an unresolved pick. Admins are
  // unaffected.
  const loading = attLoading || stuLoading || (isTeacher && (sectionsLoading || widerLoading || widerError));

  // Scoped: the teacher's picked class only when scopeToMine (the pick is the
  // homeroom by default); otherwise pass-through. Records come straight from
  // the RLS-scoped attendance list filtered by class: the picked class carries
  // its own year, so the top-bar year must not narrow it further. While the
  // pick has not resolved, an empty set keeps any number from flashing.
  const scopedRecords = useMemo(() => {
    if (!scopeToMine) return yearRecords;
    if (pickedClassId == null) return [];
    const allow = new Set([pickedClassId]);
    return (records || []).filter(r => allow.has(r.student?.class_section_id));
  }, [records, yearRecords, pickedClassId, scopeToMine]);

  const scopedStudents = useMemo(() => {
    if (!scopeToMine) return yearStudents || [];
    if (pickedClassId == null) return [];
    const allow = new Set([pickedClassId]);
    return (yearStudents || []).filter(s => allow.has(s.class_section_id));
  }, [yearStudents, pickedClassId, scopeToMine]);

  // Per-student attendance rate over the loaded range, via the shared utility
  // ((present + late) / total). Students with no records stay out of the map.
  // Deliberately MARKED-ONLY: only the summary rates (headline card, class
  // comparison, PDF summary) apply the honest rule where unmarked students
  // count as absent; per-student panels keep their existing behaviour.
  const ratesByStudent = useMemo(() => {
    const byStudent = {};
    scopedRecords.forEach(r => {
      const sid = r.student_id;
      if (!sid) return;
      if (!byStudent[sid]) byStudent[sid] = [];
      byStudent[sid].push(r);
    });
    const out = {};
    Object.keys(byStudent).forEach(sid => {
      const { rate } = attendanceRate(byStudent[sid]);
      if (rate != null) out[sid] = Math.round(rate);
    });
    return out;
  }, [scopedRecords]);

  // Per-student mark counts for the selected range: how many records each
  // student has marked, and how many of those are absences or late marks.
  // Drives "Perfect Attendance" below: a student is perfect when the range
  // holds at least one mark and none of them is an absence or a late mark.
  const marksByStudent = useMemo(() => {
    const out = {};
    scopedRecords.forEach(r => {
      const sid = r.student_id;
      if (!sid) return;
      if (!out[sid]) out[sid] = { records: 0, absent: 0, late: 0 };
      out[sid].records += 1;
      if (r.status === 'absent') out[sid].absent += 1;
      else if (r.status === 'late') out[sid].late += 1;
    });
    return out;
  }, [scopedRecords]);

  // Today's records: drives the stat cards + pie chart.
  const todayRecords = useMemo(() => {
    return scopedRecords.filter(r => r.date === todayStr);
  }, [scopedRecords, todayStr]);

  // School days in the loaded range: count of distinct dates present in records.
  // Defined here because the honest Attendance Rate denominator needs it below.
  const schoolDays = useMemo(() => {
    const set = new Set();
    scopedRecords.forEach(r => { if (r.date) set.add(r.date); });
    return set.size;
  }, [scopedRecords]);

  const present = todayRecords.filter(r => r.status === 'present').length;
  const absent = todayRecords.filter(r => r.status === 'absent').length;
  const late = todayRecords.filter(r => r.status === 'late').length;
  // Attendance Rate stat: HONEST rate over the FULL selected range, not just
  // today's records. Rule: every enrolled student in scope is expected present
  // or late on every school day (any day with a record in range), and UNMARKED
  // student-days count as ABSENT. So the rate is (present + late records) /
  // (enrolled students x school days): 91 students with 6 present and 85
  // unmarked on one day is 6/91 = 6.6% -> 7%, never 100%.
  // null (no enrolled students or no school days in range) renders as an em
  // dash, never a computed %.
  const { present: rangePresent, late: rangeLate } = attendanceRate(scopedRecords);
  const rangeEnrolled = scopedStudents.length;
  const totalRate = rangeEnrolled > 0 && schoolDays > 0
    ? Math.round(((rangePresent + rangeLate) / (rangeEnrolled * schoolDays)) * 100)
    : null;

  const pieData = [
    { name: 'Present', value: present },
    { name: 'Absent', value: absent },
    { name: 'Late', value: late },
  ];

  // Weekly chart: bucket records by day-of-week label for the last 7 days.
  const weeklyData = useMemo(() => {
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const t = new Date();
    t.setHours(0, 0, 0, 0);
    const bucket = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(t);
      d.setDate(t.getDate() - i);
      const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      bucket.push({ iso, day: days[d.getDay()], present: 0, late: 0, absent: 0 });
    }
    const byIso = {};
    bucket.forEach(b => { byIso[b.iso] = b; });
    scopedRecords.forEach(r => {
      const b = byIso[r.date];
      if (!b) return;
      if (r.status === 'present') b.present += 1;
      else if (r.status === 'late') b.late += 1;
      else if (r.status === 'absent') b.absent += 1;
    });
    return bucket;
  }, [scopedRecords]);

  // Monthly trend: one point per SCHOOL DAY (any day with at least one record
  // in range — the same school-day definition the headline card uses), showing
  // that day's HONEST attendance rate. Same rule as the headline card and
  // Class Comparison: every enrolled student in scope is expected present or
  // late, and UNMARKED students count as ABSENT — each day's rate =
  // (present + late marks that day) / (enrolled students in scope): 91
  // enrolled with 6 of them marked on a day is 6/91 = 6.6% -> 7%, never 100%.
  // Days with no marks at all are not school days and get no point. When no
  // enrolled students are in scope every rate is null (the line renders a
  // gap, never a computed %). Per-student panels elsewhere stay MARKED-ONLY
  // by contract (see ratesByStudent).
  const monthlyData = useMemo(() => {
    const enrolled = scopedStudents.length;
    const byDate = {};
    scopedRecords.forEach(r => {
      if (!r.date) return;
      if (!byDate[r.date]) byDate[r.date] = { present: 0, late: 0 };
      if (r.status === 'present') byDate[r.date].present += 1;
      else if (r.status === 'late') byDate[r.date].late += 1;
    });
    return Object.keys(byDate).sort().map(date => ({
      date,
      day: date.slice(8), // day-of-month label for the X axis
      rate: enrolled > 0
        ? Math.round(((byDate[date].present + byDate[date].late) / enrolled) * 100)
        : null,
    }));
  }, [scopedRecords, scopedStudents]);

  // Monthly Trend Y-axis: always starts at zero, with 5 padding above the
  // highest plotted rate, clamped to 100.
  const monthlyDomain = useMemo(() => {
    const rates = monthlyData.map(d => d.rate).filter(r => r != null);
    if (rates.length === 0) return [0, 100];
    return [0, Math.min(100, Math.max(...rates) + 5)];
  }, [monthlyData]);

  // Class comparison chart: HONEST per-class-section rate for today's records.
  // Rule: every student enrolled in the class is expected marked today, and
  // UNMARKED students count as ABSENT — rate = (present + late marks today) /
  // (students enrolled in the class). A class with 6 of 91 marked shows
  // 6/91 = 6.6% -> 7%, never 100%. Classes still appear only when at least
  // one record exists today (unchanged); the denominator never drops below
  // the students actually marked today so inconsistent data (marks whose
  // student rows are missing from the enrollment list) cannot push a rate
  // past 100%.
  // Records group by class SECTION id, not by name: same-named classes in
  // different years (e.g. Year 1 Bestari vs Year 6 Bestari) are different
  // classes and get separate bars. Labels are bare names when one year is
  // selected, "Year N Name" otherwise; bars sort by year, then name.
  const classCompareData = useMemo(() => {
    const enrolledBySection = {};
    scopedStudents.forEach(s => {
      const csid = s.class_section_id;
      if (csid) enrolledBySection[csid] = (enrolledBySection[csid] || 0) + 1;
    });
    const buckets = {};
    scopedRecords.forEach(r => {
      const sid = r.student_id;
      const stu = studentsById[sid] || r.student;
      const csid = stu?.class_section_id;
      const sec = resolveClassSection(sectionById, classNameById, csid, stu?.class_section);
      // Unchanged fallback: a record whose class cannot be resolved at all
      // stays out of the chart.
      if (!csid || !sec?.name) return;
      if (!buckets[csid]) buckets[csid] = { sec, records: [] };
      buckets[csid].records.push(r);
    });
    return Object.keys(buckets)
      .map(csid => {
        const { sec, records } = buckets[csid];
        // Numerator still comes from the shared utility, which counts late as
        // attended. Denominator = enrolled students (floored at the marked
        // count; see comment above).
        const { present, late } = attendanceRate(records);
        const denom = Math.max(enrolledBySection[csid] || 0, records.length);
        return {
          name: classSectionLabel(sec, selectedYear),
          className: sec.name,
          rate: Math.round(((present + late) / denom) * 100),
          // Sections with an unknown year sort last, after the real years.
          year: sec.year_num != null ? sec.year_num : Number.MAX_SAFE_INTEGER,
        };
      })
      .sort((a, b) => (a.year - b.year) || a.name.localeCompare(b.name));
  }, [scopedRecords, studentsById, sectionById, classNameById, scopedStudents, selectedYear]);

  // "Needs Attention" + "Perfect Attendance" — driven by per-student rates in range.
  const studentRows = useMemo(() => {
    return scopedStudents.map(s => ({
      id: s.id,
      name: s.full_name,
      class: s.class_section?.name || classNameById[s.class_section_id] || '',
      attendanceRate: ratesByStudent[s.id] ?? null,
    }));
  }, [scopedStudents, classNameById, ratesByStudent]);

  const needsAttentionAll = useMemo(
    () => studentRows.filter(s => s.attendanceRate != null && s.attendanceRate < 85).sort((a, b) => a.attendanceRate - b.attendanceRate),
    [studentRows]
  );
  const mostAbsent = useMemo(
    () => needsAttentionAll.slice(0, 5),
    [needsAttentionAll]
  );
  // Cap the honor roll like "Needs Attention" above: these panels are summary
  // cards, and an uncapped list makes the card (and its grid twin) grow
  // unbounded, which also blows up the percentage-based cut-paper clip-path.
  const perfectAll = useMemo(
    () => studentRows.filter(s => marksByStudent[s.id] && marksByStudent[s.id].records > 0 && marksByStudent[s.id].absent === 0 && marksByStudent[s.id].late === 0).sort((a, b) => a.name.localeCompare(b.name)),
    [studentRows, marksByStudent]
  );
  const perfectStudents = useMemo(
    () => perfectAll.slice(0, 5),
    [perfectAll]
  );

  // Detailed table rows: today's records, sorted/filtered by class section.
  // attendanceRate stays null when the student has no records in range.
  const detailedRows = useMemo(() => {
    return todayRecords.map(r => {
      const stu = studentsById[r.student_id] || r.student || {};
      const sec = resolveClassSection(sectionById, classNameById, stu.class_section_id, stu.class_section);
      return {
        studentId: r.student_id,
        sectionId: stu.class_section_id || null,
        name: stu.full_name || '—',
        // All-years view: "Year N Name" so two rows from different years
        // with the same class name stay apart; single-year view: bare name.
        class: classSectionLabel(sec, selectedYear),
        status: r.status,
        timeIn: r.arrival_time || '-',
        attendanceRate: ratesByStudent[r.student_id] != null ? ratesByStudent[r.student_id] : null,
      };
    });
  }, [todayRecords, studentsById, sectionById, classNameById, selectedYear, ratesByStudent]);

  // Class list for the filter dropdown — one entry per class SECTION (not
  // per name), labelled like the chart bars, so same-named classes in
  // different years stay separate filters. Hook-loaded sections only. When
  // the sections query fails or returns nothing, the dropdown stays honestly
  // empty (just "All Classes") instead of falling back to static mock names.
  // Admin-only: the teacher's table select offers just the picked class
  // (driven by the picker beside the range tabs), so no list is needed here.
  const classList = useMemo(() => {
    if (isTeacher) return [];
    return (classSections || [])
      .filter(cs => cs && cs.id && cs.name)
      .map(cs => ({ id: cs.id, label: classSectionLabel(cs, selectedYear) }));
  }, [classSections, isTeacher, selectedYear]);

  // Class filter as actually applied: a previously chosen class that falls
  // outside the current list (scope or year change) filters as "all" instead
  // of being reset with a setState-in-effect.
  const activeFilterClass = filterClass !== 'all' && !classList.some(c => c.id === filterClass)
    ? 'all'
    : filterClass;

  const filteredAttendance = useMemo(() => {
    const base = detailedRows.filter(a => activeFilterClass === 'all' || a.sectionId === activeFilterClass);
    if (!sortCol) return base;
    const sorted = [...base].sort((a, b) => {
      const av = a[sortCol] != null ? a[sortCol] : '';
      const bv = b[sortCol] != null ? b[sortCol] : '';
      const cmp = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
      return sortDir === 'asc' ? cmp : -cmp;
    });
    return sorted;
  }, [detailedRows, activeFilterClass, sortCol, sortDir]);

  const totalPages = Math.ceil(filteredAttendance.length / PER_PAGE);
  const paged = filteredAttendance.slice((page - 1) * PER_PAGE, page * PER_PAGE);

  const handleSort = (col) => {
    if (sortCol === col) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSortCol(col); setSortDir('asc'); }
    setPage(1);
  };

  // Sort indicator (plain render function, not a component, so it is not recreated during render)
  const renderSortIcon = (col) => {
    if (sortCol !== col) return null;
    return sortDir === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />;
  };

  // Mini progress bar fill colour by rate band
  const rateColor = (r) => r >= 95 ? 'var(--green)' : r >= 85 ? 'var(--blue)' : r >= 75 ? 'var(--yellow)' : 'var(--red)';

  // ---------- Export helpers ----------
  // Flatten the in-scope records (whole date range) into the shape the
  // export buttons want. Keep this separate from `detailedRows` because that
  // memo is "today only" for the on-screen table.
  // When the teacher is scoped, exports carry the picked class's rows only.
  const exportRows = useMemo(() => {
    return scopedRecords.map(r => {
      const stu = studentsById[r.student_id] || r.student || {};
      const cname = stu.class_section?.name || classNameById[stu.class_section_id] || '';
      const yearNum = stu.year_num != null ? stu.year_num : '';
      return {
        date: r.date || '',
        name: stu.full_name || '',
        year: yearNum === '' ? '' : `Year ${yearNum}`,
        class: cname,
        status: r.status ? r.status.charAt(0).toUpperCase() + r.status.slice(1) : '',
        arrival: r.arrival_time || '',
        notes: r.notes || '',
      };
    }).sort((a, b) => {
      // Most recent first; secondary by name for stable ordering on same date.
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
  }, [scopedRecords, studentsById, classNameById]);

  const exportFilenameBase = `prism-ai-attendance-${fromDate}-to-${toDate}`;

  const handlePrint = () => {
    if (loading) {
      toast('Still loading — try again in a moment.', 'info');
      return;
    }
    if (exportRows.length === 0) {
      toast('No records in the selected range', 'info');
      return;
    }
    // Native print — Reports.css adds a @media print block that hides nav/sidebar.
    window.print();
  };

  const handleExportCsv = () => {
    if (loading) {
      toast('Still loading — try again in a moment.', 'info');
      return;
    }
    if (exportRows.length === 0) {
      toast('No records in the selected range', 'info');
      return;
    }
    const csvData = exportRows.map(r => ({
      'Date': r.date,
      'Student Name': r.name,
      'Year': r.year,
      'Class': r.class,
      'Status': r.status,
      'Arrival Time': r.arrival,
      'Notes': r.notes,
    }));
    const csv = Papa.unparse(csvData);
    // Prepend a UTF-8 BOM so Excel opens it with the right encoding.
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${exportFilenameBase}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast('CSV exported successfully', 'success');
  };

  const handleExportPdf = () => {
    if (loading) {
      toast('Still loading — try again in a moment.', 'info');
      return;
    }
    if (exportRows.length === 0) {
      toast('No records in the selected range', 'info');
      return;
    }
    const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
    const pageWidth = doc.internal.pageSize.getWidth();
    const marginX = 40;

    // Header
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(18);
    doc.text('PRISM-AI Attendance Report', marginX, 48);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(11);
    doc.text(`Date Range: ${fromDate}  to  ${toDate}`, marginX, 68);
    const yearLabel = selectedYear ? `Year ${selectedYear}` : 'All Years';
    const scopeLabel = scopeToMine ? ' / My Homeroom' : '';
    // Teachers: the picked class names the filter (the printed report carries
    // exactly that class's rows). Admins keep the year and scope labels.
    const filterLabel = isTeacher && pickedSection ? pickedLabel : `${yearLabel}${scopeLabel}`;
    doc.text(`Filter: ${filterLabel}`, marginX, 84);
    doc.text(`Generated: ${new Date().toLocaleString()}`, pageWidth - marginX, 84, { align: 'right' });

    // Summary stats subheader
    const totalStudents = scopedStudents.length;
    // Same honest rate as the on-screen headline stat: (present + late) over
    // every enrolled student-day in range; UNMARKED student-days count as
    // ABSENT. With no enrolled students or no school days, print an em dash.
    const overallLabel = totalRate != null ? `${totalRate}%` : '—';

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.text('Summary', marginX, 112);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.text(`Total Students: ${totalStudents}`, marginX, 130);
    doc.text(`Attendance Rate: ${overallLabel}`, marginX + 180, 130);
    doc.text(`School ${schoolDays === 1 ? 'Day' : 'Days'} in Range: ${schoolDays}`, marginX + 360, 130);

    // Table
    autoTable(doc, {
      startY: 148,
      margin: { left: marginX, right: marginX },
      head: [['Date', 'Student Name', 'Year', 'Class', 'Status', 'Arrival', 'Notes']],
      body: exportRows.map(r => [r.date, r.name, r.year, r.class, r.status, r.arrival, r.notes]),
      styles: { fontSize: 9, cellPadding: 4 },
      headStyles: { fillColor: [47, 117, 201], textColor: 255 },
      alternateRowStyles: { fillColor: [248, 246, 240] },
      columnStyles: {
        0: { cellWidth: 60 },  // Date
        2: { cellWidth: 45 },  // Year
        4: { cellWidth: 50 },  // Status
        5: { cellWidth: 50 },  // Arrival
      },
    });

    doc.save(`${exportFilenameBase}.pdf`);
    toast('PDF exported successfully', 'success');
  };

  const renderRecordRow = (r, i) => {
    // null = student has no attendance records in range: show an em
    // dash instead of a computed percentage.
    const rate = r.attendanceRate;
    const av = AVA_COLORS[i % AVA_COLORS.length];
    const initials = (r.name || '—').split(' ').map(n => n[0]).join('').slice(0, 2);
    return (
      <tr key={r.studentId || i}>
        <td>
          <div className="report-cell-name">
            <div className={`avatar ${av}`}>{initials}</div>
            {r.name}
          </div>
        </td>
        <td>{r.class}</td>
        <td><span className={`badge badge-${r.status}`}>{r.status ? r.status.charAt(0).toUpperCase() + r.status.slice(1) : '—'}</span></td>
        <td>
          <div className="report-cell-rate">
            <div className="report-progress"><div className="report-progress-fill" style={{ width: rate == null ? 0 : `${rate}%`, background: rateColor(rate || 0) }} /></div>
            <span className="report-rate-value mono">{rate == null ? '—' : `${rate}%`}</span>
          </div>
        </td>
        <td className="mono">{r.timeIn}</td>
      </tr>
    );
  };

  return (
    <div className="reports-page">
      <div className="page-header reports-header">
        <div>
          <h1>
            <span className="word k">Attendance</span>{' '}
            <span className="word b">Reports</span>
            {/* F2: the badge mirrors the data actually shown. A teacher sees
                the picked class name and year (homeroom by default) instead
                of the misleading whole-school labels. */}
            {noHomeroom
              ? <span className="year-badge">No class</span>
              : isTeacher && pickedSection
                ? <span className="year-badge">{pickedLabel}</span>
                : selectedYear
                  ? <span className="year-badge">Year {selectedYear}</span>
                  : scopeToMine
                    ? <span className="year-badge">My Classes</span>
                    : <span className="year-badge year-badge-all">All Years</span>}
          </h1>
          <p className="reports-subtitle">
            {isTeacher && hasHomeroom
              ? (pickedSection ? `Class: ${pickedLabel}` : '')
              : (isTeacher
                ? (sectionsLoading ? '' : 'Attendance reports')
                : 'Showing all classes')}
          </p>
        </div>
        {!noHomeroom && (
          <div className="report-flex-gap-8 reports-actions no-print">
            <button className="btn btn-yellow" onClick={handlePrint}><Printer size={16} /> Print</button>
            <button className="btn btn-outline" onClick={handleExportCsv}><Download size={16} /> CSV</button>
            <button className="btn btn-primary" onClick={handleExportPdf}><Download size={16} /> PDF</button>
          </div>
        )}
      </div>

      {attError ? (
        <div className="card report-mb-24 reports-error">
          <span className="tape tl" />
          <p className="reports-error-text">Couldn't load attendance — try again in a moment.</p>
        </div>
      ) : null}

      {/* No homeroom: nothing to report on yet, so the page shows the
          no-class message instead of any attendance data. */}
      {noHomeroom && (
        <div className="card report-mb-24">
          <span className="tape tl" />
          <div className="reports-empty">
            No class is assigned to you yet. Attendance reports appear here once the administrator assigns you a homeroom class.
            <br />
            You can still mark attendance for a class from Manual Attendance.
          </div>
        </div>
      )}

      {/* STATS */}
      {!noHomeroom && (
      <div className="grid-4 report-mb-24">
        <div className="stat-card s-green tilt-l">
          <span className="tape tl" />
          <div className="icon-box"><TrendingUp size={22} /></div>
          <div className="stat-info"><h3>{loading || totalRate == null ? '—' : `${totalRate}%`}</h3><p>Attendance Rate</p><p className="report-caption">unmarked pupils count as absent</p></div>
        </div>
        <div className="stat-card s-blue tilt-r">
          <div className="icon-box"><Users size={22} /></div>
          <div className="stat-info"><h3>{loading ? '—' : scopedStudents.length}</h3><p>Total Students</p></div>
        </div>
        <div className="stat-card s-red tilt-l">
          <div className="icon-box"><UserX size={22} /></div>
          <div className="stat-info"><h3>{loading ? '—' : absent}</h3><p>Absent Today</p></div>
        </div>
        <div className="stat-card s-yellow tilt-r">
          <span className="tape tr" />
          <div className="icon-box"><Calendar size={22} /></div>
          <div className="stat-info"><h3>{loading ? '—' : schoolDays}</h3><p>{schoolDays === 1 ? 'School Day' : 'School Days'}</p></div>
        </div>
      </div>
      )}

      {/* DATE RANGE */}
      {!noHomeroom && (
      <div className="card report-mb-24 daterange-card no-print">
        <span className="tape tl" />
        <div className="date-range-tabs">
          {['week', 'month', 'term'].map(r => (
            <button
              key={r}
              className={`paper-tab ${dateRange === r ? 'is-active' : ''}`}
              onClick={() => setDateRange(r)}
            >
              This {r.charAt(0).toUpperCase() + r.slice(1)}
            </button>
          ))}
          {/* Class picker (teacher only, more than one class in the wider
              rule): the homeroom first, then the rest, as the Students page
              names them. Everything below follows this pick. */}
          {isTeacher && pickerSections.length > 1 && (
            <select
              className="search-input report-class-select no-print"
              aria-label="Pick the class this report shows"
              value={pickedClassId || ''}
              onChange={e => handlePickClass(e.target.value)}
            >
              {pickerSections.map(s => (
                <option key={s.id} value={s.id}>{`Year ${s.year_num} ${s.name}`}</option>
              ))}
            </select>
          )}
          <div className="report-flex-gap-8-ml-auto">
            <input type="date" className="search-input report-date-input" value={fromDate} readOnly />
            <input type="date" className="search-input report-date-input" value={toDate} readOnly />
          </div>
        </div>
      </div>
      )}
      {!noHomeroom && (
      <p className="report-caption print-only">Range: {dateRange === 'week' ? 'This Week' : dateRange === 'month' ? 'This Month' : 'This Term'}, {formatLongDate(fromDate)} to {formatLongDate(toDate)}{isTeacher && pickedSection ? `, Class: ${pickedLabel}` : ''}</p>
      )}

      {/* WEEKLY + MONTHLY CHARTS */}
      {!noHomeroom && (
      <div className="grid-2 report-mb-24">
        <div className="card chart-card tilt-l">
          <span className="tape tl" />
          <div className="chart-head">
            <h2>Weekly Attendance</h2>
            {dateRange !== 'week' && <p className="report-caption">Always the last seven days</p>}
          </div>
          {loading ? (
            <div className="reports-chart-skeleton" />
          ) : weeklyData.every(d => d.present + d.late + d.absent === 0) ? (
            <div className="reports-empty">No attendance recorded for this range yet.</div>
          ) : (
            <ResponsiveContainer width="100%" height={280}>
              <BarChart data={weeklyData} margin={{ top: 4, right: 16, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="4 4" stroke="#1F1A12" strokeOpacity={0.18} />
                <XAxis dataKey="day" fontSize={12} stroke="#1F1A12" />
                <YAxis fontSize={12} stroke="#1F1A12" allowDecimals={false} />
                <Tooltip cursor={{ fill: 'rgba(31,26,18,0.06)' }} />
                <Legend />
                <Bar dataKey="present" fill="#4FA764" stackId="a" isAnimationActive={false} />
                <Bar dataKey="late"    fill="#EA8534" stackId="a" isAnimationActive={false} />
                <Bar dataKey="absent"  fill="#E04A3F" stackId="a" isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
        <div className="card chart-card tilt-r">
          <span className="tape tr" />
          <div className="chart-head">
            <h2>Monthly Trend</h2>
          </div>
          {loading ? (
            <div className="reports-chart-skeleton" />
          ) : monthlyData.length === 0 ? (
            <div className="reports-empty">No attendance recorded for this range yet.</div>
          ) : (
            <ResponsiveContainer width="100%" height={280}>
              {/* Top margin keeps the 100% dot (r=6 + 2px stroke) inside the SVG
                  when the fitted domain tops out at exactly 100. */}
              <LineChart data={monthlyData} margin={{ top: 12, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="4 4" stroke="#1F1A12" strokeOpacity={0.18} />
                <XAxis dataKey="day" fontSize={12} stroke="#1F1A12" />
                <YAxis fontSize={12} domain={monthlyDomain} stroke="#1F1A12" />
                <Tooltip />
                <Line type="monotone" dataKey="rate" stroke="#2F75C9" strokeWidth={3} dot={{ fill: '#F2C744', stroke: '#1F1A12', strokeWidth: 2, r: 6 }} activeDot={{ r: 8, fill: '#E04A3F', stroke: '#1F1A12', strokeWidth: 2 }} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>
      )}

      {/* PIE + CLASS COMPARISON */}
      {!noHomeroom && (
      <div className="grid-2 report-mb-24">
        <div className="card chart-card tilt-r">
          <span className="tape tl" />
          <div className="chart-head">
            <h2>Today's Distribution</h2>
          </div>
          {loading ? (
            <div className="reports-chart-skeleton" />
          ) : pieData.every(p => p.value === 0) ? (
            <div className="reports-empty">No attendance taken today.</div>
          ) : (
            <div className="pie-container">
              <ResponsiveContainer width="100%" height={250}>
                <PieChart>
                  <Pie data={pieData} cx="50%" cy="50%" innerRadius={60} outerRadius={92} dataKey="value" stroke="#1F1A12" strokeWidth={2} label={({ name, value }) => `${name}: ${value}`} isAnimationActive={false}>
                    {pieData.map((entry, i) => <Cell key={i} fill={PIE_COLORS[i]} />)}
                  </Pie>
                  <Tooltip />
                </PieChart>
              </ResponsiveContainer>
              <div className="pie-legend">
                {pieData.map((p, i) => (
                  <div key={i} className="pie-legend-item">
                    <span className="pie-dot" style={{ background: PIE_COLORS[i] }} />
                    <span>{p.name}: <strong className="mono">{p.value}</strong></span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="card chart-card tilt-l">
          <span className="tape tr" />
          <div className="chart-head">
            <h2>Class Comparison</h2>
          </div>
          {loading ? (
            <div className="reports-chart-skeleton" />
          ) : classCompareData.length === 0 ? (
            <div className="reports-empty">No attendance recorded in this range yet.</div>
          ) : (
            <ResponsiveContainer width="100%" height={280}>
              <BarChart data={classCompareData} layout="vertical" margin={{ top: 4, right: 28, bottom: 0, left: 8 }}>
                <CartesianGrid strokeDasharray="4 4" stroke="#1F1A12" strokeOpacity={0.18} />
                <XAxis type="number" domain={[0, 100]} fontSize={12} stroke="#1F1A12" allowDecimals={false} />
                <YAxis type="category" dataKey="name" fontSize={12} width={80} stroke="#1F1A12" />
                <Tooltip cursor={{ fill: 'rgba(31,26,18,0.06)' }} />
                <Bar dataKey="rate" isAnimationActive={false}>
                  {classCompareData.map((entry, i) => <Cell key={i} fill={classColorByName(entry.className)} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>
      )}

      {/* DETAILED TABLE */}
      {!noHomeroom && (
      <div className="card report-mb-24 table-card">
        <span className="tape tl" />
        <div className="card-header chart-head">
          <div>
            <h2>Detailed Records</h2>
            <p className="report-caption">Today's records only</p>
          </div>
          {/* Teacher: the select offers only the picked class (driven by the
              picker beside the range tabs). Admin: the year's class list. */}
          {isTeacher ? (
            <select className="search-input report-class-select no-print" value={pickedClassId || ''} onChange={e => setFilterClass(e.target.value)}>
              {pickedClassId && <option value={pickedClassId}>{pickedLabel}</option>}
            </select>
          ) : (
            <select className="search-input report-class-select no-print" value={activeFilterClass} onChange={e => setFilterClass(e.target.value)}>
              <option value="all">All Classes</option>
              {classList.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
          )}
        </div>
        <table className="screen-only-table">
          <thead>
            <tr>
              <th className="sortable" onClick={() => handleSort('name')}>Student {renderSortIcon('name')}</th>
              <th className="sortable" onClick={() => handleSort('class')}>Class {renderSortIcon('class')}</th>
              <th className="sortable" onClick={() => handleSort('status')}>Status {renderSortIcon('status')}</th>
              <th className="sortable" onClick={() => handleSort('attendanceRate')}>Attendance Rate {renderSortIcon('attendanceRate')}</th>
              <th className="sortable" onClick={() => handleSort('timeIn')}>Time In {renderSortIcon('timeIn')}</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={5} className="empty-state">Loading records…</td></tr>
            ) : paged.length === 0 ? (
              <tr><td colSpan={5} className="empty-state">No records match your filter.</td></tr>
            ) : paged.map(renderRecordRow)}
          </tbody>
        </table>
        <Pagination currentPage={page} totalPages={totalPages} onPageChange={setPage} />
        <table className="print-only-table">
          <thead>
            <tr><th>Student</th><th>Class</th><th>Status</th><th>Attendance Rate</th><th>Time In</th></tr>
          </thead>
          <tbody>
            {filteredAttendance.map(renderRecordRow)}
          </tbody>
        </table>
        <p className="report-caption print-only">Today's records: {filteredAttendance.length} of {detailedRows.length}</p>
      </div>
      )}

      {/* MOST ABSENT + PERFECT */}
      {!noHomeroom && (
      <div className="grid-2 report-list-grid">
        <div className="card list-card list-attention">
          <span className="tape tl" />
          <div className="chart-head">
            <h2>Needs Attention</h2>
            <p className="report-caption">Showing {mostAbsent.length} of {needsAttentionAll.length} pupils; rate under 85 percent over the marked days</p>
          </div>
          <div className="report-table-scroll">
            <table>
              <thead><tr><th>Student</th><th>Rate</th><th>Status</th></tr></thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={3} className="empty-state">Loading…</td></tr>
                ) : mostAbsent.length === 0 ? (
                  <tr><td colSpan={3} className="empty-state">Nobody needs attention right now.</td></tr>
                ) : mostAbsent.map((s, i) => (
                  <tr key={s.id}>
                    <td>
                      <div className="report-cell-name">
                        <div className={`avatar ${AVA_COLORS[i % AVA_COLORS.length]}`}>{(s.name || '—').split(' ').map(n => n[0]).join('').slice(0, 2)}</div>
                        {s.name}
                      </div>
                    </td>
                    <td><strong className="mono">{s.attendanceRate}%</strong></td>
                    <td><span className="badge badge-absent">Low</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className="card list-card list-perfect">
          <span className="tape tr" />
          <div className="chart-head">
            <h2>Perfect Attendance</h2>
            <p className="report-caption">Showing {perfectStudents.length} of {perfectAll.length} pupils; no absence and no late mark in the range</p>
          </div>
          <div className="report-table-scroll">
            <table>
              <thead><tr><th>Student</th><th>Rate</th><th>Status</th></tr></thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={3} className="empty-state">Loading…</td></tr>
                ) : perfectStudents.length === 0 ? (
                  <tr><td colSpan={3} className="empty-state">No perfect attendance yet.</td></tr>
                ) : perfectStudents.map((s, i) => (
                  <tr key={s.id}>
                    <td>
                      <div className="report-cell-name">
                        <div className={`avatar ${AVA_COLORS[i % AVA_COLORS.length]}`}>{(s.name || '—').split(' ').map(n => n[0]).join('').slice(0, 2)}</div>
                        {s.name}
                      </div>
                    </td>
                    <td><strong className="mono">{s.attendanceRate}%</strong></td>
                    <td><span className="badge badge-present">Excellent</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      )}
    </div>
  );
}
