import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { RefreshCw, Activity } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import useEngagement, { computeEngagementStats } from '../hooks/useEngagement';
import useEngagementRisk from '../hooks/useEngagementRisk';
import useEngagementFeelings from '../hooks/useEngagementFeelings';
import useYears from '../hooks/useYears';
import useClassSections from '../hooks/useClassSections';
import EngagementHeadline from '../components/engagement/EngagementHeadline';
import EngagementTrendChart from '../components/engagement/EngagementTrendChart';
import EngagementAttendanceChart from '../components/engagement/EngagementAttendanceChart';
import EngagementIntradayChart from '../components/engagement/EngagementIntradayChart';
import EngagementFeelingsChart from '../components/engagement/EngagementFeelingsChart';
import EngagementClassComparison from '../components/engagement/EngagementClassComparison';
import { classLabel } from '../components/engagement/engagementChartRules';
import { SkeletonCard, SkeletonTable } from '../components/Skeleton';
import './Engagement.css';

// ISO date (YYYY-MM-DD) in local time — same helper as Dashboard.
function isoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Coarse colour for the dominant-emotion chip.
const EMOTION_TONES = {
  focused: 'g', happy: 'g', attentive: 'g', calm: 'g', engaged: 'g', joy: 'g',
  neutral: 'y', tired: 'y',
  upset: 'r', worried: 'r', sad: 'r', angry: 'r', disgust: 'r', fear: 'r',
  distracted: 'r', drowsy: 'r', anxious: 'r', confused: 'r',
};

const AVA_COLORS = ['r', 'y', 'g', 'o', 'k'];

// First two initials of a name, for avatar circles. Shared by the table and
// the risk heatmap so both spell the concept one way.
function initialsFor(name) {
  return String(name).split(' ').filter(Boolean).map(n => n[0]).slice(0, 2).join('').toUpperCase();
}

// One heatmap group per class label with the year first (plan section 6:
// the risk board groups by year and name; classLabel keeps same-name
// classes of different years apart), tiles inside sorted by risk score
// descending (students without a score sink to the end of their class).
function groupRiskByClass(rows) {
  const groups = new Map();
  rows.forEach(function place(r) {
    const label = classLabel(r.year, r.className);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(r);
  });
  return Array.from(groups.entries())
    .map(function toGroup(entry) {
      return {
        className: entry[0],
        students: [...entry[1]].sort(function byScoreDesc(a, b) {
          const sa = typeof a.score === 'number' ? a.score : -1;
          const sb = typeof b.score === 'number' ? b.score : -1;
          return sb - sa;
        }),
      };
    })
    .sort(function byClassLabel(a, b) {
      return a.className.localeCompare(b.className, undefined, { sensitivity: 'base' });
    });
}

