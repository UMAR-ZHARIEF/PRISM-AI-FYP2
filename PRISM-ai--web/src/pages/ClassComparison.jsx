import { useState, useMemo, useEffect, useCallback, useContext } from 'react';
import { Link } from 'react-router-dom';
import { BarChart3, Users, Filter, Check, X, ArrowUp, ArrowDown, Download } from 'lucide-react';
import Papa from 'papaparse';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, Legend, PieChart, Pie, Cell
} from 'recharts';
import { classColors } from '../data/mockData';
import { YearContext, ScopeContext } from '../layouts/dashboardContexts';
import { useAuth } from '../contexts/AuthContext';
import useYears from '../hooks/useYears';
import useClassSections from '../hooks/useClassSections';
import useStudents from '../hooks/useStudents';
import useAttendance from '../hooks/useAttendance';
import { attendanceRate } from '../lib/attendanceRate';
import { SkeletonChart, SkeletonTable } from '../components/Skeleton';
import './ClassComparison.css';

const PIE_COLORS_GENDER = ['#2F75C9', '#F49AB6'];

// Format a Date as 'YYYY-MM-DD' (local, no timezone shift)
function toLocalISODate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Perceived luminance (Rec. 601) of a #rrggbb color. Class colors like
// Pandai yellow (#F2C744) or Cerdas orange (#EA8534) cannot carry pale-cream
// text; those get ink text instead.
function isLightHex(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.5;
}

// Custom recharts tooltip, shared by both comparison charts. Declared at
// module scope so it is not recreated (and does not reset) during render.
function ClassTooltip({ active, payload, label }) {
  if (!active || !payload || !payload.length) return null;
  return (
    <div className="comparison-tooltip">
      <p className="comparison-tooltip-label">{label}</p>
      {payload.map((p, i) => (
        <p key={i} className="comparison-tooltip-value" style={{ color: p.color || p.fill }}>
          {p.name}: <strong className="mono">{p.value != null ? `${p.value}${p.dataKey === 'rate' ? '%' : ''}` : '—'}</strong>
        </p>
      ))}
    </div>
  );
}