export default function Engagement() {
  const [date, setDate] = useState(() => isoDate(new Date()));
  const today = useMemo(() => isoDate(new Date()), []);
  const { summaries, loading, error, refresh } = useEngagement(date);
  const { risks, loading: riskLoading, error: riskError, refresh: refreshRisk } = useEngagementRisk(date);

  // The page-local year picker (user decision 3): an administrator picks
  // any school year; a teacher picks among the years of the teacher rule
  // (the sections useClassSections returns under the row rule, so homeroom
  // years plus every taught year), homeroom years first. '' means every
  // year the caller may see, the scope the server applies when no year
  // rides on the request. A teacher whose classes sit in one year gets no
  // picker at all, because there is nothing to choose.
  const { profile } = useAuth();
  const [yearChoice, setYearChoice] = useState('');
  const [classChoice, setClassChoice] = useState('');
  const isTeacher = profile?.role === 'teacher';
  const yearNum = yearChoice === '' ? null : Number(yearChoice);

  // The feeling counts of the chosen day and year. The headline's base
  // line (R readings, N students) reads the route's own answer instead of
  // recomputing it from the summary rows.
  const { data: feelingsData } = useEngagementFeelings({ date, year: yearNum });

  const { years: schoolYears } = useYears();
  const { classSections: mySections } = useClassSections();

  // A teacher's years: homeroom sections first, then the remaining years
  // the rule covers, each group ascending.
  const teacherYears = useMemo(function listTeacherYears() {
    const sections = mySections || [];
    const homeroom = [...new Set(sections
      .filter(function isHomeroom(s) { return s.homeroom_teacher_id === profile?.id; })
      .map(function sectionYear(s) { return s.year_num; }))]
      .filter(function realYear(y) { return Number.isFinite(y); })
      .sort(function ascending(a, b) { return a - b; });
    const rest = [...new Set(sections.map(function sectionYear(s) { return s.year_num; }))]
      .filter(function realYear(y) { return Number.isFinite(y) && !homeroom.includes(y); })
      .sort(function ascending(a, b) { return a - b; });
    return [...homeroom, ...rest];
  }, [mySections, profile?.id]);

  // Classes of the chosen year for the attendance chart's class picker
  // (teacher feature E). useClassSections already returns only what the
  // signed-in teacher may see, so the list needs no extra filter here.
  const { classSections: pickerSections } = useClassSections({ year: yearNum });
  const pickerList = pickerSections || [];
  // A class chosen in one year is not offered in another, so when the year
  // changes a stale choice falls back to every class instead of pointing
  // at a section the list no longer holds.
  const effectiveClassChoice = pickerList.some(function chosen(s) { return s.id === classChoice; })
    ? classChoice
    : '';
  const showClassPicker = Boolean(profile)
    && (isTeacher ? pickerList.length > 1 : pickerList.length >= 1);
  const showYearPicker = Boolean(profile)
    && (!isTeacher || teacherYears.length > 1);
  const yearOptions = isTeacher
    ? [{ value: '', label: 'Your classes' }].concat(teacherYears.map(function yearOption(y) {
        return { value: String(y), label: `Year ${y}` };
      }))
    : [{ value: '', label: 'All years' }].concat((schoolYears || []).map(function yearOption(y) {
        return { value: String(y.year_num), label: `Year ${y.year_num}` };
      }));

  // The badge names the group shown (plan section 6), not the picked date.
  const scopeBadge = !profile
    ? null
    : (yearNum ? `Year ${yearNum}` : (isTeacher ? 'Your classes' : 'All years'));

  // The chosen year narrows every view (plan decision 3). The summary and
  // risk routes take no year parameter and return year_num on every row
  // (kept as `year` on each normalized row), so these two filters are the
  // year application for the page's own views: the risk board, the student
  // table and the students count the headline's base line falls back to.
  const yearSummaries = useMemo(function summariesInYear() {
    return yearNum == null
      ? summaries
      : summaries.filter(function inYear(s) { return s.year === yearNum; });
  }, [summaries, yearNum]);
  const yearRisks = useMemo(function risksInYear() {
    return yearNum == null
      ? risks
      : risks.filter(function inYear(r) { return r.year === yearNum; });
  }, [risks, yearNum]);

  const stats = computeEngagementStats(yearSummaries);

  // The headline's base line: R readings from N students (plan 7.1). Both
  // numbers come from the feelings route; while that route has no answer
  // the line shows only the students count, falling back to the summary
  // rows' count so a failed feelings fetch never blanks the sentence.
  const feelingsReadings = typeof feelingsData?.total_readings === 'number' ? feelingsData.total_readings : null;
  const feelingsStudents = typeof feelingsData?.students === 'number' ? feelingsData.students : null;
  const baseStudents = feelingsStudents ?? stats.studentCount;
  const hasBase = (feelingsStudents != null && feelingsStudents > 0) || stats.studentCount > 0;
  // Chip counts over students who actually carry a numeric risk score.
  // Rows without a score (not enough history yet) are counted separately so
  // they are never folded into Low — having no data is not reassurance.
  const riskChipStats = useMemo(function countRiskChips() {
    const scored = yearRisks.filter(function hasScore(r) { return typeof r.score === 'number'; });
    return {
      low: scored.filter(function isLow(r) { return r.band === 'low'; }).length,
      watch: scored.filter(function isWatch(r) { return r.band === 'watch'; }).length,
      high: scored.filter(function isHigh(r) { return r.band === 'high'; }).length,
      noScore: yearRisks.length - scored.length,
    };
  }, [yearRisks]);

  const riskGroups = useMemo(function buildRiskGroups() {
    return groupRiskByClass(yearRisks);
  }, [yearRisks]);

  // ONE at-risk rule for the whole page: a pupil is at risk on the page
  // when the Risk Overview band says High (the same rule the trend alerts
  // use). The headline's At-risk count and the table column both read this
  // map, so every at-risk number on the page answers the same question. The
  // same-day at_risk flag on the summary rows is NOT used here: the
  // class-average gate can un-flag that flag while the band still says
  // High, which is exactly the contradiction this rule removes.
  const riskBandById = useMemo(function mapRiskBands() {
    const byId = new Map();
    yearRisks.forEach(function putBand(r) { byId.set(r.id, r.band); });
    return byId;
  }, [yearRisks]);

  // One handler refreshes both fetches; the date picker drives both because
  // they share the same date state.
  function refreshAll() {
    refresh();
    refreshRisk();
  }

  const sorted = useMemo(function sortByName() {
    return [...yearSummaries].sort(function byName(a, b) {
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
  }, [yearSummaries]);

  return (
    <div className="engagement-page">
      <div className="page-header engagement-header">
        <div>
          <h1>
            <span className="word k">Class</span>{' '}
            <span className="word g">Engagement</span>
            <span className="year-badge mono">{scopeBadge ?? date}</span>
          </h1>
          <p className="engagement-subtitle">
            Attention and emotion summary from the AI engine — one row per student with data.
          </p>
        </div>
        <div className="page-header-actions">
          {showYearPicker && (
            <label className="engagement-date-field">
              <span>Year</span>
              <select
                className="search-input engagement-year-input"
                value={yearChoice}
                onChange={e => setYearChoice(e.target.value)}
              >
                {yearOptions.map(o => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </label>
          )}
          <label className="engagement-date-field">
            <span>Date</span>
            <input
              type="date"
              className="search-input engagement-date-input"
              value={date}
              max={today}
              onChange={e => setDate(e.target.value || today)}
            />
          </label>
          <button type="button" className="btn btn-outline" onClick={refreshAll} disabled={loading || riskLoading}>
            <RefreshCw size={16} /> Refresh
          </button>
        </div>
      </div>

      {/* HEADLINE (plan 7.1): one full-width card stands where the gauge and
          the two repeated tiles stood. It fetches its own summary rows, so
          its own error state shows inside it and never blanks the page. Its
          base line takes R and N from the feelings route's own answer;
          while that route has no answer the line shows only the students
          count. */}
      <div className="section-gap">
        <EngagementHeadline
          date={date}
          year={yearNum == null ? 'all' : yearNum}
          atRiskCount={riskLoading || riskError ? null : riskChipStats.high}
          readings={feelingsReadings}
          baseStudents={baseStudents}
          hasBase={hasBase}
        />
      </div>

      {/* PAIRED GRID: the 14-day trend beside attendance against attention.
          Feature E: the attendance card carries a small class picker for a
          teacher with several classes and for an administrator; the options
          are the chosen year's classes with Year-first names, and the
          choice sets classSectionId on the chart's own fetch. */}
      <div className="eng-pair section-gap">
        <EngagementTrendChart date={date} year={yearNum} />
        <div className="eng-pair-col">
          {showClassPicker && (
            <label className="engagement-date-field eng-class-picker">
              <span>Class</span>
              <select
                className="search-input engagement-class-input"
                value={effectiveClassChoice}
                onChange={e => setClassChoice(e.target.value)}
              >
                <option value="">All classes</option>
                {pickerList.map(s => (
                  <option key={s.id} value={s.id}>{classLabel(s.year_num, s.name)}</option>
                ))}
              </select>
            </label>
          )}
          <EngagementAttendanceChart
            date={date}
            year={yearNum}
            classSectionId={effectiveClassChoice || undefined}
          />
        </div>
      </div>

      {/* PAIRED GRID: the day timeline beside the feelings mix. */}
      <div className="eng-pair section-gap">
        <EngagementIntradayChart date={date} year={yearNum} />
        <EngagementFeelingsChart date={date} year={yearNum} />
      </div>

      {/* CLASS COMPARISON, full width. */}
      <div className="section-gap">
        <EngagementClassComparison date={date} year={yearNum} />
      </div>

      {/* RISK OVERVIEW: BAND CHIPS + CLASS HEATMAP (year applied) */}
      {!riskError && (
        <div className="card section-gap risk-overview-card">
          <span className="tape bl" />
          <div className="card-header">
            <h2>Risk Overview</h2>
            <span className="tag-mono">{date}</span>
          </div>
          {riskLoading ? (
            <SkeletonCard />
          ) : (
            <>
              <div className="risk-chips">
                <span className="risk-chip band-low">
                  <span className="risk-chip-label">Low</span>
                  <span className="risk-chip-count mono">{riskChipStats.low}</span>
                </span>
                <span className="risk-chip band-watch">
                  <span className="risk-chip-label">Watch</span>
                  <span className="risk-chip-count mono">{riskChipStats.watch}</span>
                </span>
                <span className="risk-chip band-high">
                  <span className="risk-chip-label">High</span>
                  <span className="risk-chip-count mono">{riskChipStats.high}</span>
                </span>
                {riskChipStats.noScore > 0 && (
                  <span className="risk-chip band-none">
                    <span className="risk-chip-label">No score yet</span>
                    <span className="risk-chip-count mono">{riskChipStats.noScore}</span>
                  </span>
                )}
              </div>
              {yearRisks.length === 0 ? (
                <div className="empty-state">
                  {yearNum
                    ? `Not enough engagement history yet for Year ${yearNum}.`
                    : 'Not enough engagement history yet.'}
                </div>
              ) : (
                <div className="risk-board">
                  {riskGroups.map(group => (
                    <div className="risk-class-group" key={group.className}>
                      <span className="eyebrow risk-class-label">{group.className}</span>
                      <div className="risk-tiles">
                        {group.students.map((r, i) => (
                          <Link
                            key={r.id}
                            to={`/dashboard/students/${r.id}`}
                            className={`risk-tile band-${r.band}`}
                          >
                            <span className={`avatar ${AVA_COLORS[i % AVA_COLORS.length]} risk-tile-avatar`}>
                              {initialsFor(r.name)}
                            </span>
                            <span className="risk-tile-name">{r.name}</span>
                            <span className="risk-tile-score mono">
                              {typeof r.score === 'number' ? r.score : 'n/a'}
                            </span>
                          </Link>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* PER-STUDENT TABLE (year applied). The page's own summary fetch
          feeds this card, so its failure shows here with Try again; the
          cards above fetch their own data and carry their own error states,
          so one failing route never blanks the others. */}
      <div className="card section-gap engagement-table-card">
        <span className="tape bl" />
        <div className="card-header">
          <h2>Student Engagement</h2>
        </div>
        {error ? (
          <div className="empty-state">
            Couldn&apos;t load engagement data. Is the AI bridge running?
            <div>
              <button type="button" className="btn btn-primary engagement-retry" onClick={refresh}>
                <Activity size={16} /> Try again
              </button>
            </div>
          </div>
        ) : loading ? (
          <SkeletonTable rows={6} cols={6} />
        ) : sorted.length === 0 ? (
          <div className="empty-state">
            No engagement data recorded for {date}{yearNum ? ` in Year ${yearNum}` : ''}.
          </div>
        ) : (
          /* FIX-7D: always-on wrapper scroll (same pattern as the Students
             table, D13). Before the Dashboard.css table-rule scoping, the
             leaked `table { display: block }` hack made the table itself
             the scroll container at phone width; the wrapper now does that
             job at every viewport without depending on other pages' CSS. */
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Student</th>
                  <th>Class</th>
                  <th>Attentive</th>
                  <th>Disengaged</th>
                  <th>Off Camera</th>
                  <th>Dominant Emotion</th>
                  <th>At Risk</th>
                </tr>
              </thead>
              <tbody>
                {sorted.map((s, i) => {
                  const avatarColor = AVA_COLORS[i % AVA_COLORS.length];
                  const emotionKey = (s.dominantEmotion || '').toLowerCase();
                  const emotionTone = EMOTION_TONES[emotionKey] || 'k';
                  // Same band rule as the headline's At-risk count: High
                  // means At Risk, any other band means OK. While the risk
                  // fetch is in flight or failed the verdict is unknown
                  // and the cell stays neutral instead of claiming OK.
                  const band = riskBandById.get(s.id);
                  const riskVerdict = riskLoading || riskError
                    ? 'unknown'
                    : (band === 'high' ? 'risk' : 'ok');
                  return (
                    <tr key={s.id}>
                      <td>
                        <div className="eng-student-cell">
                          <div className={`avatar ${avatarColor}`}>{initialsFor(s.name)}</div>
                          <span className="eng-student-name">{s.name}</span>
                        </div>
                      </td>
                      <td>{classLabel(s.year, s.className)}</td>
                      <td className="tnum">
                        {typeof s.attentivePct === 'number'
                          ? <span className="badge badge-present mono">{s.attentivePct}%</span>
                          : <span className="mono">—</span>}
                      </td>
                      <td className="tnum">
                        {typeof s.disengagedPct === 'number'
                          ? <span className="badge badge-absent mono">{s.disengagedPct}%</span>
                          : <span className="mono">—</span>}
                      </td>
                      <td className="tnum">
                        {typeof s.offCameraPct === 'number'
                          ? <span className="badge badge-late mono">{s.offCameraPct}%</span>
                          : <span className="mono">—</span>}
                      </td>
                      <td>
                        {s.dominantEmotion
                          ? <span className={`eng-emotion tone-${emotionTone}`}>{s.dominantEmotion}</span>
                          : <span className="mono">—</span>}
                      </td>
                      <td>
                        {riskVerdict === 'risk'
                          ? <span className="badge badge-absent">At Risk</span>
                          : riskVerdict === 'ok'
                            ? <span className="badge badge-present">OK</span>
                            : <span className="mono">—</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