export default function ClassComparison() {
  /* ── Global year context (safe fallback) ── */
  const yearCtx = useContext(YearContext) || { selectedYear: null };
  const ctxYear = yearCtx.selectedYear;

  /* ── Real school years for the year filter ── */
  const { years: yearOptions } = useYears();

  /* ── Local filter state ── */
  const [selectedYear, setSelectedYear] = useState(ctxYear ? String(ctxYear) : 'all');
  const [selectedClassIds, setSelectedClassIds] = useState(() => new Set());
  const [sortCol, setSortCol] = useState(null);
  const [sortDir, setSortDir] = useState('asc');

  const yearNum = selectedYear === 'all' ? undefined : Number(selectedYear);

  // Label for a class section in the charts, cards and table: the bare name
  // when one year is selected, otherwise "Name · YN" so same-named classes
  // from different years stay distinct. Same pattern as the class picker.
  const classLabel = useCallback(
    (cls) => (yearNum == null ? `${cls.name} · Y${cls.year_num}` : cls.name),
    [yearNum]
  );

  /* ── Load class sections (drives the picker) ── */
  const { classSections, loading: sectionsLoading } = useClassSections({ year: yearNum });

  /* ── Load students in scope (one call; group client-side) ── */
  const { students: dbStudents, loading: studentsLoading } = useStudents({ year: yearNum });

  /* ── Teacher scoping: limit picker to homerooms by default ── */
  const { profile } = useAuth();
  const isTeacher = profile?.role === 'teacher';

  const teacherHomeroomIds = useMemo(() => {
    if (!isTeacher || !profile?.id) return [];
    return (classSections || [])
      .filter(s => s.homeroom_teacher_id === profile.id)
      .map(s => s.id);
  }, [classSections, isTeacher, profile]);
  const teacherHasHomeroom = teacherHomeroomIds.length > 0;

  // Shared view scope from the layout (ScopeContext): 'mine' maps to the old
  // "My homerooms only" checkbox, 'all' to every class. The choice survives
  // navigation between pages. Safe fallback mirrors the year context above.
  const scopeCtx = useContext(ScopeContext) || {};
  const myHomeroomsOnly = (scopeCtx.scope || 'all') === 'mine';
  const setScope = useMemo(() => scopeCtx.setScope || (() => {}), [scopeCtx.setScope]);

  // If we later discover the teacher has no homeroom, force the filter off
  // so the dropdowns are not empty.
  useEffect(() => {
    if (isTeacher && classSections && classSections.length > 0 && !teacherHasHomeroom) {
      setScope('all');
    }
  }, [isTeacher, teacherHasHomeroom, classSections, setScope]);

  // The list of sections the picker offers.
  const filterToMine = isTeacher && myHomeroomsOnly && teacherHasHomeroom;
  const visibleClassSections = useMemo(() => {
    if (!filterToMine) return classSections;
    const allow = new Set(teacherHomeroomIds);
    return (classSections || []).filter(s => allow.has(s.id));
  }, [classSections, filterToMine, teacherHomeroomIds]);

  // F1: the year filter offers the same years as the topbar picker — a
  // homeroom teacher sees only the years their classes belong to (full list
  // for admins and homeroom-less teachers). Needs the all-year section list:
  // the year-filtered `classSections` above cannot reveal out-of-year
  // homerooms. Mirrors DashboardLayout's visibleYears.
  const { classSections: allYearSections } = useClassSections();
  const filterYearOptions = useMemo(() => {
    if (!isTeacher) return yearOptions || [];
    const mine = new Set(
      (allYearSections || [])
        .filter(s => s.homeroom_teacher_id === profile?.id)
        .map(s => s.year_num)
        .filter(y => y != null)
    );
    if (mine.size === 0) return yearOptions || [];
    return (yearOptions || []).filter(y => mine.has(y.year_num));
  }, [yearOptions, allYearSections, isTeacher, profile?.id]);

  // Picked classes as actually counted: when scoped to homerooms, ids that
  // fall outside the visible set (e.g. teacher toggles "My homerooms only"
  // back on after picking a class that isn't theirs) are ignored here instead
  // of being pruned with a setState-in-effect.
  const effectiveSelectedClassIds = useMemo(() => {
    if (!filterToMine) return selectedClassIds;
    const allow = new Set(visibleClassSections.map(c => c.id));
    const next = new Set();
    selectedClassIds.forEach(id => {
      if (allow.has(id)) next.add(id);
    });
    return next;
  }, [selectedClassIds, filterToMine, visibleClassSections]);

  /* ── Today's date (YYYY-MM-DD) for "today" counts ── */
  const todayIso = useMemo(() => toLocalISODate(new Date()), []);

  /* ── Last 30 days window for attendance rate ── */
  const { fromIso, toIso } = useMemo(() => {
    const to = new Date();
    const from = new Date();
    from.setDate(to.getDate() - 29);
    return { fromIso: toLocalISODate(from), toIso: toLocalISODate(to) };
  }, []);

  const { records: attendanceRecords, loading: attendanceLoading } =
    useAttendance({ fromDate: fromIso, toDate: toIso });

  /* ── Class toggle helpers ── */
  const toggleClass = (id) => {
    setSelectedClassIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAll = () => setSelectedClassIds(new Set(visibleClassSections.map(c => c.id)));
  const clearAll = () => setSelectedClassIds(new Set());

  /* ── Active sections (only those the user toggled on, in display order) ── */
  const activeClasses = useMemo(
    () => classSections.filter(c => effectiveSelectedClassIds.has(c.id)),
    [classSections, effectiveSelectedClassIds]
  );
  const needsMore = activeClasses.length < 2;

  /* ── Group students by class_section_id ── */
  const studentsBySection = useMemo(() => {
    const map = new Map();
    (dbStudents || []).forEach(s => {
      const key = s.class_section_id;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(s);
    });
    return map;
  }, [dbStudents]);

  /* ── Group attendance records by student.class_section_id ── */
  const recordsBySection = useMemo(() => {
    const map = new Map();
    (attendanceRecords || []).forEach(r => {
      const sectionId = r.student?.class_section_id;
      if (!sectionId) return;
      if (!map.has(sectionId)) map.set(sectionId, []);
      map.get(sectionId).push(r);
    });
    return map;
  }, [attendanceRecords]);

  /* ── Age helper (year diff from dob) ── */
  const ageFromDob = (dob) => {
    if (!dob) return null;
    const d = new Date(dob);
    if (isNaN(d.getTime())) return null;
    const now = new Date();
    let age = now.getFullYear() - d.getFullYear();
    const m = now.getMonth() - d.getMonth();
    if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age -= 1;
    return age;
  };

  /* ── Attendance rate bar data (last 30 days) — HONEST per-class rate.
     Rule: every student enrolled in the class is expected present or late on
     every school day the class has records for (a day with at least one
     record for the class), and UNMARKED student-days count as ABSENT. So
     rate = (present + late records) / (enrolled students × those school
     days): 6 present of 91 enrolled on one day is 6/91 = 6.6% -> 7%, never
     100%. A null rate (no enrolled students or no records) just renders no
     bar. ── */
  const attendanceRateData = useMemo(() => {
    return activeClasses.map(cls => {
      const recs = recordsBySection.get(cls.id) || [];
      const enrolled = (studentsBySection.get(cls.id) || []).length;
      const days = new Set(recs.map(r => r.date).filter(Boolean)).size;
      // Numerator still comes from the shared utility, which counts late as
      // attended. The denominator never drops below the marks actually taken,
      // so marks whose student rows are missing from the enrollment list
      // cannot push a rate past 100%.
      const { present, late } = attendanceRate(recs);
      const attended = present + late;
      const denom = Math.max(enrolled * days, attended);
      return {
        id: cls.id,
        name: classLabel(cls),
        className: cls.name,
        rate: denom > 0 ? Math.round((attended / denom) * 100) : null,
      };
    });
  }, [activeClasses, studentsBySection, recordsBySection, classLabel]);

  /* ── Today's attendance counts per class ── */
  const todayData = useMemo(() => {
    return activeClasses.map(cls => {
      const recs = (recordsBySection.get(cls.id) || []).filter(r => r.date === todayIso);
      return {
        id: cls.id,
        name: classLabel(cls),
        className: cls.name,
        Present: recs.filter(r => r.status === 'present').length,
        Absent: recs.filter(r => r.status === 'absent').length,
        Late: recs.filter(r => r.status === 'late').length,
      };
    });
  }, [activeClasses, recordsBySection, todayIso, classLabel]);

  /* ── Demographics per class ── */
  const demographics = useMemo(() => {
    return activeClasses.map(cls => {
      const classStudents = studentsBySection.get(cls.id) || [];
      const ages = classStudents.map(s => ageFromDob(s.dob)).filter(a => a != null);
      const avgAge = ages.length > 0
        ? Math.round(ages.reduce((a, b) => a + b, 0) / ages.length * 10) / 10
        : 0;
      const minAge = ages.length > 0 ? Math.min(...ages) : 0;
      const maxAge = ages.length > 0 ? Math.max(...ages) : 0;
      const male = classStudents.filter(s => (s.gender || '').toLowerCase().startsWith('m')).length;
      const female = classStudents.filter(s => (s.gender || '').toLowerCase().startsWith('f')).length;
      return {
        id: cls.id,
        name: classLabel(cls),
        className: cls.name,
        avgAge, minAge, maxAge, male, female, total: classStudents.length,
      };
    });
  }, [activeClasses, studentsBySection, classLabel]);

  /* ── Summary table data ── */
  const summaryData = useMemo(() => {
    return activeClasses.map(cls => {
      const classStudents = studentsBySection.get(cls.id) || [];
      const allRecs = recordsBySection.get(cls.id) || [];
      const todayRecs = allRecs.filter(r => r.date === todayIso);
      const present = todayRecs.filter(r => r.status === 'present').length;
      const absent = todayRecs.filter(r => r.status === 'absent').length;
      const late = todayRecs.filter(r => r.status === 'late').length;
      // HONEST attendance rate over the last 30 days, same rule as the bar
      // chart above: UNMARKED students count as ABSENT — (present + late
      // records) / (enrolled students × school days with records for the
      // class). 6 of 91 enrolled = 6.6% -> 7%, never 100%. null (no enrolled
      // students or no records) renders as an em dash in the rate column.
      const enrolledCount = classStudents.length;
      const schoolDaysCount = new Set(allRecs.map(r => r.date).filter(Boolean)).size;
      const { present: presentMarks, late: lateMarks } = attendanceRate(allRecs);
      const attendedMarks = presentMarks + lateMarks;
      // Denominator never drops below the marks actually taken, so marks
      // whose student rows are missing from the enrollment list cannot push
      // a rate past 100%.
      const rateDenom = Math.max(enrolledCount * schoolDaysCount, attendedMarks);
      const avgRate = rateDenom > 0 ? Math.round((attendedMarks / rateDenom) * 100) : null;
      const ages = classStudents.map(s => ageFromDob(s.dob)).filter(a => a != null);
      const avgAge = ages.length > 0
        ? Math.round(ages.reduce((a, b) => a + b, 0) / ages.length * 10) / 10
        : 0;
      const male = classStudents.filter(s => (s.gender || '').toLowerCase().startsWith('m')).length;
      const female = classStudents.filter(s => (s.gender || '').toLowerCase().startsWith('f')).length;
      return {
        id: cls.id,
        class: classLabel(cls),
        className: cls.name,
        total: classStudents.length,
        present,
        absent,
        late,
        rate: avgRate,
        avgAge,
        mfRatio: `${male}/${female}`,
        male,
        female,
      };
    });
  }, [activeClasses, studentsBySection, recordsBySection, todayIso, classLabel]);

  /* ── Sort logic for summary table ── */
  const sortedSummary = useMemo(() => {
    if (!sortCol) return summaryData;
    return [...summaryData].sort((a, b) => {
      let av = a[sortCol];
      let bv = b[sortCol];
      if (sortCol === 'mfRatio') {
        av = a.male / (a.female || 1);
        bv = b.male / (b.female || 1);
      }
      const cmp = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [summaryData, sortCol, sortDir]);

  const handleSort = (col) => {
    if (sortCol === col) {
      setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    } else {
      setSortCol(col);
      setSortDir('asc');
    }
  };

  // Sort indicator (plain render function, not a component, so it is not recreated during render)
  const renderSortIcon = (col) => {
    if (sortCol !== col) return null;
    return sortDir === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />;
  };

  // Export the summary table exactly as it is rendered (same rows, same order,
  // same headings). Rate null (nothing to compute) becomes an empty cell.
  const handleExportCsv = () => {
    if (isLoading) {
      return;
    }
    if (sortedSummary.length === 0) {
      return;
    }
    const csvData = sortedSummary.map(r => ({
      'Class': r.class,
      'Total Students': r.total,
      'Present Today': r.present,
      'Absent Today': r.absent,
      'Late Today': r.late,
      'Attendance Rate': r.rate != null ? `${r.rate}%` : '',
      'Avg Age': r.avgAge,
      'M/F Ratio': r.mfRatio,
    }));
    const csv = Papa.unparse(csvData);
    // Prepend a UTF-8 BOM so Excel opens it with the right encoding.
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `prism-ai-class-comparison-${fromIso}-to-${toIso}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  /* ── Loading + empty checks ── */
  const isLoading = sectionsLoading || studentsLoading || attendanceLoading;
  const noPick = effectiveSelectedClassIds.size === 0;

  /* ── Section color helper (DB color first, then static fallback) ── */
  const colorFor = (sectionName) => classColors[sectionName] || '#1F1A12';

  if (isTeacher) {
    return (
      <div className="comparison-page">
        <div className="page-header comparison-header">
          <div>
            <h1>
              <span className="word b">Compare</span>{' '}
              <span className="word k">Classes</span>
            </h1>
          </div>
        </div>
        <div className="card comparison-empty-card" style={{ textAlign: 'center', padding: '60px 20px' }}>
          <span className="tape tl" />
          <BarChart3 size={48} style={{ margin: '0 auto 16px', opacity: 0.5, display: 'block' }} />
          <h3>School-Wide Comparison Restricted</h3>
          <p style={{ maxWidth: 460, margin: '8px auto 20px', color: 'var(--muted)' }}>
            Cross-class comparisons are reserved for school administrators and academic coordinators. As a teacher, you have full access to your assigned class on your dashboard.
          </p>
          <Link to="/dashboard" className="btn btn-primary">
            Back to My Dashboard
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="comparison-page">
      {/* ── HEADER ── */}
      <div className="page-header comparison-header">
        <div>
          <h1>
            <span className="word b">Compare</span>{' '}
            <span className="word k">Classes</span>
          </h1>
          <p className="comparison-subtitle">
            Side-by-side attendance, demographics and performance across classes
          </p>
        </div>
      </div>

      {/* ── CONTROLS ── */}
      <div className="card comparison-controls-card">
        <span className="tape tl" />
        {isTeacher && teacherHasHomeroom && (
          <div className="comparison-scope-row">
            <label className="comparison-scope-check">
              <input
                type="checkbox"
                checked={myHomeroomsOnly}
                onChange={e => {
                  setScope(e.target.checked ? 'mine' : 'all');
                  setSelectedClassIds(new Set());
                }}
              />
              <span>My homerooms only</span>
            </label>
          </div>
        )}
        {isTeacher && !teacherHasHomeroom && (
          <p className="comparison-scope-note">You are not assigned a homeroom — showing all classes</p>
        )}
        <div className="comparison-controls">
          {/* Year filter */}
          <div className="comparison-control-group">
            <label className="comparison-control-label">
              <Filter size={16} /> Year
            </label>
            <select
              className="search-input comparison-year-select"
              value={selectedYear}
              onChange={e => {
                setSelectedYear(e.target.value);
                setSelectedClassIds(new Set());
              }}
            >
              <option value="all">All Years</option>
              {(filterYearOptions || []).map(y => (
                <option key={y.year_num} value={y.year_num}>Year {y.year_num}</option>
              ))}
            </select>
          </div>

          {/* Class selection */}
          <div className="comparison-control-group comparison-class-group">
            <label className="comparison-control-label">
              <Users size={16} /> Classes
            </label>
            <div className="comparison-class-toggles">
              {sectionsLoading && visibleClassSections.length === 0 ? (
                <span className="comparison-pick-hint">Loading classes...</span>
              ) : visibleClassSections.length === 0 ? (
                <span className="comparison-pick-hint">No classes available</span>
              ) : (
                visibleClassSections.map(cls => {
                  const checked = effectiveSelectedClassIds.has(cls.id);
                  const cc = colorFor(cls.name);
                  return (
                    <button
                      key={cls.id}
                      className={`comparison-class-tag ${checked ? 'is-checked' : ''}`}
                      style={{
                        '--tag-color': cc,
                        '--tag-bg': checked ? cc : 'var(--paper-light)',
                        // Unselected tags always carry ink text: class colors
                        // like yellow/orange are unreadable on the beige paper
                        // (WCAG ~1.4:1). A small color dot keeps the identity.
                        '--tag-text': checked ? (isLightHex(cc) ? 'var(--ink)' : 'var(--paper-light)') : 'var(--ink)',
                      }}
                      onClick={() => toggleClass(cls.id)}
                    >
                      {checked ? <Check size={14} /> : <span className="comparison-tag-dot" aria-hidden="true" />}
                      {cls.name}{yearNum == null ? ` · Y${cls.year_num}` : ''}
                    </button>
                  );
                })
              )}
            </div>
            <div className="comparison-quick-btns">
              <button className="btn btn-outline btn-sm" onClick={selectAll}>Select All</button>
              <button className="btn btn-outline btn-sm" onClick={clearAll}><X size={14} /> Clear</button>
            </div>
          </div>
        </div>
      </div>

      {/* ── NOT YET PICKED ── */}
      {noPick && (
        <div className="comparison-warning card">
          <span className="tape tr" />
          <BarChart3 size={32} />
          <div>
            <h3>Pick classes to compare</h3>
            <p>Choose two or more classes from the controls above to see the comparison charts and table.</p>
          </div>
        </div>
      )}

      {/* ── LOADING ── */}
      {!noPick && isLoading && (
        <>
          <SkeletonChart />
          <SkeletonChart />
          <SkeletonTable rows={Math.max(activeClasses.length, 2)} cols={8} />
        </>
      )}

      {/* ── MINIMUM SELECTION WARNING (after data loaded, only 1 picked) ── */}
      {!noPick && !isLoading && needsMore && (
        <div className="comparison-warning card">
          <span className="tape tr" />
          <BarChart3 size={32} />
          <div>
            <h3>Select at least 2 classes</h3>
            <p>Choose two or more classes from the controls above to see the comparison charts and table.</p>
          </div>
        </div>
      )}

      {!noPick && !isLoading && !needsMore && (
        <>
          {/* ── ATTENDANCE RATE BAR CHART ── */}
          <div className="card chart-card comparison-chart-card tilt-l">
            <span className="tape tl" />
            <div className="chart-head">
              <h2><BarChart3 size={22} /> Attendance Rate Comparison</h2>
            </div>
            {/* recharts silently renders axes with NO bars when every rate is
                null (no records) — say so instead of drawing an empty chart. */}
            {attendanceRateData.every(d => d.rate == null) ? (
              <div className="comparison-empty">No attendance records in the last 30 days.</div>
            ) : (
            <ResponsiveContainer width="100%" height={300}>
              <BarChart data={attendanceRateData} barCategoryGap="20%">
                <CartesianGrid strokeDasharray="4 4" stroke="#1F1A12" strokeOpacity={0.18} />
                <XAxis dataKey="name" fontSize={13} stroke="#1F1A12" />
                <YAxis domain={[0, 100]} fontSize={12} stroke="#1F1A12" tickFormatter={v => `${v}%`} />
                <Tooltip content={<ClassTooltip />} />
                <Bar dataKey="rate" name="Attendance Rate" radius={[3, 3, 0, 0]}>
                  {attendanceRateData.map((entry) => (
                    <Cell key={entry.id ?? entry.name} fill={colorFor(entry.className)} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
            )}
          </div>

          {/* ── TODAY'S ATTENDANCE STACKED BAR ── */}
          <div className="card chart-card comparison-chart-card tilt-r">
            <span className="tape tr" />
            <div className="chart-head">
              <h2>Today's Attendance Breakdown</h2>
            </div>
            {/* recharts 3.8 bug (#6235): an ALL-ZERO stacked bar chart renders
                axes + legend but no bars at all. Guard with an honest note. */}
            {todayData.every(d => d.Present + d.Absent + d.Late === 0) ? (
              <div className="comparison-empty">No attendance taken today.</div>
            ) : (
            <ResponsiveContainer width="100%" height={300}>
              <BarChart data={todayData} barCategoryGap="20%">
                <CartesianGrid strokeDasharray="4 4" stroke="#1F1A12" strokeOpacity={0.18} />
                <XAxis dataKey="name" fontSize={13} stroke="#1F1A12" />
                <YAxis fontSize={12} stroke="#1F1A12" />
                <Tooltip content={<ClassTooltip />} />
                <Legend />
                <Bar dataKey="Present" stackId="a" fill="#4FA764" radius={[0, 0, 0, 0]} />
                <Bar dataKey="Late" stackId="a" fill="#EA8534" radius={[0, 0, 0, 0]} />
                <Bar dataKey="Absent" stackId="a" fill="#E04A3F" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
            )}
          </div>

          {/* ── DEMOGRAPHICS ── */}
          <div className="comparison-demographics-section">
            <h2 className="comparison-section-title">
              <span className="word g">Demographics</span>
            </h2>

            {/* Age distribution */}
            <div className="card chart-card comparison-chart-card tilt-l">
              <span className="tape bl" />
              <div className="chart-head">
                <h2>Age Distribution</h2>
              </div>
              <div className="comparison-age-grid">
                {demographics.map((d) => (
                  <div
                    key={d.id ?? d.name}
                    className="comparison-age-card"
                    style={{ '--cc': colorFor(d.className) }}
                  >
                    <div className="comparison-age-header">
                      <span className="comparison-age-class" style={{ color: colorFor(d.className) }}>
                        {d.name}
                      </span>
                      <span className="comparison-age-count mono">{d.total} students</span>
                    </div>
                    <div className="comparison-age-stats">
                      <div className="comparison-age-avg">
                        <span className="comparison-age-big mono">{d.avgAge}</span>
                        <span className="comparison-age-label">avg age</span>
                      </div>
                      <div className="comparison-age-range">
                        <div className="comparison-age-bar-track">
                          <div
                            className="comparison-age-bar-fill"
                            style={{
                              left: `${((d.minAge - 6) / 7) * 100}%`,
                              width: `${((d.maxAge - d.minAge + 1) / 7) * 100}%`,
                              background: colorFor(d.className),
                            }}
                          />
                        </div>
                        <span className="comparison-age-range-text mono">
                          {d.minAge} - {d.maxAge} yrs
                        </span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Gender distribution */}
            <div className="card chart-card comparison-chart-card tilt-r">
              <span className="tape br" />
              <div className="chart-head">
                <h2>Gender Distribution</h2>
              </div>
              <div className="comparison-gender-grid">
                {demographics.map((d) => {
                  const genderData = [
                    { name: 'Male', value: d.male },
                    { name: 'Female', value: d.female },
                  ];
                  return (
                    <div key={d.id ?? d.name} className="comparison-gender-card">
                      <h4 style={{ color: colorFor(d.className) }}>{d.name}</h4>
                      <div className="comparison-gender-chart-wrap">
                        <ResponsiveContainer width="100%" height={120}>
                          <PieChart>
                            <Pie
                              data={genderData}
                              cx="50%"
                              cy="50%"
                              innerRadius={28}
                              outerRadius={48}
                              dataKey="value"
                              stroke="#1F1A12"
                              strokeWidth={2}
                            >
                              {genderData.map((entry, i) => (
                                <Cell key={i} fill={PIE_COLORS_GENDER[i]} />
                              ))}
                            </Pie>
                            <Tooltip />
                          </PieChart>
                        </ResponsiveContainer>
                        <div className="comparison-gender-legend">
                          <span className="comparison-gender-m">
                            <span className="comparison-gender-dot" style={{ background: PIE_COLORS_GENDER[0] }} />
                            M: <strong className="mono">{d.male}</strong>
                          </span>
                          <span className="comparison-gender-f">
                            <span className="comparison-gender-dot" style={{ background: PIE_COLORS_GENDER[1] }} />
                            F: <strong className="mono">{d.female}</strong>
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* ── SUMMARY TABLE ── */}
          <div className="card comparison-table-card">
            <span className="tape tl" />
            <div className="card-header chart-head">
              <h2>Summary Table</h2>
              <span className="comparison-table-count mono">
                {activeClasses.length} classes{yearNum ? ` / Year ${yearNum}` : ' / All Years'}
              </span>
              <button
                className="btn btn-outline btn-sm"
                onClick={handleExportCsv}
                disabled={isLoading || sortedSummary.length === 0}
                title="Download the summary table as a CSV file"
                aria-label="Export the class comparison summary table as CSV"
              >
                <Download size={14} /> Export CSV
              </button>
            </div>
            <div className="comparison-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th className="sortable" onClick={() => handleSort('class')}>Class {renderSortIcon('class')}</th>
                    <th className="sortable" onClick={() => handleSort('total')}>Total Students {renderSortIcon('total')}</th>
                    <th className="sortable" onClick={() => handleSort('present')}>Present Today {renderSortIcon('present')}</th>
                    <th className="sortable" onClick={() => handleSort('absent')}>Absent Today {renderSortIcon('absent')}</th>
                    <th className="sortable" onClick={() => handleSort('late')}>Late Today {renderSortIcon('late')}</th>
                    <th className="sortable" onClick={() => handleSort('rate')}>Attendance Rate {renderSortIcon('rate')}</th>
                    <th className="sortable" onClick={() => handleSort('avgAge')}>Avg Age {renderSortIcon('avgAge')}</th>
                    <th className="sortable" onClick={() => handleSort('mfRatio')}>M/F Ratio {renderSortIcon('mfRatio')}</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedSummary.map((row) => {
                    const hasRate = row.rate != null;
                    const rateColor = !hasRate ? 'var(--ink)'
                      : row.rate >= 95 ? 'var(--green)'
                      : row.rate >= 85 ? 'var(--blue)'
                      : row.rate >= 75 ? 'var(--yellow)'
                      : 'var(--red)';
                    return (
                      <tr key={row.id ?? row.class}>
                        <td>
                          <span className="comparison-table-class" style={{ borderColor: colorFor(row.className), color: colorFor(row.className) }}>
                            {row.class}
                          </span>
                        </td>
                        <td className="mono">{row.total}</td>
                        <td>
                          <span className="badge badge-present">{row.present}</span>
                        </td>
                        <td>
                          <span className="badge badge-absent">{row.absent}</span>
                        </td>
                        <td>
                          <span className="badge badge-late">{row.late}</span>
                        </td>
                        <td>
                          <div className="comparison-table-rate">
                            <div className="comparison-table-progress">
                              <div
                                className="comparison-table-progress-fill"
                                style={{ width: `${hasRate ? row.rate : 0}%`, background: rateColor }}
                              />
                            </div>
                            <span className="mono">{hasRate ? `${row.rate}%` : '—'}</span>
                          </div>
                        </td>
                        <td className="mono">{row.avgAge}</td>
                        <td className="mono">{row.mfRatio}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
